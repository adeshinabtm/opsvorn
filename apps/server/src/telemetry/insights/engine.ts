// The insights engine: runs the detectors (once a minute, leader only), keeps one active insight per
// anomaly (opening, updating and auto-resolving them), groups concurrent insights into stories along
// the service dependency graph, attaches the root cause analysis and correlated changes, pages owners
// according to the rules, and serves the feed, summary, detail and actions.
import { and, desc, eq, gte, inArray, lt, lte, or, sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { alerts, apmStats as statsTable, errorIssues, errorStats, insightMutes, insights, logs, services, spans } from '../../db/schema';
import type { Actor } from '../../engine/alerts';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { badRequest, errorMessage, notFound } from '../../lib/util';
import type { Point } from '../../shared/apm';
import {
  INSIGHT_KINDS,
  INSIGHT_SEVERITIES,
  INSIGHT_STATUSES,
  severityRank,
  type Insight,
  type InsightAction,
  type InsightActivity,
  type InsightCauses,
  type InsightCounts,
  type InsightDetail,
  type InsightDetails,
  type InsightEvidence,
  type InsightFeed,
  type InsightKind,
  type InsightRef,
  type InsightRunStats,
  type InsightSamples,
  type InsightSeries,
  type InsightSettings,
  type InsightSeverity,
  type InsightStatus,
  type InsightStoryCard,
  type InsightSummary,
  type InsightUnit,
} from '../../shared/insights';
import { formatSearchTerm } from '../../shared/search';
import { sketchQuantiles } from '../traces/sketch';
import { spanWhere } from '../traces/spans';
import { bucketList, loadStats, statWindow } from '../traces/stats';
import { SERVICE_ROLLUP } from '../traces/store';
import { round } from './baseline';
import {
  detectApm,
  detectDeployments,
  detectIssues,
  detectLogs,
  detectionWindows,
  ERROR_STATUSES,
  spanScope,
  type ActiveInsight,
  type DetectInput,
  type DetectorOutput,
  type Finding,
} from './detectors';
import { applyEventRetention, insightSettings, SETTINGS_KEY } from './events';
import { getServiceDefinition } from './ownership';
import { isMuted, listMutes, listRules, markRuleTriggered, raiseInsightAlert, resolveInsightAlert, ruleMatches, ruleTarget, type InsightRow } from './paging';
import { buildStories, correlateChanges, dependencyEdges, runRca, type RcaResult } from './rootcause';

type Row = InsightRow;

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
export const LAST_RUN_KEY = 'insights.lastRun';
/** The analysis of an active insight is refreshed this often. */
export const RCA_REFRESH_MS = 10 * MINUTE;
/** Analyses per run (roots and the most severe first). */
export const RCA_PER_RUN = 10;
/** An insight no detector evaluates any more (its traffic stopped) closes after this long. */
const STALE_MS = HOUR;
/** Resolved insights keep anchoring their story this long. */
const STORY_LINGER_MS = 30 * MINUTE;
const MAX_ACTIVITY = 60;

const iso = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;
const json = <T>(v: T) => v as unknown as Record<string, unknown>;

// ------------------------------------------------------------------------------------------ mapping

export function toRef(r: Row): InsightRef {
  return {
    id: r.id,
    key: r.key,
    kind: r.kind as InsightKind,
    status: r.status as InsightStatus,
    severity: r.severity as InsightSeverity,
    service: r.service,
    env: r.env,
    resource: r.resource,
    title: r.title,
    startedAt: r.startedAt.getTime(),
    resolvedAt: r.resolvedAt?.getTime() ?? null,
  };
}

export function causesOf(r: Row): InsightCauses {
  const c = (r.causes ?? {}) as Partial<InsightCauses>;
  return {
    headline: c.headline ?? null,
    dimensions: c.dimensions ?? [],
    baselineLabel: c.baselineLabel ?? null,
    downstream: c.downstream ?? [],
    chain: c.chain ?? [],
    changes: c.changes ?? [],
    analyzedAt: c.analyzedAt ?? null,
  };
}

const lowerFirst = (s: string) => (s.length > 1 && s[1] === s[1]!.toUpperCase() && /[A-Z]/.test(s[1]!) ? s : s.charAt(0).toLowerCase() + s.slice(1));

/** One-line cause for cards: the story's root cause, else the analysis headline, else the top change. */
export function cardCause(r: Row): string | null {
  const c = causesOf(r);
  const isRoot = !r.storyId || r.storyId === r.id;
  if (!isRoot && c.chain.length >= 2) return `Likely caused by ${lowerFirst(c.chain[0]!.title)}`;
  if (c.headline) return c.headline;
  const change = c.changes[0];
  return change ? `${change.title} (${change.reason})` : null;
}

export function toInsight(r: Row, muted = false): Insight {
  return {
    ...toRef(r),
    active: r.active,
    summary: r.summary,
    detectedAt: r.detectedAt.getTime(),
    lastSeenAt: r.lastSeenAt.getTime(),
    updatedAt: r.updatedAt.getTime(),
    observed: r.observed,
    expected: r.expected,
    peak: r.peak,
    unit: (r.unit as InsightUnit | null) ?? null,
    storyId: r.storyId,
    isRoot: !r.storyId || r.storyId === r.id,
    feedback: r.feedback === 'useful' || r.feedback === 'not_useful' ? r.feedback : null,
    alertId: r.alertId,
    muted,
    cause: cardCause(r),
    evidence: r.evidence && Object.keys(r.evidence).length ? (r.evidence as unknown as InsightEvidence) : null,
    details: (r.details ?? {}) as InsightDetails,
  };
}

function toActive(r: Row): ActiveInsight {
  return {
    id: r.id,
    key: r.key,
    kind: r.kind as InsightKind,
    service: r.service,
    env: r.env,
    resource: r.resource,
    startedAt: r.startedAt.getTime(),
    expected: r.expected,
    unit: r.unit,
    details: (r.details ?? {}) as InsightDetails,
  };
}

function withActivity(list: Row['activity'], a: InsightActivity): Row['activity'] {
  const out = [...(list ?? []), json(a)];
  // Keep the first entry (when it was detected) and the most recent ones.
  return out.length > MAX_ACTIVITY ? [out[0]!, ...out.slice(out.length - MAX_ACTIVITY + 1)] : out;
}

async function getRow(ctx: Ctx, id: string): Promise<Row> {
  const [r] = await ctx.db.select().from(insights).where(eq(insights.id, id));
  if (!r) throw notFound('Insight');
  return r;
}

// ------------------------------------------------------------------------------------------ detection

export interface RunOptions {
  /** Evaluation time (replays and tests); defaults to now. */
  now?: number;
  /** Run the root cause analysis (default true). */
  rca?: boolean;
  /** Evaluate paging rules (default true). */
  page?: boolean;
}

/** Most extreme value seen: the minimum for drops, the maximum otherwise. */
function peakOf(prev: number | null, observed: number | null, details: InsightDetails): number | null {
  if (observed === null) return prev;
  if (prev === null) return observed;
  return details.variant === 'drop' ? Math.min(prev, observed) : Math.max(prev, observed);
}

/** Evidence of an update, keeping the expected band from when the anomaly was first detected. */
function mergeEvidence(prev: Row['evidence'], next: InsightEvidence): Record<string, unknown> {
  const p = prev as Partial<InsightEvidence> | null;
  if (!p || !Object.keys(p).length) return json(next);
  return json({ ...next, expected: p.expected ?? next.expected, lower: p.lower ?? next.lower, upper: p.upper ?? next.upper });
}

/** One detection run at `now`: detectors → upsert → resolve → stories → analysis → paging. */
export async function runDetection(ctx: Ctx, opts: RunOptions = {}): Promise<InsightRunStats> {
  const t0 = performance.now();
  const now = opts.now ?? Date.now();
  const nowDate = new Date(now);
  const settings = await insightSettings(ctx);
  const w = detectionWindows(now);
  const stats: InsightRunStats = { at: now, tookMs: 0, services: 0, findings: 0, opened: 0, updated: 0, resolved: 0, paged: 0, errors: [] };

  const activeRows = await ctx.db.select().from(insights).where(eq(insights.active, true));
  const byKey = new Map(activeRows.map((r) => [r.key, r]));
  const input: DetectInput = { ctx, w, active: new Map(activeRows.map((r) => [r.key, toActive(r)])) };

  const found = new Map<string, Finding>();
  const checked = new Set<string>();
  const detectors: Array<[string, () => Promise<DetectorOutput>]> = [
    ['apm', () => detectApm(input)],
    ['issues', () => detectIssues(input)],
    ['logs', () => detectLogs(input)],
    ['deployments', () => detectDeployments(input)],
  ];
  for (const [name, fn] of detectors) {
    try {
      const out = await fn();
      for (const f of out.findings) if (!found.has(f.key)) found.set(f.key, f);
      for (const k of out.checked) checked.add(k);
      stats.services = Math.max(stats.services, out.groups);
    } catch (err) {
      stats.errors.push(`${name}: ${errorMessage(err)}`);
      ctx.log.warn(`insights: ${name} detector failed: ${errorMessage(err)}`);
    }
  }
  stats.findings = found.size;

  // The last episode of each newly anomalous key, in case the anomaly is only flapping back.
  const resolveAfter = settings.resolveAfterMinutes * MINUTE;
  const lastEpisode = new Map<string, Row>();
  const reborn = [...found.values()].filter((f) => !byKey.has(f.key) && !f.continuing).map((f) => f.key);
  if (reborn.length) {
    const ended = await ctx.db
      .select()
      .from(insights)
      .where(and(eq(insights.active, false), inArray(insights.key, reborn), gte(insights.lastSeenAt, new Date(now - 24 * HOUR)), lte(insights.startedAt, nowDate)))
      .orderBy(desc(insights.lastSeenAt));
    for (const r of ended) if (!lastEpisode.has(r.key)) lastEpisode.set(r.key, r);
  }

  // Open new insights and update the ones still anomalous.
  const fresh = new Set<string>();
  for (const f of found.values()) {
    const ex = byKey.get(f.key);
    if (ex) {
      const escalate = severityRank(f.severity) < severityRank(ex.severity);
      const details = { ...(ex.details ?? {}), ...f.details };
      // A deployment can switch between an error-rate and a latency regression as data arrives:
      // values in the old unit no longer compare, so start over from this run.
      const sameUnit = (ex.unit ?? null) === (f.unit ?? null);
      await ctx.db
        .update(insights)
        .set({
          lastSeenAt: nowDate,
          updatedAt: nowDate,
          observed: f.observed,
          unit: f.unit,
          peak: sameUnit ? peakOf(ex.peak, f.observed, details) : f.observed,
          expected: sameUnit ? (ex.expected ?? f.expected) : f.expected,
          title: f.title,
          summary: f.summary,
          details,
          evidence: sameUnit ? mergeEvidence(ex.evidence, f.evidence) : json(f.evidence),
          ...(escalate ? { severity: f.severity, activity: withActivity(ex.activity, { at: now, type: 'escalated', message: `Severity raised to ${f.severity}. ${f.summary}` }) } : {}),
        })
        .where(eq(insights.id, ex.id));
      // Its analysis explained the old unit's regression.
      if (!sameUnit) fresh.add(ex.id);
      stats.updated++;
      continue;
    }
    if (f.continuing) continue;
    // Anomalous again before it would have been resolved had this been visible: the same episode,
    // reopened (a dismissed one stays dismissed) rather than a duplicate.
    const prev = lastEpisode.get(f.key);
    if (prev && f.startedAt < prev.lastSeenAt.getTime() + resolveAfter) {
      const details = { ...(prev.details ?? {}), ...f.details };
      const sameUnit = (prev.unit ?? null) === (f.unit ?? null);
      const dismissed = prev.status === 'dismissed';
      const [row] = await ctx.db
        .update(insights)
        .set({
          active: true,
          status: dismissed ? 'dismissed' : 'open',
          resolvedAt: dismissed ? prev.resolvedAt : null,
          severity: severityRank(f.severity) < severityRank(prev.severity) ? f.severity : prev.severity,
          lastSeenAt: nowDate,
          updatedAt: nowDate,
          observed: f.observed,
          unit: f.unit,
          peak: sameUnit ? peakOf(prev.peak, f.observed, details) : f.observed,
          expected: sameUnit ? (prev.expected ?? f.expected) : f.expected,
          title: f.title,
          summary: f.summary,
          details,
          evidence: sameUnit ? mergeEvidence(prev.evidence, f.evidence) : json(f.evidence),
          activity: withActivity(prev.activity, { at: now, type: 'reopened', message: `Anomalous again. ${f.summary}` }),
        })
        .where(and(eq(insights.id, prev.id), eq(insights.active, false)))
        .returning({ id: insights.id });
      if (row) {
        fresh.add(row.id);
        stats.updated++;
        continue;
      }
    }
    const [row] = await ctx.db
      .insert(insights)
      .values({
        key: f.key,
        kind: f.kind,
        status: 'open',
        active: true,
        severity: f.severity,
        service: f.service,
        env: f.env,
        resource: f.resource,
        title: f.title,
        summary: f.summary,
        startedAt: new Date(Math.min(f.startedAt, now)),
        detectedAt: nowDate,
        lastSeenAt: nowDate,
        updatedAt: nowDate,
        observed: f.observed,
        expected: f.expected,
        peak: f.observed,
        unit: f.unit,
        details: f.details,
        evidence: json(f.evidence),
        activity: [json<InsightActivity>({ at: now, type: 'detected', message: f.summary })],
      })
      .onConflictDoNothing()
      .returning({ id: insights.id });
    if (row) {
      fresh.add(row.id);
      stats.opened++;
    }
  }

  // Resolve insights that are back to normal (or no longer evaluated).
  const ended: Row[] = [];
  for (const r of activeRows) {
    if (found.has(r.key)) continue;
    const quiet = now - r.lastSeenAt.getTime();
    const normal = checked.has(r.key) && quiet >= resolveAfter;
    const stale = !checked.has(r.key) && quiet > STALE_MS;
    if (!normal && !stale) continue;
    const message = normal ? `Back to normal (no anomaly for ${Math.round(quiet / MINUTE)} min)` : 'Closed: no longer evaluated (not enough recent data)';
    const [row] = await ctx.db
      .update(insights)
      .set({
        active: false,
        status: r.status === 'open' ? 'resolved' : r.status,
        resolvedAt: r.resolvedAt ?? nowDate,
        updatedAt: nowDate,
        activity: withActivity(r.activity, { at: now, type: 'resolved', message }),
      })
      .where(eq(insights.id, r.id))
      .returning();
    if (row) {
      ended.push(row);
      stats.resolved++;
    }
  }

  // Stories over the active insights and the recently resolved ones.
  const nodes = await ctx.db
    .select()
    .from(insights)
    .where(and(lte(insights.startedAt, nowDate), or(eq(insights.active, true), and(gte(insights.resolvedAt, new Date(now - STORY_LINGER_MS)), lte(insights.resolvedAt, nowDate)))));
  let edges: Array<[string, string]> = [];
  try {
    edges = await dependencyEdges(ctx, now - HOUR, now);
  } catch (err) {
    stats.errors.push(`dependencies: ${errorMessage(err)}`);
  }
  const links = buildStories(
    nodes.map((r) => ({ id: r.id, kind: r.kind as InsightKind, service: r.service, env: r.env, resource: r.resource, startedAt: r.startedAt.getTime() })),
    edges,
  );
  const byId = new Map(nodes.map((r) => [r.id, r]));
  const members = new Map<string, Row[]>();
  for (const r of nodes) {
    const root = links.get(r.id)!.root;
    const list = members.get(root) ?? [];
    list.push(r);
    members.set(root, list);
  }
  const rootOf = (r: Row) => byId.get(links.get(r.id)?.root ?? r.id) ?? r;

  // Root cause analysis for new insights and stale analyses (roots and the most severe first).
  const analyses = new Map<string, Omit<InsightCauses, 'chain'>>();
  if (opts.rca !== false) {
    const due = nodes.filter((r) => {
      if (!r.active || !found.has(r.key)) return false;
      const at = causesOf(r).analyzedAt;
      return fresh.has(r.id) || at === null || now - at >= RCA_REFRESH_MS || at > now;
    });
    due.sort(
      (a, b) =>
        Number(rootOf(b).id === b.id) - Number(rootOf(a).id === a.id) ||
        severityRank(a.severity) - severityRank(b.severity) ||
        Number(fresh.has(b.id)) - Number(fresh.has(a.id)) ||
        b.startedAt.getTime() - a.startedAt.getTime(),
    );
    for (const r of due.slice(0, RCA_PER_RUN)) {
      const f = found.get(r.key)!;
      let result: RcaResult = { dimensions: [], baselineLabel: null, downstream: [], headline: null, selectionCount: 0 };
      try {
        result = await runRca(ctx, f.rca, f.service);
      } catch (err) {
        stats.errors.push(`analysis ${r.key}: ${errorMessage(err)}`);
      }
      const root = rootOf(r);
      const storyServices = new Set((members.get(root.id) ?? [r]).map((m) => m.service).filter((s): s is string => !!s));
      let changes: InsightCauses['changes'] = [];
      try {
        changes = await correlateChanges(ctx, { service: root.service, env: root.env, startedAt: root.startedAt.getTime(), kind: root.kind as InsightKind }, storyServices, r.service);
      } catch (err) {
        stats.errors.push(`changes ${r.key}: ${errorMessage(err)}`);
      }
      analyses.set(r.id, {
        headline: result.headline,
        dimensions: result.dimensions,
        baselineLabel: result.baselineLabel,
        downstream: result.downstream,
        changes,
        analyzedAt: now,
      });
    }
  }

  // Persist story membership, chains and analyses.
  for (const r of nodes) {
    const link = links.get(r.id)!;
    const chain = link.chain.map((id) => toRef(byId.get(id)!));
    const related = (members.get(link.root) ?? []).filter((m) => m.id !== r.id).map(toRef);
    const prev = causesOf(r);
    const analysis = analyses.get(r.id);
    const causes: InsightCauses = analysis ? { ...analysis, chain } : { ...prev, chain };
    const same =
      !analysis &&
      r.storyId === link.root &&
      JSON.stringify(prev.chain) === JSON.stringify(chain) &&
      JSON.stringify(r.related ?? []) === JSON.stringify(related);
    if (same) continue;
    await ctx.db
      .update(insights)
      .set({ storyId: link.root, related: related.map(json), causes: json(causes) })
      .where(eq(insights.id, r.id));
    r.storyId = link.root;
    r.causes = json(causes);
    r.related = related.map(json);
  }

  // Page owners for stories matching a rule; resolve the alerts of insights that ended.
  if (opts.page !== false) await pageStories(ctx, { now, members, byId, stats });
  for (const r of ended) {
    if (!r.alertId) continue;
    try {
      if (await resolveInsightAlert(ctx, r.alertId)) {
        await ctx.db
          .update(insights)
          .set({ activity: withActivity(r.activity, { at: now, type: 'note', message: `Alert #${r.alertId} resolved: the anomaly is over` }) })
          .where(eq(insights.id, r.id));
      }
    } catch (err) {
      stats.errors.push(`resolve alert #${r.alertId}: ${errorMessage(err)}`);
    }
  }

  stats.tookMs = Math.round(performance.now() - t0);
  await setSetting(ctx.db, LAST_RUN_KEY, stats);
  return stats;
}

async function pageStories(ctx: Ctx, s: { now: number; members: Map<string, Row[]>; byId: Map<string, Row>; stats: InsightRunStats }): Promise<void> {
  const rules = (await listRules(ctx)).filter((r) => r.enabled);
  if (!rules.length) return;
  const mutes = await listMutes(ctx, { now: s.now });
  for (const [rootId, list] of s.members) {
    const root = s.byId.get(rootId);
    if (!root || !root.active || root.status !== 'open' || isMuted(mutes, root, s.now)) continue;
    // One page per story.
    if (list.some((m) => m.alertId)) continue;
    let best: { rule: (typeof rules)[number]; trigger: Row } | null = null;
    for (const m of list) {
      if (!m.active || m.status !== 'open' || isMuted(mutes, m, s.now)) continue;
      for (const rule of rules) if (ruleMatches(rule, m) && (!best || severityRank(m.severity) < severityRank(best.trigger.severity))) best = { rule, trigger: m };
    }
    if (!best) continue;
    const { rule, trigger } = best;
    let target = await ruleTarget(ctx, rule, root.service);
    if (!target && trigger.service !== root.service) target = await ruleTarget(ctx, rule, trigger.service);
    if (!target) {
      const last = (root.activity ?? []).at(-1) as Partial<InsightActivity> | undefined;
      if (last?.type !== 'page_failed') {
        const message = `Rule "${rule.name}" matched, but no on-call service owns ${root.service ?? 'this service'}. Add a service definition with an on-call service.`;
        root.activity = withActivity(root.activity, { at: s.now, type: 'page_failed', message });
        await ctx.db.update(insights).set({ activity: root.activity }).where(eq(insights.id, root.id));
      }
      continue;
    }
    try {
      const severity = severityRank(trigger.severity) < severityRank(root.severity) ? (trigger.severity as InsightSeverity) : (root.severity as InsightSeverity);
      const { alertId } = await raiseInsightAlert(ctx, root, { serviceId: target, trigger, cause: cardCause(root), severity, reason: `rule:${rule.id}` });
      const [svc] = await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, target));
      root.alertId = alertId;
      root.activity = withActivity(root.activity, { at: s.now, type: 'paged', message: `Paged ${svc?.name ?? 'the owning team'} (alert #${alertId}, rule "${rule.name}")` });
      await ctx.db.update(insights).set({ alertId, activity: root.activity }).where(eq(insights.id, root.id));
      await markRuleTriggered(ctx, rule.id, s.now);
      s.stats.paged++;
    } catch (err) {
      s.stats.errors.push(`page ${root.key}: ${errorMessage(err)}`);
    }
  }
}

