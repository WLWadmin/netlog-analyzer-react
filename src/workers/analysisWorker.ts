/**
 * Analysis Web Worker
 * 在独立线程中执行 JSON.parse + 解析逻辑，避免阻塞主线程 UI
 *
 * CRA 5 + webpack 5 支持 new Worker(new URL(..., import.meta.url)) 语法
 */

import { parseLog } from '../parsers/netlog/parser';
import { fatalFileQuality, FileQualityError, parseNetlogJson } from '../parsers/shared/fileQuality';
import { createNetlogStreamingAnalyzer } from '../parsers/netlog/streamingAnalyzer';
import { parseLogFile } from '../logParser';
import { parseHarInput } from '../utils/parseHarInput';
import { getStructureOverview, getValueByPath, searchJsonPaths } from '../parsers/shared/rawJsonPath';
import {
  RAW_EVIDENCE_SEARCH_MAX_DEPTH,
  RAW_EVIDENCE_SEARCH_MAX_RESULTS,
  RAW_EVIDENCE_STRUCTURE_OVERVIEW_MAX_DEPTH,
  RAW_EVIDENCE_VALUE_PREVIEW_MAX_CHARS,
  WORKER_RAW_DATA_MAX_ITEMS,
} from '../constants/analysisThresholds';
import type { WorkerRequest, WorkerResponse, WorkerSuccessResponse, WorkerReplacementReceipt } from './protocols';
import { RESOURCE_CONTRACT_VERSION, isWorkerTaskContext, sameWorkerTask } from './protocols';
import type { WorkerResourceRef, WorkerTaskContext, WorkerReleaseAck } from './protocols';
import type { WorkerResourceLease } from './protocols';
import { createRawDataStore } from './rawDataStore';
import { createNetworkResourceBudget, estimateNetworkGraph, networkTaskPeak, NETWORK_BUDGET_POLICY } from './networkResourceBudget';
import { createNetlogDatasetStore } from './netlogDatasetStore';
import { workerResultResources } from './workerResultResources';
import { MAX_ANALYSIS_HEAVY_WAITING } from './analysisWorkerRegistry';
import { isReplacementIntent, sameReplacementIntent } from './rawReplacementGuards';
import { buildNetlogCompactEventIndex, readNetlogEventDetail } from './netlogDatasetIndexer';
import { queryNetlogEvents, queryNetlogEventsWithRawSearch } from './netlogDatasetQuery';
import { buildNetlogSourceChainDetailView, buildNetlogSourceChainView } from './netlogSourceChainView';
import { buildNetlogRawEvidenceStructureView, getNetlogRawEvidenceMetadataValue, queryNetlogRawEvidenceEvents } from './netlogRawEvidenceView';
import { scanNetlogEventJson, type NetlogStreamScanMeta } from './netlogStreamScanner';
import { extractTopLevelNumericField } from './netlogEventJsonProbe';
import { LIGHTWEIGHT_COUNT_EVENT_NAMES } from './netlogLightweightEvents';
import { buildNetlogTimelineView } from './netlogTimelineView';
import { pageNetlogState } from './netlogStatePaging';
import {
  buildAnalysisProgress,
  type AnalysisProgress,
} from '../upload/analysisProgress';
import {
  isFileStreamParseSession,
  type FileParserId,
} from '../upload/fileFormatTypes';

const ctx: Worker = self as any;

// Worker 内缓存解析后的 rawData，避免 raw 搜索时反复 structured clone 大 JSON
const rawDataStore = createRawDataStore({ maxItems: NETWORK_BUDGET_POLICY.capacityBytes === null
  ? WORKER_RAW_DATA_MAX_ITEMS : NETWORK_BUDGET_POLICY.maxRawItems });
const netlogDatasetStore = createNetlogDatasetStore();
const networkBudget = createNetworkResourceBudget(NETWORK_BUDGET_POLICY);
const budgetCosts = new Map<string, { resources: Array<{ id: string; bytes: number }>; reportBytes: number }>();
const budgetReleaseAcks = new Map<string, WorkerReleaseAck>();

function isNetworkHeavy(msg: WorkerRequest): boolean {
  return ['parse-har', 'parse-netlog', 'parse-large-netlog-file', 'import-netlog-dataset'].includes(msg.type);
}

function reserveNetworkTask(msg: WorkerRequest): void {
  if (!isNetworkHeavy(msg) || !msg.context) return;
  if (!msg.replacement && (msg.type === 'parse-har' || msg.type === 'parse-netlog')
    && rawDataStore.size() >= (NETWORK_BUDGET_POLICY.capacityBytes === null
      ? WORKER_RAW_DATA_MAX_ITEMS : NETWORK_BUDGET_POLICY.maxRawItems)) {
    throw new Error('resource-stop：原始证据驻留上限已满，请先释放不再使用的文件；原证据已保留');
  }
  const payload = msg.payload;
  if (NETWORK_BUDGET_POLICY.capacityBytes !== null && isFileStreamParseSession(payload)
    && payload.container === 'gzip') throw new Error('resource-stop：解压峰值尚未标定，原证据已保留');
  const file = payload instanceof File ? payload
    : payload && typeof payload === 'object' && 'file' in payload && payload.file instanceof File ? payload.file : undefined;
  const inputBytes = file?.size ?? (typeof payload === 'string' ? payload.length * 2 : estimateNetworkGraph(payload));
  networkBudget.reserve(msg.context, networkTaskPeak(NETWORK_BUDGET_POLICY, inputBytes,
    msg.type === 'import-netlog-dataset' || msg.type === 'parse-large-netlog-file'));
}

function priceNetworkResult(response: WorkerSuccessResponse, raw?: unknown): void {
  if (!taskContexts.has(response.id)) return;
  const refs = workerResultResources(response);
  const resources: Array<{ id: string; bytes: number }> = [];
  if (refs.rawDataId) resources.push({ id: refs.rawDataId,
    bytes: estimateNetworkGraph(raw ?? rawDataStore.get(refs.rawDataId)) });
  if (refs.analysisId) resources.push({ id: refs.analysisId,
    bytes: estimateNetworkGraph(netlogDatasetStore.get(refs.analysisId)) });
  const reportBytes = estimateNetworkGraph(response.payload, response.events, response.datasetMeta);
  const cost = resources.reduce((n, item) => n + item.bytes, reportBytes);
  // Worker output and its main-thread clone overlap until task-settled.
  networkBudget.check(response.id, cost + reportBytes + NETWORK_BUDGET_POLICY.workspaceFloorBytes);
  budgetCosts.set(response.id, { resources, reportBytes });
}

interface ActiveTask {
  controller: AbortController;
  done: Promise<void>;
  finish: () => void;
  cancellations: Promise<void>[];
  readerState: 'closed' | 'not-applicable' | 'open' | 'unconfirmed';
}
const activeTasks = new Map<string, ActiveTask>();
const terminalTasks = new Map<string, ActiveTask['readerState']>();
const taskContexts = new Map<string, WorkerTaskContext>();
const resourceOwners = new Map<string, WorkerResourceRef>();
const rawResourceKinds = new Map<string, 'har' | 'netlog'>();
const taskResources = new Map<string, WorkerResourceRef[]>();
const releaseRequests = new Map<string, NonNullable<WorkerRequest['releaseRequest']>>();
const activeLeases = new Map<string, WorkerResourceLease[]>();
let workerIdentity: WorkerTaskContext['task'] | undefined;
const fileGenerations = new Map<string, { revision: number; generation: number }>();
let heavyRunning = false;
const heavyQueue = new Map<string, { id: string; start: () => void }>();
const parseReplacements = new Map<string, NonNullable<WorkerRequest['replacement']>>();
let replacement: {
  receipt: WorkerReplacementReceipt;
  raw?: unknown;
  rawDataId?: string;
  finish: () => void;
  accepted: boolean;
} | undefined;

function rawPresent(id: string): boolean {
  try { rawDataStore.get(id); return true; } catch { return false; }
}

function parseResourceRefs(response: WorkerSuccessResponse, context: WorkerTaskContext): WorkerResourceRef[] {
  const refs = workerResultResources(response);
  const owner = { ...context.task, ownerKind: 'file-revision' as const };
  return [
    ...(refs.analysisId ? [{ kind: 'dataset' as const, resourceId: refs.analysisId, analysisId: refs.analysisId, owner }] : []),
    ...(refs.rawDataId ? [{ kind: 'raw-store' as const, resourceId: refs.rawDataId, rawDataId: refs.rawDataId, owner }] : []),
  ];
}

