// Audit trail: recording with request context, the explorer query (filters, facets, export),
// streaming to webhooks and syslog collectors, and retention.
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import type { FastifyRequest } from 'fastify';
import { and, asc, desc, eq, gt, gte, ilike, inArray, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { DB } from '../db/client';
import { auditLog, auditStreams, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { unseal } from '../auth/seal';
import { loadAuditSettings } from './settings';

export interface AuditEntry {
  userId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | number | null;
  meta?: Record<string, unknown> | null;
  ip?: string | null;
  userAgent?: string | null;
  via?: string | null;
}

export const requestContext = (req: FastifyRequest) => ({
  ip: req.ip ?? null,
  userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null,
});

export async function recordAudit(db: DB, e: AuditEntry): Promise<void> {
  await db.insert(auditLog).values({
    userId: e.userId ?? null,
    action: e.action,
    entityType: e.entityType,
    entityId: e.entityId === undefined || e.entityId === null ? null : String(e.entityId),
    meta: e.meta ?? null,
    ip: e.ip ?? null,
    userAgent: e.userAgent ?? null,
    via: e.via ?? null,
  });
}

const MASK = '••••••••';

/** `{field: [before, after]}` for the fields that changed; secret fields only say that they changed. */
export function diffChanges(before: Record<string, unknown>, after: Record<string, unknown>, fields: string[], secret: string[] = []): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  for (const f of fields) {
    if (!(f in after)) continue;
    const a = before[f] ?? null;
    const b = after[f] ?? null;
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    out[f] = secret.includes(f) ? [a === null ? null : MASK, b === null ? null : MASK] : [a, b];
  }
  return out;
}

// ------------------------------------------------------------------ explorer

export interface AuditFilter {
  before?: number;
  actor?: string;
  action?: string[];
  entityType?: string[];
  entityId?: string;
  via?: string[];
  q?: string;
  from?: Date;
  to?: Date;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export function auditConditions(f: AuditFilter): SQL[] {
  const conds: SQL[] = [];
  if (f.before) conds.push(lt(auditLog.id, f.before));
  if (f.actor === 'system') conds.push(isNull(auditLog.userId));
  else if (f.actor) conds.push(eq(auditLog.userId, f.actor));
  if (f.action?.length) conds.push(inArray(auditLog.action, f.action));
  if (f.entityType?.length) conds.push(inArray(auditLog.entityType, f.entityType));
  if (f.entityId) conds.push(eq(auditLog.entityId, f.entityId));
  if (f.via?.length) {
    const named = f.via.filter((v) => v !== 'system');
    const parts: SQL[] = [];
    if (named.length) parts.push(inArray(auditLog.via, named));
    if (f.via.includes('system')) parts.push(isNull(auditLog.via));
    conds.push(parts.length === 1 ? parts[0]! : or(...parts)!);
  }
  if (f.from) conds.push(gte(auditLog.createdAt, f.from));
  if (f.to) conds.push(lte(auditLog.createdAt, f.to));
  if (f.q?.trim()) {
    const like = `%${escapeLike(f.q.trim())}%`;
    conds.push(
      or(
        ilike(auditLog.action, like),
        ilike(auditLog.entityType, like),
        ilike(auditLog.entityId, like),
        ilike(auditLog.ip, like),
        ilike(users.name, like),
        ilike(users.email, like),
        sql`${auditLog.meta}::text ilike ${like}`,
      )!,
    );
  }
  return conds;
}

export type AuditRow = typeof auditLog.$inferSelect & { userName: string | null; userEmail: string | null };

export async function queryAudit(db: DB, f: AuditFilter, limit: number): Promise<AuditRow[]> {
  const conds = auditConditions(f);
  const list = await db
    .select({ entry: auditLog, userName: users.name, userEmail: users.email })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.userId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(auditLog.id))
    .limit(limit);
  return list.map((r) => ({ ...r.entry, userName: r.userName, userEmail: r.userEmail }));
}

export async function auditFacets(db: DB, f: AuditFilter) {
  const conds = auditConditions({ from: f.from, to: f.to });
  const where = conds.length ? and(...conds) : undefined;
  const count = sql<number>`count(*)::int`;
  const [actions, entityTypes, actors, via] = await Promise.all([
    db.select({ value: auditLog.action, count }).from(auditLog).where(where).groupBy(auditLog.action).orderBy(desc(count)).limit(100),
    db.select({ value: auditLog.entityType, count }).from(auditLog).where(where).groupBy(auditLog.entityType).orderBy(desc(count)).limit(100),
    db
      .select({ id: auditLog.userId, name: users.name, email: users.email, count })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.userId))
      .where(where)
      .groupBy(auditLog.userId, users.name, users.email)
      .orderBy(desc(count))
      .limit(100),
    db.select({ value: auditLog.via, count }).from(auditLog).where(where).groupBy(auditLog.via).orderBy(desc(count)),
  ]);
  return {
    actions,
    entityTypes,
    actors: actors.map((a) => ({ id: a.id ?? 'system', name: a.id ? (a.name ?? 'Deleted member') : 'Opsvorn (system)', email: a.email, count: a.count })),
    via: via.map((v) => ({ value: v.value ?? 'system', count: v.count })),
  };
}

