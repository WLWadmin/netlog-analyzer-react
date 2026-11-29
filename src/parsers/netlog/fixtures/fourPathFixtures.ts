export const qualityFixture = (stageOnly = false) => ({
  constants: {
    timeTickOffset: 1741095022562,
    logEventTypes: { REQUEST_ALIVE: 9001, URL_REQUEST_START_JOB: 9002, TCP_CONNECT: 9003 },
    logSourceType: { URL_REQUEST: 8001 },
  },
  events: [
    { time: '100', type: 9001, source: { id: 7, type: 8001 }, phase: 1, params: {} },
    { time: '100', type: 9002, source: { id: 7, type: 8001 }, phase: 1, params: { url: 'https://example.test/normal', method: 'GET' } },
    { time: '110', type: 9003, source: { id: 7, type: 8001 }, phase: 1, params: {} },
    { time: '170', type: 9003, source: { id: 7, type: 8001 }, phase: 2, params: {} },
    ...(!stageOnly ? [
      { time: '250', type: 9001, source: { id: 7, type: 8001 }, phase: 2, params: { net_error: 0 } },
      { time: '180', type: 9002, source: { id: -1, type: 8001 }, phase: 0, params: { marker: 'quarantined-original' } },
    ] : []),
  ],
});

export function exactFilterFixture() {
  const raw = qualityFixture();
  return {
    constants: {
      ...raw.constants,
      logEventTypes: { ...raw.constants.logEventTypes, SSL_CONNECT: 9004, TEST_MARKER: 9005 },
    },
    events: [
      ...raw.events.slice(0, 5),
      { time: '260', type: 9004, source: { id: 8, type: 8001 }, phase: 2,
        params: { net_error: -202, marker: 'original-TLS-event' } },
      ...Array.from({ length: 18 }, (_, index) => ({
        time: String(300 + index), type: 9005, source: { id: index % 2 ? 8 : 7, type: 8001 },
        phase: 0, params: {},
      })),
    ],
  };
}
