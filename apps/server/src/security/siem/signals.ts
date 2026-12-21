// Security signals: recording detections, paging/notifying, triage, and the signals explorer queries.
import { and, desc, eq, gte, inArray, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { alerts, siemRules, siemSignalEntities, siemSignalEvents, siemSignals, users } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { badRequest, errorMessage, notFound } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import type { LogEntry } from '../../shared/logs';
import { formatSearchTerm } from '../../shared/search';
import {
  ARCHIVE_REASON_LABELS,
  ENTITY_TYPE_LABELS,
  MITRE_TACTIC_NAMES,
  SIEM_SEVERITIES,
  SIEM_SEVERITY_RANK,
  SIGNAL_STATUS_LABELS,
  maxSeverity,
  ruleQueries,
  type ArchiveReason,
  type SiemEntity,
  type SiemFacetValue,
  type SiemHistogram,
  type SiemNotifyMode,
  type SiemRuleDefinition,
  type SiemRuleType,
  type SiemSettings,
  type SiemSeverity,
  type SiemSignalDetail,
  type SiemSignalEvent,
  type SiemSignalFacets,
  type SiemSignalList,
  type SiemSignalSummary,
  type SiemSuppression,
  type SignalStatus,
} from '../../shared/siem';
import type { Severity } from '../../shared/types';
import { pickStep } from '../../telemetry/logs/fields';
import { mergeSamples, type Detection } from './detect';
import { lookupIntel } from './intel';
import { logValue, mergeEntities } from './logs';
import { getSiemSettings } from './settings';

const MIN = 60_000;
const MAX_ENTITIES = 20;

export interface SignalRule {
  id: string;
  name: string;
  type: SiemRuleType;
  tactic: string | null;
  technique: string | null;
  notify: SiemNotifyMode;
  keepAliveMinutes: number;
  maxDurationMinutes: number;
  suppression: SiemSuppression;
}

type SignalRow = typeof siemSignals.$inferSelect;

/** Detections with the same key merge into one signal (the group, or the suppression fields). */
export function suppressKeyOf(rule: Pick<SignalRule, 'suppression'>, det: Pick<Detection, 'groupKey' | 'groupValues' | 'samples'>): string {
  const fields = rule.suppression.fields ?? [];
  if (!fields.length) return `g:${det.groupKey}`;
  const sample = det.samples[0];
  return `f:${fields.map((f) => det.groupValues[f] ?? (sample ? logValue(sample, f) : null) ?? '').join('\u001f')}`;
}

export function signalSeverityToAlert(s: SiemSeverity): Severity {
  return s === 'critical' ? 'critical' : s === 'high' ? 'high' : s === 'medium' ? 'warning' : 'info';
}

async function addEvent(ctx: Ctx, signalId: string, kind: SiemSignalEvent['kind'], text: string, meta: Record<string, unknown> = {}, userId: string | null = null) {
  await ctx.db.insert(siemSignalEvents).values({ signalId, kind, text: text.slice(0, 10_000), meta, userId });
}

async function upsertEntities(ctx: Ctx, signalId: string, entities: SiemEntity[], at: Date) {
  if (!entities.length) return;
  await ctx.db
    .insert(siemSignalEntities)
    .values(entities.map((e) => ({ signalId, type: e.type, value: e.value, lastSeen: at })))
    .onConflictDoUpdate({
      target: [siemSignalEntities.signalId, siemSignalEntities.type, siemSignalEntities.value],
      set: { lastSeen: sql`greatest(${siemSignalEntities.lastSeen}, excluded.last_seen)` },
    });
}

export interface RecordResult {
  signalId: string;
  created: boolean;
}

/** Turns a detection into a new signal, or merges it into the open signal it continues. */
export async function recordDetection(ctx: Ctx, rule: SignalRule, det: Detection, settings?: SiemSettings): Promise<RecordResult> {
  const key = suppressKeyOf(rule, det);
  const keepAlive = rule.keepAliveMinutes * MIN;
  const window = (rule.suppression.windowMinutes ?? 0) * MIN;
  const maxDuration = rule.maxDurationMinutes * MIN;
  return ctx.mutex.run(`siem:signal:${rule.id}:${key}`, async () => {
    const fresh = and(gte(siemSignals.lastSeen, new Date(det.firstSeen - keepAlive)), gte(siemSignals.firstSeen, new Date(det.lastSeen - maxDuration)));
    const [open] = await ctx.db
      .select()
      .from(siemSignals)
      .where(
        and(
          eq(siemSignals.ruleId, rule.id),
          eq(siemSignals.suppressKey, key),
          ne(siemSignals.status, 'archived'),
          window ? or(fresh, gte(siemSignals.firstSeen, new Date(det.lastSeen - window))) : fresh,
        ),
      )
      .orderBy(desc(siemSignals.lastSeen))
      .limit(1);
    if (open) {
      await mergeInto(ctx, rule, open, det, settings);
      return { signalId: open.id, created: false };
    }
    const now = new Date();
    const [sig] = await ctx.db
      .insert(siemSignals)
      .values({
        ruleId: rule.id,
        ruleName: rule.name,
        ruleType: rule.type,
        title: det.title.slice(0, 500),
        message: det.message.slice(0, 5000),
        severity: det.severity,
        groupKey: det.groupKey.slice(0, 1000),
        groupValues: det.groupValues,
        suppressKey: key.slice(0, 1000),
        entities: det.entities.slice(0, MAX_ENTITIES),
        tactic: rule.tactic,
        technique: rule.technique,
        count: 1,
        matchCount: Math.round(det.matchCount),
        firstSeen: new Date(det.firstSeen),
        lastSeen: new Date(det.lastSeen),
        samples: mergeSamples(det.samples, []) as unknown as Record<string, unknown>[],
        facts: det.facts,
        source: det.samples[0]?.source ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await upsertEntities(ctx, sig!.id, det.entities.slice(0, MAX_ENTITIES), new Date(det.lastSeen));
    await addEvent(ctx, sig!.id, 'created', det.message, { matchCount: det.matchCount, severity: det.severity });
    await dispatchSignal(ctx, sig!, rule.notify, settings ?? (await getSiemSettings(ctx)));
    return { signalId: sig!.id, created: true };
  });
}

async function mergeInto(ctx: Ctx, rule: SignalRule, open: SignalRow, det: Detection, settings?: SiemSettings) {
  const severity = maxSeverity(open.severity as SiemSeverity, det.severity);
  const escalated = SIEM_SEVERITY_RANK[severity] > SIEM_SEVERITY_RANK[open.severity as SiemSeverity];
  const entities = mergeEntities(open.entities as SiemEntity[], det.entities, MAX_ENTITIES);
  const lastSeen = new Date(Math.max(open.lastSeen.getTime(), det.lastSeen));
  const [updated] = await ctx.db
    .update(siemSignals)
    .set({
      count: sql`${siemSignals.count} + 1`,
      matchCount: sql`${siemSignals.matchCount} + ${Math.round(det.matchCount)}`,
      lastSeen,
      firstSeen: new Date(Math.min(open.firstSeen.getTime(), det.firstSeen)),
      severity,
      message: det.message.slice(0, 5000),
      facts: det.facts,
      samples: mergeSamples(det.samples, open.samples as unknown as LogEntry[]) as unknown as Record<string, unknown>[],
      entities,
      updatedAt: new Date(),
    })
    .where(eq(siemSignals.id, open.id))
    .returning();
  await upsertEntities(ctx, open.id, det.entities.slice(0, MAX_ENTITIES), lastSeen);
  const [last] = await ctx.db
    .select({ at: siemSignalEvents.createdAt })
    .from(siemSignalEvents)
    .where(and(eq(siemSignalEvents.signalId, open.id), inArray(siemSignalEvents.kind, ['created', 'detected'])))
    .orderBy(desc(siemSignalEvents.id))
    .limit(1);
  if (!last || Date.now() - last.at.getTime() > 30 * MIN) await addEvent(ctx, open.id, 'detected', det.message, { matchCount: det.matchCount });
  if (escalated) {
    await addEvent(ctx, open.id, 'severity', `Severity raised from ${open.severity} to ${severity}`, { from: open.severity, to: severity });
    await dispatchSignal(ctx, updated ?? open, rule.notify, settings ?? (await getSiemSettings(ctx)));
  }
}

function signalUrl(id: string) {
  return `/security/signals/${id}`;
}

function signalText(sig: SignalRow): string {
  const ents = (sig.entities as SiemEntity[])
    .slice(0, 6)
    .map((e) => `${ENTITY_TYPE_LABELS[e.type] ?? e.type}: ${e.value}`)
    .join('\n');
  const mitre = sig.tactic ? `\nMITRE ATT&CK: ${MITRE_TACTIC_NAMES[sig.tactic] ?? sig.tactic}${sig.technique ? ` / ${sig.technique}` : ''}` : '';
  return `${sig.message}${ents ? `\n\n${ents}` : ''}${mitre}`;
}

/** Pages the security service or notifies channels about a signal, per the rule and settings. */
export async function dispatchSignal(ctx: Ctx, sig: SignalRow, mode: SiemNotifyMode, settings: SiemSettings): Promise<void> {
  if (mode === 'none') return;
  const rank = SIEM_SEVERITY_RANK[sig.severity as SiemSeverity];
  const wantsPage = mode === 'page' || (mode === 'auto' && rank >= SIEM_SEVERITY_RANK[settings.pageMinSeverity]);
  if (wantsPage && settings.serviceId) {
    try {
      await pageSignalRow(ctx, sig, settings.serviceId, null);
      return;
    } catch (err) {
      ctx.log.warn(`siem: paging signal ${sig.id} failed: ${errorMessage(err)}`);
      await addEvent(ctx, sig.id, 'paged', `Paging failed: ${errorMessage(err)}`, { error: errorMessage(err) });
    }
  }
  const wantsNotify = wantsPage || mode === 'notify' || (mode === 'auto' && rank >= SIEM_SEVERITY_RANK[settings.notifyMinSeverity]);
  if (!wantsNotify || !settings.channelIds.length) return;
  try {
    const msg = noticeMessage(ctx, {
      title: `Security signal: ${sig.title}`,
      text: signalText(sig),
      url: signalUrl(sig.id),
      state: 'triggered',
      severity: signalSeverityToAlert(sig.severity as SiemSeverity),
      fields: [
        { name: 'Severity', value: sig.severity },
        { name: 'Rule', value: sig.ruleName },
      ],
      data: { signalId: sig.id, ruleId: sig.ruleId },
      dedupKey: `siem:${sig.id}`,
    });
    const results = await notifyChannels(ctx, settings.channelIds, msg);
    const sent = results.filter((r) => r.ok).length;
    await addEvent(ctx, sig.id, 'notified', `Notified ${sent} of ${results.length} channel${results.length === 1 ? '' : 's'}`, {
      results: results.map((r) => ({ channel: r.name || r.channelId, ok: r.ok, error: r.error ?? null })),
    });
  } catch (err) {
    ctx.log.warn(`siem: notifying about signal ${sig.id} failed: ${errorMessage(err)}`);
    await addEvent(ctx, sig.id, 'notified', `Notification failed: ${errorMessage(err)}`, { error: errorMessage(err) });
  }
}

async function pageSignalRow(ctx: Ctx, sig: SignalRow, serviceId: string, userId: string | null): Promise<number> {
  const url = `${ctx.config.baseUrl.replace(/\/$/, '')}${signalUrl(sig.id)}`;
  const { alert, created } = await createAlert(
    ctx,
    {
      serviceId,
      summary: `[Security] ${sig.title}`,
      details: `${signalText(sig)}\n\n${url}`,
      severity: signalSeverityToAlert(sig.severity as SiemSeverity),
      source: 'siem',
      dedupKey: `siem:${sig.id}`,
      meta: { signalId: sig.id, ruleId: sig.ruleId, url },
    },
    userId ? { userId, via: 'web' } : { via: 'integration', name: 'Cloud SIEM' },
  );
  await ctx.db.update(siemSignals).set({ alertId: alert.id }).where(eq(siemSignals.id, sig.id));
  await addEvent(ctx, sig.id, 'paged', created ? `Paged on-call (alert #${alert.id})` : `Alert #${alert.id} updated`, { alertId: alert.id, serviceId }, userId);
  return alert.id;
}

/** Pages on-call for a signal by hand (from the signal page). */
export async function pageSignal(ctx: Ctx, id: string, serviceId: string | null, userId: string | null): Promise<SiemSignalDetail> {
  const sig = await getSignalRow(ctx, id);
  const target = serviceId ?? (await getSiemSettings(ctx)).serviceId;
  if (!target) throw badRequest('Choose a service to page, or set the security service in SIEM settings');
  await pageSignalRow(ctx, sig, target, userId);
  return getSignal(ctx, id);
}

// ------------------------------------------------------------------------------------- triage

async function getSignalRow(ctx: Ctx, id: string): Promise<SignalRow> {
  const [row] = await ctx.db.select().from(siemSignals).where(eq(siemSignals.id, id));
  if (!row) throw notFound('Signal');
  return row;
}

export interface SignalPatch {
  status?: SignalStatus;
  archiveReason?: ArchiveReason | null;
  assigneeId?: string | null;
  severity?: SiemSeverity;
  comment?: string;
}

async function userName(ctx: Ctx, id: string): Promise<string> {
  const [u] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, id));
  if (!u) throw badRequest('User not found');
  return u.name;
}

export async function updateSignal(ctx: Ctx, id: string, patch: SignalPatch, userId: string | null): Promise<void> {
  const sig = await getSignalRow(ctx, id);
  const set: Partial<typeof siemSignals.$inferInsert> = {};
  if (patch.status && patch.status !== sig.status) {
    set.status = patch.status;
    set.archiveReason = patch.status === 'archived' ? (patch.archiveReason ?? 'other') : null;
    const label =
      patch.status === 'archived'
        ? `Archived: ${ARCHIVE_REASON_LABELS[set.archiveReason as ArchiveReason]}`
        : sig.status === 'archived'
          ? `Reopened as ${SIGNAL_STATUS_LABELS[patch.status].toLowerCase()}`
          : `Marked ${SIGNAL_STATUS_LABELS[patch.status].toLowerCase()}`;
    await addEvent(ctx, id, 'status', label, { from: sig.status, to: patch.status, reason: set.archiveReason ?? null }, userId);
  } else if (patch.status === 'archived' && patch.archiveReason && patch.archiveReason !== sig.archiveReason) {
    set.archiveReason = patch.archiveReason;
    await addEvent(ctx, id, 'status', `Archive reason: ${ARCHIVE_REASON_LABELS[patch.archiveReason]}`, { reason: patch.archiveReason }, userId);
  }
  if (patch.assigneeId !== undefined && patch.assigneeId !== sig.assigneeId) {
    set.assigneeId = patch.assigneeId;
    const text = patch.assigneeId ? `Assigned to ${await userName(ctx, patch.assigneeId)}` : 'Unassigned';
    await addEvent(ctx, id, 'assigned', text, { assigneeId: patch.assigneeId }, userId);
  }
  if (patch.severity && patch.severity !== sig.severity) {
    set.severity = patch.severity;
    await addEvent(ctx, id, 'severity', `Severity changed from ${sig.severity} to ${patch.severity}`, { from: sig.severity, to: patch.severity }, userId);
  }
  if (patch.comment?.trim()) await addEvent(ctx, id, 'comment', patch.comment.trim(), {}, userId);
  if (Object.keys(set).length) {
    await ctx.db
      .update(siemSignals)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(siemSignals.id, id));
  }
  if (set.status === 'archived' && sig.alertId) {
    const [alert] = await ctx.db.select({ serviceId: alerts.serviceId }).from(alerts).where(eq(alerts.id, sig.alertId));
    if (alert) await resolveServiceAlerts(ctx, alert.serviceId, `siem:${id}`, 'signal archived');
  }
}

