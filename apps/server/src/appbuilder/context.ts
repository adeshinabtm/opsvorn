// What an app is opened with: the alert, incident or service it was launched from, and URL params.
// The server loads them itself (alerts need alerts.read, incidents follow incident visibility),
// so expressions and queries never trust objects the browser made up.
import { eq, sql } from 'drizzle-orm';
import { userCan, type AuthUser } from '../auth';
import { UUID_RE } from '../api/helpers';
import { alerts, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { loadVisible } from '../engine/incidents';
import { HttpError, notFound } from '../lib/util';
import type { AppRunContextInput } from '../shared/appbuilder';
import { BLOCKED_KEYS } from '../shared/appbuilder-expr';
import { alertPayload, incidentPayload } from '../workflows/triggers';
import type { LaunchTarget } from './store';

export interface AppContext {
  alertId: number | null;
  incidentId: string | null;
  serviceId: string | null;
  /** `context` in expressions. */
  value: {
    alert: Record<string, unknown> | null;
    incident: Record<string, unknown> | null;
    service: { id: string; name: string } | null;
    params: Record<string, string>;
  };
}

const PARAM_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const MAX_PARAMS = 30;
const MAX_PARAM_LENGTH = 2000;

/** URL params an app is opened with: short string values under plain names. */
export function cleanParams(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let n = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_PARAMS) break;
    if (!PARAM_KEY_RE.test(k) || BLOCKED_KEYS.has(k)) continue;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
    out[k] = String(v).slice(0, MAX_PARAM_LENGTH);
    n++;
  }
  return out;
}

const isMissing = (err: unknown) => err instanceof HttpError && err.statusCode === 404;

async function findService(ctx: Ctx, ref: string): Promise<{ id: string; name: string } | null> {
  const r = ref.trim();
  if (!r) return null;
  const [svc] = UUID_RE.test(r)
    ? await ctx.db.select({ id: services.id, name: services.name }).from(services).where(eq(services.id, r))
    : await ctx.db
        .select({ id: services.id, name: services.name })
        .from(services)
        .where(sql`lower(${services.name}) = ${r.toLowerCase()}`)
        .limit(1);
  return svc ?? null;
}

/** Loads the context; ids the member cannot see are dropped rather than failing the app. */
export async function loadAppContext(ctx: Ctx, user: AuthUser, input: AppRunContextInput | undefined): Promise<AppContext> {
  const out: AppContext = { alertId: null, incidentId: null, serviceId: null, value: { alert: null, incident: null, service: null, params: cleanParams(input?.params) } };
  if (input?.alertId && Number.isSafeInteger(input.alertId) && input.alertId > 0 && userCan(user, 'alerts.read')) {
    const payload = await alertPayload(ctx, input.alertId, 'app.open');
    const alert = payload?.alert as Record<string, unknown> | undefined;
    if (alert) {
      out.alertId = input.alertId;
      out.value.alert = { ...alert, service: payload!.service ?? null, monitor: payload!.monitor ?? null };
    }
  }
  if (input?.incidentId && typeof input.incidentId === 'string' && userCan(user, 'incidents.read')) {
    try {
      const row = await loadVisible(ctx, input.incidentId.slice(0, 100), { id: user.id, role: user.role });
      out.incidentId = row.id;
      out.value.incident = (await incidentPayload(ctx, row, 'app.open')).incident as Record<string, unknown>;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  }
  if (input?.service && typeof input.service === 'string') {
    const svc = await findService(ctx, input.service.slice(0, 200));
    if (svc) {
      out.serviceId = svc.id;
      out.value.service = svc;
    }
  }
  return out;
}

/** The alert or incident an "Open in app" menu is shown for. */
export async function launchTarget(ctx: Ctx, user: AuthUser, q: { alertId?: number; incidentId?: string }): Promise<LaunchTarget> {
  if (q.alertId) {
    if (!userCan(user, 'alerts.read')) throw notFound('Alert');
    const [a] = await ctx.db.select({ id: alerts.id, serviceId: alerts.serviceId, severity: alerts.severity }).from(alerts).where(eq(alerts.id, q.alertId));
    if (!a) throw notFound('Alert');
    return { kind: 'alert', serviceIds: a.serviceId ? [a.serviceId] : [], severity: a.severity, query: `alertId=${a.id}` };
  }
  if (q.incidentId) {
    if (!userCan(user, 'incidents.read')) throw notFound('Incident');
    const row = await loadVisible(ctx, q.incidentId, { id: user.id, role: user.role });
    return { kind: 'incident', serviceIds: row.serviceIds ?? [], severity: row.severity, query: `incidentId=${encodeURIComponent(row.id)}` };
  }
  throw new HttpError(400, 'Pass alertId or incidentId');
}
