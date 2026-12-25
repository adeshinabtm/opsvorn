// Jira issues and ServiceNow records synced with cases (two-way: status, priority, title, comments)
// and with incidents (updates mirrored out, status and comments mirrored in as timeline entries).
import { and, asc, eq, isNotNull, max, or, sql } from 'drizzle-orm';
import { caseComments, caseConnections, cases, caseTickets, incidents, incidentTimeline } from '../db/schema';
import type { Ctx } from '../engine/context';
import { addTimeline, keyOf } from '../engine/incident-core';
import { touchIncident } from '../engine/incidents';
import { badRequest, conflict, errorMessage, HttpError, notFound } from '../lib/util';
import {
  CONNECTION_META,
  DEFAULT_JIRA_SYNC,
  DEFAULT_SERVICENOW_SYNC,
  inboundStatus,
  jiraCategory,
  PRIORITY_META,
  SERVICENOW_STATES,
  statusDef,
  TICKET_KINDS,
  type CasePriority,
  type CaseTicket,
  type ProjectSync,
  type StatusCategory,
  type TicketKind,
} from '../shared/cases';
import { getConnection, markConnection, openConnection, type OpenConnection } from './connections';
import { addActivity, caseUrl, casesTrack, keyOfCase, loadProject, SYSTEM, type CaseActor, type CaseRow, type ProjectView } from './core';
import { basicAuth, callJson, isGone, RemoteError, trimUrl } from './http';
import { jiraComment, jiraComments, jiraCreateIssue, jiraIssue, jiraTransition, jiraUpdateFields, BRAND_MARK, isBrandComment } from './jira';
import { snCreate, snGet, snJournal, snPatch, snRecordUrl, urgencyImpact } from './servicenow';
import { addComment, updateCase, type CaseChange } from './store';

export type TicketRow = typeof caseTickets.$inferSelect;
type IncidentRow = typeof incidents.$inferSelect;
type CommentRow = typeof caseComments.$inferSelect;

/** The remote rejected this one request (unknown issue, invalid field) rather than failing as a whole. */
const requestFault = (err: unknown) => err instanceof RemoteError && err.status !== null && [400, 404, 409, 422].includes(err.status);

const remote = (kind: string, err: unknown) =>
  err instanceof HttpError ? err : new HttpError(requestFault(err) ? 400 : 502, `${CONNECTION_META[kind as TicketKind]?.label ?? kind}: ${errorMessage(err)}`);

/** Whether a failure says something about the connection itself (credentials, reachability) rather than this one request. */
const connectionFault = (err: unknown) => !(err instanceof HttpError && err.statusCode < 500) && !requestFault(err);

/** The sync settings that apply between a project and a connection (project settings, or the defaults). */
function syncFor(project: ProjectView, conn: OpenConnection): ProjectSync {
  if (project.sync.connectionId === conn.row.id) return project.sync;
  const d = conn.kind === 'jira' ? DEFAULT_JIRA_SYNC : DEFAULT_SERVICENOW_SYNC;
  return { connectionId: conn.row.id, ...d };
}

const CATEGORY_DEFAULT: Record<TicketKind, Record<StatusCategory, string>> = {
  jira: { open: 'To Do', active: 'In Progress', done: 'Done' },
  servicenow: { open: '1', active: '2', done: '6' },
};

function outStatus(project: ProjectView, conn: OpenConnection, statusKey: string): string {
  const sync = syncFor(project, conn);
  return sync.statusMap[statusKey] || CATEGORY_DEFAULT[conn.kind as TicketKind][statusDef(project.statuses, statusKey).category];
}

export function ticketView(t: TicketRow, conn: { name: string; kind: string }): CaseTicket {
  return {
    id: t.id,
    connectionId: t.connectionId,
    connectionName: conn.name,
    kind: conn.kind as TicketKind,
    externalKey: t.externalKey,
    url: t.url,
    status: t.remoteStatus,
    syncedAt: t.syncedAt?.toISOString() ?? null,
    error: t.error,
    createdAt: t.createdAt.toISOString(),
  };
}

