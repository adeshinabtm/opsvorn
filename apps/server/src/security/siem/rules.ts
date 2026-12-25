// Detection rules: validation, CRUD, versions, import/export and the out-of-the-box catalog.
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { parse, rows, zId } from '../../api/helpers';
import { siemRules, siemRuleVersions, siemSignals, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, conflict, notFound } from '../../lib/util';
import { MAX_SEARCH_LENGTH, tryParseSearch } from '../../shared/search';
import {
  MITRE_TACTIC_NAMES,
  MITRE_TECHNIQUES,
  SIEM_NOTIFY_MODES,
  SIEM_SEVERITIES,
  type SiemRule,
  type SiemRuleDefinition,
  type SiemRuleInput,
  type SiemRuleStats,
  type SiemRuleType,
  type SiemRuleVersion,
  type SiemSeverity,
  type SiemSuppression,
} from '../../shared/siem';
import { checkFieldName } from '../../telemetry/logs/fields';
import { CATALOG_BY_KEY, SIEM_CATALOG, type CatalogRule } from './catalog';
import { clearRuleState } from './state';

// ------------------------------------------------------------------------------------- validation

const zSiemSeverity = z.enum(SIEM_SEVERITIES);

const zQuery = z
  .string()
  .max(MAX_SEARCH_LENGTH)
  .superRefine((q, c) => {
    const res = tryParseSearch(q.trim());
    if (res.error) c.addIssue({ code: 'custom', message: `Invalid query: ${res.error.message}` });
  });

const zField = z
  .string()
  .trim()
  .superRefine((f, c) => {
    const err = checkFieldName(f);
    if (err) c.addIssue({ code: 'custom', message: err });
  });

const zGroupBy = z.array(zField).max(3, 'Group by at most 3 fields').default([]);

const zThreshold = z.object({
  type: z.literal('threshold'),
  query: zQuery,
  groupBy: zGroupBy,
  measure: z.enum(['count', 'cardinality']).default('count'),
  field: zField.optional(),
  operator: z.enum(['>', '>=']).default('>='),
  threshold: z.number().min(0).max(1e9),
  windowMinutes: z.number().int().min(1).max(1440),
  cases: z
    .array(z.object({ threshold: z.number().min(0).max(1e9), severity: zSiemSeverity }))
    .max(4)
    .optional(),
});

const zNewValue = z.object({
  type: z.literal('new_value'),
  query: zQuery,
  field: zField,
  groupBy: zGroupBy,
  learningDays: z.number().int().min(0).max(30).default(1),
  forgetDays: z.number().int().min(1).max(90).default(30),
});

const zAnomaly = z.object({
  type: z.literal('anomaly'),
  query: zQuery,
  groupBy: zGroupBy,
  measure: z.enum(['count', 'sum']).default('count'),
  field: zField.optional(),
  bucketMinutes: z.number().int().min(1).max(1440),
  baselineHours: z.number().int().min(1).max(336),
  sensitivity: z.number().min(0.5).max(20).default(3),
  minValue: z.number().min(0).default(1),
});

const zTravel = z.object({
  type: z.literal('impossible_travel'),
  query: zQuery,
  userField: zField,
  ipField: zField,
  countryField: zField.optional(),
  latitudeField: zField.optional(),
  longitudeField: zField.optional(),
  maxSpeedKmh: z.number().min(10).max(100_000).default(900),
  minDistanceKm: z.number().min(0).max(20_000).default(500),
  baselineLocations: z.boolean().default(true),
});

const zSequence = z.object({
  type: z.literal('sequence'),
  steps: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        query: zQuery,
        entityField: zField,
        minCount: z.number().int().min(1).max(1000).default(1),
      }),
    )
    .min(2, 'A sequence needs at least 2 steps')
    .max(5),
  withinMinutes: z.number().int().min(1).max(1440),
});

const zIntel = z.object({
  type: z.literal('threat_intel'),
  query: zQuery,
  fields: z.array(zField).min(1).max(10),
  listIds: z.array(zId).max(50).default([]),
});

export const zDefinition = z.discriminatedUnion('type', [zThreshold, zNewValue, zAnomaly, zTravel, zSequence, zIntel]);

