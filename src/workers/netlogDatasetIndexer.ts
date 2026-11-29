import type { DnsIpEvidenceSummary } from '../diagnosis/ipEvidence';
import { fatalFileQuality, FileQualityError, readNetlogTime } from '../parsers/shared/fileQuality';
import { createNetlogEventQuality } from '../parsers/netlog/eventQuality';
import { isRecord } from '../parsers/shared/rootFormatGuard';
import { createJsonPrimitiveGuard } from '../parsers/shared/jsonPrimitiveGuard';
import { createNetlogEndpointEvidenceReducer } from './netlogEndpointEvidenceReducer';
import { createNetlogDnsStateReducer } from './netlogDnsStateReducer';
import { createNetlogProxyStateReducer } from './netlogProxyStateReducer';
import { createNetlogQuicStateReducer } from './netlogQuicStateReducer';
import { createNetlogHttp2StateReducer } from './netlogHttp2StateReducer';
import { canProbeSocketParamsFromEventJson, createNetlogSocketsStateReducer } from './netlogSocketsStateReducer';
import { createNetlogCacheStateReducer } from './netlogCacheStateReducer';
import { createNetlogAltSvcStateReducer } from './netlogAltSvcStateReducer';
import { createNetlogStreamPoolStateReducer } from './netlogStreamPoolStateReducer';
import { createNetlogReportingStateReducer } from './netlogReportingStateReducer';
import { buildNetlogTimelineView } from './netlogTimelineView';
import { createNetlogModulesStateReducer } from './netlogModulesStateReducer';
import { createNetlogPrerenderStateReducer } from './netlogPrerenderStateReducer';
import type { DataLoadedView, DnsStateView, ProxyStateView, QuicStateView, Http2StateView, SocketsStateView, CacheStateView, AltSvcStateView, StreamPoolStateView, ReportingStateView, TimelineStateView, ModulesStateView, PrerenderStateView } from './netlogDatasetViews';
import { isLightweightCountEventName } from './netlogLightweightEvents';
import type { NetlogDatasetParseSkipStats } from './netlogDatasetTypes';
import {
  extractSourceId,
  extractSourceTypeId,
  extractTopLevelNumberLikeField,
  extractTopLevelNumericField,
  hasNetlogErrorMarker,
  hasNetlogSourceDependencyMarker,
  canSafelyProbeNetlogEvent,
} from './netlogEventJsonProbe';
import {
  ChunkedNumericColumn,
  numericColumnAt,
  numericColumnValues,
  type NumericColumn,
} from './chunkedNumericColumn';

export interface CompactEventIndex {
  qualityReport?: import('../parsers/shared/fileQuality').FileQualityReport;
  count: number;
  time: NumericColumn;
  typeId: NumericColumn;
  sourceTypeId: NumericColumn;
  sourceId: NumericColumn;
  phase: NumericColumn;
  flags: NumericColumn;
  byteStart: NumericColumn;
  byteEnd: NumericColumn;
  eventTypeNames?: Record<number, string>;
  sourceTypeNames?: Record<number, string>;
  sourceDependencyFrom?: NumericColumn;
  sourceDependencyTo?: NumericColumn;
  sourceDependencyEventId?: NumericColumn;
  sourceUrls?: Record<number, string>;
  sourceHosts?: Record<number, string>;
  sourceErrorCodes?: Record<number, number>;
  sourceFirstEventId?: Record<number, number>;
  sourceLastEventId?: Record<number, number>;
  timeTickOffset?: number;
  topLevelValueRanges?: Record<string, { byteStart: number; byteEnd: number }>;
  typePostings?: CompactPostingIndex;
  errorEventIds?: Uint32Array;
  sourceAdjacency?: CompactPostingIndex;
}

export interface CompactPostingIndex {
  keys: Uint32Array;
  starts: Uint32Array;
  items: Uint32Array;
}

export interface NetlogDatasetIndexResult {
  index: CompactEventIndex;
  parseSkipStats: NetlogDatasetParseSkipStats;
  endpointEvidence: DnsIpEvidenceSummary;
  dataLoaded: DataLoadedView;
  dnsState: DnsStateView;
  proxyState: ProxyStateView;
  quicState: QuicStateView;
  http2State: Http2StateView;
  socketsState: SocketsStateView;
  cacheState: CacheStateView;
  altSvcState: AltSvcStateView;
  streamPoolState: StreamPoolStateView;
  reportingState: ReportingStateView;
  timelineState: TimelineStateView;
  modulesState: ModulesStateView;
  prerenderState: PrerenderStateView;
}

export interface NetlogIndexableFile {
  name?: string;
  size: number;
  stream(): ReadableStream<Uint8Array>;
  slice(start?: number, end?: number): Blob;
}

export interface NetlogCompactEventIndexOptions {
  beforeAllocate?: (bytes: number) => void;
  stream?: ReadableStream<Uint8Array>;
  onTopLevelField?: (key: string, value: unknown) => void;
  onEvent?: (event: unknown, trace: { eventId: number; byteStart: number; byteEnd: number; eventRoot: string }) => void;
  onLightweightEvent?: (typeId: number, sourceTypeId: number | undefined, trace: { eventId: number; byteStart: number; byteEnd: number; typeName: string }) => void;
  onProgress?: (bytesRead: number, eventCount: number) => void;
}

const QUOTE = 34;
const BACKSLASH = 92;
const LEFT_BRACE = 123;
const RIGHT_BRACE = 125;
const LEFT_BRACKET = 91;
const RIGHT_BRACKET = 93;
const COLON = 58;
const COMMA = 44;

function isWhitespaceByte(byte: number): boolean {
  return byte === 32 || byte === 10 || byte === 13 || byte === 9;
}

