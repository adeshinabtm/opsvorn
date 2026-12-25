// The built-in catalog: every pack is valid in every naming scheme it supports, its rendered
// dashboards, monitors and pipelines are accepted by the public APIs, and detection matches the
// signals each pack declares.
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { DEVTOOLS_PROVIDERS } from '../src/shared/devtools';
import { PACK_CATEGORIES } from '../src/shared/packs';
import { BUILTIN_PACKS } from '../src/telemetry/packs/catalog';
import { matchPack, type Snapshot } from '../src/telemetry/packs/detect';
import { metricIn, packSchemes, type PackDef } from '../src/telemetry/packs/model';
import { builtinPacks } from '../src/telemetry/packs/registry';
import { renderPack } from '../src/telemetry/packs/render';
import { allOptions, validatePack } from '../src/telemetry/packs/validate';

const defs = builtinPacks().packs;
const byId = (id: string): PackDef => {
  const d = defs.find((p) => p.id === id);
  if (!d) throw new Error(`no ${id} pack`);
  return d;
};

describe('catalog', () => {
  it('loads without errors', () => {
    expect(builtinPacks().errors).toEqual([]);
    expect(defs).toHaveLength(BUILTIN_PACKS.length);
  });

  it('is broad, unique and well formed', () => {
    const ids = defs.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    const names = defs.map((p) => p.name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
    expect(defs.filter((p) => p.kind === 'pack').length).toBeGreaterThanOrEqual(60);
    // Every category but "custom" has something in it.
    const used = new Set(defs.map((p) => p.category));
    for (const c of PACK_CATEGORIES) if (c !== 'custom') expect(used, c).toContain(c);
    for (const p of defs) {
      if (p.kind === 'tile') {
        expect(p.link, p.id).toMatch(/^\//);
        // Dev tools tiles open their provider's connect page.
        const provider = /^\/data-sources\/devtools\/([^/]+)$/.exec(p.link!)?.[1];
        if (provider) expect(DEVTOOLS_PROVIDERS as readonly string[], p.id).toContain(provider);
        continue;
      }
      expect(p.sources.length, `${p.id}: setup guides`).toBeGreaterThan(0);
      expect(p.dashboards.length + p.monitors.length, `${p.id}: content`).toBeGreaterThan(0);
      expect(p.monitors.some((m) => m.recommended), `${p.id}: a recommended monitor`).toBe(p.monitors.length > 0);
      const detect = p.detection;
      const signals =
        (detect.byMetricNames !== false && p.metrics.length > 0 ? 1 : 0) +
        Object.keys(detect.metricPrefixes ?? {}).length +
        (detect.logSources?.length ?? 0) +
        p.logs.length +
        (detect.dbSystems?.length ?? 0) +
        (detect.messagingSystems?.length ?? 0) +
        (detect.languages?.length ?? 0) +
        (detect.services?.length ?? 0) +
        (detect.hostPlatforms?.length ?? 0) +
        (detect.hostSources?.length ?? 0);
      expect(signals, `${p.id}: something to detect it by`).toBeGreaterThan(0);
    }
  });

  it.each(BUILTIN_PACKS.map((p) => [p.id, p] as const))('%s validates in every scheme', (_id, input) => {
    const res = validatePack(input);
    expect(res.errors).toEqual([]);
    expect(res.warnings.filter((w) => /Undeclared metric/.test(w.message))).toEqual([]);
    expect(res.ok).toBe(true);
  });
});

describe('rendered packs are accepted by the APIs', () => {
  let opsvorn: Opsvorn;
  let cookie: string;

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    const setup = await opsvorn.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
    });
    const raw = setup.headers['set-cookie'];
    cookie = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='))!.split(';')[0]!;
  }, 60_000);

  afterAll(async () => {
    await opsvorn?.close();
  });

  const post = (url: string, payload: unknown): Promise<LightMyRequestResponse> =>
    opsvorn.app.inject({ method: 'POST', url: `/api/v1${url}`, payload: payload as string, headers: { cookie } });

  it.each(defs.filter((p) => p.kind === 'pack').map((p) => [p.id, p] as const))('%s', async (_id, def) => {
    const rendered = renderPack(def, allOptions(def, def.canonical, { env: 'prod', tagFilter: 'team:core' }));
    expect(rendered.skippedMonitors).toEqual([]);
    for (const d of rendered.dashboards) {
      expect(d.dropped, `${d.key}: dropped widgets`).toEqual([]);
      const res = await post('/dashboards', d.body);
      expect(res.statusCode, `${d.key}: ${res.body.slice(0, 400)}`).toBeLessThan(300);
    }
    for (const m of rendered.monitors) {
      const res = await post('/monitors', m.body);
      expect(res.statusCode, `${m.key}: ${res.body.slice(0, 400)}`).toBeLessThan(300);
    }
    for (const p of rendered.pipelines) {
      const res = await post('/logs/pipelines', p.body);
      expect(res.statusCode, `${p.key}: ${res.body.slice(0, 400)}`).toBeLessThan(300);
    }
  });

  it('labels series of one metric apart by the tags that differ', async () => {
    const def = byId('nginx');
    const [d] = renderPack(def, allOptions(def, 'otel')).dashboards;
    const w = d!.body.widgets.find((x) => x.title === 'Connections by state')!;
    expect((w.options.queries as Array<{ hidden?: boolean }>).every((q) => q.hidden)).toBe(true);
    expect(w.options.formulas).toEqual([
      { formula: 'a', alias: 'sum:nginx.connections_current{state:reading}' },
      { formula: 'b', alias: 'sum:nginx.connections_current{state:writing}' },
      { formula: 'c', alias: 'sum:nginx.connections_current{state:waiting}' },
    ]);
    // The Agent's names differ already, so its widget is left alone.
    const [dd] = renderPack(def, allOptions(def, 'datadog')).dashboards;
    expect(dd!.body.widgets.find((x) => x.title === 'Connections by state')!.options.formulas ?? []).toEqual([]);
    const res = await post('/dashboards', d!.body);
    expect(res.statusCode, res.body.slice(0, 400)).toBeLessThan(300);

    const label = (q: string) => (q.indexOf('{') > 0 ? q.slice(0, q.indexOf('{')) : q);
    for (const p of defs.filter((x) => x.kind === 'pack')) {
      for (const scheme of packSchemes(p)) {
        for (const db of renderPack(p, allOptions(p, scheme)).dashboards) {
          for (const x of db.body.widgets.filter((y) => y.type === 'timeseries')) {
            const shown = (x.options.queries as Array<{ query: string; hidden?: boolean; source: string }>).filter((q) => !q.hidden && q.source === 'metrics');
            const labels = shown.map((q) => label(q.query.trim()));
            expect(new Set(labels).size, `${p.id} (${scheme}) ${x.title}`).toBe(labels.length);
          }
        }
      }
    }
  });
});

