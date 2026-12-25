// Cloud cost management over HTTP: uploads and re-imports, URL and S3 sources, allocation rules,
// the explorer, anomalies that notify and page, budgets, unit economics, settings and roles.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, channels, checkResults, logs, monitors, services, telemetryUsage } from '../src/db/schema';
import { addDays, COST_DAY_MS, dayOf, dayRange, OPSVORN_USAGE_KINDS } from '../src/shared/cost';
import { setTelemetryQueryOverride } from '../src/telemetry/query';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const PROD = '111111111111';
const ML = '222222222222';
const URL_ACCOUNT = '333333333333';
const S3_ACCOUNT = '444444444444';

const TODAY = dayOf(Date.now());
const DAYS = dayRange(addDays(TODAY, -29), TODAY);
const FIRST = DAYS[0]!;

interface Line {
  account: string;
  service: string;
  category: string;
  resource: string;
  day: string;
  cost: number;
  tags?: Record<string, string>;
}

const HEADER = [
  'BillingAccountId',
  'BillingAccountName',
  'SubAccountId',
  'SubAccountName',
  'ProviderName',
  'ServiceName',
  'ServiceCategory',
  'RegionId',
  'ResourceId',
  'ChargeCategory',
  'PricingCategory',
  'BillingCurrency',
  'BillingPeriodStart',
  'ChargePeriodStart',
  'BilledCost',
  'EffectiveCost',
  'ListCost',
  'Tags',
];
const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

function focusCsv(lines: Line[]): string {
  const out = [HEADER.join(',')];
  for (const l of lines) {
    const values = [l.account, `Acme ${l.account.slice(0, 3)}`, l.account, `Acme ${l.account.slice(0, 3)}`, 'AWS', l.service, l.category, 'us-east-1', l.resource];
    values.push('Usage', 'Standard', 'USD', `${l.day.slice(0, 7)}-01T00:00:00Z`, `${l.day}T00:00:00Z`, String(l.cost), String(l.cost), String(l.cost), JSON.stringify(l.tags ?? {}));
    out.push(values.map(cell).join(','));
  }
  return `${out.join('\n')}\n`;
}

/** Four resources of the production account: two tagged teams, a shared cluster and untagged storage. */
const prodLines = (webCost: number): Line[] =>
  DAYS.flatMap((day, i): Line[] => [
    { account: PROD, service: 'Amazon EC2', category: 'Compute', resource: 'i-web-1', day, cost: webCost + (i % 3), tags: { team: 'web', service: 'checkout' } },
    { account: PROD, service: 'Amazon EC2', category: 'Compute', resource: 'i-data-1', day, cost: 50, tags: { team: 'data' } },
    { account: PROD, service: 'Amazon EKS', category: 'Compute', resource: 'cluster/shop-prod', day, cost: 90, tags: { cluster: 'shop-prod' } },
    { account: PROD, service: 'Amazon S3', category: 'Storage', resource: 'logs-bucket', day, cost: 10 },
  ]);
const webCostOn = (base: number, i: number) => base + (i % 3);
const prodTotal = (webCost: number) => DAYS.reduce((sum, _d, i) => sum + webCostOn(webCost, i) + 50 + 90 + 10, 0);

let h: Harness;
let viewer: { id: string; cookie: string };
let responder: { id: string; cookie: string };
let checkout: string;
let payments: string;
let hookChannel: string;
const hooks: Json[] = [];
const servers: http.Server[] = [];

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const upload = (body: string | Buffer, query: Record<string, string>, cookie = h.cookie) =>
  h.opsvorn.app.inject({
    method: 'POST',
    url: `/api/v1/cost/imports/upload?${new URLSearchParams(query)}`,
    payload: body,
    headers: { cookie, 'content-type': 'application/octet-stream' },
  });

const query = (body: Json) => h.api<Json>('POST', '/cost/query', { from: FIRST, to: TODAY, ...body });
const seriesTotal = (res: Json, key: string) => (res.series as Json[]).find((s) => s.key === key)?.total as number | undefined;

