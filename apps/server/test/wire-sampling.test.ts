// Central sampling control: rule resolution, adaptive maths, the rates served to Datadog tracers
// and Jaeger samplers, the /api/v1/sampling API (rules, settings, overview, preview).
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows } from '../src/api/helpers';
import { samplingRates, samplingRules, samplingSettings, samplingStats } from '../src/db/schema';
import {
  MIN_SAMPLE_RATE,
  type SamplingOverview,
  type SamplingPreview,
  type SamplingRule,
  type SamplingSettings,
} from '../src/shared/sampling';
import {
  centralStrategyFor,
  compareRules,
  datadogRatesFor,
  defaultEnvFor,
  emptySnapshot,
  jaegerStrategyFor,
  nextAdaptiveRate,
  pairKey,
  recomputeAdaptiveRates,
  resolveRate,
  samplingControl,
  type SamplingSnapshot,
} from '../src/telemetry/wire/sampling';
import { effectiveSourceFor, sampleOfGlob } from '../src/telemetry/wire/sampling-overview';
import { samplingStatsTracker } from '../src/telemetry/wire/sampling-stats';
import { bootIntake, type Harness } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));
vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

const MINUTE = 60_000;
const HOUR = 3_600_000;

let seq = 0;
function rule(p: Partial<SamplingRule> & { service: string }): SamplingRule {
  seq++;
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();
  return {
    id: p.id ?? `rule-${seq}`,
    service: p.service,
    env: p.env ?? '*',
    operation: p.operation ?? null,
    mode: p.mode ?? 'fixed',
    sampleRate: p.mode === 'adaptive' ? null : (p.sampleRate ?? 1),
    targetTps: p.targetTps ?? null,
    priority: p.priority ?? 0,
    enabled: p.enabled ?? true,
    description: '',
    createdBy: null,
    createdByName: null,
    createdAt: p.createdAt ?? at,
    updatedAt: at,
  };
}

const snapshot = (rules: SamplingRule[], extra: Partial<SamplingSnapshot> = {}): SamplingSnapshot => ({
  ...emptySnapshot(0),
  ...extra,
  rules: [...rules].sort(compareRules),
});

