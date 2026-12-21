// Custom rules (JSON conditions over the normalized resource configuration), their preview against
// the stored inventory, and per-rule overrides (enable, disable, severity) for every rule.
//
// Saving a rule re-evaluates the catalog against the stored inventory (no cloud calls). Requests wait
// a few seconds for that; on large inventories it finishes in the background.
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { postureAccounts, postureCustomRules, postureResources, postureRuleSettings } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage, notFound } from '../../lib/util';
import {
  FRAMEWORK_IDS,
  POSTURE_PROVIDERS,
  POSTURE_SEVERITIES,
  RESOURCE_TYPES,
  type CustomRuleInput,
  type PostureRuleDetail,
  type PostureSeverity,
  type RulePreviewResponse,
  type RulePreviewResult,
} from '../../shared/posture';
import { conditionProblem, conditionSchema } from './conditions';
import { deleteRuleFindings, resolveRuleFindings, ruleCounts } from './findings';
import { BUILTIN_BY_ID, customRuleDef, evaluateRule, loadCatalog, ruleDetail, type CustomRuleRow } from './rules';
import { reevaluateAll, refreshScores } from './scan';

// ------------------------------------------------------------------------------------ validation

const remediationSchema = z
  .object({
    console: z.string().max(4000).optional(),
    cli: z.string().max(4000).optional(),
    terraform: z.string().max(10_000).optional(),
  })
  .strict();

const frameworksSchema = z.partialRecord(z.enum(FRAMEWORK_IDS), z.array(z.string().trim().min(1).max(40)).max(50));

