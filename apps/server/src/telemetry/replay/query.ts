// Read side of session replay: the list of recorded sessions (joined with their RUM session for user,
// device and error counts), one session with its segments, the decompressed records the player
// streams, lookups for the RUM pages' Play buttons, and click/scroll heatmaps.
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import {
  REPLAY_LIMITS,
  REPLAY_PRIVACY_LEVELS,
  type ReplayHeatmap,
  type ReplayHeatmapPoint,
  type ReplayHeatmapView,
  type ReplayLookup,
  type ReplayPrivacy,
  type ReplayRecord,
  type ReplaySegmentData,
  type ReplaySegmentInfo,
  type ReplaySegmentsResponse,
  type ReplaySessionDetail,
  type ReplaySessionList,
  type ReplaySessionSort,
  type ReplaySessionSummary,
} from '../../shared/replay';
import { andAll, epochMs, isoOf, likePattern, num, numOrNull, rows, strOrNull, tsParam } from '../rum/sqlutil';

const gunzip = promisify(zlib.gunzip);

type Db = Pick<Ctx, 'db'>;
type Row = Record<string, unknown>;

/** A session still receiving segments within this window counts as live. */
const LIVE_MS = 60_000;
/** How long after its snapshot a heatmap background keeps taking the changes of the page (content that loaded later). */
const BACKGROUND_SETTLE_MS = 10_000;
/** Segments read after the snapshot's for a heatmap background (the recorder sends one every 5 s). */
const BACKGROUND_SEGMENTS = 4;
/** Latest visits considered for a heatmap background. */
const BACKGROUND_CANDIDATES = 25;

export interface ReplayListQuery {
  from: number;
  to: number;
  app?: string;
  /** Session id, user id, name or e-mail, or a URL fragment. */
  query?: string;
  hasErrors?: boolean;
  hasFrustration?: boolean;
  minDurationMs?: number;
  maxDurationMs?: number;
  browser?: string;
  os?: string;
  device?: string;
  country?: string;
  env?: string;
  version?: string;
  /** Recorded on this route (URL path or view name) at some point. */
  route?: string;
  /** Sessions of synthetic browser checks: excluded by default, like on the RUM pages. */
  synthetics?: 'exclude' | 'include' | 'only';
  sort?: ReplaySessionSort;
  limit?: number;
  offset?: number;
}

const SUMMARY_COLUMNS = sql`
  r.app_id::text as app_id, a.name as app_name, r.session_id,
  ${epochMs('r.started_at')} as started_ms, ${epochMs('r.ended_at')} as ended_ms,
  r.segment_count, r.bytes::float8 as bytes, r.record_count, jsonb_array_length(r.views) as view_count,
  r.click_count, r.dead_click_count, r.rage_click_count, r.input_count, r.console_error_count,
  r.first_url, r.width, r.height, r.privacy, r.sdk_version,
  s.browser, s.os, s.device, s.country, s.user_id, s.user_name, s.user_email, s.env, s.version,
  greatest(coalesce(s.error_count, 0), r.console_error_count) as error_count,
  greatest(coalesce(s.frustration_count, 0), r.rage_click_count + r.dead_click_count) as frustration_count`;

const FROM = sql`replay_sessions r join rum_apps a on a.id = r.app_id left join rum_sessions s on s.id = r.session_id and s.app_id = r.app_id`;

const ORDER: Record<ReplaySessionSort, string> = {
  recent: 'r.started_at desc',
  oldest: 'r.started_at asc',
  duration: '(r.ended_at - r.started_at) desc, r.started_at desc',
  errors: 'greatest(coalesce(s.error_count, 0), r.console_error_count) desc, r.started_at desc',
  frustration: 'greatest(coalesce(s.frustration_count, 0), r.rage_click_count + r.dead_click_count) desc, r.started_at desc',
  activity: '(r.click_count + r.input_count) desc, r.started_at desc',
};

const privacyOf = (v: unknown): ReplayPrivacy => ((REPLAY_PRIVACY_LEVELS as readonly unknown[]).includes(v) ? (v as ReplayPrivacy) : 'mask');

