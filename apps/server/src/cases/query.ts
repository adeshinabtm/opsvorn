// Reading cases: filtered lists (SQL filters, SLA-aware sorting), the detail view, facets, CSV
// export and analytics.
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { alerts, caseActivity, caseAttachments, caseComments, caseConnections, caseLinks, caseProjects, cases, caseTickets, caseWatchers, incidents, monitors } from '../db/schema';
import type { Ctx } from '../engine/context';
import { canView, type Viewer } from '../engine/incidents';
import { STATE_META } from '../shared/incidents';
import {
  CASE_PRIORITIES,
  CASE_SORTS,
  caseKey,
  caseSla,
  formatSlaDuration,
  linkPath,
  normalizeStatuses,
  statusDef,
  toCsv,
  type CaseActivity,
  type CaseAnalytics,
  type CaseAttachment,
  type CaseComment,
  type CaseDetail,
  type CaseFilters,
  type CaseLinkKind,
  type CaseLinkView,
  type CaseListItem,
  type CasePriority,
  type CaseProjectSummary,
  type CaseSourceKind,
  type StatusCategory,
  type TicketKind,
} from '../shared/cases';
import { caseUrl, listProjects, projectSummary, userRefs, UUID_RE, type CaseRow, type ProjectView } from './core';
import { ticketView } from './tickets';

// ------------------------------------------------------------------ SLA expressions

const nowSql = (now: Date) => sql`${now.toISOString()}::timestamptz`;
const mins = (field: 'responseMins' | 'resolveMins') => sql`nullif(${caseProjects.slas} -> ${cases.priority} ->> ${field}, '')::int`;
const due = (field: 'responseMins' | 'resolveMins') => sql`(${cases.createdAt} + ${mins(field)} * interval '1 minute')`;
const respRunning = sql`(${cases.respondedAt} is null and ${cases.closedAt} is null and ${mins('responseMins')} is not null)`;
const resRunning = sql`(${cases.closedAt} is null and ${mins('resolveMins')} is not null)`;

export function breachedSql(now: Date): SQL {
  return sql`((${respRunning} and ${due('responseMins')} < ${nowSql(now)}) or (${resRunning} and ${due('resolveMins')} < ${nowSql(now)}))`;
}

/** Breached clocks the SLA sweep hasn't recorded yet. */
export function unclaimedBreachSql(now: Date): SQL {
  const claimed = (clock: 'response' | 'resolution') => sql`${cases.breaches} @> ${JSON.stringify([clock])}::jsonb`;
  return sql`((${respRunning} and ${due('responseMins')} < ${nowSql(now)} and not ${claimed('response')}) or (${resRunning} and ${due('resolveMins')} < ${nowSql(now)} and not ${claimed('resolution')}))`;
}

function atRiskSql(now: Date): SQL {
  const n = nowSql(now);
  const risky = (field: 'responseMins' | 'resolveMins', running: SQL) =>
    sql`(${running} and ${due(field)} >= ${n} and ${due(field)} - ${n} < ${mins(field)} * interval '15 seconds')`;
  return sql`(not ${breachedSql(now)} and (${risky('responseMins', respRunning)} or ${risky('resolveMins', resRunning)}))`;
}

const nextDueSql = sql`least(case when ${respRunning} then ${due('responseMins')} end, case when ${resRunning} then ${due('resolveMins')} end)`;

// ------------------------------------------------------------------ filters

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

