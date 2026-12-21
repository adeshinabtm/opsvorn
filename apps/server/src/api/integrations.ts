import { and, eq, ne, or, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { RateLimiter } from '../auth';
import { alerts, integrationKeys } from '../db/schema';
import { ackAlert, createAlert, resolveAlert, type Actor } from '../engine/alerts';
import { receiveHeartbeat, type HeartbeatKind } from '../engine/heartbeat';
import { sha256 } from '../lib/crypto';
import { HttpError } from '../lib/util';
import { handleMappedSource } from '../paging/sources';
import type { Severity } from '../shared/types';
import { ALERT_SOURCES, parseAlertSource, type AlertSource } from '../telemetry/devtools/alert-sources';
import type { Deps } from './helpers';

export type IntegrationKey = typeof integrationKeys.$inferSelect;
export type IntegrationAction = 'trigger' | 'ack' | 'resolve';
type Action = IntegrationAction;

/** A normalized inbound alert event from any integration (Events API, Alertmanager, cloud alerting, ...). */
export interface IntegrationEvent {
  action: IntegrationAction;
  dedupKey?: string | null;
  summary: string;
  details?: string;
  severity?: Severity;
  meta?: Record<string, unknown>;
}

export const str = (v: unknown, max = 10_000) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v)).slice(0, max);

export function mapSeverity(v: unknown): Severity {
  const s = String(v ?? '').toLowerCase();
  if (['critical', 'crit', 'fatal', 'emergency', 'p1', 'disaster', 'page'].includes(s)) return 'critical';
  if (['high', 'error', 'err', 'major', 'p2'].includes(s)) return 'high';
  if (['warning', 'warn', 'minor', 'average', 'p3'].includes(s)) return 'warning';
  if (['info', 'informational', 'low', 'notice', 'ok', 'p4', 'p5', 'none'].includes(s)) return 'info';
  return 'critical';
}

export function mapAction(v: unknown): Action | null {
  const s = String(v ?? 'trigger').toLowerCase();
  if (['trigger', 'firing', 'alert', 'alerting', 'open', 'problem', 'down'].includes(s)) return 'trigger';
  if (['ack', 'acknowledge', 'acknowledged'].includes(s)) return 'ack';
  if (['resolve', 'resolved', 'close', 'closed', 'ok', 'recovery', 'up'].includes(s)) return 'resolve';
  return null;
}

