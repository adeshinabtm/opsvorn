/**
 * Browser checks for opsvorn.com. Run after `pnpm build:site`, or pass an address to check the live site:
 *   pnpm --filter @opsvorn/server exec tsx scripts/qa-site.ts [https://opsvorn.com]
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { chromium, type Page } from 'playwright-core';

const root = fileURLToPath(new URL('../../web/site/dist/', import.meta.url));

/** Serves the build the way the host does: redirects, clean addresses, the demo's own routes and a 404 page. */
async function serve() {
  const { redirects } = JSON.parse(readFileSync(`${root}vercel.json`, 'utf8')) as { redirects: Array<{ source: string; destination: string }> };
  const app = Fastify({ routerOptions: { ignoreTrailingSlash: true } });
  await app.register(fastifyStatic, { root, wildcard: false, redirect: false });
  app.addHook('onRequest', async (req, reply) => {
    const rule = redirects.find(({ source }) => source === req.url);
    if (rule) return reply.redirect(rule.destination, 308);
  });
  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0]!.replace(/\/$/, '');
    if (existsSync(`${root}${path.slice(1)}/index.html`)) return reply.sendFile(`${path.slice(1)}/index.html`);
    if (path.startsWith('/demo/') && !/\.\w+$/.test(path) && existsSync(`${root}demo/index.html`)) return reply.sendFile('demo/index.html');
    return reply.code(404).sendFile('404.html');
  });
  return { close: () => app.close(), address: await app.listen({ host: '127.0.0.1', port: 0 }) };
}

const live = process.argv[2]?.replace(/\/$/, '');
const local = live ? null : await serve();
const base = live ?? local!.address;
const problems: string[] = [];
const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());

async function open(width: number, height: number) {
  const context = await browser.newContext({ baseURL: base, viewport: { width, height }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (err) => problems.push(`${page.url()}: ${err.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`${page.url()}: ${message.text()}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) problems.push(`${page.url()}: ${res.status()} ${res.url()}`);
  });
  page.on('request', (req) => {
    if (!/^(data|blob):/.test(req.url()) && new URL(req.url()).origin !== new URL(base).origin) problems.push(`${page.url()}: asks another site for ${req.url()}`);
  });
  return { page, close: () => context.close() };
}

