// Summaries: incident status summaries, postmortem drafts, on-call handoffs and alert-storm reports.
// The facts come from the same tools as chat, so every claim links to its source. The built-in model
// fills templates; a real model rewrites the draft for readability without adding facts.
import { and, asc, desc, eq, gte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthUser } from '../auth';
import { aiInvestigations, alerts, incidentTasks, monitors, services, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { loadTimeline, loadVisible } from '../engine/incidents';
import { badRequest, errorMessage, forbidden, notFound } from '../lib/util';
import { AI_SUMMARY_KINDS, type AiCitation, type AiHypothesis, type AiProviderRef, type AiSummary, type AiSummaryKind } from '../shared/assistant';
import { createDocument } from './documents';
import { modelClient, ProviderError } from './providers';
import { DEMO_REF, getAiSettings, markProviderUsed, resolveProvider, type ResolvedProvider } from './settings';
import { ago, clip, clipSentences, endSentence, fmtDuration, fmtTime, HOUR, lowerFirst, MINUTE, noteLine, plural, urls, zoneName, type ToolCtx } from './tool-kit';
import { CitationBook, execTool, finishTool } from './tools';
import { checkDailyLimit, costOf, recordUsage } from './usage';

export const summarySchema = z.object({
  kind: z.enum(AI_SUMMARY_KINDS),
  ref: z.string().trim().min(1).max(64).optional(),
  hours: z.coerce.number().int().min(1).max(168).optional(),
  save: z.boolean().optional(),
});

const DOC_KIND: Record<AiSummaryKind, string> = { incident: 'incident_summary', postmortem: 'postmortem', handoff: 'handoff', alert_storm: 'alert_storm' };

interface Draft {
  title: string;
  markdown: string;
  source: Record<string, unknown>;
}

interface Called {
  summary: string;
  facts: string[];
  insight?: string;
  data: unknown;
  refs: number[];
}

async function call(tc: ToolCtx, book: CitationBook, name: string, args: Record<string, unknown>): Promise<Called | null> {
  const exec = await execTool(tc, name, args, { writes: 'deny' });
  if (!exec.output) return null;
  const r = finishTool(exec, book, { redact: false });
  const body = JSON.parse(r.content) as { summary: string; facts?: string[]; insight?: string };
  return { summary: body.summary, facts: body.facts ?? [], insight: body.insight, data: exec.output.data, refs: r.call.citations };
}

const cite = (ref: number | undefined) => (ref ? ` [${ref}]` : '');
const refFor = (book: CitationBook, url: string) => book.list.find((c) => c.url === url)?.ref;
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

// ------------------------------------------------------------------------------------------ incidents

interface IncidentData {
  key: string;
  title: string;
  severity: string;
  state: string;
  commander: string | null;
  services: string[];
  telemetryServices: string[];
  summary: string;
  rootCause: string;
  alerts: Array<{ id: number; summary: string; status: string; severity: string; service: string }>;
  monitors: Array<{ id: string; name: string; type: string; status: string }>;
}

async function incidentFacts(tc: ToolCtx, book: CitationBook, ref: string) {
  const got = await call(tc, book, 'get_incident', { ref });
  if (!got) throw notFound('Incident');
  const d = got.data as IncidentData;
  const row = await loadVisible(tc.ctx, d.key, { id: tc.user.id, role: tc.user.role });
  const timeline = (await loadTimeline(tc.ctx, row.id)) as Array<{ type: string; body: string; at: string; author: { name: string } | null; system: boolean }>;
  const [inv] = await tc.ctx.db
    .select()
    .from(aiInvestigations)
    .where(and(eq(aiInvestigations.targetType, 'incident'), eq(aiInvestigations.targetRef, d.key), eq(aiInvestigations.status, 'done')))
    .orderBy(desc(aiInvestigations.createdAt))
    .limit(1);
  const invRef = inv ? book.add({ kind: 'insight', title: `AI investigation of ${d.key}`, url: urls.investigation(inv.id) }, 'investigation') : undefined;
  const hypotheses = (inv?.hypotheses ?? []) as unknown as AiHypothesis[];
  const tasks = await tc.ctx.db
    .select({ title: incidentTasks.title, done: incidentTasks.done, followUp: incidentTasks.followUp, assignee: users.name })
    .from(incidentTasks)
    .leftJoin(users, eq(users.id, incidentTasks.assigneeId))
    .where(eq(incidentTasks.incidentId, row.id))
    .orderBy(desc(incidentTasks.followUp), asc(incidentTasks.createdAt));
  return { d, row, timeline, incRef: got.refs[0], invRef, hypotheses, tasks, investigationSummary: inv?.summary ?? null };
}

function hypothesisLines(hyps: AiHypothesis[], invRef: number | undefined, max: number): string[] {
  return hyps.slice(0, max).map((h) => `- **${h.title}** (${h.confidence} confidence) — ${clipSentences(h.explanation, 320)}${cite(invRef)}`);
}

async function incidentSummary(tc: ToolCtx, book: CitationBook, ref: string): Promise<Draft> {
  const f = await incidentFacts(tc, book, ref);
  const { d, row } = f;
  const tz = tc.user.timezone;
  const declared = row.createdAt.getTime();
  const lines = [
    `# ${d.key} · ${d.title}`,
    '',
    `**${d.severity} · ${d.state}**${d.commander ? ` · commander ${d.commander}` : ' · no commander assigned'} · declared ${fmtTime(declared, tz, true)} ${zoneName(tz, declared)} (${ago(declared, tc.now)})${row.resolvedAt ? ` · resolved after ${fmtDuration(row.resolvedAt.getTime() - declared)}` : ''}${cite(f.incRef)}`,
    '',
    '## Current status',
    `${d.summary ? clip(d.summary, 800) : 'No summary has been written yet.'}${cite(f.incRef)}`,
    '',
  ];
  if (d.services.length) lines.push(`- Impacted services: ${d.services.join(', ')}${cite(f.incRef)}`);
  for (const a of d.alerts.slice(0, 5)) lines.push(`- Alert #${a.id} "${clip(a.summary, 90)}" — ${a.severity}, ${a.status}${cite(refFor(book, urls.alert(a.id)))}`);
  for (const m of d.monitors.slice(0, 3)) lines.push(`- Monitor "${m.name}" (${m.type}) is ${m.status}${cite(refFor(book, urls.monitor(m.id)))}`);
  lines.push('', '## Likely cause');
  if (d.rootCause) lines.push(`Root cause recorded: ${clip(d.rootCause, 600)}${cite(f.incRef)}`);
  else if (f.hypotheses.length) lines.push(...hypothesisLines(f.hypotheses, f.invRef, 3));
  else lines.push('No root cause yet. Run **Investigate with AI** on the incident to rank hypotheses from telemetry.');
  const recent = f.timeline.slice(-8);
  if (recent.length) {
    lines.push('', `## Recent activity (${zoneName(tz, tc.now)})`);
    for (const e of recent) lines.push(`- ${fmtTime(new Date(e.at).getTime(), tz, true)} — ${e.author && !e.system ? `${e.author.name}: ` : ''}${noteLine(e.body, 200)}`);
  }
  lines.push('', '## Next steps');
  const next: string[] = [];
  if (!d.commander) next.push('Assign an incident commander.');
  if (!row.resolvedAt) {
    const triggered = d.alerts.filter((a) => a.status === 'triggered');
    if (triggered.length) next.push(`Acknowledge ${plural(triggered.length, 'triggered alert')} (${triggered.map((a) => `#${a.id}`).join(', ')}).`);
    if (!d.rootCause && f.hypotheses[0]) next.push(`Verify the leading hypothesis: ${endSentence(lowerFirst(f.hypotheses[0].title))}`);
    next.push('Post a status update for stakeholders.');
    const svc = d.telemetryServices[0];
    if (svc) next.push(`Confirm recovery on the ${svc} error rate and latency before resolving.`);
  } else {
    next.push('Write the postmortem (Assistant can draft it) and schedule the review.');
  }
  lines.push(...next.map((n) => `- ${n}`));
  return { title: `${d.key} summary: ${clip(d.title, 120)}`, markdown: lines.join('\n'), source: { type: 'incident', ref: d.key } };
}

const SUGGESTED_ACTIONS: Record<string, (h: AiHypothesis) => string> = {
  deploy: () => 'Add a canary stage and automatic rollback on error-rate regressions for this service.',
  config: () => 'Require review and gradual rollout for configuration and feature-flag changes.',
  dependency: (h) => `Add a timeout, retries with backoff and a circuit breaker around the failing dependency (${clip(h.title, 60)}).`,
  errors: () => 'Alert on the error rate of the affected service before customers notice.',
  dimension: () => 'Find out why one segment (version, host, region or customer tier) failed and add a guard for it.',
  anomaly: () => 'Turn the anomaly into a monitor with a tuned threshold.',
  availability: () => 'Add a synthetic check for the affected user journey.',
  similar: () => 'Reuse the fix from the similar past incident and make it permanent.',
};

async function postmortemDraft(tc: ToolCtx, book: CitationBook, ref: string): Promise<Draft> {
  const f = await incidentFacts(tc, book, ref);
  const { d, row } = f;
  const tz = tc.user.timezone;
  const start = (row.impactStartedAt ?? row.detectedAt ?? row.createdAt).getTime();
  const end = row.resolvedAt?.getTime() ?? null;
  const lines = [
    `# Postmortem: ${d.key} · ${d.title}`,
    '',
    '> Draft written by Opsvorn AI from the incident record, its timeline and the AI investigation. Review every section before publishing.',
    '',
    '## Summary',
    `On ${fmtTime(start, tz, true)} ${zoneName(tz, start)}, ${clip(lowerFirst(d.title), 200)}. The incident was ${d.severity} and ${end ? `lasted ${fmtDuration(end - start)}` : `is still ${d.state} after ${fmtDuration(tc.now - start)}`}.${d.summary ? ` ${clip(d.summary, 600)}` : ''}${cite(f.incRef)}`,
    '',
    '## Impact',
    `- Duration: ${fmtTime(start, tz, true)} → ${end ? `${fmtTime(end, tz, true)} ${zoneName(tz, end)} (${fmtDuration(end - start)})` : `ongoing (${zoneName(tz, start)})`}${cite(f.incRef)}`,
    `- Services affected: ${d.services.join(', ') || '_list the affected services_'}`,
    `- Alerts: ${d.alerts.length ? d.alerts.map((a) => `#${a.id}${cite(refFor(book, urls.alert(a.id)))}`).join(', ') : 'none linked'}`,
    `- Customer impact: ${row.impactScope ? clip(row.impactScope, 400) : '_describe who was affected and how (failed requests, latency, data)_'}`,
    '',
    '## Timeline',
    `| Time (${zoneName(tz, start)}) | Event |`,
    '|---|---|',
  ];
  const entries = f.timeline.filter((e) => e.body.trim()).slice(0, 40);
  for (const e of entries) lines.push(`| ${fmtTime(new Date(e.at).getTime(), tz, true)} | ${cell(`${e.author && !e.system ? `${e.author.name}: ` : ''}${noteLine(e.body, 180)}`)} |`);
  if (!entries.length) lines.push(`| ${fmtTime(row.createdAt.getTime(), tz, true)} | Incident declared |`);
  lines.push('', '## Root cause');
  if (d.rootCause) lines.push(`${clip(d.rootCause, 1200)}${cite(f.incRef)}`);
  else if (f.hypotheses[0]) lines.push(`Most likely (from the AI investigation, to be confirmed): **${f.hypotheses[0].title}**. ${clipSentences(f.hypotheses[0].explanation, 600)}${cite(f.invRef)}`);
  else lines.push('_Not determined yet._');
  lines.push('', '## Contributing factors');
  const contributing = d.rootCause ? f.hypotheses.slice(0, 3) : f.hypotheses.slice(1, 4);
  lines.push(...(contributing.length ? hypothesisLines(contributing, f.invRef, 3) : ['- _Add the conditions that made this worse or harder to detect._']));
  lines.push('', '## Detection');
  const firstAlert = [...d.alerts].sort((a, b) => a.id - b.id)[0];
  if (firstAlert) lines.push(`- First alert: #${firstAlert.id} "${clip(firstAlert.summary, 100)}"${cite(refFor(book, urls.alert(firstAlert.id)))}`);
  if (row.detectedAt && row.impactStartedAt) lines.push(`- Time to detect: ${fmtDuration(row.detectedAt.getTime() - row.impactStartedAt.getTime())}`);
  if (row.acknowledgedAt) lines.push(`- Time to acknowledge: ${fmtDuration(row.acknowledgedAt.getTime() - (row.detectedAt ?? row.createdAt).getTime())}`);
  if (end) lines.push(`- Time to resolve: ${fmtDuration(end - start)}`);
  if (!firstAlert && !row.detectedAt) lines.push('- _How was the problem noticed? Was it a monitor, a customer or a person?_');
  lines.push('', '## Response and recovery');
  if (d.commander) lines.push(`- Commander: ${d.commander}`);
  const notes = f.timeline.filter((e) => !e.system && e.body.trim()).slice(0, 6);
  for (const n of notes) lines.push(`- ${fmtTime(new Date(n.at).getTime(), tz)} ${n.author ? `${n.author.name}: ` : ''}${clip(n.body.replace(/[#>*`]/g, ''), 220)}`);
  if (!d.commander && !notes.length) lines.push('- _What did responders do to mitigate and recover?_');
  lines.push('', '## Action items');
  if (f.tasks.length) {
    for (const t of f.tasks.slice(0, 15)) lines.push(`- [${t.done ? 'x' : ' '}] ${clip(t.title, 200)}${t.assignee ? ` — ${t.assignee}` : ''}${t.followUp ? '' : ' (during the incident)'}`);
  } else {
    const items = new Set<string>();
    for (const h of f.hypotheses.slice(0, 3)) {
      const fn = SUGGESTED_ACTIONS[h.category];
      if (fn) items.add(fn(h));
    }
    items.add('Review alert thresholds so this is caught earlier next time.');
    lines.push(...[...items].map((i) => `- [ ] ${i}`));
  }
  lines.push('', '## Lessons learned', '- **What went well:** _…_', '- **What went wrong:** _…_', '- **Where we got lucky:** _…_');
  return { title: `Postmortem: ${d.key} ${clip(d.title, 120)}`, markdown: lines.join('\n'), source: { type: 'incident', ref: d.key } };
}

// ------------------------------------------------------------------------------------------ alerts in a window

interface WindowAlert {
  id: number;
  summary: string;
  severity: string;
  status: string;
  service: string;
  monitor: string | null;
  createdAt: number;
  acknowledgedBy: string | null;
  dedupCount: number;
}

async function alertsSince(ctx: Ctx, since: number, includeOpen: boolean): Promise<WindowAlert[]> {
  const list = await ctx.db
    .select({
      id: alerts.id,
      summary: alerts.summary,
      severity: alerts.severity,
      status: alerts.status,
      service: services.name,
      monitor: monitors.name,
      createdAt: alerts.createdAt,
      ackedBy: users.name,
      dedupCount: alerts.dedupCount,
    })
    .from(alerts)
    .innerJoin(services, eq(services.id, alerts.serviceId))
    .leftJoin(monitors, eq(monitors.id, alerts.monitorId))
    .leftJoin(users, eq(users.id, alerts.acknowledgedBy))
    .where(includeOpen ? or(gte(alerts.createdAt, new Date(since)), sql`${alerts.status} <> 'resolved'`) : gte(alerts.createdAt, new Date(since)))
    .orderBy(desc(alerts.createdAt))
    .limit(1000);
  return list.map((a) => ({ ...a, acknowledgedBy: a.ackedBy, createdAt: a.createdAt.getTime() }));
}

/** "High latency on web-12 (1520 ms)" → "High latency on web-# (# ms)", to group repeats. */
export function alertFingerprint(summary: string): string {
  return summary
    .toLowerCase()
    .replace(/\b[0-9a-f]{8,}\b/g, '#')
    .replace(/\d+(?:\.\d+)?/g, '#')
    .replace(/["'`][^"'`]{1,60}["'`]/g, '"…"')
    .replace(/\s+/g, ' ')
    .trim();
}

