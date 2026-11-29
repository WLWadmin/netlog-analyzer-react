import { parseHarInput } from '../../utils/parseHarInput';
import { parseLog } from '../netlog/parser';
import { buildNetlogCompactEventIndex } from '../../workers/netlogDatasetIndexer';
import { queryNetlogEvents } from '../../workers/netlogDatasetQuery';
import { checkHarQuality } from '../../diagnosis/shared/fromHar';
import { checkNetlogQuality } from '../../diagnosis/shared/fromNetlog';
import { checkCombinedQuality } from '../../diagnosis/shared/fromCombined';
import { describeQualityCoverage } from './qualityCoverage';
import { TextEncoder, TextDecoder } from 'util';
import { ReadableStream as NodeReadableStream } from 'stream/web';

Object.assign(global, { TextDecoder, ReadableStream: NodeReadableStream });

it('transmits a partially recovered HAR unknown original denominator to diagnosis and joint consumers', () => {
  const entry = {
    startedDateTime: '2026-01-01T00:00:00Z', time: 10,
    request: { method: 'GET', url: 'https://example.test/', headers: [] },
    response: { status: 200, headers: [], content: { size: 0 } },
    timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 10, receive: 0 },
  };
  const { result } = parseHarInput({ log: { entries: [entry] } }, {
    repaired: true, recoveredEntries: 1, totalEntries: 1, droppedEntries: 0, recoveryRate: 100, reason: '', warnings: [],
  });
  const facts = result.qualityReport?.assessment?.facts;
  if (!facts) throw new Error('Parser facts missing');
  expect(checkHarQuality(result).coverage).toEqual(facts);
  expect(checkCombinedQuality(result, parseLog({ events: [] }).result).sourceCoverage?.har).toEqual(facts);
  expect(describeQualityCoverage(facts)).toMatch(/原始记录分母：未知.*覆盖有限/);
});

it('keeps scanned NetLog quarantine denominators even when a structured query has zero matches', async () => {
  const events = [
    { time: '1', type: 1, source: { id: 7, type: 1 }, phase: 0, params: {} },
    { time: 'invalid', type: 1, source: { id: 7, type: 1 }, phase: 0, params: {} },
  ];
  const parsed = parseLog({ events }).result;
  const facts = checkNetlogQuality(parsed).coverage;
  expect(facts).toMatchObject({ scanComplete: true, reliableRecords: 1, quarantinedRecords: 1,
    originalRecords: { state: 'exact', value: 2 } });
  const text = JSON.stringify({ events });
  const bytes = new TextEncoder().encode(text);
  const file = { name: 'same.json', size: bytes.length,
    stream: () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
    slice: (start?: number, end?: number) => Object.assign(new Blob(), { text: async () => new TextDecoder().decode(bytes.slice(start, end)) }),
  };
  const indexed = await buildNetlogCompactEventIndex(file);
  const query = queryNetlogEvents(indexed.index, { analysisId: 'A', sourceId: 999 });
  expect(query).toMatchObject({ state: 'complete', total: 0, coverage: facts });
  if (!query.coverage) throw new Error('Query coverage missing');
  expect(describeQualityCoverage(query.coverage)).toMatch(/分母：2 条.*隔离 1 条.*扫描完成.*覆盖有限/);
});
