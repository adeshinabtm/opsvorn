// Session replay ingestion: stores a validated segment (gzip-compressed JSON), maintains the
// per-session index (replay_sessions) and extracts the clicks, dead clicks, rage clicks and scroll
// depth that heatmaps and frustration signals are built from.
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { REPLAY_LIMITS, REPLAY_RAGE_CLICKS, REPLAY_RAGE_WINDOW_MS, type ReplayRecord } from '../../shared/replay';
import type { RumAppRow } from '../rum/apps';
import { SYNTHETICS_UA_RE, sessionSampled, viewRoute } from '../rum/ingest';
import { rows } from '../rum/sqlutil';
import { parseUserAgent } from '../rum/ua';
import { replaySettingsFor } from './settings';
import { parseReplaySegment, type ReplaySegment } from './wire';

const gzip = promisify(zlib.gzip);

export interface ReplayIngestMeta {
  userAgent?: string | null;
  /** Clock override (tests, demo data). */
  now?: number;
  /** Oldest accepted segment (after clock-skew correction). */
  maxAgeMs?: number;
}

export type ReplayIngestResult =
  | { ok: true; stored: boolean; stop?: true; reason?: string; dropped?: number }
  | { ok: false; status: number; error: string };

export interface ReplayInteraction {
  kind: 'click' | 'dead' | 'rage' | 'scroll';
  ts: number;
  target: string | null;
  x: number | null;
  y: number | null;
  vw: number | null;
  vh: number | null;
  depth: number | null;
  docHeight: number | null;
}

export interface ReplaySegmentStats {
  clicks: number;
  dead: number;
  rage: number;
  inputs: number;
  consoleErrors: number;
  hasFull: boolean;
  /** Viewport of the first meta record, else of the envelope. */
  w: number | null;
  h: number | null;
  interactions: ReplayInteraction[];
}

/**
 * Counters and heatmap interactions of one segment. A rage click is REPLAY_RAGE_CLICKS clicks on
 * one element within REPLAY_RAGE_WINDOW_MS (counted once per burst, at its last click); the scroll
 * row holds the deepest point of the page seen in the segment.
 */
export function segmentStats(seg: Pick<ReplaySegment, 'records' | 'w' | 'h'>): ReplaySegmentStats {
  const out: ReplaySegmentStats = { clicks: 0, dead: 0, rage: 0, inputs: 0, consoleErrors: 0, hasFull: false, w: null, h: null, interactions: [] };
  let vw = seg.w;
  let vh = seg.h;
  let docHeight = 0;
  let depth = 0;
  let lastT = 0;
  let sy = 0;
  const bursts = new Map<number, number[]>();
  const add = (i: ReplayInteraction) => {
    if (out.interactions.length < REPLAY_LIMITS.interactionsPerSegment) out.interactions.push(i);
  };
  const reach = (y: number, dh: number | undefined, t: number) => {
    if (dh && dh > docHeight) docHeight = dh;
    if (vh !== null && y + vh > depth) depth = y + vh;
    lastT = t;
  };
  for (const r of seg.records as ReplayRecord[]) {
    switch (r.k) {
      case 'meta':
        if (out.w === null) {
          out.w = r.w;
          out.h = r.h;
        }
        vw = r.w;
        vh = r.h;
        reach(sy, r.dh, r.t);
        break;
      case 'vp':
        vw = r.w;
        vh = r.h;
        break;
      case 'full':
        out.hasFull = true;
        sy = r.sy;
        reach(r.sy, undefined, r.t);
        break;
      case 'scroll':
        if (r.dh !== undefined) {
          sy = r.y;
          reach(r.y, r.dh, r.t);
        }
        break;
      case 'click': {
        out.clicks++;
        add({ kind: 'click', ts: r.t, target: r.tg ?? null, x: r.px ?? r.x, y: r.py ?? r.y, vw, vh, depth: null, docHeight: null });
        const times = (bursts.get(r.id) ?? []).filter((t) => r.t - t <= REPLAY_RAGE_WINDOW_MS);
        times.push(r.t);
        if (times.length >= REPLAY_RAGE_CLICKS) {
          out.rage++;
          add({ kind: 'rage', ts: r.t, target: r.tg ?? null, x: r.px ?? r.x, y: r.py ?? r.y, vw, vh, depth: null, docHeight: null });
          bursts.delete(r.id);
        } else bursts.set(r.id, times);
        break;
      }
      case 'dead':
        out.dead++;
        add({ kind: 'dead', ts: r.t, target: r.tg ?? null, x: r.px ?? r.x, y: r.py ?? r.y, vw, vh, depth: null, docHeight: null });
        break;
      case 'input':
        out.inputs++;
        break;
      case 'log':
        if (r.l === 'error') out.consoleErrors++;
        break;
      default:
        break;
    }
  }
  if (out.w === null) {
    out.w = seg.w;
    out.h = seg.h;
  }
  if (docHeight > 0 && depth > 0) add({ kind: 'scroll', ts: lastT, target: null, x: null, y: null, vw, vh, depth: Math.min(depth, docHeight), docHeight });
  return out;
}

