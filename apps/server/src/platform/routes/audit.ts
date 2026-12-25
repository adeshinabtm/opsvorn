// Audit explorer (filters, facets, export), audit streams (webhook / syslog) and retention.
import { asc, count, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requirePermission } from '../../auth';
import { seal } from '../../auth/seal';
import { auditLog, auditStreams, teams, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, errorMessage, notFound } from '../../lib/util';
import { audit, clampInt, parse, pid, UUID_RE, type Routes } from '../../api/helpers';
import {
  auditCsv,
  auditEvent,
  auditFacets,
  diffChanges,
  latestAuditId,
  queryAudit,
  sendToStream,
  type AuditFilter,
  type AuditRow,
  type AuditStreamRow,
  type SyslogStreamConfig,
  type WebhookStreamConfig,
} from '../audit';
import { loadAuditSettings, MAX_AUDIT_RETENTION_DAYS, saveAuditSettings } from '../settings';
import { entityNames, isTeamResourceType } from '../teams';

const MAX_EXPORT_ROWS = 50_000;
const STREAM_SECRET_PURPOSE = 'audit-stream';

const list = (v: unknown): string[] | undefined => {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const items = [...new Set(v.split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 50);
  return items.length ? items : undefined;
};

const dateParam = (v: unknown, name: string): Date | undefined => {
  if (typeof v !== 'string' || !v) return undefined;
  const d = new Date(/^\d+$/.test(v) ? Number(v) : v);
  if (Number.isNaN(d.getTime())) throw badRequest(`Invalid ${name} time`);
  return d;
};

/** Filters from the query string (comma-separated lists). */
export function auditFilterOf(query: unknown): AuditFilter {
  const q = (query ?? {}) as Record<string, unknown>;
  const f: AuditFilter = {};
  if (q.before !== undefined && q.before !== '') {
    const before = Number(q.before);
    if (!Number.isInteger(before) || before < 1) throw badRequest('Invalid cursor');
    f.before = before;
  }
  if (typeof q.actor === 'string' && q.actor) f.actor = q.actor === 'system' ? 'system' : q.actor;
  if (f.actor && f.actor !== 'system' && !/^[0-9a-f-]{36}$/i.test(f.actor)) throw badRequest('Invalid actor');
  f.action = list(q.action);
  f.entityType = list(q.entityType);
  f.via = list(q.via);
  if (typeof q.entityId === 'string' && q.entityId) f.entityId = q.entityId.slice(0, 200);
  if (typeof q.q === 'string' && q.q.trim()) f.q = q.q.trim().slice(0, 200);
  f.from = dateParam(q.from, 'start');
  f.to = dateParam(q.to, 'end');
  return f;
}

const zWebhookUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
      return false;
    }
  }, 'Use an http(s):// URL');
const HOST_RE = /^(?=.{1,253}$)[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$|^\[?[0-9a-fA-F:]+\]?$/;

const zFilterFields = z.object({
  actions: z.array(z.string().trim().min(1).max(80)).max(100).default([]),
  entityTypes: z.array(z.string().trim().min(1).max(80)).max(100).default([]),
});
const zFilter = zFilterFields.default({ actions: [], entityTypes: [] });

const webhookConfig = z.object({ url: zWebhookUrl, secret: z.string().max(500).nullable().optional() });
const syslogConfig = z.object({
  host: z.string().trim().min(1).max(253).regex(HOST_RE, 'Use a host name or IP address'),
  port: z.number().int().min(1).max(65_535).default(514),
  protocol: z.enum(['udp', 'tcp', 'tls']).default('tcp'),
});

const streamBody = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('webhook'),
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean().default(true),
    config: webhookConfig,
    filter: zFilter,
    startFrom: z.enum(['now', 'beginning']).default('now'),
  }),
  z.object({
    kind: z.literal('syslog'),
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean().default(true),
    config: syslogConfig,
    filter: zFilter,
    startFrom: z.enum(['now', 'beginning']).default('now'),
  }),
]);

const streamPatch = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  // Not zFilter: its default would apply when the field is omitted and wipe the saved filter.
  filter: zFilterFields.optional(),
  /** Moves the cursor: re-send everything, or skip to now. */
  resetCursor: z.enum(['now', 'beginning']).optional(),
});