function toSummary(r: Row, now: number): ReplaySessionSummary {
  const started = num(r.started_ms);
  const ended = num(r.ended_ms);
  const w = numOrNull(r.width);
  const h = numOrNull(r.height);
  return {
    appId: String(r.app_id),
    appName: String(r.app_name),
    sessionId: String(r.session_id),
    startedAt: isoOf(started),
    endedAt: isoOf(ended),
    durationMs: Math.max(0, ended - started),
    live: now - ended < LIVE_MS,
    segmentCount: num(r.segment_count),
    bytes: num(r.bytes),
    recordCount: num(r.record_count),
    viewCount: num(r.view_count),
    clickCount: num(r.click_count),
    deadClickCount: num(r.dead_click_count),
    rageClickCount: num(r.rage_click_count),
    inputCount: num(r.input_count),
    consoleErrorCount: num(r.console_error_count),
    firstUrl: strOrNull(r.first_url),
    viewport: w !== null && h !== null ? { w, h } : null,
    privacy: privacyOf(r.privacy),
    browser: strOrNull(r.browser),
    os: strOrNull(r.os),
    device: strOrNull(r.device),
    country: strOrNull(r.country),
    sdkVersion: strOrNull(r.sdk_version),
    user: { id: strOrNull(r.user_id), name: strOrNull(r.user_name), email: strOrNull(r.user_email) },
    errorCount: num(r.error_count),
    frustrationCount: num(r.frustration_count),
    env: strOrNull(r.env),
    version: strOrNull(r.version),
  };
}

function listConds(q: ReplayListQuery): SQL[] {
  const conds: SQL[] = [sql`r.ended_at >= ${tsParam(q.from)}`, sql`r.started_at <= ${tsParam(q.to)}`, sql`r.has_full`];
  if (q.app) conds.push(sql`r.app_id = ${q.app}`);
  if (q.browser) conds.push(sql`s.browser = ${q.browser}`);
  if (q.os) conds.push(sql`s.os = ${q.os}`);
  if (q.device) conds.push(sql`s.device = ${q.device}`);
  if (q.country) conds.push(sql`s.country = ${q.country.toUpperCase()}`);
  if (q.env) conds.push(sql`s.env = ${q.env}`);
  if (q.version) conds.push(sql`s.version = ${q.version}`);
  if (q.synthetics === 'only') conds.push(sql`coalesce(s.synthetic, false)`);
  else if (q.synthetics !== 'include') conds.push(sql`not coalesce(s.synthetic, false)`);
  if (q.hasErrors) conds.push(sql`(coalesce(s.error_count, 0) > 0 or r.console_error_count > 0)`);
  if (q.hasFrustration) conds.push(sql`(coalesce(s.frustration_count, 0) > 0 or r.rage_click_count > 0 or r.dead_click_count > 0)`);
  if (q.minDurationMs && q.minDurationMs > 0) conds.push(sql`r.ended_at - r.started_at >= make_interval(secs => ${q.minDurationMs / 1000}::float8)`);
  if (q.maxDurationMs && q.maxDurationMs > 0) conds.push(sql`r.ended_at - r.started_at <= make_interval(secs => ${q.maxDurationMs / 1000}::float8)`);
  if (q.route) {
    conds.push(sql`exists (select 1 from replay_segments g where g.app_id = r.app_id and g.session_id = r.session_id and g.route = ${q.route})`);
  }
  const text = q.query?.trim();
  if (text) {
    const pat = likePattern(text);
    conds.push(
      sql`(r.session_id = ${text} or coalesce(s.user_id, '') ilike ${pat} or coalesce(s.user_name, '') ilike ${pat} or coalesce(s.user_email, '') ilike ${pat} or coalesce(r.first_url, '') ilike ${pat})`,
    );
  }
  return conds;
}

