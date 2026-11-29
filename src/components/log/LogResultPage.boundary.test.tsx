import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { NavigationProvider } from '../../contexts/NavigationContext';
import { parseLogFile } from '../../logParser';
import LogResultPage from './LogResultPage';

jest.mock('./LogInsightBanner', () => () => null);
jest.mock('./LogSummaryCards', () => () => null);
jest.mock('./LogStatsCharts', () => () => null);
jest.mock('./LogFlowGroups', () => () => null);
jest.mock('./LogRawList', () => () => null);
jest.mock('./LogPerformanceTab', () => () => null);
jest.mock('./LogParseCoveragePanel', () => () => <div>日志解析覆盖</div>);

it('shows the report boundary only on the overview while retaining coverage', () => {
  const result = parseLogFile('[synthetic] Info 2026-11-11 00:00:01 Got Success 200 GET:https://example.test/api | +1ms');
  const { rerender } = render(<NavigationProvider><LogResultPage result={result} activeTab="overview" /></NavigationProvider>);
  expect(screen.getByText(/Log 页面用于服务端关联字段提取/)).toBeInTheDocument();
  expect(screen.getByText('日志解析覆盖')).toBeInTheDocument();
  rerender(<NavigationProvider><LogResultPage result={result} activeTab="raw" /></NavigationProvider>);
  expect(screen.queryByText(/Log 页面用于服务端关联字段提取/)).not.toBeInTheDocument();
  expect(screen.getAllByText('日志解析覆盖')).toHaveLength(2);
});
