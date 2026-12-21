import { and, desc, eq, gte, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit, parse } from '../api/helpers';
import { hasRole } from '../auth';
import { dashboards, dashboardShareLinks, dashboardShareViews, users } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { hashPassword, randomToken, sha256 } from '../lib/crypto';
import { badRequest, forbidden, notFound } from '../lib/util';
import {
  DEFAULT_SHARING_POLICY,
  defaultShareOptions,
  normalizeOrigin,
  SHARE_KINDS,
  SHARE_LIMITS,
  SHARE_MODES,
  SHARE_REFRESH_CHOICES,
  type ShareKind,
  type ShareLink,
  type ShareLinkSecret,
  type ShareMode,
  type ShareOptions,
  type ShareStatus,
  type ShareView,
  type ShareViewStats,
  type SharingPolicy,
} from '../shared/dashshare';
import { DASHBOARD_LIMITS, relativeRangeMs, VARIABLE_NAME_RE, type Dashboard } from '../shared/dashboards';
import { requireDashboard } from './versions';

const DAY = 86_400_000;
const POLICY_KEY = 'dashshare.policy';

export type LinkRow = typeof dashboardShareLinks.$inferSelect;

// ---------------------------------------------------------------- policy

export async function getPolicy(ctx: Ctx): Promise<SharingPolicy> {
  const stored = await getSetting<Partial<SharingPolicy>>(ctx.db, POLICY_KEY, {});
  return { ...DEFAULT_SHARING_POLICY, ...stored };
}

const policySchema = z.object({
  publicLinks: z.boolean().optional(),
  embeds: z.boolean().optional(),
  maxExpiryDays: z.number().int().min(0).max(3650).optional(),
});

export async function savePolicy(ctx: Ctx, req: FastifyRequest, body: unknown): Promise<SharingPolicy> {
  const patch = parse(policySchema, body);
  const next = { ...(await getPolicy(ctx)), ...patch };
  await setSetting(ctx.db, POLICY_KEY, next);
  await audit(ctx, req, 'update', 'sharing_policy', null, { ...next });
  return next;
}

// ---------------------------------------------------------------- rows

export function linkStatus(row: Pick<LinkRow, 'revokedAt' | 'expiresAt' | 'mode' | 'kind'>, policy: SharingPolicy, now = Date.now()): ShareStatus {
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt && row.expiresAt.getTime() <= now) return 'expired';
  if ((row.mode === 'public' && !policy.publicLinks) || (row.kind === 'embed' && !policy.embeds)) return 'disabled';
  return 'active';
}

const linkColumns = { link: dashboardShareLinks, title: dashboards.title, creator: users.name };

type JoinedLink = { link: LinkRow; title: string | null; creator: string | null };

export function toShareLink(r: JoinedLink, policy: SharingPolicy): ShareLink {
  const l = r.link;
  return {
    id: l.id,
    dashboardId: l.dashboardId,
    dashboard: r.title === null ? null : { id: l.dashboardId, title: r.title },
    kind: l.kind as ShareKind,
    name: l.name,
    mode: l.mode as ShareMode,
    invitees: l.invitees,
    options: l.options,
    tokenPrefix: l.tokenPrefix,
    createdBy: r.creator ? { id: l.createdById, name: r.creator } : null,
    createdAt: l.createdAt.toISOString(),
    updatedAt: l.updatedAt.toISOString(),
    expiresAt: l.expiresAt?.toISOString() ?? null,
    revokedAt: l.revokedAt?.toISOString() ?? null,
    lastViewedAt: l.lastViewedAt?.toISOString() ?? null,
    views: l.viewCount,
    status: linkStatus(l, policy),
  };
}

function joinedLinks(ctx: Ctx) {
  return ctx.db
    .select(linkColumns)
    .from(dashboardShareLinks)
    .leftJoin(dashboards, eq(dashboards.id, dashboardShareLinks.dashboardId))
    .leftJoin(users, eq(users.id, dashboardShareLinks.createdById));
}

export async function loadLink(ctx: Ctx, id: string): Promise<ShareLink> {
  const [r] = await joinedLinks(ctx).where(eq(dashboardShareLinks.id, id));
  if (!r) throw notFound('Shared link');
  return toShareLink(r, await getPolicy(ctx));
}

async function linkRow(ctx: Ctx, id: string): Promise<LinkRow> {
  const [row] = await ctx.db.select().from(dashboardShareLinks).where(eq(dashboardShareLinks.id, id));
  if (!row) throw notFound('Shared link');
  return row;
}