function presentStream(row: AuditStreamRow) {
  const cfg = row.config as Record<string, unknown>;
  const config =
    row.kind === 'webhook'
      ? { url: String(cfg.url ?? ''), hasSecret: Boolean(cfg.secret) }
      : { host: String(cfg.host ?? ''), port: Number(cfg.port ?? 514), protocol: String(cfg.protocol ?? 'tcp') };
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: row.enabled,
    config,
    filter: { actions: row.filter.actions ?? [], entityTypes: row.filter.entityTypes ?? [] },
    cursor: row.cursor,
    deliveredCount: row.deliveredCount,
    failures: row.failures,
    lastDeliveredAt: row.lastDeliveredAt,
    lastError: row.lastError,
    lastErrorAt: row.lastErrorAt,
    nextAttemptAt: row.nextAttemptAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function presentStreams(ctx: Ctx, rows: AuditStreamRow[]) {
  const head = await latestAuditId(ctx.db);
  return rows.map((r) => ({ ...presentStream(r), lag: Math.max(0, head - r.cursor) }));
}

async function loadStream(ctx: Ctx, id: string): Promise<AuditStreamRow> {
  const [row] = await ctx.db.select().from(auditStreams).where(eq(auditStreams.id, id));
  if (!row) throw notFound('Audit stream');
  return row;
}

function sealedWebhookConfig(ctx: Ctx, cfg: z.infer<typeof webhookConfig>, previous?: WebhookStreamConfig): WebhookStreamConfig {
  const out: WebhookStreamConfig = { url: cfg.url };
  if (cfg.secret) out.secret = seal(ctx.secret, STREAM_SECRET_PURPOSE, cfg.secret);
  else if (cfg.secret === undefined || cfg.secret === '') {
    if (previous?.secret) out.secret = previous.secret;
  }
  return out;
}

/**
 * Current names of the targets whose events recorded none (many core events only keep an id);
 * null when the target is gone or has no name lookup.
 */
async function withEntityNames(ctx: Ctx, entries: AuditRow[]): Promise<Array<AuditRow & { entityName: string | null }>> {
  const missing = new Map<string, Set<string>>();
  for (const e of entries) {
    const m = e.meta ?? {};
    if (!e.entityId || !UUID_RE.test(e.entityId) || m.name || m.title || m.slug || m.email) continue;
    if (!isTeamResourceType(e.entityType) && e.entityType !== 'user' && e.entityType !== 'team') continue;
    const ids = missing.get(e.entityType) ?? new Set<string>();
    missing.set(e.entityType, ids.add(e.entityId));
  }
  const names = new Map<string, string>();
  for (const [type, set] of missing) {
    const ids = [...set];
    const found =
      type === 'user'
        ? await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))
        : type === 'team'
          ? await ctx.db.select({ id: teams.id, name: teams.name }).from(teams).where(inArray(teams.id, ids))
          : isTeamResourceType(type)
            ? [...(await entityNames(ctx.db, type, ids))].map(([id, name]) => ({ id, name }))
            : [];
    for (const r of found) names.set(`${type}:${r.id}`, r.name);
  }
  return entries.map((e) => ({ ...e, entityName: e.entityId ? (names.get(`${e.entityType}:${e.entityId}`) ?? null) : null }));
}

async function auditStats(ctx: Ctx) {
  const [row] = await ctx.db.select({ n: count(), oldest: sql<string | null>`min(${auditLog.createdAt})` }).from(auditLog);
  return { events: Number(row?.n ?? 0), oldest: row?.oldest ? new Date(row.oldest).toISOString() : null };
}

