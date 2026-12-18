/**
 * Captures the gateway's per-call cost. LiteLLM sends `x-litellm-response-cost` (USD) on each
 * chat completion; the JSON body carries the completion `id`, which @langchain/openai copies to
 * the output AIMessage `id`. The callback handler looks the cost up by that id.
 */
const COST_MAX = 1000;
const costs = new Map<string, number>();

/** Stores `id -> cost`, dropping the oldest entry beyond 1000. */
export function recordCost(id: string, usd: number): void {
  costs.delete(id);
  costs.set(id, usd);
  while (costs.size > COST_MAX) costs.delete(costs.keys().next().value!);
}

/** Cost of a completion id, removed on read. `undefined` when the gateway did not report one. */
export function takeCost(id: string | undefined): number | undefined {
  if (!id) return undefined;
  const usd = costs.get(id);
  costs.delete(id);
  return usd;
}

/**
 * `fetch` for the OpenAI client. It reads the cost header and the JSON `id` from a clone, so the
 * original body is left to the SDK. Streaming and non-JSON responses pass through unchanged.
 */
export const costCapturingFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  try {
    const header = res.headers.get("x-litellm-response-cost");
    const usd = header == null ? NaN : Number.parseFloat(header);
    if (Number.isFinite(usd) && res.ok && (res.headers.get("content-type") ?? "").includes("application/json")) {
      const body = (await res.clone().json()) as { id?: unknown };
      if (typeof body?.id === "string") recordCost(body.id, usd);
    }
  } catch {
    // Cost capture is best effort; never break the model call.
  }
  return res;
};
