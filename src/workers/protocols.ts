/**
 * Worker 通信协议类型定义
 * 主线程与 Web Worker 之间的消息传递规范
 */

import type { NetlogDatasetParseSkipStats, NetlogDatasetSocketLazyParamsStats } from './netlogDatasetTypes';
import type { AnalysisProgress } from '../upload/analysisProgress';
import type { FileStreamParseSession } from '../upload/fileFormatTypes';
import type { HarRepairInfo } from '../utils/harRepair';
import type { NetlogTimelineQuery } from './netlogTimelineView';
import type { NetlogStatePageQuery } from './netlogStatePaging';
import type { NetworkBudgetSnapshot } from './networkResourceBudget';

export const RESOURCE_CONTRACT_VERSION = 'NLA-CRITICAL-CONTRACTS-20261113-v1' as const;
export interface WorkerTaskKey {
  fileId: string;
  revision: number;
  workerId: string;
  workerEpoch: number;
  taskId: string;
}
export interface WorkerResourceOwner extends WorkerTaskKey {
  ownerKind: 'file-revision';
}
export interface WorkerTaskContext {
  contractVersion: typeof RESOURCE_CONTRACT_VERSION;
  task: WorkerTaskKey;
  generation: number;
}
export type WorkerResourceRef =
  | { kind: 'dataset'; resourceId: string; owner: WorkerResourceOwner; analysisId: string }
  | { kind: 'raw-store'; resourceId: string; owner: WorkerResourceOwner; rawDataId: string };
export interface WorkerReplacementIntent {
  kind: 'har' | 'netlog';
  target: Extract<WorkerResourceRef, { kind: 'raw-store' }>;
}
export interface WorkerReplacementReceipt {
  transaction: WorkerTaskContext;
  intent: WorkerReplacementIntent;
  candidateId: string;
  state: 'prepared' | 'committed' | 'rejected' | 'discarded' | 'unknown';
  resources: WorkerResourceRef[];
  oldEntryPresent: boolean;
}
export interface WorkerReplacementControl {
  type: 'raw-replacement-control';
  id: string;
  payload: {
    action: 'commit' | 'inspect' | 'accept';
    transaction: WorkerTaskContext;
    intent: WorkerReplacementIntent;
    candidateId: string;
  };
}
export interface WorkerProducedResources {
  contractVersion: typeof RESOURCE_CONTRACT_VERSION;
  producer: WorkerTaskKey;
  resources: WorkerResourceRef[];
}
export interface WorkerResourceLease {
  contractVersion: typeof RESOURCE_CONTRACT_VERSION;
  leaseId: string;
  resource: WorkerResourceRef;
  borrower: WorkerTaskKey;
  state: 'active' | 'return-requested' | 'returned' | 'lost';
}
export interface WorkerCancelAck {
  contractVersion: typeof RESOURCE_CONTRACT_VERSION;
  cancelId: string;
  target: WorkerTaskKey;
  outcome: 'stopped' | 'already-terminal' | 'not-started';
  workStopped: true;
  readerState: 'closed' | 'not-applicable';
  producedResources: WorkerProducedResources;
}
export interface WorkerReleaseRequest {
  contractVersion: typeof RESOURCE_CONTRACT_VERSION;
  releaseId: string;
  resource: WorkerResourceRef;
  requestedBy: WorkerResourceOwner;
  reason: 'remove' | 'retry' | 'late-result' | 'cancel' | 'cache-eviction' | 'reset';
}
export type WorkerReleaseAck = {
  contractVersion: typeof RESOURCE_CONTRACT_VERSION;
  releaseId: string;
  resource: WorkerResourceRef;
  observedBy: Pick<WorkerTaskKey, 'workerId' | 'workerEpoch'>;
} & (
  | { status: 'released' | 'already-released'; activeLeaseCount: 0;
      readerState: 'closed' | 'not-applicable'; storeEntryPresent: false }
  | { status: 'deferred'; activeLeaseCount: number; storeEntryPresent: true }
  | { status: 'rejected'; reason: 'owner-mismatch' | 'epoch-mismatch' }
);

