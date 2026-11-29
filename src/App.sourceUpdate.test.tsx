import React from 'react';
import { Worker as NodeWorker } from 'worker_threads';
import path from 'path';
import { appendFileSync, readFileSync, writeFileSync } from 'fs';
import ts from 'typescript';
import { ReadableStream as NodeReadableStream } from 'stream/web';
import { TextEncoder, TextDecoder } from 'util';
import { act, cleanup, fireEvent, render as renderWithHost, screen, waitFor, within } from '@testing-library/react';
import { createCache, StyleProvider } from '@ant-design/cssinjs';
import userEvent from '@testing-library/user-event';
import { message } from 'antd';
import App from './App';
import type * as Client from './workers/workerClient';
import type { WorkerRequest, WorkerResponse } from './workers/protocols';
import type { TraceWorkerOptions, TraceWorkerTask } from './workers/traceWorkerTask';
import type { TraceWorkbenchClient } from './workbench/client';
import type { TraceWorkerRequest, TraceWorkerResponse } from './workers/traceWorkerProtocols';
import { parseAppHash, buildAppHash } from './utils/hashRouting';
import { maskEvidenceValue } from './diagnosis/shared/maskedExport';
import { parseLogFile } from './logParser';
import { combinedCoverageFixture } from './diagnosis/shared/fixtures/combinedCoverage';
import { qualityFixture, exactFilterFixture } from './parsers/netlog/fixtures/fourPathFixtures';
import { wp09Fixtures } from './testFixtures/wp09Fixtures';

let mockClient: typeof Client;
let mockRealHarPage = false;
let mockRealTracePage = false;
let mockInspectTrace: (file: File, options: TraceWorkerOptions) => TraceWorkerTask;
let mockTraceClients: TraceWorkbenchClient[] = [];

// Opt-in lifecycle evidence keeps the original hook deadlines. Worker-side
// timestamps distinguish module loading from delayed delivery on JSDOM's thread.
function recordWorkerTiming(action: string, details?: unknown, test = expect.getState().currentTestName) {
  const file = process.env.NETLOG_APP_WORKER_TIMING;
  if (file) appendFileSync(file, JSON.stringify({
    test, action, at: Date.now(), heapUsed: process.memoryUsage().heapUsed, details,
  }) + '\n');
}
jest.mock('./workers/traceWorkerClient', () => ({
  inspectTraceUploadInWorker: (file: File, options: TraceWorkerOptions) => mockInspectTrace(file, options),
}));
jest.mock('./components/trace/TraceResultPage', () => ({
  __esModule: true,
  default: (props: React.ComponentProps<typeof import('./components/trace/TraceResultPage').default>) => {
    if (props.workbenchClient && !mockTraceClients.includes(props.workbenchClient)) mockTraceClients.push(props.workbenchClient);
    if (mockRealTracePage) {
      const Page = jest.requireActual('./components/trace/TraceResultPage').default;
      return <Page {...props} />;
    }
    return <div>Trace 原页</div>;
  },
}));
Object.defineProperty(global, 'ReadableStream', { configurable: true, value: NodeReadableStream });
Object.defineProperty(global, 'TextEncoder', { configurable: true, value: TextEncoder });
Object.defineProperty(global, 'TextDecoder', { configurable: true, value: TextDecoder });
// AntD select dismissal uses this browser host API, which JSDOM does not supply.
beforeAll(() => {
  // No test in this suite exercises message auto-dismiss. Keep the real
  // messages visible without their per-frame progress timer until cleanup.
  message.config({ duration: 0 });
  Object.defineProperty(window, 'MessageChannel', { configurable: true, value: class {
    port1: { onmessage?: () => void } = {};
    port2 = { postMessage: () => setTimeout(() => this.port1.onmessage?.(), 0) };
  } });
});
afterAll(() => { message.config({ duration: undefined }); });
jest.mock('./workers/workerClient', () => new Proxy({ __esModule: true }, {
  get: (_target, key) => key === '__esModule' ? true : key === 'then' ? undefined : (...args: unknown[]) =>
    Reflect.apply(Reflect.get(mockClient, key), mockClient, args),
}));
// Heavy result views are leaves only. App, AntD menu/input, intake gateway,
// format validation, parsers, Worker controls and export preview stay real.
jest.mock('./components/har/HarResultPage', () => ({
  __esModule: true, default: (props: React.ComponentProps<typeof import('./components/har/HarResultPage').default>) => {
    if (!mockRealHarPage) return <div>HAR 原页{props.appendContent}</div>;
    const Page = jest.requireActual('./components/har/HarResultPage').default;
    return <Page {...props} />;
  },
}));
jest.mock('./components/netlog/ConclusionActionTab', () => ({
  __esModule: true, default: () => <div>NetLog 原页</div>,
}));
jest.mock('./components/netlog/SummaryCards', () => ({ __esModule: true, default: () => null }));

const harText = '{"log":{"version":"1.2","creator":{"name":"fixture","version":"1"},"entries":[],"comment":"原 HAR"}}';
const netlogText = '{"constants":{"logEventTypes":{"REQUEST_ALIVE":1},"logSourceType":{"URL_REQUEST":1}},"events":[{"time":"1","type":1,"source":{"id":7,"type":1},"phase":1},{"time":"2","type":1,"source":{"id":7,"type":1},"phase":2}],"comment":"原 NetLog"}';
const traceText = JSON.stringify({ traceEvents: [
  ...Array.from({ length: 205 }, (_, index) => ({
    name: `RunTask-${index}`, cat: 'devtools.timeline', ph: 'X',
    ts: index * 100, dur: 60, pid: 7, tid: 8,
  })),
  { name: 'Screenshot', ts: 20, args: { snapshot: 'AQIDBA==' } },
] });

const wp06EventNames = [
  'REQUEST_ALIVE', 'URL_REQUEST_START_JOB', 'TEST_MARKER',
  'HOST_RESOLVER_MANAGER_CACHE_HIT', 'HOST_RESOLVER_DNS_TASK_EXTRACTION_RESULTS',
  'PROXY_RESOLUTION_SERVICE_RESOLVED_PROXY_LIST', 'TCP_CONNECT', 'SSL_CONNECT',
  'HTTP2_SESSION_INITIALIZED', 'HTTP2_STREAM_RST_STREAM',
  'QUIC_SESSION_HANDSHAKE_CONFIRMED', 'QUIC_SESSION_CLOSE_ON_ERROR',
  'HTTP_CACHE_READ_DATA', 'HTTP_STREAM_JOB_BOUND_TO_REQUEST',
  'HTTP_SERVER_PROPERTIES_UPDATE_ALTERNATIVE_SERVICE',
  'REPORTING_REPORT_ADDED', 'MODULE_LOADED', 'PRERENDER_START',
];
const wp06Types = Object.fromEntries(wp06EventNames.map((name, index) => [name, index + 1]));
const wp06Sources = { URL_REQUEST: 1, HOST_RESOLVER_IMPL_JOB: 2, SOCKET: 3, HTTP2_SESSION: 4, QUIC_SESSION: 5 };
const wp06Row = (name: string, id: number, sourceType = 1, params: Record<string, unknown> = {}, phase = 0) =>
  ({ time: String(id * 10), type: wp06Types[name], source: { id, type: sourceType }, params, phase });
const wp06NetlogText = JSON.stringify({
  constants: { logEventTypes: wp06Types, logSourceType: wp06Sources, timeTickOffset: '1000' },
  polledData: { hostResolverInfo: { dnsConfig: { nameServers: ['192.0.2.53'], dohServers: ['https://dns.example.test/dns-query'] } },
    proxy: { mode: 'pac_script', pacUrl: 'https://proxy.example.test/proxy.pac' } },
  systemInfo: { marker: 'synthetic-system' }, clientInfo: { marker: 'synthetic-client' }, netLogInfo: { marker: 'synthetic-log' },
  events: [
    ...Array.from({ length: 240 }, (_, index) => ({
      ...wp06Row(index === 0 || index === 239 ? 'REQUEST_ALIVE' : index === 1 ? 'URL_REQUEST_START_JOB' : 'TEST_MARKER',
        7, 1, index === 1 ? { url: 'https://example.test/wp06', method: 'GET' } : { marker: `证据-${index}` },
        index === 0 ? 1 : index === 239 ? 2 : 0),
      time: String(index * 10),
    })),
    wp06Row('HOST_RESOLVER_MANAGER_CACHE_HIT', 50, 2, { results: { aliases: ['example.test'], ip_endpoints: [{ endpoint_address: '203.0.113.10' }] } }),
    wp06Row('HOST_RESOLVER_DNS_TASK_EXTRACTION_RESULTS', 51, 2, { results: [{ domain_name: 'example.test', query_type: 'A', error: -105 }] }),
    wp06Row('PROXY_RESOLUTION_SERVICE_RESOLVED_PROXY_LIST', 60, 1, { proxy_server: 'PROXY proxy.example.test:8080' }),
    wp06Row('TCP_CONNECT', 70, 3, { address: '203.0.113.10:443' }),
    wp06Row('SSL_CONNECT', 70, 3, { net_error: -202 }),
    wp06Row('HTTP2_SESSION_INITIALIZED', 80, 4, { host: 'example.test', protocol: 'h2' }),
    wp06Row('HTTP2_STREAM_RST_STREAM', 80, 4, { stream_id: 3, error_code: 'PROTOCOL_ERROR' }),
    wp06Row('QUIC_SESSION_HANDSHAKE_CONFIRMED', 90, 5, { host: 'example.test', peer_address: '203.0.113.10:443', version: 'h3' }),
    wp06Row('QUIC_SESSION_CLOSE_ON_ERROR', 90, 5, { quic_error: 'QUIC_NETWORK_IDLE_TIMEOUT' }),
    wp06Row('HTTP_CACHE_READ_DATA', 7, 1, { url: 'https://example.test/wp06', net_error: -2 }),
    wp06Row('HTTP_STREAM_JOB_BOUND_TO_REQUEST', 100, 1, { source_dependency: { id: 7, type: 1 } }),
    wp06Row('HTTP_SERVER_PROPERTIES_UPDATE_ALTERNATIVE_SERVICE', 110, 1, { host: 'example.test', protocol: 'h3' }),
    wp06Row('REPORTING_REPORT_ADDED', 120, 1, { url: 'https://example.test/report', type: 'network-error' }),
    wp06Row('MODULE_LOADED', 130, 1, { name: 'synthetic-module' }),
    wp06Row('PRERENDER_START', 140, 1, { url: 'https://example.test/next' }),
    ...Array.from({ length: 10 }, (_, index) => wp06Row('HOST_RESOLVER_DNS_TASK_EXTRACTION_RESULTS', 151 + index, 2,
      { results: [{ domain_name: `dns-${index}.example.test`, query_type: 'A', error: -105 }] })),
  ],
});

// Inspect structural contracts that have no accessible equivalent: retained session
// ownership, raw event row identities, and canvas/layout state. The caller still
// uses role and label queries for controls inside the selected owner.
function findContractElement<T extends Element = Element>(root: ParentNode, selector: string): T | null {
  // eslint-disable-next-line testing-library/no-node-access
  return root.querySelector<T>(selector);
}

function findContractElements<T extends Element = Element>(root: ParentNode, selector: string): NodeListOf<T> {
  // eslint-disable-next-line testing-library/no-node-access
  return root.querySelectorAll<T>(selector);
}

// Ancestors establish the owning task, session, table row, or evidence panel.
function findContractAncestor<K extends keyof HTMLElementTagNameMap>(element: Element, selector: K): HTMLElementTagNameMap[K] | null;
function findContractAncestor<T extends Element = Element>(element: Element, selector: string): T | null;
function findContractAncestor(element: Element, selector: string): Element | null {
  // eslint-disable-next-line testing-library/no-node-access
  return element.closest(selector);
}

// Query each real control owner without scanning retained inactive reports.
// Role queries still enforce their original accessible names and visibility.
function activeViewElement(selector: string) {
  const owner = findContractElement<HTMLElement>(document, `[data-local-session]:not([hidden]) ${selector}`);
  if (!owner) throw new Error(`Active control owner missing: ${selector}`);
  return owner;
}

function activeView(selector: string) { return within(activeViewElement(selector)); }

function focusedElement() {
  // Focus restoration is an explicit contract of the original evidence view.
  // eslint-disable-next-line testing-library/no-node-access
  return document.activeElement;
}

function reportFile(key: string) {
  const button = findContractElement<HTMLElement>(document, `[data-local-session]:not([hidden]) .result-file-list button[data-file-key="${key}"]`);
  if (!button) throw new Error(`Report file missing: ${key}`);
  expect(button).toHaveRole('button');
  expect(button).toBeVisible();
  return button;
}

function activeEvidenceBack() {
  const button = findContractElement<HTMLElement>(document, '[data-local-session]:not([hidden]) .netlog-evidence-back');
  expect(button).toHaveRole('button');
  expect(button).toHaveAccessibleName(/返回/);
  expect(button).toBeVisible();
  return button!;
}

function relationshipPicker(label: string) {
  const labelNode = screen.getByText(label, { selector: '.relationship-file-picker > span' });
  return within(labelNode.parentElement!).getByRole('radiogroup', { name: label });
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('fixture read failed'));
    reader.readAsText(file);
  });
}

