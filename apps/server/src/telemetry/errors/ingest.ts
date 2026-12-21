// Ingestion: every source (APM spans, RUM, logs, mobile crashes, Sentry SDKs, the events API) ends
// here. Events are normalized, symbolicated, grouped into issues by fingerprint, deduplicated by
// event id (and by span, so one exception reported by a span, a log line and an SDK counts once),
// sampled into et_events, counted per minute in et_stats, and the lifecycle rules that depend on new
// events run: regressions, ignore-until conditions, resolve in the next release, and ownership.
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { etAliases, etEvents, etFingerprintRules, etFingerprints, etIssueUsers, etIssues, etProjects, etReleases, etStats } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { addActivity, type ActivityEntry } from './activity';
import { culpritOf, groupEvent, titleOf, type FingerprintRule, type Grouping } from './grouping';
import { InvalidEvent, normalizeEvent, type NormalizeDefaults } from './normalize';
import { ownersOf } from './ownership';
import { symbolicate } from './sourcemaps';
import type { ErrorEventInput, ErrorLevel, ErrorSourceKind, IssuePriority, NormalizedErrorEvent } from './types';
import { compareReleases, minuteOf } from './util';

export type IngestCtx = Pick<Ctx, 'db'> & Partial<Pick<Ctx, 'log'>>;
type IssueRow = typeof etIssues.$inferSelect;

/** Events stored per group fingerprint and batch; the others are only counted. */
export const EVENTS_PER_BATCH = 50;
const CHUNK = 400;
const SEP = '\u0001';

export const iso = (ms: number | Date) => sql`${new Date(ms).toISOString()}::timestamptz`;

const LEVEL_RANK: Record<string, number> = { info: 0, warning: 1, error: 2, fatal: 3 };
const moreSevere = (a: string, b: string): ErrorLevel => ((LEVEL_RANK[a] ?? 2) >= (LEVEL_RANK[b] ?? 2) ? a : b) as ErrorLevel;