export interface LinkFilter {
  dashboardId?: string;
  status?: ShareStatus;
  kind?: ShareKind;
  mode?: ShareMode;
  q?: string;
}

export async function listLinks(ctx: Ctx, f: LinkFilter): Promise<ShareLink[]> {
  const where: SQL[] = [];
  if (f.dashboardId) where.push(eq(dashboardShareLinks.dashboardId, f.dashboardId));
  if (f.kind) where.push(eq(dashboardShareLinks.kind, f.kind));
  if (f.mode) where.push(eq(dashboardShareLinks.mode, f.mode));
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, '\\$&')}%`;
    where.push(or(ilike(dashboardShareLinks.name, like), ilike(dashboards.title, like))!);
  }
  const rows = await joinedLinks(ctx)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(dashboardShareLinks.createdAt))
    .limit(1000);
  const policy = await getPolicy(ctx);
  const list = rows.map((r) => toShareLink(r, policy));
  return f.status ? list.filter((l) => l.status === f.status) : list;
}

/** Ids of dashboards with at least one working link (the "shared" badge of the dashboard list). */
export async function sharedDashboardIds(ctx: Ctx): Promise<string[]> {
  const policy = await getPolicy(ctx);
  const rows = await ctx.db
    .select({ id: dashboardShareLinks.dashboardId, mode: dashboardShareLinks.mode, kind: dashboardShareLinks.kind })
    .from(dashboardShareLinks)
    .where(and(isNull(dashboardShareLinks.revokedAt), or(isNull(dashboardShareLinks.expiresAt), gte(dashboardShareLinks.expiresAt, new Date()))));
  return [...new Set(rows.filter((r) => linkStatus({ ...r, revokedAt: null, expiresAt: null }, policy) === 'active').map((r) => r.id))];
}

// ---------------------------------------------------------------- validation

const isRelative = (v: string) => relativeRangeMs(v) !== null;
const relative = z.string().trim().refine(isRelative, 'must be a relative range such as 1h, 7d or 30d');

const optionsSchema = z
  .object({
    range: z.object({
      mode: z.enum(['locked', 'selectable']),
      value: relative,
      maxSpan: relative,
      maxLookback: relative,
    }),
    variables: z
      .array(
        z.object({
          name: z.string().regex(VARIABLE_NAME_RE),
          mode: z.enum(['locked', 'allowed']),
          values: z.array(z.string().trim().min(1).max(500)).min(1).max(SHARE_LIMITS.allowedValues),
        }),
      )
      .max(DASHBOARD_LIMITS.variables),
    hiddenKinds: z.array(z.string().trim().regex(/^[a-z][a-z0-9_]{0,59}$/, 'must be a widget type such as log_stream')).max(100),
    refreshSec: z.number().int().refine((v) => SHARE_REFRESH_CHOICES.includes(v), `must be one of ${SHARE_REFRESH_CHOICES.join(', ')}`),
    theme: z.enum(['dark', 'light']),
    title: z.string().trim().max(SHARE_LIMITS.title),
    allowedOrigins: z.array(z.string().trim().min(1).max(300)).max(SHARE_LIMITS.origins),
  })
  .partial();

const expiry = z.union([z.string().datetime({ offset: true }), z.null()]);

const createSchema = z.object({
  kind: z.enum(SHARE_KINDS).default('link'),
  name: z.string().trim().max(SHARE_LIMITS.name).default(''),
  mode: z.enum(SHARE_MODES).default('public'),
  password: z.string().min(SHARE_LIMITS.passwordMin, `must be at least ${SHARE_LIMITS.passwordMin} characters`).max(SHARE_LIMITS.passwordMax).optional(),
  invitees: z.array(z.string().trim().max(320)).max(SHARE_LIMITS.invitees).default([]),
  options: optionsSchema.default({}),
  expiresAt: expiry.optional(),
});

// Not `createSchema.partial()`: zod applies defaults inside optional fields, which would reset the mode and invitees.
const updateSchema = z.object({
  name: z.string().trim().max(SHARE_LIMITS.name).optional(),
  mode: z.enum(SHARE_MODES).optional(),
  password: createSchema.shape.password,
  invitees: z.array(z.string().trim().max(320)).max(SHARE_LIMITS.invitees).optional(),
  options: optionsSchema.optional(),
  expiresAt: expiry.optional(),
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_RE = /^@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** Invitees: email addresses and `@domain` entries, lowercased and deduplicated. */
export function normalizeInvitees(list: string[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const v = raw.trim().toLowerCase();
    if (!v) continue;
    if (!EMAIL_RE.test(v) && !DOMAIN_RE.test(v)) throw badRequest(`"${raw}" is not an email address or an @domain`);
    out.add(v);
  }
  return [...out];
}

/** Whether an email is invited, directly or by its domain. */
export function isInvited(invitees: string[], email: string): boolean {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf('@');
  return at > 0 && invitees.some((i) => i === e || (i.startsWith('@') && e.slice(at) === i));
}

/** Link options with defaults filled in and values checked against the dashboard. */
export function normalizeOptions(d: Dashboard, raw: z.infer<typeof optionsSchema>, base: ShareOptions = defaultShareOptions(d)): ShareOptions {
  const range = { ...base.range, ...raw.range };
  const span = relativeRangeMs(range.value)!;
  const maxSpan = relativeRangeMs(range.maxSpan)!;
  if (range.mode === 'selectable' && span > maxSpan) throw badRequest('The default range is longer than the longest range viewers may pick');
  if (relativeRangeMs(range.maxLookback)! < maxSpan) range.maxLookback = range.maxSpan;

  const names = new Set(d.variables.map((v) => v.name));
  const variables = (raw.variables ?? base.variables)
    .filter((r) => names.has(r.name))
    .map((r) => {
      const values = [...new Set(r.values.map((v) => v.trim()).filter(Boolean))];
      return { name: r.name, mode: r.mode, values: r.mode === 'locked' ? values.slice(0, 1) : values };
    });

  const hiddenKinds = [...new Set(raw.hiddenKinds ?? base.hiddenKinds)];

  const allowedOrigins = [
    ...new Set(
      (raw.allowedOrigins ?? base.allowedOrigins).map((o) => {
        const n = normalizeOrigin(o);
        if (!n) throw badRequest(`"${o}" is not an origin such as https://wiki.example.com`);
        return n;
      }),
    ),
  ];

  return {
    range,
    variables,
    hiddenKinds,
    refreshSec: raw.refreshSec ?? base.refreshSec,
    theme: raw.theme ?? base.theme,
    title: raw.title ?? base.title,
    allowedOrigins,
  };
}

