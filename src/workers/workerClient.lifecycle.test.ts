import { readFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';
import type * as Client from './workerClient';
import type { WorkerResponse } from './protocols';
import { RESOURCE_CONTRACT_VERSION } from './protocols';
import type { WorkerRequest, WorkerResourceRef } from './protocols';
import { FileQualityError } from '../parsers/shared/fileQuality';
import { beginAnalysisWorkerTask, cancelActiveAnalysisWorkerTasks, createAnalysisHeavyScheduler, scheduleAnalysisHeavyTask } from './analysisWorkerRegistry';
import { createTraceWorkerTask } from './traceWorkerTask';

class TestWorker {
  postMessage = jest.fn();
  terminate = jest.fn();
  private listener?: (event: MessageEvent<WorkerResponse>) => void;
  private errorListener?: (event: ErrorEvent) => void;
  addEventListener(type: string, listener: (event: MessageEvent<WorkerResponse>) => void) {
    if (type === 'message') this.listener = listener;
    if (type === 'error') this.errorListener = listener as unknown as (event: ErrorEvent) => void;
  }
  emit(data: WorkerResponse) {
    const request: WorkerRequest | undefined = this.postMessage.mock.calls.find(([r]) => r.id === data.id)?.[0];
    if (request?.context) {
      data.context ??= request.context;
      if (data.type === 'cancelled' && data.stopEvidence) data.ack ??= {
        contractVersion: RESOURCE_CONTRACT_VERSION, cancelId: data.id, target: request.context.task,
        ...data.stopEvidence,
        producedResources: { contractVersion: RESOURCE_CONTRACT_VERSION, producer: request.context.task, resources: [] },
      };
      if (data.type === 'success') {
        const resources: WorkerResourceRef[] = [];
        const owner = { ...request.context.task, ownerKind: 'file-revision' as const };
        const analysisId = data.datasetMeta?.analysisId
          ?? (data.resultType === 'netlog-dataset' && data.payload && typeof data.payload === 'object'
            && 'analysisId' in data.payload && typeof data.payload.analysisId === 'string' ? data.payload.analysisId : undefined);
        if (analysisId) resources.push({ kind: 'dataset', resourceId: analysisId, analysisId, owner });
        if (data.rawDataId) resources.push({ kind: 'raw-store', resourceId: data.rawDataId, rawDataId: data.rawDataId, owner });
        data.producedResources ??= { contractVersion: RESOURCE_CONTRACT_VERSION, producer: request.context.task, resources };
        if (request.releaseRequest) data.releaseAck ??= {
          contractVersion: RESOURCE_CONTRACT_VERSION, releaseId: request.id, resource: request.releaseRequest.resource,
          observedBy: request.context.task, status: 'released', activeLeaseCount: 0,
          readerState: 'not-applicable', storeEntryPresent: false,
        };
      }
    }
    this.listener?.(new MessageEvent('message', { data }));
    if (request?.context && (data.type === 'success' || data.type === 'error')
      && (request.type.startsWith('parse-') || request.type === 'import-netlog-dataset')) {
      this.listener?.(new MessageEvent('message', { data: {
        type: 'task-settled', id: request.id, context: data.context ?? request.context, readerState: 'not-applicable',
      } }));
    }
  }
  crash() {
    this.errorListener?.(new ErrorEvent('error', { message: 'injected crash' }));
  }
}

function loadClient(worker: TestWorker, scheduler = createAnalysisHeavyScheduler()): typeof Client {
  // Jest cannot evaluate webpack's import.meta.url. Replace only its URL host;
  // the production dispatcher and public API execute unchanged.
  const source = readFileSync(path.join(__dirname, 'workerClient.ts'), 'utf8')
    .replace(/import\.meta\.url/g, "'file:///synthetic/workerClient.ts'");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports: Partial<typeof Client> = {};
  const fixtureRequire = (name: string) => name === './analysisWorkerRegistry'
    ? { ...require(name), scheduleAnalysisHeavyTask: scheduler } : require(name);
  // Execute this local transpiled CommonJS fixture with its injected Worker.
  // eslint-disable-next-line no-new-func
  new Function('require', 'exports', 'Worker', compiled)(fixtureRequire, exports, function () { return worker; });
  return exports as typeof Client;
}

afterEach(() => jest.useRealTimers());

it('cancels only the timed-out task, accepts confirmation and releases late Dataset and raw cache results', async () => {
  jest.useFakeTimers();
  const worker = new TestWorker();
  const client = loadClient(worker);
  try {
    const timedOut = client.parseHarInWorker('{"log":{"entries":[]}}', undefined, { timeout: 10 });
    const rejected = (async () => {
      await expect(timedOut).rejects.toThrow('Worker timeout');
    })();
    const expiredId = worker.postMessage.mock.calls[0][0].id;
    const other = client.parseHarInWorker('{"log":{"entries":[]}}', undefined, { timeout: 100 });
    void other.catch(() => undefined); // Keep failure cleanup from causing an unhandled rejection.
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(10);
    await rejected;
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'cancel-task', payload: { taskId: expiredId },
    }));
    const cancel = worker.postMessage.mock.calls.find(([request]) => request.type === 'cancel-task')?.[0];
    worker.emit({ type: 'success', id: expiredId, resultType: 'netlog', payload: {},
      rawDataId: 'orphan-raw', datasetMeta: { analysisId: 'orphan-dataset', fileName: '', fileSize: 0, fileType: '', importedAt: 0, status: 'ready' }, duration: 0 });
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'release-netlog-dataset', payload: { analysisId: 'orphan-dataset' },
    }), []);
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'release-raw-data', payload: { rawDataId: 'orphan-raw' },
    }), []);
    worker.emit({ type: 'cancelled', id: cancel.id, taskId: expiredId,
      stopEvidence: { outcome: 'stopped', workStopped: true, readerState: 'closed' } });
    const otherId = worker.postMessage.mock.calls.find(([request]) =>
      request.type === 'parse-har' && request.id !== expiredId,
    )?.[0].id;
    worker.emit({ type: 'success', id: otherId, resultType: 'har', payload: { entries: [] }, duration: 0 });
    await expect(other).resolves.toMatchObject({ result: { entries: [] } });
    expect(worker.terminate).not.toHaveBeenCalled();
    // A success queued before cancellation confirmation may arrive afterwards.
    worker.emit({ type: 'success', id: expiredId, resultType: 'netlog-dataset', payload: { analysisId: 'late-dataset' }, duration: 0 });
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'release-netlog-dataset', payload: { analysisId: 'late-dataset' },
    }), []);
    const releasesBeforeQuery = worker.postMessage.mock.calls.filter(([request]) =>
      request.type === 'release-netlog-dataset',
    ).length;
    worker.emit({ type: 'success', id: expiredId, resultType: 'netlog-data-loaded',
      payload: { analysisId: 'shared-dataset' }, duration: 0 });
    expect(worker.postMessage.mock.calls.filter(([request]) =>
      request.type === 'release-netlog-dataset',
    )).toHaveLength(releasesBeforeQuery);
  } finally {
    client.terminateWorker();
  }
});

