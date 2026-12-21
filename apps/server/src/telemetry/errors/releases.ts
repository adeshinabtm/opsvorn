// Release health: per release of a service, the issues it introduced or regressed, its error volume,
// crash-free sessions and users (from SDK session updates, RUM sessions and pluggable providers such
// as mobile crash reporting), adoption, and a comparison between two releases.
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { etIssues, etReleases, etSessionUsers, etSessions, etStats } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import { iso, releaseOrder } from './ingest';
import { summarize } from './issues';
import { assigneeNames } from './ownership';
import { DAY, HOUR, compareReleases, hourOf, isObj, normalizeRelease, num, rows, sha1, toEpochMs } from './util';

// ---------------------------------------------------------------- crash-free providers

export interface CrashFreeQuery {
  service: string;
  release: string;
  env?: string | null;
  from: number;
  to: number;
}

export interface CrashFreeCounts {
  sessions: number;
  crashedSessions: number;
  erroredSessions?: number;
  users?: number;
  crashedUsers?: number;
}

/** Extra session sources (mobile crash reporting) added to SDK sessions. */
export type CrashFreeProvider = (ctx: Ctx, q: CrashFreeQuery) => Promise<CrashFreeCounts | null>;

const providers = new Map<string, CrashFreeProvider>();

export function registerCrashFreeProvider(name: string, provider: CrashFreeProvider | null): void {
  if (provider) providers.set(name, provider);
  else providers.delete(name);
}

// ---------------------------------------------------------------- SDK sessions

export interface SessionUpdate {
  service: string;
  env?: string | null;
  release?: string | null;
  /** Epoch ms of the update. */
  ts: number;
  /** New sessions in this update (1 for a Sentry session with init: true). */
  started: number;
  errored: number;
  crashed: number;
  abnormal: number;
  /** Distinct id of the user or device, hashed before storage. */
  did?: string | null;
}

/** Adds session counts per service, env, release and hour. */
export async function recordSessions(ctx: Pick<Ctx, 'db'>, updates: SessionUpdate[]): Promise<number> {
  const buckets = new Map<string, { service: string; env: string; release: string; ts: Date; total: number; errored: number; crashed: number; abnormal: number }>();
  const userRows = new Map<string, { service: string; env: string; release: string; userKey: string; crashed: boolean; lastSeenAt: Date }>();
  for (const u of updates) {
    if (!u.service) continue;
    const env = (u.env ?? '').slice(0, 100);
    const release = normalizeRelease(u.release) ?? '';
    const hour = hourOf(u.ts);
    const key = [u.service, env, release, hour].join('\u0001');
    const b = buckets.get(key) ?? { service: u.service, env, release, ts: new Date(hour), total: 0, errored: 0, crashed: 0, abnormal: 0 };
    b.total += Math.max(0, u.started);
    b.errored += Math.max(0, u.errored);
    b.crashed += Math.max(0, u.crashed);
    b.abnormal += Math.max(0, u.abnormal);
    buckets.set(key, b);
    if (u.did) {
      const userKey = `did:${sha1(String(u.did)).slice(0, 24)}`;
      const k = [u.service, env, release, userKey].join('\u0001');
      const prev = userRows.get(k);
      userRows.set(k, { service: u.service, env, release, userKey, crashed: !!prev?.crashed || u.crashed > 0, lastSeenAt: new Date(Math.max(u.ts, prev?.lastSeenAt.getTime() ?? 0)) });
    }
  }
  const list = [...buckets.values()].filter((b) => b.total || b.errored || b.crashed || b.abnormal);
  for (let i = 0; i < list.length; i += 400) {
    await ctx.db
      .insert(etSessions)
      .values(list.slice(i, i + 400))
      .onConflictDoUpdate({
        target: [etSessions.service, etSessions.env, etSessions.release, etSessions.ts],
        set: {
          total: sql`${etSessions.total} + excluded.total`,
          errored: sql`${etSessions.errored} + excluded.errored`,
          crashed: sql`${etSessions.crashed} + excluded.crashed`,
          abnormal: sql`${etSessions.abnormal} + excluded.abnormal`,
        },
      });
  }
  const users = [...userRows.values()];
  for (let i = 0; i < users.length; i += 400) {
    await ctx.db
      .insert(etSessionUsers)
      .values(users.slice(i, i + 400))
      .onConflictDoUpdate({
        target: [etSessionUsers.service, etSessionUsers.env, etSessionUsers.release, etSessionUsers.userKey],
        set: { crashed: sql`${etSessionUsers.crashed} or excluded.crashed`, lastSeenAt: sql`greatest(${etSessionUsers.lastSeenAt}, excluded.last_seen_at)` },
      });
  }
  return list.length;
}

