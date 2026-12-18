import { resolveSecret } from "../config/env.ts";

/**
 * The global masking list: static values (known at startup), the values of every secret the store
 * cites (reloaded by `refresh`), and every value a live run resolved (`remember`). `list` is
 * synchronous and never shrinks because of an error: a failed load keeps the previous one, and a
 * remembered value survives every refresh.
 */
export class SecretCache {
  private loaded: string[] = [];
  private readonly remembered = new Set<string>();
  /** Refreshes run one after another, so an older load never overwrites a newer one. */
  private chain: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly load: () => Promise<string[]>, private readonly statics: string[]) {}

  list(): string[] {
    return [...new Set([...this.statics, ...this.loaded, ...this.remembered])].filter(Boolean);
  }

  /**
   * Reloads the store values. Starts a new load after any running one, so a caller that just
   * committed a write sees it. Never rejects: a failed load keeps the previous list.
   */
  refresh(): Promise<void> {
    const next = this.chain.then(async () => {
      try {
        this.loaded = await this.load();
      } catch {
        // Keep the previous list: masking must never get emptier because of an error.
      }
    });
    this.chain = next;
    return next;
  }

  /** Makes `value` maskable at once, for the life of the process. */
  remember(value: string): void {
    if (value) this.remembered.add(value);
  }

  start(intervalMs: number): void {
    if (this.timer) return;
    // refresh() never rejects, so the promise is safe to drop here.
    this.timer = setInterval(() => void this.refresh(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/**
 * `resolveSecret`, then `cache.remember(value)`: every value the host hands out is maskable before
 * it is used. Call it only after the scope check, exactly where `resolveSecret` would sit.
 * `env` undefined keeps `resolveSecret`'s own default.
 */
export function resolveKnownSecret(ref: string, env: NodeJS.ProcessEnv | undefined, cache: SecretCache): string {
  const value = resolveSecret(ref, env);
  cache.remember(value);
  return value;
}
