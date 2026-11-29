import type { HarPageMarker, HarRequestEntry } from '../../harParser';
import type { HarDisplayTimingPhaseKey } from './harTimingNormalization';
import { normalizeHarTiming } from './harTimingNormalization';
import { getHarKnownDurationMs, getHarTimingCompleteness } from './harTimingCompleteness';

export interface HarWaterfallRange {
  minStart: number;
  maxEnd: number;
  span: number;
  available: boolean;
}

export interface HarWaterfallPosition {
  leftPercent: number;
  widthPercent: number;
  startOffsetMs: number;
  durationMs: number;
  available: boolean;
}

export interface HarWaterfallSegment {
  key: HarDisplayTimingPhaseKey | 'unaccounted';
  leftPercent: number;
  widthPercent: number;
  durationMs: number;
  label: string;
  color: string;
  striped?: boolean;
}

export type HarWaterfallSortKey =
  | 'start-time'
  | 'response-time'
  | 'end-time'
  | 'total-duration'
  | 'latency';

export interface HarWaterfallMarkerPosition {
  key: string;
  label: string;
  leftPercent: number;
  color: string;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function isHarTimelineEntryAvailable(entry: HarRequestEntry): boolean {
  return getHarKnownDurationMs(entry) !== undefined && Number.isFinite(entry.startMs) && entry.startMs > 0;
}

// Diagnostic intervals describe all related requests, unlike a visible waterfall
// subset. One unknown endpoint prevents a complete interval from being inferred.
export function buildHarRequestTimeRange(entries: HarRequestEntry[]): { startMs: number; endMs: number } | undefined {
  if (!entries.length || !entries.every(entry => isHarTimelineEntryAvailable(entry) && Number.isFinite(entry.startMs + entry.time))) return undefined;
  return {
    startMs: Math.min(...entries.map(entry => entry.startMs)),
    endMs: Math.max(...entries.map(entry => entry.startMs + entry.time)),
  };
}

export function buildHarWaterfallRange(entries: HarRequestEntry[]): HarWaterfallRange {
  let minStart = Infinity;
  let maxEnd = -Infinity;

  for (const entry of entries) {
    if (!isHarTimelineEntryAvailable(entry)) continue;
    minStart = Math.min(minStart, entry.startMs);
    maxEnd = Math.max(maxEnd, entry.startMs + entry.time);
  }

  const span = maxEnd - minStart;
  if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd) || !Number.isFinite(span) || span <= 0) {
    return { minStart: 0, maxEnd: 0, span: 0, available: false };
  }

  return { minStart, maxEnd, span, available: true };
}

export function getHarWaterfallPosition(entry: HarRequestEntry, range: HarWaterfallRange): HarWaterfallPosition {
  if (!range.available || !isHarTimelineEntryAvailable(entry)) {
    return { leftPercent: 0, widthPercent: 0, startOffsetMs: 0, durationMs: entry.time || 0, available: false };
  }

  const startOffsetMs = entry.startMs - range.minStart;
  const leftPercent = clampPercent((startOffsetMs / range.span) * 100);
  const visibleDuration = Math.max(0, Math.min(entry.startMs + entry.time, range.maxEnd) - Math.max(entry.startMs, range.minStart));
  const widthPercent = clampPercent((visibleDuration / range.span) * 100);

  return {
    leftPercent,
    widthPercent,
    startOffsetMs,
    durationMs: entry.time,
    available: entry.startMs <= range.maxEnd && entry.startMs + entry.time >= range.minStart,
  };
}

export function getHarWaterfallSortValue(entry: HarRequestEntry, key: HarWaterfallSortKey): number {
  const normalized = normalizeHarTiming(entry);
  const send = normalized.phases.find(phase => phase.key === 'send' && phase.available);

  switch (key) {
    case 'start-time':
      return entry.startMs > 0 ? entry.startMs : Number.POSITIVE_INFINITY;
    case 'response-time':
      return entry.startMs > 0 && normalized.responseStartOffsetMs !== undefined
        ? entry.startMs + normalized.responseStartOffsetMs
        : Number.POSITIVE_INFINITY;
    case 'end-time':
      return isHarTimelineEntryAvailable(entry) ? entry.startMs + entry.time : Number.POSITIVE_INFINITY;
    case 'total-duration':
      return getHarTimingCompleteness(entry).totalAvailable ? entry.time : Number.POSITIVE_INFINITY;
    case 'latency':
      return send && normalized.responseStartOffsetMs !== undefined
        ? Math.max(0, normalized.responseStartOffsetMs - send.startOffsetMs)
        : Number.POSITIVE_INFINITY;
  }
}

export function sortHarWaterfallEntries(entries: HarRequestEntry[], key: HarWaterfallSortKey): HarRequestEntry[] {
  return [...entries].sort((a, b) => {
    const aValue = getHarWaterfallSortValue(a, key);
    const bValue = getHarWaterfallSortValue(b, key);
    if (Number.isFinite(aValue) && !Number.isFinite(bValue)) return -1;
    if (!Number.isFinite(aValue) && Number.isFinite(bValue)) return 1;
    const delta = aValue - bValue;
    if (delta !== 0 && !Number.isNaN(delta)) return delta;
    return a.id - b.id;
  });
}

