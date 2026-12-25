// The variables, TOTP seeds and subtests a synthetic test can use while it runs. The server registers a
// database-backed provider (see variables.ts); private-location runners fetch the same context from
// GET /api/v1/synthetics/runner/context with their runner token. No database imports here.
import type { TotpSpec } from '../../shared/synthetics';
import { referencedVariables } from '../../shared/synthetics';

export interface SubtestDef {
  id: string;
  type: 'api' | 'browser';
  name: string;
  config: Record<string, unknown>;
}

export interface SyntheticsEnv {
  /** Global variables (secret ones included, unmasked). */
  variables: Record<string, string>;
  totp: Record<string, TotpSpec>;
  /** Values that must never appear in results. */
  secrets: string[];
  /** Tests that `subtest` steps refer to. */
  tests: Record<string, SubtestDef>;
  /** Visual baselines `assert_visual` steps refer to, by id. */
  baselines?: Record<string, VisualBaseline>;
}

export interface VisualBaseline {
  /** Base64 PNG. */
  png: string;
  width: number;
  height: number;
}

export interface EnvRequest {
  names: string[];
  tests: string[];
  baselines?: string[];
}

export type EnvProvider = (req: EnvRequest) => Promise<SyntheticsEnv>;

export const emptyEnv = (): SyntheticsEnv => ({ variables: {}, totp: {}, secrets: [], tests: {} });

let provider: EnvProvider | null = null;

/** Registers the provider used when a check runs without a pre-resolved environment. */
export function setEnvProvider(next: EnvProvider | null): void {
  provider = next;
}

/** Ids of the tests `subtest` steps (API and browser) refer to. */
export function subtestIds(config: unknown): string[] {
  const steps = (config as { steps?: Array<{ kind?: string; action?: string; testId?: string }> } | null)?.steps;
  if (!Array.isArray(steps)) return [];
  return [...new Set(steps.filter((s) => (s?.kind === 'subtest' || s?.action === 'subtest') && typeof s.testId === 'string' && s.testId).map((s) => s.testId!))];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids of the visual baselines the `assert_visual` steps of a browser config refer to. */
export function baselineIds(config: unknown): string[] {
  const steps = (config as { steps?: Array<{ action?: string; baselines?: unknown }> } | null)?.steps;
  if (!Array.isArray(steps)) return [];
  const ids = new Set<string>();
  for (const s of steps) {
    if (s?.action !== 'assert_visual' || !s.baselines || typeof s.baselines !== 'object') continue;
    for (const id of Object.values(s.baselines as Record<string, unknown>)) if (typeof id === 'string' && UUID_RE.test(id)) ids.add(id);
  }
  return [...ids];
}

export function envRequest(config: unknown): EnvRequest {
  return { names: referencedVariables(config), tests: subtestIds(config), baselines: baselineIds(config) };
}

export function mergeEnv(a: SyntheticsEnv, b: SyntheticsEnv): SyntheticsEnv {
  return {
    variables: { ...a.variables, ...b.variables },
    totp: { ...a.totp, ...b.totp },
    secrets: [...new Set([...a.secrets, ...b.secrets])],
    tests: { ...a.tests, ...b.tests },
    ...(a.baselines || b.baselines ? { baselines: { ...a.baselines, ...b.baselines } } : {}),
  };
}

const remoteCache = new Map<string, { at: number; env: SyntheticsEnv }>();
const REMOTE_TTL_MS = 30_000;

/** Runner side: fetches the context from the server (cached for 30 seconds). */
async function remoteEnv(req: EnvRequest): Promise<SyntheticsEnv> {
  const base = (process.env.OPSVORN_URL?.trim() || 'http://localhost:3000').replace(/\/+$/, '');
  const qs = new URLSearchParams({
    names: [...req.names].sort().join(','),
    tests: [...req.tests].sort().join(','),
    ...(req.baselines?.length ? { baselines: [...req.baselines].sort().join(',') } : {}),
  }).toString();
  const hit = remoteCache.get(qs);
  if (hit && Date.now() - hit.at < REMOTE_TTL_MS) return hit.env;
  const res = await fetch(`${base}/api/v1/synthetics/runner/context?${qs}`, {
    headers: { authorization: `Bearer ${process.env.OPSVORN_RUNNER_TOKEN?.trim() ?? ''}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Could not load global variables (HTTP ${res.status})`);
  const env = { ...emptyEnv(), ...((await res.json()) as Partial<SyntheticsEnv>) };
  if (remoteCache.size > 200) remoteCache.clear();
  remoteCache.set(qs, { at: Date.now(), env });
  return env;
}

/** The environment of a config: nothing when it uses no global variable and no subtest. */
export async function resolveEnv(config: unknown): Promise<SyntheticsEnv> {
  const req = envRequest(config);
  if (!req.names.length && !req.tests.length && !req.baselines?.length) return emptyEnv();
  if (provider) return provider(req);
  if (process.env.OPSVORN_RUNNER_TOKEN?.trim()) return remoteEnv(req);
  return emptyEnv();
}
