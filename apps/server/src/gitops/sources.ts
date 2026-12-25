import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { and, asc, eq, gt, isNull, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import { auditLog, channels, gitopsBindings, gitopsSources, services, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { createAlert } from '../engine/alerts';
import { badRequest, conflict, errorMessage, notFound } from '../lib/util';
import { noticeMessage, notifyChannels } from '../notify/send';
import { zId } from '../api/helpers';
import { parseDocuments } from './documents';
import { resolveActor, resolveSourcePageIfHealthy } from './drift';
import type { Scope } from './engine';
import { apiErrorMessage, ioForUser } from './io';
import { applyAndStore, lastAppliedPlan, planAndStore, recordFailedSync, storedInput, type PlanRow, type RunMeta } from './plans';
import { sealJson, unsealJson } from './secrets';
import { readTar } from './tar';

export type SourceRow = typeof gitopsSources.$inferSelect;
export type SourceType = 'github' | 'https' | 'directory';

interface SourceSecrets {
  token?: string;
  webhookSecret?: string;
}

const zPath = z
  .string()
  .max(500)
  .default('')
  .transform((p) => p.replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, ''))
  .refine((p) => !p.split('/').includes('..'), 'must stay inside the repository');

/** Non-secret values for `envRef` references, so one repository can serve several environments. */
const zVariables = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/, 'variable names are letters, digits and _'), z.string().max(4000))
  .refine((v) => Object.keys(v).length <= 100, 'at most 100 variables')
  .optional();

const configSchemas = {
  github: z.strictObject({
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'must look like owner/name'),
    branch: z.string().trim().min(1).max(255).default('main'),
    path: zPath,
    apiUrl: z.url().default('https://api.github.com'),
    variables: zVariables,
  }),
  https: z.strictObject({
    /** A .tar.gz archive, or a single YAML/JSON file. */
    url: z.url(),
    path: zPath,
    /** Leading directories to drop from archive paths (1 for most Git hosting archives). */
    stripComponents: z.number().int().min(0).max(5).default(0),
    variables: zVariables,
  }),
  directory: z.strictObject({
    dir: z.string().min(1).max(1000).refine((d) => d.startsWith('/') || /^[A-Za-z]:[\\/]/.test(d), 'must be an absolute path'),
    path: zPath,
    variables: zVariables,
  }),
} as const;

export const sourceVariables = (config: Record<string, unknown>): Record<string, string> => {
  const v = config.variables;
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};
};

const sourceFields = {
  name: z.string().trim().min(1).max(100),
  type: z.enum(['github', 'https', 'directory']),
  config: z.record(z.string(), z.unknown()),
  /** Write-only: a GitHub token, or a bearer token for the HTTPS URL. null clears it. */
  token: z.string().max(4096).nullable(),
  /** Write-only: verifies webhook deliveries (GitHub X-Hub-Signature-256 or GitLab X-Gitlab-Token). null clears it. */
  webhookSecret: z.string().max(4096).nullable(),
  enabled: z.boolean(),
  autoApply: z.boolean(),
  prune: z.boolean(),
  pollMinutes: z.number().int().min(0).max(1440),
  revertDrift: z.boolean(),
  notifyOnDrift: z.boolean(),
  notifyChannelIds: z.array(zId).max(20),
  pageServiceId: zId.nullable(),
  runAsUserId: zId.nullable(),
};

export const sourceBodySchema = z.strictObject(sourceFields).partial().required({ name: true, type: true });
export const sourcePatchSchema = z.strictObject(sourceFields).partial();

export function normalizeConfig(type: SourceType, config: unknown): Record<string, unknown> {
  const res = configSchemas[type].safeParse(config ?? {});
  if (!res.success) throw badRequest(`config: ${res.error.issues.map((i) => `${i.path.join('.') || 'config'} ${i.message}`).join('; ')}`);
  return res.data as Record<string, unknown>;
}

/** Opsvorn runs hosted organizations, so they have no folder on its disk to read from. */
export function checkSourceType(ctx: Ctx, type: string): void {
  if (type === 'directory' && ctx.config.organization) {
    throw badRequest('Opsvorn can\'t read a folder on your computer. Use a GitHub repository or an HTTPS archive.');
  }
}

