// Fleet automation end to end: fake collectors speaking OpAMP (protobuf over HTTP), versioned
// configuration templates, staged rollouts that pause and roll back on their own, SDK remote
// configuration, discovery of runners and instrumented services, upgrade targets, and alert rules
// that page a service and notify a webhook channel.
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, fleetAgents } from '../src/db/schema';
import { FleetTap } from '../src/fleet/discovery';
import { evaluateRules } from '../src/fleet/health';
import {
  decodeServerToAgent,
  encodeAgentToServer,
  RemoteConfigStatuses,
  ServerErrorResponseType,
  ServerToAgentFlags,
  toKeyValues,
  type AgentToServer,
  type ServerToAgent,
} from '../src/fleet/opamp-proto';
import { tickRollouts } from '../src/fleet/rollouts';
import { EMPTY_HASH } from '../src/fleet/template';
import type {
  DiffLine,
  FleetAgent,
  FleetAgentDetail,
  FleetAgentList,
  FleetAlertRule,
  FleetConfigDetail,
  FleetEvent,
  FleetOverview,
  FleetRolloutDetail,
  FleetRolloutPlan,
  FleetSdkConfigResponse,
  FleetTargetVersion,
  FleetValidation,
} from '../src/shared/fleet';
import { writeSpans } from '../src/telemetry/traces/store';
import { VERSION } from '../src/version';
import { span } from './apm-fixtures';
import { bootIntake, type Harness } from './intake-helpers';

let h: Harness;
let hookServer: http.Server;
let hookUrl: string;
const hooks: Array<Record<string, any>> = [];

beforeAll(async () => {
  h = await bootIntake();
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hooks.push(JSON.parse(body));
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => hookServer.close(() => resolve()));
  await h.close();
});

// ------------------------------------------------------------------------------ helpers

const PROTOBUF = { 'content-type': 'application/x-protobuf' };
/** Reports status, accepts remote config, reports effective config, accepts restarts, reports health and remote config status. */
const CAPS = 0x1c07;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const fromHex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
const utf8 = (b: Uint8Array) => Buffer.from(b).toString('utf8');

async function opamp(msg: AgentToServer): Promise<ServerToAgent> {
  const res = await h.send('POST', '/v1/opamp', encodeAgentToServer(msg), { headers: PROTOBUF });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers['content-type']).toContain('application/x-protobuf');
  return decodeServerToAgent(new Uint8Array(res.rawPayload));
}

/** An OpenTelemetry Collector with an OpAMP extension, as far as the server can tell. */
class FakeAgent {
  uid: Uint8Array = new Uint8Array(randomBytes(16));
  seq = 0;
  constructor(
    readonly host: string,
    public version = '0.110.0',
  ) {}

  send(extra: Partial<AgentToServer> = {}): Promise<ServerToAgent> {
    return opamp({ instanceUid: this.uid, sequenceNum: this.seq++, capabilities: CAPS, flags: 0, ...extra });
  }

  register(): Promise<ServerToAgent> {
    return this.send({
      agentDescription: {
        identifyingAttributes: toKeyValues({ 'service.name': 'otelcol-contrib', 'service.version': this.version }),
        nonIdentifyingAttributes: toKeyValues({ 'host.name': this.host, 'os.type': 'linux', 'host.arch': 'arm64', 'deployment.environment.name': 'prod' }),
      },
      health: { healthy: true, startTimeUnixNano: 0n, lastError: '', status: 'StatusOK', statusTimeUnixNano: 0n, componentHealthMap: {} },
    });
  }

  report(hash: Uint8Array, status: number, opts: { error?: string; effective?: string } = {}): Promise<ServerToAgent> {
    return this.send({
      remoteConfigStatus: { lastRemoteConfigHash: hash, status, errorMessage: opts.error ?? '' },
      ...(opts.effective === undefined ? {} : { effectiveConfig: { 'config.yaml': { body: new Uint8Array(Buffer.from(opts.effective)), contentType: 'text/yaml' } } }),
    });
  }

  /** Takes what the server offered and reports it applied (the effective config is the offered files). */
  apply(offer: ServerToAgent): Promise<ServerToAgent> {
    const rc = offer.remoteConfig!;
    const files = Object.values(rc.config).map((f) => utf8(f.body));
    return this.report(rc.configHash, RemoteConfigStatuses.APPLIED, { effective: files.join('\n') });
  }
}

async function agentNamed(name: string): Promise<FleetAgent> {
  const { agents } = await h.api<FleetAgentList>('GET', '/fleet/agents');
  const found = agents.find((a) => a.name === name);
  if (!found) throw new Error(`no agent named ${name} (have ${agents.map((a) => a.name).join(', ')})`);
  return found;
}

const detail = (id: string) => h.api<FleetAgentDetail>('GET', `/fleet/agents/${id}`);
const events = (query = '') => h.api<FleetEvent[]>('GET', `/fleet/events${query}`);
const messages = async (query = '') => (await events(query)).map((e) => e.message);
const rollout = (id: string) => h.api<FleetRolloutDetail>('GET', `/fleet/rollouts/${id}`);
const tick = () => tickRollouts(h.opsvorn.ctx);

