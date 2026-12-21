// LLM Observability API under /api/v1/llm: overview, interaction/call search and facets, traces,
// sessions, prompt templates, models and prices, settings and custom evaluations.
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, conflict, HttpError, notFound } from '../lib/util';
import { LLM_CONTENT_BYTES_LIMITS, LLM_FLAGS, type LlmEvaluationInput, type LlmRangeRequest, type LlmSearchRequest } from '../shared/llm';
import { authenticateIntake } from '../telemetry/intake/keys';
import { MAX_EVALUATIONS_PER_REQUEST, submitEvaluations } from '../telemetry/llm/evaluations';
import { createPrice, deletePrice, listPrices, matchPrice, restoreDefaultPrices, updatePrice } from '../telemetry/llm/pricing';
import {
  getLlmSpan,
  getLlmTrace,
  getSession,
  listModels,
  listSessions,
  listTemplates,
  llmFacets,
  llmOverview,
  llmSetup,
  searchLlm,
} from '../telemetry/llm/queries';
import { getLlmSettings, saveLlmSettings } from '../telemetry/llm/settings';
import { audit, parse, pid, type Routes } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_RANGE = 400 * DAY;

const zMs = z.number().finite().nonnegative();
const zValues = z.array(z.string().trim().min(1).max(200)).max(50);
const zFilters = z
  .object({ mlApp: zValues.optional(), env: zValues.optional(), service: zValues.optional(), provider: zValues.optional(), model: zValues.optional() })
  .optional();

const zRange = z.object({
  from: zMs.optional(),
  to: zMs.optional(),
  query: z.string().max(4000).optional(),
  filters: zFilters,
});

const zSearch = zRange.extend({
  scope: z.enum(['interactions', 'calls', 'spans']).optional(),
  sort: z.object({ field: z.string().trim().min(1).max(50), dir: z.enum(['asc', 'desc']) }).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});

/** Resolves from/to: `to` defaults to now and `from` to a day earlier; too long ranges keep their end. */
function range<T extends z.infer<typeof zRange>>(body: T): T & { from: number; to: number } {
  const to = body.to || Date.now();
  let from = body.from || to - DAY;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > MAX_RANGE) from = to - MAX_RANGE;
  return { ...body, from, to };
}

/** Trace ids are 32 lowercase hex characters; 16-character (64-bit) ids are left-padded. */
function traceIdOf(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  if (/^[0-9a-f]{16}$/.test(v)) return v.padStart(32, '0');
  return /^[0-9a-f]{32}$/.test(v) ? v : null;
}

function traceIdParam(req: FastifyRequest): string {
  const id = traceIdOf(String((req.params as { traceId?: string }).traceId ?? ''));
  if (!id) throw badRequest('Invalid trace id (expected 32 hex characters)');
  return id;
}

function spanIdParam(req: FastifyRequest): string {
  const id = String((req.params as { spanId?: string }).spanId ?? '').toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(id)) throw badRequest('Invalid span id (expected 16 hex characters)');
  return id;
}

const zNullablePrice = z.number().finite().min(0).max(1_000_000).nullish();
const zPrice = z.object({
  provider: z.string().trim().max(100).nullish(),
  pattern: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((v) => !/[\u0000-\u001f]/.test(v), 'Pattern contains control characters'),
  priority: z.number().int().min(-1000).max(1000).optional(),
  inputPerMtok: z.number().finite().min(0).max(1_000_000),
  outputPerMtok: z.number().finite().min(0).max(1_000_000).optional(),
  cachedInputPerMtok: zNullablePrice,
  cacheWritePerMtok: zNullablePrice,
  notes: z.string().max(500).optional(),
});

const priceInput = (body: unknown) => {
  const p = parse(zPrice, body);
  return {
    provider: p.provider || null,
    pattern: p.pattern,
    priority: p.priority ?? 0,
    inputPerMtok: p.inputPerMtok,
    outputPerMtok: p.outputPerMtok ?? 0,
    cachedInputPerMtok: p.cachedInputPerMtok ?? null,
    cacheWritePerMtok: p.cacheWritePerMtok ?? null,
    notes: p.notes ?? '',
  };
};

