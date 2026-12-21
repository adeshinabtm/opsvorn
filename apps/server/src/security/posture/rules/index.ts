// The rule catalog: built-in rules per provider plus custom rules, with per-rule overrides
// (enabled, severity) from the database, and the evaluator scans and previews share.
import { asc } from 'drizzle-orm';
import { postureCustomRules, postureRuleSettings } from '../../../db/schema';
import type { Ctx } from '../../../engine/context';
import {
  POSTURE_SEVERITIES,
  RESOURCE_TYPES,
  type PostureCondition,
  type PostureProvider,
  type PostureRuleDetail,
  type PostureRuleSummary,
  type PostureSeverity,
  type RuleCategory,
} from '../../../shared/posture';
import { evaluate } from '../conditions';
import type { EvalEnv, EvalResult, RuleDef, RuleInput } from '../types';
import { AWS_RULES } from './aws';
import { AZURE_RULES } from './azure';
import { GCP_RULES } from './gcp';
import { K8S_RULES } from './k8s';

export const BUILTIN_RULES: RuleDef[] = [...AWS_RULES, ...GCP_RULES, ...AZURE_RULES, ...K8S_RULES];
export const BUILTIN_BY_ID = new Map(BUILTIN_RULES.map((r) => [r.id, r]));

const isSeverity = (s: unknown): s is PostureSeverity => typeof s === 'string' && (POSTURE_SEVERITIES as readonly string[]).includes(s);

/** The document conditions see: the normalized config plus name, region and tags. */
export const evalDoc = (input: RuleInput): Record<string, unknown> => ({ ...input.config, name: input.name, region: input.region, tags: input.tags });

export const ruleMessage = (rule: RuleDef, input: Pick<RuleInput, 'name'>): string => (rule.message ?? rule.title).replaceAll('{name}', input.name);

/**
 * Evaluates one rule against one resource. Returns null when the rule does not apply (other type,
 * out of scope) or crashed: a broken rule must never abort a scan, so errors go to `onError`.
 */
export function evaluateRule(rule: RuleDef, input: RuleInput, env: EvalEnv, onError?: (err: unknown) => void): EvalResult | null {
  if (rule.resourceType !== input.type) return null;
  try {
    const doc = evalDoc(input);
    if (rule.scope && !evaluate(rule.scope, doc, env).ok) return null;
    if (rule.evaluate) {
      const res = rule.evaluate(input, env);
      if (!res) return null;
      return res.pass ? res : { ...res, message: res.message ?? ruleMessage(rule, input) };
    }
    if (!rule.condition) return null;
    const res = evaluate(rule.condition, doc, env);
    return res.ok ? { pass: true, evidence: res.evidence } : { pass: false, evidence: res.evidence, message: ruleMessage(rule, input) };
  } catch (err) {
    onError?.(err);
    return null;
  }
}

const NETWORK_TYPES = new Set(['aws.ec2.security-group', 'aws.ec2.vpc', 'gcp.compute.firewall', 'azure.network.nsg', 'k8s.service', 'k8s.ingress', 'aws.elb.load-balancer']);

/** Category shown for custom rules, derived from what they inspect. */
export function categoryOf(type: string): RuleCategory {
  if (RESOURCE_TYPES[type]?.identity) return 'identity';
  if (NETWORK_TYPES.has(type)) return 'network';
  if (type === 'k8s.workload' || type === 'k8s.namespace') return 'workload';
  if (/\.(instance|vm|function|cluster)$/.test(type)) return 'compute';
  if (type.includes('cloudtrail') || type.endsWith('.subscription') || type.endsWith('.project') || type.endsWith('.region') || type.endsWith('.account')) return 'logging';
  return 'data';
}

