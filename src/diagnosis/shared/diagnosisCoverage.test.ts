import { parseHar } from '../../harParser';
import type { AnalysisResult, URLRequest } from '../../parsers/netlog/parser';
import { buildHarObservations, buildNetlogObservations } from './diagnosisObservation';
import { calculateCombinedDiagnosisCoverage, calculateHarDiagnosisCoverage, calculateNetlogDiagnosisCoverage } from './diagnosisCoverage';
import { parseLog } from '../../parsers/netlog';
import { combinedCoverageFixture } from './fixtures/combinedCoverage';
import { buildTimeAlignmentContext } from './timeAlignment';
import { correlateHarRequestsToNetlog } from './requestCorrelation';

function parseFixtureHar() {
  return parseHar({
    log: {
      version: '1.2',
      creator: { name: 'Synthetic', version: '1.0' },
      entries: [
        {
          startedDateTime: '2026-07-12T00:00:00.000Z',
          time: 100,
          request: { method: 'GET', url: 'https://api.example.test/500', headers: [], cookies: [], queryString: [] },
          response: { status: 500, statusText: 'Server Error', headers: [], cookies: [], content: { size: 0, mimeType: '', text: '' } },
          timings: { blocked: 0, dns: 0, connect: 0, ssl: 0, send: 1, wait: 98, receive: 1 },
        },
        {
          startedDateTime: '2026-07-12T00:00:02.000Z',
          time: 100,
          request: { method: 'GET', url: 'https://api.example.test/status-zero', headers: [], cookies: [], queryString: [] },
          response: { status: 0, statusText: '', headers: [], cookies: [], content: { size: 0, mimeType: '', text: '' } },
          timings: { blocked: 0, dns: 0, connect: 0, ssl: 0, send: 0, wait: 0, receive: 0 },
        },
        {
          startedDateTime: '2026-07-12T00:00:04.000Z',
          time: 100,
          request: { method: 'GET', url: 'https://api.example.test/ok', headers: [], cookies: [], queryString: [] },
          response: { status: 200, statusText: 'OK', headers: [], cookies: [], content: { size: 0, mimeType: '', text: '' } },
          timings: { blocked: 0, dns: 0, connect: 0, ssl: 0, send: 1, wait: 98, receive: 1 },
        },
      ],
    },
  });
}

function request(overrides: Partial<URLRequest>): URLRequest {
  return {
    id: 1,
    url: 'https://api.example.test/slow',
    method: 'GET',
    startTime: 1000,
    duration: 1800,
    statusCode: 200,
    events: [],
    timeline: {},
    ...overrides,
  };
}

function netlogResult(overrides: Partial<AnalysisResult>): AnalysisResult {
  return {
    totalEvents: 100,
    uniqueSources: 3,
    peakConcurrency: 1,
    urlRequests: [],
    sslEvents: [],
    quicEvents: [],
    http2Events: [],
    dnsEvents: [],
    connectEvents: [],
    proxyEvents: [],
    errors: [],
    warnings: [],
    info: [],
    timeRange: { start: 1000, end: 3000 },
    protocols: {},
    hosts: {},
    dnsServers: [],
    dnsRecords: [],
    dohCandidates: [],
    errorSources: {},
    certIssues: [],
    sslIssues: [],
    connectionFailures: [],
    stalledRequests: [],
    slowRequests: [],
    cacheEvents: [],
    networkChanges: [],
    proxyInfo: {
      hasProxy: false,
      proxyType: null,
      proxySettings: null,
      effectiveProxy: null,
      originalProxy: null,
      pacUrl: null,
      proxyList: [],
      proxyFallback: null,
      isVPN: false,
      vpnHints: [],
    },
    failedDomains: [],
    systemInfo: { os: null, browser: null, netLogVersion: null, commandLine: null },
    ...overrides,
  };
}

