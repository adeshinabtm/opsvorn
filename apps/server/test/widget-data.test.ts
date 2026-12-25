import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { registerWidgetDataRunner, runWidgetData, type WidgetDataRequest } from '../src/dashboards/widget-data';
import { defaultWidgetOptions, flattenWidgets, MAX_WIDGET_NESTING } from '../src/shared/dashboards';

let opsvorn: Opsvorn;
let owner: string;
let viewer: string;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

const post = (url: string, cookie: string | null, body: unknown) =>
  opsvorn.app.inject({ method: 'POST', url: `/api/v1${url}`, payload: body as string, headers: cookie ? { cookie } : {} });

const note = { id: 'readme', type: 'note', title: 'Runbook', layout: { x: 0, y: 0, w: 4, h: 3 }, options: { text: 'Page **#ops**.' } };
const from = Date.now() - 3_600_000;
const to = Date.now();

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await post('/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(setup.statusCode).toBe(200);
  owner = cookieOf(setup);
  const created = await post('/users', owner, { name: 'Vic', email: 'vic@example.com', password: 'vic-password', role: 'viewer' });
  expect(created.statusCode).toBeLessThan(300);
  viewer = cookieOf(await post('/auth/login', null, { email: 'vic@example.com', password: 'vic-password' }));
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
});

describe('flattenWidgets', () => {
  it('walks options.widgets depth first and stops at the nesting limit', () => {
    const leaf = (id: string) => ({ id, options: {} });
    const group = (id: string, widgets: unknown[]) => ({ id, options: { widgets } });
    const tree = [leaf('a'), group('g1', [leaf('b'), group('g2', [leaf('c')])]), leaf('d'), { id: 'n', options: null }];
    expect(flattenWidgets(tree).map((w) => w.id)).toEqual(['a', 'g1', 'b', 'g2', 'c', 'd', 'n']);

    let deep: { id: string; options: { widgets?: unknown[] } } = leaf('x0');
    for (let i = 1; i <= MAX_WIDGET_NESTING + 2; i++) deep = group(`x${i}`, [deep]);
    expect(flattenWidgets([deep])).toHaveLength(MAX_WIDGET_NESTING + 1);
  });
});

describe('widget data runners', () => {
  it('runs the runner registered for the widget type with the validated widget, range and values', async () => {
    const seen: WidgetDataRequest[] = [];
    const unregister = registerWidgetDataRunner('note', async (_ctx, req) => {
      seen.push(req);
      return { words: req.widget.title.split(' ').length, env: req.values.env ?? null };
    });
    try {
      const res = await post('/dashboards/widget-data', viewer, { widget: note, from, to, values: { env: 'prod' } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ data: { words: 1, env: 'prod' } });
      expect(seen[0]).toMatchObject({ from, to, values: { env: 'prod' }, widget: { id: 'readme', type: 'note', options: { text: 'Page **#ops**.', color: 'none' } } });

      expect(await runWidgetData(opsvorn.ctx, { widget: seen[0]!.widget, from, to, values: {}, shared: true })).toEqual({ words: 1, env: null });
      expect(seen[1]?.shared).toBe(true);
    } finally {
      unregister();
    }
    const after = await post('/dashboards/widget-data', viewer, { widget: note, from, to });
    expect(after.statusCode).toBe(400);
    expect(after.json().error).toBe('A note widget has no server-side data');
  });

  it('requires a session and rejects bad ranges and invalid widgets', async () => {
    const unregister = registerWidgetDataRunner('note', async () => 'ok');
    try {
      expect((await post('/dashboards/widget-data', null, { widget: note, from, to })).statusCode).toBe(401);
      const backwards = await post('/dashboards/widget-data', owner, { widget: note, from: to, to: from });
      expect(backwards.statusCode).toBe(400);
      expect(backwards.json().error).toBe('from must be before to');
      const invalid = await post('/dashboards/widget-data', owner, { widget: { ...note, type: 'nope' }, from, to });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error).toMatch(/^Widget 1 "Runbook": unknown widget type "nope"/);
      const widget = { ...note, type: 'note' as const, options: defaultWidgetOptions('note') };
      await expect(runWidgetData(opsvorn.ctx, { widget, from: to, to: from, values: {} })).rejects.toThrow('from must be before to');
    } finally {
      unregister();
    }
  });
});
