import type { CompactEventIndex } from './netlogDatasetIndexer';
import type { TimelineStateView } from './netlogDatasetViews';
import {
  numericColumnAt,
  numericColumnValues,
  type NumericColumn,
} from './chunkedNumericColumn';

const DEFAULT_BUCKET_COUNT = 60;

export interface NetlogTimelineQuery {
  range?: { start: number; end: number; includeEnd: boolean };
  sourcePage?: number;
  errorPage?: number;
}

function nameOf(names: Record<number, string> | undefined, id: number, fallback: string): string {
  return names?.[id] || `${fallback}_${id}`;
}

function sortedCounts(
  ids: NumericColumn,
  flags: NumericColumn,
  names: Record<number, string> | undefined,
  fallback: string
): Array<{ name: string; count: number; errorCount: number }> {
  const map = new Map<number, { count: number; errorCount: number }>();
  let index = 0;
  for (const id of numericColumnValues(ids)) {
    if (numericColumnAt(flags, index) === 2) { index += 1; continue; }
    const row = map.get(id) || { count: 0, errorCount: 0 };
    row.count += 1;
    if (numericColumnAt(flags, index)) row.errorCount += 1;
    map.set(id, row);
    index += 1;
  }
  return Array.from(map.entries())
    .map(([id, row]) => ({ name: nameOf(names, id, fallback), ...row }))
    .sort((a, b) => b.errorCount - a.errorCount || b.count - a.count)
    .slice(0, 30);
}

function finiteTimeRange(times: NumericColumn): {
  start: number;
  end: number;
  timedEventCount: number;
} {
  let start = Infinity;
  let end = -Infinity;
  let timedEventCount = 0;
  for (const time of numericColumnValues(times)) {
    if (!Number.isFinite(time)) continue;
    timedEventCount += 1;
    if (time < start) start = time;
    if (time > end) end = time;
  }
  return timedEventCount > 0
    ? { start, end, timedEventCount }
    : { start: 0, end: 0, timedEventCount: 0 };
}

