// Mobile monitors: crash-free sessions / users below a threshold, ANR and hang rate above one, cold
// start p90 above one, and new or regressed crash issues. Each is evaluated per app version (or for
// the latest version, or the whole app) by a leader-only loop, and pages through the alerting
// engine (escalation policies, on-call) or posts to notification channels.
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { mobileIssues, mobileMonitors } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { badRequest, errorMessage, notFound } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import {
  compareVersions,
  crashFreeRate,
  MOBILE_MONITOR_KINDS,
  MOBILE_MONITOR_LABELS,
  MOBILE_VERSION_SCOPES,
  type MobileMonitor,
  type MobileMonitorKind,
  type MobileVersionScope,
} from '../../shared/mobile';
import type { Severity } from '../../shared/types';
import { num, numOrNull, rows } from '../rum/sqlutil';
import { getMobileAppRows, requireMobileApp } from './apps';

type DbCtx = Pick<Ctx, 'db'>;
export type MonitorRow = typeof mobileMonitors.$inferSelect;

const SEVERITIES = ['critical', 'high', 'warning', 'info'] as const;
const zUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Invalid id');

const FIELDS = {
  name: z.string().trim().min(1).max(200),
  kind: z.enum(MOBILE_MONITOR_KINDS),
  threshold: z.number().finite(),
  minSessions: z.number().int().min(1).max(1_000_000),
  windowMinutes: z.number().int().min(5).max(7 * 24 * 60),
  versionScope: z.enum(MOBILE_VERSION_SCOPES),
  severity: z.enum(SEVERITIES),
  action: z.enum(['page', 'notify']),
  serviceId: zUuid.nullable(),
  channelIds: z.array(zUuid).max(20),
  enabled: z.boolean(),
};

export const zMobileMonitorInput = z
  .object({
    ...FIELDS,
    minSessions: FIELDS.minSessions.default(50),
    windowMinutes: FIELDS.windowMinutes.default(60),
    versionScope: FIELDS.versionScope.default('each'),
    severity: FIELDS.severity.default('high'),
    action: FIELDS.action.default('page'),
    serviceId: FIELDS.serviceId.optional(),
    channelIds: FIELDS.channelIds.default([]),
    enabled: FIELDS.enabled.default(true),
  })
  .strict();
// Built from the fields without defaults: zod 4 applies defaults inside .partial(), which would reset
// every omitted field on a patch.
export const zMobileMonitorPatch = z.object(FIELDS).partial().strict();
export type MobileMonitorInput = z.infer<typeof zMobileMonitorInput>;
export type MobileMonitorPatch = z.infer<typeof zMobileMonitorPatch>;

function checkThreshold(kind: MobileMonitorKind, threshold: number): void {
  if (kind === 'new_issue') {
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 1_000_000) throw badRequest('New issue monitors take a minimum crash count (1 or more) as threshold');
  } else if (kind === 'app_start_p90') {
    if (threshold <= 0 || threshold > 600_000) throw badRequest('Cold start thresholds are milliseconds between 1 and 600000');
  } else if (threshold < 0 || threshold > 100) throw badRequest('Rate thresholds are percentages between 0 and 100');
}

