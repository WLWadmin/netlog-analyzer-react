import { Worker as NodeWorker } from 'worker_threads';
import path from 'path';
import { createTraceWorkerTask } from './traceWorkerTask';
import type { TraceSourceOperation, TraceWorkerRequest, TraceWorkerResponse } from './traceWorkerProtocols';
import { scheduleAnalysisHeavyTask } from './analysisWorkerRegistry';
import {
  buildTraceJsonExport, buildTraceMarkdownReport, serializeTraceJsonExport,
} from '../parsers/trace/exportTraceReport';
import type { WorkbenchResponse } from '../workbench/protocol';

const traceText = JSON.stringify({
  traceEvents: [
    ...Array.from({ length: 205 }, (_, index) => ({
      name: `RunTask-${index}`, cat: 'devtools.timeline', ph: 'X',
      ts: index * 100, dur: 60, pid: 7, tid: 8,
    })),
    { name: 'Screenshot', ts: 20, args: { snapshot: 'AQIDBA==' } },
  ],
});
const harText = JSON.stringify({ log: { creator: { name: 'synthetic' }, entries: [] } });
const fixtures = new WeakMap<File, { text: string; blocked?: boolean; failRead?: boolean }>();
function fixture(text: string, blocked = false, failRead = false) {
  const file = new File([text], 'synthetic.json');
  fixtures.set(file, { text, blocked, failRead });
  return file;
}

/** A real thread executes the production Worker, parser, kernel and stores.
 * Only File/Web Worker host APIs and delivery/read gates are adapted.
 */
function startHost() {
  const thread = new NodeWorker(`
    const { parentPort, workerData } = require('worker_threads');
    const { File } = require('buffer');
    const fs = require('fs');
    const ts = require(workerData.typescript);
    require.extensions['.ts'] = (module, filename) => {
      module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
      }).outputText, filename);
    };
    global.File = File;
    const readers = new Map();
    global.postMessage = data => parentPort.postMessage(data);
    global.addEventListener = (type, listener) => parentPort.on('message', envelope => {
      if (envelope.control === 'resume') { readers.get(envelope.id)?.(); return; }
      if (envelope.control === 'crash') throw new Error('injected uncaught crash');
      const data = envelope.request;
      if (envelope.fixture) {
        const spec = envelope.fixture;
        const file = new File([spec.text], 'synthetic.json');
        if (spec.blocked) {
          file.text = async () => {
            parentPort.postMessage({ type: 'read-paused', id: data.request.requestId });
            await new Promise(resolve => readers.set(data.request.requestId, resolve));
            readers.delete(data.request.requestId);
            if (spec.failRead) throw new Error('injected read failure');
            return spec.text;
          };
        }
        data.file = file;
      }
      listener({ data });
    });
    require(workerData.entry);
    parentPort.postMessage({ type: 'host-ready' });
  `, {
    eval: true,
    workerData: { typescript: require.resolve('typescript'), entry: path.join(__dirname, 'traceAnalysisWorker.ts') },
    env: { ...process.env, REACT_APP_ENABLE_TRACE_ANALYSIS: '1', REACT_APP_ENABLE_TRACE_WORKBENCH: '1',
      REACT_APP_ENABLE_TRACE_TIMELINE: '1', REACT_APP_ENABLE_TRACE_EXPERT_ANALYSIS: '1',
      REACT_APP_ENABLE_TRACE_CROSS_SOURCE: '1', REACT_APP_ENABLE_TRACE_STAGE5: '1' },
  });
  const listeners = new Map<string, Set<EventListener>>();
  const sent: TraceWorkerRequest[] = [];
  const received: Array<TraceWorkerResponse | { type: 'read-paused' | 'host-ready'; id?: string }> = [];
  const notifications = new Set<() => void>();
  let holdReady = false;
  let holdSettled = false;
  let holdResult = false;
  const held: TraceWorkerResponse[] = [];
  const deliver = (data: unknown) => listeners.get('message')?.forEach(listener => listener({ data } as MessageEvent));
  thread.on('message', data => {
    // Browser structured cloning constructs bytes in the receiving realm.
    // Node's host realm differs from Jest's window, so adapt that host detail.
    if (data.type === 'workbench-response' && data.response.type === 'screenshot-result') {
      data.response.screenshot.bytes = new Uint8Array(data.response.screenshot.bytes);
    }
    received.push(data);
    notifications.forEach(notify => notify());
    if ((holdReady && data.type === 'workbench-source-ready')
      || (holdSettled && data.type === 'workbench-source-settled')
      || (holdResult && data.type === 'workbench-response' && data.response.type === 'source-change-result')) held.push(data);
    else deliver(data);
  });
  thread.on('error', () => listeners.get('error')?.forEach(listener => listener(new Event('error'))));
  const bridge = {
    postMessage(request: TraceWorkerRequest) {
      sent.push(request);
      thread.postMessage({ request, ...('file' in request ? { fixture: fixtures.get(request.file) } : {}) });
    },
    terminate: jest.fn(() => { void thread.terminate(); }),
    addEventListener(type: string, listener: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) { listeners.get(type)?.delete(listener); },
  };
  const waitFor = (predicate: (data: typeof received[number]) => boolean) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { notifications.delete(check); reject(new Error('Real Worker evidence missing')); }, 10000);
    const check = () => {
      if (!received.some(predicate)) return;
      clearTimeout(timer);
      notifications.delete(check);
      resolve();
    };
    notifications.add(check);
    check();
  });
  return {
    bridge, thread, sent, received, deliver, waitFor,
    ready: () => waitFor(data => data.type === 'host-ready'),
    pauseReady: () => { holdReady = true; },
    pauseSettled: () => { holdSettled = true; },
    pauseResult: () => { holdResult = true; },
    deliverHeld: () => { held.splice(0).forEach(deliver); },
    resume: (id: string) => thread.postMessage({ control: 'resume', id }),
    dispose: async () => {
      listeners.get('error')?.forEach(listener => listener(new Event('error')));
      await thread.terminate();
    },
  };
}

