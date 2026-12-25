// Shared fixtures for the feature flag tests: an in-memory Opsvorn with an owner session, builders for
// flags and SDK keys, a client for the public SDK surface, and snapshot builders for the evaluator.
import type { LightMyRequestResponse } from 'fastify';
import { createOpsvorn } from '../src/app';
import type { Config } from '../src/config';
import type { FlagDefinition, FlagDetail, FlagEnvConfig, FlagsSnapshot, SegmentDefinition } from '../src/shared/flags';

export type Json = Record<string, any>;
type Role = 'admin' | 'responder' | 'viewer';

export interface FlagsHarness {
  opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  /** Owner session cookie. */
  cookie: string;
  ownerId: string;
  /** JSON call to /api/v1 as the owner (or another session); throws on HTTP errors. */
  api<T = Json>(method: string, path: string, body?: unknown, cookie?: string): Promise<T>;
  apiRaw(method: string, path: string, body?: unknown, cookie?: string): Promise<LightMyRequestResponse>;
  addUser(name: string, role: Role): Promise<{ id: string; cookie: string }>;
  createFlag(input: Json): Promise<FlagDetail>;
  /** Merges `patch` over the flag's current config in `env` and saves it. */
  configure(key: string, env: string, patch: Partial<FlagEnvConfig>, extra?: Json, cookie?: string): Promise<Json>;
  sdkKey(env: string, kind: 'server' | 'client', allowedOrigins?: string[]): Promise<{ id: string; key: string }>;
  /** Calls the public SDK surface (OFREP, config, intake) with an SDK key in the Authorization header. */
  sdk(method: string, path: string, key: string | null, body?: unknown, headers?: Record<string, string>): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

export async function bootFlags(overrides: Partial<Config> = {}): Promise<FlagsHarness> {
  const opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error', ...overrides });
  const setup = await opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.statusCode} ${setup.body}`);
  const ownerCookie = cookieOf(setup);

  const apiRaw = (method: string, path: string, body?: unknown, cookie = ownerCookie) =>
    opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${path}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

  async function api<T = Json>(method: string, path: string, body?: unknown, cookie = ownerCookie): Promise<T> {
    const res = await apiRaw(method, path, body, cookie);
    if (res.statusCode >= 400) throw new Error(`${method} ${path} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    return (res.statusCode === 204 ? {} : res.json()) as T;
  }

  const me = await api<{ id: string }>('GET', '/auth/me');

  return {
    opsvorn,
    cookie: ownerCookie,
    ownerId: me.id,
    api,
    apiRaw,
    async addUser(name, role) {
      const email = `${name.toLowerCase()}@example.com`;
      const password = `${name.toLowerCase()}-password`;
      const { user } = await api<{ user: { id: string } }>('POST', '/users', { name, email, role, password });
      const res = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
      return { id: user.id, cookie: cookieOf(res) };
    },
    createFlag: (input) => api<FlagDetail>('POST', '/flags', input),
    async configure(key, env, patch, extra = {}, cookie = ownerCookie) {
      const flag = await api<FlagDetail>('GET', `/flags/${key}`, undefined, cookie);
      const current = flag.envs[env]!.config;
      return api('PUT', `/flags/${key}/envs/${env}`, { config: { ...current, ...patch }, ...extra }, cookie);
    },
    async sdkKey(env, kind, allowedOrigins = []) {
      const res = await api<{ key: string; sdkKey: { id: string } }>('POST', '/flags/sdk-keys', { envKey: env, kind, allowedOrigins });
      return { id: res.sdkKey.id, key: res.key };
    },
    sdk(method, path, key, body, headers = {}) {
      return opsvorn.app.inject({
        method: method as 'GET',
        url: path,
        payload: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        headers: {
          ...(body !== undefined && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}),
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...headers,
        },
      });
    },
    close: () => opsvorn.close(),
  };
}

// ------------------------------------------------------------------ evaluator fixtures

/** A boolean flag definition with sensible defaults (on, serving "on" to everyone). */
export function def(key: string, over: Partial<FlagDefinition> = {}): FlagDefinition {
  return {
    key,
    type: 'boolean',
    salt: `${key}-salt`,
    version: 1,
    variations: [
      { key: 'on', value: true },
      { key: 'off', value: false },
    ],
    clientSide: false,
    enabled: true,
    offVariation: 'off',
    fallthrough: { variation: 'on' },
    rules: [],
    targets: [],
    prerequisites: [],
    ...over,
  };
}

export function snapshot(flags: FlagDefinition[], segments: SegmentDefinition[] = []): FlagsSnapshot {
  return { flags: Object.fromEntries(flags.map((f) => [f.key, f])), segments: Object.fromEntries(segments.map((s) => [s.key, s])) };
}

/** A small deterministic PRNG (mulberry32) for generated contexts. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
