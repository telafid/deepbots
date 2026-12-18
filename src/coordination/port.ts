/** Who holds a thread lock: the replica id and the lock's number. Phase 2 uses it to fence stale writers. */
export interface Fence {
  replicaId: string;
  token: number;
}

/** Cross-run coordination: per-thread serialization and rate windows. See the storage backends spec. */
export interface Coordination {
  /** Runs `fn` alone on `threadId`; other threads do not wait. A throw releases the lock. */
  withThreadLock<T>(threadId: string, fn: (fence: Fence) => Promise<T>): Promise<T>;
  /** Counts one hit on `key` in its current fixed window of `windowMs` and returns the window's count. */
  takeRate(key: string, windowMs: number): Promise<{ count: number }>;
  close(): Promise<void>;
}