export async function bulkUpdateSignals(ctx: Ctx, ids: string[], patch: SignalPatch, userId: string | null): Promise<number> {
  const found = await ctx.db.select({ id: siemSignals.id }).from(siemSignals).where(inArray(siemSignals.id, ids));
  for (const { id } of found) await updateSignal(ctx, id, patch, userId);
  return found.length;
}

export async function addComment(ctx: Ctx, id: string, text: string, userId: string | null): Promise<SiemSignalEvent> {
  await getSignalRow(ctx, id);
  const body = text.trim();
  if (!body) throw badRequest('Comment is empty');
  const [ev] = await ctx.db.insert(siemSignalEvents).values({ signalId: id, kind: 'comment', text: body.slice(0, 10_000), userId }).returning();
  await ctx.db.update(siemSignals).set({ updatedAt: new Date() }).where(eq(siemSignals.id, id));
  const name = userId ? await userName(ctx, userId).catch(() => '') : '';
  return { id: String(ev!.id), kind: 'comment', at: ev!.createdAt.toISOString(), user: userId ? { id: userId, name } : null, text: ev!.text, meta: {} };
}

// ------------------------------------------------------------------------------------- explorer

export interface SignalFilter {
  q?: string;
  status?: string[];
  severity?: string[];
  rule?: string[];
  tactic?: string[];
  entityType?: string[];
  /** Exact entity, "type:value". */
  entity?: string;
  assignee?: string[];
  source?: string[];
  from: number;
  to: number;
}

