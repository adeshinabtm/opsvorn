// Browser tests against a local site, in a real headless Chromium (skipped when none is installed).
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { browserCheck, runBrowserTest, type BrowserStepEvent } from '../src/checks/browser';
import { decodePng, pngSize } from '../src/checks/visual';
import { emptyEnv } from '../src/telemetry/synthetics/env';
import { MASK, redactTestConfig } from '../src/telemetry/synthetics/secrets';
import { RESULT_ARTIFACT, type BrowserConfig, type SyntheticStepResult } from '../src/shared/types';
import type { SyntheticDetails } from '../src/shared/synthetics';

const require = createRequire(import.meta.url);

function findBrowser(): { ok: boolean; path?: string } {
  if (process.env.OPSVORN_BROWSER_PATH) return { ok: true, path: process.env.OPSVORN_BROWSER_PATH };
  try {
    const path = require('playwright-core').chromium.executablePath() as string;
    return { ok: fs.existsSync(path) };
  } catch {
    return { ok: false };
  }
}

const browser = findBrowser();

const page = (body: string, title = 'Acme Shop') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

const SEARCH_FORM = `<input id="q" aria-label="Search" style="position:absolute;left:20px;top:20px;width:200px;height:30px">
  <button id="go" style="position:absolute;left:20px;top:80px;width:120px;height:40px"
    onclick="location.href = '/rec/done?q=' + encodeURIComponent(document.getElementById('q').value) + (document.getElementById('fast').checked ? '&fast=1' : '')">Find</button>
  <input id="fast" type="checkbox" aria-label="Fast shipping" style="position:absolute;left:20px;top:140px;width:20px;height:20px;margin:0">`;

/** What /visual renders: tests change it to make the page look different. */
const visualPage = { color: '#2563eb', heading: 'Pricing' };

interface Seen {
  path: string;
  traceparent?: string;
  testHeader?: string;
  cookie?: string;
  testId?: string;
}

