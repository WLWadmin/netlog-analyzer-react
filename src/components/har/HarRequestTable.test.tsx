import '@testing-library/jest-dom';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { parseHar } from '../../harParser';
import HarRequestTable from './HarRequestTable';

jest.mock('@rc-component/picker/locale/en_US', () => (
  jest.requireActual('@rc-component/picker/lib/locale/en_US')
), { virtual: true });

// Load the real controls directly: Jest 27 cannot resolve picker export aliases
// pulled in by the unrelated Calendar component in the Ant Design barrel.
jest.mock('antd', () => ({
  Table: jest.requireActual('antd/lib/table').default,
  Alert: jest.requireActual('antd/lib/alert').default,
  Input: jest.requireActual('antd/lib/input').default,
  Tag: jest.requireActual('antd/lib/tag').default,
  Badge: jest.requireActual('antd/lib/badge').default,
  Spin: jest.requireActual('antd/lib/spin').default,
  Button: jest.requireActual('antd/lib/button').default,
  Tooltip: jest.requireActual('antd/lib/tooltip').default,
  Select: jest.requireActual('antd/lib/select').default,
  message: { success: jest.fn(), error: jest.fn() },
}));

let mockNavigationIntent: any = null;
const mockConsumeIntent = jest.fn();
const mockViewStates = new Map();
const mockIsCurrentRevision = () => true;
const mockIsFileCurrent = () => true;
jest.mock('../../contexts/NavigationContext', () => ({
  useNavigation: () => ({
    intent: mockNavigationIntent, consumeIntent: mockConsumeIntent, viewStates: mockViewStates,
    revision: 0, isCurrentRevision: mockIsCurrentRevision, isFileCurrent: mockIsFileCurrent,
  }),
}));
jest.mock('../shared/ResponsiveRequestDetail', () => ({
  __esModule: true,
  default: ({
    open,
    ariaLabel,
    onClose,
    children,
  }: {
    open: boolean;
    ariaLabel: string;
    onClose(): void;
    children: ReactNode;
  }) => open ? (
    <div role="dialog" aria-label={ariaLabel}>
      <button type="button" onClick={onClose}>关闭详情</button>
      {children}
    </div>
  ) : null,
}));
jest.mock('./HarRequestDetail', () => () => <div>Request detail</div>);
jest.mock('./HarWaterfallCell', () => () => <div>Waterfall</div>);
jest.mock('./HarTimelineOverview', () => () => <div>Timeline</div>);

let observedResize: (() => void) | undefined;

beforeAll(() => {
  class TestPointerEvent extends MouseEvent {
    readonly pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
    }
  }
  Object.defineProperty(window, 'PointerEvent', { configurable: true, value: TestPointerEvent });
  // Ant Design schedules select dismissal through MessageChannel, absent in JSDOM.
  Object.defineProperty(window, 'MessageChannel', {
    configurable: true,
    value: class {
      port1: { onmessage?: () => void } = {};
      port2 = { postMessage: () => setTimeout(() => this.port1.onmessage?.(), 0) };
    },
  });
  HTMLElement.prototype.setPointerCapture = jest.fn();
  HTMLElement.prototype.hasPointerCapture = jest.fn(() => true);
  HTMLElement.prototype.releasePointerCapture = jest.fn();
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: () => ({
      matches: false,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }),
  });
  // Width observation is not available in JSDOM.
  const resizeCallbacks = new Set<() => void>();
  window.ResizeObserver = class {
    private readonly notify: () => void;
    constructor(callback: ResizeObserverCallback) {
      this.notify = () => callback([], this);
      resizeCallbacks.add(this.notify);
      observedResize = () => resizeCallbacks.forEach(notify => notify());
    }
    observe() {}
    unobserve() {}
    disconnect() { resizeCallbacks.delete(this.notify); }
  };
});

beforeEach(() => {
  mockViewStates.clear();
  mockNavigationIntent = null;
  mockConsumeIntent.mockClear();
});

function result(count = 2) {
  return parseHar({ log: { entries: Array.from({ length: count }, (_, i) => ({
    request: { method: 'GET', url: `https://long-subdomain.example.test/request-${i}`, headers: [] },
    response: { status: 200, headers: [], content: {} },
    time: i + 1,
    timings: { send: 0, wait: i + 1, receive: 0 },
  })) } });
}

