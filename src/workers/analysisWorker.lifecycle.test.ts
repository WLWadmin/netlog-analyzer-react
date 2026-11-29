import { Worker as NodeWorker } from 'worker_threads';
import path from 'path';
import type { WorkerRequest, WorkerResponse } from './protocols';
import { buildNetlogJsonExport, buildNetlogCsvExport } from '../utils/netlogExport';
import type { AnalysisResult } from '../parsers/netlog/parser';
import ts from 'typescript';
import { readFileSync } from 'fs';
import { wp09Fixtures } from '../testFixtures/wp09Fixtures';
import type * as Client from './workerClient';
import { beginAnalysisWorkerTask, cancelActiveAnalysisWorkerTasks, MAX_ANALYSIS_HEAVY_WAITING } from './analysisWorkerRegistry';
import { RESOURCE_CONTRACT_VERSION } from './protocols';
import { diagnoseHar } from '../harDiagnosis';
import { buildHarDiagnosisSummary } from '../diagnosis/shared/fromHar';
import { generateMaskedReport } from '../diagnosis/shared/maskedExport';
import type { WorkerTaskContext, WorkerResourceRef } from './protocols';
import { NETWORK_BUDGET_POLICY, type NetworkBudgetPolicy } from './networkResourceBudget';

// Load the production handler in a separate thread. Only the Web Worker/File
// host API is adapted; parser, indexer and response serialization stay real.
function startWorker(budgetPolicy?: NetworkBudgetPolicy) {
  const worker = new NodeWorker(`
    const { parentPort, workerData } = require('worker_threads');
    const { File } = require('buffer');
    const fs = require('fs');
    const ts = require(workerData.typescript);
    require.extensions['.ts'] = (module, filename) => {
      const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
      }).outputText;
      module._compile(output, filename);
    };
    global.File = File;
    let pauseSlices = false;
    let resumeSlices;
    let sliceGate = Promise.resolve();
    global.self = {
      postMessage: data => parentPort.postMessage(data),
      addEventListener: (type, listener) => parentPort.on('message', envelope => {
        if (envelope.control === 'pause-slices') {
          pauseSlices = true;
          sliceGate = new Promise(resolve => { resumeSlices = resolve; });
          return;
        }
        if (envelope.control === 'resume-slices') {
          pauseSlices = false;
          resumeSlices();
          return;
        }
        if (envelope.control === 'crash') throw new Error('injected uncaught Worker crash');
        const data = envelope.request;
        if (envelope.text !== undefined) {
          const file = new File([envelope.text], 'synthetic.json');
          const originalStream = file.stream.bind(file);
          file.stream = () => {
            parentPort.postMessage({ type: 'file-read-started', id: data.id });
            return originalStream();
          };
          const originalSlice = file.slice.bind(file);
          file.slice = (...args) => {
            const blob = originalSlice(...args);
            const text = blob.text.bind(blob);
            blob.text = async () => {
              if (pauseSlices) {
                parentPort.postMessage({ type: 'slice-paused', id: 'A' });
                await sliceGate;
              }
              return text();
            };
            return blob;
          };
          if (data.type === 'import-netlog-dataset') data.payload.file = file;
          else if (data.type === 'parse-har' || data.type === 'parse-netlog') data.payload = file;
          else data.payload = { file, singleScanDataset: envelope.singleScanDataset };
          if (envelope.blocked) {
            data.payload.stream = new ReadableStream({
              start(controller) { controller.enqueue(new TextEncoder().encode(envelope.text)); },
              async cancel() {
                if (envelope.cancelFails) throw new Error('injected reader cancellation failure');
                await new Promise(resolve => setTimeout(resolve, 20));
                parentPort.postMessage({ type: 'reader-cancelled', id: data.id });
              }
            });
          } else if (envelope.burst) {
            const bytes = new TextEncoder().encode(envelope.text);
            data.payload.stream = new ReadableStream({
              start(controller) {
                for (let offset = 0; offset < bytes.length; offset += 4096) {
                  controller.enqueue(bytes.slice(offset, offset + 4096));
                }
                controller.close();
              }
            });
          }
        }
        listener({ data });
      })
    };
    if (workerData.budgetPolicy) {
      require(require('path').join(require('path').dirname(workerData.entry), 'networkResourceBudget.ts'))
        .NETWORK_BUDGET_POLICY = workerData.budgetPolicy;
    }
    require(workerData.entry);
    parentPort.postMessage({ type: 'ready' });
  `, {
    eval: true,
    workerData: {
      typescript: require.resolve('typescript'),
      entry: path.join(__dirname, 'analysisWorker.ts'),
      budgetPolicy,
    },
  });
  const messages: Array<WorkerResponse | { type: 'reader-cancelled' | 'slice-paused' | 'file-read-started'; id: string }> = [];
  const waiters = new Set<() => void>();
  worker.on('message', message => {
    messages.push(message);
    waiters.forEach(notify => notify());
  });
  const waitFor = (predicate: (message: typeof messages[number]) => boolean) =>
    new Promise<typeof messages[number]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Worker response missing')), 10000);
      const notify = () => {
        const message = messages.find(predicate);
        if (!message) return;
        clearTimeout(timer);
        waiters.delete(notify);
        resolve(message);
      };
      waiters.add(notify);
      notify();
    });
  return {
    worker, messages, waitFor,
    ready: new Promise<void>(resolve => {
      worker.on('message', message => { if (message.type === 'ready') resolve(); });
    }),
    send: (request: WorkerRequest, fixture?: { text: string; singleScanDataset?: boolean; blocked?: boolean; burst?: boolean; cancelFails?: boolean }) =>
      worker.postMessage({ request, ...fixture }),
  };
}

function realClient(host: ReturnType<typeof startWorker>, fault: 'normal' | 'reader-fails' | 'no-ack' | 'late-ack' | 'resident'
  | 'release-no-ack' | 'release-late-ack' | 'release-fails'
  | 'raw-receipt-loss' | 'raw-commit-unsent' | 'raw-invalid-ack' | 'raw-unconfirmed' | 'raw-accept-loss') {
  const bText = '{"events":[';
  const aText = JSON.stringify({
    constants: { logEventTypes: { REQUEST_ALIVE: 1 }, logSourceType: { URL_REQUEST: 1 } },
    events: [
      { time: '1', type: 1, source: { id: 7, type: 1 }, phase: 1, params: { url: 'https://example.test/a' } },
      { time: '2', type: 1, source: { id: 7, type: 1 }, phase: 2, params: { text: '原始证据' } },
    ],
  });
  let listener: ((event: MessageEvent<WorkerResponse>) => void) | undefined;
  let errorListener: ((event: ErrorEvent) => void) | undefined;
  let heldCancel: WorkerResponse | undefined;
  let heldRelease: WorkerResponse | undefined;
  let heldReplacement: WorkerResponse | undefined;
  let skippedCommit = false;
  let dropReplacementReceipts = fault === 'raw-unconfirmed';
  let heldAcceptance: WorkerResponse | undefined;
  const bridge = {
    terminate: jest.fn(),
    postMessage: jest.fn((request: WorkerRequest) => {
      if (request.type === 'raw-replacement-control' && request.payload.action === 'commit'
        && fault === 'raw-commit-unsent' && !skippedCommit) {
        skippedCommit = true;
        return;
      }
      if (request.type === 'cancel-task' && fault === 'no-ack') return;
      if (request.type === 'release-netlog-dataset' && request.resource?.owner.fileId === 'B') {
        if (fault === 'release-no-ack') return;
        if (fault === 'release-fails' && request.releaseRequest) request = {
          ...request, releaseRequest: { ...request.releaseRequest,
            requestedBy: { ...request.releaseRequest.requestedBy, fileId: 'wrong-owner' } },
        };
      }
      const fileId = request.context?.task.fileId;
      const blocked = fileId === 'B' && fault !== 'resident' && !fault.startsWith('release-');
      host.send(request, request.type === 'parse-large-netlog-file' || request.type === 'import-netlog-dataset' ? {
        text: blocked ? bText : aText, singleScanDataset: true,
        blocked, cancelFails: fault === 'reader-fails',
      } : undefined);
    }),
    addEventListener: (type: string, callback: (event: MessageEvent<WorkerResponse>) => void) => {
      if (type === 'message') listener = callback;
      if (type === 'error') errorListener = callback as unknown as (event: ErrorEvent) => void;
    },
  };
  host.worker.on('message', (response: WorkerResponse) => {
    if (response.type === 'raw-replacement-receipt' && dropReplacementReceipts) return;
    const request = bridge.postMessage.mock.calls.find(([value]) => value.id === response.id)?.[0];
    if (response.type === 'raw-replacement-receipt' && request?.type === 'raw-replacement-control'
      && request.payload.action === 'accept' && fault === 'raw-accept-loss' && !heldAcceptance) {
      heldAcceptance = response;
      return;
    }
    if (response.type === 'raw-replacement-receipt'
      && request?.type === 'raw-replacement-control' && request.payload.action === 'commit'
      && !heldReplacement && (fault === 'raw-receipt-loss' || fault === 'raw-invalid-ack')) {
      heldReplacement = response;
      if (fault === 'raw-invalid-ack') listener?.(new MessageEvent('message', { data: {
        ...response, receipt: { ...response.receipt, candidateId: 'wrong-candidate' },
      } }));
      return;
    }
    if (response.type === 'cancelled' && fault === 'late-ack') { heldCancel = response; return; }
    if (response.type === 'success' && response.releaseAck?.resource.owner.fileId === 'B'
      && fault === 'release-late-ack') { heldRelease = response; return; }
    if (['success', 'error', 'progress', 'cancelled', 'lease-returned', 'task-settled', 'raw-replacement-receipt'].includes(response.type)) {
      listener?.(new MessageEvent('message', { data: response }));
    }
  });
  host.worker.on('exit', () => errorListener?.(new ErrorEvent('error', { message: 'test Worker disposed' })));
  host.worker.on('error', error => errorListener?.(new ErrorEvent('error', { message: error.message })));
  const source = readFileSync(path.join(__dirname, 'workerClient.ts'), 'utf8')
    .replace(/import\.meta\.url/g, "'file:///synthetic/workerClient.ts'");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports: Partial<typeof Client> = {};
  // eslint-disable-next-line no-new-func
  new Function('require', 'exports', 'Worker', compiled)(require, exports, function () { return bridge; });
  return { client: exports as typeof Client, bridge,
    replayPreparedResponse: (response: WorkerResponse) => {
      listener?.(new MessageEvent('message', { data: response }));
    },
    restoreReplacementReceipts: () => { dropReplacementReceipts = false; },
    deliverLateReplacement: () => {
      if (!heldReplacement) throw new Error('Real replacement receipt was not produced');
      listener?.(new MessageEvent('message', { data: heldReplacement }));
    },
    deliverLateRelease: () => {
      if (!heldRelease) throw new Error('Real ReleaseAck was not produced');
      listener?.(new MessageEvent('message', { data: heldRelease }));
    },
    deliverLateAck: () => {
      if (!heldCancel) throw new Error('Real CancelAck was not produced');
      listener?.(new MessageEvent('message', { data: heldCancel }));
    } };
}

