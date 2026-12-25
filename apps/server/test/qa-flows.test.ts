// Golden-path flows across product areas, end to end through the public API and the real engine
// pieces (checks, paging, escalation, incidents, status pages, workflows, cases, telemetry monitors,
// SLOs and dashboards). Every target is a local HTTP server on port 0; nothing leaves 127.0.0.1.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { casesWorkIdle } from '../src/cases/core';
import { alerts, appsecVulns, checkResults, notifications } from '../src/db/schema';
import { dispatchOnce } from '../src/engine/dispatcher';
import { processEscalation } from '../src/engine/escalation';
import { incidentWorkIdle } from '../src/engine/incident-core';
import { evaluateTelemetryMonitor } from '../src/engine/querymonitor';
import { sloTick } from '../src/engine/slo';
import { sleep } from '../src/lib/util';
import { queueCveNotices } from '../src/security/appsec/cve-notices';
import { convertOncall, mapResponders, matchResponders, type ImportedSetup, type OncallPreview } from '../src/shared/oncall-import';
import { workflowsIdle } from '../src/workflows/runtime';
import { bootIntake, type Harness, type Json } from './intake-helpers';

let h: Harness;
let target: Target;
let hooks: Hooks;
let ana: { id: string; cookie: string };
let ben: { id: string; cookie: string };
let viewer: { id: string; cookie: string };
/** Pages Ana first, then Ben five minutes later. */
let policyId: string;

interface Target {
  url: string;
  /** Flip to false to make /health, /api/pay and /search fail. */
  healthy: boolean;
  close(): void;
}

interface Hooks {
  url: string;
  received: Json[];
  failOnce?: string;
  close(): void;
}

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

/** The application the monitors probe. */
async function startTarget(): Promise<Target> {
  const state = { healthy: true };
  const server = http.createServer((req, res) => {
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    req.resume();
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (path === '/api/health') return json(200, { ok: true });
      if (path === '/health' || path === '/api/pay') return state.healthy ? json(200, { ok: true }) : json(500, { error: 'payment provider down' });
      if (path === '/search') return json(503, { error: 'index rebuilding' });
      json(404, { error: 'not found' });
    });
  });
  const url = await listen(server);
  return {
    url,
    get healthy() {
      return state.healthy;
    },
    set healthy(v: boolean) {
      state.healthy = v;
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** A webhook receiver standing in for the on-call engineer's pager. */
async function startHooks(): Promise<Hooks> {
  const received: Json[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      received.push({ ...JSON.parse(raw || '{}'), recipient: req.url });
      if (hooks.failOnce && req.url === hooks.failOnce) {
        hooks.failOnce = undefined;
        res.writeHead(503).end();
        return;
      }
      res.writeHead(204).end();
    });
  });
  const url = await listen(server);
  return {
    url,
    received,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function until<T>(what: string, probe: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

const checksOf = async (monitorId: string) => (await h.opsvorn.ctx.db.select({ id: checkResults.id }).from(checkResults).where(eq(checkResults.monitorId, monitorId))).length;

/** "Run now" (one real probe from the built-in location), then waits for its result to land. */
async function probe(monitorId: string): Promise<void> {
  const before = await checksOf(monitorId);
  // A probe still finishing keeps the monitor busy for a moment; retry until it is dispatched.
  await until(`monitor ${monitorId} to accept a run`, async () => (await h.api<{ dispatched: number }>('POST', `/monitors/${monitorId}/run`, {})).dispatched > 0);
  await until(`a new check of ${monitorId}`, async () => (await checksOf(monitorId)) > before);
}

async function probeUntil(monitorId: string, status: 'up' | 'down'): Promise<Json> {
  return until(`monitor ${monitorId} to be ${status}`, async () => {
    await probe(monitorId);
    const m = await h.api('GET', `/monitors/${monitorId}`);
    return m.status === status ? m : null;
  });
}

const alertsOf = async (monitorId: string) => (await h.api<{ items: Json[] }>('GET', `/alerts?status=all&monitorId=${monitorId}`)).items;
const serviceAlerts = async (serviceId: string) => (await h.api<{ items: Json[] }>('GET', `/alerts?status=all&serviceId=${serviceId}`)).items;
const pagesOf = async (alertId: number) =>
  (await h.opsvorn.ctx.db.select().from(notifications).where(and(eq(notifications.alertId, alertId), eq(notifications.kind, 'alert')))).map((n) => n.userId);

async function idle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await sleep(10);
    await workflowsIdle(h.opsvorn.ctx);
    await incidentWorkIdle(h.opsvorn.ctx);
    await casesWorkIdle(h.opsvorn.ctx);
  }
}

const service = async (name: string) => (await h.api('POST', '/services', { name, escalationPolicyId: policyId })).id as string;

