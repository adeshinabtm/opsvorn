import type { alerts, monitors, services } from '../db/schema';
import { signToken } from '../lib/crypto';
import { alertSourceLabel } from '../shared/alertsource';
import { describeMonitorCondition } from '../shared/monitorquery';
import { protocolTarget } from '../shared/protocols';
import type { Severity } from '../shared/types';
import type { MessageState, OutMessage } from './messages';

type Alert = typeof alerts.$inferSelect;
type Service = Pick<typeof services.$inferSelect, 'id' | 'name'>;
type Monitor = typeof monitors.$inferSelect;

export interface BuildOpts {
  baseUrl: string;
  secret: string;
  /** Recipient user, recorded as the actor when they use the action links. */
  userId?: string | null;
}

export type ActionKind = 'ack' | 'resolve' | 'escalate';

export interface ActionToken {
  a: ActionKind;
  id: number;
  u: string | null;
  exp: number;
}

const WEEK = 7 * 86400;

export function actionUrl(opts: BuildOpts, action: ActionKind, alertId: number): string {
  const token = signToken({ a: action, id: alertId, u: opts.userId ?? null, exp: Math.floor(Date.now() / 1000) + WEEK }, opts.secret);
  return `${opts.baseUrl}/api/v1/actions/${token}`;
}

export function voiceActionUrl(opts: BuildOpts, alertIds: number[]): string {
  const token = signToken({ a: 'voice', ids: alertIds, u: opts.userId ?? null, exp: Math.floor(Date.now() / 1000) + 86400 }, opts.secret);
  return `${opts.baseUrl}/api/v1/twilio/voice?token=${encodeURIComponent(token)}`;
}

