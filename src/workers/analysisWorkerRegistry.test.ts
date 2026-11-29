import { createAnalysisHeavyScheduler, MAX_ANALYSIS_HEAVY_WAITING, trackAnalysisIntakeTicket, waitForAnalysisIntakeSettlement } from './analysisWorkerRegistry';

it('bounds waiting across owners and admits a replacement only after actual settlement', () => {
  const schedule = createAnalysisHeavyScheduler();
  const active = schedule('A', jest.fn());
  const starts = Array.from({ length: MAX_ANALYSIS_HEAVY_WAITING }, () => jest.fn());
  const waiting = starts.map((start, index) => schedule(`B-${index}`, start));
  expect(() => schedule('overflow', jest.fn())).toThrow('resource-stop');
  expect(() => schedule('B-1', jest.fn())).toThrow('已有排队');
  expect(waiting[0].cancelQueued()).toBe(true);
  const replacement = schedule('replacement', jest.fn());
  expect(replacement.state).toBe('queued');
  expect(starts.every(start => start.mock.calls.length === 0)).toBe(true);
  active.release();
  expect(starts[1]).toHaveBeenCalledTimes(1);
  waiting.slice(1).forEach(ticket => ticket.release());
  expect(replacement.state).toBe('running');
  replacement.release();
});

it('observes intake settlement only when the real ticket returns', async () => {
  const schedule = createAnalysisHeavyScheduler();
  const active = schedule('active', jest.fn());
  const queued = schedule('queued', jest.fn());
  trackAnalysisIntakeTicket('intake-A', active);
  trackAnalysisIntakeTicket('intake-B', queued);
  const stoppedA = jest.fn(), stoppedB = jest.fn();
  const doneA = waitForAnalysisIntakeSettlement('intake-A').then(stoppedA);
  const doneB = waitForAnalysisIntakeSettlement('intake-B').then(stoppedB);
  await Promise.resolve();
  expect(stoppedA).not.toHaveBeenCalled();
  expect(stoppedB).not.toHaveBeenCalled();
  expect(active.cancelQueued()).toBe(false);
  expect(queued.cancelQueued()).toBe(true);
  await doneB;
  expect(stoppedB).toHaveBeenCalledTimes(1);
  expect(stoppedA).not.toHaveBeenCalled();
  active.release();
  await doneA;
  expect(stoppedA).toHaveBeenCalledTimes(1);
});
