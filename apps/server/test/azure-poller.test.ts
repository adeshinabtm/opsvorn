// The Azure poller against a stand-in for Entra ID, Resource Manager and Azure Monitor: tokens from
// a client secret, a managed identity and workload identity federation; resources and metric
// definitions into metric points (metrics:getBatch, with the per-resource API as the fallback);
// virtual machines and scale set instances into hosts; and the setup mistakes people make.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { METRICS_SCOPE } from '../src/telemetry/azure/auth';
import { type AzureApi, collectAzureMetrics, newAzureMetricState } from '../src/telemetry/azure/metrics';
import { CloudHttp } from '../src/telemetry/gcp/http';
import { type FakeCloud, type FakeReply, type FakeRequest, fakeCloud } from './cloud-fake';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const SUB = '6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f';
const LOCKED = '0b7e9c1d-2f3a-4b5c-8d6e-7f8091a2b3c4';
const DISABLED = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const UNREG = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f60';
const EXP = '3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071';
const SUB3 = '4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182';
const TENANT = 'a1b2c3d4-0000-4000-8000-00000000c0de';
const CLIENT = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const MI_CLIENT = 'b1c2d3e4-f5a6-4b7c-9d8e-0f1a2b3c4d5e';
const SECRET = 'Qx8~opsvorn.test-secret-value';
const SA_TOKENS = ['eyJhbGciOiJSUzI1NiJ9.service-account.1', 'eyJhbGciOiJSUzI1NiJ9.service-account.2'];
const MIN = 60_000;
const TYPES = ['microsoft.compute/virtualmachines', 'microsoft.web/sites'];
const READS_LEFT = '11999';
const TOKEN_DIR = fileURLToPath(new URL('../test-results/azure-poller/', import.meta.url));
const TOKEN_FILE = `${TOKEN_DIR}federated-token`;

const iso = (ms: number) => new Date(ms).toISOString();
const rg = (sub: string, group: string) => `/subscriptions/${sub}/resourceGroups/${group}/providers`;
const WEB1 = `${rg(SUB, 'shop-prod')}/Microsoft.Compute/virtualMachines/web-1`;
const BATCH1 = `${rg(SUB, 'shop-batch')}/Microsoft.Compute/virtualMachines/batch-1`;
const SHOP_API = `${rg(SUB, 'shop-prod')}/Microsoft.Web/sites/shop-api`;
const SHOP_FN = `${rg(SUB, 'shop-prod')}/Microsoft.Web/sites/shop-fn`;
const VMSS = `${rg(SUB, 'shop-prod')}/Microsoft.Compute/virtualMachineScaleSets/web-vmss`;
const FLEX = `${rg(SUB, 'shop-batch')}/Microsoft.Compute/virtualMachineScaleSets/batch-flex`;
const NIC = `${rg(SUB, 'shop-prod')}/Microsoft.Network/networkInterfaces/web-1-nic`;
const PIP = `${rg(SUB, 'shop-prod')}/Microsoft.Network/publicIPAddresses/web-1-ip`;
const REDIS_A = `${rg(SUB3, 'cache')}/Microsoft.Cache/Redis/redis-a`;
const REDIS_B = `${rg(SUB3, 'cache')}/Microsoft.Cache/Redis/redis-b`;
const ORDERS = `${rg(SUB3, 'data')}/Microsoft.Sql/servers/sql-main/databases/orders`;
const EDGE = `${rg(SUB3, 'edge')}/Microsoft.Cdn/profiles/edge`;

const resource = (id: string, type: string, location: string, extra: Record<string, unknown> = {}) => ({ id, name: id.split('/').pop(), type, location, ...extra });

/** Resource lists by subscription; SUB has two pages. */
const RESOURCES: Record<string, unknown[][]> = {
  [SUB]: [
    [
      resource(WEB1, 'Microsoft.Compute/virtualMachines', 'westeurope', { tags: { team: 'checkout', 'Cost Center': 'CC-42' } }),
      resource(BATCH1, 'Microsoft.Compute/virtualMachines', 'eastus'),
      resource(SHOP_API, 'Microsoft.Web/sites', 'West Europe', { kind: 'app,linux', tags: {} }),
      resource(`${rg(SUB, 'shop-prod')}/Microsoft.Storage/storageAccounts/shopassets`, 'Microsoft.Storage/storageAccounts', 'westeurope', { kind: 'StorageV2' }),
    ],
    [
      resource(SHOP_FN, 'Microsoft.Web/sites', 'westeurope', { kind: 'functionapp,linux' }),
      resource(NIC, 'Microsoft.Network/networkInterfaces', 'westeurope'),
      resource(VMSS, 'Microsoft.Compute/virtualMachineScaleSets', 'westeurope'),
    ],
  ],
  [UNREG]: [[resource(`${rg(UNREG, 'legacy')}/Microsoft.Web/sites/legacy-api`, 'Microsoft.Web/sites', 'westeurope', { kind: 'app' })]],
  [EXP]: [[resource(`${rg(EXP, 'apps')}/Microsoft.Web/sites/exp-api`, 'Microsoft.Web/sites', 'westeurope', { kind: 'app' })]],
  [SUB3]: [
    [
      resource(REDIS_A, 'Microsoft.Cache/Redis', 'northeurope'),
      resource(REDIS_B, 'Microsoft.Cache/Redis', 'North Europe'),
      resource(ORDERS, 'Microsoft.Sql/servers/databases', 'eastus2', { kind: 'v12.0,user' }),
      resource(EDGE, 'Microsoft.Cdn/profiles', 'Global', { kind: 'frontdoor' }),
    ],
  ],
};
/** Resources of SUB3 left out of its list (to check that their cursors are forgotten). */
const gone = new Set<string>();

const grains = (...list: string[]) => list.map((timeGrain) => ({ timeGrain, retention: 'P93D' }));
const def = (name: string, unit: string, primary: string, extra: Record<string, unknown> = {}) => ({
  name: { value: name, localizedValue: name },
  unit,
  primaryAggregationType: primary,
  isDimensionRequired: false,
  metricAvailabilities: grains('PT1M', 'PT5M', 'PT1H', 'P1D'),
  ...extra,
});
const VM_NS = { namespace: 'Microsoft.Compute/virtualMachines' };
const DEFINITIONS: Record<string, unknown[]> = {
  'microsoft.compute/virtualmachines': [
    def('Percentage CPU', 'Percent', 'Average', { ...VM_NS, displayDescription: 'The percentage of allocated compute units that are currently in use by the Virtual Machine(s)' }),
    def('Network In Total', 'Bytes', 'Total', VM_NS),
    def('Available Memory Bytes', 'Bytes', 'Average', VM_NS),
    // Skipped: needs a dimension filter, or only has a daily grain.
    def('Per Disk Read Bytes/sec', 'BytesPerSecond', 'Average', { ...VM_NS, isDimensionRequired: true }),
    def('VM Availability Metric (Daily)', 'Count', 'Average', { ...VM_NS, metricAvailabilities: grains('P1D') }),
  ],
  'microsoft.web/sites': [def('Requests', 'Count', 'Total'), def('Http5xx', 'Count', 'Total'), def('HttpResponseTime', 'Seconds', 'Average')],
  'microsoft.cache/redis': [def('cacheRead', 'BytesPerSecond', 'Maximum'), def('connectedclients', 'Count', 'Maximum')],
  'microsoft.sql/servers/databases': [def('cpu_percent', 'Percent', 'Average')],
  'microsoft.cdn/profiles': [def('RequestCount', 'Count', 'Total'), def('TotalLatency', 'MilliSeconds', 'Average')],
};
const UNITS = new Map(Object.values(DEFINITIONS).flatMap((list) => list.map((d) => [(d as Json).name.value as string, (d as Json).unit as string])));

