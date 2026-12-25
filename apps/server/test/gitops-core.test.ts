// Config as code without a server: documents, tar archives, JSON Schema and the importers.
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseDocuments, toYaml } from '../src/gitops/documents';
import { IMPORTED_FROM_ANNOTATION, specProblem, TODO_ANNOTATION } from '../src/gitops/importers/common';
import { importUptimeKuma } from '../src/gitops/importers/uptimekuma';
import { allKinds, kindOrder } from '../src/gitops/registry';
import { bundleSchema, kindCatalog, kindDocumentSchema } from '../src/gitops/schema';
import { readTar, writeTarGz } from '../src/gitops/tar';
import { CLI_SCHEMA, EXAMPLE_COUNTS, exampleFiles, type Json } from './gitops-helpers';

/** Every `$ref` in a schema, for checking that they all resolve. */
function refsOf(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => refsOf(n, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string') out.push(v);
      else refsOf(v, out);
    }
  }
  return out;
}

describe('tar archives', () => {
  it('round-trips files, long paths and binary content', () => {
    const long = `owner-repo-0123abc/${'deeply/nested/'.repeat(8)}monitors/a-file-with-a-rather-long-name.yaml`;
    expect(long.length).toBeGreaterThan(100);
    const files = [
      { path: 'owner-repo-0123abc/opsvorn/monitors.yaml', content: 'kind: Monitor\n' },
      { path: long, content: 'ünïcödé: true\n' },
      { path: 'owner-repo-0123abc/blob.bin', content: Buffer.from([0, 1, 2, 255, 254, 0]) },
      { path: 'owner-repo-0123abc/empty.yaml', content: '' },
    ];
    const archive = writeTarGz(files, Date.UTC(2026, 0, 1));
    expect(archive[0]).toBe(0x1f);
    const read = readTar(archive);
    expect(read.files.map((f) => f.path)).toEqual(files.map((f) => f.path));
    expect(read.files[1]!.content.toString('utf8')).toBe('ünïcödé: true\n');
    expect([...read.files[2]!.content]).toEqual([0, 1, 2, 255, 254, 0]);
    expect(read.files[3]!.content.length).toBe(0);

    expect(readTar(archive, { filter: (p) => p.endsWith('.yaml') }).files).toHaveLength(3);
    expect(() => readTar(archive, { maxFiles: 2 })).toThrow(/more than 2 files/);
  });

  it('rejects corrupt archives', () => {
    const archive = readTar(writeTarGz([{ path: 'a.yaml', content: 'x: 1\n' }])).files;
    expect(archive).toHaveLength(1);
    const raw = Buffer.alloc(1024, 0);
    raw.write('a.yaml', 0);
    raw.write('00000000001', 124);
    raw.write('99999999', 148);
    expect(() => readTar(raw)).toThrow(/corrupt/);
  });
});

