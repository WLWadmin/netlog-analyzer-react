import { render, screen, within } from '@testing-library/react';
import { parseLog, type URLRequest } from '../../parsers/netlog/parser';
import { NETLOG_WATERFALL_INITIAL_COUNT } from '../../constants/analysisThresholds';
import NetLogRequestList from './NetLogRequestList';

function request(id: number, overrides: Partial<URLRequest> = {}): URLRequest {
  return {
    id,
    url: `https://example.invalid/request-${id}`,
    method: 'GET',
    startTime: id,
    events: [],
    timeline: {},
    ...overrides,
  };
}

function renderWaterfall(urlRequests: URLRequest[]) {
  const { result } = parseLog({ constants: {}, events: [] });
  render(<NetLogRequestList result={{ ...result, urlRequests }} />);
  return screen.getByLabelText('NetLog 请求瀑布列表');
}

it('shows phase-only requests and complete durations before untimed rows', () => {
  const untimed = Array.from({ length: NETLOG_WATERFALL_INITIAL_COUNT }, (_, index) => request(index + 1));
  const phaseOnly = request(101, {
    startTime: 1000,
    timeline: { connect: { start: 1200, end: 4200, duration: 3000 } },
  });
  const complete = request(102, { startTime: 2000, endTime: 4500, duration: 2500 });

  const view = renderWaterfall([...untimed, phaseOnly, complete]);
  const rows = within(view).getAllByRole('button', { name: /打开请求/ });
  expect(rows[0]).toHaveAccessibleName('打开请求 #101 详情');
  // The phase bar is a visual timeline primitive without its own accessible role.
  // eslint-disable-next-line testing-library/no-node-access
  expect(rows[0].querySelector('.netlog-request-waterfall-phase')).toBeInTheDocument();
  expect(within(rows[0]).getByText('总耗时未知')).toBeInTheDocument();
  expect(rows[1]).toHaveAccessibleName('打开请求 #102 详情');
  expect(within(rows[1]).getByText('2.50s')).toBeInTheDocument();
  expect(rows[2]).toHaveAccessibleName('打开请求 #1 详情');
  expect(within(view).getByText('3.3s')).toBeInTheDocument();
});

it('omits numeric ticks when there is no drawable timing and keeps the original row', () => {
  const view = renderWaterfall([request(1)]);
  // Numeric ticks are visual scale marks and intentionally have no semantic query.
  // eslint-disable-next-line testing-library/no-node-access
  expect(view.querySelectorAll('.netlog-request-waterfall-tick')).toHaveLength(0);
  expect(within(view).getByRole('button', { name: '打开请求 #1 详情' })).toBeInTheDocument();
  expect(within(view).getByText('无可绘制时间')).toBeInTheDocument();
});
