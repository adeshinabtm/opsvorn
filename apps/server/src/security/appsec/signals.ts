import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { appsecAttackEvents, appsecSignals, serviceDefinitions, services, users } from '../../db/schema';
import { createAlert, resolveAlert } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import type { Severity } from '../../shared/types';
import { addDenylistEntry, blockedSet, blockingEntry } from './denylist';
import { isPrivateIp } from './ip';
import { RULES, ruleName } from './rules';
import { atLeast, SEVERITY_RANK } from './settings';
import type { AppsecSettings, AppsecSeverity, AttackEvent, AttackRule, AttackSignal, AttackStats, IpSummary, SignalDetail, SignalStatus } from './types';

// Attack events are individual detections; signals group them per (rule, client address) while
// the attack is active, page the security service once, and can auto-block the address.

export interface Detection {
  /** span:<trace>:<span>:<rule> | log:<id>:<rule> (unique: re-scanning is idempotent). */
  sourceKey: string;
  ts: Date;
  rule: AttackRule;
  severity: AppsecSeverity;
  ip: string;
  service: string;
  env: string | null;
  method: string | null;
  route: string | null;
  path: string | null;
  httpStatus: number | null;
  location: string | null;
  payload: string | null;
  userAgent: string | null;
  userId: string | null;
  traceId: string | null;
  spanId: string | null;
  logId: number | null;
}

export interface RecordResult {
  events: number;
  signalsOpened: number;
  paged: number;
  blocked: number;
}

type EventRow = typeof appsecAttackEvents.$inferSelect;
type SignalRow = typeof appsecSignals.$inferSelect;

const LIST_CAP = 20;
const FP_MEMORY_MS = 30 * 86_400_000;
const ALERT_SEVERITY: Record<AppsecSeverity, Severity> = { critical: 'critical', high: 'high', medium: 'warning', low: 'info' };

export const signalDedupKey = (rule: string, ip: string) => `appsec:${rule}:${ip || 'unknown'}`;
const displayIp = (ip: string) => ip || 'unknown address';
const maxSeverity = (a: string, b: string) => ((SEVERITY_RANK[b] ?? 0) > (SEVERITY_RANK[a] ?? 0) ? b : a);

function union(list: string[], add: Iterable<string | null | undefined>): string[] {
  const out = [...list];
  for (const v of add) {
    if (!v || out.includes(v)) continue;
    if (out.length >= LIST_CAP) break;
    out.push(v.slice(0, 300));
  }
  return out;
}

const endpointOf = (e: Pick<EventRow, 'method' | 'route' | 'path'>) => {
  const target = e.route || e.path;
  return target ? `${e.method ? `${e.method} ` : ''}${target}` : null;
};

/** Stores detections, folds them into signals, pages and auto-blocks. Safe to call with duplicates. */
export async function recordDetections(ctx: Ctx, settings: AppsecSettings, detections: Detection[], now = new Date()): Promise<RecordResult> {
  const result: RecordResult = { events: 0, signalsOpened: 0, paged: 0, blocked: 0 };
  if (!detections.length) return result;
  const inserted: EventRow[] = [];
  for (let i = 0; i < detections.length; i += 500) {
    const chunk = detections.slice(i, i + 500).map((d) => ({
      sourceKey: d.sourceKey.slice(0, 400),
      ts: d.ts,
      rule: d.rule,
      severity: d.severity,
      ip: d.ip,
      service: d.service || 'unknown',
      env: d.env,
      method: d.method,
      route: d.route?.slice(0, 500) ?? null,
      path: d.path?.slice(0, 1000) ?? null,
      httpStatus: d.httpStatus,
      location: d.location?.slice(0, 200) ?? null,
      payload: d.payload?.slice(0, 500) ?? null,
      userAgent: d.userAgent?.slice(0, 300) ?? null,
      userId: d.userId?.slice(0, 200) ?? null,
      traceId: d.traceId,
      spanId: d.spanId,
      logId: d.logId,
    }));
    inserted.push(...(await ctx.db.insert(appsecAttackEvents).values(chunk).onConflictDoNothing({ target: appsecAttackEvents.sourceKey }).returning()));
  }
  result.events = inserted.length;
  const groups = new Map<string, EventRow[]>();
  for (const e of inserted) {
    const k = `${e.rule}\0${e.ip}`;
    const list = groups.get(k);
    if (list) list.push(e);
    else groups.set(k, [e]);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.ts.getTime() - b.ts.getTime());
    const r = await foldIntoSignal(ctx, settings, list, now);
    if (r.opened) result.signalsOpened++;
    if (r.paged) result.paged++;
    if (r.blocked) result.blocked++;
  }
  return result;
}

