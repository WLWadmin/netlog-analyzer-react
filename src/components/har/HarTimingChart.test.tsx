import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { parseHar } from '../../harParser';
import HarTimingChart from './HarTimingChart';

jest.mock('antd', () => ({ Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

function entry(timings: Record<string, number>, time?: number) {
  return parseHar({ log: { entries: [{
    request: { url: 'https://example.test/', headers: [] }, response: { status: 200, headers: [], content: {} },
    ...(time === undefined ? {} : { time }), timings,
  }] } }).entries[0];
}

it('shows exact missing paths and avoids a distributed-time or normality claim', () => {
  render(<HarTimingChart entry={entry({}, 100)} />);
  expect(screen.getByRole('note')).toHaveTextContent('$.log.entries[0].timings.send：缺失');
  expect(screen.getByRole('note')).toHaveTextContent('$.log.entries[0].timings.wait：缺失');
  expect(screen.getByRole('note')).toHaveTextContent('$.log.entries[0].timings.receive：缺失');
  expect(screen.queryByText(/各阶段耗时较分散/)).not.toBeInTheDocument();
});

it('keeps known durations visible but suppresses bars whose predecessor is missing', () => {
  render(<HarTimingChart entry={entry({ wait: 50, receive: 50 }, 100)} />);
  expect(screen.getAllByText('50 ms')).toHaveLength(2);
  expect(screen.getByRole('group', { name: /Waiting for response：50 ms/ })).toHaveAccessibleName(/缺少前置阶段，未绘制推算位置/);
  expect(screen.getByRole('group', { name: /Content Download：50 ms/ })).toHaveAccessibleName(/缺少前置阶段，未绘制推算位置/);
  expect(screen.getAllByText('位置不可推算')).toHaveLength(2);
});

it('shows recorded zeros without a missing-phase warning and flags missing totals', () => {
  const { rerender } = render(<HarTimingChart entry={entry({ send: 0, wait: 0, receive: 0 }, 0)} />);
  expect(screen.getByRole('region', { name: 'HAR 请求 Timing 明细' })).toBeInTheDocument();
  expect(screen.queryByRole('note')).not.toBeInTheDocument();
  expect(screen.queryByText('HAR 未记录可展示的 Timing 阶段。')).not.toBeInTheDocument();
  rerender(<HarTimingChart entry={entry({ send: 0, wait: 0, receive: 0 })} />);
  expect(screen.getByRole('note')).toHaveTextContent('$.log.entries[0].time：缺失');
});

it('keeps contradictory durations visible without bars or a request-start position', () => {
  render(<HarTimingChart entry={entry({ send: 0, wait: 8000, receive: 0 }, 1)} />);
  expect(screen.getByRole('note')).toHaveTextContent('Timing 数据矛盾');
  expect(screen.getByRole('note')).toHaveTextContent('$.log.entries[0].timings');
  expect(screen.getAllByText('8.00 s')).toHaveLength(2);
  expect(screen.getByRole('group', { name: /Waiting for response：8.00 s/ })).toHaveAccessibleName(/未绘制推算位置/);
  expect(screen.queryByText(/主要耗时/)).not.toBeInTheDocument();
});

it('gives every recorded and missing phase a text alternative without extra tab stops', () => {
  render(<HarTimingChart entry={entry({ send: 10, wait: 70, receive: 20 }, 100)} />);
  expect(screen.getByRole('group', { name: /Request sent：10 ms。发送请求/ })).not.toHaveAttribute('tabindex');
  expect(screen.getByRole('group', { name: /Waiting for response：70 ms/ })).toHaveAccessibleName(/不能单独确认服务端内部瓶颈/);
  expect(screen.getByRole('group', { name: /DNS Lookup：未记录。域名解析/ })).not.toHaveAttribute('tabindex');
  expect(screen.getByText(/Server-Timing/)).toHaveTextContent('不会和浏览器侧 Timing 合并到同一张图');
});

it('labels connect as unsplit when ssl attribution is unavailable', () => {
  render(<HarTimingChart entry={entry({ blocked: 0, dns: 0, connect: 50, send: 0, wait: 10, receive: 0 }, 60)} />);
  expect(screen.getByRole('group', { name: /Initial connection \(unsplit\)：50 ms/ }))
    .toHaveAccessibleName(/连接耗时无法拆分为 TCP 与 TLS/);
  expect(screen.getByText(/主要耗时/)).toHaveTextContent('Initial connection (unsplit) 50 ms');
});
