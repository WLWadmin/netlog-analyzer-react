/**
 * NetLog 诊断结果 → DiagnosticCard 适配层
 * 将 NetLog 分析结果转换为统一 DiagnosticCard 结构
 */

import type {
  AnalysisResult,
  FailedDomain,
  NetlogEventCategory,
  ProxyInfo,
  ParsedEvent,
  URLRequest,
} from '../../parsers/netlog/parser';
import { getFileIdentity } from '../../contexts/fileIdentity';
import type { Suggestion } from '../../parsers/netlog/diagnosis';
import { classifyNetError } from '../../parsers/netlog/errorClassifier';
import { getNetErrorDescription } from '../../parsers/netlog/constants';
import { netlogLifecycleToCards } from './fromNetlogLifecycle';
import { getCachedEventsBySourceId, getCachedSourceGraph } from '../../parsers/netlog/sourceGraphCache';
import { collectRelatedSourceIdsFromGraph } from '../../parsers/netlog/requestLifecycle';
import { diagnosticContextEventAt } from '../../parsers/netlog/diagnosticContextIndex';
import { formatNetlogWallTime } from '../../utils/netlogTime';
import type {
  DiagnosticCard,
  DiagnosticCategory,
  DiagnosticEvidence,
  DiagnosticAction,
  DiagnosticConfidenceFactor,
  DiagnosticScope,
  DiagnosticRole,
  CollectionQuality,
  DiagnosisSummary,
} from './types';
import {
  MAINLAND_CHINA_DNS_COMPARISON_LIST,
  MAINLAND_CHINA_DNS_NON_DEFAULT_LIST,
} from './networkTroubleshootingExperience';

type ContextEventKind = '网络切换' | '代理决策' | '缓存事件' | 'TLS 事件' | 'QUIC 事件' | 'HTTP/2 事件';

interface ContextEventItem {
  kind: ContextEventKind;
  event: ParsedEvent;
  time: number;
}

interface ContextEventWithDelta extends ContextEventItem {
  delta: number;
}

interface ContextEventIndex {
  length: number;
  timeAt: (index: number) => number;
  itemAt: (index: number) => ContextEventItem | undefined;
}

interface RequestLookup {
  byId: Map<number, URLRequest>;
  idsByUrl: Map<string, number[]>;
}

function categoryCount(
  result: AnalysisResult,
  category: NetlogEventCategory,
  fallback: number,
): number {
  return result.eventCategoryStats?.[category]?.count ?? fallback;
}

const contextCategoryKinds: Partial<Record<NetlogEventCategory, ContextEventKind>> = {
  networkChange: '网络切换',
  proxy: '代理决策',
  cache: '缓存事件',
  ssl: 'TLS 事件',
  quic: 'QUIC 事件',
  http2: 'HTTP/2 事件',
};

const contextCategoryOrder: NetlogEventCategory[] = [
  'networkChange',
  'proxy',
  'cache',
  'ssl',
  'quic',
  'http2',
];

const contextEventIndexCache = new WeakMap<AnalysisResult, ContextEventIndex>();
const requestLookupCache = new WeakMap<AnalysisResult, RequestLookup>();
const eventBySourceIdCache = new WeakMap<AnalysisResult, Map<number, ParsedEvent>>();
const DIAGNOSIS_TIMING_DEBUG_KEY = 'diagnosis_debug_timing';

interface TimingRow {
  stage: string;
  durationMs: number;
  meta?: Record<string, string | number | boolean | undefined>;
}

function isDiagnosisTimingDebugEnabled(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(DIAGNOSIS_TIMING_DEBUG_KEY) === '1';
  } catch {
    return false;
  }
}

function recordTiming(
  enabled: boolean,
  rows: TimingRow[],
  stage: string,
  start: number,
  end: number = performance.now(),
  meta?: TimingRow['meta']
) {
  if (!enabled) return;
  rows.push({ stage, durationMs: Math.round((end - start) * 10) / 10, meta });
}

function emitTimingJson(
  enabled: boolean,
  label: string,
  rows: TimingRow[],
  extra?: Record<string, string | number | boolean | undefined>
) {
  if (!enabled) return;
  console.info('[diagnosis timing json]', JSON.stringify({ label, rows, extra }));
}

function generateId(prefix: string, index: number): string {
  return `${prefix}-${index}`;
}

function mapErrorCategoryToDiagnostic(errorCat: string): DiagnosticCategory {
  const map: Record<string, DiagnosticCategory> = {
    'DNS': 'dns',
    '证书': 'tls',
    '代理': 'proxy',
    '网络变更': 'network-change',
    '阻止': 'security',
    '协议': 'protocol',
    '连接': 'connect',
    '客户端': 'client',
    '应用层': 'server',
    '缓存': 'cache',
    '其他': 'unknown',
  };
  return map[errorCat] || 'unknown';
}

function buildScope(
  affectedCount: number,
  domainCount?: number,
  type?: DiagnosticScope['type']
): DiagnosticScope {
  if (affectedCount === 1) {
    return { type: type || 'single-request', summary: '影响 1 个请求', affectedRequestCount: 1 };
  }
  if (domainCount && domainCount > 1) {
    return {
      type: type || 'multi-domain',
      summary: `影响 ${affectedCount} 个请求，涉及 ${domainCount} 个域名`,
      affectedRequestCount: affectedCount,
      affectedDomainCount: domainCount,
    };
  }
  return {
    type: type || 'global',
    summary: `影响 ${affectedCount} 个请求`,
    affectedRequestCount: affectedCount,
  };
}

function formatNetlogTime(time: number): string {
  if (!Number.isFinite(time)) return '未知时间';
  if (time > 1_000_000_000_000) return new Date(time).toLocaleString();
  return `${time.toFixed(0)}ms`;
}

function compactValue(value: unknown, maxLength = 120): string {
  if (value === undefined || value === null || value === '') return '未记录';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.length > maxLength ? text.substring(0, maxLength) + '...' : text;
}

function sanitizeDiagnosticUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.origin !== 'null') return `${parsed.origin}${parsed.pathname || '/'}`;
  } catch { /* Malformed destinations can contain credentials or local paths. */ }
  return 'URL 未能安全解析';
}

