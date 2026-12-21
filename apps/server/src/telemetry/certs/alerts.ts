// Paging and notices for certificates and domains. Expiry and trust problems page through the
// endpoint's service; unexpected changes and CT findings go to notice channels without paging.
import { and, eq, ne } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { alerts, certDomains, certEndpoints, services } from '../../db/schema';
import { addAlertLog } from '../../engine/alert-log';
import { createAlert, escalateAlert, resolveServiceAlerts, type Actor } from '../../engine/alerts';
import { noticeMessage, notifyChannels } from '../../notify/send';
import type { MessageState } from '../../notify/messages';
import { errorMessage } from '../../lib/util';
import { DAY_MS, GRADE_RANK, domainStatusProblem, expiryLevel, expirySeverity, type CertChangeKind, type CertSettings } from '../../shared/certs';
import type { Severity } from '../../shared/types';
import { recordChangeEvents, type ChangeEventInput } from '../intake/changes';
import { domainAlertKey, endpointAlertKey, endpointName, type ChangeRow, type DomainRow, type EndpointCore } from './store';

export const CERTS_ACTOR: Actor = { via: 'certificates', name: 'Opsvorn Certificates' };
const SOURCE = 'certificates';
const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, high: 2, critical: 3 };
const day = (d: Date | number) => new Date(d).toISOString().slice(0, 10);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

function link(ctx: Ctx, path: string): string {
  return `${ctx.config.baseUrl.replace(/\/$/, '')}${path}`;
}

interface RaiseInput {
  serviceId: string;
  dedupKey: string;
  summary: string;
  details: string;
  severity: Severity;
  meta: Record<string, unknown>;
}

/** Opens an alert, or updates the open one; a higher severity re-pages an acknowledged alert. */
export async function raiseAlert(ctx: Ctx, input: RaiseInput): Promise<{ id: number; created: boolean; raised: boolean }> {
  const [open] = await ctx.db
    .select()
    .from(alerts)
    .where(and(eq(alerts.serviceId, input.serviceId), eq(alerts.dedupKey, input.dedupKey), ne(alerts.status, 'resolved')));
  if (!open) {
    const { alert, created } = await createAlert(
      ctx,
      { serviceId: input.serviceId, summary: input.summary, details: input.details, severity: input.severity, source: SOURCE, dedupKey: input.dedupKey, meta: input.meta },
      CERTS_ACTOR,
    );
    return { id: alert.id, created, raised: false };
  }
  const higher = SEVERITY_RANK[input.severity] > (SEVERITY_RANK[open.severity as Severity] ?? 0);
  if (!higher && open.summary === input.summary) return { id: open.id, created: false, raised: false };
  const now = new Date();
  await ctx.db
    .update(alerts)
    .set({ summary: input.summary, details: input.details, ...(higher ? { severity: input.severity } : {}), meta: { ...open.meta, ...input.meta }, lastEventAt: now, updatedAt: now })
    .where(eq(alerts.id, open.id));
  await addAlertLog(ctx.db, open.id, higher ? 'severity_raised' : 'updated', higher ? `Severity raised to ${input.severity}: ${input.summary}` : `Updated: ${input.summary}`, null, { source: SOURCE });
  if (higher && open.status === 'acknowledged') await escalateAlert(ctx, open.id, CERTS_ACTOR);
  return { id: open.id, created: false, raised: higher };
}

/** Existing service ids, loaded once per evaluation pass. */
export async function serviceIdSet(ctx: Ctx): Promise<Set<string>> {
  return new Set((await ctx.db.select({ id: services.id }).from(services)).map((s) => s.id));
}

/** The service alerts are raised on: the endpoint's, else the default; null when neither exists. */
async function targetService(ctx: Ctx, serviceId: string | null, settings: CertSettings, known?: Set<string>): Promise<string | null> {
  const id = serviceId ?? settings.defaultServiceId;
  if (!id) return null;
  if (known) return known.has(id) ? id : null;
  const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, id));
  return svc ? id : null;
}

export interface SyncOptions {
  now?: number;
  /** Existing service ids (skips a lookup per row). */
  services?: Set<string>;
}

const TRUST_SEVERITY: Record<string, Severity> = { 'Intermediate certificate missing': 'high' };

