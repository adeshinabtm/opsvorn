import crypto from 'node:crypto';
import { and, asc, count, desc, eq, gte, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { incidents, monitorDailyStats, monitors, statusPages, statusPageSubscribers } from '../db/schema';
import { serializeList } from '../engine/incidents';
import { RateLimiter, requireRole } from '../auth';
import { hashPassword, verifyPassword } from '../lib/crypto';
import { badRequest, notFound } from '../lib/util';
import { STATUS_LOCALES, STATUS_PAGE_ACCESS, STATUS_STRING_KEYS, type PublicStatusPayload } from '../shared/statuspages';
import { pageAnalytics, track } from '../statuspages/analytics';
import { denyIfNeeded, issueAccessCookie, resolveViewer, type Viewer } from '../statuspages/access';
import { isValidCidr } from '../statuspages/cidr';
import { checkDomainInput, domainFields, domainInstructions, verifyDomain } from '../statuspages/domains';
import { externalBase, fetchExternal } from '../statuspages/external';
import { forgetHosts, pageByHost, pageBySlug, pagePath, pageUrl, RESERVED_SLUGS, SLUG_RE, type PageComponent, type PageRow } from '../statuspages/pages';
import { invalidatePublic, invalidatePublicMonitor, METRIC_RANGES, publicCore, publicHistory, publicIncident, publicMetrics, type MetricRange } from '../statuspages/public';
import { badge, formatUptime, MONITOR_BADGE_COLORS, uptimeColor } from '../statuspages/state';
import { audit, clampInt, parse, pid, zId, type Routes } from './helpers';

const httpUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => !v || /^https?:\/\/[^\s]+$/i.test(v), 'Use an http(s) URL');
const linkUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => !v || /^(https?:\/\/|mailto:)[^\s]+$/i.test(v), 'Use an http(s) or mailto: link');

const componentSchema = z.object({
  id: z.string().max(64).optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(1000).optional(),
  monitorIds: z.array(zId).max(200).default([]),
  group: z.string().trim().max(100).optional(),
  audience: z.enum(['public', 'internal']).optional(),
  external: z
    .object({
      url: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .refine((v) => externalBase(v) !== null, 'Use the https:// address of a Statuspage-compatible page'),
      componentName: z.string().trim().max(200).optional(),
    })
    .nullable()
    .optional(),
});

const themeSchema = z
  .object({
    logoUrl: httpUrl,
    faviconUrl: httpUrl,
    brandColor: z
      .string()
      .trim()
      .refine((v) => !v || /^#[0-9a-f]{6}$/i.test(v), 'Use a hex color such as #2563eb'),
    mode: z.enum(['auto', 'light', 'dark']),
    customCss: z.string().max(20_000),
    hideBranding: z.boolean(),
    homepageUrl: httpUrl,
    supportUrl: linkUrl,
  })
  .partial();

const pageSchema = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(SLUG_RE, 'Slug may contain lowercase letters, digits and dashes')
    .refine((s) => !RESERVED_SLUGS.has(s), 'This slug is reserved'),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).optional(),
  published: z.boolean().default(true),
  components: z.array(componentSchema).max(100).default([]),
  footer: z.string().max(2000).optional(),
  // Optional settings: left unchanged when omitted.
  access: z.enum(STATUS_PAGE_ACCESS as [string, ...string[]]).optional(),
  accessPassword: z.string().min(4, 'Use at least 4 characters').max(200).optional(),
  ipAllowlist: z.array(z.string().trim().min(1).max(64)).max(200).optional(),
  customDomain: z.string().trim().max(253).nullable().optional(),
  theme: themeSchema.optional(),
  locale: z.enum(Object.keys(STATUS_LOCALES) as [string, ...string[]]).optional(),
  strings: z.record(z.string(), z.string().max(500)).optional(),
  subscriptions: z
    .object({
      email: z.boolean(),
      sms: z.boolean(),
      webhook: z.boolean(),
      slack: z.boolean(),
      rss: z.boolean(),
      maxPerHour: z.number().int().min(1).max(1000),
    })
    .partial()
    .optional(),
  options: z.object({ showUptime: z.boolean(), showResponseTime: z.boolean(), autoMaintenance: z.boolean() }).partial().optional(),
});
type PageInput = z.infer<typeof pageSchema>;