function sanitizeProxyValue(value: string): string {
  return value.replace(/\b(PROXY|HTTPS?|SOCKS[45]?)\s+([^;\s]+)/gi, (_match, kind: string, endpoint: string) => {
    const withoutCredentials = endpoint.slice(endpoint.lastIndexOf('@') + 1).split(/[?#]/, 1)[0];
    return `${kind.toUpperCase()} ${withoutCredentials}`;
  });
}

function addUniqueEvidence(target: DiagnosticEvidence[], evidence: DiagnosticEvidence) {
  if (!target.some(ev => ev.label === evidence.label && ev.value === evidence.value)) {
    target.push(evidence);
  }
}

function addConfidenceDetails(
  card: DiagnosticCard,
  positives: DiagnosticConfidenceFactor[],
  negatives: DiagnosticConfidenceFactor[] = [],
  neutrals: DiagnosticConfidenceFactor[] = []
): DiagnosticCard {
  const score = positives.length * 2 - negatives.length * 2;
  const confidence: DiagnosticCard['confidence'] = score >= 4 ? 'high' : score >= 1 ? 'medium' : 'low';
  return {
    ...card,
    confidence,
    confidenceFactors: [...positives, ...negatives, ...neutrals].slice(0, 6),
  };
}

function hostFromUrl(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

function extractCertDetails(params: Record<string, any>): string[] {
  const fields: [string, unknown][] = [
    ['subject', params.subject || params.cert_subject || params.server_cert_subject],
    ['common_name', params.common_name || params.cert_common_name || params.server_cert_common_name],
    ['san', params.san || params.subject_alt_names || params.dns_names],
    ['issuer', params.issuer || params.cert_issuer || params.issuer_common_name],
    ['valid_from', params.valid_from || params.not_before],
    ['valid_to', params.valid_to || params.not_after || params.valid_expiry],
    ['cert_status', params.cert_status || params.cert_status_flags],
    ['verify_result', params.verify_result || params.cert_verify_result],
  ];
  return fields
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${compactValue(value, 80)}`)
    .slice(0, 6);
}

function getContextEventIndex(result: AnalysisResult): ContextEventIndex {
  const cached = contextEventIndexCache.get(result);
  if (cached) return cached;

  if (result.diagnosticContextIndex) {
    const compactIndex = result.diagnosticContextIndex;
    const itemAt = (index: number): ContextEventItem | undefined => {
      const item = diagnosticContextEventAt(compactIndex, index);
      if (!item) return undefined;
      const kind = contextCategoryKinds[item.category];
      if (!kind) return undefined;
      return {
        kind,
        time: item.time,
        event: {
          time: item.time,
          type: 0,
          typeName: item.typeName,
          source: { id: item.sourceId, type: 0, typeName: '' },
          phase: 0,
          phaseName: '',
          params: {},
        },
      };
    };
    const index = {
      length: compactIndex.count,
      timeAt: (itemIndex: number) => (
        diagnosticContextEventAt(compactIndex, itemIndex)?.time || 0
      ),
      itemAt,
    };
    contextEventIndexCache.set(result, index);
    return index;
  }

  const compactItems = result.diagnosticContextEvents?.flatMap(item => {
    const kind = contextCategoryKinds[item.category];
    if (!kind) return [];
    const event: ParsedEvent = {
      time: item.time,
      type: 0,
      typeName: item.typeName,
      source: { id: item.sourceId, type: 0, typeName: '' },
      phase: 0,
      phaseName: '',
      params: {},
    };
    return [{ kind, event, time: item.time, category: item.category }];
  });
  const items: ContextEventItem[] = (compactItems || [
    ...result.networkChanges.map(event => ({ kind: '网络切换' as const, event, time: event.time, category: 'networkChange' as const })),
    ...result.proxyEvents.map(event => ({ kind: '代理决策' as const, event, time: event.time, category: 'proxy' as const })),
    ...result.cacheEvents.map(event => ({ kind: '缓存事件' as const, event, time: event.time, category: 'cache' as const })),
    ...result.sslEvents.map(event => ({ kind: 'TLS 事件' as const, event, time: event.time, category: 'ssl' as const })),
    ...result.quicEvents.map(event => ({ kind: 'QUIC 事件' as const, event, time: event.time, category: 'quic' as const })),
    ...result.http2Events.map(event => ({ kind: 'HTTP/2 事件' as const, event, time: event.time, category: 'http2' as const })),
  ])
    .filter(item => Number.isFinite(item.time))
    .sort((a, b) => (
      a.time - b.time
      || contextCategoryOrder.indexOf(a.category) - contextCategoryOrder.indexOf(b.category)
    ));

  const index: ContextEventIndex = {
    length: items.length,
    timeAt: itemIndex => items[itemIndex]?.time || 0,
    itemAt: itemIndex => items[itemIndex],
  };
  contextEventIndexCache.set(result, index);
  return index;
}

function lowerBound(index: ContextEventIndex, target: number): number {
  let left = 0;
  let right = index.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (index.timeAt(mid) < target) left = mid + 1;
    else right = mid;
  }
  return left;
}

function getRequestLookup(result: AnalysisResult): RequestLookup {
  const cached = requestLookupCache.get(result);
  if (cached) return cached;

  const byId = new Map<number, URLRequest>();
  const idsByUrl = new Map<string, number[]>();

  result.urlRequests.forEach(request => {
    byId.set(request.id, request);
    const ids = idsByUrl.get(request.url);
    if (ids) ids.push(request.id);
    else idsByUrl.set(request.url, [request.id]);
  });

  const lookup = { byId, idsByUrl };
  requestLookupCache.set(result, lookup);
  return lookup;
}

function getEventBySourceId(result: AnalysisResult): Map<number, ParsedEvent> {
  const cached = eventBySourceIdCache.get(result);
  if (cached) return cached;

  const map = new Map<number, ParsedEvent>();
  const index = getContextEventIndex(result);
  for (let itemIndex = 0; itemIndex < index.length; itemIndex += 1) {
    const item = index.itemAt(itemIndex);
    if (!item) continue;
    if (!map.has(item.event.source.id)) {
      map.set(item.event.source.id, item.event);
    }
  }

  eventBySourceIdCache.set(result, map);
  return map;
}

function findEventsAround(result: AnalysisResult, time: number, windowMs = 3000): ContextEventWithDelta[] {
  const index = getContextEventIndex(result);
  if (index.length === 0) return [];

  const maxResults = 8;
  const results: ContextEventWithDelta[] = [];
  let left = lowerBound(index, time) - 1;
  let right = left + 1;

  while (results.length < maxResults && (left >= 0 || right < index.length)) {
    const leftDelta = left >= 0
      ? Math.abs(index.timeAt(left) - time)
      : Number.POSITIVE_INFINITY;
    const rightDelta = right < index.length
      ? Math.abs(index.timeAt(right) - time)
      : Number.POSITIVE_INFINITY;
    const takeLeft = leftDelta <= rightDelta;
    const delta = takeLeft ? leftDelta : rightDelta;

    if (delta > windowMs) {
      if (takeLeft) left = -1;
      else right = index.length;
      if (left < 0 && right >= index.length) break;
      continue;
    }

    const item = index.itemAt(takeLeft ? left-- : right++);
    if (item) results.push({ ...item, delta });
  }

  return results;
}

function enrichCardWithP1Evidence(card: DiagnosticCard, result: AnalysisResult): DiagnosticCard {
  const evidence = [...card.evidence];
  const positives: DiagnosticConfidenceFactor[] = [];
  const negatives: DiagnosticConfidenceFactor[] = [];
  const neutrals: DiagnosticConfidenceFactor[] = [];
  const requestLookup = getRequestLookup(result);
  const eventBySourceId = getEventBySourceId(result);

  if (evidence.length > 0) {
    positives.push({ label: '结构化证据', impact: 'positive', detail: `卡片包含 ${evidence.length} 条 NetLog/推导证据` });
  }
  if (card.relatedRequestIds && card.relatedRequestIds.length > 0) {
    positives.push({ label: '请求关联', impact: 'positive', detail: `已定位 ${card.relatedRequestIds.length} 个相关 URL_REQUEST` });
  }

  const dnsEventCount = categoryCount(result, 'dns', result.dnsEvents.length);
  const sslEventCount = categoryCount(result, 'ssl', result.sslEvents.length);
  const proxyEventCount = categoryCount(result, 'proxy', result.proxyEvents.length);
  if (card.category === 'dns' && dnsEventCount > 0) {
    neutrals.push({ label: 'DNS 事件背景', impact: 'neutral', detail: `全局采集到 ${dnsEventCount} 条 DNS/HostResolver 事件，是否属于同一请求需看 source chain` });
  }
  if (card.category === 'tls' && sslEventCount > 0) {
    neutrals.push({ label: 'TLS 事件背景', impact: 'neutral', detail: `全局采集到 ${sslEventCount} 条 SSL/TLS 事件，是否属于同一请求需看 source chain` });
  }
  if (card.category === 'proxy' && (proxyEventCount > 0 || result.proxyInfo.hasProxy)) {
    neutrals.push({ label: '代理环境背景', impact: 'neutral', detail: `代理事件 ${proxyEventCount} 条，代理配置=${result.proxyInfo.hasProxy ? '已识别' : '未识别'}；配置存在不等于请求失败由代理导致` });
  }

  if (card.category === 'tls' && sslEventCount === 0) {
    negatives.push({ label: 'TLS 采集不足', impact: 'negative', detail: 'HTTPS 请求存在但缺少 SSL/TLS 事件，证书判断可能不完整' });
  }
  if (card.category === 'dns' && dnsEventCount === 0) {
    negatives.push({ label: 'DNS 采集不足', impact: 'negative', detail: '缺少 DNS/HostResolver 事件，无法完整还原解析链路' });
  }
  if (card.category === 'proxy' && proxyEventCount === 0) {
    negatives.push({ label: '代理事件不足', impact: 'negative', detail: '缺少代理解析过程事件，只能依据配置或请求现象推断' });
  }

  const relatedTimes = new Set<number>();
  (card.relatedRequestIds || []).forEach(id => {
    const req = requestLookup.byId.get(id);
    if (req) relatedTimes.add(req.startTime);
  });
  (card.relatedSourceIds || []).forEach(id => {
    const evt = eventBySourceId.get(id);
    if (evt) relatedTimes.add(evt.time);
  });

  const correlations = Array.from(relatedTimes)
    .flatMap(time => findEventsAround(result, time, 3000).map(item => ({ ...item, anchorTime: time })))
    .slice(0, 5);
  if (correlations.length > 0) {
    neutrals.push({ label: '时间邻近背景', impact: 'neutral', detail: `相关请求 ±3s 内发现 ${correlations.length} 条网络/代理/TLS/协议事件，未建立 source chain 前不提高置信度` });
    addUniqueEvidence(evidence, {
      label: '时间窗口相关事件',
      value: correlations.map(c => `${formatNetlogTime(c.anchorTime)} 附近 ${c.kind}:${c.event.typeName} (Δ${c.delta.toFixed(0)}ms)`).join('；'),
      source: 'derived',
      detail: '用于区分单点请求失败与网络状态、代理、TLS、协议层事件的同步波动',
    });
  }

  if (!card.relatedRequestIds?.length && !card.relatedSourceIds?.length && !card.relatedEventIds?.length && evidence.length <= 1) {
    negatives.push({ label: '定位粒度不足', impact: 'negative', detail: '尚未关联到具体请求或事件，建议打开原始证据继续核验' });
  }

  const next = addConfidenceDetails({ ...card, evidence }, result.totalEvents < 50 ? positives : positives, result.totalEvents < 50
    ? [...negatives, { label: '采集样本偏少', impact: 'negative', detail: `仅 ${result.totalEvents} 条事件，根因置信度会下降` }]
    : negatives, neutrals);

  return next;
}

// ========== 从 Suggestion 构建 Card ==========

function suggestionToCard(suggestion: Suggestion, index: number, result: AnalysisResult): DiagnosticCard {
  // ========== 结构化字段优先策略 ==========
  // 1. 优先使用 Suggestion 结构化字段（errorCode / category / severity）
  // 2. 次选从 title 正则提取错误码，再用 errorClassifier 映射
  // 3. 最后兜底：从 title 关键词推断

  const errorCode: number | null = suggestion.errorCode ?? extractErrorCodeFromTitle(suggestion.title);

  // category 优先级：结构化字段 > errorClassifier > title 关键词兜底
  let category: DiagnosticCategory;
  if (suggestion.category) {
    category = suggestion.category;
  } else if (errorCode) {
    category = mapErrorCategoryToDiagnostic(classifyNetError(errorCode).catName);
  } else {
    category = inferCategoryFromTitle(suggestion.title);
  }

  // severity 优先级：结构化字段 > icon/title 启发式
  let severity: DiagnosticCard['severity'];
  if (suggestion.severity) {
    severity = suggestion.severity;
  } else if (suggestion.icon === '🚨' || suggestion.title.includes('劫持') || suggestion.title.includes('VPN')) {
    severity = 'critical';
  } else if (suggestion.icon === '❌' || suggestion.title.includes('失败')) {
    severity = 'warning';
  } else if (suggestion.icon === '⚠️') {
    severity = 'warning';
  } else {
    severity = 'info';
  }

  const evidence: DiagnosticEvidence[] = [];

  // 从 detail 中提取证据
  if (suggestion.detail) {
    const lines = suggestion.detail.split('\n').filter(l => l.trim());
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('-') || trimmed.startsWith('•')) {
        evidence.push({
          label: `证据 ${i + 1}`,
          value: trimmed.replace(/^[-•]\s*/, ''),
          source: 'netlog',
        });
      } else if (trimmed.includes('影响范围')) {
        evidence.push({
          label: '影响范围',
          value: trimmed.replace(/.*影响范围[:：]\s*/, ''),
          source: 'derived',
        });
      }
    });
  }

  // 关联请求
  const relatedRequestIds = findRelatedRequests(suggestion, result);
  if (relatedRequestIds.length > 0) {
    evidence.push({
      label: '相关请求',
      value: `${relatedRequestIds.length} 个请求`,
      source: 'netlog',
      requestIds: relatedRequestIds,
    });
  }

  // 构建 actions
  const actions = buildActionsFromSuggestion(suggestion, category);

  // 确定置信度
  let confidence: DiagnosticCard['confidence'] = 'medium';
  if (errorCode !== null && result.connectionFailures.some(f => f.error === errorCode)) {
    confidence = 'high';
  }

  // 影响范围
  const matchingFailures = errorCode !== null
    ? result.connectionFailures.filter(failure => failure.error === errorCode)
    : [];
  const matchingRequestIds = Array.from(new Set(matchingFailures.flatMap(failure => {
    if (failure.requestId !== undefined) return [failure.requestId];
    return result.urlRequests.filter(request => request.url === failure.url).map(request => request.id);
  })));
  // Connection failures are event records, not a deduplicated request population.
  const affectedCount = matchingRequestIds.length || relatedRequestIds.length;
  const domainCount = new Set([
    ...relatedRequestIds.map(id => {
      const req = result.urlRequests.find(r => r.id === id);
      if (!req || !req.url) return '';
      try { return new URL(req.url).hostname; } catch { return ''; }
    }),
    ...matchingFailures.map(failure => hostFromUrl(failure.url)),
  ].filter(Boolean)).size;
  const scope: DiagnosticScope = affectedCount > 0
    ? buildScope(affectedCount, domainCount || undefined, domainCount > 1 ? 'multi-domain' : undefined)
    : { type: 'unknown', summary: '影响范围尚未关联到具体请求' };
  const conclusion = errorCode !== null
    ? `NetLog 已记录 ${getNetErrorDescription(errorCode)}（${errorCode}）；可确认错误现象，但具体触发原因仍需结合同一请求的 source chain、失败阶段和对比验证。`
    : suggestion.conclusion;

  const limitations: string[] = [];
  if (!errorCode) {
    limitations.push('NetLog 未包含明确的错误码，当前判断为启发式推测');
  }
  if (result.dnsServers.length === 0 && category === 'dns') {
    limitations.push('当前 NetLog 未包含 DNS 配置数据，无法判断 DNS 服务器地址');
  }

  return {
    id: generateId('netlog', index),
    source: 'netlog',
    category,
    severity,
    confidence,
    title: suggestion.title,
    conclusion,
    scope,
    evidence,
    actions,
    limitations: limitations.length > 0 ? limitations : undefined,
    relatedRequestIds: relatedRequestIds.length > 0 ? relatedRequestIds : undefined,
  };
}

/**
 * 集中封装的错误码提取逻辑
 * 优先级：结构化字段 > title 正则提取
 * 注意：下游应优先使用 Suggestion.errorCode 结构化字段
 */
function extractErrorCodeFromTitle(title: string): number | null {
  const match = title.match(/\((-?\d+)\)/);
  return match ? Number(match[1]) : null;
}

function inferCategoryFromTitle(title: string): DiagnosticCategory {
  if (title.includes('DNS') || title.includes('域名解析')) return 'dns';
  if (title.includes('证书') || title.includes('SSL') || title.includes('TLS')) return 'tls';
  if (title.includes('代理') || title.includes('VPN') || title.includes('PAC')) return 'proxy';
  if (title.includes('连接') || title.includes('超时') || title.includes('RESET')) return 'connect';
  if (title.includes('HTTP/2') || title.includes('QUIC') || title.includes('协议')) return 'protocol';
  if (title.includes('网络变更')) return 'network-change';
  if (title.includes('阻止') || title.includes('拦截')) return 'security';
  if (title.includes('慢请求')) return 'performance';
  if (title.includes('缓存')) return 'cache';
  return 'unknown';
}

function findRelatedRequests(suggestion: Suggestion, result: AnalysisResult): number[] {
  const ids: number[] = [];
  // 优先使用结构化 errorCode，其次从 title 提取
  const errorCode = suggestion.errorCode ?? extractErrorCodeFromTitle(suggestion.title);

  if (errorCode) {
    result.connectionFailures
      .filter(f => f.error === errorCode)
      .forEach(f => {
        const req = f.requestId !== undefined
          ? result.urlRequests.find(r => r.id === f.requestId)
          : result.urlRequests.find(r => r.url === f.url);
        if (req && !ids.includes(req.id)) ids.push(req.id);
      });
  }

  // 根据标题关键词匹配
  if (suggestion.title.includes('DNS')) {
    result.urlRequests
      .filter(r => r.error && classifyNetError(r.error).catName === 'DNS')
      .forEach(r => { if (!ids.includes(r.id)) ids.push(r.id); });
  }
  return ids;
}

function buildActionsFromSuggestion(suggestion: Suggestion, category: DiagnosticCategory): DiagnosticAction[] {
  if (category === 'proxy') {
    return [{ role: 'it', title: '核对代理选择与失败阶段', detail: '按请求和 Source Chain 核对 PAC、代理连接、认证与 CONNECT 事件。' }];
  }
  const actions: DiagnosticAction[] = [];

  if (suggestion.actions && suggestion.actions.length > 0) {
    suggestion.actions.forEach(actionText => {
      const role = inferRoleFromAction(actionText);
      actions.push({
        role,
        title: actionText.slice(0, 50),
        detail: actionText,
      });
    });
  }

  // 根据类别添加标准动作
  switch (category) {
    case 'dns':
      if (!actions.some(a => a.title.includes('nslookup'))) {
        actions.push({
          role: 'user',
          title: 'DNS 解析测试',
          detail: `先记录当前解析结果；中国大陆网络可用 ${MAINLAND_CHINA_DNS_COMPARISON_LIST} 逐个做临时对照，修改系统 DNS 前记录原配置并在测试后恢复`,
          command: 'nslookup example.com',
          platform: 'all',
          expectedResult: `记录响应状态、地址和解析器；首轮不默认选择 ${MAINLAND_CHINA_DNS_NON_DEFAULT_LIST}，差异不自动证明根因`,
        });
      }
      break;
    case 'tls':
      if (!actions.some(a => a.title.includes('openssl'))) {
        actions.push({
          role: 'user',
          title: 'TLS 握手测试',
          detail: '使用 openssl 检查 TLS 握手',
          command: 'openssl s_client -connect example.com:443 -servername example.com',
          platform: 'all',
          expectedResult: '应成功建立 TLS 连接',
        });
      }
      break;
    case 'connect':
      if (!actions.some(a => a.title.includes('ping'))) {
        actions.push({
          role: 'user',
          title: '网络连通性测试',
          detail: '使用 ping 记录 ICMP 响应和往返时间，再用 curl/connect 验证实际业务端口',
          command: 'ping example.com',
          platform: 'all',
          expectedResult: '目标不响应 ICMP 不等于 HTTP/TCP 不可达；应结合 curl、tracert/traceroute 和 NetLog 判断',
        });
      }
      break;
  }

  return actions;
}

/**
 * 从 action 文本推断角色
 * 优先级规则：按关键词匹配，第一个匹配到的角色胜出
 * 注意：这是一个启发式推断，上游 Suggestion 应尽量提供结构化 role
 */
function inferRoleFromAction(actionText: string): DiagnosticRole {
  const text = actionText.toLowerCase();
  // 只有明确要求专业人员处理时才归入 IT；DNS、代理、VPN 等关键词本身
  // 也会出现在用户可执行的查询和对比动作中，不能直接用来判角色。
  if (/(?:由|联系|交给)\s*it\b|网络管理员|检查企业|核对企业|管理员策略|团队按/i.test(actionText)) return 'it';
  if (/【自查】|nslookup|\bdig\b|\bping\b|tracert|traceroute|\bcurl\b|openssl|手机热点|切换(?:到|网络)|临时关闭|查看同一|打开失败/i.test(text)) return 'user';
  // 优先级 2：后端相关
  if (text.includes('后端') || text.includes('服务端') || text.includes('数据库') || text.includes('服务器') || text.includes('证书')) return 'backend';
  // 优先级 3：前端相关
  if (text.includes('前端') || text.includes('缓存策略') || text.includes('资源加载') || text.includes('页面')) return 'frontend';
  // 默认：用户
  return 'user';
}

// ========== 主转换函数 ==========

export function netlogToCards(
  result: AnalysisResult,
  suggestions: Suggestion[],
  events?: ParsedEvent[]
): DiagnosticCard[] {
  const debugTiming = isDiagnosisTimingDebugEnabled();
  const timingRows: TimingRow[] = [];
  const totalStart = performance.now();
  const suggestionStart = performance.now();
  const cards = suggestions.map((s, i) => suggestionToCard(s, i, result));
  recordTiming(debugTiming, timingRows, 'suggestionToCard map', suggestionStart, undefined, { suggestions: suggestions.length, cards: cards.length });

  const basicEnhancementStart = performance.now();
  const proxyHijackStart = performance.now();
  // 添加代理/VPN 环境卡片（如果检测到但未生成）
  if (result.proxyInfo.hasProxy && !cards.some(c => c.category === 'proxy')) {
    const proxyCard = buildProxyCard(result.proxyInfo, result);
    cards.push(proxyCard);
  }

  // 解析到 loopback/空地址只说明本地或策略性映射，不能直接命名为劫持。
  const hijackedDomains = result.failedDomains.filter(d =>
    d.ips.some(ip => ip === '127.0.0.1' || ip === '0.0.0.0' || ip === '::1')
  );
  const hasLocalAddressDnsCard = cards.some(card =>
    card.category === 'dns' && /解析到(?:本机|本地|空地址)|loopback/i.test(`${card.title} ${card.conclusion}`)
  );
  if (hijackedDomains.length > 0 && !hasLocalAddressDnsCard) {
    const dnsHijackCard = buildDnsHijackCard(hijackedDomains);
    cards.push(dnsHijackCard);
  }
  recordTiming(debugTiming, timingRows, 'proxy/dnsHijack cards', proxyHijackStart, undefined, { hijackedDomains: hijackedDomains.length, cards: cards.length });

  const dnsDetailStart = performance.now();
  // ========== 批次 C 增强：DNS 解析诊断卡片 ==========
  if (result.failedDomains.length > 0 && !cards.some(c => c.category === 'dns' && c.severity === 'critical')) {
    const dnsErrors = result.failedDomains.filter(d => d.errorCodes.some(ec => ec === -105 || ec === -137 || ec === -139));
    if (dnsErrors.length > 0) {
      cards.push({
        id: generateId('netlog-dns-detail', 0),
        source: 'netlog',
        category: 'dns',
        severity: 'critical',
        confidence: 'high',
        title: `DNS 解析失败 (${dnsErrors.length} 个域名)`,
        conclusion: `${dnsErrors.length} 个域名记录到 DNS 解析错误；可能包含中间尝试或重试，相关请求是否最终失败须复核 REQUEST_ALIVE END`,
        scope: {
          type: dnsErrors.length > 1 ? 'multi-domain' : 'single-domain',
          summary: `${dnsErrors.length} 个失败域名，失败事件次数不能代替受影响请求数`,
          affectedDomainCount: dnsErrors.length,
        },
        evidence: dnsErrors.slice(0, 5).map((d, i) => ({
          label: `失败域名 ${i + 1}`,
          value: `${d.domain} — 错误码: ${d.errorCodes.join(', ')}，失败 ${d.count} 次`,
          source: 'netlog',
        })),
        actions: [
          {
            role: 'user',
            title: '对照 DNS 解析结果',
            detail: `先记录当前解析器的返回状态和地址；中国大陆网络可用 ${MAINLAND_CHINA_DNS_COMPARISON_LIST} 逐个对照。临时修改系统 DNS 前记录原配置，测试后恢复。`,
            command: 'nslookup example.com 223.5.5.5',
            platform: 'all',
            expectedResult: `记录两侧返回状态与地址；首轮不默认选择 ${MAINLAND_CHINA_DNS_NON_DEFAULT_LIST}，不同结果仍需结合 Split DNS、CDN 和企业策略解释。`,
          },
          {
            role: 'it',
            title: '检查企业 DNS 配置',
            detail: '确认企业 DNS 服务器是否正常工作，检查 DHCP 分配的 DNS 地址',
          },
        ],
        limitations: [
          '域名错误汇总不能证明所有相关请求最终失败，也不能证明故障仍在持续或已经恢复。',
          ...(result.dnsServers.length === 0
            ? ['当前 NetLog 未包含 DNS 配置数据，无法判断使用的 DNS 服务器地址'] : []),
        ],
      });
    }
  }
  recordTiming(debugTiming, timingRows, 'dns detail cards', dnsDetailStart, undefined, { failedDomains: result.failedDomains.length, cards: cards.length });

  const tlsDetailStart = performance.now();
  // ========== 批次 C 增强：TLS/证书诊断卡片 ==========
  if (result.sslIssues.length > 0 && !cards.some(c => c.category === 'tls')) {
    const certHosts = [...new Set(result.sslIssues.map(si => si.host))];
    const tlsRequestIds = result.urlRequests.filter(request => {
      if (!request.error || !/SSL|TLS|CERT/.test(getNetErrorDescription(request.error))) return false;
      try { return certHosts.includes(new URL(request.url).hostname); } catch { return false; }
    }).map(request => request.id);
    const timeoutCerts = result.sslIssues.filter(si => si.category === 'timeout');
    const certCerts = result.sslIssues.filter(si => si.category === 'cert');
    const protocolCerts = result.sslIssues.filter(si => si.category === 'protocol');

    let conclusion = `${result.sslIssues.length} 个 SSL/TLS 问题涉及 ${certHosts.length} 个主机`;
    if (timeoutCerts.length > 0) {
      conclusion += `，其中 ${timeoutCerts.length} 个为握手超时（可能是网络问题而非证书问题）`;
    }
    if (certCerts.length > 0) {
      conclusion += `，${certCerts.length} 个为证书验证失败`;
    }

    cards.push({
      id: generateId('netlog-tls-detail', 0),
      source: 'netlog',
      category: 'tls',
      severity: certCerts.length > 0 ? 'critical' : 'warning',
      confidence: 'high',
      title: `TLS/证书问题 (${result.sslIssues.length} 个)`,
      conclusion,
      scope: {
        type: certHosts.length > 1 ? 'multi-domain' : 'single-domain',
        summary: `${result.sslIssues.length} 个 TLS 问题，涉及 ${certHosts.length} 个主机`,
        affectedRequestCount: tlsRequestIds.length || undefined,
        affectedDomainCount: certHosts.length,
      },
      relatedRequestIds: tlsRequestIds,
      evidence: [
        {
          label: '涉及主机',
          value: certHosts.join('、'),
          source: 'netlog',
        },
        {
          label: '超时类',
          value: `${timeoutCerts.length} 个`,
          source: 'netlog',
        },
        {
          label: '证书类',
          value: `${certCerts.length} 个`,
          source: 'netlog',
        },
        {
          label: '协议类',
          value: `${protocolCerts.length} 个`,
          source: 'netlog',
        },
      ],
      actions: [
        {
          role: 'user',
          title: 'TLS 握手测试',
          detail: '使用 openssl 检查目标主机的 TLS 握手是否正常',
          command: 'openssl s_client -connect example.com:443 -servername example.com',
          platform: 'all',
          expectedResult: '应成功建立 TLS 连接并显示证书信息',
        },
        ...(certCerts.length > 0 ? [{
          role: 'backend' as const,
          title: '检查证书有效性',
          detail: '确认服务器证书是否过期、域名是否匹配、证书链是否完整',
        }] : []),
        ...(timeoutCerts.length > 0 ? [{
          role: 'user' as const,
          title: '区分超时与证书问题',
          detail: '如果 SSL 事件关联到 -118，它表示连接尝试超时，不是 ERR_SSL_PROTOCOL_ERROR；需回到 socket/source chain 确认超时发生阶段。',
        }] : []),
      ],
      limitations: [
        'NetLog 的 SSL 事件可能不包含完整的证书链信息',
        '-118 是 ERR_CONNECTION_TIMED_OUT；出现在 SSL 相关 source 上也不能改写为证书或 TLS 协议错误',
      ],
    });
  }
  recordTiming(debugTiming, timingRows, 'tls detail cards', tlsDetailStart, undefined, { sslIssues: result.sslIssues.length, cards: cards.length });

  const stalledStart = performance.now();
  // ========== 批次 C 增强：连接池/排队诊断卡片 ==========
  if (result.stalledRequests.length > 0 && !cards.some(c => c.category === 'browser-queue')) {
    const stalledDomains = [...new Set(result.stalledRequests.map(r => {
      try { return new URL(r.url).hostname; } catch { return ''; }
    }).filter(Boolean))];
    cards.push({
      id: generateId('netlog-stalled', 0),
      source: 'netlog',
      category: 'browser-queue',
      severity: 'warning',
      confidence: 'high',
      title: `请求排队/停滞 (${result.stalledRequests.length} 个)`,
      conclusion: `${result.stalledRequests.length} 个请求出现停滞（stalled），浏览器可能因连接池耗尽或并发限制导致请求排队`,
      scope: buildScope(result.stalledRequests.length, stalledDomains.length, stalledDomains.length > 1 ? 'multi-domain' : 'global'),
      evidence: [
        {
          label: '停滞请求数',
          value: `${result.stalledRequests.length} 个`,
          source: 'netlog',
        },
        {
          label: '涉及域名',
          value: stalledDomains.slice(0, 5).join('、') + (stalledDomains.length > 5 ? ` 等 ${stalledDomains.length} 个` : ''),
          source: 'derived',
        },
      ],
      actions: [
        {
          role: 'frontend',
          title: '优化请求调度',
          detail: '减少页面加载时的并发请求数量，使用资源预加载、懒加载、优先级调度',
        },
        {
          role: 'frontend',
          title: '核对排队原因',
          detail: '检查连接池、请求优先级、重复请求和协议 stream 限制；HTTP/2 也受 SETTINGS_MAX_CONCURRENT_STREAMS 和流控约束。',
        },
      ],
    });
  }
  recordTiming(debugTiming, timingRows, 'stalled cards', stalledStart, undefined, { stalledRequests: result.stalledRequests.length, cards: cards.length });

  const networkChangeStart = performance.now();
  // ========== 批次 C 增强：网络切换诊断卡片 ==========
  const networkChangeCount = categoryCount(
    result,
    'networkChange',
    result.networkChanges.length,
  );
  if (networkChangeCount > 0 && !cards.some(c => c.category === 'network-change')) {
    const changeTimes = result.networkChanges.map(e => ({
      time: formatNetlogWallTime(e.time, result.timeTickOffset),
      type: e.params?.change_type || e.params?.type || e.phaseName || '未知',
    }));
    cards.push({
      id: generateId('netlog-netchange', 0),
      source: 'netlog',
      category: 'network-change',
      severity: networkChangeCount > 3 ? 'warning' : 'info',
      confidence: 'high',
      title: `检测到网络切换 (${networkChangeCount} 次)`,
      conclusion: `采集期间记录到 ${networkChangeCount} 次网络切换；只有与失败请求时间和 source chain 对齐时，才能把它作为请求异常的关联线索。`,
      scope: { type: 'global', summary: `记录 ${networkChangeCount} 次网络切换，受影响请求数无可用数据` },
      evidence: changeTimes.slice(0, 5).map((c, i) => ({
        label: `切换 ${i + 1}`,
        value: `${c.time} — ${c.type}`,
        source: 'netlog',
      })),
      actions: [
        {
          role: 'user',
          title: '稳定网络环境后重试',
          detail: '网络切换期间产生的错误可能是暂时性的，建议在稳定网络环境下重新采集',
        },
        {
          role: 'it',
          title: '排查网络切换原因',
          detail: '检查 WiFi/有线网络切换策略、VPN 连接稳定性、网络设备配置',
        },
      ],
      limitations: ['网络切换计数只能证明采集期间环境变化，不能单独确认它导致了请求失败或超时。'],
    });
  }
  recordTiming(debugTiming, timingRows, 'network change cards', networkChangeStart, undefined, { networkChanges: networkChangeCount, cards: cards.length });
  recordTiming(debugTiming, timingRows, 'basic enhancement cards total', basicEnhancementStart, undefined, { cards: cards.length });

  const temporalStart = performance.now();
  // ========== P1 增强：时间相关性 + 决策链路 ==========
  // 历史主瓶颈回归指标：用于观察时间相关性构建是否再次膨胀。
  cards.push(...buildTemporalCorrelationCards(result, events));
  recordTiming(debugTiming, timingRows, 'buildTemporalCorrelationCards', temporalStart, undefined, { connectionFailures: result.connectionFailures.length, cards: cards.length });

  const cacheDecisionStart = performance.now();
  const cacheDecisionCard = buildCacheDecisionCard(result);
  if (cacheDecisionCard && !cards.some(c => c.id.startsWith('netlog-cache-decision'))) {
    cards.push(cacheDecisionCard);
  }
  recordTiming(debugTiming, timingRows, 'buildCacheDecisionCard', cacheDecisionStart, undefined, { cards: cards.length });

  const proxyDecisionStart = performance.now();
  cards.push(...buildRequestProxyCards(result, events || []));
  const proxyDecisionCard = buildProxyDecisionCard(result);
  if (proxyDecisionCard && !cards.some(c => c.id.startsWith('netlog-proxy-decision'))) {
    cards.push(proxyDecisionCard);
  }
  recordTiming(debugTiming, timingRows, 'buildProxyDecisionCard', proxyDecisionStart, undefined, { cards: cards.length });

  const protocolDecisionStart = performance.now();
  const protocolDecisionCard = buildProtocolDecisionCard(result);
  if (protocolDecisionCard && !cards.some(c => c.id.startsWith('netlog-protocol-decision'))) {
    cards.push(protocolDecisionCard);
  }
  recordTiming(debugTiming, timingRows, 'buildProtocolDecisionCard', protocolDecisionStart, undefined, { cards: cards.length });

  const tlsCertificateStart = performance.now();
  const tlsCertificateCard = buildTlsCertificateEvidenceCard(result);
  if (tlsCertificateCard && !cards.some(c => c.id.startsWith('netlog-tls-cert-fields'))) {
    cards.push(tlsCertificateCard);
  }
  recordTiming(debugTiming, timingRows, 'buildTlsCertificateEvidenceCard', tlsCertificateStart, undefined, { cards: cards.length });

  const lifecycleStart = performance.now();
  // ========== Phase 3 增强：请求生命周期证据 ==========
  const lifecycleCandidates = result.slowRequests;
  const hasCompactLifecycle = lifecycleCandidates.length > 0
    && lifecycleCandidates.every(request => (
      request.relatedSourceIds
      && request.relatedSourceTypeNames
      && request.lifecycleStageDurations
    ));
  if ((events && events.length > 0) || hasCompactLifecycle) {
    const sourceGraphStart = performance.now();
    const graph = hasCompactLifecycle || !events
      ? undefined
      : getCachedSourceGraph(events, result.urlRequests);
    recordTiming(debugTiming, timingRows, 'getCachedSourceGraph', sourceGraphStart, undefined, { events: events?.length ?? 0, urlRequests: result.urlRequests.length });

    const sourceIdCacheStart = performance.now();
    const eventsBySourceId = hasCompactLifecycle || !events
      ? undefined
      : getCachedEventsBySourceId(events);
    recordTiming(debugTiming, timingRows, 'getCachedEventsBySourceId', sourceIdCacheStart, undefined, { sourceIds: eventsBySourceId?.size ?? 0 });

    const lifecycleCardsStart = performance.now();
    const lifecycleCards = netlogLifecycleToCards(result, events || [], {
      graph,
      eventsBySourceId,
    });
    lifecycleCards.forEach(c => cards.push(c));
    recordTiming(debugTiming, timingRows, 'netlogLifecycleToCards', lifecycleCardsStart, undefined, { lifecycleCards: lifecycleCards.length, cards: cards.length });
  }
  recordTiming(debugTiming, timingRows, 'lifecycle section total', lifecycleStart, undefined, { cards: cards.length });

  const enrichmentStart = performance.now();
  // 历史次瓶颈回归指标：用于观察诊断证据补全是否再次退化。
  const requestById = new Map(result.urlRequests.map(request => [request.id, request]));
  const enrichedCards = cards.map(card => {
    const enriched = enrichCardWithP1Evidence(card, result);
    const requests = (enriched.relatedSourceIds || [])
      .map(id => requestById.get(id))
      .filter((request): request is URLRequest => Boolean(request && Number.isFinite(request.startTime)));
    if (requests.length === 0 || requests.some(request => (
      typeof request.duration !== 'number' || !Number.isFinite(request.duration) || request.duration < 0
    ))) return enriched;
    return {
      ...enriched,
      timeRange: {
        startMs: Math.min(...requests.map(request => request.startTime)),
        endMs: Math.max(...requests.map(request => request.startTime + (request.duration ?? 0))),
        clock: 'relative' as const,
      },
    };
  });
  recordTiming(debugTiming, timingRows, 'enrichCardWithP1Evidence map', enrichmentStart, undefined, { cards: cards.length });

  const sortStart = performance.now();
  // 按严重程度排序
  const severityOrder = { critical: 0, warning: 1, info: 2 };
  enrichedCards.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  recordTiming(debugTiming, timingRows, 'sort enriched cards', sortStart, undefined, { cards: enrichedCards.length });
  recordTiming(debugTiming, timingRows, 'netlogToCards total', totalStart, undefined, { cards: enrichedCards.length });
  const keyTimingStages = new Set([
    'basic enhancement cards total',
    'buildTemporalCorrelationCards',
    'getCachedSourceGraph',
    'netlogLifecycleToCards',
    'lifecycle section total',
    'enrichCardWithP1Evidence map',
    'netlogToCards total',
  ]);
  emitTimingJson(debugTiming, 'netlogToCards key stages', timingRows.filter(row => keyTimingStages.has(row.stage)), {
    suggestions: suggestions.length,
    cards: enrichedCards.length,
    events: events?.length ?? 0,
    urlRequests: result.urlRequests.length,
    totalEvents: result.totalEvents,
    connectionFailures: result.connectionFailures.length,
    failedDomains: result.failedDomains.length,
    certIssues: result.certIssues.length,
  });

  return enrichedCards.map(card => ({ ...card, evidenceFiles: { netlog: getFileIdentity(result) } }));
}

function buildTemporalCorrelationCards(result: AnalysisResult, events?: ParsedEvent[]): DiagnosticCard[] {
  const debugTiming = isDiagnosisTimingDebugEnabled();
  const timingRows: TimingRow[] = [];
  const totalStart = performance.now();

  const lookupStart = performance.now();
  const requestLookup = getRequestLookup(result);
  const hasCompactSourceOwners = result.urlRequests.some(request => (
    request.relatedSourceIds && request.relatedSourceIds.length > 0
  ));
  if ((!events || events.length === 0) && !hasCompactSourceOwners) return [];
  const graph = hasCompactSourceOwners || !events
    ? null
    : getCachedSourceGraph(events, result.urlRequests);
  const relatedSourcesByRequestId = new Map<number, Set<number>>();
  const getRelatedSources = (requestId: number) => {
    const cached = relatedSourcesByRequestId.get(requestId);
    if (cached) return cached;
    const compactSourceIds = requestLookup.byId.get(requestId)?.relatedSourceIds;
    const value = new Set(
      compactSourceIds
      || (graph ? collectRelatedSourceIdsFromGraph(graph, requestId) : [requestId]),
    );
    relatedSourcesByRequestId.set(requestId, value);
    return value;
  };
  recordTiming(debugTiming, timingRows, 'getRequestLookup', lookupStart, undefined, { urlRequests: result.urlRequests.length });

  const contextStart = performance.now();
  const failuresWithContext = result.connectionFailures
    .map(failure => {
      const requestIds = failure.requestId !== undefined
        ? [failure.requestId]
        : (requestLookup.idsByUrl.get(failure.url) || []);
      const relatedSourceIds = new Set(requestIds.flatMap(requestId => Array.from(getRelatedSources(requestId))));
      const context = findEventsAround(result, failure.time, 3000)
        .filter(item => relatedSourceIds.has(item.event.source.id));
      return { failure, requestIds, context };
    })
    .filter(item => item.context.length > 0);
  recordTiming(debugTiming, timingRows, 'findEventsAround all failures', contextStart, undefined, {
    connectionFailures: result.connectionFailures.length,
    failuresWithContext: failuresWithContext.length,
  });

  if (failuresWithContext.length < 2) {
    recordTiming(debugTiming, timingRows, 'buildTemporalCorrelationCards total', totalStart, undefined, { emittedCards: 0 });
    emitTimingJson(debugTiming, 'buildTemporalCorrelationCards internals', timingRows, {
      connectionFailures: result.connectionFailures.length,
      failuresWithContext: failuresWithContext.length,
    });
    return [];
  }

  const aggregateStart = performance.now();
  const allRelatedRequestIds = Array.from(new Set(failuresWithContext.flatMap(item => item.requestIds)));
  const relatedRequestIds = allRelatedRequestIds;
  const kindCounts = failuresWithContext.reduce<Record<string, number>>((acc, item) => {
    item.context.forEach(ctx => { acc[ctx.kind] = (acc[ctx.kind] || 0) + 1; });
    return acc;
  }, {});
  const dominantKind = Object.entries(kindCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || '网络上下文';
  recordTiming(debugTiming, timingRows, 'aggregate related ids and kinds', aggregateStart, undefined, {
    relatedRequestIds: relatedRequestIds.length,
    contextKinds: Object.keys(kindCounts).length,
  });

  const cardStart = performance.now();
  const resultCards = [addConfidenceDetails({
    id: generateId('netlog-time-correlation', 0),
    source: 'netlog',
    category: dominantKind.includes('代理') ? 'proxy' : dominantKind.includes('TLS') ? 'tls' : dominantKind.includes('缓存') ? 'cache' : dominantKind.includes('HTTP') || dominantKind.includes('QUIC') ? 'protocol' : 'network-change',
    severity: failuresWithContext.length >= 5 ? 'warning' : 'info',
    confidence: 'medium',
    title: `异常时间窗口相关性 (${failuresWithContext.length} 个失败点)`,
    conclusion: `${failuresWithContext.length} 个连接失败在同一 source chain 且 ±3s 内伴随 ${dominantKind} 等底层事件，可作为跨层候选线索；具体因果仍需查看对应事件顺序。`,
    scope: allRelatedRequestIds.length > 0
      ? buildScope(allRelatedRequestIds.length, new Set(failuresWithContext.map(item => hostFromUrl(item.failure.url)).filter(Boolean)).size, 'global')
      : { type: 'unknown', summary: `${failuresWithContext.length} 个失败点，尚未计算受影响请求数` },
    evidence: failuresWithContext.slice(0, 6).map((item, i) => ({
      label: `相关失败 ${i + 1}`,
      value: `${hostFromUrl(item.failure.url) || sanitizeDiagnosticUrl(item.failure.url)} · 错误 ${item.failure.error} · ${item.context.map(ctx => `${ctx.kind}/${ctx.event.typeName}(Δ${ctx.delta.toFixed(0)}ms)`).join('、')}`,
      source: 'derived' as const,
      requestIds: requestLookup.idsByUrl.get(item.failure.url) || [],
    })),
    actions: [
      {
        role: 'it',
        title: '按时间窗口排查网络/代理变更',
        detail: '优先核对失败发生时段内是否存在网络切换、代理策略更新、VPN 重连或 TLS 拦截策略变更',
      },
      {
        role: 'user',
        title: '复现时保持网络环境稳定',
        detail: '重新采集时避免 Wi-Fi/有线/VPN 切换，以确认失败是否仍在同一时间窗口聚集',
      },
    ],
    relatedRequestIds: relatedRequestIds.length > 0 ? relatedRequestIds : undefined,
    navigationTarget: { tab: 'events', keyword: 'net_error', errorOnly: true },
  }, [
    { label: '时间聚集', impact: 'positive', detail: `${failuresWithContext.length} 个失败点存在 ±3s 上下文事件` },
    { label: '跨层佐证', impact: 'positive', detail: Object.entries(kindCounts).map(([k, v]) => `${k} ${v}`).join('，') },
  ], relatedRequestIds.length === 0 ? [{ label: '请求映射不足', impact: 'negative', detail: '部分失败未映射到 URL_REQUEST，只能从时间维度推断' }] : [])];
  recordTiming(debugTiming, timingRows, 'create temporal card', cardStart, undefined, { emittedCards: resultCards.length });
  recordTiming(debugTiming, timingRows, 'buildTemporalCorrelationCards total', totalStart, undefined, { emittedCards: resultCards.length });
  emitTimingJson(debugTiming, 'buildTemporalCorrelationCards internals', timingRows, {
    connectionFailures: result.connectionFailures.length,
    failuresWithContext: failuresWithContext.length,
    relatedRequestIds: relatedRequestIds.length,
  });
  return resultCards;
}

function buildCacheDecisionCard(result: AnalysisResult): DiagnosticCard | null {
  const cacheStat = result.eventCategoryStats?.cache;
  const cacheEventCount = cacheStat?.count ?? result.cacheEvents.length;
  if (cacheEventCount === 0) return null;

  const cacheText = result.cacheEvents.map(e => `${e.typeName} ${JSON.stringify(e.params || {})}`.toLowerCase());
  const hitCount = cacheStat?.hitCount
    ?? cacheText.filter(t => t.includes('hit')).length;
  const missCount = cacheStat?.missCount
    ?? cacheText.filter(t => t.includes('miss') || t.includes('create') || t.includes('doom')).length;
  const errorCount = cacheStat?.errorCount
    ?? result.cacheEvents.filter(e => e.params?.net_error !== undefined && e.params.net_error !== 0).length;
  const finalCacheFailureCount = result.connectionFailures.filter(failure => classifyNetError(failure.error).catName === '缓存').length;

  return addConfidenceDetails({
    id: generateId('netlog-cache-decision', 0),
    source: 'netlog',
    category: 'cache',
    severity: finalCacheFailureCount > 0 ? 'warning' : 'info',
    confidence: 'medium',
    title: `缓存决策链路 (${cacheEventCount} 条事件)`,
    conclusion: `NetLog 记录到 ${cacheEventCount} 条缓存相关事件，命中线索 ${hitCount} 条、未命中/重建线索 ${missCount} 条、携带 net_error 的事件 ${errorCount} 条；这些是缓存状态证据，不能直接等同于失败请求。`,
    scope: { type: 'global', summary: `记录到 ${cacheEventCount} 条缓存事件，受影响请求数尚未确认` },
    evidence: result.cacheEvents.slice(0, 6).map((e, i) => ({
      label: `缓存事件 ${i + 1}`,
      value: `${formatNetlogTime(e.time)} · ${e.typeName} · source#${e.source.id}`,
      source: 'netlog' as const,
      fieldPath: `events[source.id=${e.source.id}].params`,
      detail: Object.keys(e.params || {}).slice(0, 8).join(', ') || '无 params 字段',
      sourceIds: [e.source.id],
    })),
    actions: [
      {
        role: 'frontend',
        title: '核对缓存策略与资源版本',
        detail: '检查 Cache-Control、ETag、Service Worker、资源 hash 是否导致频繁绕过缓存或缓存重建',
      },
      {
        role: 'backend',
        title: '确认静态资源缓存头',
        detail: '对静态资源设置稳定的 max-age/immutable，对接口响应避免错误缓存',
      },
    ],
    relatedSourceIds: Array.from(new Set(result.cacheEvents.map(e => e.source.id))),
    navigationTarget: { tab: 'events', keyword: 'cache' },
    limitations: ['缓存事件数不是受影响请求数；只有同一请求 source chain 上的终态错误才能提高归因置信度。'],
  }, finalCacheFailureCount > 0 ? [
    { label: '终态缓存失败', impact: 'positive', detail: `${finalCacheFailureCount} 个请求以缓存类 net_error 结束` },
  ] : [], [], [
    { label: '缓存事件背景', impact: 'neutral', detail: `采集到 ${cacheEventCount} 条缓存事件` },
  ]);
}