describe('documents', () => {
  it('parses multi-document YAML, JSON lists and reports problems with their location', () => {
    const yaml = [
      'apiVersion: opsvorn.com/v1',
      'kind: Monitor',
      'metadata: { name: shop-home }',
      'spec: { name: Shop home, type: http, config: { url: "https://shop.example.com" } }',
      '---',
      'kind: List',
      'items:',
      '  - { apiVersion: opsvorn.com/v1, kind: NotificationChannel, metadata: { name: ops }, spec: { type: slack } }',
      '  - { apiVersion: opsvorn.com/v1, kind: Gadget, metadata: { name: g }, spec: {} }',
      '---',
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata: { name: web }',
      '---',
      'apiVersion: opsvorn.com/v1',
      'kind: Monitor',
      'metadata: { name: shop-home }',
      'spec: {}',
      '---',
      'apiVersion: opsvorn.com/v1',
      'kind: Monitor',
      'metadata: { name: "Bad Name!" }',
    ].join('\n');
    const parsed = parseDocuments({ files: [{ path: 'all.yaml', content: yaml }, { path: 'broken.yml', content: 'a: [1, 2\nb: c' }, { path: 'README.md', content: '# not config' }] });
    expect(parsed.docs.map((d) => `${d.doc.kind}/${d.doc.metadata.name}`)).toEqual(['Monitor/shop-home', 'NotificationChannel/ops']);
    expect(parsed.docs[1]).toMatchObject({ file: 'all.yaml', index: 1 });
    const messages = parsed.errors.map((e) => `${e.file}#${e.index}: ${e.message}`);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^all\.yaml#2: Unknown kind "Gadget"/),
        expect.stringMatching(/^all\.yaml#4: Duplicate Monitor\/shop-home \(also defined in all\.yaml #1\)/),
        expect.stringMatching(/^all\.yaml#5: .*name/),
        expect.stringMatching(/^broken\.yml#0: YAML error/),
      ]),
    );
    expect(parsed.warnings).toEqual([expect.objectContaining({ file: 'all.yaml', index: 3, message: expect.stringMatching(/apps\/v1/) })]);
  });

  it('reads documents written under the former product name as current ones', () => {
    const yaml = 'apiVersion: vigil.dev/v1\nkind: Monitor\nmetadata:\n  name: api\n  annotations: { vigil.dev/id: old, vigil.dev/todo: old, opsvorn.com/todo: new, acme.example/x: y }\nspec: {}\n';
    const { docs, errors, warnings } = parseDocuments({ yaml });
    expect({ errors, warnings }).toEqual({ errors: [], warnings: [] });
    expect(docs.map((d) => d.doc)).toEqual([
      { apiVersion: 'opsvorn.com/v1', kind: 'Monitor', metadata: { name: 'api', annotations: { 'opsvorn.com/id': 'old', 'opsvorn.com/todo': 'new', 'acme.example/x': 'y' } }, spec: {} },
    ]);
  });

  it('parses and validates the example repository', async () => {
    const files = exampleFiles();
    expect(files.length).toBeGreaterThanOrEqual(10);
    const parsed = parseDocuments({ files });
    expect(parsed.errors).toEqual([]);
    const kinds: Record<string, number> = {};
    for (const { doc } of parsed.docs) kinds[doc.kind] = (kinds[doc.kind] ?? 0) + 1;
    expect(kinds).toEqual(EXAMPLE_COUNTS);
    // Every spec is valid on its own (secret and environment references become placeholders).
    for (const { doc } of parsed.docs) expect([doc.kind, doc.metadata.name, specProblem(doc.kind, { ...doc.spec })]).toEqual([doc.kind, doc.metadata.name, null]);
    // toYaml output parses back to the same documents.
    const again = parseDocuments({ yaml: toYaml(parsed.docs.map((d) => d.doc)) });
    expect(again.errors).toEqual([]);
    expect(again.docs.map((d) => d.doc)).toEqual(parsed.docs.map((d) => d.doc));
  });
});

describe('JSON Schema', () => {
  it('describes every kind, and all references resolve', () => {
    const bundle = bundleSchema();
    const kinds = allKinds().map((k) => k.kind);
    expect(kinds).toEqual(expect.arrayContaining(['Monitor', 'NotificationChannel', 'User', 'Schedule', 'EscalationPolicy', 'Service', 'SLO', 'MaintenanceWindow', 'StatusPage', 'Dashboard', 'LogPipeline', 'CloudAccount']));
    expect(kindOrder()).toEqual(expect.arrayContaining(kinds));
    expect(bundle.properties.kind.enum).toEqual(kindOrder());
    for (const kind of kinds) {
      expect(bundle.$defs[kind], kind).toBeTruthy();
      const own = kindDocumentSchema(kind)!;
      expect(own.$id).toMatch(new RegExp(`/${kind}\\.json$`));
      for (const ref of refsOf(own)) expect(own.$defs[ref.replace('#/$defs/', '')], `${kind}: ${ref}`).toBeTruthy();
    }
    for (const ref of refsOf(bundle)) expect(bundle.$defs[ref.replace('#/$defs/', '')], ref).toBeTruthy();
    // Strings accept secret and environment references; monitor configs are typed per monitor type.
    expect(JSON.stringify(bundle.$defs.Monitor)).toContain('#/$defs/EnvRef');
    expect(JSON.stringify(bundle.$defs.Monitor)).toContain('"const":"http"');
  });

  it('ships kind examples that validate', () => {
    for (const k of kindCatalog()) expect([k.kind, specProblem(k.kind, { ...(k.example.spec as Record<string, unknown>) })]).toEqual([k.kind, null]);
  });

  it('keeps opsvornctl/schema.json in sync (UPDATE_SCHEMA=1 regenerates it)', () => {
    const want = JSON.parse(JSON.stringify(bundleSchema()));
    if (process.env.UPDATE_SCHEMA) writeFileSync(CLI_SCHEMA, `${JSON.stringify(want, null, 2)}\n`);
    expect(JSON.parse(readFileSync(CLI_SCHEMA, 'utf8'))).toEqual(want);
  });
});

