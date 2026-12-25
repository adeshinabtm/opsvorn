import { and, eq, gt, ne } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { apiKeys, customRoles, sessions, teams, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { sha256, signToken, verifyToken } from '../lib/crypto';
import { forbidden, HttpError, unauthorized } from '../lib/util';
import { loadSecurityPolicy } from '../platform/settings';
import { TEAM_ENTITY_PATHS, teamOwnsEntity } from '../platform/teams';
import { isPermission, isReadRequest, PERMISSIONS, rankForPermissions, roleForRequest, rolePermissions } from '../shared/platform';
import { ROLE_RANK, type Role } from '../shared/types';
import { ipAllowed } from './ip';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  timezone: string;
  via: 'session' | 'api_key';
  /** Effective permissions (shared/platform.ts); absent means those of `role`. */
  permissions?: string[];
  sessionId?: string;
  apiKeyId?: string;
  customRoleId?: string | null;
  /** Team of a team API key: it may only change resources that team owns. */
  teamId?: string | null;
  /** Custom roles and scoped API keys: `role` is worked out per request from the permissions. */
  restricted?: boolean;
  /** Why a restricted principal may not use this endpoint; role checks fail with this message. */
  denied?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
  }
}

export const SESSION_COOKIE = 'opsvorn_session';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const API_PREFIX = '/api/v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** lastSeenAt / lastUsedAt are written at most this often. */
const TOUCH_MS = 60_000;

interface SessionToken {
  t: 's';
  u: string;
  /** Row in `sessions`: deleting it signs the browser out. */
  s: string;
  /** Fingerprint of the password hash: changing the password invalidates existing sessions. */
  h: string;
  exp: number;
}

/** Changes whenever the password does, so tokens bound to it stop working after a password change. */
export const passwordFingerprint = (passwordHash: string | null) => sha256(passwordHash ?? 'none').slice(0, 12);

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && v in ROLE_RANK;
}

export function minRole(a: Role, b: Role): Role {
  return ROLE_RANK[a] <= ROLE_RANK[b] ? a : b;
}

export function hasRole(user: (Pick<AuthUser, 'role'> & { denied?: string }) | null | undefined, role: Role): boolean {
  return Boolean(user && !user.denied && ROLE_RANK[user.role] >= ROLE_RANK[role]);
}

/** Whether the caller holds a permission (custom roles and scoped keys list theirs explicitly). */
export function userCan(user: Pick<AuthUser, 'role' | 'permissions'> | null | undefined, permission: string): boolean {
  if (!user) return false;
  return (user.permissions ?? rolePermissions(user.role)).includes(permission);
}

export const userAgentOf = (req: FastifyRequest): string | null => {
  const ua = req.headers['user-agent'];
  return typeof ua === 'string' && ua ? ua.slice(0, 300) : null;
};

export interface SessionStart {
  method: 'password' | 'sso' | 'setup';
  providerId?: string | null;
  /** Whether a second factor was verified. */
  mfa?: boolean;
}

