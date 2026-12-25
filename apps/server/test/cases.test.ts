import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { cases } from '../src/db/schema';
import { casesWorkIdle } from '../src/cases/core';
import { onLinkedResolved } from '../src/cases/rules';
import { checkSlaBreaches } from '../src/cases/sla';
import { incidentWorkIdle } from '../src/engine/incident-core';
import { caseSla, normalizeLabels, parseMentions, ruleMatches, type SlaPolicy } from '../src/shared/cases';

type Json = Record<string, any>;
interface Account {
  id: string;
  email: string;
  cookie: string;
}
interface CallOptions {
  body?: unknown;
  as?: Account;
}

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let admin: Account;
let rita: Account;
let ana: Account;
let viewer: Account;
let service: string;

const MIN = 60_000;
const HOUR = 60 * MIN;

async function idle(): Promise<void> {
  await casesWorkIdle(opsvorn.ctx);
  await incidentWorkIdle(opsvorn.ctx);
  await casesWorkIdle(opsvorn.ctx);
}

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: CallOptions = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') ? url : `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: opts.as ? { cookie: opts.as.cookie } : {},
  });
}

async function ok<T = Json>(method: string, url: string, opts: CallOptions = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json() as T;
}

async function fails(method: string, url: string, opts: CallOptions = {}): Promise<{ status: number; message: string }> {
  const res = await call(method, url, opts);
  return { status: res.statusCode, message: String(res.json<Json>().message ?? res.json<Json>().error ?? '') };
}

async function addUser(name: string, role: 'admin' | 'responder' | 'viewer'): Promise<Account> {
  const email = `${name.toLowerCase()}@example.com`;
  const password = `${name.toLowerCase()}-password`;
  const { user } = await ok('POST', '/users', { as: owner, body: { name, email, role, password } });
  const res = await call('POST', '/auth/login', { body: { email, password } });
  return { id: user.id, email, cookie: cookieOf(res) };
}

const newProject = (body: Json) => ok('POST', '/case-projects', { as: admin, body });
const open = (body: Json, as: Account = rita) => ok('POST', '/cases', { as, body });
const edit = (ref: string, body: Json, as: Account = rita) => ok('PATCH', `/cases/${ref}`, { as, body });
const get = (ref: string, as: Account = rita) => ok('GET', `/cases/${ref}`, { as });
const list = (query: string, as: Account = rita) => ok<{ items: Json[]; total: number }>('GET', `/cases?${query}`, { as });
const keys = (items: Json[]) => items.map((c) => c.key).sort();
const addRule = (project: string, body: Json) => ok<Json[]>('POST', `/case-projects/${project}/rules`, { as: admin, body });
const raiseAlert = (summary: string, dedupKey = summary, severity = 'high') =>
  ok('POST', '/alerts', { as: rita, body: { serviceId: service, summary, dedupKey, severity } });

async function backdate(caseId: string, ms: number): Promise<void> {
  await opsvorn.ctx.db
    .update(cases)
    .set({ createdAt: new Date(Date.now() - ms) })
    .where(eq(cases.id, caseId));
}

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', {
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  expect(res.statusCode).toBe(200);
  owner = { id: res.json().user.id, email: 'owner@example.com', cookie: cookieOf(res) };
  admin = await addUser('Adam', 'admin');
  rita = await addUser('Rita', 'responder');
  ana = await addUser('Ana', 'responder');
  viewer = await addUser('Vic', 'viewer');
  service = (await ok('POST', '/services', { as: owner, body: { name: 'Checkout' } })).id;
});

afterAll(async () => {
  await idle();
  await opsvorn?.close();
});

