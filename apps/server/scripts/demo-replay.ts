// Session Replay demo data: two days of recorded visits to the Acme shop, a new visitor every couple
// of minutes while the demo runs, and the RUM events of the same visits, so that every recording
// sits in its RUM session. The visits are simulated (scripts/replay-demo/visits.ts) and go through
// the real intake, so recordings, frustration signals, sessions and heatmaps agree with each other.
//
// The story: Maya rage-clicks Checkout while the payment provider times out (the Stripe outage of
// `pnpm demo`), a Safari visitor keeps clicking "Apply coupon" which throws and does nothing, an
// iPhone shopper signs in and buys, and a browser check fails once the outage starts.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../src/engine/context';
import { RUM_LIMITS } from '../src/shared/rum';
import { ingestReplaySegment } from '../src/telemetry/replay/ingest';
import { replaySettingsFor } from '../src/telemetry/replay/settings';
import { createRumApp, getRumAppRow, listRumApps, type RumAppRow, zRumAppInput } from '../src/telemetry/rum/apps';
import { ingestRumBatch, sessionSampled } from '../src/telemetry/rum/ingest';
import { rows } from '../src/telemetry/rum/sqlutil';
import { rumBatchSchema } from '../src/telemetry/rum/wire';
import type { DemoSeed } from './demo-kit';
import { demoVisits, liveVisit, shopWorld, type SimulatedVisit } from './replay-demo/visits';
import { SHOP } from './rum-demo/traffic';

const MAX_AGE_MS = 3 * 86_400_000;
const RUM_SDK = 'opsvorn-rum-js/1.0.0';

export interface ReplayDemoStats {
  /** Visits sent (each one RUM session with a recording). */
  visits: number;
  segments: number;
  /** RUM events accepted and rejected. */
  events: number;
  rejected: number;
  /** Segments or events the intake refused, which the demo test expects to be none. */
  problems: string[];
}

export interface ReplayDemoOptions {
  ctx: Pick<Ctx, 'db'>;
  /** RUM application to record into; default the Acme shop's ("shop-web"), created when missing. */
  app?: RumAppRow;
  /** Owner of the application when it is created. */
  userId?: string | null;
  /** Story time: the payment provider started to time out 34 minutes before it. */
  start: number;
  /** Wall clock (default `Date.now()`): visits that have not ended by then are left out. */
  now?: number;
  seed?: number;
  /** Generated visitors besides the story's (default 25). */
  procedural?: number;
  log?: (message: string) => void;
}

export interface ReplayDemo {
  app: RumAppRow;
  stats: ReplayDemoStats;
  /** The visits sent (none when the application already had recordings). */
  visits: SimulatedVisit[];
  /** Records a new visitor every couple of minutes. */
  start(): void;
  stop(): Promise<void>;
}

/** The Acme shop's RUM application. */
async function shopApp(ctx: Pick<Ctx, 'db'>, userId: string | null): Promise<RumAppRow> {
  const apps = await listRumApps(ctx);
  const found = apps.find((a) => a.service === 'shop-web') ?? apps.find((a) => a.name === 'Acme Shop');
  const row = found ? await getRumAppRow(ctx, found.id) : null;
  return row ?? createRumApp(ctx, zRumAppInput.parse({ name: 'Acme Shop', service: 'shop-web', env: 'prod', allowedOrigins: [SHOP], traceOrigins: [SHOP] }), userId);
}

/**
 * Posts a visit the way its tab did: the RUM SDK's batches (one release each, with the user once
 * they signed in), then the recorder's segments, each at the time it was sent.
 */
