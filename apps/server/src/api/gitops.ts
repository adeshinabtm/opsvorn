import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasRole, RateLimiter, requireRole } from '../auth';
import { gitopsBindings, gitopsSources, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { deleteResource } from '../gitops/delete';
import { documentsInputSchema, parseDocuments } from '../gitops/documents';
import { checkDrift, driftSummary } from '../gitops/drift';
import { computePlan, type PlanOptions, type Scope } from '../gitops/engine';
import { exportFiles, exportResources, renderExport } from '../gitops/export';
import type { ImportResult } from '../gitops/importers/common';
import { FILE_IMPORTERS } from '../gitops/importers/files';
import { importUptimeKuma } from '../gitops/importers/uptimekuma';
import { ApiCallError, ioForRequest, setGitopsApp } from '../gitops/io';
import { ensureKinds } from '../gitops/kinds/index';
import { driftReport, findBinding, managedCounts, managedInfo, managedList, releaseBinding, resourceList } from '../gitops/managed';
import { buildOpenApi, describeRoute } from '../gitops/openapi';
import { applyAndStore, applyStoredPlan, discardPlan, getPlan, hasWork, listPlans, planAndStore, planView, type PlanRow, type PlanView, type RunMeta } from '../gitops/plans';
import { findKind } from '../gitops/registry';
import { bundleSchema, kindCatalog, kindDocumentSchema } from '../gitops/schema';
import { createSecret, deleteSecret, listSecrets, parseSecretRefEntry, SECRET_NAME_RE, sealJson, secretBodySchema, secretPatchSchema, updateSecret, upsertSecret } from '../gitops/secrets';
import {
  createSource,
  deleteSource,
  fetchSnapshot,
  getSource,
  listSources,
  normalizeConfig,
  settleSourcePlan,
  sourceBodySchema,
  sourcePatchSchema,
  sourceView,
  syncSource,
  updateSource,
  verifyWebhook,
  webhookRelevant,
  type SourceRow,
} from '../gitops/sources';
import type { PlanResult } from '../gitops/types';
import { validateDocuments } from '../gitops/validate';
import { badRequest, conflict, errorMessage, forbidden, HttpError, notFound } from '../lib/util';
import { ROLE_RANK } from '../shared/types';
import { audit, clampInt, parse, pid, UUID_RE, zId, type Routes } from './helpers';

ensureKinds();

/** Document bodies (plan, apply, validate, import) can be much larger than ordinary API requests. */
const DOC_BODY_LIMIT = 16 * 1024 * 1024;
const WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024;

const csv = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v])
    .flatMap((x) => String(x).split(','))
    .map((x) => x.trim())
    .filter(Boolean);

/** tools/opsvornctl/opsvornctl.mjs of this checkout (OPSVORNCTL_PATH overrides it). */
const opsvornctlPath = () => process.env.OPSVORNCTL_PATH || fileURLToPath(new URL('../../../../tools/opsvornctl/opsvornctl.mjs', import.meta.url));
let opsvornctlCache: { path: string; mtimeMs: number; data: Buffer; etag: string; version: string } | null = null;

async function loadOpsvornctl() {
  const path = opsvornctlPath();
  let mtimeMs: number;
  let data: Buffer;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
    if (opsvornctlCache?.path === path && opsvornctlCache.mtimeMs === mtimeMs) return opsvornctlCache;
    data = await readFile(path);
  } catch {
    throw new HttpError(404, 'opsvornctl is not available on this server (set OPSVORNCTL_PATH)');
  }
  const version = /export const VERSION = '([^']+)'/.exec(data.toString('utf8', 0, 4096))?.[1] ?? 'unknown';
  opsvornctlCache = { path, mtimeMs, data, version, etag: `"${createHash('sha256').update(data).digest('hex').slice(0, 32)}"` };
  return opsvornctlCache;
}

/** Query flags: absent → default, `?x` or `?x=true|1|yes` → true. */
const flag = (v: unknown, def = false) => (v === undefined ? def : v === '' || v === true || v === 'true' || v === '1' || v === 'yes');

/** Where a request comes from, recorded on plans and bindings. */
function originOf(req: FastifyRequest): string {
  const client = req.headers['x-opsvorn-client'];
  if (typeof client === 'string' && /^opsvornctl\b/i.test(client)) return 'cli';
  return req.user?.via === 'session' ? 'ui' : 'api';
}

/** In-process API failures keep their 4xx status; anything else is a bad gateway, never a bare 500. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiCallError) throw new HttpError(err.status >= 400 && err.status < 500 ? err.status : 502, err.message);
    throw err;
  }
}

/** Canonical kind names; unknown names are a 400. */
function kindNames(v: unknown): string[] {
  const out: string[] = [];
  for (const n of csv(v)) {
    const k = findKind(n);
    if (!k) throw badRequest(`Unknown resource kind "${n}"`);
    if (!out.includes(k.kind)) out.push(k.kind);
  }
  return out;
}

const runFields = {
  /** Delete managed resources that are no longer defined (only the kinds in the documents, or pruneKinds). */
  prune: z.boolean().optional(),
  pruneKinds: z.array(z.string().max(100)).max(100).optional(),
  /** Take over resources that another source manages. */
  takeOver: z.boolean().optional(),
  /** Values for `envRef` references (the server never reads its own environment for them). */
  env: z.record(z.string().max(200), z.string().max(64_000)).optional(),
  commit: z.string().max(200).optional(),
  ref: z.string().max(500).optional(),
  commitMessage: z.string().max(5000).optional(),
  commitAuthor: z.string().max(500).optional(),
};
const planBodySchema = documentsInputSchema.extend({
  ...runFields,
  /** false: return the plan without storing it (`opsvornctl diff`). */
  save: z.boolean().optional(),
});
const applyBodySchema = documentsInputSchema.extend({
  ...runFields,
  /** Apply this stored plan instead of documents. */
  planId: zId.optional(),
  /** Plan only; nothing is stored or changed. */
  dryRun: z.boolean().optional(),
});
type RunBody = z.infer<typeof planBodySchema>;

