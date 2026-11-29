import { createNetworkResourceBudget, estimateNetworkGraph, networkTaskPeak, NETWORK_BUDGET_POLICY } from './networkResourceBudget';
import { RESOURCE_CONTRACT_VERSION, type WorkerTaskContext } from './protocols';
import { ChunkedNumericColumn } from './chunkedNumericColumn';

const context = (taskId: string): WorkerTaskContext => ({
  contractVersion: RESOURCE_CONTRACT_VERSION, generation: 0,
  task: { fileId: taskId, taskId, revision: 1, workerId: 'test-worker', workerEpoch: 1 },
});
const policy = { ...NETWORK_BUDGET_POLICY, capacityBytes: 1000, maxRawItems: 8 };

it('keeps production two-owner admission until a byte policy is calibrated', () => {
  expect(NETWORK_BUDGET_POLICY.capacityBytes).toBeNull();
  expect(NETWORK_BUDGET_POLICY.maxRawItems).toBe(2);
  expect(networkTaskPeak(NETWORK_BUDGET_POLICY, 401, true)).toBeGreaterThan(2490404);
});

it('reserves the replacement peak above existing raw, report and Dataset without evicting them', () => {
  const budget = createNetworkResourceBudget(policy);
  budget.reserve(context('old'), 600);
  budget.commit('old', [{ id: 'raw', bytes: 100 }, { id: 'dataset', bytes: 300 }], 100);
  budget.settled('old', 'closed');
  expect(() => budget.reserve(context('new'), 501)).toThrow('resource-stop');
  expect(budget.snapshot()).toMatchObject({ workerBytes: 400, reportBytes: 100, reservedBytes: 0 });
  budget.reserve(context('new'), 500);
  // Prepared candidate is covered by P; a timeout or unconfirmed stop cannot refund it.
  budget.settled('new', 'unconfirmed');
  expect(budget.snapshot().totalBytes).toBe(1000);
  budget.settled('new', 'closed');
  expect(budget.snapshot().totalBytes).toBe(500);
});

it('transfers committed candidates once and retains deferred/unobserved release charges', () => {
  const budget = createNetworkResourceBudget(policy);
  budget.reserve(context('a'), 600);
  budget.commit('a', [{ id: 'raw-a', bytes: 200 }], 100);
  budget.commit('a', [{ id: 'raw-a', bytes: 200 }], 100);
  expect(budget.snapshot()).toMatchObject({ workerBytes: 200, reportBytes: 100, reservedBytes: 300 });
  budget.requestRelease('raw-a');
  budget.settled('a', 'unconfirmed');
  expect(budget.snapshot()).toMatchObject({ totalBytes: 600, pendingReleaseBytes: 200 });
  budget.settled('a', 'closed');
  expect(budget.snapshot().totalBytes).toBe(300);
  budget.confirmRelease('raw-a');
  budget.confirmRelease('raw-a');
  expect(budget.snapshot().totalBytes).toBe(100);
  budget.releaseReport('a');
  budget.releaseReport('a');
  expect(budget.snapshot().totalBytes).toBe(0);
});

it('does not refund a prepared main clone when the Worker candidate stops', () => {
  const budget = createNetworkResourceBudget(policy);
  budget.reserve(context('candidate'), 600);
  budget.publishReport('candidate', 100);
  expect(budget.snapshot()).toMatchObject({ reportBytes: 100, reservedBytes: 500 });
  budget.settled('candidate', 'closed');
  expect(budget.snapshot().totalBytes).toBe(100);
  budget.releaseReport('candidate');
  expect(budget.snapshot().totalBytes).toBe(0);
});

it('includes reports retained by the main thread after an older Worker epoch is lost', () => {
  const budget = createNetworkResourceBudget(policy);
  budget.setExternalReportBytes(600);
  expect(() => budget.reserve(context('next-epoch'), 401)).toThrow('resource-stop');
  budget.setExternalReportBytes(0); // Main owners, including audits, have disposed their reports.
  budget.reserve(context('next-epoch'), 401);
  expect(budget.snapshot().externalReportBytes).toBe(0);
});

it('checks capacity before a column allocates its next chunk', () => {
  const budget = createNetworkResourceBudget(policy);
  budget.reserve(context('index'), 512);
  const column = new ChunkedNumericColumn(Float64Array, 64, bytes => budget.allocate('index', bytes));
  for (let i = 0; i < 64; i++) column.push(i);
  expect(column.chunkCount).toBe(1);
  expect(() => {
    budget.reserve(context('other'), 1);
    column.push(64);
  }).toThrow('resource-stop');
  expect(column.chunkCount).toBe(1);
  expect(column.length).toBe(64);
});

it('counts aliases once within a domain and counts unique allocated buffers at capacity', () => {
  const params = { marker: 'synthetic' };
  expect(estimateNetworkGraph({ a: params, b: params })).toBeLessThan(
    estimateNetworkGraph({ a: params, b: { ...params } }));
  const buffer = new ArrayBuffer(2490368);
  expect(estimateNetworkGraph(new Uint8Array(buffer), new Uint32Array(buffer))).toBe(2490368 + 192);
});
