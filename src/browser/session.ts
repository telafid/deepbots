import { randomBytes } from "node:crypto";
import type { Browser, BrowserContext, Page, Route } from "playwright-core";
import { pinnedFetch } from "../host/pinned-fetch.ts";
import { assertBrowserUrl, defaultResolve, type BrowserPolicy, type Resolve } from "./guard.ts";
import { REF, type RawSnapshot, type SnapshotElement } from "./snapshot.ts";

export type BrowserHostOptions = {
  /** Chromium binary; empty uses the Playwright cache. */
  executablePath?: string;
  headless?: boolean;
  resolve?: Resolve;
  /** Tests only: how playwright-core is loaded (simulate a missing package). */
  loadPlaywright?: () => Promise<typeof import("playwright-core")>;
};

/** A failure the model sees as a plain tool result (pt-BR, operator-readable). */
export class BrowserToolError extends Error {}

const MAX_REDIRECTS = 5;
const NAV_TIMEOUT_MS = 20_000;
export { REF };

const UNAVAILABLE =
  "navegador indisponível: instale o pacote opcional playwright-core e um Chromium " +
  "(por exemplo `pnpm exec playwright-core install chromium-headless-shell`) ou aponte DEEPBOTS_BROWSER_PATH para o binário";

/**
 * Chromium flags. The browser gets no network of its own: every request is intercepted and fetched
 * by the host after the guard, and anything that escapes interception (WebSocket, WebRTC, prefetch)
 * meets a dead proxy with no loopback bypass.
 */
const LAUNCH_ARGS = [
  "--proxy-server=http://127.0.0.1:9",
  "--proxy-bypass-list=<-loopback>",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--dns-prefetch-disable",
  "--disable-background-networking",
];

/** One Chromium process per bot run, launched on first use and closed with the run. */
export class BrowserHost {
  private browser?: Promise<Browser>;
  private tabs: BrowserTab[] = [];
  private closed = false;

  constructor(private readonly opts: BrowserHostOptions = {}) {}

  /** A new isolated context with its own policy (parent and each subagent get their own). */
  tab(policy: BrowserPolicy): BrowserTab {
    const t = new BrowserTab(this, policy, this.opts.resolve ?? defaultResolve);
    this.tabs.push(t);
    return t;
  }

  async launch(): Promise<Browser> {
    if (this.closed) throw new BrowserToolError("a execução já terminou; o navegador foi fechado");
    this.browser ??= (async () => {
      let pw: typeof import("playwright-core");
      try {
        pw = await (this.opts.loadPlaywright ?? (() => import("playwright-core")))();
      } catch {
        throw new BrowserToolError(UNAVAILABLE);
      }
      try {
        return await pw.chromium.launch({
          headless: this.opts.headless ?? true,
          ...(this.opts.executablePath ? { executablePath: this.opts.executablePath } : {}),
          args: LAUNCH_ARGS,
        });
      } catch {
        throw new BrowserToolError(UNAVAILABLE);
      }
    })();
    // A failed launch is retried on the next call (the operator may install the binary meanwhile).
    return this.browser.catch((err) => { this.browser = undefined; throw err; });
  }

  async close(): Promise<void> {
    this.closed = true;
    const b = this.browser;
    this.browser = undefined;
    await Promise.all(this.tabs.map((t) => t.close().catch(() => {})));
    if (b) await b.then((x) => x.close()).catch(() => {});
  }
}

/** Request headers a page may send cross-origin without a CORS preflight, plus those the browser sets. */
const SAFE_HEADERS = new Set([
  "accept", "accept-language", "content-language", "content-type", "range",
  "user-agent", "referer", "origin", "cookie", "host", "connection", "accept-encoding", "content-length",
  "upgrade-insecure-requests", "priority", "dnt", "cache-control", "pragma",
]);
const SIMPLE_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]);

/** True for a cross-origin request that a browser would send only after a CORS preflight. */
export function needsPreflight(method: string, headers: Record<string, string>, target: string): boolean {
  const origin = headers.origin;
  if (!origin || origin === target) return false;
  if (!["GET", "HEAD", "POST"].includes(method.toUpperCase())) return true;
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (key.startsWith("sec-")) continue;
    if (!SAFE_HEADERS.has(key)) return true;
    if (key === "content-type" && !SIMPLE_TYPES.has(v.split(";")[0]!.trim().toLowerCase())) return true;
  }
  return false;
}

