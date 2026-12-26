// Global variables of synthetic tests: text, secret (sealed at rest, masked in results), TOTP seeds
// and values an API test extracts on a schedule ("from test", e.g. an auth token). This module also
// registers the server's environment provider, which resolves the variables and subtests a test uses.
import { and, asc, eq, inArray } from 'drizzle-orm';
import { monitors, syntheticBaselines, syntheticVariables } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { ApiConfig, SyntheticVariable, TotpAlgorithm } from '../../shared/synthetics';
import { referencedVariables } from '../../shared/synthetics';
import { SYNTHETIC_TEST_TYPES } from '../../shared/types';
import { runApiTest } from '../../checks/api';
import { baselineIds, emptyEnv, setEnvProvider, subtestIds, type EnvRequest, type SyntheticsEnv } from './env';
import { MASK, openValue, sealValue } from './secrets';
import { totpCode } from './totp';

export type VariableRow = typeof syntheticVariables.$inferSelect;
type EnvCtx = Pick<Ctx, 'db' | 'secret' | 'log'>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Subtests can nest two levels (see checks/api.ts). */
const SUBTEST_LEVELS = 2;
const FROM_TEST_TIMEOUT_MS = 60_000;

export const isSealed = (row: Pick<VariableRow, 'kind' | 'secure'>) => row.secure || row.kind === 'secret' || row.kind === 'totp';

export function sealIfSecure(ctx: Pick<Ctx, 'secret'>, row: Pick<VariableRow, 'kind' | 'secure'>, plain: string): string {
  return isSealed(row) && plain ? sealValue(ctx.secret, plain) : plain;
}

/** The plain value, or null when it cannot be opened (the instance secret changed). */
export function openRow(ctx: EnvCtx, row: VariableRow): string | null {
  try {
    return isSealed(row) ? openValue(ctx.secret, row.value) : row.value;
  } catch {
    ctx.log.warn(`synthetics: cannot decrypt global variable ${row.name} (was OPSVORN_SECRET changed?)`);
    return null;
  }
}

function addVariable(ctx: EnvCtx, env: SyntheticsEnv, row: VariableRow) {
  const value = openRow(ctx, row);
  if (value === null) return;
  if (row.kind === 'totp') {
    env.totp[row.name] = {
      secret: value,
      digits: row.totp?.digits ?? 6,
      period: row.totp?.period ?? 30,
      algorithm: (row.totp?.algorithm ?? 'SHA1') as TotpAlgorithm,
    };
    env.secrets.push(value);
    return;
  }
  env.variables[row.name] = value;
  if (isSealed(row) && value) env.secrets.push(value);
}

/** Resolves the global variables, subtests (two levels, with their own variables) and visual baselines a run needs. */
export async function loadEnv(ctx: EnvCtx, req: EnvRequest): Promise<SyntheticsEnv> {
  const env = emptyEnv();
  const names = new Set(req.names);
  const baselines = new Set(req.baselines ?? []);
  let frontier = [...new Set(req.tests)];
  for (let level = 0; level < SUBTEST_LEVELS && frontier.length; level++) {
    const ids = frontier.filter((id) => UUID_RE.test(id) && !env.tests[id]);
    frontier = [];
    if (!ids.length) break;
    const rows = await ctx.db
      .select({ id: monitors.id, name: monitors.name, type: monitors.type, config: monitors.config })
      .from(monitors)
      .where(and(inArray(monitors.id, ids), inArray(monitors.type, ['api', 'browser'])));
    for (const r of rows) {
      env.tests[r.id] = { id: r.id, type: r.type as 'api' | 'browser', name: r.name, config: r.config };
      for (const n of referencedVariables(r.config)) names.add(n);
      for (const t of subtestIds(r.config)) if (!env.tests[t]) frontier.push(t);
      for (const b of baselineIds(r.config)) baselines.add(b);
    }
  }
  const ids = [...baselines].filter((id) => UUID_RE.test(id));
  if (ids.length) {
    env.baselines = {};
    const rows = await ctx.db
      .select({ id: syntheticBaselines.id, png: syntheticBaselines.png, width: syntheticBaselines.width, height: syntheticBaselines.height })
      .from(syntheticBaselines)
      .where(inArray(syntheticBaselines.id, ids));
    for (const r of rows) env.baselines[r.id] = { png: r.png, width: r.width, height: r.height };
  }
  if (names.size) {
    const rows = await ctx.db.select().from(syntheticVariables).where(inArray(syntheticVariables.name, [...names]));
    for (const row of rows) addVariable(ctx, env, row);
  }
  return env;
}

/** Makes scheduled checks and server-side tasks resolve variables from this database. */
export function registerEnvProvider(ctx: EnvCtx): void {
  setEnvProvider((req) => loadEnv(ctx, req));
}

