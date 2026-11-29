import { getNetErrorDescription } from './constants';
import type {
  ParsedEvent,
  RequestTimeline,
  URLRequest,
} from './parser';
import { readRequestNetError } from './requestNetError';
import { collectRequestOutcome } from './requestOutcome';
import {
  createStableSequenceFingerprint,
  netlogEventIdentity,
} from './stableFingerprint';
import {
  classifyLifecycleStage,
  type LifecycleStageName,
} from './requestLifecycle';
import { ChunkedNumericColumn } from '../../workers/chunkedNumericColumn';
import {
  extractDnsHostFromParams,
  normalizeDnsHostCandidate,
} from './dnsAnswerCandidates';

const REQUEST_EVENT_PREVIEW_LIMIT = 30;

interface CompactRequestEvent {
  eventIndex: number;
  originalEventId?: number;
  time: number;
  type: number;
  typeName: string;
  sourceId: number;
  sourceType: number;
  sourceTypeName: string;
  phase: number;
  phaseName: string;
  dependencyId?: number;
  streamId?: number;
  host?: string;
  url?: string;
  method?: string;
  statusCode?: number;
  resolvedIp?: string;
  remoteIp?: string;
  identityError?: number;
  netError?: number;
  address?: string;
  durationMs?: number;
}

class StringInterner {
  private readonly values = [''];
  private readonly ids = new Map<string, number>();

  add(value: string | undefined): number {
    if (!value) return 0;
    const existing = this.ids.get(value);
    if (existing !== undefined) return existing;
    const id = this.values.length;
    this.values.push(value);
    this.ids.set(value, id);
    return id;
  }

  get(id: number | undefined): string | undefined {
    return id ? this.values[id] : undefined;
  }
}

class CompactRequestEventStore {
  private readonly originalEventIds = new Map<number, number>();
  private readonly strings = new StringInterner();
  private readonly time = new ChunkedNumericColumn(Float64Array);
  private readonly type = new ChunkedNumericColumn(Uint32Array);
  private readonly typeName = new ChunkedNumericColumn(Uint32Array);
  private readonly sourceId = new ChunkedNumericColumn(Uint32Array);
  private readonly sourceType = new ChunkedNumericColumn(Uint32Array);
  private readonly sourceTypeName = new ChunkedNumericColumn(Uint32Array);
  private readonly phase = new ChunkedNumericColumn(Uint8Array);
  private readonly phaseName = new ChunkedNumericColumn(Uint32Array);
  private readonly dependencyIds = new Map<number, number>();
  private readonly streamIds = new Map<number, number>();
  private readonly hosts = new Map<number, string>();
  private readonly methods = new Map<number, string>();
  private readonly statusCodes = new Map<number, number>();
  private readonly resolvedIps = new Map<number, string>();
  private readonly remoteIps = new Map<number, string>();
  private readonly identityErrors = new Map<number, number>();
  private readonly netErrors = new Map<number, number>();
  private readonly addresses = new Map<number, string>();
  private readonly durations = new Map<number, number>();

  get length(): number {
    return this.time.length;
  }

  push(fact: CompactRequestEvent): void {
    const eventIndex = this.time.length;
    if (fact.originalEventId !== undefined && fact.originalEventId !== eventIndex) this.originalEventIds.set(eventIndex, fact.originalEventId);
    this.time.push(fact.time);
    this.type.push(fact.type);
    this.typeName.push(this.strings.add(fact.typeName));
    this.sourceId.push(fact.sourceId);
    this.sourceType.push(fact.sourceType);
    this.sourceTypeName.push(this.strings.add(fact.sourceTypeName));
    this.phase.push(fact.phase);
    this.phaseName.push(this.strings.add(fact.phaseName));
    if (fact.dependencyId !== undefined) this.dependencyIds.set(eventIndex, fact.dependencyId);
    if (fact.streamId !== undefined) this.streamIds.set(eventIndex, fact.streamId);
    if (fact.host !== undefined) this.hosts.set(eventIndex, fact.host);
    if (fact.method !== undefined) this.methods.set(eventIndex, fact.method);
    if (fact.statusCode !== undefined) this.statusCodes.set(eventIndex, fact.statusCode);
    if (fact.resolvedIp !== undefined) this.resolvedIps.set(eventIndex, fact.resolvedIp);
    if (fact.remoteIp !== undefined) this.remoteIps.set(eventIndex, fact.remoteIp);
    if (fact.identityError !== undefined) this.identityErrors.set(eventIndex, fact.identityError);
    if (fact.netError !== undefined) this.netErrors.set(eventIndex, fact.netError);
    if (fact.address !== undefined) this.addresses.set(eventIndex, fact.address);
    if (fact.durationMs !== undefined) this.durations.set(eventIndex, fact.durationMs);
  }

