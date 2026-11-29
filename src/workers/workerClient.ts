/**
 * Worker Client - 主线程端封装
 * 提供 Promise-based API 调用 Worker，支持进度回调和超时
 */

import { FileQualityError } from '../parsers/shared/fileQuality';
import type {
  GetNetlogDnsStateRequest,
  GetNetlogProxyStateRequest,
  GetNetlogQuicStateRequest,
  GetNetlogHttp2StateRequest,
  GetNetlogSocketsStateRequest,
  GetNetlogCacheStateRequest,
  GetNetlogAltSvcStateRequest,
  GetNetlogStreamPoolStateRequest,
  GetNetlogReportingStateRequest,
  GetNetlogModulesStateRequest,
  GetNetlogPrerenderStateRequest,
  NetlogDatasetImportResult,
  NetlogDatasetReleaseResult,
  HarResponseBodyPayload,
  QueryNetlogEventsRequest,
  RawReleaseResult,
  WorkerRequest,
  WorkerResponse,
  WorkerSuccessResponse,
} from './protocols';
import type { QueryNetlogEventsResult } from './netlogDatasetQuery';
import type { AnalysisResult, ParsedEvent } from '../parsers/netlog/parser';
import type { HarAnalysisResult } from '../harParser';
import type { LogAnalysisResult } from '../logParser';
import type { DnsIpEvidenceSummary } from '../diagnosis/ipEvidence';
import type { DataLoadedView, DnsStateView, ProxyStateView, QuicStateView, Http2StateView, SocketsStateView, CacheStateView, AltSvcStateView, StreamPoolStateView, ReportingStateView, TimelineStateView, ModulesStateView, PrerenderStateView, NetlogSourceChainDetailView, NetlogSourceChainView, NetlogRawEvidenceMetadataValueView, NetlogRawEvidenceStructureView } from './netlogDatasetViews';
import type { JsonPathMatch, StructureNode } from '../parsers/shared/rawJsonPath';
import type { AnalysisProgress } from '../upload/analysisProgress';
import {
  isFileStreamParseSession,
  type FileStreamParseSession,
} from '../upload/fileFormatTypes';
import {
  RAW_EVIDENCE_SEARCH_MAX_DEPTH,
  RAW_EVIDENCE_SEARCH_MAX_RESULTS,
  RAW_EVIDENCE_STRUCTURE_OVERVIEW_MAX_DEPTH,
  RAW_EVIDENCE_VALUE_PREVIEW_MAX_CHARS,
} from '../constants/analysisThresholds';
import { isAnalysisWorkerTaskCancelled, registerAnalysisWorkerCancellation, scheduleAnalysisHeavyTask, trackAnalysisIntakeTicket } from './analysisWorkerRegistry';
import type { AnalysisHeavyTicket } from './analysisWorkerRegistry';
import { workerResultResources } from './workerResultResources';
import { RESOURCE_CONTRACT_VERSION, isWorkerTaskContext, sameWorkerTask, releaseAckConfirmsObservation, isWorkerProducedResources, isWorkerResourceRef } from './protocols';
import type { WorkerTaskContext, WorkerResourceRef, WorkerReleaseAck, WorkerResourceLease,
  WorkerReplacementReceipt, WorkerReplacementIntent } from './protocols';
import { replacementReceiptMatches } from './rawReplacementGuards';
import { bindFileIdentity } from '../contexts/fileIdentity';
import type { NetworkBudgetSnapshot } from './networkResourceBudget';
import { registerNetworkReportBudget, releaseNetworkReportBudget } from './networkReportBudgetOwnership';

export interface WorkerClientOptions {
  /** Cancel only this RPC; borrowed resources remain owned by the file. */
  signal?: AbortSignal;
  /** Explicit App slot selection; never inferred from LRU order or source correlation. */
  replacement?: { kind: 'har' | 'netlog'; rawDataId: string };
  /** Upload identity, distinct from the internal RPC id. */
  intakeTaskId?: string;
  /** Optional explicit independent file identity; it never establishes a source relationship. */
  fileId?: string;
  revision?: number;
  generation?: number;
  /** Retry a deferred release using its original control-channel identity. */
  releaseId?: string;
  /** Existing separate Dataset indexing belongs to the already parsed File revision. */
  indexCurrentFileRevision?: boolean;
  onProgress?: (phase: string, percent?: number) => void;
  onStructuredProgress?: (progress: AnalysisProgress) => void;
  timeout?: number; // ms, default 60s
}

interface PendingTask {
  replacement?: WorkerReplacementIntent;
  requestType: WorkerRequest['type'];
  context: WorkerTaskContext;
  resource?: WorkerResourceRef;
  intakeTaskId?: string;
  resolve: (value: WorkerSuccessResponse) => void;
  reject: (reason: Error) => void;
  onProgress?: (phase: string, percent?: number) => void;
  onStructuredProgress?: (progress: AnalysisProgress) => void;
  timer?: ReturnType<typeof setTimeout>;
}

class WorkerDispatchError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Worker message could not be sent');
    this.name = 'WorkerDispatchError';
  }
}

export class WorkerCancellationError extends Error {
  constructor(message = '已请求取消；读取停止与资源释放仍需确认') {
    super(message);
    this.name = 'WorkerCancellationError';
  }
}

export class WorkerTimeoutError extends Error {
  constructor(timeout: number) {
    super(`Worker timeout after ${timeout}ms`);
    this.name = 'WorkerTimeoutError';
  }
}

export class WorkerResourceStopError extends Error {
  constructor(message: string) { super(message); this.name = 'WorkerResourceStopError'; }
}

