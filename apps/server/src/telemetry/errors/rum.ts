// RUM feeds the unified inbox: each browser error becomes an error event (source "rum") with the
// session, view, user and browser context, linked back to the RUM issue through `sourceRef`.
import type { Ctx } from '../../engine/context';
import type { UserAgentInfo } from '../rum/ua';
import { ingestErrorEvents } from './ingest';
import type { ErrorEventInput } from './types';
import { sha1 } from './util';

export interface RumErrorOccurrence {
  t: number;
  sessionId: string;
  viewId: string;
  url: string;
  route: string | null;
  type: string;
  message: string;
  stack: string | null;
  source: string;
  handling: 'handled' | 'unhandled' | null;
  fingerprint: string;
  culprit: string | null;
  traceId: string | null;
  spanId: string | null;
  resource: { method?: string; url: string; status?: number } | null;
  attributes: Record<string, unknown> | null;
}

export interface RumBatchMeta {
  appId: string;
  service: string;
  env: string;
  version: string | null;
  user: { id?: string; name?: string; email?: string } | null;
  ua: UserAgentInfo;
  country: string | null;
  synthetic: boolean;
}

function statusClass(status: number | undefined): string {
  if (status === undefined || !Number.isFinite(status)) return '';
  return status === 0 ? ' 0' : ` ${Math.floor(status / 100)}xx`;
}

export function rumErrorEvent(meta: RumBatchMeta, o: RumErrorOccurrence): ErrorEventInput {
  const tags: Record<string, unknown> = { 'rum.source': o.source, 'view.id': o.viewId };
  if (o.route) tags.route = o.route;
  if (o.handling) tags.handling = o.handling;
  if (meta.ua.browser) tags.browser = meta.ua.browserVersion ? `${meta.ua.browser} ${meta.ua.browserVersion.split('.')[0]}` : meta.ua.browser;
  if (meta.ua.os) tags.os = meta.ua.os;
  if (meta.ua.device) tags.device = meta.ua.device;
  if (meta.country) tags.country = meta.country;
  if (o.resource?.status !== undefined) tags['http.status_code'] = o.resource.status;
  const u = meta.user;
  const network = o.source === 'network' && !!o.resource;
  return {
    eventId: `rum-${sha1([meta.appId, o.fingerprint, o.sessionId, o.viewId, o.t, o.message].join('\n')).slice(0, 32)}`,
    ts: o.t,
    source: 'rum',
    service: meta.service,
    env: meta.env,
    release: meta.version,
    platform: 'browser',
    level: o.source === 'console' ? 'warning' : 'error',
    errorType: o.type,
    message: o.message,
    stack: o.stack,
    handled: o.handling ? o.handling === 'handled' : null,
    user: u && (u.id || u.email || u.name) ? { id: u.id, email: u.email, username: u.name } : null,
    sessionId: o.sessionId,
    traceId: o.traceId,
    spanId: o.spanId,
    url: o.url,
    resource: network && o.culprit ? `${o.culprit}${statusClass(o.resource?.status)}` : null,
    request: o.resource ? { method: o.resource.method ?? 'GET', url: o.resource.url } : null,
    tags,
    context: o.attributes ? { attributes: o.attributes } : null,
    sourceRef: `${meta.appId}:${o.fingerprint}`,
    culprit: o.culprit,
  };
}

/** Called by RUM ingestion (best effort: never fails the batch). Synthetic sessions are skipped. */
export async function recordRumErrors(ctx: Pick<Ctx, 'db'> & Partial<Pick<Ctx, 'log'>>, meta: RumBatchMeta, events: RumErrorOccurrence[]): Promise<void> {
  if (meta.synthetic || !events.length) return;
  try {
    await ingestErrorEvents(ctx, events.map((o) => rumErrorEvent(meta, o)), { source: 'rum' });
  } catch (err) {
    ctx.log?.warn('error tracking: recording RUM errors failed', { err: err instanceof Error ? err.message : String(err) });
  }
}