  at(
    eventIndex: number,
    target = {} as CompactRequestEvent,
  ): CompactRequestEvent {
    target.eventIndex = eventIndex;
    target.originalEventId = this.originalEventIds.get(eventIndex) ?? eventIndex;
    target.time = this.time.at(eventIndex) ?? 0;
    target.type = this.type.at(eventIndex) || 0;
    target.typeName = this.strings.get(this.typeName.at(eventIndex)) || '';
    target.sourceId = this.sourceId.at(eventIndex) || 0;
    target.sourceType = this.sourceType.at(eventIndex) || 0;
    target.sourceTypeName = this.strings.get(this.sourceTypeName.at(eventIndex)) || '';
    target.phase = this.phase.at(eventIndex) || 0;
    target.phaseName = this.strings.get(this.phaseName.at(eventIndex)) || '';
    target.dependencyId = this.dependencyIds.get(eventIndex);
    target.streamId = this.streamIds.get(eventIndex);
    target.host = this.hosts.get(eventIndex);
    target.url = undefined;
    target.method = this.methods.get(eventIndex);
    target.statusCode = this.statusCodes.get(eventIndex);
    target.resolvedIp = this.resolvedIps.get(eventIndex);
    target.remoteIp = this.remoteIps.get(eventIndex);
    target.identityError = this.identityErrors.get(eventIndex);
    target.netError = this.netErrors.get(eventIndex);
    target.address = this.addresses.get(eventIndex);
    target.durationMs = this.durations.get(eventIndex);
    return target;
  }
}

interface PairedOperationState {
  stage: LifecycleStageName;
  sourceId: number;
  sourceTypeName: string;
  typeName: string;
  open: number[];
  selected?: CompletedOperation;
  latest?: CompletedOperation;
}

interface UnorderedOperationState {
  stage: LifecycleStageName;
  sourceId: number;
  sourceTypeName: string;
  typeName: string;
  boundaries: Array<{ time: number; phase: 'BEGIN' | 'END' }>;
}

interface CompletedOperation {
  stage: LifecycleStageName;
  sourceId: number;
  sourceTypeName: string;
  typeName: string;
  start: number;
  end: number;
  duration: number;
}

export interface RequestAccumulatorOutput {
  requests: URLRequest[];
  connectionFailures: Array<{
    requestId?: number;
    url: string;
    error: number;
    time: number;
  }>;
}

export interface RequestAccumulatorOptions {
  requestEventPreviewLimit?: number;
  onRequestEvent?: (request: URLRequest, eventIndex: number) => void;
}

function parseHeaders(headers: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  const lines = Array.isArray(headers)
    ? headers.map(String)
    : typeof headers === 'string'
      ? headers.split(/\r?\n/)
      : Object.entries(headers as Record<string, unknown>)
          .map(([key, value]) => `${key}: ${String(value)}`);
  for (const line of lines) {
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    result[line.slice(0, separator).trim().toLowerCase()] = line
      .slice(separator + 1)
      .trim();
  }
  return result;
}

function streamId(params: Record<string, unknown>): number | undefined {
  const value = Number(params.stream_id ?? params.streamId ?? params.spdy_stream_id);
  return Number.isFinite(value) ? value : undefined;
}

