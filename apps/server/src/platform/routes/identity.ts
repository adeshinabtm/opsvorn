// Authentication settings: the security policy (2FA, SSO enforcement, sessions, email domains),
// OpenID Connect providers with the sign-in redirect and callback, and SCIM tokens.
import { and, asc, count, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requirePermission, startSession, type AuthUser } from '../../auth';
import { seal } from '../../auth/seal';
import { scimTokens, sessions, ssoIdentities, ssoProviders, teams, userMfa, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { randomToken, sha256, signToken, verifyToken } from '../../lib/crypto';
import { badRequest, errorMessage, notFound } from '../../lib/util';
import { SSO_PRESETS, type SecurityPolicy } from '../../shared/platform';
import { audit, parse, pid, UUID_RE, zId, type Routes } from '../../api/helpers';
import { diffChanges, recordAudit, requestContext } from '../audit';
import {
  authorizationRequest,
  callbackUrl,
  DEFAULT_OIDC_CONFIG,
  exchangeCode,
  OIDC_CALLBACK_PATH,
  oidcConfigOf,
  profileFromClaims,
  signInWithProfile,
  SSO_COOKIE,
  SSO_SECRET_PURPOSE,
  SsoError,
  testOidcProvider,
  type OidcConfig,
  type SsoProviderRow,
  type SsoState,
} from '../oidc';
import { loadScimSettings, loadSecurityPolicy, saveScimSettings, saveSecurityPolicy } from '../settings';
import { assertCanGrantRole } from '../users';

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const zDomain = z
  .string()
  .trim()
  .toLowerCase()
  .transform((s) => s.replace(/^@/, ''))
  .refine((s) => DOMAIN_RE.test(s), 'Use domain names such as acme.com');
const zAssignableRole = z.enum(['viewer', 'responder', 'admin']);

const policyBody = z
  .object({
    requireMfa: z.boolean(),
    enforceSso: z.boolean(),
    breakGlassUserIds: z.array(zId).max(20),
    sessionIdleMinutes: z.number().int().min(0).max(43_200),
    sessionMaxHours: z.number().int().min(1).max(8_760),
    allowedEmailDomains: z.array(zDomain).max(50),
  })
  .partial();

const isLocalHost = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
const zIssuer = z
  .string()
  .trim()
  .max(500)
  .refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === 'https:' || (u.protocol === 'http:' && isLocalHost(u.hostname));
    } catch {
      return false;
    }
  }, 'Use the https:// issuer URL of your identity provider');

const zMapping = z
  .object({
    group: z.string().trim().min(1).max(300),
    teamId: zId.nullable().optional(),
    role: zAssignableRole.nullable().optional(),
  })
  .refine((m) => m.teamId || m.role, 'Map each group to a team, a role or both');

const zPreset = z.enum(['okta', 'entra', 'google', 'auth0', 'keycloak', 'generic']);
const providerBody = z.object({
  name: z.string().trim().min(1).max(80),
  preset: zPreset.default('generic'),
  enabled: z.boolean().default(true),
  issuer: zIssuer,
  clientId: z.string().trim().min(1).max(300),
  /** Omitted or empty keeps the stored secret; null removes it (public client with PKCE). */
  clientSecret: z.string().max(2000).nullable().optional(),
  scopes: z.string().trim().max(500).optional(),
  emailClaim: z.string().trim().min(1).max(200).optional(),
  nameClaim: z.string().trim().min(1).max(200).optional(),
  groupsClaim: z.string().trim().min(1).max(200).optional(),
  allowedDomains: z.array(zDomain).max(50).optional(),
  jitProvisioning: z.boolean().optional(),
  defaultRole: zAssignableRole.optional(),
  groupMappings: z.array(zMapping).max(200).optional(),
  syncRoles: z.boolean().optional(),
});
// Zod fills in defaults even for omitted optional fields, so a patch must not inherit them.
const providerPatch = providerBody.extend({ preset: zPreset.optional(), enabled: z.boolean().optional() }).partial();

const scimSettingsBody = z.object({ defaultRole: zAssignableRole, deprovision: z.enum(['deactivate', 'delete']) });