/** Hold one parser candidate outside the two resident raw slots until App acceptance.
 * Awaiting this gate retains real heavy admission while light evidence RPCs remain free.
 */
async function publishParseResult(response: WorkerSuccessResponse, raw?: unknown): Promise<void> {
  try { priceNetworkResult(response, raw); }
  catch (error) {
    const refs = workerResultResources(response);
    if (refs.rawDataId && !parseReplacements.has(response.id)) rawDataStore.release(refs.rawDataId);
    if (refs.analysisId) netlogDatasetStore.release(refs.analysisId);
    throw error;
  }
  const intent = parseReplacements.get(response.id);
  const context = taskContexts.get(response.id);
  if (!intent || !context) { sendResponse(response); return; }
  throwIfCancelled(response.id);
  if (replacement && !replacement.accepted) throw new Error('resource-stop：上一替换事务尚未确认');
  const resources = parseResourceRefs(response, context);
  let finish: () => void = () => undefined;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const candidate = {
    receipt: { transaction: context, intent, candidateId: response.rawDataId ?? `candidate-${response.id}`,
      state: 'prepared' as WorkerReplacementReceipt['state'], resources: [],
      oldEntryPresent: rawPresent(intent.target.resourceId) },
    raw, rawDataId: response.rawDataId, finish, accepted: false,
  };
  replacement = candidate;
  const task = activeTasks.get(response.id);
  const abort = () => {
    if (candidate.receipt.state !== 'prepared') return;
    for (const resource of resources) {
      if (resource.kind === 'dataset') netlogDatasetStore.release(resource.resourceId);
    }
    // Private candidates were never resident owners. Stop ACKs must not advertise
    // their reserved IDs as live resources or schedule a second, invalid release.
    taskResources.delete(response.id);
    candidate.raw = undefined;
    candidate.receipt = { ...candidate.receipt, state: 'discarded',
      oldEntryPresent: rawPresent(intent.target.resourceId) };
    candidate.accepted = true;
    finish();
  };
  task?.controller.signal.addEventListener('abort', abort, { once: true });
  sendResponse({ ...response, replacement: candidate.receipt });
  await done;
  task?.controller.signal.removeEventListener('abort', abort);
  if (candidate.receipt.state !== 'committed') return;
  // The terminal receipt contains only resource identities; raw/results are not a history cache.
}

function handleReplacementControl(msg: Extract<WorkerRequest, { type: 'raw-replacement-control' }>): void {
  const payload = msg.payload;
  if (!payload || !isWorkerTaskContext(payload.transaction) || !isReplacementIntent(payload.intent)
    || typeof payload.candidateId !== 'string'
    || !contextEpochMatches(payload.intent.target, payload.transaction)
    || !['commit', 'inspect', 'accept'].includes(payload.action)) return;
  const candidate = replacement;
  const matches = candidate && sameWorkerTask(candidate.receipt.transaction.task, payload.transaction.task)
    && candidate.receipt.transaction.generation === payload.transaction.generation
    && sameReplacementIntent(candidate.receipt.intent, payload.intent)
    && candidate.receipt.candidateId === payload.candidateId;
  if (!matches || !candidate) {
    ctx.postMessage({ type: 'raw-replacement-receipt', id: msg.id, receipt: {
      transaction: payload.transaction, intent: payload.intent, candidateId: payload.candidateId,
      state: 'unknown', resources: [], oldEntryPresent: rawPresent(payload.intent.target.resourceId),
    } } satisfies WorkerResponse);
    return;
  }
  if (payload.action === 'commit' && candidate.receipt.state === 'prepared') {
    const target = resourceOwners.get(payload.intent.target.resourceId);
    const task = activeTasks.get(payload.transaction.task.taskId);
    const current = fileGenerations.get(payload.transaction.task.fileId);
    if (!target || !sameWorkerTask(target.owner, payload.intent.target.owner)
      || !rawPresent(target.resourceId) || !task || task.controller.signal.aborted
      || current?.revision !== payload.transaction.task.revision
      || current.generation !== payload.transaction.generation) {
      candidate.receipt = { ...candidate.receipt, state: 'rejected',
        oldEntryPresent: rawPresent(payload.intent.target.resourceId) };
      for (const resource of taskResources.get(payload.transaction.task.taskId) ?? []) {
        if (resource.kind === 'dataset') netlogDatasetStore.release(resource.resourceId);
      }
      taskResources.delete(payload.transaction.task.taskId);
    } else {
      // No await between target validation, slot exchange and terminal recording.
      if (candidate.rawDataId) rawDataStore.replace(target.resourceId, candidate.rawDataId, candidate.raw);
      else rawDataStore.release(target.resourceId); // Large NetLog retains its existing Dataset path.
      resourceOwners.delete(target.resourceId);
      const resources = taskResources.get(payload.transaction.task.taskId) ?? [];
      for (const resource of resources) resourceOwners.set(resource.resourceId, resource);
      if (candidate.rawDataId) rawResourceKinds.set(candidate.rawDataId, payload.intent.kind);
      candidate.receipt = { ...candidate.receipt, state: 'committed', resources, oldEntryPresent: false };
      const cost = budgetCosts.get(payload.transaction.task.taskId);
      if (cost) networkBudget.commit(payload.transaction.task.taskId, cost.resources, cost.reportBytes);
      networkBudget.requestRelease(target.resourceId);
    }
    candidate.raw = undefined;
    candidate.finish();
  }
  if (payload.action === 'accept' && candidate.receipt.state !== 'prepared') {
    candidate.accepted = true;
    if (candidate.receipt.state === 'committed') networkBudget.confirmRelease(payload.intent.target.resourceId);
  }
  ctx.postMessage({ type: 'raw-replacement-receipt', id: msg.id, receipt: candidate.receipt,
    budget: networkBudget.snapshot() } satisfies WorkerResponse);
}

function isHeavyRequest(msg: WorkerRequest): boolean {
  return msg.type.startsWith('parse-') || msg.type === 'import-netlog-dataset';
}

/** Mirror host admission defensively; light evidence queries do not join this queue. */
async function acquireHeavySlot(msg: WorkerRequest, task: ActiveTask): Promise<void> {
  if (!heavyRunning) {
    heavyRunning = true;
    return;
  }
  const key = msg.context?.task.fileId ?? msg.id;
  if (!heavyQueue.has(key) && heavyQueue.size >= MAX_ANALYSIS_HEAVY_WAITING) {
    throw new Error('resource-stop：重解析等候队列已满');
  }
  sendProgress(msg.id, '正在排队，等待当前重解析结束');
  await new Promise<void>(resolve => {
    const previous = heavyQueue.get(key);
    if (previous) activeTasks.get(previous.id)?.controller.abort();
    const abort = () => {
      if (heavyQueue.get(key)?.id === msg.id) heavyQueue.delete(key);
      resolve();
    };
    task.controller.signal.addEventListener('abort', abort, { once: true });
    heavyQueue.set(key, { id: msg.id, start: () => {
      task.controller.signal.removeEventListener('abort', abort);
      resolve();
    } });
  });
  throwIfCancelled(msg.id);
}

function returnHeavySlot(): void {
  const next = heavyQueue.entries().next().value;
  if (next) {
    heavyQueue.delete(next[0]);
    next[1].start();
  } else heavyRunning = false;
}

