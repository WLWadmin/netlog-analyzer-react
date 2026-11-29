import { COMMAND_LIBRARY } from './commandLibrary';
import type { DiagnosticCategory } from './types';
import { normalizeIp } from '../ipEvidence/ipNormalize';

export type VerificationOS = 'windows' | 'macos' | 'linux';
export interface ManualCommand {
  id: string;
  title: string;
  command: string;
  expected: string;
  risk: string;
  rollback: string;
  approval: boolean;
  prerequisite: string;
}
export interface ManualResult {
  status: 'observed' | 'inconclusive' | 'skipped';
  signal: 'dns-answer' | 'dns-error' | 'http-response' | 'command-error' | 'none';
  facts: string;
  limitation: string;
  nextStep?: string;
  nextCommandId?: string;
}
export interface ManualRecord extends ManualResult {
  id: string;
  os: VerificationOS;
  target: string;
  feedback?: 'improved' | 'unchanged' | 'worse';
}

export const TERMINAL_GUIDE: Record<VerificationOS, string> = {
  windows: '打开开始菜单，搜索 PowerShell 并打开；粘贴命令后按 Enter。curl.exe 可避免 PowerShell 的 curl 别名。',
  macos: '打开“应用程序 → 实用工具 → 终端”，粘贴命令后按 Return。',
  linux: '从应用菜单打开终端，粘贴命令后按 Enter。',
};

export function detectVerificationOS(platform: string): VerificationOS {
  return /mac/i.test(platform) ? 'macos' : /linux/i.test(platform) ? 'linux' : 'windows';
}

/** Extract only the host from an evidence URL; never carry credentials or query strings into commands. */
export function manualTargetFromUrl(value: string): string | undefined {
  try { return validateManualTarget(new URL(value).hostname); } catch { return undefined; }
}

/** A missing target still permits a read-only, local check without inventing an affected domain. */
export function buildLocalNetworkCommand(os: VerificationOS): ManualCommand {
  return {
    id: 'local-dns-config',
    title: '查看本机 DNS 配置',
    command: os === 'windows' ? 'ipconfig /all' : os === 'macos' ? 'scutil --dns' : 'cat /etc/resolv.conf',
    expected: '保留解析器配置，结合完整浏览器采集交给 IT 复核；配置本身不能确认根因。',
    risk: '只读取本机配置，不修改设置，不向外部目标发送请求。',
    rollback: '无需还原设置；终端按 Ctrl+C 停止查看。',
    approval: false,
    prerequisite: '使用当前设备的本机终端；保留配置供 IT 复核。',
  };
}

/** Strict host-only input; never interpolate evidence URLs or arbitrary shell text. */
export function validateManualTarget(value: string): string | undefined {
  const host = value.trim().toLowerCase();
  if (host.length > 253 || !host.includes('.') || !/^[a-z0-9.-]+$/.test(host)) return undefined;
  if (!host.split('.').every(part => part.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))) return undefined;
  if (/^[\d.]+$/.test(host) && !normalizeIp(host)) return undefined;
  return host;
}

export function manualCommandIds(category: DiagnosticCategory, os: VerificationOS): string[] {
  if (category === 'quality') return [];
  const base = category === 'dns' ? ['dns-lookup', 'http-curl', 'dns-lookup-reference', ...(os === 'windows' ? [] : ['dns-dig'])]
    : category === 'tls' ? ['http-curl', 'dns-lookup', 'tls-check']
    : category === 'connect' ? ['dns-lookup', 'http-curl', 'conn-tcp443', 'conn-ping', os === 'windows' ? 'conn-tracert' : 'conn-traceroute']
    : category === 'proxy' ? ['http-curl', 'dns-lookup', 'proxy-bypass']
    : ['http-curl', 'dns-lookup', 'conn-ping'];
  return category === 'dns' && os !== 'linux'
    ? [...base, os === 'windows' ? 'dns-flush-win' : 'dns-flush-mac'] : base;
}

