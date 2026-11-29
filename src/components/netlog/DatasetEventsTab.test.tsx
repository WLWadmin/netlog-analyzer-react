import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import DatasetEventsTab from './DatasetEventsTab';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';
import { getNetlogEventDetailInWorker, queryNetlogEventsInWorker } from '../../workers/workerClient';
import { queryNetlogEvents, type NetlogEventRow, type QueryNetlogEventsResult } from '../../workers/netlogDatasetQuery';
import type { CompactEventIndex } from '../../workers/netlogDatasetIndexer';
import { bindFileIdentity } from '../../contexts/fileIdentity';

jest.mock('../../workers/workerClient', () => ({
  queryNetlogEventsInWorker: jest.fn(),
  getNetlogEventDetailInWorker: jest.fn(),
}));
jest.mock('../shared/WorkbenchDetail', () => ({
  __esModule: true,
  default: ({ children, open, onClose }: { children: React.ReactNode; open: boolean; onClose(): void }) =>
    open ? <div><button onClick={onClose}>关闭详情</button>{children}</div> : null,
}));
jest.mock('antd', () => ({
  Alert: ({ title, message, description }: { title?: React.ReactNode; message?: React.ReactNode; description?: React.ReactNode }) => (
    <div role="alert">{title ?? message}{description}</div>
  ),
  Card: ({ children, extra }: { children: React.ReactNode; extra: React.ReactNode }) => <div>{extra}{children}</div>,
  Space: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Button: ({ children, onClick }: { children: React.ReactNode; onClick(): void }) => <button onClick={onClick}>{children}</button>,
  Input: Object.assign(
    ({ value, onChange, placeholder }: React.InputHTMLAttributes<HTMLInputElement>) => <input value={value} onChange={onChange} placeholder={placeholder} />,
    { Search: ({ value, onChange }: React.InputHTMLAttributes<HTMLInputElement>) => <input aria-label="搜索" value={value} onChange={onChange} /> },
  ),
  Table: ({ dataSource, columns }: { dataSource: NetlogEventRow[]; columns: Array<{ title: string; render?: (value: undefined, row: NetlogEventRow) => React.ReactNode }> }) => <div>{dataSource.map(row => <div key={row.eventId}>event#{row.eventId}<span>{columns.find(column => column.title === 'Phase')?.render?.(undefined, row)}</span>{columns.find(column => column.title === 'Detail')?.render?.(undefined, row)}</div>)}</div>,
  Tag: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  Modal: ({ children, open, onCancel }: { children: React.ReactNode; open: boolean; onCancel(): void }) => open ? <div><button onClick={onCancel}>关闭详情</button>{children}</div> : null,
  message: { error: jest.fn() },
}));

it('filters official numeric phases, displays Dataset names and opens the original END detail', async () => {
  sessionStorage.clear();
  const index: CompactEventIndex = {
    count: 3, time: [10, 20, 30], typeId: [2, 2, 2],
    sourceId: [7, 7, 7], sourceTypeId: [1, 1, 1], phase: [0, 1, 2],
    flags: [0, 0, 0], byteStart: [0, 10, 20], byteEnd: [10, 20, 30],
  };
  const query = jest.mocked(queryNetlogEventsInWorker);
  query.mockReset();
  query.mockImplementation(async request => queryNetlogEvents(index, request));
  const detail = jest.mocked(getNetlogEventDetailInWorker);
  detail.mockReset();
  detail.mockResolvedValue({ phase: 2, marker: 'original-END-evidence' });
  render(<NavigationProvider><DatasetEventsTab analysisId="official-phase" /></NavigationProvider>);
  await screen.findByText('PHASE_NONE (0)');
  expect(screen.getByText('PHASE_BEGIN (1)')).not.toBeNull();
  expect(screen.getByText('PHASE_END (2)')).not.toBeNull();
  for (const [phase, name] of [[0, 'PHASE_NONE'], [1, 'PHASE_BEGIN'], [2, 'PHASE_END']] as const) {
    fireEvent.change(screen.getByPlaceholderText('phase'), { target: { value: String(phase) } });
    await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ phase }), expect.objectContaining({ signal: expect.any(AbortSignal) })));
    await waitFor(() => expect(screen.getAllByText(/PHASE_(NONE|BEGIN|END) \(\d\)/)).toHaveLength(1));
    expect(screen.getByText(`${name} (${phase})`)).not.toBeNull();
  }
  fireEvent.click(screen.getByText('查看'));
  await waitFor(() => expect(detail).toHaveBeenCalledWith({ analysisId: 'official-phase', eventId: 2 }));
  await screen.findByText(/original-END-evidence/);
  expect(screen.getByText(/"phase": 2/)).not.toBeNull();
});

