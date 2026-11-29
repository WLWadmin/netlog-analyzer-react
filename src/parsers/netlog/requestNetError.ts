const NON_TERMINAL_REQUEST_NET_ERRORS = new Set([
  -1,   // ERR_IO_PENDING
  -173, // ERR_WS_UPGRADE
  -406, // ERR_CACHE_RACE
]);

/** Only an explicit decimal Chromium net_error is a result, including zero. */
export function readRequestNetError(raw: unknown): number | undefined {
  const code = typeof raw === 'number' ? raw
    : typeof raw === 'string' && /^-?\d+$/.test(raw.trim()) ? Number(raw) : undefined;
  return code !== undefined && Number.isSafeInteger(code) ? code : undefined;
}

export function isRequestFailureNetError(code: number): boolean {
  return code < 0 && code !== -3 && !NON_TERMINAL_REQUEST_NET_ERRORS.has(code);
}
