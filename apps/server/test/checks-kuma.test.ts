// Uptime Kuma backup import: every Kuma monitor type maps onto an Opsvorn check (or is skipped with a reason),
// notifications link to or become channels, and the import route previews and applies the conversion.
import type { LightMyRequestResponse } from 'fastify';
import YAML from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { convertKumaBackup, isKumaBackup, kumaJsonPath, type KumaImportSummary } from '../src/shared/kuma';

type Json = Record<string, any>;

let nextId = 1;
function kumaMonitor(type: string, name: string, extra: Record<string, unknown> = {}) {
  // The defaults Uptime Kuma writes for a new monitor.
  return {
    id: nextId++,
    name,
    type,
    active: true,
    interval: 60,
    retryInterval: 60,
    resendInterval: 0,
    maxretries: 0,
    timeout: 48,
    parent: null,
    url: 'https://',
    method: 'GET',
    hostname: null,
    port: null,
    accepted_statuscodes: ['200-299'],
    maxredirects: 10,
    ignoreTls: false,
    upsideDown: false,
    notificationIDList: {},
    tags: [],
    ...extra,
  };
}

const notification = (id: number, name: string | undefined, config: Record<string, unknown>) => ({
  id,
  ...(name ? { name } : {}),
  active: 1,
  isDefault: 0,
  config: JSON.stringify({ name, ...config }),
});