/** Validates and stores one segment posted to the intake for `app`. */
export async function ingestReplaySegment(ctx: Pick<Ctx, 'db'>, app: RumAppRow, body: unknown, meta: ReplayIngestMeta = {}): Promise<ReplayIngestResult> {
  const now = meta.now ?? Date.now();
  const settings = await replaySettingsFor(ctx, app.id, now);
  const parsed = parseReplaySegment(body, { now, minPrivacy: settings.minPrivacy, maxAgeMs: meta.maxAgeMs });
  if (!parsed.ok) {
    if (parsed.status === 422) return { ok: true, stored: false, reason: parsed.error };
    return { ok: false, status: parsed.status ?? 400, error: parsed.error };
  }
  const seg = parsed.segment;
  const userAgent = meta.userAgent ?? '';
  const synthetic = SYNTHETICS_UA_RE.test(userAgent);
  if (!settings.enabled) return { ok: true, stored: false, stop: true, reason: 'Session replay is disabled for this application' };
  if (!synthetic && (!sessionSampled(seg.session, app.sessionSampleRate) || !sessionSampled(`r${seg.session}`, settings.sampleRate))) {
    return { ok: true, stored: false, stop: true, reason: 'Session not sampled for replay' };
  }
  const existing = rows<{ bytes: number }>(
    await ctx.db.execute(sql`select bytes from replay_sessions where app_id = ${app.id} and session_id = ${seg.session}`),
  )[0];
  if (existing && Number(existing.bytes) >= REPLAY_LIMITS.sessionBytes) {
    return { ok: true, stored: false, stop: true, reason: `Session exceeds ${Math.round(REPLAY_LIMITS.sessionBytes / 1048576)} MB of recording` };
  }

  const json = JSON.stringify(seg.records);
  const data = await gzip(Buffer.from(json), { level: 6 });
  const stats = segmentStats(seg);
  const route = seg.url || seg.name ? viewRoute({ url: seg.url ?? '', name: seg.name ?? undefined }) : null;
  const inserted = rows(
    await ctx.db.execute(sql`
      insert into replay_segments (app_id, session_id, page, seq, view_id, url, route, start_at, end_at, records, has_full, raw_bytes, bytes, data)
      values (${app.id}, ${seg.session}, ${seg.page}, ${seg.seq}, ${seg.view}, ${seg.url}, ${route},
        ${new Date(seg.from).toISOString()}::timestamptz, ${new Date(seg.to).toISOString()}::timestamptz,
        ${seg.records.length}, ${stats.hasFull}, ${Buffer.byteLength(json)}, ${data.length}, ${data})
      on conflict do nothing
      returning 1 as ok`),
  );
  // A retried request (same page and sequence number) is acknowledged without counting it twice.
  if (!inserted.length) return { ok: true, stored: false, reason: 'duplicate' };

  const view = JSON.stringify([{ id: seg.view, url: seg.url, at: seg.from }]);
  await ctx.db.execute(sql`
    insert into replay_sessions (app_id, session_id, started_at, ended_at, segment_count, record_count, bytes, views,
      click_count, dead_click_count, rage_click_count, input_count, console_error_count, first_url, width, height, privacy,
      sdk_version, has_full, updated_at)
    values (${app.id}, ${seg.session}, ${new Date(seg.from).toISOString()}::timestamptz, ${new Date(seg.to).toISOString()}::timestamptz,
      1, ${seg.records.length}, ${data.length}, ${view}::jsonb, ${stats.clicks}, ${stats.dead}, ${stats.rage}, ${stats.inputs},
      ${stats.consoleErrors}, ${seg.url}, ${stats.w}, ${stats.h}, ${seg.privacy}, ${seg.sdk}, ${stats.hasFull}, now())
    on conflict (app_id, session_id) do update set
      started_at = least(replay_sessions.started_at, excluded.started_at),
      ended_at = greatest(replay_sessions.ended_at, excluded.ended_at),
      segment_count = replay_sessions.segment_count + 1,
      record_count = replay_sessions.record_count + excluded.record_count,
      bytes = replay_sessions.bytes + excluded.bytes,
      views = case
        when replay_sessions.views @> jsonb_build_array(jsonb_build_object('id', ${seg.view}::text))
          or jsonb_array_length(replay_sessions.views) >= 200 then replay_sessions.views
        else replay_sessions.views || excluded.views end,
      click_count = replay_sessions.click_count + excluded.click_count,
      dead_click_count = replay_sessions.dead_click_count + excluded.dead_click_count,
      rage_click_count = replay_sessions.rage_click_count + excluded.rage_click_count,
      input_count = replay_sessions.input_count + excluded.input_count,
      console_error_count = replay_sessions.console_error_count + excluded.console_error_count,
      first_url = case when excluded.started_at < replay_sessions.started_at then excluded.first_url
        else coalesce(replay_sessions.first_url, excluded.first_url) end,
      width = coalesce(replay_sessions.width, excluded.width),
      height = coalesce(replay_sessions.height, excluded.height),
      privacy = case
        when 'mask' in (replay_sessions.privacy, excluded.privacy) then 'mask'
        when 'mask-user-input' in (replay_sessions.privacy, excluded.privacy) then 'mask-user-input'
        else 'allow' end,
      sdk_version = coalesce(excluded.sdk_version, replay_sessions.sdk_version),
      has_full = replay_sessions.has_full or excluded.has_full,
      updated_at = now()`);

  if (stats.interactions.length) {
    const device = userAgent ? parseUserAgent(userAgent).device : null;
    const values = stats.interactions.map(
      (i) =>
        sql`(${app.id}, ${seg.session}, ${seg.view}, ${new Date(i.ts).toISOString()}::timestamptz, ${i.kind}, ${route}, ${i.target},
          ${i.x === null ? null : Math.round(i.x)}, ${i.y === null ? null : Math.round(i.y)}, ${i.vw}, ${i.vh}, ${i.depth}, ${i.docHeight}, ${device})`,
    );
    await ctx.db.execute(sql`
      insert into replay_interactions (app_id, session_id, view_id, ts, kind, route, target, x, y, vw, vh, depth, doc_height, device)
      values ${sql.join(values, sql`, `)}`);
  }
  return { ok: true, stored: true, ...(seg.dropped ? { dropped: seg.dropped } : {}) };
}