/** Session updates from a Sentry envelope "session" item (counted when started, and in its final state). */
export function sentrySessionUpdate(payload: Record<string, unknown>, service: string, defaultEnv: string | null, now: number): SessionUpdate | null {
  const attrs = isObj(payload.attrs) ? payload.attrs : {};
  const status = String(payload.status ?? 'ok');
  const final = status !== 'ok';
  const errors = num(payload.errors);
  return {
    service,
    env: typeof attrs.environment === 'string' ? attrs.environment : defaultEnv,
    release: typeof attrs.release === 'string' ? attrs.release : null,
    ts: toEpochMs(payload.timestamp ?? payload.started, now),
    started: payload.init === true ? 1 : 0,
    crashed: status === 'crashed' ? 1 : 0,
    abnormal: status === 'abnormal' ? 1 : 0,
    errored: final && status !== 'crashed' && status !== 'abnormal' && (status === 'errored' || errors > 0) ? 1 : 0,
    did: typeof payload.did === 'string' ? payload.did : null,
  };
}

/** Session updates from a Sentry "sessions" (aggregates) item. */
export function sentrySessionAggregates(payload: Record<string, unknown>, service: string, defaultEnv: string | null, now: number): SessionUpdate[] {
  const attrs = isObj(payload.attrs) ? payload.attrs : {};
  const aggregates = Array.isArray(payload.aggregates) ? payload.aggregates.filter(isObj).slice(0, 1000) : [];
  return aggregates.map((a) => {
    const exited = num(a.exited);
    const errored = num(a.errored);
    const abnormal = num(a.abnormal);
    const crashed = num(a.crashed);
    return {
      service,
      env: typeof attrs.environment === 'string' ? attrs.environment : defaultEnv,
      release: typeof attrs.release === 'string' ? attrs.release : null,
      ts: toEpochMs(a.started, now),
      started: exited + errored + abnormal + crashed,
      errored,
      crashed,
      abnormal,
      did: typeof a.did === 'string' ? a.did : null,
    };
  });
}

// ---------------------------------------------------------------- health

export interface ReleaseHealth {
  service: string;
  version: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  deployedAt: Date | null;
  envs: string[];
  commitCount: number;
  events: number;
  newIssues: number;
  regressedIssues: number;
  /** Events per hour since the release first appeared (or over the range). */
  errorsPerHour: number;
  sessions: number;
  erroredSessions: number;
  crashedSessions: number;
  /** 0..100, null without session data. */
  crashFreeSessions: number | null;
  crashFreeUsers: number | null;
  /** Share of the service's sessions (or events when there are no sessions) in the last 24 hours, 0..100. */
  adoption: number | null;
  users: number;
}

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((1 - part / whole) * 100_000) / 1000 : null);

interface Key {
  service: string;
  version: string;
}

const keyOf = (service: string, version: string) => `${service}\u0001${version}`;