const zSettings = z.object({
  captureContent: z.boolean().optional(),
  maxContentBytes: z.number().int().min(LLM_CONTENT_BYTES_LIMITS[0]).max(LLM_CONTENT_BYTES_LIMITS[1]).optional(),
  redactionMode: z.enum(['flag', 'redact_secrets', 'redact_all']).optional(),
  disabledChecks: z.array(z.enum(LLM_FLAGS)).max(LLM_FLAGS.length).optional(),
  expensiveUsd: z.number().finite().positive().max(1_000_000).nullable().optional(),
});

const zEvaluation = z
  .object({
    traceId: z.string().max(64),
    spanId: z.string().max(64),
    label: z.string().trim().min(1).max(100),
    metricType: z.enum(['score', 'categorical', 'boolean']),
    value: z.union([z.number().finite(), z.string().max(200), z.boolean()]),
    tags: z.record(z.string().trim().min(1).max(100), z.string().max(200)).optional(),
    timestamp: zMs.optional(),
  })
  .superRefine((e, c) => {
    if (!traceIdOf(e.traceId)) c.addIssue({ code: 'custom', path: ['traceId'], message: 'traceId must be 32 hex characters' });
    if (!/^[0-9a-fA-F]{16}$/.test(e.spanId.trim())) c.addIssue({ code: 'custom', path: ['spanId'], message: 'spanId must be 16 hex characters' });
    const ok =
      e.metricType === 'score'
        ? typeof e.value === 'number'
        : e.metricType === 'boolean'
          ? typeof e.value === 'boolean'
          : typeof e.value === 'string' && e.value.trim() !== '';
    if (!ok) {
      const expected = e.metricType === 'score' ? 'a number' : e.metricType === 'boolean' ? 'true or false' : 'a non-empty string';
      c.addIssue({ code: 'custom', path: ['value'], message: `value must be ${expected} for metricType "${e.metricType}"` });
    }
    if (e.tags && Object.keys(e.tags).length > 20) c.addIssue({ code: 'custom', path: ['tags'], message: 'At most 20 tags' });
  });

const zEvaluations = z.union([z.object({ evaluations: z.array(zEvaluation).min(1).max(MAX_EVALUATIONS_PER_REQUEST) }), zEvaluation]);

