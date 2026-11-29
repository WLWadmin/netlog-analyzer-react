import type { DiagnosticCard, DiagnosticCategory, DiagnosticEvidence } from './types';
import { buildIncidentNarrative } from './incidentNarrative';
import { calculateImpactScope, getAffectedRequestIds, type ImpactScopeResult } from './impactScope';
import { summarizeRequestImportance, type RequestImportance } from './requestImportance';

export type IncidentRecoveryState = 'recovered' | 'ongoing' | 'unknown';

export interface IncidentEpisode {
  id: string;
  category: DiagnosticCategory;
  title: string;
  severity: DiagnosticCard['severity'];
  confidence: DiagnosticCard['confidence'];
  state: IncidentRecoveryState;
  timeComparable: boolean;
  clock?: 'epoch' | 'relative' | 'unknown';
  startMs?: number;
  endMs?: number;
  recoveredAtMs?: number;
  affectedRequestIds: number[];
  affectedSourceIds: number[];
  affectedEventIds: string[];
  affectedDomainCount: number;
  affectedRequestCount: number;
  requestCountIsKnown: boolean;
  impactScope: ImpactScopeResult;
  counterEvidenceSummary: string[];
  rankingReasons: string[];
  representativeRequestIds: number[];
  representativeSourceIds: number[];
  cards: DiagnosticCard[];
  evidence: DiagnosticEvidence[];
  narrative: string;
  score: number;
}

const CATEGORY_WINDOW_MS: Partial<Record<DiagnosticCategory, number>> = {
  dns: 8000,
  connect: 10000,
  tls: 12000,
  proxy: 15000,
  'network-change': 20000,
  protocol: 10000,
  server: 5000,
  performance: 5000,
  'browser-queue': 5000,
  unknown: 5000,
};

const SEVERITY_WEIGHT = { critical: 60, warning: 36, info: 12 };
const CONFIDENCE_WEIGHT = { high: 24, medium: 14, low: 4 };

function affectedCountScore(count: number): number {
  if (count >= 1000) return 24;
  if (count >= 100) return 18;
  if (count >= 20) return 12;
  if (count >= 5) return 8;
  return count > 0 ? 4 : 0;
}

function cardTimeRange(card: DiagnosticCard): { startMs?: number; endMs?: number; comparable: boolean; clock?: 'epoch' | 'relative' | 'unknown' } {
  if (card.timeRange && Number.isFinite(card.timeRange.startMs) && Number.isFinite(card.timeRange.endMs)
    && (card.timeRange.clock === 'epoch' || card.timeRange.clock === 'relative')
    && card.timeRange.endMs >= card.timeRange.startMs) {
    return { startMs: card.timeRange.startMs, endMs: card.timeRange.endMs, comparable: true, clock: card.timeRange.clock };
  }
  return { comparable: false };
}

function categoryWindow(category: DiagnosticCategory): number {
  return CATEGORY_WINDOW_MS[category] ?? 5000;
}

function cardDomains(card: DiagnosticCard): string[] {
  const text = [
    card.title,
    card.conclusion,
    ...card.evidence.flatMap(item => [item.value, item.detail || '']),
  ].join(' ');
  return Array.from(new Set((text.match(/\b[a-z0-9.-]+\.[a-z]{2,}\b/gi) || []).map(item => item.toLowerCase())));
}

function commonInfrastructure(a: DiagnosticCard, b: DiagnosticCard): boolean {
  // Numeric IDs from different sources are unrelated. Domain text and a shared
  // category cannot establish an object relationship, especially for Combined.
  const keys = (card: DiagnosticCard) => {
    const result: string[] = [];
    if (card.source === 'har' || card.source === 'netlog') {
      result.push(...getAffectedRequestIds(card).map(id => `${card.source}:request:${id}`));
      result.push(...(card.relatedSourceIds || []).map(id => `${card.source}:source:${id}`));
    }
    for (const evidence of card.evidence) {
      const source = evidence.originalSource || evidence.source;
      if (source === 'derived') continue;
      result.push(...(evidence.requestIds || []).map(id => `${source}:request:${id}`));
      result.push(...(evidence.sourceIds || []).map(id => `${source}:source:${id}`));
      result.push(...(evidence.eventIds || []).map(id => `${source}:event:${id}`));
    }
    return result;
  };
  const aKeys = new Set(keys(a));
  return keys(b).some(key => aKeys.has(key));
}