// A trimmed Uptime Kuma 1.23 backup (Settings → Backup → Export).
const kumaBackup = {
  version: '1.23.16',
  notificationList: [
    {
      id: 1,
      name: 'Ops Slack',
      active: 1,
      isDefault: 0,
      userId: 1,
      config: JSON.stringify({ name: 'Ops Slack', type: 'slack', isDefault: false, slackwebhookURL: 'https://hooks.slack.com/services/T000/B000/KUMA-SLACK-SECRET', slackchannel: '#ops' }),
    },
    { id: 2, name: 'On-call PagerDuty', active: 1, config: JSON.stringify({ name: 'On-call PagerDuty', type: 'PagerDuty', pagerdutyIntegrationKey: 'kuma-pd-routing-key', pagerdutyPriority: 'P1' }) },
    { id: 3, name: 'Carrier pigeon', active: 1, config: JSON.stringify({ name: 'Carrier pigeon', type: 'pigeon' }) },
  ],
  monitorList: [
    { id: 10, name: 'Production', type: 'group', active: 1, interval: 60 },
    {
      id: 1,
      name: 'Shop homepage',
      type: 'http',
      url: 'https://shop.example.com/',
      method: 'GET',
      interval: 60,
      retryInterval: 30,
      resendInterval: 10,
      maxretries: 2,
      timeout: 48,
      active: 1,
      upsideDown: false,
      ignoreTls: false,
      maxredirects: 10,
      accepted_statuscodes: ['200-299', '301'],
      expiryNotification: true,
      parent: 10,
      notificationIDList: { '1': true, '2': true, '3': true },
      tags: [{ name: 'env', value: 'prod', color: '#059669' }, { name: 'web', value: '' }],
      headers: JSON.stringify({ Authorization: 'Bearer kuma-secret-token', Accept: 'text/html' }),
      description: 'Customer-facing storefront',
    },
    {
      id: 2,
      name: 'Checkout keyword',
      type: 'keyword',
      url: 'https://shop.example.com/checkout',
      keyword: 'Pay now',
      invertKeyword: false,
      interval: 120,
      maxretries: 0,
      active: 1,
      accepted_statuscodes: ['200-299'],
      notificationIDList: { '1': true },
      authMethod: 'basic',
      basic_auth_user: 'probe',
      basic_auth_pass: 'kuma-basic-password',
    },
    { id: 3, name: 'Postgres primary', type: 'postgres', databaseConnectionString: 'postgres://app:kuma-db-password@db.internal:5433/shop', interval: 60, maxretries: 1, active: 1 },
    { id: 4, name: 'Mail DNS', type: 'dns', hostname: 'example.com', dns_resolve_type: 'MX', dns_resolve_server: '1.1.1.1', interval: 300, maxretries: 0, active: 0 },
    { id: 5, name: 'Edge router', type: 'ping', hostname: '10.0.0.1', interval: 30, maxretries: 3, active: 1 },
    { id: 6, name: 'Game server', type: 'steam', hostname: 'game.example.com', port: 27015, interval: 60, active: 1 },
    { id: 7, name: 'Nightly backup', type: 'push', pushToken: 'abc123', interval: 86400, active: 1 },
  ],
  maintenanceList: [
    { id: 1, title: 'Database upgrade', strategy: 'single', active: 1, dateRange: ['2026-03-01 02:00:00', '2026-03-01 04:00:00'], timezone: 'UTC', monitorList: [{ id: 3 }] },
    { id: 2, title: 'Weekly patching', strategy: 'recurring-weekday', active: 1, weekdays: [0], timeRange: [{ hours: 3, minutes: 0 }, { hours: 4, minutes: 30 }], timezone: 'Europe/London', monitorList: [{ id: 1 }, { id: 2 }] },
  ],
  proxyList: [{ id: 1, protocol: 'http', host: 'proxy.internal', port: 3128 }],
};

