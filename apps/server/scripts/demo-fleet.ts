// The fleet automation demo (/fleet): every collector, SDK and runner that sends data, managed from
// one place. Three OpenTelemetry Collectors on the shop's Kubernetes cluster (two DaemonSet agents
// and a gateway) speak OpAMP to Opsvorn through in-process fake clients; checkout, payments and search
// poll for remote SDK settings; a private runner in Frankfurt heartbeats.
//
// A week of history is replayed through the real fleet code with backdated clocks: the first
// pipeline rollout, the SDK settings, upgrade targets, a hand edit on the gateway (drift) and finally
// "Enable tail sampling", paused at batch 2 of 3 because otel-agent-r8m4t (still on 0.98.0) rejected
// the new exporter and was rolled back. Once Opsvorn listens the fakes keep polling over HTTP every
// 15 s, so the inventory stays live and Restart works from the UI.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { parse as parseYaml } from 'yaml';
import { rows } from '../src/api/helpers';
import { fleetAgents, fleetAlertRules, fleetConfigs, fleetConfigVersions, fleetSignalBuckets, fleetTargets, services as oncallServices } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { createConfig, updateConfig, type ConfigInput } from '../src/fleet/configs';
import { discoverFleet, SIGNAL_BUCKET_MS, SIGNAL_WINDOW_MS, sdkKey } from '../src/fleet/discovery';
import { createRule, evaluateRules, refreshHealth, type RuleInput } from '../src/fleet/health';
import { handleAgentMessage } from '../src/fleet/opamp';
import {
  AgentCapabilities,
  CommandType,
  decodeServerToAgent,
  encodeAgentToServer,
  RemoteConfigStatuses,
  ServerToAgentFlags,
  toKeyValues,
  type AgentConfigFile,
  type AgentDescription,
  type AgentToServer,
  type ComponentHealth,
  type RemoteConfigStatus,
  type ServerToAgent,
} from '../src/fleet/opamp-proto';
import { createRollout, getRolloutRow, tickRollouts } from '../src/fleet/rollouts';
import { pollSdkConfig } from '../src/fleet/sdk-config';
import { setTarget } from '../src/fleet/upgrades';
import { errorMessage } from '../src/lib/util';
import type { FleetValidation } from '../src/shared/fleet';
import { authenticateKey, type IntakePrincipal } from '../src/telemetry/intake/keys';
import { VERSION } from '../src/version';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';
import { CLUSTER, createShop, DAY, ENV, HOUR, MINUTE, REGION, type Service, type Shop } from './demo-shop';

const SECOND = 1000;
/** How often the live fakes poll once Opsvorn listens. */
const BEAT_MS = 15 * SECOND;
/** The fakes only speak at the story's moments; real collectors would have sent heartbeats in between. */
const QUIET_MS = 2 * MINUTE;

const CAPS =
  AgentCapabilities.ReportsStatus |
  AgentCapabilities.AcceptsRemoteConfig |
  AgentCapabilities.ReportsEffectiveConfig |
  AgentCapabilities.AcceptsRestartCommand |
  AgentCapabilities.ReportsHealth |
  AgentCapabilities.ReportsRemoteConfig |
  AgentCapabilities.ReportsHeartbeat;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

interface HttpReply {
  status: number;
  body: Buffer;
}

/** A plain HTTP request. Unlike fetch it accepts every port (the Fetch standard blocks some, 4045 among them). */
function request(url: string, init: { method?: string; headers?: Record<string, string>; body?: Uint8Array | string } = {}): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const headers = { ...init.headers };
    if (init.body !== undefined) headers['content-length'] = String(Buffer.byteLength(init.body));
    const req = http.request(url, { method: init.method ?? 'GET', headers, timeout: 10 * SECOND }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 10 s')));
    req.on('error', reject);
    req.end(init.body);
  });
}

// ------------------------------------------------------------------------------ configurations

/** What the Helm chart installs: OTLP in, the debug exporter out. Opsvorn replaces it. */
const BOOTSTRAP = `# Installed by the opentelemetry-collector Helm chart.
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: \${env:MY_POD_IP}:4317
      http:
        endpoint: \${env:MY_POD_IP}:4318
processors:
  memory_limiter:
    check_interval: 5s
    limit_percentage: 80
    spike_limit_percentage: 25
  batch: {}
exporters:
  debug: {}
extensions:
  health_check:
    endpoint: \${env:MY_POD_IP}:13133
service:
  extensions: [health_check]
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [debug]
    metrics:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [debug]
    logs:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [debug]
`;

