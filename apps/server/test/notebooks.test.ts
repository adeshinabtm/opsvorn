import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { alerts, notebookReports } from '../src/db/schema';
import { DARK_THEME, markdownHtml, notebookHtml } from '../src/notebooks/html';
import { notebookMarkdown } from '../src/notebooks/markdown';
import { liveFor } from '../src/notebooks/live';
import { nextReportRun, runDueReports } from '../src/notebooks/report';
import { createShare } from '../src/notebooks/share';
import { fitSnapshot } from '../src/notebooks/snapshot';
import type { LogEntry } from '../src/shared/logs';
import type {
  CellRenderResponse,
  Notebook,
  NotebookAlert,
  NotebookComment,
  NotebookLiveEvent,
  NotebookShareCreated,
  NotebookSummary,
  NotebookTemplateInfo,
  NotebookVersion,
  NotebookVersionSummary,
} from '../src/shared/notebooks';
import { parseMarkdown } from '../src/shared/notebooks';
import { writeMetrics } from '../src/telemetry/metrics/store';
import { setTelemetryQueryOverride } from '../src/telemetry/query';

let opsvorn: Opsvorn;
let owner: string;
let ownerId: string;
let rita: string;
let viewer: string;
let serviceId: string;
const now = Date.now();

const hooks: Array<Record<string, unknown>> = [];
let hookServer: http.Server;
let hookUrl: string;
const mails: string[] = [];
let smtpServer: net.Server;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = (method: Method, url: string, cookie: string | null, body?: unknown) =>
  opsvorn.app.inject({ method, url: url.startsWith('/shared/') ? url : `/api/v1${url}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

async function ok<T>(method: Method, url: string, body?: unknown, cookie = owner): Promise<T> {
  const res = await call(method, url, cookie, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return res.json() as T;
}

async function errorOf(method: Method, url: string, body: unknown, status = 400, cookie = owner): Promise<string> {
  const res = await call(method, url, cookie, body);
  expect(res.statusCode, res.body).toBe(status);
  return (res.json() as { error: string }).error;
}

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

const nbBody = (extra: Record<string, unknown> = {}) => ({
  title: 'Checkout CPU investigation',
  tags: ['checkout', 'cpu'],
  time: { preset: '1h' },
  variables: [{ name: 'env', tag: 'env', source: 'metrics', metric: 'system.cpu.user', default: 'prod' }],
  cells: [
    { id: 'intro', type: 'markdown', title: '', options: { text: '## Hypothesis\nCPU on **$env** is saturated.' } },
    { id: 'cpu', type: 'timeseries', title: 'CPU on $env', options: { queries: [{ name: 'a', source: 'metrics', query: 'avg:system.cpu.user{env:$env} by {host}' }] } },
    { id: 'peak', type: 'query_value', title: 'Peak CPU', options: { queries: [{ name: 'a', source: 'metrics', query: 'max:system.cpu.user{env:$env}' }], reducer: 'max' } },
  ],
  ...extra,
});

/** A tiny SMTP server that keeps every message it is given. */
function fakeSmtp(): net.Server {
  return net.createServer((socket) => {
    let data = false;
    let buf = '';
    let message = '';
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') {
            data = false;
            mails.push(message);
            message = '';
            socket.write('250 queued\r\n');
          } else message += `${line}\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') socket.write('250 fake\r\n');
        else if (cmd === 'DATA') {
          data = true;
          socket.write('354 go ahead\r\n');
        } else if (cmd === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => undefined);
  });
}