function sourceSecrets(ctx: Ctx, row: Pick<SourceRow, 'secrets'>): SourceSecrets {
  return unsealJson<SourceSecrets>(ctx, row.secrets, {});
}

export function webhookUrl(ctx: Ctx, id: string) {
  return `${ctx.config.baseUrl.replace(/\/$/, '')}/gitops/webhooks/github/${id}`;
}

/** API view of a source: secrets are reported as present or not, never returned. */
export function sourceView(ctx: Ctx, row: SourceRow) {
  const { secrets: _secrets, ...rest } = row;
  const s = sourceSecrets(ctx, row);
  return { ...rest, hasToken: !!s.token, hasWebhookSecret: !!s.webhookSecret, webhookUrl: webhookUrl(ctx, row.id) };
}

async function checkRefs(ctx: Ctx, body: { notifyChannelIds?: string[]; pageServiceId?: string | null; runAsUserId?: string | null }) {
  for (const id of body.notifyChannelIds ?? []) {
    const [c] = await ctx.db.select({ id: channels.id }).from(channels).where(eq(channels.id, id));
    if (!c) throw badRequest(`Notification channel ${id} does not exist`);
  }
  if (body.pageServiceId) {
    const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, body.pageServiceId));
    if (!s) throw badRequest('The service to page does not exist');
  }
  if (body.runAsUserId) {
    const [u] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, body.runAsUserId));
    if (!u) throw badRequest('The user to run as does not exist');
  }
}

export async function createSource(ctx: Ctx, body: z.infer<typeof sourceBodySchema>, userId: string | null): Promise<SourceRow> {
  checkSourceType(ctx, body.type);
  const config = normalizeConfig(body.type, body.config);
  await checkRefs(ctx, body);
  const secrets: SourceSecrets = {};
  if (body.token) secrets.token = body.token;
  if (body.webhookSecret) secrets.webhookSecret = body.webhookSecret;
  const [dup] = await ctx.db.select({ id: gitopsSources.id }).from(gitopsSources).where(eq(gitopsSources.name, body.name));
  if (dup) throw conflict(`A source named "${body.name}" already exists`);
  const pollMinutes = body.pollMinutes ?? 5;
  const [row] = await ctx.db
    .insert(gitopsSources)
    .values({
      name: body.name,
      type: body.type,
      config,
      secrets: Object.keys(secrets).length ? sealJson(ctx, secrets) : null,
      enabled: body.enabled ?? true,
      autoApply: body.autoApply ?? false,
      prune: body.prune ?? false,
      pollMinutes,
      revertDrift: body.revertDrift ?? false,
      notifyOnDrift: body.notifyOnDrift ?? false,
      notifyChannelIds: body.notifyChannelIds ?? [],
      pageServiceId: body.pageServiceId ?? null,
      runAsUserId: body.runAsUserId ?? null,
      createdBy: userId,
      nextSyncAt: pollMinutes > 0 ? new Date() : null,
    })
    .returning();
  return row!;
}

export async function getSource(ctx: Ctx, id: string): Promise<SourceRow> {
  const [row] = await ctx.db.select().from(gitopsSources).where(eq(gitopsSources.id, id));
  if (!row) throw notFound('Source');
  return row;
}

