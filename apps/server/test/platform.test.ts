// Integration tests for enterprise identity and governance: custom roles, scoped / team / service
// account API keys, teams, two-factor authentication, sessions and the security policy, OpenID
// Connect single sign-on against a fake identity provider, SCIM 2.0 provisioning, the audit trail
// (filters, export, webhook and syslog streams, retention) and the access review.
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { base32Decode, totp } from '../src/auth/totp';
import { apiKeys, auditLog, auditStreams, sessions } from '../src/db/schema';
import { deliverAuditStreams, pruneAudit, recordAudit } from '../src/platform/audit';
import { findApiArea } from '../src/shared/platform';

type Json = Record<string, any>;
interface Account {
  id: string;
  email: string;
  password: string;
  cookie: string;
}
interface CallOptions {
  body?: unknown;
  as?: Account | string;
  token?: string;
  headers?: Record<string, string>;
}

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let admin: Account;
let responder: Account;
let viewer: Account;

function cookieNamed(res: LightMyRequestResponse, name: string): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith(`${name}=`) && !c.startsWith(`${name}=;`));
  if (!found) throw new Error(`no ${name} cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}
const cookieOf = (res: LightMyRequestResponse) => cookieNamed(res, 'opsvorn_session');

function call(method: string, url: string, opts: CallOptions = {}) {
  const cookie = typeof opts.as === 'string' ? opts.as : opts.as?.cookie;
  return opsvorn.app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') ? url : `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    },
  });
}

async function ok<T = Json>(method: string, url: string, opts: CallOptions = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : undefined) as T;
}

async function status(method: string, url: string, opts: CallOptions = {}): Promise<number> {
  return (await call(method, url, opts)).statusCode;
}

/** Status and error message, for asserting why something was refused. */
async function refused(method: string, url: string, opts: CallOptions = {}): Promise<{ status: number; error: string }> {
  const res = await call(method, url, opts);
  const body = res.body ? (res.json() as Json) : {};
  return { status: res.statusCode, error: String(body.error ?? body.message ?? body.detail ?? '') };
}

async function login(email: string, password: string): Promise<string> {
  const res = await call('POST', '/auth/login', { body: { email, password } });
  expect(res.statusCode, res.body).toBe(200);
  return cookieOf(res);
}

async function addUser(name: string, role: 'admin' | 'responder' | 'viewer', extra: Json = {}): Promise<Account> {
  const email = `${name.toLowerCase()}@example.com`;
  const password = `${name.toLowerCase()}-password`;
  const { user } = await ok('POST', '/users', { as: owner, body: { name, email, role, password, ...extra } });
  return { id: user.id, email, password, cookie: await login(email, password) };
}

async function member(id: string): Promise<Json | undefined> {
  return (await ok<Json[]>('GET', '/users?all=1', { as: owner })).find((u) => u.id === id);
}

async function createMonitor(name: string, tags: string[] = []): Promise<string> {
  const m = await ok('POST', '/monitors', { as: owner, body: { type: 'tcp', name, tags, config: { host: 'db.internal', port: 5432 } } });
  return m.id;
}

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const close = (server: http.Server | net.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', {
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  expect(res.statusCode).toBe(200);
  owner = { id: res.json().user.id, email: 'owner@example.com', password: 'owner-password', cookie: cookieOf(res) };
  admin = await addUser('Adam', 'admin');
  responder = await addUser('Rita', 'responder');
  viewer = await addUser('Vic', 'viewer');
});

afterAll(async () => {
  await opsvorn?.close();
});

// ---------------------------------------------------------------------------------------------