it.each(['no-ack', 'legacy-ack', 'failed-cancel', 'late-ack'] as const)(
  'keeps a published Dataset alive on scoped B cancellation (%s)', async fault => {
    jest.useFakeTimers();
    const worker = new TestWorker();
    const client = loadClient(worker);
    beginAnalysisWorkerTask('B');
    const imported = client.importNetlogDatasetInWorker(new File(['{}'], 'a.json'));
    const aId = worker.postMessage.mock.calls[0][0].id;
    worker.emit({ type: 'success', id: aId, resultType: 'netlog-dataset',
      payload: { analysisId: 'A' }, duration: 0 });
    await imported;
    const b = client.parseHarInWorker('{}', undefined, { intakeTaskId: 'B' });
    const rejected = (async () => { await expect(b).rejects.toThrow('已请求取消'); })();
    const bId = worker.postMessage.mock.calls[1][0].id;
    cancelActiveAnalysisWorkerTasks('B');
    cancelActiveAnalysisWorkerTasks('B');
    await rejected;
    const cancellations = worker.postMessage.mock.calls.filter(([r]) => r.type === 'cancel-task');
    expect(cancellations).toHaveLength(1);
    const cancelId = cancellations[0][0].id;
    if (fault === 'legacy-ack') worker.emit({ type: 'cancelled', id: cancelId, taskId: bId });
    if (fault === 'failed-cancel') worker.emit({ type: 'error', id: cancelId, error: 'reader not closed' });
    jest.advanceTimersByTime(60_000);
    expect(client.getWorkerCancellationState(bId)).toBe('cancel-unfinished');
    if (fault === 'late-ack') {
      worker.emit({ type: 'cancelled', id: cancelId, taskId: bId,
        stopEvidence: { outcome: 'stopped', workStopped: true, readerState: 'closed' } });
    }
    expect(client.getWorkerCancellationState(bId)).toBe(fault === 'late-ack' ? 'cancelled' : 'cancel-unfinished');
    client.terminateWorker();
    expect(worker.terminate).not.toHaveBeenCalled();
    const query = client.queryNetlogEventsInWorker({ analysisId: 'A', page: 2 });
    const queryId = worker.postMessage.mock.calls[worker.postMessage.mock.calls.length - 1][0].id;
    worker.emit({ type: 'success', id: queryId, resultType: 'netlog-events-query',
      payload: { analysisId: 'A', rows: [{ eventId: 1 }] }, duration: 0 });
    await expect(query).resolves.toMatchObject({ analysisId: 'A', rows: [{ eventId: 1 }] });
    await expect(client.parseHarInWorker('{}', undefined, { intakeTaskId: 'B' })).rejects.toThrow('已请求取消');
    beginAnalysisWorkerTask('B');
    const retry = client.parseHarInWorker('{}', undefined, { intakeTaskId: 'B' });
    worker.emit({ type: 'success', id: bId, resultType: 'har', payload: { obsolete: true }, duration: 0 });
    const retryId = worker.postMessage.mock.calls[worker.postMessage.mock.calls.length - 1][0].id;
    expect(retryId).not.toBe(bId);
    worker.emit({ type: 'success', id: retryId, resultType: 'har', payload: { current: true }, duration: 0 });
    await expect(retry).resolves.toMatchObject({ result: { current: true } });
    expect(worker.postMessage.mock.calls.find(([r]) => r.id === retryId)?.[0].context).toMatchObject({
      task: { fileId: 'B', revision: 2 }, generation: 1,
    });
  },
);

