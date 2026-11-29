import { render, screen } from '@testing-library/react';
import CollectionQualityAlert from './CollectionQualityAlert';
import FileQualityPanel from './FileQualityPanel';
import DiagnosisCoveragePanel from './DiagnosisCoveragePanel';
import { assessFileQuality, type QualityScanFacts } from '../../parsers/shared/fileQuality';
import { hasFullQualityCoverage } from '../../parsers/shared/qualityCoverage';

const complete: QualityScanFacts = {
  originalRecords: { state: 'exact', value: 2 }, reliableRecords: 2, quarantinedRecords: 0,
  excludedRecords: { state: 'exact', value: 0 }, scanComplete: true, diagnosticFieldsInvalid: false,
};

it.each([
  { ...complete, originalRecords: { state: 'unknown' as const } },
  { ...complete, scanComplete: false },
  { ...complete, reliableRecords: 1, quarantinedRecords: 1 },
])('does not label unknown, partial, or quarantined captures as full coverage', facts => {
  expect(hasFullQualityCoverage(facts)).toBe(false);
  const { container } = render(<>
    <CollectionQualityAlert quality={{ source: 'netlog', isDiagnosable: true, issues: [], coverage: facts }} />
    <FileQualityPanel report={{ format: 'netlog', status: 'checked', scope: 'records', checkedRecords: 2,
      issues: [], assessment: assessFileQuality('netlog', facts) }} />
    <DiagnosisCoveragePanel coverage={{ totalAbnormalObjects: 1, explained: 1, partiallyExplained: 0,
      unexplained: 0, excluded: 0, coverageRate: 1, denominatorMayBeIncomplete: true,
      unexplainedRequestIds: [], unexplainedSourceIds: [], reasons: [] }} />
  </>);
  expect(screen.queryByText('采集质量良好')).toBeNull();
  expect(container).toHaveTextContent('覆盖有限');
  expect(container).toHaveTextContent('不代表全文件覆盖');
  expect(container).not.toHaveTextContent('本次记录扫描完整');
});

it('allows full scope only for a known fully usable denominator', () => {
  expect(hasFullQualityCoverage(complete)).toBe(true);
  expect(hasFullQualityCoverage()).toBe(false);
  render(<CollectionQualityAlert quality={{ source: 'har', isDiagnosable: true, issues: [], coverage: complete }} />);
  expect(screen.getByText('采集质量良好')).toBeInTheDocument();
});
