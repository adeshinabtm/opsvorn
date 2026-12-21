// Notebook rows: loading and serializing, listing, saving with version history, favorites and views.
import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { rows } from '../api/helpers';
import { alerts, incidents, notebookComments, notebookFavorites, notebooks, notebookVersions, notebookViews, services, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { keyOf } from '../engine/incident-core';
import { visibilityCond, type Viewer } from '../engine/incidents';
import { notFound } from '../lib/util';
import type { TemplateVariable } from '../shared/dashboards';
import {
  describeDiff,
  diffNotebooks,
  NOTEBOOK_LIMITS,
  VERSION_COALESCE_MS,
  type Cell,
  type Notebook,
  type NotebookInput,
  type NotebookLinks,
  type NotebookSummary,
  type NotebookTime,
  type NotebookUser,
  type NotebookVersion,
  type NotebookVersionSummary,
} from '../shared/notebooks';
import type { ParsedNotebook } from './validate';

export type NotebookRow = typeof notebooks.$inferSelect;

/** The versioned content of a notebook. */
export function contentOf(r: Pick<NotebookRow, 'title' | 'tags' | 'time' | 'variables' | 'cells'>): NotebookInput {
  return {
    title: r.title,
    tags: r.tags,
    time: r.time as unknown as NotebookTime,
    variables: r.variables as unknown as TemplateVariable[],
    cells: r.cells as unknown as Cell[],
  };
}

const storable = (n: ParsedNotebook) => ({
  title: n.title,
  description: n.description,
  tags: n.tags,
  time: n.time as unknown as Record<string, unknown>,
  variables: n.variables as unknown as Record<string, unknown>[],
  cells: n.cells as unknown as Record<string, unknown>[],
});

const versionContent = (n: NotebookInput): Record<string, unknown> => ({ title: n.title, tags: n.tags, time: n.time, variables: n.variables, cells: n.cells });

export async function loadRow(ctx: Ctx, id: string): Promise<NotebookRow> {
  const [r] = await ctx.db.select().from(notebooks).where(eq(notebooks.id, id));
  if (!r) throw notFound('Notebook');
  return r;
}

async function namesOf(ctx: Ctx, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (!unique.length) return new Map();
  const list = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, unique));
  return new Map(list.map((u) => [u.id, u.name]));
}

const userOf = (names: Map<string, string>, id: string | null | undefined): NotebookUser | null => (id ? { id, name: names.get(id) ?? 'Unknown user' } : null);

/**
 * Resolves the service, alert and incident each notebook is linked to. Private incidents the
 * viewer can't see (or any private incident when there is no viewer: shared links) keep only their key.
 */
export async function linksFor(ctx: Ctx, list: Array<Pick<NotebookRow, 'serviceId' | 'alertId' | 'incidentId'>>, viewer: Viewer | null) {
  const serviceIds = [...new Set(list.map((r) => r.serviceId).filter((x): x is string => Boolean(x)))];
  const alertIds = [...new Set(list.map((r) => r.alertId).filter((x): x is number => typeof x === 'number'))];
  const incidentIds = [...new Set(list.map((r) => r.incidentId).filter((x): x is string => Boolean(x)))];
  const [svc, al, inc] = await Promise.all([
    serviceIds.length ? ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, serviceIds)) : [],
    alertIds.length ? ctx.db.select({ id: alerts.id, summary: alerts.summary }).from(alerts).where(inArray(alerts.id, alertIds)) : [],
    incidentIds.length
      ? ctx.db
          .select({
            id: incidents.id,
            number: incidents.number,
            title: incidents.title,
            visible: viewer ? sql<boolean>`coalesce(${visibilityCond(viewer) ?? sql`true`}, false)` : sql<boolean>`not ${incidents.private}`,
          })
          .from(incidents)
          .where(inArray(incidents.id, incidentIds))
      : [],
  ]);
  const services_ = new Map(svc.map((s) => [s.id, s]));
  const alerts_ = new Map(al.map((a) => [a.id, a]));
  const incidents_ = new Map(inc.map((i) => [i.id, i]));
  return (r: Pick<NotebookRow, 'serviceId' | 'alertId' | 'incidentId'>): NotebookLinks => {
    const s = r.serviceId ? services_.get(r.serviceId) : undefined;
    const a = r.alertId !== null && r.alertId !== undefined ? alerts_.get(r.alertId) : undefined;
    const i = r.incidentId ? incidents_.get(r.incidentId) : undefined;
    return {
      service: s ? { id: s.id, name: s.name } : null,
      alert: a ? { id: a.id, summary: a.summary } : null,
      incident: i ? { id: i.id, key: keyOf(i), title: i.visible ? i.title : 'Private incident' } : null,
    };
  };
}

