import { buildManualCommand, buildLocalNetworkCommand, detectVerificationOS, manualTargetFromUrl,
  interpretManualOutput, manualCommandIds, nextManualCommand, validateManualTarget, detectManualOutputKind, type ManualRecord } from './manualVerification';

it.each(['windows', 'macos', 'linux'] as const)('scopes prerequisites and expectations to the selected %s tool', os => {
  for (const id of ['dns-lookup', 'conn-ping', 'http-curl']) {
    expect(JSON.stringify(buildManualCommand(id, os, 'example.test'))).not.toContain('OpenSSL');
  }
  expect(JSON.stringify(buildManualCommand('tls-check', os, 'example.test'))).toContain('OpenSSL');
  expect(buildManualCommand('http-curl', os, 'example.test')?.expected).not.toContain('HTTP 200');
});

it.each([
  [204, '2xx'], [302, '3xx'], [403, '4xx'], [503, '5xx'],
] as const)('explains the actual HTTP %s response class without claiming recovery', (code, kind) => {
  const result = interpretManualOutput('http-curl', 'linux', 'example.test',
    `HTTP ${code} | Time: 1s | DNS: 0.1s | Connect: 0.2s | TLS: 0.3s | TTFB: 0.8s`);
  expect(result.status).toBe('observed');
  expect(result.facts).toContain(`HTTP ${code}`);
  expect(result.facts).toContain(kind);
  expect(result.limitation).toContain('不等于浏览器路径、页面恢复或根因');
});

it('does not interpret an invalid HTTP status as a received response', () => {
  expect(interpretManualOutput('http-curl', 'linux', 'example.test',
    'HTTP 999 | Time: 1s | DNS: 0.1s | Connect: 0.2s | TLS: 0.3s | TTFB: 0.8s').status).toBe('inconclusive');
});

it.each([
  ['Win32', 'windows', 'ipconfig /all'],
  ['MacIntel', 'macos', 'scutil --dns'],
  ['Linux x86_64', 'linux', 'cat /etc/resolv.conf'],
] as const)('detects %s and supplies a read-only local check', (platform, os, command) => {
  expect(detectVerificationOS(platform)).toBe(os);
  expect(buildLocalNetworkCommand(os)).toMatchObject({ command, approval: false });
});

it('extracts only a validated evidence host and excludes credentials, paths and query parameters', () => {
  expect(manualTargetFromUrl('https://user:FAKE_VALUE@api.example.test/private?fake_key=FAKE_VALUE')).toBe('api.example.test');
  expect(manualTargetFromUrl('https://999.1.1.1/')).toBeUndefined();
  expect(manualTargetFromUrl('invalid;command')).toBeUndefined();
});