export const auditRoutes: Routes = (app, { ctx }) => {
  const canRead = { preHandler: requirePermission(ctx, 'audit.read') };
  const canManage = { preHandler: requirePermission(ctx, 'audit.manage') };

  app.get('/audit', canRead, async (req) => {
    const filter = auditFilterOf(req.query);
    const limit = clampInt((req.query as { limit?: string }).limit, 100, 1, 500);
    const entries = await queryAudit(ctx.db, filter, limit);
    return { entries: await withEntityNames(ctx, entries), nextCursor: entries.length === limit ? entries[entries.length - 1]!.id : null };
  });

  app.get('/audit/facets', canRead, async (req) => {
    const { from, to } = auditFilterOf(req.query);
    return auditFacets(ctx.db, { from, to });
  });

  app.get('/audit/export', canRead, async (req, reply) => {
    const filter = auditFilterOf(req.query);
    const format = (req.query as { format?: string }).format === 'json' ? 'json' : 'csv';
    const max = clampInt((req.query as { limit?: string }).limit, MAX_EXPORT_ROWS, 1, MAX_EXPORT_ROWS);
    const rows: AuditRow[] = [];
    let before = filter.before;
    while (rows.length < max) {
      const want = Math.min(5_000, max - rows.length);
      const page = await queryAudit(ctx.db, { ...filter, before }, want);
      rows.push(...page);
      if (page.length < want) break;
      before = page[page.length - 1]!.id;
    }
    const { before: _b, ...recorded } = filter;
    await audit(ctx, req, 'export', 'audit_log', null, { format, rows: rows.length, filter: recorded });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    reply.header('content-disposition', `attachment; filename="opsvorn-audit-${stamp}.${format}"`);
    reply.header('cache-control', 'no-store');
    if (format === 'json') return reply.type('application/json; charset=utf-8').send(JSON.stringify(rows.map(auditEvent), null, 1));
    return reply.type('text/csv; charset=utf-8').send(auditCsv(rows));
  });

  // ------------------------------------------------------------------ streams

  app.get('/audit/streams', canRead, async () => presentStreams(ctx, await ctx.db.select().from(auditStreams).orderBy(asc(auditStreams.createdAt))));

  app.post('/audit/streams', canManage, async (req, reply) => {
    const body = parse(streamBody, req.body);
    const config = body.kind === 'webhook' ? sealedWebhookConfig(ctx, body.config) : (body.config satisfies SyslogStreamConfig);
    const cursor = body.startFrom === 'beginning' ? 0 : await latestAuditId(ctx.db);
    const [row] = await ctx.db
      .insert(auditStreams)
      .values({ name: body.name, kind: body.kind, enabled: body.enabled, config: config as unknown as Record<string, unknown>, filter: body.filter, cursor })
      .returning();
    await audit(ctx, req, 'create', 'audit_stream', row!.id, { name: row!.name, kind: row!.kind, startFrom: body.startFrom });
    const [out] = await presentStreams(ctx, [row!]);
    return reply.code(201).send(out);
  });

  app.patch('/audit/streams/:id', canManage, async (req) => {
    const row = await loadStream(ctx, pid(req));
    const body = parse(streamPatch, req.body);
    const patch: Partial<typeof auditStreams.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.enabled !== undefined) {
      patch.enabled = body.enabled;
      if (body.enabled && !row.enabled) Object.assign(patch, { failures: 0, nextAttemptAt: null });
    }
    if (body.filter) patch.filter = body.filter;
    if (body.config) {
      patch.config = (
        row.kind === 'webhook'
          ? sealedWebhookConfig(ctx, parse(webhookConfig, body.config), row.config as unknown as WebhookStreamConfig)
          : parse(syslogConfig, body.config)
      ) as unknown as Record<string, unknown>;
      Object.assign(patch, { failures: 0, nextAttemptAt: null });
    }
    if (body.resetCursor) {
      patch.cursor = body.resetCursor === 'beginning' ? 0 : await latestAuditId(ctx.db);
      Object.assign(patch, { failures: 0, nextAttemptAt: null });
    }
    const [updated] = await ctx.db.update(auditStreams).set(patch).where(eq(auditStreams.id, row.id)).returning();
    const changes = {
      ...diffChanges(row, updated!, ['name', 'enabled', 'filter']),
      ...diffChanges(presentStream(row).config, presentStream(updated!).config, ['url', 'hasSecret', 'host', 'port', 'protocol']),
    };
    if (Object.keys(changes).length || body.resetCursor) {
      await audit(ctx, req, 'update', 'audit_stream', row.id, { name: updated!.name, changes, ...(body.resetCursor ? { resetCursor: body.resetCursor } : {}) });
    }
    const [out] = await presentStreams(ctx, [updated!]);
    return out;
  });

  app.delete('/audit/streams/:id', canManage, async (req, reply) => {
    const [row] = await ctx.db.delete(auditStreams).where(eq(auditStreams.id, pid(req))).returning();
    if (!row) throw notFound('Audit stream');
    await audit(ctx, req, 'delete', 'audit_stream', row.id, { name: row.name, kind: row.kind });
    return reply.code(204).send();
  });

  /** Sends one sample event right away (does not move the cursor). */
  app.post('/audit/streams/:id/test', canManage, async (req) => {
    const row = await loadStream(ctx, pid(req));
    const now = new Date();
    const sample: AuditRow = {
      id: 0,
      userId: req.user!.id,
      action: 'test',
      entityType: 'audit_stream',
      entityId: row.id,
      meta: { message: `Test event from Opsvorn for "${row.name}"` },
      createdAt: now,
      ip: req.ip ?? null,
      userAgent: null,
      via: req.user!.via,
      userName: req.user!.name,
      userEmail: req.user!.email,
    };
    const started = Date.now();
    try {
      await sendToStream(ctx, row, [auditEvent(sample)]);
      return { ok: true, ms: Date.now() - started };
    } catch (err) {
      return { ok: false, ms: Date.now() - started, error: errorMessage(err) };
    }
  });

  // ------------------------------------------------------------------ retention

  app.get('/audit/settings', canRead, async () => ({ settings: await loadAuditSettings(ctx.db), maxRetentionDays: MAX_AUDIT_RETENTION_DAYS, stats: await auditStats(ctx) }));

  app.put('/audit/settings', canManage, async (req) => {
    const body = parse(z.object({ retentionDays: z.number().int().min(7).max(MAX_AUDIT_RETENTION_DAYS) }), req.body);
    const before = await loadAuditSettings(ctx.db);
    await saveAuditSettings(ctx.db, body);
    if (before.retentionDays !== body.retentionDays) await audit(ctx, req, 'update', 'audit_settings', null, { changes: { retentionDays: [before.retentionDays, body.retentionDays] } });
    return { settings: body, maxRetentionDays: MAX_AUDIT_RETENTION_DAYS, stats: await auditStats(ctx) };
  });
};
