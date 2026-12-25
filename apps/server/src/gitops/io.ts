import { and, eq, lt } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { apiKeys, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { randomToken, sha256 } from '../lib/crypto';
import { HttpError } from '../lib/util';

/** An API call made on behalf of gitops failed. */
export class ApiCallError extends Error {
  constructor(
    public status: number,
    message: string,
    public body: unknown,
  ) {
    super(message);
  }
}

/** Calls Opsvorn's own REST API in-process, with the caller's identity (so RBAC, validation and audit all apply). */
export interface KindIO {
  get<T = any>(path: string): Promise<T>;
  post<T = any>(path: string, body?: unknown): Promise<T>;
  put<T = any>(path: string, body: unknown): Promise<T>;
  patch<T = any>(path: string, body: unknown): Promise<T>;
  del<T = any>(path: string): Promise<T>;
  /** Releases credentials minted for this client. */
  close(): Promise<void>;
}

const apps = new WeakMap<Ctx, FastifyInstance>();

export function setGitopsApp(ctx: Ctx, app: FastifyInstance) {
  apps.set(ctx, app);
}

export function appFor(ctx: Ctx): FastifyInstance {
  const app = apps.get(ctx);
  if (!app) throw new HttpError(503, 'Config as code is not ready yet');
  return app;
}

type Headers = Record<string, string>;

/** Header carried by gitops' own in-process API calls; the value is random per process so clients cannot forge it. */
export const GITOPS_CALL_HEADER = 'x-opsvorn-gitops';
const CALL_TOKEN = randomToken(24);

/** Whether a request is an in-process call made by config as code (plan/apply/sync). */
export const isGitopsCall = (req: Pick<FastifyRequest, 'headers'>) => req.headers[GITOPS_CALL_HEADER] === CALL_TOKEN;

function client(app: FastifyInstance, headers: () => Promise<Headers>, close: () => Promise<void> = async () => {}): KindIO {
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => {
    const res = await app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { ...(await headers()), 'user-agent': 'opsvorn-gitops', [GITOPS_CALL_HEADER]: CALL_TOKEN, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    let data: unknown = null;
    try {
      data = res.body ? JSON.parse(res.body) : null;
    } catch {
      data = res.body;
    }
    if (res.statusCode >= 400) {
      const message = (data as { error?: unknown } | null)?.error;
      throw new ApiCallError(res.statusCode, typeof message === 'string' ? message : `HTTP ${res.statusCode}`, data);
    }
    return data as any;
  };
  return {
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b ?? {}),
    put: (p, b) => call('PUT', p, b),
    patch: (p, b) => call('PATCH', p, b),
    del: (p) => call('DELETE', p),
    close,
  };
}

/** Acts as the HTTP caller: forwards their session cookie or API key. */
export function ioForRequest(ctx: Ctx, req: FastifyRequest): KindIO {
  const headers: Headers = {};
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  if (req.headers.cookie) headers.cookie = req.headers.cookie;
  return client(appFor(ctx), async () => headers);
}

const EPHEMERAL_KEY = 'Config as code sync (temporary)';

/**
 * Acts as a stored user for background work (Git sync, webhooks, drift reverts) through a short-lived API key,
 * so the regular authentication path applies whatever auth implementation is mounted.
 */
export function ioForUser(ctx: Ctx, userId: string): KindIO {
  let token: string | null = null;
  let keyId: string | null = null;
  const mint = async () => {
    if (token) return token;
    const [user] = await ctx.db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId));
    if (!user) throw new HttpError(409, 'The user this source runs as no longer exists; pick another one in the source settings');
    const t = `vgl_${randomToken(32)}`;
    const [key] = await ctx.db
      .insert(apiKeys)
      .values({ name: EPHEMERAL_KEY, role: user.role, userId: user.id, prefix: t.slice(0, 12), keyHash: sha256(t) })
      .returning({ id: apiKeys.id });
    keyId = key!.id;
    token = t;
    return t;
  };
  return client(
    appFor(ctx),
    async () => ({ authorization: `Bearer ${await mint()}` }),
    async () => {
      if (keyId) await ctx.db.delete(apiKeys).where(eq(apiKeys.id, keyId));
      keyId = null;
      token = null;
    },
  );
}

/** Removes temporary keys left behind by a crash. */
export async function sweepEphemeralKeys(ctx: Ctx, olderThanMs = 3_600_000) {
  await ctx.db.delete(apiKeys).where(and(eq(apiKeys.name, EPHEMERAL_KEY), lt(apiKeys.createdAt, new Date(Date.now() - olderThanMs))));
}

export function apiErrorMessage(err: unknown): string {
  if (err instanceof ApiCallError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
