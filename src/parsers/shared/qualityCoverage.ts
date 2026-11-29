import type { QualityScanFacts } from './fileQuality';

/** Completion describes the scanner, not whether every original record is usable. */
export function hasFullQualityCoverage(facts?: QualityScanFacts): boolean {
  return !!facts && facts.scanComplete
    && facts.originalRecords.state === 'exact'
    && facts.originalRecords.value === facts.reliableRecords
    && facts.quarantinedRecords === 0
    && facts.excludedRecords.state === 'exact' && facts.excludedRecords.value === 0;
}

/** Report scanner facts, never use result-list length as an original denominator. */
export function describeQualityCoverage(facts: QualityScanFacts): string {
  const original = facts.originalRecords.state === 'exact' ? `${facts.originalRecords.value} 条` : '未知';
  const excluded = facts.excludedRecords.state === 'exact' ? `${facts.excludedRecords.value} 条` : '未知';
  return `原始记录分母：${original}；可靠 ${facts.reliableRecords} 条，隔离 ${facts.quarantinedRecords} 条，排除 ${excluded}；文件扫描${facts.scanComplete ? '完成' : '未完成'}。`
    + (!hasFullQualityCoverage(facts)
      ? '覆盖有限，零命中不能证明全文件无问题或故障已恢复。' : '');
}