async function loadProvider(ctx: Ctx, id: string): Promise<SsoProviderRow> {
  const [row] = await ctx.db.select().from(ssoProviders).where(eq(ssoProviders.id, id));
  if (!row) throw notFound('Identity provider');
  return row;
}

async function presentProviders(ctx: Ctx, rows: SsoProviderRow[]) {
  const ids = rows.map((r) => r.id);
  const identities = ids.length
    ? await ctx.db.select({ providerId: ssoIdentities.providerId, n: count() }).from(ssoIdentities).where(inArray(ssoIdentities.providerId, ids)).groupBy(ssoIdentities.providerId)
    : [];
  const counts = new Map(identities.map((i) => [i.providerId, Number(i.n)]));
  return rows.map((row) => {
    const { clientSecret, ...config } = oidcConfigOf(row);
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      preset: row.preset,
      enabled: row.enabled,
      config: { ...config, hasSecret: Boolean(clientSecret) },
      redirectUri: callbackUrl(ctx),
      loginUrl: `${ctx.config.baseUrl}/api/v1/auth/sso/${row.id}/start`,
      identityCount: counts.get(row.id) ?? 0,
      lastLoginAt: row.lastLoginAt,
      lastError: row.lastError,
      lastErrorAt: row.lastErrorAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
}

/** Checks the roles and teams a provider hands out against what the admin may grant. */
async function checkProviderGrants(ctx: Ctx, actor: AuthUser, cfg: Pick<OidcConfig, 'defaultRole' | 'groupMappings'>) {
  assertCanGrantRole(actor, cfg.defaultRole);
  for (const m of cfg.groupMappings) if (m.role) assertCanGrantRole(actor, m.role);
  const teamIds = [...new Set(cfg.groupMappings.map((m) => m.teamId).filter((id): id is string => Boolean(id)))];
  if (teamIds.length) {
    const known = new Set((await ctx.db.select({ id: teams.id }).from(teams).where(inArray(teams.id, teamIds))).map((t) => t.id));
    const missing = teamIds.find((id) => !known.has(id));
    if (missing) throw badRequest('A group mapping points to a team that no longer exists');
  }
}

async function enabledProviderCount(ctx: Ctx, exceptId?: string): Promise<number> {
  const [row] = await ctx.db
    .select({ n: count() })
    .from(ssoProviders)
    .where(exceptId ? and(eq(ssoProviders.enabled, true), ne(ssoProviders.id, exceptId)) : eq(ssoProviders.enabled, true));
  return Number(row?.n ?? 0);
}

/** Active owners who can still sign in with a password (the break-glass candidates). */
async function ownerCandidates(ctx: Ctx) {
  const rows = await ctx.db
    .select({ id: users.id, name: users.name, email: users.email, hasPassword: sql<boolean>`${users.passwordHash} is not null`, mfa: userMfa.enabledAt })
    .from(users)
    .leftJoin(userMfa, eq(userMfa.userId, users.id))
    .where(and(eq(users.role, 'owner'), eq(users.kind, 'human'), isNull(users.deactivatedAt)))
    .orderBy(asc(users.name));
  return rows.map(({ mfa, ...r }) => ({ ...r, mfaEnabled: Boolean(mfa) }));
}

async function policyView(ctx: Ctx, policy: SecurityPolicy) {
  const [members] = await ctx.db
    .select({
      total: count(),
      withPassword: sql<number>`count(*) filter (where ${users.passwordHash} is not null)::int`,
      mfa: sql<number>`count(${userMfa.enabledAt})::int`,
    })
    .from(users)
    .leftJoin(userMfa, eq(userMfa.userId, users.id))
    .where(and(eq(users.kind, 'human'), isNull(users.deactivatedAt)));
  const [linked] = await ctx.db.select({ n: sql<number>`count(distinct ${ssoIdentities.userId})::int` }).from(ssoIdentities);
  const [active] = await ctx.db.select({ n: count() }).from(sessions).where(sql`${sessions.expiresAt} > now()`);
  return {
    policy,
    owners: await ownerCandidates(ctx),
    providers: { enabled: await enabledProviderCount(ctx) },
    stats: {
      members: Number(members?.total ?? 0),
      withPassword: Number(members?.withPassword ?? 0),
      mfaEnabled: Number(members?.mfa ?? 0),
      ssoLinked: Number(linked?.n ?? 0),
      activeSessions: Number(active?.n ?? 0),
    },
  };
}

const loginError = (reply: FastifyReply, message: string) => reply.redirect(`/login?sso_error=${encodeURIComponent(message.slice(0, 300))}`);

const isHttps = (ctx: Ctx) => ctx.config.baseUrl.startsWith('https://');

export const identityRoutes: Routes = (app, { ctx }) => {
  const canRead = { preHandler: requirePermission(ctx, 'settings.read') };
  const canWrite = { preHandler: requirePermission(ctx, 'sso.write') };

  // ------------------------------------------------------------------ security policy

  app.get('/security-policy', canRead, async () => policyView(ctx, await loadSecurityPolicy(ctx.db, true)));

  app.put('/security-policy', canWrite, async (req) => {
    const body = parse(policyBody, req.body);
    const current = await loadSecurityPolicy(ctx.db, true);
    const next: SecurityPolicy = { ...current, ...body };
    next.allowedEmailDomains = [...new Set(next.allowedEmailDomains)];
    next.breakGlassUserIds = [...new Set(next.breakGlassUserIds)];
    if (body.breakGlassUserIds || next.enforceSso) {
      const candidates = new Map((await ownerCandidates(ctx)).map((o) => [o.id, o]));
      if (body.breakGlassUserIds) {
        for (const id of next.breakGlassUserIds) {
          const owner = candidates.get(id);
          if (!owner) throw badRequest('Break-glass accounts must be active owners');
          if (!owner.hasPassword) throw badRequest(`${owner.name} has no password, so cannot be a break-glass account`);
        }
      } else {
        next.breakGlassUserIds = next.breakGlassUserIds.filter((id) => candidates.get(id)?.hasPassword);
      }
      if (next.enforceSso) {
        if (!(await enabledProviderCount(ctx))) throw badRequest('Add and enable an identity provider before enforcing single sign-on');
        if (!next.breakGlassUserIds.length) throw badRequest('Pick at least one break-glass owner who can still sign in with a password if the identity provider is down');
      }
    }
    await saveSecurityPolicy(ctx.db, next);
    const changes = diffChanges(current as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>, Object.keys(next));
    if (Object.keys(changes).length) await audit(ctx, req, 'update', 'security_policy', null, { changes });
    return policyView(ctx, next);
  });

  /** Signs everyone out (except the caller's own session). */
  app.post('/security-policy/revoke-sessions', canWrite, async (req) => {
    const keep = req.user!.sessionId;
    const removed = await ctx.db
      .delete(sessions)
      .where(keep ? ne(sessions.id, keep) : undefined)
      .returning({ id: sessions.id });
    await audit(ctx, req, 'sessions_revoke_all', 'security_policy', null, { sessions: removed.length });
    return { revoked: removed.length };
  });

  // ------------------------------------------------------------------ OpenID Connect providers

  app.get('/sso/providers', canRead, async () => ({
    providers: await presentProviders(ctx, await ctx.db.select().from(ssoProviders).orderBy(asc(ssoProviders.createdAt))),
    presets: SSO_PRESETS,
    redirectUri: callbackUrl(ctx),
  }));

  app.post('/sso/providers', canWrite, async (req, reply) => {
    const body = parse(providerBody, req.body);
    const config: OidcConfig = {
      ...DEFAULT_OIDC_CONFIG,
      issuer: body.issuer,
      clientId: body.clientId,
      clientSecret: body.clientSecret ? seal(ctx.secret, SSO_SECRET_PURPOSE, body.clientSecret) : '',
      scopes: body.scopes ?? SSO_PRESETS.find((p) => p.id === body.preset)?.scopes ?? DEFAULT_OIDC_CONFIG.scopes,
      emailClaim: body.emailClaim ?? DEFAULT_OIDC_CONFIG.emailClaim,
      nameClaim: body.nameClaim ?? DEFAULT_OIDC_CONFIG.nameClaim,
      groupsClaim: body.groupsClaim ?? SSO_PRESETS.find((p) => p.id === body.preset)?.groupsClaim ?? DEFAULT_OIDC_CONFIG.groupsClaim,
      allowedDomains: [...new Set(body.allowedDomains ?? [])],
      jitProvisioning: body.jitProvisioning ?? DEFAULT_OIDC_CONFIG.jitProvisioning,
      defaultRole: body.defaultRole ?? DEFAULT_OIDC_CONFIG.defaultRole,
      groupMappings: body.groupMappings ?? [],
      syncRoles: body.syncRoles ?? false,
    };
    await checkProviderGrants(ctx, req.user!, config);
    const [row] = await ctx.db
      .insert(ssoProviders)
      .values({ kind: 'oidc', name: body.name, preset: body.preset, enabled: body.enabled, config: config as unknown as Record<string, unknown> })
      .returning();
    await audit(ctx, req, 'create', 'sso_provider', row!.id, { name: row!.name, preset: row!.preset, issuer: config.issuer });
    const [out] = await presentProviders(ctx, [row!]);
    return reply.code(201).send(out);
  });

  app.patch('/sso/providers/:id', canWrite, async (req) => {
    const row = await loadProvider(ctx, pid(req));
    const body = parse(providerPatch, req.body);
    const before = oidcConfigOf(row);
    const config: OidcConfig = { ...before };
    for (const key of ['issuer', 'clientId', 'scopes', 'emailClaim', 'nameClaim', 'groupsClaim', 'jitProvisioning', 'defaultRole', 'groupMappings', 'syncRoles'] as const) {
      if (body[key] !== undefined) (config as unknown as Record<string, unknown>)[key] = body[key];
    }
    if (body.allowedDomains) config.allowedDomains = [...new Set(body.allowedDomains)];
    if (body.clientSecret === null) config.clientSecret = '';
    else if (body.clientSecret) config.clientSecret = seal(ctx.secret, SSO_SECRET_PURPOSE, body.clientSecret);
    await checkProviderGrants(ctx, req.user!, config);
    const enabled = body.enabled ?? row.enabled;
    if (row.enabled && !enabled && (await loadSecurityPolicy(ctx.db, true)).enforceSso && !(await enabledProviderCount(ctx, row.id))) {
      throw badRequest('Single sign-on is enforced and this is the only enabled provider: turn off enforcement first');
    }
    const [updated] = await ctx.db
      .update(ssoProviders)
      .set({ name: body.name ?? row.name, preset: body.preset ?? row.preset, enabled, config: config as unknown as Record<string, unknown>, updatedAt: new Date() })
      .where(eq(ssoProviders.id, row.id))
      .returning();
    const changes = {
      ...diffChanges(row, updated!, ['name', 'preset', 'enabled']),
      ...diffChanges(before as unknown as Record<string, unknown>, config as unknown as Record<string, unknown>, Object.keys(config), ['clientSecret']),
    };
    if (Object.keys(changes).length) await audit(ctx, req, 'update', 'sso_provider', row.id, { name: updated!.name, changes });
    const [out] = await presentProviders(ctx, [updated!]);
    return out;
  });

  app.delete('/sso/providers/:id', canWrite, async (req, reply) => {
    const row = await loadProvider(ctx, pid(req));
    if (row.enabled && (await loadSecurityPolicy(ctx.db, true)).enforceSso && !(await enabledProviderCount(ctx, row.id))) {
      throw badRequest('Single sign-on is enforced and this is the only enabled provider: turn off enforcement first');
    }
    await ctx.db.delete(ssoProviders).where(eq(ssoProviders.id, row.id));
    await audit(ctx, req, 'delete', 'sso_provider', row.id, { name: row.name });
    return reply.code(204).send();
  });

  /** Checks an issuer before saving (discovery document and signing keys). */
  app.post('/sso/test', canWrite, async (req) => {
    const { issuer } = parse(z.object({ issuer: zIssuer }), req.body);
    try {
      return { ok: true, ...(await testOidcProvider(issuer)) };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  app.post('/sso/providers/:id/test', canWrite, async (req) => {
    const row = await loadProvider(ctx, pid(req));
    try {
      const result = await testOidcProvider(oidcConfigOf(row).issuer);
      if (row.lastError) await ctx.db.update(ssoProviders).set({ lastError: null, lastErrorAt: null }).where(eq(ssoProviders.id, row.id));
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  app.get('/sso/providers/:id/identities', canRead, async (req) => {
    const row = await loadProvider(ctx, pid(req));
    return ctx.db
      .select({
        subject: ssoIdentities.subject,
        email: ssoIdentities.email,
        groups: ssoIdentities.groups,
        lastLoginAt: ssoIdentities.lastLoginAt,
        createdAt: ssoIdentities.createdAt,
        userId: users.id,
        userName: users.name,
      })
      .from(ssoIdentities)
      .innerJoin(users, eq(users.id, ssoIdentities.userId))
      .where(eq(ssoIdentities.providerId, row.id))
      .orderBy(sql`${ssoIdentities.lastLoginAt} desc nulls last`)
      .limit(500);
  });

  /** Starts a sign-in: redirects the browser to the identity provider. */
  app.get('/auth/sso/:id/start', async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { returnTo?: string; login_hint?: string };
    const [provider] = UUID_RE.test(id) ? await ctx.db.select().from(ssoProviders).where(and(eq(ssoProviders.id, id), eq(ssoProviders.enabled, true))) : [];
    if (!provider) return loginError(reply, 'This single sign-on option is not available any more');
    try {
      const { url, state } = await authorizationRequest(ctx, provider, q.returnTo ?? '/', typeof q.login_hint === 'string' ? q.login_hint.slice(0, 200) : undefined);
      reply.setCookie(SSO_COOKIE, signToken({ ...state }, ctx.secret), { path: '/', httpOnly: true, sameSite: 'lax', secure: isHttps(ctx), maxAge: 600 });
      return reply.redirect(url);
    } catch (err) {
      const message = err instanceof SsoError ? err.message : `Could not start single sign-on: ${errorMessage(err)}`;
      await ctx.db.update(ssoProviders).set({ lastError: message.slice(0, 500), lastErrorAt: new Date() }).where(eq(ssoProviders.id, provider.id));
      return loginError(reply, message);
    }
  });

  // ------------------------------------------------------------------ SCIM tokens and settings

  app.get('/scim/tokens', canRead, async () =>
    ctx.db
      .select({
        id: scimTokens.id,
        name: scimTokens.name,
        prefix: scimTokens.prefix,
        lastUsedAt: scimTokens.lastUsedAt,
        requestCount: scimTokens.requestCount,
        createdAt: scimTokens.createdAt,
        createdByName: users.name,
      })
      .from(scimTokens)
      .leftJoin(users, eq(users.id, scimTokens.createdBy))
      .orderBy(asc(scimTokens.createdAt)),
  );

  app.post('/scim/tokens', canWrite, async (req, reply) => {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(80) }), req.body);
    const token = `vgs_${randomToken(32)}`;
    const [row] = await ctx.db
      .insert(scimTokens)
      .values({ name, prefix: token.slice(0, 12), tokenHash: sha256(token), createdBy: req.user!.id })
      .returning({ id: scimTokens.id, name: scimTokens.name, prefix: scimTokens.prefix, createdAt: scimTokens.createdAt });
    await audit(ctx, req, 'create', 'scim_token', row!.id, { name, prefix: row!.prefix });
    return reply.code(201).send({ ...row!, token, lastUsedAt: null, requestCount: 0, createdByName: req.user!.name });
  });

  app.delete('/scim/tokens/:id', canWrite, async (req, reply) => {
    const [row] = await ctx.db.delete(scimTokens).where(eq(scimTokens.id, pid(req))).returning();
    if (!row) throw notFound('SCIM token');
    await audit(ctx, req, 'delete', 'scim_token', row.id, { name: row.name, prefix: row.prefix });
    return reply.code(204).send();
  });

  const scimView = async (settings: Awaited<ReturnType<typeof loadScimSettings>>) => {
    const [stats] = await ctx.db
      .select({
        users: sql<number>`(select count(*)::int from ${users} where ${users.source} = 'scim')`,
        groups: sql<number>`(select count(*)::int from ${teams} where ${teams.source} = 'scim')`,
        lastRequestAt: sql<string | null>`(select max(${scimTokens.lastUsedAt}) from ${scimTokens})`,
      })
      .from(sql`(select 1) as one`);
    return {
      settings,
      endpoint: `${ctx.config.baseUrl}/scim/v2`,
      stats: { users: Number(stats?.users ?? 0), groups: Number(stats?.groups ?? 0), lastRequestAt: stats?.lastRequestAt ? new Date(stats.lastRequestAt).toISOString() : null },
    };
  };

  app.get('/scim/settings', canRead, async () => scimView(await loadScimSettings(ctx.db)));

  app.put('/scim/settings', canWrite, async (req) => {
    const body = parse(scimSettingsBody, req.body);
    assertCanGrantRole(req.user!, body.defaultRole);
    const before = await loadScimSettings(ctx.db);
    await saveScimSettings(ctx.db, body);
    const changes = diffChanges(before as unknown as Record<string, unknown>, body, ['defaultRole', 'deprovision']);
    if (Object.keys(changes).length) await audit(ctx, req, 'update', 'scim_settings', null, { changes });
    return scimView(body);
  });
};

/** Authentication methods in an ID token's `amr` claim that count as a second factor. */
const MFA_AMR = new Set(['mfa', 'otp', 'hwk', 'swk', 'fido', 'sms', 'totp', 'face', 'fpt']);

/** The OpenID Connect redirect URI (registered at the identity provider). */
export const oidcCallbackRoutes: Routes = (app, { ctx }) => {
  app.get(OIDC_CALLBACK_PATH, async (req: FastifyRequest, reply: FastifyReply) => {
    const q = req.query as { code?: string; state?: string; error?: string; error_description?: string };
    const raw = req.cookies?.[SSO_COOKIE];
    reply.clearCookie(SSO_COOKIE, { path: '/' });
    const state = raw ? verifyToken<SsoState>(raw, ctx.secret) : null;
    let provider: SsoProviderRow | undefined;
    let email: string | null = null;

    const fail = async (message: string, userId: string | null = null) => {
      await recordAudit(ctx.db, {
        userId,
        action: 'login_failed',
        entityType: 'user',
        entityId: userId,
        meta: { method: 'sso', provider: provider?.name ?? null, ...(email ? { email } : {}), reason: message.slice(0, 300) },
        ...requestContext(req),
      });
      if (provider) await ctx.db.update(ssoProviders).set({ lastError: message.slice(0, 500), lastErrorAt: new Date() }).where(eq(ssoProviders.id, provider.id));
      return loginError(reply, message);
    };

    if (!state || state.t !== 'sso' || typeof state.p !== 'string' || !UUID_RE.test(state.p)) {
      return loginError(reply, 'Your sign-in attempt expired or started in another browser. Please try again.');
    }
    [provider] = await ctx.db.select().from(ssoProviders).where(and(eq(ssoProviders.id, state.p), eq(ssoProviders.enabled, true)));
    if (!provider) return loginError(reply, 'This single sign-on option is not available any more');
    if (q.error) return fail(`${provider.name} did not sign you in: ${(q.error_description || q.error).slice(0, 200)}`);
    if (!q.state || q.state !== state.s) return fail('The sign-in response does not match this browser. Please try again.');
    if (!q.code) return fail('The identity provider did not return a sign-in code');

    try {
      const cfg = oidcConfigOf(provider);
      const claims = await exchangeCode(ctx, provider, state, q.code);
      const profile = profileFromClaims(cfg, claims);
      email = profile.email;
      const { user, created } = await signInWithProfile(ctx, provider, profile);
      const amr = Array.isArray(claims.amr) ? claims.amr : [];
      await startSession(ctx, req, reply, user, { method: 'sso', providerId: provider.id, mfa: amr.some((m) => typeof m === 'string' && MFA_AMR.has(m)) });
      const context = { ...requestContext(req), via: 'session' };
      if (created) {
        await recordAudit(ctx.db, { userId: user.id, action: 'create', entityType: 'user', entityId: user.id, meta: { name: user.name, email: user.email, role: user.role, source: 'sso', provider: provider.name }, ...context });
      }
      await recordAudit(ctx.db, { userId: user.id, action: 'login', entityType: 'user', entityId: user.id, meta: { method: 'sso', provider: provider.name }, ...context });
      if (provider.lastError) await ctx.db.update(ssoProviders).set({ lastError: null, lastErrorAt: null }).where(eq(ssoProviders.id, provider.id));
      return reply.redirect(state.r);
    } catch (err) {
      if (err instanceof SsoError) return fail(err.message);
      ctx.log.error('single sign-on failed', err);
      return fail(`Single sign-on failed: ${errorMessage(err)}`);
    }
  });
};