/** "Collector pipeline": v1 exports to Opsvorn, v2 compresses and batches more, v3 adds tail sampling. */
function collectorPipeline(v: 1 | 2 | 3): string {
  const batch = v === 1 ? '    send_batch_size: 2048\n    timeout: 5s\n' : '    send_batch_size: 8192\n    send_batch_max_size: 10000\n    timeout: 2s\n';
  return `# Managed by Opsvorn fleet automation: edit it in Opsvorn, not on the collector.
# Agent fields (agent.host) and the variables are filled in per collector.
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318
${
  v === 3
    ? `  otlp/sampling:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4417
`
    : ''
}processors:
  memory_limiter:
    check_interval: 1s
    limit_percentage: 80
    spike_limit_percentage: 20
  resource:
    attributes:
      - key: deployment.environment.name
        value: "{{ env }}"
        action: upsert
      - key: collector.host
        value: "{{ agent.host }}"
        action: upsert
  batch:
${batch}${
    v === 3
      ? `  tail_sampling:
    decision_wait: 10s
    policies:
      - name: errors
        type: status_code
        status_code:
          status_codes: [ERROR]
      - name: slow
        type: latency
        latency:
          threshold_ms: 1000
      - name: baseline
        type: probabilistic
        probabilistic:
          sampling_percentage: 10
`
      : ''
  }exporters:
  otlphttp/opsvorn:
    endpoint: "{{ opsvorn_url }}"
    headers:
      Authorization: "Bearer \${env:OPSVORN_INGEST_KEY}"
${
  v >= 2
    ? `    compression: gzip
    retry_on_failure:
      enabled: true
      max_elapsed_time: 300s
    sending_queue:
      enabled: true
      queue_size: 5000
`
    : ''
}${
    v === 3
      ? `  loadbalancing:
    routing_key: traceID
    protocol:
      otlp:
        tls:
          insecure: true
    resolver:
      k8s:
        service: otel-sampling.observability
        ports: [4417]
        return_hostnames: true
`
      : ''
  }extensions:
  health_check:
    endpoint: 0.0.0.0:13133
service:
  extensions: [health_check]
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, resource${v === 3 ? '' : ', batch'}]
      exporters: [${v === 3 ? 'loadbalancing' : 'otlphttp/opsvorn'}]
${
  v === 3
    ? `    traces/sampling:
      receivers: [otlp/sampling]
      processors: [memory_limiter, tail_sampling, batch]
      exporters: [otlphttp/opsvorn]
`
    : ''
}    metrics:
      receivers: [otlp]
      processors: [memory_limiter, resource, batch]
      exporters: [otlphttp/opsvorn]
    logs:
      receivers: [otlp]
      processors: [memory_limiter, resource, batch]
      exporters: [otlphttp/opsvorn]
`;
}

/** "Storefront SDK settings": v2 samples a quarter of the traces. */
function storefrontSettings(v: 1 | 2): string {
  return `# Remote settings for the storefront's Opsvorn SDKs (checkout, payments, search).
sampling_rate: ${v === 1 ? 1 : 0.25}
log_level: info
toggles:
  capture_sql: true
  capture_headers: false
`;
}

// ------------------------------------------------------------------------------ fake collectors

interface CollectorSpec {
  pod: string;
  node: string;
  /** The Kubernetes workload attribute, e.g. ['k8s.daemonset.name', 'otel-agent']. */
  workload: [string, string];
  version: string;
  /** Offers matching `pattern` fail to load with `error` (an older collector, an unknown key). */
  rejects?: { pattern: RegExp; error: string };
}

const COLLECTORS: CollectorSpec[] = [
  { pod: 'otel-agent-5xk2q', node: 'k8s-node-a1', workload: ['k8s.daemonset.name', 'otel-agent'], version: '0.128.0' },
  {
    pod: 'otel-agent-r8m4t',
    node: 'k8s-node-b2',
    workload: ['k8s.daemonset.name', 'otel-agent'],
    version: '0.98.0',
    rejects: {
      pattern: /return_hostnames/,
      error: `error decoding 'exporters': error reading configuration for "loadbalancing": 1 error(s) decoding:\n\n* 'resolver.k8s' has invalid keys: return_hostnames`,
    },
  },
  { pod: 'otel-gateway-6c9f7d8b4-hx2lp', node: 'k8s-node-b1', workload: ['k8s.deployment.name', 'otel-gateway'], version: '0.128.0' },
];

type Transport = (c: FakeCollector, msg: AgentToServer, at: number) => Promise<ServerToAgent | null>;

const utf8 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8');
const yamlFile = (body: string): AgentConfigFile => ({ body: Buffer.from(body, 'utf8'), contentType: 'text/yaml' });
const nanos = (ms: number) => BigInt(Math.round(ms)) * 1_000_000n;

/** An OpAMP client the way the collector's opamp extension behaves: full state on request, deltas otherwise. */
class FakeCollector {
  readonly uid: Uint8Array;
  readonly hex: string;
  private seq = 0;
  private files: Record<string, string> = { 'collector.yaml': BOOTSTRAP };
  private status: RemoteConfigStatus | null = null;
  private full = true;
  private configDirty = true;
  private statusDirty = false;

  constructor(
    readonly spec: CollectorSpec,
    private startedAt: number,
  ) {
    const id = randomBytes(16);
    this.uid = new Uint8Array(id);
    this.hex = id.toString('hex');
  }