const runOptions = (body: RunBody): PlanOptions => ({
  prune: body.prune ?? false,
  pruneKinds: body.pruneKinds?.length ? kindNames(body.pruneKinds) : undefined,
  takeOver: body.takeOver ?? false,
  env: body.env,
});

const runMeta = (req: FastifyRequest, body: RunBody): RunMeta => ({
  trigger: originOf(req),
  commit: body.commit ?? null,
  commitMessage: body.commitMessage ?? null,
  commitAuthor: body.commitAuthor ?? null,
  ref: body.ref ?? null,
});

const scopeOf = (req: FastifyRequest, body: RunBody): Scope => ({
  sourceId: null,
  origin: originOf(req),
  commit: body.commit ?? null,
  userId: req.user!.id,
  role: req.user!.role,
});

/** A plan that was computed but not stored (`save: false`, `dryRun`). */
const transientPlan = (r: PlanResult, scope: Scope) => ({
  id: null,
  transient: true,
  sourceId: null,
  origin: scope.origin,
  commit: scope.commit ?? null,
  status: r.errors.length ? 'invalid' : hasWork(r) ? 'planned' : 'noop',
  ...r,
});

interface Names {
  users: Map<string, string>;
  sources: Map<string, string>;
}

async function nameMaps(ctx: Ctx, plans: Array<Pick<PlanView, 'createdBy' | 'appliedBy'>>): Promise<Names> {
  const ids = [...new Set(plans.flatMap((p) => [p.createdBy, p.appliedBy]).filter((x): x is string => !!x))];
  const userRows = ids.length ? await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : [];
  const srcRows = await ctx.db.select({ id: gitopsSources.id, name: gitopsSources.name }).from(gitopsSources);
  return { users: new Map(userRows.map((u) => [u.id, u.name])), sources: new Map(srcRows.map((s) => [s.id, s.name])) };
}

const userRef = (names: Names, id: string | null) => (id ? { id, name: names.users.get(id) ?? 'Deleted user' } : null);

/** Plan list entry: no change details, just what a history row shows. */
function briefPlan(p: PlanView, names: Names) {
  return {
    id: p.id,
    sourceId: p.sourceId,
    sourceName: p.sourceId ? (names.sources.get(p.sourceId) ?? null) : null,
    origin: p.origin,
    status: p.status,
    trigger: p.trigger,
    commit: p.commit,
    commitMessage: p.commitMessage,
    commitAuthor: p.commitAuthor,
    ref: p.ref,
    prune: p.prune,
    summary: p.summary,
    error: p.error,
    errorCount: p.errors.length,
    warningCount: p.warnings.length,
    createdBy: userRef(names, p.createdBy),
    appliedBy: userRef(names, p.appliedBy),
    createdAt: p.createdAt,
    appliedAt: p.appliedAt,
  };
}

async function fullPlan(ctx: Ctx, row: PlanRow) {
  const names = await nameMaps(ctx, [row]);
  const v = planView(row);
  return { ...v, sourceName: v.sourceId ? (names.sources.get(v.sourceId) ?? null) : null, createdByUser: userRef(names, v.createdBy), appliedByUser: userRef(names, v.appliedBy) };
}

async function briefPlans(ctx: Ctx, plans: PlanView[]) {
  const names = await nameMaps(ctx, plans);
  return plans.map((p) => briefPlan(p, names));
}

/** Credentials embedded in a source URL are only shown to admins. */
function maskConfig(config: Record<string, unknown>): Record<string, unknown> {
  if (typeof config.url !== 'string') return config;
  try {
    const u = new URL(config.url);
    if (!u.username && !u.password) return config;
    u.username = '***';
    u.password = '';
    return { ...config, url: u.toString() };
  } catch {
    return config;
  }
}

async function sourceViews(ctx: Ctx, req: FastifyRequest, rows: SourceRow[]) {
  const bindings = await ctx.db.select({ sourceId: gitopsBindings.sourceId, status: gitopsBindings.driftStatus }).from(gitopsBindings);
  const counts = new Map<string, { managed: number; drifted: number }>();
  for (const b of bindings) {
    if (!b.sourceId) continue;
    const c = counts.get(b.sourceId) ?? { managed: 0, drifted: 0 };
    c.managed++;
    if (b.status === 'drifted' || b.status === 'missing') c.drifted++;
    counts.set(b.sourceId, c);
  }
  const admin = hasRole(req.user, 'admin');
  return rows.map((r) => {
    const v = sourceView(ctx, r);
    return { ...v, config: admin ? v.config : maskConfig(v.config), ...(counts.get(r.id) ?? { managed: 0, drifted: 0 }) };
  });
}

/** Which managed resources reference each stored secret (from the secret references of their last apply). */
async function secretUsage(ctx: Ctx): Promise<Map<string, Array<{ kind: string; name: string; keys: string[] }>>> {
  const rows = await ctx.db.select({ kind: gitopsBindings.kind, name: gitopsBindings.name, refs: gitopsBindings.secretRefs }).from(gitopsBindings);
  const out = new Map<string, Array<{ kind: string; name: string; keys: string[] }>>();
  for (const r of rows) {
    const keys = new Map<string, string[]>();
    for (const raw of r.refs ?? []) {
      const ref = parseSecretRefEntry(raw);
      if (ref && !keys.get(ref.name)?.includes(ref.key)) keys.set(ref.name, [...(keys.get(ref.name) ?? []), ref.key]);
    }
    for (const [name, ks] of keys) out.set(name, [...(out.get(name) ?? []), { kind: r.kind, name: r.name, keys: ks.sort() }]);
  }
  return out;
}