/** The API shape of a notebook as `viewer` sees it (null: a shared read-only link). */
export async function serializeNotebook(ctx: Ctx, r: NotebookRow, viewer: Viewer | null): Promise<Notebook> {
  const [names, links, fav, open] = await Promise.all([
    namesOf(ctx, [r.ownerId, r.updatedById]),
    linksFor(ctx, [r], viewer),
    viewer
      ? ctx.db
          .select({ n: sql<number>`1` })
          .from(notebookFavorites)
          .where(and(eq(notebookFavorites.notebookId, r.id), eq(notebookFavorites.userId, viewer.id)))
      : [],
    viewer
      ? ctx.db
          .select({ cellId: notebookComments.cellId, n: sql<number>`count(*)::int` })
          .from(notebookComments)
          .where(and(eq(notebookComments.notebookId, r.id), sql`${notebookComments.parentId} is null`, sql`${notebookComments.resolvedAt} is null`))
          .groupBy(notebookComments.cellId)
      : [],
  ]);
  return {
    id: r.id,
    ...contentOf(r),
    description: r.description,
    owner: userOf(names, r.ownerId),
    isTemplate: r.isTemplate,
    links: links(r),
    version: r.version,
    favorite: fav.length > 0,
    openComments: Object.fromEntries(open.map((o) => [o.cellId ?? '', Number(o.n)])),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    updatedBy: userOf(names, r.updatedById),
  };
}

export async function loadNotebook(ctx: Ctx, id: string, viewer: Viewer | null): Promise<Notebook> {
  return serializeNotebook(ctx, await loadRow(ctx, id), viewer);
}

export interface CreateOptions {
  actorId: string | null;
  isTemplate?: boolean;
  serviceId?: string | null;
  alertId?: number | null;
  incidentId?: string | null;
  /** Version 1's summary ("Created from alert #42"). */
  summary?: string;
}

export async function createNotebook(ctx: Ctx, input: ParsedNotebook, opts: CreateOptions): Promise<NotebookRow> {
  // Timestamps come from JS (millisecond precision) so `updatedAt` round-trips exactly for the PUT check.
  const now = new Date();
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(notebooks)
      .values({
        ...storable(input),
        isTemplate: opts.isTemplate ?? false,
        ownerId: opts.actorId,
        updatedById: opts.actorId,
        serviceId: opts.serviceId ?? null,
        alertId: opts.alertId ?? null,
        incidentId: opts.incidentId ?? null,
        version: 1,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await tx.insert(notebookVersions).values({
      notebookId: row!.id,
      version: 1,
      authorId: opts.actorId,
      summary: opts.summary ?? 'Created',
      content: versionContent(input),
      createdAt: now,
      updatedAt: now,
    });
    return row!;
  });
}

export interface SaveOptions {
  actorId: string | null;
  /** The `updatedAt` the change was based on; null skips the check (restores, server-side snapshots). */
  basedOn: Date | null;
  /** Overrides the computed version summary and always starts a new version. */
  summary?: string;
}

/**
 * Saves new content as the next version: a save by the person who wrote the latest version within
 * VERSION_COALESCE_MS updates that version instead (autosave makes many small saves). Returns null
 * when someone else saved since `basedOn`. Unchanged content is not saved.
 */