function filterConditions(f: CaseFilters, projects: ProjectView[], viewer: Viewer, now: Date): SQL[] {
  const where: SQL[] = [];
  if (f.projectId) where.push(eq(cases.projectId, f.projectId));
  else where.push(eq(caseProjects.archived, false));
  if (f.statuses?.length) where.push(inArray(cases.status, f.statuses));
  if (f.categories?.length) {
    const parts = projects
      .map((p) => {
        const keys = p.statuses.filter((s) => f.categories!.includes(s.category)).map((s) => s.key);
        return keys.length ? and(eq(cases.projectId, p.row.id), inArray(cases.status, keys)) : undefined;
      })
      .filter((x): x is SQL => Boolean(x));
    where.push(parts.length ? or(...parts)! : sql`false`);
  }
  if (f.priorities?.length) where.push(inArray(cases.priority, f.priorities));
  if (f.assignees?.length) {
    const ids = f.assignees.map((a) => (a === 'me' ? viewer.id : a)).filter((a) => UUID_RE.test(a));
    const parts: SQL[] = [];
    if (ids.length) parts.push(inArray(cases.assigneeId, ids));
    if (f.assignees.includes('none')) parts.push(isNull(cases.assigneeId));
    where.push(parts.length ? or(...parts)! : sql`false`);
  }
  if (f.teams?.length) where.push(inArray(cases.team, f.teams));
  if (f.labels?.length) where.push(or(...f.labels.map((l) => sql`${cases.labels} @> ${JSON.stringify([l])}::jsonb`))!);
  if (f.sources?.length) where.push(inArray(sql`${cases.source} ->> 'kind'`, f.sources));
  if (f.sla === 'breached') where.push(breachedSql(now));
  if (f.sla === 'at_risk') where.push(atRiskSql(now));
  if (f.watching) where.push(sql`exists (select 1 from case_watchers w where w.case_id = ${cases.id} and w.user_id = ${viewer.id})`);
  const q = f.q?.trim();
  if (q) {
    const like = `%${escapeLike(q)}%`;
    const key = /^([A-Za-z][A-Za-z0-9]{1,9})-(\d+)$/.exec(q);
    const parts: SQL[] = [sql`${cases.title} ilike ${like}`, sql`${cases.description} ilike ${like}`];
    if (key) parts.push(and(eq(caseProjects.key, key[1]!.toUpperCase()), eq(cases.number, Number(key[2])))!);
    else if (/^\d+$/.test(q)) parts.push(eq(cases.number, Number(q)));
    where.push(or(...parts)!);
  }
  return where;
}

function orderBy(sort: CaseFilters['sort']): SQL[] {
  switch (sort) {
    case 'created':
      return [desc(cases.createdAt)];
    case 'priority':
      return [asc(cases.priority), desc(cases.updatedAt)];
    case 'sla':
      return [sql`${nextDueSql} asc nulls last`, asc(cases.priority), desc(cases.updatedAt)];
    case 'due':
      return [sql`${cases.dueAt} asc nulls last`, desc(cases.updatedAt)];
    default:
      return [desc(cases.updatedAt)];
  }
}

export function parseSort(s: unknown): CaseFilters['sort'] {
  return CASE_SORTS.includes(s as never) ? (s as CaseFilters['sort']) : 'updated';
}

// ------------------------------------------------------------------ list

async function decorate(ctx: Ctx, rows: CaseRow[], projects: Map<string, ProjectView>, now: number): Promise<CaseListItem[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const refs = await userRefs(
    ctx.db,
    rows.map((r) => r.assigneeId),
  );
  const tickets = await ctx.db
    .select({ caseId: caseTickets.caseId, kind: caseConnections.kind, key: caseTickets.externalKey, url: caseTickets.url, status: caseTickets.remoteStatus })
    .from(caseTickets)
    .innerJoin(caseConnections, eq(caseConnections.id, caseTickets.connectionId))
    .where(inArray(caseTickets.caseId, ids));
  const commentCounts = await ctx.db
    .select({ caseId: caseComments.caseId, n: sql<number>`count(*)::int` })
    .from(caseComments)
    .where(inArray(caseComments.caseId, ids))
    .groupBy(caseComments.caseId);
  const linkCounts = await ctx.db
    .select({ caseId: caseLinks.caseId, n: sql<number>`count(*)::int` })
    .from(caseLinks)
    .where(inArray(caseLinks.caseId, ids))
    .groupBy(caseLinks.caseId);
  const cc = new Map(commentCounts.map((r) => [r.caseId, r.n]));
  const lc = new Map(linkCounts.map((r) => [r.caseId, r.n]));
  return rows.map((r) => {
    const p = projects.get(r.projectId)!;
    const def = statusDef(p.statuses, r.status);
    return {
      id: r.id,
      key: caseKey(p.row.key, r.number),
      number: r.number,
      projectId: r.projectId,
      projectKey: p.row.key,
      title: r.title,
      status: r.status,
      statusName: def.name,
      statusColor: def.color,
      category: def.category,
      priority: r.priority as CasePriority,
      assignee: r.assigneeId ? (refs.get(r.assigneeId) ?? null) : null,
      team: r.team,
      labels: r.labels,
      dueAt: r.dueAt?.toISOString() ?? null,
      source: r.source ?? { kind: 'manual' },
      sla: caseSla(r, p.slas, now),
      tickets: tickets.filter((t) => t.caseId === r.id).map((t) => ({ kind: t.kind as TicketKind, key: t.key, url: t.url, status: t.status })),
      comments: cc.get(r.id) ?? 0,
      links: lc.get(r.id) ?? 0,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      closedAt: r.closedAt?.toISOString() ?? null,
    };
  });
}

