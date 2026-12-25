import { and, asc, desc, eq, inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertSelfOrAdmin, RateLimiter, requirePermission, requireRole, revokeUserSessions, userCan, type AuthUser } from '../auth';
import { formatCidr } from '../auth/ip';
import { sendAccessLink } from '../auth/password-link';
import { apiKeys, contactMethods, customRoles, notificationRules, teamMembers, teams, userMfa, users } from '../db/schema';
import { loadSystemSettings } from '../engine/context';
import { hashPassword, randomToken, sha256 } from '../lib/crypto';
import { badRequest, conflict, errorMessage, forbidden, notFound } from '../lib/util';
import { testMessage } from '../notify/build';
import { maskConfig, providers, setupIssue, unmaskConfig, validateProviderConfig } from '../notify/providers';
import { loadSecurityPolicy } from '../platform/settings';
import { teamRoleOf } from '../platform/teams';
import {
  activeOwnerCount,
  assertCanGrantPermissions,
  assertCanGrantRole,
  assertCanManage,
  createMember,
  deleteMember,
  onCallReferences,
  publicUser,
  setDeactivated,
  storedRoleFor,
  type UserRow,
} from '../platform/users';
import { emailDomainAllowed, isPermission } from '../shared/platform';
import { accountEmail, confirmVerification, destinationChanged, sendVerification, VERIFIED_TYPES, verificationState } from '../paging/verify';
import { ROLE_RANK, type Role } from '../shared/types';
import { listUserSessions, zEmail, zPassword, zTimezone } from './auth';
import { audit, parse, pid, zId, zRole, type Routes } from './helpers';

const zConfig = z.record(z.string(), z.unknown());
const zScopes = z.array(z.string().refine(isPermission, 'Unknown permission')).min(1, 'Pick at least one permission').max(100);
const zAllowlist = z.array(z.string().trim().min(1).max(64)).max(50, 'At most 50 IP ranges');
const MAX_KEY_DAYS = 730;

/** Normalized CIDR blocks; 400 on anything that is not an IP address or range. */
export function normalizeAllowlist(list: string[]): string[] {
  const out: string[] = [];
  for (const entry of list) {
    const cidr = formatCidr(entry);
    if (!cidr) throw badRequest(`"${entry}" is not an IP address or CIDR range`);
    if (!out.includes(cidr)) out.push(cidr);
  }
  return out;
}

export const presentApiKey = (k: typeof apiKeys.$inferSelect) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  role: k.role,
  scopes: k.scopes ?? null,
  userId: k.userId,
  teamId: k.teamId,
  createdBy: k.createdBy,
  createdAt: k.createdAt,
  lastUsedAt: k.lastUsedAt,
  lastUsedIp: k.lastUsedIp,
  expiresAt: k.expiresAt,
  ipAllowlist: k.ipAllowlist,
  rotatedAt: k.rotatedAt,
  previousExpiresAt: k.previousExpiresAt && k.previousExpiresAt.getTime() > Date.now() ? k.previousExpiresAt : null,
});