/** Loads lazy images, then reports what a visitor would notice. */
async function inspect(page: Page) {
  return page.evaluate(async () => {
    const images = [...document.images].filter((image) => image.checkVisibility());
    for (const image of images) image.loading = 'eager';
    await Promise.all(images.map((image) => image.decode().catch(() => undefined)));
    return {
      headings: document.querySelectorAll('h1').length,
      description: document.querySelector('meta[name=description]')?.getAttribute('content') ?? '',
      overflow: document.documentElement.scrollWidth - innerWidth,
      broken: images.filter((image) => !image.naturalWidth).map((image) => image.src),
      unnamed: [...document.querySelectorAll('a, button')].filter((el) => el.checkVisibility() && !(el.textContent?.trim() || el.getAttribute('aria-label') || el.querySelector('img[alt]:not([alt=""])'))).length,
      links: [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')!).filter((href) => /^[/#]/.test(href)),
      ids: [...document.querySelectorAll('[id]')].map((el) => el.id),
    };
  });
}

try {
  const sitemap = await (await fetch(`${base}/sitemap.xml`)).text();
  const paths = [...sitemap.matchAll(/<loc>https?:\/\/[^/<]+([^<]*)<\/loc>/g)].map((match) => match[1] || '/');
  assert(paths.length > 30, `The sitemap lists ${paths.length} pages`);

  const titles = new Map<string, string>();
  const ids = new Map<string, Set<string>>();
  const links = new Map<string, string>();
  for (const [width, height] of [[1440, 900], [768, 1024], [360, 740]] as const) {
    const { page, close } = await open(width, height);
    for (const path of paths) {
      await page.goto(path, { waitUntil: 'load' });
      const found = await inspect(page);
      const report = (text: string) => problems.push(`${path} at ${width}px: ${text}`);
      if (found.headings !== 1) report(`${found.headings} main headings`);
      if (found.description.length < 40) report('no useful description');
      if (found.overflow > 0) report(`scrolls sideways by ${found.overflow}px`);
      if (found.unnamed) report(`${found.unnamed} links or buttons without a name`);
      for (const src of found.broken) report(`missing image ${src}`);
      if (width !== 1440) continue;
      const title = await page.title();
      if (titles.has(title)) report(`same title as ${titles.get(title)}`);
      titles.set(title, path);
      ids.set(path, new Set(found.ids));
      for (const href of found.links) links.set(href.startsWith('#') ? `${path}${href}` : href, path);
    }
    await close();
  }

  const statuses = new Map<string, number>();
  for (const [href, from] of links) {
    const [path, hash] = href.split('#') as [string, string | undefined];
    // The demo is built and checked separately.
    if (/^\/demo(\/|$)/.test(path) && !live && !existsSync(`${root}demo/index.html`)) continue;
    if (!statuses.has(path)) statuses.set(path, (await fetch(`${base}${path}`)).status);
    if (statuses.get(path) !== 200) problems.push(`${from}: ${href} answers ${statuses.get(path)}`);
    const anchors = ids.get(path.replace(/(.)\/$/, '$1'));
    if (hash && anchors && !anchors.has(hash)) problems.push(`${from}: nothing on ${path} is called #${hash}`);
  }

  for (const [from, to] of [['/welcome', '/'], ['/pricing', '/open-source'], ['/docs/pricing', '/docs/self-hosting'], ['/docs/incident-demo', '/docs/demo-tour']]) {
    const res = await fetch(`${base}${from}`, { redirect: 'manual' });
    if (res.status !== 308 || new URL(res.headers.get('location')!, base).pathname !== to) problems.push(`${from} answers ${res.status} ${res.headers.get('location')}`);
  }
  const missing = await fetch(`${base}/no-such-page`);
  if (missing.status !== 404 || !/Page not found/.test(await missing.text())) problems.push(`An unknown address answers ${missing.status}`);

  // Home page: the product tour changes screen, the theme stays after a reload, and the first Tab skips the menu.
  const desktop = await open(1440, 900);
  const { page } = desktop;
  await page.goto('/');
  const screen = () => page.locator('#tour-panel img').first().getAttribute('src');
  const first = await screen();
  await page.getByRole('tab', { name: 'Incidents' }).click();
  await page.waitForFunction((src) => document.querySelector('#tour-panel img')?.getAttribute('src') !== src, first);
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByRole('tab', { name: 'Security' }).getAttribute('aria-selected'), 'true', 'arrow keys move between tour tabs');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light', 'light is the default theme');
  await page.getByRole('radio', { name: /dark/i }).or(page.getByRole('button', { name: /dark/i })).first().click();
  await page.reload();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark', 'the chosen theme stays after a reload');
  assert.match((await screen())!, /-dark\.webp$/, 'screenshots follow the theme');
  await page.keyboard.press('Tab');
  assert.match(await page.evaluate(() => document.activeElement!.textContent!), /skip/i, 'the first Tab offers to skip the menu');

  // Guide search, the way someone in a hurry uses it.
  await page.goto('/docs');
  const search = page.getByRole('searchbox').or(page.getByPlaceholder(/search/i)).first();
  await search.fill('kubernetes');
  await page.waitForFunction(() => document.querySelectorAll('main a[href^="/docs/"]').length < 12);
  assert(await page.locator('main a[href^="/docs/"]').count(), 'searching for "kubernetes" finds a guide');
  await search.fill('zzzz');
  await page.getByText(/no guides|nothing|no match/i).first().waitFor();
  await desktop.close();

  // Phone menu.
  const phone = await open(360, 740);
  await phone.page.goto('/');
  await phone.page.getByRole('button', { name: /menu/i }).click();
  await phone.page.getByRole('link', { name: 'Blog', exact: true }).first().click();
  await phone.page.waitForURL('**/blog');
  await phone.page.getByRole('heading', { level: 1 }).waitFor();
  await phone.close();

  for (const problem of new Set(problems)) console.error(problem);
  assert.equal(problems.length, 0, `${new Set(problems).size} problems`);
  console.log(`${paths.length} pages, ${links.size} links: no problems on ${base}`);
} finally {
  await browser.close();
  await local?.close();
}