export function buildNetlogTimelineView(
  index: CompactEventIndex,
  query: NetlogTimelineQuery = {},
  overview?: TimelineStateView,
): TimelineStateView {
  const { start, end, timedEventCount } = overview
    ? {
        start: overview.timeRange.start,
        end: overview.timeRange.end,
        timedEventCount: overview.timeCoverage.timedEventCount,
      }
    : finiteTimeRange(index.time);
  const timeAvailable = timedEventCount > 0;
  const untimedEventCount = overview?.timeCoverage.untimedEventCount
    ?? Math.max(0, index.count - timedEventCount);
  const duration = Math.max(0, end - start);
  const bucketCount = duration > 0 ? Math.min(DEFAULT_BUCKET_COUNT, Math.max(1, timedEventCount)) : 1;
  const bucketSizeMs = duration > 0 ? duration / bucketCount : 1;
  const buckets: TimelineStateView['buckets'] = Array.from({ length: bucketCount }, (_, bucketIndex) => ({
    index: bucketIndex,
    start: start + bucketIndex * bucketSizeMs,
    end: bucketIndex === bucketCount - 1 ? end : start + (bucketIndex + 1) * bucketSizeMs,
    eventCount: 0,
    errorCount: 0,
  }));
  const sourceMap = new Map<number, TimelineStateView['sourceActivity'][number]>();
  const notableEvents: TimelineStateView['notableEvents'] = [];
  const sourcePage = Math.max(1, Math.floor(query.sourcePage || 1));
  const errorPage = Math.max(1, Math.floor(query.errorPage || 1));
  const errorOffset = (errorPage - 1) * 100;
  let errorCount = 0;
  let eventCount = 0;

  for (let eventId = 0; eventId < index.count; eventId += 1) {
    if (numericColumnAt(index.flags, eventId) === 2) continue;
    const rawTime = numericColumnAt(index.time, eventId);
    const time = typeof rawTime === 'number' && Number.isFinite(rawTime)
      ? rawTime
      : undefined;
    const hasFiniteTime = time !== undefined;
    if (hasFiniteTime) {
      const bucketIndex = duration > 0 ? Math.min(bucketCount - 1, Math.max(0, Math.floor((time - start) / bucketSizeMs))) : 0;
      const bucket = buckets[bucketIndex];
      bucket.eventCount += 1;
      if (numericColumnAt(index.flags, eventId)) bucket.errorCount += 1;
    }

    // Window selection precedes every limit. Adjacent buckets share no events,
    // except that the final bucket includes the capture's last timestamp.
    if (query.range && (
      !hasFiniteTime
      ||
      time < query.range.start
      || (query.range.includeEnd ? time > query.range.end : time >= query.range.end)
    )) continue;
    eventCount += 1;
    const sourceId = numericColumnAt(index.sourceId, eventId) || 0;
    const sourceTypeName = nameOf(
      index.sourceTypeNames,
      numericColumnAt(index.sourceTypeId, eventId) || 0,
      'SOURCE',
    );
    const source = sourceMap.get(sourceId) || {
      sourceId,
      sourceTypeName,
      eventCount: 0,
      errorCount: 0,
      firstEventId: eventId,
      lastEventId: eventId,
      ...(hasFiniteTime ? { firstTime: time, lastTime: time } : {}),
    };
    source.eventCount += 1;
    if (numericColumnAt(index.flags, eventId)) source.errorCount += 1;
    source.firstEventId = Math.min(source.firstEventId, eventId);
    source.lastEventId = Math.max(source.lastEventId, eventId);
    if (hasFiniteTime) {
      source.firstTime = source.firstTime === undefined
        ? time : Math.min(source.firstTime, time);
      source.lastTime = source.lastTime === undefined
        ? time : Math.max(source.lastTime, time);
    }
    sourceMap.set(sourceId, source);

    if (numericColumnAt(index.flags, eventId)) errorCount += 1;
    if (numericColumnAt(index.flags, eventId) && errorCount > errorOffset && notableEvents.length < 100) {
      notableEvents.push({
        sourceId,
        eventId,
        byteStart: numericColumnAt(index.byteStart, eventId),
        byteEnd: numericColumnAt(index.byteEnd, eventId),
        ...(hasFiniteTime ? { time } : {}),
        typeName: nameOf(
          index.eventTypeNames,
          numericColumnAt(index.typeId, eventId) || 0,
          'EVENT',
        ),
        sourceTypeName,
        phase: numericColumnAt(index.phase, eventId) || 0,
        hasError: true,
      });
    }
  }

  const evidenceGaps: string[] = [];
  if (index.qualityReport?.assessment?.availability === 'partial') {
    evidenceGaps.push('隔离事件不计入时间、错误密度或 source 活动；零命中不能证明正常。原始字节仍可查询。');
  }
  if (index.count === 0) {
    evidenceGaps.push('未发现 NetLog events，无法生成全局 Timeline。');
  } else {
    evidenceGaps.push('Timeline 展示事件时间分布和错误密度，不能单独说明根因；需要结合 Source Chain 与 raw event 复核。');
  }
  if (!timeAvailable && index.count > 0) {
    evidenceGaps.push('所有事件都缺少有效时间，不能绘制 Timeline 或选择时间窗口。');
  } else if (duration === 0 && timedEventCount > 0) {
    evidenceGaps.push('所有有效事件时间相同，Timeline 只能展示单桶分布。');
  }
  if (untimedEventCount > 0) {
    evidenceGaps.push(`${untimedEventCount} 个事件缺少有效时间，未计入时间桶；它们仍可通过 Source/Event 查询复核。`);
  }

  return {
    timeCoverage: { timedEventCount, untimedEventCount },
    timeTickOffset: index.timeTickOffset,
    timeRange: { start, end, duration, available: timeAvailable },
    bucketSizeMs,
    buckets,
    topEventTypes: overview?.topEventTypes ?? sortedCounts(index.typeId, index.flags, index.eventTypeNames, 'EVENT'),
    topSourceTypes: overview?.topSourceTypes ?? sortedCounts(index.sourceTypeId, index.flags, index.sourceTypeNames, 'SOURCE'),
    sourceActivity: Array.from(sourceMap.values())
      .sort((a, b) => b.errorCount - a.errorCount || b.eventCount - a.eventCount)
      .slice((sourcePage - 1) * 50, sourcePage * 50),
    notableEvents,
    selection: { eventCount, errorCount, sourceCount: sourceMap.size, sourcePage, errorPage },
    evidenceGaps,
  };
}