function sendResponse(response: Exclude<WorkerResponse, { type: 'raw-replacement-receipt' }>) {
  if (activeTasks.get(response.id)?.controller.signal.aborted) {
    if (response.type === 'success') {
      const { analysisId, rawDataId } = workerResultResources(response);
      if (analysisId) netlogDatasetStore.release(analysisId);
      if (rawDataId) rawDataStore.release(rawDataId);
    }
    // No clone was sent, so there is no main-thread report charge to settle.
    return;
  }
  const context = taskContexts.get(response.id);
  if (context) response.context = context;
  if (response.type === 'error' && context) response.producedResources = {
    contractVersion: RESOURCE_CONTRACT_VERSION, producer: context.task,
    resources: taskResources.get(response.id) ?? [],
  };
  if (response.type === 'success' && context) {
    if (['har', 'netlog', 'netlog-dataset'].includes(response.resultType)) {
      try {
        if (!budgetCosts.has(response.id)) priceNetworkResult(response);
        const cost = budgetCosts.get(response.id);
        if (cost) response.budgetReportBytes = cost.reportBytes;
        if (cost && response.replacement?.state !== 'prepared') {
          networkBudget.commit(response.id, cost.resources, cost.reportBytes);
        } else if (cost) {
          networkBudget.publishReport(response.id, cost.reportBytes);
        }
        response.budget = networkBudget.snapshot();
      } catch (error) {
        const refs = workerResultResources(response);
        if (refs.rawDataId && !response.replacement) rawDataStore.release(refs.rawDataId);
        if (refs.analysisId) netlogDatasetStore.release(refs.analysisId);
        throw error;
      }
    }
    response.borrowedInputs = activeLeases.get(response.id) ?? [];
    const refs = workerResultResources(response);
    const resources: WorkerResourceRef[] = [];
    const owner = { ...context.task, ownerKind: 'file-revision' as const };
    if (refs.analysisId) resources.push({
      kind: 'dataset', resourceId: refs.analysisId, analysisId: refs.analysisId, owner,
    });
    if (refs.rawDataId) resources.push({
      kind: 'raw-store', resourceId: refs.rawDataId, rawDataId: refs.rawDataId, owner,
    });
    if (response.replacement?.state !== 'prepared') {
      for (const resource of resources) resourceOwners.set(resource.resourceId, resource);
      if (refs.rawDataId && (response.resultType === 'har' || response.resultType === 'netlog')) {
        rawResourceKinds.set(refs.rawDataId, response.resultType);
      }
    }
    if (resources.length) taskResources.set(response.id, resources);
    response.producedResources = { contractVersion: RESOURCE_CONTRACT_VERSION,
      producer: context.task, resources: response.replacement?.state === 'prepared' ? [] : resources };
    const release = releaseRequests.get(response.id);
    if (release) {
      const resource = release.resource;
      const activeLeaseCount = resource.kind === 'dataset'
        ? netlogDatasetStore.activeLeaseCount(resource.resourceId) : 0;
      const storeEntryPresent = resource.kind === 'dataset'
        ? Boolean(netlogDatasetStore.get(resource.resourceId)) || netlogDatasetStore.isReleaseRequested(resource.resourceId)
        : (() => { try { rawDataStore.get(resource.resourceId); return true; } catch { return false; } })();
      const observation = { contractVersion: RESOURCE_CONTRACT_VERSION, releaseId: release.releaseId,
        resource, observedBy: { workerId: context.task.workerId, workerEpoch: context.task.workerEpoch } };
      if (activeLeaseCount > 0 && storeEntryPresent) response.releaseAck = {
        ...observation, status: 'deferred', activeLeaseCount, storeEntryPresent: true,
      };
      else if (!storeEntryPresent) response.releaseAck = {
        ...observation,
        status: response.payload && typeof response.payload === 'object' && 'released' in response.payload
          && response.payload.released ? 'released' : 'already-released',
        activeLeaseCount: 0, readerState: 'not-applicable', storeEntryPresent: false,
      };
      networkBudget.requestRelease(resource.resourceId);
      if (response.releaseAck) budgetReleaseAcks.set(release.releaseId, response.releaseAck);
    }
  }
  if (response.type === 'success' && context) response.budget = networkBudget.snapshot();
  ctx.postMessage(response);
}

function sendError(id: string, error: unknown) {
  sendResponse({
    type: 'error', id,
    error: error instanceof Error ? error.message : String(error),
    ...(error instanceof FileQualityError ? { qualityReport: error.qualityReport } : {}),
  });
}

function throwIfCancelled(id: string) {
  if (activeTasks.get(id)?.controller.signal.aborted) throw new Error('Worker task cancelled');
}

/** Wake a blocked read on cancellation without changing the indexer/scanner semantics.
 * Zero prefetch preserves their chunk-at-a-time memory boundary.
 */
function taskStream(id: string, source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const task = activeTasks.get(id);
  if (!task) return source;
  const reader = source.getReader();
  task.readerState = 'open';
  let lastYield = performance.now();
  let cancellation: Promise<void> | undefined;
  const unlock = () => {
    task.controller.signal.removeEventListener('abort', abort);
    reader.releaseLock();
  };
  const cancel = (reason: unknown) => {
    if (!cancellation) {
      cancellation = reader.cancel(reason).then(() => {
        task.readerState = 'closed';
      }, () => {
        // A failed reader cancellation is not proof that reading has stopped.
        task.readerState = 'unconfirmed';
      }).finally(unlock);
      task.cancellations.push(cancellation);
    }
    return cancellation;
  };
  let abort: () => void;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        const error = new Error('Worker task cancelled');
        controller.error(error);
        void cancel(error);
      };
      task.controller.signal.addEventListener('abort', abort, { once: true });
      if (task.controller.signal.aborted) abort();
    },
    async pull(controller) {
      try {
        // Ready chunks can otherwise form an uninterrupted microtask chain:
        // yield periodically so the Worker can receive cancel-task messages.
        if (performance.now() - lastYield >= 16) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          lastYield = performance.now();
        }
        if (task.controller.signal.aborted) return;
        const { done, value } = await reader.read();
        if (task.controller.signal.aborted) return;
        if (done) {
          task.readerState = 'closed';
          unlock();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        controller.error(error);
        await cancel(error);
      }
    },
    cancel,
  }, { highWaterMark: 0 });
}

function sendProgress(id: string, phase: string, percent?: number) {
  sendResponse({ type: 'progress', id, phase, percent });
}

function sendStructuredProgress(
  id: string,
  startedAt: number,
  progress: Omit<AnalysisProgress, 'taskId' | 'startedAt' | 'updatedAt'>,
) {
  const structured = buildAnalysisProgress({
    ...progress,
    taskId: id,
    startedAt,
    updatedAt: performance.now(),
  });
  sendResponse({
    type: 'progress',
    id,
    phase: structured.label,
    progress: structured,
  });
}

function recordProgress(
  id: string,
  startedAt: number,
  parserId: FileParserId,
  label: string,
  completed: number,
  total: number,
  unit: 'events' | 'requests' | 'lines',
) {
  sendStructuredProgress(id, startedAt, {
    parserId,
    phase: 'scanning-records',
    label,
    mode: 'determinate',
    completed,
    total,
    unit,
    phaseIndex: 2,
    phaseCount: 5,
  });
}

function logLargeNetlogDebug(id: string, event: string, details?: Record<string, unknown>) {
  console.info('[netlog-large]', { taskId: id, event, ...(details || {}) });
}

function countObjectKeys(value: unknown): number {
  return value && typeof value === 'object' ? Object.keys(value as Record<string, unknown>).length : 0;
}

function extractEventTypeId(eventJson: string): number | undefined {
  return extractTopLevelNumericField(eventJson, 'type');
}

function buildLightweightTypeSet(constants: any): Set<number> {
  const ids = new Set<number>();
  const eventTypes = constants?.logEventTypes || constants?.eventTypes || {};
  if (!eventTypes || typeof eventTypes !== 'object') return ids;
  for (const [key, value] of Object.entries(eventTypes as Record<string, unknown>)) {
    if (LIGHTWEIGHT_COUNT_EVENT_NAMES.has(key) && typeof value === 'number') {
      ids.add(value);
    } else if (typeof value === 'string' && LIGHTWEIGHT_COUNT_EVENT_NAMES.has(value) && /^\d+$/.test(key)) {
      ids.add(Number(key));
    }
  }
  return ids;
}

function buildEventNameMap(constants: any): Record<number, string> {
  const eventTypes = constants?.logEventTypes || constants?.eventTypes || {};
  const result: Record<number, string> = {};
  if (!eventTypes || typeof eventTypes !== 'object') return result;
  for (const [key, value] of Object.entries(eventTypes as Record<string, unknown>)) {
    if (typeof value === 'number') result[value] = key;
    else if (typeof value === 'string' && /^\d+$/.test(key)) result[Number(key)] = value;
  }
  return result;
}

const SAMPLE_EVENT_NAMES = new Set([
  'HOST_RESOLVER_MANAGER_CACHE_HIT',
  'HOST_RESOLVER_DNS_TASK_EXTRACTION_RESULTS',
  'SOCKET_CONNECT',
  'UDP_CONNECT',
  'HTTP_TRANSACTION_READ_RESPONSE_HEADERS',
]);

