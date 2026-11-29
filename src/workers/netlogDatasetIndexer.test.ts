import { TextDecoder, TextEncoder } from 'util';
import { wp09Fixtures } from '../testFixtures/wp09Fixtures';
import { ReadableStream as NodeReadableStream } from 'stream/web';
import { buildNetlogCompactEventIndex, readNetlogEventDetail, readNetlogTopLevelValue, type NetlogIndexableFile } from './netlogDatasetIndexer';
import { ChunkedNumericColumn, numericColumnAt, numericColumnValues } from './chunkedNumericColumn';
import { parseLog } from '../parsers/netlog/parser';
import { createNetlogStreamingAnalyzer } from '../parsers/netlog/streamingAnalyzer';
import { queryNetlogEvents } from './netlogDatasetQuery';
import { buildNetlogSourceChainView } from './netlogSourceChainView';
import {
  buildNetlogParitySignature,
  compareNetlogParitySignatures,
} from '../parsers/netlog/parityComparator';

Object.assign(global, { TextDecoder });

class ChunkedTextFile implements NetlogIndexableFile {
  private readonly bytes: Uint8Array;
  name = 'chunked-netlog.json';
  size: number;

  constructor(text: string, private readonly chunkSizes: number[]) {
    this.bytes = new TextEncoder().encode(text);
    this.size = this.bytes.length;
  }

  stream(): ReadableStream<Uint8Array> {
    const bytes = this.bytes;
    const chunkSizes = this.chunkSizes;
    let offset = 0;
    let chunkIndex = 0;
    const StreamCtor = NodeReadableStream as unknown as typeof ReadableStream;
    return new StreamCtor({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        const size = chunkSizes[chunkIndex] || 8;
        chunkIndex += 1;
        const next = bytes.slice(offset, Math.min(bytes.length, offset + size));
        offset += next.length;
        controller.enqueue(next);
      },
    }) as unknown as ReadableStream<Uint8Array>;
  }

  slice(start?: number, end?: number): Blob {
    const bytes = this.bytes.slice(start, end);
    return {
      text: async () => new TextDecoder().decode(bytes),
    } as Blob;
  }
}

