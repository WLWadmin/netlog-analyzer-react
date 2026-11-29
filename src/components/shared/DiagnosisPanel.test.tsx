import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import DiagnosisPanel from './DiagnosisPanel';
import type { DiagnosisSummary } from '../../diagnosis/shared/types';

const emptySummary: DiagnosisSummary = {
  cards: [],
  overallSeverity: 'info',
  quality: {
    source: 'netlog',
    isDiagnosable: false,
    dataIncomplete: true,
    issues: [{
      type: 'incomplete_capture',
      severity: 'warning',
      message: '采集不完整',
    }],
  },
};

describe('DiagnosisPanel async states', () => {
  it('announces loading without inventing measurable progress', () => {
    render(<DiagnosisPanel loading />);

    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(status).toHaveTextContent('正在分析诊断');
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('distinguishes a missing result from an empty diagnosis', () => {
    render(<DiagnosisPanel />);

    expect(screen.getByText('尚未生成诊断结果')).not.toBeNull();
    expect(screen.queryByText('当前范围未检测到明显问题')).toBeNull();
  });

  it('announces loading completion and preserves quality limits for an empty diagnosis', () => {
    const { rerender } = render(<DiagnosisPanel loading />);
    const loadingStatus = screen.getByRole('status');

    rerender(<DiagnosisPanel summary={emptySummary} />);

    const completedStatus = screen.getByRole('status');
    expect(completedStatus).toBe(loadingStatus);
    expect(completedStatus).toHaveTextContent('当前范围未检测到明显问题');
    expect(screen.getByText('当前范围未检测到明显问题')).not.toBeNull();
    expect(screen.getByText(/不代表网络绝对正常/)).not.toBeNull();
    expect(screen.getByText('采集不完整')).not.toBeNull();
  });

  it('can suppress navigation for evidence owned by detached comparison samples', () => {
    render(
      <DiagnosisPanel
        showEvidenceNavigation={false}
        summary={{
          cards: [{
            id: 'comparison-card',
            source: 'netlog',
            category: 'performance',
            severity: 'warning',
            confidence: 'medium',
            title: '异常样本变慢',
            conclusion: '差异需要回到两侧样本事实复核。',
            scope: { type: 'single-request', summary: '一个共同请求' },
            evidence: [],
            actions: [],
            relatedRequestIds: [20],
          }],
          quality: { source: 'netlog', isDiagnosable: true, issues: [] },
          overallSeverity: 'warning',
        }}
      />,
    );

    expect(screen.queryByRole('button', { name: /查看 NetLog 请求/ })).toBeNull();
    expect(screen.getByText(/异常样本变慢/)).not.toBeNull();
  });
});
