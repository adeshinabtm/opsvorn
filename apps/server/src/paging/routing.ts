// Event orchestration: global rules first (they may re-route), then the target service's own rule set.
// createAlert() calls applyRouting() before deduplication, so it must stay fast: rules are cached per process.
import { and, asc, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { alerts, monitors, pagingRules, services } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { createdText } from '../engine/alert-text';
import type { Ctx } from '../engine/context';
import type { Alert, Actor, CreateAlertInput } from '../engine/alerts';
import { sha256 } from '../lib/crypto';
import { notFound } from '../lib/util';
import type { PagingDecision, RuleAction, RuleCondition, SimulationStep, SuppressMode, Urgency } from '../shared/paging';
import type { Severity } from '../shared/types';
import { alertTemplate, asText, compileRegex, evalCondition, fieldValue, matchRule, setPath, type EvalAlert } from './conditions';

export type RuleRow = typeof pagingRules.$inferSelect;

interface RuleCache {
  at: number;
  global: RuleRow[];
  byService: Map<string, RuleRow[]>;
  usesMonitor: boolean;
  /** Buffered hit counters, flushed by the runtime loop and before rules are listed. */
  hits: Map<string, { n: number; last: Date }>;
}

const TTL_MS = 10_000;
const caches = new WeakMap<Ctx, RuleCache>();

function emptyCache(): RuleCache {
  return { at: 0, global: [], byService: new Map(), usesMonitor: false, hits: new Map() };
}

export function invalidateRules(ctx: Ctx): void {
  const c = caches.get(ctx);
  if (c) c.at = 0;
}

async function loadRules(ctx: Ctx): Promise<RuleCache> {
  let c = caches.get(ctx);
  if (c && Date.now() - c.at < TTL_MS) return c;
  const list = await ctx.db
    .select()
    .from(pagingRules)
    .where(eq(pagingRules.enabled, true))
    .orderBy(asc(pagingRules.position), asc(pagingRules.createdAt));
  const next: RuleCache = c ?? emptyCache();
  next.global = list.filter((r) => !r.serviceId);
  next.byService = new Map();
  for (const r of list) {
    if (!r.serviceId) continue;
    const arr = next.byService.get(r.serviceId) ?? [];
    arr.push(r);
    next.byService.set(r.serviceId, arr);
  }
  next.usesMonitor = list.some((r) => r.conditions.some((x) => x.field.startsWith('monitor.')));
  next.at = Date.now();
  caches.set(ctx, next);
  c = next;
  return c;
}

export async function flushRuleHits(ctx: Ctx): Promise<void> {
  const c = caches.get(ctx);
  if (!c || !c.hits.size) return;
  const pending = [...c.hits.entries()];
  c.hits.clear();
  for (const [id, h] of pending) {
    await ctx.db
      .update(pagingRules)
      .set({ hits: sql`${pagingRules.hits} + ${h.n}`, lastMatchedAt: h.last })
      .where(eq(pagingRules.id, id))
      .catch(() => undefined);
  }
}

function countHit(ctx: Ctx, id: string, now: Date): void {
  const c = caches.get(ctx);
  if (!c) return;
  const h = c.hits.get(id) ?? { n: 0, last: now };
  h.n++;
  h.last = now;
  c.hits.set(id, h);
}

export interface RoutingOutcome {
  serviceId: string;
  summary: string;
  details: string;
  severity: Severity;
  dedupKey: string | null;
  meta: Record<string, unknown>;
  urgency: Urgency | null;
  suppress: SuppressMode | null;
  delayMinutes: number;
  notes: string[];
  matched: Array<{ id: string; name: string; scope: 'global' | 'service' }>;
  routedFrom: string | null;
}

const SEVERITIES: Severity[] = ['critical', 'high', 'warning', 'info'];

function applyActions(out: RoutingOutcome, a: EvalAlert, actions: RuleAction[], scope: 'global' | 'service', ruleName: string): void {
  for (const act of actions) {
    switch (act.type) {
      case 'route':
        if (scope === 'global' && act.serviceId && act.serviceId !== out.serviceId) {
          out.routedFrom ??= out.serviceId;
          out.serviceId = act.serviceId;
          a.serviceId = act.serviceId;
        }
        break;
      case 'set_severity':
        if (SEVERITIES.includes(act.severity)) out.severity = a.severity = act.severity as Severity;
        break;
      case 'set_urgency':
        out.urgency = act.urgency === 'low' ? 'low' : 'high';
        break;
      case 'suppress':
        out.suppress = act.mode === 'record' ? 'record' : 'drop';
        break;
      case 'dedup_key': {
        const key = alertTemplate(act.template, a, 255).trim();
        if (key) out.dedupKey = a.dedupKey = key;
        break;
      }
      case 'set_summary': {
        const s = alertTemplate(act.template, a, 500).trim();
        if (s) out.summary = a.summary = s;
        break;
      }
      case 'extract': {
        const re = compileRegex(act.regex, false);
        const text = asText(fieldValue(a, act.source || 'summary'));
        const m = re?.exec(text.slice(0, 20_000));
        if (m && act.target) {
          const value = m.groups?.value ?? m[1] ?? m[0];
          setPath(out.meta, act.target, value);
          a.meta = out.meta;
        }
        break;
      }
      case 'note':
        if (act.text?.trim()) out.notes.push(`${ruleName}: ${act.text.trim()}`.slice(0, 500));
        break;
      case 'delay':
        out.delayMinutes = Math.max(out.delayMinutes, Math.min(1440, Math.max(0, Math.round(Number(act.minutes) || 0))));
        break;
    }
  }
}

export interface EvaluateOptions {
  now: Date;
  /** Collects a per-rule trace for the simulator. */
  trace?: SimulationStep[];
  /** Evaluate disabled rules too (simulator shows them as skipped). */
  rules?: { global: RuleRow[]; byService: (serviceId: string) => RuleRow[] };
  onMatch?: (rule: RuleRow) => void;
}

/** Runs the rule sets over an alert. Pure apart from the provided rule lists. */
export function evaluateRules(input: EvalAlert, opts: EvaluateOptions & { rules: NonNullable<EvaluateOptions['rules']> }): RoutingOutcome {
  const a: EvalAlert = { ...input, meta: structuredClone(input.meta ?? {}) };
  const out: RoutingOutcome = {
    serviceId: a.serviceId,
    summary: a.summary,
    details: a.details,
    severity: (SEVERITIES.includes(a.severity as Severity) ? a.severity : 'critical') as Severity,
    dedupKey: a.dedupKey,
    meta: a.meta,
    urgency: null,
    suppress: null,
    delayMinutes: 0,
    notes: [],
    matched: [],
    routedFrom: null,
  };
  const run = (list: RuleRow[], scope: 'global' | 'service') => {
    let stopped = false;
    for (const rule of list) {
      if (stopped) {
        opts.trace?.push(traceStep(rule, scope, a, opts.now, false, true));
        continue;
      }
      if (!rule.enabled) {
        opts.trace?.push(traceStep(rule, scope, a, opts.now, false, false));
        continue;
      }
      const matched = matchRule(rule, a, opts.now);
      opts.trace?.push(traceStep(rule, scope, a, opts.now, matched, false));
      if (!matched) continue;
      out.matched.push({ id: rule.id, name: rule.name, scope });
      opts.onMatch?.(rule);
      applyActions(out, a, rule.actions, scope, rule.name);
      if (!rule.continueAfter) stopped = true;
    }
  };
  run(opts.rules.global, 'global');
  run(opts.rules.byService(out.serviceId), 'service');
  return out;
}

function traceStep(rule: RuleRow, scope: 'global' | 'service', a: EvalAlert, now: Date, matched: boolean, skipped: boolean): SimulationStep {
  return {
    ruleId: rule.id,
    name: rule.name,
    scope,
    serviceId: rule.serviceId,
    enabled: rule.enabled,
    matched,
    stopped: skipped,
    actions: rule.actions,
    conditions: rule.conditions.map((c) => {
      const r = evalCondition(c, a, now);
      return { field: c.field, op: c.op, expected: c.value ?? null, actual: r.actual, ok: r.ok };
    }),
  };
}

export async function monitorInfo(ctx: Ctx, monitorId: string | null | undefined): Promise<EvalAlert['monitor']> {
  if (!monitorId) return null;
  const [m] = await ctx.db.select({ type: monitors.type, name: monitors.name, tags: monitors.tags }).from(monitors).where(eq(monitors.id, monitorId));
  return m ? { type: m.type, name: m.name, tags: m.tags ?? [] } : null;
}

export function decisionOf(meta: unknown): PagingDecision | null {
  const p = (meta as Record<string, unknown> | null)?.paging;
  return p && typeof p === 'object' ? (p as PagingDecision) : null;
}

/** Same normalization createAlert applies, so dropped events dedup like real ones. */
function normalizedKey(summary: string, details: string, dedupKey: string | null | undefined): string {
  return (dedupKey?.trim() || `auto:${sha256(`${summary}\n${details}`).slice(0, 32)}`).slice(0, 255);
}

/**
 * Suppressed (drop) events never page. They are folded into a resolved record per dedup key and day so the
 * caller still receives a real alert row and the noise stays visible in reports.
 */
async function recordDropped(ctx: Ctx, input: CreateAlertInput, decision: PagingDecision, actor?: Actor): Promise<{ alert: Alert; created: boolean }> {
  const summary = input.summary.trim().slice(0, 500) || 'Untitled alert';
  const details = (input.details ?? '').slice(0, 10_000);
  const dedupKey = normalizedKey(summary, details, input.dedupKey);
  const [service] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, input.serviceId));
  if (!service) throw notFound('Service');
  return ctx.mutex.run(`drop:${service.id}:${dedupKey}`, async () => {
    const now = new Date();
    const [existing] = await ctx.db
      .select()
      .from(alerts)
      .where(
        and(
          eq(alerts.serviceId, service.id),
          eq(alerts.dedupKey, dedupKey),
          eq(alerts.status, 'resolved'),
          gte(alerts.createdAt, new Date(now.getTime() - 86_400_000)),
          sql`${alerts.meta}->'paging'->>'suppress' = 'drop'`,
        ),
      )
      .orderBy(desc(alerts.id))
      .limit(1);
    if (existing) {
      const [row] = await ctx.db
        .update(alerts)
        .set({ dedupCount: sql`${alerts.dedupCount} + 1`, lastEventAt: now })
        .where(eq(alerts.id, existing.id))
        .returning();
      return { alert: row ?? existing, created: false };
    }
    const [alert] = await ctx.db
      .insert(alerts)
      .values({
        serviceId: service.id,
        monitorId: input.monitorId ?? null,
        dedupKey,
        summary,
        details,
        severity: input.severity ?? 'critical',
        source: input.source,
        status: 'resolved',
        escalationStep: -1,
        nextEscalationAt: null,
        resolvedAt: now,
        meta: input.meta ?? {},
        lastEventAt: now,
      })
      .returning();
    const rule = decision.rules.at(-1)?.name ?? 'a routing rule';
    await addAlertLog(ctx.db, alert!.id, 'created', createdText(input.source, actor?.name), actor?.userId ?? null);
    await addAlertLog(ctx.db, alert!.id, 'suppressed', `Dropped by routing rule "${rule}": nobody was paged. Repeats within 24h fold into this record.`, null, {
      rules: decision.rules,
    });
    return { alert: alert!, created: false };
  });
}

