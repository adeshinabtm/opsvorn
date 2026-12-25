// Mirrors the Opsvorn audit log into logs (source:opsvorn-audit) so detection rules cover Opsvorn itself.
import { and, asc, eq, gt, gte, sql } from 'drizzle-orm';
import { auditLog, users } from '../../db/schema';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { SELF_SERVICE } from '../../shared/apm';
import type { SiemForwarderStatus } from '../../shared/siem';
import type { LogInput } from '../../telemetry/types';
import { writeLogs } from '../../telemetry/logs/store';
import { getSiemSettings } from './settings';

const KEY = 'siem.audit';
const BATCH = 500;
const MAX_BATCHES = 10;
/** The first run forwards the last week of audit entries. */
const FIRST_RUN_DAYS = 7;

interface ForwarderState {
  /** Last forwarded audit_log id (-1: never ran). */
  cursor: number;
  forwarded: number;
  lastRunAt: string | null;
  lastError: string | null;
}

const INITIAL: ForwarderState = { cursor: -1, forwarded: 0, lastRunAt: null, lastError: null };

export async function forwarderStatus(ctx: Ctx): Promise<SiemForwarderStatus> {
  const [state, settings] = await Promise.all([getSetting<ForwarderState>(ctx.db, KEY, INITIAL), getSiemSettings(ctx)]);
  return { enabled: settings.auditForwarder, cursor: Math.max(0, state.cursor), forwarded: state.forwarded, lastRunAt: state.lastRunAt, lastError: state.lastError };
}

type AuditRow = {
  id: number;
  action: string;
  entityType: string;
  entityId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: Date;
  userId: string | null;
  userEmail: string | null;
  userName: string | null;
  ip?: string | null;
  userAgent?: string | null;
  via?: string | null;
};

/** `create` on `user` is the event `user.create`; actions that already have a dot are kept. */
export function auditEventName(action: string, entityType: string): string {
  return action.includes('.') ? action : `${entityType}.${action}`;
}

const FAILURE = /(fail|denied|reject|invalid|locked)/i;

export function auditToLog(r: AuditRow): LogInput {
  const name = auditEventName(r.action, r.entityType);
  const meta = r.meta ?? {};
  const failed = FAILURE.test(r.action) || meta.outcome === 'failure';
  const ip = r.ip ?? (typeof meta.ip === 'string' ? meta.ip : null);
  const userAgent = r.userAgent ?? (typeof meta.userAgent === 'string' ? meta.userAgent : null);
  const who = r.userEmail ?? (typeof meta.email === 'string' ? meta.email : null) ?? 'system';
  const attributes: Record<string, unknown> = {
    evt: { name, category: r.entityType, outcome: failed ? 'failure' : 'success' },
    opsvorn: { audit_id: r.id, action: r.action, entity_type: r.entityType, entity_id: r.entityId, meta, ...(r.via ? { via: r.via } : {}) },
  };
  if (r.userId) attributes.usr = { id: r.userId, email: r.userEmail, name: r.userName };
  else if (typeof meta.email === 'string') attributes.usr = { email: meta.email };
  if (ip) attributes.network = { client: { ip } };
  if (userAgent) attributes.http = { useragent: userAgent };
  return {
    timestamp: r.createdAt.getTime(),
    status: failed ? 'warn' : 'info',
    message: `${who} ${name}${r.entityId ? ` ${r.entityId}` : ''}`,
    service: SELF_SERVICE,
    source: 'opsvorn-audit',
    attributes,
    tags: {},
  };
}

async function startCursor(ctx: Ctx): Promise<number> {
  const since = new Date(Date.now() - FIRST_RUN_DAYS * 86_400_000);
  const [row] = await ctx.db
    .select({ first: sql<number | null>`min(${auditLog.id})`, last: sql<number | null>`(select max(id) from audit_log)` })
    .from(auditLog)
    .where(gte(auditLog.createdAt, since));
  if (row?.first !== null && row?.first !== undefined) return Number(row.first) - 1;
  return Number(row?.last ?? 0);
}

/** Forwards new audit entries (up to 5000 per call). */
export async function forwardAuditLog(ctx: Ctx, opts: { force?: boolean } = {}): Promise<{ forwarded: number }> {
  const settings = await getSiemSettings(ctx);
  if (!settings.auditForwarder && !opts.force) return { forwarded: 0 };
  return ctx.mutex.run('siem:audit-forwarder', async () => {
    const state = await getSetting<ForwarderState>(ctx.db, KEY, INITIAL);
    let cursor = state.cursor < 0 ? await startCursor(ctx) : state.cursor;
    let forwarded = 0;
    let lastError: string | null = null;
    try {
      for (let i = 0; i < MAX_BATCHES; i++) {
        const batch: AuditRow[] = await ctx.db
          .select({
            id: auditLog.id,
            action: auditLog.action,
            entityType: auditLog.entityType,
            entityId: auditLog.entityId,
            meta: auditLog.meta,
            createdAt: auditLog.createdAt,
            userId: auditLog.userId,
            userEmail: users.email,
            userName: users.name,
            ip: auditLog.ip,
            userAgent: auditLog.userAgent,
            via: auditLog.via,
          })
          .from(auditLog)
          .leftJoin(users, eq(users.id, auditLog.userId))
          .where(and(gt(auditLog.id, cursor)))
          .orderBy(asc(auditLog.id))
          .limit(BATCH);
        if (!batch.length) break;
        const res = await writeLogs(ctx, batch.map(auditToLog));
        if (res.rejected) lastError = `${res.rejected} audit entries were rejected${res.errors?.[0] ? `: ${res.errors[0]}` : ''}`;
        cursor = batch[batch.length - 1]!.id;
        forwarded += batch.length;
        if (batch.length < BATCH) break;
      }
    } catch (err) {
      lastError = errorMessage(err);
      ctx.log.warn(`siem: audit forwarder failed: ${lastError}`);
    }
    await setSetting(ctx.db, KEY, { cursor, forwarded: state.forwarded + forwarded, lastRunAt: new Date().toISOString(), lastError } satisfies ForwarderState);
    return { forwarded };
  });
}
