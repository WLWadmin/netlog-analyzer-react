import type { HarRequestEntry } from '../../harParser';
import type { AnalysisResult } from '../../parsers/netlog/parser';
import { getHarRequestIssue } from './harRequestIssue';
import type { DiagnosisObservation } from './diagnosisObservation';
import type { RequestCorrelation } from './requestCorrelation';
import type { TimeAlignmentContext } from './timeAlignment';

export interface DiagnosisCoverage {
  totalAbnormalObjects: number;
  explained: number;
  partiallyExplained: number;
  unexplained: number;
  excluded: number;
  coverageRate: number;
  denominatorMayBeIncomplete: boolean;
  unexplainedRequestIds: number[];
  unexplainedSourceIds: number[];
  reasons: Array<{ reason: string; count: number }>;
}

function addReason(map: Map<string, number>, reason: string) {
  map.set(reason, (map.get(reason) || 0) + 1);
}

function emptyCoverage(denominatorMayBeIncomplete = false): DiagnosisCoverage {
  return {
    totalAbnormalObjects: 0,
    explained: 0,
    partiallyExplained: 0,
    unexplained: 0,
    excluded: 0,
    coverageRate: Number.NaN,
    denominatorMayBeIncomplete,
    unexplainedRequestIds: [],
    unexplainedSourceIds: [],
    reasons: [],
  };
}

function buildCoverageFromObjectIds(
  abnormalIds: Array<{ key: string; requestId?: number; sourceId?: number }>,
  observations: DiagnosisObservation[],
  denominatorMayBeIncomplete = false
): DiagnosisCoverage {
  if (abnormalIds.length === 0) return emptyCoverage(denominatorMayBeIncomplete);
  const observationsByKey = new Map<string, DiagnosisObservation[]>();
  observations.forEach(observation => {
    const requestId = observation.subject.requestId;
    const sourceId = observation.subject.sourceId;
    if (requestId !== undefined) {
      const key = `request:${requestId}`;
      observationsByKey.set(key, [...(observationsByKey.get(key) || []), observation]);
    }
    if (sourceId !== undefined) {
      const key = `source:${sourceId}`;
      observationsByKey.set(key, [...(observationsByKey.get(key) || []), observation]);
    }
    if (observation.subject.domain && observation.source === 'netlog') {
      const key = `domain:${observation.subject.domain}`;
      observationsByKey.set(key, [...(observationsByKey.get(key) || []), observation]);
    }
  });

  let explained = 0;
  let partiallyExplained = 0;
  let unexplained = 0;
  const unexplainedRequestIds: number[] = [];
  const unexplainedSourceIds: number[] = [];
  const reasons = new Map<string, number>();

  abnormalIds.forEach(item => {
    const related = observationsByKey.get(item.key) || [];
    if (related.some(observation => observation.explanationState === 'explained')) {
      explained += 1;
      return;
    }
    if (related.some(observation => observation.explanationState === 'partial')) {
      partiallyExplained += 1;
      addReason(reasons, '需要补充证据或仅有支持线索');
      return;
    }
    unexplained += 1;
    if (item.requestId !== undefined) unexplainedRequestIds.push(item.requestId);
    if (item.sourceId !== undefined) unexplainedSourceIds.push(item.sourceId);
    addReason(reasons, related.length ? '当前 observation 证据不足' : '没有匹配 observation');
  });

  return {
    totalAbnormalObjects: abnormalIds.length,
    explained,
    partiallyExplained,
    unexplained,
    excluded: 0,
    coverageRate: (explained + partiallyExplained) / abnormalIds.length,
    denominatorMayBeIncomplete,
    unexplainedRequestIds,
    unexplainedSourceIds,
    reasons: Array.from(reasons.entries())
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
  };
}

export function calculateHarDiagnosisCoverage(
  entries: HarRequestEntry[],
  observations: DiagnosisObservation[],
  denominatorMayBeIncomplete = false,
): DiagnosisCoverage {
  const abnormalIds = entries
    .filter(entry => getHarRequestIssue(entry).kind !== 'normal')
    .map(entry => ({ key: `request:${entry.id}`, requestId: entry.id }));
  return buildCoverageFromObjectIds(abnormalIds, observations, denominatorMayBeIncomplete);
}

