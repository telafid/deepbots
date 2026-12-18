const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function urlOf(input: string | URL | Request): URL {
  if (input instanceof URL) return input;
  return new URL(typeof input === "string" ? input : input.url);
}

/**
 * The `fetch` for every OAuth discovery, registration and token request. Refuses a URL that is not
 * `https` (plain `http` only to a loopback host, and only with `allowLoopbackHttp`), and refuses
 * every redirect: the request goes out with `redirect: "manual"`, and a 3xx answer rejects.
 */
export function guardedFetch(opts: { allowLoopbackHttp: boolean }): typeof fetch {
  const guarded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    const loopbackHttp = url.protocol === "http:" && opts.allowLoopbackHttp && LOOPBACK.has(url.hostname);
    if (url.protocol !== "https:" && !loopbackHttp) throw new Error(`oauth fetch refused: ${url.origin} is not https`);
    const res = await fetch(input, { ...init, redirect: "manual" });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`oauth fetch refused: ${url.origin} answered a redirect (${res.status})`);
    }
    return res;
  };
  return guarded as typeof fetch;
}