function compactEvent(event: ParsedEvent, eventIndex: number): CompactRequestEvent {
  const params = event.params || {};
  const dependencyId = Number(params.source_dependency?.id);
  const headers = parseHeaders(params.headers);
  const statusCode = Number(params.status_code);
  const durationMs = Number(params.duration_ms);
  const eventStreamId = streamId(params);
  const host = extractDnsHostFromParams(params);
  const identityError = Number(params.net_error ?? params.error_code ?? 0);
  const netError = readRequestNetError(params.net_error);
  return {
    eventIndex,
    originalEventId: event.originalEventId,
    time: event.time,
    type: event.type,
    typeName: event.typeName,
    sourceId: event.source.id,
    sourceType: event.source.type,
    sourceTypeName: event.source.typeName,
    phase: event.phase,
    phaseName: event.phaseName,
    ...(Number.isFinite(dependencyId) && dependencyId > 0 ? { dependencyId } : {}),
    ...(eventStreamId !== undefined ? { streamId: eventStreamId } : {}),
    ...(host ? { host } : {}),
    ...(typeof params.url === 'string' ? { url: params.url } : {}),
    ...(typeof params.method === 'string' ? { method: params.method } : {}),
    ...(Number.isFinite(statusCode) ? { statusCode } : {}),
    ...(headers['x-response-cinfo'] || headers['x-tt-cip'] || headers['x-lsc-source-ip']
      ? { resolvedIp: headers['x-response-cinfo'] || headers['x-tt-cip'] || headers['x-lsc-source-ip'] }
      : {}),
    ...(headers['x-response-sinfo'] ? { remoteIp: headers['x-response-sinfo'] } : {}),
    ...(identityError !== 0 ? { identityError } : {}),
    ...(netError !== undefined
      ? { netError }
      : {}),
    ...(typeof params.address === 'string' ? { address: params.address } : {}),
    ...(Number.isFinite(durationMs) ? { durationMs } : {}),
  };
}

function parsedPreview(fact: CompactRequestEvent): ParsedEvent {
  return {
    originalEventId: fact.originalEventId,
    time: fact.time,
    type: fact.type,
    typeName: fact.typeName,
    source: {
      id: fact.sourceId,
      type: fact.sourceType,
      typeName: fact.sourceTypeName,
    },
    phase: fact.phase,
    phaseName: fact.phaseName,
    params: {
      ...(fact.method ? { method: fact.method } : {}),
      ...(fact.statusCode !== undefined ? { status_code: fact.statusCode } : {}),
      ...(fact.streamId !== undefined ? { stream_id: fact.streamId } : {}),
      ...(fact.host ? { host: fact.host } : {}),
      ...(fact.netError !== undefined ? { net_error: fact.netError } : {}),
      ...(fact.address ? { address: fact.address } : {}),
      ...(fact.durationMs !== undefined ? { duration_ms: fact.durationMs } : {}),
    },
  };
}

const eventKeyBuffer = new ArrayBuffer(8);
const eventKeyView = new DataView(eventKeyBuffer);

function hashEventKey(
  requestId: number,
  fact: CompactRequestEvent,
): number {
  let hash = 0x811c9dc5;
  const acceptByte = (value: number) => {
    hash ^= value;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  };
  for (const value of [requestId, fact.type, fact.phase, fact.sourceId]) {
    eventKeyView.setFloat64(0, value);
    for (let offset = 0; offset < 8; offset += 1) {
      acceptByte(eventKeyView.getUint8(offset));
    }
  }
  eventKeyView.setFloat64(0, fact.time);
  for (let offset = 0; offset < 8; offset += 1) {
    acceptByte(eventKeyView.getUint8(offset));
  }
  return hash;
}

function sameEventKey(
  left: CompactRequestEvent,
  right: CompactRequestEvent,
): boolean {
  return left.type === right.type
    && left.phase === right.phase
    && (
      left.time === right.time
      || (Number.isNaN(left.time) && Number.isNaN(right.time))
    )
    && left.sourceId === right.sourceId;
}

function isSsl(fact: CompactRequestEvent): boolean {
  return fact.typeName.includes('SSL_') || fact.typeName.includes('TLS_');
}

