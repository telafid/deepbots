const HOUR_US = 3_600_000_000;

/**
 * Jaeger search for one run. Jaeger v2 refuses a search without a time window, so the link
 * carries one: from an hour before the run started to an hour after it ended (or now).
 */
export function traceUrl(jaegerUrl: string, runId: string, startedAt?: string, endedAt?: string): string {
  const base = jaegerUrl.replace(/\/+$/, "");
  const tags = encodeURIComponent(JSON.stringify({ "deepbots.run_id": runId }));
  const startMs = startedAt ? Date.parse(startedAt) : Date.now();
  const endMs = endedAt ? Date.parse(endedAt) : Date.now();
  const start = Math.round(startMs * 1000) - HOUR_US;
  const end = Math.round(Math.max(endMs, startMs) * 1000) + HOUR_US;
  return `${base}/search?service=deepbots&tags=${tags}&lookback=custom&start=${start}&end=${end}&limit=20`;
}