  message(at: number): AgentToServer {
    const msg: AgentToServer = { instanceUid: this.uid, sequenceNum: this.seq++, capabilities: CAPS, flags: 0 };
    if (this.full) msg.agentDescription = this.description();
    if (this.full || this.configDirty) {
      msg.effectiveConfig = Object.fromEntries(Object.entries(this.files).map(([name, body]) => [name, yamlFile(body)]));
      msg.health = this.health(at);
    }
    if (this.status && (this.full || this.statusDirty)) msg.remoteConfigStatus = this.status;
    this.full = this.configDirty = this.statusDirty = false;
    return msg;
  }

  /** Applies the server's answer; true when there is something new to report straight away. */
  handle(reply: ServerToAgent, at: number): boolean {
    if (reply.flags & ServerToAgentFlags.ReportFullState) this.full = true;
    const offer = reply.remoteConfig;
    if (offer) {
      const files = Object.entries(offer.config).map(([name, f]) => [name, utf8(f.body)] as const);
      const rejects = this.spec.rejects;
      if (rejects && rejects.pattern.test(files.map(([, body]) => body).join('\n'))) {
        this.status = { lastRemoteConfigHash: offer.configHash, status: RemoteConfigStatuses.FAILED, errorMessage: rejects.error };
      } else {
        // An empty offer hands the collector back to its local (bootstrap) configuration.
        this.files = files.length ? Object.fromEntries(files) : { 'collector.yaml': BOOTSTRAP };
        this.status = { lastRemoteConfigHash: offer.configHash, status: RemoteConfigStatuses.APPLIED, errorMessage: '' };
        this.configDirty = true;
      }
      this.statusDirty = true;
    }
    if (reply.command?.type === CommandType.Restart) {
      this.seq = 0;
      this.startedAt = at;
      this.full = true;
    }
    return this.full || this.configDirty || this.statusDirty;
  }

  /** One poll: send, apply the answer and report the outcome (at most three messages). Real time when `at` is omitted. */
  async poll(send: Transport, at?: number): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const t = at === undefined ? Date.now() : at + i * SECOND;
      const reply = await send(this, this.message(t), t);
      if (!reply) {
        this.full = true;
        return;
      }
      if (!this.handle(reply, t)) return;
    }
  }

  /** A change made by hand on the box, outside Opsvorn. */
  edit(fn: (body: string) => string): void {
    this.files = Object.fromEntries(Object.entries(this.files).map(([name, body]) => [name, fn(body)]));
    this.configDirty = true;
  }

  private description(): AgentDescription {
    const s = this.spec;
    return {
      identifyingAttributes: toKeyValues({ 'service.name': 'otelcol-contrib', 'service.version': s.version }),
      nonIdentifyingAttributes: toKeyValues({
        'host.name': s.node,
        'k8s.node.name': s.node,
        'k8s.pod.name': s.pod,
        [s.workload[0]]: s.workload[1],
        'k8s.namespace.name': 'observability',
        'k8s.cluster.name': CLUSTER,
        'deployment.environment.name': ENV,
        'cloud.provider': 'aws',
        'cloud.region': REGION,
        'os.type': 'linux',
        'host.arch': 'amd64',
      }),
    };
  }

  /** Component health the way the collector reports it: one entry per pipeline and component. */
  private health(at: number): ComponentHealth {
    const ok = (map: Record<string, ComponentHealth> = {}): ComponentHealth => ({
      healthy: true,
      startTimeUnixNano: nanos(this.startedAt),
      lastError: '',
      status: 'StatusOK',
      statusTimeUnixNano: nanos(at),
      componentHealthMap: map,
    });
    const pipelines: Record<string, ComponentHealth> = {};
    for (const body of Object.values(this.files)) {
      let doc: unknown;
      try {
        doc = parseYaml(body);
      } catch {
        continue;
      }
      const defs = (doc as { service?: { pipelines?: unknown } } | null)?.service?.pipelines;
      if (!defs || typeof defs !== 'object') continue;
      for (const [name, def] of Object.entries(defs as Record<string, Record<string, unknown> | null>)) {
        const components: Record<string, ComponentHealth> = {};
        for (const role of ['receiver', 'processor', 'exporter'] as const) {
          const list = def?.[`${role}s`];
          if (Array.isArray(list)) for (const id of list) components[`${role}:${String(id)}`] = ok();
        }
        pipelines[`pipeline:${name}`] = ok(components);
      }
    }
    return ok(pipelines);
  }
}

// ------------------------------------------------------------------------------ the demo

interface Person {
  id: string | null;
  name: string;
}

const person = (p: { id: string; name?: string } | undefined, fallback: string): Person => ({ id: p?.id ?? null, name: p?.name || fallback });

interface SdkClient {
  svc: Service;
  host: string;
  sdkVersion: string;
  etag: string | null;
}

interface Strategy {
  canary: number;
  batches: number;
  waitSeconds: number;
}