function buildRequestProxyCards(result: AnalysisResult, events: ParsedEvent[]): DiagnosticCard[] {
  const requestIds = new Set(result.urlRequests.map(request => request.id));
  const requestTypes = new Map<number, number>();
  const redirectedRequests = new Set<number>();
  const bindings: ParsedEvent[] = [];
  const decisions = new Map<number, ParsedEvent[]>();
  const ingest = (event: ParsedEvent) => {
    if (event.source.typeName === 'URL_REQUEST' && requestIds.has(event.source.id)) {
      requestTypes.set(event.source.id, event.source.type);
      if (event.typeName === 'URL_REQUEST_REDIRECTED' || event.typeName === 'URL_REQUEST_DELEGATE_RECEIVED_REDIRECT') {
        redirectedRequests.add(event.source.id);
      }
    }
    if (event.typeName === 'HTTP_STREAM_JOB_CONTROLLER_BOUND') bindings.push(event);
    if (event.typeName === 'HTTP_STREAM_JOB_CONTROLLER_PROXY_SERVER_RESOLVED'
      && event.source.typeName === 'HTTP_STREAM_JOB_CONTROLLER') {
      const list = decisions.get(event.source.id) || [];
      list.push(event);
      decisions.set(event.source.id, list);
    }
  };
  // Keep only the small set of relevant events, never copy the complete event list.
  events.forEach(ingest);
  result.proxyEvents.forEach(ingest);
  result.urlRequests.forEach(request => request.events.forEach(ingest));
  const requestControllers = new Map<number, Set<number>>();
  const controllerRequests = new Map<number, Set<number>>();
  for (const event of bindings) {
    const dependency = event.params.source_dependency;
    const id = dependency?.id;
    if (typeof id !== 'number' || !Number.isInteger(id)) continue;
    const fromRequest = event.source.typeName === 'URL_REQUEST';
    const fromController = event.source.typeName === 'HTTP_STREAM_JOB_CONTROLLER';
    if (!fromRequest && !fromController) continue;
    const requestId = fromRequest ? event.source.id : id;
    const controllerId = fromRequest ? id : event.source.id;
    const controllerEvents = decisions.get(controllerId);
    const expectedType = fromRequest ? controllerEvents?.[0].source.type : requestTypes.get(requestId);
    if (dependency.type !== undefined && expectedType !== undefined && dependency.type !== expectedType) continue;
    if (fromController && controllerEvents?.length && event.source.type !== controllerEvents[0].source.type) continue;
    const controllers = requestControllers.get(requestId) || new Set<number>();
    controllers.add(controllerId);
    requestControllers.set(requestId, controllers);
    const requests = controllerRequests.get(controllerId) || new Set<number>();
    requests.add(requestId);
    controllerRequests.set(controllerId, requests);
  }
  return result.urlRequests.flatMap(request => {
    const error = request.outcome?.state === 'failed' ? request.outcome.terminalCode : undefined;
    if (error === undefined || redirectedRequests.has(request.id)) return [];
    const controllers = requestControllers.get(request.id);
    // Multiple controllers can represent redirects; shared controllers or
    // conflicting decisions cannot safely identify the failing path.
    if (controllers?.size !== 1) return [];
    const controllerId = Array.from(controllers)[0];
    if (controllerRequests.get(controllerId)?.size !== 1) return [];
    const controllerEvents = decisions.get(controllerId);
    if (!controllerEvents?.length) return [];
    const rawChoices = new Set(controllerEvents.map(event => {
      const value = event.params.proxy_chain ?? event.params.proxy_server;
      return typeof value === 'string' ? value.trim() : '';
    }));
    if (rawChoices.size !== 1) return [];
    const choice = Array.from(rawChoices)[0];
    // Chromium currently emits "[scheme://host:port]". Accept legacy PAC
    // notation too, but never treat DIRECT or an alternatives list as a proxy.
    const modern = /^\[((?:https?|socks4|socks5|quic):\/\/[^\s,;\]]+)\]$/i.exec(choice);
    const legacy = /^(?:PROXY|HTTPS?|SOCKS4?|SOCKS5)\s+[^;\s]+$/i.test(choice);
    if (!modern && !legacy) return [];
    const safeChoice = modern ? (() => {
      try { const parsed = new URL(modern[1]); return `[${parsed.protocol}//${parsed.host}]`; }
      catch { return '[代理地址无法安全解析]'; }
    })() : sanitizeProxyValue(choice);
    const decision = controllerEvents[0];
    const proxyFailure = classifyNetError(error).catName === '代理';
    const url = sanitizeDiagnosticUrl(request.url);
    const eventIds = decision.originalEventId === undefined ? [`${controllerId}:${decision.typeName}`] : [String(decision.originalEventId)];
    const terminalEventIds = request.outcome?.terminalEventId === undefined
      ? [`${request.id}:REQUEST_ALIVE`] : [String(request.outcome.terminalEventId)];
    return [{
      id: generateId('netlog-proxy-request', request.id), source: 'netlog' as const,
      category: 'proxy' as const, severity: 'warning' as const, confidence: 'medium' as const,
      title: proxyFailure ? '请求记录代理路径失败' : '失败请求记录代理选择',
      conclusion: proxyFailure
        ? `${url} 的请求选择了代理，最终记录 ${getNetErrorDescription(error)}（${error}）；这证明代理类失败现象，具体故障原因仍需核验。`
        : `${url} 的请求选择了代理，最终记录 ${getNetErrorDescription(error)}（${error}）；代理选择不能证明失败由代理导致，原因仍待确认。`,
      scope: { type: 'single-request' as const, summary: '影响 1 个请求', affectedRequestCount: 1 },
      evidence: [
        { label: '请求 URL', value: url, source: 'netlog' as const, requestIds: [request.id], sourceIds: [request.id] },
        { label: '代理选择', value: safeChoice, source: 'netlog' as const, sourceIds: [controllerId], eventIds },
        { label: '请求终态错误', value: `${getNetErrorDescription(error)}（${error}）`, source: 'netlog' as const,
          requestIds: [request.id], sourceIds: [request.id], eventIds: terminalEventIds },
      ],
      actions: [
        { role: 'user' as const, title: '关闭自用代理后重试同一目标', detail: '仅对自己管理且允许关闭的代理，保持网络和目标不变，关闭后重试同一请求，测试后恢复原设置。受管代理请交由 IT 验证。',
          risk: 'needs-approval' as const,
          expectedResult: '记录同一目标重试是否仍出现相同错误；结果变化仅支持路径相关，不能单独确认根因。',
          nextIfFailed: '若仍失败，保留同次 HAR 和 NetLog，交由 IT 对照请求终态和 source chain。' },
        { role: 'it' as const, title: '联系 IT 核验受管代理', detail: '企业受管代理请联系 IT，提供请求标识、代理选择和终态错误，核验策略及对应代理路径。' },
      ],
      limitations: ['代理选择不等于代理已经成功建立连接；具体失败阶段和原因须结合该请求 source chain 及受控对比确认。'],
      relatedRequestIds: [request.id], relatedSourceIds: [request.id, controllerId],
      navigationTarget: { tab: 'requests' as const, requestIds: [request.id] },
    }];
  });
}

