// RPA over the REST API: versioned bots, runs of API bots (in process and on a private location),
// webhooks, approvals, datasets, the vault, work queues, schedules and alert triggers, and paging.
// Bots call the local "Acme back office" (scripts/demo-rpa.ts) on 127.0.0.1, never a real site.
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPortal, type Portal } from '../scripts/demo-rpa';
import { createOpsvorn } from '../src/app';
import { rpaApprovals, rpaRuns, rpaTriggers } from '../src/db/schema';
import { sleep } from '../src/lib/util';
import { checkDeadlines, dispatchRuns, expireApprovals } from '../src/rpa/engine';
import { fireSchedules, pollAlerts, pumpQueues } from '../src/rpa/triggers';
import { TaskRunner } from '../src/runner/task-runner';
import type { RpaDefinition, RpaStep } from '../src/shared/rpa';

type Json = Record<string, any>;
interface Account {
  id: string;
  cookie: string;
}
interface CallOptions {
  body?: unknown;
  /** Who calls (default: the responder); null for no session. */
  as?: Account | null;
  token?: string;
  headers?: Record<string, string>;
}

const API_KEY = 'acme-report-key-6f1c2b';
const FINAL = ['succeeded', 'failed', 'cancelled', 'timed_out'];

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let portal: Portal;
let owner: Account;
let admin: Account;
let responder: Account;
let viewer: Account;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: CallOptions = {}) {
  const as = opts.as === undefined ? responder : opts.as;
  return opsvorn.app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') || url.startsWith('/hooks/') ? url : `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: {
      ...(as && !opts.token ? { cookie: as.cookie } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    },
  });
}

async function ok<T = Json>(method: string, url: string, opts: CallOptions = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : null) as T;
}

async function fail(method: string, url: string, opts: CallOptions = {}): Promise<{ status: number; error: string }> {
  const res = await call(method, url, opts);
  let error = '';
  try {
    error = String(res.json().error ?? '');
  } catch {
    error = res.body;
  }
  return { status: res.statusCode, error };
}

async function addUser(name: string, role: 'admin' | 'responder' | 'viewer'): Promise<Account> {
  const email = `${name.toLowerCase()}@example.com`;
  const password = `${name.toLowerCase()}-password`;
  const { user } = await ok('POST', '/users', { as: owner, body: { name, email, role, password } });
  const res = await call('POST', '/auth/login', { as: null, body: { email, password } });
  return { id: user.id, cookie: cookieOf(res) };
}

const step = (id: string, type: string, args: Record<string, unknown> = {}, more: Partial<RpaStep> = {}): RpaStep => ({ id, type: type as RpaStep['type'], args, ...more });
const def = (steps: RpaStep[], extra: Partial<RpaDefinition> = {}): RpaDefinition => ({ inputs: [], outputs: [], ...extra, steps });

const createBot = (name: string, draft: RpaDefinition, extra: Json = {}) => ok('POST', '/rpa/bots', { body: { name, draft, ...extra } });

async function publishedBot(name: string, draft: RpaDefinition, extra: Json = {}): Promise<Json> {
  const bot = await createBot(name, draft, extra);
  return ok('POST', `/rpa/bots/${bot.id}/publish`, { body: { note: 'First version' } });
}

/** Starts a run and waits (server side) until it ends or pauses. */
const runNow = (botId: string, inputs: Json = {}, opts: CallOptions = {}) => ok('POST', `/rpa/bots/${botId}/runs?wait=20`, { body: { inputs }, ...opts });

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 15_000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

const waitRun = (id: string, statuses = FINAL) =>
  waitFor(
    async () => {
      const run = await ok('GET', `/rpa/runs/${id}`);
      return statuses.includes(run.status) ? run : null;
    },
    20_000,
    `run ${id} to reach ${statuses.join('/')}`,
  );

const openAlerts = async (serviceId: string, dedupKey: string): Promise<Json[]> =>
  (await ok('GET', `/alerts?serviceId=${serviceId}&status=open`)).items.filter((a: Json) => a.dedupKey === dedupKey);

const nonEmpty = <T>(list: T[]): T[] | null => (list.length ? list : null);

const ordersBot = () =>
  def([step('h1', 'http', { url: '{{ env.PORTAL_URL }}/api/storefront/orders', var: 'res' }), step('o1', 'output', { name: 'orders', value: 'res.body.orders' })], {
    outputs: [{ name: 'orders' }],
  });

beforeAll(async () => {
  portal = await startPortal({ apiKey: API_KEY });
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  // Runs dispatch on the leader; this instance runs without the engine, so it is never elected.
  opsvorn.ctx.isLeader = () => true;
  const res = await call('POST', '/auth/setup', { as: null, body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } });
  expect(res.statusCode).toBe(200);
  owner = { id: res.json().user.id, cookie: cookieOf(res) };
  admin = await addUser('Adam', 'admin');
  responder = await addUser('Rita', 'responder');
  viewer = await addUser('Vic', 'viewer');
  await ok('PUT', '/rpa/env', { as: admin, body: { vars: { PORTAL_URL: portal.url, REGION: 'eu' } } });
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
  await portal?.close();
});

