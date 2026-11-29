import { parseLog } from './parser';
import { createNetlogStreamingAnalyzer } from './streamingAnalyzer';
import { qualityFixture } from './fixtures/fourPathFixtures';

it.each([false, true])('retains independently recorded endpoints and stages (streaming=%s)', streaming => {
  const raw = qualityFixture();
  const analyzer = createNetlogStreamingAnalyzer({ constants: raw.constants });
  raw.events.forEach(event => analyzer.accept(event));
  const result = streaming ? analyzer.finish().result : parseLog(raw).result;
  expect(result.qualityReport?.assessment?.availability).toBe('partial');
  expect(result.qualityReport?.issues[0].samples[0]).toMatchObject({ eventId: 5, jsonPath: '$.events[5].source.id' });
  expect(result.urlRequests[0]).toMatchObject({
    endTime: 250, duration: 150,
    timeline: { connect: { start: 110, end: 170, duration: 60 } },
    outcome: { terminalEventId: 4, terminalTime: 250, terminalCode: 0, state: 'unknown' },
    evidenceLimitations: expect.arrayContaining([expect.stringMatching(/隔离/)]),
  });
  expect(result.info.some(issue => issue.severity === 'ok')).toBe(false);
});

it('does not borrow an internal END as a request endpoint or invent zero duration', () => {
  const request = parseLog(qualityFixture(true)).result.urlRequests[0];
  expect(request.endTime).toBeUndefined();
  expect(request.duration).toBeUndefined();
  expect(request.timeline.connect).toEqual({ start: 110, end: 170, duration: 60 });
  expect(request.outcome?.state).toBe('incomplete');
});

it('leaves an unrelated known Source outside the restricted inference set', () => {
  const raw = qualityFixture();
  raw.events[5].source.id = 8;
  raw.events[5].time = 'invalid';
  const request = parseLog(raw).result.urlRequests[0];
  expect(request.duration).toBe(150);
  expect(request.timeline.connect?.duration).toBe(60);
  expect(request.outcome?.state).toBe('succeeded');
});