describe('Uptime Kuma importer', () => {
  const result = importUptimeKuma(JSON.stringify(kumaBackup), { secretName: 'kuma' });
  const doc = (kind: string, name: string) => result.documents.find((d) => d.kind === kind && d.metadata.name === name) as (typeof result.documents)[number] & { spec: Json };

  it('converts monitors, channels and maintenance into valid documents', () => {
    expect(result.format).toBe('uptime-kuma');
    expect(result.counts).toEqual({ NotificationChannel: 2, Monitor: 7, MaintenanceWindow: 2 });
    for (const d of result.documents) expect([d.kind, d.metadata.name, specProblem(d.kind, { ...d.spec })]).toEqual([d.kind, d.metadata.name, null]);

    expect(doc('NotificationChannel', 'ops-slack')!.spec).toEqual({ name: 'Ops Slack', type: 'slack', enabled: true, config: { webhookUrl: { secretRef: { name: 'kuma', key: 'ops-slack.webhookUrl' } } } });
    expect(doc('NotificationChannel', 'on-call-pagerduty')!.spec).toMatchObject({ type: 'pagerduty', config: { routingKey: { secretRef: { name: 'kuma' } } } });

    const home = doc('Monitor', 'shop-homepage')!;
    expect(home.spec).toMatchObject({
      name: 'Shop homepage',
      type: 'http',
      intervalSeconds: 60,
      timeoutMs: 48_000,
      failureThreshold: 3,
      retryIntervalSeconds: 30,
      renotifyMinutes: 10,
      channels: ['ops-slack', 'on-call-pagerduty'],
      tags: expect.arrayContaining(['env:prod', 'web', 'group:Production', 'source:uptime-kuma']),
      config: {
        url: 'https://shop.example.com/',
        method: 'GET',
        expectedStatus: '200-299,301',
        headers: { Authorization: { secretRef: { name: 'kuma', key: 'shop-homepage.header.Authorization' } }, Accept: 'text/html' },
      },
    });
    expect(home.metadata.annotations?.[IMPORTED_FROM_ANNOTATION]).toBe('uptime-kuma:monitor:1');
    // The certificate expiry notification becomes its own TLS monitor.
    expect(doc('Monitor', 'shop-homepage-certificate')!.spec).toMatchObject({ type: 'tls', config: { host: 'shop.example.com', port: 443 } });
    expect(doc('Monitor', 'checkout-keyword')!.spec.config).toMatchObject({ keyword: 'Pay now', basicAuth: { username: 'probe', password: { secretRef: { name: 'kuma' } } } });
    const db = doc('Monitor', 'postgres-primary')!;
    expect(db.spec).toMatchObject({ type: 'tcp', config: { host: 'db.internal', port: 5433 } });
    expect(db.metadata.annotations?.[TODO_ANNOTATION]).toMatch(/TCP port/);
    expect(doc('Monitor', 'mail-dns')!.spec).toMatchObject({ type: 'dns', enabled: false, config: { hostname: 'example.com', recordType: 'MX', resolver: '1.1.1.1' } });
    expect(doc('Monitor', 'nightly-backup')!.spec).toMatchObject({ type: 'heartbeat', intervalSeconds: 86400 });

    expect(doc('MaintenanceWindow', 'database-upgrade')!.spec).toMatchObject({ strategy: 'once', startsAt: '2026-03-01T02:00:00.000Z', endsAt: '2026-03-01T04:00:00.000Z', monitors: ['postgres-primary'] });
    expect(doc('MaintenanceWindow', 'weekly-patching')!.spec).toMatchObject({ strategy: 'recurring', cron: '0 3 * * 0', durationMinutes: 90, timezone: 'Europe/London', monitors: ['shop-homepage', 'checkout-keyword'] });
  });

  it('keeps credentials out of the YAML and reports what it could not convert', () => {
    for (const secret of ['KUMA-SLACK-SECRET', 'kuma-pd-routing-key', 'kuma-secret-token', 'kuma-basic-password', 'kuma-db-password']) expect(result.yaml).not.toContain(secret);
    expect(Object.fromEntries(result.secrets.map((s) => [s.key, s.value]))).toMatchObject({
      'ops-slack.webhookUrl': 'https://hooks.slack.com/services/T000/B000/KUMA-SLACK-SECRET',
      'on-call-pagerduty.routingKey': 'kuma-pd-routing-key',
      'shop-homepage.header.Authorization': 'Bearer kuma-secret-token',
      'checkout-keyword.password': 'kuma-basic-password',
    });
    expect(result.secrets.every((s) => s.name === 'kuma')).toBe(true);
    const skipped = result.skipped.map((s) => s.message).join('\n');
    expect(skipped).toMatch(/Carrier pigeon.*pigeon/);
    expect(skipped).toMatch(/Game server.*steam/);
    expect(skipped).toMatch(/1 monitor group/);
    expect(skipped).toMatch(/1 proxy/);
    expect(result.todos.some((t) => t.name === 'nightly-backup' && /heartbeat/.test(t.message))).toBe(true);
    expect(result.yaml).toMatch(/^# Imported from Uptime Kuma by Opsvorn\./);
    const reparsed = parseDocuments({ yaml: result.yaml });
    expect(reparsed.errors).toEqual([]);
    expect(reparsed.docs).toHaveLength(result.documents.length);
  });

  it('rejects files that are not Uptime Kuma backups', () => {
    expect(() => importUptimeKuma({ hello: 'world' })).toThrow(/not an Uptime Kuma backup/);
    expect(() => importUptimeKuma('{nope')).toThrow();
  });
});