describe('custom roles', () => {
  let triager: Account;
  let roleId: string;

  it('lists the permission catalog and built-in roles', async () => {
    const catalog = await ok('GET', '/permissions', { as: viewer });
    expect(catalog.permissions.map((p: Json) => p.id)).toEqual(expect.arrayContaining(['monitors.read', 'alerts.ack', 'audit.read', 'sso.write']));
    expect(catalog.builtIn.viewer).not.toContain('alerts.ack');
    expect(catalog.mine).toContain('users.read');
    expect(catalog.mine).not.toContain('users.write');
    const roles = await ok<Json[]>('GET', '/roles', { as: viewer });
    expect(roles.filter((r) => r.builtIn).map((r) => r.id)).toEqual(['viewer', 'responder', 'admin', 'owner']);
  });

  it('creates a role and confines its members to its permissions', async () => {
    const res = await call('POST', '/roles', {
      as: owner,
      body: { name: 'Alert triager', description: 'Acknowledges alerts', permissions: ['workspace.read', 'monitors.read', 'alerts.read', 'alerts.ack'] },
    });
    expect(res.statusCode).toBe(201);
    roleId = res.json().id;
    expect(await status('POST', '/roles', { as: owner, body: { name: 'alert TRIAGER', permissions: ['workspace.read'] } })).toBe(409);
    expect(await status('POST', '/roles', { as: owner, body: { name: 'Admin', permissions: ['workspace.read'] } })).toBe(409);
    expect(await status('POST', '/roles', { as: owner, body: { name: 'Bogus', permissions: ['nope.read'] } })).toBe(400);
    expect(await status('POST', '/roles', { as: responder, body: { name: 'Sneaky', permissions: ['workspace.read'] } })).toBe(403);

    triager = await addUser('Tess', 'viewer', { customRoleId: roleId });
    const me = await ok('GET', '/auth/me', { as: triager });
    expect(me.customRoleName).toBe('Alert triager');
    expect(me.permissions).toEqual(expect.arrayContaining(['alerts.ack']));

    expect(await status('GET', '/monitors', { as: triager })).toBe(200);
    const denied = await refused('POST', '/monitors', { as: triager, body: { type: 'tcp', name: 'x', config: { host: 'h', port: 1 } } });
    expect(denied.status).toBe(403);
    expect(denied.error).toContain('monitors.write');
    expect((await refused('GET', '/users/directory', { as: triager })).error).toContain('users.read');
    expect(await status('GET', '/audit', { as: triager })).toBe(403);

    const listed = (await ok<Json[]>('GET', '/roles', { as: owner })).find((r) => r.id === roleId);
    expect(listed).toMatchObject({ memberCount: 1, builtIn: false });
  });

  it('role managers cannot hand out permissions they do not hold', async () => {
    const res = await call('POST', '/roles', { as: owner, body: { name: 'Role steward', permissions: ['workspace.read', 'users.read', 'roles.write'] } });
    expect(res.statusCode).toBe(201);
    const steward = await addUser('Stew', 'viewer', { customRoleId: res.json().id });
    const denied = await refused('POST', '/roles', { as: steward, body: { name: 'Auditor', permissions: ['workspace.read', 'audit.read'] } });
    expect(denied.status).toBe(403);
    expect(denied.error).toContain('audit.read');
    expect(await status('POST', '/roles', { as: steward, body: { name: 'Reader', permissions: ['workspace.read'] } })).toBe(201);
  });

  it('editing a role re-derives what its members can do', async () => {
    await ok('PATCH', `/roles/${roleId}`, { as: owner, body: { permissions: ['workspace.read', 'monitors.read', 'monitors.write', 'alerts.read', 'alerts.ack'] } });
    expect(await status('POST', '/monitors', { as: triager, body: { type: 'tcp', name: 'triager-made', config: { host: 'h', port: 1 } } })).toBe(200);
    expect((await call('DELETE', `/roles/${roleId}`, { as: owner })).statusCode).toBe(204);
    expect((await member(triager.id))?.customRoleId).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------

describe('API keys', () => {
  const key = async (as: Account, body: Json) => ok<{ apiKey: Json; token: string }>('POST', '/api-keys', { as, body });

  it('limits a scoped key to its permissions', async () => {
    const { token, apiKey } = await key(owner, { name: 'read monitors', role: 'admin', scopes: ['monitors.read'] });
    expect(apiKey.scopes).toEqual(['monitors.read']);
    expect(await status('GET', '/monitors', { token })).toBe(200);
    const write = await refused('POST', '/monitors', { token, body: { type: 'tcp', name: 'x', config: { host: 'h', port: 1 } } });
    expect(write).toMatchObject({ status: 403 });
    expect(write.error).toContain('monitors.write');
    expect((await refused('GET', '/alerts', { token })).error).toContain('alerts.read');
    expect(await refused('POST', '/auth/mfa/enroll', { token, body: {} })).toEqual({ status: 403, error: 'Only available when signed in to the web app' });
  });

  it('maps every API area so scoped keys can be granted access to it', () => {
    // Token-authenticated intake and public endpoints don't take API keys.
    const exempt = ['/check_run', '/series', '/distribution_points', '/validate', '/prom', '/ical', '/public', '/badge', '/hb'];
    const unmapped = opsvorn.app
      .printRoutes({ commonPrefix: false })
      .split('\n')
      .flatMap((line) => /^ {4}[├└]── api\/v1(\/\S*)/.exec(line)?.[1] ?? [])
      .filter((path) => !findApiArea(path) && !exempt.some((p) => path === p || path.startsWith(`${p}/`)));
    expect(unmapped, 'add these to API_AREAS in src/shared/platform.ts').toEqual([]);
  });

  it('never exceeds the creator: role cap and scopes they hold', async () => {
    expect(await refused('POST', '/api-keys', { as: responder, body: { name: 'too much', role: 'admin' } })).toEqual({ status: 403, error: 'You cannot grant the admin role' });
    expect((await refused('POST', '/api-keys', { as: responder, body: { name: 'scoped', role: 'responder', scopes: ['users.write'] } })).status).toBe(403);
    expect((await refused('POST', '/api-keys', { as: responder, body: { name: 'bad scope', scopes: ['made.up'] } })).status).toBe(400);
    const { apiKey } = await key(responder, { name: 'mine', role: 'viewer', scopes: ['monitors.read', 'alerts.read'] });
    // Others' keys are invisible without api_keys.manage; the owner sees them all.
    expect((await ok<Json[]>('GET', '/api-keys', { as: viewer })).some((k) => k.id === apiKey.id)).toBe(false);
    expect((await ok<Json[]>('GET', '/api-keys', { as: owner })).some((k) => k.id === apiKey.id)).toBe(true);
    expect(await status('DELETE', `/api-keys/${apiKey.id}`, { as: viewer })).toBe(403);
  });

  it('enforces IP allowlists', async () => {
    expect(await status('POST', '/api-keys', { as: owner, body: { name: 'bad list', ipAllowlist: ['not-an-ip'] } })).toBe(400);
    const { token } = await key(owner, { name: 'office only', role: 'viewer', ipAllowlist: ['10.0.0.0/8', '2001:db8::/32'] });
    const blocked = await refused('GET', '/monitors', { token });
    expect(blocked.status).toBe(403);
    expect(blocked.error).toContain('cannot be used from 127.0.0.1');
    expect(await status('GET', '/monitors', { token, headers: { 'x-forwarded-for': '10.20.30.40' } })).toBe(200);
    expect(await status('GET', '/monitors', { token, headers: { 'x-forwarded-for': '2001:db8::1' } })).toBe(200);
  });

  it('expires keys and keeps the old secret alive during a rotation grace period', async () => {
    const { token, apiKey } = await key(owner, { name: 'deploys', role: 'responder', expiresInDays: 30 });
    expect(new Date(apiKey.expiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect(await status('POST', '/api-keys', { as: owner, body: { name: 'forever', expiresInDays: 9999 } })).toBe(400);

    const rotated = await ok('POST', `/api-keys/${apiKey.id}/rotate`, { as: owner, body: { graceMinutes: 60 } });
    expect(rotated.token).not.toBe(token);
    expect(await status('GET', '/monitors', { token })).toBe(200);
    expect(await status('GET', '/monitors', { token: rotated.token })).toBe(200);

    const again = await ok('POST', `/api-keys/${apiKey.id}/rotate`, { as: owner, body: { graceMinutes: 0 } });
    expect(await status('GET', '/monitors', { token: rotated.token })).toBe(401);
    expect(await status('GET', '/monitors', { token })).toBe(401);
    expect(await status('GET', '/monitors', { token: again.token })).toBe(200);

    await opsvorn.ctx.db.update(apiKeys).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(apiKeys.id, apiKey.id));
    const expired = await refused('GET', '/monitors', { token: again.token });
    expect(expired.status).toBe(401);
    expect(expired.error).toContain('expired on');
    expect(await status('PATCH', `/api-keys/${apiKey.id}`, { as: owner, body: { expiresAt: new Date(Date.now() - 1000).toISOString() } })).toBe(400);
    await ok('PATCH', `/api-keys/${apiKey.id}`, { as: owner, body: { expiresAt: null } });
    expect(await status('GET', '/monitors', { token: again.token })).toBe(200);
  });

  it('service accounts own keys, cannot sign in and stop working when deactivated', async () => {
    const res = await call('POST', '/service-accounts', { as: admin, body: { name: 'CI deployer', description: 'GitHub Actions', role: 'responder' } });
    expect(res.statusCode).toBe(201);
    const account = res.json();
    expect(account.kind).toBe('service');
    expect(await ok('PATCH', `/service-accounts/${account.id}`, { as: admin, body: { description: 'GitHub Actions deploys' } })).toMatchObject({ role: 'responder', description: 'GitHub Actions deploys' });
    expect(await status('POST', '/service-accounts', { as: responder, body: { name: 'nope', role: 'viewer' } })).toBe(403);
    expect(await status('POST', '/api-keys', { as: admin, body: { name: 'for owner', userId: owner.id } })).toBe(403);
    expect(await status('POST', '/api-keys', { as: admin, body: { name: 'too high', userId: account.id, role: 'admin' } })).toBe(400);

    const { token, apiKey } = await key(admin, { name: 'ci', userId: account.id, role: 'responder' });
    expect(apiKey.userId).toBe(account.id);
    const me = await ok('GET', '/auth/me', { token });
    expect(me).toMatchObject({ id: account.id, kind: 'service', via: 'api_key' });
    expect(await status('POST', '/monitors', { token, body: { type: 'tcp', name: 'from ci', config: { host: 'h', port: 1 } } })).toBe(200);

    // No password sign-in for service accounts; they are not people in the member directory.
    expect(await status('POST', '/auth/login', { body: { email: account.email, password: 'whatever-password' } })).toBe(401);
    expect((await ok<Json[]>('GET', '/users/directory', { as: owner })).some((u) => u.id === account.id)).toBe(false);
    const listed = (await ok<Json[]>('GET', '/service-accounts', { as: viewer })).find((a) => a.id === account.id);
    expect(listed).toMatchObject({ keyCount: 1, name: 'CI deployer' });

    await ok('POST', `/service-accounts/${account.id}/deactivate`, { as: admin });
    expect((await refused('GET', '/monitors', { token })).error).toContain('deactivated');
    await ok('POST', `/service-accounts/${account.id}/reactivate`, { as: admin });
    expect(await status('GET', '/monitors', { token })).toBe(200);
    expect((await call('DELETE', `/service-accounts/${account.id}`, { as: admin })).statusCode).toBe(204);
    expect(await status('GET', '/monitors', { token })).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------

describe('teams', () => {
  let team: Json;
  let teamAdmin: Account;
  let outsider: Account;
  let owned: string;
  let tagged: string;
  let foreign: string;

  it('creates a team with members and lists it', async () => {
    teamAdmin = await addUser('Paula', 'responder');
    outsider = await addUser('Otto', 'responder');
    const res = await call('POST', '/teams', {
      as: admin,
      body: { name: 'Payments', handle: 'payments', description: 'Checkout and billing', color: 'emerald', members: [{ userId: teamAdmin.id, role: 'admin' }, { userId: responder.id, role: 'member' }] },
    });
    expect(res.statusCode).toBe(201);
    team = res.json();
    // The creator (a person signed in to the web app) becomes a team admin too.
    expect(team.members.map((m: Json) => [m.name, m.role])).toEqual([
      ['Adam', 'admin'],
      ['Paula', 'admin'],
      ['Rita', 'member'],
    ]);
    expect(await status('POST', '/teams', { as: admin, body: { name: 'Payments 2', handle: 'payments' } })).toBe(409);
    expect(await status('POST', '/teams', { as: responder, body: { name: 'Rogue' } })).toBe(403);
    const list = await ok<Json[]>('GET', '/teams', { as: responder });
    expect(list.find((t) => t.id === team.id)).toMatchObject({ memberCount: 3, myRole: 'member' });
  });

  it('team admins manage their own team only', async () => {
    const renamed = await ok('PATCH', `/teams/${team.id}`, { as: teamAdmin, body: { description: 'Owns checkout' } });
    expect(renamed).toMatchObject({ description: 'Owns checkout', myRole: 'admin', canManage: true });
    expect(await status('PATCH', `/teams/${team.id}`, { as: responder, body: { description: 'hijack' } })).toBe(403);
    expect(await status('PATCH', `/teams/${team.id}`, { as: outsider, body: { description: 'hijack' } })).toBe(403);
    await ok('PUT', `/teams/${team.id}/members/${outsider.id}`, { as: teamAdmin, body: { role: 'member' } });
    // Anyone can leave a team.
    const left = await ok('DELETE', `/teams/${team.id}/members/${outsider.id}`, { as: outsider });
    expect(left.members.some((m: Json) => m.id === outsider.id)).toBe(false);
    expect(await status('DELETE', `/teams/${team.id}`, { as: teamAdmin })).toBe(403);
  });

  it('owns resources explicitly or through team:<handle> tags', async () => {
    owned = await createMonitor('Payments API');
    tagged = await createMonitor('Ledger DB', ['team:payments']);
    foreign = await createMonitor('Search API');
    const detail = await ok('POST', `/teams/${team.id}/resources`, { as: teamAdmin, body: { type: 'monitor', id: owned } });
    expect(detail.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'monitor', id: owned, via: 'assigned' }),
        expect.objectContaining({ type: 'monitor', id: tagged, via: 'tag' }),
      ]),
    );
    expect(await status('POST', `/teams/${team.id}/resources`, { as: teamAdmin, body: { type: 'monitor', id: crypto.randomUUID() } })).toBe(404);
    const byEntity = await ok('GET', `/teams/by-entity?type=monitor&ids=${owned},${tagged},${foreign}`, { as: viewer });
    expect(byEntity[owned]?.handle).toBe('payments');
    expect(byEntity[tagged]?.handle).toBe('payments');
    expect(byEntity[foreign]).toBeUndefined();
    const assignable = await ok<Json[]>('GET', `/teams/${team.id}/assignable?type=monitor`, { as: teamAdmin });
    expect(assignable.find((m) => m.id === owned)).toMatchObject({ mine: true });
  });

  it('team API keys may only change what the team owns', async () => {
    expect(await status('POST', '/api-keys', { as: outsider, body: { name: 'not mine', teamId: team.id } })).toBe(403);
    const { token, apiKey } = await ok('POST', '/api-keys', { as: teamAdmin, body: { name: 'payments deploys', role: 'responder', teamId: team.id } });
    expect(apiKey.teamId).toBe(team.id);
    expect(await status('PATCH', `/monitors/${owned}`, { token, body: { name: 'Payments API v2' } })).toBe(200);
    expect(await status('PATCH', `/monitors/${tagged}`, { token, body: { intervalSeconds: 120 } })).toBe(200);
    const denied = await refused('PATCH', `/monitors/${foreign}`, { token, body: { name: 'mine now' } });
    expect(denied.status).toBe(403);
    expect(denied.error).toContain('Payments team');
    expect(await status('DELETE', `/monitors/${foreign}`, { token })).toBe(403);
    expect((await refused('POST', '/monitors/bulk', { token, body: { ids: [foreign], action: 'pause' } })).error).toContain('bulk');
    // Creating is allowed; reading everything is too.
    expect(await status('POST', '/monitors', { token, body: { type: 'tcp', name: 'Payments worker', config: { host: 'h', port: 1 } } })).toBe(200);
    expect(await status('GET', `/monitors/${foreign}`, { token })).toBe(200);
    // Team admins see and manage the team's keys.
    expect((await ok<Json[]>('GET', `/api-keys?teamId=${team.id}`, { as: teamAdmin })).map((k) => k.id)).toEqual([apiKey.id]);

    // Deleting the team revokes its keys.
    expect((await call('DELETE', `/teams/${team.id}`, { as: admin })).statusCode).toBe(204);
    expect(await status('GET', '/monitors', { token })).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------

describe('two-factor authentication', () => {
  let mia: Account;
  let key: Buffer;
  let recoveryCodes: string[];

  it('enrolls with an authenticator app and gets recovery codes', async () => {
    mia = await addUser('Mia', 'responder');
    expect(await ok('GET', '/auth/mfa', { as: mia })).toMatchObject({ enabled: false, pending: false, required: false });
    const setup = await ok('POST', '/auth/mfa/enroll', { as: mia });
    expect(setup.uri).toMatch(/^otpauth:\/\/totp\/Opsvorn%20\(Acme\):mia%40example\.com\?secret=/);
    expect(setup.qr.path).toMatch(/^M/);
    key = base32Decode(setup.secret)!;
    expect(await status('POST', '/auth/mfa/activate', { as: mia, body: { code: totp(key, Date.now() + 10 * 60_000) } })).toBe(400);
    const activated = await ok('POST', '/auth/mfa/activate', { as: mia, body: { code: totp(key) } });
    recoveryCodes = activated.recoveryCodes;
    expect(recoveryCodes).toHaveLength(10);
    expect(await ok('GET', '/auth/mfa', { as: mia })).toMatchObject({ enabled: true, recoveryCodesLeft: 10 });
    expect(await status('POST', '/auth/mfa/enroll', { as: mia })).toBe(409);
    expect((await ok('GET', '/auth/me', { as: mia })).mfaEnabled).toBe(true);
  });

  it('asks for a code at sign-in and refuses replayed codes', async () => {
    const first = await ok('POST', '/auth/login', { body: { email: mia.email, password: mia.password } });
    expect(first).toEqual({ mfaRequired: true, challenge: expect.any(String) });
    const wrong = totp(key, Date.now() + 10 * 60_000);
    expect(await status('POST', '/auth/login/mfa', { body: { challenge: first.challenge, code: wrong } })).toBe(401);
    expect(await status('POST', '/auth/login/mfa', { body: { challenge: 'forged', code: '123456' } })).toBe(401);
    const code = totp(key, Date.now() + 30_000);
    const res = await call('POST', '/auth/login/mfa', { body: { challenge: first.challenge, code } });
    expect(res.statusCode).toBe(200);
    const cookie = cookieOf(res);
    const mine = await ok<Json[]>('GET', '/auth/sessions', { as: cookie });
    expect(mine.find((s) => s.current)).toMatchObject({ method: 'password', mfa: true });
    // The same code cannot be used twice.
    const again = await ok('POST', '/auth/login', { body: { email: mia.email, password: mia.password } });
    expect(await status('POST', '/auth/login/mfa', { body: { challenge: again.challenge, code } })).toBe(401);
  });

  it('accepts each recovery code once', async () => {
    const { challenge } = await ok('POST', '/auth/login', { body: { email: mia.email, password: mia.password } });
    const res = await call('POST', '/auth/login/mfa', { body: { challenge, recoveryCode: recoveryCodes[0]!.toUpperCase() } });
    expect(res.statusCode).toBe(200);
    expect(res.json().recoveryCodesLeft).toBe(9);
    mia.cookie = cookieOf(res);
    const second = await ok('POST', '/auth/login', { body: { email: mia.email, password: mia.password } });
    expect(await status('POST', '/auth/login/mfa', { body: { challenge: second.challenge, recoveryCode: recoveryCodes[0] } })).toBe(401);
    const failures = await ok('GET', `/audit?actor=${mia.id}&action=login_failed`, { as: owner });
    expect(failures.entries.length).toBeGreaterThanOrEqual(2);
  });

  it('lets an administrator reset a lost device (which signs the member out)', async () => {
    expect(await status('DELETE', `/users/${mia.id}/mfa`, { as: responder })).toBe(403);
    await ok('DELETE', `/users/${mia.id}/mfa`, { as: admin });
    expect(await status('GET', '/auth/me', { as: mia })).toBe(401);
    mia.cookie = await login(mia.email, mia.password);
    expect((await ok('GET', '/auth/mfa', { as: mia })).enabled).toBe(false);
    expect(await status('DELETE', `/users/${mia.id}/mfa`, { as: admin })).toBe(404);
  });

  it('requires enrollment at sign-in when the organization requires two-factor', async () => {
    expect(await status('PUT', '/security-policy', { as: responder, body: { requireMfa: true } })).toBe(403);
    await ok('PUT', '/security-policy', { as: owner, body: { requireMfa: true } });
    try {
      const first = await ok('POST', '/auth/login', { body: { email: mia.email, password: mia.password } });
      expect(first).toEqual({ mfaEnrollmentRequired: true, challenge: expect.any(String) });
      // A verify challenge cannot be used to enroll and vice versa.
      expect(await status('POST', '/auth/login/mfa', { body: { challenge: first.challenge, code: '123456' } })).toBe(401);
      const setup = await ok('POST', '/auth/login/mfa/enroll', { body: { challenge: first.challenge } });
      const enrolledKey = base32Decode(setup.secret)!;
      const res = await call('POST', '/auth/login/mfa/activate', { body: { challenge: first.challenge, code: totp(enrolledKey) } });
      expect(res.statusCode).toBe(200);
      expect(res.json().recoveryCodes).toHaveLength(10);
      mia.cookie = cookieOf(res);
      expect((await ok('GET', '/auth/mfa', { as: mia })).required).toBe(true);
      expect((await refused('DELETE', '/auth/mfa', { as: mia, body: { code: res.json().recoveryCodes[0] } })).status).toBe(403);
    } finally {
      await ok('PUT', '/security-policy', { as: owner, body: { requireMfa: false } });
    }
    const codes = await ok('GET', '/auth/mfa', { as: mia });
    expect(codes.recoveryCodesLeft).toBe(10);
  });
});

// ---------------------------------------------------------------------------------------------

describe('sessions and the security policy', () => {
  let sid: Account;

  it('lists sessions and revokes one or all others', async () => {
    sid = await addUser('Sid', 'responder');
    const laptop = sid.cookie;
    const phone = await login(sid.email, sid.password);
    const list = await ok<Json[]>('GET', '/auth/sessions', { as: laptop });
    expect(list).toHaveLength(2);
    const other = list.find((s) => !s.current)!;
    await ok('DELETE', `/auth/sessions/${other.id}`, { as: laptop });
    expect(await status('GET', '/auth/me', { as: phone })).toBe(401);
    expect(await status('DELETE', `/auth/sessions/${other.id}`, { as: laptop })).toBe(404);
    const tablet = await login(sid.email, sid.password);
    expect((await ok('DELETE', '/auth/sessions', { as: laptop })).revoked).toBe(1);
    expect(await status('GET', '/auth/me', { as: tablet })).toBe(401);
    expect(await status('GET', '/auth/me', { as: laptop })).toBe(200);
    // Administrators see and end other members' sessions.
    expect((await ok<Json[]>('GET', `/users/${sid.id}/sessions`, { as: admin })).length).toBe(1);
    expect((await ok('DELETE', `/users/${sid.id}/sessions`, { as: admin })).revoked).toBe(1);
    expect(await status('GET', '/auth/me', { as: laptop })).toBe(401);
    sid.cookie = await login(sid.email, sid.password);
  });

  it('expires idle and old sessions per the policy', async () => {
    const original = (await ok('GET', '/security-policy', { as: owner })).policy;
    await ok('PUT', '/security-policy', { as: owner, body: { sessionIdleMinutes: 30, sessionMaxHours: 12 } });
    try {
      const [current] = await ok<Json[]>('GET', '/auth/sessions', { as: sid });
      await opsvorn.ctx.db.update(sessions).set({ lastSeenAt: new Date(Date.now() - 45 * 60_000) }).where(eq(sessions.id, current!.id));
      expect(await status('GET', '/auth/me', { as: sid })).toBe(401);
      sid.cookie = await login(sid.email, sid.password);
      const [fresh] = await ok<Json[]>('GET', '/auth/sessions', { as: sid });
      await opsvorn.ctx.db.update(sessions).set({ createdAt: new Date(Date.now() - 13 * 3_600_000) }).where(eq(sessions.id, fresh!.id));
      expect(await status('GET', '/auth/me', { as: sid })).toBe(401);
    } finally {
      await ok('PUT', '/security-policy', { as: owner, body: { sessionIdleMinutes: original.sessionIdleMinutes, sessionMaxHours: original.sessionMaxHours } });
    }
    sid.cookie = await login(sid.email, sid.password);
  });

  it('changing the password signs out every other browser', async () => {
    const other = await login(sid.email, sid.password);
    const res = await call('PATCH', '/auth/me', { as: sid, body: { currentPassword: sid.password, newPassword: 'sid-new-password' } });
    expect(res.statusCode).toBe(200);
    sid.cookie = cookieOf(res);
    sid.password = 'sid-new-password';
    expect(await status('GET', '/auth/me', { as: other })).toBe(401);
    expect(await status('GET', '/auth/me', { as: sid })).toBe(200);
  });

  it('blocks cross-site requests made with a session cookie', async () => {
    expect(await status('POST', '/teams', { as: admin, body: { name: 'CSRF' }, headers: { origin: 'https://evil.example' } })).toBe(403);
    expect(await status('POST', '/teams', { as: admin, body: { name: 'CSRF' }, headers: { 'sec-fetch-site': 'cross-site' } })).toBe(403);
  });

  it('restricts members to allowed email domains', async () => {
    await ok('PUT', '/security-policy', { as: owner, body: { allowedEmailDomains: ['@Example.com'] } });
    try {
      expect(await status('GET', '/security-policy', { as: viewer })).toBe(403);
      const view = await ok('GET', '/security-policy', { as: admin });
      expect(view.policy.allowedEmailDomains).toEqual(['example.com']);
      expect((await refused('POST', '/users', { as: owner, body: { name: 'Mallory', email: 'mallory@elsewhere.org', role: 'viewer' } })).status).toBe(400);
      expect(await status('POST', '/users', { as: owner, body: { name: 'Nina', email: 'nina@example.com', role: 'viewer' } })).toBe(200);
    } finally {
      await ok('PUT', '/security-policy', { as: owner, body: { allowedEmailDomains: [] } });
    }
  });

  it('refuses to enforce single sign-on without a provider or a break-glass owner', async () => {
    expect((await refused('PUT', '/security-policy', { as: owner, body: { enforceSso: true, breakGlassUserIds: [owner.id] } })).error).toContain('identity provider');
    expect((await refused('PUT', '/security-policy', { as: owner, body: { breakGlassUserIds: [admin.id] } })).error).toContain('active owners');
  });

  it('revokes everyone else at once', async () => {
    const other = await login(admin.email, admin.password);
    const res = await ok('POST', '/security-policy/revoke-sessions', { as: owner });
    expect(res.revoked).toBeGreaterThan(1);
    expect(await status('GET', '/auth/me', { as: other })).toBe(401);
    expect(await status('GET', '/auth/me', { as: owner })).toBe(200);
    admin.cookie = await login(admin.email, admin.password);
    responder.cookie = await login(responder.email, responder.password);
    viewer.cookie = await login(viewer.email, viewer.password);
  });
});

// ---------------------------------------------------------------------------------------------

interface Grant {
  claims: Json;
  nonce: string;
  challenge: string;
  redirectUri: string;
  key: crypto.KeyObject;
}

/** A minimal OpenID Connect provider: discovery, JWKS and an authorization-code token endpoint. */
async function startIdp(clientId: string, clientSecret: string) {
  const signing = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rogue = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const jwk = { ...(signing.publicKey.export({ format: 'jwk' }) as Json), kid: 'idp-1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, Grant>();
  const tokenRequests: Array<{ authorization?: string; form: URLSearchParams }> = [];
  let issuer = '';
  const server = http.createServer(async (req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url ?? '/', 'http://idp').pathname;
    if (path === '/oidc/.well-known/openid-configuration') {
      return send(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      });
    }
    if (path === '/oidc/jwks') return send(200, { keys: [jwk] });
    if (path === '/oidc/token' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      tokenRequests.push({ authorization: req.headers.authorization, form });
      if (req.headers.authorization !== `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`) return send(401, { error: 'invalid_client' });
      const grant = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      if (!grant || form.get('grant_type') !== 'authorization_code' || form.get('redirect_uri') !== grant.redirectUri) {
        return send(400, { error: 'invalid_grant', error_description: 'Unknown or reused code' });
      }
      if (crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== grant.challenge) {
        return send(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
      }
      const now = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'idp-1' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ iss: issuer, aud: clientId, iat: now, exp: now + 300, nonce: grant.nonce, ...grant.claims })).toString('base64url');
      const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), grant.key).toString('base64url');
      return send(200, { access_token: 'opaque', token_type: 'Bearer', expires_in: 300, id_token: `${header}.${payload}.${signature}` });
    }
    send(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/oidc`;
  return {
    get issuer() {
      return issuer;
    },
    tokenRequests,
    close: () => close(server),
    /** The person signs in at the provider, which redirects back with a code. */
    authorize(authorizeUrl: string, claims: Json, opts: { nonce?: string; rogueKey?: boolean } = {}) {
      const url = new URL(authorizeUrl);
      expect(url.origin + url.pathname).toBe(`${issuer}/authorize`);
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('client_id')).toBe(clientId);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('scope')!.split(' ')).toContain('openid');
      const code = crypto.randomBytes(12).toString('hex');
      codes.set(code, {
        claims,
        nonce: opts.nonce ?? url.searchParams.get('nonce')!,
        challenge: url.searchParams.get('code_challenge')!,
        redirectUri: url.searchParams.get('redirect_uri')!,
        key: opts.rogueKey ? rogue : signing.privateKey,
      });
      return { code, state: url.searchParams.get('state')! };
    },
  };
}

describe('OpenID Connect single sign-on', () => {
  let idp: Awaited<ReturnType<typeof startIdp>>;
  let provider: Json;
  let sre: Json;

  const start = async (returnTo = '/alerts') => {
    const res = await call('GET', `/auth/sso/${provider.id}/start?returnTo=${encodeURIComponent(returnTo)}&login_hint=someone`);
    expect(res.statusCode).toBe(302);
    return { location: String(res.headers.location), cookie: cookieNamed(res, 'opsvorn_sso') };
  };
  const callback = (query: string, cookie?: string) => opsvorn.app.inject({ method: 'GET', url: `/sso/oidc/callback?${query}`, headers: cookie ? { cookie } : {} });
  const signIn = async (claims: Json, opts: { nonce?: string; rogueKey?: boolean } = {}) => {
    const begun = await start();
    const { code, state } = idp.authorize(begun.location, claims, opts);
    return callback(`code=${code}&state=${state}`, begun.cookie);
  };
  const ssoError = (res: LightMyRequestResponse) => {
    expect(res.statusCode).toBe(302);
    const location = new URL(String(res.headers.location), 'http://opsvorn.test');
    expect(location.pathname).toBe('/login');
    return location.searchParams.get('sso_error') ?? '';
  };

  beforeAll(async () => {
    idp = await startIdp('opsvorn-web', 'idp-client-secret');
  });
  afterAll(async () => {
    await idp?.close();
  });

  it('tests the issuer before saving', async () => {
    const test = await ok('POST', '/sso/test', { as: owner, body: { issuer: idp.issuer } });
    expect(test).toMatchObject({ ok: true, keys: 1, pkce: true, issuer: idp.issuer });
    const unreachable = await ok('POST', '/sso/test', { as: owner, body: { issuer: 'http://127.0.0.1:9/nothing' } });
    expect(unreachable.ok).toBe(false);
    expect(await status('POST', '/sso/test', { as: owner, body: { issuer: 'http://idp.example.com' } })).toBe(400);
  });

  it('saves a provider without echoing its client secret', async () => {
    sre = await ok('POST', '/teams', { as: owner, body: { name: 'SRE', handle: 'sre' } });
    expect(await status('POST', '/sso/providers', { as: admin, body: { name: 'Bad', issuer: idp.issuer, clientId: 'x', groupMappings: [{ group: 'g', teamId: crypto.randomUUID() }] } })).toBe(400);
    const res = await call('POST', '/sso/providers', {
      as: owner,
      body: {
        name: 'Okta',
        preset: 'okta',
        issuer: idp.issuer,
        clientId: 'opsvorn-web',
        clientSecret: 'idp-client-secret',
        allowedDomains: ['example.com'],
        jitProvisioning: true,
        defaultRole: 'viewer',
        syncRoles: true,
        groupMappings: [
          { group: 'SRE', teamId: sre.id, role: 'responder' },
          { group: 'opsvorn-admins', role: 'admin' },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    provider = res.json();
    expect(provider.config.hasSecret).toBe(true);
    expect(JSON.stringify(provider)).not.toContain('idp-client-secret');
    expect(provider.redirectUri).toBe('http://opsvorn.test/sso/oidc/callback');
    const authStatus = await ok('GET', '/auth/status');
    expect(authStatus.sso).toEqual([{ id: provider.id, name: 'Okta', preset: 'okta' }]);
    expect(authStatus.passwordLogin).toBe(true);
  });

  it('signs a new person in, provisions them and applies group mappings', async () => {
    const begun = await start('/alerts?x=1');
    const authorize = new URL(begun.location);
    expect(authorize.searchParams.get('redirect_uri')).toBe('http://opsvorn.test/sso/oidc/callback');
    expect(authorize.searchParams.get('login_hint')).toBe('someone');
    const { code, state } = idp.authorize(begun.location, { sub: 'okta|sam', email: 'Sam@Example.com', name: 'Sam Spade', groups: ['sre', 'everyone'], amr: ['pwd', 'mfa'] });
    const res = await callback(`code=${code}&state=${state}`, begun.cookie);
    expect(res.statusCode, res.headers.location as string).toBe(302);
    expect(res.headers.location).toBe('/alerts?x=1');
    const cookie = cookieOf(res);
    // Client authentication and PKCE reached the token endpoint.
    const tokenRequest = idp.tokenRequests.at(-1)!;
    expect(tokenRequest.form.get('code_verifier')).toBeTruthy();
    expect(tokenRequest.form.get('client_secret')).toBeNull();

    const me = await ok('GET', '/auth/me', { as: cookie });
    expect(me).toMatchObject({ email: 'sam@example.com', name: 'Sam Spade', role: 'responder', source: 'sso', hasPassword: false });
    expect(me.teams.map((t: Json) => t.handle)).toEqual(['sre']);
    const [session] = await ok<Json[]>('GET', '/auth/sessions', { as: cookie });
    expect(session).toMatchObject({ method: 'sso', providerName: 'Okta', mfa: true });
    const created = await ok('GET', `/audit?entityId=${me.id}&action=create,login`, { as: owner });
    expect(created.entries.map((e: Json) => e.action).sort()).toEqual(['create', 'login']);

    // Next sign-in: the group left the token, so the SSO-managed team membership goes away; the role stays.
    const second = await signIn({ sub: 'okta|sam', email: 'sam@example.com', name: 'Samuel Spade', groups: ['opsvorn-admins'] });
    const again = await ok('GET', '/auth/me', { as: cookieOf(second) });
    expect(again).toMatchObject({ id: me.id, name: 'Samuel Spade', role: 'admin' });
    expect(again.teams).toEqual([]);
    const identities = await ok<Json[]>('GET', `/sso/providers/${provider.id}/identities`, { as: owner });
    expect(identities).toEqual([expect.objectContaining({ subject: 'okta|sam', email: 'sam@example.com', groups: ['opsvorn-admins'] })]);
  });

  it('links an existing member by email', async () => {
    const res = await signIn({ sub: 'okta|vic', email: viewer.email, name: 'Vic', groups: [] });
    const me = await ok('GET', '/auth/me', { as: cookieOf(res) });
    expect(me).toMatchObject({ id: viewer.id, role: 'viewer', source: 'local' });
  });

  it('refuses tampered, foreign or disallowed sign-ins', async () => {
    expect(ssoError(await signIn({ sub: 'x|eve', email: 'eve@evil.org', name: 'Eve' }))).toContain('only example.com addresses');
    expect(ssoError(await signIn({ sub: 'x|bad-sig', email: 'sig@example.com' }, { rogueKey: true }))).toContain('ID token is not valid');
    expect(ssoError(await signIn({ sub: 'x|bad-nonce', email: 'nonce@example.com' }, { nonce: 'replayed' }))).toContain('Nonce mismatch');
    expect(ssoError(await signIn({ sub: 'x|unverified', email: 'u@example.com', email_verified: false }))).toContain('not verified');

    const begun = await start();
    const { code } = idp.authorize(begun.location, { sub: 'x|state', email: 'state@example.com' });
    expect(ssoError(await callback(`code=${code}&state=forged`, begun.cookie))).toContain('does not match');
    expect(ssoError(await callback(`code=${code}&state=whatever`))).toContain('expired');
    const cancelled = await start();
    const cancelState = new URL(cancelled.location).searchParams.get('state');
    expect(ssoError(await callback(`error=access_denied&error_description=User%20cancelled&state=${cancelState}`, cancelled.cookie))).toContain('User cancelled');

    const failures = await ok('GET', '/audit?action=login_failed', { as: owner });
    expect(failures.entries.some((e: Json) => e.meta?.method === 'sso' && e.meta?.email === 'eve@evil.org' && String(e.meta?.reason).includes('evil.org'))).toBe(true);
    expect((await ok('GET', '/sso/providers', { as: owner })).providers[0].lastError).toContain('User cancelled');
    expect(ssoError(await call('GET', `/auth/sso/${crypto.randomUUID()}/start`))).toContain('not available');
  });

  it('refuses deactivated members and members of a disallowed organization domain', async () => {
    const dee = await addUser('Dee', 'viewer');
    await ok('POST', `/users/${dee.id}/deactivate`, { as: owner });
    expect(ssoError(await signIn({ sub: 'okta|dee', email: dee.email, name: 'Dee' }))).toContain('deactivated');
    await ok('PATCH', `/sso/providers/${provider.id}`, { as: owner, body: { jitProvisioning: false } });
    expect(ssoError(await signIn({ sub: 'okta|newbie', email: 'newbie@example.com', name: 'Newbie' }))).toContain('Ask an administrator to invite you');
    await ok('PATCH', `/sso/providers/${provider.id}`, { as: owner, body: { jitProvisioning: true } });
  });

  it('enforces single sign-on with break-glass owners', async () => {
    await ok('PUT', '/security-policy', { as: owner, body: { enforceSso: true, breakGlassUserIds: [owner.id] } });
    try {
      const blocked = await refused('POST', '/auth/login', { body: { email: responder.email, password: responder.password } });
      expect(blocked.status).toBe(403);
      expect(blocked.error).toContain('single sign-on');
      expect(await status('POST', '/auth/login', { body: { email: owner.email, password: owner.password } })).toBe(200);
      expect((await ok('GET', '/auth/status')).passwordLogin).toBe(false);
      // New members are created without a password.
      const invited = await ok('POST', '/users', { as: owner, body: { name: 'Ivy', email: 'ivy@example.com', role: 'viewer' } });
      expect(invited).toMatchObject({ ssoOnly: true, temporaryPassword: null });
      const link = await ok('POST', `/users/${invited.user.id}/password-link`, { as: owner });
      expect(link).toMatchObject({ url: expect.stringMatching(/\/login$/), expiresAt: null });
      // The last enabled provider cannot go away while enforcement is on.
      expect(await status('PATCH', `/sso/providers/${provider.id}`, { as: owner, body: { enabled: false } })).toBe(400);
      expect(await status('DELETE', `/sso/providers/${provider.id}`, { as: owner })).toBe(400);
    } finally {
      await ok('PUT', '/security-policy', { as: owner, body: { enforceSso: false } });
    }
    expect(await status('POST', '/auth/login', { body: { email: responder.email, password: responder.password } })).toBe(200);
  });

  it('disabling a provider stops new sign-ins', async () => {
    await ok('PATCH', `/sso/providers/${provider.id}`, { as: owner, body: { enabled: false } });
    // A partial update leaves the other fields alone (it must not switch the provider back on).
    expect(await ok('PATCH', `/sso/providers/${provider.id}`, { as: owner, body: { name: 'Okta (retired)' } })).toMatchObject({ enabled: false, preset: 'okta', name: 'Okta (retired)' });
    expect(ssoError(await call('GET', `/auth/sso/${provider.id}/start`))).toContain('not available');
    expect((await ok('GET', '/auth/status')).sso).toEqual([]);
    expect((await call('DELETE', `/sso/providers/${provider.id}`, { as: owner })).statusCode).toBe(204);
  });
});

// ---------------------------------------------------------------------------------------------

describe('SCIM 2.0 provisioning', () => {
  let token: string;
  let jo: Json;
  const scim = (method: string, path: string, body?: unknown, auth: string | null = token) =>
    opsvorn.app.inject({
      method: method as 'GET',
      url: `/scim/v2${path}`,
      payload: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/scim+json' }) },
    });
  const scimOk = async (method: string, path: string, body?: unknown) => {
    const res = await scim(method, path, body);
    if (res.statusCode >= 400) throw new Error(`${method} ${path} -> ${res.statusCode} ${res.body}`);
    return res.body ? (res.json() as Json) : {};
  };
  const patchOp = (...Operations: Json[]) => ({ schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations });

  it('requires a SCIM token', async () => {
    expect(await status('POST', '/scim/tokens', { as: responder, body: { name: 'nope' } })).toBe(403);
    const res = await call('POST', '/scim/tokens', { as: owner, body: { name: 'Okta provisioning' } });
    expect(res.statusCode).toBe(201);
    token = res.json().token;
    expect(token).toMatch(/^vgs_/);
    const anonymous = await scim('GET', '/Users', undefined, null);
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers['www-authenticate']).toContain('Bearer');
    expect(anonymous.headers['content-type']).toContain('application/scim+json');
    expect(anonymous.json()).toMatchObject({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: '401' });
    expect((await scim('GET', '/Users', undefined, 'vgs_wrong')).statusCode).toBe(401);
    // Opsvorn API keys are not SCIM tokens.
    const { token: apiKey } = await ok('POST', '/api-keys', { as: owner, body: { name: 'not scim' } });
    expect((await scim('GET', '/Users', undefined, apiKey)).statusCode).toBe(401);
  });

  it('describes itself', async () => {
    const config = await scimOk('GET', '/ServiceProviderConfig');
    expect(config).toMatchObject({ patch: { supported: true }, filter: { supported: true }, bulk: { supported: false } });
    const types = await scimOk('GET', '/ResourceTypes');
    expect(types.Resources.map((r: Json) => r.id)).toEqual(['User', 'Group']);
    expect((await scimOk('GET', '/Schemas')).totalResults).toBeGreaterThanOrEqual(2);
    expect((await scim('GET', '/Bogus')).statusCode).toBe(404);
  });

  it('provisions users the way Okta does', async () => {
    const missing = await scimOk('GET', `/Users?filter=${encodeURIComponent('userName eq "jo@example.com"')}&startIndex=1&count=100`);
    expect(missing).toMatchObject({ totalResults: 0, Resources: [] });
    const res = await scim('POST', '/Users', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: 'jo@example.com',
      externalId: '00u1abcd',
      name: { givenName: 'Jo', familyName: 'Park' },
      emails: [{ primary: true, value: 'jo@example.com', type: 'work' }],
      active: true,
    });
    expect(res.statusCode).toBe(201);
    jo = res.json();
    expect(res.headers.location).toBe(`http://opsvorn.test/scim/v2/Users/${jo.id}`);
    expect(jo).toMatchObject({ userName: 'jo@example.com', displayName: 'Jo Park', active: true, externalId: '00u1abcd', roles: [{ value: 'responder' }] });
    expect((await scim('POST', '/Users', { userName: 'JO@example.com', name: { givenName: 'Jo' } })).json()).toMatchObject({ status: '409', scimType: 'uniqueness' });
    expect((await scim('POST', '/Users', { userName: 'not-an-email' })).statusCode).toBe(400);
    const found = await scimOk('GET', `/Users?filter=${encodeURIComponent('userName eq "JO@EXAMPLE.COM"')}`);
    expect(found.totalResults).toBe(1);
    expect((await scimOk('POST', '/Users/.search', { filter: 'externalId eq "00u1abcd"' })).Resources[0].id).toBe(jo.id);

    const deactivated = await scimOk('PATCH', `/Users/${jo.id}`, patchOp({ op: 'replace', value: { active: false } }));
    expect(deactivated.active).toBe(false);
    expect((await member(jo.id))?.deactivatedAt).not.toBeNull();
    // Okta only sends displayName when it is mapped; the name parts are the source of truth.
    const back = await scimOk('PUT', `/Users/${jo.id}`, { ...jo, displayName: undefined, active: true, name: { givenName: 'Jo', familyName: 'Park-Lee' } });
    expect(back).toMatchObject({ active: true, displayName: 'Jo Park-Lee' });
    const audit = await ok('GET', `/audit?via=scim&entityId=${jo.id}`, { as: owner });
    expect(audit.entries.map((e: Json) => e.action)).toEqual(expect.arrayContaining(['create', 'deactivate', 'reactivate', 'update']));
  });

  it('accepts the Entra ID dialect of PATCH', async () => {
    const off = await scimOk('PATCH', `/Users/${jo.id}`, patchOp({ op: 'Replace', path: 'active', value: 'False' }));
    expect(off.active).toBe(false);
    const renamed = await scimOk('PATCH', `/Users/${jo.id}`, patchOp({ op: 'Replace', path: 'name.givenName', value: 'Joanna' }, { op: 'Replace', path: 'active', value: 'True' }));
    expect(renamed).toMatchObject({ active: true, displayName: 'Joanna Park-Lee' });
    const projected = await scimOk('GET', `/Users/${jo.id}?attributes=userName,active`);
    expect(Object.keys(projected).sort()).toEqual(['active', 'id', 'schemas', 'userName']);
  });

  it('maps groups to teams', async () => {
    const res = await scim('POST', '/Groups', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'Platform Engineering', members: [{ value: jo.id }] });
    expect(res.statusCode).toBe(201);
    const group = res.json();
    expect(group.members.map((m: Json) => m.value)).toEqual([jo.id]);
    expect((await scim('POST', '/Groups', { displayName: 'platform engineering' })).statusCode).toBe(409);
    expect((await scimOk('GET', `/Groups?filter=${encodeURIComponent('displayName eq "Platform Engineering"')}`)).totalResults).toBe(1);

    // Okta adds, Entra removes with a value filter.
    expect((await scim('PATCH', `/Groups/${group.id}`, patchOp({ op: 'add', path: 'members', value: [{ value: viewer.id }] }))).statusCode).toBe(204);
    expect((await scim('PATCH', `/Groups/${group.id}`, patchOp({ op: 'Remove', path: `members[value eq "${jo.id}"]` }))).statusCode).toBe(204);
    const now = await scimOk('GET', `/Groups/${group.id}`);
    expect(now.members.map((m: Json) => m.value)).toEqual([viewer.id]);
    const renamed = await scimOk('PATCH', `/Groups/${group.id}`, patchOp({ op: 'replace', value: { displayName: 'Platform' } }));
    expect(renamed.displayName).toBe('Platform');

    const team = (await ok<Json[]>('GET', '/teams', { as: owner })).find((t) => t.id === group.id);
    expect(team).toMatchObject({ name: 'Platform', source: 'scim', memberCount: 1 });
    expect((await scimOk('GET', `/Users/${viewer.id}`)).groups.map((g: Json) => g.display)).toEqual(['Platform']);
    expect((await scim('DELETE', `/Groups/${group.id}`)).statusCode).toBe(204);
    expect((await ok<Json[]>('GET', '/teams', { as: owner })).some((t) => t.id === group.id)).toBe(false);
  });

  it('respects the email-domain policy and protects the last owner', async () => {
    await ok('PUT', '/security-policy', { as: owner, body: { allowedEmailDomains: ['example.com'] } });
    try {
      expect((await scim('POST', '/Users', { userName: 'x@elsewhere.org' })).json()).toMatchObject({ status: '400', scimType: 'invalidValue' });
    } finally {
      await ok('PUT', '/security-policy', { as: owner, body: { allowedEmailDomains: [] } });
    }
    expect((await scim('DELETE', `/Users/${owner.id}`)).json()).toMatchObject({ status: '400', scimType: 'mutability' });
  });

  it('deprovisions by deactivating or deleting', async () => {
    expect((await scim('DELETE', `/Users/${jo.id}`)).statusCode).toBe(204);
    expect((await member(jo.id))?.deactivatedAt).not.toBeNull();
    const settings = await ok('PUT', '/scim/settings', { as: owner, body: { defaultRole: 'responder', deprovision: 'delete' } });
    expect(settings).toMatchObject({ settings: { defaultRole: 'responder', deprovision: 'delete' }, endpoint: 'http://opsvorn.test/scim/v2' });
    expect(settings.stats.users).toBeGreaterThanOrEqual(1);
    expect((await scim('DELETE', `/Users/${jo.id}`)).statusCode).toBe(204);
    expect(await member(jo.id)).toBeUndefined();
    expect((await scim('GET', `/Users/${jo.id}`)).statusCode).toBe(404);
    const created = await scimOk('POST', '/Users', { userName: 'kim@example.com', displayName: 'Kim' });
    expect(created.roles[0].value).toBe('responder');

    expect(await status('GET', '/scim/tokens', { as: viewer })).toBe(403);
    const tokens = await ok<Json[]>('GET', '/scim/tokens', { as: admin });
    expect(tokens[0]).toMatchObject({ name: 'Okta provisioning', requestCount: expect.any(Number) });
    expect(JSON.stringify(tokens)).not.toContain(token);
    expect((await call('DELETE', `/scim/tokens/${tokens[0].id}`, { as: owner })).statusCode).toBe(204);
    expect((await scim('GET', '/Users')).statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------

describe('audit trail', () => {
  const hooks: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
  let hookServer: http.Server;
  let hookUrl = '';
  let syslogServer: net.Server;
  let syslogPort = 0;
  let syslogData = '';

  beforeAll(async () => {
    hookServer = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      hooks.push({ headers: req.headers, body });
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/audit`;
    syslogServer = net.createServer((socket) => {
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => (syslogData += chunk));
    });
    await new Promise<void>((resolve) => syslogServer.listen(0, '127.0.0.1', resolve));
    syslogPort = (syslogServer.address() as AddressInfo).port;
  });
  afterAll(async () => {
    if (hookServer) await close(hookServer);
    if (syslogServer) await close(syslogServer);
  });

  it('filters, pages and summarizes events', async () => {
    expect(await status('GET', '/audit', { as: responder })).toBe(403);
    const teams = await ok('GET', '/audit?action=create&entityType=team', { as: admin });
    expect(teams.entries.length).toBeGreaterThan(0);
    expect(teams.entries.every((e: Json) => e.action === 'create' && e.entityType === 'team')).toBe(true);
    const mine = await ok('GET', `/audit?actor=${owner.id}&limit=500`, { as: owner });
    expect(mine.entries.every((e: Json) => e.userId === owner.id)).toBe(true);
    expect(mine.entries[0]).toMatchObject({ userName: 'Olive Owner', userEmail: 'owner@example.com' });
    const system = await ok('GET', '/audit?via=scim', { as: owner });
    expect(system.entries.length).toBeGreaterThan(0);
    expect(system.entries.every((e: Json) => e.via === 'scim')).toBe(true);
    const searched = await ok('GET', '/audit?q=Payments', { as: owner });
    expect(searched.entries.length).toBeGreaterThan(0);

    const page1 = await ok('GET', '/audit?limit=3', { as: owner });
    expect(page1.entries).toHaveLength(3);
    const page2 = await ok('GET', `/audit?limit=3&before=${page1.nextCursor}`, { as: owner });
    expect(page2.entries[0].id).toBeLessThan(page1.entries[2].id);
    const ids = page1.entries.map((e: Json) => e.id);
    expect([...ids].sort((a, b) => b - a)).toEqual(ids);
    const later = await ok('GET', `/audit?from=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, { as: owner });
    expect(later.entries).toEqual([]);
    expect(await status('GET', '/audit?actor=bogus', { as: owner })).toBe(400);

    const facets = await ok('GET', '/audit/facets', { as: owner });
    expect(facets.actions.map((a: Json) => a.value)).toEqual(expect.arrayContaining(['login', 'create']));
    expect(facets.actors.some((a: Json) => a.id === owner.id)).toBe(true);
  });

  it('exports CSV and JSON and records the export', async () => {
    const csv = await call('GET', '/audit/export?format=csv&entityType=team', { as: owner });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="opsvorn-audit-.*\.csv"/);
    const [header, ...lines] = csv.body.trim().split('\n');
    expect(header).toContain('action');
    expect(lines.length).toBeGreaterThan(0);
    const json = await call('GET', '/audit/export?format=json', { as: owner });
    const events = json.json() as Json[];
    expect(events.length).toBeGreaterThan(10);
    expect(events[0]).toEqual(expect.objectContaining({ id: expect.any(Number), time: expect.any(String), action: expect.any(String) }));
    const exports = await ok('GET', '/audit?action=export', { as: owner });
    expect(exports.entries.length).toBe(2);
  });

  it('streams matching events to a signed webhook', async () => {
    expect(await status('POST', '/audit/streams', { as: admin, body: { kind: 'webhook', name: 'x', config: { url: 'ftp://nope' } } })).toBe(400);
    const res = await call('POST', '/audit/streams', {
      as: owner,
      body: { kind: 'webhook', name: 'SIEM', config: { url: hookUrl, secret: 'whsec_test' }, filter: { actions: ['create'], entityTypes: ['team'] }, startFrom: 'now' },
    });
    expect(res.statusCode).toBe(201);
    const stream = res.json();
    expect(stream.config).toEqual({ url: hookUrl, hasSecret: true });
    // Renaming keeps the filter (a missing field must not fall back to the "everything" default).
    expect((await ok('PATCH', `/audit/streams/${stream.id}`, { as: owner, body: { name: 'SIEM (prod)' } })).filter).toEqual({ actions: ['create'], entityTypes: ['team'] });

    await ok('POST', '/teams', { as: owner, body: { name: 'Streamed team' } });
    await ok('PATCH', '/auth/me', { as: owner, body: { timezone: 'Europe/Berlin' } });
    await deliverAuditStreams(opsvorn.ctx);
    expect(hooks).toHaveLength(1);
    const { headers, body } = hooks[0]!;
    const parsed = JSON.parse(body);
    expect(parsed).toMatchObject({ source: 'opsvorn', type: 'audit' });
    expect(parsed.events.map((e: Json) => [e.action, e.entityType])).toEqual([['create', 'team']]);
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(headers['x-opsvorn-signature']))!;
    expect(v1).toBe(crypto.createHmac('sha256', 'whsec_test').update(`${t}.${body}`).digest('hex'));

    // Nothing new: no delivery. The cursor moved past the events that did not match.
    await deliverAuditStreams(opsvorn.ctx);
    expect(hooks).toHaveLength(1);
    const listed = (await ok<Json[]>('GET', '/audit/streams', { as: owner })).find((s) => s.id === stream.id);
    expect(listed).toMatchObject({ deliveredCount: 1, failures: 0 });

    const test = await ok('POST', `/audit/streams/${stream.id}/test`, { as: owner });
    expect(test.ok).toBe(true);
    expect(JSON.parse(hooks[1]!.body).events[0]).toMatchObject({ action: 'test', entityType: 'audit_stream' });
    expect((await call('DELETE', `/audit/streams/${stream.id}`, { as: owner })).statusCode).toBe(204);
  });

  it('backs off after a failed delivery', async () => {
    const stream = await ok('POST', '/audit/streams', { as: owner, body: { kind: 'webhook', name: 'Down', config: { url: 'http://127.0.0.1:9/hook' }, startFrom: 'beginning' } });
    await deliverAuditStreams(opsvorn.ctx);
    const [row] = await opsvorn.ctx.db.select().from(auditStreams).where(eq(auditStreams.id, stream.id));
    expect(row).toMatchObject({ failures: 1, cursor: 0 });
    expect(row!.lastError).toBeTruthy();
    expect(row!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    const test = await ok('POST', `/audit/streams/${stream.id}/test`, { as: owner });
    expect(test).toMatchObject({ ok: false, error: expect.any(String) });
    await ok('PATCH', `/audit/streams/${stream.id}`, { as: owner, body: { enabled: false } });
  });

  it('streams to syslog over TCP', async () => {
    const stream = await ok('POST', '/audit/streams', {
      as: owner,
      body: { kind: 'syslog', name: 'Collector', config: { host: '127.0.0.1', port: syslogPort, protocol: 'tcp' }, filter: { actions: ['update'] }, startFrom: 'now' },
    });
    await ok('PATCH', `/teams/${(await ok<Json[]>('GET', '/teams', { as: owner }))[0]!.id}`, { as: owner, body: { description: 'Audited change' } });
    await deliverAuditStreams(opsvorn.ctx);
    await waitFor(() => syslogData.includes('Audited change'));
    const match = /^(\d+) (<109>1 \S+ opsvorn\.test opsvorn - update - (\{.*\}))$/s.exec(syslogData.trim());
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(Buffer.byteLength(match![2]!));
    expect(JSON.parse(match![3]!)).toMatchObject({ action: 'update', entityType: 'team' });
    await ok('DELETE', `/audit/streams/${stream.id}`, { as: owner });
  });

  it('prunes events past the retention period', async () => {
    expect(await status('PUT', '/audit/settings', { as: owner, body: { retentionDays: 3 } })).toBe(400);
    expect(await status('PUT', '/audit/settings', { as: responder, body: { retentionDays: 30 } })).toBe(403);
    const saved = await ok('PUT', '/audit/settings', { as: owner, body: { retentionDays: 30 } });
    expect(saved.settings.retentionDays).toBe(30);
    await recordAudit(opsvorn.ctx.db, { userId: null, action: 'legacy', entityType: 'system', entityId: 'ancient-event', via: 'system' });
    await opsvorn.ctx.db.update(auditLog).set({ createdAt: new Date(Date.now() - 40 * 86_400_000) }).where(eq(auditLog.entityId, 'ancient-event'));
    expect((await ok('GET', '/audit?entityId=ancient-event', { as: owner })).entries).toHaveLength(1);
    expect(await pruneAudit(opsvorn.ctx)).toBe(1);
    expect((await ok('GET', '/audit?entityId=ancient-event', { as: owner })).entries).toHaveLength(0);
    const stats = await ok('GET', '/audit/settings', { as: owner });
    expect(stats.stats.events).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------------------------------------

describe('access review', () => {
  it('reports seats, keys, sessions and teams', async () => {
    expect(await status('GET', '/access-review', { as: responder })).toBe(403);
    const usage = await ok('GET', '/access-review', { as: admin });
    expect(usage.seats.people).toBeGreaterThanOrEqual(10);
    expect(usage.seats.byRole.owner).toBe(1);
    expect(usage.seats.bySource.sso).toBeGreaterThanOrEqual(1);
    expect(usage.seats.bySource.scim).toBeGreaterThanOrEqual(1);
    expect(usage.seats.deactivated).toBeGreaterThanOrEqual(1);
    expect(usage.seats.activeLast30d).toBeGreaterThanOrEqual(5);
    expect(usage.seats.activeLast30d).toBeLessThanOrEqual(usage.seats.people);
    expect(usage.apiKeys.total).toBeGreaterThan(3);
    expect(usage.apiKeys.scoped).toBeGreaterThanOrEqual(1);
    expect(usage.apiKeys.ipRestricted).toBeGreaterThanOrEqual(1);
    expect(usage.sessions.active).toBeGreaterThan(0);
    // Password-only sessions: the test accounts' own sign-ins. SSO and MFA overlap, so `weak` is counted, not derived.
    const { active, sso, mfa, weak } = usage.sessions;
    expect(weak).toBeGreaterThan(0);
    expect(weak).toBeLessThanOrEqual(active - Math.max(sso, mfa));
    expect(weak + sso + mfa).toBeGreaterThanOrEqual(active);
    expect(usage.teams.total).toBeGreaterThanOrEqual(1);
    expect(usage.audit.total).toBeGreaterThan(10);
    expect(usage.audit.days).toHaveLength(30);
    const today = new Date().toISOString().slice(0, 10);
    expect(usage.audit.days.at(-1)).toMatchObject({ day: today });
    expect(usage.audit.days.at(-1).count).toBeGreaterThan(10);
    expect(Array.isArray(usage.storage.products)).toBe(true);
  });
});
