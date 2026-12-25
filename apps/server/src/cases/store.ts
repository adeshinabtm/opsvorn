import { and, eq, inArray, sql } from 'drizzle-orm';
import { pgErrorCode } from '../db/client';
import {
  alerts,
  caseActivity,
  caseConnections,
  caseAttachments,
  caseComments,
  caseLinks,
  caseProjects,
  cases,
  caseTemplates,
  caseWatchers,
  contactMethods,
  incidents,
  monitors,
  services,
  users,
} from '../db/schema';
import type { Ctx } from '../engine/context';
import { findIncident } from '../engine/incidents';
import { notifyChannels, noticeMessage } from '../notify/send';
import { providers } from '../notify/providers';
import { loadSystemSettings } from '../engine/context';
import { badRequest, conflict, errorMessage, forbidden, notFound } from '../lib/util';
import {
  CASE_LINK_KINDS,
  CASE_PRIORITIES,
  CASE_SOURCE_KINDS,
  DEFAULT_JIRA_SYNC,
  DEFAULT_SERVICENOW_SYNC,
  DEFAULT_SLAS,
  DEFAULT_STATUSES,
  emptySync,
  firstStatusOf,
  LINK_KIND_META,
  normalizeLabels,
  normalizeSlas,
  parseMentions,
  PRIORITY_META,
  priorityFromAlert,
  PROJECT_KEY_RE,
  statusDef,
  STATUS_CATEGORIES,
  STATUS_COLORS,
  statusKeyFromName,
  TICKET_KINDS,
  type CaseLinkKind,
  type CasePriority,
  type CaseSource,
  type CaseStatusDef,
  type ProjectSync,
  type SlaPolicy,
  type TicketKind,
} from '../shared/cases';
import {
  addActivity,
  assertUser,
  caseUrl,
  casesTrack,
  findCase,
  keyOfCase,
  loadProject,
  nextCaseNumber,
  projectView,
  userRef,
  UUID_RE,
  type CaseActor,
  type CaseRow,
  type ProjectRow,
  type ProjectView,
} from './core';
import { fireCaseRules } from './rules';
import { autoCreateTicket, syncCaseChange, syncCaseComment } from './tickets';

const MAX_TITLE = 300;
const MAX_DESCRIPTION = 50_000;
const MAX_COMMENT = 20_000;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

const checkPriority = (p: unknown): CasePriority => {
  if (!CASE_PRIORITIES.includes(p as CasePriority)) throw badRequest(`Unknown priority "${String(p)}" (use P1 to P5)`);
  return p as CasePriority;
};

function checkTitle(t: string | undefined): string {
  const title = (t ?? '').replace(/\s+/g, ' ').trim();
  if (!title) throw badRequest('Title is required');
  if (title.length > MAX_TITLE) throw badRequest(`Title is longer than ${MAX_TITLE} characters`);
  return title;
}

function checkDescription(d: string | undefined): string {
  const s = d ?? '';
  if (s.length > MAX_DESCRIPTION) throw badRequest('Description is too long');
  return s;
}

const checkTeam = (t: string | null | undefined) => (t === undefined ? undefined : t?.trim().slice(0, 80) || null);

// ------------------------------------------------------------------ projects

export interface ProjectInput {
  key?: string;
  name?: string;
  description?: string;
  statuses?: StatusInput[];
  slas?: Partial<Record<string, { responseMins?: number | null; resolveMins?: number | null }>>;
  notifyChannelIds?: string[];
  defaultAssigneeId?: string | null;
  defaultTeam?: string | null;
  archived?: boolean;
  sync?: Partial<ProjectSync>;
}

/** Validates a status list from the settings page (names, colors, categories, built-ins kept). */
export type StatusInput = Omit<CaseStatusDef, 'key'> & { key?: string };

export function checkStatuses(list: StatusInput[]): CaseStatusDef[] {
  if (!Array.isArray(list) || list.length > 20) throw badRequest('Up to 20 statuses');
  const out: CaseStatusDef[] = [];
  const keys = new Set<string>();
  for (const s of list) {
    const name = String(s?.name ?? '').trim().slice(0, 40);
    if (!name) throw badRequest('Every status needs a name');
    const key = s.key?.trim() || statusKeyFromName(name);
    if (!/^[a-z0-9_]{1,40}$/.test(key)) throw badRequest(`Invalid status key "${key}"`);
    if (keys.has(key)) throw badRequest(`Duplicate status "${name}"`);
    keys.add(key);
    const builtin = DEFAULT_STATUSES.find((d) => d.key === key);
    if (!builtin && !STATUS_CATEGORIES.includes(s.category)) throw badRequest(`Status "${name}": unknown category`);
    out.push({ key, name, category: builtin?.category ?? s.category, color: STATUS_COLORS.includes(s.color) ? s.color : 'slate' });
  }
  for (const b of DEFAULT_STATUSES) if (!keys.has(b.key)) throw badRequest(`The built-in status "${b.name}" can be renamed but not removed`);
  return out;
}

