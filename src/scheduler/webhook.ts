import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type WebhookOpts = {
  /** Resolve a hostname to every A/AAAA address. Default: system resolver. */
  resolve?: (host: string) => Promise<string[]>;
  /** Tests only: allow loopback addresses (and plain http) so a local server can receive the POST. */
  allowLoopbackForTests?: boolean;
};

const defaultResolve = async (host: string): Promise<string[]> =>
  (await lookup(host, { all: true })).map((r) => r.address);

function v4Blocked(b: number[], loopbackOk: boolean): boolean {
  const [a, bb, c] = [b[0]!, b[1]!, b[2]!];
  if (a === 127) return !loopbackOk;
  return (
    // 192.0.0.0/24, the three documentation nets and 198.18.0.0/15 (benchmarking)
    (a === 192 && bb === 0 && (c === 0 || c === 2)) || (a === 198 && bb === 51 && c === 100) ||
    (a === 203 && bb === 0 && c === 113) || (a === 198 && (bb === 18 || bb === 19)) ||
    a === 0 || a === 10 || (a === 172 && bb >= 16 && bb <= 31) || (a === 192 && bb === 168) ||
    (a === 169 && bb === 254) || (a === 100 && bb >= 64 && bb <= 127) || a >= 224
  );
}

/** Expand an IPv6 literal to 8 16-bit groups; null when malformed. */
function v6Groups(ip: string): number[] | null {
  let s = ip.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    const p = m[2]!.split(".").map(Number);
    s = `${m[1]}${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array(fill).fill("0"), ...tail].map((g) => parseInt(g, 16));
  return all.length === 8 && all.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? all : null;
}

/** True when `ip` is not a public unicast address. Unparseable input counts as blocked. */
export function isBlockedAddress(ip: string, loopbackOk = false): boolean {
  const clean = ip.replace(/^\[|\]$/g, "");
  if (isIP(clean) === 4) return v4Blocked(clean.split(".").map(Number), loopbackOk);
  const g = isIP(clean) === 6 ? v6Groups(clean) : null;
  if (!g) return true;
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    // ::, ::1, ::ffff:a.b.c.d and the deprecated ::a.b.c.d
    if (g.slice(0, 7).every((x) => x === 0) && g[7]! <= 1) return g[7] === 0 || !loopbackOk;
    return v4Blocked([g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255], loopbackOk);
  }
  const first = g[0]!;
  // NAT64 (64:ff9b::/96, 64:ff9b:1::/48), 6to4 (2002::/16), Teredo (2001::/32) and documentation
  // (2001:db8::/32) embed or reach IPv4 space the checks above cannot see.
  if ((first === 0x64 && g[1] === 0xff9b) || first === 0x2002 || (first === 0x2001 && (g[1] === 0 || g[1] === 0xdb8))) return true;
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

/**
 * Validate a webhook target: https only, no credentials in the url, and every address the host
 * resolves to must be public. Call it again at delivery time (DNS can change after creation).
 */
export async function assertWebhookUrl(url: string, opts: WebhookOpts = {}): Promise<URL> {
  return (await resolveWebhookTarget(url, opts)).url;
}

/**
 * `assertWebhookUrl`, plus the checked address. Deliver to that address (see `pinnedFetch`): a second
 * DNS query at connection time could answer a private address (DNS rebinding).
 */
export async function resolveWebhookTarget(url: string, opts: WebhookOpts = {}): Promise<{ url: URL; address: string }> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error("webhook url is not a valid url"); }
  const test = opts.allowLoopbackForTests === true;
  if (u.protocol !== "https:" && !(test && u.protocol === "http:")) throw new Error("webhook url must be https");
  if (u.username || u.password) throw new Error("webhook url must not contain credentials");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error("webhook url has no host");
  const addrs = isIP(host) ? [host] : await (opts.resolve ?? defaultResolve)(host);
  if (!addrs.length) throw new Error(`webhook host does not resolve: ${host}`);
  for (const addr of addrs) {
    if (isBlockedAddress(addr, test)) throw new Error(`webhook host resolves to a blocked address: ${host}`);
  }
  return { url: u, address: addrs[0]! };
}