export function buildManualCommand(id: string, os: VerificationOS, value: string): ManualCommand | undefined {
  const target = validateManualTarget(value);
  const template = COMMAND_LIBRARY.find(item => item.id === id);
  if (!target || !template) return undefined;
  const curl = os === 'windows' ? 'curl.exe' : 'curl';
  const sink = os === 'windows' ? 'NUL' : '/dev/null';
  // HEAD only: no response body, credentials, cookies, redirects or TLS bypass.
  const http = `${curl} --head --silent --show-error --connect-timeout 5 --max-time 15 -o ${sink} -w "HTTP %{http_code} | Time: %{time_total}s | DNS: %{time_namelookup}s | Connect: %{time_connect}s | TLS: %{time_appconnect}s | TTFB: %{time_starttransfer}s" https://${target}/`;
  const commands: Record<string, string> = {
    'dns-lookup': template.command.replace('example.com', target),
    'dns-lookup-reference': `nslookup ${target} 223.5.5.5`,
    'http-curl': http,
    'conn-ping': `ping ${os === 'windows' ? '-n' : '-c'} 4 ${target}`,
    'conn-tcp443': os === 'windows' ? `Test-NetConnection -ComputerName ${target} -Port 443` : `nc -z -v -w 5 ${target} 443`,
    'dns-dig': os !== 'windows' ? `dig +time=3 +tries=1 ${target}` : '',
    'conn-traceroute': os !== 'windows' ? `traceroute -m 20 -w 1 -q 1 ${target}` : '',
    'conn-tracert': os === 'windows' ? `tracert -d -h 20 -w 1000 ${target}` : '',
    'tls-check': `openssl s_client -connect ${target}:443 -servername ${target} -verify_return_error`,
    'proxy-bypass': http.replace('--head', '--noproxy "*" --head'),
    'dns-flush-win': os === 'windows' ? template.command : '',
    'dns-flush-mac': os === 'macos' ? template.command : '',
  };
  if (!commands[id]) return undefined;
  const flush = id.startsWith('dns-flush');
  const approval = flush || id === 'proxy-bypass' || id === 'dns-lookup-reference';
  const httpCheck = id === 'http-curl' || id === 'proxy-bypass';
  const tool = id === 'tls-check' ? 'OpenSSL' : httpCheck ? curl : id === 'conn-ping' ? 'ping'
    : id === 'conn-tcp443' ? (os === 'windows' ? 'Test-NetConnection' : 'nc')
    : id === 'dns-dig' ? 'dig' : id === 'conn-traceroute' ? 'traceroute' : id === 'conn-tracert' ? 'tracert' : 'nslookup';
  return {
    id, title: template.title, command: commands[id],
    expected: httpCheck ? '记录实际 HTTP 状态及五项时间；2xx、3xx、4xx、5xx 分别复核，收到响应不等于页面恢复。HEAD 不读取原请求正文，也不跟随重定向。'
      : flush ? '核对系统结束状态；无输出不能自动确认成功或恢复。' : template.expectedResult,
    approval,
    prerequisite: flush ? '先采集证据、记录原配置并获得组织许可；具备管理员权限。'
      : `本机需已有 ${tool}；若工具不可用，请选择其他已有工具或转交 IT，不自动安装。只检查获准的目标。`,
    risk: flush ? 'L3：管理员操作，会清除系统 DNS 缓存并影响后续解析；先采集证据并记录原配置，取得组织许可。'
      : id === 'dns-lookup-reference' ? 'L2：需组织许可；公共解析器会收到目标域名，不修改系统 DNS 设置。'
      : id === 'proxy-bypass' ? 'L2：需组织许可；仅本次请求绕过代理，改变请求路径，不修改原代理配置。'
      : 'L1：不修改配置，但会向解析器或目标发送查询/请求；只验证获准的目标。',
    rollback: flush ? '原缓存条目无法恢复；保持原配置，重新查询重建缓存；若变差立即停止并转交 IT。'
      : '不修改系统配置；终端按 Ctrl+C 停止，后续仍使用原网络和代理。',
  };
}

const LIMITATION = '仅代表本次终端检查；不等于浏览器路径、页面恢复或根因，也不改变诊断置信度。';
const insufficient = (facts: string): ManualResult => ({ status: 'inconclusive', signal: 'none', facts, limitation: LIMITATION });

export type ManualOutputKind = 'nslookup' | 'dig' | 'trace-unix' | 'trace-windows' | 'http' | 'tcp-windows' | 'unknown';