export interface CustomRuleRow {
  id: string;
  ruleId: string;
  title: string;
  description: string;
  provider: string;
  resourceType: string;
  severity: string;
  scope: PostureCondition | null;
  condition: PostureCondition;
  remediation: RuleDef['remediation'];
  frameworks: RuleDef['frameworks'];
  enabled: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export function customRuleDef(row: CustomRuleRow): RuleDef {
  return {
    id: row.ruleId,
    title: row.title,
    provider: row.provider as PostureProvider,
    resourceType: row.resourceType,
    severity: isSeverity(row.severity) ? row.severity : 'medium',
    category: categoryOf(row.resourceType),
    description: row.description || row.title,
    rationale: row.description || 'Custom rule defined by your organization.',
    remediation: row.remediation ?? {},
    frameworks: row.frameworks ?? {},
    scope: row.scope ?? undefined,
    condition: row.condition,
    failPatch: {},
    message: `{name} does not satisfy "${row.title}"`,
    custom: true,
    customId: row.id,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface Catalog {
  /** Every rule, enabled or not, with overrides applied. */
  rules: RuleDef[];
  byId: Map<string, RuleDef>;
  /** Enabled rules per resource type. */
  byType: Map<string, RuleDef[]>;
  /** Built-in default severities (for the "modified" badge). */
  defaults: Map<string, PostureSeverity>;
}

export function buildCatalog(
  overrides: Array<{ ruleId: string; enabled: boolean; severity: string | null }>,
  custom: CustomRuleRow[],
): Catalog {
  const ov = new Map(overrides.map((o) => [o.ruleId, o]));
  const rules: RuleDef[] = BUILTIN_RULES.map((r) => {
    const o = ov.get(r.id);
    return { ...r, enabled: o ? o.enabled : true, severity: o && isSeverity(o.severity) ? o.severity : r.severity };
  });
  for (const row of custom) rules.push(customRuleDef(row));
  const byType = new Map<string, RuleDef[]>();
  for (const r of rules) {
    if (r.enabled === false) continue;
    const list = byType.get(r.resourceType) ?? [];
    list.push(r);
    byType.set(r.resourceType, list);
  }
  return {
    rules,
    byId: new Map(rules.map((r) => [r.id, r])),
    byType,
    defaults: new Map(BUILTIN_RULES.map((r) => [r.id, r.severity])),
  };
}

export async function loadCatalog(ctx: Ctx): Promise<Catalog> {
  const [overrides, custom] = await Promise.all([
    ctx.db.select({ ruleId: postureRuleSettings.ruleId, enabled: postureRuleSettings.enabled, severity: postureRuleSettings.severity }).from(postureRuleSettings),
    ctx.db.select().from(postureCustomRules).orderBy(asc(postureCustomRules.createdAt)),
  ]);
  return buildCatalog(overrides, custom as CustomRuleRow[]);
}

const EMPTY_COUNTS = { fail: 0, pass: 0, muted: 0 };

export function ruleSummary(rule: RuleDef, catalog: Catalog, counts?: PostureRuleSummary['counts']): PostureRuleSummary {
  return {
    id: rule.id,
    title: rule.title,
    provider: rule.provider,
    resourceType: rule.resourceType,
    severity: rule.severity,
    defaultSeverity: catalog.defaults.get(rule.id) ?? rule.severity,
    category: rule.category,
    description: rule.description,
    frameworks: rule.frameworks,
    custom: !!rule.custom,
    enabled: rule.enabled !== false,
    counts: counts ?? EMPTY_COUNTS,
  };
}

export function ruleDetail(rule: RuleDef, catalog: Catalog, counts?: PostureRuleSummary['counts']): PostureRuleDetail {
  return {
    ...ruleSummary(rule, catalog, counts),
    rationale: rule.rationale,
    remediation: rule.remediation,
    condition: rule.condition ?? null,
    scope: rule.scope ?? null,
    customId: rule.customId ?? null,
    createdAt: rule.createdAt ? rule.createdAt.toISOString() : null,
    updatedAt: rule.updatedAt ? rule.updatedAt.toISOString() : null,
  };
}
