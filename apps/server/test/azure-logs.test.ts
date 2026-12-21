// Azure conversion: diagnostic-settings records (resource logs, the Activity Log, Log Analytics
// exports) → logs, spans and changes; Event Grid deliveries; Azure Monitor alert payloads; metric
// names and aggregation.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { azureCategoryLabel, azureMetricName, azureMetricPrefix } from '../src/shared/azure';
import { armDedupKey } from '../src/telemetry/azure/activity';
import { azureAlertEvents, azureSeverity } from '../src/telemetry/azure/alerts';
import { aiSpanId, aiTraceId } from '../src/telemetry/azure/appinsights';
import { splitAzureBody } from '../src/telemetry/azure/body';
import { AZURE_DD_METRIC_OVERRIDES } from '../src/telemetry/azure/dd-names';
import { convertGridEvents, parseGridBody, validationCode } from '../src/telemetry/azure/eventgrid';
import { convertAzureRecords, MAX_AZURE_RECORDS } from '../src/telemetry/azure/records';
import { parseResourceId } from '../src/telemetry/azure/resource-id';
import { azureSample, azureSummary, azureUnit } from '../src/telemetry/azure/samples';

type Obj = Record<string, unknown>;
const fixture = <T = Record<string, Obj>>(name: string) => JSON.parse(readFileSync(new URL(`./fixtures/azure/${name}`, import.meta.url), 'utf8')) as T;
const R = fixture('records.json');
const G = fixture('eventgrid.json');
const A = fixture('alerts.json');
const NOW = Date.parse('2026-12-11T12:00:00Z');
const SUB = '00000000-0000-0000-0000-000000000001';
const RG = `/subscriptions/${SUB}/resourcegroups/rg-prod/providers`;

const convert = (...names: string[]) => convertAzureRecords(names.map((n) => R[n]), NOW);
const oneLog = (name: string) => {
  const batch = convert(name);
  expect(batch.logs.invalid, JSON.stringify(batch.logs.errors)).toBe(0);
  expect(batch.logs.records).toHaveLength(1);
  return batch.logs.records[0]!;
};
const oneSpan = (name: string) => {
  const batch = convert(name);
  expect(batch.spans.records, JSON.stringify(batch.spans.errors)).toHaveLength(1);
  return batch.spans.records[0]!;
};
const grid = (...names: string[]) => convertGridEvents(parseGridBody(names.map((n) => G[n])).events, NOW);

describe('splitAzureBody', () => {
  const rec = (n: number) => ({ time: '2026-12-11T10:00:00Z', category: 'AppServiceConsoleLogs', properties: { ResultDescription: `line ${n}` } });

  it('unwraps the diagnostic-settings envelope', () => {
    const out = splitAzureBody(JSON.stringify({ records: [rec(1), rec(2)] }));
    expect(out.values).toHaveLength(2);
    expect(out.invalid).toBe(0);
  });

  it('accepts concatenated envelopes (the forwarder joins an Event Hub batch)', () => {
    const body = `${JSON.stringify({ records: [rec(1)] })}\n${JSON.stringify({ records: [rec(2), rec(3)] })}${JSON.stringify({ records: [rec(4)] })}`;
    expect(splitAzureBody(body).values).toHaveLength(4);
  });

  it('accepts NDJSON records, arrays of records and arrays of envelopes', () => {
    expect(splitAzureBody([rec(1), rec(2), rec(3)].map((r) => JSON.stringify(r)).join('\n')).values).toHaveLength(3);
    expect(splitAzureBody(JSON.stringify([rec(1), rec(2)])).values).toHaveLength(2);
    expect(splitAzureBody(JSON.stringify([{ records: [rec(1)] }, { records: [rec(2), rec(3)] }])).values).toHaveLength(3);
  });

  it('keeps the valid values of a partly broken body and says where it broke', () => {
    const body = `${JSON.stringify({ records: [rec(1)] })}\n{"records": [ {"broken": }\n${JSON.stringify({ records: [rec(2)] })}`;
    const out = splitAzureBody(body);
    expect(out.values).toHaveLength(2);
    expect(out.invalid).toBe(1);
    expect(out.errors[0]).toMatch(/invalid JSON at byte \d+/);
    // An unterminated string doesn't run on into the next line either.
    const truncated = splitAzureBody(`{"records": [{"properties": {"msg": "cut off\n${JSON.stringify(rec(3))}\n${JSON.stringify(rec(4))}`);
    expect(truncated.values).toHaveLength(2);
    expect(truncated.invalid).toBe(1);
  });

  it('ignores whitespace, commas and a byte-order mark between values', () => {
    expect(splitAzureBody(`\ufeff${JSON.stringify(rec(1))},\r\n ${JSON.stringify(rec(2))}\n\n`).values).toHaveLength(2);
    expect(splitAzureBody('   ').values).toHaveLength(0);
  });
});

