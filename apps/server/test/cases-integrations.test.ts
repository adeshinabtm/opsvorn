// Jira, ServiceNow, Slack, Teams and video bridges against local fakes of their APIs: connections,
// two-way case sync, webhooks, incident channels, slash commands, mirroring and removal.
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { casesWorkIdle } from '../src/cases/core';
import type { OpenConnection } from '../src/cases/connections';
import { adfText, jiraComment, jiraCreateIssue, jiraTest } from '../src/cases/jira';
import { alerts } from '../src/db/schema';
import { incidentWorkIdle } from '../src/engine/incident-core';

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

async function idle(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await casesWorkIdle(opsvorn.ctx);
    await incidentWorkIdle(opsvorn.ctx);
    await casesWorkIdle(opsvorn.ctx);
  }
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

const errorOf = (res: LightMyRequestResponse) => String(res.json<Json>().message ?? res.json<Json>().error ?? '');

async function fails(method: string, url: string, opts: CallOptions = {}): Promise<{ status: number; message: string }> {
  const res = await call(method, url, opts);
  return { status: res.statusCode, message: errorOf(res) };
}

async function addUser(name: string, role: 'admin' | 'responder' | 'viewer'): Promise<Account> {
  const email = `${name.toLowerCase()}@example.com`;
  const password = `${name.toLowerCase()}-password`;
  const { user } = await ok('POST', '/users', { as: owner, body: { name, email, role, password } });
  const res = await call('POST', '/auth/login', { body: { email, password } });
  return { id: user.id, email, cookie: cookieOf(res) };
}

const getCase = (ref: string) => ok('GET', `/cases/${ref}`, { as: rita });
const integrations = (incident: string) => ok('GET', `/incidents/${incident}/integrations`, { as: rita });
const timeline = (incident: string) => ok<Json[]>('GET', `/incidents/${incident}/timeline`, { as: owner });
const timelineBodies = async (incident: string) => (await timeline(incident)).map((e) => String(e.body));
const pagesOf = async (key: string) => (await opsvorn.ctx.db.select().from(alerts)).filter((a) => a.summary.startsWith(`[${key} `));
const tokenOf = (connection: Json) => String(connection.hookUrls[0].url).split('/').pop()!;

// ------------------------------------------------------------------ fake remote APIs

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: any;
}
interface Reply {
  status?: number;
  body?: unknown;
}

