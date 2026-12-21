// Issue alerts: rules that page (through the on-call alert seam) or notify channels when issues are
// new, regress, spike, affect many users or occur often. Paging alerts use the dedup key
// errors:<issueId>, so one issue opens one alert per on-call service however many rules match; it
// resolves when the issue is resolved, ignored, archived or merged, or (spike, users, frequency) when
// no rule condition holds any more.
import { and, asc, desc, eq, gt, inArray, sql, type SQL } from 'drizzle-orm';
import { etActivity, etAlertRules, etAlertState, etCursors, etIssues, serviceDefinitions } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { noticeMessage, notifyChannels } from '../../notify/send';
import type { Severity } from '../../shared/types';
import { addActivity } from './activity';
import { iso } from './ingest';
import { issueFilterSql, parseIssueQuery } from './search';
import { DAY, MINUTE, num, rows } from './util';

export const ALERT_TRIGGERS = ['new_issue', 'regression', 'spike', 'users', 'frequency'] as const;
export type AlertTrigger = (typeof ALERT_TRIGGERS)[number];
const EVENT_TRIGGERS = new Set<string>(['new_issue', 'regression']);
const MIN_SPIKE_EVENTS = 5;

export type AlertRuleRow = typeof etAlertRules.$inferSelect;
type IssueRow = typeof etIssues.$inferSelect;

export const alertDedupKey = (issueId: string) => `errors:${issueId}`;

/** SQL condition: the issue matches the rule's filters. */
export function ruleWhere(rule: Pick<AlertRuleRow, 'filters'>, now = Date.now()): SQL {
  const f = rule.filters ?? {};
  const parts: SQL[] = [sql`${etIssues.mergedIntoId} is null`];
  const list = (values: string[]) =>
    sql.join(
      values.map((v) => sql`${v}`),
      sql`, `,
    );
  if (f.services?.length) parts.push(sql`${etIssues.service} in (${list(f.services)})`);
  if (f.levels?.length) parts.push(sql`${etIssues.level} in (${list(f.levels)})`);
  if (f.envs?.length) parts.push(sql`exists (select 1 from jsonb_array_elements_text(${etIssues.envs}) as e(x) where e.x in (${list(f.envs)}))`);
  if (f.sources?.length) parts.push(sql`exists (select 1 from jsonb_array_elements_text(${etIssues.sources}) as s(x) where s.x in (${list(f.sources)}))`);
  if (f.teams?.length)
    parts.push(
      sql`(${etIssues.assignee} in (${list(f.teams.map((t) => `team:${t}`))}) or ${etIssues.service} in (select sd.service from service_definitions sd where sd.team in (${list(f.teams)})))`,
    );
  if (f.query?.trim()) parts.push(issueFilterSql(parseIssueQuery(f.query), { now }));
  return and(...parts)!;
}

interface Hit {
  rule: AlertRuleRow;
  issue: IssueRow;
  value: number;
  reason: string;
}

async function oncallServiceOf(ctx: Pick<Ctx, 'db'>, service: string): Promise<string | null> {
  const [d] = await ctx.db.select({ id: serviceDefinitions.oncallServiceId }).from(serviceDefinitions).where(eq(serviceDefinitions.service, service));
  return d?.id ?? null;
}

const SEVERITIES = new Set(['critical', 'high', 'warning', 'info']);

function triggerText(rule: AlertRuleRow, value: number): string {
  switch (rule.trigger) {
    case 'new_issue':
      return 'New issue';
    case 'regression':
      return 'Regression';
    case 'spike':
      return `Spike: ${Math.round(value * 10) / 10}x the usual rate over ${rule.windowMinutes} min`;
    case 'users':
      return `${value} users affected in ${rule.windowMinutes} min`;
    default:
      return `${value} events in ${rule.windowMinutes} min`;
  }
}

