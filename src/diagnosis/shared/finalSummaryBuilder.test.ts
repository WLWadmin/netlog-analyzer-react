import { buildFinalDiagnosisSummary, getNetlogFindings } from './finalSummaryBuilder';
import { buildHarDiagnosisSummary } from './fromHar';
import { buildTroubleshootingPlan } from './troubleshootingSop';
import { buildNetlogDiagnosisSummary } from './fromNetlog';
import { buildCombinedDiagnosisSummary } from './fromCombined';
import { netlogLifecycleToCards } from './fromNetlogLifecycle';
import type { DiagnosticCard, DiagnosisSummary } from './types';
import { parseHar, type HarAnalysisResult, type HarRequestEntry } from '../../harParser';
import { diagnoseHar } from '../../harDiagnosis';
import type { AnalysisResult, ParsedEvent, ProxyInfo, URLRequest } from '../../parsers/netlog/parser';

function card(overrides: Partial<DiagnosticCard>): DiagnosticCard {
  return {
    id: overrides.id || 'card-1',
    source: overrides.source || 'netlog',
    category: overrides.category || 'dns',
    severity: overrides.severity || 'warning',
    confidence: overrides.confidence || 'medium',
    title: overrides.title || 'DNS 异常',
    conclusion: overrides.conclusion || '检测到 DNS 异常',
    scope: overrides.scope || { type: 'global', summary: '影响 3 个请求', affectedRequestCount: 3 },
    evidence: overrides.evidence || [{ label: '错误码', value: 'ERR_NAME_NOT_RESOLVED', source: 'netlog' }],
    actions: overrides.actions || [{ role: 'user', title: '切换网络验证', detail: '切换手机热点后重新复现' }],
    limitations: overrides.limitations,
    mergedSources: overrides.mergedSources,
    conflictNotes: overrides.conflictNotes,
    relatedRequestIds: overrides.relatedRequestIds,
    relatedEventIds: overrides.relatedEventIds,
    navigationTarget: overrides.navigationTarget,
    confidenceFactors: overrides.confidenceFactors,
  };
}

function summary(cards: DiagnosticCard[]): DiagnosisSummary {
  return {
    cards,
    overallSeverity: cards.some(c => c.severity === 'critical') ? 'critical' : 'warning',
    quality: {
      source: cards[0]?.source || 'netlog',
      isDiagnosable: true,
      issues: [],
    },
  };
}

it('counts the union of overlapping request scopes in final clusters', () => {
  const ids = Array.from({ length: 35 }, (_, index) => index);
  const cards = [0, 1].map(index => card({
    id: `overlap-${index}`,
    relatedRequestIds: ids,
    scope: { type: 'single-domain', summary: '影响 35 个请求', affectedRequestCount: 35, affectedDomainCount: 1 },
  }));
  const result = buildFinalDiagnosisSummary(summary(cards), 'netlog');
  expect(result.rootCauseClusters[0].affectedRequestCount).toBe(35);
});
it('does not confirm a derived failure even when it carries an object ID', () => {
  const result = buildFinalDiagnosisSummary(summary([card({
    confidence: 'high',
    evidence: [
      { label: '候选解释', value: 'ERR_CONNECTION_RESET', source: 'derived', sourceIds: [9] },
      { label: '原始配置', value: 'DIRECT', source: 'netlog', sourceIds: [9] },
    ],
  })]), 'netlog');
  expect(result.headline[0].kind).not.toBe('confirmed');
});
it('preserves the cross-source lower bound in final clusters', () => {
  const cards = [
    card({ id: 'har-1', source: 'har', conclusion: 'example.test DNS 失败', relatedRequestIds: [1, 2], scope: { type: 'single-domain', summary: '影响 2 个请求', affectedRequestCount: 2 } }),
    card({ id: 'netlog-3', source: 'netlog', conclusion: 'example.test DNS 失败', relatedRequestIds: [3, 4], scope: { type: 'single-domain', summary: '影响 2 个请求', affectedRequestCount: 2 } }),
  ];
  cards.forEach(item => {
    item.timeRange = { startMs: 1000, endMs: 1200, clock: 'relative' };
    item.evidence.push({ label: '共同解析 source', value: 'source#9', source: 'netlog', sourceIds: [9] });
  });
  const result = buildFinalDiagnosisSummary(summary(cards), 'combined');
  expect(result.rootCauseClusters[0]).toMatchObject({ affectedRequestCount: 2, requestCountIsLowerBound: true });
  expect(result.rootCauseClusters[0].summary).toContain('至少 2 个请求');
  expect(result.rootCauseClusters[0].summary).not.toContain('至少 4');
});
function netlogEvent(overrides: Partial<ParsedEvent>): ParsedEvent {
  return {
    time: 1,
    type: 1,
    typeName: 'PROXY_CONFIG_CHANGED',
    source: { id: 10, type: 1, typeName: 'PROXY_CONFIG' },
    phase: 0,
    phaseName: 'NONE',
    params: {},
    ...overrides,
  };
}

function urlRequest(overrides: Partial<URLRequest> = {}): URLRequest {
  return {
    id: 1,
    url: 'https://api.example.com/data',
    method: 'GET',
    startTime: 0,
    endTime: 1200,
    duration: 1200,
    status: 'success',
    statusCode: 200,
    events: [],
    timeline: {},
    resolvedIp: null,
    remoteIp: null,
    ...overrides,
  };
}

function proxyInfo(overrides: Partial<ProxyInfo> = {}): ProxyInfo {
  return {
    hasProxy: false,
    proxyType: null,
    proxySettings: null,
    effectiveProxy: null,
    originalProxy: null,
    pacUrl: null,
    proxyList: [],
    proxyFallback: null,
    isVPN: false,
    vpnHints: [],
    ...overrides,
  };
}

function analysisResult(overrides: Partial<AnalysisResult> = {}): AnalysisResult {
  return {
    totalEvents: 100,
    uniqueSources: 10,
    peakConcurrency: 1,
    urlRequests: [],
    sslEvents: [],
    quicEvents: [],
    http2Events: [],
    dnsEvents: [],
    connectEvents: [],
    proxyEvents: [],
    errors: [],
    warnings: [],
    info: [],
    timeRange: { start: 0, end: 5000 },
    protocols: {},
    hosts: {},
    dnsServers: [],
    dnsRecords: [],
    dohCandidates: [],
    errorSources: {},
    certIssues: [],
    sslIssues: [],
    connectionFailures: [],
    stalledRequests: [],
    slowRequests: [],
    cacheEvents: [],
    networkChanges: [],
    proxyInfo: proxyInfo(),
    failedDomains: [],
    systemInfo: { os: null, browser: null, netLogVersion: null, commandLine: null },
    ...overrides,
  };
}

