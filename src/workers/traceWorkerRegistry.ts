import type { TraceWorkerTask } from './traceWorkerTask';

const activeTasks = new Map<string, { task: TraceWorkerTask; intakeTaskId?: string }>();

/** Unscoped callers retain the original single-session replacement semantics. */
export function cancelActiveTraceWorkerTask(ownerId = 'upload-task'): void {
  const entry = activeTasks.get(ownerId);
  activeTasks.delete(ownerId);
  entry?.task.cancel();
}

export function cancelTraceWorkerIntake(intakeTaskId: string): void {
  for (const [ownerId, entry] of activeTasks) {
    if (entry.intakeTaskId === intakeTaskId) cancelActiveTraceWorkerTask(ownerId);
  }
}

export function replaceActiveTraceWorkerTask(
  task: TraceWorkerTask,
  ownerId = 'upload-task',
  intakeTaskId?: string,
): TraceWorkerTask {
  cancelActiveTraceWorkerTask(ownerId);
  activeTasks.set(ownerId, { task, intakeTaskId });
  void (task.done ?? task.promise).finally(() => {
    // An old generation finishing must not unregister its replacement.
    if (activeTasks.get(ownerId)?.task === task) activeTasks.delete(ownerId);
  }).catch(() => {
    // The caller owns task.promise; this chain only clears the registry.
  });
  return task;
}
