// Segments: saved groups of people defined by properties ("plan = pro") and behaviour ("did
// checkout_completed at least twice in the last 30 days"). Sizes are snapshotted daily so the
// segment page shows a trend; missing days are backfilled by evaluating the definition as of that
// day (property conditions use current properties, so backfilled sizes are approximate).
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import { segmentPredicate } from './filters';
import { personSummary } from './users';
import { DAY_MS, isoOf, isoOrNull, jsonOf, jsonParam, num, numOrNull, query, strOrNull, tsParam } from './sqlutil';
import type { AnalyticsSegment, PersonSummary, SegmentCondition, SegmentDefinition, SegmentDetail } from './types';

const MAX_CONDITIONS = 20;
const BACKFILL_DAYS = 30;

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const endOfDay = (day: string) => Date.parse(`${day}T00:00:00Z`) + DAY_MS;

export function normalizeDefinition(raw: unknown): SegmentDefinition {
  const def = (raw ?? {}) as Partial<SegmentDefinition>;
  const conditions = Array.isArray(def.conditions) ? def.conditions : [];
  if (conditions.length > MAX_CONDITIONS) throw badRequest(`A segment has at most ${MAX_CONDITIONS} conditions`);
  const clean = conditions.map((c): SegmentCondition => {
    if (c?.type === 'property') {
      if (!c.filter?.key) throw badRequest('A property condition needs a property');
      return { type: 'property', filter: c.filter };
    }
    if (c?.type === 'event') {
      if (!c.event) throw badRequest('An event condition needs an event');
      const days = Math.min(Math.max(Math.trunc(Number(c.days) || 30), 1), 400);
      const count = Math.min(Math.max(Math.trunc(Number(c.count) || 0), 0), 1_000_000);
      const op = c.op === 'lt' || c.op === 'eq' ? c.op : 'gte';
      return { type: 'event', event: c.event, filters: c.filters ?? [], op, count: op === 'gte' ? Math.max(count, 1) : count, days };
    }
    throw badRequest('Unknown segment condition');
  });
  return { match: def.match === 'any' ? 'any' : 'all', conditions: clean };
}

function segmentRow(r: Record<string, unknown>): AnalyticsSegment {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description ?? ''),
    definition: normalizeDefinitionSafe(r.definition),
    size: numOrNull(r.size),
    sizeAt: isoOrNull(r.size_at),
    createdBy: strOrNull(r.created_by),
    createdAt: isoOf(r.created_at),
    updatedAt: isoOf(r.updated_at),
  };
}

function normalizeDefinitionSafe(raw: unknown): SegmentDefinition {
  try {
    return normalizeDefinition(jsonOf(raw, {}));
  } catch {
    return { match: 'all', conditions: [] };
  }
}

/** People in the segment as of `asOf` (only people first seen before then). */
export async function segmentSize(ctx: Pick<Ctx, 'db'>, def: SegmentDefinition, asOf = Date.now()): Promise<number> {
  const [row] = await query<{ n: unknown }>(
    ctx,
    sql`select count(*) as n from analytics_users u where u.first_seen < ${tsParam(asOf)} and ${segmentPredicate('u', def, asOf)}`,
  );
  return num(row?.n);
}

export async function segmentMembers(ctx: Pick<Ctx, 'db'>, def: SegmentDefinition, limit = 50, now = Date.now()): Promise<PersonSummary[]> {
  const list = await query<Record<string, unknown>>(
    ctx,
    sql`select u.* from analytics_users u where ${segmentPredicate('u', def, now)} order by u.last_seen desc, u.person_id limit ${Math.min(Math.max(limit, 1), 500)}`,
  );
  return list.map(personSummary);
}

export async function previewSegment(ctx: Pick<Ctx, 'db'>, raw: unknown, now = Date.now()) {
  const def = normalizeDefinition(raw);
  const [size, sample, total] = await Promise.all([
    segmentSize(ctx, def, now),
    segmentMembers(ctx, def, 10, now),
    query<{ n: unknown }>(ctx, sql`select count(*) as n from analytics_users`),
  ]);
  return { size, total: num(total[0]?.n), sample };
}

export async function listSegments(ctx: Pick<Ctx, 'db'>): Promise<AnalyticsSegment[]> {
  const list = await query<Record<string, unknown>>(ctx, sql`select * from analytics_segments order by name`);
  return list.map(segmentRow);
}

