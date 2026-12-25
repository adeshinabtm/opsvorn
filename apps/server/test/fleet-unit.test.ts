// Fleet automation building blocks without a server: the hand-written OpAMP protobuf codec, agent
// descriptions, configuration templates and validation, selectors, versions and rollout batches.
import { describe, expect, it } from 'vitest';
import { describeAgent, effectiveConfigText, healthReport } from '../src/fleet/opamp';
import {
  capabilityNames,
  decodeAgentToServer,
  decodeServerToAgent,
  encodeAgentToServer,
  encodeServerToAgent,
  flattenAttributes,
  toKeyValues,
  type AgentToServer,
  type ComponentHealth,
  type ServerToAgent,
} from '../src/fleet/opamp-proto';
import { normalizeStrategy } from '../src/fleet/rollouts';
import { EMPTY_HASH, renderTemplate, sdkSettings, templateVariables, validateTemplate, versionHash } from '../src/fleet/template';
import { upgradeCommands, validTargetKey } from '../src/fleet/upgrades';
import {
  compareVersions,
  DEFAULT_ROLLOUT_STRATEGY,
  describeSelector,
  globMatch,
  lineDiff,
  matchesSelector,
  matchesVersion,
  planBatches,
  targetKey,
  targetKeyLabel,
  versionLag,
  type SelectorSubject,
} from '../src/shared/fleet';
import { ProtoError } from '../src/telemetry/intake/protobuf';

const bytes = (...b: number[]) => Uint8Array.from(b);
const text = (s: string) => new TextEncoder().encode(s);
const hex = (b: Uint8Array | undefined) => Buffer.from(b ?? new Uint8Array()).toString('hex');

const health = (p: Partial<ComponentHealth> = {}): ComponentHealth => ({
  healthy: false,
  startTimeUnixNano: 0n,
  lastError: '',
  status: '',
  statusTimeUnixNano: 0n,
  componentHealthMap: {},
  ...p,
});

