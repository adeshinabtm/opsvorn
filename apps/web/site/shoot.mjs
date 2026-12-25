// Takes the product screenshots on the home page from a running demo workspace:
//   pnpm demo                                  (in another terminal)
//   node apps/web/site/shoot.mjs [address] [id...]
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
const [base = 'http://localhost:3000', ...only] = process.argv.slice(2);
const out = fileURLToPath(new URL('./shots/', import.meta.url));
mkdirSync(out, { recursive: true });

const browser = await chromium.launch();
const login = await browser.newContext({ baseURL: base });
const signedIn = await login.request.post('/api/v1/auth/login', { data: { email: 'demo@example.com', password: 'opsvorn-demo' } });
if (!signedIn.ok()) throw new Error(`Sign-in failed: ${signedIn.status()}`);
const storageState = await login.storageState();
const idOf = async (kind, name) => {
  const body = await (await login.request.get(`/api/v1/${kind}`)).json();
  const items = Array.isArray(body) ? body : Object.values(body).find(Array.isArray);
  return items.find((item) => (item.title ?? item.name) === name).id;
};

const pages = {
  dashboards: `/dashboards/${await idOf('dashboards', 'Acme Shop overview')}`,
  traces: '/apm/map',
  logs: '/logs',
  infrastructure: '/infrastructure/map?group=team',
  synthetics: '/monitors',
  'on-call': `/schedules/${await idOf('schedules', 'Platform primary')}`,
  incidents: '/incidents/INC-2',
  security: '/security',
};

// A phone shows little of a page at once, so start at the part worth seeing.
const onPhone = { dashboards: ['', 560], traces: ['/apm', 90], logs: ['', 215], infrastructure: ['', 160], synthetics: ['', 130], 'on-call': ['', 520], incidents: ['', 0], security: ['', 340] };

async function settle(page) {
  const busy = () => !!document.querySelector('main .animate-spin, main [data-loading], main [aria-busy=true], main .animate-pulse:not(.keep)');
  await page.waitForTimeout(700);
  await page.waitForFunction(`!(${busy})()`, null, { timeout: 30_000 }).catch(() => console.warn(`${page.url()} is still loading`));
  await page.waitForTimeout(900);
}

/** Chromium also writes WebP, so no image tool is needed. */
async function webp(page, png) {
  const data = await page.evaluate(async (src) => {
    const image = new Image();
    image.src = `data:image/png;base64,${src}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [image.width, image.height];
    canvas.getContext('2d').drawImage(image, 0, 0);
    return canvas.toDataURL('image/webp', 0.82);
  }, png.toString('base64'));
  return Buffer.from(data.split(',')[1], 'base64');
}

const encoder = await browser.newPage();
for (const theme of ['light', 'dark']) {
  for (const [suffix, viewport] of [['', { width: 1440, height: 860 }], ['-phone', { width: 390, height: 480 }]]) {
    const context = await browser.newContext({ baseURL: base, storageState, viewport, deviceScaleFactor: 2, reducedMotion: 'reduce' });
    await context.addInitScript((value) => {
      localStorage.setItem('opsvorn.theme', value);
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.textContent = '[data-toasts], [aria-live][class*="fixed"] { display: none !important }';
        document.head.append(style);
      });
    }, theme);
    const page = await context.newPage();
    for (const [id, path] of Object.entries(pages)) {
      if (only.length && !only.includes(id)) continue;
      const [phonePath, scroll] = suffix ? onPhone[id] : ['', 0];
      await page.goto(phonePath || path, { waitUntil: 'domcontentloaded' });
      await settle(page);
      if (scroll) {
        await page.mouse.move(195, 300);
        await page.mouse.wheel(0, scroll);
        await page.waitForTimeout(500);
      }
      const file = `${id}${suffix}-${theme}.webp`;
      const image = await webp(encoder, await page.screenshot());
      writeFileSync(`${out}${file}`, image);
      console.log(file, `${Math.round(image.length / 1024)} kB`);
    }
    await context.close();
  }
}
await browser.close();
