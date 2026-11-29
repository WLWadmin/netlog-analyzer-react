import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { parseHar } from '../../harParser';
import { parseLog } from '../../parsers/netlog/parser';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';
import { bindLocalFileIdentity, getFileIdentity } from '../../contexts/fileIdentity';
import { useFileViewPosition } from '../../contexts/useFileViewState';
import type { DiagnosticCard as CardModel } from '../../diagnosis/shared/types';
import DiagnosticCard from './DiagnosticCard';
import DiagnosisPanel from './DiagnosisPanel';
import { DiagnosisReadingProvider } from './DiagnosisReadingContext';
import ResultWorkbenchShell from './ResultWorkbenchShell';
import HarRequestTable from '../har/HarRequestTable';
import HarNoviceDiagnosisOverview from '../har/HarNoviceDiagnosisOverview';
import NetLogRequestList from '../netlog/NetLogRequestList';
import DatasetEventsTab from '../netlog/DatasetEventsTab';
import { getNetlogEventDetailInWorker, queryNetlogEventsInWorker } from '../../workers/workerClient';

// These selectors inspect layout-only scroll/timeline mechanics with no accessible role.
function layoutElement<T extends HTMLElement>(root: HTMLElement, selector: string): T | null {
  // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
  return root.querySelector<T>(selector);
}

jest.mock('../../workers/workerClient', () => ({
  queryNetlogEventsInWorker: jest.fn(),
  getNetlogEventDetailInWorker: jest.fn(),
}));
jest.mock('@rc-component/picker/locale/en_US', () => jest.requireActual('@rc-component/picker/lib/locale/en_US'), { virtual: true });
jest.mock('antd', () => {
  const Wrapper = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Table: jest.requireActual('antd/lib/table').default,
    Alert: jest.requireActual('antd/lib/alert').default,
    Input: jest.requireActual('antd/lib/input').default,
    Tag: jest.requireActual('antd/lib/tag').default,
    Badge: jest.requireActual('antd/lib/badge').default,
    Spin: jest.requireActual('antd/lib/spin').default,
    Button: jest.requireActual('antd/lib/button').default,
    Tooltip: jest.requireActual('antd/lib/tooltip').default,
    Select: jest.requireActual('antd/lib/select').default,
    Radio: jest.requireActual('antd/lib/radio').default,
    Checkbox: jest.requireActual('antd/lib/checkbox').default,
    Drawer: jest.requireActual('antd/lib/drawer').default,
    Collapse: jest.requireActual('antd/lib/collapse').default,
    Statistic: jest.requireActual('antd/lib/statistic').default,
    Progress: jest.requireActual('antd/lib/progress').default,
    Row: jest.requireActual('antd/lib/row').default,
    Col: jest.requireActual('antd/lib/col').default,
    Typography: jest.requireActual('antd/lib/typography').default,
    Popover: jest.requireActual('antd/lib/popover').default,
    Card: ({ children, extra, title }: { children?: React.ReactNode; extra?: React.ReactNode; title?: React.ReactNode }) => <div>{title}{extra}{children}</div>,
    Descriptions: Object.assign(Wrapper, { Item: Wrapper }),
    Space: Object.assign(Wrapper, { Compact: Wrapper }),
    Modal: ({ children, open }: { children: React.ReactNode; open: boolean }) => open ? <div role="dialog">{children}</div> : null,
    message: { error: jest.fn(), success: jest.fn() },
  };
});
// Only body rendering is adapted; original table, navigation, timeline, sorting
// and responsive detail/focus lifecycle all execute unchanged.
jest.mock('../har/HarRequestDetail', () => ({
  __esModule: true, default: ({ entry }: { entry: { id: number } }) => <div>HAR original ID {entry.id}</div>,
}));
jest.mock('../har/HarWaterfallCell', () => () => <span>waterfall</span>);

beforeAll(() => {
  window.matchMedia = () => ({
    media: '', onchange: null, dispatchEvent: () => false,
    matches: true, addListener: jest.fn(), removeListener: jest.fn(),
    addEventListener: jest.fn(), removeEventListener: jest.fn(),
  });
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Object.defineProperty(window, 'MessageChannel', { configurable: true, value: class {
    port1: { onmessage?: () => void } = {};
    port2 = { postMessage: () => setTimeout(() => this.port1.onmessage?.(), 0) };
  } });
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  HTMLElement.prototype.scrollIntoView = jest.fn();
  window.scrollTo = jest.fn();
});

