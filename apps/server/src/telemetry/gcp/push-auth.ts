// Ingest-key lookup for the cloud push endpoints (Pub/Sub push, the Event Hubs forwarder, Event
// Grid webhooks). Those requests may carry a bearer JWT minted by the cloud in Authorization (a
// Google OIDC token on Pub/Sub push, an Entra ID token on Event Grid), which the standard lookup
// would read as the key: such tokens are skipped, so the key comes from a key header or from the
// URL (?api_key=, the only place a Pub/Sub push subscription can carry it). Also error helpers
// shared by the push scopes of both clouds.
import type { FastifyError, FastifyRequest } from 'fastify';
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import type { IntakeLimits } from '../intake/body';
import { type ChangeEventInput, recordChangeEvents } from '../intake/changes';
import { extractKeyFrom, type HeaderBag } from '../intake/keys';
import { bearerJwt } from './oidc';

export const PUSH_KEY_MESSAGE =
  'Missing ingest key: add ?api_key=<ingest key> to the push endpoint URL (or send it in the X-Opsvorn-Key or DD-API-KEY header)';

export function cloudPushKey(req: Pick<FastifyRequest, 'headers' | 'query'>): string | null {
  const headers: HeaderBag = req.headers;
  if (typeof headers.authorization === 'string' && bearerJwt(headers.authorization)) {
    const { authorization: _jwt, ...rest } = headers;
    return extractKeyFrom(rest, req.query);
  }
  return extractKeyFrom(headers, req.query);
}

/** The status and client-safe message of an error in a push scope. */
export function pushError(ctx: Ctx, err: FastifyError, req: FastifyRequest, limits: IntakeLimits): { status: number; message: string } {
  const status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
  if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return { status, message: `Request body exceeds ${Math.round(limits.maxBodyBytes / 1048576)} MB` };
  if (status >= 500 && !(err instanceof HttpError)) {
    // The URL carries the ingest key: log the route pattern only.
    ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'cloud push'} failed: ${errorMessage(err)}`, err);
    return { status, message: 'Internal server error' };
  }
  return { status, message: err.message };
}

/**
 * Stores change events. A storage failure becomes a 503 so the sender retries the whole request
 * (change events are deduplicated by key, so storing them before the logs keeps retries clean).
 */
export async function storeChanges(ctx: Ctx, source: string, events: ChangeEventInput[]): Promise<number> {
  if (!events.length) return 0;
  try {
    return await recordChangeEvents(ctx, events);
  } catch (err) {
    ctx.log.error(`${source}: storing ${events.length} change events failed: ${errorMessage(err)}`);
    throw new HttpError(503, 'Change events are temporarily unavailable; retry later');
  }
}

/** An error message as a header value (printable ASCII, one line, bounded). */
export const headerText = (s: string) => s.replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, 300);
