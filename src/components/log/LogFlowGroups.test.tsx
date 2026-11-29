import { fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { parseLogFile } from '../../logParser';
import LogFlowGroups from './LogFlowGroups';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';
import { getFileIdentity } from '../../contexts/fileIdentity';
import { useEffect } from 'react';

// Adapt only the host API used by the real AntD Select dismissal.
beforeAll(() => {
  Object.defineProperty(window, 'MessageChannel', { configurable: true, value: class {
    port1: { onmessage?: () => void } = {};
    port2 = { postMessage: () => setTimeout(() => this.port1.onmessage?.(), 0) };
  } });
});

it('WP08 makes every step of a long flow reachable and keeps original IDs after loading more', () => {
  const result = parseLogFile(Array.from({ length: 105 }, (_, i) =>
    `[w1] Info 2026-06-25 12:00:00 Got Success 200 GET:https://example.test/repeated | +${i}ms`,
  ).join('\n'));
  render(<LogFlowGroups groups={result.groups} allEntries={result.entries} />);
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`展开流程 ${result.groups[0].id}`) }));
  expect(screen.getByText('entry-100')).toBeInTheDocument();
  expect(screen.queryByText('entry-105')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /继续显示.*流程记录/ }));
  expect(screen.getByText('entry-105')).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: '详情' })).toHaveLength(105);
});

it('WP08 context identifies duplicate lines by original ID and physical line, in input order', () => {
  const duplicate = '[w1] Info 2026-06-25 12:00:02 Got Success 200 GET:https://example.test/repeated | +10ms';
  const result = parseLogFile(['skipped', '', duplicate,
    '[w1] Error 2026-06-25 12:00:01 Got Error statusCode:500 GET:https://example.test/other | +20ms',
    duplicate].join('\n'));
  render(<LogFlowGroups groups={result.groups} allEntries={result.entries} />);
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`展开流程 ${result.groups[1].id}`) }));
  fireEvent.click(screen.getAllByRole('button', { name: '上下文' })[1]);
  const modal = screen.getByRole('dialog');
  expect(within(modal).getByText('entry-3')).toBeInTheDocument();
  expect(within(modal).getByText(/第\s*5\s*行/)).toBeInTheDocument();
  // The rows expose physical line IDs and center position independently of their text.
  // eslint-disable-next-line testing-library/no-node-access
  const originalLines = Array.from(modal.querySelectorAll('[data-log-context-line]'));
  expect(originalLines.map(row => row.getAttribute('data-log-context-line'))).toEqual(['3', '4', '5']);
  expect(originalLines[2]).toHaveAttribute('data-current', 'true');
});

it('WP08 retains combined flow filters, all sort choices, clearing and group load-more', async () => {
  const result = parseLogFile(Array.from({ length: 82 }, (_, index) =>
    `[w${index % 2}] Error 2026-06-25 12:00:00 Got Error statusCode:500 GET:https://example.test/item-${index} | +${index}ms`,
  ).join('\n'));
  const { rerender } = render(<LogFlowGroups groups={result.groups} allEntries={result.entries} />);
  // Sorting and pagination are specified in terms of physical flow row IDs.
  // eslint-disable-next-line testing-library/no-node-access
  const groups = () => Array.from(document.querySelectorAll('[data-log-group-id]'));
  const firstGroup = () => groups()[0]?.getAttribute('data-log-group-id');
  expect(groups()).toHaveLength(50);
  fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));
  expect(groups()).toHaveLength(80);
  fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));
  expect(groups()).toHaveLength(82);
  const choose = async (name: string, label: string) => {
    fireEvent.mouseDown(screen.getByLabelText(name));
    fireEvent.click(await screen.findByText(label, { selector: '.ant-select-item-option-content' }));
  };
  await choose('Go 流程排序', '耗时最长');
  expect(firstGroup()).toBe(result.groups[81].id);
  await choose('Go 流程排序', '请求最多');
  expect(firstGroup()).toBe(result.groups[0].id);
  await choose('Go 流程排序', '错误优先');
  expect(firstGroup()).toBe(result.groups[0].id);
  await choose('Go 流程排序', '默认顺序');
  await choose('按 Worker 筛选 Go 流程', 'w1');
  await choose('按日志级别筛选 Go 流程', 'Error');
  await choose('按请求状态筛选 Go 流程', '仅失败');
  fireEvent.change(screen.getByLabelText('搜索 Go 操作流程'), { target: { value: 'item-81' } });
  await waitFor(() => expect(firstGroup()).toBe(result.groups[81].id));
  rerender(<LogFlowGroups groups={result.groups} allEntries={result.entries} filterErrorOnly />);
  expect(firstGroup()).toBe(result.groups[81].id);
  await choose('按请求状态筛选 Go 流程', '仅成功');
  expect(groups()).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: /清\s*空/ }));
  await waitFor(() => expect(groups()).toHaveLength(50));
});

it('WP08 rejects a missing flow and ignores another file revision with overlapping IDs', () => {
  const result = parseLogFile('[w1] Info 2026-06-25 12:00:00 Got Success 200 GET:https://example.test/api | +1ms');
  const identity = getFileIdentity(result.entries);
  function Controls() {
    const { navigateTo, setFiles } = useNavigation();
    useEffect(() => setFiles({ log: identity }), [setFiles]);
    return <>
      <button onClick={() => navigateTo({ fileType: 'log', tab: 'flows', targetFile: identity, scrollTo: { type: 'group', id: 'missing' } })}>missing</button>
      <button onClick={() => navigateTo({ fileType: 'log', tab: 'flows', targetFile: { ...identity, fileRevision: identity.fileRevision + 1 }, scrollTo: { type: 'group', id: result.groups[0].id } })}>stale</button>
    </>;
  }
  render(<NavigationProvider><Controls /><LogFlowGroups groups={result.groups} allEntries={result.entries} /></NavigationProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'missing' }));
  expect(screen.getByRole('alert')).toHaveTextContent('当前文件未找到对应流程');
  fireEvent.click(screen.getByRole('button', { name: 'stale' }));
  expect(screen.getByRole('button', { name: new RegExp(`展开流程 ${result.groups[0].id}`) })).toHaveAttribute('aria-expanded', 'false');
});