export async function getSegment(ctx: Pick<Ctx, 'db'>, id: string, now = Date.now()): Promise<SegmentDetail> {
  const [row] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_segments where id = ${id}`);
  if (!row) throw notFound('Segment');
  const seg = segmentRow(row);
  const history = await query<{ day: string; size: unknown }>(
    ctx,
    sql`select to_char(day, 'YYYY-MM-DD') as day, size from analytics_segment_sizes where segment_id = ${id} and day >= ${dayKey(now - 90 * DAY_MS)} order by day`,
  );
  return {
    ...seg,
    history: history.map((h) => ({ day: h.day, size: num(h.size) })),
    members: await segmentMembers(ctx, seg.definition, 50, now),
  };
}

export interface SegmentInput {
  name: string;
  description?: string;
  definition: unknown;
}

async function recordSize(ctx: Pick<Ctx, 'db'>, id: string, size: number, now: number): Promise<void> {
  await ctx.db.execute(sql`update analytics_segments set size = ${size}, size_at = ${tsParam(now)} where id = ${id}`);
  await ctx.db.execute(sql`
    insert into analytics_segment_sizes (segment_id, day, size) values (${id}, ${dayKey(now)}, ${size})
    on conflict (segment_id, day) do update set size = excluded.size`);
}

export async function createSegment(ctx: Pick<Ctx, 'db'>, input: SegmentInput, userId: string | null, now = Date.now()): Promise<AnalyticsSegment> {
  const def = normalizeDefinition(input.definition);
  const name = input.name.trim();
  if (!name) throw badRequest('Name the segment');
  const [row] = await query<{ id: string }>(
    ctx,
    sql`insert into analytics_segments (name, description, definition, created_by) values (${name.slice(0, 200)}, ${(input.description ?? '').slice(0, 2000)}, ${jsonParam(def)}, ${userId})
        returning id`,
  );
  await recordSize(ctx, row!.id, await segmentSize(ctx, def, now), now);
  return segmentRow((await query<Record<string, unknown>>(ctx, sql`select * from analytics_segments where id = ${row!.id}`))[0]!);
}

export async function updateSegment(ctx: Pick<Ctx, 'db'>, id: string, patch: Partial<SegmentInput>, now = Date.now()): Promise<AnalyticsSegment> {
  const [cur] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_segments where id = ${id}`);
  if (!cur) throw notFound('Segment');
  const name = patch.name !== undefined ? patch.name.trim().slice(0, 200) : String(cur.name);
  if (!name) throw badRequest('Name the segment');
  const description = patch.description !== undefined ? patch.description.slice(0, 2000) : String(cur.description ?? '');
  const def = patch.definition !== undefined ? normalizeDefinition(patch.definition) : normalizeDefinitionSafe(cur.definition);
  await ctx.db.execute(sql`update analytics_segments set name = ${name}, description = ${description}, definition = ${jsonParam(def)}, updated_at = now() where id = ${id}`);
  if (patch.definition !== undefined) {
    // The old history described a different group of people.
    await ctx.db.execute(sql`delete from analytics_segment_sizes where segment_id = ${id}`);
    await recordSize(ctx, id, await segmentSize(ctx, def, now), now);
  }
  return segmentRow((await query<Record<string, unknown>>(ctx, sql`select * from analytics_segments where id = ${id}`))[0]!);
}

export async function deleteSegment(ctx: Pick<Ctx, 'db'>, id: string): Promise<void> {
  const res = await query<{ id: string }>(ctx, sql`delete from analytics_segments where id = ${id} returning id`);
  if (!res.length) throw notFound('Segment');
}

/**
 * Records today's size of every segment and backfills up to `backfillBudget` missing days of the
 * last 30. Returns the number of sizes computed.
 */
export async function snapshotSegments(ctx: Pick<Ctx, 'db'>, now = Date.now(), backfillBudget = 10): Promise<number> {
  const list = await query<Record<string, unknown>>(ctx, sql`select id, definition, created_at from analytics_segments order by created_at`);
  let computed = 0;
  let budget = backfillBudget;
  for (const s of list) {
    const id = String(s.id);
    const def = normalizeDefinitionSafe(s.definition);
    await recordSize(ctx, id, await segmentSize(ctx, def, now), now);
    computed++;
    if (budget <= 0) continue;
    const have = new Set(
      (await query<{ day: string }>(ctx, sql`select to_char(day, 'YYYY-MM-DD') as day from analytics_segment_sizes where segment_id = ${id} and day >= ${dayKey(now - BACKFILL_DAYS * DAY_MS)}`)).map(
        (r) => r.day,
      ),
    );
    for (let i = BACKFILL_DAYS; i >= 1 && budget > 0; i--) {
      const day = dayKey(now - i * DAY_MS);
      if (have.has(day)) continue;
      const size = await segmentSize(ctx, def, endOfDay(day));
      await ctx.db.execute(sql`
        insert into analytics_segment_sizes (segment_id, day, size) values (${id}, ${day}, ${size})
        on conflict (segment_id, day) do nothing`);
      budget--;
      computed++;
    }
  }
  return computed;
}
