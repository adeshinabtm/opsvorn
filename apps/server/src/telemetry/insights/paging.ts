// Insight paging rules and mutes. A rule pages the on-call service that owns a story's root cause
// (from its service definition) or a fixed on-call service when an insight of the story matches it;
// a mute hides a service's insights and keeps them from paging.
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { alerts, insightMutes, insightRules, insights, services, users } from '../../db/schema';
import { createAlert, resolveAlert, type Actor } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import {
  INSIGHT_KINDS,
  INSIGHT_KIND_LABELS,
  INSIGHT_SEVERITIES,
  severityRank,
  type InsightKind,
  type InsightMute,
  type InsightRule,
  type InsightRuleInput,
  type InsightSeverity,
} from '../../shared/insights';
import { globToRegExp } from '../../shared/search';
import { getServiceDefinition } from './ownership';

type RuleRow = typeof insightRules.$inferSelect;
type MuteRow = typeof insightMutes.$inferSelect;
export type InsightRow = typeof insights.$inferSelect;

/** What rules and mutes match on. */
export interface Matchable {
  kind: string;
  severity: string;
  service: string | null;
  env: string | null;
}

const isKind = (k: string): k is InsightKind => (INSIGHT_KINDS as readonly string[]).includes(k);
const isSeverity = (s: string): s is InsightSeverity => (INSIGHT_SEVERITIES as readonly string[]).includes(s);
const kindsOf = (list: string[] | null | undefined): InsightKind[] => (list ?? []).filter(isKind);

// ------------------------------------------------------------------------------------------ rules

function toRule(r: RuleRow, names: Map<string, string>): InsightRule {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    service: r.service,
    env: r.env,
    kinds: kindsOf(r.kinds),
    minSeverity: isSeverity(r.minSeverity) ? r.minSeverity : 'high',
    target: r.target === 'service' ? 'service' : 'owner',
    oncallServiceId: r.oncallServiceId,
    oncallServiceName: r.oncallServiceId ? (names.get(r.oncallServiceId) ?? null) : null,
    lastTriggeredAt: r.lastTriggeredAt?.getTime() ?? null,
    createdAt: r.createdAt.getTime(),
    updatedAt: r.updatedAt.getTime(),
  };
}

async function serviceNames(ctx: Ctx, ids: Array<string | null>): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length) return new Map();
  const found = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, list));
  return new Map(found.map((s) => [s.id, s.name]));
}

export async function listRules(ctx: Ctx): Promise<InsightRule[]> {
  const list = await ctx.db.select().from(insightRules).orderBy(asc(insightRules.createdAt));
  const names = await serviceNames(
    ctx,
    list.map((r) => r.oncallServiceId),
  );
  return list.map((r) => toRule(r, names));
}

export async function getRule(ctx: Ctx, id: string): Promise<InsightRule> {
  const [r] = await ctx.db.select().from(insightRules).where(eq(insightRules.id, id));
  if (!r) throw notFound('Rule');
  return toRule(r, await serviceNames(ctx, [r.oncallServiceId]));
}

async function checkRule(ctx: Ctx, input: Partial<InsightRuleInput>, current?: RuleRow) {
  const target = input.target ?? current?.target ?? 'owner';
  const oncall = input.oncallServiceId !== undefined ? input.oncallServiceId : (current?.oncallServiceId ?? null);
  if (target === 'service' && !oncall) throw badRequest('Choose the on-call service to page');
  if (oncall) {
    const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, oncall));
    if (!s) throw badRequest('Unknown on-call service');
  }
  if (input.service !== undefined && !input.service.trim()) throw badRequest('Service pattern is required');
}

export async function createRule(ctx: Ctx, input: InsightRuleInput, userId: string | null): Promise<InsightRule> {
  await checkRule(ctx, input);
  const [r] = await ctx.db
    .insert(insightRules)
    .values({
      name: input.name.trim() || 'Insight rule',
      enabled: input.enabled,
      service: input.service.trim() || '*',
      env: input.env?.trim() || null,
      kinds: kindsOf(input.kinds),
      minSeverity: input.minSeverity,
      target: input.target,
      oncallServiceId: input.oncallServiceId ?? null,
      createdBy: userId,
    })
    .returning();
  return getRule(ctx, r!.id);
}