function checkExpiry(expiresAt: string | null | undefined, policy: SharingPolicy): Date | null {
  const max = policy.maxExpiryDays > 0 ? Date.now() + policy.maxExpiryDays * DAY : null;
  if (expiresAt === undefined || expiresAt === null) {
    if (max !== null && expiresAt === null) throw badRequest(`Links must expire within ${policy.maxExpiryDays} days`);
    return max === null ? null : new Date(max);
  }
  const at = new Date(expiresAt);
  if (at.getTime() <= Date.now()) throw badRequest('The expiry must be in the future');
  if (max !== null && at.getTime() > max + 60_000) throw badRequest(`Links must expire within ${policy.maxExpiryDays} days`);
  return at;
}

function checkPolicy(policy: SharingPolicy, kind: string, mode: string): void {
  if (mode === 'public' && !policy.publicLinks) throw forbidden('An admin turned off public links: protect the link with a password or invite people instead');
  if (kind === 'embed' && !policy.embeds) throw forbidden('An admin turned off embedding dashboards in other sites');
}

export const shareUrl = (ctx: Ctx, token: string) => `${ctx.config.baseUrl.replace(/\/+$/, '')}/share/d/${token}`;

function newToken(): { token: string; tokenHash: string; tokenPrefix: string } {
  const token = randomToken(32);
  return { token, tokenHash: sha256(token), tokenPrefix: token.slice(0, 6) };
}

// ---------------------------------------------------------------- changes

