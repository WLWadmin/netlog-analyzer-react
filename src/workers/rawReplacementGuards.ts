import { isWorkerTaskContext, isWorkerResourceRef, sameWorkerTask } from './protocols';
import type { WorkerReplacementIntent, WorkerReplacementReceipt, WorkerTaskContext } from './protocols';

export function sameReplacementIntent(a: WorkerReplacementIntent, b: WorkerReplacementIntent): boolean {
  return a.kind === b.kind && a.target.resourceId === b.target.resourceId
    && sameWorkerTask(a.target.owner, b.target.owner);
}

export function isReplacementIntent(value: unknown): value is WorkerReplacementIntent {
  return Boolean(value && typeof value === 'object' && 'kind' in value
    && (value.kind === 'har' || value.kind === 'netlog')
    && 'target' in value && isWorkerResourceRef(value.target) && value.target.kind === 'raw-store');
}

/** Receipt validity includes the actual old-slot observation, not merely a status word. */
export function replacementReceiptMatches(
  value: unknown,
  transaction: WorkerTaskContext,
  intent: WorkerReplacementIntent,
  candidateId?: string,
): value is WorkerReplacementReceipt {
  if (!value || typeof value !== 'object'
    || !('transaction' in value) || !isWorkerTaskContext(value.transaction)
    || !sameWorkerTask(value.transaction.task, transaction.task)
    || value.transaction.generation !== transaction.generation
    || !('intent' in value) || !isReplacementIntent(value.intent)
    || !sameReplacementIntent(value.intent, intent)
    || !('candidateId' in value) || typeof value.candidateId !== 'string' || !value.candidateId
    || (candidateId !== undefined && value.candidateId !== candidateId)
    || !('resources' in value) || !Array.isArray(value.resources)
    || !value.resources.every(resource => isWorkerResourceRef(resource)
      && sameWorkerTask(resource.owner, transaction.task)
      && resource.resourceId !== intent.target.resourceId)
    || !('oldEntryPresent' in value) || typeof value.oldEntryPresent !== 'boolean'
    || !('state' in value)) return false;
  if (value.state === 'committed') return !value.oldEntryPresent;
  if (value.state === 'prepared') return value.oldEntryPresent && value.resources.length === 0;
  return (value.state === 'rejected' || value.state === 'discarded' || value.state === 'unknown')
    && value.resources.length === 0;
}
