// Fluent Forward: the record mapping (Kubernetes, Docker, journald, trace ids, levels, times), the
// Message/Forward/PackedForward modes over TCP and TLS, acks, the shared key handshake, heartbeats,
// limits, the ingest key and the listener lifecycle.
import { createHash, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { localHostName } from '../src/telemetry/hosts/collect';
import { intakeListeners } from '../src/telemetry/intake/listeners';
import { type FluentConfig, FluentListener, fluentService, fluentSettings } from '../src/telemetry/wire/fluent';
import { eventTime, fluentLog, isGroupMarker, parseImage, plainValue, serviceFromTag } from '../src/telemetry/wire/fluent-convert';
import { listenerStatus, parseAllowList, setListenerStatus } from '../src/telemetry/wire/listener-util';
import { decodeMsgpack, encodeMsgpack, MsgpackExt, MsgpackFramer, type MsgpackValue } from '../src/telemetry/wire/msgpack';
import { bootIntake, type Harness } from './intake-helpers';
import { stores } from './intake-stores';
import { selfSignedCert } from './wire-helpers';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));

const MB = 1024 * 1024;
const SECOND = Date.parse('2026-12-14T10:00:00Z');
const T = SECOND / 1000;
const NOW = SECOND + 3_600_000;
const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), `../test-results/wire-fluent-${process.pid}`);

/** Fluent's EventTime (extension 0): seconds and nanoseconds. */
function fluentTime(sec: number, nsec = 0): MsgpackExt {
  const b = Buffer.alloc(8);
  if (sec < 0) b.writeInt32BE(sec, 0);
  else b.writeUInt32BE(sec, 0);
  b.writeUInt32BE(nsec, 4);
  return new MsgpackExt(0, b);
}

/** The MessagePack timestamp extension (-1) in its 32, 64 and 96-bit forms. */
function timestampExt(sec: number, nsec: number, bits: 32 | 64 | 96): MsgpackExt {
  const b = Buffer.alloc(bits / 8);
  if (bits === 32) b.writeUInt32BE(sec, 0);
  else if (bits === 64) {
    b.writeUInt32BE(nsec * 4, 0);
    b.writeUInt32BE(sec, 4);
  } else {
    b.writeUInt32BE(nsec, 0);
    b.writeBigInt64BE(BigInt(sec), 4);
  }
  return new MsgpackExt(-1, b);
}

