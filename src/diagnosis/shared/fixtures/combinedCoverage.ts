/** Two original URL_REQUEST sources on one host; only one records an error.
 * Shared by coverage and real App/Worker regressions to keep IDs identical. */
export function combinedCoverageFixture(errorSourceId = 8, startTime = 1000, duplicate = false) {
  const origin = Date.parse('2026-07-12T00:00:00.000Z');
  const har = {
    log: {
      version: '1.2', creator: { name: 'Synthetic', version: '1' },
      entries: [{
        startedDateTime: new Date(origin + 1000).toISOString(), time: 100,
        request: { method: 'GET', url: 'https://api.example.test/shared', headers: [], cookies: [], queryString: [] },
        response: { status: 0, statusText: '', headers: [], cookies: [], content: { size: 0, mimeType: '' } },
        timings: { blocked: 0, dns: 0, connect: 0, ssl: 0, send: 0, wait: 0, receive: 0 },
      }],
      comment: 'Original HAR coverage fixture',
    },
  };
  const netlog = {
    constants: {
      timeTickOffset: origin,
      logEventTypes: { REQUEST_ALIVE: 1, URL_REQUEST_START_JOB: 2 },
      logSourceType: { URL_REQUEST: 1 },
    },
    events: [7, 8].flatMap(id => [
      { time: String(startTime), type: 1, source: { id, type: 1 }, phase: 1 },
      { time: String(startTime), type: 2, source: { id, type: 1 }, phase: 1,
        params: { url: `https://api.example.test/${id === 7 || duplicate ? 'shared' : 'other'}`, method: 'GET' } },
      { time: String(startTime + 100), type: 1, source: { id, type: 1 }, phase: 2,
        params: id === errorSourceId ? { net_error: -101 } : {} },
    ]),
    comment: 'Original NetLog coverage fixture',
  };
  return { har, netlog };
}