export function toDecision(out: RoutingOutcome): PagingDecision {
  const d: PagingDecision = { rules: out.matched };
  if (out.urgency) d.urgency = out.urgency;
  if (out.suppress) d.suppress = out.suppress;
  if (out.delayMinutes) d.delayMinutes = out.delayMinutes;
  if (out.notes.length) d.notes = out.notes;
  if (out.routedFrom) d.routedFrom = out.routedFrom;
  return d;
}

/**
 * Hook at the top of createAlert. Returns the (possibly rewritten) input, or `done` when the event was
 * dropped by a suppression rule and must not create a paging alert.
 */
export async function applyRouting(
  ctx: Ctx,
  input: CreateAlertInput,
  actor?: Actor,
): Promise<{ input: CreateAlertInput; done?: { alert: Alert; created: boolean } }> {
  if (input.source === 'paging-health') return { input };
  const cache = await loadRules(ctx);
  if (!cache.global.length && !cache.byService.size) return { input };
  if (!cache.global.length && !cache.byService.has(input.serviceId)) return { input };
  const now = new Date();
  const out = evaluateRules(
    {
      summary: input.summary,
      details: input.details ?? '',
      severity: input.severity ?? 'critical',
      source: input.source,
      serviceId: input.serviceId,
      dedupKey: input.dedupKey ?? null,
      monitor: cache.usesMonitor ? await monitorInfo(ctx, input.monitorId) : null,
      meta: input.meta ?? {},
    },
    {
      now,
      rules: { global: cache.global, byService: (id) => cache.byService.get(id) ?? [] },
      onMatch: (rule) => countHit(ctx, rule.id, now),
    },
  );
  if (!out.matched.length) return { input };
  const decision = toDecision(out);
  const next: CreateAlertInput = {
    ...input,
    serviceId: out.serviceId,
    summary: out.summary,
    details: out.details,
    severity: out.severity,
    dedupKey: out.dedupKey,
    meta: { ...out.meta, paging: decision },
  };
  if (out.suppress === 'drop') return { input: next, done: await recordDropped(ctx, next, decision, actor) };
  return { input: next };
}

