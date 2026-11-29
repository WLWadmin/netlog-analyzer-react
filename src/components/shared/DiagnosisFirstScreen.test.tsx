import React from 'react';
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DiagnosisCoverage, FinalDiagnosisSummary, DiagnosticCard } from '../../diagnosis/shared';
import { buildFinalDiagnosisSummary } from '../../diagnosis/shared/finalSummaryBuilder';
import DiagnosisCoveragePanel from './DiagnosisCoveragePanel';
import IncidentEpisodeList from './IncidentEpisodeList';
import FinalDiagnosisPanel from './FinalDiagnosisPanel';
import { parseHar } from '../../harParser';
import { diagnoseHar } from '../../harDiagnosis';
import { buildHarDiagnosisSummary } from '../../diagnosis/shared/fromHar';
import { NavigationProvider } from '../../contexts/NavigationContext';

jest.mock('antd', () => {
  const Input = (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />;
  Input.TextArea = ({ autoSize, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { autoSize?: unknown }) => <textarea {...props} />;
  const Collapse = ({ items, children }: { items?: Array<{ key: string; label: React.ReactNode; children: React.ReactNode }>; children?: React.ReactNode }) => (
    <section>
      {items?.map(item => <div key={item.key}><h4>{item.label}</h4></div>)}
      {children}
    </section>
  );
  Collapse.Panel = ({ header, children }: { header: React.ReactNode; children: React.ReactNode }) => <section><h4>{header}</h4>{children}</section>;
  return {
    Card: ({ title, children }: { title?: React.ReactNode; children?: React.ReactNode }) => <section><h3>{title}</h3>{children}</section>,
    Progress: ({ percent, format }: { percent: number; format?: () => React.ReactNode }) => <div>{format ? format() : `${percent}%`}</div>,
    Tag: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
    Button: ({ children, onClick, disabled }: { children?: React.ReactNode; onClick?: () => void; disabled?: boolean }) => <button disabled={disabled} onClick={onClick}>{children}</button>,
    Alert: ({ message, title, description }: { message?: React.ReactNode; title?: React.ReactNode; description?: React.ReactNode }) => <div>{title || message}{description}</div>,
    Input,
    Radio: jest.requireActual('antd').Radio,
    Collapse,
    Modal: ({ children, footer, open = true, title, onCancel }: {
      children: React.ReactNode; footer: React.ReactNode; open?: boolean; title?: string; onCancel?: () => void;
    }) => open ? <div role="dialog" aria-label={title} onKeyDown={event => {
      if (event.key === 'Escape') onCancel?.();
    }}>{children}{footer}</div> : null,
    Checkbox: ({ children, checked, onChange }: { children: React.ReactNode; checked: boolean; onChange: React.ChangeEventHandler<HTMLInputElement> }) =>
      <label><input type="checkbox" checked={checked} onChange={onChange} />{children}</label>,
    message: { warning: jest.fn(), success: jest.fn(), error: jest.fn(), info: jest.fn() },
  };
});

jest.mock('@ant-design/icons', () => {
  const Icon = () => <span />;
  return new Proxy({}, { get: () => Icon });
});

function finalSummary(): FinalDiagnosisSummary {
  return {
    mode: 'combined',
    status: 'has-conclusion',
    executiveSummary: 'DNS 解析失败是当前最值得先看的一组事件。',
    headline: [],
    rootCauseClusters: [{
      id: 'episode-dns-1',
      category: 'dns',
      title: 'dns 类故障事件',
      kind: 'highly-likely',
      summary: '在 1000ms 至 5200ms，1 个域名出现 DNS 解析失败，影响 2 个请求。影响范围：单域名影响。',
      cards: [{
        id: 'dns-card',
        source: 'combined',
        category: 'dns',
        severity: 'critical',
        confidence: 'high',
        title: 'DNS 失败',
        conclusion: 'api.example.test DNS 失败',
        scope: { type: 'single-domain', summary: '2 请求', affectedRequestCount: 2, affectedDomainCount: 1 },
        evidence: [{ label: '错误码', value: '-105', source: 'netlog', requestIds: [1, 2], sourceIds: [10] }],
        actions: [],
        relatedRequestIds: [1, 2],
        relatedSourceIds: [10],
      }],
      keyEvidence: [{ label: '错误码', value: '-105', source: 'netlog', requestIds: [1, 2] }],
      actions: [],
      affectedRequestCount: 2,
      affectedDomainCount: 1,
      confidence: 'high',
      score: 100,
    }],
    actionPlan: [],
    missingInfo: [],
    expertCards: [{
      id: 'dns-card',
      source: 'combined',
      category: 'dns',
      severity: 'critical',
      confidence: 'high',
      title: 'DNS 失败',
      conclusion: 'api.example.test DNS 失败',
      scope: { type: 'single-domain', summary: '2 请求', affectedRequestCount: 2, affectedDomainCount: 1 },
      evidence: [{ label: '错误码', value: '-105', source: 'netlog', requestIds: [1, 2] }],
      actions: [],
      relatedRequestIds: [1, 2],
    }],
  };
}

describe('NetLog overview terminal paths', () => {
  const cases = [
    { category: 'dns', check: 'DNS 解析测试', ping: false, http: false,
      output: 'Name: api.example.test\nAddress: 192.0.2.2', next: 'TCP 443 端口连通性测试' },
    { category: 'connect', check: 'Ping 连通性测试', ping: true, http: false,
      output: '4 packets transmitted, 4 received, 0% packet loss', next: 'DNS 解析测试' },
    { category: 'server', check: 'HTTP 请求测试', ping: false, http: true,
      output: 'HTTP 403 | Time: 1s | DNS: 0.1s | Connect: 0.2s | TLS: 0.3s | TTFB: 0.8s', next: 'DNS 解析测试' },
  ] as const;
  function checkPingReadingHelp() {
    expect(screen.getByText(/此检查目前只提供命令与阅读提示/)).toBeVisible();
    expect(screen.queryByLabelText('粘贴命令输出')).not.toBeInTheDocument();
  }

  const checkNextView = {
    dns() {
      expect(screen.getByText('succeeded')).toBeVisible();
    },
    server() {
      expect(screen.getByLabelText('粘贴命令输出')).toHaveValue('');
      expect(screen.getByRole('button', { name: '解释并记录结果' })).toBeDisabled();
    },
  };

  function checkCommandObservation({ category, http, output, next }: {
    category: 'dns' | 'server'; http: boolean; output: string; next: string;
  }) {
    const command = (screen.getByLabelText('待执行命令') as HTMLTextAreaElement).value;
    expect(screen.getByLabelText('粘贴命令输出')).toBeVisible();
    fireEvent.change(screen.getByLabelText('粘贴命令输出'), { target: { value: output } });
    fireEvent.click(screen.getByLabelText('确认输出来自上方当前操作系统、目标和命令的一次执行'));
    fireEvent.click(screen.getByRole('button', { name: '解释并记录结果' }));
    expect(screen.getByLabelText('待执行命令')).toHaveValue(command);
    expect(screen.getByLabelText('当前终端观察')).toHaveTextContent('api.example.test · Linux');
    expect(screen.getByLabelText('当前终端观察').textContent?.includes('4xx')).toBe(http);
    expect(screen.getByLabelText('当前终端观察')).toHaveTextContent(category === 'dns'
      ? '网页能否访问还要看后续连接和响应' : '不等于浏览器路径、页面恢复或根因');
    fireEvent.click(screen.getByRole('button', { name: category === 'dns' ? '检查网页连接' : `继续检查：${next}` }));
    expect(screen.queryByLabelText('当前终端观察')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('终端检查记录')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /此前检查记录/ }));
    expect(screen.getByLabelText('终端检查记录')).toHaveTextContent(command);
    expect(screen.getByLabelText('终端检查记录')).toHaveTextContent('api.example.test · Linux');
    fireEvent.keyDown(screen.getByRole('dialog', { name: '此前检查记录' }), { key: 'Escape' });
    checkNextView[category]();
    expect(screen.getByRole('button', { name: '暂停引导' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '暂停引导' }));
    expect(screen.getByRole('button', { name: /复制命令/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: '恢复引导' })).toBeInTheDocument();
  }

  it.each(cases.flatMap(item => [false, true].map(missing => ({ ...item, missing }))))(
    'starts at overview for $check (missing=$missing) and copies three platform commands',
    async ({ category, check, ping, http, output, next, missing }) => {
      const summary = buildFinalDiagnosisSummary({
        cards: [{
          id: 'terminal-evidence', source: 'netlog', category, severity: 'critical', confidence: 'high',
          title: '请求需要复核', conclusion: '浏览器请求异常，需要终端观察',
          scope: { type: 'single-domain', summary: '一个请求', affectedRequestCount: 1, affectedDomainCount: 1 },
          evidence: [{ label: '原证据', value: '需要复核', source: 'netlog', requestIds: [42], sourceIds: [142], eventIds: ['8'] }],
          relatedRequestIds: [42], relatedSourceIds: [142], actions: [],
        }],
        overallSeverity: 'critical', quality: { source: 'netlog', isDiagnosable: true, issues: [] },
      }, 'netlog');
      const previous = navigator.clipboard;
      const writeText = jest.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      try {
        render(<NavigationProvider><FinalDiagnosisPanel finalSummary={summary} netlogWorkbench
          netlogRequests={missing ? [] : [{ id: 42, url: 'https://api.example.test/private?FAKE_KEY=FAKE_VALUE',
            method: 'GET', startTime: 1, timeline: {}, events: [] }]}
          onOpenHarRequests={() => undefined} onOpenNetlogEvidence={() => undefined} /></NavigationProvider>);
        const guide = screen.getByLabelText('人工命令验证');
        expect(within(guide).getByRole('heading', { name: '终端命令引导' })).toBeVisible();
        expect(within(guide).getByRole('button', { name: check })).toBeVisible();
        expect(screen.getByRole('button', { name: '原事件 8' })).toBeInTheDocument();
        // This assertion checks placement before the disclosure controls.
        // eslint-disable-next-line testing-library/no-node-access
        expect(guide.previousElementSibling).toBeNull();
        expect(Boolean(screen.queryByLabelText('待执行命令'))).toBe(!missing);
        // eslint-disable-next-line testing-library/no-node-access -- Compare autofocus across both target states.
        expect(document.activeElement === screen.getByLabelText('验证目标域名')).toBe(missing);
        fireEvent.click(within(guide).getByRole('button', { name: check }));
        if (missing) fireEvent.change(screen.getByLabelText('验证目标域名'), { target: { value: 'api.example.test' } });
        for (const os of ['Windows', 'macOS', 'Linux']) {
          fireEvent.click(screen.getByRole('radio', { name: os }));
          const expected = http
            ? `${os === 'Windows' ? 'curl.exe' : 'curl'} --head --silent --show-error --connect-timeout 5 --max-time 15 -o ${os === 'Windows' ? 'NUL' : '/dev/null'} -w "HTTP %{http_code} | Time: %{time_total}s | DNS: %{time_namelookup}s | Connect: %{time_connect}s | TLS: %{time_appconnect}s | TTFB: %{time_starttransfer}s" https://api.example.test/`
            : ping ? `ping ${os === 'Windows' ? '-n' : '-c'} 4 api.example.test` : 'nslookup api.example.test';
          expect(screen.getByLabelText('待执行命令')).toHaveValue(expected);
          expect(guide).not.toHaveTextContent('OpenSSL');
          fireEvent.click(within(guide).getByRole('button', { name: /复制命令|命令已复制/ }));
          await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(expected));
        }
        if (ping) {
          checkPingReadingHelp();
          return;
        }
        checkCommandObservation({ category, http, output, next });
      } finally { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: previous }); }
    });
});

