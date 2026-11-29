import React from 'react';
import { cleanup, fireEvent, render as renderWithHost, screen, within } from '@testing-library/react';
import { createCache, StyleProvider } from '@ant-design/cssinjs';
import { parseHar } from '../../harParser';
import { parseLog } from '../../parsers/netlog';
import { getFileIdentity } from '../../contexts/fileIdentity';
import type { RelationshipSource } from '../../contexts/fileRelationships';
import FileRelationshipsWorkbench from './FileRelationshipsWorkbench';

// This component test has no Dataset owner. Production Worker is exercised by
// App.sourceUpdate; avoid loading its import.meta browser bootstrap in Jest.
jest.mock('../../workers/workerClient', () => ({ getNetlogEndpointEvidenceInWorker: jest.fn() }));

function har(name: string, failed = false): RelationshipSource {
  const result = parseHar({ log: { version: '1.2', creator: { name: 'synthetic', version: '1' }, entries: [{
    startedDateTime: '2026-07-12T00:00:01.000Z', time: failed ? 3000 : 100,
    request: { method: 'GET', url: 'https://example.test/shared?value=OMIT', headers: [] },
    response: { status: failed ? 500 : 200, headers: [], content: {} },
    timings: { send: 1, wait: failed ? 2998 : 98, receive: 1 },
  }] } });
  return { sessionId: name, name: 'same.har', type: 'har', result, identity: getFileIdentity(result), navigate: jest.fn(), back: jest.fn() };
}

function netlog(sessionId = 'N'): RelationshipSource {
  const result = parseLog({
    constants: { timeTickOffset: Date.parse('2026-07-12T00:00:00.000Z'), logEventTypes: { URL_REQUEST_START_JOB: 1 }, logSourceType: { URL_REQUEST: 1 } },
    events: [{ time: '1000', type: 1, source: { id: 7, type: 1 }, phase: 1, params: { url: 'https://example.test/shared', method: 'GET' } }],
  }).result;
  return { sessionId, name: 'same.json', type: 'netlog', result, identity: getFileIdentity(result), navigate: jest.fn(), back: jest.fn() };
}

function choose(panel: HTMLElement, label: string, source: RelationshipSource) {
  const group = within(panel).getByRole('radiogroup', { name: label });
  const option = within(group).getByLabelText(`${source.name} · ${source.sessionId} · ${source.identity.fileKey} / r${source.identity.fileRevision}`);
  fireEvent.click(option);
}

