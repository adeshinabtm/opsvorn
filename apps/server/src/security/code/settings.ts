// Code security settings (gate policy, SLAs, alerting, secrets allowlist, excludes), per-rule
// configuration and custom YAML rules (stored one rule per row).
import { and, eq, inArray, sql } from 'drizzle-orm';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { parse, zId } from '../../api/helpers';
import { channels, codesecCustomRules, codesecFindings, codesecRepos, codesecRuleSettings, services } from '../../db/schema';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { badRequest, conflict, notFound } from '../../lib/util';
import { ACTIVE_STATES, CODE_SEVERITIES, DEFAULT_SETTINGS, type CodeRuleInfo, type CodeSecSettings, type CodeSeverity } from '../../shared/codesec';
import type { AnalyzeOptions } from './analyze';
import './packs';
import { builtinRule, builtinRules, customRuleId, parseCustomRules, ruleInfo, unsafeRegex, type RuleDef } from './rules';
import { priorityOf, slaDue } from './scoring';

const KEY = 'codesec';
const MAX_RULE_SOURCE = 64_000;

function merged(s: Partial<CodeSecSettings>): CodeSecSettings {
  const d = structuredClone(DEFAULT_SETTINGS);
  return {
    gate: { ...d.gate, ...(s.gate ?? {}) },
    sla: { ...d.sla, ...(s.sla ?? {}) },
    alert: { ...d.alert, ...(s.alert ?? {}) },
    allowlist: { ...d.allowlist, ...(s.allowlist ?? {}) },
    excludes: s.excludes ?? d.excludes,
    productionEnvs: s.productionEnvs ?? d.productionEnvs,
  };
}

export async function getCodeSecSettings(ctx: Ctx): Promise<CodeSecSettings> {
  return merged(await getSetting<Partial<CodeSecSettings>>(ctx.db, KEY, {}));
}

const zSev = z.enum(CODE_SEVERITIES);
const zDays = z.number().int().min(0).max(3650);
const zGlob = z.string().trim().min(1).max(300);

const zSettingsPatch = z
  .object({
    gate: z.object({ failOn: z.array(zSev).max(5), failOnSecrets: z.boolean(), onlyNew: z.boolean(), productionOnly: z.boolean() }).partial().optional(),
    sla: z.object({ critical: zDays, high: zDays, medium: zDays, low: zDays, info: zDays }).partial().optional(),
    alert: z
      .object({
        enabled: z.boolean(),
        mode: z.enum(['page', 'notify']),
        minSeverity: zSev,
        productionOnly: z.boolean(),
        serviceId: zId.nullable(),
        channelIds: z.array(zId).max(20),
      })
      .partial()
      .optional(),
    allowlist: z
      .object({
        paths: z.array(zGlob).max(200),
        patterns: z.array(z.string().min(1).max(300)).max(100),
        hashes: z.array(z.string().regex(/^[0-9a-f]{16,64}$/i, 'hashes are the hex keyed hashes Opsvorn shows for a secret')).max(2000),
      })
      .partial()
      .optional(),
    excludes: z.array(zGlob).max(200).optional(),
    productionEnvs: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  })
  .strict();