export async function sendVisit(ctx: Pick<Ctx, 'db'>, app: RumAppRow, v: SimulatedVisit, now: number, stats: ReplayDemoStats): Promise<void> {
  const em = v.emissions;
  const identified = (at: number) => v.user !== undefined && v.identifiedAt <= at;
  for (let i = 0; i < em.length; ) {
    const { version, at } = em[i]!;
    const user = identified(at);
    const events: unknown[] = [];
    while (i < em.length && em[i]!.version === version && identified(em[i]!.at) === user && events.length < RUM_LIMITS.batchEvents) events.push(em[i++]!.event);
    const batch = rumBatchSchema.parse({
      sdk: RUM_SDK,
      service: app.service,
      env: app.env,
      version,
      ...(user ? { user: v.user } : {}),
      context: v.context,
      ...(v.synthetic ? { synthetic: true } : {}),
      events,
    });
    const res = await ingestRumBatch(ctx, app, batch, { userAgent: v.ua, country: v.country, now, maxAgeMs: MAX_AGE_MS });
    stats.events += res.accepted;
    stats.rejected += res.rejected;
    if (res.rejected) stats.problems.push(`${v.name}: ${res.rejected} RUM events rejected (${res.errors?.join('; ') ?? 'no details'})`);
    if (res.dropped) stats.problems.push(`${v.name}: ${res.dropped} RUM events dropped`);
  }
  for (const s of v.segments) {
    const res = await ingestReplaySegment(ctx, app, s.body, { userAgent: v.ua, now: s.at, maxAgeMs: MAX_AGE_MS });
    stats.segments++;
    if (!res.ok) stats.problems.push(`${v.name}: segment ${s.body.seq} refused (${res.status} ${res.error})`);
    else if (!res.stored) stats.problems.push(`${v.name}: segment ${s.body.seq} not stored (${res.reason ?? 'no reason'})`);
    else if (res.dropped) stats.problems.push(`${v.name}: segment ${s.body.seq} lost ${res.dropped} records`);
  }
  stats.visits++;
}

/** Records the shop's visits into its RUM application (once: an application with recordings is left alone). */
export async function seedReplayDemo(opts: ReplayDemoOptions): Promise<ReplayDemo> {
  const { ctx } = opts;
  const now = opts.now ?? Date.now();
  const seed = opts.seed ?? 20_261_211;
  const app = opts.app ?? (await shopApp(ctx, opts.userId ?? null));
  const settings = await replaySettingsFor(ctx, app.id, now);
  const sampled = (session: string) => sessionSampled(session, app.sessionSampleRate) && sessionSampled(`r${session}`, settings.sampleRate);
  const world = shopWorld(opts.start);
  const stats: ReplayDemoStats = { visits: 0, segments: 0, events: 0, rejected: 0, problems: [] };

  const recorded = rows(await ctx.db.execute(sql`select 1 from replay_sessions where app_id = ${app.id} limit 1`)).length > 0;
  const visits = recorded ? [] : demoVisits(world, { procedural: opts.procedural, seed, sampled }).filter((v) => v.end <= now);
  for (const v of visits) await sendVisit(ctx, app, v, now, stats);
  if (stats.problems.length) opts.log?.(`Session Replay demo: ${stats.problems.length} problems, first: ${stats.problems[0]}`);

  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;
  const live = async () => {
    const t = Date.now();
    const v = liveVisit(world, t, t % 2_147_483_647, sampled);
    if (v.segments.length) await sendVisit(ctx, app, v, t, stats);
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = live()
        .catch((err: unknown) => opts.log?.(`Session Replay live visitor failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          running = null;
          schedule();
        });
    }, 90_000 + Math.random() * 60_000);
    timer.unref();
  };
  return {
    app,
    stats,
    visits,
    start() {
      if (!timer && !stopped) schedule();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await running;
    },
  };
}

export const seed: DemoSeed = async (kit) => {
  const demo = await seedReplayDemo({ ctx: kit.ctx, userId: kit.story.people.ada.id, start: kit.start, log: kit.log });
  const n = demo.visits.length;
  return {
    lines: [
      `Replays:      ${n ? `${n} recorded visits to the Acme shop` : 'the Acme shop records its visitors'}: rage clicks on Checkout during the`,
      `              Stripe outage, dead clicks on "Apply coupon" (${kit.baseUrl}/rum/replay, heatmaps too)`,
    ],
    start: () => demo.start(),
    stop: () => demo.stop(),
  };
};