it('prioritizes browser collection when the final evidence model is insufficient', () => {
  const summary = finalSummary();
  summary.status = 'insufficient-data';
  render(<FinalDiagnosisPanel finalSummary={summary} hideReferenceConclusions />);
  expect(screen.getByText('优先补充完整采集')).toBeInTheDocument();
  expect(screen.getByLabelText('待执行命令')).toHaveValue('ipconfig /all');
  expect(screen.queryByText('nslookup <目标域名>', { selector: 'code' })).not.toBeInTheDocument();
});

it('uses the primary conclusion request host instead of the first request in a multi-domain HAR', () => {
  const har = parseHar({ log: { entries: [
    { request: { url: 'https://unrelated.example.test/' }, response: { status: 200 }, time: 20,
      timings: { blocked: 0, dns: 0, connect: 0, ssl: 0, send: 0, wait: 20, receive: 0 } },
    { request: { url: 'https://failed.example.test/private?FAKE_KEY=FAKE_VALUE' }, response: { status: 0 },
      _netError: 'ERR_CONNECTION_RESET', time: 200,
      timings: { blocked: 0, dns: 0, connect: 0, ssl: 0, send: 0, wait: 200, receive: 0 } },
  ] } });
  const summary = buildFinalDiagnosisSummary(buildHarDiagnosisSummary(har, diagnoseHar(har)), 'har');
  expect(summary.headline[0].category).toBe('connect');
  render(<FinalDiagnosisPanel finalSummary={summary} harRequests={har.entries} hideReferenceConclusions />);
  expect(screen.getByLabelText('待执行命令')).toHaveValue('nslookup failed.example.test');
});

