// The rules of quality gates and what they apply to.
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { qualityRules, qualityRuns, workflows } from '../db/schema';
import type { Ctx } from '../engine/context';
import { DEFAULT_WATCH_MINUTES, GATE_KIND_INFO, GATE_KINDS, GATE_LIMITS, GATE_SEVERITIES, GATE_STAGES, type GateRule, type GateScope, type GateStage, type GateSubject } from '../shared/quality';
import { repoPathKey } from '../telemetry/devtools/sources';
import { globMatch } from '../telemetry/devtools/util';
import type { RuleRow } from './evaluate';

const percent = z.number().min(0).max(100);
const ids = z.array(z.uuid()).max(200).default([]);
const patterns = z.array(z.string().trim().min(1).max(300)).max(GATE_LIMITS.scope).default([]);

const CONFIGS = {
  tests: z.object({
    maxFailures: z.number().int().min(0).max(10_000).default(0),
    onlyNew: z.boolean().default(true),
    ignoreKnownFlaky: z.boolean().default(true),
    maxNewFlaky: z.number().int().min(0).max(10_000).nullable().default(null),
  }),
  coverage: z
    .object({ minTotal: percent.nullable().default(null), maxDrop: percent.nullable().default(null), minPatch: percent.nullable().default(null), flag: z.string().trim().max(100).default('') })
    .refine((c) => c.minTotal !== null || c.maxDrop !== null || c.minPatch !== null, 'Set at least one limit for the coverage'),
  code_security: z.object({ severities: z.array(z.enum(GATE_SEVERITIES)).min(1, 'Choose at least one severity') }),
  synthetics: z.object({}),
  version: z.object({ errors: z.boolean().default(true), latency: z.boolean().default(true) }).refine((c) => c.errors || c.latency, 'Compare errors, latency or both'),
  monitors: z.object({ monitorIds: ids, tags: z.array(z.string().trim().min(1).max(200)).max(20).default([]), includeDegraded: z.boolean().default(false) }),
  slo: z.object({ sloIds: ids, minBudget: percent.default(0) }),
} as const;

export const zGateRule = z
  .object({
    name: z.string().trim().min(1, 'Give the rule a name').max(GATE_LIMITS.name),
    enabled: z.boolean().default(true),
    kind: z.enum(GATE_KINDS),
    stage: z.enum(GATE_STAGES),
    config: z.record(z.string(), z.unknown()).default({}),
    scope: z.object({ repos: patterns, branches: patterns, services: patterns, envs: patterns }).default({ repos: [], branches: [], services: [], envs: [] }),
    blocking: z.boolean().default(true),
    onNoData: z.enum(['pass', 'fail']).default('pass'),
    watchMinutes: z.number().int().min(1).max(GATE_LIMITS.watchMinutes).default(DEFAULT_WATCH_MINUTES),
    workflowId: z.uuid().nullable().default(null),
  })
  .transform((r, ctx) => {
    const info = GATE_KIND_INFO[r.kind];
    if (!info.stages.includes(r.stage)) ctx.addIssue({ code: 'custom', path: ['stage'], message: `${info.label} can't be checked ${r.stage === 'build' ? 'before' : 'after'} deploying` });
    const config = CONFIGS[r.kind].safeParse(r.config);
    if (!config.success) {
      for (const i of config.error.issues) ctx.addIssue({ code: 'custom', path: ['config', ...i.path], message: i.message });
      return z.NEVER;
    }
    return {
      ...r,
      config: config.data as RuleRow['config'],
      scope: { ...r.scope, repos: r.scope.repos.map((x) => (x.includes('*') ? x.toLowerCase() : (repoPathKey(x) ?? x.toLowerCase()))) },
      workflowId: r.stage === 'deployment' && r.blocking ? r.workflowId : null,
    };
  });

export type GateRuleValues = z.output<typeof zGateRule>;

const covers = (list: string[], value: string | null) => !list.length || (value !== null && list.some((p) => globMatch(p, value)));

export const inScope = (scope: GateScope, s: GateSubject) =>
  covers(scope.repos, s.repo && (repoPathKey(s.repo) ?? s.repo)) && covers(scope.branches, s.branch) && covers(scope.services, s.service) && covers(scope.envs, s.env);

export async function matchingRules(ctx: Pick<Ctx, 'db'>, stage: GateStage, subject: GateSubject): Promise<RuleRow[]> {
  const list = await ctx.db
    .select()
    .from(qualityRules)
    .where(and(eq(qualityRules.stage, stage), eq(qualityRules.enabled, true)))
    .orderBy(asc(qualityRules.createdAt), asc(qualityRules.id));
  return list.filter((r) => inScope(r.scope, subject));
}

export async function listRules(ctx: Pick<Ctx, 'db'>): Promise<GateRule[]> {
  const [rules, recent] = await Promise.all([
    ctx.db
      .select({ rule: qualityRules, workflow: workflows.name })
      .from(qualityRules)
      .leftJoin(workflows, eq(workflows.id, qualityRules.workflowId))
      .orderBy(asc(qualityRules.createdAt), asc(qualityRules.id)),
    ctx.db
      .select({ results: qualityRuns.results })
      .from(qualityRuns)
      .where(sql`${qualityRuns.status} <> 'cancelled'`)
      .orderBy(desc(qualityRuns.startedAt))
      .limit(200),
  ]);
  const last = new Map<string, GateRule['lastOutcome']>();
  for (const r of recent) for (const x of r.results) if (!last.has(x.ruleId)) last.set(x.ruleId, x.outcome);
  return rules.map(({ rule, workflow }) => ({
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    kind: rule.kind,
    stage: rule.stage,
    config: rule.config,
    scope: rule.scope,
    blocking: rule.blocking,
    onNoData: rule.onNoData,
    watchMinutes: rule.watchMinutes,
    workflowId: rule.workflowId,
    workflowName: workflow,
    lastOutcome: last.get(rule.id) ?? null,
    createdAt: rule.createdAt.toISOString(),
    updatedAt: rule.updatedAt.toISOString(),
  }));
}
