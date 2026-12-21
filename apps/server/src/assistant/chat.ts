// Chat: persisted conversations, the streaming answer (Server-Sent Events) and the confirmation of
// proposed actions (acknowledge, create monitor, incident note, notebook).
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { and, asc, desc, eq, ilike, or, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasRole, RateLimiter, type AuthUser } from '../auth';
import { audit } from '../api/helpers';
import { aiConversations, aiMessages } from '../db/schema';
import type { Ctx } from '../engine/context';
import { conflict, errorMessage, forbidden, HttpError, notFound } from '../lib/util';
import type {
  AiChatRequest,
  AiCitation,
  AiContext,
  AiConversation,
  AiConversationDetail,
  AiMessage,
  AiProposedAction,
  AiProviderKind,
  AiProviderRef,
  AiStreamEvent,
  AiToolCall,
} from '../shared/assistant';
import { conversationTitle, historyMessages, runAgent, suggestionsFor } from './agent';
import { modelClient } from './providers';
import { getAiSettings, markProviderUsed, resolveProvider } from './settings';
import { likeEscape, type ApplyResult, type ToolCtx } from './tool-kit';
import { getTool, toolsFor } from './tools';
import { checkDailyLimit, costOf, recordUsage } from './usage';

// ------------------------------------------------------------------------------------------ schemas

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid id');

export const contextSchema = z
  .object({
    path: z.string().max(2000).optional(),
    label: z.string().max(200).optional(),
    alertId: z.coerce.number().int().positive().optional(),
    incidentRef: z.string().max(40).optional(),
    service: z.string().max(200).optional(),
    monitorId: z.string().max(64).optional(),
    dashboardId: z.string().max(64).optional(),
    traceId: z.string().max(64).optional(),
    query: z.string().max(4000).optional(),
    range: z.string().max(20).optional(),
    from: z.coerce.number().int().nonnegative().optional(),
    to: z.coerce.number().int().nonnegative().optional(),
  })
  .partial();

export const chatSchema = z.object({
  conversationId: uuid.nullish(),
  message: z.string().trim().min(1, 'Ask something').max(8000),
  context: contextSchema.optional(),
  providerId: z.string().max(64).nullish(),
});

export const conversationPatchSchema = z.object({ title: z.string().trim().min(1).max(200).optional(), pinned: z.boolean().optional() });

/** Empty strings and undefined keys dropped, so stored contexts stay small. */
export function cleanContext(c: AiContext | undefined | null): AiContext {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(c ?? {})) if (v !== undefined && v !== null && v !== '') out[k] = v;
  return out as AiContext;
}

// ------------------------------------------------------------------------------------------ serialization

type MessageRow = typeof aiMessages.$inferSelect;
type ConversationRow = typeof aiConversations.$inferSelect;

export function providerRefOf(name: string | null, kind: string | null, model: string | null): AiProviderRef | null {
  if (!name) return null;
  return { id: kind === 'demo' ? 'demo' : '', name, kind: (kind || 'openai') as AiProviderKind, model: model ?? '' };
}

export function toMessage(r: MessageRow): AiMessage {
  return {
    id: r.id,
    conversationId: r.conversationId,
    role: r.role === 'user' ? 'user' : 'assistant',
    content: r.content,
    toolCalls: r.toolCalls as unknown as AiToolCall[],
    citations: r.citations as unknown as AiCitation[],
    actions: r.actions as unknown as AiProposedAction[],
    suggestions: r.suggestions,
    context: r.context as AiContext,
    provider: providerRefOf(r.providerName, r.providerKind, r.model),
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    costUsd: r.costUsd,
    durationMs: r.durationMs,
    error: r.error,
    createdAt: r.createdAt.getTime(),
  };
}