function fixtures(slow = false, netlogCount = 2) {
  const har = parseHar({ log: { entries: [0, 1].map(index => ({
    startedDateTime: `2026-01-01T00:00:0${index}Z`, time: slow ? 5000 : index ? 100 : 500,
    request: { method: 'GET', url: `https://example.test/har-${index}`, headers: [] },
    response: { status: 200, headers: [], content: { size: 0 } },
    timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: slow ? 5000 : index ? 100 : 500, receive: 0 },
  })) } });
  const netlog = parseLog({
    constants: { logEventTypes: { REQUEST_ALIVE: 1 }, logSourceType: { URL_REQUEST: 1 } },
    events: Array.from({ length: netlogCount }, (_, index) => index).flatMap(index => [
      { time: String(100 + index * 100), type: 1, source: { id: index, type: 1 }, phase: 1, params: { url: `https://example.test/netlog-${index}` } },
      { time: String(150 + index * 150), type: 1, source: { id: index, type: 1 }, phase: 2, params: {} },
    ]),
  }).result;
  bindLocalFileIdentity(har, new File([], 'same.json'));
  bindLocalFileIdentity(netlog, new File([], 'same.json'));
  return { har, netlog };
}

function DiagnosisView({ owner, card }: { owner: object; card: CardModel }) {
  const ref = useRef<HTMLDivElement>(null);
  useFileViewPosition(owner, 'diagnosis', ref);
  return <div ref={ref}><DiagnosticCard card={card} /></div>;
}

it('WP04 searches beyond the top three and restores reading controls after real HAR evidence navigation', async () => {
  const data = fixtures();
  const file = getFileIdentity(data.har);
  function ReadingHarness() {
    const navigation = useNavigation();
    const [page, setPage] = useState('summary');
    const setFiles = navigation.setFiles;
    const setLocation = navigation.setLocation;
    const intent = navigation.intent;
    useLayoutEffect(() => setFiles({ har: file }), [setFiles]);
    useLayoutEffect(() => setLocation({ fileType: 'har', tab: page, label: '返回阅读' }), [page, setLocation]);
    useLayoutEffect(() => {
      if (intent) setPage(intent.tab);
    }, [intent]);
    const cards: CardModel[] = Array.from({ length: 5 }, (_, index) => ({
      id: `reading-${index}`, source: 'har', evidenceFiles: { har: file },
      category: 'performance', severity: 'warning', confidence: 'low',
      title: `WP04 问题 ${index}`, conclusion: '查看原始请求再验证',
      scope: { type: 'single-request', summary: '请求 1' },
      evidence: [], actions: [], relatedRequestIds: [1],
    }));
    return <DiagnosisReadingProvider owner={data.har}>
      <button onClick={navigation.navigateBack}>返回阅读</button>
      <button onClick={() => setPage('requests')}>手动打开完整列表</button>
      <ResultWorkbenchShell parser="har" parserLabel="HAR" statusLabel="测试记录"
        activeKey={page} items={[]} onChange={setPage}>
        {page === 'summary'
          ? <DiagnosisPanel showExport={false} summary={{ cards, overallSeverity: 'warning',
            quality: { source: 'har', isDiagnosable: true, issues: [] } }} />
          : <HarRequestTable result={data.har} />}
      </ResultWorkbenchShell>
    </DiagnosisReadingProvider>;
  }
  render(<NavigationProvider><ReadingHarness /></NavigationProvider>);
  expect(screen.queryByText(/WP04 问题 4/)).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索全部诊断问题' }), { target: { value: '问题 4' } });
  expect(screen.getByText(/WP04 问题 4/)).toBeInTheDocument();
  const trigger = screen.getByRole('button', { name: '在右侧复核：WP04 问题 4' });
  trigger.focus();
  fireEvent.click(trigger);
  const detail = await screen.findByRole('complementary', { name: '诊断证据复核' });
  fireEvent.click(within(detail).getByRole('button', { name: /查看 HAR 请求/ }));
  await screen.findByRole('complementary', { name: 'HAR 请求详情' });
  fireEvent.click(screen.getByText('返回阅读'));
  expect(await screen.findByRole('textbox', { name: '搜索全部诊断问题' })).toHaveValue('问题 4');
  const restoredDetail = await screen.findByRole('complementary', { name: '诊断证据复核' });
  fireEvent.click(within(restoredDetail).getByRole('button', { name: '关闭诊断证据复核' }));
  expect(screen.queryByRole('complementary', { name: '诊断证据复核' })).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: '在右侧复核：WP04 问题 4' })).toHaveFocus());
  fireEvent.click(screen.getByText('手动打开完整列表'));
  await screen.findByText('har-0');
  expect(screen.getByText('har-1')).toBeInTheDocument();
});