export async function updateSource(ctx: Ctx, id: string, body: z.infer<typeof sourcePatchSchema>): Promise<SourceRow> {
  const row = await getSource(ctx, id);
  const type = (body.type ?? row.type) as SourceType;
  checkSourceType(ctx, type);
  const config = body.config !== undefined || body.type !== undefined ? normalizeConfig(type, body.config ?? row.config) : row.config;
  await checkRefs(ctx, body);
  if (body.name && body.name !== row.name) {
    const [dup] = await ctx.db.select({ id: gitopsSources.id }).from(gitopsSources).where(eq(gitopsSources.name, body.name));
    if (dup) throw conflict(`A source named "${body.name}" already exists`);
  }
  const secrets = sourceSecrets(ctx, row);
  if (body.token !== undefined) {
    if (body.token) secrets.token = body.token;
    else delete secrets.token;
  }
  if (body.webhookSecret !== undefined) {
    if (body.webhookSecret) secrets.webhookSecret = body.webhookSecret;
    else delete secrets.webhookSecret;
  }
  const { token: _t, webhookSecret: _w, config: _c, type: _type, ...plain } = body;
  const pollChanged = body.pollMinutes !== undefined && body.pollMinutes !== row.pollMinutes;
  // A new path, branch or variable set must be planned again even when the commit is the same.
  const configChanged = JSON.stringify(config) !== JSON.stringify(row.config) || type !== row.type;
  const [updated] = await ctx.db
    .update(gitopsSources)
    .set({
      ...plain,
      type,
      config,
      secrets: Object.keys(secrets).length ? sealJson(ctx, secrets) : null,
      ...(pollChanged ? { nextSyncAt: body.pollMinutes! > 0 ? new Date() : null } : {}),
      ...(configChanged ? { lastCommit: null } : {}),
      updatedAt: new Date(),
    })
    .where(eq(gitopsSources.id, id))
    .returning();
  return updated!;
}

export async function listSources(ctx: Ctx): Promise<SourceRow[]> {
  return ctx.db.select().from(gitopsSources).orderBy(asc(gitopsSources.name));
}

/**
 * Deletes a source. The resources it manages stay as they are but are released from config as code: keeping
 * their bindings would hand them to manual applies, where a later `--prune` could delete them.
 */
export async function deleteSource(ctx: Ctx, id: string): Promise<{ released: number }> {
  await getSource(ctx, id);
  const released = await ctx.db.delete(gitopsBindings).where(eq(gitopsBindings.sourceId, id)).returning({ name: gitopsBindings.name });
  await ctx.db.delete(gitopsSources).where(eq(gitopsSources.id, id));
  return { released: released.length };
}

// ---------------------------------------------------------------- fetching

export interface Snapshot {
  commit: string;
  message?: string | null;
  author?: string | null;
  ref?: string | null;
  /** Repository-relative paths of the YAML/JSON files under the configured path. */
  files: Array<{ path: string; content: string }>;
}

const MAX_ARCHIVE = 64 * 1024 * 1024;
const MAX_FILE = 5 * 1024 * 1024;
const MAX_FILES = 5000;
const isConfig = (p: string) => /\.(ya?ml|json)$/i.test(p) && !p.split('/').some((seg) => seg.startsWith('.'));

const under = (base: string) => (p: string) => !base || p === base || p.startsWith(`${base}/`);