/** Recorded sessions overlapping the time range, newest first by default. */
export async function listReplays(ctx: Db, q: ReplayListQuery, now = Date.now()): Promise<ReplaySessionList> {
  const where = andAll(listConds(q));
  const limit = Math.min(200, Math.max(1, q.limit ?? 50));
  const offset = Math.max(0, q.offset ?? 0);
  const list = rows<Row>(
    await ctx.db.execute(sql`
      select ${SUMMARY_COLUMNS} from ${FROM}
      where ${where}
      order by ${sql.raw(ORDER[q.sort ?? 'recent'])}, r.session_id
      limit ${limit} offset ${offset}`),
  );
  const [stats] = rows<Row>(
    await ctx.db.execute(sql`
      select count(*)::int as sessions,
        count(*) filter (where coalesce(s.error_count, 0) > 0 or r.console_error_count > 0)::int as with_errors,
        count(*) filter (where coalesce(s.frustration_count, 0) > 0 or r.rage_click_count > 0 or r.dead_click_count > 0)::int as frustrated,
        coalesce(avg(extract(epoch from (r.ended_at - r.started_at)) * 1000), 0)::float8 as avg_ms,
        coalesce(sum(r.bytes), 0)::float8 as bytes
      from ${FROM} where ${where}`),
  );
  return {
    replays: list.map((r) => toSummary(r, now)),
    total: num(stats?.sessions),
    stats: {
      sessions: num(stats?.sessions),
      withErrors: num(stats?.with_errors),
      frustrated: num(stats?.frustrated),
      avgDurationMs: Math.round(num(stats?.avg_ms)),
      bytes: num(stats?.bytes),
    },
  };
}

async function summaryRow(ctx: Db, sessionId: string, appId?: string): Promise<Row | undefined> {
  return rows<Row>(
    await ctx.db.execute(sql`
      select ${SUMMARY_COLUMNS} from ${FROM}
      where r.session_id = ${sessionId} ${appId ? sql`and r.app_id = ${appId}` : sql``}
      order by r.started_at desc limit 1`),
  )[0];
}

/** One recorded session and the list of its segments (without their records). */
export async function replayDetail(ctx: Db, sessionId: string, appId?: string, now = Date.now()): Promise<ReplaySessionDetail | null> {
  const r = await summaryRow(ctx, sessionId, appId);
  if (!r) return null;
  const segments = rows<Row>(
    await ctx.db.execute(sql`
      select page, seq, view_id, url, route, ${epochMs('start_at')} as start_ms, ${epochMs('end_at')} as end_ms,
        records, bytes, raw_bytes, has_full
      from replay_segments
      where app_id = ${String(r.app_id)} and session_id = ${sessionId}
      order by start_at, page, seq
      limit 5000`),
  ).map(
    (s): ReplaySegmentInfo => ({
      page: String(s.page),
      seq: num(s.seq),
      viewId: String(s.view_id),
      url: strOrNull(s.url),
      route: strOrNull(s.route),
      from: isoOf(s.start_ms),
      to: isoOf(s.end_ms),
      records: num(s.records),
      bytes: num(s.bytes),
      rawBytes: num(s.raw_bytes),
      hasFull: s.has_full === true || s.has_full === 't',
    }),
  );
  return { replay: toSummary(r, now), segments };
}

/** Bytes of a bytea value (node-postgres: Buffer, PGlite: Uint8Array, otherwise hex text). */
function bytesOf(v: unknown): Buffer {
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'string' && v.startsWith('\\x')) return Buffer.from(v.slice(2), 'hex');
  throw new Error('Unexpected bytea value');
}

export async function decodeRecords(data: unknown): Promise<ReplayRecord[]> {
  return JSON.parse((await gunzip(bytesOf(data))).toString('utf8')) as ReplayRecord[];
}

const CURSOR_RE = /^(\d{1,16})~([A-Za-z0-9_-]{4,64})~(\d{1,8})$/;

export const isReplayCursor = (v: string) => CURSOR_RE.test(v);

/**
 * The next page of a session's segments with their records, in start order. A page holds at most
 * REPLAY_LIMITS.segmentsPageBytes of (decompressed) records, and always at least one segment.
 */
