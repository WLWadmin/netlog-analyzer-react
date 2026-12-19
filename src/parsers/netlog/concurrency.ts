export interface PeakConcurrencyTracker {
  observe(phaseName: string, sourceId: number, time: number): void;
  finish(): number;
}

// 仅统计已闭合的 BEGIN→END 请求区间；截断日志中缺少 END 的 BEGIN 不再永久占用
// 并发槽位，避免把 peakConcurrency 抬高。同一时间点先结束后开始（半开区间）。
export function createPeakConcurrencyTracker(): PeakConcurrencyTracker {
  const openStarts = new Map<number, number>();
  const intervals: Array<{ start: number; end: number }> = [];

  return {
    observe(phaseName, sourceId, time) {
      if (!Number.isFinite(time)) return;
      if (phaseName === 'BEGIN') {
        openStarts.set(sourceId, time);
      } else if (phaseName === 'END') {
        const start = openStarts.get(sourceId);
        if (start === undefined) return;
        openStarts.delete(sourceId);
        if (time >= start) intervals.push({ start, end: time });
      }
    },
    finish() {
      if (intervals.length === 0) return 0;
      const points: Array<{ t: number; delta: number }> = [];
      for (const interval of intervals) {
        points.push({ t: interval.start, delta: 1 }, { t: interval.end, delta: -1 });
      }
      points.sort((a, b) => a.t - b.t || a.delta - b.delta);
      let current = 0;
      let peak = 0;
      for (const point of points) {
        current += point.delta;
        if (current > peak) peak = current;
      }
      return peak;
    },
  };
}