export async function saveCodeSecSettings(ctx: Ctx, data: unknown): Promise<CodeSecSettings> {
  const patch = parse(zSettingsPatch, data);
  for (const p of patch.allowlist?.patterns ?? []) {
    if (unsafeRegex(p)) throw badRequest(`Allowlist pattern ${JSON.stringify(p.slice(0, 40))} has nested quantifiers (possible ReDoS)`);
    try {
      new RegExp(p);
    } catch {
      throw badRequest(`Allowlist pattern ${JSON.stringify(p.slice(0, 40))} is not a valid regular expression`);
    }
  }
  if (patch.alert?.serviceId) {
    const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, patch.alert.serviceId));
    if (!svc) throw badRequest('On-call service not found');
  }
  if (patch.alert?.channelIds?.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, patch.alert.channelIds));
    if (found.length !== new Set(patch.alert.channelIds).size) throw badRequest('Notification channel not found');
  }
  const cur = await getCodeSecSettings(ctx);
  const next = merged({
    gate: { ...cur.gate, ...patch.gate },
    sla: { ...cur.sla, ...patch.sla },
    alert: { ...cur.alert, ...patch.alert },
    allowlist: {
      paths: patch.allowlist?.paths ?? cur.allowlist.paths,
      patterns: patch.allowlist?.patterns ?? cur.allowlist.patterns,
      hashes: (patch.allowlist?.hashes ?? cur.allowlist.hashes).map((h) => h.toLowerCase()),
    },
    excludes: patch.excludes ?? cur.excludes,
    productionEnvs: patch.productionEnvs ?? cur.productionEnvs,
  });
  if (next.alert.enabled && next.alert.mode === 'notify' && !next.alert.channelIds.length) throw badRequest('Notify mode needs at least one notification channel');
  await setSetting(ctx.db, KEY, next);
  if (patch.sla) await recomputeSla(ctx, next.sla);
  return next;
}

/** Re-derives every SLA deadline after the SLA days change. */
async function recomputeSla(ctx: Ctx, sla: Record<CodeSeverity, number>): Promise<void> {
  const f = codesecFindings;
  for (const sev of CODE_SEVERITIES) {
    const days = sla[sev] ?? 0;
    await ctx.db
      .update(f)
      .set({ slaDueAt: days > 0 ? sql`${f.firstSeenAt} + make_interval(days => ${days}::int)` : null })
      .where(eq(f.severity, sev));
  }
}

// ---------------------------------------------------------------- rule settings

export interface RuleState {
  enabled: boolean;
  severityOverride: CodeSeverity | null;
}

export async function ruleStates(ctx: Ctx): Promise<Map<string, RuleState>> {
  const list = await ctx.db.select().from(codesecRuleSettings);
  return new Map(list.map((r) => [r.ruleId, { enabled: r.enabled, severityOverride: (r.severityOverride as CodeSeverity | null) ?? null }]));
}

/** Built-in or custom rule definition by id. */
export async function findRule(ctx: Ctx, id: string): Promise<RuleDef | null> {
  const def = builtinRule(id);
  if (def) return def;
  if (!id.startsWith('custom.')) return null;
  const [row] = await ctx.db.select().from(codesecCustomRules).where(eq(codesecCustomRules.id, id));
  return row ? (parseStored(ctx, row)[0] ?? null) : null;
}

async function openCountsByRule(ctx: Ctx, ids?: string[]): Promise<Map<string, number>> {
  const f = codesecFindings;
  const list = await ctx.db
    .select({ ruleId: f.ruleId, n: sql<number>`count(*)::int` })
    .from(f)
    .innerJoin(codesecRepos, and(eq(codesecRepos.id, f.repoId), eq(f.branch, codesecRepos.defaultBranch)))
    .where(and(inArray(f.state, [...ACTIVE_STATES]), ids ? inArray(f.ruleId, ids) : undefined))
    .groupBy(f.ruleId);
  return new Map(list.map((r) => [r.ruleId, Number(r.n)]));
}

export async function ruleInfoFor(ctx: Ctx, id: string): Promise<CodeRuleInfo | null> {
  const def = await findRule(ctx, id);
  if (!def) return null;
  const [states, counts] = await Promise.all([ruleStates(ctx), openCountsByRule(ctx, [id])]);
  const st = states.get(id);
  return ruleInfo(def, { enabled: st?.enabled ?? true, severityOverride: st?.severityOverride ?? null, openFindings: counts.get(id) ?? 0 });
}

export async function listRules(ctx: Ctx): Promise<CodeRuleInfo[]> {
  const [states, custom, counts] = await Promise.all([ruleStates(ctx), loadCustomRules(ctx), openCountsByRule(ctx)]);
  return [...builtinRules(), ...custom].map((def) => {
    const st = states.get(def.id);
    return ruleInfo(def, { enabled: st?.enabled ?? true, severityOverride: st?.severityOverride ?? null, openFindings: counts.get(def.id) ?? 0 });
  });
}

