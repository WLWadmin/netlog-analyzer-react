import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { parseHar } from '../../harParser';
import type { HarRequestIssue } from '../../diagnosis/shared/harRequestIssue';
import type { HarWaterfallRange } from '../../diagnosis/shared/harWaterfall';
import HarWaterfallCell from './HarWaterfallCell';

jest.mock('antd', () => ({ Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

const issue: HarRequestIssue = {
  label: 'Waiting 慢 70 ms',
  detail: '等待响应阶段耗时偏高。',
  severity: 'warning',
  kind: 'slow',
  phase: 'wait',
  durationMs: 70,
};

function entry(timings: Record<string, number>, time = 100, startedDateTime = '2026-10-28T00:00:00.000Z') {
  return parseHar({ log: { entries: [{
    request: { url: 'https://example.test/', headers: [] },
    response: { status: 200, headers: [], content: {} },
    startedDateTime,
    time,
    timings,
  }] } }).entries[0];
}

function rangeFor(startMs: number): HarWaterfallRange {
  return { minStart: startMs, maxEnd: startMs + 100, span: 100, available: true };
}

it('exposes phases, total, issue and page markers to assistive technology', () => {
  const request = entry({ blocked: 0, dns: 0, connect: 0, ssl: 0, send: 10, wait: 70, receive: 20 });
  const { container } = render(
    <HarWaterfallCell
      entry={request}
      range={rangeFor(request.startMs)}
      issue={issue}
      markers={[{ key: 'page-dcl', label: 'DOMContentLoaded · Example', leftPercent: 50, color: '#2563eb' }]}
    />,
  );

  const graphic = screen.getByRole('img', { name: /请求瀑布图/ });
  expect(graphic).not.toHaveAttribute('tabindex');
  expect(graphic).toHaveAccessibleName(/Send 10 ms；Waiting 70 ms；Download 20 ms/);
  expect(graphic).toHaveAccessibleName(/主要问题：Waiting 慢 70 ms/);
  expect(graphic).toHaveAccessibleName(/页面标记：DOMContentLoaded · Example/);
  // The marker is visual-only because its text is included in the graphic name.
  // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
  expect(container.querySelector('[title="DOMContentLoaded · Example"]')).toHaveAttribute('aria-hidden', 'true');
  expect(container.innerHTML).not.toContain('gradient');
  expect(container.innerHTML).not.toContain('border-radius: 999');
});

it('states when no phase can be positioned instead of inventing a breakdown', () => {
  const request = entry({});
  render(<HarWaterfallCell entry={request} range={rangeFor(request.startMs)} issue={{ ...issue, label: 'Timing 不完整', kind: 'incomplete-timing' }} />);

  expect(screen.getByRole('img')).toHaveAccessibleName(/阶段：未记录可定位阶段/);
});

it('renders an explicit unavailable state when start or total timing is unreliable', () => {
  const request = entry({ send: 0, wait: 100, receive: 0 }, 100, '');
  render(<HarWaterfallCell entry={request} range={{ minStart: 1000, maxEnd: 1100, span: 100, available: true }} issue={issue} />);

  expect(screen.getByRole('img')).toHaveAccessibleName('当前范围无法绘制请求瀑布图：请求时间范围不可用、跨度为零，或请求不在所选区间内');
  expect(screen.getByText('不可绘制')).toBeInTheDocument();
});