export async function createLink(ctx: Ctx, req: FastifyRequest, dashboardId: string, body: unknown): Promise<ShareLinkSecret> {
  const input = parse(createSchema, body);
  const d = await requireDashboard(ctx, dashboardId);
  const policy = await getPolicy(ctx);
  checkPolicy(policy, input.kind, input.mode);
  const [count] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(dashboardShareLinks)
    .where(and(eq(dashboardShareLinks.dashboardId, dashboardId), isNull(dashboardShareLinks.revokedAt)));
  if (Number(count?.n ?? 0) >= SHARE_LIMITS.linksPerDashboard) throw badRequest(`A dashboard can have at most ${SHARE_LIMITS.linksPerDashboard} links: revoke some first`);
  const invitees = normalizeInvitees(input.invitees);
  if (input.mode === 'invite' && !invitees.length) throw badRequest('Invite at least one email address or @domain');
  if (input.mode === 'password' && !input.password) throw badRequest('Set a password for the link');
  const options = normalizeOptions(d, input.options);
  const expiresAt = checkExpiry(input.expiresAt, policy);
  const t = newToken();
  const now = new Date();
  const [row] = await ctx.db
    .insert(dashboardShareLinks)
    .values({
      dashboardId,
      kind: input.kind,
      name: input.name,
      mode: input.mode,
      tokenHash: t.tokenHash,
      tokenPrefix: t.tokenPrefix,
      passwordHash: input.mode === 'password' && input.password ? await hashPassword(input.password) : null,
      invitees,
      options,
      expiresAt,
      createdById: req.user?.id ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: dashboardShareLinks.id });
  await audit(ctx, req, 'create', 'share_link', row!.id, { dashboardId, title: d.title, kind: input.kind, mode: input.mode });
  return { link: await loadLink(ctx, row!.id), token: t.token, url: shareUrl(ctx, t.token) };
}

export async function updateLink(ctx: Ctx, req: FastifyRequest, id: string, body: unknown): Promise<ShareLink> {
  const input = parse(updateSchema, body);
  const row = await linkRow(ctx, id);
  if (row.revokedAt) throw badRequest('This link was revoked: create a new one');
  const d = await requireDashboard(ctx, row.dashboardId);
  const policy = await getPolicy(ctx);
  const mode = input.mode ?? (row.mode as ShareMode);
  if (mode !== row.mode) checkPolicy(policy, row.kind, mode);
  const invitees = input.invitees ? normalizeInvitees(input.invitees) : row.invitees;
  if (mode === 'invite' && !invitees.length) throw badRequest('Invite at least one email address or @domain');
  if (mode === 'password' && !input.password && !row.passwordHash) throw badRequest('Set a password for the link');
  const passwordHash = mode !== 'password' ? null : input.password ? await hashPassword(input.password) : row.passwordHash;
  // Viewers signed in with an old password, or as someone no longer invited, must sign in again.
  const removedInvitee = row.invitees.some((i) => !invitees.includes(i));
  const signOut = mode !== row.mode || Boolean(input.password) || (mode === 'invite' && removedInvitee);
  await ctx.db
    .update(dashboardShareLinks)
    .set({
      name: input.name ?? row.name,
      mode,
      passwordHash,
      invitees,
      options: input.options ? normalizeOptions(d, input.options, row.options) : row.options,
      expiresAt: input.expiresAt !== undefined ? checkExpiry(input.expiresAt, policy) : row.expiresAt,
      accessEpoch: signOut ? row.accessEpoch + 1 : row.accessEpoch,
      updatedAt: new Date(),
    })
    .where(eq(dashboardShareLinks.id, id));
  await audit(ctx, req, 'update', 'share_link', id, { dashboardId: row.dashboardId, mode, ...(signOut ? { signedOut: true } : {}) });
  return loadLink(ctx, id);
}

/** A new URL for the link: the old one stops working and every viewer has to sign in again. */
export async function rotateLink(ctx: Ctx, req: FastifyRequest, id: string): Promise<ShareLinkSecret> {
  const row = await linkRow(ctx, id);
  if (row.revokedAt) throw badRequest('This link was revoked: create a new one');
  const t = newToken();
  await ctx.db
    .update(dashboardShareLinks)
    .set({ tokenHash: t.tokenHash, tokenPrefix: t.tokenPrefix, accessEpoch: row.accessEpoch + 1, updatedAt: new Date() })
    .where(eq(dashboardShareLinks.id, id));
  await audit(ctx, req, 'rotate', 'share_link', id, { dashboardId: row.dashboardId });
  return { link: await loadLink(ctx, id), token: t.token, url: shareUrl(ctx, t.token) };
}

export async function revokeLinks(ctx: Ctx, req: FastifyRequest, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const revoked = await ctx.db
    .update(dashboardShareLinks)
    .set({ revokedAt: new Date(), updatedAt: new Date() })
    .where(and(inArray(dashboardShareLinks.id, ids), isNull(dashboardShareLinks.revokedAt)))
    .returning({ id: dashboardShareLinks.id, dashboardId: dashboardShareLinks.dashboardId });
  for (const r of revoked) await audit(ctx, req, 'revoke', 'share_link', r.id, { dashboardId: r.dashboardId });
  return revoked.length;
}

