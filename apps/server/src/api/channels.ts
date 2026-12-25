import { asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { hasRole, requireRole } from '../auth';
import { channels } from '../db/schema';
import { loadSystemSettings } from '../engine/context';
import { sendErrorText } from '../lib/outbound';
import { badRequest, notFound } from '../lib/util';
import { testMessage } from '../notify/build';
import { notifyChannelRoutes } from '../notify/channels/routes';
import { maskConfig, providerInfos, providers, setupIssue, unmaskConfig, validateProviderConfig } from '../notify/providers';
import { audit, parse, pid, type Routes } from './helpers';

const channelSchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.string().min(1).max(50),
  config: z.record(z.string(), z.unknown()).default({}),
  enabled: z.boolean().optional(),
});

// Explicit rather than channelSchema.partial(): Zod 4 still applies config's default inside partial(),
// so a PATCH without config would replace the stored config with {}.
const channelPatchSchema = z.object({
  name: channelSchema.shape.name.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
});

export const channelRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  const load = async (id: string) => {
    const [c] = await ctx.db.select().from(channels).where(eq(channels.id, id));
    if (!c) throw notFound('Channel');
    return c;
  };
  const present = (c: typeof channels.$inferSelect, canSee: boolean) => ({
    ...c,
    config: canSee ? maskConfig(c.type, c.config) : {},
  });

  app.get('/providers', viewer, async () => {
    const settings = await loadSystemSettings(ctx.db);
    return providerInfos().map((p) => ({ ...p, issue: setupIssue(p.type, settings) }));
  });

  app.get('/channels', viewer, async (req) => {
    const list = await ctx.db.select().from(channels).orderBy(asc(channels.name));
    const canSee = hasRole(req.user, 'admin');
    return list.map((c) => present(c, canSee));
  });

  app.get('/channels/:id', viewer, async (req) => present(await load(pid(req)), hasRole(req.user, 'admin')));

  app.post('/channels', admin, async (req) => {
    const body = parse(channelSchema, req.body);
    const error = validateProviderConfig(body.type, body.config);
    if (error) throw badRequest(error);
    const [c] = await ctx.db.insert(channels).values(body).returning();
    await audit(ctx, req, 'create', 'channel', c!.id, { name: c!.name, type: c!.type });
    return present(c!, true);
  });

  app.patch('/channels/:id', admin, async (req) => {
    const c = await load(pid(req));
    const body = parse(channelPatchSchema, req.body);
    const config = body.config ? unmaskConfig(c.type, body.config, c.config) : c.config;
    const error = validateProviderConfig(c.type, config);
    if (error) throw badRequest(error);
    const [updated] = await ctx.db
      .update(channels)
      .set({ ...(body.name ? { name: body.name } : {}), ...(body.enabled !== undefined ? { enabled: body.enabled } : {}), config })
      .where(eq(channels.id, c.id))
      .returning();
    await audit(ctx, req, 'update', 'channel', c.id, { fields: Object.keys(body) });
    return present(updated!, true);
  });

  app.delete('/channels/:id', admin, async (req) => {
    const c = await load(pid(req));
    await ctx.db.delete(channels).where(eq(channels.id, c.id));
    // Drop dangling references from monitors and escalation steps.
    await ctx.db.execute(sql`update monitors set channel_ids = channel_ids - ${c.id}::text where channel_ids @> jsonb_build_array(${c.id}::text)`);
    await ctx.db.execute(sql`
      update escalation_steps set targets = coalesce(
        (select jsonb_agg(t) from jsonb_array_elements(targets) t where not (t->>'type' = 'channel' and t->>'id' = ${c.id}::text)), '[]'::jsonb)
      where targets @> jsonb_build_array(jsonb_build_object('type', 'channel', 'id', ${c.id}::text))`);
    await audit(ctx, req, 'delete', 'channel', c.id, { name: c.name });
    return { ok: true };
  });

  app.post('/channels/:id/test', admin, async (req) => {
    const c = await load(pid(req));
    const provider = providers[c.type];
    if (!provider) return { ok: false, error: `Unknown provider type "${c.type}"` };
    try {
      await provider.send(c.config, testMessage({ baseUrl: ctx.config.baseUrl, secret: ctx.secret }), {
        settings: await loadSystemSettings(ctx.db),
        baseUrl: ctx.config.baseUrl,
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: sendErrorText(err) };
    }
  });

  notifyChannelRoutes(app, { ctx });
};