describe('rule resolution', () => {
  it('applies the most specific rule (service, then environment, then operation), then priority, then age', () => {
    const s = snapshot([
      rule({ id: 'all', service: '*', sampleRate: 0.5 }),
      rule({ id: 'shop', service: 'shop-*', sampleRate: 0.3 }),
      rule({ id: 'shop-w', service: 'shop-w*', sampleRate: 0.35 }),
      rule({ id: 'web', service: 'shop-web', sampleRate: 0.2 }),
      rule({ id: 'web-prod-5', service: 'shop-web', env: 'prod', sampleRate: 0.1, priority: 5 }),
      rule({ id: 'web-prod-1', service: 'shop-web', env: 'prod', sampleRate: 0.05, priority: 1 }),
      rule({ id: 'health', service: 'shop-web', env: 'prod', operation: 'GET /health', sampleRate: 0 }),
      rule({ id: 'off', service: 'shop-web', env: 'prod', sampleRate: 0.9, priority: -1, enabled: false }),
    ]);
    expect(s.rules.map((r) => r.id)).toEqual(['health', 'off', 'web-prod-1', 'web-prod-5', 'web', 'shop-w', 'shop', 'all']);

    expect(resolveRate(s, 'shop-web', 'prod')).toEqual({ rate: 0.05, source: 'rule', ruleId: 'web-prod-1' });
    expect(resolveRate(s, 'shop-web', 'prod', 'GET /health')).toEqual({ rate: 0, source: 'rule', ruleId: 'health' });
    expect(resolveRate(s, 'shop-web', 'prod', 'POST /cart').ruleId).toBe('web-prod-1');
    expect(resolveRate(s, 'shop-web', 'staging').ruleId).toBe('web');
    expect(resolveRate(s, 'shop-worker', 'prod').ruleId).toBe('shop-w');
    expect(resolveRate(s, 'shop-api', '').ruleId).toBe('shop');
    expect(resolveRate(s, 'billing', '')).toEqual({ rate: 0.5, source: 'rule', ruleId: 'all' });
    expect(resolveRate(snapshot([]), 'billing', '')).toEqual({ rate: 1, source: 'default', ruleId: null });

    const older = rule({ id: 'older', service: 'cart', sampleRate: 0.4, createdAt: '2025-01-01T00:00:00.000Z' });
    const newer = rule({ id: 'newer', service: 'cart', sampleRate: 0.6, createdAt: '2025-06-01T00:00:00.000Z' });
    expect(resolveRate(snapshot([newer, older]), 'cart', 'prod').ruleId).toBe('older');
    // An empty environment pattern means "spans without an environment" (more specific than *).
    const noEnv = snapshot([
      rule({ id: 'any-env', service: 'cart', sampleRate: 0.5, createdAt: '2020-01-01T00:00:00.000Z' }),
      rule({ id: 'no-env', service: 'cart', env: '', sampleRate: 0.1 }),
    ]);
    expect(resolveRate(noEnv, 'cart', '').ruleId).toBe('no-env');
    expect(resolveRate(noEnv, 'cart', 'prod').ruleId).toBe('any-env');
    expect(resolveRate(snapshot([rule({ service: 'cart', env: '', sampleRate: 0.1 })]), 'cart', 'prod').source).toBe('default');
    expect(sampleOfGlob('GET /static/*?')).toBe('GET /static/_');
  });

  it('serves adaptive rates computed for the governing rule or the global target', () => {
    const adaptive = rule({ id: 'ad', service: 'checkout', mode: 'adaptive', targetTps: 10 });
    const rate = (service: string, env: string, r: number, ruleId: string | null) => ({ service, env, rate: r, targetTps: 10, observedTps: 50, ruleId, updatedAt: 0 });
    const s = snapshot([adaptive], {
      adaptive: new Map([
        [pairKey('checkout', 'prod'), rate('checkout', 'prod', 0.2, 'ad')],
        [pairKey('checkout', 'qa'), rate('checkout', 'qa', 0.3, 'some-deleted-rule')],
      ]),
    });
    expect(resolveRate(s, 'checkout', 'prod')).toEqual({ rate: 0.2, source: 'adaptive', ruleId: 'ad' });
    // No rate computed yet for this rule: keep everything until the leader computes one.
    expect(resolveRate(s, 'checkout', 'staging')).toEqual({ rate: 1, source: 'adaptive', ruleId: 'ad' });
    expect(resolveRate(s, 'checkout', 'qa')).toEqual({ rate: 1, source: 'adaptive', ruleId: 'ad' });

    const settings = { defaultTargetTps: 5, updatedAt: null, updatedByName: null };
    const global = snapshot([], { settings, adaptive: new Map([[pairKey('search', ''), rate('search', '', 0.05, null)]]) });
    expect(resolveRate(global, 'search', '')).toEqual({ rate: 0.05, source: 'adaptive', ruleId: null });
    expect(resolveRate(global, 'cart', '')).toEqual({ rate: 1, source: 'adaptive', ruleId: null });
  });

  it('computes adaptive rates as target / observed, clamped and smoothed in log space', () => {
    expect(nextAdaptiveRate(10, 100)).toBeCloseTo(0.1, 12);
    expect(nextAdaptiveRate(10, 5)).toBe(1);
    expect(nextAdaptiveRate(10, 0)).toBe(1);
    expect(nextAdaptiveRate(1, 1e9)).toBe(MIN_SAMPLE_RATE);
    // Falls 70% of the way to the new rate per run (spikes are cut quickly) and rises 30% (slow recovery).
    expect(nextAdaptiveRate(10, 100, 0.5)).toBeCloseTo(Math.exp(Math.log(0.5) + 0.7 * Math.log(0.1 / 0.5)), 12);
    expect(nextAdaptiveRate(10, 10, 0.1)).toBeCloseTo(Math.exp(Math.log(0.1) + 0.3 * Math.log(1 / 0.1)), 12);
    let r = 1;
    for (let i = 0; i < 30; i++) r = nextAdaptiveRate(10, 1000, r);
    expect(r).toBeCloseTo(0.01, 8);
  });

  it('builds Datadog rate_by_service: the default key, then every known pair with another rate, versioned', () => {
    const rules = [rule({ id: 'a', service: 'checkout', env: 'prod', sampleRate: 0.25 }), rule({ id: 'b', service: 'search-*', sampleRate: 0.5 })];
    const seen = [
      { service: 'search-api', env: 'prod' },
      { service: 'cart', env: 'prod' },
    ];
    const state = datadogRatesFor(snapshot(rules, { seen }));
    expect(state.rates).toEqual({ 'service:,env:': 1, 'service:checkout,env:prod': 0.25, 'service:search-api,env:prod': 0.5 });
    expect(Object.keys(state.rates)[0]).toBe('service:,env:');
    expect(datadogRatesFor(snapshot(rules, { seen })).version).toBe(state.version);
    // Services the intake just saw (statistics not flushed yet) are included.
    expect(datadogRatesFor(snapshot(rules, { seen }), [{ service: 'search-web', env: 'staging' }]).rates['service:search-web,env:staging']).toBe(0.5);
    const changed = datadogRatesFor(snapshot([{ ...rules[0]!, sampleRate: 0.3 }, rules[1]!], { seen }));
    expect(changed.version).not.toBe(state.version);
    expect(datadogRatesFor(snapshot([rule({ service: '*', sampleRate: 0.1 })])).rates).toEqual({ 'service:,env:': 0.1 });
  });

  it('resolves samplers that send no environment for the environment their service reports', () => {
    const rules = [rule({ id: 'prod', service: 'inventory', env: 'prod', sampleRate: 0.1 }), rule({ id: 'bare', service: 'inventory', env: '', sampleRate: 0.5 })];
    // Busiest first, as loaded.
    const seen = [
      { service: 'inventory', env: 'prod' },
      { service: 'inventory', env: 'staging' },
      { service: 'cart', env: '' },
    ];
    const s = snapshot(rules, { seen });
    expect(defaultEnvFor(s, 'inventory')).toBe('prod');
    expect(jaegerStrategyFor(s, 'inventory', defaultEnvFor(s, 'inventory')).probabilisticSampling.samplingRate).toBe(0.1);
    expect(defaultEnvFor(s, 'cart')).toBe('');
    expect(defaultEnvFor(s, 'unknown')).toBe('');
    // Without traffic in the last hour, the environment of the busiest adaptive rate.
    const rate = (env: string, observedTps: number) => ({ service: 'search', env, rate: 0.2, targetTps: 1, observedTps, ruleId: null, updatedAt: 0 });
    const adaptive = snapshot([], { adaptive: new Map([[pairKey('search', 'qa'), rate('qa', 1)], [pairKey('search', 'prod'), rate('prod', 5)]]) });
    expect(defaultEnvFor(adaptive, 'search')).toBe('prod');
  });

  it('builds Jaeger strategies with per-operation rates for exact operation rules that apply', () => {
    const s = snapshot([
      rule({ id: 'web', service: 'shop-web', env: 'prod', sampleRate: 0.5 }),
      rule({ id: 'health', service: 'shop-web', env: 'prod', operation: 'GET /health', sampleRate: 0 }),
      rule({ id: 'cart', service: 'shop-web', env: 'prod', operation: 'POST /cart', sampleRate: 1 }),
      // Globs cannot be expressed in the Jaeger protocol.
      rule({ id: 'static', service: 'shop-web', env: 'prod', operation: 'GET /static/*', sampleRate: 0.01 }),
      rule({ id: 'ping', service: 'shop-api', env: 'prod', operation: 'GET /ping', sampleRate: 0 }),
      // Less specific (service glob) than "web": shadowed for shop-web in prod.
      rule({ id: 'healthz', service: 'shop-*', operation: 'GET /healthz', sampleRate: 0 }),
    ]);
    expect(jaegerStrategyFor(s, 'shop-web', 'prod')).toEqual({
      strategyType: 'PROBABILISTIC',
      probabilisticSampling: { samplingRate: 0.5 },
      operationSampling: {
        defaultSamplingProbability: 0.5,
        defaultLowerBoundTracesPerSecond: 0,
        perOperationStrategies: [
          { operation: 'GET /health', probabilisticSampling: { samplingRate: 0 } },
          { operation: 'POST /cart', probabilisticSampling: { samplingRate: 1 } },
        ],
        defaultUpperBoundTracesPerSecond: 0,
      },
    });
    const api = jaegerStrategyFor(s, 'shop-api', 'staging');
    expect(api.probabilisticSampling.samplingRate).toBe(1);
    expect(api.operationSampling.perOperationStrategies).toEqual([{ operation: 'GET /healthz', probabilisticSampling: { samplingRate: 0 } }]);
  });

  it('serves /sampling strategies only where a rule or adaptive target applies', () => {
    const s = snapshot([rule({ service: 'shop-web', env: 'prod', sampleRate: 0.5 }), rule({ service: 'shop-api', operation: 'GET /ping', sampleRate: 0 })]);
    expect(centralStrategyFor(s, 'shop-web', 'prod')?.probabilisticSampling.samplingRate).toBe(0.5);
    // Nothing applies: no strategy (404), so SDKs keep their own sample rate instead of a served 100%.
    expect(centralStrategyFor(s, 'shop-web', 'staging')).toBeNull();
    expect(centralStrategyFor(s, 'billing', '')).toBeNull();
    // An operation rule alone is served, with the default rate for the other operations.
    const api = centralStrategyFor(s, 'shop-api', 'prod');
    expect(api?.operationSampling).toMatchObject({ defaultSamplingProbability: 1, perOperationStrategies: [{ operation: 'GET /ping', probabilisticSampling: { samplingRate: 0 } }] });
    // A global adaptive target governs every service (100% until its rate is computed).
    const adaptive = { ...s, settings: { ...s.settings, defaultTargetTps: 5 } };
    expect(centralStrategyFor(adaptive, 'billing', '')?.probabilisticSampling.samplingRate).toBe(1);
  });

  it('attributes the effective rate to the configured source only when clients apply it', () => {
    const fixed = { rate: 0.25, source: 'rule', ruleId: 'r' } as const;
    const none = { rate: 1, source: 'default', ruleId: null } as const;
    expect(effectiveSourceFor(0.27, fixed)).toBe('rule');
    expect(effectiveSourceFor(1, fixed)).toBe('default');
    expect(effectiveSourceFor(0.5, fixed)).toBe('client');
    expect(effectiveSourceFor(0.1, none)).toBe('client');
    expect(effectiveSourceFor(1, none)).toBe('default');
    expect(effectiveSourceFor(0, { rate: 0, source: 'rule', ruleId: 'r' })).toBe('rule');
    expect(effectiveSourceFor(0.045, { rate: 0.05, source: 'adaptive', ruleId: null })).toBe('adaptive');
  });
});

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
});

