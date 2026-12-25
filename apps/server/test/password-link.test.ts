// Emailed links to choose a password: "Forgot password?", invitations and links sent by an admin.
import type { Server } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { passwordFingerprint } from '../src/auth';
import { users } from '../src/db/schema';
import { invalidateSettingsCache } from '../src/engine/context';
import { signToken } from '../src/lib/crypto';
import { fakeSmtp, listen, until } from './dashshare-helpers';

type Json = Record<string, any>;

const mails: string[] = [];
let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let smtp: Server;
let port: number;
let owner: string;

async function call(method: string, url: string, body?: unknown, cookie?: string) {
  const res = await opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string, headers: cookie ? { cookie } : {} });
  return { status: res.statusCode, body: (res.body ? res.json() : {}) as Json, cookie: String(res.headers['set-cookie'] ?? '').split(';')[0]! };
}
const login = (email: string, password: string) => call('POST', '/auth/login', { email, password });
const useMail = async (smtpPort: number | null) => {
  await call('PUT', '/settings', { smtp: { host: smtpPort ? '127.0.0.1' : '', port: smtpPort ?? 587, secure: false, user: '', pass: '', from: 'ops@acme.test' } }, owner);
  invalidateSettingsCache();
};
const member = async (name: string, extra: Json = { password: 'first-password' }) =>
  (await call('POST', '/users', { name, email: `${name.toLowerCase()}@acme.test`, role: 'responder', ...extra }, owner)).body;
const tokenIn = (text: string) => /set-password#([\w.-]+)/.exec(text.replace(/=\r?\n/g, ''))![1]!;
const mailTo = async (email: string, count = 1) => {
  const found = () => mails.filter((m) => m.includes(`To: ${email}`));
  await until(() => found().length >= count);
  return found()[count - 1]!;
};

beforeAll(async () => {
  smtp = fakeSmtp(mails);
  port = await listen(smtp);
  opsvorn = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'silent' });
  owner = (await call('POST', '/auth/setup', { name: 'Ada', email: 'ada@acme.test', password: 'owner-password', orgName: 'Acme' })).cookie;
});
afterAll(async () => {
  await opsvorn.close();
  smtp.close();
});

it('explains that email is needed while none is set up', async () => {
  expect((await call('GET', '/auth/status')).body.passwordReset).toBe(false);
  const res = await call('POST', '/auth/password/forgot', { email: 'ada@acme.test' });
  expect(res.status).toBe(400);
  expect(res.body.error).toContain('Ask an owner or admin');
  // An invitation still works: the link is there to share.
  const { user, invite } = await member('Mia', { invite: true });
  expect(invite).toMatchObject({ emailed: false, error: 'Email is not set up for this workspace' });
  expect((await call('POST', '/auth/password/reset', { token: tokenIn(invite.url), password: 'chosen-by-mia' })).body).toEqual({ email: user.email });
  expect((await login(user.email, 'chosen-by-mia')).status).toBe(200);
});

it('lets someone who forgot their password choose a new one, once', async () => {
  await useMail(port);
  expect((await call('GET', '/auth/status')).body.passwordReset).toBe(true);
  const { user } = await member('Grace');
  const before = await login(user.email, 'first-password');

  expect((await call('POST', '/auth/password/forgot', { email: 'Grace@acme.test ' })).body).toEqual({ ok: true });
  const mail = await mailTo(user.email);
  expect(mail).toContain('Subject: Choose a new password for Acme on Opsvorn');
  const token = tokenIn(mail);
  expect((await call('POST', '/auth/password/check', { token })).body).toEqual({ email: user.email, name: 'Grace', invited: false });

  const uses = await Promise.all([1, 2].map((n) => call('POST', '/auth/password/reset', { token, password: `second-password-${n}` })));
  expect(uses.map((r) => r.status).sort()).toEqual([200, 400]);
  // Choosing a password doesn't sign in by itself, so two-factor still applies.
  expect(uses.every((r) => !r.cookie)).toBe(true);
  const chosen = `second-password-${uses.findIndex((r) => r.status === 200) + 1}`;
  expect((await call('GET', '/auth/me', undefined, before.cookie)).status).toBe(401);
  expect((await login(user.email, 'first-password')).status).toBe(401);
  expect((await login(user.email, chosen)).status).toBe(200);
  expect((await call('POST', '/auth/password/check', { token })).status).toBe(400);
});

it('answers the same for unknown and deactivated people, without an email', async () => {
  const { user } = await member('Alan');
  await call('POST', `/users/${user.id}/deactivate`, {}, owner);
  const sent = mails.length;
  for (const email of [user.email, 'nobody@acme.test']) expect((await call('POST', '/auth/password/forgot', { email })).body).toEqual({ ok: true });
  const { entries } = (await call('GET', '/audit?action=password_forgotten', undefined, owner)).body;
  expect(entries.map((e: Json) => e.meta?.reason).slice(0, 2)).toEqual(['unknown_email', 'deactivated']);
  expect(mails).toHaveLength(sent);
  expect((await call('POST', `/users/${user.id}/password-link`, {}, owner)).body.error).toContain('Reactivate');
});

it('invites people by email and sends links on request', async () => {
  const { user, invite, temporaryPassword } = await member('Ivy', { invite: true });
  expect(temporaryPassword).toBeNull();
  expect(invite).toMatchObject({ emailed: true, expiresAt: expect.any(String) });
  const mail = await mailTo(user.email);
  expect(mail).toContain('Subject: Ada invited you to Acme on Opsvorn');
  expect((await call('POST', '/auth/password/check', { token: tokenIn(mail) })).body).toMatchObject({ name: 'Ivy', invited: true });

  // Someone who lost the invitation can ask for it on the sign-in page.
  await call('POST', '/auth/password/forgot', { email: user.email });
  const again = await mailTo(user.email, 2);
  expect(again).toContain('Subject: Finish joining Acme on Opsvorn');
  await call('POST', '/auth/password/reset', { token: tokenIn(again), password: 'chosen-by-ivy' });
  expect((await call('POST', '/auth/password/check', { token: tokenIn(mail) })).status).toBe(400);
  const ivy = (await login(user.email, 'chosen-by-ivy')).cookie;

  const link = (await call('POST', `/users/${user.id}/password-link`, {}, owner)).body;
  expect(link.emailed).toBe(true);
  expect((await call('POST', '/auth/password/check', { token: tokenIn(link.url) })).body.invited).toBe(false);
  expect((await call('POST', `/users/${user.id}/password-link`, {}, ivy)).status).toBe(403);
});

it('refuses expired and made-up links, and admins sending one to an owner', async () => {
  const [ada] = await opsvorn.ctx.db.select().from(users).limit(1);
  const claims = { t: 'pw', u: ada!.id, h: passwordFingerprint(ada!.passwordHash) };
  const soon = Math.floor(Date.now() / 1000) + 60;
  const tokens = [signToken({ ...claims, exp: soon - 120 }, opsvorn.ctx.secret), signToken({ ...claims, exp: soon }, 'another-secret'), signToken({ ...claims, t: 'mfa', exp: soon }, opsvorn.ctx.secret), 'x'];
  for (const token of tokens) expect((await call('POST', '/auth/password/reset', { token, password: 'taken-over-1' })).status).toBe(400);
  await member('Joan', { password: 'first-password', role: 'admin' });
  const joan = (await login('joan@acme.test', 'first-password')).cookie;
  expect((await call('POST', `/users/${ada!.id}/password-link`, {}, joan)).status).toBe(403);
});