interface Count {
  service: string;
  env: string;
  bucket: number | string;
  n: number | string;
}

class FleetDemo {
  private readonly ctx: Ctx;
  /** The story's "now"; the history below is relative to it. */
  private readonly T: number;
  private readonly shop: Shop;
  /** Opsvorn's own address for the live fakes (IPv4, like the server binds). */
  private readonly url: string;
  private readonly collectors: FakeCollector[];
  private readonly sdks: SdkClient[];
  private readonly warned = new Set<string>();
  private readonly heard = new Map<string, number>();
  private collectorToken = '';
  private sdkToken = '';
  private runnerToken = '';
  private collectorPrincipal: IntakePrincipal | null = null;
  private sdkPrincipal: IntakePrincipal | null = null;
  private tailRollout: string | null = null;
  private remote = true;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private beating = false;
  private beats = 0;
  private runnerPolled = false;

  constructor(private readonly kit: DemoKit) {
    this.ctx = kit.ctx;
    this.T = Math.min(kit.start, Date.now());
    this.shop = createShop(this.T);
    this.url = kit.baseUrl.replace('//localhost', '//127.0.0.1').replace(/\/+$/, '');
    this.collectors = COLLECTORS.map((spec) => new FakeCollector(spec, this.T - 6 * DAY - 20 * MINUTE));
    const s = this.shop.services;
    this.sdks = [s.checkout, s.payments, s.search].map((svc) => ({ svc, host: svc.pods[0]?.name ?? svc.name, sdkVersion: '1.4.0', etag: null }));
  }

  warn(message: string): void {
    if (this.warned.has(message)) return;
    this.warned.add(message);
    this.kit.log(message);
  }

  private async guard<R>(what: string, fn: () => Promise<R>): Promise<R | undefined> {
    try {
      return await fn();
    } catch (err) {
      this.warn(`Fleet demo: ${what} failed: ${errorMessage(err)}`);
      return undefined;
    }
  }

  // ---------------------------------------------------------------- the story