/** Headers forwarded to a redirect hop on another origin: never cookies or credentials. */
const CROSS_ORIGIN_HEADERS = ["user-agent", "accept", "accept-language"];
const pick = (h: Record<string, string>, keys: string[]) => Object.fromEntries(Object.entries(h).filter(([k]) => keys.includes(k.toLowerCase())));
const withoutBody = (h: Record<string, string>, body: Buffer | undefined) =>
  body ? h : Object.fromEntries(Object.entries(h).filter(([k]) => !["content-type", "content-length"].includes(k.toLowerCase())));

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** In-page collector, sent as a string (the project has no DOM typings). */
const COLLECT = `(([attr, start]) => {
  let n = start;
  const sel = 'a[href],button,input,textarea,select,[role=button],[role=link],[role=textbox],[contenteditable="true"]';
  const out = [];
  for (const el of Array.from(document.querySelectorAll(sel))) {
    const tag = el.tagName.toLowerCase();
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    if (type === "file" || type === "hidden") continue;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if ((r.width === 0 && r.height === 0) || st.visibility === "hidden" || st.display === "none") continue;
    let ref = el.getAttribute(attr);
    if (!ref) { ref = "e" + (++n); el.setAttribute(attr, ref); }
    const kind = tag === "input" ? "input[" + type + "]" : tag === "a" ? "link" : (el.getAttribute("role") || tag);
    const name = el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || el.getAttribute("name") || el.getAttribute("title") || "";
    out.push({ ref, kind, name: String(name).slice(0, 2000), href: tag === "a" ? el.href : undefined });
  }
  return { n, title: document.title, text: document.body ? document.body.innerText : "", elements: out };
})`;

/** One isolated, non-persistent browser context bound to one set of `browser:` patterns. */
export class BrowserTab {
  private state?: Promise<{ context: BrowserContext; page: Page }>;
  private blocked: string[] = [];
  private pendingNav?: string;
  /** Meta refreshes in the current action; bounded so two hosts cannot redirect each other forever. */
  private refreshes = 0;
  private prefetched?: { url: string; status: number; headers: Record<string, string>; body: Buffer };
  private refCounter = 0;
  /** Per-tab attribute name for refs, so a page cannot pre-label elements with a guessable name. */
  private readonly attr = `data-dbref-${randomBytes(4).toString("hex")}`;

  constructor(private readonly host: BrowserHost, readonly policy: BrowserPolicy, private readonly resolve: Resolve) {}

  private async page(): Promise<Page> {
    this.state ??= (async () => {
      const browser = await this.host.launch();
      const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
      await context.route("**/*", (route) => this.handle(route));
      await context.routeWebSocket(() => true, (ws) => ws.close());
      const page = await context.newPage();
      context.on("page", (p) => { if (p !== page) p.close().catch(() => {}); });
      page.on("dialog", (d) => { d.dismiss().catch(() => {}); });
      return { context, page };
    })();
    try {
      return (await this.state).page;
    } catch (err) {
      this.state = undefined;
      throw err;
    }
  }

  private block(url: string, reason: string) {
    // No cut here: the tool masks the result first, then cuts each line.
    this.blocked.push(`${url}: ${reason}`);
  }

  /**
   * Every request of every page in the context. Chromium does not call route handlers for redirect
   * hops (measured), so the host follows redirects itself and checks each hop. A redirected
   * navigation becomes a meta refresh to the final url: a new navigation that is checked again.
   */
  private async handle(route: Route): Promise<void> {
    try {
      await this.serve(route);
    } catch {
      // A bad Location, a closed context or a bad header value must never become an unhandled
      // rejection: that would stop the whole server process.
      await route.abort("failed").catch(() => {});
    }
  }