async function errorOf(method: string, path: string, body?: unknown, cookie?: string): Promise<[number, string]> {
  const res = await h.apiRaw(method, path, body, cookie);
  return [res.statusCode, res.statusCode >= 400 ? (res.json() as { error: string }).error : res.body];
}

const COLLECTOR = `receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
processors:
  batch: {}
exporters:
  otlphttp:
    endpoint: "{{ opsvorn_url }}"
    headers:
      x-opsvorn-host: "{{ agent.host }}"
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp]
`;
const VARS = { opsvorn_url: 'http://127.0.0.1:4045' };

// ------------------------------------------------------------------------------ OpAMP

describe('OpAMP over HTTP', () => {
  it('rejects other content types, requests without a key and malformed messages', async () => {
    const msg = encodeAgentToServer({ instanceUid: new Uint8Array(16), sequenceNum: 0, capabilities: CAPS, flags: 0 });
    expect((await h.send('POST', '/v1/opamp', '{}', { headers: { 'content-type': 'application/json' } })).statusCode).toBe(415);
    expect((await h.send('POST', '/v1/opamp', msg, { key: null, headers: PROTOBUF })).statusCode).toBe(401);

    const bad = await h.send('POST', '/v1/opamp', Buffer.from([0x0a, 0x10, 0x01]), { headers: PROTOBUF });
    expect(bad.statusCode).toBe(400);
    const err = decodeServerToAgent(new Uint8Array(bad.rawPayload)).errorResponse!;
    expect(err.type).toBe(ServerErrorResponseType.BadRequest);
    expect(err.errorMessage).toMatch(/^Malformed AgentToServer message: /);

    const long = await h.send('POST', '/v1/opamp', encodeAgentToServer({ instanceUid: new Uint8Array(65), sequenceNum: 0, capabilities: CAPS, flags: 0 }), {
      headers: PROTOBUF,
    });
    expect(long.statusCode).toBe(400);
    expect(decodeServerToAgent(new Uint8Array(long.rawPayload)).errorResponse).toMatchObject({
      type: ServerErrorResponseType.BadRequest,
      errorMessage: 'instance_uid is longer than 64 bytes',
    });
  });

  it('assigns instance ids and tracks sequence gaps, connections and versions', async () => {
    const agent = new FakeAgent('id-1');
    agent.uid = new Uint8Array(0);
    const first = await agent.register();
    const uid = first.agentIdentification?.newInstanceUid;
    expect(uid?.length).toBe(16);
    expect(first.flags & ServerToAgentFlags.ReportFullState).toBe(0);
    agent.uid = uid!;

    const a = await agentNamed('id-1');
    expect(a).toMatchObject({
      key: `opamp:${hex(uid!)}`,
      instanceUid: hex(uid!),
      kind: 'collector',
      source: 'opamp',
      version: '0.110.0',
      env: 'prod',
      os: 'linux',
      arch: 'arm64',
      health: 'healthy',
      configState: 'unmanaged',
      connected: true,
    });
    expect(a.capabilities).toEqual(expect.arrayContaining(['AcceptsRemoteConfig', 'AcceptsRestartCommand', 'ReportsHealth']));

    // The next sequence number is fine; a gap asks for the full state.
    expect((await agent.send()).flags & ServerToAgentFlags.ReportFullState).toBe(0);
    agent.seq = 5;
    expect((await agent.send()).flags & ServerToAgentFlags.ReportFullState).toBe(ServerToAgentFlags.ReportFullState);

    await agent.send({ agentDisconnect: true });
    expect(await agentNamed('id-1')).toMatchObject({ health: 'disconnected', connected: false });
    await agent.send();
    expect(await agentNamed('id-1')).toMatchObject({ health: 'healthy', connected: true });

    agent.version = '0.111.0';
    await agent.register();
    expect((await agentNamed('id-1')).version).toBe('0.111.0');
    expect(await messages(`?agentId=${a.id}`)).toEqual(
      expect.arrayContaining(['Collector id-1 connected for the first time', 'id-1 disconnected', 'id-1 reconnected', 'id-1 upgraded from 0.110.0 to 0.111.0']),
    );
  });
});

// ------------------------------------------------------------------------------ configurations and rollouts

