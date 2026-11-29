import { capturedOSFromMetadata } from './capturedOS';
import { parseLog } from './parser';
import { createNetlogStreamingAnalyzer } from './streamingAnalyzer';

describe('NetLog capture OS', () => {
  it.each([
    ['Windows NT: 10.0 (x86_64)', 'windows'],
    ['Mac OS X: 14.0 (arm64)', 'macos'],
    ['Linux: 6.8 (x86_64)', 'linux'],
  ])('reads Chromium constants.clientInfo.os_type: %s', (os, expected) => {
    const input = { constants: { clientInfo: { os_type: os } }, events: [] };
    expect(parseLog(input).result.capturedOS).toBe(expected);
    const analyzer = createNetlogStreamingAnalyzer();
    analyzer.applyMetadata({ constants: input.constants });
    expect(analyzer.finish().result.capturedOS).toBe(expected);
  });

  it('does not invent an OS for absent, unsupported, or conflicting metadata', () => {
    expect(capturedOSFromMetadata({})).toBeUndefined();
    expect(capturedOSFromMetadata({ clientInfo: { os_type: 'Android: 14' } })).toBeUndefined();
    const analyzer = createNetlogStreamingAnalyzer();
    analyzer.applyMetadata({ systemInfo: { os: 'Windows 10' } });
    analyzer.applyMetadata({ constants: { clientInfo: { os_type: 'Linux: 6.8' } } });
    expect(analyzer.finish().result.capturedOS).toBeUndefined();
  });
});