export async function updateRule(ctx: Ctx, id: string, input: Partial<InsightRuleInput>): Promise<InsightRule> {
  const [current] = await ctx.db.select().from(insightRules).where(eq(insightRules.id, id));
  if (!current) throw notFound('Rule');
  await checkRule(ctx, input, current);
  await ctx.db
    .update(insightRules)
    .set({
      ...(input.name !== undefined ? { name: input.name.trim() || current.name } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.service !== undefined ? { service: input.service.trim() || '*' } : {}),
      ...(input.env !== undefined ? { env: input.env?.trim() || null } : {}),
      ...(input.kinds !== undefined ? { kinds: kindsOf(input.kinds) } : {}),
      ...(input.minSeverity !== undefined ? { minSeverity: input.minSeverity } : {}),
      ...(input.target !== undefined ? { target: input.target } : {}),
      ...(input.oncallServiceId !== undefined ? { oncallServiceId: input.oncallServiceId } : {}),
      updatedAt: new Date(),
    })
    .where(eq(insightRules.id, id));
  return getRule(ctx, id);
}

export async function deleteRule(ctx: Ctx, id: string): Promise<boolean> {
  const gone = await ctx.db.delete(insightRules).where(eq(insightRules.id, id)).returning({ id: insightRules.id });
  return gone.length > 0;
}

const globCache = new Map<string, RegExp>();
function serviceGlob(glob: string): RegExp {
  let re = globCache.get(glob);
  if (!re) {
    re = globToRegExp(glob || '*');
    if (globCache.size > 500) globCache.clear();
    globCache.set(glob, re);
  }
  return re;
}

export function ruleMatches(rule: Pick<InsightRule, 'enabled' | 'service' | 'env' | 'kinds' | 'minSeverity'>, i: Matchable): boolean {
  if (!rule.enabled || !i.service) return false;
  if (!serviceGlob(rule.service).test(i.service)) return false;
  if (rule.env && rule.env !== (i.env ?? '')) return false;
  if (rule.kinds.length && !rule.kinds.includes(i.kind as InsightKind)) return false;
  return severityRank(i.severity) <= severityRank(rule.minSeverity);
}

// ------------------------------------------------------------------------------------------ mutes

function toMute(r: MuteRow, names: Map<string, string>): InsightMute {
  return {
    id: r.id,
    service: r.service,
    env: r.env,
    kinds: kindsOf(r.kinds),
    reason: r.reason,
    until: r.until?.getTime() ?? null,
    createdBy: r.createdBy ? (names.get(r.createdBy) ?? null) : null,
    createdAt: r.createdAt.getTime(),
  };
}

/** Mutes in effect at `now` (all mutes with `all`). */
export async function listMutes(ctx: Ctx, opts: { now?: number; all?: boolean } = {}): Promise<InsightMute[]> {
  const now = opts.now ?? Date.now();
  const list = await ctx.db.select().from(insightMutes).orderBy(desc(insightMutes.createdAt));
  const userIds = [...new Set(list.map((m) => m.createdBy).filter((x): x is string => !!x))];
  const names = new Map<string, string>();
  if (userIds.length) for (const u of await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds))) names.set(u.id, u.name);
  return list.filter((m) => opts.all || !m.until || m.until.getTime() > now).map((m) => toMute(m, names));
}

export async function createMute(
  ctx: Ctx,
  input: { service: string; env?: string | null; kinds?: InsightKind[]; reason?: string; until?: number | null },
  userId: string | null,
): Promise<InsightMute> {
  const service = input.service.trim();
  if (!service) throw badRequest('Service is required');
  if (input.until && input.until <= Date.now()) throw badRequest('The mute must end in the future');
  const [r] = await ctx.db
    .insert(insightMutes)
    .values({
      service,
      env: input.env?.trim() || null,
      kinds: kindsOf(input.kinds),
      reason: (input.reason ?? '').trim().slice(0, 500),
      until: input.until ? new Date(input.until) : null,
      createdBy: userId,
    })
    .returning();
  const names = new Map<string, string>();
  if (userId) for (const u of await ctx.db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, userId))) names.set(u.id, u.name);
  return toMute(r!, names);
}

export async function deleteMute(ctx: Ctx, id: string): Promise<boolean> {
  const gone = await ctx.db.delete(insightMutes).where(eq(insightMutes.id, id)).returning({ id: insightMutes.id });
  return gone.length > 0;
}