async function fakeServer(handler: (req: Recorded) => Reply) {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const u = new URL(req.url ?? '/', 'http://fake.test');
      const rec: Recorded = { method: req.method ?? 'GET', path: decodeURIComponent(u.pathname), query: u.searchParams, headers: req.headers, body };
      requests.push(rec);
      let reply: Reply;
      try {
        reply = handler(rec);
      } catch (err) {
        reply = { status: 500, body: { error: String(err) } };
      }
      if (reply.body !== undefined) {
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      } else {
        res.writeHead(reply.status ?? 204);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

interface JiraComment {
  id: string;
  body: unknown;
  author: { accountId: string; displayName: string };
  created: string;
}
interface JiraIssue {
  id: string;
  key: string;
  status: string;
  fields: Json;
  comments: JiraComment[];
}

const JIRA_CATEGORY: Record<string, string> = { 'To Do': 'new', 'In Progress': 'indeterminate', Done: 'done' };
const JIRA_TRANSITIONS = [
  { id: '11', name: 'Reopen', to: { name: 'To Do' } },
  { id: '21', name: 'Start work', to: { name: 'In Progress' } },
  { id: '31', name: 'Resolve', to: { name: 'Done' } },
];
const paragraph = (text: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function fakeJira() {
  const state = { failComments: false, noTransitions: false };
  const issues: JiraIssue[] = [];
  const counters: Record<string, number> = {};
  let nextId = 10000;
  let nextComment = 501;
  const auth = `Basic ${Buffer.from('bot@example.com:jira-token').toString('base64')}`;
  const find = (ref: string) => issues.find((i) => i.key === ref || i.id === ref);
  const create = (project: string, fields: Json): JiraIssue => {
    counters[project] = (counters[project] ?? 0) + 1;
    const issue = { id: String(nextId++), key: `${project}-${counters[project]}`, status: 'To Do', fields, comments: [] };
    issues.push(issue);
    return issue;
  };
  const server = await fakeServer((r) => {
    if (r.headers.authorization !== auth) return { status: 401, body: { errorMessages: ['You are not authenticated.'] } };
    if (r.method === 'GET' && r.path === '/rest/api/3/myself') return { body: { accountId: 'acc-bot', displayName: 'Opsvorn Bot' } };
    if (r.method === 'POST' && r.path === '/rest/api/3/issue') {
      const project = String(r.body?.fields?.project?.key ?? '');
      if (!['HELP', 'OPS'].includes(project)) return { status: 400, body: { errors: { project: 'Specify a valid project ID or key' } } };
      const issue = create(project, r.body.fields);
      return { status: 201, body: { id: issue.id, key: issue.key } };
    }
    const m = /^\/rest\/api\/3\/issue\/([^/]+)(?:\/(transitions|comment))?$/.exec(r.path);
    if (!m) return { status: 404, body: { errorMessages: ['Not found'] } };
    const issue = find(m[1]!);
    if (!issue) return { status: 404, body: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] } };
    if (!m[2] && r.method === 'GET') {
      return { body: { id: issue.id, key: issue.key, fields: { status: { name: issue.status, statusCategory: { key: JIRA_CATEGORY[issue.status] ?? 'indeterminate' } } } } };
    }
    if (!m[2] && r.method === 'PUT') {
      Object.assign(issue.fields, r.body?.fields ?? {});
      return { status: 204 };
    }
    if (m[2] === 'transitions' && r.method === 'GET') {
      return { body: { transitions: state.noTransitions ? [] : JIRA_TRANSITIONS.filter((t) => t.to.name !== issue.status) } };
    }
    if (m[2] === 'transitions' && r.method === 'POST') {
      const t = JIRA_TRANSITIONS.find((x) => x.id === r.body?.transition?.id);
      if (!t) return { status: 400, body: { errorMessages: ['Transition id is not valid'] } };
      issue.status = t.to.name;
      return { status: 204 };
    }
    if (m[2] === 'comment' && r.method === 'POST') {
      if (state.failComments) return { status: 500, body: { errorMessages: ['Comment service unavailable'] } };
      const c = { id: String(nextComment++), body: r.body?.body, author: { accountId: 'acc-bot', displayName: 'Opsvorn Bot' }, created: new Date().toISOString() };
      issue.comments.push(c);
      return { status: 201, body: { id: c.id } };
    }
    if (m[2] === 'comment' && r.method === 'GET') return { body: { comments: [...issue.comments].reverse(), total: issue.comments.length } };
    return { status: 405, body: { errorMessages: ['Method not allowed'] } };
  });
  return {
    ...server,
    state,
    issues,
    create,
    issue: (key: string) => find(key)!,
    setStatus: (key: string, status: string) => {
      find(key)!.status = status;
    },
    /** A comment by a person in Jira, as the webhook and the comment API return it. */
    humanComment: (key: string, text: string): JiraComment => {
      const c = { id: String(nextComment++), body: paragraph(text), author: { accountId: 'acc-dana', displayName: 'Dana Reyes' }, created: new Date().toISOString() };
      find(key)!.comments.push(c);
      return c;
    },
    botComments: (key: string) =>
      find(key)!
        .comments.filter((c) => c.author.accountId === 'acc-bot')
        .map((c) => adfText(c.body).trim()),
  };
}

interface SnRecord {
  sys_id: string;
  number: string;
  state: string;
  fields: Json;
  patches: Json[];
}
interface SnJournalEntry {
  sys_id: string;
  element_id: string;
  element: string;
  value: string;
  sys_created_by: string;
  sys_created_on: string;
}

const snTime = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');

async function fakeServiceNow() {
  const records: SnRecord[] = [];
  const journal: SnJournalEntry[] = [];
  let seq = 0;
  const auth = `Basic ${Buffer.from('opsvorn.integration:sn-pass').toString('base64')}`;
  const addJournal = (sysId: string, author: string, value: string, element = 'comments') => {
    journal.push({ sys_id: crypto.randomUUID().replace(/-/g, ''), element_id: sysId, element, value, sys_created_by: author, sys_created_on: snTime() });
  };
  const server = await fakeServer((r) => {
    if (r.headers.authorization !== auth) return { status: 401, body: { error: { message: 'User Not Authenticated', detail: 'Required to provide Auth information' } } };
    if (r.path === '/api/now/table/incident' && r.method === 'GET') {
      const q = r.query.get('sysparm_query') ?? '';
      const found = q.startsWith('sys_id=')
        ? records.filter((x) => x.sys_id === q.slice(7))
        : q.startsWith('number=')
          ? records.filter((x) => x.number === q.slice(7))
          : records;
      return { body: { result: found.slice(0, Number(r.query.get('sysparm_limit') ?? 100)).map((x) => ({ sys_id: x.sys_id, number: x.number, state: x.state })) } };
    }
    if (r.path === '/api/now/table/incident' && r.method === 'POST') {
      seq += 1;
      const rec = { sys_id: crypto.createHash('md5').update(`record-${seq}`).digest('hex'), number: `INC00100${String(seq).padStart(2, '0')}`, state: '1', fields: r.body, patches: [] };
      records.push(rec);
      return { status: 201, body: { result: { sys_id: rec.sys_id, number: rec.number, state: rec.state } } };
    }
    const m = /^\/api\/now\/table\/incident\/([0-9a-f]{32})$/.exec(r.path);
    if (m) {
      const rec = records.find((x) => x.sys_id === m[1]);
      if (!rec) return { status: 404, body: { error: { message: 'No Record found', detail: 'Record doesnt exist or ACL restricts the record retrieval' } } };
      if (r.method === 'GET') return { body: { result: { state: rec.state, number: rec.number } } };
      if (r.method === 'PATCH') {
        rec.patches.push(r.body);
        if (r.body.state) rec.state = String(r.body.state);
        for (const element of ['work_notes', 'comments']) if (r.body[element]) addJournal(rec.sys_id, 'opsvorn.integration', String(r.body[element]), element);
        return { body: { result: { sys_id: rec.sys_id, number: rec.number, state: rec.state } } };
      }
    }
    if (r.path === '/api/now/table/sys_journal_field' && r.method === 'GET') {
      const parts = (r.query.get('sysparm_query') ?? '').split('^');
      const elementId = parts.find((p) => p.startsWith('element_id='))?.slice('element_id='.length);
      const after = parts.find((p) => p.startsWith('sys_created_on>'))?.slice('sys_created_on>'.length);
      const result = journal
        .filter((j) => j.element_id === elementId && (!after || j.sys_created_on > after))
        .sort((a, b) => a.sys_created_on.localeCompare(b.sys_created_on))
        .map(({ sys_id, value, sys_created_by, sys_created_on }) => ({ sys_id, value, sys_created_by, sys_created_on }));
      return { body: { result } };
    }
    return { status: 400, body: { error: { message: 'Invalid table' } } };
  });
  return { ...server, records, journal, addJournal };
}

interface SlackMessage {
  ts: string;
  text: string;
  user?: string;
  bot_id?: string;
  blocks?: unknown;
}
interface SlackChannel {
  id: string;
  name: string;
  is_private: boolean;
  topic: string;
  invited: string[];
  messages: SlackMessage[];
  pins: string[];
  archived: boolean;
}

const SLACK_PEOPLE: Record<string, { real_name: string; email?: string }> = {
  UOWNER: { real_name: 'Olive Owner', email: 'owner@example.com' },
  URITA: { real_name: 'Rita', email: 'rita@example.com' },
  UGUEST: { real_name: 'Gus Guest' },
  UBOT: { real_name: 'opsvorn' },
};

async function fakeSlack() {
  const state = { failCreate: false };
  const blank = (id: string, name: string): SlackChannel => ({ id, name, is_private: false, topic: '', invited: [], messages: [], pins: [], archived: false });
  const channels: SlackChannel[] = [blank('CANNOUNCE', 'incidents'), blank('CRANDOM', 'random')];
  let created = 0;
  let seq = 0;
  const nextTs = () => `${Math.floor(Date.now() / 1000)}.${String(++seq).padStart(6, '0')}`;
  const byId = (id: unknown) => channels.find((c) => c.id === id);
  const say = (channelId: string, user: string, text: string): string => {
    const ts = nextTs();
    byId(channelId)!.messages.push({ ts, text, user });
    return ts;
  };
  const server = await fakeServer((r) => {
    const method = r.path.replace(/^\/api\//, '');
    if (r.headers.authorization !== 'Bearer xoxb-test') return { body: { ok: false, error: 'invalid_auth' } };
    const args: Json = r.method === 'GET' ? Object.fromEntries(r.query) : (r.body ?? {});
    switch (method) {
      case 'auth.test':
        return { body: { ok: true, url: 'https://acme.slack.com/', team: 'Acme', user: 'opsvorn', team_id: 'T1', user_id: 'UBOT' } };
      case 'users.info': {
        const p = SLACK_PEOPLE[String(args.user)];
        if (!p) return { body: { ok: false, error: 'user_not_found' } };
        return { body: { ok: true, user: { id: args.user, name: p.real_name.toLowerCase(), real_name: p.real_name, profile: { real_name: p.real_name, ...(p.email ? { email: p.email } : {}) } } } };
      }
      case 'users.lookupByEmail': {
        const hit = Object.entries(SLACK_PEOPLE).find(([, p]) => p.email === args.email);
        return { body: hit ? { ok: true, user: { id: hit[0] } } : { ok: false, error: 'users_not_found' } };
      }
      case 'conversations.create': {
        if (state.failCreate) return { body: { ok: false, error: 'restricted_action' } };
        if (channels.some((c) => c.name === args.name)) return { body: { ok: false, error: 'name_taken' } };
        created += 1;
        const ch = { ...blank(`C${String(created).padStart(4, '0')}`, String(args.name)), is_private: Boolean(args.is_private) };
        channels.push(ch);
        return { body: { ok: true, channel: { id: ch.id, name: ch.name } } };
      }
      case 'conversations.invite': {
        const ch = byId(args.channel);
        if (!ch) return { body: { ok: false, error: 'channel_not_found' } };
        ch.invited.push(...String(args.users).split(','));
        return { body: { ok: true } };
      }
      case 'conversations.setTopic': {
        const ch = byId(args.channel);
        if (!ch) return { body: { ok: false, error: 'channel_not_found' } };
        ch.topic = String(args.topic);
        return { body: { ok: true } };
      }
      case 'chat.postMessage': {
        const ch = byId(args.channel) ?? channels.find((c) => c.name === args.channel);
        if (!ch) return { body: { ok: false, error: 'channel_not_found' } };
        if (ch.archived) return { body: { ok: false, error: 'is_archived' } };
        const ts = nextTs();
        ch.messages.push({ ts, text: String(args.text ?? ''), user: 'UBOT', bot_id: 'B1', blocks: args.blocks });
        return { body: { ok: true, channel: ch.id, ts } };
      }
      case 'pins.add': {
        const ch = byId(args.channel);
        if (!ch) return { body: { ok: false, error: 'channel_not_found' } };
        ch.pins.push(String(args.timestamp));
        return { body: { ok: true } };
      }
      case 'conversations.history': {
        const ch = byId(args.channel);
        if (!ch) return { body: { ok: false, error: 'channel_not_found' } };
        return { body: { ok: true, messages: ch.messages.filter((m) => m.ts === args.latest) } };
      }
      case 'conversations.replies':
        return { body: { ok: true, messages: [] } };
      case 'conversations.archive': {
        const ch = byId(args.channel);
        if (!ch) return { body: { ok: false, error: 'channel_not_found' } };
        if (ch.archived) return { body: { ok: false, error: 'already_archived' } };
        ch.archived = true;
        return { body: { ok: true } };
      }
      default:
        return { body: { ok: false, error: 'unknown_method' } };
    }
  });
  return { ...server, state, channels, say, channel: (id: string) => byId(id)!, channelByName: (name: string) => channels.find((c) => c.name === name) };
}

async function fakeTeams() {
  const state = { fail: false };
  const cards: Json[] = [];
  const server = await fakeServer((r) => {
    if (r.method !== 'POST' || r.path !== '/workflows/incidents') return { status: 404, body: { error: 'not found' } };
    if (state.fail) return { status: 500, body: { error: 'flow failed' } };
    cards.push(r.body);
    return { status: 202 };
  });
  return { ...server, state, cards };
}

const cardContent = (card: Json) => card.attachments[0].content;
const cardTitle = (card: Json): string => cardContent(card).body[0].items[0].text;
const cardSubtitle = (card: Json): string | null => cardContent(card).body[0].items[1]?.text ?? null;
const cardFacts = (card: Json): Record<string, string> =>
  Object.fromEntries((cardContent(card).body.find((b: Json) => b.type === 'FactSet')?.facts ?? []).map((f: Json) => [f.title, f.value]));
const cardText = (card: Json): string | null => cardContent(card).body.find((b: Json) => b.type === 'TextBlock')?.text ?? null;

let jira: Awaited<ReturnType<typeof fakeJira>>;
let servicenow: Awaited<ReturnType<typeof fakeServiceNow>>;
let slackApi: Awaited<ReturnType<typeof fakeSlack>>;
let teams: Awaited<ReturnType<typeof fakeTeams>>;

// ------------------------------------------------------------------ inbound requests

const hmac = (secret: string, data: string) => crypto.createHmac('sha256', secret).update(data).digest('hex');

const rawPost = (url: string, payload: string, headers: Record<string, string>) => opsvorn.app.inject({ method: 'POST', url, payload, headers });

function jiraHook(token: string, payload: Json, secret = 'jira-hook-secret') {
  const raw = JSON.stringify(payload);
  return rawPost(`/cases/hooks/jira/${token}`, raw, { 'content-type': 'application/json', 'x-hub-signature': `sha256=${hmac(secret, raw)}` });
}

function snHook(token: string, payload: Json, tok = 'sn-hook-secret') {
  return rawPost(`/cases/hooks/servicenow/${token}`, JSON.stringify(payload), { 'content-type': 'application/json', 'x-opsvorn-token': tok });
}

function slackSigned(path: string, raw: string, opts: { ts?: number; secret?: string; form?: boolean } = {}) {
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  return rawPost(path, raw, {
    'content-type': opts.form ? 'application/x-www-form-urlencoded' : 'application/json',
    'x-slack-request-timestamp': ts,
    'x-slack-signature': `v0=${hmac(opts.secret ?? 'slack-signing', `v0:${ts}:${raw}`)}`,
  });
}

const slashForm = (text: string, user: string, channel: string, command = '/opsvorn') =>
  new URLSearchParams({
    token: 'legacy',
    team_id: 'T1',
    channel_id: channel,
    user_id: user,
    command,
    text,
    response_url: 'https://hooks.slack.com/commands/T1/1/abc',
    trigger_id: '1.2.3',
  }).toString();

async function slash(text: string, opts: { user?: string; channel?: string } = {}): Promise<{ response_type: string; text: string }> {
  const res = await slackSigned('/integrations/slack/commands', slashForm(text, opts.user ?? 'UOWNER', opts.channel ?? 'CRANDOM'), { form: true });
  expect(res.statusCode, res.body).toBe(200);
  await idle();
  return res.json();
}

async function slackEvent(event: Json): Promise<Json> {
  const res = await slackSigned('/integrations/slack/events', JSON.stringify({ type: 'event_callback', team_id: 'T1', event }));
  expect(res.statusCode, res.body).toBe(200);
  await idle();
  return res.json();
}

// ------------------------------------------------------------------ setup

beforeAll(async () => {
  [jira, servicenow, slackApi, teams] = await Promise.all([fakeJira(), fakeServiceNow(), fakeSlack(), fakeTeams()]);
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
});

afterAll(async () => {
  if (opsvorn) {
    await idle();
    await opsvorn.close();
  }
  await Promise.all([jira, servicenow, slackApi, teams].filter(Boolean).map((s) => s.close()));
});

// ------------------------------------------------------------------ scenarios

describe('case and incident integrations', () => {
  let jiraConn: string;
  let jiraToken: string;
  let snConn: string;
  let snToken: string;
  let slackConn: string;
  let inc1: Json;
  const C1 = 'C0001';

  it('validates connections, keeps secrets out of responses and tests each kind', async () => {
    const bad = (body: Json) => fails('POST', '/case-connections', { as: admin, body: { kind: 'jira', name: 'Jira', ...body } });
    expect(await bad({ config: { baseUrl: jira.url } })).toEqual({ status: 400, message: 'API token is required' });
    expect(await bad({ name: '  ', config: { baseUrl: jira.url }, secrets: { apiToken: 'x' } })).toEqual({ status: 400, message: 'Name is required' });
    expect(await bad({ config: { baseUrl: 'ftp://jira.example.com' }, secrets: { apiToken: 'x' } })).toEqual({ status: 400, message: 'Site URL: use an http(s) URL' });
    expect(await bad({ config: { baseUrl: 'jira dot com' }, secrets: { apiToken: 'x' } })).toEqual({ status: 400, message: 'Site URL: not a valid URL' });
    expect(await bad({ config: { baseUrl: jira.url, autoIncidents: 'SEV-9' }, secrets: { apiToken: 'x' } })).toEqual({
      status: 400,
      message: 'Create tickets for incidents: unknown severity "SEV-9"',
    });
    expect((await fails('POST', '/case-connections', { as: rita, body: { kind: 'jira', name: 'Jira' } })).status).toBe(403);

    const created = await ok('POST', '/case-connections', {
      as: admin,
      body: {
        kind: 'jira',
        name: 'Acme Jira',
        config: { baseUrl: `${jira.url}/`, email: 'bot@example.com', projectKey: 'OPS' },
        secrets: { apiToken: 'jira-token', webhookSecret: 'jira-hook-secret' },
      },
    });
    expect(created).toMatchObject({ kind: 'jira', name: 'Acme Jira', enabled: true, status: 'untested', config: { baseUrl: jira.url, autoIncidents: 'off' } });
    expect([...created.secretsSet].sort()).toEqual(['apiToken', 'webhookSecret']);
    expect(JSON.stringify(created)).not.toMatch(/jira-token|jira-hook-secret/);
    expect(created.hookUrls).toEqual([{ label: 'Jira webhook URL', url: expect.stringMatching(/^http:\/\/opsvorn\.test\/cases\/hooks\/jira\/\S+$/) }]);
    jiraConn = created.id;
    jiraToken = tokenOf(created);
    const tested = await ok('POST', `/case-connections/${jiraConn}/test`, { as: admin });
    expect(tested).toMatchObject({ ok: true, message: 'Signed in to Jira as Opsvorn Bot', connection: { status: 'ok', lastError: null, identity: { accountId: 'acc-bot' } } });
    // Settings that don't change the account keep the tested status.
    const patched = await ok('PATCH', `/case-connections/${jiraConn}`, { as: admin, body: { config: { autoIncidents: 'SEV-1' } } });
    expect(patched).toMatchObject({ status: 'ok', config: { autoIncidents: 'SEV-1', projectKey: 'OPS', email: 'bot@example.com' }, identity: { accountId: 'acc-bot' } });

    const broken = await ok('POST', '/case-connections', {
      as: admin,
      body: { kind: 'jira', name: 'Broken Jira', config: { baseUrl: jira.url, email: 'bot@example.com' }, secrets: { apiToken: 'wrong' } },
    });
    const failed = await ok('POST', `/case-connections/${broken.id}/test`, { as: admin });
    expect(failed.ok).toBe(false);
    expect(failed.message).toBe(`HTTP 401 from ${jira.host} (check the credentials): You are not authenticated.`);
    expect(failed.connection).toMatchObject({ status: 'error', lastError: failed.message });
    const retyped = await ok('PATCH', `/case-connections/${broken.id}`, { as: admin, body: { secrets: { apiToken: 'jira-token' } } });
    expect(retyped).toMatchObject({ status: 'untested', lastError: null });
    expect(retyped.identity).toEqual({});
    expect(await ok('DELETE', `/case-connections/${broken.id}`, { as: admin })).toEqual({ ok: true });

    const sn = await ok('POST', '/case-connections', {
      as: admin,
      body: {
        kind: 'servicenow',
        name: 'Acme ServiceNow',
        config: { instanceUrl: servicenow.url, username: 'opsvorn.integration', category: 'network' },
        secrets: { password: 'sn-pass', webhookSecret: 'sn-hook-secret' },
      },
    });
    expect(sn.hookUrls).toEqual([{ label: 'Business rule endpoint', url: expect.stringMatching(/^http:\/\/opsvorn\.test\/cases\/hooks\/servicenow\/\S+$/) }]);
    snConn = sn.id;
    snToken = tokenOf(sn);
    expect(await ok('POST', `/case-connections/${snConn}/test`, { as: admin })).toMatchObject({
      ok: true,
      message: `Connected to ${servicenow.host} as opsvorn.integration`,
    });

    const sl = await ok('POST', '/case-connections', {
      as: admin,
      body: {
        kind: 'slack',
        name: 'Acme Slack',
        config: { apiUrl: `${slackApi.url}/api`, inviteUsers: 'UONCALL, not-an-id', announceChannel: '#incidents' },
        secrets: { botToken: 'xoxb-test', signingSecret: 'slack-signing' },
      },
    });
    expect(sl.config).toMatchObject({ autoChannel: 'SEV-3', channelPrefix: 'inc', archiveOnResolve: true });
    expect(sl.hookUrls).toEqual([
      { label: 'Slash command request URL', url: 'http://opsvorn.test/integrations/slack/commands' },
      { label: 'Event subscriptions request URL', url: 'http://opsvorn.test/integrations/slack/events' },
    ]);
    slackConn = sl.id;
    expect(await ok('POST', `/case-connections/${slackConn}/test`, { as: admin })).toMatchObject({
      ok: true,
      message: 'Connected to the Acme workspace as @opsvorn',
      connection: { identity: { teamId: 'T1', userId: 'UBOT', url: 'https://acme.slack.com/' } },
    });

    const tm = await ok('POST', '/case-connections', { as: admin, body: { kind: 'teams', name: 'Ops Teams', secrets: { webhookUrl: `${teams.url}/workflows/incidents` } } });
    expect(tm.config).toMatchObject({ autoCards: 'any' });
    expect(JSON.stringify(tm)).not.toContain('/workflows/incidents');
    expect(await ok('POST', `/case-connections/${tm.id}/test`, { as: admin })).toMatchObject({ ok: true, message: 'Posted a test card to the channel' });
    expect(cardTitle(teams.cards.at(-1)!)).toBe('Opsvorn is connected');

    const br = await ok('POST', '/case-connections', {
      as: admin,
      body: { kind: 'bridge', name: 'Zoom', config: { provider: 'zoom', urlTemplate: 'https://zoom.example.com/j/{{number}}?pwd={{slug}}', dialIn: '+1 555 0100' } },
    });
    expect(br.config).toMatchObject({ autoBridge: 'SEV-2' });
    expect(await ok('POST', `/case-connections/${br.id}/test`, { as: admin })).toMatchObject({
      ok: true,
      message: 'Sample meeting link: https://zoom.example.com/j/42?pwd=checkout-errors',
    });

    expect((await fails('GET', '/case-connections', { as: viewer })).status).toBe(403);
    const options = await ok<Json[]>('GET', '/case-connections/options', { as: viewer });
    expect(options.map((o) => o.name).sort()).toEqual(['Acme Jira', 'Acme ServiceNow', 'Acme Slack', 'Ops Teams', 'Zoom']);
    expect(options.every((o) => !('config' in o) && !('secretsSet' in o))).toBe(true);
  });

  it('syncs a Jira project both ways: tickets, fields, transitions, comments and webhooks', async () => {
    const project = await ok('POST', '/case-projects', {
      as: admin,
      body: { key: 'CS', name: 'Customer support', sync: { connectionId: jiraConn, autoCreate: 'P2', projectKey: 'help', extraFields: { components: [{ name: 'Web' }] } } },
    });
    expect(project.sync).toMatchObject({ connectionId: jiraConn, autoCreate: 'P2', projectKey: 'HELP', statusMap: { closed: 'Done' } });

    await ok('POST', '/cases', { as: rita, body: { projectId: 'CS', title: 'Typo on the pricing page', priority: 'P3' } });
    await idle();
    expect((await getCase('CS-1')).ticketsList).toEqual([]);

    await ok('POST', '/cases', {
      as: rita,
      body: { projectId: 'CS', title: 'Refunds fail for EU cards', priority: 'P1', description: 'Refunds to EU cards return a 502.', labels: ['billing'] },
    });
    await idle();
    const issue = jira.issue('HELP-1');
    expect(issue.fields).toMatchObject({
      project: { key: 'HELP' },
      issuetype: { name: 'Task' },
      summary: '[CS-2] Refunds fail for EU cards',
      labels: ['billing', 'opsvorn'],
      priority: { name: 'Highest' },
      components: [{ name: 'Web' }],
    });
    expect(adfText(issue.fields.description).trim()).toBe('Refunds to EU cards return a 502.\n\nPriority: P1 (Critical)\nOpsvorn case CS-2: http://opsvorn.test/cases/CS-2');
    let detail = await getCase('CS-2');
    expect(detail.ticketsList).toEqual([
      expect.objectContaining({ connectionId: jiraConn, connectionName: 'Acme Jira', kind: 'jira', externalKey: 'HELP-1', url: `${jira.url}/browse/HELP-1`, status: 'To Do', error: null }),
    ]);
    expect(detail.activity.map((a: Json) => a.body)).toContain('Opsvorn opened HELP-1 in Jira');
    const ticketId = detail.ticketsList[0].id;

    // Status, title and priority go out as one field update plus a transition.
    let mark = jira.requests.length;
    await ok('PATCH', '/cases/CS-2', { as: rita, body: { status: 'in_progress', title: 'Refunds fail for EU debit cards', priority: 'P2' } });
    await idle();
    const writes = jira.requests.slice(mark).filter((r) => r.method !== 'GET');
    expect(writes.map((r) => `${r.method} ${r.path}`)).toEqual(['PUT /rest/api/3/issue/HELP-1', 'POST /rest/api/3/issue/HELP-1/transitions']);
    expect(writes[0]!.body).toEqual({ fields: { summary: '[CS-2] Refunds fail for EU debit cards', priority: { name: 'High' } } });
    expect(writes[1]!.body).toEqual({ transition: { id: '21' } });
    expect(issue.status).toBe('In Progress');
    expect((await getCase('CS-2')).ticketsList[0]).toMatchObject({ status: 'In Progress', error: null });

    mark = jira.requests.length;
    await ok('POST', '/cases/CS-2/comments', { as: rita, body: { body: 'Looping in the payments team.' } });
    await idle();
    expect(jira.requests.slice(mark).filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(jira.botComments('HELP-1')).toEqual(['[Opsvorn] Rita: Looping in the payments team.']);

    // A person's comment arrives once, however often the webhook fires; Opsvorn's own comments are ignored.
    const issueRef = (status: string) => ({ id: issue.id, key: 'HELP-1', fields: { status: { name: status, statusCategory: { key: JIRA_CATEGORY[status] } } } });
    const danaHook = { webhookEvent: 'comment_created', issue: issueRef('In Progress'), comment: jira.humanComment('HELP-1', 'Root cause is the 3DS callback timing out.') };
    let res = await jiraHook(jiraToken, danaHook);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, matched: 1 });
    expect((await jiraHook(jiraToken, danaHook)).json()).toEqual({ ok: true, matched: 1 });
    const echo = issue.comments.find((c) => c.author.accountId === 'acc-bot')!;
    expect((await jiraHook(jiraToken, { webhookEvent: 'comment_created', issue: issueRef('In Progress'), comment: echo })).statusCode).toBe(200);
    await idle();
    detail = await getCase('CS-2');
    expect(detail.commentsList.filter((c: Json) => c.source === 'jira')).toEqual([
      expect.objectContaining({ authorName: 'Dana Reyes', body: 'Root cause is the 3DS callback timing out.' }),
    ]);

    // Done in Jira closes the case, without echoing the change back.
    jira.setStatus('HELP-1', 'Done');
    mark = jira.requests.length;
    res = await jiraHook(jiraToken, {
      webhookEvent: 'jira:issue_updated',
      issue: issueRef('Done'),
      changelog: { items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
    });
    expect(res.json()).toEqual({ ok: true, matched: 1 });
    await idle();
    detail = await getCase('CS-2');
    expect(detail.status).toBe('closed');
    expect(detail.activity.map((a: Json) => a.body)).toContain('Jira closed the case (In progress → Closed)');
    expect(detail.ticketsList[0]).toMatchObject({ status: 'Done', error: null });
    expect(jira.requests.slice(mark).filter((r) => r.method !== 'GET')).toEqual([]);

    // Signatures, unknown tokens, other events and token rotation.
    res = await jiraHook(jiraToken, danaHook, 'not-the-secret');
    expect([res.statusCode, errorOf(res)]).toEqual([401, 'Bad webhook signature']);
    res = await jiraHook('no-such-token', danaHook);
    expect([res.statusCode, errorOf(res)]).toEqual([404, 'Webhook not found']);
    expect((await jiraHook(jiraToken, { webhookEvent: 'project_created', project: { key: 'NEW' } })).json()).toEqual({ ok: true, matched: 0 });
    const rotated = await ok('POST', `/case-connections/${jiraConn}/rotate-hook`, { as: admin });
    expect(tokenOf(rotated)).not.toBe(jiraToken);
    expect((await jiraHook(jiraToken, danaHook)).statusCode).toBe(404);
    jiraToken = tokenOf(rotated);
    expect((await jiraHook(jiraToken, danaHook)).json()).toEqual({ ok: true, matched: 1 });

    // Polling picks up comments the webhook missed, once.
    jira.humanComment('HELP-1', 'Deployed the fix to production.');
    await ok('POST', `/cases/CS-2/tickets/${ticketId}/refresh`, { as: rita });
    await ok('POST', `/cases/CS-2/tickets/${ticketId}/refresh`, { as: rita });
    await idle();
    detail = await getCase('CS-2');
    expect(
      detail.commentsList
        .filter((c: Json) => c.source === 'jira')
        .map((c: Json) => c.body)
        .sort(),
    ).toEqual(['Deployed the fix to production.', 'Root cause is the 3DS callback timing out.']);
    expect(detail.status).toBe('closed');

    // Linking an existing issue, and the conflicts around it.
    jira.create('HELP', { summary: 'Chargebacks export' });
    const cs3 = await ok('POST', '/cases', { as: rita, body: { projectId: 'CS', title: 'Chargeback export is empty', priority: 'P4' } });
    detail = await ok('POST', `/cases/${cs3.key}/tickets`, { as: rita, body: { externalKey: 'help-2' } });
    expect(detail.ticketsList).toEqual([expect.objectContaining({ externalKey: 'HELP-2', status: 'To Do', url: `${jira.url}/browse/HELP-2` })]);
    expect(detail.activity.map((a: Json) => a.body)).toContain('Rita linked HELP-2 in Jira');
    expect(await fails('POST', `/cases/${cs3.key}/tickets`, { as: rita, body: { externalKey: 'HELP-1' } })).toEqual({
      status: 409,
      message: 'CS-3 already syncs with HELP-2; unlink it first',
    });
    expect(await fails('POST', '/cases/CS-1/tickets', { as: rita, body: { externalKey: 'HELP-1' } })).toEqual({ status: 409, message: 'HELP-1 is already linked to CS-2' });
    const missing = await fails('POST', '/cases/CS-1/tickets', { as: rita, body: { externalKey: 'HELP-99' } });
    expect(missing).toEqual({ status: 400, message: `Jira: HTTP 404 from ${jira.host}: Issue does not exist or you do not have permission to see it.` });
    expect((await getCase('CS-1')).activity.map((a: Json) => a.body)).toContainEqual(expect.stringMatching(/^Could not open a Jira ticket: HTTP 404/));
    // One unknown issue says nothing about the connection.
    expect((await ok<Json[]>('GET', '/case-connections', { as: admin })).find((c) => c.id === jiraConn)).toMatchObject({ status: 'ok', lastError: null });

    // A workflow without the transition leaves the ticket where it is, with a note.
    jira.state.noTransitions = true;
    await ok('PATCH', `/cases/${cs3.key}`, { as: rita, body: { status: 'in_progress' } });
    await idle();
    jira.state.noTransitions = false;
    detail = await getCase(cs3.key);
    expect(detail.ticketsList[0]).toMatchObject({ status: 'To Do', error: 'No Jira transition to "In Progress" from the current status' });
    detail = await ok('DELETE', `/cases/${cs3.key}/tickets/${detail.ticketsList[0].id}`, { as: rita });
    expect(detail.ticketsList).toEqual([]);
  }, 60_000);

  it('syncs a ServiceNow project: records, states, work notes, the business rule and journal polling', async () => {
    await ok('POST', '/case-projects', {
      as: admin,
      body: { key: 'IT', name: 'IT service desk', sync: { connectionId: snConn, autoCreate: 'P2', assignmentGroup: 'Service Desk' } },
    });
    const it1 = await ok('POST', '/cases', { as: rita, body: { projectId: 'IT', title: 'VPN drops every hour', priority: 'P2' } });
    await idle();
    expect(servicenow.records).toHaveLength(1);
    const rec = servicenow.records[0]!;
    expect(rec.fields).toEqual({
      short_description: '[IT-1] VPN drops every hour',
      description: 'VPN drops every hour\n\nOpsvorn case IT-1: http://opsvorn.test/cases/IT-1',
      correlation_id: `opsvorn:case:${it1.id}`,
      correlation_display: 'Opsvorn',
      urgency: '1',
      impact: '2',
      assignment_group: 'Service Desk',
      category: 'network',
    });
    let detail = await getCase('IT-1');
    expect(detail.ticketsList).toEqual([
      expect.objectContaining({
        kind: 'servicenow',
        externalKey: rec.number,
        status: '1',
        url: `${servicenow.url}/nav_to.do?uri=${encodeURIComponent(`incident.do?sys_id=${rec.sys_id}`)}`,
      }),
    ]);
    const ticketId = detail.ticketsList[0].id;

    await ok('PATCH', '/cases/IT-1', { as: rita, body: { status: 'in_progress' } });
    await idle();
    expect(rec.patches.at(-1)).toEqual({ state: '2' });
    await ok('POST', '/cases/IT-1/comments', { as: rita, body: { body: 'Collected logs from the client.' } });
    await idle();
    expect(rec.patches.at(-1)).toEqual({ work_notes: '[Opsvorn] Rita: Collected logs from the client.' });

    // The business rule sends journal entries with their header; replays and Opsvorn's own notes are ignored.
    const samHook = {
      sys_id: rec.sys_id,
      number: rec.number,
      state: '2',
      comments: '2026-12-14 09:30:00 - Sam Agent (Additional comments)\nThe tunnel flaps when the DHCP lease renews.\n',
      updated_by: 'sam.agent',
    };
    expect((await snHook(snToken, samHook)).json()).toEqual({ ok: true, matched: 1 });
    expect((await snHook(snToken, samHook)).json()).toEqual({ ok: true, matched: 1 });
    const badToken = await snHook(snToken, samHook, 'wrong');
    expect([badToken.statusCode, errorOf(badToken)]).toEqual([401, 'Bad webhook token']);
    await snHook(snToken, { sys_id: rec.sys_id, number: rec.number, state: '2', work_notes: '[Opsvorn] Rita: Collected logs from the client.', updated_by: 'opsvorn.integration' });
    await snHook(snToken, { sys_id: rec.sys_id, number: rec.number, state: '2', comments: 'Ticket auto-assigned.', updated_by: 'opsvorn.integration' });
    await idle();
    detail = await getCase('IT-1');
    expect(detail.commentsList.filter((c: Json) => c.source === 'servicenow')).toEqual([
      expect.objectContaining({ authorName: 'Sam Agent', body: 'The tunnel flaps when the DHCP lease renews.' }),
    ]);

    // Polling the journal finds what the business rule missed; entries already imported keep one copy.
    servicenow.addJournal(rec.sys_id, 'sam.agent', 'The tunnel flaps when the DHCP lease renews.');
    servicenow.addJournal(rec.sys_id, 'beth.tech', 'Replaced the router firmware.', 'work_notes');
    await ok('POST', `/cases/IT-1/tickets/${ticketId}/refresh`, { as: rita });
    await ok('POST', `/cases/IT-1/tickets/${ticketId}/refresh`, { as: rita });
    await idle();
    detail = await getCase('IT-1');
    expect(
      detail.commentsList
        .filter((c: Json) => c.source === 'servicenow')
        .map((c: Json) => `${c.authorName}: ${c.body}`)
        .sort(),
    ).toEqual(['Sam Agent: The tunnel flaps when the DHCP lease renews.', 'beth.tech: Replaced the router firmware.']);
    expect(detail.status).toBe('in_progress');

    await ok('PATCH', '/cases/IT-1', { as: rita, body: { status: 'closed' } });
    await idle();
    expect(rec.patches.at(-1)).toEqual({ state: '6', close_code: 'Solution provided', close_notes: 'Closed in Opsvorn (IT-1) by Rita' });

    // Reopened in ServiceNow: the case follows and nothing is sent back.
    const patches = rec.patches.length;
    rec.state = '2';
    expect((await snHook(snToken, { sys_id: rec.sys_id, number: rec.number, state: '2', updated_by: 'sam.agent' })).json()).toEqual({ ok: true, matched: 1 });
    await idle();
    detail = await getCase('IT-1');
    expect(detail.status).toBe('in_progress');
    expect(detail.activity.map((a: Json) => a.body)).toContain('ServiceNow reopened the case (Closed → In progress)');
    expect(detail.ticketsList[0]).toMatchObject({ status: '2', error: null });
    expect(rec.patches).toHaveLength(patches);
  }, 60_000);

  it('opens a bridge, a Slack channel and a Teams card when an incident is declared', async () => {
    inc1 = await ok('POST', '/incidents', {
      as: owner,
      body: { title: 'Checkout latency spike', severity: 'SEV-2', summary: 'p99 checkout latency is above 4 s.', commanderId: owner.id, page: { userIds: [rita.id] } },
    });
    await idle();
    expect(inc1.key).toBe('INC-1');
    const bridgeUrl = 'https://zoom.example.com/j/1?pwd=checkout-latency-spike';

    const integ = await integrations(inc1.id);
    expect(integ.bridge).toMatchObject({ url: bridgeUrl, provider: 'zoom', dialIn: '+1 555 0100' });
    expect(integ.slack).toMatchObject({ channelId: C1, name: '#inc-1-checkout-latency-spike', url: `https://acme.slack.com/archives/${C1}`, status: 'active', error: null });
    expect(integ.teams).toEqual([expect.objectContaining({ name: 'Ops Teams', status: 'active', error: null })]);
    expect(integ.tickets).toEqual([]);
    expect(integ.available).toMatchObject({ slack: true, bridge: true, teams: true });
    expect(integ.available.ticketConnections.map((c: Json) => c.name).sort()).toEqual(['Acme Jira', 'Acme ServiceNow']);

    // The bridge opens before anyone is paged, so the page carries it.
    const pages = await pagesOf('INC-1');
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.some((a) => a.details.includes(`Join the bridge: ${bridgeUrl}`))).toBe(true);

    const ch = slackApi.channel(C1);
    expect(ch).toMatchObject({ name: 'inc-1-checkout-latency-spike', is_private: false, topic: 'INC-1 · SEV-2 · Checkout latency spike' });
    expect(ch.invited).toEqual(expect.arrayContaining(['UONCALL', 'UOWNER']));
    expect(ch.invited).not.toContain('UBOT');
    expect(ch.invited).not.toContain('not-an-id');
    const brief = ch.messages[0]!;
    expect(brief.text).toBe('INC-1: Checkout latency spike (SEV-2)');
    const briefText = JSON.stringify(brief.blocks);
    expect(briefText).toContain('*Commander:* Olive Owner');
    expect(briefText).toContain(`*Bridge:* <${bridgeUrl}|join the call>`);
    expect(briefText).toContain('*Summary:* p99 checkout latency is above 4 s.');
    expect(ch.pins).toEqual([brief.ts]);
    expect(slackApi.channelByName('incidents')!.messages.map((m) => m.text)).toEqual([
      `:large_orange_circle: *INC-1* (SEV-2) declared: Checkout latency spike. Join <#${C1}>.`,
    ]);

    const declared = teams.cards.find((c) => cardTitle(c) === '🚨 INC-1 declared: Checkout latency spike')!;
    expect(declared).toBeDefined();
    expect(cardSubtitle(declared)).toBeNull();
    expect(cardFacts(declared)).toEqual({ Severity: 'SEV-2', State: 'Active', Commander: 'Olive Owner', Bridge: bridgeUrl });
    expect(cardText(declared)).toBe('p99 checkout latency is above 4 s.');

    const bodies = await timelineBodies(inc1.id);
    expect(bodies).toContain('Opsvorn opened the Zoom bridge (dial-in +1 555 0100)');
    expect(bodies).toContain('Opsvorn opened the Slack channel #inc-1-checkout-latency-spike');
  }, 60_000);

  it('mirrors incident updates to Slack and Teams, retrying a failed Teams post with the next update', async () => {
    const ch = slackApi.channel(C1);
    await ok('PATCH', `/incidents/${inc1.id}`, { as: owner, body: { state: 'stable' } });
    await idle();
    expect(ch.messages.at(-1)!.text).toBe(':traffic_light: Olive Owner changed the state from Active to Stable');
    const card = teams.cards.at(-1)!;
    expect(cardTitle(card)).toBe('ℹ️ INC-1: Checkout latency spike');
    expect(cardSubtitle(card)).toBe('SEV-2 · Stable');
    expect(cardText(card)).toBe('- Olive Owner changed the state from Active to Stable');

    teams.state.fail = true;
    const sent = teams.cards.length;
    await ok('PATCH', `/incidents/${inc1.id}`, { as: owner, body: { severity: 'SEV-1' } });
    await idle();
    teams.state.fail = false;
    expect(ch.messages.at(-1)!.text).toBe(':rotating_light: Olive Owner raised the severity from SEV-2 to SEV-1');
    expect(teams.cards).toHaveLength(sent);
    let integ = await integrations(inc1.id);
    expect(integ.teams[0]).toMatchObject({ status: 'active', error: `HTTP 500 from ${teams.host}: flow failed` });

    await ok('POST', `/incidents/${inc1.id}/updates`, { as: owner, body: { status: 'monitoring', message: 'Rolled back the cache change.' } });
    await idle();
    expect(ch.messages.at(-1)!.text).toBe(':mega: Olive Owner posted a status update (Monitoring): Rolled back the cache change.');
    expect(teams.cards).toHaveLength(sent + 1);
    expect(cardSubtitle(teams.cards.at(-1)!)).toBe('SEV-1 · Stable');
    expect(cardText(teams.cards.at(-1)!)).toBe(
      '- Olive Owner raised the severity from SEV-2 to SEV-1\n- Olive Owner posted a status update (Monitoring): Rolled back the cache change.',
    );
    integ = await integrations(inc1.id);
    expect(integ.teams[0].error).toBeNull();
  }, 60_000);

  it('runs slash commands and copies pinned Slack messages to the timeline', async () => {
    const form = slashForm('help', 'UOWNER', C1);
    let res = await slackSigned('/integrations/slack/commands', form, { form: true, secret: 'not-the-secret' });
    expect([res.statusCode, res.json()]).toEqual([401, { error: 'Bad Slack signature' }]);
    res = await slackSigned('/integrations/slack/commands', form, { form: true, ts: Math.floor(Date.now() / 1000) - 600 });
    expect(res.statusCode).toBe(401);

    // Replies name the command the workspace uses.
    for (const command of ['/opsvorn', '/oncall']) {
      const reply = await slackSigned('/integrations/slack/commands', slashForm('help', 'UOWNER', C1, command), { form: true });
      expect(reply.json().text).toContain(`\`${command} declare <title> [sev1-5]\``);
    }

    const here = { channel: C1 };
    expect((await slash('help', here)).text).toMatch(/^\*Opsvorn incident commands\*\n/);
    expect((await slash('', here)).text).toMatch(/^\*Opsvorn incident commands\*\n/);
    expect(await slash('note Rolled back by <@URITA>', here)).toEqual({ response_type: 'ephemeral', text: ':memo: Added to the INC-1 timeline.' });
    // A number at the start of a note is part of the note, not an incident reference.
    expect(await slash('note 42 is the answer', here)).toEqual({ response_type: 'ephemeral', text: ':memo: Added to the INC-1 timeline.' });
    expect((await slash('note', here)).text).toBe('Usage: `/opsvorn note <text>`');
    let bodies = await timelineBodies(inc1.id);
    expect(bodies).toContain('Rolled back by @Rita');
    expect(bodies).toContain('42 is the answer');

    expect((await slash('status monitoring', here)).text).toBe('A status update needs a message: `/opsvorn status monitoring Fix deployed, watching error rates`');
    expect((await slash('status bogus', here)).text).toBe('Usage: `/opsvorn status <active|stable|resolved> [message]`');
    expect(await slash('status identified Bad deploy found', here)).toEqual({
      response_type: 'in_channel',
      text: ':mega: Olive Owner posted an identified update on INC-1: Bad deploy found',
    });
    expect(await slash('status active', here)).toEqual({ response_type: 'in_channel', text: ':traffic_light: Olive Owner set INC-1 to Active' });
    // Outside an incident channel the incident goes first.
    expect(await slash('status INC-1 stable All good')).toEqual({ response_type: 'in_channel', text: ':traffic_light: Olive Owner set INC-1 to Stable: All good' });
    expect(await slash('status stable')).toEqual({
      response_type: 'ephemeral',
      text: 'Run this in an incident channel, or name the incident: `/opsvorn status INC-42 stable`.',
    });
    expect(await slash('sev 2', here)).toEqual({ response_type: 'in_channel', text: ':large_orange_circle: Olive Owner changed INC-1 to SEV-2 (Major)' });
    expect((await slash('sev 9', here)).text).toBe('Usage: `/opsvorn sev <1-5>`');

    expect((await slash('role commander <@UGUEST|gus>', here)).text).toBe('Gus Guest has no Opsvorn account with the same email.');
    expect(await slash('role communications <@URITA|rita>', here)).toEqual({ response_type: 'in_channel', text: ':bust_in_silhouette: Rita is now Communications lead of INC-1' });
    expect(await slash('role commander <@URITA>', here)).toEqual({ response_type: 'in_channel', text: ':bust_in_silhouette: Rita is now the commander of INC-1' });
    expect((await slash('role janitor <@URITA>', here)).text).toBe('Unknown role. Roles: commander, communications_lead, operations_lead');
    expect((await slash('role commander', here)).text).toBe('Usage: `/opsvorn role <commander|role> @person`');
    expect((await slash('dance', here)).text).toMatch(/^Unknown command "dance"\.\n\*Opsvorn incident commands\*/);

    bodies = await timelineBodies(inc1.id);
    expect(bodies).toEqual(
      expect.arrayContaining([
        'Olive Owner posted a status update (Identified): Bad deploy found',
        'Olive Owner changed the state from Stable to Active',
        'All good',
        'Olive Owner lowered the severity from SEV-1 to SEV-2',
        'Olive Owner assigned Rita as Communications lead',
        'Olive Owner made Rita the incident commander',
      ]),
    );
    const ch = slackApi.channel(C1);
    expect(ch.messages.map((m) => m.text)).toEqual(
      expect.arrayContaining([':bust_in_silhouette: Olive Owner made Rita the incident commander', ':rotating_light: Olive Owner lowered the severity from SEV-1 to SEV-2']),
    );

    // Events: the URL check, :pushpin: reactions and pins.
    res = await slackSigned('/integrations/slack/events', JSON.stringify({ type: 'url_verification', challenge: 'abc123' }));
    expect(res.json()).toEqual({ challenge: 'abc123' });
    const ts = slackApi.say(C1, 'URITA', 'Error rate is back to baseline <https://grafana.example.com/d/1|dashboard>');
    await slackEvent({ type: 'reaction_added', user: 'UOWNER', reaction: 'pushpin', item: { type: 'message', channel: C1, ts } });
    await slackEvent({ type: 'reaction_added', user: 'UOWNER', reaction: 'round_pushpin', item: { type: 'message', channel: C1, ts } });
    const guestTs = slackApi.say(C1, 'UGUEST', 'Customer reports are dropping off');
    await slackEvent({ type: 'pin_added', user: 'URITA', channel_id: C1, item: { type: 'message', channel: C1, message: { ts: guestTs, user: 'UGUEST', text: 'Customer reports are dropping off' } } });
    const mirrored = ch.messages.find((m) => m.text.startsWith(':traffic_light:'))!;
    await slackEvent({ type: 'reaction_added', user: 'UOWNER', reaction: 'pushpin', item: { type: 'message', channel: C1, ts: mirrored.ts } });
    const randomTs = slackApi.say('CRANDOM', 'URITA', 'Lunch?');
    await slackEvent({ type: 'reaction_added', user: 'UOWNER', reaction: 'pushpin', item: { type: 'message', channel: 'CRANDOM', ts: randomTs } });
    await slackEvent({ type: 'reaction_added', user: 'UOWNER', reaction: 'thumbsup', item: { type: 'message', channel: C1, ts } });
    const fromSlack = (await timeline(inc1.id)).filter((e) => e.meta?.source === 'slack' && e.type === 'note');
    expect(fromSlack.map((e) => e.body)).toEqual([
      'Rita in Slack: Error rate is back to baseline dashboard (https://grafana.example.com/d/1)',
      'Gus Guest in Slack: Customer reports are dropping off',
    ]);
    expect(fromSlack[0]!.meta).toMatchObject({ url: `https://acme.slack.com/archives/${C1}/p${ts.replace('.', '')}`, pinnedBy: 'UOWNER' });

    // Declaring from Slack opens exactly one channel, and resolving there archives it.
    expect(await slash('declare Search results empty sev3')).toEqual({
      response_type: 'in_channel',
      text: ':large_yellow_circle: Olive Owner declared *INC-2* (SEV-3): Search results empty. An incident channel is on its way.',
    });
    const second = slackApi.channels.filter((c) => c.name.startsWith('inc-2-'));
    expect(second.map((c) => c.name)).toEqual(['inc-2-search-results-empty']);
    expect(second[0]!.invited).toContain('UOWNER');
    expect(await slash('resolve All clear', { channel: second[0]!.id })).toEqual({ response_type: 'in_channel', text: ':white_check_mark: Olive Owner resolved INC-2: All clear' });
    expect(second[0]!.archived).toBe(true);
    expect(second[0]!.messages.at(-1)!.text).toBe(':white_check_mark: INC-2 is resolved. This channel is being archived; the timeline stays in Opsvorn.');
    expect((await integrations('INC-2')).slack).toMatchObject({ status: 'archived' });

    expect(await slash('status resolved', here)).toEqual({ response_type: 'in_channel', text: ':traffic_light: Olive Owner set INC-1 to Resolved' });
    expect(ch.archived).toBe(true);
    expect((await integrations(inc1.id)).slack).toMatchObject({ status: 'archived' });
    const lastCard = [...teams.cards].reverse().find((c) => cardTitle(c).includes('INC-1'))!;
    expect(cardTitle(lastCard)).toBe('✅ INC-1: Checkout latency spike');
  }, 90_000);

  it('opens, mirrors and closes a Jira ticket for a SEV-1 incident', async () => {
    const inc3 = await ok('POST', '/incidents', {
      as: owner,
      body: { title: 'Payments API down', severity: 'SEV-1', summary: 'All card payments fail with 503.', commanderId: owner.id, tags: ['payments'] },
    });
    await idle();
    expect(inc3.key).toBe('INC-3');
    const ops1 = jira.issue('OPS-1');
    expect(ops1.fields).toMatchObject({
      project: { key: 'OPS' },
      issuetype: { name: 'Task' },
      summary: '[INC-3] Payments API down',
      labels: ['opsvorn', 'incident', 'payments'],
      priority: { name: 'Highest' },
    });
    expect(adfText(ops1.fields.description).trim()).toBe('All card payments fail with 503.\n\nSeverity: SEV-1\n\nOpsvorn incident INC-3: http://opsvorn.test/incidents/INC-3');
    expect(await timelineBodies(inc3.id)).toContain('Opsvorn opened Jira OPS-1');
    let integ = await integrations(inc3.id);
    expect(integ.tickets).toEqual([expect.objectContaining({ kind: 'jira', externalKey: 'OPS-1', status: 'To Do', error: null })]);
    expect(integ.slack).toMatchObject({ name: '#inc-3-payments-api-down', status: 'active' });

    await ok('PATCH', `/incidents/${inc3.id}`, { as: owner, body: { state: 'stable' } });
    await idle();
    expect(jira.botComments('OPS-1')).toEqual(['[Opsvorn] INC-3 update\n- Olive Owner changed the state from Active to Stable']);

    jira.state.failComments = true;
    await ok('POST', `/incidents/${inc3.id}/updates`, { as: owner, body: { status: 'identified', message: 'A certificate rotation went wrong.' } });
    await idle();
    jira.state.failComments = false;
    integ = await integrations(inc3.id);
    expect(integ.tickets[0].error).toBe(`HTTP 500 from ${jira.host}: Comment service unavailable`);
    await ok('PATCH', `/incidents/${inc3.id}`, { as: owner, body: { severity: 'SEV-2' } });
    await idle();
    expect(jira.botComments('OPS-1')).toEqual([
      '[Opsvorn] INC-3 update\n- Olive Owner changed the state from Active to Stable',
      '[Opsvorn] INC-3 update\n- Olive Owner posted a status update (Identified): A certificate rotation went wrong.\n- Olive Owner lowered the severity from SEV-1 to SEV-2',
    ]);
    expect((await integrations(inc3.id)).tickets[0].error).toBeNull();

    // Jira comments and status changes land on the incident timeline.
    const ref = (status: string) => ({ id: ops1.id, key: 'OPS-1', fields: { status: { name: status, statusCategory: { key: JIRA_CATEGORY[status] } } } });
    let res = await jiraHook(jiraToken, { webhookEvent: 'comment_created', issue: ref('To Do'), comment: jira.humanComment('OPS-1', 'Certificate renewed on the load balancer.') });
    expect(res.json()).toEqual({ ok: true, matched: 1 });
    const echo = ops1.comments.find((c) => c.author.accountId === 'acc-bot')!;
    await jiraHook(jiraToken, { webhookEvent: 'comment_created', issue: ref('To Do'), comment: echo });
    jira.setStatus('OPS-1', 'In Progress');
    res = await jiraHook(jiraToken, {
      webhookEvent: 'jira:issue_updated',
      issue: ref('In Progress'),
      changelog: { items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
    });
    expect(res.json()).toEqual({ ok: true, matched: 1 });
    await idle();
    const bodies = await timelineBodies(inc3.id);
    expect(bodies).toContain('Dana Reyes on Jira OPS-1: Certificate renewed on the load balancer.');
    expect(bodies).toContain('Jira OPS-1 moved to In Progress');
    expect(bodies.filter((b) => b.includes('on Jira OPS-1:'))).toHaveLength(1);

    await ok('PATCH', `/incidents/${inc3.id}`, { as: owner, body: { state: 'resolved' } });
    await idle();
    expect(ops1.status).toBe('Done');
    expect(jira.botComments('OPS-1').at(-1)).toMatch(/^\[Opsvorn\] INC-3 update\n- Olive Owner changed the state from Stable to Resolved/);
    expect((await integrations(inc3.id)).tickets[0]).toMatchObject({ status: 'Done', error: null });
    expect(slackApi.channelByName('inc-3-payments-api-down')!.archived).toBe(true);
  }, 60_000);

  it('adds and removes integrations by hand, and pages stop pointing at removed ones', async () => {
    const inc4 = await ok('POST', '/incidents', { as: owner, body: { title: 'Search reindex slow', severity: 'SEV-4', commanderId: owner.id } });
    await idle();
    expect(inc4.key).toBe('INC-4');
    let integ = await integrations(inc4.id);
    expect(integ).toMatchObject({ slack: null, bridge: null, tickets: [] });
    expect(integ.teams).toEqual([expect.objectContaining({ status: 'active' })]);

    const url = `/incidents/${inc4.id}/integrations`;
    integ = await ok('POST', url, { as: rita, body: { kind: 'bridge' } });
    expect(integ.bridge).toMatchObject({ url: 'https://zoom.example.com/j/4?pwd=search-reindex-slow', provider: 'zoom', dialIn: '+1 555 0100' });
    expect((await ok('POST', url, { as: rita, body: { kind: 'bridge' } })).bridge.id).toBe(integ.bridge.id);
    expect((await timelineBodies(inc4.id)).filter((b) => b.startsWith('Rita opened the Zoom bridge'))).toEqual(['Rita opened the Zoom bridge (dial-in +1 555 0100)']);

    slackApi.state.failCreate = true;
    expect(await fails('POST', url, { as: rita, body: { kind: 'slack' } })).toEqual({ status: 400, message: 'Slack: Slack conversations.create: restricted_action' });
    slackApi.state.failCreate = false;
    integ = await ok('POST', url, { as: rita, body: { kind: 'slack' } });
    expect(integ.slack).toMatchObject({ name: '#inc-4-search-reindex-slow', status: 'active', error: null });
    expect((await ok<Json[]>('GET', '/case-connections', { as: admin })).find((c) => c.id === slackConn)).toMatchObject({ status: 'ok', lastError: null });

    integ = await ok('POST', url, { as: rita, body: { kind: 'ticket', connectionId: snConn } });
    const rec = servicenow.records.at(-1)!;
    expect(rec.fields).toMatchObject({ short_description: '[INC-4] Search reindex slow', urgency: '3', impact: '2', correlation_id: `opsvorn:incident:${inc4.id}`, category: 'network' });
    expect(integ.tickets).toEqual([expect.objectContaining({ kind: 'servicenow', externalKey: rec.number, status: '1' })]);

    expect((await fails('POST', url, { as: viewer, body: { kind: 'bridge' } })).status).toBe(403);
    expect(await fails('POST', url, { as: rita, body: { kind: 'ticket' } })).toEqual({ status: 400, message: 'Pick a Jira or ServiceNow connection' });
    expect(await fails('POST', url, { as: rita, body: { kind: 'teams', connectionId: slackConn } })).toEqual({ status: 400, message: 'That is not a teams connection' });

    for (const id of [integ.bridge.id, integ.slack.id, integ.teams[0].id, integ.tickets[0].id]) await ok('DELETE', `${url}/${id}`, { as: rita });
    await idle();
    integ = await integrations(inc4.id);
    expect(integ).toMatchObject({ slack: null, bridge: null, teams: [], tickets: [] });
    expect(slackApi.channelByName('inc-4-search-reindex-slow')!.archived).toBe(true);
    expect(await timelineBodies(inc4.id)).toEqual(
      expect.arrayContaining([
        'Rita removed the Zoom bridge',
        'Rita removed the Slack channel #inc-4-search-reindex-slow (archived)',
        'Rita removed Teams updates (Ops Teams)',
        `Rita unlinked ticket ${rec.number}`,
      ]),
    );
    expect(await fails('DELETE', `${url}/00000000-0000-0000-0000-000000000000`, { as: rita })).toEqual({ status: 404, message: 'Integration not found' });

    await ok('POST', `/incidents/${inc4.id}/responders`, { as: rita, body: { userIds: [ana.id], message: 'Can you look at the indexer?' } });
    await idle();
    const pages = await pagesOf('INC-4');
    expect(pages).toHaveLength(1);
    expect(pages[0]!.details).toContain('Can you look at the indexer?');
    expect(pages[0]!.details).not.toMatch(/Join the bridge|War room/);
  }, 60_000);

  it('keeps private incidents private in Slack and Teams', async () => {
    const inc5 = await ok('POST', '/incidents', {
      as: owner,
      body: { title: 'Payroll export leak', severity: 'SEV-2', summary: 'Payroll CSVs were readable by all staff.', commanderId: owner.id, private: true },
    });
    await idle();
    expect(inc5.key).toBe('INC-5');
    const ch = slackApi.channelByName('inc-5-payroll-export-leak')!;
    expect(ch.is_private).toBe(true);
    expect(slackApi.channelByName('incidents')!.messages.some((m) => m.text.includes('INC-5'))).toBe(false);
    const card = teams.cards.find((c) => cardTitle(c) === '🚨 INC-5 declared: Payroll export leak')!;
    expect(cardSubtitle(card)).toBe('Private incident');
    expect(cardText(card)).toBeNull();
    expect(await slash('status stable', { user: 'UGUEST', channel: ch.id })).toEqual({
      response_type: 'ephemeral',
      text: 'INC-5 is private; link your Slack email to an Opsvorn account first.',
    });
    expect(await slash('status stable', { user: 'UOWNER', channel: ch.id })).toEqual({ response_type: 'in_channel', text: ':traffic_light: Olive Owner set INC-5 to Stable' });
  }, 60_000);
});

describe('Jira Data Center', () => {
  it('uses REST v2 with a personal access token and plain-text bodies', async () => {
    const dc = await fakeServer((r) => {
      if (r.headers.authorization !== 'Bearer dc-pat') return { status: 401, body: { errorMessages: ['Unauthorized'] } };
      if (r.method === 'GET' && r.path === '/rest/api/2/myself') return { body: { name: 'opsvorn', key: 'JIRAUSER10100', displayName: 'Opsvorn Bot' } };
      if (r.method === 'POST' && r.path === '/rest/api/2/issue') return { status: 201, body: { id: '10001', key: 'OPS-7' } };
      if (r.method === 'POST' && r.path === '/rest/api/2/issue/OPS-7/comment') return { status: 201, body: { id: '300' } };
      return { status: 404, body: { errorMessages: ['Not found'] } };
    });
    try {
      const conn: OpenConnection = { row: {} as OpenConnection['row'], kind: 'jira', config: { baseUrl: dc.url, authType: 'bearer' }, secrets: { apiToken: 'dc-pat' } };
      expect(await jiraTest(conn)).toEqual({ accountId: 'JIRAUSER10100', displayName: 'Opsvorn Bot' });
      const issue = await jiraCreateIssue(conn, { projectKey: 'OPS', issueType: 'Task', summary: '[OPS-1] Disk full', description: 'Details: https://opsvorn.test/cases/OPS-1' });
      expect(issue).toEqual({ id: '10001', key: 'OPS-7', url: `${dc.url}/browse/OPS-7` });
      expect(await jiraComment(conn, 'OPS-7', '[Opsvorn] Ada: on it')).toBe('300');
      expect(dc.requests[1]!.body.fields.description).toBe('Details: https://opsvorn.test/cases/OPS-1');
      expect(dc.requests[2]!.body).toEqual({ body: '[Opsvorn] Ada: on it' });
    } finally {
      await dc.close();
    }
  });
});
