// OTLP/gRPC over real HTTP/2 connections: the OpenTelemetry collector services, ingest keys in the
// call metadata, message compression and limits, gRPC health checking, Jaeger remote sampling, and
// the generic gRPC server underneath (deadlines, cancellation, streaming, TLS, memory budget, idle
// connections, graceful stop) and the listener lifecycle.
import http2 from 'node:http2';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { samplingStats } from '../src/db/schema';
import type { Logger } from '../src/lib/util';
import { intakeListeners } from '../src/telemetry/intake/listeners';
import { ProtoReader } from '../src/telemetry/intake/protobuf';
import { encodeGrpcMessage, frameMessage, GrpcError, type GrpcMethod, GrpcServer, type GrpcServerOptions, GrpcStatus, parseGrpcTimeout } from '../src/telemetry/wire/grpc';
import { OTLP_GRPC_PATHS, type OtlpGrpcConfig, OtlpGrpcListener, otlpGrpcService, otlpGrpcSettings, ServingStatus } from '../src/telemetry/wire/grpc-otlp';
import { listenerStatus, parseAllowList, setListenerStatus } from '../src/telemetry/wire/listener-util';
import { samplingControl } from '../src/telemetry/wire/sampling';
import { bootIntake, cat, type Harness, nanos, otlp, pb } from './intake-helpers';
import { stores } from './intake-stores';
import { selfSignedCert } from './wire-helpers';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));
vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

const MB = 1024 * 1024;
const T = Date.now() - 60_000;
const TRACE = '5b8efff798038103d269b633813fc60c';

let h: Harness;
const listeners: OtlpGrpcListener[] = [];
const servers: GrpcServer[] = [];
const clients: http2.ClientHttp2Session[] = [];

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
});

beforeEach(() => stores.reset());

afterEach(async () => {
  for (const c of clients.splice(0)) c.destroy();
  await Promise.all([...listeners.splice(0).map((l) => l.stop()), ...servers.splice(0).map((s) => s.close(100))]);
  setListenerStatus('otlpGrpc', null);
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------- a small gRPC client

function connect(port: number, options: http2.SecureClientSessionOptions = {}, scheme: 'http' | 'https' = 'http'): http2.ClientHttp2Session {
  const session = http2.connect(`${scheme}://127.0.0.1:${port}`, options);
  session.on('error', () => {});
  clients.push(session);
  return session;
}

interface Reply {
  httpStatus: number;
  headers: http2.IncomingHttpHeaders;
  /** grpc-status from the trailers or a trailers-only response (null: none). */
  code: number | null;
  message: string;
  /** grpc-status-details-bin */
  details: Buffer | null;
  messages: Buffer[];
  /** The body of a response that is not gRPC. */
  text: string;
  /** Why the stream failed (reset or connection lost). */
  error: string | null;
}

interface CallOptions {
  metadata?: http2.OutgoingHttpHeaders;
  encoding?: 'gzip' | 'deflate';
  contentType?: string;
  method?: string;
}

function unframe(body: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i + 5 <= body.length; ) {
    const length = body.readUInt32BE(i + 1);
    out.push(body.subarray(i + 5, i + 5 + length));
    i += 5 + length;
  }
  return out;
}

/** Starts a call; the caller writes the request and ends the stream. */
function open(session: http2.ClientHttp2Session, rpc: string, opts: CallOptions = {}): { stream: http2.ClientHttp2Stream; reply: Promise<Reply> } {
  const stream = session.request({
    ':method': opts.method ?? 'POST',
    ':path': rpc,
    'content-type': opts.contentType ?? 'application/grpc',
    te: 'trailers',
    ...(opts.encoding ? { 'grpc-encoding': opts.encoding } : {}),
    ...opts.metadata,
  });
  const reply = new Promise<Reply>((resolve) => {
    let headers: http2.IncomingHttpHeaders = {};
    let trailers: http2.IncomingHttpHeaders = {};
    let error: string | null = null;
    const chunks: Buffer[] = [];
    stream.on('response', (h) => (headers = h));
    stream.on('trailers', (t) => (trailers = t));
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('error', (err) => (error = err.message));
    stream.once('close', () => {
      const all = { ...headers, ...trailers };
      const body = Buffer.concat(chunks);
      const grpc = String(headers['content-type'] ?? '').startsWith('application/grpc');
      resolve({
        httpStatus: Number(headers[':status'] ?? 0),
        headers,
        code: all['grpc-status'] === undefined ? null : Number(all['grpc-status']),
        message: decodeURIComponent(String(all['grpc-message'] ?? '')),
        details: all['grpc-status-details-bin'] ? Buffer.from(String(all['grpc-status-details-bin']), 'base64') : null,
        messages: grpc ? unframe(body) : [],
        text: grpc ? '' : body.toString(),
        error,
      });
    });
  });
  return { stream, reply };
}

const framed = (message: Buffer, encoding?: 'gzip' | 'deflate') =>
  encoding ? frameMessage(encoding === 'gzip' ? zlib.gzipSync(message) : zlib.deflateSync(message), true) : frameMessage(message);

/** A unary call: one request message (or a raw body), then the reply. */
function call(session: http2.ClientHttp2Session, rpc: string, message: Buffer, opts: CallOptions & { raw?: Buffer } = {}): Promise<Reply> {
  const { stream, reply } = open(session, rpc, opts);
  stream.end(opts.raw ?? framed(message, opts.encoding));
  return reply;
}

// ---------------------------------------------------------------- messages

const traces = (service = 'checkout', spans = 1) =>
  pb.msg(
    1,
    otlp.resource({ 'service.name': service, 'deployment.environment': 'prod' }),
    pb.msg(
      2,
      otlp.scope('grpc-test'),
      ...Array.from({ length: spans }, (_, i) =>
        pb.msg(2, pb.hex(1, TRACE), pb.hex(2, (i + 1).toString(16).padStart(16, '0')), pb.string(5, 'GET /cart'), pb.uint(6, 2), pb.fixed64(7, nanos(T)), pb.fixed64(8, nanos(T + 5))),
      ),
    ),
  );
const logs = (text = 'payment declined') =>
  pb.msg(1, otlp.resource({ 'service.name': 'checkout' }), pb.msg(2, pb.msg(2, pb.fixed64(1, nanos(T)), pb.uint(2, 17), pb.msg(5, otlp.any(text)))));
const metrics = () =>
  pb.msg(1, otlp.resource({ 'service.name': 'checkout' }), pb.msg(2, pb.msg(2, pb.string(1, 'queue.depth'), pb.msg(5, pb.msg(1, pb.fixed64(3, nanos(T)), pb.double(4, 42))))));

/** Export*ServiceResponse.partial_success as [rejected, error_message]; null when absent. */
function partialSuccess(message: Buffer): [number, string] | null {
  const r = new ProtoReader(message);
  if (r.done) return null;
  r.tag();
  const p = r.message();
  let rejected = 0;
  let error = '';
  while (!p.done) {
    const [f, w] = p.tag();
    if (f === 1) rejected = p.uint64();
    else if (f === 2) error = p.string();
    else p.skip(w, f);
  }
  return [rejected, error];
}

/** google.rpc.Status with its google.rpc.RetryInfo detail. */
function statusDetails(details: Buffer) {
  const out = { code: 0, message: '', typeUrl: '', retrySeconds: 0 };
  const r = new ProtoReader(details);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1) out.code = r.uint32();
    else if (f === 2) out.message = r.string();
    else if (f === 3) {
      const any = r.message();
      while (!any.done) {
        const [af, aw] = any.tag();
        if (af === 1) out.typeUrl = any.string();
        else if (af === 2) {
          const retryInfo = new ProtoReader(any.bytes());
          retryInfo.tag();
          const duration = retryInfo.message();
          duration.tag();
          out.retrySeconds = duration.uint64();
        } else any.skip(aw, af);
      }
    } else r.skip(w, f);
  }
  return out;
}