  private async serve(route: Route): Promise<void> {
    const req = route.request();
    const nav = req.isNavigationRequest();
    let url = req.url();
    const ready = this.prefetched;
    if (ready && nav && ready.url === url) {
      this.prefetched = undefined;
      return route.fulfill({ status: ready.status, headers: ready.headers, body: ready.body });
    }
    const start = new URL(url).origin;
    const original = await req.allHeaders();
    // Playwright answers CORS preflights itself once routing is on, so the server never gets to
    // refuse one. A request that would need a preflight is refused here instead.
    if (!nav && needsPreflight(req.method(), original, start)) {
      this.block(url, "requisição cross-origin que exige preflight CORS");
      return route.abort("blockedbyclient");
    }
    let method = req.method();
    let body = req.postDataBuffer() ?? undefined;
    let headers = original;
    const hopCookies: string[] = [];
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const c = await assertBrowserUrl(url, this.policy, this.resolve);
      if (!c.ok) {
        this.block(url, c.reason);
        return route.abort("blockedbyclient");
      }
      let resp;
      try {
        // The host fetches, connected to the address the guard just checked. Playwright's own
        // route.fetch would resolve the name again, and a DNS answer could change in between.
        resp = await pinnedFetch({ url: c.url, address: c.address!, timeoutMs: NAV_TIMEOUT_MS, method, headers, body });
      } catch {
        return route.abort("failed");
      }
      const h = resp.headers;
      if (resp.status >= 300 && resp.status < 400 && h.location) {
        const next = new URL(h.location, url);
        const startCookies: Record<string, string> =
          h["set-cookie"] && c.url.origin === start ? { "set-cookie": [...hopCookies, h["set-cookie"]].join("\n") }
          : hopCookies.length ? { "set-cookie": hopCookies.join("\n") } : {};
        if (nav && next.origin !== start) {
          // The host has no cookies of the other origin. The browser makes that request itself
          // (checked again at hop 0), with its own cookies.
          return this.refresh(route, req, next.href, startCookies);
        }
        // A cookie set by a hop on the request's own origin goes back with the answer. Other hops'
        // cookies are dropped: one host must never set a cookie for another.
        if (h["set-cookie"] && c.url.origin === start) hopCookies.push(h["set-cookie"]);
        if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
        }
        if (next.origin === start) {
          headers = withoutBody(original, body);
          // The next hop on this origin carries the cookies the hops set, as a browser would.
          const set = hopCookies.flatMap((c) => c.split("\n")).map((c) => c.split(";")[0]!.trim()).filter(Boolean);
          const cookie = [original.cookie, ...set].filter(Boolean).join("; ");
          if (cookie) headers = { ...headers, cookie };
        } else {
          headers = pick(original, CROSS_ORIGIN_HEADERS);
        }
        url = next.href;
        continue;
      }
      if (/attachment/i.test(h["content-disposition"] ?? "")) {
        this.block(url, "download bloqueado");
        return route.abort("blockedbyclient");
      }
      const cookieHeader: Record<string, string> = hopCookies.length ? { "set-cookie": hopCookies.join("\n") } : {};
      if (hop > 0 && nav) {
        // Navigations never leave the start origin on the host (see above), so this answer is
        // same-origin. It is kept for the meta refresh: the server sees one GET, not two.
        this.prefetched = { url, status: resp.status, headers: h, body: resp.body };
        return this.refresh(route, req, url, cookieHeader);
      }
      // A cross-origin subresource chain: the final answer's cookies belong to another origin, and
      // route.fulfill would store them for the start origin. Drop them.
      const { "set-cookie": finalCookie, ...rest } = h;
      const own = c.url.origin === start && finalCookie ? [finalCookie] : [];
      const all = [...hopCookies, ...own];
      return route.fulfill({ status: resp.status, headers: all.length ? { ...rest, "set-cookie": all.join("\n") } : rest, body: resp.body });
    }
    this.block(url, "redirects demais");
    return route.abort("blockedbyclient");
  }

  /** Answers a navigation with a meta refresh to `url`: a new navigation that is checked again. */
  private async refresh(route: Route, req: ReturnType<Route["request"]>, url: string, headers: Record<string, string>): Promise<void> {
    if (++this.refreshes > MAX_REDIRECTS) {
      this.block(url, "redirects demais");
      return route.abort("blockedbyclient");
    }
    if (req.frame() === (await this.state)?.page.mainFrame()) this.pendingNav = url;
    return route.fulfill({
      status: 200, headers: { ...headers, "content-type": "text/html; charset=utf-8" },
      body: `<!doctype html><meta http-equiv="refresh" content="0;url=${escapeHtml(url)}">`,
    });
  }

  /** Runs one action, then reports where the page is and what was blocked meanwhile. */
  private async act(fn: (page: Page) => Promise<void>): Promise<string> {
    const page = await this.page();
    this.blocked = [];
    this.pendingNav = undefined;
    this.prefetched = undefined;
    this.refreshes = 0;
    const before = page.url();
    let failure = "";
    try {
      await fn(page);
    } catch (err) {
      failure = (err as Error).message.split("\n")[0] ?? "erro";
    }
    // Each meta refresh can lead to another one: follow until the target stops changing.
    for (let i = 0; i <= MAX_REDIRECTS && this.pendingNav; i++) {
      const target = this.pendingNav;
      await page.waitForURL(target, { timeout: NAV_TIMEOUT_MS }).catch(() => {});
      await page.waitForLoadState("load", { timeout: NAV_TIMEOUT_MS }).catch(() => {});
      await page.waitForTimeout(100);
      if (this.pendingNav === target) break;
    }
    await page.waitForLoadState("domcontentloaded", { timeout: NAV_TIMEOUT_MS }).catch(() => {});
    // A blocked navigation leaves Chromium's error page; go back so the bot keeps its last page.
    if (page.url().startsWith("chrome-error://") && before && !before.startsWith("chrome-error://") && before !== "about:blank") {
      await page.goBack({ timeout: NAV_TIMEOUT_MS }).catch(() => {});
    }
    const lines = [`url: ${page.url()}`, `title: ${await page.title().catch(() => "")}`];
    if (this.blocked.length) lines.push(`bloqueado:\n${this.blocked.slice(0, 20).map((b) => `- ${b}`).join("\n")}`);
    if (failure) lines.push(`erro: ${failure}`);
    return lines.join("\n");
  }

  async open(url: string): Promise<string> {
    const c = await assertBrowserUrl(url, this.policy, this.resolve);
    if (!c.ok) throw new BrowserToolError(`navegação bloqueada: ${c.reason}`);
    return this.act(async (page) => { await page.goto(c.url.href, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }); });
  }

  private locate(page: Page, ref: string) {
    if (!REF.test(ref)) throw new BrowserToolError("ref inválida: use uma ref de browser_snapshot, como e12");
    return page.locator(`[${this.attr}="${ref}"]`).first();
  }

  async click(ref: string): Promise<string> {
    const page = await this.page();
    const loc = this.locate(page, ref);
    if (!(await loc.count())) throw new BrowserToolError(`ref ${ref} não encontrada; chame browser_snapshot de novo`);
    if ((await loc.getAttribute("type"))?.toLowerCase() === "file") throw new BrowserToolError("upload de arquivo não é permitido");
    return this.act(async () => { await loc.click({ timeout: 10_000 }); });
  }

  async type(ref: string, text: string): Promise<string> {
    const page = await this.page();
    const loc = this.locate(page, ref);
    if (!(await loc.count())) throw new BrowserToolError(`ref ${ref} não encontrada; chame browser_snapshot de novo`);
    const type = (await loc.getAttribute("type"))?.toLowerCase();
    if (type === "file") throw new BrowserToolError("upload de arquivo não é permitido");
    if (type === "password") throw new BrowserToolError("campo de senha não é permitido; login fica para o handoff humano");
    return this.act(async () => { await loc.fill(text, { timeout: 10_000 }); });
  }

  async snapshot(): Promise<RawSnapshot> {
    const page = await this.page();
    const r = await page.evaluate(`${COLLECT}(${JSON.stringify([this.attr, this.refCounter])})`) as
      { n: number; title: string; text: string; elements: SnapshotElement[] };
    this.refCounter = Math.max(this.refCounter, Number(r.n) || 0);
    return { url: page.url(), title: String(r.title ?? ""), text: String(r.text ?? ""), elements: Array.isArray(r.elements) ? r.elements : [] };
  }

  async close(): Promise<void> {
    const s = this.state;
    this.state = undefined;
    if (s) await s.then((x) => x.context.close()).catch(() => {});
  }
}
