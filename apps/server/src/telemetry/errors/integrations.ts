// Issue integrations: cases (a pluggable case sink, declaring an incident when none is bound),
// GitHub and Jira write-ups of an issue, external links, and signed outgoing webhooks. The webhook
// outbox is the issue activity table: a loop delivers activity newer than its cursor.
import { createHmac, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { etActivity, etIssues, etWebhooks, serviceDefinitions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { declareIncident } from '../../engine/incidents';
import { badRequest, utcTime } from '../../lib/util';
import type { IncidentSeverity } from '../../shared/incidents';
import { openValue } from '../intake/secrets';
import { addActivity } from './activity';
import { getCursor, setCursor } from './cursor';
import { findIssue, issueDetail, summarize, type IssueRow, type UpdateActor } from './issues';
import { assigneeNames } from './ownership';
import type { ErrorFrame } from './types';
import { guardedFetch } from '../../lib/outbound';

export type IssueLink = IssueRow['links'][number];

const issuePath = (id: string) => `/errors/issues/${id}`;
const shortRef = (n: number) => `ERR-${n}`;

// ---------------------------------------------------------------- links

/** Adds (or replaces, by kind and id) an external link on an issue. */
export async function linkIssue(ctx: Pick<Ctx, 'db'>, ref: string, link: { kind: string; id?: string | null; url: string; title?: string | null }, actor: UpdateActor = {}): Promise<IssueRow> {
  const issue = await findIssue(ctx, ref);
  const url = link.url.trim();
  if (!/^https?:\/\//i.test(url) && !url.startsWith('/')) throw badRequest('Link URL must be http(s) or a path in Opsvorn');
  const kind = link.kind.trim().slice(0, 50) || 'link';
  const entry: IssueLink = { kind, id: (link.id ?? url).slice(0, 200), url: url.slice(0, 2000), ...(link.title ? { title: link.title.slice(0, 300) } : {}) };
  const links = [...issue.links.filter((l) => !(l.kind === entry.kind && l.id === entry.id)), entry].slice(-50);
  const [row] = await ctx.db.update(etIssues).set({ links }).where(eq(etIssues.id, issue.id)).returning();
  await addActivity(ctx, { issueId: issue.id, kind: 'link', text: `Linked ${kind}${entry.title ? `: ${entry.title}` : ''}`, data: { link: entry }, actor });
  return row!;
}

export async function unlinkIssue(ctx: Pick<Ctx, 'db'>, ref: string, kind: string, id: string, actor: UpdateActor = {}): Promise<IssueRow> {
  const issue = await findIssue(ctx, ref);
  const links = issue.links.filter((l) => !(l.kind === kind && l.id === id));
  const [row] = await ctx.db.update(etIssues).set({ links }).where(eq(etIssues.id, issue.id)).returning();
  if (links.length !== issue.links.length) await addActivity(ctx, { issueId: issue.id, kind: 'link', text: `Removed ${kind} link`, data: { removed: { kind, id } }, actor });
  return row!;
}

// ---------------------------------------------------------------- write-ups

export type WriteupFlavor = 'github' | 'jira' | 'markdown';

function frameText(f: ErrorFrame): string {
  const where = [f.file ?? f.module ?? '?', f.line ?? null, f.column ?? null].filter((x) => x !== null).join(':');
  return `${f.function ?? '<anonymous>'} (${where})${f.inApp ? '' : ' [lib]'}`;
}

/** An issue as a GitHub (Markdown) or Jira (wiki markup) ticket body, with a deep link back. */
export async function issueWriteup(ctx: Ctx, ref: string, flavor: WriteupFlavor = 'github') {
  const d = await issueDetail(ctx, ref);
  const i = d.issue;
  const url = `${ctx.config.baseUrl}${issuePath(i.id)}`;
  const title = `[${shortRef(i.shortId)}] ${i.title}`.slice(0, 250);
  const frames = (d.latestEvent?.frames ?? []).slice(0, 15) as ErrorFrame[];
  const facts: Array<[string, string]> = [
    ['Service', i.service],
    ['Level', i.level],
    ['Events', String(i.count)],
    ['Users', String(i.userCount)],
    ['First seen', `${utcTime(i.firstSeenAt)}${i.firstRelease ? ` (${i.firstRelease})` : ''}`],
    ['Last seen', `${utcTime(i.lastSeenAt)}${i.lastRelease ? ` (${i.lastRelease})` : ''}`],
    ['Environments', i.envs.join(', ') || '-'],
    ['Sources', i.sources.join(', ') || '-'],
  ];
  if (i.assigneeName) facts.push(['Assignee', i.assigneeName]);
  if (i.regressedInRelease) facts.push(['Regressed in', i.regressedInRelease]);
  const suspects = d.suspectCommits.slice(0, 3);
  let body: string;
  if (flavor === 'jira') {
    body = [
      `h3. ${i.title.replace(/[{}]/g, '')}`,
      i.culprit ? `_in ${i.culprit}_` : '',
      '',
      `||Field||Value||`,
      ...facts.map(([k, v]) => `|${k}|${v.replace(/\|/g, '/')}|`),
      '',
      frames.length ? `h4. Stack trace\n{noformat}\n${frames.map(frameText).join('\n')}\n{noformat}` : '',
      suspects.length ? `h4. Suspect commits\n${suspects.map((c) => `* ${c.url ? `[${c.sha.slice(0, 8)}|${c.url}]` : c.sha.slice(0, 8)} ${c.message ?? ''}${c.author ? ` (${c.author})` : ''}`).join('\n')}` : '',
      '',
      `[Open ${shortRef(i.shortId)} in Opsvorn|${url}]`,
    ]
      .filter((l, idx, all) => l !== '' || all[idx - 1] !== '')
      .join('\n');
  } else {
    body = [
      `### ${i.title}`,
      i.culprit ? `in \`${i.culprit}\`` : '',
      '',
      '| Field | Value |',
      '| --- | --- |',
      ...facts.map(([k, v]) => `| ${k} | ${v.replace(/\|/g, '\\|')} |`),
      '',
      frames.length ? `#### Stack trace\n\n\`\`\`\n${frames.map(frameText).join('\n')}\n\`\`\`` : '',
      suspects.length ? `#### Suspect commits\n\n${suspects.map((c) => `- ${c.url ? `[\`${c.sha.slice(0, 8)}\`](${c.url})` : `\`${c.sha.slice(0, 8)}\``} ${c.message ?? ''}${c.author ? ` (${c.author})` : ''}`).join('\n')}` : '',
      '',
      `[Open ${shortRef(i.shortId)} in Opsvorn](${url})`,
    ]
      .filter((l, idx, all) => l !== '' || all[idx - 1] !== '')
      .join('\n');
  }
  // A prefilled "new issue" link when the service's repository is on GitHub.
  let newIssueUrl: string | null = null;
  if (flavor === 'github') {
    const [svc] = await ctx.db.select({ repoUrl: serviceDefinitions.repoUrl }).from(serviceDefinitions).where(eq(serviceDefinitions.service, i.service));
    const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(svc?.repoUrl ?? '');
    if (m) newIssueUrl = `https://github.com/${m[1]}/${m[2]}/issues/new?${new URLSearchParams({ title, body: body.slice(0, 6000) }).toString()}`;
  }
  return { flavor, title, body, url, newIssueUrl };
}

// ---------------------------------------------------------------- cases

export interface ErrorCaseInput {
  issueId: string;
  shortId: string;
  title: string;
  /** Markdown body with a link back to the issue. */
  description: string;
  priority: 'high' | 'medium' | 'low';
  service: string;
  /** The owning team (service catalog or a team assignee). */
  team: string | null;
  assigneeId: string | null;
  labels: string[];
  url: string;
}

export interface CaseRef {
  kind: string;
  id: string;
  url: string;
  title?: string;
}

/** Creates a case for an issue in a case-management product (bound at merge time); null when it has nowhere to put one. */
export type ErrorCaseSink = (ctx: Ctx, input: ErrorCaseInput, actor: { userId: string | null; name: string }) => Promise<CaseRef | null>;

let caseSink: ErrorCaseSink | null = null;

export function setErrorCaseSink(sink: ErrorCaseSink | null): void {
  caseSink = sink;
}

const INCIDENT_SEVERITY: Record<string, IncidentSeverity> = { high: 'SEV-2', medium: 'SEV-3', low: 'SEV-4' };

/** Opens a case (or, with no case sink bound, declares an incident) for an issue and links it. */
export async function createIssueCase(ctx: Ctx, ref: string, actor: UpdateActor & { name?: string }, opts: { title?: string; kind?: 'case' | 'incident' } = {}): Promise<{ link: CaseRef; issue: IssueRow }> {
  const issue = await findIssue(ctx, ref);
  const writeup = await issueWriteup(ctx, issue.id, 'markdown');
  const [svc] = await ctx.db.select({ team: serviceDefinitions.team, oncallServiceId: serviceDefinitions.oncallServiceId }).from(serviceDefinitions).where(eq(serviceDefinitions.service, issue.service));
  const team = issue.assignee?.startsWith('team:') ? issue.assignee.slice(5) : svc?.team ?? null;
  const assigneeId = issue.assignee?.startsWith('user:') ? issue.assignee.slice(5) : null;
  const priority = (['high', 'medium', 'low'].includes(issue.priority) ? issue.priority : 'medium') as ErrorCaseInput['priority'];
  const title = (opts.title?.trim() || writeup.title).slice(0, 250);
  const who = { userId: actor.userId ?? null, name: actor.name ?? 'Error tracking' };
  let link: CaseRef | null = null;
  if (caseSink && opts.kind !== 'incident') {
    link = await caseSink(
      ctx,
      { issueId: issue.id, shortId: shortRef(issue.shortId), title, description: writeup.body, priority, service: issue.service, team, assigneeId, labels: ['error-tracking', issue.service, issue.level], url: writeup.url },
      who,
    );
  }
  if (!link) {
    const incident = await declareIncident(
      ctx,
      {
        title,
        severity: INCIDENT_SEVERITY[priority] ?? 'SEV-3',
        summary: writeup.body.slice(0, 10_000),
        serviceIds: svc?.oncallServiceId ? [svc.oncallServiceId] : [],
        tags: ['error-tracking', issue.service],
        detectedAt: issue.firstSeenAt,
      },
      { userId: who.userId, name: who.name, via: 'errors' },
    );
    link = { kind: 'incident', id: incident.id, url: `/incidents/${incident.id}`, title: `#${incident.number} ${incident.title}` };
  }
  const updated = await linkIssue(ctx, issue.id, link, actor);
  return { link, issue: updated };
}

// ---------------------------------------------------------------- webhooks

export const WEBHOOK_EVENTS = ['issue.created', 'issue.regressed', 'issue.resolved', 'issue.ignored', 'issue.assigned', 'issue.alert', 'issue.commented'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

const EVENT_OF: Record<string, WebhookEvent> = {
  first_seen: 'issue.created',
  regression: 'issue.regressed',
  resolved: 'issue.resolved',
  ignored: 'issue.ignored',
  assigned: 'issue.assigned',
  alert: 'issue.alert',
  comment: 'issue.commented',
};

const WEBHOOK_CURSOR = 'webhooks';
/** Activity is delivered once it's this old, so rows of concurrent writers aren't skipped. */
const WEBHOOK_LAG_MS = 2000;

export const signPayload = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

type WebhookRow = typeof etWebhooks.$inferSelect;

async function post(ctx: Ctx, hook: WebhookRow, event: string, deliveryId: string, payload: unknown): Promise<{ status: number | null; error: string | null }> {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'Opsvorn-Webhooks/1', 'x-opsvorn-event': event, 'x-opsvorn-delivery': deliveryId };
  if (hook.secret) {
    try {
      headers['x-opsvorn-signature'] = signPayload(openValue(ctx.secret, hook.secret), body);
    } catch {
      return { status: null, error: 'webhook secret could not be decrypted' };
    }
  }
  try {
    const res = await guardedFetch(hook.url, { method: 'POST', headers: headers, body, signal: AbortSignal.timeout(10_000), redirect: 'manual' });
    await res.arrayBuffer().catch(() => undefined);
    return { status: res.status, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { status: null, error: String(err instanceof Error ? err.message : err).slice(0, 500) };
  }
}

async function record(ctx: Pick<Ctx, 'db'>, hook: WebhookRow, r: { status: number | null; error: string | null }) {
  await ctx.db.update(etWebhooks).set({ lastStatus: r.status, lastError: r.error, lastDeliveryAt: new Date() }).where(eq(etWebhooks.id, hook.id));
}

/** Sends a test delivery to one webhook. */
export async function testWebhook(ctx: Ctx, hook: WebhookRow) {
  const id = randomUUID();
  const r = await post(ctx, hook, 'ping', id, { id, event: 'ping', ts: new Date().toISOString(), message: 'Test delivery from Opsvorn error tracking' });
  await record(ctx, hook, r);
  return r;
}

/** Delivers issue activity to webhooks (the runtime loop's tick). Returns deliveries attempted. */
export async function deliverWebhooks(ctx: Ctx, opts: { now?: number; lagMs?: number; limit?: number } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  const lag = opts.lagMs ?? WEBHOOK_LAG_MS;
  const cur = await getCursor(ctx, WEBHOOK_CURSOR);
  if (!cur) {
    await setCursor(ctx, WEBHOOK_CURSOR, `${new Date(now - lag).toISOString()}|00000000-0000-0000-0000-000000000000`);
    return 0;
  }
  const [afterTs, afterId] = cur.split('|');
  const list = await ctx.db
    .select({ id: etActivity.id, issueId: etActivity.issueId, kind: etActivity.kind, ts: etActivity.ts, actor: etActivity.actor, text: etActivity.text, data: etActivity.data, cursor: sql<string>`${etActivity.ts}::text` })
    .from(etActivity)
    .where(
      and(
        inArray(etActivity.kind, Object.keys(EVENT_OF)),
        sql`(${etActivity.ts}, ${etActivity.id}) > (${afterTs}::timestamptz, ${afterId ?? '00000000-0000-0000-0000-000000000000'}::uuid)`,
        sql`${etActivity.ts} <= ${new Date(now - lag).toISOString()}::timestamptz`,
      ),
    )
    .orderBy(asc(etActivity.ts), asc(etActivity.id))
    .limit(opts.limit ?? 200);
  if (!list.length) return 0;
  const last = list[list.length - 1]!;
  const hooks = await ctx.db.select().from(etWebhooks).where(eq(etWebhooks.enabled, true));
  let sent = 0;
  if (hooks.length) {
    const issues = await ctx.db
      .select()
      .from(etIssues)
      .where(
        inArray(
          etIssues.id,
          [...new Set(list.map((a) => a.issueId))],
        ),
      );
    const names = await assigneeNames(ctx, issues.map((i) => i.assignee));
    const byId = new Map(issues.map((i) => [i.id, i]));
    const outcome = new Map<string, { status: number | null; error: string | null }>();
    for (const a of list) {
      const event = EVENT_OF[a.kind]!;
      const issue = byId.get(a.issueId);
      if (!issue) continue;
      const targets = hooks.filter((h) => !h.events.length || h.events.includes(event));
      if (!targets.length) continue;
      const s = summarize(issue, names, now);
      const payload = {
        id: a.id,
        event,
        ts: a.ts.toISOString(),
        issue: {
          id: s.id,
          shortId: shortRef(s.shortId),
          title: s.title,
          culprit: s.culprit,
          service: s.service,
          level: s.level,
          status: s.status,
          priority: s.priority,
          count: s.count,
          userCount: s.userCount,
          firstSeenAt: s.firstSeenAt.toISOString(),
          lastSeenAt: s.lastSeenAt.toISOString(),
          envs: s.envs,
          assignee: s.assignee,
          assigneeName: s.assigneeName,
          url: `${ctx.config.baseUrl}${issuePath(s.id)}`,
        },
        activity: { kind: a.kind, text: a.text, actor: a.actor, data: a.data },
      };
      const results = await Promise.all(targets.map((h) => post(ctx, h, event, a.id, payload).then((r) => [h.id, r] as const)));
      for (const [id, r] of results) outcome.set(id, r);
      sent += targets.length;
    }
    for (const h of hooks) {
      const r = outcome.get(h.id);
      if (r) await record(ctx, h, r);
    }
  }
  await setCursor(ctx, WEBHOOK_CURSOR, `${last.cursor}|${last.id}`);
  return sent;
}
