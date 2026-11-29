let cancelTasks: ((intakeTaskId: string) => void) | undefined;
const cancelledIntakes = new Set<string>();

export interface AnalysisHeavyTicket {
  state: 'queued' | 'running' | 'released';
  settled: Promise<void>;
  cancelQueued(): boolean;
  release(): void;
}

export const MAX_ANALYSIS_HEAVY_WAITING = 32;

/** Shared admission budget across network and dedicated Trace Workers.
 * A running ticket is returned only on real settlement/stop or loss of its instance.
 * A timeout/cancel intent alone does not grant another heavy parser admission.
 */
export function createAnalysisHeavyScheduler() {
  let active: AnalysisHeavyTicket | undefined;
  const waiting = new Map<string, { ticket: AnalysisHeavyTicket; start: () => void }>();
  function advance() {
    const next = waiting.entries().next().value;
    if (!next) { active = undefined; return; }
    waiting.delete(next[0]);
    const ticket: AnalysisHeavyTicket = next[1].ticket;
    active = ticket;
    ticket.state = 'running';
    next[1].start();
  }
  return (ownerId: string, start: () => void, queued?: () => void): AnalysisHeavyTicket => {
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const ticket: AnalysisHeavyTicket = {
      state: active ? 'queued' : 'running',
      settled,
      cancelQueued() {
        if (ticket.state !== 'queued') return false;
        if (waiting.get(ownerId)?.ticket === ticket) waiting.delete(ownerId);
        ticket.state = 'released';
        settle();
        return true;
      },
      release() {
        if (ticket.state === 'released') return;
        if (ticket.cancelQueued()) return;
        ticket.state = 'released';
        settle();
        if (active === ticket) advance();
      },
    };
    if (active) {
      // The host cancels an obsolete generation before admitting its replacement.
      // Never silently drop a queued Promise or create a second heavy reader.
      if (waiting.has(ownerId)) throw new Error('文件已有排队中的重解析');
      if (waiting.size >= MAX_ANALYSIS_HEAVY_WAITING) {
        throw new Error('resource-stop：重解析等候队列已满，请等待或取消排队任务');
      }
      waiting.set(ownerId, { ticket, start });
      queued?.();
    } else {
      active = ticket;
      start();
    }
    return ticket;
  };
}

export const scheduleAnalysisHeavyTask = createAnalysisHeavyScheduler();

const intakeTickets = new Map<string, Set<AnalysisHeavyTicket>>();

/** Observe the existing admission ticket; cancellation intent never settles it. */
export function trackAnalysisIntakeTicket(intakeTaskId: string | undefined, ticket: AnalysisHeavyTicket): void {
  if (!intakeTaskId) return;
  const tickets = intakeTickets.get(intakeTaskId) ?? new Set<AnalysisHeavyTicket>();
  tickets.add(ticket);
  intakeTickets.set(intakeTaskId, tickets);
  void ticket.settled.then(() => {
    tickets.delete(ticket);
    if (!tickets.size && intakeTickets.get(intakeTaskId) === tickets) intakeTickets.delete(intakeTaskId);
  });
}

export async function waitForAnalysisIntakeSettlement(intakeTaskId: string): Promise<void> {
  const tickets = intakeTickets.get(intakeTaskId);
  if (tickets) await Promise.all([...tickets].map(ticket => ticket.settled));
}

export function beginAnalysisWorkerTask(intakeTaskId: string): void {
  cancelledIntakes.delete(intakeTaskId);
}

export function isAnalysisWorkerTaskCancelled(intakeTaskId: string): boolean {
  return cancelledIntakes.has(intakeTaskId);
}

export function registerAnalysisWorkerCancellation(cancel: (intakeTaskId: string) => void): void {
  cancelTasks = cancel;
}

/** An intake owns its parse RPCs, not the shared Worker or another file's Dataset. */
export function cancelActiveAnalysisWorkerTasks(intakeTaskId: string): void {
  cancelledIntakes.add(intakeTaskId);
  cancelTasks?.(intakeTaskId);
}
