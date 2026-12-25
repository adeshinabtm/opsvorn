// Investigations: given an alert or incident, gather what changed, the errors and log patterns, failing
// requests and what they have in common, upstream/downstream health, anomalies and similar past
// incidents; rank hypotheses for the cause; optionally post them as a note.
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { hasRole, type AuthUser } from '../auth';
import { audit } from '../api/helpers';
import { aiInvestigations, alerts, users } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { addNote } from '../engine/incident-activity';
import { keyOf } from '../engine/incident-core';
import { loadVisible, type Viewer } from '../engine/incidents';
import type { Ctx } from '../engine/context';
import { badRequest, errorMessage, forbidden, notFound } from '../lib/util';
import {
  confidenceOf,
  type AiCitation,
  type AiEvidence,
  type AiHypothesis,
  type AiInvestigation,
  type AiInvestigationFindings,
  type AiSettings,
  type AiToolCall,
} from '../shared/assistant';
import { providerRefOf } from './chat';
import { extractJson, modelClient, ProviderError } from './providers';
import { getAiSettings, markProviderUsed, resolveProvider, type ResolvedProvider } from './settings';
import { absoluteUrl, clip, clipSentences, clipWords, endSentence, fmtPct, fmtTime, HOUR, insightCause, lowerFirst, MINUTE, plural, urls, type ToolCtx } from './tool-kit';
import { CitationBook, execTool, finishTool, type ToolExec } from './tools';
import { costOf, recordUsage } from './usage';

export type InvestigationRow = typeof aiInvestigations.$inferSelect;

/** Acts for automatic investigations: a viewer that is not a member of any private incident. */
export const AI_SYSTEM_USER: AuthUser = { id: '00000000-0000-0000-0000-000000000000', email: 'ai@opsvorn.com', name: 'Opsvorn AI', role: 'viewer', timezone: 'UTC', via: 'api_key' };

interface Target {
  type: 'alert' | 'incident';
  ref: string;
  title: string;
  url: string;
  start: number;
  end: number | null;
  services: string[];
  text: string;
  tags: string[];
  monitors: AiInvestigationFindings['monitors'];
  incidentRowId?: string;
}

// ------------------------------------------------------------------------------------------ serialization

export function toInvestigation(r: InvestigationRow, createdBy: { id: string; name: string } | null = null, light = false): AiInvestigation {
  return {
    id: r.id,
    targetType: r.targetType === 'incident' ? 'incident' : 'alert',
    targetRef: r.targetRef,
    targetTitle: r.targetTitle,
    targetUrl: r.targetType === 'incident' ? urls.incident(r.targetRef) : urls.alert(Number(r.targetRef)),
    status: r.status as AiInvestigation['status'],
    trigger: r.trigger === 'auto' ? 'auto' : 'manual',
    summary: r.summary,
    hypotheses: r.hypotheses as unknown as AiHypothesis[],
    steps: light ? [] : (r.steps as unknown as AiToolCall[]),
    citations: light ? [] : (r.citations as unknown as AiCitation[]),
    findings: light || !r.findings || !Object.keys(r.findings).length ? null : (r.findings as unknown as AiInvestigationFindings),
    provider: providerRefOf(r.providerName, r.providerKind, r.model),
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    error: r.error,
    postedAt: r.postedAt?.getTime() ?? null,
    createdBy,
    createdAt: r.createdAt.getTime(),
    finishedAt: r.finishedAt?.getTime() ?? null,
  };
}

async function withCreator(ctx: Ctx, list: InvestigationRow[], light: boolean): Promise<AiInvestigation[]> {
  const ids = [...new Set(list.map((r) => r.createdBy).filter((x): x is string => Boolean(x)))];
  const names = ids.length ? new Map((await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))).map((u) => [u.id, u.name])) : new Map<string, string>();
  return list.map((r) => toInvestigation(r, r.createdBy ? { id: r.createdBy, name: names.get(r.createdBy) ?? 'Unknown user' } : null, light));
}

const viewerOf = (u: AuthUser): Viewer => ({ id: u.id, role: u.role });

/** Hides investigations of private incidents the viewer cannot see. */
async function visible(ctx: Ctx, viewer: AuthUser, list: InvestigationRow[]): Promise<InvestigationRow[]> {
  const cache = new Map<string, boolean>();
  const out: InvestigationRow[] = [];
  for (const r of list) {
    if (r.targetType !== 'incident') {
      out.push(r);
      continue;
    }
    if (!cache.has(r.targetRef)) {
      cache.set(
        r.targetRef,
        await loadVisible(ctx, r.targetRef, viewerOf(viewer)).then(
          () => true,
          () => false,
        ),
      );
    }
    if (cache.get(r.targetRef)) out.push(r);
  }
  return out;
}

export async function listInvestigations(ctx: Ctx, viewer: AuthUser, f: { targetType?: string; ref?: string; limit?: number } = {}): Promise<AiInvestigation[]> {
  const conds = [];
  if (f.targetType === 'alert' || f.targetType === 'incident') conds.push(eq(aiInvestigations.targetType, f.targetType));
  if (f.ref) conds.push(eq(aiInvestigations.targetRef, f.ref.toUpperCase().startsWith('INC') ? f.ref.toUpperCase() : f.ref));
  const list = await ctx.db
    .select()
    .from(aiInvestigations)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(aiInvestigations.createdAt))
    .limit(Math.min(100, Math.max(1, f.limit ?? 30)));
  return withCreator(ctx, await visible(ctx, viewer, list), true);
}

export async function getInvestigation(ctx: Ctx, viewer: AuthUser, id: string): Promise<AiInvestigation> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Investigation');
  const [row] = await ctx.db.select().from(aiInvestigations).where(eq(aiInvestigations.id, id));
  if (!row || !(await visible(ctx, viewer, [row])).length) throw notFound('Investigation');
  return (await withCreator(ctx, [row], false))[0]!;
}