function decodeAscii(bytes: number[]): string {
  return String.fromCharCode(...bytes);
}

function emptyIndex(beforeAllocate?: (bytes: number) => void): CompactEventIndex {
  return {
    count: 0,
    time: new ChunkedNumericColumn(Float64Array, 65536, beforeAllocate),
    typeId: new ChunkedNumericColumn(Uint32Array, 65536, beforeAllocate),
    sourceTypeId: new ChunkedNumericColumn(Uint32Array, 65536, beforeAllocate),
    sourceId: new ChunkedNumericColumn(Uint32Array, 65536, beforeAllocate),
    phase: new ChunkedNumericColumn(Uint8Array, 65536, beforeAllocate),
    flags: new ChunkedNumericColumn(Uint8Array, 65536, beforeAllocate),
    byteStart: new ChunkedNumericColumn(Float64Array, 65536, beforeAllocate),
    byteEnd: new ChunkedNumericColumn(Float64Array, 65536, beforeAllocate),
    eventTypeNames: {},
    sourceTypeNames: {},
    sourceDependencyFrom: new ChunkedNumericColumn(Uint32Array, 65536, beforeAllocate),
    sourceDependencyTo: new ChunkedNumericColumn(Uint32Array, 65536, beforeAllocate),
    sourceDependencyEventId: new ChunkedNumericColumn(Uint32Array, 65536, beforeAllocate),
    sourceUrls: {},
    sourceHosts: {},
    sourceErrorCodes: {},
    sourceFirstEventId: {},
    sourceLastEventId: {},
    topLevelValueRanges: {},
  };
}

function appendColumn(column: NumericColumn | undefined, value: number): void {
  if (column instanceof ChunkedNumericColumn) {
    column.push(value);
    return;
  }
  if (Array.isArray(column)) {
    column.push(value);
  }
}

function forEachNumericValue(
  column: NumericColumn,
  callback: (value: number, index: number) => void,
): void {
  if (column instanceof ChunkedNumericColumn) {
    let baseIndex = 0;
    let remaining = column.length;
    for (const chunk of column.getChunks()) {
      const limit = Math.min(chunk.length, remaining);
      for (let offset = 0; offset < limit; offset += 1) {
        callback(chunk[offset], baseIndex + offset);
      }
      baseIndex += limit;
      remaining -= limit;
    }
    return;
  }
  column.forEach(callback);
}

function buildPostingIndex(column: NumericColumn): CompactPostingIndex {
  const counts = new Map<number, number>();
  forEachNumericValue(column, value => {
    counts.set(value, (counts.get(value) || 0) + 1);
  });
  const sortedKeys = Array.from(counts.keys()).sort((left, right) => left - right);
  const keys = Uint32Array.from(sortedKeys);
  const starts = new Uint32Array(keys.length + 1);
  const positions = new Map<number, number>();
  for (let index = 0; index < keys.length; index += 1) {
    starts[index + 1] = starts[index] + counts.get(keys[index])!;
    positions.set(keys[index], index);
  }
  const cursors = starts.slice(0, keys.length);
  const items = new Uint32Array(starts[keys.length]);
  forEachNumericValue(column, (value, eventId) => {
    const keyIndex = positions.get(value)!;
    items[cursors[keyIndex]] = eventId;
    cursors[keyIndex] += 1;
  });
  return { keys, starts, items };
}

function buildErrorEventIds(flags: NumericColumn): Uint32Array {
  let count = 0;
  forEachNumericValue(flags, value => {
    if (value === 1) count += 1;
  });
  const eventIds = new Uint32Array(count);
  let cursor = 0;
  forEachNumericValue(flags, (value, eventId) => {
    if (value === 1) {
      eventIds[cursor] = eventId;
      cursor += 1;
    }
  });
  return eventIds;
}

function buildSourceAdjacency(index: CompactEventIndex): CompactPostingIndex {
  const from = index.sourceDependencyFrom;
  const to = index.sourceDependencyTo;
  if (!from || !to) {
    return {
      keys: new Uint32Array(),
      starts: new Uint32Array(1),
      items: new Uint32Array(),
    };
  }
  const counts = new Map<number, number>();
  for (let edgeId = 0; edgeId < from.length; edgeId += 1) {
    const sourceId = numericColumnAt(from, edgeId);
    const dependencyId = numericColumnAt(to, edgeId);
    if (!sourceId || !dependencyId) continue;
    counts.set(sourceId, (counts.get(sourceId) || 0) + 1);
    counts.set(dependencyId, (counts.get(dependencyId) || 0) + 1);
  }
  const sortedKeys = Array.from(counts.keys()).sort((left, right) => left - right);
  const keys = Uint32Array.from(sortedKeys);
  const starts = new Uint32Array(keys.length + 1);
  const positions = new Map<number, number>();
  for (let index = 0; index < keys.length; index += 1) {
    starts[index + 1] = starts[index] + counts.get(keys[index])!;
    positions.set(keys[index], index);
  }
  const items = new Uint32Array(starts[keys.length]);
  const cursors = starts.slice(0, keys.length);
  for (let edgeId = 0; edgeId < from.length; edgeId += 1) {
    const sourceId = numericColumnAt(from, edgeId);
    const dependencyId = numericColumnAt(to, edgeId);
    if (!sourceId || !dependencyId) continue;
    const sourceIndex = positions.get(sourceId)!;
    const dependencyIndex = positions.get(dependencyId)!;
    items[cursors[sourceIndex]] = dependencyId;
    cursors[sourceIndex] += 1;
    items[cursors[dependencyIndex]] = sourceId;
    cursors[dependencyIndex] += 1;
  }
  return { keys, starts, items };
}

