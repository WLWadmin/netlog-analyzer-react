import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';
import ManualVerificationGuide from './ManualVerificationGuide';

const expectInitiallyOpen = (field: HTMLElement) => expect(field).toBeVisible();
const expectInitiallyClosed = (field: HTMLElement) => expect(field).not.toBeVisible();

it.each([false, true])('shows one complete command without a form and supports optional validated edits (NetLog=%s)', netlogWorkbench => {
  render(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false}
    defaultTarget="example.test" netlogWorkbench={netlogWorkbench} onRecordTextChange={() => undefined} /></NavigationProvider>);
  expect(screen.getByText('DNS 解析测试', { selector: 'h4' })).toBeInTheDocument();
  expect(screen.queryAllByText(/检查理由：/)).toHaveLength(netlogWorkbench ? 0 : 1);
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup example.test');
  const checkVisibility = netlogWorkbench ? expectInitiallyOpen : expectInitiallyClosed;
  checkVisibility(screen.getByLabelText('验证目标域名'));
  checkVisibility(screen.getByLabelText('粘贴命令输出'));
  expect(screen.queryByText('选择此检查')).not.toBeInTheDocument();
  expect(screen.queryByText('确认目标并显示命令')).not.toBeInTheDocument();
  if (!netlogWorkbench) fireEvent.click(screen.getByText('更换目标或操作系统（可选）'));
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'other.example.test' } });
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup other.example.test');
  fireEvent.click(screen.getByRole('radio', { name: 'macOS' }));
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup other.example.test');
  expect(screen.getByText(/应用程序 → 实用工具 → 终端/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'https://example.test/' } });
  expect(screen.queryByLabelText('待执行命令')).not.toBeInTheDocument();
  expect(screen.getByText(/请输入合法域名或 IPv4/)).toBeInTheDocument();
});

it('WP10 binds output to platform/target, corrects results and keeps raw paste out of handoff', () => {
  const owner = {};
  const record = jest.fn();
  let viewStates: Map<string, Record<string, unknown>> | undefined;
  const Probe = () => { viewStates = useNavigation().viewStates; return null; };
  const { rerender } = render(<NavigationProvider><Probe /><ManualVerificationGuide owner={owner} category="dns" disabled={false} onRecordTextChange={record} /></NavigationProvider>);
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'example.test' } });
  fireEvent.click(screen.getByText('解释与记录终端结果（可选）'));
  fireEvent.click(screen.getByText('更换目标或操作系统（可选）'));
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup example.test');
  fireEvent.change(screen.getByLabelText('粘贴命令输出'), { target: { value: 'Name: example.test\nAddress: 192.0.2.2\nsecret_cookie' } });
  expect(screen.getByRole('button', { name: '解释并记录结果' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('确认输出来自上方当前操作系统、目标和命令的一次执行'));
  fireEvent.click(screen.getByRole('button', { name: '解释并记录结果' }));
  expect(screen.getByText(/验证结果：本次 DNS 解析正常/)).toBeInTheDocument();
  expect(record.mock.calls.map(call => call[0]).join('')).not.toContain('secret_cookie');
  expect(JSON.stringify(Array.from(viewStates!.values()))).not.toContain('secret_cookie');
  expect(screen.getByLabelText<HTMLTextAreaElement>('待执行命令').value).toContain('curl.exe');
  fireEvent.click(screen.getByRole('button', { name: '更正最近命令结果' }));
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup example.test');
  fireEvent.change(screen.getByLabelText('粘贴命令输出'), { target: { value: 'draft' } });
  fireEvent.click(screen.getByRole('radio', { name: 'Linux' }));
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup example.test');
  expect(screen.getByLabelText('粘贴命令输出')).toHaveValue('');
  fireEvent.click(screen.getByRole('button', { name: '跳过此命令' }));
  expect(screen.getByLabelText<HTMLTextAreaElement>('待执行命令').value).toContain('curl --head');
  rerender(<NavigationProvider><ManualVerificationGuide owner={owner} category="dns" disabled onRecordTextChange={record} /></NavigationProvider>);
  expect(screen.getByRole('button', { name: '解释并记录结果' })).toBeDisabled();
  rerender(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false} onRecordTextChange={record} /></NavigationProvider>);
  expect(screen.getByLabelText('验证目标域名')).toHaveValue('');
  expect(screen.queryByText(/验证结果：/)).not.toBeInTheDocument();
});