beforeAll(async () => {
  h = await bootIntake();
  viewer = await h.addUser('Vera', 'viewer');
  responder = await h.addUser('Remy', 'responder');
  const svc = await h.opsvorn.ctx.db.insert(services).values([{ name: 'Checkout' }, { name: 'Payments' }]).returning();
  [checkout, payments] = svc.map((s) => s.id) as [string, string];
  const hookUrl = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hooks.push(JSON.parse(body) as Json);
      res.writeHead(200).end('ok');
    });
  });
  const [channel] = await h.opsvorn.ctx.db.insert(channels).values({ name: 'FinOps webhook', type: 'webhook', config: { url: `${hookUrl}/hook` } }).returning();
  hookChannel = channel!.id;
});

afterAll(async () => {
  setTelemetryQueryOverride(null);
  await h?.close();
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});

describe('cost imports', () => {
  it('imports a gzip upload, then replaces the same billing scopes on re-import', async () => {
    const first = await upload(gzipSync(focusCsv(prodLines(100))), { name: 'December bill', fileName: 'bill.csv.gz' });
    expect(first.statusCode).toBe(201);
    const imp = first.json() as Json;
    expect(imp).toMatchObject({ status: 'ok', format: 'focus', files: 1, itemsStored: 120, firstDay: FIRST, lastDay: TODAY, currency: 'USD' });
    expect(imp.total).toBeCloseTo(prodTotal(100), 6);
    expect((imp.scopes as Json[]).reduce((s, x) => s + (x.cost as number), 0)).toBeCloseTo(imp.total as number, 6);

    const second = await upload(focusCsv(prodLines(120)), { name: 'December bill (restated)', fileName: 'bill.csv' });
    expect(second.statusCode).toBe(201);
    const restated = second.json() as Json;
    expect(restated.total).toBeCloseTo(prodTotal(120), 6);
    expect(restated.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/Replaced 120 rows of 1 earlier import/)]));

    const { imports } = await h.api<{ imports: Json[] }>('GET', '/cost/imports');
    expect(imports.find((i) => i.id === imp.id)).toMatchObject({ status: 'superseded', itemsStored: 0 });
    expect((await query({})).total).toBeCloseTo(prodTotal(120), 6);
  });

  it('rejects files it cannot read and records the failed import', async () => {
    const zip = await upload(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 1)]), { name: 'Zipped', fileName: 'bill.zip' });
    expect(zip.statusCode).toBe(400);
    expect(zip.json().error).toMatch(/ZIP archives are not supported/);

    const unknown = await upload('date,amount\n2026-01-01,4\n', { name: 'Spreadsheet' });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toMatch(/date, amount/);

    const { imports } = await h.api<{ imports: Json[] }>('GET', '/cost/imports');
    expect(imports.find((i) => i.name === 'Zipped')).toMatchObject({ status: 'error', error: expect.stringMatching(/ZIP/) });
    expect((await query({})).total).toBeCloseTo(prodTotal(120), 6);
  });
});