/** grpc.health.v1.HealthCheckResponse.status */
const servingStatus = (message: Buffer | undefined) => {
  const r = new ProtoReader(message ?? Buffer.alloc(0));
  if (r.done) return 0;
  r.tag();
  return r.uint32();
};

/** jaeger.api_v2.SamplingStrategyResponse */
function jaegerStrategy(message: Buffer) {
  const out = { strategyType: 0, samplingRate: 0, defaultSamplingProbability: 0, operations: {} as Record<string, number> };
  const rate = (r: ProtoReader) => {
    let v = 0;
    while (!r.done) {
      const [f, w] = r.tag();
      if (f === 1) v = r.double();
      else r.skip(w, f);
    }
    return v;
  };
  const r = new ProtoReader(message);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1) out.strategyType = r.uint32();
    else if (f === 2) out.samplingRate = rate(r.message());
    else if (f === 4) {
      const ops = r.message();
      while (!ops.done) {
        const [of, ow] = ops.tag();
        if (of === 1) out.defaultSamplingProbability = ops.double();
        else if (of === 3) {
          const op = ops.message();
          let name = '';
          let opRate = 0;
          while (!op.done) {
            const [xf, xw] = op.tag();
            if (xf === 1) name = op.string();
            else if (xf === 2) opRate = rate(op.message());
            else op.skip(xw, xf);
          }
          out.operations[name] = opRate;
        } else ops.skip(ow, of);
      }
    } else r.skip(w, f);
  }
  return out;
}

// ---------------------------------------------------------------- servers

const config = (over: Partial<OtlpGrpcConfig> = {}): OtlpGrpcConfig => ({
  host: '127.0.0.1',
  port: 0,
  tls: null,
  key: null,
  allowList: null,
  maxMessageBytes: 4 * MB,
  maxInflightBytes: 64 * MB,
  maxConcurrentStreams: 100,
  maxConnections: 100,
  idleTimeoutMs: 0,
  ...over,
});

async function started(over: Partial<OtlpGrpcConfig> = {}, graceMs = 2000): Promise<{ listener: OtlpGrpcListener; port: number }> {
  const listener = new OtlpGrpcListener(h.opsvorn.ctx, config(over), graceMs);
  listeners.push(listener);
  await listener.start();
  return { listener, port: listener.port! };
}

const auth = () => ({ authorization: `Bearer ${h.key}` });

function recordingLog(): Logger & { errors: string[] } {
  const errors: string[] = [];
  const log: Logger & { errors: string[] } = { errors, debug() {}, info() {}, warn() {}, error: (msg) => void errors.push(msg), child: () => log };
  return log;
}

