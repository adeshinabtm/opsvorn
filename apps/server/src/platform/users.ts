// Member lifecycle shared by the admin API, SCIM and single sign-on: creation with the default
// email contact method, deactivation and deletion with cleanup of on-call references.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { isRole, type AuthUser } from '../auth';
import type { DB } from '../db/client';
import { apiKeys, contactMethods, customRoles, escalationPolicies, escalationSteps, schedules, sessions, userMfa, users } from '../db/schema';
import { forbidden } from '../lib/util';
import { isPermission, rankForPermissions, rolePermissions } from '../shared/platform';
import type { Role } from '../shared/types';

export type UserRow = typeof users.$inferSelect;

export const publicUser = (u: UserRow) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  timezone: u.timezone,
  createdAt: u.createdAt,
  kind: u.kind,
  source: u.source,
  customRoleId: u.customRoleId,
  deactivatedAt: u.deactivatedAt,
});

/** Active (not deactivated) owners. */
export async function activeOwnerCount(db: DB): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(users)
    .where(and(eq(users.role, 'owner'), isNull(users.deactivatedAt)));
  return Number(row?.n ?? 0);
}

export interface NewMember {
  email: string;
  name: string;
  role: Role;
  timezone?: string;
  passwordHash?: string | null;
  kind?: 'human' | 'service';
  source?: 'local' | 'sso' | 'scim';
  externalId?: string | null;
  description?: string;
  customRoleId?: string | null;
}

/** Inserts a member; people also get their email as the first contact method. */
export async function createMember(db: DB, input: NewMember): Promise<UserRow> {
  const [user] = await db
    .insert(users)
    .values({
      email: input.email,
      name: input.name,
      role: input.role,
      timezone: input.timezone ?? 'UTC',
      passwordHash: input.passwordHash ?? null,
      kind: input.kind ?? 'human',
      source: input.source ?? 'local',
      externalId: input.externalId ?? null,
      description: input.description ?? '',
      customRoleId: input.customRoleId ?? null,
    })
    .returning();
  if ((input.kind ?? 'human') === 'human') {
    await db.insert(contactMethods).values({ userId: user!.id, name: 'Email', type: 'email', config: { to: user!.email } });
  }
  return user!;
}

/** Deactivated members keep their history; they cannot sign in and their API keys stop working. */
export async function setDeactivated(db: DB, userId: string, deactivated: boolean): Promise<UserRow | undefined> {
  const [row] = await db
    .update(users)
    .set({ deactivatedAt: deactivated ? new Date() : null })
    .where(eq(users.id, userId))
    .returning();
  if (deactivated) await db.delete(sessions).where(eq(sessions.userId, userId));
  return row;
}

/** Deletes a member after removing them from rotations and escalation targets (JSON references). */
export async function deleteMember(db: DB, id: string): Promise<void> {
  for (const s of await db.select().from(schedules)) {
    if (!s.layers.some((l) => l.participants.includes(id))) continue;
    const layers = s.layers.map((l) => ({ ...l, participants: l.participants.filter((p) => p !== id) }));
    await db.update(schedules).set({ layers, updatedAt: new Date() }).where(eq(schedules.id, s.id));
  }
  for (const step of await db.select().from(escalationSteps)) {
    if (!step.targets.some((t) => t.type === 'user' && t.id === id)) continue;
    await db
      .update(escalationSteps)
      .set({ targets: step.targets.filter((t) => !(t.type === 'user' && t.id === id)) })
      .where(eq(escalationSteps.id, step.id));
  }
  await db.delete(users).where(eq(users.id, id));
}

/** The built-in access level stored with a custom role (used if the role is deleted). */
export function storedRoleFor(permissions: string[]): Exclude<Role, 'owner'> {
  // rankForPermissions never goes above admin.
  return (rankForPermissions(permissions) as Exclude<Role, 'owner'> | null) ?? 'viewer';
}