it('WP10 requires recorded L1 baseline and permission before public resolver comparison', () => {
  render(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false} onRecordTextChange={() => undefined} /></NavigationProvider>);
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'example.test' } });
  fireEvent.click(screen.getByRole('button', { name: '使用国内公共解析器对照测试' }));
  expect(screen.getByRole('button', { name: '复制命令（也可手动选择）' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('已先采集证据、记录原配置并获得组织许可；清缓存时具备管理员权限'));
  expect(screen.getByRole('button', { name: '复制命令（也可手动选择）' })).toBeDisabled();
});

it('WP10 worse feedback pauses, survives same-file remount, and correction removes feedback', () => {
  const owner = {};
  const record = jest.fn();
  const worse = jest.fn();
  const { rerender } = render(<NavigationProvider><ManualVerificationGuide owner={owner} category="server" disabled={false} onRecordTextChange={record} onWorse={worse} /></NavigationProvider>);
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'example.test' } });
  fireEvent.click(screen.getByText('解释与记录终端结果（可选）'));
  fireEvent.change(screen.getByLabelText('粘贴命令输出'), { target: { value: 'curl: (28) timeout' } });
  fireEvent.click(screen.getByLabelText('确认输出来自上方当前操作系统、目标和命令的一次执行'));
  fireEvent.click(screen.getByRole('button', { name: '解释并记录结果' }));
  fireEvent.click(screen.getByRole('button', { name: '验证后仍有问题' }));
  expect(record.mock.calls.slice(-1)[0][0]).toContain('不能排除该方向');
  fireEvent.click(screen.getByRole('button', { name: '验证后变差' }));
  expect(worse).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/动态下一步：转交 IT/)).toBeInTheDocument();
  rerender(<NavigationProvider>{null}</NavigationProvider>);
  rerender(<NavigationProvider><ManualVerificationGuide owner={owner} category="server" disabled onRecordTextChange={record} /></NavigationProvider>);
  fireEvent.click(screen.getByText('解释与记录终端结果（可选）'));
  expect(screen.getByLabelText('验证目标域名')).toHaveValue('example.test');
  expect(screen.getByText(/用户反馈：情况变差/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '更正最近命令结果' }));
  expect(screen.queryByText(/用户反馈：情况变差/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '解释并记录结果' })).toBeDisabled();
});

it('shows a copyable local check while prioritizing collection for insufficient evidence', () => {
  render(<NavigationProvider><ManualVerificationGuide owner={{}} category="quality" disabled={false}
    onRecordTextChange={() => undefined} /></NavigationProvider>);
  expect(screen.getByText('优先补充完整采集')).toBeInTheDocument();
  expect(screen.getByLabelText('待执行命令')).toHaveValue('ipconfig /all');
  expect(screen.getByRole('button', { name: '复制命令（也可手动选择）' })).toBeEnabled();
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'example.test' } });
  expect(screen.getByLabelText('待执行命令')).toHaveValue('ipconfig /all');
});

