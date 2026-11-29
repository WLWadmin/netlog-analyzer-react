import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Input, Modal, Radio } from 'antd';
import {
  buildManualCommand, detectManualOutputKind, interpretManualOutput, manualCommandIds, nextManualCommand,
  TERMINAL_GUIDE, validateManualTarget, type ManualRecord, type VerificationOS,
  buildLocalNetworkCommand, detectVerificationOS,
} from '../../diagnosis/shared/manualVerification';
import type { DiagnosticCategory } from '../../diagnosis/shared/types';
import { useFileViewState } from '../../contexts/useFileViewState';
import { COMMAND_LIBRARY } from '../../diagnosis/shared/commandLibrary';

interface Props {
  owner: object;
  category: DiagnosticCategory;
  disabled: boolean;
  onRecordTextChange?: (text: string) => void;
  onWorse?: () => void;
  netlogWorkbench?: boolean;
  defaultTarget?: string;
  defaultOS?: VerificationOS;
  targetOptions?: Array<{ hostname: string; openRequests: () => void }>;
}

const FEEDBACK = { improved: '恢复正常', unchanged: '仍有问题，不能排除该方向', worse: '情况变差，先停止并回退' };
const OS_LABELS = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };
const OUTPUT_CHECKS = {
  nslookup: { id: 'dns-lookup', label: 'DNS 查询（nslookup）' },
  dig: { id: 'dns-dig', label: 'DNS 详细查询（dig）' },
  'trace-unix': { id: 'conn-traceroute', label: '路由追踪（traceroute）' },
  'trace-windows': { id: 'conn-tracert', label: '路由追踪（tracert）' },
  http: { id: 'http-curl', label: 'HTTP 请求测试（curl）' },
  'tcp-windows': { id: 'conn-tcp443', label: 'TCP 检查（Test-NetConnection）' },
};
function outputCheckId(id: string): string {
  if (id === 'dns-lookup-reference') return 'dns-lookup';
  return id === 'proxy-bypass' ? 'http-curl' : id;
}

