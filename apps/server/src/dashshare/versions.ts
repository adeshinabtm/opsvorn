import { and, asc, desc, eq, inArray, lt, lte, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { parseDashboard, storable } from '../api/dashboards';
import { audit } from '../api/helpers';
import { withPowerpacks } from '../dashboards/powerpacks';
import { auditLog, dashboardDeletions, dashboardReports, dashboards, dashboardShareLinks, dashboardVersions, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { sha256 } from '../lib/crypto';
import { badRequest, errorMessage, notFound } from '../lib/util';
import {
  contentOf,
  diffDashboards,
  EMPTY_DASHBOARD,
  SHARE_LIMITS,
  stableJson,
  type DashboardVersion,
  type DashboardVersionSummary,
  type DeletedDashboard,
  type VersionAuthor,
  type VersionDiffResponse,
  type VersionKind,
} from '../shared/dashshare';
import { flattenWidgets, type Dashboard, type DashboardInput, type TemplateVariable, type Widget } from '../shared/dashboards';

const DAY = 86_400_000;

type VersionRow = typeof dashboardVersions.$inferSelect;

export const contentHash = (d: DashboardInput) => sha256(stableJson(contentOf(d)));

/** A dashboard by id with its author, or null when it does not exist (any more). */
export async function findDashboard(ctx: Ctx, id: string): Promise<Dashboard | null> {
  const [r] = await ctx.db
    .select({ d: dashboards, authorName: users.name })
    .from(dashboards)
    .leftJoin(users, eq(users.id, dashboards.createdBy))
    .where(eq(dashboards.id, id));
  if (!r) return null;
  const d = r.d;
  return withPowerpacks(ctx.db, {
    id: d.id,
    title: d.title,
    description: d.description,
    tags: d.tags,
    defaultRange: d.defaultRange,
    variables: d.variables as unknown as TemplateVariable[],
    widgets: d.widgets as unknown as Widget[],
    createdBy: d.createdBy ? { id: d.createdBy, name: r.authorName ?? 'Unknown user' } : null,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  });
}

export async function requireDashboard(ctx: Ctx, id: string): Promise<Dashboard> {
  const d = await findDashboard(ctx, id);
  if (!d) throw notFound('Dashboard');
  return d;
}

const widgetCount = (d: DashboardInput) => flattenWidgets(d.widgets).length;

function authorOf(user: { id: string; name: string } | null | undefined): VersionAuthor | null {
  return user ? { id: user.id, name: user.name } : null;
}

async function latestVersion(ctx: Ctx, dashboardId: string): Promise<VersionRow | null> {
  const [row] = await ctx.db.select().from(dashboardVersions).where(eq(dashboardVersions.dashboardId, dashboardId)).orderBy(desc(dashboardVersions.version)).limit(1);
  return row ?? null;
}

interface NewVersion {
  kind: VersionKind;
  content: DashboardInput;
  author: VersionAuthor | null;
  summary: string;
  savedAt: Date;
}

/** Appends a version (numbers count up per dashboard; a concurrent insert of the same number retries). */
async function appendVersion(ctx: Ctx, dashboardId: string, v: NewVersion): Promise<VersionRow> {
  const content = contentOf(v.content);
  for (let attempt = 0; ; attempt++) {
    const latest = await latestVersion(ctx, dashboardId);
    try {
      const [row] = await ctx.db
        .insert(dashboardVersions)
        .values({
          dashboardId,
          version: (latest?.version ?? 0) + 1,
          kind: v.kind,
          content,
          hash: contentHash(content),
          authorId: v.author?.id ?? null,
          authorName: v.author?.name ?? null,
          summary: v.summary.slice(0, 500),
          widgetCount: widgetCount(content),
          savedAt: v.savedAt,
        })
        .returning();
      return row!;
    } catch (err) {
      if (attempt >= 4 || !/duplicate|unique/i.test(errorMessage(err))) throw err;
    }
  }
}

/** The user who last changed a dashboard according to the audit log (for changes made outside the editor). */
async function lastEditor(ctx: Ctx, dashboardId: string, actions: string[]): Promise<VersionAuthor | null> {
  const [row] = await ctx.db
    .select({ id: users.id, name: users.name })
    .from(auditLog)
    .innerJoin(users, eq(users.id, auditLog.userId))
    .where(and(eq(auditLog.entityType, 'dashboard'), eq(auditLog.entityId, dashboardId), inArray(auditLog.action, actions)))
    .orderBy(desc(auditLog.id))
    .limit(1);
  return authorOf(row);
}

/**
 * Makes sure the latest version is the dashboard as it is: records the first version of a dashboard
 * saved before history existed, or a version for a change made outside the editor.
 */
async function ensureCurrent(ctx: Ctx, d: Dashboard, latest: VersionRow | null): Promise<VersionRow> {
  const hash = contentHash(d);
  if (latest?.hash === hash) return latest;
  const savedAt = new Date(d.updatedAt);
  if (!latest) {
    const created = d.createdAt === d.updatedAt;
    const author = created ? authorOf(d.createdBy) : await lastEditor(ctx, d.id, ['update', 'restore_version', 'create', 'import', 'clone']);
    return appendVersion(ctx, d.id, { kind: created ? 'created' : 'baseline', content: d, author, savedAt, summary: created ? 'Created' : 'Earliest saved version' });
  }
  const author = await lastEditor(ctx, d.id, ['update']);
  const diff = diffDashboards(latest.content, d);
  return appendVersion(ctx, d.id, { kind: 'external', content: d, author, savedAt: new Date(Math.max(savedAt.getTime(), latest.savedAt.getTime())), summary: diff.summary });
}

/** Records the state a dashboard had before an edit (if history lacks it) and the state after it. */
export async function recordSave(ctx: Ctx, req: FastifyRequest, previous: Dashboard): Promise<void> {
  await ctx.mutex.run(`dashshare:versions:${previous.id}`, async () => {
    const current = await findDashboard(ctx, previous.id);
    if (!current) return;
    const before = await ensureCurrent(ctx, previous, await latestVersion(ctx, previous.id));
    if (before.hash === contentHash(current)) return;
    const diff = diffDashboards(before.content, current);
    await appendVersion(ctx, current.id, { kind: 'edit', content: current, author: authorOf(req.user), savedAt: new Date(current.updatedAt), summary: diff.summary });
    await pruneVersions(ctx, current.id);
  });
}

/** Keeps the newest 100 versions, and older ones while they are less than 90 days old. */
async function pruneVersions(ctx: Ctx, dashboardId: string): Promise<void> {
  const [keep] = await ctx.db
    .select({ version: dashboardVersions.version })
    .from(dashboardVersions)
    .where(eq(dashboardVersions.dashboardId, dashboardId))
    .orderBy(desc(dashboardVersions.version))
    .offset(SHARE_LIMITS.versionsKept - 1)
    .limit(1);
  if (!keep) return;
  await ctx.db
    .delete(dashboardVersions)
    .where(
      and(
        eq(dashboardVersions.dashboardId, dashboardId),
        lt(dashboardVersions.version, keep.version),
        lt(dashboardVersions.savedAt, new Date(Date.now() - SHARE_LIMITS.versionDays * DAY)),
      ),
    );
}

function summaryOf(r: VersionRow, currentHash: string | null, newestCurrent: number | null): DashboardVersionSummary {
  return {
    version: r.version,
    kind: r.kind as VersionKind,
    savedAt: r.savedAt.toISOString(),
    author: r.authorName ? { id: r.authorId, name: r.authorName } : null,
    summary: r.summary,
    widgetCount: r.widgetCount,
    current: currentHash !== null && r.version === newestCurrent,
  };
}

/** The history of a dashboard, newest first (recording the current state first when history lacks it). */
export async function listVersions(ctx: Ctx, dashboardId: string): Promise<DashboardVersionSummary[]> {
  const d = await findDashboard(ctx, dashboardId);
  if (d) await ctx.mutex.run(`dashshare:versions:${d.id}`, async () => void (await ensureCurrent(ctx, d, await latestVersion(ctx, d.id))));
  const list = await ctx.db.select().from(dashboardVersions).where(eq(dashboardVersions.dashboardId, dashboardId)).orderBy(desc(dashboardVersions.version));
  if (!d && !list.length) throw notFound('Dashboard');
  const hash = d ? contentHash(d) : null;
  const newestCurrent = list.find((r) => r.hash === hash)?.version ?? null;
  return list.map((r) => summaryOf(r, hash, newestCurrent));
}

async function versionRow(ctx: Ctx, dashboardId: string, version: number): Promise<VersionRow> {
  const [row] = await ctx.db
    .select()
    .from(dashboardVersions)
    .where(and(eq(dashboardVersions.dashboardId, dashboardId), eq(dashboardVersions.version, version)));
  if (!row) throw notFound('Version');
  return row;
}

async function currentMarker(ctx: Ctx, dashboardId: string): Promise<{ hash: string | null; newest: number | null }> {
  const d = await findDashboard(ctx, dashboardId);
  if (!d) return { hash: null, newest: null };
  const hash = contentHash(d);
  const [row] = await ctx.db
    .select({ version: dashboardVersions.version })
    .from(dashboardVersions)
    .where(and(eq(dashboardVersions.dashboardId, dashboardId), eq(dashboardVersions.hash, hash)))
    .orderBy(desc(dashboardVersions.version))
    .limit(1);
  return { hash, newest: row?.version ?? null };
}

export async function getVersion(ctx: Ctx, dashboardId: string, version: number): Promise<DashboardVersion> {
  const row = await versionRow(ctx, dashboardId, version);
  const marker = await currentMarker(ctx, dashboardId);
  return { ...summaryOf(row, marker.hash, marker.newest), dashboardId, content: row.content };
}

/**
 * What changed in a version: against the version before it (`previous`, the default), the dashboard
 * as it is now (`current`) or another version number. The earlier side is always `from`.
 */
export async function diffVersion(ctx: Ctx, dashboardId: string, version: number, against: string | undefined): Promise<VersionDiffResponse> {
  const row = await versionRow(ctx, dashboardId, version);
  const marker = await currentMarker(ctx, dashboardId);
  const summary = (r: VersionRow) => summaryOf(r, marker.hash, marker.newest);
  if (against === 'current') {
    const d = await requireDashboard(ctx, dashboardId);
    return { from: summary(row), to: null, diff: diffDashboards(row.content, d) };
  }
  if (!against || against === 'previous') {
    const [prev] = await ctx.db
      .select()
      .from(dashboardVersions)
      .where(and(eq(dashboardVersions.dashboardId, dashboardId), lt(dashboardVersions.version, version)))
      .orderBy(desc(dashboardVersions.version))
      .limit(1);
    return { from: prev ? summary(prev) : null, to: summary(row), diff: diffDashboards(prev?.content ?? EMPTY_DASHBOARD, row.content) };
  }
  const n = Number(against);
  if (!Number.isInteger(n) || n < 1) throw badRequest('against must be "previous", "current" or a version number');
  const other = await versionRow(ctx, dashboardId, n);
  const [a, b] = other.version < row.version ? [other, row] : [row, other];
  return { from: summary(a), to: summary(b), diff: diffDashboards(a.content, b.content) };
}

/** Puts a dashboard back the way it was in `version` (recorded as a new version, so it can be undone). */
export async function restoreVersion(ctx: Ctx, req: FastifyRequest, dashboardId: string, version: number): Promise<Dashboard> {
  const row = await versionRow(ctx, dashboardId, version);
  // Validated with today's rules: a version saved before a rule existed may need fixing first.
  const input = parseDashboard(row.content);
  return ctx.mutex.run(`dashshare:versions:${dashboardId}`, async () => {
    const prev = await requireDashboard(ctx, dashboardId);
    await ensureCurrent(ctx, prev, await latestVersion(ctx, dashboardId));
    if (contentHash(prev) === contentHash(input)) return prev;
    const next = new Date(Math.max(Date.now(), Date.parse(prev.updatedAt) + 1));
    await ctx.db
      .update(dashboards)
      .set({ ...storable(input), updatedAt: next })
      .where(eq(dashboards.id, dashboardId));
    const d = await requireDashboard(ctx, dashboardId);
    const changes = diffDashboards(prev, d);
    await appendVersion(ctx, dashboardId, {
      kind: 'restore',
      content: d,
      author: authorOf(req.user),
      savedAt: new Date(d.updatedAt),
      summary: `Restored version ${version}${changes.unchanged ? '' : ` (${changes.summary.charAt(0).toLowerCase()}${changes.summary.slice(1)})`}`,
    });
    await pruneVersions(ctx, dashboardId);
    await audit(ctx, req, 'restore_version', 'dashboard', dashboardId, { title: d.title, version });
    return d;
  });
}

// ---------------------------------------------------------------- deleted dashboards

/** Records a first version of every dashboard without history, and versions for changes made outside the editor. */
export async function syncVersions(ctx: Ctx): Promise<number> {
  const stale = await ctx.db
    .select({ id: dashboards.id })
    .from(dashboards)
    .where(
      sql`not exists (select 1 from ${dashboardVersions} v where v.dashboard_id = ${dashboards.id} and v.saved_at >= date_trunc('milliseconds', ${dashboards.updatedAt}))`,
    )
    .limit(200);
  let recorded = 0;
  for (const { id } of stale) {
    await ctx.mutex.run(`dashshare:versions:${id}`, async () => {
      const d = await findDashboard(ctx, id);
      if (!d) return;
      const latest = await latestVersion(ctx, id);
      const row = await ensureCurrent(ctx, d, latest);
      if (row !== latest) recorded++;
    });
  }
  return recorded;
}

/** Notices dashboards deleted since the last check (they have history but no row) and keeps them restorable. */
export async function detectDeletions(ctx: Ctx): Promise<number> {
  const gone = await ctx.db
    .selectDistinct({ id: dashboardVersions.dashboardId })
    .from(dashboardVersions)
    .where(
      sql`not exists (select 1 from ${dashboards} d where d.id = ${dashboardVersions.dashboardId}) and not exists (select 1 from ${dashboardDeletions} x where x.dashboard_id = ${dashboardVersions.dashboardId})`,
    )
    .limit(200);
  for (const { id } of gone) {
    const [latest] = await ctx.db.select().from(dashboardVersions).where(eq(dashboardVersions.dashboardId, id)).orderBy(desc(dashboardVersions.version)).limit(1);
    if (!latest) continue;
    const [entry] = await ctx.db
      .select({ at: auditLog.createdAt, userId: auditLog.userId, name: users.name })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.userId))
      .where(and(eq(auditLog.entityType, 'dashboard'), eq(auditLog.entityId, id), eq(auditLog.action, 'delete')))
      .orderBy(desc(auditLog.id))
      .limit(1);
    const deletedAt = entry?.at ?? new Date();
    await ctx.db
      .insert(dashboardDeletions)
      .values({
        dashboardId: id,
        title: latest.content.title || 'Untitled dashboard',
        deletedAt,
        deletedById: entry?.userId ?? null,
        deletedByName: entry?.name ?? null,
        purgeAt: new Date(deletedAt.getTime() + SHARE_LIMITS.deletedDays * DAY),
      })
      .onConflictDoNothing();
  }
  return gone.length;
}