/** A str32 value holding raw bytes (older out_forward sends packed entries as str rather than bin). */
function str32(payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head[0] = 0xdb;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

const sha512 = (...parts: Array<string | Buffer>): string => {
  const h = createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest('hex');
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A forward output: writes MessagePack messages and parses the server's replies. */
class Client {
  readonly replies: MsgpackValue[] = [];
  readonly closed: Promise<void>;
  /** The server ended its side of the connection. */
  ended = false;
  private pending = Buffer.alloc(0);
  private readonly framer = new MsgpackFramer();

  constructor(readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.pending = Buffer.concat([this.pending, chunk]);
      for (let end = this.framer.next(this.pending, this.pending.length); end >= 0; end = this.framer.next(this.pending, this.pending.length)) {
        this.replies.push(decodeMsgpack(this.pending.subarray(0, end)));
        this.framer.consumed(end);
        this.pending = this.pending.subarray(end);
      }
    });
    socket.on('end', () => (this.ended = true));
    socket.on('error', () => {});
    this.closed = new Promise((resolve) => socket.once('close', () => resolve()));
  }

  send(...messages: unknown[]): void {
    this.socket.write(Buffer.concat(messages.map((m) => encodeMsgpack(m))));
  }

  async next(n: number): Promise<MsgpackValue[]> {
    await vi.waitFor(() => expect(this.replies.length).toBeGreaterThanOrEqual(n), { timeout: 5000 });
    return this.replies.splice(0, n);
  }

  async reply(): Promise<MsgpackValue> {
    return (await this.next(1))[0]!;
  }

  /** Resolves once the connection is closed; fails when it is still open after `ms`. */
  async closedWithin(ms = 5000): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the connection is still open after ${ms} ms`)), ms);
    });
    await Promise.race([this.closed, late]).finally(() => clearTimeout(timer));
  }
}

interface Credentials {
  sharedKey: string;
  hostname?: string;
  username?: string;
  password?: string;
}

/** The client side of HELO/PING/PONG, as out_forward and the fluent-logger libraries run it. */
async function handshake(c: Client, creds: Credentials) {
  const helo = (await c.reply()) as [string, Record<string, MsgpackValue>];
  const nonce = helo[1].nonce as Buffer;
  const auth = helo[1].auth;
  const salt = randomBytes(16).toString('hex');
  const hostname = creds.hostname ?? 'web-1';
  const username = creds.username ?? '';
  const passwordDigest = Buffer.isBuffer(auth) && auth.length ? sha512(auth, username, creds.password ?? '') : '';
  c.send(['PING', hostname, salt, sha512(salt, hostname, nonce, creds.sharedKey), username, passwordDigest]);
  return { helo, nonce, salt, pong: (await c.reply()) as MsgpackValue[] };
}

let h: Harness;
const listeners: FluentListener[] = [];
const clients: Client[] = [];
const udpSockets: dgram.Socket[] = [];

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
  rmSync(TEST_DIR, { recursive: true, force: true });
});

beforeEach(() => stores.reset());

afterEach(async () => {
  for (const c of clients.splice(0)) c.socket.destroy();
  for (const s of udpSockets.splice(0)) s.close();
  await Promise.all(listeners.splice(0).map((l) => l.stop()));
  setListenerStatus('fluent', null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const config = (over: Partial<FluentConfig> = {}): FluentConfig => ({
  host: '127.0.0.1',
  port: 0,
  tls: null,
  sharedKey: null,
  user: null,
  key: null,
  allowUnauthenticated: false,
  allowList: null,
  hostname: 'opsvorn-test',
  maxMessageBytes: MB,
  maxDecompressedBytes: 4 * MB,
  maxInflightBytes: 8 * MB,
  maxConnections: 100,
  idleTimeoutMs: 0,
  handshakeTimeoutMs: 2000,
  flushIntervalMs: 20,
  ...over,
});

async function started(over: Partial<FluentConfig> = {}, graceMs?: number): Promise<FluentListener> {
  const listener = new FluentListener(h.opsvorn.ctx, config(over), graceMs);
  listeners.push(listener);
  await listener.start();
  return listener;
}

/** A TCP client, or a TLS client trusting `ca`; `allowHalfOpen` (TCP) keeps our side open after the server ends. */
async function connect(port: number, opts: { ca?: string; allowHalfOpen?: boolean } = {}): Promise<Client> {
  const socket = opts.ca ? tls.connect({ host: '127.0.0.1', port, ca: opts.ca }) : net.connect({ host: '127.0.0.1', port, allowHalfOpen: opts.allowHalfOpen });
  const client = new Client(socket);
  clients.push(client);
  await once(socket, opts.ca ? 'secureConnect' : 'connect');
  return client;
}

function udpClient(): dgram.Socket {
  const socket = dgram.createSocket('udp4');
  udpSockets.push(socket);
  return socket;
}

const messages = () => stores.logs.map((l) => l.message);

async function fluentUsage() {
  const usage = await h.api<{ bySource: Array<{ key: string; count: number; rejected: number; signals: string[] }> }>('GET', '/telemetry/usage');
  return usage.bySource.find((u) => u.key === 'fluent') ?? { count: 0, rejected: 0, signals: [] };
}

describe('Fluent Forward settings', () => {
  it('is off unless OPSVORN_FLUENT_PORT is set, with production defaults otherwise', () => {
    expect(fluentSettings({})).toEqual({ config: null, error: null, host: '127.0.0.1', port: null });
    const { config: defaults, error } = fluentSettings({ OPSVORN_FLUENT_PORT: '24224' });
    expect(error).toBeNull();
    expect(defaults).toMatchObject({
      host: '127.0.0.1',
      port: 24224,
      tls: null,
      sharedKey: null,
      user: null,
      key: null,
      allowUnauthenticated: false,
      allowList: null,
      hostname: `opsvorn-${localHostName()}`,
      maxMessageBytes: 16 * MB,
      maxDecompressedBytes: 64 * MB,
      maxInflightBytes: 256 * MB,
      maxConnections: 1024,
      idleTimeoutMs: 0,
    });
    expect(fluentSettings({ OPSVORN_FLUENT_PORT: 'forward' }).error).toBe('OPSVORN_FLUENT_PORT must be a port number between 1 and 65535 (got "forward")');
  });

  it('reads TLS, the shared key, credentials and limits', () => {
    const { config: c } = fluentSettings({
      OPSVORN_FLUENT_PORT: '24224',
      OPSVORN_FLUENT_TLS_CERT: '/etc/opsvorn/fluent.crt',
      OPSVORN_FLUENT_TLS_KEY: '/etc/opsvorn/fluent.key',
      OPSVORN_FLUENT_SHARED_KEY: ' s3cret ',
      OPSVORN_FLUENT_USERNAME: 'fluent',
      OPSVORN_FLUENT_PASSWORD: 'pass word',
      OPSVORN_FLUENT_HOSTNAME: 'logs.example.com',
      OPSVORN_FLUENT_ALLOW_CIDRS: '10.0.0.0/8',
      OPSVORN_FLUENT_MAX_MESSAGE_MB: '64',
      OPSVORN_FLUENT_MAX_DECOMPRESSED_MB: '32',
      OPSVORN_FLUENT_MAX_INFLIGHT_MB: '100',
      OPSVORN_FLUENT_MAX_CONNECTIONS: '50',
      OPSVORN_FLUENT_IDLE_TIMEOUT_S: '300',
    });
    expect(c).toMatchObject({
      tls: { certFile: '/etc/opsvorn/fluent.crt', keyFile: '/etc/opsvorn/fluent.key' },
      sharedKey: 's3cret',
      user: { username: 'fluent', password: 'pass word' },
      hostname: 'logs.example.com',
      // Decompressed chunks may be as large as messages, and two messages fit in flight.
      maxMessageBytes: 64 * MB,
      maxDecompressedBytes: 64 * MB,
      maxInflightBytes: 128 * MB,
      maxConnections: 50,
      idleTimeoutMs: 300_000,
    });
    expect(c?.allowList?.ranges).toEqual(['10.0.0.0/8']);
    expect(fluentSettings({ OPSVORN_FLUENT_PORT: '24224', OPSVORN_FLUENT_MAX_MESSAGE_MB: 'lots' }).config?.maxMessageBytes).toBe(16 * MB);
  });

  it('names what is missing or invalid', () => {
    const base = { OPSVORN_FLUENT_PORT: '24224' };
    expect(fluentSettings({ ...base, OPSVORN_FLUENT_TLS_CERT: '/etc/opsvorn/fluent.crt' }).error).toBe(
      'Set both OPSVORN_FLUENT_TLS_CERT and OPSVORN_FLUENT_TLS_KEY (PEM files) to serve Fluent Forward over TLS',
    );
    expect(fluentSettings({ ...base, OPSVORN_FLUENT_SHARED_KEY: 'k', OPSVORN_FLUENT_USERNAME: 'fluent' }).error).toBe(
      'Set both OPSVORN_FLUENT_USERNAME and OPSVORN_FLUENT_PASSWORD to require client credentials',
    );
    expect(fluentSettings({ ...base, OPSVORN_FLUENT_USERNAME: 'fluent', OPSVORN_FLUENT_PASSWORD: 'p' }).error).toBe(
      'OPSVORN_FLUENT_USERNAME and OPSVORN_FLUENT_PASSWORD need OPSVORN_FLUENT_SHARED_KEY: credentials are checked during the shared key handshake',
    );
    expect(fluentSettings({ ...base, OPSVORN_FLUENT_ALLOW_CIDRS: '10.0.0.0/8, office' }).error).toBe('OPSVORN_FLUENT_ALLOW_CIDRS: "office" is not an IP address or CIDR range');
  });

  it('binds beyond loopback only with an ingest key and the shared key or an explicit opt-out', () => {
    const open = { OPSVORN_FLUENT_PORT: '24224', OPSVORN_FLUENT_HOST: '0.0.0.0' };
    expect(fluentSettings(open)).toEqual({
      config: null,
      host: '0.0.0.0',
      port: 24224,
      error:
        'Fluent Forward binds to 0.0.0.0, beyond this machine: set OPSVORN_FLUENT_SHARED_KEY to the shared_key of your forward outputs (or OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED=true to accept logs from anyone who can reach it), and OPSVORN_FLUENT_INGEST_KEY to the ingest key its logs are attributed to',
    });
    expect(fluentSettings({ ...open, OPSVORN_FLUENT_SHARED_KEY: 'k' }).error).toBe(
      'Fluent Forward binds to 0.0.0.0, beyond this machine: set OPSVORN_FLUENT_INGEST_KEY to the ingest key its logs are attributed to',
    );
    expect(fluentSettings({ ...open, OPSVORN_FLUENT_SHARED_KEY: 'k', OPSVORN_FLUENT_INGEST_KEY: 'vgi_x' }).config).toMatchObject({ host: '0.0.0.0', sharedKey: 'k', key: 'vgi_x' });
    expect(fluentSettings({ ...open, OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED: 'true', OPSVORN_FLUENT_INGEST_KEY: 'vgi_x' }).config).toMatchObject({
      allowUnauthenticated: true,
      sharedKey: null,
    });
    expect(fluentSettings({ ...open, OPSVORN_FLUENT_HOST: '::1' }).error).toBeNull();
  });
});

describe('Fluent records', () => {
  const at = (ms: number | null, wholeSeconds = false) => ({ ms, wholeSeconds });
  const convert = (record: Record<string, unknown>, tag = 'app.web', time = at(SECOND)) => fluentLog({ tag, time, record }, {}, NOW);

  it('maps Kubernetes metadata to tags, the service, env and host, and merges JSON lines', () => {
    const pod = 'checkout-7d9f8b6c5-x2x4z';
    const id = 'a1'.repeat(32);
    const tag = `kube.var.log.containers.${pod}_shop_checkout-${id}.log`;
    const kubernetes = {
      pod_name: pod,
      namespace_name: 'shop',
      host: 'node-a1',
      container_name: 'checkout',
      docker_id: id,
      container_image: `registry.acme.dev:5000/shop/checkout:1.4.2@sha256:${'f'.repeat(64)}`,
      labels: { app: 'checkout', 'pod-template-hash': '7d9f8b6c5', 'app.kubernetes.io/part-of': 'acme-shop', 'tags.datadoghq.com/env': 'prod', 'tags.datadoghq.com/version': '1.4.2' },
    };
    const log = convert(
      {
        log: '{"level":"warn","msg":"payment slow","trace_id":"4BF92F3577B34DA6A3CE929D0E0E4736","span_id":"00f067aa0ba902b7","cart":{"items":3}}\n',
        stream: 'stdout',
        time: '2026-12-14T10:00:00.123Z',
        kubernetes: { ...kubernetes, annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"env":"secret"}' } },
      },
      tag,
      at(SECOND, true),
    );
    expect(log).toMatchObject({
      timestamp: SECOND + 123,
      status: 'warn',
      message: 'payment slow',
      service: 'checkout',
      env: 'prod',
      host: 'node-a1',
      source: 'checkout',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
    });
    expect(log.tags).toEqual({
      kube_namespace: 'shop',
      pod_name: pod,
      kube_container_name: 'checkout',
      container_name: 'checkout',
      container_id: id,
      image_name: 'registry.acme.dev:5000/shop/checkout',
      short_image: 'checkout',
      image_tag: '1.4.2',
      version: '1.4.2',
      kube_app_part_of: 'acme-shop',
      kube_deployment: 'checkout',
      kube_replica_set: 'checkout-7d9f8b6c5',
    });
    // Annotations are dropped; the line's own fields join the record.
    expect(log.attributes).toEqual({
      trace_id: '4BF92F3577B34DA6A3CE929D0E0E4736',
      span_id: '00f067aa0ba902b7',
      cart: { items: 3 },
      stream: 'stdout',
      kubernetes,
      fluent: { tag },
    });
  });

  it('reads Kubernetes log file tags, the Docker log driver and journald', () => {
    const id = 'b2'.repeat(32);
    const tail = convert({ log: '10.0.0.7 - "GET /cart HTTP/1.1" 200\n', stream: 'stderr' }, `kube.var.log.containers.web-5f7c9_shop_nginx-${id}.log`);
    expect(tail).toMatchObject({ message: '10.0.0.7 - "GET /cart HTTP/1.1" 200', status: 'error', service: 'nginx' });
    expect(tail.tags).toEqual({ pod_name: 'web-5f7c9', kube_namespace: 'shop', kube_container_name: 'nginx', container_name: 'nginx', container_id: id });

    const dockerTag = `docker.${id.slice(0, 12)}`;
    const docker = convert({ container_id: id, container_name: '/storefront', source: 'stdout', log: 'listening on :8080' }, dockerTag);
    expect(docker).toMatchObject({ message: 'listening on :8080', status: 'info', service: 'storefront', source: null, tags: { container_name: 'storefront', container_id: id } });
    expect(docker.attributes).toEqual({ stream: 'stdout', fluent: { tag: dockerTag } });
    // A level in the line wins over the stream.
    expect(convert({ source: 'stderr', log: '{"level":"info","msg":"migrated"}' }, dockerTag)).toMatchObject({ status: 'info', message: 'migrated' });

    const journal = convert({ MESSAGE: 'Started nginx.service', PRIORITY: '3', _SYSTEMD_UNIT: 'nginx.service', _HOSTNAME: 'web-1', _TRANSPORT: 'journal' }, 'systemd.journal');
    expect(journal).toMatchObject({ message: 'Started nginx.service', status: 'error', service: 'nginx', host: 'web-1', source: 'journald' });
    expect(convert({ MESSAGE: 'Accepted publickey', SYSLOG_IDENTIFIER: 'sshd', _SYSTEMD_UNIT: 'ssh.service' }, 'journal').service).toBe('sshd');
  });

  it('links Datadog and OpenTelemetry trace ids', () => {
    const dd = convert({ message: 'charged', 'dd.trace_id': '1234567890123456789', 'dd.span_id': '987654321', 'dd.service': 'payments', 'dd.env': 'prod', 'dd.version': '2.1.0' });
    expect(dd).toMatchObject({ traceId: '0000000000000000112210f47de98115', spanId: '000000003ade68b1', service: 'payments', env: 'prod', tags: { version: '2.1.0' } });
    const nested = convert({ msg: 'charged', dd: { trace_id: '1234567890123456789', span_id: '987654321', service: 'payments', env: 'staging', version: '2.1.0' } });
    expect(nested).toMatchObject({ traceId: dd.traceId, spanId: dd.spanId, service: 'payments', env: 'staging', tags: { version: '2.1.0' } });
    expect(convert({ message: 'x', trace_id: '0x4BF92F3577B34DA6A3CE929D0E0E4736', span_id: '00F067AA0BA902B7' })).toMatchObject({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
    });
    expect(convert({ message: 'x', trace: { id: 'not an id' } }).traceId).toBeNull();
  });

  it('reads levels from level, severity, ECS and pino fields before falling back to the stream', () => {
    const status = (record: Record<string, unknown>) => convert({ message: 'x', ...record }).status;
    expect([
      status({ level: 50 }),
      status({ level: 30, stream: 'stderr' }),
      status({ severity: 'WARNING' }),
      status({ 'log.level': 'error' }),
      status({ log: { level: 'debug', logger: 'app' } }),
      status({ levelname: 'CRITICAL' }),
      status({ level: 'loud', stream: 'stderr' }),
      status({ stream: 'stderr' }),
      status({}),
    ]).toEqual(['error', 'info', 'warn', 'error', 'debug', 'critical', 'error', 'error', 'info']);
    expect(convert({ message: 'x', log: { level: 'debug', logger: 'app' } }).attributes.log).toEqual({ logger: 'app' });
    expect(convert({ message: 'x', level: 'loud' }).attributes.level).toBe('loud');
  });

  it('takes the event time, refined by the record time within the same second', () => {
    expect(eventTime(T)).toEqual({ ms: SECOND, wholeSeconds: true });
    expect(eventTime(T + 0.25)).toEqual({ ms: SECOND + 250, wholeSeconds: false });
    expect(eventTime(fluentTime(T, 123_456_789))).toEqual({ ms: SECOND + 123, wholeSeconds: false });
    expect([timestampExt(T, 0, 32), timestampExt(T, 500_000_000, 64), timestampExt(T, 700_000_000, 96)].map((e) => eventTime(e).ms)).toEqual([SECOND, SECOND + 500, SECOND + 700]);
    expect([eventTime(0).ms, eventTime(fluentTime(0)).ms, eventTime(null).ms, eventTime('soon').ms]).toEqual([null, null, null, null]);

    const refined = convert({ message: 'x', time: '2026-12-14T10:00:00.123Z' }, 'app', at(SECOND, true));
    expect(refined.timestamp).toBe(SECOND + 123);
    expect(refined.attributes).not.toHaveProperty('time');
    const elsewhere = convert({ message: 'x', time: '2026-12-14T10:00:05Z' }, 'app', at(SECOND, true));
    expect([elsewhere.timestamp, elsewhere.attributes.time]).toEqual([SECOND, '2026-12-14T10:00:05Z']);
    expect(convert({ message: 'x', time: '2026-12-14T10:00:00.123Z' }, 'app', at(SECOND + 999)).timestamp).toBe(SECOND + 999);
    expect(convert({ message: 'x', ts: T + 0.5 }, 'app', at(null)).timestamp).toBe(SECOND + 500);
    expect(convert({ message: 'x' }, 'app', at(null)).timestamp).toBe(NOW);
  });

  it('names the service after the tag and shows the fields of records without a line', () => {
    expect(['shop.checkout', 'app.web', 'docker.web', 'td.myapp.access', 'systemd.journal', 'docker.3f2a1b4c5d6e', '1234.5678'].map(serviceFromTag)).toEqual([
      'shop',
      'web',
      'web',
      'myapp',
      null,
      null,
      null,
    ]);
    const fields = convert({ cpu: 0.5, mem: 1024 }, 'tail');
    expect(fields).toMatchObject({ message: '{"cpu":0.5,"mem":1024}', status: 'info', service: null });
    expect(fields.attributes).toEqual({ cpu: 0.5, mem: 1024, fluent: { tag: 'tail' } });

    const tagged = convert({ message: 'x', ddtags: 'team:payments,env:prod,service:billing', tags: ['region:eu', 'canary'] });
    expect(tagged).toMatchObject({ service: 'billing', env: 'prod', tags: { team: 'payments', region: 'eu', canary: '' } });
    const withMetadata = fluentLog({ tag: 'otel', time: at(SECOND), record: { message: 'x' }, metadata: { otlp: { severity_number: 9 } } });
    expect(withMetadata.attributes.fluent).toEqual({ tag: 'otel', metadata: { otlp: { severity_number: 9 } } });
    expect(fluentLog({ tag: 'app', time: at(SECOND), record: { message: 'x' } }, { host: 'collector-1' }).host).toBe('collector-1');
    expect(fluentLog({ tag: 'app', time: at(SECOND), record: { message: 'x', hostname: 'web-2' } }, { host: 'collector-1' }).host).toBe('web-2');
  });

  it('turns MessagePack values into JSON values and recognizes group markers and images', () => {
    expect(
      plainValue({
        text: Buffer.from('héllo'),
        bytes: Buffer.from([0xff, 0xfe]),
        big: 2n ** 64n - 1n,
        nan: Number.NaN,
        time: fluentTime(T, 500_000_000),
        other: new MsgpackExt(7, Buffer.from('x')),
        list: [1, Buffer.from('a')],
      }),
    ).toEqual({ text: 'héllo', bytes: '//4=', big: '18446744073709551615', nan: null, time: '2026-12-14T10:00:00.500Z', other: null, list: [1, 'a'] });
    expect(plainValue(JSON.parse('{"__proto__":{"admin":true},"a":1}'))).toEqual({ a: 1 });

    expect([-1, -2, fluentTime(-1), fluentTime(-2)].every(isGroupMarker)).toBe(true);
    expect([0, T, fluentTime(T), null, 'x'].some(isGroupMarker)).toBe(false);

    expect(parseImage('registry.acme.dev:5000/shop/checkout:1.4.2@sha256:abc')).toEqual({ name: 'registry.acme.dev:5000/shop/checkout', tag: '1.4.2', short: 'checkout' });
    expect(parseImage('nginx')).toEqual({ name: 'nginx', tag: null, short: 'nginx' });
    expect(parseImage('localhost:5000/web')).toEqual({ name: 'localhost:5000/web', tag: null, short: 'web' });
  });
});

describe('Fluent Forward over TCP', () => {
  it('stores the Message, Forward and PackedForward modes and acknowledges chunks once stored', async () => {
    const before = await fluentUsage();
    const l = await started();
    const c = await connect(l.port!);
    const entry = (message: string, time: unknown = T) => encodeMsgpack([time, { message }]);
    const packed = Buffer.concat([entry('packed 1'), entry('packed 2')]);
    c.send(
      ['shop.checkout', T, { message: 'message mode' }],
      ['shop.checkout', fluentTime(T, 123_456_789), { message: 'message mode with an option' }, { chunk: 'c1' }],
      ['shop.checkout', [[T, { message: 'forward 1' }], [fluentTime(T + 1), { message: 'forward 2' }]], { chunk: 'c2', size: 2 }],
      ['shop.checkout', packed, { chunk: 'c3', size: 2 }],
    );
    c.socket.write(Buffer.concat([Buffer.from([0x93]), encodeMsgpack('shop.checkout'), str32(entry('packed as str')), encodeMsgpack({ chunk: 'c4' })]));
    c.send(
      ['shop.checkout', gzipSync(Buffer.concat([entry('gzip 1'), entry('gzip 2')])), { chunk: 'c5', compressed: 'gzip' }],
      // Fluent Bit compresses record groups into gzip members of their own.
      ['shop.checkout', Buffer.concat([gzipSync(entry('member 1')), gzipSync(entry('member 2'))]), { chunk: Buffer.from('c6'), compressed: 'gzip' }],
    );
    expect(await c.next(6)).toEqual([{ ack: 'c1' }, { ack: 'c2' }, { ack: 'c3' }, { ack: 'c4' }, { ack: 'c5' }, { ack: Buffer.from('c6') }]);
    expect(messages()).toEqual([
      'message mode',
      'message mode with an option',
      'forward 1',
      'forward 2',
      'packed 1',
      'packed 2',
      'packed as str',
      'gzip 1',
      'gzip 2',
      'member 1',
      'member 2',
    ]);
    expect(stores.logs.map((l) => l.timestamp - SECOND)).toEqual([0, 123, 0, 1000, 0, 0, 0, 0, 0, 0, 0]);
    // Local clients log from this machine.
    expect(stores.logs[0]).toMatchObject({ service: 'shop', host: localHostName(), status: 'info', attributes: { fluent: { tag: 'shop.checkout' } } });
    expect(l.stats).toMatchObject({ connections: 1, events: 11, invalid: 0 });
    const after = await fluentUsage();
    expect([after.count - before.count, after.signals]).toEqual([11, ['logs']]);
  });

  it('skips group markers and empty events, keeps event metadata and refuses other Fluent Bit signals', async () => {
    const l = await started();
    const c = await connect(l.port!);
    c.send(
      [
        'fluent-bit',
        [
          [[fluentTime(-1), { group: 'start' }], { resource: { 'service.name': 'cart' } }],
          [[fluentTime(T), { otlp: { severity_number: 9 } }], { message: 'with metadata' }],
          [[fluentTime(-2), {}], {}],
          [T, null],
        ],
        { chunk: 'logs' },
      ],
      ['fluent-bit', [[T, { name: 'cpu', value: 0.5 }]], { chunk: 'metrics', fluent_signal: 1 }],
      ['fluent-bit', [[T, { message: 'signal 0' }]], { chunk: 'explicit logs', fluent_signal: 0 }],
    );
    expect(await c.next(3)).toEqual([{ ack: 'logs' }, { ack: 'metrics' }, { ack: 'explicit logs' }]);
    expect(messages()).toEqual(['with metadata', 'signal 0']);
    expect(stores.logs[0]!.attributes.fluent).toEqual({ tag: 'fluent-bit', metadata: { otlp: { severity_number: 9 } } });
    expect(l.stats).toMatchObject({ events: 2, invalid: 1 });
  });

  it('counts invalid events, stores the valid ones and still acknowledges the chunk', async () => {
    const l = await started();
    const warn = vi.spyOn(h.opsvorn.ctx.log, 'warn');
    const c = await connect(l.port!);
    const huge = { message: 'huge', values: new Array(100_001).fill(0) };
    c.send(
      ['app.web', [[T, { message: 'ok 1' }], 'not an event', [T, 'not a map'], [T, huge], [T, { message: 'ok 2' }]], { chunk: 'a' }],
      [7, [[T, { message: 'no tag' }], [T, { message: 'no tag either' }]], { chunk: 'b' }],
      ['app.web', T, { message: 'ok 3' }, { chunk: 'c' }],
      ['app.web', T],
      ['app.web'],
      ['app.web', T, { message: 'after' }, { chunk: 'd' }],
    );
    expect(await c.next(4)).toEqual([{ ack: 'a' }, { ack: 'b' }, { ack: 'c' }, { ack: 'd' }]);
    expect(messages()).toEqual(['ok 1', 'ok 2', 'ok 3', 'after']);
    expect(l.stats).toMatchObject({ events: 4, invalid: 7 });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^Fluent Forward: skipped \d+ invalid events? from 127\.0\.0\.1: /));
  });

  it('drops the rest of cut-short packed entries, and refuses unknown compression and gzip bombs', async () => {
    const l = await started({ maxDecompressedBytes: 64 * 1024 });
    const c = await connect(l.port!);
    const two = Buffer.concat([encodeMsgpack([T, { message: 'whole' }]), encodeMsgpack([T, { message: 'cut short' }])]);
    c.send(
      ['app.web', two.subarray(0, two.length - 3), { chunk: 'cut' }],
      ['app.web', gzipSync(encodeMsgpack([T, { message: 'zstd?' }])), { chunk: 'zstd', compressed: 'zstd' }],
      ['app.web', Buffer.from('not gzip at all'), { chunk: 'not gzip', compressed: 'gzip' }],
      ['app.web', gzipSync(Buffer.alloc(MB)), { chunk: 'bomb', compressed: 'gzip' }],
      ['app.web', gzipSync(encodeMsgpack([T, { message: 'fine' }])), { chunk: 'fine', compressed: 'gzip' }],
    );
    expect(await c.next(5)).toEqual([{ ack: 'cut' }, { ack: 'zstd' }, { ack: 'not gzip' }, { ack: 'bomb' }, { ack: 'fine' }]);
    expect(messages()).toEqual(['whole', 'fine']);
    expect(l.stats).toMatchObject({ events: 2, invalid: 4 });
  });

  it('stores large messages in batches and acknowledges them once', async () => {
    const l = await started({ flushIntervalMs: 60_000 });
    const c = await connect(l.port!);
    const entries = Array.from({ length: 12_000 }, (_, i) => [T, { message: `line ${i}` }]);
    c.send(['app.web', entries, { chunk: 'big' }]);
    expect(await c.reply()).toEqual({ ack: 'big' });
    expect([stores.logs.length, stores.calls, stores.logs[11_999]!.message]).toEqual([12_000, 3, 'line 11999']);
    await sleep(50);
    expect(c.replies).toEqual([]);
    expect(l.inflight).toBe(0);
  });

  it('answers heartbeats over TCP and UDP', async () => {
    const l = await started();
    expect(l.udpPort).toBe(l.port);
    const c = await connect(l.port!);
    c.socket.write(encodeMsgpack(null));
    c.send(['app.web', T, { message: 'after a heartbeat' }, { chunk: 'hb' }]);
    expect(await c.reply()).toEqual({ ack: 'hb' });

    const udp = udpClient();
    const answer = once(udp, 'message');
    udp.send(Buffer.from([0]), l.udpPort!, '127.0.0.1');
    const [reply] = (await answer) as [Buffer];
    expect(reply).toEqual(Buffer.from([0]));
  });

  it('refuses clients outside OPSVORN_FLUENT_ALLOW_CIDRS over TCP and UDP', async () => {
    const l = await started({ allowList: parseAllowList('OPSVORN_FLUENT_ALLOW_CIDRS', '10.0.0.0/8').list });
    const warn = vi.spyOn(h.opsvorn.ctx.log, 'warn');
    const c = await connect(l.port!);
    await c.closedWithin();
    expect(l.stats).toMatchObject({ connections: 0, rejectedClients: 1 });
    expect(warn).toHaveBeenCalledWith('Fluent Forward: refused a connection from 127.0.0.1 (not in OPSVORN_FLUENT_ALLOW_CIDRS)');

    const udp = udpClient();
    const outcome = Promise.race([once(udp, 'message').then(() => 'answered'), sleep(300).then(() => 'ignored')]);
    udp.send(Buffer.from([0]), l.udpPort!, '127.0.0.1');
    expect(await outcome).toBe('ignored');
  });

  it('closes idle connections when OPSVORN_FLUENT_IDLE_TIMEOUT_S is set, storing what they sent', async () => {
    const l = await started({ idleTimeoutMs: 100, flushIntervalMs: 60_000 });
    const c = await connect(l.port!);
    c.send(['app.web', T, { message: 'then silence' }]);
    await c.closedWithin();
    expect(messages()).toEqual(['then silence']);
  });
});

describe('Fluent Forward shared key handshake', () => {
  it('accepts clients with the shared key and proves it knows the key too', async () => {
    const l = await started({ sharedKey: 's3cret' });
    const c = await connect(l.port!);
    const { helo, nonce, salt, pong } = await handshake(c, { sharedKey: 's3cret' });
    expect(helo).toEqual(['HELO', { nonce: expect.any(Buffer), auth: '', keepalive: true }]);
    expect(nonce).toHaveLength(16);
    expect(pong).toEqual(['PONG', true, '', 'opsvorn-test', sha512(salt, 'opsvorn-test', nonce, 's3cret')]);
    c.send(['app.web', T, { message: 'authenticated' }, { chunk: 'ok' }]);
    expect(await c.reply()).toEqual({ ack: 'ok' });
    expect(messages()).toEqual(['authenticated']);

    const other = await connect(l.port!);
    const [, second] = (await other.reply()) as [string, { nonce: Buffer }];
    expect(second.nonce.equals(nonce)).toBe(false);
  });

  it('rejects a wrong shared key, data before the handshake, and clients that never send PING', async () => {
    const l = await started({ sharedKey: 's3cret', handshakeTimeoutMs: 200 });
    const warn = vi.spyOn(h.opsvorn.ctx.log, 'warn');
    const wrong = await connect(l.port!);
    expect((await handshake(wrong, { sharedKey: 'guess', hostname: 'intruder' })).pong).toEqual(['PONG', false, 'shared_key mismatch', '', '']);
    wrong.send(['app.web', T, { message: 'sneaked in' }, { chunk: 'x' }]);
    await wrong.closedWithin();
    expect(warn).toHaveBeenCalledWith('Fluent Forward: rejected the client at 127.0.0.1 (intruder): shared_key mismatch');

    const eager = await connect(l.port!);
    await eager.reply();
    eager.send(['app.web', T, { message: 'too early' }, { chunk: 'y' }]);
    expect(await eager.reply()).toEqual([
      'PONG',
      false,
      'the server requires the shared key handshake: set shared_key (and self_hostname) in the forward output',
      '',
      '',
    ]);
    await eager.closedWithin();

    const silent = await connect(l.port!);
    await silent.reply();
    const t0 = Date.now();
    await silent.closedWithin();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    expect([stores.logs, wrong.replies, eager.replies, silent.replies]).toEqual([[], [], [], []]);
  });

  it('checks the username and password when credentials are configured', async () => {
    const l = await started({ sharedKey: 's3cret', user: { username: 'fluent', password: 'pa55' } });
    const good = await connect(l.port!);
    const accepted = await handshake(good, { sharedKey: 's3cret', username: 'fluent', password: 'pa55' });
    expect(accepted.helo[1].auth).toEqual(expect.any(Buffer));
    expect(accepted.pong.slice(0, 3)).toEqual(['PONG', true, '']);
    good.send(['app.web', T, { message: 'signed in' }, { chunk: 'ok' }]);
    expect(await good.reply()).toEqual({ ack: 'ok' });

    const wrongPassword = await connect(l.port!);
    expect((await handshake(wrongPassword, { sharedKey: 's3cret', username: 'fluent', password: 'guess' })).pong).toEqual(['PONG', false, 'username/password mismatch', '', '']);
    const anonymous = await connect(l.port!);
    expect((await handshake(anonymous, { sharedKey: 's3cret' })).pong).toEqual(['PONG', false, 'username/password mismatch', '', '']);
    expect(messages()).toEqual(['signed in']);
  });
});

describe('Fluent Forward limits and failures', () => {
  it('acknowledges what preceded an oversized or foreign message, then closes the connection', async () => {
    const l = await started({ maxMessageBytes: MB });
    const warn = vi.spyOn(h.opsvorn.ctx.log, 'warn');
    const big = await connect(l.port!);
    const oversized = Buffer.concat([Buffer.from([0x93]), encodeMsgpack('app.web'), Buffer.from([0xdb, 0x00, 0x20, 0x00, 0x00]), Buffer.alloc(1000)]);
    big.socket.write(Buffer.concat([encodeMsgpack(['app.web', T, { message: 'before' }, { chunk: 'first' }]), oversized]));
    expect(await big.reply()).toEqual({ ack: 'first' });
    await big.closedWithin();
    expect(warn).toHaveBeenCalledWith(
      'Fluent Forward: closed the connection from 127.0.0.1: a message larger than 1 MiB (OPSVORN_FLUENT_MAX_MESSAGE_MB) arrived: lower the forward output\'s chunk_limit_size (Fluentd) or Buffer_Chunk_Size (Fluent Bit) below 1 MiB',
    );

    const json = await connect(l.port!);
    json.socket.write('{"message":"hello"}\n');
    await json.closedWithin();
    const http = await connect(l.port!);
    http.socket.write('POST / HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await http.closedWithin();
    expect(messages()).toEqual(['before']);
    await vi.waitFor(() => expect([l.inflight, l.openConnections]).toEqual([0, 0]));
  });

  it('closes connections that send data beyond OPSVORN_FLUENT_MAX_INFLIGHT_MB', async () => {
    const l = await started({ maxMessageBytes: MB, maxInflightBytes: 2 * MB });
    const warn = vi.spyOn(h.opsvorn.ctx.log, 'warn');
    const message = (text: string, chunk: string) => encodeMsgpack(['app.web', T, { message: text }, { chunk }]);
    const a = await connect(l.port!);
    const b = await connect(l.port!);
    const third = await connect(l.port!);
    const ma = message('a'.repeat(900 * 1024), 'a');
    const mb = message('b'.repeat(900 * 1024), 'b');
    a.socket.write(ma.subarray(0, -1));
    b.socket.write(mb.subarray(0, -1));
    await vi.waitFor(() => expect(l.inflight).toBe(ma.length + mb.length - 2));
    third.socket.write(message('c'.repeat(300 * 1024), 'c'));
    await third.closedWithin();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('more than OPSVORN_FLUENT_MAX_INFLIGHT_MB of logs are waiting to be stored'));

    a.socket.write(ma.subarray(-1));
    expect(await a.reply()).toEqual({ ack: 'a' });
    b.socket.write(mb.subarray(-1));
    expect(await b.reply()).toEqual({ ack: 'b' });
    expect(stores.logs.map((x) => x.message[0])).toEqual(['a', 'b']);
    await vi.waitFor(() => expect(l.inflight).toBe(0));
  });

  it('does not acknowledge records it could not store, and closes the connection', async () => {
    const l = await started();
    stores.mode = 'throw';
    const c = await connect(l.port!);
    c.send(['app.web', T, { message: 'lost' }, { chunk: 'x' }]);
    await c.closedWithin();
    expect(c.replies).toEqual([]);

    stores.mode = 'accept';
    const retry = await connect(l.port!);
    retry.send(['app.web', T, { message: 'resent' }, { chunk: 'x' }]);
    expect(await retry.reply()).toEqual({ ack: 'x' });
    expect(messages()).toEqual(['resent']);
  });

  it('attributes logs to OPSVORN_FLUENT_INGEST_KEY and stops acknowledging once it is revoked', async () => {
    const { key, token } = await h.api<{ key: { id: string }; token: string }>('POST', '/ingest-keys', { name: 'Fluent Bit' });
    const l = await started({ key: token });
    expect(l.principal).toMatchObject({ kind: 'ingest_key', keyId: key.id, name: 'Fluent Bit' });
    const c = await connect(l.port!);
    c.send(['app.web', T, { message: 'with a key' }, { chunk: '1' }]);
    expect(await c.reply()).toEqual({ ack: '1' });

    await h.api('DELETE', `/ingest-keys/${key.id}`);
    const warn = vi.spyOn(h.opsvorn.ctx.log, 'warn');
    c.send(['app.web', T, { message: 'after revocation' }, { chunk: '2' }]);
    await c.closedWithin();
    expect(c.replies).toEqual([]);
    expect(messages()).toEqual(['with a key']);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^Fluent Forward: closing the connection from 127\.0\.0\.1: OPSVORN_FLUENT_INGEST_KEY is no longer accepted \(.+\); logs are refused until it is replaced$/),
    );
    await expect(new FluentListener(h.opsvorn.ctx, config({ key: token })).start()).rejects.toThrow(/^OPSVORN_FLUENT_INGEST_KEY was rejected: /);
  });
});

describe('Fluent Forward over TLS, and shutdown', () => {
  it('acknowledges chunks after the client half-closes, over TCP and TLS', async () => {
    const plain = await started();
    const c = await connect(plain.port!);
    c.send(['app.web', T, { message: 'over TCP' }, { chunk: 'tcp' }]);
    c.socket.end();
    expect(await c.reply()).toEqual({ ack: 'tcp' });
    await c.closedWithin();

    mkdirSync(TEST_DIR, { recursive: true });
    const { cert, key } = selfSignedCert();
    const certFile = path.join(TEST_DIR, 'fluent.crt');
    const keyFile = path.join(TEST_DIR, 'fluent.key');
    writeFileSync(certFile, cert);
    writeFileSync(keyFile, key);
    const secure = await started({ tls: { certFile, keyFile }, sharedKey: 's3cret' });
    const s = await connect(secure.port!, { ca: cert });
    expect((s.socket as tls.TLSSocket).encrypted).toBe(true);
    expect((await handshake(s, { sharedKey: 's3cret' })).pong[1]).toBe(true);
    s.send(['app.web', T, { message: 'over TLS' }, { chunk: 'tls' }]);
    s.socket.end();
    expect(await s.reply()).toEqual({ ack: 'tls' });
    await s.closedWithin();
    expect(messages()).toEqual(['over TCP', 'over TLS']);
  });

  it('stores pending records on stop and closes its connections', async () => {
    const l = await started({ flushIntervalMs: 60_000 });
    const c = await connect(l.port!);
    c.send(['app.web', T, { message: 'pending 1' }], ['app.web', T, { message: 'pending 2' }]);
    await vi.waitFor(() => expect(l.inflight).toBeGreaterThan(0));
    await l.stop();
    expect(messages()).toEqual(['pending 1', 'pending 2']);
    await c.closedWithin();
    expect([l.openConnections, l.port, l.udpPort]).toEqual([0, null, null]);
    await l.stop();
  });

  it('drops clients that keep their side open past the grace period', async () => {
    const l = await started({}, 200);
    const c = await connect(l.port!, { allowHalfOpen: true });
    c.send(['app.web', T, { message: 'stored anyway' }]);
    await vi.waitFor(() => expect(l.stats.events).toBe(1));
    const t0 = Date.now();
    await l.stop();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    expect([c.ended, l.openConnections]).toEqual([true, 0]);
    // The server's FIN came first, so the client only notices that the connection is gone when the
    // server refuses its writes (the first write after the reset still succeeds locally).
    await vi.waitFor(() => {
      c.send(['app.web', T, { message: 'too late' }]);
      expect(c.socket.destroyed).toBe(true);
    });
    expect(messages()).toEqual(['stored anyway']);
  });
});

describe('the Fluent Forward service', () => {
  it('reports TLS files it cannot use', async () => {
    const missing = new FluentListener(h.opsvorn.ctx, config({ tls: { certFile: '/nonexistent/opsvorn.crt', keyFile: '/nonexistent/opsvorn.key' } }));
    await expect(missing.start()).rejects.toThrow(/^cannot read the TLS certificate or key: ENOENT/);
    const notPem = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json');
    const invalid = new FluentListener(h.opsvorn.ctx, config({ tls: { certFile: notPem, keyFile: notPem } }));
    await expect(invalid.start()).rejects.toThrow(/^invalid TLS certificate or key: /);
    expect([missing.port, invalid.port]).toEqual([null, null]);
  });

  it('reports a port in use without crashing, and its settings in the setup guide', async () => {
    const first = await started();
    const port = first.port!;
    vi.stubEnv('OPSVORN_FLUENT_PORT', String(port));
    const problem = `cannot listen on 127.0.0.1:${port}: port ${port} is already in use`;
    const blocked = fluentService(h.opsvorn.ctx);
    await expect(blocked.start()).rejects.toThrow(problem);
    await blocked.stop();
    expect(listenerStatus('fluent')?.error).toBe(problem);
    const setup = await h.api<{ listeners: Record<string, unknown> }>('GET', '/telemetry/setup');
    expect(setup.listeners.fluent).toEqual({ enabled: true, host: '127.0.0.1', port, tls: false, extra: { sharedKey: false, credentials: false }, error: problem });

    await first.stop();
    setListenerStatus('fluent', null);
    vi.stubEnv('OPSVORN_FLUENT_SHARED_KEY', 's3cret');
    const service = fluentService(h.opsvorn.ctx);
    await service.start();
    expect(intakeListeners().fluent).toEqual({ enabled: true, host: '127.0.0.1', port, tls: false, extra: { sharedKey: true, credentials: false } });
    const c = await connect(port);
    expect(((await c.reply()) as MsgpackValue[])[0]).toBe('HELO');
    await service.stop();
    await service.stop();
    expect(listenerStatus('fluent')).toBeUndefined();
    await c.closedWithin();
  });

  it('does not start with invalid settings, and reports why', async () => {
    vi.stubEnv('OPSVORN_FLUENT_PORT', '24224');
    vi.stubEnv('OPSVORN_FLUENT_USERNAME', 'fluent');
    const problem = 'Set both OPSVORN_FLUENT_USERNAME and OPSVORN_FLUENT_PASSWORD to require client credentials';
    const service = fluentService(h.opsvorn.ctx);
    await expect(service.start()).rejects.toThrow(problem);
    expect(intakeListeners().fluent).toEqual({ enabled: true, host: '127.0.0.1', port: 24224, tls: false, extra: { sharedKey: false, credentials: false }, error: problem });
    vi.stubEnv('OPSVORN_FLUENT_PORT', '');
    setListenerStatus('fluent', null);
    expect(intakeListeners().fluent).toEqual({ enabled: false, host: '127.0.0.1', port: null });
  });
});