beforeAll(async () => {
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hooks.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;
  smtpServer = fakeSmtp();
  await new Promise<void>((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));

  opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(setup.statusCode).toBe(200);
  owner = cookieOf(setup);
  ownerId = (setup.json() as { user: { id: string } }).user.id;
  for (const [name, role] of [['Rita', 'responder'], ['Vic', 'viewer']] as const) {
    const email = `${name.toLowerCase()}@example.com`;
    await ok('POST', '/users', { name, email, password: `${name.toLowerCase()}-password`, role });
    const cookie = cookieOf(await call('POST', '/auth/login', null, { email, password: `${name.toLowerCase()}-password` }));
    if (role === 'responder') rita = cookie;
    else viewer = cookie;
  }
  serviceId = (await ok<{ id: string }>('POST', '/services', { name: 'Checkout' })).id;
  await ok('PUT', '/settings', { smtp: { host: '127.0.0.1', port: (smtpServer.address() as AddressInfo).port, secure: false, from: 'opsvorn@example.com' } });

  const samples = [];
  for (let i = 0; i < 20; i++) {
    for (const [host, env, value] of [['web-1', 'prod', 40 + i], ['web-2', 'prod', 30], ['stage-1', 'staging', 5]] as const) {
      samples.push({ name: 'system.cpu.user', kind: 'gauge' as const, timestamp: now - i * 60_000, value, tags: { env }, host, unit: 'percent' });
    }
  }
  expect((await writeMetrics(opsvorn.ctx, samples)).rejected).toBe(0);
}, 60_000);

afterAll(async () => {
  setTelemetryQueryOverride(null);
  await opsvorn?.close();
  hookServer?.closeAllConnections();
  await new Promise((resolve) => hookServer?.close(resolve));
  await new Promise((resolve) => smtpServer?.close(resolve));
});