  async run(): Promise<void> {
    const { T, kit } = this;
    const people = kit.story.people;
    const ada = person(people.ada, 'Ada Lovelace');
    const grace = person(people.grace, 'Grace Hopper');
    const alan = person(people.alan, 'Alan Turing');
    const katherine = person(people.katherine, 'Katherine Johnson');

    // One ingest key for the collectors and one for the SDKs, as the setup page suggests.
    this.collectorToken = await this.token('Fleet collectors');
    this.sdkToken = await this.token('Storefront SDKs');
    this.collectorPrincipal = await this.principal(this.collectorToken);
    this.sdkPrincipal = await this.principal(this.sdkToken);

    // Six days ago the storefront shipped SDK 1.4.0, which polls for remote settings, and the
    // collectors came up with the Helm chart's bootstrap configuration.
    await this.stepSdks(T - 6 * DAY - 2 * HOUR);
    await this.guard('discovery', () => discoverFleet(this.ctx, T - 6 * DAY - HOUR));
    let at = T - 6 * DAY;
    await this.step(at);

    // Grace replaces the bootstrap with the real pipeline: a canary first, then the other two.
    const pipeline = await this.newConfig(
      {
        name: 'Collector pipeline',
        description: 'OTLP in, enriched and batched, exported to Opsvorn: the same pipeline on every collector in prod.',
        kind: 'collector',
        selector: { kinds: ['collector'], envs: [ENV] },
        variables: { opsvorn_url: kit.baseUrl, env: ENV },
        body: collectorPipeline(1),
        message: "Replace the Helm chart's debug pipeline with export to Opsvorn",
      },
      grace,
      at + 4 * MINUTE,
    );
    at += 10 * MINUTE;
    await this.step(at - 5 * SECOND);
    await this.runToCompletion(await this.startRollout('Initial collector pipeline', pipeline, grace, at, { canary: 1, batches: 2, waitSeconds: 60 }), at, (t) => this.step(t));
    await this.rules(T - 6 * DAY + 30 * MINUTE);

    // Five days ago Katherine took over the SDKs' sampling, log level and toggles.
    at = T - 5 * DAY;
    await this.stepSdks(at);
    const settings = await this.newConfig(
      {
        name: 'Storefront SDK settings',
        description: 'Sampling, log level and feature toggles for the storefront services.',
        kind: 'sdk',
        selector: { services: this.sdks.map((s) => s.svc.name) },
        body: storefrontSettings(1),
        message: 'Keep every trace; capture SQL, not headers',
      },
      katherine,
      at + 3 * MINUTE,
    );
    at += 8 * MINUTE;
    await this.stepSdks(at - 5 * SECOND);
    await this.runToCompletion(await this.startRollout('SDK settings for the storefront', settings, katherine, at, { canary: 1, batches: 2, waitSeconds: 60 }), at, (t) => this.stepSdks(t));

    // Four days ago the platform team pinned the collector version; otel-agent-r8m4t is far behind.
    at = T - 4 * DAY;
    await this.step(at);
    await this.target(
      'collector',
      '0.128.0',
      'Validated in staging. otel-agent is an OnDelete DaemonSet: delete a pod to move it to the new image.',
      grace,
      at + MINUTE,
    );
    await this.step(at + 2 * MINUTE, (t) => this.evaluate(t));

    // Three days ago payments and search moved to SDK 1.5.0; checkout has not yet.
    at = T - 3 * DAY;
    for (const s of this.sdks) if (s.svc.name !== 'checkout') s.sdkVersion = '1.5.0';
    await this.stepSdks(at);
    await this.target('sdk:opsvorn/nodejs', '1.5.0', 'Retries failed exports and refreshes remote settings in the background.', katherine, at + 10 * MINUTE);

    // Two days ago Alan compressed the exports and raised the batch size.
    at = T - 2 * DAY;
    await this.newVersion(pipeline, collectorPipeline(2), 'Compress exports and raise the batch size', alan, at);
    at += 10 * MINUTE;
    await this.step(at - 5 * SECOND);
    await this.runToCompletion(await this.startRollout('Compress exports, bigger batches', pipeline, alan, at, { canary: 1, batches: 2, waitSeconds: 60 }), at, (t) => this.step(t));

    // Yesterday: a quarter of the storefront's traces is plenty.
    at = T - DAY;
    await this.newVersion(settings, storefrontSettings(2), 'Sample 25% of traces', katherine, at);
    at += 10 * MINUTE;
    await this.stepSdks(at - 5 * SECOND);
    await this.runToCompletion(await this.startRollout('Sample 25% of storefront traces', settings, katherine, at, { canary: 1, batches: 2, waitSeconds: 60 }), at, (t) => this.stepSdks(t));

    // Five hours ago someone raised the gateway's batch size by hand: drift, flagged after 15 minutes.
    at = T - 5 * HOUR;
    this.collectors[2]?.edit((body) => body.replace('send_batch_size: 8192', 'send_batch_size: 16384  # raised by hand while draining the export backlog'));
    await this.step(at);
    await this.step(at + MINUTE, (t) => this.evaluate(t));
    await this.step(at + 16 * MINUTE, (t) => this.evaluate(t));

    // Ada wrote tail sampling and rolled it out in three batches, watching each for ten minutes. The
    // canary took it; otel-agent-r8m4t (0.98.0) does not know return_hostnames and rejected it, so
    // Opsvorn put it back on v2 and paused the rollout before the gateway.
    await this.newVersion(pipeline, collectorPipeline(3), 'Enable tail sampling', ada, T - 2 * HOUR - 30 * MINUTE);
    const t0 = T - 2 * HOUR - 10 * MINUTE;
    await this.step(t0);
    this.tailRollout = await this.startRollout('Enable tail sampling', pipeline, ada, t0 + 10 * SECOND, { canary: 1, batches: 3, waitSeconds: 600 });
    await this.step(t0 + 15 * SECOND);
    await this.step(t0 + 10 * MINUTE + 25 * SECOND);
    await this.step(t0 + 10 * MINUTE + 40 * SECOND, (t) => this.evaluate(t));
    await this.step(t0 + 11 * MINUTE + 10 * SECOND);
    await this.evaluate(t0 + 11 * MINUTE + 15 * SECOND);

    // Today: a private runner in Frankfurt, signal counts, and everybody checks in.
    await this.createRunner();
    const now = Date.now();
    await this.backfillSignals(now);
    await this.guard('discovery', () => discoverFleet(this.ctx, now));
    await this.step(now - 5 * SECOND);
    await this.stepSdks(now - 5 * SECOND);
    await this.evaluate(now);
    await this.guard('refreshing fleet health', () => refreshHealth(this.ctx, now));
  }

  // ---------------------------------------------------------------- steps

  /** In-process OpAMP: the seed runs before Opsvorn listens, on the story's clock. */
  private readonly local: Transport = async (c, msg, at) => {
    if (this.stopped) return null;
    try {
      const prev = this.heard.get(c.hex);
      this.heard.set(c.hex, at);
      if (prev !== undefined && at - prev > QUIET_MS) {
        const seen = new Date(at - 15 * SECOND);
        await this.ctx.db
          .update(fleetAgents)
          .set({ lastSeenAt: seen })
          .where(and(eq(fleetAgents.instanceUid, c.hex), lt(fleetAgents.lastSeenAt, seen)));
      }
      return await handleAgentMessage(this.ctx, msg, this.collectorPrincipal, new Date(at));
    } catch (err) {
      this.warn(`Fleet demo: an OpAMP message from ${c.spec.pod} failed: ${errorMessage(err)}`);
      return null;
    }
  };