describe('bots and versions', () => {
  it('publishes versions, refuses stale or invalid saves, diffs and rolls back', async () => {
    expect((await fail('POST', '/rpa/bots', { as: viewer, body: { name: 'Nope' } })).status).toBe(403);
    const draft = ordersBot();
    const bot = await createBot('Storefront orders', draft, { tags: ['shop'], ownerTeam: 'Commerce' });
    expect(bot).toMatchObject({ name: 'Storefront orders', slug: 'storefront-orders', kind: 'api', publishedVersion: null, enabled: true, tags: ['shop'], ownerTeam: 'Commerce' });
    expect(await fail('POST', `/rpa/bots/${bot.id}/runs`, { body: {} })).toMatchObject({ status: 409, error: 'Publish "Storefront orders" before running it' });

    const broken = await createBot('Broken', def([step('h1', 'http', { method: 'GET' })]));
    expect(await fail('POST', `/rpa/bots/${broken.id}/publish`, { body: {} })).toEqual({ status: 400, error: 'Fix this problem before publishing: URL is required' });

    const v1 = await ok('POST', `/rpa/bots/${bot.id}/publish`, { body: { note: 'First version' } });
    expect(v1).toMatchObject({ publishedVersion: 1, draftChanged: false });
    expect(await fail('POST', `/rpa/bots/${bot.id}/publish`, { body: {} })).toEqual({ status: 409, error: 'Nothing changed since version 1' });

    const withLog = { ...draft, steps: [...draft.steps, step('l1', 'log', { message: 'Orders: {{ res.body.orders }}' })] };
    const edited = await ok('PATCH', `/rpa/bots/${bot.id}`, { body: { draft: withLog, expectedUpdatedAt: v1.updatedAt } });
    expect(edited.draftChanged).toBe(true);
    // A second editor that opened the bot before that save is refused instead of overwriting it.
    expect((await fail('PATCH', `/rpa/bots/${bot.id}`, { body: { name: 'Renamed', expectedUpdatedAt: v1.updatedAt } })).status).toBe(409);

    const diff = await ok('GET', `/rpa/bots/${bot.id}/diff`);
    expect(diff).toMatchObject({ from: 'Version 1', to: 'Draft' });
    expect(diff.changes).toEqual([expect.objectContaining({ kind: 'added', stepId: 'l1' })]);
    await ok('POST', `/rpa/bots/${bot.id}/publish`, { body: { note: 'Log the count' } });
    const versions = await ok<Json[]>('GET', `/rpa/bots/${bot.id}/versions`);
    expect(versions.map((v) => [v.version, v.note, v.publishedByName, v.stepCount])).toEqual([
      [2, 'Log the count', 'Rita', 3],
      [1, 'First version', 'Rita', 2],
    ]);
    expect((await ok('GET', `/rpa/bots/${bot.id}/versions/1`)).definition.steps).toHaveLength(2);

    const rolled = await ok('POST', `/rpa/bots/${bot.id}/rollback`, { body: { version: 1 } });
    expect(rolled.publishedVersion).toBe(3);
    // The draft had no unpublished work, so it follows the rollback.
    expect(rolled.draft.steps.map((s: Json) => s.id)).toEqual(['h1', 'o1']);
    expect((await ok<Json[]>('GET', `/rpa/bots/${bot.id}/versions`))[0]!.note).toBe('Rollback to version 1');
    expect((await fail('POST', `/rpa/bots/${bot.id}/rollback`, { body: { version: 3 } })).status).toBe(409);
  });

  it('starts bots from templates, clones them and moves them between instances', async () => {
    expect((await ok<Json[]>('GET', '/rpa/templates', { as: viewer })).length).toBeGreaterThanOrEqual(7);
    expect((await fail('POST', '/rpa/bots', { body: { name: 'X', templateId: 'nope' } })).status).toBe(400);
    const tpl = await ok('POST', '/rpa/bots', { body: { name: 'Order drift', templateId: 'reconcile-orders' } });
    expect(tpl.kind).toBe('browser');
    expect(tpl.draft.steps.length).toBeGreaterThan(5);
    // Template schedules start disabled.
    expect(tpl.triggers).toEqual([expect.objectContaining({ type: 'schedule', enabled: false })]);
    const hook = await ok('POST', `/rpa/bots/${tpl.id}/triggers`, { body: { type: 'webhook', name: 'From CI' } });

    const res = await call('GET', `/rpa/bots/${tpl.id}/export`);
    expect(res.headers['content-disposition']).toContain('order-drift.opsvorn-bot.json');
    const doc = res.json();
    expect(doc).toMatchObject({ format: 'opsvorn.rpa.bot', version: 1, bot: { name: 'Order drift' } });
    expect(doc.triggers.map((t: Json) => t.type).sort()).toEqual(['schedule', 'webhook']);
    expect(res.body).not.toContain(hook.token);

    const imported = await ok('POST', '/rpa/bots/import', { body: { ...doc, format: 'opsvorn.rpa.bot', name: 'Order drift (staging)' } });
    expect(imported.bot).toMatchObject({ name: 'Order drift (staging)', publishedVersion: null });
    expect(imported.bot.draft).toEqual(tpl.draft);
    expect(imported.bot.triggers.every((t: Json) => !t.enabled)).toBe(true);
    expect(imported.warnings).toContain('Imported triggers are disabled: enable them after publishing the bot');
    expect(imported.tokens).toHaveLength(1);
    expect(imported.tokens[0].url).toBe(`http://opsvorn.test/hooks/rpa/${imported.bot.id}/${imported.tokens[0].token}`);

    const copy = await ok('POST', `/rpa/bots/${tpl.id}/clone`, { body: {} });
    expect(copy).toMatchObject({ name: 'Order drift (copy)', publishedVersion: null, triggers: [] });
    expect(copy.draft).toEqual(tpl.draft);
    expect(await call('DELETE', `/rpa/bots/${copy.id}`).then((r) => r.statusCode)).toBe(204);
    expect((await fail('GET', `/rpa/bots/${copy.id}`)).status).toBe(404);
  });
});

