import { formatNetlogWallTime } from '../../utils/netlogTime';
import {
  getNetErrorDescription,
  isHttp2Goaway,
  isHttp2GoawayRecv,
} from './constants';
import type {
  AnalysisResult,
  DiagnosisIssue,
  ParsedEvent,
  ProxyInfo,
  SslIssue,
} from './parser';
import { isRequestFailureNetError, readRequestNetError } from './requestNetError';

export function buildConnectionFailureIssue(
  failure: AnalysisResult['connectionFailures'][number],
  timeTickOffset?: number,
): DiagnosisIssue {
  const description = getNetErrorDescription(failure.error);
  return {
    severity: 'error',
    category: '连接失败',
    message: `请求失败: ${failure.url}`,
    detail: `错误码: ${failure.error} (${description})\n时间: ${formatNetlogWallTime(failure.time, timeTickOffset)}`,
    time: failure.time,
  };
}

export function buildSslDiagnosticIssue(issue: SslIssue): DiagnosisIssue {
  const categoryLabels: Record<SslIssue['category'], string> = {
    cert: '证书错误',
    timeout: 'TLS/SSL 握手超时',
    protocol: 'TLS/SSL 协议错误',
    connection: 'TLS/SSL 连接错误',
    other: 'TLS/SSL 错误',
  };
  const label = categoryLabels[issue.category];
  return {
    severity: 'error',
    category: 'SSL/TLS',
    message: `${label}: ${issue.host}`,
    detail: `错误码: ${issue.error} (${getNetErrorDescription(issue.error)})\n事件: ${issue.event.typeName}\n分类: ${label}`,
    time: issue.event.time,
  };
}

export function buildNetworkErrorIssues(
  errorSources: Record<string, number>,
): DiagnosisIssue[] {
  const issues: DiagnosisIssue[] = [];
  for (const [rawCode, count] of Object.entries(errorSources)) {
    const code = readRequestNetError(rawCode);
    if (code !== undefined && isRequestFailureNetError(code) && Number.isSafeInteger(count) && count > 0) {
      issues.push({
        severity: 'error' as const,
        category: '网络错误',
        message: `${getNetErrorDescription(code)} (错误事件 ${count} 次)`,
        detail: `错误码: ${rawCode}\n这是事件计数，可能包含重试或中间失败；请求最终结果须复核 REQUEST_ALIVE END。`,
        time: 0,
      });
    }
  }
  return issues;
}

export function buildHttp2GoawayIssue(event: ParsedEvent): DiagnosisIssue | null {
  if (!isHttp2Goaway(event)) return null;
  return {
    severity: 'warning',
    category: 'HTTP/2',
    message: `HTTP/2 ${isHttp2GoawayRecv(event) ? '接收' : '发送'} GOAWAY 帧`,
    detail: `Last Stream ID: ${event.params.last_stream_id}, Error: ${event.params.error_code || event.params.status}`,
    time: event.time,
  };
}

export function buildQuicEventIssue(event: ParsedEvent): DiagnosisIssue | null {
  const error = event.params.error_code || event.params.net_error;
  if (!error) return null;
  return {
    severity: 'error',
    category: 'QUIC',
    message: `QUIC 连接错误: ${error}`,
    detail: JSON.stringify(event.params, null, 2),
    time: event.time,
  };
}

export function buildHttp2GoawaySummary(
  count: number,
  firstTime: number,
): DiagnosisIssue | null {
  if (count === 0) return null;
  return {
    severity: 'warning',
    category: 'HTTP/2',
    message: `检测到 ${count} 个 HTTP/2 GOAWAY 帧`,
    detail: '记录到 HTTP/2 GOAWAY，可能是本端发送或从对端接收；需结合方向、错误码、last_stream_id 与请求重试结果判断影响。',
    time: firstTime,
  };
}

export function buildProxySummary(
  proxyInfo: ProxyInfo,
  proxyEventCount: number,
  firstProxyEventTime: number,
): DiagnosisIssue | null {
  if (proxyInfo.hasProxy && proxyInfo.proxyList.length > 0) {
    let detail = `代理模式: ${proxyInfo.proxyType || '未知'}\n`;
    detail += `代理服务器: ${proxyInfo.proxyList.join(', ')}\n`;
    if (proxyInfo.pacUrl) detail += `PAC 地址: ${proxyInfo.pacUrl}\n`;
    const bypassList = proxyInfo.proxySettings?.bypass_list;
    if (Array.isArray(bypassList) && bypassList.length > 0) {
      detail += `\nBypass 列表 (${bypassList.length} 项):\n`;
      detail += bypassList.map((item: string) => `  - ${item}`).join('\n');
    }
    if (proxyInfo.vpnHints.length > 0) {
      detail += '\nVPN 检测线索:\n';
      detail += proxyInfo.vpnHints.map(hint => `  - ${hint}`).join('\n');
    }
    return {
      severity: 'warning',
      category: '代理',
      message: `检测到代理配置: ${proxyInfo.proxyList.join(', ')}`,
      detail,
      time: firstProxyEventTime,
    };
  }
  if (proxyEventCount > 0) {
    return {
      severity: 'info',
      category: '代理',
      message: '代理配置证据不足',
      detail: '采集到代理相关事件，但未提取到有效配置；这不能证明所有请求均为直连。',
      time: firstProxyEventTime,
    };
  }
  return null;
}

export function buildCleanAssessmentIssue(): DiagnosisIssue {
  return {
    severity: 'info',
    category: '总体评估',
    message: '未检测到明显网络问题',
    detail: '当前规则未生成明显故障线索；这不证明所有请求成功、网络正常或故障已经恢复，请结合采集质量与请求终态复核。',
    time: 0,
  };
}