async function foldIntoSignal(ctx: Ctx, settings: AppsecSettings, list: EventRow[], now: Date): Promise<{ opened: boolean; paged: boolean; blocked: boolean }> {
  const { rule, ip } = list[0]!;
  const out = { opened: false, paged: false, blocked: false };
  const signal = await ctx.mutex.run(`appsec-signal:${rule}:${ip}`, async () => {
    const [current] = await ctx.db
      .select()
      .from(appsecSignals)
      .where(
        and(
          eq(appsecSignals.rule, rule),
          eq(appsecSignals.ip, ip),
          sql`(${appsecSignals.status} in ('open', 'in_progress') or (${appsecSignals.status} = 'false_positive' and ${appsecSignals.statusAt} > ${new Date(now.getTime() - FP_MEMORY_MS).toISOString()}::timestamptz))`,
        ),
      )
      .orderBy(desc(appsecSignals.lastSeen))
      .limit(1);
    const severity = list.reduce((s, e) => maxSeverity(s, e.severity), current?.severity ?? 'low');
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const merged = {
      severity,
      services: union(current?.services ?? [], list.map((e) => e.service)),
      endpoints: union(current?.endpoints ?? [], list.map(endpointOf)),
      userAgents: union(current?.userAgents ?? [], list.map((e) => e.userAgent)),
      users: union(current?.users ?? [], list.map((e) => e.userId)),
    };
    let row: SignalRow;
    if (current) {
      [row] = (await ctx.db
        .update(appsecSignals)
        .set({
          ...merged,
          events: sql`${appsecSignals.events} + ${list.length}`,
          firstSeen: first.ts < current.firstSeen ? first.ts : current.firstSeen,
          lastSeen: last.ts > current.lastSeen ? last.ts : current.lastSeen,
        })
        .where(eq(appsecSignals.id, current.id))
        .returning()) as [SignalRow];
    } else {
      const service = first.service;
      [row] = (await ctx.db
        .insert(appsecSignals)
        .values({
          ...merged,
          rule,
          ip,
          title: `${ruleName(rule)} from ${displayIp(ip)} against ${service}`,
          service,
          events: list.length,
          firstSeen: first.ts,
          lastSeen: last.ts,
          dedupKey: signalDedupKey(rule, ip),
        })
        .returning()) as [SignalRow];
      out.opened = true;
    }
    await ctx.db
      .update(appsecAttackEvents)
      .set({ signalId: row.id })
      .where(inArray(appsecAttackEvents.id, list.map((e) => e.id)));
    return row;
  });
  if (signal.status === 'false_positive') return out;
  if (signal.alertId === null && settings.pagingServiceId && atLeast(signal.severity, settings.pageSeverity)) {
    out.paged = await pageSignal(ctx, settings.pagingServiceId, signal);
  }
  if (settings.denylist.enabled && settings.denylist.autoBlock && ip && !isPrivateIp(ip) && atLeast(signal.severity, settings.denylist.autoBlockSeverity)) {
    if (!(await blockingEntry(ctx, ip, now))) {
      await addDenylistEntry(ctx, {
        value: ip,
        reason: `Auto-blocked: ${signal.title}`,
        expiresAt: new Date(now.getTime() + settings.denylist.autoBlockMinutes * 60_000),
        signalId: signal.id,
        source: 'auto',
        userId: null,
      });
      out.blocked = true;
    }
  }
  return out;
}