export async function replaySegments(ctx: Db, appId: string, sessionId: string, cursor?: string | null, maxBytes: number = REPLAY_LIMITS.segmentsPageBytes): Promise<ReplaySegmentsResponse> {
  const m = cursor ? CURSOR_RE.exec(cursor) : null;
  const after = m ? sql`and (start_at, page, seq) > (${tsParam(Number(m[1]))}, ${m[2]}, ${Number(m[3])})` : sql``;
  const keys = rows<Row>(
    await ctx.db.execute(sql`
      select page, seq, ${epochMs('start_at')} as start_ms, raw_bytes from replay_segments
      where app_id = ${appId} and session_id = ${sessionId} ${after}
      order by start_at, page, seq limit 1000`),
  );
  let total = 0;
  let count = 0;
  for (const k of keys) {
    if (count > 0 && total + num(k.raw_bytes) > maxBytes) break;
    total += num(k.raw_bytes);
    count++;
  }
  if (!count) return { segments: [], next: null };
  const pick = keys.slice(0, count);
  const list = rows<Row>(
    await ctx.db.execute(sql`
      select page, seq, view_id, url, ${epochMs('start_at')} as start_ms, ${epochMs('end_at')} as end_ms, data
      from replay_segments
      where app_id = ${appId} and session_id = ${sessionId}
        and (page, seq) in (${sql.join(
          pick.map((k) => sql`(${String(k.page)}, ${num(k.seq)})`),
          sql`, `,
        )})
      order by start_at, page, seq`),
  );
  const segments: ReplaySegmentData[] = [];
  for (const s of list) {
    segments.push({
      page: String(s.page),
      seq: num(s.seq),
      viewId: String(s.view_id),
      url: strOrNull(s.url),
      from: num(s.start_ms),
      to: num(s.end_ms),
      records: await decodeRecords(s.data),
    });
  }
  const last = pick[pick.length - 1]!;
  const more = keys.length > count;
  return { segments, next: more ? `${Math.round(num(last.start_ms))}~${String(last.page)}~${num(last.seq)}` : null };
}

/** Which of these RUM sessions have a replay. */
export async function replayLookup(ctx: Db, sessionIds: string[], appId?: string): Promise<ReplayLookup> {
  const ids = [...new Set(sessionIds)].slice(0, 500);
  if (!ids.length) return { replays: {} };
  const list = rows<Row>(
    await ctx.db.execute(sql`
      select session_id, app_id::text as app_id, ${epochMs('started_at')} as started_ms, ${epochMs('ended_at')} as ended_ms
      from replay_sessions
      where session_id in (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )}) and has_full ${appId ? sql`and app_id = ${appId}` : sql``}`),
  );
  const replays: ReplayLookup['replays'] = {};
  for (const r of list) {
    replays[String(r.session_id)] = {
      appId: String(r.app_id),
      startedAt: isoOf(r.started_ms),
      endedAt: isoOf(r.ended_ms),
      durationMs: Math.max(0, num(r.ended_ms) - num(r.started_ms)),
    };
  }
  return { replays };
}

/** Deletes a session's recording (segments, interactions and index row). */
export async function deleteReplay(ctx: Db, appId: string, sessionId: string): Promise<boolean> {
  const res = rows(await ctx.db.execute(sql`delete from replay_sessions where app_id = ${appId} and session_id = ${sessionId} returning 1 as ok`));
  await ctx.db.execute(sql`delete from replay_segments where app_id = ${appId} and session_id = ${sessionId}`);
  await ctx.db.execute(sql`delete from replay_interactions where app_id = ${appId} and session_id = ${sessionId}`);
  return res.length > 0;
}

// ---------------------------------------------------------------- heatmaps

export interface ReplayHeatmapQuery {
  app: string;
  from: number;
  to: number;
  device?: string;
}

/** Sessions of synthetic browser checks, which always click the same spots, stay out of heatmaps. */
const notSynthetic = (alias: 'i' | 'g') =>
  sql`not exists (select 1 from rum_sessions s where s.id = ${sql.raw(alias)}.session_id and s.app_id = ${sql.raw(alias)}.app_id and s.synthetic)`;

function heatConds(q: ReplayHeatmapQuery): SQL[] {
  const conds = [sql`i.app_id = ${q.app}`, sql`i.ts >= ${tsParam(q.from)}`, sql`i.ts <= ${tsParam(q.to)}`, notSynthetic('i')];
  if (q.device) conds.push(sql`i.device = ${q.device}`);
  return conds;
}