it.each(['normal', 'reader-fails', 'no-ack', 'late-ack'] as const)(
  'AC-31 real client/Worker: A active lease, original cursor, raw and exports survive B %s', async fault => {
    const host = startWorker();
    try {
      await host.ready;
      const { client, bridge, deliverLateAck } = realClient(host, fault);
      const a = await client.parseLargeNetlogFileInWorker(new File([], 'a.json'), {
        fileId: 'A', singleScanDataset: true,
      });
      if (!a.datasetMeta) throw new Error('Real A Dataset missing');
      const analysisId = a.datasetMeta.analysisId;
      const cursor = { analysisId, page: 2, pageSize: 1 };
      const before = await client.queryNetlogEventsInWorker({ analysisId, pageSize: 100 });
      const cursorBefore = await client.queryNetlogEventsInWorker(cursor);
      const rawBefore = await client.getNetlogEventDetailInWorker({ analysisId, eventId: 1 });
      const time = new Date('2026-01-01T00:00:00Z');
      const json = buildNetlogJsonExport(a.result, time);
      const csv = buildNetlogCsvExport(a.result);
      host.worker.postMessage({ control: 'pause-slices' });
      const activeA = client.getNetlogEventDetailInWorker({ analysisId, eventId: 1 });
      await host.waitFor(message => message.type === 'slice-paused');
      const aReadRequest = bridge.postMessage.mock.calls[bridge.postMessage.mock.calls.length - 1][0];
      expect(aReadRequest.borrowedInputs).toMatchObject([{
        state: 'active', resource: { analysisId, owner: { fileId: 'A', revision: 1 } },
      }]);
      const leaseId = aReadRequest.borrowedInputs?.[0].leaseId;
      if (!leaseId) throw new Error('A lease missing');
      expect(client.getWorkerLeaseState(leaseId)).toBe('active');
      beginAnalysisWorkerTask('B');
      const b = client.parseLargeNetlogFileInWorker(new File([], 'b.json'), {
        fileId: 'B', intakeTaskId: 'B', singleScanDataset: true, timeout: fault === 'no-ack' ? 10 : 60000,
      });
      const rejection = (async () => {
        await expect(b).rejects.toThrow(fault === 'no-ack' ? 'Worker timeout' : '已请求取消');
      })();
      const bId = bridge.postMessage.mock.calls[bridge.postMessage.mock.calls.length - 1][0].id;
      await host.waitFor(message => message.id === bId && message.type === 'progress');
      if (fault !== 'no-ack') {
        cancelActiveAnalysisWorkerTasks('B');
        cancelActiveAnalysisWorkerTasks('B');
      }
      await rejection;
      const cancel = bridge.postMessage.mock.calls.find(([request]) => request.type === 'cancel-task')?.[0];
      if (!cancel) throw new Error('Cancel request missing');
      const ack = fault === 'no-ack' ? undefined : await host.waitFor(message => message.id === cancel.id);
      expect(ack?.type).toBe(fault === 'no-ack' ? undefined : fault === 'reader-fails' ? 'error' : 'cancelled');
      expect(ack?.type === 'cancelled' ? ack.ack : undefined).toEqual(
        fault === 'normal' || fault === 'late-ack' ? expect.objectContaining({
          contractVersion: RESOURCE_CONTRACT_VERSION,
          target: expect.objectContaining({ fileId: 'B', revision: 1, taskId: bId }),
          workStopped: true, readerState: 'closed',
        }) : undefined,
      );
      const stateBeforeLateAck = client.getWorkerCancellationState(bId);
      expect(stateBeforeLateAck).toBe(fault === 'late-ack' ? 'cancelling'
        : fault === 'normal' ? 'cancelled' : 'cancel-unfinished');
      if (fault === 'late-ack') deliverLateAck();
      expect(client.getWorkerCancellationState(bId)).toBe(
        fault === 'normal' || fault === 'late-ack' ? 'cancelled' : 'cancel-unfinished',
      );
      // Release A during its paused read observes the real outstanding lease.
      // This deliberately rejects the forged owner B instead, preserving A.
      const aResource = aReadRequest.resource;
      if (!aResource || !aReadRequest.context) throw new Error('A owner missing');
      const releaseContext: WorkerTaskContext = { ...aReadRequest.context,
        task: { ...aReadRequest.context.task, taskId: 'wrong-owner-release' } };
      const wrongResource: WorkerResourceRef = { ...aResource, owner: { ...aResource.owner, fileId: 'B' } };
      host.send({ type: 'release-netlog-dataset', id: 'wrong-owner-release', payload: { analysisId },
        context: releaseContext, releaseRequest: {
          contractVersion: RESOURCE_CONTRACT_VERSION, releaseId: 'wrong-owner-release',
          resource: wrongResource, requestedBy: wrongResource.owner, reason: 'remove',
        } });
      expect(await host.waitFor(message => message.id === 'wrong-owner-release')).toMatchObject({
        type: 'error', releaseAck: { status: 'rejected', reason: 'owner-mismatch' },
      });
      client.terminateWorker();
      expect(bridge.terminate).not.toHaveBeenCalled();
      expect(client.getWorkerResourceState(analysisId)).toBe('available');
      host.worker.postMessage({ control: 'resume-slices' });
      expect(await activeA).toEqual(rawBefore);
      await host.waitFor(message => message.id === aReadRequest.id && message.type === 'lease-returned');
      expect(client.getWorkerLeaseState(leaseId)).toBe('returned');
      expect(await client.queryNetlogEventsInWorker({ analysisId, pageSize: 100 })).toEqual(before);
      expect(await client.queryNetlogEventsInWorker(cursor)).toEqual(cursorBefore);
      client.assertWorkerResultCurrent(a.result);
      expect(buildNetlogJsonExport(a.result, time)).toEqual(json);
      expect(buildNetlogCsvExport(a.result)).toEqual(csv);
      expect(before).toMatchObject({ total: 2, rows: [{ eventId: 0 }, { eventId: 1 }] });
      expect(host.messages.some(message => message.id === bId && message.type === 'success')).toBe(false);
      const released = await client.releaseNetlogDatasetInWorker({ analysisId });
      expect(released).toMatchObject({ released: true, storeEntryPresent: false });
      const releaseId = bridge.postMessage.mock.calls.filter(([request]) =>
        request.type === 'release-netlog-dataset').slice(-1)[0][0].id;
      expect(client.getWorkerReleaseAck(releaseId)).toMatchObject({
        status: 'released', activeLeaseCount: 0, storeEntryPresent: false,
      });
      await expect(client.queryNetlogEventsInWorker(cursor)).rejects.toThrow('资源已');
      expect(() => client.assertWorkerResultCurrent(a.result)).toThrow('分析资源已失效');
    } finally {
      await host.worker.terminate();
    }
  }, 20000,
);

it('WP03 cancels only a borrowed raw query, retaining its lease until the active Blob read settles', async () => {
  const host = startWorker();
  try {
    await host.ready;
    const { client, bridge } = realClient(host, 'normal');
    const parsed = await client.parseLargeNetlogFileInWorker(new File([], 'same.json'), {
      fileId: 'WP03-A', singleScanDataset: true,
    });
    if (!parsed.datasetMeta) throw new Error('Dataset missing');
    const analysisId = parsed.datasetMeta.analysisId;
    const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"other-source"}}');
    if (!har.rawDataId) throw new Error('HAR missing');
    await expect(client.queryNetlogEventsInWorker({ analysisId }, { revision: 0 })).rejects.toThrow('owner-mismatch');
    const zero = await client.queryNetlogEventsInWorker({ analysisId, searchText: 'absent', rawSearchScanLimit: 1 });
    expect(zero).toMatchObject({ state: 'partial', total: 0, scanned: 1, hasMoreMatchesUnknown: true });
    host.worker.postMessage({ control: 'pause-slices' });
    const controller = new AbortController();
    const query = client.queryNetlogEventsInWorker({ analysisId, searchText: 'evidence' }, { signal: controller.signal });
    const rejected = query.then(() => undefined, (error: unknown) => error);
    await host.waitFor(message => message.type === 'slice-paused');
    const request = bridge.postMessage.mock.calls[bridge.postMessage.mock.calls.length - 1][0];
    const leaseId = request.borrowedInputs?.[0].leaseId;
    if (!leaseId) throw new Error('Lease missing');
    controller.abort();
    const rejection = await rejected;
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection).toHaveProperty('message', expect.stringContaining('查询已取消'));
    expect(client.getWorkerLeaseState(leaseId)).toBe('active');
    expect(bridge.postMessage.mock.calls.some(([r]) => r.type === 'release-netlog-dataset')).toBe(false);
    expect(await client.getRawValueInWorker(har.rawDataId, 'log.comment')).toMatchObject({ text: 'other-source' });
    host.worker.postMessage({ control: 'resume-slices' });
    const cancellation = bridge.postMessage.mock.calls.find(([r]) => r.type === 'cancel-task')?.[0];
    if (!cancellation) throw new Error('Cancellation missing');
    await host.waitFor(message => message.type === 'cancelled' && message.id === cancellation.id);
    expect(client.getWorkerLeaseState(leaseId)).toBe('returned');
    expect(host.messages.some(message => message.type === 'success' && message.id === request.id)).toBe(false);
    const exact = await client.queryNetlogEventsInWorker({ analysisId, eventId: 1, sourceId: 999, page: 9 });
    expect(exact).toMatchObject({ page: 1, total: 1, rows: [{ eventId: 1, sourceId: 7 }] });
    expect(await client.getNetlogEventDetailInWorker({ analysisId, eventId: 1 })).toMatchObject({ params: { text: '原始证据' } });
    client.assertWorkerResultCurrent(parsed.result);
  } finally { await host.worker.terminate(); }
}, 20000);

