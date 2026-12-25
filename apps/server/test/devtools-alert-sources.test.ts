// Alert webhooks from Datadog, Sentry and New Relic: documented payloads parsed into paging events and
// applied through service integration keys (trigger, dedup, acknowledge, resolve, ignored resources).
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts } from '../src/db/schema';
import { parseDatadogAlert, parseNewRelicAlert, parseSentryAlert } from '../src/telemetry/devtools/alert-sources';
import { bootIntake, type Harness, type Json } from './intake-helpers';

let h: Harness;
let serviceId = '';

beforeAll(async () => {
  h = await bootIntake();
  serviceId = (await h.api('POST', '/services', { name: 'checkout' })).id;
});
afterAll(async () => {
  await h?.close();
});

async function integration(type: string): Promise<string> {
  const key = await h.api<{ token: string; url: string }>('POST', `/services/${serviceId}/integration-keys`, { name: `${type} alerts`, type });
  expect(key.url).toBe(`http://opsvorn.test/api/v1/integrations/${key.token}/${type}`);
  return key.url.replace('http://opsvorn.test', '');
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  h.opsvorn.app.inject({ method: 'POST', url, payload: (typeof body === 'string' ? body : JSON.stringify(body)) as string, headers: { 'content-type': 'application/json', ...headers } });

async function send(url: string, body: unknown, headers?: Record<string, string>): Promise<Json> {
  const res = await post(url, body, headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Json;
}

const alertById = async (id: number) => (await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, id)))[0]!;

describe('Datadog', () => {
  it('reads the default payload: priority, transition and scope from the title, markers stripped', () => {
    const [ev] = parseDatadogAlert({
      title: '[P2] [Triggered on {host:web-1}] High CPU',
      body: '%%%\nCPU above 90% for 5 minutes @webhook-opsvorn\n%%%',
      event_type: 'query_alert_monitor',
      date: '1765400000000',
      id: '7741',
      org: { id: '11', name: 'Acme' },
    }).events;
    expect(ev).toMatchObject({ action: 'trigger', summary: 'High CPU', severity: 'P2' });
    expect(ev!.details).toContain('CPU above 90% for 5 minutes');
    expect(ev!.details).toContain('Scope: host:web-1');
    expect(ev!.details).not.toContain('%%%');
    const [recovered] = parseDatadogAlert({ title: '[P2] [Recovered on {host:web-1}] High CPU', body: 'back to normal' }).events;
    expect(recovered).toMatchObject({ action: 'resolve', dedupKey: ev!.dedupKey });
    expect(parseDatadogAlert({ title: '[Recovered on {host:web-2}] High CPU' }).events[0]!.dedupKey).not.toBe(ev!.dedupKey);
    expect(parseDatadogAlert({ title: '[Warn] Disk usage above 80%' }).events[0]).toMatchObject({ action: 'trigger', severity: 'warning', summary: 'Disk usage above 80%' });
    expect(parseDatadogAlert({}).events).toEqual([]);
  });

  it('treats unexpanded template variables as empty', () => {
    const [ev] = parseDatadogAlert({ alert_id: '$ALERT_ID', aggreg_key: '$AGGREG_KEY', transition: '$ALERT_TRANSITION', priority: '$ALERT_PRIORITY', title: 'Webhook test' }).events;
    expect(ev).toMatchObject({ action: 'trigger', severity: 'critical', summary: 'Webhook test' });
    expect(ev!.dedupKey).toMatch(/^datadog:[0-9a-f]{32}$/);
  });

  it('pages, dedups and resolves with the custom payload', async () => {
    const url = await integration('datadog');
    const payload = {
      alert_id: '4242',
      aggreg_key: '9bd4ac313a4d1e8f',
      transition: 'Triggered',
      alert_type: 'error',
      priority: 'P2',
      title: '[P2] [Triggered on {service:checkout}] Checkout error rate above 5%',
      message: 'Error rate is 7.3%',
      scope: 'service:checkout',
      tags: 'env:prod,service:checkout,team:payments',
      link: 'https://app.datadoghq.com/event/event?id=7741',
    };
    const first = await send(url, payload);
    expect(first).toMatchObject({ ok: true, processed: 1, results: [{ created: true, dedupKey: 'datadog:9bd4ac313a4d1e8f' }] });
    const alert = await alertById(first.results[0].alertId);
    expect(alert).toMatchObject({ status: 'triggered', severity: 'high', source: 'datadog', summary: 'Checkout error rate above 5%' });
    expect(alert.details).toContain('Datadog: https://app.datadoghq.com/event/event?id=7741');
    expect(alert.meta).toMatchObject({ labels: { env: 'prod', service: 'checkout', team: 'payments' }, datadog: { alertId: '4242', priority: 'P2' } });

    expect((await send(url, { ...payload, transition: 'Re-Triggered' })).results[0]).toMatchObject({ created: false, alertId: alert.id });
    expect((await alertById(alert.id)).dedupCount).toBe(1);
    expect((await send(url, { ...payload, transition: 'Recovered', alert_type: 'success' })).results[0]).toMatchObject({ matched: 1 });
    expect((await alertById(alert.id)).status).toBe('resolved');
  });

  it('accepts JSON sent as text/plain and rejects bodies without an alert or an unknown token', async () => {
    const url = await integration('datadog');
    const created = await send(url, JSON.stringify({ title: '[Triggered] Queue depth high', body: 'queue: payments' }), { 'content-type': 'text/plain' });
    expect((await alertById(created.results[0].alertId)).summary).toBe('Queue depth high');
    expect((await post(url, {})).statusCode).toBe(400);
    expect((await post('/api/v1/integrations/not-a-real-key/datadog', { title: 'x' })).statusCode).toBe(404);
  });
});