function EvidenceJump() {
  const { navigateTo } = useNavigation();
  return <button onClick={() => navigateTo({
    tab: 'expert', fileType: 'netlog', filters: { sourceId: '7' },
  })}>请求结束证据</button>;
}

function ExactJump() {
  const { navigateTo } = useNavigation();
  return <button onClick={() => navigateTo({
    tab: 'expert', fileType: 'netlog', scrollTo: { type: 'event', id: 1 },
  })}>精确事件</button>;
}

it('keeps the wall-time basis and exits exact lookup on ordinary filter edits', async () => {
  const index: CompactEventIndex = {
    count: 2, timeTickOffset: 1741095022562, time: [10, 20], typeId: [2, 2],
    sourceId: [7, 8], sourceTypeId: [1, 1], phase: [1, 2], flags: [0, 0],
    byteStart: [0, 10], byteEnd: [10, 20],
  };
  const query = jest.mocked(queryNetlogEventsInWorker);
  query.mockReset();
  query.mockImplementation(async request => queryNetlogEvents(index, request));
  jest.mocked(getNetlogEventDetailInWorker).mockResolvedValue({ marker: 'exact-event' });
  render(<NavigationProvider><ExactJump /><DatasetEventsTab analysisId="exact-edit" /></NavigationProvider>);
  await screen.findByText('event#1');
  const ordinary = await query.mock.results[0].value as QueryNetlogEventsResult;
  fireEvent.click(screen.getByText('精确事件'));
  await screen.findByText(/exact-event/);
  await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ eventId: 1 }), expect.anything()));
  const exact = await query.mock.results[query.mock.results.length - 1].value as QueryNetlogEventsResult;
  expect(exact.timeTickOffset).toBe(ordinary.timeTickOffset);
  expect(exact.rows[0].time).toBe(ordinary.rows[1].time);
  fireEvent.click(screen.getByText('关闭详情'));
  fireEvent.change(screen.getByPlaceholderText('sourceId'), { target: { value: '7' } });
  await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: 7, eventId: undefined }), expect.anything()));
  await waitFor(() => expect(screen.queryByText('event#1')).toBeNull());
  expect(screen.getByText('event#0')).toBeInTheDocument();
});

it('distinguishes partial zero hits, cancellation, failure and the new file response', async () => {
  const query = jest.mocked(queryNetlogEventsInWorker);
  query.mockReset();
  query.mockResolvedValueOnce({ analysisId: 'A', page: 1, pageSize: 100, total: 0, rows: [],
    state: 'partial', scanned: 1, hasMoreMatchesUnknown: true,
    coverage: { originalRecords: { state: 'unknown' }, reliableRecords: 1, quarantinedRecords: 0,
      excludedRecords: { state: 'unknown' }, scanComplete: false, diagnosticFieldsInvalid: false } });
  const { rerender } = render(<NavigationProvider><DatasetEventsTab analysisId="A" /></NavigationProvider>);
  await screen.findByText(/部分结果：扫描受限/);
  expect(screen.getByText(/已扫描范围零命中/)).not.toBeNull();
  expect(screen.getByText(/原始记录分母：未知/)).not.toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('文件覆盖范围');
  expect(screen.getByRole('alert')).toHaveTextContent('部分结果：扫描受限');
  let completeOld: (result: QueryNetlogEventsResult) => void = () => {};
  query.mockImplementationOnce(() => new Promise(resolve => { completeOld = resolve; }));
  fireEvent.change(screen.getByPlaceholderText('sourceId'), { target: { value: '7' } });
  await screen.findByText('取消查询');
  const signal = query.mock.calls[query.mock.calls.length - 1][1]?.signal;
  fireEvent.click(screen.getByText('取消查询'));
  expect(signal?.aborted).toBe(true);
  expect(screen.getByText(/查询已取消/)).not.toBeNull();
  query.mockRejectedValueOnce(new Error('failed'));
  fireEvent.change(screen.getByPlaceholderText('sourceId'), { target: { value: '8' } });
  await screen.findByText(/查询失败/);
  query.mockResolvedValue({ analysisId: 'B', page: 1, pageSize: 100, total: 0, rows: [] });
  rerender(<NavigationProvider><DatasetEventsTab analysisId="B" /></NavigationProvider>);
  await screen.findByText('查询完成（当前索引范围）');
  await act(async () => completeOld({ analysisId: 'A', page: 1, pageSize: 100, total: 1,
    rows: [{ eventId: 777, sourceId: 7, typeId: 1, typeName: 'OLD_EVENT', sourceTypeId: 1,
      sourceTypeName: 'URL_REQUEST', phase: 0, phaseName: 'NONE', time: 1, hasError: true, byteStart: 0, byteEnd: 1 }] }));
  expect(screen.queryByText('event#777')).toBeNull();
});