function createSampleCollector() {
  const samples: Record<string, string[]> = {};
  return {
    maybeCollect(eventName: string | undefined, eventJson: string) {
      if (!eventName || !SAMPLE_EVENT_NAMES.has(eventName)) return;
      const list = samples[eventName] || [];
      if (list.length >= 2) return;
      list.push(eventJson.length > 3000 ? `${eventJson.slice(0, 3000)}...(truncated)` : eventJson);
      samples[eventName] = list;
    },
    getSamples() {
      return samples;
    },
  };
}

function getStoredRawData(id: string): unknown {
  return rawDataStore.get(id);
}

async function readWorkerFileText(payload: unknown, id: string): Promise<unknown> {
  const stream = isFileStreamParseSession(payload) ? payload.stream
    : payload instanceof File && payload.stream ? payload.stream() : undefined;
  if (stream) {
    const reader = taskStream(id, stream).getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let bytesRead = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytesRead += value.byteLength;
        networkBudget.check(id, networkTaskPeak(NETWORK_BUDGET_POLICY, bytesRead, false));
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      throwIfCancelled(id);
      return chunks.join('');
    } finally {
      reader.releaseLock();
    }
  }
  return payload instanceof File ? payload.text() : payload;
}

function readHarResponseBody(rawData: unknown, entryId: number) {
  if (!Number.isInteger(entryId) || entryId < 0) {
    throw new Error('HAR response body entryId 无效');
  }
  const entries = (rawData as any)?.log?.entries;
  if (!Array.isArray(entries)) {
    throw new Error('HAR 原始数据已不可用或结构无效');
  }
  if (entryId >= entries.length) {
    throw new Error('HAR response body entryId 越界');
  }
  const content = entries[entryId]?.response?.content;
  const text = content?.text;
  if (text === undefined || text === null) {
    return {
      state: 'absent' as const,
      text: '',
      encoding: '',
      mimeType: content?.mimeType ? String(content.mimeType) : '',
      originalLength: 0,
    };
  }
  const bodyText = String(text);
  return {
    state: 'available' as const,
    text: bodyText,
    encoding: content?.encoding ? String(content.encoding) : '',
    mimeType: content?.mimeType ? String(content.mimeType) : '',
    originalLength: bodyText.length,
  };
}

