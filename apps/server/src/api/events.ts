import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import { CHANGE_EVENT_KINDS, EVENT_ALERT_TYPES, type ChangeEventInput, type EventAlertType } from '../shared/insights';
import { decodeBody, intakeLimits, isJsonType, mediaType, parseJsonBody, registerRawBodies, unsupportedType } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import { deleteChangeEvent, eventFromInput, getChangeEvent, insightSettings, listChangeEvents, toDatadogEvent, writeChangeEvent } from '../telemetry/insights/events';
import { audit, parse, pid, type Routes } from './helpers';

const DAY = 86_400_000;
const zMs = z.coerce.number().finite().nonnegative();
const optText = (max: number) => z.string().max(max).optional();

/** Datadog Events API v1 body (lenient about extra fields and unknown alert types). */
const eventBody = z.object({
  title: z.string().trim().min(1, 'title is required').max(2000),
  text: z.string().max(100_000).optional(),
  date_happened: z.number().finite().optional(),
  priority: z
    .enum(['normal', 'low'])
    .nullish()
    .transform((v) => v ?? undefined),
  host: optText(500).nullable().transform((v) => v ?? undefined),
  device_name: optText(500).nullable().transform((v) => v ?? undefined),
  tags: z.array(z.string().max(1000)).max(500).nullish().transform((v) => v ?? undefined),
  alert_type: z
    .string()
    .nullish()
    .transform((v): EventAlertType | undefined => (v && (EVENT_ALERT_TYPES as readonly string[]).includes(v) ? (v as EventAlertType) : v ? 'info' : undefined)),
  aggregation_key: optText(500).nullable().transform((v) => v ?? undefined),
  source_type_name: optText(200).nullable().transform((v) => v ?? undefined),
  related_event_id: z.union([z.number(), z.string().max(100)]).nullish().transform((v) => v ?? undefined),
  kind: z.enum(CHANGE_EVENT_KINDS).optional(),
  service: optText(200),
  env: optText(200),
  version: optText(200),
  url: z
    .string()
    .max(2000)
    .refine((v) => !v || /^https?:\/\//i.test(v), 'url must be an http(s) URL')
    .optional(),
  source: optText(100),
});

const kindList = z
  .string()
  .max(300)
  .optional()
  .transform((s, c) => {
    const out: Array<(typeof CHANGE_EVENT_KINDS)[number]> = [];
    for (const k of (s ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
      if (!(CHANGE_EVENT_KINDS as readonly string[]).includes(k)) {
        c.addIssue({ code: 'custom', message: `Unknown kind "${k}"` });
        return z.NEVER;
      }
      out.push(k as (typeof CHANGE_EVENT_KINDS)[number]);
    }
    return out;
  });

const listQuery = z.object({
  from: zMs.optional(),
  to: zMs.optional(),
  q: z.string().max(1000).optional(),
  kind: kindList,
  service: z.string().trim().max(200).optional(),
  env: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  cursor: z.string().max(200).optional(),
  // Datadog-style listing: epoch seconds, comma-separated "key:value" tags and sources.
  start: zMs.optional(),
  end: zMs.optional(),
  tags: z.string().max(1000).optional(),
  sources: z.string().max(500).optional(),
});

/**
 * Change events under /api/v1/events. POST is Datadog's Events API v1 (ingest key in DD-API-KEY …,
 * a user API token or a logged-in responder); reads are Opsvorn's API (Datadog-shaped when called
 * with Datadog's start/end parameters).
 */
export const eventRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const limits = intakeLimits();
  // Bodies arrive raw so gzip/deflate-encoded posts from Datadog clients are accepted too (this scope only).
  registerRawBodies(app, limits);

  app.post('/events', { bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
    const principal = await authenticateIntake(ctx, req);
    const mt = mediaType(req);
    if (mt && !isJsonType(mt) && mt !== 'text/plain' && mt !== 'application/x-www-form-urlencoded') throw unsupportedType(mt, 'application/json');
    const { buffer } = await decodeBody(req, limits);
    const body = parse(eventBody, parseJsonBody(buffer)) as ChangeEventInput;
    const settings = await insightSettings(ctx);
    const write = eventFromInput(body, {
      now: Date.now(),
      author: principal.kind === 'ingest_key' ? null : principal.name,
      viaSession: principal.kind === 'session',
      retentionDays: settings.eventsRetentionDays,
    });
    if (principal.kind === 'ingest_key') write.meta = { ...(write.meta ?? {}), ingestKey: principal.name };
    const event = await writeChangeEvent(ctx, write);
    if (!event) throw badRequest('Event was not stored');
    return reply.code(202).send({ status: 'ok', event: { ...toDatadogEvent(event, ctx.config.baseUrl), opsvorn: event } });
  });

  app.get('/events', viewer, async (req) => {
    const q = parse(listQuery, req.query);
    if (q.start !== undefined || q.end !== undefined) {
      // Datadog-compatible listing.
      const end = q.end !== undefined ? q.end * 1000 : Date.now();
      const start = q.start !== undefined ? q.start * 1000 : end - DAY;
      if (start >= end) throw badRequest('"start" must be before "end"');
      const terms = [
        ...(q.tags ?? '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        ...(q.sources ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => `source:${s}`),
      ];
      const list = await listChangeEvents(ctx, { from: start, to: end, q: terms.join(' ') || null, limit: q.limit ?? 1000 });
      return { status: 'ok', events: list.events.map((e) => toDatadogEvent(e, ctx.config.baseUrl)) };
    }
    const to = q.to || Date.now();
    const from = q.from || to - DAY;
    if (from >= to) throw badRequest('"from" must be before "to"');
    return listChangeEvents(ctx, {
      from: Math.max(from, to - 400 * DAY),
      to,
      q: q.q || null,
      kinds: q.kind,
      service: q.service || null,
      env: q.env || null,
      limit: q.limit,
      cursor: q.cursor || null,
    });
  });

  app.get('/events/:id', viewer, async (req) => {
    const event = await getChangeEvent(ctx, pid(req));
    if (!event) throw notFound('Event');
    return event;
  });

  app.delete('/events/:id', admin, async (req, reply) => {
    const id = pid(req);
    if (!(await deleteChangeEvent(ctx, id))) throw notFound('Event');
    await audit(ctx, req, 'event.delete', 'change_event', id);
    return reply.code(204).send();
  });
};