function selectOperationPair(
  state: PairedOperationState,
  start: number,
  end: number,
): void {
  const operation: CompletedOperation = {
    stage: state.stage,
    sourceId: state.sourceId,
    sourceTypeName: state.sourceTypeName,
    typeName: state.typeName,
    start,
    end,
    duration: end - start,
  };
  if (
    !state.selected
    || operation.duration > state.selected.duration
    || (
      operation.duration === state.selected.duration
      && operation.start < state.selected.start
    )
  ) {
    state.selected = operation;
  }
  if (
    !state.latest
    || operation.end > state.latest.end
    || (
      operation.end === state.latest.end
      && operation.start > state.latest.start
    )
  ) {
    state.latest = operation;
  }
}

function operationKey(fact: CompactRequestEvent): string {
  return `${fact.sourceId}:${fact.type}:${fact.typeName}`;
}

function createPairedOperationState(fact: CompactRequestEvent): PairedOperationState {
  return {
    stage: classifyLifecycleStage(parsedPreview(fact)),
    sourceId: fact.sourceId,
    sourceTypeName: fact.sourceTypeName,
    typeName: fact.typeName,
    open: [],
  };
}

function recordOperationBoundary(
  states: Map<string, PairedOperationState>,
  fact: CompactRequestEvent,
): void {
  if (
    (fact.phaseName !== 'BEGIN' && fact.phaseName !== 'END')
    || !Number.isFinite(fact.time)
  ) {
    return;
  }
  const key = operationKey(fact);
  const state = states.get(key) || createPairedOperationState(fact);
  if (fact.phaseName === 'BEGIN') {
    state.open.push(fact.time);
  } else {
    const start = state.open.pop();
    if (start !== undefined && fact.time >= start) {
      selectOperationPair(state, start, fact.time);
    }
  }
  states.set(key, state);
}

function recordUnorderedOperationBoundary(
  states: Map<string, UnorderedOperationState>,
  fact: CompactRequestEvent,
): void {
  if (
    (fact.phaseName !== 'BEGIN' && fact.phaseName !== 'END')
    || !Number.isFinite(fact.time)
  ) {
    return;
  }
  const key = operationKey(fact);
  const state = states.get(key) || {
    stage: classifyLifecycleStage(parsedPreview(fact)),
    sourceId: fact.sourceId,
    sourceTypeName: fact.sourceTypeName,
    typeName: fact.typeName,
    boundaries: [],
  };
  state.boundaries.push({ time: fact.time, phase: fact.phaseName });
  states.set(key, state);
}

function completeUnorderedOperations(
  states: Map<string, UnorderedOperationState>,
): CompletedOperation[] {
  const pairedStates = new Map<string, PairedOperationState>();
  for (const [key, unordered] of states) {
    const paired: PairedOperationState = {
      stage: unordered.stage,
      sourceId: unordered.sourceId,
      sourceTypeName: unordered.sourceTypeName,
      typeName: unordered.typeName,
      open: [],
    };
    const boundaries = [...unordered.boundaries].sort((left, right) => (
      left.time - right.time
      || (left.phase === right.phase ? 0 : left.phase === 'BEGIN' ? -1 : 1)
    ));
    for (const boundary of boundaries) {
      if (boundary.phase === 'BEGIN') {
        paired.open.push(boundary.time);
      } else {
        const start = paired.open.pop();
        if (start !== undefined && boundary.time >= start) {
          selectOperationPair(paired, start, boundary.time);
        }
      }
    }
    pairedStates.set(key, paired);
  }
  return completeOperations(pairedStates);
}

function completeOperations(
  states: Map<string, PairedOperationState>,
): CompletedOperation[] {
  const completed: CompletedOperation[] = [];
  for (const state of states.values()) {
    if (state.selected) completed.push(state.selected);
    if (state.latest && state.latest !== state.selected) completed.push(state.latest);
  }
  return completed;
}

