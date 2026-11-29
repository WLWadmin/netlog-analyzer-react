import { parseHar, type HarAnalysisResult } from '../harParser';
import { harRepairInfo, parseHarWithRepair, type HarRepairInfo } from './harRepair';
import { assessFileQuality } from '../parsers/shared/fileQuality';

/** Shared Worker/fallback contract. rawData is the exact array parsed for IDs. */
export function parseHarInput(
  input: unknown,
  suppliedRepairInfo?: HarRepairInfo,
  onProgress?: (completed: number, total: number) => void,
): { result: HarAnalysisResult; rawData: unknown } {
  const recovery = typeof input === 'string' ? parseHarWithRepair(input) : undefined;
  const rawData = recovery ? recovery.data : input;
  const info = recovery?.repaired ? harRepairInfo(recovery) : suppliedRepairInfo;
  const result = onProgress ? parseHar(rawData, onProgress) : parseHar(rawData);
  if (info) {
    if (result.qualityReport && info.repaired) {
      result.qualityReport.scope = 'partial';
      result.qualityReport.status = 'issues';
      result.qualityReport.issues.push({
        code: 'recovery', severity: 'warning', count: 1, samples: [{ jsonPath: '$.log.entries' }],
      });
      // Recovery totals are lower bounds unless the recovery scanner explicitly
      // proved the original count. Neither dropped=0 nor checkedRecords proves it.
      const previousFacts = result.qualityReport.assessment?.facts;
      const exact = info.totalEntriesExact === true && !info.unknownRanges && !info.heuristicResynchronization
        && info.totalEntries === result.entries.length + info.droppedEntries;
      result.qualityReport.assessment = assessFileQuality('har', {
        originalRecords: exact ? { state: 'exact', value: info.totalEntries } : { state: 'unknown' },
        reliableRecords: result.entries.length,
        quarantinedRecords: 0,
        excludedRecords: exact ? { state: 'exact', value: info.droppedEntries } : { state: 'unknown' },
        scanComplete: exact,
        diagnosticFieldsInvalid: previousFacts?.diagnosticFieldsInvalid ?? true,
        repaired: true,
        missingFieldRecords: previousFacts?.missingFieldRecords,
        timingIncompleteRecords: previousFacts?.timingIncompleteRecords,
        confirmedUnparsedRecords: info.droppedEntries,
      });
    }
    // Explicit projection also removes an old caller's accidental `data` field.
    result.repairInfo = {
      repaired: info.repaired,
      recoveredEntries: info.recoveredEntries,
      totalEntries: info.totalEntries,
      droppedEntries: info.droppedEntries,
      recoveryRate: info.recoveryRate,
      reason: info.reason,
      warnings: info.warnings,
      ...(info.totalEntriesExact === undefined ? {} : { totalEntriesExact: info.totalEntriesExact }),
      ...(info.structureIncompleteEntries === undefined ? {} : { structureIncompleteEntries: info.structureIncompleteEntries }),
      ...(info.syntaxDamagedEntries === undefined ? {} : { syntaxDamagedEntries: info.syntaxDamagedEntries }),
      ...(info.unknownRanges === undefined ? {} : { unknownRanges: info.unknownRanges }),
      ...(info.heuristicResynchronization === undefined ? {} : { heuristicResynchronization: info.heuristicResynchronization }),
      ...(info.retainedSources ? { retainedSources: info.retainedSources } : {}),
      ...(info.excludedEntries ? { excludedEntries: info.excludedEntries } : {}),
    };
    info.retainedSources?.forEach((source, index) => {
      if (result.entries[index]) result.entries[index].sourceLocation = source;
    });
    result.qualityReport?.issues.forEach(issue => issue.samples.forEach(sample => {
      if (sample.requestId === undefined) return;
      const source = info.retainedSources?.[sample.requestId];
      if (!source) return;
      // Path refers to the retained request array; exact original text position
      // remains separate because heuristic recovery may not know its ordinal.
      sample.originalLine = source.line;
      sample.originalColumn = source.column;
    }));
  }
  return { result, rawData };
}