beforeEach(async () => {
  stores.reset();
  const db = h.opsvorn.ctx.db;
  await db.delete(samplingRates);
  await db.delete(samplingRules);
  await db.delete(samplingSettings);
  await db.delete(samplingStats);
  samplingStatsTracker(h.opsvorn.ctx).drain();
  samplingControl(h.opsvorn.ctx).invalidate();
});

type StatRow = typeof samplingStats.$inferInsert;
const stat = (ts: number, service: string, env: string, counts: Partial<StatRow>): StatRow => ({
  ts: new Date(ts),
  service,
  env,
  mechanism: 'none',
  spans: 0,
  keptSpans: 0,
  estSpans: 0,
  traces: 0,
  keptTraces: 0,
  estTraces: 0,
  bytes: 0,
  ...counts,
});
/** Traffic without sampling: every span kept with weight 1. */
const unsampled = (ts: number, service: string, env: string, traces: number) =>
  stat(ts, service, env, { spans: traces, keptSpans: traces, estSpans: traces, traces, keptTraces: traces, estTraces: traces });

describe('sampling API', () => {
  it('creates, lists, updates and deletes rules (admins write, viewers read, audited)', async () => {
    const viewer = await h.addUser('Vera', 'viewer');
    const created = await h.api<SamplingRule>('POST', '/sampling/rules', { service: 'checkout', env: 'prod', mode: 'fixed', sampleRate: 0.25, description: 'Checkout in production' });
    expect(created).toMatchObject({ service: 'checkout', env: 'prod', operation: null, mode: 'fixed', sampleRate: 0.25, targetTps: null, priority: 0, enabled: true, createdByName: 'Olive Owner' });
    const all = await h.api<SamplingRule>('POST', '/sampling/rules', { service: '*', mode: 'adaptive', targetTps: 20, operation: '' });
    expect(all).toMatchObject({ env: '*', operation: null, mode: 'adaptive', targetTps: 20, sampleRate: null });

    const list = await h.api<SamplingRule[]>('GET', '/sampling/rules', undefined, viewer.cookie);
    expect(list.map((r) => r.id)).toEqual([created.id, all.id]);
    expect((await h.apiRaw('GET', '/sampling/settings', undefined, viewer.cookie)).statusCode).toBe(200);
    const writes: Array<[string, string, unknown]> = [
      ['POST', '/sampling/rules', { service: 'x', mode: 'fixed', sampleRate: 1 }],
      ['PATCH', `/sampling/rules/${created.id}`, { sampleRate: 0.5 }],
      ['DELETE', `/sampling/rules/${created.id}`, undefined],
      ['PUT', '/sampling/settings', { defaultTargetTps: 5 }],
    ];
    for (const [method, path, body] of writes) expect((await h.apiRaw(method, path, body, viewer.cookie)).statusCode, `${method} ${path}`).toBe(403);

    // Partial updates keep the other fields; switching modes clears the other mode's setting.
    const patched = await h.api<SamplingRule>('PATCH', `/sampling/rules/${created.id}`, { sampleRate: 0.1, priority: 3 });
    expect(patched).toMatchObject({ service: 'checkout', env: 'prod', sampleRate: 0.1, priority: 3, description: 'Checkout in production' });
    const switched = await h.api<SamplingRule>('PATCH', `/sampling/rules/${created.id}`, { mode: 'adaptive', targetTps: 4 });
    expect(switched).toMatchObject({ mode: 'adaptive', targetTps: 4, sampleRate: null });
    expect((await h.apiRaw('DELETE', `/sampling/rules/${all.id}`)).json()).toEqual({ ok: true });
    expect((await h.apiRaw('GET', `/sampling/rules/${all.id}`)).statusCode).toBe(404);

    const audit = rows<{ action: string; entity_id: string }>(
      await h.opsvorn.ctx.db.execute(sql`select action, entity_id from audit_log where entity_type = 'sampling_rule' order by id`),
    );
    expect(audit.map((a) => `${a.action} ${a.entity_id === created.id ? 'checkout' : 'all'}`)).toEqual(['create checkout', 'create all', 'update checkout', 'update checkout', 'delete all']);
  });

  it('rejects invalid rules and settings with clear messages', async () => {
    const cases: Array<[unknown, string]> = [
      [{ service: 'x', mode: 'fixed', sampleRate: 1.5 }, 'Sample rate must be between 0 and 1'],
      [{ service: 'x', mode: 'fixed' }, 'Sample rate must be between 0 and 1'],
      [{ service: 'x', mode: 'adaptive' }, 'Target must be between 0 and 100000 traces per second'],
      [{ service: 'x', mode: 'adaptive', targetTps: 5, operation: 'GET /' }, 'Adaptive rules apply to whole services'],
      [{ service: 'x', mode: 'fixed', sampleRate: 0.5, operation: 'GET /static/*' }, 'Operation must be an exact span name'],
      [{ service: '  ', mode: 'fixed', sampleRate: 1 }, 'Service is required'],
      [{ service: 'x', mode: 'sometimes', sampleRate: 1 }, 'mode'],
      [{ service: 'x', mode: 'fixed', sampleRate: 1, priority: 1.5 }, 'priority'],
    ];
    for (const [body, message] of cases) {
      const res = await h.apiRaw('POST', '/sampling/rules', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error).toContain(message);
    }
    const r = await h.api<SamplingRule>('POST', '/sampling/rules', { service: 'y', mode: 'fixed', sampleRate: 0.5 });
    expect((await h.apiRaw('PATCH', `/sampling/rules/${r.id}`, { mode: 'adaptive' })).json().error).toContain('Target must be');
    expect((await h.apiRaw('PATCH', '/sampling/rules/00000000-0000-0000-0000-000000000000', { sampleRate: 0.5 })).statusCode).toBe(404);

    expect(await h.api('GET', '/sampling/settings')).toEqual({ defaultTargetTps: null, updatedAt: null, updatedByName: null });
    for (const bad of [0, -1, 100_001, 'x']) expect((await h.apiRaw('PUT', '/sampling/settings', { defaultTargetTps: bad })).statusCode, String(bad)).toBe(400);
    expect(await h.api<SamplingSettings>('PUT', '/sampling/settings', { defaultTargetTps: 5 })).toMatchObject({ defaultTargetTps: 5, updatedByName: 'Olive Owner' });
  });

  it('serves rule changes to Datadog tracers and Jaeger samplers immediately', async () => {
    const jaeger = () => h.send('GET', '/sampling?service=shop-web&env=interop');
    // No rule yet: clients keep their own sampling settings.
    expect((await jaeger()).statusCode).toBe(404);

    const created = await h.api<{ id: string }>('POST', '/sampling/rules', { service: 'shop-*', env: 'interop', mode: 'fixed', sampleRate: 0.25 });
    const span = (service: string, id: number) => ({
      trace_id: id,
      span_id: id,
      parent_id: 0,
      name: 'web.request',
      resource: 'GET /',
      service,
      start: (Date.now() - 1_000) * 1e6,
      duration: 1_000_000,
      meta: { env: 'interop' },
      metrics: { _sampling_priority_v1: 1 },
    });
    const res = await h.send('PUT', `/datadog/${h.key}/v0.4/traces`, JSON.stringify([[span('shop-web', 1)], [span('shop-web-postgres', 2)], [span('billing', 3)]]), {
      key: null,
      headers: { 'content-type': 'application/json' },
    });
    expect(res.json()).toEqual({ rate_by_service: { 'service:,env:': 1, 'service:shop-web,env:interop': 0.25, 'service:shop-web-postgres,env:interop': 0.25 } });

    const after = await jaeger();
    expect(after.statusCode).toBe(200);
    expect(after.json().probabilisticSampling.samplingRate).toBe(0.25);
    const changed = await h.api<SamplingRule>('PATCH', `/sampling/rules/${created.id}`, { sampleRate: 0.5 });
    expect(changed.sampleRate).toBe(0.5);
    const updated = await h.send('GET', '/sampling?service=shop-web&env=interop', undefined, { headers: { 'if-none-match': String(after.headers.etag) } });
    expect([updated.statusCode, updated.json().probabilisticSampling.samplingRate]).toEqual([200, 0.5]);

    // Deleting the rule hands sampling back to the clients.
    await h.api('DELETE', `/sampling/rules/${created.id}`);
    expect((await jaeger()).statusCode).toBe(404);
  });

  it('serves samplers that send no environment the rates of the environment their service reports', async () => {
    const m = Math.floor(Date.now() / MINUTE) * MINUTE - MINUTE;
    await h.opsvorn.ctx.db.insert(samplingStats).values([unsampled(m, 'inventory', 'staging', 60), unsampled(m, 'inventory', 'prod', 600)]);
    await h.api('POST', '/sampling/rules', { service: 'inventory', env: 'prod', mode: 'fixed', sampleRate: 0.1 });
    // Jaeger samplers send only the service name: its busiest environment in the last hour applies.
    const res = await h.send('GET', '/sampling?service=inventory');
    expect([res.statusCode, res.json().probabilisticSampling?.samplingRate]).toEqual([200, 0.1]);
    // An environment in the request is taken as given ('' means spans without one).
    expect((await h.send('GET', '/sampling?service=inventory&env=staging')).statusCode).toBe(404);
    expect((await h.send('GET', '/sampling?service=inventory&env=')).statusCode).toBe(404);
  });

  it('recomputes adaptive rates from the observed traffic', async () => {
    const ctx = h.opsvorn.ctx;
    const now = Math.floor(Date.now() / MINUTE) * MINUTE + 30_000;
    const m = Math.floor(now / MINUTE) * MINUTE;
    const checkout = await h.api<SamplingRule>('POST', '/sampling/rules', { service: 'checkout', env: 'prod', mode: 'adaptive', targetTps: 2 });
    await h.api('PUT', '/sampling/settings', { defaultTargetTps: 5 });
    // Five complete minutes: checkout 10 traces/s, search 100 traces/s.
    await ctx.db.insert(samplingStats).values([1, 2, 3, 4, 5].flatMap((i) => [unsampled(m - i * MINUTE, 'checkout', 'prod', 600), unsampled(m - i * MINUTE, 'search', 'prod', 6000)]));
    // Rates without traffic: idle for two hours (expires) and for ten minutes (recovers slowly).
    await ctx.db.insert(samplingRates).values([
      { service: 'legacy', env: 'prod', rate: 0.5, targetTps: 5, observedTps: 10, ruleId: null, updatedAt: new Date(now - 2 * HOUR) },
      { service: 'quiet', env: 'prod', rate: 0.1, targetTps: 5, observedTps: 50, ruleId: null, updatedAt: new Date(now - 10 * MINUTE) },
    ]);
    const rates = async () => Object.fromEntries((await ctx.db.select().from(samplingRates)).map((r) => [`${r.service}/${r.env}`, r]));

    expect(await recomputeAdaptiveRates(ctx, now)).toBe(3);
    let r = await rates();
    expect(Object.keys(r).sort()).toEqual(['checkout/prod', 'quiet/prod', 'search/prod']);
    expect(r['checkout/prod']).toMatchObject({ rate: expect.closeTo(0.2, 9), targetTps: 2, observedTps: expect.closeTo(10, 9), ruleId: checkout.id });
    expect(r['search/prod']).toMatchObject({ rate: expect.closeTo(0.05, 9), targetTps: 5, observedTps: expect.closeTo(100, 9), ruleId: null });
    expect(r['quiet/prod']!.rate).toBeCloseTo(Math.exp(Math.log(0.1) + 0.3 * Math.log(10)), 9);
    expect(r['quiet/prod']!.updatedAt.getTime()).toBe(now - 10 * MINUTE);
    const snap = await samplingControl(ctx).snapshot();
    expect(resolveRate(snap, 'checkout', 'prod')).toEqual({ rate: expect.closeTo(0.2, 9), source: 'adaptive', ruleId: checkout.id });
    expect(datadogRatesFor(snap).rates).toMatchObject({ 'service:,env:': 1, 'service:checkout,env:prod': 0.2, 'service:search,env:prod': 0.05 });

    // A spike: the rate falls 70% of the way (in log space) on the next run.
    await ctx.db.insert(samplingStats).values(unsampled(m, 'checkout', 'prod', 6000));
    await recomputeAdaptiveRates(ctx, now + MINUTE);
    const observed = (600 * 4 + 6000) / 300;
    r = await rates();
    expect(r['checkout/prod']!.observedTps).toBeCloseTo(observed, 9);
    expect(r['checkout/prod']!.rate).toBeCloseTo(Math.exp(Math.log(0.2) + 0.7 * Math.log(2 / observed / 0.2)), 9);

    // Deleting the rule drops its rates; the global target then governs the service.
    await h.api('DELETE', `/sampling/rules/${checkout.id}`);
    expect((await rates())['checkout/prod']).toBeUndefined();
    await recomputeAdaptiveRates(ctx, now + MINUTE);
    expect((await rates())['checkout/prod']).toMatchObject({ rate: expect.closeTo(5 / observed, 9), ruleId: null });
    // Clearing the global target drops the rates it produced.
    await h.api('PUT', '/sampling/settings', { defaultTargetTps: null });
    expect(await rates()).toEqual({});
    expect(resolveRate(await samplingControl(ctx).snapshot(), 'search', 'prod').source).toBe('default');
  });

  it('summarises traffic per service: received, kept and estimated rates, sources, mechanisms, bytes and trend', async () => {
    const viewer = await h.addUser('Otto', 'viewer');
    const t0 = Math.floor(Date.now() / HOUR) * HOUR - 3 * HOUR;
    const values: StatRow[] = [];
    for (let i = 0; i < 60; i++) {
      const ts = t0 + i * MINUTE;
      // Datadog tracer at 25%: every span arrives, a quarter is kept.
      values.push(stat(ts, 'checkout', 'prod', { mechanism: 'datadog', spans: 120, keptSpans: 30, estSpans: 120, traces: 60, keptTraces: 15, estTraces: 60, bytes: 6000 }));
      if (i % 6 === 0) values.push(stat(ts, 'checkout', 'prod', { spans: 1, keptSpans: 1, estSpans: 1, traces: 1, keptTraces: 1, estTraces: 1 }));
      // An OTel SDK sampling at 10% on its own (tracestate th), first half hour only.
      if (i < 30) values.push(stat(ts, 'search', '', { mechanism: 'otel', spans: 60, keptSpans: 60, estSpans: 600, traces: 6, keptTraces: 6, estTraces: 60, bytes: 3000 }));
    }
    values.push(unsampled(t0 - MINUTE, 'checkout', 'prod', 1e6), unsampled(t0 + HOUR, 'checkout', 'prod', 1e6));
    await h.opsvorn.ctx.db.insert(samplingStats).values(values);
    const rule25 = await h.api<SamplingRule>('POST', '/sampling/rules', { service: 'checkout', env: 'prod', mode: 'fixed', sampleRate: 0.25 });

    const o = await h.api<SamplingOverview>('GET', `/sampling/overview?from=${t0}&to=${t0 + HOUR}`, undefined, viewer.cookie);
    expect(o).toMatchObject({ from: new Date(t0).toISOString(), to: new Date(t0 + HOUR).toISOString(), bucketSeconds: 60, defaultTargetTps: null });
    expect(o.rows.map((r) => `${r.service}/${r.env}`)).toEqual(['search/', 'checkout/prod']);
    const [search, checkout] = o.rows;
    expect(checkout).toMatchObject({
      ingestedSpansPerSec: expect.closeTo(7210 / 3600, 9),
      keptSpansPerSec: expect.closeTo(1810 / 3600, 9),
      estimatedSpansPerSec: expect.closeTo(7210 / 3600, 9),
      ingestedTracesPerSec: expect.closeTo(3610 / 3600, 9),
      keptTracesPerSec: expect.closeTo(910 / 3600, 9),
      effectiveRate: expect.closeTo(1810 / 7210, 9),
      effectiveSource: 'rule',
      configured: { rate: 0.25, source: 'rule', ruleId: rule25.id },
      mechanisms: ['datadog', 'none'],
      bytes: 360_000,
      bytesPerDay: expect.closeTo(8_640_000, 6),
      adaptive: null,
    });
    expect(checkout!.trend).toHaveLength(60);
    expect(checkout!.trend[0]).toBeCloseTo(121 / 60, 9);
    expect(checkout!.trend[1]).toBeCloseTo(2, 9);
    expect(search).toMatchObject({
      ingestedSpansPerSec: expect.closeTo(0.5, 9),
      estimatedSpansPerSec: expect.closeTo(5, 9),
      effectiveRate: expect.closeTo(0.1, 9),
      effectiveSource: 'client',
      configured: { rate: 1, source: 'default', ruleId: null },
      mechanisms: ['otel'],
    });
    expect(search!.trend.slice(0, 30).every((v) => Math.abs(v - 10) < 1e-9)).toBe(true);
    expect(search!.trend.slice(30).every((v) => v === 0)).toBe(true);
    expect(o.totals).toEqual({
      ingestedSpansPerSec: expect.closeTo(9010 / 3600, 9),
      keptSpansPerSec: expect.closeTo(3610 / 3600, 9),
      estimatedSpansPerSec: expect.closeTo(25_210 / 3600, 9),
      bytesPerDay: expect.closeTo(10_800_000, 6),
    });

    // A day: 24-minute buckets, rates averaged over the day.
    const day = await h.api<SamplingOverview>('GET', `/sampling/overview?from=${t0 - 23 * HOUR}&to=${t0 + HOUR}`);
    expect(day.bucketSeconds).toBe(24 * 60);
    expect(day.rows.find((r) => r.service === 'checkout')!.trend).toHaveLength(60);
    expect(day.totals.estimatedSpansPerSec).toBeCloseTo((25_210 + 1e6) / 86_400, 9);
    // The global adaptive target shows on services without a rule.
    await h.api('PUT', '/sampling/settings', { defaultTargetTps: 3 });
    const withTarget = await h.api<SamplingOverview>('GET', `/sampling/overview?from=${t0}&to=${t0 + HOUR}`);
    expect(withTarget.rows.find((r) => r.service === 'search')).toMatchObject({ configured: { rate: 1, source: 'adaptive', ruleId: null }, adaptive: { targetTps: 3, observedTps: null } });

    const empty = await h.api<SamplingOverview>('GET', `/sampling/overview?from=${t0 - 10 * HOUR}&to=${t0 - 9 * HOUR}`);
    expect(empty.rows).toEqual([]);
    expect(empty.totals.estimatedSpansPerSec).toBe(0);
    expect((await h.apiRaw('GET', `/sampling/overview?from=${t0}&to=${t0 - 1}`)).statusCode).toBe(400);
  });

  it('previews which services a rule would apply to and the rates before and after', async () => {
    const viewer = await h.addUser('Pia', 'viewer');
    const at = Math.floor(Date.now() / MINUTE) * MINUTE - 10 * MINUTE;
    await h.opsvorn.ctx.db
      .insert(samplingStats)
      .values([
        unsampled(at, 'checkout', 'prod', 10 * 3600),
        unsampled(at, 'search', 'prod', 100 * 3600),
        unsampled(at, 'search', 'staging', 3600),
        unsampled(at - 5 * HOUR, 'legacy', 'prod', 3600),
      ]);
    const checkout = await h.api<SamplingRule>('POST', '/sampling/rules', { service: 'checkout', env: 'prod', mode: 'fixed', sampleRate: 0.25 });

    const preview = await h.api<SamplingPreview>('POST', '/sampling/rules/preview', { service: '*', env: 'prod', mode: 'adaptive', targetTps: 5 }, viewer.cookie);
    expect(preview.considered).toBe(4);
    expect(preview.rows).toEqual([
      {
        service: 'search',
        env: 'prod',
        tracesPerSec: expect.closeTo(100, 9),
        matches: true,
        current: { rate: 1, source: 'default', ruleId: null },
        next: { rate: expect.closeTo(0.05, 9), source: 'adaptive', ruleId: 'preview' },
        shadowedBy: null,
      },
      {
        service: 'checkout',
        env: 'prod',
        tracesPerSec: expect.closeTo(10, 9),
        matches: true,
        current: { rate: 0.25, source: 'rule', ruleId: checkout.id },
        next: { rate: 0.25, source: 'rule', ruleId: checkout.id },
        shadowedBy: checkout.id,
      },
      { service: 'legacy', env: 'prod', tracesPerSec: 0, matches: true, current: { rate: 1, source: 'default', ruleId: null }, next: { rate: 1, source: 'adaptive', ruleId: 'preview' }, shadowedBy: null },
    ]);

    // Editing a rule: services it would stop applying to are listed too.
    const moved = await h.api<SamplingPreview>('POST', '/sampling/rules/preview', { id: checkout.id, service: 'payments', env: 'prod', mode: 'fixed', sampleRate: 0.5 });
    expect(moved.rows.map((r) => [`${r.service}/${r.env}`, r.matches, r.next.rate, r.next.source])).toEqual([
      ['payments/prod', true, 0.5, 'rule'],
      ['checkout/prod', false, 1, 'default'],
    ]);
    expect((await h.apiRaw('POST', '/sampling/rules/preview', { service: 'x', mode: 'fixed', sampleRate: 2 })).statusCode).toBe(400);
  });
});
