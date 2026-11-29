import type { ParsedEvent } from './parser';
import { createRequestAccumulator } from './requestAccumulator';

function event(overrides: Partial<ParsedEvent>): ParsedEvent {
  return {
    time: 0,
    type: 0,
    typeName: 'UNKNOWN',
    source: { id: 0, type: 0, typeName: 'UNKNOWN_SRC' },
    phase: 1,
    phaseName: 'BEGIN',
    params: {},
    ...overrides,
  };
}

describe('createRequestAccumulator', () => {
  it('reconciles source dependencies and out-of-order lifecycle times', () => {
    const events = [
      event({
        time: 100,
        typeName: 'URL_REQUEST_START_JOB',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        params: { url: 'https://example.invalid/resource', method: 'GET' },
      }),
      event({
        time: 50,
        typeName: 'HOST_RESOLVER_IMPL_JOB',
        source: { id: 2, type: 2, typeName: 'HOST_RESOLVER_IMPL_JOB' },
        phase: 2,
        phaseName: 'END',
        params: { source_dependency: { id: 1 } },
      }),
      event({
        time: 90,
        typeName: 'HTTP2_SESSION_RECV_HEADERS',
        source: { id: 3, type: 3, typeName: 'HTTP2_SESSION' },
        phase: 0,
        phaseName: 'NONE',
        params: { source_dependency: { id: 2 }, stream_id: 7 },
      }),
      event({
        time: 10,
        typeName: 'HOST_RESOLVER_IMPL_JOB',
        source: { id: 2, type: 2, typeName: 'HOST_RESOLVER_IMPL_JOB' },
        params: {},
      }),
      event({
        time: 80,
        typeName: 'HTTP2_SESSION_SEND_HEADERS',
        source: { id: 3, type: 3, typeName: 'HTTP2_SESSION' },
        phase: 0,
        phaseName: 'NONE',
        params: { stream_id: 7 },
      }),
      event({
        time: 200,
        typeName: 'REQUEST_ALIVE',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        phase: 2,
        phaseName: 'END',
        params: {},
      }),
    ];
    const fullRequestEvents: ParsedEvent[] = [];
    const accumulator = createRequestAccumulator({
      requestEventPreviewLimit: 0,
      onRequestEvent: (_request, eventIndex) => {
        fullRequestEvents.push(events[eventIndex]);
      },
    });

    events.forEach(item => accumulator.accept(item));
    const output = accumulator.finish();

    expect(output.requests).toHaveLength(1);
    const request = output.requests[0];
    expect(request.eventCount).toBe(6);
    expect(request.relatedSourceIds).toEqual([1]);
    expect(request.relatedSourceTypeNames).toEqual(['URL_REQUEST']);
    expect(request.timeline.dns?.duration).toBe(40);
    expect(request.protocol).toBe('HTTP/2');
    expect(request.lifecycleStageDurations).toMatchObject({ dns: 40 });
    expect(request.lifecycleStageDurations).not.toHaveProperty('request');
    expect(fullRequestEvents).toEqual(events);
    expect(request.events).toEqual([]);
  });

  it('只按相同 source 和事件类型配对内部操作，且只用 REQUEST_ALIVE 结束总生命周期', () => {
    const events = [
      event({
        time: 10,
        type: 1,
        typeName: 'URL_REQUEST_START_JOB',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        params: { url: 'https://example.invalid/resource' },
      }),
      event({
        time: 20,
        type: 2,
        typeName: 'HOST_RESOLVER_IMPL_JOB',
        source: { id: 2, type: 2, typeName: 'HOST_RESOLVER_IMPL_JOB' },
        phase: 1,
        phaseName: 'BEGIN',
        params: { source_dependency: { id: 1 } },
      }),
      event({
        time: 40,
        type: 3,
        typeName: 'HOST_RESOLVER_DNS_TASK',
        source: { id: 2, type: 2, typeName: 'HOST_RESOLVER_IMPL_JOB' },
        phase: 2,
        phaseName: 'END',
        params: {},
      }),
      event({
        time: 60,
        type: 2,
        typeName: 'HOST_RESOLVER_IMPL_JOB',
        source: { id: 3, type: 2, typeName: 'HOST_RESOLVER_IMPL_JOB' },
        phase: 2,
        phaseName: 'END',
        params: { source_dependency: { id: 1 } },
      }),
      event({
        time: 80,
        type: 4,
        typeName: 'HTTP_TRANSACTION_READ_RESPONSE_HEADERS',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        phase: 2,
        phaseName: 'END',
        params: { status_code: 200 },
      }),
    ];
    const accumulator = createRequestAccumulator();
    events.forEach(item => accumulator.accept(item));

    const request = accumulator.finish().requests[0];

    expect(request.timeline.dns).toBeUndefined();
    expect(request.lifecycleStageDurations).not.toHaveProperty('dns');
    expect(request.endTime).toBeUndefined();
    expect(request.duration).toBeUndefined();
    expect(request.outcome?.state).toBe('incomplete');
  });

  it('多次同类操作保留最长的严格配对窗口，不把间隔计入 dt', () => {
    const events = [
      event({
        time: 0,
        type: 1,
        typeName: 'URL_REQUEST_START_JOB',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        params: { url: 'https://example.invalid/resource' },
      }),
      event({
        time: 10,
        type: 2,
        typeName: 'SOCKET_CONNECT',
        source: { id: 2, type: 2, typeName: 'SOCKET' },
        phase: 1,
        phaseName: 'BEGIN',
        params: { source_dependency: { id: 1 } },
      }),
      event({
        time: 20,
        type: 2,
        typeName: 'SOCKET_CONNECT',
        source: { id: 2, type: 2, typeName: 'SOCKET' },
        phase: 2,
        phaseName: 'END',
        params: {},
      }),
      event({
        time: 100,
        type: 2,
        typeName: 'SOCKET_CONNECT',
        source: { id: 2, type: 2, typeName: 'SOCKET' },
        phase: 1,
        phaseName: 'BEGIN',
        params: {},
      }),
      event({
        time: 130,
        type: 2,
        typeName: 'SOCKET_CONNECT',
        source: { id: 2, type: 2, typeName: 'SOCKET' },
        phase: 2,
        phaseName: 'END',
        params: {},
      }),
      event({
        time: 150,
        type: 3,
        typeName: 'REQUEST_ALIVE',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        phase: 2,
        phaseName: 'END',
        params: { net_error: 0 },
      }),
    ];
    const accumulator = createRequestAccumulator();
    events.forEach(item => accumulator.accept(item));

    const request = accumulator.finish().requests[0];

    expect(request.duration).toBe(150);
    expect(request.timeline.connect).toEqual({ start: 100, end: 130, duration: 30 });
    expect(request.lifecycleStageDurations).toMatchObject({ tcp: 30 });
  });

  it('乱序边界按事件时间稳定配对，不由输入顺序制造跨操作时长', () => {
    const events = [
      event({
        time: 0,
        type: 1,
        typeName: 'URL_REQUEST_START_JOB',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        params: { url: 'https://example.invalid/resource' },
      }),
      event({
        time: 40,
        type: 2,
        typeName: 'SOCKET_CONNECT',
        source: { id: 2, type: 2, typeName: 'SOCKET' },
        phase: 2,
        phaseName: 'END',
        params: { source_dependency: { id: 1 } },
      }),
      event({
        time: 10,
        type: 2,
        typeName: 'SOCKET_CONNECT',
        source: { id: 2, type: 2, typeName: 'SOCKET' },
        phase: 1,
        phaseName: 'BEGIN',
        params: {},
      }),
      event({
        time: 20,
        type: 2,
        typeName: 'SOCKET_CONNECT',
        source: { id: 2, type: 2, typeName: 'SOCKET' },
        phase: 2,
        phaseName: 'END',
        params: {},
      }),
      event({
        time: 30,
        type: 2,
        typeName: 'SOCKET_CONNECT',
        source: { id: 2, type: 2, typeName: 'SOCKET' },
        phase: 1,
        phaseName: 'BEGIN',
        params: {},
      }),
    ];
    const accumulator = createRequestAccumulator();
    events.forEach(item => accumulator.accept(item));

    const request = accumulator.finish().requests[0];

    expect(request.timeline.connect).toEqual({ start: 10, end: 20, duration: 10 });
    expect(request.lifecycleStageDurations).toMatchObject({ tcp: 10 });
  });

  it('有 REQUEST_ALIVE BEGIN 时使用其边界计算总生命周期', () => {
    const events = [
      event({
        time: 10,
        type: 3,
        typeName: 'REQUEST_ALIVE',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        phase: 1,
        phaseName: 'BEGIN',
        params: {},
      }),
      event({
        time: 20,
        type: 1,
        typeName: 'URL_REQUEST_START_JOB',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        params: { url: 'https://example.invalid/resource' },
      }),
      event({
        time: 150,
        type: 3,
        typeName: 'REQUEST_ALIVE',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        phase: 2,
        phaseName: 'END',
        params: { net_error: 0 },
      }),
    ];
    const accumulator = createRequestAccumulator();
    events.forEach(item => accumulator.accept(item));

    const request = accumulator.finish().requests[0];

    expect(request.startTime).toBe(10);
    expect(request.endTime).toBe(150);
    expect(request.duration).toBe(140);
  });

  it('重复边界不重复累计 outcome 或改变严格配对结果', () => {
    const begin = event({
      time: 10,
      type: 2,
      typeName: 'SOCKET_CONNECT',
      source: { id: 2, type: 2, typeName: 'SOCKET' },
      phase: 1,
      phaseName: 'BEGIN',
      params: { source_dependency: { id: 1 } },
    });
    const events = [
      event({
        time: 0,
        type: 1,
        typeName: 'URL_REQUEST_START_JOB',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        params: { url: 'https://example.invalid/resource' },
      }),
      begin,
      begin,
      event({
        time: 30,
        type: 2,
        typeName: 'SOCKET_CONNECT',
        source: { id: 2, type: 2, typeName: 'SOCKET' },
        phase: 2,
        phaseName: 'END',
        params: {},
      }),
      event({
        time: 40,
        type: 3,
        typeName: 'REQUEST_ALIVE',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        phase: 2,
        phaseName: 'END',
        params: { net_error: -106 },
      }),
      event({
        time: 40,
        type: 3,
        typeName: 'REQUEST_ALIVE',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        phase: 2,
        phaseName: 'END',
        params: { net_error: -106 },
      }),
    ];
    const accumulator = createRequestAccumulator();
    events.forEach(item => accumulator.accept(item));

    const request = accumulator.finish().requests[0];

    expect(request.timeline.connect).toEqual({ start: 10, end: 30, duration: 20 });
    expect(request.outcome?.directErrorCount).toBe(1);
  });

  it('非有限事件时间保持缺失，不回退为 0ms 边界', () => {
    const events = [
      event({
        time: 10,
        type: 1,
        typeName: 'URL_REQUEST_START_JOB',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        params: { url: 'https://example.invalid/resource' },
      }),
      event({
        time: Number.NaN,
        type: 2,
        typeName: 'HOST_RESOLVER_IMPL_JOB',
        source: { id: 2, type: 2, typeName: 'HOST_RESOLVER_IMPL_JOB' },
        phase: 1,
        phaseName: 'BEGIN',
        params: { source_dependency: { id: 1 } },
      }),
      event({
        time: 20,
        type: 2,
        typeName: 'HOST_RESOLVER_IMPL_JOB',
        source: { id: 2, type: 2, typeName: 'HOST_RESOLVER_IMPL_JOB' },
        phase: 2,
        phaseName: 'END',
        params: {},
      }),
    ];
    const accumulator = createRequestAccumulator();
    events.forEach(item => accumulator.accept(item));

    const request = accumulator.finish().requests[0];

    expect(request.timeline.dns).toBeUndefined();
    expect(request.lifecycleStageDurations).not.toHaveProperty('dns');
  });

  it('uses nested DNS query host to disambiguate a source shared by requests', () => {
    const events = [
      event({
        time: 1,
        typeName: 'URL_REQUEST_START_JOB',
        source: { id: 1, type: 1, typeName: 'URL_REQUEST' },
        params: { url: 'https://first.example.invalid/api' },
      }),
      event({
        time: 2,
        typeName: 'URL_REQUEST_START_JOB',
        source: { id: 2, type: 1, typeName: 'URL_REQUEST' },
        params: { url: 'https://second.example.invalid/api' },
      }),
      event({
        time: 3,
        typeName: 'HOST_RESOLVER_MANAGER_JOB',
        source: { id: 10, type: 2, typeName: 'HOST_RESOLVER_MANAGER_JOB' },
        params: { source_dependency: { id: 1 } },
      }),
      event({
        time: 4,
        typeName: 'HOST_RESOLVER_MANAGER_JOB',
        source: { id: 10, type: 2, typeName: 'HOST_RESOLVER_MANAGER_JOB' },
        params: { source_dependency: { id: 2 } },
      }),
      event({
        time: 5,
        typeName: 'DNS_TRANSACTION_QUERY',
        source: { id: 11, type: 3, typeName: 'DNS_TRANSACTION' },
        phase: 0,
        phaseName: 'NONE',
        params: {
          source_dependency: { id: 10 },
          dns_query: { hostname: 'first.example.invalid' },
        },
      }),
    ];
    const accumulator = createRequestAccumulator();
    events.forEach(item => accumulator.accept(item));

    const requests = accumulator.finish().requests;
    expect(requests.find(request => request.id === 1)?.eventCount).toBe(2);
    expect(requests.find(request => request.id === 2)?.eventCount).toBe(1);
  });
});
