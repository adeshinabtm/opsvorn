// Search analytics for admins: what people look for, whether they found it and how fast it was.
// The keystrokes of one search are merged into a single entry in memory; settled entries are flushed
// to search_queries in batches by a runtime loop.
import { sql } from 'drizzle-orm';
import { searchQueries } from '../db/schema';
import type { Ctx } from '../engine/context';
import { query } from './db';
import { fold } from './text';

/** Typing that continues within this window updates the same entry. */
export const MERGE_MS = 10_000;
const CLICK_WINDOW_MS = 10 * 60_000;
const MAX_BUFFER = 5_000;
export const RETENTION_DAYS = 30;

interface Entry {
  userId: string | null;
  q: string;
  scope: string;
  source: string;
  results: number;
  tookMs: number;
  clickedType: string | null;
  at: number;
  createdAt: Date;
}

interface Buffer {
  pending: Entry[];
  last: Map<string, Entry>;
}

const buffers = new WeakMap<Ctx, Buffer>();

function bufferOf(ctx: Ctx): Buffer {
  let b = buffers.get(ctx);
  if (!b) buffers.set(ctx, (b = { pending: [], last: new Map() }));
  return b;
}

/** One query is a continuation of another while the user types or backspaces. */
function related(a: string, b: string): boolean {
  const fa = fold(a).trim();
  const fb = fold(b).trim();
  return fa.startsWith(fb) || fb.startsWith(fa);
}

export function recordSearch(
  ctx: Ctx,
  e: { userId: string | null; q: string; scope?: string; source?: string; results: number; tookMs: number },
): void {
  const q = e.q.trim().slice(0, 200);
  if (!q) return;
  const b = bufferOf(ctx);
  const now = Date.now();
  const key = e.userId ?? '';
  const source = (e.source ?? 'palette').slice(0, 20);
  const prev = b.last.get(key);
  if (prev && prev.source === source && now - prev.at < MERGE_MS && related(prev.q, q) && b.pending.includes(prev)) {
    prev.q = q;
    prev.results = e.results;
    prev.tookMs = e.tookMs;
    prev.scope = e.scope ?? prev.scope;
    prev.at = now;
    return;
  }
  const entry: Entry = {
    userId: e.userId,
    q,
    scope: (e.scope ?? '').slice(0, 100),
    source,
    results: e.results,
    tookMs: Math.round(e.tookMs * 10) / 10,
    clickedType: null,
    at: now,
    createdAt: new Date(now),
  };
  if (b.pending.length >= MAX_BUFFER) b.pending.shift();
  b.pending.push(entry);
  b.last.set(key, entry);
  if (b.last.size > 1000) b.last.delete(b.last.keys().next().value!);
}

/** Marks the user's latest matching search as successful (they opened a result of `type`). */
export async function recordClick(ctx: Ctx, userId: string, q: string, type: string): Promise<void> {
  const text = q.trim().slice(0, 200);
  if (!text) return;
  const b = bufferOf(ctx);
  for (let i = b.pending.length - 1; i >= 0; i--) {
    const e = b.pending[i]!;
    if (e.userId === userId && Date.now() - e.at < CLICK_WINDOW_MS && related(e.q, text)) {
      e.clickedType = type.slice(0, 40);
      return;
    }
  }
  const since = new Date(Date.now() - CLICK_WINDOW_MS).toISOString();
  await ctx.db.execute(sql`
    update search_queries set clicked_type = ${type.slice(0, 40)}
    where id = (
      select id from search_queries
      where user_id = ${userId} and lower(q) = lower(${text}) and created_at > ${since}::timestamptz
      order by id desc limit 1
    )`);
}

/** Whether a search by this user from this origin is still waiting in memory to be written. */
export function hasPendingSearch(ctx: Ctx, userId: string, source: string): boolean {
  return Boolean(buffers.get(ctx)?.pending.some((e) => e.userId === userId && e.source === source));
}