function startSite() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push({
      path: url.pathname + url.search,
      traceparent: req.headers.traceparent as string | undefined,
      testHeader: req.headers['x-env'] as string | undefined,
      cookie: req.headers.cookie,
      testId: req.headers['x-opsvorn-synthetics-test-id'] as string | undefined,
    });
    const send = (status: number, body: string, type = 'text/html') => {
      res.writeHead(status, { 'content-type': type });
      res.end(body);
    };
    switch (url.pathname) {
      case '/':
        return send(
          200,
          page(`<h1>Acme Shop</h1><p id="ping"></p><a id="login" href="/login">Log in</a>
            <script>fetch('/api/ping').then((r) => r.json()).then((j) => { document.getElementById('ping').textContent = j.ok ? 'pong' : 'no'; });</script>`),
        );
      case '/login':
        return send(
          200,
          page(
            `<h1>Sign in</h1><form id="f"><label for="email">Email</label><input id="email" name="email">
            <input id="password" type="password" placeholder="Password"><button type="submit">Sign in</button></form>
            <script>document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault();
              location.href = '/welcome?u=' + encodeURIComponent(document.getElementById('email').value) + '&p=' + document.getElementById('password').value.length; });</script>`,
            'Sign in',
          ),
        );
      case '/welcome':
        return send(
          200,
          page(`<h1>Welcome back</h1><p id="user">${url.searchParams.get('u') ?? ''}</p><p data-testid="order">Order ORD-42</p>
            <script>console.error('checkout widget failed');</script>`),
        );
      case '/visual':
        return send(
          200,
          page(
            `<style>body{margin:0;background:#fff}</style><div id="card" style="position:absolute;left:40px;top:40px;width:240px;height:120px;background:${visualPage.color}"></div>
            <h1 style="position:absolute;left:40px;top:200px;margin:0;font:600 28px sans-serif;color:#111">${visualPage.heading}</h1>`,
            'Visual',
          ),
        );
      case '/api/ping':
        return send(200, JSON.stringify({ ok: true, order: url.searchParams.get('order') }), 'application/json');
      // Recorder pages: absolutely positioned elements, so clicks land on known coordinates.
      case '/rec':
        return send(200, page(SEARCH_FORM, 'Search'));
      case '/rec/done':
        return send(200, page(`<h1 style="position:absolute;left:20px;top:20px;margin:0;font-size:24px">Results for ${url.searchParams.get('q') ?? ''}</h1>`, 'Results'));
      case '/private':
        if (req.headers.authorization !== `Basic ${Buffer.from('demo:pw-SECRET-2').toString('base64')}`) {
          res.writeHead(401, { 'www-authenticate': 'Basic realm="shop"', 'content-type': 'text/html' });
          return res.end(page('<h1>No entry</h1>', 'Unauthorized'));
        }
        return send(200, page(SEARCH_FORM, 'Private'));
      default:
        return send(404, page('<h1>Not found</h1>'));
    }
  });
  return new Promise<{ base: string; seen: Seen[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        base: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe.skipIf(!browser.ok)('browser tests (real Chromium)', () => {
  let site: Awaited<ReturnType<typeof startSite>>;
  beforeAll(async () => {
    site = await startSite();
  });
  afterAll(async () => {
    await site?.close();
  });

  it('runs a journey with locator fallbacks, an HTTP step, extracted variables, network, vitals and spans', async () => {
    const config: BrowserConfig = {
      variables: { BASE: site.base, PASSWORD: 'hunter22' },
      emulation: { headers: { 'x-env': 'staging' } },
      steps: [
        { action: 'goto', value: '{{ BASE }}/' },
        { action: 'assert_text', locator: { css: '#ping' }, value: 'pong' },
        { action: 'click', name: 'Open the login page', locator: { role: 'link', name: 'Create an account', text: 'Log in' } },
        { action: 'wait_for_url', value: '/login' },
        { action: 'fill', locator: { label: 'Email' }, value: 'ada@example.com' },
        { action: 'fill', locator: { placeholder: 'Password' }, value: '{{ PASSWORD }}' },
        { action: 'click', locator: { role: 'button', name: 'Sign in' } },
        { action: 'assert_text', value: 'Welcome back' },
        { action: 'extract', locator: { testId: 'order' }, variable: 'ORDER', value: '(ORD-\\d+)' },
        {
          action: 'http',
          name: 'Order API',
          request: { name: 'ping', method: 'GET', url: '{{ BASE }}/api/ping?order={{ ORDER }}', assertions: [{ source: 'json', property: 'order', operator: 'eq', target: 'ORD-42' }] },
        },
        { action: 'assert_url', value: '/welcome' },
      ],
    };
    const events: BrowserStepEvent[] = [];
    const { outcome, screenshots } = await runBrowserTest(config, {
      timeoutMs: 60_000,
      browserPath: browser.path,
      env: emptyEnv(),
      synthetics: { testId: 'test-1', resultId: 'run-1' },
      collectScreenshots: true,
      onStep: (e) => events.push(e),
    });
    expect(outcome.message).toMatch(/^11 step\(s\) passed/);
    expect(outcome.status).toBe('up');
    const steps = outcome.details.steps!;
    expect(steps.map((s) => s.status)).toEqual(Array(11).fill('passed'));
    expect(steps[0]!.name).toBe('Navigate to {{ BASE }}/');
    expect(steps[2]!.name).toBe('Open the login page');
    // The role matched nothing: the text fallback is flagged as fragile.
    expect(steps[2]!.locator).toMatchObject({ strategy: 'text', fragile: true, tried: ['role', 'text'] });
    expect(steps[2]!.locator!.reason).toContain('fell back to text');
    expect(steps[4]!.locator).toMatchObject({ strategy: 'label', fragile: false });
    expect(steps[8]!.extracted).toEqual({ ORDER: 'ORD-42' });
    expect(steps[9]).toMatchObject({ kind: 'http', statusCode: 200 });
    expect(outcome.details.fragileSteps).toBe(1);
    expect(outcome.details.variables).toEqual({ ORDER: 'ORD-42' });
    expect(outcome.details.url).toContain('/welcome?u=ada%40example.com&p=8');
    expect(outcome.details.synthetics).toMatchObject({ testId: 'test-1', resultId: 'run-1' });
    expect(outcome.details.synthetics!.userAgent).toMatch(/Opsvorn-Synthetics\/1\.0$/);
    expect(outcome.details.consoleErrors).toEqual(['checkout widget failed']);
    expect(outcome.details.console!.find((c) => c.level === 'error')!.step).toBeGreaterThanOrEqual(6);

    // Live progress and screenshots for every step.
    expect(events.map((e) => e.index)).toEqual([...Array(11).keys()]);
    expect(events.every((e) => e.total === 11 && e.device === null)).toBe(true);
    expect(screenshots.size).toBe(10); // every browser step; the HTTP step has no page to show
    expect(screenshots.has('0/9')).toBe(false);
    expect(Buffer.from(screenshots.get('0/0')!, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(outcome.artifactBase64).toBeUndefined();

    // First-party requests carry the trace and the custom header; the same trace id comes back.
    const ping = site.seen.find((s) => s.path === '/api/ping');
    expect(ping?.traceparent).toMatch(new RegExp(`^00-${outcome.traceId}-[0-9a-f]{16}-01$`));
    expect(ping?.testHeader).toBe('staging');
    expect(ping?.testId).toBe('test-1');
    const net = outcome.details.network!;
    const pingEntry = net.find((n) => n.url.endsWith('/api/ping'))!;
    expect(pingEntry).toMatchObject({ method: 'GET', status: 200, resourceType: 'fetch', traceId: outcome.traceId });
    expect(pingEntry.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(net.find((n) => n.resourceType === 'document' && n.url === `${site.base}/`)?.step).toBe(0);
    const spans = outcome.details.trace!.steps!;
    expect(spans.find((s) => s.spanId === pingEntry.spanId)).toMatchObject({ statusCode: 200, name: 'Step 1: Navigate to {{ BASE }}/' });
    expect(spans.some((s) => s.url?.includes('/api/ping?order=ORD-42'))).toBe(true); // the HTTP step
    // Web Vitals per page, the legacy vitals from the last one.
    expect(outcome.details.pages!.map((p) => new URL(p.url).pathname)).toEqual(['/', '/login', '/welcome']);
    expect(outcome.details.pages!.at(-1)!.load).toBeGreaterThan(0);
    expect(outcome.details.vitals).toMatchObject({ load: outcome.details.pages!.at(-1)!.load });
    expect(outcome.details.pages!.some((p) => (p.fcp ?? 0) > 0)).toBe(true);
  }, 90_000);

  it('stops at a failing step, keeps its screenshot as the artifact and applies CI overrides', async () => {
    const config: BrowserConfig = {
      stepScreenshots: false,
      steps: [
        { action: 'goto', value: 'https://shop.example.invalid/welcome?u=ci' },
        { action: 'assert_text', value: 'Goodbye', critical: false, timeoutMs: 1000 },
        { action: 'assert_text', locator: { css: '#user' }, value: 'ci' },
        { action: 'assert_text', locator: { css: '#user' }, value: 'nobody', timeoutMs: 1000 },
        { action: 'click', locator: { css: '#never' } },
      ],
    };
    const { outcome, screenshots, artifactKey } = await runBrowserTest(config, {
      timeoutMs: 60_000,
      browserPath: browser.path,
      // The CI run points the test at the local site and sends a cookie.
      overrides: { startUrl: `${site.base}/welcome?u=ci`, cookies: 'session=abc' },
      collectScreenshots: true,
    });
    expect(outcome.status).toBe('down');
    expect(outcome.message).toMatch(/^Step "Assert #user text contains .nobody." failed: Text of #user is "ci"; expected it to contain "nobody"$/);
    const steps = outcome.details.steps!;
    expect(steps.map((s) => s.status)).toEqual(['passed', 'failed', 'passed', 'failed', 'skipped']);
    expect(steps[1]!.allowedFailure).toBe(true);
    expect(artifactKey).toBe('0/3');
    expect(steps[3]!.screenshot).toBe(RESULT_ARTIFACT);
    expect(outcome.artifactBase64).toBe(screenshots.get('0/3'));
    expect([...screenshots.keys()]).toEqual(['0/1', '0/3']); // failures only, without stepScreenshots
    expect(site.seen.find((s) => s.path === '/welcome?u=ci')?.cookie).toBe('session=abc');
  }, 90_000);

  it('runs every device and reports the failing one', async () => {
    const config: BrowserConfig = {
      devices: ['desktop', 'iphone'],
      screenshot: 'never',
      steps: [
        { action: 'goto', value: `${site.base}/` },
        // Fails on the phone only: its user agent says iPhone.
        { action: 'assert_js', value: '!navigator.userAgent.includes("iPhone")', timeoutMs: 1000 },
      ],
    };
    const events: BrowserStepEvent[] = [];
    const { outcome, screenshots } = await runBrowserTest(config, { timeoutMs: 60_000, browserPath: browser.path, collectScreenshots: true, onStep: (e) => events.push(e) });
    expect(outcome.status).toBe('down');
    expect(outcome.message).toMatch(/^\[iPhone\] Step ".*" failed: The script returned false$/);
    expect(outcome.details.devices!.map((d) => [d.device, d.status])).toEqual([
      ['desktop', 'up'],
      ['iphone', 'down'],
    ]);
    expect((outcome.details.steps as SyntheticStepResult[]).every((s) => s.device === 'iphone')).toBe(true);
    expect(events.map((e) => `${e.device}:${e.index}`)).toEqual(['desktop:0', 'desktop:1', 'iphone:0', 'iphone:1']);
    expect(outcome.details.synthetics!.userAgent).toContain('iPhone');
    expect(new Set(outcome.details.network!.map((n) => n.device))).toEqual(new Set(['desktop', 'iphone']));
    expect(screenshots.size).toBe(0);
    expect(outcome.artifactBase64).toBeUndefined();
  }, 90_000);

  it('runs scripted tests with named steps', async () => {
    const config: BrowserConfig = {
      variables: { BASE: site.base },
      script: `await step('Home', async () => { await page.goto(vars.BASE + '/'); });
        await step('Heading', async () => { assert((await page.textContent('h1')) === 'Acme Shop', 'Wrong heading'); });
        await step('Missing', async () => { assert(false, 'The cart is empty'); });`,
    };
    const { outcome } = await runBrowserTest(config, { timeoutMs: 60_000, browserPath: browser.path });
    expect(outcome.status).toBe('down');
    expect(outcome.message).toBe('Step "Missing" failed: The cart is empty');
    expect(outcome.details.steps!.map((s) => [s.name, s.status])).toEqual([
      ['Home', 'passed'],
      ['Heading', 'passed'],
      ['Missing', 'failed'],
    ]);
    expect(outcome.artifactBase64).toBeTruthy();
  }, 90_000);

  it('compares visual checks with their baselines, per element or viewport, and highlights the difference', async () => {
    const cardId = '5f0c2a8e-3b7d-4f1a-9c2e-7d8b6a4e1f20';
    const pageId = '6a1d3b9f-4c8e-4a2b-8d3f-8e9c7b5f2a31';
    const config = (baselines: boolean): BrowserConfig => ({
      viewport: { width: 640, height: 400 },
      steps: [
        { action: 'goto', value: `${site.base}/visual` },
        { action: 'assert_visual', name: 'Card', selector: '#card', continueOnFailure: true, ...(baselines ? { baselines: { '': cardId } } : {}) },
        { action: 'assert_visual', name: 'Page', threshold: 0.2, ...(baselines ? { baselines: { '': pageId } } : {}) },
      ],
    });
    visualPage.color = '#2563eb';
    const events: BrowserStepEvent[] = [];
    const first = await runBrowserTest(config(false), { timeoutMs: 60_000, browserPath: browser.path, collectScreenshots: true, onStep: (e) => events.push(e) });
    expect(first.outcome.status).toBe('up');
    const steps = first.outcome.details.steps as SyntheticStepResult[];
    expect(steps[1]).toMatchObject({ status: 'passed', output: 'No baseline yet: accept this screenshot as the baseline', visual: { newBaseline: true, ratio: 0, threshold: 0.01, step: 1, device: '' } });
    expect(steps[2]!.visual).toMatchObject({ newBaseline: true, threshold: 0.2, step: 2 });
    const card = events[1]!.visual!.current;
    const full = events[2]!.visual!.current;
    expect(first.visuals.get('0/1')!.current).toBe(card);
    expect(pngSize(Buffer.from(card, 'base64'))).toEqual({ width: 240, height: 120 });
    expect(pngSize(Buffer.from(full, 'base64'))).toEqual({ width: 640, height: 400 });

    const env = { ...emptyEnv(), baselines: { [cardId]: { png: card, width: 240, height: 120 }, [pageId]: { png: full, width: 640, height: 400 } } };
    const same = await runBrowserTest(config(true), { timeoutMs: 60_000, browserPath: browser.path, env, collectScreenshots: true });
    expect(same.outcome.status).toBe('up');
    expect((same.outcome.details.steps as SyntheticStepResult[]).slice(1).map((s) => [s.status, s.visual?.baseline, s.visual?.ratio, s.output])).toEqual([
      ['passed', cardId, 0, '0.00% of the pixels changed (1.00% allowed)'],
      ['passed', pageId, 0, '0.00% of the pixels changed (20.00% allowed)'],
    ]);
    expect(same.visuals.get('0/1')!.diff).toBeUndefined();

    // A red card: the element check fails; the page check allows 20% and the card is 11.25% of it.
    visualPage.color = '#dc2626';
    const changed = await runBrowserTest(config(true), { timeoutMs: 60_000, browserPath: browser.path, env, collectScreenshots: true });
    visualPage.color = '#2563eb';
    expect(changed.outcome.status).toBe('down');
    const [, cardStep, pageStep] = changed.outcome.details.steps as SyntheticStepResult[];
    expect(cardStep).toMatchObject({ status: 'failed', error: '100.00% of the pixels changed; at most 1.00% may change', visual: { baseline: cardId, ratio: 1 } });
    expect(pageStep!.status).toBe('passed');
    expect(pageStep!.visual!.ratio).toBeCloseTo((240 * 120) / (640 * 400), 3);
    const diff = decodePng(Buffer.from(changed.visuals.get('0/2')!.diff!, 'base64'));
    const at = (x: number, y: number) => [...diff.data.subarray((y * diff.width + x) * 4, (y * diff.width + x) * 4 + 3)];
    expect(at(160, 100)).toEqual([244, 63, 94]);
    expect(at(600, 20)).toEqual([255, 255, 255]);
  }, 90_000);

  it('fails cleanly when a variable is missing or the browser cannot start', async () => {
    const missing = await runBrowserTest({ steps: [{ action: 'goto', value: '{{ NOPE }}/' }] }, { timeoutMs: 30_000, browserPath: browser.path });
    expect(missing.outcome.message).toMatch(/failed: Undefined variable \{\{ NOPE \}\} in the URL$/);
    const broken = await runBrowserTest({ steps: [{ action: 'goto', value: `${site.base}/` }] }, { timeoutMs: 30_000, browserPath: '/nonexistent/chrome' });
    expect(broken.outcome.status).toBe('down');
    expect(broken.outcome.message).toMatch(/^Could not start the browser/);
    expect(broken.outcome.details.steps!.map((s) => s.status)).toEqual(['failed', 'skipped']);
  }, 90_000);

  it('tags scheduled runs with their monitor and keeps step screenshots through the runner saver', async () => {
    const saved: string[] = [];
    const outcome = await browserCheck(
      { steps: [{ action: 'goto', value: `${site.base}/` }, { action: 'assert_text', locator: { css: '#ping' }, value: 'pong' }] },
      {
        timeoutMs: 60_000,
        browserPath: browser.path,
        monitorId: 'mon-scheduled',
        locationId: 'eu-west',
        saveArtifact: async (b64, ext) => {
          expect(Buffer.from(b64, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8');
          saved.push(`shot-${saved.length + 1}.${ext}`);
          return saved.at(-1)!;
        },
      },
    );
    expect(outcome.status).toBe('up');
    const details = outcome.details as SyntheticDetails;
    expect(details.synthetics).toMatchObject({ testId: 'mon-scheduled', location: 'eu-west' });
    expect(details.steps!.map((s) => s.screenshot)).toEqual(['shot-1.jpg', 'shot-2.jpg']);
    expect(site.seen.filter((s) => s.path === '/api/ping').at(-1)?.testId).toBe('mon-scheduled');
  }, 90_000);
});

describe.skipIf(!browser.ok)('live recorder (real Chromium)', () => {
  type Json = Record<string, any>;
  let site: Awaited<ReturnType<typeof startSite>>;
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  let owner = '';

  const cookieOf = (res: LightMyRequestResponse) => {
    const raw = res.headers['set-cookie'];
    const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
    if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
    return found.split(';')[0]!;
  };
  const call = (method: string, url: string, body?: unknown) =>
    opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string | undefined, headers: { cookie: owner } });
  const ok = async (method: string, url: string, body?: unknown): Promise<Json> => {
    const res = await call(method, url, body);
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
    return res.json() as Json;
  };

  beforeAll(async () => {
    site = await startSite();
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error', ...(browser.path ? { browserExecutablePath: browser.path } : {}) });
    owner = cookieOf(
      await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } }),
    );
  });
  afterAll(async () => {
    await opsvorn?.close();
    await site?.close();
  });

  it('records clicks, typing, checkboxes and assertions as steps that replay', async () => {
    expect((await call('POST', '/synthetics/recorder/sessions', { url: 'shop.example' })).statusCode).toBe(400);
    const start = await ok('POST', '/synthetics/recorder/sessions', { url: `${site.base}/rec` });
    expect(start).toMatchObject({ device: 'desktop', title: 'Search', steps: [{ action: 'goto', value: `${site.base}/rec` }], tail: [] });
    expect(start.frame.data.length).toBeGreaterThan(100);
    const input = (body: Json) => ok('POST', `/synthetics/recorder/sessions/${start.id}/input`, body);

    // Clicking a text field only focuses it; the typing that follows becomes one `fill` step.
    expect((await input({ type: 'click', x: 100, y: 35 })).steps).toHaveLength(1);
    await input({ type: 'type', text: 'sho' });
    expect((await input({ type: 'type', text: 'es' })).steps[1]).toEqual({ action: 'fill', locator: { label: 'Search', css: '#q' }, value: 'shoes' });
    await input({ type: 'click', x: 30, y: 150 });
    await input({ type: 'click', x: 60, y: 100 });
    for (let i = 0; (await ok('GET', `/synthetics/recorder/sessions/${start.id}`)).title !== 'Results'; i++) {
      if (i > 100) throw new Error('The results page did not open');
      await new Promise((r) => setTimeout(r, 100));
    }
    const asserted = await ok('POST', `/synthetics/recorder/sessions/${start.id}/assert`, { kind: 'url' });
    expect(asserted.step).toEqual({ action: 'assert_url', operator: 'contains', value: '/rec/done?q=shoes&fast=1' });
    await ok('POST', `/synthetics/recorder/sessions/${start.id}/assert`, { kind: 'text', x: 60, y: 32 });

    const done = await ok('DELETE', `/synthetics/recorder/sessions/${start.id}`);
    expect(done.steps).toEqual([
      { action: 'goto', value: `${site.base}/rec` },
      { action: 'fill', locator: { label: 'Search', css: '#q' }, value: 'shoes' },
      { action: 'check', locator: { role: 'checkbox', name: 'Fast shipping', css: '#fast' } },
      { action: 'click', locator: { role: 'button', name: 'Find', css: '#go' } },
      { action: 'assert_url', operator: 'contains', value: '/rec/done?q=shoes&fast=1' },
      { action: 'assert_text', locator: { role: 'heading', name: 'Results for shoes', css: 'body > h1' }, operator: 'contains', value: 'Results for shoes' },
    ]);
    expect((await call('GET', `/synthetics/recorder/sessions/${start.id}`)).statusCode).toBe(404);

    // What was recorded runs as a test.
    const { outcome } = await runBrowserTest({ steps: done.steps }, { timeoutMs: 60_000, browserPath: browser.path });
    expect(outcome.message).toMatch(new RegExp(`^${done.steps.length} step\\(s\\) passed in \\d+ms$`));
    expect(outcome.status).toBe('up');
  }, 120_000);

  it('records from a step of a saved test with its secrets restored, without sending them back', async () => {
    const config = {
      emulation: { httpCredentials: { username: 'demo', password: 'pw-SECRET-2' } },
      steps: [
        { action: 'goto', value: `${site.base}/private` },
        { action: 'http', request: { name: 'Ping', url: `${site.base}/api/ping`, headers: { Authorization: 'Bearer tok-SECRET-1' } } },
        { action: 'fill', locator: { label: 'Search' }, value: 'boots' },
        { action: 'click', locator: { role: 'button', name: 'Find' } },
      ],
    };
    const test = await ok('POST', '/monitors', { type: 'browser', name: 'Private search', intervalSeconds: 300, config });
    const masked = redactTestConfig(config, 'secrets') as typeof config;
    expect(masked.steps[1]!.request!.headers.Authorization).toBe(MASK);
    expect(masked.emulation.httpCredentials.password).toBe(MASK);

    const state = await ok('POST', '/synthetics/recorder/sessions', { testId: test.id, config: masked, fromStep: 3 });
    // The page only opens with the real password, and the fill only works on that page.
    expect(state.replay.map((r: Json) => r.status)).toEqual(['passed', 'skipped', 'passed']);
    expect(state.title).toBe('Private');
    expect(state.testId).toBe(test.id);
    expect(state.steps).toEqual(masked.steps.slice(0, 3));
    expect(state.tail).toEqual(masked.steps.slice(3));
    expect(JSON.stringify(state)).not.toMatch(/SECRET/);

    await ok('POST', `/synthetics/recorder/sessions/${state.id}/input`, { type: 'click', x: 60, y: 100 });
    const done = await ok('DELETE', `/synthetics/recorder/sessions/${state.id}`);
    expect(done.steps.map((st: Json) => st.action)).toEqual(['goto', 'http', 'fill', 'click']);
    expect(done.steps[1].request.headers.Authorization).toBe(MASK);
    expect(JSON.stringify(done)).not.toMatch(/SECRET/);
  }, 120_000);
});

describe.skipIf(!browser.ok)('visual baselines through the API (real Chromium)', () => {
  type Json = Record<string, any>;
  let site: Awaited<ReturnType<typeof startSite>>;
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  let owner = '';

  const call = (method: string, url: string, body?: unknown) =>
    opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string | undefined, headers: { cookie: owner } });
  const ok = async (method: string, url: string, body?: unknown): Promise<Json> => {
    const res = await call(method, url, body);
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
    return res.json() as Json;
  };
  const runNow = async (testId: string): Promise<Json> => {
    const { runs } = await ok('POST', `/synthetics/tests/${testId}/run`, {});
    const deadline = Date.now() + 60_000;
    for (;;) {
      const run = await ok('GET', `/synthetics/runs/${runs[0].id}`);
      if (!['queued', 'running'].includes(run.status)) return run;
      if (Date.now() > deadline) throw new Error(`run ${run.id} still ${run.status}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  beforeAll(async () => {
    site = await startSite();
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error', ...(browser.path ? { browserExecutablePath: browser.path } : {}) });
    opsvorn.ctx.isLeader = () => true;
    const res = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } });
    const raw = res.headers['set-cookie'];
    owner = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='))!.split(';')[0]!;
  });
  afterAll(async () => {
    visualPage.heading = 'Pricing';
    await opsvorn?.close();
    await site?.close();
  });

  it('keeps the screenshot of a run, accepts it as the baseline and fails the next run that differs', async () => {
    const test = await ok('POST', '/monitors', {
      type: 'browser',
      name: 'Pricing page',
      intervalSeconds: 300,
      // 0.1%: a few words of new copy must fail the check, so their strokes cannot pass for anti-aliasing.
      config: { viewport: { width: 640, height: 400 }, steps: [{ action: 'goto', value: `${site.base}/visual` }, { action: 'assert_visual', name: 'Pricing looks right', threshold: 0.001 }] },
    });
    const first = await runNow(test.id);
    expect(first.status).toBe('passed');
    const v1 = first.details.steps[1].visual;
    expect(v1).toMatchObject({ newBaseline: true, step: 1, device: '' });
    const shot = await call('GET', `/artifacts/${v1.current}`);
    expect(shot.statusCode).toBe(200);
    expect(pngSize(shot.rawPayload)).toEqual({ width: 640, height: 400 });

    const accepted = await ok('POST', `/synthetics/runs/${first.id}/baselines`, { step: 1 });
    const second = await runNow(test.id);
    expect(second.status).toBe('passed');
    expect(second.details.steps[1].visual).toMatchObject({ baseline: accepted.baseline.id, ratio: 0 });

    // New copy on the page: a solid change, not anti-aliasing.
    visualPage.heading = 'Pricing & plans for teams';
    const third = await runNow(test.id);
    expect(third.status).toBe('failed');
    const v3 = third.details.steps[1].visual;
    expect(v3.ratio).toBeGreaterThan(0.001);
    expect(v3.diff).toMatch(/\.png$/);
    expect((await call('GET', `/artifacts/${v3.diff}`)).statusCode).toBe(200);
    expect(third.message).toMatch(/of the pixels changed; at most 0\.10% may change/);

    // The change is intended: accept it, and the next run passes against the new baseline.
    const again = await ok('POST', `/synthetics/runs/${third.id}/baselines`, { step: 1 });
    expect(again.baseline.id).not.toBe(accepted.baseline.id);
    const fourth = await runNow(test.id);
    expect(fourth.status).toBe('passed');
    expect(fourth.details.steps[1].visual).toMatchObject({ baseline: again.baseline.id, ratio: 0 });
  }, 120_000);
});