it.each(['release-no-ack', 'release-late-ack', 'release-fails'] as const)(
  'AC-31 real B %s preserves A active lease, original cursor, full rows/raw/export', async fault => {
    const host = startWorker({ ...NETWORK_BUDGET_POLICY, capacityBytes: 7000000, maxRawItems: 8 });
    try {
      await host.ready;
      const { client, bridge, deliverLateRelease } = realClient(host, fault);
      const a = await client.parseLargeNetlogFileInWorker(new File([], 'a.json'), { fileId: 'A', singleScanDataset: true });
      const b = await client.parseLargeNetlogFileInWorker(new File([], 'b.json'), { fileId: 'B', singleScanDataset: true });
      if (!a.datasetMeta || !b.datasetMeta) throw new Error('Real datasets missing');
      const aId = a.datasetMeta.analysisId;
      const bId = b.datasetMeta.analysisId;
      const cursor = { analysisId: aId, page: 2, pageSize: 1 };
      const before = await client.queryNetlogEventsInWorker({ analysisId: aId, pageSize: 100 });
      const pageBefore = await client.queryNetlogEventsInWorker(cursor);
      const rawBefore = await client.getNetlogEventDetailInWorker({ analysisId: aId, eventId: 1 });
      const beforeBudget = client.getNetworkBudgetSnapshot()?.workerBytes;
      const time = new Date('2026-01-01T00:00:00Z');
      const jsonBefore = buildNetlogJsonExport(a.result, time);
      const csvBefore = buildNetlogCsvExport(a.result);
      host.worker.postMessage({ control: 'pause-slices' });
      const aRead = client.getNetlogEventDetailInWorker({ analysisId: aId, eventId: 1 });
      await host.waitFor(message => message.type === 'slice-paused');
      const readRequest = bridge.postMessage.mock.calls[bridge.postMessage.mock.calls.length - 1][0];
      const leaseId = readRequest.borrowedInputs?.[0].leaseId;
      if (!leaseId) throw new Error('A active lease missing');
      const release = client.releaseNetlogDatasetInWorker({ analysisId: bId }, {
        timeout: fault === 'release-fails' ? 60000 : 10, releaseId: 'release-B-fault',
      });
      await expect(release).rejects.toThrow(fault === 'release-fails' ? '释放未完成' : 'Worker timeout');
      expect(client.getWorkerResourceState(bId)).toBe('release-unfinished');
      expect(client.getWorkerLeaseState(leaseId)).toBe('active');
      expect(client.getWorkerResourceState(aId)).toBe('available');
      client.terminateWorker();
      expect(bridge.terminate).not.toHaveBeenCalled();
      if (fault === 'release-late-ack') {
        await host.waitFor(message => message.id === 'release-B-fault' && message.type === 'success');
        deliverLateRelease();
      }
      expect(client.getWorkerResourceState(bId)).toBe(fault === 'release-late-ack' ? 'released' : 'release-unfinished');
      host.worker.postMessage({ control: 'resume-slices' });
      expect(await aRead).toEqual(rawBefore);
      expect(await client.queryNetlogEventsInWorker(cursor)).toEqual(pageBefore);
      expect(await client.queryNetlogEventsInWorker({ analysisId: aId, pageSize: 100 })).toEqual(before);
      const remainingBytes = client.getNetworkBudgetSnapshot()?.workerBytes;
      const expectedBudget = fault === 'release-late-ack'
        ? remainingBytes !== undefined && remainingBytes < (beforeBudget ?? 0)
        : remainingBytes === beforeBudget;
      expect(expectedBudget).toBe(true);
      client.assertWorkerResultCurrent(a.result);
      expect(buildNetlogJsonExport(a.result, time)).toEqual(jsonBefore);
      expect(buildNetlogCsvExport(a.result)).toEqual(csvBefore);
      expect(bridge.postMessage.mock.calls.some(([request]) => request.type === 'cancel-task')).toBe(false);
      await client.releaseNetlogDatasetInWorker({ analysisId: aId });
    } finally {
      await host.worker.terminate();
    }
  }, 20000,
);

it('AC-31 real ReleaseAck: B deferred lease return/retry and duplicate release preserve A active lease', async () => {
  const host = startWorker({ ...NETWORK_BUDGET_POLICY, capacityBytes: 7000000, maxRawItems: 8 });
  try {
    await host.ready;
    const { client, bridge } = realClient(host, 'resident');
    const a = await client.parseLargeNetlogFileInWorker(new File([], 'a.json'), { fileId: 'A', singleScanDataset: true });
    const b = await client.parseLargeNetlogFileInWorker(new File([], 'b.json'), { fileId: 'B', singleScanDataset: true });
    if (!a.datasetMeta || !b.datasetMeta) throw new Error('Datasets missing');
    const aId = a.datasetMeta.analysisId;
    const bId = b.datasetMeta.analysisId;
    expect(aId).not.toBe(bId);
    const originalCursor = { analysisId: aId, page: 2, pageSize: 1 };
    const before = await client.queryNetlogEventsInWorker(originalCursor);
    const beforeBudget = client.getNetworkBudgetSnapshot()?.workerBytes;
    host.worker.postMessage({ control: 'pause-slices' });
    const aRead = client.getNetlogEventDetailInWorker({ analysisId: aId, eventId: 1 });
    const bRead = client.getNetlogEventDetailInWorker({ analysisId: bId, eventId: 1 });
    const bReadRejected = (async () => { await expect(bRead).rejects.toThrow('晚查询结果已丢弃'); })();
    await host.waitFor(message => message.type === 'slice-paused');
    const deferred = await client.releaseNetlogDatasetInWorker({ analysisId: bId }, { releaseId: 'release-B' });
    expect(deferred).toMatchObject({ released: false, status: 'deferred', activeLeaseCount: 1, storeEntryPresent: true });
    expect(client.getWorkerReleaseAck('release-B')).toMatchObject({ status: 'deferred', activeLeaseCount: 1 });
    expect(client.getNetworkBudgetSnapshot()?.workerBytes).toBe(beforeBudget);
    expect(client.getNetworkBudgetSnapshot()?.pendingReleaseBytes).toBeGreaterThan(2490404);
    expect(client.getWorkerResourceState(bId)).toBe('release-unfinished');
    expect(client.getWorkerResourceState(aId)).toBe('available');
    client.terminateWorker();
    expect(bridge.terminate).not.toHaveBeenCalled();
    await expect(client.queryNetlogEventsInWorker({ analysisId: bId })).rejects.toThrow('资源已');
    host.worker.postMessage({ control: 'resume-slices' });
    const aDetail = await aRead;
    await bReadRejected;
    expect(client.getNetworkBudgetSnapshot()?.workerBytes).toBe(beforeBudget);
    expect(aDetail).toMatchObject({ source: { id: 7 } });
    const repeated = await client.releaseNetlogDatasetInWorker({ analysisId: bId }, { releaseId: 'release-B' });
    expect(repeated).toMatchObject({ released: false, status: 'already-released', activeLeaseCount: 0, storeEntryPresent: false });
    expect(client.getWorkerReleaseAck('release-B')).toMatchObject({ status: 'already-released', storeEntryPresent: false });
    expect(await client.queryNetlogEventsInWorker(originalCursor)).toEqual(before);
    expect(client.getNetworkBudgetSnapshot()?.workerBytes).toBeLessThan(beforeBudget ?? 0);
    client.assertWorkerResultCurrent(a.result);
    expect(() => client.assertWorkerResultCurrent(b.result)).toThrow('分析资源已失效');
    await client.releaseNetlogDatasetInWorker({ analysisId: aId });
  } finally {
    await host.worker.terminate();
  }
}, 20000);

function context(fileId: string, taskId: string, revision = 1): WorkerTaskContext {
  return { contractVersion: RESOURCE_CONTRACT_VERSION, generation: revision - 1,
    task: { fileId, revision, taskId, workerId: 'test-worker', workerEpoch: 1 } };
}

const testBudgetPolicy = (capacityBytes: number): NetworkBudgetPolicy => ({
  ...NETWORK_BUDGET_POLICY, capacityBytes, maxRawItems: 8,
});

