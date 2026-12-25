// The /api/v1/notify surface (catalog, preview, validate, one-click test, settings, the voice
// answer URL) and delivery health (recording, the failing-channel notice, escalation sync,
// retention, the delivery log), against an in-memory Opsvorn and local fake endpoints.
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { auditLog, notifications } from '../src/db/schema';
import { channelDefs } from '../src/notify/channels';
import { providers, type Provider } from '../src/notify/providers';
import { HEALTH_DEFAULTS, flushDeliveries, pruneDeliveries, recordDelivery, syncEscalations } from '../src/notify/channels/health';
import { noticeMessage, notifyChannels } from '../src/notify/send';
import { channelFixtures, fakeServer, type Recorded } from './notify-helpers';

type Json = Record<string, any>;
type Fake = Awaited<ReturnType<typeof fakeServer>>;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MASK = '••••••••';
const fx = channelFixtures();

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner = '';
let viewer = '';
let fake: Fake;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

const raw = (method: string, path: string, body?: unknown, cookie = owner) =>
  opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${path}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

async function api<T = Json>(method: string, path: string, body?: unknown, cookie = owner): Promise<T> {
  const res = await raw(method, path, body, cookie);
  if (res.statusCode >= 400) throw new Error(`${method} ${path} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json() as T;
}

const createChannel = (name: string, type: string, config: Json, extra: Json = {}) => api('POST', '/channels', { name, type, config, ...extra });
const notice = (title = 'Certificate expiring') => noticeMessage(opsvorn.ctx, { title, text: 'api.example.com expires in 7 days', url: '/certificates' });
const deliveries = (id: string, query = '') => api<Json[]>('GET', `/notify/channels/${id}/deliveries${query}`, undefined, viewer);
const healthOf = async (id: string) => (await api('GET', '/notify/health', undefined, viewer)).channels.find((c: Json) => c.channelId === id);

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  owner = cookieOf(setup);
  await api('POST', '/users', { name: 'Vera Viewer', email: 'vera@example.com', role: 'viewer', password: 'vera-password' });
  const login = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'vera@example.com', password: 'vera-password' } });
  viewer = cookieOf(login);
  fake = await fakeServer();
});

afterAll(async () => {
  await flushDeliveries();
  await fake?.close();
  await opsvorn?.close();
});

describe('notify catalog, preview and test', () => {
  it('lists every channel with categories, samples and template variables', async () => {
    const cat = await api('GET', '/notify/catalog', undefined, viewer);
    const types = new Set(cat.channels.map((c: Json) => c.type));
    for (const def of channelDefs) expect(types.has(def.type), def.type).toBe(true);
    expect(cat.channels.length).toBeGreaterThanOrEqual(channelDefs.length + 15);
    expect(cat.channels.find((c: Json) => c.type === 'slack')).toMatchObject({ builtIn: true, category: 'chat', popular: true });
    expect(cat.channels.find((c: Json) => c.type === 'plivo_voice')).toMatchObject({ builtIn: false, category: 'voice', pagingOnly: true, templates: true });
    const categories = new Set(cat.categories.map((c: Json) => c.id));
    for (const c of cat.channels) expect(categories.has(c.category), `${c.type}: ${c.category}`).toBe(true);
    expect(cat.samples.map((s: Json) => s.id)).toEqual(['triggered', 'acknowledged', 'resolved', 'notice', 'test']);
    expect(cat.variables.map((v: Json) => v.name)).toContain('title');
    expect((await raw('GET', '/notify/catalog', undefined, '')).statusCode).toBe(401);
  });

  it('previews the exact requests with secrets masked', async () => {
    const res = await api('POST', '/notify/preview', { type: 'pushbullet', config: fx.pushbullet, sample: 'triggered' });
    expect(res).toMatchObject({ type: 'pushbullet', builtIn: false, sample: 'triggered' });
    expect(res.visual.push.title).toContain(res.visual.title);
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0]).toMatchObject({ method: 'POST', url: 'https://api.pushbullet.com/v2/pushes' });
    expect(res.requests[0].headers['access-token']).toBe(MASK);
    expect(JSON.stringify(res)).not.toContain('SECRET');
    expect(res.error).toBeUndefined();
  });

  it('applies templates in the preview and reports template errors on their field', async () => {
    const ok = await api('POST', '/notify/preview', { type: 'pushbullet', config: { ...fx.pushbullet, titleTemplate: 'PAGE {{upper severity}}: {{title}}' } });
    expect(ok.requests[0].body).toContain('PAGE CRITICAL');
    const bad = await api('POST', '/notify/preview', { type: 'pushbullet', config: { ...fx.pushbullet, bodyTemplate: '{{#if severity}}unclosed' } });
    expect(bad).toMatchObject({ field: 'bodyTemplate' });
    expect(bad.error).toMatch(/^Body template/);
  });

  it('explains why paging-only channels get nothing for notices', async () => {
    const res = await api('POST', '/notify/preview', { type: 'betterstack', config: fx.betterstack, sample: 'notice' });
    expect(res.requests).toEqual([]);
    expect(res.note).toMatch(/only receive alerts/);
    const alert = await api('POST', '/notify/preview', { type: 'betterstack', config: fx.betterstack, sample: 'triggered' });
    expect(alert.requests.length).toBeGreaterThan(0);
  });

  it('lists providers registered at runtime (plugins) under their own category', async () => {
    const sent: Json[] = [];
    const plugin: Provider = {
      info: { type: 'plugin_matrix', label: 'Matrix (plugin)', category: 'Plugins', description: 'From the Matrix plugin', contactMethod: false, fields: [{ key: 'room', label: 'Room', type: 'text', required: true }] },
      send: async (config, msg) => void sent.push({ config, title: msg.title }),
    };
    const pushbullet = providers.pushbullet!;
    providers.plugin_matrix = plugin;
    // A plugin replacing a catalog type must not be previewed with the catalog definition.
    providers.pushbullet = { ...plugin, info: { ...plugin.info, type: 'pushbullet', category: 'Chat' } };
    try {
      const cat = await api('GET', '/notify/catalog', undefined, viewer);
      expect(cat.categories).toContainEqual({ id: 'plugins', label: 'Plugins' });
      expect(cat.channels.find((c: Json) => c.type === 'plugin_matrix')).toMatchObject({ category: 'plugins', builtIn: false, templates: false, preview: 'webhook' });
      expect(cat.channels.find((c: Json) => c.type === 'pushbullet')).toMatchObject({ category: 'chat', label: 'Matrix (plugin)', templates: false });
      const preview = await api('POST', '/notify/preview', { type: 'pushbullet', config: { room: '!ops' }, sample: 'triggered' });
      expect(preview).toMatchObject({ builtIn: true, requests: [] });
      expect(preview.message.title).toBeTruthy();
      expect(await api('POST', '/notify/validate', { type: 'plugin_matrix', config: {} })).toMatchObject({ ok: false, field: 'room' });
      expect(await api('POST', '/notify/test', { type: 'plugin_matrix', config: { room: '!ops' } })).toMatchObject({ ok: true });
      expect(sent).toEqual([{ config: { room: '!ops' }, title: '[Opsvorn] Test notification' }]);
    } finally {
      delete providers.plugin_matrix;
      providers.pushbullet = pushbullet;
    }
  });

  it('validates configs server-side and names the field at fault', async () => {
    expect(await api('POST', '/notify/validate', { type: 'pushbullet', config: fx.pushbullet })).toEqual({ ok: true });
    expect(await api('POST', '/notify/validate', { type: 'pushbullet', config: {} })).toEqual({ ok: false, error: 'Access token is required', field: 'accessToken' });
    const phone = await api('POST', '/notify/validate', { type: 'plivo_voice', config: { ...fx.plivo_voice, to: '555-1234' } });
    expect(phone.ok).toBe(false);
    expect(phone.error).toMatch(/E\.164/);
    const preview = await api('POST', '/notify/preview', { type: 'pushbullet', config: {} });
    expect(preview).toMatchObject({ error: 'Access token is required', field: 'accessToken' });
  });

  it('sends a test from an unsaved config and reports failures inline', async () => {
    fake.requests.length = 0;
    fake.handle(() => ({ json: { active: true } }));
    const config = { ...fx.pushbullet, apiUrl: fake.url };
    const res = await api('POST', '/notify/test', { type: 'pushbullet', config });
    expect(res.ok).toBe(true);
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe('/v2/pushes');
    expect(fake.requests[0]!.headers['access-token']).toBe('o.PUSHBULLET-SECRET');
    expect(fake.requests[0]!.json).toMatchObject({ type: 'link', title: '[Opsvorn] Test notification' });

    fake.handle(() => ({ status: 401, json: { error: { message: 'Access token o.PUSHBULLET-SECRET is not valid' } } }));
    const bad = await raw('POST', '/notify/test', { type: 'pushbullet', config });
    expect(bad.statusCode).toBe(200);
    expect(bad.json().ok).toBe(false);
    expect(bad.json().error).toMatch(/^HTTP 401 from 127\.0\.0\.1:\d+/);
    expect(bad.json().error).not.toContain('SECRET');

    const invalid = await api('POST', '/notify/test', { type: 'pushbullet', config: { apiUrl: fake.url } });
    expect(invalid).toEqual({ ok: false, error: 'Access token is required', field: 'accessToken' });
    fake.handle(() => undefined);
  });

  it('keeps editing and testing to admins', async () => {
    const body = { type: 'pushbullet', config: fx.pushbullet };
    for (const [method, path, payload] of [
      ['POST', '/notify/preview', body],
      ['POST', '/notify/test', body],
      ['POST', '/notify/validate', body],
      ['GET', '/notify/settings', undefined],
      ['PUT', '/notify/settings', { failureThreshold: 5 }],
    ] as const) {
      expect((await raw(method, path, payload, viewer)).statusCode, `${method} ${path}`).toBe(403);
    }
    expect((await raw('GET', '/notify/health', undefined, viewer)).statusCode).toBe(200);
  });

  it('fills masked secrets from the saved channel for previews, validation and tests', async () => {
    const ch = await createChannel('Phones', 'pushbullet', { ...fx.pushbullet, apiUrl: fake.url });
    expect(ch.config.accessToken).toBe(MASK);
    const listed = await api<Json[]>('GET', '/channels', undefined, viewer);
    expect(listed.find((c) => c.id === ch.id)!.config).toEqual({});

    expect(await api('POST', '/notify/validate', { type: 'pushbullet', config: ch.config, channelId: ch.id })).toEqual({ ok: true });
    const preview = await api('POST', '/notify/preview', { type: 'pushbullet', config: ch.config, channelId: ch.id });
    expect(preview.error).toBeUndefined();
    expect(JSON.stringify(preview)).not.toContain('SECRET');

    // The list's disable/enable toggle sends the masked config back; the secret must survive it.
    expect((await api('PATCH', `/channels/${ch.id}`, { enabled: false, config: ch.config })).enabled).toBe(false);
    expect((await api('PATCH', `/channels/${ch.id}`, { enabled: true, config: ch.config })).enabled).toBe(true);
    // A PATCH without config keeps the saved config.
    expect(await api('PATCH', `/channels/${ch.id}`, { name: 'Phones (renamed)' })).toMatchObject({ name: 'Phones (renamed)', config: { accessToken: MASK } });

    fake.requests.length = 0;
    const res = await api('POST', '/notify/test', { type: 'pushbullet', config: ch.config, channelId: ch.id });
    expect(res.ok).toBe(true);
    expect(fake.requests[0]!.headers['access-token']).toBe('o.PUSHBULLET-SECRET');
    await flushDeliveries();
    expect(await deliveries(ch.id)).toEqual([expect.objectContaining({ source: 'test', kind: 'test', title: 'Test notification', ok: true, error: null })]);
    const audits = await opsvorn.ctx.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, ch.id), eq(auditLog.action, 'test')));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.meta).toEqual({ ok: true });

    expect((await raw('POST', '/notify/test', { type: 'bark', config: {}, channelId: ch.id })).statusCode).toBe(400);
    expect((await raw('POST', '/notify/preview', { type: 'no_such_channel', config: {} })).statusCode).toBe(400);
    expect((await raw('POST', '/notify/preview', { type: 'pushbullet', config: {}, channelId: randomUUID() })).statusCode).toBe(404);
    expect((await raw('GET', `/notify/channels/${randomUUID()}/deliveries`)).statusCode).toBe(404);
  });

  it('masks every secret field of every catalog channel in API responses', async () => {
    for (const def of channelDefs) {
      const config = fx[def.type]!;
      const ch = await createChannel(`Masked ${def.label}`, def.type, config);
      const read = await api('GET', `/channels/${ch.id}`);
      for (const field of def.fields.filter((f) => f.type === 'password' && config[f.key])) {
        expect(ch.config[field.key], `${def.type}.${field.key}`).toBe(MASK);
        expect(read.config[field.key], `${def.type}.${field.key}`).toBe(MASK);
      }
      expect(JSON.stringify([ch, read]), def.type).not.toContain('SECRET');
      await api('DELETE', `/channels/${ch.id}`);
    }
  });

  it('serves voice call scripts on a public, signed URL', async () => {
    fake.requests.length = 0;
    fake.handle(() => ({ status: 201, json: { message: 'call fired', request_uuid: ['9834029e-58b6-11e1-b8b7-a5bd0e4e126f'] } }));
    const res = await api('POST', '/notify/test', { type: 'plivo_voice', config: { ...fx.plivo_voice, apiUrl: fake.url } });
    expect(res.ok).toBe(true);
    const answerUrl = String(fake.requests[0]!.json.answer_url);
    expect(answerUrl.startsWith('http://opsvorn.test/api/v1/notify/voice/answer?f=plivo&t=')).toBe(true);
    expect(answerUrl).not.toContain('PLIVO');

    const path = answerUrl.slice('http://opsvorn.test'.length);
    const xml = await opsvorn.app.inject({ method: 'GET', url: path });
    expect(xml.statusCode).toBe(200);
    expect(xml.headers['content-type']).toMatch(/^application\/xml/);
    expect(xml.body).toContain('<Speak loop="2">This is a test call from Opsvorn.');

    const texml = await opsvorn.app.inject({ method: 'GET', url: path.replace('f=plivo', 'f=texml') });
    expect(texml.body).toContain('<Say>This is a test call from Opsvorn.');
    const forged = await opsvorn.app.inject({ method: 'GET', url: `${path.slice(0, -4)}AAAA` });
    expect(forged.statusCode).toBe(410);
    expect(forged.body).toBe('This call link has expired.');
    expect((await opsvorn.app.inject({ method: 'GET', url: '/api/v1/notify/voice/answer?f=vxml&t=x' })).statusCode).toBe(400);
    fake.handle(() => undefined);
  });
});

describe('notify delivery health', () => {
  it('validates and merges the health settings', async () => {
    expect(await api('GET', '/notify/settings')).toEqual(HEALTH_DEFAULTS);
    for (const patch of [{ failureThreshold: 0 }, { failureThreshold: 51 }, { retentionDays: 3 }, { noticeChannelIds: ['not-a-uuid'] }, { noticeAdmins: 'yes' }]) {
      expect((await raw('PUT', '/notify/settings', patch)).statusCode, JSON.stringify(patch)).toBe(400);
    }
    expect(await api('PUT', '/notify/settings', { failureThreshold: 4 })).toEqual({ ...HEALTH_DEFAULTS, failureThreshold: 4 });
    expect(await api('PUT', '/notify/settings', { retentionDays: 14 })).toEqual({ ...HEALTH_DEFAULTS, failureThreshold: 4, retentionDays: 14 });
    expect(await api('GET', '/notify/settings')).toEqual({ ...HEALTH_DEFAULTS, failureThreshold: 4, retentionDays: 14 });
    await api('PUT', '/notify/settings', HEALTH_DEFAULTS);
  });

  it('skips disabled and paging-only channels for notices without recording them', async () => {
    const pager = await createChannel('Better Stack', 'betterstack', { ...fx.betterstack, apiUrl: fake.url });
    const off = await createChannel('Off', 'pushbullet', { ...fx.pushbullet, apiUrl: fake.url }, { enabled: false });
    fake.requests.length = 0;
    const results = await notifyChannels(opsvorn.ctx, [pager.id, off.id], notice());
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ channelId: pager.id, skipped: true, error: 'betterstack channels only receive alerts' }),
        expect.objectContaining({ channelId: off.id, skipped: true, error: 'channel is disabled' }),
      ]),
    );
    await flushDeliveries();
    expect(fake.requests).toHaveLength(0);
    expect(await deliveries(pager.id)).toEqual([]);
    expect(await deliveries(off.id)).toEqual([]);
  });

  describe('failing channels', () => {
    let sink: Fake;
    let broken: Fake;
    let watcher: Json;
    const failing = (rec: Recorded) => typeof rec.json?.title === 'string' && rec.json.title.includes('is failing');
    const notices = () => sink.requests.filter(failing);

    beforeAll(async () => {
      sink = await fakeServer();
      broken = await fakeServer(() => ({ status: 503, text: 'upstream unavailable' }));
      watcher = await createChannel('Watcher', 'webhook', { url: `${sink.url}/hook` });
      await api('PUT', '/notify/settings', { failureThreshold: 3, noticeChannelIds: [watcher.id], noticeAdmins: false });
    });

    afterAll(async () => {
      await api('PUT', '/notify/settings', HEALTH_DEFAULTS);
      await sink?.close();
      await broken?.close();
    });

    it('tells the notice channels once per failure streak', async () => {
      const ch = await createChannel('Pager phone', 'pushbullet', { ...fx.pushbullet, apiUrl: broken.url });
      for (let i = 0; i < 4; i++) await notifyChannels(opsvorn.ctx, [ch.id], notice());
      await flushDeliveries();
      expect(notices()).toHaveLength(1);
      expect(notices()[0]!.json).toMatchObject({ event: 'notice', state: 'down', severity: 'warning', title: 'Notification channel "Pager phone" is failing', data: { notifyHealth: true, channelId: ch.id } });
      expect(notices()[0]!.json.text).toContain('Latest error: HTTP 503');

      // A success ends the streak; the next streak notifies again.
      broken.handle(() => ({ json: { active: true } }));
      await notifyChannels(opsvorn.ctx, [ch.id], notice());
      broken.handle(() => ({ status: 503, text: 'upstream unavailable' }));
      for (let i = 0; i < 3; i++) await notifyChannels(opsvorn.ctx, [ch.id], notice());
      await flushDeliveries();
      expect(notices()).toHaveLength(2);

      const h = await healthOf(ch.id);
      expect(h).toMatchObject({ status: 'failing', consecutiveFailures: 3, last24h: { sent: 1, failed: 7, successRate: 0.125 }, last7d: { sent: 1, failed: 7 } });
      expect(h.lastError).toMatch(/^HTTP 503 from 127\.0\.0\.1:\d+: upstream unavailable$/);
      expect(Date.parse(h.lastFailureAt)).toBeGreaterThanOrEqual(Date.parse(h.lastSuccessAt));
      expect(h.avgLatencyMs).toBeGreaterThanOrEqual(0);

      // The notices themselves were delivered and recorded, and never count towards a streak.
      const w = await healthOf(watcher.id);
      expect(w).toMatchObject({ status: 'healthy', consecutiveFailures: 0, last24h: { sent: 2, failed: 0, successRate: 1 } });
      expect((await deliveries(watcher.id)).map((d) => d.title)).toEqual(Array(2).fill('Notification channel "Pager phone" is failing'));
    });

    it('never raises a notice about a failing notice channel', async () => {
      const before = notices().length;
      await api('PUT', '/notify/settings', { noticeChannelIds: [watcher.id], failureThreshold: 2 });
      sink.handle(() => ({ status: 500, text: 'sink down' }));
      const ch = await createChannel('Flaky', 'pushbullet', { ...fx.pushbullet, apiUrl: broken.url });
      for (let i = 0; i < 2; i++) await notifyChannels(opsvorn.ctx, [ch.id], notice());
      await flushDeliveries();
      sink.handle(() => undefined);
      // One attempt to tell the (now broken) watcher; its failure is recorded quietly.
      expect(sink.requests.filter(failing).length - before).toBe(1);
      const w = await healthOf(watcher.id);
      expect(w.consecutiveFailures).toBe(1);
      expect((await deliveries(watcher.id, '?failed=1'))[0]).toMatchObject({ ok: false, title: 'Notification channel "Flaky" is failing' });
      await api('PUT', '/notify/settings', { failureThreshold: 3 });
      // A later successful notice resets the watcher.
      await notifyChannels(opsvorn.ctx, [watcher.id], notice('All good'));
      await flushDeliveries();
      expect((await healthOf(watcher.id)).consecutiveFailures).toBe(0);
    });

    it('copies escalation outcomes once and notices fresh failure streaks', async () => {
      const ch = await createChannel('Escalations', 'pushbullet', { ...fx.pushbullet, apiUrl: fake.url });
      const now = Date.now();
      await opsvorn.ctx.db.insert(notifications).values([
        { kind: 'alert', channelId: ch.id, status: 'sent', scheduledAt: new Date(now - 5 * MINUTE), sentAt: new Date(now - 5 * MINUTE + 800) },
        { kind: 'alert', channelId: ch.id, status: 'failed', error: 'HTTP 500 from api.pushbullet.com: oops', scheduledAt: new Date(now - 4 * MINUTE) },
        { kind: 'monitor', channelId: ch.id, status: 'failed', payload: { state: 'down' }, scheduledAt: new Date(now - 3 * MINUTE) },
        { kind: 'alert', channelId: ch.id, status: 'pending', scheduledAt: new Date(now) },
        { kind: 'alert', channelId: ch.id, status: 'sent', scheduledAt: new Date(now - 8 * DAY) },
      ]);
      const before = notices().length;
      expect(await syncEscalations(opsvorn.ctx)).toBe(3);
      expect(await syncEscalations(opsvorn.ctx)).toBe(0);
      await flushDeliveries();
      expect(notices().length).toBe(before);

      const rows = await deliveries(ch.id);
      expect(rows.map((r) => [r.source, r.kind, r.ok, r.error])).toEqual([
        ['escalation', 'monitor', false, 'failed'],
        ['escalation', 'alert', false, 'HTTP 500 from api.pushbullet.com: oops'],
        ['escalation', 'alert', true, null],
      ]);
      expect(rows[0]!.title).toBe('Monitor is down');
      expect(rows[2]!.at).toBe(new Date(now - 5 * MINUTE + 800).toISOString());

      // A third fresh failure crosses the threshold during the sync.
      await opsvorn.ctx.db.insert(notifications).values({ kind: 'alert', channelId: ch.id, status: 'failed', error: 'timeout', scheduledAt: new Date(now - MINUTE) });
      expect(await syncEscalations(opsvorn.ctx)).toBe(1);
      await flushDeliveries();
      expect(notices().length).toBe(before + 1);
      expect(notices().at(-1)!.json.title).toBe('Notification channel "Escalations" is failing');

      // Old failures (a backfill) never notify.
      const old = await createChannel('Backfill', 'pushbullet', { ...fx.pushbullet, apiUrl: fake.url });
      await opsvorn.ctx.db.insert(notifications).values(
        [3, 2.5, 2].map((h) => ({ kind: 'alert', channelId: old.id, status: 'failed', error: 'old', scheduledAt: new Date(now - h * 60 * MINUTE) })),
      );
      expect(await syncEscalations(opsvorn.ctx)).toBe(3);
      await flushDeliveries();
      expect(notices().length).toBe(before + 1);
      expect((await healthOf(old.id)).status).toBe('failing');
    });
  });

  it('pages through the delivery log newest first, including rows copied in late', async () => {
    const ch = await createChannel('Log', 'pushbullet', { ...fx.pushbullet, apiUrl: fake.url });
    const base = Date.now() - 60 * MINUTE;
    for (let i = 0; i < 6; i++) {
      recordDelivery(opsvorn.ctx, { channelId: ch.id, source: 'notice', kind: 'notice', title: `#${i}`, ok: i !== 0 && i !== 4, error: 'nope', latencyMs: 10 * i, at: new Date(base + i * MINUTE) });
    }
    await flushDeliveries();
    // An escalation outcome copied after the fact sorts by when it happened.
    recordDelivery(opsvorn.ctx, { channelId: ch.id, source: 'escalation', kind: 'alert', title: 'late', ok: false, error: 'late failure', at: new Date(base + 2.5 * MINUTE) });
    await flushDeliveries();

    const titles = (rows: Json[]) => rows.map((r) => r.title);
    const all = await deliveries(ch.id);
    expect(titles(all)).toEqual(['#5', '#4', '#3', 'late', '#2', '#1', '#0']);
    const page1 = await deliveries(ch.id, '?limit=3');
    expect(titles(page1)).toEqual(['#5', '#4', '#3']);
    const page2 = await deliveries(ch.id, `?limit=3&before=${page1.at(-1)!.id}`);
    expect(titles(page2)).toEqual(['late', '#2', '#1']);
    const page3 = await deliveries(ch.id, `?limit=3&before=${page2.at(-1)!.id}`);
    expect(titles(page3)).toEqual(['#0']);
    expect(titles(await deliveries(ch.id, '?failed=1'))).toEqual(['#4', 'late', '#0']);
    expect(all[1]).toMatchObject({ ok: false, error: 'nope', latencyMs: 40, source: 'notice' });
    expect(all[0]).toMatchObject({ ok: true, error: null });
    expect((await raw('GET', `/notify/channels/${ch.id}/deliveries?limit=0`)).statusCode).toBe(400);

    // The late failure is older than the last success, so the channel is degraded, not failing.
    const h = await healthOf(ch.id);
    expect(h).toMatchObject({ status: 'degraded', consecutiveFailures: 0, last24h: { sent: 4, failed: 3 } });
    expect(h.lastError).toBe('nope');
  });

  it('reports idle and healthy channels', async () => {
    const idle = await createChannel('Quiet', 'pushbullet', { ...fx.pushbullet, apiUrl: fake.url });
    const good = await createChannel('Good', 'pushbullet', { ...fx.pushbullet, apiUrl: fake.url });
    fake.handle(() => ({ json: { active: true } }));
    await notifyChannels(opsvorn.ctx, [good.id], notice());
    await flushDeliveries();
    fake.handle(() => undefined);
    const health = await api('GET', '/notify/health', undefined, viewer);
    expect(health.threshold).toBe(HEALTH_DEFAULTS.failureThreshold);
    expect(health.channels.find((c: Json) => c.channelId === idle.id)).toMatchObject({
      status: 'idle',
      consecutiveFailures: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null,
      last7d: { sent: 0, failed: 0, successRate: null },
      avgLatencyMs: null,
    });
    expect(health.channels.find((c: Json) => c.channelId === good.id)).toMatchObject({ status: 'healthy', last24h: { sent: 1, failed: 0, successRate: 1 } });
  });

  it('prunes deliveries past the retention window', async () => {
    const ch = await createChannel('Old', 'pushbullet', { ...fx.pushbullet, apiUrl: fake.url });
    const now = new Date();
    for (const age of [40, 20, 10, 0]) {
      recordDelivery(opsvorn.ctx, { channelId: ch.id, source: 'notice', kind: 'notice', title: `${age}d`, ok: true, at: new Date(now.getTime() - age * DAY) });
    }
    await flushDeliveries();
    expect(await pruneDeliveries(opsvorn.ctx, now)).toBe(1);
    await api('PUT', '/notify/settings', { retentionDays: 7 });
    expect(await pruneDeliveries(opsvorn.ctx, now)).toBe(2);
    expect((await deliveries(ch.id)).map((r) => r.title)).toEqual(['0d']);
    await api('PUT', '/notify/settings', HEALTH_DEFAULTS);
  });
});