async function httpGet(url: string, headers: Record<string, string>, what: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'user-agent': 'Opsvorn-GitOps', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new Error(`Could not reach ${what}: ${errorMessage(err)}`);
  }
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 300);
    let detail = text;
    try {
      detail = (JSON.parse(text) as { message?: string }).message ?? text;
    } catch {
      /* not JSON */
    }
    throw new Error(`${what} returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  return res;
}

async function readBody(res: Response, what: string): Promise<Buffer> {
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_ARCHIVE) throw new Error(`${what} is larger than ${MAX_ARCHIVE / 1024 / 1024} MB`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_ARCHIVE) throw new Error(`${what} is larger than ${MAX_ARCHIVE / 1024 / 1024} MB`);
  return buf;
}

function filesFromArchive(buf: Buffer, strip: number, base: string) {
  const strip1 = (p: string) => p.split('/').slice(strip).join('/');
  const keep = under(base);
  const { files, comment } = readTar(buf, { maxBytes: MAX_ARCHIVE * 4, filter: (p) => isConfig(strip1(p)) && keep(strip1(p)) });
  const out: Snapshot['files'] = [];
  for (const f of files) {
    if (out.length >= MAX_FILES) throw new Error(`More than ${MAX_FILES} configuration files`);
    if (f.content.length > MAX_FILE) throw new Error(`${strip1(f.path)} is larger than 5 MB`);
    out.push({ path: strip1(f.path), content: f.content.toString('utf8') });
  }
  return { files: out.sort((a, b) => a.path.localeCompare(b.path)), comment };
}

async function fetchGithub(config: Record<string, unknown>, secrets: SourceSecrets, knownCommit: string | null): Promise<Snapshot | 'unchanged'> {
  const api = String(config.apiUrl).replace(/\/+$/, '');
  const repo = String(config.repo);
  const branch = String(config.branch);
  const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  if (secrets.token) headers.authorization = `Bearer ${secrets.token}`;
  const res = await httpGet(`${api}/repos/${repo}/commits/${encodeURIComponent(branch)}`, headers, `GitHub (${repo}@${branch})`);
  const info = (await res.json()) as { sha?: string; commit?: { message?: string; author?: { name?: string; email?: string } } };
  if (!info.sha) throw new Error(`GitHub did not return a commit for ${repo}@${branch}`);
  if (knownCommit === info.sha) return 'unchanged';
  const tar = await httpGet(`${api}/repos/${repo}/tarball/${info.sha}`, headers, `the GitHub tarball of ${repo}`);
  const { files } = filesFromArchive(await readBody(tar, 'The repository archive'), 1, String(config.path ?? ''));
  return {
    commit: info.sha,
    message: info.commit?.message?.split('\n')[0]?.slice(0, 500) ?? null,
    author: info.commit?.author?.name ?? info.commit?.author?.email ?? null,
    ref: `refs/heads/${branch}`,
    files,
  };
}

async function fetchHttps(config: Record<string, unknown>, secrets: SourceSecrets): Promise<Snapshot> {
  const url = String(config.url);
  const headers: Record<string, string> = {};
  if (secrets.token) headers.authorization = `Bearer ${secrets.token}`;
  const res = await httpGet(url, headers, new URL(url).host);
  const buf = await readBody(res, 'The download');
  const commit = `sha256:${createHash('sha256').update(buf).digest('hex').slice(0, 40)}`;
  const isArchive = (buf[0] === 0x1f && buf[1] === 0x8b) || (buf.length > 262 && buf.subarray(257, 262).toString('ascii') === 'ustar');
  if (!isArchive) {
    const name = new URL(url).pathname.split('/').pop() || 'documents.yaml';
    return { commit, files: [{ path: isConfig(name) ? name : `${name}.yaml`, content: buf.toString('utf8') }] };
  }
  const { files, comment } = filesFromArchive(buf, Number(config.stripComponents ?? 0), String(config.path ?? ''));
  return { commit: comment && /^[0-9a-f]{7,64}$/i.test(comment) ? comment : commit, files };
}

async function walk(root: string, dir: string, out: Snapshot['files']) {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) await walk(root, full, out);
    else if (e.isFile() && isConfig(e.name)) {
      if (out.length >= MAX_FILES) throw new Error(`More than ${MAX_FILES} configuration files`);
      const s = await stat(full);
      const rel = relative(root, full).split(sep).join('/');
      if (s.size > MAX_FILE) throw new Error(`${rel} is larger than 5 MB`);
      out.push({ path: rel, content: await readFile(full, 'utf8') });
    }
  }
}

async function fetchDirectory(config: Record<string, unknown>): Promise<Snapshot> {
  let root: string;
  try {
    root = await realpath(String(config.dir));
    if (!(await stat(root)).isDirectory()) throw new Error('not a directory');
  } catch (err) {
    throw new Error(`Cannot read directory ${String(config.dir)}: ${errorMessage(err)}`);
  }
  const base = String(config.path ?? '');
  const start = base ? join(root, ...base.split('/')) : root;
  const files: Snapshot['files'] = [];
  try {
    await walk(root, start, files);
  } catch (err) {
    throw new Error(`Cannot read ${base || 'the directory'}: ${errorMessage(err)}`);
  }
  const h = createHash('sha256');
  for (const f of files) h.update(`${f.path}\0${f.content}\0`);
  return { commit: `dir:${h.digest('hex').slice(0, 40)}`, files };
}

/** Downloads the configuration files of a source ('unchanged' when the commit is the one already synced). */
export async function fetchSnapshot(ctx: Ctx, row: SourceRow, knownCommit: string | null = null): Promise<Snapshot | 'unchanged'> {
  checkSourceType(ctx, row.type);
  const secrets = sourceSecrets(ctx, row);
  if (row.type === 'github') return fetchGithub(row.config, secrets, knownCommit);
  const snap = row.type === 'https' ? await fetchHttps(row.config, secrets) : await fetchDirectory(row.config);
  return knownCommit && snap.commit === knownCommit ? 'unchanged' : snap;
}

// ---------------------------------------------------------------- sync

export interface SyncOutcome {
  status: 'unchanged' | 'skipped' | 'error' | PlanRow['status'];
  planId?: string;
  commit?: string | null;
  error?: string | null;
  summary?: Record<string, number>;
}

const SOURCE_STATUS: Record<string, string> = {
  applied: 'ok',
  noop: 'noop',
  planned: 'pending_approval',
  pending_approval: 'pending_approval',
  partial: 'partial',
  failed: 'failed',
  invalid: 'failed',
  error: 'failed',
};

async function auditAs(ctx: Ctx, userId: string | null, action: string, entityId: string, meta: Record<string, unknown>) {
  await ctx.db.insert(auditLog).values({ userId, action, entityType: 'gitops_source', entityId, meta });
}

async function alertFailure(ctx: Ctx, src: SourceRow, error: string, previous: string) {
  const fresh = previous !== 'failed' || src.lastError !== error;
  if (fresh && src.notifyChannelIds.length) {
    await notifyChannels(
      ctx,
      src.notifyChannelIds,
      noticeMessage(ctx, {
        title: `Config sync failed for "${src.name}"`,
        text: error,
        url: `/config-as-code?tab=sources&source=${src.id}`,
        state: 'down',
        severity: 'warning',
        dedupKey: `gitops:source:${src.id}`,
      }),
    ).catch((err) => ctx.log.warn('gitops: notifying a sync failure failed', err));
  }
  if (src.pageServiceId) {
    await createAlert(ctx, {
      serviceId: src.pageServiceId,
      summary: `Config sync failed for "${src.name}"`,
      details: error,
      severity: 'warning',
      source: 'gitops',
      dedupKey: `gitops:source:${src.id}`,
      meta: { sourceId: src.id },
    }).catch((err) => ctx.log.warn('gitops: paging a sync failure failed', err));
  }
}

async function noticeApproval(ctx: Ctx, src: SourceRow, plan: PlanRow) {
  if (!src.notifyChannelIds.length) return;
  const s = plan.summary;
  await notifyChannels(
    ctx,
    src.notifyChannelIds,
    noticeMessage(ctx, {
      title: `Config change waiting for approval in "${src.name}"`,
      text: `${plan.commitMessage ?? plan.commit ?? 'New commit'}: ${s.create ?? 0} to create, ${s.update ?? 0} to update, ${s.delete ?? 0} to delete`,
      url: `/config-as-code?tab=plans&plan=${plan.id}`,
      state: 'test',
      severity: 'info',
    }),
  ).catch((err) => ctx.log.warn('gitops: approval notice failed', err));
}

/**
 * Fetches a source and plans (or applies, with autoApply) its documents. Serialized per source. `force` re-plans
 * even when the commit did not change.
 */
export async function syncSource(ctx: Ctx, id: string, opts: { trigger: string; force?: boolean; userId?: string | null } = { trigger: 'manual' }): Promise<SyncOutcome> {
  return ctx.mutex.run(`gitops:sync:${id}`, async () => {
    const src = await getSource(ctx, id);
    if (!src.enabled && (opts.trigger === 'poll' || opts.trigger === 'webhook')) return { status: 'skipped', error: 'The source is disabled' };
    const now = new Date();
    const nextSyncAt = src.pollMinutes > 0 ? new Date(now.getTime() + src.pollMinutes * 60_000) : null;
    // A commit that was applied, waits for approval or was discarded is not planned again until it changes.
    const settled = ['ok', 'noop', 'pending_approval', 'discarded'].includes(src.lastStatus);
    const actor = await resolveActor(ctx, opts.userId ?? src.runAsUserId ?? src.createdBy);
    const finish = async (status: string, error: string | null, commit: string | null | undefined) => {
      await ctx.db
        .update(gitopsSources)
        .set({ lastSyncAt: now, lastStatus: status, lastError: error, nextSyncAt, ...(commit ? { lastCommit: commit } : {}) })
        .where(eq(gitopsSources.id, id));
      if (status === 'failed' || status === 'partial') await alertFailure(ctx, src, error ?? status, src.lastStatus);
      else await resolveSourcePageIfHealthy(ctx, id);
    };
    if (!actor) {
      const error = 'No user to run this sync as (set "run as" to an existing admin)';
      await finish('failed', error, null);
      return { status: 'error', error };
    }

    let snap: Snapshot | 'unchanged';
    try {
      snap = await fetchSnapshot(ctx, src, !opts.force && settled ? src.lastCommit : null);
    } catch (err) {
      const error = errorMessage(err);
      const plan = await recordFailedSync(ctx, { sourceId: id, origin: 'sync', userId: actor.userId }, { trigger: opts.trigger, commit: null }, error);
      await finish('failed', error, null);
      return { status: 'error', error, planId: plan.id };
    }
    if (snap === 'unchanged') {
      await ctx.db.update(gitopsSources).set({ lastSyncAt: now, nextSyncAt }).where(eq(gitopsSources.id, id));
      return { status: 'unchanged', commit: src.lastCommit };
    }

    const parsed = parseDocuments({ files: snap.files });
    if (!snap.files.length) parsed.warnings.push({ message: `No YAML or JSON files found${src.config.path ? ` under ${String(src.config.path)}` : ''}` });
    const scope: Scope = { sourceId: id, origin: 'sync', commit: snap.commit, userId: actor.userId, role: actor.role };
    const meta: RunMeta = { trigger: opts.trigger, commit: snap.commit, commitMessage: snap.message, commitAuthor: snap.author, ref: snap.ref };
    const io = ioForUser(ctx, actor.userId);
    let plan: PlanRow;
    try {
      if (!snap.files.length && src.prune) {
        // An empty checkout (wrong path, broken branch) must never delete everything.
        const error = 'No configuration files found; refusing to prune everything this source manages';
        plan = await recordFailedSync(ctx, scope, meta, error);
        await finish('failed', error, snap.commit);
        return { status: 'error', error, planId: plan.id, commit: snap.commit };
      }
      const env = sourceVariables(src.config);
      plan = src.autoApply
        ? await applyAndStore(ctx, io, parsed, scope, { prune: src.prune, env }, meta)
        : await planAndStore(ctx, io, parsed, scope, { prune: src.prune, env }, meta, { approval: true });
    } catch (err) {
      const error = apiErrorMessage(err);
      plan = await recordFailedSync(ctx, scope, meta, error);
      await finish('failed', error, snap.commit);
      return { status: 'error', error, planId: plan.id, commit: snap.commit };
    } finally {
      await io.close().catch(() => {});
    }
    const status = SOURCE_STATUS[plan.status] ?? 'failed';
    const error =
      plan.status === 'invalid'
        ? `${plan.errors.length} error${plan.errors.length === 1 ? '' : 's'}: ${plan.errors
            .slice(0, 3)
            .map((e) => String((e as { message?: unknown }).message ?? ''))
            .join('; ')}`
        : plan.error;
    await finish(status, status === 'failed' || status === 'partial' ? error : null, snap.commit);
    if (plan.status === 'pending_approval') await noticeApproval(ctx, src, plan);
    await auditAs(ctx, actor.userId, 'gitops.sync', id, { trigger: opts.trigger, commit: snap.commit, status: plan.status, planId: plan.id, summary: plan.summary });
    return { status: plan.status, planId: plan.id, commit: snap.commit, error, summary: plan.summary };
  });
}

/** Keeps a source's status in step when the plan it is waiting on is approved or discarded. */
export async function settleSourcePlan(ctx: Ctx, plan: PlanRow): Promise<void> {
  if (!plan.sourceId) return;
  const [src] = await ctx.db.select().from(gitopsSources).where(eq(gitopsSources.id, plan.sourceId));
  if (!src || src.lastStatus !== 'pending_approval' || (plan.commit ?? null) !== (src.lastCommit ?? null)) return;
  const status = plan.status === 'discarded' ? 'discarded' : (SOURCE_STATUS[plan.status] ?? 'failed');
  const error = status === 'failed' || status === 'partial' ? (plan.error ?? status) : null;
  await ctx.db.update(gitopsSources).set({ lastStatus: status, lastError: error }).where(eq(gitopsSources.id, src.id));
  if (error) await alertFailure(ctx, src, error, src.lastStatus);
  else await resolveSourcePageIfHealthy(ctx, src.id);
}

/** Re-applies the documents of the source's last successful apply (drift revert). */
export async function revertSourceDrift(ctx: Ctx, src: SourceRow): Promise<{ status: string; error?: string | null; planId?: string }> {
  const last = await lastAppliedPlan(ctx, src.id);
  if (!last) return { status: 'skipped', error: 'Nothing has been applied from this source yet' };
  const actor = await resolveActor(ctx, src.runAsUserId ?? src.createdBy);
  if (!actor) return { status: 'failed', error: 'No user to run as' };
  const { input, env } = storedInput(ctx, last);
  const io = ioForUser(ctx, actor.userId);
  try {
    const plan = await applyAndStore(
      ctx,
      io,
      input,
      { sourceId: src.id, origin: 'sync', commit: last.commit, userId: actor.userId, role: actor.role },
      { prune: false, env },
      { trigger: 'drift-revert', commit: last.commit, commitMessage: last.commitMessage, commitAuthor: last.commitAuthor, ref: last.ref },
    );
    return { status: plan.status, error: plan.error, planId: plan.id };
  } finally {
    await io.close().catch(() => {});
  }
}

/** Sources whose poll interval has elapsed. */
export async function dueSources(ctx: Ctx, now = new Date()): Promise<SourceRow[]> {
  return ctx.db
    .select()
    .from(gitopsSources)
    .where(and(eq(gitopsSources.enabled, true), gt(gitopsSources.pollMinutes, 0), or(isNull(gitopsSources.nextSyncAt), lte(gitopsSources.nextSyncAt, now))))
    .orderBy(asc(gitopsSources.nextSyncAt));
}

// ---------------------------------------------------------------- webhooks

export type WebhookVerdict = { ok: true } | { ok: false; status: number; error: string };

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Verifies a delivery: GitHub (`X-Hub-Signature-256` HMAC of the raw body) or GitLab (`X-Gitlab-Token`). */
export function verifyWebhook(ctx: Ctx, src: SourceRow, headers: Record<string, string | string[] | undefined>, raw: Buffer): WebhookVerdict {
  const secret = sourceSecrets(ctx, src).webhookSecret;
  if (!secret) return { ok: false, status: 403, error: 'This source has no webhook secret; set one to accept webhooks' };
  const sig = headers['x-hub-signature-256'];
  if (typeof sig === 'string') {
    const expected = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
    return safeEqual(sig.trim(), expected) ? { ok: true } : { ok: false, status: 401, error: 'Invalid signature' };
  }
  const token = headers['x-gitlab-token'];
  if (typeof token === 'string') return safeEqual(token, secret) ? { ok: true } : { ok: false, status: 401, error: 'Invalid token' };
  return { ok: false, status: 401, error: 'Missing X-Hub-Signature-256 header' };
}

/** Whether a push delivery concerns the source's branch (other events and refs are ignored). */
export function webhookRelevant(src: SourceRow, event: string | undefined, payload: unknown): { relevant: boolean; reason?: string } {
  if (event === 'ping') return { relevant: false, reason: 'ping' };
  const ref = (payload as { ref?: unknown } | null)?.ref;
  if (src.type === 'github' && typeof ref === 'string') {
    const branch = String(src.config.branch ?? 'main');
    if (ref !== `refs/heads/${branch}`) return { relevant: false, reason: `ignored push to ${ref} (watching ${branch})` };
  }
  if (event && !['push', 'Push Hook', 'workflow_dispatch'].includes(event)) return { relevant: false, reason: `ignored ${event} event` };
  return { relevant: true };
}