async function openTicketConnection(ctx: Ctx, connectionId: string): Promise<OpenConnection> {
  const row = await getConnection(ctx, connectionId);
  if (!TICKET_KINDS.includes(row.kind as TicketKind)) throw badRequest('Pick a Jira or ServiceNow connection');
  if (!row.enabled) throw badRequest(`The connection "${row.name}" is disabled`);
  return openConnection(ctx, row);
}

async function setTicket(ctx: Ctx, id: string, patch: Partial<TicketRow>): Promise<void> {
  await ctx.db
    .update(caseTickets)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(caseTickets.id, id));
}

/** Finds an existing remote ticket by key (Jira issue key, ServiceNow number or sys_id). */
async function lookupRemote(conn: OpenConnection, ref: string): Promise<{ externalId: string; externalKey: string; url: string; status: string | null }> {
  if (conn.kind === 'jira') {
    const issue = await jiraIssue(conn, ref.trim().toUpperCase());
    return { externalId: issue.id, externalKey: issue.key, url: `${trimUrl(conn.config.baseUrl)}/browse/${issue.key}`, status: issue.status };
  }
  const isSysId = /^[0-9a-f]{32}$/i.test(ref.trim());
  const res = await callJson<{ result?: Array<{ sys_id: string; number: string; state?: string }> }>(`${trimUrl(conn.config.instanceUrl)}/api/now/table/incident`, {
    headers: { authorization: basicAuth(String(conn.config.username ?? ''), conn.secrets.password ?? '') },
    query: { sysparm_query: isSysId ? `sys_id=${ref.trim()}` : `number=${ref.trim().toUpperCase()}`, sysparm_limit: 1, sysparm_fields: 'sys_id,number,state' },
  });
  const r = res?.result?.[0];
  if (!r) throw notFound('ServiceNow record');
  return { externalId: r.sys_id, externalKey: r.number, url: snRecordUrl(conn, r.sys_id), status: r.state ?? null };
}

/** The status a new Jira issue starts in, so the first poll or webhook isn't mistaken for a change. */
const initialStatus = (conn: OpenConnection, key: string) =>
  jiraIssue(conn, key).then(
    (i) => i.status,
    () => null,
  );

/** True when no key is asked for or it names the ticket already linked. */
function sameRef(t: TicketRow, ref: string | undefined): boolean {
  const r = ref?.trim().toUpperCase();
  return !r || r === t.externalKey.toUpperCase() || r === t.externalId.toUpperCase();
}

/** Stores a new ticket link; a remote ticket syncs with one case or incident only. */
async function insertTicket(ctx: Ctx, values: typeof caseTickets.$inferInsert): Promise<TicketRow> {
  const [t] = await ctx.db.insert(caseTickets).values(values).onConflictDoNothing().returning();
  if (t) return t;
  const [taken] = await ctx.db
    .select({ caseId: caseTickets.caseId, incidentId: caseTickets.incidentId })
    .from(caseTickets)
    .where(and(eq(caseTickets.connectionId, values.connectionId), eq(caseTickets.externalId, values.externalId)));
  let owner = 'another case or incident';
  if (taken?.caseId) {
    const [c] = await ctx.db.select().from(cases).where(eq(cases.id, taken.caseId));
    if (c) owner = keyOfCase((await loadProject(ctx.db, c.projectId)).row, c);
  } else if (taken?.incidentId) {
    const [inc] = await ctx.db.select().from(incidents).where(eq(incidents.id, taken.incidentId));
    if (inc) owner = keyOf(inc);
  }
  throw conflict(`${values.externalKey} is already linked to ${owner}`);
}

// ------------------------------------------------------------------ cases → tickets

