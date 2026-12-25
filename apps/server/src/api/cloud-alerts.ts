// Cloud alert webhooks (Cloud Monitoring, Azure Monitor action groups) → Opsvorn alerts. Shared by
// api/gcp.ts and api/azure.ts; owned by the gcp-azure area.
import { eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import type { RateLimiter } from '../auth';
import { services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { HttpError } from '../lib/util';
import type { PushStats } from '../telemetry/gcp/stats';
import { applyIntegrationEvent, type IntegrationEvent, lookupIntegrationKey } from './integrations';

const MAX_EVENTS = 100;

/** A webhook body: parsed JSON, or a string body (unusual Content-Type) parsed as JSON. */
function jsonBody(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  if (!body.trim()) throw new HttpError(400, 'Empty request body');
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, 'The request body is not JSON');
  }
}

interface ParsedAlerts {
  schema: string;
  events: IntegrationEvent[];
  /** Set for a test notification: it is recorded for the Cloud page, and no alert is opened. */
  test?: string;
}

/** Handler of a cloud alert webhook: parse, apply each event to the key's service, record stats. */
export function alertWebhook(ctx: Ctx, limiter: RateLimiter, stats: PushStats, source: string, parse: (body: unknown) => ParsedAlerts) {
  return async (req: FastifyRequest) => {
    const key = await lookupIntegrationKey(ctx, limiter, (req.params as { token: string }).token);
    let parsed: ParsedAlerts;
    try {
      parsed = parse(jsonBody(req.body));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, (err as Error).message);
    }
    const [svc] = await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, key.serviceId));
    if (parsed.test) {
      stats.alert({ action: 'test', summary: parsed.test, severity: 'info', dedupKey: null, service: svc?.name ?? key.name });
      return { ok: true, schema: parsed.schema, processed: 0, results: [] };
    }
    const results = [];
    for (const ev of parsed.events.slice(0, MAX_EVENTS)) {
      results.push(await applyIntegrationEvent(ctx, key, source, ev));
      stats.alert({ action: ev.action, summary: ev.summary, severity: ev.severity ?? 'critical', dedupKey: ev.dedupKey ?? null, service: svc?.name ?? key.name });
    }
    return { ok: true, schema: parsed.schema, processed: results.length, results };
  };
}