/** Aggregates of every grain by resource and metric; resources not listed only return time stamps. */
const DATA: Record<string, Record<string, Record<string, number>>> = {
  [WEB1.toLowerCase()]: {
    'Percentage CPU': { average: 42.5, minimum: 30, maximum: 61, total: 170, count: 4 },
    'Network In Total': { total: 1048576 },
    'Available Memory Bytes': { average: 2147483648, minimum: 2147483648, maximum: 2147483648, total: 8589934592, count: 4 },
  },
  [SHOP_API.toLowerCase()]: {
    Requests: { total: 120 },
    Http5xx: { total: 3 },
    HttpResponseTime: { average: 0.25, minimum: 0.01, maximum: 1.2, total: 30, count: 120 },
  },
  // Azure fills counters with zeros when nothing happened.
  [SHOP_FN.toLowerCase()]: { Requests: { total: 40 }, Http5xx: { total: 0 }, HttpResponseTime: { average: 0.1, minimum: 0.02, maximum: 0.4, total: 4, count: 40 } },
  [REDIS_A.toLowerCase()]: {
    cacheRead: { average: 4e6, minimum: 3e6, maximum: 5e6, total: 2.4e8, count: 60 },
    connectedclients: { average: 10, minimum: 8, maximum: 12, total: 600, count: 60 },
  },
  [REDIS_B.toLowerCase()]: { connectedclients: { average: 3, minimum: 3, maximum: 3, total: 180, count: 60 } },
  [ORDERS.toLowerCase()]: { cpu_percent: { average: 12.5, minimum: 5, maximum: 20, total: 50, count: 4 } },
  [EDGE.toLowerCase()]: { RequestCount: { total: 300 }, TotalLatency: { average: 85, minimum: 20, maximum: 400, total: 25500, count: 300 } },
};

/** One-minute points in [start, end) of the named metrics of a resource. */
function readings(id: string, names: string[], start: number, end: number) {
  const data = DATA[id.toLowerCase()] ?? {};
  return names.map((name) => {
    const points: Json[] = [];
    for (let t = start; t < end; t += MIN) points.push({ timeStamp: iso(t), ...data[name] });
    return {
      id: `${id}/providers/Microsoft.Insights/metrics/${name}`,
      type: 'Microsoft.Insights/metrics',
      name: { value: name, localizedValue: name },
      unit: UNITS.get(name),
      timeseries: [{ metadatavalues: [], data: points }],
      errorCode: 'Success',
    };
  });
}

const VMS: Json[] = [
  {
    id: WEB1,
    name: 'web-1',
    location: 'westeurope',
    zones: ['2'],
    tags: { team: 'checkout', 'Cost Center': 'CC-42' },
    properties: {
      vmId: '0f3c8e4a-1b2d-4e5f-8a9b-0c1d2e3f4a5b',
      hardwareProfile: { vmSize: 'Standard_D4s_v5' },
      storageProfile: { osDisk: { osType: 'Linux' }, imageReference: { publisher: 'Canonical', offer: 'ubuntu-24_04-lts', sku: 'server' } },
      osProfile: { computerName: 'web-1' },
      networkProfile: { networkInterfaces: [{ id: NIC }] },
      instanceView: { statuses: [{ code: 'ProvisioningState/succeeded' }, { code: 'PowerState/running', displayStatus: 'VM running' }] },
    },
  },
  {
    id: BATCH1,
    name: 'batch-1',
    location: 'eastus',
    properties: {
      vmId: '5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d',
      hardwareProfile: { vmSize: 'Standard_E64-16ds_v4' },
      storageProfile: { osDisk: { osType: 'Windows' }, imageReference: { publisher: 'MicrosoftWindowsServer', offer: 'WindowsServer', sku: '2022-datacenter-azure-edition' } },
      osProfile: { computerName: 'BATCH1' },
      instanceView: {
        computerName: 'BATCH1',
        osName: 'Windows Server 2022 Datacenter',
        osVersion: '10.0.20348.2700',
        statuses: [{ code: 'ProvisioningState/succeeded', time: iso(Date.now() - 3 * 3600_000) }, { code: 'PowerState/deallocated', displayStatus: 'VM deallocated' }],
      },
    },
  },
];
const vmssInstance = (n: number, power: string, time?: string) => ({
  id: `${VMSS}/virtualMachines/${n}`,
  name: `web-vmss_${n}`,
  instanceId: String(n),
  sku: { name: 'Standard_B2s', tier: 'Standard' },
  properties: {
    vmId: `7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0${n}`,
    storageProfile: { osDisk: { osType: 'Linux' }, imageReference: { offer: '0001-com-ubuntu-server-jammy', sku: '22_04-lts-gen2' } },
    osProfile: { computerName: `web-vmss00000${n}` },
    instanceView: { computerName: `web-vmss00000${n}`, statuses: [{ code: 'ProvisioningState/succeeded', ...(time && { time }) }, { code: `PowerState/${power}` }] },
  },
});

const azureError = (status: number, code: string, message: string): FakeReply => ({ status, json: { error: { code, message } } });
const DENIED = (sub: string, action: string) =>
  azureError(
    403,
    'AuthorizationFailed',
    `The client '${CLIENT}' with object id '11111111-2222-4333-8444-555555555555' does not have authorization to perform action '${action}' over scope '/subscriptions/${sub}' or the scope is invalid. If access was recently granted, please refresh your credentials.`,
  );

/** Tokens look like `tok.<who>.<arm|metrics>.<n>`; Resource Manager and the metrics endpoint check the audience. */
let issued = 0;
const issue = (who: string, aud: string) => `tok.${who}.${aud}.${++issued}`;
const audienceOfScope = (scope: string | null) =>
  scope === 'https://management.azure.com/.default' ? 'arm' : scope === 'https://metrics.monitor.azure.com/.default' ? 'metrics' : null;
const audienceOf = (req: FakeRequest) => /^Bearer tok\.\w+\.(arm|metrics)\.\d+$/.exec(req.headers.authorization ?? '')?.[1];
const WRONG_AUDIENCE = azureError(401, 'InvalidAuthenticationTokenAudience', "The access token has been obtained for wrong audience or resource 'https://metrics.monitor.azure.com'.");

let h: Harness;
let fake: FakeCloud;
/** Subscriptions whose next Resource Manager request answers 401 (an expired token). */
const expireNext = new Set<string>();