/** Opens a Jira issue / ServiceNow record for a case, or links an existing one (externalKey). */
export async function createCaseTicket(ctx: Ctx, caseId: string, connectionId: string | null, actor: CaseActor, externalKey?: string): Promise<TicketRow> {
  return ctx.mutex.run(`case-ticket:${caseId}`, async () => {
    const [c] = await ctx.db.select().from(cases).where(eq(cases.id, caseId));
    if (!c) throw notFound('Case');
    const project = await loadProject(ctx.db, c.projectId);
    const connId = connectionId ?? project.sync.connectionId;
    if (!connId) throw badRequest('Pick a Jira or ServiceNow connection (or set one in the project sync settings)');
    const [existing] = await ctx.db
      .select()
      .from(caseTickets)
      .where(and(eq(caseTickets.caseId, c.id), eq(caseTickets.connectionId, connId)));
    if (existing) {
      if (!sameRef(existing, externalKey)) throw conflict(`${keyOfCase(project.row, c)} already syncs with ${existing.externalKey}; unlink it first`);
      return existing;
    }
    const conn = await openTicketConnection(ctx, connId);
    const sync = syncFor(project, conn);
    const key = keyOfCase(project.row, c);
    const url = caseUrl(ctx, key);
    let created: { externalId: string; externalKey: string; url: string; status: string | null };
    try {
      if (externalKey?.trim()) {
        created = await lookupRemote(conn, externalKey);
      } else if (conn.kind === 'jira') {
        const projectKey = sync.projectKey || String(conn.config.projectKey || '');
        if (!projectKey) throw badRequest(`Set the Jira project for ${project.row.key} (project sync settings) or on the connection`);
        const issue = await jiraCreateIssue(conn, {
          projectKey,
          issueType: sync.issueType || String(conn.config.issueType || 'Task'),
          summary: `[${key}] ${c.title}`,
          description: `${c.description.trim() || c.title}\n\nPriority: ${c.priority} (${PRIORITY_META[c.priority as CasePriority]?.label ?? ''})\nOpsvorn case ${key}: ${url}`,
          labels: [...c.labels, 'opsvorn'],
          priority: sync.priorityMap[c.priority as CasePriority],
          extraFields: sync.extraFields,
        });
        created = { externalId: issue.id, externalKey: issue.key, url: issue.url, status: await initialStatus(conn, issue.key) };
      } else {
        const rec = await snCreate(conn, {
          shortDescription: `[${key}] ${c.title}`,
          description: `${c.description.trim() || c.title}\n\nOpsvorn case ${key}: ${url}`,
          priority: sync.priorityMap[c.priority as CasePriority],
          assignmentGroup: sync.assignmentGroup || String(conn.config.assignmentGroup || '') || undefined,
          category: String(conn.config.category || '') || undefined,
          correlationId: `opsvorn:case:${c.id}`,
          extraFields: sync.extraFields,
        });
        created = { externalId: rec.sysId, externalKey: rec.number, url: rec.url, status: '1' };
      }
    } catch (err) {
      if (connectionFault(err)) await markConnection(ctx, conn.row.id, errorMessage(err));
      await addActivity(ctx.db, c.id, { type: 'ticket', body: `Could not open a ${CONNECTION_META[conn.kind].label} ticket: ${errorMessage(err)}`, meta: { error: true }, actor });
      throw remote(conn.kind, err);
    }
    await markConnection(ctx, conn.row.id, null);
    const t = await insertTicket(ctx, { connectionId: conn.row.id, caseId: c.id, ...created, remoteStatus: created.status, syncedAt: new Date() });
    await addActivity(ctx.db, c.id, {
      type: 'ticket',
      body: `${actor.name} ${externalKey ? 'linked' : 'opened'} ${created.externalKey} in ${CONNECTION_META[conn.kind].label}`,
      meta: { ticketId: t.id, url: created.url, key: created.externalKey },
      actor,
    });
    return t;
  });
}