export async function lastRun(ctx: Ctx): Promise<InsightRunStats | null> {
  return getSetting<InsightRunStats | null>(ctx.db, LAST_RUN_KEY, null);
}

export async function saveInsightSettings(ctx: Ctx, patch: Partial<InsightSettings>): Promise<InsightSettings> {
  const next = { ...(await insightSettings(ctx)), ...patch };
  await setSetting(ctx.db, SETTINGS_KEY, next);
  return next;
}

/** Deletes ended insights past retention, long-expired mutes and old change events. */
export async function applyInsightRetention(ctx: Ctx, now = Date.now()): Promise<{ insights: number; events: number }> {
  const settings = await insightSettings(ctx);
  const gone = await ctx.db
    .delete(insights)
    .where(and(eq(insights.active, false), lt(insights.updatedAt, new Date(now - settings.retentionDays * DAY))))
    .returning({ id: insights.id });
  await ctx.db.delete(insightMutes).where(lt(insightMutes.until, new Date(now - 7 * DAY)));
  const events = await applyEventRetention(ctx, now);
  return { insights: gone.length, events };
}

// ------------------------------------------------------------------------------------------ feed

export interface FeedFilters {
  from: number;
  to: number;
  status?: InsightStatus[];
  severity?: InsightSeverity[];
  kind?: InsightKind[];
  service?: string | null;
  env?: string | null;
  q?: string | null;
  /** Include muted insights. */
  muted?: boolean;
  /** Story cards returned. */
  limit?: number;
}