describe('configurations and staged rollouts', () => {
  const a = new FakeAgent('roll-a');
  const b = new FakeAgent('roll-b');
  const c = new FakeAgent('roll-c');
  const ids: Record<string, string> = {};
  let configId = '';
  let firstRollout = '';
  let v1Id = '';
  let v2Id = '';
  const STAGED = { canary: 1, batches: 3, waitSeconds: 0, requireData: false };

  it('creates a versioned template and renders it for each agent', async () => {
    for (const x of [a, b, c]) {
      await x.register();
      ids[x.host] = (await agentNamed(x.host)).id;
    }
    const created = await h.api<FleetConfigDetail & { validation: FleetValidation }>('POST', '/fleet/configs', {
      name: 'roll-config',
      description: 'Gateway collectors',
      kind: 'collector',
      selector: { names: ['roll-*'] },
      variables: VARS,
      body: COLLECTOR,
      message: 'First version',
    });
    configId = created.config.id;
    expect(created.validation).toEqual({ valid: true, issues: [], variables: ['opsvorn_url'] });
    expect(created.config).toMatchObject({ name: 'roll-config', kind: 'collector', currentVersion: 1, deployedVersion: null, matching: 3, activeRollout: null });
    expect(created.versions.map((v) => [v.version, v.message, v.valid])).toEqual([[1, 'First version', true]]);

    const [status, error] = await errorOf('POST', '/fleet/configs', { name: 'roll-config', kind: 'collector', body: COLLECTOR, variables: VARS });
    expect([status, error]).toEqual([409, 'A configuration named "roll-config" already exists']);

    const preview = await h.api<{ text: string; hash: string; missing: string[]; agent: { id: string; name: string } | null }>(
      'POST',
      `/fleet/configs/${configId}/preview`,
      { agentId: ids['roll-a'] },
    );
    expect(preview.text).toContain('x-opsvorn-host: "roll-a"');
    expect(preview.text).toContain('endpoint: "http://127.0.0.1:4045"');
    expect(preview.missing).toEqual([]);
    expect(preview.agent).toEqual({ id: ids['roll-a'], name: 'roll-a' });
  });

  it('plans a canary and batches, then rolls out batch by batch', async () => {
    const plan = await h.api<FleetRolloutPlan>('POST', '/fleet/rollouts/plan', { configId, strategy: STAGED });
    expect(plan).toMatchObject({ version: 1, valid: true, total: 3, excluded: [], blockedBy: null });
    expect(plan.batches.map((x) => x.agents.map((y) => y.name))).toEqual([['roll-a'], ['roll-b'], ['roll-c']]);

    const started = await h.api<FleetRolloutDetail>('POST', '/fleet/rollouts', { name: 'v1 to gateways', configId, strategy: STAGED });
    const id = (firstRollout = started.rollout.id);
    expect(started.rollout).toMatchObject({ status: 'running', currentBatch: 0, total: 3, config: { name: 'roll-config', version: 1 } });
    expect(started.rollout.batches.map((x) => [x.size, x.state])).toEqual([
      [1, 'running'],
      [1, 'waiting'],
      [1, 'waiting'],
    ]);
    expect(started.targets.find((t) => t.name === 'roll-a')?.status).toBe('applying');

    // The canary gets the configuration rendered for it on its next poll.
    const offer = await a.send();
    const files = offer.remoteConfig!.config;
    expect(Object.keys(files)).toEqual(['roll-config']);
    expect(files['roll-config']!.contentType).toBe('text/yaml');
    expect(utf8(files['roll-config']!.body)).toContain('x-opsvorn-host: "roll-a"');
    v1Id = hex(offer.remoteConfig!.configHash);
    expect((await agentNamed('roll-a')).desiredHash).toBe(v1Id);
    // Not offered again while it applies.
    expect((await a.send()).remoteConfig).toBeUndefined();

    await a.apply(offer);
    await tick(); // applying -> verifying
    expect((await rollout(id)).targets.find((t) => t.name === 'roll-a')?.status).toBe('verifying');
    await tick(); // verifying -> succeeded; the next batch starts
    const next = await rollout(id);
    expect(next.targets.map((t) => [t.name, t.status])).toEqual([
      ['roll-a', 'succeeded'],
      ['roll-b', 'applying'],
      ['roll-c', 'pending'],
    ]);
    expect(next.rollout.currentBatch).toBe(1);
    expect(await messages(`?rolloutId=${id}`)).toEqual(
      expect.arrayContaining([
        'Olive Owner started rolling out roll-config v1 to 3 agents in 3 batches',
        'Canary batch started: 1 agent getting v1',
        'Batch 2 of 3 started: 1 agent getting v1',
      ]),
    );
  });

  it('pauses on a rejected configuration and puts the agent back', async () => {
    const active = await h.api<FleetRolloutDetail['rollout'][]>('GET', `/fleet/rollouts?configId=${configId}&status=active`);
    expect(active.map((r) => r.id)).toEqual([firstRollout]);
    const id = firstRollout;
    const offer = await b.send();
    expect(utf8(offer.remoteConfig!.config['roll-config']!.body)).toContain('x-opsvorn-host: "roll-b"');
    await b.report(offer.remoteConfig!.configHash, RemoteConfigStatuses.FAILED, { error: 'bad exporter' });
    expect((await agentNamed('roll-b')).configState).toBe('failed');

    await tick();
    const paused = await rollout(id);
    expect(paused.rollout.status).toBe('paused');
    expect(paused.rollout.pausedReason).toBe('1 agent failed (0 allowed): Rejected the configuration: bad exporter');
    expect(paused.rollout.batches.map((x) => x.state)).toEqual(['done', 'failed', 'waiting']);
    expect(paused.targets.find((t) => t.name === 'roll-b')).toMatchObject({ status: 'rolled_back', error: 'Rejected the configuration: bad exporter' });
    expect(await messages(`?rolloutId=${id}`)).toEqual(
      expect.arrayContaining([
        'roll-b failed the rollout: Rejected the configuration: bad exporter. It was put back on its previous configuration',
        'Rollout paused automatically: 1 agent failed (0 allowed): Rejected the configuration: bad exporter',
      ]),
    );

    // roll-b had no configuration from Opsvorn before, so it is told to drop the remote one.
    const empty = await b.send();
    expect(empty.remoteConfig).toBeDefined();
    expect(empty.remoteConfig!.config).toEqual({});
    expect(hex(empty.remoteConfig!.configHash)).toBe(EMPTY_HASH);
    await b.report(fromHex(EMPTY_HASH), RemoteConfigStatuses.APPLIED);
    expect(await agentNamed('roll-b')).toMatchObject({ configState: 'unmanaged', config: null, desiredHash: EMPTY_HASH, health: 'healthy' });
    expect(await messages(`?agentId=${ids['roll-b']}`)).toEqual(
      expect.arrayContaining(['roll-b rejected its configuration: bad exporter', 'Sent an empty configuration to roll-b']),
    );

    // Pausing twice is refused; resuming accepts the failure and moves on.
    expect(await errorOf('POST', `/fleet/rollouts/${id}/pause`)).toEqual([409, 'The rollout is paused']);
    const resumed = await h.api<FleetRolloutDetail>('POST', `/fleet/rollouts/${id}/resume`);
    expect(resumed.rollout).toMatchObject({ status: 'running', pausedReason: null });
    await tick();
    expect((await rollout(id)).targets.find((t) => t.name === 'roll-c')?.status).toBe('applying');

    await c.apply(await c.send());
    await tick();
    await tick();
    const done = await rollout(id);
    expect(done.rollout).toMatchObject({ status: 'completed', counts: { succeeded: 2, rolled_back: 1 } });
    expect(done.rollout.finishedAt).not.toBeNull();
    expect(done.events.map((e) => e.message)).toEqual(
      expect.arrayContaining(['Olive Owner resumed the rollout (accepting 1 failed agent)', 'Rollout of roll-config v1 completed: 2 agents updated, 1 failed']),
    );
    const config = await h.api<FleetConfigDetail>('GET', `/fleet/configs/${configId}`);
    expect(config.config).toMatchObject({ deployedVersion: 1, activeRollout: null });
    expect(await agentNamed('roll-a')).toMatchObject({ configState: 'applied', config: { id: configId, name: 'roll-config', version: 1 } });
    expect(await agentNamed('roll-c')).toMatchObject({ configState: 'applied', config: { id: configId, name: 'roll-config', version: 1 } });
  });

  it('detects drift from the applied configuration and sends restarts once', async () => {
    await a.send({ effectiveConfig: { 'config.yaml': { body: new Uint8Array(Buffer.from('receivers: {}\n# edited on the host\n')), contentType: 'text/yaml' } } });
    expect((await agentNamed('roll-a')).configState).toBe('drifted');
    expect(await messages(`?agentId=${ids['roll-a']}&type=config_drift`)).toEqual(['roll-a runs a configuration that differs from the one Opsvorn applied']);
    const d = await detail(ids['roll-a']!);
    expect(d.effectiveConfig).toContain('# edited on the host');
    expect(d.desiredConfig).toContain('x-opsvorn-host: "roll-a"');

    const asked = await h.api<FleetAgentDetail>('POST', `/fleet/agents/${ids['roll-a']}/restart`);
    expect(asked.agent.pendingRestart).toBe(true);
    // Re-sending the applied configuration undoes the hand edit; both commands wait for the same poll.
    const resent = await h.api<FleetAgentDetail>('POST', `/fleet/agents/${ids['roll-a']}/resend`);
    expect(resent.agent).toMatchObject({ pendingRestart: true, pendingResend: true });
    const reply = await a.send();
    expect(reply.command).toEqual({ type: 0 });
    expect(hex(reply.remoteConfig!.configHash)).toBe(resent.agent.desiredHash);
    await a.apply(reply);
    expect(await agentNamed('roll-a')).toMatchObject({ configState: 'applied', pendingRestart: false, pendingResend: false });
    expect(await messages(`?agentId=${ids['roll-a']}&type=config_sent`)).toContain('Re-sent roll-config v1 to roll-a');
    const quiet = await a.send();
    expect(quiet.command).toBeUndefined();
    expect(quiet.remoteConfig).toBeUndefined();
  });

  it('versions edits, diffs them and blocks changes during a rollout', async () => {
    const edited = await h.api<FleetConfigDetail & { newVersion: number | null }>('PATCH', `/fleet/configs/${configId}`, {
      body: COLLECTOR.replace('  batch: {}', '  batch:\n    timeout: 5s'),
      message: 'Flush every 5 seconds',
    });
    expect(edited.newVersion).toBe(2);
    expect(edited.config).toMatchObject({ currentVersion: 2, deployedVersion: 1 });
    const same = await h.api<FleetConfigDetail & { newVersion: number | null }>('PATCH', `/fleet/configs/${configId}`, { description: 'Gateway collectors (EU)' });
    expect(same.newVersion).toBeNull();
    expect(same.config.description).toBe('Gateway collectors (EU)');

    const diff = await h.api<{ lines: DiffLine[] }>('GET', `/fleet/configs/${configId}/diff?from=1&to=2`);
    expect(diff.lines.filter((l) => l.op !== 'eq').map((l) => [l.op, l.text])).toEqual([
      ['del', '  batch: {}'],
      ['add', '  batch:'],
      ['add', '    timeout: 5s'],
    ]);

    const plan = await h.api<FleetRolloutPlan>('POST', '/fleet/rollouts/plan', { configId, strategy: { canary: 0, batches: 1 } });
    expect(plan).toMatchObject({ version: 2, total: 3, excluded: [] });
    const started = await h.api<FleetRolloutDetail>('POST', '/fleet/rollouts', {
      name: 'v2 everywhere',
      configId,
      strategy: { canary: 0, batches: 1, waitSeconds: 0, requireData: false },
    });
    const id = started.rollout.id;
    expect(started.targets.map((t) => t.status)).toEqual(['applying', 'applying', 'applying']);
    expect(started.rollout.fromVersion).toBe(1);

    expect(await errorOf('DELETE', `/fleet/configs/${configId}`)).toEqual([409, 'Rollout "v2 everywhere" is still running; roll it back or let it finish first']);
    expect(await errorOf('POST', '/fleet/rollouts', { configId })).toEqual([409, 'Rollout "v2 everywhere" of roll-config is still running; finish or roll it back first']);
    expect(await errorOf('PUT', `/fleet/agents/${ids['roll-a']}/config`, { configId: null })).toEqual([
      409,
      'roll-a is part of a rollout in progress; let it finish or roll it back first',
    ]);
    expect(await errorOf('DELETE', `/fleet/agents/${ids['roll-a']}`)).toEqual([409, 'roll-a is part of a rollout in progress; let it finish or roll it back first']);

    const offer = await a.send();
    expect(utf8(offer.remoteConfig!.config['roll-config']!.body)).toContain('timeout: 5s');
    v2Id = hex(offer.remoteConfig!.configHash);
    expect(v2Id).not.toBe(v1Id);
    await a.apply(offer);
    await tick();

    const back = await h.api<FleetRolloutDetail>('POST', `/fleet/rollouts/${id}/rollback`);
    expect(back.rollout.status).toBe('rolled_back');
    expect(back.targets.map((t) => t.status)).toEqual(['rolled_back', 'rolled_back', 'rolled_back']);
    expect(back.events.map((e) => e.message)).toContain('Olive Owner rolled back the rollout; 3 agents put back on their previous configuration');
    expect(await agentNamed('roll-a')).toMatchObject({ config: { version: 1 }, desiredHash: v1Id, configState: 'pending' });
    expect(await agentNamed('roll-b')).toMatchObject({ config: null, desiredHash: EMPTY_HASH, configState: 'unmanaged' });
    expect(await agentNamed('roll-c')).toMatchObject({ config: { version: 1 }, configState: 'applied' });

    // The canary that took v2 gets v1 back on its next poll.
    const restored = await a.send();
    expect(hex(restored.remoteConfig!.configHash)).toBe(v1Id);
    expect(utf8(restored.remoteConfig!.config['roll-config']!.body)).not.toContain('timeout: 5s');

    expect(await errorOf('POST', `/fleet/rollouts/${id}/rollback`)).toEqual([409, 'The rollout is rolled back; roll out the previous version instead']);
    expect(await errorOf('POST', `/fleet/rollouts/${id}/pause`)).toEqual([409, 'The rollout is rolled back']);
  });

  it('refuses to roll out or assign a version with errors', async () => {
    const broken = await h.api<FleetConfigDetail & { newVersion: number | null; validation: FleetValidation }>('PATCH', `/fleet/configs/${configId}`, {
      body: COLLECTOR.replace('exporters: [otlphttp]', 'exporters: [nope]'),
    });
    expect(broken.newVersion).toBe(3);
    expect(broken.validation.valid).toBe(false);
    expect(broken.validation.issues.map((i) => i.message)).toContain('Exporter "nope" used by pipeline "traces" is not defined');
    expect(await errorOf('POST', '/fleet/rollouts', { configId, version: 3 })).toEqual([400, 'roll-config v3 has errors; fix them before rolling it out']);
    expect(await errorOf('PUT', `/fleet/agents/${ids['roll-c']}/config`, { configId, version: 3 })).toEqual([400, 'roll-config v3 has errors; fix them first']);

    // A valid version can be pinned directly once nothing is rolling out.
    const pinned = await h.api<FleetAgentDetail>('PUT', `/fleet/agents/${ids['roll-c']}/config`, { configId, version: 2 });
    expect(pinned.agent).toMatchObject({ config: { version: 2 }, configState: 'pending' });
    expect(pinned.desiredConfig).toContain('timeout: 5s');
    expect(v2Id).toBeTruthy();
  });
});