/** Opens a ticket for a new case when the project syncs automatically from this priority up. */
export function autoCreateTicket(ctx: Ctx, row: CaseRow, project: ProjectView): void {
  const { connectionId, autoCreate } = project.sync;
  if (!connectionId || !autoCreate) return;
  if ((PRIORITY_META[row.priority as CasePriority]?.rank ?? 9) > PRIORITY_META[autoCreate].rank) return;
  casesTrack(ctx, 'auto ticket', () => createCaseTicket(ctx, row.id, connectionId, SYSTEM));
}

/** Pushes status, priority and title changes of a case to its tickets (not back to where they came from). */
export function syncCaseChange(ctx: Ctx, row: CaseRow, project: ProjectView, changes: CaseChange[], actor: CaseActor): void {
  const relevant = changes.filter((c) => c.field === 'status' || c.field === 'priority' || c.field === 'title');
  if (!relevant.length) return;
  casesTrack(ctx, 'ticket sync', async () => {
    const tickets = await ctx.db.select().from(caseTickets).where(eq(caseTickets.caseId, row.id));
    for (const t of tickets) {
      if (actor.connectionId === t.connectionId) continue;
      let conn: OpenConnection;
      try {
        conn = await openTicketConnection(ctx, t.connectionId);
      } catch {
        continue;
      }
      const sync = syncFor(project, conn);
      try {
        let remoteStatus = t.remoteStatus;
        let note: string | null = null;
        if (conn.kind === 'jira') {
          const fields: Record<string, unknown> = {};
          for (const ch of relevant) {
            if (ch.field === 'title') fields.summary = `[${keyOfCase(project.row, row)}] ${row.title}`;
            if (ch.field === 'priority' && sync.priorityMap[row.priority as CasePriority]) fields.priority = { name: sync.priorityMap[row.priority as CasePriority] };
          }
          if (Object.keys(fields).length) await jiraUpdateFields(conn, t.externalKey, fields);
          const target = outStatus(project, conn, row.status);
          // Two Opsvorn statuses can map to one Jira status; there is no transition to where the issue already is.
          if (relevant.some((c) => c.field === 'status') && target.toLowerCase() !== (t.remoteStatus ?? '').toLowerCase()) {
            if (await jiraTransition(conn, t.externalKey, target)) remoteStatus = target;
            else note = `No Jira transition to "${target}" from the current status`;
          }
        } else {
          const fields: Record<string, unknown> = {};
          for (const ch of relevant) {
            if (ch.field === 'title') fields.short_description = `[${keyOfCase(project.row, row)}] ${row.title}`.slice(0, 160);
            if (ch.field === 'priority') Object.assign(fields, urgencyImpact(sync.priorityMap[row.priority as CasePriority]));
            if (ch.field === 'status') {
              const state = outStatus(project, conn, row.status);
              fields.state = state;
              remoteStatus = state;
              if (state === '6' || state === '7') {
                fields.close_code = String(conn.config.closeCode || 'Solution provided');
                fields.close_notes = `Closed in Opsvorn (${keyOfCase(project.row, row)}) by ${actor.name}`;
              }
            }
          }
          if (Object.keys(fields).length) await snPatch(conn, t.externalId, fields);
        }
        await setTicket(ctx, t.id, { remoteStatus, syncedAt: new Date(), error: note });
      } catch (err) {
        await setTicket(ctx, t.id, { error: errorMessage(err).slice(0, 500) });
        ctx.log.warn(`cases: ticket ${t.externalKey} sync failed: ${errorMessage(err)}`);
      }
    }
  });
}