export async function saveNotebook(ctx: Ctx, id: string, input: ParsedNotebook, opts: SaveOptions): Promise<NotebookRow | null> {
  return ctx.mutex.run(`notebook:${id}`, async () => {
    const prev = await loadRow(ctx, id);
    if (opts.basedOn && prev.updatedAt.getTime() !== opts.basedOn.getTime()) return null;
    const before = contentOf(prev);
    const diff = diffNotebooks(before, input);
    const unchanged = describeDiff(diff) === 'No changes' && prev.description === input.description;
    if (unchanged && !opts.summary) return prev;

    const now = new Date(Math.max(Date.now(), prev.updatedAt.getTime() + 1));
    const [latest] = await ctx.db
      .select({ version: notebookVersions.version, authorId: notebookVersions.authorId, updatedAt: notebookVersions.updatedAt })
      .from(notebookVersions)
      .where(eq(notebookVersions.notebookId, id))
      .orderBy(desc(notebookVersions.version))
      .limit(1);
    const coalesce =
      !opts.summary && latest !== undefined && latest.version > 1 && latest.authorId === opts.actorId && now.getTime() - latest.updatedAt.getTime() < VERSION_COALESCE_MS;

    return ctx.db.transaction(async (tx) => {
      const version = coalesce ? latest!.version : Math.max(prev.version, latest?.version ?? 0) + 1;
      const [row] = await tx
        .update(notebooks)
        .set({ ...storable(input), version, updatedById: opts.actorId, updatedAt: now })
        .where(and(eq(notebooks.id, id), sql`date_trunc('milliseconds', ${notebooks.updatedAt}) = ${prev.updatedAt}`))
        .returning();
      if (!row) return null;
      if (coalesce) {
        // The summary describes the change since the version before the coalesced one.
        const [base] = await tx
          .select({ content: notebookVersions.content })
          .from(notebookVersions)
          .where(and(eq(notebookVersions.notebookId, id), eq(notebookVersions.version, version - 1)));
        const summary = base ? describeDiff(diffNotebooks(normalizeContent(base.content), input)) : describeDiff(diff);
        await tx
          .update(notebookVersions)
          .set({ content: versionContent(input), summary, updatedAt: now })
          .where(and(eq(notebookVersions.notebookId, id), eq(notebookVersions.version, version)));
      } else {
        await tx.insert(notebookVersions).values({
          notebookId: id,
          version,
          authorId: opts.actorId,
          summary: opts.summary ?? describeDiff(diff),
          content: versionContent(input),
          createdAt: now,
          updatedAt: now,
        });
        await tx.delete(notebookVersions).where(and(eq(notebookVersions.notebookId, id), sql`${notebookVersions.version} <= ${version - NOTEBOOK_LIMITS.versions}`));
        // Snapshots and images make versions heavy: cap the history's total size too.
        await tx.execute(sql`
          delete from notebook_versions v
          using (
            select version,
              sum(octet_length(content::text)) over (order by version desc) as total,
              row_number() over (order by version desc) as rn
            from notebook_versions where notebook_id = ${id}
          ) s
          where v.notebook_id = ${id} and v.version = s.version and s.rn > 10 and s.total > ${NOTEBOOK_LIMITS.historyBytes}`);
      }
      return row;
    });
  });
}

/** Stored version content, tolerant of rows written by older builds. */
export function normalizeContent(c: Record<string, unknown>): NotebookInput {
  return {
    title: typeof c.title === 'string' ? c.title : 'Untitled',
    tags: Array.isArray(c.tags) ? (c.tags as string[]) : [],
    time: (c.time as NotebookTime | undefined) ?? { preset: '1h' },
    variables: Array.isArray(c.variables) ? (c.variables as TemplateVariable[]) : [],
    cells: Array.isArray(c.cells) ? (c.cells as Cell[]) : [],
  };
}

export async function listVersions(ctx: Ctx, id: string): Promise<NotebookVersionSummary[]> {
  const list = await ctx.db
    .select({
      version: notebookVersions.version,
      authorId: notebookVersions.authorId,
      summary: notebookVersions.summary,
      createdAt: notebookVersions.createdAt,
      updatedAt: notebookVersions.updatedAt,
      cellCount: sql<number>`coalesce(jsonb_array_length(${notebookVersions.content} -> 'cells'), 0)::int`,
    })
    .from(notebookVersions)
    .where(eq(notebookVersions.notebookId, id))
    .orderBy(desc(notebookVersions.version));
  const names = await namesOf(
    ctx,
    list.map((v) => v.authorId),
  );
  return list.map((v) => ({
    version: v.version,
    author: userOf(names, v.authorId),
    // A coalesced version is dated by its last save.
    createdAt: v.updatedAt.toISOString(),
    summary: v.summary,
    cellCount: Number(v.cellCount),
  }));
}

export async function loadVersion(ctx: Ctx, id: string, version: number): Promise<NotebookVersion> {
  const [v] = await ctx.db
    .select()
    .from(notebookVersions)
    .where(and(eq(notebookVersions.notebookId, id), eq(notebookVersions.version, version)));
  if (!v) throw notFound('Version');
  const names = await namesOf(ctx, [v.authorId]);
  const content = normalizeContent(v.content);
  return { version: v.version, author: userOf(names, v.authorId), createdAt: v.updatedAt.toISOString(), summary: v.summary, cellCount: content.cells.length, content };
}

// ---------------------------------------------------------------- lists

export const LIST_VIEWS = ['all', 'mine', 'favorites', 'recent', 'templates'] as const;
export type ListView = (typeof LIST_VIEWS)[number];