export function sameWorkerTask(a: WorkerTaskKey, b: WorkerTaskKey): boolean {
  if (!a || !b) return false;
  return a.fileId === b.fileId && a.revision === b.revision && a.taskId === b.taskId
    && a.workerId === b.workerId && a.workerEpoch === b.workerEpoch;
}

export function releaseAckConfirmsObservation(ack: WorkerReleaseAck): boolean {
  if (ack.status === 'released' || ack.status === 'already-released') {
    return ack.activeLeaseCount === 0 && ack.storeEntryPresent === false
      && (ack.readerState === 'closed' || ack.readerState === 'not-applicable');
  }
  if (ack.status === 'deferred') return Number.isSafeInteger(ack.activeLeaseCount)
    && ack.activeLeaseCount > 0 && ack.storeEntryPresent === true;
  return ack.status === 'rejected' && (ack.reason === 'owner-mismatch' || ack.reason === 'epoch-mismatch');
}

export function isWorkerResourceRef(value: unknown): value is WorkerResourceRef {
  if (!value || typeof value !== 'object' || !('owner' in value) || !('kind' in value)
    || !('resourceId' in value) || typeof value.resourceId !== 'string' || !value.resourceId.length
    || !isWorkerTaskContext({ contractVersion: RESOURCE_CONTRACT_VERSION, task: value.owner, generation: 0 })
    || !value.owner || typeof value.owner !== 'object' || !('ownerKind' in value.owner)
    || value.owner.ownerKind !== 'file-revision') return false;
  return value.kind === 'dataset'
    ? 'analysisId' in value && value.analysisId === value.resourceId
    : value.kind === 'raw-store' && 'rawDataId' in value && value.rawDataId === value.resourceId;
}

export function isWorkerProducedResources(value: unknown, producer: WorkerTaskKey): value is WorkerProducedResources {
  return Boolean(value && typeof value === 'object' && 'contractVersion' in value
    && value.contractVersion === RESOURCE_CONTRACT_VERSION && 'producer' in value
    && isWorkerTaskKey(value.producer) && sameWorkerTask(value.producer, producer)
    && 'resources' in value && Array.isArray(value.resources)
    && value.resources.every(ref => isWorkerResourceRef(ref) && sameWorkerTask(ref.owner, producer))
    && isWorkerTaskKey(producer));
}

function isWorkerTaskKey(value: unknown): value is WorkerTaskKey {
  return isWorkerTaskContext({ contractVersion: RESOURCE_CONTRACT_VERSION, task: value, generation: 0 });
}

/** Only transport identity is validated here; source facts retain their original parsers. */
export function isWorkerTaskContext(value: unknown): value is WorkerTaskContext {
  if (!value || typeof value !== 'object' || !('contractVersion' in value)
    || value.contractVersion !== RESOURCE_CONTRACT_VERSION || !('task' in value)
    || !('generation' in value) || !Number.isSafeInteger(value.generation)
    || typeof value.generation !== 'number' || value.generation < 0) return false;
  const task = value.task;
  return Boolean(task && typeof task === 'object'
    && 'fileId' in task && typeof task.fileId === 'string' && task.fileId.length
    && 'taskId' in task && typeof task.taskId === 'string' && task.taskId.length
    && 'workerId' in task && typeof task.workerId === 'string' && task.workerId.length
    && 'revision' in task && typeof task.revision === 'number'
    && Number.isSafeInteger(task.revision) && task.revision > 0
    && 'workerEpoch' in task && typeof task.workerEpoch === 'number'
    && Number.isSafeInteger(task.workerEpoch) && task.workerEpoch > 0);
}

// ============ Request Messages (Main → Worker) ============

export interface ParseNetlogRequest {
  type: 'parse-netlog';
  id: string;
  payload: string | unknown; // raw file text or parsed JSON data
}

export interface CancelWorkerTaskRequest {
  type: 'cancel-task';
  id: string;
  payload: { taskId: string };
}

