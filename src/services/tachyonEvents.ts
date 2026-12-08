/**
 * Tells Tachyon (the new media server) when files appear or disappear, so they are
 * browsable and playable within seconds instead of waiting for a scan.
 *
 * Events are batched and posted to `TACHYON_EVENTS_URL` (for example
 * `http://127.0.0.1:8790/api/v1/events`) with `X-Tachyon-Key: TACHYON_INGEST_KEY`.
 * Paths are virtual absolute paths rooted at the provider (`/realdebrid/movies/<torrent>/<file>`);
 * Tachyon's `path_map` maps each provider prefix to one of its sources.
 * Disabled when the URL is unset. Failures are retried a few times, then dropped:
 * Tachyon's scheduled re-sync catches anything missed.
 *
 * Optionally (`TACHYON_NATS_URL`, e.g. `nats://127.0.0.1:4222`) the same events are also published to
 * NATS JetStream on `tachyon.files.schrodrive`, where they wait for Tachyon even while it is down.
 * Tachyon creates the stream; until it has, publishes fail and are retried like webhook posts.
 * Either, both or neither can be on; none of this changes anything else SchroDrive does.
 */
import axios from "axios";

export type TachyonEventKind = "added" | "removed";

export interface TachyonEvent {
  event: TachyonEventKind;
  path: string;
  size?: number;
  mtime?: number;
}

const MAX_BATCH = 2000;
const FLUSH_MS = 3000;
const MAX_ATTEMPTS = 5;

export class TachyonEventSink {
  private queue: TachyonEvent[] = [];
  private timer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private flushing = false;
  sent = 0;
  dropped = 0;

  constructor(
    private readonly url: string,
    private readonly key: string,
    private readonly post: (url: string, body: unknown, headers: Record<string, string>) => Promise<unknown> = (u, b, h) =>
      axios.post(u, b, { headers: h, timeout: 30000 }),
  ) {}

  get enabled(): boolean {
    return this.url.length > 0;
  }

  get pending(): number {
    return this.queue.length;
  }

  push(...events: TachyonEvent[]): void {
    if (!this.enabled || events.length === 0) return;
    this.queue.push(...events);
    if (!this.timer) this.timer = setTimeout(() => void this.flush(), FLUSH_MS);
  }

  async flush(): Promise<void> {
    this.timer = null;
    if (this.flushing || this.queue.length === 0) return;
    this.flushing = true;
    const batch = this.queue.slice(0, MAX_BATCH);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.key) headers["X-Tachyon-Key"] = this.key;
      await this.post(this.url, { events: batch }, headers);
      this.queue.splice(0, batch.length);
      this.sent += batch.length;
      this.attempts = 0;
    } catch (err: any) {
      this.attempts++;
      if (this.attempts >= MAX_ATTEMPTS) {
        console.warn(`[${new Date().toISOString()}][tachyon] dropping ${batch.length} events after ${this.attempts} attempts: ${err?.message || err}`);
        this.queue.splice(0, batch.length);
        this.dropped += batch.length;
        this.attempts = 0;
      }
    } finally {
      this.flushing = false;
    }
    if (this.queue.length > 0 && !this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.attempts > 0 ? FLUSH_MS * 2 ** this.attempts : 0);
    }
  }
}

export const NATS_SUBJECT = "tachyon.files.schrodrive";

type Publish = (subject: string, data: Uint8Array) => Promise<unknown>;

/** A `post` for TachyonEventSink that publishes each event to JetStream instead of HTTP. */
export function natsPost(url: string, connect: (url: string) => Promise<Publish> = connectJetStream): (u: string, body: unknown) => Promise<unknown> {
  let publish: Promise<Publish> | null = null;
  const enc = new TextEncoder();
  return async (_u, body) => {
    if (!publish) publish = connect(url);
    let p: Publish;
    try {
      p = await publish;
    } catch (err) {
      publish = null; // reconnect on the next flush
      throw err;
    }
    const events = (body as { events: TachyonEvent[] }).events;
    for (const e of events) await p(NATS_SUBJECT, enc.encode(JSON.stringify(e)));
  };
}

async function connectJetStream(url: string): Promise<Publish> {
  const { connect } = await import("nats");
  const nc = await connect({ servers: url, name: "schrodrive", maxReconnectAttempts: -1 });
  const js = nc.jetstream();
  return (subject, data) => js.publish(subject, data);
}

/** Fans events out to every enabled sink. */
export class TachyonEventFanout {
  constructor(readonly sinks: TachyonEventSink[]) {}
  get enabled(): boolean {
    return this.sinks.some((s) => s.enabled);
  }
  push(...events: TachyonEvent[]): void {
    for (const s of this.sinks) s.push(...events);
  }
}

const natsUrl = process.env.TACHYON_NATS_URL || "";
export const tachyonEvents = new TachyonEventFanout([
  new TachyonEventSink(process.env.TACHYON_EVENTS_URL || "", process.env.TACHYON_INGEST_KEY || ""),
  new TachyonEventSink(natsUrl, "", natsPost(natsUrl)),
]);

/** `/realdebrid/movies/<torrent>/<file>` for a bridge file. */
export function bridgeEventPath(provider: string, category: string, torrent: string, relativeFile: string): string {
  return `/${provider}/${category}/${torrent}/${relativeFile}`.replace(/\/+/g, "/");
}