/** Posts a new case comment to the case's tickets. */
export function syncCaseComment(ctx: Ctx, row: CaseRow, comment: CommentRow, actor: CaseActor): void {
  casesTrack(ctx, 'ticket comment', async () => {
    const tickets = await ctx.db.select().from(caseTickets).where(eq(caseTickets.caseId, row.id));
    if (!tickets.length) return;
    const project = await loadProject(ctx.db, row.projectId);
    for (const t of tickets) {
      if (actor.connectionId === t.connectionId) continue;
      let conn: OpenConnection;
      try {
        conn = await openTicketConnection(ctx, t.connectionId);
      } catch {
        continue;
      }
      if (!syncFor(project, conn).syncComments) continue;
      const text = `${BRAND_MARK} ${comment.authorName || actor.name}: ${comment.body}`;
      try {
        if (conn.kind === 'jira') {
          const id = await jiraComment(conn, t.externalKey, text);
          if (id && !comment.externalId) {
            await ctx.db
              .update(caseComments)
              .set({ externalId: id })
              .where(eq(caseComments.id, comment.id))
              .catch(() => undefined);
          }
        } else {
          await snPatch(conn, t.externalId, { work_notes: text });
        }
        await setTicket(ctx, t.id, { syncedAt: new Date(), error: null });
      } catch (err) {
        await setTicket(ctx, t.id, { error: errorMessage(err).slice(0, 500) });
      }
    }
  });
}

// ------------------------------------------------------------------ incidents → tickets

const SEV_JIRA: Record<string, string> = { 'SEV-1': 'Highest', 'SEV-2': 'High', 'SEV-3': 'Medium', 'SEV-4': 'Low', 'SEV-5': 'Lowest' };
const SEV_SN: Record<string, string> = { 'SEV-1': '1/1', 'SEV-2': '1/2', 'SEV-3': '2/2', 'SEV-4': '3/2', 'SEV-5': '3/3' };

async function maxSeq(ctx: Ctx, incidentId: string): Promise<number> {
  const [r] = await ctx.db.select({ seq: max(incidentTimeline.seq) }).from(incidentTimeline).where(eq(incidentTimeline.incidentId, incidentId));
  return Number(r?.seq ?? 0);
}

export async function createIncidentTicket(
  ctx: Ctx,
  inc: IncidentRow,
  connectionId: string,
  actor: { userId: string | null; name: string },
  externalKey?: string,
): Promise<TicketRow> {
  return ctx.mutex.run(`incident-ticket:${inc.id}`, async () => {
    const [existing] = await ctx.db
      .select()
      .from(caseTickets)
      .where(and(eq(caseTickets.incidentId, inc.id), eq(caseTickets.connectionId, connectionId)));
    if (existing) {
      if (!sameRef(existing, externalKey)) throw conflict(`${keyOf(inc)} already syncs with ${existing.externalKey}; unlink it first`);
      return existing;
    }
    const conn = await openTicketConnection(ctx, connectionId);
    const key = keyOf(inc);
    const url = `${ctx.config.baseUrl.replace(/\/$/, '')}/incidents/${key}`;
    const description = [inc.summary.trim(), `Severity: ${inc.severity}`, `Opsvorn incident ${key}: ${url}`].filter(Boolean).join('\n\n');
    let created: { externalId: string; externalKey: string; url: string; status: string | null };
    try {
      if (externalKey?.trim()) {
        created = await lookupRemote(conn, externalKey);
      } else if (conn.kind === 'jira') {
        const projectKey = String(conn.config.projectKey || '');
        if (!projectKey) throw badRequest(`Set "Project for incident tickets" on the ${conn.row.name} connection`);
        const issue = await jiraCreateIssue(conn, {
          projectKey,
          issueType: String(conn.config.issueType || 'Task'),
          summary: `[${key}] ${inc.title}`,
          description,
          labels: ['opsvorn', 'incident', ...inc.tags.slice(0, 5)],
          priority: SEV_JIRA[inc.severity],
        });
        created = { externalId: issue.id, externalKey: issue.key, url: issue.url, status: await initialStatus(conn, issue.key) };
      } else {
        const rec = await snCreate(conn, {
          shortDescription: `[${key}] ${inc.title}`,
          description,
          priority: SEV_SN[inc.severity],
          assignmentGroup: String(conn.config.assignmentGroup || '') || undefined,
          category: String(conn.config.category || '') || undefined,
          correlationId: `opsvorn:incident:${inc.id}`,
        });
        created = { externalId: rec.sysId, externalKey: rec.number, url: rec.url, status: '1' };
      }
    } catch (err) {
      if (connectionFault(err)) await markConnection(ctx, conn.row.id, errorMessage(err));
      throw remote(conn.kind, err);
    }
    await markConnection(ctx, conn.row.id, null);
    const t = await insertTicket(ctx, { connectionId: conn.row.id, incidentId: inc.id, ...created, remoteStatus: created.status, syncedAt: new Date(), cursor: await maxSeq(ctx, inc.id) });
    const label = `${CONNECTION_META[conn.kind].label} ${created.externalKey}`;
    await addTimeline(ctx.db, inc.id, {
      type: 'link',
      key: `ticket:${t.id}`,
      body: `${actor.name} ${externalKey ? 'linked' : 'opened'} ${label}`,
      authorId: actor.userId,
      meta: { url: created.url, title: label, kind: 'other', ticketId: t.id },
    });
    await touchIncident(ctx, inc.id);
    return t;
  });
}

