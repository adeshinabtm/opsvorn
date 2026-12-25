import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.goto(new URL('./social.html', import.meta.url).href);
await page.waitForLoadState('networkidle');
await page.screenshot({ path: fileURLToPath(new URL('./social.png', import.meta.url)) });
await browser.close();