function buildProxyDecisionCard(result: AnalysisResult): DiagnosticCard | null {
  const proxyEventCount = categoryCount(result, 'proxy', result.proxyEvents.length);
  if (proxyEventCount === 0 && !result.proxyInfo.hasProxy) return null;

  return addConfidenceDetails({
    id: generateId('netlog-proxy-decision', 0),
    source: 'netlog',
    category: 'proxy',
    severity: 'info',
    confidence: 'medium',
    title: `代理决策链路 (${proxyEventCount} 条事件)`,
    conclusion: result.proxyInfo.hasProxy
      ? `当前存在代理配置（${result.proxyInfo.proxyType || '未知模式'}），并采集到 ${proxyEventCount} 条代理相关事件；配置和时间接近不足以证明某个请求使用代理或由代理导致失败。`
      : `采集到 ${proxyEventCount} 条代理相关事件，但未解析出稳定代理配置，建议进一步核验代理自动探测和 PAC 解析结果`,
    scope: { type: 'global', summary: `记录到 ${proxyEventCount} 条代理事件，尚未确认受影响请求` },
    evidence: [
      { label: '代理模式', value: result.proxyInfo.proxyType || '未识别', source: 'netlog' as const },
      ...(result.proxyInfo.proxyList.length > 0 ? [{ label: '代理列表', value: result.proxyInfo.proxyList.slice(0, 5).map(sanitizeProxyValue).join(', '), source: 'netlog' as const }] : []),
      ...(result.proxyInfo.pacUrl ? [{ label: 'PAC 地址', value: sanitizeDiagnosticUrl(result.proxyInfo.pacUrl), source: 'netlog' as const }] : []),
      ...result.proxyEvents.slice(0, 5).map((e, i) => ({
        label: `代理事件 ${i + 1}`,
        value: `${formatNetlogTime(e.time)} · ${e.typeName} · source#${e.source.id}`,
        source: 'netlog' as const,
        detail: Object.keys(e.params || {}).slice(0, 8).join(', ') || '无 params 字段',
        sourceIds: [e.source.id],
      })),
    ],
    actions: [
      {
        role: 'it',
        title: '核验 PAC 与代理服务器',
        detail: '检查 PAC 返回结果、代理服务器健康状态、认证策略和目标域名分流规则',
      },
    ],
    relatedRequestIds: [],
    relatedSourceIds: Array.from(new Set(result.proxyEvents.map(e => e.source.id))),
    navigationTarget: { tab: 'events', keyword: 'proxy' },
  }, [], proxyEventCount === 0 ? [{ label: '缺少过程事件', impact: 'negative', detail: '仅能依据代理配置判断，缺少代理解析过程' }] : [], [
    ...(result.proxyInfo.hasProxy ? [{ label: '代理配置背景', impact: 'neutral' as const, detail: '已解析到代理配置，但配置存在不等于请求由代理导致' }] : []),
    ...(proxyEventCount > 0 ? [{ label: '代理事件背景', impact: 'neutral' as const, detail: `采集到 ${proxyEventCount} 条代理相关事件` }] : []),
  ]);
}