async function pageSignal(ctx: Ctx, serviceId: string, signal: SignalRow): Promise<boolean> {
  const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
  if (!svc) {
    ctx.log.warn(`appsec: paging service ${serviceId} no longer exists; signal ${signal.id} not paged`);
    return false;
  }
  const url = `${ctx.config.baseUrl.replace(/\/+$/, '')}/app-security/attacks/${signal.id}`;
  const details = [
    `${ruleName(signal.rule)} detected from ${displayIp(signal.ip)}.`,
    `Service: ${signal.services.join(', ') || signal.service}`,
    signal.endpoints.length ? `Endpoints: ${signal.endpoints.slice(0, 5).join(', ')}` : '',
    signal.users.length ? `Accounts: ${signal.users.slice(0, 5).join(', ')}` : '',
    `Events so far: ${signal.events}`,
    `Investigate: ${url}`,
  ]
    .filter(Boolean)
    .join('\n');
  try {
    const { alert } = await createAlert(
      ctx,
      {
        serviceId,
        summary: `[AppSec] ${signal.title}`,
        details,
        severity: ALERT_SEVERITY[signal.severity as AppsecSeverity] ?? 'high',
        source: 'appsec',
        dedupKey: signal.dedupKey,
        meta: { signalId: signal.id, rule: signal.rule, ip: signal.ip, url },
      },
      { via: 'appsec', name: 'Application security' },
    );
    await ctx.db.update(appsecSignals).set({ alertId: alert.id }).where(eq(appsecSignals.id, signal.id));
    return true;
  } catch (err) {
    ctx.log.warn(`appsec: paging failed for signal ${signal.id}`, err);
    return false;
  }
}

async function resolveSignalAlert(ctx: Ctx, alertId: number | null, reason: string, userId: string | null): Promise<void> {
  if (alertId === null) return;
  try {
    await resolveAlert(ctx, alertId, { via: reason, userId, name: 'Application security' });
  } catch {
    // The alert may have been deleted; nothing to resolve.
  }
}

// ------------------------------------------------------------------------------------------ queries

type JoinedSignal = { s: SignalRow; byName: string | null };

function toSignal(r: JoinedSignal, blocked: Set<string>): AttackSignal {
  const s = r.s;
  return {
    id: s.id,
    rule: s.rule as AttackRule,
    ruleName: ruleName(s.rule),
    ip: s.ip,
    severity: s.severity as AppsecSeverity,
    status: s.status as SignalStatus,
    title: s.title,
    service: s.service,
    services: s.services,
    endpoints: s.endpoints,
    userAgents: s.userAgents,
    users: s.users,
    events: s.events,
    firstSeen: s.firstSeen.toISOString(),
    lastSeen: s.lastSeen.toISOString(),
    alertId: s.alertId,
    statusNote: s.statusNote,
    statusBy: s.statusBy && r.byName ? { id: s.statusBy, name: r.byName } : null,
    statusAt: s.statusAt ? s.statusAt.toISOString() : null,
    blocked: blocked.has(s.ip),
  };
}

export function toAttackEvent(e: EventRow): AttackEvent {
  return {
    id: Number(e.id),
    ts: e.ts.toISOString(),
    rule: e.rule as AttackRule,
    severity: e.severity as AppsecSeverity,
    ip: e.ip,
    service: e.service,
    env: e.env,
    method: e.method,
    route: e.route,
    path: e.path,
    httpStatus: e.httpStatus,
    location: e.location,
    payload: e.payload,
    userAgent: e.userAgent,
    userId: e.userId,
    traceId: e.traceId,
    spanId: e.spanId,
    logId: e.logId === null ? null : Number(e.logId),
    signalId: e.signalId,
  };
}

export interface SignalFilters {
  status?: SignalStatus[];
  rule?: AttackRule[];
  severity?: AppsecSeverity[];
  service?: string;
  ip?: string;
  q?: string;
  from?: Date;
  to?: Date;
  limit: number;
  offset: number;
}

export interface SignalList {
  signals: AttackSignal[];
  total: number;
  counts: { status: Record<string, number>; severity: Record<string, number>; rule: Record<string, number> };
}

