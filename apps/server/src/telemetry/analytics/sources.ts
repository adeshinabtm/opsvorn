// Analytics sources: each web app, backend or mobile app sends events with its own write key.
// Write keys are write-only and, like Segment's, safe to embed in a web page; allowed origins
// restrict which sites may send browser events with them.
import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import { parseOriginPattern } from '../rum/cors';
import { isoOf, isoOrNull, jsonOf, num, query } from './sqlutil';
import type { AnalyticsSource } from './types';

export const WRITE_KEY_PREFIX = 'vwk_';
export const SOURCE_KINDS = ['browser', 'server', 'mobile', 'import'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export interface SourceRow {
  id: string;
  name: string;
  kind: SourceKind;
  writeKey: string;
  allowedOrigins: string[];
  enabled: boolean;
}

const TTL_MS = 30_000;
const caches = new WeakMap<object, Map<string, { row: SourceRow | null; at: number }>>();

function cacheFor(ctx: Pick<Ctx, 'db'>) {
  let c = caches.get(ctx.db);
  if (!c) caches.set(ctx.db, (c = new Map()));
  return c;
}

export function invalidateSources(ctx: Pick<Ctx, 'db'>): void {
  cacheFor(ctx).clear();
}

export function generateWriteKey(): string {
  return `${WRITE_KEY_PREFIX}${crypto.randomBytes(18).toString('base64url')}`;
}

function toRow(r: Record<string, unknown>): SourceRow {
  return {
    id: String(r.id),
    name: String(r.name),
    kind: (SOURCE_KINDS as readonly string[]).includes(String(r.kind)) ? (r.kind as SourceKind) : 'browser',
    writeKey: String(r.write_key),
    allowedOrigins: jsonOf<string[]>(r.allowed_origins, []),
    enabled: Boolean(r.enabled),
  };
}

/** Looks up a source by write key (cached briefly; unknown keys return null, disabled sources are returned). */
export async function sourceByWriteKey(ctx: Pick<Ctx, 'db'>, writeKey: string): Promise<SourceRow | null> {
  if (!writeKey.startsWith(WRITE_KEY_PREFIX) || writeKey.length > 100) return null;
  const cache = cacheFor(ctx);
  const hit = cache.get(writeKey);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.row;
  const [r] = await query<Record<string, unknown>>(ctx, sql`select id, name, kind, write_key, allowed_origins, enabled from analytics_sources where write_key = ${writeKey}`);
  const row = r ? toRow(r) : null;
  if (cache.size > 1000) cache.clear();
  cache.set(writeKey, { row, at: Date.now() });
  return row;
}

function toApi(r: Record<string, unknown>): AnalyticsSource {
  const row = toRow(r);
  return {
    ...row,
    eventCount: num(r.event_count),
    lastEventAt: isoOrNull(r.last_event_at),
    createdAt: isoOf(r.created_at),
  };
}

export async function listSources(ctx: Pick<Ctx, 'db'>): Promise<AnalyticsSource[]> {
  const list = await query<Record<string, unknown>>(ctx, sql`select * from analytics_sources order by created_at`);
  return list.map(toApi);
}

export async function getSource(ctx: Pick<Ctx, 'db'>, id: string): Promise<AnalyticsSource> {
  const [r] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_sources where id = ${id}`);
  if (!r) throw notFound('Source');
  return toApi(r);
}

export function normalizeOrigins(list: string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of list ?? []) {
    const v = parseOriginPattern(raw);
    if (!v) throw badRequest(`Invalid origin "${raw}": use https://example.com or https://*.example.com`);
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

export interface SourceInput {
  name: string;
  kind?: SourceKind;
  allowedOrigins?: string[];
  enabled?: boolean;
}

export async function createSource(ctx: Pick<Ctx, 'db'>, input: SourceInput, userId: string | null, writeKey = generateWriteKey()): Promise<AnalyticsSource> {
  const origins = normalizeOrigins(input.allowedOrigins);
  const [r] = await query<Record<string, unknown>>(
    ctx,
    sql`insert into analytics_sources (name, kind, write_key, allowed_origins, enabled, created_by)
        values (${input.name}, ${input.kind ?? 'browser'}, ${writeKey}, ${JSON.stringify(origins)}::jsonb, ${input.enabled ?? true}, ${userId})
        returning *`,
  );
  invalidateSources(ctx);
  return toApi(r!);
}

export async function updateSource(ctx: Pick<Ctx, 'db'>, id: string, input: Partial<SourceInput>): Promise<AnalyticsSource> {
  const cur = await getSource(ctx, id);
  const origins = input.allowedOrigins ? normalizeOrigins(input.allowedOrigins) : cur.allowedOrigins;
  await ctx.db.execute(sql`
    update analytics_sources set name = ${input.name ?? cur.name}, kind = ${input.kind ?? cur.kind},
      allowed_origins = ${JSON.stringify(origins)}::jsonb, enabled = ${input.enabled ?? cur.enabled}, updated_at = now()
    where id = ${id}`);
  invalidateSources(ctx);
  return getSource(ctx, id);
}

export async function rotateSource(ctx: Pick<Ctx, 'db'>, id: string): Promise<AnalyticsSource> {
  await getSource(ctx, id);
  await ctx.db.execute(sql`update analytics_sources set write_key = ${generateWriteKey()}, updated_at = now() where id = ${id}`);
  invalidateSources(ctx);
  return getSource(ctx, id);
}

export async function deleteSource(ctx: Pick<Ctx, 'db'>, id: string): Promise<void> {
  const res = await query<{ id: string }>(ctx, sql`delete from analytics_sources where id = ${id} returning id`);
  if (!res.length) throw notFound('Source');
  invalidateSources(ctx);
}

/** Adds received messages (every call type) to a source's counters. */
export async function recordSourceUsage(ctx: Pick<Ctx, 'db'>, sourceId: string, count: number): Promise<void> {
  if (count <= 0) return;
  await ctx.db.execute(sql`update analytics_sources set event_count = event_count + ${count}, last_event_at = now() where id = ${sourceId}`);
}