const zeroCounts = (): InsightCounts => ({
  status: Object.fromEntries(INSIGHT_STATUSES.map((s) => [s, 0])) as Record<InsightStatus, number>,
  severity: Object.fromEntries(INSIGHT_SEVERITIES.map((s) => [s, 0])) as Record<InsightSeverity, number>,
  kind: Object.fromEntries(INSIGHT_KINDS.map((k) => [k, 0])) as Record<InsightKind, number>,
  muted: 0,
});

export async function insightFeed(ctx: Ctx, f: FeedFilters, now = Date.now()): Promise<InsightFeed> {
  const list = await ctx.db
    .select()
    .from(insights)
    .where(and(lte(insights.startedAt, new Date(f.to)), or(eq(insights.active, true), gte(insights.resolvedAt, new Date(f.from)), gte(insights.lastSeenAt, new Date(f.from)))))
    .orderBy(desc(insights.startedAt))
    .limit(3000);
  const mutes = await listMutes(ctx, { now });
  const muted = new Map(list.map((r) => [r.id, isMuted(mutes, r, now)]));
  const text = f.q?.trim().toLowerCase();
  const scoped = list.filter(
    (r) =>
      (!f.service || r.service === f.service) &&
      (!f.env || (r.env ?? '') === f.env) &&
      (!text || `${r.title}\n${r.summary}\n${r.service ?? ''}\n${r.resource ?? ''}`.toLowerCase().includes(text)),
  );
  const byStatus = (r: Row) => !f.status?.length || f.status.includes(r.status as InsightStatus);
  const bySeverity = (r: Row) => !f.severity?.length || f.severity.includes(r.severity as InsightSeverity);
  const byKind = (r: Row) => !f.kind?.length || f.kind.includes(r.kind as InsightKind);
  const counts = zeroCounts();
  for (const r of scoped) {
    if (muted.get(r.id)) {
      if (byStatus(r) && bySeverity(r) && byKind(r)) counts.muted++;
      if (!f.muted) continue;
    }
    if (bySeverity(r) && byKind(r)) counts.status[r.status as InsightStatus] = (counts.status[r.status as InsightStatus] ?? 0) + 1;
    if (byStatus(r) && byKind(r)) counts.severity[r.severity as InsightSeverity] = (counts.severity[r.severity as InsightSeverity] ?? 0) + 1;
    if (byStatus(r) && bySeverity(r)) counts.kind[r.kind as InsightKind] = (counts.kind[r.kind as InsightKind] ?? 0) + 1;
  }
  const matching = scoped.filter((r) => (f.muted || !muted.get(r.id)) && byStatus(r) && bySeverity(r) && byKind(r));
  const stories = await storyCards(ctx, matching, list, muted, f.limit ?? 100);
  return { stories, total: matching.length, counts, lastRun: await lastRun(ctx) };
}

