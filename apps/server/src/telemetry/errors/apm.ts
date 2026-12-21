// APM feeds the unified inbox: every error span that APM tracks as an issue becomes an error event
// (source "apm") grouped by the APM fingerprint, so the APM issue and the unified issue are the same
// group, and the span's trace is one click away.
import type { Ctx } from '../../engine/context';
import type { StoredSpanRow } from '../traces/store';
import { ingestErrorEvents } from './ingest';
import type { ErrorEventInput } from './types';

const TAG_ATTRIBUTES = ['http.method', 'http.request.method', 'http.route', 'http.status_code', 'rpc.system', 'rpc.method', 'db.system', 'messaging.system', 'peer.service', 'k8s.pod.name', 'cloud.region'];

const scalar = (v: unknown): v is string | number | boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

export function spanErrorEvent(r: StoredSpanRow, weight = 1): ErrorEventInput | null {
  const s = r.span;
  if (!s.error || !r.fingerprint) return null;
  const attr = { ...s.resourceAttributes, ...s.attributes };
  const tags: Record<string, unknown> = { 'span.kind': s.kind, 'span.name': s.name };
  if (s.host) tags.host = s.host;
  if (s.version) tags.version = s.version;
  if (s.httpStatus) tags['http.status_code'] = s.httpStatus;
  for (const k of TAG_ATTRIBUTES) if (scalar(attr[k]) && tags[k] === undefined) tags[k] = attr[k];
  const userId = [attr['enduser.id'], attr['user.id'], attr['usr.id']].find(scalar);
  const email = [attr['user.email'], attr['usr.email']].find(scalar);
  const url = [attr['url.full'], attr['http.url']].find((v) => typeof v === 'string') as string | undefined;
  return {
    eventId: `apm-${s.traceId}-${s.spanId}`,
    ts: Math.floor(s.startUs / 1000),
    source: 'apm',
    service: s.service,
    env: s.env,
    release: s.version,
    platform: s.language,
    level: 'error',
    errorType: s.error.type || 'Error',
    message: s.error.message,
    stack: s.error.stack,
    traceId: s.traceId,
    spanId: s.spanId,
    resource: s.resource,
    url: url ?? null,
    user: userId !== undefined || email !== undefined ? { id: userId !== undefined ? String(userId) : undefined, email: email !== undefined ? String(email) : undefined } : null,
    tags,
    sourceRef: r.fingerprint,
    groupKey: r.fingerprint,
    culprit: r.culprit,
    weight,
  };
}

/** Called by the span writer after its transaction (best effort: never fails the write). */
/** Each span counts with its own sampling weight (`weight` covers rows without one). */
export async function recordSpanErrors(ctx: Ctx, rows: StoredSpanRow[], weight = 1): Promise<void> {
  try {
    const events = rows.map((r) => spanErrorEvent(r, r.weight ?? weight)).filter((e): e is ErrorEventInput => !!e);
    if (events.length) await ingestErrorEvents(ctx, events, { source: 'apm' });
  } catch (err) {
    ctx.log?.warn('error tracking: recording span errors failed', { err: err instanceof Error ? err.message : String(err) });
  }
}