export const userRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const canReadUsers = { preHandler: requirePermission(ctx, 'users.read') };
  const canWriteUsers = { preHandler: requirePermission(ctx, 'users.write') };

  const loadUser = async (id: string) => {
    const [u] = await ctx.db.select().from(users).where(eq(users.id, id));
    if (!u) throw notFound('User');
    return u;
  };
  const loadCustomRole = async (id: string) => {
    const [role] = await ctx.db.select().from(customRoles).where(eq(customRoles.id, id));
    if (!role) throw badRequest('That custom role no longer exists');
    return role;
  };
  const assertHuman = (u: UserRow) => {
    if (u.kind === 'service') throw badRequest('This is a service account; manage it under Service accounts');
  };
  const linkLimiter = new RateLimiter(5, 15 * 60_000);
  /** The name in "Ada invited you": only for people, not for API keys. */
  const senderOf = (actor: AuthUser) => (actor.via === 'session' ? actor.name : undefined);

  // ------------------------------------------------------------ members

  /** The member directory with teams, roles and (for admins) sign-in details. */
  app.get('/users/directory', canReadUsers, async (req) => {
    const admin = userCan(req.user, 'users.write');
    const list = await ctx.db
      .select({ user: users, customRoleName: customRoles.name })
      .from(users)
      .leftJoin(customRoles, eq(customRoles.id, users.customRoleId))
      .where(eq(users.kind, 'human'))
      .orderBy(asc(users.name));
    const memberships = await ctx.db
      .select({ userId: teamMembers.userId, id: teams.id, name: teams.name, handle: teams.handle, color: teams.color, role: teamMembers.role })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .orderBy(asc(teams.name));
    const mfa = admin ? new Set((await ctx.db.select({ userId: userMfa.userId }).from(userMfa).where(isNotNull(userMfa.enabledAt))).map((r) => r.userId)) : null;
    return list.map(({ user, customRoleName }) => ({
      ...publicUser(user),
      description: user.description,
      customRoleName,
      teams: memberships.filter((m) => m.userId === user.id).map(({ userId: _u, ...t }) => t),
      ...(admin ? { mfaEnabled: mfa!.has(user.id), lastLoginAt: user.lastLoginAt, hasPassword: Boolean(user.passwordHash) } : {}),
    }));
  });

  app.post('/users', canWriteUsers, async (req) => {
    const body = parse(
      z.object({
        email: zEmail,
        name: z.string().trim().min(1).max(100),
        role: zRole.default('responder'),
        customRoleId: zId.nullish(),
        timezone: zTimezone.optional(),
        password: zPassword.optional(),
        /** Emails a link to choose a password, instead of returning a temporary one. */
        invite: z.boolean().optional(),
        description: z.string().trim().max(500).optional(),
        teamIds: z.array(zId).max(50).optional(),
      }),
      req.body,
    );
    const actor = req.user!;
    const policy = await loadSecurityPolicy(ctx.db);
    if (!emailDomainAllowed(body.email, policy.allowedEmailDomains)) throw badRequest(`Members must use an email address at ${policy.allowedEmailDomains.join(', ')}`);
    const [existing] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.email, body.email));
    if (existing) throw conflict('A member with this email address already exists');
    let role: Role = body.role;
    if (body.customRoleId) {
      const custom = await loadCustomRole(body.customRoleId);
      assertCanGrantPermissions(actor, custom.permissions, `the ${custom.name} role`);
      role = storedRoleFor(custom.permissions);
    } else {
      assertCanGrantRole(actor, role);
    }
    if (body.teamIds?.length) {
      const found = await ctx.db.select({ id: teams.id }).from(teams).where(inArray(teams.id, body.teamIds));
      if (found.length !== new Set(body.teamIds).size) throw badRequest('One of the teams no longer exists');
    }
    // With single sign-on enforced, new members sign in through the identity provider.
    const ssoOnly = policy.enforceSso && !body.password;
    const invite = Boolean(body.invite) && !body.password;
    const temporaryPassword = body.password || ssoOnly || invite ? null : randomToken(9);
    const password = body.password ?? temporaryPassword;
    const user = await createMember(ctx.db, {
      email: body.email,
      name: body.name,
      role,
      timezone: body.timezone,
      passwordHash: password ? await hashPassword(password) : null,
      description: body.description,
      customRoleId: body.customRoleId ?? null,
    });
    for (const teamId of new Set(body.teamIds ?? [])) await ctx.db.insert(teamMembers).values({ teamId, userId: user.id }).onConflictDoNothing();
    await audit(ctx, req, 'create', 'user', user.id, { email: user.email, role, ...(body.customRoleId ? { customRoleId: body.customRoleId } : {}) });
    return { user: publicUser(user), temporaryPassword, ssoOnly, ...(invite ? { invite: await sendAccessLink(ctx, user, { by: senderOf(actor) }) } : {}) };
  });

  /** Emails a link to choose a password (or to sign in, with single sign-on). The answer has the link too. */
  app.post('/users/:id/password-link', canWriteUsers, async (req) => {
    const target = await loadUser(pid(req));
    assertHuman(target);
    await assertCanManage(ctx.db, req.user!, target);
    if (target.deactivatedAt) throw badRequest(`${target.name} is deactivated. Reactivate them first.`);
    linkLimiter.check(target.id);
    const link = await sendAccessLink(ctx, target, { by: senderOf(req.user!) });
    await audit(ctx, req, target.passwordHash ? 'password_link' : 'invite', 'user', target.id, { email: target.email, emailed: link.emailed });
    return link;
  });

  app.patch('/users/:id', canWriteUsers, async (req) => {
    const id = pid(req);
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(100).optional(),
        role: zRole.optional(),
        customRoleId: zId.nullable().optional(),
        timezone: zTimezone.optional(),
        password: zPassword.optional(),
        description: z.string().trim().max(500).optional(),
      }),
      req.body,
    );
    const target = await loadUser(id);
    assertHuman(target);
    const actor = req.user!;
    await assertCanManage(ctx.db, actor, target);
    const patch: Partial<typeof users.$inferInsert> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.timezone !== undefined) patch.timezone = body.timezone;
    if (body.description !== undefined) patch.description = body.description;
    if (body.customRoleId) {
      const custom = await loadCustomRole(body.customRoleId);
      assertCanGrantPermissions(actor, custom.permissions, `the ${custom.name} role`);
      patch.customRoleId = custom.id;
      patch.role = storedRoleFor(custom.permissions);
    } else if (body.role || body.customRoleId === null) {
      const role = body.role ?? (target.role as Role);
      assertCanGrantRole(actor, role);
      patch.role = role;
      patch.customRoleId = null;
    }
    if (patch.role && target.role === 'owner' && patch.role !== 'owner' && (await activeOwnerCount(ctx.db)) <= 1) throw badRequest('Cannot demote the last owner');
    if (body.password) patch.passwordHash = await hashPassword(body.password);
    const changes: Record<string, unknown> = {};
    for (const key of ['name', 'timezone', 'description', 'role', 'customRoleId'] as const) {
      if (key in patch && (patch[key] ?? null) !== (target[key] ?? null)) changes[key] = [target[key] ?? null, patch[key] ?? null];
    }
    if (patch.passwordHash) changes.password = 'reset';
    if (!Object.keys(changes).length) return publicUser(target);
    const [updated] = await ctx.db.update(users).set(patch).where(eq(users.id, id)).returning();
    if (patch.passwordHash || 'role' in changes || 'customRoleId' in changes) {
      // New credentials or less access: existing browsers must sign in again.
      const lowered = patch.role && ROLE_RANK[patch.role as Role] < ROLE_RANK[target.role as Role];
      if (patch.passwordHash || lowered) await revokeUserSessions(ctx, id, id === actor.id ? actor.sessionId : undefined);
    }
    await audit(ctx, req, 'update', 'user', id, { changes });
    return publicUser(updated!);
  });

  const setActive = (active: boolean) => async (req: FastifyRequest) => {
    const id = pid(req);
    const actor = req.user!;
    if (id === actor.id) throw badRequest(active ? 'You are already active' : 'You cannot deactivate yourself');
    const target = await loadUser(id);
    if (target.kind === 'service' ? !userCan(actor, 'service_accounts.write') : false) throw forbidden('Requires the "Manage service accounts" permission (service_accounts.write)');
    await assertCanManage(ctx.db, actor, target);
    if (Boolean(target.deactivatedAt) === !active) return publicUser(target);
    if (!active && target.role === 'owner' && (await activeOwnerCount(ctx.db)) <= 1) throw badRequest('Cannot deactivate the last owner');
    const updated = await setDeactivated(ctx.db, id, !active);
    await audit(ctx, req, active ? 'reactivate' : 'deactivate', target.kind === 'service' ? 'service_account' : 'user', id, { email: target.email });
    return publicUser(updated!);
  };
  app.post('/users/:id/deactivate', canWriteUsers, setActive(false));
  app.post('/users/:id/reactivate', canWriteUsers, setActive(true));

  /** What still pages this member (shown before removing or deactivating them). */
  app.get('/users/:id/references', canReadUsers, async (req) => {
    const id = pid(req);
    await loadUser(id);
    return onCallReferences(ctx.db, id);
  });

  app.delete('/users/:id', canWriteUsers, async (req) => {
    const id = pid(req);
    const target = await loadUser(id);
    if (id === req.user!.id) throw badRequest('You cannot delete yourself');
    assertHuman(target);
    await assertCanManage(ctx.db, req.user!, target);
    if (target.role === 'owner' && !target.deactivatedAt && (await activeOwnerCount(ctx.db)) <= 1) throw badRequest('Cannot delete the last owner');
    await deleteMember(ctx.db, id);
    await audit(ctx, req, 'delete', 'user', id, { email: target.email, name: target.name });
    return { ok: true };
  });

  app.get('/users/:id/sessions', canWriteUsers, async (req) => {
    const id = pid(req);
    await loadUser(id);
    return listUserSessions(ctx, id, req.user!.sessionId);
  });

  app.delete('/users/:id/sessions', canWriteUsers, async (req) => {
    const id = pid(req);
    const target = await loadUser(id);
    await assertCanManage(ctx.db, req.user!, target);
    const revoked = await revokeUserSessions(ctx, id, id === req.user!.id ? req.user!.sessionId : undefined);
    await audit(ctx, req, 'sessions_revoke', 'user', id, { name: target.name, revoked });
    return { revoked };
  });

  /** Resets two-factor authentication for someone who lost their device. */
  app.delete('/users/:id/mfa', canWriteUsers, async (req) => {
    const id = pid(req);
    if (id === req.user!.id) throw badRequest('Turn off your own two-factor authentication from your profile');
    const target = await loadUser(id);
    await assertCanManage(ctx.db, req.user!, target);
    const removed = await ctx.db.delete(userMfa).where(eq(userMfa.userId, id)).returning({ userId: userMfa.userId });
    if (!removed.length) throw notFound('Two-factor authentication');
    await revokeUserSessions(ctx, id);
    await audit(ctx, req, 'mfa_reset', 'user', id, { email: target.email });
    return { ok: true };
  });

  // ------------------------------------------------------------ contact methods

  const contactSchema = z.object({
    name: z.string().trim().min(1).max(100),
    type: z.string(),
    config: zConfig.default({}),
    enabled: z.boolean().optional(),
    statusUpdates: z.boolean().optional(),
  });
  // The create default would otherwise turn an omitted config into {} on PATCH.
  const contactPatchSchema = contactSchema.omit({ type: true }).extend({ config: zConfig }).partial();
  const presentCm = async (cm: typeof contactMethods.$inferSelect, email: string | null) => ({
    ...cm,
    config: maskConfig(cm.type, cm.config),
    verification: verificationState(cm, email),
    issue: setupIssue(cm.type, await loadSystemSettings(ctx.db)),
  });
  const loadCm = async (id: string, user: AuthUser) => {
    const [cm] = await ctx.db.select().from(contactMethods).where(eq(contactMethods.id, id));
    if (!cm) throw notFound('Contact method');
    assertSelfOrAdmin(user, cm.userId);
    return cm;
  };

  app.get('/users/:id/contact-methods', viewer, async (req) => {
    const userId = pid(req);
    assertSelfOrAdmin(req.user!, userId);
    const list = await ctx.db.select().from(contactMethods).where(eq(contactMethods.userId, userId)).orderBy(asc(contactMethods.createdAt));
    const email = await accountEmail(ctx, userId);
    return Promise.all(list.map((cm) => presentCm(cm, email)));
  });

  app.post('/users/:id/contact-methods', viewer, async (req) => {
    const userId = pid(req);
    assertSelfOrAdmin(req.user!, userId);
    const owner = await loadUser(userId);
    const body = parse(contactSchema, req.body);
    const provider = providers[body.type];
    if (!provider || !provider.info.contactMethod) throw badRequest(`"${body.type}" cannot be used as a personal contact method`);
    const err = validateProviderConfig(body.type, body.config);
    if (err) throw badRequest(err);
    const [cm] = await ctx.db
      .insert(contactMethods)
      .values({ userId, name: body.name, type: body.type, config: body.config, enabled: body.enabled ?? true, statusUpdates: body.statusUpdates ?? false })
      .returning();
    await audit(ctx, req, 'create', 'contact_method', cm!.id, { type: body.type });
    return presentCm(cm!, owner.email);
  });

  app.patch('/contact-methods/:id', viewer, async (req) => {
    const cm = await loadCm(pid(req), req.user!);
    const body = parse(contactPatchSchema, req.body);
    const config = body.config ? unmaskConfig(cm.type, body.config, cm.config) : cm.config;
    const err = validateProviderConfig(cm.type, config);
    if (err) throw badRequest(err);
    const [updated] = await ctx.db
      .update(contactMethods)
      .set({
        name: body.name ?? cm.name,
        config,
        enabled: body.enabled ?? cm.enabled,
        statusUpdates: body.statusUpdates ?? cm.statusUpdates,
        verifiedAt: destinationChanged(cm.type, cm.config, config) ? null : cm.verifiedAt,
      })
      .where(eq(contactMethods.id, cm.id))
      .returning();
    return presentCm(updated!, await accountEmail(ctx, cm.userId));
  });

  app.delete('/contact-methods/:id', viewer, async (req) => {
    const cm = await loadCm(pid(req), req.user!);
    await ctx.db.delete(contactMethods).where(eq(contactMethods.id, cm.id));
    await audit(ctx, req, 'delete', 'contact_method', cm.id);
    return { ok: true };
  });

  app.post('/contact-methods/:id/test', viewer, async (req) => {
    const cm = await loadCm(pid(req), req.user!);
    try {
      await providers[cm.type]!.send(cm.config, testMessage({ baseUrl: ctx.config.baseUrl, secret: ctx.secret }), {
        settings: await loadSystemSettings(ctx.db),
        baseUrl: ctx.config.baseUrl,
      });
      if (!VERIFIED_TYPES.has(cm.type)) await ctx.db.update(contactMethods).set({ verifiedAt: new Date() }).where(eq(contactMethods.id, cm.id));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  /** Phone numbers and extra email addresses must prove they reach the person before they can be paged. */
  app.post('/contact-methods/:id/send-verification', viewer, async (req) => {
    const cm = await loadCm(pid(req), req.user!);
    const res = await sendVerification(ctx, cm);
    await audit(ctx, req, 'send_verification', 'contact_method', cm.id);
    return { ok: true, sentTo: res.sentTo, expiresAt: res.expiresAt.toISOString() };
  });

  app.post('/contact-methods/:id/verify', viewer, async (req) => {
    const cm = await loadCm(pid(req), req.user!);
    const { code } = parse(z.object({ code: z.string().trim().min(4).max(12) }), req.body);
    const updated = await confirmVerification(ctx, cm, code);
    await audit(ctx, req, 'verify', 'contact_method', cm.id);
    return presentCm(updated, await accountEmail(ctx, cm.userId));
  });

  // ------------------------------------------------------------ notification rules

  app.get('/users/:id/notification-rules', viewer, async (req) => {
    const userId = pid(req);
    assertSelfOrAdmin(req.user!, userId);
    return ctx.db.select().from(notificationRules).where(eq(notificationRules.userId, userId)).orderBy(asc(notificationRules.delayMinutes));
  });

  app.post('/users/:id/notification-rules', viewer, async (req) => {
    const userId = pid(req);
    assertSelfOrAdmin(req.user!, userId);
    const body = parse(z.object({ contactMethodId: zId, delayMinutes: z.number().int().min(0).max(1440) }), req.body);
    const [cm] = await ctx.db
      .select()
      .from(contactMethods)
      .where(and(eq(contactMethods.id, body.contactMethodId), eq(contactMethods.userId, userId)));
    if (!cm) throw badRequest('Contact method does not belong to this user');
    const [rule] = await ctx.db.insert(notificationRules).values({ userId, ...body }).returning();
    return rule;
  });

  app.delete('/notification-rules/:id', viewer, async (req) => {
    const [rule] = await ctx.db.select().from(notificationRules).where(eq(notificationRules.id, pid(req)));
    if (!rule) throw notFound('Notification rule');
    assertSelfOrAdmin(req.user!, rule.userId);
    await ctx.db.delete(notificationRules).where(eq(notificationRules.id, rule.id));
    return { ok: true };
  });

  // ------------------------------------------------------------ API keys

  /** Who may manage a key: its owner, key admins, service-account admins and the key's team admins. */
  const canManageKey = async (actor: AuthUser, key: typeof apiKeys.$inferSelect, ownerKind: string) => {
    if (key.userId === actor.id || userCan(actor, 'api_keys.manage')) return true;
    if (ownerKind === 'service' && userCan(actor, 'service_accounts.write')) return true;
    return Boolean(key.teamId && (await teamRoleOf(ctx.db, key.teamId, actor.id)) === 'admin');
  };

  const loadManageableKey = async (actor: AuthUser, id: string) => {
    const [row] = await ctx.db
      .select({ key: apiKeys, ownerKind: users.kind })
      .from(apiKeys)
      .innerJoin(users, eq(users.id, apiKeys.userId))
      .where(eq(apiKeys.id, id));
    if (!row) throw notFound('API key');
    if (!(await canManageKey(actor, row.key, row.ownerKind))) throw forbidden('You can only manage your own API keys');
    return row;
  };

  /** A key's role never exceeds its owner's; its scopes never exceed the creator's permissions. */
  const checkGrant = (actor: AuthUser, owner: Pick<UserRow, 'role' | 'name'>, role: Role, scopes: string[] | null | undefined) => {
    assertCanGrantRole(actor, role);
    if (ROLE_RANK[role] > ROLE_RANK[owner.role as Role]) throw badRequest(`The key role cannot be higher than the ${owner.role} role of ${owner.name}`);
    if (scopes) assertCanGrantPermissions(actor, scopes, 'these permissions');
  };

  const expiryFrom = (body: { expiresInDays?: number | null; expiresAt?: string | null }): Date | null | undefined => {
    if (body.expiresInDays) return new Date(Date.now() + body.expiresInDays * 86_400_000);
    if (body.expiresAt === null || body.expiresInDays === null) return null;
    if (body.expiresAt === undefined) return undefined;
    const at = new Date(body.expiresAt);
    if (at.getTime() <= Date.now()) throw badRequest('The expiry date must be in the future');
    if (at.getTime() > Date.now() + MAX_KEY_DAYS * 86_400_000) throw badRequest(`Keys can be valid for at most ${MAX_KEY_DAYS} days`);
    return at;
  };

  app.get('/api-keys', viewer, async (req) => {
    const actor = req.user!;
    const q = req.query as { userId?: string; teamId?: string };
    const conds: SQL[] = [];
    if (!userCan(actor, 'api_keys.manage')) {
      const visible: SQL[] = [eq(apiKeys.userId, actor.id)];
      if (userCan(actor, 'service_accounts.write')) visible.push(eq(users.kind, 'service'));
      const adminOf = (await ctx.db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(and(eq(teamMembers.userId, actor.id), eq(teamMembers.role, 'admin')))).map((r) => r.teamId);
      if (adminOf.length) visible.push(inArray(apiKeys.teamId, adminOf));
      conds.push(visible.length === 1 ? visible[0]! : or(...visible)!);
    }
    if (q.userId && /^[0-9a-f-]{36}$/i.test(q.userId)) conds.push(eq(apiKeys.userId, q.userId));
    if (q.teamId && /^[0-9a-f-]{36}$/i.test(q.teamId)) conds.push(eq(apiKeys.teamId, q.teamId));
    const list = await ctx.db
      .select({ key: apiKeys, userName: users.name, userKind: users.kind, teamName: teams.name, createdByName: sql<string | null>`(select name from users c where c.id = ${apiKeys.createdBy})` })
      .from(apiKeys)
      .innerJoin(users, eq(users.id, apiKeys.userId))
      .leftJoin(teams, eq(teams.id, apiKeys.teamId))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(apiKeys.createdAt));
    return list.map((r) => ({ ...presentApiKey(r.key), userName: r.userName, userKind: r.userKind, teamName: r.teamName, createdByName: r.createdByName }));
  });

  app.post('/api-keys', viewer, async (req) => {
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(100),
        role: zRole.default('responder'),
        scopes: zScopes.nullish(),
        teamId: zId.nullish(),
        userId: zId.optional(),
        expiresInDays: z.number().int().min(1).max(MAX_KEY_DAYS).nullish(),
        expiresAt: z.iso.datetime({ offset: true }).nullish(),
        ipAllowlist: zAllowlist.optional(),
      }),
      req.body,
    );
    const actor = req.user!;
    let owner: Pick<UserRow, 'id' | 'role' | 'name' | 'kind' | 'deactivatedAt'> = { id: actor.id, role: actor.role, name: actor.name, kind: 'human', deactivatedAt: null };
    if (body.userId && body.userId !== actor.id) {
      const target = await loadUser(body.userId);
      if (target.kind !== 'service') throw forbidden('API keys can only be created for yourself or for a service account');
      if (!userCan(actor, 'service_accounts.write')) throw forbidden('Requires the "Manage service accounts" permission (service_accounts.write)');
      if (target.deactivatedAt) throw badRequest('This service account is deactivated');
      owner = target;
    } else if (!actor.restricted) {
      const [me] = await ctx.db.select({ role: users.role }).from(users).where(eq(users.id, actor.id));
      owner = { ...owner, role: me?.role ?? actor.role };
    }
    checkGrant(actor, owner, body.role, body.scopes);
    if (body.teamId) {
      const [team] = await ctx.db.select({ id: teams.id }).from(teams).where(eq(teams.id, body.teamId));
      if (!team) throw badRequest('That team no longer exists');
      if (!userCan(actor, 'teams.write') && !(await teamRoleOf(ctx.db, body.teamId, actor.id))) throw forbidden('You can only create keys for teams you belong to');
    }
    const token = `vgl_${randomToken(24)}`;
    const [key] = await ctx.db
      .insert(apiKeys)
      .values({
        name: body.name,
        role: body.role,
        userId: owner.id,
        prefix: token.slice(0, 12),
        keyHash: sha256(token),
        scopes: body.scopes ?? null,
        teamId: body.teamId ?? null,
        expiresAt: expiryFrom(body) ?? null,
        ipAllowlist: normalizeAllowlist(body.ipAllowlist ?? []),
        createdBy: actor.id,
      })
      .returning();
    await audit(ctx, req, 'create', 'api_key', key!.id, {
      name: key!.name,
      role: key!.role,
      ...(key!.scopes ? { scopes: key!.scopes } : {}),
      ...(key!.teamId ? { teamId: key!.teamId } : {}),
      ...(owner.id !== actor.id ? { serviceAccount: owner.id } : {}),
      ...(key!.expiresAt ? { expiresAt: key!.expiresAt.toISOString() } : {}),
    });
    return { apiKey: presentApiKey(key!), token };
  });

  app.patch('/api-keys/:id', viewer, async (req) => {
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(100).optional(),
        role: zRole.optional(),
        scopes: zScopes.nullable().optional(),
        expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
        ipAllowlist: zAllowlist.optional(),
      }),
      req.body,
    );
    const actor = req.user!;
    const { key } = await loadManageableKey(actor, pid(req));
    const owner = await loadUser(key.userId);
    const role = (body.role ?? key.role) as Role;
    const scopes = body.scopes === undefined ? key.scopes : body.scopes;
    // Re-checked so that editing cannot widen a key beyond what the editor may grant.
    if (body.role !== undefined || body.scopes !== undefined) checkGrant(actor, owner, role, scopes);
    const patch: Partial<typeof apiKeys.$inferInsert> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.role !== undefined) patch.role = body.role;
    if (body.scopes !== undefined) patch.scopes = body.scopes;
    if (body.ipAllowlist !== undefined) patch.ipAllowlist = normalizeAllowlist(body.ipAllowlist);
    const expiresAt = expiryFrom({ expiresAt: body.expiresAt });
    if (expiresAt !== undefined) patch.expiresAt = expiresAt;
    const changes: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(patch)) {
      const before = key[field as keyof typeof key];
      const norm = (v: unknown) => JSON.stringify(v instanceof Date ? v.toISOString() : (v ?? null));
      if (norm(before) !== norm(value)) changes[field] = [before ?? null, value ?? null];
    }
    if (!Object.keys(changes).length) return presentApiKey(key);
    const [updated] = await ctx.db.update(apiKeys).set(patch).where(eq(apiKeys.id, key.id)).returning();
    await audit(ctx, req, 'update', 'api_key', key.id, { changes });
    return presentApiKey(updated!);
  });

  /** Issues a new secret; the old one keeps working for the grace period so deployments can roll. */
  app.post('/api-keys/:id/rotate', viewer, async (req) => {
    const body = parse(z.object({ graceMinutes: z.number().int().min(0).max(10_080).default(60) }), req.body);
    const { key } = await loadManageableKey(req.user!, pid(req));
    const token = `vgl_${randomToken(24)}`;
    const now = Date.now();
    const [updated] = await ctx.db
      .update(apiKeys)
      .set({
        keyHash: sha256(token),
        prefix: token.slice(0, 12),
        previousKeyHash: body.graceMinutes > 0 ? key.keyHash : null,
        previousExpiresAt: body.graceMinutes > 0 ? new Date(now + body.graceMinutes * 60_000) : null,
        rotatedAt: new Date(now),
      })
      .where(eq(apiKeys.id, key.id))
      .returning();
    await audit(ctx, req, 'rotate', 'api_key', key.id, { name: key.name, graceMinutes: body.graceMinutes });
    return { apiKey: presentApiKey(updated!), token };
  });

  app.delete('/api-keys/:id', viewer, async (req) => {
    const { key } = await loadManageableKey(req.user!, pid(req));
    await ctx.db.delete(apiKeys).where(eq(apiKeys.id, key.id));
    await audit(ctx, req, 'delete', 'api_key', key.id, { name: key.name });
    return { ok: true };
  });
};