describe('WP09 explicit file relationships', () => {
  let styleHost: HTMLElement;
  let styleCache: ReturnType<typeof createCache>;

  function render(ui: React.ReactElement) {
    return renderWithHost(ui, { wrapper: ({ children }) => (
      <StyleProvider cache={styleCache} container={styleHost}>{children}</StyleProvider>
    ) });
  }

  beforeEach(() => {
    styleHost = document.createElement('div');
    document.head.appendChild(styleHost);
    styleCache = createCache();
  });
  afterEach(() => {
    cleanup();
    styleHost.remove();
  });
  it('opens relationship settings in a drawer and preserves the draft when closed', () => {
    const h = har('H'), n = netlog();
    render(<FileRelationshipsWorkbench sources={[h, n]} home active={false} busy={false} onShow={jest.fn()} onVisit={jest.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '建立联合诊断' }));
    const drawer = screen.getByRole('dialog', { name: '建立联合诊断' });
    choose(drawer, '关联 HAR', h);
    choose(drawer, '关联 NetLog', n);
    fireEvent.click(within(drawer).getByRole('button', { name: '收起关系表单' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '建立联合诊断' }));
    expect(within(screen.getByRole('dialog', { name: '建立联合诊断' })).getByRole('button', { name: '建立 Combined 关系' })).toBeEnabled();
  });

  it('explicit release removes an affected relationship while retaining unrelated sources', async () => {
    const h = har('H'), n = netlog(), other = har('other');
    const props = { sources: [h, n, other], home: true, active: false, busy: false, onShow: jest.fn(), onVisit: jest.fn() };
    const { rerender } = render(<FileRelationshipsWorkbench {...props} />);
    const panel = screen.getByRole('region', { name: '文件关系与 A/B' });
    fireEvent.click(within(panel).getByRole('button', { name: '建立联合诊断' }));
    choose(panel, '关联 HAR', h);
    choose(panel, '关联 NetLog', n);
    fireEvent.click(within(panel).getByRole('button', { name: '建立 Combined 关系' }));
    await within(panel).findByText(/关联审计/, {}, { timeout: 10000 });
    fireEvent.click(within(panel).getByRole('button', { name: '建立联合诊断' }));
    choose(panel, '关联 HAR', other);
    choose(panel, '关联 NetLog', n);
    rerender(<FileRelationshipsWorkbench {...props} sources={[n, other]} releasingSessionIds={['H']} />);
    expect(within(panel).queryByRole('button', { name: 'Combined #1' })).toBeNull();
    expect(within(panel).queryByRole('button', { name: '解除 Combined 关系' })).toBeNull();
    expect(within(panel).getByText('尚未建立关系；各文件仍按独立任务分析。')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: '建立 Combined 关系' })).toBeEnabled();
  });

  it('does not auto-pair; links accepted references, routes both original IDs, and unlinks without touching either owner', async () => {
    const h = har('H'), n = netlog();
    const onShow = jest.fn(), onVisit = jest.fn();
    render(<FileRelationshipsWorkbench sources={[h, n]} home active={false} busy={false} onShow={onShow} onVisit={onVisit} />);
    const panel = screen.getByRole('region', { name: '文件关系与 A/B' });
    expect(within(panel).queryByRole('radiogroup', { name: '关联 HAR' })).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: '建立联合诊断' }));
    expect(within(panel).getByText('尚未建立关系；各文件仍按独立任务分析。')).toBeInTheDocument();
    choose(panel, '关联 HAR', h);
    choose(panel, '关联 NetLog', n);
    fireEvent.click(within(panel).getByRole('button', { name: '建立 Combined 关系' }));
    expect(onShow).toHaveBeenCalledTimes(1);
    const audit = await within(panel).findByText(/关联审计/, {}, { timeout: 10000 });
    fireEvent.click(audit);
    fireEvent.click(within(panel).getByRole('button', { name: '查看 HAR 请求 0' }));
    expect(h.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ fileType: 'har', targetFile: h.identity, filters: { requestId: 0 } }));
    fireEvent.click(within(panel).getByRole('button', { name: '查看 NetLog 请求 7' }));
    expect(n.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ fileType: 'netlog', targetFile: n.identity, filters: { requestId: 7 } }));
    fireEvent.click(within(panel).getByRole('button', { name: '解除 Combined 关系' }));
    expect(within(panel).getByText('尚未建立关系；各文件仍按独立任务分析。')).toBeInTheDocument();
    expect(h.back).not.toHaveBeenCalled();
    expect(n.back).not.toHaveBeenCalled();
    expect(h.result).toMatchObject({ totalRequests: 1 });
    expect(n.result).toMatchObject({ totalEvents: 1 });
  });

  it('explicit A/B keeps same-name same-ID sides distinct and rejects an expired revision', async () => {
    const a = har('A'), b = har('B', true);
    const props = { sources: [a, b], home: true, active: false, busy: false, onShow: jest.fn(), onVisit: jest.fn() };
    const { rerender } = render(<FileRelationshipsWorkbench {...props} />);
    const panel = screen.getByRole('region', { name: '文件关系与 A/B' });
    fireEvent.click(within(panel).getByText('发起 A/B'));
    choose(panel, '正常侧 HAR', a);
    choose(panel, '异常侧 HAR', a);
    expect(within(panel).getByRole('button', { name: '发起 A/B 对比' })).toBeDisabled();
    choose(panel, '异常侧 HAR', b);
    fireEvent.click(within(panel).getByRole('button', { name: '发起 A/B 对比' }));
    const facts = await within(panel).findByText('双侧请求事实（2 项）', {}, { timeout: 10000 });
    fireEvent.click(facts);
    const normal = within(panel).getByRole('region', { name: '正常侧 HAR' });
    const abnormal = within(panel).getByRole('region', { name: '异常侧 HAR' });
    fireEvent.click(within(normal).getByRole('button', { name: '定位原请求 #0' }));
    fireEvent.click(within(abnormal).getByRole('button', { name: '定位原请求 #0' }));
    expect(a.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ targetFile: a.identity, filters: { requestId: 0 } }));
    expect(b.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ targetFile: b.identity, filters: { requestId: 0 } }));
    expect(a.identity.fileKey).not.toBe(b.identity.fileKey);
    rerender(<FileRelationshipsWorkbench {...props} sources={[{ ...a, identity: { ...a.identity, fileRevision: 2 } }, b]} />);
    expect(within(panel).getByText(/关系中的文件修订已失效/)).toBeInTheDocument();
    expect(within(panel).getAllByRole('button', { name: '查看独立报告与导出' })[0]).toBeDisabled();
    fireEvent.click(within(panel).getByRole('button', { name: '结束 A/B 对比' }));
  });

  it.each(['NetLog', 'Combined'])('WP09 %s A/B retains source slots and exact same-ID NetLog sides', async mode => {
    const a = har('A'), b = har('B', true), n = netlog('N'), m = netlog('M');
    render(<FileRelationshipsWorkbench sources={[a, b, n, m]} home active={false} busy={false} onShow={jest.fn()} onVisit={jest.fn()} />);
    const panel = screen.getByRole('region', { name: '文件关系与 A/B' });
    fireEvent.click(within(panel).getByText('发起 A/B'));
    const drawer = screen.getByRole('dialog', { name: '发起 A/B 对比' });
    fireEvent.click(within(drawer).getByLabelText(mode));
    if (mode === 'Combined') {
      choose(drawer, '正常侧 HAR', a);
      choose(drawer, '异常侧 HAR', b);
    }
    choose(drawer, '正常侧 NetLog', n);
    choose(drawer, '异常侧 NetLog', m);
    fireEvent.click(within(drawer).getByRole('button', { name: '发起 A/B 对比' }));
    fireEvent.click(await within(panel).findByText(`双侧请求事实（${mode === 'Combined' ? 4 : 2} 项）`));
    const baseline = within(panel).getByRole('region', { name: '正常侧 NetLog' });
    const current = within(panel).getByRole('region', { name: '异常侧 NetLog' });
    fireEvent.click(within(baseline).getByRole('button', { name: '定位原请求 #7' }));
    fireEvent.click(within(current).getByRole('button', { name: '定位原请求 #7' }));
    expect(n.navigate).toHaveBeenCalledWith(expect.objectContaining({ targetFile: n.identity, fileType: 'netlog', filters: { requestId: 7 } }));
    expect(m.navigate).toHaveBeenCalledWith(expect.objectContaining({ targetFile: m.identity, fileType: 'netlog', filters: { requestId: 7 } }));
  });
});