describe('allocation and the explorer', () => {
  it('allocates with tag rules and fixed or cost-proportional splits that keep the total', async () => {
    const tagRule = await h.api<Json>('POST', '/cost/rules', { name: 'Team and service tags', action: { type: 'from_tag', teamTag: 'team', serviceTag: 'service' } }, responder.cookie);
    const split = await h.api<Json>('POST', '/cost/rules', {
      name: 'Shared cluster',
      match: { tags: [{ key: 'cluster', values: ['shop-prod'] }] },
      action: { type: 'split', dimension: 'team', mode: 'fixed', targets: ['web', 'data'], weights: [2, 1] },
    });
    expect(tagRule.position).toBeLessThan(split.position as number);

    const total = prodTotal(120);
    const web = DAYS.reduce((s, _d, i) => s + webCostOn(120, i), 0);
    let teams = await query({ groupBy: 'team' });
    expect(seriesTotal(teams, 'web')).toBeCloseTo(web + (2 / 3) * 90 * 30, 6);
    expect(seriesTotal(teams, 'data')).toBeCloseTo(50 * 30 + (1 / 3) * 90 * 30, 6);
    expect(seriesTotal(teams, '')).toBeCloseTo(10 * 30, 6);
    expect(teams.total).toBeCloseTo(total, 6);

    await h.api('PUT', `/cost/rules/${split.id}`, { ...split, action: { type: 'split', dimension: 'team', mode: 'proportional_cost', targets: ['web', 'data'] } });
    teams = await query({ groupBy: 'team' });
    const webShare = DAYS.reduce((s, _d, i) => s + (90 * webCostOn(120, i)) / (webCostOn(120, i) + 50), 0);
    expect(seriesTotal(teams, 'web')).toBeCloseTo(web + webShare, 6);
    expect((seriesTotal(teams, 'web') ?? 0) + (seriesTotal(teams, 'data') ?? 0) + (seriesTotal(teams, '') ?? 0)).toBeCloseTo(total, 6);

    const opsvornServices = await query({ groupBy: 'opsvorn_service' });
    expect(seriesTotal(opsvornServices, checkout)).toBeCloseTo(web, 6);
    expect((opsvornServices.series as Json[]).find((s) => s.key === checkout)?.label).toBe('Checkout');

    const rules = await h.api<{ rules: Json[] }>('GET', '/cost/rules');
    expect(rules.rules.find((r) => r.id === split.id)?.stats).toMatchObject({ rows: 30, cost: 2700 });

    const unallocated = await h.api<Json>('GET', '/cost/allocation/unallocated');
    expect(unallocated.unallocatedTeam).toBeCloseTo(300, 6);
    expect(unallocated.rows).toEqual([expect.objectContaining({ service: 'Amazon S3', cost: 300, resources: 1 })]);

    const preview = await h.api<Json>('POST', '/cost/rules/preview', { match: { services: ['Amazon S3'] } });
    expect(preview).toMatchObject({ rows: 30, cost: 300 });

    const reordered = await h.api<{ rules: Json[] }>('POST', '/cost/rules/reorder', { ids: [split.id, tagRule.id] });
    expect(reordered.rules.map((r) => r.id)).toEqual([split.id, tagRule.id]);
    await h.api('POST', '/cost/rules/reorder', { ids: [tagRule.id, split.id] });
  });

  it('explores, exports and summarizes cost', async () => {
    const byService = await query({ groupBy: 'service', granularity: 'day' });
    expect(byService.buckets).toHaveLength(30);
    expect(seriesTotal(byService, 'Amazon EKS')).toBeCloseTo(2700, 6);
    expect((byService.series as Json[]).find((s) => s.key === 'Amazon EKS')?.values).toEqual(new Array(30).fill(90));

    const filtered = await query({ groupBy: 'resource', filter: { team: ['data'] }, limit: 1 });
    expect(filtered.series).toHaveLength(2);
    expect(filtered.otherGroups).toBe(1);
    const webShare = DAYS.reduce((s, _d, i) => s + (90 * webCostOn(120, i)) / (webCostOn(120, i) + 50), 0);
    expect(filtered.total).toBeCloseTo(50 * 30 + 2700 - webShare, 6);
    expect((filtered.series as Json[])[0]).toMatchObject({ key: 'i-data-1', total: 1500 });

    const exported = await h.apiRaw('POST', '/cost/export', { from: FIRST, to: TODAY, groupBy: 'team' });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-type']).toMatch(/text\/csv/);
    expect(exported.headers['content-disposition']).toContain(`opsvorn-cost-${FIRST}-to-${TODAY}.csv`);
    const lines = exported.body.trim().split('\r\n');
    expect(lines[0]).toMatch(/^Group,/);
    expect(lines[0]).toMatch(/,Total,Previous period$/);
    expect(lines.some((l) => l.startsWith('web,'))).toBe(true);

    const values = await h.api<{ values: Json[] }>('POST', '/cost/values', { from: FIRST, to: TODAY, dimension: 'tag:team' });
    expect(values.values.map((v) => v.value).sort()).toEqual(['', 'data', 'web']);
    const keys = await h.api<{ keys: Json[] }>('GET', '/cost/tag-keys');
    expect(keys.keys.map((k) => k.key)).toEqual(expect.arrayContaining(['team', 'service', 'cluster']));

    const overview = await h.api<Json>('GET', '/cost/overview');
    expect(overview).toMatchObject({ currency: 'USD', dataThrough: TODAY });
    expect(overview.last30).toBeCloseTo(prodTotal(120), 6);
    expect(overview.allocatedShare).toBeCloseTo(1 - 300 / prodTotal(120), 6);
    expect((overview.topTeams as Json[])[0]?.value).toBe('web');
    expect(overview.daily).toHaveLength(90);
    expect((overview.daily as Json[]).at(-1)).toMatchObject({ day: TODAY });

    const bad = await h.apiRaw('POST', '/cost/query', { from: TODAY, to: FIRST, groupBy: 'nonsense' });
    expect(bad.statusCode).toBe(400);
  });
});