it('budget two NetLogs charge raw/report/Dataset and reject rebuild before reading while preserving both origins', async () => {
  const host = startWorker(testBudgetPolicy(7000000));
  try {
    await host.ready;
    const raws: WorkerResourceRef[] = [];
    const datasets: WorkerResourceRef[] = [];
    for (const [side, name] of [['normal', 'normal.json'], ['abnormal', 'abnormal.json']] as const) {
      const text = wp09Fixtures[name];
      const id = `raw-${side}`;
      host.send({ type: 'parse-netlog', id, context: context(side, id), payload: new File([], name) }, { text });
      const raw = await host.waitFor(message => message.id === id && message.type === 'success');
      if (raw.type !== 'success' || !raw.producedResources) throw new Error('Raw missing');
      raws.push(raw.producedResources.resources[0]);
      const indexId = `index-${side}`;
      host.send({ type: 'import-netlog-dataset', id: indexId, context: context(side, indexId),
        payload: { file: new File([], name) } }, { text });
      const dataset = await host.waitFor(message => message.id === indexId && message.type === 'success');
      if (dataset.type !== 'success' || !dataset.producedResources) throw new Error('Dataset missing');
      datasets.push(dataset.producedResources.resources[0]);
      expect(dataset.budget?.workerBytes).toBeGreaterThan(2490404 * datasets.length);
      expect(dataset.budget?.reportBytes).toBeGreaterThan(0);
      await host.waitFor(message => message.id === indexId && message.type === 'task-settled');
    }
    host.send({ type: 'import-netlog-dataset', id: 'rebuild', context: context('normal', 'rebuild'),
      payload: { file: new File([], 'normal.json') } }, { text: wp09Fixtures['normal.json'] });
    expect(await host.waitFor(message => message.id === 'rebuild' && message.type === 'error')).toMatchObject({
      error: expect.stringContaining('resource-stop'),
    });
    expect(host.messages.some(message => message.id === 'rebuild' && message.type === 'file-read-started')).toBe(false);
    for (const [i, raw] of raws.entries()) {
      host.send({ type: 'get-raw-value', id: `read-raw-${i}`, context: context(raw.owner.fileId, `read-raw-${i}`),
        resource: raw, payload: { rawDataId: raw.resourceId, path: 'events[1].source.id' } });
      expect(await host.waitFor(message => message.id === `read-raw-${i}` && message.type === 'success')).toMatchObject({
        payload: { text: '7' },
      });
      const dataset = datasets[i];
      host.send({ type: 'query-netlog-events', id: `read-index-${i}`, context: context(dataset.owner.fileId, `read-index-${i}`),
        resource: dataset, borrowedInputs: [{ contractVersion: RESOURCE_CONTRACT_VERSION, leaseId: `lease-${i}`,
          resource: dataset, borrower: context(dataset.owner.fileId, `read-index-${i}`).task, state: 'active' }],
        payload: { analysisId: dataset.resourceId, page: 1, pageSize: 10 } });
      const queried = await host.waitFor(message => message.id === `read-index-${i}` && message.type === 'success');
      if (queried.type !== 'success') throw new Error('Query missing');
      expect(queried.payload).toMatchObject({ total: 3 });
    }
  } finally { await host.worker.terminate(); }
}, 25000);

it.each(['har', 'netlog'] as const)(
  'budget %s replacement includes old/new reports, rejects excess before reading and retains prepared until confirmed cancellation', async kind => {
    const host = startWorker(testBudgetPolicy(1000000));
    try {
      await host.ready;
      const { client } = realClient(host, 'normal');
      const har = await client.parseHarInWorker(wp09Fixtures['normal.har']);
      const netlog = await client.parseNetlogInWorker(wp09Fixtures['normal.json']);
      const old = kind === 'har' ? har : netlog;
      if (!old.rawDataId || !har.rawDataId || !netlog.rawDataId) throw new Error('Raw missing');
      const options = { replacement: { kind, rawDataId: old.rawDataId } };
      const huge = kind === 'har' ? { log: { entries: [], comment: 'x'.repeat(4000) } }
        : { events: [], comment: 'x'.repeat(4000) };
      await expect(kind === 'har' ? client.parseHarInWorker(JSON.stringify(huge), undefined, options)
        : client.parseNetlogInWorker(JSON.stringify(huge), options)).rejects.toThrow('resource-stop');
      const rawBefore = await client.getRawValueInWorker(old.rawDataId, kind === 'har' ? 'log.comment' : 'systemInfo.marker');
      const before = client.getNetworkBudgetSnapshot();
      beginAnalysisWorkerTask('budget-cancel');
      const cancelled = kind === 'har' ? await client.parseHarInWorker(wp09Fixtures['abnormal.har'], undefined,
        { ...options, intakeTaskId: 'budget-cancel' })
        : await client.parseNetlogInWorker(wp09Fixtures['abnormal.json'], { ...options, intakeTaskId: 'budget-cancel' });
      expect(client.getNetworkBudgetSnapshot()?.reservedBytes).toBeGreaterThan(0);
      cancelActiveAnalysisWorkerTasks('budget-cancel');
      await host.waitFor(message => message.type === 'cancelled');
      client.releaseWorkerReportBudget(cancelled.result);
      expect(await client.getRawValueInWorker(old.rawDataId, kind === 'har' ? 'log.comment' : 'systemInfo.marker')).toEqual(rawBefore);
      const next = kind === 'har' ? await client.parseHarInWorker(wp09Fixtures['abnormal.har'], undefined, options)
        : await client.parseNetlogInWorker(wp09Fixtures['abnormal.json'], options);
      expect(await client.commitRawReplacementInWorker(next.result, { timeout: 100 })).toBe('committed');
      expect(client.getNetworkBudgetSnapshot()?.reportBytes).toBeGreaterThan(before?.reportBytes ?? 0);
      client.releaseWorkerReportBudget(old.result);
      await client.acceptRawReplacementInWorker(next.result);
      expect(await client.getRawValueInWorker(next.rawDataId!, kind === 'har' ? 'log.comment' : 'systemInfo.marker')).toBeDefined();
      const other = kind === 'har' ? netlog : har;
      expect(await client.getRawValueInWorker(other.rawDataId!, kind === 'har' ? 'systemInfo.marker' : 'log.comment')).toBeDefined();
      expect(cancelled.result).toBeDefined();
    } finally { await host.worker.terminate(); }
  }, 25000,
);

it('marks the actual crashed Worker epoch resources lost and prevents old object/cursor exports', async () => {
  const host = startWorker();
  try {
    await host.ready;
    const { client, bridge } = realClient(host, 'resident');
    const a = await client.parseLargeNetlogFileInWorker(new File([], 'a.json'), { fileId: 'A', singleScanDataset: true });
    const b = await client.parseLargeNetlogFileInWorker(new File([], 'b.json'), { fileId: 'B', singleScanDataset: true });
    if (!a.datasetMeta || !b.datasetMeta) throw new Error('Datasets missing');
    const exited = new Promise<void>(resolve => host.worker.once('exit', () => resolve()));
    host.worker.postMessage({ control: 'pause-slices' });
    const active = client.getNetlogEventDetailInWorker({ analysisId: a.datasetMeta.analysisId, eventId: 1 });
    const rejected = (async () => { await expect(active).rejects.toThrow('Worker error'); })();
    await host.waitFor(message => message.type === 'slice-paused');
    const leaseId = bridge.postMessage.mock.calls[bridge.postMessage.mock.calls.length - 1][0].borrowedInputs?.[0].leaseId;
    if (!leaseId) throw new Error('Crash lease missing');
    host.worker.postMessage({ control: 'crash' });
    await exited;
    await rejected;
    expect(client.getWorkerResourceState(a.datasetMeta.analysisId)).toBe('lost');
    expect(client.getWorkerResourceState(b.datasetMeta.analysisId)).toBe('lost');
    expect(client.getWorkerLeaseState(leaseId)).toBe('lost');
    expect(() => client.assertWorkerResultCurrent(a.result)).toThrow('分析资源已失效');
    await expect(client.queryNetlogEventsInWorker({ analysisId: a.datasetMeta.analysisId, page: 2 })).rejects.toThrow('资源已');
    expect(bridge.postMessage.mock.calls.some(([request]) => request.type === 'release-netlog-dataset')).toBe(false);
    expect(host.messages.some(message => message.type === 'cancelled')).toBe(false);
  } finally {
    await host.worker.terminate();
  }
}, 20000);

it('bounds the real Worker queue without blocking resident A evidence queries', async () => {
  const host = startWorker();
  try {
    await host.ready;
    host.send({ type: 'parse-har', id: 'resident-A', context: context('A', 'resident-A'),
      payload: '{"log":{"entries":[]}}' });
    const resident = await host.waitFor(message => message.id === 'resident-A' && message.type === 'success');
    if (resident.type !== 'success' || !resident.rawDataId || !resident.producedResources) throw new Error('Resident A missing');
    host.send({ type: 'parse-large-netlog-file', id: 'blocked-B', context: context('B', 'blocked-B'),
      payload: new File([], 'synthetic.json') }, { text: '{"events":[', blocked: true });
    await host.waitFor(message => message.id === 'blocked-B' && message.type === 'progress');
    for (let index = 0; index < MAX_ANALYSIS_HEAVY_WAITING; index++) host.send({
      type: 'parse-har', id: `queued-${index}`, context: context(`C-${index}`, `queued-${index}`),
      payload: '{"log":{"entries":[]}}',
    });
    host.send({ type: 'parse-har', id: 'overflow', context: context('overflow', 'overflow'),
      payload: '{"log":{"entries":[]}}' });
    expect(await host.waitFor(message => message.id === 'overflow' && message.type === 'error')).toMatchObject({
      type: 'error', error: expect.stringContaining('resource-stop'), producedResources: { resources: [] },
    });
    expect(await host.waitFor(message => message.id === 'overflow' && message.type === 'task-settled')).toMatchObject({
      type: 'task-settled', readerState: 'not-applicable',
    });
    host.send({ type: 'get-raw-value', id: 'resident-query', context: context('A', 'resident-query'),
      resource: resident.producedResources.resources[0], payload: { rawDataId: resident.rawDataId, path: 'log.entries' } });
    expect(await host.waitFor(message => message.id === 'resident-query' && message.type === 'success')).toMatchObject({
      payload: { text: '[]', truncated: false },
    });
    expect(host.messages.filter(message => message.type === 'progress'
      && message.phase === '正在排队，等待当前重解析结束')).toHaveLength(MAX_ANALYSIS_HEAVY_WAITING);
  } finally { await host.worker.terminate(); }
}, 20000);