const zRulePatch = z.object({ enabled: z.boolean().optional(), severityOverride: zSev.nullable().optional() }).strict();

/** Enables/disables a rule or overrides its severity; open findings of the rule take the new severity. */
export async function updateRuleState(ctx: Ctx, id: string, data: unknown, userId: string | null): Promise<CodeRuleInfo> {
  const patch = parse(zRulePatch, data);
  const def = await findRule(ctx, id);
  if (!def) throw notFound('Rule');
  const cur = (await ruleStates(ctx)).get(id) ?? { enabled: true, severityOverride: null };
  const next: RuleState = {
    enabled: patch.enabled ?? cur.enabled,
    severityOverride: patch.severityOverride === undefined ? cur.severityOverride : patch.severityOverride,
  };
  await ctx.db
    .insert(codesecRuleSettings)
    .values({ ruleId: id, enabled: next.enabled, severityOverride: next.severityOverride, updatedBy: userId, updatedAt: new Date() })
    .onConflictDoUpdate({ target: codesecRuleSettings.ruleId, set: { enabled: next.enabled, severityOverride: next.severityOverride, updatedBy: userId, updatedAt: new Date() } });
  if (patch.severityOverride !== undefined && patch.severityOverride !== cur.severityOverride) await applySeverityOverride(ctx, id, next.severityOverride);
  return (await ruleInfoFor(ctx, id))!;
}

async function applySeverityOverride(ctx: Ctx, ruleId: string, override: CodeSeverity | null): Promise<void> {
  const f = codesecFindings;
  const settings = await getCodeSecSettings(ctx);
  const list = await ctx.db
    .select({ id: f.id, base: f.baseSeverity, severity: f.severity, firstSeenAt: f.firstSeenAt, production: f.production, meta: f.meta })
    .from(f)
    .where(eq(f.ruleId, ruleId))
    .limit(20_000);
  for (const r of list) {
    if (typeof r.meta.manualSeverity === 'string') continue;
    const severity = override ?? (r.base as CodeSeverity);
    if (severity === r.severity) continue;
    await ctx.db
      .update(f)
      .set({
        severity,
        slaDueAt: slaDue(r.firstSeenAt, severity, settings.sla),
        priority: priorityOf(severity, r.production as never, { inTests: !!r.meta.inTests }),
        updatedAt: new Date(),
      })
      .where(eq(f.id, r.id));
  }
}

// ---------------------------------------------------------------- custom rules

type CustomRow = typeof codesecCustomRules.$inferSelect;

function parseStored(ctx: Ctx, row: CustomRow): RuleDef[] {
  try {
    return parseCustomRules(row.source).filter((d) => d.id === row.id);
  } catch (err) {
    ctx.log.warn(`codesec: custom rule ${row.id} no longer parses: ${(err as Error).message}`);
    return [];
  }
}

export async function loadCustomRules(ctx: Ctx): Promise<RuleDef[]> {
  const list = await ctx.db.select().from(codesecCustomRules).orderBy(codesecCustomRules.id);
  return list.flatMap((row) => parseStored(ctx, row));
}