const TECHNIQUE_IDS = new Set(MITRE_TECHNIQUES.map((t) => t.id));

export const zRuleInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    enabled: z.boolean().optional(),
    severity: zSiemSeverity,
    definition: zDefinition,
    suppression: z
      .object({
        query: z.union([zQuery, z.literal('')]).optional(),
        fields: z.array(zField).max(3).optional(),
        windowMinutes: z.number().int().min(1).max(43_200).optional(),
      })
      .optional(),
    keepAliveMinutes: z.number().int().min(1).max(10_080).optional(),
    maxDurationMinutes: z.number().int().min(5).max(43_200).optional(),
    tactic: z.string().nullable().optional(),
    technique: z.string().nullable().optional(),
    description: z.string().max(5000).optional(),
    triage: z.string().max(20_000).optional(),
    tags: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    pack: z.string().max(100).nullable().optional(),
    notify: z.enum(SIEM_NOTIFY_MODES).optional(),
  })
  .superRefine((r, c) => {
    const d = r.definition;
    if ((d.type === 'threshold' && d.measure === 'cardinality') || (d.type === 'anomaly' && d.measure === 'sum')) {
      if (!d.field) c.addIssue({ code: 'custom', path: ['definition', 'field'], message: `The ${d.measure} measure needs a field` });
    }
    if (r.tactic && !MITRE_TACTIC_NAMES[r.tactic]) c.addIssue({ code: 'custom', path: ['tactic'], message: `Unknown MITRE ATT&CK tactic ${r.tactic}` });
    if (r.technique && !TECHNIQUE_IDS.has(r.technique)) c.addIssue({ code: 'custom', path: ['technique'], message: `Unknown MITRE ATT&CK technique ${r.technique}` });
    if (r.keepAliveMinutes && r.maxDurationMinutes && r.maxDurationMinutes < r.keepAliveMinutes) {
      c.addIssue({ code: 'custom', path: ['maxDurationMinutes'], message: 'The maximum signal duration must be at least the keep-alive period' });
    }
  });

export function parseRuleInput(data: unknown): SiemRuleInput {
  return parse(zRuleInput, data) as SiemRuleInput;
}

export function parseDefinition(data: unknown): SiemRuleDefinition {
  return parse(zDefinition, data) as SiemRuleDefinition;
}

// ------------------------------------------------------------------------------------- mapping

type RuleRow = typeof siemRules.$inferSelect;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toRule(r: RuleRow, stats?: SiemRuleStats): SiemRule {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    type: r.type as SiemRuleType,
    enabled: r.enabled,
    severity: r.severity as SiemSeverity,
    definition: r.definition as unknown as SiemRuleDefinition,
    suppression: (r.suppression ?? {}) as SiemSuppression,
    keepAliveMinutes: r.keepAliveMinutes,
    maxDurationMinutes: r.maxDurationMinutes,
    tactic: r.tactic,
    technique: r.technique,
    description: r.description,
    triage: r.triage,
    tags: r.tags ?? [],
    pack: r.pack,
    notify: r.notify as SiemRule['notify'],
    builtin: r.builtin,
    modified: r.modified,
    version: r.version,
    lastRunAt: iso(r.lastRunAt),
    lastError: r.lastError,
    lastDurationMs: r.lastDurationMs,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    ...(stats ? { stats } : {}),
  };
}

export function inputOf(r: SiemRule | CatalogRule): SiemRuleInput {
  return {
    name: r.name,
    enabled: r.enabled ?? true,
    severity: r.severity,
    definition: r.definition,
    suppression: r.suppression ?? {},
    keepAliveMinutes: r.keepAliveMinutes ?? 60,
    maxDurationMinutes: r.maxDurationMinutes ?? 1440,
    tactic: r.tactic ?? null,
    technique: r.technique ?? null,
    description: r.description ?? '',
    triage: r.triage ?? '',
    tags: r.tags ?? [],
    pack: r.pack ?? null,
    notify: r.notify ?? 'auto',
  };
}