it.each(['har', 'netlog'] as const)(
  'G-APP-004 cancels a prepared %s replacement at full capacity without invalidating either resident', async kind => {
    const host = startWorker();
    try {
      await host.ready;
      const { client, bridge } = realClient(host, 'normal');
      const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"原 HAR"}}');
      const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}');
      const original = kind === 'har' ? har : netlog;
      if (!original.rawDataId || !har.rawDataId || !netlog.rawDataId) throw new Error('Resident raw missing');
      beginAnalysisWorkerTask('replace-before-commit');
      const options = { intakeTaskId: 'replace-before-commit', replacement: { kind, rawDataId: original.rawDataId } };
      const prepared = kind === 'har'
        ? await client.parseHarInWorker('{"log":{"entries":[],"comment":"new"}}', undefined, options)
        : await client.parseNetlogInWorker('{"events":[],"comment":"new"}', options);
      expect(client.getWorkerResourceState(original.rawDataId)).toBe('available');
      expect(client.getWorkerResourceState(prepared.rawDataId ?? '')).toBeUndefined();
      cancelActiveAnalysisWorkerTasks('replace-before-commit');
      const cancel = bridge.postMessage.mock.calls.find(([r]) => r.type === 'cancel-task')?.[0];
      if (!cancel) throw new Error('Scoped cancellation missing');
      await host.waitFor(message => message.id === cancel.id && message.type === 'cancelled');
      expect(client.getWorkerResourceState(prepared.rawDataId ?? '')).toBeUndefined();
      expect(await client.getRawValueInWorker(har.rawDataId, 'log.comment')).toEqual({ text: '原 HAR', truncated: false });
      expect(await client.getRawValueInWorker(netlog.rawDataId, 'comment')).toEqual({ text: '原 NetLog', truncated: false });
      client.assertWorkerResultCurrent(har.result);
      client.assertWorkerResultCurrent(netlog.result);
      expect(await client.commitRawReplacementInWorker(prepared.result)).toBe('rejected');
      expect(bridge.postMessage.mock.calls.some(([r]) => r.type === 'raw-replacement-control'
        && r.payload.action === 'commit')).toBe(false);
      expect(bridge.terminate).not.toHaveBeenCalled();
    } finally { await host.worker.terminate(); }
  }, 20000,
);

it.each([
  ['har', 'normal'], ['netlog', 'normal'],
  ['har', 'raw-receipt-loss'], ['netlog', 'raw-receipt-loss'],
  ['har', 'raw-commit-unsent'], ['netlog', 'raw-invalid-ack'],
] as const)(
  'G-APP-004 replaces %s at two occupied raw slots and reconciles the original transaction (%s)', async (kind, fault) => {
    const host = startWorker();
    try {
      await host.ready;
      const { client, bridge, deliverLateReplacement } = realClient(host, fault);
      const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"原 HAR"}}');
      const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}');
      const original = kind === 'har' ? har : netlog;
      const other = kind === 'har' ? netlog : har;
      if (!original.rawDataId || !other.rawDataId) throw new Error('Resident raw missing');
      const otherPath = kind === 'har' ? 'comment' : 'log.comment';
      const otherBefore = await client.getRawValueInWorker(other.rawDataId, otherPath);
      const options = { replacement: { kind, rawDataId: original.rawDataId } };
      const next = kind === 'har'
        ? await client.parseHarInWorker('{"log":{"entries":[],"comment":"新证据"}}', undefined, options)
        : await client.parseNetlogInWorker('{"events":[],"comment":"新证据"}', options);
      expect(next.rawDataId).not.toBe(original.rawDataId);
      expect(client.getWorkerResourceState(original.rawDataId)).toBe('available');
      expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30 })).toBe('committed');
      expect(client.getWorkerResourceState(original.rawDataId)).toBe('expired');
      await expect(client.getRawValueInWorker(original.rawDataId, kind === 'har' ? 'log.comment' : 'comment')).rejects.toThrow();
      expect(await client.getRawValueInWorker(next.rawDataId ?? '', kind === 'har' ? 'log.comment' : 'comment'))
        .toEqual({ text: '新证据', truncated: false });
      expect(await client.getRawValueInWorker(other.rawDataId, otherPath)).toEqual(otherBefore);
      client.assertWorkerResultCurrent(next.result);
      client.assertWorkerResultCurrent(other.result);
      expect(() => client.assertWorkerResultCurrent(original.result)).toThrow();
      await client.acceptRawReplacementInWorker(next.result);
      if (fault === 'raw-receipt-loss' || fault === 'raw-invalid-ack') deliverLateReplacement();
      expect(await client.getRawValueInWorker(next.rawDataId ?? '', kind === 'har' ? 'log.comment' : 'comment'))
        .toEqual({ text: '新证据', truncated: false });
      const commits = bridge.postMessage.mock.calls.filter(([r]) => r.type === 'raw-replacement-control'
        && r.payload.action === 'commit').map(([r]) => r);
      expect(commits).toHaveLength(fault === 'raw-commit-unsent' ? 2 : 1);
      expect(new Set(commits.map(r => r.type === 'raw-replacement-control'
        ? r.payload.transaction.task.taskId : '')).size).toBe(1);
      expect(bridge.terminate).not.toHaveBeenCalled();
    } finally { await host.worker.terminate(); }
  }, 20000,
);

it.each(['har', 'netlog'] as const)(
  'G-APP-004 %s parse failure leaves both full-capacity raw sources and exports current', async kind => {
    const host = startWorker();
    try {
      await host.ready;
      const { client } = realClient(host, 'normal');
      const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"原 HAR"}}');
      const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}');
      const original = kind === 'har' ? har : netlog;
      if (!original.rawDataId || !har.rawDataId || !netlog.rawDataId) throw new Error('Raw missing');
      const options = { replacement: { kind, rawDataId: original.rawDataId } };
      const failed = kind === 'har' ? client.parseHarInWorker('{"log":', undefined, options)
        : client.parseNetlogInWorker('{"events":', options);
      await expect(failed).rejects.toThrow();
      expect(await client.getRawValueInWorker(har.rawDataId, 'log.comment')).toMatchObject({ text: '原 HAR' });
      expect(await client.getRawValueInWorker(netlog.rawDataId, 'comment')).toMatchObject({ text: '原 NetLog' });
      client.assertWorkerResultCurrent(har.result);
      client.assertWorkerResultCurrent(netlog.result);
      const next = kind === 'har' ? await client.parseHarInWorker('{"log":{"entries":[]}}', undefined, options)
        : await client.parseNetlogInWorker('{"events":[]}', options);
      expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30 })).toBe('committed');
      await client.acceptRawReplacementInWorker(next.result);
    } finally { await host.worker.terminate(); }
  }, 20000,
);

it.each(['har', 'netlog'] as const)(
  'G-APP-004 %s unconfirmed commit preserves the other query and export, then manually reconciles without parsing again', async kind => {
    const host = startWorker(testBudgetPolicy(1000000));
    // Report generation has a wall-clock header; hold only its formatter stable,
    // leaving real Worker cancellation/receipt timers running.
    const reportClock = jest.spyOn(Date.prototype, 'toLocaleString').mockReturnValue('2026/1/1 00:00:00');
    try {
      await host.ready;
      const { client, bridge, restoreReplacementReceipts } = realClient(host, 'raw-unconfirmed');
      const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"原 HAR"}}');
      const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}');
      const original = kind === 'har' ? har : netlog;
      if (!original.rawDataId || !har.rawDataId || !netlog.rawDataId) throw new Error('Raw missing');
      const timestamp = new Date('2026-01-01T00:00:00Z');
      const netlogExport = buildNetlogJsonExport(netlog.result, timestamp);
      const harExport = generateMaskedReport(buildHarDiagnosisSummary(har.result, diagnoseHar(har.result)).cards);
      const options = { replacement: { kind, rawDataId: original.rawDataId } };
      const next = kind === 'har' ? await client.parseHarInWorker('{"log":{"entries":[]}}', undefined, options)
        : await client.parseNetlogInWorker('{"events":[]}', options);
      expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30 })).toBe('unconfirmed');
      expect(client.getNetworkBudgetSnapshot()?.pendingReleaseBytes).toBeGreaterThan(0);
      expect(client.getNetworkBudgetSnapshot()?.reportBytes).toBeGreaterThan(0);
      const otherRaw = kind === 'har'
        ? await client.getRawValueInWorker(netlog.rawDataId, 'comment')
        : await client.getRawValueInWorker(har.rawDataId, 'log.comment');
      expect(otherRaw).toMatchObject({ text: kind === 'har' ? '原 NetLog' : '原 HAR' });
      client.assertWorkerResultCurrent(kind === 'har' ? netlog.result : har.result);
      const otherExport = kind === 'har' ? buildNetlogJsonExport(netlog.result, timestamp)
        : generateMaskedReport(buildHarDiagnosisSummary(har.result, diagnoseHar(har.result)).cards);
      expect(otherExport).toBe(kind === 'har' ? netlogExport : harExport);
      const parseCount = bridge.postMessage.mock.calls.filter(([r]) => r.type.startsWith('parse-')).length;
      restoreReplacementReceipts();
      expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30, inspectOnly: true })).toBe('committed');
      await client.acceptRawReplacementInWorker(next.result);
      expect(bridge.postMessage.mock.calls.filter(([r]) => r.type.startsWith('parse-'))).toHaveLength(parseCount);
      expect(client.getWorkerResourceState(original.rawDataId)).toBe('expired');
      client.assertWorkerResultCurrent(next.result);
    } finally { reportClock.mockRestore(); await host.worker.terminate(); }
  }, 20000,
);

