import type { WorkerTaskContext } from './protocols';

export const NETWORK_BUDGET_VERSION = 'har-netlog-budget-v1' as const;

export interface NetworkBudgetPolicy {
  /** null means uncalibrated: retain the production raw-store item guard. */
  capacityBytes: number | null;
  maxRawItems: number;
  queryReserveBytes: number;
  gcReserveBytes: number;
  graphByteMultiplier: number;
  workspaceFloorBytes: number;
}

// These accounting coefficients are provisional, not measured browser heap bytes.
// No production byte threshold or removal of the two-owner guard is enabled here.
export const NETWORK_BUDGET_POLICY: NetworkBudgetPolicy = {
  capacityBytes: null, maxRawItems: 2, queryReserveBytes: 0, gcReserveBytes: 0,
  graphByteMultiplier: 256, workspaceFloorBytes: 262144,
};

export interface NetworkBudgetSnapshot {
  version: typeof NETWORK_BUDGET_VERSION;
  calibrated: boolean;
  workerBytes: number;
  reportBytes: number;
  reservedBytes: number;
  pendingReleaseBytes: number;
  totalBytes: number;
  capacityBytes: number | null;
  epochState: 'active' | 'lost';
  externalReportBytes: number;
}

/** Estimate one memory domain without stringify, copying raw, or counting aliases twice.
 * Buffer capacity is exact; object/string coefficients need desktop calibration.
 * The traversal's identity set/work stack are covered by the task workspace.
 */
export function estimateNetworkGraph(...roots: unknown[]): number {
  const seen = new Set<object>();
  const pending = [...roots];
  let bytes = 0;
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') { bytes += 24 + value.length * 2; continue; }
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    bytes += 64;
    if (value instanceof ArrayBuffer) { bytes += value.byteLength; continue; }
    if (ArrayBuffer.isView(value)) { pending.push(value.buffer); continue; }
    if (typeof Blob !== 'undefined' && value instanceof Blob) { bytes += value.size; continue; }
    if (value instanceof Map) {
      bytes += value.size * 48;
      value.forEach((entry, key) => { pending.push(key, entry); });
    } else if (value instanceof Set) {
      bytes += value.size * 32;
      value.forEach(entry => pending.push(entry));
    } else {
      for (const key of Object.keys(value)) {
        bytes += 16 + key.length * 2;
        pending.push((value as Record<string, unknown>)[key]);
      }
    }
  }
  return bytes;
}

export function networkTaskPeak(policy: NetworkBudgetPolicy, inputBytes: number, dataset: boolean): number {
  if (!Number.isSafeInteger(inputBytes) || inputBytes < 0) throw new Error('resource-stop：无法估算输入占用');
  // Full text chunks + joined text + raw + Worker report + main clone + graph walk.
  // Dataset adds the first eleven column chunks and a conservative posting workspace.
  const peak = policy.workspaceFloorBytes + inputBytes * policy.graphByteMultiplier
    + (dataset ? 50 * 65536 + inputBytes * 64 : 0);
  if (!Number.isSafeInteger(peak)) throw new Error('resource-stop：输入占用超出可估算范围');
  return peak;
}

export function createNetworkResourceBudget(policy: NetworkBudgetPolicy) {
  const reservations = new Map<string, { context: WorkerTaskContext; bytes: number; allocated: number;
    reportPublished?: boolean; committed?: boolean }>();
  const workers = new Map<string, { bytes: number; pending: boolean }>();
  const reports = new Map<string, number>();
  let externalReportBytes = 0;
  const snapshot = (): NetworkBudgetSnapshot => {
    const workerBytes = Array.from(workers.values()).reduce((n, entry) => n + entry.bytes, 0);
    const reportBytes = Array.from(reports.values()).reduce((n, bytes) => n + bytes, 0);
    const reservedBytes = Array.from(reservations.values()).reduce((n, entry) => n + entry.bytes, 0);
    return { version: NETWORK_BUDGET_VERSION, calibrated: policy.capacityBytes !== null,
      workerBytes, reportBytes, reservedBytes,
      pendingReleaseBytes: Array.from(workers.values()).reduce((n, entry) => n + (entry.pending ? entry.bytes : 0), 0),
      totalBytes: workerBytes + reportBytes + reservedBytes + externalReportBytes + policy.queryReserveBytes + policy.gcReserveBytes,
      epochState: 'active', externalReportBytes,
      capacityBytes: policy.capacityBytes };
  };
  const ensure = (additional: number) => {
    const state = snapshot();
    if (policy.capacityBytes !== null && state.totalBytes + additional > policy.capacityBytes) {
      throw new Error(`resource-stop：本次操作预计新增 ${additional} 字节，已有预算占用 ${state.totalBytes} 字节，限额 ${policy.capacityBytes} 字节；请先释放不再使用的来源，原证据已保留`);
    }
  };
  return {
    snapshot,
    setExternalReportBytes(bytes: number) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('resource-stop：主线程跨实例预算无效');
      externalReportBytes = bytes;
    },
    reserve(context: WorkerTaskContext, bytes: number) {
      if (reservations.has(context.task.taskId)) throw new Error('resource-stop：预算任务重复');
      ensure(bytes);
      reservations.set(context.task.taskId, { context, bytes, allocated: 0 });
    },
    /** Called before allocating column capacity, not after a chunk has already grown. */
    allocate(taskId: string, bytes: number) {
      const entry = reservations.get(taskId);
      if (!entry) return;
      const next = entry.allocated + bytes;
      if (next > entry.bytes) {
        ensure(next - entry.bytes);
        entry.bytes = next;
      }
      entry.allocated = next;
    },
    check(taskId: string, bytes: number) {
      const entry = reservations.get(taskId);
      if (!entry) return;
      if (bytes > entry.bytes) { ensure(bytes - entry.bytes); entry.bytes = bytes; }
    },
    publishReport(taskId: string, bytes: number) {
      const entry = reservations.get(taskId);
      if (!entry || entry.reportPublished) return;
      this.check(taskId, bytes);
      entry.bytes -= bytes;
      entry.reportPublished = true;
      reports.set(taskId, bytes);
    },
    /** Transfer candidate cost out of P, keeping workspace until reader/task settlement.
     * The main clone has its own lifetime, even after a prepared candidate is discarded.
     */
    commit(taskId: string, resources: Array<{ id: string; bytes: number }>, reportBytes: number) {
      const entry = reservations.get(taskId);
      if (!entry || entry.committed) return;
      const cost = resources.reduce((n, item) => n + item.bytes, entry.reportPublished ? 0 : reportBytes);
      this.check(taskId, cost);
      entry.bytes -= cost;
      entry.committed = true;
      for (const item of resources) workers.set(item.id, { bytes: item.bytes, pending: false });
      if (reportBytes && !entry.reportPublished) reports.set(taskId, reportBytes);
    },
    settled(taskId: string, readerState: string) {
      if (readerState === 'closed' || readerState === 'not-applicable') reservations.delete(taskId);
    },
    requestRelease(resourceId: string) {
      const entry = workers.get(resourceId);
      if (entry) entry.pending = true;
    },
    /** Only the matching observed ACK authorizes retirement, including deferred retries. */
    confirmRelease(resourceId: string) { workers.delete(resourceId); },
    releaseReport(taskId: string) { reports.delete(taskId); },
  };
}