function referenceForCheck(id: string) {
  if (id.startsWith('dns-lookup') || id === 'dns-dig') return { label: 'RFC 1034 §3.6.2', url: 'https://www.rfc-editor.org/rfc/rfc1034#section-3.6.2' };
  if (id === 'conn-traceroute') return { label: 'traceroute 手册', url: 'https://man.openbsd.org/traceroute' };
  if (id === 'conn-tracert') return { label: 'Microsoft tracert 文档', url: 'https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/tracert' };
  if (id === 'conn-tcp443') return { label: 'Microsoft Test-NetConnection 文档', url: 'https://learn.microsoft.com/en-us/powershell/module/nettcpip/test-netconnection' };
  return undefined;
}
const ManualVerificationGuide: React.FC<Props> = ({ owner, category, disabled, onRecordTextChange, onWorse, netlogWorkbench = false, defaultTarget, defaultOS, targetOptions }) => {
  const [selectedOS, setOS] = useFileViewState<VerificationOS | undefined>(owner, 'manual-verification', 'os', undefined);
  const os = selectedOS ?? defaultOS ?? detectVerificationOS(navigator.platform);
  const [target, setTarget] = useFileViewState(owner, 'manual-verification', 'target', '');
  const [targetEdited, setTargetEdited] = useFileViewState(owner, 'manual-verification', 'target-edited', false);
  const [records, setRecords] = useFileViewState<ManualRecord[]>(owner, 'manual-verification', 'records', []);
  const [selected, setSelected] = useState<string>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const targetEditor = useRef<HTMLDetailsElement>(null);
  const targetField = useRef<HTMLDivElement>(null);
  const focusTarget = useCallback(() => targetField.current?.querySelector('input')?.focus({ preventScroll: true }), []);
  const [draft, setDraft] = useState('');
  const [approved, setApproved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [executed, setExecuted] = useState(false);
  const copyAttempt = useRef(0);
  const commandField = useRef<HTMLDivElement>(null);
  const focusCopyFor = useRef<string | undefined>(undefined);
  const targetValue = netlogWorkbench && targetEdited ? target : target || defaultTarget || '';
  const host = validateManualTarget(targetValue);
  const tools = useMemo(() => {
    const ids = manualCommandIds(category, os);
    return netlogWorkbench && category !== 'quality'
      ? Array.from(new Set([...ids, 'dns-lookup', 'conn-ping', 'conn-tcp443', 'http-curl',
        os === 'windows' ? 'conn-tracert' : 'conn-traceroute', ...(os === 'windows' ? [] : ['dns-dig']), 'local-dns-config'])) : ids;
  }, [category, os, netlogWorkbench]);
  const next = host ? nextManualCommand(category, os, host, records) : undefined;
  const id = (selected && tools.includes(selected) ? selected : undefined) || next || (netlogWorkbench && !host ? tools[0] : undefined);
  const targetCommand = category !== 'quality' && id && host ? buildManualCommand(id, os, host) : undefined;
  const command = targetCommand || ((id === 'local-dns-config' || (!netlogWorkbench && !host && !target) || category === 'quality') ? buildLocalNetworkCommand(os) : undefined);
  const reason = COMMAND_LIBRARY.find(item => item.id === id)?.description;
  // Keep an observation attached to the exact target, system and check.
  const latest = records.filter(item => item.os === os && item.target === host
    && (!netlogWorkbench || item.id === targetCommand?.id)).slice(-1)[0];
  const baselineRecorded = records.some(item => item.os === os && item.target === host && item.status === 'observed');
  const gated = Boolean(command?.approval && (!approved || !baselineRecorded));
  const explainable = targetCommand && !['conn-ping', 'dns-flush-win', 'dns-flush-mac'].includes(targetCommand.id)
    && (targetCommand.id !== 'conn-tcp443' || os === 'windows');
  const detectedKind = netlogWorkbench && draft.trim() ? detectManualOutputKind(draft) : 'unknown';
  const detected = detectedKind === 'unknown' ? undefined : OUTPUT_CHECKS[detectedKind];
  const detectedPlatforms: VerificationOS[] = detectedKind === 'trace-windows' || detectedKind === 'tcp-windows' ? ['windows']
    : (detectedKind === 'dig' || detectedKind === 'trace-unix') && os === 'windows' ? ['macos', 'linux'] : [os];
  const mismatch = detected && targetCommand && (outputCheckId(targetCommand.id) !== detected.id || !detectedPlatforms.includes(os))
    ? detected : undefined;
  const switchChecks = mismatch && host ? detectedPlatforms.flatMap(platform => {
    const candidate = buildManualCommand(mismatch.id, platform, host);
    return candidate && !candidate.approval ? [{ platform, candidate }] : [];
  }) : [];
  const displayedResult = netlogWorkbench && draft.trim() ? undefined : latest;
  const suggestedCheck = displayedResult?.nextCommandId;
  const nextCheck = suggestedCheck && tools.includes(suggestedCheck) ? suggestedCheck
    : displayedResult?.nextStep ? undefined : next;
  const reference = displayedResult && referenceForCheck(displayedResult.id);
  useEffect(() => {
    copyAttempt.current += 1;
    setDraft(''); setApproved(false); setCopied(false); setCopyFailed(false); setExecuted(false);
    if (id && focusCopyFor.current === id) {
      focusCopyFor.current = undefined;
      commandField.current?.querySelector('button')?.focus();
    }
  }, [owner, os, host, id, disabled]);
  useEffect(() => { setSelected(undefined); setHistoryOpen(false); }, [owner, category]);
  useEffect(() => {
    setSelected(current => current && !tools.includes(current) ? undefined : current);
  }, [tools]);
  useEffect(() => {
    if (!netlogWorkbench || host || category === 'quality' || id === 'local-dns-config' || disabled) return;
    if (!targetField.current?.closest('[hidden]')) focusTarget();
  }, [netlogWorkbench, owner, host, category, id, disabled, focusTarget]);
  useEffect(() => {
    onRecordTextChange?.(records.length ? '命令验证记录（与用户反馈分别记录）：\n' + records.map((item, index) =>
      `${index + 1}. ${item.os} / ${item.id} / ${item.target}：${item.status === 'skipped' ? '跳过，未执行' : item.facts}\n限制：${item.limitation}`
      + `\n用户反馈：${item.feedback ? FEEDBACK[item.feedback] : '未记录'}（不确认根因）`
    ).join('\n') : '尚未记录命令验证结果。');
  }, [records, onRecordTextChange]);
  const record = (skip: boolean, switchToOS?: VerificationOS) => {
    const check = switchToOS ? switchChecks.find(item => item.platform === switchToOS)?.candidate : targetCommand;
    if (!check || !host || disabled || records.length >= 30) return;
    if (!skip && (!draft.trim() || (!switchToOS && (gated || !executed || Boolean(mismatch))))) return;
    const recordOS = switchToOS ?? os;
    const result = skip
      ? { status: 'skipped' as const, signal: 'none' as const, facts: '未执行。', limitation: '跳过不是成功或失败，也不支持排除原因。' }
      : interpretManualOutput(check.id, recordOS, host, draft);
    setRecords(current => [...current, { ...result, id: check.id, os: recordOS, target: host }]);
    if (recordOS !== os) setOS(recordOS);
    setSelected(netlogWorkbench ? check.id : undefined);
    setDraft('');
    setExecuted(false);
  };
  const selectTool = (tool: string) => {
    setSelected(tool);
    if (!host && category !== 'quality' && tool !== 'local-dns-config') {
      if (targetEditor.current) targetEditor.current.open = true;
      focusTarget();
    }
  };
  const targetControls = <div className="manual-target-controls" ref={targetField}>
    {netlogWorkbench && <span className="manual-field-label">目标域名或 IPv4</span>}
    <Input aria-label="验证目标域名" placeholder="例如 example.com" value={targetValue} disabled={disabled}
      onChange={event => { setTarget(event.target.value); if (netlogWorkbench) setTargetEdited(true); }} maxLength={253} />
    {netlogWorkbench && <span className="manual-field-label">终端系统</span>}
    <Radio.Group aria-label="验证操作系统" value={os} disabled={disabled} onChange={event => {
      const value = event.target.value;
      if (value === 'windows' || value === 'macos' || value === 'linux') setOS(value);
    }}>
      <Radio.Button value="windows">Windows</Radio.Button>
      <Radio.Button value="macos">macOS</Radio.Button>
      <Radio.Button value="linux">Linux</Radio.Button>
    </Radio.Group>
    {netlogWorkbench && defaultOS && !selectedOS && <span className="manual-capture-os">来自 NetLog</span>}
  </div>;
  const invalidTarget = targetValue && !host && <Alert type="warning"
    title="请输入合法域名或 IPv4。请去掉 URL 协议、端口和命令参数。" />;
  const checkOptions = tools.map(tool => {
    const label = tool === 'local-dns-config' ? buildLocalNetworkCommand(os).title
      : buildManualCommand(tool, os, host || 'example.com')?.title;
    return label ? <Button key={tool} size={netlogWorkbench ? 'small' : 'middle'}
      aria-pressed={netlogWorkbench ? tool === id : undefined}
      type={netlogWorkbench && tool === id ? 'primary' : 'default'}
      disabled={disabled || records.length >= 30 || latest?.feedback === 'worse'} onClick={() => selectTool(tool)}>{label}</Button> : null;
  });
  const history = records.filter(item => item !== latest);
  const openNextCheck = () => {
    focusCopyFor.current = nextCheck;
    setSelected(nextCheck);
  };
  const nextCheckButton = netlogWorkbench && nextCheck && nextCheck !== id && (
    <Button disabled={disabled} onClick={openNextCheck}>
      {nextCheck === 'conn-tcp443' ? '检查网页连接' : `继续检查：${buildManualCommand(nextCheck, os, host || '')?.title}`}
    </Button>
  );

  const resultContent = netlogWorkbench && command && !explainable ? (
    command.id === 'conn-tcp443' ? <p>终端显示 <code>succeeded</code> 表示本次连上了 443 端口。如果只看到 <code>Connection refused</code> 或超时，本次尝试未连上。连上后，如果网页仍打不开，可以切换到「HTTP 请求测试」。 <a href="https://man.openbsd.org/nc" target="_blank" rel="noreferrer">nc 手册</a></p>
      : <p>此检查目前只提供命令与阅读提示。{command.expected}</p>
  ) : <>
        <p>粘贴前删除账号、Cookie、令牌和 URL 查询串。交接摘要只保留解释结果。</p>
        {records.length >= 30 && <p>已达到本文件引导记录上限；请转交处理或更正最近记录，不再追加重复检查。</p>}
        {targetCommand ? <>
        {netlogWorkbench && targetCommand.id === 'conn-tcp443' && <p>终端里的 <code>TcpTestSucceeded : True</code> 表示本次连上了 443 端口。把包含目标、端口和连接结果的输出粘贴到下方，也可以让页面解释。</p>}
        <Input.TextArea aria-label="粘贴命令输出" placeholder="仅粘贴上方当前命令的一次完整输出" value={draft}
          disabled={disabled || gated} maxLength={16001} autoSize={{ minRows: 3, maxRows: 8 }}
          onChange={event => { setDraft(event.target.value); if (draft.trim()) setExecuted(false); }} />
        {mismatch ? <Alert type="info" title={`检测到${mismatch.label}输出`}
          description={switchChecks.length ? <div className="manual-action-group">{switchChecks.map(({ platform, candidate }) => (
            <Button key={platform} size="small" type="primary" disabled={disabled || records.length >= 30}
              onClick={() => record(false, platform)}>
              切换到{platform !== os ? `${OS_LABELS[platform]} 的` : ''}{candidate.title}并解释
            </Button>
          ))}</div> : '请核对产生这段输出的命令和终端系统。已保留粘贴内容。'} /> : <>
        <Checkbox checked={executed} disabled={disabled || gated} onChange={event => setExecuted(event.target.checked)}>
          确认输出来自上方当前操作系统、目标和命令的一次执行
        </Checkbox>
        <div className="manual-action-group">
        <Button type={netlogWorkbench ? "primary" : "default"} disabled={disabled || gated || !executed || !draft.trim() || records.length >= 30} onClick={() => record(false)}>解释并记录结果</Button>
        <Button disabled={disabled || records.length >= 30} onClick={() => record(true)}>跳过此命令</Button>
        </div>
        </>}
        </> : <p>{command?.id === 'local-dns-config'
          ? '本机配置可交给 IT 复核。请切换到目标检查以解释终端输出。'
          : '选好目标和检查类型后，即可粘贴对应输出。'}</p>}
      {displayedResult && <section aria-label={netlogWorkbench ? '当前终端观察' : undefined}>
        {netlogWorkbench && <p>对应检查 <strong>{buildManualCommand(latest.id, latest.os, latest.target)?.title}</strong> · {latest.target} · {OS_LABELS[latest.os]}</p>}
        <Alert type={latest.status === 'observed' ? 'info' : 'warning'} title={`${netlogWorkbench ? '终端观察' : '验证结果'}：${latest.facts}`}
          description={<>
            {latest.nextStep && <p><strong>下一步</strong> {latest.nextStep}</p>}
            {latest.nextStep && nextCheckButton && <div className="manual-action-group">{nextCheckButton}</div>}
            <p>{latest.limitation}{reference && <> <a href={reference.url} target="_blank" rel="noreferrer">{reference.label}</a></>}</p>
          </>} />
      </section>}
      {displayedResult && latest.status !== 'skipped' && latest === records[records.length - 1] && <>
        <p>用户反馈：{latest.feedback ? FEEDBACK[latest.feedback] : '尚未记录页面是否恢复'}。命令验证与用户反馈都不会确认根因。</p>
        <div className="manual-action-group">
        {(['improved', 'unchanged', 'worse'] as const).map(feedback => <Button key={feedback} disabled={disabled} onClick={() => {
          setRecords(current => current.map((item, index) => index === current.length - 1 ? { ...item, feedback } : item));
          if (feedback === 'worse') onWorse?.();
        }}>{feedback === 'improved' ? '验证后页面恢复' : feedback === 'unchanged' ? '验证后仍有问题' : '验证后变差'}</Button>)}
        </div>
      </>}
      {displayedResult && <div className="manual-action-group">
        {latest === records[records.length - 1] && <Button onClick={() => {
          setRecords(current => current.slice(0, -1)); setSelected(latest.id); setDraft('');
        }}>更正最近命令结果</Button>}
        {!latest.nextStep && nextCheckButton}
      </div>}
      {!netlogWorkbench && host && <p>动态下一步：{next ? buildManualCommand(next, os, host)?.title : '转交 IT，避免无信息增量的重复操作'}</p>}
  </>;
  return (
    <section className={`novice-flow-card manual-verification${netlogWorkbench ? ' manual-verification--netlog' : ''}`} aria-label="人工命令验证">
      <header className="manual-header">
        <div><h3>终端命令引导</h3><p>网页只复制命令，检查由你在本机终端执行。</p></div>
        {netlogWorkbench && <Button size="small" disabled={!history.length} onClick={() => setHistoryOpen(true)}>
          此前检查记录{history.length > 0 ? `（${history.length}）` : ''}
        </Button>}
      </header>
      {category === 'quality' && <p><strong>优先补充完整采集</strong>。先保留本机配置，再采集完整复现过程。</p>}
      {netlogWorkbench && <>
        {targetOptions && <div className="manual-domain-options">
          <h4>问题域名</h4>
          {targetOptions.length ? <ul>{targetOptions.map(({ hostname, openRequests }) => (
            <li key={hostname}>
              <Button size="small" aria-pressed={host === hostname} disabled={disabled}
                type={host === hostname ? 'primary' : 'default'} onClick={() => {
                  setTarget(hostname);
                  setTargetEdited(true);
                }}>{hostname}</Button>
              <Button type="link" size="small" aria-label={`查看请求 · ${hostname}`} onClick={openRequests}>查看请求</Button>
            </li>
          ))}</ul> : <p>当前文件未列出有失败或慢请求的可验证域名，可手动填写目标。</p>}
        </div>}
        {targetControls}
        {invalidTarget}
        <div className="manual-check-selector">
          <span className="manual-field-label">检查类型</span>
          <div className="manual-action-group manual-checks" role="group" aria-label="检查类型">{checkOptions}</div>
        </div>
      </>}
      {!netlogWorkbench && selected && !host && category !== 'quality' && <p role="status">
        已选择{reason ? COMMAND_LIBRARY.find(item => item.id === id)?.title : ''}。请填写目标域名或 IPv4。
      </p>}
      {command ? <>
        <div className="manual-command-heading">
          <h4 className="manual-default-check">{command.title}</h4>
          {netlogWorkbench && reason && <p>{reason}</p>}
        </div>
        {!netlogWorkbench && <>
          <p>检查理由：{targetCommand ? reason : '本机配置检查独立于 Ping / DNS 目标检查，用于读取本机 DNS 配置供复核。'}</p>
          <p>目标：{targetCommand ? host : '本机配置'} · {OS_LABELS[os]}</p>
        </>}
        {netlogWorkbench && !command.approval ? <details className="manual-command-notes">
          <summary>工具要求与结果边界</summary>
          <p>{command.prerequisite} {command.risk}</p>
          <p>{command.expected} {command.rollback}</p>
        </details> : <p><strong>前置条件</strong> {command.prerequisite} {command.risk} {command.rollback}</p>}
        {command.approval && <Checkbox checked={approved} disabled={disabled} onChange={event => setApproved(event.target.checked)}>
          已先采集证据、记录原配置并获得组织许可；清缓存时具备管理员权限
        </Checkbox>}
        {command.approval && !baselineRecorded && <p>先完成一项 L1 检查并记录可解释的输出，再执行此操作。</p>}
        <div ref={commandField} className={netlogWorkbench ? 'manual-command-line' : undefined}>
        <Input.TextArea aria-label="待执行命令" value={command.command} readOnly autoSize />
        <div className="manual-action-group">
        <Button type="primary" disabled={disabled || gated} onClick={async () => {
          const attempt = ++copyAttempt.current;
          try {
            await navigator.clipboard.writeText(command.command);
            if (attempt === copyAttempt.current) { setCopied(true); setCopyFailed(false); }
          } catch {
            if (attempt !== copyAttempt.current) return;
            setCopied(false); setCopyFailed(true);
            const field = commandField.current?.querySelector('textarea');
            field?.focus(); field?.select();
          }
        }}>{copied ? '命令已复制' : netlogWorkbench ? '复制命令' : '复制命令（也可手动选择）'}</Button>
        </div>
        </div>
        {copyFailed && <p role="status">自动复制不可用，已选中完整命令；请按 {os === 'macos' ? '⌘+C' : 'Ctrl+C'} 手动复制，再在本机终端粘贴执行。</p>}
        {netlogWorkbench && copied && <p role="status">命令已复制。请在本机终端粘贴，按 Enter / Return 执行。</p>}
        {netlogWorkbench ? <p className="manual-terminal-hint">{TERMINAL_GUIDE[os]} 等命令结束后复制输出。</p>
          : <><ol className="manual-terminal-steps">
            <li>{TERMINAL_GUIDE[os]}</li>
            <li>复制命令并在终端执行。停止检查可按 Ctrl+C。</li>
          </ol><p>预期：{command.expected}</p></>}
      </> : <p role="status">{!host ? '填写目标后即可生成命令。' : '请选择检查类型，或带现有结果转交 IT。'}</p>}
      {!netlogWorkbench && <details ref={targetEditor} className="manual-toolbox manual-target-editor"><summary>更换目标或操作系统（可选）</summary>
        {targetControls}{invalidTarget}
      </details>}
      {netlogWorkbench ? <section className="manual-results">
          <h4>{command && !explainable ? '如何阅读输出' : '粘贴输出并解释'}</h4>{resultContent}
        </section> : <details className="manual-toolbox manual-results">
          <summary>解释与记录终端结果（可选）</summary>{resultContent}
        </details>}
      {netlogWorkbench && <Modal title="此前检查记录" open={historyOpen} width={540} footer={null} destroyOnHidden
        onCancel={() => setHistoryOpen(false)}>
        <ol className="manual-history" aria-label="终端检查记录">
          {history.map((item, index) => <li key={index}>
            <strong>{buildManualCommand(item.id, item.os, item.target)?.title} · {item.target} · {OS_LABELS[item.os]}</strong>
            <code>{buildManualCommand(item.id, item.os, item.target)?.command}</code>
            <p>{item.facts} {item.limitation}</p>
            {item.feedback && <p>{FEEDBACK[item.feedback]}</p>}
            {item === records[records.length - 1] && <Button size="small" onClick={() => {
              setRecords(current => current.slice(0, -1));
              setOS(item.os); setTarget(item.target); setTargetEdited(true); setSelected(item.id);
              setHistoryOpen(false);
            }}>更正最近命令结果</Button>}
          </li>)}
        </ol>
      </Modal>}
      {!netlogWorkbench && tools.length > 0 && <div className="manual-check-selector">
        <span className="manual-field-label">切换检查</span>
        <div className="manual-action-group" role="group" aria-label="切换检查">{checkOptions}</div>
      </div>}
      <p>如果问题仍能复现且当前证据不足，请在操作前开始重新采集，复现结束后保存文件。</p>
    </section>
  );
};
export default ManualVerificationGuide;