function entraToken(req: FakeRequest, tenant: string): FakeReply {
  const form = new URLSearchParams(req.body);
  if (tenant !== TENANT) {
    return { status: 400, json: { error: 'invalid_request', error_description: `AADSTS90002: Tenant '${tenant}' not found. Check to make sure you have the correct tenant ID and are signing into the correct cloud.\r\nTrace ID: 1` } };
  }
  const aud = audienceOfScope(form.get('scope'));
  if (form.get('grant_type') !== 'client_credentials' || form.get('client_id') !== CLIENT || !aud) {
    return { status: 400, json: { error: 'invalid_request', error_description: `fake: unexpected token request ${req.body}` } };
  }
  if (form.has('client_assertion')) {
    if (form.get('client_assertion_type') !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' || form.has('client_secret') || !SA_TOKENS.includes(form.get('client_assertion')!)) {
      return { status: 401, json: { error: 'invalid_client', error_description: 'AADSTS700213: No matching federated identity record found for presented assertion subject.\r\nTrace ID: 2' } };
    }
    return { json: { token_type: 'Bearer', expires_in: 3599, ext_expires_in: 3599, access_token: issue('wi', aud) } };
  }
  if (form.get('client_secret') !== SECRET) {
    return {
      status: 401,
      json: {
        error: 'invalid_client',
        error_description: `AADSTS7000215: Invalid client secret provided. Ensure the secret being sent in the request is the client secret value, not the client secret ID, for a secret added to app '${CLIENT}'.\r\nTrace ID: 3\r\nCorrelation ID: 4\r\nTimestamp: 2026-12-13 10:00:00Z`,
      },
    };
  }
  return { json: { token_type: 'Bearer', expires_in: 3599, ext_expires_in: 3599, access_token: issue('sp', aud) } };
}

function imdsToken(req: FakeRequest): FakeReply {
  if (req.headers.metadata !== 'true') return { status: 400, json: { error: 'invalid_request', error_description: 'Required metadata header not specified' } };
  if (req.query.get('client_id') !== MI_CLIENT) return { status: 400, json: { error: 'invalid_request', error_description: 'Identity not found' } };
  const resource = req.query.get('resource');
  const aud = audienceOfScope(`${resource}.default`);
  if (!aud) return { status: 400, json: { error: 'invalid_resource', error_description: 'AADSTS500011: The resource principal was not found.' } };
  return { json: { access_token: issue('mi', aud), expires_on: String(Math.floor(Date.now() / 1000) + 86_399), resource, token_type: 'Bearer', client_id: MI_CLIENT } };
}

function resourceManager(req: FakeRequest): FakeReply | undefined {
  const sub = req.path.split('/')[2]!;
  if (expireNext.delete(sub)) {
    return azureError(401, 'ExpiredAuthenticationToken', "The access token expiry UTC time '12/13/2026 9:00:00 AM' is earlier than current UTC time '12/13/2026 10:00:00 AM'.");
  }
  if (req.path === `/subscriptions/${sub}`) {
    if (sub === LOCKED) return DENIED(sub, 'Microsoft.Resources/subscriptions/read');
    const names: Record<string, string> = { [SUB]: 'Shop production', [DISABLED]: 'Old sandbox', [UNREG]: 'Legacy', [EXP]: 'Expiring', [SUB3]: 'Data platform' };
    if (!names[sub]) return azureError(404, 'SubscriptionNotFound', `The subscription '${sub}' could not be found.`);
    return { json: { id: `/subscriptions/${sub}`, subscriptionId: sub, tenantId: TENANT, displayName: names[sub], state: sub === DISABLED ? 'Disabled' : 'Enabled' } };
  }
  if (req.path === `/subscriptions/${sub}/resources`) {
    if (sub === LOCKED) return DENIED(sub, 'Microsoft.Resources/subscriptions/resources/read');
    const pages = RESOURCES[sub] ?? [[]];
    const page = Number(req.query.get('$skiptoken') ?? 0);
    const value = pages[page]!.filter((r) => !gone.has((r as Json).name));
    const nextLink = page + 1 < pages.length ? `${fake.base}/subscriptions/${sub}/resources?api-version=2021-04-01&%24skiptoken=${page + 1}` : undefined;
    return { json: { value, ...(nextLink && { nextLink }) } };
  }
  const insights = /^(\/subscriptions\/.+)\/providers\/Microsoft\.Insights\/(metricDefinitions|metrics)$/i.exec(req.path);
  if (insights) {
    const [, id, what] = insights;
    if (what === 'metricDefinitions') {
      if (sub === UNREG) {
        return azureError(409, 'MissingSubscriptionRegistration', "The subscription is not registered to use namespace 'microsoft.insights'. See https://aka.ms/rps-not-found for how to register subscriptions.");
      }
      const type = /\/providers\/(.+)$/.exec(id!)![1]!.split('/').filter((_, i) => i === 0 || i % 2 === 1).join('/').toLowerCase();
      return { json: { value: DEFINITIONS[type] ?? [] } };
    }
    const [from, to] = (req.query.get('timespan') ?? '').split('/').map(Date.parse);
    return { json: { cost: 0, timespan: req.query.get('timespan'), interval: req.query.get('interval'), value: readings(id!, req.query.get('metricnames')!.split(','), from!, to!) } };
  }
  const list = /^\/subscriptions\/[^/]+\/providers\/Microsoft\.(Compute|Network)\/(\w+)$/.exec(req.path);
  if (list) {
    if (sub !== SUB) return { json: { value: [] } };
    if (list[2] === 'virtualMachines') return { json: { value: VMS } };
    if (list[2] === 'networkInterfaces') {
      return {
        json: {
          value: [
            // Resource Manager doesn't keep the case of ids consistent.
            { id: NIC, properties: { virtualMachine: { id: WEB1.replace('/resourceGroups/shop-prod/', '/resourceGroups/SHOP-PROD/') }, ipConfigurations: [{ properties: { privateIPAddress: '10.0.0.4', publicIPAddress: { id: PIP.toUpperCase() } } }] } },
            { id: `${rg(SUB, 'shop-prod')}/Microsoft.Network/networkInterfaces/unattached-nic`, properties: { ipConfigurations: [{ properties: { privateIPAddress: '10.0.0.99' } }] } },
          ],
        },
      };
    }
    if (list[2] === 'publicIPAddresses') return { json: { value: [{ id: PIP, properties: { ipAddress: '20.61.15.10' } }] } };
    if (list[2] === 'virtualMachineScaleSets') {
      return {
        json: {
          value: [
            { id: VMSS, name: 'web-vmss', location: 'westeurope', sku: { name: 'Standard_B2s', capacity: 2 }, properties: { orchestrationMode: 'Uniform' } },
            { id: FLEX, name: 'batch-flex', location: 'eastus', properties: { orchestrationMode: 'Flexible' } },
          ],
        },
      };
    }
  }
  if (req.path.toLowerCase() === `${VMSS}/virtualMachines`.toLowerCase()) {
    return { json: { value: [vmssInstance(0, 'running'), vmssInstance(1, 'stopped', iso(Date.now() - 2 * 3600_000))] } };
  }
  return undefined;
}