describe('shared helpers', () => {
  it('runs SLA clocks per priority', () => {
    const policy: SlaPolicy = {
      P1: { responseMins: 15, resolveMins: 60 },
      P2: { responseMins: null, resolveMins: null },
      P3: { responseMins: null, resolveMins: null },
      P4: { responseMins: null, resolveMins: null },
      P5: { responseMins: null, resolveMins: null },
    };
    const created = new Date('2026-01-01T00:00:00Z');
    const at = (mins: number) => created.getTime() + mins * MIN;
    const fresh = caseSla({ createdAt: created, respondedAt: null, closedAt: null, priority: 'P1' }, policy, at(5));
    expect(fresh.response.state).toBe('running');
    expect(fresh.nextDueAt).toBe('2026-01-01T00:15:00.000Z');
    // Under a quarter of the target left.
    expect(caseSla({ createdAt: created, respondedAt: null, closedAt: null, priority: 'P1' }, policy, at(12)).response.state).toBe('at_risk');
    const late = caseSla({ createdAt: created, respondedAt: new Date(at(20)), closedAt: null, priority: 'P1' }, policy, at(30));
    expect(late.response.state).toBe('missed');
    expect(late.resolution.state).toBe('running');
    expect(caseSla({ createdAt: created, respondedAt: null, closedAt: null, priority: 'P1' }, policy, at(90)).overall).toBe('breached');
    // Closing counts as the first response.
    const closed = caseSla({ createdAt: created, respondedAt: null, closedAt: new Date(at(10)), priority: 'P1' }, policy, at(90));
    expect([closed.response.state, closed.resolution.state]).toEqual(['met', 'met']);
    expect(caseSla({ createdAt: created, respondedAt: null, closedAt: null, priority: 'P2' }, policy, at(90)).overall).toBe('none');
  });

  it('normalizes labels and finds mentions', () => {
    expect(normalizeLabels(['Billing', ' billing ', 'Payments API', ''])).toEqual(['billing', 'payments-api']);
    expect(parseMentions('cc @ana and @grace.hopper@example.com, not me@example.com')).toEqual(['ana', 'grace.hopper@example.com']);
  });

  it('matches rule conditions', () => {
    const subject = { priority: 'P2' as const, serviceIds: ['svc-1'], labels: ['db'], text: 'Disk full on db-1', source: 'alert' as const };
    expect(ruleMatches({}, subject)).toBe(true);
    expect(ruleMatches({ priorities: ['P1', 'P2'], serviceIds: ['svc-1'], text: 'DISK' }, subject)).toBe(true);
    expect(ruleMatches({ priorities: ['P1'] }, subject)).toBe(false);
    expect(ruleMatches({ sources: ['manual'] }, subject)).toBe(false);
    // "labeled" rules look at the labels that were just added.
    expect(ruleMatches({ labels: ['db'] }, { ...subject, addedLabels: ['other'] }, 'labeled')).toBe(false);
    expect(ruleMatches({ labels: ['db'] }, { ...subject, addedLabels: ['db'] }, 'labeled')).toBe(true);
  });
});

describe('projects', () => {
  it('lets admins create projects with default statuses and SLAs', async () => {
    expect((await fails('POST', '/case-projects', { as: rita, body: { key: 'OPS', name: 'Operations' } })).status).toBe(403);
    const p = await newProject({ key: 'ops', name: 'Operations', description: 'Follow-ups' });
    expect(p.key).toBe('OPS');
    expect(p.statuses.map((s: Json) => s.key)).toEqual(['open', 'in_progress', 'closed']);
    expect(p.slas.P1).toEqual({ responseMins: 15, resolveMins: 240 });
    expect(p.counts).toEqual({ open: 0, active: 0, done: 0, breached: 0 });
    expect(await fails('POST', '/case-projects', { as: admin, body: { key: 'OPS', name: 'Again' } })).toEqual({
      status: 409,
      message: 'A project with the key OPS already exists',
    });
    expect((await fails('POST', '/case-projects', { as: admin, body: { key: '1X', name: 'Bad' } })).status).toBe(400);
    expect((await ok<Json[]>('GET', '/case-projects', { as: viewer })).map((x) => x.key)).toContain('OPS');
    expect((await ok('GET', '/case-projects/ops', { as: viewer })).name).toBe('Operations');
  });

  it('keeps built-in statuses and refuses to drop statuses in use', async () => {
    const p = await newProject({ key: 'SUP', name: 'Support' });
    const statuses = [...p.statuses.slice(0, 2), { name: 'Waiting on customer', category: 'active', color: 'amber' }, p.statuses[2]];
    const next = await ok('PATCH', '/case-projects/SUP', { as: admin, body: { statuses } });
    expect(next.statuses.map((s: Json) => s.key)).toEqual(['open', 'in_progress', 'waiting_on_customer', 'closed']);

    const dropClosed = next.statuses.filter((s: Json) => s.key !== 'closed');
    expect(await fails('PATCH', '/case-projects/SUP', { as: admin, body: { statuses: dropClosed } })).toEqual({
      status: 400,
      message: 'The built-in status "Closed" can be renamed but not removed',
    });
    // Built-ins keep their category even when renamed.
    const renamed = await ok('PATCH', '/case-projects/SUP', {
      as: admin,
      body: { statuses: next.statuses.map((s: Json) => (s.key === 'closed' ? { ...s, name: 'Done', category: 'open' } : s)) },
    });
    expect(renamed.statuses.find((s: Json) => s.key === 'closed')).toMatchObject({ name: 'Done', category: 'done' });

    const c = await open({ projectId: 'SUP', title: 'Customer cannot log in', status: 'waiting_on_customer' });
    expect(c.category).toBe('active');
    const without = renamed.statuses.filter((s: Json) => s.key !== 'waiting_on_customer');
    expect(await fails('PATCH', '/case-projects/SUP', { as: admin, body: { statuses: without } })).toEqual({
      status: 409,
      message: '1 case still uses "Waiting on customer"; move them to another status first',
    });
    await edit(c.key, { status: 'open' });
    expect((await ok('PATCH', '/case-projects/SUP', { as: admin, body: { statuses: without } })).statuses).toHaveLength(3);
    // A project with cases can only be archived.
    expect((await fails('DELETE', '/case-projects/SUP', { as: admin })).status).toBe(409);
  });

  it('validates SLA targets and archives projects', async () => {
    await newProject({ key: 'ARC', name: 'Archive me' });
    expect(await fails('PATCH', '/case-projects/ARC', { as: admin, body: { slas: { P1: { responseMins: 120, resolveMins: 60 } } } })).toEqual({
      status: 400,
      message: 'P1: the response target is longer than the resolution target',
    });
    const p = await ok('PATCH', '/case-projects/ARC', { as: admin, body: { slas: { P1: { responseMins: 5, resolveMins: 60 } }, archived: true } });
    expect(p.slas.P1).toEqual({ responseMins: 5, resolveMins: 60 });
    expect(p.archived).toBe(true);
    expect((await ok<Json[]>('GET', '/case-projects', { as: rita })).map((x) => x.key)).not.toContain('ARC');
    expect((await ok<Json[]>('GET', '/case-projects?archived=1', { as: rita })).map((x) => x.key)).toContain('ARC');
    expect(await fails('POST', '/cases', { as: rita, body: { projectId: 'ARC', title: 'Nope' } })).toEqual({ status: 400, message: 'ARC is archived' });
    await ok('DELETE', '/case-projects/ARC', { as: admin });
    expect((await fails('GET', '/case-projects/ARC', { as: admin })).status).toBe(404);
  });
});