beforeAll(async () => {
  [target, hooks] = await Promise.all([startTarget(), startHooks()]);
  h = await bootIntake();
  // Synthetic "Run now" batches go through the task runner, which only the leader drives.
  h.opsvorn.ctx.isLeader = () => true;
  ana = await h.addUser('Ana', 'responder');
  ben = await h.addUser('Ben', 'responder');
  viewer = await h.addUser('Vic', 'viewer');
  for (const [user, recipient] of [[ana, 'ana'], [ben, 'ben']] as const) {
    const pager = await h.api('POST', `/users/${user.id}/contact-methods`, {
      name: 'Pager', type: 'webhook', config: { url: `${hooks.url}/${recipient}` }, statusUpdates: true,
    }, user.cookie);
    await h.api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 }, user.cookie);
  }
  const policy = await h.api('POST', '/escalation-policies', {
    name: 'Checkout on-call',
    repeat: 0,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'user', id: ana.id }] },
      { delayMinutes: 5, targets: [{ type: 'user', id: ben.id }] },
    ],
  });
  policyId = policy.id;
}, 60_000);

afterAll(async () => {
  await idle();
  await h?.close();
  target?.close();
  hooks?.close();
});

describe('golden path: monitor to alert to page to incident to status page', () => {
  it('pages on-call, acks from the page, runs the incident in public and recovers', async () => {
    const serviceId = await service('Checkout');
    const monitor = await h.api('POST', '/monitors', {
      type: 'http',
      name: 'Checkout API',
      serviceId,
      intervalSeconds: 60,
      failureThreshold: 1,
      recoveryThreshold: 1,
      config: { url: `${target.url}/health` },
    });
    const page = await h.api('POST', '/status-pages', { slug: 'acme-flow', title: 'Acme Status', components: [{ name: 'Checkout', monitorIds: [monitor.id] }] });
    const componentId = page.components[0].id as string;
    const workflow = (
      await h.api('POST', '/workflows', {
        name: 'Tell the payments channel',
        definition: {
          trigger: { type: 'monitor', states: ['down'], monitorIds: [monitor.id] },
          steps: [{ id: 'say', kind: 'action', action: 'util.log', inputs: { message: '{{ trigger.monitor.name }} went {{ trigger.monitor.status }}' } }],
        },
      })
    ).workflow;
    const publicPage = async () => (await h.apiRaw('GET', '/public/status-pages/acme-flow', undefined, '')).json<Json>();

    // Healthy first: no alert, the component is operational.
    await probeUntil(monitor.id, 'up');
    expect(await alertsOf(monitor.id)).toEqual([]);
    expect((await publicPage()).components[0].status).toBe('operational');

    // The target breaks: the next probe takes the monitor down and opens one alert on the service.
    target.healthy = false;
    await probeUntil(monitor.id, 'down');
    const [opened, ...extra] = await alertsOf(monitor.id);
    expect(extra).toEqual([]);
    expect(opened).toMatchObject({ status: 'triggered', source: 'monitor', serviceId, dedupKey: `monitor:${monitor.id}` });
    expect(opened!.summary).toContain('Checkout API');
    expect((await publicPage()).components[0].status).toBe('major_outage');

    // The workflow subscribed to the monitor ran once.
    await idle();
    const runs = await h.api<Json[]>('GET', `/workflows/runs?workflowId=${workflow.id}`);
    expect(runs).toHaveLength(1);
    const run = await until('the workflow run to finish', async () => {
      await workflowsIdle(h.opsvorn.ctx);
      const r = await h.api('GET', `/workflows/runs/${runs[0]!.id}`);
      return ['succeeded', 'failed', 'cancelled'].includes(r.status) ? r : null;
    });
    expect(run.status).toBe('succeeded');
    expect(run.steps.find((s: Json) => s.path === 'say').output.message).toBe('Checkout API went down');

    // Step 1 pages Ana; the dispatcher delivers it to her webhook with signed action links.
    expect(await pagesOf(opened!.id)).toEqual([ana.id]);
    hooks.received.length = 0;
    await dispatchOnce(h.opsvorn.ctx);
    const delivered = await until('the page to reach the webhook', async () => hooks.received.find((p) => p.alertId === opened!.id || p.alertIds?.includes(opened!.id)));
    expect(delivered).toMatchObject({ event: 'alert', recipient: '/ana', severity: opened!.severity });
    expect(delivered.title).toMatch(/^\[Opsvorn\] Alert #/);
    expect(delivered.title).toContain('Checkout API');
    expect(delivered.ackUrl).toMatch(/^http:\/\/opsvorn\.test\/api\/v1\/actions\//);

    // Ana acknowledges from the page without logging in; escalation to Ben stops.
    const url = new URL(delivered.ackUrl).pathname;
    const confirm = await h.opsvorn.app.inject({ method: 'GET', url });
    expect(confirm.body).toContain('Open in Opsvorn');
    expect((await h.api('GET', `/alerts/${opened!.id}`)).status).toBe('triggered');
    const ack = await h.opsvorn.app.inject({ method: 'POST', url });
    expect(ack.statusCode, ack.body.slice(0, 300)).toBe(200);
    const acked = await h.api('GET', `/alerts/${opened!.id}`);
    expect(acked).toMatchObject({ status: 'acknowledged', acknowledgedBy: ana.id, nextEscalationAt: null });
    await h.opsvorn.ctx.db.update(alerts).set({ nextEscalationAt: new Date(Date.now() - 1000) }).where(eq(alerts.id, opened!.id));
    await processEscalation(h.opsvorn.ctx, opened!.id);
    await dispatchOnce(h.opsvorn.ctx);
    expect(await pagesOf(opened!.id)).toEqual([ana.id]);
    expect(hooks.received.map((p) => [p.recipient, p.state])).toEqual([['/ana', 'triggered'], ['/ana', 'acknowledged']]);

    // Ana declares an incident from the alert and posts it to the status page.
    const incident = await h.api(
      'POST',
      '/incidents',
      { fromAlertId: opened!.id, statusPageId: page.id, impact: 'major', message: 'Some payments are failing. We are investigating.', componentIds: [componentId] },
      ana.cookie,
    );
    expect(incident).toMatchObject({ title: opened!.summary, serviceIds: [serviceId], alertId: opened!.id, status: 'investigating', statusPageId: page.id });
    const timeline = async () => h.api<Json[]>('GET', `/incidents/${incident.id}/timeline`);
    let entries = await timeline();
    expect(entries[0]).toMatchObject({ type: 'alert', meta: { alertId: opened!.id, event: 'triggered' } });
    expect(entries.find((e) => e.type === 'declared')!.body).toContain(`from alert #${opened!.id}`);
    let pub = await publicPage();
    expect(pub.activeIncidents.map((i: Json) => i.title)).toEqual([opened!.summary]);
    expect(pub.components[0].status).toBe('major_outage');
    expect(JSON.stringify(pub)).not.toContain('Ana');

    // The fix lands: the monitor recovers and resolves its alert; the incident moves to monitoring.
    target.healthy = true;
    await probeUntil(monitor.id, 'up');
    await idle();
    expect((await h.api('GET', `/alerts/${opened!.id}`)).status).toBe('resolved');
    await dispatchOnce(h.opsvorn.ctx);
    expect(hooks.received.at(-1)).toMatchObject({ recipient: '/ana', state: 'resolved', alertId: opened!.id });
    await h.api('POST', `/incidents/${incident.id}/updates`, { status: 'monitoring', message: 'A fix is deployed.' }, ana.cookie);
    pub = await publicPage();
    expect(pub.activeIncidents[0]).toMatchObject({ status: 'monitoring' });

    const resolved = await h.api('POST', `/incidents/${incident.id}/updates`, { status: 'resolved', message: 'Payments are back to normal.' }, ana.cookie);
    expect(resolved).toMatchObject({ state: 'resolved', status: 'resolved' });
    pub = await publicPage();
    expect(pub.activeIncidents).toEqual([]);
    expect(pub.components[0].status).toBe('operational');
    expect(pub.recentIncidents[0]).toMatchObject({ title: opened!.summary, status: 'resolved' });
    expect(pub.recentIncidents[0].updates.map((u: Json) => u.message)).toEqual([
      'Payments are back to normal.',
      'A fix is deployed.',
      'Some payments are failing. We are investigating.',
    ]);

    await idle();
    entries = await timeline();
    // Each step is on the record: the page, the ack and the recovery were mirrored from the alert.
    expect(entries.filter((e) => e.type === 'alert').map((e) => e.meta.event)).toEqual(['triggered', 'escalated', 'acknowledged', 'resolved']);
    expect(entries.find((e) => e.meta?.event === 'acknowledged')!.body).toContain('Acknowledged by Ana');
    expect(entries.filter((e) => e.type === 'status_update').map((e) => e.meta.status)).toEqual(['investigating', 'monitoring', 'resolved']);
    // Viewers can follow along but not act.
    expect((await h.apiRaw('GET', `/incidents/${incident.id}`, undefined, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('POST', `/incidents/${incident.id}/updates`, { status: 'investigating', message: 'x' }, viewer.cookie)).statusCode).toBe(403);
  });

  it('delivers to the active replacement and then to the backup only when the step is due', async () => {
    const scheduled = await h.addUser('Sam', 'responder');
    const schedule = await h.api('POST', '/schedules', {
      name: 'Store rota',
      timezone: 'UTC',
      layers: [{ name: 'Primary', rotationType: 'weekly', shiftLength: 1, startAt: new Date(Date.now() - 86_400_000).toISOString(), participants: [scheduled.id] }],
    });
    await h.api('POST', `/schedules/${schedule.id}/overrides`, {
      type: 'replace', replacesUserId: scheduled.id, userId: ana.id,
      startAt: new Date(Date.now() - 60_000).toISOString(), endAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const policy = await h.api('POST', '/escalation-policies', {
      name: 'Store backup', repeat: 0,
      steps: [
        { delayMinutes: 1, targets: [{ type: 'schedule', id: schedule.id }] },
        { delayMinutes: 1, targets: [{ type: 'user', id: ben.id }] },
      ],
    });
    const store = await h.api('POST', '/services', { name: 'Store', escalationPolicyId: policy.id });
    const alert = await h.api('POST', '/alerts', { serviceId: store.id, summary: 'Payment backlog' });
    const recipients = () => hooks.received.filter((p) => p.alertId === alert.id && p.state === 'triggered').map((p) => p.recipient);
    await processEscalation(h.opsvorn.ctx, alert.id);
    await dispatchOnce(h.opsvorn.ctx);
    expect(recipients()).toEqual(['/ana']);

    await h.opsvorn.ctx.db.update(alerts).set({ nextEscalationAt: new Date(Date.now() - 1000) }).where(eq(alerts.id, alert.id));
    await processEscalation(h.opsvorn.ctx, alert.id);
    await dispatchOnce(h.opsvorn.ctx);
    expect(recipients()).toEqual(['/ana', '/ben']);
    await h.api('POST', `/alerts/${alert.id}/resolve`, {});
  });
});

describe('imported on-call setup', () => {
  it('previews a PagerDuty export without writes, rejects edits and replays, then pages through the imported service', async () => {
    const time = (delta: number) => new Date(Date.now() + delta).toISOString();
    const { setup, people } = convertOncall('pagerduty', [
      { users: [{ id: 'a', email: 'ANA@example.com', phone: 'not transferred', token: 'ignored' }] },
      { schedule: { id: 's', name: 'PD handoff', time_zone: 'UTC', schedule_layers: [{
        start: time(-90_000), rotation_virtual_start: time(-3600_000), rotation_turn_length_seconds: 604800,
        users: [{ user: { id: 'b', summary: 'B' } }, { user: { id: 'a' } }],
      }] } },
      { overrides: [{ user: { id: 'a' }, start: time(-60_000), end: time(600_000) }] },
      { escalation_policy: { id: 'p', name: 'PD paging', num_loops: 1, services: [{ id: 'store', summary: 'PD store' }], escalation_rules: [
        { escalation_delay_in_minutes: 2, targets: [{ type: 'schedule_reference', id: 's' }] },
        { escalation_delay_in_minutes: 3, targets: [{ type: 'user_reference', id: 'b' }] },
      ] } },
    ]);
    const mapping = matchResponders(people, [{ ...ana, email: 'ana@example.com' }]);
    expect(mapping.get('a')).toBe(ana.id);
    expect(mapping.get('b')).toBe('');
    const input = { source: 'pagerduty', setup: mapResponders(setup, mapping.set('b', ben.id)) };
    expect(JSON.stringify(input)).not.toMatch(/example\.com|not transferred|ignored/);
    const preview = '/oncall/import/preview', apply = '/oncall/import/apply';
    expect((await h.apiRaw('POST', preview, input, viewer.cookie)).statusCode).toBe(403);
    const plan = await h.api<OncallPreview>('POST', preview, input);
    expect(plan.coverage).toEqual([{ name: 'PD handoff', onCall: [ana.id], gaps: 0 }]);
    expect((await h.api<Json[]>('GET', '/schedules')).some((s) => s.name === 'PD handoff')).toBe(false);
    const reviewed = { ...input, token: plan.token };
    expect((await h.apiRaw('POST', apply, reviewed, ana.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', apply, { ...reviewed, setup: { ...input.setup, services: [] } })).statusCode).toBe(409);
    const writes = await Promise.all([h.apiRaw('POST', apply, reviewed), h.apiRaw('POST', apply, reviewed)]);
    expect(writes.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const created = writes.find((r) => r.statusCode === 200)!.json<ImportedSetup>();
    expect((await h.apiRaw('POST', preview, input)).statusCode).toBe(409);
    const rota = await h.api('GET', `/schedules/${created.schedules[0]!.id}`);
    expect(rota).toMatchObject({ coverageAlerts: false, handoffReports: false, layers: [{ participants: [ben.id, ana.id], rotationType: 'weekly' }] });
    const alert = await h.api('POST', '/alerts', { serviceId: created.services[0]!.id, summary: 'Imported handoff' });
    const delivered = () => hooks.received.filter((r) => r.alertId === alert.id && r.state === 'triggered').map((r) => r.recipient);
    await processEscalation(h.opsvorn.ctx, alert.id);
    await dispatchOnce(h.opsvorn.ctx);
    expect(delivered()).toEqual(['/ana']);
    await h.opsvorn.ctx.db.update(alerts).set({ nextEscalationAt: new Date(Date.now() - 1) }).where(eq(alerts.id, alert.id));
    await processEscalation(h.opsvorn.ctx, alert.id);
    await dispatchOnce(h.opsvorn.ctx);
    expect(delivered()).toEqual(['/ana', '/ben']);
    await h.api('POST', `/alerts/${alert.id}/resolve`, {});
  });

  it('blocks collisions anywhere in the batch and rechecks membership before any create', async () => {
    const member = await h.addUser('Carla', 'responder');
    const setup = {
      schedules: [{ name: 'New rota', timezone: 'UTC', layers: [
        { name: 'Rota', rotationType: 'daily', startAt: new Date().toISOString(), shiftLength: 1, participants: [member.id] },
      ], overrides: [] }],
      policies: [{ name: 'New policy', repeat: 0, steps: [{ delayMinutes: 2, targets: [{ schedule: 'New rota' }] }] }],
      services: [{ name: 'New store', escalationPolicy: 'New policy' }],
    };
    const input = { source: 'portable', setup };
    const preview = (changes: object) => h.apiRaw('POST', '/oncall/import/preview', { ...input, setup: { ...setup, ...changes } });
    expect((await preview({ services: [{ name: 'new STORE', escalationPolicy: 'New policy' }, ...setup.services] })).statusCode).toBe(409);
    expect((await preview({ policies: [] })).statusCode).toBe(400);
    const expired = { ...setup.schedules[0]!.layers[0], activeUntil: '2020-01-01T00:00:00Z' };
    expect((await preview({ schedules: [{ ...setup.schedules[0], layers: [expired] }] })).statusCode).toBe(400);
    expect((await preview({ schedules: [{ ...setup.schedules[0], overrides: [{ type: 'replace', userId: viewer.id, startAt: '2026-01-01T00:00:00Z', endAt: '2026-01-02T00:00:00Z' }] }] })).statusCode).toBe(400);
    const { token } = await h.api<OncallPreview>('POST', '/oncall/import/preview', input);
    await h.api('POST', `/users/${member.id}/deactivate`, {});
    expect((await h.apiRaw('POST', '/oncall/import/apply', { ...input, token })).statusCode).toBe(400);
    expect((await h.api<Json[]>('GET', '/schedules')).some((s) => s.name === 'New rota')).toBe(false);
    expect((await h.api<Json[]>('GET', '/escalation-policies')).some((p) => p.name === 'New policy')).toBe(false);
  });
});

describe('synthetics to cases', () => {
  it('opens a triage case when a scheduled synthetic test fails, but not for a manual run', async () => {
    const serviceId = await service('Storefront');
    await h.api('POST', '/case-projects', { key: 'SYN', name: 'Synthetics triage' });
    await h.api('POST', '/case-projects/SYN/rules', {
      name: 'Synthetic failures',
      trigger: 'alert',
      conditions: { serviceIds: [serviceId] },
      actions: { addLabels: ['synthetics'], comment: 'Opened by the synthetic failure rule' },
    });
    const test = await h.api('POST', '/monitors', {
      type: 'api',
      name: 'Checkout journey',
      serviceId,
      intervalSeconds: 300,
      failureThreshold: 1,
      recoveryThreshold: 1,
      config: {
        steps: [
          { name: 'Health', method: 'GET', url: `${target.url}/api/health`, assertions: [{ source: 'status', operator: 'eq', target: 200 }] },
          { name: 'Pay', method: 'POST', url: `${target.url}/api/pay`, assertions: [{ source: 'status', operator: 'eq', target: 200 }] },
        ],
      },
    });

    target.healthy = false;
    try {
      // A manual run reports the failing step and never pages.
      const { batch, runs } = await h.api('POST', `/synthetics/tests/${test.id}/run`, {});
      const done = await h.api(`GET`, `/synthetics/ci/batches/${batch.id}?wait=20`);
      expect(done.batch.status).toBe('failed');
      const run = await h.api('GET', `/synthetics/runs/${runs[0].id}`);
      expect(run.details.steps.map((s: Json) => [s.name, s.status])).toEqual([
        ['Health', 'passed'],
        ['Pay', 'failed'],
      ]);
      expect(await alertsOf(test.id)).toEqual([]);

      // The scheduled probe takes the test down: one alert, and the rule opens one case for it.
      await probeUntil(test.id, 'down');
      await probe(test.id);
      const [opened] = await alertsOf(test.id);
      expect(opened).toMatchObject({ status: 'triggered', source: 'monitor', serviceId });
      await idle();
      const { items } = await h.api<{ items: Json[] }>('GET', '/cases?project=SYN');
      expect(items).toHaveLength(1);
      const kase = await h.api('GET', `/cases/${items[0]!.key}`);
      expect(kase).toMatchObject({ title: opened!.summary, labels: ['synthetics'], source: { kind: 'alert', ref: String(opened!.id) } });
      expect(kase.commentsList[0]).toMatchObject({ body: 'Opened by the synthetic failure rule', source: 'rule' });
    } finally {
      target.healthy = true;
    }
    await probeUntil(test.id, 'up');
    await idle();
    expect((await alertsOf(test.id)).map((a) => a.status)).toEqual(['resolved']);
    expect((await h.api('GET', '/cases?project=SYN')).items).toHaveLength(1);
  });
});

describe('telemetry to monitors and dashboards', () => {
  it('uses change-event filters in dashboards and alerts, then recovers when the window clears', async () => {
    const now = Date.now();
    const serviceId = await service('Cloud changes');
    const channelIds: string[] = [];
    for (const type of ['slack', 'teams', 'resend']) {
      const config = type === 'resend'
        ? { apiUrl: hooks.url, from: 'alerts@example.test', to: 'cloud@example.test', apiKey: 'local-test-only' }
        : { webhookUrl: `${hooks.url}/${type}` };
      channelIds.push((await h.api('POST', '/channels', { type, name: `Cloud ${type}`, config })).id);
    }
    for (const [provider, level] of [['aws', 'error'], ['gcp', 'success'], ['azure', 'error']]) {
      expect((await h.send('POST', '/api/v1/events', {
        title: 'Checkout release', service: 'shop', kind: 'deployment', alert_type: level,
        date_happened: (now - 20_000) / 1000, tags: [`cloud_provider:${provider}`],
      })).statusCode).toBe(202);
    }
    const q = { name: 'a', source: 'events', query: 'service:shop kind:deployment alert_type:error', measure: { agg: 'count' } };
    const result = await h.api('POST', '/telemetry/query', { queries: [{ ...q, groupBy: ['cloud_provider'] }], from: now - 60_000, to: now, step: 10_000 });
    expect(result.series.map((s: Json) => s.group.cloud_provider).sort()).toEqual(['aws', 'azure']);
    expect((await h.apiRaw('POST', '/monitors', { name: 'Invalid', type: 'event', config: { queries: [{ ...q, measure: { agg: 'avg', field: 'value' } }], thresholds: { critical: 1 } } })).statusCode).toBe(400);
    const monitor = await h.api('POST', '/monitors', {
      name: 'Failed releases', type: 'event', serviceId, channelIds, config: { queries: [q], window: 60, aggregation: 'sum', thresholds: { critical: 1 } },
    });
    const before = hooks.received.length;
    expect(await evaluateTelemetryMonitor(h.opsvorn.ctx, monitor.id, { now })).toMatchObject({ status: 'down' });
    await dispatchOnce(h.opsvorn.ctx);
    const [alert] = await alertsOf(monitor.id);
    expect(await pagesOf(alert!.id)).toEqual([ana.id]);
    const delivered = () => hooks.received.slice(before).map((r) => r.recipient);
    expect(delivered()).toEqual(expect.arrayContaining(['/ana', '/emails', '/slack', '/teams']));
    await evaluateTelemetryMonitor(h.opsvorn.ctx, monitor.id, { now: now + 10_000 });
    expect(await alertsOf(monitor.id)).toHaveLength(1);
    expect(await evaluateTelemetryMonitor(h.opsvorn.ctx, monitor.id, { now: now + 120_000 })).toMatchObject({ status: 'up' });
    expect((await alertsOf(monitor.id))[0]!.status).toBe('resolved');
    await dispatchOnce(h.opsvorn.ctx);
    expect(delivered().filter((r) => r === '/slack')).toHaveLength(2);
  });

  it('turns ingested metrics, logs and traces into pages and dashboard data', async () => {
    const serviceId = await service('Payments');
    const now = Date.now();
    const sec = Math.floor(now / 1000);
    // Datadog Agent metrics (v1 series, key in DD-API-KEY).
    const series = await h.send(
      'POST',
      '/api/v1/series',
      JSON.stringify({ series: [{ metric: 'qa.payments.queue', points: [[sec - 30, 120], [sec - 20, 130]], type: 'gauge', host: 'worker-1', tags: ['env:prod'] }] }),
      { key: null, headers: { 'content-type': 'application/json', 'dd-api-key': h.key } },
    );
    expect(series.statusCode).toBeLessThan(300);
    // Datadog logs: five errors and two info lines from payments.
    const logs = await h.send('POST', '/api/v2/logs', [
      ...[0, 1, 2, 3, 4].map((i) => ({ message: `card declined ${i}`, service: 'payments', status: 'error', hostname: 'worker-1', ddtags: 'env:prod', timestamp: now - 60_000 + i })),
      ...[0, 1].map((i) => ({ message: `charge ok ${i}`, service: 'payments', status: 'info', hostname: 'worker-1', ddtags: 'env:prod', timestamp: now - 50_000 + i })),
    ]);
    expect(logs.statusCode).toBe(202);
    // OTLP traces: two server spans from qa-cart.
    const nowNs = BigInt(now) * 1_000_000n;
    const span = (i: number) => ({
      traceId: `5a0000000000000000000000000000a${i}`,
      spanId: `5a0000000000000${i}`,
      name: 'GET /cart',
      kind: 2,
      startTimeUnixNano: String(nowNs - BigInt(30 - i) * 1_000_000_000n),
      endTimeUnixNano: String(nowNs - BigInt(30 - i) * 1_000_000_000n + 25_000_000n),
      attributes: [{ key: 'http.route', value: { stringValue: '/cart' } }],
      status: { code: 1 },
    });
    const traces = await h.send(
      'POST',
      '/v1/traces',
      JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'qa-cart' } }] }, scopeSpans: [{ scope: { name: 'qa' }, spans: [span(0), span(1)] }] }] }),
      { headers: { 'content-type': 'application/json' } },
    );
    expect(traces.statusCode).toBe(200);

    // A log monitor and a metric monitor on that data both page the service's on-call.
    const logMonitor = await h.api('POST', '/monitors', {
      type: 'log',
      name: 'Payments errors',
      serviceId,
      config: { queries: [{ name: 'a', source: 'logs', query: 'service:payments status:error', measure: { agg: 'count' }, groupBy: [] }], aggregation: 'sum', thresholds: { critical: 3 } },
    });
    const metricMonitor = await h.api('POST', '/monitors', {
      type: 'metric',
      name: 'Payments queue depth',
      serviceId,
      config: { queries: [{ name: 'a', source: 'metrics', query: 'max:qa.payments.queue{env:prod}' }], aggregation: 'max', thresholds: { critical: 100 } },
    });
    for (const m of [logMonitor, metricMonitor]) {
      expect(await evaluateTelemetryMonitor(h.opsvorn.ctx, m.id, { now: Date.now() })).toMatchObject({ status: 'down', level: 'alert' });
      const [opened, ...extra] = await alertsOf(m.id);
      expect(extra).toEqual([]);
      expect(opened).toMatchObject({ status: 'triggered', source: 'monitor', serviceId });
      expect(opened!.summary).toContain(m.name);
      expect(await pagesOf(opened!.id)).toEqual([ana.id]);
    }

    // A dashboard over the three pillars renders for a viewer with the queries the web app runs.
    const dashboard = await h.api('POST', '/dashboards', {
      title: 'Payments overview',
      widgets: [
        { id: 'queue', type: 'timeseries', title: 'Queue depth', layout: { x: 0, y: 0, w: 6, h: 6 }, options: { queries: [{ name: 'a', source: 'metrics', query: 'max:qa.payments.queue{env:prod} by {host}' }] } },
        { id: 'requests', type: 'timeseries', title: 'Cart requests', layout: { x: 6, y: 0, w: 6, h: 6 }, options: { queries: [{ name: 'a', source: 'spans', query: 'service:qa-cart' }] } },
        { id: 'errors', type: 'log_stream', title: 'Payment errors', layout: { x: 0, y: 6, w: 12, h: 7 }, options: { query: 'service:payments status:error', columns: ['service', 'host'], limit: 50 } },
      ],
    });
    const seen = await h.api('GET', `/dashboards/${dashboard.id}`, undefined, viewer.cookie);
    const widget = (id: string) => seen.widgets.find((w: Json) => w.id === id);
    const range = { from: now - 15 * 60_000, to: now + 60_000 };
    const sum = (s: Json) => s.points.reduce((n: number, [, v]: [number, number | null]) => n + (v ?? 0), 0);

    const queue = await h.api('POST', '/telemetry/query', { queries: widget('queue').options.queries, ...range, step: 60_000 }, viewer.cookie);
    expect(queue.series.map((s: Json) => s.group)).toEqual([{ host: 'worker-1' }]);
    expect(Math.max(...queue.series[0].points.map(([, v]: [number, number | null]) => v ?? 0))).toBeGreaterThanOrEqual(120);
    const requests = await h.api('POST', '/telemetry/query', { queries: widget('requests').options.queries, ...range, step: 60_000 }, viewer.cookie);
    expect(sum(requests.series[0])).toBe(2);
    const stream = await h.api('POST', '/logs/search', { ...range, query: widget('errors').options.query, limit: widget('errors').options.limit }, viewer.cookie);
    expect(stream.logs.map((l: Json) => l.message).sort()).toEqual([0, 1, 2, 3, 4].map((i) => `card declined ${i}`));
  });
});

describe('SLO burn to page', () => {
  it('pages the service when an SLO burns its budget, even though its monitor does not page', async () => {
    const serviceId = await service('Search');
    const monitor = await h.api('POST', '/monitors', { type: 'http', name: 'Search API', intervalSeconds: 60, config: { url: `${target.url}/search` } });
    for (let i = 0; i < 3; i++) await probe(monitor.id);
    expect(await alertsOf(monitor.id)).toEqual([]);

    const slo = await h.api('POST', '/slos', { name: 'Search availability', monitorIds: [monitor.id], target: 99, windowDays: 7, serviceId, burnAlert: true });
    await sloTick(h.opsvorn.ctx, { now: Date.now() + 1000, budgetMs: 0 });
    const burning = await serviceAlerts(serviceId);
    expect(burning).toHaveLength(1);
    expect(burning[0]).toMatchObject({ status: 'triggered', source: 'slo', serviceId });
    expect(burning[0]!.summary).toContain('Search availability');
    expect(await pagesOf(burning[0]!.id)).toEqual([ana.id]);
    const delivered = () => hooks.received.filter((p) => p.alertId === burning[0]!.id || p.alertIds?.includes(burning[0]!.id));
    await dispatchOnce(h.opsvorn.ctx);
    expect(delivered()).toHaveLength(1);

    // The next tick keeps the one page open instead of paging again.
    await sloTick(h.opsvorn.ctx, { now: Date.now() + 2000, budgetMs: 0 });
    await dispatchOnce(h.opsvorn.ctx);
    expect(await serviceAlerts(serviceId)).toHaveLength(1);
    expect(await pagesOf(burning[0]!.id)).toEqual([ana.id]);
    expect(delivered()).toHaveLength(1);
    const detail = await h.api('GET', `/slos/${slo.id}`, undefined, viewer.cookie);
    expect(detail.id).toBe(slo.id);
  });

  describe('published CVE notices', () => {
    it('filters the catalog, groups aliases and delivers one SMS and one email per subscribed channel through the real dispatcher', async () => {
      const ctx = h.opsvorn.ctx;
      const published = new Date(Date.now() - 3600_000);
      const base = { summary: 'Example component bulletin', severity: 'high', published };
      await ctx.db.insert(appsecVulns).values([
        { ...base, id: 'SAMPLE-1', aliases: ['CVE-2099-1111', 'OTHER-12'] },
        { ...base, id: 'CVE-2099-1111', severity: 'critical' },
        { ...base, id: 'CVE-2099-2222', severity: 'low' },
        { ...base, id: 'CVE-2099-3333', withdrawn: new Date() },
        { ...base, id: 'CVE-2099-4444', published: new Date(Date.now() - 8 * 86400_000) },
        { ...base, id: 'CVE-2099-5555', summary: 'Other bulletin' },
        { ...base, id: 'CVE-2099-6666', published: new Date(Date.now() + 86400_000) },
      ]);
      const channel = async (type: string, from: string, to: string) => (await h.api('POST', '/channels', {
        name: `CVE ${type}`, type, config: { from, to, apiKey: 'local-test-only', apiUrl: hooks.url },
      })).id;
      const sms = await channel('telnyx', '+12025550101', '+12025550102');
      const mail = await channel('resend', 'notices@example.test', 'team@example.test');
      const filter = { minSeverity: 'high', keywords: ['EXAMPLE'] };
      const cveNotices = { ...filter, enabled: true, channelIds: [sms, mail, mail] };
      const voice = await h.api('POST', '/channels', { name: 'Paging only', type: 'twilio_voice', config: { phone: '+12025550103' }, enabled: true });
      expect(await queueCveNotices(ctx)).toBe(0);
      expect((await h.apiRaw('PUT', '/appsec/settings', { cveNotices }, viewer.cookie)).statusCode).toBe(403);
      expect((await h.apiRaw('PUT', '/appsec/settings', { cveNotices: { enabled: true } })).statusCode).toBe(400);
      expect((await h.apiRaw('PUT', '/appsec/settings', { cveNotices: { enabled: true, channelIds: [voice.id] } })).statusCode).toBe(400);
      const sample = await h.api('POST', '/appsec/cve-notices/preview', filter);
      expect(sample).toMatchObject({ total: 1, items: [{ id: 'CVE-2099-1111', severity: 'critical' }] });
      await h.api('PUT', '/appsec/settings', { cveNotices });
      const start = hooks.received.length;
      expect(await queueCveNotices(ctx)).toBe(2);
      expect(await queueCveNotices(ctx)).toBe(0);
      await dispatchOnce(ctx);
      const sent = hooks.received.slice(start).filter((r) => ['/v2/messages', '/emails'].includes(r.recipient));
      expect(sent).toHaveLength(2);
      expect(sent.find((r) => r.recipient === '/v2/messages')).toMatchObject({ to: '+12025550102', text: expect.stringContaining('CVE-2099-1111') });
      expect(sent.find((r) => r.recipient === '/emails')).toMatchObject({ to: ['team@example.test'], text: expect.stringContaining('https://nvd.nist.gov/vuln/detail/CVE-2099-1111') });
      expect(JSON.stringify(sent)).not.toMatch(/CVE-2099-[23456]|local-test-only|Example component/);
      expect(await queueCveNotices(ctx)).toBe(0);
      await ctx.db.insert(appsecVulns).values({ ...base, id: 'CVE-2099-7777' });
      expect(await queueCveNotices(ctx)).toBe(2);
      hooks.failOnce = '/emails';
      await dispatchOnce(ctx);
      const failed = await ctx.db.select().from(notifications).where(and(eq(notifications.channelId, mail), eq(notifications.status, 'pending')));
      expect(failed).toMatchObject([{ kind: 'cve_notice', attempts: 1 }]);
      expect(await queueCveNotices(ctx)).toBe(0);
      await ctx.db.update(notifications).set({ scheduledAt: new Date(Date.now() - 1000) }).where(eq(notifications.id, failed[0]!.id));
      await dispatchOnce(ctx);
      const attempts = hooks.received.filter((r) => r.text?.includes('CVE-2099-7777'));
      expect(attempts.filter((r) => r.recipient === '/emails')).toHaveLength(2);
      expect(attempts.filter((r) => r.recipient === '/v2/messages')).toHaveLength(1);
      await ctx.db.insert(appsecVulns).values({ ...base, id: 'CVE-2099-8888' });
      expect(await queueCveNotices(ctx)).toBe(2);
      await h.api('PUT', '/appsec/settings', { cveNotices: { enabled: false } });
      await dispatchOnce(ctx);
      expect(hooks.received.some((r) => r.text?.includes('CVE-2099-8888'))).toBe(false);
    });
  });
});