function expirySummary(what: string, notAfter: Date, now: number): string {
  const left = (notAfter.getTime() - now) / DAY_MS;
  if (left <= 0) return `${what} has expired`;
  if (left < 1) return `${what} expires in ${plural(Math.max(1, Math.round(left * 24)), 'hour')}`;
  return `${what} expires in ${plural(Math.floor(left), 'day')}`;
}

/**
 * Brings the endpoint's expiry and policy alerts in line with its latest state: raises, escalates
 * (deeper threshold), moves (service changed) or resolves them. Returns the updated row.
 */
export async function syncEndpointAlerts<T extends EndpointCore>(ctx: Ctx, row: T, settings: CertSettings, opts: SyncOptions = {}): Promise<T> {
  const now = opts.now ?? Date.now();
  const target = row.enabled ? await targetService(ctx, row.serviceId, settings, opts.services) : null;
  const expiryKey = endpointAlertKey(row, 'expiry');
  const policyKey = endpointAlertKey(row, 'policy');
  let alerted = row.expiryLevel;
  let violation = row.policyViolation;
  let alertService = row.alertServiceId;
  if (alertService && alertService !== target) {
    await resolveServiceAlerts(ctx, alertService, expiryKey, SOURCE);
    await resolveServiceAlerts(ctx, alertService, policyKey, SOURCE);
    alerted = null;
    violation = null;
    alertService = null;
  }
  const name = endpointName(row);
  const meta = { certEndpointId: row.id, host: row.host, port: row.port, url: link(ctx, `/certificates/${row.id}`) };

  // Expiry: one alert per endpoint, raised again (and escalated) as deeper thresholds are crossed.
  const level = target && row.notAfter ? expiryLevel(row.notAfter.getTime(), settings.thresholds, now) : null;
  if (level === null) {
    if (alerted !== null && alertService) await resolveServiceAlerts(ctx, alertService, expiryKey, SOURCE);
    alerted = null;
  } else if (alerted === null || level < alerted) {
    const expired = level === 0;
    await raiseAlert(ctx, {
      serviceId: target!,
      dedupKey: expiryKey,
      summary: expirySummary(`TLS certificate for ${name}`, row.notAfter!, now),
      details: [
        `${row.subject ?? row.host} (serial ${row.serial ?? '?'}) issued by ${row.issuer ?? 'an unknown CA'} ${expired ? 'expired' : 'expires'} on ${day(row.notAfter!)}.`,
        expired ? 'Clients reject the endpoint until a new certificate is deployed.' : 'Renew the certificate and deploy it to every server behind this endpoint.',
        `Opsvorn rescans every ${plural(settings.scanIntervalMinutes, 'minute')} and resolves this alert once a certificate valid for more than ${plural(Math.max(...settings.thresholds), 'day')} is served.`,
        meta.url,
      ].join('\n\n'),
      severity: expirySeverity(level, settings.thresholds),
      meta: { ...meta, notAfter: row.notAfter!.toISOString(), level },
    });
    alerted = level;
    alertService = target;
  }

  // Policy: trust failures (and a minimum grade) page; nothing changes while the endpoint is unreachable.
  if (row.lastScanAt && row.fingerprint && row.consecutiveFailures === 0) {
    let next: string | null = null;
    let severity: Severity = 'critical';
    if (settings.pageOnTrustFailure && row.trustProblem) {
      next = row.trustProblem;
      severity = TRUST_SEVERITY[next] ?? 'critical';
    } else if (settings.minGrade && row.grade && row.grade in GRADE_RANK && GRADE_RANK[row.grade as keyof typeof GRADE_RANK] < GRADE_RANK[settings.minGrade]) {
      next = `grade ${row.grade} is below the required ${settings.minGrade}`;
      severity = 'warning';
    }
    if (next && target) {
      if (next !== violation || alertService !== target) {
        await raiseAlert(ctx, {
          serviceId: target,
          dedupKey: policyKey,
          summary: `TLS certificate for ${name}: ${next}`,
          details: [
            `${row.subject ?? row.host} issued by ${row.issuer ?? 'an unknown CA'}.`,
            (row.issues ?? []).length ? `Findings: ${(row.issues ?? []).join('; ')}.` : '',
            'Opsvorn resolves this alert when a scan finds the problem fixed.',
            meta.url,
          ]
            .filter(Boolean)
            .join('\n\n'),
          severity,
          meta: { ...meta, problem: next },
        });
      }
      violation = next;
      alertService = target;
    } else if (!next && violation) {
      if (alertService) await resolveServiceAlerts(ctx, alertService, policyKey, SOURCE);
      violation = null;
    } else if (!target) {
      violation = null;
    }
  }

  if (alerted === null && violation === null) alertService = null;
  if (alerted === row.expiryLevel && violation === row.policyViolation && alertService === row.alertServiceId) return row;
  await ctx.db.update(certEndpoints).set({ expiryLevel: alerted, policyViolation: violation, alertServiceId: alertService }).where(eq(certEndpoints.id, row.id));
  return { ...row, expiryLevel: alerted, policyViolation: violation, alertServiceId: alertService };
}