it.each(['normal', 'raw-receipt-loss', 'cancel'] as const)(
  'G-APP-004 retains another source active Dataset Lease, exact bytes, query identities and exports during HAR %s', async fault => {
    const host = startWorker();
    try {
      await host.ready;
      const { client, bridge } = realClient(host, fault === 'cancel' ? 'normal' : fault);
      const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"原 HAR"}}');
      const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}', { fileId: 'N' });
      if (!har.rawDataId || !netlog.rawDataId) throw new Error('Two resident raw slots missing');
      const dataset = await client.importNetlogDatasetInWorker(new File([], 'n.json'), {
        fileId: 'N', indexCurrentFileRevision: true,
      });
      const analysisId = dataset.analysisId;
      const cursor = { analysisId, page: 2, pageSize: 1 };
      const before = await client.queryNetlogEventsInWorker(cursor);
      const bytesBefore = await client.getNetlogEventDetailInWorker({ analysisId, eventId: 1 });
      const timestamp = new Date('2026-01-01T00:00:00Z');
      const json = buildNetlogJsonExport(netlog.result, timestamp);
      const csv = buildNetlogCsvExport(netlog.result);
      const harExport = generateMaskedReport(buildHarDiagnosisSummary(har.result, diagnoseHar(har.result)).cards);
      host.worker.postMessage({ control: 'pause-slices' });
      const activeRead = client.getNetlogEventDetailInWorker({ analysisId, eventId: 1 });
      await host.waitFor(message => message.type === 'slice-paused');
      const readRequest = bridge.postMessage.mock.calls[bridge.postMessage.mock.calls.length - 1][0];
      const leaseId = readRequest.borrowedInputs?.[0].leaseId;
      if (!leaseId) throw new Error('Real Dataset Lease missing');
      expect(client.getWorkerLeaseState(leaseId)).toBe('active');
      beginAnalysisWorkerTask('har-lease-update');
      const next = await client.parseHarInWorker('{"log":{"entries":[],"comment":"新 HAR"}}', undefined, {
        intakeTaskId: 'har-lease-update', replacement: { kind: 'har', rawDataId: har.rawDataId },
      });
      let updateOutcome: string;
      if (fault === 'cancel') {
        cancelActiveAnalysisWorkerTasks('har-lease-update');
        const cancel = bridge.postMessage.mock.calls.find(([r]) => r.type === 'cancel-task')?.[0];
        if (!cancel) throw new Error('Cancel missing');
        await host.waitFor(message => message.id === cancel.id && message.type === 'cancelled');
        client.assertWorkerResultCurrent(har.result);
        updateOutcome = generateMaskedReport(buildHarDiagnosisSummary(har.result, diagnoseHar(har.result)).cards);
      } else {
        updateOutcome = await client.commitRawReplacementInWorker(next.result, { timeout: 30 });
        if (updateOutcome === 'committed') await client.acceptRawReplacementInWorker(next.result);
      }
      expect(updateOutcome).toBe(fault === 'cancel' ? harExport : 'committed');
      expect(client.getWorkerLeaseState(leaseId)).toBe('active');
      client.assertWorkerResultCurrent(netlog.result);
      expect(buildNetlogJsonExport(netlog.result, timestamp)).toBe(json);
      expect(buildNetlogCsvExport(netlog.result)).toBe(csv);
      expect(await client.getRawValueInWorker(netlog.rawDataId, 'comment')).toMatchObject({ text: '原 NetLog' });
      host.worker.postMessage({ control: 'resume-slices' });
      expect(await activeRead).toEqual(bytesBefore);
      await host.waitFor(message => message.type === 'lease-returned' && message.id === readRequest.id);
      expect(client.getWorkerLeaseState(leaseId)).toBe('returned');
      expect(await client.queryNetlogEventsInWorker(cursor)).toEqual(before);
      expect(before.rows[0]).toMatchObject({ eventId: 1, sourceId: 7 });
    } finally { await host.worker.terminate(); }
  }, 20000,
);

it('G-APP-004 replaces a NetLog raw slot with a single-scan Dataset and ignores late preparation', async () => {
  const host = startWorker();
  try {
    await host.ready;
    const { client, bridge, replayPreparedResponse } = realClient(host, 'raw-receipt-loss');
    const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"原 HAR"}}');
    const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}');
    if (!har.rawDataId || !netlog.rawDataId) throw new Error('Two raw slots missing');
    const next = await client.parseLargeNetlogFileInWorker(new File([], 'next.json'), {
      singleScanDataset: true, replacement: { kind: 'netlog', rawDataId: netlog.rawDataId },
    });
    if (!next.datasetMeta) throw new Error('Single-scan Dataset missing');
    const prepared = host.messages.find((response): response is Extract<WorkerResponse, { type: 'success' }> =>
      response.type === 'success' && response.replacement?.state === 'prepared');
    if (!prepared) throw new Error('Dataset preparation response missing');
    expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30 })).toBe('committed');
    expect(client.getWorkerResourceState(netlog.rawDataId)).toBe('expired');
    const analysisId = next.datasetMeta.analysisId;
    expect(await client.queryNetlogEventsInWorker({ analysisId, pageSize: 100 })).toMatchObject({
      total: 2, rows: [{ eventId: 0, sourceId: 7 }, { eventId: 1, sourceId: 7 }],
    });
    expect(await client.getNetlogEventDetailInWorker({ analysisId, eventId: 1 })).toMatchObject({
      params: { text: '原始证据' },
    });
    expect(await client.getRawValueInWorker(har.rawDataId, 'log.comment')).toMatchObject({ text: '原 HAR' });
    client.assertWorkerResultCurrent(next.result);
    await client.acceptRawReplacementInWorker(next.result);
    await host.waitFor(response => response.type === 'task-settled' && response.id === prepared.id);
    // Retiring the old raw frees that slot; the Dataset must not masquerade as a third raw.
    const raw = await client.parseNetlogInWorker('{"events":[]}');
    expect(raw.rawDataId).toBeDefined();

    const cursor = { analysisId, page: 2, pageSize: 1 };
    const originalPage = await client.queryNetlogEventsInWorker(cursor);
    expect(originalPage).toMatchObject({ total: 2, rows: [{ eventId: 1, sourceId: 7 }] });
    const originalDetail = await client.getNetlogEventDetailInWorker({ analysisId, eventId: 1 });
    const sentBeforeReplay = bridge.postMessage.mock.calls.length;
    const budgetBeforeReplay = client.getNetworkBudgetSnapshot();
    replayPreparedResponse(prepared);
    expect(bridge.postMessage.mock.calls.slice(sentBeforeReplay).map(([request]) => request.type)).toEqual([]);
    expect(client.getNetworkBudgetSnapshot()).toEqual(budgetBeforeReplay);
    expect(await client.queryNetlogEventsInWorker(cursor)).toEqual(originalPage);
    expect(await client.getNetlogEventDetailInWorker({ analysisId, eventId: 1 })).toEqual(originalDetail);
    expect(await client.getRawValueInWorker(har.rawDataId, 'log.comment')).toMatchObject({ text: '原 HAR' });
    client.assertWorkerResultCurrent(next.result);
  } finally { await host.worker.terminate(); }
}, 20000);

it.each(['har', 'netlog'] as const)(
  'G-APP-004 receipt repair ignores old prepared after %s commit and terminal acceptance', async kind => {
    const host = startWorker();
    try {
      await host.ready;
      const { client, bridge, replayPreparedResponse } = realClient(host, 'normal');
      const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"原 HAR"}}');
      const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}');
      const old = kind === 'har' ? har : netlog;
      if (!old.rawDataId || !har.rawDataId || !netlog.rawDataId) throw new Error('Raw missing');
      const options = { replacement: { kind, rawDataId: old.rawDataId } };
      const next = kind === 'har'
        ? await client.parseHarInWorker('{"log":{"entries":[],"comment":"新 HAR"}}', undefined, options)
        : await client.parseNetlogInWorker('{"events":[],"comment":"新 NetLog"}', options);
      const prepared = host.messages.find((r): r is Extract<WorkerResponse, { type: 'success' }> =>
        r.type === 'success' && r.replacement?.state === 'prepared');
      if (!prepared) throw new Error('Real prepared response missing');
      expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30 })).toBe('committed');
      await client.acceptRawReplacementInWorker(next.result, 30);
      await host.waitFor(r => r.type === 'task-settled' && r.id === prepared.id);
      const count = bridge.postMessage.mock.calls.length;
      replayPreparedResponse(prepared);
      expect(bridge.postMessage.mock.calls.slice(count).some(([r]) =>
        r.type === 'cancel-task' || r.type === 'release-raw-data' || r.type === 'release-netlog-dataset')).toBe(false);
      expect(await client.getRawValueInWorker(next.rawDataId!, kind === 'har' ? 'log.comment' : 'comment'))
        .toMatchObject({ text: kind === 'har' ? '新 HAR' : '新 NetLog' });
      expect(await client.getRawValueInWorker(kind === 'har' ? netlog.rawDataId : har.rawDataId,
        kind === 'har' ? 'comment' : 'log.comment')).toMatchObject({ text: kind === 'har' ? '原 NetLog' : '原 HAR' });
      client.assertWorkerResultCurrent(next.result);
    } finally { await host.worker.terminate(); }
  }, 20000,
);

it.each(['har', 'netlog'] as const)(
  'G-APP-004 R1 protects both committed owners after consecutive updates starting with %s', async firstKind => {
    const host = startWorker();
    try {
      await host.ready;
      const { client, bridge, replayPreparedResponse } = realClient(host, 'normal');
      const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"原 HAR"}}');
      const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}');
      if (!har.rawDataId || !netlog.rawDataId) throw new Error('Raw missing');
      const current = { har, netlog };
      const preparedResponses: Extract<WorkerResponse, { type: 'success' }>[] = [];
      for (const kind of [firstKind, firstKind === 'har' ? 'netlog' : 'har'] as const) {
        const rawDataId = current[kind].rawDataId;
        if (!rawDataId) throw new Error('Replacement target missing');
        const options = { replacement: { kind, rawDataId } };
        if (kind === 'har') {
          current.har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"新 HAR"}}', undefined, options);
        } else {
          current.netlog = await client.parseNetlogInWorker('{"events":[],"comment":"新 NetLog"}', options);
        }
        const next = current[kind];
        const prepared = host.messages.find((r): r is Extract<WorkerResponse, { type: 'success' }> =>
          r.type === 'success' && r.replacement?.state === 'prepared'
            && r.replacement.intent.kind === kind);
        if (!prepared) throw new Error('Real prepared response missing');
        expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30 })).toBe('committed');
        await client.acceptRawReplacementInWorker(next.result, 30);
        await host.waitFor(r => r.type === 'task-settled' && r.id === prepared.id);
        const accept = bridge.postMessage.mock.calls.find(([r]) =>
          r.type === 'raw-replacement-control' && r.payload.action === 'accept'
            && r.payload.transaction.task.taskId === prepared.id)?.[0];
        expect(host.messages.some(r => r.type === 'raw-replacement-receipt'
          && r.id === accept?.id && r.receipt.state === 'committed')).toBe(true);
        preparedResponses.push(prepared);
      }
      // Both tickets have returned. Replay each acknowledged transaction twice,
      // including the one superseded only in the Worker's receipt slot.
      for (const prepared of [...preparedResponses, ...preparedResponses].reverse()) {
        const count = bridge.postMessage.mock.calls.length;
        replayPreparedResponse(prepared);
        expect(bridge.postMessage.mock.calls.slice(count).some(([r]) =>
          r.type === 'cancel-task' || r.type === 'release-raw-data' || r.type === 'release-netlog-dataset')).toBe(false);
        expect(await client.getRawValueInWorker(current.har.rawDataId!, 'log.comment'))
          .toMatchObject({ text: '新 HAR' });
        expect(await client.getRawValueInWorker(current.netlog.rawDataId!, 'comment'))
          .toMatchObject({ text: '新 NetLog' });
        client.assertWorkerResultCurrent(current.har.result);
        client.assertWorkerResultCurrent(current.netlog.result);
      }
    } finally { await host.worker.terminate(); }
  }, 20000,
);