function columnsOf(input: SiemRuleInput) {
  return {
    name: input.name.trim(),
    type: input.definition.type,
    severity: input.severity,
    definition: input.definition as unknown as Record<string, unknown>,
    suppression: cleanSuppression(input.suppression) as Record<string, unknown>,
    keepAliveMinutes: input.keepAliveMinutes ?? 60,
    maxDurationMinutes: input.maxDurationMinutes ?? 1440,
    tactic: input.tactic ?? null,
    technique: input.technique ?? null,
    description: input.description ?? '',
    triage: input.triage ?? '',
    tags: input.tags ?? [],
    pack: input.pack ?? null,
    notify: input.notify ?? 'auto',
  };
}

function cleanSuppression(s: SiemSuppression | undefined): SiemSuppression {
  const out: SiemSuppression = {};
  if (s?.query?.trim()) out.query = s.query.trim();
  if (s?.fields?.length) out.fields = s.fields;
  if (s?.windowMinutes) out.windowMinutes = s.windowMinutes;
  return out;
}

/** The parts of a rule that change what it detects (a change resets learned state). */
const detectionOf = (input: SiemRuleInput) => JSON.stringify(input.definition);

// ------------------------------------------------------------------------------------- catalog

const builtinsReady = new WeakMap<Ctx, Promise<void>>();

/** Installs out-of-the-box rules and refreshes unmodified copies when the catalog changes. */
export function ensureBuiltinRules(ctx: Ctx): Promise<void> {
  let p = builtinsReady.get(ctx);
  if (!p) {
    p = syncCatalog(ctx).catch((err) => {
      builtinsReady.delete(ctx);
      throw err;
    });
    builtinsReady.set(ctx, p);
  }
  return p;
}

async function syncCatalog(ctx: Ctx): Promise<void> {
  const existing = await ctx.db.select().from(siemRules).where(isNotNull(siemRules.key));
  const byKey = new Map(existing.map((r) => [r.key!, r]));
  const missing = SIEM_CATALOG.filter((c) => !byKey.has(c.key));
  for (let i = 0; i < missing.length; i += 100) {
    await ctx.db
      .insert(siemRules)
      .values(missing.slice(i, i + 100).map((c) => ({ ...columnsOf(inputOf(c)), key: c.key, builtin: true, enabled: c.enabled ?? true })))
      .onConflictDoNothing();
  }
  for (const row of existing) {
    const c = CATALOG_BY_KEY.get(row.key!);
    if (!c || row.modified) continue;
    const want = columnsOf(inputOf(c));
    const have = columnsOf(inputOf(toRule(row)));
    if (JSON.stringify(want) === JSON.stringify(have)) continue;
    await ctx.db
      .update(siemRules)
      .set({ ...want, updatedAt: new Date() })
      .where(eq(siemRules.id, row.id));
    if (JSON.stringify(want.definition) !== JSON.stringify(have.definition)) await clearRuleState(ctx, row.id);
  }
}

// ------------------------------------------------------------------------------------- CRUD

const DAY = 86_400_000;

export async function ruleStats(ctx: Ctx, ruleIds?: string[]): Promise<Map<string, SiemRuleStats>> {
  const now = Date.now();
  const res = await ctx.db.execute(sql`
    select ${siemSignals.ruleId} as rule_id,
      (count(*) filter (where ${siemSignals.createdAt} >= ${new Date(now - DAY)}))::int as d1,
      (count(*) filter (where ${siemSignals.createdAt} >= ${new Date(now - 7 * DAY)}))::int as d7,
      (count(*) filter (where ${siemSignals.status} <> 'archived'))::int as open
    from ${siemSignals}
    where ${and(isNotNull(siemSignals.ruleId), ruleIds?.length ? inArray(siemSignals.ruleId, ruleIds) : undefined)}
    group by 1`);
  const out = new Map<string, SiemRuleStats>();
  for (const r of rows<{ rule_id: string; d1: number; d7: number; open: number }>(res)) {
    out.set(r.rule_id, { signals24h: Number(r.d1), signals7d: Number(r.d7), open: Number(r.open) });
  }
  return out;
}