describe('WP10 manual verification', () => {
  it.each(['https://example.com/?secret=x', 'x;ls', '-x.test', 'example.com\nwhoami', 'user@example.com', '999.1.1.1', 'a..com'])('rejects unsafe target %s', value => {
    expect(validateManualTarget(value)).toBeUndefined();
  });
  it.each(['windows', 'macos', 'linux'] as const)('builds bounded %s commands from audited IDs', os => {
    const command = buildManualCommand('http-curl', os, 'example.test')!;
    expect(command.command).toContain(os === 'windows' ? 'curl.exe' : 'curl ');
    expect(command.command).toContain(os === 'windows' ? '-o NUL' : '-o /dev/null');
    expect(command.command).toContain('--max-time 15');
    expect(command.command).toContain('--head');
    expect(buildManualCommand('conn-ping', os, 'example.test')!.command).toContain(os === 'windows' ? '-n 4' : '-c 4');
    expect(buildManualCommand('untrusted', os, 'example.test')).toBeUndefined();
  });
  it('keeps resolver address distinct from DNS answer and rejects another target', () => {
    const read = (text: string) => interpretManualOutput('dns-lookup', 'windows', 'example.test', text);
    expect(read('Server: resolver\nAddress: 192.0.2.1').status).toBe('inconclusive');
    expect(read('Server: resolver\nAddress: 192.0.2.1\nName: example.test\nAddress: 192.0.2.2').signal).toBe('dns-answer');
    expect(read('Name: other.test\nAddress: 192.0.2.2').status).toBe('inconclusive');
    expect(read('Name: example.test\nAddress: 999.1.1.1').status).toBe('inconclusive');
    expect(read('Name: example.test\nAddress: dead:beef:').status).toBe('inconclusive');
    expect(read('Name: example.test\nAddress: 2001:db8::1').signal).toBe('dns-answer');
    expect(read('Name: example.test\nAddress: 192.0.2.2\nNXDOMAIN').status).toBe('inconclusive');
    expect(read('DNS request timed out')).toMatchObject({ status: 'inconclusive', nextStep: expect.stringContaining('目标域名') });
  });
  it('accepts repeated target Name blocks from one macOS nslookup response, but rejects mixed queries', () => {
    const answer = 'Server: resolver\nAddress: 192.0.2.1\n\nName: example.test\nAddress: 192.0.2.2\nName: example.test\nAddress: 192.0.2.3';
    expect(interpretManualOutput('dns-lookup', 'macos', 'example.test', answer).signal).toBe('dns-answer');
    expect(interpretManualOutput('dns-lookup', 'macos', 'example.test', `${answer}\n${answer}`).status).toBe('inconclusive');
  });
  it('accepts only connected multi-hop CNAME answers and remains stateless across calls', () => {
    const read = (text: string) => interpretManualOutput('dns-lookup', 'linux', 'example.test', text);
    const chain = 'Server: resolver\nAddress: 192.0.2.1\nexample.test canonical name = first.test.\nfirst.test canonical name = final.test.\nName: final.test\nAddress: 192.0.2.2\nName: final.test\nAddress: 2001:db8::1';
    expect(read(chain).signal).toBe('dns-answer');
    expect(read('Name: final.test\nAddress: 192.0.2.2').status).toBe('inconclusive');
    expect(read(`${chain}\nName: foreign.test\nAddress: 192.0.2.3`).status).toBe('inconclusive');
    expect(read(chain.replace('first.test canonical name', 'foreign.test canonical name')).status).toBe('inconclusive');
    expect(read(`${chain}\nNXDOMAIN`).status).toBe('inconclusive');
    expect(read(`${chain}\ntruncated`).status).toBe('inconclusive');
    expect(read("** server can't find foreign.test: NXDOMAIN").status).toBe('inconclusive');
    expect(read("** server can't find example.test: NXDOMAIN").signal).toBe('dns-error');
    expect(read('*** 服务器 找不到 foreign.test：Non-existent domain').status).toBe('inconclusive');
    expect(read('*** 服务器 找不到 example.test：Non-existent domain').signal).toBe('dns-error');
    expect(read(chain).signal).toBe('dns-answer');
  });
  it('accepts a Windows alias linked to its canonical answer', () => {
    const answer = 'Server: resolver\nAddress: 192.0.2.1\nName: final.test\nAddresses: 2001:db8::1\n          192.0.2.2\nAliases: example.test';
    expect(interpretManualOutput('dns-lookup', 'windows', 'example.test', answer).signal).toBe('dns-answer');
  });
  it.each(['windows', 'macos', 'linux'] as const)('offers bounded, platform-specific tools on %s', os => {
    const tcp = buildManualCommand('conn-tcp443', os, 'example.test')!;
    expect(manualCommandIds('connect', os)).toContain('conn-tcp443');
    expect(tcp.command).toBe(os === 'windows' ? 'Test-NetConnection -ComputerName example.test -Port 443' : 'nc -z -v -w 5 example.test 443');
    expect(tcp.prerequisite).toContain('不自动安装');
    expect(interpretManualOutput('conn-tcp443', os, 'example.test', 'TcpTestSucceeded: True').status).toBe('inconclusive');
    expect(interpretManualOutput('conn-tcp443', os, 'example.test', 'TcpTestSucceeded: True').facts).toContain('不等于 TLS');
    const route = os === 'windows' ? 'conn-tracert' : 'conn-traceroute';
    expect(manualCommandIds('connect', os)).toContain(route);
    expect(buildManualCommand(route, os, 'example.test')?.command).toContain(os === 'windows' ? '-h 20 -w 1000' : '-m 20 -w 1 -q 1');
    expect(buildManualCommand(os === 'windows' ? 'conn-traceroute' : 'conn-tracert', os, 'example.test')).toBeUndefined();
    expect(Boolean(buildManualCommand('dns-dig', os, 'example.test'))).toBe(os !== 'windows');
    expect(interpretManualOutput(route, os, 'example.test', '1 * * *').status).toBe('inconclusive');
  });
  it.each(['macos', 'linux'] as const)('offers an explainable dig command on %s', os => {
    expect(manualCommandIds('dns', os)).toContain('dns-dig');
    expect(buildManualCommand('dns-dig', os, 'example.test')?.prerequisite).toContain('不自动安装');
    expect(interpretManualOutput('dns-dig', os, 'example.test', 'answer').status).toBe('inconclusive');
  });
  it('interprets only a single exact dig question and consistent status and answer', () => {
    const read = (text: string) => interpretManualOutput('dns-dig', 'linux', 'example.test', text);
    const header = (status: string, count: number, host = 'example.test') => `;; ->>HEADER<<- opcode: QUERY, status: ${status}, id: 1\n;; flags: qr rd ra; QUERY: 1, ANSWER: ${count}, AUTHORITY: 0, ADDITIONAL: 1\n\n;; QUESTION SECTION:\n;${host}.\tIN\tA\n`;
    const answer = `${header('NOERROR', 2)}\n;; ANSWER SECTION:\nexample.test. 60 IN CNAME edge.test.\nedge.test. 60 IN A 192.0.2.2\n\n;; Query time: 1 msec`;
    expect(read(answer).signal).toBe('dns-answer');
    expect(read(header('NOERROR', 0)).facts).toContain('没有返回答案');
    expect(read(header('NXDOMAIN', 0)).signal).toBe('dns-error');
    expect(read(header('SERVFAIL', 0)).signal).toBe('dns-error');
    expect(read(header('NXDOMAIN', 0, 'foreign.test')).status).toBe('inconclusive');
    expect(read(answer.replace('edge.test. 60 IN A', 'foreign.test. 60 IN A')).status).toBe('inconclusive');
    expect(read(answer.replace('ANSWER: 2', 'ANSWER: 1')).status).toBe('inconclusive');
    expect(read(`${answer}\n${answer}`).status).toBe('inconclusive');
    expect(read(`${answer}\ntruncated`).status).toBe('inconclusive');
    expect(JSON.stringify(read(`${header('NXDOMAIN', 0)}\nsecret_token`))).not.toContain('secret_token');
  });
  it('summarizes trace hops only for the exact target and a single ordered result', () => {
    const unix = 'traceroute to example.test (192.0.2.2), 20 hops max\n 1  192.0.2.1  1.0 ms\n 2  *\n 3  192.0.2.2  4.0 ms';
    const win = 'Tracing route to example.test [192.0.2.2]\n  1    <1 ms    <1 ms    <1 ms  192.0.2.1\n  2     *        *        *     Request timed out.\nTrace complete.';
    expect(interpretManualOutput('conn-traceroute', 'linux', 'example.test', unix).facts).toContain('3 跳，2 跳有回复，1 跳');
    expect(interpretManualOutput('conn-tracert', 'windows', 'example.test', win).facts).toContain('2 跳，1 跳有回复，1 跳');
    expect(interpretManualOutput('conn-traceroute', 'linux', 'example.test', unix.replace('example.test', 'foreign.test')).status).toBe('inconclusive');
    expect(interpretManualOutput('conn-traceroute', 'linux', 'example.test', `${unix}\n${unix}`).status).toBe('inconclusive');
    expect(interpretManualOutput('conn-traceroute', 'linux', 'example.test', `${unix}\ntruncated`).status).toBe('inconclusive');
    expect(JSON.stringify(interpretManualOutput('conn-traceroute', 'linux', 'example.test', `${unix}\nsecret_token`))).not.toContain('secret_token');
  });
  it.each([6, 7, 28, 35, 60])('interprets curl error %s without promoting root cause', code => {
    const result = interpretManualOutput('http-curl', 'linux', 'example.test', `curl: (${code}) test secret_token`);
    expect(result.signal).toBe('command-error');
    expect(result.limitation).toContain('不改变诊断置信度');
    expect(JSON.stringify(result)).not.toContain('secret_token');
  });
  it('keeps HTTP response, cumulative times and restoration separate', () => {
    const result = interpretManualOutput('http-curl', 'macos', 'example.test', 'HTTP 503 | Time: 9s | DNS: 1s | Connect: 2s | TLS: 3s | TTFB: 8s');
    expect(result.signal).toBe('http-response');
    expect(result.facts).toContain('连接后等待 5s');
    expect(result.facts).toContain('不是网络根因');
    expect(interpretManualOutput('http-curl', 'macos', 'example.test', 'HTTP 200 | Time: 1s | DNS: 2s | Connect: 3s | TLS: 0s | TTFB: 4s').status).toBe('inconclusive');
  });
  it.each(['', 'command not found', 'truncated', 'HTTP 200', 'curl: (60) error\nHTTP 200 |'])('marks missing, unavailable or mixed output inconclusive', output => {
    expect(interpretManualOutput('http-curl', 'linux', 'example.test', output).status).toBe('inconclusive');
  });
  it('requires permission and never promises cache rollback or blank-output success', () => {
    expect(buildManualCommand('dns-flush-win', 'linux', 'example.test')).toBeUndefined();
    const flush = buildManualCommand('dns-flush-mac', 'macos', 'example.test')!;
    expect(flush.approval).toBe(true);
    expect(flush.rollback).toContain('无法恢复');
    expect(interpretManualOutput(flush.id, 'macos', 'example.test', '').status).toBe('inconclusive');
    expect(buildManualCommand('proxy-bypass', 'windows', 'example.test')!.approval).toBe(true);
  });
  it('uses DNS failure to choose an untried comparison and never repeats skipped work', () => {
    const records: ManualRecord[] = [{ id: 'dns-lookup', os: 'windows', target: 'example.test',
      ...interpretManualOutput('dns-lookup', 'windows', 'example.test', "** server can't find example.test: NXDOMAIN") }];
    expect(nextManualCommand('dns', 'windows', 'example.test', records)).toBe('dns-lookup-reference');
    records.push({ ...records[0], id: 'dns-lookup-reference', status: 'skipped', signal: 'none' });
    expect(nextManualCommand('dns', 'windows', 'example.test', records)).toBe('http-curl');
    records.push({ ...records[0], id: 'http-curl', status: 'skipped', signal: 'none' });
    expect(nextManualCommand('dns', 'windows', 'example.test', records)).toBeUndefined();
  });
  it('halts on worse feedback and skips command work for missing capture quality', () => {
    const records: ManualRecord[] = [{ id: 'http-curl', os: 'linux', target: 'example.test',
      status: 'observed', signal: 'http-response', facts: 'HTTP response', limitation: '', feedback: 'worse' }];
    expect(nextManualCommand('server', 'linux', 'example.test', records)).toBeUndefined();
    expect(nextManualCommand('quality', 'linux', 'example.test', [])).toBeUndefined();
  });
});

