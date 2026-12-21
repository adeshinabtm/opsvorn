// Crash issues: grouping upserts, regressions (a resolved issue that occurs again in a version it
// should be fixed in reopens) and moving crashes between issues when late symbols change their
// fingerprint.
import { and, eq, sql } from 'drizzle-orm';
import { mobileCrashes, mobileIssues } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import {
  compareVersions,
  type CrashKind,
  type MobileIssue,
  type MobileIssueStatus,
  type SymbolicationState,
} from '../../shared/mobile';
import { rows } from '../rum/sqlutil';

type DbCtx = Pick<Ctx, 'db'>;
export type IssueRow = typeof mobileIssues.$inferSelect;

const NEW_ISSUE_MS = 24 * 3600_000;

export interface IssueHit {
  appId: string;
  fingerprint: string;
  kind: CrashKind;
  errorType: string;
  message: string;
  culprit: string | null;
  ts: Date;
  version: string | null;
  count?: number;
}

export interface IssueOutcome {
  id: string;
  /** This hit created the issue. */
  created: boolean;
  /** This hit reopened a resolved issue. */
  regressed: boolean;
  status: MobileIssueStatus;
}

/** A resolved issue regresses when it occurs after it was resolved, in the fixed version or later. */
export function regresses(issue: { status: string; resolvedAt: Date | null; resolvedInVersion: string | null }, ts: Date, version: string | null): boolean {
  if (issue.status !== 'resolved') return false;
  if (issue.resolvedAt && ts.getTime() <= issue.resolvedAt.getTime()) return false;
  if (!issue.resolvedInVersion) return true;
  // Crashes from older versions (users who have not updated yet) are expected.
  return !!version && compareVersions(version, issue.resolvedInVersion) >= 0;
}

/** Counts one (or `count`) crash into its issue, creating or reopening it as needed. */
export async function upsertIssue(ctx: DbCtx, hit: IssueHit): Promise<IssueOutcome> {
  const count = Math.max(1, hit.count ?? 1);
  const message = hit.message.slice(0, 2000);
  const errorType = hit.errorType.slice(0, 200) || 'Crash';
  const [row] = await ctx.db
    .insert(mobileIssues)
    .values({
      appId: hit.appId,
      fingerprint: hit.fingerprint,
      kind: hit.kind,
      errorType,
      message,
      culprit: hit.culprit,
      count,
      firstSeenAt: hit.ts,
      lastSeenAt: hit.ts,
      firstVersion: hit.version,
      lastVersion: hit.version,
    })
    .onConflictDoUpdate({
      target: [mobileIssues.appId, mobileIssues.fingerprint],
      set: {
        count: sql`${mobileIssues.count} + excluded.count`,
        firstSeenAt: sql`least(${mobileIssues.firstSeenAt}, excluded.first_seen_at)`,
        lastSeenAt: sql`greatest(${mobileIssues.lastSeenAt}, excluded.last_seen_at)`,
        firstVersion: sql`case when excluded.first_seen_at < ${mobileIssues.firstSeenAt} then coalesce(excluded.first_version, ${mobileIssues.firstVersion}) else coalesce(${mobileIssues.firstVersion}, excluded.first_version) end`,
        lastVersion: sql`case when excluded.last_seen_at >= ${mobileIssues.lastSeenAt} then coalesce(excluded.last_version, ${mobileIssues.lastVersion}) else ${mobileIssues.lastVersion} end`,
        message: sql`case when excluded.last_seen_at >= ${mobileIssues.lastSeenAt} and excluded.message <> '' then excluded.message else ${mobileIssues.message} end`,
        culprit: sql`case when excluded.last_seen_at >= ${mobileIssues.lastSeenAt} then coalesce(excluded.culprit, ${mobileIssues.culprit}) else coalesce(${mobileIssues.culprit}, excluded.culprit) end`,
      },
    })
    .returning({
      id: mobileIssues.id,
      status: mobileIssues.status,
      resolvedAt: mobileIssues.resolvedAt,
      resolvedInVersion: mobileIssues.resolvedInVersion,
      inserted: sql<boolean>`(xmax = 0)`,
    });
  const created = row!.inserted === true || String(row!.inserted) === 'true';
  let status = row!.status as MobileIssueStatus;
  let regressed = false;
  if (!created && regresses(row!, hit.ts, hit.version)) {
    // Conditional on the status so concurrent hits reopen it once.
    const reopened = await ctx.db
      .update(mobileIssues)
      .set({ status: 'open', resolvedAt: null, regressedAt: hit.ts, regressedVersion: hit.version })
      .where(and(eq(mobileIssues.id, row!.id), eq(mobileIssues.status, 'resolved')))
      .returning({ id: mobileIssues.id });
    if (reopened.length) {
      regressed = true;
      status = 'open';
    }
  }
  return { id: row!.id, created, regressed, status };
}