export function checkSlas(input: ProjectInput['slas']): SlaPolicy {
  for (const [p, t] of Object.entries(input ?? {})) {
    if (!CASE_PRIORITIES.includes(p as CasePriority)) throw badRequest(`Unknown priority "${p}"`);
    for (const v of [t?.responseMins, t?.resolveMins]) {
      if (v !== null && v !== undefined && (!Number.isFinite(v) || v < 1 || v > 365 * 24 * 60)) throw badRequest('SLA targets are between 1 minute and 1 year');
    }
    if (t?.responseMins && t?.resolveMins && t.responseMins > t.resolveMins) throw badRequest(`${p}: the response target is longer than the resolution target`);
  }
  return normalizeSlas(input as never);
}

const strMap = (v: unknown, what: string): Record<string, string> => {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw badRequest(`${what} must be an object`);
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
    const key = k.trim().slice(0, 100);
    const val = typeof x === 'string' || typeof x === 'number' ? String(x).trim().slice(0, 100) : '';
    if (key && val) out[key] = val;
  }
  return out;
};

/** Validates project sync settings; maps left out get the defaults of the connection's kind. */
export async function checkSync(ctx: Ctx, input: Partial<ProjectSync> | undefined): Promise<ProjectSync> {
  const s = input ?? {};
  const connectionId = s.connectionId || null;
  let kind: TicketKind | null = null;
  if (connectionId) {
    const [row] = UUID_RE.test(connectionId) ? await ctx.db.select().from(caseConnections).where(eq(caseConnections.id, connectionId)) : [];
    if (!row) throw notFound('Connection');
    if (!TICKET_KINDS.includes(row.kind as TicketKind)) throw badRequest('Projects sync with Jira or ServiceNow connections');
    kind = row.kind as TicketKind;
  }
  const d = kind === 'servicenow' ? DEFAULT_SERVICENOW_SYNC : kind === 'jira' ? DEFAULT_JIRA_SYNC : emptySync();
  if (s.autoCreate && !CASE_PRIORITIES.includes(s.autoCreate)) throw badRequest('Auto-create takes a priority from P1 to P5');
  const priorityMap = s.priorityMap === undefined ? d.priorityMap : strMap(s.priorityMap, 'Priority map');
  for (const k of Object.keys(priorityMap)) if (!CASE_PRIORITIES.includes(k as CasePriority)) throw badRequest(`Unknown priority "${k}" in the priority map`);
  if (s.extraFields !== undefined && (typeof s.extraFields !== 'object' || s.extraFields === null || Array.isArray(s.extraFields))) {
    throw badRequest('Extra fields must be a JSON object');
  }
  if (JSON.stringify(s.extraFields ?? {}).length > 10_000) throw badRequest('Extra fields are too large');
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : undefined);
  return {
    connectionId,
    autoCreate: s.autoCreate ?? null,
    ...(text(s.projectKey) ? { projectKey: text(s.projectKey)!.toUpperCase() } : {}),
    ...(text(s.issueType) ? { issueType: text(s.issueType) } : {}),
    ...(text(s.assignmentGroup) ? { assignmentGroup: text(s.assignmentGroup) } : {}),
    statusMap: s.statusMap === undefined ? d.statusMap : strMap(s.statusMap, 'Status map'),
    remoteStatusMap: s.remoteStatusMap === undefined ? d.remoteStatusMap : strMap(s.remoteStatusMap, 'Remote status map'),
    priorityMap,
    syncComments: s.syncComments ?? true,
    extraFields: (s.extraFields as Record<string, unknown>) ?? {},
  };
}

export async function createProject(ctx: Ctx, input: ProjectInput): Promise<ProjectView> {
  const key = (input.key ?? '').trim().toUpperCase();
  if (!PROJECT_KEY_RE.test(key)) throw badRequest('Key: 2 to 10 letters or digits, starting with a letter (like OPS)');
  const name = input.name?.trim();
  if (!name) throw badRequest('Name is required');
  await assertUser(ctx.db, input.defaultAssigneeId);
  try {
    const [row] = await ctx.db
      .insert(caseProjects)
      .values({
        key,
        name: name.slice(0, 100),
        description: (input.description ?? '').slice(0, 2000),
        statuses: input.statuses ? checkStatuses(input.statuses) : DEFAULT_STATUSES.map((s) => ({ ...s })),
        slas: input.slas ? checkSlas(input.slas) : normalizeSlas(DEFAULT_SLAS),
        rules: [],
        sync: await checkSync(ctx, input.sync),
        notifyChannelIds: [...new Set(input.notifyChannelIds ?? [])],
        defaultAssigneeId: input.defaultAssigneeId ?? null,
        defaultTeam: checkTeam(input.defaultTeam) ?? null,
      } as typeof caseProjects.$inferInsert)
      .returning();
    return projectView(row!);
  } catch (err) {
    if (pgErrorCode(err) === '23505') throw conflict(`A project with the key ${key} already exists`);
    throw err;
  }
}