/** Spreadsheet-safe CSV cell (formula prefixes are neutralized). */
function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function auditCsv(rows: AuditRow[]): string {
  const head = ['id', 'time', 'actor', 'actor_email', 'via', 'ip', 'action', 'entity_type', 'entity_id', 'user_agent', 'meta'];
  const lines = rows.map((r) =>
    [r.id, r.createdAt.toISOString(), r.userName ?? (r.userId ? 'Deleted member' : 'Opsvorn (system)'), r.userEmail, r.via, r.ip, r.action, r.entityType, r.entityId, r.userAgent, r.meta]
      .map(csvCell)
      .join(','),
  );
  return `${head.join(',')}\n${lines.join('\n')}${lines.length ? '\n' : ''}`;
}

/** The event shape sent to streams and JSON exports. */
export function auditEvent(r: AuditRow) {
  return {
    id: r.id,
    time: r.createdAt.toISOString(),
    action: r.action,
    entityType: r.entityType,
    entityId: r.entityId,
    actor: r.userId ? { id: r.userId, name: r.userName, email: r.userEmail } : null,
    via: r.via ?? 'system',
    ip: r.ip,
    userAgent: r.userAgent,
    meta: r.meta,
  };
}

// ------------------------------------------------------------------ streaming

export type AuditStreamRow = typeof auditStreams.$inferSelect;

export interface WebhookStreamConfig {
  url: string;
  /** Sealed signing secret. */
  secret?: string;
}

export interface SyslogStreamConfig {
  host: string;
  port: number;
  protocol: 'udp' | 'tcp' | 'tls';
}

const BATCH = 200;
const MAX_BACKOFF_MS = 10 * 60_000;

export function streamMatches(filter: AuditStreamRow['filter'], r: Pick<AuditRow, 'action' | 'entityType'>): boolean {
  if (filter.actions?.length && !filter.actions.includes(r.action)) return false;
  if (filter.entityTypes?.length && !filter.entityTypes.includes(r.entityType)) return false;
  return true;
}

/** `x-opsvorn-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. */
export function signWebhook(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  const mac = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${mac}`;
}

async function sendWebhook(ctx: Ctx, cfg: WebhookStreamConfig, events: unknown[]): Promise<void> {
  const body = JSON.stringify({ source: 'opsvorn', type: 'audit', events });
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'Opsvorn-Audit-Stream/1' };
  const secret = cfg.secret ? unseal(ctx.secret, 'audit-stream', cfg.secret) : null;
  if (secret) headers['x-opsvorn-signature'] = signWebhook(secret, body);
  const res = await fetch(cfg.url, { method: 'POST', headers: headers, body, signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(cfg.url).host}`);
  await res.body?.cancel().catch(() => undefined);
}

const SYSLOG_PRI = 13 * 8 + 5; // facility "log audit", severity notice

/** RFC 5424 message with the JSON event as MSG. */
export function syslogLine(event: ReturnType<typeof auditEvent>, hostname: string): string {
  const msgId = event.action.replace(/[^\x21-\x7e]/g, '_').slice(0, 32) || '-';
  const host = hostname.replace(/[^\x21-\x7e]/g, '').slice(0, 255) || '-';
  return `<${SYSLOG_PRI}>1 ${event.time} ${host} opsvorn - ${msgId} - ${JSON.stringify(event)}`;
}