it('records a real instance error as lost and rejects pending work rather than confirming cancellation', async () => {
  jest.useFakeTimers();
  const worker = new TestWorker();
  const client = loadClient(worker);
  beginAnalysisWorkerTask('B');
  const b = client.parseHarInWorker('{}', undefined, { intakeTaskId: 'B' });
  const rejected = (async () => { await expect(b).rejects.toThrow('已请求取消'); })();
  const bId = worker.postMessage.mock.calls[0][0].id;
  cancelActiveAnalysisWorkerTasks('B');
  await rejected;
  worker.crash();
  expect(client.getWorkerCancellationState(bId)).toBe('lost');
  expect(worker.terminate).toHaveBeenCalledTimes(1);
});

it('reconstructs FileQualityError from a structured error message', async () => {
  const worker = new TestWorker();
  const client = loadClient(worker);
  try {
    const task = client.parseHarInWorker('{}');
    const id = worker.postMessage.mock.calls[0][0].id;
    worker.emit({ type: 'error', id, error: 'Invalid file', qualityReport: {
      format: 'har', status: 'fatal', scope: 'partial', issues: [], checkedRecords: 0,
    } });
    await expect(task).rejects.toBeInstanceOf(FileQualityError);
  } finally {
    client.terminateWorker();
  }
});

