import { registerNetworkReportBudget, retainNetworkReportBudget, releaseNetworkReportBudget } from './networkReportBudgetOwnership';

it('holds one charge while stale relationship audits still reference an old report', () => {
  const report = {};
  const dispose = jest.fn();
  registerNetworkReportBudget(report, dispose);
  retainNetworkReportBudget(report);
  retainNetworkReportBudget(report);
  releaseNetworkReportBudget(report); // App publishes a new revision.
  expect(dispose).not.toHaveBeenCalled();
  releaseNetworkReportBudget(report); // One relation closes.
  expect(dispose).not.toHaveBeenCalled();
  releaseNetworkReportBudget(report); // Last audit closes.
  expect(dispose).toHaveBeenCalledTimes(1);
  releaseNetworkReportBudget(report);
  expect(dispose).toHaveBeenCalledTimes(1);
});