it('shows transfer and resource sizes with cache evidence without treating missing sizes as zero', () => {
  const parsed = parseHar({ log: { entries: [
    { request: { url: 'https://example.test/cached.js' }, response: {
      status: 200, _transferSize: 0, _fromCache: 'disk', content: { size: 1024 },
    } },
    { request: { url: 'https://example.test/network.js' }, response: {
      status: 200, _transferSize: 512, content: { size: 2048 },
    } },
    { request: { url: 'https://example.test/unknown.js' }, response: { status: 200 } },
    { request: { url: 'https://example.test/resource-only.js' }, response: {
      status: 200, bodySize: -1, content: { size: 1048576 },
    } },
    { request: { url: 'https://example.test/body-only.js' }, response: {
      status: 200, bodySize: 256, headersSize: 128, content: { size: 4096 },
    } },
  ] } });
  render(<HarRequestTable result={parsed} />);
  expect(screen.getByText('0 B / 1.0 KB')).toBeInTheDocument();
  expect(screen.getByText('512 B / 2.0 KB')).toBeInTheDocument();
  expect(screen.getByText('— / —')).toBeInTheDocument();
  expect(screen.getByText('— / 1.0 MB')).toBeInTheDocument();
  expect(screen.getByText('— / 4.0 KB')).toBeInTheDocument();
  expect(screen.getByText('磁盘缓存')).toBeInTheDocument();
  fireEvent.click(screen.getAllByText('大小（传输 / 资源）', { selector: '.ant-table-column-title' })[0]);
  const rows = screen.getAllByRole('row').filter(row => row.classList.contains('ant-table-row'));
  expect(rows.map(row => row.getAttribute('data-row-key'))).toEqual(['2', '3', '4', '0', '1']);
});

it('sorts known durations around a missing duration without NaN comparisons', () => {
  const parsed = parseHar({ log: { entries: [5000, undefined, 100].map((time, index) => ({
    request: { url: `https://example.test/duration-${index}`, headers: [] },
    response: { status: 200, headers: [], content: {} },
    time, timings: { send: 0, wait: 0, receive: 0 },
  })) } });
  render(<HarRequestTable result={parsed} />);
  fireEvent.click(screen.getAllByText('Time', { selector: '.ant-table-column-title' })[0]);
  const rows = screen.getAllByRole('row').filter(row => row.classList.contains('ant-table-row'));
  expect(rows.map(row => row.getAttribute('data-row-key'))).toEqual(['2', '0', '1']);
  fireEvent.click(screen.getAllByText('Time', { selector: '.ant-table-column-title' })[0]);
  const descendingRows = screen.getAllByRole('row').filter(row => row.classList.contains('ant-table-row'));
  expect(descendingRows.map(row => row.getAttribute('data-row-key'))).toEqual(['0', '2', '1']);
});

it('initializes compact columns equally and divides spare space between Name and Domain', () => {
  render(<HarRequestTable result={result()} />);
  const width = (label: string) => Number(screen.getByRole('separator', { name: `调整 ${label} 列宽` }).getAttribute('aria-valuenow'));
  ['Status', '主问题', 'Protocol', 'Type', 'Time'].forEach(label => expect(width(label)).toBe(112));
  expect(width('大小（传输 / 资源）')).toBeGreaterThanOrEqual(200);
  expect(width('Name')).toBe(width('Domain'));
  expect(width('Waterfall')).toBe(300);
});

it('updates both header and body during dragging, retains capture across frames and restores cancelled widths', async () => {
  const { container } = render(<HarRequestTable result={result()} />);
  const name = screen.getByRole('separator', { name: '调整 Name 列宽' });
  const domain = screen.getByRole('separator', { name: '调整 Domain 列宽' });
  const nameWidth = Number(name.getAttribute('aria-valuenow'));
  const domainWidth = Number(domain.getAttribute('aria-valuenow'));
  fireEvent.pointerDown(name, { button: 0, pointerId: 1, clientX: 200 });
  fireEvent.pointerMove(name, { pointerId: 1, clientX: 220 });
  await waitFor(() => expect(name).toHaveAttribute('aria-valuenow', String(nameWidth + 20)));
  expect(domain).toHaveAttribute('aria-valuenow', String(domainWidth - 20));
  // colgroup has no accessible role; verify the actual body width, not only ARIA.
  // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
  expect(container.querySelector(`col[style*="width: ${nameWidth + 20}px"]`)).not.toBeNull();
  expect(name).toHaveClass('is-resizing');
  fireEvent.pointerMove(name, { pointerId: 1, clientX: 240 });
  await waitFor(() => expect(name).toHaveAttribute('aria-valuenow', String(nameWidth + 40)));
  fireEvent.pointerCancel(name, { pointerId: 1 });
  expect(name).toHaveAttribute('aria-valuenow', String(nameWidth));
  expect(domain).toHaveAttribute('aria-valuenow', String(domainWidth));
});

