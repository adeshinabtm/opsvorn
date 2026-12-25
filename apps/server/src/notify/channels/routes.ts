import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, parse, pid, zId } from '../../api/helpers';
import { requireRole } from '../../auth';
import { channels } from '../../db/schema';
import { loadSystemSettings, type Ctx } from '../../engine/context';
import { sendErrorText } from '../../lib/outbound';
import { badRequest, notFound } from '../../lib/util';
import { testMessage } from '../build';
import { providers, unmaskConfig, validateProviderConfig } from '../providers';
import { PAGING_CHANNEL_TYPES } from '../send';
import { catalog, catalogCategories, catalogEntry } from './catalog';
import { channelDeliveries, channelHealth, loadHealthSettings, recordDelivery, saveHealthSettings, startHealthLoop } from './health';
import { buildPreview } from './preview';
import { SAMPLE_IDS, SAMPLE_LABELS, sampleMessage } from './samples';
import { TEMPLATE_VARIABLES } from './templates';
import type { Config, NotifyProvider } from './types';
import { setVoiceSecret, voiceAnswerXml } from './voice';

// /api/v1/notify: the channel catalog, live preview, one-click tests for unsaved configs,
// server-side validation, delivery health and the voice-call answer URL. Registered from
// channelRoutes, so it shares that module's scope.

const configBody = z.object({
  type: z.string().min(1).max(50),
  config: z.record(z.string(), z.unknown()).default({}),
  /** A saved channel whose stored secrets fill in masked values. */
  channelId: zId.optional(),
});

const previewBody = configBody.extend({ sample: z.enum(SAMPLE_IDS).default('triggered') });

const settingsBody = z
  .object({
    failureThreshold: z.number().int().min(1).max(50),
    noticeChannelIds: z.array(zId).max(50),
    noticeAdmins: z.boolean(),
    retentionDays: z.number().int().min(7).max(365),
  })
  .partial();

/** Required fields, URLs, then the channel's own rules (template syntax, formats ...). */
export function validateChannelConfig(type: string, config: Config): { error: string; field?: string } | null {
  const error = validateProviderConfig(type, config) ?? (providers[type] as NotifyProvider | undefined)?.validate?.(config) ?? null;
  if (!error) return null;
  const fields = providers[type]?.info.fields ?? [];
  const field = [...fields].sort((a, b) => b.label.length - a.label.length).find((f) => error.startsWith(f.label));
  const template = /^(Title|Body) template/.exec(error)?.[1];
  return { error, field: field?.key ?? (template ? `${template.toLowerCase()}Template` : undefined) };
}

export function notifyChannelRoutes(app: FastifyInstance, { ctx }: { ctx: Ctx }): void {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  setVoiceSecret(ctx.secret);
  const stop = startHealthLoop(ctx);
  app.addHook('onClose', async () => stop());

  /** The config to use: masked secrets are filled from the saved channel. */
  const resolve = async (body: z.infer<typeof configBody>) => {
    const entry = catalogEntry(body.type);
    if (!entry) throw badRequest(`Unknown channel type "${body.type}"`);
    if (!body.channelId) return { entry, config: body.config };
    const [saved] = await ctx.db.select().from(channels).where(eq(channels.id, body.channelId));
    if (!saved) throw notFound('Channel');
    if (saved.type !== body.type) throw badRequest('Channel type does not match');
    return { entry, config: unmaskConfig(saved.type, body.config, saved.config), saved };
  };

  app.get('/notify/catalog', viewer, async () => {
    const entries = catalog();
    return {
      categories: catalogCategories(entries),
      samples: SAMPLE_IDS.map((id) => ({ id, label: SAMPLE_LABELS[id] })),
      variables: TEMPLATE_VARIABLES,
      channels: entries,
    };
  });

  app.post('/notify/validate', admin, async (req) => {
    const { config, entry } = await resolve(parse(configBody, req.body));
    const problem = validateChannelConfig(entry.type, config);
    return problem ? { ok: false, ...problem } : { ok: true };
  });

  app.post('/notify/preview', admin, async (req) => {
    const body = parse(previewBody, req.body);
    const { entry, config } = await resolve(body);
    const settings = await loadSystemSettings(ctx.db);
    const msg = sampleMessage(body.sample, ctx.config.baseUrl);
    const result = buildPreview(entry, config, msg, { baseUrl: ctx.config.baseUrl, settings, pagingTypes: PAGING_CHANNEL_TYPES });
    const problem = validateChannelConfig(entry.type, config);
    return { ...result, sample: body.sample, ...(problem ? { error: problem.error, field: problem.field } : {}) };
  });

  // One-click test for saved and unsaved configs. Always 200 so the UI can show the error inline.
  app.post('/notify/test', admin, async (req) => {
    const body = parse(configBody, req.body);
    const { entry, config, saved } = await resolve(body);
    const problem = validateChannelConfig(entry.type, config);
    if (problem) return { ok: false, ...problem };
    const provider = providers[entry.type]!;
    const started = Date.now();
    let error: string | undefined;
    try {
      await provider.send(config, testMessage({ baseUrl: ctx.config.baseUrl, secret: ctx.secret }), {
        settings: await loadSystemSettings(ctx.db),
        baseUrl: ctx.config.baseUrl,
      });
    } catch (err) {
      error = sendErrorText(err).slice(0, 500);
    }
    const latencyMs = Date.now() - started;
    if (saved) {
      recordDelivery(ctx, { channelId: saved.id, source: 'test', kind: 'test', title: 'Test notification', ok: !error, error, latencyMs });
      await audit(ctx, req, 'test', 'channel', saved.id, { ok: !error });
    }
    return error ? { ok: false, error, latencyMs } : { ok: true, latencyMs };
  });

  app.get('/notify/health', viewer, async () => channelHealth(ctx));

  app.get('/notify/channels/:id/deliveries', viewer, async (req) => {
    const id = pid(req);
    const q = parse(
      z.object({ limit: z.coerce.number().int().min(1).max(500).optional(), before: z.coerce.number().int().positive().optional(), failed: z.enum(['1', 'true']).optional() }),
      req.query,
    );
    const [ch] = await ctx.db.select({ id: channels.id }).from(channels).where(eq(channels.id, id));
    if (!ch) throw notFound('Channel');
    return channelDeliveries(ctx, id, { limit: q.limit, before: q.before, failedOnly: Boolean(q.failed) });
  });

  app.get('/notify/settings', admin, async () => loadHealthSettings(ctx));

  app.put('/notify/settings', admin, async (req) => {
    const patch = parse(settingsBody, req.body);
    const next = await saveHealthSettings(ctx, patch);
    await audit(ctx, req, 'update', 'notify_settings', null, { fields: Object.keys(patch) });
    return next;
  });

  // Public: Plivo and Telnyx fetch call instructions here when the callee answers. The script
  // travels in a signed, expiring token, so this serves nothing that was not signed by Opsvorn.
  app.get('/notify/voice/answer', async (req, reply) => {
    const q = parse(z.object({ f: z.enum(['plivo', 'texml']), t: z.string().min(1).max(8192) }), req.query);
    const xml = voiceAnswerXml(q.f, q.t);
    if (!xml) return reply.code(410).type('text/plain').send('This call link has expired.');
    return reply.type('application/xml').send(xml);
  });
}
