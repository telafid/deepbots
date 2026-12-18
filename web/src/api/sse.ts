import { authHeaders } from "./client.ts";
import type { AuditEntry } from "../lib/types.ts";

export type SseStatus = "connecting" | "open" | "retrying";

type Handlers = {
  onEntry: (e: AuditEntry) => void;
  onStatus: (s: SseStatus) => void;
  onUnauthorized: () => void;
  /** A fresh cursor (the `head` of /api/audit) after the API refused the last one. */
  resync: () => Promise<string>;
};

const SILENCE_MS = 40_000; // the server pings every 15 s
const MAX_BACKOFF_MS = 15_000;

/**
 * Reads /api/events with fetch (EventSource cannot send Authorization).
 * Reconnects with Last-Event-ID and capped backoff; a silent stream is treated as dropped.
 * The cursor is opaque: the last event `id`, kept as a string. A 400 means the API no longer
 * accepts it (another backend, or an old numeric cursor): restart from the head of /api/audit.
 * Returns a stop function.
 */
export function connectEvents(h: Handlers, startAfter?: string): () => void {
  let lastId: string | undefined = startAfter;
  let resynced = false;
  let stopped = false;
  let attempt = 0;
  let ctrl: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const loop = async () => {
    while (!stopped) {
      ctrl = new AbortController();
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const kick = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => ctrl?.abort(), SILENCE_MS);
      };
      h.onStatus(attempt === 0 ? "connecting" : "retrying");
      try {
        const headers = authHeaders({ Accept: "text/event-stream" });
        if (lastId !== undefined) headers["Last-Event-ID"] = lastId;
        const url = lastId !== undefined ? `/api/events?after=${encodeURIComponent(lastId)}` : "/api/events";
        kick();
        const res = await fetch(url, { headers, signal: ctrl.signal, cache: "no-store" });
        if (res.status === 401) {
          clearTimeout(watchdog);
          h.onUnauthorized();
          return;
        }
        if (res.status === 400 && !resynced) {
          clearTimeout(watchdog);
          // Once per refusal: a second 400 in a row goes through the backoff below. A failed
          // resync throws into that backoff and is tried again on the next 400.
          lastId = await h.resync();
          resynced = true;
          continue;
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        attempt = 0;
        resynced = false;
        h.onStatus("open");
        await read(res.body, kick, (id, event, data) => {
          if (id) lastId = id;
          if (event !== "audit" && event !== "message") return;
          try {
            h.onEntry(JSON.parse(data) as AuditEntry);
          } catch {
            /* malformed event: skip */
          }
        });
      } catch {
        /* dropped, aborted or refused: retry below */
      } finally {
        clearTimeout(watchdog);
      }
      if (stopped) return;
      attempt++;
      h.onStatus("retrying");
      const wait = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(attempt, 5)) * (0.75 + Math.random() * 0.5);
      await new Promise<void>((r) => {
        timer = setTimeout(r, wait);
      });
    }
  };
  void loop();

  return () => {
    stopped = true;
    clearTimeout(timer);
    ctrl?.abort();
  };
}

async function read(
  body: ReadableStream<Uint8Array>,
  onBytes: () => void,
  dispatch: (id: string | undefined, event: string, data: string) => void,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let id: string | undefined;
  let event = "message";
  let data: string[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    onBytes();
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.search(/\r\n|\n|\r/)) >= 0) {
      if (nl === buf.length - 1 && buf.endsWith("\r")) break; // may be half of a \r\n
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + (buf.startsWith("\r\n", nl) ? 2 : 1));
      if (line === "") {
        if (data.length) dispatch(id, event, data.join("\n"));
        event = "message";
        data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let val = colon < 0 ? "" : line.slice(colon + 1);
      if (val.startsWith(" ")) val = val.slice(1);
      if (field === "data") data.push(val);
      else if (field === "event") event = val;
      else if (field === "id") id = val;
    }
  }
}