/** LLM Observability API under /api/v1/llm. */
export const llmRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ queries

  app.post('/llm/overview', viewer, async (req) => llmOverview(ctx, range(parse(zRange, req.body ?? {})) as LlmRangeRequest));
  app.post('/llm/spans/search', viewer, async (req) => searchLlm(ctx, range(parse(zSearch, req.body ?? {})) as LlmSearchRequest));
  app.post('/llm/spans/facets', viewer, async (req) => llmFacets(ctx, range(parse(zSearch, req.body ?? {})) as LlmSearchRequest));

  app.get('/llm/spans/:traceId/:spanId', viewer, async (req) => {
    const found = await getLlmSpan(ctx, traceIdParam(req), spanIdParam(req));
    if (!found) throw notFound('LLM span');
    return found;
  });

  app.get('/llm/traces/:traceId', viewer, async (req) => {
    const found = await getLlmTrace(ctx, traceIdParam(req));
    if (!found) throw notFound('LLM interaction');
    return found;
  });

  app.post('/llm/sessions/search', viewer, async (req) => listSessions(ctx, range(parse(zSearch, req.body ?? {})) as LlmSearchRequest));

  app.get('/llm/sessions/:sessionId', viewer, async (req) => {
    const { sessionId } = parse(z.object({ sessionId: z.string().min(1).max(500) }), req.params);
    const found = await getSession(ctx, sessionId);
    if (!found) throw notFound('Session');
    return found;
  });

  app.post('/llm/templates', viewer, async (req) => listTemplates(ctx, range(parse(zRange, req.body ?? {})) as LlmRangeRequest));
  app.post('/llm/models', viewer, async (req) => listModels(ctx, range(parse(zRange, req.body ?? {})) as LlmRangeRequest));
  app.get('/llm/setup', viewer, async () => llmSetup(ctx));

  // ------------------------------------------------------------ prices

  app.get('/llm/prices', viewer, async () => ({ prices: await listPrices(ctx) }));

  app.post('/llm/prices/match', viewer, async (req) => {
    const b = parse(z.object({ model: z.string().trim().min(1).max(200), provider: z.string().trim().max(100).nullish() }), req.body);
    return matchPrice(ctx, b.model, b.provider || null);
  });

  app.post('/llm/prices', admin, async (req, reply) => {
    const created = await createPrice(ctx, priceInput(req.body));
    if (!created) throw conflict('A price for this provider and model pattern already exists');
    await audit(ctx, req, 'create', 'llm_price', created.id, { provider: created.provider, pattern: created.pattern });
    return reply.code(201).send(created);
  });

  app.put('/llm/prices/:id', admin, async (req) => {
    const id = pid(req);
    const updated = await updatePrice(ctx, id, priceInput(req.body));
    if (updated === 'conflict') throw conflict('A price for this provider and model pattern already exists');
    if (!updated) throw notFound('Price');
    await audit(ctx, req, 'update', 'llm_price', id, { provider: updated.provider, pattern: updated.pattern });
    return updated;
  });

  app.delete('/llm/prices/:id', admin, async (req, reply) => {
    const id = pid(req);
    if (!(await deletePrice(ctx, id))) throw notFound('Price');
    await audit(ctx, req, 'delete', 'llm_price', id);
    return reply.code(204).send();
  });

  app.post('/llm/prices/restore-defaults', admin, async (req) => {
    const restored = await restoreDefaultPrices(ctx);
    await audit(ctx, req, 'restore_defaults', 'llm_price', null, { restored });
    return { restored, prices: await listPrices(ctx) };
  });

  // ------------------------------------------------------------ settings

  app.get('/llm/settings', viewer, async () => getLlmSettings(ctx));

  app.put('/llm/settings', admin, async (req) => {
    const patch = parse(zSettings, req.body ?? {});
    const before = await getLlmSettings(ctx);
    const after = await saveLlmSettings(ctx, { ...before, ...patch });
    const changes = Object.fromEntries(
      (Object.keys(after) as Array<keyof typeof after>)
        .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
        .map((k) => [k, { from: before[k], to: after[k] }]),
    );
    if (Object.keys(changes).length) await audit(ctx, req, 'update', 'llm_settings', null, changes);
    return after;
  });

  // ------------------------------------------------------------ custom evaluations

  // Accepts an ingest key (pipelines that run LLM-as-a-judge elsewhere), a user API key or a session.
  app.post('/llm/evaluations', async (req) => {
    const principal = await authenticateIntake(ctx, req);
    const body = parse(zEvaluations, req.body);
    const list = 'evaluations' in body ? body.evaluations : [body];
    const now = Date.now();
    const items: LlmEvaluationInput[] = list.map((e, i) => {
      const timestamp = e.timestamp ?? now;
      if (timestamp < now - MAX_RANGE || timestamp > now + HOUR) {
        throw new HttpError(400, `evaluations[${i}].timestamp must be epoch milliseconds within the last 400 days`);
      }
      return {
        traceId: traceIdOf(e.traceId)!,
        spanId: e.spanId.trim().toLowerCase(),
        label: e.label,
        metricType: e.metricType,
        value: typeof e.value === 'string' ? e.value.trim() : e.value,
        tags: e.tags,
        timestamp,
      };
    });
    return submitEvaluations(ctx, items, principal.name, now);
  });
};
