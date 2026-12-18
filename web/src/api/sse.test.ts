import { afterEach, describe, expect, it, vi } from "vitest";
import { connectEvents, type SseStatus } from "./sse.ts";

const sseBody = (text: string) => new ReadableStream<Uint8Array>({
  start(c) {
    c.enqueue(new TextEncoder().encode(text));
  },
});

describe("connectEvents", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sse restarts from head after a 400", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "tok", setItem: () => {}, removeItem: () => {} });
    const urls: string[] = [];
    const lastIds: (string | undefined)[] = [];
    let opened!: () => void;
    const done = new Promise<void>((r) => { opened = r; });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      urls.push(url);
      lastIds.push((init.headers as Record<string, string>)["Last-Event-ID"]);
      if (urls.length === 1) return new Response(JSON.stringify({ error: "cursor inválido" }), { status: 400 });
      opened();
      return new Response(sseBody('id: 42.7\nevent: audit\ndata: {"seq":7,"kind":"grant"}\n\n'), { status: 200 });
    });
    const resync = vi.fn(async () => "42.0");
    const entries: unknown[] = [];
    const statuses: SseStatus[] = [];
    const stop = connectEvents({ onEntry: (e) => entries.push(e), onStatus: (s) => statuses.push(s), onUnauthorized: () => {}, resync }, "17");
    await done;
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    stop();
    expect(urls).toEqual(["/api/events?after=17", "/api/events?after=42.0"]);
    expect(lastIds).toEqual(["17", "42.0"]);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(entries[0]).toMatchObject({ seq: 7 });
  });
});
