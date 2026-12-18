import type { Store } from "../store/port.ts";

export const INTERRUPTED = "interrupted by restart";

/**
 * Boot-time sweep. A run still `running` when the process starts was cut off by the previous
 * process, so it becomes `error`. A run in `waiting_approval` with no pending approval was cut off
 * between a decision and its resume (or expiry); nothing can resume it and it would block its
 * thread, so it becomes `error` too. Waiting runs with a pending approval keep their checkpoint and
 * stay resumable. Each run is swept atomically by the store: audit row first, then status. Call this
 * before any server listens or the scheduler starts. Returns the number of runs it closed.
 *
 * Actor: the audit actor union has no `system`; system actions use `operator`, as
 * `BotRunner.expireApprovals` already does.
 */
export async function sweepInterruptedRuns(store: Store): Promise<number> {
  return (await store.atomic.sweepInterrupted(INTERRUPTED)).length;
}