it('shows and copies lower-bound request counts for primary and secondary incidents', async () => {
  const summary = finalSummary();
  Object.assign(summary.rootCauseClusters[0], { requestCountIsLowerBound: true });
  summary.rootCauseClusters.push({ ...summary.rootCauseClusters[0], id: 'secondary', affectedRequestCount: 3 });
  const { container } = render(<IncidentEpisodeList finalSummary={summary} />);
  expect(container).toHaveTextContent('至少 2 请求');
  expect(container).toHaveTextContent('至少 3 请求');
  render(<FinalDiagnosisPanel finalSummary={summary} />);
  fireEvent.click(screen.getByRole('button', { name: '复制给 IT / 客服' }));
  const copy = await screen.findByLabelText('手动选择以下全文复制');
  expect(copy).toHaveProperty('value', expect.stringContaining('影响：至少 2 个请求 / 1 个域名'));
  expect(copy).toHaveProperty('value', expect.stringContaining('影响：至少 3 个请求 / 1 个域名'));
});

it.each([
  ['unknown', undefined, [], '请求数无可用数据'],
  ['explicit zero', 0, [], '0 个请求'],
  ['positive', 2, [1, 2], '2 个请求'],
  ['lower bound', 3, [1], '至少 3 个请求'],
] as const)('preserves %s from card through final cluster, episode label and copy', async (_, count, ids, expected) => {
  const diagnosticCard: DiagnosticCard = {
    id: 'count-card', source: 'netlog', category: 'dns', severity: 'warning', confidence: 'medium',
    title: 'DNS 异常', conclusion: 'api.example.test DNS 异常',
    scope: { type: 'single-domain', summary: 'api.example.test', affectedRequestCount: count },
    evidence: [{ label: 'DNS', value: 'api.example.test', source: 'netlog', requestIds: [...ids] }],
    relatedRequestIds: [...ids], actions: [],
  };
  const result = buildFinalDiagnosisSummary({
    cards: [diagnosticCard], overallSeverity: 'warning',
    quality: { source: 'netlog', isDiagnosable: true, issues: [] },
  }, 'netlog');
  expect(result.rootCauseClusters).toHaveLength(1);
  const cluster = result.rootCauseClusters[0];
  expect(cluster.requestCountIsKnown).toBe(count !== undefined || ids.length > 0);
  expect(cluster.summary).toContain(expected);
  const { container } = render(<IncidentEpisodeList finalSummary={result} />);
  expect(container).toHaveTextContent(expected.replace('个请求', '请求'));
  render(<FinalDiagnosisPanel finalSummary={result} />);
  fireEvent.click(screen.getByRole('button', { name: '复制给 IT / 客服' }));
  const copy = await screen.findByLabelText('手动选择以下全文复制');
  expect(copy).toHaveProperty('value', expect.stringContaining(`影响：${expected} /`));
});