export function buildNetlogSecondaryIndexes(index: CompactEventIndex): void {
  index.typePostings = buildPostingIndex(index.typeId);
  index.errorEventIds = buildErrorEventIds(index.flags);
  index.sourceAdjacency = buildSourceAdjacency(index);
}

function extractSourceIdFromObject(value: Record<string, unknown>): number | undefined {
  const id = Number(value.id ?? value.source_id ?? value.sourceId);
  return Number.isFinite(id) && id > 0 ? id : undefined;
}

function extractDependencySourceIds(params: Record<string, unknown> | undefined): number[] {
  if (!params || typeof params !== 'object') return [];
  const roots = [
    params.source_dependency,
    params.sourceDependency,
    params.source_dependencies,
    params.sourceDependencies,
    params.dependencies,
  ].filter(value => value !== undefined);
  const ids = new Set<number>();
  const visit = (node: unknown, depth = 0) => {
    if (!node || depth > 5) return;
    if (Array.isArray(node)) {
      node.forEach(item => visit(item, depth + 1));
      return;
    }
    if (typeof node !== 'object') return;
    const value = node as Record<string, unknown>;
    const id = extractSourceIdFromObject(value);
    if (id) ids.add(id);
    [
      value.source_dependency,
      value.sourceDependency,
      value.source_dependencies,
      value.sourceDependencies,
      value.dependency,
      value.dependencies,
      value.source,
    ].filter(item => item !== undefined).forEach(item => visit(item, depth + 1));
  };
  roots.forEach(root => visit(root));
  return Array.from(ids);
}

function buildReverseNameMap(raw: unknown): Record<number, string> {
  const result: Record<number, string> = {};
  if (!raw || typeof raw !== 'object') return result;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number') {
      result[value] = name;
    } else if (/^\d+$/.test(name) && typeof value === 'string') {
      result[Number(name)] = value;
    }
  }
  return result;
}

