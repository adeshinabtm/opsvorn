// OpenID Connect single sign-on: discovery, the authorization code flow with PKCE, ID token
// validation, just-in-time provisioning and group-to-team/role mapping.
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { createMember, type UserRow } from './users';
import { loadSecurityPolicy } from './settings';
import { syncTeamMemberships } from './teams';
import { unseal } from '../auth/seal';
import { decodeJwt, JwtError, validateIdTokenClaims, verifyJwtSignature, type Jwk } from '../auth/jwt';
import { ssoIdentities, ssoProviders, teams, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { emailDomainAllowed, type GroupMapping } from '../shared/platform';
import { ROLE_RANK, type Role } from '../shared/types';

export const SSO_COOKIE = 'opsvorn_sso';
export const SSO_SECRET_PURPOSE = 'sso-client-secret';
export const OIDC_CALLBACK_PATH = '/sso/oidc/callback';
const STATE_TTL_S = 10 * 60;
const CACHE_MS = 60 * 60_000;
/** An unknown `kid` triggers a JWKS refresh at most this often (key rotation). */
const JWKS_REFRESH_MS = 5 * 60_000;

export interface OidcConfig {
  issuer: string;
  clientId: string;
  /** Sealed with the instance secret. */
  clientSecret: string;
  scopes: string;
  emailClaim: string;
  nameClaim: string;
  groupsClaim: string;
  /** Only these email domains may sign in with this provider (empty = any). */
  allowedDomains: string[];
  /** Create a member on first sign-in. */
  jitProvisioning: boolean;
  defaultRole: Exclude<Role, 'owner'>;
  groupMappings: GroupMapping[];
  /** Re-apply the mapped role at every sign-in (owners and custom roles are left alone). */
  syncRoles: boolean;
}

export const DEFAULT_OIDC_CONFIG: Omit<OidcConfig, 'issuer' | 'clientId' | 'clientSecret'> = {
  scopes: 'openid email profile',
  emailClaim: 'email',
  nameClaim: 'name',
  groupsClaim: 'groups',
  allowedDomains: [],
  jitProvisioning: true,
  defaultRole: 'responder',
  groupMappings: [],
  syncRoles: false,
};

export type SsoProviderRow = typeof ssoProviders.$inferSelect;

export const oidcConfigOf = (row: SsoProviderRow): OidcConfig => ({ ...DEFAULT_OIDC_CONFIG, issuer: '', clientId: '', clientSecret: '', ...(row.config as Partial<OidcConfig>) });

/** Errors shown to the person signing in. */
export class SsoError extends Error {}

export interface OidcMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
  code_challenge_methods_supported?: string[];
}

const discoveryCache = new Map<string, { at: number; meta: OidcMetadata }>();
const jwksCache = new Map<string, { at: number; keys: Jwk[] }>();

export const callbackUrl = (ctx: Ctx) => `${ctx.config.baseUrl.replace(/\/$/, '')}${OIDC_CALLBACK_PATH}`;

async function getJson(url: string, what: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    throw new SsoError(`Could not reach ${what} at ${url}: ${errorMessage(err)}`);
  }
  if (!res.ok) throw new SsoError(`${what} at ${url} answered HTTP ${res.status}`);
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    throw new SsoError(`${what} at ${url} did not return JSON`);
  }
}

const trimSlash = (s: string) => s.replace(/\/+$/, '');

export async function discover(issuer: string, fresh = false): Promise<OidcMetadata> {
  const cached = discoveryCache.get(issuer);
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.meta;
  const meta = (await getJson(`${trimSlash(issuer)}/.well-known/openid-configuration`, 'The discovery document')) as unknown as OidcMetadata;
  for (const field of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
    if (typeof meta[field] !== 'string' || !meta[field]) throw new SsoError(`The discovery document has no ${field}`);
  }
  // Exact match, tolerating only a trailing slash difference in what the admin typed.
  if (trimSlash(meta.issuer) !== trimSlash(issuer)) throw new SsoError(`The provider calls itself "${meta.issuer}", not "${issuer}". Use its exact issuer URL.`);
  discoveryCache.set(issuer, { at: Date.now(), meta });
  return meta;
}

async function signingKeys(meta: OidcMetadata, fresh = false): Promise<Jwk[]> {
  const cached = jwksCache.get(meta.jwks_uri);
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.keys;
  const body = await getJson(meta.jwks_uri, 'The signing keys (JWKS)');
  const keys = Array.isArray(body.keys) ? (body.keys as Jwk[]) : [];
  jwksCache.set(meta.jwks_uri, { at: Date.now(), keys });
  return keys;
}

/** Checks discovery and keys; used by the "Test connection" button. */
export async function testOidcProvider(issuer: string) {
  const meta = await discover(issuer, true);
  const keys = await signingKeys(meta, true);
  return {
    issuer: meta.issuer,
    authorizationEndpoint: meta.authorization_endpoint,
    tokenEndpoint: meta.token_endpoint,
    keys: keys.length,
    algorithms: meta.id_token_signing_alg_values_supported ?? [],
    pkce: (meta.code_challenge_methods_supported ?? []).includes('S256'),
  };
}