// ------------------------------------------------------------------------------ SDK remote configuration

describe('SDK remote configuration', () => {
  const POLL = '/v1/fleet/sdk-config?service=checkout&env=prod&sdk=opsvorn&language=nodejs&sdk_version=0.4.0&host=web-1';
  let etag = '';

  it('serves defaults to a new service and registers it', async () => {
    const res = await h.send('GET', POLL);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ service: 'checkout', env: 'prod', samplingRate: 1, logLevel: 'info', toggles: {}, config: null, etag: 'default' });
    expect(res.headers.etag).toBe('"default"');
    expect(res.headers['cache-control']).toBe('private, max-age=60');

    const agent = await agentNamed('checkout');
    expect(agent).toMatchObject({ kind: 'sdk', source: 'telemetry', env: 'prod', host: 'web-1', version: '0.4.0', configState: 'unmanaged', key: 'sdk:checkout|prod' });
    expect(await messages(`?agentId=${agent.id}`)).toEqual(['checkout (prod) asked for its remote configuration for the first time']);

    expect((await h.send('GET', POLL, undefined, { key: null })).statusCode).toBe(401);
    expect((await h.send('GET', '/v1/fleet/sdk-config?env=prod')).statusCode).toBe(400);
    expect(await errorOf('POST', `/fleet/agents/${agent.id}/restart`)).toEqual([400, 'checkout does not accept restart commands']);
    expect(await errorOf('POST', `/fleet/agents/${agent.id}/resend`)).toEqual([400, 'checkout fetches its configuration itself; only OpAMP agents are sent theirs']);
  });

  it('delivers assigned settings with an etag the SDK can revalidate', async () => {
    const created = await h.api<FleetConfigDetail & { validation: FleetValidation }>('POST', '/fleet/configs', {
      name: 'checkout-sdk',
      kind: 'sdk',
      body: 'sampling_rate: 0.25\nlog_level: debug\ntoggles:\n  beta: true\n',
    });
    expect(created.validation.valid).toBe(true);
    const agent = await agentNamed('checkout');
    const assigned = await h.api<FleetAgentDetail>('PUT', `/fleet/agents/${agent.id}/config`, { configId: created.config.id });
    expect(assigned.agent).toMatchObject({ config: { name: 'checkout-sdk', version: 1 }, configState: 'pending' });

    const res = await h.send('GET', POLL);
    const body = res.json() as FleetSdkConfigResponse;
    expect(body).toMatchObject({ samplingRate: 0.25, logLevel: 'debug', toggles: { beta: true }, config: { id: created.config.id, name: 'checkout-sdk', version: 1 } });
    etag = body.etag;
    expect(etag).toBe(assigned.agent.desiredHash);
    expect(res.headers.etag).toBe(`"${etag}"`);
    expect(await agentNamed('checkout')).toMatchObject({ configState: 'applied', remoteHash: etag });
    expect(await messages(`?agentId=${agent.id}&type=config_applied`)).toEqual(['checkout picked up checkout-sdk v1']);

    for (const tag of [`"${etag}"`, `W/"${etag}"`, '*', `"other", "${etag}"`]) {
      const cached = await h.send('GET', POLL, undefined, { headers: { 'if-none-match': tag } });
      expect(cached.statusCode, tag).toBe(304);
      expect(cached.body).toBe('');
    }
    expect((await h.send('GET', POLL, undefined, { headers: { 'if-none-match': '"default"' } })).statusCode).toBe(200);
  });
});