export function calculateNetlogDiagnosisCoverage(
  result: AnalysisResult,
  observations: DiagnosisObservation[],
  options?: { datasetComplete?: boolean }
): DiagnosisCoverage {
  const abnormalByKey = new Map<string, { key: string; sourceId?: number }>();
  result.failedDomains.forEach(domain => abnormalByKey.set(`domain:${domain.domain}`, { key: `domain:${domain.domain}` }));
  result.connectionFailures.forEach((failure, index) => {
    try {
      const domain = new URL(failure.url).hostname;
      abnormalByKey.set(`domain:${domain}`, { key: `domain:${domain}` });
    } catch {
      abnormalByKey.set(`connection:${index}`, { key: `connection:${index}` });
    }
  });
  result.certIssues.forEach(issue => abnormalByKey.set(`domain:${issue.host}`, { key: `domain:${issue.host}` }));
  result.slowRequests.forEach(request => abnormalByKey.set(`source:${request.id}`, { key: `source:${request.id}`, sourceId: request.id }));
  const abnormalIds = Array.from(abnormalByKey.values());

  const coverage = buildCoverageFromObjectIds(
    abnormalIds,
    observations,
    options?.datasetComplete === false || Boolean(result.largeFileMode?.truncatedEventsPreview)
  );

  if (coverage.denominatorMayBeIncomplete) {
    return {
      ...coverage,
      reasons: [
        ...coverage.reasons,
        { reason: 'Dataset 可能不完整，覆盖率分母可能偏低', count: 1 },
      ],
    };
  }
  return coverage;
}