export function toMobileMonitor(row: MonitorRow): MobileMonitor {
  return {
    id: row.id,
    appId: row.appId,
    name: row.name,
    kind: row.kind as MobileMonitorKind,
    threshold: row.threshold,
    minSessions: row.minSessions,
    windowMinutes: row.windowMinutes,
    versionScope: row.versionScope as MobileVersionScope,
    severity: row.severity,
    action: row.action === 'notify' ? 'notify' : 'page',
    serviceId: row.serviceId,
    channelIds: row.channelIds,
    enabled: row.enabled,
    state: row.state === 'alert' ? 'alert' : row.state === 'no_data' ? 'no_data' : 'ok',
    lastResult: row.lastResult,
    lastEvaluatedAt: row.lastEvaluatedAt?.toISOString() ?? null,
    lastTriggeredAt: row.lastTriggeredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listMobileMonitors(ctx: DbCtx, appId?: string): Promise<MobileMonitor[]> {
  const list = await ctx.db
    .select()
    .from(mobileMonitors)
    .where(appId ? eq(mobileMonitors.appId, appId) : undefined)
    .orderBy(asc(mobileMonitors.name));
  return list.map(toMobileMonitor);
}

async function monitorRow(ctx: DbCtx, appId: string, id: string): Promise<MonitorRow> {
  const parsed = zUuid.safeParse(id);
  const [row] = parsed.success
    ? await ctx.db
        .select()
        .from(mobileMonitors)
        .where(and(eq(mobileMonitors.id, id), eq(mobileMonitors.appId, appId)))
    : [];
  if (!row) throw notFound('Mobile monitor');
  return row;
}

export async function getMobileMonitor(ctx: DbCtx, appId: string, id: string): Promise<MobileMonitor> {
  return toMobileMonitor(await monitorRow(ctx, appId, id));
}

export async function createMobileMonitor(ctx: DbCtx, appId: string, input: MobileMonitorInput, userId: string | null): Promise<MobileMonitor> {
  await requireMobileApp(ctx, appId);
  checkThreshold(input.kind, input.threshold);
  const [row] = await ctx.db
    .insert(mobileMonitors)
    .values({
      appId,
      name: input.name,
      kind: input.kind,
      threshold: input.threshold,
      minSessions: input.minSessions,
      windowMinutes: input.windowMinutes,
      versionScope: input.versionScope,
      severity: input.severity,
      action: input.action,
      serviceId: input.serviceId ?? null,
      channelIds: input.channelIds,
      enabled: input.enabled,
      createdBy: userId,
    })
    .returning();
  return toMobileMonitor(row!);
}

export async function updateMobileMonitor(ctx: Ctx, appId: string, id: string, patch: MobileMonitorPatch): Promise<MobileMonitor> {
  const current = await monitorRow(ctx, appId, id);
  const kind = patch.kind ?? (current.kind as MobileMonitorKind);
  if (patch.threshold !== undefined || patch.kind !== undefined) checkThreshold(kind, patch.threshold ?? current.threshold);
  const set: Partial<typeof mobileMonitors.$inferInsert> = { updatedAt: new Date() };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) (set as Record<string, unknown>)[k] = v;
  // A changed definition starts over: open alerts of the old definition are resolved.
  const redefined = ['kind', 'threshold', 'versionScope', 'serviceId', 'windowMinutes', 'minSessions'].some((k) => k in patch) || patch.enabled === false;
  if (redefined) {
    await resolveAll(ctx, current, 'mobile monitor changed');
    Object.assign(set, { state: 'ok', lastResult: {} });
  }
  const [row] = await ctx.db.update(mobileMonitors).set(set).where(eq(mobileMonitors.id, id)).returning();
  return toMobileMonitor(row!);
}

export async function deleteMobileMonitor(ctx: Ctx, appId: string, id: string): Promise<MobileMonitor> {
  const row = await monitorRow(ctx, appId, id);
  await resolveAll(ctx, row, 'mobile monitor deleted');
  await ctx.db.delete(mobileMonitors).where(eq(mobileMonitors.id, id));
  return toMobileMonitor(row);
}

// ---------------------------------------------------------------------------- evaluation

interface Group {
  /** "*" for the whole app, otherwise the app version. */
  key: string;
  value: number | null;
  samples: number;
  breach: boolean;
}

interface MonitorState {
  groups: Group[];
  /** Groups with an open alert (threshold kinds). */
  alerting: string[];
  /** Issue occurrences already announced (new_issue). */
  notified?: string[];
  message: string;
  error?: string;
}

const dedupOf = (m: MonitorRow, key: string) => `mobile:${m.appId}:${m.id}${key === '*' ? '' : `:${key.slice(0, 120)}`}`;

function stateOf(m: MonitorRow): MonitorState {
  const r = (m.lastResult ?? {}) as Partial<MonitorState>;
  return { groups: r.groups ?? [], alerting: Array.isArray(r.alerting) ? r.alerting : [], notified: Array.isArray(r.notified) ? r.notified : [], message: r.message ?? '' };
}

async function resolveAll(ctx: Ctx, m: MonitorRow, reason: string): Promise<void> {
  const app = await getMobileAppRows(ctx, m.appId);
  const serviceId = m.serviceId ?? app?.mobile?.serviceId ?? null;
  if (!serviceId || m.action !== 'page') return;
  for (const key of stateOf(m).alerting) await resolveServiceAlerts(ctx, serviceId, dedupOf(m, key), reason).catch(() => 0);
}

interface SessionGroupRaw {
  version: string | null;
  total: unknown;
  sessions: unknown;
  crashed: unknown;
  users: unknown;
  crashed_users: unknown;
  frozen: unknown;
}

/** Per-version and whole-app values of a threshold monitor over its window. */
async function measure(ctx: DbCtx, m: MonitorRow, now: number): Promise<Array<{ key: string; value: number | null; samples: number }>> {
  const from = new Date(now - m.windowMinutes * 60_000).toISOString();
  const to = new Date(now).toISOString();
  const out: Array<{ key: string; value: number | null; samples: number }> = [];
  if (m.kind === 'app_start_p90') {
    const res = await ctx.db.execute(sql`
      select version, grouping(version) as total, percentile_cont(0.9) within group (order by duration_ms)::float8 as p90, count(*)::int as n
      from mobile_app_starts
      where app_id = ${m.appId}::uuid and ts >= ${from}::timestamptz and ts < ${to}::timestamptz and start_type = 'cold'
      group by grouping sets ((version), ())`);
    for (const r of rows<{ version: string | null; total: unknown; p90: unknown; n: unknown }>(res)) {
      if (num(r.total) !== 1 && !r.version) continue;
      out.push({ key: num(r.total) === 1 ? '*' : r.version!, value: numOrNull(r.p90), samples: num(r.n) });
    }
    return out;
  }
  const res = await ctx.db.execute(sql`
    select version, grouping(version) as total, count(*)::int as sessions, count(*) filter (where crashed)::int as crashed,
           count(distinct coalesce(user_id, 'session:' || id))::int as users,
           count(distinct coalesce(user_id, 'session:' || id)) filter (where crashed)::int as crashed_users,
           count(*) filter (where anr_count > 0 or hang_count > 0)::int as frozen
    from mobile_sessions
    where app_id = ${m.appId}::uuid and started_at >= ${from}::timestamptz and started_at < ${to}::timestamptz and not synthetic
    group by grouping sets ((version), ())`);
  for (const r of rows<SessionGroupRaw>(res)) {
    if (num(r.total) !== 1 && !r.version) continue;
    const sessions = num(r.sessions);
    const value =
      m.kind === 'crash_free_sessions'
        ? crashFreeRate(sessions, num(r.crashed))
        : m.kind === 'crash_free_users'
          ? crashFreeRate(num(r.users), num(r.crashed_users))
          : sessions > 0
            ? (100 * num(r.frozen)) / sessions
            : null;
    out.push({ key: num(r.total) === 1 ? '*' : r.version!, value: value === null ? null : Math.round(value * 1000) / 1000, samples: sessions });
  }
  return out;
}

function breaches(kind: MobileMonitorKind, value: number | null, threshold: number): boolean {
  if (value === null) return false;
  return kind === 'crash_free_sessions' || kind === 'crash_free_users' ? value < threshold : value > threshold;
}

function describe(kind: MobileMonitorKind, value: number | null): string {
  if (value === null) return 'no data';
  if (kind === 'app_start_p90') return `${Math.round(value)} ms`;
  return `${value.toFixed(2)}%`;
}

const thresholdText = (kind: MobileMonitorKind, t: number) => (kind === 'app_start_p90' ? `${t} ms` : `${t}%`);

export interface EvaluationResult {
  monitor: MobileMonitor;
  triggered: string[];
  recovered: string[];
}

/** Evaluates one monitor now: updates its state, pages or notifies on changes, resolves recoveries. */
export async function evaluateMobileMonitor(ctx: Ctx, m: MonitorRow, now = Date.now()): Promise<EvaluationResult> {
  const app = await getMobileAppRows(ctx, m.appId);
  if (!app?.mobile) return { monitor: toMobileMonitor(m), triggered: [], recovered: [] };
  const kind = m.kind as MobileMonitorKind;
  const prev = stateOf(m);
  const serviceId = m.serviceId ?? app.mobile.serviceId ?? null;
  const appName = app.rum.name;
  const url = `/mobile/${m.appId}`;
  const severity = (SEVERITIES as readonly string[]).includes(m.severity) ? (m.severity as Severity) : 'high';
  const errors: string[] = [];
  const triggered: string[] = [];
  const recovered: string[] = [];

  const page = async (key: string, summary: string, details: string) => {
    if (m.action === 'page') {
      if (!serviceId) errors.push('No service to page: choose one on the monitor or the app');
      else await createAlert(ctx, { serviceId, summary, details, severity, source: 'mobile', dedupKey: dedupOf(m, key), monitorId: null, meta: { mobileMonitorId: m.id, appId: m.appId, group: key } }, { via: 'monitor', name: m.name });
    }
    if (m.channelIds.length) {
      const results = await notifyChannels(ctx, m.channelIds, noticeMessage(ctx, { title: summary, text: details, url, state: 'triggered', severity, dedupKey: dedupOf(m, key) }));
      for (const r of results) if (!r.ok && !r.skipped) errors.push(`${r.name || r.channelId}: ${r.error ?? 'failed'}`);
    }
  };

  let next: MonitorState;
  let state: 'ok' | 'alert' | 'no_data';
  if (kind === 'new_issue') {
    const since = new Date(now - m.windowMinutes * 60_000);
    const fresh = await ctx.db
      .select()
      .from(mobileIssues)
      .where(
        and(
          eq(mobileIssues.appId, m.appId),
          eq(mobileIssues.status, 'open'),
          sql`(${mobileIssues.firstSeenAt} >= ${since.toISOString()}::timestamptz or ${mobileIssues.regressedAt} >= ${since.toISOString()}::timestamptz)`,
          sql`${mobileIssues.count} >= ${Math.max(1, Math.round(m.threshold))}`,
        ),
      )
      .orderBy(asc(mobileIssues.firstSeenAt))
      .limit(50);
    const notified = new Set(prev.notified ?? []);
    for (const issue of fresh) {
      const occurrence = `${issue.id}:${issue.regressedAt ? issue.regressedAt.getTime() : 'new'}`;
      if (notified.has(occurrence)) continue;
      notified.add(occurrence);
      const what = issue.regressedAt ? `Regressed in ${issue.regressedVersion ?? 'a new version'}` : `New in ${issue.firstVersion ?? 'an unknown version'}`;
      const summary = `${appName}: ${what}: ${issue.errorType}${issue.message ? `: ${issue.message}` : ''}`.slice(0, 480);
      const details = [
        `${what}, ${issue.count} crash${issue.count === 1 ? '' : 'es'} so far.`,
        issue.culprit ? `Culprit: ${issue.culprit}` : null,
        `Issue: ${url}/crashes/${issue.id}`,
      ]
        .filter(Boolean)
        .join('\n');
      await page(`issue:${issue.id}`, summary, details);
      triggered.push(`issue:${issue.id}`);
    }
    next = {
      groups: fresh.map((i) => ({ key: i.id, value: Number(i.count), samples: Number(i.count), breach: true })),
      alerting: [],
      notified: [...notified].slice(-500),
      message: fresh.length ? `${fresh.length} new or regressed issue${fresh.length === 1 ? '' : 's'} in the last ${m.windowMinutes} min` : 'No new issues',
    };
    state = fresh.length ? 'alert' : 'ok';
  } else {
    const measured = await measure(ctx, m, now);
    const versions = measured.filter((g) => g.key !== '*');
    let candidates: Array<{ key: string; value: number | null; samples: number }>;
    if (m.versionScope === 'all') candidates = measured.filter((g) => g.key === '*');
    else if (m.versionScope === 'latest') {
      const latest = versions.reduce<(typeof versions)[number] | null>((best, g) => (!best || compareVersions(g.key, best.key) > 0 ? g : best), null);
      candidates = latest ? [latest] : [];
    } else candidates = versions;
    const groups: Group[] = candidates.map((g) => ({ ...g, breach: g.samples >= m.minSessions && breaches(kind, g.value, m.threshold) }));
    const enough = groups.filter((g) => g.samples >= m.minSessions);
    const alerting = new Set(prev.alerting);
    const unit = kind === 'app_start_p90' ? 'cold starts' : 'sessions';
    for (const g of groups) {
      const label = g.key === '*' ? appName : `${appName} ${g.key}`;
      if (g.breach && !alerting.has(g.key)) {
        const summary = `${label}: ${MOBILE_MONITOR_LABELS[kind].replace(/ (below|above)$/, '')} ${describe(kind, g.value)} (threshold ${thresholdText(kind, m.threshold)})`;
        const details = [
          `${m.name}: ${MOBILE_MONITOR_LABELS[kind]} ${thresholdText(kind, m.threshold)} over the last ${m.windowMinutes} min.`,
          `Value: ${describe(kind, g.value)} across ${g.samples} ${unit}.`,
          g.key === '*' ? null : `Version: ${g.key}`,
          `App: ${url}`,
        ]
          .filter(Boolean)
          .join('\n');
        await page(g.key, summary, details);
        alerting.add(g.key);
        triggered.push(g.key);
      }
    }
    for (const key of [...alerting]) {
      const g = groups.find((x) => x.key === key);
      // Recovered with enough data, or (per-version scope) the version is no longer in use.
      const healthy = g ? !g.breach && g.samples >= m.minSessions : m.versionScope === 'each' && !versions.some((v) => v.key === key);
      if (!healthy) continue;
      alerting.delete(key);
      recovered.push(key);
      if (m.action === 'page' && serviceId) await resolveServiceAlerts(ctx, serviceId, dedupOf(m, key), 'mobile monitor recovered');
      if (m.channelIds.length) {
        const label = key === '*' ? appName : `${appName} ${key}`;
        await notifyChannels(
          ctx,
          m.channelIds,
          noticeMessage(ctx, { title: `Recovered: ${label}: ${m.name}`, text: g ? `Now ${describe(kind, g.value)}` : 'Version no longer in use', url, state: 'resolved', severity, dedupKey: dedupOf(m, key) }),
        );
      }
    }
    state = alerting.size ? 'alert' : enough.length ? 'ok' : 'no_data';
    const worst = groups.filter((g) => g.breach).map((g) => `${g.key === '*' ? 'app' : g.key}: ${describe(kind, g.value)}`);
    next = {
      groups: groups.slice(0, 50),
      alerting: [...alerting],
      message: worst.length
        ? `Breaching: ${worst.slice(0, 5).join(', ')}`
        : enough.length
          ? `OK (${enough.length} group${enough.length === 1 ? '' : 's'} evaluated)`
          : `Not enough data (fewer than ${m.minSessions} ${unit})`,
    };
  }
  if (errors.length) next.error = [...new Set(errors)].join('; ').slice(0, 1000);
  const [row] = await ctx.db
    .update(mobileMonitors)
    .set({
      state,
      lastResult: next as unknown as Record<string, unknown>,
      lastEvaluatedAt: new Date(now),
      ...(triggered.length ? { lastTriggeredAt: new Date(now) } : {}),
    })
    .where(eq(mobileMonitors.id, m.id))
    .returning();
  return { monitor: toMobileMonitor(row ?? m), triggered, recovered };
}

export async function evaluateMobileMonitorById(ctx: Ctx, appId: string, id: string, now = Date.now()): Promise<EvaluationResult> {
  return evaluateMobileMonitor(ctx, await monitorRow(ctx, appId, id), now);
}

/** Evaluates every enabled monitor (the runtime loop). */
export async function runMobileMonitors(ctx: Ctx, now = Date.now()): Promise<{ evaluated: number; triggered: number; failed: number }> {
  const list = await ctx.db.select().from(mobileMonitors).where(eq(mobileMonitors.enabled, true));
  let triggered = 0;
  let failed = 0;
  for (const m of list) {
    try {
      triggered += (await evaluateMobileMonitor(ctx, m, now)).triggered.length;
    } catch (err) {
      failed++;
      ctx.log.warn(`mobile monitor ${m.id} failed: ${errorMessage(err)}`);
      await ctx.db
        .update(mobileMonitors)
        .set({ lastEvaluatedAt: new Date(now), lastResult: { ...stateOf(m), error: errorMessage(err).slice(0, 500) } as unknown as Record<string, unknown> })
        .where(eq(mobileMonitors.id, m.id))
        .catch(() => undefined);
    }
  }
  return { evaluated: list.length, triggered, failed };
}