it('resizes columns in the real Ant Design table while preserving sorting and filtering', async () => {
  const { container } = render(<HarRequestTable result={result()} />);
  const domain = screen.getByRole('separator', { name: '调整 Domain 列宽' });
  expect(screen.getAllByRole('separator')).toHaveLength(9);
  const originalWidth = Number(domain.getAttribute('aria-valuenow'));
  fireEvent.keyDown(domain, { key: 'ArrowRight' });
  await waitFor(() => expect(domain).toHaveAttribute('aria-valuenow', String(originalWidth + 16)));
  // Header and body colgroups must share the updated width.
  // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
  expect(container.querySelector(`col[style*="width: ${originalWidth + 16}px"]`)).not.toBeNull();
  const status = screen.getByRole('columnheader', { name: /Status/ });
  fireEvent.click(status);
  expect(status).toHaveAttribute('aria-sort', 'ascending');
  expect(domain).toHaveAttribute('aria-valuenow', String(originalWidth + 16));
  fireEvent.change(screen.getByPlaceholderText('按 URL 关键词过滤'), {
    target: { value: 'request-1' },
  });
  expect(screen.getByText(/共 1 条请求/)).toBeInTheDocument();
  expect(screen.getAllByRole('row').filter(row => row.classList.contains('ant-table-row'))).toHaveLength(1);
  expect(domain).toHaveAttribute('aria-valuenow', String(originalWidth + 16));
});

it('uses the same resizable headers on the large-file virtual table path', () => {
  render(<HarRequestTable result={result(501)} />);
  const domain = screen.getByRole('separator', { name: '调整 Domain 列宽' });
  const originalWidth = Number(domain.getAttribute('aria-valuenow'));
  const maximum = Number(domain.getAttribute('aria-valuemax'));
  const originalBudget = screen.getAllByRole('separator').reduce((sum, cell) => sum + Number(cell.getAttribute('aria-valuenow')), 0);
  fireEvent.pointerDown(domain, { button: 0, pointerId: 1, clientX: 200 });
  fireEvent.pointerMove(domain, { pointerId: 1, clientX: 400 });
  expect(domain).toHaveAttribute('aria-valuenow', String(originalWidth));
  fireEvent.pointerUp(domain, { pointerId: 1, clientX: 400 });
  expect(domain).toHaveAttribute('aria-valuenow', String(maximum));
  expect(screen.getAllByRole('separator').reduce((sum, cell) => sum + Number(cell.getAttribute('aria-valuenow')), 0)).toBe(originalBudget);
  screen.getAllByRole('separator').forEach(cell => {
    expect(Number(cell.getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(Number(cell.getAttribute('aria-valuemin')));
  });
});

it('opens request detail from the keyboard and keeps the selected row after closing', () => {
  render(<HarRequestTable result={result()} />);
  const rows = screen.getAllByRole('row').filter(row => row.classList.contains('ant-table-row'));
  const firstRow = rows[0];

  expect(firstRow).toHaveAttribute('tabindex', '0');
  fireEvent.keyDown(firstRow, { key: 'Enter' });
  expect(screen.getByRole('dialog', { name: 'HAR 请求详情' })).toBeInTheDocument();
  expect(firstRow).toHaveClass('har-request-row-selected');

  fireEvent.click(screen.getByRole('button', { name: '关闭详情' }));
  expect(screen.queryByRole('dialog', { name: 'HAR 请求详情' })).not.toBeInTheDocument();
  expect(firstRow).toHaveClass('har-request-row-selected');
});

it('keeps column widths and list scroll when the inspector reduces available width and requests change', () => {
  const { container } = render(<HarRequestTable result={result(40)} />);
  const rows = screen.getAllByRole('row').filter(row => row.classList.contains('ant-table-row'));
  const widths = () => screen.getAllByRole('separator').map(cell => cell.getAttribute('aria-valuenow'));
  const original = widths();
  // The body owns scrolling independently of the inspector.
  // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
  const body = container.querySelector<HTMLElement>('.ant-table-body')!;
  body.scrollTop = 260;
  body.scrollLeft = 90;
  fireEvent.click(rows[10]);
  const master = screen.getByLabelText('HAR 请求列表');
  jest.spyOn(master, 'getBoundingClientRect').mockReturnValue({
    width: 720, height: 560, x: 0, y: 0, top: 0, left: 0, bottom: 560, right: 720, toJSON: () => ({}),
  });
  act(() => observedResize?.());
  fireEvent.click(rows[11]);
  expect(widths()).toEqual(original);
  expect(body.scrollTop).toBe(260);
  expect(body.scrollLeft).toBe(90);
  fireEvent.click(screen.getByRole('button', { name: '关闭详情' }));
  expect(rows[11]).toHaveClass('har-request-row-selected');
  expect(widths()).toEqual(original);
  expect(body.scrollTop).toBe(260);
});

it('copies a field by click or keyboard without selecting its request', async () => {
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  render(<HarRequestTable result={result()} />);
  const copy = screen.getAllByRole('button', { name: '复制Domain' })[0];
  fireEvent.click(copy);
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('long-subdomain.example.test'));
  fireEvent.keyDown(copy, { key: 'Enter' });
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('dialog', { name: 'HAR 请求详情' })).not.toBeInTheDocument();
});

