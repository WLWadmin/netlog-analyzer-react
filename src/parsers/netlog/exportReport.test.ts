import { exportReport } from './diagnosis';
import type { AnalysisResult, URLRequest } from './parser';

function request(overrides: Partial<URLRequest>): URLRequest {
  return {
    id: 1,
    url: 'https://api.example.com/data',
    method: 'GET',
    startTime: 0,
    endTime: 10,
    duration: 10,
    status: 'error',
    statusCode: 0,
    events: [],
    timeline: {},
    resolvedIp: null,
    remoteIp: null,
    ...overrides,
  };
}

function result(overrides: Partial<AnalysisResult> = {}): AnalysisResult {
  return {
    totalEvents: 10,
    uniqueSources: 2,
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
    timeRange: { start: 0, end: 10 },
    protocols: {},
    hosts: {},
    dnsServers: [],
    dnsRecords: [],
    errorSources: {},
    certIssues: [],
    sslIssues: [],
    connectionFailures: [],
    stalledRequests: [],
    slowRequests: [],
    cacheEvents: [],
    networkChanges: [],
    proxyInfo: {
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
    },
    failedDomains: [],
    systemInfo: { os: null, browser: null, netLogVersion: null, commandLine: null },
    ...overrides,
  };
}

describe('exportReport', () => {
  it('导出报告顶部优先给小白用户原因和处理动作', () => {
    const report = exportReport(result({
      failedDomains: [{
        domain: 'api.example.com',
        urls: ['https://api.example.com/data'],
        errors: [{ code: -105, desc: 'ERR_NAME_NOT_RESOLVED', time: 1 }],
        errorCodes: [-105],
        ips: [],
        resolvedIp: null,
        remoteIp: null,
        count: 1,
        firstTime: 1,
        lastTime: 1,
      }],
      errorSources: { '-105': 1 },
    }));
    const firstLines = report.split('\n').slice(0, 20).join('\n');

    expect(firstLines).toContain('## 先看这里');
    expect(firstLines).toContain('可能原因');
    expect(firstLines).toContain('你现在该做什么');
  });

  it('不再导出冗长错误列表和警告列表', () => {
    const report = exportReport(result({
      errors: [{ severity: 'error', category: 'DNS', message: 'DNS 错误', detail: '这是非常长的底层错误详情'.repeat(20), time: 1 }],
      warnings: [{ severity: 'warning', category: '代理', message: '代理警告', detail: '这是非常长的警告详情'.repeat(20), time: 2 }],
    }));

    expect(report).not.toContain('## 错误列表');
    expect(report).not.toContain('## 警告列表');
    expect(report).not.toContain('这是非常长的底层错误详情');
    expect(report).not.toContain('这是非常长的警告详情');
  });

  it('受影响域名会去重并只输出域名', () => {
    const apiReq = request({ url: 'https://api.example.com/data?a=1', error: -105 });
    const duplicateApiReq = request({ id: 2, url: 'https://api.example.com/data?a=2', error: -118 });
    const cdnReq = request({ id: 3, url: 'https://cdn.example.com/static.js', duration: 5000, statusCode: 200 });
    const report = exportReport(result({
      urlRequests: [apiReq, duplicateApiReq, cdnReq],
      slowRequests: [cdnReq],
      connectionFailures: [
        { url: 'https://api.example.com/data?a=3', error: -105, time: 1 },
      ],
      failedDomains: [{
        domain: 'api.example.com',
        urls: ['https://api.example.com/data?a=4'],
        errors: [{ code: -105, desc: 'ERR_NAME_NOT_RESOLVED', time: 1 }],
        errorCodes: [-105],
        ips: [],
        resolvedIp: null,
        remoteIp: null,
        count: 3,
        firstTime: 1,
        lastTime: 3,
      }],
    }));

    expect((report.match(/api\.example\.com/g) || []).length).toBe(1);
    expect(report).toContain('- cdn.example.com');
    expect(report).not.toContain('data?a=');
  });

  it('只有 DNS server 地址、没有 DNS 错误时只作为背景', () => {
    const report = exportReport(result({
      dnsServers: ['8.8.8.8'],
    }));

    expect(report).toContain('NetLog 记录到 DNS server：8.8.8.8；地址本身不等于故障');
    expect(report).not.toContain('## DNS 建议');
    expect(report).not.toContain('223.5.5.5');
    expect(report).not.toContain('119.29.29.29');
  });

  it('DNS 错误保留国内公共解析器对照、回退和证据边界', () => {
    const report = exportReport(result({
      dnsServers: ['8.8.8.8'],
      failedDomains: [{
        domain: 'api.example.com',
        urls: ['https://api.example.com/data'],
        errors: [{ code: -105, desc: 'ERR_NAME_NOT_RESOLVED', time: 1 }],
        errorCodes: [-105],
        ips: [],
        resolvedIp: null,
        remoteIp: null,
        count: 1,
        firstTime: 1,
        lastTime: 1,
      }],
      errorSources: { '-105': 1 },
    }));

    expect(report).toContain('NetLog 记录到 DNS server：8.8.8.8；地址本身不等于故障');
    expect(report).toContain('不要仅凭 DNS server 地址或地域直接修改系统 DNS');
    expect(report).toContain('223.5.5.5');
    expect(report).toContain('223.6.6.6');
    expect(report).toContain('119.29.29.29');
    expect(report).toContain('180.76.76.76');
    expect(report).toContain('测试后恢复');
    expect(report).toContain('首轮不默认选择 8.8.8.8、114.114.114.114');
    expect(report).toContain('不能单独证明唯一根因');
    expect(report).not.toMatch(/(?:推荐|首选|优先使用).*(?:8\.8\.8\.8|114\.114\.114\.114)/);
  });

  it('-101 导出保留安全软件、白名单和工区网络排查动作', () => {
    const report = exportReport(result({
      connectionFailures: [{ url: 'https://api.example.com/data', error: -101, time: 1 }],
      failedDomains: [{
        domain: 'api.example.com',
        urls: ['https://api.example.com/data'],
        errors: [{ code: -101, desc: 'ERR_CONNECTION_RESET', time: 1 }],
        errorCodes: [-101],
        ips: [],
        resolvedIp: null,
        remoteIp: null,
        count: 1,
        firstTime: 1,
        lastTime: 1,
      }],
      errorSources: { '-101': 1 },
    }));

    expect(report).toContain('深信服');
    expect(report).toContain('火绒');
    expect(report).toContain('白名单');
    expect(report).toContain('不代表已确认拦截');
    expect(report).toContain('优先检查工区网络路径');
    expect(report).not.toMatch(/深信服(?:导致|已拦截)|火绒(?:导致|已拦截)/);
  });

  it('传入 IP 查询结论时导出 IP 归属结论和处理建议', () => {
    const report = exportReport(result(), {
      ipRoutingConclusions: [
        {
          level: 'warning',
          title: '检测到跨境访问线索',
          detail: 'SIP 位于境外，可能经过跨境链路。',
          evidence: ['SIP：203.0.113.10'],
          nextAction: '确认是否使用代理或海外出口。',
        },
        {
          level: 'info',
          title: '客户端出口线索与服务端目标运营商不同',
          detail: 'CIP 侧运营商为中国移动，SIP 侧运营商为中国电信。',
          evidence: ['CIP：中国移动：183.205.137.81', 'SIP：中国电信：171.8.194.33'],
          nextAction: '结合同运营商线路验证。',
        },
      ],
    });

    expect(report).toContain('## IP 归属结论');
    expect(report).toContain('检测到跨境访问线索');
    expect(report).toContain('记录复现时的 VPN / 代理状态、出口、目标 IP 和请求结果');
    expect(report).toContain('确认该地域/线路是否符合 CDN 或业务调度预期');
    expect(report).toContain('客户端出口线索与服务端目标运营商不同');
    expect(report).toContain('运营商不同只作为路径线索');
    expect(report).not.toContain('配置同运营商网络线路');
  });

  it('只有代理配置和协议状态时不导出失败域名或连接失败结论', () => {
    const report = exportReport(result({
      totalEvents: 100,
      urlRequests: [
        request({ id: 1, url: 'https://api.example.com/data', status: 'success', statusCode: 200, duration: 120 }),
      ],
      protocols: { 'HTTP/1.1': 1 },
      proxyEvents: [{
        time: 1,
        type: 1,
        typeName: 'PROXY_CONFIG_CHANGED',
        source: { id: 10, type: 1, typeName: 'PROXY_CONFIG' },
        phase: 0,
        phaseName: 'NONE',
        params: { proxy_server: 'proxy.example.com:8080' },
      }],
      proxyInfo: {
        hasProxy: true,
        proxyType: 'pac_script',
        proxySettings: null,
        effectiveProxy: null,
        originalProxy: null,
        pacUrl: null,
        proxyList: ['PROXY proxy.example.com:8080'],
        proxyFallback: null,
        isVPN: false,
        vpnHints: [],
      },
    }));

    expect(report).toContain('检测到代理配置');
    expect(report).not.toContain('发现 1 个失败域名');
    expect(report).not.toContain('发现 1 条连接失败记录');
    expect(report).not.toContain('## 受影响域名');
    expect(report).not.toMatch(/关闭(?:代理| VPN)|代理开关对比|直连\/代理对照/);
  });
});