function sendSyslog(cfg: SyslogStreamConfig, lines: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error('Timed out talking to the syslog collector')), 10_000);
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const fail = (err: Error) => {
      finish(err);
      cleanup();
    };
    let cleanup = () => {};
    if (cfg.protocol === 'udp') {
      const socket = dgram.createSocket(net.isIPv6(cfg.host) ? 'udp6' : 'udp4');
      cleanup = () => socket.close();
      socket.on('error', fail);
      let i = 0;
      const next = () => {
        if (i >= lines.length) {
          finish();
          cleanup();
          return;
        }
        socket.send(Buffer.from(lines[i++]!), cfg.port, cfg.host, (err) => (err ? fail(err) : next()));
      };
      next();
      return;
    }
    // TCP and TLS use octet-counting framing (RFC 6587).
    const payload = lines.map((l) => `${Buffer.byteLength(l)} ${l}`).join('');
    const socket =
      cfg.protocol === 'tls'
        ? tls.connect({ host: cfg.host, port: cfg.port, servername: net.isIP(cfg.host) ? undefined : cfg.host })
        : net.connect({ host: cfg.host, port: cfg.port });
    cleanup = () => socket.destroy();
    socket.on('error', fail);
    socket.once(cfg.protocol === 'tls' ? 'secureConnect' : 'connect', () => {
      socket.end(payload, () => finish());
    });
  });
}

function hostnameOf(ctx: Ctx): string {
  try {
    return new URL(ctx.config.baseUrl).hostname || os.hostname();
  } catch {
    return os.hostname();
  }
}

/** Sends events to one stream (also used by the "send test event" button). */
export async function sendToStream(ctx: Ctx, stream: Pick<AuditStreamRow, 'kind' | 'config'>, events: Array<ReturnType<typeof auditEvent>>): Promise<void> {
  if (stream.kind === 'webhook') return sendWebhook(ctx, stream.config as unknown as WebhookStreamConfig, events);
  if (stream.kind === 'syslog') {
    const host = hostnameOf(ctx);
    return sendSyslog(stream.config as unknown as SyslogStreamConfig, events.map((e) => syslogLine(e, host)));
  }
  throw new Error(`Unknown stream kind "${stream.kind}"`);
}

export async function latestAuditId(db: DB): Promise<number> {
  const [row] = await db.select({ id: sql<number>`coalesce(max(${auditLog.id}), 0)` }).from(auditLog);
  return Number(row?.id ?? 0);
}

/** Delivers the next batch of every enabled stream that is due; failures back off exponentially. */
export async function deliverAuditStreams(ctx: Ctx): Promise<void> {
  const now = new Date();
  const due = await ctx.db
    .select()
    .from(auditStreams)
    .where(and(eq(auditStreams.enabled, true), or(isNull(auditStreams.nextAttemptAt), lte(auditStreams.nextAttemptAt, now))));
  for (const stream of due) await deliverStream(ctx, stream);
}

async function deliverStream(ctx: Ctx, stream: AuditStreamRow): Promise<void> {
  const batch = await ctx.db
    .select({ entry: auditLog, userName: users.name, userEmail: users.email })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.userId))
    .where(gt(auditLog.id, stream.cursor))
    .orderBy(asc(auditLog.id))
    .limit(BATCH);
  if (!batch.length) return;
  const rows: AuditRow[] = batch.map((r) => ({ ...r.entry, userName: r.userName, userEmail: r.userEmail }));
  const matching = rows.filter((r) => streamMatches(stream.filter, r));
  const cursor = rows[rows.length - 1]!.id;
  try {
    if (matching.length) await sendToStream(ctx, stream, matching.map(auditEvent));
    await ctx.db
      .update(auditStreams)
      .set({
        cursor,
        deliveredCount: sql`${auditStreams.deliveredCount} + ${matching.length}`,
        failures: 0,
        nextAttemptAt: null,
        lastError: null,
        ...(matching.length ? { lastDeliveredAt: new Date() } : {}),
      })
      .where(eq(auditStreams.id, stream.id));
  } catch (err) {
    const failures = stream.failures + 1;
    const delay = Math.min(2 ** failures * 5_000, MAX_BACKOFF_MS);
    await ctx.db
      .update(auditStreams)
      .set({ failures, lastError: errorMessage(err).slice(0, 500), lastErrorAt: new Date(), nextAttemptAt: new Date(Date.now() + delay) })
      .where(eq(auditStreams.id, stream.id));
    ctx.log.warn(`Audit stream "${stream.name}" failed`, { error: errorMessage(err), retryInS: delay / 1000 });
  }
}

/** Deletes audit events older than the configured retention. */
export async function pruneAudit(ctx: Ctx): Promise<number> {
  const { retentionDays } = await loadAuditSettings(ctx.db);
  const removed = await ctx.db
    .delete(auditLog)
    .where(lt(auditLog.createdAt, new Date(Date.now() - retentionDays * 86_400_000)))
    .returning({ id: auditLog.id });
  return removed.length;
}