beforeAll(async () => {
  process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE = '1';
  fake = await fakeCloud((req) => {
    const token = /^\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(req.path);
    if (token && req.method === 'POST') return entraToken(req, token[1]!);
    if (req.path === '/metadata/identity/oauth2/token' && req.method === 'GET') return imdsToken(req);
    const batch = /^\/regions\/([^/]+)\/subscriptions\/([^/]+)\/metrics:getBatch$/.exec(req.path);
    if (batch && req.method === 'POST') {
      if (audienceOf(req) !== 'metrics') return WRONG_AUDIENCE;
      if (batch[1] === 'eastus2') return azureError(400, 'BadRequest', 'Batch metric queries are not supported for microsoft.sql/servers/databases in eastus2.');
      const start = Date.parse(req.query.get('starttime')!);
      const end = Date.parse(req.query.get('endtime')!);
      const names = req.query.get('metricnames')!.split(',');
      const ids: string[] = JSON.parse(req.body).resourceids;
      return {
        json: {
          values: ids.map((id) => ({
            starttime: iso(start),
            endtime: iso(end),
            interval: req.query.get('interval'),
            namespace: req.query.get('metricnamespace'),
            resourceregion: batch[1],
            // The batch endpoint may answer with an id cased differently.
            resourceid: id === WEB1 ? id.replace('/resourceGroups/shop-prod/', '/resourceGroups/SHOP-PROD/') : id,
            value: readings(id, names, start, end),
          })),
        },
      };
    }
    if (req.method !== 'GET' || !req.path.startsWith('/subscriptions/')) return undefined;
    if (audienceOf(req) !== 'arm') return WRONG_AUDIENCE;
    const reply = resourceManager(req);
    return reply && { ...reply, headers: { 'x-ms-ratelimit-remaining-subscription-reads': READS_LEFT, ...reply.headers } };
  });
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
  await fake?.close();
  rmSync(TOKEN_DIR, { recursive: true, force: true });
  delete process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE;
});

const config = (extra: Record<string, unknown> = {}) => ({ subscriptionId: SUB, tenantId: TENANT, clientId: CLIENT, resourceTypes: TYPES, endpointUrl: fake.base, ...extra });
const SECRETS = { clientSecret: SECRET };
const testAccount = (body: Record<string, unknown>) => h.api<Json>('POST', '/cloud/accounts/test', { provider: 'azure', ...body });
const since = (mark: number) => fake.requests.slice(mark);
const bearer = (reqs: FakeRequest[]) => [...new Set(reqs.map((r) => r.headers.authorization?.replace(/\.\d+$/, '.N')))];
const tokenRequests = (mark: number) => since(mark).filter((r) => r.path === `/${TENANT}/oauth2/v2.0/token`);
const CONNECTED_SUB = '"Shop production"';
const FOUND_SUB = '4 resources to poll (Virtual machines 2, App Service and Functions 2).';

async function querySeries(query: string): Promise<Array<{ group: Record<string, string>; points: Array<[number, number | null]> }>> {
  const to = Date.now() + MIN;
  const res = await h.api<Json>('POST', '/telemetry/query', { queries: [{ name: 'a', source: 'metrics', query }], from: to - 30 * MIN, to, step: 60 });
  return res.series;
}
const values = (points: Array<[number, number | null]>) => points.map(([, v]) => v).filter((v): v is number => v !== null);
const peak = async (query: string) => Object.fromEntries((await querySeries(query)).map((s) => [Object.values(s.group).join(',') || '*', Math.max(...values(s.points))]));