it('a retained original diagnosis card cannot rebind the same local ID after a file revision update', () => {
  const data = fixtures();
  const oldOwner = getFileIdentity(data.har);
  const card: CardModel = {
    id: 'old-card', source: 'har', evidenceFiles: { har: oldOwner },
    category: 'performance', severity: 'warning', confidence: 'low',
    title: '旧诊断', conclusion: '原请求', scope: { type: 'single-request', summary: '样本' },
    evidence: [], actions: [], relatedRequestIds: [1],
  };
  function RetainedCard({ revision }: { revision: number }) {
    const navigation = useNavigation();
    const setFiles = navigation.setFiles;
    useLayoutEffect(() => {
      setFiles({ har: { ...oldOwner, fileRevision: revision } });
    }, [revision, setFiles]);
    return <>
      <DiagnosticCard card={card} />
      <div data-testid="selected-request">{navigation.intent?.filters?.requestId ?? 'none'}</div>
      {navigation.navigationError && <div>{navigation.navigationError}</div>}
    </>;
  }
  const { rerender } = render(<NavigationProvider><RetainedCard revision={oldOwner.fileRevision} /></NavigationProvider>);
  fireEvent.click(screen.getByRole('button', { name: /查看 HAR 请求/ }));
  expect(screen.getByTestId('selected-request')).toHaveTextContent('1');
  rerender(<NavigationProvider><RetainedCard revision={oldOwner.fileRevision + 1} /></NavigationProvider>);
  fireEvent.click(screen.getByRole('button', { name: /查看 HAR 请求/ }));
  expect(screen.getByTestId('selected-request')).toHaveTextContent('none');
  expect(screen.getByText(/证据所属文件或修订已失效/)).toBeInTheDocument();
});

function Harness({ data, initial = 'har', originalDiagnosis = false, startInDiagnosis = false, evidenceTarget = initial }: { data: ReturnType<typeof fixtures>; initial?: 'har' | 'netlog' | 'events'; originalDiagnosis?: boolean; startInDiagnosis?: boolean; evidenceTarget?: 'har' | 'netlog' | 'events' }) {
  const navigation = useNavigation();
  const setFiles = navigation.setFiles;
  const setLocation = navigation.setLocation;
  const intent = navigation.intent;
  const [page, setPage] = useState<string>(startInDiagnosis ? 'diagnosis' : initial);
  const owners = useMemo(() => ({ har: getFileIdentity(data.har), netlog: getFileIdentity(data.netlog) }), [data]);
  useLayoutEffect(() => { setFiles(owners); }, [owners, setFiles]);
  useLayoutEffect(() => {
    if (intent) setPage(intent.tab === 'requests' ? intent.fileType || initial
      : intent.tab.includes('events') || intent.tab === 'expert' ? 'events' : 'diagnosis');
  }, [intent, initial]);
  useLayoutEffect(() => {
    setLocation({ fileType: page === 'har' || (page === 'diagnosis' && initial === 'har') ? 'har' : 'netlog',
      tab: page === 'diagnosis' ? 'summary' : page === 'events' ? 'expert' : 'requests', label: '返回原位置' });
  }, [page, initial, setLocation]);
  const card: CardModel = { id: 'diagnosis', source: evidenceTarget === 'har' ? 'har' : 'netlog',
    evidenceFiles: owners, category: 'performance', severity: 'warning', confidence: 'low',
    title: '原诊断入口', conclusion: '查看原始证据', scope: { type: 'single-request', summary: '样本' },
    evidence: [], actions: [],
    ...(evidenceTarget === 'events' ? { relatedEventIds: ['1'] } : { relatedRequestIds: [1] }) };
  return <>
    <button onClick={() => setPage('diagnosis')}>诊断页</button>
    <button onClick={() => setPage(initial)}>原列表</button>
    <button onClick={() => setPage('har')}>手动 HAR 列表</button>
    <button onClick={() => setPage('netlog')}>手动 NetLog 列表</button>
    <button onClick={() => setPage('events')}>手动事件列表</button>
    <button onClick={navigation.navigateBack}>返回原位置</button>
    {navigation.navigationError && <div>{navigation.navigationError}</div>}
    {page === 'diagnosis' ? originalDiagnosis ? <HarNoviceDiagnosisOverview result={data.har} /> : <DiagnosisView owner={initial === 'har' ? data.har : data.netlog} card={card} />
      : page === 'har' ? <HarRequestTable result={data.har} />
      : page === 'netlog' ? <NetLogRequestList result={data.netlog} />
      : <DatasetEventsTab analysisId="dataset-A" result={data.netlog} />}
  </>;
}

