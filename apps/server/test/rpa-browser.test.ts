// RPA browser bots in a real headless Chromium (skipped when no Chromium is installed): signing in with a
// vault login and its one-time code, reading every page of a table, downloading a CSV and uploading files,
// self-healing selectors, failure screenshots, an approval that resumes in a fresh browser by re-running
// the login group, and the element picker. Bots only drive the local Acme back office (scripts/demo-rpa.ts).
import { existsSync } from 'node:fs';
import type { LightMyRequestResponse } from 'fastify';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { samplePayouts, startPortal, type Portal } from '../scripts/demo-rpa';
import { createOpsvorn } from '../src/app';
import { sleep } from '../src/lib/util';
import type { RpaDefinition, RpaSelector, RpaStep, RpaTarget } from '../src/shared/rpa';

type Json = Record<string, any>;

const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const PASSWORD = 'correct horse battery';
const FINAL = ['succeeded', 'failed', 'cancelled', 'timed_out'];

function chromiumInstalled(): boolean {
  const custom = process.env.OPSVORN_BROWSER_PATH?.trim();
  try {
    return existsSync(custom || chromium.executablePath());
  } catch {
    return false;
  }
}

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let portal: Portal;
let cookie = '';

function call(method: string, url: string, body?: unknown) {
  return opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });
}

async function ok<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await call(method, url, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : null) as T;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

const waitRun = (id: string, statuses = FINAL) =>
  waitFor(
    async () => {
      const run = await ok('GET', `/rpa/runs/${id}`);
      return statuses.includes(run.status) ? run : null;
    },
    60_000,
    `run ${id} to reach ${statuses.join('/')}`,
  );

const step = (id: string, type: string, args: Record<string, unknown> = {}, more: Partial<RpaStep> = {}): RpaStep => ({ id, type: type as RpaStep['type'], args, ...more });
const def = (steps: RpaStep[], extra: Partial<RpaDefinition> = {}): RpaDefinition => ({ inputs: [], outputs: [], ...extra, steps });
const el = (description: string, ...selectors: RpaSelector[]): RpaTarget => ({ description, selectors });
const by = {
  label: (value: string): RpaSelector => ({ by: 'label', value }),
  role: (role: string, value: string): RpaSelector => ({ by: 'role', role, value }),
  css: (value: string): RpaSelector => ({ by: 'css', value }),
  testid: (value: string): RpaSelector => ({ by: 'testid', value }),
};

/** Signs in to the back office; approvals re-run it on resume, since the browser starts fresh. */
const loginGroup = (): RpaStep =>
  step(
    'login',
    'group',
    {},
    {
      label: 'Sign in to the back office',
      blocks: {
        body: [
          step('lg1', 'goto', { url: '{{ env.PORTAL_URL }}/login' }),
          step('lg2', 'fill', { target: el('Email', by.label('Email')), value: '{{ vault.acme_portal.username }}' }),
          step('lg3', 'fill', { target: el('Password', by.label('Password')), value: '{{ vault.acme_portal.password }}' }),
          step('lg4', 'fill', { target: el('One-time code', by.label('One-time code')), value: '{{ vault.acme_portal.code }}' }),
          step('lg5', 'click', { target: el('Sign in button', by.role('button', 'Sign in')) }),
          step('lg6', 'waitFor', { mode: 'url', url: '/payouts' }),
        ],
      },
    },
  );

async function publishedBot(name: string, draft: RpaDefinition, extra: Json = {}): Promise<Json> {
  const bot = await ok('POST', '/rpa/bots', { name, draft, ...extra });
  return ok('POST', `/rpa/bots/${bot.id}/publish`, { note: 'First version' });
}

const startRun = (botId: string, inputs: Json = {}) => ok('POST', `/rpa/bots/${botId}/runs`, { inputs });

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

