// Session Replay demo (run by hand): measures the shop's pages in Chromium at the demo's
// viewports and writes layout.json, which the visit simulator uses to aim the recorded pointer.
// Run it again after changing the shop's pages (dom.ts) or styles (scripts/rum-demo/shop.css):
//   cd apps/server && pnpm exec tsx scripts/replay-demo/measure-layout.ts
import { writeFileSync } from 'node:fs';
import type { Page } from 'playwright-core';
import { layoutDocument, layoutPages } from './dom';
import { BASE_HEADER, type Box, HEADER_KEYS, type LayoutData, MAX_CART, NAV_LABELS, VIEWPORTS } from './layout';

type Measured = { fb: number; hh: number; b: Record<string, Box> };

// Evaluated as a string: tsx would wrap a function's named helpers in its own `__name` calls,
// which do not exist in the page.
const MEASURE = `(() => {
  const round = (n) => Math.round(n * 10) / 10;
  const b = {};
  for (const el of document.querySelectorAll('[data-k]')) {
    const r = el.getBoundingClientRect();
    b[el.dataset.k] = [round(r.left + scrollX), round(r.top + scrollY), round(r.width), round(r.height)];
  }
  const footer = document.querySelector('footer').getBoundingClientRect();
  const header = document.querySelector('header').getBoundingClientRect();
  return { fb: Math.round(Math.max(footer.bottom + scrollY, document.documentElement.scrollHeight)), hh: round(header.height), b };
})()`;

/** Named elements in page coordinates (header ones in viewport coordinates: the header is sticky). */
const measure = (page: Page): Promise<Measured> => page.evaluate(MEASURE) as Promise<Measured>;

async function main() {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.OPSVORN_BROWSER_PATH || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const out: LayoutData = { v: 1, viewports: {} };
  try {
    for (const [name, vp] of Object.entries(VIEWPORTS)) {
      const context = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1 });
      const page = await context.newPage();
      const pages: LayoutData['viewports'][string]['pages'] = {};
      const headers: LayoutData['viewports'][string]['headers'] = {};
      for (const p of layoutPages()) {
        await page.setContent(layoutDocument(p), { waitUntil: 'load' });
        const m = await measure(page);
        const b: Record<string, Box> = {};
        for (const [k, box] of Object.entries(m.b)) if (!HEADER_KEYS.includes(k)) b[k] = box;
        pages[p.key] = { fb: m.fb, b };
      }
      // The header's links move with the account link's text (and a little with the cart count).
      await page.setContent(layoutDocument(layoutPages()[0]!), { waitUntil: 'load' });
      for (const label of NAV_LABELS) {
        for (let count = 0; count <= MAX_CART; count++) {
          await page.evaluate(`document.getElementById('account-link').textContent = ${JSON.stringify(label)}; document.getElementById('cart-count').textContent = '${count}';`);
          const m = await measure(page);
          const b: Record<string, Box> = {};
          for (const k of HEADER_KEYS) if (m.b[k]) b[k] = m.b[k]!;
          headers[`${label}:${count}`] = { hh: m.hh, b };
        }
      }
      if (!headers[BASE_HEADER]) throw new Error('the base header was not measured');
      out.viewports[name] = { pages, headers };
      await context.close();
      console.log(`${name}: ${Object.keys(pages).length} pages, ${Object.keys(headers).length} headers`);
    }
  } finally {
    await browser.close();
  }
  const file = new URL('./layout.json', import.meta.url);
  writeFileSync(file, `${JSON.stringify(out)}\n`);
  console.log(`wrote ${file.pathname}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
