import { checkNetlogEvent, createFileQualityCollector, FileQualityError } from '../shared/fileQuality';
import { isRecord, type NetlogEventRecord } from '../shared/rootFormatGuard';
import type { AnalysisResult } from './parser';

/** Record boundaries are established by JSON parsing/scanning before this guard. */
export function createNetlogEventQuality() {
  const collector = createFileQualityCollector('netlog');
  const affectedSources = new Set<number>();
  let unknownOwner = false;
  let total = 0;
  let quarantined = 0;
  return {
    accept(value: unknown, eventId: number, root = '$.events'): value is NetlogEventRecord {
      total += 1;
      if (checkNetlogEvent(collector, value, eventId, root, 'warning')) return true;
      quarantined += 1;
      const source = isRecord(value) ? (isRecord(value.source) ? value.source.id : value.source_id) : undefined;
      if (typeof source !== 'number' || !Number.isSafeInteger(source) || source < 0 || affectedSources.size >= 1024) {
        unknownOwner = true;
      } else affectedSources.add(source);
      return false;
    },
    finish(scanComplete = true) {
      const report = collector.finish(scanComplete ? 'records' : 'partial', {
        originalRecords: scanComplete ? { state: 'exact', value: total } : { state: 'unknown' },
        reliableRecords: total - quarantined,
        quarantinedRecords: quarantined,
        excludedRecords: { state: 'exact', value: 0 },
        scanComplete,
      });
      if (total > 0 && total === quarantined) throw new FileQualityError(report);
      return report;
    },
    restrict(result: AnalysisResult) {
      if (result.qualityReport?.assessment?.availability === 'partial') {
        result.info = result.info.filter(issue => issue.severity !== 'ok');
      }
      if (!quarantined) return;
      const affectedRequestIds = new Set<number>();
      for (const request of result.urlRequests) {
        if (!unknownOwner && ![request.id, ...(request.relatedSourceIds || [])].some(id => affectedSources.has(id))) continue;
        affectedRequestIds.add(request.id);
        // Quarantine limits attribution and completeness, not facts obtained
        // from accepted records. Preserve the observed lifetime endpoint and
        // same-source operation windows, including their original event IDs.
        request.outcome = {
          ...request.outcome, state: 'unknown',
          directErrorCount: request.outcome?.directErrorCount || 0,
        };
        request.evidenceLimitations = [
          unknownOwner
            ? '隔离事件无法确定归属；已记录的终点和阶段窗口可复核，完整阶段归属与最终结果推断受限。'
            : '关联 Source 存在隔离事件；已记录的终点和阶段窗口可复核，完整阶段归属与最终结果推断受限。',
        ];
      }
      result.connectionFailures = result.connectionFailures.filter(failure =>
        failure.requestId !== undefined && !affectedRequestIds.has(failure.requestId));
      result.stalledRequests = result.stalledRequests.filter(request => !affectedRequestIds.has(request.id));
      result.info = result.info.filter(issue => issue.severity !== 'ok');
    },
  };
}