export async function deleteLink(ctx: Ctx, req: FastifyRequest, id: string): Promise<void> {
  const row = await linkRow(ctx, id);
  await ctx.db.delete(dashboardShareLinks).where(eq(dashboardShareLinks.id, id));
  await audit(ctx, req, 'delete', 'share_link', id, { dashboardId: row.dashboardId });
}

const bulkSchema = z.union([
  z.object({ ids: z.array(z.string().uuid()).min(1).max(1000) }),
  z.object({ dashboardId: z.string().uuid() }),
  z.object({ all: z.literal(true), mode: z.enum(SHARE_MODES).optional(), kind: z.enum(SHARE_KINDS).optional() }),
]);

/** Revokes many links at once: by id, every link of a dashboard, or every link (of a mode or kind). */
export async function bulkRevoke(ctx: Ctx, req: FastifyRequest, body: unknown): Promise<number> {
  const input = parse(bulkSchema, body);
  const where: SQL[] = [isNull(dashboardShareLinks.revokedAt)];
  if ('ids' in input) where.push(inArray(dashboardShareLinks.id, input.ids));
  else if ('dashboardId' in input) where.push(eq(dashboardShareLinks.dashboardId, input.dashboardId));
  else {
    if (!hasRole(req.user, 'admin')) throw forbidden('Only admins can revoke every link at once');
    if (input.mode) where.push(eq(dashboardShareLinks.mode, input.mode));
    if (input.kind) where.push(eq(dashboardShareLinks.kind, input.kind));
  }
  const ids = (await ctx.db.select({ id: dashboardShareLinks.id }).from(dashboardShareLinks).where(and(...where))).map((r) => r.id);
  return revokeLinks(ctx, req, ids);
}

// ---------------------------------------------------------------- views

/** "Chrome on macOS", "curl", "Bot": enough to tell viewers apart without keeping the user agent. */
export function agentFamily(ua: string | undefined): string {
  if (!ua) return 'Unknown';
  if (/bot|crawler|spider|preview|slurp/i.test(ua)) return 'Bot';
  if (/^curl\//i.test(ua)) return 'curl';
  if (/HeadlessChrome/i.test(ua)) return 'Headless Chrome';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Other';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export const visitorId = (ctx: Ctx, ip: string) => sha256(`${ctx.secret}:dashshare-visitor:${ip}`).slice(0, 16);

/** Logs a page view (one per visitor every 30 minutes, so auto-refresh and reloads count once). */
export async function recordView(ctx: Ctx, req: FastifyRequest, link: LinkRow, email: string | null): Promise<void> {
  const visitor = visitorId(ctx, req.ip ?? '');
  const [recent] = await ctx.db
    .select({ id: dashboardShareViews.id })
    .from(dashboardShareViews)
    .where(and(eq(dashboardShareViews.linkId, link.id), eq(dashboardShareViews.visitor, visitor), gte(dashboardShareViews.at, new Date(Date.now() - 30 * 60_000))))
    .limit(1);
  if (recent) return;
  const ua = req.headers['user-agent'];
  const now = new Date();
  await ctx.db.insert(dashboardShareViews).values({ linkId: link.id, at: now, visitor, agent: agentFamily(typeof ua === 'string' ? ua : undefined), email });
  await ctx.db
    .update(dashboardShareLinks)
    .set({ viewCount: sql`${dashboardShareLinks.viewCount} + 1`, lastViewedAt: now })
    .where(eq(dashboardShareLinks.id, link.id));
}

export async function linkViews(ctx: Ctx, id: string): Promise<ShareViewStats> {
  const row = await linkRow(ctx, id);
  const views = await ctx.db.select().from(dashboardShareViews).where(eq(dashboardShareViews.linkId, id)).orderBy(desc(dashboardShareViews.at)).limit(200);
  const [week] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(dashboardShareViews)
    .where(and(eq(dashboardShareViews.linkId, id), gte(dashboardShareViews.at, new Date(Date.now() - 7 * DAY))));
  const [visitors] = await ctx.db
    .select({ n: sql<number>`count(distinct ${dashboardShareViews.visitor})::int` })
    .from(dashboardShareViews)
    .where(eq(dashboardShareViews.linkId, id));
  return {
    total: row.viewCount,
    last7d: Number(week?.n ?? 0),
    visitors: Number(visitors?.n ?? 0),
    views: views.map((v): ShareView => ({ at: v.at.toISOString(), visitor: v.visitor, agent: v.agent, email: v.email })),
  };
}