describe('OpAMP protobuf', () => {
  it('round-trips a full AgentToServer message', () => {
    const msg: AgentToServer = {
      instanceUid: bytes(0x01, 0x90, 0x2f, 0x7a, 0, 0, 0x70, 0, 0x80, 0, 0, 0, 0, 0, 0, 0x42),
      sequenceNum: 7,
      agentDescription: {
        identifyingAttributes: [
          { key: 'service.name', value: 'otelcol-contrib' },
          { key: 'service.instance.id', value: 'gw-1' },
        ],
        nonIdentifyingAttributes: [
          { key: 'os.type', value: 'linux' },
          { key: 'flag.on', value: true },
          { key: 'flag.off', value: false },
          { key: 'count', value: 42 },
          { key: 'delta', value: -7 },
          { key: 'ratio', value: 1.5 },
          { key: 'list', value: ['a', 1] },
          { key: 'obj', value: { nested: 'yes', n: 2 } },
        ],
      },
      capabilities: 0x1c07,
      health: health({
        healthy: true,
        startTimeUnixNano: 1_700_000_000_000_000_000n,
        status: 'StatusOK',
        statusTimeUnixNano: 1_700_000_000_500_000_000n,
        componentHealthMap: {
          'pipeline:traces': health({
            status: 'StatusRecoverableError',
            lastError: 'exporter down',
            componentHealthMap: { 'exporter:otlphttp': health({ status: 'StatusRecoverableError', lastError: 'connection refused' }) },
          }),
        },
      }),
      effectiveConfig: { 'collector.yaml': { body: text('receivers: {}\n'), contentType: 'text/yaml' } },
      remoteConfigStatus: { lastRemoteConfigHash: bytes(0xab, 0xcd), status: 3, errorMessage: 'bad exporter' },
      packageStatuses: {
        packages: {
          otelcol: {
            name: 'otelcol',
            agentHasVersion: '0.110.0',
            agentHasHash: bytes(1, 2),
            serverOfferedVersion: '0.111.0',
            serverOfferedHash: bytes(3),
            status: 2,
            errorMessage: '',
          },
        },
        serverProvidedAllPackagesHash: bytes(9),
        errorMessage: '',
      },
      agentDisconnect: true,
      flags: 1,
      customCapabilities: ['io.opsvorn.restart'],
    };
    const decoded = decodeAgentToServer(encodeAgentToServer(msg));
    expect(decoded).toEqual(msg);
    expect(hex(decoded.instanceUid)).toBe('01902f7a000070008000000000000042');
    expect(Buffer.from(decoded.effectiveConfig!['collector.yaml']!.body).toString('utf8')).toBe('receivers: {}\n');
    expect(decoded.health!.componentHealthMap['pipeline:traces']!.componentHealthMap['exporter:otlphttp']!.lastError).toBe('connection refused');
  });

  it('decodes an empty message to defaults and skips unknown fields', () => {
    expect(decodeAgentToServer(new Uint8Array())).toEqual({ instanceUid: new Uint8Array(), sequenceNum: 0, capabilities: 0, flags: 0 });
    // Field 99 (varint), which a newer agent might send.
    const known = encodeAgentToServer({ instanceUid: bytes(7), sequenceNum: 3, capabilities: 1, flags: 0 });
    const decoded = decodeAgentToServer(Buffer.concat([known, Buffer.from([0x98, 0x06, 0x05])]));
    expect(decoded).toEqual({ instanceUid: bytes(7), sequenceNum: 3, capabilities: 1, flags: 0 });
  });

  it('rejects truncated messages', () => {
    expect(() => decodeAgentToServer(bytes(0x0a, 0x05, 1))).toThrow(ProtoError);
  });

  it('round-trips ServerToAgent messages', () => {
    const offer: ServerToAgent = {
      instanceUid: bytes(1, 2, 3),
      remoteConfig: { config: { '': { body: text('exporters: {}\n'), contentType: 'text/yaml' } }, configHash: bytes(0xde, 0xad) },
      flags: 1,
      capabilities: 0x17,
      agentIdentification: { newInstanceUid: bytes(9, 9) },
      command: { type: 0 },
    };
    expect(decodeServerToAgent(encodeServerToAgent(offer))).toEqual(offer);

    const refusal: ServerToAgent = {
      instanceUid: new Uint8Array(),
      errorResponse: { type: 2, errorMessage: 'Try again later', retryAfterNanoseconds: 30_000_000_000n },
      flags: 0,
      capabilities: 0,
    };
    expect(decodeServerToAgent(encodeServerToAgent(refusal))).toEqual(refusal);
  });

  it('names capabilities and flattens attributes', () => {
    expect(capabilityNames(0x1c07)).toEqual([
      'ReportsStatus',
      'AcceptsRemoteConfig',
      'ReportsEffectiveConfig',
      'AcceptsRestartCommand',
      'ReportsHealth',
      'ReportsRemoteConfig',
    ]);
    expect(capabilityNames(0)).toEqual([]);
    expect(
      flattenAttributes([
        { key: 'a', value: 'x' },
        { key: 'b', value: true },
        { key: 'c', value: 42 },
        { key: 'd', value: ['p', 1] },
        { key: 'e', value: { k: 'v' } },
        { key: 'f', value: null },
        { key: '', value: 'dropped' },
      ]),
    ).toEqual({ a: 'x', b: 'true', c: '42', d: '["p",1]', e: '{"k":"v"}' });
    expect(toKeyValues({ a: 'x', n: 1 })).toEqual([
      { key: 'a', value: 'x' },
      { key: 'n', value: 1 },
    ]);
  });
});

