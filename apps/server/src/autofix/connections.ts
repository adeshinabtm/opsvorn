// The autofix policy (one workspace setting) and the GitHub / GitLab connections that read code and
// open pull requests. Tokens are sealed at rest and never leave the server.

import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { autofixConnections } from '../db/schema';
import type { Ctx } from '../engine/context';
import { getSetting, setSetting } from '../engine/context';
import { errorMessage, notFound } from '../lib/util';
import type { AutofixConnection, AutofixConnectionTest, AutofixPolicy, AutofixScmProvider } from '../shared/autofix';
import { AUTOFIX_SCM_PROVIDERS, AUTOFIX_SOURCES, DEFAULT_SCM_API, defaultAutofixPolicy, globMatch } from '../shared/autofix';
import { openValue, sealValue } from '../telemetry/intake/secrets';
import { scmClient, type ScmClient } from './scm';

export const POLICY_KEY = 'autofix.policy';

// ---------------------------------------------------------------- policy

const strList = (max: number, len = 300) => z.array(z.string().trim().min(1).max(len)).max(max);

/** A branch prefix git accepts as the start of a ref name. */
export const BRANCH_PREFIX_RE = /^(?!\/)(?!.*\/\/)(?!.*\.\.)(?!.*@\{)[A-Za-z0-9._/-]{1,60}$/;

export const policySchema = z
  .object({
    enabled: z.boolean(),
    sources: z.array(z.enum(AUTOFIX_SOURCES)).max(AUTOFIX_SOURCES.length),
    repos: strList(100, 200),
    requireApproval: z.boolean(),
    openRole: z.enum(['responder', 'admin']),
    suggestOnly: z.boolean(),
    maxFiles: z.number().int().min(1).max(50),
    maxLines: z.number().int().min(1).max(5000),
    deniedPaths: strList(200, 200),
    useModel: z.boolean(),
    providerId: z.string().trim().min(1).max(100).nullable(),
    pathMappings: z.array(z.object({ from: z.string().max(300), to: z.string().max(300) })).max(50),
    branchPrefix: z.string().trim().regex(BRANCH_PREFIX_RE, 'Use letters, digits, ".", "_", "-" and "/" (no "..", "//" or leading "/")'),
    labels: strList(10, 50),
    quarantineFlaky: z.boolean(),
    postToIncident: z.boolean(),
  })
  .partial();

export function normalizePolicy(raw: unknown): AutofixPolicy {
  const def = defaultAutofixPolicy();
  if (!raw || typeof raw !== 'object') return def;
  const out = { ...def } as AutofixPolicy;
  // Each field on its own: one bad value (an older shape) does not reset the rest.
  for (const [key, schema] of Object.entries(policySchema.shape)) {
    const v = (raw as Record<string, unknown>)[key];
    if (v === undefined) continue;
    const r = (schema as z.ZodTypeAny).safeParse(v);
    if (r.success && r.data !== undefined) (out as unknown as Record<string, unknown>)[key] = r.data;
  }
  return out;
}

export async function getPolicy(ctx: Pick<Ctx, 'db'>): Promise<AutofixPolicy> {
  return normalizePolicy(await getSetting<unknown>(ctx.db, POLICY_KEY, null));
}

/** Merges a partial policy into the stored one (absent: the defaults, approval required). */
export async function savePolicy(ctx: Pick<Ctx, 'db'>, patch: z.infer<typeof policySchema>): Promise<AutofixPolicy> {
  const next = normalizePolicy({ ...(await getPolicy(ctx)), ...patch });
  await setSetting(ctx.db, POLICY_KEY, next);
  return next;
}

export const repoAllowed = (policy: Pick<AutofixPolicy, 'repos'>, repo: string) => !policy.repos.length || policy.repos.some((g) => globMatch(g, repo));

// ---------------------------------------------------------------- connections

type Row = typeof autofixConnections.$inferSelect;

export const connectionSchema = z.object({
  name: z.string().trim().min(1).max(100),
  provider: z.enum(AUTOFIX_SCM_PROVIDERS),
  apiUrl: z
    .string()
    .trim()
    .max(300)
    .refine((v) => !v || /^https?:\/\/[^\s/]+/i.test(v), 'Use an http(s) URL')
    .optional(),
  repos: strList(100, 200).optional(),
  defaultBranch: z.string().trim().min(1).max(200).nullable().optional(),
  token: z.string().trim().min(1).max(500).nullable().optional(),
  enabled: z.boolean().optional(),
});

export const connectionPatchSchema = connectionSchema.partial();

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toConnection(r: Row): AutofixConnection {
  return {
    id: r.id,
    name: r.name,
    provider: r.provider as AutofixScmProvider,
    apiUrl: r.apiUrl,
    repos: r.repos ?? [],
    defaultBranch: r.defaultBranch,
    hasToken: !!r.token,
    enabled: r.enabled,
    lastUsedAt: iso(r.lastUsedAt),
    lastError: r.lastError,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

export async function listConnections(ctx: Pick<Ctx, 'db'>): Promise<AutofixConnection[]> {
  return (await ctx.db.select().from(autofixConnections).orderBy(asc(autofixConnections.name), asc(autofixConnections.createdAt))).map(toConnection);
}

async function row(ctx: Pick<Ctx, 'db'>, id: string): Promise<Row> {
  const [r] = await ctx.db.select().from(autofixConnections).where(eq(autofixConnections.id, id));
  if (!r) throw notFound('Connection');
  return r;
}

export async function createConnection(ctx: Pick<Ctx, 'db' | 'secret'>, input: z.infer<typeof connectionSchema>, userId: string | null): Promise<AutofixConnection> {
  const [r] = await ctx.db
    .insert(autofixConnections)
    .values({
      name: input.name,
      provider: input.provider,
      apiUrl: (input.apiUrl || DEFAULT_SCM_API[input.provider]).replace(/\/+$/, ''),
      repos: input.repos ?? [],
      defaultBranch: input.defaultBranch ?? null,
      token: input.token ? sealValue(ctx.secret, input.token) : null,
      enabled: input.enabled ?? true,
      createdBy: userId,
    })
    .returning();
  return toConnection(r!);
}

export async function updateConnection(ctx: Pick<Ctx, 'db' | 'secret'>, id: string, patch: z.infer<typeof connectionPatchSchema>): Promise<AutofixConnection> {
  const cur = await row(ctx, id);
  const provider = patch.provider ?? (cur.provider as AutofixScmProvider);
  const set: Partial<typeof autofixConnections.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.provider !== undefined) set.provider = patch.provider;
  if (patch.apiUrl !== undefined || patch.provider !== undefined) set.apiUrl = (patch.apiUrl || (patch.provider && patch.provider !== cur.provider ? DEFAULT_SCM_API[provider] : cur.apiUrl)).replace(/\/+$/, '');
  if (patch.repos !== undefined) set.repos = patch.repos;
  if (patch.defaultBranch !== undefined) set.defaultBranch = patch.defaultBranch;
  if (patch.token !== undefined) set.token = patch.token ? sealValue(ctx.secret, patch.token) : null;
  if (patch.enabled !== undefined) set.enabled = patch.enabled;
  // A new token or address gets a clean slate.
  if (patch.token !== undefined || set.apiUrl !== undefined) set.lastError = null;
  const [r] = await ctx.db.update(autofixConnections).set(set).where(eq(autofixConnections.id, id)).returning();
  return toConnection(r!);
}

export async function deleteConnection(ctx: Pick<Ctx, 'db'>, id: string): Promise<void> {
  await row(ctx, id);
  await ctx.db.delete(autofixConnections).where(eq(autofixConnections.id, id));
}

export interface ResolvedConnection {
  connection: AutofixConnection;
  client: ScmClient | null;
}

function clientFor(ctx: Pick<Ctx, 'secret'>, r: Row): ScmClient | null {
  if (!r.token) return null;
  return scmClient({ provider: r.provider as AutofixScmProvider, apiUrl: r.apiUrl, token: openValue(ctx.secret, r.token) });
}

export async function connectionById(ctx: Pick<Ctx, 'db' | 'secret'>, id: string): Promise<ResolvedConnection> {
  const r = await row(ctx, id);
  return { connection: toConnection(r), client: clientFor(ctx, r) };
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};

/** Host of the connection's web UI (api.github.com serves github.com). */
const webHost = (r: Pick<Row, 'provider' | 'apiUrl'>) => {
  const h = hostOf(r.apiUrl);
  return r.provider === 'github' && h === 'api.github.com' ? 'github.com' : h;
};

/**
 * The connection for a repository: enabled, serving the repository (its globs) and on the repository's
 * host when that is known (null for a bare owner/name). A connection that lists the repository serves it
 * whatever the host (GitHub Enterprise or GitLab behind another name). Connections with a token come
 * first, then those listing repositories explicitly.
 */
export async function connectionFor(ctx: Pick<Ctx, 'db' | 'secret'>, repo: string, host: string | null): Promise<ResolvedConnection | null> {
  const rows = (await ctx.db.select().from(autofixConnections).orderBy(asc(autofixConnections.createdAt))).filter((r) => r.enabled);
  const listed = (r: Row) => !!r.repos?.length && r.repos.some((g) => globMatch(g, repo));
  const fits = rows.filter((r) => (!r.repos?.length || listed(r)) && (!host || webHost(r) === host.toLowerCase()));
  const pool = fits.length ? fits : rows.filter(listed);
  const ranked = pool.sort((a, b) => Number(!!b.token) - Number(!!a.token) || Number(listed(b)) - Number(listed(a)));
  const r = ranked[0];
  return r ? { connection: toConnection(r), client: clientFor(ctx, r) } : null;
}

export async function markConnectionUsed(ctx: Pick<Ctx, 'db'>, id: string, error: string | null): Promise<void> {
  await ctx.db
    .update(autofixConnections)
    .set({ lastUsedAt: new Date(), lastError: error ? error.slice(0, 500) : null })
    .where(eq(autofixConnections.id, id))
    .catch(() => undefined);
}

/** Checks the token: who it belongs to and, when the connection lists exact repositories, that it can see the first. */
export async function testConnection(ctx: Pick<Ctx, 'db' | 'secret'>, id: string): Promise<AutofixConnectionTest> {
  const { connection, client } = await connectionById(ctx, id);
  if (!client) return { ok: false, message: 'Add a token first.', user: null };
  let user: string | null = null;
  try {
    user = await client.whoami();
    const exact = connection.repos.find((g) => !/[*?]/.test(g));
    if (exact) {
      const info = await client.repoInfo(exact);
      await markConnectionUsed(ctx, id, null);
      return { ok: true, message: `Signed in as ${user}; ${exact} is reachable (default branch ${info.defaultBranch}).`, user };
    }
    await markConnectionUsed(ctx, id, null);
    return { ok: true, message: `Signed in as ${user}.`, user };
  } catch (err) {
    const message = errorMessage(err);
    await markConnectionUsed(ctx, id, message);
    return { ok: false, message, user };
  }
}