type FacetName = keyof SiemSignalFacets;

const entityExists = (cond: SQL) => sql`exists (select 1 from ${siemSignalEntities} where ${siemSignalEntities.signalId} = ${siemSignals.id} and ${cond})`;

function filterWhere(f: SignalFilter, skip?: FacetName): SQL | undefined {
  const cond: (SQL | undefined)[] = [gte(siemSignals.lastSeen, new Date(f.from)), lte(siemSignals.firstSeen, new Date(f.to))];
  const q = f.q?.trim();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    cond.push(
      or(
        sql`${siemSignals.title} ilike ${like}`,
        sql`${siemSignals.message} ilike ${like}`,
        sql`${siemSignals.ruleName} ilike ${like}`,
        entityExists(sql`${siemSignalEntities.value} ilike ${like}`),
      ),
    );
  }
  if (skip !== 'status' && f.status?.length) cond.push(inArray(siemSignals.status, f.status));
  if (skip !== 'severity' && f.severity?.length) cond.push(inArray(siemSignals.severity, f.severity));
  if (skip !== 'rule' && f.rule?.length) cond.push(inArray(siemSignals.ruleId, f.rule));
  if (skip !== 'tactic' && f.tactic?.length) cond.push(inArray(siemSignals.tactic, f.tactic));
  if (skip !== 'source' && f.source?.length) cond.push(inArray(siemSignals.source, f.source));
  if (skip !== 'entityType' && f.entityType?.length) cond.push(entityExists(inArray(siemSignalEntities.type, f.entityType)!));
  if (skip !== 'assignee' && f.assignee?.length) {
    const ids = f.assignee.filter((a) => a !== 'none');
    const parts: (SQL | undefined)[] = [];
    if (ids.length) parts.push(inArray(siemSignals.assigneeId, ids));
    if (f.assignee.includes('none')) parts.push(sql`${siemSignals.assigneeId} is null`);
    cond.push(or(...parts));
  }
  if (f.entity) {
    const i = f.entity.indexOf(':');
    if (i > 0) cond.push(entityExists(and(eq(siemSignalEntities.type, f.entity.slice(0, i)), eq(siemSignalEntities.value, f.entity.slice(i + 1)))!));
  }
  return and(...cond);
}