it('offers other checks directly and keeps re-collection guidance concise', () => {
  render(<NavigationProvider><ManualVerificationGuide owner={{}} category="connect" disabled={false}
    onRecordTextChange={() => undefined} /></NavigationProvider>);
  expect(screen.getByLabelText('待执行命令')).toHaveValue('ipconfig /all');
  expect(screen.getByRole('group', { name: '切换检查' })).toBeVisible();
  expect(screen.getByText(/请在操作前开始重新采集/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Ping 连通性测试' }));
  expect(screen.getByLabelText('待执行命令')).toHaveValue('ipconfig /all');
  expect(screen.getByRole('status')).toHaveTextContent('已选择Ping 连通性测试');
  expect(screen.getByLabelText('验证目标域名')).toBeVisible();
  expect(screen.getByLabelText('验证目标域名')).toHaveFocus();
  expect(screen.getByText(/本机配置检查独立于 Ping \/ DNS 目标检查/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'example.test' } });
  expect(screen.getByLabelText('待执行命令')).toHaveValue('ping -n 4 example.test');
});

it.each(['Ping 连通性测试', 'DNS 解析测试'])('requests a missing target then preserves %s across operating systems and copies exactly', async check => {
  const writeText = jest.fn().mockResolvedValue(undefined);
  const previous = navigator.clipboard;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(<NavigationProvider><ManualVerificationGuide owner={{}} category="connect" disabled={false}
      onRecordTextChange={() => undefined} /></NavigationProvider>);
    fireEvent.click(screen.getByRole('button', { name: check }));
    expect(screen.getByRole('status')).toHaveTextContent(`已选择${check}`);
    expect(screen.getByLabelText('验证目标域名')).toBeVisible();
    fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'api.example.test' } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    for (const os of ['Windows', 'macOS', 'Linux']) {
      fireEvent.click(screen.getByRole('radio', { name: os }));
      const command = check.startsWith('Ping') ? `ping ${os === 'Windows' ? '-n' : '-c'} 4 api.example.test` : 'nslookup api.example.test';
      expect(screen.getByLabelText('待执行命令')).toHaveValue(command);
      fireEvent.click(screen.getByRole('button', { name: /复制命令|命令已复制/ }));
      await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(command));
    }
  } finally { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: previous }); }
});

it('copies the default command from a fresh empty state without editing or executing', async () => {
  const writeText = jest.fn().mockResolvedValue(undefined);
  const previous = navigator.clipboard;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    const record = jest.fn();
    render(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false}
      defaultTarget="api.example.test" onRecordTextChange={record} /></NavigationProvider>);
    fireEvent.click(screen.getByRole('button', { name: '复制命令（也可手动选择）' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('nslookup api.example.test'));
    expect(await screen.findByRole('button', { name: '命令已复制' })).toBeInTheDocument();
    expect(record.mock.calls.map(call => call[0]).join('')).toContain('尚未记录命令验证结果');
  } finally { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: previous }); }
});

it('NetLog lets a cleared evidence target stay empty and preserves Ping when changing systems', () => {
  render(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false} netlogWorkbench
    defaultTarget="api.example.test" defaultOS="macos"
    onRecordTextChange={() => undefined} /></NavigationProvider>);
  expect(screen.getByRole('radio', { name: 'macOS' })).toBeChecked();
  expect(screen.getByText('来自 NetLog')).toBeVisible();
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: '' } });
  expect(screen.getByLabelText('验证目标域名')).toHaveValue('');
  expect(screen.getByLabelText('验证目标域名')).toHaveFocus();
  expect(screen.queryByLabelText('待执行命令')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Ping 连通性测试' }));
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'https://api.example.test/' } });
  expect(screen.queryByLabelText('待执行命令')).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: '192.0.2.2' } });
  fireEvent.click(screen.getByRole('radio', { name: 'Linux' }));
  expect(screen.getByLabelText('待执行命令')).toHaveValue('ping -c 4 192.0.2.2');
});

it('NetLog selects the complete command for manual copying if the clipboard is unavailable', async () => {
  const previous = navigator.clipboard;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  try {
    render(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false} netlogWorkbench
      defaultTarget="api.example.test" onRecordTextChange={() => undefined} /></NavigationProvider>);
    fireEvent.click(screen.getByRole('button', { name: '复制命令' }));
    expect(await screen.findByRole('status')).toHaveTextContent('自动复制不可用，已选中完整命令');
    const command = screen.getByLabelText<HTMLTextAreaElement>('待执行命令');
    expect(command).toHaveFocus();
    expect(command.selectionStart).toBe(0);
    expect(command.selectionEnd).toBe(command.value.length);
    expect(screen.queryByRole('button', { name: '命令已复制' })).not.toBeInTheDocument();
  } finally { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: previous }); }
});