async function fire(ctx: Ctx, hit: Hit, now: number): Promise<boolean> {
  const { rule, issue } = hit;
  const [state] = await ctx.db.select().from(etAlertState).where(and(eq(etAlertState.ruleId, rule.id), eq(etAlertState.issueId, issue.id)));
  if (state?.open && now - state.firedAt.getTime() < rule.frequencyMinutes * MINUTE) {
    await ctx.db.update(etAlertState).set({ lastValue: hit.value }).where(and(eq(etAlertState.ruleId, rule.id), eq(etAlertState.issueId, issue.id)));
    return false;
  }
  if (!state?.open && EVENT_TRIGGERS.has(rule.trigger) && state && state.firedAt.getTime() >= now - MINUTE) return false;
  const title = `[ERR-${issue.shortId}] ${issue.title}`.slice(0, 480);
  const url = `/errors/issues/${issue.id}`;
  const details = [
    `${hit.reason} (rule "${rule.name}")`,
    `Service: ${issue.service}${issue.envs.length ? ` · env: ${issue.envs.join(', ')}` : ''}`,
    `Events: ${issue.count} · users: ${issue.userCount}`,
    issue.culprit ? `Culprit: ${issue.culprit}` : '',
    issue.lastRelease ? `Release: ${issue.lastRelease}` : '',
    issue.assignee ? `Assignee: ${issue.assignee}` : '',
    `${ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
  ]
    .filter(Boolean)
    .join('\n');
  let alertId: number | null = state?.open ? state.alertId : null;
  let serviceId: string | null = state?.open ? state.serviceId : null;
  if (rule.page) {
    serviceId = rule.serviceId ?? (await oncallServiceOf(ctx, issue.service));
    if (serviceId) {
      try {
        const severity = (SEVERITIES.has(rule.severity) ? rule.severity : 'high') as Severity;
        const res = await createAlert(
          ctx,
          { serviceId, summary: title, details, severity, source: 'errors', dedupKey: alertDedupKey(issue.id), meta: { issueId: issue.id, shortId: issue.shortId, ruleId: rule.id, trigger: rule.trigger, url } },
          { via: 'errors', name: 'Error tracking' },
        );
        alertId = res.alert.id;
      } catch (err) {
        ctx.log.warn('error alert: paging failed', { rule: rule.id, issue: issue.id, err: String(err) });
      }
    }
  }
  if (rule.channelIds.length) {
    const msg = noticeMessage(ctx, {
      title,
      text: `${hit.reason} (rule "${rule.name}")`,
      url,
      state: 'triggered',
      severity: (SEVERITIES.has(rule.severity) ? rule.severity : 'high') as Severity,
      fields: [
        { name: 'Service', value: issue.service },
        { name: 'Events', value: String(issue.count) },
        { name: 'Users', value: String(issue.userCount) },
        ...(issue.lastRelease ? [{ name: 'Release', value: issue.lastRelease }] : []),
      ],
      data: { issueId: issue.id, shortId: issue.shortId, trigger: rule.trigger },
      dedupKey: alertDedupKey(issue.id),
    });
    await notifyChannels(ctx, rule.channelIds, msg).catch((err: unknown) => ctx.log.warn('error alert: notify failed', { err: String(err) }));
  }
  const at = new Date(now);
  await ctx.db
    .insert(etAlertState)
    .values({ ruleId: rule.id, issueId: issue.id, firedAt: at, alertId, serviceId, open: true, lastValue: hit.value })
    .onConflictDoUpdate({ target: [etAlertState.ruleId, etAlertState.issueId], set: { firedAt: at, alertId, serviceId, open: true, resolvedAt: null, lastValue: hit.value } });
  await ctx.db.update(etAlertRules).set({ lastFiredAt: at }).where(eq(etAlertRules.id, rule.id));
  await addActivity(ctx, {
    issueId: issue.id,
    kind: 'alert',
    text: `${hit.reason}: alert rule "${rule.name}" ${alertId ? 'paged on-call' : rule.channelIds.length ? 'notified channels' : 'fired'}`,
    data: { ruleId: rule.id, trigger: rule.trigger, value: hit.value, alertId, serviceId, channels: rule.channelIds.length },
    actor: { name: 'Alerts' },
  });
  return true;
}

async function windowHits(ctx: Ctx, rule: AlertRuleRow, now: number): Promise<Hit[]> {
  const win = Math.max(1, rule.windowMinutes) * MINUTE;
  const since = now - win;
  const threshold = rule.threshold ?? (rule.trigger === 'spike' ? 3 : rule.trigger === 'users' ? 10 : 100);
  const base = and(ruleWhere(rule, now), eq(etIssues.status, 'unresolved'), sql`${etIssues.lastSeenAt} >= ${iso(since)}`);
  let value: SQL;
  if (rule.trigger === 'users') value = sql`(select count(*) from et_issue_users u where u.issue_id = ${etIssues.id} and u.last_seen_at >= ${iso(since)})`;
  else value = sql`(select coalesce(sum(s.count), 0) from et_stats s where s.issue_id = ${etIssues.id} and s.ts >= ${iso(since)})`;
  const list = await ctx.db
    .select({ issue: etIssues, value: sql<string>`${value}` })
    .from(etIssues)
    .where(base)
    .orderBy(desc(etIssues.lastSeenAt))
    .limit(500);
  const hits: Hit[] = [];
  if (rule.trigger === 'spike') {
    const span = 7 * DAY;
    const ids = list.filter((r) => Number(r.value) >= MIN_SPIKE_EVENTS).map((r) => r.issue.id);
    if (!ids.length) return [];
    const baseRows = await ctx.db.execute(
      sql`select issue_id, coalesce(sum(count), 0) as n from et_stats where issue_id in (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )}) and ts >= ${iso(since - span)} and ts < ${iso(since)} group by issue_id`,
    );
    const baseline = new Map(rows<{ issue_id: string; n: unknown }>(baseRows).map((r) => [r.issue_id, num(r.n)]));
    for (const r of list) {
      const n = Number(r.value);
      if (n < MIN_SPIKE_EVENTS) continue;
      const firstSeen = r.issue.firstSeenAt.getTime();
      const covered = Math.max(win, Math.min(span, since - firstSeen));
      const perWindow = ((baseline.get(r.issue.id) ?? 0) / covered) * win;
      const ratio = n / Math.max(perWindow, 1);
      if (ratio >= threshold) hits.push({ rule, issue: r.issue, value: Math.round(ratio * 10) / 10, reason: triggerText(rule, ratio) });
    }
    return hits;
  }
  for (const r of list) {
    const n = Number(r.value);
    if (n >= threshold) hits.push({ rule, issue: r.issue, value: n, reason: triggerText(rule, n) });
  }
  return hits;
}

const ACTIVITY_CURSOR = 'alerts:activity';

async function eventHits(ctx: Ctx, rules: AlertRuleRow[], now: number): Promise<Hit[]> {
  const [cur] = await ctx.db.select({ value: etCursors.value }).from(etCursors).where(eq(etCursors.name, ACTIVITY_CURSOR));
  const [afterTs, afterId] = (cur?.value ?? '').split('|');
  const list = await ctx.db
    .select({ id: etActivity.id, issueId: etActivity.issueId, kind: etActivity.kind, cursor: sql<string>`${etActivity.ts}::text` })
    .from(etActivity)
    .where(
      and(
        inArray(etActivity.kind, ['first_seen', 'regression']),
        afterTs
          ? sql`(${etActivity.ts}, ${etActivity.id}) > (${afterTs}::timestamptz, ${afterId ?? '00000000-0000-0000-0000-000000000000'}::uuid)`
          : sql`${etActivity.ts} >= ${iso(now - 10 * MINUTE)}`,
      ),
    )
    .orderBy(asc(etActivity.ts), asc(etActivity.id))
    .limit(1000);
  const last = list[list.length - 1];
  if (last) {
    const value = `${last.cursor}|${last.id}`;
    await ctx.db.insert(etCursors).values({ name: ACTIVITY_CURSOR, value }).onConflictDoUpdate({ target: etCursors.name, set: { value, updatedAt: new Date() } });
  } else if (!cur) {
    await ctx.db.insert(etCursors).values({ name: ACTIVITY_CURSOR, value: `${new Date(now).toISOString()}|00000000-0000-0000-0000-000000000000` }).onConflictDoNothing();
  }
  if (!list.length || !rules.length) return [];
  const hits: Hit[] = [];
  for (const rule of rules) {
    const kind = rule.trigger === 'new_issue' ? 'first_seen' : 'regression';
    const ids = [...new Set(list.filter((a) => a.kind === kind).map((a) => a.issueId))];
    if (!ids.length) continue;
    const matched = await ctx.db
      .select()
      .from(etIssues)
      .where(and(inArray(etIssues.id, ids), ruleWhere(rule, now), eq(etIssues.status, 'unresolved')));
    for (const issue of matched) hits.push({ rule, issue, value: 1, reason: triggerText(rule, 1) });
  }
  return hits;
}

/** Closes alert states (and paging alerts) of window rules whose condition no longer holds. */
async function clearStale(ctx: Ctx, rule: AlertRuleRow, firing: Set<string>, now: number): Promise<number> {
  const open = await ctx.db.select().from(etAlertState).where(and(eq(etAlertState.ruleId, rule.id), eq(etAlertState.open, true)));
  let n = 0;
  for (const s of open) {
    if (firing.has(s.issueId)) continue;
    // Keep it open for at least one window so a flapping rate doesn't page repeatedly.
    if (now - s.firedAt.getTime() < Math.max(1, rule.windowMinutes) * MINUTE) continue;
    await closeState(ctx, s, `condition of rule "${rule.name}" cleared`);
    n++;
  }
  return n;
}

async function closeState(ctx: Ctx, s: typeof etAlertState.$inferSelect, reason: string): Promise<void> {
  await ctx.db.update(etAlertState).set({ open: false, resolvedAt: new Date() }).where(and(eq(etAlertState.ruleId, s.ruleId), eq(etAlertState.issueId, s.issueId)));
  if (!s.serviceId) return;
  // The paging alert is shared by every rule of the issue: resolve it when none is open any more.
  const [other] = await ctx.db
    .select({ ruleId: etAlertState.ruleId })
    .from(etAlertState)
    .where(and(eq(etAlertState.issueId, s.issueId), eq(etAlertState.open, true), eq(etAlertState.serviceId, s.serviceId)))
    .limit(1);
  if (!other) await resolveServiceAlerts(ctx, s.serviceId, alertDedupKey(s.issueId), `errors: ${reason}`);
}

/** Closes every open alert of a rule (it was disabled or deleted); shared paging alerts resolve when no other rule holds them. */
export async function closeRuleAlerts(ctx: Ctx, ruleId: string, reason: string): Promise<number> {
  const open = await ctx.db.select().from(etAlertState).where(and(eq(etAlertState.ruleId, ruleId), eq(etAlertState.open, true)));
  for (const s of open) await closeState(ctx, s, reason);
  return open.length;
}

export interface AlertTickResult {
  fired: number;
  resolved: number;
}

/** Evaluates every enabled rule once (the runtime runs it every 30 seconds). */
export async function evaluateAlertRules(ctx: Ctx, now = Date.now()): Promise<AlertTickResult> {
  const rules = await ctx.db.select().from(etAlertRules).where(eq(etAlertRules.enabled, true)).orderBy(asc(etAlertRules.createdAt));
  const out: AlertTickResult = { fired: 0, resolved: 0 };
  const hits = await eventHits(
    ctx,
    rules.filter((r) => EVENT_TRIGGERS.has(r.trigger)),
    now,
  );
  for (const h of hits) if (await fire(ctx, h, now).catch((err: unknown) => (ctx.log.warn('error alert failed', { err: String(err) }), false))) out.fired++;
  for (const rule of rules.filter((r) => !EVENT_TRIGGERS.has(r.trigger))) {
    try {
      const list = await windowHits(ctx, rule, now);
      for (const h of list) if (await fire(ctx, h, now)) out.fired++;
      out.resolved += await clearStale(ctx, rule, new Set(list.map((h) => h.issue.id)), now);
    } catch (err) {
      ctx.log.warn('error alert rule failed', { rule: rule.id, err: String(err) });
    }
  }
  return out;
}

/** Resolves the paging alerts of issues that were resolved, ignored, archived or merged. */
export async function resolveIssueAlerts(ctx: Ctx, issueIds: string[], reason: string): Promise<number> {
  if (!issueIds.length) return 0;
  const open = await ctx.db.select().from(etAlertState).where(and(inArray(etAlertState.issueId, issueIds), eq(etAlertState.open, true)));
  await ctx.db.update(etAlertState).set({ open: false, resolvedAt: new Date() }).where(and(inArray(etAlertState.issueId, issueIds), eq(etAlertState.open, true)));
  let n = 0;
  const done = new Set<string>();
  for (const s of open) {
    if (!s.serviceId || done.has(`${s.serviceId}:${s.issueId}`)) continue;
    done.add(`${s.serviceId}:${s.issueId}`);
    n += await resolveServiceAlerts(ctx, s.serviceId, alertDedupKey(s.issueId), `errors: ${reason}`).catch(() => 0);
  }
  return n;
}

/** Issues a rule would alert on right now (rule editor preview). */
export async function previewAlertRule(ctx: Ctx, rule: Pick<AlertRuleRow, 'trigger' | 'threshold' | 'windowMinutes' | 'filters'> & { name?: string }, now = Date.now()) {
  const full = { id: 'preview', name: rule.name ?? 'Preview', enabled: true, page: false, serviceId: null, severity: 'high', channelIds: [], frequencyMinutes: 60, lastFiredAt: null, createdBy: null, createdAt: new Date(now), updatedAt: new Date(now), ...rule } as AlertRuleRow;
  if (EVENT_TRIGGERS.has(rule.trigger)) {
    const since = now - Math.max(1, rule.windowMinutes) * MINUTE;
    const col = rule.trigger === 'new_issue' ? etIssues.firstSeenAt : etIssues.regressedAt;
    const list = await ctx.db
      .select()
      .from(etIssues)
      .where(and(ruleWhere(full, now), eq(etIssues.status, 'unresolved'), gt(col, new Date(since))))
      .orderBy(desc(etIssues.lastSeenAt))
      .limit(50);
    return list.map((issue) => ({ issueId: issue.id, shortId: issue.shortId, title: issue.title, service: issue.service, value: 1, reason: triggerText(full, 1) }));
  }
  const hits = await windowHits(ctx, full, now);
  return hits.slice(0, 50).map((h) => ({ issueId: h.issue.id, shortId: h.issue.shortId, title: h.issue.title, service: h.issue.service, value: h.value, reason: h.reason }));
}