const SUMMARY_COLUMNS = {
  id: siemSignals.id,
  ruleId: siemSignals.ruleId,
  ruleName: siemSignals.ruleName,
  ruleType: siemSignals.ruleType,
  title: siemSignals.title,
  message: siemSignals.message,
  severity: siemSignals.severity,
  status: siemSignals.status,
  archiveReason: siemSignals.archiveReason,
  assigneeId: siemSignals.assigneeId,
  assigneeName: users.name,
  assigneeEmail: users.email,
  groupKey: siemSignals.groupKey,
  groupValues: siemSignals.groupValues,
  entities: siemSignals.entities,
  tactic: siemSignals.tactic,
  technique: siemSignals.technique,
  count: siemSignals.count,
  matchCount: siemSignals.matchCount,
  firstSeen: siemSignals.firstSeen,
  lastSeen: siemSignals.lastSeen,
  createdAt: siemSignals.createdAt,
  alertId: siemSignals.alertId,
  source: siemSignals.source,
};

type SummaryRow = {
  [K in keyof typeof SUMMARY_COLUMNS]: (typeof SUMMARY_COLUMNS)[K]['_']['data'] | (K extends 'assigneeName' | 'assigneeEmail' ? null : never);
};

function toSummary(r: SummaryRow): SiemSignalSummary {
  return {
    id: r.id,
    ruleId: r.ruleId,
    ruleName: r.ruleName,
    ruleType: r.ruleType as SiemRuleType,
    title: r.title,
    message: r.message,
    severity: r.severity as SiemSeverity,
    status: r.status as SignalStatus,
    archiveReason: r.archiveReason as ArchiveReason | null,
    assignee: r.assigneeId ? { id: r.assigneeId, name: r.assigneeName ?? '', email: r.assigneeEmail ?? '' } : null,
    groupKey: r.groupKey,
    groupValues: r.groupValues ?? {},
    entities: (r.entities ?? []) as SiemEntity[],
    tactic: r.tactic,
    technique: r.technique,
    count: r.count,
    matchCount: r.matchCount,
    firstSeen: r.firstSeen.toISOString(),
    lastSeen: r.lastSeen.toISOString(),
    createdAt: r.createdAt.toISOString(),
    alertId: r.alertId,
    source: r.source,
  };
}

