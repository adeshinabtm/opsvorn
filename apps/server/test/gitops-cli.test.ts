// vigilctl against a listening Opsvorn, and the GitHub Action (run.sh, comment.mjs) against local fakes.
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
const BROKEN = `apiVersion: vigil.dev/v1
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
apiVersion: vigil.dev/v1
kind: Monitr
metadata:
  name: typo
spec: {}
---
apiVersion: vigil.dev/v1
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

describe('vigilctl against a running Opsvorn', () => {
  let h: Harness;
  let url: string;
  let tmp: ReturnType<typeof scratchDir>;
  let configFile: string;
  let planId: string;
  let keyId: string;
  const closers: Array<() => Promise<void>> = [];
  const checkoutEnv = { CHECKOUT_API_URL: CHECKOUT_URL };
  const varFlag = ['--var', `CHECKOUT_API_URL=${CHECKOUT_URL}`];

  const vigilctl = (args: string[], opts: { env?: Record<string, string | undefined>; input?: string } = {}) =>
    exec(process.execPath, [CLI, ...args], {
      cwd: tmp.dir,
      env: { PATH, HOME: tmp.dir, NO_COLOR: '1', VIGIL_CONFIG: configFile, ...opts.env },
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
    await h.vigil.app.listen({ port: 0, host: '127.0.0.1' });
    url = `http://127.0.0.1:${(h.vigil.app.server.address() as AddressInfo).port}`;
    tmp = scratchDir('cli');
    configFile = join(tmp.dir, '.config', 'vigil', 'config.json');
    cpSync(EXAMPLES, join(tmp.dir, 'vigil'), { recursive: true });
  });
  afterAll(async () => {
    for (const close of closers) await close();
    await h?.close();
    tmp?.cleanup();
  });

  it('validates offline, with hints for misspelt kinds and JSON output', async () => {
    const ok = await vigilctl(['validate', 'vigil']);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toMatch(new RegExp(`✓ ${EXAMPLE_TOTAL} documents valid \\(.+\\) \\[offline\\]`));

    mkdirSync(join(tmp.dir, 'broken'));
    writeFileSync(join(tmp.dir, 'broken', 'bad.yaml'), BROKEN);
    const text = await vigilctl(['validate', 'broken']);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('✗ broken/bad.yaml #1: Monitor/bad-monitor: spec.intervalSeconds: must be an integer (got "often")');
    expect(text.stdout).toContain('✗ 4 errors in 1 file');

    const res = await vigilctl(['validate', 'broken', '-o', 'json']);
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
    const none = await vigilctl(['get', 'monitors']);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain('error: No Opsvorn server configured');

    const bad = await vigilctl(['whoami', '--url', url, '--token', 'vgl_not-a-real-key']);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('hint: Run "vigilctl login"');
  }, 60_000);

  it('logs in with a password and saves only a new API key, readable by the owner alone', async () => {
    const res = await vigilctl(['login', '--url', `${url}/api/v1/`, '--email', 'owner@example.com', '--password-stdin'], { input: 'owner-password\n' });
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
    expect(keys.find((k) => k.id === keyId)).toMatchObject({ name: expect.stringMatching(/^vigilctl \(.+@.+\)$/), role: 'owner' });

    const me = await vigilctl(['whoami', '-o', 'json']);
    expect(me.code).toBe(0);
    expect(JSON.parse(me.stdout)).toMatchObject({ email: 'owner@example.com', role: 'owner', url, credentials: 'profile "default"' });
  }, 60_000);

  it('stores the secret, plans, applies the stored plan by its short id, then finds no changes', async () => {
    const secret = await vigilctl(['secrets', 'set', 'slack', 'webhookUrl=-'], { input: `${SLACK_HOOK}\n` });
    expect(secret.code).toBe(0);
    expect(secret.stdout.trim()).toBe('Created secret slack (keys: webhookUrl).');
    const secrets = await vigilctl(['secrets']);
    expect(secrets.stdout).toMatch(/^NAME\s+KEYS\s+USED BY\s+UPDATED\s+DESCRIPTION$/m);
    expect(secrets.stdout).toMatch(/^slack\s+webhookUrl\s+unused/m);
    expect(secrets.stdout).not.toContain(SLACK_HOOK);

    const missing = await vigilctl(['plan', 'vigil']);
    expect(missing.code).toBe(1);
    expect(missing.stdout + missing.stderr).toContain('CHECKOUT_API_URL');

    const diff = await vigilctl(['diff', 'vigil', ...varFlag]);
    expect(diff.stderr).toBe('');
    expect(diff.code).toBe(2);
    expect(diff.stdout).toContain(`Plan: ${EXAMPLE_TOTAL} to create, 0 to update, 0 to delete.`);

    const planned = await vigilctl(['plan', 'vigil', '-o', 'json', '--commit', 'feedface', '--message', 'Add the checkout API'], {
      env: { VIGIL_VAR_CHECKOUT_API_URL: CHECKOUT_URL },
    });
    expect(planned.code).toBe(0);
    const plan = JSON.parse(planned.stdout);
    expect(plan).toMatchObject({ status: 'planned', commit: 'feedface', commitMessage: 'Add the checkout API', summary: { create: EXAMPLE_TOTAL } });
    expect(planned.stdout).not.toContain(SLACK_HOOK);
    planId = plan.id;

    const applied = await vigilctl(['apply', '--plan', planId.slice(0, 8)]);
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain(`Apply complete: ${EXAMPLE_TOTAL} created, 0 updated, 0 deleted.`);

    // envRef values also come from the environment, but only for names the files reference.
    const clean = await vigilctl(['diff', 'vigil'], { env: checkoutEnv });
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain(`No changes. ${EXAMPLE_TOTAL} resources match the configuration.`);

    const plans = await vigilctl(['plans']);
    expect(plans.code).toBe(0);
    expect(plans.stdout).toMatch(new RegExp(`^${planId.slice(0, 8)}\\s+applied\\s+manual\\s+\\S+\\s+feedfac\\s`, 'm'));

    const md = await vigilctl(['plan', 'vigil', '--no-save', '--detailed-exitcode', '-o', 'markdown', '--out', 'out/plan.md', ...varFlag]);
    expect(md.code).toBe(0);
    expect(readFileSync(join(tmp.dir, 'out', 'plan.md'), 'utf8')).toMatch(/^### ✅ Opsvorn plan: no changes\n/);

    const unconfirmed = await vigilctl(['apply', 'vigil', ...varFlag]);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toContain('error: apply needs a confirmation');
  }, 60_000);

  it('lists resources, prints one as YAML, and exports documents that plan no changes', async () => {
    const list = await vigilctl(['get', 'monitors']);
    expect(list.code).toBe(0);
    expect(list.stdout).toMatch(/^NAME\s+DISPLAY NAME\s+MANAGED BY\s+DRIFT$/m);
    expect(list.stdout).toMatch(/^checkout-api-uptime\s+Checkout API uptime\s+code \(manual\)/m);

    const names = await vigilctl(['get', '-o', 'name']);
    expect(names.stdout.split('\n')).toEqual(expect.arrayContaining(['Monitor/checkout-api-uptime', 'Service/checkout-api', 'Dashboard/checkout-api-overview']));

    const one = await vigilctl(['get', 'monitor', 'checkout-api-uptime']);
    expect(one.code).toBe(0);
    expect(one.stdout).toMatch(/^kind: Monitor$/m);
    expect(one.stdout).toMatch(/^ {2}name: checkout-api-uptime$/m);
    expect(one.stdout).toContain(CHECKOUT_URL);

    const nope = await vigilctl(['get', 'monitor', 'no-such-monitor']);
    expect(nope.code).toBe(1);
    expect(nope.stderr).toContain('"no-such-monitor" not found');

    const exported = await vigilctl(['export', '--managed', '-d', 'exported']);
    expect(exported.code).toBe(0);
    expect(exported.stderr).toMatch(new RegExp(`Exported ${EXAMPLE_TOTAL} documents to exported \\(\\d+ files\\)\\.`));
    const files = walk(join(tmp.dir, 'exported')).filter((f) => /\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(1);
    expect(files.map((f) => readFileSync(f, 'utf8')).join('\n')).not.toContain(SLACK_HOOK);

    const roundTrip = await vigilctl(['diff', 'exported']);
    expect(roundTrip.stdout).toContain('No changes.');
    expect(roundTrip.code).toBe(0);
  }, 60_000);

  it('reports drift with exit code 2 until the configuration is applied again', async () => {
    const monitors = await h.api<Json[]>('GET', '/monitors');
    const uptime = monitors.find((m) => m.name === 'Checkout API uptime')!;
    await h.api('PATCH', `/monitors/${uptime.id}`, { failureThreshold: 5 });

    const drifted = await vigilctl(['drift', '--check']);
    expect(drifted.code).toBe(2);
    expect(drifted.stdout).toMatch(/^~ Monitor\/checkout-api-uptime {2}drifted/m);
    expect(drifted.stdout).toContain('~ failureThreshold: 2 → 5');

    const json = await vigilctl(['drift', '-o', 'json']);
    expect(json.code).toBe(2);
    expect(JSON.parse(json.stdout).items).toEqual([expect.objectContaining({ kind: 'Monitor', name: 'checkout-api-uptime', status: 'drifted' })]);

    const fixed = await vigilctl(['apply', 'vigil', '--yes'], { env: checkoutEnv });
    expect(fixed.code).toBe(0);
    expect(fixed.stdout).toContain('Apply complete: 0 created, 1 updated, 0 deleted.');

    const clean = await vigilctl(['drift', '--check']);
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain('✓ No drift');
  }, 60_000);

  it('deletes a resource only with a confirmation', async () => {
    const unconfirmed = await vigilctl(['delete', 'dashboard', 'checkout-api-overview']);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toContain('needs a confirmation');

    const deleted = await vigilctl(['delete', 'dashboard', 'checkout-api-overview', '--yes']);
    expect(deleted.code).toBe(0);
    expect(deleted.stdout.trim()).toBe('Deleted Dashboard/checkout-api-overview.');

    const diff = await vigilctl(['diff', 'vigil', ...varFlag]);
    expect(diff.code).toBe(2);
    expect(diff.stdout).toContain(`Plan: 1 to create, 0 to update, 0 to delete, ${EXAMPLE_TOTAL - 1} unchanged.`);
  }, 60_000);

  it('imports an Uptime Kuma backup into documents that validate and plan, storing its credentials', async () => {
    writeFileSync(join(tmp.dir, 'kuma.json'), JSON.stringify(KUMA_BACKUP));
    const res = await vigilctl(['import', 'uptime-kuma', 'kuma.json', '--secret-name', 'kuma', '--store-secrets', '--out', 'imported/kuma.yaml']);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain('Converted 3 documents (1 NotificationChannel, 2 Monitor).');
    expect(res.stderr).toContain('Created secret kuma (keys: kuma-slack.webhookUrl).');
    const yaml = readFileSync(join(tmp.dir, 'imported', 'kuma.yaml'), 'utf8');
    expect(yaml).toMatch(/^ {2}name: shop-homepage$/m);
    expect(yaml).toContain('source:uptime-kuma');
    expect(yaml).not.toContain('KUMA-CLI-SECRET');

    expect((await vigilctl(['validate', 'imported'])).code).toBe(0);
    const diff = await vigilctl(['diff', 'imported']);
    expect(diff.code).toBe(2);
    expect(diff.stdout).toContain('Plan: 3 to create, 0 to update, 0 to delete.');
  }, 60_000);

  it('reads Datadog monitors from the API (a local fake) and maps @handles to channels', async () => {
    const dd = await fake((r, res) => (r.url.startsWith('/api/v1/monitor?') ? sendJson(res, 200, DATADOG_MONITORS) : sendJson(res, 404, { errors: ['Not found'] })));
    const noKeys = await vigilctl(['import', 'datadog-monitors', '--api', '--dd-url', dd.url]);
    expect(noKeys.code).toBe(1);
    expect(noKeys.stderr).toContain('--api needs DD_API_KEY and DD_APP_KEY');
    expect(dd.requests).toHaveLength(0);

    const res = await vigilctl(['import', 'datadog-monitors', '--api', '--dd-url', dd.url, '--dd-tags', 'team:core', '--channel-map', 'slack-ops=ops-slack'], {
      env: { DD_API_KEY: 'dd-api-key', DD_APP_KEY: 'dd-app-key' },
    });
    expect(res.code).toBe(0);
    expect(dd.requests).toHaveLength(1);
    const [req] = dd.requests;
    expect(req!.url).toBe('/api/v1/monitor?page=0&page_size=1000&monitor_tags=team%3Acore');
    expect(req!.headers).toMatchObject({ 'dd-api-key': 'dd-api-key', 'dd-application-key': 'dd-app-key' });
    expect(res.stderr).toContain(`Fetched 2 monitors from ${dd.url}.`);
    expect(res.stdout).toMatch(/^ {2}name: high-cpu-on$/m);
    expect(res.stdout).toMatch(/^ {2}name: checkout-error-logs$/m);
    expect(res.stdout).toMatch(/channels:\n\s+- ops-slack/);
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
    cpSync(join(EXAMPLES, 'services.yaml'), join(tmp.dir, 'infra', 'vigil-services.yaml'));
    const ci = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/platform', GITHUB_REF_NAME: 'main', GITHUB_SHA: 'abc1234' };
    const scan = (...args: string[]) => vigilctl(['iac-scan', 'infra', '--url', posture.url, '--token', 'vgl_scanner', ...args], { env: ci });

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

  it('serves vigilctl and its schema to anyone, with an ETag', async () => {
    const info = await h.vigil.app.inject({ method: 'GET', url: '/api/v1/gitops/cli' });
    expect(info.statusCode).toBe(200);
    const version = /export const VERSION = '([^']+)'/.exec(readFileSync(CLI, 'utf8'))![1];
    expect(info.json()).toMatchObject({
      name: 'vigilctl',
      version,
      files: ['http://vigil.test/api/v1/gitops/cli/vigilctl.mjs', 'http://vigil.test/api/v1/gitops/cli/schema.json'],
    });

    const file = await h.vigil.app.inject({ method: 'GET', url: '/api/v1/gitops/cli/vigilctl.mjs' });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toMatch(/^text\/javascript/);
    expect(file.body).toBe(readFileSync(CLI, 'utf8'));
    expect(file.body.startsWith('#!/usr/bin/env node')).toBe(true);
    const etag = file.headers.etag as string;
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    const cached = await h.vigil.app.inject({ method: 'GET', url: '/api/v1/gitops/cli/vigilctl.mjs', headers: { 'if-none-match': etag } });
    expect(cached.statusCode).toBe(304);

    const schema = await h.vigil.app.inject({ method: 'GET', url: '/api/v1/gitops/cli/schema.json' });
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
        INPUT_PATH: 'vigil',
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
      expect(run.outputs['summary-file']).toBe(join(run.runner, 'temp', 'vigil-action', 'plan.md'));
      expect(run.summary).toMatch(/^### 📋 Opsvorn plan: 1 to create, 0 to update, 0 to delete\n/);
      expect(run.summary).toContain('| ➕ | Dashboard/checkout-api-overview | create | vigil/dashboards/checkout-api.yaml');
      expect(run.summary).toContain('commit 0123456789ab');
      expect((await h.api('GET', '/gitops/plans?limit=200')).plans.length).toBe(before);

      expect(gh.comments).toHaveLength(1);
      expect(gh.comments[0]!.body.startsWith('<!-- vigil-plan: vigil -->\n### 📋 Opsvorn plan: 1 to create')).toBe(true);
      const post = gh.requests.find((r) => r.method === 'POST')!;
      expect(post.headers).toMatchObject({ authorization: 'Bearer ghs_fake-token', accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' });
      expect(run.stdout).toContain('Pull request comment created: https://github.test/acme/platform/pull/7#issuecomment-');
      // The vars input never reaches the log.
      expect(run.stdout + run.stderr).not.toContain('INPUT_VARS');
      expect(statSync(join(run.runner, 'temp', 'vigil-action', 'vars.env')).mode & 0o777).toBe(0o600);
    }, 120_000);

    it('applies on a push to the default branch, downloading vigilctl from the server', async () => {
      // A copy of the action without the Opsvorn repository next to it fetches the CLI from Opsvorn.
      const copy = join(tmp.dir, 'actions', 'vigil');
      cpSync(ACTION, copy, { recursive: true });
      const requests = gh.requests.length;
      const run = await action('push', {}, { script: join(copy, 'run.sh') });
      expect(run.stdout).not.toContain('::error');
      expect(run.code).toBe(0);
      expect(run.outputs).toMatchObject({ mode: 'apply', changes: 'true', 'exit-code': '0' });
      expect(run.summary).toMatch(/^### ✅ Opsvorn apply: applied/);
      expect(readFileSync(join(run.runner, 'temp', 'vigil-action', 'cli', 'vigilctl.mjs'), 'utf8')).toBe(readFileSync(CLI, 'utf8'));
      expect(gh.requests.length).toBe(requests);

      const [latest] = (await h.api('GET', '/gitops/plans?limit=1')).plans as Json[];
      expect(latest).toMatchObject({ status: 'applied', commit: 'fedcba9876543210', commitMessage: 'Restore the dashboard' });
      expect((await vigilctl(['diff', 'vigil', ...varFlag])).code).toBe(0);
    }, 120_000);

    it('updates the same comment when the plan changes, and reports invalid files', async () => {
      const clean = await action('pull_request', {});
      expect(clean.code).toBe(0);
      expect(clean.outputs).toMatchObject({ mode: 'plan', changes: 'false', 'exit-code': '0' });
      expect(gh.comments).toHaveLength(1);
      expect(gh.comments[0]!.body).toMatch(/^<!-- vigil-plan: vigil -->\n### ✅ Opsvorn plan: no changes\n/);
      expect(gh.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);

      cpSync(join(tmp.dir, 'broken'), join(tmp.dir, 'vigil-bad'), { recursive: true });
      const invalid = await action('pull_request', { INPUT_PATH: 'vigil-bad' });
      expect(invalid.code).toBe(1);
      expect(invalid.outputs).toMatchObject({ mode: 'plan', changes: 'false', 'exit-code': '1' });
      expect(invalid.summary).toContain('### ❌ Opsvorn: the configuration in `vigil-bad` is invalid');
      expect(invalid.summary).toContain('Unknown kind "Monitr" (did you mean "Monitor"?)');
      expect(invalid.stdout).toContain('::error title=Opsvorn::The configuration in vigil-bad is invalid');
      expect(gh.comments).toHaveLength(2);
      expect(gh.comments[1]!.body.startsWith('<!-- vigil-plan: vigil-bad -->\n### ❌')).toBe(true);
    }, 120_000);

    it('only validates pull requests without the Opsvorn secrets, and survives a read-only GitHub token', async () => {
      gh.state.deny = true;
      try {
        const fork = await action('pull_request', { INPUT_URL: '', INPUT_TOKEN: '' });
        expect(fork.code).toBe(0);
        expect(fork.outputs).toMatchObject({ mode: 'plan', changes: 'false', 'exit-code': '0' });
        expect(fork.summary).toContain('### ✅ Opsvorn: the configuration in `vigil` is valid');
        expect(fork.summary).toContain('Not planned: the url or token input is empty');
        expect(fork.stdout).toContain('::warning title=Opsvorn::The url or token input is empty');
        expect(fork.stdout).toContain('::warning title=Opsvorn::Could not comment on the pull request');
      } finally {
        gh.state.deny = false;
      }
    }, 120_000);

    it('comment.mjs finds its comment by the marker and keeps comments under the size limit', async () => {
      const mod = (await import(join(ACTION, 'comment.mjs'))) as Json;
      const marker = '<!-- vigil-plan: unit -->';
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
    const top = await vigilctl(['--help']);
    expect(top.code).toBe(0);
    const commands = [...top.stdout.matchAll(/^ {2}([a-z-]+) {2,}\S/gm)].map((m) => m[1]!);
    expect(commands).toEqual(expect.arrayContaining(['validate', 'plan', 'apply', 'drift', 'import', 'iac-scan', 'login']));
    for (const cmd of commands) {
      const res = await vigilctl(['help', cmd]);
      expect([cmd, res.code]).toEqual([cmd, 0]);
      expect(res.stdout).toContain(`vigilctl ${cmd}`);
    }
    const typo = await vigilctl(['plna']);
    expect(typo.code).toBe(1);
    expect(typo.stderr).toContain('Unknown command "plna" (did you mean "plan"?)');
  }, 120_000);

  it('logs out by revoking its API key', async () => {
    const res = await vigilctl(['logout']);
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe(`Logged out of ${url}; its API key was revoked.`);
    expect((await h.api<Json[]>('GET', '/api-keys')).map((k) => k.id)).not.toContain(keyId);
    expect(readConfig().profiles.default).toEqual({ url });

    const after = await vigilctl(['whoami']);
    expect(after.code).toBe(1);
    expect(after.stderr).toContain(`error: Not logged in to ${url}`);
  }, 60_000);
});