it('NetLog does not mark a new target copied when an old clipboard promise resolves', async () => {
  const previous = navigator.clipboard;
  let resolveCopy: (() => void) | undefined;
  const writeText = jest.fn(() => new Promise<void>(resolve => { resolveCopy = resolve; }));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    render(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false} netlogWorkbench
      defaultTarget="api.example.test" onRecordTextChange={() => undefined} /></NavigationProvider>);
    fireEvent.click(screen.getByRole('button', { name: '复制命令' }));
      fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'other.example.test' } });
    await act(async () => { resolveCopy?.(); });
    await waitFor(() => expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup other.example.test'));
    expect(writeText).toHaveBeenCalledWith('nslookup api.example.test');
    expect(screen.queryByRole('button', { name: '命令已复制' })).not.toBeInTheDocument();
  } finally { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: previous }); }
});

it('NetLog archives an observation when the platform changes and correction restores its exact source', () => {
  render(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false} netlogWorkbench
    defaultTarget="api.example.test" onRecordTextChange={() => undefined} /></NavigationProvider>);
  fireEvent.change(screen.getByLabelText('粘贴命令输出'), { target: { value: 'Name: api.example.test\nAddress: 192.0.2.2' } });
  fireEvent.click(screen.getByLabelText('确认输出来自上方当前操作系统、目标和命令的一次执行'));
  fireEvent.click(screen.getByRole('button', { name: '解释并记录结果' }));
  expect(screen.getByLabelText('当前终端观察')).toHaveTextContent('api.example.test · Windows');
  fireEvent.click(screen.getByRole('radio', { name: 'Linux' }));
  expect(screen.queryByLabelText('当前终端观察')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('终端检查记录')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /此前检查记录/ }));
  expect(screen.getByLabelText('终端检查记录')).toHaveTextContent('api.example.test · Windows');
  expect(screen.getByLabelText('粘贴命令输出')).toHaveValue('');
  fireEvent.click(screen.getByRole('button', { name: '更正最近命令结果' }));
  expect(screen.getByRole('radio', { name: 'Windows' })).toBeChecked();
  expect(screen.queryByLabelText('终端检查记录')).not.toBeInTheDocument();
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup api.example.test');
  expect(screen.getByRole('button', { name: '解释并记录结果' })).toBeDisabled();
});

it('NetLog explains two separate pastes for the same command and archives the previous observation', () => {
  const onRecordTextChange = jest.fn();
  render(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false} netlogWorkbench
    defaultTarget="api.example.test" defaultOS="macos" onRecordTextChange={onRecordTextChange} /></NavigationProvider>);
  const output = screen.getByLabelText('粘贴命令输出');
  const confirm = screen.getByLabelText('确认输出来自上方当前操作系统、目标和命令的一次执行');
  const explain = screen.getByRole('button', { name: '解释并记录结果' });
  fireEvent.click(confirm);
  expect(explain).toBeDisabled();
  fireEvent.change(output, { target: { value: 'api.example.test canonical name = edge.example.test.\nName: edge.example.test\nAddress: 192.0.2.2' } });
  fireEvent.click(explain);
  expect(screen.getByLabelText('当前终端观察')).toHaveTextContent('本次 DNS 解析正常');
  expect(explain).toBeDisabled();
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup api.example.test');
  fireEvent.change(output, { target: { value: "** server can't find api.example.test: NXDOMAIN" } });
  fireEvent.click(confirm);
  fireEvent.click(explain);
  expect(screen.getByLabelText('当前终端观察')).toHaveTextContent('记录到 DNS 错误或超时');
  expect(screen.queryByLabelText('终端检查记录')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /此前检查记录/ }));
  const history = screen.getByRole('dialog', { name: '此前检查记录' });
  expect(history).toHaveTextContent('本次 DNS 解析正常');
  fireEvent.keyDown(history, { key: 'Escape' });
  fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'other.example.test' } });
  fireEvent.change(output, { target: { value: 'Name: other.example.test\nAddress: 192.0.2.3' } });
  fireEvent.click(confirm);
  fireEvent.click(explain);
  expect(onRecordTextChange.mock.lastCall?.[0]).toContain('/ api.example.test');
  expect(onRecordTextChange.mock.lastCall?.[0]).toContain('/ other.example.test');
  expect(onRecordTextChange.mock.lastCall?.[0]).not.toContain('192.0.2.2');
  expect(onRecordTextChange.mock.lastCall?.[0]).not.toContain('192.0.2.3');
});

