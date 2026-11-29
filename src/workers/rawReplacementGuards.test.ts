import { replacementReceiptMatches } from './rawReplacementGuards';
import { RESOURCE_CONTRACT_VERSION } from './protocols';
import type { WorkerReplacementIntent, WorkerReplacementReceipt, WorkerTaskContext } from './protocols';

const transaction: WorkerTaskContext = {
  contractVersion: RESOURCE_CONTRACT_VERSION, generation: 0,
  task: { workerId: 'W', workerEpoch: 1, fileId: 'B', revision: 1, taskId: 'parse-B' },
};
const intent: WorkerReplacementIntent = {
  kind: 'har', target: {
    kind: 'raw-store', resourceId: 'old', rawDataId: 'old',
    owner: { ...transaction.task, fileId: 'A', taskId: 'parse-A', ownerKind: 'file-revision' },
  },
};
const receipt: WorkerReplacementReceipt = {
  transaction, intent, candidateId: 'new', state: 'committed', oldEntryPresent: false,
  resources: [{
    kind: 'raw-store', resourceId: 'new', rawDataId: 'new',
    owner: { ...transaction.task, ownerKind: 'file-revision' },
  }],
};

it('requires observed old-slot removal for a committed receipt and the original transaction', () => {
  expect(replacementReceiptMatches(receipt, transaction, intent, 'new')).toBe(true);
  expect(replacementReceiptMatches({ ...receipt, oldEntryPresent: true }, transaction, intent, 'new')).toBe(false);
  expect(replacementReceiptMatches({ ...receipt, candidateId: 'another' }, transaction, intent, 'new')).toBe(false);
});

it.each(['workerEpoch', 'revision', 'fileId', 'taskId'] as const)(
  'rejects a receipt for another %s instead of completing the original update', field => {
    const value = receipt.transaction.task[field];
    const changed = { ...receipt, transaction: { ...transaction, task: {
      ...transaction.task, [field]: typeof value === 'number' ? value + 1 : `${value}-other`,
    } } };
    expect(replacementReceiptMatches(changed, transaction, intent, 'new')).toBe(false);
  },
);

it('rejects a different target owner, generation and candidate resource owner', () => {
  expect(replacementReceiptMatches({ ...receipt, intent: { ...intent, target: {
    ...intent.target, owner: { ...intent.target.owner, revision: 2 },
  } } }, transaction, intent, 'new')).toBe(false);
  expect(replacementReceiptMatches({ ...receipt, transaction: { ...transaction, generation: 1 } },
    transaction, intent, 'new')).toBe(false);
  expect(replacementReceiptMatches({ ...receipt, resources: [{
    ...receipt.resources[0], owner: intent.target.owner,
  }] }, transaction, intent, 'new')).toBe(false);
});

it('keeps prepared and unknown separate from a committed or confirmed-discarded result', () => {
  const prepared = { ...receipt, state: 'prepared', resources: [], oldEntryPresent: true };
  expect(replacementReceiptMatches(prepared, transaction, intent, 'new')).toBe(true);
  expect(replacementReceiptMatches({ ...prepared, oldEntryPresent: false }, transaction, intent, 'new')).toBe(false);
  expect(replacementReceiptMatches({ ...prepared, resources: receipt.resources }, transaction, intent, 'new')).toBe(false);
  expect(replacementReceiptMatches({ ...prepared, state: 'unknown' }, transaction, intent, 'new')).toBe(true);
});
