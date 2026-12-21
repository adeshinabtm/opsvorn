// Segments: reusable audiences (always-included keys, never-included keys and rules) that flag rules
// reference with "is in segment". Segments are shared by every environment, so a change moves every
// environment's revision.
import { asc, eq, isNull } from 'drizzle-orm';
import { auditLog, featureFlags, flagEnvConfigs, flagSegments } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, notFound } from '../lib/util';
import { SEGMENT_KEY_RE, validateSegment, type FlagCondition, type FlagEnvConfig, type FlagSegment, type SegmentRule } from '../shared/flags';
import { segmentsChanged, type FlagActor } from './changes';
import type { SegmentRow } from './store';

export interface SegmentInput {
  key: string;
  name: string;
  description: string;
  included: string[];
  excluded: string[];
  rules: SegmentRule[];
  tags: string[];
}

export type SegmentPatch = Partial<Omit<SegmentInput, 'key'>> & { baseVersion?: number };

const segmentRefs = (conds: FlagCondition[] | undefined): string[] => (conds ?? []).filter((c) => c.op === 'in_segment').flatMap((c) => c.values ?? []);

/** Flag keys (of flags that are not archived) whose rules use each segment, in any environment. */
export async function segmentUsage(ctx: Ctx): Promise<Map<string, string[]>> {
  const list = await ctx.db
    .select({ key: featureFlags.key, cfg: flagEnvConfigs.config })
    .from(flagEnvConfigs)
    .innerJoin(featureFlags, eq(featureFlags.id, flagEnvConfigs.flagId))
    .where(isNull(featureFlags.archivedAt));
  const out = new Map<string, Set<string>>();
  for (const { key, cfg } of list) {
    const rules = (cfg as Partial<FlagEnvConfig> | null)?.rules;
    if (!Array.isArray(rules)) continue;
    for (const r of rules) {
      for (const s of segmentRefs(r.conditions)) {
        let set = out.get(s);
        if (!set) out.set(s, (set = new Set()));
        set.add(key);
      }
    }
  }
  return new Map([...out].map(([k, v]) => [k, [...v].sort()]));
}

export function toSegment(r: SegmentRow, usedBy: string[] = []): FlagSegment {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    included: r.included,
    excluded: r.excluded,
    rules: r.rules,
    tags: r.tags,
    version: r.version,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    usedBy,
  };
}

export async function listSegments(ctx: Ctx): Promise<FlagSegment[]> {
  const [list, usage] = await Promise.all([ctx.db.select().from(flagSegments).orderBy(asc(flagSegments.key)), segmentUsage(ctx)]);
  return list.map((s) => toSegment(s, usage.get(s.key) ?? []));
}

export async function segmentRow(ctx: Ctx, key: string): Promise<SegmentRow> {
  const [row] = await ctx.db.select().from(flagSegments).where(eq(flagSegments.key, key));
  if (!row) throw notFound('Segment');
  return row;
}

export async function getSegment(ctx: Ctx, key: string): Promise<FlagSegment> {
  const row = await segmentRow(ctx, key);
  return toSegment(row, (await segmentUsage(ctx)).get(row.key) ?? []);
}

const clean = (list: string[]) => [...new Set(list.map((v) => v.trim()).filter(Boolean))];

/** Validates a segment against the others: references must exist and must not loop back. */
async function check(ctx: Ctx, key: string, seg: Pick<SegmentInput, 'included' | 'excluded' | 'rules'>): Promise<void> {
  const others = await ctx.db.select({ key: flagSegments.key, rules: flagSegments.rules }).from(flagSegments);
  const keys = new Set([...others.map((s) => s.key), key]);
  const err = validateSegment(seg, keys);
  if (err) throw badRequest(err);
  const graph = new Map(others.map((s) => [s.key, s.rules.flatMap((r) => segmentRefs(r.conditions))]));
  graph.set(key, seg.rules.flatMap((r) => segmentRefs(r.conditions)));
  const seen = new Set<string>();
  const stack = [...(graph.get(key) ?? [])];
  while (stack.length) {
    const k = stack.pop()!;
    if (k === key) throw badRequest('A segment cannot contain itself, directly or through other segments');
    if (seen.has(k)) continue;
    seen.add(k);
    stack.push(...(graph.get(k) ?? []));
  }
}

