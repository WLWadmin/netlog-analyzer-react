// Main-thread aliases share one report charge. Relations retain the same object,
// including stale revision audits; they do not create new evidence owners.
const reports = new WeakMap<object, { references: number; dispose: () => void }>();

export function registerNetworkReportBudget(result: object, dispose: () => void): void {
  if (!reports.has(result)) reports.set(result, { references: 1, dispose });
}

export function retainNetworkReportBudget(result: object): void {
  const entry = reports.get(result);
  if (entry) entry.references += 1;
}

export function releaseNetworkReportBudget(result: object): void {
  const entry = reports.get(result);
  if (!entry) return;
  entry.references -= 1;
  if (entry.references > 0) return;
  reports.delete(result);
  entry.dispose();
}