/** Forgets dashboards deleted more than 30 days ago: their history, links and reports. */
export async function purgeDeletions(ctx: Ctx, now = new Date()): Promise<number> {
  const expired = await ctx.db.select({ id: dashboardDeletions.dashboardId }).from(dashboardDeletions).where(lte(dashboardDeletions.purgeAt, now));
  for (const { id } of expired) {
    if (await findDashboard(ctx, id)) {
      await ctx.db.delete(dashboardDeletions).where(eq(dashboardDeletions.dashboardId, id));
      continue;
    }
    await ctx.db.delete(dashboardVersions).where(eq(dashboardVersions.dashboardId, id));
    await ctx.db.delete(dashboardShareLinks).where(eq(dashboardShareLinks.dashboardId, id));
    await ctx.db.delete(dashboardReports).where(eq(dashboardReports.dashboardId, id));
    await ctx.db.delete(dashboardDeletions).where(eq(dashboardDeletions.dashboardId, id));
  }
  return expired.length;
}

export async function listDeleted(ctx: Ctx): Promise<DeletedDashboard[]> {
  await detectDeletions(ctx);
  const list = await ctx.db.select().from(dashboardDeletions).where(sql`${dashboardDeletions.purgeAt} > now()`).orderBy(desc(dashboardDeletions.deletedAt));
  if (!list.length) return [];
  const counts = await ctx.db
    .select({ id: dashboardVersions.dashboardId, n: sql<number>`count(*)::int`, last: sql<number>`max(${dashboardVersions.version})` })
    .from(dashboardVersions)
    .where(
      inArray(
        dashboardVersions.dashboardId,
        list.map((d) => d.dashboardId),
      ),
    )
    .groupBy(dashboardVersions.dashboardId);
  const latest = new Map<string, number>();
  for (const c of counts) {
    const [row] = await ctx.db
      .select({ widgetCount: dashboardVersions.widgetCount })
      .from(dashboardVersions)
      .where(and(eq(dashboardVersions.dashboardId, c.id), eq(dashboardVersions.version, Number(c.last))));
    latest.set(c.id, row?.widgetCount ?? 0);
  }
  return list
    .filter((d) => counts.some((c) => c.id === d.dashboardId))
    .map((d) => ({
      id: d.dashboardId,
      title: d.title,
      deletedAt: d.deletedAt.toISOString(),
      deletedBy: d.deletedByName ? { id: d.deletedById, name: d.deletedByName } : null,
      purgeAt: d.purgeAt.toISOString(),
      versions: Number(counts.find((c) => c.id === d.dashboardId)?.n ?? 0),
      widgetCount: latest.get(d.dashboardId) ?? 0,
    }));
}

