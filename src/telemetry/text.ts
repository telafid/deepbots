import { maskSecrets } from "../policy/mask.ts";

/** Upper bound of every text span attribute (characters). */
export const TEXT_MAX = 32 * 1024;

/** Cuts `s` to `max` characters; a cut string ends with `…[truncated N chars]`. */
export function truncate(s: string, max: number = TEXT_MAX): string {
  return s.length <= max ? s : `${s.slice(0, max)}…[truncated ${s.length - max} chars]`;
}

/** Masks secrets in `v` (deep), serializes it (strings stay as is) and truncates the result. */
export function safeText(v: unknown, secrets: string[], max: number = TEXT_MAX): string {
  const masked = maskSecrets(v, secrets);
  let s: string;
  if (typeof masked === "string") s = masked;
  else {
    try { s = JSON.stringify(masked) ?? ""; } catch { s = String(masked); }
  }
  return truncate(s, max);
}

/** Upper bound of one message part's text inside a message list attribute. */
export const PART_MAX = 8 * 1024;

type MsgPart = Record<string, unknown>;
type Msg = { role?: unknown; parts?: MsgPart[] } & Record<string, unknown>;

/**
 * Serializes a message list for `gen_ai.input.messages` within `max` characters, as valid JSON.
 * A long conversation keeps its newest messages (the actual input of the call): older ones are
 * dropped and replaced by one marker message. Each text field of a part is cut to PART_MAX.
 */
export function safeMessages(messages: Msg[], secrets: string[], max: number = TEXT_MAX): { json: string; omitted: number } {
  const masked = maskSecrets(messages, secrets) as Msg[];
  const cutPart = (p: MsgPart): MsgPart => {
    const out: MsgPart = { ...p };
    for (const k of ["content", "arguments", "response"]) {
      const v = out[k];
      if (typeof v === "string") out[k] = truncate(v, PART_MAX);
      else if (v !== undefined && typeof v !== "number" && typeof v !== "boolean") {
        let s: string;
        try { s = JSON.stringify(v) ?? ""; } catch { s = String(v); }
        if (s.length > PART_MAX) out[k] = truncate(s, PART_MAX);
      }
    }
    return out;
  };
  const items = masked.map((m) => JSON.stringify({ ...m, parts: Array.isArray(m.parts) ? m.parts.map(cutPart) : m.parts }));
  const kept: string[] = [];
  let size = 2; // brackets
  const markerRoom = 120;
  for (let i = items.length - 1; i >= 0; i--) {
    const add = items[i]!.length + (kept.length ? 1 : 0);
    if (size + add + (i > 0 ? markerRoom : 0) > max && kept.length) break;
    kept.unshift(items[i]!);
    size += add;
  }
  const omitted = items.length - kept.length;
  if (omitted > 0) {
    kept.unshift(JSON.stringify({ role: "system", parts: [{ type: "text", content: `[deepbots: ${omitted} older messages omitted]` }] }));
  }
  return { json: `[${kept.join(",")}]`, omitted };
}
