import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import LogRawList from './LogRawList';
import { parseLogFile } from '../../logParser';
import { downloadTextFile } from '../../utils/downloadTextFile';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';
import { getFileIdentity } from '../../contexts/fileIdentity';
import { useEffect } from 'react';

jest.mock('../../utils/downloadTextFile', () => ({ downloadTextFile: jest.fn() }));
jest.mock('./LogRawContextModal', () => () => null);
jest.mock('@ant-design/icons', () => Object.fromEntries(
  ['SearchOutlined', 'FileTextOutlined', 'CheckCircleOutlined', 'CloseCircleOutlined',
    'FilterOutlined', 'ClockCircleOutlined'].map(name => [name, () => null]),
));
jest.mock('antd', () => ({
  Card: ({ children, extra }: { children: React.ReactNode; extra: React.ReactNode }) => <div>{extra}{children}</div>,
  Input: ({
    value,
    onChange,
    placeholder,
    'aria-label': ariaLabel,
  }: {
    value: string;
    onChange(event: React.ChangeEvent<HTMLInputElement>): void;
    placeholder?: string;
    'aria-label'?: string;
  }) =>
    <input value={value} onChange={onChange} placeholder={placeholder} aria-label={ariaLabel} />,
  Select: ({
    value,
    onChange,
    options,
    ...props
  }: {
    value: string;
    onChange(value: string): void;
    options: Array<{ value: string; label: string }>;
    'aria-label'?: string;
  }) => (
    <select value={value} onChange={event => onChange(event.target.value)} {...props}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
  DatePicker: { RangePicker: ({ onChange }: { onChange(value: [unknown, unknown]): void }) => (
    <button onClick={() => {
      const dayjs = jest.requireActual('dayjs');
      onChange([dayjs('2026-06-25 12:00:01'), dayjs('2026-06-25 12:00:02')]);
    }}>限定测试时间范围</button>
  ) },
  Tag: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  Button: ({ children, onClick, disabled }: { children: React.ReactNode; onClick: () => void; disabled?: boolean }) =>
    <button disabled={disabled} onClick={onClick}>{children}</button>,
  Modal: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) => <div role="dialog">{children}{footer}</div>,
  message: { success: jest.fn(), error: jest.fn() },
}));

it('Go JSON defaults to the legacy data; copy/download keep all records and reset invalidates preview', async () => {
  const values = parseLogFile(Array.from({ length: 120 }, () =>
    '[synthetic] Info 2026-11-11 00:00:01 Got Success 200 GET:https://example.test/api | body -> null | +0ms',
  ).join('\n')).entries;
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const { rerender } = render(<LogRawList entries={values} />);
  await userEvent.click(screen.getByText('导出 JSON'));
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByText('JSON')).toBeInTheDocument();
  expect(screen.getByText(`当前筛选结果：${values.length} 条 Go 日志`)).toBeInTheDocument();
  expect(screen.queryByText(/当前 NetLog 分析结果/)).not.toBeInTheDocument();
  await userEvent.click(screen.getByText('复制内容'));
  await userEvent.click(screen.getByText('下载文件'));
  const text = (downloadTextFile as jest.Mock).mock.calls[0][1];
  expect(writeText).toHaveBeenLastCalledWith(text);
  expect(JSON.parse(text).entries.map((e: { id: string }) => e.id)).toEqual(values.map(e => e.id));
  expect(JSON.parse(text).entries).toEqual(JSON.parse(JSON.stringify(values.map(({ lineNumber, ...legacy }) => legacy))));
  expect(values.map(entry => entry.lineNumber)).toEqual(Array.from({ length: 120 }, (_, index) => index + 1));
  expect(JSON.parse(text)).not.toHaveProperty('version');
  await userEvent.click(screen.getByText('取消'));
  await userEvent.click(screen.getByText('导出 JSON'));
  expect(screen.queryByRole('checkbox')).toBeNull();
  rerender(<LogRawList entries={[]} />);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('uses a semantic disclosure button and clears stale row detail when the file changes', async () => {
  const first = parseLogFile(
    '[synthetic] Info 2026-11-11 00:00:01 Got Success 200 GET:https://example.test/first | body -> null | +1ms',
  ).entries;
  const second = parseLogFile(
    '[synthetic] Error 2026-11-11 00:00:02 Got Error 500 GET:https://example.test/second | body -> null | +2ms',
  ).entries;
  const { container, rerender } = render(<LogRawList entries={first} />);
  const disclosure = screen.getAllByRole('button').find(button => button.hasAttribute('aria-controls'));
  expect(disclosure).toHaveAttribute('aria-expanded', 'false');

  await userEvent.click(disclosure!);
  expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  // The detail region has a dynamic source ID and no separate landmark role.
  // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
  expect(container.querySelector('[id^="log-entry-detail-"]')).not.toBeNull();

  rerender(<LogRawList entries={second} />);
  // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
  expect(container.querySelector('[id^="log-entry-detail-"]')).toBeNull();
});

it('shows an explicit empty state for an empty filtered result', () => {
  render(<LogRawList entries={[]} />);
  expect(screen.getByRole('status')).toHaveTextContent('当前文件没有可识别的日志条目');
  expect(screen.queryByRole('button', { name: '清除全部筛选' })).not.toBeInTheDocument();
});

it('distinguishes an empty filter result and resets old filters when the file changes', async () => {
  const first = parseLogFile(
    '[synthetic] Info 2026-11-11 00:00:01 Got Success 200 GET:https://first.test/api | body -> null | +1ms',
  ).entries;
  const second = parseLogFile(
    '[synthetic] Error 2026-11-11 00:00:02 Got Error 500 GET:https://second.test/api | body -> null | +2ms',
  ).entries;
  const { rerender } = render(<LogRawList entries={first} />);
  const statusFilter = screen.getByRole('combobox', { name: '按请求状态筛选 Go 日志' });

  await userEvent.selectOptions(statusFilter, 'error');
  expect(screen.getByRole('status')).toHaveTextContent('当前筛选范围没有匹配的日志条目');

  rerender(<LogRawList entries={second} />);
  expect(statusFilter).toHaveValue('all');
  expect(screen.queryByText('当前筛选范围没有匹配的日志条目')).not.toBeInTheDocument();
});

it('WP08 combines raw domain, level, status, keyword and inclusive time filters without renumbering exports', async () => {
  const entries = parseLogFile([
    '[w1] Info 2026-06-25 12:00:00 Got Success 200 GET:https://example.test/api | +1ms',
    '[w1] Error 2026-06-25 12:00:01 Got Error statusCode:500 GET:https://example.test/api | +2ms',
    '[w1] Error 2026-06-25 12:00:02 Got Error statusCode:500 GET:https://example.test/api | +3ms',
    '[w1] Error 2026-06-25 12:00:03 Got Error statusCode:500 GET:https://other.test/api | +4ms',
  ].join('\n')).entries;
  render(<LogRawList entries={entries} />);
  fireEvent.change(screen.getByLabelText('搜索 Go 原始日志'), { target: { value: 'api' } });
  await userEvent.selectOptions(screen.getByRole('combobox', { name: '按域名筛选 Go 日志' }), 'example.test');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: '按日志级别筛选 Go 日志' }), 'Error');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: '按请求状态筛选 Go 日志' }), 'error');
  await userEvent.click(screen.getByRole('button', { name: '限定测试时间范围' }));
  await userEvent.click(screen.getByRole('button', { name: '导出 JSON' }));
  expect(await screen.findByText('当前筛选结果：2 条 Go 日志')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '下载文件' }));
  const call = (downloadTextFile as jest.Mock).mock.calls.slice(-1)[0];
  expect(JSON.parse(call[1]).entries.map((entry: { id: string }) => entry.id)).toEqual(['entry-2', 'entry-3']);
  expect(JSON.parse(call[1]).entries.every((entry: object) => !('lineNumber' in entry))).toBe(true);
  expect(entries.slice(1, 3).map(entry => entry.lineNumber)).toEqual([2, 3]);
  await userEvent.click(screen.getByRole('button', { name: '取消' }));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: '按请求状态筛选 Go 日志' }), 'success');
  expect(screen.getByRole('status')).toHaveTextContent('当前筛选范围没有匹配');
  await userEvent.click(screen.getByRole('button', { name: '清除全部筛选' }));
  await userEvent.click(screen.getByRole('button', { name: '导出 TXT' }));
  expect(screen.getByText('当前筛选结果：4 条 Go 日志')).toBeInTheDocument();
});