async function healthFor(ctx: Ctx, list: Array<typeof etReleases.$inferSelect>, opts: { env?: string | null; now?: number } = {}): Promise<ReleaseHealth[]> {
  if (!list.length) return [];
  const now = opts.now ?? Date.now();
  const env = opts.env || null;
  const services = [...new Set(list.map((r) => r.service))];
  const versions = [...new Set(list.map((r) => r.version))];
  const inList = (values: string[]) =>
    sql.join(
      values.map((v) => sql`${v}`),
      sql`, `,
    );
  const envCond = env ? sql` and s.env = ${env}` : sql``;
  const [events, created, regressed, sessions, sessionUsers, recentSessions, recentEvents] = await Promise.all([
    ctx.db.execute(
      sql`select i.service, s.release, sum(s.count)::bigint as n from et_stats s join et_issues i on i.id = s.issue_id where s.release in (${inList(versions)}) and i.service in (${inList(services)})${envCond} group by 1, 2`,
    ),
    ctx.db.execute(sql`select service, first_release as release, count(*)::bigint as n from et_issues where merged_into_id is null and first_release in (${inList(versions)}) group by 1, 2`),
    ctx.db.execute(sql`select service, regressed_in_release as release, count(*)::bigint as n from et_issues where merged_into_id is null and regressed_in_release in (${inList(versions)}) group by 1, 2`),
    ctx.db.execute(
      sql`select service, release, sum(total)::bigint as total, sum(errored)::bigint as errored, sum(crashed)::bigint as crashed from et_sessions s where release in (${inList(versions)}) and service in (${inList(services)})${envCond} group by 1, 2`,
    ),
    ctx.db.execute(
      sql`select service, release, count(*)::bigint as users, count(*) filter (where crashed)::bigint as crashed from et_session_users s where release in (${inList(versions)}) and service in (${inList(services)})${envCond} group by 1, 2`,
    ),
    ctx.db.execute(
      sql`select service, release, sum(total)::bigint as n from et_sessions s where service in (${inList(services)}) and ts >= ${iso(now - DAY)}${envCond} group by 1, 2`,
    ),
    ctx.db.execute(
      sql`select i.service, s.release, sum(s.count)::bigint as n from et_stats s join et_issues i on i.id = s.issue_id where i.service in (${inList(services)}) and s.ts >= ${iso(now - DAY)}${envCond} group by 1, 2`,
    ),
  ]);
  const map = (res: unknown, col = 'n') => {
    const m = new Map<string, number>();
    for (const r of rows<Record<string, unknown>>(res)) m.set(keyOf(String(r.service), String(r.release ?? '')), num(r[col]));
    return m;
  };
  const ev = map(events);
  const cr = map(created);
  const rg = map(regressed);
  const sTotal = map(sessions, 'total');
  const sErr = map(sessions, 'errored');
  const sCrash = map(sessions, 'crashed');
  const uTotal = map(sessionUsers, 'users');
  const uCrash = map(sessionUsers, 'crashed');
  const recentS = rows<Record<string, unknown>>(recentSessions);
  const recentE = rows<Record<string, unknown>>(recentEvents);
  const share = (data: Array<Record<string, unknown>>, k: Key) => {
    const all = data.filter((r) => r.service === k.service).reduce((n, r) => n + num(r.n), 0);
    if (!all) return null;
    const mine = data.filter((r) => r.service === k.service && r.release === k.version).reduce((n, r) => n + num(r.n), 0);
    return Math.round((mine / all) * 1000) / 10;
  };
  const out: ReleaseHealth[] = [];
  for (const r of list) {
    const k = keyOf(r.service, r.version);
    let sessionsN = sTotal.get(k) ?? 0;
    let crashedN = sCrash.get(k) ?? 0;
    let erroredN = sErr.get(k) ?? 0;
    let usersN = uTotal.get(k) ?? 0;
    let crashedUsersN = uCrash.get(k) ?? 0;
    for (const p of providers.values()) {
      const extra = await p(ctx, { service: r.service, release: r.version, env, from: r.firstSeenAt.getTime(), to: now }).catch(() => null);
      if (!extra) continue;
      sessionsN += extra.sessions;
      crashedN += extra.crashedSessions;
      erroredN += extra.erroredSessions ?? 0;
      usersN += extra.users ?? 0;
      crashedUsersN += extra.crashedUsers ?? 0;
    }
    const events = ev.get(k) ?? 0;
    const hours = Math.max(1, (Math.min(now, r.lastSeenAt.getTime()) - Math.min(r.firstSeenAt.getTime(), r.deployedAt?.getTime() ?? Infinity)) / HOUR);
    out.push({
      service: r.service,
      version: r.version,
      firstSeenAt: r.firstSeenAt,
      lastSeenAt: r.lastSeenAt,
      deployedAt: r.deployedAt,
      envs: r.envs,
      commitCount: r.commits.length,
      events,
      newIssues: cr.get(k) ?? 0,
      regressedIssues: rg.get(k) ?? 0,
      errorsPerHour: Math.round((events / hours) * 10) / 10,
      sessions: sessionsN,
      erroredSessions: erroredN,
      crashedSessions: crashedN,
      crashFreeSessions: pct(crashedN, sessionsN),
      crashFreeUsers: pct(crashedUsersN, usersN),
      adoption: share(recentS, { service: r.service, version: r.version }) ?? share(recentE, { service: r.service, version: r.version }),
      users: usersN,
    });
  }
  return out;
}