it('does not infer single-request scope from an unknown zero count', () => {
  const summary = finalSummary();
  const cluster = summary.rootCauseClusters[0];
  cluster.cards[0].scope.type = 'unknown';
  cluster.summary = '无可用范围信息';
  cluster.affectedRequestCount = 0;
  cluster.requestCountIsKnown = false;
  const { container, rerender } = render(<IncidentEpisodeList finalSummary={summary} />);
  expect(container).toHaveTextContent('未知范围');
  expect(container).not.toHaveTextContent('单请求');
  cluster.cards[0].scope.type = 'single-domain';
  rerender(<IncidentEpisodeList finalSummary={summary} />);
  expect(container).toHaveTextContent('单域名');
});

const coverage: DiagnosisCoverage = {
  totalAbnormalObjects: 2,
  explained: 1,
  partiallyExplained: 1,
  unexplained: 0,
  excluded: 0,
  coverageRate: 1,
  denominatorMayBeIncomplete: false,
  unexplainedRequestIds: [],
  unexplainedSourceIds: [],
  reasons: [],
};

describe('Diagnosis first screen components', () => {
  it('renders object-level diagnosis coverage', () => {
    render(<DiagnosisCoveragePanel coverage={coverage} />);

    expect(screen.getByText('已确认异常对象的解释覆盖率')).toBeInTheDocument();
    expect(screen.getByText(/已解释：/)).toBeInTheDocument();
  });

  it('renders primary episode and evidence navigation buttons', () => {
    render(<IncidentEpisodeList finalSummary={finalSummary()} onOpenHarRequests={jest.fn()} onOpenNetlogEvidence={jest.fn()} />);

    expect(screen.getByText('重点线索（供 IT / 研发核验）')).toBeInTheDocument();
    expect(screen.getByText('dns 类故障事件')).toBeInTheDocument();
    expect(screen.getByText(/查看 HAR 请求/)).toBeEnabled();
    expect(screen.getByText(/查看 NetLog 证据/)).toBeEnabled();
  });

  it('opens only real request and source evidence from the conclusion', () => {
    const summary = finalSummary();
    summary.headline = [{
      id: 'dns-conclusion', kind: 'symptom-only', source: 'combined', category: 'dns',
      title: 'DNS 异常', problem: '请求解析失败。', reason: '记录到 -105。', impact: '影响 2 个请求。',
      confidence: 'medium', confidenceText: '中', keyEvidence: [{ label: '错误码', value: '-105', source: 'netlog', requestIds: [1, 2], eventIds: ['event-8'] }],
      missingInfo: [], relatedCardIds: ['dns-card'], score: 50, displayRank: 1, userFacingSummary: 'DNS 异常',
    }];
    summary.expertCards[0].relatedSourceIds = [10];
    const onOpenHarRequests = jest.fn();
    const onOpenNetlogEvidence = jest.fn();
    const { rerender } = render(<FinalDiagnosisPanel finalSummary={summary} hideReferenceConclusions onOpenHarRequests={onOpenHarRequests} onOpenNetlogEvidence={onOpenNetlogEvidence} />);

    fireEvent.click(screen.getByRole('button', { name: '查看关联请求' }));
    fireEvent.click(screen.getByRole('button', { name: '查看 NetLog 证据' }));
    expect(onOpenHarRequests).toHaveBeenCalledWith([1, 2]);
    expect(onOpenNetlogEvidence).toHaveBeenCalledWith([10], ['event-8']);

    summary.expertCards[0].relatedSourceIds = [];
    summary.headline[0].keyEvidence = [{ label: 'HTTP 状态', value: '503', source: 'har', requestIds: [1] }];
    rerender(<FinalDiagnosisPanel finalSummary={summary} hideReferenceConclusions onOpenHarRequests={onOpenHarRequests} onOpenNetlogEvidence={onOpenNetlogEvidence} />);
    expect(screen.queryByRole('button', { name: '查看 NetLog 证据' })).not.toBeInTheDocument();
  });

  it('offers the complete handoff text when browser clipboard is unavailable', async () => {
    const summary = finalSummary();
    summary.missingInfo = [{ id: 'missing-source', title: '缺少关联 source', reason: '当前只有 HAR', recommendation: '补采同次 NetLog' }];
    summary.executiveSummary = '请求 https://example.test/api?token=FAKE_TOKEN_VALUE 失败';
    const previousClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    try {
      render(<FinalDiagnosisPanel finalSummary={summary} hideReferenceConclusions />);
      fireEvent.click(screen.getByRole('button', { name: '复制给 IT / 客服' }));
      const fallback = await screen.findByLabelText('手动选择以下全文复制');
      expect((fallback as HTMLTextAreaElement).value).toContain('缺少关联 source：补采同次 NetLog');
      expect((fallback as HTMLTextAreaElement).value).toContain('用户已尝试：');
      expect((fallback as HTMLTextAreaElement).value).not.toContain('FAKE_TOKEN_VALUE');
      expect((fallback as HTMLTextAreaElement).value).toContain('example.test');
      fireEvent.click(screen.getByRole('button', { name: '导出交接摘要' }));
      expect(screen.queryByRole('checkbox')).toBeNull();
      expect(screen.getByText('TXT')).toBeInTheDocument();
      expect(screen.getByText('当前诊断结果：IT / 客服交接摘要')).toBeInTheDocument();
      const expertPreview = screen.getByRole('textbox', { name: '导出内容' }) as HTMLTextAreaElement;
      expect(expertPreview.value).toContain('example.test');
      expect(expertPreview.value).not.toContain('FAKE_TOKEN_VALUE');
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: previousClipboard });
    }
  });

  it('first guides the novice through one recovery action, then shows the matching owner', () => {
    const summary = finalSummary();
    summary.headline = [{
      id: 'final-dns',
      kind: 'highly-likely',
      source: 'combined',
      category: 'dns',
      title: 'DNS 解析失败',
      problem: '问题域名无法完成 DNS 解析。',
      reason: 'NetLog 记录到 DNS 错误码 -105。',
      impact: '影响 2 个请求。',
      confidence: 'high',
      confidenceText: '高',
      primaryAction: { id: 'switch-network', title: '切换网络验证 DNS', detail: '切到手机热点后重新访问。', priority: 1, sourceCardId: 'dns-card' },
      keyEvidence: [],
      missingInfo: [],
      relatedCardIds: ['dns-card'],
      score: 100,
      displayRank: 1,
      userFacingSummary: '高度疑似：DNS 解析失败',
    }];
    summary.actionPlan = [
      { role: 'user', title: '用户先做', priority: 1, actions: [{ id: 'switch-network', title: '切换网络验证 DNS', detail: '切到手机热点后重新访问。', priority: 1, sourceCardId: 'dns-card' }] },
      { role: 'it', title: 'IT / 网络管理员处理', priority: 2, actions: [{ id: 'dns-lookup', title: '查询域名解析结果', detail: '对比公司 DNS 与公共 DNS 返回。', priority: 1, sourceCardId: 'dns-card' }] },
    ];

    render(
      <FinalDiagnosisPanel
        finalSummary={summary}
        coverage={coverage}
        hideReferenceConclusions
        evidenceButton={{ text: '查看关键证据', onClick: jest.fn() }}
      />
    );

    expect(screen.getByText('网络问题处理')).toBeInTheDocument();
    expect(screen.getByText('发生了什么')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'DNS 解析失败' })).toBeInTheDocument();
    expect(screen.getByText('问题域名无法完成 DNS 解析。', { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByText('影响范围：影响 2 个请求。')).toBeInTheDocument();
    expect(screen.getByText('为什么这样判断')).toBeInTheDocument();
    expect(screen.getByText('支持证据')).toBeInTheDocument();
    expect(screen.getByText('反证 / 限制')).toBeInTheDocument();
    expect(screen.getByText('还缺什么')).toBeInTheDocument();
    expect(screen.getByText('现在先做这一件事')).toBeInTheDocument();
    expect(screen.getByText('切换网络验证 DNS')).toBeInTheDocument();
    expect(screen.getByText('具体怎么做')).toBeInTheDocument();
    expect(screen.getByText('预期观察')).toBeInTheDocument();
    expect(screen.getByText('回退方法')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '恢复正常了' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '还是有问题' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '变得更差' })).toBeEnabled();
    expect(screen.queryByText('高度疑似：DNS 解析失败')).not.toBeInTheDocument();
    expect(screen.queryByText('按角色操作')).not.toBeInTheDocument();
    expect(screen.queryByText('查看关键证据')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '恢复正常了' }));

    expect(screen.getByText('用户反馈：恢复正常')).toBeInTheDocument();
    expect(screen.getByText('这个方向值得继续核验')).toBeInTheDocument();
    expect(screen.getByText('现在怎么继续使用')).toBeInTheDocument();
    expect(screen.getByText('如何复核与彻底解决')).toBeInTheDocument();
    expect(screen.getByText('建议交给对应角色继续核验')).toBeInTheDocument();
    expect(screen.getByText(/查询域名解析结果/)).toBeInTheDocument();
    expect(screen.getByText('IT / 研发信息（小白无需查看）')).toBeInTheDocument();
    expect(screen.getByText('高度疑似 · 高')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '更正上次结果' }));
    expect(screen.getByRole('button', { name: '恢复正常了' })).toBeEnabled();
    expect(screen.getByText('尚未记录操作结果。')).toBeInTheDocument();
  });

  it('requires restoring the original proxy setting before trying the next direction', () => {
    const summary = finalSummary();
    summary.headline = [{
      id: 'final-proxy',
      kind: 'needs-more-data',
      source: 'netlog',
      category: 'proxy',
      title: '代理待验证',
      problem: '当前存在代理配置。',
      reason: '记录到 fixed_servers。',
      impact: '可能影响访问。',
      confidence: 'medium',
      confidenceText: '中',
      keyEvidence: [],
      missingInfo: [],
      relatedCardIds: ['proxy-card'],
      score: 60,
      displayRank: 1,
      userFacingSummary: '代理可能影响访问',
    }];
    summary.expertCards.unshift({
      id: 'proxy-card',
      source: 'netlog',
      category: 'proxy',
      severity: 'info',
      confidence: 'high',
      title: '检测到代理',
      conclusion: '当前存在代理配置',
      scope: { type: 'global', summary: '全局' },
      evidence: [],
      actions: [],
    });
    summary.actionPlan = [{
      role: 'user',
      title: '用户先做',
      priority: 1,
      actions: [
        { id: 'proxy-off', title: '临时关闭代理/VPN后重试', detail: '临时关闭后重新访问。', priority: 1, sourceCardId: 'proxy-card' },
        { id: 'switch-network', title: '切换网络验证 DNS', detail: '切到手机热点后重新访问。', priority: 2, sourceCardId: 'dns-card' },
      ],
    }];

    render(<FinalDiagnosisPanel finalSummary={summary} hideReferenceConclusions />);
    fireEvent.click(screen.getByRole('button', { name: '还是有问题' }));

    expect(screen.getByText('先恢复原状态，再继续验证')).toBeInTheDocument();
    expect(screen.getByText(/重新开启公司要求的代理或 VPN/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '已恢复原设置，继续定位' }));
    expect(screen.getByText('切换网络验证 DNS')).toBeInTheDocument();
  });

  it('hands server-side failures directly to backend without asking the novice to change settings', () => {
    const summary = finalSummary();
    summary.headline = [{
      id: 'final-server',
      kind: 'symptom-only',
      source: 'har',
      category: 'server',
      title: '服务端错误',
      problem: '服务端返回 500。',
      reason: 'HAR 记录到 HTTP 500。',
      impact: '接口不可用。',
      confidence: 'high',
      confidenceText: '高',
      keyEvidence: [],
      missingInfo: [],
      relatedCardIds: ['server-card'],
      score: 90,
      displayRank: 1,
      userFacingSummary: '服务端返回错误',
    }];
    summary.expertCards = [{
      id: 'server-card',
      source: 'har',
      category: 'server',
      severity: 'critical',
      confidence: 'high',
      title: 'HTTP 500',
      conclusion: '服务端返回错误',
      scope: { type: 'server-side', summary: '单接口' },
      evidence: [],
      actions: [],
    }];
    summary.actionPlan = [{
      role: 'backend',
      title: '后端处理',
      priority: 3,
      actions: [{ id: 'server-log', title: '查询服务端日志和耗时', detail: '按请求时间检查服务端日志。', priority: 1, sourceCardId: 'server-card' }],
    }];

    render(<FinalDiagnosisPanel finalSummary={summary} hideReferenceConclusions />);

    expect(screen.getByText('服务端返回 500。', { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByText('用户侧暂时不用再改设置')).toBeInTheDocument();
    expect(screen.getByText(/后端：/)).toBeInTheDocument();
    expect(screen.queryByText('先做这一件事')).not.toBeInTheDocument();
  });

  it('uses theme variables instead of light-only backgrounds on the novice flow', () => {
    const summary = finalSummary();
    summary.headline = [{
      id: 'final-proxy-theme',
      kind: 'needs-more-data',
      source: 'netlog',
      category: 'proxy',
      title: '代理待验证',
      problem: '当前存在代理配置。',
      reason: '记录到 fixed_servers。',
      impact: '可能影响访问。',
      confidence: 'medium',
      confidenceText: '中',
      keyEvidence: [],
      missingInfo: [],
      relatedCardIds: ['proxy-card'],
      score: 60,
      displayRank: 1,
      userFacingSummary: '代理可能影响访问',
    }];
    summary.expertCards.unshift({
      id: 'proxy-card',
      source: 'netlog',
      category: 'proxy',
      severity: 'info',
      confidence: 'high',
      title: '检测到代理',
      conclusion: '当前存在代理配置',
      scope: { type: 'global', summary: '全局' },
      evidence: [],
      actions: [],
    });
    summary.actionPlan = [{
      role: 'user',
      title: '用户先做',
      priority: 1,
      actions: [{ id: 'proxy-off', title: '临时关闭代理/VPN后重试', detail: '临时关闭后重新访问。', priority: 1, sourceCardId: 'proxy-card' }],
    }];
    document.documentElement.setAttribute('data-theme', 'dark');

    const { container } = render(<FinalDiagnosisPanel finalSummary={summary} hideReferenceConclusions />);
    expect(screen.getByText('发生了什么')).toBeInTheDocument();
    expect(screen.getByText('现在先做这一件事')).toBeInTheDocument();
    // The flow uses CSS classes and theme tokens instead of light-only inline backgrounds.
    // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
    expect(container.querySelector('.novice-troubleshooting-action')).toHaveClass('novice-flow-card');

    document.documentElement.removeAttribute('data-theme');
  });
});
