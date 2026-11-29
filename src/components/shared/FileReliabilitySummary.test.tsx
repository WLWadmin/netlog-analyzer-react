import { fireEvent, render, screen } from '@testing-library/react';
import FileReliabilitySummary from './FileReliabilitySummary';

it('does not turn unknown original totals or repair ranges into zero records', () => {
  render(<FileReliabilitySummary facts={{
    originalRecords: { state: 'unknown' }, reliableRecords: 4, quarantinedRecords: 0,
    excludedRecords: { state: 'unknown' }, confirmedUnparsedRecords: 2,
    missingFieldRecords: { state: 'exact', value: 1 }, scanComplete: false,
    diagnosticFieldsInvalid: true,
  }} />);
  const summary = screen.getByRole('region', { name: '当前文件可靠性摘要' });
  fireEvent.click(screen.getByText('文件可靠性'));
  expect(summary).toHaveTextContent('原始总数 未知');
  expect(summary).toHaveTextContent('已解析 4');
  expect(summary).toHaveTextContent('排除 未知');
  expect(summary).toHaveTextContent('确认未解析 2');
  expect(summary).toHaveTextContent('已解析但缺字段 1');
});

it('highlights confirmed impact and shows bounded issue paths in the disclosure', () => {
  render(<FileReliabilitySummary report={{
    format: 'netlog', status: 'issues', checkedRecords: 3, scope: 'records',
    issues: [
      { code: 'missing', severity: 'warning', count: 4, samples: [{ jsonPath: '$.events[1].time', eventId: 1 }] },
      { code: 'number', severity: 'warning', count: 1, samples: [{ jsonPath: '$.events[2].source.id', eventId: 2 }] },
    ],
  }} facts={{
    originalRecords: { state: 'exact', value: 4 }, reliableRecords: 3, quarantinedRecords: 1,
    excludedRecords: { state: 'exact', value: 0 }, missingFieldRecords: { state: 'exact', value: 2 },
    scanComplete: true, diagnosticFieldsInvalid: true,
  }} />);
  fireEvent.click(screen.getByText('文件可靠性'));
  expect(screen.getByRole('region', { name: '当前文件可靠性摘要' })).toHaveTextContent('必需字段缺失：$.events[1].time');
  expect(screen.getByRole('region', { name: '当前文件可靠性摘要' })).toHaveTextContent('数值类型或范围无效：$.events[2].source.id');
});

it('does not advertise unknown or zero counts as confirmed problems', () => {
  render(<FileReliabilitySummary facts={{
    originalRecords: { state: 'unknown' }, reliableRecords: 0, quarantinedRecords: 0,
    excludedRecords: { state: 'unknown' }, missingFieldRecords: { state: 'unknown' },
    scanComplete: false, diagnosticFieldsInvalid: false,
  }} />);
  // Only the native summary is visible when the disclosure is closed.
  // eslint-disable-next-line testing-library/no-node-access
  const disclosure = screen.getByText('文件可靠性').closest('summary');
  expect(disclosure).not.toHaveTextContent('确认未解析');
  expect(disclosure).not.toHaveTextContent('已解析但缺字段');
  fireEvent.click(screen.getByText('文件可靠性'));
  expect(screen.getByText('确认未解析 未知')).toBeInTheDocument();
  expect(screen.getByText('已解析但缺字段 未知')).toBeInTheDocument();
});
