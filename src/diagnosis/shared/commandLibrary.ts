/**
 * 自助排查命令库
 * 提供按角色分类的常用网络排查命令
 */

import type { DiagnosticCategory, DiagnosticRole } from './types';
import {
  MAINLAND_CHINA_DNS_COMPARISON_LIST,
  MAINLAND_CHINA_DNS_NON_DEFAULT_LIST,
} from './networkTroubleshootingExperience';

export interface TroubleshootingCommand {
  id: string;
  category: DiagnosticCategory;
  role: DiagnosticRole;
  title: string;
  command: string;
  platform: 'windows' | 'macos' | 'linux' | 'all';
  description: string;
  expectedResult: string;
  nextIfFailed?: string;
}

export const COMMAND_LIBRARY: TroubleshootingCommand[] = [
  // ========== DNS 排查 ==========
  {
    id: 'dns-lookup',
    category: 'dns',
    role: 'user',
    title: 'DNS 解析测试',
    command: 'nslookup example.com',
    platform: 'all',
    description: '测试域名是否能正常解析到 IP 地址',
    expectedResult: '记录解析器、响应状态和返回地址；无地址时继续查看具体 DNS 错误',
    nextIfFailed: `中国大陆网络可用 ${MAINLAND_CHINA_DNS_COMPARISON_LIST} 逐个重复查询，并记录结果差异`,
  },
  {
    id: 'dns-lookup-reference',
    category: 'dns',
    role: 'user',
    title: '使用国内公共解析器对照测试',
    command: 'nslookup example.com 223.5.5.5',
    platform: 'all',
    description: `中国大陆网络可依次使用 ${MAINLAND_CHINA_DNS_COMPARISON_LIST} 对比返回状态和地址；先查询，必要时才临时修改系统 DNS`,
    expectedResult: '记录前后返回状态、地址和请求结果；差异只作为 DNS 路径或调度线索',
    nextIfFailed: `修改前记录原配置，测试后恢复；首轮不默认选择 ${MAINLAND_CHINA_DNS_NON_DEFAULT_LIST}，并继续检查 DNS task、DoH、VPN、代理和 Split DNS`,
  },
  {
    id: 'dns-dig',
    category: 'dns',
    role: 'user',
    title: 'DNS 详细解析（dig）',
    command: 'dig +time=3 +tries=1 example.com',
    platform: 'macos',
    description: 'macOS/Linux 使用已安装的 dig 查看 DNS 解析信息；工具不可用时转交 IT',
    expectedResult: '记录响应状态、Answer 和使用的解析器；无 Answer 不自动等于域名不存在',
  },
  {
    id: 'dns-flush-mac',
    category: 'dns',
    role: 'user',
    title: '清除 DNS 缓存（macOS）',
    command: 'sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder',
    platform: 'macos',
    description: '清除 macOS 系统 DNS 缓存',
    expectedResult: '无输出表示成功',
  },
  {
    id: 'dns-flush-win',
    category: 'dns',
    role: 'user',
    title: '清除 DNS 缓存（Windows）',
    command: 'ipconfig /flushdns',
    platform: 'windows',
    description: '清除 Windows 系统 DNS 缓存',
    expectedResult: '应显示"已成功刷新 DNS 解析缓存"',
  },

  // ========== 连通性排查 ==========
  {
    id: 'conn-tcp443',
    category: 'connect',
    role: 'user',
    title: 'TCP 443 端口连通性测试',
    command: 'nc -z -v -w 5 example.com 443',
    platform: 'all',
    description: '仅检查目标的 TCP 443 端口；需使用已安装的系统工具',
    expectedResult: '复核连接结果；TCP 连接成功不等于 TLS 或网页访问成功',
  },
  {
    id: 'conn-ping',
    category: 'connect',
    role: 'user',
    title: 'Ping 连通性测试',
    command: 'ping example.com',
    platform: 'all',
    description: '测试到目标域名的网络连通性和延迟',
    expectedResult: '记录是否响应和往返时间变化；目标不响应 ICMP 不等于 HTTP/TCP 不可达',
    nextIfFailed: '改用 curl/connect 工具验证实际服务端口，并结合 traceroute/MTR',
  },
  {
    id: 'conn-traceroute',
    category: 'connect',
    role: 'user',
    title: '路由追踪（macOS/Linux）',
    command: 'traceroute -m 20 -w 1 -q 1 example.com',
    platform: 'macos',
    description: '使用已安装的 traceroute 查看路径；中间节点延迟不能单独定位故障',
    expectedResult: '记录各跳响应；中间跳超时或路径不完整不等于故障位置',
    nextIfFailed: '如果中间节点超时，可能是该节点禁止 ICMP，不一定表示故障',
  },
  {
    id: 'conn-tracert',
    category: 'connect',
    role: 'user',
    title: '路由追踪（Windows）',
    command: 'tracert -d -h 20 -w 1000 example.com',
    platform: 'windows',
    description: 'Windows 下追踪到目标域名的网络路由路径',
    expectedResult: '记录各跳响应；中间跳超时或路径不完整不等于故障位置',
  },
  {
    id: 'conn-telnet',
    category: 'connect',
    role: 'user',
    title: '端口连通性测试',
    command: 'curl -v --connect-timeout 5 https://example.com:443',
    platform: 'all',
    description: '测试到目标服务器 443 端口的连通性',
    expectedResult: '应成功建立 HTTPS 连接',
    nextIfFailed: '如果连接超时，检查防火墙/代理是否拦截 443 端口',
  },

  // ========== TLS/证书排查 ==========
  {
    id: 'tls-check',
    category: 'tls',
    role: 'user',
    title: 'TLS 握手测试',
    command: 'openssl s_client -connect example.com:443 -servername example.com',
    platform: 'all',
    description: '检查目标服务器的 TLS 握手和证书信息',
    expectedResult: '应显示 "Verify return code: 0 (ok)" 和证书链信息',
    nextIfFailed: '如果证书过期或不匹配，联系服务端更新证书',
  },
  {
    id: 'tls-check-expiry',
    category: 'tls',
    role: 'user',
    title: '证书有效期检查',
    command: 'echo | openssl s_client -connect example.com:443 -servername example.com 2>/dev/null | openssl x509 -noout -dates',
    platform: 'all',
    description: '检查服务器证书的有效期',
    expectedResult: 'notBefore 和 notAfter 应显示有效时间范围',
  },

  // ========== 代理排查 ==========
  {
    id: 'proxy-bypass',
    category: 'proxy',
    role: 'user',
    title: '绕过代理测试',
    command: 'curl -v --noproxy \'*\' https://example.com',
    platform: 'all',
    description: '绕过系统代理直接访问目标地址',
    expectedResult: '应能正常访问目标地址',
    nextIfFailed: '如果绕过代理后恢复，只能说明代理路径相关；继续核对 PAC、认证、CONNECT 和代理日志',
  },
  {
    id: 'proxy-check-mac',
    category: 'proxy',
    role: 'user',
    title: '查看代理配置（macOS）',
    command: 'networksetup -getwebproxy Wi-Fi && networksetup -getsecurewebproxy Wi-Fi',
    platform: 'macos',
    description: '查看 macOS 系统代理配置',
    expectedResult: '应显示当前代理服务器地址和端口',
  },
  {
    id: 'proxy-check-win',
    category: 'proxy',
    role: 'user',
    title: '查看代理配置（Windows）',
    command: 'netsh winhttp show proxy',
    platform: 'windows',
    description: '查看 Windows 系统代理配置',
    expectedResult: '应显示当前代理服务器地址',
  },

  // ========== HTTP 请求排查 ==========
  {
    id: 'http-curl',
    category: 'server',
    role: 'user',
    title: 'HTTP 请求测试',
    command: 'curl -v -o /dev/null -w "HTTP %{http_code} | Time: %{time_total}s | DNS: %{time_namelookup}s | Connect: %{time_connect}s | TLS: %{time_appconnect}s | TTFB: %{time_starttransfer}s" https://example.com',
    platform: 'all',
    description: '使用 curl 测试 HTTP 请求的各阶段耗时',
    expectedResult: 'HTTP 200，各阶段耗时应在合理范围内',
    nextIfFailed: '根据各阶段耗时定位瓶颈（DNS/Connect/TLS/TTFB）',
  },
  {
    id: 'http-headers',
    category: 'server',
    role: 'user',
    title: '查看响应头',
    command: 'curl -sI https://example.com',
    platform: 'all',
    description: '查看服务器返回的响应头信息',
    expectedResult: '应显示完整的 HTTP 响应头',
  },
];

/**
 * 根据诊断类别获取推荐命令
 */
export function getCommandsForCategory(category: DiagnosticCategory): TroubleshootingCommand[] {
  return COMMAND_LIBRARY.filter(cmd => cmd.category === category);
}

/**
 * 根据角色获取推荐命令
 */
export function getCommandsForRole(role: DiagnosticRole): TroubleshootingCommand[] {
  return COMMAND_LIBRARY.filter(cmd => cmd.role === role);
}

/**
 * 获取所有命令，按类别和角色分组
 */
export function getGroupedCommands(): Record<DiagnosticRole, Record<DiagnosticCategory, TroubleshootingCommand[]>> {
  const grouped: Record<string, Record<string, TroubleshootingCommand[]>> = {};
  for (const cmd of COMMAND_LIBRARY) {
    if (!grouped[cmd.role]) grouped[cmd.role] = {};
    if (!grouped[cmd.role][cmd.category]) grouped[cmd.role][cmd.category] = [];
    grouped[cmd.role][cmd.category].push(cmd);
  }
  return grouped as any;
}