/** Splits a document into one YAML source per rule (a `rules:` list becomes several documents). */
function splitRules(source: string): Array<{ source: string; def: RuleDef }> {
  if (source.length > MAX_RULE_SOURCE) throw badRequest(`Rule source is larger than ${MAX_RULE_SOURCE / 1000} KB`);
  let doc: unknown;
  try {
    doc = parseYaml(source);
  } catch (err) {
    throw badRequest(`Invalid YAML: ${(err as Error).message}`);
  }
  const list = doc && typeof doc === 'object' && Array.isArray((doc as { rules?: unknown }).rules) ? (doc as { rules: unknown[] }).rules : null;
  const pieces = list && list.length > 1 ? list.map((r) => stringifyYaml(r)) : [source];
  const out: Array<{ source: string; def: RuleDef }> = [];
  for (const piece of pieces) {
    let defs: RuleDef[];
    try {
      defs = parseCustomRules(piece);
    } catch (err) {
      throw badRequest((err as Error).message);
    }
    for (const def of defs) out.push({ source: piece, def });
  }
  const ids = out.map((o) => o.def.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw badRequest(`Rule id ${dup} is used twice`);
  return out;
}

/** Validates without saving; returns the parsed rules or the first error. */
export function validateCustomRules(source: string): { valid: boolean; error: string | null; rules: CodeRuleInfo[]; defs: RuleDef[] } {
  try {
    const defs = splitRules(source).map((p) => p.def);
    return { valid: true, error: null, rules: defs.map((d) => ruleInfo(d)), defs };
  } catch (err) {
    return { valid: false, error: (err as Error).message, rules: [], defs: [] };
  }
}

export async function createCustomRules(ctx: Ctx, source: string, userId: string | null): Promise<CodeRuleInfo[]> {
  const pieces = splitRules(source);
  const ids = pieces.map((p) => p.def.id);
  const existing = await ctx.db.select({ id: codesecCustomRules.id }).from(codesecCustomRules).where(inArray(codesecCustomRules.id, ids));
  if (existing.length) throw conflict(`Custom rule ${existing[0]!.id} already exists`);
  const count = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(codesecCustomRules);
  if (Number(count[0]?.n ?? 0) + pieces.length > 500) throw badRequest('At most 500 custom rules');
  await ctx.db.insert(codesecCustomRules).values(pieces.map((p) => ({ id: p.def.id, name: p.def.name, source: p.source, createdBy: userId })));
  return Promise.all(ids.map(async (id) => (await ruleInfoFor(ctx, id))!));
}

export async function updateCustomRule(ctx: Ctx, id: string, source: string): Promise<CodeRuleInfo> {
  const ruleId = customRuleId(id);
  const [row] = await ctx.db.select({ id: codesecCustomRules.id }).from(codesecCustomRules).where(eq(codesecCustomRules.id, ruleId));
  if (!row) throw notFound('Custom rule');
  const pieces = splitRules(source);
  if (pieces.length !== 1 || pieces[0]!.def.id !== ruleId) throw badRequest(`The source must define exactly one rule with id ${ruleId.replace(/^custom\./, '')}`);
  await ctx.db.update(codesecCustomRules).set({ name: pieces[0]!.def.name, source: pieces[0]!.source, updatedAt: new Date() }).where(eq(codesecCustomRules.id, ruleId));
  return (await ruleInfoFor(ctx, ruleId))!;
}

export async function deleteCustomRule(ctx: Ctx, id: string): Promise<void> {
  const ruleId = customRuleId(id);
  const res = await ctx.db.delete(codesecCustomRules).where(eq(codesecCustomRules.id, ruleId)).returning({ id: codesecCustomRules.id });
  if (!res.length) throw notFound('Custom rule');
  await ctx.db.delete(codesecRuleSettings).where(eq(codesecRuleSettings.ruleId, ruleId));
}

// ---------------------------------------------------------------- analysis options

export interface ScanConfig {
  options: AnalyzeOptions;
  disabled: Set<string>;
  overrides: Map<string, CodeSeverity>;
}

/** Rules, toggles and the secrets allowlist for a scan. Severity overrides are applied by the lifecycle. */
export async function scanConfig(ctx: Ctx, settings: CodeSecSettings): Promise<ScanConfig> {
  const [states, custom] = await Promise.all([ruleStates(ctx), loadCustomRules(ctx)]);
  const disabled = new Set<string>();
  const overrides = new Map<string, CodeSeverity>();
  for (const [id, s] of states) {
    if (!s.enabled) disabled.add(id);
    if (s.severityOverride) overrides.set(id, s.severityOverride);
  }
  return {
    options: { hashKey: ctx.secret, rules: [...builtinRules(), ...custom], disabled, allowlist: settings.allowlist },
    disabled,
    overrides,
  };
}