// ------------------------------------------------------------------------------ discovery and upgrades

describe('discovery and upgrade targets', () => {
  it('finds runners and instrumented services', async () => {
    await h.api('POST', '/locations', { id: 'eu-west', name: 'EU West', region: 'eu-west-1' });
    await writeSpans(h.opsvorn.ctx, [
      span({
        service: 'payments',
        host: 'pay-1',
        resourceAttributes: { 'telemetry.sdk.name': 'opentelemetry', 'telemetry.sdk.language': 'go', 'telemetry.sdk.version': '1.28.0' },
      }),
      // Traces Opsvorn writes about its own work come from no SDK anyone could manage.
      ...['opsvorn-synthetics', 'ci:acme/web', 'rpa:payouts'].map((service) => span({ service })),
    ]);
    // Listed by an earlier version.
    await h.opsvorn.ctx.db.insert(fleetAgents).values({ key: 'sdk:ci:acme/web|prod', kind: 'sdk', source: 'telemetry', name: 'ci:acme/web', service: 'ci:acme/web', env: 'prod' });
    const found = await h.api<{ sdks: number; runners: number; shippers: number }>('POST', '/fleet/discover');
    expect(found.sdks).toBe(1);
    for (const name of ['opsvorn-synthetics', 'ci:acme/web', 'rpa:payouts']) await expect(agentNamed(name)).rejects.toThrow('no agent named');
    expect(found.runners).toBeGreaterThanOrEqual(2);

    expect(await agentNamed('payments')).toMatchObject({
      kind: 'sdk',
      source: 'telemetry',
      key: 'sdk:payments|prod',
      host: 'pay-1',
      version: '1.28.0',
      configState: 'unsupported',
      health: 'healthy',
      attributes: { 'telemetry.sdk.name': 'opentelemetry', 'telemetry.sdk.language': 'go' },
    });
    expect(await agentNamed('EU West')).toMatchObject({ kind: 'runner', source: 'runner', key: 'runner:eu-west' });
    expect(await agentNamed('Local (server)')).toMatchObject({ kind: 'runner', key: 'runner:local', version: VERSION });
    expect(await messages('?type=discovered')).toEqual(
      expect.arrayContaining(['Discovered payments (prod) from its traces', 'Discovered runner EU West (private location)', 'Discovered the built-in runner (Local (server))']),
    );

    expect(await h.api('POST', '/fleet/discover')).toEqual({ sdks: 0, runners: 0, shippers: 0 });
  });

  it('counts the metrics a service sends', async () => {
    const send = (service: string) =>
      h.send('POST', '/v1/metrics', {
        resourceMetrics: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }, { key: 'deployment.environment.name', value: { stringValue: 'prod' } }] },
            scopeMetrics: [{ metrics: [{ name: 'payouts.sent', gauge: { dataPoints: [1, 2].map((n) => ({ timeUnixNano: `${Date.now() - n * 1000}000000`, asDouble: n })) } }] }],
          },
        ],
      });
    const tap = new FleetTap(h.opsvorn.ctx);
    tap.start();
    try {
      await tap.flush();
      expect((await send('payments')).statusCode).toBe(200);
      expect((await send('metrics-only')).statusCode).toBe(200);
      await tap.flush();
    } finally {
      tap.stop();
    }
    await h.api('POST', '/fleet/discover');
    expect((await agentNamed('payments')).signals).toMatchObject({ metrics: 2 });
    await expect(agentNamed('metrics-only')).rejects.toThrow('no agent named');
  });

  it('sets upgrade targets and shows who is behind', async () => {
    const target = await h.api<FleetTargetVersion>('PUT', `/fleet/targets/${encodeURIComponent('sdk:opentelemetry/go')}`, { version: '1.30.0', notes: 'Q3 baseline' });
    expect(target).toMatchObject({
      key: 'sdk:opentelemetry/go',
      version: '1.30.0',
      notes: 'Q3 baseline',
      agents: 1,
      behind: 1,
      running: [{ version: '1.28.0', count: 1, behind: true }],
      commands: [{ label: 'Go modules', command: 'go get go.opentelemetry.io/otel/sdk@v1.30.0' }],
    });
    expect(await agentNamed('payments')).toMatchObject({ targetVersion: '1.30.0', versionLag: { behind: true, minors: 2, label: '2 minor versions behind' } });
    expect((await h.api<FleetTargetVersion[]>('GET', '/fleet/targets')).map((t) => t.key)).toEqual(expect.arrayContaining(['collector', 'runner', 'sdk:opentelemetry/go']));

    expect(await errorOf('PUT', '/fleet/targets/kubernetes', { version: '1.0.0' })).toEqual([
      400,
      '"kubernetes" is not an upgrade target (use collector, agent, runner, sdk:<name>/<language> or shipper:<product>)',
    ]);
    expect(await errorOf('PUT', '/fleet/targets/collector', { version: 'latest' })).toEqual([400, '"latest" is not a version number']);
    await h.api('PUT', '/fleet/targets/collector', { version: '0.112.0' });
    expect(await agentNamed('roll-a')).toMatchObject({ targetVersion: '0.112.0', versionLag: { behind: true, minors: 2 } });
    expect((await h.apiRaw('DELETE', '/fleet/targets/collector')).statusCode).toBe(204);
    expect((await h.apiRaw('DELETE', '/fleet/targets/collector')).statusCode).toBe(404);
    expect((await agentNamed('roll-a')).targetVersion).toBeNull();
  });
});