const storyOf = (r: Row) => r.storyId ?? r.id;
const severityOrder = (a: Row, b: Row) => severityRank(a.severity) - severityRank(b.severity) || b.startedAt.getTime() - a.startedAt.getTime();

async function storyCards(ctx: Ctx, matching: Row[], loaded: Row[], muted: Map<string, boolean>, limit: number): Promise<InsightStoryCard[]> {
  const groups = new Map<string, Row[]>();
  for (const r of matching) {
    const list = groups.get(storyOf(r)) ?? [];
    list.push(r);
    groups.set(storyOf(r), list);
  }
  const ordered = [...groups.entries()]
    .map(([id, list]) => {
      list.sort(severityOrder);
      const open = list.some((r) => r.status === 'open');
      return { id, list, open, rank: severityRank(list[0]!.severity), start: Math.max(...list.map((r) => r.startedAt.getTime())) };
    })
    .sort((a, b) => Number(b.open) - Number(a.open) || a.rank - b.rank || b.start - a.start)
    .slice(0, limit);
  if (!ordered.length) return [];
  const all = new Map(loaded.map((r) => [r.id, r]));
  const ids = ordered.map((g) => g.id);
  for (const r of await ctx.db
    .select()
    .from(insights)
    .where(or(inArray(insights.storyId, ids), inArray(insights.id, ids))))
    all.set(r.id, r);
  const membersOf = new Map<string, Row[]>();
  for (const r of all.values()) {
    const sid = storyOf(r);
    if (!groups.has(sid)) continue;
    const list = membersOf.get(sid) ?? [];
    list.push(r);
    membersOf.set(sid, list);
  }
  return ordered.map(({ id, list }) => {
    const lead = list.find((r) => r.id === id) ?? list[0]!;
    const members = (membersOf.get(id) ?? []).filter((m) => m.id !== lead.id).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    return { id, lead: toInsight(lead, muted.get(lead.id) ?? false), members: members.map(toRef), matched: list.map((r) => r.id) };
  });
}

