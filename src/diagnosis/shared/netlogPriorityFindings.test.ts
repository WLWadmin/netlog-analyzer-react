import { buildFinalDiagnosisSummary } from './finalSummaryBuilder';
import { getNetlogPriorityFindings, groupNetlogFindings } from './netlogPriorityFindings';
import type { DiagnosticCard } from './types';

const slow = (id: number): DiagnosticCard => ({
  id: `netlog-lifecycle-${id}`, source: 'netlog', category: 'performance', severity: 'info', confidence: 'medium',
  title: '请求生命周期：主要耗时阶段待确认', conclusion: '已记录阶段不足以解释总耗时，无法判断主要耗时阶段。',
  scope: { type: 'single-request', summary: '影响 1 个请求', affectedRequestCount: 1 },
  evidence: [{ label: 'URL', value: `request-${id}`, source: 'netlog' },
    { label: '总耗时', value: `${id}ms`, source: 'netlog', requestIds: [id] }],
  relatedRequestIds: [id], actions: [],
});
const summarize = (cards: DiagnosticCard[]) => buildFinalDiagnosisSummary({
  cards, overallSeverity: 'warning', quality: { source: 'netlog', isDiagnosable: true, issues: [] },
}, 'netlog');
const failure: DiagnosticCard = {
  ...slow(1), id: 'netlog-proxy-request-1', category: 'proxy', severity: 'warning',
  title: '请求记录代理路径失败', conclusion: '请求记录代理选择及终态错误，原因仍需核验。',
  evidence: [{ label: '代理选择', value: 'PROXY proxy.example.test:8080', source: 'netlog', eventIds: ['1'] },
    { label: '请求终态错误', value: 'ERR_PROXY_CONNECTION_FAILED (-130)', source: 'netlog', requestIds: [1], eventIds: ['2'] }],
};

it('groups 767 unknown-stage observations, deduplicates IDs, and uses only the verified slowest representative evidence', () => {
  const cards = Array.from({ length: 767 }, (_, i) => slow(i + 1));
  cards.push({ ...slow(767), id: 'netlog-lifecycle-duplicate' });
  const summary = summarize(cards);
  const result = getNetlogPriorityFindings(summary, cards.map((_, i) => ({ id: i + 1, duration: i + 1 })));
  expect(result).toHaveLength(1);
  expect(result[0].affectedRequestIds).toHaveLength(767);
  expect(result[0].representativeRequestId).toBe(767);
  expect(result[0].conclusion.relatedCardIds[0]).toBe('netlog-lifecycle-767');
  expect(result[0].conclusion.keyEvidence[0].value).toBe('request-767');
  expect(result[0].conclusion.kind).toBe('symptom-only');
  expect(result[0].conclusion.reason).not.toMatch(/代理导致|服务器导致/);
  const groups = groupNetlogFindings(summary, 'netlog-lifecycle-767');
  expect(groups).toHaveLength(1);
  expect(groups[0].impact).toBe('767 个已关联请求 · 768 条同类记录');
  expect(groups[0].cards[0].id).toBe('netlog-lifecycle-767');
  expect(groups[0].cards[0]).toBe(summary.expertCards.find(card => card.id === 'netlog-lifecycle-767'));
});

it('prioritizes same-request terminal failure and retains a distinct aggregate slow symptom', () => {
  const result = getNetlogPriorityFindings(summarize([failure, ...Array.from({ length: 15 }, (_, i) => slow(i + 1))]),
    Array.from({ length: 15 }, (_, i) => ({ id: i + 1, duration: i + 1 })));
  expect(result[0].conclusion.relatedCardIds).toContain(failure.id);
  expect(result.some(item => item.conclusion.id === 'final-netlog-unknown-stage-slow-requests')).toBe(true);
  expect(result.length).toBeLessThanOrEqual(3);
});

it('keeps every evidence card in an existing multi-card finding', () => {
  const summary = summarize([slow(1), slow(2)]);
  const [finding] = summary.headline;
  const groups = groupNetlogFindings({
    ...summary,
    headline: [{ ...finding, relatedCardIds: ['netlog-lifecycle-1', 'netlog-lifecycle-2'] }],
    rootCauseClusters: [],
  });
  expect(groups).toHaveLength(1);
  expect(groups[0].cards.map(card => card.id)).toEqual(['netlog-lifecycle-1', 'netlog-lifecycle-2']);
  expect(groups[0].impact).toBe('2 个已关联请求 · 2 条同类记录');
});

it('does not treat proxy configuration or an error without same-request terminal evidence as a terminal cause', () => {
  const proxy: DiagnosticCard = { ...failure, id: 'netlog-proxy-decision-0', title: '代理决策链路',
    conclusion: '当前存在代理配置', relatedRequestIds: [], evidence: [{ label: '代理模式', value: 'fixed_servers', source: 'netlog' }] };
  const overlap: DiagnosticCard = { ...failure, id: 'overlap', category: 'connect', title: '候选线索',
    evidence: [{ label: '连接错误', value: 'ERR_CONNECTION_RESET', source: 'netlog', eventIds: ['4'] }] };
  const result = getNetlogPriorityFindings(summarize([proxy, overlap, slow(1)]), [{ id: 1, duration: 5000 }]);
  expect(result.every(item => item.conclusion.id !== 'final-netlog-netlog-proxy-decision-0')).toBe(true);
  expect(result.every(item => !/代理导致|已确认根因/.test(item.conclusion.problem))).toBe(true);
});

it('keeps a slow finding without inventing a slowest request when duration is unavailable', () => {
  const result = getNetlogPriorityFindings(summarize([slow(4), slow(5)]), [{ id: 4 }, { id: 5 }]);
  expect(result[0].affectedRequestIds).toEqual([4, 5]);
  expect(result[0].representativeRequestId).toBeUndefined();
});

it('does not let quality context displace a measured slow symptom', () => {
  const quality: DiagnosticCard = { ...slow(20), id: 'quality', category: 'quality', severity: 'critical',
    title: '采集质量受限', conclusion: '部分事件不可用', relatedRequestIds: [],
    evidence: [{ label: '质量', value: '部分事件不可用', source: 'netlog' }] };
  const result = getNetlogPriorityFindings(summarize([quality, slow(1)]), [{ id: 1, duration: 4000 }]);
  expect(result).toHaveLength(1);
  expect(result[0].conclusion.id).toBe('final-netlog-unknown-stage-slow-requests');
});
