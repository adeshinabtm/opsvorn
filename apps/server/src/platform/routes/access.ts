// Roles, the permission catalog and service accounts.
import crypto from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isRole, requirePermission, revokeUserSessions, type AuthUser } from '../../auth';
import { apiKeys, customRoles, teamMembers, teams, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { conflict, notFound } from '../../lib/util';
import { isPermission, PERMISSION_GROUPS, PERMISSIONS, rolePermissions } from '../../shared/platform';
import type { Role } from '../../shared/types';
import { audit, parse, pid, zId, type Routes } from '../../api/helpers';
import { diffChanges } from '../audit';
import {
  assertCanGrantPermissions,
  assertCanGrantRole,
  assertCanManage,
  createMember,
  deleteMember,
  heldPermissions,
  publicUser,
  serviceAccountEmail,
  setDeactivated,
  storedRoleFor,
  syncCustomRoleMembers,
  type UserRow,
} from '../users';

const BUILT_IN_ROLES: Array<{ id: Role; name: string; description: string }> = [
  { id: 'viewer', name: 'Viewer', description: 'Read-only access to monitoring, alerts, on-call and telemetry' },
  { id: 'responder', name: 'Responder', description: 'Viewer plus responding to alerts, running incidents and editing monitors and dashboards' },
  { id: 'admin', name: 'Admin', description: 'Everything except managing owners: on-call, integrations, people, security and settings' },
  { id: 'owner', name: 'Owner', description: 'Full access, including other owners and break-glass sign-in' },
];
const BUILT_IN_NAMES = new Set(BUILT_IN_ROLES.map((r) => r.name.toLowerCase()));

const zPermissions = z.array(z.string().refine(isPermission, 'Unknown permission')).max(PERMISSIONS.length);
const roleBody = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).optional(),
  permissions: zPermissions.min(1, 'Pick at least one permission'),
});

const zAssignableRole = z.enum(['viewer', 'responder', 'admin']);
const serviceAccountBody = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).optional(),
  role: zAssignableRole.default('viewer'),
  customRoleId: zId.nullable().optional(),
  teamIds: z.array(zId).max(50).optional(),
});

type RoleRow = typeof customRoles.$inferSelect;

async function loadRole(ctx: Ctx, id: string): Promise<RoleRow> {
  const [role] = await ctx.db.select().from(customRoles).where(eq(customRoles.id, id));
  if (!role) throw notFound('Role');
  return role;
}

async function assertRoleNameFree(ctx: Ctx, name: string, exceptId?: string) {
  if (BUILT_IN_NAMES.has(name.toLowerCase())) throw conflict(`"${name}" is a built-in role`);
  const [other] = await ctx.db.select({ id: customRoles.id }).from(customRoles).where(sql`lower(${customRoles.name}) = ${name.toLowerCase()}`);
  if (other && other.id !== exceptId) throw conflict(`A role named "${name}" already exists`);
}

const permissionDiff = (before: string[], after: string[]) => ({
  added: after.filter((p) => !before.includes(p)),
  removed: before.filter((p) => !after.includes(p)),
});

async function loadServiceAccount(ctx: Ctx, id: string): Promise<UserRow> {
  const [row] = await ctx.db.select().from(users).where(and(eq(users.id, id), eq(users.kind, 'service')));
  if (!row) throw notFound('Service account');
  return row;
}

