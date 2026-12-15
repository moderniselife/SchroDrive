import { describe, expect, it } from "bun:test";
import { NATS_SUBJECT, TachyonEventFanout, TachyonEventSink, bridgeEventPath, natsPost } from "../../../src/services/tachyonEvents";

describe("tachyon events", () => {
  it("builds provider-rooted paths", () => {
    expect(bridgeEventPath("realdebrid", "movies", "Film (2020)", "Film.2020.mkv")).toBe("/realdebrid/movies/Film (2020)/Film.2020.mkv");
    expect(bridgeEventPath("torbox", "shows", "Show S01", "/Season 1/e1.mkv")).toBe("/torbox/shows/Show S01/Season 1/e1.mkv");
  });

  it("is a no-op without a URL", async () => {
    const posts: unknown[] = [];
    const sink = new TachyonEventSink("", "", async (_u, b) => posts.push(b));
    sink.push({ event: "added", path: "/a" });
    await sink.flush();
    expect(sink.pending).toBe(0);
    expect(posts.length).toBe(0);
  });

  it("batches, sends the key and retries", async () => {
    const calls: Array<{ body: any; headers: Record<string, string> }> = [];
    let fail = 1;
    const sink = new TachyonEventSink("http://t/api/v1/events", "k", async (_u, body, headers) => {
      calls.push({ body, headers });
      if (fail-- > 0) throw new Error("down");
    });
    sink.push({ event: "added", path: "/a", size: 1 }, { event: "removed", path: "/b" });
    await sink.flush();
    expect(sink.pending).toBe(2);
    await sink.flush();
    expect(sink.pending).toBe(0);
    expect(sink.sent).toBe(2);
    expect(calls[1].headers["X-Tachyon-Key"]).toBe("k");
    expect(calls[1].body.events.map((e: any) => e.path)).toEqual(["/a", "/b"]);
  });

  it("drops a batch after repeated failures", async () => {
    const sink = new TachyonEventSink("http://t", "", async () => { throw new Error("down"); });
    sink.push({ event: "added", path: "/a" });
    for (let i = 0; i < 5; i++) await sink.flush();
    expect(sink.pending).toBe(0);
    expect(sink.dropped).toBe(1);
  });

  it("publishes each event to JetStream when NATS is on, reconnecting after a failure", async () => {
    const got: Array<{ subject: string; event: any }> = [];
    let connects = 0;
    const post = natsPost("nats://n:4222", async () => {
      if (connects++ === 0) throw new Error("no server");
      return async (subject, data) => got.push({ subject, event: JSON.parse(new TextDecoder().decode(data)) });
    });
    const sink = new TachyonEventSink("nats://n:4222", "", post);
    sink.push({ event: "added", path: "/realdebrid/movies/F/F.mkv", size: 5 });
    await sink.flush();
    expect(sink.pending).toBe(1);
    await sink.flush();
    expect(sink.pending).toBe(0);
    expect(connects).toBe(2);
    expect(got).toEqual([{ subject: NATS_SUBJECT, event: { event: "added", path: "/realdebrid/movies/F/F.mkv", size: 5 } }]);
  });

  it("fans out to every enabled sink and is off when none are", async () => {
    const a: unknown[] = [];
    const on = new TachyonEventSink("http://t", "", async (_u, b) => a.push(b));
    const off = new TachyonEventSink("", "", async () => { throw new Error("never"); });
    const fan = new TachyonEventFanout([on, off]);
    expect(fan.enabled).toBe(true);
    fan.push({ event: "removed", path: "/x" });
    expect(on.pending).toBe(1);
    expect(off.pending).toBe(0);
    expect(new TachyonEventFanout([off]).enabled).toBe(false);
  });
});