/** Routes with recorded interactions, by clicks. */
export async function replayHeatmapViews(ctx: Db, q: ReplayHeatmapQuery): Promise<ReplayHeatmapView[]> {
  const list = rows<Row>(
    await ctx.db.execute(sql`
      select i.route,
        count(*) filter (where i.kind = 'click')::int as clicks,
        count(*) filter (where i.kind = 'dead')::int as dead,
        count(*) filter (where i.kind = 'rage')::int as rage,
        count(distinct i.session_id)::int as sessions
      from replay_interactions i
      where ${andAll(heatConds(q))} and i.route is not null
      group by i.route
      order by sessions desc, clicks desc, i.route
      limit 200`),
  );
  return list.map((r) => ({ route: String(r.route), clicks: num(r.clicks), deadClicks: num(r.dead), rageClicks: num(r.rage), sessions: num(r.sessions) }));
}

/** Clicks and scroll depth of one route, with a recorded visit to draw them on. */
export async function replayHeatmap(ctx: Db, q: ReplayHeatmapQuery & { route: string }): Promise<ReplayHeatmap> {
  const where = andAll([...heatConds(q), sql`i.route = ${q.route}`]);
  const points = rows<Row>(
    await ctx.db.execute(sql`
      select i.x, i.y, i.vw, i.kind, i.target from replay_interactions i
      where ${where} and i.kind in ('click', 'dead', 'rage') and i.x is not null and i.y is not null
      order by i.ts desc limit 5000`),
  ).map(
    (r): ReplayHeatmapPoint => ({
      x: num(r.x),
      y: num(r.y),
      vw: num(r.vw),
      kind: r.kind === 'dead' ? 'dead' : r.kind === 'rage' ? 'rage' : 'click',
      target: strOrNull(r.target),
    }),
  );
  const targets = rows<Row>(
    await ctx.db.execute(sql`
      select i.target,
        count(*) filter (where i.kind = 'click')::int as clicks,
        count(*) filter (where i.kind = 'dead')::int as dead,
        count(*) filter (where i.kind = 'rage')::int as rage
      from replay_interactions i
      where ${where} and i.kind in ('click', 'dead', 'rage') and i.target is not null
      group by i.target
      order by clicks desc, rage desc, dead desc, i.target
      limit 25`),
  ).map((r) => ({ target: String(r.target), clicks: num(r.clicks), dead: num(r.dead), rage: num(r.rage) }));
  // Deepest point of each visit (a view of a session) as a share of the page height.
  const buckets = rows<Row>(
    await ctx.db.execute(sql`
      with v as (
        select least(1, max(i.depth)::float8 / nullif(max(i.doc_height), 0)) as reach
        from replay_interactions i
        where ${where} and i.kind = 'scroll'
        group by i.session_id, i.view_id
      )
      select floor(reach * 10)::int as b, count(*)::int as n from v where reach is not null group by 1`),
  );
  const visits = buckets.reduce((a, r) => a + num(r.n), 0);
  const scrollReach = Array.from({ length: 10 }, (_, i) => {
    if (!visits) return 0;
    const reached = buckets.filter((r) => num(r.b) >= i + 1).reduce((a, r) => a + num(r.n), 0);
    return Math.round((reached / visits) * 1000) / 10;
  });
  const [sessions] = rows<Row>(await ctx.db.execute(sql`select count(distinct i.session_id)::int as n from replay_interactions i where ${where}`));
  return {
    appId: q.app,
    route: q.route,
    device: q.device ?? null,
    points,
    targets,
    scrollReach,
    sessions: num(sessions?.n),
    background: await heatmapBackground(ctx, q),
  };
}

/**
 * The route's page as a recent visit (on `device`) rendered it: its full snapshot and the changes
 * that followed until the visitor scrolled the window or interacted, the view ended or
 * BACKGROUND_SETTLE_MS passed. Of the BACKGROUND_CANDIDATES latest visits, preferably on the device
 * most clicks came from (so desktop clicks are not drawn on a phone), the one with the most clicks
 * on the page wins, so the background shows the state people click in (a cart with items rather
 * than the empty cart a passer-by saw). The recorder sends a snapshot as a segment of its own, so
 * the visit's next segments are read too.
 */