function buildProtocolDecisionCard(result: AnalysisResult): DiagnosticCard | null {
  const http2Stat = result.eventCategoryStats?.http2;
  const quicStat = result.eventCategoryStats?.quic;
  const http2EventCount = http2Stat?.count ?? result.http2Events.length;
  const quicEventCount = quicStat?.count ?? result.quicEvents.length;
  if (http2EventCount === 0 && quicEventCount === 0 && Object.keys(result.protocols).length === 0) return null;

  const protocolSummary = Object.entries(result.protocols)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => `${name}:${count}`)
    .join('，') || '请求未记录明确协议';
  const protocolErrorEvidence = [
    ...(http2Stat?.errorEvidence || result.http2Events
      .filter(e => e.params?.net_error !== undefined && e.params.net_error !== 0)
      .slice(0, 4)
      .map(e => ({
        time: e.time,
        typeName: e.typeName,
        sourceId: e.source.id,
        error: Number(e.params.net_error),
      }))),
    ...(quicStat?.errorEvidence || result.quicEvents
      .filter(e => e.params?.net_error !== undefined && e.params.net_error !== 0)
      .slice(0, 4)
      .map(e => ({
        time: e.time,
        typeName: e.typeName,
        sourceId: e.source.id,
        error: Number(e.params.net_error),
      }))),
  ].slice(0, 4);
  const protocolErrorCount = (http2Stat?.errorCount ?? result.http2Events.filter(e =>
    e.params?.net_error !== undefined && e.params.net_error !== 0
  ).length) + (quicStat?.errorCount ?? result.quicEvents.filter(e =>
    e.params?.net_error !== undefined && e.params.net_error !== 0
  ).length);
  const goawayCount = http2Stat?.goawayCount
    ?? result.http2Events.filter(e => e.typeName.includes('GOAWAY')).length;

  return addConfidenceDetails({
    id: generateId('netlog-protocol-decision', 0),
    source: 'netlog',
    category: 'protocol',
    severity: protocolErrorCount > 0 || goawayCount > 0 ? 'warning' : 'info',
    confidence: 'medium',
    title: '协议选择与降级线索',
    conclusion: `协议分布为 ${protocolSummary}；HTTP/2 事件 ${http2EventCount} 条，QUIC 事件 ${quicEventCount} 条，协议错误 ${protocolErrorCount} 条，可用于核验 H2/QUIC 路径变化、GOAWAY 和回退事实，不能单独确认代理阻断`,
    scope: { type: 'global', summary: `协议统计覆盖 ${result.urlRequests.length} 个请求，不代表这些请求均受协议问题影响` },
    evidence: [
      { label: '协议分布', value: protocolSummary, source: 'netlog' as const },
      { label: 'HTTP/2 事件', value: `${http2EventCount} 条，GOAWAY ${goawayCount} 条`, source: 'netlog' as const },
      { label: 'QUIC 事件', value: `${quicEventCount} 条`, source: 'netlog' as const },
      ...(result.proxyInfo.hasProxy ? [{ label: '代理环境', value: '检测到代理配置；是否影响协议协商需核验同一请求链', source: 'derived' as const }] : []),
      ...protocolErrorEvidence.map((event, i) => ({
        label: `协议错误 ${i + 1}`,
        value: `${formatNetlogTime(event.time)} · ${event.typeName} · net_error=${event.error}`,
        source: 'netlog' as const,
        sourceIds: [event.sourceId],
      })),
    ],
    actions: [
      {
        role: 'backend',
        title: '核对 ALPN 与 HTTP/2/3 配置',
        detail: '检查服务端 ALPN、TLS 配置、HTTP/2 GOAWAY 原因和 QUIC/UDP 443 可达性',
      },
      {
        role: 'it',
        title: '核对代理对协议的影响',
        detail: '对照代理/VPN 状态、协议错误和回退结果；只有同一请求链与开关对比对齐时，才提高代理路径相关性',
      },
    ],
    relatedSourceIds: Array.from(new Set([...result.http2Events, ...result.quicEvents].map(e => e.source.id))),
    navigationTarget: { tab: 'ssl-protocol', keyword: 'protocol' },
  }, [
    { label: '协议事件', impact: 'positive', detail: `HTTP/2 ${http2EventCount} 条，QUIC ${quicEventCount} 条` },
    ...(Object.keys(result.protocols).length > 0 ? [{ label: '请求协议分布', impact: 'positive' as const, detail: protocolSummary }] : []),
    ...(protocolErrorCount > 0 ? [{ label: '协议错误', impact: 'positive' as const, detail: `${protocolErrorCount} 条协议事件包含 net_error` }] : []),
  ]);
}