export async function insightSummary(ctx: Ctx, now = Date.now()): Promise<InsightSummary> {
  const feed = await insightFeed(ctx, { from: now - DAY, to: now, status: ['open'], limit: 5 }, now);
  return { open: feed.total, bySeverity: feed.counts.severity, stories: feed.stories, lastRun: feed.lastRun };
}

// ------------------------------------------------------------------------------------------ detail

export async function insightDetail(ctx: Ctx, id: string, now = Date.now()): Promise<InsightDetail> {
  const r = await getRow(ctx, id);
  const sid = storyOf(r);
  const [storyRows, mutes, samples, alert] = await Promise.all([
    ctx.db
      .select()
      .from(insights)
      .where(or(eq(insights.storyId, sid), eq(insights.id, sid))),
    listMutes(ctx, { now }),
    insightSamples(ctx, r, now),
    alertInfo(ctx, r.alertId),
  ]);
  const causes = causesOf(r);
  const related = storyRows.filter((x) => x.id !== r.id).map(toRef);
  const seen = new Set([r.id, ...related.map((x) => x.id)]);
  for (const c of causes.chain) if (!seen.has(c.id)) related.push(c);
  related.sort((a, b) => a.startedAt - b.startedAt);
  return {
    ...toInsight(r, isMuted(mutes, r, now)),
    causes,
    related,
    samples,
    activity: (r.activity ?? []) as unknown as InsightActivity[],
    alert,
  };
}

