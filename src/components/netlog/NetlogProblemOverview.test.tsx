import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { NavigationProvider } from '../../contexts/NavigationContext';
import { buildFinalDiagnosisSummary } from '../../diagnosis/shared/finalSummaryBuilder';
import type { DiagnosticCard } from '../../diagnosis/shared';
import NetlogProblemOverview from './NetlogProblemOverview';
import type { URLRequest } from '../../parsers/netlog/parser';

jest.mock('../shared/DiagnosticCard', () => ({ card }: { card: DiagnosticCard }) => (
  <div><span>完整证据卡</span><span>{card.id}</span></div>
));
jest.mock('../shared/WorkbenchDetail', () => ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div>{children}</div> : null);

const card: DiagnosticCard = {
  id: 'connection', source: 'netlog', category: 'connect', severity: 'critical', confidence: 'high',
  title: '连接中断', conclusion: '请求连接中断',
  scope: { type: 'single-domain', summary: '一个请求', affectedRequestCount: 1, affectedDomainCount: 1 },
  evidence: [{ label: '终态', value: 'ERR_CONNECTION_RESET', source: 'netlog', sourceIds: [122], eventIds: ['8'] }],
  relatedSourceIds: [122], relatedRequestIds: [122], actions: [],
};

it('uses real Source/event IDs and retains the original problem query and selection on return', () => {
  const summary = buildFinalDiagnosisSummary({
    cards: [card, ...Array.from({ length: 3 }, (_, index) => ({
      ...card, id: `other-${index}`, title: `其他问题 ${index}`, conclusion: `独立问题 ${index}`,
      category: (['dns', 'tls', 'server'] as const)[index],
      severity: 'warning' as const, relatedRequestIds: [index + 1],
      evidence: [{ label: '异常', value: `异常证据 ${index}`, source: 'netlog' as const }],
    }))], overallSeverity: 'critical',
    quality: { source: 'netlog', isDiagnosable: true, issues: [] },
  }, 'netlog');
  const evidence = jest.fn();
  const requests = jest.fn();
  const tree = (show: boolean) => <NavigationProvider>{show && <NetlogProblemOverview summary={summary}
    onOpenEvidence={evidence} onOpenRequests={requests} />}</NavigationProvider>;
  const { container, rerender } = render(tree(true));
  // This assertion checks source order in the rendered layout.
  // eslint-disable-next-line testing-library/no-node-access
  expect(container.textContent!.indexOf('影响范围')).toBeLessThan(container.textContent!.indexOf('原证据与判断边界'));
  expect(screen.queryByLabelText('搜索全部 NetLog 问题')).not.toBeInTheDocument();
  const toggle = screen.getByRole('button', { name: '查看全部发现' });
  // The toggle's adjacent placement is a layout contract.
  // eslint-disable-next-line testing-library/no-node-access
  expect(toggle.previousElementSibling).toBe(screen.getByRole('complementary'));
  fireEvent.click(toggle);
  fireEvent.change(screen.getByLabelText('搜索全部 NetLog 问题'), { target: { value: '连接' } });
  fireEvent.click(screen.getByRole('button', { name: '原事件 8' }));
  expect(evidence).toHaveBeenCalledWith([], ['8']);
  fireEvent.click(screen.getByRole('button', { name: 'Source #122' }));
  expect(evidence).toHaveBeenCalledWith([122], []);
  fireEvent.click(screen.getByRole('button', { name: '请求 #122' }));
  expect(requests).toHaveBeenCalledWith([122]);
  rerender(tree(false));
  rerender(tree(true));
  expect(screen.getByLabelText('搜索全部 NetLog 问题')).toHaveValue('连接');
  expect(screen.getByRole('button', { name: '原事件 8' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('搜索全部 NetLog 问题'), { target: { value: '其他问题 2' } });
  fireEvent.click(screen.getByRole('button', { name: '其他问题 2' }));
  expect(screen.getByText('完整证据卡')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '连接中断' })).toBeInTheDocument();
});

