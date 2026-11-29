/** Recognize only explicit desktop OS names in capture metadata. */
export type CapturedOS = 'windows' | 'macos' | 'linux';

function recognize(value: unknown): CapturedOS | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  if (/^windows(?:\b|_)/i.test(name)) return 'windows';
  if (/^(?:mac os x|macos|darwin)(?:\b|_)/i.test(name)) return 'macos';
  if (/^linux(?:\b|_)/i.test(name)) return 'linux';
  return undefined;
}

export function capturedOSFromMetadata(metadata: {
  constants?: { clientInfo?: { os_type?: unknown; os?: unknown } };
  clientInfo?: { os_type?: unknown; os?: unknown };
  systemInfo?: { os?: unknown; operating_system?: unknown };
}): CapturedOS | undefined {
  const candidates = [metadata.constants?.clientInfo?.os_type, metadata.constants?.clientInfo?.os,
    metadata.clientInfo?.os_type, metadata.clientInfo?.os,
    metadata.systemInfo?.os, metadata.systemInfo?.operating_system];
  const recognized = new Set(candidates.map(recognize).filter((value): value is CapturedOS => value !== undefined));
  // Conflicting metadata is not sufficient to choose terminal syntax.
  return recognized.size === 1 ? recognized.values().next().value : undefined;
}
