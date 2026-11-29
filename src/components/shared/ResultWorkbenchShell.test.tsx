import { fireEvent, render, screen, within } from '@testing-library/react';
import ResultWorkbenchShell, { type ResultWorkbenchNavItem } from './ResultWorkbenchShell';

const items: ResultWorkbenchNavItem[] = [
  { key: 'summary', label: '结论', icon: <span>1</span>, group: '诊断' },
  { key: 'requests', label: '请求详情', icon: <span>2</span>, group: '诊断', count: 3 },
];

describe('ResultWorkbenchShell', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('forwards navigation and presents file reliability alongside the current destination', () => {
    const onChange = jest.fn();
    render(
      <ResultWorkbenchShell
        parser="har"
        parserLabel="HAR"
        statusLabel="3 个请求"
        activeKey="summary"
        items={items}
        onChange={onChange}
        reliabilitySummary={<span>文件可靠性</span>}
      >
        <div>内容</div>
      </ResultWorkbenchShell>,
    );

    expect(screen.getByRole('button', { name: '结论' })).toHaveAttribute('aria-current', 'page');
    const sidebar = screen.getByRole('complementary', { name: 'HAR 分析导航' });
    // The parser icon is decorative and intentionally hidden from accessibility queries.
    // eslint-disable-next-line testing-library/no-node-access
    expect(sidebar.querySelector('[data-icon="swap"]')).toBeInTheDocument();
    expect(within(sidebar).queryByText('文件可靠性')).not.toBeInTheDocument();
    const main = screen.getByRole('region', { name: '结论' });
    expect(within(main).getByText('文件可靠性')).toBeInTheDocument();
    expect(within(main).getByText('结论')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '请求详情' }));
    expect(onChange).toHaveBeenCalledWith('requests');
  });

  it('persists collapse state independently for each parser', () => {
    const { unmount } = render(
      <ResultWorkbenchShell
        parser="har"
        parserLabel="HAR"
        statusLabel="已加载"
        activeKey="summary"
        items={items}
        onChange={jest.fn()}
      >
        <div>HAR 内容</div>
      </ResultWorkbenchShell>,
    );

    fireEvent.click(screen.getByRole('button', { name: '收起分析导航' }));
    expect(window.localStorage.getItem('netlog-workbench-sidebar-collapsed-v1-har')).toBe('1');
    unmount();

    render(
      <ResultWorkbenchShell
        parser="netlog"
        parserLabel="NetLog"
        statusLabel="已加载"
        activeKey="summary"
        items={items}
        onChange={jest.fn()}
      >
        <div>NetLog 内容</div>
      </ResultWorkbenchShell>,
    );

    expect(screen.getByRole('button', { name: '收起分析导航' })).not.toBeNull();
    expect(window.localStorage.getItem('netlog-workbench-sidebar-collapsed-v1-netlog')).toBeNull();
  });

  it('restores the source-specific collapse state when the parser changes in place', () => {
    window.localStorage.setItem('netlog-workbench-sidebar-collapsed-v1-har', '1');
    const harItems: ResultWorkbenchNavItem[] = [
      { key: 'summary', label: '网络问题定位', icon: <span>1</span>, group: '诊断' },
      { key: 'raw-evidence', label: '原始证据', icon: <span>2</span>, group: '深度核验' },
    ];

    const { rerender } = render(
      <ResultWorkbenchShell
        parser="netlog"
        parserLabel="NetLog"
        statusLabel="已加载"
        activeKey="summary"
        items={items}
        onChange={jest.fn()}
      >
        <div>NetLog 内容</div>
      </ResultWorkbenchShell>,
    );

    expect(screen.getByRole('button', { name: '收起分析导航' })).not.toBeNull();

    rerender(
      <ResultWorkbenchShell
        parser="har"
        parserLabel="HAR"
        statusLabel="已加载"
        activeKey="raw-evidence"
        items={harItems}
        onChange={jest.fn()}
      >
        <div>HAR 内容</div>
      </ResultWorkbenchShell>,
    );

    expect(screen.getByRole('button', { name: '展开分析导航' })).not.toBeNull();
    expect(screen.getByRole('region', { name: '原始证据' })).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '展开分析导航' }));
    expect(window.localStorage.getItem('netlog-workbench-sidebar-collapsed-v1-har')).toBe('0');

    rerender(
      <ResultWorkbenchShell
        parser="netlog"
        parserLabel="NetLog"
        statusLabel="已加载"
        activeKey="summary"
        items={items}
        onChange={jest.fn()}
      >
        <div>NetLog 内容</div>
      </ResultWorkbenchShell>,
    );

    expect(screen.getByRole('button', { name: '收起分析导航' })).not.toBeNull();
  });

  it('does not label an invalid active key as the first destination', () => {
    render(
      <ResultWorkbenchShell
        parser="netlog"
        parserLabel="NetLog"
        statusLabel="已加载"
        activeKey="missing"
        items={items}
        onChange={jest.fn()}
      >
        <div>内容</div>
      </ResultWorkbenchShell>,
    );

    expect(screen.getByRole('region', { name: 'NetLog 分析内容' })).not.toBeNull();
    expect(screen.queryByRole('button', { current: 'page' })).toBeNull();
  });
});