describe('anomalies', () => {
  let anomalyId: string;

  it('detects a spend spike, notifies the channels and pages the owning service', async () => {
    await h.api('PUT', '/cost/settings', { anomaly: { channelIds: [hookChannel] } });
    const ml: Line[] = DAYS.map((day, i) => ({
      account: ML,
      service: 'Amazon SageMaker',
      category: 'AI and Machine Learning',
      resource: 'training-job-7',
      day,
      cost: i >= 28 ? 640 : 40,
      tags: { team: 'ml', service: 'payments' },
    }));
    expect((await upload(focusCsv(ml), { name: 'ML account' })).statusCode).toBe(201);

    const { anomalies } = await h.api<{ anomalies: Json[] }>('GET', '/cost/anomalies?status=active');
    expect(anomalies).toHaveLength(1);
    const a = anomalies[0]!;
    anomalyId = a.id as string;
    expect(a).toMatchObject({
      day: DAYS[28],
      provider: 'aws',
      billingAccountId: ML,
      service: 'Amazon SageMaker',
      actual: 640,
      expected: 40,
      delta: 600,
      status: 'open',
      team: 'ml',
      opsvornServiceId: payments,
      opsvornServiceName: 'Payments',
    });
    expect(a.notifiedAt).toBeTruthy();
    expect((a.contributors as Json[])[0]).toMatchObject({ resourceId: 'training-job-7' });

    const notice = hooks.find((x) => (x.data as Json | undefined)?.anomalyId === anomalyId);
    expect(notice).toMatchObject({ event: 'notice', url: `http://opsvorn.test/cost/anomalies/${anomalyId}` });
    expect(notice?.title).toMatch(/Cost anomaly: AWS Amazon SageMaker/);

    const [alert] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, a.alertId as number));
    expect(alert).toMatchObject({ serviceId: payments, source: 'cost', status: 'triggered' });

    const detail = await h.api<Json>('GET', `/cost/anomalies/${anomalyId}`);
    const spike = (detail.series as Json[]).find((p) => p.day === DAYS[28]);
    expect(spike).toMatchObject({ cost: 640, expected: 40 });

    const recs = await h.api<{ recommendations: Json[] }>('GET', '/cost/recommendations');
    expect(recs.recommendations).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'anomaly', href: `/cost/anomalies/${anomalyId}` })]));

    const again = await h.api<Json>('POST', '/cost/anomalies/detect', {});
    expect(again).toMatchObject({ created: 0, notified: 0, paged: 0 });
  });

  it('acknowledges and resolves the linked page from the anomaly', async () => {
    const forbidden = await h.apiRaw('POST', `/cost/anomalies/${anomalyId}/status`, { status: 'acknowledged' }, viewer.cookie);
    expect(forbidden.statusCode).toBe(403);

    const acked = await h.api<Json>('POST', `/cost/anomalies/${anomalyId}/status`, { status: 'acknowledged' }, responder.cookie);
    expect(acked).toMatchObject({ status: 'acknowledged', acknowledgedBy: responder.id });
    const alertId = acked.alertId as number;
    const statusOf = async () => (await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, alertId)))[0]?.status;
    expect(await statusOf()).toBe('acknowledged');

    const resolved = await h.api<Json>('POST', `/cost/anomalies/${anomalyId}/status`, { status: 'resolved', note: 'Planned retraining' });
    expect(resolved).toMatchObject({ status: 'resolved', note: 'Planned retraining' });
    expect(resolved.resolvedAt).toBeTruthy();
    expect(await statusOf()).toBe('resolved');

    await h.api('POST', '/cost/anomalies/detect', {});
    expect((await h.api<Json>('GET', `/cost/anomalies/${anomalyId}`)).status).toBe('resolved');
    expect((await h.api<{ anomalies: Json[] }>('GET', '/cost/anomalies?status=active')).anomalies).toHaveLength(0);
  });
});