describe('netlogDatasetIndexer', () => {
  it('passes capture OS metadata to the single-scan analyzer across chunks', async () => {
    const file = new ChunkedTextFile(JSON.stringify({ clientInfo: { os_type: 'Windows NT: 10.0' },
      constants: {}, events: [] }), [1, 2, 3, 4]);
    const analyzer = createNetlogStreamingAnalyzer();
    await buildNetlogCompactEventIndex(file, {
      onTopLevelField: (key, value) => analyzer.applyMetadata({ [key]: value }),
      onEvent: (event, trace) => analyzer.accept(event, trace.eventId, trace.eventRoot),
    });
    expect(analyzer.finish().result.capturedOS).toBe('windows');
  });

  it('budget accounts WP09 allocated column capacity and exact posting buffers before allocation', async () => {
    const text = wp09Fixtures['normal.json'];
    const allocations: number[] = [];
    const { index } = await buildNetlogCompactEventIndex(new ChunkedTextFile(text, [4096]), {
      beforeAllocate: bytes => allocations.push(bytes),
    });
    const columns = [index.time, index.typeId, index.sourceTypeId, index.sourceId,
      index.phase, index.flags, index.byteStart, index.byteEnd];
    const columnBytes = columns.reduce((bytes, column) => {
      if (!(column instanceof ChunkedNumericColumn)) throw new Error('Expected production chunk columns');
      return bytes + column.getChunks().reduce((n, chunk) => n + chunk.byteLength, 0);
    }, 0);
    const postings = [index.typePostings?.keys, index.typePostings?.starts, index.typePostings?.items,
      index.errorEventIds, index.sourceAdjacency?.keys, index.sourceAdjacency?.starts, index.sourceAdjacency?.items];
    expect(columnBytes).toBe(38 * 65536);
    expect(columnBytes + postings.reduce((n, buffer) => n + (buffer?.byteLength ?? 0), 0)).toBe(2490404);
    expect(allocations.slice(0, 8).reduce((n, bytes) => n + bytes, 0)).toBe(columnBytes);
    const denied = new ChunkedTextFile(text, [4096]);
    await expect(buildNetlogCompactEventIndex(denied, {
      beforeAllocate: () => { throw new Error('resource-stop: index budget'); },
    })).rejects.toThrow('resource-stop');
    await expect(readNetlogEventDetail(new ChunkedTextFile(text, [4096]), index, 1)).resolves.toMatchObject({
      source: { id: 7 },
    });
  });
  it('retains quarantined raw bytes across multibyte chunks without feeding reducers or fake source zero', async () => {
    const valid = { time: '10', type: 1, source: { id: 10, type: 20 }, phase: 0, params: { note: '中文前缀' } };
    const bad = { ...valid, time: '12junk', params: { note: '坏事件中文', net_error: -105 } };
    const file = new ChunkedTextFile(JSON.stringify({ constants: { logSourceType: { URL_REQUEST: 20 } },
      events: [valid, bad, { ...valid, time: '20' }] }), [1, 2, 3, 4, 1]);
    const output = await buildNetlogCompactEventIndex(file);
    expect(output.index.count).toBe(3);
    expect(output.index.qualityReport?.assessment).toMatchObject({ availability: 'partial',
      facts: { reliableRecords: 2, quarantinedRecords: 1, originalRecords: { state: 'exact', value: 3 } } });
    expect(numericColumnAt(output.index.flags, 1)).toBe(2);
    await expect(readNetlogEventDetail(file, output.index, 1)).resolves.toEqual(bad);
    const rows = queryNetlogEvents(output.index, { analysisId: 'quarantine' }).rows;
    expect(rows.map(row => row.eventId)).toEqual([0, 1, 2]);
    expect(rows[1]).toMatchObject({ quarantined: true, hasError: false, typeName: '未知（隔离事件）' });
    expect(Number.isNaN(rows[1].time)).toBe(true);
    expect(Number.isNaN(rows[1].sourceId)).toBe(true);
    expect(queryNetlogEvents(output.index, { analysisId: 'quarantine', errorOnly: true }).total).toBe(0);
    expect(output.timelineState.selection).toMatchObject({ eventCount: 2, errorCount: 0, sourceCount: 1 });
    expect(output.dataLoaded.topEventTypes.reduce((sum, item) => sum + item.count, 0)).toBe(2);
    expect(output.dnsState.evidenceGaps.join(' ')).toContain('隔离');
    expect(buildNetlogSourceChainView(output.index).roots).toEqual([10]);
  });
  it.each([0, 1, 2, undefined])('preserves phase %s across ordinary, lightweight and socket early paths', async phase => {
    const raw = {
      constants: {
        logEventTypes: { SOCKET_BYTES_RECEIVED: 1, UDP_CONNECT: 2 },
        logSourceType: { SOCKET: 20, UDP_SOCKET: 21 },
      },
      events: [
        { time: '10', type: 1, source: { id: 10, type: 20 }, ...(phase === undefined ? {} : { phase }), params: { byte_count: 10, note: '中文跨块' } },
        { time: '20', type: 2, source: { id: 11, type: 21 }, ...(phase === undefined ? {} : { phase }), params: { address: '203.0.113.20:443' } },
      ],
    };
    const file = new ChunkedTextFile(JSON.stringify(raw), [1, 2, 3]);
    const fast = await buildNetlogCompactEventIndex(file);
    const ordinary = await buildNetlogCompactEventIndex(file, { onEvent: () => {} });
    expect(fast.parseSkipStats.lightweightParseSkippedEvents).toBe(1);
    expect(fast.parseSkipStats.socketParseSkippedEvents).toBe(1);
    expect(ordinary.parseSkipStats.lightweightParseSkippedEvents).toBe(0);
    expect(ordinary.parseSkipStats.socketParseSkippedEvents).toBe(0);
    expect(Array.from(numericColumnValues(fast.index.phase))).toEqual([phase ?? 0, phase ?? 0]);
    expect(Array.from(numericColumnValues(ordinary.index.phase))).toEqual([phase ?? 0, phase ?? 0]);
    for (let eventId = 0; eventId < 2; eventId += 1) {
      expect(numericColumnAt(fast.index.byteStart, eventId)).toBe(numericColumnAt(ordinary.index.byteStart, eventId));
      expect(numericColumnAt(fast.index.byteEnd, eventId)).toBe(numericColumnAt(ordinary.index.byteEnd, eventId));
      await expect(readNetlogEventDetail(file, fast.index, eventId)).resolves.toEqual(raw.events[eventId]);
    }
  });

  it('成功扫描后释放输入 stream reader', async () => {
    const bytes = new TextEncoder().encode('{"events":[]}');
    const StreamCtor = NodeReadableStream as unknown as typeof ReadableStream;
    const stream = new StreamCtor({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const file: NetlogIndexableFile = {
      size: bytes.length,
      stream: () => stream,
      slice: (start, end) => new Blob([bytes.slice(start, end)]),
    };

    await buildNetlogCompactEventIndex(file);

    expect(stream.locked).toBe(false);
  });

  it('扫描异常时取消并释放输入 stream reader', async () => {
    const bytes = new TextEncoder().encode('invalid');
    const cancel = jest.fn();
    const StreamCtor = NodeReadableStream as unknown as typeof ReadableStream;
    const stream = new StreamCtor({
      start(controller) {
        controller.enqueue(bytes);
      },
      cancel,
    });
    const file: NetlogIndexableFile = {
      size: bytes.length,
      stream: () => stream,
      slice: (start, end) => new Blob([bytes.slice(start, end)]),
    };

    await expect(buildNetlogCompactEventIndex(file)).rejects.toThrow(
      'NetLog JSON 格式异常',
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it('为 events 建立真实 byteStart/byteEnd，并支持按 eventId 读取 detail', async () => {
    const text = '{"constants":{"logEventTypes":{"URL_REQUEST":1,"SOCKET_CONNECT":2},"logSourceType":{"URL_REQUEST":20,"SOCKET":21},"timeTickOffset":1741095022562},"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":1,"params":{"url":"https://a.example"}},{"time":"2","type":2,"source":{"id":11,"type":21},"phase":2,"params":{"net_error":-105}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11, 13]);

    const { index, endpointEvidence, dataLoaded } = await buildNetlogCompactEventIndex(file);

    expect(index.count).toBe(2);
    expect(Array.from(numericColumnValues(index.typeId))).toEqual([1, 2]);
    expect(Array.from(numericColumnValues(index.sourceId))).toEqual([10, 11]);
    expect(Array.from(numericColumnValues(index.sourceTypeId))).toEqual([20, 21]);
    expect(index.eventTypeNames).toEqual({ 1: 'URL_REQUEST', 2: 'SOCKET_CONNECT' });
    expect(index.sourceTypeNames).toEqual({ 20: 'URL_REQUEST', 21: 'SOCKET' });
    expect(index.timeTickOffset).toBe(1741095022562);
    expect(Array.from(numericColumnValues(index.phase))).toEqual([1, 2]);
    expect(Array.from(numericColumnValues(index.flags))).toEqual([0, 1]);
    expect(index.sourceUrls).toEqual({ 10: 'https://a.example' });
    expect(index.sourceHosts).toEqual({ 10: 'a.example' });
    expect(index.sourceErrorCodes).toEqual({ 11: -105 });
    expect(index.sourceFirstEventId).toEqual({ 10: 0, 11: 1 });
    expect(index.sourceLastEventId).toEqual({ 10: 0, 11: 1 });
    expect(Array.from(index.typePostings!.items)).toEqual([0, 1]);
    expect(Array.from(index.typePostings!.keys)).toEqual([1, 2]);
    expect(Array.from(index.typePostings!.starts)).toEqual([0, 1, 2]);
    expect(Array.from(index.errorEventIds!)).toEqual([1]);
    expect(index.topLevelValueRanges?.constants).toEqual(expect.objectContaining({
      byteStart: expect.any(Number),
      byteEnd: expect.any(Number),
    }));
    expect(endpointEvidence.guidance[0]).toContain('Dataset Endpoint Evidence');
    expect(dataLoaded).toEqual(expect.objectContaining({
      fileName: 'chunked-netlog.json',
      eventCount: 2,
      hasConstants: true,
      hasClientInfo: false,
      hasNetLogInfo: false,
      eventTypeCount: 2,
      sourceTypeCount: 2,
    }));
    expect(dataLoaded.evidenceGaps).toEqual(expect.arrayContaining([
      '未发现 clientInfo，浏览器客户端版本和平台信息可能缺失。',
      '未发现 netLogInfo，NetLog 采集元信息可能缺失。',
    ]));
    expect(dataLoaded.topEventTypes).toEqual(expect.arrayContaining([
      { name: 'URL_REQUEST', count: 1 },
      { name: 'SOCKET_CONNECT', count: 1 },
    ]));
    await expect(readNetlogEventDetail(file, index, 0)).resolves.toEqual({
      time: '1',
      type: 1,
      source: { id: 10, type: 20 },
      phase: 1,
      params: { url: 'https://a.example' },
    });
    await expect(readNetlogTopLevelValue(file, index, 'constants')).resolves.toEqual({
      logEventTypes: { URL_REQUEST: 1, SOCKET_CONNECT: 2 },
      logSourceType: { URL_REQUEST: 20, SOCKET: 21 },
      timeTickOffset: 1741095022562,
    });
    await expect(readNetlogEventDetail(file, index, 1)).resolves.toEqual({
      time: '2',
      type: 2,
      source: { id: 11, type: 21 },
      phase: 2,
      params: { net_error: -105 },
    });
  });

  it('byte offset 基于原始字节，支持多字节字符和跨 chunk 事件', async () => {
    const text = '{"logEvents":[{"time":"1","type":7,"source":{"id":1,"type":2},"params":{"url":"https://例子.example/路径","note":"中文内容"}}]}';
    const file = new ChunkedTextFile(text, [1, 2, 3, 4, 5]);

    const { index } = await buildNetlogCompactEventIndex(file);
    const detail = await readNetlogEventDetail(file, index, 0);

    expect(index.count).toBe(1);
    expect(detail).toEqual({
      time: '1',
      type: 7,
      source: { id: 1, type: 2 },
      params: { url: 'https://例子.example/路径', note: '中文内容' },
    });
  });

  it('从顶层 polledData 提取 DNS server 与 DoH candidate 到 DNS State', async () => {
    const text = '{"polledData":{"hostResolverInfo":{"dnsConfig":{"nameServers":["223.5.5.5:53"],"dohServers":["https://dns.example/dns-query","1.1.1.1"]}}},"events":[{"time":"1","type":7,"source":{"id":1,"type":2},"params":{}}]}';
    const file = new ChunkedTextFile(text, [4, 6, 8, 10]);

    const { dnsState, dataLoaded } = await buildNetlogCompactEventIndex(file);

    expect(dataLoaded.hasPolledData).toBe(true);
    expect(dnsState.configServers).toEqual([
      expect.objectContaining({ ip: '223.5.5.5', source: 'polledData' }),
    ]);
    expect(dnsState.dohCandidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 'https://dns.example/dns-query', source: 'polledData' }),
      expect.objectContaining({ value: '1.1.1.1', source: 'polledData' }),
    ]));
  });

  it('Data Loaded 标记 clientInfo 和 netLogInfo 顶层字段', async () => {
    const text = '{"clientInfo":{"name":"Chrome"},"netLogInfo":{"captureMode":"Default"},"constants":{"logEventTypes":{"URL_REQUEST":1},"logSourceType":{"URL_REQUEST":20}},"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":0,"params":{"url":"https://client.example"}}]}';
    const file = new ChunkedTextFile(text, [5, 7, 9, 11]);

    const { dataLoaded } = await buildNetlogCompactEventIndex(file);

    expect(dataLoaded.hasClientInfo).toBe(true);
    expect(dataLoaded.hasNetLogInfo).toBe(true);
    expect(dataLoaded.evidenceGaps).not.toContain('未发现 clientInfo，浏览器客户端版本和平台信息可能缺失。');
    expect(dataLoaded.evidenceGaps).not.toContain('未发现 netLogInfo，NetLog 采集元信息可能缺失。');
  });

  it('从事件 params 提取 source dependency 边到 compact index', async () => {
    const text = '{"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":0,"params":{"url":"https://chain.example"}},{"time":"2","type":2,"source":{"id":30,"type":40},"phase":2,"params":{"source_dependencies":[{"id":10},{"dependency":{"sourceId":50}}]}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);

    const { index } = await buildNetlogCompactEventIndex(file);

    expect(Array.from(numericColumnValues(index.sourceDependencyFrom!))).toEqual([30, 30]);
    expect(Array.from(numericColumnValues(index.sourceDependencyTo!))).toEqual([10, 50]);
    expect(Array.from(numericColumnValues(index.sourceDependencyEventId!))).toEqual([1, 1]);
    const adjacency = index.sourceAdjacency!;
    const source30Index = Array.from(adjacency.keys).indexOf(30);
    const source10Index = Array.from(adjacency.keys).indexOf(10);
    expect(Array.from(adjacency.items.subarray(
      adjacency.starts[source30Index],
      adjacency.starts[source30Index + 1],
    ))).toEqual([10, 50]);
    expect(Array.from(adjacency.items.subarray(
      adjacency.starts[source10Index],
      adjacency.starts[source10Index + 1],
    ))).toEqual([30]);
    expect(index.sourceUrls).toEqual({ 10: 'https://chain.example' });
    expect(index.sourceHosts).toEqual({ 10: 'chain.example' });
  });

  it('构建 Dataset 时生成 Cache State', async () => {
    const text = '{"constants":{"logEventTypes":{"HTTP_CACHE_OPEN_ENTRY":1,"HTTP_CACHE_READ_DATA":2},"logSourceType":{"URL_REQUEST":20}},"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":0,"params":{"url":"https://cache.example/app.css"}},{"time":"2","type":2,"source":{"id":10,"type":20},"phase":2,"params":{"url":"https://cache.example/app.css","net_error":-2}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);

    const { cacheState } = await buildNetlogCompactEventIndex(file);

    expect(cacheState.eventCount).toBe(2);
    expect(cacheState.openCount).toBe(1);
    expect(cacheState.readCount).toBe(1);
    expect(cacheState.errorCount).toBe(1);
    expect(cacheState.entries).toEqual([
      expect.objectContaining({
        sourceId: 10,
        urls: ['https://cache.example/app.css'],
        operationKinds: expect.arrayContaining(['open', 'read']),
      }),
    ]);
    expect(cacheState.impactSummaries).toEqual([
      expect.objectContaining({
        kind: 'error',
        requestScoped: true,
        error: -2,
      }),
    ]);
  });

  it('纯 Dataset 扫描仍允许无 dependency socket 使用 early reducer', async () => {
    const text = '{"constants":{"logEventTypes":{"UDP_CONNECT":1},"logSourceType":{"UDP_SOCKET":20}},"events":[{"time":"1","type":1,"source":{"id":300,"type":20},"phase":0,"params":{"address":"203.0.113.201:443"}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);

    const { index, parseSkipStats, socketsState } = await buildNetlogCompactEventIndex(file);

    expect(index.count).toBe(1);
    expect(parseSkipStats.socketParseSkippedEvents).toBe(1);
    expect(parseSkipStats.socketParseSkippedBytes).toBeGreaterThan(0);
    expect(socketsState.lazyParamsStats.earlyReducerEvents).toBe(1);
  });

  it('诊断 onEvent 路径对每个事件正文只执行一次完整 JSON.parse', async () => {
    const text = '{"constants":{"logEventTypes":{"SOCKET_BYTES_RECEIVED":1,"UDP_CONNECT":2,"URL_REQUEST":3},"logSourceType":{"SOCKET":20,"UDP_SOCKET":21,"URL_REQUEST":22}},"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":0,"params":{"byte_count":1024}},{"time":"2","type":2,"source":{"id":11,"type":21},"phase":0,"params":{"address":"203.0.113.201:443"}},{"time":"3","type":3,"source":{"id":12,"type":22},"phase":0,"params":{"url":"https://once.example"}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);
    const originalParse = JSON.parse;
    const parsedEventTexts: string[] = [];
    const parseSpy = jest.spyOn(JSON, 'parse').mockImplementation((value: string) => {
      if (typeof value === 'string' && value.includes('"source":')) {
        parsedEventTexts.push(value);
      }
      return originalParse(value);
    });
    const onEvent = jest.fn();

    try {
      const { index, parseSkipStats } = await buildNetlogCompactEventIndex(file, {
        onEvent,
      });

      expect(index.count).toBe(3);
      expect(onEvent).toHaveBeenCalledTimes(3);
      expect(parsedEventTexts).toHaveLength(3);
      expect(new Set(parsedEventTexts).size).toBe(3);
      expect(parseSkipStats.lightweightParseSkippedEvents).toBe(0);
      expect(parseSkipStats.socketParseSkippedEvents).toBe(0);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('single-scan Dataset 与完整 parser 保持诊断等价和真实 byte range', async () => {
    const raw = {
      constants: {
        logEventTypes: {
          HTTP2_SESSION_UPDATE_RECV_WINDOW: 1,
          URL_REQUEST_START_JOB: 2,
          UDP_CONNECT: 3,
          REQUEST_ALIVE: 4,
        },
        logSourceType: {
          HTTP2_SESSION: 20,
          URL_REQUEST: 21,
          UDP_SOCKET: 22,
        },
      },
      events: [
        { time: '1', type: 1, source: { id: 30, type: 20 }, phase: 0, params: {} },
        { time: '2', type: 2, source: { id: 10, type: 21 }, phase: 1, params: { url: 'https://single-scan.example.invalid', method: 'GET' } },
        { time: '3', type: 3, source: { id: 20, type: 22 }, phase: 0, params: { address: '203.0.113.10:443', source_dependency: { id: 10 } } },
        { time: '4', type: 4, source: { id: 10, type: 21 }, phase: 2, params: {} },
      ],
    };
    const text = JSON.stringify(raw);
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);
    const analyzer = createNetlogStreamingAnalyzer();

    const { index } = await buildNetlogCompactEventIndex(file, {
      onTopLevelField: (key, value) => analyzer.applyMetadata({ [key]: value }),
      onEvent: value => analyzer.accept(value),
    });
    const candidate = analyzer.finish();
    const full = parseLog(raw);
    const difference = compareNetlogParitySignatures(
      buildNetlogParitySignature(full, { allowPreviewDifferences: true }),
      buildNetlogParitySignature({
        result: candidate.result,
        events: candidate.eventsPreview,
      }, { allowPreviewDifferences: true }),
    );
    const detail = await readNetlogEventDetail(file, index, 2);

    expect(difference).toBeNull();
    expect(index.count).toBe(raw.events.length);
    expect(numericColumnAt(index.byteStart, 2)).toBeLessThan(
      numericColumnAt(index.byteEnd, 2)!,
    );
    expect(detail).toEqual(raw.events[2]);
  });

  it('构建 Dataset 时生成 Alt-Svc 和 StreamPool State', async () => {
    const text = '{"constants":{"logEventTypes":{"HTTP_STREAM_JOB_CONTROLLER_ALT_SVC_FOUND":1,"HTTP_STREAM_JOB_WAITING_FOR_TRANSPORT_POOL":2,"SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP":3},"logSourceType":{"HTTP_STREAM_JOB_CONTROLLER":20,"HTTP_STREAM_JOB":21,"SOCKET_POOL":22}},"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":0,"params":{"host":"alt.example","protocol":"h3","alternative_service":"alt.example:443"}},{"time":"2","type":2,"source":{"id":11,"type":21},"phase":0,"params":{"url":"https://alt.example/api","source_dependency":{"id":10}}},{"time":"3","type":3,"source":{"id":11,"type":22},"phase":0,"params":{"group_name":"ssl/alt.example:443","net_error":-7}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);

    const { altSvcState, streamPoolState } = await buildNetlogCompactEventIndex(file);

    expect(altSvcState.eventCount).toBe(1);
    expect(altSvcState.foundCount).toBe(1);
    expect(altSvcState.alternatives).toEqual([
      expect.objectContaining({ host: 'alt.example', protocol: 'h3' }),
    ]);
    expect(streamPoolState.eventCount).toBe(2);
    expect(streamPoolState.waitCount).toBe(1);
    expect(streamPoolState.stalledCount).toBe(1);
    expect(streamPoolState.errorCount).toBe(1);
    expect(streamPoolState.sourceLinks).toEqual([
      expect.objectContaining({ fromSourceId: 11, toSourceId: 10 }),
    ]);
  });

  it('构建 Dataset 时生成 Reporting/NEL State', async () => {
    const text = '{"constants":{"logEventTypes":{"REPORTING_HEADER_PARSED":1,"NETWORK_ERROR_LOGGING_REPORT_QUEUED":2,"REPORTING_UPLOAD_FAILED":3},"logSourceType":{"URL_REQUEST":20,"REPORTING":21}},"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":0,"params":{"origin":"https://app.example","group":"default","endpoint_url":"https://reports.example/nel"}},{"time":"2","type":2,"source":{"id":11,"type":20},"phase":0,"params":{"origin":"https://app.example","url":"https://app.example/api","report_type":"network-error"}},{"time":"3","type":3,"source":{"id":12,"type":21},"phase":0,"params":{"origin":"https://app.example","endpoint_url":"https://reports.example/nel","net_error":-105}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);

    const { reportingState } = await buildNetlogCompactEventIndex(file);

    expect(reportingState.eventCount).toBe(3);
    expect(reportingState.endpointCount).toBe(2);
    expect(reportingState.queuedCount).toBe(1);
    expect(reportingState.failureCount).toBe(1);
    expect(reportingState.impactSummaries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'endpoint-config', requestScoped: true }),
      expect.objectContaining({ kind: 'queued', requestScoped: true }),
      expect.objectContaining({ kind: 'upload-failure', error: -105 }),
    ]));
  });

  it('存在诊断 onEvent 消费者时轻量事件也走完整解析', async () => {
    const text = '{"constants":{"logEventTypes":{"SOCKET_BYTES_RECEIVED":1,"URL_REQUEST":2},"logSourceType":{"SOCKET":20,"URL_REQUEST":21}},"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":0,"params":{"byte_count":1024}},{"time":"2","type":2,"source":{"id":11,"type":21},"phase":0,"params":{"url":"https://keep.example"}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);
    const onEvent = jest.fn();
    const onLightweightEvent = jest.fn();

    const { index, socketsState } = await buildNetlogCompactEventIndex(file, { onEvent, onLightweightEvent });

    expect(index.count).toBe(2);
    expect(Array.from(numericColumnValues(index.typeId))).toEqual([1, 2]);
    expect(index.byteStart).toHaveLength(2);
    expect(onLightweightEvent).not.toHaveBeenCalled();
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent.mock.calls.map(call => call[0])).toEqual([
      expect.objectContaining({ type: 1 }),
      expect.objectContaining({ type: 2 }),
    ]);
    expect(socketsState.eventCount).toBe(1);
  });

  it('无错误轻量事件命中 probe gate 时不执行完整 JSON.parse', async () => {
    const text = '{"constants":{"logEventTypes":{"SOCKET_BYTES_RECEIVED":1,"URL_REQUEST":2},"logSourceType":{"SOCKET":20,"URL_REQUEST":21}},"events":[{"time":"123.5","type":1,"source":{"id":10,"type":20},"phase":0,"params":{"byte_count":1024}},{"time":"2","type":2,"source":{"id":11,"type":21},"phase":0,"params":{"url":"https://keep.example"}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);
    const originalParse = JSON.parse;
    const parseSpy = jest.spyOn(JSON, 'parse').mockImplementation((value: string) => {
      if (typeof value === 'string' && value.includes('"byte_count":1024')) {
        throw new Error('lightweight event should not be fully parsed');
      }
      return originalParse(value);
    });
    const onLightweightEvent = jest.fn();

    try {
      const { index, parseSkipStats } = await buildNetlogCompactEventIndex(file, { onLightweightEvent });

      expect(index.count).toBe(2);
      expect(numericColumnAt(index.time, 0)).toBe(123.5);
      expect(numericColumnAt(index.sourceId, 0)).toBe(10);
      expect(numericColumnAt(index.sourceTypeId, 0)).toBe(20);
      expect(onLightweightEvent).toHaveBeenCalledWith(1, 20, expect.objectContaining({
        eventId: 0,
        typeName: 'SOCKET_BYTES_RECEIVED',
      }));
      expect(parseSkipStats.lightweightParseSkippedEvents).toBe(1);
      expect(parseSkipStats.lightweightParseSkippedBytes).toBeGreaterThan(0);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('带错误或 source dependency 的轻量事件不跳过 heavy reducer 路径', async () => {
    const text = '{"constants":{"logEventTypes":{"SOCKET_BYTES_RECEIVED":1},"logSourceType":{"SOCKET":20}},"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":0,"params":{"net_error":-7}},{"time":"2","type":1,"source":{"id":11,"type":20},"phase":0,"params":{"source_dependency":{"id":99},"byte_count":2048}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);
    const onEvent = jest.fn();
    const onLightweightEvent = jest.fn();

    const { index, parseSkipStats, socketsState } = await buildNetlogCompactEventIndex(file, { onEvent, onLightweightEvent });

    expect(index.count).toBe(2);
    expect(parseSkipStats.lightweightParseSkippedEvents).toBe(0);
    expect(parseSkipStats.lightweightParseSkippedBytes).toBe(0);
    expect(parseSkipStats.socketParseSkippedEvents).toBe(0);
    expect(parseSkipStats.socketParseSkippedBytes).toBe(0);
    expect(onLightweightEvent).not.toHaveBeenCalled();
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(socketsState.eventCount).toBe(2);
    expect(socketsState.errors).toEqual([
      expect.objectContaining({ eventId: 0, error: -7 }),
    ]);
    expect(Array.from(numericColumnValues(index.sourceDependencyFrom!))).toEqual([11]);
    expect(Array.from(numericColumnValues(index.sourceDependencyTo!))).toEqual([99]);
  });

  it('带 dependency 的 socket 事件保留完整 parse 路径和 Endpoint Evidence socket peer', async () => {
    const text = '{"constants":{"logEventTypes":{"URL_REQUEST_START_JOB":1,"SOCKET_CONNECT":2},"logSourceType":{"URL_REQUEST":20,"SOCKET":21}},"events":[{"time":"1","type":1,"source":{"id":100,"type":20},"phase":1,"params":{"url":"https://socket.example/api"}},{"time":"2","type":2,"source":{"id":200,"type":21},"phase":1,"params":{"address":"203.0.113.200:443","source_dependency":{"id":100}}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);
    const onEvent = jest.fn();

    const { index, endpointEvidence, socketsState } = await buildNetlogCompactEventIndex(file, { onEvent });

    expect(index.count).toBe(2);
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(socketsState.eventCount).toBe(1);
    expect(socketsState.lazyParamsStats).toEqual({
      probeAttemptedEvents: 1,
      probeSatisfiedEvents: 1,
      fallbackParamEvents: 0,
      earlyReducerEvents: 0,
    });
    expect(socketsState.sockets).toEqual([
      expect.objectContaining({
        sourceId: 200,
        peerAddresses: ['203.0.113.200:443'],
        sourceDependencyIds: [100],
      }),
    ]);
    expect(endpointEvidence.failedOrSlowIps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: 'socket-peer',
        ip: '203.0.113.200',
        sourceId: 200,
        eventId: 1,
      }),
    ]));
  });

  it('存在诊断 onEvent 消费者时无 dependency socket 也走完整解析', async () => {
    const text = '{"constants":{"logEventTypes":{"UDP_CONNECT":1},"logSourceType":{"UDP_SOCKET":20}},"events":[{"time":"1","type":1,"source":{"id":300,"type":20},"phase":0,"params":{"address":"203.0.113.201:443"}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);
    const onEvent = jest.fn();

    const { index, parseSkipStats, endpointEvidence, socketsState } = await buildNetlogCompactEventIndex(file, { onEvent });

    expect(index.count).toBe(1);
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(parseSkipStats.socketParseSkippedEvents).toBe(0);
    expect(parseSkipStats.socketParseSkippedBytes).toBe(0);
    expect(socketsState.lazyParamsStats.earlyReducerEvents).toBe(0);
    expect(endpointEvidence.failedOrSlowIps).toEqual([
      expect.objectContaining({
        role: 'socket-peer',
        association: 'global-candidate',
        ip: '203.0.113.201',
        sourceId: 300,
        eventId: 0,
      }),
    ]);
    expect(endpointEvidence.sourceGraphStats).toEqual(expect.objectContaining({
      socketPeerTotal: 1,
      socketPeerSourceGraphAssociated: 0,
      socketPeerGlobalCandidate: 1,
      globalCandidateParamKeys: { address: 1 },
    }));
  });

  it('构建 Dataset 时生成 Timeline、Modules 和 Prerender State', async () => {
    const text = '{"constants":{"logEventTypes":{"URL_REQUEST_START_JOB":1,"NETWORK_SERVICE_MODULE_INITIALIZED":2,"PREFETCH_REQUEST_FAILED":3},"logSourceType":{"URL_REQUEST":20,"NETWORK_SERVICE":21,"PREFETCH":22}},"events":[{"time":"1","type":1,"source":{"id":10,"type":20},"phase":1,"params":{"url":"https://app.example"}},{"time":"2","type":2,"source":{"id":11,"type":21},"phase":0,"params":{"module_name":"network-service"}},{"time":"3","type":3,"source":{"id":12,"type":22},"phase":0,"params":{"url":"https://app.example/prefetch","net_error":-105}}]}';
    const file = new ChunkedTextFile(text, [3, 5, 7, 11]);

    const { timelineState, modulesState, prerenderState } = await buildNetlogCompactEventIndex(file);

    expect(timelineState.timeRange).toEqual({ start: 1, end: 3, duration: 2, available: true });
    expect(timelineState.timeCoverage).toEqual({ timedEventCount: 3, untimedEventCount: 0 });
    expect(timelineState.notableEvents).toEqual([
      expect.objectContaining({ eventId: 2, typeName: 'PREFETCH_REQUEST_FAILED' }),
    ]);
    expect(modulesState.modules).toEqual([
      expect.objectContaining({ name: 'network-service' }),
    ]);
    expect(prerenderState.eventCount).toBe(1);
    expect(prerenderState.prefetchCount).toBe(1);
    expect(prerenderState.errorCount).toBe(1);
  });
});