export const customRuleSchema = z
  .object({
    title: z.string().trim().min(3).max(200),
    description: z.string().trim().max(2000).optional(),
    provider: z.enum(POSTURE_PROVIDERS),
    resourceType: z.string().min(1).max(100),
    severity: z.enum(POSTURE_SEVERITIES),
    scope: conditionSchema.nullable().optional(),
    condition: conditionSchema,
    remediation: remediationSchema.optional(),
    frameworks: frameworksSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .superRefine((v, c) => {
    const info = RESOURCE_TYPES[v.resourceType];
    if (!info) c.addIssue({ code: 'custom', path: ['resourceType'], message: `Unknown resource type "${v.resourceType}"` });
    else if (info.provider !== v.provider) c.addIssue({ code: 'custom', path: ['resourceType'], message: `${v.resourceType} is not a ${v.provider} resource type` });
    const problem = conditionProblem(v.condition);
    if (problem) c.addIssue({ code: 'custom', path: ['condition'], message: problem });
    const scopeProblem = v.scope ? conditionProblem(v.scope) : null;
    if (scopeProblem) c.addIssue({ code: 'custom', path: ['scope'], message: scopeProblem });
  });

export const ruleOverrideSchema = z
  .object({
    enabled: z.boolean().optional(),
    /** null restores the default severity of a built-in rule. */
    severity: z.enum(POSTURE_SEVERITIES).nullable().optional(),
  })
  .strict()
  .refine((v) => v.enabled !== undefined || v.severity !== undefined, 'Nothing to change');

export type RuleOverride = z.infer<typeof ruleOverrideSchema>;

// ------------------------------------------------------------------------------------ helpers

const REEVALUATE_WAIT_MS = 8_000;

interface ReevalQueue {
  tail: Promise<void>;
  queued: Promise<void> | null;
}

const queues = new WeakMap<Ctx, ReevalQueue>();

/**
 * Queues a re-evaluation of every enabled, scanned account against the stored inventory. Runs one at
 * a time; requests made while one is waiting share it, so each run sees every change made before it
 * started.
 */
export function queueReevaluation(ctx: Ctx): Promise<void> {
  let q = queues.get(ctx);
  if (!q) {
    q = { tail: Promise.resolve(), queued: null };
    queues.set(ctx, q);
  }
  if (q.queued) return q.queued;
  const state = q;
  const run = state.tail.then(async () => {
    state.queued = null;
    try {
      await reevaluateAll(ctx);
    } catch (err) {
      ctx.log.warn(`cspm: re-evaluating rules failed: ${errorMessage(err)}`);
    }
  });
  state.queued = run;
  state.tail = run;
  return run;
}

/** Re-evaluates the catalog, waiting a few seconds: false when it is still running in the background. */
export async function reevaluate(ctx: Ctx, waitMs = REEVALUATE_WAIT_MS): Promise<boolean> {
  const work = queueReevaluation(ctx).then(() => true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), waitMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const SLUG_MAX = 48;

/** A URL-safe slug of a title, cut at a word boundary when the title is long. */
const slugify = (title: string): string => {
  const full = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (full.length <= SLUG_MAX) return full || 'rule';
  const cut = full.slice(0, SLUG_MAX + 1);
  const boundary = cut.lastIndexOf('-');
  return (boundary >= SLUG_MAX / 2 ? cut.slice(0, boundary) : cut.slice(0, SLUG_MAX)).replace(/-+$/, '') || 'rule';
};

async function uniqueRuleId(ctx: Ctx, title: string): Promise<string> {
  const taken = new Set((await ctx.db.select({ ruleId: postureCustomRules.ruleId }).from(postureCustomRules)).map((r) => r.ruleId));
  const base = `custom-${slugify(title)}`;
  let id = base;
  for (let n = 2; taken.has(id) || BUILTIN_BY_ID.has(id); n++) id = `${base}-${n}`;
  return id;
}

async function customRow(ctx: Ctx, id: string): Promise<CustomRuleRow> {
  const [row] = await ctx.db.select().from(postureCustomRules).where(eq(postureCustomRules.id, id));
  if (!row) throw notFound('Custom rule');
  return row as CustomRuleRow;
}

/** The current detail of a rule, with its counts. */
export async function ruleDetailById(ctx: Ctx, ruleId: string): Promise<PostureRuleDetail> {
  const catalog = await loadCatalog(ctx);
  const rule = catalog.byId.get(ruleId);
  if (!rule) throw notFound('Rule');
  const counts = await ruleCounts(ctx, ruleId);
  return ruleDetail(rule, catalog, counts.get(ruleId));
}

export interface RuleChange {
  rule: PostureRuleDetail;
  /** False when re-evaluation is still running in the background. */
  evaluated: boolean;
}

// ------------------------------------------------------------------------------------ custom rules

export async function createCustomRule(ctx: Ctx, input: CustomRuleInput, userId: string | null): Promise<RuleChange> {
  const ruleId = await ctx.mutex.run('posture-custom-rules', async () => {
    const id = await uniqueRuleId(ctx, input.title);
    await ctx.db.insert(postureCustomRules).values({
      ruleId: id,
      title: input.title.trim(),
      description: input.description?.trim() ?? '',
      provider: input.provider,
      resourceType: input.resourceType,
      severity: input.severity,
      scope: input.scope ?? null,
      condition: input.condition,
      remediation: input.remediation ?? {},
      frameworks: input.frameworks ?? {},
      enabled: input.enabled ?? true,
      createdBy: userId,
    });
    return id;
  });
  const evaluated = input.enabled === false ? true : await reevaluate(ctx);
  return { rule: await ruleDetailById(ctx, ruleId), evaluated };
}

/** Replaces a custom rule's definition; its id (which findings reference) never changes. */
export async function updateCustomRule(ctx: Ctx, id: string, input: CustomRuleInput, userId: string | null): Promise<RuleChange> {
  const prev = await customRow(ctx, id);
  const enabled = input.enabled ?? prev.enabled;
  await ctx.db
    .update(postureCustomRules)
    .set({
      title: input.title.trim(),
      description: input.description?.trim() ?? '',
      provider: input.provider,
      resourceType: input.resourceType,
      severity: input.severity,
      scope: input.scope ?? null,
      condition: input.condition,
      remediation: input.remediation ?? {},
      frameworks: input.frameworks ?? {},
      enabled,
      updatedAt: new Date(),
    })
    .where(eq(postureCustomRules.id, id));
  let evaluated = true;
  if (!enabled) {
    if (prev.enabled) {
      await resolveRuleFindings(ctx, prev.ruleId, userId);
      await refreshScores(ctx);
    }
  } else evaluated = await reevaluate(ctx);
  return { rule: await ruleDetailById(ctx, prev.ruleId), evaluated };
}

export async function deleteCustomRule(ctx: Ctx, id: string): Promise<{ ruleId: string }> {
  const row = await customRow(ctx, id);
  await deleteRuleFindings(ctx, row.ruleId);
  await ctx.db.delete(postureCustomRules).where(eq(postureCustomRules.id, id));
  await ctx.db.delete(postureRuleSettings).where(eq(postureRuleSettings.ruleId, row.ruleId));
  await refreshScores(ctx);
  return { ruleId: row.ruleId };
}

// ------------------------------------------------------------------------------------ overrides

/**
 * Enables, disables or re-grades a rule. Disabling resolves its open findings (and their pages);
 * enabling or changing the severity re-evaluates the stored inventory.
 */
export async function setRuleOverride(ctx: Ctx, ruleId: string, patch: RuleOverride, userId: string | null): Promise<RuleChange> {
  const catalog = await loadCatalog(ctx);
  const rule = catalog.byId.get(ruleId);
  if (!rule) throw notFound('Rule');
  const wasEnabled = rule.enabled !== false;
  const enabled = patch.enabled ?? wasEnabled;
  let severity: PostureSeverity = rule.severity;
  if (rule.custom) {
    if (patch.severity) severity = patch.severity;
    await ctx.db.update(postureCustomRules).set({ enabled, severity, updatedAt: new Date() }).where(eq(postureCustomRules.ruleId, ruleId));
  } else {
    const builtin = BUILTIN_BY_ID.get(ruleId)!;
    if (patch.severity !== undefined) severity = patch.severity ?? builtin.severity;
    const stored = severity === builtin.severity ? null : severity;
    await ctx.db
      .insert(postureRuleSettings)
      .values({ ruleId, enabled, severity: stored, updatedBy: userId, updatedAt: new Date() })
      .onConflictDoUpdate({ target: postureRuleSettings.ruleId, set: { enabled, severity: stored, updatedBy: userId, updatedAt: new Date() } });
  }
  let evaluated = true;
  if (wasEnabled && !enabled) {
    await resolveRuleFindings(ctx, ruleId, userId);
    await refreshScores(ctx);
  } else if (enabled && (!wasEnabled || severity !== rule.severity)) evaluated = await reevaluate(ctx);
  return { rule: await ruleDetailById(ctx, ruleId), evaluated };
}

// ------------------------------------------------------------------------------------ preview

const PREVIEW_RESULTS = 50;

/** Evaluates an unsaved rule definition against the stored inventory of enabled accounts. */
export async function previewRule(ctx: Ctx, input: CustomRuleInput, now = Date.now()): Promise<RulePreviewResponse> {
  const rule = customRuleDef({
    id: 'preview',
    ruleId: 'custom-preview',
    title: input.title,
    description: input.description ?? '',
    provider: input.provider,
    resourceType: input.resourceType,
    severity: input.severity,
    scope: input.scope ?? null,
    condition: input.condition,
    remediation: input.remediation ?? {},
    frameworks: input.frameworks ?? {},
    enabled: true,
    createdAt: null,
    updatedAt: null,
  });
  const resources = await ctx.db
    .select({
      id: postureResources.id,
      type: postureResources.type,
      name: postureResources.name,
      region: postureResources.region,
      tags: postureResources.tags,
      config: postureResources.config,
      accountName: postureAccounts.name,
    })
    .from(postureResources)
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureResources.accountId))
    .where(and(eq(postureAccounts.enabled, true), eq(postureResources.type, input.resourceType), isNull(postureResources.deletedAt)))
    .limit(20_000);
  const failing: RulePreviewResult[] = [];
  const passing: RulePreviewResult[] = [];
  let skipped = 0;
  for (const r of resources) {
    const res = evaluateRule(rule, { type: r.type, name: r.name, region: r.region, tags: r.tags ?? {}, config: r.config ?? {} }, { now });
    if (!res) {
      skipped++;
      continue;
    }
    const out: RulePreviewResult = {
      resource: { id: r.id, name: r.name, type: r.type, accountName: r.accountName, region: r.region },
      pass: res.pass,
      evidence: res.evidence.slice(0, 10),
    };
    (res.pass ? passing : failing).push(out);
  }
  const byName = (a: RulePreviewResult, b: RulePreviewResult) => a.resource.name.localeCompare(b.resource.name);
  return {
    evaluated: failing.length + passing.length,
    passing: passing.length,
    failing: failing.length,
    skipped,
    results: [...failing.sort(byName), ...passing.sort(byName)].slice(0, PREVIEW_RESULTS),
  };
}