export async function updateProject(ctx: Ctx, p: ProjectView, input: ProjectInput): Promise<ProjectView> {
  const patch: Partial<ProjectRow> = { updatedAt: new Date() };
  if (input.name !== undefined) {
    if (!input.name.trim()) throw badRequest('Name is required');
    patch.name = input.name.trim().slice(0, 100);
  }
  if (input.description !== undefined) patch.description = input.description.slice(0, 2000);
  if (input.statuses) {
    const next = checkStatuses(input.statuses);
    const removed = p.statuses.filter((s) => !next.some((n) => n.key === s.key)).map((s) => s.key);
    if (removed.length) {
      const [used] = await ctx.db
        .select({ n: sql<number>`count(*)::int`, status: sql<string>`min(${cases.status})` })
        .from(cases)
        .where(and(eq(cases.projectId, p.row.id), inArray(cases.status, removed)));
      if (used && used.n > 0) {
        const who = used.n === 1 ? '1 case still uses' : `${used.n} cases still use`;
        throw conflict(`${who} "${statusDef(p.statuses, used.status).name}"; move them to another status first`);
      }
    }
    patch.statuses = next;
  }
  // Priorities left out keep their current targets.
  if (input.slas) patch.slas = checkSlas({ ...p.slas, ...input.slas });
  if (input.notifyChannelIds) patch.notifyChannelIds = [...new Set(input.notifyChannelIds)];
  if (input.defaultAssigneeId !== undefined) {
    await assertUser(ctx.db, input.defaultAssigneeId);
    patch.defaultAssigneeId = input.defaultAssigneeId;
  }
  if (input.defaultTeam !== undefined) patch.defaultTeam = checkTeam(input.defaultTeam) ?? null;
  if (input.archived !== undefined) patch.archived = input.archived;
  if (input.sync !== undefined) patch.sync = await checkSync(ctx, input.sync);
  const [row] = await ctx.db.update(caseProjects).set(patch).where(eq(caseProjects.id, p.row.id)).returning();
  return projectView(row!);
}

export async function deleteProject(ctx: Ctx, p: ProjectView): Promise<void> {
  const [n] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(cases).where(eq(cases.projectId, p.row.id));
  if (n && n.n > 0) throw conflict(`${p.row.key} has ${n.n} case${n.n === 1 ? '' : 's'}; archive the project instead`);
  await ctx.db.delete(caseProjects).where(eq(caseProjects.id, p.row.id));
}

// ------------------------------------------------------------------ links

export interface LinkInput {
  kind: CaseLinkKind;
  ref: string;
  title?: string;
  url?: string;
}