const severityRank = sql`case ${siemSignals.severity} when 'critical' then 4 when 'high' then 3 when 'medium' then 2 when 'low' then 1 else 0 end`;

export type SignalSort = 'lastSeen' | 'firstSeen' | 'severity' | 'count';

export async function listSignals(ctx: Ctx, f: SignalFilter, opts: { sort?: SignalSort; limit?: number; cursor?: string | null } = {}): Promise<SiemSignalList> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(0, Number(opts.cursor ?? 0) || 0);
  const where = filterWhere(f);
  const order =
    opts.sort === 'severity'
      ? [desc(severityRank), desc(siemSignals.lastSeen)]
      : opts.sort === 'firstSeen'
        ? [desc(siemSignals.firstSeen)]
        : opts.sort === 'count'
          ? [desc(siemSignals.count), desc(siemSignals.lastSeen)]
          : [desc(siemSignals.lastSeen)];
  const [list, [total]] = await Promise.all([
    ctx.db
      .select(SUMMARY_COLUMNS)
      .from(siemSignals)
      .leftJoin(users, eq(users.id, siemSignals.assigneeId))
      .where(where)
      .orderBy(...order, desc(siemSignals.id))
      .limit(limit)
      .offset(offset),
    ctx.db.select({ n: sql<number>`count(*)::int` }).from(siemSignals).where(where),
  ]);
  const n = Number(total?.n ?? 0);
  return { signals: list.map((r) => toSummary(r as SummaryRow)), total: n, nextCursor: offset + list.length < n ? String(offset + list.length) : null };
}

