// Routes a drain delivery to its platform handler, stores what it produced (logs, derived
// metrics, change events) and records the delivery on the drain.
import type { Ctx } from '../../../engine/context';
import { errorMessage, HttpError } from '../../../lib/util';
import type { DrainChange, DrainPlatform } from '../../../shared/drains';
import { type ChangeEventInput, recordChangeEvents } from '../../intake/changes';
import { parseTagList } from '../../intake/common';
import { deliver, StoreUnavailableError } from '../../intake/deliver';
import { handleCloudflare } from './cloudflare';
import { type DrainInput, DrainError, type DrainOutput } from './common';
import { handleHerokuLogs, handleHerokuWebhook } from './heroku';
import { handleNetlifyLogs, handleNetlifyWebhook } from './netlify';
import { recordDrainActivity, type ResolvedDrain } from './store';
import { handleVercelLogs, handleVercelWebhook } from './vercel';

export type DrainHandler = (input: DrainInput) => DrainOutput;

const DATASET_RE = /^[a-z0-9_]{1,64}$/;

/** The handler for a platform and URL kind segment (null when the kind is not supported). */
export function drainHandler(platform: DrainPlatform, kind: string | null): DrainHandler | null {
  const logs = kind === null || kind === 'logs';
  switch (platform) {
    case 'heroku':
      return logs ? handleHerokuLogs : kind === 'webhook' ? handleHerokuWebhook : null;
    case 'vercel':
      return logs ? handleVercelLogs : kind === 'webhook' ? handleVercelWebhook : null;
    case 'netlify':
      return logs ? handleNetlifyLogs : kind === 'webhook' ? handleNetlifyWebhook : null;
    case 'cloudflare':
      return kind === null || DATASET_RE.test(kind) ? handleCloudflare : null;
    default:
      return null;
  }
}

/** Applies `?service=`, `?env=` and `?tags=k:v,…` from the drain URL over the drain's settings. */
export function withUrlOverrides(drain: ResolvedDrain, query: Record<string, string | undefined>): ResolvedDrain {
  const service = query.service?.trim().slice(0, 100);
  const env = query.env?.trim().slice(0, 100);
  const tags = query.tags ? parseTagList(query.tags) : null;
  if (!service && !env && !tags) return drain;
  const extra: Record<string, string> = {};
  if (tags) for (const [k, v] of Object.entries(tags)) if (k.length <= 100 && k !== '__proto__') extra[k] = v.slice(0, 200);
  return {
    ...drain,
    config: { ...drain.config, service: service || drain.config.service, env: env || drain.config.env, tags: { ...drain.config.tags, ...extra } },
  };
}

function changeSummary(e: ChangeEventInput): DrainChange {
  return {
    at: new Date(e.timestamp).toISOString(),
    kind: e.kind,
    title: e.title.slice(0, 300),
    service: e.service ?? null,
    env: e.env ?? null,
    version: e.version ?? null,
    url: e.url ?? null,
    alertType: e.alertType ?? null,
    key: e.dedupKey ?? null,
  };
}

export interface DrainDeliveryResult {
  status: 'ok';
  logs: number;
  metrics: number;
  changes: number;
  rejected: number;
  errors?: string[];
  note?: string;
}

/**
 * Runs a delivery: verifies and parses it with the platform handler, then stores the records.
 * Refusals (DrainError) and storage failures are recorded on the drain and rethrown.
 */
export async function processDrainDelivery(ctx: Ctx, input: DrainInput, handler: DrainHandler, bytes: number): Promise<DrainDeliveryResult> {
  const { drain } = input;
  const kind = input.kind ?? 'logs';
  const fail = (status: number, error: string) =>
    recordDrainActivity(ctx, drain, { kind, status, logs: 0, metrics: 0, changes: 0, rejected: 0, bytes, error }, input.now);
  if (drain.secretError) {
    fail(500, drain.secretError);
    throw new DrainError(500, drain.secretError, 'secrets_unavailable');
  }
  let out: DrainOutput;
  try {
    out = handler(input);
  } catch (err) {
    if (err instanceof HttpError) {
      fail(err.statusCode, err.message);
      throw err;
    }
    const message = `Could not read the delivery: ${errorMessage(err)}`;
    fail(400, message);
    throw new DrainError(400, message, 'invalid_payload');
  }
  const errors = [...out.errors];
  let logs = 0;
  let metrics = 0;
  let rejected = 0;
  try {
    if (out.logs.length || out.invalid) {
      const d = await deliver(ctx, 'logs', drain.platform, { records: out.logs, invalid: out.invalid, errors: out.errors }, bytes);
      logs = d.accepted;
      rejected += d.rejected;
      for (const e of d.errors) if (errors.length < 5 && !errors.includes(e)) errors.push(e);
    }
    if (out.metrics.length) {
      const d = await deliver(ctx, 'metrics', drain.platform, { records: out.metrics, invalid: 0, errors: [] }, 0);
      metrics = d.accepted;
    }
  } catch (err) {
    const status = err instanceof HttpError ? err.statusCode : 503;
    fail(status, errorMessage(err));
    throw err instanceof HttpError ? err : new StoreUnavailableError('logs');
  }
  out.commit?.();
  let changes = 0;
  if (out.changes.length) {
    try {
      changes = await recordChangeEvents(ctx, out.changes);
    } catch (err) {
      ctx.log.warn(`drains: storing ${out.changes.length} change events from ${drain.platform} failed: ${errorMessage(err)}`);
      if (!out.logs.length && !out.metrics.length) {
        fail(503, 'Change events could not be stored; retry later');
        throw new HttpError(503, 'Change events could not be stored; retry later');
      }
      errors.push('change events could not be stored');
    }
  }
  recordDrainActivity(
    ctx,
    drain,
    {
      kind,
      status: 200,
      logs,
      metrics,
      changes: out.changes.length,
      rejected,
      bytes,
      recentChanges: out.changes.map(changeSummary),
    },
    input.now,
  );
  return {
    status: 'ok',
    logs,
    metrics,
    changes,
    rejected,
    ...(errors.length ? { errors: errors.slice(0, 5) } : {}),
    ...(out.note ? { note: out.note } : {}),
  };
}