it('moves the single row tab stop with arrow, Home and End keys', async () => {
  render(<HarRequestTable result={result(3)} />);
  const requestRows = () => screen.getAllByRole('row', { hidden: true }).filter(row => row.classList.contains('ant-table-row'));

  let rows = requestRows();
  expect(rows.map(row => row.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
  rows[0].focus();
  fireEvent.keyDown(rows[0], { key: 'ArrowDown' });
  rows = requestRows();
  await waitFor(() => expect(rows[1]).toHaveFocus());
  expect(rows.map(row => row.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);

  fireEvent.keyDown(rows[1], { key: 'End' });
  rows = requestRows();
  await waitFor(() => expect(rows[2]).toHaveFocus());
  fireEvent.keyDown(rows[2], { key: 'Home' });
  rows = requestRows();
  await waitFor(() => expect(rows[0]).toHaveFocus());
  fireEvent.keyDown(rows[0], { key: 'ArrowUp' });
  expect(requestRows()[0]).toHaveFocus();
});

it('invalidates an open request detail when the analysis result changes', () => {
  const { rerender } = render(<HarRequestTable result={result()} />);
  const firstRow = screen.getAllByRole('row').find(row => row.classList.contains('ant-table-row'));
  expect(firstRow).toBeDefined();
  fireEvent.click(firstRow!);
  expect(screen.getByRole('dialog', { name: 'HAR 请求详情' })).toBeInTheDocument();

  rerender(<HarRequestTable result={result(3)} />);
  expect(screen.queryByRole('dialog', { name: 'HAR 请求详情' })).not.toBeInTheDocument();
});

it('opens an exact request navigation target including request id zero', () => {
  mockNavigationIntent = {
    id: 'intent-0',
    tab: 'requests',
    fileType: 'har',
    filters: { requestId: 0 },
  };

  render(<HarRequestTable result={result()} />);
  expect(screen.getByRole('dialog', { name: 'HAR 请求详情' })).toBeInTheDocument();
  expect(mockConsumeIntent).toHaveBeenCalledWith('intent-0');
});

it('keeps the current selection when an exact navigation target is missing', () => {
  const parsed = result();
  const { rerender } = render(<HarRequestTable result={parsed} />);
  const firstRow = screen.getAllByRole('row').find(row => row.classList.contains('ant-table-row'));
  fireEvent.click(firstRow!);

  mockNavigationIntent = {
    id: 'intent-missing',
    tab: 'requests',
    fileType: 'har',
    filters: { requestId: 999 },
  };
  rerender(<HarRequestTable result={parsed} />);

  expect(screen.getByRole('alert')).toHaveTextContent('无法定位 HAR 请求 #999');
  expect(screen.getByRole('dialog', { name: 'HAR 请求详情' })).toBeInTheDocument();
  expect(firstRow).toHaveClass('har-request-row-selected');
});

it('makes optional columns resizable and retains widths when filter controls collapse', async () => {
  render(<HarRequestTable result={result()} />);
  fireEvent.click(screen.getByRole('button', { name: '更多筛选' }));
  const selectors = screen.getAllByRole('combobox');
  const selector = selectors[selectors.length - 1];
  fireEvent.mouseDown(selector);
  fireEvent.click(await screen.findByText('Remote Address'));
  const remote = screen.getByRole('separator', { name: '调整 Remote Address 列宽' });
  const originalWidth = Number(remote.getAttribute('aria-valuenow'));
  const expectedWidth = Math.min(originalWidth + 16, Number(remote.getAttribute('aria-valuemax')));
  fireEvent.keyDown(remote, { key: 'ArrowRight' });
  expect(remote).toHaveAttribute('aria-valuenow', String(expectedWidth));
  fireEvent.click(screen.getByRole('button', { name: '收起更多筛选' }));
  expect(screen.getByRole('separator', { name: '调整 Remote Address 列宽' }))
    .toHaveAttribute('aria-valuenow', String(expectedWidth));
});

it('refits to container changes without shrinking any column below its minimum', () => {
  const { container } = render(<HarRequestTable result={result()} />);
  // ResizeObserver measures this wrapper; no user-facing role identifies it.
  // eslint-disable-next-line testing-library/no-node-access
  const wrapper = screen.getByLabelText('HAR 请求列表');
  jest.spyOn(wrapper, 'getBoundingClientRect').mockReturnValue({ width: 1200 } as DOMRect);
  act(() => observedResize?.());
  const widths = () => screen.getAllByRole('separator').map(cell => Number(cell.getAttribute('aria-valuenow')));
  expect(widths().reduce((sum, width) => sum + width, 0)).toBe(1200);
  // Simulate the body's scrollbar gutter on the exact element measured by layout.
  // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
  const body = container.querySelector('.ant-table-body') as HTMLElement;
  Object.defineProperty(body, 'offsetWidth', { configurable: true, value: 1200 });
  Object.defineProperty(body, 'clientWidth', { configurable: true, value: 1182 });
  act(() => observedResize?.());
  expect(widths().reduce((sum, width) => sum + width, 0)).toBe(1182);
  jest.spyOn(wrapper, 'getBoundingClientRect').mockReturnValue({ width: 600 } as DOMRect);
  act(() => observedResize?.());
  screen.getAllByRole('separator').forEach(cell => {
    expect(Number(cell.getAttribute('aria-valuenow'))).toBe(Number(cell.getAttribute('aria-valuemin')));
  });
  expect(screen.getByText(/当前列的最小宽度超过可用空间/)).toBeInTheDocument();
});

it('keeps complete pagination and traverses the actual column sort across page boundaries', async () => {
  // One record past the default page boundary proves paging without rendering
  // unrelated rows in each real AntD interaction.
  render(<HarRequestTable result={result(51)} />);
  const mode = screen.getByRole('combobox', { name: 'HAR 列表浏览方式' });
  fireEvent.mouseDown(mode);
  fireEvent.click(await screen.findByText('分页浏览'));
  expect(screen.queryByText('request-50')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTitle('2'));
  expect(await screen.findByText('request-50')).toBeInTheDocument();
  expect(screen.queryByText('request-0')).not.toBeInTheDocument();
  fireEvent.click(screen.getAllByText('Time', { selector: '.ant-table-column-title' })[0]);
  fireEvent.click(screen.getAllByText('Time', { selector: '.ant-table-column-title' })[0]);
  fireEvent.click(screen.getByTitle('1'));
  const first = screen.getByRole('row', { name: /request-50/ });
  fireEvent.keyDown(first, { key: 'ArrowDown' });
  await waitFor(() => expect(screen.getByRole('row', { name: /request-49/ })).toHaveFocus());
  const row = screen.getByRole('row', { name: /request-49/ });
  // A frame can run before React commits the destination page.
  const frame = jest.spyOn(window, 'requestAnimationFrame').mockImplementationOnce(callback => {
    callback(0);
    return 0;
  });
  try {
    fireEvent.keyDown(row, { key: 'End' });
  } finally {
    frame.mockRestore();
  }
  expect(screen.getByRole('row', { name: /request-0/ })).toHaveFocus();
  fireEvent.mouseDown(mode);
  fireEvent.click(await screen.findByText('连续滚动', { selector: '.ant-select-item-option-content' }));
  expect(screen.getByText('request-50')).toBeInTheDocument();
  expect(screen.getByText('request-0')).toBeInTheDocument();
}, 15000);
