import { buildNetlogTimelineView } from './netlogTimelineView';
import type { CompactEventIndex } from './netlogDatasetIndexer';

describe('buildNetlogTimelineView', () => {
  it('按时间 bucket 聚合事件和错误密度', () => {
    const index: CompactEventIndex = {
      count: 3,
      time: [0, 50, 100],
      typeId: [1, 2, 2],
      sourceTypeId: [10, 10, 11],
      sourceId: [100, 100, 101],
      phase: [0, 1, 2],
      flags: [0, 1, 1],
      byteStart: [0, 20, 40],
      byteEnd: [10, 30, 50],
      eventTypeNames: { 1: 'URL_REQUEST_START_JOB', 2: 'SOCKET_CONNECT' },
      sourceTypeNames: { 10: 'URL_REQUEST', 11: 'SOCKET' },
      timeTickOffset: 1741095022562,
    };

    const view = buildNetlogTimelineView(index);

    expect(view.timeTickOffset).toBe(1741095022562);
    expect(view.timeRange).toEqual({ start: 0, end: 100, duration: 100, available: true });
    expect(view.timeCoverage).toEqual({ timedEventCount: 3, untimedEventCount: 0 });
    expect(view.buckets.reduce((sum, bucket) => sum + bucket.eventCount, 0)).toBe(3);
    expect(view.buckets.reduce((sum, bucket) => sum + bucket.errorCount, 0)).toBe(2);
    expect(view.topEventTypes[0]).toEqual({ name: 'SOCKET_CONNECT', count: 2, errorCount: 2 });
    expect(view.sourceActivity).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: 100, eventCount: 2, errorCount: 1 }),
    ]));
    expect(view.notableEvents).toHaveLength(2);
  });

  it('处理大文件事件时间轴时不展开超大数组', () => {
    const count = 200_000;
    const index: CompactEventIndex = {
      count,
      time: Array.from({ length: count }, (_, eventId) => eventId),
      typeId: Array.from({ length: count }, () => 1),
      sourceTypeId: Array.from({ length: count }, () => 10),
      sourceId: Array.from({ length: count }, (_, eventId) => eventId % 100),
      phase: Array.from({ length: count }, () => 0),
      flags: Array.from({ length: count }, (_, eventId) => eventId % 1000 === 0 ? 1 : 0),
      byteStart: Array.from({ length: count }, (_, eventId) => eventId * 10),
      byteEnd: Array.from({ length: count }, (_, eventId) => eventId * 10 + 9),
      eventTypeNames: { 1: 'URL_REQUEST_START_JOB' },
      sourceTypeNames: { 10: 'URL_REQUEST' },
    };

    const view = buildNetlogTimelineView(index);

    expect(view.timeRange).toEqual({ start: 0, end: count - 1, duration: count - 1, available: true });
    expect(view.buckets.reduce((sum, bucket) => sum + bucket.eventCount, 0)).toBe(count);
    expect(view.notableEvents).toHaveLength(100);
    const late = buildNetlogTimelineView(index, {
      range: { start: 150_000, end: 199_999, includeEnd: true },
    }, view);
    expect(late.selection).toMatchObject({ eventCount: 50_000, errorCount: 50 });
    expect(late.notableEvents[0].eventId).toBe(150_000);
    const secondPage = buildNetlogTimelineView(index, { errorPage: 2 }, view);
    expect(secondPage.notableEvents[0].eventId).toBe(100_000);
    expect(secondPage.selection?.errorCount).toBe(200);
  });

  it('uses disjoint bucket windows and includes the final endpoint', () => {
    const index: CompactEventIndex = {
      count: 4, time: [0, 1, 2, 3], typeId: [1, 1, 1, 1],
      sourceTypeId: [1, 1, 1, 1], sourceId: [1, 2, 3, 4],
      phase: [0, 0, 0, 0], flags: [1, 1, 1, 1],
      byteStart: [0, 10, 20, 30], byteEnd: [9, 19, 29, 39],
    };
    const overview = buildNetlogTimelineView(index);
    const ids = overview.buckets.flatMap((bucket, position) => {
      expect(bucket.end).toBeGreaterThanOrEqual(bucket.start);
      const view = buildNetlogTimelineView(index, {
        range: { start: bucket.start, end: bucket.end, includeEnd: position === overview.buckets.length - 1 },
      }, overview);
      expect(view.selection?.eventCount).toBe(bucket.eventCount);
      return view.notableEvents.map(event => event.eventId);
    });
    expect(ids).toEqual([0, 1, 2, 3]);
  });

  it('不把缺失时间回退为 0ms，并从窗口选择中排除无时间事件', () => {
    const index: CompactEventIndex = {
      count: 3,
      time: [Number.NaN, 50, Number.NaN],
      typeId: [1, 1, 1],
      sourceTypeId: [10, 10, 11],
      sourceId: [100, 100, 101],
      phase: [0, 0, 0],
      flags: [1, 0, 1],
      byteStart: [0, 10, 20],
      byteEnd: [9, 19, 29],
      eventTypeNames: { 1: 'URL_REQUEST_START_JOB' },
      sourceTypeNames: { 10: 'URL_REQUEST', 11: 'SOCKET' },
    };

    const view = buildNetlogTimelineView(index);
    const selected = buildNetlogTimelineView(index, {
      range: { start: 50, end: 50, includeEnd: true },
    }, view);

    expect(view.timeRange).toEqual({ start: 50, end: 50, duration: 0, available: true });
    expect(view.timeCoverage).toEqual({ timedEventCount: 1, untimedEventCount: 2 });
    expect(view.buckets).toEqual([
      expect.objectContaining({ start: 50, end: 50, eventCount: 1, errorCount: 0 }),
    ]);
    expect(view.selection).toMatchObject({ eventCount: 3, errorCount: 2, sourceCount: 2 });
    expect(selected.selection).toMatchObject({ eventCount: 1, errorCount: 0, sourceCount: 1 });
    const untimedSource = view.sourceActivity.find(source => source.sourceId === 101);
    expect(untimedSource).toBeDefined();
    expect(untimedSource).not.toHaveProperty('firstTime');
    expect(untimedSource).not.toHaveProperty('lastTime');
    expect(view.evidenceGaps).toContain(
      '2 个事件缺少有效时间，未计入时间桶；它们仍可通过 Source/Event 查询复核。',
    );
  });

  it('没有任何有效时间时明确标记不可绘制', () => {
    const index: CompactEventIndex = {
      count: 1,
      time: [Number.NaN],
      typeId: [1],
      sourceTypeId: [10],
      sourceId: [100],
      phase: [0],
      flags: [1],
      byteStart: [0],
      byteEnd: [9],
    };

    const view = buildNetlogTimelineView(index);

    expect(view.timeRange).toEqual({ start: 0, end: 0, duration: 0, available: false });
    expect(view.timeCoverage).toEqual({ timedEventCount: 0, untimedEventCount: 1 });
    expect(view.buckets[0]).toMatchObject({ eventCount: 0, errorCount: 0 });
    expect(view.evidenceGaps).toContain(
      '所有事件都缺少有效时间，不能绘制 Timeline 或选择时间窗口。',
    );
  });
});