function extractUrlFromParams(params: Record<string, unknown> | undefined): string | undefined {
  if (!params) return undefined;
  for (const key of ['url', 'request_url', 'requestUrl', 'original_url', 'originalUrl']) {
    const value = params[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function hostFromUrl(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

function extractErrorCode(params: Record<string, unknown> | undefined): number | undefined {
  const value = params?.net_error ?? params?.error_code;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
}

function applyConstants(index: CompactEventIndex, constants: unknown) {
  if (!constants || typeof constants !== 'object') return;
  const value = constants as Record<string, unknown>;
  index.eventTypeNames = buildReverseNameMap(value.logEventTypes || value.eventTypes);
  index.sourceTypeNames = buildReverseNameMap(value.logSourceType || value.sourceTypes || value.logSourceTypes);
  const timeTickOffset = readNetlogTime(value.timeTickOffset);
  if (timeTickOffset !== undefined) index.timeTickOffset = timeTickOffset;
}

function pushEvent(index: CompactEventIndex, event: any, byteStart: number, byteEnd: number) {
  const sourceId = Number(event?.source?.id ?? event?.source_id) || 0;
  const eventId = index.count;
  index.count += 1;
  appendColumn(index.time, Number(event?.time) || 0);
  appendColumn(index.typeId, Number(event?.type) || 0);
  appendColumn(index.sourceTypeId, Number(event?.source?.type ?? event?.source_type) || 0);
  appendColumn(index.sourceId, sourceId);
  appendColumn(index.phase, Number(event?.phase) || 0);
  appendColumn(index.flags, hasErrorParams(event) ? 1 : 0);
  appendColumn(index.byteStart, byteStart);
  appendColumn(index.byteEnd, byteEnd);
  if (sourceId > 0) {
    if (index.sourceFirstEventId?.[sourceId] === undefined) index.sourceFirstEventId![sourceId] = eventId;
    index.sourceLastEventId![sourceId] = eventId;
    const url = extractUrlFromParams(event?.params);
    if (url && !index.sourceUrls?.[sourceId]) {
      index.sourceUrls![sourceId] = url;
      const host = hostFromUrl(url);
      if (host) index.sourceHosts![sourceId] = host;
    }
    const errorCode = extractErrorCode(event?.params);
    if (errorCode !== undefined) index.sourceErrorCodes![sourceId] = errorCode;
  }
  for (const dependencySourceId of extractDependencySourceIds(event?.params)) {
    if (sourceId > 0 && dependencySourceId > 0) {
      appendColumn(index.sourceDependencyFrom, sourceId);
      appendColumn(index.sourceDependencyTo, dependencySourceId);
      appendColumn(index.sourceDependencyEventId, eventId);
    }
  }
}

function pushProbedEvent(
  index: CompactEventIndex,
  fields: { time?: number; typeId: number; sourceTypeId?: number; sourceId?: number; phase?: number; hasError?: boolean; errorCode?: number; quarantined?: boolean },
  byteStart: number,
  byteEnd: number
) {
  const eventId = index.count;
  index.count += 1;
  appendColumn(index.time, fields.time ?? 0);
  appendColumn(index.typeId, fields.typeId || 0);
  appendColumn(index.sourceTypeId, fields.sourceTypeId || 0);
  appendColumn(index.sourceId, fields.sourceId || 0);
  appendColumn(index.phase, fields.phase || 0);
  appendColumn(index.flags, fields.quarantined ? 2 : fields.hasError ? 1 : 0);
  appendColumn(index.byteStart, byteStart);
  appendColumn(index.byteEnd, byteEnd);
  const sourceId = fields.sourceId || 0;
  if (sourceId > 0) {
    if (index.sourceFirstEventId?.[sourceId] === undefined) index.sourceFirstEventId![sourceId] = eventId;
    index.sourceLastEventId![sourceId] = eventId;
    if (fields.errorCode !== undefined) index.sourceErrorCodes![sourceId] = fields.errorCode;
  }
}

function hasErrorParams(event: any): boolean {
  const params = event?.params;
  return [params?.net_error, params?.error_code].some(value =>
    value !== undefined && value !== null && value !== 0 && value !== '0' && value !== false && value !== '');
}

function eventName(index: CompactEventIndex, typeId: number): string {
  return index.eventTypeNames?.[typeId] || `UNKNOWN_${typeId}`;
}

function sourceTypeName(index: CompactEventIndex, sourceTypeId: number): string {
  return index.sourceTypeNames?.[sourceTypeId] || (sourceTypeId ? `UNKNOWN_SRC_${sourceTypeId}` : 'UNKNOWN_SRC');
}

function isSocketEarlyReducerCandidate(typeName: string, sourceType: string): boolean {
  const upperType = typeName.toUpperCase();
  const upperSource = sourceType.toUpperCase();
  if (
    upperType.includes('STREAM_POOL') ||
    upperSource.includes('STREAM_POOL') ||
    upperType.includes('SOCKET_POOL') ||
    upperSource.includes('SOCKET_POOL')
  ) return false;
  return upperType.includes('SOCKET') ||
    upperSource.includes('SOCKET') ||
    upperType.startsWith('TCP_') ||
    upperType.startsWith('UDP_') ||
    upperType.startsWith('SSL_') ||
    upperType.startsWith('TLS_');
}

function extractJsonObjectBlock(json: string, key: string): string | undefined {
  const keyIndex = json.indexOf(`"${key}"`);
  if (keyIndex < 0) return undefined;
  const colonIndex = json.indexOf(':', keyIndex);
  if (colonIndex < 0) return undefined;
  let start = colonIndex + 1;
  while (start < json.length && /\s/.test(json[start])) start += 1;
  if (json[start] !== '{') return undefined;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < json.length; i += 1) {
    const ch = json[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return json.slice(start, i + 1);
    }
  }
  return undefined;
}

function extractProbedDependencySourceIds(eventJson: string): number[] {
  const paramsBlock = extractJsonObjectBlock(eventJson, 'params');
  if (!paramsBlock) return [];
  const hasDependencyLikeShape = hasNetlogSourceDependencyMarker(eventJson) || /"source"\s*:/.test(paramsBlock);
  if (!hasDependencyLikeShape) return [];
  const ids = new Set<number>();
  const matches = paramsBlock.matchAll(/"(?:id|source_id|sourceId)"\s*:\s*(\d+)/g);
  for (const match of matches) {
    const id = Number(match[1]);
    if (Number.isFinite(id) && id > 0) ids.add(id);
  }
  return Array.from(ids);
}

function extractProbedErrorCode(eventJson: string): number | undefined {
  const paramsBlock = extractJsonObjectBlock(eventJson, 'params');
  if (!paramsBlock) return undefined;
  const value = extractTopLevelNumberLikeField(paramsBlock, 'net_error')
    ?? extractTopLevelNumberLikeField(paramsBlock, 'error_code');
  return value !== undefined && Number.isSafeInteger(value) ? value : undefined;
}

function hasSocketDependencyLikeShape(eventJson: string): boolean {
  const paramsBlock = extractJsonObjectBlock(eventJson, 'params');
  if (!paramsBlock) return false;
  return hasNetlogSourceDependencyMarker(eventJson) ||
    /"source"\s*:/.test(paramsBlock) ||
    /"(?:source_id|sourceId|parent_source_id|parentSourceId|url_request_source_id|urlRequestSourceId|request_source_id|requestSourceId|stream_source_id|streamSourceId|socket_source_id|socketSourceId|connect_job_source_id|connectJobSourceId|job_source_id|jobSourceId)"\s*:/.test(paramsBlock);
}

function topCounts(ids: NumericColumn, names: Record<number, string> | undefined, flags: NumericColumn): Array<{ name: string; count: number }> {
  const counts = new Map<number, number>();
  let position = 0;
  for (const id of numericColumnValues(ids)) {
    if (numericColumnAt(flags, position++) === 2) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .map(([id, count]) => ({ name: names?.[id] || String(id), count }));
}

function buildDataLoadedView(file: NetlogIndexableFile, index: CompactEventIndex, topLevelKeys: Set<string>): DataLoadedView {
  const hasConstants = topLevelKeys.has('constants');
  const view: DataLoadedView = {
    fileName: file.name || 'netlog.json',
    fileSize: file.size,
    eventCount: index.count,
    hasConstants,
    hasPolledData: topLevelKeys.has('polledData'),
    hasSystemInfo: topLevelKeys.has('systemInfo'),
    hasClientInfo: topLevelKeys.has('clientInfo'),
    hasNetLogInfo: topLevelKeys.has('netLogInfo'),
    eventTypeCount: Object.keys(index.eventTypeNames || {}).length,
    sourceTypeCount: Object.keys(index.sourceTypeNames || {}).length,
    topEventTypes: topCounts(index.typeId, index.eventTypeNames, index.flags),
    topSourceTypes: topCounts(index.sourceTypeId, index.sourceTypeNames, index.flags),
    evidenceGaps: [],
  };
  if (!view.hasPolledData) view.evidenceGaps.push('未发现 polledData，DNS server、代理配置和系统网络配置可能缺失。');
  if (!view.hasSystemInfo) view.evidenceGaps.push('未发现 systemInfo，操作系统和系统网络环境信息不可用。');
  if (!view.hasClientInfo) view.evidenceGaps.push('未发现 clientInfo，浏览器客户端版本和平台信息可能缺失。');
  if (!view.hasNetLogInfo) view.evidenceGaps.push('未发现 netLogInfo，NetLog 采集元信息可能缺失。');
  if (!hasConstants) view.evidenceGaps.push('未发现 constants，事件和 source 名称只能使用 fallback 映射。');
  return view;
}

export async function readNetlogEventDetail(file: NetlogIndexableFile, index: CompactEventIndex, eventId: number): Promise<unknown> {
  const start = numericColumnAt(index.byteStart, eventId);
  const end = numericColumnAt(index.byteEnd, eventId);
  if (start === undefined || end === undefined) {
    throw new Error(`NetLog eventId 不存在：${eventId}`);
  }
  const text = await file.slice(start, end).text();
  return JSON.parse(text);
}

export async function readNetlogTopLevelValue(file: NetlogIndexableFile, index: CompactEventIndex, key: string): Promise<unknown> {
  const range = index.topLevelValueRanges?.[key];
  if (!range) {
    throw new Error(`NetLog 顶层字段不存在或未建立 byte range：${key}`);
  }
  const text = await file.slice(range.byteStart, range.byteEnd).text();
  return JSON.parse(text);
}

export async function buildNetlogCompactEventIndex(
  file: NetlogIndexableFile,
  options: NetlogCompactEventIndexOptions = {}
): Promise<NetlogDatasetIndexResult> {
  const index = emptyIndex(options.beforeAllocate);
  const parseSkipStats: NetlogDatasetParseSkipStats = {
    lightweightParseSkippedEvents: 0,
    lightweightParseSkippedBytes: 0,
    socketParseSkippedEvents: 0,
    socketParseSkippedBytes: 0,
  };
  const endpointReducer = createNetlogEndpointEvidenceReducer();
  const dnsStateReducer = createNetlogDnsStateReducer();
  const proxyStateReducer = createNetlogProxyStateReducer();
  const quicStateReducer = createNetlogQuicStateReducer();
  const http2StateReducer = createNetlogHttp2StateReducer();
  const socketsStateReducer = createNetlogSocketsStateReducer();
  const cacheStateReducer = createNetlogCacheStateReducer();
  const altSvcStateReducer = createNetlogAltSvcStateReducer();
  const streamPoolStateReducer = createNetlogStreamPoolStateReducer();
  const reportingStateReducer = createNetlogReportingStateReducer();
  const modulesStateReducer = createNetlogModulesStateReducer();
  const prerenderStateReducer = createNetlogPrerenderStateReducer();
  const topLevelKeys = new Set<string>();
  const reader = (options.stream ?? file.stream()).getReader();
  const quality = createNetlogEventQuality();
  const decoder = new TextDecoder();

  let absoluteByteOffset = 0;
  let rootIsArray = false;
  let eventsSeen = false;
  let eventsEnded = false;
  let rootEnded = false;
  let eventRoot = '$.events';
  let eventDelimiter: 'first' | 'record' | 'separator' = 'first';
  let rootMemberRequired = false;
  let mode: 'before-root' | 'find-key' | 'after-key' | 'after-colon' | 'skip-value' | 'root-separator' | 'in-events-array' | 'done' = 'before-root';
  let readingKey = false;
  let keyEscape = false;
  let keyBytes: number[] = [];
  let pendingKey = '';
  let pendingTargetKey = false;
  let skipStarted = false;
  let skipValueStart = -1;
  let skipValueEnd = -1;
  let skipDepth = 0;
  let skipClosers: number[] = [];
  let skipPrimitive: ReturnType<typeof createJsonPrimitiveGuard> | undefined;
  let skipInString = false;
  let skipEscape = false;
  let skipValueBytes: number[] | null = null;
  let objectDepth = 0;
  let objectInString = false;
  let objectEscape = false;
  let objectStart = -1;
  let objectByteParts: Uint8Array[] = [];
  let objectChunkStart = -1;
  let lastProgressAt = 0;

  const resetObjectBytes = () => {
    objectByteParts = [];
    objectChunkStart = -1;
  };

  const finishObjectBytes = (
    chunk: Uint8Array,
    chunkEnd: number,
  ): Uint8Array => {
    const current = chunk.subarray(objectChunkStart, chunkEnd);
    if (objectByteParts.length === 0) return current;
    objectByteParts.push(current);
    const byteLength = objectByteParts.reduce((sum, part) => sum + part.length, 0);
    options.beforeAllocate?.(byteLength);
    const merged = new Uint8Array(byteLength);
    let offset = 0;
    for (const part of objectByteParts) {
      merged.set(part, offset);
      offset += part.length;
    }
    return merged;
  };

  const resetSkip = () => {
    skipStarted = false;
    skipValueStart = -1;
    skipValueEnd = -1;
    skipDepth = 0;
    skipClosers = [];
    skipPrimitive = undefined;
    skipInString = false;
    skipEscape = false;
    skipValueBytes = ['constants', 'polledData', 'systemInfo', 'clientInfo'].includes(pendingKey) ? [] : null;
  };

  const finishSkippedValue = () => {
    if (skipValueStart >= 0 && skipValueEnd >= skipValueStart) {
      index.topLevelValueRanges![pendingKey] = {
        byteStart: skipValueStart,
        byteEnd: skipValueEnd,
      };
    }
    if (!skipValueBytes) return;
    try {
      const value = JSON.parse(decoder.decode(new Uint8Array(skipValueBytes)));
      if (pendingKey === 'constants') applyConstants(index, value);
      if (pendingKey === 'polledData' || pendingKey === 'systemInfo') {
        dnsStateReducer.acceptTopLevelConfig(pendingKey, value);
        proxyStateReducer.acceptTopLevelConfig(pendingKey, pendingKey, value);
      }
      options.onTopLevelField?.(pendingKey, value);
    } catch (error) {
      if (error instanceof SyntaxError) throw fatalFileQuality('netlog', 'syntax', `$.${pendingKey}`);
      throw error;
    } finally {
      skipValueBytes = null;
    }
  };

  const appendSkipByte = (byte: number, byteOffset: number) => {
    if (skipValueStart < 0) skipValueStart = byteOffset;
    skipValueEnd = byteOffset + 1;
    if (skipValueBytes !== null) {
      skipValueBytes.push(byte);
    }
  };

  const finishObject = async (eventBytes: Uint8Array, byteEnd: number) => {
    const eventJson = decoder.decode(eventBytes);
    const probedTypeId = extractTopLevelNumericField(eventJson, 'type');
    if (probedTypeId !== undefined && !options.onEvent && canSafelyProbeNetlogEvent(eventJson)) {
      const probedTypeName = eventName(index, probedTypeId);
      const probedSourceTypeId = extractSourceTypeId(eventJson);
      const probedSourceTypeName = sourceTypeName(index, probedSourceTypeId || 0);
      const probedHasError = hasNetlogErrorMarker(eventJson);
      const probedHasDependency = hasNetlogSourceDependencyMarker(eventJson);
      if (
        !options.onEvent
        && isLightweightCountEventName(probedTypeName)
        && !probedHasError
        && !probedHasDependency
      ) {
        const sourceId = extractSourceId(eventJson);
        const eventId = index.count;
        quality.accept({
          time: extractTopLevelNumberLikeField(eventJson, 'time'), type: probedTypeId,
          source: { id: sourceId, type: probedSourceTypeId },
          phase: extractTopLevelNumericField(eventJson, 'phase'),
        }, eventId, eventRoot);
        pushProbedEvent(index, {
          time: extractTopLevelNumberLikeField(eventJson, 'time'),
          typeId: probedTypeId,
          sourceTypeId: probedSourceTypeId,
          sourceId,
          phase: extractTopLevelNumericField(eventJson, 'phase'),
          hasError: false,
        }, objectStart, byteEnd);
        options.onLightweightEvent?.(probedTypeId, probedSourceTypeId, {
          eventId,
          byteStart: objectStart,
          byteEnd,
          typeName: probedTypeName,
        });
        parseSkipStats.lightweightParseSkippedEvents += 1;
        parseSkipStats.lightweightParseSkippedBytes += eventJson.length;
        resetObjectBytes();
        objectStart = -1;
        return;
      }
      if (
        !options.onEvent &&
        isSocketEarlyReducerCandidate(probedTypeName, probedSourceTypeName) &&
        canProbeSocketParamsFromEventJson(eventJson) &&
        !hasSocketDependencyLikeShape(eventJson)
      ) {
        const eventId = index.count;
        const sourceId = extractSourceId(eventJson) || 0;
        quality.accept({
          time: extractTopLevelNumberLikeField(eventJson, 'time'), type: probedTypeId,
          source: { id: sourceId, type: probedSourceTypeId },
          phase: extractTopLevelNumericField(eventJson, 'phase'),
        }, eventId, eventRoot);
        const byteStart = objectStart;
        const dependencySourceIds = extractProbedDependencySourceIds(eventJson);
        pushProbedEvent(index, {
          time: extractTopLevelNumberLikeField(eventJson, 'time'),
          typeId: probedTypeId,
          sourceTypeId: probedSourceTypeId,
          sourceId,
          phase: extractTopLevelNumericField(eventJson, 'phase'),
          hasError: probedHasError,
          errorCode: extractProbedErrorCode(eventJson),
        }, objectStart, byteEnd);
        for (const dependencySourceId of dependencySourceIds) {
          if (sourceId > 0 && dependencySourceId > 0 && sourceId !== dependencySourceId) {
            appendColumn(index.sourceDependencyFrom, sourceId);
            appendColumn(index.sourceDependencyTo, dependencySourceId);
            appendColumn(index.sourceDependencyEventId, eventId);
          }
        }
        const socketSeed = {
          eventId,
          byteStart,
          byteEnd,
          time: extractTopLevelNumberLikeField(eventJson, 'time') || 0,
          typeName: probedTypeName,
          sourceId,
          sourceTypeName: probedSourceTypeName,
          phase: extractTopLevelNumericField(eventJson, 'phase') || 0,
          params: undefined,
          eventJson,
        };
        endpointReducer.accept(socketSeed);
        socketsStateReducer.accept({
          ...socketSeed,
          earlyPath: true,
        });
        parseSkipStats.socketParseSkippedEvents = (parseSkipStats.socketParseSkippedEvents || 0) + 1;
        parseSkipStats.socketParseSkippedBytes = (parseSkipStats.socketParseSkippedBytes || 0) + eventJson.length;
        resetObjectBytes();
        objectStart = -1;
        return;
      }
    }
    const event = JSON.parse(eventJson);
    const eventId = index.count;
    if (!quality.accept(event, eventId, eventRoot)) {
      // Keep the exact byte directory and ordinal for raw inspection. No bad
      // event enters state reducers, source links or error postings.
      pushProbedEvent(index, { time: NaN, typeId: 0, quarantined: true }, objectStart, byteEnd);
      options.onEvent?.(event, { eventId, byteStart: objectStart, byteEnd, eventRoot });
      resetObjectBytes();
      objectStart = -1;
      return;
    }
    pushEvent(index, event, objectStart, byteEnd);
    const typeId = Number(event?.type) || 0;
    const sourceTypeId = Number(event?.source?.type ?? event?.source_type) || 0;
    const typeName = eventName(index, typeId);
    const params = isRecord(event.params) ? event.params : undefined;
    const dependencySourceIds = extractDependencySourceIds(params);
    const shouldUseLightweightGate = isLightweightCountEventName(typeName) &&
      !options.onEvent &&
      !hasErrorParams(event) &&
      dependencySourceIds.length === 0;
    if (shouldUseLightweightGate) {
      options.onLightweightEvent?.(typeId, sourceTypeId || undefined, {
        eventId,
        byteStart: objectStart,
        byteEnd,
        typeName,
      });
      resetObjectBytes();
      objectStart = -1;
      return;
    }
    options.onEvent?.(event, { eventId, byteStart: objectStart, byteEnd, eventRoot });
    const seed = {
      eventId,
      byteStart: objectStart,
      byteEnd,
      time: Number(event?.time) || 0,
      typeName,
      sourceId: Number(event?.source?.id ?? event?.source_id) || 0,
      sourceTypeName: sourceTypeName(index, sourceTypeId),
      phase: Number(event?.phase) || 0,
      params,
      eventJson,
    };
    endpointReducer.accept(seed);
    dnsStateReducer.accept(seed);
    proxyStateReducer.accept(seed);
    quicStateReducer.accept(seed);
    http2StateReducer.accept(seed);
    socketsStateReducer.accept(seed);
    cacheStateReducer.accept(seed);
    altSvcStateReducer.accept(seed);
    streamPoolStateReducer.accept(seed);
    reportingStateReducer.accept(seed);
    modulesStateReducer.accept(seed);
    prerenderStateReducer.accept(seed);
    resetObjectBytes();
    objectStart = -1;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value || new Uint8Array();
      if (objectDepth > 0) objectChunkStart = 0;
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i];
        const byteOffset = absoluteByteOffset + i;

      if (mode === 'done') {
        if (!isWhitespaceByte(byte)) throw fatalFileQuality('netlog', 'syntax');
        continue;
      }

      if (mode === 'before-root') {
        if (isWhitespaceByte(byte)) continue;
        if (byte === LEFT_BRACE) {
          mode = 'find-key';
          continue;
        }
        if (byte === LEFT_BRACKET) {
          rootIsArray = true;
          eventsSeen = true;
          eventRoot = '$';
          mode = 'in-events-array';
          continue;
        }
        throw new FileQualityError(fatalFileQuality('netlog', 'syntax').qualityReport, 'NetLog JSON 格式异常：根节点不是对象或数组');
      }

      if (mode === 'find-key') {
        if (readingKey) {
          if (keyEscape) {
            keyBytes.push(byte);
            keyEscape = false;
          } else if (byte === BACKSLASH) {
            keyEscape = true;
          } else if (byte === QUOTE) {
            readingKey = false;
            pendingKey = decodeAscii(keyBytes);
            topLevelKeys.add(pendingKey);
            pendingTargetKey = pendingKey === 'events' || pendingKey === 'logEvents';
            keyBytes = [];
            mode = 'after-key';
          } else {
            keyBytes.push(byte);
          }
          continue;
        }
        if (isWhitespaceByte(byte)) continue;
        if (byte === RIGHT_BRACE) {
          if (rootMemberRequired) throw fatalFileQuality('netlog', 'syntax');
          rootEnded = true;
          mode = 'done';
          continue;
        }
        if (byte === QUOTE) {
          readingKey = true;
          rootMemberRequired = false;
          keyBytes = [];
          continue;
        }
        throw fatalFileQuality('netlog', 'syntax');
      }

      // A completed root value must be followed by a comma or the matching
      // object close, including after events and unretained metadata values.
      if (mode === 'root-separator') {
        if (isWhitespaceByte(byte)) continue;
        if (byte === COMMA) {
          rootMemberRequired = true;
          mode = 'find-key';
          continue;
        }
        if (byte === RIGHT_BRACE) {
          rootEnded = true;
          mode = 'done';
          continue;
        }
        throw fatalFileQuality('netlog', 'syntax');
      }

      if (mode === 'after-key') {
        if (isWhitespaceByte(byte)) continue;
        if (byte !== COLON) throw fatalFileQuality('netlog', 'syntax');
        if (pendingTargetKey) {
          mode = 'after-colon';
        } else {
          mode = 'skip-value';
          resetSkip();
        }
        continue;
      }

      if (mode === 'after-colon') {
        if (isWhitespaceByte(byte)) continue;
        if (byte !== LEFT_BRACKET) throw fatalFileQuality('netlog', 'structure');
        eventsSeen = true;
        eventRoot = `$.${pendingKey}`;
        eventDelimiter = 'first';
        mode = 'in-events-array';
        continue;
      }

      if (mode === 'skip-value') {
        if (!skipStarted) {
          if (isWhitespaceByte(byte)) continue;
          skipStarted = true;
          appendSkipByte(byte, byteOffset);
          if (byte === QUOTE) {
            skipInString = true;
            continue;
          }
          if (byte === LEFT_BRACE || byte === LEFT_BRACKET) {
            skipDepth = 1;
            skipClosers.push(byte === LEFT_BRACE ? RIGHT_BRACE : RIGHT_BRACKET);
            continue;
          }
          if (byte === COMMA || byte === RIGHT_BRACE || byte === RIGHT_BRACKET) throw fatalFileQuality('netlog', 'syntax');
          skipPrimitive = createJsonPrimitiveGuard();
          if (!skipPrimitive.accept(byte)) throw fatalFileQuality('netlog', 'syntax');
          continue;
        }
        if (skipPrimitive) {
          if (byte === COMMA || byte === RIGHT_BRACE) {
            if (!skipPrimitive.complete()) throw fatalFileQuality('netlog', 'syntax');
            finishSkippedValue();
            if (byte === COMMA) {
              rootMemberRequired = true;
              mode = 'find-key';
            } else {
              rootEnded = true;
              mode = 'done';
            }
            continue;
          }
          if (!skipPrimitive.accept(byte)) throw fatalFileQuality('netlog', 'syntax');
          appendSkipByte(byte, byteOffset);
          continue;
        }
        appendSkipByte(byte, byteOffset);
        if (skipInString) {
          if (skipEscape) skipEscape = false;
          else if (byte === BACKSLASH) skipEscape = true;
          else if (byte === QUOTE) {
            skipInString = false;
            if (skipDepth === 0) {
              finishSkippedValue();
              mode = 'root-separator';
            }
          }
          continue;
        }
        if (byte === QUOTE) {
          skipInString = true;
          continue;
        }
        if (byte === LEFT_BRACE || byte === LEFT_BRACKET) {
          skipDepth++;
          skipClosers.push(byte === LEFT_BRACE ? RIGHT_BRACE : RIGHT_BRACKET);
          continue;
        }
        if (byte === RIGHT_BRACE || byte === RIGHT_BRACKET) {
          if (skipDepth > 0) {
            if (skipClosers.pop() !== byte) throw fatalFileQuality('netlog', 'syntax');
            skipDepth--;
            if (skipDepth === 0) {
              finishSkippedValue();
              mode = 'root-separator';
            }
            continue;
          }
          throw fatalFileQuality('netlog', 'syntax');
        }
        continue;
      }

      if (mode === 'in-events-array') {
        if (objectDepth === 0) {
          if (isWhitespaceByte(byte)) continue;
          if (byte === COMMA) {
            if (eventDelimiter !== 'separator') throw fatalFileQuality('netlog', 'syntax', eventRoot);
            eventDelimiter = 'record';
            continue;
          }
          if (byte === RIGHT_BRACKET) {
            if (eventDelimiter === 'record') throw fatalFileQuality('netlog', 'syntax', eventRoot);
            eventsEnded = true;
            rootEnded = rootIsArray;
            mode = rootIsArray ? 'done' : 'root-separator';
            continue;
          }
          if (byte !== LEFT_BRACE) throw fatalFileQuality('netlog', 'structure', eventRoot);
          if (eventDelimiter === 'separator') throw fatalFileQuality('netlog', 'syntax', eventRoot);
          objectStart = byteOffset;
          objectDepth = 1;
          objectInString = false;
          objectEscape = false;
          resetObjectBytes();
          objectChunkStart = i;
          continue;
        }

        if (objectInString) {
          if (objectEscape) objectEscape = false;
          else if (byte === BACKSLASH) objectEscape = true;
          else if (byte === QUOTE) objectInString = false;
          continue;
        }
        if (byte === QUOTE) {
          objectInString = true;
          continue;
        }
        if (byte === LEFT_BRACE) objectDepth++;
        else if (byte === RIGHT_BRACE) {
          objectDepth--;
          if (objectDepth === 0) {
            eventDelimiter = 'separator';
            const eventBytes = finishObjectBytes(chunk, i + 1);
            await finishObject(eventBytes, byteOffset + 1);
          }
        }
      }
      }
      if (objectDepth > 0 && objectChunkStart >= 0) {
        objectByteParts.push(chunk.subarray(objectChunkStart));
        objectChunkStart = -1;
      }
      absoluteByteOffset += chunk.length;
      const now = Date.now();
      if (
        options.onProgress
        && (
          absoluteByteOffset >= file.size
          || now - lastProgressAt >= 100
        )
      ) {
        lastProgressAt = now;
        options.onProgress(Math.min(absoluteByteOffset, file.size), index.count);
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    if (error instanceof SyntaxError) throw fatalFileQuality('netlog', 'syntax');
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (!eventsSeen || !eventsEnded || !rootEnded || objectDepth !== 0) throw fatalFileQuality('netlog', 'syntax');
  index.qualityReport = quality.finish();
  // Posting arrays, cursors and Map workspaces overlap the primary columns.
  // Preflight an upper bound before constructing them; settlement uses actual buffers.
  options.beforeAllocate?.(index.count * 32 + (index.sourceDependencyFrom?.length ?? 0) * 64 + 8);
  buildNetlogSecondaryIndexes(index);

  const output: NetlogDatasetIndexResult = {
    index,
    parseSkipStats,
    endpointEvidence: endpointReducer.finish(),
    dataLoaded: buildDataLoadedView(file, index, topLevelKeys),
    dnsState: dnsStateReducer.finish(),
    proxyState: proxyStateReducer.finish(),
    quicState: quicStateReducer.finish(),
    http2State: http2StateReducer.finish(),
    socketsState: socketsStateReducer.finish(),
    cacheState: cacheStateReducer.finish(),
    altSvcState: altSvcStateReducer.finish(),
    streamPoolState: streamPoolStateReducer.finish(),
    reportingState: reportingStateReducer.finish(),
    timelineState: buildNetlogTimelineView(index),
    modulesState: modulesStateReducer.finish(),
    prerenderState: prerenderStateReducer.finish(),
  };
  if (index.qualityReport.assessment?.availability === 'partial') {
    const gap = '存在隔离的坏事件；状态、未命中和缺少事件不能证明正常或恢复。请复核原始事件与文件质量。';
    for (const view of [output.dataLoaded, output.dnsState, output.proxyState, output.quicState,
      output.http2State, output.socketsState, output.cacheState, output.altSvcState,
      output.streamPoolState, output.reportingState, output.timelineState, output.modulesState, output.prerenderState]) {
      view.evidenceGaps.push(gap);
    }
  }
  return output;
}
