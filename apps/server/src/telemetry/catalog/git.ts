// Git sync: reads Backstage / Datadog definition files from GitHub (or GitHub Enterprise)
// repositories and merges them into the catalog field by field. Git is the source of truth for
// the fields its files set; edits made in Opsvorn survive until git changes the same field, which
// is recorded as a conflict to settle instead of being overwritten.
import { and, eq } from 'drizzle-orm';
import { catalogEntities, catalogGitSources } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, errorMessage, notFound } from '../../lib/util';
import { ENTITY_FIELDS, entityRef, type EntityInput, type EntityKind, type GitSource, type GitSyncResult } from '../../shared/catalog';
import { openValue, sealValue } from '../intake/secrets';
import { completeFields, normField, parseDefinitions, sameField, type ParsedEntity } from './definitions';
import { entityFields, loadCatalog, resolveOncall, saveEntity, type CatalogSnapshot } from './entities';
import { rescore } from './scorecards';

type SourceRow = typeof catalogGitSources.$inferSelect;
type EntityRow = typeof catalogEntities.$inferSelect;

export const DEFINITION_FILE_RE = /(^|\/)(catalog-info|service\.datadog|entity\.datadog)\.(ya?ml|json)$/i;
const MAX_FILES = 500;
const MAX_FILE_BYTES = 256 * 1024;
const TIMEOUT_MS = 15_000;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[^\s~^:?*[\\]{1,200}$/;

export interface GitSourceInput {
  name?: string;
  repo?: string;
  branch?: string;
  path?: string;
  apiUrl?: string;
  /** New token; '' clears it, undefined keeps the current one. */
  token?: string | null;
  intervalMinutes?: number;
  enabled?: boolean;
}

function presentSource(r: SourceRow, counts?: { entities: number; conflicts: number }): GitSource {
  const status = r.lastStatus === 'ok' || r.lastStatus === 'error' ? r.lastStatus : 'never';
  return {
    id: r.id,
    name: r.name,
    repo: r.repo,
    branch: r.branch,
    path: r.path,
    apiUrl: r.apiUrl,
    hasToken: !!r.token,
    intervalMinutes: r.intervalMinutes,
    enabled: r.enabled,
    lastSyncAt: r.lastSyncAt?.getTime() ?? null,
    lastStatus: status,
    lastError: r.lastError,
    lastCommit: r.lastCommit,
    lastStats: r.lastStats ?? {},
    entities: counts?.entities ?? 0,
    conflicts: counts?.conflicts ?? 0,
    createdAt: r.createdAt.getTime(),
    updatedAt: r.updatedAt.getTime(),
  };
}

function normalizeInput(input: GitSourceInput): GitSourceInput {
  const out = { ...input };
  if (out.repo !== undefined) {
    out.repo = out.repo
      .trim()
      .replace(/^https?:\/\/[^/]+\//, '')
      .replace(/\.git$/, '')
      .replace(/\/+$/, '');
    if (!REPO_RE.test(out.repo)) throw badRequest('Repository must look like owner/name');
  }
  if (out.branch !== undefined) {
    out.branch = out.branch.trim() || 'main';
    if (!BRANCH_RE.test(out.branch)) throw badRequest('Invalid branch');
  }
  if (out.path !== undefined) out.path = out.path.trim().replace(/^\/+|\/+$/g, '');
  if (out.path !== undefined && out.path.split('/').includes('..')) throw badRequest('Invalid path');
  if (out.apiUrl !== undefined) {
    const url = out.apiUrl.trim().replace(/\/+$/, '') || 'https://api.github.com';
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw badRequest('Invalid API URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw badRequest('Invalid API URL');
    out.apiUrl = url;
  }
  return out;
}

export async function listGitSources(ctx: Ctx): Promise<GitSource[]> {
  const [srcRows, entRows] = await Promise.all([
    ctx.db.select().from(catalogGitSources).orderBy(catalogGitSources.name),
    ctx.db.select({ gitSourceId: catalogEntities.gitSourceId, source: catalogEntities.source, conflicts: catalogEntities.conflicts }).from(catalogEntities),
  ]);
  const counts = new Map<string, { entities: number; conflicts: number }>();
  for (const e of entRows) {
    if (!e.gitSourceId || e.source !== 'git') continue;
    const c = counts.get(e.gitSourceId) ?? { entities: 0, conflicts: 0 };
    c.entities++;
    c.conflicts += Object.keys(e.conflicts ?? {}).length;
    counts.set(e.gitSourceId, c);
  }
  return srcRows.map((r) => presentSource(r, counts.get(r.id)));
}

async function loadSource(ctx: Ctx, id: string): Promise<SourceRow> {
  const [r] = await ctx.db.select().from(catalogGitSources).where(eq(catalogGitSources.id, id));
  if (!r) throw notFound('Git source');
  return r;
}

export async function getGitSource(ctx: Ctx, id: string): Promise<GitSource> {
  await loadSource(ctx, id);
  return (await listGitSources(ctx)).find((s) => s.id === id)!;
}

export async function createGitSource(ctx: Ctx, raw: GitSourceInput): Promise<GitSource> {
  const input = normalizeInput(raw);
  if (!input.repo) throw badRequest('Repository is required');
  const [r] = await ctx.db
    .insert(catalogGitSources)
    .values({
      name: input.name?.trim() || input.repo,
      repo: input.repo,
      branch: input.branch ?? 'main',
      path: input.path ?? '',
      apiUrl: input.apiUrl ?? 'https://api.github.com',
      token: input.token ? sealValue(ctx.secret, input.token) : null,
      intervalMinutes: input.intervalMinutes ?? 15,
      enabled: input.enabled ?? true,
    })
    .returning();
  return getGitSource(ctx, r!.id);
}

export async function updateGitSource(ctx: Ctx, id: string, raw: GitSourceInput): Promise<GitSource> {
  const current = await loadSource(ctx, id);
  const input = normalizeInput(raw);
  // A stored token only goes to the host it was entered for, so a changed API URL can't redirect it.
  if (input.apiUrl !== undefined && input.token === undefined && current.token && new URL(input.apiUrl).origin !== new URL(current.apiUrl).origin) {
    throw badRequest('Enter the access token again (or remove it) when changing the API host');
  }
  const set: Partial<typeof catalogGitSources.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name.trim() || input.repo || 'repository';
  for (const k of ['repo', 'branch', 'path', 'apiUrl', 'intervalMinutes', 'enabled'] as const) {
    if (input[k] !== undefined) (set as Record<string, unknown>)[k] = input[k];
  }
  if (input.token !== undefined) set.token = input.token ? sealValue(ctx.secret, input.token) : null;
  // A different repository or branch starts over.
  if (input.repo !== undefined || input.branch !== undefined || input.path !== undefined) set.lastCommit = null;
  await ctx.db.update(catalogGitSources).set(set).where(eq(catalogGitSources.id, id));
  return getGitSource(ctx, id);
}

/** Deletes a source; its entities stay in the catalog, detached from git. */
export async function deleteGitSource(ctx: Ctx, id: string): Promise<{ detached: number }> {
  await loadSource(ctx, id);
  const detached = await ctx.db
    .update(catalogEntities)
    .set({ ...DETACH, updatedAt: new Date() })
    .where(eq(catalogEntities.gitSourceId, id))
    .returning({ id: catalogEntities.id });
  await ctx.db.delete(catalogGitSources).where(eq(catalogGitSources.id, id));
  return { detached: detached.length };
}

const DETACH = { source: 'ui', gitSourceId: null, path: null, sourceHash: null, synced: {}, conflicts: {} } as const;

// ---------------------------------------------------------------- GitHub

interface TreeEntry {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

class GitHub {
  constructor(
    private readonly src: SourceRow,
    private readonly token: string | null,
  ) {}

  async get<T>(path: string): Promise<T> {
    const base = this.src.apiUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'Opsvorn-Catalog',
      'x-github-api-version': '2022-11-28',
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let res: Response;
    try {
      res = await fetch(`${base}/repos/${this.src.repo}${path}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      const msg = err instanceof Error ? (err.name === 'TimeoutError' ? 'timed out' : err.message) : String(err);
      throw new Error(`GitHub request failed: ${msg}`);
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = String(((await res.json()) as { message?: unknown }).message ?? '');
      } catch {
        // not JSON
      }
      const hint = res.status === 404 ? ' (check the repository, branch and token access)' : res.status === 401 ? ' (invalid token)' : '';
      throw new Error(`GitHub ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}${hint}`);
    }
    return (await res.json()) as T;
  }

  async head(): Promise<{ commit: string; tree: string }> {
    const c = await this.get<{ sha?: string; commit?: { tree?: { sha?: string } } }>(`/commits/${encodeURIComponent(this.src.branch)}`);
    if (!c.sha || !c.commit?.tree?.sha) throw new Error('GitHub returned an unexpected commit');
    return { commit: c.sha, tree: c.commit.tree.sha };
  }

  async tree(sha: string): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const t = await this.get<{ tree?: TreeEntry[]; truncated?: boolean }>(`/git/trees/${sha}?recursive=1`);
    return { entries: Array.isArray(t.tree) ? t.tree : [], truncated: !!t.truncated };
  }

  async blob(sha: string): Promise<string> {
    const b = await this.get<{ content?: string; encoding?: string }>(`/git/blobs/${sha}`);
    if (typeof b.content !== 'string') throw new Error('GitHub returned an unexpected blob');
    return b.encoding === 'base64' ? Buffer.from(b.content, 'base64').toString('utf8') : b.content;
  }
}

// ---------------------------------------------------------------- merge

type Conflicts = EntityRow['conflicts'];

export interface MergeOutcome {
  /** Fields to write locally. */
  apply: EntityInput;
  /** New merge base. */
  synced: Record<string, unknown>;
  conflicts: Conflicts;
}

/**
 * Three-way merge of one entity: `base` is what git said last time, `remote` what it says now and
 * `local` the current catalog value. Remote changes win when the field was not edited locally;
 * both sides changing it differently is a conflict (local kept, base unchanged so it is re-checked).
 * On the first sync (no base) git wins for every field it sets.
 */
export function mergeEntity(base: Record<string, unknown> | null, remote: Record<string, unknown>, local: Record<string, unknown> | null, previous: Conflicts, now: Date): MergeOutcome {
  const apply: Record<string, unknown> = {};
  const synced: Record<string, unknown> = {};
  const conflicts: Conflicts = {};
  for (const f of ENTITY_FIELDS) {
    const r = remote[f] ?? null;
    const l = local ? (local[f] ?? null) : null;
    if (!base) {
      if (normField(r) !== 'null' && !sameField(r, l)) apply[f] = r;
      synced[f] = r;
      continue;
    }
    const b = base[f] ?? null;
    if (sameField(r, b)) {
      synced[f] = b;
      continue;
    }
    if (sameField(l, b) || sameField(l, r)) {
      if (!sameField(l, r)) apply[f] = r;
      synced[f] = r;
      continue;
    }
    const prev = previous[f];
    conflicts[f] = { local: l, remote: r, at: prev && sameField(prev.remote, r) ? prev.at : now.toISOString() };
    synced[f] = b;
  }
  return { apply: apply as EntityInput, synced, conflicts };
}

// ---------------------------------------------------------------- sync

function emptyResult(): GitSyncResult {
  return { status: 'ok', commit: null, files: 0, created: 0, updated: 0, unchanged: 0, removed: 0, conflicts: 0, warnings: [], error: null };
}

interface FileDefs {
  path: string;
  sha: string;
  entities: ParsedEntity[];
}

async function applyEntity(ctx: Ctx, src: SourceRow, snap: CatalogSnapshot, rowsByRef: Map<string, EntityRow>, file: FileDefs, p: ParsedEntity, res: GitSyncResult, now: Date): Promise<void> {
  const ref = entityRef(p.kind, p.name);
  const row = rowsByRef.get(ref);
  if (row && row.source === 'git' && row.gitSourceId && row.gitSourceId !== src.id) {
    res.warnings.push(`${file.path}: ${ref} is managed by another repository (skipped)`);
    return;
  }
  const current = snap.byRef.get(ref) ?? null;
  const mine = row && row.gitSourceId === src.id && row.source === 'git';
  const base = mine && row.synced && Object.keys(row.synced).length ? row.synced : null;
  const remote = completeFields(p.fields);
  if (p.oncall) {
    const id = await resolveOncall(ctx, p.oncall);
    if (id) remote.oncallServiceId = id;
    else {
      res.warnings.push(`${file.path}: ${ref}: on-call service "${p.oncall}" not found`);
      remote.oncallServiceId = base ? (base.oncallServiceId ?? null) : null;
    }
  }
  for (const w of p.warnings) res.warnings.push(`${file.path}: ${w}`);
  const local = current ? (entityFields(current) as unknown as Record<string, unknown>) : null;
  const merged = mergeEntity(base, remote, local, mine ? (row.conflicts ?? {}) : {}, now);
  const unchanged =
    mine &&
    !Object.keys(merged.apply).length &&
    row.path === file.path &&
    row.sourceHash === file.sha &&
    sameField(merged.conflicts, row.conflicts ?? {}) &&
    ENTITY_FIELDS.every((f) => sameField(merged.synced[f], row.synced?.[f]));
  res.conflicts += Object.keys(merged.conflicts).length;
  if (unchanged) {
    res.unchanged++;
    return;
  }
  try {
    const { created } = await saveEntity(ctx, p.kind, p.name, merged.apply, {
      managedBy: 'git',
      git: { sourceId: src.id, path: file.path, hash: file.sha, synced: merged.synced, conflicts: merged.conflicts },
    });
    if (created || !current) res.created++;
    else res.updated++;
  } catch (err) {
    res.warnings.push(`${file.path}: ${ref}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Syncs one source. Unless `force`, an unchanged branch head is skipped and files whose blob is
 * already applied are not downloaded again.
 */
export async function syncGitSource(ctx: Ctx, id: string, opts: { force?: boolean } = {}): Promise<GitSyncResult> {
  return ctx.mutex.run(`catalog:git:${id}`, async () => {
    const src = await loadSource(ctx, id);
    const res = emptyResult();
    const now = new Date();
    let changed = false;
    try {
      const token = src.token ? openValue(ctx.secret, src.token) : null;
      const gh = new GitHub(src, token);
      const head = await gh.head();
      res.commit = head.commit;
      if (!opts.force && src.lastCommit === head.commit && src.lastStatus === 'ok') {
        res.status = 'unchanged';
        await ctx.db.update(catalogGitSources).set({ lastSyncAt: now }).where(eq(catalogGitSources.id, id));
        return res;
      }
      const { entries, truncated } = await gh.tree(head.tree);
      if (truncated) res.warnings.push('The repository tree is too large; some files may be missing');
      const prefix = src.path ? `${src.path}/` : '';
      let files = entries.filter((e) => e.type === 'blob' && DEFINITION_FILE_RE.test(e.path) && (!prefix || e.path.startsWith(prefix)));
      files.sort((a, b) => a.path.localeCompare(b.path));
      if (files.length > MAX_FILES) {
        res.warnings.push(`Only the first ${MAX_FILES} of ${files.length} definition files are read`);
        files = files.slice(0, MAX_FILES);
      }
      res.files = files.length;

      const rows = await ctx.db.select().from(catalogEntities);
      const rowsByRef = new Map(rows.map((r) => [entityRef(r.kind, r.name), r]));
      const mine = rows.filter((r) => r.gitSourceId === src.id && r.source === 'git');
      const appliedShas = new Map<string, Set<string>>();
      for (const r of mine) if (r.path && r.sourceHash) appliedShas.set(r.path, new Set([...(appliedShas.get(r.path) ?? []), r.sourceHash]));

      // Fetch changed files, then parse them; Backstage resources referenced across files get the
      // kind (datastore or queue) their own definition declares.
      const contents: { path: string; sha: string; content: string }[] = [];
      const skippedPaths = new Set<string>();
      for (const f of files) {
        const applied = appliedShas.get(f.path);
        if (!opts.force && applied?.size === 1 && applied.has(f.sha)) {
          skippedPaths.add(f.path);
          continue;
        }
        if ((f.size ?? 0) > MAX_FILE_BYTES) {
          res.warnings.push(`${f.path}: larger than ${MAX_FILE_BYTES / 1024} KB (skipped)`);
          skippedPaths.add(f.path);
          continue;
        }
        contents.push({ path: f.path, sha: f.sha, content: await gh.blob(f.sha) });
      }
      const snap = await loadCatalog(ctx);
      const resourceKinds = new Map<string, EntityKind>();
      for (const e of snap.entities) if (e.kind === 'queue' || e.kind === 'datastore') resourceKinds.set(e.name, e.kind);
      for (const c of contents) {
        for (const p of parseDefinitions(c.content).entities) if (p.kind === 'queue' || p.kind === 'datastore') resourceKinds.set(p.name, p.kind);
      }
      const parsed: FileDefs[] = contents.map((c) => {
        const r = parseDefinitions(c.content, { label: c.path, resourceKind: (n) => resourceKinds.get(n) ?? null });
        res.warnings.push(...r.warnings, ...r.errors);
        return { path: c.path, sha: c.sha, entities: r.entities };
      });

      const seen = new Set<string>();
      for (const file of parsed) {
        for (const p of file.entities) {
          const ref = entityRef(p.kind, p.name);
          if (seen.has(ref)) {
            res.warnings.push(`${file.path}: ${ref} is also defined in another file (skipped)`);
            continue;
          }
          seen.add(ref);
          await applyEntity(ctx, src, snap, rowsByRef, file, p, res, now);
        }
      }
      // Entities from unchanged files are still defined.
      for (const r of mine) {
        if (r.path && skippedPaths.has(r.path)) {
          seen.add(entityRef(r.kind, r.name));
          res.unchanged++;
          res.conflicts += Object.keys(r.conflicts ?? {}).length;
        }
      }
      // Entities no longer in git stay in the catalog, detached.
      for (const r of mine) {
        if (seen.has(entityRef(r.kind, r.name))) continue;
        await ctx.db
          .update(catalogEntities)
          .set({ ...DETACH, updatedAt: now })
          .where(and(eq(catalogEntities.id, r.id), eq(catalogEntities.gitSourceId, src.id)));
        res.removed++;
      }
      changed = res.created + res.updated + res.removed > 0;
      res.warnings = [...new Set(res.warnings)].slice(0, 200);
      await ctx.db
        .update(catalogGitSources)
        .set({
          lastSyncAt: now,
          lastStatus: 'ok',
          lastError: null,
          lastCommit: head.commit,
          lastStats: { files: res.files, created: res.created, updated: res.updated, unchanged: res.unchanged, removed: res.removed, conflicts: res.conflicts, warnings: res.warnings.length },
        })
        .where(eq(catalogGitSources.id, id));
    } catch (err) {
      res.status = 'error';
      res.error = err instanceof Error ? err.message : String(err);
      await ctx.db.update(catalogGitSources).set({ lastSyncAt: now, lastStatus: 'error', lastError: res.error.slice(0, 1000) }).where(eq(catalogGitSources.id, id));
    }
    if (changed) await rescore(ctx).catch((err: unknown) => ctx.log.warn(`catalog: rescore after git sync failed: ${errorMessage(err)}`));
    return res;
  });
}

/** Runs due syncs (one source at a time). */
export async function gitSyncTick(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = (await ctx.db.select().from(catalogGitSources).where(eq(catalogGitSources.enabled, true))).filter(
    (s) => !s.lastSyncAt || s.lastSyncAt.getTime() + s.intervalMinutes * 60_000 <= now,
  );
  for (const s of due) {
    const r = await syncGitSource(ctx, s.id);
    if (r.status === 'error') ctx.log.warn(`catalog: git sync of ${s.name} failed: ${r.error}`);
  }
  return due.length;
}
