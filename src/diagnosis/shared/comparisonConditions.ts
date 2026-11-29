import type { HarAnalysisResult } from '../../harParser';
import type { AnalysisResult } from '../../parsers/netlog';
import type { DiagnosisSummary } from './types';
import { buildCombinedDiagnosisSummary } from './fromCombined';
import { buildTimeAlignmentContext } from './timeAlignment';
import { correlateHarRequestsToNetlog } from './requestCorrelation';
import { getFileIdentity } from '../../contexts/fileIdentity';

export const COMPARISON_CONDITIONS = [
  ['device', '设备'], ['network', '网络环境'], ['target', '目标页面'],
  ['steps', '操作步骤'], ['cache', '缓存条件'], ['window', '采集窗口可比性'],
] as const;
export type ComparisonConditions = Partial<Record<typeof COMPARISON_CONDITIONS[number][0], 'unknown' | 'same' | 'different'>>;

/** Agreement can permit deduplication, but cannot establish request identity or verify clocks. */
export function hasComparableConditions(conditions?: ComparisonConditions): boolean {
  return Boolean(conditions && COMPARISON_CONDITIONS.every(([key]) => conditions[key] === 'same'));
}

export function withComparisonSources(
  summary: DiagnosisSummary, sources: Array<{ label: string; result: object }>,
): DiagnosisSummary {
  const evidence = sources.map(source => {
    const identity = getFileIdentity(source.result);
    return { label: source.label, value: `${identity.fileKey} / r${identity.fileRevision}`, source: 'derived' as const };
  });
  return { ...summary, cards: summary.cards.map(card => ({ ...card, evidence: [...card.evidence, ...evidence] })) };
}

/** Manual conditions never verify clocks or increase evidence confidence.
 * Limitations belong to the report model so exported reports retain the boundary. */
export function withComparisonConditions(
  summary: DiagnosisSummary, conditions: ComparisonConditions, evidenceLimits: string[] = [],
): DiagnosisSummary {
  const limitations = [
    ...COMPARISON_CONDITIONS.flatMap(([key, label]) =>
      conditions[key] === 'same' ? [] : [`${label}${conditions[key] === 'different' ? '不同' : '未知'}，差异只能作为复核线索。`]),
    ...evidenceLimits,
  ];
  return {
    ...summary,
    combinedConfidence: limitations.length && summary.combinedConfidence ? 'low' : summary.combinedConfidence,
    cards: summary.cards.map(card => ({
      ...card,
      confidence: limitations.length ? 'low' : card.confidence,
      confidenceFactors: [...(card.confidenceFactors || []),
        ...limitations.map(detail => ({ label: '可比性限制', impact: 'negative' as const, detail }))],
      limitations: [...(card.limitations || []), ...limitations, '人工声明不验证采集条件；差异本身不等于根因。'],
    })),
  };
}

/** A declared pair may still be wrong-time or ambiguous. Keep original IDs and
 * the existing correlation algorithm; conservatively constrain the new view. */
export function buildRelationshipCombinedSummary(
  har: HarAnalysisResult, netlog: AnalysisResult, conditions: ComparisonConditions,
): DiagnosisSummary {
  const time = buildTimeAlignmentContext(har.entries, netlog.urlRequests, netlog.netlogClockContext);
  const correlations = correlateHarRequestsToNetlog(har.entries, netlog.urlRequests, time);
  const limits: string[] = [];
  if (!time.enabled) limits.push(time.reason);
  if (!correlations.length || correlations.some(item => item.score < 0.9)) {
    limits.push('存在弱关联、重复候选或未匹配请求，不能据此确定跨文件根因。');
  }
  const windowMs = time.windowMs;
  if (time.enabled && windowMs !== undefined && correlations.some(item =>
    item.timeDeltaMs !== undefined && item.timeDeltaMs > windowMs)) {
    limits.push('HAR 与 NetLog 请求时间超出校准窗口，不能当作同次复现。');
  }
  return withComparisonSources(withComparisonConditions(buildCombinedDiagnosisSummary(har, netlog), conditions, limits), [
    { label: '关联 HAR 文件身份', result: har }, { label: '关联 NetLog 文件身份', result: netlog },
  ]);
}
