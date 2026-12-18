import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { parseCapability, type Capability } from "../policy/capabilities.ts";
import { isBlockedAddress } from "../scheduler/webhook.ts";

/** Patterns a navigation is checked against. Deny wins over allow. */
export type BrowserPolicy = {
  /** Granted `browser:` patterns, already filtered by `browserPatterns`. */
  patterns: string[];
  /** `browser:` patterns of the global deny list. */
  denyPatterns: string[];
  /** Tests only; never set from Config or env. Allows http, any port, localhost and loopback addresses. */
  allowLoopbackForTests?: boolean;
};

export type Resolve = (host: string) => Promise<string[]>;

const DNS_TIMEOUT_MS = 10_000;

export const defaultResolve: Resolve = async (host) => (await lookup(host, { all: true })).map((r) => r.address);

/** Any `secret:NAME` ref, anywhere in a string. Browser tools refuse them (no secrets in the browser). */
export const SECRET_ANYWHERE = /secret:[A-Za-z0-9_]+/;

/** True when host pattern `p` (`*`, `*.a.tld` or `a.tld`) matches hostname `h` (lowercase ASCII). */
export function hostMatches(p: string, h: string): boolean {
  return p === "*" || p === h || (p.startsWith("*.") && h.endsWith(p.slice(1)));
}

/** True when every host matched by pattern `g` is also matched by pattern `d`. */
export function patternCovers(d: string, g: string): boolean {
  if (d === "*" || d === g) return true;
  if (!d.startsWith("*.") || g === "*") return false;
  return g.replace(/^\*\./, "").endsWith(d.slice(1));
}

const browserOf = (caps: Capability[]) => caps.flatMap((c) => {
  const p = parseCapability(c);
  return p.kind === "browser" ? [p.pattern] : [];
});

/**
 * Granted `browser:` patterns of `caps` minus those a global deny pattern covers, plus the deny
 * patterns for the per-URL check. `effectiveCapabilities` denies non-git kinds by exact string only,
 * so a covering deny (`browser:*` against `browser:*.a.tld`) is enforced here.
 */
export function browserPatterns(caps: Capability[], globalDeny: Capability[]): { patterns: string[]; denyPatterns: string[] } {
  const denyPatterns = browserOf(globalDeny);
  const patterns = [...new Set(browserOf(caps))].filter((g) => !denyPatterns.some((d) => patternCovers(d, g)));
  return { patterns, denyPatterns };
}

/** `address` (set by `assertBrowserUrl`) is the checked address the host must connect to. */
export type UrlCheck = { ok: true; url: URL; address?: string } | { ok: false; reason: string };

/** Synchronous part of the guard: scheme, credentials, port, IP literal, localhost, deny, allow. */
export function checkBrowserUrl(raw: string, policy: BrowserPolicy): UrlCheck {
  const test = policy.allowLoopbackForTests === true;
  let u: URL;
  try { u = new URL(raw); } catch { return { ok: false, reason: "URL inválida" }; }
  if (u.protocol !== "https:" && !(test && u.protocol === "http:")) return { ok: false, reason: "só https é permitido" };
  if (u.username || u.password) return { ok: false, reason: "URL com usuário ou senha não é permitida" };
  if (u.port && !test) return { ok: false, reason: "porta explícita não é permitida" };
  const host = u.hostname.replace(/\.$/, "").toLowerCase();
  if (!host) return { ok: false, reason: "URL sem host" };
  if (isIP(host.replace(/^\[|\]$/g, ""))) return { ok: false, reason: "endereço IP literal não é permitido" };
  if (!/^[a-z0-9.-]+$/.test(host)) return { ok: false, reason: "host inválido" };
  if (!test && (host === "localhost" || host.endsWith(".localhost"))) return { ok: false, reason: "localhost não é permitido" };
  if (policy.denyPatterns.some((p) => hostMatches(p, host))) return { ok: false, reason: `host ${host} negado pela política global` };
  if (!policy.patterns.some((p) => hostMatches(p, host))) return { ok: false, reason: `host ${host} fora dos padrões browser: concedidos` };
  return { ok: true, url: u };
}

/** Full guard: `checkBrowserUrl`, then every resolved address must be public. */
export async function assertBrowserUrl(raw: string, policy: BrowserPolicy, resolve: Resolve = defaultResolve): Promise<UrlCheck> {
  const c = checkBrowserUrl(raw, policy);
  if (!c.ok) return c;
  const host = c.url.hostname.replace(/\.$/, "");
  let addrs: string[];
  try {
    addrs = await Promise.race([
      resolve(host),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("dns timeout")), DNS_TIMEOUT_MS).unref()),
    ]);
  } catch { return { ok: false, reason: `host ${host} não resolve` }; }
  if (!addrs.length) return { ok: false, reason: `host ${host} não resolve` };
  if (addrs.some((a) => isBlockedAddress(a, policy.allowLoopbackForTests === true))) {
    return { ok: false, reason: `host ${host} resolve para endereço privado ou reservado` };
  }
  return { ...c, address: addrs[0] };
}