const EMPTY_STATS: SiemRuleStats = { signals24h: 0, signals7d: 0, open: 0 };

export async function listRules(ctx: Ctx): Promise<SiemRule[]> {
  await ensureBuiltinRules(ctx);
  const [list, stats] = await Promise.all([ctx.db.select().from(siemRules).orderBy(siemRules.name), ruleStats(ctx)]);
  return list.map((r) => toRule(r, stats.get(r.id) ?? EMPTY_STATS));
}

export async function getRuleRow(ctx: Ctx, id: string): Promise<RuleRow> {
  const [row] = await ctx.db.select().from(siemRules).where(eq(siemRules.id, id));
  if (!row) throw notFound('Rule');
  return row;
}

export async function getRule(ctx: Ctx, id: string): Promise<SiemRule> {
  const row = await getRuleRow(ctx, id);
  const stats = await ruleStats(ctx, [id]);
  return toRule(row, stats.get(id) ?? EMPTY_STATS);
}

export async function createRule(ctx: Ctx, input: SiemRuleInput, userId: string | null): Promise<SiemRule> {
  const [row] = await ctx.db
    .insert(siemRules)
    .values({ ...columnsOf(input), enabled: input.enabled ?? true, createdBy: userId })
    .returning();
  return toRule(row!, EMPTY_STATS);
}

/** Replaces a rule, keeping the previous version. Builtin rules become "modified". */
export async function updateRule(ctx: Ctx, id: string, input: SiemRuleInput, userId: string | null): Promise<SiemRule> {
  const row = await getRuleRow(ctx, id);
  const before = inputOf(toRule(row));
  const after = { ...input, enabled: input.enabled ?? row.enabled };
  const cols = columnsOf(after);
  if (JSON.stringify(columnsOf(before)) === JSON.stringify(cols) && after.enabled === row.enabled) return getRule(ctx, id);
  await ctx.db.transaction(async (tx) => {
    await tx
      .insert(siemRuleVersions)
      .values({ ruleId: id, version: row.version, snapshot: before as unknown as Record<string, unknown>, userId })
      .onConflictDoNothing();
    await tx
      .update(siemRules)
      .set({
        ...cols,
        enabled: after.enabled,
        version: row.version + 1,
        modified: row.builtin ? true : row.modified,
        ...(after.enabled && !row.enabled ? { cursorAt: null, activeSince: new Date() } : {}),
        updatedAt: new Date(),
      })
      .where(eq(siemRules.id, id));
  });
  if (detectionOf(before) !== detectionOf(after)) await clearRuleState(ctx, id);
  return getRule(ctx, id);
}

export async function setRuleEnabled(ctx: Ctx, id: string, enabled: boolean): Promise<SiemRule> {
  const row = await getRuleRow(ctx, id);
  if (row.enabled !== enabled) {
    await ctx.db
      .update(siemRules)
      .set({ enabled, updatedAt: new Date(), ...(enabled ? { cursorAt: null, activeSince: new Date(), lastError: null } : {}) })
      .where(eq(siemRules.id, id));
  }
  return getRule(ctx, id);
}

export async function deleteRule(ctx: Ctx, id: string): Promise<void> {
  const row = await getRuleRow(ctx, id);
  if (row.builtin) throw conflict('Out-of-the-box rules cannot be deleted; disable the rule instead');
  await ctx.db.delete(siemRules).where(eq(siemRules.id, id));
}

export async function cloneRule(ctx: Ctx, id: string, userId: string | null): Promise<SiemRule> {
  const rule = toRule(await getRuleRow(ctx, id));
  return createRule(ctx, { ...inputOf(rule), name: await uniqueName(ctx, `${rule.name} (copy)`), enabled: false }, userId);
}

export async function restoreDefault(ctx: Ctx, id: string, userId: string | null): Promise<SiemRule> {
  const row = await getRuleRow(ctx, id);
  const c = row.key ? CATALOG_BY_KEY.get(row.key) : undefined;
  if (!row.builtin || !c) throw badRequest('Only out-of-the-box rules have a default to restore');
  await updateRule(ctx, id, { ...inputOf(c), enabled: row.enabled }, userId);
  await ctx.db.update(siemRules).set({ modified: false }).where(eq(siemRules.id, id));
  return getRule(ctx, id);
}