it('first HAR diagnosis visit returns to the default complete request list when manually reopened', async () => {
  render(<NavigationProvider><Harness data={fixtures()} startInDiagnosis /></NavigationProvider>);
  fireEvent.click(screen.getByRole('button', { name: /查看 HAR 请求/ }));
  await screen.findByRole('complementary', { name: 'HAR 请求详情' });
  expect(screen.getByText('HAR original ID 1')).toBeInTheDocument();
  expect(screen.getByText('相关请求：1 条')).toBeInTheDocument();
  fireEvent.click(screen.getByText('返回原位置'));
  await screen.findByRole('button', { name: /查看 HAR 请求/ });
  fireEvent.click(screen.getByText('手动 HAR 列表'));
  await screen.findByLabelText('按 URL 关键词过滤 HAR 请求');
  expect(screen.queryByText('相关请求：1 条')).toBeNull();
  expect(screen.getAllByText('har-0').length).toBeGreaterThan(0);
  expect(screen.getAllByText('har-1').length).toBeGreaterThan(0);
});

it('cross-source return removes the first HAR target filter while preserving manual NetLog list operations', async () => {
  render(<NavigationProvider><Harness data={fixtures()} initial="netlog" startInDiagnosis evidenceTarget="har" /></NavigationProvider>);
  fireEvent.click(screen.getByRole('button', { name: /查看 HAR 请求/ }));
  await screen.findByRole('complementary', { name: 'HAR 请求详情' });
  fireEvent.click(screen.getByText('手动 NetLog 列表'));
  fireEvent.change(screen.getByLabelText('搜索 NetLog 请求'), { target: { value: 'netlog-0' } });
  fireEvent.click(screen.getAllByText('耗时', { selector: '.ant-table-column-title' })[0]);
  fireEvent.click(screen.getByText('返回原位置'));
  await screen.findByRole('button', { name: /查看 HAR 请求/ });
  fireEvent.click(screen.getByText('手动 HAR 列表'));
  await screen.findByLabelText('按 URL 关键词过滤 HAR 请求');
  expect(screen.queryByText('相关请求：1 条')).toBeNull();
  expect(screen.getAllByText('har-0').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByText('手动 NetLog 列表'));
  expect(screen.getByLabelText('搜索 NetLog 请求')).toHaveValue('netlog-0');
  expect(screen.getAllByRole('columnheader').some(header => ['ascending', 'descending'].includes(header.getAttribute('aria-sort') ?? ''))).toBe(true);
});

it('returns from a HAR domain’s request evidence to the focused domain entry', async () => {
  render(<NavigationProvider><Harness data={fixtures(true)} originalDiagnosis /></NavigationProvider>);
  fireEvent.click(screen.getByText('诊断页'));
  const entry = (await screen.findAllByRole('button', { name: /查看请求/ }))[0];
  act(() => entry.focus());
  fireEvent.click(entry);
  await screen.findByRole('complementary', { name: 'HAR 请求详情' });
  fireEvent.click(screen.getByText('返回原位置'));
  await waitFor(() => expect(screen.getAllByRole('button', { name: /查看请求/ })[0]).toHaveFocus());
  expect(screen.getByRole('heading', { name: '问题域名' })).toBeVisible();
}, 20000);