export function getHarWaterfallMarkers(
  markers: HarPageMarker[] | undefined,
  range: HarWaterfallRange,
): HarWaterfallMarkerPosition[] {
  if (!range.available || !markers?.length) return [];

  const positions: HarWaterfallMarkerPosition[] = [];
  markers.forEach((marker, index) => {
    if (!Number.isFinite(marker.startMs) || (marker.startMs || 0) <= 0) return;
    const events: Array<{ kind: 'dcl' | 'load'; offset?: number; label: string; color: string }> = [
      { kind: 'dcl', offset: marker.domContentLoadedMs, label: 'DOMContentLoaded', color: '#2563eb' },
      { kind: 'load', offset: marker.loadMs, label: 'Load', color: '#dc2626' },
    ];
    events.forEach(event => {
      if (!Number.isFinite(event.offset) || (event.offset || 0) < 0) return;
      const absoluteMs = (marker.startMs || 0) + (event.offset || 0);
      if (absoluteMs < range.minStart || absoluteMs > range.maxEnd) return;
      positions.push({
        key: `${marker.pageId || index}-${event.kind}`,
        label: `${event.label}${marker.title ? ` · ${marker.title}` : ''}`,
        leftPercent: clampPercent(((absoluteMs - range.minStart) / range.span) * 100),
        color: event.color,
      });
    });
  });
  return positions;
}

const SEGMENT_STYLES: Record<HarDisplayTimingPhaseKey | 'unaccounted', { label: string; color: string; striped?: boolean }> = {
  queueing: { label: 'Queueing', color: 'color-mix(in srgb, var(--text-muted) 72%, transparent)' },
  stalled: { label: 'Stalled', color: 'color-mix(in srgb, var(--text-secondary) 72%, transparent)' },
  proxy: { label: 'Proxy', color: 'color-mix(in srgb, var(--border-light) 72%, transparent)' },
  dns: { label: 'DNS', color: 'color-mix(in srgb, var(--color-info) 78%, transparent)' },
  tcp: { label: 'TCP', color: 'color-mix(in srgb, var(--accent-orange) 78%, transparent)' },
  ssl: { label: 'SSL', color: 'color-mix(in srgb, var(--accent-purple) 78%, transparent)' },
  'service-worker-preparation': { label: 'SW Prep', color: 'color-mix(in srgb, var(--accent-cyan) 42%, transparent)' },
  'service-worker-request': { label: 'SW Request', color: 'color-mix(in srgb, var(--accent-cyan) 64%, transparent)' },
  send: { label: 'Send', color: 'color-mix(in srgb, var(--color-info) 58%, transparent)' },
  wait: { label: 'Waiting', color: 'color-mix(in srgb, var(--color-success) 72%, transparent)' },
  receive: { label: 'Download', color: 'color-mix(in srgb, var(--color-primary) 88%, transparent)' },
  unaccounted: { label: 'Unaccounted', color: 'color-mix(in srgb, var(--text-muted) 24%, transparent)', striped: true },
};

export function getHarWaterfallSegments(entry: HarRequestEntry, range?: HarWaterfallRange): HarWaterfallSegment[] {
  const timing = normalizeHarTiming(entry);
  const total = Math.max(timing.totalMs, timing.accountedMs, 1);
  const standardPhases = timing.phases.filter(phase => !phase.overlapsStandardTotal);
  const segments: HarWaterfallSegment[] = standardPhases
    .filter(phase => phase.available && phase.positionAvailable !== false && phase.durationMs >= 0)
    .map(phase => {
      const style = SEGMENT_STYLES[phase.key];
      return {
        key: phase.key,
        leftPercent: clampPercent((phase.startOffsetMs / total) * 100),
        widthPercent: clampPercent((phase.durationMs / total) * 100),
        durationMs: phase.durationMs,
        label: phase.key === 'tcp' && phase.attributionAvailable === false ? 'Connection (unsplit)' : style.label,
        color: style.color,
        striped: style.striped,
      };
    });

  if (timing.unaccountedMs > 0 && getHarTimingCompleteness(entry).complete && timing.positionsComplete) {
    const style = SEGMENT_STYLES.unaccounted;
    segments.push({
      key: 'unaccounted',
      leftPercent: clampPercent((timing.accountedMs / total) * 100),
      widthPercent: clampPercent((timing.unaccountedMs / total) * 100),
      durationMs: timing.unaccountedMs,
      label: style.label,
      color: style.color,
      striped: style.striped,
    });
  }

  if (!range?.available) return segments;
  if (!isHarTimelineEntryAvailable(entry)) return [];
  const clippedStart = Math.max(entry.startMs, range.minStart);
  const clippedEnd = Math.min(entry.startMs + entry.time, range.maxEnd);
  const visibleDuration = clippedEnd - clippedStart;
  if (visibleDuration <= 0) return [];
  return segments.flatMap(segment => {
    const start = entry.startMs + segment.leftPercent / 100 * total;
    const end = start + segment.widthPercent / 100 * total;
    const left = Math.max(start, clippedStart);
    const right = Math.min(end, clippedEnd);
    return right <= left ? [] : [{
      ...segment,
      leftPercent: (left - clippedStart) / visibleDuration * 100,
      widthPercent: (right - left) / visibleDuration * 100,
    }];
  });
}

export function filterHarTimelineEntries(entries: HarRequestEntry[], range: HarWaterfallRange | null): HarRequestEntry[] {
  if (!range) return entries;
  return entries.filter(entry => isHarTimelineEntryAvailable(entry)
    && entry.startMs <= range.maxEnd && entry.startMs + entry.time >= range.minStart);
}

export function getHarTimelineTicks(span: number, width: number): number[] {
  if (!Number.isFinite(span) || span <= 0) return [];
  const target = span / Math.max(1, Math.floor(width / 100));
  const power = 10 ** Math.floor(Math.log10(target));
  const step = ([1, 2, 5, 10].find(multiplier => multiplier * power >= target) || 10) * power;
  const ticks: number[] = [];
  for (let value = 0; value <= span && ticks.length < 100; value += step) ticks.push(value);
  return ticks;
}