export async function signalFacets(ctx: Ctx, f: SignalFilter): Promise<SiemSignalFacets> {
  const grouped = async (name: FacetName, col: SQL, label?: SQL) => {
    const res = await ctx.db.execute(sql`
      select ${col} as value, ${label ?? col} as label, count(*)::int as n
      from ${siemSignals} left join ${users} on ${users.id} = ${siemSignals.assigneeId}
      where ${filterWhere(f, name) ?? sql`true`}
      group by 1 order by 3 desc limit 50`);
    return rows<{ value: string | null; label: string | null; n: number }>(res);
  };
  const [severity, status, rule, tactic, assignee, source, entityType] = await Promise.all([
    grouped('severity', sql`${siemSignals.severity}`),
    grouped('status', sql`${siemSignals.status}`),
    grouped('rule', sql`${siemSignals.ruleId}::text`, sql`max(${siemSignals.ruleName})`),
    grouped('tactic', sql`${siemSignals.tactic}`),
    grouped('assignee', sql`coalesce(${siemSignals.assigneeId}::text, 'none')`, sql`max(coalesce(${users.name}, 'Unassigned'))`),
    grouped('source', sql`${siemSignals.source}`),
    ctx.db
      .execute(
        sql`
      select ${siemSignalEntities.type} as value, count(distinct ${siemSignalEntities.signalId})::int as n
      from ${siemSignalEntities} join ${siemSignals} on ${siemSignals.id} = ${siemSignalEntities.signalId}
      where ${filterWhere(f, 'entityType') ?? sql`true`}
      group by 1 order by 2 desc`,
      )
      .then((r) => rows<{ value: string; n: number }>(r)),
  ]);
  const fix = <T extends { value: string | null; n: number }>(list: T[], label: (r: T) => string) =>
    list.filter((r) => r.value !== null && r.value !== '').map((r) => ({ value: r.value!, label: label(r), count: Number(r.n) }));
  const bySeverity = new Map(severity.map((r) => [r.value, Number(r.n)]));
  return {
    severity: [...SIEM_SEVERITIES].reverse().map((s) => ({ value: s, label: s[0]!.toUpperCase() + s.slice(1), count: bySeverity.get(s) ?? 0 })),
    status: (['open', 'under_review', 'archived'] as const).map((s) => ({ value: s, label: SIGNAL_STATUS_LABELS[s], count: Number(status.find((r) => r.value === s)?.n ?? 0) })),
    rule: fix(rule, (r) => r.label ?? r.value ?? ''),
    tactic: fix(tactic, (r) => MITRE_TACTIC_NAMES[r.value!] ?? r.value!),
    entityType: fix(entityType, (r) => ENTITY_TYPE_LABELS[r.value as keyof typeof ENTITY_TYPE_LABELS] ?? r.value!),
    assignee: fix(assignee, (r) => r.label ?? r.value ?? ''),
    source: fix(source, (r) => r.value!),
  } satisfies Record<FacetName, SiemFacetValue[]>;
}

