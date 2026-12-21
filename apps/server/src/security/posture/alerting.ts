// Paging and notifications for posture findings, resolving pages when findings go away, config
// change events and the daily digest.
//
// After each scan, open unmuted findings that were never alerted on are processed once: findings at
// or above the page threshold page the owning service (resource `service` tag → service catalog →
// on-call service, then the account's service, then the default service); the others at or above the
// notify threshold, and pages without a service, are summarized in one notice to the configured
// channels. Pages resolve themselves when the finding is fixed, muted, its resource deleted or its
// rule disabled.
import { and, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { postureAccounts, postureFindingEvents, postureFindings, postureResources, postureSettings, postureTrend, serviceDefinitions, services } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { sha256 } from '../../lib/crypto';
import { errorMessage } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import type { Severity } from '../../shared/types';
import {
  POSTURE_SEVERITIES,
  PROVIDER_LABELS,
  SEVERITY_RANK,
  atLeast,
  maxSeverity,
  resourceTypeLabel,
  type PostureDiffEntry,
  type PostureProvider,
  type PostureSeverity,
} from '../../shared/posture';
import { recordChangeEvents } from '../../telemetry/intake/changes';
import type { Catalog } from './rules';
import { loadSettingsRow, type SettingsRow } from './settings';
import { utcDay } from './util';

export const ALERT_SEVERITY: Record<PostureSeverity, Severity> = { critical: 'critical', high: 'high', medium: 'warning', low: 'warning', info: 'info' };

/** Dedup key of the alert a finding raises (stable across scans; at most 255 characters). */
export function findingDedupKey(ruleId: string, providerResourceId: string): string {
  const key = `cspm:${ruleId}:${providerResourceId}`;
  return key.length <= 255 ? key : `cspm:${ruleId}:${sha256(providerResourceId).slice(0, 40)}`;
}

const asSeverity = (s: string): PostureSeverity => ((POSTURE_SEVERITIES as readonly string[]).includes(s) ? (s as PostureSeverity) : 'medium');

export interface ServiceRef {
  id: string;
  name: string;
}

export type ServiceResolver = (serviceTag: string | null, accountServiceId: string | null) => ServiceRef | null;

/** Resolves the on-call service for a finding: resource service tag, account service, default service. */
export async function serviceResolver(ctx: Ctx, defaultServiceId: string | null): Promise<ServiceResolver> {
  const [all, defs] = await Promise.all([
    ctx.db.select({ id: services.id, name: services.name }).from(services),
    ctx.db.select({ service: serviceDefinitions.service, oncallServiceId: serviceDefinitions.oncallServiceId }).from(serviceDefinitions),
  ]);
  const byId = new Map(all.map((s) => [s.id, s]));
  const byName = new Map(all.map((s) => [s.name.trim().toLowerCase(), s]));
  const byDef = new Map(defs.filter((d) => d.oncallServiceId && byId.has(d.oncallServiceId)).map((d) => [d.service.trim().toLowerCase(), byId.get(d.oncallServiceId!)!]));
  return (tag, accountServiceId) => {
    const key = tag?.trim().toLowerCase();
    if (key) {
      const hit = byDef.get(key) ?? byName.get(key);
      if (hit) return hit;
    }
    if (accountServiceId && byId.has(accountServiceId)) return byId.get(accountServiceId)!;
    if (defaultServiceId && byId.has(defaultServiceId)) return byId.get(defaultServiceId)!;
    return null;
  };
}

export interface AlertTarget {
  findingId: string;
  ruleId: string;
  providerResourceId: string;
  alertKind: string | null;
  alertServiceId: string | null;
}

/** Resolves the pages raised for findings that are no longer open. */
export async function resolveFindingAlerts(ctx: Ctx, list: AlertTarget[]): Promise<number> {
  let resolved = 0;
  for (const f of list) {
    if (f.alertKind !== 'page' || !f.alertServiceId) continue;
    try {
      resolved += await resolveServiceAlerts(ctx, f.alertServiceId, findingDedupKey(f.ruleId, f.providerResourceId), 'cspm');
    } catch (err) {
      ctx.log.warn(`cspm: resolving the alert of finding ${f.findingId} failed: ${errorMessage(err)}`);
    }
  }
  return resolved;
}

/** Alert targets (with provider resource ids) of the given findings. */
export async function alertTargets(ctx: Ctx, findingIds: string[]): Promise<AlertTarget[]> {
  if (!findingIds.length) return [];
  const out: AlertTarget[] = [];
  for (let i = 0; i < findingIds.length; i += 500) {
    const chunk = findingIds.slice(i, i + 500);
    const list = await ctx.db
      .select({
        findingId: postureFindings.id,
        ruleId: postureFindings.ruleId,
        providerResourceId: postureResources.resourceId,
        alertKind: postureFindings.alertKind,
        alertServiceId: postureFindings.alertServiceId,
      })
      .from(postureFindings)
      .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
      .where(and(inArray(postureFindings.id, chunk), eq(postureFindings.alertKind, 'page')));
    out.push(...list);
  }
  return out;
}

const findingUrl = (id: string) => `/cloud-security/findings/${id}`;

export interface AlertOutcome {
  paged: number;
  notified: number;
  errors: string[];
}

/** Pages and notifies for the new open findings of an account (or of every account). */
export async function alertNewFindings(ctx: Ctx, catalog: Catalog, accountId: string | null, settingsRow?: SettingsRow): Promise<AlertOutcome> {
  const settings = settingsRow ?? (await loadSettingsRow(ctx));
  const outcome: AlertOutcome = { paged: 0, notified: 0, errors: [] };
  const pageMin = settings.pageMinSeverity as PostureSeverity | 'off';
  const notifyMin = settings.notifyMinSeverity as PostureSeverity | 'off';
  const thresholds = [pageMin, notifyMin].filter((s): s is PostureSeverity => s !== 'off' && s in SEVERITY_RANK);
  if (!thresholds.length) return outcome;
  const min = thresholds.reduce((a, b) => (SEVERITY_RANK[a] <= SEVERITY_RANK[b] ? a : b));
  const severities = POSTURE_SEVERITIES.filter((s) => SEVERITY_RANK[s] >= SEVERITY_RANK[min]);

  const pending = await ctx.db
    .select({
      id: postureFindings.id,
      ruleId: postureFindings.ruleId,
      severity: postureFindings.severity,
      message: postureFindings.message,
      service: postureFindings.service,
      riskScore: postureFindings.riskScore,
      evidence: postureFindings.evidence,
      providerResourceId: postureResources.resourceId,
      resourceName: postureResources.name,
      resourceType: postureResources.type,
      region: postureResources.region,
      accountId: postureAccounts.id,
      accountName: postureAccounts.name,
      accountServiceId: postureAccounts.serviceId,
      provider: postureAccounts.provider,
    })
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
    .where(
      and(
        accountId ? eq(postureFindings.accountId, accountId) : undefined,
        eq(postureFindings.status, 'fail'),
        isNull(postureFindings.resolvedAt),
        isNull(postureFindings.mutedAt),
        isNull(postureFindings.alertedAt),
        isNull(postureResources.deletedAt),
        eq(postureAccounts.enabled, true),
        inArray(postureFindings.severity, severities),
      ),
    );
  const candidates = pending
    .filter((f) => catalog.byId.get(f.ruleId)?.enabled !== false)
    .sort((a, b) => b.riskScore - a.riskScore || SEVERITY_RANK[asSeverity(b.severity)] - SEVERITY_RANK[asSeverity(a.severity)]);
  if (!candidates.length) return outcome;

  const resolve = await serviceResolver(ctx, settings.defaultServiceId);
  const now = new Date();
  const decided: Array<{ id: string; kind: 'page' | 'notify' | null; serviceId: string | null }> = [];
  const events: Array<typeof postureFindingEvents.$inferInsert> = [];
  const notices: typeof candidates = [];
  const channelIds = settings.channelIds ?? [];

  for (const f of candidates) {
    const severity = asSeverity(f.severity);
    const rule = catalog.byId.get(f.ruleId);
    const title = rule?.title ?? f.ruleId;
    if (atLeast(severity, pageMin)) {
      const svc = resolve(f.service, f.accountServiceId);
      if (svc) {
        try {
          const evidence = (f.evidence ?? [])
            .slice(0, 5)
            .map((e) => `- ${e.path}: ${JSON.stringify(e.actual)}${e.expected ? ` (expected ${e.expected})` : ''}`)
            .join('\n');
          await createAlert(
            ctx,
            {
              serviceId: svc.id,
              summary: `[CSPM] ${title}: ${f.resourceName}`.slice(0, 500),
              details: [
                f.message ?? title,
                '',
                `Resource: ${f.resourceName} (${resourceTypeLabel(f.resourceType)}${f.region ? `, ${f.region}` : ''})`,
                `Account: ${f.accountName} (${PROVIDER_LABELS[f.provider as PostureProvider] ?? f.provider})`,
                `Severity: ${severity}, risk score ${f.riskScore}`,
                evidence ? `\nEvidence:\n${evidence}` : '',
                rule?.remediation.console ? `\nRemediation: ${rule.remediation.console}` : '',
                `\n${ctx.config.baseUrl.replace(/\/$/, '')}${findingUrl(f.id)}`,
              ]
                .filter((l) => l !== '')
                .join('\n'),
              severity: ALERT_SEVERITY[severity],
              source: 'cspm',
              dedupKey: findingDedupKey(f.ruleId, f.providerResourceId),
              meta: { findingId: f.id, ruleId: f.ruleId, resourceId: f.providerResourceId, accountId: f.accountId, url: findingUrl(f.id) },
            },
            { via: 'cspm', name: 'Cloud Security' },
          );
          decided.push({ id: f.id, kind: 'page', serviceId: svc.id });
          events.push({ findingId: f.id, kind: 'paged', message: `Paged ${svc.name}`, at: now });
          outcome.paged++;
          continue;
        } catch (err) {
          outcome.errors.push(`page ${f.ruleId}: ${errorMessage(err)}`);
        }
      }
    }
    if (atLeast(severity, notifyMin) && channelIds.length) {
      notices.push(f);
      decided.push({ id: f.id, kind: 'notify', serviceId: null });
    } else decided.push({ id: f.id, kind: null, serviceId: null });
  }

  if (notices.length) {
    const worst = maxSeverity(notices.map((n) => asSeverity(n.severity))) ?? 'medium';
    const accounts = [...new Set(notices.map((n) => n.accountName))];
    const lines = notices
      .slice(0, 10)
      .map((n) => `• [${n.severity.toUpperCase()}] ${catalog.byId.get(n.ruleId)?.title ?? n.ruleId}: ${n.resourceName} (${n.accountName})`);
    if (notices.length > 10) lines.push(`…and ${notices.length - 10} more`);
    const url = accountId ? `/cloud-security/findings?status=open&account=${accountId}` : '/cloud-security/findings?status=open';
    try {
      const results = await notifyChannels(
        ctx,
        channelIds,
        noticeMessage(ctx, {
          title: `${notices.length} new cloud security finding${notices.length === 1 ? '' : 's'} in ${accounts.slice(0, 3).join(', ')}${accounts.length > 3 ? '…' : ''}`,
          text: lines.join('\n'),
          url,
          state: 'triggered',
          severity: ALERT_SEVERITY[worst],
          fields: POSTURE_SEVERITIES.filter((s) => notices.some((n) => n.severity === s)).map((s) => ({
            name: s[0]!.toUpperCase() + s.slice(1),
            value: String(notices.filter((n) => n.severity === s).length),
          })),
          dedupKey: `cspm:notice:${accountId ?? 'all'}:${now.getTime()}`,
        }),
      );
      const sent = results.filter((r) => r.ok).length;
      for (const r of results) if (!r.ok && !r.skipped) outcome.errors.push(`notify ${r.name || r.channelId}: ${r.error ?? 'failed'}`);
      for (const n of notices) events.push({ findingId: n.id, kind: 'notified', message: `Notified ${sent} channel${sent === 1 ? '' : 's'}`, at: now });
      outcome.notified = notices.length;
    } catch (err) {
      outcome.errors.push(`notify: ${errorMessage(err)}`);
    }
  }

  for (const kind of ['page', 'notify', null] as const) {
    const group = decided.filter((d) => d.kind === kind);
    const byService = new Map<string | null, string[]>();
    for (const d of group) byService.set(d.serviceId, [...(byService.get(d.serviceId) ?? []), d.id]);
    for (const [serviceId, ids] of byService) {
      for (let i = 0; i < ids.length; i += 500) {
        await ctx.db
          .update(postureFindings)
          .set({ alertedAt: now, alertKind: kind, alertServiceId: serviceId })
          .where(inArray(postureFindings.id, ids.slice(i, i + 500)));
      }
    }
  }
  if (events.length) await ctx.db.insert(postureFindingEvents).values(events);
  if (outcome.errors.length) ctx.log.warn(`cspm: some alerts could not be delivered: ${outcome.errors.slice(0, 5).join('; ')}`);
  return outcome;
}

export interface ResourceChange {
  name: string;
  type: string;
  provider: PostureProvider;
  accountName: string;
  region: string | null;
  service: string | null;
  owner: string | null;
  resourceUuid: string;
  diff: PostureDiffEntry[];
  opened: string[];
  resolved: string[];
}

/** Records a config change event for every changed resource whose change opened or fixed findings. */
export async function recordPostureChanges(ctx: Ctx, changes: ResourceChange[], now: number): Promise<number> {
  const relevant = changes.filter((c) => c.opened.length || c.resolved.length);
  if (!relevant.length) return 0;
  const events = relevant.slice(0, 200).map((c) => {
    const parts = [
      c.opened.length ? `${c.opened.length} new finding${c.opened.length === 1 ? '' : 's'}` : '',
      c.resolved.length ? `${c.resolved.length} fixed` : '',
    ].filter(Boolean);
    const diff = c.diff
      .slice(0, 8)
      .map((d) => `- \`${d.path}\`: ${d.op === 'add' ? `added ${JSON.stringify(d.after)}` : d.op === 'remove' ? `removed ${JSON.stringify(d.before)}` : `${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`}`)
      .join('\n');
    const text = [
      c.opened.length ? `**New findings:** ${c.opened.join('; ')}` : '',
      c.resolved.length ? `**Fixed:** ${c.resolved.join('; ')}` : '',
      diff ? `**Changes:**\n${diff}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      timestamp: now,
      kind: 'config' as const,
      title: `${resourceTypeLabel(c.type)} ${c.name} changed: ${parts.join(', ')}`,
      text: text.slice(0, 4000),
      service: c.service,
      tags: {
        source: 'cspm',
        provider: c.provider,
        account: c.accountName,
        resource_type: c.type,
        ...(c.region ? { region: c.region } : {}),
        ...(c.owner ? { owner: c.owner } : {}),
      },
      source: 'cspm',
      url: `/cloud-security/inventory/${c.resourceUuid}`,
      alertType: c.opened.length ? ('warning' as const) : ('success' as const),
      dedupKey: `cspm:change:${c.resourceUuid}:${now}`,
    };
  });
  try {
    return await recordChangeEvents(ctx, events);
  } catch (err) {
    ctx.log.warn(`cspm: recording change events failed: ${errorMessage(err)}`);
    return 0;
  }
}

/** Sends the daily digest once per UTC day after the configured hour. Returns true when sent. */
export async function maybeSendDigest(ctx: Ctx, now = Date.now()): Promise<boolean> {
  const settings = await loadSettingsRow(ctx);
  if (!settings.digestEnabled || !settings.channelIds?.length) return false;
  const date = new Date(now);
  if (date.getUTCHours() < settings.digestHour) return false;
  const today = utcDay(now);
  const startOfDay = new Date(`${today}T00:00:00.000Z`);
  const [enabled] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(postureAccounts).where(eq(postureAccounts.enabled, true));
  if (!Number(enabled?.n)) return false;
  const claimed = await ctx.db
    .update(postureSettings)
    .set({ lastDigestAt: date })
    .where(and(eq(postureSettings.id, 'default'), or(isNull(postureSettings.lastDigestAt), lt(postureSettings.lastDigestAt, startOfDay))))
    .returning({ id: postureSettings.id });
  if (!claimed.length) return false;
  await sendDigest(ctx, settings.channelIds, now);
  return true;
}

export async function sendDigest(ctx: Ctx, channelIds: string[], now = Date.now()): Promise<void> {
  const since = new Date(now - 24 * 3600_000);
  const trend = await ctx.db.select().from(postureTrend).orderBy(sql`${postureTrend.day} desc`).limit(2);
  const today = trend[0];
  const previous = trend[1];
  const open = await ctx.db
    .select({ severity: postureFindings.severity, n: sql<number>`count(*)::int` })
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
    .where(
      and(
        eq(postureFindings.status, 'fail'),
        isNull(postureFindings.resolvedAt),
        isNull(postureFindings.mutedAt),
        isNull(postureResources.deletedAt),
        eq(postureAccounts.enabled, true),
      ),
    )
    .groupBy(postureFindings.severity);
  const counts = Object.fromEntries(open.map((o) => [o.severity, Number(o.n)])) as Record<string, number>;
  const [fresh] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(postureFindings)
    .where(and(eq(postureFindings.status, 'fail'), isNull(postureFindings.resolvedAt), gte(postureFindings.failingSince, since)));
  const [fixed] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(postureFindings)
    .where(gte(postureFindings.resolvedAt, since));
  const top = await ctx.db
    .select({ name: postureResources.name, type: postureResources.type, risk: sql<number>`max(${postureFindings.riskScore})::int`, n: sql<number>`count(*)::int` })
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .where(and(eq(postureFindings.status, 'fail'), isNull(postureFindings.resolvedAt), isNull(postureFindings.mutedAt), isNull(postureResources.deletedAt)))
    .groupBy(postureResources.id, postureResources.name, postureResources.type)
    .orderBy(sql`max(${postureFindings.riskScore}) desc`, sql`count(*) desc`)
    .limit(5);
  const score = today?.score ?? null;
  const delta = score !== null && previous?.score !== null && previous?.score !== undefined ? Math.round((score - previous.score) * 10) / 10 : null;
  const lines = [
    `Posture score: ${score === null ? 'no data' : `${score}%`}${delta ? ` (${delta > 0 ? '+' : ''}${delta} since yesterday)` : ''}`,
    `Open findings: ${POSTURE_SEVERITIES.map((s) => `${counts[s] ?? 0} ${s}`).join(', ')}`,
    `Last 24 hours: ${Number(fresh?.n ?? 0)} new, ${Number(fixed?.n ?? 0)} resolved`,
    ...(top.length ? ['Riskiest resources:', ...top.map((t) => `• ${t.name} (${resourceTypeLabel(t.type)}): ${t.n} open, risk ${t.risk}`)] : []),
  ];
  const worst = maxSeverity(POSTURE_SEVERITIES.filter((s) => (counts[s] ?? 0) > 0));
  await notifyChannels(
    ctx,
    channelIds,
    noticeMessage(ctx, {
      title: 'Cloud security daily digest',
      text: lines.join('\n'),
      url: '/cloud-security',
      state: 'reminder',
      severity: worst ? ALERT_SEVERITY[worst] : 'info',
      fields: [
        { name: 'Score', value: score === null ? '—' : `${score}%` },
        { name: 'Critical', value: String(counts.critical ?? 0) },
        { name: 'High', value: String(counts.high ?? 0) },
      ],
      dedupKey: `cspm:digest:${utcDay(now)}`,
    }),
  );
}