export interface ReleaseListQuery {
  service?: string | null;
  env?: string | null;
  q?: string | null;
  limit?: number;
  now?: number;
}

export async function listReleases(ctx: Ctx, q: ReleaseListQuery = {}): Promise<ReleaseHealth[]> {
  const list = await ctx.db
    .select()
    .from(etReleases)
    .where(and(q.service ? eq(etReleases.service, q.service) : undefined, q.q ? sql`${etReleases.version} ilike ${`%${q.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`}` : undefined))
    .orderBy(desc(etReleases.firstSeenAt))
    .limit(Math.min(Math.max(1, q.limit ?? 50), 200));
  return healthFor(ctx, list, q);
}

async function getRelease(ctx: Pick<Ctx, 'db'>, service: string, version: string) {
  const [r] = await ctx.db.select().from(etReleases).where(and(eq(etReleases.service, service), eq(etReleases.version, version)));
  if (!r) throw notFound('Release');
  return r;
}

/** The release before this one (by version order, else first seen). */
async function previousRelease(ctx: Pick<Ctx, 'db'>, service: string, version: string): Promise<string | null> {
  const list = await ctx.db.select({ version: etReleases.version }).from(etReleases).where(eq(etReleases.service, service));
  const order = await releaseOrder(ctx, service);
  const older = list.map((r) => r.version).filter((v) => compareReleases(v, version, order) < 0);
  return older.sort((a, b) => compareReleases(b, a, order))[0] ?? null;
}

async function issuesIn(ctx: Pick<Ctx, 'db'>, service: string, column: 'first' | 'regressed', version: string, env: string | null) {
  const list = await ctx.db
    .select()
    .from(etIssues)
    .where(and(isNull(etIssues.mergedIntoId), eq(etIssues.service, service), column === 'first' ? eq(etIssues.firstRelease, version) : eq(etIssues.regressedInRelease, version)))
    .orderBy(desc(etIssues.count))
    .limit(50);
  const [names, counts] = await Promise.all([assigneeNames(ctx, list.map((i) => i.assignee)), releaseCounts(ctx, list.map((i) => i.id), version, env)]);
  return list.map((i) => ({ ...summarize(i, names), releaseCount: counts.get(i.id) ?? 0 })).sort((a, b) => b.releaseCount - a.releaseCount);
}

/** Events of each issue in one release. */
async function releaseCounts(ctx: Pick<Ctx, 'db'>, issueIds: string[], version: string, env: string | null) {
  if (!issueIds.length) return new Map<string, number>();
  const list = await ctx.db
    .select({ issueId: etStats.issueId, n: sql<unknown>`sum(${etStats.count})` })
    .from(etStats)
    .where(and(inArray(etStats.issueId, issueIds), eq(etStats.release, version), env ? eq(etStats.env, env) : undefined))
    .groupBy(etStats.issueId);
  return new Map(list.map((r) => [r.issueId, num(r.n)]));
}

/** Issues with the most events in a release. */
async function topIssues(ctx: Pick<Ctx, 'db'>, service: string, version: string, env: string | null) {
  const top = rows<{ issue_id: string; n: unknown }>(
    await ctx.db.execute(
      sql`select s.issue_id, sum(s.count)::bigint as n from et_stats s join et_issues i on i.id = s.issue_id where i.service = ${service} and s.release = ${version}${env ? sql` and s.env = ${env}` : sql``} group by 1 order by 2 desc limit 20`,
    ),
  );
  if (!top.length) return [];
  const list = await ctx.db
    .select()
    .from(etIssues)
    .where(
      inArray(
        etIssues.id,
        top.map((t) => t.issue_id),
      ),
    );
  const names = await assigneeNames(ctx, list.map((i) => i.assignee));
  return top
    .map((t) => {
      const i = list.find((x) => x.id === t.issue_id);
      return i ? { ...summarize(i, names), releaseCount: num(t.n) } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
}

/** Hourly events and sessions of a release (since it appeared, at most 14 days). */
async function releaseSeries(ctx: Pick<Ctx, 'db'>, service: string, version: string, from: number, to: number, env: string | null) {
  const start = hourOf(Math.max(from, to - 14 * DAY));
  const step = Math.max(HOUR, Math.ceil((to - start) / 96 / HOUR) * HOUR);
  const n = Math.max(1, Math.ceil((to - start) / step));
  const out = Array.from({ length: n }, (_, i) => ({ ts: start + i * step, events: 0, sessions: 0, crashed: 0 }));
  const bucket = (col: string) => sql.raw(`floor((extract(epoch from ${col}) * 1000 - ${start}) / ${step})::int`);
  const [ev, se] = await Promise.all([
    ctx.db.execute(
      sql`select ${bucket('s.ts')} as b, sum(s.count)::bigint as n from et_stats s join et_issues i on i.id = s.issue_id where i.service = ${service} and s.release = ${version} and s.ts >= ${iso(start)}${env ? sql` and s.env = ${env}` : sql``} group by 1`,
    ),
    ctx.db.execute(
      sql`select ${bucket('s.ts')} as b, sum(s.total)::bigint as n, sum(s.crashed)::bigint as c from et_sessions s where s.service = ${service} and s.release = ${version} and s.ts >= ${iso(start)}${env ? sql` and s.env = ${env}` : sql``} group by 1`,
    ),
  ]);
  for (const r of rows<{ b: unknown; n: unknown }>(ev)) {
    const b = num(r.b);
    if (b >= 0 && b < n) out[b]!.events += num(r.n);
  }
  for (const r of rows<{ b: unknown; n: unknown; c: unknown }>(se)) {
    const b = num(r.b);
    if (b >= 0 && b < n) {
      out[b]!.sessions += num(r.n);
      out[b]!.crashed += num(r.c);
    }
  }
  return { step, points: out };
}

export async function releaseDetail(ctx: Ctx, service: string, version: string, opts: { env?: string | null; now?: number } = {}) {
  const now = opts.now ?? Date.now();
  const r = await getRelease(ctx, service, version);
  const [health] = await healthFor(ctx, [r], opts);
  const prevVersion = await previousRelease(ctx, service, version);
  const prev = prevVersion ? (await healthFor(ctx, [await getRelease(ctx, service, prevVersion)], opts))[0] ?? null : null;
  const [newIssues, regressedIssues, top, series] = await Promise.all([
    issuesIn(ctx, service, 'first', version, opts.env ?? null),
    issuesIn(ctx, service, 'regressed', version, opts.env ?? null),
    topIssues(ctx, service, version, opts.env ?? null),
    releaseSeries(ctx, service, version, Math.min(r.firstSeenAt.getTime(), r.deployedAt?.getTime() ?? Infinity), now, opts.env ?? null),
  ]);
  return { release: { ...r, commits: r.commits }, health: health!, previous: prev, newIssues, regressedIssues, topIssues: top, series };
}

/** Two releases side by side: health deltas, and issues only one of them has. */
export async function compareReleaseHealth(ctx: Ctx, service: string, a: string, b: string, opts: { env?: string | null; now?: number } = {}) {
  const [ra, rb] = await Promise.all([getRelease(ctx, service, a), getRelease(ctx, service, b)]);
  const [ha, hb] = await healthFor(ctx, [ra, rb], opts);
  const env = opts.env ?? null;
  const issuesOf = async (version: string) =>
    new Map(
      rows<{ issue_id: string; n: unknown }>(
        await ctx.db.execute(
          sql`select s.issue_id, sum(s.count)::bigint as n from et_stats s join et_issues i on i.id = s.issue_id where i.service = ${service} and s.release = ${version}${env ? sql` and s.env = ${env}` : sql``} group by 1 limit 5000`,
        ),
      ).map((r) => [r.issue_id, num(r.n)]),
    );
  const [ia, ib] = await Promise.all([issuesOf(a), issuesOf(b)]);
  const onlyB = [...ib.keys()].filter((id) => !ia.has(id));
  const onlyA = [...ia.keys()].filter((id) => !ib.has(id));
  /** The 50 busiest in that release, with their events in it. */
  const load = async (ids: string[], counts: Map<string, number>) => {
    if (!ids.length) return [];
    const top = ids.sort((x, y) => (counts.get(y) ?? 0) - (counts.get(x) ?? 0)).slice(0, 50);
    const list = await ctx.db.select().from(etIssues).where(inArray(etIssues.id, top));
    const names = await assigneeNames(ctx, list.map((i) => i.assignee));
    return list.map((i) => ({ ...summarize(i, names), releaseCount: counts.get(i.id) ?? 0 })).sort((x, y) => y.releaseCount - x.releaseCount);
  };
  const delta = (x: number | null, y: number | null) => (x === null || y === null ? null : Math.round((y - x) * 1000) / 1000);
  return {
    a: ha!,
    b: hb!,
    delta: {
      events: hb!.events - ha!.events,
      errorsPerHour: delta(ha!.errorsPerHour, hb!.errorsPerHour),
      crashFreeSessions: delta(ha!.crashFreeSessions, hb!.crashFreeSessions),
      crashFreeUsers: delta(ha!.crashFreeUsers, hb!.crashFreeUsers),
      newIssues: hb!.newIssues - ha!.newIssues,
    },
    onlyInA: await load(onlyA, ia),
    onlyInB: await load(onlyB, ib),
    shared: [...ia.keys()].filter((id) => ib.has(id)).length,
  };
}

/** Services with releases (pickers). */
export async function releaseServices(ctx: Pick<Ctx, 'db'>): Promise<string[]> {
  const list = await ctx.db.selectDistinct({ service: etReleases.service }).from(etReleases).orderBy(etReleases.service);
  return list.map((r) => r.service);
}

/** Crash-free sessions of a service over a window (SLO-style read for dashboards and monitors). */
export async function crashFreeRate(ctx: Pick<Ctx, 'db'>, service: string, from: number, to: number, env?: string | null): Promise<{ sessions: number; crashed: number; crashFree: number | null }> {
  const [r] = rows<{ total: unknown; crashed: unknown }>(
    await ctx.db.execute(
      sql`select coalesce(sum(total), 0)::bigint as total, coalesce(sum(crashed), 0)::bigint as crashed from et_sessions where service = ${service} and ts >= ${iso(from)} and ts < ${iso(to)}${env ? sql` and env = ${env}` : sql``}`,
    ),
  );
  const sessions = num(r?.total);
  const crashed = num(r?.crashed);
  return { sessions, crashed, crashFree: pct(crashed, sessions) };
}