/** Suggest a command family only when one recognizable single output is present. */
function outputFamilyMatches(output: string): Array<{ kind: ManualOutputKind; count: number }> {
  const patterns: Array<[ManualOutputKind, RegExp]> = [
    ['dig', /^;;\s*->>HEADER<<-/gmi],
    ['trace-unix', /^traceroute to\s+/gmi],
    ['trace-windows', /^Tracing route to\s+/gmi],
    ['http', /(?:\bHTTP \d{3} \||curl:\s*\(\d+\))/gi],
    ['tcp-windows', /^\s*TcpTestSucceeded\s*:/gmi],
    ['nslookup', /^\s*(?:Server|服务器)\s*:|^\s*(?:Name|名称|名字)\s*:|^\s*\S+\s+canonical name\s*=/gmi],
  ];
  return patterns.map(([kind, pattern]) => ({ kind, count: [...output.matchAll(pattern)].length })).filter(item => item.count);
}

export function detectManualOutputKind(output: string): ManualOutputKind {
  if (!output.trim() || output.length > 16000 || /截断|truncated|\.\.\./i.test(output)) return 'unknown';
  const matches = outputFamilyMatches(output);
  if (matches.length !== 1) return 'unknown';
  const { kind, count } = matches[0];
  if (kind !== 'nslookup' && count > 1) {
    // curl's error and HTTP 000 can belong to one failed execution; leave ambiguous output unsuggested.
    return 'unknown';
  }
  if (kind === 'nslookup' && (output.match(/^\s*(?:Server|服务器)\s*:/gmi) || []).length > 1) return 'unknown';
  return kind;
}

function normalizeAnswerIp(token: string): string | undefined {
  const address = normalizeIp(token);
  if (!address) return undefined;
  if (!address.includes(':')) return /^[\d.]+$/.test(token) ? address : undefined;
  try { return new URL('https://[' + address + ']').hostname.slice(1, -1); }
  catch { return undefined; }
}

/** RFC 1034 section 3.6.2: follow explicit CNAME links, not hostname similarity. */
function nslookupAnswer(output: string, target: string) {
  const host = (value: string) => value.replace(/\.$/, '').toLowerCase();
  const edges = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    const destinations = edges.get(from) || new Set<string>();
    destinations.add(to);
    edges.set(from, destinations);
  };
  const names = new Set<string>();
  const answerNames = new Set<string>();
  const answerAddresses = new Set<string>();
  let currentName: string | undefined;
  let aliases = false;
  let addresses = false;
  let listedAliases = false;
  for (const line of output.split(/\r?\n/)) {
    const cname = line.match(/^\s*(\S+)\s+canonical name\s*=\s*(\S+)\s*$/i);
    if (cname) {
      const from = host(cname[1]); const to = host(cname[2]);
      names.add(from); names.add(to); addEdge(from, to);
      aliases = false; addresses = false; continue;
    }
    const name = line.match(/^\s*(?:Name|名称|名字)\s*:\s*(\S+)/i);
    if (name) { currentName = host(name[1]); names.add(currentName); aliases = false; addresses = false; continue; }
    const alias = line.match(/^\s*(?:Aliases|别名)\s*:\s*(.*)$/i);
    if (alias && currentName) {
      aliases = true; addresses = false; listedAliases = true;
      for (const item of alias[1].trim().split(/\s+/).filter(Boolean)) { names.add(host(item)); addEdge(host(item), currentName); }
      continue;
    }
    const address = line.match(/^\s*(?:Address(?:es)?|地址)\s*:\s*(.*)$/i);
    if (address) {
      aliases = false; addresses = Boolean(currentName);
      const value = normalizeAnswerIp(address[1].trim());
      if (currentName && value) { answerNames.add(currentName); answerAddresses.add(value); }
      continue;
    }
    const continuation = line.match(/^\s+(\S+)\s*$/);
    const ip = continuation && addresses ? normalizeAnswerIp(continuation[1]) : undefined;
    if (continuation && currentName && aliases) { names.add(host(continuation[1])); addEdge(host(continuation[1]), currentName); }
    else if (currentName && ip) { answerNames.add(currentName); answerAddresses.add(ip); }
    else { aliases = false; addresses = false; }
  }
  const depth = new Map([[host(target), 0]]);
  const pending = [host(target)];
  for (const from of pending) {
    for (const next of edges.get(from) || []) {
      if (!depth.has(next)) { depth.set(next, (depth.get(from) ?? 0) + 1); pending.push(next); }
    }
  }
  const answerDepths = [...answerNames].flatMap(name => depth.has(name) ? [depth.get(name) ?? 0] : []);
  const ipv6 = [...answerAddresses].filter(address => address.includes(':')).length;
  return { answer: answerDepths.length > 0, mismatch: [...names].some(name => !depth.has(name)),
    ipv4: answerAddresses.size - ipv6, ipv6, addressCount: answerAddresses.size,
    cnameDepth: listedAliases ? 0 : Math.max(0, ...answerDepths), listedAliases };
}