it('G-APP-004 receipt repair never claims preservation on a rejected transaction with the old slot absent', async () => {
  const host = startWorker();
  try {
    await host.ready;
    const { client } = realClient(host, 'normal');
    const har = await client.parseHarInWorker('{"log":{"entries":[]}}');
    const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}');
    if (!har.rawDataId || !netlog.rawDataId) throw new Error('Raw missing');
    const next = await client.parseHarInWorker('{"log":{"entries":[]}}', undefined, {
      replacement: { kind: 'har', rawDataId: har.rawDataId },
    });
    await client.releaseRawDataInWorker({ rawDataId: har.rawDataId });
    expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30 })).toBe('unconfirmed');
    expect(host.messages.some(r => r.type === 'raw-replacement-receipt'
      && r.receipt.state === 'rejected' && r.receipt.oldEntryPresent === false)).toBe(true);
    expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30, inspectOnly: true })).toBe('unconfirmed');
    await expect(client.getRawValueInWorker(har.rawDataId, 'log.entries')).rejects.toThrow();
    expect(await client.getRawValueInWorker(netlog.rawDataId, 'comment')).toMatchObject({ text: '原 NetLog' });
    client.assertWorkerResultCurrent(netlog.result);
  } finally { await host.worker.terminate(); }
}, 20000);

it('G-APP-004 receipt repair retries rejected terminal acceptance after lost ACK and admits the queued task only after settlement', async () => {
  const host = startWorker();
  try {
    await host.ready;
    const { client, bridge } = realClient(host, 'raw-accept-loss');
    const har = await client.parseHarInWorker('{"log":{"entries":[],"comment":"原 HAR"}}');
    const netlog = await client.parseNetlogInWorker('{"events":[],"comment":"原 NetLog"}');
    if (!har.rawDataId || !netlog.rawDataId) throw new Error('Raw missing');
    const next = await client.parseHarInWorker('{"log":{"entries":[]}}', undefined, {
      replacement: { kind: 'har', rawDataId: har.rawDataId },
    });
    const prepared = host.messages.find((r): r is Extract<WorkerResponse, { type: 'success' }> =>
      r.type === 'success' && r.replacement?.state === 'prepared');
    if (!prepared?.context) throw new Error('Real candidate context missing');
    // A newer generation invalidates B's commit qualification in the production
    // Worker while its original HAR slot remains resident. No receipt is fabricated.
    host.send({ type: 'parse-log', id: 'supersede-B', payload: '', context: {
      ...prepared.context, generation: prepared.context.generation + 1,
      task: { ...prepared.context.task, taskId: 'supersede-B', revision: prepared.context.task.revision + 1 },
    } });
    await host.waitFor(r => r.type === 'progress' && r.id === 'supersede-B' && r.phase.includes('排队'));
    const queued = client.parseLogInWorker(
      '[w1] Info 2026-06-25 12:00:00 Got Success 200 GET:https://example.test/api | +10ms',
      { fileId: 'next-after-rejection' },
    );
    const queuedOutcome = queued.then(() => 'started', () => 'rejected');
    const initial = await client.commitRawReplacementInWorker(next.result, { timeout: 30 }).catch(() => 'unconfirmed');
    expect(initial).toBe('unconfirmed');
    expect(host.messages.some(r => r.type === 'raw-replacement-receipt'
      && r.receipt.state === 'rejected' && r.receipt.oldEntryPresent)).toBe(true);
    await host.waitFor(r => r.type === 'task-settled' && r.id === prepared.id);
    expect(bridge.postMessage.mock.calls.some(([r]) => r.context?.task.fileId === 'next-after-rejection')).toBe(false);
    expect(await client.commitRawReplacementInWorker(next.result, { timeout: 30, inspectOnly: true })).toBe('rejected');
    expect(bridge.postMessage.mock.calls.filter(([r]) => r.type === 'raw-replacement-control'
      && r.payload.action === 'accept')).toHaveLength(2);
    expect(await queuedOutcome).toBe('started');
    const accepts = bridge.postMessage.mock.calls.map(([r]) => r).filter(
      (r): r is Extract<WorkerRequest, { type: 'raw-replacement-control' }> =>
        r.type === 'raw-replacement-control' && r.payload.action === 'accept');
    expect(accepts.every(r => r.payload.transaction.task.taskId === prepared.id)).toBe(true);
    expect(await client.getRawValueInWorker(har.rawDataId, 'log.comment')).toMatchObject({ text: '原 HAR' });
    expect(await client.getRawValueInWorker(netlog.rawDataId, 'comment')).toMatchObject({ text: '原 NetLog' });
  } finally { await host.worker.terminate(); }
}, 20000);

it('serializes heavy parses, cancels queued files without reading, and isolates failure/resource-stop/retry across sources', async () => {
  const host = startWorker();
  try {
    await host.ready;
    host.send({ type: 'parse-large-netlog-file', id: 'running', context: context('B', 'running'), payload: new File([], 'b.json') },
      { text: '{"events":[', singleScanDataset: true, blocked: true });
    await host.waitFor(message => message.id === 'running' && message.type === 'progress');
    host.send({ type: 'import-netlog-dataset', id: 'queued', context: context('C', 'queued'), payload: { file: new File([], 'c.json') } },
      { text: '{"events":[]}' });
    host.send({ type: 'parse-har', id: 'bad', context: context('D', 'bad'), payload: '{"log":' });
    host.send({ type: 'parse-har', id: 'har', context: context('E', 'har'), payload: '{"log":{"entries":[]}}' });
    host.send({ type: 'cancel-task', id: 'cancel-queued', context: context('C', 'queued'), payload: { taskId: 'queued' } });
    expect(await host.waitFor(message => message.id === 'cancel-queued')).toMatchObject({
      type: 'cancelled', ack: { outcome: 'not-started', readerState: 'not-applicable',
        producedResources: { resources: [] } },
    });
    expect(host.messages.filter(message => message.id === 'bad' || message.id === 'har' || message.id === 'queued')
      .map(message => message.type === 'progress' ? message.phase : message.type))
      .toEqual(['正在排队，等待当前重解析结束', '正在排队，等待当前重解析结束', '正在排队，等待当前重解析结束', 'task-settled']);
    host.send({ type: 'cancel-task', id: 'stop-running', context: context('B', 'running'), payload: { taskId: 'running' } });
    await host.waitFor(message => message.id === 'stop-running');
    expect(await host.waitFor(message => message.id === 'bad' && message.type !== 'progress')).toMatchObject({ type: 'error' });
    const har = await host.waitFor(message => message.id === 'har' && message.type === 'success');
    if (har.type !== 'success' || !har.rawDataId || !har.producedResources) throw new Error('HAR raw missing');
    host.send({ type: 'parse-netlog', id: 'netlog', context: context('F', 'netlog'), payload: {
      constants: { logEventTypes: { REQUEST_ALIVE: 1 }, logSourceType: { URL_REQUEST: 1 } },
      events: [{ time: '1', type: 1, source: { id: 7, type: 1 }, phase: 0, params: {} }],
    } });
    const netlog = await host.waitFor(message => message.id === 'netlog' && message.type === 'success');
    expect(netlog).toMatchObject({ context: { task: { fileId: 'F' } }, resultType: 'netlog' });
    if (netlog.type !== 'success' || !netlog.rawDataId || !netlog.producedResources) throw new Error('NetLog raw missing');
    host.send({ type: 'parse-har', id: 'limited', context: context('G', 'limited'), payload: '{"log":{"entries":[]}}' });
    expect(await host.waitFor(message => message.id === 'limited' && message.type !== 'progress')).toMatchObject({
      type: 'error', error: expect.stringContaining('resource-stop'),
    });
    host.send({ type: 'get-raw-value', id: 'har-evidence', context: context('E', 'har-evidence'),
      resource: har.producedResources.resources[0], payload: { rawDataId: har.rawDataId, path: 'log.entries' } });
    expect(await host.waitFor(message => message.id === 'har-evidence' && message.type !== 'progress')).toMatchObject({
      type: 'success', payload: { text: '[]', truncated: false },
    });
    // G-APP-004: the App releases an old raw only after replacement succeeds.
    // At the unchanged two-slot budget, candidate failure must preserve both
    // residents; it does not prove full-slot replacement itself is supported.
    host.send({ type: 'get-raw-value', id: 'netlog-evidence', context: context('F', 'netlog-evidence'),
      resource: netlog.producedResources.resources[0], payload: { rawDataId: netlog.rawDataId, path: 'events[0].source.id' } });
    expect(await host.waitFor(message => message.id === 'netlog-evidence' && message.type !== 'progress')).toMatchObject({
      type: 'success', payload: { text: '7', truncated: false },
    });
    const resource = har.producedResources.resources[0];
    host.send({ type: 'release-raw-data', id: 'release-har', context: context('E', 'release-har'),
      resource, payload: { rawDataId: har.rawDataId }, releaseRequest: {
        contractVersion: RESOURCE_CONTRACT_VERSION, releaseId: 'release-har', resource, requestedBy: resource.owner, reason: 'remove',
      } });
    expect(await host.waitFor(message => message.id === 'release-har')).toMatchObject({
      type: 'success', releaseAck: { status: 'released', storeEntryPresent: false },
    });
    host.send({ type: 'parse-har', id: 'retry', context: context('G', 'retry', 2), payload: '{"log":{"entries":[]}}' });
    expect(await host.waitFor(message => message.id === 'retry' && message.type !== 'progress')).toMatchObject({
      type: 'success', context: { generation: 1, task: { fileId: 'G', revision: 2 } },
    });
    expect(host.messages.some(message => message.id === 'queued' && message.type === 'success')).toBe(false);
  } finally {
    await host.worker.terminate();
  }
}, 20000);
it.each([true, false])('preserves fatal quality and field location across the Worker boundary (single scan: %s)', async singleScanDataset => {
  const host = startWorker();
  try {
    await host.ready;
    host.send({ type: 'parse-large-netlog-file', id: 'damaged', payload: new File([], 'synthetic.json') }, {
      text: '{"constants":{"logEventTypes":},"events":[]}', singleScanDataset,
    });
    const message = await host.waitFor(message => message.id === 'damaged' && message.type === 'error');
    expect(message).toMatchObject({
      type: 'error',
      qualityReport: {
        format: 'netlog', status: 'fatal',
        issues: expect.arrayContaining([expect.objectContaining({
          severity: 'fatal', samples: expect.arrayContaining([expect.objectContaining({ jsonPath: '$.constants' })]),
        })]),
      },
    });
  } finally {
    await host.worker.terminate();
  }
}, 20000);