describe('connection test', () => {
  it('signs in with a client secret and counts the resources to poll', async () => {
    const mark = fake.requests.length;
    const res = await testAccount({ config: config(), secrets: SECRETS });
    expect(res.message).toBe(`Connected to subscription ${CONNECTED_SUB} as service principal ${CLIENT}: ${FOUND_SUB}`);
    expect(res).toMatchObject({
      ok: true,
      details: { subscription: 'Shop production', resources: 4, total: 7, byType: { 'microsoft.compute/virtualmachines': 2, 'microsoft.web/sites': 2 } },
    });
    // Per type and region, one call per 50 resources and 20 metrics (30 metrics assumed): 2 + 2 + 2.
    expect(res.details.estimate).toMatchObject({ callsPerPoll: 6, callsPerMonth: 6 * 30 * 720 });

    const [tokenReq, ...more] = tokenRequests(mark);
    expect(more).toHaveLength(0);
    expect(tokenReq!.method).toBe('POST');
    expect(tokenReq!.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(tokenReq!.body))).toEqual({
      grant_type: 'client_credentials',
      client_id: CLIENT,
      scope: 'https://management.azure.com/.default',
      client_secret: SECRET,
    });
    const arm = since(mark).filter((r) => r.path.startsWith('/subscriptions/'));
    expect(arm.map((r) => [r.path, r.query.get('api-version'), r.query.get('$skiptoken')])).toEqual([
      [`/subscriptions/${SUB}`, '2022-12-01', null],
      [`/subscriptions/${SUB}/resources`, '2021-04-01', null],
      [`/subscriptions/${SUB}/resources`, '2021-04-01', '1'],
    ]);
    expect(bearer(arm)).toEqual(['Bearer tok.sp.arm.N']);

    // Each test signs in afresh, so a deleted secret shows up at once.
    const again = await testAccount({ config: config(), secrets: SECRETS });
    expect(again.ok).toBe(true);
    expect(tokenRequests(mark)).toHaveLength(2);
  });

  it('uses the managed identity of the machine Opsvorn runs on', async () => {
    const mark = fake.requests.length;
    const res = await testAccount({ config: config({ auth: 'managed_identity', tenantId: undefined, clientId: MI_CLIENT }), secrets: {} });
    expect(res).toMatchObject({ ok: true, message: `Connected to subscription ${CONNECTED_SUB} as managed identity ${MI_CLIENT}: ${FOUND_SUB}` });
    const [imds, ...more] = since(mark).filter((r) => r.path === '/metadata/identity/oauth2/token');
    expect(more).toHaveLength(0);
    expect(imds!.method).toBe('GET');
    expect(imds!.headers.metadata).toBe('true');
    expect(Object.fromEntries(imds!.query)).toEqual({ 'api-version': '2018-02-01', resource: 'https://management.azure.com/', client_id: MI_CLIENT });
    expect(tokenRequests(mark)).toHaveLength(0);
    expect(bearer(since(mark).filter((r) => r.path.startsWith('/subscriptions/')))).toEqual(['Bearer tok.mi.arm.N']);

    const other = 'c0ffee00-0000-4000-8000-000000000000';
    const missing = await testAccount({ config: config({ auth: 'managed_identity', tenantId: undefined, clientId: other }), secrets: {} });
    expect(missing.ok).toBe(false);
    expect(missing.message).toMatch(
      new RegExp(`^Could not sign in as managed identity ${other}: No managed identity is assigned to this machine with client id ${other}: enable a system-assigned identity or assign the user-assigned one\\. \\(.+answered 400 \\(get a managed identity token\\): invalid_request: Identity not found\\)$`),
    );
  });

  it('exchanges the Kubernetes service account token with workload identity, reading the file each time', async () => {
    const saved = process.env.AZURE_FEDERATED_TOKEN_FILE;
    mkdirSync(TOKEN_DIR, { recursive: true });
    try {
      writeFileSync(TOKEN_FILE, `${SA_TOKENS[0]}\n`);
      process.env.AZURE_FEDERATED_TOKEN_FILE = TOKEN_FILE;
      const cfg = config({ auth: 'workload_identity', collectVirtualMachines: false });
      const mark = fake.requests.length;
      const res = await testAccount({ config: cfg, secrets: {} });
      expect(res).toMatchObject({ ok: true, message: `Connected to subscription ${CONNECTED_SUB} as workload identity ${CLIENT}: ${FOUND_SUB}` });
      const [tokenReq] = tokenRequests(mark);
      expect(Object.fromEntries(new URLSearchParams(tokenReq!.body))).toEqual({
        grant_type: 'client_credentials',
        client_id: CLIENT,
        scope: 'https://management.azure.com/.default',
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: SA_TOKENS[0],
      });
      expect(bearer(since(mark).filter((r) => r.path.startsWith('/subscriptions/')))).toEqual(['Bearer tok.wi.arm.N']);

      // The kubelet rotates the projected token.
      writeFileSync(TOKEN_FILE, SA_TOKENS[1]!);
      const rotated = fake.requests.length;
      expect((await testAccount({ config: cfg, secrets: {} })).ok).toBe(true);
      expect(new URLSearchParams(tokenRequests(rotated)[0]!.body).get('client_assertion')).toBe(SA_TOKENS[1]);

      delete process.env.AZURE_FEDERATED_TOKEN_FILE;
      expect(await testAccount({ config: cfg, secrets: {} })).toEqual({
        ok: false,
        message: `Could not sign in as workload identity ${CLIENT}: AZURE_FEDERATED_TOKEN_FILE is not set: enable workload identity on the pod (label azure.workload.identity/use: "true" and a service account annotated with the client id).`,
      });
    } finally {
      if (saved === undefined) delete process.env.AZURE_FEDERATED_TOKEN_FILE;
      else process.env.AZURE_FEDERATED_TOKEN_FILE = saved;
    }
  });

  it('explains wrong secrets, missing roles, disabled subscriptions and empty selections', async () => {
    const wrong = await testAccount({ config: config(), secrets: { clientSecret: 'a1b2c3d4-secret-id-not-value' } });
    expect(wrong.ok).toBe(false);
    expect(wrong.message).toMatch(
      new RegExp(
        `^Could not sign in as service principal ${CLIENT}: The client secret is wrong: paste the secret's Value \\(shown once when it was created\\), not its Secret ID\\. \\(.+answered 401 \\(get an Entra ID token\\): invalid_client: AADSTS7000215: Invalid client secret provided\\. [^\\r\\n]+'\\.\\)$`,
      ),
    );

    const tenant = await testAccount({ config: config({ tenantId: 'contoso.onmicrosoft.com' }), secrets: SECRETS });
    expect(tenant.message).toMatch(/^Could not sign in as service principal .+: The tenant was not found: check the Directory \(tenant\) ID\. \(.+AADSTS90002: Tenant 'contoso\.onmicrosoft\.com' not found/);

    const locked = await testAccount({ config: config({ subscriptionId: LOCKED }), secrets: SECRETS });
    expect(locked.ok).toBe(false);
    expect(locked.message).toBe(
      `Service principal ${CLIENT} can't read subscription ${LOCKED}: assign it the Monitoring Reader role on the subscription (az role assignment create --assignee <client id> --role "Monitoring Reader" --scope /subscriptions/${LOCKED}). (${new URL(fake.base).host} answered 403 (read the subscription): The client '${CLIENT}' with object id '11111111-2222-4333-8444-555555555555' does not have authorization to perform action 'Microsoft.Resources/subscriptions/read' over scope '/subscriptions/${LOCKED}' or the scope is invalid. If access was recently granted, please refresh your credentials.)`,
    );

    expect(await testAccount({ config: config({ subscriptionId: DISABLED }), secrets: SECRETS })).toEqual({ ok: false, message: 'Subscription "Old sandbox" is Disabled: Azure Monitor has no data for it.' });

    const none = await testAccount({ config: config({ resourceGroups: ['Nothing-Here'] }), secrets: SECRETS });
    expect(none).toMatchObject({ ok: true, message: `Connected to subscription ${CONNECTED_SUB} as service principal ${CLIENT}: no resources of the selected types (7 resources in the subscription).` });

    expect(await testAccount({ config: config(), secrets: {} })).toEqual({
      ok: false,
      message: 'No client secret: paste the secret value of the service principal, or choose managed identity when Opsvorn runs on Azure.',
    });
  });

  it('rejects settings that cannot work, saying why', async () => {
    const create = (cfg: Record<string, unknown>) => h.apiRaw('POST', '/cloud/accounts', { provider: 'azure', name: 'Bad', config: cfg, secrets: SECRETS });
    const base = { subscriptionId: SUB, tenantId: TENANT, clientId: CLIENT };
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ subscriptionId: SUB, clientId: CLIENT }, /tenantId is required with a client secret/],
      [{ subscriptionId: SUB, tenantId: TENANT }, /clientId is required with a client secret/],
      [{ ...base, subscriptionId: 'Shop production' }, /subscriptionId must be a GUID/],
      [{ ...base, clientId: 'opsvorn-reader' }, /clientId must be a GUID/],
      [{ ...base, tenantId: 'my tenant' }, /tenantId must be the directory GUID or a domain like contoso\.onmicrosoft\.com/],
      [{ ...base, resourceTypes: [] }, /choose at least one resource type/],
      [{ ...base, resourceTypes: ['Virtual machines'] }, /resource types look like microsoft\.compute\/virtualmachines/],
      [{ ...base, intervalSeconds: 30 }, /intervalSeconds/],
      [{ ...base, auth: 'certificate' }, /auth/],
    ];
    for (const [cfg, message] of cases) {
      const res = await create(cfg);
      expect(res.statusCode, JSON.stringify(cfg)).toBe(400);
      expect(res.body).toMatch(message);
    }
    process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE = '0';
    try {
      const res = await create({ ...base, endpointUrl: 'http://127.0.0.1:1' });
      expect(res.statusCode).toBe(400);
      expect(res.body).toMatch(/endpointUrl is only accepted when OPSVORN_CLOUD_ENDPOINT_OVERRIDE=1/);
    } finally {
      process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE = '1';
    }
  });
});