function longestOperation(
  operations: CompletedOperation[],
  predicate: (operation: CompletedOperation) => boolean,
): CompletedOperation | undefined {
  let selected: CompletedOperation | undefined;
  for (const operation of operations) {
    if (!predicate(operation)) continue;
    if (
      !selected
      || operation.duration > selected.duration
      || (
        operation.duration === selected.duration
        && operation.start < selected.start
      )
    ) {
      selected = operation;
    }
  }
  return selected;
}

function latestOperation(
  operations: CompletedOperation[],
  predicate: (operation: CompletedOperation) => boolean,
): CompletedOperation | undefined {
  let selected: CompletedOperation | undefined;
  for (const operation of operations) {
    if (!predicate(operation)) continue;
    if (
      !selected
      || operation.end > selected.end
      || (
        operation.end === selected.end
        && operation.start > selected.start
      )
    ) {
      selected = operation;
    }
  }
  return selected;
}

function phaseInfo(operation: CompletedOperation | undefined) {
  return operation
    ? {
        start: operation.start,
        end: operation.end,
        duration: operation.duration,
      }
    : undefined;
}

function buildTimeline(operations: CompletedOperation[]): RequestTimeline {
  const timeline: RequestTimeline = {};
  const dns = longestOperation(operations, operation => operation.stage === 'dns');
  const connect = longestOperation(
    operations,
    operation => operation.stage === 'tcp' || operation.stage === 'socket',
  );
  const ssl = longestOperation(operations, operation => operation.stage === 'tls');
  const send = latestOperation(
    operations,
    operation => operation.typeName.includes('SEND_REQUEST_')
      || operation.typeName.includes('HTTP_TRANSACTION_SEND_'),
  );
  const headers = latestOperation(
    operations,
    operation => operation.typeName.includes('READ_RESPONSE_HEADERS')
      || operation.typeName.includes('READ_HEADERS'),
  );
  const body = latestOperation(
    operations,
    operation => operation.typeName.includes('READ_BODY')
      || operation.typeName.includes('READ_DATA'),
  );

  if (dns) timeline.dns = phaseInfo(dns);
  if (connect) timeline.connect = phaseInfo(connect);
  if (ssl) timeline.ssl = phaseInfo(ssl);
  if (send) timeline.send = phaseInfo(send);
  if (send && headers && headers.end > send.end) {
    timeline.wait = {
      start: send.end,
      end: headers.end,
      duration: headers.end - send.end,
    };
  }
  if (headers && body && body.end > headers.end) {
    timeline.download = {
      start: headers.end,
      end: body.end,
      duration: body.end - headers.end,
    };
  }
  return timeline;
}

function buildLifecycleStageDurations(
  operations: CompletedOperation[],
): Record<string, number> {
  const durations: Record<string, number> = {};
  for (const operation of operations) {
    if (operation.typeName === 'REQUEST_ALIVE') continue;
    durations[operation.stage] = Math.max(
      durations[operation.stage] || 0,
      operation.duration,
    );
  }
  return durations;
}