/** Lines for the incident timeline entries worth mirroring to chat and tickets. */
export const MIRRORED_TYPES = new Set(['state', 'severity', 'status_update', 'role']);

/**
 * Mirrors new incident timeline entries to one incident ticket as one comment and closes the ticket
 * when the incident resolves. A failed comment keeps the cursor, so the next update retries it.
 */
export async function mirrorIncidentTicket(ctx: Ctx, t: TicketRow, inc: IncidentRow, entries: Array<{ seq: number; type: string; body: string }>): Promise<void> {
  let conn: OpenConnection;
  try {
    conn = await openTicketConnection(ctx, t.connectionId);
  } catch {
    return;
  }
  const fresh = entries.filter((e) => e.seq > t.cursor && MIRRORED_TYPES.has(e.type));
  const cursor = Math.max(t.cursor, ...entries.map((e) => e.seq));
  if (fresh.length) {
    try {
      const text = `${BRAND_MARK} ${keyOf(inc)} update\n${fresh.map((e) => `- ${e.body}`).join('\n')}`;
      if (conn.kind === 'jira') await jiraComment(conn, t.externalKey, text);
      else await snPatch(conn, t.externalId, { work_notes: text });
    } catch (err) {
      await setTicket(ctx, t.id, { ...(isGone(err) ? { cursor } : {}), error: errorMessage(err).slice(0, 500) });
      return;
    }
  }
  let remoteStatus = t.remoteStatus;
  let error: string | null = null;
  if (inc.state === 'resolved' && fresh.some((e) => e.type === 'state' || e.type === 'status_update')) {
    try {
      if (conn.kind === 'jira') {
        const done = DEFAULT_JIRA_SYNC.statusMap.closed!;
        if ((t.remoteStatus ?? '').toLowerCase() === done.toLowerCase()) remoteStatus = t.remoteStatus;
        else if (await jiraTransition(conn, t.externalKey, done)) remoteStatus = done;
        else error = `No Jira transition to "${done}" from the current status`;
      } else {
        await snPatch(conn, t.externalId, {
          state: '6',
          close_code: String(conn.config.closeCode || 'Solution provided'),
          close_notes: inc.rootCause.trim() || inc.summary.trim() || `Resolved in Opsvorn (${keyOf(inc)})`,
        });
        remoteStatus = '6';
      }
    } catch (err) {
      error = errorMessage(err).slice(0, 500);
    }
  }
  await setTicket(ctx, t.id, { cursor, remoteStatus, syncedAt: new Date(), error });
}

// ------------------------------------------------------------------ tickets → Opsvorn

export interface InboundEvent {
  externalId: string | null;
  externalKey: string | null;
  status?: { name?: string | null; value?: string | null; category?: StatusCategory | null } | null;
  comment?: { id: string; body: string; authorName: string; authorId?: string | null; at?: string | null } | null;
  deleted?: boolean;
}

