import type { HarRequestEntry } from '../../harParser';
import { getHarTimingCompleteness } from './harTimingCompleteness';

export type HarDisplayTimingPhaseKey =
  | 'queueing'
  | 'stalled'
  | 'proxy'
  | 'dns'
  | 'tcp'
  | 'ssl'
  | 'service-worker-preparation'
  | 'service-worker-request'
  | 'send'
  | 'wait'
  | 'receive';

export interface HarNormalizedTimingPhase {
  key: HarDisplayTimingPhaseKey;
  available: boolean;
  durationMs: number;
  startOffsetMs: number;
  // Duration can remain known when a missing predecessor makes placement unknown.
  positionAvailable?: boolean;
  source:
    | 'har-standard'
    | 'chrome-custom'
    | 'derived-from-blocked'
    | 'derived-from-connect'
    | 'derived-from-worker-offsets';
  overlapsStandardTotal?: boolean;
  attributionAvailable?: boolean;
}

export interface HarNormalizedTiming {
  phases: HarNormalizedTimingPhase[];
  totalMs: number;
  accountedMs: number;
  unaccountedMs: number;
  responseStartOffsetMs?: number;
  hasChromeDetail: boolean;
  contradictory: boolean;
  positionsComplete: boolean;
}

const EPSILON_MS = 0.5;