export interface ParseLargeNetlogFileRequest {
  type: 'parse-large-netlog-file';
  id: string;
  payload: File | {
    file: File;
    kind?: FileStreamParseSession['kind'];
    stream?: ReadableStream<Uint8Array>;
    container?: FileStreamParseSession['container'];
    debug?: boolean;
    singleScanDataset?: boolean;
  };
}

export interface ParseHarRequest {
  type: 'parse-har';
  id: string;
  payload: string | unknown; // raw HAR text or parsed HAR JSON
  repairInfo?: HarRepairInfo;
}

export interface ParseLogRequest {
  type: 'parse-log';
  id: string;
  payload: string | File | FileStreamParseSession;
}

export interface SearchRawJsonRequest {
  type: 'search-raw-json';
  id: string;
  payload: {
    rawDataId: string;
    query: string;
    maxResults?: number;
    maxDepth?: number;
  };
}

export interface ReleaseRawDataRequest {
  type: 'release-raw-data';
  id: string;
  payload: {
    rawDataId?: string;
    all?: boolean;
  };
}

export interface ImportNetlogDatasetRequest {
  type: 'import-netlog-dataset';
  id: string;
  payload: {
    file: File;
  };
}

export interface ReleaseNetlogDatasetRequest {
  type: 'release-netlog-dataset';
  id: string;
  payload: {
    analysisId?: string;
    all?: boolean;
  };
}

export interface QueryNetlogEventsRequest {
  type: 'query-netlog-events';
  id: string;
  payload: {
    analysisId: string;
    eventId?: number;
    page?: number;
    pageSize?: number;
    typeId?: number;
    typeName?: string;
    sourceId?: number;
    sourceChainId?: number;
    sourceTypeId?: number;
    sourceTypeName?: string;
    phase?: number;
    errorOnly?: boolean;
    startTime?: number;
    endTime?: number;
    searchText?: string;
    rawSearchScanLimit?: number;
    rawSearchTimeLimitMs?: number;
  };
}

export interface GetNetlogEventDetailRequest {
  type: 'get-netlog-event-detail';
  id: string;
  payload: {
    analysisId: string;
    eventId: number;
  };
}

export interface GetNetlogEndpointEvidenceRequest {
  type: 'get-netlog-endpoint-evidence';
  id: string;
  payload: {
    analysisId: string;
  };
}

export interface GetNetlogDataLoadedRequest {
  type: 'get-netlog-data-loaded';
  id: string;
  payload: {
    analysisId: string;
  };
}

export interface GetNetlogDnsStateRequest {
  type: 'get-netlog-dns-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogProxyStateRequest {
  type: 'get-netlog-proxy-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogQuicStateRequest {
  type: 'get-netlog-quic-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogHttp2StateRequest {
  type: 'get-netlog-http2-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogSocketsStateRequest {
  type: 'get-netlog-sockets-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogCacheStateRequest {
  type: 'get-netlog-cache-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogAltSvcStateRequest {
  type: 'get-netlog-alt-svc-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogStreamPoolStateRequest {
  type: 'get-netlog-stream-pool-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogReportingStateRequest {
  type: 'get-netlog-reporting-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogTimelineStateRequest {
  type: 'get-netlog-timeline-state';
  id: string;
  payload: {
    analysisId: string;
  } & NetlogTimelineQuery;
}

export interface GetNetlogModulesStateRequest {
  type: 'get-netlog-modules-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogPrerenderStateRequest {
  type: 'get-netlog-prerender-state';
  id: string;
  payload: {
    analysisId: string;
    statePage?: NetlogStatePageQuery;
  };
}

export interface GetNetlogSourceChainRequest {
  type: 'get-netlog-source-chain';
  id: string;
  payload: {
    analysisId: string;
  };
}

export interface GetNetlogSourceChainDetailRequest {
  type: 'get-netlog-source-chain-detail';
  id: string;
  payload: {
    analysisId: string;
    sourceId: number;
    page?: number;
    pageSize?: number;
  };
}

export interface GetNetlogRawEvidenceStructureRequest {
  type: 'get-netlog-raw-evidence-structure';
  id: string;
  payload: {
    analysisId: string;
  };
}