export async function listCases(ctx: Ctx, f: CaseFilters, viewer: Viewer, page: { limit: number; offset: number }): Promise<{ items: CaseListItem[]; total: number }> {
  const now = new Date();
  const projects = await listProjects(ctx.db, true);
  const where = and(...filterConditions(f, projects, viewer, now));
  const [count] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(cases)
    .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
    .where(where);
  const rows = await ctx.db
    .select({ c: cases })
    .from(cases)
    .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
    .where(where)
    .orderBy(...orderBy(f.sort))
    .limit(page.limit)
    .offset(page.offset);
  const items = await decorate(
    ctx,
    rows.map((r) => r.c),
    new Map(projects.map((p) => [p.row.id, p])),
    now.getTime(),
  );
  return { items, total: count?.n ?? 0 };
}

export async function listItem(ctx: Ctx, row: CaseRow, project: ProjectView): Promise<CaseListItem> {
  const [item] = await decorate(ctx, [row], new Map([[project.row.id, project]]), Date.now());
  return item!;
}

// ------------------------------------------------------------------ project counts

export async function projectSummaries(ctx: Ctx, includeArchived: boolean): Promise<CaseProjectSummary[]> {
  const projects = await listProjects(ctx.db, includeArchived);
  const byStatus = await ctx.db
    .select({ projectId: cases.projectId, status: cases.status, n: sql<number>`count(*)::int` })
    .from(cases)
    .groupBy(cases.projectId, cases.status);
  const breached = await ctx.db
    .select({ projectId: cases.projectId, n: sql<number>`count(*)::int` })
    .from(cases)
    .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
    .where(breachedSql(new Date()))
    .groupBy(cases.projectId);
  return projects.map((p) => {
    const counts = { open: 0, active: 0, done: 0, breached: breached.find((b) => b.projectId === p.row.id)?.n ?? 0 };
    for (const r of byStatus.filter((s) => s.projectId === p.row.id)) counts[statusDef(p.statuses, r.status).category] += r.n;
    return projectSummary(p, counts);
  });
}

export async function oneProjectSummary(ctx: Ctx, p: ProjectView): Promise<CaseProjectSummary> {
  return (await projectSummaries(ctx, true)).find((s) => s.id === p.row.id) ?? projectSummary(p);
}

// ------------------------------------------------------------------ detail