async function openWorkbench(host: ReturnType<typeof startHost>, timeout = 10000) {
  await host.ready();
  const task = createTraceWorkerTask(fixture(traceText), {
    hint: 'trace', enableWorkbench: true, workbenchSourceTimeoutMs: timeout,
  }, () => host.bridge as unknown as Worker);
  const outcome = await task.promise;
  if (outcome.kind !== 'trace' || !outcome.workbench) throw new Error('Production Workbench not created');
  const session = await outcome.workbench.createSession();
  return { task, client: outcome.workbench, result: outcome.result, session };
}

function payload(response: WorkbenchResponse | undefined) {
  if (!response) throw new Error('Production query returned no result');
  const { requestId: _requestId, ...value } = response;
  return value;
}

async function captureA(open: Awaited<ReturnType<typeof openWorkbench>>) {
  const range = open.session.range;
  const page = await open.client.queryEventLog(range);
  if (page?.type !== 'event-log-result') throw new Error('Event log missing');
  const continuation = page.truncation.continuation;
  expect(continuation).toBeDefined();
  expect(page.events[0].id).toBe('trace:timeline:0');
  const detail = await open.client.queryEventDetail(page.events[0].id);
  const evidence = await open.client.queryEvidence('trace:event:0');
  const bytes = await open.client.queryScreenshot('trace:screenshot:205');
  expect(detail.type).toBe('event-detail-result');
  expect(evidence.type).toBe('evidence-result');
  expect(bytes.type).toBe('screenshot-result');
  if (bytes.type === 'screenshot-result') expect(Array.from(bytes.screenshot.bytes)).toEqual([1, 2, 3, 4]);
  return {
    page: payload(page), continuation,
    next: payload(await open.client.queryEventLog(range, undefined, continuation)),
    viewport: payload(await open.client.queryViewport(range)),
    detail: payload(detail), evidence: payload(evidence), bytes: payload(bytes),
    sources: payload(await open.client.querySources()),
    json: serializeTraceJsonExport(buildTraceJsonExport(open.result)),
    markdown: buildTraceMarkdownReport(open.result),
  };
}

async function verifyA(open: Awaited<ReturnType<typeof openWorkbench>>, before: Awaited<ReturnType<typeof captureA>>) {
  expect(await captureA(open)).toEqual(before);
  expect(open.client.getSnapshot().session?.sessionRevision).toBe(open.session.sessionRevision);
  expect(open.client.getSnapshot().status).toBe(open.session.state);
}

function sourceRequest(host: ReturnType<typeof startHost>) {
  const envelope = [...host.sent].reverse().find(request => request.type === 'workbench-source-file');
  if (!envelope || envelope.type !== 'workbench-source-file') throw new Error('Source not dispatched');
  return envelope;
}
function operation(request: ReturnType<typeof sourceRequest>): TraceSourceOperation {
  return { requestId: request.request.requestId, sourceToken: request.request.sourceToken,
    sessionId: request.request.sessionId, sessionRevision: request.request.sessionRevision };
}

