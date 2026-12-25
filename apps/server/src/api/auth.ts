import { and, asc, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  clearSessionCookie,
  passwordFingerprint,
  RateLimiter,
  requireRole,
  resolveUser,
  revokeUserSessions,
  startSession,
  type AuthUser,
} from '../auth';
import { sendAccessLink, setPasswordFromLink, userFromPasswordLink } from '../auth/password-link';
import { qrSvg } from '../auth/qr';
import { seal, unseal } from '../auth/seal';
import { base32Decode, consumeRecoveryCode, hashRecoveryCode, newRecoveryCodes, newTotpSecret, otpauthUri, verifyTotp } from '../auth/totp';
import { contactMethods, customRoles, escalationPolicies, escalationSteps, services, sessions, ssoProviders, userMfa, users } from '../db/schema';
import { loadSystemSettings, setSetting, type Ctx } from '../engine/context';
import { hashPassword, signToken, verifyPassword, verifyToken } from '../lib/crypto';
import { badRequest, conflict, errorMessage, forbidden, HttpError, notFound, unauthorized } from '../lib/util';
import { recordAudit, requestContext } from '../platform/audit';
import { loadSecurityPolicy } from '../platform/settings';
import { teamsOfUser } from '../platform/teams';
import { publicUser, type UserRow } from '../platform/users';
import { VERSION } from '../version';
import { audit, parse, pid, UUID_RE, type Routes } from './helpers';

export { publicUser };

export const zEmail = z.string().trim().toLowerCase().pipe(z.email('Invalid email address'));
export const zPassword = z.string().min(8, 'Password must be at least 8 characters').max(200);
const zLinkToken = z.string().min(1).max(1000);
export const zTimezone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'Unknown time zone');

let dummyHash: Promise<string> | null = null;

/**
 * Creates the first (owner) account together with a default escalation policy and service so a
 * new installation can page someone immediately. Fails if any user already exists.
 */
export async function createInitialOwner(ctx: Ctx, body: { name: string; email: string; password: string; orgName?: string; timezone?: string }) {
  return ctx.mutex.run('setup', async () => {
    const [row] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(users);
    if (Number(row?.n ?? 0) > 0) throw conflict('Setup has already been completed');
    const [owner] = await ctx.db
      .insert(users)
      .values({ email: body.email, name: body.name, passwordHash: await hashPassword(body.password), role: 'owner', ...(body.timezone ? { timezone: body.timezone } : {}) })
      .returning();
    await ctx.db.insert(contactMethods).values({ userId: owner!.id, name: 'Email', type: 'email', config: { to: owner!.email }, statusUpdates: true });
    const [policy] = await ctx.db
      .insert(escalationPolicies)
      .values({ name: 'Default', description: 'Pages the owner; edit it to add schedules and more steps.', repeat: 2 })
      .returning();
    await ctx.db.insert(escalationSteps).values({ policyId: policy!.id, position: 0, delayMinutes: 5, targets: [{ type: 'user', id: owner!.id }] });
    await ctx.db.insert(services).values({ name: 'Default service', description: 'Created during setup', escalationPolicyId: policy!.id });
    if (body.orgName) await setSetting(ctx.db, 'general', { orgName: body.orgName });
    await loadSystemSettings(ctx.db, true);
    return owner!;
  });
}

// ------------------------------------------------------------------ two-factor helpers

/** Seal purpose of stored authenticator secrets (the platform demo seeds one). */
export const TOTP_PURPOSE = 'totp';
const CHALLENGE_TTL_S = 5 * 60;
const EXPIRED_CHALLENGE = 'Your sign-in attempt expired. Sign in again.';

/** Proof that the password was right, exchanged for a session once the second factor checks out. */
interface MfaChallenge {
  t: 'mfa';
  u: string;
  h: string;
  p: 'verify' | 'enroll';
  exp: number;
}

type MfaRow = typeof userMfa.$inferSelect;

/** Issuer shown in authenticator apps. */
async function totpIssuer(ctx: Ctx): Promise<string> {
  const { general } = await loadSystemSettings(ctx.db);
  return general.orgName ? `Opsvorn (${general.orgName})` : 'Opsvorn';
}

export async function loadMfa(ctx: Ctx, userId: string): Promise<MfaRow | null> {
  const [row] = await ctx.db.select().from(userMfa).where(eq(userMfa.userId, userId));
  return row ?? null;
}

