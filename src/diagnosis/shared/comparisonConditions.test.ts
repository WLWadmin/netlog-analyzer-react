import { parseHar } from '../../harParser';
import { parseLog } from '../../parsers/netlog';
import type { AnalysisResult } from '../../parsers/netlog';
import { buildRelationshipCombinedSummary, COMPARISON_CONDITIONS, hasComparableConditions, type ComparisonConditions } from './comparisonConditions';
import { buildFinalDiagnosisSummary } from './finalSummaryBuilder';
import { generateMaskedReport } from './maskedExport';

const conditions: ComparisonConditions = { device: 'same', network: 'same', target: 'same', steps: 'same', cache: 'same', window: 'same' };
it('allows coverage deduplication only when every comparison condition agrees', () => {
  expect(hasComparableConditions(conditions)).toBe(true);
  expect(hasComparableConditions()).toBe(false);
  expect(hasComparableConditions({})).toBe(false);
  COMPARISON_CONDITIONS.forEach(([key]) => {
    expect(hasComparableConditions({ ...conditions, [key]: 'unknown' })).toBe(false);
    expect(hasComparableConditions({ ...conditions, [key]: 'different' })).toBe(false);
  });
});
const origin = Date.parse('2026-07-12T00:00:00.000Z');
const har = parseHar({ log: { version: '1.2', creator: { name: 'synthetic', version: '1' }, entries: [{
  startedDateTime: new Date(origin + 1000).toISOString(), time: 100,
  _error: 'net::ERR_CONNECTION_RESET',
  request: { method: 'GET', url: 'https://example.test/shared?value=OMIT', headers: [] },
  response: { status: 0, _error: 'net::ERR_CONNECTION_RESET', headers: [], content: {} },
  timings: { send: 1, wait: 98, receive: 1 },
}] } });

function netlog(time: number, path = '/shared', duplicate = false) {
  return parseLog({
    constants: { timeTickOffset: origin, logEventTypes: { URL_REQUEST_START_JOB: 1, REQUEST_ALIVE: 2 }, logSourceType: { URL_REQUEST: 1 } },
    events: [7, ...(duplicate ? [8] : [])].flatMap(id => [
      { time: String(time), type: 2, source: { id, type: 1 }, phase: 1 },
      { time: String(time), type: 1, source: { id, type: 1 }, phase: 1,
        params: { url: `https://example.test${path}`, method: 'GET' } },
      { time: String(time + 100), type: 2, source: { id, type: 1 }, phase: 2, params: { net_error: -101 } },
    ]),
  }).result;
}

it('WP09 wrong-time matching stays a clue even when all manual conditions claim agreement', () => {
  const result = buildRelationshipCombinedSummary(har, netlog(20000), conditions);
  expect(result.cards.length).toBeGreaterThan(0);
  expect(result.cards.every(card => card.confidence === 'low')).toBe(true);
  expect(generateMaskedReport(result.cards)).toContain('超出校准窗口');
  expect(buildFinalDiagnosisSummary(result, 'combined').headline.every(item => item.kind !== 'confirmed')).toBe(true);
  expect(JSON.stringify(result)).not.toContain('value=OMIT');
});

it.each([['/other', false], ['/shared', true]] as const)('WP09 weak or duplicate candidates retain ambiguity for %s', (path, duplicate) => {
  // A proxy-sensitive slow request gives the existing Combined rule a real
  // candidate; the relationship guard must still constrain weak correlation.
  const slow = parseHar({ log: { entries: [{
    startedDateTime: new Date(origin + 1000).toISOString(), time: 4000,
    request: { method: 'GET', url: 'https://example.test/shared', headers: [] },
    response: { status: 200, headers: [], content: {} },
    timings: { send: 1, wait: 3998, receive: 1 },
  }] } });
  const parsed = netlog(20000, path, duplicate);
  const candidate: AnalysisResult = { ...parsed, proxyInfo: { ...parsed.proxyInfo, hasProxy: true },
    proxyEvents: [{ time: 20000, type: 3, typeName: 'PROXY_RESOLUTION_SERVICE',
      source: { id: 7, type: 1, typeName: 'URL_REQUEST' }, phase: 0, phaseName: 'NONE', params: {} }] };
  const result = buildRelationshipCombinedSummary(slow, candidate, conditions);
  expect(result.cards.length).toBeGreaterThan(0);
  expect(result.cards.every(card => card.confidence === 'low')).toBe(true);
  expect(generateMaskedReport(result.cards)).toContain('弱关联、重复候选或未匹配');
  expect(buildFinalDiagnosisSummary(result, 'combined').headline.every(item => item.kind !== 'confirmed')).toBe(true);
});