export function muteMatches(m: Pick<InsightMute, 'service' | 'env' | 'kinds' | 'until'>, i: Matchable, now = Date.now()): boolean {
  if (m.until !== null && m.until <= now) return false;
  if (!i.service || !serviceGlob(m.service).test(i.service)) return false;
  if (m.env && m.env !== (i.env ?? '')) return false;
  return !m.kinds.length || m.kinds.includes(i.kind as InsightKind);
}

export const isMuted = (mutes: InsightMute[], i: Matchable, now = Date.now()) => mutes.some((m) => muteMatches(m, i, now));

// ------------------------------------------------------------------------------------------ paging

export function insightUrl(ctx: Ctx, id: string): string {
  return `${ctx.config.baseUrl}/insights/${id}`;
}

function alertText(ctx: Ctx, root: InsightRow, trigger: InsightRow | null, cause: string | null): { summary: string; details: string } {
  const summary = `[Insights] ${root.title}`;
  const lines = [root.summary];
  if (cause) lines.push('', `Likely cause: ${cause}`);
  if (trigger && trigger.id !== root.id) lines.push('', `Impact: ${trigger.title}`);
  lines.push('', `Service: ${root.service ?? 'n/a'}${root.env ? ` (env ${root.env})` : ''}`, `Kind: ${INSIGHT_KIND_LABELS[root.kind as InsightKind] ?? root.kind}`);
  lines.push('', `Investigate: ${insightUrl(ctx, root.id)}`);
  return { summary, details: lines.join('\n') };
}

/** On-call service to page for an insight of `service` under a rule (null when there is none). */
export async function ruleTarget(ctx: Ctx, rule: InsightRule, service: string | null): Promise<string | null> {
  if (rule.target === 'owner' && service) {
    const def = await getServiceDefinition(ctx, service);
    if (def?.oncallServiceId) return def.oncallServiceId;
  }
  return rule.oncallServiceId;
}

/** Raises (or joins) the alert for an insight on an on-call service. */
export async function raiseInsightAlert(
  ctx: Ctx,
  root: InsightRow,
  opts: { serviceId: string; trigger?: InsightRow | null; cause?: string | null; severity?: InsightSeverity; reason: string },
  actor?: Actor,
): Promise<{ alertId: number; created: boolean }> {
  const text = alertText(ctx, root, opts.trigger ?? null, opts.cause ?? null);
  const { alert, created } = await createAlert(
    ctx,
    {
      serviceId: opts.serviceId,
      summary: text.summary,
      details: text.details,
      severity: opts.severity ?? (isSeverity(root.severity) ? root.severity : 'high'),
      source: 'insights',
      dedupKey: `insight:${root.key}`,
      meta: { insightId: root.id, insightKey: root.key, telemetryService: root.service, env: root.env, url: insightUrl(ctx, root.id), reason: opts.reason },
    },
    actor ?? { via: 'insights', name: 'Opsvorn Insights' },
  );
  return { alertId: alert.id, created };
}

/** Resolves an insight's alert when the anomaly is over (no-op when already resolved). */
export async function resolveInsightAlert(ctx: Ctx, alertId: number): Promise<boolean> {
  const [a] = await ctx.db.select({ status: alerts.status }).from(alerts).where(eq(alerts.id, alertId));
  if (!a || a.status === 'resolved') return false;
  const res = await resolveAlert(ctx, alertId, { via: 'insights', name: 'Opsvorn Insights' });
  return res.changed;
}

export async function markRuleTriggered(ctx: Ctx, ruleId: string, at: number): Promise<void> {
  await ctx.db
    .update(insightRules)
    .set({ lastTriggeredAt: new Date(at) })
    .where(eq(insightRules.id, ruleId));
}

/** The one-click rule: page the owning team of any service on critical insights. */
export async function ensureDefaultRule(ctx: Ctx, userId: string | null): Promise<InsightRule> {
  const [existing] = await ctx.db
    .select({ id: insightRules.id })
    .from(insightRules)
    .where(and(eq(insightRules.service, '*'), eq(insightRules.target, 'owner'), eq(insightRules.minSeverity, 'critical'), sql`${insightRules.env} is null`));
  if (existing) return updateRule(ctx, existing.id, { enabled: true });
  return createRule(ctx, { name: 'Page the owning team on critical insights', enabled: true, service: '*', env: null, kinds: [], minSeverity: 'critical', target: 'owner', oncallServiceId: null }, userId);
}