describe('poll', () => {
  it('stores platform metrics as distributions with their tags and records virtual machines as hosts', async () => {
    const acct = await h.api<Json>('POST', '/cloud/accounts', { provider: 'azure', name: 'Shop production', config: config(), secrets: SECRETS, tags: { env: 'prod' } });
    expect(acct).toMatchObject({ provider: 'azure', externalId: SUB, polled: true, secretFields: ['clientSecret'] });
    expect(JSON.stringify(acct)).not.toContain(SECRET);

    const mark = fake.requests.length;
    const { result, account } = await h.api<Json>('POST', `/cloud/accounts/${acct.id}/poll`);
    // 15 one-minute grains (the default backfill) of 9 series, and 4 hosts: 2 VMs and 2 scale set instances.
    expect(result).toMatchObject({ ok: true, records: 139 });
    expect(result.message).toMatch(/^Read 135 metric points from 4 resources and 4 virtual machines in (\d+ ms|\d+\.\d s)$/);
    expect(account).toMatchObject({ status: 'ok', lastError: null });

    // Definitions once per type, from its first resource.
    const defs = since(mark).filter((r) => r.path.endsWith('/metricDefinitions'));
    expect(defs.map((r) => [r.path, r.query.get('api-version')])).toEqual([
      [`${WEB1}/providers/Microsoft.Insights/metricDefinitions`, '2018-01-01'],
      [`${SHOP_API}/providers/Microsoft.Insights/metricDefinitions`, '2018-01-01'],
    ]);
    // One batch per type and region, with the metrics token.
    const batches = since(mark).filter((r) => r.path.endsWith('/metrics:getBatch'));
    const byRegion = (region: string, ns: string) => batches.find((r) => r.path === `/regions/${region}/subscriptions/${SUB}/metrics:getBatch` && r.query.get('metricnamespace') === ns)!;
    const vmWest = byRegion('westeurope', 'microsoft.compute/virtualmachines');
    expect(batches).toHaveLength(3);
    expect(JSON.parse(vmWest.body)).toEqual({ resourceids: [WEB1] });
    expect(JSON.parse(byRegion('eastus', 'microsoft.compute/virtualmachines').body)).toEqual({ resourceids: [BATCH1] });
    expect(JSON.parse(byRegion('westeurope', 'microsoft.web/sites').body)).toEqual({ resourceids: [SHOP_API, SHOP_FN] });
    expect(Object.fromEntries([...vmWest.query].filter(([k]) => !k.endsWith('time')))).toEqual({
      interval: 'PT1M',
      metricnamespace: 'microsoft.compute/virtualmachines',
      metricnames: 'Percentage CPU,Network In Total,Available Memory Bytes',
      aggregation: 'average,count,maximum,minimum,total',
      'api-version': '2023-10-01',
    });
    expect(bearer(batches)).toEqual(['Bearer tok.sp.metrics.N']);
    expect(since(mark).filter((r) => r.path.endsWith('/providers/Microsoft.Insights/metrics'))).toHaveLength(0);
    // Windows end on a minute three minutes ago and span the backfill.
    const end = Date.parse(vmWest.query.get('endtime')!);
    expect(end % MIN).toBe(0);
    expect(Date.now() - end).toBeGreaterThanOrEqual(3 * MIN);
    expect(Date.now() - end).toBeLessThan(5 * MIN);
    expect(end - Date.parse(vmWest.query.get('starttime')!)).toBe(15 * MIN);

    expect(await peak('avg:azure.vm.percentage_cpu{env:prod} by {host}')).toEqual({ 'web-1': 42.5 });
    expect(await peak('max:azure.vm.percentage_cpu{team:checkout,cost_center:CC-42,region:westeurope,resource_group:shop-prod}')).toEqual({ '*': 61 });
    const cpu = await h.api<Json>('GET', '/metrics/azure.vm.percentage_cpu');
    expect(cpu).toMatchObject({ type: 'distribution', unit: 'percent', description: 'The percentage of allocated compute units that are currently in use by the Virtual Machine(s)' });
    expect(cpu.tags.map((t: Json) => t.key)).toEqual(expect.arrayContaining(['env', 'team', 'cost_center', 'name', 'resource_group', 'subscription_id', 'type', 'region']));
    expect(await peak('sum:azure.vm.network_in_total{host:web-1}')).toEqual({ '*': 1048576 });
    expect(await h.api<Json>('GET', '/metrics/azure.vm.network_in_total')).toMatchObject({ type: 'distribution', unit: 'byte' });
    expect(await peak('avg:azure.vm.available_memory_bytes{*} by {name}')).toEqual({ 'web-1': 2147483648 });
    // The deallocated VM only had empty grains.
    expect(await querySeries('avg:azure.vm.percentage_cpu{name:batch-1}')).toHaveLength(0);

    // Web apps and function apps share a resource type but not a prefix.
    expect(await peak('sum:azure.app_services.requests{*} by {name}')).toEqual({ 'shop-api': 120 });
    expect(await peak('sum:azure.app_services.requests{service:shop-api}')).toEqual({ '*': 120 });
    expect(await peak('sum:azure.functions.requests{*} by {name}')).toEqual({ 'shop-fn': 40 });
    expect(await peak('sum:azure.app_services.http5xx{region:westeurope}')).toEqual({ '*': 3 });
    const [zeros] = await querySeries('sum:azure.functions.http5xx{name:shop-fn}');
    expect(values(zeros!.points).length).toBeGreaterThanOrEqual(14);
    expect(values(zeros!.points).every((v) => v === 0)).toBe(true);
    expect(await h.api<Json>('GET', '/metrics/azure.app_services.response_time')).toMatchObject({ type: 'distribution', unit: 'second' });
    expect(await peak('avg:azure.app_services.response_time{name:shop-api}')).toEqual({ '*': 0.25 });
    expect(await peak('max:azure.app_services.response_time{name:shop-api}')).toEqual({ '*': 1.2 });

    const { hosts } = await h.api<Json>('GET', '/infrastructure/hosts?limit=100');
    const host = (name: string) => hosts.find((x: Json) => x.name === name);
    expect(host('web-1')).toMatchObject({
      status: 'up',
      sources: expect.arrayContaining(['azure']),
      tags: {
        subscription_id: SUB,
        resource_group: 'shop-prod',
        region: 'westeurope',
        zone: '2',
        vm_id: '0f3c8e4a-1b2d-4e5f-8a9b-0c1d2e3f4a5b',
        instance_type: 'Standard_D4s_v5',
        power_state: 'running',
        team: 'checkout',
        cost_center: 'CC-42',
        env: 'prod',
      },
      meta: { os: 'ubuntu-24_04-lts server', platform: 'linux', cpuCores: 4, ips: ['10.0.0.4', '20.61.15.10'], cloud: { provider: 'azure', region: 'westeurope', instanceType: 'Standard_D4s_v5' } },
    });
    expect(host('batch-1')).toMatchObject({
      status: 'down',
      tags: { power_state: 'deallocated', resource_group: 'shop-batch', region: 'eastus', computer_name: 'BATCH1', instance_type: 'Standard_E64-16ds_v4' },
      meta: { os: 'Windows Server 2022 Datacenter 10.0.20348.2700', platform: 'win32', cpuCores: 16 },
    });
    // Uniform scale set instances are named after their computer name, as an agent on them would be.
    expect(host('web-vmss000000')).toMatchObject({
      status: 'up',
      tags: { scale_set: 'web-vmss', instance_id: '0', vm_name: 'web-vmss_0', power_state: 'running', region: 'westeurope', instance_type: 'Standard_B2s' },
      meta: { os: '0001-com-ubuntu-server-jammy 22_04-lts-gen2', cpuCores: 2 },
    });
    expect(host('web-vmss000001')).toMatchObject({ status: 'down', tags: { power_state: 'stopped' } });
    const scaleSets = since(mark).filter((r) => r.path.includes('/virtualMachineScaleSets/'));
    expect(scaleSets.map((r) => [r.path, r.query.get('$expand')])).toEqual([[`${VMSS}/virtualMachines`, 'instanceView']]);
    const vmList = since(mark).find((r) => r.path === `/subscriptions/${SUB}/providers/Microsoft.Compute/virtualMachines`)!;
    expect(vmList.query.get('statusOnly')).toBe('true');

    const overview = await h.api<Json>('GET', '/azure/overview');
    expect(overview.accounts.find((a: Json) => a.accountId === acct.id)).toMatchObject({
      polls: 1,
      records: 139,
      lastRecords: 139,
      hosts: 4,
      lastBillable: 3,
      remainingReads: Number(READS_LEFT),
      lastError: null,
      reporting: [
        { key: 'microsoft.web/sites', label: 'App Service and Functions', count: 90 },
        { key: 'microsoft.compute/virtualmachines', label: 'Virtual machines', count: 45 },
      ],
    });
  });

  it('marks the account in error with a hint, and gets new tokens after a 401', async () => {
    const locked = await h.api<Json>('POST', '/cloud/accounts', { provider: 'azure', name: 'Locked', config: config({ subscriptionId: LOCKED }), secrets: SECRETS });
    const res = await h.api<Json>('POST', `/cloud/accounts/${locked.id}/poll`);
    expect(res.result.ok).toBe(false);
    expect(res.result.message).toMatch(new RegExp(`^Service principal ${CLIENT} can't read subscription ${LOCKED}: assign it the Monitoring Reader role .+Microsoft\\.Resources/subscriptions/resources/read`));
    expect(res.account).toMatchObject({ status: 'error', lastError: res.result.message });

    const unreg = await h.api<Json>('POST', '/cloud/accounts', {
      provider: 'azure',
      name: 'Legacy',
      config: config({ subscriptionId: UNREG, resourceTypes: ['microsoft.web/sites'], collectVirtualMachines: false }),
      secrets: SECRETS,
    });
    for (let i = 0; i < 2; i++) {
      // The second poll answers from the failure cached for half an hour, with the same hint.
      const mark = fake.requests.length;
      const { result, account } = await h.api<Json>('POST', `/cloud/accounts/${unreg.id}/poll`);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(
        new RegExp(
          `^Subscription ${UNREG} is not registered for Azure Monitor: register the resource provider \\(az provider register --namespace Microsoft\\.Insights --subscription ${UNREG}\\)\\. \\(.+answered 409 \\(read the metric definitions of microsoft\\.web/sites\\): The subscription is not registered to use namespace 'microsoft\\.insights'`,
        ),
      );
      expect(account).toMatchObject({ status: 'error', lastError: result.message });
      expect(since(mark).filter((r) => r.path.endsWith('/metricDefinitions'))).toHaveLength(i === 0 ? 1 : 0);
    }

    const acct = await h.api<Json>('POST', '/cloud/accounts', {
      provider: 'azure',
      name: 'Expiring',
      config: config({ subscriptionId: EXP, resourceTypes: ['microsoft.web/sites'], collectVirtualMachines: false }),
      secrets: SECRETS,
    });
    const mark = fake.requests.length;
    const scopes = () => tokenRequests(mark).map((r) => new URLSearchParams(r.body).get('scope'));
    expireNext.add(EXP);
    const first = await h.api<Json>('POST', `/cloud/accounts/${acct.id}/poll`);
    expect(first.result.ok).toBe(false);
    expect(first.result.message).toMatch(/answered 401 \(list resources\): The access token expiry UTC time .+ is earlier than current UTC time/);
    expect(scopes()).toEqual(['https://management.azure.com/.default']);
    const second = await h.api<Json>('POST', `/cloud/accounts/${acct.id}/poll`);
    expect(second.result).toMatchObject({ ok: true });
    expect(second.account.status).toBe('ok');
    // A fresh Resource Manager token after the 401 (otherwise the cached one is reused), then the metrics token.
    expect(scopes()).toEqual(['https://management.azure.com/.default', 'https://management.azure.com/.default', METRICS_SCOPE]);
    await h.api<Json>('POST', `/cloud/accounts/${acct.id}/poll`);
    expect(scopes()).toHaveLength(3);
  });
});