describe('budgets', () => {
  it('previews, then sends each threshold once and pages when the budget is exceeded', async () => {
    const body = { name: 'Web team', filter: { team: ['web'] }, amount: 1, channelIds: [hookChannel], pageServiceId: checkout };
    const preview = await h.api<Json>('POST', '/cost/budgets/preview', body);
    expect(preview).toMatchObject({ state: 'over', dataThrough: TODAY });
    expect(preview.actual).toBeGreaterThan(1);
    const [year, month] = TODAY.split('-').map(Number) as [number, number];
    expect(preview.daily).toHaveLength(new Date(Date.UTC(year, month, 0)).getUTCDate());

    const created = await h.api<Json>('POST', '/cost/budgets', body, responder.cookie);
    expect(created.status).toMatchObject({ state: 'over', periodKey: TODAY.slice(0, 7) });

    const first = await h.api<Json>('POST', '/cost/budgets/evaluate', {});
    expect(first).toMatchObject({ notices: 1, pages: 1 });
    const notice = hooks.find((x) => (x.data as Json | undefined)?.budgetId === created.id);
    expect(notice).toMatchObject({ event: 'notice', severity: 'high', url: `http://opsvorn.test/cost/budgets/${created.id}` });
    expect((notice?.data as Json).threshold).toBe(100);

    const second = await h.api<Json>('POST', '/cost/budgets/evaluate', {});
    expect(second).toMatchObject({ notices: 0, pages: 0 });

    const detail = await h.api<Json>('GET', `/cost/budgets/${created.id}`);
    expect((detail.state as Json).sent).toHaveLength(3);
    const [alert] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, (detail.state as Json).alertId as number));
    expect(alert).toMatchObject({ serviceId: checkout, source: 'cost', status: 'triggered' });

    const unknownChannel = await h.apiRaw('POST', '/cost/budgets', { ...body, channelIds: ['00000000-0000-4000-8000-000000000000'] });
    expect(unknownChannel.statusCode).toBe(400);
    expect(unknownChannel.json().error).toMatch(/Unknown notification channel/);
  });
});