describe('G-APP-004 real App entry → production Worker', () => {
  let thread: NodeWorker;
  let requests: WorkerRequest[];
  let responses: WorkerResponse[];
  let listener: ((event: MessageEvent<WorkerResponse>) => void) | undefined;
  let errorListener: ((event: ErrorEvent) => void) | undefined;
  let dropReceipts: boolean;
  let holdPrepare: boolean;
  let held: WorkerResponse | undefined;
  let holdEventQuery: boolean;
  let heldEventQuery: WorkerResponse | undefined;
  let consoleSpy: jest.SpyInstance;
  let traceThreads: NodeWorker[];
  let traceRequests: TraceWorkerRequest[][];
  let traceFlags: string | undefined;
  let holdTraceResult: boolean;
  let heldTraceResult: TraceWorkerResponse | undefined;
  let fourPathMedia: jest.SpyInstance | undefined;
  let holdNextParse: boolean;
  let heldParse: (() => void) | undefined;
  let holdNextTerminal: boolean;
  let heldTerminalId: string | undefined;
  let heldTerminals: WorkerResponse[];
  let styleHost: HTMLElement;
  let styleCache: ReturnType<typeof createCache>;

  // Each test models a fresh page. AntD 6 retains injected CSS after unmount;
  // retaining earlier reports' styles makes JSDOM visibility scans accumulate.
  function render(ui: React.ReactElement) {
    return renderWithHost(ui, { wrapper: ({ children }) => (
      <StyleProvider cache={styleCache} container={styleHost}>{children}</StyleProvider>
    ) });
  }

  beforeEach(async () => {
    recordWorkerTiming('setup:start');
    styleHost = document.createElement('div');
    document.head.appendChild(styleHost);
    styleCache = createCache();
    recordWorkerTiming('setup:style-ready');
    mockRealHarPage = false;
    mockRealTracePage = false;
    traceFlags = process.env.REACT_APP_ENABLE_TRACE_WORKBENCH;
    process.env.REACT_APP_ENABLE_TRACE_WORKBENCH = '1';
    traceThreads = [];
    traceRequests = [];
    mockTraceClients = [];
    holdTraceResult = false;
    heldTraceResult = undefined;
    mockInspectTrace = (file, options) => {
      const traceThread = new NodeWorker(`
        const {parentPort,workerData}=require('worker_threads');
        const fs=require('fs'),ts=require(workerData.typescript);
        global.File=require('buffer').File;
        require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{
          compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}
        }).outputText,f);
        global.postMessage=r=>parentPort.postMessage(r);
        global.addEventListener=(_,fn)=>parentPort.on('message',r=>{
          if(r.fileText!==undefined) {
            r.request.file=new File([r.fileText],r.fileName);
          }
          fn({data:r.request});
        });
        require(workerData.entry);
      `, { eval: true, workerData: {
        typescript: require.resolve('typescript'),
        entry: path.join(__dirname, 'workers/traceAnalysisWorker.ts'),
      } });
      traceThreads.push(traceThread);
      const sent: TraceWorkerRequest[] = [];
      traceRequests.push(sent);
      const listeners = new Map<string, Set<EventListener>>();
      traceThread.on('message', (data: TraceWorkerResponse) => {
        if (holdTraceResult && data.type === 'trace-analysis-result') {
          heldTraceResult = data;
          return;
        }
        if (data.type === 'workbench-response' && data.response.type === 'screenshot-result') {
          data.response.screenshot.bytes = new Uint8Array(data.response.screenshot.bytes);
        }
        listeners.get('message')?.forEach(fn => fn({ data } as MessageEvent));
      });
      const bridge = {
        postMessage(request: TraceWorkerRequest) {
          sent.push(request);
          if ('file' in request) void readFile(request.file).then(fileText =>
            traceThread.postMessage({ request, fileText, fileName: request.file.name }));
          else traceThread.postMessage({ request });
        },
        addEventListener(type: string, fn: EventListener) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: EventListener) { listeners.get(type)?.delete(fn); },
        terminate() { void traceThread.terminate(); },
      };
      // Only browser File/Worker host APIs are adapted; the parser, client,
      // kernel, event paging, evidence store and shared scheduler are production.
      const source = readFileSync(path.join(__dirname, 'workers/traceWorkerClient.ts'), 'utf8')
        .replace(/import\.meta\.url/g, "'file:///synthetic/traceWorkerClient.ts'");
      const compiled = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      }).outputText;
      const exports = {};
      // eslint-disable-next-line no-new-func
      new Function('require', 'exports', 'Worker', compiled)(
        (name: string) => require(name.startsWith('.') ? path.join(__dirname, 'workers', name) : name),
        exports, function () { return bridge; },
      );
      return (exports as typeof import('./workers/traceWorkerClient')).inspectTraceUploadInWorker(file, options);
    };
    window.location.hash = '';
    requests = [];
    responses = [];
    listener = undefined;
    errorListener = undefined;
    dropReceipts = false;
    holdPrepare = false;
    held = undefined;
    holdEventQuery = false;
    heldEventQuery = undefined;
    holdNextParse = false;
    heldParse = undefined;
    holdNextTerminal = false;
    heldTerminalId = undefined;
    heldTerminals = [];
    consoleSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    recordWorkerTiming('setup:before-worker-create');
    thread = new NodeWorker(`
      const {parentPort,workerData}=require('worker_threads');
      const fs=require('fs'), ts=require(workerData.typescript);
      global.File=require('buffer').File;
      const start=Date.now(), modules=[];
      require.extensions['.ts']=(m,f)=>{
        const moduleStart=Date.now();
        m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{
          compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}
        }).outputText,f);
        if(workerData.timing) modules.push({file:require('path').basename(f),ms:Date.now()-moduleStart});
      };
      global.self={postMessage:r=>parentPort.postMessage(r),
        addEventListener:(_,fn)=>parentPort.on('message',r=>{
          if(r.type==='import-netlog-dataset' && r.payload.file.fixtureText!==undefined) {
            r.payload.file=new File([r.payload.file.fixtureText],r.payload.file.fixtureName);
          }
          fn({data:r});
        })};
      if(workerData.testBudget) {
        const budget=require(require('path').join(require('path').dirname(workerData.entry),'networkResourceBudget.ts'));
        budget.NETWORK_BUDGET_POLICY={...budget.NETWORK_BUDGET_POLICY,capacityBytes:16000000,maxRawItems:8,
          queryReserveBytes:1048576,gcReserveBytes:1048576};
      }
      require(workerData.entry);
      parentPort.postMessage(workerData.timing ? {ready:true,startedAt:start,finishedAt:Date.now(),startupMs:Date.now()-start,modules} : {ready:true});
    `, { eval: true, workerData: {
      typescript: require.resolve('typescript'),
      entry: path.join(__dirname, 'workers/analysisWorker.ts'),
      testBudget: expect.getState().currentTestName?.includes('budget four-source'),
      timing: Boolean(process.env.NETLOG_APP_WORKER_TIMING),
    } });
    recordWorkerTiming('setup:worker-created');
    const setupTest = expect.getState().currentTestName;
    thread.once('online', () => recordWorkerTiming('setup:worker-online', undefined, setupTest));
    await new Promise<void>((resolve, reject) => {
      thread.once('message', data => { recordWorkerTiming('setup:worker-ready', data, setupTest); resolve(); });
      thread.once('error', reject);
    });
    recordWorkerTiming('setup:before-client-transpile', undefined, setupTest);
    thread.on('message', (response: WorkerResponse) => {
      recordWorkerTiming('worker:response', { type: response.type, id: response.id }, setupTest);
      responses.push(response);
      if (heldTerminalId && ((response.id === heldTerminalId
        && ['success', 'error', 'task-settled'].includes(response.type))
        || (response.type === 'cancelled' && response.taskId === heldTerminalId))) {
        heldTerminals.push(response);
        return;
      }
      if (response.type === 'success' && response.resultType === 'netlog-events-query' && holdEventQuery) {
        heldEventQuery = response;
        holdEventQuery = false;
        return;
      }
      if (response.type === 'raw-replacement-receipt' && dropReceipts) return;
      if (response.type === 'success' && response.replacement && holdPrepare) {
        held = response;
        return;
      }
      listener?.(new MessageEvent('message', { data: response }));
    });
    const bridge = {
      postMessage: (request: WorkerRequest) => {
        requests.push(request);
        if ((request.type === 'parse-har' || request.type === 'parse-netlog' || request.type === 'parse-log') && request.payload instanceof File) {
          if (holdNextTerminal) {
            holdNextTerminal = false;
            heldTerminalId = request.id;
          }
          void readFile(request.payload).then(text => {
            const dispatch = () => thread.postMessage({ ...request, payload: text });
            if (holdNextParse) {
              holdNextParse = false;
              heldParse = dispatch;
            } else dispatch();
          });
        } else if (request.type === 'import-netlog-dataset') {
          void readFile(request.payload.file).then(fixtureText => thread.postMessage({
            ...request, payload: { file: { fixtureText, fixtureName: request.payload.file.name } },
          }));
        } else thread.postMessage(request);
      },
      addEventListener: (type: string, fn: (event: MessageEvent<WorkerResponse>) => void) => {
        if (type === 'message') listener = fn;
        if (type === 'error') errorListener = fn as unknown as (event: ErrorEvent) => void;
      },
      terminate: () => { void thread.terminate(); },
    };
    const source = readFileSync(path.join(__dirname, 'workers/workerClient.ts'), 'utf8')
      .replace(/import\.meta\.url/g, "'file:///synthetic/workerClient.ts'");
    const compiled = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const exports = {};
    // eslint-disable-next-line no-new-func
    new Function('require', 'exports', 'Worker', compiled)(
      (name: string) => require(name.startsWith('.') ? path.join(__dirname, 'workers', name) : name),
      exports, function () { return bridge; },
    );
    mockClient = exports as typeof Client;
    recordWorkerTiming('setup:client-ready', undefined, setupTest);
    thread.on('exit', () => errorListener?.(new ErrorEvent('error', { message: 'test Worker disposed' })));
    // Expire deliberately dropped replies quickly. Once replies are allowed,
    // keep the production deadline so the real Worker can finish inspection.
    const commit = mockClient.commitRawReplacementInWorker;
    mockClient.commitRawReplacementInWorker = (result, options) =>
      commit(result, dropReceipts ? { ...options, timeout: 40 } : options);
    recordWorkerTiming('setup:complete', undefined, setupTest);
  });

  afterEach(async () => {
    recordWorkerTiming('cleanup:start', {
      requests: requests?.map(r => ({ type: r.type, id: r.id })),
      responses: responses?.map(r => ({ type: r.type, id: r.id })),
      sessions: Array.from(findContractElements<HTMLElement>(document, '[data-local-session]')).map(
        el => ({ id: el.dataset.localSession, hidden: el.hidden, tasks: !!findContractElement(el, '.local-file-tasks') })),
    });
    cleanup();
    // AntD's static messages live outside the rendered App and keep their
    // animation-frame timers after unmount unless explicitly destroyed.
    await act(async () => { message.destroy(); await Promise.resolve(); });
    recordWorkerTiming('cleanup:dom-complete');
    styleHost.remove();
    fourPathMedia?.mockRestore();
    fourPathMedia = undefined;
    await thread.terminate();
    recordWorkerTiming('cleanup:worker-terminated');
    await Promise.all(traceThreads.map(worker => worker.terminate()));
    recordWorkerTiming('cleanup:trace-terminated');
    if (traceFlags === undefined) delete process.env.REACT_APP_ENABLE_TRACE_WORKBENCH;
    else process.env.REACT_APP_ENABLE_TRACE_WORKBENCH = traceFlags;
    consoleSpy.mockRestore();
    recordWorkerTiming('cleanup:complete');
  });

  async function loadTrace() {
    const view = render(<App />);
    const input = findContractElement<HTMLInputElement>(view.container, 'input[type=file]');
    if (!input) throw new Error('Real initial upload input missing');
    await userEvent.upload(input, new File([traceText], 'original.trace'));
    await screen.findByText('Trace 原页', {}, { timeout: 10000 });
    const client = mockTraceClients[0];
    const session = await client.createSession();
    return { client, session };
  }

  async function appendIndependent(text: string, name: string) {
    fireEvent.click(within(findContractElement<HTMLElement>(document, '.local-session-switcher')!).getByRole('button', { name: '首页与文件任务' }));
    const tasks = within(findContractElement<HTMLElement>(document, '[data-local-session]:not([hidden]) .local-file-tasks')!);
    fireEvent.click(tasks.getByRole('button', { name: '独立追加文件' }));
    await userEvent.upload(screen.getByLabelText('选择独立任务文件'), new File([text], name));
  }

  function recordFourPathEvidence(name: string, evidence: object) {
    const directory = process.env.NETLOG_FOUR_PATHS_EVIDENCE_DIR;
    if (directory) writeFileSync(path.join(directory, `${name}.json`), JSON.stringify(evidence, null, 2));
  }

  async function loadFourPathFixture(raw: object) {
    fourPathMedia = jest.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: query === '(min-width: 1152px)', media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
      dispatchEvent: () => false,
    }));
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!,
      new File([JSON.stringify(raw)], 'four-path-synthetic.json'));
    await screen.findByText('NetLog 原页', {}, { timeout: 10000 });
    const sidebar = activeViewElement('.result-workbench-sidebar');
    return { view, sidebar };
  }

  async function startFourPathDataset(sidebar: HTMLElement) {
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Data Loaded' }));
    // Flush the lazy expert view on the first visit before querying its controls.
    await act(async () => {
      await import('./components/netlog/ExpertAnalysisTab');
    });
    fireEvent.click(activeView('.netlog-workbench-content').getByRole('button', { name: '启动 Dataset 索引' }));
    await screen.findByText('Dataset 已接管专家证据视图', {}, { timeout: 15000 });
  }

  it.each([false, true])('four-path mixed original endpoints, phase bars, diagnosis and quality location (Dataset=%s)', async dataset => {
    const { sidebar } = await loadFourPathFixture(qualityFixture());
    if (dataset) await startFourPathDataset(sidebar);
    fireEvent.click(within(sidebar).getByRole('button', { name: '请求生命周期' }));
    const waterfall = await screen.findByLabelText('NetLog 请求瀑布列表');
    const row = within(waterfall).getByRole('button', { name: '打开请求 #7 详情' });
    const phase = findContractElement<HTMLElement>(row, '.netlog-request-waterfall-phase');
    let phaseTitle: string | undefined;
    if (phase) {
      fireEvent.mouseEnter(phase);
      phaseTitle = (await screen.findByRole('tooltip')).textContent || undefined;
      fireEvent.mouseLeave(phase);
    }
    const requestText = row.textContent || '';
    const diagnosisStatusText = findContractElement(document, '.netlog-workbench-content')?.textContent || '';
    const parsedResponse = responses.find((response): response is Extract<WorkerResponse, { type: 'success' }> =>
      response.type === 'success' && response.resultType === 'netlog');
    if (!parsedResponse) throw new Error('Production NetLog parse response missing');
    const outcome = parsedResponse.payload as import('./parsers/netlog/parser').AnalysisResult;
    fireEvent.click(activeView('.file-reliability').getByRole('button', { name: '文件质量报告' }));
    const qualityDialog = findContractAncestor((await screen.findByText('NetLog 文件质量报告')), '[role=dialog]') as HTMLElement;
    expect(qualityDialog).toBeInTheDocument();
    fireEvent.click(findContractElement(qualityDialog, '.file-quality-panel details > summary')!);
    fireEvent.click(within(qualityDialog).getByRole('button', { name: '定位证据' }));
    await waitFor(() => expect(window.location.hash).toMatch(/^#netlog\/(?:raw|expert\/events)$/));
    await screen.findAllByText(dataset
      ? /quarantined-original/
      : /原始 Event ID：5|当前可查事件中未找到 event#5/);
    const rawText = dataset
      ? findContractElement(document, '.result-workbench-detail-slot')?.textContent || ''
      : findContractElement(document, '.raw-evidence-detail')?.textContent || findContractElement(document, '.netlog-workbench-content')?.textContent || '';
    recordFourPathEvidence(`mixed-${dataset ? 'dataset' : 'ordinary'}`, {
      requestText, diagnosisStatusText, phaseTitle, phaseWidth: phase?.style.width,
      request: { duration: outcome.urlRequests[0].duration, endTime: outcome.urlRequests[0].endTime,
        timeline: outcome.urlRequests[0].timeline, outcome: outcome.urlRequests[0].outcome },
      quality: outcome.qualityReport?.assessment, rawText, hash: window.location.hash,
    });
    expect(requestText).toContain('150ms');
    expect(phaseTitle).toBe('连接: 60ms');
    expect(Number.parseFloat(phase!.style.width)).toBeGreaterThan(0);
    expect(diagnosisStatusText).toContain('结果未知');
    expect(outcome.qualityReport?.assessment?.availability).toBe('partial');
    expect(outcome.info.some(issue => issue.severity === 'ok')).toBe(false);
    expect(rawText).toContain('quarantined-original');
    expect(rawText).toContain('原始 Event ID：5');
    expect(rawText).toContain('$.events[5].source.id');
    expect(rawText).toContain('"id": -1');
    expect(window.location.hash).toBe(dataset ? '#netlog/expert/events' : '#netlog/raw');
  }, 25000);

  it.each([false, true])('four-path phase-only stages through the real expert performance entry (Dataset=%s)', async dataset => {
    const { sidebar } = await loadFourPathFixture(qualityFixture(true));
    if (dataset) await startFourPathDataset(sidebar);
    fireEvent.click(within(sidebar).getByRole('button', { name: '性能分析' }));
    await screen.findByText('请求耗时统计');
    const content = findContractElement(document, '.netlog-workbench-content')!;
    const row = findContractElement(content, '.waterfall-row');
    const phase = row ? findContractElement<HTMLElement>(row, '[title="TCP 连接: 60ms"]') : undefined;
    recordFourPathEvidence(`stage-only-${dataset ? 'dataset' : 'ordinary'}`, {
      hash: window.location.hash, text: content.textContent, phaseWidth: phase?.style.width,
    });
    expect(window.location.hash).toBe('#netlog/expert/performance');
    expect(row).toHaveTextContent('总耗时未知');
    expect(phase).toBeInTheDocument();
    expect(Number.parseFloat(phase!.style.width)).toBeGreaterThan(0);
    expect(content).toHaveTextContent('60ms');
    fireEvent.click(screen.getByRole('button', { name: '查看全部请求' }));
    expect(window.location.hash).toBe('#netlog/requests');
    expect(await screen.findByLabelText('NetLog 请求瀑布列表')).toHaveTextContent('总耗时未知');
  }, 25000);

  it('four-path direct expert performance entry with exact Event ID fixture', async () => {
    const { sidebar } = await loadFourPathFixture(exactFilterFixture());
    await startFourPathDataset(sidebar);
    fireEvent.click(within(sidebar).getByRole('button', { name: '性能分析' }));
    await screen.findByText('请求耗时统计');
    recordFourPathEvidence('exact-expert-entry', { hash: window.location.hash,
      performanceText: findContractElement(document, '.netlog-workbench-content')?.textContent });
    expect(window.location.hash).toBe('#netlog/expert/performance');
    expect(screen.getByRole('button', { name: '打开请求 #7 生命周期详情' })).toHaveTextContent('150ms');
  }, 25000);

  it('four-path exact Event ID edits and Back restoration', async () => {
    const { view, sidebar } = await loadFourPathFixture(exactFilterFixture());
    await startFourPathDataset(sidebar);
    fireEvent.click(within(sidebar).getByRole('button', { name: '事件列表' }));
    await screen.findByText('Dataset Events');
    await waitFor(() => expect(findContractElement(view.container, 'tr[data-row-key="5"]')).not.toBeNull());
    const beforeTime = findContractElement(view.container, 'tr[data-row-key="5"] td:nth-child(2)')?.textContent;
    // Use the existing page-size control to exercise a real second page without
    // repeatedly mounting 100 Ant Design rows in a DOM without browser layout.
    const sizeControl = await waitFor(() => within(findContractElement<HTMLElement>(view.container, '.ant-pagination-options')!).getByRole('combobox'));
    await userEvent.click(sizeControl);
    fireEvent.click(await screen.findByText('10 / page', { selector: '.ant-select-item-option-content' }));
    await waitFor(() => expect(findContractElements(view.container, '.dataset-events-panel tr[data-row-key]')).toHaveLength(10));
    fireEvent.change(screen.getByPlaceholderText('typeName'), { target: { value: 'TEST_MARKER' } });
    await waitFor(() => expect(findContractElement(view.container, 'tr[data-row-key="5"]')).toBeNull());
    await waitFor(() => expect(findContractElement(view.container, '.dataset-events-panel .ant-pagination-item-2')).not.toBeNull());
    fireEvent.click(findContractElement(view.container, '.dataset-events-panel .ant-pagination-item-2')!);
    await waitFor(() => expect(findContractElement(view.container, '.dataset-events-panel .ant-pagination-item-active')).toHaveAttribute('title', '2'));
    screen.getByPlaceholderText('typeName').focus();
    fireEvent.click(within(sidebar).getByRole('button', { name: 'SSL / TLS' }));
    fireEvent.click(await screen.findByRole('tab', { name: /-202.*ERR_CERT_AUTHORITY_INVALID/ }));
    fireEvent.click(await screen.findByRole('button', { name: '查看原事件 #5' }));
    const detail = await activeView('.result-workbench-detail-slot').findByRole('complementary', { name: '诊断证据复核' });
    await within(detail).findByText(/original-TLS-event/);
    fireEvent.keyDown(detail, { key: 'Escape' });
    await waitFor(() => expect(findContractElement(view.container, 'tr[data-row-key="5"]')).not.toBeNull());
    const exactTime = findContractElement(view.container, 'tr[data-row-key="5"] td:nth-child(2)')?.textContent;
    fireEvent.change(screen.getByPlaceholderText('sourceId'), { target: { value: '7' } });
    await waitFor(() => expect(screen.queryByText('查询中')).toBeNull());
    const editedIds = Array.from(findContractElements(view.container, '.dataset-events-panel tr[data-row-key]')).map(row => row.getAttribute('data-row-key'));
    fireEvent.click(activeEvidenceBack());
    recordFourPathEvidence('exact-progress', { beforeTime, exactTime, editedIds, backHash: window.location.hash,
      backText: findContractElement(document, '.netlog-workbench-content')?.textContent });
    expect(window.location.hash).toBe('#netlog/expert/security');
    fireEvent.click(within(sidebar).getByRole('button', { name: '事件列表' }));
    await screen.findByPlaceholderText('typeName');
    expect(screen.getByPlaceholderText('typeName')).toHaveValue('TEST_MARKER');
    expect(screen.getByPlaceholderText('sourceId')).toHaveValue('');
    await waitFor(() => expect(findContractElement(view.container, '.dataset-events-panel .ant-pagination-item-active')).toHaveAttribute('title', '2'));
    await waitFor(() => expect(screen.getByPlaceholderText('typeName')).toHaveFocus());
    const returned = { typeName: screen.getByPlaceholderText('typeName').getAttribute('value'),
      page: findContractElement(view.container, '.dataset-events-panel .ant-pagination-item-active')?.getAttribute('title'),
      focus: focusedElement()?.getAttribute('aria-label') };
    fireEvent.click(within(sidebar).getByRole('button', { name: '性能分析' }));
    await screen.findByText('请求耗时统计');
    recordFourPathEvidence('exact-filter', { beforeTime, exactTime, editedIds, returned,
      hash: window.location.hash, performanceText: findContractElement(document, '.netlog-workbench-content')?.textContent });
    expect(exactTime).toBe(beforeTime);
    expect(editedIds).not.toContain('5');
    expect(editedIds.length).toBeGreaterThan(1);
    expect(window.location.hash).toBe('#netlog/expert/performance');
    expect(screen.getByRole('button', { name: '打开请求 #7 生命周期详情' })).toHaveTextContent('150ms');
  }, 25000);

  it.each([false, true])('budget four-source real Combined A/B and both-side evidence (nonempty HAR=%s)', async nonempty => {
    const names = ['normal.har', 'normal.json', 'abnormal.har', 'abnormal.json'] as const;
    const texts: string[] = names.map(name => wp09Fixtures[name]);
    if (nonempty) {
      for (const i of [0, 2]) {
        // Existing WP09 nonempty HAR A/B evidence, with identical request IDs.
        const raw = JSON.parse(texts[i]);
        raw.log.entries = [{
          startedDateTime: '2026-07-12T00:00:01.000Z', time: 100,
          request: { method: 'GET', url: 'https://example.test/shared', headers: [] },
          response: { status: 200, headers: [], content: {
            text: i === 0 ? 'normal-body' : 'abnormal-body', mimeType: 'text/plain',
          } }, timings: { send: 1, wait: 98, receive: 1 },
        }];
        texts[i] = JSON.stringify(raw);
      }
    }
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([texts[0]], names[0]));
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    const fixtureResponses = responses;
    for (let i = 1; i < names.length; i++) {
      await appendIndependent(texts[i], names[i]);
      await waitFor(() => expect(fixtureResponses.filter(r => r.type === 'success'
        && ['har', 'netlog'].includes(r.resultType))).toHaveLength(i + 1));
      const show = await activeView('.analysis-progress-actions').findByRole('button', { name: '立即查看结果' });
      await userEvent.click(show);
      expect(await activeView('.local-session-switcher').findByRole('button', { name: '首页与文件任务' })).toBeEnabled();
    }
    const parsed = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> =>
      r.type === 'success' && ['har', 'netlog'].includes(r.resultType));
    expect(new Set(parsed.map(r => r.context?.task.fileId)).size).toBe(4);
    expect(new Set(parsed.map(r => r.rawDataId)).size).toBe(4);
    await userEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    fireEvent.click(activeView('.home-file-rail').getByRole('button', { name: '发起 A/B' }));
    let relation = within(findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!);
    fireEvent.click(relation.getByRole('radio', { name: 'Combined' }));
    for (const [label, index] of [['正常侧 HAR', 0], ['异常侧 HAR', 1], ['正常侧 NetLog', 0], ['异常侧 NetLog', 1]] as const) {
      fireEvent.click(within(relation.getByRole('radiogroup', { name: label })).getAllByRole('radio')[index]);
    }
    const beforeRequests = requests.length;
    fireEvent.click(relation.getByRole('button', { name: '发起 A/B 对比' }));
    relation = within(findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!);
    fireEvent.click(await relation.findByText(`双侧请求事实（${nonempty ? 4 : 2} 项）`, {}, { timeout: 10000 }));
    for (const [side, session, responseIndex] of [['正常侧', 'file-session-1', 1], ['异常侧', 'file-session-3', 3]] as const) {
      const section = findContractAncestor(relation.getByRole('heading', { name: `${side} NetLog` }), 'section')!;
      fireEvent.click(within(section).getByRole('button', { name: '定位原请求 #7' }));
      await waitFor(() => expect(findContractElement(view.container, `[data-local-session="${session}"]`)).not.toHaveAttribute('hidden'));
      expect(await mockClient.getRawValueInWorker(parsed[responseIndex].rawDataId!, 'events[1].source.id')).toMatchObject({ text: '7' });
      expect(await mockClient.getRawValueInWorker(parsed[responseIndex].rawDataId!, 'systemInfo.marker')).toMatchObject({
        text: side === '正常侧' ? 'normal-netlog' : 'abnormal-netlog',
      });
      fireEvent.click(within(findContractElement<HTMLElement>(document, '.relationship-return')!).getByRole('button', { name: '返回关系结果并恢复原文件位置' }));
    }
    for (const [i, comment] of [[0, '原 HAR'], [2, 'abnormal-har']] as const) {
      expect(await mockClient.getRawValueInWorker(parsed[i].rawDataId!, 'log.comment')).toMatchObject({ text: comment });
      const responseBodyMatches = !nonempty || (await mockClient.getHarResponseBodyInWorker(parsed[i].rawDataId!, 0)).text
        === (i === 0 ? 'normal-body' : 'abnormal-body');
      expect(responseBodyMatches).toBe(true);
      if (nonempty) {
        const side = i === 0 ? '正常侧' : '异常侧';
        fireEvent.click(within(findContractAncestor(relation.getByRole('heading', { name: `${side} HAR` }), 'section')!)
          .getByRole('button', { name: '定位原请求 #0' }));
        fireEvent.click(within(findContractElement<HTMLElement>(document, '.relationship-return')!).getByRole('button', { name: '返回关系结果并恢复原文件位置' }));
      }
    }
    fireEvent.click(relation.getByRole('button', { name: '结束 A/B 对比' }));
    expect(requests.slice(beforeRequests).some(r => r.type.startsWith('parse-')
      || r.type === 'release-raw-data' || r.type === 'release-netlog-dataset')).toBe(false);
    for (const result of parsed) expect(await mockClient.getRawStructureInWorker(result.rawDataId!)).toBeDefined();
  }, 45000);

  async function readTraceEvidence(client: TraceWorkbenchClient) {
    const page = await client.queryEventLog({ startUs: 0, endUs: 21000 });
    if (page?.type !== 'event-log-result' || !page.truncation.continuation) throw new Error('Real first page missing');
    expect(page.events).toHaveLength(200);
    const next = await client.queryEventLog({ startUs: 0, endUs: 21000 }, undefined, page.truncation.continuation);
    expect(next?.type).toBe('event-log-result');
    if (next?.type === 'event-log-result') expect(next.events).toHaveLength(5);
    const detail = await client.queryEventDetail(page.events[0].id);
    const evidence = await client.queryEvidence('trace:event:0');
    expect(detail.type).toBe('event-detail-result');
    expect(evidence.type).toBe('evidence-result');
    const screenshots = await client.queryScreenshotIndex();
    if (screenshots.type !== 'screenshot-index-result') throw new Error('Screenshot index missing');
    expect(screenshots.screenshots).toHaveLength(1);
    const screenshot = await client.queryScreenshot(screenshots.screenshots[0].screenshotId);
    expect(screenshot.type).toBe('screenshot-result');
    if (screenshot.type === 'screenshot-result') expect(Array.from(screenshot.screenshot.bytes)).toEqual([1, 2, 3, 4]);
    return { page, next, detail, evidence };
  }

  it('HAR problem domains and terminal commands stay scoped to the active report', async () => {
    mockRealHarPage = true;
    const media = jest.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: query === '(min-width: 1152px)', media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
      dispatchEvent: () => false,
    }));
    const canvas = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const text = (host: string) => JSON.stringify({ log: { version: '1.2', entries: [{
      startedDateTime: '2026-01-01T00:00:00.000Z', time: 2000,
      request: { method: 'GET', url: `https://${host}/reset`, headers: [] },
      response: { status: 0, headers: [], content: {} }, _error: 'net::ERR_CONNECTION_RESET',
      timings: { blocked: 0, dns: 15, connect: 25, ssl: 10, send: 1, wait: 1959, receive: 0 },
    }] } });
    try {
      window.location.hash = '#har/diagnosis';
      const view = render(<App />);
      await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([text('first.example.test')], 'first-reset.har'));
      await screen.findByText('请求详情', { selector: '.result-workbench-nav-text' }, { timeout: 15000 });
      await activeView('.result-workbench-main').findByRole('button', { name: 'first.example.test' });
      await appendIndependent(text('second.example.test'), 'second-reset.har');
      await waitFor(() => expect(responses.filter(r => r.type === 'success' && r.resultType === 'har')).toHaveLength(2));
      await userEvent.click(await activeView('.analysis-progress-actions').findByRole('button', { name: '立即查看结果' }));
      await userEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '网络问题定位' }));
      await userEvent.click(reportFile('current:har'));
      await activeView('.result-workbench-main').findByRole('button', { name: 'first.example.test' });
      const first = findContractElement(view.container, '[data-local-session]:not([hidden]) .manual-verification--netlog')!;
      await userEvent.click(reportFile('file-session-1:har'));
      const main = activeViewElement('.result-workbench-main');
      expect(within(main).queryByRole('button', { name: 'first.example.test' })).toBeNull();
      expect(within(main).getByRole('button', { name: 'second.example.test' })).toHaveAttribute('aria-pressed', 'true');
      expect(within(main).getByLabelText('待执行命令')).toHaveValue('nslookup second.example.test');
      expect(findContractAncestor(first, '[data-local-session]')).toHaveAttribute('hidden');
      fireEvent.click(within(main).getByRole('button', { name: '查看请求 · second.example.test' }));
      expect(window.location.hash).toBe('#har/requests');
      const detail = await activeView('.result-workbench-detail-slot').findByRole('complementary', { name: 'HAR 请求详情' });
      expect(detail).toHaveTextContent('second.example.test');
      fireEvent.click(within(detail).getByRole('tab', { name: 'Timing' }));
      expect(await within(detail).findByRole('region', { name: 'HAR 请求 Timing 明细' })).toBeInTheDocument();
      expect(within(detail).getByRole('group', { name: /Waiting for response：1.96 s/ })).toBeInTheDocument();
    } finally { media.mockRestore(); canvas.mockRestore(); }
  }, 45000);

  it('WP10 single HAR real App and production Worker supports manual output, feedback and stop', async () => {
    mockRealHarPage = true;
    const canvas = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const fetchDescriptor = Object.getOwnPropertyDescriptor(global, 'fetch');
    const beaconDescriptor = Object.getOwnPropertyDescriptor(navigator, 'sendBeacon');
    const fetch = jest.fn().mockRejectedValue(new Error('Unexpected default egress'));
    const beacon = jest.fn();
    Object.defineProperty(global, 'fetch', { configurable: true, value: fetch });
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
    const writes = jest.spyOn(Storage.prototype, 'setItem');
    const text = JSON.stringify({ log: { version: '1.2', entries: [{
      startedDateTime: '2026-01-01T00:00:00.000Z', time: 5000,
      request: { method: 'GET', url: 'https://example.test/wp10', headers: [] },
      response: { status: 0, headers: [], content: {} }, _error: 'net::ERR_NAME_NOT_RESOLVED',
      timings: { blocked: 0, dns: 5000, connect: -1, ssl: -1, send: 0, wait: 0, receive: 0 },
    }] } });
    try {
      window.location.hash = '#har/diagnosis';
      const view = render(<App />);
      await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([text], 'wp10-single.har'));
      await screen.findByText('请求详情', { selector: '.result-workbench-nav-text' }, { timeout: 15000 });
      const guide = await activeView('.result-workbench-main').findByRole('region', { name: '人工命令验证' });
      const controls = within(guide);
      fireEvent.change(controls.getByLabelText('验证目标域名'), { target: { value: 'example.test' } });
      fireEvent.change(controls.getByLabelText('粘贴命令输出'), { target: { value: 'Name: example.test\nAddress: 192.0.2.2' } });
      fireEvent.click(controls.getByLabelText('确认输出来自上方当前操作系统、目标和命令的一次执行'));
      fireEvent.click(controls.getByRole('button', { name: '解释并记录结果' }));
      expect(controls.getByText(/终端观察：本次 DNS 解析正常，已返回目标地址。识别到 1 个 IPv4 地址/)).toBeInTheDocument();
      fireEvent.click(controls.getByRole('button', { name: '验证后页面恢复' }));
      expect(controls.getByText(/用户反馈：恢复正常。命令验证与用户反馈都不会确认根因/)).toBeInTheDocument();
      fireEvent.click(activeView('.novice-troubleshooting-flow').getByRole('button', { name: '停止引导' }));
      fireEvent.click(controls.getByRole('button', { name: '更正最近命令结果' }));
      expect(activeView('.novice-troubleshooting-flow').getByText('引导已停止')).toBeInTheDocument();
      expect(controls.getByRole('button', { name: '解释并记录结果' })).toBeDisabled();
      expect(requests.filter(item => item.type === 'parse-har')).toHaveLength(1);
      expect(responses.some(item => item.type === 'success' && item.resultType === 'har')).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
      expect(beacon).not.toHaveBeenCalled();
      expect(writes.mock.calls.every(([key]) => key === 'netlog-theme' || key.startsWith('netlog-workbench-sidebar-collapsed-v1-'))).toBe(true);
      expect(writes.mock.calls.some(([, value]) => /example\.test|192\.0\.2\.2|验证|诊断/.test(value))).toBe(false);
    } finally {
      canvas.mockRestore();
      writes.mockRestore();
      if (fetchDescriptor) Object.defineProperty(global, 'fetch', fetchDescriptor);
      else Reflect.deleteProperty(global, 'fetch');
      if (beaconDescriptor) Object.defineProperty(navigator, 'sendBeacon', beaconDescriptor);
      else Reflect.deleteProperty(navigator, 'sendBeacon');
    }
  }, 45000);

  it('WP09 real independent HAR A/B preserves both Worker origins and routes identical request IDs to the selected side', async () => {
    const text = JSON.stringify({ log: { version: '1.2', creator: { name: 'synthetic', version: '1' }, entries: [{
      startedDateTime: '2026-07-12T00:00:01.000Z', time: 100,
      request: { method: 'GET', url: 'https://example.test/shared', headers: [] },
      response: { status: 200, headers: [], content: { text: 'normal-body', mimeType: 'text/plain' } },
      timings: { send: 1, wait: 98, receive: 1 },
    }], comment: 'normal-file' } });
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([text], 'same.har'));
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    await appendIndependent(text.replace('normal-body', 'abnormal-body').replace('normal-file', 'abnormal-file'), 'same.har');
    await waitFor(() => expect(responses.filter(r => r.type === 'success' && r.resultType === 'har')).toHaveLength(2));
    fireEvent.click(await activeView('.analysis-progress-actions').findByRole('button', { name: '立即查看结果' }));
    const parsed = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success' && r.resultType === 'har');
    const homeButton = await activeView('.local-session-switcher').findByRole('button', { name: '首页与文件任务' });
    await waitFor(() => expect(homeButton).toBeEnabled());
    fireEvent.click(homeButton);
    const panel = findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!;
    let relation = within(panel);
    fireEvent.click(activeView('.home-file-rail').getByRole('button', { name: '发起 A/B' }));
    const choose = (label: string, index: number) => fireEvent.click(within(relation.getByRole('radiogroup', { name: label })).getAllByRole('radio')[index]);
    choose('正常侧 HAR', 0);
    choose('异常侧 HAR', 1);
    const beforeRequests = requests.length;
    fireEvent.click(relation.getByRole('button', { name: '发起 A/B 对比' }));
    relation = within(findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!);
    fireEvent.click(await relation.findByText('双侧请求事实（2 项）', {}, { timeout: 10000 }));
    const baseline = findContractAncestor(relation.getByRole('heading', { name: '正常侧 HAR' }), 'section')!;
    const current = findContractAncestor(relation.getByRole('heading', { name: '异常侧 HAR' }), 'section')!;
    const baselineRequest = findContractAncestor(within(baseline).getByText('定位原请求 #0'), 'button')!;
    expect(baselineRequest).toHaveRole('button');
    expect(baselineRequest).toHaveAccessibleName('定位原请求 #0');
    expect(baselineRequest).toBeVisible();
    // Exercise the real HAR page when comparison navigation enters it.
    mockRealHarPage = true;
    fireEvent.click(baselineRequest);
    await waitFor(() => expect(findContractElement(view.container, '[data-local-session="current"]')).not.toHaveAttribute('hidden'));
    expect(window.location.hash).toBe('#har/requests');
    expect(await mockClient.getHarResponseBodyInWorker(parsed[0].rawDataId!, 0)).toMatchObject({ text: 'normal-body' });
    const returnToRelationship = () => {
      const button = findContractAncestor(within(findContractElement<HTMLElement>(document, '.relationship-return')!)
        .getByText('返回关系结果并恢复原文件位置'), 'button')!;
      expect(button).toHaveRole('button');
      expect(button).toHaveAccessibleName('返回关系结果并恢复原文件位置');
      expect(button).toBeVisible();
      fireEvent.click(button);
    };
    returnToRelationship();
    const currentRequest = findContractAncestor(within(current).getByText('定位原请求 #0'), 'button')!;
    expect(currentRequest).toHaveRole('button');
    expect(currentRequest).toHaveAccessibleName('定位原请求 #0');
    expect(currentRequest).toBeVisible();
    fireEvent.click(currentRequest);
    await waitFor(() => expect(findContractElement(view.container, '[data-local-session="file-session-1"]')).not.toHaveAttribute('hidden'));
    expect(await mockClient.getHarResponseBodyInWorker(parsed[1].rawDataId!, 0)).toMatchObject({ text: 'abnormal-body' });
    returnToRelationship();
    fireEvent.click(relation.getByRole('button', { name: '结束 A/B 对比' }));
    expect(requests.slice(beforeRequests).some(r => r.type === 'parse-har' || r.type === 'release-raw-data')).toBe(false);
    expect(await mockClient.getRawValueInWorker(parsed[0].rawDataId!, 'log.comment')).toMatchObject({ text: 'normal-file' });
    expect(await mockClient.getRawValueInWorker(parsed[1].rawDataId!, 'log.comment')).toMatchObject({ text: 'abnormal-file' });
  }, 25000);

  it('file release confirms, releases only its Worker origin, and remounts the home intake', async () => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([harText], 'release-first.har'));
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    await appendIndependent(harText.replace('原 HAR', '保留 HAR'), 'keep.har');
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    await waitFor(() => expect(responses.filter(r => r.type === 'success' && r.resultType === 'har')).toHaveLength(2));
    await userEvent.click(await activeView('.analysis-progress-actions').findByRole('button', { name: '立即查看结果' }));
    const parsed = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success' && r.resultType === 'har');
    const goHome = () => fireEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    await waitFor(() => expect(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' })).toBeEnabled());
    goHome();
    await waitFor(() => expect(findContractElement(view.container, '.home-file-rail')).not.toBeNull());
    const openMenu = () => fireEvent.click(activeView('.home-file-rail').getByRole('button', { name: 'release-first.har 文件操作' }));
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: '释放文件' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /取\s*消/ }));
    expect(requests.some(r => r.type === 'release-raw-data' && r.payload.rawDataId === parsed[0].rawDataId)).toBe(false);
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: '释放文件' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认释放' }));
    await waitFor(() => expect(activeView('.local-file-tasks').queryByText('release-first.har')).toBeNull());
    expect(await mockClient.getRawValueInWorker(parsed[1].rawDataId!, 'log.comment')).toMatchObject({ text: '保留 HAR' });
    expect(requests.filter(r => r.type === 'release-raw-data' && r.payload.rawDataId === parsed[0].rawDataId)).toHaveLength(1);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, '[data-local-session="current"] .upload-console-main input[type=file]')!, new File([harText], 'again.har'));
    await waitFor(() => expect(activeView('.analysis-progress-actions').getByRole('button', { name: '立即查看结果' })).toBeEnabled(), { timeout: 10000 });
    fireEvent.click(activeView('.analysis-progress-actions').getByRole('button', { name: '立即查看结果' }));
    await waitFor(() => expect(window.location.hash).toBe('#har/summary'));
    expect(screen.queryByText('导入诊断文件')).toBeNull();
    goHome();
    await waitFor(() => expect(activeView('.local-file-tasks').getByText('again.har')).toBeInTheDocument());
    expect(activeView('.local-file-tasks').getByRole('button', { name: 'keep.har 文件操作' })).toBeEnabled();
    fireEvent.click(activeView('.local-file-tasks').getByRole('button', { name: 'keep.har 文件操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '释放文件' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认释放' }));
    await waitFor(() => expect(findContractElement(view.container, '[data-local-session="file-session-1"]')).toBeNull());
    expect(activeView('.local-file-tasks').getByText('again.har')).toBeInTheDocument();
    const replacement = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success' && r.resultType === 'har')[2];
    expect(await mockClient.getRawValueInWorker(replacement.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
  }, 30000);

  it.each(['failed', 'deferred', 'rejected'] as const)('file release %s retains its task until an explicit successful retry', async status => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([harText], 'retry.har'));
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    await waitFor(() => expect(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' })).toBeEnabled());
    fireEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    const originalAck = mockClient.getWorkerReleaseAck;
    const spy = status === 'failed'
      ? jest.spyOn(mockClient, 'releaseRawDataInWorker').mockRejectedValueOnce(new Error('synthetic release failure'))
      : jest.spyOn(mockClient, 'getWorkerReleaseAck').mockImplementationOnce(releaseId => {
        const ack = originalAck(releaseId);
        if (!ack) throw new Error('Missing real release acknowledgment');
        return status === 'deferred'
          ? { ...ack, status: 'deferred', activeLeaseCount: 1, storeEntryPresent: true }
          : { ...ack, status: 'rejected', reason: 'owner-mismatch' };
      });
    try {
      fireEvent.click(activeView('.local-file-tasks').getByRole('button', { name: 'retry.har 文件操作' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: '释放文件' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认释放' }));
      await waitFor(() => expect(activeView('.local-file-tasks').getByRole('status')).toHaveTextContent(
        status === 'failed' ? 'synthetic release failure' : status === 'deferred' ? '仍有查询占用资源' : 'Worker 拒绝了资源释放'));
      expect(activeView('.local-file-tasks').getByText('retry.har')).toBeInTheDocument();
      expect(activeView('.local-file-tasks').getByRole('button', { name: '打开报告' })).toBeDisabled();
      fireEvent.click(activeView('.local-file-tasks').getByRole('button', { name: 'retry.har 文件操作' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: '重试释放' }));
      await waitFor(() => expect(activeView('.local-file-tasks').queryByText('retry.har')).toBeNull());
    } finally {
      spy.mockRestore();
    }
  }, 20000);

  it('file release lists both legacy paired sources before releasing their real origins', async () => {
    const residents = await loadBoth();
    await waitFor(() => expect(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' })).toBeEnabled());
    fireEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    fireEvent.click(activeView('.local-file-tasks').getByRole('button', { name: 'original.har 文件操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '释放文件' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('original.har')).toBeInTheDocument();
    expect(dialog.getByText('original.json')).toBeInTheDocument();
    expect(dialog.getByText(/将一起释放/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: '确认释放' }));
    await waitFor(() => expect(activeView('.local-file-tasks').queryByText('original.har')).toBeNull());
    expect(requests.filter(r => r.type === 'release-raw-data' && r.payload.rawDataId === residents.har.rawDataId)).toHaveLength(1);
    expect(requests.filter(r => r.type === 'release-raw-data' && r.payload.rawDataId === residents.netlog.rawDataId)).toHaveLength(1);
  }, 25000);

  it('file release closes its Trace owner while an independent HAR remains queryable', async () => {
    const { client } = await loadTrace();
    await readTraceEvidence(client);
    await appendIndependent(harText, 'keep-trace-test.har');
    await waitFor(() => expect(responses.some(r => r.type === 'success' && r.resultType === 'har')).toBe(true));
    fireEvent.click(await activeView('.analysis-progress-actions').findByRole('button', { name: '立即查看结果' }));
    await waitFor(() => expect(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' })).toBeEnabled());
    fireEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    fireEvent.click(activeView('.local-file-tasks').getByRole('button', { name: 'original.trace 文件操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '释放文件' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认释放' }));
    await waitFor(() => expect(activeView('.local-file-tasks').queryByText('original.trace')).toBeNull());
    expect(client.getSnapshot().status).toBe('released');
    expect(traceRequests[0].filter(r => r.type === 'workbench-request' && r.request.type === 'release-session')).toHaveLength(1);
    const har = responses.find((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success' && r.resultType === 'har')!;
    expect(await mockClient.getRawValueInWorker(har.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
  }, 25000);

  it('homepage explicit file chooser opens the original upload input', () => {
    const view = render(<App />);
    const input = findContractElement<HTMLInputElement>(view.container, '.upload-console-main input[type=file]')!;
    const click = jest.spyOn(input, 'click').mockImplementation(() => {});
    fireEvent.click(findContractElement<HTMLButtonElement>(view.container, '.diagnostic-upload-choose')!);
    expect(click).toHaveBeenCalledTimes(1);
    click.mockRestore();
  });

  it('opens each completed report from the task page and reupload releases only its owner', async () => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, [
      new File([harText], 'first.har'), new File([netlogText], 'second.json'),
    ]);
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
    const parsed = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success');
    const har = parsed.find(r => r.resultType === 'har')!;
    const netlog = parsed.find(r => r.resultType === 'netlog')!;
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('first.har'), 'li')!).getByRole('button', { name: '打开报告' }));
    expect(await screen.findByText('HAR 原页')).toBeVisible();
    expect(window.location.hash).toBe('#har/summary');
    fireEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('second.json'), 'li')!).getByRole('button', { name: '打开报告' }));
    await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
    fireEvent.click(activeView('.result-navigation__actions').getByRole('button', { name: /重新上传/ }));
    await waitFor(() => expect(mockClient.getWorkerResourceState(netlog.rawDataId!)).toBe('released'));
    await waitFor(() => expect(activeView('.local-file-tasks').queryByText('second.json')).toBeNull());
    expect(activeView('.local-file-tasks').getByText('first.har')).toBeInTheDocument();
    expect(await mockClient.getRawValueInWorker(har.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(screen.getByLabelText('选择诊断文件')).toBeInTheDocument();
  }, 20000);

  it.each([
    { owner: 'current', append: false }, { owner: 'independent', append: false }, { owner: 'current', append: true },
  ])('routes an import after reuploading $owner (independent picker=$append)', async ({ owner, append }) => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, [
      new File([harText], 'first.har'), new File([netlogText], 'second.json'),
    ]);
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
    const releasedName = owner === 'current' ? 'first.har' : 'second.json';
    const retainedName = owner === 'current' ? 'second.json' : 'first.har';
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText(releasedName), 'li')!).getByRole('button', { name: '打开报告' }));
    await waitFor(() => expect(activeView('.result-navigation__actions').getByRole('button', { name: /重新上传/ })).toBeEnabled());
    fireEvent.click(activeView('.result-navigation__actions').getByRole('button', { name: /重新上传/ }));
    await waitFor(() => expect(activeView('.local-file-tasks').queryByText(releasedName)).toBeNull());
    expect(activeView('.local-file-tasks').getByText(retainedName)).toBeInTheDocument();
    const input = append ? screen.getByLabelText<HTMLInputElement>('选择独立任务文件')
      : findContractElement<HTMLInputElement>(view.container, '[data-local-session="current"] .upload-console-main input[type=file]')!;
    await userEvent.upload(input, new File([harText], 'replacement.har'));
    let appendPickerVisible = false;
    if (append) {
      const task = within(findContractAncestor(activeView('.local-file-tasks').getByText('replacement.har'), 'li')!);
      await task.findByRole('button', { name: '打开报告' }, { timeout: 10000 });
      appendPickerVisible = Boolean(activeView('.upload-console-main').getByLabelText('选择诊断文件'));
    } else {
      await waitFor(() => {
        if (screen.getAllByText('HAR 原页').filter(element => findContractAncestor(element, '[data-local-session]:not([hidden])')).length !== 1) {
          throw new Error('Expected a single visible HAR report');
        }
      }, { timeout: 10000 });
      appendPickerVisible = activeView('.local-session-switcher').queryByText('replacement.har') !== null
        && window.location.hash === '#har/summary';
    }
    expect(append ? appendPickerVisible : true).toBe(true);
  }, 25000);

  it('keeps the newly opened report route when an earlier release completes', async () => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, [
      new File([harText], 'release-current.har'), new File([netlogText], 'open-during-release.json'),
    ]);
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
    const release = mockClient.releaseRawDataInWorker;
    let resume: (() => void) | undefined;
    const spy = jest.spyOn(mockClient, 'releaseRawDataInWorker').mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => { resume = resolve; });
      return release(...args);
    });
    try {
      fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('release-current.har'), 'li')!).getByRole('button', { name: '打开报告' }));
      await screen.findByText('HAR 原页');
      fireEvent.click(activeView('.result-navigation__actions').getByRole('button', { name: /重新上传/ }));
      await waitFor(() => expect(resume).toBeDefined());
      fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('open-during-release.json'), 'li')!).getByRole('button', { name: '打开报告' }));
      await waitFor(() => expect(window.location.hash).toBe('#netlog/conclusion'));
      act(() => resume?.());
      await waitFor(() => expect(findContractElement(view.container, '[data-local-session="current"] .local-file-tasks')).toBeNull());
      expect(window.location.hash).toBe('#netlog/conclusion');
      expect(activeView('.result-navigation__actions').getByRole('button', { name: /重新上传/ })).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  }, 20000);

  it.each(['picker', 'drop'])('DISC queue %s registers HAR, NetLog and invalid file independently', async entry => {
    const view = render(<React.StrictMode><App /></React.StrictMode>);
    const files = [
      new File([harText], 'queue.har'),
      new File([netlogText], 'queue.json'),
      new File(['not a diagnostic file'], 'broken.json'),
    ];
    const input = findContractElement<HTMLInputElement>(view.container, '.upload-console-main input[type=file]')!;
    if (entry === 'picker') await userEvent.upload(input, files);
    else fireEvent.drop(findContractElement(view.container, '.ant-upload-drag')!, {
      dataTransfer: { files, items: files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file })) },
    });
    await waitFor(() => {
      const tasks = activeView('.local-file-tasks');
      files.forEach(file => expect(tasks.getByText(file.name)).toBeInTheDocument());
    });
    const failed = await activeView('.local-file-tasks').findByText('失败', {}, { timeout: 10000 });
    expect(failed).toHaveAttribute('data-outcome', 'error');
    expect(findContractElement(failed, 'svg')).toHaveAttribute('data-icon', 'close-circle');
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
    const successes = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success');
    const h = successes.find(r => r.resultType === 'har')!, n = successes.find(r => r.resultType === 'netlog')!;
    expect(await mockClient.getRawValueInWorker(h.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(n.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
    expect(requests.filter(r => r.type === 'parse-har' || r.type === 'parse-netlog')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '解除 Combined 关系' })).toBeNull();
  }, 20000);

  it.each(['picker', 'drop'])('DISC queue appends B by %s while A parses and starts B only after actual settlement', async entry => {
    holdNextParse = true;
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([harText], 'active-A.har'));
    await waitFor(() => expect(heldParse).toBeDefined());
    const tasks = activeView('.local-file-tasks');
    expect(tasks.getByRole('button', { name: '独立追加文件' })).toBeEnabled();
    const file = new File([netlogText], 'queued-B.json');
    if (entry === 'picker') await userEvent.upload(tasks.getByLabelText('选择独立任务文件'), file);
    else fireEvent.drop(findContractElement(view.container, '.analysis-progress-panel')!, { dataTransfer: { files: [file] } });
    expect(activeView('.local-file-tasks').getByText('queued-B.json')).toBeInTheDocument();
    expect(activeView('.local-file-tasks').getByText('排队中')).toBeInTheDocument();
    expect(requests.filter(r => r.type === 'parse-netlog')).toHaveLength(0);
    act(() => heldParse?.());
    await waitFor(() => expect(requests.some(r => r.type === 'parse-netlog')).toBe(true), { timeout: 10000 });
    const first = requests.find(r => r.type === 'parse-har')!;
    expect(responses.some(r => r.type === 'task-settled' && r.id === first.id)).toBe(true);
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
  }, 20000);

  it('DISC queue cancellation waits for B stop receipt, keeps A usable and continues C', async () => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([harText], 'survivor-A.har'));
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    const original = responses.find((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success' && r.resultType === 'har')!;
    fireEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    holdNextTerminal = true;
    await userEvent.upload(activeView('.local-file-tasks').getByLabelText('选择独立任务文件'), [
      new File([netlogText], 'cancel-B.json'), new File([harText.replace('原 HAR', '继续 C')], 'continue-C.har'),
    ]);
    await waitFor(() => expect(heldTerminals.some(r => r.type === 'success')).toBe(true), { timeout: 10000 });
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('cancel-B.json'), 'li')!).getByRole('button', { name: '取消任务' }));
    await waitFor(() => expect(heldTerminals.some(r => r.type === 'cancelled')).toBe(true));
    expect(activeView('.local-file-tasks').getByText('已请求取消')).toBeInTheDocument();
    expect(requests.filter(r => r.type === 'parse-har')).toHaveLength(1);
    expect(await mockClient.getRawValueInWorker(original.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('survivor-A.har'), 'li')!).getByRole('button', { name: '打开报告' }));
    expect(screen.getByText('HAR 原页')).toBeInTheDocument();
    fireEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    act(() => {
      const receipts = heldTerminals;
      heldTerminalId = undefined;
      const stopped = receipts.find(r => r.type === 'cancelled')!;
      listener?.(new MessageEvent('message', { data: stopped }));
      receipts.filter(r => r !== stopped).forEach(r => listener?.(new MessageEvent('message', { data: r })));
    });
    await waitFor(() => expect(activeView('.local-file-tasks').getByText('已取消')).toBeInTheDocument());
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
    expect(requests.filter(r => r.type === 'parse-har')).toHaveLength(2);
    expect(requests.some(r => r.type === 'release-raw-data' && r.payload.rawDataId === original.rawDataId)).toBe(false);
    expect(await mockClient.getRawValueInWorker(original.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
  }, 20000);

  it('DISC queue preserves production two-source budget and continues after rejection', async () => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, [
      new File([harText], 'budget-A.har'), new File([netlogText], 'budget-B.json'),
      new File([harText], 'over-budget.har'), new File(['unknown'], 'after-failure.json'),
    ]);
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByText('失败')).toHaveLength(2), { timeout: 10000 });
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
    expect(activeView('.local-file-tasks').getByText(/resource-stop/)).toBeInTheDocument();
    expect(within(findContractAncestor(activeView('.local-file-tasks').getByText('after-failure.json'), 'li')!).getByRole('alert')).toHaveTextContent('无法确认文件类型');
    const successes = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success');
    expect(await mockClient.getRawValueInWorker(successes.find(r => r.resultType === 'har')!.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(successes.find(r => r.resultType === 'netlog')!.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
  }, 20000);

  it('DISC queue format confirmation stays with its file while other files continue', async () => {
    const ambiguous = JSON.stringify({ ...JSON.parse(netlogText), ...JSON.parse(harText) });
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, [
      new File([ambiguous], 'choice.json'), new File([harText], 'independent.har'),
    ]);
    await waitFor(() => expect(activeView('.local-file-tasks').getByText('待确认格式')).toBeInTheDocument());
    await waitFor(() => expect(activeView('.local-file-tasks').getByRole('button', { name: '打开报告' })).toBeInTheDocument(), { timeout: 10000 });
    expect(requests.filter(r => r.type === 'parse-netlog')).toHaveLength(0);
    fireEvent.click(activeView('.upload-console-main').getByRole('button', { name: '使用 Chrome NetLog 打开' }));
    // Existing strict validation still rejects conflicting root signatures.
    // A user's choice applies to this file and cannot promote another report.
    await waitFor(() => expect(within(findContractAncestor(activeView('.local-file-tasks').getByText('choice.json'), 'li')!).getByRole('alert')).toHaveTextContent('不匹配'));
    expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(1);
    expect(requests.filter(r => r.type === 'parse-netlog')).toHaveLength(0);
    await userEvent.upload(activeView('.local-file-tasks').getByLabelText('选择独立任务文件'), new File([netlogText], 'confirmed-independent.json'));
    await screen.findByText('NetLog 原页', {}, { timeout: 10000 });
    fireEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
    expect(requests.filter(r => r.type === 'parse-har')).toHaveLength(1);
    expect(requests.filter(r => r.type === 'parse-netlog')).toHaveLength(1);
  }, 20000);

  it('DISC queue bounds waiting registration and cancels a queued file without reading it', async () => {
    holdNextParse = true;
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([harText], 'hold.har'));
    await waitFor(() => expect(heldParse).toBeDefined());
    const files = Array.from({ length: 33 }, (_, index) => new File(['unknown'], `waiting-${index}.json`));
    await userEvent.upload(activeView('.local-file-tasks').getByLabelText('选择独立任务文件'), files);
    expect(activeView('.local-file-tasks').getAllByText('排队中')).toHaveLength(32);
    expect(activeView('.local-file-tasks').queryByText('waiting-32.json')).toBeNull();
    expect(activeView('.local-file-tasks').getByRole('alert')).toHaveTextContent('本次接收 32 份文件；因队列已满未接收 1 份');
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('waiting-0.json'), 'li')!).getByRole('button', { name: '取消任务' }));
    expect(activeView('.local-file-tasks').getByText('已取消')).toBeInTheDocument();
    expect(requests.filter(r => r.type.startsWith('parse-'))).toHaveLength(1);
    act(() => heldParse?.());
    await waitFor(() => expect(activeView('.upload-console-main').getByRole('button', { name: '立即查看结果' })).toBeInTheDocument());
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('hold.har'), 'li')!).getByRole('button', { name: '取消任务' }));
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByText('已取消')).toHaveLength(2));
  }, 10000);

  async function startQueueEvidenceReports() {
    const view = render(<App />);
    const completedHar = JSON.parse(harText);
    completedHar.log.entries = [{
      startedDateTime: '2026-07-12T00:00:01.000Z', time: 100,
      request: { method: 'GET', url: 'https://example.test/queue-evidence', headers: [] },
      response: { status: 200, headers: [], content: {} },
      timings: { send: 1, wait: 98, receive: 1 },
    }];
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!,
      new File([JSON.stringify(completedHar)], 'completed.har'));
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    const original = responses.find((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success' && r.resultType === 'har')!;
    holdNextParse = true;
    await appendIndependent(netlogText, 'active-A.json');
    await waitFor(() => expect(heldParse).toBeDefined());
    return { view, original };
  }

  it('DISC queue large homepage drop rejects overflow once and admits only an explicit retry', async () => {
    const { view, original } = await startQueueEvidenceReports();
    const files = Array.from({ length: 1000 }, (_, index) => new File([harText], `bulk-${index}.har`));
    const rejectedName = jest.spyOn(files[32], 'name', 'get');
    fireEvent.drop(findContractElement(view.container, '.analysis-progress-panel')!, { dataTransfer: { files } });
    const tasks = activeView('.local-file-tasks');
    expect(tasks.getAllByText('排队中')).toHaveLength(32);
    expect(tasks.getAllByRole('alert')).toHaveLength(1);
    expect(tasks.getByRole('alert')).toHaveTextContent('本次接收 32 份文件；因队列已满未接收 968 份');
    expect(tasks.getByRole('alert')).toHaveTextContent('腾出名额后可重新选择');
    expect(tasks.queryByText('bulk-32.har')).toBeNull();
    expect(activeView('.home-file-rail').queryByText('bulk-32.har')).toBeNull();
    expect(findContractElements(view.container, '[data-local-session]:not([hidden]) .home-file-item')).toHaveLength(34);
    expect(rejectedName).not.toHaveBeenCalled();
    rejectedName.mockRestore();
    expect(requests.filter(r => r.type.startsWith('parse-'))).toHaveLength(2);
    fireEvent.click(within(findContractAncestor(tasks.getByText('bulk-0.har'), 'li')!).getByRole('button', { name: '取消任务' }));
    expect(activeView('.local-file-tasks').getAllByText('排队中')).toHaveLength(31);
    // Freeing a slot does not automatically register the rejected file.
    expect(activeView('.local-file-tasks').queryByText('bulk-32.har')).toBeNull();
    await userEvent.upload(activeView('.local-file-tasks').getByLabelText('选择独立任务文件'), files[32]);
    expect(activeView('.local-file-tasks').getAllByText('排队中')).toHaveLength(32);
    expect(activeView('.local-file-tasks').queryByRole('alert')).toBeNull();
    expect(activeView('.local-file-tasks').getByText('bulk-32.har')).toBeInTheDocument();
    const queuedCancelButtons = Array.from({ length: 32 }, (_, index) =>
      within(findContractAncestor(activeView('.local-file-tasks').getByText(`bulk-${index + 1}.har`), 'li')!)
        .getByText('取消任务', { selector: 'button' }));
    act(() => { queuedCancelButtons.forEach(button => fireEvent.click(button)); });
    expect(activeView('.local-file-tasks').queryByText('排队中')).toBeNull();
    expect(await mockClient.getRawValueInWorker(original.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    await finishQueueEvidenceNetlog(original.rawDataId!);
  }, 20000);

  it('DISC queue allows HAR evidence export while NetLog parsing is pending', async () => {
    const { original } = await startQueueEvidenceReports();
    mockRealHarPage = true;
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('completed.har'), 'li')!).getByRole('button', { name: '打开报告' }));
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '请求详情' }));
    const request = await screen.findByText('queue-evidence');
    fireEvent.click(findContractAncestor(request, '.ant-table-row')!);
    fireEvent.click(await screen.findByRole('tab', { name: 'Network' }));
    fireEvent.click(await screen.findByRole('button', { name: '导出请求摘要' }));
    const exportContent = await screen.findByLabelText<HTMLTextAreaElement>('导出内容');
    const handoff = findContractAncestor<HTMLElement>(exportContent, '[role="dialog"]')!;
    expect(exportContent.value).toContain('https://example.test/queue-evidence');
    expect(within(handoff).getByRole('button', { name: '下载文件' })).toBeEnabled();
    fireEvent.click(within(handoff).getByRole('button', { name: /取\s*消/ }));
    await waitFor(() => expect(screen.queryByLabelText('导出内容')).toBeNull());
    expect(await mockClient.getRawValueInWorker(original.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(requests.some(r => r.type === 'release-raw-data' && r.payload.rawDataId === original.rawDataId)).toBe(false);
  }, 20000);

  async function finishQueueEvidenceNetlog(harRawDataId: string) {
    act(() => heldParse?.());
    const netlogReport = await waitFor(() => {
      const task = findContractAncestor(activeView('.local-file-tasks').getByText('active-A.json'), 'li')!;
      return within(task).getByRole('button', { name: '打开报告' });
    }, { timeout: 10000 });
    const originalTask = findContractAncestor(activeView('.local-file-tasks').getByText('completed.har'), 'li')!;
    expect(within(originalTask).getByRole('button', { name: '打开报告' })).toBeEnabled();
    expect(requests.filter(r => r.type.startsWith('parse-'))).toHaveLength(2);
    const netlog = responses.find((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success' && r.resultType === 'netlog')!;
    expect(await mockClient.getRawValueInWorker(netlog.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
    expect(requests.some(r => r.type === 'release-raw-data' && [harRawDataId, netlog.rawDataId].includes(r.payload.rawDataId))).toBe(false);
    return { netlogReport, netlog };
  }

  it('DISC queue allows NetLog evidence export after parsing resumes', async () => {
    const { original } = await startQueueEvidenceReports();
    const harTask = findContractAncestor(activeView('.local-file-tasks').getByText('completed.har'), 'li')!;
    fireEvent.click(within(harTask).getByRole('button', { name: '打开报告' }));
    fireEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    const { netlogReport, netlog } = await finishQueueEvidenceNetlog(original.rawDataId!);
    fireEvent.click(netlogReport);
    fireEvent.mouseEnter(activeView('.result-navigation__actions').getByRole('button', { name: /导出报告/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /JSON 数据/ }));
    const jsonContent = await screen.findByLabelText<HTMLTextAreaElement>('导出内容');
    const preview = findContractAncestor<HTMLElement>(jsonContent, '[role="dialog"]')!;
    expect(JSON.parse(jsonContent.value).overview.totalEvents).toBe(2);
    expect(within(preview).getByRole('button', { name: /下载/ })).toBeEnabled();
    fireEvent.click(within(preview).getByRole('button', { name: /取\s*消/ }));
    await waitFor(() => expect(screen.queryByLabelText('导出内容')).toBeNull());
    expect(requests.some(r => r.type === 'release-raw-data' && [original.rawDataId, netlog.rawDataId].includes(r.payload.rawDataId))).toBe(false);
  }, 20000);

  it('DISC queue reentrant homepage drops reserve slots before React commits', async () => {
    holdNextParse = true;
    const view = render(<React.StrictMode><App /></React.StrictMode>);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([harText], 'reentrant-A.har'));
    await waitFor(() => expect(heldParse).toBeDefined());
    const first = Array.from({ length: 31 }, (_, index) => new File(['unknown'], `first-${index}.json`));
    const second = Array.from({ length: 33 }, (_, index) => new File(['unknown'], `second-${index}.json`));
    const dropTarget = findContractElement(view.container, '.analysis-progress-panel')!;
    // Both drops must share one batch to exercise reentrant queue admission.
    // eslint-disable-next-line testing-library/no-unnecessary-act
    act(() => {
      fireEvent.drop(dropTarget, { dataTransfer: { files: first } });
      fireEvent.drop(dropTarget, { dataTransfer: { files: second } });
    });
    const tasks = activeView('.local-file-tasks');
    expect(tasks.getAllByText('排队中')).toHaveLength(32);
    expect(tasks.getByText('first-30.json')).toBeInTheDocument();
    expect(tasks.getByText('second-0.json')).toBeInTheDocument();
    expect(tasks.queryByText('second-1.json')).toBeNull();
    expect(tasks.getAllByRole('alert')).toHaveLength(1);
    expect(tasks.getByRole('alert')).toHaveTextContent('本次接收 1 份文件；因队列已满未接收 32 份');
    fireEvent.drop(dropTarget, { dataTransfer: { files: [second[1]] } });
    expect(activeView('.local-file-tasks').getByRole('alert')).toHaveTextContent('本次接收 0 份文件；因队列已满未接收 1 份');
    expect(activeView('.local-file-tasks').getAllByText('排队中')).toHaveLength(32);
    expect(requests.filter(r => r.type.startsWith('parse-'))).toHaveLength(1);
  }, 10000);

  it('DISC queue cancels a ready candidate without leaking its raw slot or changing A', async () => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([harText], 'accepted-A.har'));
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    const original = responses.find((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success' && r.resultType === 'har')!;
    await appendIndependent(netlogText, 'ready-B.json');
    await waitFor(() => expect(activeView('.analysis-progress-actions').getByRole('button', { name: '立即查看结果' })).toBeInTheDocument(), { timeout: 10000 });
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('ready-B.json'), 'li')!).getByRole('button', { name: '取消任务' }));
    await waitFor(() => expect(activeView('.local-file-tasks').getByText('已取消')).toBeInTheDocument());
    const candidate = responses.find((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success' && r.resultType === 'netlog')!;
    expect(requests.some(r => r.type === 'release-raw-data' && r.payload.rawDataId === candidate.rawDataId)).toBe(true);
    expect(await mockClient.getRawValueInWorker(original.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    await userEvent.upload(activeView('.local-file-tasks').getByLabelText('选择独立任务文件'), new File([netlogText], 'after-ready-cancel.json'));
    await screen.findByText('NetLog 原页', {}, { timeout: 10000 });
    expect(requests.filter(r => r.type === 'parse-netlog')).toHaveLength(2);
  }, 20000);

  it('DISC queue confirmation keeps the chosen format at 32 waiting slots and retries after cancellation', async () => {
    holdNextParse = true;
    const view = render(<App />);
    fireEvent.click(activeView('.upload-console-main').getByRole('button', { name: '指定文件格式' }));
    fireEvent.click(activeView('.upload-console-main').getByRole('button', { name: 'HAR' }));
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, [
      new File([netlogText], 'confirm-full.json'), new File([harText], 'running-A.har'),
    ]);
    await waitFor(() => expect(within(findContractAncestor(activeView('.local-file-tasks').getByText('confirm-full.json'), 'li')!).getByRole('alert')).toHaveTextContent('不匹配'));
    await waitFor(() => expect(heldParse).toBeDefined());
    await userEvent.upload(activeView('.local-file-tasks').getByLabelText('选择独立任务文件'),
      Array.from({ length: 32 }, (_, index) => new File(['unknown'], `full-${index}.json`)));
    fireEvent.click(activeView('.upload-console-main').getByRole('button', { name: '使用 Chrome NetLog 打开' }));
    const confirmation = () => within(findContractAncestor(activeView('.local-file-tasks').getByText('confirm-full.json'), 'li')!);
    expect(confirmation().getByRole('alert')).toHaveTextContent('resource-stop');
    expect(confirmation().getByText('NETLOG')).toBeInTheDocument();
    expect(activeView('.local-file-tasks').getAllByText('排队中')).toHaveLength(32);
    expect(requests.filter(r => r.type.startsWith('parse-'))).toHaveLength(1);
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('full-0.json'), 'li')!).getByRole('button', { name: '取消任务' }));
    fireEvent.click(activeView('.upload-console-main').getByRole('button', { name: '使用 Chrome NetLog 打开' }));
    expect(confirmation().queryByRole('alert')).toBeNull();
    expect(confirmation().getByText('排队中')).toBeInTheDocument();
    expect(activeView('.local-file-tasks').getAllByText('排队中')).toHaveLength(32);
    // Remove the other waiting files so the retained file can run next without
    // consuming the production source budget on unrelated fixture reports.
    const waitingTasks = activeViewElement('.local-file-tasks');
    // Batch the real cancellation clicks so React commits the 31 independent
    // task updates together instead of repeatedly rendering the whole queue.
    act(() => {
      for (let index = 1; index < 32; index++) {
        const cancel = within(findContractAncestor(within(waitingTasks).getByText(`full-${index}.json`), 'li')!)
          .getByText('取消任务', { selector: 'button' });
        expect(cancel).toHaveRole('button');
        expect(cancel).toHaveAccessibleName('取消任务');
        fireEvent.click(cancel);
      }
    });
    act(() => heldParse?.());
    await waitFor(() => {
      const buttons = activeView('.local-file-tasks').getAllByText('打开报告', { selector: 'button' });
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button).toHaveRole('button');
        expect(button).toHaveAccessibleName('打开报告');
        expect(button).toBeVisible();
      }
    }, { timeout: 10000 });
    expect(requests.filter(r => r.type === 'parse-netlog')).toHaveLength(1);
    expect(requests.filter(r => r.type === 'parse-har')).toHaveLength(1);
  }, 20000);

  it('DISC queue confirms a valid alternate parser only for the mismatched file', async () => {
    holdNextParse = true;
    const view = render(<App />);
    fireEvent.click(activeView('.upload-console-main').getByRole('button', { name: '指定文件格式' }));
    fireEvent.click(activeView('.upload-console-main').getByRole('button', { name: 'HAR' }));
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, [
      new File([netlogText], 'netlog-with-har-mode.json'), new File([harText], 'valid-har-mode.har'),
    ]);
    await waitFor(() => expect(within(findContractAncestor(activeView('.local-file-tasks').getByText('netlog-with-har-mode.json'), 'li')!).getByRole('alert')).toHaveTextContent('不匹配'));
    await waitFor(() => expect(heldParse).toBeDefined());
    fireEvent.click(activeView('.upload-console-main').getByRole('button', { name: '使用 Chrome NetLog 打开' }));
    expect(requests.filter(r => r.type === 'parse-netlog')).toHaveLength(0);
    expect(activeView('.local-file-tasks').getByText('排队中')).toBeInTheDocument();
    act(() => heldParse?.());
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
    expect(requests.filter(r => r.type === 'parse-netlog')).toHaveLength(1);
    expect(requests.filter(r => r.type === 'parse-har')).toHaveLength(1);
  }, 20000);

  it('homepage ordinary HAR then NetLog imports preserve independent reports and opt-in relations', async () => {
    const view = render(<React.StrictMode><App /></React.StrictMode>);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([harText], 'first.har'));
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    fireEvent.click(within(findContractElement<HTMLElement>(view.container, '.local-session-switcher')!).getByRole('button', { name: '首页与文件任务' }));
    const home = findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden])')!;
    expect(within(home).queryByRole('radiogroup', { name: '关联 HAR' })).toBeNull();
    await userEvent.upload(findContractElement<HTMLInputElement>(home, '.upload-console-main input[type=file]')!, new File([netlogText], 'second.json'));
    await screen.findByText('NetLog 原页', {}, { timeout: 10000 });
    const parsed = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success');
    const h = parsed.find(r => r.resultType === 'har')!, n = parsed.find(r => r.resultType === 'netlog')!;
    expect(h.rawDataId).not.toBe(n.rawDataId);
    fireEvent.click(within(findContractElement<HTMLElement>(view.container, '.local-session-switcher')!).getByRole('button', { name: '首页与文件任务' }));
    const taskPanel = findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden]) .local-file-tasks')!;
    const tasks = within(taskPanel);
    expect(tasks.getByText('first.har')).toBeInTheDocument();
    expect(tasks.getByText('second.json')).toBeInTheDocument();
    const completed = tasks.getAllByText('已完成');
    expect(completed).toHaveLength(2);
    for (const status of completed) {
      expect(status).toHaveAttribute('data-outcome', 'success');
      expect(findContractElement(status, 'svg')).toHaveAttribute('data-icon', 'check-circle');
    }
    const rail = findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden]) .home-file-rail')!;
    for (const list of [rail, taskPanel]) {
      expect(findContractElement(list, '[data-file-format="har"] svg')).toHaveAttribute('data-icon', 'swap');
      expect(findContractElement(list, '[data-file-format="netlog"] svg')).toHaveAttribute('data-icon', 'branches');
    }
    const count = requests.length;
    let panel = within(findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!);
    expect(panel.queryByRole('radiogroup', { name: '关联 HAR' })).toBeNull();
    fireEvent.click(activeView('.home-file-rail').getByRole('button', { name: '建立联合诊断' }));
    expect(screen.getByRole('dialog', { name: '建立联合诊断' })).toBeInTheDocument();
    fireEvent.click(within(relationshipPicker('关联 HAR')).getByRole('radio'));
    fireEvent.click(within(relationshipPicker('关联 NetLog')).getByRole('radio'));
    fireEvent.click(panel.getByRole('button', { name: '建立 Combined 关系' }));
    panel = within(findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!);
    await panel.findByText(/关联审计/, {}, { timeout: 10000 });
    fireEvent.click(panel.getByRole('button', { name: '解除 Combined 关系' }));
    expect(requests.slice(count).some(r => r.type.startsWith('parse-') || r.type === 'release-raw-data')).toBe(false);
    expect(await mockClient.getRawValueInWorker(h.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(n.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
    fireEvent.click(screen.getByRole('button', { name: '返回首页与文件任务' }));
    const fileRail = within(findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden]) .home-file-rail')!);
    fireEvent.click(fileRail.getByRole('button', { name: 'first.har HAR' }));
    expect(window.location.hash).toBe('#har/summary');
    fireEvent.click(within(findContractElement<HTMLElement>(view.container, '.local-session-switcher')!).getByRole('button', { name: '首页与文件任务' }));
    const after = within(findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden]) .local-file-tasks')!);
    fireEvent.click(within(findContractAncestor(after.getByText('second.json'), 'li')!).getByRole('button', { name: '回查证据' }));
    await waitFor(() => expect(window.location.hash).toBe('#netlog/raw'));
  }, 25000);

  it('result file tabs switch two ordinary reports and restore their view and export owners', async () => {
    mockRealHarPage = true;
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, [
      new File([harText], 'sidebar.har'), new File([netlogText], 'sidebar-netlog.json'),
    ]);
    await waitFor(() => expect(activeView('.local-file-tasks').getAllByRole('button', { name: '打开报告' })).toHaveLength(2), { timeout: 10000 });
    fireEvent.click(within(findContractAncestor(activeView('.local-file-tasks').getByText('sidebar.har'), 'li')!).getByRole('button', { name: '打开报告' }));
    await waitFor(() => expect(activeView('.result-navigation').getByRole('navigation', { name: '已解析文件' })).toBeInTheDocument());
    await waitFor(() => expect(activeView('.result-workbench-sidebar').getByRole('button', { name: '原始证据' })).toBeInTheDocument());
    await waitFor(() => expect(activeView('.result-workbench-sidebar').queryByRole('navigation', { name: '已解析文件' })).not.toBeInTheDocument());
    const fileOrder = () => activeView('.result-file-list').getAllByRole('button').map(tab => tab.getAttribute('data-file-key'));
    expect(fileOrder()).toEqual(['current:har', 'file-session-1:netlog']);
    expect(reportFile('current:har')).toHaveAttribute('aria-current', 'page');
    expect(activeView('.result-navigation').queryByRole('combobox')).toBeNull();
    expect(reportFile('current:har')).toHaveAttribute('title', 'sidebar.har · HAR');
    await userEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '原始证据' }));
    const harView = findContractElement(view.container, '[data-local-session]:not([hidden]) .har-result-page')!;
    expect(window.location.hash).toBe('#har/raw-evidence');
    await userEvent.click(reportFile('file-session-1:netlog'));
    expect(reportFile('file-session-1:netlog')).toHaveAttribute('aria-current', 'page');
    expect(reportFile('file-session-1:netlog')).toHaveFocus();
    expect(reportFile('file-session-1:netlog')).toHaveTextContent('sidebar-netlog.json');
    expect(fileOrder()).toEqual(['current:har', 'file-session-1:netlog']);
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: 'Data Loaded' }));
    expect(window.location.hash).toBe('#netlog/expert/data-loaded');
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: 'A-B 对比' }));
    expect(window.location.hash).toBe('#netlog/expert/baseline');
    await screen.findByText('A-B 对比适合已有正常/异常基线文件时使用');
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '专家分析' }));
    expect(window.location.hash).toBe('#netlog/expert');
    expect(activeView('.result-workbench-sidebar').getByRole('button', { name: '专家分析' })).toHaveAttribute('aria-current', 'page');
    await activeView('.netlog-workbench-content').findByText('Evidence gaps');
    await userEvent.click(reportFile('current:har'));
    expect(window.location.hash).toBe('#har/raw-evidence');
    expect(findContractElement(view.container, '[data-local-session]:not([hidden]) .har-result-page')).toBe(harView);
    expect(activeView('.result-workbench-sidebar').getByRole('button', { name: '原始证据' })).toHaveAttribute('aria-current', 'page');
    await userEvent.click(reportFile('file-session-1:netlog'));
    expect(window.location.hash).toBe('#netlog/expert');
    await userEvent.click(activeView('.result-navigation__actions').getByRole('button', { name: /导出报告/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /JSON 数据/ }));
    const preview = await screen.findByRole('dialog', { name: /导出预览/ });
    expect(JSON.parse(within(preview).getByLabelText<HTMLTextAreaElement>('导出内容').value).overview.totalEvents).toBe(2);
    fireEvent.click(within(preview).getByRole('button', { name: /取\s*消/ }));
    await userEvent.click(reportFile('current:har'));
    const parsed = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> =>
      r.type === 'success' && (r.resultType === 'har' || r.resultType === 'netlog'));
    expect(parsed).toHaveLength(2);
    expect(parsed[0].rawDataId).not.toBe(parsed[1].rawDataId);
    expect(await mockClient.getRawValueInWorker(parsed.find(r => r.resultType === 'har')!.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(parsed.find(r => r.resultType === 'netlog')!.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
    expect(requests.filter(r => r.type === 'parse-har' || r.type === 'parse-netlog')).toHaveLength(2);
    expect(requests.some(r => r.type === 'release-raw-data')).toBe(false);
  }, 25000);

  it.each([
    ['matched Source 7 differs from failed Source 8', 8, 1000, false, 'same', 2],
    ['same matched anomaly deduplicates', 7, 1000, false, 'same', 1],
    ['matching URL outside time window', 7, 20000, false, 'same', 2],
    ['ambiguous matching Sources', 7, 1000, true, 'same', 2],
    ['unknown comparison conditions', 7, 1000, false, 'unknown', 2],
    ['different comparison conditions', 7, 1000, false, 'different', 2],
  ] as const)('Combined coverage: %s', async (_, errorSourceId, startTime, duplicate, condition, total) => {
    mockRealHarPage = true;
    const fixture = combinedCoverageFixture(errorSourceId, startTime, duplicate);
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([JSON.stringify(fixture.har)], 'coverage.har'));
    await screen.findByText('请求概览', { selector: 'strong' }, { timeout: 10000 });
    expect(window.location.hash).toBe('#har/summary');
    await appendIndependent(JSON.stringify(fixture.netlog), 'coverage.json');
    await screen.findByText('NetLog 原页', {}, { timeout: 10000 });
    const parsed = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success');
    const h = parsed.find(r => r.resultType === 'har')!, n = parsed.find(r => r.resultType === 'netlog')!;
    await userEvent.click(activeView('.local-session-switcher').getByRole('button', { name: '首页与文件任务' }));
    fireEvent.click(activeView('.home-file-rail').getByRole('button', { name: '建立联合诊断' }));
    let panel = within(findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!);
    fireEvent.click(within(relationshipPicker('关联 HAR')).getByRole('radio'));
    fireEvent.click(within(relationshipPicker('关联 NetLog')).getByRole('radio'));
    const conditionRadios = condition === 'unknown' ? [] : within(findContractElement<HTMLElement>(view.container, '.comparison-conditions')!)
      .getAllByLabelText(condition === 'same' ? '一致' : '不同');
    expect(conditionRadios).toHaveLength(condition === 'unknown' ? 0 : 6);
    conditionRadios.forEach(radio => {
      fireEvent.click(radio);
      expect(radio).toBeChecked();
    });
    fireEvent.click(panel.getByRole('button', { name: '建立 Combined 关系' }));
    panel = within(findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!);
    fireEvent.click(await panel.findByText('IT / 研发信息（小白无需查看）'));
    expect(await panel.findByText(/分母为已确认的/)).toHaveTextContent(`分母为已确认的 ${total} 个异常对象；已解释 1 个`);
    const unexplained = panel.getByRole('button', { name: /未解释：\s*[01]$/ });
    expect(unexplained).toHaveProperty('disabled', total !== 2);
    let unexplainedRequestLocated = total !== 2;
    if (total === 2) {
      fireEvent.click(unexplained);
      await waitFor(() => {
        if (window.location.hash !== '#har/requests') throw new Error('Unexplained request link did not navigate');
      });
      const originalRequest = activeView('.har-request-table').getByText('shared');
      unexplainedRequestLocated = findContractAncestor(originalRequest, 'tr')?.getAttribute('data-row-key') === '0';
    }
    expect(unexplainedRequestLocated).toBe(true);
    expect(await mockClient.getRawValueInWorker(h.rawDataId!, 'log.entries[0].response.status')).toMatchObject({ text: '0' });
    expect(await mockClient.getRawValueInWorker(n.rawDataId!, 'events[5].source.id')).toMatchObject({ text: '8' });
  }, 25000);

  it('WP09 real Combined link/unlink retains both raw resources and independent reports', async () => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([harText], 'source.har'));
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    await appendIndependent(netlogText, 'source.json');
    await waitFor(() => expect(responses.some(r => r.type === 'success' && r.resultType === 'netlog')).toBe(true));
    await screen.findByText('NetLog 原页', {}, { timeout: 10000 });
    const parsed = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> => r.type === 'success');
    const h = parsed.find(r => r.resultType === 'har')!, n = parsed.find(r => r.resultType === 'netlog')!;
    await userEvent.click(within(findContractElement<HTMLElement>(view.container, '.local-session-switcher')!).getByRole('button', { name: '首页与文件任务' }));
    let panel = within(findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!);
    fireEvent.click(activeView('.home-file-rail').getByRole('button', { name: '建立联合诊断' }));
    fireEvent.click(within(panel.getByRole('radiogroup', { name: '关联 HAR' })).getByRole('radio'));
    fireEvent.click(within(panel.getByRole('radiogroup', { name: '关联 NetLog' })).getByRole('radio'));
    const count = requests.length;
    fireEvent.click(panel.getByRole('button', { name: '建立 Combined 关系' }));
    panel = within(findContractElement<HTMLElement>(view.container, '.file-relationships-workbench')!);
    await panel.findByText(/关联审计/, {}, { timeout: 10000 });
    fireEvent.click(panel.getByRole('button', { name: '解除 Combined 关系' }));
    expect(requests.slice(count).some(r => r.type.startsWith('parse-') || r.type === 'release-raw-data')).toBe(false);
    expect(await mockClient.getRawValueInWorker(h.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(n.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
  }, 25000);

  it('WP09 legacy quick unlink/relink retains both raw resources and report entries', async () => {
    const residents = await loadBoth();
    const header = activeViewElement('.result-navigation__actions');
    fireEvent.click(within(header).getByRole('button', { name: '解除当前快捷 Combined' }));
    expect(within(header).getByRole('button', { name: '重新建立当前快捷 Combined' })).toBeEnabled();
    expect(await mockClient.getRawValueInWorker(residents.har.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(residents.netlog.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
    fireEvent.click(within(header).getByRole('button', { name: '重新建立当前快捷 Combined' }));
    expect(within(header).getByRole('button', { name: '解除当前快捷 Combined' })).toBeEnabled();
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: 'Data Loaded' }));
    expect(activeView('.result-workbench-sidebar').getByRole('button', { name: 'Data Loaded' })).toHaveAttribute('aria-current', 'page');
    expect(window.location.hash).toBe('#netlog/expert/data-loaded');
    await userEvent.click(reportFile('current:har'));
    expect(window.location.hash).toBe('#har/summary');
    await userEvent.click(reportFile('current:netlog'));
    expect(window.location.hash).toBe('#netlog/expert/data-loaded');
    expect(await mockClient.getRawValueInWorker(residents.har.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(residents.netlog.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
  }, 25000);

  it('WP08 real Go upload keeps four hashes and exact duplicate evidence, full steps and reversible filters', async () => {
    const duplicate = '[w1] Info 2026-06-25 12:00:02 Got Success 200 GET:https://example.test/重复 | +3000ms';
    const text = ['unparsed synthetic row', '', ...Array.from({ length: 105 }, () => duplicate),
      '[w2] Error 2026-06-25 12:00:01 Got Error statusCode:500 GET:https://other.test/failure | +20ms'].join('\n');
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([text], 'full-flow.log'));
    await screen.findByText('日志概览', { selector: '.result-workbench-nav-text' }, { timeout: 15000 });
    const page = (key: string) => findContractElement<HTMLElement>(view.container, `[data-log-page="${key}"]`)!;
    const nav = (name: string) => fireEvent.click(within(findContractElement<HTMLElement>(view.container, '.result-workbench-sidebar')!).getByRole('button', { name }));
    expect(window.location.hash).toBe('#log/overview');
    const parsed = responses.find(r => r.type === 'success' && r.resultType === 'log');
    if (!parsed || parsed.type !== 'success' || parsed.resultType !== 'log') throw new Error('Go production Worker result missing');
    const expected = parseLogFile(text);
    expect(parsed.payload).toEqual(expected);
    expect(expected.entries).toHaveLength(106);
    expect(expected.entries[0]).toMatchObject({ id: 'entry-106', lineNumber: 108 });
    expect(expected.entries[105]).toMatchObject({ id: 'entry-105', lineNumber: 107 });
    expect(requests.some(r => r.type === 'parse-log')).toBe(true);
    expect(within(page('overview')).getByRole('region', { name: '日志解析覆盖率' })).toHaveTextContent('非空行 107，已识别 106，未识别 1');
    nav('原始日志');
    expect(window.location.hash).toBe('#log/raw');
    const rawSearch = within(page('raw')).getByLabelText('搜索 Go 原始日志');
    fireEvent.change(rawSearch, { target: { value: 'failure' } });
    await waitFor(() => expect(findContractElements(page('raw'), '[data-log-entry-id]')).toHaveLength(1));
    page('raw').scrollTop = 39;
    fireEvent.scroll(page('raw'));
    act(() => rawSearch.focus());
    nav('操作流程');
    const flowSearch = within(page('flows')).getByLabelText('搜索 Go 操作流程');
    fireEvent.change(flowSearch, { target: { value: 'failure' } });
    await waitFor(() => expect(findContractElements(page('flows'), '[data-log-group-id]')).toHaveLength(1));
    nav('日志概览');
    const groupId = expected.groups.find(g => g.entries.length === 105)!.id;
    fireEvent.click(within(findContractElement<HTMLElement>(page('overview'), `[data-log-group-id="${groupId}"]`)!).getByRole('button', { name: '查看完整流程' }));
    expect(window.location.hash).toBe('#log/flows');
    await waitFor(() => expect(findContractElement(page('flows'), `[data-log-group-id="${groupId}"]`)).toHaveAttribute('data-focused', 'true'));
    expect(flowSearch).toHaveValue('failure');
    expect(findContractElements(page('flows'), '.log-flow-step')).toHaveLength(100);
    // Keep the original accessible-name/visibility check on this flow's controls,
    // without asking JSDOM to recompute visibility for all 300 step buttons.
    const stepControls = findContractElement<HTMLElement>(page('flows'), `[data-log-group-id="${groupId}"] .log-flow-group-body > :last-child`)!;
    fireEvent.click(within(stepControls).getByRole('button', { name: /继续显示.*流程记录/ }));
    expect(findContractElements(page('flows'), '.log-flow-step')).toHaveLength(105);
    const step = findContractElement<HTMLElement>(page('flows'), '[data-log-entry-id="entry-105"]')!;
    const locate = within(step).getByRole('button', { name: '定位原日志' });
    page('flows').scrollTop = 81;
    fireEvent.scroll(page('flows'));
    act(() => locate.focus());
    fireEvent.click(locate);
    expect(window.location.hash).toBe('#log/raw');
    await waitFor(() => expect(findContractElement(page('raw'), '[data-log-entry-id="entry-105"]')).toHaveAttribute('data-focused', 'true'));
    expect(rawSearch).toHaveValue('failure');
    page('raw').scrollTop = 139;
    fireEvent.scroll(page('raw'));
    const detail = findContractElement<HTMLElement>(page('raw'), '#log-entry-detail-entry-105')!;
    expect(findContractElement(detail, 'pre')).toHaveTextContent(duplicate);
    expect(findContractElement(page('raw'), '[data-log-entry-id="entry-105"]')).toHaveTextContent('第 107 行');
    fireEvent.click(within(detail).getByRole('button', { name: '查看上下文' }));
    const modal = screen.getByRole('dialog');
    expect(modal).toHaveTextContent('entry-105');
    const context = findContractElements(modal, '[data-log-context-line]');
    expect(context[context.length - 1]).toHaveAttribute('data-log-context-line', '108');
    expect(findContractElement(modal, '[data-current="true"]')).toHaveAttribute('data-log-context-line', '107');
    fireEvent.click(within(modal).getByRole('button', { name: /关\s*闭/ }));
    fireEvent.click(findContractAncestor(screen.getByText('返回原位置'), 'button')!);
    await waitFor(() => expect(window.location.hash).toBe('#log/flows'));
    expect(flowSearch).toHaveValue('failure');
    expect(findContractElements(page('flows'), '.log-flow-step')).toHaveLength(105);
    expect(page('flows').scrollTop).toBe(81);
    await waitFor(() => expect(locate).toHaveFocus());
    nav('原始日志');
    expect(rawSearch).toHaveValue('failure');
    expect(page('raw').scrollTop).toBe(39);
    await waitFor(() => expect(rawSearch).toHaveFocus());
    nav('操作流程');
    nav('日志统计');
    expect(window.location.hash).toBe('#log/performance');
    fireEvent.click(within(page('performance')).getByRole('button', { name: '查看 entry-1 所属完整流程' }));
    await waitFor(() => expect(window.location.hash).toBe('#log/flows'));
    expect(findContractElement(page('flows'), `[data-log-group-id="${groupId}"]`)).toHaveAttribute('data-focused', 'true');
    expect(parseAppHash('#log')).toEqual({ fileType: 'log', tab: undefined });
    for (const tab of ['overview', 'flows', 'performance', 'raw']) {
      expect(parseAppHash(`#log/${tab}`)).toEqual({ fileType: 'log', tab });
      expect(buildAppHash('log', tab)).toBe(`#log/${tab}`);
    }
  }, 60000);

  it('WP08 real Go filtered TXT/JSON downloads preserve original scope, ordering, IDs and UTF-8 Blob bytes', async () => {
    const lines = [
      '[w1] Info 2026-06-25 12:00:02 Got Success 200 GET:https://example.test/重复 | +3000ms',
      'skipped', '',
      '[w1] Error 2026-06-25 12:00:01 Got Error statusCode:500 GET:https://other.test/failure | +20ms',
      '[w1] Info 2026-06-25 12:00:02 Got Success 200 GET:https://example.test/重复 | +3000ms',
    ];
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([lines.join('\r\n')], 'filtered.log'));
    await screen.findByText('日志概览', { selector: '.result-workbench-nav-text' }, { timeout: 15000 });
    fireEvent.click(within(findContractElement<HTMLElement>(view.container, '.result-workbench-sidebar')!).getByRole('button', { name: /原始日志/ }));
    const raw = findContractElement<HTMLElement>(view.container, '[data-log-page="raw"]')!;
    fireEvent.change(within(raw).getByLabelText('搜索 Go 原始日志'), { target: { value: '重复' } });
    await waitFor(() => expect(findContractElements(raw, '[data-log-entry-id]')).toHaveLength(2));
    const blobs: Blob[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn(blob => { if (blob instanceof Blob) blobs.push(blob); return 'blob:wp08'; });
    const revoke = jest.fn();
    URL.revokeObjectURL = revoke;
    const downloads: string[] = [];
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { downloads.push(this.download); });
    try {
      for (const format of ['TXT', 'JSON']) {
        fireEvent.click(within(raw).getByRole('button', { name: `导出 ${format}` }));
        const preview = await screen.findByRole('dialog');
        expect(preview).toHaveTextContent('当前筛选结果：2 条 Go 日志');
        fireEvent.click(within(preview).getByRole('button', { name: /下载文件/ }));
        fireEvent.click(within(preview).getByRole('button', { name: /取\s*消/ }));
      }
      expect(blobs.map(blob => blob.type)).toEqual(['text/plain;charset=utf-8', 'application/json;charset=utf-8']);
      const txt = await readFile(new File([blobs[0]], 'result.txt'));
      const json = JSON.parse(await readFile(new File([blobs[1]], 'result.json')));
      expect(txt).toBe([lines[0], lines[4]].join('\n'));
      expect(txt.charCodeAt(0)).not.toBe(0xfeff);
      expect(txt.endsWith('\n')).toBe(false);
      expect(json.total).toBe(2);
      expect(json.entries.map((entry: { id: string }) => entry.id)).toEqual(['entry-1', 'entry-3']);
      expect(json.entries.every((entry: object) => !('lineNumber' in entry))).toBe(true);
      expect(parseLogFile(lines.join('\n')).entries.map(entry => [entry.id, entry.lineNumber]))
        .toEqual([['entry-2', 4], ['entry-1', 1], ['entry-3', 5]]);
      expect(json.entries.map((entry: { rawLine: string }) => entry.rawLine)).toEqual([lines[0], lines[4]]);
      const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = reject;
        reader.readAsArrayBuffer(blobs[0]);
      });
      expect(Array.from(new Uint8Array(bytes))).toEqual(Array.from(new TextEncoder().encode(txt)));
      expect(downloads).toEqual([expect.stringMatching(/^log-filtered-\d+\.txt$/), expect.stringMatching(/^log-filtered-\d+\.json$/)]);
      expect(revoke).toHaveBeenCalledTimes(2);
    } finally { URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; click.mockRestore(); }
  }, 45000);

  it('WP08 independent HAR and second Go cannot replace the first Go evidence or filters', async () => {
    const text = '[w1] Error 2026-06-25 12:00:00 Got Error statusCode:500 GET:https://example.test/first | +10ms';
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!, new File([text], 'first.log'));
    await screen.findByText('日志概览', { selector: '.result-workbench-nav-text' }, { timeout: 15000 });
    fireEvent.click(screen.getByRole('button', { name: '失败，查看相关详情' }));
    expect(window.location.hash).toBe('#log/flows');
    expect(screen.getByRole('button', { name: '显示全部' })).toBeInTheDocument();
    fireEvent.click(within(findContractElement<HTMLElement>(view.container, '.result-workbench-sidebar')!).getByRole('button', { name: '原始日志' }));
    const original = findContractElement<HTMLElement>(view.container, '[data-log-page="raw"]')!;
    const search = within(original).getByLabelText('搜索 Go 原始日志');
    fireEvent.change(search, { target: { value: 'first' } });
    await appendIndependent(harText, 'independent.har');
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    await userEvent.click(reportFile('current:log'));
    expect(search).toHaveValue('first');
    expect(findContractAncestor(original, '[hidden]')).toBeNull();
    await appendIndependent(text.replace('/first', '/second').replace('+10ms', '+99ms'), 'second.log');
    await waitFor(() => expect(findContractElements(view.container, '[data-log-page="overview"]')).toHaveLength(2), { timeout: 10000 });
    const current = findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden]) .result-workbench-sidebar')!;
    fireEvent.click(within(current).getByRole('button', { name: '原始日志' }));
    const second = findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden]) [data-log-page="raw"]')!;
    expect(findContractElement(second, '[data-log-entry-id="entry-1"]')).toHaveTextContent('/second');
    expect(findContractElement(second, '[data-log-entry-id="entry-1"]')).toHaveTextContent('99ms');
    await userEvent.click(screen.getByRole('button', { name: /重新上传/ }));
    await userEvent.click(within(findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden]) .home-file-rail')!).getAllByRole('button')[0]);
    expect(search).toHaveValue('first');
    expect(findContractElement(original, '[data-log-entry-id="entry-1"]')).toHaveTextContent('/first');
    expect(findContractElement(original, '[data-log-entry-id="entry-1"]')).toHaveTextContent('10ms');
    expect(requests.filter(r => r.type === 'parse-log')).toHaveLength(2);
  }, 45000);

  it('WP05 real HAR diagnosis return restores pagination, filters, sort, time window, scroll and focus', async () => {
    mockRealHarPage = true;
    const media = jest.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: query === '(min-width: 1152px)', media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
      dispatchEvent: () => false,
    }));
    const canvas = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const scroll = jest.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    const text = JSON.stringify({ log: { version: '1.2', entries: Array.from({ length: 120 }, (_, index) => ({
      startedDateTime: `2026-01-01T00:00:00.${String(index).padStart(3, '0')}Z`, time: 5000 + index,
      request: { method: 'GET', url: `https://example.test/entry-${index}`, headers: [] },
      response: { status: 200, headers: [], content: {} },
      timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 5000 + index, receive: 0 },
    })) } });
    try {
      // Legacy hashes are read at App entry, not by a live hashchange listener.
      window.location.hash = '#har/diagnosis';
      const view = render(<App />);
      const input = findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!;
      await userEvent.upload(input, new File([text], 'navigation-fixture.har'));
      await screen.findByText('请求详情', { selector: '.result-workbench-nav-text' }, { timeout: 15000 });
      expect(screen.getByRole('heading', { name: '终端命令引导' })).toBeInTheDocument();
      await userEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '请求详情' }));
      const search = screen.getByLabelText('按 URL 关键词过滤 HAR 请求');
      fireEvent.change(search, { target: { value: 'entry-' } });
      fireEvent.mouseDown(activeView('.result-workbench-main').getByRole('combobox', { name: 'HAR 列表浏览方式' }));
      fireEvent.click(await screen.findByText('分页浏览'));
      fireEvent.click(screen.getAllByText('Time', { selector: '.ant-table-column-title' })[0]);
      fireEvent.click(screen.getAllByText('Time', { selector: '.ant-table-column-title' })[0]);
      fireEvent.click(screen.getByTitle('2'));
      const ticks = findContractElement(view.container, '.har-timeline-ticks')!;
      const fullSelection = findContractElement(view.container, '.har-timeline-selection')?.getAttribute('style');
      fireEvent.wheel(ticks, { deltaY: -100, cancelable: true });
      const selection = findContractElement(view.container, '.har-timeline-selection')?.getAttribute('style');
      expect(selection).not.toBe(fullSelection);
      const listBody = findContractElement<HTMLElement>(view.container, '.ant-table-body')!;
      listBody.scrollTop = 71;
      listBody.scrollLeft = 29;
      fireEvent.scroll(listBody);
      act(() => search.focus());
      await userEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '网络问题定位' }));
      const evidence = (await activeView('.manual-domain-options').findAllByRole('button', { name: /查看请求/ }))[0];
      act(() => evidence.focus());
      fireEvent.click(evidence);
      const detail = await activeView('.result-workbench-detail-slot').findByRole('complementary', { name: 'HAR 请求详情' });
      expect(findContractAncestor(detail, '.result-workbench-detail-slot')).not.toBeNull();
      expect(detail).toHaveTextContent('entry-0');
      await waitFor(() => expect(findContractElement(view.container, '.ant-pagination-item-active')).toHaveTextContent('3'));
      expect(findContractElement(view.container, '.ant-table-row[data-row-key="0"]')).toBeInTheDocument();
      expect(window.location.hash).toBe('#har/requests');
      fireEvent.click(findContractAncestor(screen.getByText('返回原位置'), 'button')!);
      await waitFor(() => expect(focusedElement()).toHaveTextContent('查看请求'));
      fireEvent.click(findContractAncestor(screen.getByText('请求详情'), 'button')!);
      await waitFor(() => expect(screen.getByLabelText('按 URL 关键词过滤 HAR 请求')).toHaveValue('entry-'));
      expect(findContractElement(view.container, '.har-timeline-selection')?.getAttribute('style')).toBe(selection);
      expect(findContractElement(view.container, '.ant-table-column-sort')).not.toBeNull();
      expect(findContractElement(view.container, 'th.ant-table-column-sort')).toHaveAttribute('aria-sort', 'descending');
      expect(findContractElement(view.container, '.ant-pagination-item-active')).toHaveTextContent('2');
      await waitFor(() => expect(screen.getByLabelText('按 URL 关键词过滤 HAR 请求')).toHaveFocus());
      expect(findContractElement(view.container, '.ant-table-body')?.scrollTop).toBe(71);
      expect(findContractElement(view.container, '.ant-table-body')?.scrollLeft).toBe(29);
      // RAW reads the same production Worker source as the request list.
      fireEvent.click(findContractAncestor(screen.getByText('原始证据'), 'button')!);
      expect(window.location.hash).toBe('#har/raw-evidence');
      const rawSearch = await screen.findByLabelText('搜索原始证据字段或值');
      fireEvent.change(rawSearch, { target: { value: 'entry-119' } });
      const rawPath = await screen.findByText(/log\.entries\[119\]\.request\.url$/, {}, { timeout: 10000 });
      fireEvent.click(rawPath);
      await screen.findByText('复制值');
      await waitFor(() => expect(screen.queryByText('读取中...')).not.toBeInTheDocument());
      const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const copy = jest.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
      try {
        fireEvent.click(findContractAncestor(screen.getByText('复制值'), 'button')!);
        await waitFor(() => expect(copy).toHaveBeenCalled());
        expect(copy).toHaveBeenCalledWith('https://example.test/entry-119');
      } finally {
        if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
        else Reflect.deleteProperty(navigator, 'clipboard');
      }
    } finally {
      media.mockRestore();
      canvas.mockRestore();
      scroll.mockRestore();
    }
  }, 60000);

  // Each scenario builds a fresh Dataset through the production Worker, keeping
  // navigation state local while bounding the cost of any single Jest case.
  const withWp06Dataset = async (run: (context: {
    view: ReturnType<typeof render>;
    sidebar: ReturnType<typeof within>;
    analysisId: string;
    go: (hash: string) => Promise<void>;
  }) => Promise<void>) => {
    const media = jest.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: query === '(min-width: 1152px)', media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
      dispatchEvent: () => false,
    }));
    const go = async (hash: string) => {
      // Old hashes are resolved at App entry; exercise their actual controls
      // here without inventing a live hashchange router.
      const target = parseAppHash(hash);
      const labels: Record<string, string> = {
        raw: '原始证据', events: '事件列表', 'source-chain': 'Source Chain',
        security: 'SSL / TLS', 'data-loaded': 'Data Loaded', timeline: 'Timeline',
        performance: '性能分析', baseline: 'A-B 对比', report: '完整诊断报告',
      };
      fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', {
        name: labels[target.subTab || target.tab!],
      }));
      await waitFor(() => expect(window.location.hash).toBe(buildAppHash('netlog', target.tab!, target.subTab)));
    };
    try {
      const view = render(<App />);
      const input = findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!;
      await userEvent.upload(input, new File([wp06NetlogText], 'wp06-synthetic.json'));
      await screen.findByText('NetLog 原页', {}, { timeout: 10000 });
      const sidebar = within(findContractElement<HTMLElement>(view.container, '.result-workbench-sidebar')!);
      fireEvent.click(sidebar.getByRole('button', { name: 'Data Loaded' }));
      expect(window.location.hash).toBe('#netlog/expert/data-loaded');
      await userEvent.click(await activeView('.netlog-workbench-content').findByRole('button', { name: '启动 Dataset 索引' }));
      await screen.findByText('Dataset 已接管专家证据视图', {}, { timeout: 15000 });
      const indexed = responses.find((r): r is Extract<WorkerResponse, { type: 'success' }> =>
        r.type === 'success' && r.resultType === 'netlog-dataset');
      const analysisId = (indexed?.payload as { analysisId: string }).analysisId;
      expect(analysisId).toBeTruthy();
      await run({ view, sidebar, analysisId, go });
    } finally {
      media.mockRestore();
    }
  };

  it('WP06 Dataset navigation preserves event evidence and source return context', async () => {
    await withWp06Dataset(async ({ view, sidebar, analysisId, go }) => {
      for (const name of ['诊断概览', '请求生命周期', '证据链', '专家分析', '原始证据', '事件列表', 'Source Chain', 'DNS / Resolver', '代理 / PAC', 'SSL / TLS', 'HTTP/2 / QUIC', 'Sockets / 缓存']) {
        expect(sidebar.getByRole('button', { name })).toBeInTheDocument();
      }
      for (const name of ['Timeline', '性能分析', 'A-B 对比', '完整诊断报告']) {
        expect(sidebar.getByRole('button', { name })).toBeInTheDocument();
      }
      expect(findContractElement(view.container, '.expert-segment-shell')).toBeNull();
      await go('#events');
      await screen.findByPlaceholderText('sourceId');
      const sizeControl = await waitFor(() => within(findContractElement<HTMLElement>(view.container, '.ant-pagination-options')!).getByRole('combobox'));
      await userEvent.click(sizeControl);
      fireEvent.click(await screen.findByText('20 / page', { selector: '.ant-select-item-option-content' }));
      fireEvent.change(screen.getByPlaceholderText('sourceId'), { target: { value: '7' } });
      await screen.findByText('共 241 条');
      const page2 = findContractElement<HTMLElement>(view.container, '.ant-pagination-item-2')!;
      fireEvent.click(page2);
      await waitFor(() => expect(requests.some(r => r.type === 'query-netlog-events' && r.payload.page === 2 && r.payload.sourceId === 7)).toBe(true));
      await waitFor(() => expect(findContractElement(view.container, '.ant-pagination-item-active')?.getAttribute('title')).toBe('2'));
      await waitFor(() => expect(findContractElement(view.container, '.ant-spin-blur')).toBeNull());
      const tableScroll = findContractElement<HTMLElement>(view.container, '.ant-table-content')!;
      tableScroll.scrollLeft = 71;
      fireEvent.scroll(tableScroll);
      const sourceInput = screen.getByPlaceholderText('sourceId');
      sourceInput.focus();
      await go('#source-chain');
      const chainSearch = await screen.findByPlaceholderText('搜索 URL 或 source#ID...');
      fireEvent.change(chainSearch, { target: { value: 'source#7' } });
      const expand = await activeView('.netlog-workbench-content').findByRole('button', { name: '展开链路 source#7' });
      expand.focus();
      fireEvent.keyDown(expand, { key: 'Enter' });
      const source = await activeView('.netlog-workbench-content').findByRole('button', { name: 'source#7' });
      await userEvent.click(source);
      await screen.findByPlaceholderText('sourceId');
      await screen.findByText('共 241 条');
      expect(screen.getByPlaceholderText('sourceId')).toHaveValue('7');
      expect(findContractElement(view.container, '.ant-pagination-item-active')?.getAttribute('title')).toBe('1');
      await userEvent.click(activeEvidenceBack());
      await screen.findByPlaceholderText('搜索 URL 或 source#ID...');
      expect(screen.getByPlaceholderText('搜索 URL 或 source#ID...')).toHaveValue('source#7');
      expect(activeView('.netlog-workbench-content').getByRole('button', { name: '展开链路 source#7' })).toHaveAttribute('aria-expanded', 'true');
      await go('#events');
      await screen.findByText('共 241 条');
      await waitFor(() => expect(findContractElement(view.container, '.ant-pagination-item-active')?.getAttribute('title')).toBe('2'));
      expect(findContractElement<HTMLElement>(view.container, '.ant-table-content')!.scrollLeft).toBe(71);
      await waitFor(() => expect(screen.getByPlaceholderText('sourceId')).toHaveFocus());
      const row = Array.from(findContractElements<HTMLTableRowElement>(view.container, 'tr[data-row-key]'))
        .find(item => item.getAttribute('data-row-key') === '20')!;
      const original = await mockClient.queryNetlogEventsInWorker({ analysisId, eventId: 20 });
      expect(original.rows[0].sourceId).toBe(7);
      expect(row.textContent).toContain(`${original.rows[0].byteStart} - ${original.rows[0].byteEnd}`);
      const bytes = new TextEncoder().encode(wp06NetlogText);
      const raw = JSON.parse(new TextDecoder().decode(bytes.slice(original.rows[0].byteStart, original.rows[0].byteEnd)));
      expect(raw.params.marker).toBe('证据-20');
      await userEvent.click(within(row).getByRole('button', { name: /查\s*看/ }));
      const detail = await activeView('.result-workbench-detail-slot').findByRole('complementary', { name: '诊断证据复核' });
      expect(findContractAncestor(detail, '.result-workbench-detail-slot')).not.toBeNull();
      await within(detail).findByText(/证据-20/);
      expect(requests.some(r => r.type === 'get-netlog-event-detail' && r.payload.eventId === 20)).toBe(true);
      fireEvent.keyDown(detail, { key: 'Escape' });
      await waitFor(() => expect(within(row).getByRole('button', { name: /查\s*看/ })).toHaveFocus());
    });
  }, 120000);

  it('WP06 DNS state preserves source return context', async () => {
    await withWp06Dataset(async ({ view, sidebar }) => {
      fireEvent.click(sidebar.getByRole('button', { name: 'DNS / Resolver' }));
      expect(sidebar.getByRole('button', { name: 'DNS / Resolver' })).toHaveAttribute('aria-current', 'page');
      await screen.findByText('DNS task results');
      fireEvent.click(findContractElement<HTMLElement>(view.container, '.ant-pagination-item-2')!);
      await waitFor(() => expect(requests.some(r => r.type === 'get-netlog-dns-state' && r.payload.statePage?.pages.taskResults === 2)).toBe(true));
      await waitFor(() => expect(responses.some(r => r.type === 'success' && r.resultType === 'netlog-dns-state'
        && JSON.stringify(r.payload).includes('"sourceId":158'))).toBe(true));
      const dnsSource = (await activeView('.netlog-network-state-panel').findAllByRole('button', { name: 'source#158' }))[0];
      await userEvent.click(dnsSource);
      await screen.findByPlaceholderText('sourceId');
      expect(screen.getByPlaceholderText('sourceId')).toHaveValue('158');
      await userEvent.click(activeEvidenceBack());
      await screen.findByText('DNS task results');
      await activeView('.netlog-network-state-panel').findAllByRole('button', { name: 'source#158' });
      expect(window.location.hash).toBe('#netlog/expert/network-state');
      expect(findContractElement(view.container, '.ant-pagination-item-active')?.getAttribute('title')).toBe('2');
    });
  }, 120000);

  it.each([
    { name: 'proxy, sockets and cache', checks: [
      ['代理 / PAC', 'netlog-proxy-state', 'proxy.example.test'],
      ['Sockets', 'netlog-sockets-state', '"sourceId":70'],
      ['Cache', 'netlog-cache-state', '"sourceId":7'],
    ] },
    { name: 'protocols and stream pool', checks: [
      ['HTTP/2', 'netlog-http2-state', '"sourceId":80'],
      ['QUIC', 'netlog-quic-state', '"sourceId":90'],
      ['Alt-Svc', 'netlog-alt-svc-state', 'example.test'],
      ['Stream Pool', 'netlog-stream-pool-state', '"sourceId":100'],
    ] },
    { name: 'reporting, modules and prerender', checks: [
      ['Reporting', 'netlog-reporting-state', '"sourceId":120'],
      ['Modules', 'netlog-modules-state', 'synthetic-module'],
      ['Prerender', 'netlog-prerender-state', '"sourceId":140'],
    ] },
  ])('WP06 expert state responses preserve Dataset evidence for $name', async ({ checks }) => {
    await withWp06Dataset(async ({ sidebar }) => {
      const stateResponses = responses;
      for (const [label, resultType, marker] of checks) {
        // This is handler/Worker evidence in JSDOM; physical pointer hit
        // testing belongs to the separate desktop-browser acceptance.
        const sidebarLabels: Record<string, string> = {
          Sockets: 'Sockets / 缓存', 'HTTP/2': 'HTTP/2 / QUIC',
        };
        const controls = label === 'QUIC' || label === 'Cache'
          ? within(screen.getByRole('group', { name: '当前模块视图' }))
          : sidebar;
        fireEvent.click(controls.getByRole('button', { name: sidebarLabels[label] ?? label }));
        await waitFor(() => expect(stateResponses.some(r => r.type === 'success' && r.resultType === resultType)).toBe(true));
        await waitFor(() => expect(screen.queryByText(/正在读取 Dataset .* State 视图/)).toBeNull());
        const response = [...responses].reverse().find(r => r.type === 'success' && r.resultType === resultType);
        if (response?.type !== 'success') throw new Error('Expert state response missing');
        expect(JSON.stringify(response.payload)).toContain(marker);
      }
    });
  }, 120000);

  it('WP06 expert pages remain reachable', async () => {
    await withWp06Dataset(async ({ sidebar, go }) => {
      await go('#netlog/expert/timeline');
      await screen.findByLabelText('选择 Timeline 时间窗口');
      await go('#ssl-protocol');
      await screen.findByText('SSL/TLS 健康评估');
      await go('#performance');
      await screen.findByText('请求耗时分布（按时间）');
      await go('#baseline');
      await screen.findByText('A-B 对比适合已有正常/异常基线文件时使用');
      await go('#netlog/expert/report');
      expect(sidebar.getByRole('button', { name: '完整诊断报告' })).toHaveAttribute('aria-current', 'page');
      await go('#raw-evidence');
      await screen.findByText(/NetLog Dataset Raw Evidence/);
    });
  }, 120000);

  it('WP06 Dataset exports preserve expert evidence', async () => {
    const blobs: Blob[] = [];
    const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn(blob => { blobs.push(blob as Blob); return 'blob:wp06'; });
    URL.revokeObjectURL = jest.fn();
    const anchor = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      await withWp06Dataset(async ({ analysisId, go }) => {
        await go('#netlog/expert/data-loaded');
        await screen.findByText('Dataset 已接管专家证据视图');
        for (const label of ['JSON 数据', 'CSV 请求列表', '专家证据包']) {
          await userEvent.click(activeView('.result-navigation__actions').getByRole('button', { name: /导出报告/ }));
          const menuItem = await screen.findByRole('menuitem', { name: new RegExp(label) });
          await waitFor(() => expect(findContractAncestor(menuItem, '.ant-dropdown')).not.toHaveClass('ant-dropdown-hidden'));
          fireEvent.click(menuItem);
          const preview = await screen.findByRole('dialog', { name: /导出预览/ }, { timeout: 15000 });
          expect(preview.textContent).toContain(label === '专家证据包' ? '完整专家证据包' : label === 'JSON 数据' ? 'JSON' : 'CSV');
          await userEvent.click(within(preview).getByRole('button', { name: /下载/ }));
          const text = await readFile(blobs[blobs.length - 1] as File);
          const exportMatches = label === 'JSON 数据'
            ? JSON.parse(text).overview.totalEvents === 265
            : label === 'CSV 请求列表'
              ? text.includes('example.test/wp06')
              : ['Dataset 状态：ready', 'DNS', 'QUIC', 'HTTP/2', 'Sockets', 'Cache', 'Timeline', 'Modules', 'Prerender',
                String(maskEvidenceValue(analysisId)), 'dns-9.example.test'].every(marker => text.includes(marker));
          expect(exportMatches).toBe(true);
          await userEvent.click(within(preview).getByRole('button', { name: /取\s*消/ }));
          await waitFor(() => expect(screen.queryByRole('dialog', { name: /导出预览/ })).toBeNull());
        }
        expect(mockClient.getWorkerResourceState(analysisId)).toBe('available');
      });
    } finally {
      anchor.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  }, 120000);

  it('WP06 production query cancellation and late delivery preserve the current Dataset and original evidence', async () => {
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!,
      new File([wp06NetlogText], 'wp06-query.json'));
    await screen.findByText('NetLog 原页', {}, { timeout: 10000 });
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: 'Data Loaded' }));
    fireEvent.click(await activeView('.netlog-workbench-content').findByRole('button', { name: '启动 Dataset 索引' }));
    await screen.findByText('Dataset 已接管专家证据视图', {}, { timeout: 15000 });
    const indexed = responses.find((r): r is Extract<WorkerResponse, { type: 'success' }> =>
      r.type === 'success' && r.resultType === 'netlog-dataset')!;
    const analysisId = (indexed.payload as { analysisId: string }).analysisId;
    const partial = await mockClient.queryNetlogEventsInWorker({
      analysisId, searchText: 'never-present-marker', rawSearchScanLimit: 1,
    });
    expect(partial).toMatchObject({ state: 'partial', total: 0, scanned: 1, hasMoreMatchesUnknown: true });
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '事件列表' }));
    await screen.findByPlaceholderText('sourceId');
    await screen.findByText('查询完成（当前索引范围）');
    holdEventQuery = true;
    fireEvent.change(screen.getByPlaceholderText('sourceId'), { target: { value: '7' } });
    await waitFor(() => expect(heldEventQuery).toBeDefined());
    fireEvent.click(activeView('.netlog-workbench-content').getByRole('button', { name: '取消查询' }));
    await screen.findByText('查询已取消');
    await waitFor(() => expect(requests.some(r => r.type === 'cancel-task')).toBe(true));
    fireEvent.change(screen.getByPlaceholderText('sourceId'), { target: { value: '158' } });
    await screen.findByText('共 1 条');
    await act(async () => {
      listener?.(new MessageEvent('message', { data: heldEventQuery }));
    });
    expect(screen.getByPlaceholderText('sourceId')).toHaveValue('158');
    expect(findContractElements(view.container, 'tr[data-row-key]')).toHaveLength(1);
    expect(findContractElement(view.container, 'tr[data-row-key]')?.getAttribute('data-row-key')).toBe('262');
    expect(mockClient.getWorkerResourceState(analysisId)).toBe('available');
    const raw = await mockClient.getNetlogEventDetailInWorker({ analysisId, eventId: 20 });
    expect(raw).toMatchObject({ source: { id: 7 }, params: { marker: '证据-20' } });
  }, 45000);

  it('WP06 real raw entry reads every metadata node and paged original event bytes', async () => {
    window.location.hash = '#raw-evidence';
    const view = render(<App />);
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!,
      new File([wp06NetlogText], 'wp06-raw.json'));
    await screen.findByText('NetLog 原页', {}, { timeout: 10000 });
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '原始证据' }));
    await screen.findByText('原始证据浏览器', {}, { timeout: 10000 });
    fireEvent.change(screen.getByLabelText('搜索原始证据字段或值'), { target: { value: 'synthetic-system' } });
    fireEvent.click(await screen.findByText(/systemInfo\.marker$/, {}, { timeout: 10000 }));
    await screen.findByText('复制值');
    await waitFor(() => expect(screen.queryByText('读取中...')).not.toBeInTheDocument());
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const copy = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
    try {
      fireEvent.click(findContractAncestor(screen.getByText('复制值'), 'button')!);
      await waitFor(() => expect(copy).toHaveBeenCalledWith('synthetic-system'));
    } finally {
      if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: 'Data Loaded' }));
    fireEvent.click(await activeView('.netlog-workbench-content').findByRole('button', { name: '启动 Dataset 索引' }));
    await screen.findByText('Dataset 已接管专家证据视图', {}, { timeout: 15000 });
    const indexed = responses.find((r): r is Extract<WorkerResponse, { type: 'success' }> =>
      r.type === 'success' && r.resultType === 'netlog-dataset')!;
    const analysisId = (indexed.payload as { analysisId: string }).analysisId;
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '原始证据' }));
    const tree = findContractAncestor<HTMLElement>((await screen.findByText('顶层节点')), '.ant-card')!;
    const original = JSON.parse(wp06NetlogText);
    const bytes = new TextEncoder().encode(wp06NetlogText);
    for (const key of ['constants', 'polledData', 'systemInfo', 'clientInfo', 'netLogInfo'] as const) {
      const node = findContractAncestor<HTMLElement>((await within(tree).findByText(key, { exact: true })), '.ant-space')!;
      fireEvent.click(within(node).getByRole('button', { name: '查看 raw' }));
      const dialog = await screen.findByRole('dialog', { name: `${key} raw JSON` });
      await waitFor(() => expect(findContractElement(dialog, 'pre')?.textContent).toContain('"byteStart"'));
      const metadata = JSON.parse(findContractElement(dialog, 'pre')!.textContent!);
      expect(metadata.value).toEqual(original[key]);
      expect(JSON.parse(new TextDecoder().decode(bytes.slice(metadata.byteStart, metadata.byteEnd)))).toEqual(original[key]);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    fireEvent.click(findContractElement<HTMLElement>(view.container, '.ant-pagination-item-3')!);
    await waitFor(() => expect(findContractElement(view.container, 'tr[data-row-key="262"]')).not.toBeNull());
    const row = findContractElement<HTMLElement>(view.container, 'tr[data-row-key="262"]')!;
    expect(row).not.toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: /查\s*看/ }));
    const dialog = await screen.findByRole('dialog', { name: /event#262/ });
    await waitFor(() => expect(findContractElement(dialog, 'pre')?.textContent).toContain('dns-7.example.test'));
    expect(JSON.parse(findContractElement(dialog, 'pre')!.textContent!)).toEqual(original.events[262]);
    expect(mockClient.getWorkerResourceState(analysisId)).toBe('available');
  }, 45000);

  it('WP05 real HAR App entry keeps the central list while the right panel reads, copies and downloads original Worker bodies', async () => {
    mockRealHarPage = true;
    const media = jest.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: query === '(min-width: 1152px)', media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
      dispatchEvent: () => false,
    }));
    const canvas = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const copy = jest.fn().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
    const blobs: Blob[] = [];
    const downloads: string[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn(blob => { blobs.push(blob as Blob); return 'blob:wp05'; });
    URL.revokeObjectURL = jest.fn();
    const anchor = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    const bodies = [0, 1].map(index => `body-${index}\n${String(index).repeat(4_300_000)}`);
    const text = JSON.stringify({ log: { version: '1.2', entries: bodies.map((body, index) => ({
      startedDateTime: `2026-01-01T00:00:0${index}Z`, time: 100,
      request: { method: 'GET', url: `https://example.test/body-${index}`, headers: [] },
      response: { status: 200, headers: [], content: { mimeType: 'text/plain', size: body.length, text: body } },
      timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 100, receive: 0 },
    })) } });
    try {
      const view = render(<App />);
      const input = findContractElement<HTMLInputElement>(view.container, 'input[type=file]');
      if (!input) throw new Error('HAR initial upload input missing');
      await userEvent.upload(input, new File([text], 'body-fixture.har'));
      await screen.findByText('请求详情', { selector: '.result-workbench-nav-text' }, { timeout: 15000 });
      await userEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '请求详情' }));
      await screen.findByText('body-0');
      const list = screen.getByLabelText('HAR 请求列表');
      const scrollBody = findContractElement<HTMLElement>(list, '.ant-table-body')!;
      scrollBody.scrollTop = 63;
      scrollBody.scrollLeft = 37;
      fireEvent.scroll(scrollBody);
      for (const index of [1, 0]) {
        await waitFor(() => expect(findContractElement(list, '.ant-spin-blur')).toBeNull());
        const row = findContractAncestor<HTMLElement>(within(list).getByText(`body-${index}`), '.ant-table-row')!;
        // JSDOM dispatch proves the entire row handler; physical hit testing is
        // deliberately reserved for the separate desktop-browser acceptance.
        fireEvent.click(row);
        const detail = await screen.findByRole('complementary', { name: 'HAR 请求详情' });
        expect(findContractAncestor(detail, '.result-workbench-detail-slot')).not.toBeNull();
        expect(screen.getByLabelText('HAR 请求列表')).toBe(list);
        await userEvent.click(within(detail).getByRole('tab', { name: 'Response' }));
        await userEvent.click(within(detail).getByRole('button', { name: '加载响应内容' }));
        await within(detail).findByRole('button', { name: '复制响应正文' }, { timeout: 10000 });
        await userEvent.click(within(detail).getByRole('button', { name: '复制响应正文' }));
        expect(copy.mock.calls[copy.mock.calls.length - 1][0] === bodies[index]).toBe(true);
        await userEvent.click(within(detail).getByRole('button', { name: '下载响应正文' }));
        expect(downloads[downloads.length - 1]).toBe(`har-response-${index}.txt`);
        const downloaded = await new Promise<string>(resolve => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.readAsText(blobs[blobs.length - 1]);
        });
        expect(downloaded === bodies[index]).toBe(true);
        expect(requests.some(request => request.type === 'get-har-response-body' && request.payload.entryId === index)).toBe(true);
        fireEvent.keyDown(detail, { key: 'Escape' });
        await waitFor(() => expect(row).toHaveFocus());
        expect(scrollBody.scrollTop).toBe(63);
        expect(scrollBody.scrollLeft).toBe(37);
      }
    } finally {
      media.mockRestore();
      canvas.mockRestore();
      anchor.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  }, 45000);

  it('WP04 Trace → independent HAR → return preserves production paging and original screenshot evidence', async () => {
    const { client, session } = await loadTrace();
    const before = await readTraceEvidence(client);
    await appendIndependent(harText, 'independent.har');
    await screen.findByText('HAR 原页', {}, { timeout: 10000 });
    await userEvent.click(reportFile('current:trace'));
    expect(window.location.hash).toMatch(/^#trace/);
    expect(client.getSnapshot().status).toBe(session.state);
    const after = await readTraceEvidence(client);
    expect(after.page.events).toEqual(before.page.events);
    expect(after.next?.type === 'event-log-result' && after.next.events)
      .toEqual(before.next?.type === 'event-log-result' && before.next.events);
    const { requestId: _beforeId, ...beforeEvidence } = before.evidence;
    const { requestId: _afterId, ...afterEvidence } = after.evidence;
    expect(afterEvidence).toEqual(beforeEvidence);
    expect(traceRequests[0].some(r => r.type === 'cancel-trace-task')).toBe(false);
  }, 30000);

  it('WP07 default public Trace keeps seven old hashes, evidence paging and WP03 return focus', async () => {
    mockRealTracePage = true;
    delete process.env.REACT_APP_ENABLE_TRACE_WORKBENCH;
    const view = render(<App />);
    const publicText = JSON.stringify({ traceEvents: [
      { name: 'process_name', ph: 'M', pid: 7, ts: 0, args: { name: 'Renderer' } },
      { name: 'thread_name', ph: 'M', pid: 7, tid: 8, ts: 0, args: { name: 'CrRendererMain' } },
      ...Array.from({ length: 80 }, (_, index) => [
        { name: 'ResourceSendRequest', cat: 'devtools.timeline', ph: 'I', ts: index * 100000,
          pid: 7, tid: 8, args: { data: { requestId: String(index), url: `https://example.test/request-${index}`, requestMethod: 'GET' } } },
        { name: 'ResourceReceiveResponse', cat: 'devtools.timeline', ph: 'I', ts: index * 100000 + 50000,
          pid: 7, tid: 8, args: { data: { requestId: String(index), statusCode: index === 0 ? 404 : 200 } } },
        { name: 'ResourceFinish', cat: 'devtools.timeline', ph: 'I', ts: index * 100000 + 60000,
          pid: 7, tid: 8, args: { data: { requestId: String(index), didFail: false } } },
      ]).flat(),
    ] });
    await userEvent.upload(findContractElement<HTMLInputElement>(view.container, 'input[type=file]')!,
      new File([publicText], 'public.trace'));
    await screen.findByText('性能诊断', { selector: 'h1' }, { timeout: 10000 });
    activeView('.result-workbench-main').getByRole('heading', { name: '性能诊断' });
    expect(screen.queryByText('分析工作台（内部）')).toBeNull();
    expect(activeView('.result-workbench-main').queryByRole('button', { name: '打开交互式性能分析' })).toBeNull();
    const routes = [
      ['结论', 'conclusion'], ['概览', 'overview'], ['网络', 'network'],
      ['主线程', 'main-thread'], ['渲染', 'rendering'], ['交互', 'interactions'], ['全部证据', 'evidence'],
    ];
    for (const [label, hash] of routes) {
      fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: label }));
      expect(window.location.hash).toBe(`#trace/${hash}`);
      expect(screen.getByTestId(`trace-${hash}-tab`)).toBeVisible();
    }
    const evidence = screen.getByTestId('trace-evidence-tab');
    fireEvent.click(within(evidence).getByRole('button', { name: /继续显示/ }));
    expect(within(evidence).getAllByTestId('trace-evidence-row')).toHaveLength(50);
    const table = findContractElement<HTMLElement>(evidence, '.trace-compact-table-wrap')!;
    table.scrollTop = 63;
    table.scrollLeft = 17;
    fireEvent.scroll(table);
    const more = within(evidence).getByRole('button', { name: /继续显示/ });
    act(() => more.focus());
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '结论' }));
    const locate = activeView('[data-testid="trace-conclusion-tab"]').getAllByRole('button', { name: /查看证据索引/ })[0];
    act(() => locate.focus());
    fireEvent.click(locate);
    await waitFor(() => expect(findContractElement(view.container, '.trace-evidence-table .is-highlighted')).toHaveFocus());
    expect(window.location.hash).toBe('#trace/evidence');
    fireEvent.click(activeView('[data-testid="trace-evidence-tab"]').getByRole('button', { name: '返回诊断结论' }));
    await waitFor(() => expect(window.location.hash).toBe('#trace/conclusion'));
    expect(locate).toHaveFocus();
    fireEvent.click(activeView('.result-workbench-sidebar').getByRole('button', { name: '全部证据' }));
    expect(within(evidence).getAllByTestId('trace-evidence-row')).toHaveLength(50);
    expect(table.scrollTop).toBe(63);
    expect(table.scrollLeft).toBe(17);
    expect(more).toHaveFocus();
    expect(traceRequests).toHaveLength(1);
    expect(traceRequests[0].some(request => request.type === 'workbench-request')).toBe(false);
    const downloads: Blob[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const anchor = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    URL.createObjectURL = jest.fn(blob => {
      if (blob instanceof Blob) downloads.push(blob);
      return 'blob:wp07-public-export';
    });
    URL.revokeObjectURL = jest.fn();
    try {
      for (const format of ['Markdown', 'JSON']) {
        fireEvent.click(activeView('.trace-export-actions').getByRole('button', { name: `导出 ${format}` }));
        const preview = await screen.findByRole('dialog');
        expect(preview).toHaveTextContent(format === 'JSON' ? '结构化诊断数据' : '诊断与性能报告');
        fireEvent.click(within(preview).getByRole('button', { name: '下载文件' }));
        fireEvent.click(within(preview).getByRole('button', { name: /取\s*消/ }));
      }
      expect(downloads).toHaveLength(2);
      expect(await readFile(new File([downloads[0]], 'report.md'))).toContain('# Chromium Performance Trace 分析报告');
      const payload = JSON.parse(await readFile(new File([downloads[1]], 'report.json')));
      expect(payload.boundedRequests).toHaveLength(80);
      expect(payload.intakeSummary.eventCount).toBe(242);
    } finally {
      anchor.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  }, 45000);

  it.each([false, true])('WP07 real Trace Timeline entry restores range, brush, evidence and focus; CPU profile=%s', async cpu => {
    mockRealTracePage = true;
    const keys = ['REACT_APP_ENABLE_TRACE_TIMELINE', 'REACT_APP_ENABLE_TRACE_EXPERT_ANALYSIS'];
    const flags = keys.map(key => process.env[key]);
    keys.forEach(key => { process.env[key] = '1'; });
    const canvasHost = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const media = jest.spyOn(window, 'matchMedia').mockImplementation(query => ({
      matches: false, media: query, onchange: null, addListener() {}, removeListener() {},
      addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
    }));
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn(() => 'blob:wp07-synthetic');
    URL.revokeObjectURL = jest.fn();
    const events = JSON.parse(traceText).traceEvents as Record<string, unknown>[];
    if (cpu) events.push(
      { name: 'Profile', ts: 0, pid: 7, tid: 8, id: 'p', args: { data: { startTime: 0 } } },
      { name: 'ProfileChunk', ts: 10, pid: 7, tid: 8, id: 'p', args: { data: {
        cpuProfile: { nodes: [
          { id: 1, callFrame: { functionName: '(root)' }, children: [2] },
          { id: 2, callFrame: { functionName: 'syntheticWork' } },
        ], samples: [2, 2] }, timeDeltas: [10000, 10000],
      } } },
    );
    else events.pop(); // Missing screenshots and CPU profile must keep the timeline usable.
    try {
      const view = render(<App />);
      const upload = screen.getByLabelText('选择诊断文件');
      await userEvent.upload(upload,
        new File([JSON.stringify({ traceEvents: events })], 'workbench.trace'));
      // Text lookup avoids repeated accessible-name/style scans while the
      // production Worker and ready-state timer deliver the real result page.
      await screen.findByText('分析工作台（内部）', {}, { timeout: 10000 });
      fireEvent.click(activeView('.trace-workbench-internal').getByRole('button', { name: '打开交互式性能分析' }));
      await activeView('.result-workbench-main').findByRole('application', { name: 'Timeline 画布' }, { timeout: 10000 });
      // Keep accessibility/visibility checks local to the real controls. A
      // document-wide name query computes styles for retained inactive reports.
      const timeline = within(findContractElement<HTMLElement>(view.container, '.trace-timeline-workbench')!);
      const viewportControls = within(timeline.getByRole('toolbar', { name: '时间轴视口控制' }));
      const client = mockTraceClients[0];
      await waitFor(() => expect(client.getSnapshot().viewport).toBeDefined());
      const initialRange = client.getSnapshot().viewport!.range;
      fireEvent.click(viewportControls.getByRole('button', { name: '放大时间轴' }));
      await waitFor(() => expect(client.getSnapshot().viewport!.range).not.toEqual(initialRange));
      const zoomRange = client.getSnapshot().viewport!.range;
      fireEvent.click(viewportControls.getByRole('button', { name: '向右平移' }));
      await waitFor(() => expect(client.getSnapshot().viewport!.range.startUs).toBeGreaterThan(zoomRange.startUs));
      const beforeRange = client.getSnapshot().viewport!.range;
      const canvas = timeline.getByRole('application', { name: 'Timeline 画布' });
      jest.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
        x: 0, y: 0, left: 0, top: 0, right: 900, bottom: 400, width: 900, height: 400, toJSON() {},
      });
      fireEvent.mouseDown(canvas, { clientX: 200, clientY: 60 });
      fireEvent.mouseUp(canvas, { clientX: 330, clientY: 60 });
      await waitFor(() => expect(client.getSnapshot().selection).toBeDefined());
      const beforeSelection = client.getSnapshot().selection!.range;
      const main = timeline.getByRole('main', { name: 'Trace Timeline 工作区' });
      main.scrollTop = 91;
      fireEvent.scroll(main);
      act(() => canvas.focus());
      fireEvent.keyDown(canvas, { key: 'Home' });
      fireEvent.keyDown(canvas, { key: 'Enter' });
      await screen.findByText(/事件详情 · RunTask-/);
      const detail = client.getSnapshot().eventDetail!.detail;
      const analysisDrawer = within(findContractElement<HTMLElement>(view.container, '.trace-analysis-drawer')!);
      fireEvent.click(analysisDrawer.getByRole('button', { name: '查看原始证据白名单详情' }));
      // Let the real receipt render before the visibility/name scan. A broad
      // region query can otherwise occupy JSDOM's thread until its own deadline.
      await analysisDrawer.findByText('Evidence ID', { selector: 'dt' });
      const raw = await analysisDrawer.findByRole('region', { name: 'Trace 原证据定位' });
      expect(raw).toHaveTextContent(detail.evidenceIds[0]);
      expect(raw).toHaveTextContent(`${detail.startUs} μs`);
      expect(raw).toHaveTextContent('7 / 8');
      expect(raw).toHaveTextContent('不包含 args、源码或完整原事件');
      fireEvent.click(within(findContractElement<HTMLElement>(view.container, '.trace-analysis-drawer-actions')!).getByRole('button', { name: '返回先前视口' }));
      await waitFor(() => expect(canvas).toHaveFocus());
      expect(main.scrollTop).toBe(91);
      expect(client.getSnapshot().viewport!.range).toEqual(beforeRange);
      expect(client.getSnapshot().selection!.range).toEqual(beforeSelection);
      expect(screen.queryByText(/事件详情 · RunTask-/)).toBeNull();
      expect(cpu || (screen.queryByText(/CPU 调用栈：当前 Trace 未提供/) !== null
        && screen.queryByText(/截图：当前 Trace 未提供/) !== null)).toBe(true);
      // Use the original public navigation while the same timeline remains live.
      fireEvent.click(within(findContractElement<HTMLElement>(view.container, '.result-workbench-sidebar')!).getByRole('button', { name: '主线程' }));
      expect(window.location.hash).toBe('#trace/main-thread');
      expect(timeline.getByRole('application', { name: 'Timeline 画布' })).toBe(canvas);
      expect(client.getSnapshot().viewport!.range).toEqual(beforeRange);
      fireEvent.click(timeline.getByRole('tab', { name: 'Call Tree' }));
      let profileHasExpectedContent = false;
      let cpuCapabilityMissing = false;
      if (cpu) {
        // CPU samples are in the full window, outside the selected brush.
        fireEvent.click(viewportControls.getByRole('button', { name: '缩小时间轴' }));
        fireEvent.click(viewportControls.getByRole('button', { name: '缩小时间轴' }));
        await waitFor(() => {
          if (JSON.stringify(client.getSnapshot().viewport!.range) !== JSON.stringify(initialRange)) {
            throw new Error('Timeline did not return to the full CPU sample window');
          }
        });
        fireEvent.mouseDown(canvas, { clientX: 112, clientY: 60 });
        fireEvent.mouseUp(canvas, { clientX: 900, clientY: 60 });
        await waitFor(() => {
          if (!client.getSnapshot().callTree?.nodes.some(node => node.functionName === 'syntheticWork')) {
            throw new Error('Call Tree did not include the CPU sample');
          }
        });
        profileHasExpectedContent = timeline.getByRole('tabpanel').textContent?.includes('syntheticWork') === true;
        fireEvent.click(timeline.getByRole('tab', { name: 'Flame Chart' }));
        await waitFor(() => {
          if (!client.getSnapshot().flameChart?.frames.some(frame => frame.functionName === 'syntheticWork')) {
            throw new Error('Flame Chart did not include the CPU sample');
          }
        });
        profileHasExpectedContent = profileHasExpectedContent
          && timeline.getByRole('tabpanel').textContent?.includes('syntheticWork') === true;
        fireEvent.click(timeline.getByRole('tab', { name: 'Bottom-up' }));
        await waitFor(() => {
          if (!client.getSnapshot().bottomUp?.nodes.some(node => node.functionName === 'syntheticWork')) {
            throw new Error('Bottom-up view did not include the CPU sample');
          }
        });
        profileHasExpectedContent = profileHasExpectedContent
          && timeline.getByRole('tabpanel').textContent?.includes('syntheticWork') === true;
      } else {
        await waitFor(() => {
          if (!client.getSnapshot().session?.missingCapabilities.some(item => item.capability === 'cpu-profile')) {
            throw new Error('Missing CPU profile capability was not reported');
          }
        });
        cpuCapabilityMissing = client.getSnapshot().session?.missingCapabilities.some(item => item.capability === 'cpu-profile') === true;
      }
      expect(cpu ? profileHasExpectedContent : cpuCapabilityMissing).toBe(true);
      const original = await client.queryEvidence(detail.evidenceIds[0]);
      await appendIndependent(harText, 'independent-wp07.har');
      await screen.findByText('HAR 原页', {}, { timeout: 10000 });
      await userEvent.click(reportFile('current:trace'));
      expect(timeline.getByRole('application', { name: 'Timeline 画布' })).toBe(canvas);
      const after = await client.queryEvidence(detail.evidenceIds[0]);
      if (original.type !== 'evidence-result' || after.type !== 'evidence-result') throw new Error('Original evidence unavailable');
      expect(after.evidence).toEqual(original.evidence);
      expect(traceRequests[0].some(request => request.type === 'cancel-trace-task')).toBe(false);
      let secondOwnerEvidencePreserved = cpu;
      let secondOwnerDidNotCancel = cpu;
      if (!cpu) {
        await appendIndependent(JSON.stringify({ traceEvents: events.map((event, index) =>
          index === 0 ? { ...event, dur: 61 } : event) }), 'second-wp07.trace');
        await waitFor(() => {
          if (mockTraceClients.length !== 2) throw new Error('Second Trace owner was not created');
        }, { timeout: 10000 });
        fireEvent.click(within(findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden]) .trace-workbench-internal')!).getByRole('button', { name: '打开交互式性能分析' }));
        const second = mockTraceClients[1];
        await waitFor(() => {
          if (!second.getSnapshot().viewport) throw new Error('Second Trace owner did not create a viewport');
        });
        const secondOriginal = await second.queryEvidence('trace:event:0');
        const firstOriginal = await client.queryEvidence('trace:event:0');
        if (secondOriginal.type !== 'evidence-result' || firstOriginal.type !== 'evidence-result') throw new Error('Two real evidence owners missing');
        const evidenceMatches = secondOriginal.evidence.evidenceId === firstOriginal.evidence.evidenceId
          && secondOriginal.evidence.durationUs === 61 && firstOriginal.evidence.durationUs === 60;
        fireEvent.click(activeView('.result-navigation__actions').getByRole('button', { name: /重新上传/ }));
        await waitFor(() => {
          if (second.getSnapshot().status !== 'released') throw new Error('Replaced Trace owner was not released');
        });
        await userEvent.click(within(findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden]) .home-file-rail')!).getAllByRole('button')[0]);
        const canvasPreserved = timeline.getByRole('application', { name: 'Timeline 画布' }) === canvas;
        const survivor = await client.queryEvidence('trace:event:0');
        secondOwnerEvidencePreserved = canvasPreserved && evidenceMatches && survivor.type === 'evidence-result'
          && JSON.stringify(survivor.evidence) === JSON.stringify(firstOriginal.evidence);
        secondOwnerDidNotCancel = !traceRequests[0].some(request => request.type === 'cancel-trace-task');
      }
      expect(secondOwnerEvidencePreserved).toBe(true);
      expect(secondOwnerDidNotCancel).toBe(true);
    } finally {
      keys.forEach((key, index) => {
        if (flags[index] === undefined) delete process.env[key];
        else process.env[key] = flags[index];
      });
      canvasHost.mockRestore();
      media.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  }, 60000);

  it('WP04 two Trace tasks query separately; resetting and reuploading one closes only its own generation', async () => {
    const { client: first } = await loadTrace();
    const before = await readTraceEvidence(first);
    await appendIndependent(traceText.replace('"dur":60', '"dur":61'), 'second.trace');
    await waitFor(() => expect(mockTraceClients).toHaveLength(2), { timeout: 10000 });
    const second = mockTraceClients[1];
    await second.createSession();
    const secondEvidence = await readTraceEvidence(second);
    expect(secondEvidence.page.events[0].id).toBe(before.page.events[0].id);
    expect(secondEvidence.page.events[0].durationUs).not.toBe(before.page.events[0].durationUs);
    // Session and event IDs are local to each Worker; owner/source routing must
    // remain isolated even when both Workers produce identical local IDs.
    expect(first.getSnapshot().session?.sessionId).toBe(second.getSnapshot().session?.sessionId);
    expect(first.getSnapshot().session?.source.sourceId).not.toBe(second.getSnapshot().session?.source.sourceId);
    await userEvent.click(screen.getByRole('button', { name: /重新上传/ }));
    await waitFor(() => expect(second.getSnapshot().status).toBe('released'));
    expect(traceRequests[1].some(r => r.type === 'workbench-request' && r.request.type === 'release-session')).toBe(true);
    expect(traceRequests[0].some(r => r.type === 'cancel-trace-task')).toBe(false);
    expect((await readTraceEvidence(first)).page.events).toEqual(before.page.events);
    const input = screen.getByLabelText('选择诊断文件');
    await userEvent.upload(input, new File([traceText.replace('"dur":60', '"dur":62')], 'replacement.trace'));
    await waitFor(() => expect(mockTraceClients).toHaveLength(3), { timeout: 10000 });
    const replacement = mockTraceClients[2];
    await replacement.createSession();
    expect((await readTraceEvidence(replacement)).page.events[0].durationUs).toBe(62);
    await replacement.close();
    expect(replacement.getSnapshot().status).toBe('released');
    expect((await readTraceEvidence(first)).page.events).toEqual(before.page.events);
    await userEvent.click(reportFile('current:trace'));
    expect(window.location.hash).toMatch(/^#trace/);
  }, 40000);

  it('WP04 cancelling an independent Trace parse stops its Worker while the original Trace remains queryable', async () => {
    const { client } = await loadTrace();
    holdTraceResult = true;
    await appendIndependent(traceText, 'cancelled.trace');
    // Hold only delivery of the production result, leaving the App in parsing.
    await waitFor(() => expect(heldTraceResult?.type).toBe('trace-analysis-result'), { timeout: 10000 });
    await userEvent.click(screen.getByRole('button', { name: '停止分析' }));
    await screen.findByText('已请求取消');
    expect(traceRequests[1].some(r => r.type === 'cancel-trace-task')).toBe(true);
    expect(traceRequests[0].some(r => r.type === 'cancel-trace-task')).toBe(false);
    await userEvent.click(within(findContractElement<HTMLElement>(document, '[data-local-session]:not([hidden]) .home-file-rail')!).getAllByRole('button')[0]);
    await readTraceEvidence(client);
    expect(mockTraceClients).toHaveLength(1);
  }, 30000);

  async function loadBoth() {
    const view = render(<App />);
    const first = findContractElement<HTMLInputElement>(view.container, 'input[type=file]');
    if (!first) throw new Error('Real initial upload input missing');
    await userEvent.upload(first, new File([harText], 'original.har'));
    await waitFor(() => {
      if (!screen.queryByText('HAR 原页')) throw new Error(
        `Intake state: ${findContractElement(view.container, 'main')?.textContent}; requests=${requests.length}`,
      );
    }, { timeout: 8000 });
    expect(activeView('.result-navigation__actions').queryByRole('button', { name: /更新来源/ })).toBeNull();
    const second = findContractElement<HTMLInputElement>(view.container, 'input[type=file]');
    if (!second) throw new Error('Real missing-source input missing');
    await userEvent.upload(second, new File([netlogText], 'original.json'));
    expect(await screen.findByText('NetLog 原页', {}, { timeout: 8000 })).toBeInTheDocument();
    const parses = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> =>
      r.type === 'success' && (r.resultType === 'har' || r.resultType === 'netlog') && !r.replacement);
    const har = parses.find(r => r.resultType === 'har');
    const netlog = parses.find(r => r.resultType === 'netlog');
    if (!har?.rawDataId || !netlog?.rawDataId) throw new Error('Two real resident slots not loaded');
    return { har, netlog };
  }

  async function update(kind: 'har' | 'netlog', text: string) {
    await userEvent.hover(activeView('.result-navigation__actions').getByRole('button', { name: /更新来源/ }));
    await userEvent.click(await screen.findByText(kind === 'har' ? '替换 HAR' : '替换 NetLog'));
    await userEvent.upload(screen.getByLabelText('选择更新来源文件'), new File(
      [text], kind === 'har' ? 'next.har' : 'next.json',
    ));
  }

  it('WP04 independent same-name HAR tasks retain separate Worker evidence and do not pair or reparse on switch', async () => {
    const view = render(<React.StrictMode><App /></React.StrictMode>);
    const first = findContractElement<HTMLInputElement>(view.container, 'input[type=file]');
    if (!first) throw new Error('Initial input missing');
    await userEvent.upload(first, new File([harText], 'same.har'));
    await screen.findByText('HAR 原页', {}, { timeout: 8000 });
    await appendIndependent(harText.replace('原 HAR', '独立 HAR'), 'same.har');
    await waitFor(() => expect(screen.getAllByText('HAR 原页')).toHaveLength(2), { timeout: 8000 });
    const parsed = responses.filter((r): r is Extract<WorkerResponse, { type: 'success' }> =>
      r.type === 'success' && r.resultType === 'har');
    expect(parsed).toHaveLength(2);
    expect(parsed[0].rawDataId).not.toBe(parsed[1].rawDataId);
    const count = requests.filter(r => r.type === 'parse-har').length;
    const switcher = screen.getByRole('navigation', { name: '已解析文件' });
    const options = within(switcher).getAllByRole('button', { name: /same\.har · HAR · 文件/ });
    expect(options).toHaveLength(2);
    expect(options.map(option => option.getAttribute('data-file-key'))).toEqual(['current:har', 'file-session-1:har']);
    await userEvent.click(reportFile('current:har'));
    expect(window.location.hash).toBe('#har/summary');
    expect(reportFile('current:har')).toHaveFocus();
    await userEvent.click(reportFile('file-session-1:har'));
    expect(window.location.hash).toBe('#har/summary');
    expect(reportFile('file-session-1:har')).toHaveFocus();
    expect(requests.filter(r => r.type === 'parse-har')).toHaveLength(count);
    expect(await mockClient.getRawValueInWorker(parsed[0].rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(parsed[1].rawDataId!, 'log.comment')).toMatchObject({ text: '独立 HAR' });
    expect(activeView('.result-navigation__actions').queryByRole('button', { name: /更新来源/ })).toBeNull();

    // The accepted two-slot budget is unchanged. A third task must fail explicitly
    // without evicting either already-readable independent result.
    await appendIndependent(harText, 'third.har');
    await screen.findByText('分析已停止', {}, { timeout: 8000 });
    await userEvent.click(within(findContractElement<HTMLElement>(view.container, '[data-local-session]:not([hidden])')!).getByRole('button', { name: '重新选择文件' }));
    await screen.findByText('已请求取消');
    expect(await mockClient.getRawValueInWorker(parsed[0].rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(parsed[1].rawDataId!, 'log.comment')).toMatchObject({ text: '独立 HAR' });
  }, 25000);

  it.each(['har', 'netlog'] as const)('full-capacity %s replacement uses the actual header menu and file input', async kind => {
    const residents = await loadBoth();
    await update(kind, (kind === 'har' ? harText : netlogText).replace('原 ', '新 '));
    await waitFor(() => expect(requests.some(r => r.type === 'raw-replacement-control' && r.payload.action === 'accept')).toBe(true));
    const old = residents[kind];
    const other = residents[kind === 'har' ? 'netlog' : 'har'];
    expect(mockClient.getWorkerResourceState(old.rawDataId!)).toBe('expired');
    await expect(mockClient.getRawValueInWorker(old.rawDataId!, 'comment')).rejects.toThrow();
    const commit = responses.find((r): r is Extract<WorkerResponse, { type: 'raw-replacement-receipt' }> =>
      r.type === 'raw-replacement-receipt' && r.receipt.state === 'committed');
    const nextId = commit?.receipt.resources.find(r => r.kind === 'raw-store')?.resourceId;
    expect(await mockClient.getRawValueInWorker(nextId!, kind === 'har' ? 'log.comment' : 'comment'))
      .toMatchObject({ text: kind === 'har' ? '新 HAR' : '新 NetLog' });
    expect(await mockClient.getRawValueInWorker(other.rawDataId!, kind === 'har' ? 'comment' : 'log.comment'))
      .toMatchObject({ text: kind === 'har' ? '原 NetLog' : '原 HAR' });
    await waitFor(() => expect(activeView('.result-navigation__actions').getByRole('button', { name: /更新来源/ })).toBeEnabled());
    await userEvent.click(activeView('.result-navigation__actions').getByRole('button', { name: /重新上传/ }));
    const release = within(await screen.findByRole('dialog', { name: '释放文件' }));
    expect(release.getByText(/将一起释放/)).toBeInTheDocument();
    expect(mockClient.getWorkerResourceState(other.rawDataId!)).toBe('available');
    await userEvent.click(release.getByRole('button', { name: '确认释放' }));
    expect(await screen.findByText('导入诊断文件')).toBeInTheDocument();
  }, 20000);

  it.each(['har', 'netlog'] as const)('precommit %s cancellation retains both sources and ignores late prepared response', async kind => {
    const residents = await loadBoth();
    holdPrepare = true;
    await update(kind, (kind === 'har' ? harText : netlogText).replace('原 ', '新 '));
    await waitFor(() => expect(held).toBeDefined());
    await userEvent.click(activeView('.app-content > [role="status"]').getByRole('button', { name: '取消更新' }));
    await waitFor(() => expect(responses.some(r => r.type === 'cancelled')).toBe(true));
    await act(async () => { listener?.(new MessageEvent('message', { data: held })); });
    expect(requests.some(r => r.type === 'raw-replacement-control' && r.payload.action === 'commit')).toBe(false);
    expect(await mockClient.getRawValueInWorker(residents.har.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(residents.netlog.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
    if (residents.har.payload && typeof residents.har.payload === 'object') mockClient.assertWorkerResultCurrent(residents.har.payload);
    if (residents.netlog.payload && typeof residents.netlog.payload === 'object') mockClient.assertWorkerResultCurrent(residents.netlog.payload);
  }, 20000);

  it('rejects a NetLog selected from Replace HAR before dispatch and preserves the original pages', async () => {
    const residents = await loadBoth();
    const parseCount = requests.filter(r => r.type === 'parse-har' || r.type === 'parse-netlog').length;
    await update('har', netlogText);
    await screen.findByText(/更新文件格式与所选来源不匹配/);
    expect(requests.filter(r => r.type === 'parse-har' || r.type === 'parse-netlog')).toHaveLength(parseCount);
    expect(await mockClient.getRawValueInWorker(residents.har.rawDataId!, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await mockClient.getRawValueInWorker(residents.netlog.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
    expect(activeView('.result-navigation__actions').getByRole('button', { name: /更新来源/ })).toBeEnabled();
  }, 20000);

  it('receipt repair keeps rejected-without-old-slot unconfirmed after the real manual reconciliation entry', async () => {
    const residents = await loadBoth();
    holdPrepare = true;
    await update('har', harText.replace('原 ', '新 '));
    await waitFor(() => expect(held).toBeDefined());
    await mockClient.releaseRawDataInWorker({ rawDataId: residents.har.rawDataId! });
    holdPrepare = false;
    await act(async () => { listener?.(new MessageEvent('message', { data: held })); });
    await screen.findByText(/更新结果尚未确认/);
    expect(responses.some(r => r.type === 'raw-replacement-receipt'
      && r.receipt.state === 'rejected' && !r.receipt.oldEntryPresent)).toBe(true);
    await userEvent.click(activeView('.app-content > [role="status"]').getByRole('button', { name: '核对更新结果' }));
    await waitFor(() => expect(activeView('.app-content > [role="status"]').getByRole('button', { name: '核对更新结果' })).toBeEnabled());
    expect(screen.getByText(/更新结果尚未确认/)).toBeInTheDocument();
    expect(screen.queryByText('本次更新未提交，原来源已保留')).toBeNull();
    expect(await mockClient.getRawValueInWorker(residents.netlog.rawDataId!, 'comment')).toMatchObject({ text: '原 NetLog' });
  }, 20000);

  it.each(['har', 'netlog'] as const)('lost %s receipt recovery stays on original transaction and leaves other evidence usable', async kind => {
    const residents = await loadBoth();
    dropReceipts = true;
    await update(kind, (kind === 'har' ? harText : netlogText).replace('原 ', '新 '));
    await screen.findByText(/更新结果尚未确认/);
    const other = residents[kind === 'har' ? 'netlog' : 'har'];
    expect(await mockClient.getRawValueInWorker(other.rawDataId!, kind === 'har' ? 'comment' : 'log.comment'))
      .toMatchObject({ text: kind === 'har' ? '原 NetLog' : '原 HAR' });
    if (other.payload && typeof other.payload === 'object') mockClient.assertWorkerResultCurrent(other.payload);
    await userEvent.click(activeView('.result-navigation__actions').getByRole('button', { name: /重新上传/ }));
    expect(screen.queryByText('导入诊断文件')).toBeNull();
    async function verifyNetLogExportRemainsAvailable() {
      await userEvent.hover(activeView('.result-navigation__actions').getByRole('button', { name: /导出报告/ }));
      await userEvent.click(await screen.findByText('JSON 数据'));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByLabelText<HTMLTextAreaElement>('导出内容').value).toContain('totalEvents');
      await userEvent.click(within(dialog).getByRole('button', { name: /取\s*消/ }));
    }
    if (kind === 'har') await verifyNetLogExportRemainsAvailable();
    const count = requests.filter(r => r.type === 'parse-har' || r.type === 'parse-netlog').length;
    dropReceipts = false;
    const accepted = new Promise<void>(resolve => {
      const onMessage = (response: WorkerResponse) => {
        if (response.type !== 'raw-replacement-receipt' || response.receipt.state !== 'committed'
          || !requests.some(r => r.type === 'raw-replacement-control' && r.payload.action === 'accept' && r.id === response.id)) return;
        thread.off('message', onMessage);
        resolve();
      };
      thread.on('message', onMessage);
    });
    await userEvent.click(activeView('.app-content > [role="status"]').getByRole('button', { name: '核对更新结果' }));
    // Wait for the original transaction's acceptance before reading UI and resource state.
    await act(async () => { await accepted; });
    expect(screen.queryByRole('button', { name: '核对更新结果' })).toBeNull();
    expect(screen.queryByText(/更新结果尚未确认/)).toBeNull();
    expect(requests.filter(r => r.type === 'parse-har' || r.type === 'parse-netlog')).toHaveLength(count);
    const controls = requests.filter((r): r is Extract<WorkerRequest, { type: 'raw-replacement-control' }> =>
      r.type === 'raw-replacement-control');
    expect(new Set(controls.map(r => r.payload.transaction.task.taskId)).size).toBe(1);
    expect(mockClient.getWorkerResourceState(residents[kind].rawDataId!)).toBe('expired');
  }, 20000);
});