const group = kumaMonitor('group', 'Production');
const backup = {
  version: '1.23.16',
  notificationList: [
    notification(1, 'Ops Slack', { type: 'slack', slackwebhookURL: 'https://hooks.slack.com/services/T000/B000/XXXX' }),
    notification(2, 'On-call email', { type: 'smtp', smtpHost: 'smtp.example.com', smtpTo: 'oncall@example.com', smtpCC: 'lead@example.com' }),
    notification(3, 'Signal group', { type: 'signal', signalURL: 'http://signal.internal:8080' }),
    notification(4, 'Broken hook', { type: 'webhook', webhookURL: 'not a url' }),
    notification(5, undefined, { type: 'PagerDuty', pagerdutyIntegrationKey: 'pd-key' }),
  ],
  proxyList: [{ id: 7, protocol: 'http', host: 'proxy.internal', port: 3128, auth: true, username: 'ops', password: 'proxy-pass' }],
  monitorList: [
    group,
    kumaMonitor('http', 'Storefront', {
      parent: group.id,
      url: 'https://shop.example.com',
      interval: 30,
      retryInterval: 15,
      maxretries: 2,
      resendInterval: 10,
      timeout: 24,
      maxredirects: 0,
      ignoreTls: true,
      accepted_statuscodes: ['200-299', '301'],
      authMethod: 'basic',
      basic_auth_user: 'shop',
      basic_auth_pass: 'shop-pass',
      proxyId: 7,
      headers: '{"X-Env":"prod"}',
      notificationIDList: { 1: true, 2: true, 3: true, 4: true },
      tags: [
        { name: 'env', value: 'prod', color: '#059669' },
        { name: 'team', value: '', color: '#2563eb' },
      ],
    }),
    kumaMonitor('keyword', 'Storefront', { url: 'https://shop.example.com/', keyword: 'Add to cart', invertKeyword: true, notificationIDList: { 1: true } }),
    kumaMonitor('json-query', 'Orders API', { url: 'https://api.example.com/status', jsonPath: 'data.status', jsonPathOperator: '==', expectedValue: 'ok' }),
    kumaMonitor('json-query', 'Basket total', { url: 'https://api.example.com/basket', jsonPath: '$sum(items.price)', expectedValue: '10' }),
    kumaMonitor('http', 'Partner OAuth API', {
      url: 'https://partner.example.com/v1/ping',
      method: 'POST',
      body: '{"ping":true}',
      httpBodyEncoding: 'json',
      authMethod: 'oauth2-cc',
      oauth_token_url: 'https://auth.partner.example.com/token',
      oauth_client_id: 'opsvorn',
      oauth_client_secret: 'oauth-secret',
      oauth_scopes: 'read',
      oauth_auth_method: 'client_secret_post',
    }),
    kumaMonitor('http', 'Maintenance page', { url: 'https://status.example.com/maintenance', upsideDown: true }),
    kumaMonitor('http', 'Half-configured', { url: '' }),
    kumaMonitor('port', 'SSH bastion', { hostname: 'bastion.example.com', port: 22 }),
    kumaMonitor('ping', 'Gateway', { hostname: '10.0.0.1', ping_count: 3 }),
    kumaMonitor('dns', 'Mail MX', { hostname: 'example.com', dns_resolve_type: 'MX', dns_resolve_server: '1.1.1.1', port: 53 }),
    kumaMonitor('push', 'Nightly backup', { pushToken: 'abc123', interval: 86_400 }),
    kumaMonitor('docker', 'Worker container', { docker_container: 'worker', docker_host: 1 }),
    kumaMonitor('grpc-keyword', 'Inventory gRPC', { grpcUrl: 'inventory.internal:50051', grpcServiceName: 'inventory.Inventory', grpcMethod: 'Check', keyword: 'SERVING' }),
    kumaMonitor('mqtt', 'Sensor bus', {
      hostname: 'mqtts://broker.example.com',
      port: 8883,
      mqttTopic: 'sensors/health',
      mqttSuccessMessage: 'ok',
      mqttUsername: 'probe',
      mqttPassword: 'mqtt-pass',
      mqttCheckType: 'keyword',
    }),
    kumaMonitor('mqtt', 'Browser MQTT', { hostname: 'wss://broker.example.com/mqtt' }),
    kumaMonitor('sqlserver', 'Ledger SQL', { databaseConnectionString: 'Server=tcp:ledger.internal,1433;Database=ledger;User Id=sa;Password=pw;Encrypt=true;Connection Timeout=30' }),
    kumaMonitor('postgres', 'Orders DB', { databaseConnectionString: 'postgres://app:p@ss/word@db.internal:5433/orders?sslmode=require', databaseQuery: 'select count(*) from orders' }),
    kumaMonitor('mysql', 'Catalog DB', { databaseConnectionString: 'mysql://reader:secret@catalog.internal/catalog' }),
    kumaMonitor('mongodb', 'Sessions', { databaseConnectionString: 'mongodb://svc:pw@mongo.internal:27017/sessions?tls=true' }),
    kumaMonitor('mongodb', 'Atlas', { databaseConnectionString: 'mongodb+srv://u:p@cluster0.example.mongodb.net/' }),
    kumaMonitor('redis', 'Cache', { databaseConnectionString: 'rediss://default:cache-pass@cache.internal:6380/2' }),
    kumaMonitor('radius', 'Wi-Fi auth', { hostname: 'radius.internal', port: 1812, radiusSecret: 'shared', radiusUsername: 'probe', radiusPassword: 'probe-pass', radiusCalledStationId: 'AP-1' }),
    kumaMonitor('snmp', 'Core switch', { hostname: '10.0.0.2', port: 161, snmpOid: '.1.3.6.1.2.1.1.3.0', snmpVersion: '2c', radiusPassword: 'netops', jsonPathOperator: '>', expectedValue: '100' }),
    kumaMonitor('snmp', 'Legacy switch', { hostname: '10.0.0.3', snmpVersion: '3' }),
    kumaMonitor('smtp', 'Outbound mail', { hostname: 'smtp.example.com', port: 465, smtpSecurity: 'secure' }),
    kumaMonitor('websocket-upgrade', 'Live updates', { url: 'wss://live.example.com/socket', wsSubprotocol: 'graphql-ws' }),
    kumaMonitor('rabbitmq', 'Order queue', { rabbitmqNodes: JSON.stringify(['https://rabbit.internal:15672']), rabbitmqUsername: 'monitor', rabbitmqPassword: 'rabbit-pass' }),
    kumaMonitor('kafka-producer', 'Events', {
      kafkaProducerBrokers: JSON.stringify(['kafka-1:9092', 'kafka-2:9092']),
      kafkaProducerTopic: 'orders',
      kafkaProducerSaslOptions: JSON.stringify({ mechanism: 'plain', username: 'probe', password: 'kafka-pass' }),
    }),
    kumaMonitor('steam', 'Game server', { hostname: 'game.example.com', port: 27015 }),
    kumaMonitor('gamedig', 'Minecraft', { hostname: 'mc.example.com', port: 25565, game: 'minecraft' }),
    kumaMonitor('gamedig', 'Valheim', { hostname: 'valheim.example.com', game: 'valheim' }),
    kumaMonitor('real-browser', 'Checkout journey', { url: 'https://shop.example.com/checkout' }),
    kumaMonitor('manual', 'Status flag'),
    kumaMonitor('globalping', 'Global probe'),
  ],
};

const SKIPPED_BY_CONVERSION = ['Production', 'Browser MQTT', 'Atlas', 'Legacy switch', 'Valheim', 'Status flag', 'Global probe'];

