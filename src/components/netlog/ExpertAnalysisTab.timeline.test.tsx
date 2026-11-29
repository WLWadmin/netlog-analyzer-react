import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TimelineStateView } from '../../workers/netlogDatasetViews';
import {
  getNetlogEventDetailInWorker,
  getNetlogTimelineStateInWorker,
} from '../../workers/workerClient';
import { DatasetTimelineStateCard } from './ExpertAnalysisTab';

// This test mounts the Dataset timeline card, not the sibling report/baseline
// tabs. Keep their unrelated Ant Design controls out of this focused mock.
jest.mock('./DiagnosisTab', () => () => null);
jest.mock('../shared/BaselineCompareTab', () => () => null);

jest.mock('../../workers/workerClient', () => ({
  getNetlogTimelineStateInWorker: jest.fn(),
  getNetlogEventDetailInWorker: jest.fn(),
}));

jest.mock('recharts', () => ({
  Bar: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  BarChart: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  CartesianGrid: () => null,
  Cell: () => null,
  Legend: () => null,
  ResponsiveContainer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null,
}));

jest.mock('antd', () => {
  const Descriptions = Object.assign(
    ({ children }: { children?: React.ReactNode }) => <dl>{children}</dl>,
    {
      Item: ({ label, children }: { label: React.ReactNode; children?: React.ReactNode }) => (
        <div><dt>{label}</dt><dd>{children}</dd></div>
      ),
    },
  );
  return {
    Alert: ({ message, description }: { message: React.ReactNode; description?: React.ReactNode }) => (
      <div><strong>{message}</strong>{description}</div>
    ),
    Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) => (
      <button onClick={onClick}>{children}</button>
    ),
    Card: ({ children, title }: { children?: React.ReactNode; title?: React.ReactNode }) => (
      <section>{title}{children}</section>
    ),
    Descriptions,
    Modal: ({ children, open }: { children?: React.ReactNode; open?: boolean }) => open ? <div>{children}</div> : null,
    Pagination: () => null,
    Select: ({
      'aria-label': ariaLabel,
      disabled,
      onChange,
      options,
      value,
    }: {
      'aria-label'?: string;
      disabled?: boolean;
      onChange?: (value: number | undefined) => void;
      options?: Array<{ value: number; label: string }>;
      value?: number;
    }) => (
      <select
        aria-label={ariaLabel}
        disabled={disabled}
        value={value ?? ''}
        onChange={event => onChange?.(event.target.value === '' ? undefined : Number(event.target.value))}
      >
        <option value="">全部时间</option>
        {options?.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    ),
    Space: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    Table: ({ dataSource = [] }: { dataSource?: unknown[] }) => <div data-testid="table">{JSON.stringify(dataSource)}</div>,
    Tag: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
    Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    Typography: {
      Text: ({ children, ...props }: React.HTMLAttributes<HTMLSpanElement>) => <span {...props}>{children}</span>,
    },
  };
});

const baseView: TimelineStateView = {
  timeCoverage: { timedEventCount: 1, untimedEventCount: 0 },
  timeRange: { start: 10, end: 10, duration: 0, available: true },
  bucketSizeMs: 1,
  buckets: [{ index: 0, start: 10, end: 10, eventCount: 1, errorCount: 0 }],
  topEventTypes: [],
  topSourceTypes: [],
  sourceActivity: [],
  notableEvents: [],
  selection: { eventCount: 1, errorCount: 0, sourceCount: 0, sourcePage: 1, errorPage: 1 },
  evidenceGaps: [],
};

beforeEach(() => {
  jest.mocked(getNetlogTimelineStateInWorker).mockReset();
  jest.mocked(getNetlogEventDetailInWorker).mockReset();
});

it('不把完全缺失的事件时间展示为 0ms 时间线', async () => {
  const unavailableView: TimelineStateView = {
    ...baseView,
    timeCoverage: { timedEventCount: 0, untimedEventCount: 1 },
    timeRange: { start: 0, end: 0, duration: 0, available: false },
    buckets: [{ index: 0, start: 0, end: 0, eventCount: 0, errorCount: 0 }],
    evidenceGaps: ['所有事件都缺少有效时间，不能绘制 Timeline 或选择时间窗口。'],
  };
  jest.mocked(getNetlogTimelineStateInWorker).mockResolvedValue(unavailableView);

  render(
    <DatasetTimelineStateCard
      analysisId="missing-time"
      onNavigateToSource={jest.fn()}
      onNavigateToSourceChain={jest.fn()}
    />,
  );

  expect(await screen.findByText('无有效时间')).not.toBeNull();
  expect(screen.getByText('当前文件没有可绘制的事件时间')).not.toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.getByLabelText('选择 Timeline 时间窗口')).toBeDisabled();
});

it('提供键盘可达的时间窗口选择，并按选区查询完整索引', async () => {
  jest.mocked(getNetlogTimelineStateInWorker).mockResolvedValue(baseView);

  render(
    <DatasetTimelineStateCard
      analysisId="timeline-selection"
      onNavigateToSource={jest.fn()}
      onNavigateToSourceChain={jest.fn()}
    />,
  );

  const selector = await screen.findByLabelText('选择 Timeline 时间窗口');
  expect(getNetlogTimelineStateInWorker).toHaveBeenCalledTimes(1);
  fireEvent.change(selector, { target: { value: '0' } });

  await waitFor(() => expect(getNetlogTimelineStateInWorker).toHaveBeenCalledWith({
    analysisId: 'timeline-selection',
    sourcePage: 1,
    errorPage: 1,
    range: { start: 10, end: 10, includeEnd: true },
  }));
  expect(screen.getByRole('img').getAttribute('aria-label')).toContain('1 个有时间事件');
});

it('切换 analysisId 后拒绝旧 Timeline 响应', async () => {
  let resolveOld: (value: TimelineStateView) => void = () => {};
  const oldView: TimelineStateView = {
    ...baseView,
    timeCoverage: { timedEventCount: 9, untimedEventCount: 0 },
  };
  const newView: TimelineStateView = {
    ...baseView,
    timeCoverage: { timedEventCount: 2, untimedEventCount: 0 },
  };
  jest.mocked(getNetlogTimelineStateInWorker)
    .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
    .mockResolvedValue(newView);

  const { rerender } = render(
    <DatasetTimelineStateCard
      analysisId="old-analysis"
      onNavigateToSource={jest.fn()}
      onNavigateToSourceChain={jest.fn()}
    />,
  );
  rerender(
    <DatasetTimelineStateCard
      analysisId="new-analysis"
      onNavigateToSource={jest.fn()}
      onNavigateToSourceChain={jest.fn()}
    />,
  );

  await screen.findByText('2');
  await act(async () => resolveOld(oldView));
  expect(screen.queryByText('9')).toBeNull();
});
