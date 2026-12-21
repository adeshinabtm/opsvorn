// Google Cloud conversion: LogEntry → log (per monitored resource), audit logs → changes,
// Pub/Sub push parsing, Cloud Build / Cloud Deploy / Monitoring notifications, the Monitoring
// and Error Reporting webhook payloads, and OIDC push-token verification.
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { gcpAlertEvents } from '../src/telemetry/gcp/alerts';
import { signJwt } from '../src/telemetry/gcp/auth';
import { deployRef, gcpEventsBatch } from '../src/telemetry/gcp/events';
import { convertLogEntry, durationMs, gcpSeverity, gcpSpanId, gcpTime, gcpTraceId, imageVersion, parseLogName } from '../src/telemetry/gcp/logentry';
import { bearerJwt, gcpPushSettings, GoogleKeys, JwksUnavailableError, OidcError, verifyPushToken } from '../src/telemetry/gcp/oidc';
import { gcpLogsBatch, parsePush, type PubSubMessage } from '../src/telemetry/gcp/pubsub';

type Obj = Record<string, unknown>;
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/gcp/${name}`, import.meta.url), 'utf8')) as Record<string, Obj>;
const E = fixture('log-entries.json');
const N = fixture('notifications.json');
const NOW = Date.parse('2026-12-11T12:00:00Z');

const convert = (name: string) => convertLogEntry(E[name]!, { now: NOW });
const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64');
const wrapper = (data: unknown, extra: Obj = {}) => ({
  message: { data: data === null ? undefined : b64(data), messageId: '1001', publishTime: '2026-12-11T10:30:00.5Z', ...extra },
  subscription: 'projects/my-proj/subscriptions/vigil-logs',
});
const push = (body: unknown, headers: Record<string, string> = {}) => parsePush(JSON.stringify(body), body, headers);
const message = (m: Partial<PubSubMessage>): PubSubMessage => ({
  data: null,
  attributes: {},
  messageId: '7',
  publishTime: NOW,
  orderingKey: null,
  subscription: null,
  deliveryAttempt: null,
  ...m,
});
const events = (...messages: Array<Partial<PubSubMessage>>) => gcpEventsBatch({ messages: messages.map(message), wrapped: true, invalid: 0, errors: [] }, NOW);

describe('LogEntry fields', () => {
  it('maps LogSeverity names and numbers', () => {
    expect(['DEFAULT', 'DEBUG', 'INFO', 'NOTICE', 'WARNING', 'ERROR', 'CRITICAL', 'ALERT', 'EMERGENCY', 'notice', 'bogus'].map(gcpSeverity)).toEqual([
      null,
      'debug',
      'info',
      'info',
      'warn',
      'error',
      'critical',
      'critical',
      'critical',
      'info',
      null,
    ]);
    expect([0, 100, 200, 300, 400, 500, 600, 800, '400'].map(gcpSeverity)).toEqual([null, 'debug', 'info', 'info', 'warn', 'error', 'critical', 'critical', 'warn']);
  });

  it('reads trace and span ids, including decimal X-Cloud-Trace-Context span ids', () => {
    expect(gcpTraceId('projects/my-proj/traces/4BF92F3577B34DA6A3CE929D0E0E4736')).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(gcpTraceId('4bf92f3577b34da6a3ce929d0e0e4736')).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(gcpTraceId('projects/my-proj/traces/not-hex')).toBeNull();
    expect(gcpSpanId('a3ce929d0e0e4736')).toBe('a3ce929d0e0e4736');
    // 16 digits are hex, other all-digit ids decimal.
    expect(gcpSpanId('1234567890123456')).toBe('1234567890123456');
    expect(gcpSpanId('12345678901234567')).toBe(BigInt('12345678901234567').toString(16).padStart(16, '0'));
    expect(gcpSpanId('0')).toBeNull();
  });

  it('parses durations, timestamps, log names and image versions', () => {
    expect(durationMs('0.250s')).toBe(250);
    expect(durationMs('2s')).toBe(2000);
    expect(durationMs({ seconds: 1, nanos: 500_000_000 })).toBe(1500);
    expect(durationMs('250ms')).toBeNull();
    expect(gcpTime('2026-12-11T09:59:58.123456789Z')).toBe(Date.parse('2026-12-11T09:59:58.123Z'));
    expect(gcpTime({ seconds: 1765447200, nanos: 999_999_999 })).toBe(1765447200999);
    expect(parseLogName('projects/my-proj/logs/cloudaudit.googleapis.com%2Factivity')).toEqual({ parent: 'projects/my-proj', project: 'my-proj', logId: 'cloudaudit.googleapis.com/activity' });
    expect(parseLogName('organizations/123/logs/cloudaudit.googleapis.com%2Fpolicy')).toEqual({ parent: 'organizations/123', project: null, logId: 'cloudaudit.googleapis.com/policy' });
    expect(parseLogName('not a log name')).toBeNull();
    expect(imageVersion('us-docker.pkg.dev/my-proj/web/web:1.4.2')).toBe('1.4.2');
    expect(imageVersion('localhost:5000/web')).toBeNull();
    expect(imageVersion('gcr.io/p/web@sha256:0123456789abcdef0123')).toBe('0123456789ab');
  });
});

describe('LogEntry → log per monitored resource', () => {
  it('Cloud Run request log: HTTP attributes, a request line, status from the HTTP code and the trace', () => {
    const { log, change } = convert('cloud_run_request');
    expect(change).toBeNull();
    expect(log).toMatchObject({
      timestamp: Date.parse('2026-12-11T09:59:56Z'),
      status: 'error',
      message: 'POST /api/cart?x=1 503 250ms',
      service: 'web',
      source: 'gcp.cloud_run_revision',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: 'a3ce929d0e0e4736',
      tags: { project_id: 'my-proj', resource_type: 'cloud_run_revision', location: 'us-central1', region: 'us-central1', revision_name: 'web-00012-xyz', version: 'web-00012-xyz', log: 'run.googleapis.com/requests' },
    });
    expect(log.attributes).toMatchObject({
      http: { method: 'POST', url: 'https://web-abc.a.run.app/api/cart?x=1', status_code: 503, useragent: 'curl/8.4', version: 'HTTP/1.1' },
      network: { client: { ip: '198.51.100.9' }, bytes_written: 120 },
      duration: 250,
      gcp: { insertId: 'r1', logName: 'projects/my-proj/logs/run.googleapis.com%2Frequests', trace: 'projects/my-proj/traces/4bf92f3577b34da6a3ce929d0e0e4736' },
    });
  });

  it('Cloud Run structured log: lifted severity, trace, span, labels and stack', () => {
    const { log } = convert('cloud_run_structured');
    expect(log).toMatchObject({
      status: 'error',
      message: 'payment provider timeout',
      service: 'checkout',
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      tags: { team: 'payments', version: 'checkout-00007-abc', region: 'europe-west1' },
    });
    expect(log.attributes).toMatchObject({ orderId: 42, error: { stack: 'Error: timeout\n    at pay (/app/pay.js:10:5)' } });
    expect(log.attributes).not.toHaveProperty('stack_trace');
    expect(log.attributes).not.toHaveProperty(['logging.googleapis.com/trace']);
  });

  it('GKE container: service, version and host from pod labels; decimal span id; noise labels dropped', () => {
    const { log } = convert('gke_container');
    expect(log).toMatchObject({
      status: 'debug',
      message: 'GET /healthz 200',
      service: 'cart',
      host: 'gke-prod-node-1',
      source: 'gcp.k8s_container',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '002bdc545d6b4b87',
      tags: {
        kube_cluster_name: 'prod',
        kube_namespace: 'shop',
        pod_name: 'cart-7d9f-abcde',
        kube_container_name: 'cart',
        location: 'us-central1-a',
        region: 'us-central1',
        version: '2.0.1',
        log: 'stdout',
        'app_kubernetes_io/name': 'cart',
      },
    });
    expect(log.tags).not.toHaveProperty('pod-template-hash');
    expect(log.tags).not.toHaveProperty(['compute.googleapis.com/resource_name']);
    expect(log.attributes).toMatchObject({ userId: 'u-1', gcp: { severity: 'DEFAULT', labels: { 'k8s-pod/pod-template-hash': '7d9f' } } });
  });

  it('GKE events and node (journald) logs', () => {
    const ev = convert('gke_event').log;
    expect(ev).toMatchObject({ status: 'warn', message: 'BackOff: Back-off restarting failed container', source: 'gcp.k8s_pod', tags: { pod_name: 'cart-7d9f-abcde' } });
    expect(ev.attributes).toMatchObject({ reason: 'BackOff', involvedObject: { kind: 'Pod' } });
    const node = convert('gke_node').log;
    expect(node).toMatchObject({ status: 'info', message: 'kubelet started', host: 'gke-prod-node-1', tags: { kube_cluster_name: 'prod', log: 'kubelet' } });
  });

  it('Compute Engine, Cloud Functions, App Engine and Cloud SQL', () => {
    expect(convert('gce_syslog').log).toMatchObject({
      status: 'error',
      message: 'Container called exit(1).',
      host: 'vm-1',
      source: 'gcp.gce_instance',
      tags: { instance_id: '123', zone: 'us-central1-a', region: 'us-central1', log: 'syslog' },
    });
    expect(convert('cloud_function').log).toMatchObject({
      status: 'debug',
      service: 'resize-image',
      tags: { function_name: 'resize-image', location: 'us-central1', region: 'us-central1', execution_id: 'abc123' },
    });
    const gae = convert('app_engine_request').log;
    expect(gae).toMatchObject({ status: 'error', message: 'GET /checkout 500', service: 'default', tags: { version: '20261211t1000' } });
    expect(gae.attributes).toMatchObject({ http: { method: 'GET', status_code: 500 }, duration: 120, network: { client: { ip: '198.51.100.10' } } });
    expect(convert('cloudsql').log).toMatchObject({
      status: 'critical',
      host: 'orders-db',
      source: 'gcp.cloudsql_database',
      tags: { database_id: 'my-proj:orders-db', log: 'cloudsql.googleapis.com/postgres.log' },
    });
  });

  it('load balancer: request line as message, colliding payload keys moved under payload', () => {
    const { log } = convert('load_balancer');
    expect(log).toMatchObject({ status: 'info', message: 'GET / 200 31ms', service: 'shop-backend', tags: { url_map_name: 'shop-map', forwarding_rule_name: 'shop-https' } });
    expect(log.attributes).toMatchObject({ payload: { network: 'edge' }, network: { client: { ip: '198.51.100.11' } }, statusDetails: 'response_sent_by_backend' });
  });

  it('numeric severity, Pub/Sub and unknown resource types keep their labels as tags', () => {
    expect(convert('pubsub_subscription').log).toMatchObject({ status: 'error', service: 'vigil-logs', tags: { subscription_id: 'vigil-logs' } });
    const { log } = convert('unknown_resource');
    expect(log).toMatchObject({ service: null, source: 'gcp.dataflow_step', tags: { job_name: 'etl-nightly', step_id: 's1', region: 'us-east1', project_id: 'my-proj' } });
  });

  it('falls back to the publish time, then now, without a timestamp', () => {
    const entry = { textPayload: 'x', logName: 'projects/p/logs/app', resource: { type: 'global', labels: {} } };
    expect(convertLogEntry(entry, { now: NOW, fallbackTime: 1000 }).log.timestamp).toBe(1000);
    expect(convertLogEntry(entry, { now: NOW }).log.timestamp).toBe(NOW);
  });
});

describe('audit logs → change events', () => {
  it('a Cloud Run deploy is a deployment with the image version, keyed by its operation', () => {
    const first = convert('audit_cloud_run_deploy');
    const last = convert('audit_cloud_run_deploy_last');
    expect(first.log).toMatchObject({
      status: 'info',
      message: 'google.cloud.run.v1.Services.ReplaceService namespaces/my-proj/services/web by dev@example.com',
      tags: { log: 'cloudaudit.googleapis.com/activity' },
      timestamp: Date.parse('2026-12-11T09:59:58.123Z'),
    });
    expect(first.log.attributes).toMatchObject({ usr: { email: 'dev@example.com' }, evt: { name: 'google.cloud.run.v1.Services.ReplaceService', outcome: 'success' } });
    expect(first.change).toMatchObject({
      kind: 'deployment',
      title: 'google.cloud.run.v1.Services.ReplaceService on services/web',
      service: 'web',
      version: '1.4.2',
      author: 'dev@example.com',
      alertType: 'success',
      source: 'gcp',
      dedupKey: 'gcp:op:run.googleapis.com:op-1',
      tags: { method: 'google.cloud.run.v1.Services.ReplaceService', gcp_service: 'run.googleapis.com', project_id: 'my-proj' },
    });
    expect(first.change!.text).toContain('Image: `us-docker.pkg.dev/my-proj/web/web:1.4.2`');
    expect(first.change!.url).toContain('insertId%3D%22audit-1%22');
    // The operation's last entry maps to the same change.
    expect(last.change!.dedupKey).toBe(first.change!.dedupKey);
  });

  it('deletes are warnings; config methods are config changes; system events are infrastructure', () => {
    expect(convert('audit_firewall_delete').change).toMatchObject({
      kind: 'config',
      title: 'v1.compute.firewalls.delete on firewalls/allow-ssh',
      alertType: 'warning',
      author: 'ops@example.com',
      dedupKey: 'gcp:audit:audit-3',
      tags: { firewall_rule_id: '998877' },
    });
    const sys = convert('system_event_preempted');
    expect(sys.change).toMatchObject({ kind: 'infrastructure', title: 'compute.instances.preempted on instances/batch-7', alertType: 'warning', dedupKey: 'gcp:audit:sys-1' });
    // The instance name from the audit log's resourceName, so the log joins the VM's host.
    expect(sys.log.host).toBe('batch-7');
  });

  it('failed and read-only audit entries are logs only', () => {
    const failed = convert('audit_failed');
    expect(failed.change).toBeNull();
    expect(failed.log).toMatchObject({ status: 'error', message: 'storage.buckets.delete projects/_/buckets/prod-backups by intern@example.com failed (7: Permission denied)' });
    expect(failed.log.attributes).toMatchObject({ evt: { outcome: 'failure' } });
    expect(convert('audit_read').change).toBeNull();
  });

  it('skips routine Kubernetes writes and system principals', () => {
    const k8s = (methodName: string, principalEmail: string) =>
      convertLogEntry(
        {
          protoPayload: { '@type': 'type.googleapis.com/google.cloud.audit.AuditLog', methodName, resourceName: 'apps/v1/namespaces/shop/deployments/cart', authenticationInfo: { principalEmail } },
          resource: { type: 'k8s_cluster', labels: { project_id: 'my-proj', location: 'us-central1', cluster_name: 'prod' } },
          logName: 'projects/my-proj/logs/cloudaudit.googleapis.com%2Factivity',
          insertId: 'k8s-1',
          timestamp: '2026-12-11T10:00:00Z',
        },
        { now: NOW },
      ).change;
    expect(k8s('io.k8s.apps.v1.deployments.patch', 'dev@example.com')).toMatchObject({ kind: 'deployment', service: 'cart', dedupKey: 'gcp:audit:k8s-1' });
    expect(k8s('io.k8s.coordination.v1.leases.update', 'dev@example.com')).toBeNull();
    expect(k8s('io.k8s.apps.v1.deployments.patch', 'system:serviceaccount:kube-system:deployment-controller')).toBeNull();
  });
});

describe('Pub/Sub push bodies', () => {
  it('parses the JSON wrapper, arrays of wrappers and snake_case fields', () => {
    const one = push(wrapper('hello', { attributes: { 'logging.googleapis.com/timestamp': '2026-12-11T10:29:00Z' } }));
    expect(one).toMatchObject({ wrapped: true, invalid: 0 });
    expect(one.messages[0]).toMatchObject({
      data: 'hello',
      messageId: '1001',
      publishTime: Date.parse('2026-12-11T10:30:00.5Z'),
      subscription: 'projects/my-proj/subscriptions/vigil-logs',
      attributes: { 'logging.googleapis.com/timestamp': '2026-12-11T10:29:00Z' },
    });
    const two = push([wrapper('a'), { message: { data: b64('b'), message_id: '2', publish_time: '2026-12-11T10:31:00Z' }, subscription: 's' }]);
    expect(two.messages.map((m) => [m.data, m.messageId])).toEqual([
      ['a', '1001'],
      ['b', '2'],
    ]);
    expect(two.messages[1]!.publishTime).toBe(Date.parse('2026-12-11T10:31:00Z'));
  });

  it('rejects data that is not base64', () => {
    const bad = push({ message: { data: '{not base64}', messageId: '1' }, subscription: 's' });
    expect(bad).toMatchObject({ messages: [], invalid: 1, errors: ['message.data is not base64'] });
  });

  it('reads unwrapped deliveries with metadata headers, attributes as plain headers', () => {
    const text = JSON.stringify(E.gce_syslog);
    const body = parsePush(text, JSON.parse(text), {
      'x-goog-pubsub-message-id': '555',
      'x-goog-pubsub-publish-time': '2026-12-11T10:30:00Z',
      'x-goog-pubsub-subscription-name': 'projects/my-proj/subscriptions/unwrapped',
      'content-type': 'application/json',
      'user-agent': 'APIs-Google',
      'x-forwarded-for': '1.2.3.4',
      action: 'Succeed',
    });
    expect(body.wrapped).toBe(false);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]).toMatchObject({ data: text, messageId: '555', subscription: 'projects/my-proj/subscriptions/unwrapped', attributes: { action: 'Succeed' } });
    expect(Object.keys(body.messages[0]!.attributes)).toEqual(['action']);
    // Without the metadata headers, headers are not attributes.
    expect(parsePush('x', undefined, { action: 'Succeed' }).messages[0]!.attributes).toEqual({});
  });
});

describe('POST /gcp/logs batches', () => {
  it('maps LogEntries, NDJSON, entries.write bodies, text and plain JSON', () => {
    const ndjson = `${JSON.stringify(E.gce_syslog)}\n${JSON.stringify(E.cloud_function)}\n`;
    const batch = gcpLogsBatch(
      {
        messages: [
          message({ data: JSON.stringify(E.audit_cloud_run_deploy) }),
          message({ data: ndjson }),
          message({ data: JSON.stringify({ entries: [E.cloudsql, E.gke_container] }) }),
          message({ data: 'plain text line\n' }),
          message({ data: JSON.stringify({ hello: 'world', level: 'warn' }) }),
          message({ data: null }),
        ],
        wrapped: true,
        invalid: 0,
        errors: [],
      },
      NOW,
    );
    expect(batch.logs.records).toHaveLength(7);
    expect(batch.logs.invalid).toBe(1);
    expect(batch.logs.errors).toEqual(['Message without data']);
    expect(batch.changes.map((c) => c.dedupKey)).toEqual(['gcp:op:run.googleapis.com:op-1']);
    expect(Object.fromEntries(batch.kinds)).toEqual({ cloud_run_revision: 1, gce_instance: 1, cloud_function: 1, cloudsql_database: 1, k8s_container: 1, pubsub: 1, json: 1 });
    const text = batch.logs.records[5]!;
    expect(text).toMatchObject({ message: 'plain text line', source: 'gcp', status: 'info', timestamp: NOW });
    const json = batch.logs.records[6]!;
    expect(json).toMatchObject({ source: 'gcp', status: 'warn', attributes: { hello: 'world' } });
    expect(json.tags).not.toHaveProperty('resource_type');
  });
});

describe('POST /gcp/events notifications', () => {
  it('Cloud Deploy rollout success → deployment change and log', () => {
    const batch = events({ attributes: N.cloud_deploy_succeed as Record<string, string> });
    expect(batch.logs.records[0]).toMatchObject({
      status: 'info',
      message: 'Cloud Deploy Rollout rel-42-to-prod-0001: Succeed (target prod)',
      service: 'web-pipe',
      env: 'prod',
      source: 'gcp',
      tags: { event_source: 'clouddeploy', delivery_pipeline: 'web-pipe', release: 'rel-42', target: 'prod', version: 'rel-42' },
    });
    expect(batch.changes).toHaveLength(1);
    expect(batch.changes[0]).toMatchObject({
      kind: 'deployment',
      title: 'Deployed web-pipe rel-42 to prod',
      service: 'web-pipe',
      env: 'prod',
      version: 'rel-42',
      alertType: 'success',
      dedupKey: `clouddeploy:${N.cloud_deploy_succeed!.Resource}:Succeed`,
      url: 'https://console.cloud.google.com/deploy/delivery-pipelines/us-central1/web-pipe/releases/rel-42/rollouts/rel-42-to-prod-0001?project=1201',
    });
    expect(batch.kinds.get('clouddeploy')).toBe(1);
  });

  it('Cloud Deploy start: target from the rollout id, a log but no change', () => {
    const m = message({ attributes: N.cloud_deploy_start as Record<string, string> });
    expect(deployRef(m)).toMatchObject({ action: 'Start', resourceType: 'Rollout', pipeline: 'web-pipe', release: 'rel-42', rollout: 'rel-42-to-prod-0001', target: 'prod' });
    const batch = events(m);
    expect(batch.changes).toEqual([]);
    expect(batch.logs.records[0]!.message).toBe('Cloud Deploy Rollout rel-42-to-prod-0001: Start (target prod)');
  });

  it('a finished Cloud Build is a custom change; a running one only a log', () => {
    const batch = events({ data: JSON.stringify(N.cloud_build), attributes: { buildId: String(N.cloud_build!.id), status: 'FAILURE' } }, { data: JSON.stringify(N.cloud_build_working) });
    expect(batch.logs.records.map((l) => l.message)).toEqual([
      'Cloud Build deploy-web failed: Build step failure: build step 0 "gcr.io/cloud-builders/docker" failed: step exited with non-zero status: 1',
      'Cloud Build deploy-web working',
    ]);
    expect(batch.logs.records[0]).toMatchObject({ status: 'error', service: 'web', timestamp: Date.parse('2026-12-11T09:53:20Z'), tags: { build_status: 'failure', repo: 'web', branch: 'main', version: 'a1b2c3d' } });
    expect(batch.changes).toHaveLength(1);
    expect(batch.changes[0]).toMatchObject({
      kind: 'custom',
      title: 'Cloud Build deploy-web failed (a1b2c3d)',
      service: 'web',
      version: 'a1b2c3d',
      alertType: 'error',
      dedupKey: `cloudbuild:${N.cloud_build!.id}`,
    });
    expect(batch.changes[0]!.text).toContain('**FAILURE** after 3m 15s');
  });

  it('Monitoring incidents → alert change events, open and closed', () => {
    const batch = events({ data: JSON.stringify(N.monitoring_open) }, { data: JSON.stringify(N.monitoring_closed) });
    expect(batch.changes.map((c) => [c.kind, c.title, c.alertType, c.dedupKey, c.timestamp])).toEqual([
      ['alert', 'Triggered: High CPU', 'error', 'monitoring:0.opqiw61fsv7p:open', 1796983200_000],
      ['alert', 'Resolved: High CPU', 'success', 'monitoring:0.opqiw61fsv7p:closed', 1796983800_000],
    ]);
    expect(batch.logs.records.map((l) => l.status)).toEqual(['error', 'info']);
    expect(batch.logs.records[0]!.message).toMatch(/^Incident opened: High CPU — CPU utilization/);

    // A channel's "Test connection" (version "test") is logged, without an alert change event.
    const test = events({ data: JSON.stringify({ ...N.monitoring_open, version: 'test' }) });
    expect(test.changes).toEqual([]);
    expect(test.logs.records[0]).toMatchObject({ status: 'info', tags: { test: 'true' } });
    expect(test.logs.records[0]!.message).toMatch(/^Test notification: High CPU/);
  });

  it('LogEntries, attribute-only messages and empty messages', () => {
    const batch = events({ data: JSON.stringify(E.gce_syslog) }, { attributes: { foo: 'bar' } }, {});
    expect(batch.logs.records.map((l) => l.source)).toEqual(['gcp.gce_instance', 'gcp']);
    expect(batch.logs.records[1]!.message).toBe('Pub/Sub message 7: foo=bar');
    expect(batch.logs.invalid).toBe(1);
    expect(batch.logs.errors[0]).toMatch(/^Message without data or attributes/);
  });
});

describe('Cloud Monitoring and Error Reporting webhooks', () => {
  it('an open 1.2 incident triggers with the policy severity and condition details', () => {
    const { schema, events: [ev] } = gcpAlertEvents(N.monitoring_open);
    expect(schema).toBe('monitoring');
    expect(ev).toMatchObject({
      action: 'trigger',
      dedupKey: 'gcp:incident:0.opqiw61fsv7p',
      summary: 'High CPU: CPU utilization for gke-prod-pool-1-abcd is above the threshold of 0.9 with a value of 0.97.',
      severity: 'high',
      meta: { schema: 'monitoring 1.2', state: 'open', project: 'my-proj', resourceType: 'gce_instance', metricType: 'compute.googleapis.com/instance/cpu/utilization' },
    });
    for (const line of [
      'Policy: High CPU',
      'Condition: VM Instance - CPU utilization [MAX]',
      'Threshold: > 0.9 for 300s',
      'Observed value: 0.97',
      'Resource: gke-prod-pool-1-abcd (VM Instance)',
      'Metric: CPU utilization (compute.googleapis.com/instance/cpu/utilization)',
      'Check the batch jobs on the node.',
      'Playbook: https://wiki.example.com/cpu',
    ])
      expect(ev!.details).toContain(line);
  });

  it('a closed incident resolves the same alert', () => {
    const [ev] = gcpAlertEvents(N.monitoring_closed).events;
    expect(ev).toMatchObject({ action: 'resolve', dedupKey: 'gcp:incident:0.opqiw61fsv7p' });
  });

  it('1.1 payloads and severity from user labels', () => {
    const [legacy] = gcpAlertEvents(N.monitoring_1_1).events;
    expect(legacy).toMatchObject({ action: 'trigger', severity: 'critical', dedupKey: 'gcp:incident:0.legacy11', meta: { schema: 'monitoring 1.1' } });
    const labelled = { ...N.monitoring_1_1, incident: { ...(N.monitoring_1_1!.incident as Obj), severity: 'no severity', policy_user_labels: { severity: 'warning' } } };
    expect(gcpAlertEvents(labelled).events[0]!.severity).toBe('warning');
    const critical = { ...N.monitoring_open, incident: { ...(N.monitoring_open!.incident as Obj), severity: 'Critical' } };
    expect(gcpAlertEvents(critical).events[0]!.severity).toBe('critical');
  });

  it('Error Reporting notifications trigger per error group', () => {
    const { schema, events: [ev] } = gcpAlertEvents(N.error_reporting);
    expect(schema).toBe('error_reporting');
    expect(ev).toMatchObject({
      action: 'trigger',
      severity: 'high',
      summary: 'Error in web: TypeError: x is undefined',
      dedupKey: 'gcp:errorreporting:https://console.cloud.google.com/errors/CNrd9u3?project=my-proj',
    });
    expect(ev!.details).toContain('Request: GET /cart → 500');
    expect(ev!.details).toContain('at render (/app/cart.js:12:5)');
  });

  it('rejects other payloads', () => {
    expect(() => gcpAlertEvents({ hello: 'world' })).toThrow(/Not a Cloud Monitoring or Error Reporting notification/);
    expect(() => gcpAlertEvents([N.monitoring_open])).toThrow(/Expected a JSON object/);
  });
});

describe('Pub/Sub OIDC push tokens', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = (kid: string, key = publicKey) => ({ ...key.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' });
  const AUD = 'https://vigil.example.com/api/v1/gcp/logs';
  const SA = 'vigil-push@my-proj.iam.gserviceaccount.com';
  const settings = { audience: AUD, serviceAccounts: [SA] };
  const t = Math.floor(NOW / 1000);
  const claims = (over: Obj = {}) => ({ iss: 'https://accounts.google.com', aud: AUD, email: SA, email_verified: true, sub: '1234', iat: t - 10, exp: t + 3590, ...over });
  const keysOf = (...kids: string[]) => new GoogleKeys(async () => ({ keys: kids.map((k) => jwk(k)), maxAgeMs: null }), () => NOW);
  const reason = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e: Error) => `${e instanceof OidcError ? 'oidc' : e.constructor.name}: ${e.message}`,
    );

  it('accepts a valid token', async () => {
    const claimsOut = await verifyPushToken(signJwt(claims(), privateKey, 'k1'), settings, keysOf('k1'), NOW);
    expect(claimsOut).toEqual({ email: SA, sub: '1234', aud: [AUD] });
    // Only an audience configured: any service account.
    expect(await reason(verifyPushToken(signJwt(claims({ email: 'x@y.z' }), privateKey, 'k1'), { audience: AUD, serviceAccounts: [] }, keysOf('k1'), NOW))).toBe('ok');
    // Several projects, each with its own push service account.
    const env = { VIGIL_GCP_PUSH_SERVICE_ACCOUNT: ` Other-Push@proj-b.iam.gserviceaccount.com, ${SA},${SA}` };
    const many = gcpPushSettings(env);
    expect(many).toEqual({ audience: null, serviceAccounts: ['other-push@proj-b.iam.gserviceaccount.com', SA] });
    const fromB = claims({ email: 'other-push@proj-b.iam.gserviceaccount.com' });
    expect(await reason(verifyPushToken(signJwt(fromB, privateKey, 'k1'), many, keysOf('k1'), NOW))).toBe('ok');
  });

  it('rejects wrong audience, issuer, expiry, email and signer', async () => {
    const keys = keysOf('k1');
    const check = (c: Obj, kid = 'k1', key = privateKey) => reason(verifyPushToken(signJwt(c, key, kid), settings, keys, NOW));
    expect(await check(claims({ aud: 'https://other.example.com' }))).toBe('oidc: Token audience does not match VIGIL_GCP_PUSH_AUDIENCE');
    expect(await check(claims({ iss: 'https://evil.example.com' }))).toBe('oidc: Unexpected token issuer https://evil.example.com');
    expect(await check(claims({ exp: t - 301 }))).toBe('oidc: Token expired');
    expect(await check(claims({ exp: t - 200 }))).toBe('ok');
    expect(await check(claims({ iat: t + 600 }))).toBe('oidc: Token issued in the future');
    expect(await check(claims({ email: 'someone@my-proj.iam.gserviceaccount.com' }))).toBe('oidc: Token is not for a service account in VIGIL_GCP_PUSH_SERVICE_ACCOUNT');
    expect(await check(claims({ email_verified: false }))).toBe('oidc: Token email is not verified');
    expect(await check(claims(), 'unknown-kid')).toBe('oidc: Token is not signed by a current Google key');
    expect(await check(claims(), 'k1', other.privateKey)).toBe('oidc: Invalid token signature');
    const hs = `${Buffer.from(JSON.stringify({ alg: 'HS256', kid: 'k1' })).toString('base64url')}.${Buffer.from(JSON.stringify(claims())).toString('base64url')}.sig`;
    expect(await reason(verifyPushToken(hs, settings, keys, NOW))).toBe('oidc: Unsupported token algorithm HS256');
    expect(await reason(verifyPushToken('a.b', settings, keys, NOW))).toBe('oidc: Malformed token');
  });

  it('follows key rotation, throttling refetches for unknown key ids', async () => {
    let now = NOW;
    let kids = ['k1'];
    let fetches = 0;
    const keys = new GoogleKeys(
      async () => {
        fetches++;
        return { keys: kids.map((k) => jwk(k)), maxAgeMs: 3_600_000 };
      },
      () => now,
    );
    const token = signJwt(claims(), privateKey, 'k2');
    expect(await reason(verifyPushToken(token, settings, keys, now))).toBe('oidc: Token is not signed by a current Google key');
    kids = ['k1', 'k2'];
    expect(await reason(verifyPushToken(token, settings, keys, now))).toBe('oidc: Token is not signed by a current Google key');
    expect(fetches).toBe(1);
    now += 61_000;
    expect(await reason(verifyPushToken(token, settings, keys, NOW))).toBe('ok');
    expect(fetches).toBe(2);
  });

  it('keeps cached keys when Google is unreachable; fails retryably without any', async () => {
    let now = NOW;
    let up = true;
    const keys = new GoogleKeys(
      async () => {
        if (!up) throw new Error('HTTP 503');
        return { keys: [jwk('k1')], maxAgeMs: 1000 };
      },
      () => now,
    );
    const token = signJwt(claims(), privateKey, 'k1');
    expect(await reason(verifyPushToken(token, settings, keys, NOW))).toBe('ok');
    up = false;
    now += 5000;
    expect(await reason(verifyPushToken(token, settings, keys, NOW))).toBe('ok');
    const empty = new GoogleKeys(async () => {
      throw new Error('HTTP 503');
    });
    const err = await verifyPushToken(token, settings, empty, NOW).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JwksUnavailableError);
    expect((err as Error).message).toBe("Could not fetch Google's signing keys: HTTP 503");
  });

  it('extracts bearer JWTs only', () => {
    expect(bearerJwt('Bearer eyJhbGciOiJSUzI1NiJ9.eyJhIjoxfQ.c2ln')).toBe('eyJhbGciOiJSUzI1NiJ9.eyJhIjoxfQ.c2ln');
    expect(bearerJwt('Bearer vgl_0123456789')).toBeNull();
    expect(bearerJwt(undefined)).toBeNull();
  });
});