function buildTlsCertificateEvidenceCard(result: AnalysisResult): DiagnosticCard | null {
  if (result.certIssues.length === 0) return null;

  const detailedIssues = result.certIssues
    .map(issue => ({ issue, details: extractCertDetails(issue.event.params || {}) }))
    .filter(item => item.details.length > 0);

  if (detailedIssues.length === 0) return null;

  const hosts = Array.from(new Set(result.certIssues.map(issue => issue.host).filter(Boolean)));
  return addConfidenceDetails({
    id: generateId('netlog-tls-cert-fields', 0),
    source: 'netlog',
    category: 'tls',
    severity: result.certIssues.some(issue => issue.category === 'cert') ? 'warning' : 'info',
    confidence: 'medium',
    title: `TLS 证书字段证据 (${detailedIssues.length} 条)`,
    conclusion: `NetLog 中有 ${detailedIssues.length} 条 TLS/证书异常携带证书字段，可进一步核验证书主体、SAN、颁发者、有效期和验证状态`,
    scope: { type: hosts.length > 1 ? 'multi-domain' : 'single-domain', summary: `${hosts.length} 个主机的证书事件，受影响请求数尚未确认`, affectedDomainCount: hosts.length },
    evidence: detailedIssues.slice(0, 6).map((item, i) => ({
      label: `证书字段 ${i + 1}`,
      value: `${item.issue.host || '未知主机'} · 错误 ${item.issue.error} · ${item.details.join('；')}`,
      source: 'netlog' as const,
      fieldPath: `events[source.id=${item.issue.event.source.id}].params`,
      sourceIds: [item.issue.event.source.id],
    })),
    actions: [
      {
        role: 'backend',
        title: '核验证书链与域名匹配',
        detail: '对照证书 subject/SAN、issuer、有效期和浏览器错误码，确认服务器证书链是否完整且覆盖访问域名',
      },
    ],
    relatedSourceIds: Array.from(new Set(detailedIssues.map(item => item.issue.event.source.id))),
    navigationTarget: { tab: 'ssl-protocol', keyword: 'certificate' },
  }, [
    { label: '证书字段', impact: 'positive', detail: `${detailedIssues.length} 条异常包含可读证书字段` },
    { label: 'TLS 异常', impact: 'positive', detail: `总计 ${result.certIssues.length} 条证书/TLS 异常` },
  ]);
}