export interface QueryNetlogRawEvidenceEventsRequest {
  type: 'query-netlog-raw-evidence-events';
  id: string;
  payload: {
    analysisId: string;
    page?: number;
    pageSize?: number;
  };
}

export interface GetNetlogRawEvidenceMetadataRequest {
  type: 'get-netlog-raw-evidence-metadata';
  id: string;
  payload: {
    analysisId: string;
    key: 'constants' | 'polledData' | 'systemInfo' | 'clientInfo' | 'netLogInfo';
  };
}

export interface GetRawStructureRequest {
  type: 'get-raw-structure';
  id: string;
  payload: {
    rawDataId: string;
    maxDepth?: number;
  };
}

export interface GetRawValueRequest {
  type: 'get-raw-value';
  id: string;
  payload: {
    rawDataId: string;
    path: string;
    maxChars?: number;
  };
}

export interface GetHarResponseBodyRequest {
  type: 'get-har-response-body';
  id: string;
  payload: {
    rawDataId: string;
    entryId: number;
  };
}

export interface HarResponseBodyPayload {
  state: 'available' | 'absent';
  text: string;
  encoding: string;
  mimeType: string;
  originalLength: number;
}

type LegacyWorkerRequest =
  | WorkerReplacementControl
  | CancelWorkerTaskRequest
  | ParseNetlogRequest
  | ParseLargeNetlogFileRequest
  | ParseHarRequest
  | ParseLogRequest
  | SearchRawJsonRequest
  | ReleaseRawDataRequest
  | ImportNetlogDatasetRequest
  | ReleaseNetlogDatasetRequest
  | QueryNetlogEventsRequest
  | GetNetlogEventDetailRequest
  | GetNetlogEndpointEvidenceRequest
  | GetNetlogDataLoadedRequest
  | GetNetlogDnsStateRequest
  | GetNetlogProxyStateRequest
  | GetNetlogQuicStateRequest
  | GetNetlogHttp2StateRequest
  | GetNetlogSocketsStateRequest
  | GetNetlogCacheStateRequest
  | GetNetlogAltSvcStateRequest
  | GetNetlogStreamPoolStateRequest
  | GetNetlogReportingStateRequest
  | GetNetlogTimelineStateRequest
  | GetNetlogModulesStateRequest
  | GetNetlogPrerenderStateRequest
  | GetNetlogSourceChainRequest
  | GetNetlogSourceChainDetailRequest
  | GetNetlogRawEvidenceStructureRequest
  | QueryNetlogRawEvidenceEventsRequest
  | GetNetlogRawEvidenceMetadataRequest
  | GetRawStructureRequest
  | GetRawValueRequest
  | GetHarResponseBodyRequest;

/** Optional only for existing direct Worker consumers; the browser client always supplies it. */
export type WorkerRequest = (LegacyWorkerRequest
  | { type: 'network-budget-control'; id: string;
      payload: { action: 'report-released'; taskId: string }
        | { action: 'release-observed'; releaseId: string; resourceId: string } }) & {
  context?: WorkerTaskContext;
  resource?: WorkerResourceRef;
  releaseRequest?: WorkerReleaseRequest;
  borrowedInputs?: WorkerResourceLease[];
  replacement?: WorkerReplacementIntent;
  networkBudget?: { version: 'har-netlog-budget-v1'; externalReportBytes: number };
};

// ============ Response Messages (Worker → Main) ============