it('rejects stale revision objects/cursors and ignores wrong generation/epoch responses without releasing A', async () => {
  const worker = new TestWorker();
  const client = loadClient(worker);
  const file = new File([], 'same-name.json');
  const old = client.parseNetlogInWorker(file, { fileId: 'B' });
  const oldRequest: WorkerRequest = worker.postMessage.mock.calls[0][0];
  worker.emit({ type: 'success', id: oldRequest.id, resultType: 'netlog', payload: { old: true },
    datasetMeta: { analysisId: 'old-B', fileName: '', fileSize: 0, fileType: '', importedAt: 0, status: 'ready' }, duration: 0 });
  const oldResult = await old;
  const retry = client.parseNetlogInWorker(file, { fileId: 'B' });
  const retryRequest: WorkerRequest = worker.postMessage.mock.calls[1][0];
  if (!retryRequest.context) throw new Error('Context missing');
  expect(retryRequest.context).toMatchObject({ task: { fileId: 'B', revision: 2 }, generation: 1 });
  worker.emit({ type: 'success', id: retryRequest.id, resultType: 'netlog', payload: { wrong: true }, duration: 0,
    context: { ...retryRequest.context, generation: 0 } });
  worker.emit({ type: 'success', id: retryRequest.id, resultType: 'netlog', payload: { wrong: true }, duration: 0,
    context: { ...retryRequest.context, task: { ...retryRequest.context.task, workerEpoch: 99 } } });
  expect(() => client.assertWorkerResultCurrent(oldResult.result)).toThrow('分析资源已失效');
  await expect(client.queryNetlogEventsInWorker({ analysisId: 'old-B', page: 2 })).rejects.toThrow('资源已');
  worker.emit({ type: 'success', id: retryRequest.id, resultType: 'netlog', payload: { current: true }, duration: 0 });
  const current = await retry;
  expect(current.result).toEqual({ current: true });
  client.assertWorkerResultCurrent(current.result);
  expect(worker.terminate).not.toHaveBeenCalled();
});

it.each(['no-ack', 'late-ack', 'failed-release', 'inconsistent-ack'] as const)(
  'keeps A usable and records B release-unfinished on %s', async fault => {
    jest.useFakeTimers();
    const worker = new TestWorker();
    const client = loadClient(worker);
    const importDataset = async (fileId: string) => {
      const promise = client.importNetlogDatasetInWorker(new File([], `${fileId}.json`), { fileId });
      const request: WorkerRequest = worker.postMessage.mock.calls[worker.postMessage.mock.calls.length - 1][0];
      worker.emit({ type: 'success', id: request.id, resultType: 'netlog-dataset', payload: { analysisId: fileId }, duration: 0 });
      await promise;
    };
    await importDataset('A');
    await importDataset('B');
    const releasing = client.releaseNetlogDatasetInWorker({ analysisId: 'B' }, { timeout: 10 });
    const rejected = (async () => { await expect(releasing).rejects.toThrow(); })();
    const release: WorkerRequest = worker.postMessage.mock.calls[worker.postMessage.mock.calls.length - 1][0];
    if (!release.context || !release.resource) throw new Error('Release owner missing');
    if (fault === 'failed-release') worker.emit({ type: 'error', id: release.id, error: 'injected failed release' });
    if (fault === 'inconsistent-ack') worker.emit({ type: 'success', id: release.id,
      resultType: 'netlog-dataset-release', payload: { released: true }, duration: 0,
      releaseAck: {
        contractVersion: RESOURCE_CONTRACT_VERSION, releaseId: release.id, resource: release.resource,
        observedBy: release.context.task, status: 'deferred', activeLeaseCount: 0, storeEntryPresent: true,
      },
    });
    jest.advanceTimersByTime(10);
    await rejected;
    expect(client.getWorkerResourceState('B')).toBe('release-unfinished');
    expect(client.getWorkerReleaseAck(release.id)).toBeUndefined();
    expect(client.getWorkerResourceState('A')).toBe('available');
    const query = client.queryNetlogEventsInWorker({ analysisId: 'A', page: 2 });
    const queryRequest: WorkerRequest = worker.postMessage.mock.calls[worker.postMessage.mock.calls.length - 1][0];
    worker.emit({ type: 'success', id: queryRequest.id, resultType: 'netlog-events-query',
      payload: { analysisId: 'A', rows: [{ eventId: 0 }] }, duration: 0 });
    await expect(query).resolves.toMatchObject({ rows: [{ eventId: 0 }] });
    if (fault === 'late-ack') worker.emit({ type: 'success', id: release.id, resultType: 'netlog-dataset-release',
      payload: { released: true }, duration: 0 });
    expect(client.getWorkerResourceState('B')).toBe(fault === 'late-ack' ? 'released' : 'release-unfinished');
    client.terminateWorker();
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(worker.postMessage.mock.calls.some(([request]) => request.type === 'cancel-task')).toBe(false);
  },
);