it('offers to switch a traceroute check to DNS and explains the pasted answer on confirmation', () => {
  const record = jest.fn();
  render(<NavigationProvider><ManualVerificationGuide owner={{}} category="connect" disabled={false} netlogWorkbench
    defaultTarget="api.example.test" defaultOS="macos" onRecordTextChange={record} /></NavigationProvider>);
  fireEvent.click(screen.getByRole('button', { name: /路由追踪（macOS\/Linux）/ }));
  const paste = screen.getByLabelText('粘贴命令输出');
  const addresses = Array.from({ length: 8 }, (_, index) => `Name: edge.example.test\nAddress: 192.0.2.${index + 1}`);
  const output = ['Server: 127.0.0.1', 'Address: 127.0.0.1#53', '', 'Non-authoritative answer:',
    'api.example.test canonical name = alias.example.test.', 'alias.example.test canonical name = edge.example.test.', ...addresses].join('\n');
  fireEvent.change(paste, { target: { value: output } });
  expect(screen.getByText('检测到DNS 查询（nslookup）输出')).toBeVisible();
  expect(paste).toHaveValue(output);
  expect(screen.getByLabelText('待执行命令')).toHaveValue('traceroute -m 20 -w 1 -q 1 api.example.test');
  expect(screen.queryByRole('button', { name: '解释并记录结果' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '切换到DNS 解析测试并解释' }));
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup api.example.test');
  const observation = screen.getByLabelText('当前终端观察');
  expect(observation).toHaveTextContent(/2.*CNAME/);
  expect(observation).toHaveTextContent(/8 个 IPv4/);
  expect(observation).toHaveTextContent('本次 DNS 解析正常');
  expect(observation).toHaveTextContent('在本机终端粘贴并按回车');
  expect(record.mock.lastCall?.[0]).not.toContain('192.0.2.1');
  fireEvent.click(screen.getByRole('button', { name: '检查网页连接' }));
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nc -z -v -w 5 api.example.test 443');
  expect(screen.getByRole('button', { name: '复制命令' })).toHaveFocus();
  expect(screen.getByText('succeeded')).toBeVisible();
});

it('switches a Windows-only TCP result to the Windows check before recording it', () => {
  const record = jest.fn();
  render(<NavigationProvider><ManualVerificationGuide owner={{}} category="dns" disabled={false} netlogWorkbench
    defaultTarget="api.example.test" defaultOS="macos" onRecordTextChange={record} /></NavigationProvider>);
  fireEvent.change(screen.getByLabelText('粘贴命令输出'), { target: {
    value: 'ComputerName : api.example.test\nRemotePort : 443\nTcpTestSucceeded : True',
  } });
  expect(screen.getByRole('radio', { name: 'macOS' })).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: '切换到Windows 的TCP 443 端口连通性测试并解释' }));
  expect(screen.getByRole('radio', { name: 'Windows' })).toBeChecked();
  expect(screen.getByLabelText('当前终端观察')).toHaveTextContent('TCP 443 连接成功');
  expect(record.mock.lastCall?.[0]).toContain('windows / conn-tcp443 / api.example.test');
});