describe.skipIf(!chromiumInstalled())('browser bots', () => {
  beforeAll(async () => {
    portal = await startPortal({ totpSecret: TOTP_SECRET, password: PASSWORD });
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    opsvorn.ctx.isLeader = () => true;
    const res = await call('POST', '/auth/setup', { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
    expect(res.statusCode).toBe(200);
    cookie = cookieOf(res);
    await ok('PUT', '/rpa/env', { vars: { PORTAL_URL: portal.url } });
    await ok('POST', '/rpa/vault', { name: 'acme_portal', type: 'login', fields: { username: 'ops@acme.test', password: PASSWORD, totp: TOTP_SECRET }, description: 'Acme back office' });
  }, 60_000);

  afterAll(async () => {
    await opsvorn?.close();
    await portal?.close();
  });

  it('signs in with a one-time code, reads every page of a table, downloads a CSV and uploads files', async () => {
    const bot = await ok('POST', '/rpa/bots', {
      name: 'Payouts export',
      draft: def(
        [
          loginGroup(),
          step('s0', 'set', { var: 'rows', value: '[]' }),
          step(
            'pg',
            'paginate',
            { next: el('Next page', by.role('link', 'Next'), by.css('nav.pager .next')), maxPages: 10 },
            {
              blocks: {
                body: [
                  step('t1', 'extractTable', { target: el('Payouts table', by.css('#payouts')), var: 'pageRows' }),
                  step('s1', 'set', { var: 'rows', value: 'flatten([rows, pageRows])' }),
                ],
              },
            },
          ),
          step('x1', 'extract', { target: el('Settled total', by.testid('settled-total')), var: 'settledText' }),
          step('s2', 'set', { var: 'paid', value: "round(sum(where(rows, 'Status', 'paid'), 'Amount'), 2)" }),
          step('a1', 'assert', { condition: 'abs(number(settledText) - paid) < 0.01', message: 'The table adds up to {{ paid }}, the page says {{ settledText }}' }),
          step('d1', 'download', { target: el('Export CSV link', by.testid('export-csv')), var: 'csv' }),
          step('g1', 'goto', { url: '{{ env.PORTAL_URL }}/upload' }),
          step('u1', 'upload', { target: el('Remittance file', by.label('Remittance file')), source: 'asset', file: 'remittance.txt' }),
          step('c1', 'click', { target: el('Upload button', by.role('button', 'Upload')) }),
          step('w1', 'waitFor', { mode: 'text', text: 'Received remittance.txt' }),
          step('g2', 'goto', { url: '{{ env.PORTAL_URL }}/upload' }),
          step('u2', 'upload', { target: el('Remittance file', by.label('Remittance file')), source: 'download', file: '{{ csv }}' }),
          step('c2', 'click', { target: el('Upload button', by.role('button', 'Upload')) }),
          step('w2', 'waitFor', { mode: 'text', text: 'Received {{ csv }}' }),
          step('sh', 'screenshot', {}),
          step('o1', 'output', { name: 'payouts', value: 'len(rows)' }),
          step('o2', 'output', { name: 'paid', value: 'paid' }),
          step('o3', 'output', { name: 'file', value: 'csv' }),
        ],
        { outputs: [{ name: 'payouts' }, { name: 'paid' }, { name: 'file' }] },
      ),
    });
    expect(bot.kind).toBe('browser');
    const remittance = Buffer.from('reference,amount\r\nINV-1001,4200.00\r\n');
    await ok('POST', `/rpa/bots/${bot.id}/assets`, { name: 'remittance.txt', mime: 'text/plain', data: remittance.toString('base64') });
    await ok('POST', `/rpa/bots/${bot.id}/publish`, { note: 'First version' });

    const run = await waitRun((await startRun(bot.id)).id);
    expect(run.error).toBeNull();
    expect(run.status).toBe('succeeded');

    const expectedPaid = Math.round(samplePayouts().filter((p) => p.status === 'paid').reduce((s, p) => s + p.amount, 0) * 100) / 100;
    expect(run.outputs).toEqual({ payouts: 12, paid: expectedPaid, file: 'payouts-2026-12-14.csv' });

    const byId = (id: string) => run.steps.filter((s: Json) => s.stepId === id);
    expect(byId('pg')[0]).toMatchObject({ status: 'succeeded', detail: { pages: 3, stopped: 'next disabled' } });
    expect(byId('t1').map((s: Json) => [s.iteration, s.detail.rows])).toEqual([
      [0, 5],
      [1, 5],
      [2, 2],
    ]);
    expect(byId('t1')[0].detail.columns).toEqual(['Payout', 'Date', 'Amount', 'Status']);
    expect(byId('lg2')[0]).toMatchObject({ status: 'succeeded', strategy: 'label', healed: false });
    expect(byId('lg5')[0].strategy).toBe('role');
    // Vault values (the login and its one-time code) never reach the timeline or the log.
    expect(byId('lg3')[0].detail.value).toBe('••••••');
    expect(byId('lg4')[0].detail.value).toBe('••••••');
    const recorded = JSON.stringify({ steps: run.steps, logs: run.logs, outputs: run.outputs });
    expect(recorded).not.toContain(PASSWORD);
    expect(recorded).not.toContain('ops@acme.test');
    expect(byId('sh')[0].screenshot).toEqual(expect.any(String));

    expect(run.files).toEqual([expect.objectContaining({ name: 'payouts-2026-12-14.csv', kind: 'download', mime: expect.stringContaining('text/csv') })]);
    const file = await call('GET', `/rpa/files/${run.files[0].id}`);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-disposition']).toContain('attachment');
    expect(file.body.split('\r\n')[0]).toBe('payout,date,amount,status');
    expect(file.body.split('\r\n').filter(Boolean)).toHaveLength(13);

    expect(portal.state).toMatchObject({ logins: 1, failedLogins: 0, downloads: 1 });
    expect(portal.state.uploads).toEqual([
      { name: 'remittance.txt', size: remittance.length },
      { name: 'payouts-2026-12-14.csv', size: file.rawPayload.length },
    ]);

    const shot = await call('GET', `/artifacts/${byId('sh')[0].screenshot}`);
    expect(shot.statusCode).toBe(200);
    expect([...shot.rawPayload.subarray(0, 2)]).toEqual([0xff, 0xd8]);
  }, 90_000);

  it('heals a broken selector with the next one and keeps a screenshot of failures', async () => {
    const restock = await publishedBot(
      'Restock one item',
      def(
        [
          loginGroup(),
          step('g1', 'goto', { url: '{{ env.PORTAL_URL }}/inventory' }),
          // The first selector is stale (the field was renamed); the label still finds it.
          step('f1', 'fill', { target: el('SKU field', by.css('#sku-code'), by.label('SKU')), value: '{{ inputs.sku }}' }),
          step('f2', 'fill', { target: el('Quantity field', by.label('Quantity')), value: '{{ inputs.qty }}' }),
          step('c1', 'click', { target: el('Place purchase order button', by.role('button', 'Place purchase order')) }),
          step('x1', 'extract', { target: el('Confirmation', by.role('status', '')), var: 'confirmation' }),
          step('o1', 'output', { name: 'confirmation', value: 'confirmation' }),
        ],
        { inputs: [{ name: 'sku', type: 'string', required: true }, { name: 'qty', type: 'number', required: true }], outputs: [{ name: 'confirmation' }] },
      ),
    );
    const run = await waitRun((await startRun(restock.id, { sku: 'CAP-007', qty: 5 })).id);
    expect(run.error).toBeNull();
    expect(run.outputs).toEqual({ confirmation: 'Purchase order placed: 5 × CAP-007' });
    const healed = run.steps.find((s: Json) => s.stepId === 'f1');
    expect(healed).toMatchObject({ status: 'succeeded', healed: true, strategy: 'label (fallback #2)' });
    expect(portal.state.restocks).toEqual([{ sku: 'CAP-007', qty: 5 }]);

    const broken = await publishedBot(
      'Approve payouts',
      def([loginGroup(), step('c1', 'click', { target: el('Approve all button', by.testid('approve-all')) })]),
      { settings: { stepTimeoutMs: 1000, alert: { enabled: false } } },
    );
    const failed = await waitRun((await startRun(broken.id)).id);
    expect(failed).toMatchObject({ status: 'failed', errorStepId: 'c1' });
    expect(failed.error).toContain('Could not find "Approve all button" within 1000 ms: none of its 1 selector matched');
    const failedStep = failed.steps.find((s: Json) => s.stepId === 'c1');
    expect(failedStep).toMatchObject({ status: 'failed', screenshot: expect.any(String) });
    // Steps that passed keep no screenshot with the default "failures" setting.
    expect(failed.steps.filter((s: Json) => s.status === 'succeeded' && s.screenshot)).toEqual([]);
    const shot = await call('GET', `/artifacts/${failedStep.screenshot}`);
    expect(shot.statusCode).toBe(200);
    expect(shot.headers['content-type']).toContain('image/jpeg');
  }, 90_000);

  it('pauses for approval with a screenshot and resumes in a fresh browser after signing in again', async () => {
    const bot = await publishedBot(
      'Restock low stock',
      def(
        [
          loginGroup(),
          step('g1', 'goto', { url: '{{ env.PORTAL_URL }}/inventory' }),
          step('t1', 'extractTable', { target: el('Stock table', by.css('#stock')), var: 'stock' }),
          step('s1', 'set', { var: 'low', value: '[]' }),
          step(
            'l1',
            'loop',
            { source: 'list', items: 'stock', as: 'item' },
            {
              blocks: {
                body: [
                  step(
                    'i1',
                    'if',
                    { condition: 'number(item.OnHand) < number(item.ReorderPoint)' },
                    { blocks: { then: [step('s2', 'set', { var: 'low', value: 'append(low, {sku: item.SKU, qty: number(item.ReorderPoint) * 2 - number(item.OnHand)})' })] } },
                  ),
                ],
              },
            },
          ),
          step('ap', 'approval', { title: 'Restock {{ len(low) }} items?', data: 'low', resumeFrom: 'login', timeoutMinutes: 60 }),
          step(
            'l2',
            'loop',
            { source: 'list', items: 'low', as: 'order' },
            {
              blocks: {
                body: [
                  step('g2', 'goto', { url: '{{ env.PORTAL_URL }}/inventory' }),
                  step('f1', 'fill', { target: el('SKU field', by.label('SKU')), value: '{{ order.sku }}' }),
                  step('f2', 'fill', { target: el('Quantity field', by.label('Quantity')), value: '{{ order.qty }}' }),
                  step('c1', 'click', { target: el('Place purchase order button', by.role('button', 'Place purchase order')) }),
                  step('w1', 'waitFor', { mode: 'text', text: 'Purchase order placed: {{ order.qty }} × {{ order.sku }}' }),
                ],
              },
            },
          ),
          step('o1', 'output', { name: 'restocked', value: "join(pluck(low, 'sku'), ', ')" }),
        ],
        { outputs: [{ name: 'restocked' }] },
      ),
    );
    const loginsBefore = portal.state.logins;
    const started = await startRun(bot.id);
    const waiting = await waitRun(started.id, ['waiting', ...FINAL]);
    expect(waiting).toMatchObject({ status: 'waiting', message: 'Waiting for approval: Restock 2 items?' });
    const [approval] = await ok<Json[]>('GET', `/rpa/approvals?status=pending&botId=${bot.id}`);
    expect(approval).toMatchObject({
      runId: started.id,
      title: 'Restock 2 items?',
      data: [
        { sku: 'TEE-042', qty: 68 },
        { sku: 'BTL-310', qty: 43 },
      ],
      screenshot: expect.any(String),
    });
    expect(portal.state.restocks.filter((r) => r.sku !== 'CAP-007')).toEqual([]);

    await ok('POST', `/rpa/approvals/${approval.id}/decision`, { approved: true, comment: 'Go ahead' });
    const run = await waitRun(started.id);
    expect(run.error).toBeNull();
    expect(run).toMatchObject({ status: 'succeeded', outputs: { restocked: 'TEE-042, BTL-310' } });
    // The browser closed during the pause, so the login group ran again before the purchase orders.
    expect(portal.state.logins - loginsBefore).toBe(2);
    expect(run.steps.filter((s: Json) => s.stepId === 'login').map((s: Json) => s.segment)).toEqual([0, 1]);
    expect(portal.state.restocks.slice(-2)).toEqual([
      { sku: 'TEE-042', qty: 68 },
      { sku: 'BTL-310', qty: 43 },
    ]);
  }, 90_000);

  it('snapshots a page for the element picker with ranked selectors', async () => {
    const bot = await ok('POST', '/rpa/bots', { name: 'Picker', draft: def([]) });
    const run = await ok('POST', `/rpa/bots/${bot.id}/picker`, { url: `${portal.url}/login` });
    const done = await waitRun(run.id);
    expect(done.status).toBe('succeeded');
    const snap = await ok('GET', `/rpa/runs/${run.id}/snapshot`);
    expect(snap).toMatchObject({ url: `${portal.url}/login`, title: 'Sign in · Acme back office', screenshot: expect.any(String) });
    const email = snap.elements.find((e: Json) => e.label === 'Email');
    expect(email.selectors.slice(0, 3)).toEqual([
      { by: 'testid', value: 'login-email' },
      { by: 'role', role: 'textbox', value: 'Email' },
      { by: 'label', value: 'Email' },
    ]);
    expect(email.selectors.at(-1)).toEqual({ by: 'css', value: '#username' });
    const signIn = snap.elements.find((e: Json) => e.role === 'button' && e.name === 'Sign in');
    expect(signIn.selectors).toContainEqual({ by: 'role', role: 'button', value: 'Sign in' });
  }, 60_000);
});
