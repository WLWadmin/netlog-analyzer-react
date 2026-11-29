import { withComparisonConditions, type ComparisonConditions } from '../../diagnosis/shared/comparisonConditions';
import type { DiagnosisSummary } from '../../diagnosis/shared';

const summary: DiagnosisSummary = {
  quality: { source: 'combined', isDiagnosable: true, issues: [] }, overallSeverity: 'warning',
  cards: [{ id: 'fact', source: 'combined', category: 'dns', severity: 'warning', confidence: 'medium',
    title: '仅供复核', conclusion: '保留证据', scope: { type: 'unknown', summary: '未知' },
    evidence: [{ label: '原 ID', value: '7', source: 'netlog', sourceIds: [7] }], actions: [] }],
};

it.each([{}, { network: 'different' }] as ComparisonConditions[])('unknown or different conditions lower confidence without replacing evidence', conditions => {
  const result = withComparisonConditions(summary, conditions);
  expect(result.cards[0].confidence).toBe('low');
  expect(result.cards[0].evidence).toBe(summary.cards[0].evidence);
  expect(result.cards[0].limitations?.join(' ')).toMatch(/差异.*线索/);
  expect(summary.cards[0].confidence).toBe('medium');
});

it('manual agreement never upgrades confidence', () => {
  const result = withComparisonConditions(summary, { device: 'same', network: 'same', target: 'same', steps: 'same', cache: 'same', window: 'same' });
  expect(result.cards[0].confidence).toBe('medium');
  expect(result.cards[0].limitations).toContain('人工声明不验证采集条件；差异本身不等于根因。');
});