describe('manual output evidence boundaries', () => {
  it('counts distinct answers across explicit two-level CNAMEs without counting the resolver', () => {
    const addresses = Array.from({ length: 8 }, (_, index) => `Name: final.test\nAddress: 192.0.2.${index + 10}`).join('\n');
    const chain = `Server: resolver\nAddress: 192.0.2.1\nexample.test canonical name = first.test.\nfirst.test canonical name = final.test.\n${addresses}`;
    const result = interpretManualOutput('dns-lookup', 'macos', 'example.test', chain);
    expect(result).toMatchObject({ status: 'observed', signal: 'dns-answer', nextCommandId: 'conn-tcp443' });
    expect(result.facts).toContain('2 级 CNAME');
    expect(result.facts).toContain('8 个 IPv4');
    expect(JSON.stringify(result)).not.toContain('192.0.2.');
    const partial = interpretManualOutput('dns-lookup', 'macos', 'example.test', addresses);
    expect(partial.status).toBe('inconclusive');
    expect(partial.facts).toContain('8 个不同');
    expect(partial.facts).toContain('缺少原目标');
  });
  it('uses a warning only when its exact original target and selected IP match the trace header', () => {
    const hops = Array.from({ length: 20 }, (_, i) => ` ${i + 1} ${i < 8 && i !== 4 ? `192.0.2.${i + 2} 1 ms` : '*'}`).join('\n');
    const output = `traceroute: Warning: example.test has multiple addresses; using 192.0.2.90\ntraceroute to alias.test (192.0.2.90), 20 hops max\n${hops}`;
    const read = (text: string) => interpretManualOutput('conn-traceroute', 'macos', 'example.test', text);
    const result = read(output);
    expect(result.facts).toContain('20 跳，7 跳有回复，13 跳');
    expect(result.facts).toContain('第 8 跳');
    expect(result.facts).toContain('第 9–20 跳');
    expect(result.facts).toContain('未能确认所选目标地址回复');
    expect(result.nextCommandId).toBe('conn-tcp443');
    expect(JSON.stringify(result)).not.toContain('192.0.2.');
    expect(read(`${output}\nServer: resolver\nName: example.test\nAddress: 192.0.2.8`).status).toBe('inconclusive');
    expect(read(output.replace('using 192.0.2.90', 'using 192.0.2.9')).status).toBe('inconclusive');
    expect(read(output.replace('Warning: example.test', 'Warning: otherexample.test')).status).toBe('inconclusive');
    expect(read(output.replace('192.0.2.9 1 ms', '192.0.2.90 1 ms')).facts).toContain('观察到所选目标地址回复');
  });
  it('requires exact unique Windows TCP target, port and result', () => {
    const read = (text: string) => interpretManualOutput('conn-tcp443', 'windows', 'example.test', text);
    const output = 'ComputerName : example.test\nRemotePort : 443\nTcpTestSucceeded : True';
    expect(read(output).facts).toContain('连接成功');
    expect(read(output.replace('True', 'False')).facts).toContain('未成功');
    expect(read(output.replace('example.test', 'otherexample.test')).status).toBe('inconclusive');
    expect(read(output.replace('443', '80')).status).toBe('inconclusive');
    expect(read(`${output}\n${output}`).status).toBe('inconclusive');
  });
});

it('detects only a single recognizable output family', () => {
  expect(detectManualOutputKind('Server: resolver\nName: example.test\nAddress: 192.0.2.2')).toBe('nslookup');
  expect(detectManualOutputKind(';; ->>HEADER<<- opcode: QUERY')).toBe('dig');
  expect(detectManualOutputKind('traceroute to example.test (192.0.2.2), 20 hops max')).toBe('trace-unix');
  expect(detectManualOutputKind('Tracing route to example.test [192.0.2.2]')).toBe('trace-windows');
  expect(detectManualOutputKind('HTTP 200 | Time: 1s')).toBe('http');
  expect(detectManualOutputKind('TcpTestSucceeded : True')).toBe('tcp-windows');
  expect(detectManualOutputKind('traceroute to example.test (192.0.2.2)\nHTTP 200 |')).toBe('unknown');
  expect(detectManualOutputKind('traceroute to example.test (192.0.2.2)\ntraceroute to example.test (192.0.2.2)')).toBe('unknown');
});