describe('OpAMP agent descriptions', () => {
  const uid = '0190a1b2c3d4e5f60718293a4b5c6d7e';

  it('recognises collectors and reads the standard attributes', () => {
    expect(
      describeAgent(
        {
          'service.name': 'otelcol-contrib',
          'service.version': '0.110.0',
          'host.name': 'gw-1',
          'os.type': 'linux',
          'host.arch': 'amd64',
          'deployment.environment.name': 'prod',
        },
        uid,
      ),
    ).toMatchObject({ kind: 'collector', name: 'gw-1', version: '0.110.0', host: 'gw-1', os: 'linux', arch: 'amd64', env: 'prod', service: 'otelcol-contrib' });
    expect(describeAgent({ 'service.name': 'io.opentelemetry.collector', 'k8s.pod.name': 'otel-7f9c', 'k8s.node.name': 'node-3' }, uid)).toMatchObject({
      kind: 'collector',
      name: 'otel-7f9c',
      host: 'node-3',
    });
  });

  it('classifies runners, SDKs and other agents', () => {
    expect(describeAgent({ 'opsvorn.location.id': 'eu-west', 'host.name': 'probe-1' }, uid)).toMatchObject({ kind: 'runner', name: 'probe-1' });
    expect(describeAgent({ 'service.name': 'opsvorn-runner' }, uid)).toMatchObject({ kind: 'runner', name: 'opsvorn-runner' });
    expect(describeAgent({ 'service.name': 'checkout', 'telemetry.sdk.language': 'nodejs', 'host.name': 'web-1', 'deployment.environment': 'staging' }, uid)).toMatchObject({
      kind: 'sdk',
      name: 'checkout',
      env: 'staging',
    });
    expect(describeAgent({ 'service.name': 'fluent-bit', 'service.instance.id': 'fb-1' }, uid)).toMatchObject({ kind: 'agent', name: 'fb-1' });
    expect(describeAgent({}, uid)).toMatchObject({ kind: 'agent', name: 'OpAMP agent 0190a1b2', service: null, version: null, host: null });
    // A declared kind and name win over everything that is inferred.
    expect(describeAgent({ 'opsvorn.fleet.kind': 'shipper', 'opsvorn.fleet.name': 'edge shipper', 'service.name': 'otelcol' }, uid)).toMatchObject({
      kind: 'shipper',
      name: 'edge shipper',
    });
    expect(describeAgent({ 'opsvorn.fleet.kind': 'spaceship', 'service.name': 'otelcol' }, uid).kind).toBe('collector');
    expect(describeAgent({ 'opsvorn.fleet.name': 'x'.repeat(300) }, uid).name).toHaveLength(200);
  });

  it('flattens component health and joins effective configuration files', () => {
    const report = healthReport(
      health({
        healthy: true,
        status: 'StatusOK',
        startTimeUnixNano: 1_700_000_000_000_000_000n,
        componentHealthMap: {
          'pipeline:traces': health({
            healthy: false,
            status: 'StatusRecoverableError',
            lastError: 'exporter down',
            componentHealthMap: { 'exporter:otlphttp': health({ healthy: false, status: 'StatusRecoverableError', lastError: 'connection refused' }) },
          }),
        },
      }),
    );
    expect(report).toEqual({
      status: 'StatusOK',
      lastError: '',
      startedAt: 1_700_000_000_000,
      components: {
        'pipeline:traces': { healthy: false, status: 'StatusRecoverableError', lastError: 'exporter down' },
        'pipeline:traces › exporter:otlphttp': { healthy: false, status: 'StatusRecoverableError', lastError: 'connection refused' },
      },
    });
    expect(healthReport(health()).startedAt).toBeNull();

    expect(effectiveConfigText({ 'config.yaml': { body: text('a: 1\n'), contentType: '' } })).toBe('a: 1\n');
    expect(
      effectiveConfigText({
        'z.yaml': { body: text('z: 1'), contentType: '' },
        'a.yaml': { body: text('a: 1'), contentType: '' },
      }),
    ).toBe('# --- a.yaml\na: 1\n# --- z.yaml\nz: 1');
  });
});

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

const issueList = (v: { issues: Array<{ level: string; line?: number; message: string }> }) => v.issues.map((i) => [i.level, i.line, i.message]);

