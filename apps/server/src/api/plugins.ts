// Plugins (/api/v1/plugins): installed plugins, the marketplace of the configured registries, the
// review-then-install flow (upload, URL or registry; capability review, signature trust),
// enable/disable, settings and secrets, versions with rollback, logs, usage, data source queries,
// action and check test runs, team limits, auto-update channels and developer mode. Root routes
// serve the files of plugin UI panels (signed URLs, strict CSP, rendered in sandboxed iframes).
// Reads are for every member (team-limited plugins only for their teams); changes are for admins.
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasRole, requireRole, type AuthUser } from '../auth';
import { HttpError, badRequest, notFound } from '../lib/util';
import { registerPluginWidgets } from '../plugins/datasources';
import { AUTO_UPDATE, devDir, getPluginManager, type PluginManager, type PluginSource } from '../plugins/manager';
import { PLUGIN_ID_RE } from '../plugins/manifest';
import { MAX_PACKAGE_BYTES } from '../plugins/package';
import { ICON_CSP, PANEL_CSP } from '../plugins/panel-bridge';
import { fetchFromRegistry, fetchFromUrl, forgetRegistryCache, marketplace } from '../plugins/registry';
import { SandboxError } from '../plugins/sandbox/host';
import { VERSION } from '../version';
import { configPatchSchema, loadPluginsConfig, loadRegistries, registrySchema, saveRegistries, savePluginsConfig } from '../plugins/store';
import { audit, parse, type Routes } from './helpers';

const zPluginId = z.string().max(40).regex(PLUGIN_ID_RE, 'Invalid plugin id');
const zItemId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, 'Invalid id');
const zIdParams = z.object({ id: zPluginId });
const zItemParams = z.object({ id: zPluginId, item: zItemId });

const zReviewSource = z.union([
  z.object({ url: z.string().trim().min(1).max(2000) }).strict(),
  z
    .object({
      registry: z.string().trim().min(1).max(40),
      pluginId: zPluginId,
      version: z.string().trim().max(64).optional(),
    })
    .strict(),
]);

const zInstall = z
  .object({
    token: z.string().min(8).max(128),
    permissions: z.unknown().optional(),
    trustKey: z.boolean().optional(),
    enable: z.boolean().optional(),
  })
  .strict();

const zPatch = z
  .object({
    enabled: z.boolean().optional(),
    autoUpdate: z.enum(AUTO_UPDATE).optional(),
    teams: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  })
  .strict();

const zSecret = z.object({ value: z.string().max(10_000).nullable() }).strict();
const zRollback = z.object({ version: z.string().trim().min(1).max(64), permissions: z.unknown().optional() }).strict();
const zRegistries = z.object({ registries: z.array(registrySchema).max(20) }).strict();

const zTime = z.union([z.number().finite(), z.string().trim().min(1).max(40)]);
const zQuery = z
  .object({
    query: z.record(z.string(), z.unknown()).optional(),
    from: zTime.optional(),
    to: zTime.optional(),
    maxDataPoints: z.number().int().min(1).max(5000).optional(),
  })
  .strict();

export const pluginWidgetSchemas = {
  plugin_datasource: z.object({
    pluginId: zPluginId,
    datasourceId: zItemId,
    query: zQuery.shape.query.default({}),
    maxDataPoints: zQuery.shape.maxDataPoints,
  }),
  plugin_panel: z.object({ pluginId: zPluginId, panelId: zItemId }),
};

const zRunInput = z.object({ input: z.record(z.string(), z.unknown()).optional() }).strict();
const zCheckTest = z.object({ config: z.record(z.string(), z.unknown()).optional(), timeoutMs: z.number().int().min(1000).max(120_000).optional() }).strict();

const zLogs = z.object({
  level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const zMarketplace = z.object({
  q: z.string().max(200).optional(),
  category: z.string().max(60).optional(),
  registry: z.string().max(40).optional(),
  refresh: z.enum(['1', 'true', '0', 'false']).optional(),
});

function toMillis(v: number | string | undefined, fallback: number, name: string): number {
  if (v === undefined) return fallback;
  const n = typeof v === 'number' ? v : /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(n)) throw badRequest(`${name} must be epoch milliseconds or an ISO date`);
  return n;
}

/** Errors of plugin code become 4xx/5xx answers with the plugin's message. */
export async function sandboxed<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SandboxError) {
      const status = err.code === 'timeout' ? 504 : err.code === 'plugin' ? 422 : 503;
      throw new HttpError(status, `Plugin error: ${err.message}`);
    }
    throw err;
  }
}

