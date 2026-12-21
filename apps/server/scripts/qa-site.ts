/** Browser regression checks for the standalone public preview. Run after pnpm build:site. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { chromium } from 'playwright-core';

const site = Fastify();
const browser = await chromium.launch();
try {
  const root = fileURLToPath(new URL('../../web/site/dist/', import.meta.url));
  await site.register(fastifyStatic, { root });
  const baseURL = await site.listen({ host: '127.0.0.1', port: 0 });
  const page = await browser.newPage({ baseURL, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('response', (res) => { if (res.status() >= 400) errors.push(`${res.status()} ${res.url()}`); });
  await page.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === baseURL && req.method() === 'GET' && !url.pathname.startsWith('/api/')) return route.continue();
    errors.push(`Unexpected request: ${req.method()} ${url.pathname}`);
    return route.abort();
  });
  page.setDefaultTimeout(8000);
  const link = (name: string) => page.getByRole('link', { name, exact: true });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const customers = page.getByRole('region', { name: 'Sample status page' });

  for (const [width, height] of [[1440, 900], [778, 772], [320, 568]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    await link('Try incident demo').click();
    await page.waitForURL('**/demo');
    await page.getByRole('heading', { level: 1, name: 'Incident demo' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Acknowledge alert');
    for (const [i, action] of ['Acknowledge alert', 'Publish incident', 'Resolve incident', 'Replay demo'].entries()) {
      await button(action).waitFor();
      const box = await button(action).boundingBox();
      assert(box && box.y >= 64 && box.y + box.height <= height, `${action} is off screen at ${width}px`);
      assert.match(await page.locator('#demo').innerText(), i < 2 ? /HTTP 503/ : /HTTP 200/);
      assert.equal(await customers.locator('li').count(), i < 2 ? 0 : i);
      if (i === 3) {
        await button('Events').click();
        await page.getByText('Checkout recovered on v2.8.9').waitFor();
      }
      await button(action).click();
    }
    await button('Acknowledge alert').waitFor();
    assert.equal(await button('Metrics').getAttribute('aria-pressed'), 'true');
    assert.equal(await customers.locator('li').count(), 0);
    await link('Exit demo').click();
    await link('Try incident demo').press('Enter');
    await page.waitForFunction(() => document.activeElement?.textContent === 'Acknowledge alert');
    await page.keyboard.press('Enter');
    await button('Publish incident').waitFor();
  }

  await link('Exit demo').click();
  await link('Try incident demo').waitFor();
  await page.goto('/#demo');
  await page.waitForURL(/\/demo\/?$/);
  await page.waitForFunction(() => document.activeElement?.textContent === 'Acknowledge alert');
  await page.goto('/docs');
  const search = page.getByRole('searchbox');
  await search.pressSequentially('GCP logs');
  assert.equal(await search.inputValue(), 'GCP logs');
  await link('Google Cloud Forward Cloud Logging through Pub/Sub').click();
  await page.getByText('Verify the result').waitFor();
  await page.goBack();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('input[type=search]')?.value === 'GCP logs');
  await button('Clear search').click();
  await link('Try incident demo').click();
  await customers.waitFor();

  await page.setViewportSize({ width: 778, height: 772 });
  await page.locator('header').getByRole('link', { name: 'Pricing' }).click();
  const total = page.locator('output');
  await total.waitFor();
  assert.doesNotMatch(await page.locator('main').innerText(), /Datadog|PagerDuty|list rate/i);
  const guides = page.locator('main a[href^="/docs/"]');
  assert.equal(await guides.count(), (await page.getByRole('spinbutton').count()) + 1);
  for (const guide of await guides.all()) {
    await guide.click();
    await page.locator('article').getByText('Verify the result', { exact: true }).waitFor();
    await page.goBack();
    await total.waitFor();
  }
  await button('Use example').click();
  assert.equal(await total.innerText(), '$88.45');
  await button('Monthly').click();
  assert.equal(await total.innerText(), '$104.31');
  await button('Free').click();
  assert.equal(await total.innerText(), '$0.00');
  assert.equal(await page.getByRole('spinbutton').count(), 0);
  await button('Team').click();
  assert.equal(await total.innerText(), '$104.31');
  await button('Reset').click();
  assert.equal(await total.innerText(), '$15.25');
  const seats = page.locator('#qty-seats');
  await seats.click();
  await seats.press('ControlOrMeta+a');
  await seats.press('Backspace');
  assert.equal(await seats.inputValue(), '');
  await seats.press('5');
  assert.equal(await seats.inputValue(), '5');
  await page.locator('#qty-hosts').fill('2');
  await page.locator('#qty-logs').fill('');
  await page.locator('#qty-logs').pressSequentially('100');
  assert.equal(await total.innerText(), '$104.31');
  await page.locator('#qty-browser').scrollIntoViewIfNeeded();
  const amount = await total.boundingBox();
  assert(amount && amount.y >= 64 && amount.y + amount.height < 772, 'tablet total stays visible during edits');
  await seats.fill('1.5');
  await page.getByRole('alert').waitFor();
  assert.equal(await link('Preview your workspace').count(), 0);
  await seats.fill('5');
  await link('Preview your workspace').click();
  await page.getByText(/Hosted registration is not open/).waitFor();
  await page.getByLabel('Organization subdomain').fill('northstar');
  await page.getByText('https://northstar.opsvorn.com', { exact: true }).waitFor();
  await page.goBack();
  await total.filter({ hasText: '$104.31' }).waitFor();
  await button('Free').click();
  await page.locator('footer').getByRole('link', { name: 'Pricing' }).click();
  assert.equal(new URL(page.url()).search, '?tier=free');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route('**/hosting.json', async (route) => {
    await page.waitForURL((url) => url.pathname === '/signup');
    await route.continue();
  }, { times: 1 });
  await page.reload();
  await total.filter({ hasText: '$0.00' }).waitFor();
  await page.locator('header').getByRole('link', { name: 'Get started' }).click();
  await page.getByText(/Free plan · \$0\.00\/mo estimate/).waitFor();
  await link('Edit plan').click();
  await page.reload();
  await total.filter({ hasText: '$0.00' }).waitFor();
  assert.equal(await button('Free').getAttribute('aria-pressed'), 'true');
  await page.goto('/login');
  await page.getByText(/Hosted sign-in is not open/).waitFor();
  assert.equal(await page.locator('main form').count(), 0);
  await link('Try incident demo').click();
  await customers.waitFor();
  assert.deepEqual(errors, []);
  console.log('Public preview: demo, mobile and keyboard actions, guide search, pricing and workspace handoffs passed.');
} finally {
  await browser.close();
  await site.close();
}
