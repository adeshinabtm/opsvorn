// Status page rows: settings with defaults, public URLs, custom domains and lookups.
import { and, eq } from 'drizzle-orm';
import { statusPages } from '../db/schema';
import type { Ctx } from '../engine/context';
import {
  DEFAULT_OPTIONS,
  DEFAULT_SUBSCRIPTIONS,
  isStatusLocale,
  type ComponentExtras,
  type StatusLocale,
  type StatusPageAccess,
  type StatusPageOptions,
  type StatusPageSubscriptions,
} from '../shared/statuspages';
import type { StatusComponent } from '../shared/types';

export type PageRow = typeof statusPages.$inferSelect;
export type PageComponent = StatusComponent & ComponentExtras;

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
export const RESERVED_SLUGS = new Set(['api', 'admin', 'new', 'edit']);

export const pageSubscriptions = (p: Pick<PageRow, 'subscriptions'>): StatusPageSubscriptions => ({ ...DEFAULT_SUBSCRIPTIONS, ...p.subscriptions });
export const pageOptions = (p: Pick<PageRow, 'options'>): StatusPageOptions => ({ ...DEFAULT_OPTIONS, ...p.options });
export const pageLocale = (p: Pick<PageRow, 'locale'>): StatusLocale => (isStatusLocale(p.locale) ? p.locale : 'en');
export const pageAccess = (p: Pick<PageRow, 'access'>): StatusPageAccess =>
  p.access === 'password' || p.access === 'sso' || p.access === 'ip' ? p.access : 'public';

export const isInternal = (c: Pick<PageComponent, 'audience'>) => c.audience === 'internal';

/** Components a viewer sees: internal ones only for internal viewers. */
export const visibleComponents = (page: Pick<PageRow, 'components'>, internal: boolean): PageComponent[] =>
  internal ? page.components : page.components.filter((c) => !isInternal(c));

export function baseHost(ctx: Ctx): string {
  try {
    return new URL(ctx.config.baseUrl).hostname.toLowerCase();
  } catch {
    return 'localhost';
  }
}

export const hasVerifiedDomain = (p: Pick<PageRow, 'customDomain' | 'domainStatus'>) => Boolean(p.customDomain && p.domainStatus === 'verified');

/** Canonical public address: the verified custom domain, otherwise /status/:slug on Opsvorn's own host. */
export function pageUrl(ctx: Ctx, p: Pick<PageRow, 'slug' | 'customDomain' | 'domainStatus'>): string {
  if (hasVerifiedDomain(p)) {
    const protocol = ctx.config.baseUrl.startsWith('http://') ? 'http:' : 'https:';
    return `${protocol}//${p.customDomain}`;
  }
  return `${ctx.config.baseUrl}/status/${p.slug}`;
}

/** Opsvorn's own address of the page; the root routes (feeds, API, badges) live under it. */
export const pagePath = (ctx: Ctx, p: Pick<PageRow, 'slug'>) => `${ctx.config.baseUrl}/status/${p.slug}`;

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** `https://Status.Example.com:443/path` → `status.example.com`; null when it is not a hostname. */
export function normalizeDomain(input: string): string | null {
  let text = input.trim().toLowerCase();
  if (!text) return null;
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  text = text.split(/[/?#]/)[0]!.replace(/:\d+$/, '').replace(/\.$/, '');
  return HOST_RE.test(text) ? text : null;
}

/** Hostname of a request, lowercased and without its port. */
export function requestHost(host: string | undefined): string {
  const h = (host ?? '').split(',')[0]!.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.replace(/:\d+$/, '').replace(/\.$/, '');
}

export async function pageBySlug(ctx: Ctx, slug: string): Promise<PageRow | null> {
  const s = slug.toLowerCase();
  if (!SLUG_RE.test(s)) return null;
  const [p] = await ctx.db.select().from(statusPages).where(eq(statusPages.slug, s));
  return p ?? null;
}

// Host lookups run on every request to `/`, so they are cached briefly.
const hostCache = new WeakMap<Ctx, Map<string, { at: number; id: string | null }>>();

export function forgetHosts(ctx: Ctx): void {
  hostCache.get(ctx)?.clear();
}

/** Every host name a status page answers at besides Opsvorn's own. */
export async function verifiedDomains(ctx: Ctx): Promise<string[]> {
  const rows = await ctx.db.select({ domain: statusPages.customDomain }).from(statusPages).where(eq(statusPages.domainStatus, 'verified'));
  return rows.flatMap((r) => r.domain ?? []);
}

/** The page whose verified custom domain is `host`. */
export async function pageByHost(ctx: Ctx, host: string | undefined): Promise<PageRow | null> {
  const h = requestHost(host);
  if (!h || h === baseHost(ctx) || !h.includes('.')) return null;
  let cache = hostCache.get(ctx);
  if (!cache) hostCache.set(ctx, (cache = new Map()));
  const hit = cache.get(h);
  if (hit && Date.now() - hit.at < 30_000 && hit.id === null) return null;
  const [p] = await ctx.db
    .select()
    .from(statusPages)
    .where(and(eq(statusPages.customDomain, h), eq(statusPages.domainStatus, 'verified')));
  if (cache.size > 1000) cache.clear();
  cache.set(h, { at: Date.now(), id: p?.id ?? null });
  return p ?? null;
}