describe('Kuma backup conversion', () => {
  const conv = convertKumaBackup(backup);
  const byName = new Map(conv.monitors.map((m) => [m.item.name, m]));
  const get = (name: string) => {
    const m = byName.get(name);
    if (!m) throw new Error(`${name} was not converted`);
    return m;
  };

  it('recognises backups', () => {
    expect(isKumaBackup(backup)).toBe(true);
    expect(isKumaBackup({ monitors: [] })).toBe(false);
    expect(isKumaBackup(null)).toBe(false);
    expect(conv.version).toBe('1.23.16');
  });

  it('maps every supported type and skips the rest with a reason', () => {
    expect(conv.skipped.map((s) => s.name).sort()).toEqual([...SKIPPED_BY_CONVERSION].sort());
    for (const s of conv.skipped) expect(s.reason).toBeTruthy();
    expect(conv.skipped.find((s) => s.name === 'Global probe')?.reason).toContain('globalping');
    const types = Object.fromEntries(conv.monitors.map((m) => [m.item.name, `${m.from}>${m.item.type}`]));
    expect(types).toEqual({
      Storefront: 'http>http',
      'Storefront (2)': 'keyword>http',
      'Orders API': 'json-query>http',
      'Basket total': 'json-query>http',
      'Partner OAuth API': 'http>http',
      'Maintenance page': 'http>http',
      'Half-configured': 'http>http',
      'SSH bastion': 'port>tcp',
      Gateway: 'ping>ping',
      'Mail MX': 'dns>dns',
      'Nightly backup': 'push>heartbeat',
      'Worker container': 'docker>docker',
      'Inventory gRPC': 'grpc-keyword>grpc',
      'Sensor bus': 'mqtt>mqtt',
      'Ledger SQL': 'sqlserver>mssql',
      'Orders DB': 'postgres>postgres',
      'Catalog DB': 'mysql>mysql',
      Sessions: 'mongodb>mongodb',
      Cache: 'redis>redis',
      'Wi-Fi auth': 'radius>radius',
      'Core switch': 'snmp>snmp',
      'Outbound mail': 'smtp>smtp',
      'Live updates': 'websocket-upgrade>websocket',
      'Order queue': 'rabbitmq>rabbitmq',
      Events: 'kafka-producer>kafka',
      'Game server': 'steam>steam',
      Minecraft: 'gamedig>minecraft',
      'Checkout journey': 'real-browser>browser',
    });
  });

  it('carries over HTTP options, scheduling, tags, groups and notifications', () => {
    const { item } = get('Storefront');
    expect(item).toMatchObject({
      enabled: true,
      intervalSeconds: 30,
      retryIntervalSeconds: 15,
      timeoutMs: 24_000,
      failureThreshold: 3,
      renotifyMinutes: 5,
      tags: ['env:prod', 'team', 'Production'],
      channels: ['Ops Slack', 'On-call email', 'Signal group', 'Broken hook'],
    });
    expect(item.config).toEqual({
      url: 'https://shop.example.com',
      headers: { 'X-Env': 'prod' },
      expectedStatus: '200-299,301',
      followRedirects: false,
      ignoreTls: true,
      basicAuth: { username: 'shop', password: 'shop-pass' },
      proxy: { url: 'http://proxy.internal:3128', username: 'ops', password: 'proxy-pass' },
    });
    expect(get('Partner OAuth API').item.config).toEqual({
      url: 'https://partner.example.com/v1/ping',
      method: 'POST',
      body: '{"ping":true}',
      bodyEncoding: 'json',
      oauth2: { tokenUrl: 'https://auth.partner.example.com/token', clientId: 'opsvorn', clientSecret: 'oauth-secret', scope: 'read', authStyle: 'body' },
    });
  });

  it('renames duplicates, pauses upside-down monitors and explains what changed', () => {
    const dup = get('Storefront (2)');
    expect(dup.item.config).toMatchObject({ keyword: 'Add to cart', keywordInvert: true });
    expect(dup.notes.join(' ')).toContain('Renamed from "Storefront"');
    const upside = get('Maintenance page');
    expect(upside.item.enabled).toBe(false);
    expect(upside.notes.join(' ')).toContain('Upside-down');
    expect(get('Nightly backup').item).not.toHaveProperty('timeoutMs');
    expect(get('Nightly backup').item.intervalSeconds).toBe(86_400);
  });

  it('turns simple JSON queries into assertions and flags JSONata expressions', () => {
    expect(get('Orders API').item.config.assertions).toEqual([{ source: 'json', property: '$.data.status', operator: 'eq', target: 'ok' }]);
    expect(get('Basket total').item.config).not.toHaveProperty('assertions');
    expect(get('Basket total').notes.join(' ')).toContain('JSONata');
    expect(kumaJsonPath('data.items[0].status')).toBe('$.data.items[0].status');
    expect(kumaJsonPath('$.status')).toBe('$.status');
    expect(kumaJsonPath('$count(items)')).toBeNull();
    expect(kumaJsonPath('  ')).toBeNull();
  });

  it('reads connection strings, including passwords with unescaped @ and /', () => {
    expect(get('Orders DB').item.config).toEqual({
      host: 'db.internal',
      port: 5433,
      database: 'orders',
      username: 'app',
      password: 'p@ss/word',
      query: 'select count(*) from orders',
      ssl: 'require',
    });
    expect(get('Catalog DB').item.config).toEqual({ host: 'catalog.internal', database: 'catalog', username: 'reader', password: 'secret', query: 'SELECT 1' });
    expect(get('Sessions').item.config).toEqual({ host: 'mongo.internal', port: 27017, username: 'svc', password: 'pw', authSource: 'sessions', tls: true });
    expect(get('Cache').item.config).toEqual({ host: 'cache.internal', port: 6380, password: 'cache-pass', database: 2, tls: true });
    expect(get('Ledger SQL').item.config).toEqual({ host: 'ledger.internal', port: 1433, requireEncryption: true });
  });

  it('maps network protocol fields', () => {
    expect(get('Mail MX').item.config).toEqual({ hostname: 'example.com', recordType: 'MX', resolver: '1.1.1.1' });
    expect(get('Gateway').item.config).toEqual({ host: '10.0.0.1', count: 3 });
    expect(get('Inventory gRPC').item.config).toEqual({ host: 'inventory.internal', port: 50051, tls: false });
    expect(get('Sensor bus').item.config).toEqual({ host: 'broker.example.com', port: 8883, tls: true, username: 'probe', password: 'mqtt-pass', topic: 'sensors/health', expect: 'ok' });
    expect(get('Core switch').item.config).toEqual({ host: '10.0.0.2', port: 161, oid: '1.3.6.1.2.1.1.3.0', version: '2c', community: 'netops', condition: 'gt', expected: '100' });
    expect(get('Outbound mail').item.config).toEqual({ host: 'smtp.example.com', port: 465, security: 'tls' });
    expect(get('Events').item.config).toEqual({ brokers: 'kafka-1:9092,kafka-2:9092', topic: 'orders', sasl: 'plain', username: 'probe', password: 'kafka-pass' });
    expect(get('Minecraft').item.config).toEqual({ host: 'mc.example.com', port: 25565, edition: 'java' });
  });

  it('converts notifications and counts the monitors that use them', () => {
    const nf = Object.fromEntries(conv.notifications.map((n) => [n.name, n]));
    expect(nf['Ops Slack']).toMatchObject({ from: 'slack', type: 'slack', config: { webhookUrl: 'https://hooks.slack.com/services/T000/B000/XXXX' }, monitors: 2 });
    expect(nf['On-call email']).toMatchObject({ type: 'email', config: { to: 'oncall@example.com, lead@example.com' }, monitors: 1 });
    expect(nf['Signal group']).toMatchObject({ type: null, monitors: 1 });
    expect(nf['Signal group']!.reason).toContain('signal');
    expect(nf['PagerDuty notification']).toMatchObject({ type: 'pagerduty', config: { routingKey: 'pd-key' }, monitors: 0 });
  });
});