function harEntry(overrides: Partial<HarRequestEntry> = {}): HarRequestEntry {
  return {
    id: 1,
    name: 'api.example.com/data',
    url: 'https://api.example.com/data',
    method: 'GET',
    status: 200,
    statusText: 'OK',
    protocol: 'h2',
    domain: 'api.example.com',
    remoteAddress: '203.0.113.10',
    category: 'xhr',
    rawType: 'xhr',
    mimeType: 'application/json',
    size: 100,
    contentSize: 100,
    time: 2500,
    startedDateTime: '2026-07-03T00:00:00.000Z',
    startMs: 0,
    timings: { blocked: 10, dns: 10, connect: 10, ssl: 10, send: 1, wait: 2400, receive: 59 },
    requestHeaders: [],
    responseHeaders: [],
    responseBody: '',
    responseEncoding: '',
    queryString: [],
    serverTiming: [],
    xTtLogid: '',
    xTtCip: '',
    xLscSourceIp: '',
    isFailed: false,
    isSlow: true,
    ...overrides,
    standard: overrides.standard ?? parseHar({
      log: { entries: [{
        request: { method: 'GET', url: 'https://example.test/', headers: [] },
        response: { status: overrides.status ?? 200, headers: [], content: {} },
        timings: { send: 0, wait: 0, receive: 0 },
      }] },
    }).entries[0].standard,
  };
}

function harResult(overrides: Partial<HarAnalysisResult> = {}): HarAnalysisResult {
  const entries = overrides.entries || [harEntry()];
  return {
    entries,
    totalRequests: entries.length,
    failedCount: entries.filter(entry => entry.isFailed).length,
    slowCount: entries.filter(entry => entry.isSlow).length,
    totalSize: entries.reduce((sum, entry) => sum + entry.size, 0),
    totalTime: entries.reduce((sum, entry) => sum + entry.time, 0),
    creator: 'jest',
    typeCounts: { xhr: entries.length, doc: 0, css: 0, js: 0, font: 0, img: 0, media: 0, other: 0 },
    bodyRetention: { mode: 'full', omittedCount: 0, omittedBytes: 0 },
    ...overrides,
    standard: overrides.standard ?? parseHar({ log: { entries: [] } }).standard,
  };
}