describe('runs', () => {
  let reportBot: Json;
  let firstRun: Json;

  it('runs an API bot with env, vault and inputs, and records steps, logs and telemetry', async () => {
    expect((await fail('PUT', '/rpa/env', { body: { vars: { A: '1' } } })).status).toBe(403);
    expect((await ok('GET', '/rpa/env', { as: viewer })).vars).toEqual({ PORTAL_URL: portal.url, REGION: 'eu' });
    await ok('POST', '/rpa/vault', { as: admin, body: { name: 'acme_api', type: 'apiKey', fields: { key: API_KEY }, description: 'Orders report API' } });

    reportBot = await publishedBot(
      'Orders report',
      def(
        [
          step('h1', 'http', { url: '{{ env.PORTAL_URL }}/admin/api/orders-report?date={{ inputs.day }}', headers: { authorization: 'Bearer {{ vault.acme_api.key }}' }, var: 'report' }),
          step('h2', 'http', { url: '{{ env.PORTAL_URL }}/api/storefront/orders?date={{ inputs.day }}', var: 'shop' }),
          step('s1', 'set', { var: 'difference', value: 'abs(report.body.total - shop.body.orders)' }),
          step('o1', 'output', { name: 'total', value: 'report.body.total' }),
          step('o2', 'output', { name: 'channels', value: "pluck(report.body.channels, 'channel')" }),
          step('o3', 'output', { name: 'difference', value: 'difference' }),
          step('l1', 'log', { message: 'Report {{ inputs.day }} ({{ env.REGION }}) read with key {{ vault.acme_api.key }}' }),
          step('i1', 'if', { condition: 'difference > inputs.tolerance' }, { blocks: { then: [step('x1', 'stop', { status: 'failed', message: 'Drift of {{ difference }} orders' })] } }),
        ],
        {
          inputs: [
            { name: 'day', type: 'string', default: '2026-12-14' },
            { name: 'tolerance', type: 'number', default: 0 },
          ],
          outputs: [{ name: 'total' }, { name: 'channels' }, { name: 'difference' }],
        },
      ),
    );
    firstRun = await runNow(reportBot.id);
    expect(firstRun).toMatchObject({ status: 'succeeded', number: 1, version: 1, trigger: 'manual', error: null, inputs: { day: '2026-12-14', tolerance: 0 } });
    expect(firstRun.outputs).toEqual({ total: 1287, channels: ['web', 'ios', 'android'], difference: 0 });

    const detail = await ok('GET', `/rpa/runs/${firstRun.id}`);
    expect(detail.steps.map((s: Json) => s.stepId)).toEqual(['h1', 'h2', 's1', 'o1', 'o2', 'o3', 'l1', 'i1']);
    expect(detail.steps.filter((s: Json) => s.status === 'failed')).toEqual([]);
    expect(detail.logs.map((l: Json) => l.message)).toContainEqual(expect.stringMatching(/^Report 2026-12-14 \(eu\) read with key \S+$/));
    // Vault values never leave the run: not in logs, step details, outputs or the definition.
    expect(JSON.stringify(detail)).not.toContain(API_KEY);
    expect((await ok('GET', `/rpa/vault`, { as: viewer })).map((v: Json) => [v.name, v.fields, v.usedBy.map((b: Json) => b.name)])).toEqual([['acme_api', ['key'], ['Orders report']]]);

    // Every run is a trace (with a log line and metrics) of the service "rpa-<slug>"-style name.
    const trace = await waitFor(async () => {
      const res = await call('GET', `/apm/traces/${firstRun.traceId}`, { as: viewer });
      return res.statusCode === 200 ? res.json() : null;
    });
    expect(JSON.stringify(trace)).toContain('rpa.run');

    expect(await fail('POST', `/rpa/bots/${reportBot.id}/runs`, { body: { inputs: { tolerance: 'lots' } } })).toMatchObject({ status: 400 });
    const drift = await runNow(reportBot.id, { tolerance: -1 });
    expect(drift).toMatchObject({ status: 'failed', error: 'Drift of 0 orders', errorStepId: 'x1' });
    // No service: the failure cannot page anyone, and the run says so.
    await waitFor(
      async () => (await ok('GET', `/rpa/runs/${drift.id}`)).logs.some((l: Json) => l.message === 'Not paging: link the bot to a service (Settings → Alerting) to page its on-call'),
      5000,
      'the "Not paging" log',
    );
  });

  it('reruns, lists and starts runs with API keys', async () => {
    const rerun = await ok('POST', `/rpa/runs/${firstRun.id}/rerun`, { body: {} });
    expect(rerun).toMatchObject({ trigger: 'rerun', rerunOf: firstRun.id, version: 1 });
    expect(await waitRun(rerun.id)).toMatchObject({ status: 'succeeded', outputs: firstRun.outputs });

    const { token } = await ok('POST', '/api-keys', { as: admin, body: { name: 'ci', role: 'responder' } });
    const viaKey = await runNow(reportBot.id, { day: '2026-12-13' }, { as: null, token });
    expect(viaKey).toMatchObject({ status: 'succeeded', trigger: 'api', inputs: { day: '2026-12-13' } });

    const all = await ok<Json[]>('GET', `/rpa/runs?botId=${reportBot.id}`, { as: viewer });
    expect(all.map((r) => r.number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect((await ok<Json[]>('GET', `/rpa/runs?botId=${reportBot.id}&status=failed`)).map((r) => r.number)).toEqual([2]);
    expect((await ok<Json[]>('GET', `/rpa/runs?botId=${reportBot.id}&trigger=api`)).map((r) => r.id)).toEqual([viaKey.id]);
    const diff = await ok('GET', `/rpa/runs/${viaKey.id}/diff`);
    expect(diff.baseRun?.id).toBeTruthy();

    const [listed] = (await ok<Json[]>('GET', '/rpa/bots')).filter((b) => b.id === reportBot.id);
    expect(listed).toMatchObject({ stats: { runs: 4, succeeded: 3, failed: 1 }, lastRun: { id: viaKey.id, status: 'succeeded' } });
    const health = await ok('GET', `/rpa/bots/${reportBot.id}/health`, { as: viewer });
    expect(health).toMatchObject({ runs: 4, succeeded: 3, failed: 1, successRate: 0.75 });
    expect(health.failuresByStep).toEqual([expect.objectContaining({ stepId: 'x1', count: 1, lastError: 'Drift of 0 orders' })]);
    const overview = await ok('GET', '/rpa/overview', { as: viewer });
    expect(overview.runs24h).toBeGreaterThanOrEqual(4);
    expect(overview.failed24h).toBeGreaterThanOrEqual(1);
  });

  it('debugs drafts without publishing, and cancels queued and running runs', async () => {
    const slow = await createBot('Slow bot', def([step('w1', 'wait', { ms: '20000' }), step('o1', 'output', { name: 'done', value: 'true' })], { outputs: [{ name: 'done' }] }), {
      settings: { concurrency: 1 },
    });
    // A debug run executes the draft (here up to a step) and never needs a published version.
    const dbg = await ok('POST', `/rpa/bots/${slow.id}/debug`, { body: { definition: def([step('s1', 'set', { var: 'x', value: '41 + 1' }), step('o1', 'output', { name: 'x', value: 'x' })]) } });
    expect(await waitRun(dbg.id)).toMatchObject({ status: 'succeeded', trigger: 'debug', version: null, outputs: { x: 42 } });
    expect((await ok<Json[]>('GET', `/rpa/runs?botId=${slow.id}`)).length).toBe(0);
    expect((await ok<Json[]>('GET', `/rpa/runs?botId=${slow.id}&includeDebug=true`)).length).toBe(1);

    await ok('POST', `/rpa/bots/${slow.id}/publish`, { body: {} });
    const first = await ok('POST', `/rpa/bots/${slow.id}/runs`, { body: {} });
    const second = await ok('POST', `/rpa/bots/${slow.id}/runs`, { body: {} });
    await waitRun(first.id, ['running']);
    // Concurrency 1: the second run waits its turn; disabling the bot cancels it.
    expect((await ok('GET', `/rpa/runs/${second.id}`)).status).toBe('queued');
    await ok('PATCH', `/rpa/bots/${slow.id}`, { body: { enabled: false } });
    expect(await waitRun(second.id)).toMatchObject({ status: 'cancelled' });
    expect(await fail('POST', `/rpa/bots/${slow.id}/runs`, { body: {} })).toMatchObject({ status: 409, error: 'The bot "Slow bot" is disabled' });

    expect(await ok('POST', `/rpa/runs/${first.id}/cancel`, { body: {} })).toEqual({ status: 'stopping' });
    const stopped = await waitRun(first.id);
    expect(stopped).toMatchObject({ status: 'cancelled', error: 'Cancelled by Rita' });
    expect(stopped.durationMs).toBeLessThan(15_000);
    expect((await fail('POST', `/rpa/runs/${first.id}/cancel`, { body: {} })).status).toBe(409);
  });

  it('runs on a private location through a runner', async () => {
    const { token } = await ok('POST', '/locations', { as: owner, body: { id: 'lab', name: 'Lab' } });
    const bot = await publishedBot('Lab orders', ordersBot(), { settings: { locationId: 'lab' } });
    const run = await ok('POST', `/rpa/bots/${bot.id}/runs`, { body: {} });
    // It waits for a runner of that location to pick it up.
    expect(run.locationId).toBe('lab');

    const runner = new TaskRunner({
      concurrency: 2,
      heartbeatMs: 50,
      flushMs: 20,
      log: () => {},
      async send(events) {
        const res = await call('POST', '/runner/task-events', { as: null, token, body: { events } });
        if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}`);
        return res.json();
      },
    });
    try {
      const polled = await waitFor(async () => {
        const res = (await call('POST', '/runner/poll', { as: null, token, body: { waitMs: 0, tasks: runner.free } })).json();
        return res.tasks?.length ? res : null;
      });
      expect(polled.tasks).toEqual([expect.objectContaining({ kind: 'rpa' })]);
      for (const t of polled.tasks) runner.start(t);
      expect(await waitRun(run.id)).toMatchObject({ status: 'succeeded', locationId: 'lab', outputs: { orders: 1287 } });
    } finally {
      await runner.stop(1000);
    }
  });
});

describe('paging', () => {
  it('pages the service on failure, resolves on success and retries before paging', async () => {
    const service = await ok('POST', '/services', { as: admin, body: { name: 'Payments' } });
    const bot = await publishedBot('Payout watcher', ordersBot(), { serviceId: service.id });
    const key = `rpa:${bot.id}`;
    portal.state.down = true;
    try {
      const failed = await runNow(bot.id);
      expect(failed.status).toBe('failed');
      expect(failed.error).toContain('answered 503');
      const [alert] = await waitFor(async () => nonEmpty(await openAlerts(service.id, key)), 5000, 'the alert');
      expect(alert).toMatchObject({ summary: 'RPA bot "Payout watcher" failed', severity: 'high', source: 'rpa' });
      expect(alert!.details).toContain(`Run: http://opsvorn.test/rpa/runs/${failed.id}`);
      // A second failure bumps the same alert instead of paging again.
      const again = await runNow(bot.id);
      await waitFor(async () => (await ok('GET', `/rpa/bots/${bot.id}`)).lastRun?.id === again.id, 5000, 'the second failure');
      await sleep(100);
      expect((await openAlerts(service.id, key)).map((a) => a.id)).toEqual([alert!.id]);
    } finally {
      portal.state.down = false;
    }
    expect(await runNow(bot.id)).toMatchObject({ status: 'succeeded', outputs: { orders: 1287 } });
    await waitFor(async () => (await openAlerts(service.id, key)).length === 0, 5000, 'the alert to resolve');

    await ok('PATCH', `/rpa/bots/${bot.id}`, { body: { settings: { retry: { maxAttempts: 2, backoffSec: 600 } } } });
    portal.state.down = true;
    try {
      const first = await runNow(bot.id);
      expect(first).toMatchObject({ status: 'failed', attempt: 1 });
      await waitFor(async () => (await ok('GET', `/rpa/runs/${first.id}`)).logs.some((l: Json) => l.message === 'Retrying in 600s (attempt 2 of 2)'), 5000, 'the retry log');
      const retry = await waitFor(async () => (await ok<Json[]>('GET', `/rpa/runs?botId=${bot.id}&trigger=retry`))[0], 5000, 'the retry run');
      expect(retry).toMatchObject({ status: 'queued', attempt: 2, retryOf: first.id });
      // The first attempt does not page: the retry may still succeed.
      await dispatchRuns(opsvorn.ctx);
      expect((await ok('GET', `/rpa/runs/${retry.id}`)).status).toBe('queued');
      expect(await openAlerts(service.id, key)).toEqual([]);
      // Skip the backoff.
      await opsvorn.ctx.db.update(rpaRuns).set({ notBefore: new Date() }).where(eq(rpaRuns.id, retry.id));
      await dispatchRuns(opsvorn.ctx);
      expect(await waitRun(retry.id)).toMatchObject({ status: 'failed', attempt: 2 });
      // Only the last attempt pages.
      const paged = await waitFor(async () => nonEmpty(await openAlerts(service.id, key)), 5000, 'the alert after the last attempt');
      expect(paged.map((a) => [a.summary, a.meta.runId])).toEqual([['RPA bot "Payout watcher" failed', retry.id]]);
      expect((await ok('GET', `/rpa/runs/${retry.id}`)).retries.map((r: Json) => [r.id, r.attempt])).toEqual([
        [first.id, 1],
        [retry.id, 2],
      ]);
    } finally {
      portal.state.down = false;
    }
  });

  it('pages a missed deadline once per period and resolves it when a run succeeds, even late', async () => {
    const service = await ok('POST', '/services', { as: admin, body: { name: 'Finance ops' } });
    const sla = { type: 'deadline', time: '07:00', timezone: 'Europe/London', days: [1, 2, 3, 4, 5] };
    const bot = await publishedBot('Morning payouts', ordersBot(), { serviceId: service.id, settings: { sla } });
    const key = `rpa:${bot.id}:sla`;
    const london = (iso: string) => DateTime.fromISO(iso, { zone: 'Europe/London' }) as DateTime<true>;
    // 2026-12-15 is a Tuesday and 2026-12-19 a Saturday.
    expect(await checkDeadlines(opsvorn.ctx, london('2026-12-15T06:59'))).toBe(0);
    expect(await checkDeadlines(opsvorn.ctx, london('2026-12-19T08:00'))).toBe(0);
    expect(await checkDeadlines(opsvorn.ctx, london('2026-12-15T07:01'))).toBe(1);
    const [alert] = await openAlerts(service.id, key);
    expect(alert).toMatchObject({ summary: 'RPA bot "Morning payouts" missed its SLA: no successful run by 07:00 Europe/London', severity: 'high', source: 'rpa' });
    expect(alert!.details).toContain('The bot must succeed by 07:00 (Europe/London) on 2026-12-15.');
    // Each period is checked once.
    expect(await checkDeadlines(opsvorn.ctx, london('2026-12-15T09:30'))).toBe(0);
    expect(await openAlerts(service.id, key)).toHaveLength(1);
    expect(await runNow(bot.id)).toMatchObject({ status: 'succeeded' });
    await waitFor(async () => (await openAlerts(service.id, key)).length === 0, 5000, 'the SLA alert to resolve');
  });
});

describe('triggers', () => {
  it('starts runs from webhooks with token paths, header tokens, forms and query strings', async () => {
    const bot = await publishedBot(
      'Refund webhook',
      def([step('o1', 'output', { name: 'echo', value: "inputs.orderId + ':' + string(inputs.amount)" })], {
        inputs: [
          { name: 'orderId', type: 'string', required: true },
          { name: 'amount', type: 'number', default: 0 },
        ],
        outputs: [{ name: 'echo' }],
      }),
    );
    const mapped = await ok('POST', `/rpa/bots/${bot.id}/triggers`, { body: { type: 'webhook', name: 'Shop', config: { mapping: { orderId: '$.order.id' } } } });
    expect(mapped.url).toBe(`http://opsvorn.test/hooks/rpa/${bot.id}/${mapped.token}`);
    expect(mapped.tokenPrefix).toBe(mapped.token.slice(0, 10));
    const plain = await ok('POST', `/rpa/bots/${bot.id}/triggers`, { body: { type: 'webhook', name: 'Forms' } });

    const hook = (path: string, body: unknown, headers: Record<string, string> = {}) => call('POST', path, { as: null, body, headers });
    const r1 = await hook(`/hooks/rpa/${bot.id}/${mapped.token}?wait=10`, { order: { id: 'A-1' }, amount: 12.5 });
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toMatchObject({ status: 'succeeded', outputs: { echo: 'A-1:12.5' }, error: null });
    expect(r1.json().url).toBe(`http://opsvorn.test/rpa/runs/${r1.json().id}`);

    const r2 = await hook(`/hooks/rpa/${bot.id}`, { order: { id: 'B-2' } }, { 'x-opsvorn-token': mapped.token });
    expect(r2.statusCode).toBe(202);
    expect(await waitRun(r2.json().id)).toMatchObject({ status: 'succeeded', trigger: 'webhook', outputs: { echo: 'B-2:0' } });
    const r3 = await hook(`/hooks/rpa/${bot.id}?wait=10`, { order: { id: 'B-3' } }, { authorization: `Bearer ${mapped.token}` });
    expect(r3.json()).toMatchObject({ status: 'succeeded', outputs: { echo: 'B-3:0' } });

    const form = await hook(`/hooks/rpa/${bot.id}/${plain.token}?wait=10`, 'orderId=C-3&amount=7', { 'content-type': 'application/x-www-form-urlencoded' });
    expect(form.json()).toMatchObject({ status: 'succeeded', outputs: { echo: 'C-3:7' } });
    const query = await hook(`/hooks/rpa/${bot.id}/${plain.token}?wait=10&orderId=D-4`, {});
    expect(query.json()).toMatchObject({ status: 'succeeded', outputs: { echo: 'D-4:0' } });
    expect((await hook(`/hooks/rpa/${bot.id}/${plain.token}`, { amount: 1 })).statusCode).toBe(400);
    expect((await ok<Json[]>('GET', `/rpa/bots/${bot.id}/triggers`)).find((t) => t.id === plain.id)?.lastError).toMatch(/orderId/);

    expect((await hook(`/hooks/rpa/${bot.id}/vrpa_wrong`, {})).statusCode).toBe(404);
    expect((await hook(`/hooks/rpa/${bot.id}`, {})).statusCode).toBe(404);
    const rotated = await ok('POST', `/rpa/triggers/${mapped.id}/rotate`, { body: {} });
    expect(rotated.token).not.toBe(mapped.token);
    expect((await hook(`/hooks/rpa/${bot.id}/${mapped.token}`, { order: { id: 'E-5' } })).statusCode).toBe(404);
    expect((await hook(`/hooks/rpa/${bot.id}/${rotated.token}`, { order: { id: 'E-5' } })).statusCode).toBe(202);
    await ok('PATCH', `/rpa/triggers/${plain.id}`, { body: { enabled: false } });
    expect((await hook(`/hooks/rpa/${bot.id}/${plain.token}`, { orderId: 'F-6' })).statusCode).toBe(404);
    expect((await fail('PATCH', `/rpa/triggers/${plain.id}`, { as: viewer, body: { enabled: true } })).status).toBe(403);
  });

  it('fires schedules and alert triggers', async () => {
    const preview = await ok('POST', '/rpa/schedules/preview', { as: viewer, body: { cron: '0 9 * * 1-5', timezone: 'Europe/Berlin', count: 3 } });
    expect(preview).toMatchObject({ ok: true, timezone: 'Europe/Berlin' });
    expect(preview.times).toHaveLength(3);
    expect((await ok('POST', '/rpa/schedules/preview', { body: { cron: 'every day' } })).ok).toBe(false);

    const bot = await publishedBot(
      'Morning sync',
      def([step('o1', 'output', { name: 'reason', value: 'inputs.reason' })], { inputs: [{ name: 'reason', type: 'string', default: 'manual' }], outputs: [{ name: 'reason' }] }),
    );
    expect((await fail('POST', `/rpa/bots/${bot.id}/triggers`, { body: { type: 'schedule', config: { cron: '61 * * * *' } } })).status).toBe(400);
    const schedule = await ok('POST', `/rpa/bots/${bot.id}/triggers`, { body: { type: 'schedule', config: { cron: '*/5 * * * *', timezone: 'UTC', inputs: { reason: 'schedule' } } } });
    await fireSchedules(opsvorn.ctx);
    const [armed] = await opsvorn.ctx.db.select().from(rpaTriggers).where(eq(rpaTriggers.id, schedule.id));
    expect(armed!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    await opsvorn.ctx.db
      .update(rpaTriggers)
      .set({ nextRunAt: new Date(Date.now() - 60_000) })
      .where(eq(rpaTriggers.id, schedule.id));
    expect(await fireSchedules(opsvorn.ctx)).toBe(1);
    const [scheduled] = await ok<Json[]>('GET', `/rpa/runs?botId=${bot.id}&trigger=schedule`);
    expect(await waitRun(scheduled!.id)).toMatchObject({ status: 'succeeded', outputs: { reason: 'schedule' } });
    const after = (await ok<Json[]>('GET', `/rpa/bots/${bot.id}/triggers`)).find((t) => t.id === schedule.id)!;
    expect(after.lastFiredAt).toBeTruthy();
    expect(after.lastError).toBeNull();

    const service = await ok('POST', '/services', { as: admin, body: { name: 'Database' } });
    await ok('POST', `/rpa/bots/${bot.id}/triggers`, {
      body: { type: 'alert', config: { serviceIds: [service.id], minSeverity: 'warning', match: 'disk', inputs: { reason: '{{ alert.summary }} ({{ alert.service }})' } } },
    });
    expect(await pollAlerts(opsvorn.ctx)).toBe(0);
    await ok('POST', '/alerts', { body: { serviceId: service.id, summary: 'CPU high on db-1', severity: 'high' } });
    await ok('POST', '/alerts', { body: { serviceId: service.id, summary: 'Disk almost full on db-1', severity: 'high' } });
    await ok('POST', '/alerts', { body: { serviceId: service.id, summary: 'Disk trend on db-2', severity: 'info' } });
    expect(await pollAlerts(opsvorn.ctx)).toBe(1);
    const [fromAlert] = await ok<Json[]>('GET', `/rpa/runs?botId=${bot.id}&trigger=alert`);
    expect(await waitRun(fromAlert!.id)).toMatchObject({ status: 'succeeded', outputs: { reason: 'Disk almost full on db-1 (Database)' } });
    expect(await pollAlerts(opsvorn.ctx)).toBe(0);
  });
});

describe('approvals', () => {
  let bot: Json;

  it('pauses a run for approval and resumes it when approved', async () => {
    bot = await publishedBot(
      'Restock approval',
      def(
        [
          step('s1', 'set', { var: 'order', value: '{ sku: inputs.sku, qty: inputs.qty }' }),
          step('ap', 'approval', { title: 'Order {{ order.qty }} × {{ order.sku }}?', data: 'order', timeoutMinutes: 60, onTimeout: 'reject' }),
          step('o1', 'output', { name: 'decision', value: "approval.approved ? 'ordered by ' + approval.by : 'skipped'" }),
          step('o2', 'output', { name: 'qty', value: 'order.qty' }),
        ],
        {
          inputs: [
            { name: 'sku', type: 'string', default: 'TEE-042' },
            { name: 'qty', type: 'number', default: 40 },
          ],
          outputs: [{ name: 'decision' }, { name: 'qty' }],
        },
      ),
    );
    const run = await runNow(bot.id);
    expect(run).toMatchObject({ status: 'waiting', message: 'Waiting for approval: Order 40 × TEE-042?' });
    const [pending] = await ok<Json[]>('GET', `/rpa/approvals?status=pending&botId=${bot.id}`, { as: viewer });
    expect(pending).toMatchObject({ runId: run.id, runNumber: 1, botName: 'Restock approval', stepId: 'ap', title: 'Order 40 × TEE-042?', data: { sku: 'TEE-042', qty: 40 }, status: 'pending', onTimeout: 'reject' });
    expect((await ok('GET', '/rpa/overview', { as: viewer })).pendingApprovals).toBe(1);

    expect((await fail('POST', `/rpa/approvals/${pending!.id}/decision`, { as: viewer, body: { approved: true } })).status).toBe(403);
    const decided = await ok('POST', `/rpa/approvals/${pending!.id}/decision`, { body: { approved: true, comment: 'Go ahead' } });
    expect(decided).toMatchObject({ status: 'approved', decidedByName: 'Rita', comment: 'Go ahead' });
    const done = await waitRun(run.id);
    expect(done).toMatchObject({ status: 'succeeded', outputs: { decision: 'ordered by Rita', qty: 40 } });
    const detail = await ok('GET', `/rpa/runs/${run.id}`);
    expect(detail.logs.map((l: Json) => l.message)).toContain('Approved by Rita: Go ahead');
    // The run resumes after the approval step instead of starting over.
    expect(detail.steps.filter((s: Json) => s.stepId === 's1')).toHaveLength(1);
    expect(detail.steps.filter((s: Json) => s.stepId === 'o1').map((s: Json) => s.status)).toEqual(['succeeded']);
    expect((await fail('POST', `/rpa/approvals/${pending!.id}/decision`, { body: { approved: false } })).status).toBe(409);
  });

  it('cancels the run when rejected or when nobody decides in time', async () => {
    const run = await runNow(bot.id, { qty: 400 });
    const [pending] = await ok<Json[]>('GET', `/rpa/approvals?status=pending&botId=${bot.id}`);
    await ok('POST', `/rpa/approvals/${pending!.id}/decision`, { body: { approved: false, comment: 'Too many' } });
    expect(await ok('GET', `/rpa/runs/${run.id}`)).toMatchObject({ status: 'cancelled', message: 'Rejected by Rita: Too many', error: 'Rejected by Rita: Too many', errorStepId: 'ap' });

    const late = await runNow(bot.id);
    const [waiting] = await ok<Json[]>('GET', `/rpa/approvals?status=pending&botId=${bot.id}`);
    await opsvorn.ctx.db
      .update(rpaApprovals)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(rpaApprovals.id, waiting!.id));
    expect(await expireApprovals(opsvorn.ctx)).toBe(1);
    expect(await ok('GET', `/rpa/runs/${late.id}`)).toMatchObject({
      status: 'cancelled',
      message: 'Nobody decided on "Order 40 × TEE-042?" in time; treated as rejected',
      error: 'Nobody decided on "Order 40 × TEE-042?" in time; treated as rejected',
    });
    expect((await ok('GET', `/rpa/approvals/${waiting!.id}`)).status).toBe('expired');
    expect(await ok<Json[]>('GET', `/rpa/approvals?status=pending&botId=${bot.id}`)).toEqual([]);
  });
});

describe('datasets', () => {
  it('imports, edits and exports CSV data and runs a bot once per row', async () => {
    const preview = await ok('POST', '/rpa/datasets/preview', { as: viewer, body: { csv: 'sku;qty\nMUG-001;10\n' } });
    expect(preview).toMatchObject({ delimiter: ';', total: 1, columns: [{ name: 'sku', type: 'string' }, { name: 'qty', type: 'number' }] });

    const ds = await ok('POST', '/rpa/datasets', { body: { name: 'Restock list', uniqueKey: 'sku', csv: 'sku,qty\nMUG-001,10\nTEE-042,40\n' } });
    expect(ds).toMatchObject({ name: 'Restock list', uniqueKey: 'sku', rowCount: 2, import: { inserted: 2, updated: 0 } });
    expect((await fail('POST', '/rpa/datasets', { body: { name: 'Restock list', csv: 'a\n1\n' } })).status).toBe(409);

    expect(await ok('POST', `/rpa/datasets/${ds.id}/import`, { body: { csv: 'sku,qty\nTEE-042,45\nCAP-007,5\n', mode: 'upsert' } })).toMatchObject({ inserted: 1, updated: 1 });
    expect((await fail('POST', `/rpa/datasets/${ds.id}/import`, { body: { csv: 'sku,colour\nX,red\n' } })).error).toMatch(/no column "colour"/);
    const tee = await ok('GET', `/rpa/datasets/${ds.id}/rows?q=TEE`, { as: viewer });
    expect(tee).toMatchObject({ total: 1, rows: [{ key: 'TEE-042', data: { sku: 'TEE-042', qty: 45 } }] });
    expect(await ok('PATCH', `/rpa/datasets/${ds.id}/rows/${tee.rows[0].id}`, { body: { data: { qty: '50' } } })).toMatchObject({ data: { sku: 'TEE-042', qty: 50 } });

    // Renaming a column keeps its values.
    const renamed = await ok('PATCH', `/rpa/datasets/${ds.id}`, {
      body: {
        columns: [
          { name: 'sku', type: 'string', required: true },
          { name: 'quantity', type: 'number' },
        ],
        renames: { qty: 'quantity' },
      },
    });
    expect(renamed.columns.map((c: Json) => c.name)).toEqual(['sku', 'quantity']);
    const csv = await call('GET', `/rpa/datasets/${ds.id}/export`, { as: viewer });
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.trim().split(/\r?\n/)).toEqual(['sku,quantity', 'MUG-001,10', 'TEE-042,50', 'CAP-007,5']);

    const bot = await publishedBot(
      'Price restock',
      def([step('o1', 'output', { name: 'line', value: "inputs.sku + ' x ' + string(inputs.qty)" })], {
        inputs: [
          { name: 'sku', type: 'string', required: true },
          { name: 'qty', type: 'number', required: true },
        ],
        outputs: [{ name: 'line' }],
      }),
    );
    expect((await fail('POST', `/rpa/bots/${bot.id}/runs/batch`, { body: { datasetId: ds.id } })).error).toMatch(/^Row 1: /);
    const batch = await ok('POST', `/rpa/bots/${bot.id}/runs/batch`, { body: { datasetId: ds.id, mapping: { qty: 'quantity' } } });
    expect(batch).toMatchObject({ runs: 3, skipped: 0 });
    const lines = await Promise.all(batch.runIds.map(async (id: string) => (await waitRun(id)).outputs.line));
    expect(lines.sort()).toEqual(['CAP-007 x 5', 'MUG-001 x 10', 'TEE-042 x 50']);
    expect((await ok<Json[]>('GET', `/rpa/runs?botId=${bot.id}&trigger=dataset`)).length).toBe(3);

    const writer = await publishedBot('Stock writer', def([step('w1', 'datasetWrite', { dataset: ds.id, mode: 'upsert', row: { sku: 'BTL-310', quantity: '{{ 25 }}' } })]));
    expect(await runNow(writer.id)).toMatchObject({ status: 'succeeded' });
    expect((await ok('GET', `/rpa/datasets/${ds.id}/rows?q=BTL`)).rows[0].data).toEqual({ sku: 'BTL-310', quantity: 25 });

    expect((await ok(`GET`, `/rpa/datasets/${ds.id}`)).usedBy.map((b: Json) => b.name)).toEqual(['Stock writer']);
    expect((await fail('DELETE', `/rpa/datasets/${ds.id}`)).status).toBe(409);
    const { rows } = await ok('GET', `/rpa/datasets/${ds.id}/rows`);
    expect(await ok('POST', `/rpa/datasets/${ds.id}/rows/delete`, { body: { ids: [rows[0].id] } })).toEqual({ deleted: 1 });
    expect((await call('DELETE', `/rpa/datasets/${ds.id}?force=true`)).statusCode).toBe(204);
  });
});

describe('vault', () => {
  it('keeps values write-only, limits entries to chosen bots and keeps unchanged fields', async () => {
    const password = 'correct horse battery';
    const login = def([
      step('h1', 'http', {
        method: 'POST',
        url: '{{ env.PORTAL_URL }}/login',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'username={{ urlEncode(vault.portal_login.username) }}&password={{ urlEncode(vault.portal_login.password) }}',
        var: 'res',
      }),
      step('l1', 'log', { message: 'Signed in as {{ vault.portal_login.username }} with {{ vault.portal_login.password }}' }),
    ]);
    const allowed = await createBot('Portal login', login);
    const other = await createBot('Other bot', login);

    expect((await fail('POST', '/rpa/vault', { body: { name: 'portal_login', type: 'login', fields: { username: 'x', password: 'y' } } })).status).toBe(403);
    expect((await fail('POST', '/rpa/vault', { as: admin, body: { name: 'portal_login', type: 'login', fields: { username: 'ops@acme.test' } } })).status).toBe(400);
    const entry = await ok('POST', '/rpa/vault', {
      as: admin,
      body: { name: 'portal_login', type: 'login', fields: { username: 'ops@acme.test', password }, access: 'selected', botIds: [allowed.id] },
    });
    expect(entry).toMatchObject({ name: 'portal_login', type: 'login', fields: ['username', 'password'], access: 'selected', botIds: [allowed.id] });
    expect((await fail('POST', '/rpa/vault', { as: admin, body: { name: 'portal_login', type: 'note', fields: { value: 'dup' } } })).status).toBe(409);
    const listed = await call('GET', '/rpa/vault', { as: viewer });
    expect(listed.body).not.toContain(password);

    await ok('POST', `/rpa/bots/${allowed.id}/publish`, { body: {} });
    // Publishing refuses a bot that may not use the entry...
    expect(await fail('POST', `/rpa/bots/${other.id}/publish`, { body: {} })).toEqual({
      status: 400,
      error: 'Fix this problem before publishing: Vault entry "portal_login" does not exist or this bot may not use it',
    });
    // ...and runs check again, for access taken away after publishing.
    await ok('PATCH', `/rpa/vault/${entry.id}`, { as: admin, body: { access: 'all' } });
    await ok('POST', `/rpa/bots/${other.id}/publish`, { body: {} });
    await ok('PATCH', `/rpa/vault/${entry.id}`, { as: admin, body: { access: 'selected' } });
    const logins = portal.state.logins;
    const run = await runNow(allowed.id);
    expect(run.status).toBe('succeeded');
    expect(portal.state.logins).toBe(logins + 1);
    const detail = await call('GET', `/rpa/runs/${run.id}`);
    expect(detail.body).not.toContain(password);
    expect(detail.body).not.toContain(encodeURIComponent(password));
    expect(detail.json().logs.map((l: Json) => l.message)).toContainEqual(expect.stringMatching(/^Signed in as \S+ with \S+$/));

    const denied = await runNow(other.id);
    expect(denied).toMatchObject({ status: 'failed', errorStepId: 'h1' });
    expect(denied.error).toContain('Vault entry "portal_login" does not exist or this bot may not use it');

    // An empty field keeps the stored value: the admin only rotates what they type.
    await ok('PATCH', `/rpa/vault/${entry.id}`, { as: admin, body: { fields: { username: 'ops@acme.test', password: '' }, description: 'Acme back office' } });
    expect(await runNow(allowed.id)).toMatchObject({ status: 'succeeded' });
    expect(portal.state.logins).toBe(logins + 2);
    await ok('PATCH', `/rpa/vault/${entry.id}`, { as: admin, body: { fields: { password: 'wrong password' } } });
    expect(await runNow(allowed.id)).toMatchObject({ status: 'failed' });
    expect(portal.state.failedLogins).toBeGreaterThanOrEqual(1);

    expect((await fail('DELETE', `/rpa/vault/${entry.id}`, { as: admin })).status).toBe(409);
    expect((await call('DELETE', `/rpa/vault/${entry.id}?force=true`, { as: admin })).statusCode).toBe(204);
  });
});

describe('work queues', () => {
  it('feeds items to a bot, settles them and retries failures up to the limit', async () => {
    const bot = await publishedBot(
      'Refund processor',
      def(
        [
          step('i1', 'if', { condition: 'inputs.amount < 0' }, { blocks: { then: [step('x1', 'stop', { status: 'failed', message: 'Negative amount for {{ inputs.reference }}' })] } }),
          step('o1', 'output', { name: 'refunded', value: 'inputs.amount' }),
        ],
        {
          inputs: [
            { name: 'reference', type: 'string' },
            { name: 'amount', type: 'number', required: true },
          ],
          outputs: [{ name: 'refunded' }],
        },
      ),
      { settings: { concurrency: 2 } },
    );
    const queue = await ok('POST', '/rpa/queues', { body: { name: 'Refunds', botId: bot.id, maxAttempts: 2, slaMinutes: 60 } });
    expect(queue).toMatchObject({ name: 'Refunds', botId: bot.id, botName: 'Refund processor', maxAttempts: 2 });
    expect((await ok<Json[]>('GET', `/rpa/bots/${bot.id}/triggers`)).map((t) => t.type)).toEqual(['queue']);
    expect((await fail('POST', '/rpa/queues', { body: { name: 'Refunds' } })).status).toBe(409);

    const added = await ok('POST', `/rpa/queues/${queue.id}/items`, {
      body: {
        items: [
          { reference: 'R-1', data: { amount: 5 }, priority: 'high' },
          { reference: 'R-2', data: { amount: -1 } },
        ],
      },
    });
    expect(added.added).toBe(2);

    const items = (status: string) => ok<Json[]>('GET', `/rpa/queues/${queue.id}/items?status=${status}`);
    const settled = async (statuses: string[]) => waitFor(async () => {
      const all = await ok<Json[]>('GET', `/rpa/queues/${queue.id}/items`);
      return all.every((i) => statuses.includes(i.status)) ? all : null;
    });
    expect(await pumpQueues(opsvorn.ctx)).toBe(2);
    let all = await settled(['done', 'new']);
    expect(all.find((i) => i.reference === 'R-1')).toMatchObject({ status: 'done', attempts: 1, output: { refunded: 5 }, lastError: null });
    expect(all.find((i) => i.reference === 'R-2')).toMatchObject({ status: 'new', attempts: 1, lastError: 'Negative amount for R-2' });

    expect(await pumpQueues(opsvorn.ctx)).toBe(1);
    all = await settled(['done', 'failed']);
    const [failed] = await items('failed');
    expect(failed).toMatchObject({ reference: 'R-2', attempts: 2, lastError: 'Negative amount for R-2' });
    expect((await ok<Json[]>('GET', `/rpa/runs?botId=${bot.id}&trigger=queue`)).length).toBe(3);
    const q = await ok('GET', `/rpa/queues/${queue.id}`, { as: viewer });
    expect(q.counts).toMatchObject({ new: 0, in_progress: 0, done: 1, failed: 1 });

    expect(await ok('POST', `/rpa/queues/${queue.id}/items/${failed!.id}/retry`, { body: {} })).toMatchObject({ status: 'new' });
    expect((await call('DELETE', `/rpa/queues/${queue.id}/items/${failed!.id}`)).statusCode).toBe(204);
    expect(await items('new')).toEqual([]);
  });
});

describe('assets and files', () => {
  it('stores binary assets byte for byte and serves files as attachments', async () => {
    const bot = await createBot('Uploader', def([]));
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const asset = await ok('POST', `/rpa/bots/${bot.id}/assets`, { body: { name: 'remittance.bin', mime: 'application/octet-stream', data: bytes.toString('base64') } });
    expect(asset).toMatchObject({ name: 'remittance.bin', size: 256, kind: 'asset' });
    const file = await call('GET', `/rpa/files/${asset.id}`, { as: viewer });
    expect(file.statusCode).toBe(200);
    expect(Buffer.compare(file.rawPayload, bytes)).toBe(0);
    expect(file.headers['content-disposition']).toContain('attachment');
    expect(String(file.headers['content-security-policy'])).toContain('sandbox');

    const html = await ok('POST', `/rpa/bots/${bot.id}/assets`, { body: { name: 'page.html', mime: 'text/html', data: Buffer.from('<script>alert(1)</script>').toString('base64') } });
    const served = await call('GET', `/rpa/files/${html.id}`, { as: viewer });
    expect(served.headers['content-type']).not.toContain('text/html');

    // The same name replaces the asset.
    await ok('POST', `/rpa/bots/${bot.id}/assets`, { body: { name: 'remittance.bin', data: Buffer.from('v2').toString('base64') } });
    const list = await ok<Json[]>('GET', `/rpa/bots/${bot.id}/assets`);
    expect(list.map((f) => [f.name, f.size]).sort()).toEqual([
      ['page.html', 25],
      ['remittance.bin', 2],
    ]);
    expect((await call('DELETE', `/rpa/bots/${bot.id}/assets/${html.id}`)).statusCode).toBe(204);
    expect((await fail('GET', `/rpa/files/${html.id}`)).status).toBe(404);
    expect((await fail('POST', `/rpa/bots/${bot.id}/assets`, { as: viewer, body: { name: 'x.txt', data: 'eA==' } })).status).toBe(403);
  });
});