function canMerge(a: IncidentEpisode, card: DiagnosticCard): boolean {
  if (a.category !== card.category) return false;
  if (!a.cards.some(member => commonInfrastructure(member, card))) return false;
  const range = cardTimeRange(card);
  if (a.clock && range.clock && a.clock !== range.clock) return false;
  if (!a.timeComparable || !range.comparable || a.endMs === undefined || range.startMs === undefined) {
    return false;
  }
  return range.startMs - a.endMs <= Math.max(categoryWindow(a.category), categoryWindow(card.category));
}

function uniq<T>(items: T[]): T[] {
  return Array.from(new Set(items));
}

function severityMax(cards: DiagnosticCard[]): DiagnosticCard['severity'] {
  if (cards.some(card => card.severity === 'critical')) return 'critical';
  if (cards.some(card => card.severity === 'warning')) return 'warning';
  return 'info';
}

function confidenceMax(cards: DiagnosticCard[]): DiagnosticCard['confidence'] {
  if (cards.some(card => card.confidence === 'high')) return 'high';
  if (cards.some(card => card.confidence === 'medium')) return 'medium';
  return 'low';
}

function detectRecovery(cards: DiagnosticCard[]): { state: IncidentRecoveryState; recoveredAtMs?: number } {
  const observations = cards.flatMap(card => card.evidence.flatMap(e => {
    const observation = e.terminalObservation;
    return observation && e.fieldPath && observation.objectKey && Number.isFinite(observation.timeMs)
      && (observation.clock === 'epoch' || observation.clock === 'relative')
      && ((e.requestIds?.length || 0) > 0 || (e.sourceIds?.length || 0) > 0)
      ? [{ ...observation, source: e.originalSource || e.source }] : [];
  }));
  const failures = observations.filter(item => item.state === 'failed');
  if (!failures.length) return { state: 'unknown' };
  const successes = failures.map(failure => observations
    .filter(item => item.state === 'succeeded' && item.source === failure.source
      && item.objectKey === failure.objectKey && item.clock === failure.clock
      && item.timeMs > failure.timeMs)
    .sort((a, b) => a.timeMs - b.timeMs)[0]);
  if (successes.every(Boolean)) {
    return { state: 'recovered', recoveredAtMs: Math.max(...successes.map(item => item.timeMs)) };
  }
  return { state: 'unknown' };
}

export interface BuildIncidentEpisodesOptions {
  requestImportancesByRequestId?: Map<number, RequestImportance>;
  dataIncomplete?: boolean;
}