it('original HAR diagnosis entry opens the exact request and restores filters, header sort, time window, scroll and focus', async () => {
  const data = fixtures();
  const { container } = render(<NavigationProvider><Harness data={data} /></NavigationProvider>);
  const search = screen.getByLabelText('按 URL 关键词过滤 HAR 请求');
  fireEvent.change(search, { target: { value: 'har-' } });
  fireEvent.click(screen.getAllByText('Time', { selector: '.ant-table-column-title' })[0]);
  const ticks = layoutElement<HTMLElement>(container, '.har-timeline-ticks');
  if (!ticks) throw new Error('Original timeline missing');
  fireEvent.wheel(ticks, { deltaY: -100, cancelable: true });
  const selection = layoutElement<HTMLElement>(container, '.har-timeline-selection')?.getAttribute('style');
  const body = layoutElement<HTMLElement>(container, '.ant-table-body');
  if (!body) throw new Error('Original scroll container missing');
  body.scrollTop = 63;
  body.scrollLeft = 37;
  fireEvent.scroll(body);
  act(() => search.focus());
  fireEvent.click(screen.getByText('诊断页'));
  const entry = screen.getByRole('button', { name: /查看 HAR 请求/ });
  act(() => entry.focus());
  fireEvent.click(entry);
  await screen.findByRole('complementary', { name: 'HAR 请求详情' });
  expect(screen.getByText('HAR original ID 1')).toBeInTheDocument();
  fireEvent.click(screen.getByText('返回原位置'));
  await waitFor(() => expect(screen.getByRole('button', { name: /查看 HAR 请求/ })).toHaveFocus());
  fireEvent.click(screen.getByText('原列表'));
  await waitFor(() => expect(screen.getByLabelText('按 URL 关键词过滤 HAR 请求')).toHaveValue('har-'));
  expect(layoutElement<HTMLElement>(container, '.har-timeline-selection')?.getAttribute('style')).toBe(selection);
  expect(screen.getAllByRole('columnheader').some(header => ['ascending', 'descending'].includes(header.getAttribute('aria-sort') ?? ''))).toBe(true);
  await waitFor(() => expect(screen.getByLabelText('按 URL 关键词过滤 HAR 请求')).toHaveFocus());
  expect(layoutElement<HTMLElement>(container, '.ant-table-body')?.scrollTop).toBe(63);
  expect(layoutElement<HTMLElement>(container, '.ant-table-body')?.scrollLeft).toBe(37);
});

it('original NetLog diagnosis request entry restores its own filters, sort, scroll and focus without selecting the same HAR local ID', async () => {
  // Keep just enough rows to overflow the virtual viewport while exercising
  // scroll restoration; the request ID collision is covered by the first row.
  const data = fixtures(false, 20);
  const { container } = render(<NavigationProvider><Harness data={data} initial="netlog" /></NavigationProvider>);
  const search = screen.getByLabelText('搜索 NetLog 请求');
  fireEvent.change(search, { target: { value: 'netlog-' } });
  fireEvent.click(screen.getAllByText('耗时', { selector: '.ant-table-column-title' })[0]);
  const body = layoutElement<HTMLElement>(container, '.ant-table-tbody-virtual-holder');
  if (!body) throw new Error('Original NetLog virtual table scroll container missing');
  body.scrollTop = 45;
  body.scrollLeft = 23;
  fireEvent.scroll(body);
  act(() => search.focus());
  fireEvent.click(screen.getByText('诊断页'));
  fireEvent.click(screen.getByRole('button', { name: /查看 NetLog 请求/ }));
  await screen.findByRole('complementary', { name: '请求耗时详情' });
  expect(screen.getAllByText('https://example.test/netlog-1').length).toBeGreaterThan(0);
  expect(screen.queryByText('HAR original ID 1')).toBeNull();
  fireEvent.click(screen.getByText('返回原位置'));
  fireEvent.click(screen.getByText('原列表'));
  await waitFor(() => expect(screen.getByLabelText('搜索 NetLog 请求')).toHaveValue('netlog-'));
  expect(screen.getAllByRole('columnheader').some(header => ['ascending', 'descending'].includes(header.getAttribute('aria-sort') ?? ''))).toBe(true);
  await waitFor(() => expect(screen.getByLabelText('搜索 NetLog 请求')).toHaveFocus());
  expect(layoutElement<HTMLElement>(container, '.ant-table-tbody-virtual-holder')?.scrollTop).toBe(45);
  expect(layoutElement<HTMLElement>(container, '.ant-table-tbody-virtual-holder')?.scrollLeft).toBe(23);
});

