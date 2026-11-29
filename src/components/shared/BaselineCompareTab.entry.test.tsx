import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BaselineCompareTab from './BaselineCompareTab';

function text(status: number) {
  return JSON.stringify({ log: { version: '1.2', creator: { name: 'synthetic', version: '1' }, entries: [{
    startedDateTime: '2026-07-12T00:00:00.000Z', time: 100,
    request: { method: 'GET', url: 'https://example.test/shared', headers: [] },
    response: { status, headers: [], content: {} },
    timings: { send: 1, wait: 98, receive: 1 },
  }] } });
}
function file(name: string, content: string) {
  const value = new File([content], name);
  Object.defineProperty(value, 'text', { configurable: true, value: async () => content });
  return value;
}
function input(name: string): HTMLInputElement {
  // Ant Design's named button opens a hidden native file input.
  // eslint-disable-next-line testing-library/no-node-access
  const hiddenInput = screen.getByRole('button', { name: new RegExp(`${name}$`) }).closest('.ant-upload')?.querySelector<HTMLInputElement>('input[type=file]');
  if (!hiddenInput) throw new Error(`Missing hidden file input for ${name}`);
  return hiddenInput;
}

it('WP09 legacy HAR slots require explicit start and ignore an older upload failure', async () => {
  render(<BaselineCompareTab />);
  let rejectOld: (error: Error) => void = () => { throw new Error('Old read was not started'); };
  const old = file('older.har', text(500));
  Object.defineProperty(old, 'text', { configurable: true, value: () => new Promise<string>((_resolve, reject) => { rejectOld = reject; }) });
  await userEvent.upload(input('正常 HAR'), old);
  await userEvent.upload(input('正常 HAR'), file('newer.har', text(200)));
  await userEvent.upload(input('异常 HAR'), file('current.har', text(500)));
  await screen.findByText('样本已就绪，请明确发起 A/B 对比');
  await act(async () => { rejectOld(new Error('obsolete-read-error')); });
  expect(screen.queryByText('obsolete-read-error')).toBeNull();
  const start = screen.getByRole('button', { name: '发起 A/B 对比' });
  expect(start).toBeEnabled();
  fireEvent.click(start);
  const exportButton = await screen.findByRole('button', { name: /生成协作摘要$/ });
  fireEvent.click(exportButton);
  const preview = await screen.findByRole('dialog');
  const exportText = within(preview).getByRole<HTMLTextAreaElement>('textbox', { name: '导出内容' }).value;
  expect(exportText).toContain('网络环境未知');
  expect(exportText).toContain('正常侧 HAR 文件身份');
  expect(exportText).toContain('异常侧 HAR 文件身份');
  fireEvent.click(within(preview).getByRole('button', { name: /取\s*消/ }));
  fireEvent.click(screen.getByText('NetLog 对比'));
  expect(screen.getByRole('button', { name: /正常 NetLog$/ })).toBeInTheDocument();
  fireEvent.click(screen.getByText('HAR + NetLog'));
  for (const name of ['正常 HAR', '异常 HAR', '正常 NetLog', '异常 NetLog']) {
    expect(screen.getByRole('button', { name: new RegExp(`${name}$`) })).toBeInTheDocument();
  }
  expect(screen.queryByRole('button', { name: /生成协作摘要$/ })).toBeNull();
});