it('rejects old query and detail responses when only the file revision changes', async () => {
  sessionStorage.clear();
  const oldOwner = {}, newOwner = {};
  bindFileIdentity(oldOwner, { fileKey: 'same-file', fileRevision: 1 });
  bindFileIdentity(newOwner, { fileKey: 'same-file', fileRevision: 2 });
  const index: CompactEventIndex = {
    count: 1, time: [10], typeId: [2], sourceId: [7], sourceTypeId: [1],
    phase: [0], flags: [0], byteStart: [0], byteEnd: [10],
  };
  const current = queryNetlogEvents(index, { analysisId: 'same-dataset' });
  const query = jest.mocked(queryNetlogEventsInWorker);
  query.mockReset();
  query.mockResolvedValue(current);
  const detail = jest.mocked(getNetlogEventDetailInWorker);
  let finishDetail: (value: unknown) => void = () => {};
  detail.mockImplementationOnce(() => new Promise(resolve => { finishDetail = resolve; }));
  const { rerender } = render(<NavigationProvider><DatasetEventsTab analysisId="same-dataset" result={oldOwner} /></NavigationProvider>);
  await screen.findByText('event#0');
  fireEvent.click(screen.getByText('查看'));
  let finishQuery: (value: QueryNetlogEventsResult) => void = () => {};
  query.mockImplementationOnce(() => new Promise(resolve => { finishQuery = resolve; }));
  fireEvent.change(screen.getByPlaceholderText('sourceId'), { target: { value: '7' } });
  const oldSignal = query.mock.calls[query.mock.calls.length - 1][1]?.signal;
  rerender(<NavigationProvider><DatasetEventsTab analysisId="same-dataset" result={newOwner} /></NavigationProvider>);
  await screen.findByText('查询完成（当前索引范围）');
  expect(oldSignal?.aborted).toBe(true);
  await act(async () => {
    finishQuery({ ...current, rows: [{ ...current.rows[0], eventId: 777 }] });
    finishDetail({ marker: 'obsolete-revision' });
  });
  expect(screen.queryByText('event#777')).toBeNull();
  expect(screen.queryByText(/obsolete-revision/)).toBeNull();
  expect(screen.getByText('event#0')).not.toBeNull();
});

it('clears stale error and time filters on a source jump and rejects the older response', async () => {
  localStorage.clear();
  let resolveOld: (value: QueryNetlogEventsResult) => void = () => {};
  const query = jest.mocked(queryNetlogEventsInWorker);
  const empty: QueryNetlogEventsResult = { analysisId: 'dataset-navigation', page: 1, pageSize: 100, total: 0, rows: [] };
  query.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  query.mockResolvedValue(empty);
  render(<NavigationProvider><EvidenceJump /><DatasetEventsTab analysisId="dataset-navigation" /></NavigationProvider>);
  fireEvent.click(screen.getByText('仅错误事件'));
  fireEvent.change(screen.getByPlaceholderText('typeName'), { target: { value: 'OLD_EVENT' } });
  fireEvent.change(screen.getByPlaceholderText('startTime'), { target: { value: '1000' } });
  fireEvent.change(screen.getByPlaceholderText('endTime'), { target: { value: '2000' } });
  await waitFor(() => expect(query).toHaveBeenCalledWith(expect.objectContaining({ errorOnly: true, startTime: 1000 }), expect.objectContaining({ signal: expect.any(AbortSignal) })));
  fireEvent.click(screen.getByText('请求结束证据'));
  await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({
    sourceId: 7, errorOnly: false, typeName: undefined, startTime: undefined, endTime: undefined,
  }), expect.objectContaining({ signal: expect.any(AbortSignal) })));
  await act(async () => resolveOld({
    ...empty, total: 1, rows: [{ eventId: 999, sourceId: 9, typeId: 1, typeName: 'OLD_EVENT',
      sourceTypeId: 1, sourceTypeName: 'URL_REQUEST', phase: 0, phaseName: 'NONE', time: 1000, hasError: true, byteStart: 0, byteEnd: 1 }],
  }));
  expect(screen.queryByText('event#999')).toBeNull();
});