describe('detection', () => {
  const at = Date.now() - 60_000;
  const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
    now: Date.now(),
    metrics: new Map(),
    logs: new Map(),
    deps: [],
    services: [],
    hosts: [],
    cloud: [],
    ...over,
  });

  it('picks the naming scheme with the most matching metrics', () => {
    const def = byId('postgresql');
    const m = matchPack(
      def,
      snap({ metrics: new Map([['pg_stat_database_numbackends', at], ['pg_stat_database_xact_commit', at], ['postgresql.backends', at - 1000]]) }),
    );
    expect(m.detection).toMatchObject({ detected: true, scheme: 'prometheus', signals: ['metrics'], schemeCounts: { prometheus: 2, otel: 1 } });
    expect(m.metricNames.sort()).toEqual(['pg_stat_database_numbackends', 'pg_stat_database_xact_commit']);
    expect(m.detection.metrics).toHaveLength(3);
  });

  it('prefers exact names over prefixes that fit several schemes', () => {
    // "mysql." is a Datadog prefix too, so it matches both OpenTelemetry names: the exact names decide.
    const m = matchPack(byId('mysql'), snap({ metrics: new Map([['mysql.connection.errors', at], ['mysql.threads', at]]) }));
    expect(m.detection).toMatchObject({ detected: true, scheme: 'otel', schemeCounts: { otel: 2, datadog: 2 } });
  });

  it('matches metric prefixes, log sources and database clients', () => {
    const def = byId('postgresql');
    const m = matchPack(
      def,
      snap({
        metrics: new Map([['pg_stat_activity_count', at]]),
        logs: new Map([['postgres', { lastSeen: at, count: 3, hosts: new Map([['db-1', at]]), services: new Map(), envs: new Map([['prod', at]]) }]]),
        deps: [{ callee: 'postgresql:orders', type: 'db', caller: 'checkout', env: 'prod', seen: at }],
      }),
    );
    expect(m.detection.detected).toBe(true);
    expect(m.detection.signals.sort()).toEqual(['logs', 'metrics', 'traces']);
    expect(m.detection.hostNames).toEqual(['db-1']);
    expect(m.detection.serviceNames).toEqual(['checkout']);
    expect(m.detection.envs).toEqual(['prod']);
    expect(m.detection.spans.map((s) => s.name)).toEqual(['postgresql:orders']);
    expect(matchPack(def, snap({ metrics: new Map([['mysql.net.connections', at]]) })).detection.detected).toBe(false);
  });

  it('matches runtimes by SDK language and hosts by platform', () => {
    const node = matchPack(byId('nodejs'), snap({ services: [{ service: 'web', env: 'prod', language: 'nodejs', seen: at }] }));
    expect(node.detection).toMatchObject({ detected: true, signals: ['traces'], serviceNames: ['web'] });
    const windows = byId('windows');
    const linuxOnly = snap({ metrics: new Map([['system.cpu.user', at]]), hosts: [{ name: 'web-1', sources: ['opsvorn-agent'], platform: 'linux', seen: at }] });
    expect(matchPack(windows, linuxOnly).detection.detected).toBe(false);
    expect(matchPack(byId('linux'), linuxOnly).detection.detected).toBe(true);
    const win = matchPack(windows, snap({ hosts: [{ name: 'win-1', sources: ['datadog'], platform: 'win32', seen: at }] }));
    expect(win.detection).toMatchObject({ detected: true, signals: ['hosts'], hostNames: ['win-1'] });
  });

  it('lists connected cloud accounts without calling the pack detected', () => {
    const def = defs.find((p) => p.detection.cloud === 'aws')!;
    const m = matchPack(def, snap({ cloud: [{ id: 'a1', name: 'prod', provider: 'aws' }, { id: 'g1', name: 'gcp', provider: 'gcp' }] }));
    expect(m.detection.detected).toBe(false);
    expect(m.detection.signals).toEqual(['cloud']);
    expect(m.detection.cloudAccounts.map((c) => c.id)).toEqual(['a1']);
  });

  it('every pack with exact metric names is detected from its own key metric', () => {
    for (const def of defs.filter((p) => p.kind === 'pack' && p.detection.byMetricNames !== false && p.metrics.some((m) => m.key))) {
      const key = def.metrics.find((m) => m.key)!;
      for (const scheme of packSchemes(def)) {
        const name = metricIn(def, key, scheme)?.name;
        if (!name) continue;
        const m = matchPack(def, snap({ metrics: new Map([[name, at]]) }));
        expect(m.detection.detected, `${def.id} via ${scheme} ${name}`).toBe(true);
      }
    }
  });
});