async function heatmapBackground(ctx: Db, q: ReplayHeatmapQuery & { route: string }): Promise<ReplayHeatmap['background']> {
  const maxBytes = 4 * 1024 * 1024;
  const device = q.device
    ? sql`and exists (select 1 from replay_interactions i where i.app_id = g.app_id and i.session_id = g.session_id and i.device = ${q.device})`
    : sql``;
  const [seg] = rows<Row>(
    await ctx.db.execute(sql`
      with usual as (
        select i.device from replay_interactions i
        where ${andAll([...heatConds(q), sql`i.route = ${q.route}`])} and i.kind <> 'scroll'
        group by i.device
        order by count(*) desc, i.device
        limit 1
      ), recent as (
        select g.session_id, g.page, g.seq, g.view_id, g.start_at,
          (g.start_at <= ${tsParam(q.to)} and g.start_at >= ${tsParam(q.from)}) as in_range,
          exists (select 1 from replay_interactions i
            where i.app_id = g.app_id and i.session_id = g.session_id and i.device is not distinct from (select u.device from usual u)) as usual_device
        from replay_segments g
        where g.app_id = ${q.app} and g.route = ${q.route} and g.has_full and g.raw_bytes <= ${maxBytes} and ${notSynthetic('g')} ${device}
        order by in_range desc, usual_device desc, g.start_at desc
        limit ${BACKGROUND_CANDIDATES}
      ), best as (
        select r.session_id, r.page, r.seq from recent r
        order by r.in_range desc, r.usual_device desc,
          (select count(*) from replay_interactions i
            where i.app_id = ${q.app} and i.session_id = r.session_id and i.view_id = r.view_id and i.kind <> 'scroll') desc,
          r.start_at desc
        limit 1
      )
      select g.session_id, g.page, g.seq, g.url, ${epochMs('g.start_at')} as start_ms, g.data
      from best b join replay_segments g on g.app_id = ${q.app} and g.session_id = b.session_id and g.page = b.page and g.seq = b.seq`),
  );
  if (!seg) return null;
  const first = await decodeRecords(seg.data);
  const start = first.findIndex((r) => r.k === 'full');
  if (start < 0) return null;
  const settled = first[start]!.t + BACKGROUND_SETTLE_MS;
  const records: ReplayRecord[] = [];
  let width = 0;
  let height = 0;
  let at = first[start]!.t;
  let snapshot = false;
  /** Takes the page's records from `list[from..]`; false once the page has settled. */
  const take = (list: ReplayRecord[], from: number): boolean => {
    for (let i = from; i < list.length; i++) {
      const r = list[i]!;
      if (snapshot && (r.k === 'full' || r.k === 'meta' || r.t > settled)) return false;
      if (r.k === 'click' || r.k === 'dead' || r.k === 'input' || (r.k === 'scroll' && r.dh !== undefined && r.y > 0)) return false;
      if (r.k === 'full') snapshot = true;
      if (r.k === 'meta' || r.k === 'vp') {
        width ||= r.w;
        height ||= r.h;
      }
      if (r.k === 'move' || r.k === 'log' || r.k === 'focus') continue;
      // Each segment's times are corrected for clock skew on their own, so a later segment's
      // changes can be stamped a little before the snapshot: as in the player, time only moves on.
      records.push(r.t < at ? { ...r, t: at } : r);
      at = Math.max(at, r.t);
    }
    return true;
  };
  // From the meta record preceding the snapshot.
  if (take(first, start > 0 && first[start - 1]!.k === 'meta' ? start - 1 : start)) {
    const next = rows<Row>(
      await ctx.db.execute(sql`
        select g.raw_bytes, g.data from replay_segments g
        where g.app_id = ${q.app} and g.session_id = ${String(seg.session_id)} and g.page = ${String(seg.page)}
          and g.seq > ${num(seg.seq)} and g.start_at <= ${tsParam(settled)}
        order by g.seq
        limit ${BACKGROUND_SEGMENTS}`),
    );
    for (const n of next) {
      if (num(n.raw_bytes) > maxBytes || !take(await decodeRecords(n.data), 0)) break;
    }
  }
  return { records, at, width, height, url: strOrNull(seg.url), sessionId: String(seg.session_id), takenAt: isoOf(seg.start_ms) };
}