async function alertInfo(ctx: Ctx, alertId: number | null): Promise<InsightDetail['alert']> {
  if (!alertId) return null;
  const [a] = await ctx.db
    .select({ id: alerts.id, status: alerts.status, serviceId: alerts.serviceId, serviceName: services.name })
    .from(alerts)
    .leftJoin(services, eq(services.id, alerts.serviceId))
    .where(eq(alerts.id, alertId));
  return a ? { id: a.id, status: a.status, serviceId: a.serviceId, serviceName: a.serviceName ?? null } : null;
}

/** Window to sample telemetry from: the anomaly's lifetime (its first 30 minutes and the last 30). */
function sampleWindow(r: Row, now: number): [number, number] {
  const from = r.startedAt.getTime() - MINUTE;
  const end = r.active ? Math.min(now, r.lastSeenAt.getTime() + 2 * MINUTE) : (r.resolvedAt?.getTime() ?? r.lastSeenAt.getTime());
  // A deployment's samples come from the version's first two hours, like its root cause analysis.
  if (r.kind === 'deployment') return [from, Math.max(from + 10 * MINUTE, Math.min(end, from + 2 * HOUR))];
  return [Math.max(from, end - 2 * HOUR), Math.max(end, from + 10 * MINUTE)];
}

function traceQuery(r: Row): { query: string; entryOnly: boolean; slowest: boolean } | null {
  const d = (r.details ?? {}) as InsightDetails;
  const svc = r.service;
  if (!svc) return null;
  const scope = spanScope(svc, r.env ?? '', r.resource);
  switch (r.kind) {
    case 'error_rate':
      return { query: `${scope} status:error`, entryOnly: true, slowest: false };
    case 'latency':
      return { query: scope, entryOnly: true, slowest: true };
    case 'throughput':
      return { query: scope, entryOnly: true, slowest: false };
    case 'error_issue':
      return d.fingerprint ? { query: formatSearchTerm('error_fingerprint', d.fingerprint), entryOnly: false, slowest: false } : null;
    case 'deployment':
      if (!d.version) return null;
      // A latency regression shows the slowest requests of the version, an error regression its errors.
      return r.unit === 'ms'
        ? { query: `${spanScope(svc, r.env ?? '')} ${formatSearchTerm('version', d.version)}`, entryOnly: true, slowest: true }
        : { query: `${spanScope(svc, r.env ?? '')} ${formatSearchTerm('version', d.version)} status:error`, entryOnly: true, slowest: false };
    default:
      return null;
  }
}

