import type { HarAnalysisResult, HarRequestEntry } from '../../harParser';
import type { AnalysisResult, URLRequest } from '../../parsers/netlog/parser';
import { buildComparisonAudit, formatNetlogFactStatus } from './BaselineCompareTab';

function harEntry(id: number, url: string, time = 100): HarRequestEntry {
  return {
    id,
    url,
    method: 'GET',
    status: 200,
    time,
  } as HarRequestEntry;
}

function harResult(entries: HarRequestEntry[]): HarAnalysisResult {
  return { entries, totalRequests: entries.length } as HarAnalysisResult;
}

function netlogRequest(id: number, url: string, duration?: number): URLRequest {
  return {
    id,
    url,
    method: 'GET',
    startTime: 0,
    duration,
    events: [],
    timeline: {},
  };
}

function netlogResult(urlRequests: URLRequest[]): AnalysisResult {
  return { urlRequests } as AnalysisResult;
}

describe('buildComparisonAudit', () => {
  it('checks each source independently and excludes query values from matching', () => {
    const audit = buildComparisonAudit({
      mode: 'combined',
      baselineHar: harResult([
        harEntry(1, 'https://api.example.test/items?token=BASELINE'),
      ]),
      currentHar: harResult([
        harEntry(2, 'https://api.example.test/items?token=CURRENT'),
      ]),
      baselineNetlog: netlogResult([
        netlogRequest(10, 'https://api.example.test/items?token=BASELINE', 80),
      ]),
      currentNetlog: netlogResult([
        netlogRequest(20, 'https://api.example.test/items?token=CURRENT', 160),
      ]),
    });

    expect(audit.status).toBe('overlap');
    expect(audit.pairs).toEqual([
      expect.objectContaining({ source: 'har', commonRequestKeys: 1 }),
      expect.objectContaining({ source: 'netlog', commonRequestKeys: 1 }),
    ]);
    expect(JSON.stringify(audit)).not.toContain('BASELINE');
    expect(JSON.stringify(audit)).not.toContain('CURRENT');
  });

  it('marks combined samples partially comparable when only one source overlaps', () => {
    const audit = buildComparisonAudit({
      mode: 'combined',
      baselineHar: harResult([harEntry(1, 'https://api.example.test/shared')]),
      currentHar: harResult([harEntry(2, 'https://api.example.test/shared')]),
      baselineNetlog: netlogResult([netlogRequest(10, 'https://a.example.test/one')]),
      currentNetlog: netlogResult([netlogRequest(20, 'https://b.example.test/two')]),
    });

    expect(audit.status).toBe('partial');
    expect(audit.pairs.map(pair => pair.commonRequestKeys)).toEqual([1, 0]);
  });

  it('does not treat malformed URLs as a shared comparison key', () => {
    const audit = buildComparisonAudit({
      mode: 'har',
      baselineHar: harResult([harEntry(1, 'not-a-url')]),
      currentHar: harResult([harEntry(2, 'also-not-a-url')]),
      baselineNetlog: null,
      currentNetlog: null,
    });

    expect(audit.status).toBe('unavailable');
    expect(audit.pairs[0].commonRequestKeys).toBe(0);
  });

  it('does not claim comparability before both slots are loaded', () => {
    const audit = buildComparisonAudit({
      mode: 'netlog',
      baselineHar: null,
      currentHar: null,
      baselineNetlog: null,
      currentNetlog: netlogResult([netlogRequest(20, 'https://api.example.test/items')]),
    });

    expect(audit.complete).toBe(false);
    expect(audit.status).toBe('incomplete');
    expect(audit.pairs[0].commonRequestKeys).toBeUndefined();
  });

  it('does not classify NetLog error code zero as a failure fact', () => {
    expect(formatNetlogFactStatus({
      ...netlogRequest(10, 'https://api.example.test/items'),
      statusCode: 0,
      error: 0,
    })).toBe('最终状态未知');
    expect(formatNetlogFactStatus({
      ...netlogRequest(11, 'https://api.example.test/items'),
      statusCode: 0,
      error: -101,
      errorDesc: 'ERR_CONNECTION_RESET',
    })).toBe('ERR_CONNECTION_RESET (-101)');
  });
});