function buildProxyCard(proxyInfo: ProxyInfo, result: AnalysisResult): DiagnosticCard {
  const evidence: DiagnosticEvidence[] = [
    {
      label: '代理模式',
      value: proxyInfo.proxyType || '未知',
      source: 'netlog',
    },
  ];
  if (proxyInfo.proxyList.length > 0) {
    evidence.push({
      label: '代理服务器',
      value: proxyInfo.proxyList.map(sanitizeProxyValue).join(', '),
      source: 'netlog',
    });
  }
  if (proxyInfo.pacUrl) {
    evidence.push({
      label: 'PAC 地址',
      value: sanitizeDiagnosticUrl(proxyInfo.pacUrl),
      source: 'netlog',
    });
  }

  return {
    id: generateId('netlog-proxy', 0),
    source: 'netlog',
    category: 'proxy',
    severity: 'info',
    confidence: 'high',
    title: '检测到代理服务器配置',
    conclusion: `当前配置了代理（模式: ${proxyInfo.proxyType || '未知'}）；配置存在是环境事实，不等于请求使用代理或代理故障，也不足以确定 VPN 类型`,
    scope: { type: 'global', summary: '代理环境事实，受影响请求数尚未确认' },
    evidence,
    actions: [
      {
        role: 'it',
        title: '检查代理配置',
        detail: '确认代理服务器是否正常运行，PAC 脚本是否正确配置',
      },
    ],
  };
}