it('WP08 raw load-more expands display while export includes every filtered original record', async () => {
  const entries = parseLogFile(Array.from({ length: 605 }, () =>
    '[w1] Info 2026-06-25 12:00:00 Got Success 200 GET:https://example.test/api | +1ms',
  ).join('\n')).entries;
  render(<LogRawList entries={entries} />);
  const rows = () => screen.getAllByRole('button', { name: /example\.test\/api/ });
  expect(rows()).toHaveLength(600);
  await userEvent.click(screen.getByRole('button', { name: '导出 JSON' }));
  await userEvent.click(screen.getByRole('button', { name: '下载文件' }));
  expect(JSON.parse((downloadTextFile as jest.Mock).mock.calls.slice(-1)[0][1]).entries).toHaveLength(605);
  await userEvent.click(screen.getByRole('button', { name: '取消' }));
  await userEvent.click(screen.getByRole('button', { name: /加载更多/ }));
  expect(rows()).toHaveLength(605);
  expect(rows()[604]).toHaveTextContent('第 605 行');
});

it('WP08 raw evidence ignores another revision and reports a missing original ID', async () => {
  const entries = parseLogFile('[w1] Info 2026-06-25 12:00:00 Got Success 200 GET:https://example.test/api | +1ms').entries;
  const identity = getFileIdentity(entries);
  function Controls() {
    const { navigateTo, setFiles } = useNavigation();
    useEffect(() => setFiles({ log: identity }), [setFiles]);
    return <>
      <button onClick={() => navigateTo({ fileType: 'log', tab: 'raw', targetFile: { ...identity, fileRevision: 2 }, scrollTo: { type: 'log', id: 'entry-1' } })}>stale</button>
      <button onClick={() => navigateTo({ fileType: 'log', tab: 'raw', targetFile: identity, scrollTo: { type: 'log', id: 'entry-999' } })}>missing</button>
    </>;
  }
  render(<NavigationProvider><Controls /><LogRawList entries={entries} /></NavigationProvider>);
  await userEvent.click(screen.getByRole('button', { name: 'stale' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'missing' }));
  expect(screen.getByRole('alert')).toHaveTextContent('当前文件未找到对应原日志');
  expect(screen.queryByRole('alert')).toHaveTextContent('当前文件未找到对应原日志');
});