/** Writes settled entries (or all of them with `force`) to the database. */
export async function flushSearchAnalytics(ctx: Ctx, force = false): Promise<number> {
  const b = buffers.get(ctx);
  if (!b?.pending.length) return 0;
  const cutoff = Date.now() - MERGE_MS;
  const ready = force ? b.pending : b.pending.filter((e) => e.at < cutoff);
  if (!ready.length) return 0;
  const take = new Set(ready);
  b.pending = b.pending.filter((e) => !take.has(e));
  for (const [k, e] of b.last) if (take.has(e)) b.last.delete(k);
  for (let i = 0; i < ready.length; i += 200) {
    const chunk = ready.slice(i, i + 200);
    try {
      await ctx.db.insert(searchQueries).values(
        chunk.map((e) => ({
          userId: e.userId,
          q: e.q,
          scope: e.scope,
          source: e.source,
          results: e.results,
          tookMs: e.tookMs,
          clickedType: e.clickedType,
          createdAt: e.createdAt,
        })),
      );
    } catch (err) {
      ctx.log.debug('search analytics: flush failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  return ready.length;
}

export async function pruneSearchAnalytics(ctx: Ctx, days = RETENTION_DAYS): Promise<number> {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = await query<{ id: number }>(ctx, sql`delete from search_queries where created_at < ${cutoff}::timestamptz returning id`);
  return rows.length;
}

export interface SearchAnalytics {
  days: number;
  totals: { searches: number; users: number; zeroResults: number; clicked: number; clickThrough: number; p50Ms: number; p95Ms: number };
  topQueries: { q: string; searches: number; avgResults: number; clicks: number }[];
  zeroResults: { q: string; searches: number }[];
  clickedTypes: { type: string; clicks: number }[];
  daily: { day: string; searches: number; zeroResults: number }[];
  sources: { source: string; searches: number }[];
}

export async function searchAnalytics(ctx: Ctx, days: number): Promise<SearchAnalytics> {
  await flushSearchAnalytics(ctx, true);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const where = sql`created_at > ${since}::timestamptz`;
  const [totals, top, zero, types, daily, sources] = await Promise.all([
    query<Record<string, number | string | null>>(
      ctx,
      sql`select count(*)::int as searches, count(distinct user_id)::int as users,
            coalesce(sum(case when results = 0 then 1 else 0 end), 0)::int as zero,
            coalesce(sum(case when clicked_type is not null then 1 else 0 end), 0)::int as clicked,
            coalesce(percentile_cont(0.5) within group (order by took_ms), 0)::float8 as p50,
            coalesce(percentile_cont(0.95) within group (order by took_ms), 0)::float8 as p95
          from search_queries where ${where}`,
    ),
    query<{ q: string; n: number; avg: number; clicks: number }>(
      ctx,
      sql`select lower(q) as q, count(*)::int as n, avg(results)::float8 as avg,
            coalesce(sum(case when clicked_type is not null then 1 else 0 end), 0)::int as clicks
          from search_queries where ${where} group by 1 order by n desc, q limit 20`,
    ),
    query<{ q: string; n: number }>(
      ctx,
      sql`select lower(q) as q, count(*)::int as n from search_queries where ${where} and results = 0 group by 1 order by n desc, q limit 20`,
    ),
    query<{ type: string; n: number }>(
      ctx,
      sql`select clicked_type as type, count(*)::int as n from search_queries where ${where} and clicked_type is not null group by 1 order by n desc limit 20`,
    ),
    query<{ day: string; n: number; zero: number }>(
      ctx,
      sql`select to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day, count(*)::int as n,
            coalesce(sum(case when results = 0 then 1 else 0 end), 0)::int as zero
          from search_queries where ${where} group by 1 order by 1`,
    ),
    query<{ source: string; n: number }>(ctx, sql`select source, count(*)::int as n from search_queries where ${where} group by 1 order by n desc`),
  ]);
  const t = totals[0] ?? {};
  const searches = Number(t.searches ?? 0);
  const clicked = Number(t.clicked ?? 0);
  return {
    days,
    totals: {
      searches,
      users: Number(t.users ?? 0),
      zeroResults: Number(t.zero ?? 0),
      clicked,
      clickThrough: searches ? Math.round((clicked / searches) * 1000) / 1000 : 0,
      p50Ms: Math.round(Number(t.p50 ?? 0) * 10) / 10,
      p95Ms: Math.round(Number(t.p95 ?? 0) * 10) / 10,
    },
    topQueries: top.map((r) => ({ q: r.q, searches: Number(r.n), avgResults: Math.round(Number(r.avg) * 10) / 10, clicks: Number(r.clicks) })),
    zeroResults: zero.map((r) => ({ q: r.q, searches: Number(r.n) })),
    clickedTypes: types.map((r) => ({ type: r.type, clicks: Number(r.n) })),
    daily: daily.map((r) => ({ day: r.day, searches: Number(r.n), zeroResults: Number(r.zero) })),
    sources: sources.map((r) => ({ source: r.source, searches: Number(r.n) })),
  };
}