async function importResponse(ctx: Ctx, req: FastifyRequest, result: ImportResult, store: boolean) {
  const stored: Array<{ name: string; keys: string[]; created: boolean }> = [];
  if (store && result.secrets.length) {
    if (!hasRole(req.user, 'admin')) throw forbidden('Storing imported secrets requires the admin role');
    const byName = new Map<string, Record<string, string>>();
    for (const s of result.secrets) byName.set(s.name, { ...(byName.get(s.name) ?? {}), [s.key]: s.value });
    for (const [name, data] of byName) {
      const r = await upsertSecret(ctx, name, { data }, req.user!.id);
      stored.push({ name, keys: Object.keys(data).sort(), created: r.created });
    }
    await audit(ctx, req, 'gitops.secret.import', 'gitops_secret', null, { format: result.format, secrets: stored.map((s) => ({ name: s.name, keys: s.keys })) });
  }
  return {
    format: result.format,
    documents: result.documents,
    yaml: result.yaml,
    counts: result.counts,
    todos: result.todos,
    skipped: result.skipped,
    // Values never leave the server: only where they would go.
    secrets: result.secrets.map(({ name, key }) => ({ name, key })),
    secretsStored: stored,
  };
}

function convert(fn: () => ImportResult): ImportResult {
  try {
    return fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw badRequest(errorMessage(err));
  }
}

const kumaBodySchema = z.object({
  /** The Uptime Kuma backup JSON (Settings → Backup → Export), as an object or a string. */
  backup: z.unknown(),
  /** Name of the Opsvorn secret for notification and monitor credentials. */
  secretName: z.string().regex(SECRET_NAME_RE).optional(),
  /** Admins: store the credentials found in the backup in that secret. */
  storeSecrets: z.boolean().optional(),
});
const filesBodySchema = z.object({
  /** The exported files as text. The kind of each file is recognized from its content. */
  files: z.array(z.object({ name: z.string().max(500).optional(), text: z.string() })).min(1).max(500),
  /** Contact point, receiver, label (`team=payments`), `default` or a Datadog `@handle` without its @ → Opsvorn NotificationChannel name. */
  channelMap: z.record(z.string().max(200), z.string().max(253)).optional(),
  /** How Prometheus metrics reach Opsvorn. Scraped histograms are stored as distributions. */
  metricsFrom: z.enum(['remote_write', 'scrape']).optional(),
  /** Name of the Opsvorn secret for credentials found in the files. */
  secretName: z.string().regex(SECRET_NAME_RE).optional(),
  /** Admins: store those credentials in that secret. */
  storeSecrets: z.boolean().optional(),
});
const driftCheckSchema = z.object({ sourceId: zId.nullable().optional(), kinds: z.array(z.string().max(100)).max(50).optional() });
const syncBodySchema = z.object({ force: z.boolean().optional(), wait: z.boolean().optional() }).optional();
const sourceTestSchema = sourcePatchSchema.required({ type: true });
const secretParams = z.object({ name: z.string().regex(SECRET_NAME_RE, 'Invalid secret name') });
const resourceParams = z.object({ kind: z.string().min(1).max(100), name: z.string().min(1).max(500) });

