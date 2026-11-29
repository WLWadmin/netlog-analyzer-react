import { fireEvent, render, screen, within } from '@testing-library/react';
import { parseLog, type URLRequest } from '../../parsers/netlog/parser';
import PerformanceTab from './PerformanceTab';

const mockNavigate = jest.fn();
jest.mock('../../contexts/NavigationContext', () => ({ useNavigation: () => ({ navigateTo: mockNavigate }) }));
jest.mock('recharts', () => new Proxy({}, {
  get: (_target, key) => key === '__esModule' ? true : ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

function request(id: number, fields: Partial<URLRequest>): URLRequest {
  return { id, url: `https://example.test/${id}`, method: 'GET', startTime: 100, events: [], timeline: {}, ...fields };
}

it('ranks valid endpoints and keeps phase-only windows without inventing totals', () => {
  const result = parseLog({ events: [] }).result;
  result.urlRequests = [
    request(7, { endTime: 250, duration: 999, timeline: { connect: { start: 110, end: 170, duration: 60 } } }),
    request(8, { timeline: { connect: { start: 200, end: 260, duration: 60 } } }),
    request(9, { duration: 5000 }),
  ];
  render(<PerformanceTab result={result} />);
  const rows = screen.getAllByRole('button', { name: /打开请求 #\d 生命周期详情/ });
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveAccessibleName('打开请求 #7 生命周期详情');
  expect(within(rows[0]).getByText('150ms')).toBeInTheDocument();
  expect(within(rows[1]).getByText('总耗时未知')).toBeInTheDocument();
  // The title is the only exposed annotation for this visual phase bar.
  // eslint-disable-next-line testing-library/no-node-access
  expect(rows[1].querySelector('[title="TCP 连接: 60ms"]')).toBeInTheDocument();
  expect(screen.getByText('120ms')).toBeInTheDocument();
  fireEvent.click(rows[1]);
  const detail = within(screen.getByRole('dialog'));
  expect(detail.getByText('未记录')).toBeInTheDocument();
  expect(detail.getByText('60ms（已知阶段窗口）')).toBeInTheDocument();
  expect(detail.getByText('60ms')).toBeInTheDocument();
  expect(detail.queryByText(/100\.0%/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '查看全部请求' }));
  expect(mockNavigate).toHaveBeenCalledWith(expect.objectContaining({ tab: 'requests', fileType: 'netlog' }));
});