export const accessRoutes: Routes = (app, { ctx }) => {
  const canRead = { preHandler: requirePermission(ctx, 'users.read') };
  const canWriteRoles = { preHandler: requirePermission(ctx, 'roles.write') };
  const canWriteServiceAccounts = { preHandler: requirePermission(ctx, 'service_accounts.write') };

  // ------------------------------------------------------------------ permissions and roles

  app.get('/permissions', canRead, async (req) => {
    const held = heldPermissions(req.user!);
    return {
      permissions: PERMISSIONS,
      groups: PERMISSION_GROUPS,
      builtIn: Object.fromEntries(BUILT_IN_ROLES.map((r) => [r.id, rolePermissions(r.id)])),
      mine: PERMISSIONS.filter((p) => held.has(p.id)).map((p) => p.id),
    };
  });

  app.get('/roles', canRead, async () => {
    const counts = await ctx.db
      .select({ role: users.role, customRoleId: users.customRoleId, n: sql<number>`count(*)::int` })
      .from(users)
      .where(sql`${users.deactivatedAt} is null`)
      .groupBy(users.role, users.customRoleId);
    const custom = await ctx.db.select().from(customRoles).orderBy(asc(customRoles.name));
    const builtInCount = (role: Role) => counts.filter((c) => c.role === role && !c.customRoleId).reduce((n, c) => n + Number(c.n), 0);
    const customCount = (id: string) => counts.filter((c) => c.customRoleId === id).reduce((n, c) => n + Number(c.n), 0);
    return [
      ...BUILT_IN_ROLES.map((r) => ({ ...r, builtIn: true, permissions: rolePermissions(r.id), memberCount: builtInCount(r.id), baseRole: r.id })),
      ...custom.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        builtIn: false,
        permissions: r.permissions.filter(isPermission),
        memberCount: customCount(r.id),
        baseRole: storedRoleFor(r.permissions),
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    ];
  });

  app.post('/roles', canWriteRoles, async (req, reply) => {
    const body = parse(roleBody, req.body);
    await assertRoleNameFree(ctx, body.name);
    const permissions = [...new Set(body.permissions)];
    assertCanGrantPermissions(req.user!, permissions, 'this role');
    const [role] = await ctx.db
      .insert(customRoles)
      .values({ name: body.name, description: body.description ?? '', permissions })
      .returning();
    await audit(ctx, req, 'create', 'role', role!.id, { name: role!.name, permissions });
    return reply.code(201).send({ ...role!, builtIn: false, memberCount: 0, baseRole: storedRoleFor(permissions) });
  });

  app.patch('/roles/:id', canWriteRoles, async (req) => {
    const role = await loadRole(ctx, pid(req));
    const body = parse(roleBody.partial(), req.body);
    // Editing a role needs every permission it has now and every one it will have.
    assertCanGrantPermissions(req.user!, role.permissions.filter(isPermission), `the ${role.name} role`);
    if (body.name && body.name.toLowerCase() !== role.name.toLowerCase()) await assertRoleNameFree(ctx, body.name, role.id);
    const permissions = body.permissions ? [...new Set(body.permissions)] : role.permissions;
    if (body.permissions) assertCanGrantPermissions(req.user!, permissions, 'this role');
    const [updated] = await ctx.db
      .update(customRoles)
      .set({ name: body.name ?? role.name, description: body.description ?? role.description, permissions, updatedAt: new Date() })
      .where(eq(customRoles.id, role.id))
      .returning();
    await syncCustomRoleMembers(ctx.db, role.id);
    const changes = diffChanges(role, updated!, ['name', 'description']);
    const perms = permissionDiff(role.permissions, permissions);
    if (Object.keys(changes).length || perms.added.length || perms.removed.length) {
      await audit(ctx, req, 'update', 'role', role.id, { name: updated!.name, changes, ...(perms.added.length || perms.removed.length ? { permissions: perms } : {}) });
    }
    return { ...updated!, builtIn: false, baseRole: storedRoleFor(permissions) };
  });

  app.delete('/roles/:id', canWriteRoles, async (req, reply) => {
    const role = await loadRole(ctx, pid(req));
    assertCanGrantPermissions(req.user!, role.permissions.filter(isPermission), `the ${role.name} role`);
    const members = await ctx.db.select({ id: users.id }).from(users).where(eq(users.customRoleId, role.id));
    // Members keep the built-in access level stored with them (storedRoleFor).
    await ctx.db.delete(customRoles).where(eq(customRoles.id, role.id));
    await audit(ctx, req, 'delete', 'role', role.id, { name: role.name, members: members.length, fallbackRole: storedRoleFor(role.permissions) });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ service accounts

  app.get('/service-accounts', canRead, async () => {
    const list = await ctx.db
      .select({ user: users, roleName: customRoles.name })
      .from(users)
      .leftJoin(customRoles, eq(customRoles.id, users.customRoleId))
      .where(eq(users.kind, 'service'))
      .orderBy(asc(users.name));
    const ids = list.map((r) => r.user.id);
    const [keys, memberships] = ids.length
      ? await Promise.all([
          ctx.db
            .select({
              userId: apiKeys.userId,
              n: sql<number>`count(*)::int`,
              lastUsedAt: sql<string | null>`max(${apiKeys.lastUsedAt})`,
              nextExpiry: sql<string | null>`min(${apiKeys.expiresAt}) filter (where ${apiKeys.expiresAt} > now())`,
            })
            .from(apiKeys)
            .where(inArray(apiKeys.userId, ids))
            .groupBy(apiKeys.userId),
          ctx.db
            .select({ userId: teamMembers.userId, id: teams.id, name: teams.name, color: teams.color })
            .from(teamMembers)
            .innerJoin(teams, eq(teams.id, teamMembers.teamId))
            .where(inArray(teamMembers.userId, ids)),
        ])
      : [[], []];
    const keyStats = new Map(keys.map((k) => [k.userId, k]));
    return list.map(({ user, roleName }) => {
      const k = keyStats.get(user.id);
      return {
        ...publicUser(user),
        description: user.description,
        customRoleName: roleName,
        keyCount: Number(k?.n ?? 0),
        lastUsedAt: k?.lastUsedAt ? new Date(k.lastUsedAt).toISOString() : null,
        nextKeyExpiry: k?.nextExpiry ? new Date(k.nextExpiry).toISOString() : null,
        teams: memberships.filter((m) => m.userId === user.id).map(({ id, name, color }) => ({ id, name, color })),
      };
    });
  });

  async function checkRoleGrant(actor: AuthUser, role: Role, customRoleId: string | null | undefined) {
    if (customRoleId) {
      const custom = await loadRole(ctx, customRoleId);
      assertCanGrantPermissions(actor, custom.permissions.filter(isPermission), `the ${custom.name} role`);
      return { role: storedRoleFor(custom.permissions), customRoleId: custom.id };
    }
    assertCanGrantRole(actor, role);
    return { role, customRoleId: null };
  }

  app.post('/service-accounts', canWriteServiceAccounts, async (req, reply) => {
    const body = parse(serviceAccountBody, req.body);
    const grant = await checkRoleGrant(req.user!, body.role, body.customRoleId);
    const account = await createMember(ctx.db, {
      email: serviceAccountEmail(body.name, crypto.randomBytes(4).toString('hex')),
      name: body.name,
      role: grant.role,
      customRoleId: grant.customRoleId,
      kind: 'service',
      description: body.description ?? '',
    });
    if (body.teamIds?.length) {
      const known = (await ctx.db.select({ id: teams.id }).from(teams).where(inArray(teams.id, body.teamIds))).map((t) => t.id);
      if (known.length) await ctx.db.insert(teamMembers).values(known.map((teamId) => ({ teamId, userId: account.id }))).onConflictDoNothing();
    }
    await audit(ctx, req, 'create', 'service_account', account.id, { name: account.name, role: account.role, customRoleId: account.customRoleId });
    return reply.code(201).send({ ...publicUser(account), description: account.description, keyCount: 0, teams: [] });
  });

  app.patch('/service-accounts/:id', canWriteServiceAccounts, async (req) => {
    const account = await loadServiceAccount(ctx, pid(req));
    const actor = req.user!;
    await assertCanManage(ctx.db, actor, account);
    // The role default must not apply to a patch that leaves the role out.
    const body = parse(serviceAccountBody.omit({ teamIds: true }).extend({ role: zAssignableRole.optional() }).partial(), req.body);
    const patch: Partial<UserRow> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.customRoleId !== undefined || body.role !== undefined) {
      const grant = await checkRoleGrant(actor, body.role ?? (isRole(account.role) && account.role !== 'owner' ? account.role : 'viewer'), body.customRoleId === undefined ? account.customRoleId : body.customRoleId);
      patch.role = grant.role;
      patch.customRoleId = grant.customRoleId;
    }
    const [updated] = await ctx.db.update(users).set(patch).where(eq(users.id, account.id)).returning();
    const changes = diffChanges(account, updated!, ['name', 'description', 'role', 'customRoleId']);
    if (Object.keys(changes).length) await audit(ctx, req, 'update', 'service_account', account.id, { name: updated!.name, changes });
    return { ...publicUser(updated!), description: updated!.description };
  });

  for (const active of [false, true]) {
    app.post(`/service-accounts/:id/${active ? 'reactivate' : 'deactivate'}`, canWriteServiceAccounts, async (req) => {
      const account = await loadServiceAccount(ctx, pid(req));
      await assertCanManage(ctx.db, req.user!, account);
      if (Boolean(account.deactivatedAt) === !active) return { ...publicUser(account), description: account.description };
      const updated = await setDeactivated(ctx.db, account.id, !active);
      await revokeUserSessions(ctx, account.id);
      await audit(ctx, req, active ? 'reactivate' : 'deactivate', 'service_account', account.id, { name: account.name });
      return { ...publicUser(updated!), description: updated!.description };
    });
  }

  app.delete('/service-accounts/:id', canWriteServiceAccounts, async (req, reply) => {
    const account = await loadServiceAccount(ctx, pid(req));
    await assertCanManage(ctx.db, req.user!, account);
    const [keys] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(apiKeys).where(eq(apiKeys.userId, account.id));
    await deleteMember(ctx.db, account.id);
    await audit(ctx, req, 'delete', 'service_account', account.id, { name: account.name, keysRevoked: Number(keys?.n ?? 0) });
    return reply.code(204).send();
  });
};