export async function listVersions(ctx: Ctx, id: string): Promise<SiemRuleVersion[]> {
  const row = await getRuleRow(ctx, id);
  const list = await ctx.db
    .select({ version: siemRuleVersions.version, snapshot: siemRuleVersions.snapshot, createdAt: siemRuleVersions.createdAt, userId: users.id, userName: users.name })
    .from(siemRuleVersions)
    .leftJoin(users, eq(users.id, siemRuleVersions.userId))
    .where(eq(siemRuleVersions.ruleId, id))
    .orderBy(desc(siemRuleVersions.version))
    .limit(100);
  const [creator] = row.createdBy
    ? await ctx.db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, row.createdBy))
    : [];
  // A stored row is the version that was replaced, stamped with who replaced it and when, so
  // version k was written by the stamp on row k - 1, and version 1 by the rule's creator.
  const stamps = new Map(
    list.map((v) => [v.version, { user: v.userId ? { id: v.userId, name: v.userName ?? '' } : null, createdAt: v.createdAt.toISOString() }]),
  );
  const written = (version: number, fallback: Date) =>
    version === 1
      ? { user: creator ?? null, createdAt: row.createdAt.toISOString() }
      : (stamps.get(version - 1) ?? { user: null, createdAt: fallback.toISOString() });
  return [
    { version: row.version, rule: inputOf(toRule(row)), ...written(row.version, row.updatedAt) },
    ...list.map((v) => ({ version: v.version, rule: v.snapshot as unknown as SiemRuleInput, ...written(v.version, v.createdAt) })),
  ];
}

export async function restoreVersion(ctx: Ctx, id: string, version: number, userId: string | null): Promise<SiemRule> {
  const [v] = await ctx.db
    .select()
    .from(siemRuleVersions)
    .where(and(eq(siemRuleVersions.ruleId, id), eq(siemRuleVersions.version, version)));
  if (!v) throw notFound('Rule version');
  const row = await getRuleRow(ctx, id);
  const input = parseRuleInput({ ...(v.snapshot as object), enabled: row.enabled });
  return updateRule(ctx, id, input, userId);
}

async function uniqueName(ctx: Ctx, name: string): Promise<string> {
  const taken = new Set((await ctx.db.select({ name: siemRules.name }).from(siemRules)).map((r) => r.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${name} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${name} ${Date.now()}`;
}

// ------------------------------------------------------------------------------------- import / export

export interface RuleExport {
  format: 'opsvorn.siem.rules';
  version: 1;
  exportedAt: string;
  rules: (SiemRuleInput & { key?: string | null })[];
}

export async function exportRules(ctx: Ctx, ids?: string[]): Promise<RuleExport> {
  const list = await ctx.db
    .select()
    .from(siemRules)
    .where(ids?.length ? inArray(siemRules.id, ids) : undefined)
    .orderBy(siemRules.name);
  return { format: 'opsvorn.siem.rules', version: 1, exportedAt: new Date().toISOString(), rules: list.map((r) => ({ ...inputOf(toRule(r)), key: r.key })) };
}

const zImport = z.object({ rules: z.array(z.unknown()).min(1).max(500) });

/** Imports rules as new custom rules (disabled unless the file says otherwise). */
export async function importRules(ctx: Ctx, data: unknown, userId: string | null): Promise<{ created: SiemRule[]; errors: { index: number; name: string; message: string }[] }> {
  const { rules: items } = parse(zImport, data);
  const created: SiemRule[] = [];
  const errors: { index: number; name: string; message: string }[] = [];
  for (const [index, item] of items.entries()) {
    const name = typeof (item as { name?: unknown })?.name === 'string' ? String((item as { name: string }).name) : `#${index + 1}`;
    try {
      const input = parseRuleInput(item);
      created.push(await createRule(ctx, { ...input, enabled: input.enabled ?? false, name: await uniqueName(ctx, input.name), pack: input.pack ?? null }, userId));
    } catch (err) {
      errors.push({ index, name, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { created, errors };
}
