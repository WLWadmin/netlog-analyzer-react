import type { URLRequest } from '../../parsers/netlog/parser';
import { getNetlogFindings } from './finalSummaryBuilder';
import type { FinalConclusion, FinalDiagnosisSummary } from './finalSummaryTypes';
import type { DiagnosticCard } from './types';

export interface NetlogPriorityFinding {
  conclusion: FinalConclusion;
  affectedRequestIds?: number[];
  representativeRequestId?: number;
  useLightRetest?: boolean;
}

const isUnknownSlow = (card: DiagnosticCard) => card.id.startsWith('netlog-lifecycle-')
  && card.title === '请求生命周期：主要耗时阶段待确认';

// Require an error recorded against the same request, not configuration or
// a nearby event. A source/event association alone does not establish outcome.
function hasTerminalFailure(card: DiagnosticCard): boolean {
  const ids = new Set(card.relatedRequestIds || []);
  return card.evidence.some(e => e.source === 'netlog'
    && (e.requestIds || []).some(id => ids.has(id))
    && (e.terminalObservation?.state === 'failed'
      || (/终态|terminal/i.test(e.label) && /ERR_[A-Z0-9_]+|(?:^|\D)-\d{2,4}(?:\D|$)/i.test(e.value))));
}

export function getNetlogPriorityFindings(
  summary: FinalDiagnosisSummary,
  requests: ReadonlyArray<Pick<URLRequest, 'id' | 'duration'>>,
): NetlogPriorityFinding[] {
  const cards = new Map(summary.expertCards.map(card => [card.id, card]));
  const durationById = new Map(requests.filter(request => typeof request.duration === 'number'
    && Number.isFinite(request.duration) && request.duration >= 0).map(request => [request.id, request.duration!]));
  const slowCards = summary.expertCards.filter(isUnknownSlow);
  const slowIds = Array.from(new Set(slowCards.flatMap(card => card.relatedRequestIds || [])));
  const representative = slowIds.filter(id => durationById.has(id))
    .sort((a, b) => durationById.get(b)! - durationById.get(a)! || a - b)[0];
  const representativeCard = slowCards.find(card => representative !== undefined && card.relatedRequestIds?.includes(representative))
    || slowCards.find(card => (card.relatedRequestIds || []).length > 0);
  const slowCardIds = new Set(slowCards.map(card => card.id));
  const findings = getNetlogFindings(summary, id => !representativeCard || id === representativeCard.id || !slowCardIds.has(id));
  const representativeFinding = representativeCard && findings.find(finding => finding.relatedCardIds.includes(representativeCard.id));
  const candidates: Array<NetlogPriorityFinding & { priority: number }> = [];

  if (representativeCard && representativeFinding) {
    const relatedCardIds = [representativeCard.id, ...slowCards.map(card => card.id).filter(id => id !== representativeCard.id)];
    const evidence = representativeCard.evidence.slice(0, 3).map(e => ({
      label: e.label, value: e.value, source: e.source, originalSource: e.originalSource,
      detail: e.detail, requestIds: e.requestIds, eventIds: e.eventIds,
    }));
    candidates.push({
      conclusion: {
        ...representativeFinding,
        id: 'final-netlog-unknown-stage-slow-requests',
        kind: 'symptom-only', category: 'performance',
        title: slowIds.length > 1 ? '多个请求耗时较长，主要耗时阶段待确认' : '请求耗时较长，主要耗时阶段待确认',
        problem: '日志确认这些请求耗时较长。已记录的阶段只能解释部分耗时，主要耗时阶段和原因还无法确定。',
        reason: '已记录阶段不足以解释请求总耗时，暂无法判断主要耗时阶段。',
        impact: `记录到 ${slowIds.length} 个主要耗时阶段待确认的慢请求。`,
        keyEvidence: evidence,
        primaryAction: representativeFinding.primaryAction?.sourceCardId === representativeCard.id
          ? representativeFinding.primaryAction : undefined,
        relatedCardIds: Array.from(new Set(relatedCardIds)),
        userFacingSummary: '仅能确认现象：部分请求耗时较长，主要耗时阶段待确认',
      },
      affectedRequestIds: slowIds, representativeRequestId: representative, useLightRetest: true, priority: 1,
    });
  }

  for (const conclusion of findings) {
    const primary = cards.get(conclusion.relatedCardIds[0]);
    if (!primary || (representativeFinding && slowCardIds.has(primary.id))) continue;
    const ids = Array.from(new Set(primary.relatedRequestIds || []));
    const terminal = hasTerminalFailure(primary);
    // Quality and environmental facts are fallback context, not independent
    // causes that should displace a request symptom or terminal failure.
    const context = primary.category === 'quality' || primary.id.startsWith('netlog-proxy-decision')
      || (primary.category === 'proxy' && !terminal)
      || (!ids.length && conclusion.kind === 'needs-more-data');
    candidates.push({ conclusion, affectedRequestIds: ids.length ? ids : undefined,
      representativeRequestId: ids.length === 1 ? ids[0] : undefined,
      priority: terminal ? 3 : context ? 0 : 2 });
  }
  candidates.sort((a, b) => b.priority - a.priority || b.conclusion.score - a.conclusion.score);
  const selected: typeof candidates = [];
  for (const candidate of candidates) {
    if (candidate.priority === 0) continue;
    if (selected.some(existing => {
      if (existing.conclusion.category !== candidate.conclusion.category) return false;
      const left = existing.affectedRequestIds || [];
      const right = candidate.affectedRequestIds || [];
      const sameAction = existing.conclusion.primaryAction?.title;
      return Boolean(sameAction && sameAction === candidate.conclusion.primaryAction?.title)
        || (left.length > 0 && left.length === right.length && left.every(id => right.includes(id)));
    })) continue;
    selected.push(candidate);
    if (selected.length === 3) break;
  }
  return selected.map(({ priority, ...finding }) => finding);
}

export interface NetlogFindingGroup {
  id: string;
  title: string;
  impact: string;
  cards: DiagnosticCard[];
}

export function groupNetlogFindings(summary: FinalDiagnosisSummary, representativeId?: string): NetlogFindingGroup[] {
  const cards = new Map(summary.expertCards.map(card => [card.id, card]));
  const groups = new Map<string, NetlogFindingGroup>();
  for (const finding of getNetlogFindings(summary)) {
    const card = cards.get(finding.relatedCardIds[0]);
    if (!card) continue;
    // Preserve distinct diagnoses and confidence levels even when their titles match.
    // Hold references to existing evidence instead of caching a conclusion per request.
    const key = JSON.stringify([finding.source, finding.category, finding.kind, finding.confidence, finding.title, finding.problem]);
    const members = finding.relatedCardIds.flatMap(id => {
      const member = cards.get(id);
      return member ? [member] : [];
    });
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { id: finding.id, title: finding.title, impact: finding.impact, cards: members });
    } else if (card.id === representativeId) {
      group.cards.unshift(...members);
    } else {
      group.cards.push(...members);
    }
  }
  return Array.from(groups.values(), group => {
    if (group.cards.length === 1) return group;
    const members = Array.from(new Map(group.cards.map(card => [card.id, card])).values());
    const requestIds = new Set(members.flatMap(card => [
      ...(card.relatedRequestIds || []), ...card.evidence.flatMap(evidence => evidence.requestIds || []),
    ]));
    return { ...group, cards: members, impact: members.length === 1 ? group.impact : requestIds.size
      ? `${requestIds.size.toLocaleString()} 个已关联请求 · ${members.length.toLocaleString()} 条同类记录`
      : `${members.length.toLocaleString()} 条同类记录` };
  });
}
