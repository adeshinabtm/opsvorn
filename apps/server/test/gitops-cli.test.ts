// opsvornctl against a listening Opsvorn, and the GitHub Action (run.sh, comment.mjs) against local fakes.
// Every network call goes to 127.0.0.1: the Opsvorn under test, or a fake Datadog, GitHub or scanner.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI, CLI_SCHEMA, EXAMPLE_TOTAL, EXAMPLES, scratchDir, walk, type Json } from './gitops-helpers';
import { bootIntake, type Harness } from './intake-helpers';

const ACTION = fileURLToPath(new URL('../../../examples/github-action', import.meta.url));
const CHECKOUT_URL = 'http://127.0.0.1:9/api/health';
const SLACK_HOOK = 'http://127.0.0.1:9/hooks/slack-example';
const PATH = [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter);

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}
interface Recorded {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Runs a program without a shell (async: the Opsvorn under test runs in this process). */
function exec(cmd: string, args: string[], opts: { cwd: string; env: Record<string, string | undefined>; input?: string }): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
  });
}

/** A local HTTP server that records every request. */
async function fakeServer(handler: (r: Recorded, res: ServerResponse) => void) {
  const requests: Recorded[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d: string) => (body += d));
    req.on('end', () => {
      const r = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      requests.push(r);
      handler(r, res);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** A fake GitHub REST API with just the pull request comment endpoints. */
async function fakeGitHub() {
  const comments: Array<{ id: number; pr: number; body: string; html_url: string }> = [];
  const state = { deny: false };
  let nextId = 100;
  const server = await fakeServer((r, res) => {
    if (state.deny) return sendJson(res, 403, { message: 'Resource not accessible by integration' });
    const u = new URL(r.url, 'http://github.test');
    const list = /^\/repos\/acme\/platform\/issues\/(\d+)\/comments$/.exec(u.pathname);
    const one = /^\/repos\/acme\/platform\/issues\/comments\/(\d+)$/.exec(u.pathname);
    if (list && r.method === 'GET') {
      const page = Number(u.searchParams.get('page') ?? '1');
      const perPage = Number(u.searchParams.get('per_page') ?? '30');
      const mine = comments.filter((c) => c.pr === Number(list[1]));
      return sendJson(res, 200, mine.slice((page - 1) * perPage, page * perPage));
    }
    if (list && r.method === 'POST') {
      const id = nextId++;
      const comment = { id, pr: Number(list[1]), body: JSON.parse(r.body).body as string, html_url: `https://github.test/acme/platform/pull/${list[1]}#issuecomment-${id}` };
      comments.push(comment);
      return sendJson(res, 201, comment);
    }
    const found = one && comments.find((c) => c.id === Number(one[1]));
    if (found && r.method === 'PATCH') {
      found.body = JSON.parse(r.body).body;
      return sendJson(res, 200, found);
    }
    sendJson(res, 404, { message: 'Not Found' });
  });
  return { ...server, comments, state };
}

// Three documents with four problems: two spec errors, a misspelt kind and broken YAML.
const BROKEN = `apiVersion: opsvorn.com/v1
kind: Monitor
metadata:
  name: bad-monitor
spec:
  name: Bad monitor
  type: http
  intervalSeconds: often
  bogusField: 1
  config:
    url: https://example.com
---
apiVersion: opsvorn.com/v1
kind: Monitr
metadata:
  name: typo
spec: {}
---
apiVersion: opsvorn.com/v1
kind: Service
metadata: {name: broken
`;

const KUMA_BACKUP = {
  version: '1.23.16',
  notificationList: [
    { id: 1, name: 'Kuma Slack', active: 1, config: JSON.stringify({ name: 'Kuma Slack', type: 'slack', slackwebhookURL: 'https://hooks.slack.com/services/T0/B0/KUMA-CLI-SECRET' }) },
  ],
  monitorList: [
    { id: 1, name: 'Shop homepage', type: 'http', url: 'http://127.0.0.1:9/shop', method: 'GET', interval: 60, maxretries: 1, active: 1, accepted_statuscodes: ['200-299'], notificationIDList: { '1': true } },
    { id: 2, name: 'Edge router', type: 'ping', hostname: '127.0.0.1', interval: 30, maxretries: 0, active: 1 },
  ],
};

const DATADOG_MONITORS = [
  {
    id: 1001,
    name: 'High CPU on {{host.name}}',
    type: 'metric alert',
    query: 'avg(last_5m):avg:system.cpu.user{env:prod} by {host} > 90',
    message: 'CPU is high @slack-ops',
    tags: ['team:core'],
    options: { thresholds: { critical: 90, warning: 80 } },
  },
  {
    id: 1002,
    name: 'Checkout error logs',
    type: 'log alert',
    query: 'logs("service:checkout status:error").index("*").rollup("count").last("10m") > 50',
    message: 'Too many checkout errors @slack-ops',
    tags: ['team:core'],
    options: { thresholds: { critical: 50 } },
  },
];

describe('opsvornctl against a running Opsvorn', () => {
  let h: Harness;
  let url: string;
  let tmp: ReturnType<typeof scratchDir>;
  let configFile: string;
  let planId: string;
  let keyId: string;
  const closers: Array<() => Promise<void>> = [];
  const checkoutEnv = { CHECKOUT_API_URL: CHECKOUT_URL };
  const varFlag = ['--var', `CHECKOUT_API_URL=${CHECKOUT_URL}`];

  const opsvornctl = (args: string[], opts: { env?: Record<string, string | undefined>; input?: string } = {}) =>
    exec(process.execPath, [CLI, ...args], {
      cwd: tmp.dir,
      env: { PATH, HOME: tmp.dir, NO_COLOR: '1', OPSVORN_CONFIG: configFile, ...opts.env },
      input: opts.input,
    });
  const fake = async (handler: (r: Recorded, res: ServerResponse) => void) => {
    const server = await fakeServer(handler);
    closers.push(server.close);
    return server;
  };
  const readConfig = () => JSON.parse(readFileSync(configFile, 'utf8')) as Json;

  beforeAll(async () => {
    h = await bootIntake();
    await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
    url = `http://127.0.0.1:${(h.opsvorn.app.server.address() as AddressInfo).port}`;
    tmp = scratchDir('cli');
    configFile = join(tmp.dir, '.config', 'opsvorn', 'config.json');
    cpSync(EXAMPLES, join(tmp.dir, 'opsvorn'), { recursive: true });
  });
  afterAll(async () => {
    for (const close of closers) await close();
    await h?.close();
    tmp?.cleanup();
  });

  it('validates offline, with hints for misspelt kinds and JSON output', async () => {
    const ok = await opsvornctl(['validate', 'opsvorn']);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toMatch(new RegExp(`✓ ${EXAMPLE_TOTAL} documents valid \\(.+\\) \\[offline\\]`));

    mkdirSync(join(tmp.dir, 'broken'));
    writeFileSync(join(tmp.dir, 'broken', 'bad.yaml'), BROKEN);
    const text = await opsvornctl(['validate', 'broken']);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('✗ broken/bad.yaml #1: Monitor/bad-monitor: spec.intervalSeconds: must be an integer (got "often")');
    expect(text.stdout).toContain('✗ 4 errors in 1 file');

    const res = await opsvornctl(['validate', 'broken', '-o', 'json']);
    expect(res.code).toBe(1);
    const report = JSON.parse(res.stdout);
    expect(report).toMatchObject({ valid: false, mode: 'offline', files: 1 });
    expect(report.errors.map((e: Json) => e.message)).toEqual([
      'spec.intervalSeconds: must be an integer (got "often")',
      'spec.bogusField: is not a known field',
      'Unknown kind "Monitr" (did you mean "Monitor"?)',
      expect.stringMatching(/^YAML error at line \d+: unterminated flow mapping$/),
    ]);
  }, 60_000);

  it('needs a server and an API key the server accepts', async () => {
    const none = await opsvornctl(['get', 'monitors']);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain('error: No Opsvorn server configured');

    const bad = await opsvornctl(['whoami', '--url', url, '--token', 'vgl_not-a-real-key']);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('hint: Run "opsvornctl login"');
  }, 60_000);

  it('logs in with a password and saves only a new API key, readable by the owner alone', async () => {
    const res = await opsvornctl(['login', '--url', `${url}/api/v1/`, '--email', 'owner@example.com', '--password-stdin'], { input: 'owner-password\n' });
    expect(res.stderr).toContain('Saved profile "default"');
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe(`Logged in to ${url} as Olive Owner <owner@example.com> (owner).`);

    expect(statSync(configFile).mode & 0o777).toBe(0o600);
    const cfg = readConfig();
    expect(cfg.current).toBe('default');
    const profile = cfg.profiles.default;
    expect(profile).toMatchObject({ url, user: 'owner@example.com', name: 'Olive Owner', role: 'owner' });
    expect(profile.token).toMatch(/^vgl_/);
    expect(JSON.stringify(cfg)).not.toContain('owner-password');
    keyId = profile.keyId;

    const keys = await h.api<Json[]>('GET', '/api-keys');
    expect(keys.find((k) => k.id === keyId)).toMatchObject({ name: expect.stringMatching(/^opsvornctl \(.+@.+\)$/), role: 'owner' });

    const me = await opsvornctl(['whoami', '-o', 'json']);
    expect(me.code).toBe(0);
    expect(JSON.parse(me.stdout)).toMatchObject({ email: 'owner@example.com', role: 'owner', url, credentials: 'profile "default"' });
  }, 60_000);

  it('stores the secret, plans, applies the stored plan by its short id, then finds no changes', async () => {
    const secret = await opsvornctl(['secrets', 'set', 'slack', 'webhookUrl=-'], { input: `${SLACK_HOOK}\n` });
    expect(secret.code).toBe(0);
    expect(secret.stdout.trim()).toBe('Created secret slack (keys: webhookUrl).');
    const secrets = await opsvornctl(['secrets']);
    expect(secrets.stdout).toMatch(/^NAME\s+KEYS\s+USED BY\s+UPDATED\s+DESCRIPTION$/m);
    expect(secrets.stdout).toMatch(/^slack\s+webhookUrl\s+unused/m);
    expect(secrets.stdout).not.toContain(SLACK_HOOK);

    const missing = await opsvornctl(['plan', 'opsvorn']);
    expect(missing.code).toBe(1);
    expect(missing.stdout + missing.stderr).toContain('CHECKOUT_API_URL');

    const diff = await opsvornctl(['diff', 'opsvorn', ...varFlag]);
    expect(diff.stderr).toBe('');
    expect(diff.code).toBe(2);
    expect(diff.stdout).toContain(`Plan: ${EXAMPLE_TOTAL} to create, 0 to update, 0 to delete.`);

    const planned = await opsvornctl(['plan', 'opsvorn', '-o', 'json', '--commit', 'feedface', '--message', 'Add the checkout API'], {
      env: { OPSVORN_VAR_CHECKOUT_API_URL: CHECKOUT_URL },
    });
    expect(planned.code).toBe(0);
    const plan = JSON.parse(planned.stdout);
    expect(plan).toMatchObject({ status: 'planned', commit: 'feedface', commitMessage: 'Add the checkout API', summary: { create: EXAMPLE_TOTAL } });
    expect(planned.stdout).not.toContain(SLACK_HOOK);
    planId = plan.id;

    const applied = await opsvornctl(['apply', '--plan', planId.slice(0, 8)]);
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain(`Apply complete: ${EXAMPLE_TOTAL} created, 0 updated, 0 deleted.`);

    // envRef values also come from the environment, but only for names the files reference.
    const clean = await opsvornctl(['diff', 'opsvorn'], { env: checkoutEnv });
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain(`No changes. ${EXAMPLE_TOTAL} resources match the configuration.`);

    const plans = await opsvornctl(['plans']);
    expect(plans.code).toBe(0);
    expect(plans.stdout).toMatch(new RegExp(`^${planId.slice(0, 8)}\\s+applied\\s+manual\\s+\\S+\\s+feedfac\\s`, 'm'));

    const md = await opsvornctl(['plan', 'opsvorn', '--no-save', '--detailed-exitcode', '-o', 'markdown', '--out', 'out/plan.md', ...varFlag]);
    expect(md.code).toBe(0);
    expect(readFileSync(join(tmp.dir, 'out', 'plan.md'), 'utf8')).toMatch(/^### ✅ Opsvorn plan: no changes\n/);

    const unconfirmed = await opsvornctl(['apply', 'opsvorn', ...varFlag]);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toContain('error: apply needs a confirmation');
  }, 60_000);

  it('lists resources, prints one as YAML, and exports documents that plan no changes', async () => {
    const list = await opsvornctl(['get', 'monitors']);
    expect(list.code).toBe(0);
    expect(list.stdout).toMatch(/^NAME\s+DISPLAY NAME\s+MANAGED BY\s+DRIFT$/m);
    expect(list.stdout).toMatch(/^checkout-api-uptime\s+Checkout API uptime\s+code \(manual\)/m);

    const names = await opsvornctl(['get', '-o', 'name']);
    expect(names.stdout.split('\n')).toEqual(expect.arrayContaining(['Monitor/checkout-api-uptime', 'Service/checkout-api', 'Dashboard/checkout-api-overview']));

    const one = await opsvornctl(['get', 'monitor', 'checkout-api-uptime']);
    expect(one.code).toBe(0);
    expect(one.stdout).toMatch(/^kind: Monitor$/m);
    expect(one.stdout).toMatch(/^ {2}name: checkout-api-uptime$/m);
    expect(one.stdout).toContain(CHECKOUT_URL);

    const nope = await opsvornctl(['get', 'monitor', 'no-such-monitor']);
    expect(nope.code).toBe(1);
    expect(nope.stderr).toContain('"no-such-monitor" not found');

    const exported = await opsvornctl(['export', '--managed', '-d', 'exported']);
    expect(exported.code).toBe(0);
    expect(exported.stderr).toMatch(new RegExp(`Exported ${EXAMPLE_TOTAL} documents to exported \\(\\d+ files\\)\\.`));
    const files = walk(join(tmp.dir, 'exported')).filter((f) => /\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(1);
    expect(files.map((f) => readFileSync(f, 'utf8')).join('\n')).not.toContain(SLACK_HOOK);

    const roundTrip = await opsvornctl(['diff', 'exported']);
    expect(roundTrip.stdout).toContain('No changes.');
    expect(roundTrip.code).toBe(0);
  }, 60_000);

  it('reports drift with exit code 2 until the configuration is applied again', async () => {
    const monitors = await h.api<Json[]>('GET', '/monitors');
    const uptime = monitors.find((m) => m.name === 'Checkout API uptime')!;
    await h.api('PATCH', `/monitors/${uptime.id}`, { failureThreshold: 5 });

    const drifted = await opsvornctl(['drift', '--check']);
    expect(drifted.code).toBe(2);
    expect(drifted.stdout).toMatch(/^~ Monitor\/checkout-api-uptime {2}drifted/m);
    expect(drifted.stdout).toContain('~ failureThreshold: 2 → 5');

    const json = await opsvornctl(['drift', '-o', 'json']);
    expect(json.code).toBe(2);
    expect(JSON.parse(json.stdout).items).toEqual([expect.objectContaining({ kind: 'Monitor', name: 'checkout-api-uptime', status: 'drifted' })]);

    const fixed = await opsvornctl(['apply', 'opsvorn', '--yes'], { env: checkoutEnv });
    expect(fixed.code).toBe(0);
    expect(fixed.stdout).toContain('Apply complete: 0 created, 1 updated, 0 deleted.');

    const clean = await opsvornctl(['drift', '--check']);
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain('✓ No drift');
  }, 60_000);

  it('deletes a resource only with a confirmation', async () => {
    const unconfirmed = await opsvornctl(['delete', 'dashboard', 'checkout-api-overview']);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toContain('needs a confirmation');

    const deleted = await opsvornctl(['delete', 'dashboard', 'checkout-api-overview', '--yes']);
    expect(deleted.code).toBe(0);
    expect(deleted.stdout.trim()).toBe('Deleted Dashboard/checkout-api-overview.');

    const diff = await opsvornctl(['diff', 'opsvorn', ...varFlag]);
    expect(diff.code).toBe(2);
    expect(diff.stdout).toContain(`Plan: 1 to create, 0 to update, 0 to delete, ${EXAMPLE_TOTAL - 1} unchanged.`);
  }, 60_000);

  it('imports an Uptime Kuma backup into documents that validate and plan, storing its credentials', async () => {
    writeFileSync(join(tmp.dir, 'kuma.json'), JSON.stringify(KUMA_BACKUP));
    const res = await opsvornctl(['import', 'uptime-kuma', 'kuma.json', '--secret-name', 'kuma', '--store-secrets', '--out', 'imported/kuma.yaml']);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain('Converted 3 documents (1 NotificationChannel, 2 Monitor).');
    expect(res.stderr).toContain('Created secret kuma (keys: kuma-slack.webhookUrl).');
    const yaml = readFileSync(join(tmp.dir, 'imported', 'kuma.yaml'), 'utf8');
    expect(yaml).toMatch(/^ {2}name: shop-homepage$/m);
    expect(yaml).toContain('source:uptime-kuma');
    expect(yaml).not.toContain('KUMA-CLI-SECRET');

    expect((await opsvornctl(['validate', 'imported'])).code).toBe(0);
    const diff = await opsvornctl(['diff', 'imported']);
    expect(diff.code).toBe(2);
    expect(diff.stdout).toContain('Plan: 3 to create, 0 to update, 0 to delete.');
  }, 60_000);

  it('reads Datadog monitors from the API (a local fake) and maps @handles to channels', async () => {
    const dd = await fake((r, res) => (r.url.startsWith('/api/v1/monitor?') ? sendJson(res, 200, DATADOG_MONITORS) : sendJson(res, 404, { errors: ['Not found'] })));
    const noKeys = await opsvornctl(['import', 'datadog-monitors', '--api', '--dd-url', dd.url]);
    expect(noKeys.code).toBe(1);
    expect(noKeys.stderr).toContain('--api needs DD_API_KEY and DD_APP_KEY');
    expect(dd.requests).toHaveLength(0);

    const res = await opsvornctl(['import', 'datadog-monitors', '--api', '--dd-url', dd.url, '--dd-tags', 'team:core', '--channel-map', 'slack-ops=ops-slack'], {
      env: { DD_API_KEY: 'dd-api-key', DD_APP_KEY: 'dd-app-key' },
    });
    expect(res.code).toBe(0);
    expect(dd.requests).toHaveLength(1);
    const [req] = dd.requests;
    expect(req!.url).toBe('/api/v1/monitor?page=0&page_size=1000&monitor_tags=team%3Acore');
    expect(req!.headers).toMatchObject({ 'dd-api-key': 'dd-api-key', 'dd-application-key': 'dd-app-key' });
    expect(res.stderr).toContain(`Fetched 2 monitors from ${dd.url}.`);
    expect(res.stdout).toMatch(/^ {2}name: high-cpu$/m);
    expect(res.stdout).toMatch(/^ {2}name: checkout-error-logs$/m);
    expect(res.stdout).toMatch(/channels:\n\s+- ops-slack/);
  }, 60_000);

  it('reads everything from Datadog (a local fake) into documents that apply', async () => {
    const keys = { env: { DD_API_KEY: 'dd-api-key', DD_APP_KEY: 'dd-app-key' } };
    const cpu = { type: 'timeseries', title: 'CPU', requests: [{ q: 'avg:system.cpu.user{$env} by {host}' }] };
    const board = {
      id: 'aaa',
      title: 'Hosts',
      layout_type: 'ordered',
      template_variables: [{ name: 'env', prefix: 'env', default: '*' }],
      widgets: [{ definition: cpu }, { definition: { type: 'powerpack', title: 'Basics', powerpack_id: 'pp' } }],
    };
    const pack = { id: 'pp', type: 'powerpack', attributes: { name: 'Basics', template_variables: [{ name: 'env', prefix: 'env', defaults: ['*'] }], group_widget: { definition: { type: 'group', widgets: [{ definition: cpu }] } } } };
    const test = { public_id: 'x', name: 'Shop', type: 'api', subtype: 'http', status: 'paused', options: { tick_every: 300 }, config: { request: { method: 'GET', url: 'http://127.0.0.1:9/health', headers: { 'X-Token': 'DD-CLI-SECRET' } }, assertions: [{ type: 'statusCode', operator: 'is', target: 200 }] } };
    let busy = true;
    const dd = await fake((r, res) => {
      if (r.url.startsWith('/api/v1/monitor?')) return sendJson(res, 200, DATADOG_MONITORS);
      if (r.url === '/api/v1/dashboard') return sendJson(res, 200, { dashboards: [{ id: 'aaa', title: 'Hosts' }] });
      if (r.url === '/api/v1/dashboard/aaa') {
        if (!busy) return sendJson(res, 200, board);
        busy = false;
        res.setHeader('x-ratelimit-reset', '0');
        return sendJson(res, 429, { errors: ['Rate limit of 20 requests in 10 seconds reached'] });
      }
      if (r.url.startsWith('/api/v2/powerpacks')) return sendJson(res, 200, { data: [pack] });
      if (r.url === '/api/v1/synthetics/tests') return sendJson(res, 200, { tests: [test] });
      sendJson(res, 404, { errors: ['Not found'] });
    });
    const from = ['import', 'datadog', '--api', '--dd-url', dd.url];
    const res = await opsvornctl([...from, '--secret-name', 'dd', '--store-secrets', '--out', 'datadog/all.yaml'], keys);
    expect(res.stderr).toContain(`Fetched 2 monitors, 1 dashboard, 1 synthetic test from ${dd.url}.`);
    expect(res.stderr).toContain('Converted 5 documents');
    expect(res.stderr).toContain('Created secret dd');
    expect(res.code).toBe(0);
    expect(readFileSync(join(tmp.dir, 'datadog', 'all.yaml'), 'utf8')).not.toContain('DD-CLI-SECRET');

    const applied = await opsvornctl(['apply', 'datadog', '--yes']);
    expect(applied.stderr + applied.stdout).toMatch(/5 created/);
    expect(applied.code).toBe(0);
    expect((await opsvornctl(['diff', 'datadog'])).code).toBe(0);

    const tests = await opsvornctl([...from, '--only', 'tests'], keys);
    expect(tests.stderr).toContain(`Fetched 1 synthetic test from ${dd.url}.`);
    expect((await opsvornctl([...from, '--only', 'slos'], keys)).stderr).toContain('--only "slos" must be one of monitors, dashboards, tests');
  }, 90_000);

  it('reads dashboards and alert rules from Grafana (a local fake) into documents that apply', async () => {
    const panels = [{ id: 1, type: 'timeseries', title: 'Requests', gridPos: { x: 0, y: 0, w: 24, h: 8 }, datasource: { type: 'prometheus' }, targets: [{ refId: 'A', expr: 'sum by (code) (rate(http_requests_total[5m]))' }] }];
    const rule = {
      uid: 'r1',
      title: 'Queue is long',
      condition: 'B',
      for: '5m',
      labels: { severity: 'critical' },
      data: [
        { refId: 'A', relativeTimeRange: { from: 600, to: 0 }, datasourceUid: 'prom', model: { refId: 'A', expr: 'max(queue_depth)' } },
        { refId: 'B', datasourceUid: '__expr__', model: { refId: 'B', type: 'threshold', expression: 'A', conditions: [{ evaluator: { type: 'gt', params: [100] } }] } },
      ],
    };
    const grafana = await fake((r, res) => {
      if (r.headers.authorization !== 'Bearer glsa_test') return sendJson(res, 401, { message: 'Unauthorized' });
      if (r.url.startsWith('/grafana/api/search?')) return sendJson(res, 200, [{ uid: 'web', title: 'Web traffic', type: 'dash-db' }]);
      if (r.url === '/grafana/api/dashboards/uid/web') return sendJson(res, 200, { meta: {}, dashboard: { uid: 'web', title: 'Web traffic', schemaVersion: 39, panels } });
      if (r.url === '/grafana/api/v1/provisioning/alert-rules') return sendJson(res, 200, [rule]);
      sendJson(res, 404, { message: 'Not found' });
    });
    const from = ['import', 'grafana', '--from', `${grafana.url}/grafana/`];
    const noToken = await opsvornctl(from);
    expect(noToken.code).toBe(1);
    expect(noToken.stderr).toContain('GRAFANA_TOKEN');

    const res = await opsvornctl([...from, '--out', 'grafana/all.yaml'], { env: { GRAFANA_TOKEN: 'glsa_test' } });
    expect(res.stderr).toContain(`Fetched 1 dashboard and 1 alert rule from ${grafana.url}/grafana.`);
    expect(res.stderr).toContain('Converted 2 documents (1 Dashboard, 1 Monitor).');
    expect(res.stderr).toContain('1 alert has no notification channel');
    expect(res.code).toBe(0);
    const applied = await opsvornctl(['apply', 'grafana', '--yes']);
    expect(applied.stderr + applied.stdout).toMatch(/2 created/);
    expect(applied.code).toBe(0);
    expect((await opsvornctl(['diff', 'grafana'])).code).toBe(0);
  }, 60_000);

  it('reads alerts and dashboards from Splunk (a local fake), without the ones about Splunk itself', async () => {
    const alert = { counttype: 'number of events', relation: 'greater than', quantity: '10', is_scheduled: true, cron_schedule: '*/5 * * * *', 'dispatch.earliest_time': '-5m', 'display.general.type': 'events', alert_condition: '' };
    const entry = (path: string, name: string, app: string, content: object, removable = true) => ({ name, id: `https://splunk/servicesNS/nobody/${app}/${path}/${name}`, acl: { app, removable }, content });
    const answers: Record<string, object[]> = {
      'saved/searches': [
        entry('saved/searches', 'Checkout errors', 'shop', { ...alert, search: '`shop_logs` level=error' }),
        entry('saved/searches', 'License usage', 'splunk_monitoring_console', { ...alert, search: 'index=_internal' }),
        entry('saved/searches', 'Errors in the last hour', 'search', { ...alert, search: 'error OR failed' }, false),
      ],
      'data/ui/views': [
        entry('data/ui/views', 'shop', 'shop', { label: 'Shop', isDashboard: true, 'eai:data': '<dashboard version="1.1"><label>Shop</label><row><panel><single><title>Errors</title><search><query>`shop_logs` level=error | stats count</query></search></single></panel></row></dashboard>' }),
        entry('data/ui/views', 'alerts', 'search', { label: 'Alerts', isDashboard: false, 'eai:data': '<view template="pages/app.html"/>' }, false),
      ],
      'configs/conf-macros': [entry('configs/conf-macros', 'shop_logs', 'shop', { definition: 'index=shop sourcetype=checkout' })],
    };
    const splunk = await fake((r, res) => {
      if (r.headers.authorization !== 'Bearer splunk-token') return sendJson(res, 401, { messages: [{ type: 'WARN', text: 'call not properly authenticated' }] });
      const [, path] = /^\/servicesNS\/-\/-\/(.+)\?output_mode=json&count=0$/.exec(r.url) ?? [];
      const found = answers[path ?? ''];
      return found ? sendJson(res, 200, { entry: found, paging: { total: found.length } }) : sendJson(res, 403, { messages: [] });
    });
    const from = ['import', 'splunk', '--from', splunk.url];
    expect((await opsvornctl(from)).stderr).toContain('SPLUNK_TOKEN');

    const token = { env: { SPLUNK_TOKEN: 'splunk-token' } };
    const res = await opsvornctl([...from, '--out', 'splunk/all.yaml'], token);
    expect(res.stderr).toContain(`Fetched 1 saved search and 1 dashboard from ${splunk.url}.`);
    expect(res.stderr).toContain('the event types were not read');
    expect(res.stderr).toContain('Converted 2 documents (1 Monitor, 1 Dashboard).');
    expect(readFileSync(join(tmp.dir, 'splunk', 'all.yaml'), 'utf8')).toContain('query: index:shop source:checkout status:error');
    const applied = await opsvornctl(['apply', 'splunk', '--yes']);
    expect(applied.stderr + applied.stdout).toMatch(/2 created/);
    expect((await opsvornctl(['diff', 'splunk'])).code).toBe(0);

    expect((await opsvornctl([...from, '--app', 'search'], token)).stderr).toContain('Fetched 1 saved search and 0 dashboards');
    expect((await opsvornctl([...from, '--app', 'nothing'], token)).stderr).toContain('Nothing to import from Splunk');
  }, 60_000);

  it('reads alerts, both kinds of dashboards and synthetic monitors from Dynatrace (a local fake)', async () => {
    const event = (name: string, team: string) => ({
      objectId: name,
      schemaId: 'builtin:anomaly-detection.metric-events',
      value: {
        enabled: true,
        summary: name,
        queryDefinition: { type: 'METRIC_SELECTOR', metricSelector: 'shop.orders.failed.count:sum' },
        modelProperties: { type: 'STATIC_THRESHOLD', threshold: 5, alertCondition: 'ABOVE', violatingSamples: 3, samples: 5 },
        eventTemplate: { title: name, eventType: 'ERROR', metadata: [{ metadataKey: 'team', metadataValue: team }] },
      },
    });
    const classic = { dashboardMetadata: { name: 'Shop' }, tiles: [{ name: 'Hello', tileType: 'MARKDOWN', bounds: { top: 0, left: 0, width: 304, height: 152 }, markdown: 'Hello' }] };
    const content = { version: 18, variables: [], tiles: { 0: { type: 'data', title: 'Errors', query: 'fetch logs | filter loglevel == "ERROR" | summarize count()', visualization: 'singleValue' } }, layouts: { 0: { x: 0, y: 0, w: 8, h: 4 } } };
    const monitor = { entityId: 'HTTP_CHECK-1', name: 'Front page', type: 'HTTP', enabled: true, frequencyMin: 5, tags: [], script: { version: '1.0', requests: [{ url: 'https://shop.example.com/', method: 'GET', configuration: { requestHeaders: [{ name: 'X-Api-Key', value: 'abc123' }] } }] } };
    const answers: Record<string, object> = {
      'GET first page': { items: [event('Failed orders', 'shop')], nextPageKey: 'more', totalCount: 2 },
      'GET /e/shop/api/v2/settings/objects?nextPageKey=more': { items: [event('Failed payments', 'payments')], totalCount: 2 },
      'GET /e/shop/api/config/v1/dashboards': { dashboards: [{ id: 'd-1', name: 'Shop', owner: 'ada' }, { id: 'd-0', name: 'Kubernetes overview', owner: 'Dynatrace' }] },
      'GET /e/shop/api/config/v1/dashboards/d-1': { id: 'd-1', ...classic },
      'GET /e/shop/api/v1/synthetic/monitors': { monitors: [{ entityId: 'HTTP_CHECK-1', name: 'Front page', type: 'HTTP', enabled: true }] },
      'GET /e/shop/api/v1/synthetic/monitors/HTTP_CHECK-1': monitor,
      'GET /e/shop/platform/document/v1/documents/n-1/content': content,
    };
    let refuse = '';
    const dynatrace = await fake((r, res) => {
      const platform = r.url.startsWith('/e/shop/platform/');
      if (r.headers.authorization !== (platform ? 'Bearer platform-token' : 'Api-Token access-token')) return sendJson(res, 401, { error: { code: 401, message: 'Token Authentication failed' } });
      if (refuse && r.url.includes(refuse)) return sendJson(res, 403, { error: { code: 403, message: 'Token is missing required scope' } });
      const url = new URL(r.url, 'http://x');
      if (url.pathname === '/e/shop/platform/document/v1/documents') {
        expect(url.searchParams.get('filter')).toBe("type='dashboard'");
        return sendJson(res, 200, { documents: [{ id: 'n-1', name: 'Errors', type: 'dashboard' }, { id: 'n-0', name: 'Getting started', type: 'dashboard', originAppId: 'dynatrace.dashboards' }], nextPageKey: null });
      }
      const found = answers[url.searchParams.has('schemaIds') ? 'GET first page' : `${r.method} ${r.url}`];
      return found ? sendJson(res, 200, found) : sendJson(res, 404, {});
    });
    const from = ['import', 'dynatrace', '--from', `${dynatrace.url}/e/shop/`];
    expect((await opsvornctl(from)).stderr).toContain('DYNATRACE_TOKEN');
    expect((await opsvornctl(from, { env: { DYNATRACE_TOKEN: 'wrong' } })).stderr).toMatch(/returned 401[^]*settings\.read/);

    const access = { DYNATRACE_TOKEN: 'access-token' };
    const both = { env: { ...access, DYNATRACE_PLATFORM_TOKEN: 'platform-token' } };
    const res = await opsvornctl([...from, '--channel-map', 'team:payments=ops-slack', '--out', 'dynatrace/all.yaml'], both);
    expect(res.stderr).toContain(`Fetched 2 alerts, 2 dashboards, 1 synthetic test from ${dynatrace.url}/e/shop. Left out 2 dashboards that came with Dynatrace.`);
    expect(res.stderr).toContain('Converted 5 documents (3 Monitor, 2 Dashboard).');
    expect(res.stderr).toContain('dynatrace-import');
    const yaml = readFileSync(join(tmp.dir, 'dynatrace', 'all.yaml'), 'utf8');
    expect(yaml).toContain('query: sum:shop.orders.failed.count{*}.as_count()');
    expect(yaml).toContain('query: status:error');
    expect(yaml.match(/- ops-slack/g)).toHaveLength(1);
    expect(yaml).not.toContain('abc123');

    refuse = '/api/v2/settings';
    const some = await opsvornctl(from, { env: access });
    expect(some.stderr).toContain('the alerts were not read: the token needs the scope settings.read');
    expect(some.stderr).toContain('Fetched 0 alerts, 1 dashboard, 1 synthetic test');
    const asked = await opsvornctl([...from, '--only', 'monitors'], { env: access });
    expect(asked.code).not.toBe(0);
    expect(asked.stderr).toContain('Dynatrace refused to list the alerts');
    expect((await opsvornctl([...from, '--only', 'dashboards'], { env: { DYNATRACE_PLATFORM_TOKEN: 'platform-token' } })).stderr).toContain('Fetched 0 alerts, 1 dashboard, 0 synthetic tests');
  }, 60_000);

  it('reads alert conditions, dashboards and synthetic monitors from New Relic (a local fake)', async () => {
    const guid = (id: string) => Buffer.from(id).toString('base64').replace(/=+$/, '');
    const [app, shop, page, script] = ['1|APM|APPLICATION|7', '1|VIZ|DASHBOARD|1', '1|VIZ|DASHBOARD|2', '1|SYNTH|MONITOR|3'].map(guid) as [string, string, string, string];
    const terms = [{ operator: 'ABOVE', priority: 'CRITICAL', threshold: 5, thresholdDuration: 300, thresholdOccurrences: 'ALL' }];
    const condition = (id: string, name: string, query: string) => ({ id, name, type: 'STATIC', enabled: true, policyId: '77', nrql: { query }, signal: { aggregationWindow: 60 }, terms });
    const widget = { id: '1', title: 'Hello', layout: { column: 1, row: 1, width: 4, height: 3 }, visualization: { id: 'viz.markdown' }, rawConfiguration: { text: 'Hello' } };
    const state = { refuse: '', asked: [] as string[] };
    const newRelic = await fake((r, res) => {
      if (r.headers['api-key'] !== 'NRAK-1') return sendJson(res, 401, { errors: [{ message: 'API key is invalid' }] });
      if (r.url.startsWith('/v2/')) {
        const data = { id: 9, type: 'infra_metric', name: 'Disk is full', enabled: true, policy_id: 77, event_type: 'StorageSample', select_value: 'diskUsedPercent', comparison: 'above', critical_threshold: { value: 90, duration_minutes: 5, time_function: 'all' } };
        return r.url === '/v2/alerts/conditions?policy_id=77&limit=50&offset=0' ? sendJson(res, 200, { data: [data] }) : sendJson(res, 404, {});
      }
      expect([r.method, r.url]).toEqual(['POST', '/graphql']);
      const { query, variables } = JSON.parse(r.body) as { query: string; variables: { account?: number; cursor?: string } };
      state.asked.push(query);
      expect(query.split('{').length, query).toBe(query.split('}').length);
      const actor = (value: object) => sendJson(res, 200, { data: { actor: value } });
      if (state.refuse && query.includes(state.refuse)) return sendJson(res, 200, { data: { actor: { account: null, entitySearch: null } }, errors: [{ message: 'You don\'t have access' }] });
      if (query.includes('accounts {')) return actor({ accounts: [{ id: 1, name: 'Shop' }, { id: 2, name: 'Test' }] });
      if (query.includes('policiesSearch')) return actor({ account: { alerts: { policiesSearch: { nextCursor: null, policies: variables.account === 1 ? [{ id: '77', name: 'Payments' }] : [] } } } });
      if (query.includes('nrqlConditionsSearch')) {
        const first = !variables.cursor;
        const nrqlConditions = [first ? condition('1', 'Failed orders', 'SELECT sum(shop.orders.failed.count) FROM Metric') : condition('2', 'Failed requests', `SELECT count(*) FROM Transaction WHERE error IS true AND entityGuid = '${app}'`)];
        return actor({ account: { alerts: { nrqlConditionsSearch: { nextCursor: first ? 'more' : null, nrqlConditions } } } });
      }
      if (query.includes("type = 'DASHBOARD'")) return actor({ entitySearch: { results: { nextCursor: null, entities: [{ guid: shop, name: 'Shop', accountId: 1 }, { guid: page, name: 'Shop / Page', accountId: 1, dashboardParentGuid: shop }, { guid: 'x', name: 'Another', accountId: 3 }] } } });
      if (query.includes('entity(guid:')) return actor({ entity: { guid: shop, name: 'Shop', pages: [{ guid: page, name: 'Page', widgets: [widget] }], variables: [] } });
      if (query.includes("'SYNTH'")) return actor({ entitySearch: { results: { nextCursor: null, entities: [{ guid: script, name: 'Login', accountId: 1, monitorType: 'SCRIPT_API', period: 10, monitorSummary: { status: 'DISABLED' }, tags: [] }] } } });
      if (query.includes('script(monitorGuid:')) return actor({ account: { synthetics: { script: { text: "$http.get({ url: 'https://shop.example.com/', headers: { 'X-Api-Key': 'abc123' } }, function () {});" } } } });
      if (query.includes('entities(guids:')) return actor({ entities: [{ guid: app, name: 'checkout' }, null] });
      return sendJson(res, 200, { errors: [{ message: 'Cannot query it' }] });
    });
    const from = ['import', 'newrelic', '--api'];
    const env = { NEW_RELIC_API_KEY: 'NRAK-1', NEW_RELIC_NERDGRAPH_API_URL: `${newRelic.url}/graphql`, NEW_RELIC_INFRASTRUCTURE_API_URL: `${newRelic.url}/v2` };
    expect((await opsvornctl(from)).stderr).toContain('NEW_RELIC_API_KEY');
    expect((await opsvornctl(from, { env: { ...env, NEW_RELIC_API_KEY: 'wrong' } })).stderr).toMatch(/returned 401[^]*NRAK-/);
    expect((await opsvornctl([...from, '--region', 'mars'], { env })).stderr).toContain('must be one of us, eu, jp');

    const res = await opsvornctl([...from, '--channel-map', 'policy:Payments=ops-slack', '--out', 'newrelic/all.yaml'], { env });
    expect(res.stderr).toContain('Fetched 3 alert conditions, 1 dashboard, 1 synthetic test from 2 accounts of New Relic.');
    expect(res.stderr).toContain('Converted 5 documents (4 Monitor, 1 Dashboard).');
    expect(res.stderr).toContain('newrelic-import');
    const yaml = readFileSync(join(tmp.dir, 'newrelic', 'all.yaml'), 'utf8');
    expect(yaml).toContain('query: entry:true status:error service:checkout');
    expect(yaml).toContain('query: sum:shop.orders.failed.count{*}.as_count()');
    expect(yaml.match(/- ops-slack/g)).toHaveLength(3);
    expect(yaml).toContain('enabled: false');
    expect(yaml).not.toContain('abc123');

    state.asked = [];
    expect((await opsvornctl([...from, '--only', 'tests', '--account', '2'], { env })).stderr).toContain('Nothing to import from New Relic');
    expect(state.asked).toHaveLength(2);
    expect((await opsvornctl([...from, '--account', '5'], { env })).stderr).toMatch(/can't read the account 5[^]*1 \(Shop\), 2 \(Test\)/);
    state.refuse = 'policiesSearch';
    expect((await opsvornctl(from, { env })).stderr).toMatch(/the alerts of the account 1 were not read[^]*Fetched 0 alert conditions, 1 dashboard/);
    const asked = await opsvornctl([...from, '--only', 'monitors'], { env });
    expect(asked.code).not.toBe(0);
    expect(asked.stderr).toContain('New Relic refused to list the alerts of the account 1');
  }, 60_000);

  it('converts Prometheus rule files from a directory, with labels mapped to channels', async () => {
    mkdirSync(join(tmp.dir, 'rules'));
    writeFileSync(join(tmp.dir, 'rules', 'api.rules'), 'groups:\n  - name: api\n    rules:\n      - { alert: HighErrorRate, expr: "rate(errors_total[5m]) > 1", for: 5m, labels: { team: payments } }\n');
    writeFileSync(join(tmp.dir, 'rules', 'notes.txt'), 'not a rule file');
    const res = await opsvornctl(['import', 'prometheus', 'rules', '--channel-map', 'team=payments=payments-slack']);
    expect(res.stderr).toContain('Converted 1 document (1 Monitor).');
    expect(res.stdout).toMatch(/^ {2}name: high-error-rate$/m);
    expect(res.stdout).toMatch(/channels:\n\s+- payments-slack/);
    expect((await opsvornctl(['import', 'prometheus'])).stderr).toContain('Which files?');
  }, 60_000);

  it('sends infrastructure-as-code files to the posture scanner and fails on high findings', async () => {
    const scanner = { status: 200 };
    const posture = await fake((r, res) => {
      if (r.method !== 'POST' || r.url !== '/api/v1/posture/iac/scans') return sendJson(res, 404, { error: 'Not found' });
      if (scanner.status !== 200) return sendJson(res, scanner.status, { error: 'Not found' });
      sendJson(res, 200, {
        scan: {
          id: 'scan-1',
          findings: [
            { severity: 'high', path: 'infra/main.tf', line: 3, resource: 'aws_s3_bucket.logs', title: 'S3 bucket allows public reads', ruleId: 'AWS-S3-001' },
            { severity: 'moderate', path: 'infra/Dockerfile', title: 'Container runs as root', ruleId: 'DOCKER-USER' },
          ],
        },
      });
    });
    mkdirSync(join(tmp.dir, 'infra'));
    writeFileSync(join(tmp.dir, 'infra', 'main.tf'), 'resource "aws_s3_bucket" "logs" {\n  bucket = "acme-logs"\n  acl    = "public-read"\n}\n');
    writeFileSync(join(tmp.dir, 'infra', 'Dockerfile'), 'FROM node:20\nCMD ["node", "server.js"]\n');
    writeFileSync(join(tmp.dir, 'infra', 'package.json'), '{"name": "infra"}\n');
    cpSync(join(EXAMPLES, 'services.yaml'), join(tmp.dir, 'infra', 'opsvorn-services.yaml'));
    const ci = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/platform', GITHUB_REF_NAME: 'main', GITHUB_SHA: 'abc1234' };
    const scan = (...args: string[]) => opsvornctl(['iac-scan', 'infra', '--url', posture.url, '--token', 'vgl_scanner', ...args], { env: ci });

    const failed = await scan();
    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain('Scanned 2 files: 2 findings (1 high, 1 medium).');
    expect(failed.stdout).toContain('✗ 1 finding at or above high.');
    expect(failed.stdout).toContain(`Details: ${posture.url}/security/iac?scan=scan-1`);
    const sent = JSON.parse(posture.requests[0]!.body);
    expect(posture.requests[0]!.headers.authorization).toBe('Bearer vgl_scanner');
    expect(sent).toMatchObject({ name: 'acme/platform@main', failOn: 'high', source: { repo: 'acme/platform', branch: 'main', commit: 'abc1234', ci: 'github-actions' } });
    // Opsvorn documents and package manifests are not infrastructure code.
    expect((sent.files as Json[]).map((f) => [f.path, f.format]).sort()).toEqual([
      ['infra/Dockerfile', 'dockerfile'],
      ['infra/main.tf', 'terraform'],
    ]);

    const lenient = await scan('--fail-on', 'critical', '-o', 'markdown');
    expect(lenient.code).toBe(0);
    expect(lenient.stdout).toMatch(/^### ✅ IaC scan: 2 findings \(1 high, 1 medium\)\n/);
    expect(lenient.stdout).toContain('| high | infra/main.tf:3 | aws\\_s3\\_bucket.logs | S3 bucket allows public reads (AWS-S3-001) |');

    scanner.status = 404;
    const unsupported = await scan();
    expect(unsupported.code).toBe(0);
    expect(unsupported.stderr).toContain('does not offer IaC scanning');
    expect((await scan('--strict')).code).toBe(1);
  }, 60_000);

  it('serves opsvornctl and its schema to anyone, with an ETag', async () => {
    const info = await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/gitops/cli' });
    expect(info.statusCode).toBe(200);
    const version = /export const VERSION = '([^']+)'/.exec(readFileSync(CLI, 'utf8'))![1];
    expect(info.json()).toMatchObject({
      name: 'opsvornctl',
      version,
      files: ['http://opsvorn.test/api/v1/gitops/cli/opsvornctl.mjs', 'http://opsvorn.test/api/v1/gitops/cli/schema.json'],
    });

    const file = await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/gitops/cli/opsvornctl.mjs' });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toMatch(/^text\/javascript/);
    expect(file.body).toBe(readFileSync(CLI, 'utf8'));
    expect(file.body.startsWith('#!/usr/bin/env node')).toBe(true);
    const etag = file.headers.etag as string;
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    const cached = await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/gitops/cli/opsvornctl.mjs', headers: { 'if-none-match': etag } });
    expect(cached.statusCode).toBe(304);

    const schema = await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/gitops/cli/schema.json' });
    expect(schema.statusCode).toBe(200);
    expect(schema.json()).toEqual(JSON.parse(readFileSync(CLI_SCHEMA, 'utf8')));
  }, 60_000);

  describe('the GitHub Action', () => {
    let gh: Awaited<ReturnType<typeof fakeGitHub>>;
    let token: string;
    let runs = 0;

    beforeAll(async () => {
      gh = await fakeGitHub();
      closers.push(gh.close);
      token = (await h.api<{ token: string }>('POST', '/api-keys', { name: 'GitHub Actions', role: 'admin' })).token;
    });

    /** Runs action.yml's script as GitHub would for an event; returns the outputs and the job summary. */
    async function action(event: 'pull_request' | 'push', inputs: Record<string, string>, opts: { script?: string; env?: Record<string, string> } = {}) {
      const runner = join(tmp.dir, 'runner', String(++runs));
      mkdirSync(join(runner, 'temp'), { recursive: true });
      const eventFile = join(runner, 'event.json');
      writeFileSync(eventFile, JSON.stringify(event === 'pull_request' ? { pull_request: { number: 7, head: { sha: '0123456789abcdef' } } } : { head_commit: { message: 'Restore the dashboard' } }));
      const env: Record<string, string> = {
        PATH,
        HOME: tmp.dir,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: event,
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_REF: event === 'pull_request' ? 'refs/pull/7/merge' : 'refs/heads/main',
        GITHUB_REPOSITORY: 'acme/platform',
        GITHUB_SHA: 'fedcba9876543210',
        GITHUB_API_URL: gh.url,
        GITHUB_TOKEN: 'ghs_fake-token',
        GITHUB_STEP_SUMMARY: join(runner, 'summary.md'),
        GITHUB_OUTPUT: join(runner, 'output.txt'),
        RUNNER_TEMP: join(runner, 'temp'),
        DEFAULT_BRANCH: 'main',
        INPUT_PATH: 'opsvorn',
        INPUT_URL: url,
        INPUT_TOKEN: token,
        INPUT_MODE: 'auto',
        INPUT_VARS: `CHECKOUT_API_URL=${CHECKOUT_URL}`,
        INPUT_COMMENT: 'true',
        ...(event === 'pull_request' ? { PR_HEAD_SHA: '0123456789abcdef' } : { HEAD_COMMIT_MESSAGE: 'Restore the dashboard' }),
        ...inputs,
        ...opts.env,
      };
      const res = await exec('bash', [opts.script ?? join(ACTION, 'run.sh')], { cwd: tmp.dir, env });
      const outputs = existsSync(env.GITHUB_OUTPUT!)
        ? Object.fromEntries(
            readFileSync(env.GITHUB_OUTPUT!, 'utf8')
              .trim()
              .split('\n')
              .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
          )
        : {};
      const summary = existsSync(env.GITHUB_STEP_SUMMARY!) ? readFileSync(env.GITHUB_STEP_SUMMARY!, 'utf8') : '';
      return { ...res, outputs, summary, runner };
    }

    it('comments the plan on a pull request without storing it', async () => {
      const before = (await h.api('GET', '/gitops/plans?limit=200')).plans.length;
      const run = await action('pull_request', {});
      expect(run.stdout).not.toContain('::error');
      expect(run.code).toBe(0);
      expect(run.outputs).toMatchObject({ mode: 'plan', changes: 'true', 'exit-code': '2' });
      expect(run.outputs['summary-file']).toBe(join(run.runner, 'temp', 'opsvorn-action', 'plan.md'));
      expect(run.summary).toMatch(/^### 📋 Opsvorn plan: 1 to create, 0 to update, 0 to delete\n/);
      expect(run.summary).toContain('| ➕ | Dashboard/checkout-api-overview | create | opsvorn/dashboards/checkout-api.yaml');
      expect(run.summary).toContain('commit 0123456789ab');
      expect((await h.api('GET', '/gitops/plans?limit=200')).plans.length).toBe(before);

      expect(gh.comments).toHaveLength(1);
      expect(gh.comments[0]!.body.startsWith('<!-- opsvorn-plan: opsvorn -->\n### 📋 Opsvorn plan: 1 to create')).toBe(true);
      const post = gh.requests.find((r) => r.method === 'POST')!;
      expect(post.headers).toMatchObject({ authorization: 'Bearer ghs_fake-token', accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' });
      expect(run.stdout).toContain('Pull request comment created: https://github.test/acme/platform/pull/7#issuecomment-');
      // The vars input never reaches the log.
      expect(run.stdout + run.stderr).not.toContain('INPUT_VARS');
      expect(statSync(join(run.runner, 'temp', 'opsvorn-action', 'vars.env')).mode & 0o777).toBe(0o600);
    }, 120_000);

    it('applies on a push to the default branch, downloading opsvornctl from the server', async () => {
      // A copy of the action without the Opsvorn repository next to it fetches the CLI from Opsvorn.
      const copy = join(tmp.dir, 'actions', 'opsvorn');
      cpSync(ACTION, copy, { recursive: true });
      const requests = gh.requests.length;
      const run = await action('push', {}, { script: join(copy, 'run.sh') });
      expect(run.stdout).not.toContain('::error');
      expect(run.code).toBe(0);
      expect(run.outputs).toMatchObject({ mode: 'apply', changes: 'true', 'exit-code': '0' });
      expect(run.summary).toMatch(/^### ✅ Opsvorn apply: applied/);
      expect(readFileSync(join(run.runner, 'temp', 'opsvorn-action', 'cli', 'opsvornctl.mjs'), 'utf8')).toBe(readFileSync(CLI, 'utf8'));
      expect(gh.requests.length).toBe(requests);

      const [latest] = (await h.api('GET', '/gitops/plans?limit=1')).plans as Json[];
      expect(latest).toMatchObject({ status: 'applied', commit: 'fedcba9876543210', commitMessage: 'Restore the dashboard' });
      expect((await opsvornctl(['diff', 'opsvorn', ...varFlag])).code).toBe(0);
    }, 120_000);

    it('updates the same comment when the plan changes, and reports invalid files', async () => {
      const clean = await action('pull_request', {});
      expect(clean.code).toBe(0);
      expect(clean.outputs).toMatchObject({ mode: 'plan', changes: 'false', 'exit-code': '0' });
      expect(gh.comments).toHaveLength(1);
      expect(gh.comments[0]!.body).toMatch(/^<!-- opsvorn-plan: opsvorn -->\n### ✅ Opsvorn plan: no changes\n/);
      expect(gh.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);

      cpSync(join(tmp.dir, 'broken'), join(tmp.dir, 'opsvorn-bad'), { recursive: true });
      const invalid = await action('pull_request', { INPUT_PATH: 'opsvorn-bad' });
      expect(invalid.code).toBe(1);
      expect(invalid.outputs).toMatchObject({ mode: 'plan', changes: 'false', 'exit-code': '1' });
      expect(invalid.summary).toContain('### ❌ Opsvorn: the configuration in `opsvorn-bad` is invalid');
      expect(invalid.summary).toContain('Unknown kind "Monitr" (did you mean "Monitor"?)');
      expect(invalid.stdout).toContain('::error title=Opsvorn::The configuration in opsvorn-bad is invalid');
      expect(gh.comments).toHaveLength(2);
      expect(gh.comments[1]!.body.startsWith('<!-- opsvorn-plan: opsvorn-bad -->\n### ❌')).toBe(true);
    }, 120_000);

    it('only validates pull requests without the Opsvorn secrets, and survives a read-only GitHub token', async () => {
      gh.state.deny = true;
      try {
        const fork = await action('pull_request', { INPUT_URL: '', INPUT_TOKEN: '' });
        expect(fork.code).toBe(0);
        expect(fork.outputs).toMatchObject({ mode: 'plan', changes: 'false', 'exit-code': '0' });
        expect(fork.summary).toContain('### ✅ Opsvorn: the configuration in `opsvorn` is valid');
        expect(fork.summary).toContain('Not planned: the url or token input is empty');
        expect(fork.stdout).toContain('::warning title=Opsvorn::The url or token input is empty');
        expect(fork.stdout).toContain('::warning title=Opsvorn::Could not comment on the pull request');
      } finally {
        gh.state.deny = false;
      }
    }, 120_000);

    it('comment.mjs finds its comment by the marker and keeps comments under the size limit', async () => {
      const mod = (await import(join(ACTION, 'comment.mjs'))) as Json;
      const marker = '<!-- opsvorn-plan: unit -->';
      const opts = { apiUrl: `${gh.url}/`, repo: 'acme/platform', token: 'ghs_fake-token', pr: 8, marker };
      expect(await mod.upsertComment({ ...opts, text: 'first' })).toMatchObject({ action: 'created' });
      expect(await mod.upsertComment({ ...opts, text: 'first\n' })).toMatchObject({ action: 'unchanged' });
      const updated = await mod.upsertComment({ ...opts, text: 'second' });
      expect(updated).toMatchObject({ action: 'updated', url: expect.stringContaining('/pull/8#issuecomment-') });
      expect(gh.comments.filter((c) => c.pr === 8).map((c) => c.body)).toEqual([`${marker}\nsecond`]);
      await expect(mod.upsertComment({ ...opts, pr: undefined, text: 'x' })).rejects.toThrow(/No pull request number/);

      const long = mod.commentBody('x'.repeat(70_000), marker) as string;
      expect(long.length).toBeLessThanOrEqual(mod.MAX_BODY);
      expect(long.endsWith('(truncated; the full output is in the job summary)')).toBe(true);
      const eventFile = join(tmp.dir, 'event-unit.json');
      writeFileSync(eventFile, JSON.stringify({ pull_request: { number: 12 } }));
      expect(mod.pullRequestNumber({ GITHUB_EVENT_PATH: eventFile })).toBe(12);
      expect(mod.pullRequestNumber({ GITHUB_REF: 'refs/pull/9/merge' })).toBe(9);
      expect(mod.pullRequestNumber({ GITHUB_REF: 'refs/heads/main' })).toBeUndefined();
    }, 120_000);
  });

  it('prints help for every command', async () => {
    const top = await opsvornctl(['--help']);
    expect(top.code).toBe(0);
    const commands = [...top.stdout.matchAll(/^ {2}([a-z-]+) {2,}\S/gm)].map((m) => m[1]!);
    expect(commands).toEqual(expect.arrayContaining(['validate', 'plan', 'apply', 'drift', 'import', 'iac-scan', 'login']));
    for (const cmd of commands) {
      const res = await opsvornctl(['help', cmd]);
      expect([cmd, res.code]).toEqual([cmd, 0]);
      expect(res.stdout).toContain(`opsvornctl ${cmd}`);
    }
    const typo = await opsvornctl(['plna']);
    expect(typo.code).toBe(1);
    expect(typo.stderr).toContain('Unknown command "plna" (did you mean "plan"?)');
  }, 120_000);

  it('logs out by revoking its API key', async () => {
    const res = await opsvornctl(['logout']);
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe(`Logged out of ${url}; its API key was revoked.`);
    expect((await h.api<Json[]>('GET', '/api-keys')).map((k) => k.id)).not.toContain(keyId);
    expect(readConfig().profiles.default).toEqual({ url });

    const after = await opsvornctl(['whoami']);
    expect(after.code).toBe(1);
    expect(after.stderr).toContain(`error: Not logged in to ${url}`);
  }, 60_000);
});
