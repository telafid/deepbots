import type { Coordination, Fence } from "./port.ts";

/**
 * Coordination inside one process. Every BotRunner and every inbound mount that share this object
 * share its locks and windows; separate processes are not covered.
 */
export class MemoryCoordination implements Coordination {
  private readonly threads = new Map<string, Promise<unknown>>();
  private readonly buckets = new Map<string, { start: number; count: number }>();
  private readonly replicaId: string;
  private readonly now: () => number;
  private token = 0;

  constructor(opts: { replicaId?: string; now?: () => number } = {}) {
    this.replicaId = opts.replicaId ?? "local";
    this.now = opts.now ?? Date.now;
  }

  withThreadLock<T>(threadId: string, fn: (fence: Fence) => Promise<T>): Promise<T> {
    // The queue slot is taken synchronously, so calls on one thread run in call order.
    const prev = this.threads.get(threadId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => fn({ replicaId: this.replicaId, token: ++this.token }));
    const tail = next.catch(() => {});
    this.threads.set(threadId, tail);
    void tail.then(() => { if (this.threads.get(threadId) === tail) this.threads.delete(threadId); });
    return next;
  }

  takeRate(key: string, windowMs: number): Promise<{ count: number }> {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b || t - b.start >= windowMs) this.buckets.set(key, (b = { start: t, count: 0 }));
    b.count++;
    return Promise.resolve({ count: b.count });
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