it('links Source only through the actual request event source, never by assuming request ID equals source ID', () => {
  const summary = buildFinalDiagnosisSummary({
    cards: [{ ...card, relatedSourceIds: [], evidence: [{ label: '请求现象', value: '连接中断', source: 'netlog', requestIds: [122] }] }],
    overallSeverity: 'critical', quality: { source: 'netlog', isDiagnosable: true, issues: [] },
  }, 'netlog');
  const requests: URLRequest[] = [{
    id: 122, url: 'https://example.test/', method: 'GET', startTime: 1, timeline: {},
    events: [{ time: 1, type: 1, typeName: 'REQUEST_ALIVE', phase: 1, phaseName: 'BEGIN',
      source: { id: 456, type: 1, typeName: 'URL_REQUEST' }, params: {} }],
  }];
  const evidence = jest.fn();
  render(<NavigationProvider><NetlogProblemOverview summary={summary} requests={requests} onOpenEvidence={evidence} /></NavigationProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Source #456' }));
  expect(evidence).toHaveBeenCalledWith([456], []);
  expect(screen.getByRole('heading', { name: '结论' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '下一步验证' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: /重点问题/ })).not.toBeInTheDocument();
});

it('groups scattered slow requests, then transfers an unsuccessful lightweight retest with representative evidence', () => {
  const slowCards = [23, 42].map(id => ({
    ...card, id: `netlog-lifecycle-${id}`, category: 'performance' as const, severity: 'info' as const,
    title: '请求生命周期：主要耗时阶段待确认',
    conclusion: '已记录阶段不足以解释总耗时，无法判断主要耗时阶段。',
    relatedRequestIds: [id], relatedSourceIds: [id + 100],
    evidence: [{ label: 'URL', value: `https://example.test/slow/${id}`, source: 'netlog' as const, requestIds: [id] }],
  }));
  const summary = buildFinalDiagnosisSummary({
    cards: slowCards, overallSeverity: 'info',
    quality: { source: 'netlog', isDiagnosable: true, issues: [] },
  }, 'netlog');
  const requests: URLRequest[] = [23, 42].map(id => ({
    id, url: 'https://example.test/slow', duration: id * 1000, method: 'GET', startTime: 1,
    timeline: {}, events: [],
  }));
  const copy = jest.fn();
  const open = jest.fn();
  const tree = (show: boolean) => <NavigationProvider>{show && <NetlogProblemOverview summary={summary}
    requests={requests} onOpenRequests={open} onCopyHandoff={copy} />}</NavigationProvider>;
  const { rerender } = render(tree(true));
  expect(screen.getByRole('heading', { name: '多个请求耗时较长，主要耗时阶段待确认' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: /重点问题/ })).not.toBeInTheDocument();
  expect(screen.getByText(/记录到 2 个/)).toBeInTheDocument();
  expect(screen.getByText('再试一次刚才的页面操作')).toBeInTheDocument();
  const toggle = screen.getByRole('button', { name: '查看全部发现' });
  // The toggle's adjacent placement is a layout contract.
  // eslint-disable-next-line testing-library/no-node-access
  expect(toggle.previousElementSibling).toContainElement(screen.getByRole('heading', { name: '下一步验证' }));
  fireEvent.click(toggle);
  const browse = screen.getByRole('region', { name: '全部发现' });
  expect(within(browse).getAllByRole('listitem')).toHaveLength(1);
  expect(within(browse).getByText('2 个已关联请求 · 2 条同类记录')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('搜索全部 NetLog 问题'), { target: { value: '/slow/23' } });
  fireEvent.click(within(browse).getByRole('button', { name: '请求生命周期：主要耗时阶段待确认' }));
  expect(screen.getByText('netlog-lifecycle-23')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '代表请求 #42' }));
  expect(open).toHaveBeenCalledWith([42]);
  fireEvent.click(screen.getByRole('button', { name: '直接转交' }));
  rerender(tree(false));
  rerender(tree(true));
  expect(screen.getByRole('button', { name: '复制转交摘要' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '返回复测' }));
  fireEvent.click(screen.getByRole('button', { name: '仍然慢' }));
  fireEvent.click(screen.getByRole('button', { name: '复制转交摘要' }));
  expect(copy).toHaveBeenCalledWith(expect.stringContaining('本次复测无改善'));
  expect(copy.mock.calls[0][0]).toContain('请求 ID · 42');
  expect(copy.mock.calls[0][0]).not.toContain('补采同次 HAR 与 NetLog');
  fireEvent.click(screen.getByRole('button', { name: '更正复测结果' }));
  fireEvent.click(screen.getByRole('button', { name: '恢复了' }));
  expect(screen.getByRole('status')).toHaveTextContent('已记录本次复测恢复，原因仍按原证据判断');
});