/** When a remote comment was written: ISO from Jira, "YYYY-MM-DD HH:MM:SS" (UTC) from the ServiceNow Table API. */
function remoteAt(value: string | null | undefined): { at?: Date } {
  if (!value) return {};
  const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
  return Number.isNaN(d.getTime()) ? {} : { at: new Date(Math.min(d.getTime(), Date.now())) };
}

const systemOf = (conn: OpenConnection, who?: string): CaseActor => ({
  userId: null,
  name: who ? `${who} (${CONNECTION_META[conn.kind].label})` : CONNECTION_META[conn.kind].label,
  via: conn.kind as 'jira' | 'servicenow',
  connectionId: conn.row.id,
});

function isEcho(conn: OpenConnection, c: NonNullable<InboundEvent['comment']>): boolean {
  if (isBrandComment(c.body)) return true;
  const self = conn.kind === 'jira' ? conn.row.identity?.accountId : conn.config.username;
  return Boolean(self && c.authorId && String(self).toLowerCase() === String(c.authorId).toLowerCase());
}

/** ServiceNow incident states → Opsvorn categories (for projects with custom statuses). */
export function snCategory(state: string | null | undefined): StatusCategory | null {
  if (state === '1') return 'open';
  if (state === '2' || state === '3') return 'active';
  if (state === '6' || state === '7' || state === '8') return 'done';
  return null;
}

const remoteLabel = (conn: OpenConnection, status: InboundEvent['status']) =>
  conn.kind === 'servicenow' ? (SERVICENOW_STATES[status?.value ?? ''] ?? status?.name ?? status?.value ?? '?') : (status?.name ?? '?');

/** Applies a status change or comment from Jira / ServiceNow to the synced cases and incidents. */
export async function applyInbound(ctx: Ctx, conn: OpenConnection, ev: InboundEvent): Promise<number> {
  const where = [ev.externalId ? eq(caseTickets.externalId, ev.externalId) : undefined, ev.externalKey ? eq(caseTickets.externalKey, ev.externalKey) : undefined].filter(
    Boolean,
  );
  if (!where.length) return 0;
  const tickets = await ctx.db
    .select()
    .from(caseTickets)
    .where(and(eq(caseTickets.connectionId, conn.row.id), or(...where)));
  for (const t of tickets) {
    if (ev.deleted) {
      await setTicket(ctx, t.id, { error: `Deleted in ${CONNECTION_META[conn.kind].label}` });
      continue;
    }
    const remoteValue = conn.kind === 'servicenow' ? (ev.status?.value ?? null) : (ev.status?.name ?? null);
    const statusChanged = Boolean(remoteValue && remoteValue !== t.remoteStatus);
    if (t.caseId) {
      const [c] = await ctx.db.select().from(cases).where(eq(cases.id, t.caseId));
      if (!c) continue;
      const project = await loadProject(ctx.db, c.projectId);
      if (statusChanged && ev.status) {
        const target = inboundStatus(syncFor(project, conn), project.statuses, ev.status);
        await setTicket(ctx, t.id, { remoteStatus: remoteValue, syncedAt: new Date(), error: null });
        if (target && target !== c.status) await updateCase(ctx, c.id, { status: target }, systemOf(conn));
      }
      if (ev.comment && !isEcho(conn, ev.comment) && syncFor(project, conn).syncComments) {
        await addComment(
          ctx,
          c,
          { body: ev.comment.body, source: conn.kind as 'jira' | 'servicenow', externalId: ev.comment.id, authorName: ev.comment.authorName, ...remoteAt(ev.comment.at) },
          systemOf(conn, ev.comment.authorName),
        );
      }
    } else if (t.incidentId) {
      const label = `${CONNECTION_META[conn.kind].label} ${t.externalKey}`;
      let touched = false;
      if (statusChanged && ev.status) {
        await setTicket(ctx, t.id, { remoteStatus: remoteValue, syncedAt: new Date(), error: null });
        touched = Boolean(
          await addTimeline(ctx.db, t.incidentId, {
            type: 'note',
            key: `ticket:${t.id}:status:${remoteValue}:${t.updatedAt.getTime()}`,
            body: `${label} moved to ${remoteLabel(conn, ev.status)}`,
            meta: { source: conn.kind, ticketId: t.id, url: t.url },
          }),
        );
      }
      if (ev.comment && !isEcho(conn, ev.comment)) {
        touched =
          Boolean(
            await addTimeline(ctx.db, t.incidentId, {
              type: 'note',
              key: `ticket:${t.id}:comment:${ev.comment.id}`,
              body: `${ev.comment.authorName} on ${label}: ${ev.comment.body}`.slice(0, 5000),
              meta: { source: conn.kind, ticketId: t.id, url: t.url },
              ...remoteAt(ev.comment.at),
            }),
          ) || touched;
      }
      if (touched) await touchIncident(ctx, t.incidentId);
    }
  }
  return tickets.length;
}