export async function listSignals(ctx: Ctx, f: SignalFilters): Promise<SignalList> {
  const conds = (skip?: 'status' | 'severity' | 'rule'): SQL | undefined => {
    const c: SQL[] = [];
    if (f.status?.length && skip !== 'status') c.push(inArray(appsecSignals.status, f.status));
    if (f.severity?.length && skip !== 'severity') c.push(inArray(appsecSignals.severity, f.severity));
    if (f.rule?.length && skip !== 'rule') c.push(inArray(appsecSignals.rule, f.rule));
    if (f.service) c.push(sql`(${appsecSignals.service} = ${f.service} or ${appsecSignals.services} @> ${JSON.stringify([f.service])}::jsonb)`);
    if (f.ip) c.push(eq(appsecSignals.ip, f.ip));
    if (f.from) c.push(sql`${appsecSignals.lastSeen} >= ${f.from.toISOString()}::timestamptz`);
    if (f.to) c.push(sql`${appsecSignals.firstSeen} <= ${f.to.toISOString()}::timestamptz`);
    if (f.q?.trim()) {
      const like = `%${f.q.trim().toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      c.push(sql`(lower(${appsecSignals.title}) like ${like} or ${appsecSignals.ip} like ${like} or lower(${appsecSignals.endpoints}::text) like ${like} or lower(${appsecSignals.users}::text) like ${like})`);
    }
    return c.length ? and(...c) : undefined;
  };
  const list = await ctx.db
    .select({ s: appsecSignals, byName: users.name })
    .from(appsecSignals)
    .leftJoin(users, eq(users.id, appsecSignals.statusBy))
    .where(conds())
    .orderBy(sql`case when ${appsecSignals.status} in ('open', 'in_progress') then 0 else 1 end`, sql`case ${appsecSignals.severity} when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`, desc(appsecSignals.lastSeen))
    .limit(f.limit)
    .offset(f.offset);
  const [{ n } = { n: 0 }] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(appsecSignals).where(conds());
  const facet = async (col: typeof appsecSignals.status | typeof appsecSignals.severity | typeof appsecSignals.rule, skip: 'status' | 'severity' | 'rule') => {
    const r = await ctx.db.select({ k: col, n: sql<number>`count(*)::int` }).from(appsecSignals).where(conds(skip)).groupBy(col);
    return Object.fromEntries(r.map((x) => [x.k, Number(x.n)]));
  };
  const blocked = await blockedSet(ctx, [...new Set(list.map((r) => r.s.ip).filter(Boolean))]);
  return {
    signals: list.map((r) => toSignal(r, blocked)),
    total: Number(n),
    counts: { status: await facet(appsecSignals.status, 'status'), severity: await facet(appsecSignals.severity, 'severity'), rule: await facet(appsecSignals.rule, 'rule') },
  };
}

export async function getSignal(ctx: Ctx, id: string): Promise<AttackSignal> {
  const [r] = await ctx.db.select({ s: appsecSignals, byName: users.name }).from(appsecSignals).leftJoin(users, eq(users.id, appsecSignals.statusBy)).where(eq(appsecSignals.id, id));
  if (!r) throw notFound('signal');
  return toSignal(r, await blockedSet(ctx, r.s.ip ? [r.s.ip] : []));
}

export async function signalDetail(ctx: Ctx, id: string): Promise<SignalDetail> {
  const signal = await getSignal(ctx, id);
  const events = await ctx.db.select().from(appsecAttackEvents).where(eq(appsecAttackEvents.signalId, id)).orderBy(desc(appsecAttackEvents.ts)).limit(200);
  const span = Math.max(60_000, new Date(signal.lastSeen).getTime() - new Date(signal.firstSeen).getTime());
  const bucketMs = pickBucket(span, 60);
  const timeline = rows<{ b: number | string; n: number | string }>(
    await ctx.db.execute(sql`
      select floor(extract(epoch from ts) * 1000 / ${bucketMs})::bigint * ${bucketMs} as b, count(*)::int as n
      from appsec_attack_events where signal_id = ${id} group by 1 order by 1`),
  ).map((r) => ({ ts: new Date(Number(r.b)).toISOString(), count: Number(r.n) }));
  return { signal, events: events.map(toAttackEvent), timeline, ip: await ipSummary(ctx, signal.ip) };
}

const BUCKETS = [60_000, 300_000, 600_000, 1_800_000, 3_600_000, 3 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000, 86_400_000];
export function pickBucket(spanMs: number, maxPoints: number): number {
  return BUCKETS.find((b) => spanMs / b <= maxPoints) ?? 86_400_000;
}

export async function ipSummary(ctx: Ctx, ip: string): Promise<IpSummary> {
  const [agg] = rows<{ events: number | string; first: Date | string | null; last: Date | string | null }>(
    await ctx.db.execute(sql`select count(*)::int as events, min(ts) as first, max(ts) as last from appsec_attack_events where ip = ${ip}`),
  );
  const byRule = rows<{ rule: string; n: number | string }>(await ctx.db.execute(sql`select rule, count(*)::int as n from appsec_attack_events where ip = ${ip} group by rule order by 2 desc`));
  const svc = rows<{ service: string }>(await ctx.db.execute(sql`select service from appsec_attack_events where ip = ${ip} group by service order by count(*) desc limit 20`));
  const [{ n } = { n: 0 }] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(appsecSignals).where(eq(appsecSignals.ip, ip));
  const entry = ip ? await blockingEntry(ctx, ip) : null;
  const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);
  return {
    ip,
    private: ip ? isPrivateIp(ip) : false,
    blocked: entry ? { id: entry.id, value: entry.value, reason: entry.reason, expiresAt: entry.expiresAt ? entry.expiresAt.toISOString() : null } : null,
    signals: Number(n),
    events: Number(agg?.events ?? 0),
    firstSeen: iso(agg?.first),
    lastSeen: iso(agg?.last),
    rules: byRule.map((r) => ({ rule: r.rule as AttackRule, count: Number(r.n) })),
    services: svc.map((r) => r.service),
  };
}

export interface EventFilters {
  from: Date;
  to: Date;
  rule?: AttackRule[];
  ip?: string;
  service?: string;
  signalId?: string;
  limit: number;
  /** Return events with id lower than this (pagination, newest first). */
  before?: number;
}

export async function listAttackEvents(ctx: Ctx, f: EventFilters): Promise<{ events: AttackEvent[]; nextCursor: number | null }> {
  const c: SQL[] = [sql`${appsecAttackEvents.ts} >= ${f.from.toISOString()}::timestamptz`, sql`${appsecAttackEvents.ts} <= ${f.to.toISOString()}::timestamptz`];
  if (f.rule?.length) c.push(inArray(appsecAttackEvents.rule, f.rule));
  if (f.ip) c.push(eq(appsecAttackEvents.ip, f.ip));
  if (f.service) c.push(eq(appsecAttackEvents.service, f.service));
  if (f.signalId) c.push(eq(appsecAttackEvents.signalId, f.signalId));
  if (f.before) c.push(sql`${appsecAttackEvents.id} < ${f.before}`);
  const list = await ctx.db
    .select()
    .from(appsecAttackEvents)
    .where(and(...c))
    .orderBy(desc(appsecAttackEvents.ts), desc(appsecAttackEvents.id))
    .limit(f.limit + 1);
  const page = list.slice(0, f.limit);
  return { events: page.map(toAttackEvent), nextCursor: list.length > f.limit ? Number(page[page.length - 1]!.id) : null };
}

export async function attackStats(ctx: Ctx, f: { from: Date; to: Date; service?: string }): Promise<AttackStats> {
  const span = Math.max(60_000, f.to.getTime() - f.from.getTime());
  const bucketMs = pickBucket(span, 72);
  const where = sql`ts >= ${f.from.toISOString()}::timestamptz and ts <= ${f.to.toISOString()}::timestamptz${f.service ? sql` and service = ${f.service}` : sql``}`;
  const series = rows<{ b: number | string; rule: string; n: number | string }>(
    await ctx.db.execute(sql`select floor(extract(epoch from ts) * 1000 / ${bucketMs})::bigint * ${bucketMs} as b, rule, count(*)::int as n from appsec_attack_events where ${where} group by 1, 2 order by 1`),
  );
  const buckets = new Map<number, { total: number; byRule: Partial<Record<AttackRule, number>> }>();
  const start = Math.floor(f.from.getTime() / bucketMs) * bucketMs;
  for (let t = start; t <= f.to.getTime(); t += bucketMs) buckets.set(t, { total: 0, byRule: {} });
  for (const r of series) {
    const b = Number(r.b);
    const cur = buckets.get(b) ?? { total: 0, byRule: {} };
    cur.total += Number(r.n);
    cur.byRule[r.rule as AttackRule] = (cur.byRule[r.rule as AttackRule] ?? 0) + Number(r.n);
    buckets.set(b, cur);
  }
  const byRule = rows<{ rule: string; n: number | string }>(await ctx.db.execute(sql`select rule, count(*)::int as n from appsec_attack_events where ${where} group by rule order by 2 desc`));
  const topIps = rows<{ ip: string; n: number | string; rules: string[] | string }>(
    await ctx.db.execute(sql`select ip, count(*)::int as n, jsonb_agg(distinct rule) as rules from appsec_attack_events where ${where} and ip <> '' group by ip order by 2 desc limit 10`),
  );
  const topServices = rows<{ service: string; n: number | string }>(await ctx.db.execute(sql`select service, count(*)::int as n from appsec_attack_events where ${where} group by service order by 2 desc limit 10`));
  const topEndpoints = rows<{ service: string; endpoint: string; n: number | string }>(
    await ctx.db.execute(
      sql`select service, coalesce(method || ' ', '') || coalesce(route, path, '') as endpoint, count(*)::int as n from appsec_attack_events where ${where} group by 1, 2 order by 3 desc limit 10`,
    ),
  );
  const blocked = await blockedSet(ctx, topIps.map((r) => r.ip));
  const parseRules = (v: string[] | string) => (Array.isArray(v) ? v : (JSON.parse(v) as string[])) as AttackRule[];
  return {
    from: f.from.toISOString(),
    to: f.to.toISOString(),
    bucketMs,
    series: [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ ts: new Date(t).toISOString(), total: v.total, byRule: v.byRule })),
    byRule: byRule.map((r) => ({ rule: r.rule as AttackRule, count: Number(r.n) })),
    topIps: topIps.map((r) => ({ ip: r.ip, count: Number(r.n), rules: parseRules(r.rules), blocked: blocked.has(r.ip) })),
    topServices: topServices.map((r) => ({ service: r.service, count: Number(r.n) })),
    topEndpoints: topEndpoints.map((r) => ({ service: r.service, endpoint: r.endpoint, count: Number(r.n) })),
    total: byRule.reduce((s, r) => s + Number(r.n), 0),
  };
}

// ------------------------------------------------------------------------------------------ updates

export async function updateSignal(ctx: Ctx, id: string, patch: { status?: SignalStatus; note?: string | null }, userId: string | null): Promise<AttackSignal> {
  const [current] = await ctx.db.select().from(appsecSignals).where(eq(appsecSignals.id, id));
  if (!current) throw notFound('signal');
  const set: Partial<typeof appsecSignals.$inferInsert> = {};
  if (patch.note !== undefined) set.statusNote = patch.note?.trim().slice(0, 2000) || null;
  if (patch.status && patch.status !== current.status) {
    set.status = patch.status;
    set.statusBy = userId;
    set.statusAt = new Date();
  }
  if (Object.keys(set).length) await ctx.db.update(appsecSignals).set(set).where(eq(appsecSignals.id, id));
  if (patch.status === 'resolved' || patch.status === 'false_positive') {
    await resolveSignalAlert(ctx, current.alertId, patch.status === 'resolved' ? 'signal resolved' : 'signal marked false positive', userId);
  }
  return getSignal(ctx, id);
}

/** Resolves signals with no events for `hours` and their alerts. */
export async function autoResolveSignals(ctx: Ctx, hours: number, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - hours * 3_600_000);
  const stale = await ctx.db
    .update(appsecSignals)
    .set({ status: 'resolved', statusAt: now, statusBy: null, statusNote: `Auto-resolved: no activity for ${hours} h` })
    .where(and(inArray(appsecSignals.status, ['open', 'in_progress']), sql`${appsecSignals.lastSeen} < ${cutoff.toISOString()}::timestamptz`))
    .returning({ id: appsecSignals.id, alertId: appsecSignals.alertId });
  for (const s of stale) await resolveSignalAlert(ctx, s.alertId, 'appsec auto-resolve', null);
  return stale.length;
}

export async function pruneAttackEvents(ctx: Ctx, days = 30, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const res = rows<{ n: number | string }>(
    await ctx.db.execute(sql`with d as (delete from appsec_attack_events where ts < ${cutoff}::timestamptz returning 1) select count(*)::int as n from d`),
  );
  await ctx.db.execute(sql`delete from appsec_signals where status in ('resolved', 'false_positive') and last_seen < ${cutoff}::timestamptz`);
  return Number(res[0]?.n ?? 0);
}

/** Team owning a service (service catalog definitions), for routing and display. */
export async function serviceTeams(ctx: Ctx, names: string[]): Promise<Map<string, string | null>> {
  if (!names.length) return new Map();
  const list = await ctx.db.select({ service: serviceDefinitions.service, team: serviceDefinitions.team }).from(serviceDefinitions).where(inArray(serviceDefinitions.service, names));
  return new Map(list.map((r) => [r.service, r.team]));
}

export const RULE_LIST = Object.values(RULES);