it('records natural missing-resource evidence as expired, never as a cancellation/release acknowledgement', async () => {
  const worker = new TestWorker();
  const client = loadClient(worker);
  const imported = client.importNetlogDatasetInWorker(new File([], 'a.json'));
  const request: WorkerRequest = worker.postMessage.mock.calls[0][0];
  worker.emit({ type: 'success', id: request.id, resultType: 'netlog-dataset', payload: { analysisId: 'A' }, duration: 0 });
  await imported;
  const query = client.queryNetlogEventsInWorker({ analysisId: 'A' });
  const queryRequest: WorkerRequest = worker.postMessage.mock.calls[1][0];
  worker.emit({ type: 'error', id: queryRequest.id, error: 'NetLog Dataset 已释放或不可用' });
  await expect(query).rejects.toThrow('不可用');
  expect(client.getWorkerResourceState('A')).toBe('expired');
  expect(client.getWorkerCancellationState(queryRequest.id)).toBeUndefined();
  expect(client.getWorkerReleaseAck(queryRequest.id)).toBeUndefined();
});

it('shares the heavy budget with Trace while A queries remain independent; queued Trace cancellation never terminates A', async () => {
  jest.useFakeTimers();
  const worker = new TestWorker();
  const client = loadClient(worker, scheduleAnalysisHeavyTask);
  const imported = client.importNetlogDatasetInWorker(new File([], 'a.json'));
  const aRequest: WorkerRequest = worker.postMessage.mock.calls[0][0];
  worker.emit({ type: 'success', id: aRequest.id, resultType: 'netlog-dataset', payload: { analysisId: 'A' }, duration: 0 });
  await imported;
  beginAnalysisWorkerTask('B');
  const b = client.parseHarInWorker('{}', undefined, { intakeTaskId: 'B', timeout: 10 });
  const rejected = (async () => { await expect(b).rejects.toThrow('Worker timeout'); })();
  const bRequest: WorkerRequest = worker.postMessage.mock.calls[1][0];
  const traceWorker = { postMessage: jest.fn(), terminate: jest.fn(), addEventListener: jest.fn(), removeEventListener: jest.fn() };
  const trace = createTraceWorkerTask(new File([], 'c.trace'), { hint: 'trace' }, () => traceWorker as unknown as Worker);
  expect(traceWorker.postMessage).not.toHaveBeenCalled();
  jest.advanceTimersByTime(10);
  await rejected;
  expect(traceWorker.postMessage).not.toHaveBeenCalled();
  const query = client.queryNetlogEventsInWorker({ analysisId: 'A' });
  const qRequest: WorkerRequest = worker.postMessage.mock.calls[worker.postMessage.mock.calls.length - 1][0];
  worker.emit({ type: 'success', id: qRequest.id, resultType: 'netlog-events-query', payload: { rows: [{ eventId: 0 }] }, duration: 0 });
  await expect(query).resolves.toMatchObject({ rows: [{ eventId: 0 }] });
  const traceRejected = (async () => { await expect(trace.promise).rejects.toThrow('已请求取消'); })();
  trace.cancel();
  await traceRejected;
  jest.advanceTimersByTime(50);
  await trace.done;
  expect(traceWorker.terminate).toHaveBeenCalledTimes(1);
  expect(worker.terminate).not.toHaveBeenCalled();
  const cancel: WorkerRequest = worker.postMessage.mock.calls.find(([request]) => request.type === 'cancel-task')?.[0];
  worker.emit({ type: 'cancelled', id: cancel.id, taskId: bRequest.id,
    stopEvidence: { outcome: 'stopped', workStopped: true, readerState: 'closed' } });
  expect(client.getWorkerResourceState('A')).toBe('available');
});
