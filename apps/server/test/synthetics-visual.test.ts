// Visual regression: the PNG codec, the pixel comparison, and the baseline API (accept, serve, the
// runner context) with fabricated runs. The real-Chromium flow lives in synthetics-browser.test.ts.
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { checkVisual, compareImages, decodePng, encodePng, pngSize, type RgbaImage } from '../src/checks/visual';
import { syntheticBaselines, syntheticRuns } from '../src/db/schema';
import { baselineIds } from '../src/telemetry/synthetics/env';

type Json = Record<string, any>;

function image(width: number, height: number, paint: (x: number, y: number) => [number, number, number, number?]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = paint(x, y);
      data.set([r, g, b, a], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

const white = (w: number, h: number) => image(w, h, () => [255, 255, 255]);
const withBlock = (base: RgbaImage, x0: number, y0: number, w: number, h: number, rgb: [number, number, number]) => {
  const out = { ...base, data: base.data.slice() };
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) out.data.set([...rgb, 255], (y * base.width + x) * 4);
  return out;
};
const pixel = (img: RgbaImage, x: number, y: number) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

describe('PNG codec', () => {
  // A gradient with noise and transparency, so every filter predicts something different.
  const sample = image(37, 23, (x, y) => [(x * 7) % 256, (y * 11) % 256, (x * y) % 256, 128 + ((x + y) % 128)]);

  it.each([0, 1, 2, 3, 4] as const)('decodes what it encodes with filter %i', (filter) => {
    const png = encodePng(sample, { filter });
    expect(pngSize(png)).toEqual({ width: 37, height: 23 });
    const back = decodePng(png);
    expect(back.width).toBe(37);
    expect(back.height).toBe(23);
    expect(Buffer.from(back.data).equals(Buffer.from(sample.data))).toBe(true);
  });

  it('picks a filter per row and refuses what it cannot read', () => {
    const adaptive = encodePng(sample);
    expect(Buffer.from(decodePng(adaptive).data).equals(Buffer.from(sample.data))).toBe(true);
    expect(pngSize(Buffer.from('not a png at all, really not'))).toBeNull();
    expect(() => decodePng(Buffer.from('nope'))).toThrow(/Not a PNG/);
    // 16-bit depth.
    const sixteen = Buffer.from(adaptive);
    sixteen[24] = 16;
    expect(() => decodePng(sixteen)).toThrow(/8-bit/);
  });
});

describe('pixel comparison', () => {
  it('finds no change between identical images', () => {
    const a = withBlock(white(100, 100), 10, 10, 30, 20, [37, 99, 235]);
    expect(compareImages(a, { ...a, data: a.data.slice() })).toMatchObject({ ratio: 0, changed: 0, antialiased: 0, total: 10_000 });
  });

  it('counts changed pixels and paints them in the difference', () => {
    const before = white(100, 100);
    const after = withBlock(before, 50, 50, 10, 10, [220, 38, 38]);
    const c = compareImages(before, after);
    expect(c.changed).toBe(100);
    expect(c.ratio).toBeCloseTo(0.01, 6);
    expect(pixel(c.diff!, 55, 55)).toEqual([244, 63, 94, 255]);
    // Unchanged pixels are a faded copy of the current image.
    expect(pixel(c.diff!, 5, 5)).toEqual([255, 255, 255, 255]);
  });

  it('ignores anti-aliased edges and colors below the tolerance, but not new strokes', () => {
    // Black | gray edge | white: font smoothing that renders the edge a little darker is not a change.
    const edge = (gray: number) => image(40, 40, (x) => (x < 20 ? [0, 0, 0] : x === 20 ? [gray, gray, gray] : [255, 255, 255]));
    const smoothing = compareImages(edge(128), edge(90));
    expect(smoothing).toMatchObject({ changed: 0, antialiased: 40 });
    expect(pixel(smoothing.diff!, 20, 7)).toEqual([250, 204, 21, 255]);
    // A solid 1px stroke (part of a changed digit) is.
    const line = (x0: number) => image(40, 40, (x) => (x === x0 ? [0, 0, 0] : [255, 255, 255]));
    expect(compareImages(white(40, 40), line(20))).toMatchObject({ changed: 40, antialiased: 0 });
    expect(compareImages(line(20), line(21))).toMatchObject({ changed: 80, antialiased: 0 });
    const faint = compareImages(white(10, 10), image(10, 10, () => [252, 252, 252]));
    expect(faint.changed).toBe(0);
    // A strict tolerance sees it.
    expect(compareImages(white(10, 10), image(10, 10, () => [252, 252, 252]), { colorTolerance: 0 }).changed).toBe(100);
  });

  it('fails images of different sizes', () => {
    const c = compareImages(white(10, 10), white(12, 10));
    expect(c).toMatchObject({ ratio: 1, diff: null });
    expect(c.mismatch).toMatch(/12×10; the baseline is 10×10/);
  });

  it('applies the threshold to base64 PNGs and returns the difference', () => {
    const b64 = (img: RgbaImage) => encodePng(img).toString('base64');
    const before = white(100, 100);
    const after = withBlock(before, 0, 0, 10, 10, [0, 0, 0]);
    const strict = checkVisual(b64(before), b64(after), 0.005);
    expect(strict).toMatchObject({ passed: false, ratio: 0.01 });
    expect(strict.message).toBe('1.00% of the pixels changed; at most 0.50% may change');
    expect(pixel(decodePng(Buffer.from(strict.diffPng!, 'base64')), 3, 3)).toEqual([244, 63, 94, 255]);
    const lenient = checkVisual(b64(before), b64(after), 0.02);
    expect(lenient).toMatchObject({ passed: true, message: '1.00% of the pixels changed (2.00% allowed)' });
    expect(checkVisual(b64(before), b64(before), 0)).toEqual({ passed: true, ratio: 0, message: '0.00% of the pixels changed (0.00% allowed)' });
    const resized = checkVisual(b64(before), b64(white(50, 100)), 0.5);
    expect(resized.passed).toBe(false);
    expect(resized.message).toMatch(/accept the new screenshot/);
  });

  it('collects the baselines a config refers to', () => {
    const id = '0b6f8a52-6f0e-4b8c-9f53-2b4f8d2f6a10';
    expect(
      baselineIds({
        steps: [
          { action: 'assert_visual', baselines: { '': id, iphone: id, tablet: 'not-a-uuid' } },
          { action: 'click', baselines: { '': '1b6f8a52-6f0e-4b8c-9f53-2b4f8d2f6a10' } },
        ],
      }),
    ).toEqual([id]);
    expect(baselineIds(null)).toEqual([]);
  });
});

describe('baseline API', () => {
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  let owner = '';
  let viewer = '';
  let runnerToken = '';
  const png = encodePng(withBlock(white(64, 48), 8, 8, 16, 16, [37, 99, 235]));

  const cookieOf = (res: LightMyRequestResponse) => {
    const raw = res.headers['set-cookie'];
    const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
    if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
    return found.split(';')[0]!;
  };
  const call = (method: string, url: string, body?: unknown, as = owner) =>
    opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string | undefined, headers: { cookie: as } });
  const ok = async (method: string, url: string, body?: unknown): Promise<Json> => {
    const res = await call(method, url, body);
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
    return res.json() as Json;
  };
  const steps = (extra: Json = {}) => [
    { action: 'goto', value: 'https://shop.example/' },
    { action: 'assert_visual', name: 'Home looks right', ...extra },
  ];

  /** A finished run whose step 1 took a screenshot (what the task sink stores). */
  async function fakeRun(testId: string | null, opts: { trigger?: string; visual?: Json; current?: string | null } = {}) {
    const current = opts.current === undefined ? await opsvorn.ctx.artifacts.save(png.toString('base64'), 'png') : opts.current;
    const [run] = await opsvorn.ctx.db
      .insert(syntheticRuns)
      .values({
        testId,
        testName: 'Home',
        testType: 'browser',
        locationId: opsvorn.ctx.config.locationId,
        trigger: opts.trigger ?? 'manual',
        status: 'passed',
        details: {
          steps: [
            { name: 'Open', kind: 'goto', status: 'passed', durationMs: 5 },
            { name: 'Home looks right', kind: 'assert_visual', status: 'passed', durationMs: 5, visual: { ratio: 0, threshold: 0.01, newBaseline: true, step: 1, device: '', ...(current ? { current } : {}), ...opts.visual } },
          ],
        },
      })
      .returning();
    return run!;
  }

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    owner = cookieOf(
      await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' } }),
    );
    await ok('POST', '/users', { name: 'Vic', email: 'vic@example.com', role: 'viewer', password: 'vic-password' });
    viewer = cookieOf(await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'vic@example.com', password: 'vic-password' } }));
    runnerToken = (await ok('POST', '/locations', { id: 'lab', name: 'Lab' })).token;
  });
  afterAll(async () => {
    await opsvorn?.close();
  });

  it('accepts a run screenshot as the step baseline, replaces it and serves it', async () => {
    const test = await ok('POST', '/monitors', { type: 'browser', name: 'Home', intervalSeconds: 300, locations: ['lab'], config: { steps: steps() } });
    const first = await fakeRun(test.id);
    expect((await call('POST', `/synthetics/runs/${first.id}/baselines`, { step: 1 }, viewer)).statusCode).toBe(403);
    const accepted = await ok('POST', `/synthetics/runs/${first.id}/baselines`, { step: 1 });
    expect(accepted).toMatchObject({ testId: test.id, step: 1, device: '', baseline: { width: 64, height: 48 } });
    const saved = await ok('GET', `/monitors/${test.id}`);
    expect(saved.config.steps[1]).toMatchObject({ action: 'assert_visual', name: 'Home looks right', baselines: { '': accepted.baseline.id } });

    const served = await call('GET', `/synthetics/baselines/${accepted.baseline.id}.png`, undefined, viewer);
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe('image/png');
    expect(served.rawPayload.equals(png)).toBe(true);

    // A private location's runner gets the baselines of its tests, and only those.
    const stray = (await opsvorn.ctx.db.insert(syntheticBaselines).values({ testId: test.id, name: 'stray', png: png.toString('base64'), width: 64, height: 48 }).returning())[0]!;
    const context = await opsvorn.app.inject({
      method: 'GET',
      url: `/api/v1/synthetics/runner/context?baselines=${accepted.baseline.id},${stray.id}`,
      headers: { authorization: `Bearer ${runnerToken}` },
    });
    expect(context.statusCode).toBe(200);
    expect(Object.keys(context.json().baselines)).toEqual([accepted.baseline.id]);
    expect(context.json().baselines[accepted.baseline.id]).toEqual({ png: png.toString('base64'), width: 64, height: 48 });

    // A later run's screenshot replaces it; baselines no step refers to are removed.
    const second = await fakeRun(test.id);
    const replaced = await ok('POST', `/synthetics/runs/${second.id}/baselines`, { step: 1 });
    expect(replaced.baseline.id).not.toBe(accepted.baseline.id);
    expect((await ok('GET', `/monitors/${test.id}`)).config.steps[1].baselines).toEqual({ '': replaced.baseline.id });
    expect((await call('GET', `/synthetics/baselines/${accepted.baseline.id}`)).statusCode).toBe(404);
    const left = await opsvorn.ctx.db.select({ id: syntheticBaselines.id }).from(syntheticBaselines).where(eq(syntheticBaselines.testId, test.id));
    expect(left.map((r) => r.id)).toEqual([replaced.baseline.id]);
  });

  it('keeps baselines per device and on the subtest a step came from', async () => {
    const shared = await ok('POST', '/monitors', { type: 'browser', name: 'Header', intervalSeconds: 300, config: { steps: steps({ threshold: 0.05 }) } });
    const parent = await ok('POST', '/monitors', { type: 'browser', name: 'Checkout', intervalSeconds: 300, config: { steps: [{ action: 'subtest', testId: shared.id }] } });
    const run = await fakeRun(parent.id, { visual: { testId: shared.id, device: 'iphone' } });
    const accepted = await ok('POST', `/synthetics/runs/${run.id}/baselines`, { step: 1 });
    expect(accepted).toMatchObject({ testId: shared.id, step: 1, device: 'iphone' });
    expect((await ok('GET', `/monitors/${shared.id}`)).config.steps[1]).toMatchObject({ threshold: 0.05, baselines: { iphone: accepted.baseline.id } });
    expect((await ok('GET', `/monitors/${parent.id}`)).config.steps).toEqual([{ action: 'subtest', testId: shared.id }]);
  });

  it('refuses previews, missing screenshots and steps that changed', async () => {
    const test = await ok('POST', '/monitors', { type: 'browser', name: 'Pricing', intervalSeconds: 300, config: { steps: steps() } });
    const preview = await fakeRun(test.id, { trigger: 'preview' });
    expect((await call('POST', `/synthetics/runs/${preview.id}/baselines`, { step: 1 })).json().error).toMatch(/save the test and run it/);
    expect((await call('POST', `/synthetics/runs/${preview.id}/baselines`, { step: 0 })).statusCode).toBe(409);

    const run = await fakeRun(test.id);
    expect((await call('POST', `/synthetics/runs/${run.id}/baselines`, { step: 0 })).statusCode).toBe(404);
    expect((await call('POST', `/synthetics/runs/${run.id}/baselines`, { step: 7 })).statusCode).toBe(404);
    expect((await call('POST', `/synthetics/runs/00000000-0000-4000-8000-000000000000/baselines`, { step: 1 })).statusCode).toBe(404);

    const gone = await fakeRun(test.id, { current: 'gone-0000.png' });
    expect((await call('POST', `/synthetics/runs/${gone.id}/baselines`, { step: 1 })).json().error).toMatch(/no longer kept/);

    await ok('PATCH', `/monitors/${test.id}`, { config: { steps: [{ action: 'goto', value: 'https://shop.example/' }, { action: 'assert_title', value: 'Pricing' }] } });
    const changed = await call('POST', `/synthetics/runs/${run.id}/baselines`, { step: 1 });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error).toMatch(/step 2 of Pricing is no longer a visual check/);
  });
});