describe('buildFinalDiagnosisSummary', () => {
  it('counts all twelve TLS hosts and retains all related IDs in NetLog cards', () => {
    const requests = Array.from({ length: 35 }, (_, index) => urlRequest({
      id: index, duration: undefined, error: -107,
      url: `https://host-${index % 12}.example.test/`,
    }));
    const sslIssues = Array.from({ length: 12 }, (_, index) => ({
      host: `host-${index}.example.test`, error: -107, category: 'protocol' as const,
      event: netlogEvent({}),
    }));
    const cards = buildNetlogDiagnosisSummary(analysisResult({ urlRequests: requests, sslIssues }), []).cards;
    const tls = cards.find(item => item.id.startsWith('netlog-tls-detail'));
    expect(tls?.scope.affectedDomainCount).toBe(12);
    expect(tls?.relatedRequestIds).toHaveLength(35);
    expect(tls?.timeRange).toBeUndefined();
  });
  it('retains all twelve lifecycle cards and all thirty-five related sources without fake duration', () => {
    const requests = Array.from({ length: 12 }, (_, index) => urlRequest({
      id: index,
      duration: undefined,
      relatedSourceIds: Array.from({ length: 35 }, (_, source) => source),
      relatedSourceTypeNames: ['URL_REQUEST'],
      lifecycleStageDurations: {},
    }));
    const cards = netlogLifecycleToCards(analysisResult({ slowRequests: requests }), []);
    expect(cards).toHaveLength(12);
    expect(cards[0].relatedSourceIds).toHaveLength(35);
    expect(cards[0].evidence.find(item => item.label === '总耗时')?.value).toContain('无可用');
    expect(cards[0].conclusion).not.toContain('耗时占比偏高');
  });
  it('HAR 连接重置将排查方向留在解释中，首步使用可执行的连接对比', () => {
    const har = parseHar({ log: { entries: Array.from({ length: 3 }, (_, index) => ({
      startedDateTime: `2026-10-08T00:00:0${index}.000Z`,
      time: 2000,
      _error: 'net::ERR_CONNECTION_RESET',
      _netError: 'ERR_CONNECTION_RESET',
      request: { method: 'GET', url: `https://example.invalid/read-only/${index}`, headers: [] },
      response: { status: 0, statusText: '', headers: [], content: { size: 0 } },
      timings: { blocked: 0, dns: 15, connect: 25, ssl: 10, send: 1, wait: 1959, receive: 0 },
    })) } });
    const result = buildFinalDiagnosisSummary(buildHarDiagnosisSummary(har, diagnoseHar(har)), 'har');
    const plan = buildTroubleshootingPlan(result);

    expect(result.expertCards.some(card => card.actions.some(action => action.purpose === 'triage-direction'))).toBe(true);
    expect(result.actionPlan.find(group => group.role === 'user')?.actions[0]?.title).toBe('切换网络对比连接');
    expect(plan.steps[0].actionTitle).toBe('切换网络对比连接');
    expect(plan.steps[0].actionSteps[1]).toContain('同一设备、同一目标');
    expect(plan.steps[0].expectedObservation).toContain('热点多次正常');
    expect(plan.steps.some(step => step.actionTitle.startsWith('建议') || step.actionDetail.includes('优先排查方向'))).toBe(false);
  });

  it('NetLog 高置信直接错误码输出已确认结论', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        severity: 'critical',
        confidence: 'high',
        title: 'DNS 解析失败',
        relatedSourceIds: [1001],
        relatedEventIds: ['2001'],
        evidence: [{ label: '错误码', value: 'ERR_NAME_NOT_RESOLVED', source: 'netlog', sourceIds: [1001], eventIds: ['2001'] }],
      }),
    ]), 'netlog');

    expect(result.status).toBe('has-conclusion');
    expect(result.headline[0].kind).toBe('confirmed');
    expect(result.headline[0].userFacingSummary).toContain('已确认');
  });

  it('NetLog aggregate decision card remains a candidate even with error events', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'netlog-protocol-decision-test',
        category: 'protocol',
        confidence: 'high',
        title: '协议选择与降级线索',
        conclusion: '协议事件中记录到 net_error=-352，只能作为协议异常线索',
        relatedSourceIds: [1001],
        evidence: [{ label: '协议错误', value: 'net_error=-352', source: 'netlog', sourceIds: [1001] }],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).toBe('needs-more-data');
    expect(result.headline[0].userFacingSummary).toContain('需要补充采集');
  });

  it('does not repeat request and domain counts in final impact text', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        scope: {
          type: 'multi-domain',
          summary: '影响 12 个请求，涉及 3 个域名',
          affectedRequestCount: 12,
          affectedDomainCount: 3,
        },
      }),
    ]), 'netlog');

    expect(result.headline[0].impact).toBe('影响 12 个请求，涉及 3 个域名');
  });

  it('HAR-only 不输出已确认网络根因', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        source: 'har',
        category: 'dns',
        confidence: 'high',
        title: 'DNS 阶段偏高',
        evidence: [{ label: 'DNS 耗时', value: '1200ms', source: 'har' }],
      }),
    ]), 'har');

    expect(result.headline[0].kind).toBe('symptom-only');
    expect(result.headline[0].userFacingSummary).toContain('仅现象');
    expect(result.missingInfo.some(item => item.id === 'har-needs-netlog')).toBe(true);
  });

  it('never promotes a manually high-confidence card from an incomplete capture to confirmed', () => {
    const input = summary([card({
      confidence: 'high', severity: 'critical', relatedRequestIds: [1],
      evidence: [{ label: '错误码', value: 'ERR_NAME_NOT_RESOLVED', source: 'netlog', requestIds: [1] }],
    })]);
    input.quality.dataIncomplete = true;
    expect(buildFinalDiagnosisSummary(input, 'netlog').headline[0].kind).toBe('symptom-only');
  });

  it('Combined 双源吻合时输出已确认结论', () => {
    const result = buildFinalDiagnosisSummary({
      ...summary([
        card({
          source: 'combined',
          confidence: 'high',
          mergedSources: ['har', 'netlog'],
          title: 'HAR 失败请求与 NetLog DNS 失败吻合',
          evidence: [
            { label: 'HAR 失败请求', value: 'api.example.com', source: 'har', originalSource: 'har' },
            { label: 'NetLog DNS 错误', value: 'ERR_NAME_NOT_RESOLVED', source: 'netlog', originalSource: 'netlog', requestIds: [1], fieldPath: 'params.net_error' },
          ],
        }),
      ]),
      combinedConfidence: 'high',
    }, 'combined');

    expect(result.headline[0].kind).toBe('confirmed');
  });

  it('优先按 incident episode 聚合 root cause clusters', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'dns-1',
        source: 'combined',
        category: 'dns',
        severity: 'critical',
        confidence: 'high',
        title: 'DNS 解析失败 A',
        conclusion: 'api.example.com DNS 失败',
        evidence: [
          { label: '错误码', value: 'ERR_NAME_NOT_RESOLVED api.example.com', source: 'netlog', originalSource: 'netlog', detail: 'startMs=1000; endMs=1200', requestIds: [1] },
        ],
        relatedRequestIds: [1],
        scope: { type: 'single-request', summary: '影响 1 个请求', affectedRequestCount: 1 },
      }),
      card({
        id: 'dns-2',
        source: 'combined',
        category: 'dns',
        severity: 'critical',
        confidence: 'high',
        title: 'DNS 解析失败 B',
        conclusion: 'api.example.com DNS 失败',
        evidence: [
          { label: '错误码', value: 'ERR_NAME_NOT_RESOLVED api.example.com', source: 'netlog', originalSource: 'netlog', detail: 'startMs=3000; endMs=3200', requestIds: [2] },
        ],
        relatedRequestIds: [2],
        scope: { type: 'single-request', summary: '影响 1 个请求', affectedRequestCount: 1 },
      }),
      card({
        id: 'tls-1',
        source: 'combined',
        category: 'tls',
        severity: 'warning',
        confidence: 'medium',
        title: 'TLS 异常',
        conclusion: 'tls.example.com TLS 异常',
        evidence: [
          { label: 'TLS', value: 'tls.example.com', source: 'netlog', originalSource: 'netlog', detail: 'startMs=20000; endMs=20200', requestIds: [3] },
        ],
        relatedRequestIds: [3],
      }),
    ]), 'combined');

    expect(result.rootCauseClusters[0].id).toContain('episode-dns');
    expect(result.rootCauseClusters[0].summary).toContain('DNS 解析失败');
    // Same domain/category without an object association must remain separate.
    expect(result.rootCauseClusters[0].affectedRequestCount).toBe(1);
    expect(result.rootCauseClusters.filter(cluster => cluster.category === 'dns')).toHaveLength(2);
    expect(result.rootCauseClusters.map(cluster => cluster.id)).toContainEqual(expect.stringContaining('episode-tls'));
  });

  it('keeps three independent same-category incidents in the top three and the full list', () => {
    const cards = [1, 2, 3, 4].map(id => card({
      id: `independent-${id}`, source: 'netlog', category: 'dns', severity: 'critical',
      relatedRequestIds: [id],
      evidence: [{ label: '错误码', value: 'ERR_NAME_NOT_RESOLVED', source: 'netlog', requestIds: [id] }],
    }));
    const result = buildFinalDiagnosisSummary(summary(cards), 'netlog');
    expect(result.headline).toHaveLength(3);
    expect(result.rootCauseClusters).toHaveLength(4);
    expect(new Set(result.headline.flatMap(item => item.relatedCardIds)).size).toBe(3);
  });

  it('Combined HAR TTFB 慢但无 NetLog 网络错误不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary({
      ...summary([
        card({
          source: 'combined',
          category: 'performance',
          confidence: 'high',
          mergedSources: ['har', 'netlog'],
          title: '联合诊断：HAR TTFB 慢但 NetLog 未发现同域名网络错误',
          conclusion: 'HAR 请求主要慢在 TTFB，NetLog 未发现同域名 DNS/TLS/连接错误',
          evidence: [
            { label: 'HAR TTFB 慢请求', value: '3 个', source: 'har', originalSource: 'har' },
            { label: 'NetLog 对齐结果', value: '未发现同域名网络错误', source: 'netlog', originalSource: 'netlog' },
          ],
        }),
      ]),
      combinedConfidence: 'high',
    }, 'combined');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('Combined HAR 慢但只有代理配置事实不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary({
      ...summary([
        card({
          source: 'combined',
          category: 'proxy',
          confidence: 'high',
          mergedSources: ['har', 'netlog'],
          title: '联合诊断：HAR 慢请求与代理配置同时存在',
          conclusion: 'HAR 慢请求环境中检测到 PAC / 代理配置',
          evidence: [
            { label: 'HAR 慢请求', value: '5 个', source: 'har', originalSource: 'har' },
            { label: '代理模式', value: 'pac_script', source: 'netlog', originalSource: 'netlog' },
          ],
        }),
      ]),
      combinedConfidence: 'high',
    }, 'combined');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('Combined HAR 慢但只有 DNS answer 候选不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary({
      ...summary([
        card({
          source: 'combined',
          category: 'dns',
          confidence: 'high',
          mergedSources: ['har', 'netlog'],
          title: '联合诊断：HAR 慢请求与 DNS answer 候选同时存在',
          conclusion: 'HAR 慢请求环境中检测到 DNS answer 候选 IP',
          evidence: [
            { label: 'HAR 慢请求', value: '5 个', source: 'har', originalSource: 'har' },
            { label: 'DNS answer', value: 'example.com -> 203.0.113.10', source: 'netlog', originalSource: 'netlog' },
          ],
        }),
      ]),
      combinedConfidence: 'high',
    }, 'combined');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('Combined HAR 慢但只有 HTTP/2 / QUIC 状态不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary({
      ...summary([
        card({
          source: 'combined',
          category: 'protocol',
          confidence: 'high',
          mergedSources: ['har', 'netlog'],
          title: '联合诊断：HAR 慢请求与 HTTP/2 覆盖率偏低同时存在',
          conclusion: 'HAR 慢请求环境中看到 HTTP/2 覆盖率偏低和 QUIC 使用状态',
          evidence: [
            { label: 'HAR 慢请求', value: '6 个', source: 'har', originalSource: 'har' },
            { label: 'HTTP/2 覆盖率', value: '38%', source: 'netlog', originalSource: 'netlog' },
            { label: 'QUIC 状态', value: '检测到 HTTP3 事件', source: 'netlog', originalSource: 'netlog' },
          ],
        }),
      ]),
      combinedConfidence: 'high',
    }, 'combined');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('fromNetlog 生成的代理配置状态卡片不能输出 confirmed', () => {
    const proxyEvent = netlogEvent({
      time: 100,
      typeName: 'PROXY_CONFIG_CHANGED',
      source: { id: 20, type: 2, typeName: 'PROXY_CONFIG' },
      params: { proxy_server: 'proxy.example.com:8080', mode: 'pac_script' },
    });
    const diagnosis = buildNetlogDiagnosisSummary(analysisResult({
      totalEvents: 100,
      proxyInfo: proxyInfo({
        hasProxy: true,
        proxyType: 'pac_script',
        pacUrl: 'https://proxy.example.com/proxy.pac',
        proxyList: ['PROXY proxy.example.com:8080'],
      }),
      proxyEvents: [proxyEvent],
      urlRequests: [urlRequest()],
    }), [], [proxyEvent]);

    const generated = diagnosis.cards.find(item => item.id.startsWith('netlog-proxy'));
    expect(generated).toBeDefined();

    const result = buildFinalDiagnosisSummary(diagnosis, 'netlog');

    expect(result.headline.some(item => item.title.includes('检测到代理服务器配置') && item.kind === 'confirmed')).toBe(false);
  });

  it('fromNetlog includes protocol-class TLS failures that have no certificate issue', () => {
    const sslEvent = netlogEvent({
      time: 100,
      typeName: 'SSL_CONNECT_JOB',
      source: { id: 30, type: 5, typeName: 'SSL_CONNECT_JOB' },
      params: { host: 'tls.example.com', error_code: -107 },
    });
    const diagnosis = buildNetlogDiagnosisSummary(analysisResult({
      sslEvents: [sslEvent],
      sslIssues: [{ event: sslEvent, error: -107, host: 'tls.example.com', category: 'protocol' }],
      certIssues: [],
    }), [], [sslEvent]);

    expect(diagnosis.cards).toContainEqual(expect.objectContaining({
      category: 'tls',
      title: 'TLS/证书问题 (1 个)',
    }));
  });

  it('fromNetlog 生成的协议状态卡片不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(buildNetlogDiagnosisSummary(analysisResult({
      totalEvents: 100,
      urlRequests: Array.from({ length: 12 }, (_, index) => urlRequest({
        id: index + 1,
        url: `https://api.example.com/data/${index}`,
        statusCode: 200,
        status: 'success',
      })),
      protocols: { 'HTTP/1.1': 12 },
    }), []), 'netlog');

    expect(result.headline.some(item => item.title.includes('HTTP/2 协议覆盖率偏低') && item.kind === 'confirmed')).toBe(false);
  });

  it('fromCombined 只有 HAR 慢请求和代理状态事实不能输出 confirmed', () => {
    const netlog = analysisResult({
      totalEvents: 100,
      proxyInfo: proxyInfo({
        hasProxy: true,
        proxyType: 'pac_script',
        proxyList: ['PROXY proxy.example.com:8080'],
      }),
      proxyEvents: [netlogEvent({
        typeName: 'PROXY_CONFIG_CHANGED',
        params: { proxy_server: 'proxy.example.com:8080' },
      })],
      urlRequests: [urlRequest({ id: 1, url: 'https://api.example.com/data' })],
    });
    const diagnosis = buildCombinedDiagnosisSummary(harResult({
      entries: [harEntry({
        id: 1,
        url: 'https://api.example.com/data',
        timings: { blocked: 20, dns: 5, connect: 5, ssl: 5, send: 1, wait: 2500, receive: 5 },
        time: 2541,
        isSlow: true,
      })],
    }), netlog);

    expect(diagnosis.cards.some(item => item.id === 'combined-proxy-slow')).toBe(true);

    const result = buildFinalDiagnosisSummary(diagnosis, 'combined');

    expect(result.headline.some(item => item.id === 'combined-proxy-slow' && item.kind === 'confirmed')).toBe(false);
  });

  it('Combined HAR 慢但只有 socket peer 候选不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary({
      ...summary([
        card({
          source: 'combined',
          category: 'connect',
          confidence: 'high',
          mergedSources: ['har', 'netlog'],
          title: '联合诊断：HAR 慢请求与 socket peer 候选同时存在',
          conclusion: 'HAR 慢请求环境中看到 socket peer 地址，但没有连接失败错误',
          evidence: [
            { label: 'HAR 慢请求', value: '4 个', source: 'har', originalSource: 'har' },
            { label: 'socket peer', value: '203.0.113.10:443', source: 'netlog', originalSource: 'netlog' },
          ],
        }),
      ]),
      combinedConfidence: 'high',
    }, 'combined');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('HTTP/2 覆盖率低不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'http2-coverage',
        category: 'protocol',
        severity: 'warning',
        confidence: 'high',
        title: 'HTTP/2 覆盖率偏低',
        conclusion: '部分请求未使用 HTTP/2，可作为协议能力线索',
        evidence: [
          { label: 'HTTP/2 覆盖率', value: '38%', source: 'netlog' },
          { label: '协议统计', value: '仅统计结果，无错误码', source: 'derived' },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('QUIC/HTTP3 使用状态不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'quic-usage',
        category: 'protocol',
        severity: 'info',
        confidence: 'high',
        title: '检测到 QUIC / HTTP3 使用',
        conclusion: '当前 NetLog 中存在 QUIC_SESSION 和 HTTP3 事件',
        evidence: [
          { label: 'QUIC 事件数量', value: '430', source: 'netlog' },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('仅检测到代理服务器配置不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'proxy-config-only',
        category: 'proxy',
        severity: 'warning',
        confidence: 'high',
        title: '检测到代理服务器配置',
        conclusion: '当前环境存在 PAC / 代理配置',
        evidence: [
          { label: '代理模式', value: 'pac_script', source: 'netlog' },
          { label: '代理服务器', value: 'proxy.example.com:8080', source: 'netlog' },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('仅 DNS answer 为特殊 IP 不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'dns-answer-special-ip',
        category: 'dns',
        severity: 'warning',
        confidence: 'high',
        title: 'DNS answer 指向特殊 IP',
        conclusion: 'DNS 解析结果包含 127.0.0.1',
        evidence: [
          { label: 'DNS answer', value: 'example.com -> 127.0.0.1', source: 'netlog' },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('NetLog TTFB 慢但无网络栈错误不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'ttfb-no-network-error',
        category: 'performance',
        severity: 'warning',
        confidence: 'high',
        title: 'TTFB 偏高',
        conclusion: 'Waiting(TTFB) 明显偏高，但未发现同 host 的 DNS/TCP/TLS/Proxy/net_error',
        evidence: [
          { label: 'TTFB', value: '1830ms', source: 'har' },
          { label: 'NetLog 对齐结果', value: '未发现同 host 网络错误', source: 'netlog' },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('NetLog 只有 socket peer 候选不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'socket-peer-candidate',
        category: 'connect',
        severity: 'warning',
        confidence: 'high',
        title: '检测到 socket peer 候选 IP',
        conclusion: '当前 NetLog 中可看到 socket peer 地址，但未发现连接失败错误',
        evidence: [
          { label: 'socket peer', value: '203.0.113.10:443', source: 'netlog' },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('NetLog 只有 host-time socket peer 候选不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'socket-peer-host-time-candidate',
        category: 'connect',
        severity: 'warning',
        confidence: 'high',
        title: '检测到 host/time socket peer 候选',
        conclusion: 'socket peer 仅通过 host/time window 与请求相近，没有 source graph 锚点',
        evidence: [
          { label: 'association', value: 'host-time-candidate', source: 'netlog' },
          { label: 'socket peer', value: '203.0.113.11:443', source: 'netlog' },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('NetLog 只有 x-request-ip 候选不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'x-request-ip-candidate',
        category: 'server',
        severity: 'warning',
        confidence: 'high',
        title: '检测到服务端观察客户端 IP',
        conclusion: '响应头里包含 x-request-ip，但没有对应网络栈失败证据',
        evidence: [
          { label: 'x-request-ip', value: '198.51.100.7', source: 'netlog' },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('NetLog 有错误码但无关联锚点不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'error-without-anchor',
        category: 'connect',
        severity: 'critical',
        confidence: 'high',
        title: '检测到连接错误',
        conclusion: '检测到 ERR_CONNECTION_RESET',
        evidence: [
          { label: '错误码', value: 'ERR_CONNECTION_RESET', source: 'netlog' },
        ],
        relatedRequestIds: [],
        relatedSourceIds: [],
        relatedEventIds: [],
        navigationTarget: undefined,
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).not.toBe('confirmed');
  });

  it('NetLog 通用 ERR_FAILED 即使有关联锚点也只能确认失败现象', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'generic-error-with-anchor',
        category: 'unknown',
        severity: 'critical',
        confidence: 'high',
        title: 'ERR_FAILED (-2) — 通用请求失败',
        conclusion: 'NetLog 记录到请求以 ERR_FAILED (-2) 结束，但该错误码本身不包含具体失败原因。',
        evidence: [
          { label: '错误码', value: 'ERR_FAILED (-2)', source: 'netlog', sourceIds: [1001], eventIds: ['2001'] },
        ],
        relatedSourceIds: [1001],
        relatedEventIds: ['2001'],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).toBe('symptom-only');
    expect(result.headline[0].userFacingSummary).toContain('仅能确认现象');
    expect(result.status).toBe('limited-conclusion');
  });

  it('Combined HAR 失败 + NetLog 明确错误 + 关联证据可以输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary({
      ...summary([
        card({
          id: 'combined-error-with-anchor',
          source: 'combined',
          category: 'connect',
          severity: 'critical',
          confidence: 'high',
          mergedSources: ['har', 'netlog'],
          title: 'HAR 失败请求与 NetLog 连接重置吻合',
          conclusion: 'HAR 失败请求对应的 NetLog source 出现 ERR_CONNECTION_RESET',
          evidence: [
            { label: 'HAR 失败请求', value: 'https://api.example.com/data', source: 'har', originalSource: 'har', requestIds: [101] },
            { label: '错误码', value: 'ERR_CONNECTION_RESET', source: 'netlog', originalSource: 'netlog', sourceIds: [1001], eventIds: ['2001'] },
          ],
          relatedRequestIds: [101],
          relatedSourceIds: [1001],
          relatedEventIds: ['2001'],
        }),
      ]),
      combinedConfidence: 'high',
    }, 'combined');

    expect(result.headline[0].kind).toBe('confirmed');
  });

  it('NetLog 有明确错误码和 source 关联可以输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'error-with-source-anchor',
        category: 'connect',
        severity: 'critical',
        confidence: 'high',
        title: '连接被重置',
        conclusion: 'NetLog 中检测到 ERR_CONNECTION_RESET，并关联到失败 source',
        evidence: [
          { label: '错误码', value: 'ERR_CONNECTION_RESET', source: 'netlog', sourceIds: [1001], eventIds: ['2001'] },
        ],
        relatedSourceIds: [1001],
        relatedEventIds: ['2001'],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).toBe('confirmed');
  });

  it.each([
    {
      id: 'error-with-text-host-only',
      conclusion: 'api.example.com 对应请求出现 ERR_CONNECTION_RESET',
    },
    {
      id: 'error-with-keyword-navigation-only',
      conclusion: 'NetLog 中检测到 ERR_CONNECTION_RESET',
      navigationTarget: { tab: 'events' as const, keyword: 'api.example.com' },
    },
  ])('NetLog 错误只有文本或关键词关联时不能输出 confirmed: $id', overrides => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        category: 'connect',
        severity: 'critical',
        confidence: 'high',
        title: '连接被重置',
        evidence: [
          { label: '错误码', value: 'ERR_CONNECTION_RESET', source: 'netlog' },
        ],
        ...overrides,
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).toBe('highly-likely');
    expect(result.headline[0].userFacingSummary).not.toContain('已确认');
  });

  it('失败文本与无关 ID 分属不同证据时不能输出 confirmed', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        category: 'connect',
        severity: 'critical',
        confidence: 'high',
        title: '连接被重置',
        evidence: [
          { label: '错误码', value: 'ERR_CONNECTION_RESET', source: 'netlog' },
          { label: '其他事件', value: '已采集 source', source: 'netlog', sourceIds: [1001], eventIds: ['2001'] },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).toBe('highly-likely');
  });

  it('按综合评分排序而不是只看严重程度', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'weak-critical',
        severity: 'critical',
        confidence: 'low',
        title: '严重但证据不足',
        evidence: [{ label: '线索', value: '仅派生提示', source: 'derived' }],
        actions: [],
        limitations: ['缺少直接证据'],
      }),
      card({
        id: 'strong-warning',
        severity: 'warning',
        confidence: 'high',
        title: '可操作 DNS 问题',
        evidence: [
          { label: '错误码', value: 'ERR_NAME_NOT_RESOLVED', source: 'netlog' },
          { label: '相关请求', value: '12 个请求', source: 'netlog', requestIds: [1, 2, 3] },
          { label: '影响域名', value: 'api.example.com', source: 'derived' },
        ],
        actions: [{ role: 'user', title: '更换 DNS 测试', detail: '更换 DNS 后重新访问' }],
        scope: { type: 'single-domain', summary: '影响 12 个请求', affectedRequestCount: 12, affectedDomainCount: 1 },
      }),
    ]), 'netlog');

    expect(result.headline[0].title).toBe('可操作 DNS 问题');
  });

  it('空卡片时回退为证据不足状态', () => {
    const result = buildFinalDiagnosisSummary({
      cards: [],
      overallSeverity: 'info',
      quality: {
        source: 'netlog',
        isDiagnosable: false,
        issues: [{ type: 'insufficient_data', severity: 'warning', message: '事件数量不足' }],
      },
    }, 'netlog');

    expect(result.status).toBe('insufficient-data');
    expect(result.missingInfo.length).toBeGreaterThan(0);
  });

  it('代理配置和未关联错误码只提示 IT 核验代理', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'proxy-card',
        category: 'proxy',
        severity: 'critical',
        confidence: 'high',
        title: '检测到代理服务器配置',
        conclusion: '当前配置了代理，请求返回 net_error: -2',
        evidence: [
          { label: '代理模式', value: 'pac_script', source: 'netlog' },
          { label: '问题域名', value: 'api.example.com', source: 'netlog' },
          { label: '错误码', value: '-2', source: 'netlog' },
        ],
        actions: [{ role: 'it', title: '核验 PAC 与代理服务器', detail: '检查 PAC 返回结果、代理服务器健康状态、认证策略和目标域名分流规则' }],
      }),
    ]), 'netlog');

    const userGroup = result.actionPlan.find(group => group.role === 'user');
    const itGroup = result.actionPlan.find(group => group.role === 'it');
    expect(userGroup?.actions ?? []).toEqual([]);
    expect(itGroup?.actions.some(action => action.title === '检查 PAC 和 CONNECT 隧道')).toBe(true);
  });

  it('未检测到代理时不输出直连对比行动', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'proxy-negative-card',
        category: 'proxy',
        severity: 'info',
        confidence: 'low',
        title: '未包含代理事件',
        conclusion: '当前 NetLog 未检测到代理配置，也未包含代理相关事件',
        evidence: [
          { label: '代理模式', value: '未识别', source: 'netlog' },
          { label: '代理事件', value: '0 条', source: 'netlog' },
        ],
        actions: [{ role: 'user', title: '继续查看其他线索', detail: '当前没有代理证据，优先查看 DNS、连接或 TLS 结论' }],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    expect(userActions.some(action => action.title === '做代理/直连对比')).toBe(false);
    expect(userActions.some(action => action.title === '临时关闭代理/VPN后重试')).toBe(false);
  });

  it('只有代理配置时优先验证明确的 DNS 异常', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'proxy-environment-card',
        category: 'proxy',
        severity: 'info',
        confidence: 'high',
        title: '检测到代理服务器配置',
        conclusion: '当前存在代理配置，尚不能据此确认根因',
        evidence: [{ label: '代理模式', value: 'fixed_servers', source: 'netlog' }],
        actions: [],
      }),
      card({
        id: 'dns-failure-card',
        category: 'dns',
        severity: 'critical',
        confidence: 'high',
        title: 'DNS 解析失败',
        conclusion: '请求记录到 ERR_NAME_NOT_RESOLVED',
        evidence: [{ label: '错误码', value: '-105', source: 'netlog' }],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    expect(userActions.some(action => action.sourceCardId === 'proxy-environment-card')).toBe(false);
    expect(userActions.some(action => action.title === '切换网络验证 DNS')).toBe(true);
  });

  it('候选状态事实不复用原始修复动作，但保留按角色的低风险验证', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'dns-answer-candidate-action',
        category: 'dns',
        severity: 'warning',
        confidence: 'high',
        title: 'DNS answer 候选 IP',
        conclusion: '当前只发现 DNS answer 候选 IP，未发现请求级 DNS 错误',
        evidence: [
          { label: 'DNS answer', value: 'api.example.com -> 203.0.113.10', source: 'netlog' },
        ],
        actions: [
          { role: 'user', title: '立刻切换 DNS', detail: '把 DNS answer 当作根因切换 DNS' },
        ],
      }),
    ]), 'netlog');

    expect(result.headline[0].kind).toBe('needs-more-data');
    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    expect(userActions.some(action => action.title === '立刻切换 DNS')).toBe(false);
    expect(userActions.some(action => action.title === '切换网络验证 DNS')).toBe(true);
    expect(result.actionPlan.find(group => group.role === 'it')?.actions.some(action => action.title === '查询域名解析结果')).toBe(true);
  });

  it('主行动清单保留请求失败错误码行动，并过滤非根因候选卡动作', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'connect-reset-action',
        category: 'connect',
        severity: 'critical',
        confidence: 'high',
        title: '连接被重置',
        conclusion: '请求失败，错误码 -101',
        evidence: [
          { label: '错误码', value: '-101', source: 'netlog' },
          { label: '问题域名', value: 'api.example.com', source: 'netlog' },
        ],
        actions: [
          { role: 'user', title: '切换网络复测', detail: '切换手机热点后重新访问问题域名' },
        ],
      }),
      card({
        id: 'socket-peer-candidate-action',
        category: 'connect',
        severity: 'warning',
        confidence: 'high',
        title: 'socket peer 候选 IP',
        conclusion: '当前只发现 socket peer 候选，没有失败错误码或请求锚点',
        evidence: [
          { label: 'socket peer', value: '203.0.113.10:443', source: 'netlog' },
        ],
        actions: [
          { role: 'it', title: '封禁候选 IP', detail: '把 socket peer 候选当作根因处理' },
        ],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    const itActions = result.actionPlan.find(group => group.role === 'it')?.actions || [];
    expect(userActions.some(action => action.title === '切换网络复测')).toBe(true);
    expect(userActions.some(action => action.title.includes('连接') || action.detail.includes('-101'))).toBe(true);
    expect(itActions.some(action => action.title === '封禁候选 IP')).toBe(false);
    expect(userActions.some(action => action.title === '切换网络对比连接')).toBe(true);
  });

  it('根据 NetLog 错误码保留 DNS 对照、工区路径和安全软件排查经验', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'multi-error-card',
        category: 'connect',
        severity: 'critical',
        confidence: 'high',
        title: '多个网络错误',
        conclusion: '请求失败，错误码包括 -105、-101、-173',
        evidence: [
          { label: '错误码', value: '-105', source: 'netlog' },
          { label: '错误码', value: '-101', source: 'netlog' },
          { label: '错误码', value: '-173', source: 'netlog' },
          { label: '问题域名', value: 'api.example.com', source: 'netlog' },
        ],
        actions: [
          { role: 'user', title: '重新采集 HAR + NetLog', detail: '重新采集文件用于诊断' },
        ],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    const itActions = result.actionPlan.find(group => group.role === 'it')?.actions || [];
    const dnsAction = userActions.find(action => action.title === '检查 DNS 配置和解析结果');
    const networkAction = userActions.find(action => action.title === '切换网络验证路径相关性');
    const securityAction = itActions.find(action => action.title === '检查安全软件、防火墙白名单和重置日志');
    expect(dnsAction?.detail).toContain('223.5.5.5');
    expect(dnsAction?.detail).toContain('223.6.6.6');
    expect(dnsAction?.detail).toContain('119.29.29.29');
    expect(dnsAction?.detail).toContain('180.76.76.76');
    expect(dnsAction?.detail).toContain('测试后恢复');
    expect(userActions.some(action => action.title === '查看重置前后的 source chain')).toBe(true);
    expect(networkAction?.detail).toContain('工区网络');
    expect(networkAction?.detail).toContain('不能直接确认');
    expect(securityAction?.detail).toContain('深信服');
    expect(securityAction?.detail).toContain('火绒');
    expect(securityAction?.detail).toContain('白名单');
    expect(securityAction?.detail).toContain('不代表已确认拦截');
    expect(securityAction?.risk).toBe('needs-approval');
    expect(userActions.some(action => action.title === '确认 WebSocket / 协议升级链路')).toBe(true);
    expect(userActions.some(action => action.title.includes('重新采集'))).toBe(false);
    expect(userActions.findIndex(action => action.title === '确认 WebSocket / 协议升级链路'))
      .toBeGreaterThan(userActions.findIndex(action => action.title === '检查 DNS 配置和解析结果'));
    expect(userActions.findIndex(action => action.title === '确认 WebSocket / 协议升级链路'))
      .toBeGreaterThan(userActions.findIndex(action => action.title === '切换网络验证路径相关性'));
  });

  it('同请求的代理证据保留具体异常与受控验证动作', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'netlog-proxy-request-27',
        category: 'proxy',
        severity: 'critical',
        confidence: 'high',
        title: '请求记录代理路径失败',
        conclusion: '该请求选择代理并记录 ERR_PROXY_CONNECTION_FAILED',
        relatedRequestIds: [27],
        evidence: [
          { label: '请求 URL', value: 'https://example.test/api', source: 'netlog', requestIds: [27] },
          { label: '代理选择', value: 'PROXY proxy.example.test:8080', source: 'netlog', eventIds: ['35'] },
          { label: '错误码', value: 'ERR_PROXY_CONNECTION_FAILED (-130)', source: 'netlog', requestIds: [27] },
        ],
        actions: [{ role: 'user', title: '关闭自用代理后重试同一目标', detail: '仅对自己管理且允许关闭的代理执行，并恢复原设置。', risk: 'needs-approval' }],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    expect(userActions.some(action => action.title === '临时关闭代理/VPN后重试')).toBe(false);
    expect(result.headline[0]).toMatchObject({
      kind: 'symptom-only',
      primaryAction: { title: '关闭自用代理后重试同一目标', risk: 'needs-approval' },
    });
  });

  it('keeps the request-level proxy conclusion in place of a duplicate single-request error', () => {
    const generic = card({
      id: 'netlog-5', category: 'proxy', title: 'ERR_PROXY_CONNECTION_FAILED (-130)',
      scope: { type: 'single-request', summary: '影响 1 个请求', affectedRequestCount: 1 },
      relatedRequestIds: [8],
    });
    const scoped = card({
      ...generic, id: 'netlog-proxy-request-8', title: '请求记录代理路径失败',
      evidence: [{ label: '请求终态错误', value: 'ERR_PROXY_CONNECTION_FAILED (-130)', source: 'netlog', requestIds: [8] }],
    });
    const other = card({ ...generic, id: 'netlog-6', relatedRequestIds: [9] });
    const result = buildFinalDiagnosisSummary(summary([generic, scoped, other]), 'netlog');
    const displayed = getNetlogFindings(result).flatMap(finding => finding.relatedCardIds);
    expect(displayed).toEqual(expect.arrayContaining([scoped.id, other.id]));
    expect(displayed).not.toContain(generic.id);
    expect(result.expertCards).toContainEqual(expect.objectContaining({ id: generic.id }));
  });

  it('缺失信息包含常规网络排查信息收集项', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'info-collection-card',
        category: 'connect',
        severity: 'warning',
        confidence: 'medium',
        title: '网络连接异常',
        conclusion: '请求失败，错误码 -100',
        evidence: [{ label: '错误码', value: '-100', source: 'netlog' }],
        actions: [],
      }),
    ]), 'netlog');

    const commonInfo = result.missingInfo.find(item => item.id === 'common-network-info');
    expect(commonInfo?.recommendation).toContain('客户端 IP / DNS 出口');
    expect(commonInfo?.recommendation).toContain('DNS / IP 连通性 / 丢包率 / 路由信息');
    expect(commonInfo?.recommendation).toContain('上网方式和环境信息');
    expect(commonInfo?.detailGroups?.[0].items[0]).toContain('使用组织批准的工具获取出口信息');
    expect(commonInfo?.detailGroups?.[1].title).toBe('打不开或请求慢的 URL 如何获取');
    expect(commonInfo?.detailGroups?.[1].items.join(' ')).toContain('URL 的域名');
    expect(commonInfo?.detailGroups?.[2].items.join(' ')).toContain('nslookup [问题域名]');
    expect(commonInfo?.detailGroups?.[2].items.join(' ')).toContain('traceroute [问题域名]');
    expect(commonInfo?.detailGroups?.[2].items.join(' ')).toContain('不响应 ICMP 不等于业务端口不可达');
    expect(commonInfo?.detailGroups?.[3].title).toBe('Wireshark 抓包文件');
    expect(commonInfo?.detailGroups?.[3].items.join(' ')).toContain('.pcapng');
  });

  it('证书错误 -202 输出用户、IT 和服务端证书排查行动', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'cert-202-card',
        category: 'tls',
        severity: 'critical',
        confidence: 'high',
        title: '证书颁发机构不受信任',
        conclusion: '请求失败，错误码 -202',
        evidence: [
          { label: '错误码', value: '-202', source: 'netlog' },
          { label: '问题域名', value: 'api.example.com', source: 'netlog' },
        ],
        actions: [],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    const itActions = result.actionPlan.find(group => group.role === 'it')?.actions || [];
    const backendActions = result.actionPlan.find(group => group.role === 'backend')?.actions || [];
    expect(userActions.some(action => action.title === '切换网络对比证书链')).toBe(true);
    expect(userActions.some(action => action.title === '查看证书颁发者和证书链')).toBe(true);
    expect(itActions.some(action => action.title === '检查 HTTPS 解密和企业根证书策略')).toBe(true);
    expect(backendActions.some(action => action.title === '核验服务端证书链和 CA 信任')).toBe(true);
  });

  it('DNS resolver 错误 -803 使用 DNS 分类兜底行动', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'dns-803-card',
        category: 'dns',
        severity: 'warning',
        confidence: 'high',
        title: 'DNS 查询超时',
        conclusion: '请求失败，错误码 -803',
        evidence: [
          { label: '错误码', value: '-803', source: 'netlog' },
          { label: '问题域名', value: 'api.example.com', source: 'netlog' },
        ],
        actions: [],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    const itActions = result.actionPlan.find(group => group.role === 'it')?.actions || [];
    expect(userActions.some(action => action.title === '检查 DNS 解析链路')).toBe(true);
    expect(itActions.some(action => action.title === '检查 DNS 服务器和解析策略')).toBe(true);
  });

  it('HTTP2/QUIC 协议错误输出协议链路排查行动', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'protocol-card',
        category: 'protocol',
        severity: 'warning',
        confidence: 'high',
        title: '协议错误',
        conclusion: '请求失败，错误码 -352、-356',
        evidence: [
          { label: '错误码', value: '-352', source: 'netlog' },
          { label: '错误码', value: '-356', source: 'netlog' },
        ],
        actions: [],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    const itActions = result.actionPlan.find(group => group.role === 'it')?.actions || [];
    expect(userActions.some(action => action.title === '核对协议错误和回退结果')).toBe(true);
    expect(itActions.some(action => action.title === '核对端点与中间设备协议日志')).toBe(true);
  });

  it('阻止类错误 -138 输出安全策略排查行动', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'blocked-card',
        category: 'security',
        severity: 'critical',
        confidence: 'high',
        title: '网络访问被拒绝',
        conclusion: '请求失败，错误码 -138',
        evidence: [
          { label: '错误码', value: '-138', source: 'netlog' },
          { label: '问题域名', value: 'api.example.com', source: 'netlog' },
        ],
        actions: [],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    const itActions = result.actionPlan.find(group => group.role === 'it')?.actions || [];
    expect(userActions.some(action => action.title === '检查浏览器插件、安全策略或本机拦截')).toBe(true);
    expect(itActions.some(action => action.title === '核对管理员访问控制策略')).toBe(true);
  });

  it('缓存类错误 -400 输出缓存排查行动', () => {
    const result = buildFinalDiagnosisSummary(summary([
      card({
        id: 'cache-card',
        category: 'cache',
        severity: 'warning',
        confidence: 'medium',
        title: '缓存未命中',
        conclusion: '请求失败，错误码 -400',
        evidence: [{ label: '错误码', value: '-400', source: 'netlog' }],
        actions: [],
      }),
    ]), 'netlog');

    const userActions = result.actionPlan.find(group => group.role === 'user')?.actions || [];
    const frontendActions = result.actionPlan.find(group => group.role === 'frontend')?.actions || [];
    expect(userActions.some(action => action.title === '清理浏览器缓存后重试')).toBe(true);
    expect(frontendActions.some(action => action.title === '检查缓存策略和资源更新')).toBe(true);
  });
});