describe('Sentry', () => {
  const eventAlert = {
    action: 'triggered',
    installation: { uuid: '7a485448-a9e2-4c85-8a3c-4f44175783c9' },
    data: {
      event: {
        event_id: 'e4874d664c3540c1a32eab185f12c5ab',
        issue_id: '1117540176',
        title: "TypeError: Cannot read properties of undefined (reading 'total')",
        culprit: 'checkout/cart in computeTotal',
        level: 'error',
        environment: 'production',
        web_url: 'https://acme.sentry.io/issues/1117540176/events/e4874d664c3540c1a32eab185f12c5ab/',
        tags: [
          ['environment', 'production'],
          ['level', 'error'],
          ['release', 'checkout@2.4.1'],
        ],
      },
      triggered_rule: 'New issues in checkout',
    },
    actor: { type: 'application', id: 'sentry', name: 'Sentry' },
  };

  it('pages on issue alert rules and resolves when the issue is resolved', async () => {
    const url = await integration('sentry');
    const fired = await send(url, eventAlert, { 'sentry-hook-resource': 'event_alert' });
    expect(fired.results[0]).toMatchObject({ created: true, dedupKey: 'sentry:issue:1117540176' });
    const alert = await alertById(fired.results[0].alertId);
    expect(alert).toMatchObject({ severity: 'high', source: 'sentry', summary: eventAlert.data.event.title });
    expect(alert.details).toContain('Alert rule: New issues in checkout');
    expect(alert.meta).toMatchObject({ labels: { release: 'checkout@2.4.1' } });

    const issue = (action: string) => ({ action, data: { issue: { id: '1117540176', shortId: 'CHECKOUT-1F', title: eventAlert.data.event.title, level: 'error', status: action, project: { slug: 'checkout' } } } });
    expect(await send(url, issue('assigned'), { 'sentry-hook-resource': 'issue' })).toMatchObject({ processed: 0, ignored: 'issue assigned' });
    expect((await send(url, issue('archived'), { 'sentry-hook-resource': 'issue' })).results[0]).toMatchObject({ matched: 1 });
    expect((await alertById(alert.id)).status).toBe('acknowledged');
    await send(url, issue('resolved'), { 'sentry-hook-resource': 'issue' });
    expect((await alertById(alert.id)).status).toBe('resolved');
  });

  it('follows metric alerts from warning to resolved', async () => {
    const url = await integration('sentry');
    const metric = (action: string) => ({
      action,
      data: {
        metric_alert: { id: '9001', identifier: 12, title: 'p95 checkout latency', alert_rule: { id: 77, name: 'p95 checkout latency' } },
        description_title: `${action === 'resolved' ? 'Resolved' : 'Warning'}: p95 checkout latency`,
        description_text: '1.8s p95 over the last 10 minutes',
        web_url: 'https://acme.sentry.io/organizations/acme/alerts/rules/details/77/',
      },
    });
    const warned = await send(url, metric('warning'), { 'sentry-hook-resource': 'metric_alert' });
    const alert = await alertById(warned.results[0].alertId);
    expect(alert).toMatchObject({ severity: 'warning', dedupKey: 'sentry:metric:9001', summary: 'p95 checkout latency' });
    await send(url, metric('resolved'), { 'sentry-hook-resource': 'metric_alert' });
    expect((await alertById(alert.id)).status).toBe('resolved');
  });

  it('ignores resources that do not page and reads the legacy plugin without a header', async () => {
    expect(parseSentryAlert({ action: 'created', data: { installation: { uuid: 'x' } } }, 'installation')).toEqual({ events: [], ignored: 'Sentry installation webhooks do not page' });
    expect(parseSentryAlert({ action: 'created', data: { error: {} } }, 'error').events).toEqual([]);
    expect(parseSentryAlert({ hello: 'world' }).events).toEqual([]);
    const [legacy] = parseSentryAlert({ id: '27379932', project: 'checkout', level: 'fatal', message: 'Out of memory in worker', culprit: 'worker.run', url: 'https://acme.sentry.io/issues/27379932/' }).events;
    expect(legacy).toMatchObject({ action: 'trigger', dedupKey: 'sentry:issue:27379932', severity: 'critical', summary: 'Out of memory in worker' });
    const url = await integration('sentry');
    expect(await send(url, { action: 'created', data: { installation: {} } }, { 'sentry-hook-resource': 'installation' })).toMatchObject({ ok: true, processed: 0 });
    expect((await post(url, { hello: 'world' })).statusCode).toBe(400);
  });
});