let worker: Worker | null = null;
let taskCounter = 0;
let workerEpoch = 0;
const workerId = `analysis-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const fileIds = new WeakMap<File, string>();
const fileRevisions = new Map<string, number>();
const currentFileTasks = new Map<string, WorkerTaskContext>();
const rpcContexts = new Map<string, WorkerTaskContext>();
const resourceContexts = new Map<string, { resource: WorkerResourceRef; generation: number;
  committedReplacement?: { intent: WorkerReplacementIntent; candidateId: string };
  state: 'available' | 'release-unfinished' | 'released' | 'lost' | 'expired' }>();
const rawResourceKinds = new Map<string, 'har' | 'netlog'>();
const releaseAcks = new Map<string, WorkerReleaseAck>();
const rpcResources = new Map<string, WorkerResourceRef>();
const resultContexts = new WeakMap<object, { context: WorkerTaskContext; resourceIds: string[] }>();
const clientLeases = new Map<string, WorkerResourceLease>();
const budgetReports = new WeakMap<object, WorkerTaskContext>();
const deliveredBudgetTasks = new Set<string>();
const reportBudgetCharges = new Map<string, { epoch: number; bytes: number }>();
let networkBudgetSnapshot: NetworkBudgetSnapshot | undefined;

export function getNetworkBudgetSnapshot(): NetworkBudgetSnapshot | undefined {
  return networkBudgetSnapshot;
}

/** Call only after the owning main-thread report references have been removed.
 * Failed dispatch retains the charge; changing relationships is not disposal.
 */
export function releaseWorkerReportBudget(result: object): void {
  releaseNetworkReportBudget(result);
}

function retireReportBudget(result: object): void {
  const context = budgetReports.get(result);
  if (!context) return;
  if (!worker || context.task.workerEpoch !== workerEpoch) {
    reportBudgetCharges.delete(context.task.taskId);
    budgetReports.delete(result);
    return;
  }
  try {
    worker.postMessage({ type: 'network-budget-control', id: nextId(), context,
      payload: { action: 'report-released', taskId: context.task.taskId } } satisfies WorkerRequest);
    budgetReports.delete(result);
    reportBudgetCharges.delete(context.task.taskId);
  } catch { /* Unconfirmed cleanup remains charged in this Worker epoch. */ }
}

export function getWorkerLeaseState(leaseId: string): WorkerResourceLease['state'] | undefined {
  return clientLeases.get(leaseId)?.state;
}

/** Guard the existing expert/JSON/CSV export objects without copying their contents. */
export function assertWorkerResultCurrent(result: object): void {
  const binding = resultContexts.get(result);
  if (!binding) return; // Existing main-thread parses have no Worker dependency.
  if (binding.context.task.workerEpoch !== workerEpoch
    || fileRevisions.get(binding.context.task.fileId) !== binding.context.task.revision
    || currentFileTasks.get(binding.context.task.fileId)?.generation !== binding.context.generation
    || currentFileTasks.get(binding.context.task.fileId)?.task.taskId !== binding.context.task.taskId
    || binding.resourceIds.some(id => resourceContexts.get(id)?.state !== 'available')) {
    throw new Error('分析资源已失效或不属于当前文件，请重新解析后导出');
  }
}
const pendingTasks = new Map<string, PendingTask>();
const pendingCancellations = new Map<string, string>();
export type WorkerCancellationState = 'cancelling' | 'cancel-unfinished' | 'cancelled' | 'lost';
const cancellationStates = new Map<string, WorkerCancellationState>();
const residentResources = new Set<string>();
const cancellationTimers = new Map<string, ReturnType<typeof setTimeout>>();
const heavyTickets = new Map<string, AnalysisHeavyTicket>();
interface ReplacementOperation {
  receipt: WorkerReplacementReceipt;
  response: WorkerSuccessResponse;
  intakeTaskId?: string;
  phase: 'prepared' | 'committing' | 'terminal';
  accepted: boolean;
  settled: boolean;
}
const replacements = new Map<string, ReplacementOperation>();
const replacementResults = new WeakMap<object, ReplacementOperation>();
const replacementCalls = new Map<string, {
  operation: ReplacementOperation;
  resolve: (receipt: WorkerReplacementReceipt) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

function returnReplacementTicket(operation: ReplacementOperation): void {
  if (!operation.settled || !operation.accepted) return;
  const id = operation.receipt.transaction.task.taskId;
  heavyTickets.get(id)?.release();
  heavyTickets.delete(id);
  replacements.delete(id);
}

function replacementControl(operation: ReplacementOperation, action: 'commit' | 'inspect' | 'accept', timeout: number) {
  return new Promise<WorkerReplacementReceipt>((resolve, reject) => {
    if (!worker || operation.receipt.transaction.task.workerEpoch !== workerEpoch) {
      reject(new Error('替换 Worker 已 lost')); return;
    }
    const id = nextId();
    const timer = setTimeout(() => {
      replacementCalls.delete(id);
      reject(new WorkerTimeoutError(timeout));
    }, timeout);
    replacementCalls.set(id, { operation, resolve, reject, timer });
    try {
      worker.postMessage({ type: 'raw-replacement-control', id, payload: {
        action, transaction: operation.receipt.transaction, intent: operation.receipt.intent,
        candidateId: operation.receipt.candidateId,
      } } satisfies WorkerRequest);
    } catch (error) {
      clearTimeout(timer);
      replacementCalls.delete(id);
      reject(new WorkerDispatchError(error));
    }
  });
}

function activateReplacement(operation: ReplacementOperation, receipt: WorkerReplacementReceipt): void {
  operation.receipt = receipt;
  if (receipt.state !== 'committed') return;
  // Never register the candidate during preparation or expire another file's generation.
  const context = receipt.transaction;
  const previous = resourceContexts.get(receipt.intent.target.resourceId);
  if (previous) previous.state = 'expired';
  residentResources.delete(receipt.intent.target.resourceId);
  for (const resource of receipt.resources) {
    resourceContexts.set(resource.resourceId, { resource, generation: context.generation, state: 'available',
      committedReplacement: { intent: receipt.intent, candidateId: receipt.candidateId } });
    residentResources.add(resource.resourceId);
    if (resource.kind === 'raw-store') rawResourceKinds.set(resource.resourceId, receipt.intent.kind);
  }
  fileRevisions.set(context.task.fileId, context.task.revision);
  currentFileTasks.set(context.task.fileId, context);
  if (operation.response.payload && typeof operation.response.payload === 'object') {
    bindFileIdentity(operation.response.payload, { fileKey: context.task.fileId, fileRevision: context.task.revision });
    resultContexts.set(operation.response.payload, {
      context, resourceIds: receipt.resources.map(resource => resource.resourceId),
    });
  }
}

/** A lost/malformed commit ACK is not parse failure. Inspect the original transaction,
 * then resend that same permission once only if the Worker still reports prepared.
 */
export async function commitRawReplacementInWorker(
  result: object,
  options: { inspectOnly?: boolean; timeout?: number } = {},
): Promise<'committed' | 'rejected' | 'unconfirmed' | 'lost'> {
  const operation = replacementResults.get(result);
  if (!operation) return 'committed'; // Ordinary/main-thread parse retains its existing contract.
  const instanceLost = () => !worker || operation.receipt.transaction.task.workerEpoch !== workerEpoch;
  if (instanceLost()) return 'lost';
  const timeout = options.timeout ?? 60_000;
  const confirmRejection = async (): Promise<'rejected' | 'unconfirmed' | 'lost'> => {
    // A rejected commit proves preservation only with an observed old slot.
    // Also retry acceptance on a cached terminal: knowing the outcome alone
    // does not return the heavy ticket after an acceptance ACK was lost.
    if (!operation.receipt.oldEntryPresent) return 'unconfirmed';
    operation.phase = 'terminal';
    try {
      await acceptRawReplacementInWorker(result, timeout);
      return 'rejected';
    } catch {
      return instanceLost() ? 'lost' : 'unconfirmed';
    }
  };
  if (operation.receipt.state === 'discarded' || operation.receipt.state === 'rejected') return confirmRejection();
  if (operation.phase === 'terminal' && operation.receipt.state === 'committed') return 'committed';
  if (operation.phase === 'prepared' && operation.intakeTaskId
    && isAnalysisWorkerTaskCancelled(operation.intakeTaskId)) return 'rejected';
  operation.phase = 'committing';
  let receipt: WorkerReplacementReceipt;
  try {
    receipt = await replacementControl(operation, options.inspectOnly ? 'inspect' : 'commit', timeout);
  } catch {
    if (instanceLost()) return 'lost';
    if (options.inspectOnly) return 'unconfirmed';
    try { receipt = await replacementControl(operation, 'inspect', timeout); }
    catch { return instanceLost() ? 'lost' : 'unconfirmed'; }
  }
  if (receipt.state === 'prepared') {
    try { receipt = await replacementControl(operation, 'commit', timeout); }
    catch { return instanceLost() ? 'lost' : 'unconfirmed'; }
  }
  activateReplacement(operation, receipt);
  if (receipt.state === 'committed') {
    operation.phase = 'terminal';
    return 'committed';
  }
  if (receipt.state === 'rejected' || receipt.state === 'discarded') return confirmRejection();
  return 'unconfirmed';
}

/** Called after App publishes the confirmed result, not on a timeout or cancellation intent. */
export async function acceptRawReplacementInWorker(result: object, timeout = 60_000): Promise<void> {
  const operation = replacementResults.get(result);
  if (!operation || operation.accepted) return;
  const receipt = await replacementControl(operation, 'accept', timeout);
  if (receipt.state === 'prepared' || receipt.state === 'unknown') throw new Error('替换终态接收尚未确认');
  operation.accepted = true;
  returnReplacementTicket(operation);
}

/** Confirmation requires the canonical target identity and actual stop evidence. */
export function getWorkerCancellationState(taskId: string): WorkerCancellationState | undefined {
  return cancellationStates.get(taskId);
}

export function getWorkerResourceState(resourceId: string) {
  return resourceContexts.get(resourceId)?.state;
}

export function getWorkerReleaseAck(releaseId: string): WorkerReleaseAck | undefined {
  return releaseAcks.get(releaseId);
}

function requestCancellation(w: Worker, taskId: string): void {
  if (replacements.get(taskId)?.phase === 'committing'
    || replacements.get(taskId)?.receipt.state === 'committed') return;
  if (cancellationStates.has(taskId)) return;
  if (heavyTickets.get(taskId)?.cancelQueued()) {
    cancellationStates.set(taskId, 'cancelled'); // Local not-started proof; no Worker ACK is fabricated.
    heavyTickets.delete(taskId);
    return;
  }
  const cancelId = nextId();
  const target = rpcContexts.get(taskId);
  if (target) rpcContexts.set(cancelId, target);
  pendingCancellations.set(cancelId, taskId);
  cancellationStates.set(taskId, 'cancelling');
  cancellationTimers.set(taskId, setTimeout(() => {
    cancellationStates.set(taskId, 'cancel-unfinished');
    cancellationTimers.delete(taskId);
  }, 60_000));
  try {
    w.postMessage({ type: 'cancel-task', id: cancelId, context: rpcContexts.get(taskId),
      payload: { taskId } } satisfies WorkerRequest);
  } catch {
    cancellationStates.set(taskId, 'cancel-unfinished');
  }
}

/**
 * 获取或创建共享 Worker 实例
 * CRA 5 webpack 5 支持 new Worker(new URL(..., import.meta.url))
 */
function getWorker(): Worker {
  if (!worker) {
    workerEpoch += 1;
    worker = new Worker(new URL('./analysisWorker.ts', import.meta.url));
    const instance = worker;
    worker.addEventListener('message', event => {
      if (worker === instance) handleWorkerMessage(event);
    });
    worker.addEventListener('error', event => {
      if (worker === instance) handleWorkerError(event);
    });
  }
  return worker;
}

function handleWorkerMessage(event: MessageEvent<WorkerResponse>) {
  const msg = event.data;
  if (msg.type === 'raw-replacement-receipt') {
    const call = replacementCalls.get(msg.id);
    if (!call) return;
    const expected = call.operation.receipt;
    // Another operation's identity is not an ACK for this call. Keep its deadline.
    if (isWorkerTaskContext(msg.receipt?.transaction)
      && (!sameWorkerTask(msg.receipt.transaction.task, expected.transaction.task)
        || msg.receipt.transaction.generation !== expected.transaction.generation
        || msg.receipt.candidateId !== expected.candidateId)) return;
    const produced = workerResultResources(call.operation.response);
    const expectedIds = [produced.rawDataId, produced.analysisId].filter((id): id is string => !!id);
    if (!replacementReceiptMatches(msg.receipt, expected.transaction, expected.intent, expected.candidateId)
      || (msg.receipt.state === 'committed' && (
        msg.receipt.resources.length !== expectedIds.length
        || expectedIds.some(id => !msg.receipt.resources.some(resource => resource.resourceId === id))
        || (produced.rawDataId && !msg.receipt.resources.some(resource =>
          resource.kind === 'raw-store' && resource.rawDataId === produced.rawDataId))
        || (produced.analysisId && !msg.receipt.resources.some(resource =>
          resource.kind === 'dataset' && resource.analysisId === produced.analysisId))))) {
      clearTimeout(call.timer);
      replacementCalls.delete(msg.id);
      call.reject(new Error('替换回执身份或资源观察不匹配'));
      return;
    }
    clearTimeout(call.timer);
    replacementCalls.delete(msg.id);
    if (msg.budget) networkBudgetSnapshot = msg.budget;
    call.resolve(msg.receipt);
    return;
  }
  if (msg.type === 'task-settled') {
    const expected = rpcContexts.get(msg.id);
    if (expected && isWorkerTaskContext(msg.context) && sameWorkerTask(expected.task, msg.context.task)
      && expected.generation === msg.context.generation
      && (msg.readerState === 'closed' || msg.readerState === 'not-applicable')) {
      if (msg.budget && heavyTickets.has(msg.id)) networkBudgetSnapshot = msg.budget;
      const operation = replacements.get(msg.id);
      if (operation && operation.phase !== 'prepared') {
        operation.settled = true;
        returnReplacementTicket(operation);
        return;
      }
      heavyTickets.get(msg.id)?.release();
      heavyTickets.delete(msg.id);
    }
    return;
  }
  if (msg.type === 'lease-returned') {
    const expected = rpcContexts.get(msg.id);
    const lease = clientLeases.get(msg.lease?.leaseId);
    if (expected && lease && isWorkerTaskContext(msg.context)
      && sameWorkerTask(expected.task, msg.context.task) && expected.generation === msg.context.generation
      && msg.lease.contractVersion === RESOURCE_CONTRACT_VERSION && msg.lease.state === 'returned'
      && isWorkerResourceRef(msg.lease.resource)
      && sameWorkerTask(msg.lease.borrower, lease.borrower)
      && sameWorkerTask(msg.lease.resource.owner, lease.resource.owner)
      && msg.lease.resource.resourceId === lease.resource.resourceId) {
      lease.state = 'returned';
      if (!Array.from(pendingCancellations.values()).includes(msg.id)) {
        rpcContexts.delete(msg.id);
        rpcResources.delete(msg.id);
      }
    }
    return;
  }
  if (msg.type === 'cancelled') {
    const target = rpcContexts.get(msg.taskId);
    if (pendingCancellations.get(msg.id) === msg.taskId && target && msg.ack
      && msg.ack.contractVersion === RESOURCE_CONTRACT_VERSION && msg.ack.cancelId === msg.id
      && sameWorkerTask(msg.ack.target, target.task) && isWorkerTaskContext(msg.context)
      && sameWorkerTask(msg.context.task, target.task) && msg.context.generation === target.generation
      && msg.ack.workStopped === true
      && ['stopped', 'already-terminal', 'not-started'].includes(msg.ack.outcome)
      && (msg.ack.readerState === 'closed' || msg.ack.readerState === 'not-applicable')
      && isWorkerProducedResources(msg.ack.producedResources, target.task)) {
      pendingCancellations.delete(msg.id);
      const timer = cancellationTimers.get(msg.taskId);
      if (timer) clearTimeout(timer);
      cancellationTimers.delete(msg.taskId);
      cancellationStates.set(msg.taskId, 'cancelled');
      const operation = replacements.get(msg.taskId);
      if (operation) {
        operation.receipt = { ...operation.receipt, state: 'discarded' };
        operation.phase = 'terminal';
        operation.accepted = true;
        operation.settled = true;
        replacements.delete(msg.taskId);
      }
      heavyTickets.get(msg.taskId)?.release();
      heavyTickets.delete(msg.taskId);
      for (const resource of msg.ack.producedResources.resources) {
        if (resourceContexts.get(resource.resourceId)?.state === 'released') continue;
        if (!resourceContexts.has(resource.resourceId)) resourceContexts.set(resource.resourceId, {
          resource, generation: target.generation, state: 'available',
        });
        residentResources.add(resource.resourceId);
        if (resourceContexts.get(resource.resourceId)?.state !== 'release-unfinished') {
          const cleanup = resource.kind === 'dataset'
            ? releaseNetlogDatasetInWorker({ analysisId: resource.resourceId })
            : releaseRawDataInWorker({ rawDataId: resource.resourceId });
          void cleanup.catch(() => undefined);
        }
      }
    }
    return;
  }
  const expected = pendingTasks.get(msg.id)?.context ?? rpcContexts.get(msg.id);
  if (!expected || !isWorkerTaskContext(msg.context)
    || !sameWorkerTask(msg.context.task, expected.task) || msg.context.generation !== expected.generation) return;
  const cancelledTaskId = pendingCancellations.get(msg.id);
  if (cancelledTaskId && msg.type === 'error') {
    const timer = cancellationTimers.get(cancelledTaskId);
    if (timer) clearTimeout(timer);
    cancellationTimers.delete(cancelledTaskId);
    cancellationStates.set(cancelledTaskId, 'cancel-unfinished');
    return;
  }
  if (msg.type === 'success' && (msg.resultType === 'netlog-dataset-release' || msg.resultType === 'raw-release')) {
    const ack = msg.releaseAck;
    const resource = pendingTasks.get(msg.id)?.resource ?? rpcResources.get(msg.id);
    if (ack && resource && isWorkerResourceRef(ack.resource) && ack.contractVersion === RESOURCE_CONTRACT_VERSION && ack.releaseId === msg.id
      && sameWorkerTask(ack.resource.owner, resource.owner) && ack.resource.resourceId === resource.resourceId
      && ack.observedBy?.workerId === expected.task.workerId && ack.observedBy?.workerEpoch === expected.task.workerEpoch
      && releaseAckConfirmsObservation(ack)) {
      releaseAcks.set(msg.id, ack);
      const entry = resourceContexts.get(resource.resourceId);
      if (entry) entry.state = ack.status === 'released' || ack.status === 'already-released'
        ? 'released' : 'release-unfinished';
      if ((ack.status === 'released' || ack.status === 'already-released')
        && ack.activeLeaseCount === 0 && ack.storeEntryPresent === false) {
        residentResources.delete(resource.resourceId);
        try {
          worker?.postMessage({ type: 'network-budget-control', id: nextId(),
            context: { ...expected, task: resource.owner },
            payload: { action: 'release-observed', releaseId: msg.id, resourceId: resource.resourceId } } satisfies WorkerRequest);
        } catch { /* Do not retire an unconfirmed budget observation. */ }
      }
    } else {
      // A dispatch/result alone proves neither deletion nor lease return.
      pendingTasks.get(msg.id)?.reject(new Error('释放未完成：缺少匹配的 ReleaseAck'));
      const task = pendingTasks.get(msg.id);
      if (task?.timer) clearTimeout(task.timer);
      pendingTasks.delete(msg.id);
      return;
    }
  }
  const task = pendingTasks.get(msg.id);
  if (task && msg.type === 'success' && msg.budget) networkBudgetSnapshot = msg.budget;
  if (task && msg.type === 'success' && msg.budget && ['har', 'netlog', 'netlog-dataset'].includes(msg.resultType)
    && msg.payload && typeof msg.payload === 'object') {
    budgetReports.set(msg.payload, expected);
    const result = msg.payload;
    registerNetworkReportBudget(result, () => retireReportBudget(result));
    deliveredBudgetTasks.add(msg.id);
    if (msg.budgetReportBytes !== undefined) reportBudgetCharges.set(msg.id, {
      epoch: expected.task.workerEpoch, bytes: msg.budgetReportBytes,
    });
  }
  if (!task) {
    if (msg.type === 'success' && msg.budget && !deliveredBudgetTasks.has(msg.id)
      && ['har', 'netlog', 'netlog-dataset'].includes(msg.resultType)
      && msg.payload && typeof msg.payload === 'object') {
      // A cloned replay is not another main-thread owner and must never refund
      // the report already delivered under this task identity.
      budgetReports.set(msg.payload, expected);
      const result = msg.payload;
      registerNetworkReportBudget(result, () => retireReportBudget(result));
      releaseWorkerReportBudget(msg.payload);
    }
    if (msg.type === 'success' && msg.replacement?.state === 'prepared') {
      if (replacements.has(msg.id)) return;
      // The terminal receipt slot can advance to another source. Committed
      // ownership lives with each resource, so old preparation cannot cancel a
      // current owner after its ticket/transaction has already been retired.
      const prepared = msg.replacement;
      const { analysisId, rawDataId } = workerResultResources(msg);
      const current = currentFileTasks.get(expected.task.fileId);
      if (current && sameWorkerTask(current.task, expected.task) && current.generation === expected.generation
        && fileRevisions.get(expected.task.fileId) === expected.task.revision) {
        const alreadyCommitted = [analysisId, rawDataId].some(resourceId => {
          if (!resourceId) return false;
          const entry = resourceContexts.get(resourceId);
          const committed = entry?.committedReplacement;
          if (!entry || !committed || (entry.state !== 'available' && entry.state !== 'release-unfinished')) return false;
          const matchesResource = entry.resource.kind === 'dataset'
            ? entry.resource.analysisId === analysisId : entry.resource.rawDataId === rawDataId;
          return matchesResource && sameWorkerTask(entry.resource.owner, expected.task)
            && entry.generation === expected.generation
            && replacementReceiptMatches(prepared, expected, committed.intent, committed.candidateId);
        });
        if (alreadyCommitted) return;
      }
      if (worker) requestCancellation(worker, msg.id);
      return;
    }
    // Success may already be queued when timeout/cancel crosses the boundary.
    // Release only resources owned by that result, never a queried/shared Dataset.
    if (msg.type === 'success' && worker && isWorkerProducedResources(msg.producedResources, expected.task)) {
      const { analysisId, rawDataId } = workerResultResources(msg);
      if (analysisId) residentResources.add(analysisId);
      if (rawDataId) residentResources.add(rawDataId);
      for (const resource of msg.producedResources?.resources ?? []) {
        if (!sameWorkerTask(resource.owner, expected.task)) continue;
        resourceContexts.set(resource.resourceId, { resource, generation: expected.generation, state: 'available' });
        const cleanup = resource.kind === 'dataset'
          ? releaseNetlogDatasetInWorker({ analysisId: resource.resourceId })
          : releaseRawDataInWorker({ rawDataId: resource.resourceId });
        void cleanup.catch(() => undefined);
      }
    }
    return;
  }

  switch (msg.type) {
    case 'progress':
      if (fileRevisions.get(task.context.task.fileId) !== task.context.task.revision
        || currentFileTasks.get(task.context.task.fileId)?.generation !== task.context.generation) return;
      task.onProgress?.(msg.phase, msg.percent);
      if (msg.progress) task.onStructuredProgress?.(msg.progress);
      break;
    case 'success':
      if (msg.resultType !== expectedResultType(task.requestType)) {
        if (task.timer) clearTimeout(task.timer);
        pendingTasks.delete(msg.id);
        task.reject(new Error('Worker 结果与已绑定解析器/操作不匹配'));
        requestCancellation(getWorker(), msg.id);
        handleWorkerMessage(event);
        return;
      }
      if (task.resource && msg.resultType !== 'netlog-dataset-release' && msg.resultType !== 'raw-release'
        && resourceContexts.get(task.resource.resourceId)?.state !== 'available') {
        if (task.timer) clearTimeout(task.timer);
        pendingTasks.delete(msg.id);
        task.reject(new Error('资源正在释放；晚查询结果已丢弃'));
        return;
      }
      if (msg.resultType !== 'netlog-dataset-release' && msg.resultType !== 'raw-release'
        && (fileRevisions.get(task.context.task.fileId) !== task.context.task.revision
          || currentFileTasks.get(task.context.task.fileId)?.generation !== task.context.generation)) {
        if (task.timer) clearTimeout(task.timer);
        pendingTasks.delete(msg.id);
        task.reject(new Error('旧文件 revision 结果已丢弃'));
        handleWorkerMessage(event);
        return;
      }
      if (msg.replacement) {
        if (!task.replacement || !replacementReceiptMatches(msg.replacement, task.context, task.replacement)
          || msg.replacement.state !== 'prepared' || !msg.payload || typeof msg.payload !== 'object') {
          if (task.timer) clearTimeout(task.timer);
          pendingTasks.delete(msg.id);
          task.reject(new Error('替换候选回执无效'));
          requestCancellation(getWorker(), msg.id);
          return;
        }
        if (task.timer) clearTimeout(task.timer);
        pendingTasks.delete(msg.id);
        const operation: ReplacementOperation = { receipt: msg.replacement, response: msg,
          intakeTaskId: task.intakeTaskId, phase: 'prepared', accepted: false, settled: false };
        replacements.set(msg.id, operation);
        replacementResults.set(msg.payload, operation);
        task.resolve(msg);
        return;
      }
      if (task.timer) clearTimeout(task.timer);
      pendingTasks.delete(msg.id);
      const resources = workerResultResources(msg);
      if (resources.analysisId) residentResources.add(resources.analysisId);
      if (resources.rawDataId) residentResources.add(resources.rawDataId);
      if (!isWorkerProducedResources(msg.producedResources, task.context.task)
        || (resources.analysisId && !msg.producedResources.resources.some(ref => ref.kind === 'dataset' && ref.analysisId === resources.analysisId))
        || (resources.rawDataId && !msg.producedResources.resources.some(ref => ref.kind === 'raw-store' && ref.rawDataId === resources.rawDataId))) {
        task.reject(new Error('Worker 结果缺少可信资源归属'));
        return;
      }
      for (const resource of msg.producedResources.resources) resourceContexts.set(resource.resourceId, {
        resource, generation: task.context.generation, state: 'available',
      });
      if (msg.resultType === 'har' || msg.resultType === 'netlog') {
        if (msg.rawDataId) rawResourceKinds.set(msg.rawDataId, msg.resultType);
      }
      if (msg.payload && typeof msg.payload === 'object'
        && (msg.resultType === 'netlog' || msg.resultType === 'har' || msg.resultType === 'log')) {
        resultContexts.set(msg.payload, { context: task.context,
          resourceIds: msg.producedResources.resources.map(resource => resource.resourceId) });
        bindFileIdentity(msg.payload, { fileKey: task.context.task.fileId, fileRevision: task.context.task.revision });
      }
      task.resolve(msg);
      if (msg.producedResources.resources.length === 0
        && !clientLeases.has(`lease-${msg.id}`)
        && !heavyTickets.has(msg.id)
        && msg.resultType !== 'netlog' && msg.resultType !== 'har' && msg.resultType !== 'log') {
        rpcContexts.delete(msg.id);
        rpcResources.delete(msg.id);
      }
      break;
    case 'error':
      if (task.timer) clearTimeout(task.timer);
      pendingTasks.delete(msg.id);
      if (task.resource) {
        const entry = resourceContexts.get(task.resource.resourceId);
        if (entry && /not found|已释放|不可用/.test(msg.error)) entry.state = 'expired';
      }
      if (msg.releaseAck) releaseAcks.set(msg.id, msg.releaseAck);
      task.reject(msg.qualityReport ? new FileQualityError(msg.qualityReport, msg.error)
        : msg.error.startsWith('resource-stop') ? new WorkerResourceStopError(msg.error) : new Error(msg.error));
      break;
  }
}

function handleWorkerError(event: ErrorEvent) {
  if (networkBudgetSnapshot) networkBudgetSnapshot = { ...networkBudgetSnapshot, epochState: 'lost' };
  // Worker 级别的未捕获错误：拒绝所有待处理任务
  const error = new Error(`Worker error: ${event.message}`);
  for (const call of replacementCalls.values()) { clearTimeout(call.timer); call.reject(error); }
  replacementCalls.clear();
  replacements.clear();
  for (const [id, task] of pendingTasks) {
    if (task.timer) clearTimeout(task.timer);
    task.reject(error);
    pendingTasks.delete(id);
  }
  // An unavoidable crash loses the instance; it is neither CancelAck nor ReleaseAck.
  for (const taskId of cancellationStates.keys()) cancellationStates.set(taskId, 'lost');
  residentResources.clear();
  for (const entry of resourceContexts.values()) if (entry.state !== 'released') entry.state = 'lost';
  for (const lease of clientLeases.values()) if (lease.state !== 'returned') lease.state = 'lost';
  for (const ticket of heavyTickets.values()) ticket.release();
  heavyTickets.clear();
  worker?.terminate();
  worker = null;
  pendingCancellations.clear();
  for (const timer of cancellationTimers.values()) clearTimeout(timer);
  cancellationTimers.clear();
}

function sendToWorker(
  request: WorkerRequest,
  options: WorkerClientOptions = {},
  transfer: Transferable[] = [],
): Promise<WorkerSuccessResponse> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new WorkerCancellationError('查询已取消')); return; }
    if (options.intakeTaskId && isAnalysisWorkerTaskCancelled(options.intakeTaskId)) {
      reject(new WorkerCancellationError());
      return;
    }
    const heavy = request.type.startsWith('parse-') || request.type === 'import-netlog-dataset';
    const resourceId = !heavy && request.payload && typeof request.payload === 'object'
      ? ('analysisId' in request.payload && typeof request.payload.analysisId === 'string' ? request.payload.analysisId
        : 'rawDataId' in request.payload && typeof request.payload.rawDataId === 'string' ? request.payload.rawDataId : undefined)
      : undefined;
    const entry = resourceId ? resourceContexts.get(resourceId) : undefined;
    const releasing = request.type === 'release-netlog-dataset' || request.type === 'release-raw-data';
    if (resourceId && (!entry || entry.state === 'lost' || entry.state === 'expired'
      || (!releasing && (entry.state !== 'available'
        || fileRevisions.get(entry.resource.owner.fileId) !== entry.resource.owner.revision)))) {
      reject(new Error('资源已 lost/expired/释放或不属于当前文件 revision'));
      return;
    }
    const w = getWorker();
    let replacementIntent: WorkerReplacementIntent | undefined;
    if (options.replacement) {
      const target = resourceContexts.get(options.replacement.rawDataId);
      if (!heavy || !target || target.state !== 'available' || target.resource.kind !== 'raw-store'
        || rawResourceKinds.get(options.replacement.rawDataId) !== options.replacement.kind
        || target.resource.owner.workerEpoch !== workerEpoch) {
        reject(new Error('替换目标原始证据不可用或格式不匹配')); return;
      }
      replacementIntent = { kind: options.replacement.kind, target: target.resource };
      request.replacement = replacementIntent;
    }
    let file: File | undefined;
    if (heavy) {
      if (request.payload instanceof File) file = request.payload;
      else if (request.payload && typeof request.payload === 'object' && 'file' in request.payload
        && request.payload.file instanceof File) file = request.payload.file;
    }
    if (file && !fileIds.has(file)) fileIds.set(file, `file-${nextId()}`);
    const fileId = replacementIntent ? `replacement-${request.id}` : entry?.resource.owner.fileId ?? options.fileId
      ?? (file ? fileIds.get(file) : undefined) ?? options.intakeTaskId ?? `file-${request.id}`;
    const current = currentFileTasks.get(fileId);
    const indexingCurrent = request.type === 'import-netlog-dataset'
      && options.indexCurrentFileRevision === true && current !== undefined;
    const revision = entry?.resource.owner.revision ?? options.revision
      ?? (indexingCurrent ? current.task.revision
        : heavy ? (fileRevisions.get(fileId) ?? 0) + 1 : fileRevisions.get(fileId) ?? 1);
    const context: WorkerTaskContext = {
      contractVersion: RESOURCE_CONTRACT_VERSION,
      task: { fileId, revision, workerId, workerEpoch, taskId: request.id },
      generation: entry?.generation ?? options.generation ?? (indexingCurrent ? current.generation : revision - 1),
    };
    if (!isWorkerTaskContext(context)) { reject(new Error('文件身份/revision/generation 无效')); return; }
    if (entry && ((options.fileId !== undefined && options.fileId !== fileId)
      || (options.revision !== undefined && options.revision !== revision))) {
      reject(new Error('资源 owner-mismatch'));
      return;
    }
    if (heavy && !indexingCurrent) {
      for (const [id, previous] of pendingTasks) {
        if (previous.context.task.fileId !== fileId || previous.resource) continue;
        if (previous.timer) clearTimeout(previous.timer);
        pendingTasks.delete(id);
        requestCancellation(w, id);
        previous.reject(new WorkerCancellationError('该文件已启动新 generation；旧任务取消仍待确认'));
      }
      fileRevisions.set(fileId, revision);
      currentFileTasks.set(fileId, context);
    }
    request.context = context;
    if (entry) {
      request.resource = entry.resource;
      rpcResources.set(request.id, entry.resource);
      if (releasing) {
        entry.state = 'release-unfinished';
        request.releaseRequest = { contractVersion: RESOURCE_CONTRACT_VERSION, releaseId: request.id,
          resource: entry.resource, requestedBy: entry.resource.owner, reason: 'remove' };
      } else if (entry.resource.kind === 'dataset') {
        // Retain active leases plus the latest returned observation per resource.
        // Historical query DTOs are not a resident resource cache.
        for (const [leaseId, lease] of clientLeases) {
          if (lease.resource.resourceId === entry.resource.resourceId && lease.state === 'returned') clientLeases.delete(leaseId);
        }
        request.borrowedInputs = [{ contractVersion: RESOURCE_CONTRACT_VERSION,
          leaseId: `lease-${request.id}`, resource: entry.resource, borrower: context.task, state: 'active' }];
        clientLeases.set(`lease-${request.id}`, request.borrowedInputs[0]);
      }
    }
    rpcContexts.set(request.id, context);
    const timeout = options.timeout ?? 60_000;

    const timer = setTimeout(() => {
      cleanup();
      pendingTasks.delete(request.id);
      if (!releasing) {
        requestCancellation(w, request.id);
        if (cancellationStates.get(request.id) !== 'cancelled') cancellationStates.set(request.id, 'cancel-unfinished');
      }
      reject(new WorkerTimeoutError(timeout));
    }, timeout);

    const abort = () => {
      cleanup();
      if (!pendingTasks.has(request.id)) return;
      clearTimeout(timer);
      pendingTasks.delete(request.id);
      requestCancellation(w, request.id);
      reject(new WorkerCancellationError('查询已取消'));
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    const cleanup = () => options.signal?.removeEventListener('abort', abort);
    // Remove listeners on every settlement, including Worker loss and timeout.
    const settleResolve = (response: WorkerSuccessResponse) => { cleanup(); resolve(response); };
    const settleReject = (error: Error) => { cleanup(); reject(error); };
    pendingTasks.set(request.id, {
      replacement: replacementIntent,
      requestType: request.type,
      intakeTaskId: options.intakeTaskId,
      context,
      resource: entry?.resource,
      resolve: settleResolve,
      reject: settleReject,
      onProgress: options.onProgress,
      onStructuredProgress: options.onStructuredProgress,
      timer,
    });

    const dispatch = () => {
      if (!pendingTasks.has(request.id)) return;
      request.networkBudget = { version: 'har-netlog-budget-v1',
        externalReportBytes: Array.from(reportBudgetCharges.values())
          .reduce((bytes, report) => bytes + (report.epoch !== workerEpoch ? report.bytes : 0), 0) };
      try { w.postMessage(request, transfer); }
      catch (error) {
        cleanup();
        clearTimeout(timer);
        pendingTasks.delete(request.id);
        heavyTickets.get(request.id)?.release();
        heavyTickets.delete(request.id);
        reject(new WorkerDispatchError(error));
      }
    };
    if (heavy) {
      try {
        const ticket = scheduleAnalysisHeavyTask(fileId, dispatch, () => options.onProgress?.('正在排队，等待当前重解析结束'));
        trackAnalysisIntakeTicket(options.intakeTaskId, ticket);
        heavyTickets.set(request.id, ticket);
        if (!pendingTasks.has(request.id)) { ticket.release(); heavyTickets.delete(request.id); }
      } catch (error) {
        cleanup();
        clearTimeout(timer);
        pendingTasks.delete(request.id);
        reject(error instanceof Error ? error : new Error('重解析排队失败'));
      }
    } else dispatch();
  });
}

function expectedResultType(type: WorkerRequest['type']): string {
  switch (type) {
    case 'parse-large-netlog-file': return 'netlog';
    case 'import-netlog-dataset': return 'netlog-dataset';
    case 'query-netlog-events': return 'netlog-events-query';
    case 'query-netlog-raw-evidence-events': return 'netlog-raw-evidence-events';
    case 'search-raw-json': return 'raw-search';
    case 'release-raw-data': return 'raw-release';
    case 'release-netlog-dataset': return 'netlog-dataset-release';
    default: return type.replace(/^(parse|get)-/, '');
  }
}

function streamTransfer(
  payload: unknown,
): Transferable[] {
  return isFileStreamParseSession(payload)
    ? [payload.stream as unknown as Transferable]
    : [];
}

async function sendToWorkerWithStreamFallback(
  request: WorkerRequest,
  fallbackRequest: WorkerRequest,
  input: File | FileStreamParseSession,
  options: WorkerClientOptions,
): Promise<WorkerSuccessResponse> {
  if (!isFileStreamParseSession(input)) {
    return sendToWorker(request, options);
  }
  try {
    return await sendToWorker(request, options, streamTransfer(input));
  } catch (error) {
    if (!(error instanceof WorkerDispatchError)) throw error;
    if (!input.stream.locked) {
      await input.stream.cancel(error).catch(() => undefined);
    }
    return sendToWorker(fallbackRequest, options);
  }
}

function nextId(): string {
  return `task-${++taskCounter}-${Date.now()}`;
}

// ============ Public API ============

export interface NetlogParseResult {
  events: ParsedEvent[];
  result: AnalysisResult;
  rawData?: unknown;
  rawDataId?: string;
  datasetMeta?: NetlogDatasetImportResult;
  duration: number;
}

export function largeNetlogTimeout(fileSize: number): number {
  const mb = fileSize / (1024 * 1024);
  const minutes = Math.min(12, 2 + Math.ceil(mb / 100));
  return minutes * 60_000;
}

function isLargeNetlogDebugEnabled(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage?.getItem('netlog_large_debug') === '1';
  } catch {
    return false;
  }
}

export interface HarParseResult {
  result: HarAnalysisResult;
  rawData?: unknown;
  rawDataId?: string;
  duration: number;
}

export interface LogParseResult {
  result: LogAnalysisResult;
  duration: number;
}

export interface RawValuePreview {
  text: string;
  truncated: boolean;
}

/**
 * 在 Worker 中搜索原始 JSON path（供 RawEvidenceExplorer 使用）
 */
export async function searchRawJsonInWorker(
  rawDataId: string,
  query: string,
  options?: WorkerClientOptions & { maxResults?: number; maxDepth?: number }
): Promise<JsonPathMatch[]> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'search-raw-json',
      id,
      payload: {
        rawDataId,
        query,
        maxResults: options?.maxResults ?? RAW_EVIDENCE_SEARCH_MAX_RESULTS,
        maxDepth: options?.maxDepth ?? RAW_EVIDENCE_SEARCH_MAX_DEPTH,
      },
    },
    options
  );

  return response.payload as JsonPathMatch[];
}

/**
 * 释放 Worker 内缓存的 rawData（避免长期占用内存）
 */
export async function releaseRawDataInWorker(
  payload: { rawDataId?: string; all?: boolean },
  options?: WorkerClientOptions
): Promise<boolean> {
  const id = options?.releaseId ?? nextId();
  const response = await sendToWorker(
    {
      type: 'release-raw-data',
      id,
      payload,
    },
    options
  );
  if (typeof response.payload === 'boolean') {
    return response.payload;
  }
  return Boolean((response.payload as RawReleaseResult).released);
}

export async function importNetlogDatasetInWorker(
  file: File,
  options?: WorkerClientOptions
): Promise<NetlogDatasetImportResult> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'import-netlog-dataset',
      id,
      payload: { file },
    },
    options
  );
  return response.payload as NetlogDatasetImportResult;
}

export async function releaseNetlogDatasetInWorker(
  payload: { analysisId?: string; all?: boolean },
  options?: WorkerClientOptions
): Promise<NetlogDatasetReleaseResult> {
  const id = options?.releaseId ?? nextId();
  const response = await sendToWorker(
    {
      type: 'release-netlog-dataset',
      id,
      payload,
    },
    options
  );
  return response.payload as NetlogDatasetReleaseResult;
}

export async function queryNetlogEventsInWorker(
  payload: QueryNetlogEventsRequest['payload'],
  options?: WorkerClientOptions
): Promise<QueryNetlogEventsResult> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'query-netlog-events',
      id,
      payload,
    },
    options
  );
  return response.payload as QueryNetlogEventsResult;
}

export async function getNetlogEventDetailInWorker(
  payload: { analysisId: string; eventId: number },
  options?: WorkerClientOptions
): Promise<unknown> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-event-detail',
      id,
      payload,
    },
    options
  );
  return response.payload;
}

export async function getNetlogEndpointEvidenceInWorker(
  payload: { analysisId: string },
  options?: WorkerClientOptions
): Promise<DnsIpEvidenceSummary> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-endpoint-evidence',
      id,
      payload,
    },
    options
  );
  return response.payload as DnsIpEvidenceSummary;
}

export async function getNetlogDataLoadedInWorker(
  payload: { analysisId: string },
  options?: WorkerClientOptions
): Promise<DataLoadedView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-data-loaded',
      id,
      payload,
    },
    options
  );
  return response.payload as DataLoadedView;
}

export async function getNetlogDnsStateInWorker(
  payload: GetNetlogDnsStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<DnsStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-dns-state',
      id,
      payload,
    },
    options
  );
  return response.payload as DnsStateView;
}

export async function getNetlogProxyStateInWorker(
  payload: GetNetlogProxyStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<ProxyStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-proxy-state',
      id,
      payload,
    },
    options
  );
  return response.payload as ProxyStateView;
}

export async function getNetlogQuicStateInWorker(
  payload: GetNetlogQuicStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<QuicStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-quic-state',
      id,
      payload,
    },
    options
  );
  return response.payload as QuicStateView;
}

export async function getNetlogHttp2StateInWorker(
  payload: GetNetlogHttp2StateRequest['payload'],
  options?: WorkerClientOptions
): Promise<Http2StateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-http2-state',
      id,
      payload,
    },
    options
  );
  return response.payload as Http2StateView;
}

export async function getNetlogSocketsStateInWorker(
  payload: GetNetlogSocketsStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<SocketsStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-sockets-state',
      id,
      payload,
    },
    options
  );
  return response.payload as SocketsStateView;
}

export async function getNetlogCacheStateInWorker(
  payload: GetNetlogCacheStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<CacheStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-cache-state',
      id,
      payload,
    },
    options
  );
  return response.payload as CacheStateView;
}

export async function getNetlogAltSvcStateInWorker(
  payload: GetNetlogAltSvcStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<AltSvcStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-alt-svc-state',
      id,
      payload,
    },
    options
  );
  return response.payload as AltSvcStateView;
}

export async function getNetlogStreamPoolStateInWorker(
  payload: GetNetlogStreamPoolStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<StreamPoolStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-stream-pool-state',
      id,
      payload,
    },
    options
  );
  return response.payload as StreamPoolStateView;
}

export async function getNetlogReportingStateInWorker(
  payload: GetNetlogReportingStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<ReportingStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-reporting-state',
      id,
      payload,
    },
    options
  );
  return response.payload as ReportingStateView;
}

export async function getNetlogTimelineStateInWorker(
  payload: { analysisId: string } & import('./netlogTimelineView').NetlogTimelineQuery,
  options?: WorkerClientOptions
): Promise<TimelineStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-timeline-state',
      id,
      payload,
    },
    options
  );
  return response.payload as TimelineStateView;
}

export async function getNetlogModulesStateInWorker(
  payload: GetNetlogModulesStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<ModulesStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-modules-state',
      id,
      payload,
    },
    options
  );
  return response.payload as ModulesStateView;
}

export async function getNetlogPrerenderStateInWorker(
  payload: GetNetlogPrerenderStateRequest['payload'],
  options?: WorkerClientOptions
): Promise<PrerenderStateView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-prerender-state',
      id,
      payload,
    },
    options
  );
  return response.payload as PrerenderStateView;
}

export async function getNetlogSourceChainInWorker(
  payload: { analysisId: string },
  options?: WorkerClientOptions
): Promise<NetlogSourceChainView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-source-chain',
      id,
      payload,
    },
    options
  );
  return response.payload as NetlogSourceChainView;
}

export async function getNetlogSourceChainDetailInWorker(
  payload: { analysisId: string; sourceId: number; page?: number; pageSize?: number },
  options?: WorkerClientOptions
): Promise<NetlogSourceChainDetailView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-source-chain-detail',
      id,
      payload,
    },
    options
  );
  return response.payload as NetlogSourceChainDetailView;
}

export async function getNetlogRawEvidenceStructureInWorker(
  payload: { analysisId: string },
  options?: WorkerClientOptions
): Promise<NetlogRawEvidenceStructureView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-raw-evidence-structure',
      id,
      payload,
    },
    options
  );
  return response.payload as NetlogRawEvidenceStructureView;
}

export async function queryNetlogRawEvidenceEventsInWorker(
  payload: { analysisId: string; page?: number; pageSize?: number },
  options?: WorkerClientOptions
): Promise<QueryNetlogEventsResult> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'query-netlog-raw-evidence-events',
      id,
      payload,
    },
    options
  );
  return response.payload as QueryNetlogEventsResult;
}

export async function getNetlogRawEvidenceMetadataInWorker(
  payload: { analysisId: string; key: NetlogRawEvidenceMetadataValueView['key'] },
  options?: WorkerClientOptions
): Promise<NetlogRawEvidenceMetadataValueView> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-netlog-raw-evidence-metadata',
      id,
      payload,
    },
    options
  );
  return response.payload as NetlogRawEvidenceMetadataValueView;
}

/**
 * 从 Worker 内 rawData 缓存读取结构概览。
 */
export async function getRawStructureInWorker(
  rawDataId: string,
  options?: WorkerClientOptions & { maxDepth?: number }
): Promise<StructureNode[]> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-raw-structure',
      id,
      payload: {
        rawDataId,
        maxDepth: options?.maxDepth ?? RAW_EVIDENCE_STRUCTURE_OVERVIEW_MAX_DEPTH,
      },
    },
    options
  );
  return response.payload as StructureNode[];
}

/**
 * 从 Worker 内 rawData 缓存读取字段值预览，避免把大对象 clone 回主线程。
 */
export async function getRawValueInWorker(
  rawDataId: string,
  path: string,
  options?: WorkerClientOptions & { maxChars?: number }
): Promise<RawValuePreview> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-raw-value',
      id,
      payload: {
        rawDataId,
        path,
        maxChars: options?.maxChars ?? RAW_EVIDENCE_VALUE_PREVIEW_MAX_CHARS,
      },
    },
    options
  );
  return response.payload as RawValuePreview;
}

export async function getHarResponseBodyInWorker(
  rawDataId: string,
  entryId: number,
  options?: WorkerClientOptions
): Promise<HarResponseBodyPayload> {
  const id = nextId();
  const response = await sendToWorker(
    {
      type: 'get-har-response-body',
      id,
      payload: { rawDataId, entryId },
    },
    options
  );
  return response.payload as HarResponseBodyPayload;
}

/**
 * 在 Worker 中解析 NetLog JSON
 */
export async function parseNetlogInWorker(
  data: string | unknown,
  options?: WorkerClientOptions
): Promise<NetlogParseResult> {
  const id = nextId();
  const request: WorkerRequest = { type: 'parse-netlog', id, payload: data };
  const response = isFileStreamParseSession(data)
    ? await sendToWorkerWithStreamFallback(
        request,
        { type: 'parse-netlog', id, payload: data.file },
        data,
        options ?? {},
      )
    : await sendToWorker(request, options);
  return {
    events: response.events as ParsedEvent[],
    result: response.payload as AnalysisResult,
    rawData: response.rawPayload,
    rawDataId: response.rawDataId,
    duration: response.duration,
  };
}

export async function parseLargeNetlogFileInWorker(
  input: File | FileStreamParseSession,
  options?: WorkerClientOptions & { singleScanDataset?: boolean }
): Promise<NetlogParseResult> {
  const id = nextId();
  const file = isFileStreamParseSession(input) ? input.file : input;
  const timeout = options?.timeout ?? largeNetlogTimeout(file.size);
  console.info('[netlog-large]', {
    taskId: id,
    event: 'client:dispatch',
    fileName: file.name,
    fileSize: file.size,
    timeout,
    singleScanDataset: Boolean(options?.singleScanDataset),
  });
  const request: WorkerRequest = {
      type: 'parse-large-netlog-file',
      id,
      payload: {
        ...(isFileStreamParseSession(input) ? input : {}),
        file,
        debug: isLargeNetlogDebugEnabled(),
        singleScanDataset: Boolean(options?.singleScanDataset),
      },
    };
  const response = await sendToWorkerWithStreamFallback(
    request,
    {
      type: 'parse-large-netlog-file',
      id,
      payload: {
        file,
        debug: isLargeNetlogDebugEnabled(),
        singleScanDataset: Boolean(options?.singleScanDataset),
      },
    },
    input,
    { ...options, timeout },
  );
  console.info('[netlog-large]', {
    taskId: id,
    event: 'client:success',
    duration: response.duration,
    previewEventCount: Array.isArray(response.events) ? response.events.length : undefined,
    parsedEvents: (response.payload as AnalysisResult | undefined)?.largeFileMode?.parsedEvents,
    totalEvents: (response.payload as AnalysisResult | undefined)?.totalEvents,
    datasetAnalysisId: response.datasetMeta?.analysisId,
    datasetEventCount: response.datasetMeta?.eventCount,
  });
  return {
    events: response.events as ParsedEvent[],
    result: response.payload as AnalysisResult,
    rawData: undefined,
    rawDataId: undefined,
    datasetMeta: response.datasetMeta,
    duration: response.duration,
  };
}

/**
 * 在 Worker 中解析 HAR JSON
 */
export async function parseHarInWorker(
  data: string | unknown | FileStreamParseSession,
  repairInfo?: HarAnalysisResult['repairInfo'],
  options?: WorkerClientOptions
): Promise<HarParseResult> {
  const id = nextId();
  const request: WorkerRequest = { type: 'parse-har', id, payload: data, repairInfo };
  const response = isFileStreamParseSession(data)
    ? await sendToWorkerWithStreamFallback(
        request,
        { type: 'parse-har', id, payload: data.file, repairInfo },
        data,
        options ?? {},
      )
    : await sendToWorker(request, options);
  return {
    result: response.payload as HarAnalysisResult,
    rawData: response.rawPayload,
    rawDataId: response.rawDataId,
    duration: response.duration,
  };
}

/**
 * 在 Worker 中解析 Log 文本
 */
export async function parseLogInWorker(
  text: string | File | FileStreamParseSession,
  options?: WorkerClientOptions
): Promise<LogParseResult> {
  const id = nextId();
  const request: WorkerRequest = { type: 'parse-log', id, payload: text };
  const response = isFileStreamParseSession(text)
    ? await sendToWorkerWithStreamFallback(
        request,
        { type: 'parse-log', id, payload: text.file },
        text,
        options ?? {},
      )
    : await sendToWorker(request, options);
  return {
    result: response.payload as LogAnalysisResult,
    duration: response.duration,
  };
}

/**
 * 检测浏览器是否支持 Web Worker
 */
export function isWorkerSupported(): boolean {
  return typeof Worker !== 'undefined';
}

/**
 * 终止 Worker（用于清理或重置）
 */
export function terminateWorker(): void {
  // Never sacrifice a published Dataset/raw cache to make another cancellation succeed.
  if (residentResources.size > 0 || pendingTasks.size > 0 || pendingCancellations.size > 0) return;
  if (worker) {
    worker.terminate();
    worker = null;
  }
  // 清除所有待处理任务
  for (const [, task] of pendingTasks) {
    if (task.timer) clearTimeout(task.timer);
    task.reject(new Error('Worker terminated'));
  }
  pendingTasks.clear();
  pendingCancellations.clear();
}

registerAnalysisWorkerCancellation(intakeTaskId => {
  if (!worker) return;
  for (const [id, task] of pendingTasks) {
    if (task.intakeTaskId !== intakeTaskId) continue;
    if (task.timer) clearTimeout(task.timer);
    pendingTasks.delete(id);
    requestCancellation(worker, id);
    task.reject(new WorkerCancellationError());
  }
  for (const [id, operation] of replacements) {
    if (operation.intakeTaskId === intakeTaskId && operation.phase === 'prepared') {
      requestCancellation(worker, id);
    }
  }
});
