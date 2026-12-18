/** pt-BR formatting for the console. */

const int = new Intl.NumberFormat("pt-BR");
const one = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${one.format(n / 1_000_000)} mi tokens`;
  if (n >= 1_000) return `${one.format(n / 1_000)} mil tokens`;
  return `${int.format(n)} tokens`;
}

/** "US$ 0,0041" for small values, "US$ 1,23" from a dollar up. */
export function formatUsd(v: number): string {
  const digits = v >= 1 ? 2 : 4;
  return `US$ ${v.toFixed(digits).replace(".", ",")}`;
}

/** "45s", "2m 03s", "1h 04m". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** "agora", "há 3 min", "há 2 h", "há 4 dias". */
export function formatAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 45) return "agora";
  const m = Math.round(s / 60);
  if (m < 60) return `há ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `há ${h} h`;
  const d = Math.round(h / 24);
  return `há ${d} ${d === 1 ? "dia" : "dias"}`;
}

const clock = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dayClock = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

export function formatClock(iso: string): string {
  return clock.format(new Date(iso));
}

export function formatStamp(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  return now - d.getTime() < 20 * 3600_000 ? clock.format(d) : dayClock.format(d);
}

export function plural(n: number, one: string, many: string): string {
  return `${int.format(n)} ${n === 1 ? one : many}`;
}

/** One-line preview of any value, cut at `max` chars. */
export function preview(v: unknown, max = 120): string {
  if (v === undefined || v === null) return "";
  let s = typeof v === "string" ? v : safeJson(v, 0);
  s = s.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Pretty full text for an expanded view. */
export function full(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") {
    try {
      return safeJson(JSON.parse(v), 2);
    } catch {
      return v;
    }
  }
  return safeJson(v, 2);
}

function safeJson(v: unknown, space: number): string {
  try {
    return JSON.stringify(v, null, space) ?? String(v);
  } catch {
    return String(v);
  }
}

const hm = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" });
const dm = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit" });
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** Agent list: "07:47" today, "ontem", then "16/12". */
export function listTime(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const today = new Date(now);
  if (dayKey(d) === dayKey(today)) return hm.format(d);
  const y = new Date(now - 86_400_000);
  return dayKey(d) === dayKey(y) ? "ontem" : dm.format(d);
}

/** Chat separator: "Hoje, 07:47", "Ontem, 18:02", "16 de dez., 09:10". */
export function dayLabel(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (dayKey(d) === dayKey(new Date(now))) return `Hoje, ${hm.format(d)}`;
  if (dayKey(d) === dayKey(new Date(now - 86_400_000))) return `Ontem, ${hm.format(d)}`;
  return `${new Intl.DateTimeFormat("pt-BR", { day: "numeric", month: "short" }).format(d)}, ${hm.format(d)}`;
}

export const sameDay = (a: string, b: string) => dayKey(new Date(a)) === dayKey(new Date(b));

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${one.format(n / 1024)} KB`;
}

/** "07:47". */
export const formatHm = (iso: string) => hm.format(new Date(iso));

/** Markdown reduced to one plain line, for previews. */
export function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, " ")
    .replace(/[*_`]+/g, "")
    .replace(/[#>|]+/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