describe('resource logs', () => {
  it('App Service HTTP logs read like an access log', () => {
    const log = oneLog('app_service_http');
    expect(log).toMatchObject({
      timestamp: Date.parse('2026-12-11T10:00:00.123Z'),
      status: 'error',
      message: 'GET /api/orders?page=2 503 87ms',
      service: 'shop-api',
      host: 'RD0003FF1A2B3C',
      source: 'azure.web',
    });
    expect(log.tags).toEqual({
      subscription_id: SUB,
      resource_group: 'rg-prod',
      resource_provider: 'microsoft.web',
      resource_type: 'microsoft.web/sites',
      resource_name: 'shop-api',
      category: 'appservicehttplogs',
    });
    expect(log.attributes).toMatchObject({
      http: { method: 'GET', url: 'https://shop-api.azurewebsites.net/api/orders?page=2', status_code: 503, useragent: 'Mozilla/5.0 (X11; Linux x86_64)' },
      network: { client: { ip: '10.0.0.4' }, bytes_read: 512, bytes_written: 1024 },
      duration: 87,
      azure: { category: 'AppServiceHTTPLogs', resource_id: `${RG}/microsoft.web/sites/shop-api` },
    });
    // IIS "-" placeholders are dropped, not kept as values.
    expect(log.attributes).not.toHaveProperty('Cookie');
    expect(log.attributes).not.toHaveProperty('Referer');
  });

  it('App Service console and application logs take their level and message', () => {
    expect(oneLog('app_service_console')).toMatchObject({ status: 'error', message: 'Error: connect ECONNREFUSED 10.0.0.9:5432', host: 'lw1sdlwk000ABC' });
    const app = oneLog('app_service_app');
    expect(app).toMatchObject({ status: 'warn', message: 'Order 7 retried: payment gateway slow', service: 'shop-api' });
    expect(app.attributes).toMatchObject({ logger: { name: 'OrdersController' }, error: { kind: 'System.TimeoutException', stack: 'at Orders.Pay() in Orders.cs:42' } });
  });

  it('Functions logs use the property level over the envelope level', () => {
    const log = oneLog('function_app');
    expect(log).toMatchObject({ status: 'error', service: 'fn-ingest', host: '54108609-638134', message: "Executed 'Functions.Ingest' (Failed, Id=7e3, Duration=312ms)" });
    expect(log.attributes).toMatchObject({ functionName: 'Functions.Ingest', error: { kind: 'System.InvalidOperationException', message: 'Queue message is malformed' } });
  });

  it('AKS audit events summarise the request and keep the audit event', () => {
    const log = oneLog('kube_audit');
    expect(log).toMatchObject({
      timestamp: Date.parse('2026-12-11T10:00:03.500Z'),
      message: 'delete /api/v1/namespaces/shop/pods/checkout-7d9 → 200 (ada@contoso.com)',
      service: 'aks-prod',
      source: 'azure.containerservice',
    });
    expect(log.tags).toMatchObject({ category: 'kube-audit', kube_namespace: 'shop' });
    expect(log.attributes).toMatchObject({
      usr: { name: 'ada@contoso.com' },
      http: { status_code: 200, useragent: 'kubectl/v1.30.2' },
      network: { client: { ip: '203.0.113.7' } },
      audit: { verb: 'delete', objectRef: { resource: 'pods', name: 'checkout-7d9' } },
    });
  });

  it('AKS control-plane logs read the klog level', () => {
    const log = oneLog('kube_apiserver');
    expect(log.status).toBe('error');
    expect(log.message).toBe('E1211 10:00:03.600000       1 status.go:71] apiserver received an error that is not an metav1.Status: context canceled');
    expect(log.attributes).toMatchObject({ kubernetes: { pod_name: 'kube-apiserver-6d8f9c7b5-x2x4q' } });
  });

  it('ContainerLogV2 rows (a Log Analytics export) map container, pod and node', () => {
    const log = oneLog('container_log_v2');
    expect(log).toMatchObject({ status: 'error', message: 'payment failed', service: 'checkout', host: 'aks-nodepool1-12345678-vmss000000', source: 'azure.containerservice' });
    expect(log.tags).toMatchObject({ kube_container_name: 'checkout', kube_namespace: 'shop', pod_name: 'checkout-7d9', resource_name: 'aks-prod' });
    expect(log.attributes).toMatchObject({ log: { order: 42 }, container: { id: '3f1c' } });
    // Log Analytics bookkeeping columns stay out.
    expect(log.attributes).not.toHaveProperty('SourceSystem');
    expect(log.attributes).not.toHaveProperty('Type');
  });

  it('Azure SQL errors and timeouts', () => {
    const err = oneLog('sql_errors');
    expect(err).toMatchObject({ status: 'warn', message: 'Transaction (Process ID 57) was deadlocked on lock resources', service: 'orders', source: 'azure.sql' });
    expect(err.tags).toMatchObject({ resource_parent: 'sql-prod', resource_type: 'microsoft.sql/servers/databases' });
    expect(err.attributes).toMatchObject({ db: { system: 'mssql', name: 'orders' }, error: { kind: 'SQL error 1205' } });
    expect(oneLog('sql_timeouts')).toMatchObject({ status: 'error', message: 'Query timeout in orders' });
  });

  it('Key Vault audit events name the caller and the vault object', () => {
    const log = oneLog('key_vault');
    expect(log).toMatchObject({ status: 'warn', message: 'SecretGet https://kv-prod.vault.azure.net/secrets/db-password → 403 Forbidden', source: 'azure.keyvault', service: 'kv-prod' });
    expect(log.attributes).toMatchObject({
      usr: { id: 'oid-bob', name: 'bob@contoso.com', email: 'bob@contoso.com' },
      network: { client: { ip: '198.51.100.20' } },
      http: { status_code: 403 },
      azure: { identity: { claims: { upn: 'bob@contoso.com', oid: 'oid-bob' } } },
    });
  });

  it('Application Gateway access and WAF logs', () => {
    const access = oneLog('app_gateway_access');
    expect(access).toMatchObject({ timestamp: Date.parse('2026-12-11T10:00:10Z'), status: 'error', message: 'GET /checkout?step=2 502 34ms', host: 'appgw_2', service: 'agw-prod' });
    expect(access.attributes).toMatchObject({ http: { url: 'https://shop.contoso.com/checkout?step=2', status_code: 502 }, network: { client: { ip: '185.42.129.24', port: 45057 } }, duration: 34, ruleName: 'shop-rule' });
    // The record's time field is the timestamp, not an attribute.
    expect(access.attributes).not.toHaveProperty('timeStamp');
    const waf = oneLog('app_gateway_waf');
    expect(waf).toMatchObject({ status: 'warn', message: 'WAF Blocked rule 942100: SQL Injection Attack Detected via libinjection' });
    expect(waf.attributes).toMatchObject({ network: { client: { ip: '185.42.129.24' } }, ruleSetType: 'OWASP_CRS' });
  });

  it('Front Door access logs', () => {
    const log = oneLog('front_door_access');
    expect(log).toMatchObject({ timestamp: Date.parse('2026-12-11T10:00:11.250Z'), status: 'info', message: 'POST https://shop.contoso.com:443/api/cart 201 125ms', service: 'afd-shop', source: 'azure.cdn' });
    expect(log.attributes).toMatchObject({ http: { method: 'POST', status_code: 201 }, network: { client: { ip: '203.0.113.50', port: 52356 } }, duration: 125, pop: 'AMS' });
  });

  it('NSG flow logs become one log per flow tuple, counted per log', () => {
    const batch = convert('nsg_flow');
    const logs = batch.logs.records;
    expect(logs.map((l) => l.message)).toEqual([
      'Denied tcp 192.168.1.4:35370 → 10.0.0.5:23 (DefaultRule_DenyAllInBound)',
      'Allowed tcp 10.0.0.5:44931 → 13.67.143.118:443 (UserRule_AllowHttps)',
      'Allowed udp 10.0.0.6:5353 → 10.0.0.7:53 (UserRule_AllowHttps)',
    ]);
    expect(logs[0]!.timestamp).toBe(1796983204000);
    expect(logs[2]!.timestamp).toBe(1796983205000);
    expect(logs[0]!.attributes).toMatchObject({ network: { direction: 'inbound', decision: 'deny', destination: { port: 23 } } });
    expect(logs[1]!.attributes).toMatchObject({ network: { direction: 'outbound', decision: 'allow', packets_sent: 1, bytes_written: 66, bytes_read: 66 } });
    expect([...batch.categories]).toEqual([['networksecuritygroupflowevent', { label: 'NSG flow logs', count: 3 }]]);
  });

  it('records without a handler keep a generic message and every property', () => {
    const log = convertAzureRecords(
      [{ time: '2026-12-11T10:00:00Z', resourceId: `${RG}/Microsoft.Batch/batchAccounts/b1`, category: 'ServiceLog', operationName: 'PoolResizeComplete', resultType: 'Failed', properties: { poolId: 'p1', nodes: 3 } }],
      NOW,
    ).logs.records[0]!;
    expect(log).toMatchObject({ status: 'error', message: 'PoolResizeComplete Failed', service: 'b1', source: 'azure.batch' });
    expect(log.attributes).toMatchObject({ poolId: 'p1', nodes: 3 });
  });

  it('plain strings, non-objects and over-long batches', () => {
    const batch = convertAzureRecords(['a raw line', 42, null], NOW);
    expect(batch.logs.records.map((l) => l.message)).toEqual(['a raw line']);
    expect(batch.logs.invalid).toBe(2);
    const many = convertAzureRecords(Array.from({ length: MAX_AZURE_RECORDS + 5 }, () => 'x'), NOW);
    expect(many.logs.records).toHaveLength(MAX_AZURE_RECORDS);
    expect(many.logs.invalid).toBe(5);
    expect(many.logs.errors.join(' ')).toMatch(/only the first 20000 records/);
  });

  it('counts records per category with readable labels', () => {
    const batch = convert('app_service_http', 'app_service_http', 'key_vault', 'activity_write', 'container_log_v2', 'app_requests');
    expect(Object.fromEntries(batch.categories)).toEqual({
      appservicehttplogs: { label: 'App Service HTTP logs', count: 2 },
      auditevent: { label: 'Key Vault audit', count: 1 },
      administrative: { label: 'Activity Log: administrative', count: 1 },
      containerlogv2: { label: 'AKS container logs', count: 1 },
      apprequests: { label: 'App Insights requests', count: 1 },
    });
    expect(azureCategoryLabel('kube-audit')).toBe('AKS audit');
    expect(azureCategoryLabel('SomethingNew')).toBe('SomethingNew');
  });
});