const isAdmin = (req: FastifyRequest) => hasRole(req.user, 'admin');
const userOf = (req: FastifyRequest): AuthUser => req.user as AuthUser;

export const pluginsRoutes: Routes = (app, { ctx }) => {
  registerPluginWidgets();
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  const manager = async (): Promise<PluginManager> => {
    const m = getPluginManager(ctx);
    await m.ready();
    return m;
  };

  /** Non-admins only see plugins open to one of their teams (others look absent). */
  const assertVisible = async (m: PluginManager, req: FastifyRequest, id: string) => {
    if (isAdmin(req)) return;
    if (!(await m.canUse(userOf(req), id))) throw notFound('Plugin');
  };

  app.addHook('onReady', async () => {
    await getPluginManager(ctx).ready();
  });
  app.addHook('onClose', async () => {
    await getPluginManager(ctx).close();
  });

  app.addContentTypeParser(
    ['application/octet-stream', 'application/gzip', 'application/x-gzip', 'application/vnd.opsvorn.plugin'],
    { parseAs: 'buffer', bodyLimit: MAX_PACKAGE_BYTES + 65_536 },
    (_req, body, done) => done(null, body),
  );

  // ---------------------------------------------------------------- lists

  app.get('/plugins', viewer, async (req) => {
    const m = await manager();
    return { plugins: await m.list(userOf(req)), killSwitch: m.killed, devMode: devDir() !== null, opsvornVersion: VERSION };
  });

  app.get('/plugins/contributions', viewer, async (req) => (await manager()).contributions(userOf(req)));

  app.get('/plugins/marketplace', viewer, async (req) => {
    const q = parse(zMarketplace, req.query);
    const m = await manager();
    const refresh = isAdmin(req) && (q.refresh === '1' || q.refresh === 'true');
    return marketplace(ctx, m.installedVersions(), { q: q.q, category: q.category, registry: q.registry, refresh });
  });

  // ---------------------------------------------------------------- admin settings

  app.get('/plugins/config', admin, async () => {
    const m = await manager();
    return {
      config: await loadPluginsConfig(ctx),
      registries: await loadRegistries(ctx),
      killSwitch: m.killed,
      devDir: devDir(),
      opsvornVersion: VERSION,
    };
  });

  app.put('/plugins/config', admin, async (req) => {
    const patch = parse(configPatchSchema, req.body);
    const config = await savePluginsConfig(ctx, patch);
    await (await manager()).reconcile();
    await audit(ctx, req, 'plugin.config', 'plugin_config', null, {
      changed: Object.keys(patch),
      allowUnsigned: config.allowUnsigned,
      trustedKeys: config.trustedKeys.map((k) => `${k.name} (${k.id})`),
      privateHosts: config.privateHosts,
    });
    return { config };
  });

  app.put('/plugins/registries', admin, async (req) => {
    const { registries } = parse(zRegistries, req.body);
    const ids = new Set<string>();
    for (const r of registries) {
      if (ids.has(r.id)) throw badRequest(`Registry id ${r.id} is used twice`);
      ids.add(r.id);
    }
    await saveRegistries(ctx, registries);
    forgetRegistryCache(ctx);
    await audit(ctx, req, 'plugin.registries', 'plugin_config', null, { registries: registries.map((r) => `${r.id}: ${r.url}`) });
    return { registries };
  });

  // ---------------------------------------------------------------- install

  app.post('/plugins/review', { ...admin, bodyLimit: MAX_PACKAGE_BYTES + 65_536 }, async (req) => {
    const m = await manager();
    let buf: Buffer;
    let source: PluginSource;
    if (Buffer.isBuffer(req.body)) {
      if (!req.body.length) throw badRequest('The upload is empty');
      buf = req.body;
      source = { kind: 'upload' };
    } else {
      const body = parse(zReviewSource, req.body);
      ({ buf, source } = 'url' in body ? await fetchFromUrl(ctx, body.url) : await fetchFromRegistry(ctx, body.registry, body.pluginId, body.version));
    }
    return m.review(buf, source);
  });

  app.post('/plugins/install', admin, async (req) => {
    const body = parse(zInstall, req.body);
    const m = await manager();
    const res = await m.install(body, { id: userOf(req).id });
    await audit(ctx, req, res.upgraded ? 'plugin.upgrade' : 'plugin.install', 'plugin', res.plugin.id, {
      name: res.plugin.name,
      version: res.plugin.version,
      from: res.from,
      source: res.plugin.source,
      signature: res.plugin.signature,
      permissions: res.plugin.permissions.map((p) => p.text),
      trustedKey: body.trustKey === true,
    });
    return res;
  });

  app.get('/plugins/dev', admin, async () => (await manager()).devList());

  app.post('/plugins/dev/load', admin, async (req) => {
    const { folder } = parse(z.object({ folder: z.string().min(1).max(100) }).strict(), req.body);
    const m = await manager();
    const res = await m.devLoad(folder, { id: userOf(req).id });
    await audit(ctx, req, 'plugin.dev.load', 'plugin', res.plugin.id, { folder, version: res.plugin.version, from: res.from, permissions: res.plugin.permissions.map((p) => p.text) });
    return res;
  });

  // ---------------------------------------------------------------- one plugin

  app.get('/plugins/:id', viewer, async (req) => {
    const { id } = parse(zIdParams, req.params);
    const m = await manager();
    await assertVisible(m, req, id);
    return m.detail(id);
  });

  app.get('/plugins/:id/icon', viewer, async (req, reply) => {
    const { id } = parse(zIdParams, req.params);
    const m = await manager();
    const icon = m.icon(id);
    if (!icon) throw notFound('Icon');
    return reply.header('content-security-policy', ICON_CSP).header('cache-control', 'private, max-age=3600').type(icon.type).send(icon.body);
  });

  app.patch('/plugins/:id', admin, async (req) => {
    const { id } = parse(zIdParams, req.params);
    const body = parse(zPatch, req.body);
    const m = await manager();
    const before = await m.summary(id);
    if (body.teams !== undefined) await m.setTeams(id, body.teams);
    if (body.autoUpdate !== undefined) await m.setAutoUpdate(id, body.autoUpdate);
    if (body.enabled !== undefined && body.enabled !== before.enabled) {
      await m.setEnabled(id, body.enabled);
      await audit(ctx, req, body.enabled ? 'plugin.enable' : 'plugin.disable', 'plugin', id, { version: before.version });
    }
    const after = await m.summary(id);
    if (body.teams !== undefined || body.autoUpdate !== undefined) {
      await audit(ctx, req, 'plugin.update', 'plugin', id, {
        ...(body.teams !== undefined ? { teams: after.teams, previousTeams: before.teams } : {}),
        ...(body.autoUpdate !== undefined ? { autoUpdate: after.autoUpdate, previousAutoUpdate: before.autoUpdate } : {}),
      });
    }
    return after;
  });

  app.put('/plugins/:id/settings', admin, async (req) => {
    const { id } = parse(zIdParams, req.params);
    const body = parse(z.record(z.string(), z.unknown()), req.body);
    const m = await manager();
    const detail = await m.updateSettings(id, body);
    await audit(ctx, req, 'plugin.settings', 'plugin', id, { keys: Object.keys(body) });
    return detail;
  });

  app.put('/plugins/:id/secrets/:name', admin, async (req) => {
    const { id, name } = parse(z.object({ id: zPluginId, name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Invalid secret name') }), req.params);
    const { value } = parse(zSecret, req.body);
    const m = await manager();
    const detail = await m.setSecret(id, name, value);
    await audit(ctx, req, value === null ? 'plugin.secret.clear' : 'plugin.secret.set', 'plugin', id, { name });
    return detail;
  });

  app.post('/plugins/:id/rollback', admin, async (req) => {
    const { id } = parse(zIdParams, req.params);
    const body = parse(zRollback, req.body);
    const m = await manager();
    const res = await m.rollback(id, body.version, body.permissions, { id: userOf(req).id });
    await audit(ctx, req, 'plugin.rollback', 'plugin', id, { from: res.from, to: res.plugin.version, permissions: res.plugin.permissions.map((p) => p.text) });
    return res;
  });

  app.post('/plugins/:id/restart', admin, async (req) => {
    const { id } = parse(zIdParams, req.params);
    const m = await manager();
    const res = await m.restart(id);
    await audit(ctx, req, 'plugin.restart', 'plugin', id, { version: res.version });
    return res;
  });

  app.delete('/plugins/:id', admin, async (req) => {
    const { id } = parse(zIdParams, req.params);
    const { force } = parse(z.object({ force: z.enum(['1', 'true', '0', 'false']).optional() }), req.query);
    const m = await manager();
    const res = await m.uninstall(id, force === '1' || force === 'true');
    await audit(ctx, req, 'plugin.uninstall', 'plugin', id, { name: res.name, version: res.version, forced: force === '1' || force === 'true' });
    return { ok: true, ...res };
  });

  app.get('/plugins/:id/logs', admin, async (req) => {
    const { id } = parse(zIdParams, req.params);
    const q = parse(zLogs, req.query);
    const m = await manager();
    await m.summary(id);
    return { logs: await m.logs(id, q) };
  });

  app.get('/plugins/:id/usage', viewer, async (req) => {
    const { id } = parse(zIdParams, req.params);
    const { hours } = parse(z.object({ hours: z.coerce.number().int().min(1).max(720).optional() }), req.query);
    const m = await manager();
    await assertVisible(m, req, id);
    await m.summary(id);
    return m.usage(id, hours ?? 24);
  });

  app.post('/plugins/:id/datasources/:item/query', viewer, async (req) => {
    const { id, item } = parse(zItemParams, req.params);
    const body = parse(zQuery, req.body);
    const m = await manager();
    await m.assertCanUse(userOf(req), id);
    const now = Date.now();
    const to = toMillis(body.to, now, 'to');
    const from = toMillis(body.from, to - 3_600_000, 'from');
    const started = Date.now();
    const result = await sandboxed(() => m.queryDatasource(id, item, { query: body.query, from, to, maxDataPoints: body.maxDataPoints }));
    return { result, tookMs: Date.now() - started };
  });

  app.post('/plugins/:id/checks/:item/test', admin, async (req) => {
    const { id, item } = parse(zItemParams, req.params);
    const body = parse(zCheckTest, req.body);
    const m = await manager();
    if (!m.has(id)) throw badRequest(`Plugin ${id} is not installed or is disabled`);
    return m.runCheck(id, item, body.config ?? {}, body.timeoutMs ?? 0);
  });

  app.post('/plugins/:id/actions/:item/run', admin, async (req) => {
    const { id, item } = parse(zItemParams, req.params);
    const body = parse(zRunInput, req.body);
    const m = await manager();
    if (!m.has(id)) throw badRequest(`Plugin ${id} is not installed or is disabled`);
    const started = Date.now();
    // ctx.run stays null: the action is not part of a workflow run (the audit log records who ran it).
    const output = await sandboxed(() => m.runAction(id, item, body.input ?? {}, { timeoutMs: 60_000 }));
    await audit(ctx, req, 'plugin.action.run', 'plugin', id, { action: item, inputKeys: Object.keys(body.input ?? {}) });
    return { output, tookMs: Date.now() - started };
  });
};

export const pluginsRootRoutes: Routes = (app, { ctx }) => {
  // Files of plugin UI panels. The token in the path is signed per plugin version and expires,
  // because a sandboxed frame has an opaque origin and gets no session cookie for its assets.
  app.get('/plugins/:id/ui/:token/*', async (req, reply) => {
    const params = req.params as { id?: string; token?: string; '*'?: string };
    const id = String(params.id ?? '');
    if (!PLUGIN_ID_RE.test(id)) return reply.code(404).send({ error: 'Not found' });
    const rel = params['*'] || 'index.html';
    const m = getPluginManager(ctx);
    await m.ready();
    const asset = await m.panelAsset(id, String(params.token ?? ''), rel);
    if (!asset) return reply.code(404).header('content-security-policy', PANEL_CSP).send({ error: 'Not found' });
    return reply
      .header('content-security-policy', PANEL_CSP)
      .header('x-frame-options', 'SAMEORIGIN')
      .header('cache-control', 'private, max-age=3600')
      .type(asset.type)
      .send(asset.body);
  });
};
