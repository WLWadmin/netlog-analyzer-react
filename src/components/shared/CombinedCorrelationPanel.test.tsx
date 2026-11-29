import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { RequestCorrelation } from '../../diagnosis/shared/requestCorrelation';
import type { TimeAlignmentContext } from '../../diagnosis/shared/timeAlignment';
import CombinedCorrelationPanel, { correlationPresentation } from './CombinedCorrelationPanel';

const correlations: RequestCorrelation[] = [{
  harRequestId: 7,
  netlogSourceIds: [42],
  primaryNetlogSourceId: 42,
  candidateCount: 1,
  level: 'same-origin-path-method',
  score: 0.9,
  reasons: ['origin + pathname + method 一致，query value 未参与关联'],
  conflicts: ['时间窗口未校准'],
  safeKey: 'GET https://api.example.test/v1/items',
}];

const disabledTimeContext: TimeAlignmentContext = {
  enabled: false,
  reason: 'NetLog time origin 未明确，禁用时间窗口对齐以避免误关联',
  clockKind: 'relative-only',
  confidence: 'none',
};

describe('CombinedCorrelationPanel', () => {
  it('shows correlation boundaries and opens each source independently', () => {
    const onOpenHarRequest = jest.fn();
    const onOpenNetlogRequest = jest.fn();
    render(
      <CombinedCorrelationPanel
        correlations={correlations}
        timeContext={disabledTimeContext}
        onOpenHarRequest={onOpenHarRequest}
        onOpenNetlogRequest={onOpenNetlogRequest}
      />,
    );

    fireEvent.click(screen.getByText(/关联审计/));

    expect(screen.getByText('未启用时间窗口校准')).not.toBeNull();
    expect(screen.getByText(/时间重叠都不等同于因果关系/)).not.toBeNull();
    expect(screen.getByText(/时间窗口未校准/)).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '查看 HAR 请求 7' }));
    fireEvent.click(screen.getByRole('button', { name: '查看 NetLog 请求 42' }));

    expect(onOpenHarRequest).toHaveBeenCalledWith(7);
    expect(onOpenNetlogRequest).toHaveBeenCalledWith(42);
  });

  it('keeps an unmatched HAR request reviewable without inventing a NetLog target', () => {
    render(
      <CombinedCorrelationPanel
        correlations={[{
          ...correlations[0],
          netlogSourceIds: [],
          primaryNetlogSourceId: undefined,
          candidateCount: 0,
          level: 'none',
          score: 0,
          reasons: [],
          conflicts: ['没有找到可关联的 NetLog URL_REQUEST'],
        }]}
        timeContext={disabledTimeContext}
        onOpenHarRequest={jest.fn()}
        onOpenNetlogRequest={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByText(/关联审计/));

    expect(screen.getByRole('button', { name: '查看 HAR 请求 7' })).toBeEnabled();
    expect(screen.getByRole('button', {
      name: 'HAR 请求 7 没有可回查的 NetLog 请求',
    })).toBeDisabled();
  });

  it('downgrades a path match when verified time alignment shows it outside the window', () => {
    const enabledTimeContext: TimeAlignmentContext = {
      enabled: true,
      reason: 'NetLog time origin 已验证',
      windowMs: 5000,
      clockKind: 'time-tick-offset',
      confidence: 'verified',
      originMs: 1_700_000_000_000,
    };
    const correlation = {
      ...correlations[0],
      timeDeltaMs: 8000,
      conflicts: [],
    };

    expect(correlationPresentation(correlation, enabledTimeContext)).toMatchObject({
      label: '匹配但时间超窗',
      bucket: 'supporting',
    });

    render(
      <CombinedCorrelationPanel
        correlations={[correlation]}
        timeContext={enabledTimeContext}
        onOpenHarRequest={jest.fn()}
        onOpenNetlogRequest={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByText(/关联审计/));

    expect(screen.getByText('匹配但时间超窗')).not.toBeNull();
    expect(screen.getByText('时间差 8000ms / 窗口 5000ms')).not.toBeNull();
    expect(screen.queryByText(/时间窗口未校准/)).toBeNull();
  });
});