/** Shapes Alertmanager / Grafana unified alerting payloads into normalized events. */
function alertmanagerEvents(body: Record<string, unknown>, prefix: string) {
  const list = Array.isArray(body.alerts) ? (body.alerts as Array<Record<string, unknown>>) : [];
  return list.map((a) => {
    const labels = (a.labels ?? {}) as Record<string, string>;
    const annotations = (a.annotations ?? {}) as Record<string, string>;
    const fingerprint = str(a.fingerprint, 200) || sha256(JSON.stringify(Object.entries(labels).sort())).slice(0, 32);
    const name = labels.alertname ?? 'Alert';
    const scope = labels.instance ?? labels.job ?? labels.service ?? '';
    const summary = annotations.summary ?? annotations.title ?? `${name}${scope ? ` on ${scope}` : ''}`;
    const details = [
      annotations.description ?? annotations.message ?? '',
      Object.keys(labels).length ? `Labels:\n${Object.entries(labels).map(([k, v]) => `  ${k}=${v}`).join('\n')}` : '',
      a.generatorURL ? `Source: ${str(a.generatorURL, 2000)}` : '',
      a.dashboardURL ? `Dashboard: ${str(a.dashboardURL, 2000)}` : '',
      a.panelURL ? `Panel: ${str(a.panelURL, 2000)}` : '',
      a.silenceURL ? `Silence: ${str(a.silenceURL, 2000)}` : '',
      annotations.runbook_url ? `Runbook: ${annotations.runbook_url}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      action: (String(a.status ?? 'firing') === 'resolved' ? 'resolve' : 'trigger') as Action,
      dedupKey: `${prefix}:${fingerprint}`,
      summary,
      details,
      severity: mapSeverity(labels.severity ?? labels.priority),
      meta: { labels, annotations, startsAt: a.startsAt ?? null } as Record<string, unknown>,
    };
  });
}

/** Resolves the integration key in a webhook URL, rate limited per token. Throws 404 for unknown keys. */
export async function lookupIntegrationKey(ctx: Deps['ctx'], limiter: RateLimiter, token: string): Promise<IntegrationKey> {
  if (!token || token.length > 128) throw new HttpError(404, 'Unknown integration key');
  limiter.check(`int:${token}`);
  const [key] = await ctx.db.select().from(integrationKeys).where(eq(integrationKeys.token, token));
  if (!key) throw new HttpError(404, 'Unknown integration key');
  return key;
}

/**
 * Applies one normalized event to the key's service: trigger creates (or dedups into) an alert that pages
 * through the service's escalation policy; ack/resolve act on open alerts with the same dedup key.
 */
export async function applyIntegrationEvent(ctx: Deps['ctx'], key: IntegrationKey, source: string, ev: IntegrationEvent) {
  const actor: Actor = { via: source, name: key.name };
  if (ev.action === 'trigger') {
    if (!ev.summary.trim()) throw new HttpError(400, 'summary is required');
    const res = await createAlert(
      ctx,
      {
        serviceId: key.serviceId,
        summary: ev.summary,
        details: ev.details,
        severity: ev.severity ?? 'critical',
        source,
        dedupKey: ev.dedupKey,
        meta: { ...(ev.meta ?? {}), integrationKeyId: key.id },
      },
      actor,
    );
    return { alertId: res.alert.id, created: res.created, dedupKey: res.alert.dedupKey };
  }
  if (!ev.dedupKey) throw new HttpError(400, 'dedup key is required to acknowledge or resolve');
  // A routing rule may have moved the alert to another service: it still carries the key that created it.
  const open = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        or(eq(alerts.serviceId, key.serviceId), sql`${alerts.meta}->>'integrationKeyId' = ${key.id}`),
        eq(alerts.dedupKey, ev.dedupKey),
        ne(alerts.status, 'resolved'),
      ),
    );
  for (const a of open) {
    if (ev.action === 'ack') await ackAlert(ctx, a.id, actor);
    else await resolveAlert(ctx, a.id, actor);
  }
  return { alertId: open[0]?.id ?? null, created: false, dedupKey: ev.dedupKey, matched: open.length };
}

export async function integrationRoutes(app: FastifyInstance, { ctx }: Deps) {
  const limiter = new RateLimiter(600, 60_000);

  // Senders use many content types (form posts, text, JSON); accept them all here.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  const keyFor = (token: string) => lookupIntegrationKey(ctx, limiter, token);
  const apply = (key: IntegrationKey, source: string, ev: IntegrationEvent) => applyIntegrationEvent(ctx, key, source, ev);

  const generic = async (req: FastifyRequest) => {
    const token = (req.params as { token: string }).token;
    const key = await keyFor(token);
    const mapped = await handleMappedSource(ctx, key, req, applyIntegrationEvent);
    if (mapped) return mapped;
    const q = (req.query ?? {}) as Record<string, unknown>;
    const raw = req.body;
    const body = (raw && typeof raw === 'object' ? raw : typeof raw === 'string' && raw.trim() ? { summary: raw.trim().split('\n')[0], details: raw } : {}) as Record<string, unknown>;
    const pick = (...names: string[]) => {
      for (const n of names) {
        if (body[n] !== undefined && body[n] !== null && body[n] !== '') return body[n];
        if (q[n] !== undefined && q[n] !== '') return q[n];
      }
      return undefined;
    };
    const action = mapAction(pick('action', 'event_action', 'status', 'state'));
    if (!action) throw new HttpError(400, 'action must be trigger, acknowledge or resolve');
    return apply(key, 'generic', {
      action,
      dedupKey: str(pick('dedupKey', 'dedup_key', 'dedup', 'incident_key', 'id'), 255) || null,
      summary: str(pick('summary', 'title', 'message', 'subject'), 500),
      details: str(pick('details', 'description', 'body', 'text')),
      severity: mapSeverity(pick('severity', 'priority', 'level')),
    });
  };
  app.post('/integrations/:token/events', generic);
  app.get('/integrations/:token/events', generic);

  const alertmanagerLike = (prefix: string) => async (req: FastifyRequest) => {
    const key = await keyFor((req.params as { token: string }).token);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    let events = alertmanagerEvents(body, prefix);
    // Legacy Grafana alerting (pre-unified) payloads.
    if (!events.length && typeof body.state === 'string') {
      const id = str(body.ruleId ?? body.ruleUrl ?? body.ruleName, 200);
      events = [
        {
          action: body.state === 'ok' ? 'resolve' : 'trigger',
          dedupKey: `${prefix}:rule:${id}`,
          summary: str(body.title ?? body.ruleName, 500) || 'Grafana alert',
          details: [str(body.message), body.ruleUrl ? `Rule: ${str(body.ruleUrl, 2000)}` : ''].filter(Boolean).join('\n\n'),
          severity: 'critical',
          meta: { evalMatches: body.evalMatches ?? null, labels: {}, annotations: {}, startsAt: null },
        },
      ];
    }
    if (!events.length) throw new HttpError(400, 'No alerts in payload');
    const results = [];
    for (const ev of events.slice(0, 500)) results.push(await apply(key, prefix === 'am' ? 'alertmanager' : 'grafana', ev));
    return { ok: true, processed: results.length, results };
  };
  app.post('/integrations/:token/alertmanager', alertmanagerLike('am'));
  app.post('/integrations/:token/grafana', alertmanagerLike('grafana'));

  // Datadog, Sentry and New Relic alert webhooks (parsers in telemetry/devtools/alert-sources.ts).
  const alertSource = (source: AlertSource) => async (req: FastifyRequest) => {
    const key = await keyFor((req.params as { token: string }).token);
    const parsed = parseAlertSource(source, req.body, req.headers);
    if (!parsed.events.length) {
      if (parsed.ignored) return { ok: true, processed: 0, ignored: parsed.ignored };
      throw new HttpError(400, 'No alert in payload');
    }
    const results = [];
    for (const ev of parsed.events) results.push(await apply(key, source, { ...ev, severity: mapSeverity(ev.severity) }));
    return { ok: true, processed: results.length, results };
  };
  for (const source of ALERT_SOURCES) app.post(`/integrations/:token/${source}`, alertSource(source));

  // ------------------------------------------------------------ heartbeats (healthchecks.io style)

  const heartbeat = (kind: HeartbeatKind) => async (req: FastifyRequest, reply: FastifyReply) => {
    const token = (req.params as { token: string }).token;
    limiter.check(`hb:${token}`);
    const q = (req.query ?? {}) as Record<string, string>;
    const body = typeof req.body === 'string' ? req.body : req.body && typeof req.body === 'object' ? str((req.body as Record<string, unknown>).msg ?? (req.body as Record<string, unknown>).message) : '';
    const ms = q.ms ?? q.duration_ms;
    const receipt = await receiveHeartbeat(ctx, token, kind, {
      message: (q.msg ?? q.message ?? body ?? '').slice(0, 500) || undefined,
      latencyMs: ms !== undefined && ms !== '' ? Number(ms) : undefined,
    });
    if (!receipt) return reply.code(404).send({ ok: false, error: 'Unknown heartbeat token' });
    if (req.method === 'HEAD') return reply.code(200).send();
    return { ok: true, monitor: receipt.name, paused: receipt.paused };
  };
  for (const [suffix, kind] of [
    ['', 'success'],
    ['/start', 'start'],
    ['/fail', 'fail'],
  ] as const) {
    app.route({ method: ['GET', 'POST', 'HEAD'], url: `/hb/:token${suffix}`, handler: heartbeat(kind) });
  }
}

/** PagerDuty Events API v2 and Uptime Kuma push compatibility, mounted at the server root. */
export async function compatRoutes(app: FastifyInstance, { ctx }: Deps) {
  const limiter = new RateLimiter(600, 60_000);
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, JSON.parse(String(body)));
    } catch {
      done(null, body);
    }
  });

  app.post('/v2/enqueue', async (req, reply) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const invalid = (message: string) => reply.code(400).send({ status: 'invalid event', message: 'Event object is invalid', errors: [message] });
    const token = str(body.routing_key, 128);
    if (!token) return invalid("'routing_key' is missing.");
    try {
      limiter.check(`pd:${token}`);
    } catch {
      return reply.code(429).send({ status: 'throttled', message: 'Requests for this service are arriving too quickly.' });
    }
    const [key] = await ctx.db.select().from(integrationKeys).where(eq(integrationKeys.token, token));
    if (!key) return invalid("'routing_key' is invalid.");
    const action = mapAction(body.event_action);
    if (!action) return invalid("'event_action' must be trigger, acknowledge or resolve.");
    const payload = (body.payload ?? {}) as Record<string, unknown>;
    const dedupKey = str(body.dedup_key, 255) || null;
    if (action === 'trigger' && !str(payload.summary).trim()) return invalid("'payload.summary' is missing.");
    if (action !== 'trigger' && !dedupKey) return invalid("'dedup_key' is required for acknowledge and resolve events.");
    const links = Array.isArray(body.links) ? (body.links as Array<{ href?: string; text?: string }>) : [];
    const details = [
      payload.source ? `Source: ${str(payload.source, 500)}` : '',
      payload.component ? `Component: ${str(payload.component, 500)}` : '',
      payload.group ? `Group: ${str(payload.group, 500)}` : '',
      payload.class ? `Class: ${str(payload.class, 500)}` : '',
      payload.custom_details ? `Details:\n${typeof payload.custom_details === 'string' ? payload.custom_details : JSON.stringify(payload.custom_details, null, 2)}` : '',
      ...links.slice(0, 10).map((l) => `Link: ${str(l.text ?? '', 200)} ${str(l.href ?? '', 2000)}`.trim()),
    ]
      .filter(Boolean)
      .join('\n');
    const actor: Actor = { via: 'pagerduty', name: key.name };
    let resultKey = dedupKey;
    if (action === 'trigger') {
      const res = await createAlert(
        ctx,
        {
          serviceId: key.serviceId,
          summary: str(payload.summary, 1024),
          details,
          severity: mapSeverity(payload.severity),
          source: 'pagerduty',
          dedupKey,
          meta: { integrationKeyId: key.id, client: body.client ?? null, clientUrl: body.client_url ?? null },
        },
        actor,
      );
      resultKey = res.alert.dedupKey;
    } else {
      const open = await ctx.db
        .select({ id: alerts.id })
        .from(alerts)
        .where(and(eq(alerts.serviceId, key.serviceId), eq(alerts.dedupKey, dedupKey!), ne(alerts.status, 'resolved')));
      for (const a of open) {
        if (action === 'ack') await ackAlert(ctx, a.id, actor);
        else await resolveAlert(ctx, a.id, actor);
      }
    }
    return reply.code(202).send({ status: 'success', message: 'Event processed', dedup_key: resultKey });
  });

  // Uptime Kuma push monitors: /api/push/<token>?status=up|down&msg=OK&ping=123
  app.route({
    method: ['GET', 'POST'],
    url: '/api/push/:token',
    handler: async (req, reply) => {
      const token = (req.params as { token: string }).token;
      try {
        limiter.check(`push:${token}`);
      } catch {
        return reply.code(429).send({ ok: false, msg: 'Too many requests' });
      }
      const q = (req.query ?? {}) as Record<string, string>;
      const kind: HeartbeatKind = (q.status ?? 'up').toLowerCase() === 'down' ? 'fail' : 'success';
      const ping = q.ping !== undefined && q.ping !== '' ? Number(q.ping) : undefined;
      const receipt = await receiveHeartbeat(ctx, token, kind, { message: q.msg?.slice(0, 500), latencyMs: ping });
      if (!receipt || receipt.paused) return reply.code(404).send({ ok: false, msg: 'Monitor not found or not active.' });
      return { ok: true };
    },
  });
}

