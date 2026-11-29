import { act, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { message } from 'antd';
import { useExportPreview } from './useExportPreview';
import { downloadTextFile } from '../../utils/downloadTextFile';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';
import { getFileIdentity } from '../../contexts/fileIdentity';

jest.mock('../../utils/downloadTextFile', () => ({ downloadTextFile: jest.fn() }));
const mockActions = new Map<string, () => void>();
jest.mock('antd', () => ({
  Button: ({ children, onClick }: { children: React.ReactNode; onClick: () => void }) => {
    mockActions.set(String(children), onClick);
    return <button onClick={onClick}>{children}</button>;
  },
  Modal: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) => <div role="dialog">{children}{footer}</div>,
  message: { success: jest.fn(), error: jest.fn() },
}));

it('preview/copy/download share one diagnostic snapshot without a mode switch; new owner invalidates it', async () => {
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  function Harness({ owner }: { owner: string }) {
    const { openExportPreview, exportPreview } = useExportPreview(owner);
    return <><button onClick={() => openExportPreview({
      filename: 'test.txt',
      mime: 'text/plain;charset=utf-8',
      text: 'diagnostic snapshot',
      formatLabel: 'TXT',
      scopeLabel: '当前诊断快照',
    })}>准备</button>{exportPreview}</>;
  }
  const { rerender } = render(<Harness owner="one" />);
  await userEvent.click(screen.getByText('准备'));
  expect(downloadTextFile).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox')).toHaveValue('diagnostic snapshot');
  expect(screen.getByText('test.txt')).toBeInTheDocument();
  expect(screen.getByText('TXT')).toBeInTheDocument();
  expect(screen.getByText('当前诊断快照')).toBeInTheDocument();
  expect(screen.queryByRole('checkbox')).toBeNull();
  await userEvent.click(screen.getByText('复制内容'));
  await userEvent.click(screen.getByText('下载文件'));
  expect(writeText).toHaveBeenCalledWith('diagnostic snapshot');
  expect(downloadTextFile).toHaveBeenLastCalledWith('test.txt', 'diagnostic snapshot', 'text/plain;charset=utf-8');
  await userEvent.click(screen.getByText('取消'));
  expect(screen.queryByRole('dialog')).toBeNull();
  await userEvent.click(screen.getByText('准备'));
  expect(screen.getByRole('textbox')).toHaveValue('diagnostic snapshot');
  rerender(<Harness owner="two" />);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('bounds only the rendered preview and copies/downloads the entire immutable snapshot', async () => {
  const full = 'synthetic 中文 request\n'.repeat(20000) + 'LAST_RECORD';
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  function Harness() {
    const { openExportPreview, exportPreview } = useExportPreview('large');
    return <><button onClick={() => openExportPreview({
      filename: 'large.txt',
      mime: 'text/plain',
      text: full,
      formatLabel: 'TXT',
      scopeLabel: '当前完整合成样本',
    })}>大导出</button>{exportPreview}</>;
  }
  render(<Harness />);
  await userEvent.click(screen.getByText('大导出'));
  const preview = (screen.getByRole('textbox') as HTMLTextAreaElement).value;
  expect(preview.length).toBeLessThanOrEqual(32768);
  expect(full.startsWith(preview)).toBe(true);
  expect(screen.getByText(/预览仅显示部分内容/)).toBeInTheDocument();
  await userEvent.click(screen.getByText('复制内容'));
  await userEvent.click(screen.getByText('下载文件'));
  expect(writeText).toHaveBeenLastCalledWith(full);
  expect(downloadTextFile).toHaveBeenLastCalledWith('large.txt', full, 'text/plain');
});

it('freezes job metadata, avoids cutting a surrogate pair, and rejects late open from a previous owner', async () => {
  const full = 'a'.repeat(32767) + '😀LAST_RECORD';
  const job = {
    filename: 'original.txt',
    mime: 'text/plain',
    text: full,
    formatLabel: 'TXT',
    scopeLabel: '原始范围',
  };
  let previousOpen: ReturnType<typeof useExportPreview>['openExportPreview'] | undefined;
  function Harness({ owner }: { owner: string }) {
    const { openExportPreview, exportPreview } = useExportPreview(owner);
    if (!previousOpen) previousOpen = openExportPreview;
    return <><button onClick={() => openExportPreview(job)}>准备快照</button>{exportPreview}</>;
  }
  const { rerender } = render(<Harness owner="original" />);
  await userEvent.click(screen.getByText('准备快照'));
  job.filename = 'changed.txt';
  job.text = 'changed';
  job.scopeLabel = '已改变范围';
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('a'.repeat(32767));
  expect(screen.getByText('原始范围')).toBeInTheDocument();
  await userEvent.click(screen.getByText('下载文件'));
  expect(downloadTextFile).toHaveBeenLastCalledWith('original.txt', full, 'text/plain');
  rerender(<Harness owner="replacement" />);
  act(() => previousOpen?.(job));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('rejects retained callbacks after cancellation or replacement with another snapshot', async () => {
  jest.clearAllMocks();
  function Harness() {
    const { openExportPreview, exportPreview } = useExportPreview('one');
    return <><button onClick={() => openExportPreview({
      filename: 'one.txt',
      mime: 'text/plain',
      text: 'complete one',
      formatLabel: 'TXT',
      scopeLabel: '当前快照',
    })}>打开</button>{exportPreview}</>;
  }
  render(<Harness />);
  await userEvent.click(screen.getByText('打开'));
  const obsoleteDownload = mockActions.get('下载文件');
  await userEvent.click(screen.getByText('取消'));
  act(() => obsoleteDownload?.());
  expect(downloadTextFile).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText('打开'));
  act(() => obsoleteDownload?.());
  expect(downloadTextFile).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText('下载文件'));
  expect(downloadTextFile).toHaveBeenCalledTimes(1);
});

it('keeps the snapshot open and reports failure when the browser download cannot start', async () => {
  jest.clearAllMocks();
  jest.mocked(downloadTextFile).mockImplementationOnce(() => {
    throw new Error('synthetic click failure');
  });
  function Harness() {
    const { openExportPreview, exportPreview } = useExportPreview('download-failure');
    return <><button onClick={() => openExportPreview({
      filename: 'retry.json',
      mime: 'application/json',
      text: '{"status":"kept"}',
      formatLabel: 'JSON',
      scopeLabel: '当前结构化诊断快照',
    })}>打开失败样本</button>{exportPreview}</>;
  }
  render(<Harness />);
  await userEvent.click(screen.getByText('打开失败样本'));
  await userEvent.click(screen.getByText('下载文件'));
  expect(message.success).not.toHaveBeenCalledWith('文件已下载');
  expect(message.error).toHaveBeenCalledWith('下载失败，导出快照已保留，请重试或复制完整内容');
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(screen.getByRole('textbox')).toHaveValue('{"status":"kept"}');
  await userEvent.click(screen.getByText('下载文件'));
  expect(downloadTextFile).toHaveBeenCalledTimes(2);
  expect(message.success).toHaveBeenCalledTimes(1);
  expect(message.success).toHaveBeenCalledWith('文件已下载');
});

it.each(['reset', 'release', 'unmount'] as const)('rejects retained open/copy/download after %s', async operation => {
  jest.clearAllMocks();
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const source = {};
  let oldOpen: ReturnType<typeof useExportPreview>['openExportPreview'] | undefined;
  let navigation: ReturnType<typeof useNavigation>;
  const job = { filename: 'local.txt', mime: 'text/plain', text: 'synthetic original',
    formatLabel: 'TXT', scopeLabel: '完整内容' };
  function Harness() {
    navigation = useNavigation();
    const preview = useExportPreview(source);
    oldOpen ??= preview.openExportPreview;
    return <><button onClick={() => preview.openExportPreview(job)}>生成</button>{preview.exportPreview}</>;
  }
  const view = render(<NavigationProvider><Harness /></NavigationProvider>);
  act(() => navigation.setFiles({ netlog: getFileIdentity(source) }));
  await userEvent.click(screen.getByText('生成'));
  const oldDownload = mockActions.get('下载文件');
  const oldCopy = mockActions.get('复制内容');
  if (operation === 'unmount') view.unmount();
  else act(() => {
    if (operation === 'reset') navigation.resetNavigation();
    else navigation.setFiles({});
    oldDownload?.();
    oldCopy?.();
    oldOpen?.(job);
  });
  if (operation === 'unmount') act(() => { oldDownload?.(); oldCopy?.(); oldOpen?.(job); });
  expect(downloadTextFile).not.toHaveBeenCalled();
  expect(writeText).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(message.error).toHaveBeenCalledWith(expect.stringMatching(/失效/));
});