/** Body, query and response shapes for the API reference (/api/v1/openapi.json). */
function documentRoutes() {
  const p = '/api/v1/gitops';
  const docsInput = 'Documents as `yaml` (a multi-document stream), `documents` (parsed objects) or `files` ([{path, content}]).';
  describeRoute('POST', `${p}/validate`, { summary: 'Validate documents offline', description: `${docsInput} Nothing is read or changed.`, body: documentsInputSchema });
  describeRoute('POST', `${p}/plan`, { summary: 'Plan documents', description: `${docsInput} Returns the changes an apply would make. Stored unless save is false.`, body: planBodySchema });
  describeRoute('POST', `${p}/apply`, { summary: 'Apply documents or a stored plan', description: `${docsInput} Creates, updates and (with prune) deletes resources through the regular API with your permissions.`, body: applyBodySchema });
  describeRoute('GET', `${p}/plans`, {
    summary: 'Plan and sync history',
    query: z.object({ sourceId: z.string().optional().describe('A source id, or "manual" for CLI/API/UI applies'), status: z.string().optional(), limit: z.number().int().optional(), before: z.string().optional() }),
  });
  describeRoute('GET', `${p}/export`, {
    summary: 'Export resources as documents',
    description: 'Secrets are exported as secretRef references, never as values.',
    query: z.object({
      kinds: z.string().optional().describe('Comma-separated kinds (default: all readable kinds)'),
      format: z.enum(['yaml', 'json', 'tar', 'files']).optional(),
      managedOnly: z.boolean().optional(),
      sourceId: z.string().optional(),
      dependencies: z.boolean().optional(),
      resources: z.string().optional().describe('Comma-separated Kind/name or Kind/id'),
      ids: z.boolean().optional(),
      download: z.boolean().optional(),
    }),
    responseType: 'application/yaml',
  });
  describeRoute('GET', `${p}/resources`, { summary: 'Live resources and their config-as-code state', query: z.object({ kind: z.string().optional() }) });
  describeRoute('GET', `${p}/managed`, { summary: 'Whether a resource is managed by code', query: z.object({ kind: z.string(), id: z.string().optional() }) });
  describeRoute('POST', `${p}/drift/check`, { summary: 'Check managed resources for drift now', body: driftCheckSchema });
  describeRoute('POST', `${p}/sources`, { summary: 'Add a Git source', body: sourceBodySchema });
  describeRoute('PATCH', `${p}/sources/:id`, { summary: 'Update a Git source', body: sourcePatchSchema });
  describeRoute('POST', `${p}/sources/test`, { summary: 'Test an unsaved source configuration', body: sourceTestSchema });
  describeRoute('POST', `${p}/sources/:id/sync`, { summary: 'Sync a source now', body: z.object({ force: z.boolean().optional(), wait: z.boolean().optional() }) });
  describeRoute('POST', `${p}/secrets`, { summary: 'Create a stored secret', body: secretBodySchema });
  describeRoute('PATCH', `${p}/secrets/:name`, { summary: 'Update a stored secret (null removes a key)', body: secretPatchSchema });
  describeRoute('PUT', `${p}/secrets/:name`, { summary: 'Create or merge into a stored secret', body: secretPatchSchema });
  describeRoute('POST', `${p}/import/uptime-kuma`, { summary: 'Convert an Uptime Kuma backup to documents', body: kumaBodySchema });
  for (const [tool, { from }] of Object.entries(FILE_IMPORTERS)) describeRoute('POST', `${p}/import/${tool}`, { summary: `Convert ${from} to documents`, body: filesBodySchema });
  describeRoute('GET', `${p}/schema`, { summary: 'JSON Schema for documents (public)', query: z.object({ kind: z.string().optional() }) });
  describeRoute('GET', `${p}/schema/:file`, { summary: 'JSON Schema file: all.json or <kind>.json (public)' });
  describeRoute('GET', `${p}/cli`, { summary: 'Download links for the opsvornctl CLI (public)' });
  describeRoute('GET', `${p}/cli/opsvornctl.mjs`, { summary: 'Download opsvornctl, a single file for Node.js (public)', responseType: 'text/javascript' });
  describeRoute('GET', `${p}/cli/schema.json`, { summary: 'JSON Schema opsvornctl validates against offline (public)' });
  describeRoute('GET', '/api/v1/openapi.json', { summary: 'OpenAPI 3.1 description of this API' });
  describeRoute('GET', `${p}/kinds`, { summary: 'Resource kinds with their roles, dependencies and examples' });
  describeRoute('GET', `${p}/overview`, { summary: 'Managed counts, sources, drift and recent plans' });
  describeRoute('GET', `${p}/plans/:id`, { summary: 'A plan with its changes and apply results' });
  describeRoute('POST', `${p}/plans/:id/apply`, { summary: 'Apply a stored plan', description: 'Plans from a Git source need the admin role.' });
  describeRoute('POST', `${p}/plans/:id/discard`, { summary: 'Discard a plan awaiting approval' });
  describeRoute('DELETE', `${p}/resources/:kind/:name`, {
    summary: 'Delete a resource by kind and document name',
    description: 'force=true (admins) also deletes resources a Git source manages.',
    query: z.object({ force: z.boolean().optional() }),
  });
  describeRoute('POST', `${p}/resources/:kind/:name/release`, { summary: 'Stop managing a resource by code; the resource is kept' });
  describeRoute('GET', `${p}/drift`, {
    summary: 'Drift of managed resources',
    query: z.object({ sourceId: z.string().optional().describe('A source id, or "manual"'), all: z.boolean().optional().describe('Include resources in sync') }),
  });
  describeRoute('GET', `${p}/sources`, { summary: 'Git sources (credentials are never returned)' });
  describeRoute('GET', `${p}/sources/:id`, { summary: 'A Git source' });
  describeRoute('DELETE', `${p}/sources/:id`, { summary: 'Remove a Git source; its resources are kept and released' });
  describeRoute('POST', `${p}/sources/:id/test`, { summary: 'Fetch a saved source without applying it' });
  describeRoute('GET', `${p}/sources/:id/history`, { summary: 'Sync history of a source', query: z.object({ limit: z.number().int().optional() }) });
  describeRoute('GET', `${p}/secrets`, { summary: 'Stored secrets: names, keys and usage, never values' });
  describeRoute('DELETE', `${p}/secrets/:name`, {
    summary: 'Delete a stored secret',
    description: 'A secret that documents reference needs force=true.',
    query: z.object({ force: z.boolean().optional() }),
  });
  describeRoute('POST', '/gitops/webhooks/github/:sourceId', {
    summary: 'Git push webhook',
    description: 'GitHub (X-Hub-Signature-256) or GitLab (X-Gitlab-Token) push deliveries trigger a sync of the source. ?wait=true waits for the sync.',
    bodyType: 'application/json',
  });
}
documentRoutes();