function episodeFromCards(index: number, cards: DiagnosticCard[], options: BuildIncidentEpisodesOptions = {}): IncidentEpisode {
  const ranges = cards.map(cardTimeRange).filter(item => item.comparable && item.startMs !== undefined && item.endMs !== undefined);
  const clocks = new Set(ranges.map(item => item.clock || 'unknown'));
  const timeComparable = ranges.length === cards.length && ranges.length > 0 && clocks.size === 1;
  const clock = timeComparable ? ranges[0].clock : undefined;
  const startMs = timeComparable ? Math.min(...ranges.map(item => item.startMs as number)) : undefined;
  const endMs = timeComparable ? Math.max(...ranges.map(item => item.endMs as number)) : undefined;
  const category = cards[0].category;
  const affectedRequestIds = uniq(cards.flatMap(getAffectedRequestIds));
  const affectedSourceIds = uniq(cards.flatMap(card => card.relatedSourceIds || []).concat(cards.flatMap(card => card.evidence.flatMap(e => e.sourceIds || []))));
  const affectedEventIds = uniq(cards.flatMap(card => card.relatedEventIds || []).concat(cards.flatMap(card => card.evidence.flatMap(e => e.eventIds || []))));
  const affectedDomainCount = Math.max(uniq(cards.flatMap(cardDomains)).length, ...cards.map(card => card.scope.affectedDomainCount || 0), 0);
  const severity = severityMax(cards);
  const confidence = confidenceMax(cards);
  const recovery = options.dataIncomplete
    ? { state: 'unknown' as const, recoveredAtMs: undefined }
    : detectRecovery(cards);
  const evidence = cards.flatMap(card => card.evidence).slice(0, 8);
  const requestImportances = affectedRequestIds
    .map(id => options.requestImportancesByRequestId?.get(id))
    .filter((item): item is RequestImportance => Boolean(item));
  const impactScope = calculateImpactScope({ cards, requestImportances });
  const affectedRequestCount = impactScope.affectedRequestCount;
  const importanceSummary = summarizeRequestImportance(requestImportances);
  const representativeRequestIds = [...affectedRequestIds].sort((a, b) => {
    const ai = options.requestImportancesByRequestId?.get(a)?.score || 0;
    const bi = options.requestImportancesByRequestId?.get(b)?.score || 0;
    return bi - ai || a - b;
  }).slice(0, 3);
  const rankingReasons = uniq([
    ...impactScope.rankingReasons,
    ...(importanceSummary.reasonSummary.length ? [`代表请求按重要性排序：${importanceSummary.reasonSummary.join('；')}`] : []),
  ]);
  const partial: Omit<IncidentEpisode, 'narrative'> = {
    id: `episode-${category}-${index}`,
    category,
    title: `${category} 类故障事件`,
    severity,
    confidence,
    state: recovery.state,
    timeComparable,
    clock,
    startMs,
    endMs,
    recoveredAtMs: recovery.recoveredAtMs,
    affectedRequestIds,
    affectedSourceIds,
    affectedEventIds,
    affectedDomainCount,
    affectedRequestCount,
    requestCountIsKnown: impactScope.requestCountIsKnown,
    impactScope,
    counterEvidenceSummary: impactScope.counterEvidenceSummary,
    rankingReasons,
    representativeRequestIds,
    representativeSourceIds: affectedSourceIds.slice(0, 3),
    cards,
    evidence,
    score: SEVERITY_WEIGHT[severity] + CONFIDENCE_WEIGHT[confidence] + affectedCountScore(affectedRequestCount) + affectedDomainCount * 4 + (timeComparable ? 6 : 0) + Math.round(importanceSummary.maxScore / 5),
  };
  const episode = { ...partial, narrative: '' };
  return { ...episode, narrative: buildIncidentNarrative(episode) };
}

export function buildIncidentEpisodes(cards: DiagnosticCard[], options: BuildIncidentEpisodesOptions = {}): IncidentEpisode[] {
  const eligible = cards
    .filter(card => !(card.severity === 'info' && card.confidence === 'low'))
    .filter(card => (card.scope.affectedRequestCount || card.relatedRequestIds?.length || 0) > 1 || card.severity !== 'info')
    .sort((a, b) => {
      const ta = cardTimeRange(a).startMs ?? Number.POSITIVE_INFINITY;
      const tb = cardTimeRange(b).startMs ?? Number.POSITIVE_INFINITY;
      return ta - tb || a.category.localeCompare(b.category) || a.id.localeCompare(b.id);
    });

  const groups: DiagnosticCard[][] = [];
  for (const card of eligible) {
    const existing = groups.find(group => canMerge(episodeFromCards(0, group, options), card));
    if (existing) existing.push(card);
    else groups.push([card]);
  }

  return groups
    .map((group, index) => episodeFromCards(index + 1, group, options))
    .sort((a, b) => b.score - a.score || (a.startMs ?? Number.POSITIVE_INFINITY) - (b.startMs ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id));
}