/** Retain only controlled interpretations: pasted text never enters records or exports. */
export function interpretManualOutput(id: string, os: VerificationOS, target: string, output: string): ManualResult {
  if (!buildManualCommand(id, os, target)) return insufficient('目标或平台模板不匹配。');
  if (!output.trim() || output.length > 16000 || /截断|truncated|\.\.\./i.test(output)) return insufficient('输出为空、过长或可能不完整；请记录完整结束结果。');
  if (outputFamilyMatches(output).length > 1) return insufficient('输出包含不同工具的混合结果，请只粘贴当前命令的一次完整结果。');
  if (/command not found|not recognized|无法将.+识别|不是内部或外部命令/i.test(output)) return insufficient('工具不可用；请转交 IT 或选择其他已安装工具。');
  if (id.startsWith('dns-lookup')) {
    const resolverBlocks = (output.match(/^\s*(?:Server|服务器)\s*:/gm) || []).length;
    if (resolverBlocks > 1) return insufficient('输出包含多次 DNS 查询；请只粘贴当前命令一次执行结果。');
    const error = /NXDOMAIN|non-existent domain|不存在的域|can't find|timed out|超时|SERVFAIL/i.test(output);
    const { answer, mismatch, addressCount, ipv4, ipv6, cnameDepth, listedAliases } = nslookupAnswer(output, target);
    const errorTarget = output.match(/(?:can't find|找不到|无法找到)\s+(\S+?)\s*[:：]/i)?.[1];
    if (mismatch || (errorTarget && errorTarget.replace(/\.$/, '').toLowerCase() !== target.toLowerCase())) return addressCount && !answer && !error ? { ...insufficient(`识别到 ${addressCount} 个不同的答案地址，但缺少原目标与答案名称的关联证据；无法确认属于当前目标。`), nextStep: '请补充包含原目标查询及完整别名链的单次输出，或交由 IT 核对。' } : insufficient('输出目标与当前域名不匹配。');
    if (error && answer) return insufficient('同时出现答案与错误；不能把混合输出解释为单次成功。');
    if (error && !errorTarget) return { ...insufficient('读到了 DNS 错误或超时，但输出未标明可与当前域名核对的查询目标。'),
      nextStep: '请补充带目标域名和完整错误的单次输出。' };
    if (error) return { status: 'observed', signal: 'dns-error', facts: '记录到 DNS 错误或超时；需要对照解析器、网络及浏览器证据。', limitation: LIMITATION };
    if (answer) {
      const counts = [ipv4 ? `${ipv4} 个 IPv4` : '', ipv6 ? `${ipv6} 个 IPv6` : ''].filter(Boolean).join('、');
      const alias = cnameDepth ? `经 ${cnameDepth} 级 CNAME 关联。` : listedAliases ? '输出列出了可核对的 DNS 别名。' : '';
      return { status: 'observed', signal: 'dns-answer', facts: `本次 DNS 解析正常，已返回目标地址。${alias}识别到 ${counts} 地址。`,
        limitation: '这次查询拿到了地址。网页能否访问还要看后续连接和响应。查询使用的解析器地址不计入目标答案。',
        nextStep: '如果网页仍打不开，点「检查网页连接」，然后点「复制命令」，在本机终端粘贴并按回车。这一步检查网页常用的 HTTPS 端口。', nextCommandId: 'conn-tcp443' };
    }
    return insufficient('没有识别到目标答案；仅解析器地址或无答案不能确认成功/域名不存在。');
  }
  if (id === 'dns-dig') {
    const statuses = Array.from(output.matchAll(/\bstatus:\s*([A-Z]+)\b/gi), match => match[1].toUpperCase());
    const questions = Array.from(output.matchAll(/^;([^\s;]+)\s+IN\s+(\S+)\s*$/gmi));
    const queryCounts = Array.from(output.matchAll(/\bQUERY:\s*(\d+)\b/gi), match => Number(match[1]));
    const counts = Array.from(output.matchAll(/\bANSWER:\s*(\d+)\b/gi), match => Number(match[1]));
    if (statuses.length !== 1 || !['NOERROR', 'NXDOMAIN', 'SERVFAIL'].includes(statuses[0]) || questions.length !== 1
      || questions[0][1].replace(/\.$/, '').toLowerCase() !== target.toLowerCase() || questions[0][2].toUpperCase() !== 'A'
      || queryCounts.length !== 1 || queryCounts[0] !== 1 || counts.length !== 1) {
      return insufficient('dig 输出缺少唯一状态、目标问题或答案计数；请粘贴完整单次结果。');
    }
    const sections = output.match(/;; ANSWER SECTION:\s*\r?\n([\s\S]*?)(?=\r?\n\s*\r?\n|\r?\n;;|$)/gi) || [];
    if (sections.length > 1) return insufficient('dig 输出包含多个答案段，请只粘贴单次结果。');
    const records = sections[0]?.split(/\r?\n/).slice(1).filter(line => line.trim()) ?? [];
    if (records.length !== counts[0] || (statuses[0] !== 'NOERROR' && counts[0] !== 0)) return insufficient('dig 答案计数与输出不一致。');
    if (statuses[0] !== 'NOERROR') return { status: 'observed', signal: 'dns-error', facts: `dig 报告 ${statuses[0]}；请对照解析器、网络和浏览器证据。`, limitation: LIMITATION };
    if (!records.length) return { status: 'observed', signal: 'none', facts: 'dig 报告 NOERROR，但没有返回答案；这不自动表示域名不存在。', limitation: LIMITATION };
    const parsed = records.map(line => line.match(/^(\S+)\s+\d+\s+IN\s+(A|CNAME)\s+(\S+)\s*$/i));
    if (parsed.some(record => !record)) return insufficient('dig 答案格式未识别；请人工复核完整输出。');
    const reachable = new Set([target.toLowerCase()]);
    const normalizeHost = (value: string) => value.replace(/\.$/, '').toLowerCase();
    // Follow only answer-section CNAMEs reachable from the exact question.
    for (let changed = true; changed;) {
      changed = false;
      for (const record of parsed) {
        if (record && record[2].toUpperCase() === 'CNAME' && reachable.has(normalizeHost(record[1])) && !reachable.has(normalizeHost(record[3]))) {
          reachable.add(normalizeHost(record[3])); changed = true;
        }
      }
    }
    if (parsed.some(record => !record || !reachable.has(normalizeHost(record[1])) || (record[2].toUpperCase() === 'A' && (!normalizeIp(record[3]) || record[3].includes(':'))))) {
      return insufficient('dig 答案与目标不匹配或格式无效。');
    }
    return { status: 'observed', signal: 'dns-answer', facts: 'dig 报告 NOERROR 并返回与目标关联的答案；请结合解析器及浏览器证据复核。', limitation: LIMITATION };
  }
  if (id === 'conn-traceroute' || id === 'conn-tracert') {
    // traceroute(8) and tracert report probe replies, not an HTTPS reachability test.
    const unix = id === 'conn-traceroute';
    const headers = unix
      ? Array.from(output.matchAll(/^traceroute to\s+(\S+)\s+\(([^)]+)\)/gmi))
      : Array.from(output.matchAll(/^Tracing route to\s+(\S+)(?:\s+\[([^\]]+)\])?\s*$/gmi));
    const normalizeHost = (name: string) => name.replace(/\.$/, '').toLowerCase();
    const warnings = Array.from(output.matchAll(/^traceroute:\s*Warning:\s*(\S+)\s+has multiple addresses;\s*using\s+(\S+)\s*$/gmi));
    if (headers.length !== 1 || warnings.length > 1) return insufficient('需要一段带目标标题的路由追踪输出。请从 traceroute 或 tracert 的目标标题开始复制。');
    const selectedIp = normalizeAnswerIp(headers[0][2] ?? '');
    const direct = normalizeHost(headers[0][1]) === normalizeHost(target);
    const warningMatch = unix && warnings.length === 1 && normalizeHost(warnings[0][1]) === normalizeHost(target)
      && Boolean(selectedIp) && normalizeAnswerIp(warnings[0][2]) === selectedIp;
    if ((!direct && !warningMatch) || (warnings.length && !warningMatch)) {
      return { ...insufficient('可识别路由追踪标题，但无法把标题中的目标关联到当前域名。'),
        nextStep: '请核对目标域名。如果标题显示的是解析后的别名，一并粘贴标题上方标明原域名和所选 IP 的提示。' };
    }
    const hops = Array.from(output.matchAll(/^\s*(\d{1,2})\s+(.+)$/gm));
    if (!hops.length || hops.some((hop, index) => Number(hop[1]) !== index + 1 || Number(hop[1]) > 20)) return insufficient('路由跳数不完整或包含重复结果；请人工复核。');
    const timeout = (text: string) => /^(?:\*\s*)+$/.test(text.trim()) || /^(?:\*\s+){3}(?:Request timed out\.|请求超时。?)\s*$/i.test(text.trim());
    const reply = (text: string) => /(?:^|\s)<?\s*\d+(?:[.,]\d+)?\s*ms(?:\s|$)/i.test(text);
    if (hops.some(hop => !timeout(hop[2]) && !reply(hop[2]))) return insufficient('部分跳记录缺少探测耗时或超时标记。请粘贴从追踪标题到最后一跳的输出。');
    const timeouts = hops.filter(hop => timeout(hop[2])).length;
    const lastReply = [...hops].reverse().find(hop => !timeout(hop[2]));
    const trailing = lastReply ? hops.length - Number(lastReply[1]) : hops.length;
    // Compare parsed address tokens exactly; a hostname or an incidental substring is not proof of a reply.
    const reached = Boolean(selectedIp && hops.some(hop => !timeout(hop[2])
      && hop[2].split(/[\s()[\]]+/).some(token => normalizeAnswerIp(token) === selectedIp)));
    const firstMissing = hops.length - trailing + 1;
    const trailingRange = trailing === 1 ? `${hops.length}` : `${firstMissing}–${hops.length}`;
    const details = `${lastReply ? `最后有回复的是第 ${lastReply[1]} 跳。` : '没有识别到有回复的跳。'}${trailing ? `末尾第 ${trailingRange} 跳均无回复。` : ''}${reached ? '观察到所选目标地址回复。' : '未能确认所选目标地址回复。'}`;
    return { status: 'observed', signal: 'none', facts: `记录了 ${hops.length} 跳，${hops.length - timeouts} 跳有回复，${timeouts} 跳未在等待时间内回复。${details}`,
      limitation: `${LIMITATION} 跳点无回复不能单独定位故障。`,
      nextStep: '检查目标 TCP 443。需要对照同一路径时，核对两次检查实际使用的目标 IP。', nextCommandId: 'conn-tcp443' };
  }
  if (id === 'conn-tcp443' && os === 'windows') {
    const fields = (name: string) => Array.from(output.matchAll(new RegExp(`^\\s*${name}\\s*:\\s*(\\S+)\\s*$`, 'gmi')), match => match[1]);
    const names = fields('ComputerName'); const ports = fields('RemotePort'); const results = fields('TcpTestSucceeded');
    if (names.length !== 1 || ports.length !== 1 || results.length !== 1 || names[0].replace(/\.$/, '').toLowerCase() !== target.toLowerCase()
      || ports[0] !== '443' || !/^(?:true|false)$/i.test(results[0])) return insufficient('请人工核对目标和 TCP 443 连接结果；连接成功不等于 TLS、HTTP 或页面访问成功，失败也不能单独定位原因。');
    const success = /^true$/i.test(results[0]);
    return { status: 'observed', signal: 'none', facts: `本次 TCP 443 连接${success ? '成功' : '未成功'}；${success ? '连接成功不等于 TLS、HTTP 或页面访问成功' : '不能单独定位失败原因'}。`,
      limitation: LIMITATION,
      nextStep: success ? '用 HTTP 请求测试继续观察 TLS、HTTP 响应和耗时。' : '回查 NetLog 中同一请求的实际连接和终态错误，核对是否使用了相同的网络路径。',
      nextCommandId: success ? 'http-curl' : undefined };
  }
  if (id === 'http-curl' || id === 'proxy-bypass') {
    const errors = Array.from(output.matchAll(/curl:\s*\((\d+)\)/g), item => Number(item[1]));
    const codes = Array.from(output.matchAll(/\bHTTP (\d{3}) \|/g), item => Number(item[1]));
    if (errors.length > 1 || codes.length > 1 || (errors.length && codes.some(code => code !== 0))) return insufficient('输出包含多次或矛盾结果，请只粘贴当前命令一次执行结果。');
    const messages: Record<number, string> = { 6: 'curl 未解析出目标域名。', 7: 'curl 未建立连接；不能定位防火墙或服务端根因。', 28: 'curl 达到超时；单凭超时无法确定发生阶段。', 35: 'curl 记录到 TLS 握手错误。', 60: 'curl 客户端证书验证失败；不代表浏览器信任库相同。' };
    if (errors.length) return { status: 'observed', signal: 'command-error', facts: messages[errors[0]] || 'curl 执行失败；需人工复核错误码。', limitation: LIMITATION };
    const timing = output.match(/Time: ([\d.]+)s \| DNS: ([\d.]+)s \| Connect: ([\d.]+)s \| TLS: ([\d.]+)s \| TTFB: ([\d.]+)s/);
    if (codes.length !== 1 || codes[0] < 100 || codes[0] > 599 || !timing) return insufficient('未识别到有效 HTTP 状态和完整五项时间。');
    const [total, dns, connect, tls, ttfb] = timing.slice(1).map(Number);
    if (![total, dns, connect, tls, ttfb].every(Number.isFinite) || dns > connect || connect > ttfb || (tls > 0 && (tls < connect || tls > ttfb)) || ttfb > total) return insufficient('时间字段不完整或相互矛盾。');
    const response = codes[0] >= 500 ? '5xx 是响应侧现象，不是网络根因；请让服务维护人员复核同时段日志。'
      : codes[0] >= 400 ? '4xx 表示本次请求被拒绝或资源不可用；按具体状态核对权限、目标及 HEAD 支持，不在此命令中添加凭据。'
      : codes[0] >= 300 ? '3xx 是重定向响应；本命令未跟随跳转，请复核浏览器后续请求。'
      : codes[0] >= 200 ? '2xx 表示本次 HEAD 请求获得成功响应；请对照原页面请求是否仍失败或缓慢。'
      : '1xx 是临时响应；尚不能据此确认请求完成。';
    return { status: 'observed', signal: 'http-response',
      facts: `收到 HTTP ${codes[0]}。总计 ${total}s；解析 ${dns}s，连接 ${Math.max(0, connect - dns)}s，TLS ${tls ? tls - connect : 0}s，连接后等待 ${ttfb - (tls || connect)}s。${response}收到响应不等于页面恢复或速度正常；HEAD 也不代表原请求正文。`,
      limitation: LIMITATION };
  }
  if (id === 'tls-check' && /Verify return code: 0 \(ok\)/.test(output) && !/verify error|Verification error/i.test(output)) {
    return { status: 'observed', signal: 'http-response', facts: 'OpenSSL 报告本次证书验证通过；仍需核对目标、浏览器信任库与原请求。', limitation: LIMITATION };
  }
  return insufficient(id === 'conn-ping'
    ? 'Ping 输出需人工复核响应、丢包与往返时间；ICMP 结果不等于 HTTP/TCP 可达或页面恢复。'
    : id === 'conn-tcp443' ? '请人工核对目标和 TCP 443 连接结果；连接成功不等于 TLS、HTTP 或页面访问成功，失败也不能单独定位原因。'
    : '当前工具输出需人工复核；无输出或操作结束不能证明访问恢复。');
}

export function nextManualCommand(category: DiagnosticCategory, os: VerificationOS, target: string, records: ManualRecord[]): string | undefined {
  if (records.length >= 30) return undefined;
  const relevant = records.filter(item => item.os === os && item.target === target);
  const ids = manualCommandIds(category, os);
  const last = relevant[relevant.length - 1];
  if (last?.feedback === 'worse') return undefined;
  // A DNS error adds value to a resolver comparison, before generic HTTP checks.
  const ordered = last?.signal === 'dns-error' ? ['dns-lookup-reference', ...ids] : ids;
  return ordered.find(id => ids.includes(id) && !id.startsWith('dns-flush') && !relevant.some(item => item.id === id));
}