/** A GrpcServer with test methods. */
async function testServer(over: Partial<GrpcServerOptions> = {}) {
  const seen = { running: 0, reasons: [] as unknown[] };
  const untilAborted = (signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  const methods = new Map<string, GrpcMethod>([
    ['/test.Echo/Unary', { unary: (request) => request }],
    [
      '/test.Echo/Slow',
      {
        async unary(request, c) {
          seen.running++;
          await untilAborted(c.signal);
          seen.reasons.push(c.signal.reason);
          return request;
        },
      },
    ],
    [
      '/test.Echo/Boom',
      {
        unary() {
          throw new Error('connection to db-7 refused (password=hunter2)');
        },
      },
    ],
    [
      '/test.Echo/Stream',
      {
        async serverStream(request, _c, send) {
          for (let i = 0; i < 3; i++) send(Buffer.from(`${request.toString()}-${i}`));
        },
      },
    ],
    [
      '/test.Echo/StreamThenFail',
      {
        async serverStream(_request, _c, send) {
          send(Buffer.from('partial'));
          throw new GrpcError(GrpcStatus.NOT_FOUND, 'The cursor expired');
        },
      },
    ],
  ]);
  const log = recordingLog();
  const server = new GrpcServer({
    name: 'Test gRPC',
    log,
    methods,
    maxMessageBytes: MB,
    maxInflightBytes: 16 * MB,
    maxConcurrentStreams: 100,
    maxConnections: 100,
    idleTimeoutMs: 0,
    allowList: null,
    tls: null,
    ...over,
  });
  servers.push(server);
  await server.listen('127.0.0.1', 0);
  return { server, port: server.port!, log, seen };
}

// ---------------------------------------------------------------- tests

describe('gRPC wire format and settings', () => {
  it('percent-encodes grpc-message and parses grpc-timeout', () => {
    expect(encodeGrpcMessage('Invalid or revoked ingest key')).toBe('Invalid or revoked ingest key');
    expect(encodeGrpcMessage('100% done\nnext: café')).toBe('100%25 done%0Anext: caf%C3%A9');
    expect(decodeURIComponent(encodeGrpcMessage('100% done\nnext: café'))).toBe('100% done\nnext: café');
    const long = encodeGrpcMessage('x'.repeat(5000));
    expect(long).toHaveLength(1024);
    expect(long.endsWith('...')).toBe(true);

    expect([undefined, '1H', '2M', '30S', '250m', '2000000n'].map(parseGrpcTimeout)).toEqual([null, 3_600_000, 120_000, 30_000, 250, 2]);
    expect(parseGrpcTimeout('1500u')).toBeCloseTo(1.5);
    expect(['', '5', '5s', '-1S', '123456789S', '1.5S'].map(parseGrpcTimeout).every(Number.isNaN)).toBe(true);
  });

  it('reads the listener settings from the environment', () => {
    expect(otlpGrpcSettings({})).toEqual({ config: null, error: null, host: '127.0.0.1', port: null });
    expect(otlpGrpcSettings({ OPSVORN_OTLP_GRPC_PORT: '4317' }).config).toEqual({
      host: '127.0.0.1',
      port: 4317,
      tls: null,
      key: null,
      allowList: null,
      maxMessageBytes: 16 * MB,
      maxInflightBytes: 256 * MB,
      maxConcurrentStreams: 100,
      maxConnections: 1024,
      idleTimeoutMs: 300_000,
    });
    const tuned = otlpGrpcSettings({
      OPSVORN_OTLP_GRPC_PORT: '4317',
      OPSVORN_OTLP_GRPC_HOST: '0.0.0.0',
      OPSVORN_OTLP_GRPC_TLS_CERT: '/etc/opsvorn/tls.crt',
      OPSVORN_OTLP_GRPC_TLS_KEY: '/etc/opsvorn/tls.key',
      OPSVORN_OTLP_GRPC_KEY: ' vgi_abc ',
      OPSVORN_OTLP_GRPC_MAX_MESSAGE_MB: '64',
      OPSVORN_OTLP_GRPC_MAX_INFLIGHT_MB: '32',
      OPSVORN_OTLP_GRPC_IDLE_TIMEOUT_S: '0',
      OPSVORN_OTLP_GRPC_MAX_STREAMS: 'lots',
    });
    expect(tuned.config).toMatchObject({
      host: '0.0.0.0',
      tls: { certFile: '/etc/opsvorn/tls.crt', keyFile: '/etc/opsvorn/tls.key' },
      key: 'vgi_abc',
      maxMessageBytes: 64 * MB,
      // Room for at least one message of the largest size.
      maxInflightBytes: 64 * MB,
      idleTimeoutMs: 0,
      maxConcurrentStreams: 100,
    });
    expect(otlpGrpcSettings({ OPSVORN_OTLP_GRPC_PORT: '4317', OPSVORN_OTLP_GRPC_TLS_CERT: '/etc/opsvorn/tls.crt' })).toEqual({
      config: null,
      error: 'Set both OPSVORN_OTLP_GRPC_TLS_CERT and OPSVORN_OTLP_GRPC_TLS_KEY (PEM files) to serve OTLP/gRPC over TLS',
      host: '127.0.0.1',
      port: 4317,
    });
    expect(otlpGrpcSettings({ OPSVORN_OTLP_GRPC_PORT: 'grpc' }).error).toBe('OPSVORN_OTLP_GRPC_PORT must be a port number between 1 and 65535 (got "grpc")');
    expect(otlpGrpcSettings({ OPSVORN_OTLP_GRPC_PORT: '4317', OPSVORN_OTLP_GRPC_ALLOW_CIDRS: 'office' }).error).toBe('OPSVORN_OTLP_GRPC_ALLOW_CIDRS: "office" is not an IP address or CIDR range');
  });
});

describe('OTLP/gRPC export', () => {
  it('exports traces, metrics and logs, with the ingest key in the metadata', async () => {
    const { port } = await started();
    const session = connect(port);

    const t = await call(session, OTLP_GRPC_PATHS.traces, traces('checkout', 2), { metadata: auth() });
    expect(t).toMatchObject({ httpStatus: 200, code: 0, message: '', error: null });
    expect(t.headers['content-type']).toBe('application/grpc');
    expect(t.headers['grpc-accept-encoding']).toBe('identity,deflate,gzip');
    // An empty ExportTraceServiceResponse: nothing was rejected.
    expect(t.messages).toEqual([Buffer.alloc(0)]);
    expect(stores.spans).toHaveLength(2);
    expect(stores.spans[0]).toMatchObject({ traceId: TRACE, spanId: '0000000000000001', service: 'checkout', env: 'prod', name: 'GET /cart', kind: 'server', durationUs: 5000 });

    // Every key header OTLP/HTTP accepts works as metadata.
    expect((await call(session, OTLP_GRPC_PATHS.metrics, metrics(), { metadata: { 'x-opsvorn-key': h.key } })).code).toBe(0);
    expect(stores.metrics).toEqual([expect.objectContaining({ name: 'queue.depth', value: 42, timestamp: T })]);
    expect((await call(session, OTLP_GRPC_PATHS.logs, logs(), { metadata: { 'dd-api-key': h.key } })).code).toBe(0);
    expect(stores.logs).toEqual([expect.objectContaining({ service: 'checkout', message: 'payment declined', status: 'error' })]);

    // Calls are multiplexed on one connection.
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => call(session, OTLP_GRPC_PATHS.traces, traces(`svc-${i}`), { metadata: auth() })));
    expect(many.map((r) => r.code)).toEqual(Array(20).fill(0));
    expect(stores.spans).toHaveLength(22);

    const usage = await h.api<{ bySource: Array<{ key: string; signals: string[] }> }>('GET', '/telemetry/usage');
    expect(usage.bySource.find((u) => u.key === 'otlp')?.signals).toEqual(expect.arrayContaining(['metrics', 'logs', 'spans']));
  });

  it('accepts gzip and deflate messages and names the encodings it supports', async () => {
    const { port } = await started();
    const session = connect(port);
    for (const encoding of ['gzip', 'deflate'] as const) {
      const res = await call(session, OTLP_GRPC_PATHS.logs, logs(`compressed with ${encoding}`), { metadata: auth(), encoding });
      expect(res.code).toBe(0);
    }
    // Raw deflate (no zlib header) is accepted as "deflate" too.
    const raw = frameMessage(zlib.deflateRawSync(logs('raw deflate')), true);
    expect((await call(session, OTLP_GRPC_PATHS.logs, Buffer.alloc(0), { metadata: { ...auth(), 'grpc-encoding': 'deflate' }, raw })).code).toBe(0);
    expect(stores.logs.map((l) => l.message)).toEqual(['compressed with gzip', 'compressed with deflate', 'raw deflate']);

    const snappy = await call(session, OTLP_GRPC_PATHS.logs, logs(), { metadata: { ...auth(), 'grpc-encoding': 'snappy' } });
    expect(snappy).toMatchObject({ code: GrpcStatus.UNIMPLEMENTED, message: 'Unsupported grpc-encoding "snappy" (supported: identity, deflate, gzip)' });
    expect(snappy.headers['grpc-accept-encoding']).toBe('identity,deflate,gzip');
    // A compressed message on a call without grpc-encoding.
    const unmarked = await call(session, OTLP_GRPC_PATHS.logs, Buffer.alloc(0), { metadata: auth(), raw: frameMessage(zlib.gzipSync(logs()), true) });
    expect(unmarked).toMatchObject({ code: GrpcStatus.INTERNAL, message: 'The request message is marked compressed, but the call has no grpc-encoding' });
    const corrupt = await call(session, OTLP_GRPC_PATHS.logs, Buffer.alloc(0), { metadata: auth(), encoding: 'gzip', raw: frameMessage(Buffer.from('not gzip at all'), true) });
    expect(corrupt.code).toBe(GrpcStatus.INTERNAL);
    expect(corrupt.message).toMatch(/^Cannot decompress the gzip request message: /);
    expect(stores.logs).toHaveLength(3);
  });

  it('reports records the store rejects as partial success', async () => {
    const { port } = await started();
    stores.mode = { reject: 1, error: 'span too large' };
    const res = await call(connect(port), OTLP_GRPC_PATHS.traces, traces('checkout', 3), { metadata: auth() });
    expect(res.code).toBe(0);
    expect(partialSuccess(res.messages[0]!)).toEqual([1, 'span too large']);
    expect(stores.spans).toHaveLength(2);
  });

  it('requires an ingest key unless the port has one, and attributes keyless calls to it', async () => {
    const open = await started();
    const session = connect(open.port);
    const missing = await call(session, OTLP_GRPC_PATHS.traces, traces());
    expect(missing).toMatchObject({ code: GrpcStatus.UNAUTHENTICATED, message: expect.stringMatching(/^Missing API key\. Send an ingest key in the gRPC metadata as "authorization: Bearer vgi_…"/) });
    const wrong = await call(session, OTLP_GRPC_PATHS.traces, traces(), { metadata: { authorization: 'Bearer vgi_nope' } });
    expect(wrong).toMatchObject({ code: GrpcStatus.UNAUTHENTICATED, message: 'Invalid or revoked ingest key' });
    expect(stores.spans).toHaveLength(0);

    await expect(new OtlpGrpcListener(h.opsvorn.ctx, config({ key: 'vgi_not-a-key' })).start()).rejects.toThrow(/^OPSVORN_OTLP_GRPC_KEY was rejected: /);

    const created = await h.api<{ key: { id: string }; token: string }>('POST', '/ingest-keys', { name: 'Collector gRPC key' });
    const keyed = await started({ key: created.token });
    expect(keyed.listener.principal).toMatchObject({ kind: 'ingest_key', name: 'Collector gRPC key' });
    const keyedSession = connect(keyed.port);
    expect((await call(keyedSession, OTLP_GRPC_PATHS.traces, traces('keyless'))).code).toBe(0);
    expect(stores.spans).toEqual([expect.objectContaining({ service: 'keyless' })]);
    await vi.waitFor(async () => {
      const keys = await h.api<Array<{ name: string; lastUsedAt: string | null }>>('GET', '/ingest-keys');
      expect(keys.find((k) => k.name === 'Collector gRPC key')?.lastUsedAt).toBeTruthy();
    });

    await h.api('DELETE', `/ingest-keys/${created.key.id}`);
    const revoked = await call(keyedSession, OTLP_GRPC_PATHS.traces, traces('keyless'));
    expect(revoked.code).toBe(GrpcStatus.PERMISSION_DENIED);
    expect(revoked.message).toMatch(/^The OTLP\/gRPC port's key \(OPSVORN_OTLP_GRPC_KEY\) is not valid: /);
    // A call's own key still works.
    expect((await call(keyedSession, OTLP_GRPC_PATHS.traces, traces('own-key'), { metadata: auth() })).code).toBe(0);
    expect(stores.spans.map((s) => s.service)).toEqual(['keyless', 'own-key']);
  });

  it('answers UNAVAILABLE with a retry delay while a store is down', async () => {
    const { port } = await started();
    stores.mode = 'throw';
    const res = await call(connect(port), OTLP_GRPC_PATHS.logs, logs(), { metadata: auth() });
    expect(res).toMatchObject({ code: GrpcStatus.UNAVAILABLE, message: 'Telemetry storage for logs is temporarily unavailable; retry later' });
    expect(statusDetails(res.details!)).toEqual({
      code: GrpcStatus.UNAVAILABLE,
      message: 'Telemetry storage for logs is temporarily unavailable; retry later',
      typeUrl: 'type.googleapis.com/google.rpc.RetryInfo',
      retrySeconds: 30,
    });
  });

  it('maps malformed calls to gRPC statuses', async () => {
    const { port } = await started();
    const session = connect(port);
    const metadata = auth();
    const expectStatus = async (res: Promise<Reply>, code: number, message: string | RegExp) => {
      const r = await res;
      expect(r.code, r.message).toBe(code);
      if (typeof message === 'string') expect(r.message).toBe(message);
      else expect(r.message).toMatch(message);
    };

    await expectStatus(call(session, OTLP_GRPC_PATHS.traces, Buffer.from([0x0a, 0xff]), { metadata }), GrpcStatus.INVALID_ARGUMENT, /^Invalid protobuf payload: /);
    await expectStatus(
      call(session, '/opentelemetry.proto.collector.profiles.v1development.ProfilesService/Export', Buffer.alloc(0), { metadata }),
      GrpcStatus.UNIMPLEMENTED,
      /^Unknown method \/opentelemetry\.proto\.collector\.profiles\.v1development\.ProfilesService\/Export: this port serves OTLP/,
    );
    await expectStatus(call(session, OTLP_GRPC_PATHS.traces, traces(), { metadata, contentType: 'application/grpc+json' }), GrpcStatus.UNIMPLEMENTED, 'Only protobuf messages are supported, not application/grpc+json');
    await expectStatus(call(session, OTLP_GRPC_PATHS.traces, Buffer.alloc(0), { metadata, raw: Buffer.alloc(0) }), GrpcStatus.INTERNAL, 'The call has no request message');
    const truncated = Buffer.concat([Buffer.from([0, 0, 0, 0, 100]), Buffer.alloc(10)]);
    await expectStatus(call(session, OTLP_GRPC_PATHS.traces, Buffer.alloc(0), { metadata, raw: truncated }), GrpcStatus.INTERNAL, 'The request message is truncated');
    await expectStatus(
      call(session, OTLP_GRPC_PATHS.traces, Buffer.alloc(0), { metadata, raw: cat(frameMessage(traces()), frameMessage(traces())) }),
      GrpcStatus.INVALID_ARGUMENT,
      `${OTLP_GRPC_PATHS.traces} takes a single request message`,
    );
    const badFlag = frameMessage(traces());
    badFlag[0] = 2;
    await expectStatus(call(session, OTLP_GRPC_PATHS.traces, Buffer.alloc(0), { metadata, raw: badFlag }), GrpcStatus.INTERNAL, 'Invalid message compression flag 2');
    await expectStatus(call(session, OTLP_GRPC_PATHS.traces, traces(), { metadata: { ...metadata, 'grpc-timeout': 'soon' } }), GrpcStatus.INVALID_ARGUMENT, 'Malformed grpc-timeout "soon"');
    expect(stores.spans).toHaveLength(0);

    // application/grpc+proto is answered in kind.
    const proto = await call(session, OTLP_GRPC_PATHS.traces, traces(), { metadata, contentType: 'application/grpc+proto' });
    expect([proto.code, proto.headers['content-type']]).toEqual([0, 'application/grpc+proto']);

    // Requests that are not gRPC get plain HTTP answers.
    const json = await call(session, OTLP_GRPC_PATHS.traces, Buffer.alloc(0), { metadata, contentType: 'application/json', raw: Buffer.from('{}') });
    expect([json.httpStatus, json.code, json.text]).toEqual([415, null, 'This is the OTLP/gRPC port: the Content-Type must be application/grpc (got "application/json")\n']);
    const { stream, reply } = open(session, '/', { method: 'GET' });
    stream.end();
    const get = await reply;
    expect([get.httpStatus, get.headers.allow, get.text]).toEqual([405, 'POST', 'This is the OTLP/gRPC port: gRPC calls are HTTP/2 POST requests\n']);
  });

  it('limits the message size before and after decompression', async () => {
    const { port, listener } = await started({ maxMessageBytes: 4096 });
    const session = connect(port);
    const big = await call(session, OTLP_GRPC_PATHS.logs, logs('x'.repeat(5000)), { metadata: auth() });
    expect(big).toMatchObject({ code: GrpcStatus.RESOURCE_EXHAUSTED, message: 'The request message (4.9 KiB) is larger than the 4 KiB limit' });
    // 1 MiB that compresses to about 1 KiB.
    const bomb = await call(session, OTLP_GRPC_PATHS.logs, logs('\0'.repeat(MB)), { metadata: auth(), encoding: 'gzip' });
    expect(bomb).toMatchObject({ code: GrpcStatus.RESOURCE_EXHAUSTED, message: 'The decompressed request message is larger than the 4 KiB limit' });
    expect((await call(session, OTLP_GRPC_PATHS.logs, logs('small enough'), { metadata: auth() })).code).toBe(0);
    expect(stores.logs).toHaveLength(1);
    expect(listener.grpc?.inflightBytes).toBe(0);
  });

  it('refuses clients outside OPSVORN_OTLP_GRPC_ALLOW_CIDRS', async () => {
    const { list } = parseAllowList('OPSVORN_OTLP_GRPC_ALLOW_CIDRS', '10.0.0.0/8');
    const { port } = await started({ allowList: list });
    const res = await call(connect(port), OTLP_GRPC_PATHS.traces, traces(), { metadata: auth() });
    expect(res).toMatchObject({ code: GrpcStatus.PERMISSION_DENIED, message: 'This client address is not allowed to use the OTLP/gRPC port' });
    expect(stores.spans).toHaveLength(0);
  });
});