/** Creates a session row and sets the signed cookie that points to it. */
export async function startSession(ctx: Ctx, req: FastifyRequest, reply: FastifyReply, user: { id: string; passwordHash: string | null }, opts: SessionStart): Promise<string> {
  const policy = await loadSecurityPolicy(ctx.db);
  const ttlS = Math.max(1, policy.sessionMaxHours) * 3600;
  const now = Date.now();
  const [row] = await ctx.db
    .insert(sessions)
    .values({
      userId: user.id,
      method: opts.method,
      providerId: opts.providerId ?? null,
      mfa: opts.mfa ?? false,
      ip: req.ip ?? null,
      userAgent: userAgentOf(req),
      expiresAt: new Date(now + ttlS * 1000),
    })
    .returning({ id: sessions.id });
  const token: SessionToken = { t: 's', u: user.id, s: row!.id, h: passwordFingerprint(user.passwordHash), exp: Math.floor(now / 1000) + ttlS };
  reply.setCookie(SESSION_COOKIE, signToken({ ...token }, ctx.secret), {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: ctx.config.baseUrl.startsWith('https://'),
    maxAge: ttlS,
  });
  await ctx.db.update(users).set({ lastLoginAt: new Date(now) }).where(eq(users.id, user.id));
  return row!.id;
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

/** Signs a member out everywhere (optionally keeping one session). Returns how many ended. */
export async function revokeUserSessions(ctx: Ctx, userId: string, keepSessionId?: string): Promise<number> {
  const removed = await ctx.db
    .delete(sessions)
    .where(keepSessionId ? and(eq(sessions.userId, userId), ne(sessions.id, keepSessionId)) : eq(sessions.userId, userId))
    .returning({ id: sessions.id });
  return removed.length;
}

/** The request path under /api/v1 (null for root-level routes). */
function apiPath(url: string): string | null {
  if (url === API_PREFIX || url.startsWith(`${API_PREFIX}/`) || url.startsWith(`${API_PREFIX}?`)) return url.slice(API_PREFIX.length) || '/';
  return null;
}

type UserRow = typeof users.$inferSelect;
type RoleRow = typeof customRoles.$inferSelect;

interface KeyGrant {
  id: string;
  role: string;
  scopes: string[] | null;
  teamId: string | null;
}

/** Builds the caller: built-in roles as before, custom roles and scoped keys from their permissions. */
function principal(req: FastifyRequest, user: UserRow, custom: RoleRow | null, via: AuthUser['via'], extra: { sessionId?: string; key?: KeyGrant }): AuthUser {
  const userRole: Role = isRole(user.role) ? user.role : 'viewer';
  const key = extra.key;
  const base = {
    id: user.id,
    email: user.email,
    name: user.name,
    timezone: user.timezone,
    via,
    sessionId: extra.sessionId,
    apiKeyId: key?.id,
    customRoleId: custom?.id ?? null,
    teamId: key?.teamId ?? null,
  };
  const customPerms = custom ? custom.permissions.filter(isPermission) : null;
  const keyRole: Role = key && isRole(key.role) ? key.role : userRole;
  if (!customPerms && !key?.scopes) {
    const role = key ? minRole(keyRole, userRole) : userRole;
    return { ...base, role, permissions: rolePermissions(role) };
  }
  let perms = customPerms ?? rolePermissions(userRole);
  if (key) {
    const allowed = new Set(rolePermissions(keyRole));
    const scopes = key.scopes ? new Set(key.scopes) : null;
    perms = perms.filter((p) => allowed.has(p) && (!scopes || scopes.has(p)));
  }
  const set = new Set(perms);
  const path = apiPath(req.url);
  const allowUnmapped = !key?.scopes;
  const decision =
    path === null
      ? allowUnmapped && (rankForPermissions(set) || set.has('workspace.read'))
        ? { role: rankForPermissions(set) ?? ('viewer' as Role) }
        : { denied: 'This endpoint is outside the permissions of this API key or role' }
      : roleForRequest(set, req.method, path, { allowUnmapped });
  return {
    ...base,
    role: decision.role ?? rankForPermissions(set) ?? 'viewer',
    permissions: [...set],
    restricted: true,
    ...(decision.denied ? { denied: decision.denied } : {}),
  };
}

async function resolveSession(ctx: Ctx, req: FastifyRequest, token: string): Promise<AuthUser | null> {
  const payload = verifyToken<SessionToken>(token, ctx.secret);
  if (!payload || payload.t !== 's' || typeof payload.u !== 'string' || typeof payload.s !== 'string' || !UUID_RE.test(payload.s) || !UUID_RE.test(payload.u)) return null;
  const [row] = await ctx.db
    .select({ session: sessions, user: users, custom: customRoles })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .leftJoin(customRoles, eq(customRoles.id, users.customRoleId))
    .where(and(eq(sessions.id, payload.s), eq(sessions.userId, payload.u)));
  if (!row) return null;
  const { session, user } = row;
  if (user.deactivatedAt || user.kind === 'service' || payload.h !== passwordFingerprint(user.passwordHash)) return null;
  const now = Date.now();
  const policy = await loadSecurityPolicy(ctx.db);
  if (session.expiresAt.getTime() <= now || session.createdAt.getTime() + policy.sessionMaxHours * 3_600_000 <= now) return null;
  if (policy.sessionIdleMinutes > 0 && session.lastSeenAt.getTime() + policy.sessionIdleMinutes * 60_000 <= now) return null;
  if (now - session.lastSeenAt.getTime() > TOUCH_MS) {
    await ctx.db.update(sessions).set({ lastSeenAt: new Date(now), ip: req.ip ?? session.ip }).where(eq(sessions.id, session.id));
  }
  return principal(req, user, row.custom, 'session', { sessionId: session.id });
}

async function resolveApiKey(ctx: Ctx, req: FastifyRequest, secret: string): Promise<AuthUser | null> {
  const hash = sha256(secret);
  const query = () =>
    ctx.db
      .select({ key: apiKeys, user: users, custom: customRoles })
      .from(apiKeys)
      .innerJoin(users, eq(users.id, apiKeys.userId))
      .leftJoin(customRoles, eq(customRoles.id, users.customRoleId));
  let [row] = await query().where(eq(apiKeys.keyHash, hash));
  // After a rotation the previous secret keeps working for the grace period.
  if (!row) [row] = await query().where(and(eq(apiKeys.previousKeyHash, hash), gt(apiKeys.previousExpiresAt, new Date())));
  if (!row) return null;
  const { key, user } = row;
  const now = Date.now();
  if (key.expiresAt && key.expiresAt.getTime() <= now) throw unauthorized(`This API key expired on ${key.expiresAt.toISOString().slice(0, 10)}`);
  if (user.deactivatedAt) throw unauthorized('The account that owns this API key is deactivated');
  const ip = req.ip ?? '';
  if (key.ipAllowlist.length && !ipAllowed(ip, key.ipAllowlist)) throw forbidden(`This API key cannot be used from ${ip || 'this address'}`);
  if (!key.lastUsedAt || now - key.lastUsedAt.getTime() > TOUCH_MS || key.lastUsedIp !== ip) {
    await ctx.db
      .update(apiKeys)
      .set({ lastUsedAt: new Date(now), lastUsedIp: ip || null })
      .where(eq(apiKeys.id, key.id));
  }
  const caller = principal(req, user, row.custom, 'api_key', { key: { id: key.id, role: key.role, scopes: key.scopes ?? null, teamId: key.teamId } });
  if (key.teamId && !caller.denied) {
    const denied = await teamWriteDenied(ctx, req, key.teamId);
    if (denied) caller.denied = denied;
  }
  return caller;
}

/** Team keys may create resources but only change existing ones their team owns. */
async function teamWriteDenied(ctx: Ctx, req: FastifyRequest, teamId: string): Promise<string | null> {
  const path = apiPath(req.url);
  if (path === null || isReadRequest(req.method, path)) return null;
  const [first, id] = path.split('?')[0]!.split('/').filter(Boolean);
  const type = first ? TEAM_ENTITY_PATHS[first] : undefined;
  if (!type || id === undefined) return null;
  const entityId = decodeURIComponent(id);
  // Collection actions (import, test) touch nothing existing; bulk edits span owners.
  const bulk = entityId === 'bulk';
  if (!bulk && (!UUID_RE.test(entityId) || (await teamOwnsEntity(ctx.db, teamId, type, entityId)))) return null;
  const [team] = await ctx.db.select({ name: teams.name }).from(teams).where(eq(teams.id, teamId));
  const teamName = team?.name ?? 'team';
  return bulk ? `This API key belongs to the ${teamName} team and cannot make bulk changes` : `This API key belongs to the ${teamName} team and can only change resources that team owns`;
}

/** Resolves the caller from a `Bearer vgl_…` API key or the session cookie. */
export async function resolveUser(ctx: Ctx, req: FastifyRequest): Promise<AuthUser | null> {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer vgl_')) return resolveApiKey(ctx, req, header.slice(7).trim());
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return null;
  return resolveSession(ctx, req, token);
}

/** Proxies may forward `Host: example.com:443` while browsers omit default ports from Origin. */
const normalizeHost = (host: string | undefined) => (host ?? '').trim().toLowerCase().replace(/:(80|443)$/, '');

/** Rejects cross-site state-changing requests made with cookie credentials. */
function checkCsrf(req: FastifyRequest): void {
  if (SAFE_METHODS.has(req.method)) return;
  if (req.headers['sec-fetch-site'] === 'cross-site') throw forbidden('Cross-site request blocked');
  const origin = req.headers.origin;
  if (!origin) return;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    throw forbidden('Invalid Origin header');
  }
  const expected = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.headers.host;
  if (!expected || normalizeHost(host) !== normalizeHost(expected)) throw forbidden('Cross-origin request blocked');
}