async function linkViews(ctx: Ctx, caseId: string, viewer: Viewer): Promise<CaseLinkView[]> {
  const links = await ctx.db.select().from(caseLinks).where(eq(caseLinks.caseId, caseId)).orderBy(asc(caseLinks.createdAt));
  const ofKind = (k: CaseLinkKind) => links.filter((l) => l.kind === k).map((l) => l.ref);
  const alertIds = ofKind('alert').map(Number).filter(Number.isInteger);
  const alertRows = alertIds.length ? await ctx.db.select({ id: alerts.id, status: alerts.status }).from(alerts).where(inArray(alerts.id, alertIds)) : [];
  const incidentRows = ofKind('incident').length ? await ctx.db.select().from(incidents).where(inArray(incidents.id, ofKind('incident'))) : [];
  const monitorRows = ofKind('monitor').length ? await ctx.db.select({ id: monitors.id, status: monitors.status }).from(monitors).where(inArray(monitors.id, ofKind('monitor'))) : [];
  const caseRows = ofKind('case').length
    ? await ctx.db
        .select({ c: cases, p: caseProjects })
        .from(cases)
        .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
        .where(inArray(cases.id, ofKind('case')))
    : [];
  const visible = new Map<string, boolean>();
  for (const i of incidentRows) visible.set(i.id, await canView(ctx, i, viewer));
  return links.map((l) => {
    let status: string | null = null;
    let title = l.title;
    if (l.kind === 'alert') status = alertRows.find((a) => String(a.id) === l.ref)?.status ?? 'deleted';
    if (l.kind === 'monitor') status = monitorRows.find((m) => m.id === l.ref)?.status ?? 'deleted';
    if (l.kind === 'incident') {
      const i = incidentRows.find((x) => x.id === l.ref);
      if (!i) status = 'deleted';
      else {
        status = i.state && i.state in STATE_META ? i.state : 'active';
        title = visible.get(i.id) ? `INC-${i.number} ${i.title}` : `INC-${i.number} (private incident)`;
      }
    }
    let url = l.url ?? linkPath(l.kind as CaseLinkKind, l.ref);
    const inc = l.kind === 'incident' ? incidentRows.find((x) => x.id === l.ref) : undefined;
    if (inc) url = `/incidents/INC-${inc.number}`;
    if (l.kind === 'case') {
      const hit = caseRows.find((x) => x.c.id === l.ref);
      if (!hit) status = 'deleted';
      else {
        const def = statusDef(normalizeStatuses(hit.p.statuses), hit.c.status);
        const key = caseKey(hit.p.key, hit.c.number);
        status = def.name;
        title = `${key} ${hit.c.title}`;
        url = `/cases/${key}`;
      }
    }
    return { id: l.id, kind: l.kind as CaseLinkKind, ref: l.ref, title, url: url || null, status, createdAt: l.createdAt.toISOString() };
  });
}

export async function caseDetail(ctx: Ctx, row: CaseRow, project: ProjectView, viewer: Viewer): Promise<CaseDetail> {
  const base = await listItem(ctx, row, project);
  const comments = await ctx.db.select().from(caseComments).where(eq(caseComments.caseId, row.id)).orderBy(asc(caseComments.createdAt)).limit(1000);
  const activity = await ctx.db.select().from(caseActivity).where(eq(caseActivity.caseId, row.id)).orderBy(desc(caseActivity.seq)).limit(500);
  const watchers = await ctx.db.select({ userId: caseWatchers.userId }).from(caseWatchers).where(eq(caseWatchers.caseId, row.id));
  const attachments = await ctx.db
    .select({
      id: caseAttachments.id,
      name: caseAttachments.name,
      contentType: caseAttachments.contentType,
      size: caseAttachments.size,
      uploadedBy: caseAttachments.uploadedBy,
      createdAt: caseAttachments.createdAt,
    })
    .from(caseAttachments)
    .where(eq(caseAttachments.caseId, row.id))
    .orderBy(asc(caseAttachments.createdAt));
  const tickets = await ctx.db
    .select({ t: caseTickets, c: caseConnections })
    .from(caseTickets)
    .innerJoin(caseConnections, eq(caseConnections.id, caseTickets.connectionId))
    .where(eq(caseTickets.caseId, row.id))
    .orderBy(asc(caseTickets.createdAt));
  const refs = await userRefs(ctx.db, [
    row.createdBy,
    ...comments.map((c) => c.authorId),
    ...activity.map((a) => a.actorId),
    ...watchers.map((w) => w.userId),
    ...attachments.map((a) => a.uploadedBy),
  ]);
  const ref = (id: string | null) => (id ? (refs.get(id) ?? null) : null);
  const commentsList: CaseComment[] = comments.map((c) => ({
    id: c.id,
    author: ref(c.authorId),
    authorName: c.authorName,
    body: c.body,
    source: c.source as CaseComment['source'],
    mentions: c.mentions,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  }));
  const activityList: CaseActivity[] = activity.reverse().map((a) => ({
    id: a.id,
    type: a.type,
    body: a.body,
    meta: a.meta,
    actor: ref(a.actorId),
    actorName: a.actorName,
    createdAt: a.createdAt.toISOString(),
  }));
  const attachmentsList: CaseAttachment[] = attachments.map((a) => ({
    id: a.id,
    name: a.name,
    contentType: a.contentType,
    size: a.size,
    uploadedBy: ref(a.uploadedBy),
    createdAt: a.createdAt.toISOString(),
  }));
  const summaries = await projectSummaries(ctx, true);
  return {
    ...base,
    description: row.description,
    project: summaries.find((s) => s.id === project.row.id) ?? projectSummary(project),
    createdBy: ref(row.createdBy),
    respondedAt: row.respondedAt?.toISOString() ?? null,
    linksList: await linkViews(ctx, row.id, viewer),
    commentsList,
    activity: activityList,
    watchers: watchers.map((w) => ref(w.userId)).filter((u): u is NonNullable<typeof u> => Boolean(u)),
    attachments: attachmentsList,
    ticketsList: tickets.map(({ t, c }) => ticketView(t, c)),
    watching: watchers.some((w) => w.userId === viewer.id),
  };
}