/** Routes under /api/v1. */
export const gitopsRoutes: Routes = (app, { ctx }) => {
  setGitopsApp(ctx, app);
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ reference

  app.get('/openapi.json', viewer, async (_req, reply) => {
    reply.header('cache-control', 'private, max-age=60');
    return buildOpenApi(ctx, app);
  });

  app.get('/gitops/kinds', viewer, async () => {
    const counts = await managedCounts(ctx);
    return { kinds: kindCatalog().map((k) => ({ ...k, managed: counts.get(k.kind)?.managed ?? 0, drifted: counts.get(k.kind)?.drifted ?? 0 })) };
  });

  // Public: editors and CI fetch these without credentials (`# yaml-language-server: $schema=...`).
  app.get('/gitops/schema', async (req, reply) => {
    const kind = (req.query as Record<string, unknown>).kind;
    reply.header('cache-control', 'public, max-age=300').type('application/schema+json; charset=utf-8');
    if (typeof kind !== 'string' || !kind) return bundleSchema();
    const k = findKind(kind);
    const schema = k && kindDocumentSchema(k.kind);
    if (!schema) throw notFound(`Resource kind "${kind}"`);
    return schema;
  });
  app.get('/gitops/schema/:file', async (req, reply) => {
    const file = String((req.params as { file: string }).file);
    const m = /^(.+)\.json$/i.exec(file);
    if (!m) throw notFound('Schema');
    const schema = m[1]!.toLowerCase() === 'all' ? bundleSchema() : (() => {
      const k = findKind(m[1]!);
      return k ? kindDocumentSchema(k.kind) : null;
    })();
    if (!schema) throw notFound('Schema');
    reply.header('cache-control', 'public, max-age=300').type('application/schema+json; charset=utf-8');
    return schema;
  });

  // Public: the zero-dependency CLI and the schema it validates against offline, for CI runners and laptops.
  app.get('/gitops/cli', async () => {
    const cli = await loadOpsvornctl();
    const base = `${ctx.config.baseUrl}/api/v1/gitops/cli`;
    return {
      name: 'opsvornctl',
      version: cli.version,
      node: '>=18',
      files: [`${base}/opsvornctl.mjs`, `${base}/schema.json`],
      install: `curl -fsSLO ${base}/opsvornctl.mjs && curl -fsSLO ${base}/schema.json && node opsvornctl.mjs login --url ${ctx.config.baseUrl}`,
    };
  });
  app.get('/gitops/cli/opsvornctl.mjs', async (req, reply) => {
    const cli = await loadOpsvornctl();
    reply.header('etag', cli.etag).header('cache-control', 'public, max-age=300');
    if (req.headers['if-none-match'] === cli.etag) return reply.code(304).send();
    return reply.type('text/javascript; charset=utf-8').header('content-disposition', 'attachment; filename="opsvornctl.mjs"').send(cli.data);
  });
  app.get('/gitops/cli/schema.json', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=300').type('application/schema+json; charset=utf-8');
    return bundleSchema();
  });

  // ------------------------------------------------------------ documents

  app.post('/gitops/validate', { ...viewer, bodyLimit: DOC_BODY_LIMIT }, async (req) => validateDocuments(ctx, parse(documentsInputSchema, req.body ?? {})));

  app.post('/gitops/plan', { ...viewer, bodyLimit: DOC_BODY_LIMIT }, async (req) =>
    guarded(async () => {
      const body = parse(planBodySchema, req.body ?? {});
      const opts = runOptions(body);
      const scope = scopeOf(req, body);
      const input = parseDocuments(body);
      const io = ioForRequest(ctx, req);
      if (body.save === false) {
        const run = await computePlan(ctx, io, input, scope, opts);
        return { plan: transientPlan(run.result, scope) };
      }
      const row = await planAndStore(ctx, io, input, scope, opts, runMeta(req, body));
      return { plan: await fullPlan(ctx, row) };
    }),
  );

  const applyPlanRow = async (req: FastifyRequest, row: PlanRow) => {
    if (row.sourceId && !hasRole(req.user, 'admin')) throw forbidden('Applying a plan from a Git source requires the admin role');
    const out = await guarded(() => applyStoredPlan(ctx, ioForRequest(ctx, req), row, { userId: req.user!.id, role: req.user!.role }));
    await settleSourcePlan(ctx, out);
    await audit(ctx, req, 'gitops.apply', 'gitops_plan', out.id, { status: out.status, summary: out.summary, sourceId: out.sourceId, planned: true });
    return { plan: await fullPlan(ctx, out) };
  };

  app.post('/gitops/apply', { ...responder, bodyLimit: DOC_BODY_LIMIT }, async (req) => {
    const body = parse(applyBodySchema, req.body ?? {});
    if (body.planId) return applyPlanRow(req, await getPlan(ctx, body.planId));
    return guarded(async () => {
      const opts = runOptions(body);
      const scope = scopeOf(req, body);
      const input = parseDocuments(body);
      const io = ioForRequest(ctx, req);
      if (body.dryRun) return { plan: transientPlan((await computePlan(ctx, io, input, scope, opts)).result, scope) };
      const row = await applyAndStore(ctx, io, input, scope, opts, runMeta(req, body));
      await audit(ctx, req, 'gitops.apply', 'gitops_plan', row.id, { status: row.status, summary: row.summary, origin: scope.origin, commit: row.commit });
      return { plan: await fullPlan(ctx, row) };
    });
  });

  // ------------------------------------------------------------ plans

  app.get('/gitops/plans', viewer, async (req) => {
    const q = req.query as Record<string, unknown>;
    const limit = clampInt(q.limit, 50, 1, 200);
    let sourceId: string | null | undefined;
    if (q.sourceId === 'manual') sourceId = null;
    else if (typeof q.sourceId === 'string' && q.sourceId) {
      if (!UUID_RE.test(q.sourceId)) throw badRequest('sourceId must be a source id or "manual"');
      sourceId = q.sourceId;
    }
    let before: Date | null = null;
    if (typeof q.before === 'string' && q.before) {
      before = new Date(q.before);
      if (Number.isNaN(before.getTime())) throw badRequest('before must be an ISO timestamp');
    }
    const rows = await listPlans(ctx, { sourceId, limit, before, statuses: csv(q.status) });
    const plans = await briefPlans(ctx, rows);
    const last = rows[rows.length - 1];
    return { plans, nextBefore: rows.length === limit && last ? new Date(last.createdAt).toISOString() : null };
  });

  app.get('/gitops/plans/:id', viewer, async (req) => ({ plan: await fullPlan(ctx, await getPlan(ctx, pid(req))) }));

  app.post('/gitops/plans/:id/apply', responder, async (req) => applyPlanRow(req, await getPlan(ctx, pid(req))));

  app.post('/gitops/plans/:id/discard', responder, async (req) => {
    const row = await getPlan(ctx, pid(req));
    if (row.sourceId && !hasRole(req.user, 'admin')) throw forbidden('Discarding a plan from a Git source requires the admin role');
    const out = await discardPlan(ctx, row);
    await settleSourcePlan(ctx, out);
    await audit(ctx, req, 'gitops.discard', 'gitops_plan', out.id, { sourceId: out.sourceId });
    return { plan: await fullPlan(ctx, out) };
  });

  // ------------------------------------------------------------ export and resources

  app.get('/gitops/export', viewer, async (req, reply) =>
    guarded(async () => {
      const q = req.query as Record<string, unknown>;
      const format = typeof q.format === 'string' && q.format ? q.format : 'yaml';
      if (!['yaml', 'json', 'tar', 'files'].includes(format)) throw badRequest('format must be yaml, json, tar or files');
      let sourceId: string | null | undefined;
      if (q.sourceId === 'manual') sourceId = null;
      else if (typeof q.sourceId === 'string' && q.sourceId) {
        if (!UUID_RE.test(q.sourceId)) throw badRequest('sourceId must be a source id or "manual"');
        sourceId = q.sourceId;
      }
      const kinds = csv(q.kinds ?? q.kind).map((n) => findKind(n)?.kind ?? n);
      const resources = csv(q.resources).map((r) => {
        const i = r.indexOf('/');
        const k = i > 0 ? findKind(r.slice(0, i)) : undefined;
        return k ? `${k.kind}/${r.slice(i + 1)}` : r;
      });
      const result = await exportResources(ctx, ioForRequest(ctx, req), req.user!.role, {
        kinds,
        dependencies: flag(q.dependencies, true),
        managedOnly: flag(q.managedOnly),
        sourceId,
        resources,
        ids: flag(q.ids),
      });
      if (format === 'files') return { files: exportFiles(result), documents: result.documents.length, secretsNeeded: result.secretsNeeded, warnings: result.warnings, skippedKinds: result.skippedKinds };
      const out = renderExport(result, format as 'yaml' | 'json' | 'tar');
      reply.header('x-opsvorn-documents', String(result.documents.length));
      if (result.skippedKinds.length) reply.header('x-opsvorn-skipped-kinds', result.skippedKinds.map((s) => s.kind).join(','));
      if (format === 'tar' || flag(q.download)) reply.header('content-disposition', `attachment; filename="${out.filename}"`);
      return reply.type(out.contentType).send(out.body);
    }),
  );

  app.get('/gitops/resources', viewer, async (req) =>
    guarded(async () => {
      const q = req.query as Record<string, unknown>;
      return resourceList(ctx, ioForRequest(ctx, req), req.user!.role, kindNames(q.kind ?? q.kinds));
    }),
  );

  app.delete('/gitops/resources/:kind/:name', responder, async (req) => {
    const { kind, name } = parse(resourceParams, req.params);
    const force = flag((req.query as Record<string, unknown>).force);
    if (force && !hasRole(req.user, 'admin')) throw forbidden('Deleting a resource that a Git source manages requires the admin role');
    const out = await guarded(() => deleteResource(ctx, ioForRequest(ctx, req), req.user!.role, kind, name, { force }));
    await audit(ctx, req, 'gitops.delete', 'gitops_resource', `${out.kind}/${out.name}`, { id: out.id, deleted: out.deleted, force });
    return out;
  });

  app.post('/gitops/resources/:kind/:name/release', responder, async (req) => {
    const { kind: kindName, name } = parse(resourceParams, req.params);
    const kind = findKind(kindName);
    if (!kind) throw notFound(`Resource kind "${kindName}"`);
    const binding = await findBinding(ctx, kind.kind, name);
    if (!binding) throw notFound(`Managed ${kind.kind} "${name}"`);
    if (binding.sourceId && !hasRole(req.user, 'admin')) throw forbidden('Detaching a resource from a Git source requires the admin role');
    await releaseBinding(ctx, kind.kind, { name: binding.name });
    await audit(ctx, req, 'gitops.release', 'gitops_resource', `${kind.kind}/${binding.name}`, { id: binding.resourceId, sourceId: binding.sourceId });
    return { released: { kind: kind.kind, name: binding.name, resourceId: binding.resourceId, sourceId: binding.sourceId } };
  });

  app.get('/gitops/managed', viewer, async (req) => {
    const q = req.query as Record<string, unknown>;
    const kind = typeof q.kind === 'string' ? findKind(q.kind) : undefined;
    if (!kind) throw notFound(`Resource kind "${String(q.kind ?? '')}"`);
    if (ROLE_RANK[req.user!.role] < ROLE_RANK[kind.readRole]) throw forbidden(`Reading ${kind.kind} resources requires the ${kind.readRole} role`);
    if (typeof q.id === 'string' && q.id) return managedInfo(ctx, kind.kind, q.id);
    return { items: await managedList(ctx, kind.kind) };
  });

  // ------------------------------------------------------------ overview and drift

  app.get('/gitops/overview', viewer, async (req) => {
    const counts = await managedCounts(ctx);
    const [drift, sources, recent, pending] = await Promise.all([
      driftSummary(ctx),
      listSources(ctx),
      listPlans(ctx, { limit: 10 }),
      listPlans(ctx, { limit: 20, statuses: ['pending_approval', 'planned'] }),
    ]);
    return {
      kinds: kindCatalog().map((k) => ({
        kind: k.kind,
        plural: k.plural,
        category: k.category,
        description: k.description,
        managed: counts.get(k.kind)?.managed ?? 0,
        drifted: counts.get(k.kind)?.drifted ?? 0,
        bySource: counts.get(k.kind)?.bySource ?? {},
      })),
      drift,
      sources: await sourceViews(ctx, req, sources),
      recentPlans: await briefPlans(ctx, recent),
      pendingPlans: await briefPlans(ctx, pending),
    };
  });

  app.get('/gitops/drift', viewer, async (req) => {
    const q = req.query as Record<string, unknown>;
    let sourceId: string | null | undefined;
    if (q.sourceId === 'manual') sourceId = null;
    else if (typeof q.sourceId === 'string' && q.sourceId) sourceId = q.sourceId;
    return { items: await driftReport(ctx, { sourceId, all: flag(q.all) }), summary: await driftSummary(ctx) };
  });

  app.post('/gitops/drift/check', responder, async (req) => {
    const body = parse(driftCheckSchema, req.body ?? {});
    const result = await checkDrift(ctx, { sourceId: body.sourceId, kinds: body.kinds?.length ? kindNames(body.kinds) : undefined, react: true });
    await audit(ctx, req, 'gitops.drift.check', 'gitops_source', body.sourceId ?? null, { checked: result.checked, drifted: result.drifted, missing: result.missing });
    return { result, summary: await driftSummary(ctx) };
  });

  // ------------------------------------------------------------ sources

  app.get('/gitops/sources', viewer, async (req) => ({ sources: await sourceViews(ctx, req, await listSources(ctx)) }));

  app.get('/gitops/sources/:id', viewer, async (req) => {
    const [source] = await sourceViews(ctx, req, [await getSource(ctx, pid(req))]);
    return { source };
  });

  app.post('/gitops/sources', admin, async (req, reply) => {
    const body = parse(sourceBodySchema, req.body);
    const row = await createSource(ctx, body, req.user!.id);
    await audit(ctx, req, 'gitops.source.create', 'gitops_source', row.id, { name: row.name, type: row.type, config: maskConfig(row.config) });
    reply.code(201);
    const [source] = await sourceViews(ctx, req, [row]);
    return { source };
  });

  app.patch('/gitops/sources/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(sourcePatchSchema, req.body);
    const row = await updateSource(ctx, id, body);
    const changed = Object.keys(body).map((k) => (k === 'token' || k === 'webhookSecret' ? `${k} (changed)` : k));
    await audit(ctx, req, 'gitops.source.update', 'gitops_source', id, { fields: changed });
    const [source] = await sourceViews(ctx, req, [row]);
    return { source };
  });

  app.delete('/gitops/sources/:id', admin, async (req) => {
    const id = pid(req);
    const row = await getSource(ctx, id);
    const { released } = await deleteSource(ctx, id);
    await audit(ctx, req, 'gitops.source.delete', 'gitops_source', id, { name: row.name, released });
    return { ok: true, released };
  });

  app.post('/gitops/sources/:id/sync', responder, async (req, reply) => {
    const id = pid(req);
    const body = parse(syncBodySchema, req.body ?? undefined) ?? {};
    await getSource(ctx, id);
    await audit(ctx, req, 'gitops.source.sync', 'gitops_source', id, { force: !!body.force });
    // The sync runs as the source's own identity (its "run as" user), not as the person who clicked.
    const run = syncSource(ctx, id, { trigger: 'manual', force: body.force });
    if (body.wait === false) {
      run.catch((err) => ctx.log.warn(`gitops: manual sync of ${id} failed: ${errorMessage(err)}`));
      reply.code(202);
      return { accepted: true };
    }
    const result = await run;
    const [source] = await sourceViews(ctx, req, [await getSource(ctx, id)]);
    return { result, source };
  });

  const testSnapshot = async (row: SourceRow) => {
    try {
      const snap = await fetchSnapshot(ctx, row, null);
      if (snap === 'unchanged') return { ok: true, unchanged: true };
      const parsed = parseDocuments({ files: snap.files });
      const kinds: Record<string, number> = {};
      for (const d of parsed.docs) kinds[d.doc.kind] = (kinds[d.doc.kind] ?? 0) + 1;
      return {
        ok: true,
        commit: snap.commit,
        ref: snap.ref ?? null,
        message: snap.message ?? null,
        author: snap.author ?? null,
        files: snap.files.map((f) => f.path).slice(0, 200),
        fileCount: snap.files.length,
        documents: parsed.docs.length,
        kinds,
        errors: parsed.errors.slice(0, 20),
        warnings: parsed.warnings.slice(0, 20),
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  };

  app.post('/gitops/sources/test', admin, async (req) => {
    const body = parse(sourceTestSchema, req.body);
    const row = {
      id: '00000000-0000-0000-0000-000000000000',
      name: body.name ?? 'test',
      type: body.type,
      config: normalizeConfig(body.type, body.config),
      secrets: sealJson(ctx, body.token ? { token: body.token } : {}),
    } as unknown as SourceRow;
    return testSnapshot(row);
  });

  app.post('/gitops/sources/:id/test', admin, async (req) => testSnapshot(await getSource(ctx, pid(req))));

  app.get('/gitops/sources/:id/history', viewer, async (req) => {
    const id = pid(req);
    await getSource(ctx, id);
    const q = req.query as Record<string, unknown>;
    const rows = await listPlans(ctx, { sourceId: id, limit: clampInt(q.limit, 25, 1, 200) });
    return { plans: await briefPlans(ctx, rows) };
  });

  // ------------------------------------------------------------ stored secrets (admins only; values never leave)

  app.get('/gitops/secrets', admin, async () => {
    const usage = await secretUsage(ctx);
    return { secrets: (await listSecrets(ctx)).map((s) => ({ ...s, usedBy: usage.get(s.name) ?? [] })) };
  });

  app.post('/gitops/secrets', admin, async (req, reply) => {
    const body = parse(secretBodySchema, req.body);
    await createSecret(ctx, body, req.user!.id);
    await audit(ctx, req, 'gitops.secret.create', 'gitops_secret', body.name, { keys: Object.keys(body.data).sort() });
    reply.code(201);
    return { secret: { name: body.name, keys: Object.keys(body.data).sort() } };
  });

  app.patch('/gitops/secrets/:name', admin, async (req) => {
    const { name } = parse(secretParams, req.params);
    const body = parse(secretPatchSchema, req.body);
    await updateSecret(ctx, name, body);
    await audit(ctx, req, 'gitops.secret.update', 'gitops_secret', name, { keys: Object.keys(body.data ?? {}).sort() });
    const [secret] = (await listSecrets(ctx)).filter((s) => s.name === name);
    return { secret };
  });

  app.put('/gitops/secrets/:name', admin, async (req) => {
    const { name } = parse(secretParams, req.params);
    const body = parse(secretPatchSchema, req.body);
    const out = await upsertSecret(ctx, name, body, req.user!.id);
    await audit(ctx, req, out.created ? 'gitops.secret.create' : 'gitops.secret.update', 'gitops_secret', name, { keys: Object.keys(body.data ?? {}).sort() });
    return { secret: { name, keys: out.keys }, created: out.created };
  });

  app.delete('/gitops/secrets/:name', admin, async (req) => {
    const { name } = parse(secretParams, req.params);
    const usedBy = (await secretUsage(ctx)).get(name) ?? [];
    if (usedBy.length && !flag((req.query as Record<string, unknown>).force)) {
      throw conflict(`Secret "${name}" is used by ${usedBy.map((u) => `${u.kind}/${u.name}`).join(', ')}; pass force=true to delete it anyway`);
    }
    await deleteSecret(ctx, name);
    await audit(ctx, req, 'gitops.secret.delete', 'gitops_secret', name, { usedBy: usedBy.map((u) => `${u.kind}/${u.name}`) });
    return { ok: true };
  });

  // ------------------------------------------------------------ importers (conversion only; Opsvorn never calls the other tool)

  app.post('/gitops/import/uptime-kuma', { ...viewer, bodyLimit: DOC_BODY_LIMIT }, async (req) => {
    const body = parse(kumaBodySchema, req.body);
    const result = convert(() => importUptimeKuma(body.backup, { secretName: body.secretName }));
    return importResponse(ctx, req, result, !!body.storeSecrets);
  });

  for (const [tool, { run }] of Object.entries(FILE_IMPORTERS)) {
    app.post(`/gitops/import/${tool}`, { ...viewer, bodyLimit: DOC_BODY_LIMIT }, async (req) => {
      const raw = (req.body ?? {}) as { files?: unknown; monitors?: unknown };
      // Before 0.1, Datadog monitors were sent as JSON instead of files.
      const input = tool === 'datadog' && !raw.files && raw.monitors ? { ...raw, files: [{ text: JSON.stringify(raw.monitors) }] } : raw;
      const { files, storeSecrets, ...options } = parse(filesBodySchema, input);
      return importResponse(ctx, req, convert(() => run(files, options)), !!storeSecrets);
    });
  }
};

const webhookLimiter = new RateLimiter(120, 60_000);

function webhookPayload(raw: Buffer, contentType: string): unknown {
  const text = raw.toString('utf8');
  if (!text.trim()) return null;
  if (contentType.includes('application/x-www-form-urlencoded')) return JSON.parse(new URLSearchParams(text).get('payload') ?? 'null');
  return JSON.parse(text);
}

/** Root-level routes: the Git push webhook (authenticated by its signature, not a session). */
export const gitopsRootRoutes: Routes = (app, { ctx }) => {
  app.register(async (scope: FastifyInstance) => {
    // Signatures are computed over the exact bytes GitHub sent.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, (_req, body, done) => done(null, body));

    scope.post('/gitops/webhooks/github/:sourceId', { bodyLimit: WEBHOOK_BODY_LIMIT }, async (req, reply) => {
      const { sourceId } = req.params as { sourceId: string };
      if (!UUID_RE.test(sourceId)) throw notFound('Source');
      webhookLimiter.check(`gitops-webhook:${sourceId}`);
      const [src] = await ctx.db.select().from(gitopsSources).where(eq(gitopsSources.id, sourceId));
      if (!src) throw notFound('Source');
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const verdict = verifyWebhook(ctx, src, req.headers, raw);
      if (!verdict.ok) return reply.code(verdict.status).send({ error: verdict.error });

      const header = req.headers['x-github-event'] ?? req.headers['x-gitlab-event'];
      const event = typeof header === 'string' && header ? header : undefined;
      let payload: unknown;
      try {
        payload = webhookPayload(raw, String(req.headers['content-type'] ?? ''));
      } catch {
        return reply.code(400).send({ error: 'The payload is not valid JSON' });
      }
      if (event === 'ping') return { pong: true, source: src.name };
      if (!src.enabled) return reply.code(202).send({ ignored: 'The source is disabled' });
      const relevant = webhookRelevant(src, event, payload);
      if (!relevant.relevant) return reply.code(202).send({ ignored: relevant.reason ?? 'Not a push to the watched branch' });

      const run = syncSource(ctx, src.id, { trigger: 'webhook' });
      if ((req.query as Record<string, unknown>).wait === 'true') return { accepted: true, result: await run };
      run.catch((err) => ctx.log.warn(`gitops: webhook sync of "${src.name}" failed: ${errorMessage(err)}`));
      return reply.code(202).send({ accepted: true });
    });
  });
};