describe('WP02 Trace production Worker isolation', () => {
  it('withdraws an undispatched B ticket on timeout without sending cancel or altering A', async () => {
    const host = startHost();
    let active: ReturnType<typeof scheduleAnalysisHeavyTask> | undefined;
    try {
      const open = await openWorkbench(host, 20);
      const before = await captureA(open);
      active = scheduleAnalysisHeavyTask('synthetic-other-parser', () => undefined);
      await expect(open.client.addSource(fixture(harText), 'har')).rejects.toThrow('超时');
      expect(host.sent.some(request => request.type === 'workbench-source-file'
        || request.type === 'cancel-workbench-source')).toBe(false);
      active.release();
      await verifyA(open, before);
      expect(host.bridge.terminate).not.toHaveBeenCalled();
      await open.client.close();
    } finally { active?.release(); await host.dispose(); }
  });

  it.each(['timeout', 'cancel', 'read-fails'] as const)(
    'isolates dispatched B %s and returns admission only after the real read stops',
    async fault => {
      const host = startHost();
      let next: ReturnType<typeof scheduleAnalysisHeavyTask> | undefined;
      try {
        const open = await openWorkbench(host, fault === 'timeout' ? 100 : 10000);
        const before = await captureA(open);
        const promise = open.client.addSource(fixture(harText, true, fault === 'read-fails'), 'har');
        const rejected = promise.then(() => { throw new Error('B unexpectedly committed'); }, error => error);
        const source = sourceRequest(host);
        await host.waitFor(data => data.type === 'read-paused' && data.id === source.request.requestId);
        if (fault !== 'timeout') {
          await open.client.cancelSourceOperation(source.request.requestId);
        }
        expect(await rejected).toBeInstanceOf(Error);
        const started = jest.fn();
        next = scheduleAnalysisHeavyTask(`next-${fault}`, started);
        expect(next.state).toBe('queued');
        const identity = operation(source);
        host.deliver({ type: 'workbench-source-settled', taskId: source.taskId,
          operation: { ...identity, sourceToken: 'wrong-token' } });
        expect(next.state).toBe('queued');
        await verifyA(open, before);
        host.resume(source.request.requestId);
        await host.waitFor(data => data.type === 'workbench-source-settled'
          && data.operation.requestId === identity.requestId);
        expect(next.state).toBe('running');
        expect(started).toHaveBeenCalledTimes(1);
        next.release();
        await verifyA(open, before);
        // A retry still uses the original successful source sequence/revisions.
        const retried = await open.client.addSource(fixture(harText), 'har');
        expect(retried).toMatchObject({ type: 'source-change-result', sessionRevision: 2, sourceRevision: 1,
          sources: expect.arrayContaining([expect.objectContaining({ sourceId: 'har:1' })]) });
        await open.client.close();
      } finally { next?.release(); await host.dispose(); }
    },
  );

  it.each(['har', 'netlog', 'baseline'] as const)('discards a real late %s candidate-ready and wrong ACKs without changing A or granting another parser', async kind => {
    const host = startHost();
    let next: ReturnType<typeof scheduleAnalysisHeavyTask> | undefined;
    try {
      const open = await openWorkbench(host, 100);
      const before = await captureA(open);
      host.pauseReady();
      host.pauseSettled();
      const promise = kind === 'baseline'
        ? open.client.addComparisonBaseline(fixture(traceText))
        : open.client.addSource(fixture(kind === 'har' ? harText : '{"events":[]}'), kind);
      await expect(promise).rejects.toThrow('超时');
      const source = sourceRequest(host);
      const identity = operation(source);
      await host.waitFor(data => data.type === 'workbench-source-settled');
      next = scheduleAnalysisHeavyTask('late-next', jest.fn());
      expect(next.state).toBe('queued');
      for (const mutation of [
        { sourceToken: 'wrong' }, { sessionRevision: identity.sessionRevision + 1 },
        { sessionId: 'wrong' }, { requestId: 'wrong' },
      ]) host.deliver({ type: 'workbench-source-settled', taskId: source.taskId,
        operation: { ...identity, ...mutation } });
      host.deliver({ type: 'workbench-source-settled', taskId: source.taskId, operation: { ...identity, extra: true } });
      host.deliver({ type: 'workbench-source-settled', taskId: source.taskId });
      host.deliver({ type: 'workbench-source-ready', taskId: source.taskId, operation: { requestId: 'unknown' } });
      host.deliver({ type: 'workbench-response', taskId: source.taskId,
        response: { type: 'source-change-result', requestId: 'unknown' } });
      expect(next.state).toBe('queued');
      expect(host.bridge.terminate).not.toHaveBeenCalled();
      await verifyA(open, before);
      host.deliverHeld();
      expect(next.state).toBe('running');
      expect(host.sent.some(request => request.type === 'commit-workbench-source')).toBe(false);
      next.release();
      await verifyA(open, before);
      await open.client.close();
    } finally { next?.release(); await host.dispose(); }
  });

  it('uses the commit decision as the timeout boundary and accepts the real delayed success once', async () => {
    const host = startHost();
    try {
      const open = await openWorkbench(host, 100);
      host.pauseResult();
      const pending = open.client.addSource(fixture(harText), 'har');
      await host.waitFor(data => data.type === 'workbench-source-settled');
      await new Promise(resolve => setTimeout(resolve, 120));
      expect(host.sent.some(request => request.type === 'cancel-workbench-source')).toBe(false);
      host.deliverHeld();
      expect(await pending).toMatchObject({ type: 'source-change-result', sessionRevision: 2 });
      expect(open.client.getSnapshot().session?.sessionRevision).toBe(2);
      host.deliverHeld();
      expect(open.client.getSnapshot().session?.sessionRevision).toBe(2);
      await open.client.close();
    } finally { await host.dispose(); }
  });

  it('keeps successful add/replace/baseline revisions and original fields, rejecting a mismatched result', async () => {
    const host = startHost();
    try {
      const open = await openWorkbench(host);
      host.pauseReady();
      const pending = open.client.addSource(fixture(harText), 'har');
      await host.waitFor(data => data.type === 'workbench-source-ready');
      const source = sourceRequest(host);
      host.deliver({ type: 'workbench-response', taskId: source.taskId, response: {
        type: 'source-change-result', schemaVersion: 1, requestId: source.request.requestId,
        sessionId: open.session.sessionId, sessionRevision: 2, sourceRevision: 1,
        operation: 'added', sources: [], revokedEdgeCount: 0, revokedFindingCount: 0,
      } });
      expect(open.client.getSnapshot().session?.sessionRevision).toBe(1);
      host.deliverHeld();
      const added = await pending;
      expect(added).toMatchObject({ type: 'source-change-result', sessionRevision: 2, sourceRevision: 1 });
      if (added.type !== 'source-change-result') throw new Error('Source commit missing');
      const har = added.sources.find(value => value.kind === 'har')!;
      const replacedPromise = open.client.replaceSource(fixture(harText), 'har', har.sourceId);
      await host.waitFor(data => data.type === 'workbench-source-ready'
        && data.operation.sessionRevision === 2);
      host.deliverHeld();
      expect(await replacedPromise).toMatchObject({ type: 'source-change-result', operation: 'replaced',
        sessionRevision: 3, sourceRevision: 2 });
      const baseline = open.client.addComparisonBaseline(fixture(traceText));
      await host.waitFor(data => data.type === 'workbench-source-ready'
        && data.operation.sessionRevision === 3);
      host.deliverHeld();
      expect(await baseline).toMatchObject({ type: 'comparison-baseline-result', operation: 'added',
        sessionRevision: 4, baselineAvailable: true });
      await open.client.close();
    } finally { await host.dispose(); }
  });

  it('retains the real crash path for A and a dispatched B', async () => {
    const host = startHost();
    try {
      const open = await openWorkbench(host);
      await captureA(open);
      const pending = open.client.addSource(fixture(harText, true), 'har');
      const rejected = pending.then(() => { throw new Error('B unexpectedly committed'); }, error => error);
      await host.waitFor(data => data.type === 'read-paused');
      host.thread.postMessage({ control: 'crash' });
      expect((await rejected).message).toContain('closed');
      await open.task.done;
      expect(open.client.getSnapshot().status).toBe('failed');
      expect(host.bridge.terminate).toHaveBeenCalledTimes(1);
      expect(() => open.client.queryViewport(open.session.range)).toThrow();
    } finally { await host.dispose(); }
  });
});