export function calculateCombinedDiagnosisCoverage(
  harObservations: DiagnosisObservation[],
  netlogObservations: DiagnosisObservation[],
  correlations: RequestCorrelation[],
  denominatorMayBeIncomplete = false,
  mergeContext?: { timeContext: TimeAlignmentContext; comparable: boolean },
): DiagnosisCoverage {
  const objects = new Map<string, DiagnosisObservation[]>();
  const add = (key: string, observation: DiagnosisObservation) => {
    objects.set(key, [...(objects.get(key) || []), observation]);
  };

  const primaryHar = harObservations.filter(item => item.primary);
  const primaryNetlog = netlogObservations.filter(item => item.primary);
  const correlationsByRequest = new Map<number, RequestCorrelation[]>();
  const requestsBySource = new Map<number, Set<number>>();
  correlations.forEach(item => {
    correlationsByRequest.set(item.harRequestId, [...(correlationsByRequest.get(item.harRequestId) || []), item]);
    // Only competing strong claims make the reverse association ambiguous;
    // another HAR's same-host clue does not identify this Source.
    if (item.score < 0.9 || item.conflicts.length || item.netlogSourceIds.length !== 1) return;
    item.netlogSourceIds.forEach(sourceId => {
      const requests = requestsBySource.get(sourceId) || new Set<number>();
      requests.add(item.harRequestId);
      requestsBySource.set(sourceId, requests);
    });
  });
  const scopedByDomain = new Map<string, Map<number, Set<number>>>();
  primaryNetlog.forEach(item => {
    const { domain, sourceId } = item.subject;
    if (!domain || sourceId === undefined || item.connectionFailureCode === undefined) return;
    const scoped = scopedByDomain.get(domain) ?? new Map<number, Set<number>>();
    const codes = scoped.get(sourceId) ?? new Set<number>();
    codes.add(item.connectionFailureCode);
    scoped.set(sourceId, codes);
    scopedByDomain.set(domain, scoped);
  });
  const harByRequest = new Map<number, DiagnosisObservation[]>();
  primaryHar.forEach(item => {
    add(`har:${item.subject.requestId ?? item.id}`, item);
    if (item.subject.requestId !== undefined) {
      const items = harByRequest.get(item.subject.requestId) || [];
      items.push(item);
      harByRequest.set(item.subject.requestId, items);
    }
  });
  primaryNetlog.forEach(netlog => {
    const sourceId = netlog.subject.sourceId;
    const totals = netlog.domainFailureTotals;
    if (totals && netlog.subject.domain && totals.count > 0 && totals.sources.length === totals.count) {
      // Drop the summary only when every counted failure has its own matching
      // request detail. Duplicate or untracked contributors keep it visible.
      const scoped = scopedByDomain.get(netlog.subject.domain);
      if (scoped && new Set(totals.sources.map(source => source.sourceId)).size === totals.count
        && totals.sources.every(({ sourceId, errorCode }) => scoped.get(sourceId)?.has(errorCode))) return;
    }
    // Reuse the strong reverse association; ambiguous claims still cannot
    // merge. Keep every observation for a candidate request so duplicates
    // retain the same ambiguity boundary as the former full HAR scan.
    const requestIds = sourceId === undefined ? undefined : requestsBySource.get(sourceId);
    const candidates = requestIds?.size === 1
      ? Array.from(requestIds).flatMap(requestId => harByRequest.get(requestId) || [])
      : [];
    const matchedHar = candidates.filter(har => {
      if (sourceId === undefined || har.subject.requestId === undefined
        || !har.subject.domain || har.subject.domain !== netlog.subject.domain) return false;
      const matches = correlationsByRequest.get(har.subject.requestId) || [];
      const correlation = matches[0];
      const time = mergeContext?.timeContext;
      return Boolean(mergeContext?.comparable && time?.enabled && time.confidence === 'verified'
        && time.windowMs !== undefined && Number.isFinite(time.windowMs)
        && matches.length === 1 && correlation.score >= 0.9
        && (correlation.level === 'exact-url-method' || correlation.level === 'same-origin-path-method')
        && correlation.conflicts.length === 0 && correlation.netlogSourceIds.length === 1
        && correlation.netlogSourceIds[0] === sourceId
        && (correlation.primaryNetlogSourceId === undefined || correlation.primaryNetlogSourceId === sourceId)
        && requestsBySource.get(sourceId)?.size === 1
        && correlation.timeDeltaMs !== undefined && Number.isFinite(correlation.timeDeltaMs)
        && correlation.timeDeltaMs >= 0 && correlation.timeDeltaMs <= time.windowMs
        && (har.category === netlog.category || har.category === 'unknown'));
    });
    if (matchedHar.length === 1) {
      add(`har:${matchedHar[0].subject.requestId}`, netlog);
      return;
    }
    const subject = sourceId !== undefined ? `source:${sourceId}`
      : netlog.subject.safePath ? netlog.id : netlog.subject.domain || netlog.id;
    add(`netlog:${netlog.category}:${subject}`, netlog);
  });

  if (objects.size === 0) return emptyCoverage(denominatorMayBeIncomplete);
  let explained = 0;
  let partiallyExplained = 0;
  let unexplained = 0;
  const unexplainedRequestIds: number[] = [];
  const unexplainedSourceIds: number[] = [];
  const reasons = new Map<string, number>();
  objects.forEach(items => {
    if (items.some(item => item.explanationState === 'explained')) {
      explained += 1;
      return;
    }
    if (items.some(item => item.explanationState === 'partial')) {
      partiallyExplained += 1;
      addReason(reasons, '需要补充证据或仅有支持线索');
      return;
    }
    unexplained += 1;
    items.forEach(item => {
      if (item.subject.requestId !== undefined) unexplainedRequestIds.push(item.subject.requestId);
      if (item.subject.sourceId !== undefined) unexplainedSourceIds.push(item.subject.sourceId);
    });
    addReason(reasons, '当前 observation 证据不足');
  });

  return {
    totalAbnormalObjects: objects.size,
    explained,
    partiallyExplained,
    unexplained,
    excluded: 0,
    coverageRate: (explained + partiallyExplained) / objects.size,
    denominatorMayBeIncomplete,
    unexplainedRequestIds: Array.from(new Set(unexplainedRequestIds)),
    unexplainedSourceIds: Array.from(new Set(unexplainedSourceIds)),
    reasons: Array.from(reasons.entries()).map(([reason, count]) => ({ reason, count })),
  };
}