describe('collectAzureMetrics', () => {
  const api: AzureApi = {
    http: new CloudHttp({ ratePerMinute: 60_000, burst: 1000 }),
    token: async (scope) => (scope === METRICS_SCOPE ? 'tok.unit.metrics.1' : 'tok.unit.arm.1'),
    subscriptionId: SUB3,
    get endpointUrl() {
      return fake.base;
    },
    signal: AbortSignal.timeout(120_000),
  };
  const opts = {
    config: { resourceTypes: ['microsoft.cache/redis', 'microsoft.sql/servers/databases', 'microsoft.cdn/profiles'], resourceGroups: [], resourceTags: {}, backfillMinutes: 15, intervalSeconds: 120 },
    accountTags: { env: 'data' },
  };
  const metricCalls = (mark: number) => since(mark).filter((r) => r.path.endsWith('/metrics:getBatch') || r.path.endsWith('/providers/Microsoft.Insights/metrics'));
  const windowOf = (r: FakeRequest) => (r.query.get('timespan') ?? `${r.query.get('starttime')}/${r.query.get('endtime')}`).split('/').map(Date.parse);
  // Forty minutes ago, so every later call is still in the past.
  const t0 = Math.floor(Date.now() / MIN) * MIN - 40 * MIN + 30_000;
  const end0 = Math.floor((t0 - 3 * MIN) / MIN) * MIN;

  it('batches per region, falls back to the per-resource API and keeps a cursor per resource and metric', async () => {
    const state = newAzureMetricState();
    let mark = fake.requests.length;
    const first = await collectAzureMetrics(h.opsvorn.ctx, api, { ...opts, state, now: t0 });
    // 15 grains of redis-a (2 metrics), redis-b (1 of 2 has data), the database and the profile (2).
    expect(first).toMatchObject({ resources: 4, total: 4, points: 90, billable: 4, okCalls: 3, failedCalls: 1, rejected: 0 });
    expect(first.byType).toEqual([
      { key: 'microsoft.cache/redis', label: 'microsoft.cache/redis', count: 45 },
      { key: 'microsoft.cdn/profiles', label: 'microsoft.cdn/profiles', count: 30 },
      { key: 'microsoft.sql/servers/databases', label: 'microsoft.sql/servers/databases', count: 15 },
    ]);
    expect(first.warnings).toEqual([
      expect.stringMatching(/^metrics:getBatch failed for microsoft\.sql\/servers\/databases in eastus2, using the per-resource API: .+answered 400 \(read microsoft\.sql\/servers\/databases metrics in eastus2\): Batch metric queries are not supported/),
    ]);
    expect(since(mark).filter((r) => r.path.endsWith('/metricDefinitions')).map((r) => r.path)).toEqual(
      expect.arrayContaining([`${REDIS_A}/providers/Microsoft.Insights/metricDefinitions`, `${ORDERS}/providers/Microsoft.Insights/metricDefinitions`, `${EDGE}/providers/Microsoft.Insights/metricDefinitions`]),
    );

    const calls = metricCalls(mark);
    expect(calls.map((r) => r.path).sort()).toEqual(
      [
        `/regions/northeurope/subscriptions/${SUB3}/metrics:getBatch`,
        `/regions/eastus2/subscriptions/${SUB3}/metrics:getBatch`,
        `${ORDERS}/providers/Microsoft.Insights/metrics`,
        // Global resources have no regional endpoint.
        `${EDGE}/providers/Microsoft.Insights/metrics`,
      ].sort(),
    );
    const redis = calls.find((r) => r.path.includes('/northeurope/'))!;
    expect(JSON.parse(redis.body)).toEqual({ resourceids: [REDIS_A, REDIS_B] });
    expect(redis.query.get('metricnames')).toBe('cacheRead,connectedclients');
    expect(redis.headers.authorization).toBe('Bearer tok.unit.metrics.1');
    const edge = calls.find((r) => r.path.startsWith(EDGE))!;
    expect(Object.fromEntries([...edge.query].filter(([k]) => k !== 'timespan'))).toEqual({
      interval: 'PT1M',
      metricnamespace: 'microsoft.cdn/profiles',
      metricnames: 'RequestCount,TotalLatency',
      aggregation: 'average,count,maximum,minimum,total',
      'api-version': '2023-10-01',
    });
    expect(edge.headers.authorization).toBe('Bearer tok.unit.arm.1');
    for (const r of calls) expect(windowOf(r)).toEqual([end0 - 15 * MIN, end0]);

    // A minute later: one new grain, definitions from the cache.
    mark = fake.requests.length;
    const second = await collectAzureMetrics(h.opsvorn.ctx, api, { ...opts, state, now: t0 + MIN });
    expect(second).toMatchObject({ points: 6, okCalls: 3, failedCalls: 1 });
    expect(since(mark).filter((r) => r.path.endsWith('/metricDefinitions'))).toHaveLength(0);
    expect(metricCalls(mark)).toHaveLength(4);
    for (const r of metricCalls(mark)) expect(windowOf(r)).toEqual([end0, end0 + MIN]);

    // A resource that is gone loses its cursors.
    const cursorsOf = (id: string) => [...state.cursors.keys()].filter((k) => k.startsWith(`${id.toLowerCase()}|`));
    expect(cursorsOf(REDIS_B)).toHaveLength(2);
    gone.add('redis-b');
    try {
      mark = fake.requests.length;
      const third = await collectAzureMetrics(h.opsvorn.ctx, api, { ...opts, state, now: t0 + 2 * MIN });
      expect(third).toMatchObject({ resources: 3, total: 3, points: 5 });
      expect(JSON.parse(metricCalls(mark).find((r) => r.path.includes('/northeurope/'))!.body)).toEqual({ resourceids: [REDIS_A] });
    } finally {
      gone.delete('redis-b');
    }
    expect(cursorsOf(REDIS_B)).toHaveLength(0);
    expect(cursorsOf(REDIS_A)).toEqual([`${REDIS_A.toLowerCase()}|microsoft.cache/redis|cacheRead`, `${REDIS_A.toLowerCase()}|microsoft.cache/redis|connectedclients`]);

    // After a long gap a poll catches up the backfill at most (here more than two intervals).
    mark = fake.requests.length;
    expect(await collectAzureMetrics(h.opsvorn.ctx, api, { ...opts, state, now: t0 + 30 * MIN })).toMatchObject({ points: 90 });
    expect(metricCalls(mark)).toHaveLength(4);
    for (const r of metricCalls(mark)) expect(windowOf(r)).toEqual([end0 + 15 * MIN, end0 + 30 * MIN]);
  });

  it('resumes after a restart where the last write ended', async () => {
    // The last poll before the restart wrote data two minutes after t0: three grains are left.
    let mark = fake.requests.length;
    const resumed = await collectAzureMetrics(h.opsvorn.ctx, api, { ...opts, state: newAzureMetricState(), lastDataAt: iso(t0 + 2 * MIN + 5000), now: t0 + 5 * MIN });
    expect(resumed.points).toBe(18);
    // That poll read up to the grain ending AZURE_SETTLE_MS before it: end0 + 2 minutes.
    expect(metricCalls(mark)).toHaveLength(4);
    for (const r of metricCalls(mark)) expect(windowOf(r)).toEqual([end0 + 2 * MIN, end0 + 5 * MIN]);

    // Restarted right after a poll: nothing settled yet, so nothing is read until the next grain.
    const state = newAzureMetricState();
    const now = t0 + 10 * MIN;
    mark = fake.requests.length;
    const idle = await collectAzureMetrics(h.opsvorn.ctx, api, { ...opts, state, lastDataAt: iso(now), now });
    expect(idle).toMatchObject({ points: 0, billable: 0 });
    expect(metricCalls(mark)).toHaveLength(0);
    mark = fake.requests.length;
    const next = await collectAzureMetrics(h.opsvorn.ctx, api, { ...opts, state, lastDataAt: iso(now), now: now + MIN });
    expect(next.points).toBe(6);
    expect(metricCalls(mark)).toHaveLength(4);
    for (const r of metricCalls(mark)) expect(windowOf(r)).toEqual([end0 + 10 * MIN, end0 + 11 * MIN]);
  });

  it('reads the latest grain without a backfill, and catches up two poll intervals', async () => {
    const state = newAzureMetricState();
    const none = { ...opts, config: { ...opts.config, backfillMinutes: 0 }, state };
    let mark = fake.requests.length;
    expect(await collectAzureMetrics(h.opsvorn.ctx, api, { ...none, now: t0 + 20 * MIN })).toMatchObject({ points: 6 });
    expect(metricCalls(mark)).toHaveLength(4);
    for (const r of metricCalls(mark)) expect(windowOf(r)).toEqual([end0 + 19 * MIN, end0 + 20 * MIN]);
    // Six minutes late with a two-minute interval: the last four grains.
    mark = fake.requests.length;
    expect(await collectAzureMetrics(h.opsvorn.ctx, api, { ...none, now: t0 + 26 * MIN })).toMatchObject({ points: 24 });
    for (const r of metricCalls(mark)) expect(windowOf(r)).toEqual([end0 + 22 * MIN, end0 + 26 * MIN]);
  });
});
