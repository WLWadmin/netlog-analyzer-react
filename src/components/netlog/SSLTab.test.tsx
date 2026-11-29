import { fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import { getFileIdentity } from '../../contexts/fileIdentity';
import { NavigationProvider, useNavigation } from '../../contexts/NavigationContext';
import { parseLog } from '../../parsers/netlog/parser';
import { SslIssueGroups } from './SSLTab';

const makeResult = (errors: number[]) => parseLog({
  constants: { logEventTypes: { TLS_TEST_CONNECT: 1, TLS_TEST_END: 2 }, logSourceType: { SSL_CONNECT: 1 } },
  events: errors.map((error, index) => ({
    time: String(index + 1), type: index % 2 ? 2 : 1, phase: 2,
    source: { id: 7 + index, type: 1 }, params: { net_error: error },
  })),
}).result;

it('groups distinct error codes and bounds the rendered event details', () => {
  const result = makeResult([...Array<number>(351).fill(-118), -105, -105]);
  render(<NavigationProvider><SslIssueGroups result={result} /></NavigationProvider>);
  const timeout = screen.getByRole('tab', { name: /ERR_CONNECTION_TIMED_OUT.*351 条事件/ });
  expect(screen.getByRole('tab', { name: /ERR_NAME_NOT_RESOLVED.*2 条事件/ })).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: '错误事件明细' })).not.toBeInTheDocument();

  fireEvent.click(timeout);
  const details = within(screen.getByRole('region', { name: '错误事件明细' }));
  expect(details.getByRole('status')).toHaveTextContent('已加载 50 / 351 条');
  fireEvent.click(details.getByRole('button', { name: '加载更多（300 条）' }));
  expect(details.getByRole('status')).toHaveTextContent('已加载 350 / 351 条');
  fireEvent.click(details.getByRole('button', { name: '查看全部（分页）' }));
  expect(details.getByTitle('8')).toBeInTheDocument();
  expect(result.sslIssues).toHaveLength(353);
});

it('links the original event ordinal even when it differs from the Source ID', () => {
  const result = makeResult([-118]);
  function Intent() {
    const { intent, setFiles } = useNavigation();
    useEffect(() => setFiles({ netlog: getFileIdentity(result) }), [setFiles]);
    return <output aria-label="证据导航">{intent && `${intent.tab} ${JSON.stringify(intent.scrollTo)}`}</output>;
  }
  render(<NavigationProvider><SslIssueGroups result={result} /><Intent /></NavigationProvider>);
  fireEvent.click(screen.getByRole('tab', { name: /ERR_CONNECTION_TIMED_OUT/ }));
  expect(screen.getByText('主机未记录')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '查看原事件 #0' }));
  expect(screen.getByLabelText('证据导航')).toHaveTextContent('expert {"type":"event","id":0}');
});
