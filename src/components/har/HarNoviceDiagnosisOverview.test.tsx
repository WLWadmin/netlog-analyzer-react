import { render, screen } from '@testing-library/react';
import { parseHar } from '../../harParser';
import { NavigationProvider } from '../../contexts/NavigationContext';
import HarNoviceDiagnosisOverview from './HarNoviceDiagnosisOverview';

jest.mock('../shared/ManualVerificationGuide', () => ({
  __esModule: true,
  default: ({ defaultTarget, targetOptions, netlogWorkbench }: {
    defaultTarget?: string; netlogWorkbench: boolean; targetOptions: Array<{ hostname: string }>;
  }) => <div>
    <span>{netlogWorkbench ? '完整终端引导' : '旧终端引导'}</span>
    <output aria-label="目标">{defaultTarget}</output>
    {targetOptions.map(option => <span key={option.hostname}>{option.hostname}</span>)}
  </div>,
}));

it('lists only failure and slow-request targets, deduplicated by host', () => {
  const timings = { blocked: 0, dns: 0, connect: 0, ssl: 0, send: 1, wait: 3, receive: 1 };
  const result = parseHar({ log: { entries: [
    { request: { url: 'https://failed.example.test/a?token=synthetic' }, response: { status: 503 }, time: 5, timings },
    { request: { url: 'https://FAILED.example.test/b' }, response: { status: 404 }, time: 5, timings },
    { request: { url: 'https://slow.example.test/a' }, response: { status: 200 }, time: 2502, timings: { ...timings, wait: 2500 } },
    { request: { url: 'https://healthy.example.test/a' }, response: { status: 200 }, time: 5, timings },
  ] } });
  render(<NavigationProvider><HarNoviceDiagnosisOverview result={result} /></NavigationProvider>);
  expect(screen.getByText('完整终端引导')).toBeInTheDocument();
  expect(screen.getByLabelText('目标')).toHaveTextContent('failed.example.test');
  expect(screen.getByText('failed.example.test', { selector: 'span' })).toBeInTheDocument();
  expect(screen.getByText('slow.example.test')).toBeInTheDocument();
  expect(screen.queryByText(/healthy\.example\.test|token=|本次诊断结果/)).toBeNull();
});

it('leaves the terminal target empty when no affected host can be established', () => {
  const result = parseHar({ log: { entries: [
    { request: { url: 'invalid' }, response: { status: 503 }, time: 5, timings: { send: 1, wait: 3, receive: 1 } },
  ] } });
  render(<NavigationProvider><HarNoviceDiagnosisOverview result={result} /></NavigationProvider>);
  expect(screen.getByLabelText('目标')).toBeEmptyDOMElement();
});