describe('New Relic', () => {
  const issue = (state: string, priority = 'HIGH') => ({
    id: 'b0b5c3d2-7f0e-4c0a-9a55-1f0e2d3c4b5a',
    issueUrl: 'https://radar-api.service.newrelic.com/accounts/1/issues/b0b5c3d2',
    title: 'Error rate above 5% on checkout-api',
    priority,
    impactedEntities: ['checkout-api'],
    totalIncidents: 1,
    state,
    trigger: 'STATE_CHANGE',
    isCorrelated: false,
    createdAt: 1765400000000,
    updatedAt: 1765400060000,
    sources: ['newrelic'],
    alertPolicyNames: ['Golden signals'],
    alertConditionNames: ['Error rate'],
    workflowName: 'Checkout paging',
  });

  it('follows a workflow issue through activated, acknowledged and closed', async () => {
    const url = await integration('newrelic');
    const opened = await send(url, issue('ACTIVATED'));
    const alert = await alertById(opened.results[0].alertId);
    expect(alert).toMatchObject({ severity: 'high', source: 'newrelic', dedupKey: `newrelic:${issue('').id}`, summary: 'Error rate above 5% on checkout-api' });
    expect(alert.details).toContain('Impacted entities: checkout-api');
    expect(alert.details).toContain('Policies: Golden signals');
    await send(url, issue('ACKNOWLEDGED'));
    expect((await alertById(alert.id)).status).toBe('acknowledged');
    await send(url, issue('CLOSED'));
    expect((await alertById(alert.id)).status).toBe('resolved');
  });

  it('maps priorities and reads legacy alert channel payloads', async () => {
    expect(parseNewRelicAlert(issue('ACTIVATED', 'MEDIUM')).events[0]!.severity).toBe('warning');
    expect(parseNewRelicAlert({ ...issue('CREATED', 'LOW'), title: ['Disk filling up'] }).events[0]).toMatchObject({ action: 'trigger', severity: 'info', summary: 'Disk filling up' });
    expect(parseNewRelicAlert({}).events).toEqual([]);

    const url = await integration('newrelic');
    const legacy = (current_state: string) => ({
      account_id: 1,
      condition_name: 'High CPU',
      current_state,
      details: 'CPU > 90% for at least 5 minutes',
      event_type: 'INCIDENT',
      incident_id: 31415,
      incident_url: 'https://alerts.newrelic.com/accounts/1/incidents/31415',
      policy_name: 'Hosts',
      severity: 'CRITICAL',
      targets: [{ id: '9', name: 'db-1', type: 'Host', product: 'INFRASTRUCTURE' }],
      timestamp: 1765400000000,
    });
    const opened = await send(url, legacy('open'));
    const alert = await alertById(opened.results[0].alertId);
    expect(alert).toMatchObject({ severity: 'critical', dedupKey: 'newrelic:incident:31415', summary: 'High CPU on db-1' });
    await send(url, legacy('closed'));
    expect((await alertById(alert.id)).status).toBe('resolved');
  });
});
