// Hybrid browser VUs: a scenario step that loads a page in headless Chromium (playwright-core,
// which Opsvorn already ships for browser monitors) and records Core Web Vitals alongside the
// protocol-level load.
import { performance } from 'node:perf_hooks';
import { browserStartError } from '../lib/browser-error';
import { browserNetwork, explainBrowserError } from '../lib/outbound-guard';
import type { BrowserStep } from '../shared/loadtest';
import { hostAllowed } from '../shared/loadtest';
import type { LoadEngine } from './engine';
import type { StepAgg } from './stats';

/** Concurrent pages per location; each page is a real renderer process. */
export const MAX_BROWSER_PAGES = 10;

const VITALS_SCRIPT = `(() => {
  const v = { lcp: null, fcp: null, cls: 0 };
  window.__opsvornVitals = v;
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) v.lcp = e.renderTime || e.loadTime || e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
    new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.name === 'first-contentful-paint') v.fcp = e.startTime; }).observe({ type: 'paint', buffered: true });
    new PerformanceObserver((list) => { for (const e of list.getEntries()) if (!e.hadRecentInput) v.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
})();`;

interface Vitals {
  lcp: number | null;
  fcp: number | null;
  cls: number;
  ttfb: number | null;
}

type PwBrowser = import('playwright-core').Browser;

class BrowserPool {
  private browser: Promise<PwBrowser> | null = null;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly executablePath: string | undefined) {}

  get(): Promise<PwBrowser> {
    this.browser ??= import('playwright-core').then(async ({ chromium }) => {
      const { proxy, args } = await browserNetwork();
      return chromium.launch({ headless: true, executablePath: this.executablePath || undefined, proxy, args: ['--disable-dev-shm-usage', '--no-first-run', ...args] });
    });
    return this.browser;
  }

  async acquire(signal: AbortSignal): Promise<boolean> {
    while (this.active >= MAX_BROWSER_PAGES) {
      if (signal.aborted) return false;
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    this.active++;
    return true;
  }

  release(): void {
    this.active--;
    this.waiters.shift()?.();
  }

  async dispose(): Promise<void> {
    const b = this.browser;
    this.browser = null;
    if (b) await b.then((x) => x.close()).catch(() => {});
  }
}

export async function runBrowserStep(engine: LoadEngine, step: BrowserStep, agg: StepAgg, rawUrl: string, signal: AbortSignal): Promise<void> {
  const stats = engine.stats;
  const agg2 = stats.browserAgg();
  const url = engine.resolveUrl(rawUrl);
  engine.checkAllowed(url);
  await engine.limit(signal);
  const pool = engine.resource('browser', () => {
    const p = new BrowserPool(engine.plan.browserPath);
    return { value: p, dispose: () => p.dispose() };
  });
  if (!(await pool.acquire(signal))) throw new Error('Interrupted');
  const timeoutMs = step.timeoutMs ?? 30_000;
  const start = performance.now();
  const fail = (message: string, status: number | null, durationMs: number) => {
    agg2.pages++;
    agg2.failed++;
    stats.request(agg, { status: status ?? 0, failed: true, duration: durationMs, blocked: 0, connecting: 0, tls: 0, sending: 0, waiting: 0, receiving: 0, bytesIn: 0, bytesOut: 0 });
    stats.error('browser', step.name, { at: Date.now(), method: 'PAGE', url: url.href, status, message });
  };
  let context: import('playwright-core').BrowserContext | null = null;
  const onAbort = () => void context?.close().catch(() => {});
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    let browser: PwBrowser;
    try {
      browser = await pool.get();
    } catch (err) {
      const message = browserStartError(err);
      engine.warnOnce('browser-launch', message, 'error');
      return fail(message, null, 0);
    }
    if (signal.aborted) throw new Error('Interrupted');
    context = await browser.newContext({ ignoreHTTPSErrors: Boolean(engine.plan.config.options.insecureTls), userAgent: engine.plan.config.options.userAgent || undefined });
    const blocked = new Set<string>();
    await context.route('**/*', (route) => {
      let u: URL;
      try {
        u = new URL(route.request().url());
      } catch {
        return route.continue();
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return route.continue();
      if (hostAllowed(u.hostname, u.port || (u.protocol === 'https:' ? '443' : '80'), engine.plan.allow)) {
        return route.continue({ headers: { ...route.request().headers(), 'x-opsvorn-loadtest': engine.plan.runId } });
      }
      if (!blocked.has(u.host)) {
        blocked.add(u.host);
        engine.warnOnce(`browser-blocked-${u.host}`, `${step.name}: blocked browser requests to ${u.host} (not on the allowlist)`, 'info');
      }
      return route.abort('blockedbyclient');
    });
    await context.addInitScript(VITALS_SCRIPT);
    const page = await context.newPage();
    let response;
    try {
      response = await page.goto(url.href, { waitUntil: 'load', timeout: timeoutMs });
      if (step.waitFor) await page.waitForSelector(step.waitFor, { timeout: Math.max(1000, timeoutMs - (performance.now() - start)) });
    } catch (err) {
      if (signal.aborted) throw new Error('Interrupted');
      return fail(explainBrowserError(err instanceof Error ? err.message.split('\n')[0]! : String(err)), response?.status() ?? null, performance.now() - start);
    }
    const loadMs = performance.now() - start;
    await page.waitForTimeout(50);
    const vitals = (await page
      .evaluate(() => {
        const w = window as unknown as { __opsvornVitals?: { lcp: number | null; fcp: number | null; cls: number } };
        const nav = window.performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        return { ...(w.__opsvornVitals ?? { lcp: null, fcp: null, cls: 0 }), ttfb: nav ? nav.responseStart : null };
      })
      .catch(() => null)) as Vitals | null;
    const status = response?.status() ?? 0;
    const failed = !response || status >= 400;
    if (failed) return fail(response ? `HTTP ${status}` : 'No response', status || null, loadMs);
    agg2.pages++;
    agg2.load.record(loadMs);
    if (vitals?.lcp != null) agg2.lcp.record(vitals.lcp);
    if (vitals?.fcp != null) agg2.fcp.record(vitals.fcp);
    if (vitals?.ttfb != null) agg2.ttfb.record(vitals.ttfb);
    if (vitals) agg2.cls.record(vitals.cls);
    stats.request(agg, { status, failed: false, duration: loadMs, blocked: 0, connecting: 0, tls: 0, sending: 0, waiting: vitals?.ttfb ?? 0, receiving: 0, bytesIn: 0, bytesOut: 0 });
  } finally {
    signal.removeEventListener('abort', onAbort);
    pool.release();
    await context?.close().catch(() => {});
  }
}