describe('Activity Log', () => {
  it('a successful write is a log and a change event', () => {
    const batch = convert('activity_write');
    expect(batch.logs.records[0]).toMatchObject({
      status: 'info',
      message: 'Microsoft.Web/sites/config/write on shop-api: Success by ada@contoso.com',
      source: 'azure.activity_log',
      service: 'shop-api',
    });
    expect(batch.logs.records[0]!.tags).toMatchObject({ event_category: 'administrative' });
    expect(batch.logs.records[0]!.attributes).toMatchObject({ usr: { name: 'ada@contoso.com', id: 'oid-ada' }, network: { client: { ip: '1.2.3.4' } } });
    expect(batch.changes).toHaveLength(1);
    expect(batch.changes[0]).toMatchObject({
      timestamp: Date.parse('2026-12-11T10:00:01Z'),
      kind: 'config',
      title: 'Microsoft.Web/sites/config/write on shop-api',
      service: 'shop-api',
      source: 'azure',
      author: 'ada@contoso.com',
      alertType: 'info',
      url: `https://portal.azure.com/#resource${RG.replace('/providers', '')}/providers/microsoft.web/sites/shop-api`,
      dedupKey: armDedupKey('b7a1c3e5-0000-4000-8000-000000000001', 'microsoft.web/sites/config/write', `${RG}/microsoft.web/sites/shop-api`),
    });
    expect(batch.changes[0]!.text).toContain('Caller: ada@contoso.com');
  });

  it('started, failed and read-like operations are logs only', () => {
    const batch = convert('activity_write_started', 'activity_failed', 'activity_list_keys');
    expect(batch.logs.records.map((l) => l.status)).toEqual(['info', 'error', 'info']);
    expect(batch.changes).toEqual([]);
  });

  it('deletes warn, deployments succeed', () => {
    const batch = convert('activity_delete', 'activity_deploy');
    expect(batch.changes.map((c) => [c.kind, c.alertType, c.url === null])).toEqual([
      ['infrastructure', 'warning', true],
      ['deployment', 'success', false],
    ]);
    expect(batch.changes[1]!.author).toBe('github-actions-sp');
  });

  it('Service Health incidents become alert changes with decoded text, one per communication', () => {
    const batch = convert('service_health', 'service_health_resolved');
    expect(batch.logs.records[0]).toMatchObject({ status: 'error', message: 'Azure incident: Virtual Machines - Australia East (Active)' });
    const [active, resolved] = batch.changes;
    expect(active).toMatchObject({
      kind: 'alert',
      alertType: 'error',
      author: 'Azure Service Health',
      dedupKey: 'servicehealth:0NIH-U2O:11000052526:0.1.1',
      url: 'https://app.azure.com/h/0NIH-U2O/000001',
    });
    expect(active!.text).toContain('customers may see "deallocated" VMs.\nNext update in 60 minutes.');
    expect(active!.tags).toMatchObject({ azure_service: 'virtual machines', tracking_id: '0nih-u2o', stage: 'active' });
    expect(resolved).toMatchObject({ alertType: 'success', dedupKey: 'servicehealth:0NIH-U2O:11000052999:0.1.1' });
  });

  it('Resource Health events become alert changes on the resource', () => {
    const batch = convert('resource_health');
    expect(batch.logs.records[0]!.message).toMatch(/^vm-web-1 is unavailable: We are sorry/);
    expect(batch.changes[0]).toMatchObject({ kind: 'alert', service: 'vm-web-1' });
    expect(batch.changes[0]!.text).toContain('Health: Unavailable (was Available)');
  });
});