// ------------------------------------------------------------------------------ alert rules

describe('alert rules', () => {
  let serviceId = '';
  let channelId = '';

  const fleetAlerts = () =>
    h.opsvorn.ctx.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.source, 'fleet'), like(alerts.dedupKey, 'fleet:%')));

  it('validates where a rule pages', async () => {
    serviceId = (await h.api<{ id: string }>('POST', '/services', { name: 'Telemetry pipeline' })).id;
    channelId = (await h.api<{ id: string }>('POST', '/channels', { name: 'Fleet news', type: 'webhook', config: { url: hookUrl } })).id;
    const rule = { name: 'Rejected configs', type: 'config_failed' };
    expect(await errorOf('POST', '/fleet/rules', { ...rule, action: 'page' })).toEqual([400, 'Choose the service to page']);
    expect(await errorOf('POST', '/fleet/rules', { ...rule, action: 'page', serviceId: randomUUID() })).toEqual([400, 'The service to page does not exist']);
    expect(await errorOf('POST', '/fleet/rules', { ...rule, channelIds: [randomUUID()] })).toEqual([400, 'One or more notification channels do not exist']);
    expect(await errorOf('POST', '/fleet/rules', { ...rule, action: 'notify' })).toEqual([400, 'Choose at least one channel to notify']);
  });

  it('pages when an agent rejects its configuration and resolves when it recovers', async () => {
    const rule = await h.api<FleetAlertRule>('POST', '/fleet/rules', {
      name: 'Rejected configs',
      type: 'config_failed',
      selector: { names: ['rules-*'] },
      action: 'page',
      serviceId,
      channelIds: [channelId],
      severity: 'high',
    });
    expect(rule).toMatchObject({ threshold: 0, action: 'page', serviceId, channelIds: [channelId], enabled: true, violations: [] });

    const agent = new FakeAgent('rules-a');
    await agent.register();
    const id = (await agentNamed('rules-a')).id;
    const config = await h.api<FleetConfigDetail>('POST', '/fleet/configs', { name: 'rules-config', kind: 'collector', selector: { names: ['rules-*'] }, variables: VARS, body: COLLECTOR });
    await h.api('PUT', `/fleet/agents/${id}/config`, { configId: config.config.id });
    const offer = await agent.send();
    await agent.report(offer.remoteConfig!.configHash, RemoteConfigStatuses.FAILED, { error: 'exporter otlphttp: connection refused' });

    hooks.length = 0;
    expect(await evaluateRules(h.opsvorn.ctx)).toEqual({ fired: 1, resolved: 0 });
    const message = 'rules-a rejected its configuration: exporter otlphttp: connection refused';
    const [alert] = await fleetAlerts();
    expect(alert).toMatchObject({ status: 'triggered', summary: `[Fleet] ${message}`, dedupKey: `fleet:${rule.id}:${id}`, serviceId });
    expect(hooks).toEqual([expect.objectContaining({ event: 'notice', state: 'triggered', title: 'Fleet: Rejected configs', text: message })]);
    const [listed] = (await h.api<FleetAlertRule[]>('GET', '/fleet/rules')).filter((r) => r.id === rule.id);
    expect(listed?.violations).toEqual([expect.objectContaining({ agentId: id, name: 'rules-a', fired: true, message })]);
    expect(await evaluateRules(h.opsvorn.ctx)).toEqual({ fired: 0, resolved: 0 });

    hooks.length = 0;
    await agent.report(offer.remoteConfig!.configHash, RemoteConfigStatuses.APPLIED);
    expect(await evaluateRules(h.opsvorn.ctx)).toEqual({ fired: 0, resolved: 1 });
    expect(hooks).toEqual([expect.objectContaining({ event: 'notice', state: 'resolved', title: 'Fleet: Rejected configs', text: 'rules-a is back to normal' })]);
    expect((await fleetAlerts()).map((x) => x.status)).toEqual(['resolved']);
    expect(await messages(`?agentId=${id}&type=alert_fired`)).toEqual([`Paged by rule "Rejected configs": ${message}`]);
  });

  it('notifies about SDKs that fall behind their upgrade target', async () => {
    await h.api('POST', '/fleet/rules', { name: 'SDKs behind', type: 'version_drift', selector: { kinds: ['sdk'] }, channelIds: [channelId] });
    hooks.length = 0;
    expect(await evaluateRules(h.opsvorn.ctx)).toEqual({ fired: 1, resolved: 0 });
    expect(hooks).toEqual([expect.objectContaining({ state: 'triggered', title: 'Fleet: SDKs behind', text: 'payments runs 1.28.0, 2 minor versions behind the target 1.30.0' })]);
    // Notify-only rules post to channels without paging.
    expect(await fleetAlerts()).toHaveLength(1);
  });
});