function isAvailable(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function addPhase(phases: HarNormalizedTimingPhase[], phase: HarNormalizedTimingPhase): void {
  phases.push(phase);
}

function isUnknownPositionField(entry: HarRequestEntry, key: 'blocked' | 'dns' | 'connect' | 'ssl'): boolean {
  const state = entry.standard.timings[key].state;
  return state === 'missing' || state === 'invalid';
}

export function normalizeHarTiming(entry: HarRequestEntry): HarNormalizedTiming {
  const phases: HarNormalizedTimingPhase[] = [];
  const t = entry.timings;
  const a = entry.timingAvailability || {};
  const chrome = entry.chromeTiming;
  let offset = 0;
  let accountedMs = 0;
  let positionKnown = true;

  const blockedTotal = a.blocked === false ? undefined : t.blocked;
  const queueing = chrome?.blockedQueueingMs;
  const proxy = chrome?.blockedProxyMs;
  const hasChromeBlockedDetail = isAvailable(queueing) || isAvailable(proxy);

  if (isAvailable(blockedTotal)) {
    const safeQueueing = isAvailable(queueing) ? queueing : 0;
    const safeProxy = isAvailable(proxy) ? proxy : 0;
    if (hasChromeBlockedDetail) {
      const stalled = Math.max(0, blockedTotal - safeQueueing - safeProxy);
      if (isAvailable(queueing)) {
        addPhase(phases, { key: 'queueing', available: true, positionAvailable: positionKnown, durationMs: queueing, startOffsetMs: offset, source: 'chrome-custom' });
        offset += queueing;
      }
      if (isAvailable(proxy)) {
        addPhase(phases, { key: 'proxy', available: true, positionAvailable: positionKnown, durationMs: proxy, startOffsetMs: offset, source: 'chrome-custom' });
        offset += proxy;
      }
      addPhase(phases, { key: 'stalled', available: true, positionAvailable: positionKnown, durationMs: stalled, startOffsetMs: offset, source: 'derived-from-blocked' });
      offset += stalled;
    } else {
      addPhase(phases, { key: 'stalled', available: true, positionAvailable: positionKnown, durationMs: blockedTotal, startOffsetMs: offset, source: 'derived-from-blocked' });
      offset += blockedTotal;
    }
    accountedMs += blockedTotal;
  }
  if (isUnknownPositionField(entry, 'blocked')) positionKnown = false;

  if (a.dns !== false) {
    addPhase(phases, { key: 'dns', available: true, positionAvailable: positionKnown, durationMs: t.dns, startOffsetMs: offset, source: 'har-standard' });
    offset += t.dns;
    accountedMs += t.dns;
  }
  if (isUnknownPositionField(entry, 'dns')) positionKnown = false;

  const connectAvailable = a.connect !== false;
  const sslAvailable = a.ssl !== false;
  if (connectAvailable && sslAvailable) {
    const tcp = Math.max(0, t.connect - t.ssl);
    addPhase(phases, { key: 'tcp', available: true, positionAvailable: positionKnown, durationMs: tcp, startOffsetMs: offset, source: 'derived-from-connect' });
    offset += tcp;
    addPhase(phases, { key: 'ssl', available: true, positionAvailable: positionKnown, durationMs: t.ssl, startOffsetMs: offset, source: 'har-standard' });
    offset += t.ssl;
    accountedMs += t.connect;
  } else if (connectAvailable) {
    addPhase(phases, {
      key: 'tcp',
      available: true,
      positionAvailable: positionKnown,
      durationMs: t.connect,
      startOffsetMs: offset,
      source: 'har-standard',
      attributionAvailable: !isUnknownPositionField(entry, 'ssl'),
    });
    offset += t.connect;
    accountedMs += t.connect;
  } else if (sslAvailable) {
    addPhase(phases, { key: 'ssl', available: true, positionAvailable: false, durationMs: t.ssl, startOffsetMs: offset, source: 'har-standard' });
    positionKnown = false;
  }
  if (isUnknownPositionField(entry, 'connect')) positionKnown = false;

  const workerStart = chrome?.workerStartMs;
  const workerReady = chrome?.workerReadyMs;
  if (isAvailable(workerStart) && isAvailable(workerReady) && workerReady >= workerStart) {
    addPhase(phases, {
      key: 'service-worker-preparation',
      available: true,
      durationMs: workerReady - workerStart,
      startOffsetMs: workerStart,
      source: 'derived-from-worker-offsets',
      overlapsStandardTotal: true,
    });
  }

  const workerFetchStart = chrome?.workerFetchStartMs;
  const workerRespondWithSettled = chrome?.workerRespondWithSettledMs;
  if (isAvailable(workerFetchStart) && isAvailable(workerRespondWithSettled) && workerRespondWithSettled >= workerFetchStart) {
    addPhase(phases, {
      key: 'service-worker-request',
      available: true,
      durationMs: workerRespondWithSettled - workerFetchStart,
      startOffsetMs: workerFetchStart,
      source: 'derived-from-worker-offsets',
      overlapsStandardTotal: true,
    });
  }

  if (a.send !== false) {
    addPhase(phases, { key: 'send', available: true, positionAvailable: positionKnown, durationMs: t.send, startOffsetMs: offset, source: 'har-standard' });
    offset += t.send;
    accountedMs += t.send;
  }
  if (a.send === false) positionKnown = false;
  let responseStartOffsetMs: number | undefined;
  const sendAvailable = a.send !== false;
  const waitAvailable = a.wait !== false;
  if (a.wait !== false) {
    addPhase(phases, { key: 'wait', available: true, positionAvailable: positionKnown && sendAvailable, durationMs: t.wait, startOffsetMs: offset, source: 'har-standard' });
    offset += t.wait;
    accountedMs += t.wait;
    if (positionKnown && sendAvailable) responseStartOffsetMs = offset;
  }
  if (!waitAvailable) positionKnown = false;
  if (a.receive !== false) {
    addPhase(phases, { key: 'receive', available: true, positionAvailable: positionKnown && sendAvailable && waitAvailable, durationMs: t.receive, startOffsetMs: offset, source: 'har-standard' });
    offset += t.receive;
    accountedMs += t.receive;
  }
  if (a.receive === false) positionKnown = false;

  const totalMs = Math.max(0, entry.time || 0);
  const normalizedAccounted = Math.abs(accountedMs - totalMs) <= EPSILON_MS ? totalMs : accountedMs;
  const contradictory = getHarTimingCompleteness(entry).contradictions.length > 0;
  // Keep recorded durations for expert review, but do not fabricate positions
  // or expose contradictory phases as usable diagnostic evidence.
  if (contradictory) phases.forEach(phase => { phase.positionAvailable = false; });

  return {
    phases,
    totalMs,
    accountedMs: normalizedAccounted,
    unaccountedMs: Math.max(0, totalMs - normalizedAccounted),
    responseStartOffsetMs: contradictory ? undefined : responseStartOffsetMs,
    hasChromeDetail: Boolean(chrome && Object.values(chrome).some(value => value !== undefined)),
    contradictory,
    positionsComplete: positionKnown && !contradictory,
  };
}

export function getHarTimingPhase(timing: HarNormalizedTiming, key: HarDisplayTimingPhaseKey): HarNormalizedTimingPhase | undefined {
  if (timing.contradictory) return undefined;
  return timing.phases.find(phase => phase.key === key && phase.attributionAvailable !== false);
}