it('ignores legacy diagnostic storage and keeps filters only in the current page', async () => {
  const owner = {};
  sessionStorage.setItem('netlog-dataset-events-filters:page-only', '{"searchTextFilter":"legacy synthetic","errorOnly":true}');
  const read = jest.spyOn(Storage.prototype, 'getItem');
  const write = jest.spyOn(Storage.prototype, 'setItem');
  const query = jest.mocked(queryNetlogEventsInWorker);
  query.mockResolvedValue({ analysisId: 'page-only', page: 1, pageSize: 100, rows: [], total: 0 });
  const tree = (visible: boolean) => <NavigationProvider>{visible && <DatasetEventsTab analysisId="page-only" result={owner} />}</NavigationProvider>;
  const view = render(tree(true));
  await screen.findByText('查询完成（当前索引范围）');
  expect(screen.getByLabelText('搜索')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('搜索'), { target: { value: 'page query' } });
  await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ searchText: 'page query' }), expect.anything()));
  view.rerender(tree(false));
  view.rerender(tree(true));
  expect(screen.getByLabelText('搜索')).toHaveValue('page query');
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  view.unmount();
  render(tree(true));
  expect(screen.getByLabelText('搜索')).toHaveValue('');
  read.mockRestore();
  write.mockRestore();
  sessionStorage.clear();
});

it('opens the exact quality event, supports repeat jumps and rejects stale detail responses', async () => {
  localStorage.clear();
  const query = jest.mocked(queryNetlogEventsInWorker);
  query.mockResolvedValue({ analysisId: 'quality', page: 1, pageSize: 100, total: 0, rows: [] });
  const detail = jest.mocked(getNetlogEventDetailInWorker);
  detail.mockReset();
  let resolveOld: (value: unknown) => void = () => {};
  detail.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  detail.mockResolvedValue({ qualityMarker: 'latest-detail' });
  function QualityJump() {
    const { navigateTo } = useNavigation();
    return <button onClick={() => navigateTo({
      tab: 'expert', fileType: 'netlog', filters: { sourceId: '7' }, scrollTo: { type: 'event', id: '42' },
    })}>校验事件</button>;
  }
  render(<NavigationProvider><QualityJump /><DatasetEventsTab analysisId="quality" /></NavigationProvider>);
  fireEvent.click(screen.getByText('校验事件'));
  await waitFor(() => expect(detail).toHaveBeenCalledWith({ analysisId: 'quality', eventId: 42 }));
  fireEvent.click(screen.getByText('校验事件'));
  await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(/latest-detail/)).not.toBeNull();
  await act(async () => resolveOld({ qualityMarker: 'stale-detail' }));
  expect(screen.queryByText(/stale-detail/)).toBeNull();
});

it('opens an exact event when navigation contains scrollTo without filters', async () => {
  localStorage.clear();
  jest.mocked(queryNetlogEventsInWorker).mockResolvedValue({
    analysisId: 'scroll-only', page: 1, pageSize: 100, total: 0, rows: [],
  });
  const detail = jest.mocked(getNetlogEventDetailInWorker);
  detail.mockReset();
  detail.mockResolvedValue({ marker: 'scroll-only-detail' });
  function ScrollOnlyJump() {
    const { navigateTo } = useNavigation();
    return <button onClick={() => navigateTo({
      tab: 'expert', fileType: 'netlog', scrollTo: { type: 'event', id: 42 },
    })}>仅定位事件</button>;
  }
  render(<NavigationProvider><ScrollOnlyJump /><DatasetEventsTab analysisId="scroll-only" /></NavigationProvider>);
  fireEvent.click(screen.getByText('仅定位事件'));
  await waitFor(() => expect(detail).toHaveBeenCalledWith({ analysisId: 'scroll-only', eventId: 42 }));
  expect(await screen.findByText(/scroll-only-detail/)).not.toBeNull();
});