/** Resolves every open alert of an endpoint (deleted, disabled, or moved off a service). */
export async function resolveEndpointAlerts(ctx: Ctx, row: EndpointCore): Promise<void> {
  if (!row.alertServiceId) return;
  await resolveServiceAlerts(ctx, row.alertServiceId, endpointAlertKey(row, 'expiry'), SOURCE);
  await resolveServiceAlerts(ctx, row.alertServiceId, endpointAlertKey(row, 'policy'), SOURCE);
}

// ---------------------------------------------------------------------------------------------
// Domains

export async function syncDomainAlerts(ctx: Ctx, d: DomainRow, settings: CertSettings, opts: SyncOptions = {}): Promise<DomainRow> {
  const now = opts.now ?? Date.now();
  const target = await targetService(ctx, d.serviceId, settings, opts.services);
  const expiryKey = domainAlertKey(d.domain, 'expiry');
  const statusKey = domainAlertKey(d.domain, 'status');
  let alerted = d.expiryLevel;
  let statusAlert = d.statusAlert;
  let alertService = d.alertServiceId;
  if (alertService && alertService !== target) {
    await resolveServiceAlerts(ctx, alertService, expiryKey, SOURCE);
    await resolveServiceAlerts(ctx, alertService, statusKey, SOURCE);
    alerted = null;
    statusAlert = null;
    alertService = null;
  }
  const meta = { certDomain: d.domain, url: link(ctx, `/certificates/domains?domain=${d.id}`) };
  const level = target && d.expiresAt ? expiryLevel(d.expiresAt.getTime(), settings.domainThresholds, now) : null;
  if (level === null) {
    if (alerted !== null && alertService) await resolveServiceAlerts(ctx, alertService, expiryKey, SOURCE);
    alerted = null;
  } else if (alerted === null || level < alerted) {
    await raiseAlert(ctx, {
      serviceId: target!,
      dedupKey: expiryKey,
      summary: expirySummary(`Domain ${d.domain}`, d.expiresAt!, now),
      details: [
        `The registration of ${d.domain}${d.registrar ? ` at ${d.registrar}` : ''} ${level === 0 ? 'expired' : 'expires'} on ${day(d.expiresAt!)}.`,
        'An expired domain takes everything on it offline: websites, APIs and email. Renew it at the registrar and turn on auto-renew.',
        meta.url,
      ].join('\n\n'),
      severity: expirySeverity(level, settings.domainThresholds),
      meta: { ...meta, expiresAt: d.expiresAt!.toISOString(), level },
    });
    alerted = level;
    alertService = target;
  }

  const problem = domainStatusProblem(d.statuses ?? []);
  if (problem && target) {
    if (problem.code !== statusAlert || alertService !== target) {
      await raiseAlert(ctx, {
        serviceId: target,
        dedupKey: statusKey,
        summary: `Domain ${d.domain} ${problem.summary}`,
        details: [`RDAP reports the status ${(d.statuses ?? []).join(', ')}.`, 'Contact the registrar immediately; the domain may be lost.', meta.url].join('\n\n'),
        severity: problem.severity,
        meta,
      });
    }
    statusAlert = problem.code;
    alertService = target;
  } else if (!problem && statusAlert) {
    if (alertService) await resolveServiceAlerts(ctx, alertService, statusKey, SOURCE);
    statusAlert = null;
  } else if (!target) {
    statusAlert = null;
  }

  if (alerted === null && statusAlert === null) alertService = null;
  if (alerted === d.expiryLevel && statusAlert === d.statusAlert && alertService === d.alertServiceId) return d;
  await ctx.db.update(certDomains).set({ expiryLevel: alerted, statusAlert, alertServiceId: alertService }).where(eq(certDomains.id, d.id));
  return { ...d, expiryLevel: alerted, statusAlert, alertServiceId: alertService };
}