/** Resolves a link: checks the entity exists and fills in its title (and canonical ref). */
export async function resolveLink(ctx: Ctx, input: LinkInput, selfId?: string): Promise<{ kind: CaseLinkKind; ref: string; title: string; url: string | null }> {
  if (!CASE_LINK_KINDS.includes(input.kind)) throw badRequest(`Unknown link kind "${String(input.kind)}"`);
  const ref = String(input.ref ?? '').trim();
  if (!ref) throw badRequest('Link reference is required');
  const given = input.title?.trim().slice(0, 300);
  switch (input.kind) {
    case 'alert': {
      const id = Number(ref.replace(/^#/, ''));
      if (!Number.isInteger(id) || id < 1) throw badRequest('Alert ids are numbers');
      const [a] = await ctx.db.select({ id: alerts.id, summary: alerts.summary }).from(alerts).where(eq(alerts.id, id));
      if (!a) throw notFound('Alert');
      return { kind: 'alert', ref: String(a.id), title: given || a.summary, url: null };
    }
    case 'incident': {
      const row = await findIncident(ctx, ref);
      if (!row) throw notFound('Incident');
      // Private incident titles stay out of cases; the detail view shows them to people who may see them.
      return { kind: 'incident', ref: row.id, title: row.private ? `INC-${row.number} (private incident)` : given || `INC-${row.number} ${row.title}`, url: null };
    }
    case 'monitor': {
      if (!UUID_RE.test(ref)) throw notFound('Monitor');
      const [m] = await ctx.db.select({ id: monitors.id, name: monitors.name }).from(monitors).where(eq(monitors.id, ref));
      if (!m) throw notFound('Monitor');
      return { kind: 'monitor', ref: m.id, title: given || m.name, url: null };
    }
    case 'service': {
      if (!UUID_RE.test(ref)) throw notFound('Service');
      const [s] = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(eq(services.id, ref));
      if (!s) throw notFound('Service');
      return { kind: 'service', ref: s.id, title: given || s.name, url: null };
    }
    case 'case': {
      const hit = await findCase(ctx.db, ref);
      if (!hit) throw notFound('Case');
      if (hit.row.id === selfId) throw badRequest("A case can't link to itself");
      return { kind: 'case', ref: hit.row.id, title: given || `${keyOfCase(hit.project.row, hit.row)} ${hit.row.title}`, url: null };
    }
    case 'url': {
      let u: URL;
      try {
        u = new URL(ref);
      } catch {
        throw badRequest('Not a valid URL');
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw badRequest('Use an http(s) URL');
      return { kind: 'url', ref: u.toString().slice(0, 2000), title: given || u.host + u.pathname.replace(/\/$/, ''), url: u.toString().slice(0, 2000) };
    }
    default: {
      // Security signals, findings and notebooks live in other modules: keep the reference as given.
      const url = input.url?.trim();
      if (url && !/^(https?:\/\/|\/)/.test(url)) throw badRequest('Link URLs are absolute or start with /');
      return { kind: input.kind, ref: ref.slice(0, 200), title: given || `${LINK_KIND_META[input.kind].label} ${ref}`, url: url || null };
    }
  }
}

export async function addLink(ctx: Ctx, row: CaseRow, input: LinkInput, actor: CaseActor, opts: { quiet?: boolean } = {}): Promise<boolean> {
  const link = await resolveLink(ctx, input, row.id);
  const inserted = await ctx.db
    .insert(caseLinks)
    .values({ caseId: row.id, ...link, createdBy: actor.userId })
    .onConflictDoNothing()
    .returning({ id: caseLinks.id });
  if (!inserted.length) return false;
  if (!opts.quiet) {
    await addActivity(ctx.db, row.id, { type: 'link', body: `${actor.name} linked ${LINK_KIND_META[link.kind].label.toLowerCase()} ${link.title}`, meta: { kind: link.kind, ref: link.ref }, actor });
    await touchCase(ctx, row.id);
  }
  return true;
}

export async function removeLink(ctx: Ctx, row: CaseRow, linkId: string, actor: CaseActor): Promise<void> {
  const [gone] = await ctx.db
    .delete(caseLinks)
    .where(and(eq(caseLinks.id, linkId), eq(caseLinks.caseId, row.id)))
    .returning();
  if (!gone) throw notFound('Link');
  await addActivity(ctx.db, row.id, { type: 'unlink', body: `${actor.name} removed the link to ${gone.title}`, meta: { kind: gone.kind, ref: gone.ref }, actor });
  await touchCase(ctx, row.id);
}

// ------------------------------------------------------------------ watchers

export async function addWatchers(ctx: Ctx, caseId: string, userIds: Array<string | null | undefined>): Promise<void> {
  const ids = [...new Set(userIds.filter((x): x is string => Boolean(x)))];
  if (!ids.length) return;
  const known = await ctx.db.select({ id: users.id }).from(users).where(inArray(users.id, ids));
  if (!known.length) return;
  await ctx.db
    .insert(caseWatchers)
    .values(known.map((u) => ({ caseId, userId: u.id })))
    .onConflictDoNothing();
}

export async function removeWatcher(ctx: Ctx, caseId: string, userId: string): Promise<void> {
  await ctx.db.delete(caseWatchers).where(and(eq(caseWatchers.caseId, caseId), eq(caseWatchers.userId, userId)));
}

// ------------------------------------------------------------------ create

export interface CreateCaseInput {
  projectId: string;
  title?: string;
  description?: string;
  status?: string;
  priority?: CasePriority;
  assigneeId?: string | null;
  team?: string | null;
  labels?: string[];
  dueAt?: Date | null;
  source?: CaseSource;
  links?: LinkInput[];
  templateId?: string;
  watcherIds?: string[];
}

async function touchCase(ctx: Ctx, id: string): Promise<void> {
  await ctx.db.update(cases).set({ updatedAt: new Date() }).where(eq(cases.id, id));
}

/** Fills in title, priority and links from the entity a case is created from. */
async function fromSource(ctx: Ctx, source: CaseSource): Promise<{ title?: string; description?: string; priority?: CasePriority; links: LinkInput[] }> {
  if (!CASE_SOURCE_KINDS.includes(source.kind)) throw badRequest(`Unknown source "${String(source.kind)}"`);
  const ref = source.ref?.trim();
  if (!ref) return { links: [] };
  if (source.kind === 'alert') {
    const id = Number(ref);
    const [a] = Number.isInteger(id) ? await ctx.db.select().from(alerts).where(eq(alerts.id, id)) : [];
    if (!a) throw notFound('Alert');
    const links: LinkInput[] = [{ kind: 'alert', ref: String(a.id) }, { kind: 'service', ref: a.serviceId }];
    if (a.monitorId) links.push({ kind: 'monitor', ref: a.monitorId });
    return { title: a.summary, description: a.details ? `Alert #${a.id}: ${a.summary}\n\n${a.details}` : '', priority: priorityFromAlert(a.severity), links };
  }
  if (source.kind === 'incident') {
    const row = await findIncident(ctx, ref);
    if (!row) throw notFound('Incident');
    return { title: row.private ? `Follow up on INC-${row.number}` : `Follow up on INC-${row.number}: ${row.title}`, links: [{ kind: 'incident', ref: row.id }] };
  }
  if (source.kind === 'signal' || source.kind === 'finding') {
    return { title: source.title, links: [{ kind: source.kind, ref, title: source.title, url: source.url }] };
  }
  return { links: [] };
}

export async function createCase(ctx: Ctx, input: CreateCaseInput, actor: CaseActor): Promise<CaseRow> {
  const project = await loadProject(ctx.db, input.projectId);
  if (project.row.archived) throw badRequest(`${project.row.key} is archived`);
  const tpl = input.templateId ? (await ctx.db.select().from(caseTemplates).where(eq(caseTemplates.id, input.templateId)))[0] : undefined;
  if (input.templateId && (!tpl || (tpl.projectId && tpl.projectId !== project.row.id))) throw notFound('Template');
  const source: CaseSource = input.source ? { ...input.source } : { kind: actor.via === 'api' ? 'api' : 'manual' };
  const derived = input.source ? await fromSource(ctx, source) : { links: [] as LinkInput[] };
  if (derived.title && !source.title) source.title = derived.title.slice(0, 300);

  const title = checkTitle(input.title || tpl?.title || derived.title);
  const description = checkDescription(input.description ?? (tpl?.description || derived.description || ''));
  const priority = checkPriority(input.priority ?? (tpl?.priority as CasePriority | undefined) ?? derived.priority ?? 'P3');
  const status = input.status ? statusDef(project.statuses, input.status) : firstStatusOf(project.statuses, 'open');
  if (!project.statuses.some((s) => s.key === status.key)) throw badRequest(`Unknown status "${input.status}" in ${project.row.key}`);
  const assigneeId = input.assigneeId !== undefined ? input.assigneeId : (tpl?.assigneeId ?? project.row.defaultAssigneeId);
  await assertUser(ctx.db, assigneeId);
  const team = checkTeam(input.team !== undefined ? input.team : (tpl?.team ?? project.row.defaultTeam)) ?? null;
  const labels = normalizeLabels([...(tpl?.labels ?? []), ...(input.labels ?? [])]);
  const now = new Date();

  const number = await nextCaseNumber(ctx.db, project.row.id);
  const [row] = await ctx.db
    .insert(cases)
    .values({
      projectId: project.row.id,
      number,
      title,
      description,
      status: status.key,
      priority,
      assigneeId: assigneeId ?? null,
      team,
      labels,
      dueAt: input.dueAt ?? null,
      source,
      createdBy: actor.userId,
      respondedAt: status.category === 'open' ? null : now,
      closedAt: status.category === 'done' ? now : null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const c = row!;
  const key = keyOfCase(project.row, c);

  const links = [...derived.links, ...(input.links ?? [])];
  for (const l of links) {
    try {
      await addLink(ctx, c, l, actor, { quiet: true });
    } catch (err) {
      // A source's secondary links (its service or monitor) may be gone; the case still gets created.
      if (input.links?.includes(l)) throw err;
    }
  }
  await addWatchers(ctx, c.id, [actor.userId, c.assigneeId, ...(input.watcherIds ?? [])]);
  const from =
    source.kind === 'alert'
      ? ` from alert #${source.ref}`
      : source.kind === 'incident'
        ? ' from an incident'
        : source.kind === 'signal'
          ? ' from a security signal'
          : source.kind === 'finding'
            ? ' from a finding'
            : '';
  await addActivity(ctx.db, c.id, { type: 'created', body: `${actor.name} opened ${key}${from}`, meta: { source, priority, status: status.key }, actor, at: now });

  await fireCaseRules(ctx, c.id, 'created', {});
  if (labels.length) await fireCaseRules(ctx, c.id, 'labeled', { addedLabels: labels });
  const [fresh] = await ctx.db.select().from(cases).where(eq(cases.id, c.id));
  autoCreateTicket(ctx, fresh ?? c, project);
  return fresh ?? c;
}

// ------------------------------------------------------------------ update

export interface CasePatch {
  title?: string;
  description?: string;
  status?: string;
  priority?: CasePriority;
  assigneeId?: string | null;
  team?: string | null;
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
  dueAt?: Date | null;
}

export interface CaseChange {
  field: 'title' | 'description' | 'status' | 'priority' | 'assignee' | 'team' | 'labels' | 'due';
  from: unknown;
  to: unknown;
}

const fmtDate = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : 'none');

/**
 * Applies a change to a case and records it in the activity history. Changes from automation rules
 * don't trigger rules again; changes from Jira or ServiceNow aren't sent back to the same ticket.
 */
export async function updateCase(ctx: Ctx, caseId: string, patch: CasePatch, actor: CaseActor): Promise<{ row: CaseRow; changes: CaseChange[] }> {
  const result = await ctx.mutex.run(`case:${caseId}`, async () => {
    const [cur] = await ctx.db.select().from(cases).where(eq(cases.id, caseId));
    if (!cur) throw notFound('Case');
    const project = await loadProject(ctx.db, cur.projectId);
    const set: Partial<CaseRow> = {};
    const changes: CaseChange[] = [];
    const notes: Array<{ type: string; body: string; meta: Record<string, unknown> }> = [];
    const now = new Date();

    if (patch.title !== undefined) {
      const title = checkTitle(patch.title);
      if (title !== cur.title) {
        set.title = title;
        changes.push({ field: 'title', from: cur.title, to: title });
        notes.push({ type: 'title', body: `${actor.name} renamed the case to "${title}"`, meta: { from: cur.title, to: title } });
      }
    }
    if (patch.description !== undefined) {
      const d = checkDescription(patch.description);
      if (d !== cur.description) {
        set.description = d;
        changes.push({ field: 'description', from: null, to: null });
        notes.push({ type: 'description', body: `${actor.name} edited the description`, meta: {} });
      }
    }
    if (patch.status !== undefined && patch.status !== cur.status) {
      if (!project.statuses.some((s) => s.key === patch.status)) throw badRequest(`Unknown status "${patch.status}" in ${project.row.key}`);
      const from = statusDef(project.statuses, cur.status);
      const to = statusDef(project.statuses, patch.status);
      set.status = to.key;
      if (to.category !== 'open' && !cur.respondedAt) set.respondedAt = now;
      if (to.category === 'done' && from.category !== 'done') set.closedAt = now;
      if (to.category !== 'done' && from.category === 'done') set.closedAt = null;
      changes.push({ field: 'status', from: from.key, to: to.key });
      const verb = to.category === 'done' && from.category !== 'done' ? 'closed the case' : from.category === 'done' && to.category !== 'done' ? 'reopened the case' : 'changed the status';
      notes.push({ type: 'status', body: `${actor.name} ${verb} (${from.name} → ${to.name})`, meta: { from: from.key, to: to.key } });
    }
    if (patch.priority !== undefined && patch.priority !== cur.priority) {
      const p = checkPriority(patch.priority);
      set.priority = p;
      changes.push({ field: 'priority', from: cur.priority, to: p });
      notes.push({ type: 'priority', body: `${actor.name} changed the priority from ${cur.priority} to ${p}`, meta: { from: cur.priority, to: p } });
    }
    if (patch.assigneeId !== undefined && patch.assigneeId !== cur.assigneeId) {
      await assertUser(ctx.db, patch.assigneeId);
      set.assigneeId = patch.assigneeId;
      changes.push({ field: 'assignee', from: cur.assigneeId, to: patch.assigneeId });
      const who = await userRef(ctx.db, patch.assigneeId);
      notes.push({
        type: 'assignee',
        body: patch.assigneeId ? `${actor.name} assigned the case to ${who?.name ?? 'someone'}` : `${actor.name} unassigned the case`,
        meta: { from: cur.assigneeId, to: patch.assigneeId },
      });
    }
    if (patch.team !== undefined) {
      const team = checkTeam(patch.team) ?? null;
      if (team !== cur.team) {
        set.team = team;
        changes.push({ field: 'team', from: cur.team, to: team });
        notes.push({ type: 'team', body: team ? `${actor.name} moved the case to team ${team}` : `${actor.name} cleared the team`, meta: { from: cur.team, to: team } });
      }
    }
    if (patch.labels !== undefined || patch.addLabels?.length || patch.removeLabels?.length) {
      let next = patch.labels !== undefined ? normalizeLabels(patch.labels) : [...cur.labels];
      next = normalizeLabels([...next, ...(patch.addLabels ?? [])]);
      const drop = new Set(normalizeLabels(patch.removeLabels ?? []));
      next = next.filter((l) => !drop.has(l));
      const added = next.filter((l) => !cur.labels.includes(l));
      const removed = cur.labels.filter((l) => !next.includes(l));
      if (added.length || removed.length) {
        set.labels = next;
        changes.push({ field: 'labels', from: added, to: removed });
        const parts = [added.length ? `added ${added.join(', ')}` : '', removed.length ? `removed ${removed.join(', ')}` : ''].filter(Boolean);
        notes.push({ type: 'labels', body: `${actor.name} ${parts.join(' and ')}`, meta: { added, removed } });
      }
    }
    if (patch.dueAt !== undefined) {
      const due = patch.dueAt;
      if ((due?.getTime() ?? null) !== (cur.dueAt?.getTime() ?? null)) {
        set.dueAt = due;
        changes.push({ field: 'due', from: cur.dueAt, to: due });
        notes.push({ type: 'due', body: due ? `${actor.name} set the due date to ${fmtDate(due)}` : `${actor.name} cleared the due date`, meta: { to: due?.toISOString() ?? null } });
      }
    }
    if (!changes.length) return { row: cur, changes, project };
    const [row] = await ctx.db
      .update(cases)
      .set({ ...set, updatedAt: now })
      .where(eq(cases.id, cur.id))
      .returning();
    for (const n of notes) await addActivity(ctx.db, cur.id, { ...n, actor, at: now });
    if (set.assigneeId) await addWatchers(ctx, cur.id, [set.assigneeId]);
    return { row: row!, changes, project };
  });

  if (result.changes.length) {
    syncCaseChange(ctx, result.row, result.project, result.changes, actor);
    const labels = result.changes.find((c) => c.field === 'labels');
    if (actor.via !== 'rule' && labels && (labels.from as string[]).length) {
      await fireCaseRules(ctx, result.row.id, 'labeled', { addedLabels: labels.from as string[] });
    }
  }
  return { row: result.row, changes: result.changes };
}

export async function deleteCase(ctx: Ctx, row: CaseRow): Promise<void> {
  await ctx.db.delete(cases).where(eq(cases.id, row.id));
}

// ------------------------------------------------------------------ comments

export interface CommentInput {
  body: string;
  source?: 'opsvorn' | 'jira' | 'servicenow' | 'slack' | 'rule';
  externalId?: string;
  authorName?: string;
  at?: Date;
}

/** Resolves @mentions (email, email name, or name without spaces) to users. */
export async function resolveMentions(ctx: Ctx, body: string): Promise<Array<{ id: string; name: string; email: string }>> {
  const handles = parseMentions(body);
  if (!handles.length) return [];
  const all = await ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users);
  const out = new Map<string, { id: string; name: string; email: string }>();
  for (const h of handles) {
    const hit = all.find(
      (u) =>
        u.email.toLowerCase() === h ||
        u.email.toLowerCase().split('@')[0] === h ||
        u.name.toLowerCase().replace(/\s+/g, '') === h ||
        u.name.toLowerCase().split(/\s+/)[0] === h,
    );
    if (hit) out.set(hit.id, hit);
  }
  return [...out.values()];
}

/** Returns null when a synced comment with this external id already exists. */
export async function addComment(ctx: Ctx, row: CaseRow, input: CommentInput, actor: CaseActor): Promise<typeof caseComments.$inferSelect | null> {
  const body = input.body?.trim();
  if (!body) throw badRequest('Comment is empty');
  if (body.length > MAX_COMMENT) throw badRequest('Comment is too long');
  const mentioned = await resolveMentions(ctx, body);
  const source = input.source ?? 'opsvorn';
  const inserted = await ctx.db
    .insert(caseComments)
    .values({
      caseId: row.id,
      authorId: actor.userId,
      authorName: input.authorName ?? actor.name,
      body,
      source,
      mentions: mentioned.map((m) => m.id),
      externalId: input.externalId ?? null,
      ...(input.at ? { createdAt: input.at, updatedAt: input.at } : {}),
    })
    .onConflictDoNothing()
    .returning();
  const comment = inserted[0];
  if (!comment) return null;
  const now = new Date();
  const responds = source !== 'rule' && !row.respondedAt && (actor.userId === null || actor.userId !== row.createdBy);
  await ctx.db
    .update(cases)
    .set({ updatedAt: now, ...(responds ? { respondedAt: now } : {}) })
    .where(eq(cases.id, row.id));
  if (actor.userId && source === 'opsvorn') await addWatchers(ctx, row.id, [actor.userId]);
  if (mentioned.length) {
    await addWatchers(ctx, row.id, mentioned.map((m) => m.id));
    notifyMentioned(ctx, row, mentioned.filter((m) => m.id !== actor.userId), actor, body);
  }
  syncCaseComment(ctx, row, comment, actor);
  return comment;
}

export async function editComment(ctx: Ctx, row: CaseRow, commentId: string, body: string, actor: CaseActor, isAdmin: boolean) {
  const [c] = await ctx.db
    .select()
    .from(caseComments)
    .where(and(eq(caseComments.id, commentId), eq(caseComments.caseId, row.id)));
  if (!c) throw notFound('Comment');
  if (c.authorId !== actor.userId && !isAdmin) throw forbidden('Only the author or an admin can edit this comment');
  const text = body?.trim();
  if (!text) throw badRequest('Comment is empty');
  if (text.length > MAX_COMMENT) throw badRequest('Comment is too long');
  const mentioned = await resolveMentions(ctx, text);
  const [next] = await ctx.db
    .update(caseComments)
    .set({ body: text, mentions: mentioned.map((m) => m.id), updatedAt: new Date() })
    .where(eq(caseComments.id, c.id))
    .returning();
  return next!;
}

export async function deleteComment(ctx: Ctx, row: CaseRow, commentId: string, actor: CaseActor, isAdmin: boolean): Promise<void> {
  const [c] = await ctx.db
    .select()
    .from(caseComments)
    .where(and(eq(caseComments.id, commentId), eq(caseComments.caseId, row.id)));
  if (!c) throw notFound('Comment');
  if (c.authorId !== actor.userId && !isAdmin) throw forbidden('Only the author or an admin can delete this comment');
  await ctx.db.delete(caseComments).where(eq(caseComments.id, c.id));
  await addActivity(ctx.db, row.id, { type: 'comment_deleted', body: `${actor.name} deleted a comment by ${c.authorName || 'someone'}`, actor });
}

/** Emails people mentioned in a comment (their enabled email contact methods; best effort). */
function notifyMentioned(ctx: Ctx, row: CaseRow, people: Array<{ id: string; name: string }>, actor: CaseActor, body: string): void {
  if (!people.length) return;
  casesTrack(ctx, 'mention notice', async () => {
    const project = await loadProject(ctx.db, row.projectId);
    const key = keyOfCase(project.row, row);
    const msg = noticeMessage(ctx, {
      title: `${actor.name} mentioned you on ${key}`,
      text: `${row.title}\n\n${body.slice(0, 1000)}`,
      url: caseUrl(ctx, key),
      fields: [{ name: 'Case', value: key }],
    });
    const methods = await ctx.db
      .select()
      .from(contactMethods)
      .where(and(inArray(contactMethods.userId, people.map((p) => p.id)), eq(contactMethods.enabled, true), eq(contactMethods.type, 'email')));
    if (!methods.length) return;
    const settings = await loadSystemSettings(ctx.db);
    for (const m of methods) {
      try {
        await providers.email!.send(m.config as Record<string, unknown>, msg, { settings, baseUrl: ctx.config.baseUrl });
      } catch (err) {
        ctx.log.warn(`cases: mention email failed: ${errorMessage(err)}`);
      }
    }
  });
}

/** Tells the project's notification channels about something (SLA breach, rule notice). */
export function notifyProject(ctx: Ctx, channelIds: string[], input: Parameters<typeof noticeMessage>[1]): void {
  if (!channelIds.length) return;
  casesTrack(ctx, 'case notice', async () => {
    const results = await notifyChannels(ctx, channelIds, noticeMessage(ctx, input));
    for (const r of results) if (!r.ok && !r.skipped) ctx.log.warn(`cases: notice to ${r.name} failed: ${r.error}`);
  });
}

// ------------------------------------------------------------------ attachments

export interface AttachmentInput {
  name: string;
  contentType?: string;
  /** Base64 file contents. */
  data: string;
}

export async function addAttachment(ctx: Ctx, row: CaseRow, input: AttachmentInput, actor: CaseActor) {
  const name = String(input.name ?? '')
    .replace(/[\\/\r\n"]/g, '_')
    .trim()
    .slice(0, 200);
  if (!name) throw badRequest('File name is required');
  const data = String(input.data ?? '').replace(/^data:[^,]*,/, '');
  if (!/^[A-Za-z0-9+/=\s]*$/.test(data)) throw badRequest('Attachments are sent as base64');
  const size = Buffer.byteLength(data, 'base64');
  if (!size) throw badRequest('The file is empty');
  if (size > MAX_ATTACHMENT_BYTES) throw badRequest(`Attachments are limited to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
  const contentType = /^[\w.+-]+\/[\w.+-]+$/.test(input.contentType ?? '') ? input.contentType! : 'application/octet-stream';
  const [a] = await ctx.db
    .insert(caseAttachments)
    .values({ caseId: row.id, name, contentType, size, data: data.replace(/\s+/g, ''), uploadedBy: actor.userId })
    .returning({ id: caseAttachments.id, name: caseAttachments.name, size: caseAttachments.size, contentType: caseAttachments.contentType, createdAt: caseAttachments.createdAt });
  await addActivity(ctx.db, row.id, { type: 'attachment', body: `${actor.name} attached ${name}`, meta: { attachmentId: a!.id, size }, actor });
  await touchCase(ctx, row.id);
  return a!;
}

export async function deleteAttachment(ctx: Ctx, row: CaseRow, id: string, actor: CaseActor): Promise<void> {
  const [gone] = await ctx.db
    .delete(caseAttachments)
    .where(and(eq(caseAttachments.id, id), eq(caseAttachments.caseId, row.id)))
    .returning({ name: caseAttachments.name });
  if (!gone) throw notFound('Attachment');
  await addActivity(ctx.db, row.id, { type: 'attachment', body: `${actor.name} removed ${gone.name}`, actor });
}

// ------------------------------------------------------------------ helpers for other modules

/** Cases linked to an entity (alert, incident ...). */
export async function casesLinkedTo(ctx: Ctx, kind: CaseLinkKind, ref: string): Promise<CaseRow[]> {
  const rows = await ctx.db
    .select({ c: cases })
    .from(caseLinks)
    .innerJoin(cases, eq(cases.id, caseLinks.caseId))
    .where(and(eq(caseLinks.kind, kind), eq(caseLinks.ref, ref)));
  return rows.map((r) => r.c);
}

/** Whether every alert and incident linked to a case is resolved (false when there are none). */
export async function linkedWorkResolved(ctx: Ctx, caseId: string): Promise<boolean> {
  const links = await ctx.db.select().from(caseLinks).where(eq(caseLinks.caseId, caseId));
  const alertIds = links.filter((l) => l.kind === 'alert').map((l) => Number(l.ref)).filter(Number.isInteger);
  const incidentIds = links.filter((l) => l.kind === 'incident' && UUID_RE.test(l.ref)).map((l) => l.ref);
  if (!alertIds.length && !incidentIds.length) return false;
  if (alertIds.length) {
    const open = await ctx.db.select({ id: alerts.id }).from(alerts).where(and(inArray(alerts.id, alertIds), sql`${alerts.status} <> 'resolved'`));
    if (open.length) return false;
  }
  if (incidentIds.length) {
    const open = await ctx.db
      .select({ id: incidents.id })
      .from(incidents)
      .where(and(inArray(incidents.id, incidentIds), sql`coalesce(${incidents.state}, '') <> 'resolved'`));
    if (open.length) return false;
  }
  return true;
}

export const priorityLabel = (p: string) => `${p} · ${PRIORITY_META[p as CasePriority]?.label ?? p}`;

export { caseActivity };