/** Resolves and caches the caller (401 when anonymous) with CSRF protection for cookie sessions. */
export async function authenticate(ctx: Ctx, req: FastifyRequest): Promise<AuthUser> {
  const user = req.user ?? (await resolveUser(ctx, req));
  if (!user) throw unauthorized();
  if (user.via === 'session') checkCsrf(req);
  req.user = user;
  return user;
}

/** Route preHandler enforcing authentication and a minimum role. */
export function requireRole(ctx: Ctx, role: Role = 'viewer'): preHandlerAsyncHookHandler {
  return async (req) => {
    const user = await authenticate(ctx, req);
    if (user.denied) throw forbidden(user.denied);
    if (!hasRole(user, role)) throw forbidden(`Requires the ${role} role`);
  };
}

const PERMISSION_LABEL = new Map(PERMISSIONS.map((p) => [p.id, p.label]));

export const permissionError = (permission: string) => forbidden(`Requires the "${PERMISSION_LABEL.get(permission) ?? permission}" permission (${permission})`);

/** Route preHandler requiring one of the permissions. */
export function requirePermission(ctx: Ctx, ...anyOf: string[]): preHandlerAsyncHookHandler {
  return async (req) => {
    const user = await authenticate(ctx, req);
    if (user.denied) throw forbidden(user.denied);
    if (!anyOf.some((p) => userCan(user, p))) throw permissionError(anyOf[0]!);
  };
}

export function assertPermission(user: AuthUser, permission: string): void {
  if (!userCan(user, permission)) throw permissionError(permission);
}

/** Allows a user to act on their own resources, or admins on anyone's. */
export function assertSelfOrAdmin(user: AuthUser, userId: string): void {
  if (user.id !== userId && !hasRole(user, 'admin')) throw forbidden('You can only manage your own settings');
}

/** Small fixed-window rate limiter for login and other abuse-prone endpoints. */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private max: number,
    private windowMs: number,
  ) {}

  check(key: string): void {
    const now = Date.now();
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    }
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return;
    }
    entry.count++;
    if (entry.count > this.max) {
      throw new HttpError(429, `Too many attempts, try again in ${Math.ceil((entry.resetAt - now) / 1000)}s`);
    }
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}