const sev = (s: string): Severity => (['critical', 'high', 'warning', 'info'].includes(s) ? (s as Severity) : 'critical');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function monitorTarget(m: Pick<Monitor, 'type' | 'config'>): string {
  const c = m.config as Record<string, any>;
  switch (m.type) {
    case 'http':
      return String(c.url ?? '');
    case 'tcp':
      return `${c.host}:${c.port}`;
    case 'dns':
      return `${c.hostname} (${c.recordType})`;
    case 'ping':
      return String(c.host ?? '');
    case 'tls':
      return `${c.host}:${c.port ?? 443}`;
    case 'api':
      return `${c.steps?.length ?? 0} step API check${c.steps?.[0]?.url ? ` (${c.steps[0].url})` : ''}`;
    case 'browser': {
      const goto = (c.steps as Array<{ action: string; value?: string }> | undefined)?.find((s) => s.action === 'goto');
      return goto?.value ? `Browser journey (${goto.value})` : 'Browser journey';
    }
    case 'mobile':
      return `${c.platform === 'ios' ? 'iOS' : 'Android'} app (${c.steps?.length ?? 0} steps${c.appId ? `, ${c.appId}` : ''})`;
    case 'heartbeat':
      return 'Heartbeat (push)';
    case 'composite':
      return `${c.monitors?.length ?? 0} combined monitors`;
    default:
      return protocolTarget(m.type, m.config as Record<string, unknown>) || (describeMonitorCondition(m.type, m.config) ?? '');
  }
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function alertMessage(alert: Alert, service: Service, opts: BuildOpts, extra: { monitorName?: string; reminder?: boolean } = {}): OutMessage {
  const meta = alert.meta as Record<string, any>;
  const fields = [
    { name: 'Service', value: service.name },
    { name: 'Severity', value: alert.severity },
    { name: 'Source', value: alertSourceLabel(alert.source) },
  ];
  if (extra.monitorName) fields.push({ name: 'Monitor', value: extra.monitorName });
  if (meta?.runbookUrl) fields.push({ name: 'Runbook', value: String(meta.runbookUrl) });
  if (alert.dedupCount > 0) fields.push({ name: 'Duplicates', value: String(alert.dedupCount) });
  return {
    kind: 'alert',
    state: extra.reminder ? 'reminder' : 'triggered',
    title: `[Opsvorn] Alert #${alert.id}: ${clip(alert.summary, 180)}`,
    text: clip(alert.details || alert.summary, 1500),
    shortText: clip(`Opsvorn #${alert.id}: ${alert.summary} [${service.name}]`, 160),
    replyHint: `Reply ${alert.id}a to ack, ${alert.id}c to close`,
    severity: sev(alert.severity),
    url: `${opts.baseUrl}/alerts/${alert.id}`,
    ackUrl: actionUrl(opts, 'ack', alert.id),
    resolveUrl: actionUrl(opts, 'resolve', alert.id),
    escalateUrl: actionUrl(opts, 'escalate', alert.id),
    alertId: alert.id,
    dedupKey: alert.dedupKey,
    monitorId: alert.monitorId ?? undefined,
    fields,
    data: { alert: publicAlert(alert), service },
  };
}

export function bundleMessage(list: Array<{ alert: Alert; service: Service }>, opts: BuildOpts): OutMessage {
  const ids = list.map((x) => x.alert.id);
  const top = [...list].sort((a, b) => sevRank(a.alert.severity) - sevRank(b.alert.severity))[0]!;
  return {
    kind: 'alert_bundle',
    state: 'triggered',
    title: `[Opsvorn] ${list.length} alerts need attention`,
    text: list.map(({ alert, service }) => `#${alert.id} ${clip(alert.summary, 120)} (${service.name})`).join('\n'),
    shortText: clip(`Opsvorn: ${list.length} alerts: ${list.map(({ alert }) => `#${alert.id} ${alert.summary}`).join('; ')}`, 300),
    replyHint: `Reply e.g. ${ids[0]}a to ack or ${ids[0]}c to close`,
    severity: sev(top.alert.severity),
    url: `${opts.baseUrl}/alerts`,
    alertIds: ids,
    fields: [],
    data: { alerts: list.map(({ alert, service }) => ({ ...publicAlert(alert), service })) },
  };
}

export function alertStatusMessage(
  alert: Alert,
  service: Service,
  state: 'acknowledged' | 'resolved',
  actor: string,
  opts: BuildOpts,
): OutMessage {
  const verb = state === 'acknowledged' ? 'acknowledged' : 'resolved';
  return {
    kind: 'alert_status',
    state,
    title: `[Opsvorn] Alert #${alert.id} ${verb}: ${clip(alert.summary, 160)}`,
    text: `${clip(alert.summary, 500)} was ${verb} by ${actor}.`,
    shortText: clip(`Opsvorn #${alert.id} ${verb.toUpperCase()} by ${actor}: ${alert.summary}`, 160),
    severity: sev(alert.severity),
    url: `${opts.baseUrl}/alerts/${alert.id}`,
    resolveUrl: state === 'acknowledged' ? actionUrl(opts, 'resolve', alert.id) : undefined,
    alertId: alert.id,
    dedupKey: alert.dedupKey,
    monitorId: alert.monitorId ?? undefined,
    fields: [
      { name: 'Service', value: service.name },
      { name: state === 'acknowledged' ? 'Acknowledged by' : 'Resolved by', value: actor },
    ],
    data: { alert: publicAlert(alert), service },
  };
}

export function monitorMessage(
  m: Monitor,
  state: Extract<MessageState, 'down' | 'up' | 'degraded' | 'reminder'>,
  message: string,
  opts: BuildOpts,
  downSince?: Date | null,
): OutMessage {
  const label = { down: 'is DOWN', up: 'is back UP', degraded: 'is DEGRADED', reminder: 'is still DOWN' }[state];
  const fields = [
    { name: 'Type', value: m.type },
    { name: 'Target', value: monitorTarget(m) || '-' },
  ];
  if (state === 'up' && downSince) fields.push({ name: 'Downtime', value: formatDuration(Date.now() - downSince.getTime()) });
  if (state === 'reminder' && downSince) fields.push({ name: 'Down for', value: formatDuration(Date.now() - downSince.getTime()) });
  if (m.runbookUrl) fields.push({ name: 'Runbook', value: m.runbookUrl });
  return {
    kind: 'monitor_status',
    state,
    title: `[Opsvorn] ${m.name} ${label}`,
    text: clip(message || label, 1500),
    shortText: clip(`Opsvorn: ${m.name} ${label}. ${message}`, 160),
    severity: state === 'up' ? 'info' : state === 'degraded' ? 'warning' : sev(m.severity),
    url: `${opts.baseUrl}/monitors/${m.id}`,
    monitorId: m.id,
    fields,
    data: { monitor: { id: m.id, name: m.name, type: m.type, target: monitorTarget(m), tags: m.tags }, message },
  };
}

export function testMessage(opts: BuildOpts): OutMessage {
  return {
    kind: 'test',
    state: 'test',
    title: '[Opsvorn] Test notification',
    text: 'If you can read this, this destination is configured correctly.',
    shortText: 'Opsvorn test notification: this destination works.',
    severity: 'info',
    url: opts.baseUrl,
    fields: [{ name: 'Sent at', value: new Date().toISOString() }],
  };
}

function sevRank(s: string): number {
  return { critical: 0, high: 1, warning: 2, info: 3 }[s] ?? 4;
}

function publicAlert(a: Alert) {
  return {
    id: a.id,
    summary: a.summary,
    details: a.details,
    status: a.status,
    severity: a.severity,
    source: a.source,
    dedupKey: a.dedupKey,
    serviceId: a.serviceId,
    monitorId: a.monitorId,
    createdAt: a.createdAt,
  };
}
