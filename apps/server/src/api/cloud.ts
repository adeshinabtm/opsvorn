// Cloud accounts shared by the AWS, Google Cloud and Azure integrations. Provider-specific routes
// (setup templates, push endpoints) live in each provider area's own module.
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { cloudAccounts } from '../db/schema';
import { notFound } from '../lib/util';
import { CLOUD_ACCOUNT_PROVIDERS, type CloudAccount, type CloudAccountCheck, type CloudAccountProvider } from '../shared/cloud';
import {
  loadCloudAccount,
  mergeSecrets,
  openSecrets,
  requireModule,
  sealSecrets,
  toCloudAccount,
  validateAccount,
} from '../telemetry/cloud/accounts';
import { cloudPoller } from '../telemetry/cloud/poller';
import { registerCloudModules } from '../telemetry/cloud/modules';
import { audit, parse, pid, type Routes, zId } from './helpers';

const zProvider = z.enum(CLOUD_ACCOUNT_PROVIDERS);
const zTags = z.record(z.string().min(1).max(100), z.string().max(200)).refine((t) => Object.keys(t).length <= 50, 'At most 50 tags');
const zSecretPatch = z.record(z.string().min(1).max(100), z.string().max(20_000).nullable());

const createSchema = z.object({
  provider: zProvider,
  name: z.string().trim().min(1).max(200),
  externalId: z.string().trim().max(200).nullish(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  secrets: zSecretPatch.optional(),
  tags: zTags.optional(),
});
const updateSchema = createSchema.omit({ provider: true }).partial();
const testSchema = createSchema
  .partial({ name: true, provider: true })
  .extend({ id: zId.optional() })
  .refine((v) => v.id || v.provider, 'Either provider or id is required');

export const cloudRoutes: Routes = (app, { ctx }) => {
  registerCloudModules();
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  async function load(id: string) {
    const row = await loadCloudAccount(ctx, id);
    if (!row) throw notFound('Cloud account');
    return row;
  }

  app.get('/cloud/accounts', viewer, async (req): Promise<CloudAccount[]> => {
    const { provider } = parse(z.object({ provider: zProvider.optional() }), req.query);
    const rows = await ctx.db
      .select()
      .from(cloudAccounts)
      .where(provider ? eq(cloudAccounts.provider, provider) : undefined)
      .orderBy(asc(cloudAccounts.provider), asc(cloudAccounts.name));
    return rows.map((r) => toCloudAccount(ctx, r));
  });

  app.get('/cloud/accounts/:id', viewer, async (req) => toCloudAccount(ctx, await load(pid(req))));

  app.post('/cloud/accounts', admin, async (req): Promise<CloudAccount> => {
    const input = parse(createSchema, req.body);
    const module = requireModule(input.provider);
    const { config, secrets } = validateAccount(ctx, module, input.config ?? {}, mergeSecrets({}, input.secrets));
    const externalId = input.externalId || module.externalId?.(config, secrets) || null;
    const [row] = await ctx.db
      .insert(cloudAccounts)
      .values({
        provider: input.provider,
        name: input.name,
        externalId,
        enabled: input.enabled ?? true,
        config,
        secrets: sealSecrets(ctx, secrets),
        tags: input.tags ?? {},
        createdBy: req.user!.id,
      })
      .returning();
    await audit(ctx, req, 'create', 'cloud_account', row!.id, { provider: input.provider, name: input.name });
    return toCloudAccount(ctx, row!);
  });

  app.patch('/cloud/accounts/:id', admin, async (req): Promise<CloudAccount> => {
    const id = pid(req);
    const input = parse(updateSchema, req.body);
    const row = await load(id);
    const module = requireModule(row.provider as CloudAccountProvider);
    const stored = input.secrets ? openSecrets(ctx, row.secrets) : null;
    const { config, secrets } = validateAccount(
      ctx,
      module,
      input.config ?? row.config,
      stored ? mergeSecrets(stored, input.secrets) : (input.config ? openSecrets(ctx, row.secrets) : {}),
    );
    const [updated] = await ctx.db
      .update(cloudAccounts)
      .set({
        ...(input.name !== undefined && { name: input.name }),
        ...(input.externalId !== undefined && { externalId: input.externalId || module.externalId?.(config, secrets) || null }),
        ...(input.enabled !== undefined && { enabled: input.enabled }),
        ...(input.config !== undefined && { config }),
        ...(input.secrets !== undefined && { secrets: sealSecrets(ctx, secrets) }),
        ...(input.tags !== undefined && { tags: input.tags }),
        // Any change re-arms polling right away and clears a stale error.
        status: 'pending',
        lastError: null,
        nextPollAt: null,
        updatedAt: new Date(),
      })
      .where(eq(cloudAccounts.id, id))
      .returning();
    await audit(ctx, req, 'update', 'cloud_account', id, { provider: row.provider, name: updated!.name });
    return toCloudAccount(ctx, updated!);
  });

  app.delete('/cloud/accounts/:id', admin, async (req) => {
    const id = pid(req);
    const row = await load(id);
    await ctx.db.delete(cloudAccounts).where(and(eq(cloudAccounts.id, id)));
    await audit(ctx, req, 'delete', 'cloud_account', id, { provider: row.provider, name: row.name });
    return { ok: true };
  });

  /** Tests settings and credentials without saving; `id` reuses a saved account's credentials. */
  app.post('/cloud/accounts/test', admin, async (req): Promise<CloudAccountCheck> => {
    const input = parse(testSchema, req.body);
    const saved = input.id ? await load(input.id) : undefined;
    const provider = (saved?.provider as CloudAccountProvider | undefined) ?? input.provider!;
    const module = requireModule(provider);
    if (!module.test) return { ok: true, message: 'This provider pushes data to Opsvorn; there is nothing to test from here.' };
    const { config, secrets } = validateAccount(
      ctx,
      module,
      input.config ?? saved?.config ?? {},
      mergeSecrets(saved ? openSecrets(ctx, saved.secrets) : {}, input.secrets),
    );
    const now = new Date().toISOString();
    return module.test(
      ctx,
      {
        id: saved?.id ?? '',
        provider,
        name: input.name ?? saved?.name ?? 'test',
        externalId: input.externalId ?? saved?.externalId ?? module.externalId?.(config, secrets) ?? null,
        enabled: true,
        config,
        secrets,
        tags: input.tags ?? saved?.tags ?? {},
        status: 'pending',
        lastError: null,
        lastPolledAt: null,
        lastDataAt: null,
        nextPollAt: null,
        polled: Boolean(module.poll),
        createdAt: now,
        updatedAt: now,
      },
      AbortSignal.timeout(module.timeoutMs ?? 30_000),
    );
  });

  /** Polls an account now and returns the outcome. */
  app.post('/cloud/accounts/:id/poll', responder, async (req) => {
    const row = await load(pid(req));
    requireModule(row.provider as CloudAccountProvider);
    const result = await cloudPoller(ctx).run(row);
    return { result, account: toCloudAccount(ctx, (await loadCloudAccount(ctx, row.id))!) };
  });

};