export interface WorkerSuccessResponse {
  budget?: NetworkBudgetSnapshot;
  budgetReportBytes?: number;
  /** Prepared parse results are not resident until their transaction commits. */
  replacement?: WorkerReplacementReceipt;
  context?: WorkerTaskContext;
  producedResources?: WorkerProducedResources;
  releaseAck?: WorkerReleaseAck;
  borrowedInputs?: WorkerResourceLease[];
  type: 'success';
  id: string;
  resultType: 'netlog' | 'har' | 'log' | 'raw-search' | 'raw-release' | 'raw-structure' | 'raw-value' | 'har-response-body' | 'netlog-dataset' | 'netlog-dataset-release' | 'netlog-events-query' | 'netlog-event-detail' | 'netlog-endpoint-evidence' | 'netlog-data-loaded' | 'netlog-dns-state' | 'netlog-proxy-state' | 'netlog-quic-state' | 'netlog-http2-state' | 'netlog-sockets-state' | 'netlog-cache-state' | 'netlog-alt-svc-state' | 'netlog-stream-pool-state' | 'netlog-reporting-state' | 'netlog-timeline-state' | 'netlog-modules-state' | 'netlog-prerender-state' | 'netlog-source-chain' | 'netlog-source-chain-detail' | 'netlog-raw-evidence-structure' | 'netlog-raw-evidence-events' | 'netlog-raw-evidence-metadata';
  payload: unknown; // Parsed result (AnalysisResult | HarAnalysisResult | LogAnalysisResult)
  events?: unknown; // Only for netlog: ParsedEvent[]
  rawPayload?: unknown; // Parsed original JSON for raw evidence explorer
  /** rawPayload 在 Worker 内部的缓存 ID，用于后续 raw 搜索避免 structured clone 大 JSON */
  rawDataId?: string;
  /** 大文件 single scan 路径可随 summary 一起返回 Dataset meta；默认路径为空 */
  datasetMeta?: NetlogDatasetImportResult;
  duration: number; // parsing time in ms
}

export interface RawReleaseResult {
  released: boolean;
  rawDataId?: string;
  all: boolean;
  remaining: number;
}

export interface NetlogDatasetImportResult {
  analysisId: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  importedAt: number;
  status: 'ready';
  eventCount?: number;
  parseSkipStats?: NetlogDatasetParseSkipStats;
  socketLazyParamsStats?: NetlogDatasetSocketLazyParamsStats;
}

export interface NetlogDatasetReleaseResult {
  released: boolean;
  analysisId?: string;
  all: boolean;
  remaining: number;
  /** Store observation only; owner/epoch validation is required before a CC-v1 ReleaseAck. */
  status?: 'released' | 'already-released' | 'deferred';
  activeLeaseCount?: number;
  storeEntryPresent?: boolean;
}

export interface WorkerErrorResponse {
  context?: WorkerTaskContext;
  releaseAck?: WorkerReleaseAck;
  producedResources?: WorkerProducedResources;
  type: 'error';
  id: string;
  error: string;
  qualityReport?: import('../parsers/shared/fileQuality').FileQualityReport;
}

export interface WorkerProgressResponse {
  context?: WorkerTaskContext;
  type: 'progress';
  id: string;
  phase: string;
  percent?: number;
  progress?: AnalysisProgress;
}

export interface WorkerCancelledResponse {
  context?: WorkerTaskContext;
  ack?: WorkerCancelAck;
  type: 'cancelled';
  id: string;
  taskId: string;
  /** Legacy RPC stop evidence. This is not the complete CC-v1 CancelAck/owner envelope. */
  stopEvidence?: {
    outcome: 'stopped' | 'already-terminal' | 'not-started';
    workStopped: true;
    readerState: 'closed' | 'not-applicable';
  };
}

export interface WorkerLeaseReturnedResponse {
  type: 'lease-returned';
  id: string;
  context: WorkerTaskContext;
  lease: WorkerResourceLease;
}
export interface WorkerTaskSettledResponse {
  type: 'task-settled';
  id: string;
  context: WorkerTaskContext;
  readerState: 'closed' | 'not-applicable' | 'unconfirmed';
  budget?: NetworkBudgetSnapshot;
}

export type WorkerResponse = WorkerSuccessResponse | WorkerErrorResponse | WorkerProgressResponse
  | WorkerCancelledResponse | WorkerLeaseReturnedResponse | WorkerTaskSettledResponse
  | { type: 'raw-replacement-receipt'; id: string; context?: WorkerTaskContext;
      budget?: NetworkBudgetSnapshot; receipt: WorkerReplacementReceipt };