  /** OpAMP over HTTP once Opsvorn listens, like a real collector; in-process if Opsvorn cannot be reached. */
  private readonly http: Transport = async (c, msg, at) => {
    if (this.stopped) return null;
    if (!this.remote || !this.collectorToken) return this.local(c, msg, at);
    let res: HttpReply;
    try {
      res = await request(`${this.url}/v1/opamp`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-protobuf', authorization: `Bearer ${this.collectorToken}` },
        body: encodeAgentToServer(msg),
      });
    } catch (err) {
      if (this.stopped) return null;
      this.unreachable(err);
      return this.local(c, msg, at);
    }
    if (res.status === 200) {
      try {
        return decodeServerToAgent(new Uint8Array(res.body));
      } catch (err) {
        this.warn(`Fleet demo: a bad OpAMP answer for ${c.spec.pod}: ${errorMessage(err)}`);
        return null;
      }
    }
    if (res.status === 401 || res.status === 403) this.warn(`Fleet demo: Opsvorn refused the collectors' ingest key (HTTP ${res.status})`);
    return null;
  };

  private unreachable(err: unknown): void {
    this.remote = false;
    this.warn(`Fleet demo: Opsvorn is not reachable at ${this.url} (${errorMessage(err)}); the fleet fakes now report in-process`);
  }

  /** Every collector polls at `at`, then (after `beforeTick`) the rollouts move on, never into the future. */
  private async step(at: number, beforeTick?: (at: number) => Promise<unknown>): Promise<void> {
    for (const c of this.collectors) await c.poll(this.local, at);
    if (beforeTick) await beforeTick(at + 2 * SECOND);
    await this.tick(at + 3 * SECOND);
  }

  private async tick(at: number): Promise<void> {
    await this.guard('a rollout step', () => tickRollouts(this.ctx, new Date(Math.min(at, Date.now()))));
  }

  private async pollSdk(s: SdkClient, at: number): Promise<void> {
    const res = await this.guard(`the ${s.svc.name} SDK settings poll`, () =>
      pollSdkConfig(
        this.ctx,
        { service: s.svc.name, env: ENV, version: this.shop.versionAt(s.svc, at), sdk: 'opsvorn', sdkVersion: s.sdkVersion, language: 'nodejs', host: s.host },
        this.sdkPrincipal,
        new Date(at),
      ),
    );
    if (res) s.etag = res.etag;
  }

  private async stepSdks(at: number): Promise<void> {
    for (const s of this.sdks) await this.pollSdk(s, at);
    await this.tick(at + 3 * SECOND);
  }

  /** Steps a minute (and a bit) at a time until the rollout is no longer running. */
  private async runToCompletion(id: string | null, from: number, step: (at: number) => Promise<void>): Promise<number> {
    let at = from;
    if (!id) return at;
    for (let i = 0; i < 12; i++) {
      at += 65 * SECOND;
      await step(at);
      const r = await getRolloutRow(this.ctx, id);
      if (r?.status !== 'running') break;
    }
    return at;
  }

  private evaluate(at: number): Promise<unknown> {
    return this.guard('evaluating the fleet rules', () => evaluateRules(this.ctx, at));
  }

  // ---------------------------------------------------------------- records

  private async token(name: string): Promise<string> {
    return (await this.guard(`creating the ingest key "${name}"`, () => this.kit.ingestKey(name))) ?? '';
  }

  private async principal(token: string): Promise<IntakePrincipal | null> {
    if (!token) return null;
    return (await this.guard('checking an ingest key', () => authenticateKey(this.ctx, token))) ?? null;
  }

  private checkValid(name: string, version: number, v: FleetValidation): void {
    if (v.valid) return;
    const errors = v.issues.filter((i) => i.level === 'error').map((i) => i.message);
    this.warn(`Fleet demo: ${name} v${version} has errors: ${errors.slice(0, 3).join('; ')}`);
  }

  private async newConfig(input: ConfigInput, actor: Person, at: number): Promise<string | null> {
    const res = await this.guard(`creating "${input.name}"`, () => createConfig(this.ctx, input, actor.id));
    if (!res) return null;
    this.checkValid(input.name, 1, res.validation);
    const when = new Date(at);
    await this.ctx.db.update(fleetConfigs).set({ createdAt: when, updatedAt: when }).where(eq(fleetConfigs.id, res.config.id));
    await this.ctx.db.update(fleetConfigVersions).set({ createdAt: when }).where(eq(fleetConfigVersions.configId, res.config.id));
    return res.config.id;
  }

  private async newVersion(id: string | null, body: string, message: string, actor: Person, at: number): Promise<void> {
    if (!id) return;
    const res = await this.guard(`saving "${message}"`, () => updateConfig(this.ctx, id, { body, message }, actor.id));
    if (!res?.newVersion) return;
    this.checkValid(res.config.name, res.newVersion, res.validation);
    const when = new Date(at);
    await this.ctx.db.update(fleetConfigs).set({ updatedAt: when }).where(eq(fleetConfigs.id, id));
    await this.ctx.db
      .update(fleetConfigVersions)
      .set({ createdAt: when })
      .where(and(eq(fleetConfigVersions.configId, id), eq(fleetConfigVersions.version, res.newVersion)));
  }

  private async startRollout(name: string, configId: string | null, actor: Person, at: number, s: Strategy): Promise<string | null> {
    if (!configId) return null;
    const strategy = { canary: s.canary, canaryUnit: 'agents' as const, batches: s.batches, waitSeconds: s.waitSeconds, applyTimeoutSeconds: 300, maxFailures: 0, autoRollback: true, requireData: false };
    const r = await this.guard(`starting the rollout "${name}"`, () => createRollout(this.ctx, { name, configId, strategy }, actor, new Date(at)));
    return r?.id ?? null;
  }

  private async target(key: string, version: string, notes: string, actor: Person, at: number): Promise<void> {
    await this.guard(`setting the ${key} upgrade target`, async () => {
      await setTarget(this.ctx, key, { version, notes }, actor.id);
      await this.ctx.db.update(fleetTargets).set({ updatedAt: new Date(at) }).where(eq(fleetTargets.key, key));
    });
  }

  private async rules(at: number): Promise<void> {
    const ops = this.kit.story.opsChannelId ? [this.kit.story.opsChannelId] : [];
    const [infra] = await this.ctx.db.select({ id: oncallServices.id }).from(oncallServices).where(eq(oncallServices.name, 'Infrastructure')).limit(1);
    const list: RuleInput[] = [
      { name: 'Collectors silent', type: 'silent', selector: { kinds: ['collector'] }, threshold: 10, action: 'page', serviceId: infra?.id ?? this.kit.story.services.checkout, severity: 'high' },
      { name: 'Configuration rejected', type: 'config_failed', threshold: 0, action: 'notify', channelIds: ops, severity: 'warning' },
      { name: 'Agents behind their target version', type: 'version_drift', threshold: 2, action: 'notify', channelIds: ops, severity: 'warning' },
      { name: 'Configuration drift', type: 'config_drift', selector: { kinds: ['collector'] }, threshold: 15, action: 'notify', channelIds: ops, severity: 'warning' },
    ];
    const ids: string[] = [];
    for (const input of list) {
      const rule = await this.guard(`creating the rule "${input.name}"`, () => createRule(this.ctx, input));
      if (rule) ids.push(rule.id);
    }
    if (ids.length) await this.ctx.db.update(fleetAlertRules).set({ createdAt: new Date(at), updatedAt: new Date(at) }).where(inArray(fleetAlertRules.id, ids));
  }

  private async createRunner(): Promise<void> {
    const res = await this.guard('creating the Frankfurt location', () =>
      this.kit.api<{ token: string }>('POST', '/locations', { id: 'fra-dc1', name: 'Frankfurt DC1', region: 'eu-central-1' }),
    );
    this.runnerToken = res?.token ?? '';
  }

  /** Signal counts of the last hour from the spans and logs already stored (the live tap counts the rest). */
  private async backfillSignals(now: number): Promise<void> {
    await this.guard('counting signals', async () => {
      const since = new Date(now - SIGNAL_WINDOW_MS).toISOString();
      const secs = sql.raw(String(SIGNAL_BUCKET_MS / 1000));
      const ms = sql.raw(String(SIGNAL_BUCKET_MS));
      const spanCounts = rows<Count>(
        await this.ctx.db.execute(sql`
          select service, coalesce(env, '') as env, (floor(extract(epoch from start_time) / ${secs}) * ${ms})::float8 as bucket, count(*)::int as n
          from spans where start_time >= ${since}::timestamptz group by 1, 2, 3`),
      );
      const logCounts = rows<Count>(
        await this.ctx.db.execute(sql`
          select service, coalesce(env, '') as env, (floor(extract(epoch from ts) / ${secs}) * ${ms})::float8 as bucket, count(*)::int as n
          from logs where ts >= ${since}::timestamptz and service is not null group by 1, 2, 3`),
      );
      const merged = new Map<string, { key: string; bucket: Date; spans: number; logs: number }>();
      const add = (list: Count[], field: 'spans' | 'logs') => {
        for (const r of list) {
          const key = sdkKey(r.service, r.env || null);
          const bucket = Number(r.bucket);
          const id = `${key}@${bucket}`;
          const m = merged.get(id) ?? { key, bucket: new Date(bucket), spans: 0, logs: 0 };
          m[field] += Number(r.n);
          merged.set(id, m);
        }
      };
      add(spanCounts, 'spans');
      add(logCounts, 'logs');
      const values = [...merged.values()];
      for (let i = 0; i < values.length; i += 500) {
        await this.ctx.db
          .insert(fleetSignalBuckets)
          .values(values.slice(i, i + 500))
          .onConflictDoUpdate({
            target: [fleetSignalBuckets.key, fleetSignalBuckets.bucket],
            set: { spans: sql`${fleetSignalBuckets.spans} + excluded.spans`, logs: sql`${fleetSignalBuckets.logs} + excluded.logs` },
          });
      }
    });
  }

  // ---------------------------------------------------------------- live

  async lines(): Promise<string[]> {
    const counts = await this.ctx.db
      .select({ kind: fleetAgents.kind, n: sql<number>`count(*)::int` })
      .from(fleetAgents)
      .groupBy(fleetAgents.kind);
    const by = new Map(counts.map((c) => [c.kind, Number(c.n)]));
    const labels: Array<[string, string]> = [
      ['collector', 'collector'],
      ['sdk', 'SDK'],
      ['runner', 'runner'],
      ['agent', 'agent'],
      ['shipper', 'shipper'],
    ];
    const parts = labels.filter(([kind]) => by.get(kind)).map(([kind, label]) => plural(by.get(kind)!, label));
    const out = [`Fleet:        ${parts.join(', ') || 'no senders yet'} (${this.kit.baseUrl}/fleet)`];
    const r = this.tailRollout ? await getRolloutRow(this.ctx, this.tailRollout) : null;
    if (r?.status === 'paused') out.push(`              "${r.name}" paused at batch ${r.currentBatch + 1} of ${r.batchCount}: a collector rejected the new exporter`);
    return out;
  }

  pillar(lines: string[]): DemoPillar {
    return {
      lines,
      start: () => void this.startLive(),
      stop: () => this.stopLive(),
    };
  }

  private async startLive(): Promise<void> {
    if (this.stopped) return;
    // Time passed since the seed (other demos, the listen); the collectors were connected all along.
    await this.guard('carrying the collectors over', async () => {
      const seen = new Date(Date.now() - 15 * SECOND);
      const uids = this.collectors.map((c) => c.hex);
      await this.ctx.db
        .update(fleetAgents)
        .set({ lastSeenAt: seen })
        .where(and(inArray(fleetAgents.instanceUid, uids), lt(fleetAgents.lastSeenAt, seen)));
    });
    await this.beat();
    if (this.stopped) return;
    this.timer = setInterval(() => void this.beat(), BEAT_MS);
    this.timer.unref();
  }

  private stopLive(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async beat(): Promise<void> {
    if (this.beating || this.stopped) return;
    this.beating = true;
    try {
      for (const c of this.collectors) await c.poll(this.http);
      // SDKs poll once a minute; the runner heartbeats like a real one.
      if (this.beats % 4 === 0) for (const s of this.sdks) await this.liveSdkPoll(s);
      await this.runnerHeartbeat();
      this.beats++;
    } catch (err) {
      if (!this.stopped) this.warn(`Fleet demo: a live poll failed: ${errorMessage(err)}`);
    } finally {
      this.beating = false;
    }
  }

  private async liveSdkPoll(s: SdkClient): Promise<void> {
    if (this.stopped) return;
    if (this.remote && this.sdkToken) {
      const q = new URLSearchParams({
        service: s.svc.name,
        env: ENV,
        version: this.shop.versionAt(s.svc, Date.now()),
        sdk: 'opsvorn',
        sdk_version: s.sdkVersion,
        language: 'nodejs',
        host: s.host,
      });
      try {
        const res = await request(`${this.url}/v1/fleet/sdk-config?${q}`, {
          headers: { authorization: `Bearer ${this.sdkToken}`, ...(s.etag ? { 'if-none-match': `"${s.etag}"` } : {}) },
        });
        if (res.status === 200) {
          const body = JSON.parse(res.body.toString('utf8')) as { etag?: string };
          if (body.etag) s.etag = body.etag;
        } else if (res.status !== 304) {
          this.warn(`Fleet demo: the SDK settings poll answered HTTP ${res.status}`);
        }
        return;
      } catch (err) {
        if (this.stopped) return;
        this.unreachable(err);
      }
    }
    await this.pollSdk(s, Date.now());
  }

  /** The Frankfurt stand-in: one poll reports its version, then empty result batches keep it online without taking checks. */
  private async runnerHeartbeat(): Promise<void> {
    if (!this.runnerToken || !this.remote || this.stopped) return;
    const headers = { authorization: `Bearer ${this.runnerToken}`, 'content-type': 'application/json' };
    try {
      if (this.runnerPolled) {
        await request(`${this.url}/api/v1/runner/results`, { method: 'POST', headers, body: JSON.stringify({ results: [] }) });
      } else {
        const res = await request(`${this.url}/api/v1/runner/poll`, { method: 'POST', headers, body: JSON.stringify({ max: 1, waitMs: 0, version: VERSION }) });
        this.runnerPolled = res.status === 200;
      }
    } catch {
      // The next beat tries again.
    }
  }
}

export const seed: DemoSeed = async (kit) => {
  const demo = new FleetDemo(kit);
  try {
    await demo.run();
  } catch (err) {
    demo.warn(`Fleet demo: seeding stopped early: ${errorMessage(err)}`);
  }
  let lines: string[] = [];
  try {
    lines = await demo.lines();
  } catch (err) {
    demo.warn(`Fleet demo: could not summarize the fleet: ${errorMessage(err)}`);
  }
  return demo.pillar(lines);
};
