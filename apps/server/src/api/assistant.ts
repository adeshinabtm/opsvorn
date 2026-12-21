// AI assistant API under /api/v1/assistant: chat (streamed over SSE), conversations and proposed
// actions, investigations, natural-language queries, summaries, documents, prompts, evals, usage,
// settings and model providers. The MCP server is mounted at the root as POST /mcp.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  chatSchema,
  conversationPatchSchema,
  deleteConversation,
  getConversation,
  listConversations,
  resolveAction,
  runChat,
  updateConversation,
} from '../assistant/chat';
import { createDocument, deleteDocument, documentCreateSchema, documentPatchSchema, getDocument, listDocuments, updateDocument } from '../assistant/documents';
import { EVAL_CASES, evalRunSchema, getEvalRun, listEvalRuns, startEvalRun } from '../assistant/evals';
import { getInvestigation, listInvestigations, postInvestigation, startInvestigation } from '../assistant/investigate';
import { handleMcp, MCP_PATH } from '../assistant/mcp';
import { querySchema, translateQuery } from '../assistant/nlquery';
import { createPrompt, deletePrompt, listPrompts, promptPatchSchema, promptSchema, updatePrompt, usePrompt } from '../assistant/prompts';
import { listModels, testProvider } from '../assistant/providers';
import {
  createProvider,
  DEMO_PROVIDER,
  DEMO_REF,
  deleteProvider,
  draftProvider,
  findProvider,
  getAiSettings,
  listProviderRows,
  markProviderUsed,
  providerInfo,
  resolveProvider,
  resolveRow,
  saveAiSettings,
  updateProvider,
} from '../assistant/settings';
import { createSummary, summarySchema } from '../assistant/summaries';
import { absoluteUrl } from '../assistant/tool-kit';
import { ALL_TOOLS, toolInfo, toolsFor } from '../assistant/tools';
import { recordUsage, usageReport } from '../assistant/usage';
import { hasRole, requireRole } from '../auth';
import { badRequest, errorMessage, forbidden, notFound } from '../lib/util';
import { AI_FEATURES, AI_PROVIDER_KINDS, AUTO_INVESTIGATE, type AiFeature, type AiProviderRef, type AiSettingsView, type AiStatus } from '../shared/assistant';
import { audit, clampInt, parse, pid, type Routes } from './helpers';

const zProviderId = z.string().trim().max(64).nullable();

const settingsSchema = z.object({
  enabled: z.boolean().optional(),
  features: z.object({ chat: zProviderId, investigations: zProviderId, nlquery: zProviderId, summaries: zProviderId }).partial().optional(),
  redact: z.boolean().optional(),
  maxSteps: z.number().int().min(1).max(12).optional(),
  dailyTokenLimit: z.number().int().min(1000).max(1_000_000_000).nullable().optional(),
  instructions: z.string().max(4000).optional(),
  autoInvestigate: z.enum(AUTO_INVESTIGATE).optional(),
  mcpEnabled: z.boolean().optional(),
  mcpWrites: z.boolean().optional(),
});

const optionsSchema = z
  .object({
    temperature: z.number().min(0).max(2).nullable(),
    maxTokens: z.number().int().min(16).max(200_000).nullable(),
    apiVersion: z.string().trim().max(40).nullable(),
    timeoutMs: z.number().int().min(1000).max(600_000).nullable(),
    inputPerMtok: z.number().min(0).max(10_000).nullable(),
    outputPerMtok: z.number().min(0).max(10_000).nullable(),
  })
  .partial();

const providerFields = {
  name: z.string().trim().min(1).max(100),
  kind: z.enum(AI_PROVIDER_KINDS),
  baseUrl: z.string().trim().max(500).nullable().optional(),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().trim().max(4000).nullable().optional(),
  options: optionsSchema.optional(),
  enabled: z.boolean().optional(),
  isDefault: z.boolean().optional(),
};
const providerSchema = z.object(providerFields);
const providerPatchSchema = z.object({
  ...providerFields,
  name: providerFields.name.optional(),
  kind: providerFields.kind.optional(),
  model: providerFields.model.optional(),
});
/** The provider form before it is saved (Test and model discovery). */
const providerDraftSchema = z.object({
  ...providerFields,
  id: z.string().uuid().optional(),
  name: z.string().trim().max(100).default(''),
  model: z.string().trim().max(200).default(''),
});