/** Tests (api and browser monitors) that reference each variable. */
export async function variableUsage(ctx: Pick<Ctx, 'db'>): Promise<Map<string, Array<{ id: string; name: string }>>> {
  const tests = await ctx.db
    .select({ id: monitors.id, name: monitors.name, config: monitors.config })
    .from(monitors)
    .where(inArray(monitors.type, [...SYNTHETIC_TEST_TYPES]));
  const usage = new Map<string, Array<{ id: string; name: string }>>();
  for (const t of tests) {
    for (const name of referencedVariables(t.config)) {
      const list = usage.get(name) ?? [];
      list.push({ id: t.id, name: t.name });
      usage.set(name, list);
    }
  }
  return usage;
}

export function presentVariable(row: VariableRow, usedBy: Array<{ id: string; name: string }> = []): SyntheticVariable {
  const masked = isSealed(row);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as SyntheticVariable['kind'],
    description: row.description,
    value: masked ? (row.value ? MASK : '') : row.value,
    secure: masked,
    totp: row.kind === 'totp' ? { digits: row.totp?.digits ?? 6, period: row.totp?.period ?? 30, algorithm: (row.totp?.algorithm ?? 'SHA1') as TotpAlgorithm } : null,
    fromTest: row.fromTest ?? null,
    lastRefreshAt: row.lastRefreshAt?.toISOString() ?? null,
    lastError: row.lastError,
    usedBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listVariables(ctx: Pick<Ctx, 'db'>): Promise<SyntheticVariable[]> {
  const [rows, usage] = await Promise.all([ctx.db.select().from(syntheticVariables).orderBy(asc(syntheticVariables.name)), variableUsage(ctx)]);
  return rows.map((r) => presentVariable(r, usage.get(r.name) ?? []));
}

/** The current code of a TOTP variable (for the "test code" button). */
export function currentTotp(ctx: EnvCtx, row: VariableRow): { code: string; remaining: number } | null {
  if (row.kind !== 'totp') return null;
  const seed = openRow(ctx, row);
  if (!seed) return null;
  const spec = { secret: seed, digits: row.totp?.digits ?? 6, period: row.totp?.period ?? 30, algorithm: (row.totp?.algorithm ?? 'SHA1') as TotpAlgorithm };
  const now = Date.now();
  return { code: totpCode(spec, now), remaining: Math.ceil((spec.period * 1000 - (now % (spec.period * 1000))) / 1000) };
}

// ------------------------------------------------------------------ "from test" variables

/** Runs the source API test of a "from test" variable and stores the extracted value. */
export async function refreshFromTest(ctx: EnvCtx, row: VariableRow): Promise<{ ok: boolean; error?: string }> {
  const spec = row.fromTest;
  const now = new Date();
  const fail = async (error: string) => {
    await ctx.db.update(syntheticVariables).set({ lastRefreshAt: now, lastError: error.slice(0, 500) }).where(eq(syntheticVariables.id, row.id));
    return { ok: false, error };
  };
  if (!spec?.testId || !UUID_RE.test(spec.testId)) return fail('No source test is set');
  const [test] = await ctx.db.select().from(monitors).where(eq(monitors.id, spec.testId));
  if (!test) return fail('The source test was deleted');
  if (test.type !== 'api') return fail('The source test must be an API test');
  try {
    const config = test.config as unknown as ApiConfig;
    const env = await loadEnv(ctx, { names: referencedVariables(config), tests: subtestIds(config) });
    const { outcome, state } = await runApiTest(config, { timeoutMs: Math.min(test.timeoutMs, FROM_TEST_TIMEOUT_MS), env });
    if (outcome.status === 'down') return fail(`The source test failed: ${outcome.message}`);
    const value = state.vars[spec.variable];
    if (value === undefined) return fail(`The source test did not extract ${spec.variable}`);
    await ctx.db
      .update(syntheticVariables)
      .set({ value: sealIfSecure(ctx, row, value), lastRefreshAt: now, lastError: null, updatedAt: now })
      .where(eq(syntheticVariables.id, row.id));
    return { ok: true };
  } catch (err) {
    return fail(errorMessage(err));
  }
}

/** Leader loop: refreshes "from test" variables whose refresh interval elapsed. */
export async function refreshDueVariables(ctx: EnvCtx): Promise<number> {
  const rows = await ctx.db.select().from(syntheticVariables).where(eq(syntheticVariables.kind, 'from_test'));
  const now = Date.now();
  let refreshed = 0;
  for (const row of rows) {
    const every = Math.max(60, row.fromTest?.refreshSeconds ?? 3600) * 1000;
    if (row.lastRefreshAt && now - row.lastRefreshAt.getTime() < every) continue;
    await refreshFromTest(ctx, row);
    refreshed++;
  }
  return refreshed;
}