interface AlertGroup {
  key: string;
  service: string;
  sample: WindowAlert;
  count: number;
  fired: number;
  open: number;
  first: number;
  last: number;
  monitor: string | null;
}

function groupAlerts(list: WindowAlert[]): AlertGroup[] {
  const groups = new Map<string, AlertGroup>();
  for (const a of list) {
    const key = `${a.service}\u0000${alertFingerprint(a.summary)}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { key, service: a.service, sample: a, count: 1, fired: 1 + a.dedupCount, open: a.status === 'resolved' ? 0 : 1, first: a.createdAt, last: a.createdAt, monitor: a.monitor });
    else {
      g.count++;
      g.fired += 1 + a.dedupCount;
      if (a.status !== 'resolved') g.open++;
      g.first = Math.min(g.first, a.createdAt);
      g.last = Math.max(g.last, a.createdAt);
      if (a.createdAt < g.sample.createdAt) g.sample = a;
    }
  }
  return [...groups.values()].sort((a, b) => b.fired - a.fired || b.last - a.last);
}

async function handoff(tc: ToolCtx, book: CitationBook, hours: number): Promise<Draft> {
  const tz = tc.user.timezone;
  const since = tc.now - hours * HOUR;
  const alertsRef = book.add({ kind: 'alert', title: 'Alerts', url: urls.alerts() }, 'list_alerts');
  const [incidents, oncall, problems, slos, window] = await Promise.all([
    call(tc, book, 'list_incidents', { status: 'open', limit: 10 }),
    call(tc, book, 'get_oncall', {}),
    call(tc, book, 'list_monitors', { status: 'problems', limit: 10 }),
    call(tc, book, 'get_slos', {}),
    alertsSince(tc.ctx, since, true),
  ]);
  const inWindow = window.filter((a) => a.createdAt >= since);
  const open = window.filter((a) => a.status !== 'resolved');
  const triggered = open.filter((a) => a.status === 'triggered');
  const incidentList = (incidents?.data ?? []) as Array<{ key: string; title: string; severity: string; state: string }>;
  const problemList = (problems?.data ?? []) as Array<{ id: string; name: string; type: string; status: string; lastMessage: string | null; since: string }>;
  const sloList = ((slos?.data ?? []) as Array<{ id: string; name: string; budgetRemaining: number | null }>).filter((s) => s.budgetRemaining !== null && s.budgetRemaining < 0.25);
  const oncallList = Array.isArray(oncall?.data) ? (oncall.data as Array<{ schedule: string; users: string[] }>) : [];

  const lines = [`# On-call handoff · last ${hours} h`, '', `_Generated ${fmtTime(tc.now, tz, true)} (${tz}) by Opsvorn AI._`, '', '## At a glance'];
  lines.push(
    `- **${plural(incidentList.length, 'open incident')}**, **${plural(inWindow.length, 'alert')}** in the last ${hours} h (${open.length} still open, ${triggered.length} not acknowledged), **${plural(problemList.length, 'monitor')}** with problems${cite(alertsRef)}`,
  );
  if (oncallList.length) lines.push(`- On call now: ${oncallList.slice(0, 6).map((s) => `${s.users.join(', ') || 'nobody'} (${s.schedule})`).join('; ')}${cite(oncall?.refs[0])}`);
  if (incidentList.length) {
    lines.push('', '## Open incidents');
    for (const i of incidentList) lines.push(`- ${i.key} "${clip(i.title, 100)}" — ${i.severity}, ${i.state ?? 'active'}${cite(refFor(book, urls.incident(i.key)))}`);
  }
  if (open.length) {
    lines.push('', '## Alerts still open');
    for (const a of open.slice(0, 10)) {
      const r = book.add({ kind: 'alert', title: `Alert #${a.id}: ${clip(a.summary, 80)}`, url: urls.alert(a.id) }, 'list_alerts');
      lines.push(`- #${a.id} ${a.severity} · ${a.status}${a.acknowledgedBy ? ` by ${a.acknowledgedBy}` : ''} · ${a.service} · "${clip(a.summary, 90)}" (${ago(a.createdAt, tc.now)})${cite(r)}`);
    }
    if (open.length > 10) lines.push(`- …and ${open.length - 10} more${cite(alertsRef)}`);
  }
  const noisy = groupAlerts(inWindow).filter((g) => g.fired >= 3).slice(0, 5);
  if (noisy.length) {
    lines.push('', '## Noisiest alerts');
    for (const g of noisy) lines.push(`- "${clip(g.sample.summary, 90)}" fired ${plural(g.fired, 'time')} on ${g.service}${g.monitor ? ` (monitor ${g.monitor})` : ''}`);
  }
  if (problemList.length) {
    lines.push('', '## Monitors with problems');
    for (const m of problemList.slice(0, 8)) lines.push(`- "${m.name}" (${m.type}) ${m.status} since ${ago(new Date(m.since).getTime(), tc.now)}${m.lastMessage ? ` — ${clip(m.lastMessage, 100)}` : ''}${cite(refFor(book, urls.monitor(m.id)))}`);
  }
  if (sloList.length) {
    lines.push('', '## SLOs at risk');
    for (const s of sloList) lines.push(`- ${s.name}: ${Math.round((s.budgetRemaining ?? 0) * 100)}% of the error budget left${cite(refFor(book, urls.slo(s.id)))}`);
  }
  lines.push('', '## Hand-off notes');
  const notes: string[] = [];
  for (const i of incidentList.slice(0, 3)) notes.push(`Follow up ${i.key} (${i.state ?? 'active'}): check with the commander before taking over.`);
  if (triggered.length) notes.push(`Pick up ${plural(triggered.length, 'unacknowledged alert')}: ${triggered.slice(0, 5).map((a) => `#${a.id}`).join(', ')}.`);
  if (noisy[0]) notes.push(`"${clip(noisy[0].sample.summary, 60)}" is noisy; consider tuning it.`);
  if (problemList.length) notes.push(`Keep an eye on ${problemList.slice(0, 3).map((m) => `"${m.name}"`).join(', ')}.`);
  if (!notes.length) notes.push('Quiet shift: nothing needs attention.');
  lines.push(...notes.map((n) => `- ${n}`));
  return { title: `On-call handoff · ${fmtTime(tc.now, tz, true)}`, markdown: lines.join('\n'), source: { type: 'window', hours } };
}

async function alertStorm(tc: ToolCtx, book: CitationBook, hours: number): Promise<Draft> {
  const tz = tc.user.timezone;
  const since = tc.now - hours * HOUR;
  const list = await alertsSince(tc.ctx, since, false);
  const alertsRef = book.add({ kind: 'alert', title: 'Alerts', url: urls.alerts() }, 'list_alerts');
  const title = `Alert storm report · ${fmtTime(tc.now, tz, true)}`;
  const lines = [`# Alert storm report · last ${hours} h`, ''];
  if (list.length <= 3) {
    lines.push(`No storm: ${plural(list.length, 'alert')} in the last ${hours} h.${cite(alertsRef)}`);
    return { title, markdown: lines.join('\n'), source: { type: 'window', hours } };
  }
  const bucket = 5 * MINUTE;
  const perBucket = new Map<number, number>();
  for (const a of list) perBucket.set(Math.floor(a.createdAt / bucket) * bucket, (perBucket.get(Math.floor(a.createdAt / bucket) * bucket) ?? 0) + 1);
  const [peakAt, peak] = [...perBucket.entries()].sort((a, b) => b[1] - a[1])[0]!;
  const byService = new Map<string, number>();
  for (const a of list) byService.set(a.service, (byService.get(a.service) ?? 0) + 1);
  const servicesRanked = [...byService.entries()].sort((a, b) => b[1] - a[1]);
  const groups = groupAlerts(list);
  lines.push(
    `**${plural(list.length, 'alert')}** from ${plural(byService.size, 'service')} in the last ${hours} h; peak of ${plural(peak, 'alert')} in 5 minutes at ${fmtTime(peakAt, tz)} ${zoneName(tz, peakAt)}.${cite(alertsRef)}`,
    '',
    '## Groups',
    `| Alerts | Service | Alert | Open | First → last (${zoneName(tz, tc.now)}) |`,
    '|---:|---|---|---:|---|',
  );
  for (const g of groups.slice(0, 10)) {
    const r = book.add({ kind: 'alert', title: `Alert #${g.sample.id}: ${clip(g.sample.summary, 80)}`, url: urls.alert(g.sample.id) }, 'list_alerts');
    lines.push(`| ${g.fired} | ${cell(g.service)} | ${cell(clip(g.sample.summary, 80))} [${r}] | ${g.open} | ${fmtTime(g.first, tz)} → ${fmtTime(g.last, tz)} |`);
  }
  lines.push('', '## Likely common cause');
  const [topService, topCount] = servicesRanked[0]!;
  const share = Math.round((topCount / list.length) * 100);
  const causes: string[] = [];
  if (share >= 50) causes.push(`${share}% of the alerts come from ${topService}: the storm most likely has one cause there.`);
  else causes.push(`Alerts are spread over ${servicesRanked.slice(0, 4).map(([s, n]) => `${s} (${n})`).join(', ')}: look for a shared dependency or infrastructure problem.`);
  const changes = await call(tc, book, 'get_change_events', { service: share >= 50 ? topService : undefined, from: new Date(since - HOUR).toISOString(), to: new Date(tc.now).toISOString(), limit: 10 }).catch(() => null);
  const firstAlert = Math.min(...list.map((a) => a.createdAt));
  const changeList = ((changes?.data ?? []) as Array<{ ts: string; kind: string; title: string; service: string | null }>).filter((c) => new Date(c.ts).getTime() <= firstAlert + 5 * MINUTE);
  if (changeList[0]) {
    const c = changeList[0];
    const before = Math.round((firstAlert - new Date(c.ts).getTime()) / MINUTE);
    causes.push(`${c.kind === 'deployment' ? 'Deployment' : 'Change'} "${clip(c.title, 80)}"${c.service ? ` on ${c.service}` : ''} happened ${before >= 0 ? `${before} min before` : `${-before} min after`} the first alert.${cite(changes?.refs[0])}`);
  }
  const incidents = await call(tc, book, 'list_incidents', { status: 'open', limit: 5 });
  const incidentList = (incidents?.data ?? []) as Array<{ key: string; title: string; severity: string }>;
  if (incidentList[0]) causes.push(`Open incident ${incidentList[0].key} "${clip(incidentList[0].title, 80)}" may already cover it.${cite(refFor(book, urls.incident(incidentList[0].key)))}`);
  lines.push(...causes.map((c) => `- ${c}`));
  lines.push('', '## Suggested actions');
  const actions: string[] = [];
  const top = groups[0]!;
  if (incidentList[0]) actions.push(`Link the ${top.count > 1 ? `${top.count} ` : ''}"${clip(top.sample.summary, 60)}" alerts to ${incidentList[0].key} instead of paging separately.`);
  else if (list.length >= 5) actions.push(`Declare one incident for the ${topService} alerts so responders work from one place.`);
  const open = list.filter((a) => a.status === 'triggered').length;
  if (open) actions.push(`Acknowledge the ${plural(open, 'triggered duplicate')} once someone owns the incident.`);
  if (top.monitor && top.fired >= 5) actions.push(`Tune monitor "${top.monitor}": it fired ${plural(top.fired, 'time')}; use a longer evaluation window or a recovery threshold.`);
  actions.push('Add a maintenance window or mute rule while the fix rolls out to stop repeat pages.');
  lines.push(...actions.map((a) => `- ${a}`));
  return { title, markdown: lines.join('\n'), source: { type: 'window', hours } };
}

// ------------------------------------------------------------------------------------------ rewriting with a real model

const STYLE: Record<AiSummaryKind, string> = {
  incident: 'a concise incident status summary for stakeholders',
  postmortem: 'a blameless postmortem draft',
  handoff: 'an on-call handoff note for the next responder',
  alert_storm: 'an alert storm report for the on-call engineer',
};

async function rewrite(p: ResolvedProvider, kind: AiSummaryKind, draft: Draft, citations: AiCitation[]) {
  const client = modelClient(p);
  const res = await client.complete({
    maxTokens: 2500,
    messages: [
      {
        role: 'system',
        content: `You are a senior SRE writing ${STYLE[kind]}. Rewrite the draft into clear, well-organized Markdown. Keep the same headings, every fact and every [n] citation marker next to the claim it supports. Do not add facts, numbers or names that are not in the draft. Keep placeholders in italics for the team to fill in. Answer with the Markdown only.`,
      },
      { role: 'user', content: `Sources:\n${citations.map((c) => `[${c.ref}] ${c.title}`).join('\n')}\n\nDraft:\n${draft.markdown}` },
    ],
  });
  const text = res.text
    .trim()
    .replace(/^```(?:markdown|md)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  return { markdown: text.length > 40 ? text : draft.markdown, tokensIn: res.tokensIn, tokensOut: res.tokensOut };
}

// ------------------------------------------------------------------------------------------ entry point

export async function createSummary(ctx: Ctx, user: AuthUser, body: z.infer<typeof summarySchema>): Promise<AiSummary> {
  const settings = await getAiSettings(ctx);
  if (!settings.enabled) throw forbidden('The AI assistant is turned off');
  await checkDailyLimit(ctx, user, settings);
  if ((body.kind === 'incident' || body.kind === 'postmortem') && !body.ref) throw badRequest('Give the incident (ref) to summarize');
  const provider = await resolveProvider(ctx, 'summaries', null, settings);
  const started = Date.now();
  const tc: ToolCtx = { ctx, user, now: Date.now(), context: {}, via: user.via === 'api_key' ? 'api' : 'web' };
  const book = new CitationBook();
  const draft =
    body.kind === 'incident'
      ? await incidentSummary(tc, book, body.ref!)
      : body.kind === 'postmortem'
        ? await postmortemDraft(tc, book, body.ref!)
        : body.kind === 'handoff'
          ? await handoff(tc, book, body.hours ?? 12)
          : await alertStorm(tc, book, body.hours ?? 2);

  let markdown = draft.markdown;
  let ref: AiProviderRef = provider.ref;
  let tokensIn = 0;
  let tokensOut = 0;
  let failure: string | null = null;
  if (provider.kind !== 'demo') {
    try {
      const r = await rewrite(provider, body.kind, draft, book.list);
      markdown = r.markdown;
      tokensIn = r.tokensIn;
      tokensOut = r.tokensOut;
    } catch (err) {
      failure = err instanceof ProviderError ? err.message : errorMessage(err);
      markdown = `> ${provider.ref.name} was unavailable (${clip(failure, 160)}), so the built-in model wrote this draft.\n\n${draft.markdown}`;
      ref = DEMO_REF;
    }
    await markProviderUsed(ctx, provider.ref, failure);
  }
  await recordUsage(ctx, {
    userId: user.id,
    feature: 'summary',
    via: user.via === 'api_key' ? 'api' : 'web',
    provider: provider.ref,
    tokensIn,
    tokensOut,
    costUsd: await costOf(ctx, provider, tokensIn, tokensOut),
    durationMs: Date.now() - started,
    ok: !failure,
  });
  let documentId: string | null = null;
  if (body.save) {
    const doc = await createDocument(
      ctx,
      user,
      { title: draft.title, markdown, kind: DOC_KIND[body.kind] as 'notebook', conversationId: null },
      { source: { ...draft.source, summary: body.kind }, citations: book.list, providerName: ref.name },
    );
    documentId = doc.id;
  }
  return { kind: body.kind, title: draft.title, markdown, citations: book.list, provider: ref, documentId, createdAt: Date.now() };
}