describe('gRPC health checking and Jaeger remote sampling', () => {
  it('answers health checks without credentials', async () => {
    const { port } = await started();
    const session = connect(port);
    for (const service of ['', 'opentelemetry.proto.collector.trace.v1.TraceService', 'grpc.health.v1.Health']) {
      const res = await call(session, OTLP_GRPC_PATHS.healthCheck, pb.string(1, service));
      expect([res.code, servingStatus(res.messages[0])]).toEqual([0, ServingStatus.SERVING]);
    }
    const unknown = await call(session, OTLP_GRPC_PATHS.healthCheck, pb.string(1, 'payments.v1.Refunds'));
    expect(unknown).toMatchObject({ code: GrpcStatus.NOT_FOUND, message: 'Unknown service "payments.v1.Refunds"' });
  });

  it('streams the serving status until the server shuts down', async () => {
    const { port, listener } = await started();
    const session = connect(port);
    const { stream, reply } = open(session, OTLP_GRPC_PATHS.healthWatch);
    const statuses: number[] = [];
    stream.on('data', (chunk: Buffer) => statuses.push(...unframe(chunk).map(servingStatus)));
    stream.end(frameMessage(pb.string(1, '')));
    await vi.waitFor(() => expect(statuses).toEqual([ServingStatus.SERVING]));

    // Watching an unknown service is not an error: it may appear later.
    const unknown = open(session, OTLP_GRPC_PATHS.healthWatch);
    const unknownStatuses: number[] = [];
    unknown.stream.on('data', (chunk: Buffer) => unknownStatuses.push(...unframe(chunk).map(servingStatus)));
    unknown.stream.end(frameMessage(pb.string(1, 'payments.v1.Refunds')));
    await vi.waitFor(() => expect(unknownStatuses).toEqual([ServingStatus.SERVICE_UNKNOWN]));
    unknown.stream.close(http2.constants.NGHTTP2_CANCEL);

    await listener.stop();
    const res = await reply;
    expect(statuses).toEqual([ServingStatus.SERVING, ServingStatus.NOT_SERVING]);
    expect(res).toMatchObject({ code: GrpcStatus.UNAVAILABLE, message: 'The OTLP/gRPC server is shutting down' });
  });

  it('serves the Ingestion control rates to Jaeger remote samplers', async () => {
    const { port } = await started();
    const session = connect(port);
    const rules = [
      await h.api<{ id: string }>('POST', '/sampling/rules', { service: 'jaeger-demo', mode: 'fixed', sampleRate: 0.25 }),
      await h.api<{ id: string }>('POST', '/sampling/rules', { service: 'jaeger-demo', operation: 'GET /health', mode: 'fixed', sampleRate: 0.01 }),
      // Applies to staging only: left out until the service reports traffic in staging.
      await h.api<{ id: string }>('POST', '/sampling/rules', { service: 'jaeger-demo', env: 'staging', operation: 'GET /api', mode: 'fixed', sampleRate: 0.5 }),
    ];
    try {
      // Keyless from this machine, like a local collector's jaeger_remote_sampling extension.
      const res = await call(session, OTLP_GRPC_PATHS.jaegerSampling, pb.string(1, 'jaeger-demo'));
      expect(res.code).toBe(0);
      expect(jaegerStrategy(res.messages[0]!)).toEqual({ strategyType: 0, samplingRate: 0.25, defaultSamplingProbability: 0.25, operations: { 'GET /health': 0.01 } });

      // The request names only the service: the environment its traffic reports applies.
      const traffic = { spans: 10, keptSpans: 10, estSpans: 10, traces: 10, keptTraces: 10, estTraces: 10, bytes: 0 };
      await h.opsvorn.ctx.db.insert(samplingStats).values({ ts: new Date(Math.floor(Date.now() / 60_000) * 60_000), service: 'jaeger-demo', env: 'staging', mechanism: 'none', ...traffic });
      samplingControl(h.opsvorn.ctx).invalidate();
      const staging = await call(session, OTLP_GRPC_PATHS.jaegerSampling, pb.string(1, 'jaeger-demo'));
      expect(jaegerStrategy(staging.messages[0]!)).toEqual({ strategyType: 0, samplingRate: 0.25, defaultSamplingProbability: 0.25, operations: { 'GET /api': 0.5, 'GET /health': 0.01 } });

      const other = await call(session, OTLP_GRPC_PATHS.jaegerSampling, pb.string(1, 'no-rules-here'), { metadata: auth() });
      expect(jaegerStrategy(other.messages[0]!)).toEqual({ strategyType: 0, samplingRate: 1, defaultSamplingProbability: 1, operations: {} });

      const missing = await call(session, OTLP_GRPC_PATHS.jaegerSampling, Buffer.alloc(0));
      expect(missing).toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT, message: 'serviceName must be provided' });
      const wrongKey = await call(session, OTLP_GRPC_PATHS.jaegerSampling, pb.string(1, 'jaeger-demo'), { metadata: { authorization: 'Bearer vgi_nope' } });
      expect(wrongKey.code).toBe(GrpcStatus.UNAUTHENTICATED);
    } finally {
      for (const r of rules) await h.api('DELETE', `/sampling/rules/${r.id}`);
      await h.opsvorn.ctx.db.delete(samplingStats);
    }
  });
});