it('rejects a pending manual detail when a quality jump opens a newer event', async () => {
  localStorage.clear();
  jest.mocked(queryNetlogEventsInWorker).mockResolvedValue({
    analysisId: 'race', page: 1, pageSize: 100, total: 1,
    rows: [{ eventId: 1, sourceId: 7, typeId: 1, typeName: 'URL_REQUEST',
      sourceTypeId: 1, sourceTypeName: 'URL_REQUEST', phase: 0, phaseName: 'NONE', time: 1, hasError: false, byteStart: 0, byteEnd: 1 }],
  });
  const detail = jest.mocked(getNetlogEventDetailInWorker);
  detail.mockReset();
  let resolveOld: (value: unknown) => void = () => {};
  detail.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  detail.mockResolvedValue({ marker: 'new-quality-event' });
  function Jump() {
    const { navigateTo } = useNavigation();
    return <button onClick={() => navigateTo({
      tab: 'expert', fileType: 'netlog', filters: { sourceId: '7' }, scrollTo: { type: 'event', id: 42 },
    })}>跳转校验详情</button>;
  }
  render(<NavigationProvider><Jump /><DatasetEventsTab analysisId="race" /></NavigationProvider>);
  fireEvent.click(await screen.findByText('查看'));
  fireEvent.click(screen.getByText('跳转校验详情'));
  await screen.findByText(/new-quality-event/);
  await act(async () => resolveOld({ marker: 'old-manual-event' }));
  expect(screen.queryByText(/old-manual-event/)).toBeNull();
});

it.each(['manual', 'close', 'session'] as const)('invalidates a pending navigation detail on %s', async action => {
  localStorage.clear();
  jest.mocked(queryNetlogEventsInWorker).mockResolvedValue({
    analysisId: 'race', page: 1, pageSize: 100, total: 1,
    rows: [{ eventId: 1, sourceId: 7, typeId: 1, typeName: 'URL_REQUEST',
      sourceTypeId: 1, sourceTypeName: 'URL_REQUEST', phase: 0, phaseName: 'NONE', time: 1, hasError: false, byteStart: 0, byteEnd: 1 }],
  });
  const detail = jest.mocked(getNetlogEventDetailInWorker);
  detail.mockReset();
  let rejectOld: (reason: Error) => void = () => {};
  detail.mockImplementationOnce(() => new Promise((resolve, reject) => { rejectOld = reject; }));
  detail.mockResolvedValue({ marker: 'latest-manual-event' });
  function Jump() {
    const { navigateTo } = useNavigation();
    return <button onClick={() => navigateTo({
      tab: 'expert', fileType: 'netlog', filters: { sourceId: '7' }, scrollTo: { type: 'event', id: 42 },
    })}>打开待完成详情</button>;
  }
  const { rerender } = render(<NavigationProvider><Jump /><DatasetEventsTab analysisId="race" /></NavigationProvider>);
  fireEvent.click(screen.getByText('打开待完成详情'));
  await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
  if (action === 'manual') {
    fireEvent.click(await screen.findByText('查看'));
    await screen.findByText(/latest-manual-event/);
  } else if (action === 'close') {
    fireEvent.click(screen.getByText('关闭详情'));
  } else {
    rerender(<NavigationProvider><Jump /><DatasetEventsTab analysisId="new-session" /></NavigationProvider>);
  }
  await act(async () => rejectOld(new Error('old request failed')));
  expect(screen.queryByText(/读取失败/)).toBeNull();
  expect(screen.queryAllByText(/latest-manual-event/)).toHaveLength(action === 'manual' ? 1 : 0);
  expect(screen.queryAllByText('关闭详情')).toHaveLength(action === 'manual' ? 1 : 0);
});