const STRING_KEYS = new Set<string>(STATUS_STRING_KEYS);

/** A page as admins see it: no secrets, plus where it lives and how its domain is set up. */
function serializePage(ctx: Parameters<Routes>[1]['ctx'], p: PageRow) {
  const { accessPasswordHash, domainToken: _token, ...rest } = p;
  return { ...rest, hasPassword: Boolean(accessPasswordHash), url: pageUrl(ctx, p), path: pagePath(ctx, p), domain: domainInstructions(ctx, p) };
}

export const statusPageRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const unlockLimiter = new RateLimiter(10, 15 * 60_000);
  const viewLimiter = new RateLimiter(120, 60_000);
  // Incidents are managed in api/incidents.ts; any change to one may change what a public page shows.
  // A monitor event is a state change, which changes the components that show it.
  const unsubscribe = ctx.bus.subscribe((e) => {
    if (e.type === 'incident') invalidatePublic(ctx);
    else if (e.type === 'monitor') invalidatePublicMonitor(ctx, e.monitorId);
  });
  app.addHook('onClose', async () => unsubscribe());

  const loadPage = async (id: string) => {
    const [p] = await ctx.db.select().from(statusPages).where(eq(statusPages.id, id));
    if (!p) throw notFound('Status page');
    return p;
  };
  const normalizeComponents = async (components: z.infer<typeof componentSchema>[]): Promise<PageComponent[]> => {
    const ids = [...new Set(components.flatMap((c) => c.monitorIds))];
    if (ids.length) {
      const found = await ctx.db.select({ id: monitors.id }).from(monitors).where(inArray(monitors.id, ids));
      if (found.length !== ids.length) throw badRequest('One or more component monitors do not exist');
    }
    return components.map((c) => {
      const out: PageComponent = {
        id: c.id || crypto.randomUUID(),
        name: c.name,
        description: c.description ?? '',
        monitorIds: c.external ? [] : [...new Set(c.monitorIds)],
      };
      if (c.group) out.group = c.group;
      if (c.audience === 'internal') out.audience = 'internal';
      if (c.external) out.external = { url: externalBase(c.external.url)!, ...(c.external.componentName ? { componentName: c.external.componentName } : {}) };
      return out;
    });
  };

  /** Columns for the optional settings present in the body. */
  const settingFields = async (body: PageInput, existing: PageRow | null): Promise<Partial<typeof statusPages.$inferInsert>> => {
    const out: Partial<typeof statusPages.$inferInsert> = {};
    if (body.accessPassword) out.accessPasswordHash = await hashPassword(body.accessPassword);
    if (body.access) {
      if (body.access === 'password' && !body.accessPassword && !existing?.accessPasswordHash) throw badRequest('Set a password for a password-protected page');
      out.access = body.access;
    }
    if (body.ipAllowlist) {
      const bad = body.ipAllowlist.find((c) => !isValidCidr(c));
      if (bad) throw badRequest(`"${bad}" is not an IP address or CIDR range`);
      out.ipAllowlist = [...new Set(body.ipAllowlist)];
    }
    if ((body.access ?? existing?.access) === 'ip' && !(out.ipAllowlist ?? existing?.ipAllowlist ?? []).length) {
      throw badRequest('Add at least one allowed network for an IP-restricted page');
    }
    if (body.customDomain !== undefined) {
      const { domain, error } = checkDomainInput(ctx, body.customDomain ?? '');
      if (error) throw badRequest(error);
      Object.assign(out, domainFields(domain, existing));
    }
    if (body.theme) out.theme = Object.fromEntries(Object.entries(body.theme).filter(([, v]) => v !== '' && v !== undefined));
    if (body.locale) out.locale = body.locale;
    if (body.strings) out.strings = Object.fromEntries(Object.entries(body.strings).filter(([k, v]) => STRING_KEYS.has(k) && v.trim()));
    if (body.subscriptions) out.subscriptions = { ...existing?.subscriptions, ...body.subscriptions };
    if (body.options) out.options = { ...existing?.options, ...body.options };
    return out;
  };

  const changed = (id?: string) => {
    invalidatePublic(ctx, id);
    forgetHosts(ctx);
  };

  // ------------------------------------------------------------ status pages (admin)

  app.get('/status-pages', viewer, async () => {
    const pages = await ctx.db.select().from(statusPages).orderBy(asc(statusPages.title));
    const open = await ctx.db
      .select({ statusPageId: incidents.statusPageId })
      .from(incidents)
      .where(and(isNull(incidents.resolvedAt), eq(incidents.private, false)));
    const subs = await ctx.db
      .select({ statusPageId: statusPageSubscribers.statusPageId, n: count() })
      .from(statusPageSubscribers)
      .where(eq(statusPageSubscribers.status, 'active'))
      .groupBy(statusPageSubscribers.statusPageId);
    const subsBy = new Map(subs.map((s) => [s.statusPageId, Number(s.n)]));
    return pages.map((p) => ({
      ...serializePage(ctx, p),
      openIncidents: open.filter((o) => o.statusPageId === p.id).length,
      subscribers: subsBy.get(p.id) ?? 0,
    }));
  });

  app.get('/status-pages/:id', viewer, async (req) => {
    const p = await loadPage(pid(req));
    const list = await ctx.db
      .select()
      .from(incidents)
      .where(and(eq(incidents.statusPageId, p.id), eq(incidents.private, false)))
      .orderBy(desc(incidents.createdAt))
      .limit(50);
    return { ...serializePage(ctx, p), incidents: await serializeList(ctx, list) };
  });

  app.post('/status-pages', admin, async (req) => {
    const body = parse(pageSchema, req.body);
    const components = await normalizeComponents(body.components);
    const settings = await settingFields(body, null);
    const [p] = await ctx.db
      .insert(statusPages)
      .values({
        slug: body.slug,
        title: body.title,
        description: body.description ?? '',
        published: body.published,
        footer: body.footer ?? '',
        components,
        ...settings,
      })
      .returning();
    changed();
    await audit(ctx, req, 'create', 'status_page', p!.id, { slug: p!.slug });
    return serializePage(ctx, p!);
  });

  app.put('/status-pages/:id', admin, async (req) => {
    const existing = await loadPage(pid(req));
    const body = parse(pageSchema, req.body);
    const components = await normalizeComponents(body.components);
    const settings = await settingFields(body, existing);
    const [p] = await ctx.db
      .update(statusPages)
      .set({
        slug: body.slug,
        title: body.title,
        description: body.description ?? '',
        published: body.published,
        footer: body.footer ?? '',
        components,
        ...settings,
        updatedAt: new Date(),
      })
      .where(eq(statusPages.id, existing.id))
      .returning();
    changed(existing.id);
    await audit(ctx, req, 'update', 'status_page', existing.id, settings.access ? { access: settings.access } : undefined);
    return serializePage(ctx, p!);
  });

  app.delete('/status-pages/:id', admin, async (req) => {
    const p = await loadPage(pid(req));
    await ctx.db.delete(statusPages).where(eq(statusPages.id, p.id));
    changed(p.id);
    await audit(ctx, req, 'delete', 'status_page', p.id, { slug: p.slug });
    return { ok: true };
  });

  app.post('/status-pages/:id/domain/verify', admin, async (req) => {
    const p = await loadPage(pid(req));
    if (!p.customDomain) throw badRequest('Set a custom domain first');
    const updated = await verifyDomain(ctx, p);
    return domainInstructions(ctx, updated);
  });

  app.get('/status-pages/:id/analytics', admin, async (req) => {
    const p = await loadPage(pid(req));
    const days = clampInt((req.query as { days?: string }).days, 30, 1, 365);
    const [subs] = await ctx.db
      .select({ n: count() })
      .from(statusPageSubscribers)
      .where(and(eq(statusPageSubscribers.statusPageId, p.id), eq(statusPageSubscribers.status, 'active')));
    return { ...(await pageAnalytics(ctx, p.id, days)), activeSubscribers: Number(subs?.n ?? 0) };
  });

  /** Checks a third-party page before it is added as a component. */
  app.get('/status-pages/:id/external/preview', admin, async (req) => {
    await loadPage(pid(req));
    const base = externalBase(String((req.query as { url?: string }).url ?? ''));
    if (!base) throw badRequest('Use the https:// address of a Statuspage-compatible page');
    try {
      return { url: base, ...(await fetchExternal(base)) };
    } catch (err) {
      throw badRequest(`Could not read ${base}/api/v2/summary.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // ------------------------------------------------------------ public

  const slugOf = (req: { params: unknown }) => String((req.params as { slug?: string }).slug ?? '').toLowerCase();

  /** The page and its viewer, or null when the reply was already sent (missing page or access refused). */
  const gate = async (req: Parameters<typeof resolveViewer>[1], reply: Parameters<typeof denyIfNeeded>[0]): Promise<{ page: PageRow; viewer: Viewer } | null> => {
    const slug = slugOf(req);
    const page = SLUG_RE.test(slug) ? await pageBySlug(ctx, slug) : null;
    if (!page) throw notFound('Status page');
    const v = await resolveViewer(ctx, req, page);
    if (denyIfNeeded(reply, page, v)) return null;
    // Signed-in viewers and gated pages get their own copy; anonymous public views may be cached.
    reply.header('cache-control', v.signedIn || page.access !== 'public' ? 'private, no-store' : 'public, max-age=15');
    reply.header('vary', 'cookie');
    return { page, viewer: v };
  };

  // Caddy's on-demand TLS asks here before it gets a certificate: only verified custom domains get one.
  app.get('/public/status-domains/allowed', async (req, reply) => {
    const page = await pageByHost(ctx, String((req.query as { domain?: string }).domain ?? ''));
    reply.header('cache-control', 'no-store');
    return page ? { ok: true } : reply.code(404).send({ ok: false });
  });

  app.get('/public/status-pages/:slug', async (req, reply) => {
    const g = await gate(req, reply);
    if (!g) return reply;
    const core = await publicCore(ctx, g.page, g.viewer.internal);
    const body: PublicStatusPayload = {
      ...core,
      viewer: { signedIn: g.viewer.signedIn, internal: g.viewer.internal, canEdit: g.viewer.canEdit, pageId: g.viewer.pageId },
    };
    return body;
  });

  app.post('/public/status-pages/:slug/unlock', async (req, reply) => {
    const slug = slugOf(req);
    const page = SLUG_RE.test(slug) ? await pageBySlug(ctx, slug) : null;
    if (!page || !page.published) throw notFound('Status page');
    if (page.access !== 'password' || !page.accessPasswordHash) return { ok: true };
    unlockLimiter.check(`${req.ip}:${page.id}`);
    const password = String((req.body as { password?: unknown } | null)?.password ?? '');
    if (!password || !(await verifyPassword(password, page.accessPasswordHash))) {
      return reply.code(401).send({ error: 'Incorrect password' });
    }
    issueAccessCookie(ctx, reply, page);
    return { ok: true };
  });

  app.get('/public/status-pages/:slug/history', async (req, reply) => {
    const g = await gate(req, reply);
    if (!g) return reply;
    const n = clampInt((req.query as { page?: string }).page, 1, 1, 1000);
    return publicHistory(ctx, g.page, g.viewer.internal, n);
  });

  app.get('/public/status-pages/:slug/incidents/:incidentId', async (req, reply) => {
    const g = await gate(req, reply);
    if (!g) return reply;
    const id = String((req.params as { incidentId?: string }).incidentId ?? '');
    const inc = zId.safeParse(id).success ? await publicIncident(ctx, g.page, id, g.viewer.internal) : null;
    if (!inc) throw notFound('Incident');
    return inc;
  });

  app.get('/public/status-pages/:slug/metrics', async (req, reply) => {
    const g = await gate(req, reply);
    if (!g) return reply;
    const q = req.query as { component?: string; range?: string };
    const range = (METRIC_RANGES as readonly string[]).includes(q.range ?? '') ? (q.range as MetricRange) : '24h';
    const metrics = await publicMetrics(ctx, g.page, String(q.component ?? ''), range, g.viewer.internal);
    if (!metrics) throw notFound('Response time data');
    return metrics;
  });

  /** Page view beacon sent by the public page (counted in analytics). */
  app.post('/public/status-pages/:slug/view', async (req, reply) => {
    const slug = slugOf(req);
    const page = SLUG_RE.test(slug) ? await pageBySlug(ctx, slug) : null;
    if (page?.published) {
      try {
        viewLimiter.check(req.ip);
        const referrer = (req.body as { referrer?: unknown } | null)?.referrer;
        track(ctx, page.id, 'view', {
          ip: req.ip,
          userAgent: String(req.headers['user-agent'] ?? ''),
          referrer: typeof referrer === 'string' ? referrer.slice(0, 500) : undefined,
          host: req.headers.host,
        });
      } catch {
        // Over the limit: not counted.
      }
    }
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ monitor badges

  /** Badges are only served for monitors on a published, public page (and not only on internal components). */
  const publicMonitor = async (id: string) => {
    const pages = await ctx.db
      .select({ components: statusPages.components })
      .from(statusPages)
      .where(and(eq(statusPages.published, true), eq(statusPages.access, 'public')));
    if (!pages.some((p) => p.components.some((c) => c.audience !== 'internal' && c.monitorIds.includes(id)))) return null;
    const [m] = await ctx.db.select().from(monitors).where(eq(monitors.id, id));
    return m ?? null;
  };

  app.get('/badge/:id/status.svg', async (req, reply) => {
    const m = await publicMonitor(pid(req));
    reply.type('image/svg+xml').header('cache-control', 'public, max-age=60');
    if (!m) return badge('status', 'unknown', '#6a737d');
    const q = req.query as { label?: string };
    return badge((q.label ?? m.name).slice(0, 40), m.status, MONITOR_BADGE_COLORS[m.status] ?? '#6a737d');
  });

  app.get('/badge/:id/uptime.svg', async (req, reply) => {
    const m = await publicMonitor(pid(req));
    reply.type('image/svg+xml').header('cache-control', 'public, max-age=300');
    if (!m) return badge('uptime', 'unknown', '#6a737d');
    const q = req.query as { days?: string; label?: string };
    const days = clampInt(q.days, 30, 1, 90);
    const from = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const stats = await ctx.db
      .select()
      .from(monitorDailyStats)
      .where(and(eq(monitorDailyStats.monitorId, m.id), gte(monitorDailyStats.day, from)));
    const total = stats.reduce((a, s) => a + s.total, 0);
    const up = stats.reduce((a, s) => a + s.up, 0);
    if (!total) return badge(q.label?.slice(0, 40) ?? `uptime ${days}d`, 'no data', '#6a737d');
    const pct = (up / total) * 100;
    return badge(q.label?.slice(0, 40) ?? `uptime ${days}d`, formatUptime(pct), uptimeColor(pct));
  });
};