const investigationSchema = z.object({
  targetType: z.enum(['alert', 'incident']),
  ref: z.string().trim().min(1).max(64),
  providerId: z.string().max(64).nullish(),
  wait: z.boolean().optional(),
});

const actionParams = z.object({ messageId: z.string().max(64), actionId: z.string().max(64), decision: z.enum(['apply', 'dismiss']) });
const promptId = (req: FastifyRequest) => String((req.params as { id?: string }).id ?? '').slice(0, 64);
const flag = (v: unknown) => v === '1' || v === 'true' || v === true;

/** Waits for a background run for up to `ms`; past that the caller polls the returned running state. */
async function settle<T>(done: Promise<T>, fallback: T, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const assistantRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ---------------------------------------------------------------------------------------- status

  app.get('/assistant/status', viewer, async (req): Promise<AiStatus> => {
    const settings = await getAiSettings(ctx);
    const rows = await listProviderRows(ctx);
    const providers = {} as Record<AiFeature, AiProviderRef>;
    for (const f of AI_FEATURES) providers[f] = (await resolveProvider(ctx, f, null, settings).catch(() => DEMO_PROVIDER)).ref;
    return {
      enabled: settings.enabled,
      providers,
      demoOnly: !rows.some((r) => r.enabled),
      tools: toolsFor(req.user!).length,
      mcpEnabled: settings.mcpEnabled,
      mcpUrl: absoluteUrl(ctx, MCP_PATH),
      autoInvestigate: settings.autoInvestigate,
    };
  });

  app.get('/assistant/tools', viewer, async (req) => ({
    tools: ALL_TOOLS.map((t) => ({ ...toolInfo(t), available: hasRole(req.user!, t.role) })),
  }));

  // ---------------------------------------------------------------------------------------- settings

  app.get('/assistant/settings', admin, async (): Promise<AiSettingsView> => {
    const rows = await listProviderRows(ctx);
    return { settings: await getAiSettings(ctx), providers: rows.map((r) => providerInfo(ctx, r)), builtin: DEMO_REF, mcpUrl: absoluteUrl(ctx, MCP_PATH) };
  });

  app.put('/assistant/settings', admin, async (req) => {
    const body = parse(settingsSchema, req.body);
    const settings = await saveAiSettings(ctx, body);
    await audit(ctx, req, 'update', 'ai_settings', null, { fields: Object.keys(body) });
    return settings;
  });

  // ---------------------------------------------------------------------------------------- providers

  app.get('/assistant/providers', admin, async () => (await listProviderRows(ctx)).map((r) => providerInfo(ctx, r)));

  app.post('/assistant/providers', admin, async (req, reply) => {
    const body = parse(providerSchema, req.body);
    const row = await createProvider(ctx, body, req.user!.id);
    await audit(ctx, req, 'create', 'ai_provider', row.id, { name: row.name, kind: row.kind, model: row.model });
    return reply.code(201).send(providerInfo(ctx, row));
  });

  app.patch('/assistant/providers/:id', admin, async (req) => {
    const body = parse(providerPatchSchema, req.body);
    const row = await updateProvider(ctx, pid(req), body);
    await audit(ctx, req, 'update', 'ai_provider', row.id, { name: row.name, fields: Object.keys(body).filter((k) => k !== 'apiKey'), keyChanged: body.apiKey !== undefined });
    return providerInfo(ctx, row);
  });

  app.delete('/assistant/providers/:id', admin, async (req) => {
    const id = pid(req);
    const row = await findProvider(ctx, id);
    await deleteProvider(ctx, id);
    await audit(ctx, req, 'delete', 'ai_provider', id, { name: row?.name });
    return { ok: true };
  });

  /** Tests the provider form; with `id`, an omitted key falls back to the stored one. */
  app.post('/assistant/providers/test', admin, async (req) => {
    const body = parse(providerDraftSchema, req.body);
    if (!body.model) throw badRequest('Pick a model first');
    const stored = body.id ? await findProvider(ctx, body.id) : undefined;
    const p = draftProvider(ctx, body, stored);
    const result = await testProvider(p);
    await recordUsage(ctx, { userId: req.user!.id, feature: 'test', via: 'web', provider: p.ref, tokensIn: 0, tokensOut: 0, costUsd: 0, durationMs: result.latencyMs, ok: result.ok }).catch(() => undefined);
    return result;
  });

  app.post('/assistant/providers/:id/test', admin, async (req) => {
    const row = await findProvider(ctx, pid(req));
    if (!row) throw notFound('Provider');
    const p = resolveRow(ctx, row);
    const result = await testProvider(p);
    await markProviderUsed(ctx, p.ref, result.error);
    await recordUsage(ctx, { userId: req.user!.id, feature: 'test', via: 'web', provider: p.ref, tokensIn: 0, tokensOut: 0, costUsd: 0, durationMs: result.latencyMs, ok: result.ok }).catch(() => undefined);
    return result;
  });

  /** Model ids offered by the endpoint of the provider form. */
  app.post('/assistant/providers/models', admin, async (req) => {
    const body = parse(providerDraftSchema, req.body);
    const stored = body.id ? await findProvider(ctx, body.id) : undefined;
    try {
      return { models: await listModels(draftProvider(ctx, body, stored)), error: null };
    } catch (err) {
      return { models: [] as string[], error: errorMessage(err) };
    }
  });

  // ---------------------------------------------------------------------------------------- chat

  /** Streams Server-Sent Events by default; `?stream=0` returns the finished message as JSON. */
  app.post('/assistant/chat', viewer, async (req, reply) => {
    const body = parse(chatSchema, req.body);
    const stream = !['0', 'false'].includes(String((req.query as { stream?: string }).stream ?? ''));
    return runChat(ctx, req, reply, body, { stream });
  });

  app.get('/assistant/conversations', viewer, async (req) => {
    const q = req.query as { q?: string; limit?: string };
    return listConversations(ctx, req.user!, { q: q.q?.slice(0, 200), limit: clampInt(q.limit, 50, 1, 200) });
  });

  app.get('/assistant/conversations/:id', viewer, async (req) => getConversation(ctx, req.user!, pid(req)));

  app.patch('/assistant/conversations/:id', viewer, async (req) => updateConversation(ctx, req.user!, pid(req), parse(conversationPatchSchema, req.body)));

  app.delete('/assistant/conversations/:id', viewer, async (req) => {
    await deleteConversation(ctx, req.user!, pid(req));
    return { ok: true };
  });

  /** Applies or dismisses a write the assistant proposed; the tool's own role requirement applies. */
  app.post('/assistant/actions/:messageId/:actionId/:decision', viewer, async (req) => {
    const p = parse(actionParams, req.params);
    return resolveAction(ctx, req, p.messageId, p.actionId, p.decision);
  });

  // ---------------------------------------------------------------------------------------- query + summaries

  app.post('/assistant/query', viewer, async (req) => translateQuery(ctx, req.user!, parse(querySchema, req.body)));

  app.post('/assistant/summaries', viewer, async (req) => createSummary(ctx, req.user!, parse(summarySchema, req.body)));

  // ---------------------------------------------------------------------------------------- investigations

  app.get('/assistant/investigations', viewer, async (req) => {
    const q = req.query as { targetType?: string; ref?: string; limit?: string };
    const targetType = q.targetType === 'alert' || q.targetType === 'incident' ? q.targetType : undefined;
    return listInvestigations(ctx, req.user!, { targetType, ref: q.ref?.slice(0, 64), limit: clampInt(q.limit, 50, 1, 200) });
  });

  app.get('/assistant/investigations/:id', viewer, async (req) => getInvestigation(ctx, req.user!, pid(req)));

  /** Starts an investigation (202 while it runs); `wait` holds the request until it finishes. */
  app.post('/assistant/investigations', viewer, async (req, reply) => {
    const body = parse(investigationSchema, req.body);
    if (body.providerId && !hasRole(req.user!, 'admin')) throw forbidden('Only admins can choose the model');
    const { investigation, done } = await startInvestigation(ctx, req.user!, body.targetType, body.ref, { trigger: 'manual', providerId: body.providerId });
    if (investigation.status !== 'running') return investigation;
    if (!(body.wait || flag((req.query as { wait?: string }).wait))) {
      done.catch(() => undefined);
      return reply.code(202).send(investigation);
    }
    return settle(done, investigation, 120_000);
  });

  app.post('/assistant/investigations/:id/post', responder, async (req) => postInvestigation(ctx, req, pid(req)));

  // ---------------------------------------------------------------------------------------- documents

  app.get('/assistant/documents', viewer, async (req) => {
    const q = req.query as { kind?: string; q?: string; limit?: string };
    return listDocuments(ctx, req.user!, { kind: q.kind?.slice(0, 40) || undefined, q: q.q?.slice(0, 200), limit: clampInt(q.limit, 100, 1, 500) });
  });

  app.get('/assistant/documents/:id', viewer, async (req) => getDocument(ctx, req.user!, pid(req)));

  app.post('/assistant/documents', viewer, async (req, reply) => {
    const doc = await createDocument(ctx, req.user!, parse(documentCreateSchema, req.body));
    await audit(ctx, req, 'create', 'ai_document', doc.id, { title: doc.title, kind: doc.kind });
    return reply.code(201).send(doc);
  });

  app.patch('/assistant/documents/:id', viewer, async (req) => {
    const doc = await updateDocument(ctx, req.user!, pid(req), parse(documentPatchSchema, req.body));
    await audit(ctx, req, 'update', 'ai_document', doc.id, { title: doc.title });
    return doc;
  });

  app.delete('/assistant/documents/:id', viewer, async (req) => {
    const row = await deleteDocument(ctx, req.user!, pid(req));
    await audit(ctx, req, 'delete', 'ai_document', row.id, { title: row.title });
    return { ok: true };
  });

  // ---------------------------------------------------------------------------------------- prompts

  app.get('/assistant/prompts', viewer, async () => listPrompts(ctx));

  app.post('/assistant/prompts', responder, async (req, reply) => {
    const p = await createPrompt(ctx, req.user!, parse(promptSchema, req.body));
    await audit(ctx, req, 'create', 'ai_prompt', p.id, { title: p.title });
    return reply.code(201).send(p);
  });

  app.patch('/assistant/prompts/:id', responder, async (req) => {
    const p = await updatePrompt(ctx, req.user!, promptId(req), parse(promptPatchSchema, req.body));
    await audit(ctx, req, 'update', 'ai_prompt', p.id, { title: p.title });
    return p;
  });

  app.delete('/assistant/prompts/:id', responder, async (req) => {
    const id = promptId(req);
    const { title } = await deletePrompt(ctx, req.user!, id);
    await audit(ctx, req, 'delete', 'ai_prompt', id, { title });
    return { ok: true };
  });

  app.post('/assistant/prompts/:id/use', viewer, async (req) => usePrompt(ctx, promptId(req)));

  // ---------------------------------------------------------------------------------------- evals

  app.get('/assistant/evals', admin, async () => ({ cases: EVAL_CASES, runs: await listEvalRuns(ctx, 30) }));

  app.get('/assistant/evals/:id', admin, async (req) => getEvalRun(ctx, pid(req)));

  /** Runs the eval suite against a provider (202 while it runs; `wait` holds the request). */
  app.post('/assistant/evals', admin, async (req, reply) => {
    const body = parse(evalRunSchema.extend({ wait: z.boolean().optional() }), req.body);
    const { run, done } = await startEvalRun(ctx, req.user!, body);
    await audit(ctx, req, 'run', 'ai_eval', run.id, { provider: run.provider.name, cases: run.total });
    if (!(body.wait || flag((req.query as { wait?: string }).wait))) {
      done.catch(() => undefined);
      return reply.code(202).send(run);
    }
    return settle(done, run, 300_000);
  });

  // ---------------------------------------------------------------------------------------- usage

  app.get('/assistant/usage', viewer, async (req) => {
    const q = req.query as { days?: string; all?: string };
    const all = flag(q.all);
    if (all && !hasRole(req.user!, 'admin')) throw forbidden('Only admins can see everyone’s usage');
    return usageReport(ctx, req.user!, { days: clampInt(q.days, 30, 1, 90), all, settings: await getAiSettings(ctx) });
  });
};

const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
  reply
    .code(405)
    .header('allow', 'POST')
    .send({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed: this MCP server is stateless; POST JSON-RPC messages to /mcp' } });

/** POST /mcp: the Model Context Protocol endpoint, authenticated with `Bearer vgl_…` API keys. */
export const assistantRootRoutes: Routes = (app, { ctx }) => {
  // JSON-RPC answers malformed JSON with its own parse error, so the handler parses the body.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  app.post(MCP_PATH, async (req, reply) => handleMcp(ctx, req, reply));
  app.get(MCP_PATH, notAllowed);
  app.delete(MCP_PATH, notAllowed);
};
