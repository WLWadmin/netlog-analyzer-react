import type { TraceTaskPhase } from '../parsers/trace/types';
import { isWorkbenchRequest, isWorkbenchResponse } from '../workbench/spike/protocolGuards';
import type {
  TraceWorkerRequest,
  TraceWorkerResponse,
} from './traceWorkerProtocols';

const TRACE_PHASES: TraceTaskPhase[] = [
  'sniffing-source',
  'reading-file',
  'decompressing',
  'parsing-json',
  'validating-trace',
  'summarizing-intake',
  'scan-events',
  'finalize-contexts',
  'build-facts',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isSource(value: unknown): boolean {
  return isRecord(value)
    && isString(value.sourceId)
    && value.parserId === 'trace'
    && isString(value.fingerprint);
}

function isOperation(value: unknown): boolean {
  return isRecord(value)
    && hasOnlyKeys(value, ['requestId', 'sourceToken', 'sessionId', 'sessionRevision'])
    && isString(value.requestId) && isString(value.sourceToken) && isString(value.sessionId)
    && Number.isSafeInteger(value.sessionRevision) && Number(value.sessionRevision) > 0;
}

export function isTraceWorkerRequest(value: unknown): value is TraceWorkerRequest {
  if (!isRecord(value) || !isString(value.type) || !isString(value.taskId)) return false;
  if (value.type === 'commit-workbench-source' || value.type === 'cancel-workbench-source') {
    return hasOnlyKeys(value, ['type', 'taskId', 'operation']) && isOperation(value.operation);
  }
  if (value.type === 'cancel-trace-task') {
    return hasOnlyKeys(value, ['type', 'taskId']);
  }
  if (value.type === 'workbench-request') {
    return hasOnlyKeys(value, ['type', 'taskId', 'request'])
      && isWorkbenchRequest(value.request);
  }
  if (value.type === 'workbench-source-file') {
    return hasOnlyKeys(value, ['type', 'taskId', 'request', 'file'])
      && isWorkbenchRequest(value.request)
      && isRecord(value.request)
      && (
        value.request.type === 'add-source'
        || value.request.type === 'replace-source'
        || value.request.type === 'add-comparison-baseline'
      )
      && typeof File !== 'undefined'
      && value.file instanceof File;
  }
  return hasOnlyKeys(value, [
    'type', 'taskId', 'file', 'stream', 'container', 'hint', 'keepWorkbenchAlive',
  ])
    && value.type === 'inspect-trace-upload'
    && (value.hint === 'trace' || value.hint === 'json-auto')
    && typeof value.keepWorkbenchAlive === 'boolean'
    && typeof File !== 'undefined'
    && value.file instanceof File
    && (
      value.stream === undefined
      || (
        isRecord(value.stream)
        && typeof value.stream.getReader === 'function'
      )
    )
    && (
      value.container === undefined
      || value.container === 'plain'
      || value.container === 'gzip'
    );
}

export function isTraceWorkerResponse(value: unknown): value is TraceWorkerResponse {
  if (!isRecord(value) || !isString(value.type) || !isString(value.taskId)) return false;
  switch (value.type) {
    case 'workbench-source-ready':
    case 'workbench-source-settled':
      return hasOnlyKeys(value, ['type', 'taskId', 'operation']) && isOperation(value.operation);
    case 'trace-progress':
      return isRecord(value.progress)
        && typeof value.progress.phase === 'string'
        && TRACE_PHASES.includes(value.progress.phase as TraceTaskPhase)
        && (
          value.progress.processedBytes === undefined
          || isNonNegativeNumber(value.progress.processedBytes)
        )
        && (
          value.progress.totalBytes === undefined
          || isNonNegativeNumber(value.progress.totalBytes)
        )
        && (
          value.progress.processedEvents === undefined
          || isNonNegativeNumber(value.progress.processedEvents)
        )
        && (
          value.progress.totalEvents === undefined
          || isNonNegativeNumber(value.progress.totalEvents)
        );
    case 'trace-analysis-result':
      return isRecord(value.result)
        && isRecord(value.result.intake)
        && isRecord(value.result.context)
        && isRecord(value.result.diagnosis)
        && (value.workbenchSource === undefined || isSource(value.workbenchSource));
    case 'detected-source':
      return (value.source === 'har' || value.source === 'netlog')
        && (value.encoding === 'plain-json' || value.encoding === 'gzip-json');
    case 'source-unresolved':
      return true;
    case 'trace-error':
      return isRecord(value.error)
        && isString(value.error.code)
        && typeof value.error.stage === 'string'
        && TRACE_PHASES.includes(value.error.stage as TraceTaskPhase)
        && isString(value.error.message)
        && typeof value.error.recoverable === 'boolean';
    case 'workbench-response':
      return isWorkbenchResponse(value.response);
    default:
      return false;
  }
}