describe('notebooks', () => {
  it('creates, lists and reads notebooks; viewers read but do not write', async () => {
    const nb = await ok<Notebook>('POST', '/notebooks', nbBody());
    expect(nb.version).toBe(1);
    expect(nb.cells.map((c) => c.id)).toEqual(['intro', 'cpu', 'peak']);
    expect(nb.owner?.name).toBe('Olive Owner');

    const found = await ok<NotebookSummary[]>('GET', '/notebooks?q=cpu%20investigation');
    expect(found.map((n) => n.id)).toContain(nb.id);
    expect(found.find((n) => n.id === nb.id)?.cellCount).toBe(3);
    expect(await ok('GET', '/notebooks/tags')).toEqual(expect.arrayContaining([{ tag: 'checkout', count: 1 }]));

    expect((await call('GET', `/notebooks/${nb.id}`, viewer)).statusCode).toBe(200);
    expect((await call('POST', '/notebooks', viewer, nbBody())).statusCode).toBe(403);
    expect((await call('PUT', `/notebooks/${nb.id}`, viewer, { ...nbBody(), updatedAt: nb.updatedAt })).statusCode).toBe(403);
    const recent = await ok<NotebookSummary[]>('GET', '/notebooks?view=recent', undefined, viewer);
    expect(recent[0]?.id).toBe(nb.id);

    await ok('PUT', `/notebooks/${nb.id}/favorite`, { favorite: true }, viewer);
    expect((await ok<NotebookSummary[]>('GET', '/notebooks?view=favorites', undefined, viewer)).map((n) => n.id)).toEqual([nb.id]);
    expect(await ok<NotebookSummary[]>('GET', '/notebooks?view=favorites')).toEqual([]);

    expect(await errorOf('POST', '/notebooks', nbBody({ cells: [{ type: 'sparkle', title: 'Broken' }] }))).toMatch(/^Cell 1 "Broken": unknown cell type/);
    expect(await errorOf('POST', '/notebooks', nbBody({ cells: [{ id: 'a', type: 'markdown', options: { text: '' } }, { id: 'a', type: 'markdown', options: { text: '' } }] }))).toMatch(/duplicate cell id/);
  });

  it('saves with optimistic concurrency, folds autosaves into one version and restores old versions', async () => {
    const nb = await ok<Notebook>('POST', '/notebooks', nbBody({ title: 'Versions' }));
    const more = [...nb.cells, { id: 'more', type: 'markdown', title: '', options: { text: 'More' } }];
    const v2 = await ok<Notebook>('PUT', `/notebooks/${nb.id}`, { ...nbBody({ title: 'Versions' }), cells: more, updatedAt: nb.updatedAt });
    expect(v2.version).toBe(2);
    const v2b = await ok<Notebook>('PUT', `/notebooks/${nb.id}`, {
      ...nbBody({ title: 'Versions' }),
      cells: more.map((c) => (c.id === 'more' ? { ...c, options: { text: 'More text' } } : c)),
      updatedAt: v2.updatedAt,
    });
    expect(v2b.version).toBe(2);

    const stale = await call('PUT', `/notebooks/${nb.id}`, owner, { ...nbBody({ title: 'Mine' }), updatedAt: nb.updatedAt });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { notebook: Notebook }).notebook.version).toBe(2);

    const events: NotebookLiveEvent[] = [];
    const unsubscribe = liveFor(opsvorn.ctx).subscribe(nb.id, (e) => events.push(e));
    const v3 = await ok<Notebook>('PUT', `/notebooks/${nb.id}`, { ...nbBody({ title: 'Versions by Rita' }), cells: v2b.cells, updatedAt: v2b.updatedAt, sessionId: 'rita-tab-1' }, rita);
    unsubscribe();
    expect(v3.version).toBe(3);
    expect(events).toEqual([{ type: 'saved', version: 3, updatedAt: v3.updatedAt, by: expect.objectContaining({ name: 'Rita' }), sessionId: 'rita-tab-1' }]);
    // What comes back from the database has its keys in another order: saving it again changes nothing.
    const same = await ok<Notebook>('PUT', `/notebooks/${nb.id}`, { ...nbBody({ title: 'Versions by Rita' }), cells: v3.cells, variables: v3.variables, updatedAt: v3.updatedAt });
    expect(same).toMatchObject({ version: 3, updatedAt: v3.updatedAt });

    const versions = await ok<NotebookVersionSummary[]>('GET', `/notebooks/${nb.id}/versions`);
    expect(versions.map((v) => [v.version, v.author?.name])).toEqual([
      [3, 'Rita'],
      [2, 'Olive Owner'],
      [1, 'Olive Owner'],
    ]);
    expect(versions.slice(0, 2).map((v) => v.summary)).toEqual(['Renamed', 'Added 1 cell']);
    const first = await ok<NotebookVersion>('GET', `/notebooks/${nb.id}/versions/1`);
    expect(first.content.cells.map((c) => c.id)).toEqual(['intro', 'cpu', 'peak']);

    const restored = await ok<Notebook>('POST', `/notebooks/${nb.id}/versions/1/restore`);
    expect(restored).toMatchObject({ version: 4, title: 'Versions' });
    expect(restored.cells).toHaveLength(3);
    expect((await ok<NotebookVersionSummary[]>('GET', `/notebooks/${nb.id}/versions`))[0]).toMatchObject({ version: 4, summary: 'Restored version 1' });
    expect((await call('GET', `/notebooks/${nb.id}/versions/99`, owner)).statusCode).toBe(404);
  });

  it('renders cells on demand and snapshots them into the notebook', async () => {
    const nb = await ok<Notebook>('POST', '/notebooks', nbBody({ title: 'Snapshots' }));
    const peak = await ok<CellRenderResponse>('POST', '/notebooks/render', { cell: nb.cells[2], time: nb.time, variables: nb.variables }, viewer);
    expect(peak.data.kind).toBe('query');
    const series = peak.data.kind === 'query' ? peak.data.response.series : [];
    expect(Math.max(...series.flatMap((s) => s.points.map((p) => p[1] ?? 0)))).toBe(59);
    const staging = await ok<CellRenderResponse>('POST', '/notebooks/render', { cell: nb.cells[2], time: nb.time, variables: nb.variables, values: { env: 'staging' } });
    expect(staging.data.kind === 'query' && staging.data.response.series[0]?.points.some((p) => p[1] === 5)).toBe(true);

    const res = await ok<{ notebook: Notebook; taken: string[]; skipped: unknown[] }>('POST', `/notebooks/${nb.id}/snapshot`, { cellIds: ['cpu', 'peak'], updatedAt: nb.updatedAt });
    expect(res.taken.sort()).toEqual(['cpu', 'peak']);
    const cpu = res.notebook.cells.find((c) => c.id === 'cpu')!;
    expect(cpu.snapshot).toMatchObject({ takenBy: 'Olive Owner', data: { kind: 'query' } });
    expect(res.notebook.version).toBe(2);
    expect((await ok<NotebookVersionSummary[]>('GET', `/notebooks/${nb.id}/versions`))[0]!.summary).toBe('Snapshot of 2 cells');
    expect((await ok<Notebook>('GET', `/notebooks/${nb.id}`)).cells.find((c) => c.id === 'peak')?.snapshot?.data.kind).toBe('query');

    expect((await call('POST', `/notebooks/${nb.id}/snapshot`, owner, { cellIds: ['intro'] })).statusCode).toBe(400);
    expect((await call('POST', `/notebooks/${nb.id}/snapshot`, owner, { updatedAt: nb.updatedAt })).statusCode).toBe(409);
    expect((await call('POST', `/notebooks/${nb.id}/snapshot`, viewer, {})).statusCode).toBe(403);
  });

  it('trims oversized snapshots to fit', () => {
    const logs: LogEntry[] = Array.from({ length: 500 }, (_, i) => ({
      id: String(i),
      timestamp: new Date(now).toISOString(),
      status: 'info',
      service: 'web',
      host: null,
      source: null,
      env: null,
      message: 'x'.repeat(2000),
      attributes: { i },
      tags: {},
      traceId: null,
      spanId: null,
      fingerprint: null,
    }));
    const fitted = fitSnapshot({ kind: 'logs', logs }, 100_000);
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(100_000);
    expect(fitted.kind === 'logs' && fitted.logs.length).toBeGreaterThan(10);
  });

  it('creates notebooks from templates, alerts and incidents', async () => {
    const templates = await ok<NotebookTemplateInfo[]>('GET', '/notebooks/templates', undefined, viewer);
    expect(templates.filter((t) => t.builtin).map((t) => t.id)).toEqual(['postmortem', 'investigation', 'weekly_service_review', 'capacity_review']);

    expect(await errorOf('POST', '/notebooks/from-template', { template: 'investigation' })).toMatch(/needs a service/);
    const inv = await ok<Notebook>('POST', '/notebooks/from-template', { template: 'investigation', serviceId, title: 'Why is checkout slow?' });
    expect(inv).toMatchObject({ title: 'Why is checkout slow?', links: { service: { id: serviceId, name: 'Checkout' } } });
    expect(inv.cells.length).toBeGreaterThan(3);

    const saved = await ok<Notebook>('POST', `/notebooks/${inv.id}/template`, { title: 'Checkout triage', description: 'Start here when checkout pages' });
    expect(saved.isTemplate).toBe(true);
    const listed = await ok<NotebookTemplateInfo[]>('GET', '/notebooks/templates');
    expect(listed.find((t) => t.id === saved.id)).toMatchObject({ name: 'Checkout triage', builtin: false, description: 'Start here when checkout pages' });
    const fromSaved = await ok<Notebook>('POST', '/notebooks/from-template', { template: saved.id });
    expect(fromSaved.isTemplate).toBe(false);
    expect(fromSaved.cells.map((c) => c.type)).toEqual(saved.cells.map((c) => c.type));
    expect(fromSaved.cells[0]!.id).not.toBe(saved.cells[0]!.id);
    expect((await ok<NotebookSummary[]>('GET', '/notebooks')).some((n) => n.id === saved.id)).toBe(false);

    const alert = await ok<{ id: number }>('POST', '/alerts', { serviceId, summary: 'Checkout p99 above 2s', dedupKey: 'p99' }, rita);
    await opsvorn.ctx.db.update(alerts).set({ meta: { group: { env: 'prod', service: 'checkout-api' } } }).where(eq(alerts.id, alert.id));
    const fromAlert = await ok<Notebook>('POST', `/notebooks/from-alert/${alert.id}`, undefined, rita);
    expect(fromAlert.variables.find((v) => v.name === 'service')?.default).toBe('checkout-api');
    expect(fromAlert.links).toMatchObject({ alert: { id: alert.id, summary: 'Checkout p99 above 2s' }, service: { id: serviceId } });
    expect(fromAlert.cells.length).toBeGreaterThan(1);
    const detail = await ok<{ logs: Array<{ event: string; message: string; meta: Record<string, unknown> }> }>('GET', `/alerts/${alert.id}`);
    expect(detail.logs.find((l) => l.message.startsWith('Notebook created'))?.meta).toMatchObject({ notebookId: fromAlert.id });
    expect((await ok<NotebookSummary[]>('GET', `/notebooks?alertId=${alert.id}`)).map((n) => n.id)).toEqual([fromAlert.id]);

    const inc = await ok<{ id: string; key: string }>('POST', '/incidents', { title: 'Checkout errors', severity: 'SEV-2', serviceIds: [serviceId] }, rita);
    const pm = await ok<Notebook>('POST', `/notebooks/from-incident/${inc.key}`, undefined, rita);
    expect(pm.links.incident).toMatchObject({ id: inc.id, key: inc.key });
    expect(pm.title).toContain(inc.key);
    const timeline = await ok<Array<{ type: string; meta: Record<string, unknown> }>>('GET', `/incidents/${inc.id}/timeline`);
    expect(timeline.find((e) => e.type === 'link' && e.meta.url === `/notebooks/${pm.id}`)).toBeTruthy();
    expect((await ok<NotebookSummary[]>('GET', `/notebooks?incidentId=${inc.id}`)).map((n) => n.id)).toEqual([pm.id]);
    expect((await call('POST', '/notebooks/from-incident/INC-999', rita)).statusCode).toBe(404);
  });

  it('serves read-only share links, live and frozen, until they expire or are revoked', async () => {
    const nb = await ok<Notebook>('POST', '/notebooks', nbBody({ title: 'Shared <CPU>' }));
    const live = await ok<NotebookShareCreated>('POST', `/notebooks/${nb.id}/shares`, { expiresIn: '1d' });
    expect(live.url).toMatch(/^http:\/\/opsvorn\.test\/shared\/notebooks\/.+/);
    const page = await call('GET', new URL(live.url).pathname, null);
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.headers['x-robots-tag']).toContain('noindex');
    expect(page.body).toContain('Shared &lt;CPU&gt;');
    expect(page.body).not.toContain('<script');
    expect(page.body).toContain('<svg');
    expect(page.body).toContain('Peak CPU');

    const frozen = await ok<NotebookShareCreated>('POST', `/notebooks/${nb.id}/shares`, { expiresIn: '7d', frozen: true, values: { env: 'staging' } });
    expect(frozen.frozen).toBe(true);
    const frozenPage = await call('GET', new URL(frozen.url).pathname, null);
    expect(frozenPage.statusCode).toBe(200);
    expect(frozenPage.body).toContain('Read-only snapshot');

    const viewsOf = async () => (await ok<Array<{ id: string; views: number }>>('GET', `/notebooks/${nb.id}/shares`)).map((s) => [s.id, s.views]);
    for (let i = 0; i < 100 && !(await viewsOf()).every(([, v]) => v === 1); i++) await new Promise((r) => setTimeout(r, 20));
    expect(Object.fromEntries(await viewsOf())).toEqual({ [live.id]: 1, [frozen.id]: 1 });

    await ok('DELETE', `/notebooks/${nb.id}/shares/${live.id}`);
    const revoked = await call('GET', new URL(live.url).pathname, null);
    expect(revoked.statusCode).toBe(404);
    expect(revoked.body).toContain('no longer available');

    const old = await createShare(opsvorn.ctx, nb.id, { expiresIn: '1h', createdById: ownerId, now: now - 2 * 3_600_000 });
    expect((await call('GET', new URL(old.url).pathname, null)).statusCode).toBe(404);
    expect((await call('GET', '/shared/notebooks/not-a-token', null)).statusCode).toBe(404);
    expect((await call('POST', `/notebooks/${nb.id}/shares`, viewer, { expiresIn: '1d' })).statusCode).toBe(403);
  });

  it('threads comments on cells and notifies people who are mentioned', async () => {
    await ok('POST', `/users/${ownerId}/contact-methods`, { name: 'Hook', type: 'webhook', config: { url: hookUrl } });
    const nb = await ok<Notebook>('POST', '/notebooks', nbBody({ title: 'Comments' }));
    const events: NotebookLiveEvent[] = [];
    const unsubscribe = liveFor(opsvorn.ctx).subscribe(nb.id, (e) => events.push(e));

    const first = await ok<NotebookComment>('POST', `/notebooks/${nb.id}/comments`, { cellId: 'cpu', body: '@Olive this spike lines up with the deploy', mentions: [ownerId] }, viewer);
    expect(first).toMatchObject({ cellId: 'cpu', parentId: null, author: { name: 'Vic' }, mentions: [{ id: ownerId }] });
    await until(() => hooks.length > 0);
    expect(JSON.stringify(hooks[0])).toContain('mentioned you in');
    expect(JSON.stringify(hooks[0])).toContain(`/notebooks/${nb.id}`);
    expect((await ok<Array<{ commentId: string }>>('GET', '/notebooks/mentions')).map((m) => m.commentId)).toContain(first.id);

    const reply = await ok<NotebookComment>('POST', `/notebooks/${nb.id}/comments`, { parentId: first.id, body: 'Rolling back now' }, rita);
    expect(reply).toMatchObject({ cellId: 'cpu', parentId: first.id });
    expect(await errorOf('POST', `/notebooks/${nb.id}/comments`, { parentId: reply.id, body: 'nested' })).toMatch(/first comment of a thread/);
    expect(await errorOf('POST', `/notebooks/${nb.id}/comments`, { cellId: 'nope', body: 'hi' })).toMatch(/not in the notebook/);
    expect((await ok<Notebook>('GET', `/notebooks/${nb.id}`)).openComments).toEqual({ cpu: 1 });

    const resolved = await ok<NotebookComment>('PATCH', `/notebooks/${nb.id}/comments/${first.id}`, { resolved: true }, rita);
    expect(resolved.resolvedBy?.name).toBe('Rita');
    expect((await ok<Notebook>('GET', `/notebooks/${nb.id}`)).openComments).toEqual({});
    expect((await call('PATCH', `/notebooks/${nb.id}/comments/${reply.id}`, viewer, { body: 'edited by someone else' })).statusCode).toBe(403);
    await ok('DELETE', `/notebooks/${nb.id}/comments/${reply.id}`, undefined, rita);
    expect((await ok<NotebookComment[]>('GET', `/notebooks/${nb.id}/comments`)).map((c) => c.id)).toEqual([first.id]);
    unsubscribe();
    expect(events.filter((e) => e.type === 'comments')).toHaveLength(4);
  });

  it('tracks presence and per-cell edit locks', async () => {
    const nb = await ok<Notebook>('POST', '/notebooks', nbBody({ title: 'Presence' }));
    const a = await ok<{ users: Array<{ name: string }>; locks: Array<{ cellId: string; name: string }>; conflict: unknown }>(
      'POST',
      `/notebooks/${nb.id}/presence`,
      { sessionId: 'owner-tab-1', cellId: 'cpu', editing: true },
    );
    expect(a.locks).toMatchObject([{ cellId: 'cpu', name: 'Olive Owner' }]);
    const b = await ok<{ conflict: { name: string } | null }>('POST', `/notebooks/${nb.id}/presence`, { sessionId: 'rita-tab-1', cellId: 'cpu', editing: true }, rita);
    expect(b.conflict).toMatchObject({ name: 'Olive Owner' });
    const v = await ok<{ users: unknown[]; locks: unknown[] }>('POST', `/notebooks/${nb.id}/presence`, { sessionId: 'vic-tab-1', cellId: 'peak', editing: true }, viewer);
    expect(v.users).toHaveLength(3);
    expect(v.locks).toHaveLength(1);
    await ok('DELETE', `/notebooks/${nb.id}/presence/owner-tab-1`);
    expect(liveFor(opsvorn.ctx).state(nb.id).locks).toEqual([]);
  });

  it('exports JSON and Markdown and imports notebooks', async () => {
    const nb = await ok<Notebook>('POST', '/notebooks', nbBody({ title: 'Export me' }));
    const json = await call('GET', `/notebooks/${nb.id}/export?format=json`, viewer);
    expect(json.headers['content-disposition']).toBe('attachment; filename="export-me.json"');
    const doc = json.json() as { opsvorn: string; notebook: { cells: Array<{ id: string }> } };
    expect(doc.opsvorn).toBe('notebook');
    const imported = await ok<Notebook>('POST', '/notebooks/import', doc);
    expect(imported.title).toBe('Export me');
    expect(imported.cells.map((c) => c.type)).toEqual(['markdown', 'timeseries', 'query_value']);
    expect(imported.cells.map((c) => c.id)).not.toEqual(doc.notebook.cells.map((c) => c.id));

    const md = await call('GET', `/notebooks/${nb.id}/export?format=markdown&values=${encodeURIComponent('{"env":"staging"}')}`, owner);
    expect(md.statusCode).toBe(200);
    expect(md.headers['content-type']).toContain('text/markdown');
    expect(md.body).toMatch(/^# Export me/);
    expect(md.body).toContain('CPU on **staging** is saturated.');
    expect(md.body).toContain('### CPU on staging');
    expect(md.body).toContain('![CPU on staging](data:image/svg+xml;base64,');
    expect(md.body).toContain('**5');
    expect(await errorOf('GET', `/notebooks/${nb.id}/export?format=markdown&values=nope`, undefined)).toMatch(/values/);
  });

  it('escapes table cells in Markdown', () => {
    const md = notebookMarkdown(
      {
        title: 'T',
        tags: [],
        time: { preset: '1h' },
        variables: [],
        cells: [{ id: 'l', type: 'log_stream', title: 'Logs', options: { query: '', columns: [], limit: 5 } }],
      },
      new Map([['l', { from: now - 1000, to: now, data: { kind: 'logs', logs: [{ id: '1', timestamp: now, status: 'error', message: 'a | b\nc <script>', service: 'web' } as unknown as LogEntry] } }]]),
      { zone: 'UTC', now, baseUrl: 'http://opsvorn.test' },
    );
    expect(md).toContain('a \\| b c &lt;script>');
  });

  it('renders empty task items as checkboxes and drops blank table headers', () => {
    expect(parseMarkdown('- [ ]\n- [x] done')).toEqual([
      {
        t: 'list',
        ordered: false,
        start: 1,
        items: [
          { checked: false, blocks: [] },
          { checked: true, blocks: [{ t: 'paragraph', text: 'done' }] },
        ],
      },
    ]);
    const html = markdownHtml('| | |\n|---|---|\n| **Severity** | SEV-2 |', { theme: DARK_THEME, baseUrl: 'http://opsvorn.test' });
    expect(html).not.toContain('<thead>');
    expect(html).toContain('<td><strong>Severity</strong></td>');
  });

  it('reports all merged alert events, including the original, in shared and emailed notebooks', () => {
    const render = (dedupCount: number) => {
      const alert: NotebookAlert = {
        id: 42, summary: 'Checkout errors', severity: 'warning', status: 'triggered', source: 'generic',
        serviceId: 'checkout', serviceName: 'Checkout', monitorId: null, monitorName: null,
        createdAt: new Date(now).toISOString(), details: '', acknowledgedAt: null, acknowledgedBy: null,
        resolvedAt: null, resolvedBy: null, dedupCount, logs: [],
      };
      return notebookHtml(
        { title: 'Alert', tags: [], time: { preset: '1h' }, variables: [], cells: [{ id: 'a', type: 'alert', title: 'Alert', options: { alertId: 42 } }] },
        new Map<string, CellRenderResponse>([['a', { from: now - 1000, to: now, data: { kind: 'alert', alert } }]]),
        { theme: DARK_THEME, zone: 'UTC', now, baseUrl: 'http://opsvorn.test' },
      );
    };
    expect(render(0)).not.toContain('Events merged');
    expect(render(1)).toContain('<th>Events merged</th><td>2</td>');
    expect(render(4)).toContain('<th>Events merged</th><td>5</td>');
  });

  it('schedules weekly reports and emails a frozen copy', async () => {
    const monday9 = nextReportRun({ weekday: 1, hour: 9, timezone: 'America/New_York' }, Date.parse('2026-03-06T12:00:00Z'));
    expect(monday9.toISOString()).toBe('2026-03-09T13:00:00.000Z');
    expect(nextReportRun({ weekday: 1, hour: 9, timezone: 'UTC' }, Date.parse('2026-03-09T09:00:00Z')).toISOString()).toBe('2026-03-16T09:00:00.000Z');

    const nb = await ok<Notebook>('POST', '/notebooks', nbBody({ title: 'Weekly CPU' }));
    expect(await ok('GET', `/notebooks/${nb.id}/report`)).toEqual({ report: null });
    expect(await errorOf('PUT', `/notebooks/${nb.id}/report`, { weekday: 1, hour: 9, timezone: 'UTC', recipients: ['not-an-email'] })).toMatch(/email/i);
    expect(await errorOf('PUT', `/notebooks/${nb.id}/report`, { weekday: 1, hour: 9, timezone: 'Mars/Base' })).toMatch(/time zone/i);
    const { report } = await ok<{ report: { enabled: boolean; nextRunAt: string | null; recipients: string[] } }>('PUT', `/notebooks/${nb.id}/report`, {
      weekday: 1,
      hour: 9,
      timezone: 'Europe/Berlin',
      recipients: ['Team@Example.com'],
    });
    expect(report).toMatchObject({ enabled: true, recipients: ['team@example.com'] });
    expect(new Date(report.nextRunAt!).getTime()).toBeGreaterThan(Date.now());

    // The subject has a middle dot, so it is MIME-encoded; only reports go to this address.
    const reports = () => mails.filter((m) => /^To: team@example\.com/m.test(m));
    const sent = await ok<{ url: string; emailed: number; error: string | null }>('POST', `/notebooks/${nb.id}/report/send`);
    expect(sent).toMatchObject({ emailed: 1, error: null });
    await until(() => reports().length > 0);
    expect(reports()[0]).toContain('Weekly_CPU');
    const shared = await call('GET', new URL(sent.url).pathname, null);
    expect(shared.statusCode).toBe(200);
    expect(shared.body).toContain('Weekly CPU');

    await opsvorn.ctx.db.update(notebookReports).set({ nextRunAt: new Date(Date.now() - 1000) }).where(eq(notebookReports.notebookId, nb.id));
    expect(await runDueReports(opsvorn.ctx)).toBe(1);
    expect(await runDueReports(opsvorn.ctx)).toBe(0);
    await until(() => reports().length > 1);
    const [row] = await opsvorn.ctx.db.select().from(notebookReports).where(eq(notebookReports.notebookId, nb.id));
    expect(row!.lastError).toBeNull();
    expect(row!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    await ok('DELETE', `/notebooks/${nb.id}/report`);
    expect(await ok('GET', `/notebooks/${nb.id}/report`)).toEqual({ report: null });
  });

  it('links, clones and deletes notebooks', async () => {
    const nb = await ok<Notebook>('POST', '/notebooks', nbBody({ title: 'Linked' }));
    const linked = await ok<Notebook>('PATCH', `/notebooks/${nb.id}/links`, { serviceId });
    expect(linked.links.service?.name).toBe('Checkout');
    expect(await errorOf('PATCH', `/notebooks/${nb.id}/links`, { serviceId: '00000000-0000-4000-8000-000000000000' })).toBe('Unknown service');
    const copy = await ok<Notebook>('POST', `/notebooks/${nb.id}/clone`, undefined, rita);
    expect(copy).toMatchObject({ title: 'Copy of Linked', owner: { name: 'Rita' }, version: 1 });

    const events: NotebookLiveEvent[] = [];
    const unsubscribe = liveFor(opsvorn.ctx).subscribe(nb.id, (e) => events.push(e));
    await ok('DELETE', `/notebooks/${nb.id}`);
    unsubscribe();
    expect(events).toEqual([{ type: 'deleted' }]);
    expect((await call('GET', `/notebooks/${nb.id}`, owner)).statusCode).toBe(404);
    expect((await call('GET', `/notebooks/${copy.id}`, owner)).statusCode).toBe(200);
  });
});