describe('cases', () => {
  beforeAll(async () => {
    await newProject({ key: 'CS', name: 'Customer success' });
  });

  it('opens cases with sequential keys, watchers and history', async () => {
    expect((await fails('POST', '/cases', { as: viewer, body: { projectId: 'CS', title: 'Nope' } })).status).toBe(403);
    expect(await fails('POST', '/cases', { as: rita, body: { projectId: 'CS', title: '   ' } })).toEqual({ status: 400, message: 'Title is required' });
    const first = await open({ projectId: 'CS', title: 'Refund failed', priority: 'P2', labels: ['Billing', 'billing', 'Payments API'] });
    expect(first).toMatchObject({ key: 'CS-1', status: 'open', category: 'open', priority: 'P2', labels: ['billing', 'payments-api'], watching: true });
    expect(first.source).toEqual({ kind: 'manual' });
    expect(first.watchers.map((u: Json) => u.id)).toEqual([rita.id]);
    expect(first.activity[0]).toMatchObject({ type: 'created', body: 'Rita opened CS-1' });
    expect(first.sla.response.state).toBe('running');
    const second = await open({ projectId: 'CS', title: 'Invoice PDF is blank' });
    expect(second.key).toBe('CS-2');
    expect(second.priority).toBe('P3');
    // Keys are case-insensitive; ids work too.
    expect((await get('cs-2', viewer)).title).toBe('Invoice PDF is blank');
    expect((await get(second.id, viewer)).key).toBe('CS-2');
    expect((await fails('GET', '/cases/CS-99', { as: rita })).status).toBe(404);
  });

  it('updates fields, tracks the response and keeps a history', async () => {
    const c = await open({ projectId: 'CS', title: 'Webhook retries pile up' });
    expect(c.respondedAt).toBeNull();
    expect((await fails('PATCH', `/cases/${c.key}`, { as: viewer, body: { priority: 'P1' } })).status).toBe(403);
    expect((await fails('PATCH', `/cases/${c.key}`, { as: rita, body: { status: 'nope' } })).status).toBe(400);

    const moved = await edit(c.key, { status: 'in_progress', assigneeId: ana.id, priority: 'P1', dueAt: '2030-01-02', addLabels: ['Webhooks'] });
    expect(moved).toMatchObject({ status: 'in_progress', category: 'active', priority: 'P1', labels: ['webhooks'], dueAt: '2030-01-02T00:00:00.000Z' });
    expect(moved.assignee.id).toBe(ana.id);
    expect(moved.respondedAt).not.toBeNull();
    expect(moved.watchers.map((u: Json) => u.id).sort()).toEqual([rita.id, ana.id].sort());
    const types = moved.activity.map((a: Json) => a.type);
    expect(types).toContain('status');
    expect(moved.activity.find((a: Json) => a.type === 'status').body).toBe('Rita changed the status (Open → In progress)');

    const closed = await edit(c.key, { status: 'closed', removeLabels: ['webhooks'] });
    expect(closed.closedAt).not.toBeNull();
    expect(closed.labels).toEqual([]);
    expect(closed.sla.resolution.state).toBe('met');
    const reopened = await edit(c.key, { status: 'open', dueAt: null });
    expect(reopened.closedAt).toBeNull();
    expect(reopened.dueAt).toBeNull();
    // Nothing changed: no new history.
    const again = await edit(c.key, { status: 'open' });
    expect(again.activity.length).toBe(reopened.activity.length);
  });

  it('filters, searches and sorts', async () => {
    await newProject({ key: 'FLT', name: 'Filters' });
    const a = await open({ projectId: 'FLT', title: 'Database failover drill', priority: 'P1', labels: ['db'], assigneeId: ana.id });
    const b = await open({ projectId: 'FLT', title: 'Rotate TLS certificates', priority: 'P3', labels: ['security'] });
    const c = await open({ projectId: 'FLT', title: 'Slow search results', priority: 'P2', labels: ['db', 'search'], team: 'Search' });
    await edit(c.key, { status: 'closed' });

    expect(keys((await list('project=FLT')).items)).toEqual([a.key, b.key, c.key].sort());
    expect(keys((await list('project=FLT&priority=P1,P2')).items)).toEqual([a.key, c.key].sort());
    expect(keys((await list('project=FLT&label=db')).items)).toEqual([a.key, c.key].sort());
    expect(keys((await list('project=FLT&assignee=me', ana)).items)).toEqual([a.key]);
    expect(keys((await list('project=FLT&assignee=none')).items)).toEqual([b.key, c.key].sort());
    expect(keys((await list('project=FLT&category=done')).items)).toEqual([c.key]);
    expect(keys((await list('project=FLT&status=open')).items)).toEqual([a.key, b.key].sort());
    expect(keys((await list('project=FLT&team=Search')).items)).toEqual([c.key]);
    expect(keys((await list('project=FLT&q=tls')).items)).toEqual([b.key]);
    expect(keys((await list(`q=${a.key}`)).items)).toEqual([a.key]);
    expect((await list('project=FLT&sort=priority')).items.map((x) => x.key)).toEqual([a.key, c.key, b.key]);
    const page = await list('project=FLT&limit=1&offset=1&sort=priority');
    expect(page.total).toBe(3);
    expect(page.items.map((x) => x.key)).toEqual([c.key]);
    expect((await fails('GET', '/cases?project=NOPE', { as: rita })).status).toBe(404);

    // P1 responds within 15 minutes: a two hour old untouched P1 is breached, the P3 is not.
    await backdate(a.id, 2 * HOUR);
    await backdate(b.id, 2 * HOUR);
    const breached = await list('project=FLT&sla=breached');
    expect(keys(breached.items)).toEqual([a.key]);
    expect(breached.items[0]!.sla.overall).toBe('breached');
    expect((await list('project=FLT&sort=sla')).items[0]!.key).toBe(a.key);
    expect((await ok('GET', '/case-projects/FLT', { as: rita })).counts).toEqual({ open: 2, active: 0, done: 1, breached: 1 });
  });

  it('exports CSV and reports facets', async () => {
    const res = await call('GET', '/cases/export.csv?project=FLT', { as: viewer });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="cases-\d{4}-\d{2}-\d{2}\.csv"$/);
    const lines = res.body.trim().split(/\r?\n/);
    expect(lines[0]).toMatch(/^Key,Title,Status,Priority,Assignee/);
    expect(lines).toHaveLength(4);
    expect(lines.some((l) => l.startsWith('FLT-1,Database failover drill,Open,P1,Ana'))).toBe(true);
    const facets = await ok('GET', '/cases/facets', { as: viewer });
    expect(facets.labels).toContainEqual({ label: 'db', count: 2 });
    expect(facets.teams).toContain('Search');
  });

  it('bulk edits and deletes', async () => {
    const x = await open({ projectId: 'CS', title: 'Bulk one' });
    const y = await open({ projectId: 'CS', title: 'Bulk two' });
    const res = await ok('POST', '/cases/bulk', { as: rita, body: { ids: [x.key, y.id, 'CS-999'], patch: { priority: 'P4', assigneeId: ana.id } } });
    expect(res.updated).toBe(2);
    expect(res.failed).toEqual([{ id: 'CS-999', ok: false, error: 'Case not found' }]);
    expect((await get(x.key)).priority).toBe('P4');
    expect((await get(y.key)).assignee.id).toBe(ana.id);
    expect((await fails('POST', '/cases/bulk', { as: rita, body: { ids: [x.key], delete: true } })).status).toBe(403);
    expect((await ok('POST', '/cases/bulk', { as: admin, body: { ids: [x.key, y.key], delete: true } })).updated).toBe(2);
    expect((await fails('GET', `/cases/${x.key}`, { as: rita })).status).toBe(404);
  });

  it('comments with mentions, edit rights and first responses', async () => {
    const c = await open({ projectId: 'CS', title: 'Login loop on Safari' });
    const withMention = await ok('POST', `/cases/${c.key}/comments`, { as: rita, body: { body: 'Repro steps attached, @ana can you look?' } });
    const comment = withMention.commentsList[0];
    expect(comment).toMatchObject({ authorName: 'Rita', source: 'opsvorn', mentions: [ana.id] });
    expect(withMention.watchers.map((u: Json) => u.id)).toContain(ana.id);
    // The creator's own comment is not a response.
    expect(withMention.respondedAt).toBeNull();
    const answered = await ok('POST', `/cases/${c.key}/comments`, { as: ana, body: { body: 'On it' } });
    expect(answered.respondedAt).not.toBeNull();

    expect((await fails('PATCH', `/cases/${c.key}/comments/${comment.id}`, { as: ana, body: { body: 'Hijacked' } })).status).toBe(403);
    const edited = await ok('PATCH', `/cases/${c.key}/comments/${comment.id}`, { as: rita, body: { body: 'Repro steps attached' } });
    expect(edited.commentsList[0].body).toBe('Repro steps attached');
    await ok('PATCH', `/cases/${c.key}/comments/${comment.id}`, { as: admin, body: { body: 'Repro steps attached (admin edit)' } });
    expect((await fails('POST', `/cases/${c.key}/comments`, { as: viewer, body: { body: 'Hi' } })).status).toBe(403);
    const left = await ok('DELETE', `/cases/${c.key}/comments/${comment.id}`, { as: rita });
    expect(left.commentsList.map((x: Json) => x.body)).toEqual(['On it']);
    expect((await list(`q=${c.key}`)).items[0]!.comments).toBe(1);
  });

  it('links alerts, incidents, cases and URLs without leaking private incidents', async () => {
    const c = await open({ projectId: 'CS', title: 'Checkout follow-up' });
    const alert = await raiseAlert('Checkout 5xx above 2%');
    const linked = await ok('POST', `/cases/${c.key}/links`, { as: rita, body: { kind: 'alert', ref: alert.id } });
    expect(linked.linksList[0]).toMatchObject({ kind: 'alert', ref: String(alert.id), title: 'Checkout 5xx above 2%', status: 'triggered' });
    expect(await fails('POST', `/cases/${c.key}/links`, { as: rita, body: { kind: 'alert', ref: alert.id } })).toEqual({ status: 400, message: 'Already linked' });
    expect((await fails('POST', `/cases/${c.key}/links`, { as: rita, body: { kind: 'alert', ref: 999999 } })).status).toBe(404);
    expect(await fails('POST', `/cases/${c.key}/links`, { as: rita, body: { kind: 'case', ref: c.key } })).toEqual({ status: 400, message: "A case can't link to itself" });

    const secret = await ok('POST', '/incidents', { as: rita, body: { title: 'Card data exposure', severity: 'SEV-2', private: true } });
    expect((await fails('POST', `/cases/${c.key}/links`, { as: ana, body: { kind: 'incident', ref: secret.id } })).status).toBe(404);
    await ok('POST', `/cases/${c.key}/links`, { as: rita, body: { kind: 'incident', ref: secret.id } });
    const asViewer = await get(c.key, viewer);
    expect(asViewer.linksList.find((l: Json) => l.kind === 'incident').title).toBe(`INC-${secret.number} (private incident)`);
    expect((await get(c.key, rita)).linksList.find((l: Json) => l.kind === 'incident').title).toBe(`INC-${secret.number} Card data exposure`);

    const other = await open({ projectId: 'CS', title: 'Related case' });
    await ok('POST', `/cases/${c.key}/links`, { as: rita, body: { kind: 'case', ref: other.key } });
    const withUrl = await ok('POST', `/cases/${c.key}/links`, { as: rita, body: { kind: 'url', ref: 'https://status.example.com/postmortem', title: 'Postmortem' } });
    expect(withUrl.linksList.find((l: Json) => l.kind === 'case')).toMatchObject({ title: `${other.key} Related case`, url: `/cases/${other.key}`, status: 'Open' });
    expect(withUrl.linksList.find((l: Json) => l.kind === 'url')).toMatchObject({ title: 'Postmortem', url: 'https://status.example.com/postmortem' });
    expect((await fails('POST', `/cases/${c.key}/links`, { as: rita, body: { kind: 'url', ref: 'javascript:alert(1)' } })).status).toBe(400);

    const id = withUrl.linksList.find((l: Json) => l.kind === 'url').id;
    const after = await ok('DELETE', `/cases/${c.key}/links/${id}`, { as: rita });
    expect(after.linksList.map((l: Json) => l.kind).sort()).toEqual(['alert', 'case', 'incident']);
  });

  it('stores, serves and deletes attachments', async () => {
    const c = await open({ projectId: 'CS', title: 'Attachment case' });
    const data = Buffer.from('hello from the logs\n').toString('base64');
    expect((await fails('POST', `/cases/${c.key}/attachments`, { as: viewer, body: { name: 'x.txt', data } })).status).toBe(403);
    expect(await fails('POST', `/cases/${c.key}/attachments`, { as: rita, body: { name: 'x.txt', data: 'not base64!' } })).toEqual({
      status: 400,
      message: 'Attachments are sent as base64',
    });
    const withFile = await ok('POST', `/cases/${c.key}/attachments`, { as: rita, body: { name: 'résumé "prod"/app.log', contentType: 'text/plain', data } });
    const file = withFile.attachments[0];
    expect(file).toMatchObject({ name: 'résumé _prod__app.log', contentType: 'text/plain', size: 20 });
    expect(file.uploadedBy.id).toBe(rita.id);

    const download = await call('GET', `/cases/${c.key}/attachments/${file.id}`, { as: viewer });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe('hello from the logs\n');
    expect(download.headers['content-disposition']).toBe(`attachment; filename="r_sum_ _prod__app.log"; filename*=UTF-8''r%C3%A9sum%C3%A9%20_prod__app.log`);
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    const inline = await call('GET', `/cases/${c.key}/attachments/${file.id}?inline=1`, { as: viewer });
    expect(inline.headers['content-disposition']).toMatch(/^inline;/);

    // HTML never renders inline.
    const html = await ok('POST', `/cases/${c.key}/attachments`, { as: rita, body: { name: 'page.html', contentType: 'text/html', data } });
    const page = html.attachments.find((a: Json) => a.name === 'page.html');
    expect((await call('GET', `/cases/${c.key}/attachments/${page.id}?inline=1`, { as: rita })).headers['content-disposition']).toMatch(/^attachment;/);

    const gone = await ok('DELETE', `/cases/${c.key}/attachments/${file.id}`, { as: rita });
    expect(gone.attachments.map((a: Json) => a.name)).toEqual(['page.html']);
    expect((await call('GET', `/cases/${c.key}/attachments/${file.id}`, { as: rita })).statusCode).toBe(404);
  });

  it('lets anyone watch a case', async () => {
    const c = await open({ projectId: 'CS', title: 'Watch me' });
    expect((await get(c.key, viewer)).watching).toBe(false);
    expect((await ok('POST', `/cases/${c.key}/watch`, { as: viewer })).watching).toBe(true);
    expect(keys((await list('watching=1&project=CS', viewer)).items)).toEqual([c.key]);
    expect((await ok('DELETE', `/cases/${c.key}/watch`, { as: viewer })).watching).toBe(false);
    const added = await ok('POST', `/cases/${c.key}/watchers`, { as: rita, body: { userIds: [ana.id, admin.id] } });
    expect(added.watchers).toHaveLength(3);
    expect((await ok('DELETE', `/cases/${c.key}/watchers/${admin.id}`, { as: rita })).watchers).toHaveLength(2);
  });

  it('saves personal and shared views', async () => {
    const mine = await ok('POST', '/case-views', { as: viewer, body: { name: 'My P1s', filters: { priorities: ['P1', 'P9'], q: ' db ' } } });
    expect(mine).toMatchObject({ name: 'My P1s', shared: false, layout: 'list', filters: { priorities: ['P1'], q: 'db' } });
    const team = await ok('POST', '/case-views', { as: rita, body: { name: 'Board', shared: true, layout: 'board', filters: { labels: ['db'] } } });
    expect((await ok<Json[]>('GET', '/case-views', { as: ana })).map((v) => v.name)).toEqual(['Board']);
    expect((await ok<Json[]>('GET', '/case-views', { as: viewer })).map((v) => v.name).sort()).toEqual(['Board', 'My P1s']);
    expect((await fails('PATCH', `/case-views/${team.id}`, { as: ana, body: { name: 'Mine now' } })).status).toBe(403);
    expect((await fails('PATCH', `/case-views/${mine.id}`, { as: ana, body: { name: 'Peek' } })).status).toBe(404);
    expect((await ok('PATCH', `/case-views/${team.id}`, { as: admin, body: { name: 'Team board' } })).name).toBe('Team board');
    await ok('DELETE', `/case-views/${mine.id}`, { as: viewer });
    expect((await ok<Json[]>('GET', '/case-views', { as: viewer })).map((v) => v.name)).toEqual(['Team board']);
  });

  it('opens cases from templates', async () => {
    expect((await fails('POST', '/case-templates', { as: viewer, body: { name: 'x', title: 'x' } })).status).toBe(403);
    const cs = await ok('GET', '/case-projects/CS', { as: rita });
    const tpl = await ok('POST', '/case-templates', {
      as: rita,
      body: { projectId: cs.id, name: 'Refund request', title: 'Refund for order', description: '## Order\n\n- id:', priority: 'P2', labels: ['refund'], team: 'Billing' },
    });
    expect((await ok<Json[]>('GET', `/case-templates?projectId=${cs.id}`, { as: viewer })).map((t) => t.name)).toContain('Refund request');
    const c = await open({ projectId: 'CS', templateId: tpl.id, labels: ['vip'] });
    expect(c).toMatchObject({ title: 'Refund for order', priority: 'P2', labels: ['refund', 'vip'], team: 'Billing', description: '## Order\n\n- id:' });
    const flt = await ok('GET', '/case-projects/FLT', { as: rita });
    expect((await fails('POST', '/cases', { as: rita, body: { projectId: flt.id, templateId: tpl.id } })).status).toBe(404);
    await ok('DELETE', `/case-templates/${tpl.id}`, { as: rita });
  });

  it('opens cases from alerts and incidents', async () => {
    const alert = await raiseAlert('Payment provider timeouts', 'pp-timeouts', 'critical');
    const fromAlert = await open({ projectId: 'CS', source: { kind: 'alert', ref: alert.id } });
    expect(fromAlert).toMatchObject({ title: 'Payment provider timeouts', priority: 'P1', source: { kind: 'alert', ref: String(alert.id) } });
    expect(fromAlert.linksList.map((l: Json) => l.kind).sort()).toEqual(['alert', 'service']);
    expect(fromAlert.activity[0].body).toBe(`Rita opened ${fromAlert.key} from alert #${alert.id}`);

    const inc = await ok('POST', '/incidents', { as: rita, body: { title: 'Search outage', severity: 'SEV-3' } });
    const fromIncident = await open({ projectId: 'CS', source: { kind: 'incident', ref: inc.id }, priority: 'P2' });
    expect(fromIncident.title).toBe(`Follow up on INC-${inc.number}: Search outage`);
    expect(fromIncident.linksList[0]).toMatchObject({ kind: 'incident', ref: inc.id });
    const panel = await ok('GET', `/incidents/${inc.id}/integrations`, { as: rita });
    expect(panel.cases.map((x: Json) => x.key)).toEqual([fromIncident.key]);
  });

  it('reports analytics', async () => {
    const stats = await ok('GET', '/cases/analytics?project=FLT&days=30', { as: viewer });
    expect(stats.rangeDays).toBe(30);
    expect(stats.totals).toMatchObject({ open: 2, done: 1, created: 3, closed: 1, breachedOpen: 1 });
    expect(stats.mttr.byPriority.find((r: Json) => r.priority === 'P2')).toMatchObject({ closed: 1 });
    expect(stats.mttr.overallMs).toBeGreaterThanOrEqual(0);
    expect(stats.labels).toContainEqual({ label: 'db', count: 2 });
    expect(stats.weeks.reduce((n: number, w: Json) => n + w.created, 0)).toBe(3);
    expect(stats.sources).toEqual([{ source: 'manual', count: 3 }]);
    expect((await fails('GET', '/cases/analytics?project=NOPE', { as: viewer })).status).toBe(404);
  });
});