describe('Application Insights', () => {
  it('a request row is a server span with W3C ids kept', () => {
    const span = oneSpan('app_requests');
    expect(span).toMatchObject({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      parentSpanId: null,
      service: 'shop-api',
      name: 'GET /api/orders/{id}',
      kind: 'server',
      startUs: 1796983206123456,
      durationUs: 12500,
      status: 'error',
      statusMessage: 'Result code 500',
      host: 'RD0003FF1A2B3C',
      version: '1.4.2',
    });
    expect(span.attributes).toMatchObject({
      'http.method': 'GET',
      'http.url': 'https://shop-api.azurewebsites.net/api/orders/7',
      'http.status_code': 500,
      'network.client.ip': '203.0.113.7',
      'appinsights.item_count': 4,
      tenant: 'acme',
      'cart.items': 3,
    });
  });

  it('dependencies are children of the request, typed by DependencyType', () => {
    const batch = convert('app_requests', 'app_dependencies_sql', 'app_dependencies_http', 'app_dependencies_queue');
    const [root, sql, http, queue] = batch.spans.records;
    expect(new Set(batch.spans.records.map((s) => s.traceId))).toEqual(new Set([root!.traceId]));
    for (const child of [sql, http, queue]) expect(child!.parentSpanId).toBe(root!.spanId);
    expect(sql).toMatchObject({ kind: 'client', status: 'unset', durationUs: 4250 });
    expect(sql!.attributes).toMatchObject({ 'db.system': 'mssql', 'db.name': 'orders', 'db.statement': 'SELECT * FROM orders WHERE id = @id', 'peer.service': 'sql-prod.database.windows.net' });
    expect(http).toMatchObject({ kind: 'client', status: 'error', statusMessage: 'Result code 503' });
    expect(http!.attributes).toMatchObject({ 'http.method': 'POST', 'http.url': 'https://payments.contoso.com/v1/charges', 'http.status_code': 503, 'peer.service': 'payments.contoso.com' });
    expect(queue).toMatchObject({ kind: 'producer' });
    expect(queue!.attributes).toMatchObject({ 'messaging.system': 'servicebus', 'messaging.destination.name': 'orders', 'peer.service': 'sb-shop.servicebus.windows.net' });
  });

  it('legacy hierarchical ids are hashed consistently so parentage survives', () => {
    const [req, dep] = convert('app_requests_legacy', 'app_dependencies_legacy').spans.records;
    expect(req!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(req!.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(req!.parentSpanId).toBeNull();
    expect(dep!.traceId).toBe(req!.traceId);
    expect(dep!.parentSpanId).toBe(req!.spanId);
    expect(aiTraceId('Ab3xY9mQ+1k=')).toBe(req!.traceId);
    expect(aiSpanId('|Ab3xY9mQ+1k=.1.')).toBe(req!.spanId);
  });

  it('"|trace.span." request ids are unwrapped', () => {
    expect(oneSpan('app_requests_pipe_w3c')).toMatchObject({ traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', parentSpanId: '00f067aa0ba902b7' });
    expect(aiTraceId('00000000000000000000000000000000')).toBe('00000000000000000000000000000001');
    expect(aiSpanId(null)).toBeNull();
  });

  it('traces, exceptions and events are logs correlated with the span', () => {
    const [trace, exception, event] = convert('app_traces', 'app_exceptions', 'app_events').logs.records;
    for (const log of [trace, exception, event]) {
      expect(log).toMatchObject({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', source: 'azure.appinsights' });
    }
    expect(trace).toMatchObject({ status: 'warn', message: 'loading order 7', service: 'shop-api', host: 'RD0003FF1A2B3C' });
    expect(exception).toMatchObject({ status: 'error', message: 'System.InvalidOperationException: Payment declined' });
    expect(exception!.attributes).toMatchObject({ error: { kind: 'System.InvalidOperationException', message: 'Payment declined', stack: expect.stringContaining('at Orders.Pay in Orders.cs:42') } });
    expect(event).toMatchObject({ status: 'info', message: 'Event: CheckoutStarted', service: 'shop-web' });
    expect(event!.attributes).toMatchObject({ plan: 'pro' });
  });

  it('rows with their columns under properties (diagnostic settings) map the same way', () => {
    const { resourceId, Type, time, ...columns } = R.app_traces as Obj;
    const log = convertAzureRecords([{ time, resourceId, category: Type, properties: columns }], NOW).logs.records[0]!;
    expect(log).toMatchObject({ message: 'loading order 7', status: 'warn', traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' });
  });

  it('rows without ids are rejected with a reason', () => {
    const batch = convertAzureRecords([{ ...(R.app_requests as Obj), OperationId: '', Id: '' }], NOW);
    expect(batch.spans.records).toEqual([]);
    expect(batch.spans.invalid).toBe(1);
    expect(batch.spans.errors[0]).toMatch(/AppRequests row without OperationId\/Id/);
  });
});

describe('Event Grid', () => {
  it('parses Event Grid and CloudEvents schemas', () => {
    const parsed = parseGridBody([G.write_success, G.cloudevent_write, { nope: 1 }]);
    expect(parsed.events.map((e) => [e.schema, e.type])).toEqual([
      ['eventgrid', 'Microsoft.Resources.ResourceWriteSuccess'],
      ['cloudevents', 'Microsoft.Resources.ResourceWriteSuccess'],
    ]);
    expect(parsed.events[0]!.time).toBe(Date.parse('2026-12-11T10:00:01.2Z'));
    expect(parsed.invalid).toBe(1);
    expect(parsed.errors[0]).toMatch(/without id or eventType/);
    expect(parseGridBody(G.write_success).events).toHaveLength(1);
  });

  it('parses binary-mode CloudEvents and base64 data', () => {
    const binary = parseGridBody(G.cloudevent_write.data, { 'ce-specversion': '1.0', 'ce-id': 'b-1', 'ce-type': 'Microsoft.Resources.ResourceWriteSuccess', 'ce-source': '/subscriptions/x', 'ce-time': '2026-12-11T10:00:12Z' });
    expect(binary.events).toEqual([expect.objectContaining({ id: 'b-1', schema: 'cloudevents', time: Date.parse('2026-12-11T10:00:12Z'), data: expect.objectContaining({ correlationId: 'ce-corr-1' }) })]);
    const { data, ...rest } = G.cloudevent_write as Obj;
    const b64 = parseGridBody([{ ...rest, data_base64: Buffer.from(JSON.stringify(data)).toString('base64') }]);
    expect(b64.events[0]!.data).toMatchObject({ correlationId: 'ce-corr-1' });
  });

  it('finds the subscription validation code', () => {
    expect(validationCode(parseGridBody([G.validation]).events)).toBe('512d38b6-c7b8-40c8-89fe-f46f9e9622b6');
    expect(validationCode(parseGridBody([G.write_success]).events)).toBeNull();
    expect(convertGridEvents(parseGridBody([G.validation]).events, NOW).logs.records).toEqual([]);
  });

  it('a ResourceWriteSuccess shares its dedup key with the Activity Log record of the operation', () => {
    const fromGrid = grid('write_success');
    const fromLog = convert('activity_write');
    expect(fromGrid.changes).toHaveLength(1);
    expect(fromGrid.changes[0]).toMatchObject({ kind: 'config', author: 'ada@contoso.com', service: 'shop-api', source: 'azure' });
    expect(fromGrid.changes[0]!.dedupKey).toBe(fromLog.changes[0]!.dedupKey);
    expect(fromGrid.logs.records[0]).toMatchObject({ source: 'azure.eventgrid', message: 'Microsoft.Web/sites/config/write on shop-api: Success by ada@contoso.com' });
    expect(fromGrid.logs.records[0]!.tags).toMatchObject({ event_type: 'microsoft.resources.resourcewritesuccess' });
  });

  it('failures and read-like actions are logs only; deletes and other actions are changes', () => {
    const out = grid('write_failure', 'action_list_keys', 'delete_success', 'action_restart', 'cloudevent_write');
    expect(out.logs.records.map((l) => l.status)).toEqual(['error', 'info', 'info', 'info', 'info']);
    expect(out.changes.map((c) => [c.kind, c.alertType, c.service])).toEqual([
      ['infrastructure', 'warning', 'vm-old'],
      ['infrastructure', 'info', 'vm-web-1'],
      ['config', 'info', 'allow-https'],
    ]);
    expect(out.changes[0]!.url).toBeNull();
    expect(out.changes[2]!.author).toBe('ops@contoso.com');
  });

  it('App Service slot swaps and setting changes', () => {
    const out = grid('slot_swap_completed', 'app_updated_settings');
    expect(out.changes.map((c) => [c.kind, c.alertType, c.title])).toEqual([
      ['deployment', 'success', 'Slot swap on shop-api: staging → production'],
      ['config', 'info', 'App settings changed on shop-api'],
    ]);
    expect(out.changes[0]!.tags).toMatchObject({ source_slot: 'staging', target_slot: 'production' });
    expect(out.changes[0]!.dedupKey).toBe('eventgrid:eg-6');
  });

  it('image pushes are deployments of the repository at the tag', () => {
    const out = grid('image_pushed');
    expect(out.logs.records[0]!.message).toBe('Image Pushed: acrshop.azurecr.io/shop/checkout:1.4.2');
    expect(out.changes[0]).toMatchObject({ kind: 'deployment', title: 'Image pushed: shop/checkout:1.4.2', service: 'checkout', version: '1.4.2' });
    expect(out.changes[0]!.tags).toMatchObject({ image_repository: 'shop/checkout', image_tag: '1.4.2' });
  });

  it('AKS node pool upgrades and end of support', () => {
    const out = grid('node_pool_rolling_succeeded', 'cluster_support_ending');
    expect(out.changes.map((c) => [c.kind, c.alertType, c.title])).toEqual([
      ['infrastructure', 'success', 'Node pool nodepool1 rolling upgrade succeeded on aks-prod'],
      ['alert', 'warning', 'Kubernetes 1.28.5 support ending on aks-prod'],
    ]);
    expect(out.changes[0]!.tags).toMatchObject({ node_pool: 'nodepool1', kube_cluster_name: 'aks-prod' });
  });

  it('other event types are logs, counted per type', () => {
    const out = grid('blob_created', 'blob_created', 'image_pushed');
    expect(out.changes).toHaveLength(1);
    expect(out.logs.records[0]).toMatchObject({ status: 'info', service: 'stshop', message: 'Microsoft.Storage.BlobCreated /blobServices/default/containers/exports/blobs/orders.csv' });
    expect(Object.fromEntries(out.types)).toEqual({ 'Microsoft.Storage.BlobCreated': 2, 'Microsoft.ContainerRegistry.ImagePushed': 1 });
  });
});

describe('Azure Monitor alerts', () => {
  it('maps the common alert schema severities', () => {
    expect(['Sev0', 'Sev1', 'Sev2', 'Sev3', 'Sev4'].map((s) => azureSeverity(s))).toEqual(['critical', 'high', 'warning', 'info', 'info']);
    expect(azureSeverity('2')).toBe('warning');
    expect(azureSeverity(undefined)).toBe('critical');
  });

  it('a metric alert fires and resolves on the alert id', () => {
    const fired = azureAlertEvents(A.metric);
    expect(fired.schema).toBe('common');
    const [e] = fired.events;
    expect(e).toMatchObject({ action: 'trigger', severity: 'info', summary: 'WCUS-R2-Gen2 on wcus-r2-gen2' });
    expect(e!.dedupKey).toBe('/subscriptions/11111111-2222-3333-4444-555555555555/providers/microsoft.alertsmanagement/alerts/aaaa0a0a-bb1b-cc2c-dd3d-eeeeee4e4e4e');
    expect(e!.details).toContain('Average Percentage CPU (Microsoft.Compute/virtualMachines) = 31.111, threshold > 25 over PT5M [ResourceId=abc]');
    expect(e!.details).toContain('Key1: Value1');
    const resolved = azureAlertEvents(A.resolved).events[0]!;
    expect(resolved).toMatchObject({ action: 'resolve', dedupKey: e!.dedupKey });
  });

  it('severity and condition text of other metric alerts', () => {
    const sev0 = azureAlertEvents(A.metricSev0).events[0]!;
    expect(sev0).toMatchObject({ severity: 'critical', summary: 'disk-full on vm-db-1' });
    expect(sev0.details).toContain('Maximum OS Disk Used Percent = 97.5, threshold ≥ 95 over PT15M');
    const dynamic = azureAlertEvents(A.metricSev2Dynamic).events[0]!;
    expect(dynamic).toMatchObject({ severity: 'warning', summary: 'latency-anomaly on shop-api' });
    expect(dynamic.details).toContain('Average HttpResponseTime = 1.42 (dynamic, medium sensitivity) over PT5M');
  });

  it('log search, activity log, Service Health, Resource Health and Prometheus alerts', () => {
    const log = azureAlertEvents(A.logv2).events[0]!;
    expect(log.severity).toBe('high');
    expect(log.details).toContain('Query: Heartbeat');
    expect(log.details).toContain('Search results: https://portal.azure.com#@x/blade/logs');

    const admin = azureAlertEvents(A.activityAdmin).events[0]!;
    expect(admin.summary).toBe('vm-restart: Microsoft.Compute/virtualMachines/restart/action on vm1 (Succeeded)');
    expect(admin.details).toContain('Caller: ops@contoso.com');

    const health = azureAlertEvents(A.serviceHealth).events[0]!;
    expect(health).toMatchObject({ action: 'trigger', severity: 'high', dedupKey: 'azure:servicehealth:ABC1-DEF', summary: 'Azure incident: Storage degraded' });
    expect(health.details).toContain('Summary: Impact.');

    const resource = azureAlertEvents(A.resourceHealth).events[0]!;
    expect(resource).toMatchObject({ severity: 'high', summary: 'wcus-r2-gen2 is unavailable: Stopping' });
    expect(resource.dedupKey).toBe('azure:resourcehealth:/subscriptions/11111111-2222-3333-4444-555555555555/resourcegroups/pipelinealertrg/providers/microsoft.compute/virtualmachines/wcus-r2-gen2');

    const prom = azureAlertEvents(A.prometheus).events[0]!;
    expect(prom).toMatchObject({ severity: 'warning', summary: 'SQLDown on wcus-r2-gen2: alert on SQL availability' });
    expect(prom.details).toContain('Labels: cluster=c1');
  });

  it('legacy (non-common) schemas', () => {
    const metric = azureAlertEvents(A.legacyMetric);
    expect(metric.schema).toBe('metric');
    expect(metric.events[0]).toMatchObject({
      action: 'trigger',
      summary: 'test-metricAlertRule on test-storageAccount',
      dedupKey: 'azure:metricalert:/subscriptions/s/resourcegroups/test-rg/providers/microsoft.insights/metricalerts/test-metricalertrule:/subscriptions/s/resourcegroups/test-rg/providers/microsoft.storage/storageaccounts/test-storageaccount',
    });

    const activity = azureAlertEvents(A.legacyActivity);
    expect(activity.schema).toBe('activity_log');
    expect(activity.events[0]).toMatchObject({ action: 'resolve', dedupKey: 'azure:servicehealth:ABC1-DEF' });

    const search = azureAlertEvents(A.logv1);
    expect(search.schema).toBe('log_search');
    expect(search.events[0]).toMatchObject({ dedupKey: 'azure:logalert:s:test-logalertrule-v1', summary: 'test-logAlertRule-v1 on ws' });
    expect(search.events[0]!.details).toContain('Results: 1, threshold > 0');

    const budget = azureAlertEvents(A.budget);
    expect(budget.schema).toBe('budget');
    expect(budget.events[0]).toMatchObject({ severity: 'warning', dedupKey: 'azure:budget:s:test-budgetname:8000.0', summary: 'Budget test-budgetName (test-RG): 1111.32 USD spent of 10000 USD' });
  });

  it('rejects payloads it does not know', () => {
    expect(() => azureAlertEvents({ foo: 1 })).toThrow(/Not an Azure Monitor alert payload: enable the common alert schema/);
    expect(() => azureAlertEvents('text')).toThrow(/Expected a JSON object from an Azure Monitor action group/);
  });
});

describe('metrics', () => {
  it('names every Datadog Azure metric the same way Datadog does', () => {
    const rows = fixture<Array<[string, string, string]>>('dd-metric-names.json');
    expect(rows.length).toBeGreaterThan(800);
    const wrong = rows.filter(([type, rest, dd]) => azureMetricName(type, rest, null, AZURE_DD_METRIC_OVERRIDES) !== dd);
    expect(wrong).toEqual([]);
  });

  it('prefixes resource types, with Datadog’s exceptions', () => {
    expect(azureMetricPrefix('Microsoft.Sql/servers/databases')).toBe('azure.sql_servers_databases');
    expect(azureMetricPrefix('microsoft.compute/virtualmachines')).toBe('azure.vm');
    expect(azureMetricPrefix('microsoft.web/sites')).toBe('azure.app_services');
    expect(azureMetricPrefix('microsoft.web/sites', 'functionapp,linux')).toBe('azure.functions');
    expect(azureMetricName('microsoft.web/sites', 'FunctionExecutionCount', 'functionapp')).toBe('azure.functions.function_execution_count');
    expect(azureMetricName('microsoft.compute/virtualmachines', 'Percentage CPU')).toBe('azure.vm.percentage_cpu');
  });

  it('summarises a grain by its primary aggregation', () => {
    // Averaged metrics keep Azure's sample count so averages weight correctly.
    expect(azureSummary({ average: 40, minimum: 10, maximum: 90, total: 120, count: 3 })).toEqual({ count: 3, sum: 120, min: 10, max: 90 });
    expect(azureSummary({ average: 40, minimum: 10, maximum: 90 })).toEqual({ count: 1, sum: 40, min: 10, max: 90 });
    // Total and Count metrics are one observation of the grain's value.
    expect(azureSummary({ total: 1200, count: 60, average: 20 }, 'Total')).toEqual({ count: 1, sum: 1200, min: 1200, max: 1200 });
    expect(azureSummary({ average: 20, count: 60 }, 'total')).toEqual({ count: 1, sum: 1200, min: 1200, max: 1200 });
    expect(azureSummary({ count: 7 }, 'Count')).toEqual({ count: 1, sum: 7, min: 7, max: 7 });
    expect(azureSummary({})).toBeNull();
    expect(azureSummary({ total: null, count: null }, 'Total')).toBeNull();
  });

  it('builds samples with units and Datadog names', () => {
    const ref = parseResourceId(`${RG}/Microsoft.Compute/virtualMachines/vm-web-1`)!;
    const sample = azureSample(ref, { name: 'Percentage CPU', unit: 'Percent', primary: 'Average' }, { timestamp: 1796983200000, average: 31, minimum: 12, maximum: 64, count: 4, total: 124 }, { resource_name: 'vm-web-1' }, 'vm-web-1');
    expect(sample).toMatchObject({ name: 'azure.vm.percentage_cpu', kind: 'distribution', value: 31, unit: 'percent', host: 'vm-web-1', summary: { count: 4, sum: 124, min: 12, max: 64 } });
    expect(azureSample(ref, { name: 'Percentage CPU' }, { timestamp: 0 }, {}, null)).toBeNull();
    expect([azureUnit('Bytes'), azureUnit('CountPerSecond'), azureUnit('Percent'), azureUnit('Count'), azureUnit('NewUnit'), azureUnit(3)]).toEqual(['byte', 'count/second', 'percent', null, null, null]);
  });
});