async function auditSegment(ctx: Ctx, actor: FlagActor, action: string, row: Pick<SegmentRow, 'id' | 'key'>, meta: Record<string, unknown> = {}): Promise<void> {
  await ctx.db.insert(auditLog).values({ userId: actor.userId, action, entityType: 'flag_segment', entityId: row.id, meta: { key: row.key, ...meta } });
}

export async function createSegment(ctx: Ctx, input: SegmentInput, actor: FlagActor): Promise<FlagSegment> {
  if (!SEGMENT_KEY_RE.test(input.key)) throw badRequest('Segment keys start with a letter or digit and use letters, digits, ".", "_" and "-" (at most 100)');
  const seg = { included: clean(input.included), excluded: clean(input.excluded), rules: input.rules };
  await check(ctx, input.key, seg);
  const [exists] = await ctx.db.select({ id: flagSegments.id }).from(flagSegments).where(eq(flagSegments.key, input.key));
  if (exists) throw conflict(`A segment with the key "${input.key}" already exists`);
  const [row] = await ctx.db
    .insert(flagSegments)
    .values({ key: input.key, name: input.name.trim() || input.key, description: input.description, tags: clean(input.tags), ...seg })
    .returning();
  await segmentsChanged(ctx);
  await auditSegment(ctx, actor, 'flag_segment.create', row!);
  return toSegment(row!);
}

export async function updateSegment(ctx: Ctx, key: string, patch: SegmentPatch, actor: FlagActor): Promise<FlagSegment> {
  return ctx.mutex.run(`flags:segment:${key}`, async () => {
    const row = await segmentRow(ctx, key);
    if (patch.baseVersion !== undefined && patch.baseVersion !== row.version) {
      throw conflict('Someone else changed this segment meanwhile; reload it and apply your edits again');
    }
    const seg = {
      included: patch.included ? clean(patch.included) : row.included,
      excluded: patch.excluded ? clean(patch.excluded) : row.excluded,
      rules: patch.rules ?? row.rules,
    };
    await check(ctx, key, seg);
    const [next] = await ctx.db
      .update(flagSegments)
      .set({
        ...seg,
        ...(patch.name !== undefined ? { name: patch.name.trim() || key } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.tags !== undefined ? { tags: clean(patch.tags) } : {}),
        version: row.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(flagSegments.id, row.id))
      .returning();
    await segmentsChanged(ctx);
    await auditSegment(ctx, actor, 'flag_segment.update', row, { version: next!.version, fields: Object.keys(patch).filter((k) => k !== 'baseVersion') });
    return toSegment(next!, (await segmentUsage(ctx)).get(key) ?? []);
  });
}

export async function deleteSegment(ctx: Ctx, key: string, actor: FlagActor): Promise<void> {
  const row = await segmentRow(ctx, key);
  const usedBy = (await segmentUsage(ctx)).get(key) ?? [];
  if (usedBy.length) throw conflict(`Flag${usedBy.length === 1 ? '' : 's'} ${usedBy.slice(0, 5).join(', ')}${usedBy.length > 5 ? '…' : ''} use${usedBy.length === 1 ? 's' : ''} this segment; remove those conditions first`);
  const others = await ctx.db.select({ key: flagSegments.key, rules: flagSegments.rules }).from(flagSegments);
  const parent = others.find((s) => s.key !== key && s.rules.some((r) => segmentRefs(r.conditions).includes(key)));
  if (parent) throw conflict(`Segment ${parent.key} contains this segment; remove that condition first`);
  await ctx.db.delete(flagSegments).where(eq(flagSegments.id, row.id));
  await segmentsChanged(ctx);
  await auditSegment(ctx, actor, 'flag_segment.delete', row);
}
