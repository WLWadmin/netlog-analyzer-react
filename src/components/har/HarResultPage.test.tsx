import '@testing-library/jest-dom';
import { useLayoutEffect } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { parseHar } from '../../harParser';
import HarResultPage from './HarResultPage';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';
import { getFileIdentity } from '../../contexts/fileIdentity';

jest.mock('antd', () => ({
  Alert: ({ message, description }: { message: React.ReactNode; description: React.ReactNode }) => <div><span>{message}</span>{description}</div>,
  Modal: jest.requireActual('antd').Modal,
}));
jest.mock('@ant-design/icons', () => {
  const Icon = () => <span />;
  return new Proxy({}, { get: () => Icon });
});
jest.mock('./HarSummaryCards', () => ({
  __esModule: true,
  default: ({ onFilterFailed, onFilterSlow, onFilterAll }: {
    onFilterFailed: () => void;
    onFilterSlow: () => void;
    onFilterAll: () => void;
  }) => (
    <div>
      <button onClick={onFilterFailed}>失败请求</button>
      <button onClick={onFilterSlow}>慢请求</button>
      <button onClick={onFilterAll}>所有请求</button>
    </div>
  ),
}));
jest.mock('./HarRequestTable', () => ({
  __esModule: true,
  default: ({ statusFilter, categoryFilter }: { statusFilter: string; categoryFilter: string }) => (
    <div data-testid="request-filters">{statusFilter}:{categoryFilter}</div>
  ),
}));
jest.mock('./HarNoviceDiagnosisOverview', () => ({
  __esModule: true, default: () => <div>现象诊断</div>,
}));
jest.mock('./HarRecoveryPanel', () => ({
  __esModule: true, default: () => null,
}));
jest.mock('../raw/RawEvidenceExplorer', () => ({
  __esModule: true, default: () => <div>原始数据</div>,
}));
jest.mock('../shared/AnalysisDisclaimer', () => ({
  AnalysisDisclaimer: () => <div>HAR 解析说明</div>,
}));

const result = parseHar({ log: { version: '1.2', entries: [] } });

describe('HAR persistent request overview', () => {
  it.each([['summary', true], ['requests', false], ['raw-evidence', false]])(
    'shows the generic analysis boundary only on %s', (activeTab, visible) => {
      render(<NavigationProvider><HarResultPage result={result} activeTab={activeTab} /></NavigationProvider>);
      expect(Boolean(screen.queryByText('HAR 解析说明'))).toBe(visible);
    },
  );
  it('opens the full quality report outside the header and locates the affected request', async () => {
    const incomplete = parseHar({ log: { entries: [{
      request: { url: 'https://example.test/', headers: [] }, response: { status: 200, headers: [], content: {} },
      time: 100, timings: {},
    }] } });
    function IntentProbe() {
      const { intent, setFiles } = useNavigation();
      useLayoutEffect(() => { setFiles({ har: getFileIdentity(incomplete) }); }, [setFiles]);
      return (
        <div>
          <span data-testid="intent-id">{intent?.filters?.requestId}</span>
          <span data-testid="intent-ids">{intent?.filters?.requestIds?.join(',')}</span>
        </div>
      );
    }
    const onTabChange = jest.fn();
    render(<NavigationProvider><HarResultPage result={incomplete} onTabChange={onTabChange} /><IntentProbe /></NavigationProvider>);
    const summary = screen.getByRole('region', { name: '当前文件可靠性摘要' });
    expect(summary).toHaveTextContent('已解析但缺字段 1');
    expect(summary).toHaveTextContent('耗时分析受限');
    const openReport = within(summary).getByRole('button', { name: '文件质量报告' });
    fireEvent.click(openReport);
    const dialog = await screen.findByRole('dialog', { name: 'HAR 文件质量报告' });
    expect(summary).not.toContainElement(dialog);
    expect(summary).toContainElement(openReport);
    expect(within(dialog).getByRole('region', { name: '文件质量校验报告' })).toBeInTheDocument();
    const waitPath = within(dialog).getByText('$.log.entries[0].timings.wait');
    expect(waitPath).toBeInTheDocument();
    // summary has no implicit button role; open the disclosure containing this path.
    // eslint-disable-next-line testing-library/no-node-access
    fireEvent.click(waitPath.closest('details')!.querySelector('summary')!);
    fireEvent.click(within(dialog).getAllByRole('button', { name: '定位证据' })[0]);
    expect(onTabChange).toHaveBeenCalledWith('requests');
    expect(screen.getByTestId('intent-id')).toHaveTextContent('0');
    expect(screen.getByTestId('intent-ids')).toHaveTextContent('0');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'HAR 文件质量报告' })).not.toBeInTheDocument());
  });
  it.each(['summary', 'requests', 'raw-evidence'])('keeps overview before %s content', activeTab => {
    const { container } = render(<HarResultPage result={result} activeTab={activeTab} rawData={{ log: {} }} />);
    const summary = screen.getByRole('region', { name: '请求概览' });
    // Check the exact layout wrapper shared by all tabs, which has no role.
    // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access
    const content = container.querySelector('.har-result-content');
    expect(content).not.toBeNull();
    // DOM adjacency is the contract here; visibility alone would miss reordering.
    // eslint-disable-next-line testing-library/no-node-access
    expect(summary.nextElementSibling).toBe(content);
  });

  it.each([
    ['失败请求', 'failed'],
    ['慢请求', 'slow'],
    ['所有请求', 'all'],
  ])('navigates from raw evidence using %s and its actual filter', (label, filter) => {
    const onTabChange = jest.fn();
    const { rerender } = render(
      <HarResultPage result={result} activeTab="raw-evidence" onTabChange={onTabChange} />,
    );
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(onTabChange).toHaveBeenCalledWith('requests');
    rerender(<HarResultPage result={result} activeTab="requests" onTabChange={onTabChange} />);
    expect(screen.getByTestId('request-filters').textContent).toBe(`${filter}:all`);
    expect(screen.getByRole('region', { name: '请求概览' }).getAttribute('data-summary-filter')).toBe(filter);
  });
});
