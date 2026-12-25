// Housekeeping for error tracking: ignore periods that ended, automatic priority, and retention
// (events by age and per issue, counts, sessions and long-gone issues).
import { and, eq, sql } from 'drizzle-orm';
import { etIssues } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { addActivity, type ActivityEntry } from './activity';
import { iso } from './ingest';
import type { IssuePriority } from './types';
import { DAY, num, rows } from './util';

function envDays(name: string, def: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 1 ? Math.min(3650, Math.floor(n)) : def;
}

/** Raw events kept (OPSVORN_ERRORS_EVENT_RETENTION_DAYS, default 30). */
export const eventRetentionDays = () => envDays('OPSVORN_ERRORS_EVENT_RETENTION_DAYS', 30);
/** Counts, sessions and issues kept after they were last seen (OPSVORN_ERRORS_RETENTION_DAYS, default 90). */
export const statsRetentionDays = () => envDays('OPSVORN_ERRORS_RETENTION_DAYS', 90);
/** Newest events kept per issue (older ones still count in et_stats). */
export const EVENTS_PER_ISSUE = 200;

/** Brings back ignored issues whose "ignore until <date>" passed. */
export async function expireIgnores(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<number> {
  const due = await ctx.db
    .update(etIssues)
    .set({ status: 'unresolved', ignoreUntil: null, updatedAt: new Date(now) })
    .where(and(eq(etIssues.status, 'ignored'), sql`${etIssues.ignoreUntil}->>'until' is not null`, sql`(${etIssues.ignoreUntil}->>'until')::timestamptz <= ${iso(now)}`))
    .returning({ id: etIssues.id });
  if (due.length) await addActivity(ctx, due.map((d) => ({ issueId: d.id, kind: 'unignored' as const, text: 'Unignored: the ignore period ended', data: { reason: 'the ignore period ended' } })));
  return due.length;
}

export interface PriorityInput {
  level: string;
  /** Occurrences in the last 24 hours. */
  events24h: number;
  users: number;
  /** Regressed in the last 24 hours. */
  regressed: boolean;
}

/** Automatic priority: fatal or wide impact is high; quiet warnings are low. */
export function scorePriority(i: PriorityInput): IssuePriority {
  if (i.level === 'fatal' || i.events24h >= 100 || i.users >= 50 || (i.regressed && i.events24h >= 10)) return 'high';
  if ((i.level === 'warning' || i.level === 'info') && i.events24h < 50 && i.users < 10) return 'low';
  return 'medium';
}

const PRIORITY_REASON: Record<IssuePriority, (i: PriorityInput) => string> = {
  high: (i) => (i.level === 'fatal' ? 'fatal errors' : i.users >= 50 ? `${i.users} users affected` : i.regressed && i.events24h >= 10 ? 'regressed and recurring' : `${i.events24h} events in 24 hours`),
  medium: () => 'impact is moderate',
  low: () => 'only quiet warnings',
};

/** Re-scores unresolved issues seen in the last week whose priority nobody set by hand. */
export async function rescorePriorities(ctx: Pick<Ctx, 'db'>, now = Date.now(), limit = 2000): Promise<number> {
  const list = rows<{ id: string; level: string; priority: string; user_count: unknown; regressed_at: unknown; n: unknown }>(
    await ctx.db.execute(sql`
      select i.id, i.level, i.priority, i.user_count, (extract(epoch from i.regressed_at) * 1000)::bigint as regressed_at,
        coalesce((select sum(s.count) from et_stats s where s.issue_id = i.id and s.ts >= ${iso(now - DAY)}), 0)::bigint as n
      from et_issues i
      where i.status = 'unresolved' and i.priority_manual = false and i.merged_into_id is null and i.last_seen_at >= ${iso(now - 7 * DAY)}
      order by i.last_seen_at desc
      limit ${limit}
    `),
  );
  const changes: ActivityEntry[] = [];
  for (const r of list) {
    const input: PriorityInput = { level: r.level, events24h: num(r.n), users: num(r.user_count), regressed: r.regressed_at !== null && num(r.regressed_at) >= now - DAY };
    const next = scorePriority(input);
    if (next === r.priority) continue;
    const [done] = await ctx.db
      .update(etIssues)
      .set({ priority: next })
      .where(and(eq(etIssues.id, r.id), eq(etIssues.priorityManual, false), eq(etIssues.priority, r.priority)))
      .returning({ id: etIssues.id });
    if (done) changes.push({ issueId: r.id, kind: 'priority', text: `Priority set to ${next}: ${PRIORITY_REASON[next](input)}`, data: { from: r.priority, to: next, automatic: true } });
  }
  if (changes.length) await addActivity(ctx, changes);
  return changes.length;
}

export interface PruneResult {
  events: number;
  trimmed: number;
  stats: number;
  sessions: number;
  issues: number;
}

const affected = (res: unknown) => num((res as { affectedRows?: number; rowCount?: number }).affectedRows ?? (res as { rowCount?: number }).rowCount ?? 0);

/** Deletes data past retention and trims each issue to its newest EVENTS_PER_ISSUE events. */
export async function pruneErrorData(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<PruneResult> {
  const eventCutoff = iso(now - eventRetentionDays() * DAY);
  const statsCutoff = iso(now - statsRetentionDays() * DAY);
  const events = affected(await ctx.db.execute(sql`delete from et_events where ts < ${eventCutoff}`));
  const trimmed = affected(
    await ctx.db.execute(sql`
      delete from et_events e using (
        select id from (
          select id, row_number() over (partition by issue_id order by ts desc, id desc) as rn
          from et_events
          where issue_id in (select issue_id from et_events group by issue_id having count(*) > ${EVENTS_PER_ISSUE} limit 200)
        ) ranked where rn > ${EVENTS_PER_ISSUE}
      ) old
      where e.id = old.id
    `),
  );
  const stats = affected(await ctx.db.execute(sql`delete from et_stats where ts < ${statsCutoff}`));
  const sessions =
    affected(await ctx.db.execute(sql`delete from et_sessions where ts < ${statsCutoff}`)) + affected(await ctx.db.execute(sql`delete from et_session_users where last_seen_at < ${statsCutoff}`));
  // Issues nobody has seen for the whole retention period go too (with their fingerprints and timeline).
  const issues =
    affected(await ctx.db.execute(sql`delete from et_issues where last_seen_at < ${statsCutoff} and merged_into_id is null`)) +
    affected(await ctx.db.execute(sql`delete from et_issues m where m.merged_into_id is not null and not exists (select 1 from et_issues t where t.id = m.merged_into_id)`));
  return { events, trimmed, stats, sessions, issues };
}

/** Everything the maintenance loop does, once. */
export async function errorMaintenance(ctx: Pick<Ctx, 'db'>, now = Date.now()) {
  const unignored = await expireIgnores(ctx, now);
  const reprioritized = await rescorePriorities(ctx, now);
  const pruned = await pruneErrorData(ctx, now);
  return { unignored, reprioritized, ...pruned };
}