function chunks<T>(list: T[], n = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

// ---------------------------------------------------------------- fingerprint rules

let rulesVersion = 0;
const rulesCache = new WeakMap<object, { at: number; version: number; rules: FingerprintRule[] }>();

/** Drops cached fingerprint rules (call after creating, editing or deleting one). */
export function invalidateFingerprintRules(): void {
  rulesVersion++;
}

export async function fingerprintRules(ctx: Pick<Ctx, 'db'>): Promise<FingerprintRule[]> {
  const hit = rulesCache.get(ctx.db);
  if (hit && hit.version === rulesVersion && Date.now() - hit.at < 5000) return hit.rules;
  const list = await ctx.db.select().from(etFingerprintRules).where(eq(etFingerprintRules.enabled, true)).orderBy(asc(etFingerprintRules.position), asc(etFingerprintRules.createdAt));
  const rules = list.map((r) => ({ id: r.id, name: r.name, enabled: r.enabled, position: r.position, matchers: r.matchers, fingerprint: r.fingerprint, title: r.title }));
  rulesCache.set(ctx.db, { at: Date.now(), version: rulesVersion, rules });
  return rules;
}

// ---------------------------------------------------------------- releases

/** First-seen order of a service's releases (orders releases that aren't versions, like commit SHAs). */
export async function releaseOrder(ctx: Pick<Ctx, 'db'>, service: string): Promise<(r: string) => number | undefined> {
  const list = await ctx.db.select({ version: etReleases.version, first: etReleases.firstSeenAt }).from(etReleases).where(eq(etReleases.service, service));
  const map = new Map(list.map((r) => [r.version, r.first.getTime()]));
  return (r) => map.get(r);
}

/**
 * A release was seen for the first time: issues resolved "in the next release" whose base release is
 * older get pinned to it, so events from it (or newer ones) reopen them as regressions.
 */
export async function onNewRelease(ctx: Pick<Ctx, 'db'>, service: string, version: string): Promise<number> {
  const open = await ctx.db
    .select({ id: etIssues.id, base: etIssues.resolveBaseRelease })
    .from(etIssues)
    .where(and(eq(etIssues.service, service), eq(etIssues.status, 'resolved'), eq(etIssues.resolveMode, 'next_release'), isNull(etIssues.resolvedInRelease)));
  if (!open.length) return 0;
  const order = await releaseOrder(ctx, service);
  const ids = open.filter((i) => !i.base || compareReleases(version, i.base, order) > 0).map((i) => i.id);
  if (!ids.length) return 0;
  const pinned = await ctx.db
    .update(etIssues)
    .set({ resolvedInRelease: version, updatedAt: new Date() })
    .where(and(inArray(etIssues.id, ids), isNull(etIssues.resolvedInRelease), eq(etIssues.status, 'resolved')))
    .returning({ id: etIssues.id });
  await addActivity(
    ctx,
    pinned.map((p) => ({ issueId: p.id, kind: 'release' as const, text: `Resolved in ${version} (the next release)`, data: { release: version } })),
  );
  return pinned.length;
}

interface ReleaseSeen {
  service: string;
  version: string;
  first: number;
  last: number;
  envs: Set<string>;
}

async function upsertReleases(ctx: Pick<Ctx, 'db'>, seen: Map<string, ReleaseSeen>): Promise<void> {
  for (const r of seen.values()) {
    const envs = [...r.envs].filter(Boolean);
    const created = await ctx.db
      .insert(etReleases)
      .values({ service: r.service, version: r.version, firstSeenAt: new Date(r.first), lastSeenAt: new Date(r.last), envs })
      .onConflictDoNothing()
      .returning({ version: etReleases.version });
    if (created.length) {
      await onNewRelease(ctx, r.service, r.version);
      continue;
    }
    await ctx.db
      .update(etReleases)
      .set({
        firstSeenAt: sql`least(${etReleases.firstSeenAt}, ${iso(r.first)})`,
        lastSeenAt: sql`greatest(${etReleases.lastSeenAt}, ${iso(r.last)})`,
        envs: sql`(select coalesce(jsonb_agg(distinct x order by x), '[]'::jsonb) from jsonb_array_elements_text(${etReleases.envs} || ${JSON.stringify(envs)}::jsonb) as x)`,
      })
      .where(and(eq(etReleases.service, r.service), eq(etReleases.version, r.version)));
  }
}

// ---------------------------------------------------------------- issues

interface Grouped {
  e: NormalizedErrorEvent;
  g: Grouping;
  issueId: string;
  dup: boolean;
}

export function initialPriority(e: Pick<NormalizedErrorEvent, 'level' | 'handled'>): IssuePriority {
  if (e.level === 'fatal') return 'high';
  if (e.level === 'warning' || e.level === 'info') return 'low';
  return 'medium';
}

/** The newest event, as kept on the issue for lists and previews. */
export function issueSample(e: NormalizedErrorEvent): Record<string, unknown> {
  return {
    eventId: e.eventId,
    ts: new Date(e.ts).toISOString(),
    source: e.source,
    env: e.env,
    release: e.release,
    platform: e.platform,
    handled: e.handled,
    frames: e.frames.slice(0, 50),
    causes: e.causes,
    request: e.request,
    url: e.url ?? e.request?.url ?? null,
    tags: e.tags,
    traceId: e.traceId,
    spanId: e.spanId,
    sessionId: e.sessionId,
    resource: e.resource,
    user: publicUser(e),
    breadcrumbs: e.breadcrumbs.slice(-20),
  };
}

function publicUser(e: NormalizedErrorEvent): Record<string, string> | null {
  if (!e.user) return null;
  const { id, email, username } = e.user;
  const u = Object.fromEntries(Object.entries({ id, email, username }).filter(([, v]) => v)) as Record<string, string>;
  return Object.keys(u).length ? u : null;
}

function eventData(x: Grouped): Record<string, unknown> {
  const e = x.e;
  return {
    frames: e.frames,
    causes: e.causes,
    breadcrumbs: e.breadcrumbs,
    context: e.context,
    request: e.request,
    user: publicUser(e),
    resource: e.resource,
    sourceRef: e.sourceRef,
    weight: e.weight,
    defaultFingerprint: x.g.defaultFingerprint,
    ruleId: x.g.ruleId,
    clientFingerprint: e.clientFingerprint,
  };
}

async function createIssue(ctx: Pick<Ctx, 'db'>, fingerprint: string, first: { e: NormalizedErrorEvent; g: Grouping }): Promise<{ id: string; created: boolean }> {
  const e = first.e;
  const [row] = await ctx.db
    .insert(etIssues)
    .values({
      fingerprint,
      service: e.service,
      title: first.g.title ?? titleOf(e),
      errorType: e.errorType,
      message: e.message.slice(0, 2000),
      culprit: culpritOf(e),
      platform: e.platform,
      level: e.level,
      status: 'unresolved',
      priority: initialPriority(e),
      firstSeenAt: new Date(e.ts),
      lastSeenAt: new Date(e.ts),
      firstRelease: e.release,
      lastRelease: e.release,
      sample: issueSample(e),
    })
    .returning({ id: etIssues.id });
  const won = await ctx.db.insert(etFingerprints).values({ fingerprint, issueId: row!.id, originIssueId: row!.id }).onConflictDoNothing().returning({ issueId: etFingerprints.issueId });
  if (won.length) return { id: row!.id, created: true };
  // Another writer created the issue for this fingerprint first.
  await ctx.db.delete(etIssues).where(eq(etIssues.id, row!.id));
  const [m] = await ctx.db.select({ issueId: etFingerprints.issueId }).from(etFingerprints).where(eq(etFingerprints.fingerprint, fingerprint));
  return { id: m!.issueId, created: false };
}

/** Whether an event reopens a resolved issue, given how it was resolved. */
export function regresses(issue: Pick<IssueRow, 'status' | 'resolveMode' | 'resolvedAt' | 'resolvedInRelease' | 'resolveBaseRelease'>, e: Pick<NormalizedErrorEvent, 'ts' | 'release'>, order?: (r: string) => number | undefined): boolean {
  if (issue.status !== 'resolved') return false;
  const mode = issue.resolveMode ?? 'now';
  if (mode === 'in_version') return !!e.release && !!issue.resolvedInRelease && compareReleases(e.release, issue.resolvedInRelease, order) >= 0;
  if (mode === 'next_release') {
    if (!e.release) return false;
    if (issue.resolvedInRelease) return compareReleases(e.release, issue.resolvedInRelease, order) >= 0;
    return !issue.resolveBaseRelease || compareReleases(e.release, issue.resolveBaseRelease, order) > 0;
  }
  if (e.ts <= (issue.resolvedAt?.getTime() ?? 0)) return false;
  // Old releases still running after a fix shipped don't reopen it.
  return !(e.release && issue.resolveBaseRelease && compareReleases(e.release, issue.resolveBaseRelease, order) < 0);
}

/** Why an ignored issue should come back, or null. */
export function unignoreReason(issue: Pick<IssueRow, 'status' | 'ignoreUntil' | 'count' | 'userCount'>, now: number): string | null {
  const c = issue.ignoreUntil;
  if (issue.status !== 'ignored' || !c) return null;
  if (c.count && issue.count - c.baseCount >= c.count) return `it occurred ${c.count} more time${c.count === 1 ? '' : 's'}`;
  if (c.users && issue.userCount - c.baseUsers >= c.users) return `it affected ${c.users} more user${c.users === 1 ? '' : 's'}`;
  if (c.until && Date.parse(c.until) <= now) return 'the ignore period ended';
  return null;
}

// ---------------------------------------------------------------- ingest

export interface IngestOptions {
  /** Source of events that don't name one (the events API and SDKs default to "sdk"). */
  source?: ErrorSourceKind;
  defaults?: Omit<NormalizeDefaults, 'source' | 'now'>;
  now?: number;
  /** Sentry project the events came through (its event counter is bumped). */
  projectId?: number | null;
}

export interface IngestedEvent {
  eventId: string;
  issueId: string;
  shortId: number;
  isNew: boolean;
  regressed: boolean;
  duplicate: boolean;
}

export interface IngestResult {
  accepted: number;
  rejected: number;
  duplicates: number;
  errors?: string[];
  events: IngestedEvent[];
}

export async function ingestErrorEvents(ctx: IngestCtx, inputs: ErrorEventInput[], opts: IngestOptions = {}): Promise<IngestResult> {
  const now = opts.now ?? Date.now();
  const result: IngestResult = { accepted: 0, rejected: 0, duplicates: 0, events: [] };
  const errors: string[] = [];
  const seen = new Set<string>();
  const events: NormalizedErrorEvent[] = [];
  inputs.forEach((input, i) => {
    try {
      const e = normalizeEvent(input, { ...opts.defaults, ...(opts.source ? { source: opts.source } : {}), now });
      if (seen.has(e.eventId)) {
        result.duplicates++;
        return;
      }
      seen.add(e.eventId);
      events.push(e);
    } catch (err) {
      result.rejected++;
      if (errors.length < 10) errors.push(`event ${i}: ${err instanceof InvalidEvent ? err.message : 'invalid event'}`);
    }
  });
  if (errors.length) result.errors = errors;
  if (!events.length) return result;

  await symbolicate(ctx, events).catch((err: unknown) => ctx.log?.warn('source map translation failed', { err: String(err) }));
  const rules = await fingerprintRules(ctx);
  const groups = events.map((e) => ({ e, g: groupEvent(e, rules) }));

  // ---- fingerprints -> issues (creating issues for new fingerprints)
  const fps = [...new Set(groups.map((x) => x.g.fingerprint))];
  const fpIssue = new Map<string, string>();
  for (const part of chunks(fps)) {
    const mapped = await ctx.db.select({ fingerprint: etFingerprints.fingerprint, issueId: etFingerprints.issueId }).from(etFingerprints).where(inArray(etFingerprints.fingerprint, part));
    for (const m of mapped) fpIssue.set(m.fingerprint, m.issueId);
  }
  const created = new Map<string, NormalizedErrorEvent>();
  for (const fp of fps.sort()) {
    if (fpIssue.has(fp)) continue;
    const first = groups.filter((x) => x.g.fingerprint === fp).reduce((a, b) => (b.e.ts < a.e.ts ? b : a));
    const issue = await createIssue(ctx, fp, first);
    fpIssue.set(fp, issue.id);
    if (issue.created) created.set(issue.id, first.e);
  }
  const grouped: Grouped[] = groups.map((x) => ({ ...x, issueId: fpIssue.get(x.g.fingerprint)!, dup: false }));

  // ---- store a sample of the events (newest first); conflicts are retries or the same span again
  const perFp = new Map<string, number>();
  const toStore: Grouped[] = [];
  for (const x of [...grouped].sort((a, b) => b.e.ts - a.e.ts)) {
    const n = perFp.get(x.g.fingerprint) ?? 0;
    if (n >= EVENTS_PER_BATCH) continue;
    perFp.set(x.g.fingerprint, n + 1);
    toStore.push(x);
  }
  const stored = new Set<string>();
  for (const part of chunks(toStore.sort((a, b) => (a.e.eventId < b.e.eventId ? -1 : 1)))) {
    const out = await ctx.db
      .insert(etEvents)
      .values(
        part.map((x) => ({
          eventId: x.e.eventId,
          issueId: x.issueId,
          fingerprint: x.g.fingerprint,
          ts: new Date(x.e.ts),
          source: x.e.source,
          service: x.e.service,
          env: x.e.env,
          release: x.e.release,
          platform: x.e.platform,
          level: x.e.level,
          errorType: x.e.errorType,
          message: x.e.message,
          culprit: culpritOf(x.e),
          handled: x.e.handled,
          userKey: x.e.userKey,
          sessionId: x.e.sessionId,
          traceId: x.e.traceId,
          spanId: x.e.spanId,
          url: x.e.url ?? x.e.request?.url ?? null,
          tags: x.e.tags,
          data: eventData(x),
        })),
      )
      .onConflictDoNothing()
      .returning({ eventId: etEvents.eventId });
    for (const r of out) stored.add(r.eventId);
  }
  for (const x of toStore) {
    if (stored.has(x.e.eventId)) continue;
    x.dup = true;
    result.duplicates++;
  }
  const accepted = grouped.filter((x) => !x.dup);
  result.accepted = accepted.length;
  for (const x of grouped.filter((g) => g.dup)) {
    result.events.push({ eventId: x.e.eventId, issueId: x.issueId, shortId: 0, isNew: false, regressed: false, duplicate: true });
  }
  if (!accepted.length) {
    await fillShortIds(ctx, result);
    return result;
  }

  // ---- source aliases (APM fingerprint, RUM issue…) -> group fingerprint
  const aliases = new Map<string, { source: string; ref: string; fingerprint: string }>();
  for (const x of accepted) if (x.e.sourceRef) aliases.set([x.e.source, x.e.sourceRef, x.g.fingerprint].join(SEP), { source: x.e.source, ref: x.e.sourceRef, fingerprint: x.g.fingerprint });
  for (const part of chunks([...aliases.values()])) await ctx.db.insert(etAliases).values(part).onConflictDoNothing();

  // ---- releases (before lifecycle checks: a new release pins "next release" resolutions)
  const releases = new Map<string, ReleaseSeen>();
  for (const x of accepted) {
    if (!x.e.release) continue;
    const key = x.e.service + SEP + x.e.release;
    const r = releases.get(key);
    if (!r) releases.set(key, { service: x.e.service, version: x.e.release, first: x.e.ts, last: x.e.ts, envs: new Set([x.e.env]) });
    else {
      r.first = Math.min(r.first, x.e.ts);
      r.last = Math.max(r.last, x.e.ts);
      r.envs.add(x.e.env);
    }
  }
  await upsertReleases(ctx, releases);

  // ---- per-minute counts
  const stats = new Map<string, { fingerprint: string; ts: Date; env: string; release: string; issueId: string; count: number }>();
  for (const x of accepted) {
    const minute = minuteOf(x.e.ts);
    const key = [x.g.fingerprint, minute, x.e.env, x.e.release ?? ''].join(SEP);
    const s = stats.get(key);
    if (s) s.count += x.e.weight;
    else stats.set(key, { fingerprint: x.g.fingerprint, ts: new Date(minute), env: x.e.env, release: x.e.release ?? '', issueId: x.issueId, count: x.e.weight });
  }
  const statRows = [...stats.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
  for (const part of chunks(statRows)) {
    await ctx.db
      .insert(etStats)
      .values(part)
      .onConflictDoUpdate({ target: [etStats.fingerprint, etStats.ts, etStats.env, etStats.release], set: { count: sql`${etStats.count} + excluded.count`, issueId: sql`excluded.issue_id` } });
  }

  // ---- affected users
  const userRows = new Map<string, { fingerprint: string; userKey: string; issueId: string; firstSeenAt: Date; lastSeenAt: Date }>();
  for (const x of accepted) {
    if (!x.e.userKey) continue;
    const key = x.g.fingerprint + SEP + x.e.userKey;
    const u = userRows.get(key);
    if (!u) userRows.set(key, { fingerprint: x.g.fingerprint, userKey: x.e.userKey, issueId: x.issueId, firstSeenAt: new Date(x.e.ts), lastSeenAt: new Date(x.e.ts) });
    else {
      if (x.e.ts < u.firstSeenAt.getTime()) u.firstSeenAt = new Date(x.e.ts);
      if (x.e.ts > u.lastSeenAt.getTime()) u.lastSeenAt = new Date(x.e.ts);
    }
  }
  const newUsers = new Map<string, number>();
  const insertedUsers = new Set<string>();
  const sortedUsers = [...userRows.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
  for (const part of chunks(sortedUsers)) {
    const out = await ctx.db.insert(etIssueUsers).values(part).onConflictDoNothing().returning({ fingerprint: etIssueUsers.fingerprint, userKey: etIssueUsers.userKey, issueId: etIssueUsers.issueId });
    for (const r of out) {
      insertedUsers.add(r.fingerprint + SEP + r.userKey);
      newUsers.set(r.issueId, (newUsers.get(r.issueId) ?? 0) + 1);
    }
  }
  const existingUsers = sortedUsers.filter((u) => !insertedUsers.has(u.fingerprint + SEP + u.userKey));
  for (const part of chunks(existingUsers)) {
    const values = sql.join(
      part.map((u) => sql`(${u.fingerprint}, ${u.userKey}, ${u.lastSeenAt.toISOString()})`),
      sql`, `,
    );
    await ctx.db.execute(
      sql`update et_issue_users as u set last_seen_at = greatest(u.last_seen_at, v.ls::timestamptz) from (values ${values}) as v(fp, uk, ls) where u.fingerprint = v.fp and u.user_key = v.uk`,
    );
  }
  // Issues with several fingerprints (merged) can see one user under two of them: count distinct users.
  const multiFp = new Set<string>();
  if (newUsers.size) {
    const multi = await ctx.db
      .select({ issueId: etFingerprints.issueId })
      .from(etFingerprints)
      .where(inArray(etFingerprints.issueId, [...newUsers.keys()]))
      .groupBy(etFingerprints.issueId)
      .having(sql`count(*) > 1`);
    for (const m of multi) multiFp.add(m.issueId);
  }

  // ---- issue counters, sample and lifecycle
  const byIssue = new Map<string, Grouped[]>();
  for (const x of accepted) {
    const list = byIssue.get(x.issueId);
    if (list) list.push(x);
    else byIssue.set(x.issueId, [x]);
  }
  const activity: ActivityEntry[] = [];
  const regressed = new Set<string>();
  const orders = new Map<string, (r: string) => number | undefined>();
  const orderFor = async (service: string) => {
    let o = orders.get(service);
    if (!o) orders.set(service, (o = await releaseOrder(ctx, service)));
    return o;
  };
  for (const [issueId, list] of [...byIssue.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const count = list.reduce((n, x) => n + x.e.weight, 0);
    const first = Math.min(...list.map((x) => x.e.ts));
    const newest = list.reduce((a, b) => (b.e.ts >= a.e.ts ? b : a));
    const sources = [...new Set(list.map((x) => x.e.source))];
    const envs = [...new Set(list.map((x) => x.e.env).filter(Boolean))];
    const level = list.reduce<string>((l, x) => moreSevere(l, x.e.level), 'info');
    const users = newUsers.get(issueId) ?? 0;
    const [row] = await ctx.db
      .update(etIssues)
      .set({
        count: sql`${etIssues.count} + ${count}`,
        userCount: multiFp.has(issueId)
          ? sql`(select count(distinct user_key) from et_issue_users where issue_id = ${issueId})`
          : sql`${etIssues.userCount} + ${users}`,
        firstSeenAt: sql`least(${etIssues.firstSeenAt}, ${iso(first)})`,
        lastSeenAt: sql`greatest(${etIssues.lastSeenAt}, ${iso(newest.e.ts)})`,
        sources: sql`(select coalesce(jsonb_agg(distinct x order by x), '[]'::jsonb) from jsonb_array_elements_text(${etIssues.sources} || ${JSON.stringify(sources)}::jsonb) as x)`,
        envs: sql`(select coalesce(jsonb_agg(distinct x order by x), '[]'::jsonb) from jsonb_array_elements_text(${etIssues.envs} || ${JSON.stringify(envs)}::jsonb) as x)`,
        level: sql`case when ${LEVEL_RANK[level] ?? 2} > (case ${etIssues.level} when 'fatal' then 3 when 'error' then 2 when 'warning' then 1 else 0 end) then ${level} else ${etIssues.level} end`,
        message: sql`case when ${iso(newest.e.ts)} >= ${etIssues.lastSeenAt} then ${newest.e.message.slice(0, 2000)} else ${etIssues.message} end`,
        sample: sql`case when ${iso(newest.e.ts)} >= ${etIssues.lastSeenAt} then ${JSON.stringify(issueSample(newest.e))}::jsonb else ${etIssues.sample} end`,
        ...(newest.e.release ? { lastRelease: sql`case when ${iso(newest.e.ts)} >= ${etIssues.lastSeenAt} then ${newest.e.release} else ${etIssues.lastRelease} end` } : {}),
        firstRelease: sql`coalesce(${etIssues.firstRelease}, ${list.find((x) => x.e.release)?.e.release ?? null})`,
        updatedAt: new Date(now),
      })
      .where(eq(etIssues.id, issueId))
      .returning();
    if (!row) continue;

    if (row.status === 'resolved' && !created.has(issueId)) {
      const order = await orderFor(row.service);
      const hit = list.filter((x) => regresses(row, x.e, order)).sort((a, b) => a.e.ts - b.e.ts)[0];
      if (hit) {
        const [done] = await ctx.db
          .update(etIssues)
          .set({ status: 'unresolved', regressedAt: new Date(now), regressedInRelease: hit.e.release, resolveMode: null, resolvedInRelease: null, resolveBaseRelease: null, resolvedAt: null, ignoreUntil: null, updatedAt: new Date(now) })
          .where(and(eq(etIssues.id, issueId), eq(etIssues.status, 'resolved')))
          .returning({ id: etIssues.id });
        if (done) {
          regressed.add(issueId);
          activity.push({
            issueId,
            kind: 'regression',
            text: hit.e.release ? `Regressed in ${hit.e.release}` : 'Regressed: seen again after it was resolved',
            data: { release: hit.e.release, eventId: hit.e.eventId, mode: row.resolveMode ?? 'now', resolvedInRelease: row.resolvedInRelease },
          });
        }
      }
    }
    const reason = unignoreReason(row, now);
    if (reason) {
      const [done] = await ctx.db
        .update(etIssues)
        .set({ status: 'unresolved', ignoreUntil: null, updatedAt: new Date(now) })
        .where(and(eq(etIssues.id, issueId), eq(etIssues.status, 'ignored')))
        .returning({ id: etIssues.id });
      if (done) activity.push({ issueId, kind: 'unignored', text: `Unignored: ${reason}`, data: { reason } });
    }
  }

  // ---- new issues: timeline and ownership
  for (const [issueId, e] of created) {
    activity.push({ issueId, kind: 'first_seen', text: `First seen in ${e.service}${e.release ? ` ${e.release}` : ''}${e.env ? ` (${e.env})` : ''}`, data: { source: e.source, release: e.release, env: e.env, at: new Date(e.ts).toISOString() } });
    try {
      const own = await ownersOf(ctx, e);
      if (own.assignee) {
        const [done] = await ctx.db
          .update(etIssues)
          .set({ assignee: own.assignee })
          .where(and(eq(etIssues.id, issueId), isNull(etIssues.assignee)))
          .returning({ id: etIssues.id });
        if (done) {
          const via = own.reason === 'service' ? 'the service catalog' : own.reason === 'codeowners' ? `CODEOWNERS (${own.rule?.pattern})` : `ownership rule ${own.rule?.kind}:${own.rule?.pattern}`;
          activity.push({ issueId, kind: 'assigned', text: `Assigned to ${own.assignee} by ${via}`, data: { assignee: own.assignee, auto: true, reason: own.reason, ruleId: own.rule?.id ?? null }, actor: { name: 'Ownership' } });
        }
      }
    } catch (err) {
      ctx.log?.warn('error ownership failed', { err: String(err) });
    }
  }
  await addActivity(ctx, activity);

  if (opts.projectId) {
    await ctx.db
      .update(etProjects)
      .set({ eventCount: sql`${etProjects.eventCount} + ${accepted.length}`, lastEventAt: new Date(now) })
      .where(eq(etProjects.id, opts.projectId));
  }

  for (const x of accepted) result.events.push({ eventId: x.e.eventId, issueId: x.issueId, shortId: 0, isNew: created.has(x.issueId), regressed: regressed.has(x.issueId), duplicate: false });
  await fillShortIds(ctx, result);
  return result;
}

async function fillShortIds(ctx: Pick<Ctx, 'db'>, result: IngestResult): Promise<void> {
  const ids = [...new Set(result.events.map((e) => e.issueId))];
  if (!ids.length) return;
  const list = await ctx.db.select({ id: etIssues.id, shortId: etIssues.shortId }).from(etIssues).where(inArray(etIssues.id, ids));
  const map = new Map(list.map((r) => [r.id, r.shortId]));
  for (const e of result.events) e.shortId = map.get(e.issueId) ?? 0;
}