describe('unit economics, Opsvorn cost and settings', () => {
  it('divides allocated cost by telemetry units per day', async () => {
    setTelemetryQueryOverride(async (_ctx, _q, range) => {
      const points: [number, number][] = [];
      for (let t = range.from; t < range.to; t += COST_DAY_MS) points.push([t, 1000]);
      return { series: [{ group: {}, label: 'orders', points }], warnings: [] };
    });
    try {
      const metric = await h.api<Json>(
        'POST',
        '/cost/unit-metrics',
        { name: 'Cost per order', query: { source: 'metrics', query: 'sum:acme.orders{*}' }, unit: 'order', filter: { team: ['web'] }, target: 0.5 },
        responder.cookie,
      );
      const from = addDays(TODAY, -6);
      const series = await h.api<Json>('GET', `/cost/unit-metrics/${metric.id}/series?from=${from}&to=${TODAY}`);
      const cost = (await query({ from, filter: { team: ['web'] } })).total as number;
      expect(series.points).toHaveLength(7);
      expect(series.totals.units).toBe(7000);
      expect(series.totals.cost).toBeCloseTo(cost, 6);
      expect(series.totals.perUnit).toBeCloseTo(cost / 7000, 9);
      expect(series.change).not.toBeNull();
    } finally {
      setTelemetryQueryOverride(null);
    }
  });

  it('prices the observability data and leaves the hosting cost open until it is known', async () => {
    const report = await h.api<Json>('GET', '/cost/opsvorn?days=7');
    expect(report.days).toBe(7);
    expect((report.lines as Json[]).map((l) => l.kind)).toEqual([...OPSVORN_USAGE_KINDS]);
    expect(report).toMatchObject({ opsvornMonthly: null, opsvornSource: null, savingsMonthly: null });
  });

  it('counts uptime checks apart from API tests', async () => {
    const { db } = h.opsvorn.ctx;
    const [web, api] = await db
      .insert(monitors)
      .values([
        { name: 'Home page', type: 'http', enabled: false, config: {} },
        { name: 'Checkout API', type: 'api', enabled: false, config: {} },
      ])
      .returning({ id: monitors.id });
    await db.insert(checkResults).values([web!, web!, web!, api!].map((m) => ({ monitorId: m.id, locationId: 'local', status: 'up', createdAt: new Date(Date.now() - 3_600_000) })));
    const report = await h.api<Json>('GET', '/cost/opsvorn?days=7');
    const lines = new Map((report.lines as Json[]).map((l) => [l.kind as string, l]));
    expect(lines.get('uptime_checks')!.volume).toBe(3);
    expect(lines.get('synthetics_api')!.volume).toBe(1);
    await db.delete(monitors);
  });

  it('extrapolates run rates from the days a new install has telemetry for and splits them by service', async () => {
    const HOUR = 3_600_000;
    const hour = (ago: number) => new Date(Math.floor((Date.now() - ago * HOUR) / HOUR) * HOUR);
    await h.opsvorn.ctx.db.insert(telemetryUsage).values([
      { hour: hour(47), signal: 'logs', source: 'otlp', count: 400_000, bytes: 2e9 },
      { hour: hour(1), signal: 'logs', source: 'otlp', count: 600_000, bytes: 3e9 },
    ]);
    // The store keeps a sample: 3 of every 4 stored logs come from api, so api gets 3/4 of the metered volume.
    await h.opsvorn.ctx.db.insert(logs).values(['api', 'api', 'api', 'web'].map((service) => ({ ts: hour(2), service, message: 'ok' })));
    const report = await h.api<Json>('GET', '/cost/opsvorn?days=30');
    expect(report.observedDays).toBeGreaterThan(1.9);
    expect(report.observedDays).toBeLessThanOrEqual(2);
    const ingested = (report.lines as Json[]).find((l) => l.kind === 'logs_ingested')!;
    expect(ingested.volume).toBeCloseTo(5, 6);
    expect(ingested.monthlyVolume).toBeCloseTo((5 * 30) / (report.observedDays as number), 6);
    const byService = new Map((report.services as Json[]).map((s) => [s.service as string, s]));
    expect(byService.get('api')).toMatchObject({ logs: 750_000, logBytes: 3.75e9 });
    expect(byService.get('web')).toMatchObject({ logs: 250_000, logBytes: 1.25e9 });
    expect(byService.get('api')!.datadog as number).toBeCloseTo((byService.get('web')!.datadog as number) * 3, 6);
  });

  it('compares with a typed hosting cost, shared out over products, services and days', async () => {
    await h.api('PUT', '/cost/settings', { opsvornMonthlyCost: 60 });
    try {
      const report = await h.api<Json>('GET', '/cost/opsvorn?days=30');
      expect(report).toMatchObject({ opsvornMonthly: 60, opsvornSource: 'settings' });
      expect(report.savingsMonthly).toBeCloseTo((report.datadogMonthly as number) - 60, 6);
      expect((report.lines as Json[]).reduce((a, l) => a + (l.opsvorn as number), 0)).toBeCloseTo(60, 6);
      expect((report.daily as Json[]).find((d) => d.day === TODAY)!.opsvorn).toBeCloseTo(2, 6);
      expect((await h.apiRaw('PUT', '/cost/settings', { opsvornMonthlyCost: -1 })).statusCode).toBe(400);
    } finally {
      await h.api('PUT', '/cost/settings', { opsvornMonthlyCost: null });
    }
    expect((await h.api<Json>('GET', '/cost/opsvorn?days=30')).opsvornMonthly).toBeNull();
  });

  it("splits Opsvorn's own bill over products, services and days when its machines are configured", async () => {
    await h.api('PUT', '/cost/settings', { opsvornInfraFilter: { resource: ['i-data-1'] } });
    try {
      const report = await h.api<Json>('GET', '/cost/opsvorn?days=30');
      expect(report.opsvornSource).toBe('bills');
      expect(report.opsvornMonthly).toBeCloseTo(1500, 6);
      const lines = report.lines as Json[];
      expect(lines.reduce((a, l) => a + (l.opsvorn as number), 0)).toBeCloseTo(1500, 6);
      expect(report.savingsMonthly).toBeCloseTo((report.datadogMonthly as number) - 1500, 6);
      const byService = new Map((report.services as Json[]).map((s) => [s.service as string, s]));
      expect(byService.get('api')!.opsvorn as number).toBeCloseTo((byService.get('web')!.opsvorn as number) * 3, 6);
      expect((report.daily as Json[]).find((d) => d.day === TODAY)!.opsvorn).toBeCloseTo(50, 6);
    } finally {
      await h.api('PUT', '/cost/settings', { opsvornInfraFilter: {} });
    }
  });

  it('validates and merges settings', async () => {
    expect((await h.apiRaw('PUT', '/cost/settings', { anomaly: { minScore: 0 } })).statusCode).toBe(400);
    expect((await h.apiRaw('PUT', '/cost/settings', { anomaly: { pageServiceId: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(400);
    expect((await h.apiRaw('PUT', '/cost/settings', { opsvornInfraFilter: { nonsense: ['x'] } })).statusCode).toBe(400);
    const saved = await h.api<Json>('PUT', '/cost/settings', { datadogPrices: { infraHostMonth: 23 }, anomaly: { pageAbove: 0 } });
    expect(saved.datadogPrices).toMatchObject({ infraHostMonth: 23, apmHostMonth: 31 });
    expect(saved.anomaly).toMatchObject({ pageAbove: 0, minScore: 4, channelIds: [hookChannel] });
    expect((await h.api<Json>('GET', '/cost/settings', undefined, viewer.cookie)).datadogPrices.infraHostMonth).toBe(23);
  });

  it('lets viewers read, responders manage rules and budgets, and admins import', async () => {
    expect((await h.apiRaw('GET', '/cost/overview', undefined, viewer.cookie)).statusCode).toBe(200);
    const rule = { name: 'Staging', match: { accounts: ['999'] }, action: { type: 'assign', team: 'platform' } };
    expect((await h.apiRaw('POST', '/cost/rules', rule, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/cost/budgets', { name: 'x', amount: 5 }, viewer.cookie)).statusCode).toBe(403);
    expect((await upload(focusCsv([]), { name: 'x' }, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/cost/sample', {}, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('PUT', '/cost/settings', {}, responder.cookie)).statusCode).toBe(403);
    const created = await h.api<Json>('POST', '/cost/rules', rule, responder.cookie);
    expect((await h.apiRaw('DELETE', `/cost/rules/${created.id}`, undefined, responder.cookie)).statusCode).toBe(204);
    expect((await h.apiRaw('GET', '/cost/overview', undefined, '')).statusCode).toBe(401);
  });
});

describe('sources', () => {
  it('imports from a URL with an authorization header', async () => {
    const csv = focusCsv(DAYS.map((day) => ({ account: URL_ACCOUNT, service: 'Amazon CloudFront', category: 'Networking', resource: 'cdn', day, cost: 3 })));
    const base = await listen((req, res) => {
      if (req.headers.authorization !== 'Bearer url-token') return void res.writeHead(401).end('denied');
      if (req.headers['if-none-match'] === '"v1"') return void res.writeHead(304).end();
      res.writeHead(200, { 'content-type': 'text/csv', etag: '"v1"' }).end(csv);
    });
    const denied = await h.apiRaw('POST', '/cost/imports/url', { url: `${base}/exports/bill.csv` });
    expect(denied.statusCode).toBe(400);
    expect(denied.json().error).toMatch(/401/);

    const imp = await h.api<Json>('POST', '/cost/imports/url', { url: `${base}/exports/bill.csv`, authorization: 'Bearer url-token' });
    expect(imp).toMatchObject({ status: 'ok', name: 'bill.csv', total: 90 });

    const source = await h.api<Json>('POST', '/cost/sources', { kind: 'url', name: 'CDN bill', config: { url: `${base}/exports/bill.csv` }, secrets: { authorization: 'Bearer url-token' } });
    expect(source.secretKeys).toEqual(['authorization']);
    expect(JSON.stringify(source)).not.toContain('url-token');
    const run = await h.api<Json>('POST', `/cost/sources/${source.id}/run`, {});
    expect(run.errors).toEqual([]);
    expect(run.imports).toHaveLength(1);
    expect((await h.api<Json>('POST', `/cost/sources/${source.id}/run`, {})).skipped).toBe(1);
  });

  it('runs an S3 source with signed requests and skips exports that did not change', async () => {
    const key = 'exports/acme-focus/2026-12/part-00001.csv.gz';
    const body = gzipSync(focusCsv(DAYS.map((day) => ({ account: S3_ACCOUNT, service: 'Amazon RDS', category: 'Databases', resource: 'db-1', day, cost: 7 }))));
    const seen: { url: string; auth: string }[] = [];
    let etag = 'etag-1';
    const endpoint = await listen((req, res) => {
      seen.push({ url: req.url ?? '', auth: String(req.headers.authorization ?? '') });
      const url = new URL(req.url ?? '/', 'http://s3.test');
      if (url.pathname === '/bills' && url.searchParams.get('list-type') === '2') {
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>bills</Name><IsTruncated>false</IsTruncated>
          <Contents><Key>${key}</Key><LastModified>${new Date().toISOString()}</LastModified><ETag>&quot;${etag}&quot;</ETag><Size>${body.length}</Size></Contents>
          <Contents><Key>exports/acme-focus/manifest.json</Key><LastModified>${new Date().toISOString()}</LastModified><ETag>"m"</ETag><Size>2</Size></Contents>
        </ListBucketResult>`;
        return void res.writeHead(200, { 'content-type': 'application/xml' }).end(xml);
      }
      if (url.pathname === `/bills/${key}`) return void res.writeHead(200, { 'content-type': 'application/gzip' }).end(body);
      res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
    });

    const source = await h.api<Json>('POST', '/cost/sources', {
      kind: 's3',
      name: 'CUR bucket',
      config: { bucket: 'bills', prefix: 'exports/', endpoint, region: 'us-east-1' },
      secrets: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
    });
    expect(source).toMatchObject({ kind: 's3', secretKeys: ['accessKeyId', 'secretAccessKey'], lastStatus: 'pending' });
    expect(JSON.stringify(source)).not.toContain('wJalr');

    const plan = await h.api<Json>('POST', `/cost/sources/${source.id}/test`, {});
    expect(plan.folders).toEqual([expect.objectContaining({ folder: 'exports/acme-focus/2026-12', files: 1, changed: true })]);
    expect(seen[0]?.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);

    const run = await h.api<Json>('POST', `/cost/sources/${source.id}/run`, {});
    expect(run.errors).toEqual([]);
    expect(run.imports).toEqual([expect.objectContaining({ status: 'ok', total: 210, sourceId: source.id, sourceName: 'CUR bucket' })]);

    await h.api('PUT', `/cost/sources/${source.id}`, { name: 'CUR exports' });
    const unchanged = await h.api<Json>('POST', `/cost/sources/${source.id}/run`, {});
    expect(unchanged).toMatchObject({ imports: [], skipped: 1 });

    etag = 'etag-2';
    const changed = await h.api<Json>('POST', `/cost/sources/${source.id}/run`, {});
    expect(changed.imports).toHaveLength(1);
    const { sources } = await h.api<{ sources: Json[] }>('GET', '/cost/sources');
    expect(sources.find((s) => s.id === source.id)).toMatchObject({ name: 'CUR exports', lastStatus: 'ok', objects: 1 });
    expect((await query({ filter: { billing_account: [S3_ACCOUNT] } })).total).toBeCloseTo(210, 6);
  });

  it('loads the sample data set', async () => {
    const before = (await h.opsvorn.ctx.db.select().from(alerts)).length;
    const res = await h.apiRaw('POST', '/cost/sample', { days: 30 });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'ok', name: expect.stringMatching(/sample/i) });
    expect((res.json().total as number) > 1000).toBe(true);
    expect((await h.opsvorn.ctx.db.select().from(alerts)).length).toBe(before);
  });
});