function buildDnsHijackCard(hijackedDomains: FailedDomain[]): DiagnosticCard {
  return {
    id: generateId('netlog-hijack', 0),
    source: 'netlog',
    category: 'dns',
    severity: 'critical',
    confidence: 'high',
    title: `域名解析到本机或空地址 (${hijackedDomains.length} 个域名)`,
    conclusion: 'NetLog 记录到域名解析为 127.0.0.1、0.0.0.0 或 ::1，可能来自 hosts、广告过滤、安全软件、企业 DNS 或本机代理策略，需要先核对该解析是否符合预期。',
    scope: { type: 'multi-domain', summary: `${hijackedDomains.length} 个域名记录本地地址，受影响请求数尚未确认`, affectedDomainCount: hijackedDomains.length },
    evidence: hijackedDomains.map((d, i) => ({
      label: `本地地址映射 ${i + 1}`,
      value: `${d.domain} → ${d.ips.filter(ip => ip === '127.0.0.1' || ip === '0.0.0.0').join(', ')}`,
      source: 'netlog',
    })),
    actions: [
      {
        role: 'user',
        title: '对比当前与公共 DNS 解析',
        detail: `先使用当前 DNS 和 ${MAINLAND_CHINA_DNS_COMPARISON_LIST} 对比解析结果；临时修改系统 DNS 前记录原配置，测试后恢复。`,
        command: 'nslookup example.com 223.5.5.5',
        platform: 'all',
        expectedResult: `对比结果只能说明本机/企业解析是否不同；首轮不默认选择 ${MAINLAND_CHINA_DNS_NON_DEFAULT_LIST}，内网域名解析到私网或本机地址仍可能符合预期。`,
      },
      {
        role: 'it',
        title: '核对企业解析策略',
        detail: '联系 IT 确认 DHCP、Split DNS、hosts 下发和安全过滤是否有意返回本地/空地址；只有确认配置错误后再变更。',
      },
    ],
    limitations: [
      '解析到私网 IP 不一定异常，企业内网服务、Split DNS、内网域名都可能解析到私网 IP',
    ],
  };
}

// ========== 采集质量检测 ==========

export function checkNetlogQuality(result: AnalysisResult): CollectionQuality {
  const issues: CollectionQuality['issues'] = [];
  const missingFields: string[] = [];
  const recommendations: string[] = [];
  const assessment = result.qualityReport?.assessment;
  const dataIncomplete = assessment?.availability === 'partial' || assessment?.availability === 'unavailable';
  if (dataIncomplete) {
    issues.push({
      type: 'insufficient_data', severity: 'warning', message: '存在隔离或缺失事件',
      detail: '坏事件不参与终态、耗时和状态推断；未发现错误不能证明正常，也不能证明故障已经恢复。',
    });
  }

  // 检查事件数量
  if (result.totalEvents < 50) {
    issues.push({
      type: 'insufficient_data',
      severity: 'warning',
      message: '事件数量过少',
      detail: `仅 ${result.totalEvents} 个事件，可能无法完整反映网络状况`,
    });
    recommendations.push('建议在更多场景下采集 NetLog，确保包含完整的网络交互过程');
  }

  // 检查是否包含 constants
  if (result.totalEvents > 0 && !result.systemInfo.browser) {
    issues.push({
      type: 'missing_field',
      severity: 'info',
      message: '未包含系统信息',
      detail: 'NetLog 未包含浏览器/操作系统信息，可能影响部分诊断',
    });
    missingFields.push('systemInfo');
  }

  // 检查 DNS 事件
  if (result.dnsEvents.length === 0) {
    issues.push({
      type: 'missing_field',
      severity: 'info',
      message: '未包含 DNS 事件',
      detail: '当前 NetLog 未包含 DNS 配置数据，因此无法判断 DNS 服务器地址',
    });
    missingFields.push('dnsEvents');
    recommendations.push('采集 NetLog 时确保勾选 "Include raw bytes" 选项');
  }

  // 检查 Proxy 事件
  if (result.proxyEvents.length === 0 && !result.proxyInfo.hasProxy) {
    issues.push({
      type: 'missing_field',
      severity: 'info',
      message: '未包含代理事件',
      detail: '当前 NetLog 未包含代理相关事件，无法判断代理配置',
    });
    missingFields.push('proxyEvents');
  }

  // 检查 SSL 事件
  if (result.sslEvents.length === 0 && result.urlRequests.some(r => r.url?.startsWith('https:'))) {
    issues.push({
      type: 'missing_field',
      severity: 'info',
      message: '未包含 SSL 事件',
      detail: '存在 HTTPS 请求但未记录 SSL 事件，无法分析 TLS 握手细节',
    });
    missingFields.push('sslEvents');
  }

  // 检查 URL_REQUEST
  if (result.urlRequests.length === 0) {
    issues.push({
      type: 'insufficient_data',
      severity: 'warning',
      message: '未包含 URL 请求',
      detail: 'NetLog 中未找到 URL_REQUEST 事件，无法进行请求级分析',
    });
  }

  // 检查采集时间跨度
  const timeSpan = result.timeRange.end - result.timeRange.start;
  if (timeSpan > 0 && timeSpan < 5000) {
    issues.push({
      type: 'suspicious_pattern',
      severity: 'info',
      message: '采集时间跨度过短',
      detail: `仅 ${(timeSpan / 1000).toFixed(1)} 秒，可能未完整记录网络交互`,
    });
    recommendations.push('建议在完整复现问题后再停止 NetLog 采集');
  }

  // ===== 新增：检查 polledData =====
  if (!result.systemInfo.browser && result.totalEvents > 100) {
    issues.push({
      type: 'missing_field',
      severity: 'info',
      message: '可能缺少 polledData',
      detail: 'NetLog 可能缺少轮询数据（polledData），影响实时状态分析',
    });
    missingFields.push('polledData');
  }

  // ===== 新增：检查 socket 事件 =====
  const hasHttpsRequests = result.urlRequests.some(r => r.url?.startsWith('https:'));
  const hasSocketEvents = result.sslEvents.length > 0 || result.urlRequests.some(r => r.error !== undefined && r.error !== 0);
  if (hasHttpsRequests && !hasSocketEvents && result.totalEvents > 50) {
    issues.push({
      type: 'missing_field',
      severity: 'info',
      message: '可能缺少 socket 层事件',
      detail: '存在 HTTPS 请求但未检测到 socket/SSL 连接事件，可能影响连接层分析',
    });
    missingFields.push('socketEvents');
  }

  // ===== 新增：检查 URL_REQUEST 深度 =====
  if (result.urlRequests.length > 0 && result.urlRequests.length < 5 && result.totalEvents > 50) {
    issues.push({
      type: 'insufficient_data',
      severity: 'info',
      message: 'URL 请求数量过少',
      detail: `仅 ${result.urlRequests.length} 个 URL_REQUEST，可能未完整记录网络请求`,
    });
    recommendations.push('确保采集时勾选了 "Include raw bytes" 且复现了完整操作');
  }

  return {
    source: 'netlog',
    dataIncomplete,
    coverage: assessment?.facts,
    isDiagnosable: (assessment?.facts.reliableRecords ?? result.totalEvents) >= 20 && result.urlRequests.length > 0,
    issues,
    missingFields: missingFields.length > 0 ? missingFields : undefined,
    recommendations: recommendations.length > 0 ? recommendations : undefined,
  };
}

// ========== 汇总函数 ==========

export function buildNetlogDiagnosisSummary(
  result: AnalysisResult,
  suggestions: Suggestion[],
  events?: ParsedEvent[]
): DiagnosisSummary {
  const debugTiming = isDiagnosisTimingDebugEnabled();
  const timingRows: TimingRow[] = [];
  const totalStart = performance.now();
  const cardsStart = performance.now();
  const cards = netlogToCards(result, suggestions, events);
  if (result.qualityReport?.assessment?.availability === 'partial') {
    for (const card of cards) {
      if (card.confidence === 'high') card.confidence = 'medium';
      card.confidenceFactors = [...(card.confidenceFactors || []), {
        label: '事件完整性受限', impact: 'negative', detail: '存在隔离事件，缺失证据限制完整性与终态判断。',
      }];
      card.limitations = [...(card.limitations || []), '坏事件已隔离；相关终态、缺少事件与恢复情况需重新采集验证。'];
    }
  }
  recordTiming(debugTiming, timingRows, 'netlogToCards', cardsStart, undefined, { cards: cards.length });

  const qualityStart = performance.now();
  const quality = checkNetlogQuality(result);
  recordTiming(debugTiming, timingRows, 'checkNetlogQuality', qualityStart, undefined, { qualityIssues: quality.issues.length });

  const severityStart = performance.now();
  const overallSeverity = (
    cards.some(c => c.severity === 'critical') ? 'critical' :
    cards.some(c => c.severity === 'warning') ? 'warning' : 'info'
  ) as DiagnosisSummary['overallSeverity'];
  recordTiming(debugTiming, timingRows, 'overallSeverity scan', severityStart, undefined, { cards: cards.length, overallSeverity });
  recordTiming(debugTiming, timingRows, 'buildNetlogDiagnosisSummary total', totalStart, undefined, { cards: cards.length });
  emitTimingJson(debugTiming, 'buildNetlogDiagnosisSummary internals', timingRows, {
    suggestions: suggestions.length,
    cards: cards.length,
    events: events?.length ?? 0,
    urlRequests: result.urlRequests.length,
    totalEvents: result.totalEvents,
    errors: result.errors.length,
    warnings: result.warnings.length,
    info: result.info.length,
  });

  return {
    cards,
    quality,
    overallSeverity,
  };
}