/** Fetches status and new comments of the tickets synced longest ago (for instances without webhooks). */
export async function pollTickets(ctx: Ctx, limit = 50): Promise<number> {
  const due = await ctx.db
    .select({ t: caseTickets })
    .from(caseTickets)
    .innerJoin(caseConnections, eq(caseConnections.id, caseTickets.connectionId))
    .where(and(eq(caseConnections.enabled, true), or(isNotNull(caseTickets.caseId), isNotNull(caseTickets.incidentId))))
    .orderBy(sql`${caseTickets.syncedAt} asc nulls first`, asc(caseTickets.createdAt))
    .limit(limit);
  let polled = 0;
  for (const { t } of due) {
    try {
      await refreshTicket(ctx, t);
      polled += 1;
    } catch (err) {
      await setTicket(ctx, t.id, { syncedAt: new Date(), error: errorMessage(err).slice(0, 500) });
    }
  }
  return polled;
}

export async function refreshTicket(ctx: Ctx, t: TicketRow): Promise<void> {
  const conn = await openTicketConnection(ctx, t.connectionId);
  if (conn.kind === 'jira') {
    const issue = await jiraIssue(conn, t.externalKey);
    await applyInbound(ctx, conn, { externalId: t.externalId, externalKey: t.externalKey, status: { name: issue.status, category: jiraCategory(issue.category) } });
    const comments = await jiraComments(conn, t.externalKey);
    for (const c of comments.reverse()) {
      if (t.syncedAt && c.created && new Date(c.created) < new Date(t.createdAt.getTime() - 60_000)) continue;
      await applyInbound(ctx, conn, { externalId: t.externalId, externalKey: t.externalKey, comment: { ...c, at: c.created } });
    }
  } else {
    const rec = await snGet(conn, t.externalId);
    await applyInbound(ctx, conn, {
      externalId: t.externalId,
      externalKey: t.externalKey,
      status: { value: rec.state, name: SERVICENOW_STATES[rec.state ?? ''] ?? null, category: snCategory(rec.state) },
    });
    const since = t.syncedAt ? new Date(t.syncedAt.getTime() - 5 * 60_000) : t.createdAt;
    for (const j of await snJournal(conn, t.externalId, since)) {
      await applyInbound(ctx, conn, { externalId: t.externalId, externalKey: t.externalKey, comment: { id: j.id, body: j.body, authorName: j.author, authorId: j.author, at: j.at } });
    }
  }
  await setTicket(ctx, t.id, { syncedAt: new Date(), error: null });
}

export async function deleteTicket(ctx: Ctx, where: { caseId?: string; incidentId?: string }, ticketId: string): Promise<TicketRow> {
  const [t] = await ctx.db
    .delete(caseTickets)
    .where(and(eq(caseTickets.id, ticketId), where.caseId ? eq(caseTickets.caseId, where.caseId) : eq(caseTickets.incidentId, where.incidentId!)))
    .returning();
  if (!t) throw notFound('Ticket');
  return t;
}

export { RemoteError };