/**
 * Moves a stored crash to the issue of its new fingerprint (after re-symbolication). A newly created
 * issue inherits a resolved or ignored status from the old one; the old issue is deleted once no
 * crash references it.
 */
export async function regroupCrash(
  ctx: DbCtx,
  crash: { id: number; appId: string; issueId: string | null; ts: Date; version: string | null },
  next: { fingerprint: string; kind: CrashKind; errorType: string; message: string; culprit: string | null },
): Promise<IssueOutcome> {
  const [old] = crash.issueId ? await ctx.db.select().from(mobileIssues).where(eq(mobileIssues.id, crash.issueId)) : [];
  if (old && old.fingerprint === next.fingerprint) return { id: old.id, created: false, regressed: false, status: old.status as MobileIssueStatus };
  const outcome = await upsertIssue(ctx, { ...next, appId: crash.appId, ts: crash.ts, version: crash.version });
  if (!crash.issueId || crash.issueId !== outcome.id) {
    if (old && outcome.created && old.status !== 'open') {
      await ctx.db
        .update(mobileIssues)
        .set({ status: old.status, resolvedAt: old.resolvedAt, resolvedInVersion: old.resolvedInVersion })
        .where(eq(mobileIssues.id, outcome.id));
      outcome.status = old.status as MobileIssueStatus;
    }
    await ctx.db.update(mobileCrashes).set({ issueId: outcome.id, fingerprint: next.fingerprint }).where(eq(mobileCrashes.id, crash.id));
    if (old) {
      await ctx.db
        .update(mobileIssues)
        .set({ count: sql`greatest(${mobileIssues.count} - 1, 0)` })
        .where(eq(mobileIssues.id, old.id));
      await ctx.db.execute(
        sql`delete from mobile_issues where id = ${old.id} and not exists (select 1 from mobile_crashes where issue_id = ${old.id})`,
      );
    }
  }
  return outcome;
}

export interface IssueStatusChange {
  status: MobileIssueStatus;
  /** Resolved: the version expected to contain the fix (crashes from older versions do not reopen it). */
  resolvedInVersion?: string | null;
}

export async function setIssueStatus(ctx: DbCtx, appId: string, id: string, change: IssueStatusChange, now = new Date()): Promise<IssueRow> {
  const set: Partial<typeof mobileIssues.$inferInsert> =
    change.status === 'resolved'
      ? { status: 'resolved', resolvedAt: now, resolvedInVersion: change.resolvedInVersion?.trim() || null, regressedAt: null, regressedVersion: null }
      : change.status === 'open'
        ? { status: 'open', resolvedAt: null, resolvedInVersion: null }
        : { status: 'ignored' };
  const [row] = await ctx.db
    .update(mobileIssues)
    .set(set)
    .where(and(eq(mobileIssues.id, id), eq(mobileIssues.appId, appId)))
    .returning();
  if (!row) throw notFound('Crash issue');
  return row;
}

export interface IssueExtras {
  users?: number;
  sessions?: number;
  symbolication?: SymbolicationState | null;
}

export function toMobileIssue(row: IssueRow, extra: IssueExtras = {}, now = Date.now()): MobileIssue {
  return {
    id: row.id,
    appId: row.appId,
    fingerprint: row.fingerprint,
    kind: row.kind as CrashKind,
    errorType: row.errorType,
    message: row.message,
    culprit: row.culprit,
    status: row.status as MobileIssueStatus,
    count: Number(row.count),
    users: extra.users ?? 0,
    sessions: extra.sessions ?? 0,
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    firstVersion: row.firstVersion,
    lastVersion: row.lastVersion,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedInVersion: row.resolvedInVersion,
    regressedAt: row.regressedAt?.toISOString() ?? null,
    regressedVersion: row.regressedVersion,
    isNew: now - row.firstSeenAt.getTime() < NEW_ISSUE_MS,
    symbolication: extra.symbolication ?? 'not_needed',
  };
}

/** Distinct users and sessions per issue since `from` (users fall back to the session). */
export async function issueReach(ctx: DbCtx, ids: string[], from: Date): Promise<Map<string, { users: number; sessions: number; symbolication: SymbolicationState | null }>> {
  const out = new Map<string, { users: number; sessions: number; symbolication: SymbolicationState | null }>();
  if (!ids.length) return out;
  const res = await ctx.db.execute(sql`
    select c.issue_id as id,
           count(distinct coalesce(c.user_id, 'session:' || c.session_id))::int as users,
           count(distinct c.session_id)::int as sessions,
           (array_agg(c.symbolication order by c.ts desc))[1] as symbolication
    from mobile_crashes c
    where c.issue_id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}) and c.ts >= ${from.toISOString()}::timestamptz
    group by c.issue_id`);
  for (const r of rows<{ id: string; users: number; sessions: number; symbolication: string | null }>(res)) {
    out.set(r.id, { users: Number(r.users), sessions: Number(r.sessions), symbolication: (r.symbolication as SymbolicationState | null) ?? null });
  }
  return out;
}