// ------------------------------------------------------------------ authorization request

export interface SsoState {
  t: 'sso';
  /** Provider id. */
  p: string;
  /** `state` and `nonce` sent to the provider, and the PKCE verifier. */
  s: string;
  n: string;
  v: string;
  /** Where to go after signing in (a path in the app). */
  r: string;
  exp: number;
}

const b64url = (buf: Buffer) => buf.toString('base64url');

export const safeReturnTo = (v: unknown): string => (typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') && v.length < 500 ? v : '/');

/** The provider URL to send the browser to, and the state to keep in a cookie. */
export async function authorizationRequest(ctx: Ctx, provider: SsoProviderRow, returnTo: string, loginHint?: string): Promise<{ url: string; state: SsoState }> {
  const cfg = oidcConfigOf(provider);
  if (!cfg.issuer || !cfg.clientId) throw new SsoError(`${provider.name} is not fully configured`);
  const meta = await discover(cfg.issuer);
  const state: SsoState = {
    t: 'sso',
    p: provider.id,
    s: b64url(crypto.randomBytes(16)),
    n: b64url(crypto.randomBytes(16)),
    v: b64url(crypto.randomBytes(32)),
    r: safeReturnTo(returnTo),
    exp: Math.floor(Date.now() / 1000) + STATE_TTL_S,
  };
  const url = new URL(meta.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', callbackUrl(ctx));
  url.searchParams.set('scope', scopesOf(cfg));
  url.searchParams.set('state', state.s);
  url.searchParams.set('nonce', state.n);
  url.searchParams.set('code_challenge', b64url(crypto.createHash('sha256').update(state.v).digest()));
  url.searchParams.set('code_challenge_method', 'S256');
  if (loginHint) url.searchParams.set('login_hint', loginHint);
  return { url: url.toString(), state };
}

function scopesOf(cfg: OidcConfig): string {
  const scopes = new Set(cfg.scopes.split(/[\s,]+/).filter(Boolean));
  scopes.add('openid');
  return [...scopes].join(' ');
}

// ------------------------------------------------------------------ callback

/** Exchanges the code and validates the ID token; returns its claims. */
export async function exchangeCode(ctx: Ctx, provider: SsoProviderRow, state: SsoState, code: string): Promise<Record<string, unknown>> {
  const cfg = oidcConfigOf(provider);
  const meta = await discover(cfg.issuer);
  const secret = unseal(ctx.secret, SSO_SECRET_PURPOSE, cfg.clientSecret);
  const params = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callbackUrl(ctx), code_verifier: state.v });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  const methods = meta.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
  if (!secret) params.set('client_id', cfg.clientId);
  else if (methods.includes('client_secret_basic') || !methods.includes('client_secret_post')) {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(secret)}`).toString('base64')}`;
  } else {
    params.set('client_id', cfg.clientId);
    params.set('client_secret', secret);
  }
  let res: Response;
  try {
    res = await fetch(meta.token_endpoint, { method: 'POST', headers, body: params.toString(), signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    throw new SsoError(`Could not reach the token endpoint: ${errorMessage(err)}`);
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const detail = typeof body.error_description === 'string' ? body.error_description : typeof body.error === 'string' ? body.error : `HTTP ${res.status}`;
    throw new SsoError(`The provider refused the sign-in code: ${detail}`);
  }
  if (typeof body.id_token !== 'string') throw new SsoError('The provider did not return an ID token (is the "openid" scope allowed?)');
  return verifyIdToken(meta, cfg, body.id_token, state.n);
}

export async function verifyIdToken(meta: OidcMetadata, cfg: Pick<OidcConfig, 'clientId'>, idToken: string, nonce: string): Promise<Record<string, unknown>> {
  try {
    const { header } = decodeJwt(idToken);
    let keys = await signingKeys(meta);
    const known = !header.kid || keys.some((k) => k.kid === header.kid);
    const cached = jwksCache.get(meta.jwks_uri);
    if (!known && (!cached || Date.now() - cached.at > JWKS_REFRESH_MS)) keys = await signingKeys(meta, true);
    const { payload } = verifyJwtSignature(idToken, keys);
    validateIdTokenClaims(payload, { issuer: meta.issuer, audience: cfg.clientId, nonce });
    return payload;
  } catch (err) {
    if (err instanceof JwtError) throw new SsoError(`The ID token is not valid: ${err.message}`);
    throw err;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface SsoProfile {
  subject: string;
  email: string;
  name: string;
  /** Null when the token has no groups claim (memberships are then left alone). */
  groups: string[] | null;
}

export function profileFromClaims(cfg: OidcConfig, claims: Record<string, unknown>): SsoProfile {
  const subject = typeof claims.sub === 'string' ? claims.sub : '';
  if (!subject) throw new SsoError('The ID token has no subject');
  if (claims.email_verified === false || claims.email_verified === 'false') throw new SsoError('Your identity provider says your email address is not verified');
  const candidates = [claims[cfg.emailClaim], claims.email, claims.preferred_username, claims.upn];
  const email = candidates.find((v): v is string => typeof v === 'string' && EMAIL_RE.test(v.trim()))?.trim().toLowerCase();
  if (!email) throw new SsoError(`The ID token has no email address (claim "${cfg.emailClaim}")`);
  const given = [claims.given_name, claims.family_name].filter((v) => typeof v === 'string' && v).join(' ');
  const rawName = claims[cfg.nameClaim];
  const name = (typeof rawName === 'string' && rawName.trim()) || given || email.slice(0, email.indexOf('@'));
  const rawGroups = claims[cfg.groupsClaim];
  const groups = Array.isArray(rawGroups) ? rawGroups.filter((g): g is string => typeof g === 'string') : typeof rawGroups === 'string' ? rawGroups.split(',').map((g) => g.trim()).filter(Boolean) : null;
  return { subject, email, name: name.slice(0, 100), groups };
}

/** Teams and the highest role granted by the mappings that match the groups. */
export function applyMappings(mappings: GroupMapping[], groups: string[]): { teamIds: string[]; role: Exclude<Role, 'owner'> | null } {
  const lower = new Set(groups.map((g) => g.toLowerCase()));
  const teamIds = new Set<string>();
  let role: Exclude<Role, 'owner'> | null = null;
  for (const m of mappings) {
    if (!lower.has(m.group.toLowerCase())) continue;
    if (m.teamId) teamIds.add(m.teamId);
    if (m.role && m.role !== 'owner' && (!role || ROLE_RANK[m.role] > ROLE_RANK[role])) role = m.role;
  }
  return { teamIds: [...teamIds], role };
}

/** Finds or creates the member for a verified profile and applies the group mappings. */
export async function signInWithProfile(ctx: Ctx, provider: SsoProviderRow, profile: SsoProfile): Promise<{ user: UserRow; created: boolean }> {
  const cfg = oidcConfigOf(provider);
  const policy = await loadSecurityPolicy(ctx.db);
  if (!emailDomainAllowed(profile.email, cfg.allowedDomains)) throw new SsoError(`${profile.email} cannot sign in with ${provider.name}: only ${cfg.allowedDomains.join(', ')} addresses are allowed`);
  const mapped = profile.groups ? applyMappings(cfg.groupMappings, profile.groups) : { teamIds: [], role: null };

  const [identity] = await ctx.db
    .select({ user: users })
    .from(ssoIdentities)
    .innerJoin(users, eq(users.id, ssoIdentities.userId))
    .where(and(eq(ssoIdentities.providerId, provider.id), eq(ssoIdentities.subject, profile.subject)));
  let user = identity?.user;
  if (!user) [user] = await ctx.db.select().from(users).where(sql`lower(${users.email}) = ${profile.email}`);
  let created = false;
  if (!user) {
    if (!cfg.jitProvisioning) throw new SsoError(`There is no Opsvorn account for ${profile.email}. Ask an administrator to invite you.`);
    if (!emailDomainAllowed(profile.email, policy.allowedEmailDomains)) throw new SsoError(`${profile.email} is not in a domain allowed by your organization`);
    user = await createMember(ctx.db, { email: profile.email, name: profile.name, role: mapped.role ?? cfg.defaultRole, source: 'sso' });
    created = true;
  }
  if (user.kind === 'service') throw new SsoError('Service accounts cannot sign in');
  if (user.deactivatedAt) throw new SsoError('Your Opsvorn account is deactivated. Ask an administrator to reactivate it.');

  await ctx.db
    .insert(ssoIdentities)
    .values({ providerId: provider.id, subject: profile.subject, userId: user.id, email: profile.email, groups: profile.groups ?? [], lastLoginAt: new Date() })
    .onConflictDoUpdate({
      target: [ssoIdentities.providerId, ssoIdentities.subject],
      set: { userId: user.id, email: profile.email, groups: profile.groups ?? [], lastLoginAt: new Date() },
    });

  if (profile.groups) {
    const existing = new Set((await ctx.db.select({ id: teams.id }).from(teams)).map((t) => t.id));
    await syncTeamMemberships(ctx.db, user.id, 'sso', mapped.teamIds.filter((id) => existing.has(id)));
  }
  if (!created && cfg.syncRoles && mapped.role && user.role !== 'owner' && !user.customRoleId && user.role !== mapped.role) {
    [user] = await ctx.db.update(users).set({ role: mapped.role }).where(eq(users.id, user.id)).returning();
  }
  if (!created && user!.name !== profile.name && user!.source === 'sso') {
    [user] = await ctx.db.update(users).set({ name: profile.name }).where(eq(users.id, user!.id)).returning();
  }
  await ctx.db.update(ssoProviders).set({ lastLoginAt: new Date() }).where(eq(ssoProviders.id, provider.id));
  return { user: user!, created };
}