it('does not interpret a raw file analysisId field as a Dataset lease request', async () => {
  const host = startWorker();
  try {
    await host.ready;
    host.send({ type: 'parse-netlog', id: 'raw-metadata', payload: { analysisId: 'original-metadata', events: [] } });
    expect(await host.waitFor(message => message.id === 'raw-metadata' && message.type !== 'progress')).toMatchObject({
      type: 'success', resultType: 'netlog',
    });
  } finally {
    await host.worker.terminate();
  }
}, 20000);

it.each([false, true])('retains A full rows, original page and byte evidence when B reader cancellation fails: %s', async cancelFails => {
  const host = startWorker();
  try {
    await host.ready;
    const events = [
      { time: '1', type: 1, source: { id: 7, type: 1 }, phase: 1, params: { url: 'https://example.test/a' } },
      { time: '2', type: 1, source: { id: 7, type: 1 }, phase: 2, params: {} },
      { time: '3', type: 2, source: { id: 7, type: 2 }, phase: 0, params: { text: '原始证据' } },
    ];
    host.send({ type: 'parse-large-netlog-file', id: 'A', payload: new File([], 'synthetic.json') }, {
      text: JSON.stringify({ constants: { logEventTypes: { REQUEST_ALIVE: 1, SOCKET_ALIVE: 2 },
        logSourceType: { URL_REQUEST: 1, SOCKET: 2 } }, events }), singleScanDataset: true,
    });
    const imported = await host.waitFor(message => message.id === 'A' && message.type === 'success');
    if (imported.type !== 'success' || !imported.datasetMeta) throw new Error('A Dataset not produced');
    const analysisId = imported.datasetMeta.analysisId;
    const originalPage = { analysisId, page: 2, pageSize: 1 };
    const query = async (id: string, payload = { analysisId, page: 1, pageSize: 100 }) => {
      host.send({ type: 'query-netlog-events', id, payload });
      const response = await host.waitFor(message => message.id === id && message.type !== 'progress');
      if (response.type !== 'success') throw new Error('Full query failed');
      return response.payload;
    };
    const detail = async (id: string) => {
      host.send({ type: 'get-netlog-event-detail', id, payload: { analysisId, eventId: 2 } });
      const response = await host.waitFor(message => message.id === id && message.type !== 'progress');
      if (response.type !== 'success') throw new Error('Raw detail failed');
      return response.payload;
    };
    const before = await query('before');
    const pageBefore = await query('page-before', originalPage);
    const evidenceBefore = await detail('detail-before');
    const result = imported.payload as AnalysisResult;
    const timestamp = new Date('2026-01-01T00:00:00Z');
    const jsonBefore = buildNetlogJsonExport(result, timestamp);
    const csvBefore = buildNetlogCsvExport(result);
    host.send({ type: 'parse-large-netlog-file', id: 'B', payload: new File([], 'synthetic.json') }, {
      text: '{"events":[', singleScanDataset: true, blocked: true, cancelFails,
    });
    await host.waitFor(message => message.id === 'B' && message.type === 'progress');
    host.send({ type: 'cancel-task', id: 'cancel-B', payload: { taskId: 'B' } });
    const cancellation = await host.waitFor(message => message.id === 'cancel-B');
    expect(cancellation).toMatchObject(cancelFails
      ? { type: 'error', error: expect.stringContaining('取消未完成') }
      : { type: 'cancelled', stopEvidence: { workStopped: true, readerState: 'closed' } });
    expect(await query('after')).toEqual(before);
    expect(await query('page-after', originalPage)).toEqual(pageBefore);
    expect(await detail('detail-after')).toEqual(evidenceBefore);
    expect(buildNetlogJsonExport(result, timestamp)).toEqual(jsonBefore);
    expect(buildNetlogCsvExport(result)).toEqual(csvBefore);
    expect(before).toMatchObject({ total: 3, rows: [{ eventId: 0 }, { eventId: 1 }, { eventId: 2 }] });
    host.send({ type: 'cancel-task', id: 'cancel-B-again', payload: { taskId: 'B' } });
    expect(await host.waitFor(message => message.id === 'cancel-B-again')).toMatchObject({
      type: cancelFails ? 'error' : 'cancelled',
    });
    host.send({ type: 'release-netlog-dataset', id: 'all', payload: { all: true } });
    expect(await host.waitFor(message => message.id === 'all')).toMatchObject({ type: 'error' });
    expect(await query('after-rejected-global-release')).toEqual(before);
    host.send({ type: 'release-netlog-dataset', id: 'release-A', payload: { analysisId } });
    expect(await host.waitFor(message => message.id === 'release-A')).toMatchObject({
      type: 'success', payload: { released: true, status: 'released', activeLeaseCount: 0, storeEntryPresent: false },
    });
    host.send({ type: 'query-netlog-events', id: 'released-query', payload: originalPage });
    expect(await host.waitFor(message => message.id === 'released-query')).toMatchObject({ type: 'error' });
    host.send({ type: 'release-netlog-dataset', id: 'release-again', payload: { analysisId } });
    expect(await host.waitFor(message => message.id === 'release-again')).toMatchObject({
      type: 'success', payload: { released: false, status: 'already-released', storeEntryPresent: false },
    });
    host.send({ type: 'cancel-task', id: 'unknown', payload: { taskId: 'never-started' } });
    expect(await host.waitFor(message => message.id === 'unknown')).toMatchObject({ type: 'error' });
  } finally {
    await host.worker.terminate();
  }
}, 20000);

it('cancels a blocked reader and confirms settlement while another Dataset and task remain usable', async () => {
  const host = startWorker();
  try {
    await host.ready;
    host.send({ type: 'import-netlog-dataset', id: 'existing', payload: { file: new File([], 'synthetic.json') } }, { text: '{"events":[]}' });
    const existing = await host.waitFor(message => message.id === 'existing' && message.type === 'success');
    if (existing.type !== 'success') throw new Error('Dataset missing');
    const meta = existing.payload as { analysisId: string };
    host.send({ type: 'parse-large-netlog-file', id: 'blocked', payload: new File([], 'synthetic.json') }, {
      text: '{"events":[', singleScanDataset: true, blocked: true,
    });
    await host.waitFor(message => message.id === 'blocked' && message.type === 'progress');
    host.send({ type: 'cancel-task', id: 'cancel', payload: { taskId: 'blocked' } });
    host.send({ type: 'parse-har', id: 'other', payload: '{"log":{"entries":[]}}' });
    await host.waitFor(message => message.type === 'reader-cancelled');
    expect(await host.waitFor(message => message.id === 'cancel' && message.type !== 'progress')).toMatchObject({
      type: 'cancelled', taskId: 'blocked',
    });
    expect(host.messages.findIndex(message => message.id === 'cancel')).toBeGreaterThan(
      host.messages.findIndex(message => message.type === 'reader-cancelled'),
    );
    expect(await host.waitFor(message => message.id === 'other' && message.type !== 'progress')).toMatchObject({ type: 'success' });
    host.send({ type: 'get-netlog-data-loaded', id: 'query', payload: { analysisId: meta.analysisId } });
    expect(await host.waitFor(message => message.id === 'query' && message.type !== 'progress')).toMatchObject({ type: 'success' });
    expect(host.messages.some(message => message.id === 'blocked' && message.type === 'success')).toBe(false);
  } finally {
    await host.worker.terminate();
  }
}, 20000);

it('services cancellation while immediately available chunks are still being indexed', async () => {
  const host = startWorker();
  try {
    await host.ready;
    host.send({ type: 'parse-large-netlog-file', id: 'burst', payload: new File([], 'synthetic.json') }, {
      text: `{"constants":{"logEventTypes":{"REQUEST_ALIVE":1},"logSourceType":{"URL_REQUEST":1}},"events":[${Array.from({ length: 50000 }, (_, id) => JSON.stringify({
        time: String(id), type: 1, source: { id, type: 1 }, phase: 0, params: {},
      })).join(',')}]}`,
      singleScanDataset: true, burst: true,
    });
    await host.waitFor(message => message.id === 'burst' && message.type === 'progress');
    host.send({ type: 'cancel-task', id: 'cancel-burst', payload: { taskId: 'burst' } });
    expect(await host.waitFor(message => message.id === 'cancel-burst')).toMatchObject({ type: 'cancelled' });
    expect(host.messages.some(message => message.id === 'burst' && message.type === 'success')).toBe(false);
    expect(host.messages.some(message => message.id === 'burst' && message.type === 'error')).toBe(false);
  } finally {
    await host.worker.terminate();
  }
}, 20000);