/** Starts (or restarts) enrollment: a new secret that is only enabled once a code checks out. */
async function beginEnrollment(ctx: Ctx, user: Pick<UserRow, 'id' | 'email'>) {
  const existing = await loadMfa(ctx, user.id);
  if (existing?.enabledAt) throw conflict('Two-factor authentication is already on');
  const secret = newTotpSecret();
  const sealed = seal(ctx.secret, TOTP_PURPOSE, secret);
  await ctx.db
    .insert(userMfa)
    .values({ userId: user.id, secret: sealed })
    .onConflictDoUpdate({ target: userMfa.userId, set: { secret: sealed, enabledAt: null, lastStep: null, recoveryCodes: [], recoveryGeneratedAt: null, createdAt: new Date() } });
  const uri = otpauthUri({ secret, issuer: await totpIssuer(ctx), account: user.email });
  return { secret, uri, qr: qrSvg(uri) };
}

/** Accepts a TOTP code once (the step is recorded atomically, so a replayed code fails). */
async function acceptTotp(ctx: Ctx, row: MfaRow, code: string): Promise<boolean> {
  const secret = unseal(ctx.secret, TOTP_PURPOSE, row.secret);
  const key = secret ? base32Decode(secret) : null;
  if (!key) throw new HttpError(500, 'The two-factor secret cannot be decrypted (did the instance secret change?)');
  const step = verifyTotp(key, code, { lastStep: row.lastStep });
  if (step === null) return false;
  const updated = await ctx.db
    .update(userMfa)
    .set({ lastStep: step })
    .where(and(eq(userMfa.userId, row.userId), or(isNull(userMfa.lastStep), lt(userMfa.lastStep, step))))
    .returning({ userId: userMfa.userId });
  return updated.length > 0;
}

/** Uses up a recovery code; returns how many are left, or null when it is not valid. */
async function acceptRecoveryCode(ctx: Ctx, row: MfaRow, code: string): Promise<number | null> {
  const remaining = consumeRecoveryCode(row.recoveryCodes, code);
  if (!remaining) return null;
  const updated = await ctx.db
    .update(userMfa)
    .set({ recoveryCodes: remaining })
    .where(and(eq(userMfa.userId, row.userId), sql`${userMfa.recoveryCodes} = ${JSON.stringify(row.recoveryCodes)}::jsonb`))
    .returning({ userId: userMfa.userId });
  return updated.length ? remaining.length : null;
}

async function activateEnrollment(ctx: Ctx, userId: string, code: string): Promise<string[]> {
  const row = await loadMfa(ctx, userId);
  if (!row) throw badRequest('Start two-factor setup first');
  if (row.enabledAt) throw conflict('Two-factor authentication is already on');
  if (!(await acceptTotp(ctx, row, code))) throw badRequest('That code is not valid. Check that the time on your phone is correct and enter the newest code.');
  const codes = newRecoveryCodes();
  const now = new Date();
  await ctx.db.update(userMfa).set({ enabledAt: now, recoveryCodes: codes.map(hashRecoveryCode), recoveryGeneratedAt: now }).where(eq(userMfa.userId, userId));
  return codes;
}

/** A member's live sessions, most recently active first. */
export async function listUserSessions(ctx: Ctx, userId: string, currentId?: string) {
  const list = await ctx.db
    .select({ session: sessions, providerName: ssoProviders.name })
    .from(sessions)
    .leftJoin(ssoProviders, eq(ssoProviders.id, sessions.providerId))
    .where(and(eq(sessions.userId, userId), sql`${sessions.expiresAt} > now()`))
    .orderBy(desc(sessions.lastSeenAt));
  return list.map(({ session: s, providerName }) => ({
    id: s.id,
    method: s.method,
    providerName,
    mfa: s.mfa,
    ip: s.ip,
    userAgent: s.userAgent,
    createdAt: s.createdAt,
    lastSeenAt: s.lastSeenAt,
    expiresAt: s.expiresAt,
    current: s.id === currentId,
  }));
}

const zCode = z.string().trim().min(1).max(64);