// ------------------------------------------------------------------ facets and export

export async function caseFacets(ctx: Ctx): Promise<{ labels: Array<{ label: string; count: number }>; teams: string[] }> {
  const labels = await ctx.db.execute<{ label: string; count: number }>(
    sql`select l as label, count(*)::int as count from cases, jsonb_array_elements_text(cases.labels) as l group by l order by count desc, l asc limit 200`,
  );
  const teams = await ctx.db
    .selectDistinct({ team: cases.team })
    .from(cases)
    .where(isNotNull(cases.team))
    .orderBy(asc(cases.team))
    .limit(200);
  return { labels: labels.rows, teams: teams.map((t) => t.team!).filter(Boolean) };
}

const slaCell = (c: CaseListItem['sla']['response']) => {
  if (c.state === 'none') return '';
  if (c.state === 'met' || c.state === 'missed') return c.state;
  return `${c.state} (${c.remainingMs !== null ? `${c.remainingMs < 0 ? '-' : ''}${formatSlaDuration(Math.abs(c.remainingMs))}` : ''})`;
};

export async function exportCsv(ctx: Ctx, f: CaseFilters, viewer: Viewer): Promise<string> {
  const { items } = await listCases(ctx, f, viewer, { limit: 10_000, offset: 0 });
  return toCsv(
    ['Key', 'Title', 'Status', 'Priority', 'Assignee', 'Team', 'Labels', 'Source', 'Response SLA', 'Resolution SLA', 'Tickets', 'Created', 'Updated', 'Closed', 'URL'],
    items.map((c) => [
      c.key,
      c.title,
      c.statusName,
      c.priority,
      c.assignee?.name ?? '',
      c.team ?? '',
      c.labels.join(' '),
      c.source.kind,
      slaCell(c.sla.response),
      slaCell(c.sla.resolution),
      c.tickets.map((t) => t.key).join(' '),
      c.createdAt,
      c.updatedAt,
      c.closedAt ?? '',
      caseUrl(ctx, c.key),
    ]),
  );
}

// ------------------------------------------------------------------ analytics

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};
const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

/** Monday (UTC) of the week a date falls in, as YYYY-MM-DD. */
export function weekOf(d: Date): string {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
}