it('original NetLog request source trace returns through another file without losing the original request state', async () => {
  const data = fixtures();
  render(<NavigationProvider><Harness data={data} initial="netlog" /></NavigationProvider>);
  const search = screen.getByLabelText('搜索 NetLog 请求');
  fireEvent.change(search, { target: { value: 'netlog-' } });
  fireEvent.click(screen.getAllByText('耗时', { selector: '.ant-table-column-title' })[0]);
  act(() => search.focus());
  fireEvent.click(screen.getByText('诊断页'));
  fireEvent.click(screen.getByRole('button', { name: /查看 NetLog 请求/ }));
  await screen.findByRole('complementary', { name: '请求耗时详情' });
  jest.mocked(queryNetlogEventsInWorker).mockImplementation(async request => ({
    analysisId: request.analysisId, page: 1, pageSize: 100, total: 0, rows: [],
  }));
  fireEvent.click(screen.getByRole('button', { name: /追溯 source#1 的完整事件/ }));
  await screen.findByPlaceholderText('sourceId');
  expect(screen.getByPlaceholderText('sourceId')).toHaveValue('1');
  fireEvent.click(screen.getByText('手动 HAR 列表'));
  fireEvent.click(screen.getByText('返回原位置'));
  await screen.findByRole('complementary', { name: '请求耗时详情' });
  fireEvent.click(screen.getByText('返回原位置'));
  fireEvent.click(screen.getByText('原列表'));
  await waitFor(() => expect(screen.getByLabelText('搜索 NetLog 请求')).toHaveValue('netlog-'));
  expect(screen.getAllByRole('columnheader').some(header => ['ascending', 'descending'].includes(header.getAttribute('aria-sort') ?? ''))).toBe(true);
  await waitFor(() => expect(screen.getByLabelText('搜索 NetLog 请求')).toHaveFocus());
});

it('manual NetLog event navigation clears the source trace query', async () => {
  jest.mocked(queryNetlogEventsInWorker).mockImplementation(async request => ({
    analysisId: request.analysisId, page: 1, pageSize: 100, total: 0, rows: [],
  }));
  render(<NavigationProvider><Harness data={fixtures()} initial="netlog" startInDiagnosis /></NavigationProvider>);
  fireEvent.click(screen.getByRole('button', { name: /查看 NetLog 请求/ }));
  await screen.findByRole('complementary', { name: '请求耗时详情' });
  fireEvent.click(screen.getByRole('button', { name: /追溯 source#1 的完整事件/ }));
  expect(await screen.findByPlaceholderText('sourceId')).toHaveValue('1');
  fireEvent.click(screen.getByText('返回原位置'));
  await screen.findByRole('complementary', { name: '请求耗时详情' });
  fireEvent.click(screen.getByText('手动事件列表'));
  await waitFor(() => expect(screen.getByPlaceholderText('sourceId')).toHaveValue(''));
  expect(screen.getByPlaceholderText('startTime')).toHaveValue('');
  expect(screen.getByPlaceholderText('endTime')).toHaveValue('');
  await waitFor(() => expect(queryNetlogEventsInWorker).toHaveBeenLastCalledWith(expect.objectContaining({
    eventId: undefined, sourceId: undefined, startTime: undefined, endTime: undefined,
  }), expect.anything()));
});

it('original event entry uses the Dataset exact ordinal and returns to its original source/time query', async () => {
  const query = jest.mocked(queryNetlogEventsInWorker);
  query.mockImplementation(async request => ({ analysisId: request.analysisId, page: 1, pageSize: 100, total: 0, rows: [] }));
  jest.mocked(getNetlogEventDetailInWorker).mockResolvedValue({ original: 'event#1' });
  const data = fixtures();
  render(<NavigationProvider><Harness data={data} initial="events" /></NavigationProvider>);
  fireEvent.change(screen.getByPlaceholderText('sourceId'), { target: { value: '99' } });
  fireEvent.change(screen.getByPlaceholderText('startTime'), { target: { value: '1000' } });
  fireEvent.change(screen.getByPlaceholderText('endTime'), { target: { value: '2000' } });
  act(() => screen.getByPlaceholderText('sourceId').focus());
  fireEvent.click(screen.getByText('诊断页'));
  fireEvent.click(screen.getByRole('button', { name: /查看原始事件/ }));
  await screen.findByText(/event#1/);
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ analysisId: 'dataset-A', eventId: 1, sourceId: undefined, startTime: undefined }), expect.anything());
  fireEvent.click(screen.getByText('返回原位置'));
  fireEvent.click(screen.getByText('原列表'));
  await waitFor(() => expect(screen.getByPlaceholderText('sourceId')).toHaveValue('99'));
  expect(screen.getByPlaceholderText('startTime')).toHaveValue('1000');
  expect(screen.getByPlaceholderText('endTime')).toHaveValue('2000');
  await waitFor(() => expect(screen.getByPlaceholderText('sourceId')).toHaveFocus());
  await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({
    analysisId: 'dataset-A', eventId: undefined, sourceId: 99, startTime: 1000, endTime: 2000,
  }), expect.anything()));
});