describe('diagnosisCoverage', () => {
  it('keeps an unexplained HAR matched to Source 7 separate from an explained same-host Source 8', () => {
    const fixture = combinedCoverageFixture();
    const har = parseHar(fixture.har);
    const { result } = parseLog(fixture.netlog);
    const time = buildTimeAlignmentContext(har.entries, result.urlRequests, result.netlogClockContext);
    const correlations = correlateHarRequestsToNetlog(har.entries, result.urlRequests, time);
    expect(correlations[0]).toMatchObject({ harRequestId: 0, netlogSourceIds: [7], score: 1 });
    const observations = buildNetlogObservations(result);
    expect(observations.some(item => item.subject.sourceId === 8 && item.explanationState === 'explained')).toBe(true);
    const coverage = calculateCombinedDiagnosisCoverage(buildHarObservations(har.entries), observations, correlations, false,
      { timeContext: time, comparable: true });
    expect(coverage).toMatchObject({ totalAbnormalObjects: 2, explained: 1, unexplained: 1, coverageRate: 0.5 });
    expect(coverage.unexplainedRequestIds).toEqual([0]);
  });
  it('does not claim full coverage without abnormal objects in any source mode', () => {
    const results = [
      calculateHarDiagnosisCoverage([], []),
      calculateNetlogDiagnosisCoverage(netlogResult({}), []),
      calculateCombinedDiagnosisCoverage([], [], []),
    ];
    results.forEach(result => {
      expect(result.totalAbnormalObjects).toBe(0);
      expect(Number.isNaN(result.coverageRate)).toBe(true);
    });
  });
  it('calculates HAR explained, partial and unexplained coverage', () => {
    const har = parseFixtureHar();
    const observations = buildHarObservations(har.entries);
    const coverage = calculateHarDiagnosisCoverage(har.entries, observations);

    expect(coverage).toMatchObject({
      totalAbnormalObjects: 2,
      explained: 1,
      partiallyExplained: 0,
      unexplained: 1,
      excluded: 0,
      denominatorMayBeIncomplete: false,
    });
    expect(coverage.coverageRate).toBe(0.5);
    expect(coverage.unexplainedRequestIds).toEqual([1]);
  });

  it('keeps unknown errors in denominator when observation is missing', () => {
    const har = parseFixtureHar();
    const coverage = calculateHarDiagnosisCoverage(har.entries, []);

    expect(coverage.totalAbnormalObjects).toBe(2);
    expect(coverage.unexplained).toBe(2);
    expect(coverage.reasons).toContainEqual({ reason: '没有匹配 observation', count: 2 });
  });

  it('calculates NetLog coverage and marks preview denominator as incomplete', () => {
    const result = netlogResult({
      failedDomains: [{
        domain: 'api.example.test',
        urls: ['https://api.example.test/a'],
        errors: [{ code: -105, desc: 'ERR_NAME_NOT_RESOLVED', time: 1200 }],
        errorCodes: [-105],
        ips: [],
        resolvedIp: null,
        remoteIp: null,
        count: 1,
        firstTime: 1200,
        lastTime: 1200,
      }],
      slowRequests: [request({ id: 9 })],
      largeFileMode: {
        enabled: true,
        fileSize: 100,
        bytesRead: 20,
        parsedEvents: 10,
        skippedEvents: 0,
        truncatedEventsPreview: true,
        reachedEventsEnd: false,
      },
    });
    const observations = buildNetlogObservations(result, { datasetComplete: false });
    const coverage = calculateNetlogDiagnosisCoverage(result, observations, { datasetComplete: false });

    expect(coverage.totalAbnormalObjects).toBe(2);
    expect(coverage.explained).toBe(1);
    expect(coverage.partiallyExplained).toBe(1);
    expect(coverage.unexplained).toBe(0);
    expect(coverage.denominatorMayBeIncomplete).toBe(true);
    expect(coverage.reasons).toContainEqual({ reason: 'Dataset 可能不完整，覆盖率分母可能偏低', count: 1 });
  });

  it('counts a connection failure once and links it through its domain observation', () => {
    const result = netlogResult({
      connectionFailures: [{ url: 'https://api.example.test/data?token=SECRET', error: -102, time: 1200 }],
      failedDomains: [{
        domain: 'api.example.test',
        urls: ['https://api.example.test/data?token=SECRET'],
        errors: [{ code: -102, desc: 'ERR_CONNECTION_REFUSED', time: 1200 }],
        errorCodes: [-102],
        ips: [],
        resolvedIp: null,
        remoteIp: null,
        count: 1,
        firstTime: 1200,
        lastTime: 1200,
      }],
    });
    const observations = buildNetlogObservations(result);
    const coverage = calculateNetlogDiagnosisCoverage(result, observations);

    expect(coverage).toMatchObject({ totalAbnormalObjects: 1, explained: 1, unexplained: 0 });
    expect(JSON.stringify(observations)).not.toContain('SECRET');
  });

  it('deduplicates strongly correlated HAR and NetLog failures in combined coverage', () => {
    const har = parseFixtureHar();
    const harObservations = buildHarObservations(har.entries);
    const result = netlogResult({
      urlRequests: [request({ id: 10, url: 'https://api.example.test/status-zero', startTime: 2000 })],
      netlogClockContext: {
        kind: 'time-tick-offset', unit: 'ms', originMs: Date.parse('2026-07-12T00:00:00.000Z'),
        confidence: 'verified', evidence: 'Structured fixture origin',
      },
      connectionFailures: [{ url: 'https://api.example.test/status-zero', requestId: 10, error: -105, time: 2000 }],
      failedDomains: [{
        domain: 'api.example.test',
        failureSources: [{ sourceId: 10, errorCode: -105 }],
        urls: ['https://api.example.test/status-zero'],
        errors: [{ code: -105, desc: 'ERR_NAME_NOT_RESOLVED', time: 2000 }],
        errorCodes: [-105],
        ips: [],
        resolvedIp: null,
        remoteIp: null,
        count: 1,
        firstTime: 2000,
        lastTime: 2000,
      }],
    });
    const timeContext = buildTimeAlignmentContext(har.entries, result.urlRequests, result.netlogClockContext);
    const correlations = correlateHarRequestsToNetlog(har.entries, result.urlRequests, timeContext);
    expect(correlations[1]).toMatchObject({ netlogSourceIds: [10], score: 1, timeDeltaMs: 0 });
    expect(correlations[0].score).toBeLessThan(0.9);
    const coverage = calculateCombinedDiagnosisCoverage(harObservations, buildNetlogObservations(result), correlations,
      false, { comparable: true, timeContext });

    expect(coverage.totalAbnormalObjects).toBe(2);
    expect(coverage.explained).toBe(2);
  });

  it.each([
    ['same anomaly', 1000, false, true, 1],
    ['outside time window', 20000, false, true, 2],
    ['ambiguous sources', 1000, true, true, 2],
    ['incomparable conditions', 1000, false, false, 2],
  ] as const)('counts %s conservatively with real parsed request IDs', (_, startTime, duplicate, comparable, total) => {
    const fixture = combinedCoverageFixture(7, startTime, duplicate);
    const har = parseHar(fixture.har);
    const { result } = parseLog(fixture.netlog);
    const timeContext = buildTimeAlignmentContext(har.entries, result.urlRequests, result.netlogClockContext);
    const correlations = correlateHarRequestsToNetlog(har.entries, result.urlRequests, timeContext);
    const coverage = calculateCombinedDiagnosisCoverage(buildHarObservations(har.entries), buildNetlogObservations(result),
      correlations, false, { timeContext, comparable });
    expect(coverage).toMatchObject({ totalAbnormalObjects: total, explained: 1, unexplained: total - 1, coverageRate: 1 / total });
    expect(coverage.unexplainedRequestIds).toEqual(total === 1 ? [] : [0]);
    expect(correlations[0].candidateCount).toBe(2);
  });

  it.each(['missing clock', 'missing delta', 'conflict', 'missing source', 'contradictory primary', 'duplicate HAR'] as const)(
    'does not merge when correlation has %s', boundary => {
      const fixture = combinedCoverageFixture(7);
      const har = parseHar(fixture.har);
      const { result } = parseLog(fixture.netlog);
      const timeContext = buildTimeAlignmentContext(har.entries, result.urlRequests, result.netlogClockContext);
      const correlations = correlateHarRequestsToNetlog(har.entries, result.urlRequests, timeContext);
      if (boundary === 'missing clock') timeContext.enabled = false;
      if (boundary === 'missing delta') correlations[0].timeDeltaMs = undefined;
      if (boundary === 'conflict') correlations[0].conflicts.push('Conflicting evidence');
      if (boundary === 'missing source') correlations[0].netlogSourceIds = [];
      if (boundary === 'contradictory primary') correlations[0].primaryNetlogSourceId = 8;
      if (boundary === 'duplicate HAR') correlations.push({ ...correlations[0], harRequestId: 1 });
      const coverage = calculateCombinedDiagnosisCoverage(buildHarObservations(har.entries), buildNetlogObservations(result),
        correlations, false, { timeContext, comparable: true });
      expect(coverage).toMatchObject({ totalAbnormalObjects: 2, explained: 1, unexplained: 1 });
      expect(coverage.unexplainedRequestIds).toEqual([0]);
    });

  it('keeps an aggregate without original Source IDs independent from the HAR', () => {
    const fixture = combinedCoverageFixture(7);
    const har = parseHar(fixture.har);
    const { result } = parseLog(fixture.netlog);
    const timeContext = buildTimeAlignmentContext(har.entries, result.urlRequests, result.netlogClockContext);
    const aggregateOnly = buildNetlogObservations(result).filter(item => item.subject.sourceId === undefined);
    const coverage = calculateCombinedDiagnosisCoverage(buildHarObservations(har.entries), aggregateOnly,
      correlateHarRequestsToNetlog(har.entries, result.urlRequests, timeContext), false, { timeContext, comparable: true });
    expect(coverage).toMatchObject({ totalAbnormalObjects: 2, explained: 1, unexplained: 1 });
    expect(coverage.unexplainedRequestIds).toEqual([0]);
  });

  it('preserves same-host failures on distinct Sources including Source zero, and uncovered domain errors', () => {
    const fixture = combinedCoverageFixture(7);
    const { result } = parseLog(fixture.netlog);
    const failure = result.connectionFailures[0];
    const observations = buildNetlogObservations({
      ...result, connectionFailures: [failure, { ...failure, requestId: 0 }],
    });
    expect(calculateCombinedDiagnosisCoverage([], observations, []).totalAbnormalObjects).toBe(2);
    const uncovered = buildNetlogObservations({
      ...result, failedDomains: result.failedDomains.map(domain => ({ ...domain, errorCodes: [-105], count: 2 })),
    });
    expect(calculateCombinedDiagnosisCoverage([], uncovered, []).totalAbnormalObjects).toBe(2);
    const incompleteDetails = buildNetlogObservations({
      ...result,
      failedDomains: result.failedDomains.map(domain => ({ ...domain, count: 2 })),
      slowRequests: [request({ id: 8 })],
    });
    // A slow Source cannot stand in for a missing second failure in the summary.
    expect(calculateCombinedDiagnosisCoverage([], incompleteDetails, []).totalAbnormalObjects).toBe(3);
  });

  it('does not cover a second domain failure by repeating Source 7 detail from the parsed entry', () => {
    const fixture = combinedCoverageFixture(7);
    // Both original requests failed; only Source 7's detail is retained.
    fixture.netlog.events[5].params = { net_error: -101 };
    const { result } = parseLog(fixture.netlog);
    expect(result.failedDomains[0].count).toBe(2);
    expect(result.failedDomains[0].errors).toHaveLength(2);
    const first = result.connectionFailures.find(failure => failure.requestId === 7)!;
    const single = buildNetlogObservations({ ...result, connectionFailures: [first] });
    const duplicated = buildNetlogObservations({ ...result, connectionFailures: [first, first] });
    expect(single.filter(item => item.subject.sourceId === 7)).toHaveLength(1);
    expect(duplicated.filter(item => item.subject.sourceId === 7)).toHaveLength(2);
    const original = calculateCombinedDiagnosisCoverage([], single, []);
    const repeated = calculateCombinedDiagnosisCoverage([], duplicated, []);
    expect(original.totalAbnormalObjects).toBe(2);
    expect(repeated).toEqual(original);
  });

  it('does not substitute an unrelated TLS Source for a missing request failure in a domain summary', () => {
    const { netlog } = combinedCoverageFixture(7);
    netlog.events[5].params = { net_error: -101 };
    const { result } = parseLog({
      ...netlog,
      constants: {
        ...netlog.constants,
        logEventTypes: { ...netlog.constants.logEventTypes, SSL_CONNECT: 3 },
        logSourceType: { ...netlog.constants.logSourceType, SSL_CONNECT_JOB: 2 },
      },
      events: [...netlog.events, {
        time: '1200', type: 3, phase: 2, source: { id: 9, type: 2 },
        params: { host: 'api.example.test', net_error: -101 },
      }],
    });
    expect(result.failedDomains[0].count).toBe(2);
    expect(result.sslIssues.map(issue => issue.event.source.id)).toEqual([9]);
    const incomplete = buildNetlogObservations({
      ...result, connectionFailures: result.connectionFailures.filter(failure => failure.requestId === 7),
    });
    expect(calculateCombinedDiagnosisCoverage([], incomplete, []).totalAbnormalObjects).toBe(3);
    expect(calculateCombinedDiagnosisCoverage([], buildNetlogObservations(result), []).totalAbnormalObjects).toBe(3);
  });

  it('keeps duplicate HAR observations ambiguous when checking Source candidates', () => {
    const fixture = combinedCoverageFixture(7);
    const har = parseHar(fixture.har);
    const { result } = parseLog(fixture.netlog);
    const timeContext = buildTimeAlignmentContext(har.entries, result.urlRequests, result.netlogClockContext);
    const harObservations = buildHarObservations(har.entries);
    const coverage = calculateCombinedDiagnosisCoverage(
      [...harObservations, ...harObservations], buildNetlogObservations(result),
      correlateHarRequestsToNetlog(har.entries, result.urlRequests, timeContext),
      false, { timeContext, comparable: true },
    );
    expect(coverage).toMatchObject({ totalAbnormalObjects: 2, explained: 1, unexplained: 1 });
    expect(coverage.unexplainedRequestIds).toEqual([har.entries[0].id]);
    expect(har.entries.find(entry => entry.id === coverage.unexplainedRequestIds[0])?.url)
      .toBe('https://api.example.test/shared');
  });
});