export async function caseAnalytics(ctx: Ctx, opts: { days: number; projectId?: string }): Promise<CaseAnalytics> {
  const now = new Date();
  const since = new Date(now.getTime() - opts.days * 86_400_000);
  const projects = await listProjects(ctx.db, true);
  const byId = new Map(projects.map((p) => [p.row.id, p]));
  const scope = opts.projectId ? eq(cases.projectId, opts.projectId) : eq(caseProjects.archived, false);

  const open = await ctx.db
    .select({ projectId: cases.projectId, status: cases.status, assigneeId: cases.assigneeId, breached: sql<boolean>`${breachedSql(now)}` })
    .from(cases)
    .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
    .where(and(scope, isNull(cases.closedAt)));
  const recent = await ctx.db
    .select({ c: cases })
    .from(cases)
    .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
    .where(and(scope, or(gte(cases.createdAt, since), gte(cases.closedAt, since))))
    .limit(20_000);
  const doneCount = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(cases)
    .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
    .where(and(scope, isNotNull(cases.closedAt)));

  const totals = { open: 0, active: 0, done: doneCount[0]?.n ?? 0, created: 0, closed: 0, breachedOpen: 0 };
  for (const o of open) {
    const p = byId.get(o.projectId);
    const cat = p ? statusDef(p.statuses, o.status).category : 'open';
    if (cat === 'active') totals.active += 1;
    else totals.open += 1;
    if (o.breached) totals.breachedOpen += 1;
  }

  const created = recent.map((r) => r.c).filter((c) => c.createdAt >= since);
  const closed = recent.map((r) => r.c).filter((c) => c.closedAt && c.closedAt >= since);
  totals.created = created.length;
  totals.closed = closed.length;

  const dur = (c: CaseRow) => c.closedAt!.getTime() - c.createdAt.getTime();
  const byPriority = CASE_PRIORITIES.map((priority) => {
    const xs = closed.filter((c) => c.priority === priority).map(dur);
    return { priority, closed: xs.length, medianMs: median(xs), meanMs: mean(xs) };
  });
  const byProject = projects
    .filter((p) => !opts.projectId || p.row.id === opts.projectId)
    .map((p) => {
      const xs = closed.filter((c) => c.projectId === p.row.id).map(dur);
      return { projectId: p.row.id, key: p.row.key, name: p.row.name, closed: xs.length, medianMs: median(xs), meanMs: mean(xs) };
    });
  const matrix = byProject.flatMap((p) =>
    CASE_PRIORITIES.map((priority) => {
      const xs = closed.filter((c) => c.projectId === p.projectId && c.priority === priority).map(dur);
      return { projectId: p.projectId, priority, closed: xs.length, medianMs: median(xs) };
    }),
  );

  const sla = { response: { met: 0, missed: 0 }, resolution: { met: 0, missed: 0 } };
  for (const c of created) {
    const p = byId.get(c.projectId);
    if (!p) continue;
    const s = caseSla(c, p.slas, now.getTime());
    if (s.response.state === 'met') sla.response.met += 1;
    if (s.response.state === 'missed' || s.response.state === 'breached') sla.response.missed += 1;
    if (s.resolution.state === 'met') sla.resolution.met += 1;
    if (s.resolution.state === 'missed' || s.resolution.state === 'breached') sla.resolution.missed += 1;
  }

  const weeks: CaseAnalytics['weeks'] = [];
  const first = new Date(weekOf(since));
  for (let d = first; d <= now; d = new Date(d.getTime() + 7 * 86_400_000)) weeks.push({ week: d.toISOString().slice(0, 10), created: 0, closed: 0 });
  const weekIdx = new Map(weeks.map((w, i) => [w.week, i]));
  for (const c of created) {
    const i = weekIdx.get(weekOf(c.createdAt));
    if (i !== undefined) weeks[i]!.created += 1;
  }
  for (const c of closed) {
    const i = weekIdx.get(weekOf(c.closedAt!));
    if (i !== undefined) weeks[i]!.closed += 1;
  }

  const assigneeCounts = new Map<string | null, number>();
  for (const o of open) assigneeCounts.set(o.assigneeId, (assigneeCounts.get(o.assigneeId) ?? 0) + 1);
  const refs = await userRefs(ctx.db, [...assigneeCounts.keys()]);
  const byAssignee = [...assigneeCounts.entries()]
    .map(([id, n]) => ({ user: id ? (refs.get(id) ?? null) : null, open: n }))
    .sort((a, b) => b.open - a.open)
    .slice(0, 15);

  const labelCounts = new Map<string, number>();
  const sourceCounts = new Map<CaseSourceKind, number>();
  for (const c of created) {
    for (const l of c.labels) labelCounts.set(l, (labelCounts.get(l) ?? 0) + 1);
    const k = (c.source?.kind ?? 'manual') as CaseSourceKind;
    sourceCounts.set(k, (sourceCounts.get(k) ?? 0) + 1);
  }

  return {
    rangeDays: opts.days,
    totals,
    mttr: { overallMs: median(closed.map(dur)), byPriority, byProject, matrix },
    sla,
    weeks,
    byAssignee,
    labels: [...labelCounts.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 12),
    sources: [...sourceCounts.entries()].map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count),
  };
}