function stringifyPreview(value: unknown, maxChars: number): { text: string; truncated: boolean } {
  const text = typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}\n...(内容过长已截断)`, truncated: true };
}

function normalizeLargeNetlogPayload(payload: File | {
  file: File;
  stream?: ReadableStream<Uint8Array>;
  debug?: boolean;
  singleScanDataset?: boolean;
}) {
  if (payload instanceof File) return {
    file: payload,
    stream: undefined,
    debug: false,
    singleScanDataset: false,
  };
  return {
    file: payload.file,
    stream: payload.stream,
    debug: Boolean(payload.debug),
    singleScanDataset: Boolean(payload.singleScanDataset),
  };
}

async function parseLargeNetlogFile(payload: File | {
  file: File;
  stream?: ReadableStream<Uint8Array>;
  debug?: boolean;
  singleScanDataset?: boolean;
}, id: string, start: number) {
  const { file, stream, debug, singleScanDataset } = normalizeLargeNetlogPayload(payload);
  if (!file.stream) {
    throw new Error('当前浏览器不支持大文件流式读取，请升级 Chrome/Edge 后重试');
  }
  const inputStream = taskStream(id, stream ?? file.stream());

  logLargeNetlogDebug(id, 'worker:start', {
    fileName: file.name,
    fileSize: file.size,
    fileType: file.type,
    hasStream: Boolean(file.stream),
    singleScanDataset,
  });
  if (singleScanDataset) {
    sendStructuredProgress(id, start, {
      parserId: 'chromium-netlog@1',
      phase: 'scanning-records',
      label: '正在单次扫描 NetLog',
      mode: 'determinate',
      completed: 0,
      total: file.size,
      unit: 'bytes',
      phaseIndex: 2,
      phaseCount: 5,
    });
    const analyzer = createNetlogStreamingAnalyzer();
    const { index: eventIndex, parseSkipStats, endpointEvidence, dataLoaded, dnsState, proxyState, quicState, http2State, socketsState, cacheState, altSvcState, streamPoolState, reportingState, timelineState, modulesState, prerenderState } = await buildNetlogCompactEventIndex(file, {
      beforeAllocate: bytes => networkBudget.allocate(id, bytes),
      stream: inputStream,
      onTopLevelField: (key, value) => analyzer.applyMetadata({ [key]: value }),
      onEvent: (event, trace) => analyzer.accept(event, trace.eventId, trace.eventRoot),
      onProgress: (bytesRead, eventCount) => {
        sendStructuredProgress(id, start, {
          parserId: 'chromium-netlog@1',
          phase: 'scanning-records',
          label: `正在扫描 NetLog，已识别 ${eventCount.toLocaleString()} 个事件`,
          mode: 'determinate',
          completed: bytesRead,
          total: file.size,
          unit: 'bytes',
          phaseIndex: 2,
          phaseCount: 5,
        });
      },
    });
    throwIfCancelled(id);
    sendStructuredProgress(id, start, {
      parserId: 'chromium-netlog@1',
      phase: 'building-facts',
      label: '正在生成 NetLog 诊断事实',
      mode: 'indeterminate',
      phaseIndex: 3,
      phaseCount: 5,
    });
    const { result, eventsPreview, meta } = analyzer.finish();
    if (result.qualityReport) result.qualityReport.scope = 'records';
    // Dataset indexing counts every event, including socket events handled by
    // early reducers without full summary object parsing.
    result.totalEvents = eventIndex.count;
    result.largeFileMode = {
      enabled: true,
      fileSize: file.size,
      bytesRead: file.size,
      parsedEvents: eventIndex.count,
      skippedEvents: meta.skippedEvents,
      truncatedEventsPreview: meta.truncatedEventsPreview,
      reachedEventsEnd: true,
    };
    const datasetMeta = {
      ...netlogDatasetStore.importFile(file, eventIndex, endpointEvidence, dataLoaded, dnsState, proxyState, quicState, http2State, socketsState, cacheState, altSvcState, streamPoolState, reportingState, timelineState, modulesState, prerenderState),
      parseSkipStats,
      socketLazyParamsStats: socketsState.lazyParamsStats,
    };
    const duration = performance.now() - start;
    logLargeNetlogDebug(id, 'worker:single-scan-success', {
      duration,
      analysisId: datasetMeta.analysisId,
      datasetEventCount: datasetMeta.eventCount,
      dnsAnswerCount: endpointEvidence.dnsAnswers.length,
      endpointEvidenceCount: endpointEvidence.failedOrSlowIps.length,
      ...parseSkipStats,
    });
    await publishParseResult({
      type: 'success',
      id,
      resultType: 'netlog',
      payload: result,
      events: eventsPreview,
      datasetMeta,
      duration,
    });
    return;
  }
  sendStructuredProgress(id, start, {
    parserId: 'chromium-netlog@1',
    phase: 'scanning-records',
    label: '正在启动 NetLog 流式扫描',
    mode: 'determinate',
    completed: 0,
    total: file.size,
    unit: 'bytes',
    phaseIndex: 2,
    phaseCount: 5,
  });
  const analyzer = createNetlogStreamingAnalyzer();
  const topLevelMetaStats = {
    constantsEventTypes: 0,
    constantsSourceTypes: 0,
    hasPolledData: false,
    hasSystemInfo: false,
  };
  let lightweightTypeIds = new Set<number>();
  let eventNameById: Record<number, string> = {};
  const sampleCollector = debug ? createSampleCollector() : null;
  const scanMeta: NetlogStreamScanMeta = {
    bytesRead: 0,
    parsedEvents: 0,
    skippedEvents: 0,
    reachedEventsEnd: false,
  };
  let lastProgressAt = 0;

  for await (const eventJson of scanNetlogEventJson(inputStream, scanMeta, {
    fileSize: file.size,
    onDebug: (event, details) => logLargeNetlogDebug(id, event, details),
    onTopLevelField: (key, valueJson) => {
      try {
        const value = JSON.parse(valueJson);
        analyzer.applyMetadata({ [key]: value });
        if (key === 'constants') {
          topLevelMetaStats.constantsEventTypes = countObjectKeys(value?.logEventTypes || value?.eventTypes);
          topLevelMetaStats.constantsSourceTypes = countObjectKeys(value?.logSourceType || value?.sourceTypes);
          lightweightTypeIds = buildLightweightTypeSet(value);
          eventNameById = buildEventNameMap(value);
        } else if (key === 'polledData') {
          topLevelMetaStats.hasPolledData = true;
        } else if (key === 'systemInfo') {
          topLevelMetaStats.hasSystemInfo = true;
        }
        logLargeNetlogDebug(id, 'worker:top-level-field-applied', {
          key,
          valueLength: valueJson.length,
          ...topLevelMetaStats,
          lightweightTypeIds: lightweightTypeIds.size,
        });
      } catch (err) {
        if (err instanceof SyntaxError) throw fatalFileQuality('netlog', 'syntax', `$.${key}`);
        throw err;
      }
    },
    onProgress: (bytesRead) => {
      const now = performance.now();
      if (now - lastProgressAt < 250) return;
      lastProgressAt = now;
      sendStructuredProgress(id, start, {
        parserId: 'chromium-netlog@1',
        phase: 'scanning-records',
        label: `正在扫描 NetLog，已识别 ${scanMeta.parsedEvents.toLocaleString()} 个事件`,
        mode: 'determinate',
        completed: Math.min(bytesRead, file.size),
        total: file.size,
        unit: 'bytes',
        phaseIndex: 2,
        phaseCount: 5,
      });
    },
  })) {
    const eventTypeId = extractEventTypeId(eventJson);
    sampleCollector?.maybeCollect(eventTypeId !== undefined ? eventNameById[eventTypeId] : undefined, eventJson);
    analyzer.accept(parseNetlogJson(eventJson), scanMeta.parsedEvents - 1, scanMeta.eventRoot);
  }

  sendStructuredProgress(id, start, {
    parserId: 'chromium-netlog@1',
    phase: 'building-facts',
    label: '正在生成 NetLog 诊断事实',
    mode: 'indeterminate',
    phaseIndex: 3,
    phaseCount: 5,
  });
  const { result, eventsPreview, meta } = analyzer.finish(scanMeta.reachedEventsEnd && scanMeta.skippedEvents === 0);
  logLargeNetlogDebug(id, 'worker:finish-scan', {
    bytesRead: scanMeta.bytesRead,
    fileSize: file.size,
    parsedEvents: meta.parsedEvents,
    skippedEvents: scanMeta.skippedEvents + meta.skippedEvents,
    reachedEventsEnd: scanMeta.reachedEventsEnd,
    eventsPreview: eventsPreview.length,
    dnsRecords: result.dnsRecords.length,
    dnsServers: result.dnsServers.length,
    urlRequests: result.urlRequests.length,
    failedDomains: result.failedDomains.length,
    unknownEventTypes: meta.unknownEventTypes.length,
    unknownSourceTypes: meta.unknownSourceTypes.length,
    fullyParsedEvents: meta.fullyParsedEvents,
    lightweightCountedEvents: meta.lightweightCountedEvents,
    lightweightEventTypes: meta.lightweightEventTypes.slice(0, 10),
    ...topLevelMetaStats,
    lightweightTypeIds: lightweightTypeIds.size,
  });
  console.info('[netlog-large-summary]', JSON.stringify({
    taskId: id,
    fileName: file.name,
    fileSize: file.size,
    bytesRead: scanMeta.bytesRead,
    parsedEvents: meta.parsedEvents,
    skippedEvents: scanMeta.skippedEvents + meta.skippedEvents,
    reachedEventsEnd: scanMeta.reachedEventsEnd,
    durationMs: performance.now() - start,
    eventsPreview: eventsPreview.length,
    dnsRecords: result.dnsRecords.length,
    dnsServers: result.dnsServers.length,
    urlRequests: result.urlRequests.length,
    failedDomains: result.failedDomains.length,
    unknownEventTypes: meta.unknownEventTypes.slice(0, 50),
    unknownEventTypeCount: meta.unknownEventTypes.length,
    unknownSourceTypes: meta.unknownSourceTypes.slice(0, 50),
    unknownSourceTypeCount: meta.unknownSourceTypes.length,
    fullyParsedEvents: meta.fullyParsedEvents,
    lightweightCountedEvents: meta.lightweightCountedEvents,
    lightweightEventTypes: meta.lightweightEventTypes,
    ...topLevelMetaStats,
    lightweightTypeIds: lightweightTypeIds.size,
    diagnostics: meta.diagnostics,
  }));
  const samples = sampleCollector?.getSamples() || {};
  if (Object.keys(samples).length > 0) {
    console.info('[netlog-large-samples]', JSON.stringify({
      taskId: id,
      samples,
    }));
  }
  result.largeFileMode = {
    enabled: true,
    fileSize: file.size,
    bytesRead: scanMeta.bytesRead,
    parsedEvents: meta.parsedEvents,
    skippedEvents: scanMeta.skippedEvents + meta.skippedEvents,
    truncatedEventsPreview: meta.truncatedEventsPreview,
    reachedEventsEnd: scanMeta.reachedEventsEnd,
  };
  const duration = performance.now() - start;
  logLargeNetlogDebug(id, 'worker:success', { duration });
  await publishParseResult({
    type: 'success',
    id,
    resultType: 'netlog',
    payload: result,
    events: eventsPreview,
    duration,
  });
}

function compactSearchMatchValue(value: unknown): unknown {
  if (Array.isArray(value)) return `Array(${value.length})`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>);
    return `{${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', ...' : ''}}`;
  }
  return value;
}

ctx.addEventListener('message', async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (msg.type === 'network-budget-control') {
    const context = msg.context;
    if (!isWorkerTaskContext(context)) return;
    if (msg.payload.action === 'report-released') {
      const original = taskContexts.get(msg.payload.taskId);
      if (original && sameWorkerTask(original.task, context.task)
        && original.generation === context.generation) networkBudget.releaseReport(msg.payload.taskId);
    } else {
      const ack = budgetReleaseAcks.get(msg.payload.releaseId);
      if (ack && ack.resource.resourceId === msg.payload.resourceId
        && sameWorkerTask(ack.resource.owner, context.task)
        && (ack.status === 'released' || ack.status === 'already-released')) {
        networkBudget.confirmRelease(msg.payload.resourceId);
        budgetReleaseAcks.delete(msg.payload.releaseId);
      }
    }
    return;
  }
  if (msg.type === 'raw-replacement-control') { handleReplacementControl(msg); return; }
  if (msg.context !== undefined) {
    if (!isWorkerTaskContext(msg.context)) {
      sendError(msg.id, new Error('Worker 身份包络无效'));
      return;
    }
    if (workerIdentity && (workerIdentity.workerId !== msg.context.task.workerId
      || workerIdentity.workerEpoch !== msg.context.task.workerEpoch)) {
      sendError(msg.id, new Error('Worker epoch-mismatch'));
      return;
    }
    workerIdentity = msg.context.task;
    // A cancel control channel carries the target identity, not its own RPC id.
    if (msg.type !== 'cancel-task' && msg.context.task.taskId !== msg.id) {
      sendError(msg.id, new Error('Worker task identity mismatch'));
      return;
    }
    taskContexts.set(msg.id, msg.context);
    if (isHeavyRequest(msg)) {
      const previous = fileGenerations.get(msg.context.task.fileId);
      if (previous && (msg.context.task.revision < previous.revision
        || (msg.context.task.revision === previous.revision && msg.context.generation < previous.generation))) {
        sendError(msg.id, new Error('旧文件 revision/generation 请求已拒绝'));
        return;
      }
      fileGenerations.set(msg.context.task.fileId, {
        revision: msg.context.task.revision, generation: msg.context.generation,
      });
    }
  }
  if (msg.type === 'cancel-task') {
    const task = activeTasks.get(msg.payload.taskId);
    const terminal = terminalTasks.get(msg.payload.taskId);
    const target = taskContexts.get(msg.payload.taskId);
    if (msg.context && (!target || !sameWorkerTask(msg.context.task, target.task)
      || msg.context.generation !== target.generation)) {
      sendError(msg.id, new Error('取消未完成：owner/task/generation 不匹配'));
      return;
    }
    if (!task && terminal === undefined) {
      sendError(msg.id, new Error('取消未完成：目标任务不存在，无法确认停止'));
      return;
    }
    const wasQueued = Array.from(heavyQueue.values()).some(item => item.id === msg.payload.taskId);
    task?.controller.abort();
    await task?.done;
    const readerState = task?.readerState ?? terminal;
    if (readerState !== 'closed' && readerState !== 'not-applicable') {
      sendError(msg.id, new Error('取消未完成：读取器关闭尚未确认'));
      return;
    }
    sendResponse({
      type: 'cancelled', id: msg.id, taskId: msg.payload.taskId,
      stopEvidence: { outcome: wasQueued ? 'not-started' : task ? 'stopped' : 'already-terminal', workStopped: true, readerState },
      ...(target ? { ack: {
        contractVersion: RESOURCE_CONTRACT_VERSION, cancelId: msg.id, target: target.task,
        outcome: wasQueued ? 'not-started' : task ? 'stopped' : 'already-terminal',
        workStopped: true, readerState,
        producedResources: { contractVersion: RESOURCE_CONTRACT_VERSION, producer: target.task,
          resources: taskResources.get(msg.payload.taskId) ?? [] },
      } } : {}),
    });
    return;
  }
  let finish: () => void = () => undefined;
  const task: ActiveTask = {
    controller: new AbortController(),
    done: new Promise<void>(resolve => { finish = resolve; }),
    finish: () => finish(),
    cancellations: [],
    readerState: 'not-applicable',
  };
  activeTasks.set(msg.id, task);
  const start = performance.now();
  let returnDatasetLease: (() => void) | undefined;
  let ownsHeavySlot = false;

  try {
    if (msg.networkBudget?.version === 'har-netlog-budget-v1') {
      networkBudget.setExternalReportBytes(msg.networkBudget.externalReportBytes);
    }
    if (msg.replacement) {
      const intent = msg.replacement;
      if (!isReplacementIntent(intent)) throw new Error('替换意图无效');
      const target = resourceOwners.get(intent.target.resourceId);
      const formatMatches = intent.kind === 'har' ? msg.type === 'parse-har'
        : msg.type === 'parse-netlog' || msg.type === 'parse-large-netlog-file';
      if (!target || !formatMatches || rawResourceKinds.get(target.resourceId) !== intent.kind
        || !sameWorkerTask(target.owner, intent.target.owner)
        || !contextEpochMatches(target, msg.context) || !rawPresent(target.resourceId)
        || msg.context?.task.fileId === target.owner.fileId
        || (replacement && !replacement.accepted)) {
        throw new Error('resource-stop：替换目标不匹配或上一事务尚未确认');
      }
      parseReplacements.set(msg.id, intent);
    }
    if (isHeavyRequest(msg)) {
      await acquireHeavySlot(msg, task);
      ownsHeavySlot = true;
      throwIfCancelled(msg.id);
      reserveNetworkTask(msg);
    }
    if (msg.releaseRequest) {
      const release = msg.releaseRequest;
      const stored = resourceOwners.get(release.resource.resourceId);
      const epochMatches = contextEpochMatches(release.resource, msg.context);
      if (release.contractVersion !== RESOURCE_CONTRACT_VERSION || release.releaseId !== msg.id
        || !stored || !sameWorkerTask(stored.owner, release.resource.owner)
        || !sameWorkerTask(stored.owner, release.requestedBy) || !epochMatches
        || !resourcePayloadMatches(msg, release.resource)) {
        const ack: WorkerReleaseAck = {
          contractVersion: RESOURCE_CONTRACT_VERSION, releaseId: release.releaseId,
          resource: release.resource,
          observedBy: { workerId: workerIdentity?.workerId ?? '', workerEpoch: workerIdentity?.workerEpoch ?? 1 },
          status: 'rejected', reason: epochMatches ? 'owner-mismatch' : 'epoch-mismatch',
        };
        sendResponse({ type: 'error', id: msg.id, error: `释放未完成：${ack.reason}`, releaseAck: ack });
        return;
      }
      releaseRequests.set(msg.id, release);
    }
    if (msg.resource) {
      const stored = resourceOwners.get(msg.resource.resourceId);
      const current = msg.context && fileGenerations.get(msg.context.task.fileId);
      const releasing = msg.type === 'release-netlog-dataset' || msg.type === 'release-raw-data';
      if (!stored || !sameWorkerTask(stored.owner, msg.resource.owner)
        || stored.kind !== msg.resource.kind
        || !resourcePayloadMatches(msg, msg.resource)
        || (msg.context && (msg.context.task.fileId !== stored.owner.fileId
          || msg.context.task.revision !== stored.owner.revision))) {
        throw new Error('资源 owner-mismatch；旧引用不能用于当前文件');
      }
      if (!releasing && msg.context && current && (current.revision !== msg.context.task.revision
        || current.generation !== msg.context.generation)) throw new Error('旧文件 revision/generation 已失效');
    }
    if ((msg.type.startsWith('get-netlog-') || msg.type.startsWith('query-netlog-'))
      && msg.payload && typeof msg.payload === 'object'
      && 'analysisId' in msg.payload && typeof msg.payload.analysisId === 'string') {
      returnDatasetLease = netlogDatasetStore.borrow(msg.payload.analysisId, msg.id);
      if (!returnDatasetLease) throw new Error('NetLog Dataset 已释放、正在释放或不可用');
      if (msg.context && msg.resource) {
        const lease = msg.borrowedInputs?.[0];
        if (!lease || msg.borrowedInputs?.length !== 1 || lease.contractVersion !== RESOURCE_CONTRACT_VERSION
          || lease.state !== 'active' || !sameWorkerTask(lease.borrower, msg.context.task)
          || lease.resource.resourceId !== msg.resource.resourceId
          || !sameWorkerTask(lease.resource.owner, msg.resource.owner)) throw new Error('Dataset lease identity mismatch');
        activeLeases.set(msg.id, [lease]);
      }
    }
    switch (msg.type) {
      case 'parse-netlog': {
        sendStructuredProgress(msg.id, start, {
          parserId: 'chromium-netlog@1',
          phase: 'parsing-structure',
          label: '正在解析 NetLog JSON 结构',
          mode: 'indeterminate',
          phaseIndex: 1,
          phaseCount: 5,
        });
        const netlogPayload = await readWorkerFileText(msg.payload, msg.id);
        throwIfCancelled(msg.id);
        const rawData = typeof netlogPayload === 'string'
          ? parseNetlogJson(netlogPayload)
          : netlogPayload;
        const { events, result } = parseLog(rawData, (completed, total) => {
          recordProgress(
            msg.id,
            start,
            'chromium-netlog@1',
            '正在扫描 NetLog 事件',
            completed,
            total,
            'events',
          );
        });
        sendStructuredProgress(msg.id, start, {
          parserId: 'chromium-netlog@1',
          phase: 'preparing-result',
          label: '正在准备 NetLog 结果',
          mode: 'indeterminate',
          phaseIndex: 4,
          phaseCount: 5,
        });
        const rawDataId = msg.replacement ? rawDataStore.reserveId('netlog')
          : rawDataStore.keep('netlog', rawData, Boolean(msg.context));
        const duration = performance.now() - start;
        await publishParseResult({
          type: 'success',
          id: msg.id,
          resultType: 'netlog',
          payload: result,
          events,
          rawDataId,
          duration,
        }, rawData);
        break;
      }

      case 'parse-large-netlog-file': {
        await parseLargeNetlogFile(msg.payload, msg.id, start);
        break;
      }

      case 'parse-har': {
        sendStructuredProgress(msg.id, start, {
          parserId: 'har@1',
          phase: 'parsing-structure',
          label: '正在解析 HAR JSON 结构',
          mode: 'indeterminate',
          phaseIndex: 1,
          phaseCount: 5,
        });
        const harPayload = await readWorkerFileText(msg.payload, msg.id);
        throwIfCancelled(msg.id);
        const { result: harResult, rawData } = parseHarInput(harPayload, msg.repairInfo, (completed, total) => {
          recordProgress(
            msg.id,
            start,
            'har@1',
            '正在扫描 HAR 请求',
            completed,
            total,
            'requests',
          );
        });
        sendStructuredProgress(msg.id, start, {
          parserId: 'har@1',
          phase: 'preparing-result',
          label: '正在准备 HAR 结果',
          mode: 'indeterminate',
          phaseIndex: 4,
          phaseCount: 5,
        });
        const rawDataId = msg.replacement ? rawDataStore.reserveId('har')
          : rawDataStore.keep('har', rawData, Boolean(msg.context));
        const duration = performance.now() - start;
        await publishParseResult({
          type: 'success',
          id: msg.id,
          resultType: 'har',
          payload: harResult,
          rawDataId,
          duration,
        }, rawData);
        break;
      }

      case 'parse-log': {
        sendStructuredProgress(msg.id, start, {
          parserId: 'go-service-log@1',
          phase: 'parsing-structure',
          label: '正在解析日志结构',
          mode: 'indeterminate',
          phaseIndex: 1,
          phaseCount: 5,
        });
        const logPayload = await readWorkerFileText(msg.payload, msg.id);
        throwIfCancelled(msg.id);
        if (typeof logPayload !== 'string') {
          throw new Error('Log 文件内容必须是文本');
        }
        const logResult = parseLogFile(logPayload, (completed, total) => {
          recordProgress(
            msg.id,
            start,
            'go-service-log@1',
            '正在扫描日志行',
            completed,
            total,
            'lines',
          );
        });
        sendStructuredProgress(msg.id, start, {
          parserId: 'go-service-log@1',
          phase: 'preparing-result',
          label: '正在准备日志结果',
          mode: 'indeterminate',
          phaseIndex: 4,
          phaseCount: 5,
        });
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'log',
          payload: logResult,
          duration,
        });
        break;
      }

      case 'search-raw-json': {
        const query = msg.payload?.query || '';
        sendProgress(msg.id, '正在搜索原始 JSON...', 10);
        const rawData = getStoredRawData(msg.payload.rawDataId);
        const matches = searchJsonPaths(
          rawData,
          query,
          msg.payload?.maxResults ?? RAW_EVIDENCE_SEARCH_MAX_RESULTS,
          msg.payload?.maxDepth ?? RAW_EVIDENCE_SEARCH_MAX_DEPTH
        ).map(match => ({
          ...match,
          value: compactSearchMatchValue(match.value),
        }));
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'raw-search',
          payload: matches,
          duration,
        });
        break;
      }

      case 'get-netlog-source-chain': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.eventIndex) throw new Error(`NetLog Dataset Source Chain 不存在：${msg.payload.analysisId}`);
        const payload = buildNetlogSourceChainView(dataset.eventIndex);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-source-chain',
          payload,
          duration,
        });
        break;
      }

      case 'get-netlog-source-chain-detail': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.eventIndex) throw new Error(`NetLog Dataset Source Chain detail 不存在：${msg.payload.analysisId}`);
        const payload = buildNetlogSourceChainDetailView(
          msg.payload.analysisId,
          dataset.eventIndex,
          msg.payload.sourceId,
          msg.payload.page,
          msg.payload.pageSize
        );
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-source-chain-detail',
          payload,
          duration,
        });
        break;
      }

      case 'get-netlog-raw-evidence-structure': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.eventIndex || !dataset.dataLoaded) throw new Error(`NetLog Dataset Raw Evidence 不存在：${msg.payload.analysisId}`);
        const payload = buildNetlogRawEvidenceStructureView(dataset.dataLoaded, dataset.eventIndex);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-raw-evidence-structure',
          payload,
          duration,
        });
        break;
      }

      case 'query-netlog-raw-evidence-events': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.eventIndex) throw new Error(`NetLog Dataset Raw Evidence events 不存在：${msg.payload.analysisId}`);
        const payload = queryNetlogRawEvidenceEvents(msg.payload.analysisId, dataset.eventIndex, msg.payload.page, msg.payload.pageSize);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-raw-evidence-events',
          payload,
          duration,
        });
        break;
      }

      case 'get-netlog-raw-evidence-metadata': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.eventIndex) throw new Error(`NetLog Dataset Raw Evidence metadata 不存在：${msg.payload.analysisId}`);
        const payload = await getNetlogRawEvidenceMetadataValue(dataset.file, dataset.eventIndex, msg.payload.key);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-raw-evidence-metadata',
          payload,
          duration,
        });
        break;
      }

      case 'get-raw-structure': {
        sendProgress(msg.id, '正在读取原始 JSON 结构...', 10);
        const rawData = getStoredRawData(msg.payload.rawDataId);
        const structure = getStructureOverview(
          rawData,
          msg.payload.maxDepth ?? RAW_EVIDENCE_STRUCTURE_OVERVIEW_MAX_DEPTH
        );
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'raw-structure',
          payload: structure,
          duration,
        });
        break;
      }

      case 'get-raw-value': {
        sendProgress(msg.id, '正在读取原始 JSON 字段...', 10);
        const rawData = getStoredRawData(msg.payload.rawDataId);
        const value = getValueByPath(rawData, msg.payload.path);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'raw-value',
          payload: stringifyPreview(
            value,
            msg.payload.maxChars ?? RAW_EVIDENCE_VALUE_PREVIEW_MAX_CHARS
          ),
          duration,
        });
        break;
      }

      case 'get-har-response-body': {
        sendProgress(msg.id, '正在读取 HAR 响应体...', 10);
        const rawData = getStoredRawData(msg.payload.rawDataId);
        const payload = readHarResponseBody(rawData, msg.payload.entryId);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'har-response-body',
          payload,
          duration,
        });
        break;
      }

      case 'release-raw-data': {
        if (!msg.payload?.rawDataId && !msg.payload?.all) throw new Error('释放目标 rawDataId 缺失');
        let released = false;
        if (msg.payload?.all) {
          throw new Error('共享 Worker 不支持全局释放；请指定目标 rawDataId');
        } else if (msg.payload?.rawDataId) {
          released = rawDataStore.release(msg.payload.rawDataId);
        }
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'raw-release',
          payload: {
            released,
            rawDataId: msg.payload?.rawDataId,
            all: Boolean(msg.payload?.all),
            remaining: rawDataStore.size(),
          },
          duration,
        });
        break;
      }

      case 'import-netlog-dataset': {
        logLargeNetlogDebug(msg.id, 'dataset-index:start', {
          fileName: msg.payload.file?.name,
          fileSize: msg.payload.file?.size,
          fileType: msg.payload.file?.type || 'application/json',
        });
        try {
          const { index: eventIndex, parseSkipStats, endpointEvidence, dataLoaded, dnsState, proxyState, quicState, http2State, socketsState, cacheState, altSvcState, streamPoolState, reportingState, timelineState, modulesState, prerenderState } = await buildNetlogCompactEventIndex(msg.payload.file, {
            beforeAllocate: bytes => networkBudget.allocate(msg.id, bytes),
            stream: taskStream(msg.id, msg.payload.file.stream()),
          });
          throwIfCancelled(msg.id);
          const meta = {
            ...netlogDatasetStore.importFile(msg.payload.file, eventIndex, endpointEvidence, dataLoaded, dnsState, proxyState, quicState, http2State, socketsState, cacheState, altSvcState, streamPoolState, reportingState, timelineState, modulesState, prerenderState),
            parseSkipStats,
            socketLazyParamsStats: socketsState.lazyParamsStats,
          };
          const duration = performance.now() - start;
          const endpointEvidenceCount = endpointEvidence.failedOrSlowIps.length;
          const endpointRowCount = endpointEvidence.cipSipRows.length;
          logLargeNetlogDebug(msg.id, 'dataset-index:endpoint-evidence-summary', {
            endpointEvidenceCount,
            endpointRowCount,
            dnsAnswerCount: endpointEvidence.dnsAnswers.length,
            dnsServerCount: endpointEvidence.dnsServers.length,
            copyableIpCount: endpointEvidence.copyableIps.length,
          });
          logLargeNetlogDebug(msg.id, 'dataset-index:finish', {
            analysisId: meta.analysisId,
            indexBuildMs: duration,
            eventCount: meta.eventCount,
            endpointEvidenceCount,
            endpointRowCount,
            dnsStateCacheCount: dnsState.hostResolverCache.length,
            dnsStateTaskCount: dnsState.taskResults.length,
            ...parseSkipStats,
          });
          sendResponse({
            type: 'success',
            id: msg.id,
            resultType: 'netlog-dataset',
            payload: meta,
            duration,
          });
        } catch (err) {
          const duration = performance.now() - start;
          logLargeNetlogDebug(msg.id, 'dataset-index:error', {
            indexBuildMs: duration,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
        break;
      }

      case 'get-netlog-data-loaded': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.dataLoaded) throw new Error(`NetLog Dataset data loaded view 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-data-loaded',
          payload: dataset.dataLoaded,
          duration,
        });
        break;
      }

      case 'get-netlog-dns-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.dnsState) throw new Error(`NetLog Dataset DNS state 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-dns-state',
          payload: pageNetlogState(dataset.dnsState, msg.payload.statePage),
          duration,
        });
        break;
      }

      case 'get-netlog-proxy-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.proxyState) throw new Error(`NetLog Dataset Proxy state 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-proxy-state',
          payload: pageNetlogState(dataset.proxyState, msg.payload.statePage),
          duration,
        });
        break;
      }

      case 'get-netlog-quic-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.quicState) throw new Error(`NetLog Dataset QUIC state 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-quic-state',
          payload: pageNetlogState(dataset.quicState, msg.payload.statePage),
          duration,
        });
        break;
      }

      case 'get-netlog-http2-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.http2State) throw new Error(`NetLog Dataset HTTP/2 state 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-http2-state',
          payload: pageNetlogState(dataset.http2State, msg.payload.statePage),
          duration,
        });
        break;
      }

      case 'get-netlog-sockets-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.socketsState) throw new Error(`NetLog Dataset Sockets state 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-sockets-state',
          payload: pageNetlogState(dataset.socketsState, msg.payload.statePage),
          duration,
        });
        break;
      }

      case 'get-netlog-cache-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.cacheState) throw new Error(`NetLog Dataset Cache state 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-cache-state',
          payload: pageNetlogState(dataset.cacheState, msg.payload.statePage),
          duration,
        });
        break;
      }

      case 'get-netlog-alt-svc-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.altSvcState) throw new Error(`NetLog Dataset Alt-Svc state 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-alt-svc-state',
          payload: pageNetlogState(dataset.altSvcState, msg.payload.statePage),
          duration,
        });
        break;
      }

      case 'get-netlog-reporting-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset) throw new Error(`NetLog Dataset 不存在：${msg.payload.analysisId}`);
        if (!dataset.reportingState) throw new Error('当前 Dataset 未生成 Reporting State');
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-reporting-state',
          payload: pageNetlogState(dataset.reportingState, msg.payload.statePage),
          duration: performance.now() - start,
        });
        break;
      }
      case 'get-netlog-timeline-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.timelineState) throw new Error(`NetLog Dataset Timeline state 不存在：${msg.payload.analysisId}`);
        const needsQuery = msg.payload.range || msg.payload.sourcePage || msg.payload.errorPage;
        if (needsQuery && !dataset.eventIndex) throw new Error('完整事件索引不可用');
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-timeline-state',
          payload: needsQuery && dataset.eventIndex
            ? buildNetlogTimelineView(dataset.eventIndex, msg.payload, dataset.timelineState)
            : dataset.timelineState,
          duration: performance.now() - start,
        });
        break;
      }
      case 'get-netlog-modules-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.modulesState) throw new Error(`NetLog Dataset Modules state 不存在：${msg.payload.analysisId}`);
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-modules-state',
          payload: pageNetlogState(dataset.modulesState, msg.payload.statePage),
          duration: performance.now() - start,
        });
        break;
      }
      case 'get-netlog-prerender-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.prerenderState) throw new Error(`NetLog Dataset Prerender state 不存在：${msg.payload.analysisId}`);
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-prerender-state',
          payload: pageNetlogState(dataset.prerenderState, msg.payload.statePage),
          duration: performance.now() - start,
        });
        break;
      }
      case 'get-netlog-stream-pool-state': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.streamPoolState) throw new Error(`NetLog Dataset StreamPool state 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-stream-pool-state',
          payload: pageNetlogState(dataset.streamPoolState, msg.payload.statePage),
          duration,
        });
        break;
      }

      case 'query-netlog-events': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.eventIndex) throw new Error(`NetLog Dataset 不存在或未完成索引：${msg.payload.analysisId}`);
        const payload = msg.payload.searchText?.trim()
          ? await queryNetlogEventsWithRawSearch(dataset.file, dataset.eventIndex, msg.payload, task.controller.signal)
          : queryNetlogEvents(dataset.eventIndex, msg.payload);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-events-query',
          payload,
          duration,
        });
        break;
      }

      case 'get-netlog-event-detail': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.eventIndex) throw new Error(`NetLog Dataset 不存在或未完成索引：${msg.payload.analysisId}`);
        const detail = await readNetlogEventDetail(dataset.file, dataset.eventIndex, msg.payload.eventId);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-event-detail',
          payload: detail,
          duration,
        });
        break;
      }

      case 'get-netlog-endpoint-evidence': {
        const dataset = netlogDatasetStore.get(msg.payload.analysisId);
        if (!dataset?.endpointEvidence) throw new Error(`NetLog Dataset endpoint evidence 不存在：${msg.payload.analysisId}`);
        const duration = performance.now() - start;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-endpoint-evidence',
          payload: dataset.endpointEvidence,
          duration,
        });
        break;
      }

      case 'release-netlog-dataset': {
        if (!msg.payload?.analysisId && !msg.payload?.all) throw new Error('释放目标 analysisId 缺失');
        let released = false;
        if (msg.payload?.all) {
          throw new Error('共享 Worker 不支持全局释放；请指定目标 analysisId');
        } else if (msg.payload?.analysisId) {
          released = netlogDatasetStore.release(msg.payload.analysisId);
        }
        const duration = performance.now() - start;
        const analysisId = msg.payload?.analysisId;
        const activeLeaseCount = analysisId ? netlogDatasetStore.activeLeaseCount(analysisId) : 0;
        sendResponse({
          type: 'success',
          id: msg.id,
          resultType: 'netlog-dataset-release',
          payload: {
            released,
            analysisId: msg.payload?.analysisId,
            all: Boolean(msg.payload?.all),
            remaining: netlogDatasetStore.size(),
            status: activeLeaseCount > 0 ? 'deferred' : released ? 'released' : 'already-released',
            activeLeaseCount,
            storeEntryPresent: analysisId
              ? Boolean(netlogDatasetStore.get(analysisId)) || netlogDatasetStore.isReleaseRequested(analysisId)
              : false,
          },
          duration,
        });
        break;
      }

      default:
        throw new Error('Unknown Worker message type');
    }
  } catch (err) {
    sendError(msg.id, err);
  } finally {
    parseReplacements.delete(msg.id);
    await Promise.all(task.cancellations);
    returnDatasetLease?.();
    for (const lease of activeLeases.get(msg.id) ?? []) {
      lease.state = 'returned';
      if (msg.context) ctx.postMessage({ type: 'lease-returned', id: msg.id, context: msg.context, lease } satisfies WorkerResponse);
    }
    activeLeases.delete(msg.id);
    networkBudget.settled(msg.id, task.readerState);
    budgetCosts.delete(msg.id);
    activeTasks.delete(msg.id);
    terminalTasks.set(msg.id, task.readerState);
    task.finish();
    if (isHeavyRequest(msg) && msg.context) ctx.postMessage({
      type: 'task-settled', id: msg.id, context: msg.context,
      readerState: task.readerState === 'open' ? 'unconfirmed' : task.readerState,
      budget: networkBudget.snapshot(),
    } satisfies WorkerResponse);
    if (ownsHeavySlot) returnHeavySlot();
    if (!isHeavyRequest(msg)) {
      terminalTasks.delete(msg.id);
      taskContexts.delete(msg.id);
      releaseRequests.delete(msg.id);
    }
  }
});

function contextEpochMatches(resource: WorkerResourceRef, context: WorkerTaskContext | undefined): boolean {
  return Boolean(context && context.task.workerId === resource.owner.workerId
    && context.task.workerEpoch === resource.owner.workerEpoch);
}

function resourcePayloadMatches(msg: WorkerRequest, resource: WorkerResourceRef): boolean {
  if (!msg.payload || typeof msg.payload !== 'object') return false;
  return resource.kind === 'dataset'
    ? 'analysisId' in msg.payload && msg.payload.analysisId === resource.analysisId
    : 'rawDataId' in msg.payload && msg.payload.rawDataId === resource.rawDataId;
}