describe('configuration templates', () => {
  it('lists, renders and hashes variables', () => {
    expect(templateVariables('{{ b }} {{a}} {{ b }} {{ agent.host }} {{ a b }} {{ _c-d }}')).toEqual(['b', 'a', '_c-d']);
    const { text: out, missing } = renderTemplate(
      'url: {{ opsvorn_url }}\nhost: {{agent.host}}\nzone: {{ zone }}\nbad: {{ agent.colour }}\nkeep: {{ a b }}\n',
      { opsvorn_url: 'http://127.0.0.1:4045' },
      { host: 'web-1\n  evil: true' },
    );
    // Agent values can't break out of their line.
    expect(out).toBe('url: http://127.0.0.1:4045\nhost: web-1   evil: true\nzone: \nbad: \nkeep: {{ a b }}\n');
    expect(missing).toEqual(['zone', 'agent.colour']);
    expect(versionHash('x', { a: '1', b: '2' })).toBe(versionHash('x', { b: '2', a: '1' }));
    expect(versionHash('x', { a: '1', b: '2' })).not.toBe(versionHash('x', { a: '1', b: '3' }));
    expect(versionHash('x', {})).not.toBe(versionHash('y', {}));
    expect(EMPTY_HASH).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('accepts a valid collector configuration', () => {
    expect(validateTemplate('collector', COLLECTOR, { opsvorn_url: 'http://127.0.0.1:4045' })).toEqual({ valid: true, issues: [], variables: ['opsvorn_url'] });
  });

  it('finds undefined and unused collector components', () => {
    const body = `receivers:
  otlp: {}
processors:
  batch: {}
exporters:
  debug: {}
extra: 1
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [otlphttp]
`;
    const v = validateTemplate('collector', body, {});
    expect(v.valid).toBe(false);
    expect(issueList(v)).toEqual([
      ['warning', 4, 'Processor "batch" is defined but not used'],
      ['warning', 6, 'Exporter "debug" is defined but not used'],
      ['warning', 7, 'Unknown top-level section "extra"'],
      ['error', 12, 'Exporter "otlphttp" used by pipeline "traces" is not defined'],
    ]);
  });

  it('requires the service section and a pipeline', () => {
    expect(validateTemplate('collector', 'receivers:\n  otlp: {}\n', {})).toEqual({
      valid: false,
      issues: [{ level: 'error', message: 'The "service" section is missing; it declares the pipelines' }],
      variables: [],
    });
    const v = validateTemplate('collector', 'receivers:\n  otlp: {}\nexporters:\n  debug: {}\nservice: {}\n', {});
    expect(v.valid).toBe(false);
    expect(v.issues).toContainEqual(expect.objectContaining({ level: 'error', line: 5, message: '"service.pipelines" must define at least one pipeline' }));
  });

  it('reports template expression errors with their lines', () => {
    const v = validateTemplate('sdk', 'log_level: "{{ agent.foo }}"\nsampling_rate: "{{ a b }}"\ntoggles:\n  beta: {{ x }}\n', {});
    expect(v.variables).toEqual(['x']);
    expect(issueList(v)).toEqual([
      ['error', 1, 'Unknown agent field "foo" (use agent.id, agent.name, agent.host, agent.env, agent.version, agent.os, agent.arch, agent.service, agent.kind)'],
      ['error', 1, '"log_level" must be one of debug, info, warn, error'],
      ['error', 2, 'Invalid template expression "{{ a b }}"'],
      ['error', 2, '"sampling_rate" must be a number between 0 and 1'],
      ['error', 4, 'Variable "x" is not defined'],
      ['error', 4, 'Toggle "beta" must be true or false'],
    ]);
    expect(issueList(validateTemplate('runner', 'concurrency: 4\nlabels:\n  team: "{{ team"\n', {}))).toEqual([['error', 3, 'Unclosed "{{" in template']]);
    expect(validateTemplate('runner', 'concurrency: 4\n', { region: 'eu' })).toEqual({
      valid: true,
      issues: [{ level: 'warning', message: 'Variable "region" is not used' }],
      variables: [],
    });
    expect(validateTemplate('sdk', '  \n', {})).toEqual({ valid: false, issues: [{ level: 'error', message: 'The configuration is empty' }], variables: [] });
  });

  it('validates SDK and runner settings', () => {
    expect(issueList(validateTemplate('sdk', 'sampling_rate: 2\nlog_level: loud\ntoggles:\n  beta: yes\ncolour: blue\n', {}))).toEqual([
      ['error', 1, '"sampling_rate" must be a number between 0 and 1'],
      ['error', 2, '"log_level" must be one of debug, info, warn, error'],
      ['error', 4, 'Toggle "beta" must be true or false'],
      ['warning', 5, 'Unknown SDK setting "colour" (SDKs read sampling_rate, log_level and toggles)'],
    ]);
    expect(validateTemplate('sdk', 'sampling_rate: 0.25\nlog_level: debug\ntoggles:\n  beta: true\n', {})).toEqual({ valid: true, issues: [], variables: [] });
    expect(issueList(validateTemplate('runner', 'concurrency: 0\nfoo: 1\n', {}))).toEqual([
      ['error', 1, '"concurrency" must be a whole number between 1 and 256'],
      ['warning', 2, 'Unknown runner setting "foo"'],
    ]);
  });

  it('reports YAML syntax errors and duplicate keys', () => {
    const broken = validateTemplate('runner', 'concurrency: [1\n', {});
    expect(broken.valid).toBe(false);
    expect(broken.issues[0]).toMatchObject({ level: 'error' });
    const dup = validateTemplate('runner', 'concurrency: 1\nconcurrency: 2\n', {});
    expect(dup.valid).toBe(false);
    expect(dup.issues.some((i) => i.level === 'error' && /unique/i.test(i.message))).toBe(true);
  });

  it('reads SDK settings, dropping invalid values', () => {
    expect(sdkSettings('sampling_rate: 0.5\nlog_level: warn\ntoggles:\n  a: true\n  b: "no"\n')).toEqual({ samplingRate: 0.5, logLevel: 'warn', toggles: { a: true } });
    expect(sdkSettings('sampling_rate: 3\nlog_level: loud\n')).toEqual({ toggles: {} });
    expect(sdkSettings('- a\n')).toEqual({ toggles: {} });
    expect(sdkSettings('')).toEqual({ toggles: {} });
  });
});

const subject = (p: Partial<SelectorSubject> = {}): SelectorSubject => ({
  kind: 'collector',
  name: 'gw-1',
  env: 'prod',
  host: 'gw-1.acme.internal',
  service: 'otelcol-contrib',
  version: '0.110.0',
  tags: {},
  ...p,
});

describe('selectors and versions', () => {
  it('matches globs case-insensitively', () => {
    expect(globMatch('*', 'anything')).toBe(true);
    expect(globMatch('', 'anything')).toBe(true);
    expect(globMatch('GW-*', 'gw-1')).toBe(true);
    expect(globMatch('gw-?', 'gw-1')).toBe(false);
    expect(globMatch('gw-?', 'gw-?')).toBe(true);
    expect(globMatch('*.acme.*', 'gw-1.acme.internal')).toBe(true);
    expect(globMatch('a.c', 'abc')).toBe(false);
  });

  it('compares versions', () => {
    expect(matchesVersion('', null)).toBe(true);
    expect(matchesVersion('<1.5.0', null)).toBe(false);
    expect(matchesVersion('<1.5.0', '1.4.9')).toBe(true);
    expect(matchesVersion('<1.5.0', '1.5.0')).toBe(false);
    expect(matchesVersion('<=1.5.0', '1.5.0')).toBe(true);
    expect(matchesVersion('>=0.110', 'v0.110.0')).toBe(true);
    expect(matchesVersion('>0.110', '0.110.0')).toBe(false);
    expect(matchesVersion('1.4.0', '1.4.0')).toBe(true);
    expect(matchesVersion('=1.4.0', '1.4.1')).toBe(false);
    expect(matchesVersion('==1.4.0', '1.4.0')).toBe(true);
    expect(matchesVersion('!=1.4.0', '1.4.0')).toBe(false);
    expect(matchesVersion('1.4.*', 'v1.4.7')).toBe(true);
    expect(matchesVersion('!=1.4.*', '1.5.0')).toBe(true);
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1);
    expect(compareVersions('v2.0', '2.0.0')).toBe(0);
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBe(-1);
  });

  it('matches selectors', () => {
    expect(matchesSelector(subject(), null)).toBe(true);
    expect(matchesSelector(subject(), {})).toBe(true);
    expect(matchesSelector(subject(), { kinds: ['collector', 'agent'] })).toBe(true);
    expect(matchesSelector(subject(), { kinds: ['sdk'] })).toBe(false);
    expect(matchesSelector(subject(), { envs: ['staging', 'prod'] })).toBe(true);
    expect(matchesSelector(subject(), { envs: ['*'] })).toBe(true);
    expect(matchesSelector(subject({ env: null }), { envs: ['*'] })).toBe(false);
    expect(matchesSelector(subject({ env: null }), { envs: [''] })).toBe(true);
    expect(matchesSelector(subject(), { hosts: ['*.acme.internal'], names: ['gw-*'], services: ['otelcol*'] })).toBe(true);
    expect(matchesSelector(subject(), { hosts: ['db-*'] })).toBe(false);
    expect(matchesSelector(subject(), { version: '>=0.110' })).toBe(true);
    expect(matchesSelector(subject({ version: null }), { version: '>=0.110' })).toBe(false);
    expect(matchesSelector(subject({ tags: { role: 'gateway' } }), { tags: { role: 'gate*' } })).toBe(true);
    expect(matchesSelector(subject({ attributes: { 'k8s.cluster.name': 'eu-1' } }), { tags: { 'k8s.cluster.name': 'eu-*' } })).toBe(true);
    expect(matchesSelector(subject(), { tags: { role: 'gateway' } })).toBe(false);
  });

  it('describes selectors', () => {
    expect(describeSelector(null)).toBe('All agents');
    expect(describeSelector({})).toBe('All agents');
    expect(
      describeSelector({ kinds: ['collector', 'agent'], envs: ['prod', 'staging'], services: ['api'], hosts: ['gw-*'], names: ['n'], tags: { role: 'gateway' }, version: '<0.110' }),
    ).toBe('Collector or OpAMP agent · env prod, staging · service api · host gw-* · name n · role=gateway · version <0.110');
  });

  it('measures how far a version is behind its target', () => {
    expect(versionLag(null, '1.0.0')).toBeNull();
    expect(versionLag('1.0.0', null)).toBeNull();
    expect(versionLag('1.5.0', '1.5.0')).toEqual({ behind: false, minors: 0, label: 'Up to date' });
    expect(versionLag('1.6.0', '1.5.0')).toEqual({ behind: false, minors: 0, label: 'Up to date' });
    expect(versionLag('1.5.0', '3.0.0')).toEqual({ behind: true, minors: 99, label: '2 major versions behind' });
    expect(versionLag('1.28.0', '1.30.0')).toEqual({ behind: true, minors: 2, label: '2 minor versions behind' });
    expect(versionLag('1.30.0', '1.30.2')).toEqual({ behind: true, minors: 0, label: 'Patch behind' });
  });

  it('derives upgrade target keys and commands', () => {
    expect(targetKey({ kind: 'sdk', attributes: { 'telemetry.sdk.name': 'opentelemetry', 'telemetry.sdk.language': 'go' } })).toBe('sdk:opentelemetry/go');
    expect(targetKey({ kind: 'sdk', attributes: {} })).toBe('sdk:unknown/unknown');
    expect(targetKey({ kind: 'shipper', attributes: { shipper: 'opsvorn-agent' } })).toBe('shipper:opsvorn-agent');
    expect(targetKey({ kind: 'collector', attributes: {} })).toBe('collector');
    expect(targetKeyLabel('sdk:opentelemetry/go')).toBe('SDK · opentelemetry/go');
    expect(targetKeyLabel('collector')).toBe('Collector');

    expect(validTargetKey('collector')).toBe(true);
    expect(validTargetKey('sdk:opentelemetry/go')).toBe(true);
    expect(validTargetKey('shipper:opsvorn-agent')).toBe(true);
    expect(validTargetKey('sdk:')).toBe(false);
    expect(validTargetKey('sdk:a b')).toBe(false);
    expect(validTargetKey('database')).toBe(false);

    const BASE = 'https://opsvorn.example.com';
    expect(upgradeCommands('collector', 'v0.111.0', BASE).map((c) => [c.label, c.command])).toEqual([
      ['Docker', 'docker pull otel/opentelemetry-collector-contrib:0.111.0'],
      ['Helm', 'helm upgrade otel-collector open-telemetry/opentelemetry-collector --reuse-values --set image.tag=0.111.0'],
    ]);
    expect(upgradeCommands('sdk:opentelemetry/go', '1.30.0', BASE)).toEqual([{ label: 'Go modules', command: 'go get go.opentelemetry.io/otel/sdk@v1.30.0' }]);
    expect(upgradeCommands('sdk:opentelemetry/go', null, BASE)).toEqual([{ label: 'Go modules', command: 'go get go.opentelemetry.io/otel/sdk@v<version>' }]);
    expect(upgradeCommands('sdk:opsvorn/nodejs', '1.5.0', BASE)).toEqual([
      { label: 'npm', command: `npm install ${BASE}/sdk/node/latest.tgz` },
      { label: 'pnpm', command: `pnpm add ${BASE}/sdk/node/latest.tgz` },
    ]);
    expect(upgradeCommands('sdk:acme/cobol', '1.0.0', BASE)).toEqual([]);
    expect(upgradeCommands('shipper:fluentd', '1.0.0', BASE)).toEqual([]);
  });
});

describe('rollout batches', () => {
  it('splits agents into a canary and even batches', () => {
    expect(planBatches(3, { canary: 1, canaryUnit: 'agents', batches: 3 })).toEqual([1, 1, 1]);
    expect(planBatches(3, { canary: 1, canaryUnit: 'agents', batches: 2 })).toEqual([1, 2]);
    expect(planBatches(3, { canary: 0, canaryUnit: 'agents', batches: 1 })).toEqual([3]);
    expect(planBatches(0, { canary: 1, canaryUnit: 'agents', batches: 3 })).toEqual([]);
    expect(planBatches(10, { canary: 10, canaryUnit: 'percent', batches: 4 })).toEqual([1, 3, 3, 3]);
    expect(planBatches(2, { canary: 1, canaryUnit: 'agents', batches: 5 })).toEqual([1, 1]);
    expect(planBatches(5, { canary: 5, canaryUnit: 'agents', batches: 3 })).toEqual([2, 2, 1]);
  });

  it('normalizes rollout strategies', () => {
    expect(normalizeStrategy(null)).toEqual(DEFAULT_ROLLOUT_STRATEGY);
    expect(normalizeStrategy({ canary: Number.NaN, batches: 'x' as unknown as number })).toEqual(DEFAULT_ROLLOUT_STRATEGY);
    expect(
      normalizeStrategy({ canary: 250, canaryUnit: 'percent', batches: 50, waitSeconds: -5, applyTimeoutSeconds: 1, maxFailures: 2.6, autoRollback: false, requireData: false }),
    ).toEqual({ canary: 100, canaryUnit: 'percent', batches: 20, waitSeconds: 0, applyTimeoutSeconds: 10, maxFailures: 3, autoRollback: false, requireData: false });
  });
});

describe('line diff', () => {
  it('diffs configuration versions line by line', () => {
    expect(lineDiff('a\nb\nc', 'a\nx\nc')).toEqual([
      { op: 'eq', text: 'a', a: 1, b: 1 },
      { op: 'del', text: 'b', a: 2 },
      { op: 'add', text: 'x', b: 2 },
      { op: 'eq', text: 'c', a: 3, b: 3 },
    ]);
    expect(lineDiff('', 'a')).toEqual([{ op: 'add', text: 'a', b: 1 }]);
    expect(lineDiff('a\r\nb', 'a\nb')).toEqual([
      { op: 'eq', text: 'a', a: 1, b: 1 },
      { op: 'eq', text: 'b', a: 2, b: 2 },
    ]);
  });
});
