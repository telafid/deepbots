import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";

/** Largest response body the host fetches (browser pages, webhook answers). A bigger body aborts the request. */
export const BROWSER_BODY_MAX = 10 * 1024 * 1024;

// Hop-by-hop and framing headers: the host sets its own when it fetches, and Chromium gets a
// complete, decoded body from `route.fulfill`.
const DROP_REQUEST = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "accept-encoding", "proxy-connection"]);
const DROP_RESPONSE = new Set(["connection", "content-length", "transfer-encoding", "keep-alive", "content-encoding"]);

export type PinnedRequest = {
  url: URL;
  /** The address the guard checked. The connection goes there and nowhere else. */
  address: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
};

export type PinnedResponse = { status: number; headers: Record<string, string>; body: Buffer };

/** A `lookup` that always answers `address`: no second DNS query between the check and the connection. */
export function pinnedLookup(address: string): LookupFunction {
  const family = isIP(address);
  if (!family) throw new Error(`not an IP address: ${address}`);
  return ((_host: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
    if (opts?.all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  }) as unknown as LookupFunction;
}

function flatten(h: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || DROP_RESPONSE.has(k)) continue;
    // Playwright splits a multi-value set-cookie on "\n".
    out[k] = Array.isArray(v) ? v.join(k === "set-cookie" ? "\n" : ", ") : v;
  }
  return out;
}

/**
 * The host asks for `identity`, but a server can still compress. The `content-encoding` header is
 * dropped from the answer, so the body must be decoded here. An unknown encoding is an error.
 */
function decode(body: Buffer, encoding: string | undefined): Buffer {
  const enc = (encoding ?? "").trim().toLowerCase();
  const max = { maxOutputLength: BROWSER_BODY_MAX };
  if (!enc || enc === "identity" || !body.length) return body;
  if (enc === "gzip" || enc === "x-gzip") return gunzipSync(body, max);
  if (enc === "br") return brotliDecompressSync(body, max);
  if (enc === "deflate") {
    try { return inflateSync(body, max); } catch { return inflateRawSync(body, max); }
  }
  throw new Error(`unsupported content-encoding: ${enc}`);
}

/**
 * Fetches one URL for the browser from the host, connected to the address the guard checked.
 * TLS still verifies the certificate against the hostname (SNI and `servername`). Redirects are not
 * followed: the caller checks each hop.
 */
export function pinnedFetch(r: PinnedRequest): Promise<PinnedResponse> {
  const headers: Record<string, string> = { "accept-encoding": "identity" };
  for (const [k, v] of Object.entries(r.headers)) if (!DROP_REQUEST.has(k.toLowerCase())) headers[k] = v;
  // A trailing dot is valid DNS, but some servers reject it in SNI or Host.
  const host = r.url.hostname.replace(/\.$/, "");
  headers.host = r.url.port ? `${host}:${r.url.port}` : host;
  // A known length, not chunked: some webhook receivers refuse a chunked POST.
  if (r.body) headers["content-length"] = String(r.body.length);
  const https = r.url.protocol === "https:";
  const send = https ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(r.url, {
      method: r.method,
      headers,
      lookup: pinnedLookup(r.address),
      ...(https && !isIP(host.replace(/^\[|\]$/g, "")) ? { servername: host } : {}),
      timeout: r.timeoutMs,
      agent: false,
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > BROWSER_BODY_MAX) { req.destroy(new Error("response too large")); return; }
        chunks.push(c);
      });
      res.on("end", () => {
        clearTimeout(deadline);
        try {
          resolve({ status: res.statusCode ?? 502, headers: flatten(res.headers), body: decode(Buffer.concat(chunks), res.headers["content-encoding"]) });
        } catch (err) {
          reject(err);
        }
      });
      res.on("error", reject);
    });
    // The socket timeout is per idle period; this one bounds the whole request (a slow drip of bytes).
    const deadline = setTimeout(() => req.destroy(new Error("timeout")), r.timeoutMs);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (err) => { clearTimeout(deadline); reject(err); });
    if (r.body?.length) req.write(r.body);
    req.end();
  });
}
