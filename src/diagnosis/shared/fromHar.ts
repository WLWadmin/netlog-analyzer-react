/**
 * HAR 诊断结果 → DiagnosticCard 适配层
 * 将 harDiagnosis.ts 的输出转换为统一 DiagnosticCard 结构
 */

import { formatBytes, formatHarTime, getHarResponseStatus } from '../../harParser';
import { getFileIdentity } from '../../contexts/fileIdentity';
import { getHarSpanCoveredRequestCount, getHarKnownDurationMs } from './harTimingCompleteness';
import { HAR_RECOVERY_LIMITATION } from '../../utils/harRepair';
import type { HarAnalysisResult, HarRequestEntry } from '../../harParser';
import { buildHarRequestTimeRange } from './harWaterfall';
import type { HarDiagnosisResult, AttributionItem, NetworkPhaseStatus } from '../../harDiagnosis';
import type {
  DiagnosticCard,
  DiagnosticCategory,
  DiagnosticEvidence,
  DiagnosticAction,
  DiagnosticScope,
  CollectionQuality,
  DiagnosisSummary,
} from './types';
import {
  HAR_DIAG_THRESHOLDS,
  HAR_EVIDENCE_THRESHOLDS,
  HAR_SEVERITY_THRESHOLDS,
} from './harThresholds';
import { buildHarNavigationTarget } from './navigation';
import { buildHarIssueClusters, getHarRoleLabel, type HarIssueCategory, type HarIssueCluster } from './harIssueClusters';
import { getHarTimingPhase, normalizeHarTiming, type HarDisplayTimingPhaseKey } from './harTimingNormalization';

// ========== 工具函数 ==========

function generateId(prefix: string, index: number): string {
  return `${prefix}-${index}`;
}

function mapAttributionTypeToCategory(type: AttributionItem['type']): DiagnosticCategory {
  const map: Record<AttributionItem['type'], DiagnosticCategory> = {
    client: 'browser-queue',
    network: 'connect',
    server: 'server',
    cdn: 'cache',
    dns: 'dns',
  };
  return map[type] || 'unknown';
}

function mapSeverity(severity: 'healthy' | 'warning' | 'critical'): DiagnosticCard['severity'] {
  if (severity === 'critical') return 'critical';
  if (severity === 'warning') return 'warning';
  return 'info';
}

function isHarRedirectEntry(entry: HarRequestEntry): boolean {
  if (entry.redirect) return true;
  return entry.status === 300
    || entry.status === 301
    || entry.status === 302
    || entry.status === 303
    || entry.status === 305
    || entry.status === 307
    || entry.status === 308;
}

function timingPhaseMs(entry: HarRequestEntry, key: HarDisplayTimingPhaseKey): number {
  return getHarTimingPhase(normalizeHarTiming(entry), key)?.durationMs || 0;
}

function blockedTimingMs(entry: HarRequestEntry): number {
  return timingPhaseMs(entry, 'queueing')
    + timingPhaseMs(entry, 'stalled')
    + timingPhaseMs(entry, 'proxy');
}

function browserQueueTimingMs(entry: HarRequestEntry): number {
  return timingPhaseMs(entry, 'queueing') + timingPhaseMs(entry, 'stalled');
}

function sanitizeHarEvidenceUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname || '/'}`;
  } catch {
    return rawUrl.split(/[?#]/, 1)[0];
  }
}

function sanitizeHarEvidenceText(value: string): string {
  return value.replace(/https?:\/\/[^\s，。；]+/g, match => sanitizeHarEvidenceUrl(match));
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

function mapClusterCategory(category: HarIssueCategory): DiagnosticCategory {
  switch (category) {
    case 'dns': return 'dns';
    case 'connection': return 'connect';
    case 'tls': return 'tls';
    case 'proxy': return 'proxy';
    case 'browser-block': return 'security';
    case 'cors': return 'cors';
    case 'auth': return 'security';
    case 'server-error': return 'server';
    case 'http-error': return 'client';
    case 'queueing':
    case 'stalled': return 'browser-queue';
    case 'ttfb': return 'server';
    case 'download': return 'performance';
    case 'unknown-failure': return 'unknown';
  }
}

function clusterToActions(cluster: HarIssueCluster): DiagnosticAction[] {
  return cluster.roleHints.slice(0, 3).map(role => ({
    role,
    purpose: 'triage-direction',
    title: `建议${getHarRoleLabel(role)}先看`,
    detail: cluster.requiresNetLog && role === 'it'
      ? 'HAR 已记录请求现象，但需要补充同次 NetLog 确认底层网络栈原因。'
      : `${cluster.title}。这是优先排查方向，不代表确定责任归属。`,
  }));
}

function clusterToDiagnosticCard(cluster: HarIssueCluster, index: number): DiagnosticCard {
  const category = mapClusterCategory(cluster.category);
  return {
    id: `har-cluster-${index}-${cluster.id}`,
    source: 'har',
    category,
    severity: cluster.severity,
    confidence: cluster.evidenceLevel === 'explicit-observation' ? 'high' : cluster.evidenceLevel === 'timing-signal' ? 'medium' : 'low',
    timeRange: cluster.timeWindow
      ? { startMs: cluster.timeWindow.startMs, endMs: cluster.timeWindow.endMs, clock: 'epoch' }
      : undefined,
    title: cluster.title,
    conclusion: cluster.userFacingSummary,
    scope: buildScope(
      cluster.affectedRequestCount,
      cluster.affectedDomainCount,
      cluster.affectedDomainCount > 1 ? 'multi-domain' : cluster.affectedRequestCount === 1 ? 'single-request' : 'single-domain'
    ),
    evidence: cluster.evidence.map(item => ({
      label: item.label,
      value: item.value.replace(/https?:\/\/\S+/g, '<URL>'),
      source: item.source,
      requestIds: item.requestIds,
    })),
    actions: clusterToActions(cluster),
    limitations: [
      cluster.requiresNetLog
        ? 'HAR 只能说明请求现象，底层 DNS/TLS/代理/系统网络栈原因需补充 NetLog。'
        : 'HAR 记录的是请求现象，不代表确定责任归属。',
    ],
    relatedRequestIds: cluster.affectedRequestIds,
    navigationTarget: buildHarNavigationTarget(category, { requestIds: cluster.affectedRequestIds }),
  };
}

// ========== 证据构建 ==========

function buildPhaseEvidence(phase: NetworkPhaseStatus): DiagnosticEvidence[] {
  const evidence: DiagnosticEvidence[] = [
    {
      label: '平均耗时',
      value: `${phase.avgMs} ms · 覆盖 ${phase.validCount}/${phase.totalCount}`,
      source: 'har',
    },
    {
      label: 'P95 耗时',
      value: `${phase.p95Ms} ms · 覆盖 ${phase.validCount}/${phase.totalCount}`,
      source: 'har',
    },
    {
      label: '最大耗时',
      value: `${phase.maxMs} ms · 覆盖 ${phase.validCount}/${phase.totalCount}`,
      source: 'har',
    },
  ];
  if (phase.slowCount > 0) {
    evidence.push({
      label: '慢请求数量',
      value: `${phase.slowCount} 个`,
      source: 'derived',
    });
  }
  if (phase.slowDomains.length > 0) {
    evidence.push({
      label: '涉及域名',
      value: phase.slowDomains.join('、'),
      source: 'derived',
    });
  }
  return evidence;
}

function buildAttributionEvidence(attr: AttributionItem, entries: HarRequestEntry[]): DiagnosticEvidence[] {
  const evidence: DiagnosticEvidence[] = [];

  // 从 evidence 数组构建
  if (attr.evidence && attr.evidence.length > 0) {
    attr.evidence.forEach((e, i) => {
      evidence.push({
        label: i === 0 ? '关键证据' : `证据 ${i + 1}`,
        value: sanitizeHarEvidenceText(e),
        source: 'har',
      });
    });
  }

  // 查找相关请求 ID（使用集中阈值配置）
  const { attributionServerWait, attributionDns, attributionNetworkDns, attributionNetworkConnect, attributionClientBlocked } = HAR_EVIDENCE_THRESHOLDS;
  const relatedIds = entries
    .filter(e => {
      if (attr.type === 'server') return timingPhaseMs(e, 'wait') > attributionServerWait;
      if (attr.type === 'dns') return timingPhaseMs(e, 'dns') > attributionDns;
      if (attr.type === 'network') return timingPhaseMs(e, 'dns') > attributionNetworkDns || timingPhaseMs(e, 'tcp') > attributionNetworkConnect;
      if (attr.type === 'client') return blockedTimingMs(e) > attributionClientBlocked;
      return false;
    })
    .map(e => e.id);

  if (relatedIds.length > 0) {
    evidence.push({
      label: '相关请求',
      value: `${relatedIds.length} 个请求`,
      source: 'har',
      requestIds: relatedIds,
    });
  }

  return evidence;
}

// ========== Action 构建 ==========

function buildAttributionActions(attr: AttributionItem): DiagnosticAction[] {
  const actions: DiagnosticAction[] = [];

  switch (attr.type) {
    case 'server':
      actions.push(
        {
          role: 'user',
          title: '记录异常信息',
          detail: '记录异常 URL、时间、以及响应头中的 x-tt-logid（如有）',
        },
        {
          role: 'backend',
          title: '核验服务端日志',
          detail: '根据脱敏关联标识和请求时间查询服务端日志，核验网关、应用和下游阶段；HAR 本身不确认内部瓶颈',
        },
        {
          role: 'user',
          title: '切换网络验证',
          detail: '切换手机热点或其他网络，验证是否仍然慢',
        }
      );
      break;
    case 'dns':
      actions.push(
        {
          role: 'user',
          title: '对照 DNS 解析结果',
          detail: 'HAR 只能显示 DNS timing；请记录当前解析结果，再与组织批准的对照解析器比较，不要直接修改系统 DNS。',
          command: 'nslookup example.com <DNS服务器IP>',
          platform: 'all',
          expectedResult: '记录返回状态与地址；差异仍需结合 NetLog、Split DNS 和 CDN 调度解释。',
        },
        {
          role: 'user',
          title: '清除 DNS 缓存',
          detail: '清除系统和浏览器 DNS 缓存后重试',
          command: 'macOS: dscacheutil -flushcache; Windows: ipconfig /flushdns',
          platform: 'all',
        },
        {
          role: 'it',
          title: '补充 DNS 与网络栈证据',
          detail: '使用同次 NetLog 核验解析结果、PAC/代理选择和网络栈错误；HAR Timing 不能确认责任方',
        }
      );
      break;
    case 'network':
      actions.push(
        {
          role: 'user',
          title: '检查网络连通性',
          detail: '使用 curl/connect 工具验证实际目标端点；ping 仅作 ICMP 辅助证据。',
          command: 'curl -v --connect-timeout 5 https://example.com',
          platform: 'all',
          expectedResult: '记录连接、TLS 和 HTTP 结果；失败类型应与 HAR/NetLog 对齐。',
        },
        {
          role: 'user',
          title: '切换网络对比',
          detail: '切换手机热点验证是否为当前网络环境问题',
        },
        {
          role: 'it',
          title: '核验网络链路',
          detail: '结合同次 NetLog 和受控端点测试核验连接、TLS、代理等阶段，不从 HAR Timing 直接归因',
        }
      );
      break;
    case 'client':
      actions.push(
        {
          role: 'user',
          title: '减少并发请求',
          detail: '检查页面是否同时发起过多请求，优化请求调度',
        },
        {
          role: 'frontend',
          title: '优化资源加载策略',
          detail: '使用资源预加载、懒加载、合并请求等策略减少浏览器排队',
        }
      );
      break;
    case 'cdn':
      actions.push(
        {
          role: 'backend',
          title: '核对远端地址与服务记录',
          detail: '按域名、请求时间和远端地址与服务端或调度记录交叉核验；HAR 不能确认地址属于 CDN 或源站',
        },
        {
          role: 'it',
          title: '补充地址归属证据',
          detail: '使用批准的资产或调度记录确认地址归属后再检查对应配置，不能仅凭多个地址推断节点异常',
        }
      );
      break;
  }

  return actions;
}

function addHarConfidenceFactors(card: DiagnosticCard, harResult: HarAnalysisResult): DiagnosticCard {
  const positives = [] as NonNullable<DiagnosticCard['confidenceFactors']>;
  const negatives = [] as NonNullable<DiagnosticCard['confidenceFactors']>;

  if (card.evidence.length >= 2) {
    positives.push({ label: '证据链完整', impact: 'positive', detail: `包含 ${card.evidence.length} 条 HAR/推导证据` });
  }
  if (card.relatedRequestIds && card.relatedRequestIds.length > 0) {
    positives.push({ label: '请求级定位', impact: 'positive', detail: `已关联 ${card.relatedRequestIds.length} 个 HAR 请求` });
  }
  if (card.category === 'server' && harResult.entries.some(e => e.serverTiming.length > 0)) {
    positives.push({ label: 'Server-Timing', impact: 'positive', detail: 'HAR 中存在 Server-Timing，可辅助定位服务端阶段' });
  }
  if (card.category === 'tls' && harResult.entries.some(e => timingPhaseMs(e, 'ssl') > 0)) {
    positives.push({ label: 'TLS timing', impact: 'positive', detail: 'HAR 记录了 SSL/TLS timing，可量化握手耗时' });
  }
  if (card.category === 'dns' && harResult.entries.some(e => timingPhaseMs(e, 'dns') > 0)) {
    positives.push({ label: 'DNS timing', impact: 'positive', detail: 'HAR 记录了 DNS timing，可量化解析耗时' });
  }

  const entriesWithMissingTimings = harResult.entries.filter(e => {
    const timing = normalizeHarTiming(e);
    return ['dns', 'tcp', 'ssl', 'wait'].every(key => !getHarTimingPhase(timing, key as HarDisplayTimingPhaseKey)?.available);
  });
  if (entriesWithMissingTimings.length > harResult.entries.length * 0.3) {
    negatives.push({ label: 'timing 缺失', impact: 'negative', detail: `${entriesWithMissingTimings.length} 个请求缺少关键 timing，阶段判断可能不完整` });
  }
  if (card.category === 'connect' || card.category === 'tls' || card.category === 'dns') {
    negatives.push({ label: 'HAR 层级限制', impact: 'negative', detail: 'HAR 只能看到 HTTP 层表现，底层 NetError 需补充 NetLog 验证' });
  }
  if (harResult.repairInfo?.repaired) {
    negatives.push({ label: 'HAR 已局部恢复', impact: 'negative', detail: HAR_RECOVERY_LIMITATION });
  }

  const score = positives.length * 2 - negatives.length;
  return {
    ...card,
    confidence: harResult.repairInfo?.repaired ? 'low' : score >= 4 ? 'high' : score >= 1 ? card.confidence : 'low',
    limitations: harResult.repairInfo?.repaired
      ? [...(card.limitations || []), HAR_RECOVERY_LIMITATION] : card.limitations,
    confidenceFactors: [...(card.confidenceFactors || []), ...positives, ...negatives].slice(0, 6),
  };
}

function buildThirdPartyConcentrationCard(entries: HarRequestEntry[]): DiagnosticCard | null {
  const thirdPartyEntries = entries.filter(entry => {
    const host = entry.domain || '';
    const looksThirdParty = /(^|[.-])(analytics|adservice|doubleclick|googletag|facebook|sentry|cdn|tracker|beacon|collect|monitor|sdk)([.-]|$)/i.test(host);
    return looksThirdParty;
  });
  if (entries.length < 20 || thirdPartyEntries.length < Math.max(8, entries.length * 0.35)) return null;

  const problemEntries = thirdPartyEntries.filter(entry => (
    entry.isFailed
    || (entry.isSlow && !(
      entry.primaryTimingPhase === 'blocked'
      && browserQueueTimingMs(entry) > HAR_DIAG_THRESHOLDS.blockedSlow
    ))
  ));
  if (problemEntries.length < 3) return null;

  const knownSizeEntries = thirdPartyEntries.filter(entry => Number.isFinite(entry.size) && entry.size >= 0);
  const totalSize = knownSizeEntries.reduce((sum, entry) => sum + entry.size, 0);
  const slowCount = problemEntries.filter(entry => entry.isSlow).length;
  const failedCount = problemEntries.filter(entry => entry.isFailed).length;
  const domains = Array.from(new Set(problemEntries.map(entry => entry.domain).filter(Boolean)));
  const relatedRequestIds = problemEntries.map(entry => entry.id);

  return {
    id: generateId('har-third-party', 0),
    source: 'har',
    category: 'performance',
    severity: 'warning',
    confidence: 'medium',
    confidenceFactors: [
      { label: '第三方请求占比', impact: 'neutral', detail: `${thirdPartyEntries.length}/${entries.length} 个请求命中第三方服务域名特征` },
      { label: '异常第三方请求', impact: 'positive', detail: `${problemEntries.length} 个，其中失败 ${failedCount} 个、慢请求 ${slowCount} 个` },
    ],
    title: `第三方依赖异常请求集中 (${problemEntries.length} 个请求)`,
    conclusion: `${thirdPartyEntries.length} 个请求命中第三方服务域名特征，其中 ${problemEntries.length} 个失败或在非排队阶段变慢；这只能说明外部依赖值得核查，不能仅凭请求数量认定其为当前网络根因。`,
    scope: buildScope(problemEntries.length, domains.length, domains.length > 1 ? 'multi-domain' : 'global'),
    evidence: [
      { label: '异常请求', value: `${problemEntries.length}/${thirdPartyEntries.length}`, source: 'derived', requestIds: relatedRequestIds },
      { label: '总传输体积', value: `${knownSizeEntries.length ? `${(totalSize / 1024 / 1024).toFixed(1)} MB` : '无可用数据'} · 已知大小合计 · 覆盖 ${knownSizeEntries.length}/${thirdPartyEntries.length}`, source: 'har' },
      { label: '涉及域名', value: `${domains.slice(0, 8).join('、') || '未知'} · 显示前 ${Math.min(8, domains.length)} / 共 ${domains.length}`, source: 'derived' },
    ],
    actions: [
      { role: 'frontend', title: '拆分非关键第三方依赖', detail: '将非首屏必要的 SDK、埋点、广告、监控资源延后加载或异步加载' },
      { role: 'backend', title: '核查 CDN 命中与资源压缩', detail: '确认静态资源 CDN 命中率、压缩策略、缓存头与跨区域节点状态' },
    ],
    relatedRequestIds,
    navigationTarget: buildHarNavigationTarget('performance', { requestIds: relatedRequestIds }),
  };
}

function buildLargePayloadCard(entries: HarRequestEntry[]): DiagnosticCard | null {
  const largeEntries = entries.filter(entry => entry.size > 1024 * 1024 || entry.contentSize > 2 * 1024 * 1024);
  if (largeEntries.length === 0) return null;

  const relatedRequestIds = largeEntries.map(entry => entry.id);
  const totalBytes = largeEntries.reduce((sum, entry) => sum + Math.max(entry.size, entry.contentSize), 0);
  return {
    id: generateId('har-large-payload', 0),
    source: 'har',
    category: 'performance',
    severity: largeEntries.length >= 5 || totalBytes > 10 * 1024 * 1024 ? 'warning' : 'info',
    confidence: 'high',
    confidenceFactors: [
      { label: '传输体积直接证据', impact: 'positive', detail: `${largeEntries.length} 个请求超过大资源阈值` },
    ],
    title: `大体积响应资源 (${largeEntries.length} 个)`,
    conclusion: `${largeEntries.length} 个请求响应体或传输体积较大，总体积 ${(totalBytes / 1024 / 1024).toFixed(1)}MB，可能拉长下载阶段并放大弱网影响`,
    scope: buildScope(largeEntries.length, Array.from(new Set(largeEntries.map(e => e.domain).filter(Boolean))).length, 'global'),
    evidence: largeEntries.slice(0, 6).map((entry, i) => ({
      label: `大资源 ${i + 1}`,
      value: `${entry.name} · transfer ${entry.size >= 0 ? `${(entry.size / 1024 / 1024).toFixed(2)}MB` : '未记录'} · content ${entry.contentSize >= 0 ? `${(entry.contentSize / 1024 / 1024).toFixed(2)}MB` : '未记录'}`,
      source: 'har' as const,
      requestIds: [entry.id],
    })),
    actions: [
      { role: 'frontend', title: '拆分与懒加载大资源', detail: '对 JS/CSS/图片/媒体资源做代码分割、懒加载、图片格式优化和按需加载' },
      { role: 'backend', title: '开启压缩与缓存', detail: '对文本类资源开启 gzip/br，并确保静态资源具备长期缓存策略' },
    ],
    relatedRequestIds,
    navigationTarget: buildHarNavigationTarget('performance', { requestIds: relatedRequestIds }),
  };
}

function isAbortedRequest(entry: HarRequestEntry): boolean {
  return entry.netErrorCode === -3
    || [entry.netErrorText, entry.failureText].some(value => /ERR_ABORTED/i.test(value || ''));
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function peakStartsInWindow(entries: HarRequestEntry[], windowMs = 1000): number {
  const starts = entries
    .map(entry => entry.startMs)
    .filter(startMs => Number.isFinite(startMs) && startMs > 0)
    .sort((a, b) => a - b);
  let left = 0;
  let peak = 0;
  for (let right = 0; right < starts.length; right++) {
    while (starts[right] - starts[left] >= windowMs) left++;
    peak = Math.max(peak, right - left + 1);
  }
  return peak;
}

function maxConcurrentRequests(entries: HarRequestEntry[]): { value?: number; validCount: number; totalCount: number } {
  let validCount = 0;
  const events = entries.flatMap(entry => {
    const duration = getHarKnownDurationMs(entry);
    if (!Number.isFinite(entry.startMs) || entry.startMs <= 0 || duration === undefined) return [];
    validCount++;
    // A measured zero has an empty half-open interval, but remains a valid sample.
    if (duration === 0) return [];
    return [
      { at: entry.startMs, delta: 1 },
      { at: entry.startMs + duration, delta: -1 },
    ];
  }).sort((a, b) => a.at - b.at || a.delta - b.delta);
  let current = 0;
  let peak = 0;
  events.forEach(event => {
    current += event.delta;
    peak = Math.max(peak, current);
  });
  return { value: validCount ? peak : undefined, validCount, totalCount: entries.length };
}

function buildBrowserQueuePressureCard(entries: HarRequestEntry[]): DiagnosticCard | null {
  const byDomain = new Map<string, HarRequestEntry[]>();
  entries.forEach(entry => {
    if (!entry.domain) return;
    const list = byDomain.get(entry.domain) || [];
    list.push(entry);
    byDomain.set(entry.domain, list);
  });

  const candidates = Array.from(byDomain.entries()).map(([domain, domainEntries]) => {
    const blockedEntries = domainEntries.filter(entry => browserQueueTimingMs(entry) > HAR_DIAG_THRESHOLDS.blockedSlow);
    const abortedNearThirtySeconds = domainEntries.filter(entry => (
      getHarResponseStatus(entry) === 0
      && isAbortedRequest(entry)
      && entry.time >= 29000
      && entry.time <= 31000
    ));
    return {
      domain,
      entries: domainEntries,
      blockedEntries,
      abortedNearThirtySeconds,
      peakStarts: peakStartsInWindow(domainEntries),
      maxConcurrent: maxConcurrentRequests(domainEntries),
    };
  }).filter(candidate => (
    candidate.blockedEntries.length >= 10
    && (candidate.peakStarts >= 20 || (candidate.maxConcurrent.value ?? 0) >= 20)
  )).sort((a, b) => (
    b.abortedNearThirtySeconds.length - a.abortedNearThirtySeconds.length
    || b.blockedEntries.length - a.blockedEntries.length
    || b.peakStarts - a.peakStarts
  ));

  const primary = candidates[0];
  if (!primary) return null;

  const successfulGets = primary.entries.filter(entry => {
    const status = getHarResponseStatus(entry);
    return entry.method === 'GET' && status !== undefined && status >= 200 && status < 300;
  });
  const optionsCount = primary.entries.filter(entry => entry.method === 'OPTIONS').length;
  const getCount = primary.entries.filter(entry => entry.method === 'GET').length;
  const http11Count = primary.entries.filter(entry => entry.protocol.toLowerCase() === 'http/1.1').length;
  const knownSizeGets = successfulGets.filter(entry => Number.isFinite(entry.size) && entry.size >= 0);
  const successfulBytes = knownSizeGets.reduce((sum, entry) => sum + entry.size, 0);
  const successfulPhaseP95 = (key: 'wait' | 'receive'): string => {
    const values = successfulGets
      .map(entry => getHarTimingPhase(normalizeHarTiming(entry), key)?.durationMs)
      .filter((value): value is number => value !== undefined && Number.isFinite(value) && value >= 0);
    const p95 = percentile(values, 0.95);
    return `${values.length ? p95 === 0 ? '0ms' : formatHarTime(p95) : '无可用数据'} · 覆盖 ${values.length}/${successfulGets.length}`;
  };
  const affectedRequestIds = Array.from(new Set([
    ...primary.blockedEntries.map(entry => entry.id),
    ...primary.abortedNearThirtySeconds.map(entry => entry.id),
  ]));
  const timeRange = buildHarRequestTimeRange(primary.entries);
  const cancelConclusion = primary.abortedNearThirtySeconds.length > 0
    ? `，其中 ${primary.abortedNearThirtySeconds.length} 个请求在约 30 秒后被取消且未取得 HTTP 响应`
    : '';
  const concurrentText = `${primary.maxConcurrent.value === undefined ? '无可用数据' : `${primary.maxConcurrent.value} 个请求同时进行`} · 覆盖 ${primary.maxConcurrent.validCount}/${primary.maxConcurrent.totalCount}${primary.maxConcurrent.validCount < primary.maxConcurrent.totalCount ? '，仅基于已知请求子集' : ''}`;

  const evidence: DiagnosticEvidence[] = [
    { label: '同域请求突发', value: `${primary.domain} 在 1 秒内最多发起 ${primary.peakStarts} 个请求`, source: 'derived' },
    { label: '最大并发', value: concurrentText, source: 'derived' },
    { label: '浏览器排队', value: `${primary.blockedEntries.length} 个请求 blocked 超过 ${HAR_DIAG_THRESHOLDS.blockedSlow}ms`, source: 'har', requestIds: primary.blockedEntries.slice(0, 20).map(entry => entry.id) },
  ];
  if (primary.abortedNearThirtySeconds.length > 0) {
    evidence.push({
      label: '集中取消',
      value: `${primary.abortedNearThirtySeconds.length} 个 status=0 / ERR_ABORTED 请求耗时集中在约 30 秒`,
      source: 'har',
      requestIds: primary.abortedNearThirtySeconds.slice(0, 20).map(entry => entry.id),
    });
  }
  if (optionsCount > 0) {
    evidence.push({ label: '预检请求', value: `${optionsCount} 个 OPTIONS，对应 ${getCount} 个 GET`, source: 'har' });
  }
  if (http11Count > 0) {
    evidence.push({ label: '协议表现', value: `${http11Count} 个已记录响应使用 HTTP/1.1，并发压力可能被放大`, source: 'har' });
  }
  if (successfulGets.length > 0) {
    evidence.push({
      label: '成功 GET 响应',
      value: `Waiting P95 ${successfulPhaseP95('wait')}；下载 P95 ${successfulPhaseP95('receive')}；已知大小合计 ${knownSizeGets.length ? formatBytes(successfulBytes) : '无可用数据'} · 覆盖 ${knownSizeGets.length}/${successfulGets.length}`,
      source: 'har',
      requestIds: successfulGets.slice(0, 20).map(entry => entry.id),
    });
  }

  return {
    id: `har-browser-queue-pressure-${primary.domain}`,
    source: 'har',
    category: 'browser-queue',
    severity: primary.abortedNearThirtySeconds.length >= 10 ? 'critical' : 'warning',
    confidence: 'high',
    title: '同域请求突发导致浏览器排队',
    conclusion: `${primary.domain} 在 1 秒内最多发起 ${primary.peakStarts} 个请求，最大并发 ${concurrentText}；${primary.blockedEntries.length} 个请求长时间处于 blocked${cancelConclusion}。请求突发和浏览器连接调度是首要排查方向。`,
    scope: buildScope(affectedRequestIds.length, 1, 'single-domain'),
    evidence,
    actions: [
      {
        role: 'user',
        title: '停止批量加载后重试',
        detail: '先停止批量预览或下载，减少一次打开的内容数量，再重新执行刚才的操作。',
        expectedResult: '减少加载数量后恢复，说明同一时间请求过多是关键影响因素。',
      },
      {
        role: 'frontend',
        title: '限制同域请求并发',
        detail: '为预览和下载增加并发上限、懒加载与去重，并检查约 30 秒的 AbortController、统一超时和页面卸载取消逻辑。',
      },
      {
        role: 'backend',
        title: '优化预览资源与预检',
        detail: '提供更小的预览资源，并检查 CORS 预检缓存，减少 OPTIONS 和大响应对并发的放大。',
      },
    ],
    limitations: ['HAR 能确认请求突发、排队和取消现象；连接池、代理或协议降级的底层原因仍需同次 NetLog 验证。'],
    relatedRequestIds: affectedRequestIds,
    timeRange: timeRange
      ? { ...timeRange, clock: 'epoch' }
      : undefined,
    navigationTarget: buildHarNavigationTarget('browser-queue', { requestIds: affectedRequestIds }),
  };
}

// ========== 主转换函数 ==========

export function harDiagnosisToCards(
  harResult: HarAnalysisResult,
  diagnosis: HarDiagnosisResult
): DiagnosticCard[] {
  const cards: DiagnosticCard[] = [];
  const entries = harResult.entries;
  const issueClusters = buildHarIssueClusters(entries);
  const clusterCategories = new Set(issueClusters.map(cluster => cluster.category));
  const clusterCards = issueClusters
    .map(clusterToDiagnosticCard);
  cards.push(...clusterCards);

  const browserQueuePressureCard = buildBrowserQueuePressureCard(entries);
  if (browserQueuePressureCard) cards.push(browserQueuePressureCard);

  // 1. 整体健康状态卡片
  if (diagnosis.overallStatus !== 'healthy' && clusterCards.length === 0) {
    cards.push({
      id: generateId('har-overview', 0),
      source: 'har',
      category: 'quality',
      severity: mapSeverity(diagnosis.overallStatus),
      confidence: !Number.isFinite(diagnosis.healthScore) ? 'low' : diagnosis.overallStatus === 'critical' ? 'high' : 'medium',
      title: diagnosis.healthScoreUnavailableReason === 'phase-missing' ? '网络阶段无可用数据'
        : diagnosis.healthScoreUnavailableReason === 'outcome-missing' ? '请求结果无可用数据'
        : diagnosis.healthScoreUnavailableReason === 'coverage-insufficient' ? '诊断数据覆盖不足'
        : diagnosis.overallStatus === 'critical' ? '检测到严重网络问题' : '检测到网络异常',
      conclusion: diagnosis.summary,
      scope: buildScope(diagnosis.totalRequests, diagnosis.domainCount, 'global'),
      evidence: diagnosis.findings.map(f => ({
        label: '发现',
        value: f,
        source: 'derived',
      })),
      actions: [
        {
          role: 'user',
          title: '查看详细诊断',
          detail: '浏览下方的诊断卡片，按优先级逐一排查',
        },
      ],
      limitations: [
        'HAR 文件不包含浏览器网络栈底层事件，部分问题需要补充 NetLog 验证',
        '健康评分仅作为辅助参考，具体以诊断卡片为准',
      ],
    });
  }

  // 2. 网络阶段问题卡片（无 cluster 时保留旧兼容入口）
  if (clusterCards.length === 0) diagnosis.networkStatus.forEach((phase, idx) => {
    if (phase.status === 'healthy' || phase.status === 'unknown') return;

    const categoryMap: Record<string, DiagnosticCategory> = {
      'DNS': 'dns',
      'TCP': 'connect',
      'TLS': 'tls',
      'Waiting': 'server',
      '下载': 'performance',
    };

    cards.push({
      id: generateId('har-phase', idx),
      source: 'har',
      category: categoryMap[phase.label] || 'performance',
      severity: mapSeverity(phase.status),
      confidence: phase.status === 'critical' ? 'high' : 'medium',
      title: `${phase.label}阶段${phase.status === 'critical' ? '严重' : ''}偏高`,
      conclusion: `${phase.label}阶段平均 ${phase.avgMs}ms，P95 ${phase.p95Ms}ms，${phase.slowCount} 个请求超过阈值 · 覆盖 ${phase.validCount}/${phase.totalCount}`,
      scope: buildScope(phase.slowCount, phase.slowDomains.length, phase.slowDomains.length > 1 ? 'multi-domain' : 'global'),
      evidence: buildPhaseEvidence(phase),
      actions: [
        {
          role: 'user',
          title: `排查${phase.label}问题`,
          detail: phase.detail,
        },
      ],
      relatedRequestIds: entries
        .filter(e => {
          const { dnsSlow, connectSlow, sslSlow, ttfbSlow, receiveSlow } = HAR_DIAG_THRESHOLDS;
          if (phase.label === 'DNS') return timingPhaseMs(e, 'dns') > dnsSlow;
          if (phase.label === 'TCP') return timingPhaseMs(e, 'tcp') > connectSlow;
          if (phase.label === 'TLS') return timingPhaseMs(e, 'ssl') > sslSlow;
          if (phase.label === 'Waiting') return timingPhaseMs(e, 'wait') > ttfbSlow;
          if (phase.label === '下载') return timingPhaseMs(e, 'receive') > receiveSlow;
          return false;
        })
        .map(e => e.id),
    });
  });

  // 3. HTTP 状态异常卡片
  if (diagnosis.httpStatus.countFailed > 0 && clusterCards.length === 0) {
    const evidence: DiagnosticEvidence[] = [
      { label: '失败请求数', value: `${diagnosis.httpStatus.countFailed} 个`, source: 'har' },
      { label: '5xx 错误', value: `${diagnosis.httpStatus.count5xx} 个`, source: 'har' },
      { label: '4xx 错误', value: `${diagnosis.httpStatus.count4xx} 个`, source: 'har' },
      { label: '状态为 0', value: `${diagnosis.httpStatus.count0} 个`, source: 'har' },
    ];

    const actions: DiagnosticAction[] = [];

    if (diagnosis.httpStatus.count5xx > 0) {
      actions.push({
        role: 'backend',
        title: '排查服务端错误',
        detail: `${diagnosis.httpStatus.count5xx} 个 5xx 错误，建议检查服务端日志和接口稳定性`,
      });
    }
    if (diagnosis.httpStatus.count4xx > 0) {
      actions.push({
        role: 'frontend',
        title: '检查请求参数',
        detail: `${diagnosis.httpStatus.count4xx} 个 4xx 错误，检查请求路径、参数、鉴权信息`,
      });
    }
    if (diagnosis.httpStatus.count0 > 0) {
      actions.push(
        {
          role: 'user',
          title: '补充 NetLog 验证',
          detail: `${diagnosis.httpStatus.count0} 个请求状态为 0，HAR 无法直接获取 NetError，建议补充 NetLog 文件定位根因`,
        },
        {
          role: 'user',
          title: '检查 CORS / 安全策略',
          detail: 'status = 0 可能是 CORS 预检失败、浏览器取消、Mixed Content 或安全策略拦截',
        }
      );
    }

    cards.push({
      id: generateId('har-http', 0),
      source: 'har',
      category: diagnosis.httpStatus.count5xx > 0 ? 'server' : 'security',
      severity: diagnosis.httpStatus.count5xx > 0 ? 'critical' : 'warning',
      confidence: 'high',
      title: `HTTP 异常请求 (${diagnosis.httpStatus.countFailed} 个)`,
      conclusion: diagnosis.httpStatus.count5xx > 0
        ? `检测到 ${diagnosis.httpStatus.count5xx} 个服务端错误 (5xx)，建议优先排查后端`
        : `检测到 ${diagnosis.httpStatus.countFailed} 个异常请求，需进一步分析`,
      scope: buildScope(diagnosis.httpStatus.countFailed, undefined, 'global'),
      evidence,
      actions,
      relatedRequestIds: entries.filter(e => e.isFailed).map(e => e.id),
      limitations: diagnosis.httpStatus.count0 > 0
        ? ['status = 0 的精确根因需要 NetLog 验证']
        : undefined,
    });
  }

  // ========== Phase 3 增强：鉴权/权限 与 5xx 错误摘要 ==========
  const authEntries = entries.filter(e => e.status === 401 || e.status === 403);
  const proxyAuthEntries = entries.filter(e => e.status === 407);
  if ((authEntries.length > 0 || proxyAuthEntries.length > 0)
    && !clusterCategories.has('auth')
    && !clusterCategories.has('proxy')) {
    const requestIds = [...authEntries, ...proxyAuthEntries].map(e => e.id);
    cards.push({
      id: generateId('har-auth', cards.length),
      source: 'har',
      category: 'security',
      severity: authEntries.length >= 3 ? 'warning' : 'info',
      confidence: 'high',
      title: `鉴权/权限问题 (${authEntries.length + proxyAuthEntries.length} 个)`,
      conclusion: proxyAuthEntries.length > 0
        ? `检测到 ${proxyAuthEntries.length} 个 407（Proxy Authentication Required）以及 ${authEntries.length} 个 401/403，请同时检查代理鉴权与业务鉴权`
        : `检测到 ${authEntries.length} 个 401/403，可能是登录态失效、token 缺失/过期或权限不足`,
      scope: buildScope(authEntries.length + proxyAuthEntries.length, undefined, 'global'),
      evidence: [
        { label: '401/403 数量', value: `${authEntries.length} 个`, source: 'har' },
        { label: '407 数量', value: `${proxyAuthEntries.length} 个`, source: 'har' },
        ...[...authEntries, ...proxyAuthEntries].slice(0, 5).map((e, i) => ({
          label: `样例 ${i + 1}`,
          value: `${e.status} ${e.method} ${sanitizeHarEvidenceUrl(e.url)}`,
          source: 'har' as const,
          requestIds: [e.id],
        })),
      ],
      actions: [
        { role: 'user', title: '确认登录态', detail: '检查是否登录、cookie/token 是否过期，必要时重新登录后复现' },
        { role: 'frontend', title: '检查鉴权头', detail: '确认 Authorization/业务鉴权头是否正确携带（尤其是跨域与重定向场景）' },
        { role: 'backend', title: '检查权限/签名校验', detail: '核对接口鉴权策略、token 校验、权限系统以及时间偏差（签名过期）' },
        ...(proxyAuthEntries.length > 0 ? [{ role: 'it' as const, title: '检查代理鉴权', detail: '确认企业代理是否需要认证，浏览器/系统代理配置是否正确' }] : []),
      ],
      relatedRequestIds: requestIds,
      navigationTarget: buildHarNavigationTarget('security', { requestIds, keyword: '401' }),
      limitations: ['仅根据 HTTP 状态码归类，需结合响应体/错误码以及服务端日志确认根因'],
    });
  }

  const serverErrorEntries = entries.filter(e => e.status >= 500 && e.status < 600);
  if (serverErrorEntries.length > 0 && !clusterCategories.has('server-error')) {
    const requestIds = serverErrorEntries.map(e => e.id);
    const logids = serverErrorEntries.map(e => e.xTtLogid).filter(Boolean).slice(0, 5);
    cards.push({
      id: generateId('har-5xx', cards.length),
      source: 'har',
      category: 'server',
      severity: 'critical',
      confidence: 'high',
      title: `服务端错误 (5xx) (${serverErrorEntries.length} 个)`,
      conclusion: `检测到 ${serverErrorEntries.length} 个 5xx 请求，服务端或网关可能异常/过载。建议结合请求标识（如 x-tt-logid）查询服务端日志定位。`,
      scope: buildScope(serverErrorEntries.length, undefined, 'global'),
      evidence: [
        { label: '5xx 请求数量', value: `${serverErrorEntries.length} 个`, source: 'har' },
        ...(logids.length > 0 ? [{ label: 'x-tt-logid', value: logids.join('、'), source: 'har' as const }] : []),
        ...serverErrorEntries.slice(0, 5).map((e, i) => ({
          label: `错误样例 ${i + 1}`,
          value: `${e.status} ${e.method} ${sanitizeHarEvidenceUrl(e.url)}`,
          source: 'har' as const,
          requestIds: [e.id],
        })),
      ],
      actions: [
        { role: 'backend', title: '查询服务端日志', detail: '使用 x-tt-logid/trace-id 在网关与应用日志中检索对应请求，查看异常栈与依赖耗时' },
        { role: 'backend', title: '检查限流/熔断', detail: '确认是否触发限流、熔断、超时与下游依赖异常' },
      ],
      relatedRequestIds: requestIds,
      navigationTarget: buildHarNavigationTarget('server', { requestIds, keyword: '5' }),
      limitations: ['HAR 只能看到 HTTP 层状态码，无法直接展示服务端内部根因；需要配合日志与链路追踪'],
    });
  }

  // 4. 问题归因卡片
  if (clusterCards.length === 0) diagnosis.attributions.forEach((attr, idx) => {
    cards.push({
      id: generateId('har-attr', idx),
      source: 'har',
      category: mapAttributionTypeToCategory(attr.type),
      severity: mapSeverity(attr.severity),
      confidence: attr.priority === 0 ? 'high' : 'medium',
      title: attr.title,
      conclusion: attr.description,
      scope: buildScope(
        entries.filter(e => {
          const { attributionServerWait, attributionDns, attributionNetworkDns, attributionNetworkConnect, attributionClientBlocked } = HAR_EVIDENCE_THRESHOLDS;
          if (attr.type === 'server') return timingPhaseMs(e, 'wait') > attributionServerWait;
          if (attr.type === 'dns') return timingPhaseMs(e, 'dns') > attributionDns;
          if (attr.type === 'network') return timingPhaseMs(e, 'dns') > attributionNetworkDns || timingPhaseMs(e, 'tcp') > attributionNetworkConnect;
          if (attr.type === 'client') return blockedTimingMs(e) > attributionClientBlocked;
          return false;
        }).length,
        undefined,
        'global'
      ),
      evidence: buildAttributionEvidence(attr, entries),
      actions: buildAttributionActions(attr),
      limitations: [
        'HAR 单文件结论默认最高中置信度；只有明确 HTTP 状态码、多个请求一致时才可高置信度',
        'HAR 只能证明 HTTP 层表现，无法直接看到服务端内部执行细节',
      ],
    });
  });

  // 5. 缓存问题卡片
  const { cacheRateLow, cacheRateMinRequests } = HAR_SEVERITY_THRESHOLDS;
  if (diagnosis.cacheStats.cacheRate < cacheRateLow && diagnosis.cacheStats.validCount > cacheRateMinRequests) {
    cards.push({
      id: generateId('har-cache', 0),
      source: 'har',
      category: 'cache',
      severity: 'warning',
      confidence: 'medium',
      title: '缓存命中率偏低',
      conclusion: `缓存命中率仅 ${diagnosis.cacheStats.cacheRate}% · 覆盖 ${diagnosis.cacheStats.validCount}/${diagnosis.totalRequests}，建议优化静态资源缓存策略`,
      scope: buildScope(diagnosis.cacheStats.uncachedCount, undefined, 'global'),
      evidence: [
        { label: '缓存命中率', value: `${diagnosis.cacheStats.cacheRate}%`, source: 'har' },
        { label: '已缓存', value: `${diagnosis.cacheStats.cachedCount} 个`, source: 'har' },
        { label: '未缓存', value: `${diagnosis.cacheStats.uncachedCount} 个`, source: 'har' },
        { label: '缓存判断覆盖', value: `${diagnosis.cacheStats.validCount}/${diagnosis.totalRequests}`, source: 'har' },
      ],
      actions: [
        {
          role: 'backend',
          title: '优化缓存配置',
          detail: '为静态资源配置合理的 Cache-Control、ETag、Last-Modified 响应头',
        },
        {
          role: 'frontend',
          title: '检查前端缓存策略',
          detail: '确保前端正确利用浏览器缓存，避免重复请求相同资源',
        },
      ],
      limitations: diagnosis.cacheStats.validCount < diagnosis.totalRequests
        ? ['仅基于部分请求，缺失响应头的请求不能判断缓存状态']
        : [],
    });
  }

  // 6. 压缩问题卡片
  if (diagnosis.uncompressedLargeResources.length > 0) {
    cards.push({
      id: generateId('har-compress', 0),
      source: 'har',
      category: 'compression',
      severity: 'warning',
      confidence: 'high',
      title: `大资源未启用压缩 (${diagnosis.uncompressedLargeResources.length} 个)`,
      conclusion: `${diagnosis.uncompressedLargeResources.length} 个大资源（>1MB）未启用 gzip/br 压缩，建议开启压缩减少传输体积`,
      scope: buildScope(diagnosis.uncompressedLargeResources.length, undefined, 'global'),
      evidence: diagnosis.uncompressedLargeResources.slice(0, 5).map((r, i) => ({
        label: `未压缩资源 ${i + 1}`,
        value: `${r.name} (${(r.size / 1024 / 1024).toFixed(2)} MB)`,
        source: 'har',
        requestIds: [r.id],
      })),
      relatedRequestIds: diagnosis.uncompressedLargeResources.map(resource => resource.id),
      actions: [
        {
          role: 'backend',
          title: '启用响应压缩',
          detail: '在服务端配置 gzip 或 brotli 压缩，尤其针对 JS、CSS、JSON、HTML 资源',
        },
      ],
    });
  }

  // 7. 安全问题卡片。缺失安全响应头属于配置建议，不能作为访问故障主结论。
  if (diagnosis.securityStats.mixedContentCount > 0 || diagnosis.securityStats.missingSecurityHeaders.length > 0) {
    const evidence: DiagnosticEvidence[] = [];
    const actions: DiagnosticAction[] = [];

    if (diagnosis.securityStats.mixedContentCount > 0) {
      evidence.push({
        label: '混合内容',
        value: `${diagnosis.securityStats.mixedContentCount} 个 HTTP 资源在 HTTPS 页面中加载`,
        source: 'har',
      });
      actions.push({
        role: 'frontend',
        title: '修复混合内容',
        detail: '将所有 HTTP 资源改为 HTTPS 加载，或移除不安全资源',
      });
    }

    if (diagnosis.securityStats.missingSecurityHeaders.length > 0) {
      evidence.push({
        label: '缺失安全头',
        value: diagnosis.securityStats.missingSecurityHeaders.join('、'),
        source: 'har',
      });
      actions.push({
        role: 'backend',
        title: '补充安全响应头',
        detail: `添加缺失的安全响应头：${diagnosis.securityStats.missingSecurityHeaders.join('、')}`,
      });
    }

    cards.push({
      id: generateId('har-security', 0),
      source: 'har',
      category: 'security',
      severity: diagnosis.securityStats.mixedContentCount > 0 ? 'critical' : 'info',
      confidence: diagnosis.securityStats.mixedContentCount > 0 ? 'high' : 'low',
      title: diagnosis.securityStats.mixedContentCount > 0 ? '混合内容可能被浏览器阻止' : '安全响应头配置建议',
      conclusion: diagnosis.securityStats.mixedContentCount > 0
        ? '检测到混合内容，可能导致安全警告或资源被拦截'
        : '检测到缺失安全响应头；这是网站安全加固建议，不能用于解释请求失败或长耗时',
      scope: buildScope(diagnosis.securityStats.mixedContentCount, undefined, diagnosis.securityStats.mixedContentCount > 0 ? 'global' : 'unknown'),
      evidence,
      actions,
      limitations: diagnosis.securityStats.mixedContentCount > 0
        ? undefined
        : ['缺失安全响应头不代表浏览器插件、企业策略或网络链路阻止了请求。'],
    });
  }

  // 8. 重复请求卡片
  if (diagnosis.duplicateRequests.length > 0) {
    const duplicateKeys = new Set(diagnosis.duplicateRequests.map(duplicate => duplicate.url));
    const wastedBytes = diagnosis.duplicateRequests.reduce((sum, duplicate) => sum + duplicate.totalWasted, 0);
    const knownWastedCount = diagnosis.duplicateRequests.reduce((sum, duplicate) => sum + duplicate.knownWastedCount, 0);
    const repeatedCount = diagnosis.duplicateRequests.reduce((sum, duplicate) => sum + duplicate.count - 1, 0);
    cards.push({
      id: generateId('har-dup', 0),
      source: 'har',
      category: 'performance',
      severity: 'warning',
      confidence: 'high',
      title: `重复请求检测 (${diagnosis.duplicateRequests.length} 个)`,
      conclusion: `检测到 ${diagnosis.duplicateRequests.length} 个 URL 被重复请求，已知重复传输大小合计 ${knownWastedCount > 0 ? `${(wastedBytes / 1024).toFixed(1)} KB` : '无可用数据'} · 覆盖 ${knownWastedCount}/${repeatedCount}（不含首次请求）；重复请求不一定是无效传输`,
      scope: buildScope(diagnosis.duplicateRequests.reduce((s, d) => s + d.count, 0), undefined, 'global'),
      relatedRequestIds: entries.filter(entry => duplicateKeys.has(`${entry.method} ${entry.url}`)).map(entry => entry.id),
      evidence: [
        { label: '展示范围', value: `显示前 ${Math.min(10, diagnosis.duplicateRequests.length)} / 共 ${diagnosis.duplicateRequests.length}`, source: 'derived' },
        ...diagnosis.duplicateRequests.slice(0, 10).map((d, i) => ({
        label: `重复 ${i + 1}`,
        value: `${sanitizeHarEvidenceUrl(d.url)} (×${d.count})`,
        source: 'har' as const,
        })),
      ],
      actions: [
        {
          role: 'frontend',
          title: '消除重复请求',
          detail: '检查前端缓存策略，避免重复请求相同资源',
        },
        {
          role: 'backend',
          title: '优化缓存响应头',
          detail: '确保响应包含适当的缓存控制头',
        },
      ],
    });
  }

  // ========== 批次 B 增强：CORS 诊断 ==========
  const corsFailedEntries = entries.filter(e =>
    getHarResponseStatus(e) === 0 && e.method === 'OPTIONS' && e.isFailed
  );
  const corsBlockedEntries = entries.filter(e => {
    const hasCorsHeaders = e.responseHeaders.some(h =>
      h.name.toLowerCase() === 'access-control-allow-origin'
    );
    const isXhr = e.category === 'xhr';
    const hasOrigin = e.requestHeaders.some(h => h.name.toLowerCase() === 'origin');
    return isXhr && hasOrigin && e.standard.response.headersAvailable !== false && !hasCorsHeaders && e.status > 0;
  });
  if ((corsFailedEntries.length > 0 || corsBlockedEntries.length > 0) && !clusterCategories.has('cors')) {
    const evidence: DiagnosticEvidence[] = [];
    const actions: DiagnosticAction[] = [];
    if (corsFailedEntries.length > 0) {
      evidence.push({
        label: 'OPTIONS 预检失败',
        value: `${corsFailedEntries.length} 个 OPTIONS 请求失败（status=0），可能是 CORS 预检被拦截`,
        source: 'har',
        requestIds: corsFailedEntries.map(e => e.id),
      });
      actions.push({
        role: 'backend',
        title: '检查 CORS 配置',
        detail: '确认服务端正确配置了 Access-Control-Allow-Origin、Access-Control-Allow-Methods、Access-Control-Allow-Headers 响应头',
      });
      actions.push({
        role: 'user',
        title: '补充 NetLog 验证',
        detail: 'OPTIONS 失败的精确原因需要 NetLog 确认，建议补充 NetLog 文件',
      });
    }
    if (corsBlockedEntries.length > 0) {
      evidence.push({
        label: '可能被 CORS 阻止',
        value: `${corsBlockedEntries.length} 个 XHR 请求携带 Origin 但响应缺少 Access-Control-Allow-Origin`,
        source: 'derived',
        requestIds: corsBlockedEntries.map(e => e.id),
      });
      if (!actions.some(a => a.title.includes('CORS'))) {
        actions.push({
          role: 'backend',
          title: '添加 CORS 响应头',
          detail: '为需要跨域访问的接口添加 Access-Control-Allow-Origin 响应头',
        });
      }
    }
    cards.push({
      id: generateId('har-cors', 0),
      source: 'har',
      category: 'cors',
      severity: corsFailedEntries.length > 0 ? 'warning' : 'info',
      confidence: corsFailedEntries.length > 0 ? 'medium' : 'low',
      title: `CORS 跨域问题 (${corsFailedEntries.length + corsBlockedEntries.length} 个)`,
      conclusion: corsFailedEntries.length > 0
        ? `${corsFailedEntries.length} 个 OPTIONS 预检请求失败，可能导致后续跨域请求被浏览器阻止`
        : `${corsBlockedEntries.length} 个 XHR 请求可能因缺少 CORS 响应头而被浏览器阻止`,
      scope: buildScope(corsFailedEntries.length + corsBlockedEntries.length, undefined, 'global'),
      relatedRequestIds: [...corsFailedEntries, ...corsBlockedEntries].map(entry => entry.id),
      evidence,
      actions,
      limitations: corsFailedEntries.length > 0
        ? ['status=0 的精确原因需要 NetLog 验证，可能是 CORS、Mixed Content 或安全策略拦截']
        : ['当前为启发式推测，需确认浏览器控制台是否存在 CORS 报错'],
    });
  }

  // ========== 批次 B 增强：Redirect 诊断 ==========
  const { redirectSlow } = HAR_DIAG_THRESHOLDS;
  const redirectEntries = entries.filter(isHarRedirectEntry);
  const longRedirectChains = redirectEntries.filter(e => e.time > redirectSlow);
  if (longRedirectChains.length > 0) {
    cards.push({
      id: generateId('har-redirect', 0),
      source: 'har',
      category: 'redirect',
      severity: 'warning',
      confidence: 'high',
      title: `重定向耗时过长 (${longRedirectChains.length} 个)`,
      conclusion: `${longRedirectChains.length} 个重定向请求耗时超过 500ms，可能存在重定向链路过长或目标服务器响应慢`,
      scope: buildScope(longRedirectChains.length, undefined, 'global'),
      relatedRequestIds: longRedirectChains.map(entry => entry.id),
      evidence: longRedirectChains.slice(0, 5).map((e, i) => ({
        label: `慢重定向 ${i + 1}`,
        value: `${sanitizeHarEvidenceUrl(e.url)} → ${e.status} (${e.time}ms)`,
        source: 'har',
        requestIds: [e.id],
      })),
      actions: [
        {
          role: 'backend',
          title: '优化重定向链路',
          detail: '减少不必要的重定向跳转，直接指向最终目标 URL',
        },
        {
          role: 'frontend',
          title: '更新前端链接',
          detail: '将前端代码中的 URL 直接指向最终目标，避免中间跳转',
        },
      ],
    });
  }

  // ========== 批次 B 增强：Server-Timing 利用 ==========
  const { serverTimingSlow } = HAR_DIAG_THRESHOLDS;
  const entriesWithServerTiming = entries.filter(e => e.serverTiming && e.serverTiming.length > 0);
  if (entriesWithServerTiming.length > 0) {
    const slowServerTimings = entriesWithServerTiming.filter(e => e.serverTiming.some(
      st => typeof st.dur === 'number' && Number.isFinite(st.dur) && st.dur > serverTimingSlow,
    ));
    if (slowServerTimings.length > 0) {
      cards.push({
        id: generateId('har-stiming', 0),
        source: 'har',
        category: 'server',
        severity: 'info',
        confidence: 'medium',
        title: `Server-Timing 自报耗时异常提示 (${slowServerTimings.length} 个)`,
        conclusion: `${slowServerTimings.length} 个请求至少有一项 Server-Timing 自报指标超过 ${serverTimingSlow}ms，需结合同次服务端日志核验具体阶段`,
        scope: buildScope(slowServerTimings.length, undefined, 'server-side'),
        relatedRequestIds: slowServerTimings.map(entry => entry.id),
        evidence: slowServerTimings.slice(0, 5).map((e, i) => ({
          label: `慢请求 ${i + 1}`,
          value: `${e.name} — ${e.serverTiming.map(st => `${st.name}: ${st.dur ?? '?'}ms`).join(', ')}`,
          source: 'har',
          requestIds: [e.id],
        })),
        actions: [
          {
            role: 'backend',
            title: '核验 Server-Timing 指标',
            detail: '将响应头中的自报指标与同次服务端日志对照，确认指标含义和对应处理阶段',
          },
        ],
        limitations: [
          'Server-Timing 依赖服务端主动返回，如果服务端未配置则无法获取',
          '不同指标可能嵌套或并行，不能相加为服务端总耗时',
          '指标名称和持续时间由服务端定义，不能单独确认内部组件、责任方或根因',
        ],
      });
    }
  }

  // ========== 批次 B 增强：Cookie 过大诊断 ==========
  const { cookieLarge } = HAR_DIAG_THRESHOLDS;
  const largeCookieEntries = entries.filter(e => {
    const cookieHeader = e.requestHeaders.find(h => h.name.toLowerCase() === 'cookie');
    return cookieHeader && cookieHeader.value.length > cookieLarge;
  });
  if (largeCookieEntries.length > 0) {
    const maxCookieSize = Math.max(...largeCookieEntries.map(e => {
      const cookieHeader = e.requestHeaders.find(h => h.name.toLowerCase() === 'cookie');
      return cookieHeader ? cookieHeader.value.length : 0;
    }));
    cards.push({
      id: generateId('har-cookie', 0),
      source: 'har',
      category: 'performance',
      severity: 'warning',
      confidence: 'high',
      title: `Cookie 体积过大 (${largeCookieEntries.length} 个请求)`,
      conclusion: `${largeCookieEntries.length} 个请求的 Cookie 超过 ${(cookieLarge / 1024).toFixed(0)}KB，最大 ${(maxCookieSize / 1024).toFixed(1)}KB，每次请求都会携带额外开销`,
      scope: buildScope(largeCookieEntries.length, undefined, 'global'),
      relatedRequestIds: largeCookieEntries.map(entry => entry.id),
      evidence: [
        {
          label: '受影响请求数',
          value: `${largeCookieEntries.length} 个请求 Cookie > ${(cookieLarge / 1024).toFixed(0)}KB`,
          source: 'har',
        },
        {
          label: '最大 Cookie 体积',
          value: `${(maxCookieSize / 1024).toFixed(1)} KB`,
          source: 'har',
        },
      ],
      actions: [
        {
          role: 'backend',
          title: '精简 Cookie',
          detail: '减少 Cookie 中存储的数据量，将非必要数据迁移到 localStorage 或服务端 Session',
        },
        {
          role: 'backend',
          title: '拆分 Cookie 域',
          detail: '将不同功能的 Cookie 分配到不同子域，减少单次请求携带的 Cookie 体积',
        },
      ],
    });
  }

  // ========== 批次 B 增强：业务 logid 摘要卡片 ==========
  const entriesWithLogid = entries.filter(e => e.xTtLogid);
  if (entriesWithLogid.length > 0) {
    const failedWithLogid = entriesWithLogid.filter(e => e.isFailed);
    const logidList = failedWithLogid.slice(0, 10).map(e => ({
      url: sanitizeHarEvidenceUrl(e.url),
      logid: e.xTtLogid,
      status: e.status,
    }));

    cards.push({
      id: generateId('har-logid', 0),
      source: 'har',
      category: 'server',
      severity: failedWithLogid.length > 0 ? 'info' : 'info',
      confidence: 'high',
      title: `业务日志 ID 摘要 (${entriesWithLogid.length} 个请求包含 logid)`,
      conclusion: failedWithLogid.length > 0
        ? `${failedWithLogid.length} 个失败请求包含 x-tt-logid，可直接用于服务端日志查询`
        : `共 ${entriesWithLogid.length} 个请求包含 x-tt-logid，可用于服务端日志关联查询`,
      scope: buildScope(entriesWithLogid.length, undefined, 'server-side'),
      relatedRequestIds: entriesWithLogid.map(entry => entry.id),
      evidence: logidList.map((item, i) => ({
        label: `logid ${i + 1}`,
        value: `${item.logid} — ${item.url.substring(0, 80)}${item.url.length > 80 ? '...' : ''} (status: ${item.status})`,
        source: 'har',
      })),
      actions: [
        {
          role: 'backend',
          title: '使用 logid 查询服务端日志',
          detail: `将上述 logid 提交给后端团队，在服务端日志系统中查询对应请求的完整处理链路`,
        },
      ],
    });
  }

  // ========== 批次 F4 增强：Set-Cookie 数量检测 ==========
  const entriesWithManySetCookies = entries.filter(e => {
    const setCookieHeaders = e.responseHeaders.filter(
      h => h.name.toLowerCase() === 'set-cookie'
    );
    return setCookieHeaders.length > 5;
  });

  if (entriesWithManySetCookies.length > 0) {
    const domains = [...new Set(entriesWithManySetCookies.map(e => {
      try { return new URL(e.url).hostname; } catch { return sanitizeHarEvidenceUrl(e.url); }
    }))];

    cards.push({
      id: generateId('har-set-cookie', cards.length),
      source: 'har',
      category: 'security',
      severity: entriesWithManySetCookies.length > 5 ? 'warning' : 'info',
      confidence: 'medium',
      title: `Set-Cookie 数量过多 (${entriesWithManySetCookies.length} 个请求)`,
      conclusion: `${entriesWithManySetCookies.length} 个请求返回了超过 5 个 Set-Cookie，可能导致响应头膨胀和 Cookie 存储溢出`,
      scope: buildScope(entriesWithManySetCookies.length, domains.length),
      evidence: entriesWithManySetCookies.slice(0, 5).map((e, i) => {
        const count = e.responseHeaders.filter(h => h.name.toLowerCase() === 'set-cookie').length;
        return {
          label: `请求 ${i + 1}`,
          value: `${count} 个 Set-Cookie`,
          source: 'har',
          requestIds: [e.id],
        };
      }),
      actions: [
        {
          role: 'frontend',
          title: '检查 Cookie 使用策略',
          detail: '过多的 Set-Cookie 会增加响应体积和后续请求的 Cookie 头大小，建议评估是否需要全部 Cookie',
        },
        {
          role: 'backend',
          title: '优化 Set-Cookie 策略',
          detail: '服务端应避免在单次响应中设置过多 Cookie，考虑合并或使用 HttpOnly/Secure/SameSite 属性',
        },
      ],
      limitations: ['部分 CDN 或中间代理会注入额外 Set-Cookie，不一定都来自目标服务端'],
      relatedRequestIds: entriesWithManySetCookies.map(e => e.id),
      navigationTarget: buildHarNavigationTarget('security', {
        requestIds: entriesWithManySetCookies.map(e => e.id),
        keyword: 'set-cookie',
      }),
    });
  }

  const thirdPartyCard = buildThirdPartyConcentrationCard(entries);
  if (thirdPartyCard) {
    cards.push(browserQueuePressureCard ? {
      ...thirdPartyCard,
      severity: 'info',
      confidence: 'low',
      limitations: [
        ...(thirdPartyCard.limitations || []),
        '当前同时存在同域请求突发和浏览器排队，第三方依赖只作为次要观察，不参与首要原因排序。',
      ],
    } : thirdPartyCard);
  }

  const largePayloadCard = buildLargePayloadCard(entries);
  if (largePayloadCard) cards.push(largePayloadCard);

  const enrichedCards = cards.map(card => addHarConfidenceFactors(card, harResult)).map(card => ({
    ...card,
    title: sanitizeHarEvidenceText(card.title),
    conclusion: sanitizeHarEvidenceText(card.conclusion),
    evidence: card.evidence.map(item => ({ ...item, value: sanitizeHarEvidenceText(item.value) })),
    actions: card.actions.map(action => ({ ...action, detail: sanitizeHarEvidenceText(action.detail) })),
    limitations: card.limitations?.map(sanitizeHarEvidenceText),
    confidenceFactors: card.confidenceFactors?.map(factor => ({ ...factor, detail: sanitizeHarEvidenceText(factor.detail) })),
  }));

  // 按严重程度排序
  const severityOrder = { critical: 0, warning: 1, info: 2 };
  enrichedCards.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

  return enrichedCards.map(card => ({ ...card, evidenceFiles: { har: getFileIdentity(harResult) } }));
}

// ========== 采集质量检测 ==========

export function checkHarQuality(result: HarAnalysisResult): CollectionQuality {
  const issues: CollectionQuality['issues'] = [];
  const missingFields: string[] = [];
  const recommendations: string[] = [];
  if (result.repairInfo?.repaired) {
    issues.push({
      type: 'incomplete_capture', severity: 'warning',
      message: 'HAR 仅保留部分可确认请求', detail: HAR_RECOVERY_LIMITATION,
    });
    recommendations.push('重新导出同次复现的完整 HAR，必要时同时采集 NetLog。');
  }

  // 检查请求数
  if (result.totalRequests < 5) {
    issues.push({
      type: 'insufficient_data',
      severity: 'warning',
      message: '请求数量过少',
      detail: `仅 ${result.totalRequests} 个请求，可能无法完整反映网络状况`,
    });
    recommendations.push('建议在更多场景下采集 HAR 文件，确保包含完整的页面加载过程');
  }

  // 检查 timing 可用性
  // Chrome 对缓存命中、连接复用、DNS 缓存及明文 HTTP 会写 -1/-1，属正常语义而非采集缺失；
  // 只有无法由这些语义解释的缺失才视为 timing 不完整。
  const seenConnectionIds = new Set<string>();
  const seenHosts = new Set<string>();
  const entriesWithMissingTimings = result.entries.filter(e => {
    const availability = e.timingAvailability ?? {
      dns: e.timings.dns >= 0,
      connect: e.timings.connect >= 0,
      ssl: e.timings.ssl >= 0,
      wait: e.timings.wait >= 0,
    };
    const cache = e.cacheInfo;
    const cacheServed = Boolean(cache && (
      cache.fromCache || cache.fromDiskCache || cache.fromMemoryCache
      || cache.fromServiceWorker || cache.fromPrefetchCache || cache.status304
    ));
    const connectionReused = Boolean(e.connectionId) && seenConnectionIds.has(e.connectionId!);
    const hostKey = e.domain || e.remoteAddress;
    const hostResolvedEarlier = Boolean(hostKey) && seenHosts.has(hostKey);
    if (e.connectionId) seenConnectionIds.add(e.connectionId);
    if (hostKey) seenHosts.add(hostKey);

    if (availability.wait === false) return true;
    if (availability.dns === false && !cacheServed && !connectionReused && !hostResolvedEarlier) return true;
    if (availability.connect === false && !cacheServed && !connectionReused) return true;
    const plainHttp = /^http:\/\//i.test(e.url);
    return availability.ssl === false && !plainHttp && !cacheServed && !connectionReused;
  });
  if (entriesWithMissingTimings.length > result.totalRequests * 0.3) {
    issues.push({
      type: 'missing_field',
      severity: 'warning',
      message: '大量 timing 数据缺失',
      detail: `${entriesWithMissingTimings.length} 个请求存在未记录的 timing，可能未开启 Preserve log 或采集不完整`,
    });
    missingFields.push('timings (dns, connect, ssl, wait)');
    recommendations.push('采集 HAR 时确保开启 Preserve log，并完整记录页面加载过程');
  }

  // 检查 serverIPAddress
  const missingIp = result.entries.filter(e => !e.remoteAddress || e.remoteAddress === '-');
  if (missingIp.length > result.totalRequests * 0.5) {
    issues.push({
      type: 'missing_field',
      severity: 'info',
      message: '大量请求缺少服务端 IP',
      detail: `${missingIp.length} 个请求未记录 serverIPAddress`,
    });
    missingFields.push('serverIPAddress');
  }

  // 检查 response headers
  const missingHeaders = result.entries.filter(e => e.responseHeaders.length === 0);
  if (missingHeaders.length > result.totalRequests * 0.3) {
    issues.push({
      type: 'missing_field',
      severity: 'info',
      message: '部分请求缺少响应头',
      detail: `${missingHeaders.length} 个请求未记录响应头`,
    });
    missingFields.push('responseHeaders');
  }

  // 子集跨度不能证明采集过短；即使全部请求起止已知，也只能描述已记录请求的跨度。
  const timeSpan = result.totalTime;
  const spanCount = getHarSpanCoveredRequestCount(result.entries);
  const spanCoverage = `覆盖 ${spanCount}/${result.entries.length}`;
  if (spanCount < result.entries.length) {
    issues.push({
      type: 'missing_field',
      severity: 'info',
      message: '请求时间跨度无法确定',
      detail: `${spanCount > 0 ? `已知请求子集跨度 ${formatHarTime(timeSpan)}` : '无可用请求起止时间'}，${spanCoverage}；缺少可靠起止时间，无法据此判断采集是否过短`,
    });
    recommendations.push('核验请求 startedDateTime 和 time，必要时重新导出完整 HAR');
  } else if (timeSpan > 0 && timeSpan < 1000) {
    issues.push({
      type: 'suspicious_pattern',
      severity: 'info',
      message: '请求时间跨度过短',
      detail: `已记录请求的起止跨度仅 ${(timeSpan / 1000).toFixed(1)} 秒，${spanCoverage}；不等同于完整采集时长，请核验是否记录了完整页面加载`,
    });
    recommendations.push('建议在页面完整加载后再停止 HAR 采集');
  }

  return {
    source: 'har',
    ...(result.qualityReport?.assessment
      ? { coverage: result.qualityReport.assessment.facts, dataIncomplete: result.qualityReport.assessment.availability === 'partial'
        || result.qualityReport.assessment.availability === 'unavailable' }
      : result.repairInfo?.repaired ? { dataIncomplete: true } : {}),
    isDiagnosable: result.totalRequests >= 3,
    issues,
    missingFields: missingFields.length > 0 ? missingFields : undefined,
    recommendations: recommendations.length > 0 ? recommendations : undefined,
  };
}

// ========== 汇总函数 ==========

export function buildHarDiagnosisSummary(
  harResult: HarAnalysisResult,
  diagnosis: HarDiagnosisResult
): DiagnosisSummary {
  const cards = harDiagnosisToCards(harResult, diagnosis);
  const quality = checkHarQuality(harResult);

  const overallSeverity: DiagnosisSummary['overallSeverity'] =
    cards.some(c => c.severity === 'critical') ? 'critical' :
    cards.some(c => c.severity === 'warning') ? 'warning' : 'info';

  return {
    cards,
    quality,
    overallSeverity,
    healthScore: Number.isFinite(diagnosis.healthScore) ? diagnosis.healthScore : undefined,
  };
}