// ------------------------------------------------------------------------------ overview and access

describe('overview and access', () => {
  it('summarises the fleet', async () => {
    const o = await h.api<FleetOverview>('GET', '/fleet/overview');
    const { agents } = await h.api<FleetAgentList>('GET', '/fleet/agents');
    expect(o.total).toBe(agents.length);
    expect(o.byKind.collector.total).toBe(agents.filter((a) => a.kind === 'collector').length);
    expect(o.byKind.sdk.total).toBe(2);
    expect(Object.values(o.health).reduce((n, v) => n + v, 0)).toBe(o.total);
    // The per-kind cards add up to the "Need attention" and "Config drift" cards.
    const kinds = Object.values(o.byKind);
    expect(kinds.reduce((n, k) => n + k.problems, 0)).toBe(o.health.unhealthy + o.health.degraded + o.health.silent);
    expect(kinds.reduce((n, k) => n + k.configIssues, 0)).toBe((o.configStates.drifted ?? 0) + (o.configStates.failed ?? 0));
    expect(o.rollouts.map((r) => r.name)).toEqual(expect.arrayContaining(['v2 everywhere']));
    expect(o.violations).toBe(1);
    expect(o.events.length).toBeGreaterThan(0);
    expect((await h.api<FleetAgentList>('GET', '/fleet/agents?kind=sdk')).agents.map((a) => a.name).sort()).toEqual(['checkout', 'payments']);
  });

  it('lets viewers look but not change anything', async () => {
    const viewer = await h.addUser('Vera', 'viewer');
    expect((await h.apiRaw('GET', '/fleet/overview', undefined, viewer.cookie)).statusCode).toBe(200);
    const validation = await h.api<FleetValidation>('POST', '/fleet/configs/validate', { kind: 'collector', body: COLLECTOR, variables: VARS }, viewer.cookie);
    expect(validation.valid).toBe(true);
    const roll = await agentNamed('roll-a');
    expect((await h.apiRaw('POST', '/fleet/discover', undefined, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('PUT', `/fleet/agents/${roll.id}/config`, { configId: null }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/fleet/configs', { name: 'nope', kind: 'sdk', body: '' }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('GET', '/fleet/overview', undefined, '')).statusCode).toBe(401);
  });
});