export const authRoutes: Routes = (app, { ctx }) => {
  const loginLimiter = new RateLimiter(10, 15 * 60_000);
  const mfaLimiter = new RateLimiter(10, 15 * 60_000);
  const forgotByAddress = new RateLimiter(10, 15 * 60_000);
  const forgotByEmail = new RateLimiter(3, 15 * 60_000);
  const signedIn = { preHandler: requireRole(ctx) };

  const challengeFor = (user: UserRow, purpose: MfaChallenge['p']) =>
    signToken({ t: 'mfa', u: user.id, h: passwordFingerprint(user.passwordHash), p: purpose, exp: Math.floor(Date.now() / 1000) + CHALLENGE_TTL_S }, ctx.secret);

  const userFromChallenge = async (token: string, purpose: MfaChallenge['p']): Promise<UserRow> => {
    const payload = verifyToken<MfaChallenge>(token, ctx.secret);
    if (!payload || payload.t !== 'mfa' || payload.p !== purpose || typeof payload.u !== 'string' || !UUID_RE.test(payload.u)) throw unauthorized(EXPIRED_CHALLENGE);
    const [user] = await ctx.db.select().from(users).where(eq(users.id, payload.u));
    if (!user || user.deactivatedAt || user.kind === 'service' || passwordFingerprint(user.passwordHash) !== payload.h) throw unauthorized(EXPIRED_CHALLENGE);
    return user;
  };

  const auditAs = (req: FastifyRequest, userId: string, action: string, meta?: Record<string, unknown>) =>
    recordAudit(ctx.db, { userId, action, entityType: 'user', entityId: userId, meta, via: 'session', ...requestContext(req) });

  /** Final step of every password sign-in. */
  const finishLogin = async (req: FastifyRequest, reply: FastifyReply, user: UserRow, mfa: false | 'totp' | 'recovery' | 'enrolled') => {
    await startSession(ctx, req, reply, user, { method: 'password', mfa: Boolean(mfa) });
    await auditAs(req, user.id, 'login', { method: 'password', ...(mfa ? { mfa } : {}) });
    return publicUser(user);
  };

  /** Session-only endpoints (two-factor, sessions): API keys cannot change how a person signs in. */
  const sessionUser = (req: FastifyRequest): AuthUser => {
    const user = req.user!;
    if (user.via !== 'session') throw forbidden('Only available when signed in to the web app');
    return user;
  };

  // ------------------------------------------------------------ status, setup, sign-in

  app.get('/auth/status', async (req) => {
    const [row] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(users);
    const user = await resolveUser(ctx, req).catch(() => null);
    const { general, smtp } = await loadSystemSettings(ctx.db);
    const policy = await loadSecurityPolicy(ctx.db);
    const sso = await ctx.db
      .select({ id: ssoProviders.id, name: ssoProviders.name, preset: ssoProviders.preset })
      .from(ssoProviders)
      .where(and(eq(ssoProviders.enabled, true), eq(ssoProviders.kind, 'oidc')))
      .orderBy(asc(ssoProviders.name));
    return {
      setupRequired: !ctx.config.organization && Number(row?.n ?? 0) === 0,
      ...(ctx.config.organization ? { hosted: true } : {}),
      user,
      orgName: general.orgName ?? null,
      version: VERSION,
      url: ctx.config.baseUrl,
      sso,
      passwordLogin: !policy.enforceSso,
      passwordReset: Boolean(smtp.host),
      requireMfa: policy.requireMfa,
    };
  });

  app.post('/auth/setup', async (req, reply) => {
    if (ctx.config.organization) throw forbidden('Hosted organizations are provisioned during registration.');
    const body = parse(
      z.object({ name: z.string().trim().min(1).max(100), email: zEmail, password: zPassword, orgName: z.string().trim().max(100).optional(), timezone: zTimezone.optional().catch(undefined) }),
      req.body,
    );
    const user = await createInitialOwner(ctx, body);
    await startSession(ctx, req, reply, user, { method: 'setup' });
    req.user = { ...publicUser(user), role: 'owner', via: 'session' };
    await audit(ctx, req, 'setup', 'user', user.id);
    return { user: publicUser(user) };
  });

  app.post('/auth/login', async (req, reply) => {
    const body = parse(z.object({ email: zEmail, password: z.string().min(1).max(200) }), req.body);
    const key = `${req.ip}|${body.email}`;
    loginLimiter.check(key);
    const [user] = await ctx.db.select().from(users).where(eq(users.email, body.email));
    dummyHash ??= hashPassword('opsvorn-timing-equalizer');
    const ok = await verifyPassword(body.password, user?.passwordHash ?? (await dummyHash));
    if (!user || !user.passwordHash || !ok || user.kind === 'service') {
      if (user && user.kind !== 'service') await auditAs(req, user.id, 'login_failed', { reason: user.passwordHash ? 'wrong_password' : 'no_password' });
      // Unknown addresses are recorded too, so password spraying shows up in the audit log and SIEM.
      else if (!user) await recordAudit(ctx.db, { action: 'login_failed', entityType: 'user', meta: { email: body.email, reason: 'unknown_email' }, ...requestContext(req) });
      throw unauthorized('Invalid email or password');
    }
    loginLimiter.reset(key);
    if (user.deactivatedAt) throw forbidden('This account is deactivated. Ask an administrator to reactivate it.');
    const policy = await loadSecurityPolicy(ctx.db);
    if (policy.enforceSso && !policy.breakGlassUserIds.includes(user.id)) {
      await auditAs(req, user.id, 'login_failed', { reason: 'sso_required' });
      throw forbidden('Your organization signs in with single sign-on. Use the SSO button instead.');
    }
    const mfa = await loadMfa(ctx, user.id);
    if (mfa?.enabledAt) return { mfaRequired: true, challenge: challengeFor(user, 'verify') };
    if (policy.requireMfa) return { mfaEnrollmentRequired: true, challenge: challengeFor(user, 'enroll') };
    return { user: await finishLogin(req, reply, user, false) };
  });

  /** Second step of a password sign-in: a TOTP code or a recovery code. */
  /** The answer is the same for every address and comes before the email, so it doesn't tell who has an account. */
  app.post('/auth/password/forgot', async (req) => {
    const { email } = parse(z.object({ email: zEmail }), req.body);
    if (!(await loadSystemSettings(ctx.db)).smtp.host) throw badRequest('This workspace can’t send email yet. Ask an owner or admin to set a new password for you.');
    forgotByAddress.check(req.ip);
    forgotByEmail.check(email);
    const [user] = await ctx.db.select().from(users).where(eq(users.email, email));
    if (!user || user.kind === 'service' || user.deactivatedAt) {
      const reason = !user ? 'unknown_email' : user.deactivatedAt ? 'deactivated' : 'service_account';
      await recordAudit(ctx.db, { action: 'password_forgotten', entityType: 'user', entityId: user?.id, meta: { email, reason }, ...requestContext(req) });
      return { ok: true };
    }
    await auditAs(req, user.id, 'password_forgotten');
    void sendAccessLink(ctx, user, { asked: true })
      .then((link) => link.error && ctx.log.warn(`password email to a member failed: ${link.error}`))
      .catch((err) => ctx.log.error(`password email to a member failed: ${errorMessage(err)}`));
    return { ok: true };
  });

  app.post('/auth/password/check', async (req) => {
    const { token } = parse(z.object({ token: zLinkToken }), req.body);
    const user = await userFromPasswordLink(ctx, token);
    return { email: user.email, name: user.name, invited: !user.passwordHash };
  });

  app.post('/auth/password/reset', async (req) => {
    const body = parse(z.object({ token: zLinkToken, password: zPassword }), req.body);
    const { user, invited } = await setPasswordFromLink(ctx, body.token, body.password);
    loginLimiter.reset(`${req.ip}|${user.email}`);
    await auditAs(req, user.id, invited ? 'invitation_accepted' : 'password_reset');
    return { email: user.email };
  });

  app.post('/auth/login/mfa', async (req, reply) => {
    const body = parse(z.object({ challenge: z.string().min(1).max(2000), code: zCode.optional(), recoveryCode: zCode.optional() }), req.body);
    if (!body.code && !body.recoveryCode) throw badRequest('Enter the code from your authenticator app or a recovery code');
    const user = await userFromChallenge(body.challenge, 'verify');
    mfaLimiter.check(user.id);
    const row = await loadMfa(ctx, user.id);
    if (!row?.enabledAt) throw unauthorized(EXPIRED_CHALLENGE);
    if (body.code) {
      if (!(await acceptTotp(ctx, row, body.code))) {
        await auditAs(req, user.id, 'login_failed', { reason: 'wrong_mfa_code' });
        throw unauthorized('That code is not valid. Enter the newest code from your authenticator app.');
      }
      mfaLimiter.reset(user.id);
      return { user: await finishLogin(req, reply, user, 'totp') };
    }
    const left = await acceptRecoveryCode(ctx, row, body.recoveryCode!);
    if (left === null) {
      await auditAs(req, user.id, 'login_failed', { reason: 'wrong_recovery_code' });
      throw unauthorized('That recovery code is not valid or was already used');
    }
    mfaLimiter.reset(user.id);
    await auditAs(req, user.id, 'mfa_recovery_code_used', { remaining: left });
    return { user: await finishLogin(req, reply, user, 'recovery'), recoveryCodesLeft: left };
  });

  /** Enrollment during sign-in when the organization requires two-factor authentication. */
  app.post('/auth/login/mfa/enroll', async (req) => {
    const body = parse(z.object({ challenge: z.string().min(1).max(2000) }), req.body);
    const user = await userFromChallenge(body.challenge, 'enroll');
    return beginEnrollment(ctx, user);
  });

  app.post('/auth/login/mfa/activate', async (req, reply) => {
    const body = parse(z.object({ challenge: z.string().min(1).max(2000), code: zCode }), req.body);
    const user = await userFromChallenge(body.challenge, 'enroll');
    mfaLimiter.check(user.id);
    const recoveryCodes = await activateEnrollment(ctx, user.id, body.code);
    mfaLimiter.reset(user.id);
    await auditAs(req, user.id, 'mfa_enable');
    return { user: await finishLogin(req, reply, user, 'enrolled'), recoveryCodes };
  });

  app.post('/auth/logout', async (req, reply) => {
    const user = await resolveUser(ctx, req).catch(() => null);
    if (user?.sessionId) {
      await ctx.db.delete(sessions).where(eq(sessions.id, user.sessionId));
      await auditAs(req, user.id, 'logout');
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  // ------------------------------------------------------------ profile

  app.get('/auth/me', signedIn, async (req) => {
    const me = req.user!;
    const [row] = await ctx.db
      .select({ kind: users.kind, source: users.source, hasPassword: sql<boolean>`${users.passwordHash} is not null`, customRoleName: customRoles.name })
      .from(users)
      .leftJoin(customRoles, eq(customRoles.id, users.customRoleId))
      .where(eq(users.id, me.id));
    const mfa = await loadMfa(ctx, me.id);
    return {
      ...me,
      kind: row?.kind ?? 'human',
      source: row?.source ?? 'local',
      hasPassword: Boolean(row?.hasPassword),
      customRoleName: row?.customRoleName ?? null,
      mfaEnabled: Boolean(mfa?.enabledAt),
      teams: await teamsOfUser(ctx.db, me.id),
    };
  });

  app.patch('/auth/me', signedIn, async (req, reply) => {
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(100).optional(),
        timezone: zTimezone.optional(),
        currentPassword: z.string().optional(),
        newPassword: zPassword.optional(),
      }),
      req.body,
    );
    const [user] = await ctx.db.select().from(users).where(eq(users.id, req.user!.id));
    if (!user) throw unauthorized();
    const patch: Partial<typeof users.$inferInsert> = {};
    if (body.name) patch.name = body.name;
    if (body.timezone) patch.timezone = body.timezone;
    if (body.newPassword) {
      if (!user.passwordHash) throw badRequest('Your account signs in with single sign-on and has no password');
      if (!(await verifyPassword(body.currentPassword ?? '', user.passwordHash))) throw badRequest('Current password is incorrect');
      patch.passwordHash = await hashPassword(body.newPassword);
    }
    if (!Object.keys(patch).length) return { user: publicUser(user) };
    const [updated] = await ctx.db.update(users).set(patch).where(eq(users.id, user.id)).returning();
    if (patch.passwordHash) {
      // Every other browser is signed out; this one gets a fresh session.
      await revokeUserSessions(ctx, user.id);
      if (req.user!.via === 'session') await startSession(ctx, req, reply, updated!, { method: 'password', mfa: Boolean((await loadMfa(ctx, user.id))?.enabledAt) });
    }
    await audit(ctx, req, patch.passwordHash ? 'password_change' : 'update', 'user', user.id, patch.passwordHash ? undefined : { fields: Object.keys(patch) });
    return { user: publicUser(updated!) };
  });

  // ------------------------------------------------------------ two-factor authentication (self-service)

  app.get('/auth/mfa', signedIn, async (req) => {
    const row = await loadMfa(ctx, req.user!.id);
    const policy = await loadSecurityPolicy(ctx.db);
    return {
      enabled: Boolean(row?.enabledAt),
      enabledAt: row?.enabledAt ?? null,
      pending: Boolean(row && !row.enabledAt),
      recoveryCodesLeft: row?.enabledAt ? row.recoveryCodes.length : 0,
      recoveryGeneratedAt: row?.recoveryGeneratedAt ?? null,
      required: policy.requireMfa,
    };
  });

  app.post('/auth/mfa/enroll', signedIn, async (req) => {
    const user = sessionUser(req);
    return beginEnrollment(ctx, user);
  });

  app.post('/auth/mfa/activate', signedIn, async (req) => {
    const user = sessionUser(req);
    const body = parse(z.object({ code: zCode }), req.body);
    mfaLimiter.check(user.id);
    const recoveryCodes = await activateEnrollment(ctx, user.id, body.code);
    mfaLimiter.reset(user.id);
    if (user.sessionId) await ctx.db.update(sessions).set({ mfa: true }).where(eq(sessions.id, user.sessionId));
    await audit(ctx, req, 'mfa_enable', 'user', user.id);
    return { recoveryCodes };
  });

  /** A confirmation code is required so a stolen session cannot silently weaken the account. */
  const confirmSecondFactor = async (user: AuthUser, code: string) => {
    mfaLimiter.check(user.id);
    const row = await loadMfa(ctx, user.id);
    if (!row?.enabledAt) throw badRequest('Two-factor authentication is not on');
    const ok = /^\d[\d\s]*$/.test(code) ? await acceptTotp(ctx, row, code) : (await acceptRecoveryCode(ctx, row, code)) !== null;
    if (!ok) throw badRequest('That code is not valid');
    mfaLimiter.reset(user.id);
    return row;
  };

  app.post('/auth/mfa/recovery-codes', signedIn, async (req) => {
    const user = sessionUser(req);
    const body = parse(z.object({ code: zCode }), req.body);
    await confirmSecondFactor(user, body.code);
    const codes = newRecoveryCodes();
    await ctx.db.update(userMfa).set({ recoveryCodes: codes.map(hashRecoveryCode), recoveryGeneratedAt: new Date() }).where(eq(userMfa.userId, user.id));
    await audit(ctx, req, 'mfa_recovery_codes', 'user', user.id);
    return { recoveryCodes: codes };
  });

  app.delete('/auth/mfa', signedIn, async (req) => {
    const user = sessionUser(req);
    const body = parse(z.object({ code: zCode.optional() }), req.body);
    const row = await loadMfa(ctx, user.id);
    if (row && !row.enabledAt) {
      // Abandoned enrollment: nothing to protect yet.
      await ctx.db.delete(userMfa).where(eq(userMfa.userId, user.id));
      return { ok: true };
    }
    if ((await loadSecurityPolicy(ctx.db)).requireMfa) throw forbidden('Your organization requires two-factor authentication');
    if (!body.code) throw badRequest('Enter a code from your authenticator app to turn two-factor authentication off');
    await confirmSecondFactor(user, body.code);
    await ctx.db.delete(userMfa).where(eq(userMfa.userId, user.id));
    await audit(ctx, req, 'mfa_disable', 'user', user.id);
    return { ok: true };
  });

  // ------------------------------------------------------------ sessions

  app.get('/auth/sessions', signedIn, async (req) => listUserSessions(ctx, req.user!.id, req.user!.sessionId));

  /** Signs out every other browser. */
  app.delete('/auth/sessions', signedIn, async (req) => {
    const user = sessionUser(req);
    const revoked = await revokeUserSessions(ctx, user.id, user.sessionId);
    await audit(ctx, req, 'sessions_revoke', 'user', user.id, { revoked });
    return { revoked };
  });

  app.delete('/auth/sessions/:id', signedIn, async (req, reply) => {
    const user = sessionUser(req);
    const id = pid(req);
    const removed = await ctx.db
      .delete(sessions)
      .where(and(eq(sessions.id, id), eq(sessions.userId, user.id)))
      .returning({ id: sessions.id });
    if (!removed.length) throw notFound('Session');
    if (id === user.sessionId) clearSessionCookie(reply);
    await audit(ctx, req, 'session_revoke', 'user', user.id, { session: id });
    return { ok: true };
  });

  // ------------------------------------------------------------ member list (pickers everywhere)

  app.get('/users', signedIn, async (req) => {
    const q = req.query as { all?: string; kind?: string };
    const all = q.all === '1' || q.all === 'true';
    const kind = q.kind === 'service' ? 'service' : q.kind === 'human' || !all ? 'human' : null;
    const list = await ctx.db
      .select()
      .from(users)
      .where(kind ? eq(users.kind, kind) : undefined)
      .orderBy(asc(users.name));
    return list.map(publicUser);
  });

};
