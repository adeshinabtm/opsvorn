// Server-sent events for SDKs. Server keys receive the whole config document whenever the
// environment's revision moves; client keys receive the new revision and re-evaluate remotely.
// The revision is re-read every second while clients are connected, so writes made by other
// instances reach every stream; local writes are pushed at once through onSnapshotsChanged.
import type { ServerResponse } from 'node:http';
import type { Ctx } from '../engine/context';
import { envSnapshot, onSnapshotsChanged } from './store';

const POLL_MS = 1000;
const HEARTBEAT_MS = 20_000;
export const MAX_STREAMS = 5000;

interface Client {
  env: string;
  kind: 'server' | 'client';
  keyId: string;
  res: ServerResponse;
  revision: number;
}

class Hub {
  readonly clients = new Set<Client>();
  private poll: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private soon: NodeJS.Timeout | null = null;
  private checking = false;
  private again = false;

  constructor(private readonly ctx: Ctx) {}

  async add(client: Client): Promise<void> {
    this.clients.add(client);
    client.res.on('close', () => this.remove(client));
    if (!this.poll) {
      this.poll = setInterval(() => void this.check(), POLL_MS);
      this.poll.unref();
      this.heartbeat = setInterval(() => {
        for (const c of this.clients) c.res.write(': ping\n\n');
      }, HEARTBEAT_MS);
      this.heartbeat.unref();
      this.unsubscribe = onSnapshotsChanged(this.ctx, () => {
        if (this.soon) return;
        this.soon = setTimeout(() => {
          this.soon = null;
          void this.check();
        }, 25);
      });
    }
    const snap = await envSnapshot(this.ctx, client.env);
    if (snap && this.clients.has(client)) this.send(client, snap.revision, snap.body);
  }

  remove(client: Client): void {
    if (!this.clients.delete(client)) return;
    if (!this.clients.size) this.stop();
  }

  private stop(): void {
    if (this.poll) clearInterval(this.poll);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.soon) clearTimeout(this.soon);
    this.unsubscribe?.();
    this.poll = this.heartbeat = this.soon = null;
    this.unsubscribe = null;
  }

  closeAll(): void {
    for (const c of this.clients) c.res.end();
    this.clients.clear();
    this.stop();
  }

  /** Ends the streams opened with an SDK key (after it is revoked). */
  closeKey(keyId: string): void {
    for (const c of this.clients) if (c.keyId === keyId) c.res.end();
  }

  private send(c: Client, revision: number, body: string): void {
    c.revision = revision;
    if (c.kind === 'server') c.res.write(`id: ${revision}\nevent: config\ndata: ${body}\n\n`);
    else c.res.write(`id: ${revision}\nevent: change\ndata: ${JSON.stringify({ environment: c.env, revision })}\n\n`);
  }

  private async check(): Promise<void> {
    if (this.checking) {
      this.again = true;
      return;
    }
    this.checking = true;
    try {
      do {
        this.again = false;
        const envs = new Set([...this.clients].map((c) => c.env));
        for (const env of envs) {
          const snap = await envSnapshot(this.ctx, env).catch((err: Error) => {
            this.ctx.log.warn(`flag stream refresh failed: ${err.message}`);
            return undefined;
          });
          if (snap === undefined) continue;
          for (const c of this.clients) {
            if (c.env !== env) continue;
            // The environment was deleted: end its streams, the SDK keys stop working too.
            if (!snap) c.res.end();
            else if (snap.revision !== c.revision) this.send(c, snap.revision, snap.body);
          }
        }
      } while (this.again && this.clients.size);
    } finally {
      this.checking = false;
    }
  }
}

const hubs = new WeakMap<Ctx, Hub>();

export function flagStreams(ctx: Ctx): Hub {
  let h = hubs.get(ctx);
  if (!h) hubs.set(ctx, (h = new Hub(ctx)));
  return h;
}

/** Starts an event stream on a hijacked response. */
export async function openFlagStream(ctx: Ctx, res: ServerResponse, key: { id: string; envKey: string; kind: 'server' | 'client' }, headers: Record<string, string>): Promise<void> {
  res.writeHead(200, {
    ...headers,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 5000\n\n');
  await flagStreams(ctx).add({ env: key.envKey, kind: key.kind, keyId: key.id, res, revision: -1 });
}