const conversationFields = {
  id: aiConversations.id,
  title: aiConversations.title,
  context: aiConversations.context,
  pinned: aiConversations.pinned,
  createdAt: aiConversations.createdAt,
  updatedAt: aiConversations.updatedAt,
  // Raw names: drizzle drops the table from columns in single-table select fields, which would bind them inside the subquery.
  messageCount: sql<number>`(select count(*)::int from ai_messages m where m.conversation_id = "ai_conversations"."id")`,
  lastMessage: sql<string | null>`(select left(m.content, 200) from ai_messages m where m.conversation_id = "ai_conversations"."id" and m.role = 'assistant' order by m.created_at desc limit 1)`,
};

type ConversationSelect = Pick<ConversationRow, 'id' | 'title' | 'context' | 'pinned' | 'createdAt' | 'updatedAt'> & { messageCount: number; lastMessage: string | null };

const toConversation = (r: ConversationSelect): AiConversation => ({
  id: r.id,
  title: r.title,
  context: r.context as AiContext,
  pinned: r.pinned,
  messageCount: Number(r.messageCount) || 0,
  lastMessage: r.lastMessage,
  createdAt: r.createdAt.getTime(),
  updatedAt: r.updatedAt.getTime(),
});

// ------------------------------------------------------------------------------------------ conversations

export async function listConversations(ctx: Ctx, user: AuthUser, opts: { q?: string; limit?: number } = {}): Promise<AiConversation[]> {
  const q = opts.q?.trim();
  const where = q
    ? and(
        eq(aiConversations.userId, user.id),
        or(
          ilike(aiConversations.title, `%${likeEscape(q)}%`),
          sql`exists (select 1 from ${aiMessages} where ${aiMessages.conversationId} = ${aiConversations.id} and ${aiMessages.content} ilike ${`%${likeEscape(q)}%`})`,
        ),
      )
    : eq(aiConversations.userId, user.id);
  const list = await ctx.db
    .select(conversationFields)
    .from(aiConversations)
    .where(where)
    .orderBy(desc(aiConversations.pinned), desc(aiConversations.updatedAt))
    .limit(Math.min(200, Math.max(1, opts.limit ?? 50)));
  return list.map(toConversation);
}

async function ownConversation(ctx: Ctx, user: AuthUser, id: string): Promise<ConversationRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Conversation');
  const [row] = await ctx.db.select().from(aiConversations).where(and(eq(aiConversations.id, id), eq(aiConversations.userId, user.id)));
  if (!row) throw notFound('Conversation');
  return row;
}

export async function getConversation(ctx: Ctx, user: AuthUser, id: string): Promise<AiConversationDetail> {
  await ownConversation(ctx, user, id);
  const [conv] = await ctx.db.select(conversationFields).from(aiConversations).where(eq(aiConversations.id, id));
  const messages = await ctx.db.select().from(aiMessages).where(eq(aiMessages.conversationId, id)).orderBy(asc(aiMessages.createdAt)).limit(500);
  return { ...toConversation(conv!), messages: messages.map(toMessage) };
}

export async function updateConversation(ctx: Ctx, user: AuthUser, id: string, patch: z.infer<typeof conversationPatchSchema>): Promise<AiConversation> {
  await ownConversation(ctx, user, id);
  const set: Partial<typeof aiConversations.$inferInsert> = {};
  if (patch.title !== undefined) set.title = patch.title;
  if (patch.pinned !== undefined) set.pinned = patch.pinned;
  if (Object.keys(set).length) await ctx.db.update(aiConversations).set(set).where(eq(aiConversations.id, id));
  const [conv] = await ctx.db.select(conversationFields).from(aiConversations).where(eq(aiConversations.id, id));
  return toConversation(conv!);
}

export async function deleteConversation(ctx: Ctx, user: AuthUser, id: string): Promise<void> {
  await ownConversation(ctx, user, id);
  await ctx.db.delete(aiConversations).where(eq(aiConversations.id, id));
}

// ------------------------------------------------------------------------------------------ chat

const limiter = new RateLimiter(30, 60_000);

export interface ChatResponse {
  conversationId: string;
  title: string;
  userMessageId: string;
  message: AiMessage;
}

/**
 * Answers one chat message. With `stream`, the reply is hijacked and the answer is sent as
 * Server-Sent Events (`AiStreamEvent`); otherwise the finished message is returned as JSON.
 * Everything that can fail with a status code is checked before the stream starts.
 */