/** Lists rules for the API (flushes buffered hit counters first). */
export async function listRules(ctx: Ctx, scope: 'all' | 'global' | string): Promise<RuleRow[]> {
  await flushRuleHits(ctx);
  const where = scope === 'all' ? undefined : scope === 'global' ? isNull(pagingRules.serviceId) : eq(pagingRules.serviceId, scope);
  return ctx.db.select().from(pagingRules).where(where).orderBy(asc(pagingRules.position), asc(pagingRules.createdAt));
}

/** Rule lists for the simulator, including disabled rules so the trace shows them as skipped. */
export async function allRuleSets(ctx: Ctx): Promise<{ global: RuleRow[]; byService: (id: string) => RuleRow[] }> {
  const list = await listRules(ctx, 'all');
  return {
    global: list.filter((r) => !r.serviceId),
    byService: (id) => list.filter((r) => r.serviceId === id),
  };
}

/** Evaluates conditions against stored alerts: powers "matches N of the last 500 alerts". */
export async function previewConditions(
  ctx: Ctx,
  rule: { matchMode: string; conditions: RuleCondition[] },
  serviceId: string | null,
  limit = 500,
): Promise<{ matched: number; total: number; examples: Array<{ id: number; summary: string; severity: string; source: string; serviceId: string; createdAt: Date }> }> {
  const rowsList = await ctx.db
    .select({
      id: alerts.id,
      summary: alerts.summary,
      details: alerts.details,
      severity: alerts.severity,
      source: alerts.source,
      serviceId: alerts.serviceId,
      dedupKey: alerts.dedupKey,
      monitorId: alerts.monitorId,
      meta: alerts.meta,
      createdAt: alerts.createdAt,
    })
    .from(alerts)
    .where(serviceId ? eq(alerts.serviceId, serviceId) : undefined)
    .orderBy(desc(alerts.id))
    .limit(limit);
  const monitorIds = [...new Set(rowsList.map((r) => r.monitorId).filter((x): x is string => Boolean(x)))];
  const usesMonitor = rule.conditions.some((c) => c.field.startsWith('monitor.'));
  const mons =
    usesMonitor && monitorIds.length
      ? await ctx.db.select({ id: monitors.id, type: monitors.type, name: monitors.name, tags: monitors.tags }).from(monitors).where(inArray(monitors.id, monitorIds))
      : [];
  const monById = new Map(mons.map((m) => [m.id, { type: m.type, name: m.name, tags: m.tags ?? [] }]));
  const examples: Array<{ id: number; summary: string; severity: string; source: string; serviceId: string; createdAt: Date }> = [];
  let matched = 0;
  for (const r of rowsList) {
    const meta = { ...(r.meta ?? {}) };
    // Evaluate against what the sender sent, not what earlier routing decided.
    delete (meta as Record<string, unknown>).paging;
    const ok = matchRule(
      rule,
      {
        summary: r.summary,
        details: r.details,
        severity: r.severity,
        source: r.source,
        serviceId: r.serviceId,
        dedupKey: r.dedupKey,
        monitor: r.monitorId ? (monById.get(r.monitorId) ?? null) : null,
        meta,
      },
      r.createdAt,
    );
    if (!ok) continue;
    matched++;
    if (examples.length < 6) examples.push({ id: r.id, summary: r.summary, severity: r.severity, source: r.source, serviceId: r.serviceId, createdAt: r.createdAt });
  }
  return { matched, total: rowsList.length, examples };
}