describe('gRPC server', () => {
  it('ends calls at their deadline and tells methods when clients cancel', async () => {
    const { port, seen } = await testServer();
    const session = connect(port);
    const started = Date.now();
    const late = await call(session, '/test.Echo/Slow', Buffer.from('x'), { metadata: { 'grpc-timeout': '100m' } });
    expect(late).toMatchObject({ code: GrpcStatus.DEADLINE_EXCEEDED, message: 'Deadline exceeded' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    expect(seen.reasons).toEqual([expect.objectContaining({ code: GrpcStatus.DEADLINE_EXCEEDED })]);

    // The deadline also covers a request that never finishes arriving.
    const { stream: stalled, reply: stalledReply } = open(session, '/test.Echo/Unary', { metadata: { 'grpc-timeout': '50m' } });
    stalled.write(frameMessage(Buffer.from('half a message')).subarray(0, 8));
    expect(await stalledReply).toMatchObject({ code: GrpcStatus.DEADLINE_EXCEEDED });

    const { stream, reply } = open(session, '/test.Echo/Slow');
    stream.end(frameMessage(Buffer.from('y')));
    await vi.waitFor(() => expect(seen.running).toBe(2));
    stream.close(http2.constants.NGHTTP2_CANCEL);
    await vi.waitFor(() => expect(seen.reasons).toHaveLength(2));
    expect(seen.reasons[1]).toMatchObject({ code: GrpcStatus.CANCELLED });
    expect((await reply).code).toBeNull();
  });

  it('answers INTERNAL without the details of unexpected errors, and logs them', async () => {
    const { port, log } = await testServer();
    const res = await call(connect(port), '/test.Echo/Boom', Buffer.from('x'));
    expect(res).toMatchObject({ code: GrpcStatus.INTERNAL, message: 'Internal server error' });
    expect(log.errors).toEqual(['Test gRPC: /test.Echo/Boom failed: connection to db-7 refused (password=hunter2)']);
  });

  it('streams server messages with the status in the trailers', async () => {
    const { port } = await testServer();
    const session = connect(port);
    const res = await call(session, '/test.Echo/Stream', Buffer.from('tick'));
    expect([res.code, res.messages.map(String)]).toEqual([0, ['tick-0', 'tick-1', 'tick-2']]);
    const failed = await call(session, '/test.Echo/StreamThenFail', Buffer.from('x'));
    expect([failed.code, failed.message, failed.messages.map(String)]).toEqual([GrpcStatus.NOT_FOUND, 'The cursor expired', ['partial']]);
    // Status in trailers after the messages, not a trailers-only response.
    expect(failed.headers['grpc-status']).toBeUndefined();
  });

  it('serves TLS with a PEM certificate and key', async () => {
    const { cert, key } = selfSignedCert();
    const { port } = await testServer({ tls: { cert: Buffer.from(cert), key: Buffer.from(key) } });
    const session = connect(port, { ca: cert, servername: 'localhost' }, 'https');
    const res = await call(session, '/test.Echo/Unary', Buffer.from('over TLS'));
    expect([res.code, res.messages.map(String)]).toEqual([0, ['over TLS']]);
    expect([session.encrypted, session.alpnProtocol]).toEqual([true, 'h2']);

    const untrusted = http2.connect(`https://127.0.0.1:${port}`, { servername: 'localhost' });
    clients.push(untrusted);
    await expect(new Promise((_, reject) => untrusted.once('error', reject))).rejects.toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    // A cleartext HTTP/2 client gets no gRPC service either.
    const cleartext = await call(connect(port), '/test.Echo/Unary', Buffer.from('x'));
    expect(cleartext.code).toBeNull();
  });

  it('fails calls with UNAVAILABLE while too many request bytes are in progress', async () => {
    const { server, port } = await testServer({ maxInflightBytes: 40 * 1024 });
    const session = connect(port);
    const held = Buffer.alloc(30 * 1024, 7);
    const head = Buffer.alloc(5);
    head.writeUInt32BE(held.length + 10, 1);
    const { stream, reply } = open(session, '/test.Echo/Unary');
    stream.write(Buffer.concat([head, held]));
    await vi.waitFor(() => expect(server.inflightBytes).toBe(held.length + 5));

    const busy = await call(session, '/test.Echo/Unary', Buffer.alloc(20 * 1024, 1));
    expect(busy).toMatchObject({ code: GrpcStatus.UNAVAILABLE, message: 'The Test gRPC server is busy (40 KiB of requests in progress); retry later' });
    expect(statusDetails(busy.details!)).toMatchObject({ typeUrl: 'type.googleapis.com/google.rpc.RetryInfo', retrySeconds: 1 });

    stream.end(Buffer.alloc(10, 7));
    const done = await reply;
    expect([done.code, done.messages[0]?.length]).toEqual([0, held.length + 10]);
    expect(server.inflightBytes).toBe(0);
    expect((await call(session, '/test.Echo/Unary', Buffer.alloc(20 * 1024, 1))).code).toBe(0);
  });

  it('closes idle connections with GOAWAY', async () => {
    const { server, port } = await testServer({ idleTimeoutMs: 150 });
    const session = connect(port);
    const goaway = new Promise<number>((resolve) => session.once('goaway', (code: number) => resolve(code)));
    expect((await call(session, '/test.Echo/Unary', Buffer.from('x'))).code).toBe(0);
    expect(server.connections).toBe(1);
    expect(await goaway).toBe(http2.constants.NGHTTP2_NO_ERROR);
    await vi.waitFor(() => expect(server.connections).toBe(0));
  });

  it('lets calls in progress finish on close, and cuts the rest off after the grace period', async () => {
    const { server, port, seen } = await testServer();
    const session = connect(port);
    const partial = open(session, '/test.Echo/Unary');
    const message = frameMessage(Buffer.from('finishing during shutdown'));
    partial.stream.write(message.subarray(0, 10));
    const slow = open(session, '/test.Echo/Slow');
    slow.stream.end(frameMessage(Buffer.from('never answered')));
    await vi.waitFor(() => expect(seen.running).toBe(1));

    const t0 = Date.now();
    const closing = server.close(300);
    // New calls are refused once shutdown starts; the call in progress completes.
    partial.stream.end(message.subarray(10));
    expect(await partial.reply).toMatchObject({ code: 0, messages: [Buffer.from('finishing during shutdown')] });
    await closing;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(seen.reasons).toEqual([expect.objectContaining({ code: GrpcStatus.CANCELLED })]);
    expect((await slow.reply).code).toBeNull();
    expect(server.port).toBeNull();
    await server.close();
  });
});

describe('OTLP/gRPC listener', () => {
  it('reports TLS files it cannot use', async () => {
    const missing = new OtlpGrpcListener(h.opsvorn.ctx, config({ tls: { certFile: '/nonexistent/opsvorn.crt', keyFile: '/nonexistent/opsvorn.key' } }));
    await expect(missing.start()).rejects.toThrow(/^cannot read the TLS certificate or key: ENOENT/);
    const notPem = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json');
    const invalid = new OtlpGrpcListener(h.opsvorn.ctx, config({ tls: { certFile: notPem, keyFile: notPem } }));
    await expect(invalid.start()).rejects.toThrow(/^invalid TLS certificate or key: /);
    expect([missing.port, invalid.port]).toEqual([null, null]);
  });

  it('reports a port in use without crashing, and stops cleanly', async () => {
    const first = await started();
    const port = first.port;
    vi.stubEnv('OPSVORN_OTLP_GRPC_PORT', String(port));
    const problem = `cannot listen on 127.0.0.1:${port}: port ${port} is already in use`;

    const service = otlpGrpcService(h.opsvorn.ctx);
    await expect(service.start()).rejects.toThrow(problem);
    await service.stop();
    expect(listenerStatus('otlpGrpc')?.error).toBe(problem);
    const setup = await h.api<{ listeners: Record<string, unknown> }>('GET', '/telemetry/setup');
    expect(setup.listeners.otlpGrpc).toEqual({ enabled: true, host: '127.0.0.1', port, tls: false, error: problem });

    await first.listener.stop();
    await first.listener.stop();
    setListenerStatus('otlpGrpc', null);
    await service.start();
    expect(intakeListeners().otlpGrpc).toEqual({ enabled: true, host: '127.0.0.1', port, tls: false });
    const health = await call(connect(port), OTLP_GRPC_PATHS.healthCheck, Buffer.alloc(0));
    expect(servingStatus(health.messages[0])).toBe(ServingStatus.SERVING);
    await service.stop();
    await service.stop();
    expect(listenerStatus('otlpGrpc')).toBeUndefined();
    const refused = http2.connect(`http://127.0.0.1:${port}`);
    clients.push(refused);
    await expect(new Promise((_, reject) => refused.once('error', reject))).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('does not start with invalid settings, and reports why', async () => {
    vi.stubEnv('OPSVORN_OTLP_GRPC_PORT', '4317');
    vi.stubEnv('OPSVORN_OTLP_GRPC_TLS_KEY', '/etc/opsvorn/tls.key');
    const service = otlpGrpcService(h.opsvorn.ctx);
    await expect(service.start()).rejects.toThrow('Set both OPSVORN_OTLP_GRPC_TLS_CERT and OPSVORN_OTLP_GRPC_TLS_KEY (PEM files) to serve OTLP/gRPC over TLS');
    expect(intakeListeners().otlpGrpc).toEqual({
      enabled: true,
      host: '127.0.0.1',
      port: 4317,
      tls: false,
      error: 'Set both OPSVORN_OTLP_GRPC_TLS_CERT and OPSVORN_OTLP_GRPC_TLS_KEY (PEM files) to serve OTLP/gRPC over TLS',
    });
    vi.stubEnv('OPSVORN_OTLP_GRPC_PORT', '');
    setListenerStatus('otlpGrpc', null);
    expect(intakeListeners().otlpGrpc).toEqual({ enabled: false, host: '127.0.0.1', port: null });
  });
});