export async function runChat(ctx: Ctx, req: FastifyRequest, reply: FastifyReply, body: AiChatRequest, opts: { stream: boolean }): Promise<ChatResponse | FastifyReply> {
  const user = req.user!;
  const settings = await getAiSettings(ctx);
  if (!settings.enabled) throw forbidden('The AI assistant is turned off; an admin can enable it under Assistant → Settings');
  if (body.providerId && !hasRole(user, 'admin')) throw forbidden('Only admins can choose the model for a message');
  limiter.check(user.id);
  await checkDailyLimit(ctx, user, settings);
  const provider = await resolveProvider(ctx, 'chat', body.providerId, settings);

  const conv = body.conversationId ? await ownConversation(ctx, user, body.conversationId) : null;
  const context = cleanContext({ ...((conv?.context as AiContext | undefined) ?? {}), ...cleanContext(body.context) });
  const earlier = conv
    ? (await ctx.db.select().from(aiMessages).where(eq(aiMessages.conversationId, conv.id)).orderBy(desc(aiMessages.createdAt)).limit(20)).reverse()
    : [];
  const title = conv?.title ?? conversationTitle(body.message);
  const [conversation] = conv
    ? [conv]
    : await ctx.db.insert(aiConversations).values({ userId: user.id, title, context: context as Record<string, unknown> }).returning();
  const [userMsg] = await ctx.db
    .insert(aiMessages)
    .values({ conversationId: conversation!.id, role: 'user', content: body.message, context: cleanContext(body.context) as Record<string, unknown> })
    .returning();
  const messageId = randomUUID();

  let res: ServerResponse | null = null;
  let closed = false;
  const abort = new AbortController();
  const send = (e: AiStreamEvent) => {
    if (res && !res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
  };
  let ping: NodeJS.Timeout | undefined;
  if (opts.stream) {
    reply.hijack();
    res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.on('close', () => {
      closed = true;
      if (!res!.writableFinished) abort.abort();
    });
    ping = setInterval(() => res && !res.writableEnded && res.write(': ping\n\n'), 15_000);
  }
  send({ type: 'start', conversationId: conversation!.id, messageId, userMessageId: userMsg!.id, provider: provider.ref, title });

  const started = Date.now();
  const lastAnswer = [...earlier].reverse().find((m) => m.role === 'assistant' && m.content.trim())?.content;
  const tc: ToolCtx = {
    ctx,
    user,
    now: started,
    context,
    via: user.via === 'api_key' ? 'api' : 'web',
    lastAnswer,
    conversationId: conversation!.id,
  };
  const client = modelClient(provider);
  const out = await runAgent({
    tc,
    client,
    settings,
    question: body.message,
    history: historyMessages(earlier),
    tools: toolsFor(user, true),
    writes: 'propose',
    signal: abort.signal,
    onEvent: (e) => send(e),
  });
  const error = closed && out.error ? 'Stopped' : out.error;
  const durationMs = Date.now() - started;
  const costUsd = await costOf(ctx, provider, out.tokensIn, out.tokensOut);
  const suggestions = error ? [] : suggestionsFor(out, body.message, context, hasRole(user, 'responder'));

  let message: AiMessage;
  try {
    const [row] = await ctx.db
      .insert(aiMessages)
      .values({
        id: messageId,
        conversationId: conversation!.id,
        role: 'assistant',
        content: out.text || (error ? '' : 'I could not find an answer to that.'),
        toolCalls: out.toolCalls as unknown as Record<string, unknown>[],
        citations: out.citations as unknown as Record<string, unknown>[],
        actions: out.actions as unknown as Record<string, unknown>[],
        suggestions,
        context: context as Record<string, unknown>,
        providerName: provider.ref.name,
        providerKind: provider.ref.kind,
        model: provider.ref.model,
        tokensIn: out.tokensIn,
        tokensOut: out.tokensOut,
        costUsd,
        durationMs,
        error,
      })
      .returning();
    await ctx.db.update(aiConversations).set({ updatedAt: new Date() }).where(eq(aiConversations.id, conversation!.id));
    message = toMessage(row!);
  } catch (err) {
    clearInterval(ping);
    send({ type: 'error', message: `Could not save the answer: ${errorMessage(err)}` });
    res?.end();
    if (!opts.stream) throw err;
    return reply;
  }

  await recordUsage(ctx, {
    userId: user.id,
    feature: 'chat',
    via: user.via === 'api_key' ? 'api' : 'web',
    provider: provider.ref,
    tokensIn: out.tokensIn,
    tokensOut: out.tokensOut,
    costUsd,
    durationMs,
    ok: !error,
  });
  await markProviderUsed(ctx, provider.ref, out.error);

  if (!opts.stream) return { conversationId: conversation!.id, title, userMessageId: userMsg!.id, message };
  clearInterval(ping);
  send({ type: 'done', message });
  res!.end();
  return reply;
}

// ------------------------------------------------------------------------------------------ actions

/** Applies or dismisses an action proposed in the caller's conversation. */
export async function resolveAction(
  ctx: Ctx,
  req: FastifyRequest,
  messageId: string,
  actionId: string,
  decision: 'apply' | 'dismiss',
): Promise<{ action: AiProposedAction; message: AiMessage }> {
  const user = req.user!;
  if (!/^[0-9a-f-]{36}$/i.test(messageId)) throw notFound('Message');
  const [row] = await ctx.db
    .select({ message: aiMessages, owner: aiConversations.userId, context: aiConversations.context })
    .from(aiMessages)
    .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
    .where(eq(aiMessages.id, messageId));
  if (!row || row.owner !== user.id) throw notFound('Message');
  const actions = row.message.actions as unknown as AiProposedAction[];
  const idx = actions.findIndex((a) => a.id === actionId);
  if (idx < 0) throw notFound('Action');
  const action = actions[idx]!;
  if (action.status === 'applied' || action.status === 'dismissed') throw conflict(`This action was already ${action.status}`);

  let next: AiProposedAction;
  if (decision === 'dismiss') {
    next = { ...action, status: 'dismissed', resolvedBy: user.name, resolvedAt: Date.now() };
  } else {
    const tool = getTool(action.kind);
    if (!tool?.apply) throw notFound('Action');
    if (!hasRole(user, tool.role)) throw forbidden(`Requires the ${tool.role} role`);
    const tc: ToolCtx = {
      ctx,
      user,
      now: Date.now(),
      context: (row.message.context ?? {}) as AiContext,
      via: user.via === 'api_key' ? 'api' : 'web',
      conversationId: row.message.conversationId,
    };
    let result: ApplyResult;
    try {
      result = await tool.apply(tc, action.payload);
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 403) throw err;
      next = { ...action, status: 'failed', result: { message: errorMessage(err) }, resolvedBy: user.name, resolvedAt: Date.now() };
      await saveActions(ctx, messageId, actions, idx, next);
      throw new HttpError(err instanceof HttpError ? err.statusCode : 500, errorMessage(err));
    }
    if (result.audit) {
      await audit(ctx, req, result.audit.action, result.audit.entityType, result.audit.entityId, { ...(result.audit.meta ?? {}), via: 'ai', assistantAction: action.kind });
    }
    next = { ...action, status: 'applied', result: { message: result.message, url: result.url }, resolvedBy: user.name, resolvedAt: Date.now() };
  }
  const saved = await saveActions(ctx, messageId, actions, idx, next);
  return { action: next, message: saved };
}

async function saveActions(ctx: Ctx, messageId: string, actions: AiProposedAction[], idx: number, next: AiProposedAction): Promise<AiMessage> {
  const list = actions.map((a, i) => (i === idx ? next : a));
  const [row] = await ctx.db
    .update(aiMessages)
    .set({ actions: list as unknown as Record<string, unknown>[] })
    .where(eq(aiMessages.id, messageId))
    .returning();
  return toMessage(row!);
}