// ------------------------------------------------------------------------------------------ target

async function resolveTarget(tc: ToolCtx, book: CitationBook, steps: AiToolCall[], type: 'alert' | 'incident', ref: string): Promise<Target> {
  if (type === 'alert') {
    const id = Number(String(ref).replace(/^#/, ''));
    if (!Number.isInteger(id) || id <= 0) throw badRequest('Invalid alert id');
    const ex = await execTool(tc, 'get_alert', { id }, { writes: 'deny' });
    if (!ex.output) throw notFound('Alert');
    steps.push(finishTool(ex, book, { redact: false }).call);
    const d = ex.output.data as {
      id: number;
      summary: string;
      details: string;
      telemetryServices: string[];
      createdAt: string;
      resolvedAt: string | null;
      meta: Record<string, unknown> | null;
      monitor: { id: string; name: string; type: string; status: string; lastMessage: string | null } | null;
    };
    const tags = Object.entries(d.meta ?? {})
      .filter(([, v]) => typeof v === 'string')
      .map(([k, v]) => `${k}:${String(v)}`);
    return {
      type,
      ref: String(d.id),
      title: `Alert #${d.id}: ${clip(d.summary, 160)}`,
      url: urls.alert(d.id),
      start: Date.parse(d.createdAt),
      end: d.resolvedAt ? Date.parse(d.resolvedAt) : null,
      services: d.telemetryServices.slice(0, 2),
      text: `${d.summary}\n${d.details ?? ''}`,
      tags,
      monitors: d.monitor ? [{ id: d.monitor.id, name: d.monitor.name, type: d.monitor.type, status: d.monitor.status, message: d.monitor.lastMessage, url: urls.monitor(d.monitor.id) }] : [],
    };
  }
  let row;
  try {
    row = await loadVisible(tc.ctx, ref, viewerOf(tc.user));
  } catch {
    throw notFound('Incident');
  }
  const ex = await execTool(tc, 'get_incident', { ref: keyOf(row) }, { writes: 'deny' });
  if (!ex.output) throw notFound('Incident');
  steps.push(finishTool(ex, book, { redact: false }).call);
  const d = ex.output.data as {
    key: string;
    title: string;
    telemetryServices: string[];
    tags: string[];
    summary: string;
    monitors: Array<{ id: string; name: string; type: string; status: string }>;
  };
  return {
    type,
    ref: d.key,
    title: `${d.key}: ${clip(d.title, 160)}`,
    url: urls.incident(d.key),
    start: (row.impactStartedAt ?? row.detectedAt ?? row.createdAt).getTime(),
    end: row.resolvedAt?.getTime() ?? null,
    services: d.telemetryServices.slice(0, 2),
    text: `${d.title}\n${d.summary ?? ''}`,
    tags: d.tags ?? [],
    monitors: d.monitors.slice(0, 5).map((m) => ({ id: m.id, name: m.name, type: m.type, status: m.status, message: null, url: urls.monitor(m.id) })),
    incidentRowId: row.id,
  };
}

// ------------------------------------------------------------------------------------------ findings

interface Gathered {
  findings: AiInvestigationFindings;
  /** Citation refs per finding url, for evidence markers. */
  refOf: (url: string) => number | undefined;
  /** Error messages of failing traces and log lines (dependency matching). */
  errorText: string;
}

type ChangeData = Array<{ ts: string; kind: string; title: string; service: string | null; version: string | null; author: string | null }>;
type LogData = { total: number; patterns: Array<{ template: string; count: number; services: string[]; firstSeen: string | number }>; logs: Array<{ message: string }> };
type TraceData = Array<{ traceId: string; service: string; resource: string; status: string; statusMessage: string | null; httpStatus: number | null; version: string | null }>;
type ServiceData = { dependencies?: { downstream: DepData[]; upstream: DepData[] } };
type DepData = { name: string; type: string; calls: number; errorRate: number; avgMs: number | null };
type AnalysisData = { dimensions: Array<{ field: string; label: string; score: number; values: Array<{ value: string; selectionPct: number; baselinePct: number; diff: number }> }> };
type InsightData = Array<{ id: string; kind: string; severity: string; title: string; service: string | null; startedAt: string; cause: string | null }>;
type SimilarData = Array<{ key: string; title: string; similarity: number; rootCause: string | null; summary: string | null; createdAt: string; durationMs: number | null }>;

async function gather(tc: ToolCtx, target: Target, book: CitationBook, steps: AiToolCall[]): Promise<Gathered> {
  const to = Math.min(tc.now, target.end ? target.end + 15 * MINUTE : tc.now, target.start + 5 * HOUR);
  const from = target.start - HOUR;
  const win = { from: new Date(from).toISOString(), to: new Date(Math.max(to, target.start + 5 * MINUTE)).toISOString() };
  const r = { from: Date.parse(win.from), to: Date.parse(win.to) };
  // Dependency health covers only the incident itself: the hour before would dilute a dependency that broke when it began.
  const during = { from: new Date(target.start - 5 * MINUTE).toISOString(), to: win.to };
  const plan: Array<{ key: string; service: string | null; name: string; args: Record<string, unknown> }> = [];
  plan.push({ key: 'changes', service: null, name: 'get_change_events', args: { ...win, limit: 20 } });
  for (const s of target.services) {
    const errQ = `service:${/^[\w.-]+$/.test(s) ? s : JSON.stringify(s)} status:error`;
    plan.push({ key: 'logs', service: s, name: 'search_logs', args: { query: errQ, limit: 10, ...win } });
    plan.push({ key: 'traces', service: s, name: 'find_traces', args: { service: s, errors: true, limit: 15, ...win } });
    plan.push({ key: 'service', service: s, name: 'get_service', args: { name: s, ...during } });
    plan.push({ key: 'analysis', service: s, name: 'run_insights_analysis', args: { query: errQ, ...win } });
  }
  if (!target.services.length) plan.push({ key: 'logs', service: null, name: 'search_logs', args: { query: 'status:error', limit: 10, ...win } });
  plan.push({ key: 'insights', service: null, name: 'get_insights', args: { activeOnly: false, ...win, ...(target.services[0] ? { service: target.services[0] } : {}) } });
  plan.push({ key: 'similar', service: null, name: 'find_similar_incidents', args: target.type === 'incident' ? { ref: target.ref, limit: 5 } : { text: clip(target.text, 900), limit: 5 } });
  if (!target.monitors.length) plan.push({ key: 'monitors', service: null, name: 'list_monitors', args: { status: 'problems', limit: 10 } });

  const execs: ToolExec[] = await Promise.all(plan.map((p) => execTool(tc, p.name, p.args, { writes: 'deny' })));
  const f: AiInvestigationFindings = {
    window: r,
    services: target.services,
    changes: [],
    errors: [],
    traces: [],
    dependencies: [],
    dimensions: [],
    anomalies: [],
    monitors: [...target.monitors],
    similar: [],
  };
  const errorText: string[] = [];
  execs.forEach((ex, i) => {
    steps.push(finishTool(ex, book, { redact: false }).call);
    const p = plan[i]!;
    const out = ex.output;
    if (!out) return;
    if (p.key === 'changes') {
      for (const e of (out.data as ChangeData).slice(0, 15)) {
        const ts = Date.parse(e.ts);
        f.changes.push({
          ts,
          title: e.version && !e.title.includes(e.version) ? `${e.title} (${e.version})` : e.title,
          service: e.service,
          kind: e.kind,
          url: urls.events({ service: e.service, kind: e.kind }, r),
          minutesBefore: Math.round((target.start - ts) / MINUTE),
        });
      }
    } else if (p.key === 'logs') {
      const d = out.data as LogData;
      const q = String(p.args.query);
      for (const pt of d.patterns.slice(0, 5)) {
        f.errors.push({ pattern: pt.template, count: pt.count, service: p.service ?? pt.services[0] ?? null, firstSeen: pt.firstSeen ? new Date(pt.firstSeen).getTime() : null, url: urls.patterns(q, r) });
        errorText.push(pt.template);
      }
      for (const l of d.logs.slice(0, 10)) errorText.push(l.message);
    } else if (p.key === 'traces') {
      const d = out.data as TraceData;
      const byResource = new Map<string, number>();
      for (const t of d) {
        byResource.set(t.resource, (byResource.get(t.resource) ?? 0) + 1);
        if (t.statusMessage) errorText.push(t.statusMessage);
      }
      for (const [resource, n] of [...byResource].sort((a, b) => b[1] - a[1]).slice(0, 3)) {
        const q = `service:${p.service} resource_name:${JSON.stringify(resource)} status:error`;
        f.traces.push({ service: p.service!, resource, errors: n, share: d.length ? n / d.length : 0, url: urls.traces(q, r) });
      }
    } else if (p.key === 'service') {
      const deps = (out.data as ServiceData).dependencies;
      const own = new Set(target.services.map((s) => s.toLowerCase()));
      for (const d of deps?.downstream ?? []) if (d.calls > 0) f.dependencies.push({ name: d.name, direction: 'downstream', errorRate: d.errorRate, calls: d.calls, url: urls.serviceMap(), via: [p.service!] });
      // A caller that is itself investigated already lists this edge as its downstream.
      for (const d of deps?.upstream ?? [])
        if (d.calls > 0 && !own.has(d.name.toLowerCase())) f.dependencies.push({ name: d.name, direction: 'upstream', errorRate: d.errorRate, calls: d.calls, url: urls.serviceMap(), via: [p.service!] });
    } else if (p.key === 'analysis') {
      for (const d of (out.data as AnalysisData).dimensions.slice(0, 4)) {
        const v = [...d.values].sort((a, b) => b.diff - a.diff)[0];
        if (!v || v.diff < 15) continue;
        f.dimensions.push({ service: p.service!, label: d.label, value: v.value, selectionPct: v.selectionPct, baselinePct: v.baselinePct, url: urls.traces(String(p.args.query), r, { analyze: '1' }) });
      }
    } else if (p.key === 'insights') {
      for (const s of (out.data as InsightData).slice(0, 6)) f.anomalies.push({ title: s.title, severity: s.severity, service: s.service, cause: s.cause, url: urls.insight(s.id) });
    } else if (p.key === 'similar') {
      for (const s of (out.data as SimilarData).slice(0, 5))
        f.similar.push({ ref: s.key, title: s.title, url: urls.incident(s.key), similarity: s.similarity, resolution: s.rootCause || null, when: Date.parse(s.createdAt) });
    } else if (p.key === 'monitors') {
      for (const m of (out.data as Array<{ id: string; name: string; type: string; status: string; lastMessage: string | null }>).slice(0, 5))
        f.monitors.push({ id: m.id, name: m.name, type: m.type, status: m.status, message: m.lastMessage, url: urls.monitor(m.id) });
    }
  });
  f.dependencies = mergeDependencies(f.dependencies);
  const refByUrl = new Map<string, number>();
  for (const c of book.list) if (!refByUrl.has(c.url)) refByUrl.set(c.url, c.ref);
  return { findings: f, refOf: (url) => refByUrl.get(url), errorText: errorText.join('\n').toLowerCase() };
}

/** Several target services can share a dependency (two services on one database): one row each, failing ones first. */
function mergeDependencies(deps: AiInvestigationFindings['dependencies']): AiInvestigationFindings['dependencies'] {
  const byKey = new Map<string, AiInvestigationFindings['dependencies'][number] & { failed: number }>();
  for (const d of deps) {
    const key = `${d.direction}:${d.name}`;
    const failed = (d.errorRate / 100) * d.calls;
    const prev = byKey.get(key);
    if (!prev) byKey.set(key, { ...d, via: [...(d.via ?? [])], failed });
    else {
      prev.calls += d.calls;
      prev.failed += failed;
      prev.errorRate = prev.calls ? (prev.failed / prev.calls) * 100 : 0;
      for (const v of d.via ?? []) if (!prev.via!.includes(v)) prev.via!.push(v);
    }
  }
  return [...byKey.values()]
    .map(({ failed: _failed, ...d }) => d)
    .sort((a, b) => b.errorRate - a.errorRate || b.calls - a.calls);
}

// ------------------------------------------------------------------------------------------ hypotheses

const pct = (n: number) => fmtPct(n, n >= 10 ? 0 : 1);
const words = (name: string) => {
  const ws = name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !['http', 'https', 'service', 'prod', 'internal'].includes(w));
  // "payments" should also match "payment failed" (but "redis" must not become "redi").
  return [...ws, ...ws.filter((w) => w.length > 4 && /[^siu]s$/.test(w)).map((w) => w.slice(0, -1))];
};
/** Whether lower-cased text mentions a service or dependency by name. */
const mentions = (name: string) => {
  const ws = words(name);
  return (text: string) => ws.some((w) => text.includes(w)) || text.includes(name.toLowerCase());
};
const possessive = (name: string) => (name.endsWith('s') ? `${name}'` : `${name}'s`);
const listOf = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
/** Error types and status codes are over-represented in failing requests by definition, so they never explain a failure. */
const ERROR_DESCRIPTOR = /\b(error|exception|status|fault)\b|status_code|status\.code/i;
/** The first clause of a root cause ("Stripe API degradation in us-east-1 (Stripe incident #8841)"). */
const firstClause = (s: string, n: number) => {
  const m = /^(.{12,}?)(?::\s|;\s|\.\s|\s[—–-]\s)/.exec(s);
  return clipWords(m && m[1]!.length <= n ? m[1]! : s, n);
};

/** Rule-based ranking: every hypothesis is backed by links to the data behind it. */
export function rankHypotheses(target: Target, g: Gathered, tz: string): AiHypothesis[] {
  const f = g.findings;
  const svc = new Set(target.services.map((s) => s.toLowerCase()));
  const out: AiHypothesis[] = [];
  const ev = (label: string, url: string): AiEvidence => ({ label, url, ref: g.refOf(url) });
  const kindWord = target.type === 'alert' ? 'the alert fired' : 'the incident started';
  const firstErr = f.errors.find((e) => e.firstSeen !== null && e.firstSeen >= f.window.from + 10 * MINUTE);

  // Deployments, config changes and feature flags shortly before the start.
  const changes = f.changes.filter((c) => c.minutesBefore >= -5 && c.minutesBefore <= 60 && ['deployment', 'config', 'feature_flag', 'infrastructure'].includes(c.kind));
  const scoredChanges = changes
    .map((c) => {
      let score = c.kind === 'deployment' ? 0.45 : 0.35;
      const own = c.service ? svc.has(c.service.toLowerCase()) : false;
      if (own) score += 0.15;
      if (c.minutesBefore <= 20) score += 0.1;
      const version = /\b(v?\d+\.\d+(?:\.\d+)?[\w.-]*)\b/.exec(c.title)?.[1];
      const dim = f.dimensions.find((d) => /version/i.test(d.label) && version && d.value.replace(/^v/, '') === version.replace(/^v/, ''));
      if (dim) score += 0.2;
      if (firstErr && firstErr.firstSeen! >= c.ts) score += 0.05;
      return { c, score: Math.min(0.95, score), dim, own };
    })
    .sort((a, b) => b.score - a.score);
  for (const { c, score, dim, own } of scoredChanges.slice(0, 2)) {
    const when = c.minutesBefore >= 0 ? `${plural(c.minutesBefore, 'minute')} before ${kindWord}` : `${plural(-c.minutesBefore, 'minute')} after ${kindWord}`;
    const evidence = [ev(`${c.kind === 'deployment' ? 'Deployment' : 'Change'}: ${clipWords(c.title, 80)} at ${fmtTime(c.ts, tz)}`, c.url)];
    if (dim) evidence.push(ev(`${dim.label} ${dim.value} is ${pct(dim.selectionPct)} of failing requests vs ${pct(dim.baselinePct)} overall`, dim.url));
    if (firstErr && firstErr.firstSeen! >= c.ts) evidence.push(ev(`New error "${clipWords(firstErr.pattern, 70)}" first seen at ${fmtTime(firstErr.firstSeen!, tz)}`, firstErr.url));
    out.push({
      title: `${c.kind === 'deployment' ? 'Deployment' : c.kind === 'feature_flag' ? 'Feature flag change' : 'Change'} ${clipWords(c.title, 70)} ${when}`,
      score,
      confidence: confidenceOf(score),
      category: c.kind === 'deployment' ? 'deploy' : 'config',
      explanation: `${c.service && own ? `${c.service} itself changed` : `${c.service ?? 'Something'} changed`} ${when}.${dim ? ` Failing requests are concentrated on ${dim.label.toLowerCase()} ${dim.value}, which points at this change.` : ''} Compare the change with the error onset and roll it back if the timing matches.`,
      evidence,
    });
  }

  // Failing dependencies.
  const deps = f.dependencies.filter((d) => d.direction === 'downstream' && d.calls >= 5 && d.errorRate >= 5).sort((a, b) => b.errorRate - a.errorRate);
  for (const d of deps.slice(0, 2)) {
    const hit = mentions(d.name);
    // A dependency that itself calls a failing dependency is probably passing that failure on.
    const deeper = deps.find((x) => x !== d && x.via?.some((v) => v.toLowerCase() === d.name.toLowerCase()));
    const hitDeeper = deeper ? mentions(deeper.name) : () => false;
    let score = 0.45 + Math.min(0.3, d.errorRate / 200);
    const mentioned = hit(g.errorText);
    if (mentioned) score += 0.15;
    if (target.tags.some((t) => hit(t.toLowerCase()))) score += 0.05;
    // A past incident caused by the same dependency corroborates it, and so does an anomaly Insights attribute to it,
    // unless they also name the deeper failing dependency (then they are about that one).
    const blames = (text: string) => hit(text) && !hitDeeper(text);
    const before = f.similar.find((x) => x.resolution && x.similarity >= 0.2 && blames(x.resolution.toLowerCase()));
    if (before) score += 0.1;
    const flagged = f.anomalies.find((a) => a.cause && blames(insightCause(a.cause).toLowerCase()));
    if (flagged) score += 0.1;
    if (deeper) score -= 0.2;
    score = Math.min(0.95, score);
    const errMention = f.errors.find((e) => hit(e.pattern.toLowerCase()));
    const evidence = [ev(`${d.name}: ${pct(d.errorRate)} of ${d.calls} calls fail`, d.url)];
    if (errMention) evidence.push(ev(`${errMention.count}× "${clipWords(errMention.pattern, 70)}"`, errMention.url));
    const tr = f.traces.find((t) => d.via?.includes(t.service)) ?? f.traces[0];
    if (tr) evidence.push(ev(`Failing requests: ${tr.service} ${clipWords(tr.resource, 50)}`, tr.url));
    if (flagged) evidence.push(ev(`Insight: ${clipWords(flagged.title, 50)} (likely cause: ${clipWords(insightCause(flagged.cause!), 50)})`, flagged.url));
    if (before) evidence.push(ev(`${before.ref}: ${firstClause(before.resolution!, 70)}`, before.url));
    const callers = d.via?.length ? d.via : target.services.slice(0, 1);
    out.push({
      title: `Dependency ${d.name} is failing (${pct(d.errorRate)} of calls)`,
      score,
      confidence: confidenceOf(score),
      category: 'dependency',
      explanation: [
        `${callers.length ? `${listOf(callers)} ${callers.length > 1 ? 'call' : 'calls'}` : 'The service calls'} ${d.name}, and ${pct(d.errorRate)} of those calls have failed ${target.end ? (target.type === 'alert' ? 'while the alert was open' : 'during the incident') : `since ${kindWord}`}.`,
        deeper ? `${d.name} in turn calls ${deeper.name}, which fails ${pct(deeper.errorRate)} of calls, so it may only be passing that failure on.` : '',
        mentioned ? `The errors in logs and traces mention ${d.name}.` : '',
        flagged ? `Insights flagged "${flagged.title}" and named the likely cause: ${endSentence(insightCause(flagged.cause!))}` : '',
        before ? `${before.ref} had the same cause.` : '',
        `Check ${possessive(d.name)} status and consider failing over, retrying with backoff or shedding that traffic.`,
      ]
        .filter(Boolean)
        .join(' '),
      evidence,
    });
  }

  // The dominant error pattern (when it is not already explained by a dependency).
  const topErr = [...f.errors].sort((a, b) => b.count - a.count)[0];
  if (topErr && topErr.count >= 3 && !out.some((h) => h.category === 'dependency' && h.evidence.some((e) => e.url === topErr.url && e.label.includes(clipWords(topErr.pattern, 70))))) {
    const isNew = topErr.firstSeen !== null && topErr.firstSeen >= f.window.from + 10 * MINUTE;
    const total = f.errors.filter((e) => e.service === topErr.service).reduce((s, e) => s + e.count, 0) || topErr.count;
    const score = Math.min(0.8, 0.3 + (isNew ? 0.15 : 0) + (topErr.count / total >= 0.5 ? 0.1 : 0));
    out.push({
      title: `${isNew ? 'New error' : 'Errors'} in ${topErr.service ?? 'logs'}: "${clipWords(topErr.pattern, 80)}"`,
      score,
      confidence: confidenceOf(score),
      category: 'errors',
      explanation: `${topErr.count} error logs match this pattern${isNew && topErr.firstSeen ? `, first seen at ${fmtTime(topErr.firstSeen, tz)}` : ''} (${Math.round((topErr.count / total) * 100)}% of the errors). Start from a sample trace of these errors.`,
      evidence: [ev(`${topErr.count}× "${clipWords(topErr.pattern, 70)}"`, topErr.url), ...(f.traces[0] ? [ev(`Failing requests: ${f.traces[0].service} ${clipWords(f.traces[0].resource, 50)}`, f.traces[0].url)] : [])],
    });
  }

  // Attributes shared by failing requests (other than an already-explained version).
  const telling = f.dimensions.filter((x) => !ERROR_DESCRIPTOR.test(x.label) && !out.some((h) => h.category === 'deploy' && h.evidence.some((e) => e.url === x.url)));
  for (const d of telling.slice(0, 1)) {
    const diff = d.selectionPct - d.baselinePct;
    if (diff < 25) continue;
    const score = Math.min(0.75, 0.3 + diff / 200);
    out.push({
      title: `Failures concentrate on ${d.label.toLowerCase()} ${d.value}`,
      score,
      confidence: confidenceOf(score),
      category: 'dimension',
      explanation: `${pct(d.selectionPct)} of failing ${d.service} requests have ${d.label.toLowerCase()} ${d.value}, against ${pct(d.baselinePct)} of all requests. Look at what is special about ${d.value}.`,
      evidence: [ev(`${d.label} ${d.value}: ${pct(d.selectionPct)} vs ${pct(d.baselinePct)}`, d.url)],
    });
  }

  // Detected anomalies, unless a dependency hypothesis already cites them.
  const cited = new Set(out.flatMap((h) => h.evidence.map((e) => e.url)));
  for (const a of f.anomalies.filter((x) => (x.severity === 'critical' || x.severity === 'high' || x.cause) && !cited.has(x.url)).slice(0, 1)) {
    const cause = a.cause ? insightCause(a.cause) : null;
    const score = Math.min(0.7, 0.25 + (a.severity === 'critical' ? 0.2 : a.severity === 'high' ? 0.1 : 0) + (cause ? 0.15 : 0));
    const where = a.service && !a.title.toLowerCase().includes(a.service.toLowerCase()) ? ` on ${a.service}` : '';
    out.push({
      title: cause ? `${clipWords(a.title, 60)} (likely cause: ${clipWords(cause, 60)})` : clipWords(a.title, 100),
      score,
      confidence: confidenceOf(score),
      category: 'anomaly',
      explanation: `Insights detected "${a.title}"${where}${cause ? ` and named the likely cause: ${endSentence(cause)}` : '.'}`,
      evidence: [ev(`Insight: ${clipWords(a.title, 80)}`, a.url)],
    });
  }

  // Failing monitors.
  const down = f.monitors.filter((m) => m.status === 'down' || m.status === 'degraded');
  if (down.length && out.length < 3) {
    const m = down[0]!;
    const score = 0.3;
    out.push({
      title: `Monitor "${clipWords(m.name, 60)}" is ${m.status}${m.message ? `: ${clipWords(m.message, 60)}` : ''}`,
      score,
      confidence: confidenceOf(score),
      category: 'availability',
      explanation: `${m.type} monitor "${m.name}" reports ${m.status}${m.message ? ` (${m.message})` : ''}. The failing check describes the user-facing symptom.`,
      evidence: down.slice(0, 3).map((x) => ev(`Monitor ${x.name}: ${x.status}`, x.url)),
    });
  }

  // A similar past incident with a known root cause.
  const sim = f.similar.find((s) => s.resolution && s.similarity >= 0.2);
  if (sim?.resolution) {
    const score = Math.min(0.65, 0.2 + sim.similarity * 0.5);
    out.push({
      title: `Same pattern as ${sim.ref}: ${firstClause(sim.resolution, 80)}`,
      score,
      confidence: confidenceOf(score),
      category: 'similar',
      explanation: `${sim.ref} "${clipWords(sim.title, 80)}" (${Math.round(sim.similarity * 100)}% similar, ${fmtTime(sim.when, tz, true)}) was caused by: ${endSentence(clipSentences(sim.resolution, 480))} Check whether the same fix applies.`,
      evidence: [ev(`${sim.ref}: ${clipWords(sim.title, 70)}`, sim.url)],
    });
  }

  const seen = new Set<string>();
  return out
    .sort((a, b) => b.score - a.score)
    .filter((h) => (seen.has(h.title) ? false : (seen.add(h.title), true)))
    .slice(0, 5)
    .map((h) => ({ ...h, score: Math.round(h.score * 100) / 100 }));
}

function summarize(target: Target, f: AiInvestigationFindings, hyps: AiHypothesis[]): string {
  const looked = [
    plural(f.changes.length, 'change'),
    plural(f.errors.length, 'error pattern'),
    plural(f.traces.length, 'failing endpoint'),
    plural(f.dependencies.length, 'dependency', 'dependencies'),
    plural(f.anomalies.length, 'anomaly', 'anomalies'),
    plural(f.similar.length, 'similar incident'),
  ].join(', ');
  const top = hyps[0];
  if (!top) return `No strong signal for ${target.title}. Looked at ${looked}${target.services.length ? ` around ${target.services.join(', ')}` : ''}.`;
  const rest = hyps.slice(1, 3).map((h) => lowerFirst(h.title));
  return `Most likely, with ${top.confidence} confidence: ${endSentence(lowerFirst(top.title))}${rest.length ? ` Also consider: ${endSentence(rest.join('; '))}` : ''} Looked at ${looked}.`;
}

// ------------------------------------------------------------------------------------------ refinement by a real model

interface Refined {
  summary?: string;
  hypotheses?: Array<{ basedOn?: number | null; title?: string; explanation?: string; confidence?: number; category?: string }>;
}

async function refine(p: ResolvedProvider, target: Target, g: Gathered, hyps: AiHypothesis[], signal?: AbortSignal) {
  const client = modelClient(p);
  const f = g.findings;
  const facts = {
    target: { title: target.title, services: target.services, startedAt: new Date(target.start).toISOString(), tags: target.tags },
    changes: f.changes.slice(0, 10).map((c) => ({ at: new Date(c.ts).toISOString(), kind: c.kind, title: c.title, service: c.service, minutesBefore: c.minutesBefore })),
    errorPatterns: f.errors.slice(0, 8).map((e) => ({ pattern: clip(e.pattern, 200), count: e.count, service: e.service })),
    failingEndpoints: f.traces.slice(0, 6),
    dependencies: f.dependencies.slice(0, 10).map((d) => ({ name: d.name, direction: d.direction, via: d.via, errorRate: d.errorRate, calls: d.calls })),
    dimensions: f.dimensions.slice(0, 6),
    anomalies: f.anomalies.slice(0, 6),
    similarIncidents: f.similar.slice(0, 5).map((s) => ({ ref: s.ref, title: s.title, similarity: s.similarity, rootCause: s.resolution })),
    candidates: hyps.map((h, i) => ({ index: i, title: h.title, category: h.category, score: h.score, explanation: h.explanation })),
  };
  const res = await client.complete({
    json: true,
    maxTokens: 1500,
    signal,
    messages: [
      {
        role: 'system',
        content:
          'You are a senior SRE doing root-cause analysis. Using ONLY the findings given, rank up to 5 hypotheses for what caused the problem. Prefer refining the numbered candidates (set basedOn to the candidate index so its evidence links are kept); add a new hypothesis only when the findings clearly support it (basedOn null). Reply with JSON only: {"summary": "two sentences", "hypotheses": [{"basedOn": 0, "title": "short", "explanation": "2-3 sentences citing the numbers", "confidence": 0.0-1.0, "category": "deploy|config|dependency|errors|dimension|anomaly|availability|similar"}]}',
      },
      { role: 'user', content: JSON.stringify(facts) },
    ],
  });
  const parsed = extractJson<Refined>(res.text);
  let out = hyps;
  let summary: string | null = null;
  if (parsed?.hypotheses?.length) {
    const next: AiHypothesis[] = [];
    for (const h of parsed.hypotheses.slice(0, 5)) {
      const base = typeof h.basedOn === 'number' ? hyps[h.basedOn] : undefined;
      const title = clip(h.title?.trim() || base?.title || '', 160);
      if (!title) continue;
      const score = Math.max(0, Math.min(1, typeof h.confidence === 'number' ? h.confidence : (base?.score ?? 0.3)));
      next.push({
        title,
        score: Math.round(score * 100) / 100,
        confidence: confidenceOf(score),
        category: h.category || base?.category || 'other',
        explanation: clip(h.explanation?.trim() || base?.explanation || '', 1200),
        evidence: base?.evidence ?? [],
      });
    }
    if (next.length) out = next.sort((a, b) => b.score - a.score);
  }
  if (parsed?.summary?.trim()) summary = clip(parsed.summary.trim(), 1000);
  return { hypotheses: out, summary, tokensIn: res.tokensIn, tokensOut: res.tokensOut };
}

// ------------------------------------------------------------------------------------------ run

export interface StartOptions {
  trigger?: 'manual' | 'auto';
  providerId?: string | null;
  settings?: AiSettings;
  /** Post the result as a note when done (automatic investigations). */
  post?: boolean;
}

/** Creates the investigation row and runs it in the background; `done` settles when it finishes. */
export async function startInvestigation(
  ctx: Ctx,
  user: AuthUser,
  type: 'alert' | 'incident',
  ref: string,
  opts: StartOptions = {},
): Promise<{ investigation: AiInvestigation; done: Promise<AiInvestigation> }> {
  const settings = opts.settings ?? (await getAiSettings(ctx));
  if (!settings.enabled) throw forbidden('The AI assistant is turned off');
  const provider = await resolveProvider(ctx, 'investigations', opts.providerId, settings);
  const tc: ToolCtx = { ctx, user, now: Date.now(), context: {}, via: 'investigation' };
  const book = new CitationBook();
  const steps: AiToolCall[] = [];
  const target = await resolveTarget(tc, book, steps, type, ref);

  const [running] = await ctx.db
    .select()
    .from(aiInvestigations)
    .where(
      and(
        eq(aiInvestigations.targetType, type),
        eq(aiInvestigations.targetRef, target.ref),
        eq(aiInvestigations.status, 'running'),
        gte(aiInvestigations.createdAt, new Date(Date.now() - 5 * MINUTE)),
      ),
    )
    .limit(1);
  if (running) {
    const inv = (await withCreator(ctx, [running], false))[0]!;
    return { investigation: inv, done: waitFor(ctx, running.id) };
  }

  const [row] = await ctx.db
    .insert(aiInvestigations)
    .values({
      targetType: type,
      targetRef: target.ref,
      targetTitle: target.title,
      status: 'running',
      trigger: opts.trigger ?? 'manual',
      providerName: provider.ref.name,
      providerKind: provider.ref.kind,
      model: provider.ref.model,
      steps: steps as unknown as Record<string, unknown>[],
      createdBy: user.id === AI_SYSTEM_USER.id ? null : user.id,
    })
    .returning();
  const creator = user.id === AI_SYSTEM_USER.id ? null : { id: user.id, name: user.name };
  const done = execute(ctx, row!, tc, target, book, steps, provider, opts).then(
    (r) => toInvestigation(r, creator),
    async (err) => {
      ctx.log.warn(`investigation ${row!.id} failed: ${errorMessage(err)}`);
      const [failed] = await ctx.db
        .update(aiInvestigations)
        .set({ status: 'failed', error: clip(errorMessage(err), 500), finishedAt: new Date() })
        .where(eq(aiInvestigations.id, row!.id))
        .returning();
      return toInvestigation(failed ?? row!, creator);
    },
  );
  return { investigation: toInvestigation(row!, creator), done };
}

async function waitFor(ctx: Ctx, id: string): Promise<AiInvestigation> {
  for (let i = 0; i < 240; i++) {
    const [row] = await ctx.db.select().from(aiInvestigations).where(eq(aiInvestigations.id, id));
    if (!row || row.status !== 'running') return (await withCreator(ctx, row ? [row] : [], false))[0]!;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Investigation timed out');
}

async function execute(
  ctx: Ctx,
  row: InvestigationRow,
  tc: ToolCtx,
  target: Target,
  book: CitationBook,
  steps: AiToolCall[],
  provider: ResolvedProvider,
  opts: StartOptions,
): Promise<InvestigationRow> {
  const started = Date.now();
  const g = await gather(tc, target, book, steps);
  let hypotheses = rankHypotheses(target, g, tc.user.timezone || 'UTC');
  let summary = summarize(target, g.findings, hypotheses);
  let tokensIn = 0;
  let tokensOut = 0;
  let error: string | null = null;
  if (provider.kind !== 'demo') {
    try {
      const r = await refine(provider, target, g, hypotheses);
      hypotheses = r.hypotheses;
      if (r.summary) summary = r.summary;
      tokensIn = r.tokensIn;
      tokensOut = r.tokensOut;
    } catch (err) {
      // Keep the rule-based ranking; the model failure is recorded but does not fail the investigation.
      error = `${provider.ref.name} could not refine the hypotheses: ${err instanceof ProviderError ? err.message : errorMessage(err)}`;
    }
    await markProviderUsed(ctx, provider.ref, error);
  }
  const costUsd = await costOf(ctx, provider, tokensIn, tokensOut);
  await recordUsage(ctx, {
    userId: row.createdBy,
    feature: 'investigation',
    via: 'web',
    provider: provider.ref,
    tokensIn,
    tokensOut,
    costUsd,
    durationMs: Date.now() - started,
    ok: !error,
  });
  const [next] = await ctx.db
    .update(aiInvestigations)
    .set({
      status: 'done',
      summary,
      hypotheses: hypotheses as unknown as Record<string, unknown>[],
      steps: steps as unknown as Record<string, unknown>[],
      citations: book.list as unknown as Record<string, unknown>[],
      findings: g.findings as unknown as Record<string, unknown>,
      tokensIn,
      tokensOut,
      error,
      finishedAt: new Date(),
    })
    .where(eq(aiInvestigations.id, row.id))
    .returning();
  if (opts.post && next) {
    await postToTarget(ctx, next, null).catch((err) => ctx.log.warn(`could not post investigation ${row.id}: ${errorMessage(err)}`));
    const [posted] = await ctx.db.select().from(aiInvestigations).where(eq(aiInvestigations.id, row.id));
    return posted ?? next;
  }
  return next ?? row;
}

// ------------------------------------------------------------------------------------------ posting

export function investigationMarkdown(ctx: Pick<Ctx, 'config'>, inv: AiInvestigation): string {
  const link = (u: string) => absoluteUrl(ctx, u);
  const lines = [`**AI investigation** by ${inv.provider?.name ?? 'Opsvorn AI'} · [details](${link(urls.investigation(inv.id))})`, '', inv.summary];
  if (inv.hypotheses.length) {
    lines.push('');
    inv.hypotheses.forEach((h, i) => {
      lines.push(`${i + 1}. **${h.title}** — ${h.confidence} confidence (${Math.round(h.score * 100)}%)`);
      lines.push(`   ${h.explanation}`);
      if (h.evidence.length) lines.push(`   Evidence: ${h.evidence.map((e) => `[${e.label.replace(/[[\]]/g, '')}](${link(e.url)})`).join(' · ')}`);
    });
  }
  return lines.join('\n');
}

export function investigationText(ctx: Pick<Ctx, 'config'>, inv: AiInvestigation): string {
  const lines = [`AI investigation: ${inv.summary}`];
  inv.hypotheses.slice(0, 3).forEach((h, i) => lines.push(`${i + 1}. ${h.title} (${h.confidence} confidence)`));
  lines.push(`Details: ${absoluteUrl(ctx, urls.investigation(inv.id))}`);
  return lines.join('\n');
}

async function postToTarget(ctx: Ctx, row: InvestigationRow, user: AuthUser | null): Promise<void> {
  const inv = toInvestigation(row);
  if (row.targetType === 'alert') {
    await addAlertLog(ctx.db, Number(row.targetRef), 'note', investigationText(ctx, inv).slice(0, 4000), user?.id ?? null, { investigationId: row.id, via: 'ai' });
  } else {
    const viewer: Viewer = user ? viewerOf(user) : { id: AI_SYSTEM_USER.id, role: 'admin' };
    const incident = await loadVisible(ctx, row.targetRef, viewer);
    await addNote(ctx, incident, { type: 'note', body: investigationMarkdown(ctx, inv) }, { userId: user?.id ?? null, name: user?.name ?? 'Opsvorn AI', via: 'ai' });
  }
  await ctx.db.update(aiInvestigations).set({ postedAt: new Date() }).where(eq(aiInvestigations.id, row.id));
}

/** Posts a finished investigation as an alert note or incident timeline note. */
export async function postInvestigation(ctx: Ctx, req: FastifyRequest, id: string): Promise<AiInvestigation> {
  const user = req.user!;
  if (!hasRole(user, 'responder')) throw forbidden('Requires the responder role');
  await getInvestigation(ctx, user, id);
  const [row] = await ctx.db.select().from(aiInvestigations).where(eq(aiInvestigations.id, id));
  if (!row) throw notFound('Investigation');
  if (row.status !== 'done') throw badRequest('The investigation has not finished');
  if (row.targetType === 'alert') {
    const [al] = await ctx.db.select({ id: alerts.id }).from(alerts).where(eq(alerts.id, Number(row.targetRef)));
    if (!al) throw notFound('Alert');
  }
  await postToTarget(ctx, row, user);
  await audit(ctx, req, 'post_investigation', row.targetType, row.targetRef, { investigationId: row.id, via: 'ai' });
  return getInvestigation(ctx, user, id);
}

// ------------------------------------------------------------------------------------------ automation

const AUTO_SEVERITIES: Record<string, string[]> = { critical: ['critical'], high: ['critical', 'high'] };

/** Investigates fresh alerts of the configured severity once each (runtime loop). */
export async function autoInvestigate(ctx: Ctx, now = Date.now()): Promise<number> {
  const settings = await getAiSettings(ctx);
  const sev = AUTO_SEVERITIES[settings.autoInvestigate];
  if (!settings.enabled || !sev) return 0;
  const fresh = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        inArray(alerts.severity, sev),
        sql`${alerts.status} <> 'resolved'`,
        gte(alerts.createdAt, new Date(now - 10 * MINUTE)),
        sql`not exists (select 1 from ${aiInvestigations} where ${aiInvestigations.targetType} = 'alert' and ${aiInvestigations.targetRef} = ${alerts.id}::text)`,
      ),
    )
    .orderBy(desc(alerts.createdAt))
    .limit(3);
  let n = 0;
  for (const a of fresh) {
    try {
      const { done } = await startInvestigation(ctx, AI_SYSTEM_USER, 'alert', String(a.id), { trigger: 'auto', settings, post: true });
      await done;
      n++;
    } catch (err) {
      ctx.log.warn(`auto-investigation of alert #${a.id} failed: ${errorMessage(err)}`);
    }
  }
  return n;
}

/** Marks investigations interrupted by a restart as failed. */
export async function failStaleInvestigations(ctx: Ctx, now = Date.now()): Promise<number> {
  const res = await ctx.db
    .update(aiInvestigations)
    .set({ status: 'failed', error: 'Interrupted (the server restarted)', finishedAt: new Date(now) })
    .where(and(eq(aiInvestigations.status, 'running'), lt(aiInvestigations.createdAt, new Date(now - 15 * MINUTE))))
    .returning({ id: aiInvestigations.id });
  return res.length;
}