export async function insightSamples(ctx: Ctx, r: Row, now = Date.now()): Promise<InsightSamples> {
  const [from, to] = sampleWindow(r, now);
  const d = (r.details ?? {}) as InsightDetails;
  const out: InsightSamples = { traces: [], logs: [], issues: [] };

  const tq = traceQuery(r);
  if (tq) {
    const where = spanWhere({ query: tq.query, from, to, entryOnly: tq.entryOnly });
    const list = rows<{ trace_id: string; span_id: string; service: string; resource: string; duration_ms: number; status: string; status_message: string | null; start: number }>(
      await ctx.db.execute(sql`
        select ${spans.traceId} as trace_id, ${spans.spanId} as span_id, ${spans.service} as service, ${spans.resource} as resource, ${spans.durationMs} as duration_ms,
          ${spans.status} as status, ${spans.statusMessage} as status_message, (extract(epoch from ${spans.startTime}) * 1000)::float8 as start
        from ${spans} where ${where}
        order by ${tq.slowest ? sql`${spans.durationMs} desc` : sql`${spans.startTime} desc`} limit 10`),
    );
    out.traces = list.map((t) => ({
      traceId: t.trace_id,
      spanId: t.span_id,
      service: t.service,
      resource: t.resource,
      durationMs: round(Number(t.duration_ms), 3),
      status: t.status,
      message: t.status_message ? t.status_message.slice(0, 300) : null,
      start: Number(t.start),
    }));
  }

  type LogRow = { id: number; ts: number; status: string; service: string | null; host: string | null; message: string; trace_id: string | null };
  const logRows = async (where: ReturnType<typeof sql>) =>
    rows<LogRow>(
      await ctx.db.execute(sql`
        select ${logs.id} as id, (extract(epoch from ${logs.ts}) * 1000)::float8 as ts, ${logs.status} as status, ${logs.service} as service, ${logs.host} as host,
          ${logs.message} as message, ${logs.traceId} as trace_id
        from ${logs} where ${logs.ts} >= ${iso(from)} and ${logs.ts} < ${iso(to)} and ${where}
        order by ${logs.ts} desc limit 10`),
    );
  const statusIn = sql`${logs.status} in (${sql.join(
    ERROR_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  )})`;
  const envCond = sql` and coalesce(${logs.env}, '') = ${r.env ?? ''}`;
  let logList: LogRow[] = [];
  if (r.kind === 'log_pattern' && typeof d.fingerprint === 'string') logList = await logRows(sql`${logs.fingerprint} = ${d.fingerprint}`);
  else if (r.service) {
    const traceIds = [...new Set(out.traces.map((t) => t.traceId))];
    if (traceIds.length) logList = await logRows(sql`${logs.traceId} in (${sql.join(traceIds.map((t) => sql`${t}`), sql`, `)})`);
    if (logList.length < 3) {
      const more = await logRows(sql`${logs.service} = ${r.service}${envCond} and ${statusIn}`);
      const ids = new Set(logList.map((l) => l.id));
      logList = [...logList, ...more.filter((l) => !ids.has(l.id))].slice(0, 10);
    }
  }
  out.logs = logList.map((l) => ({
    id: Number(l.id),
    ts: Number(l.ts),
    status: l.status,
    service: l.service,
    host: l.host,
    message: l.message.slice(0, 500),
    traceId: l.trace_id,
  }));

  if (r.service || d.issueId) {
    const where =
      r.kind === 'error_issue' && typeof d.issueId === 'string'
        ? sql`${errorIssues.id} = ${d.issueId}`
        : sql`${errorIssues.service} = ${r.service} and coalesce(${errorIssues.env}, '') = ${r.env ?? ''} and ${errorIssues.lastSeenAt} >= ${iso(from)}`;
    const list = rows<{ id: string; fingerprint: string; error_type: string | null; message: string | null; status: string; first: number; last: number }>(
      await ctx.db.execute(sql`
        select ${errorIssues.id} as id, ${errorIssues.fingerprint} as fingerprint, ${errorIssues.errorType} as error_type, ${errorIssues.message} as message, ${errorIssues.status} as status,
          (extract(epoch from ${errorIssues.firstSeenAt}) * 1000)::float8 as first, (extract(epoch from ${errorIssues.lastSeenAt}) * 1000)::float8 as last
        from ${errorIssues} where ${where} order by ${errorIssues.lastSeenAt} desc limit 20`),
    );
    if (list.length) {
      const counts = rows<{ fp: string; n: number }>(
        await ctx.db.execute(sql`
          select ${errorStats.fingerprint} as fp, sum(${errorStats.count})::float8 as n from ${errorStats}
          where ${errorStats.fingerprint} in (${sql.join(list.map((i) => sql`${i.fingerprint}`), sql`, `)}) and ${errorStats.env} = ${r.env ?? ''} and ${errorStats.ts} >= ${iso(from)} and ${errorStats.ts} < ${iso(to)}
          group by 1`),
      );
      const n = new Map(counts.map((c) => [c.fp, Number(c.n)]));
      out.issues = list
        .map((i) => ({
          id: i.id,
          type: i.error_type,
          message: i.message ? i.message.slice(0, 300) : null,
          count: n.get(i.fingerprint) ?? 0,
          status: i.status,
          firstSeen: Number(i.first),
          lastSeen: Number(i.last),
        }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 5);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------ series

/** The insight's metric from an hour before it started until half an hour after it ended. */
export async function insightSeries(ctx: Ctx, id: string, now = Date.now()): Promise<InsightSeries> {
  const r = await getRow(ctx, id);
  const d = (r.details ?? {}) as InsightDetails;
  const ev = r.evidence as Partial<InsightEvidence> | null;
  const from = r.startedAt.getTime() - HOUR;
  const end = r.active ? now : Math.min(now, (r.resolvedAt?.getTime() ?? r.lastSeenAt.getTime()) + 30 * MINUTE);
  const to = Math.max(end, r.startedAt.getTime() + 30 * MINUTE);
  const win = await statWindow(ctx, from, Math.min(to, now), { points: 90 });
  const step = win.step ?? MINUTE;
  const buckets = bucketList(win);
  const base = { from: win.from, to: win.to, step, metric: ev?.metric ?? r.title, unit: ((r.unit as InsightUnit) ?? 'count') as InsightUnit };
  const svc = r.service;

  const apmSeries = async (extra: ReturnType<typeof sql>, value: 'rate' | 'p95' | 'p99' | 'rps') => {
    const where = sql`${statsTable.service} = ${svc} and ${statsTable.env} = ${r.env ?? ''} and ${statsTable.resource} = ${r.resource ?? SERVICE_ROLLUP}${extra}`;
    const stats = await loadStats(ctx, win, where, {
      hist: value === 'p95' || value === 'p99' ? 'bucket' : 'none',
    });
    const cells = stats.cells.get('') ?? new Map();
    const hists = stats.hists.get('') ?? new Map();
    return buckets.map((t): Point => {
      const c = cells.get(t);
      if (!c || !c.hits) return [t, null];
      if (value === 'rate') return [t, round((c.errors / c.hits) * 100, 4)];
      if (value === 'rps') return [t, round(c.hits / (step / 1000), 4)];
      const h = hists.get(t);
      const q = h && h.size ? sketchQuantiles(h, [value === 'p95' ? 0.95 : 0.99], c.durMin, c.durMax)[0] : null;
      return [t, q === null || q === undefined ? null : round(q, 3)];
    });
  };
  const countSeries = (list: Array<{ b: number; n: number }>, scale = 1): Point[] => {
    const m = new Map(list.map((x) => [Number(x.b), Number(x.n)]));
    return buckets.map((t) => [t, round((m.get(t) ?? 0) * scale, 4)]);
  };
  const bucketOf = (col: Parameters<typeof eq>[0]) => sql`(floor(extract(epoch from ${col})::float8 * 1000 / ${step}::float8) * ${step}::float8)`;
  // Counts are reported per POINT_STEP (2 minutes), like the evidence.
  const perTwoMinutes = (2 * MINUTE) / step;

  if (!svc) return { ...base, points: [] };
  switch (r.kind) {
    case 'error_rate':
      return { ...base, unit: 'percent', points: await apmSeries(sql``, 'rate') };
    case 'latency':
      return { ...base, unit: 'ms', points: await apmSeries(sql``, d.variant === 'p99' ? 'p99' : 'p95') };
    case 'throughput':
      return { ...base, unit: 'rps', points: await apmSeries(sql``, 'rps') };
    case 'deployment': {
      if (!d.version) return { ...base, points: [] };
      const version = (v: string) => sql` and ${statsTable.version} = ${v}`;
      const latency = r.unit === 'ms';
      const value = latency ? 'p95' : 'rate';
      const points = await apmSeries(version(d.version), value);
      const compare = d.previousVersion ? { label: `${d.previousVersion} (previous)`, points: await apmSeries(version(d.previousVersion), value) } : undefined;
      return {
        ...base,
        metric: `${latency ? 'p95 latency' : 'Error rate'} of ${d.version}`,
        unit: latency ? 'ms' : 'percent',
        points,
        ...(compare ? { compare } : {}),
      };
    }
    case 'error_issue': {
      if (typeof d.fingerprint !== 'string') return { ...base, points: [] };
      const list = rows<{ b: number; n: number }>(
        await ctx.db.execute(sql`
          select ${bucketOf(errorStats.ts)} as b, sum(${errorStats.count})::float8 as n from ${errorStats}
          where ${errorStats.fingerprint} = ${d.fingerprint} and ${errorStats.ts} >= ${iso(win.from)} and ${errorStats.ts} < ${iso(win.to)} group by 1`),
      );
      return { ...base, unit: 'count', metric: 'Occurrences per 2 minutes', points: countSeries(list, perTwoMinutes) };
    }
    case 'log_errors':
    case 'log_pattern': {
      const cond =
        r.kind === 'log_pattern' && typeof d.fingerprint === 'string'
          ? sql`${logs.fingerprint} = ${d.fingerprint}`
          : sql`${logs.service} = ${svc} and coalesce(${logs.env}, '') = ${r.env ?? ''} and ${logs.status} in (${sql.join(
              ERROR_STATUSES.map((s) => sql`${s}`),
              sql`, `,
            )})`;
      const list = rows<{ b: number; n: number }>(
        await ctx.db.execute(sql`
          select ${bucketOf(logs.ts)} as b, count(*)::float8 as n from ${logs}
          where ${logs.ts} >= ${iso(win.from)} and ${logs.ts} < ${iso(win.to)} and ${cond} group by 1`),
      );
      return { ...base, unit: 'count', metric: r.kind === 'log_pattern' ? 'Matching logs per 2 minutes' : 'Error logs per 2 minutes', points: countSeries(list, perTwoMinutes) };
    }
    default:
      return { ...base, points: [] };
  }
}

// ------------------------------------------------------------------------------------------ actions

export interface ActingUser {
  id: string | null;
  name: string;
}

export async function insightAction(ctx: Ctx, id: string, action: InsightAction, user: ActingUser): Promise<Insight> {
  const r = await getRow(ctx, id);
  const now = new Date();
  let set: Partial<Row>;
  let message: string;
  if (action === 'resolve') {
    set = { status: 'resolved', resolvedAt: r.resolvedAt ?? now };
    message = `Resolved by ${user.name}`;
  } else if (action === 'dismiss') {
    set = { status: 'dismissed', resolvedAt: r.resolvedAt ?? now };
    message = `Dismissed by ${user.name}`;
  } else {
    if (!r.active) throw badRequest('This anomaly is over; it cannot be reopened');
    set = { status: 'open', resolvedAt: null };
    message = `Reopened by ${user.name}`;
  }
  if (r.status === set.status) return toInsight(r);
  const [row] = await ctx.db
    .update(insights)
    .set({ ...set, updatedAt: now, activity: withActivity(r.activity, { at: now.getTime(), type: action === 'reopen' ? 'reopened' : action === 'resolve' ? 'resolved' : 'dismissed', message, user: user.name }) })
    .where(eq(insights.id, id))
    .returning();
  return toInsight(row!);
}

export async function insightFeedback(ctx: Ctx, id: string, value: 'useful' | 'not_useful' | null, user: ActingUser): Promise<Insight> {
  const r = await getRow(ctx, id);
  const message = value === null ? `Feedback cleared by ${user.name}` : `Marked ${value === 'useful' ? 'useful' : 'not useful'} by ${user.name}`;
  const [row] = await ctx.db
    .update(insights)
    .set({ feedback: value, activity: withActivity(r.activity, { at: Date.now(), type: 'feedback', message, user: user.name }) })
    .where(eq(insights.id, id))
    .returning();
  return toInsight(row!);
}

/** Records an activity entry (e.g. "muted by …"). */
export async function addInsightActivity(ctx: Ctx, id: string, a: InsightActivity): Promise<void> {
  const r = await getRow(ctx, id);
  await ctx.db
    .update(insights)
    .set({ activity: withActivity(r.activity, a) })
    .where(eq(insights.id, id));
}

/** Pages the owner of an insight's service (or a chosen on-call service) now. */
export async function pageInsight(
  ctx: Ctx,
  id: string,
  opts: { oncallServiceId?: string | null; message?: string | null },
  user: ActingUser,
): Promise<{ alertId: number; created: boolean; serviceId: string; serviceName: string }> {
  const r = await getRow(ctx, id);
  let serviceId = opts.oncallServiceId ?? null;
  if (!serviceId && r.service) serviceId = (await getServiceDefinition(ctx, r.service))?.oncallServiceId ?? null;
  if (!serviceId) throw badRequest(`No on-call service owns ${r.service ?? 'this insight'}; choose one to page`);
  const [svc] = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(eq(services.id, serviceId));
  if (!svc) throw notFound('On-call service');
  const cause = [cardCause(r), opts.message?.trim() ? `Note from ${user.name}: ${opts.message.trim()}` : null].filter(Boolean).join('\n\n') || null;
  const actor: Actor = { userId: user.id, via: 'insights', name: user.name };
  const { alertId, created } = await raiseInsightAlert(ctx, r, { serviceId, cause, reason: 'manual' }, actor);
  await ctx.db
    .update(insights)
    .set({
      alertId,
      activity: withActivity(r.activity, { at: Date.now(), type: 'paged', message: `${user.name} paged ${svc.name} (alert #${alertId})`, user: user.name }),
    })
    .where(eq(insights.id, id));
  return { alertId, created, serviceId, serviceName: svc.name };
}