export function createRequestAccumulator(options: RequestAccumulatorOptions = {}) {
  const requestEventPreviewLimit = options.requestEventPreviewLimit
    ?? REQUEST_EVENT_PREVIEW_LIMIT;
  const facts = new CompactRequestEventStore();
  const requests = new Map<number, URLRequest>();
  const ownerGraph = new Map<number, Set<number>>();
  const dependencies = new Map<number, Set<number>>();
  const sourceTypeNames = new Map<number, string>();
  const outcomes = new Map<number, ReturnType<typeof collectRequestOutcome>>();
  const requestAliveStarts = new Map<number, number>();
  let factsChronological = true;
  let lastFiniteEventTime: number | undefined;

  const link = (left: number, right: number) => {
    if (!ownerGraph.has(left)) ownerGraph.set(left, new Set());
    if (!ownerGraph.has(right)) ownerGraph.set(right, new Set());
    ownerGraph.get(left)!.add(right);
    ownerGraph.get(right)!.add(left);
    if (!dependencies.has(left)) dependencies.set(left, new Set());
    dependencies.get(left)!.add(right);
  };

  const accept = (event: ParsedEvent) => {
    const fact = compactEvent(event, facts.length);
    if (Number.isFinite(fact.time)) {
      if (lastFiniteEventTime !== undefined && fact.time < lastFiniteEventTime) {
        factsChronological = false;
      }
      lastFiniteEventTime = fact.time;
    }
    facts.push(fact);
    if (!sourceTypeNames.has(fact.sourceId)) {
      sourceTypeNames.set(fact.sourceId, fact.sourceTypeName);
    }
    if (fact.dependencyId) link(fact.sourceId, fact.dependencyId);
    if (
      fact.sourceTypeName === 'URL_REQUEST'
      && fact.url
      && !requests.has(fact.sourceId)
    ) {
      requests.set(fact.sourceId, {
        id: fact.sourceId,
        url: fact.url,
        method: fact.method || 'GET',
        startTime: fact.time,
        status: 'pending',
        events: [],
        eventCount: 0,
        timeline: {},
        resolvedIp: null,
        remoteIp: null,
      });
    }
  };

  const finish = (): RequestAccumulatorOutput => {
    const owners = new Map<number, Set<number>>();
    const requestIds = new Set(requests.keys());
    requestIds.forEach(requestId => owners.set(requestId, new Set([requestId])));
    const visitedSources = new Set<number>();
    for (const sourceId of ownerGraph.keys()) {
      if (requestIds.has(sourceId) || visitedSources.has(sourceId)) continue;
      const component: number[] = [];
      const adjacentRequests = new Set<number>();
      const queue = [sourceId];
      visitedSources.add(sourceId);
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const current = queue[cursor];
        component.push(current);
        for (const next of ownerGraph.get(current) || []) {
          if (requestIds.has(next)) {
            adjacentRequests.add(next);
          } else if (!visitedSources.has(next)) {
            visitedSources.add(next);
            queue.push(next);
          }
        }
      }
      component.forEach(componentSourceId => {
        owners.set(componentSourceId, new Set(adjacentRequests));
      });
    }
    const sourcesByRequest = new Map<number, number[]>();
    const requestsByDiagnosticSource = new Map<number, number[]>();
    for (const requestId of requests.keys()) {
      const queue = [requestId];
      const seen = new Set(queue);
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const current = queue[cursor];
        const requestIds = requestsByDiagnosticSource.get(current) || [];
        requestIds.push(requestId);
        requestsByDiagnosticSource.set(current, requestIds);
        for (const next of dependencies.get(current) || []) {
          if (seen.has(next)) continue;
          seen.add(next);
          queue.push(next);
        }
      }
      sourcesByRequest.set(requestId, queue);
    }
    const eventKeyBuckets = new Map<number, number | number[]>();
    const eventOwners = new ChunkedNumericColumn(Float64Array);
    for (let eventIndex = 0; eventIndex < facts.length; eventIndex += 1) {
      eventOwners.push(0);
    }
    const fingerprints = new Map<number, ReturnType<typeof createStableSequenceFingerprint>>();
    const streamIds = new Map<number, Set<number>>();
    const requestIdsByStreamId = new Map<number, Set<number>>();
    const requestIdsByHost = new Map<string, Set<number>>();
    for (const request of requests.values()) {
      const host = normalizeDnsHostCandidate(request.url);
      if (!host) continue;
      const requestIdsForHost = requestIdsByHost.get(host) || new Set<number>();
      requestIdsForHost.add(request.id);
      requestIdsByHost.set(host, requestIdsForHost);
    }
    const operationStates = new Map<number, Map<string, PairedOperationState>>();
    const unorderedOperationStates = new Map<number, Map<string, UnorderedOperationState>>();
    const protocolFlags = new Map<number, {
      quic: boolean;
      http2: boolean;
      ssl: boolean;
    }>();
    const connectionFailures: RequestAccumulatorOutput['connectionFailures'] = [];

    const appendRequestSequence = (
      request: URLRequest,
      fact: CompactRequestEvent,
    ): boolean => {
      const hash = hashEventKey(request.id, fact);
      const bucket = eventKeyBuckets.get(hash);
      const isDuplicate = (candidateIndex: number) => (
          eventOwners.at(candidateIndex) === request.id
          && sameEventKey(facts.at(candidateIndex), fact)
      );
      if (
        (typeof bucket === 'number' && isDuplicate(bucket))
        || (Array.isArray(bucket) && bucket.some(isDuplicate))
      ) {
        return false;
      }
      eventOwners.set(fact.eventIndex, request.id);
      if (bucket === undefined) {
        eventKeyBuckets.set(hash, fact.eventIndex);
      } else if (Array.isArray(bucket)) {
        bucket.push(fact.eventIndex);
      } else {
        eventKeyBuckets.set(hash, [bucket, fact.eventIndex]);
      }

      const preview = parsedPreview(fact);
      if (request.events.length < requestEventPreviewLimit) {
        request.events.push(preview);
      }
      options.onRequestEvent?.(request, fact.eventIndex);
      request.eventCount = (request.eventCount || 0) + 1;
      const fingerprint = fingerprints.get(request.id)
        || createStableSequenceFingerprint();
      fingerprint.accept(netlogEventIdentity(preview));
      fingerprints.set(request.id, fingerprint);
      return true;
    };

    const resolveRequest = (fact: CompactRequestEvent): URLRequest | undefined => {
      if (fact.sourceTypeName === 'URL_REQUEST') return requests.get(fact.sourceId);
      let candidateIds = owners.get(fact.sourceId) || new Set<number>();
      if (candidateIds.size <= 1) {
        const requestId = candidateIds.values().next().value as number | undefined;
        return requestId === undefined ? undefined : requests.get(requestId);
      }
      const intersection = (
        left: Set<number>,
        right: Set<number> | undefined,
      ): Set<number> => {
        if (!right || right.size === 0) return new Set();
        const [smaller, larger] = left.size <= right.size
          ? [left, right]
          : [right, left];
        const result = new Set<number>();
        smaller.forEach(value => {
          if (larger.has(value)) result.add(value);
        });
        return result;
      };
      if (fact.streamId !== undefined) {
        const matches = intersection(
          candidateIds,
          requestIdsByStreamId.get(fact.streamId),
        );
        if (matches.size === 1) return requests.get(matches.values().next().value);
        if (matches.size > 1) candidateIds = matches;
      }
      if (fact.host) {
        const matches = intersection(candidateIds, requestIdsByHost.get(fact.host));
        if (matches.size === 1) return requests.get(matches.values().next().value);
        if (matches.size > 1) candidateIds = matches;
      }
      return candidateIds.size === 1
        ? requests.get(candidateIds.values().next().value)
        : undefined;
    };

    const analysisFact = {} as CompactRequestEvent;
    for (let eventIndex = 0; eventIndex < facts.length; eventIndex += 1) {
      const fact = facts.at(eventIndex, analysisFact);
      const request = resolveRequest(fact);
      if (!request) continue;
      if (!appendRequestSequence(request, fact)) continue;

      if (fact.sourceTypeName === 'URL_REQUEST') {
        const preview = parsedPreview(fact);
        outcomes.set(
          fact.sourceId,
          collectRequestOutcome(outcomes.get(fact.sourceId), preview, fact.originalEventId ?? fact.eventIndex),
        );
        if (
          fact.typeName === 'REQUEST_ALIVE'
          && fact.phaseName === 'BEGIN'
          && Number.isFinite(fact.time)
        ) {
          const previous = requestAliveStarts.get(fact.sourceId);
          if (previous === undefined || fact.time < previous) {
            requestAliveStarts.set(fact.sourceId, fact.time);
          }
        }
      }

      if (fact.streamId !== undefined) {
        const ids = streamIds.get(request.id) || new Set<number>();
        ids.add(fact.streamId);
        streamIds.set(request.id, ids);
        const requestIdsForStream = requestIdsByStreamId.get(fact.streamId)
          || new Set<number>();
        requestIdsForStream.add(request.id);
        requestIdsByStreamId.set(fact.streamId, requestIdsForStream);
      }
      const flags = protocolFlags.get(request.id) || {
        quic: false,
        http2: false,
        ssl: false,
      };
      flags.quic = flags.quic
        || fact.typeName.includes('QUIC_')
        || fact.sourceTypeName.includes('QUIC');
      flags.http2 = flags.http2
        || fact.sourceTypeName === 'HTTP2_SESSION'
        || fact.typeName.includes('HTTP2_')
        || fact.typeName.includes('HTTP/2_');
      flags.ssl = flags.ssl
        || isSsl(fact)
        || fact.sourceTypeName === 'SSL_CONNECT_JOB'
        || fact.sourceTypeName === 'SSL_CONNECT';
      protocolFlags.set(request.id, flags);
      if (fact.method && fact.sourceTypeName === 'URL_REQUEST') {
        request.method = fact.method;
      }
      if (
        fact.typeName === 'HTTP_TRANSACTION_READ_RESPONSE_HEADERS'
        || fact.typeName === 'HTTP_TRANSACTION_READ_HEADERS'
      ) {
        request.status = fact.statusCode ? String(fact.statusCode) : 'completed';
        request.statusCode = fact.statusCode ?? request.statusCode;
        request.resolvedIp = request.resolvedIp || fact.resolvedIp || null;
        request.remoteIp = request.remoteIp || fact.remoteIp || null;
      }
      if (factsChronological) {
        const requestOperations = operationStates.get(request.id) || new Map();
        recordOperationBoundary(requestOperations, fact);
        operationStates.set(request.id, requestOperations);
      } else {
        const requestOperations = unorderedOperationStates.get(request.id) || new Map();
        recordUnorderedOperationBoundary(requestOperations, fact);
        unorderedOperationStates.set(request.id, requestOperations);
      }
    }

    const output = Array.from(requests.values());
    for (const request of output) {
      request.outcome = outcomes.get(request.id);
      // Intermediate job/socket errors remain evidence, but only the latest
      // URL_REQUEST lifetime result may enter final-failure consumers.
      if (request.outcome?.state === 'failed' && request.outcome.terminalCode !== undefined
        && request.outcome.terminalTime !== undefined) {
        request.error = request.outcome.terminalCode;
        request.errorDesc = getNetErrorDescription(request.error);
        request.status = 'error';
        connectionFailures.push({
          requestId: request.id, url: request.url, error: request.error,
          time: request.outcome.terminalTime,
        });
      } else if (request.outcome?.state === 'succeeded') {
        request.status = request.statusCode !== undefined ? String(request.statusCode) : 'completed';
      } else if (request.outcome?.state === 'cancelled') {
        request.status = 'cancelled';
      }
      if (
        request.outcome?.terminalTime !== undefined
        && Number.isFinite(request.outcome.terminalTime)
      ) {
        const lifecycleStart = requestAliveStarts.get(request.id) ?? request.startTime;
        if (request.outcome.terminalTime >= lifecycleStart) {
          request.startTime = lifecycleStart;
          request.endTime = request.outcome.terminalTime;
          request.duration = request.endTime - request.startTime;
        }
      }
      request.eventSequenceFingerprint = fingerprints.get(request.id)?.finish();
      request.relatedSourceIds = sourcesByRequest.get(request.id) || [request.id];
      request.relatedSourceTypeNames = Array.from(new Set(
        request.relatedSourceIds
          .map(sourceId => sourceTypeNames.get(sourceId))
          .filter((name): name is string => Boolean(name)),
      ));
      const completedOperations = factsChronological
        ? completeOperations(operationStates.get(request.id) || new Map())
        : completeUnorderedOperations(unorderedOperationStates.get(request.id) || new Map());
      request.lifecycleStageDurations = buildLifecycleStageDurations(completedOperations);
      request.timeline = buildTimeline(completedOperations);
      const flags = protocolFlags.get(request.id);
      if (flags?.quic) {
        request.protocol = 'QUIC';
      } else if (flags?.http2) {
        request.protocol = 'HTTP/2';
      }
    }

    return { requests: output, connectionFailures };
  };

  return { accept, finish };
}