describe('automation rules', () => {
  it('validates rules and keeps them admin-only', async () => {
    await newProject({ key: 'RUL', name: 'Rules' });
    expect((await fails('POST', '/case-projects/RUL/rules', { as: rita, body: { name: 'x', trigger: 'created' } })).status).toBe(403);
    expect(await fails('POST', '/case-projects/RUL/rules', { as: admin, body: { name: 'x', trigger: 'created', actions: { status: 'nope' } } })).toMatchObject({ status: 400 });
    expect(
      (await fails('POST', '/case-projects/RUL/rules', { as: admin, body: { name: 'x', trigger: 'alert', conditions: { serviceIds: [crypto.randomUUID()] } } })).status,
    ).toBe(400);
    const [first] = await addRule('RUL', { name: 'Tag P1', trigger: 'created', conditions: { priorities: ['P1'] }, actions: { addLabels: ['urgent'] } });
    const rules = await addRule('RUL', { name: 'Second', trigger: 'created', actions: { team: 'ops' } });
    const reordered = await ok<Json[]>('POST', '/case-projects/RUL/rules/reorder', { as: admin, body: { ids: [rules[1].id, first!.id] } });
    expect(reordered.map((r) => r.name)).toEqual(['Second', 'Tag P1']);
    expect((await fails('POST', '/case-projects/RUL/rules/reorder', { as: admin, body: { ids: [first!.id] } })).status).toBe(400);
    const disabled = await ok<Json[]>('PATCH', `/case-projects/RUL/rules/${first!.id}`, { as: admin, body: { enabled: false } });
    expect(disabled.find((r) => r.id === first!.id)).toMatchObject({ name: 'Tag P1', enabled: false, conditions: { priorities: ['P1'] } });
    expect(await ok<Json[]>('DELETE', `/case-projects/RUL/rules/${first!.id}`, { as: admin })).toHaveLength(1);
  });

  it('opens one case per alert group and links repeats', async () => {
    await newProject({ key: 'ALR', name: 'Alert triage' });
    await addRule('ALR', {
      name: 'Disk alerts',
      trigger: 'alert',
      conditions: { serviceIds: [service], text: 'disk' },
      actions: { assigneeId: ana.id, addLabels: ['infra'], comment: 'Opened from the disk alert rule' },
    });
    const first = await raiseAlert('Disk full on db-1', 'disk-db-1');
    await raiseAlert('CPU high on web-3', 'cpu-web-3');
    await idle();
    const { items } = await list('project=ALR');
    expect(items).toHaveLength(1);
    const c = await get(items[0]!.key);
    expect(c).toMatchObject({ title: 'Disk full on db-1', priority: 'P2', labels: ['infra'], source: { kind: 'alert', ref: String(first.id) } });
    expect(c.assignee.id).toBe(ana.id);
    expect(c.commentsList[0]).toMatchObject({ body: 'Opened from the disk alert rule', source: 'rule' });
    expect(c.activity.some((a: Json) => a.body === 'Rule "Disk alerts" ran (an alert fired)')).toBe(true);

    // The same alert again (after it resolved) goes to the open case instead of a new one.
    await ok('POST', `/alerts/${first.id}/resolve`, { as: rita });
    const again = await raiseAlert('Disk full on db-1', 'disk-db-1');
    expect(again.id).not.toBe(first.id);
    await idle();
    expect((await list('project=ALR')).total).toBe(1);
    const updated = await get(c.key);
    expect(updated.linksList.filter((l: Json) => l.kind === 'alert').map((l: Json) => l.ref)).toEqual([String(first.id), String(again.id)]);
    expect(updated.activity.at(-1).body).toBe(`Alert #${again.id} fired again: Disk full on db-1`);

    // Once the case is closed, the next one opens a new case.
    await edit(c.key, { status: 'closed' });
    await ok('POST', `/alerts/${again.id}/resolve`, { as: rita });
    await raiseAlert('Disk full on db-1', 'disk-db-1');
    await idle();
    expect((await list('project=ALR')).total).toBe(2);
    const project = await ok('GET', '/case-projects/ALR', { as: admin });
    expect(project.rules[0]).toMatchObject({ fired: 2 });
    expect(project.rules[0].lastFiredAt).not.toBeNull();
  });

  it('runs created and labeled rules', async () => {
    await newProject({ key: 'TRI', name: 'Triage' });
    await addRule('TRI', { name: 'P1 watch', trigger: 'created', conditions: { priorities: ['P1'] }, actions: { addLabels: ['urgent'], watcherIds: [admin.id] } });
    await addRule('TRI', { name: 'Security', trigger: 'labeled', conditions: { labels: ['security'] }, actions: { team: 'SecOps', priority: 'P1' } });
    const urgent = await open({ projectId: 'TRI', title: 'Payments down', priority: 'P1' });
    expect(urgent.labels).toEqual(['urgent']);
    expect(urgent.watchers.map((u: Json) => u.id)).toContain(admin.id);
    const calm = await open({ projectId: 'TRI', title: 'Typo on pricing page' });
    expect(calm.labels).toEqual([]);
    const tagged = await edit(calm.key, { addLabels: ['security'] });
    expect(tagged).toMatchObject({ team: 'SecOps', priority: 'P1', labels: ['security'] });
    // Labels set at creation count as added.
    expect((await open({ projectId: 'TRI', title: 'Phishing report', labels: ['security'] })).team).toBe('SecOps');
  });

  it('runs links_resolved rules once linked alerts and incidents resolve', async () => {
    await newProject({ key: 'LNK', name: 'Linked work' });
    await addRule('LNK', { name: 'Auto close', trigger: 'links_resolved', actions: { status: 'closed', comment: 'Everything linked is resolved' } });
    const one = await raiseAlert('Queue lag on worker-1', 'lag-1');
    const two = await raiseAlert('Queue lag on worker-2', 'lag-2');
    const c = await open({ projectId: 'LNK', title: 'Queue lag', links: [{ kind: 'alert', ref: String(one.id) }, { kind: 'alert', ref: String(two.id) }] });
    await ok('POST', `/alerts/${one.id}/resolve`, { as: rita });
    await idle();
    expect((await get(c.key)).status).toBe('open');
    await ok('POST', `/alerts/${two.id}/resolve`, { as: rita });
    await idle();
    const done = await get(c.key);
    expect(done.status).toBe('closed');
    expect(done.commentsList.map((x: Json) => x.body)).toContain('Everything linked is resolved');

    const inc = await ok('POST', '/incidents', { as: rita, body: { title: 'Queue backlog', severity: 'SEV-3' } });
    const d = await open({ projectId: 'LNK', title: 'Backlog follow-up', links: [{ kind: 'incident', ref: inc.id }] });
    await ok('PATCH', `/incidents/${inc.id}`, { as: rita, body: { state: 'resolved' } });
    await idle();
    expect((await get(d.key)).status).toBe('closed');
    // Reopened by hand: later touches of the resolved incident don't close it again.
    await edit(d.key, { status: 'in_progress' });
    await ok('POST', `/incidents/${inc.id}/timeline`, { as: rita, body: { body: 'Postmortem scheduled' } });
    await onLinkedResolved(opsvorn.ctx, 'incident', inc.id);
    await idle();
    expect((await get(d.key)).status).toBe('in_progress');
    // New linked work starts a new batch.
    const more = await raiseAlert('Queue backlog alarm', 'backlog-alarm');
    await ok('POST', `/cases/${d.key}/links`, { as: rita, body: { kind: 'alert', ref: more.id } });
    await ok('POST', `/alerts/${more.id}/resolve`, { as: rita });
    await idle();
    expect((await get(d.key)).status).toBe('closed');
  });

  it('records SLA breaches once and runs sla_breached rules', async () => {
    await newProject({ key: 'SLA', name: 'SLA', slas: { P2: { responseMins: 30, resolveMins: 600 } } });
    await addRule('SLA', { name: 'Escalate', trigger: 'sla_breached', actions: { priority: 'P1', comment: 'Response SLA missed, escalating' } });
    // Earlier tests left breached cases behind; record those first.
    await checkSlaBreaches(opsvorn.ctx);
    const late = await open({ projectId: 'SLA', title: 'Partner API keys expired', priority: 'P2' });
    const fine = await open({ projectId: 'SLA', title: 'Fresh case', priority: 'P2' });
    await backdate(late.id, HOUR);
    expect(await checkSlaBreaches(opsvorn.ctx)).toBe(1);
    const c = await get(late.key);
    expect(c.priority).toBe('P1');
    expect(c.commentsList.map((x: Json) => x.body)).toEqual(['Response SLA missed, escalating']);
    expect(c.activity.find((a: Json) => a.type === 'sla').body).toBe('The response SLA (30m) for P2 was breached');
    expect(await checkSlaBreaches(opsvorn.ctx)).toBe(0);
    expect((await get(fine.key)).priority).toBe('P2');
  });
});