export interface ListFilters {
  view: ListView;
  q?: string;
  tag?: string;
  serviceId?: string;
  incidentId?: string;
  alertId?: number;
  limit: number;
}

const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

export async function listNotebooks(ctx: Ctx, viewer: Viewer, f: ListFilters): Promise<NotebookSummary[]> {
  const conds: SQL[] = [eq(notebooks.isTemplate, f.view === 'templates')];
  if (f.view === 'mine') conds.push(eq(notebooks.ownerId, viewer.id));
  if (f.view === 'favorites') conds.push(sql`${notebookFavorites.userId} is not null`);
  if (f.view === 'recent') conds.push(sql`${notebookViews.viewedAt} is not null`);
  if (f.q) {
    const p = likePattern(f.q);
    conds.push(or(ilike(notebooks.title, p), ilike(notebooks.description, p), sql`${notebooks.tags}::text ilike ${p}`)!);
  }
  if (f.tag) conds.push(sql`${notebooks.tags} @> ${JSON.stringify([f.tag])}::jsonb`);
  if (f.serviceId) conds.push(eq(notebooks.serviceId, f.serviceId));
  if (f.incidentId) conds.push(eq(notebooks.incidentId, f.incidentId));
  if (f.alertId !== undefined) conds.push(eq(notebooks.alertId, f.alertId));

  const list = await ctx.db
    .select({
      id: notebooks.id,
      title: notebooks.title,
      description: notebooks.description,
      tags: notebooks.tags,
      ownerId: notebooks.ownerId,
      isTemplate: notebooks.isTemplate,
      serviceId: notebooks.serviceId,
      alertId: notebooks.alertId,
      incidentId: notebooks.incidentId,
      version: notebooks.version,
      createdAt: notebooks.createdAt,
      updatedAt: notebooks.updatedAt,
      cellCount: sql<number>`jsonb_array_length(${notebooks.cells})::int`,
      snapshotCount: sql<number>`(select count(*) from jsonb_array_elements(${notebooks.cells}) as c(v) where c.v -> 'snapshot' is not null)::int`,
      favorite: sql<boolean>`${notebookFavorites.userId} is not null`,
      viewedAt: notebookViews.viewedAt,
    })
    .from(notebooks)
    .leftJoin(notebookFavorites, and(eq(notebookFavorites.notebookId, notebooks.id), eq(notebookFavorites.userId, viewer.id)))
    .leftJoin(notebookViews, and(eq(notebookViews.notebookId, notebooks.id), eq(notebookViews.userId, viewer.id)))
    .where(and(...conds))
    .orderBy(f.view === 'recent' ? desc(notebookViews.viewedAt) : desc(notebooks.updatedAt), asc(notebooks.title))
    .limit(f.limit);
  const [names, links] = await Promise.all([
    namesOf(
      ctx,
      list.map((r) => r.ownerId),
    ),
    linksFor(ctx, list, viewer),
  ]);
  return list.map((r) => ({
    id: r.id,
    title: r.title,
    description: r.description,
    tags: r.tags,
    owner: userOf(names, r.ownerId),
    isTemplate: r.isTemplate,
    links: links(r),
    cellCount: Number(r.cellCount),
    snapshotCount: Number(r.snapshotCount),
    version: r.version,
    favorite: Boolean(r.favorite),
    viewedAt: r.viewedAt ? r.viewedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

/** Tags in use, most used first (the list's tag filter). */
export async function notebookTags(ctx: Ctx): Promise<Array<{ tag: string; count: number }>> {
  const list = await ctx.db.execute(sql`
    select t.tag, count(*)::int as count
    from notebooks n, jsonb_array_elements_text(n.tags) as t(tag)
    where n.is_template = false
    group by t.tag order by count(*) desc, t.tag limit 100`);
  return rows<{ tag: string; count: number }>(list).map((r) => ({ tag: r.tag, count: Number(r.count) }));
}

export async function setFavorite(ctx: Ctx, notebookId: string, userId: string, favorite: boolean): Promise<void> {
  if (favorite) await ctx.db.insert(notebookFavorites).values({ notebookId, userId }).onConflictDoNothing();
  else await ctx.db.delete(notebookFavorites).where(and(eq(notebookFavorites.notebookId, notebookId), eq(notebookFavorites.userId, userId)));
}

export async function recordView(ctx: Ctx, notebookId: string, userId: string): Promise<void> {
  const now = new Date();
  await ctx.db
    .insert(notebookViews)
    .values({ notebookId, userId, viewedAt: now })
    .onConflictDoUpdate({ target: [notebookViews.notebookId, notebookViews.userId], set: { viewedAt: now } });
}
