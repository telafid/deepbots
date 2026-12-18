/** What the console says about the live feed's horizon. */
export type FeedLagState = "ok" | "late" | "unknown";

/** The feed counts as late once its horizon has been held back this long. */
export const LAG_ALERT_MS = 30_000;

export const FEED_LAG_TEXT: Record<Exclude<FeedLagState, "ok">, string> = {
  late: "Os eventos ao vivo estão atrasados.",
  unknown: "Atraso dos eventos desconhecido.",
};

/**
 * Reads `GET /api/events/lag`. `lagMs: null` means the API cannot see every writer (the database
 * role lacks pg_read_all_stats): unknown, never healthy.
 */
export function feedLagState(res: { lagMs: number | null }): FeedLagState {
  if (res.lagMs === null || !Number.isFinite(res.lagMs)) return "unknown";
  return res.lagMs > LAG_ALERT_MS ? "late" : "ok";
}