/** Re-derives the stored access level of every member of a custom role after it changes. */
export async function syncCustomRoleMembers(db: DB, roleId: string): Promise<void> {
  const [role] = await db.select().from(customRoles).where(eq(customRoles.id, roleId));
  if (!role) return;
  await db.update(users).set({ role: storedRoleFor(role.permissions) }).where(eq(users.customRoleId, roleId));
}

export async function mfaEnabled(db: DB, userId: string): Promise<boolean> {
  const [row] = await db.select({ enabledAt: userMfa.enabledAt }).from(userMfa).where(eq(userMfa.userId, userId));
  return Boolean(row?.enabledAt);
}

export async function apiKeyCount(db: DB, userId: string): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(apiKeys).where(eq(apiKeys.userId, userId));
  return Number(row?.n ?? 0);
}

/** A unique, clearly non-deliverable address for a service account. */
export function serviceAccountEmail(name: string, rand: string): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'service';
  return `svc-${slug}-${rand}@service-accounts.invalid`;
}

// ------------------------------------------------------------------ who may grant what

type Actor = Pick<AuthUser, 'role' | 'permissions' | 'restricted'>;

export const heldPermissions = (actor: Actor) => new Set(actor.permissions ?? rolePermissions(actor.role));

const isFullOwner = (actor: Actor) => actor.role === 'owner' && !actor.restricted;

/** A built-in role can be granted only by someone who holds all its permissions; owner only by owners. */
export function assertCanGrantRole(actor: Actor, role: Role): void {
  if (role === 'owner') {
    if (!isFullOwner(actor)) throw forbidden('Only owners can grant the owner role');
    return;
  }
  const held = heldPermissions(actor);
  if (rolePermissions(role).some((p) => !held.has(p))) throw forbidden(`You cannot grant the ${role} role`);
}

/** Permissions (custom roles, key scopes) can only be handed out by someone who has them. */
export function assertCanGrantPermissions(actor: Actor, perms: string[], what: string): void {
  const held = heldPermissions(actor);
  const missing = perms.filter((p) => !held.has(p));
  if (missing.length) throw forbidden(`You cannot grant ${what}: it includes ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ' and more' : ''}, which you do not have`);
}

/** Effective permissions of a member (custom role, else built-in role). */
export async function permissionsOf(db: DB, user: Pick<UserRow, 'role' | 'customRoleId'>): Promise<string[]> {
  if (user.customRoleId) {
    const [role] = await db.select({ permissions: customRoles.permissions }).from(customRoles).where(eq(customRoles.id, user.customRoleId));
    if (role) return role.permissions.filter(isPermission);
  }
  return rolePermissions(isRole(user.role) ? user.role : 'viewer');
}

/** Members can only be managed by someone with at least their permissions (owners only by owners). */
export async function assertCanManage(db: DB, actor: Actor, target: Pick<UserRow, 'role' | 'customRoleId' | 'name'>): Promise<void> {
  if (target.role === 'owner') {
    if (!isFullOwner(actor)) throw forbidden('Only owners can modify owners');
    return;
  }
  if (isFullOwner(actor)) return;
  const held = heldPermissions(actor);
  if ((await permissionsOf(db, target)).some((p) => !held.has(p))) throw forbidden(`${target.name} has permissions that you do not have`);
}

/** Schedules and escalation policies that still page this member. */
export async function onCallReferences(db: DB, userId: string) {
  const scheduleRefs = (await db.select({ id: schedules.id, name: schedules.name, layers: schedules.layers }).from(schedules))
    .filter((s) => s.layers.some((l) => l.participants.includes(userId)))
    .map(({ id, name }) => ({ id, name }));
  const policyRefs = await db
    .selectDistinct({ id: escalationPolicies.id, name: escalationPolicies.name })
    .from(escalationSteps)
    .innerJoin(escalationPolicies, eq(escalationPolicies.id, escalationSteps.policyId))
    .where(sql`${escalationSteps.targets} @> ${JSON.stringify([{ type: 'user', id: userId }])}::jsonb`);
  return { schedules: scheduleRefs, escalationPolicies: policyRefs };
}
