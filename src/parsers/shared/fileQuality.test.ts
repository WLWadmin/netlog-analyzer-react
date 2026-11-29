import { parseHar } from '../../harParser';
import { parseLog } from '../netlog/parser';
import { createNetlogStreamingAnalyzer } from '../netlog/streamingAnalyzer';
import { parseHarInput } from '../../utils/parseHarInput';
import { assessFileQuality, createFileQualityCollector, checkHarEntry, checkNetlogEvent, FileQualityError, parseNetlogJson } from './fileQuality';

const harEntry = {
  startedDateTime: '2026-10-28T00:00:00Z', time: 10,
  request: { method: 'GET', url: 'https://example.test/', headers: [], cookies: [] },
  response: { status: 200, headers: [], cookies: [], content: { size: 0 } },
  timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 10, receive: 0 },
};
const event = { time: '12.25', type: 1, source: { id: 7, type: 1 }, phase: 0, params: {} };
const reportFor = (entry: unknown) => parseHar({ log: { entries: [entry] } }).qualityReport!;

describe('file quality checks', () => {
  it('counts accepted missing-field records independently from field issues and quarantine', () => {
    const har = parseHar({ log: { entries: [harEntry, { ...harEntry, request: {}, timings: {} }] } });
    expect(har.qualityReport?.assessment?.facts).toMatchObject({
      reliableRecords: 2, missingFieldRecords: { state: 'exact', value: 1 },
      timingIncompleteRecords: { state: 'exact', value: 1 }, confirmedUnparsedRecords: 0,
    });
    expect(har.qualityReport?.issues.reduce((sum, issue) => sum + issue.count, 0)).toBe(5);
    const netlog = parseLog({ events: [event, { ...event, time: undefined, source: {} }] }).result;
    expect(netlog.qualityReport?.assessment?.facts).toMatchObject({
      reliableRecords: 1, quarantinedRecords: 1, confirmedUnparsedRecords: 1,
      missingFieldRecords: { state: 'exact', value: 0 },
    });
    expect(netlog.qualityReport?.issues.flatMap(issue => issue.samples)).toContainEqual({
      jsonPath: '$.events[1].time', eventId: 1,
    });
  });
  it('preserves accepted-field counts and confirmed exclusions after partial repair', () => {
    const repaired = parseHarInput({ log: { entries: [{ ...harEntry, timings: {} }] } }, {
      repaired: true, recoveredEntries: 1, totalEntries: 3, droppedEntries: 2,
      recoveryRate: 33, reason: '', warnings: [],
    }).result;
    expect(repaired.qualityReport?.assessment?.facts).toMatchObject({
      originalRecords: { state: 'unknown' }, excludedRecords: { state: 'unknown' },
      confirmedUnparsedRecords: 2, missingFieldRecords: { state: 'exact', value: 1 },
      timingIncompleteRecords: { state: 'exact', value: 1 },
    });
  });
  it('grades complete HAR from explicit record facts, including a known empty file', () => {
    expect(reportFor(harEntry).assessment).toMatchObject({
      grade: { kind: 'har', value: 'Q0' }, availability: 'complete',
      facts: { originalRecords: { state: 'exact', value: 1 }, reliableRecords: 1 },
    });
    expect(parseHar({ log: { entries: [] } }).qualityReport?.assessment).toMatchObject({
      grade: { kind: 'har', value: 'Q0' }, availability: 'empty',
    });
    expect(reportFor({ ...harEntry, time: 'invalid' }).assessment?.grade).toEqual({ kind: 'har', value: 'Q2' });
    expect(createFileQualityCollector('har').finish().assessment).toBeUndefined();
  });

  it('does not convert repair lower bounds or zero exclusions into complete coverage', () => {
    const info = { repaired: true, recoveredEntries: 1, totalEntries: 1, droppedEntries: 0, recoveryRate: 100, reason: '', warnings: [] };
    expect(parseHarInput({ log: { entries: [harEntry] } }, info).result.qualityReport?.assessment).toMatchObject({
      grade: { kind: 'har', value: 'Q3' }, availability: 'partial',
      facts: { originalRecords: { state: 'unknown' }, reliableRecords: 1 },
    });
    expect(parseHarInput({ log: { entries: [harEntry] } }, { ...info, totalEntriesExact: true }).result.qualityReport?.assessment?.grade)
      .toEqual({ kind: 'har', value: 'Q1' });
  });

  it('never adds a HAR grade to native NetLog quality or guesses an empty damaged file', () => {
    const facts = {
      originalRecords: { state: 'unknown' as const }, reliableRecords: 0,
      quarantinedRecords: 0, excludedRecords: { state: 'unknown' as const },
      scanComplete: false, diagnosticFieldsInvalid: true,
    };
    expect(assessFileQuality('har', facts)).toMatchObject({ grade: { kind: 'har', value: 'Q4' }, availability: 'unavailable' });
    expect(assessFileQuality('netlog', facts).grade).toEqual({ kind: 'native-only' });
  });
  it.each(['method', 'url'])('rejects unsafe request %s before UI consumers receive it', key => {
    let failure: unknown;
    try {
      parseHar({ log: { entries: [harEntry, { ...harEntry, request: { ...harEntry.request, [key]: 42 } }] } });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(FileQualityError);
    if (!(failure instanceof FileQualityError)) throw new Error('expected validation failure');
    expect(failure.qualityReport).toMatchObject({ status: 'fatal', scope: 'partial', checkedRecords: 2 });
    expect(failure.qualityReport.issues.flatMap(issue => issue.samples)).toContainEqual({
      jsonPath: `$.log.entries[1].request.${key}`, requestId: 1,
    });
  });

  it('reports unsafe content types and does not turn numeric timestamps into timeline positions', () => {
    expect(() => parseHar({ log: { entries: [{ ...harEntry, response: {
      ...harEntry.response, content: { mimeType: 42 },
    } }] } })).toThrow(FileQualityError);
    const result = parseHar({ log: { entries: [{ ...harEntry, startedDateTime: 42 }] } });
    expect(result.entries[0].startMs).toBeNaN();
    expect(result.qualityReport?.issues.some(issue => issue.code === 'timestamp')).toBe(true);
  });

  it('accepts zero timings/status and optional -1 stages without inventing errors', () => {
    expect(reportFor(harEntry)).toMatchObject({ status: 'checked', checkedRecords: 1, scope: 'records', issues: [] });
    expect(reportFor({ ...harEntry, response: { ...harEntry.response, status: 0 } }).issues).toEqual([]);
  });

  it.each([{}, { send: -1, wait: 10, receive: 0 }, { send: 0, wait: 'NaN', receive: 0 }])(
    'retains incomplete/invalid timing positions and preserves the request', timings => {
      const result = parseHar({ log: { entries: [{ ...harEntry, timings }] } });
      expect(result.entries[0].id).toBe(0);
      expect(result.entries[0].isFailed).toBe(false);
      expect(result.qualityReport?.status).toBe('issues');
      expect(result.qualityReport?.issues.flatMap(issue => issue.samples).some(sample =>
        sample.requestId === 0 && sample.jsonPath.startsWith('$.log.entries[0].timings.'))).toBe(true);
    });

  it('detects numeric strings without exposing the raw value', () => {
    const report = reportFor({ ...harEntry, time: 'SECRET_VALUE', response: { ...harEntry.response, status: '200' } });
    expect(report.issues.find(issue => issue.code === 'number')?.count).toBe(2);
    expect(JSON.stringify(report)).not.toContain('SECRET_VALUE');
  });

  it('flags timing contradictions, excluding ssl from the sum and allowing rounding', () => {
    expect(reportFor({ ...harEntry, time: 20, timings: { ...harEntry.timings, connect: 10, ssl: 10 } }).issues).toEqual([]);
    expect(reportFor({ ...harEntry, time: 9 }).issues).toEqual([]);
    expect(reportFor({ ...harEntry, time: 1 }).issues.some(issue => issue.code === 'timing')).toBe(true);
    expect(reportFor({ ...harEntry, timings: { ...harEntry.timings, connect: 2, ssl: 10 } }).issues.some(issue => issue.code === 'timing')).toBe(true);
  });

  it('bounds locator storage while retaining exact counts for large inputs', () => {
    const collector = createFileQualityCollector('har');
    for (let id = 0; id < 25000; id++) checkHarEntry(collector, { ...harEntry, time: 'invalid' }, id);
    const report = collector.finish();
    expect(report.checkedRecords).toBe(25000);
    expect(report.issues[0]).toMatchObject({ count: 25000, samples: expect.any(Array) });
    expect(report.issues[0].samples).toHaveLength(8);
  });

  it('propagates structural fatal errors with the actual request position', () => {
    let failure: unknown;
    try {
      parseHar({ log: { entries: [harEntry, { request: {} }] } });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(FileQualityError);
    if (!(failure instanceof FileQualityError)) throw new Error('expected validation failure');
    expect(failure.qualityReport.status).toBe('fatal');
    expect(failure.qualityReport.assessment).toMatchObject({ grade: { kind: 'har', value: 'Q4' }, availability: 'unavailable' });
    expect(failure.qualityReport.issues[0].samples[0].requestId).toBe(1);
  });

  it('always retains the fatal locator after the warning sample limit is reached', () => {
    const collector = createFileQualityCollector('netlog');
    for (let eventId = 0; eventId < 20; eventId++) checkNetlogEvent(collector, { ...event, params: [] }, eventId);
    expect(checkNetlogEvent(collector, null, 20)).toBe(false);
    const report = collector.finish('partial');
    expect(report.issues[0]).toMatchObject({ severity: 'fatal', count: 21 });
    expect(report.issues[0].samples).toHaveLength(8);
    expect(report.issues[0].samples[7]).toEqual({ jsonPath: '$.events[20]', eventId: 20 });
  });

  it('labels repaired capture coverage separately from checked retained requests', () => {
    const info = { repaired: true, recoveredEntries: 1, totalEntries: 1, droppedEntries: 0, recoveryRate: 100, reason: '', warnings: [] };
    const result = parseHarInput({ log: { entries: [harEntry] } }, info).result;
    expect(result.qualityReport).toMatchObject({ scope: 'partial', status: 'issues', checkedRecords: 1 });
    expect(result.qualityReport?.issues.some(issue => issue.code === 'recovery')).toBe(true);
  });

  it('accepts Chromium numeric time strings in normal and streaming paths', () => {
    expect(parseLog({ events: [event] }).events[0].time).toBe(12.25);
    const analyzer = createNetlogStreamingAnalyzer();
    analyzer.accept(event);
    expect(analyzer.finish().result.qualityReport).toMatchObject({ checkedRecords: 1, status: 'checked', scope: 'records' });
  });

  it.each(['', '12junk', 'NaN', '0x10', null, -1, Infinity])('stops invalid NetLog clocks before they become zero: %s', time => {
    expect(() => parseLog({ events: [{ ...event, time }] })).toThrow(FileQualityError);
    const analyzer = createNetlogStreamingAnalyzer();
    analyzer.accept({ ...event, time }, 42);
    expect(() => analyzer.finish()).toThrow(FileQualityError);
  });

  it('distinguishes native empty data from an unavailable capture and a missing clock origin', () => {
    const { result } = parseLog({ constants: { timeTickOffset: null }, events: [] });
    expect(result.qualityReport?.assessment).toMatchObject({ grade: { kind: 'native-only' }, availability: 'empty' });
    expect(result.netlogClockContext?.confidence).toBe('none');
    const stream = createNetlogStreamingAnalyzer({ constants: { timeTickOffset: null } });
    expect(stream.finish().result.netlogClockContext?.confidence).toBe('none');
    const truncated = createNetlogStreamingAnalyzer();
    truncated.accept(event);
    expect(truncated.finish(false).result.qualityReport?.assessment).toMatchObject({
      availability: 'partial', facts: { originalRecords: { state: 'unknown' }, scanComplete: false },
    });
  });

  it('retains original logEvents positions and source IDs', () => {
    const { result } = parseLog({ logEvents: [event, { ...event, time: 'bad' }] });
    expect(result.qualityReport?.assessment).toMatchObject({ availability: 'partial',
      facts: { originalRecords: { state: 'exact', value: 2 }, reliableRecords: 1, quarantinedRecords: 1 } });
    expect(result.qualityReport?.issues[0].samples[0]).toEqual({
      jsonPath: '$.logEvents[1].time', eventId: 1, sourceId: 7,
    });
  });

  it('quarantines related bad events without shifting valid terminal IDs or blaming another request', () => {
    const raw = {
      constants: {
        logEventTypes: { REQUEST_ALIVE: 100, URL_REQUEST_START_JOB: 101 },
        logSourceType: { URL_REQUEST: 1 },
      },
      events: [
        { ...event, time: '0', type: 100, phase: 1 },
        { ...event, time: '1', type: 101, phase: 1, params: { url: 'https://example.test/a', method: 'GET' } },
        { ...event, time: 'bad', type: 100, phase: 0 },
        { ...event, time: '3', type: 100, phase: 2, params: { net_error: 0 } },
        { ...event, source: { id: 8, type: 1 }, time: '4', type: 101, phase: 1, params: { url: 'https://example.test/b' } },
        { ...event, source: { id: 8, type: 1 }, time: '5', type: 100, phase: 2, params: { net_error: -106 } },
      ],
    };
    const full = parseLog(raw);
    const stream = createNetlogStreamingAnalyzer({ constants: raw.constants });
    raw.events.forEach((value, id) => stream.accept(value, id));
    const streamed = stream.finish();
    expect(full.events.map(value => value.originalEventId)).toEqual([0, 1, 3, 4, 5]);
    for (const result of [full.result, streamed.result]) {
      expect(result.totalEvents).toBe(6);
      const damaged = result.urlRequests.find(request => request.id === 7);
      expect(damaged?.outcome?.state).toBe('unknown');
      expect(damaged?.duration).toBe(3);
      expect(damaged?.endTime).toBe(3);
      expect(damaged?.outcome?.terminalEventId).toBe(3);
      expect(damaged?.timeline).toEqual({});
      expect(result.urlRequests.find(request => request.id === 8)?.outcome).toMatchObject({
        state: 'failed', terminalEventId: 5, terminalCode: -106,
      });
      expect(result.connectionFailures.map(failure => failure.requestId)).toEqual([8]);
      expect(result.info.some(issue => issue.severity === 'ok')).toBe(false);
    }
  });

  it('limits all request outcomes when a quarantined record has an unknown owner', () => {
    const raw = { constants: { logEventTypes: { REQUEST_ALIVE: 100, URL_REQUEST_START_JOB: 101 }, logSourceType: { URL_REQUEST: 1 } },
      events: [
        { ...event, type: 101, phase: 1, params: { url: 'https://example.test/a' } },
        { time: '1', type: 100, phase: 0, source: null },
        { ...event, type: 100, phase: 2, params: { net_error: -105 } },
      ] };
    expect(parseLog(raw).result.urlRequests[0]).toMatchObject({ outcome: { state: 'unknown' }, timeline: {} });
    expect(parseLog(raw).result.connectionFailures).toEqual([]);
  });

  it('sanitizes JSON syntax exceptions and malformed HAR input', () => {
    expect(() => parseNetlogJson('{"SECRET":broken}')).toThrow(FileQualityError);
    expect(() => parseHarInput('SECRET not json')).toThrow(FileQualityError);
    let failure: unknown;
    try { parseNetlogJson('{"SECRET":broken}'); }
    catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(FileQualityError);
    expect(JSON.stringify(failure)).not.toContain('SECRET');
    expect(String(failure)).not.toContain('SECRET');
  });
});