export async function signalHistogram(ctx: Ctx, f: SignalFilter, requestedStep?: number): Promise<SiemHistogram> {
  const step = pickStep({ from: f.from, to: f.to }, requestedStep, 60);
  const start = sql`greatest(${siemSignals.firstSeen}, ${new Date(f.from)})`;
  const res = await ctx.db.execute(sql`
    select (extract(epoch from date_bin(${step}::float8 * interval '1 millisecond', ${start}, timestamptz 'epoch')) * 1000)::float8 as t,
      ${siemSignals.severity} as severity, count(*)::int as n
    from ${siemSignals}
    where ${filterWhere(f) ?? sql`true`}
    group by 1, 2`);
  const buckets = new Map<number, Record<SiemSeverity, number>>();
  const first = Math.floor(f.from / step) * step;
  for (let t = first; t < f.to; t += step) buckets.set(t, { info: 0, low: 0, medium: 0, high: 0, critical: 0 });
  for (const r of rows<{ t: number; severity: SiemSeverity; n: number }>(res)) {
    const t = Number(r.t);
    const b = buckets.get(t) ?? { info: 0, low: 0, medium: 0, high: 0, critical: 0 };
    if (r.severity in b) b[r.severity] += Number(r.n);
    buckets.set(t, b);
  }
  return {
    step,
    buckets: [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, counts]) => ({ t, counts })),
  };
}

/** The search that shows a signal's logs in the log explorer. */
export function signalLogsQuery(def: SiemRuleDefinition | null, sig: Pick<SiemSignalSummary, 'groupValues'> & { facts: Record<string, string | number> }): string | null {
  if (!def) return null;
  if (def.type === 'threat_intel') {
    const field = String(sig.facts.field ?? '');
    const value = String(sig.facts.value ?? sig.groupValues.indicator ?? '');
    return field && value ? formatSearchTerm(field, value) : null;
  }
  const queries = ruleQueries(def);
  const base = def.type === 'sequence' ? queries.map((q) => `(${q.query})`).join(' OR ') : (queries[0]?.query ?? '*');
  const terms = Object.entries(sig.groupValues)
    .filter(([field, v]) => v !== '' && field !== 'indicator')
    .map(([field, v]) => formatSearchTerm(field, v));
  const parts = [base.trim() && base.trim() !== '*' ? (terms.length && /\bOR\b/.test(base) ? `(${base})` : base) : '', ...terms].filter(Boolean);
  return parts.join(' ') || '*';
}