export async function resolveDomainAlerts(ctx: Ctx, d: DomainRow): Promise<void> {
  if (!d.alertServiceId) return;
  await resolveServiceAlerts(ctx, d.alertServiceId, domainAlertKey(d.domain, 'expiry'), SOURCE);
  await resolveServiceAlerts(ctx, d.alertServiceId, domainAlertKey(d.domain, 'status'), SOURCE);
}

// ---------------------------------------------------------------------------------------------
// Change notices and events

const CHANGE_ALERT_TYPE: Record<CertChangeKind, ChangeEventInput['alertType']> = {
  first_seen: 'info',
  renewed: 'success',
  replaced: 'warning',
  issuer_changed: 'warning',
  key_changed: 'info',
  chain_broken: 'error',
  chain_fixed: 'success',
  grade_dropped: 'warning',
  grade_improved: 'success',
  unreachable: 'error',
  recovered: 'success',
};

function noticeState(severity: string): MessageState {
  return severity === 'critical' ? 'down' : severity === 'warning' ? 'degraded' : 'up';
}

/**
 * Publishes recorded changes: every change except first sightings goes to the change-event
 * timeline (for correlation with incidents); unexpected ones are also sent to notice channels.
 */
export async function announceChanges(ctx: Ctx, row: EndpointCore, changes: ChangeRow[], settings: CertSettings): Promise<void> {
  if (!changes.length) return;
  const name = endpointName(row);
  const url = link(ctx, `/certificates/${row.id}`);
  const [svc] = row.serviceId ? await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, row.serviceId)) : [];
  const events: ChangeEventInput[] = changes
    .filter((c) => c.kind !== 'first_seen')
    .map((c) => ({
      timestamp: c.at.getTime(),
      kind: 'config',
      title: `${name}: ${c.title}`,
      text: c.detail,
      service: svc?.name ?? null,
      tags: { source: SOURCE, host: row.host, port: String(row.port), change: c.kind },
      source: SOURCE,
      url,
      alertType: CHANGE_ALERT_TYPE[c.kind as CertChangeKind] ?? 'info',
      dedupKey: `certs:change:${c.id}`,
    }));
  try {
    await recordChangeEvents(ctx, events);
  } catch (err) {
    ctx.log.warn(`certificates: recording change events failed: ${errorMessage(err)}`);
  }
  const unexpected = changes.filter((c) => !c.expected);
  if (!settings.notifyOnChange || !settings.noticeChannelIds.length || !unexpected.length) return;
  for (const c of unexpected) {
    const msg = noticeMessage(ctx, {
      title: `Certificate change on ${name}: ${c.title}`,
      text: c.detail,
      url: `/certificates/${row.id}`,
      state: noticeState(c.severity),
      severity: c.severity === 'critical' ? 'critical' : c.severity === 'warning' ? 'warning' : 'info',
      fields: [
        { name: 'Endpoint', value: name },
        ...(row.issuer ? [{ name: 'Issuer', value: row.issuer }] : []),
        ...(row.notAfter ? [{ name: 'Valid until', value: day(row.notAfter) }] : []),
        ...(svc ? [{ name: 'Service', value: svc.name }] : []),
      ],
      data: { certEndpointId: row.id, change: c.kind },
      dedupKey: `certs:change:${c.id}`,
    });
    const results = await notifyChannels(ctx, settings.noticeChannelIds, msg);
    for (const r of results) if (!r.ok && !r.skipped) ctx.log.warn(`certificates: notice to ${r.name || r.channelId} failed: ${r.error}`);
  }
}

/** Sends a notice (no paging) to the configured channels. */
export async function sendNotice(
  ctx: Ctx,
  settings: CertSettings,
  input: { title: string; text: string; url: string; severity: 'info' | 'warning' | 'critical'; fields?: Array<{ name: string; value: string }>; dedupKey?: string; data?: Record<string, unknown> },
): Promise<void> {
  if (!settings.noticeChannelIds.length) return;
  const msg = noticeMessage(ctx, { ...input, state: noticeState(input.severity) });
  const results = await notifyChannels(ctx, settings.noticeChannelIds, msg);
  for (const r of results) if (!r.ok && !r.skipped) ctx.log.warn(`certificates: notice to ${r.name || r.channelId} failed: ${r.error}`);
}