/** Brings a deleted dashboard back (same id, so its links, reports and history work again). */
export async function restoreDeleted(ctx: Ctx, req: FastifyRequest, dashboardId: string): Promise<Dashboard> {
  await detectDeletions(ctx);
  return ctx.mutex.run(`dashshare:versions:${dashboardId}`, async () => {
    if (await findDashboard(ctx, dashboardId)) throw badRequest('This dashboard was already restored');
    const [deletion] = await ctx.db.select().from(dashboardDeletions).where(eq(dashboardDeletions.dashboardId, dashboardId));
    const latest = await latestVersion(ctx, dashboardId);
    if (!deletion || !latest) throw notFound('Deleted dashboard');
    const input = parseDashboard(latest.content);
    const [first] = await ctx.db.select().from(dashboardVersions).where(eq(dashboardVersions.dashboardId, dashboardId)).orderBy(asc(dashboardVersions.version)).limit(1);
    const creator = first?.authorId ? (await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, first.authorId)))[0] : undefined;
    const now = new Date();
    await ctx.db.insert(dashboards).values({
      id: dashboardId,
      ...storable(input),
      createdBy: creator?.id ?? req.user?.id ?? null,
      createdAt: first?.savedAt ?? now,
      updatedAt: now,
    });
    await ctx.db.delete(dashboardDeletions).where(eq(dashboardDeletions.dashboardId, dashboardId));
    const d = await requireDashboard(ctx, dashboardId);
    await appendVersion(ctx, dashboardId, { kind: 'restore', content: d, author: authorOf(req.user), savedAt: now, summary: `Restored after it was deleted (version ${latest.version})` });
    await audit(ctx, req, 'restore', 'dashboard', dashboardId, { title: d.title, version: latest.version });
    return d;
  });
}