export async function getSignal(ctx: Ctx, id: string): Promise<SiemSignalDetail> {
  const [row] = await ctx.db.select({ ...SUMMARY_COLUMNS, samples: siemSignals.samples, facts: siemSignals.facts }).from(siemSignals).leftJoin(users, eq(users.id, siemSignals.assigneeId)).where(eq(siemSignals.id, id));
  if (!row) throw notFound('Signal');
  const summary = toSummary(row as unknown as SummaryRow);
  const [events, rule, related] = await Promise.all([
    ctx.db
      .select({ id: siemSignalEvents.id, kind: siemSignalEvents.kind, at: siemSignalEvents.createdAt, text: siemSignalEvents.text, meta: siemSignalEvents.meta, userId: users.id, userName: users.name })
      .from(siemSignalEvents)
      .leftJoin(users, eq(users.id, siemSignalEvents.userId))
      .where(eq(siemSignalEvents.signalId, id))
      .orderBy(desc(siemSignalEvents.id))
      .limit(200),
    summary.ruleId ? ctx.db.select().from(siemRules).where(eq(siemRules.id, summary.ruleId)).then((r) => r[0] ?? null) : Promise.resolve(null),
    relatedSignals(ctx, id, summary.entities),
  ]);
  const intelValues = summary.entities.filter((e) => e.type === 'ip' || e.type === 'resource' || e.type === 'host').map((e) => e.value);
  const intel = await lookupIntel(ctx, intelValues).catch(() => []);
  const facts = (row.facts ?? {}) as Record<string, string | number>;
  return {
    ...summary,
    samples: (row.samples ?? []) as unknown as LogEntry[],
    facts,
    events: events.map((e) => ({
      id: String(e.id),
      kind: e.kind as SiemSignalEvent['kind'],
      at: e.at.toISOString(),
      user: e.userId ? { id: e.userId, name: e.userName ?? '' } : null,
      text: e.text,
      meta: e.meta ?? {},
    })),
    rule: rule
      ? {
          id: rule.id,
          name: rule.name,
          type: rule.type as SiemRuleType,
          description: rule.description,
          triage: rule.triage,
          enabled: rule.enabled,
          severity: rule.severity as SiemSeverity,
        }
      : null,
    related,
    intel,
    logsQuery: signalLogsQuery(rule ? (rule.definition as unknown as SiemRuleDefinition) : null, { groupValues: summary.groupValues, facts }),
  };
}

async function relatedSignals(ctx: Ctx, id: string, entities: SiemEntity[]): Promise<SiemSignalSummary[]> {
  const ents = entities.filter((e) => e.type !== 'service').slice(0, 10);
  if (!ents.length) return [];
  const match = or(...ents.map((e) => and(eq(siemSignalEntities.type, e.type), eq(siemSignalEntities.value, e.value))));
  const list = await ctx.db
    .select(SUMMARY_COLUMNS)
    .from(siemSignals)
    .leftJoin(users, eq(users.id, siemSignals.assigneeId))
    .where(and(ne(siemSignals.id, id), gte(siemSignals.lastSeen, new Date(Date.now() - 30 * 86_400_000)), entityExists(match!)))
    .orderBy(desc(siemSignals.lastSeen))
    .limit(10);
  return list.map((r) => toSummary(r as SummaryRow));
}

/** Deletes signals last seen before the retention period. */
export async function pruneSignals(ctx: Ctx, retentionDays: number): Promise<number> {
  const res = await ctx.db
    .delete(siemSignals)
    .where(lte(siemSignals.lastSeen, new Date(Date.now() - retentionDays * 86_400_000)))
    .returning({ id: siemSignals.id });
  return res.length;
}