describe('Kuma import API', () => {
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  let owner: { cookie: string };
  let responder: { cookie: string };
  let slackId: string;
  const text = JSON.stringify(backup);

  const cookieOf = (res: LightMyRequestResponse) => {
    const raw = res.headers['set-cookie'];
    const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
    if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
    return found.split(';')[0]!;
  };
  const call = (method: string, url: string, as?: { cookie: string }, body?: unknown) =>
    opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string | undefined, headers: as ? { cookie: as.cookie } : {} });
  async function ok<T = Json>(method: string, url: string, as: { cookie: string }, body?: unknown): Promise<T> {
    const res = await call(method, url, as, body);
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    return res.json() as T;
  }
  const channelActions = (k: KumaImportSummary) => Object.fromEntries(k.channels.map((c) => [c.name, `${c.action}:${c.to ?? c.reason}`]));

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    const res = await call('POST', '/auth/setup', undefined, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
    owner = { cookie: cookieOf(res) };
    await ok('POST', '/users', owner, { name: 'rita', email: 'rita@example.com', role: 'responder', password: 'rita-password' });
    responder = { cookie: cookieOf(await call('POST', '/auth/login', undefined, { email: 'rita@example.com', password: 'rita-password' })) };
    slackId = (await ok('POST', '/channels', owner, { name: 'ops slack', type: 'slack', config: { webhookUrl: 'https://hooks.slack.com/services/T1/B1/existing' } })).id;
  });

  afterAll(async () => {
    await opsvorn?.close();
  });

  it('previews for a responder without creating channels', async () => {
    const r = await ok('POST', '/monitors/import', responder, { yaml: text, dryRun: true });
    expect(r.applied).toBe(false);
    expect(r.errors).toEqual([]);
    expect(r.create).toHaveLength(28 - 1);
    const kuma = r.kuma as KumaImportSummary;
    expect(kuma.version).toBe('1.23.16');
    expect(kuma.skipped.map((s) => s.name).sort()).toEqual([...SKIPPED_BY_CONVERSION, 'Half-configured'].sort());
    expect(kuma.skipped.find((s) => s.name === 'Half-configured')).toMatchObject({ from: 'http' });
    expect(kuma.mapped.find((m) => m.name === 'Ledger SQL')).toMatchObject({ from: 'sqlserver', to: 'mssql' });
    const actions = channelActions(kuma);
    expect(actions['Ops Slack']).toBe('link:ops slack');
    expect(actions['On-call email']).toMatch(/^skip:Only admins/);
    expect(actions['Signal group']).toMatch(/^skip:.*signal/);
    expect(actions).not.toHaveProperty('PagerDuty notification');
  });

  it('applies as an owner: creates valid channels and links existing ones', async () => {
    const preview = await ok('POST', '/monitors/import', owner, { yaml: text, dryRun: true });
    const actions = channelActions(preview.kuma);
    expect(actions['On-call email']).toBe('create:email');
    expect(actions['Broken hook']).toMatch(/^skip:URL/);
    expect(await ok<Json[]>('GET', '/channels', owner)).toHaveLength(1);

    const applied = await ok('POST', '/monitors/import', owner, { yaml: text });
    expect(applied.applied).toBe(true);
    const chans = await ok<Json[]>('GET', '/channels', owner);
    expect(chans.map((c) => `${c.name}:${c.type}`).sort()).toEqual(['On-call email:email', 'ops slack:slack']);
    const emailId = chans.find((c) => c.name === 'On-call email')!.id;
    expect(chans.find((c) => c.name === 'On-call email')!.config).toEqual({ to: 'oncall@example.com, lead@example.com' });

    const list = await ok<Json[]>('GET', '/monitors', owner);
    const byName = new Map(list.map((m) => [m.name, m]));
    expect(byName.has('Half-configured')).toBe(false);
    const store = await ok('GET', `/monitors/${byName.get('Storefront')!.id}`, owner);
    expect(store.channelIds.sort()).toEqual([slackId, emailId].sort());
    expect(store.tags).toEqual(['env:prod', 'team', 'Production']);
    expect(store.config.proxy).toMatchObject({ url: 'http://proxy.internal:3128', username: 'ops' });
    expect((await ok('GET', `/monitors/${byName.get('Maintenance page')!.id}`, owner)).enabled).toBe(false);
    const orders = await ok('GET', `/monitors/${byName.get('Orders DB')!.id}`, owner);
    expect(orders).toMatchObject({ type: 'postgres', config: { host: 'db.internal', port: 5433, database: 'orders' } });
  });

  it('updates on re-import and reuses the channels it created', async () => {
    const r = await ok('POST', '/monitors/import', owner, { yaml: text });
    expect(r.applied).toBe(true);
    expect(r.create).toEqual([]);
    expect(r.update).toHaveLength(27);
    expect(channelActions(r.kuma)['On-call email']).toBe('link:On-call email');
    expect(await ok<Json[]>('GET', '/channels', owner)).toHaveLength(2);
  });

  it('still imports Opsvorn YAML exports', async () => {
    const yaml = YAML.stringify({ version: 1, monitors: [{ name: 'Plain site', type: 'http', intervalSeconds: 60, config: { url: 'https://example.com' }, channels: ['ops slack'] }] });
    const r = await ok('POST', '/monitors/import', responder, { yaml });
    expect(r).toMatchObject({ create: ['Plain site'], applied: true });
    expect(r).not.toHaveProperty('kuma');
    const bad = await ok('POST', '/monitors/import', responder, { yaml: YAML.stringify({ monitors: [{ name: 'Nope', type: 'http', config: { url: '' } }] }), dryRun: true });
    expect(bad.errors).toHaveLength(1);
  });
});
