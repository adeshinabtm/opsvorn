// OTLP/gRPC (OPSVORN_OTLP_GRPC_PORT; 4317 in production): the OpenTelemetry collector services for
// traces, metrics and logs on the same decoding, conversion and delivery path as OTLP/HTTP, gRPC
// health checking (grpc.health.v1), and Jaeger remote sampling (GetSamplingStrategy) serving the
// Ingestion control rates. Calls carry an ingest key in their metadata ("authorization: Bearer
// vgi_..."); OPSVORN_OTLP_GRPC_KEY covers clients that send none.
import { readFile } from 'node:fs/promises';
import type { Ctx } from '../../engine/context';
import { renameFormerHeaders } from '../../lib/former-name';
import { requestScope, runInRequestScope } from '../../lib/request-scope';
import { errorMessage, HttpError } from '../../lib/util';
import type { TelemetryService } from '../runtime';
import { cumulativeTracker, deliver, type Delivery } from '../intake/deliver';
import { authenticateKey, extractKeyFrom, type IntakePrincipal } from '../intake/keys';
import { convertLogs, convertMetrics, convertSpans } from '../intake/otlp-convert';
import { countDataPoints } from '../intake/otlp-model';
import { decodeLogsProto, decodeMetricsProto, decodeTracesProto, encodeExportResponse } from '../intake/otlp-proto';
import { ProtoError, ProtoReader, ProtoWriter, WireType } from '../intake/protobuf';
import { type GrpcCall, GrpcError, type GrpcMethod, GrpcServer, GrpcStatus } from './grpc';
import { type AllowList, envInt, envPort, hostPort, isLoopback, listenerService, type ListenerSettings, parseAllowList } from './listener-util';
import { defaultEnvFor, type JaegerStrategy, jaegerStrategyFor, samplingControl } from './sampling';

const MB = 1024 * 1024;

export const OTLP_GRPC_PATHS = {
  traces: '/opentelemetry.proto.collector.trace.v1.TraceService/Export',
  metrics: '/opentelemetry.proto.collector.metrics.v1.MetricsService/Export',
  logs: '/opentelemetry.proto.collector.logs.v1.LogsService/Export',
  healthCheck: '/grpc.health.v1.Health/Check',
  healthWatch: '/grpc.health.v1.Health/Watch',
  jaegerSampling: '/jaeger.api_v2.SamplingManager/GetSamplingStrategy',
} as const;

/** Services grpc.health.v1 reports on ('' is the server as a whole). */
const HEALTH_SERVICES = new Set([
  '',
  'opentelemetry.proto.collector.trace.v1.TraceService',
  'opentelemetry.proto.collector.metrics.v1.MetricsService',
  'opentelemetry.proto.collector.logs.v1.LogsService',
  'grpc.health.v1.Health',
  'jaeger.api_v2.SamplingManager',
]);

/** grpc.health.v1.HealthCheckResponse.ServingStatus */
export const ServingStatus = { SERVING: 1, NOT_SERVING: 2, SERVICE_UNKNOWN: 3 } as const;

export interface OtlpGrpcConfig {
  host: string;
  port: number;
  /** PEM files (OPSVORN_OTLP_GRPC_TLS_CERT and _KEY): serve TLS instead of cleartext HTTP/2. */
  tls: { certFile: string; keyFile: string } | null;
  /** Ingest key for calls without credentials (OPSVORN_OTLP_GRPC_KEY). */
  key: string | null;
  /** Client addresses allowed to call (OPSVORN_OTLP_GRPC_ALLOW_CIDRS); null allows every client. */
  allowList: AllowList | null;
  maxMessageBytes: number;
  maxInflightBytes: number;
  maxConcurrentStreams: number;
  maxConnections: number;
  idleTimeoutMs: number;
}

/** The OTLP/gRPC listener settings from the environment (off unless OPSVORN_OTLP_GRPC_PORT is set). */
export function otlpGrpcSettings(env: NodeJS.ProcessEnv = process.env): ListenerSettings<OtlpGrpcConfig> {
  const host = env.OPSVORN_OTLP_GRPC_HOST?.trim() || '127.0.0.1';
  const { port, error } = envPort(env, 'OPSVORN_OTLP_GRPC_PORT');
  const off = (problem: string | null) => ({ config: null, error: problem, host, port });
  if (port === null) return off(error);
  const certFile = env.OPSVORN_OTLP_GRPC_TLS_CERT?.trim() || null;
  const keyFile = env.OPSVORN_OTLP_GRPC_TLS_KEY?.trim() || null;
  if (!certFile !== !keyFile) return off('Set both OPSVORN_OTLP_GRPC_TLS_CERT and OPSVORN_OTLP_GRPC_TLS_KEY (PEM files) to serve OTLP/gRPC over TLS');
  const allow = parseAllowList('OPSVORN_OTLP_GRPC_ALLOW_CIDRS', env.OPSVORN_OTLP_GRPC_ALLOW_CIDRS);
  if (allow.error) return off(allow.error);
  const maxMessageBytes = envInt(env, 'OPSVORN_OTLP_GRPC_MAX_MESSAGE_MB', 16, 1, 256) * MB;
  const config: OtlpGrpcConfig = {
    host,
    port,
    tls: certFile && keyFile ? { certFile, keyFile } : null,
    key: env.OPSVORN_OTLP_GRPC_KEY?.trim() || null,
    allowList: allow.list,
    maxMessageBytes,
    maxInflightBytes: Math.max(maxMessageBytes, envInt(env, 'OPSVORN_OTLP_GRPC_MAX_INFLIGHT_MB', 256, 1, 65_536) * MB),
    maxConcurrentStreams: envInt(env, 'OPSVORN_OTLP_GRPC_MAX_STREAMS', 100, 1, 10_000),
    maxConnections: envInt(env, 'OPSVORN_OTLP_GRPC_MAX_CONNECTIONS', 1024, 1, 100_000),
    idleTimeoutMs: envInt(env, 'OPSVORN_OTLP_GRPC_IDLE_TIMEOUT_S', 300, 0, 86_400) * 1000,
  };
  return { config, error: null, host, port };
}

// ---------------------------------------------------------------- authentication

const MISSING_KEY = 'Missing API key. Send an ingest key in the gRPC metadata as "authorization: Bearer vgi_…" (or x-opsvorn-key, dd-api-key)';

async function authenticate(ctx: Ctx, key: string, listenerKey: boolean): Promise<IntakePrincipal> {
  try {
    return await authenticateKey(ctx, key);
  } catch (err) {
    if (err instanceof HttpError && err.statusCode < 500) {
      if (listenerKey) throw new GrpcError(GrpcStatus.PERMISSION_DENIED, `The OTLP/gRPC port's key (OPSVORN_OTLP_GRPC_KEY) is not valid: ${err.message}`);
      throw new GrpcError(err.statusCode === 401 ? GrpcStatus.UNAUTHENTICATED : GrpcStatus.PERMISSION_DENIED, err.message);
    }
    ctx.log.warn(`OTLP/gRPC: cannot verify an ingest key: ${errorMessage(err)}`);
    throw new GrpcError(GrpcStatus.UNAVAILABLE, 'The ingest key cannot be verified right now; retry later', 5);
  }
}

/** The call's own key, else the listener's key; keyless loopback clients pass when `loopbackKeyless`. */
/** The key that authorized each call, so usage metering can attribute what the call writes. */
const callKeys = new WeakMap<GrpcCall, string | null>();

async function authorizeCall(ctx: Ctx, config: OtlpGrpcConfig, call: GrpcCall, loopbackKeyless = false): Promise<void> {
  renameFormerHeaders(call.metadata);
  const key = extractKeyFrom(call.metadata);
  if (key) callKeys.set(call, (await authenticate(ctx, key, false)).keyId);
  else if (config.key) callKeys.set(call, (await authenticate(ctx, config.key, true)).keyId);
  else if (!(loopbackKeyless && isLoopback(call.remoteAddress))) throw new GrpcError(GrpcStatus.UNAUTHENTICATED, MISSING_KEY);
}

// ---------------------------------------------------------------- methods

/** The gRPC status for an intake error (the same mapping as OTLP/HTTP error bodies). */
function intakeError(err: unknown): unknown {
  if (err instanceof ProtoError) return new GrpcError(GrpcStatus.INVALID_ARGUMENT, `Invalid protobuf payload: ${err.message}`);
  if (!(err instanceof HttpError)) return err;
  const s = err.statusCode;
  if (s === 502 || s === 503) return new GrpcError(GrpcStatus.UNAVAILABLE, err.message, 30);
  const code =
    s === 400 || s === 415
      ? GrpcStatus.INVALID_ARGUMENT
      : s === 401
        ? GrpcStatus.UNAUTHENTICATED
        : s === 403
          ? GrpcStatus.PERMISSION_DENIED
          : s === 404
            ? GrpcStatus.NOT_FOUND
            : s === 413 || s === 429
              ? GrpcStatus.RESOURCE_EXHAUSTED
              : GrpcStatus.INTERNAL;
  return new GrpcError(code, err.message);
}

function exportMethod(ctx: Ctx, config: OtlpGrpcConfig, run: (request: Buffer) => Promise<Delivery>): GrpcMethod {
  return {
    authorize: (call) => authorizeCall(ctx, config, call),
    async unary(request, call) {
      try {
        const d = await runInRequestScope(() => {
          requestScope()!.ingestKeyId = callKeys.get(call) ?? null;
          return run(request);
        });
        // Export*ServiceResponse with partial_success when records were rejected.
        return encodeExportResponse(d.rejected, d.rejected > 0 ? d.errors.join('; ') : '');
      } catch (err) {
        throw intakeError(err);
      }
    },
  };
}

/** A string field of a request message (HealthCheckRequest.service, SamplingStrategyParameters.serviceName). */
function stringField(request: Buffer, field: number): string {
  try {
    const r = new ProtoReader(request);
    let value = '';
    while (!r.done) {
      const [f, wire] = r.tag();
      if (f === field && wire === WireType.LEN) value = r.string();
      else r.skip(wire, f);
    }
    return value;
  } catch (err) {
    throw intakeError(err);
  }
}

const healthResponse = (status: number) => new ProtoWriter().uint(1, status).finish();

const doubleField = (field: number, value: number): Buffer => {
  // proto3 leaves out zero values.
  if (!value) return Buffer.alloc(0);
  const b = Buffer.alloc(9);
  b[0] = (field << 3) | WireType.I64;
  b.writeDoubleLE(value, 1);
  return b;
};
const lenField = (field: number, body: Buffer): Buffer => new ProtoWriter().raw(field, body).finish();
const probabilistic = (rate: number) => doubleField(1, rate);

/** jaeger.api_v2.SamplingStrategyResponse (strategyType PROBABILISTIC is the default, 0). */
export function encodeJaegerStrategy(s: JaegerStrategy): Buffer {
  const ops = s.operationSampling;
  const perOperation = Buffer.concat([
    doubleField(1, ops.defaultSamplingProbability),
    doubleField(2, ops.defaultLowerBoundTracesPerSecond),
    ...ops.perOperationStrategies.map((o) =>
      lenField(3, Buffer.concat([new ProtoWriter().string(1, o.operation).finish(), lenField(2, probabilistic(o.probabilisticSampling.samplingRate))])),
    ),
    doubleField(4, ops.defaultUpperBoundTracesPerSecond),
  ]);
  return Buffer.concat([lenField(2, probabilistic(s.probabilisticSampling.samplingRate)), lenField(4, perOperation)]);
}

/** Resolves when either signal aborts, without leaving listeners on the long-lived one. */
function untilAborted(a: AbortSignal, b: AbortSignal): Promise<void> {
  if (a.aborted || b.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      a.removeEventListener('abort', done);
      b.removeEventListener('abort', done);
      resolve();
    };
    a.addEventListener('abort', done);
    b.addEventListener('abort', done);
  });
}

export function otlpGrpcMethods(ctx: Ctx, config: OtlpGrpcConfig): Map<string, GrpcMethod> {
  const methods = new Map<string, GrpcMethod>();
  methods.set(
    OTLP_GRPC_PATHS.traces,
    exportMethod(ctx, config, (request) => deliver(ctx, 'spans', 'otlp', convertSpans(decodeTracesProto(request)), request.length)),
  );
  methods.set(
    OTLP_GRPC_PATHS.logs,
    exportMethod(ctx, config, (request) => deliver(ctx, 'logs', 'otlp', convertLogs(decodeLogsProto(request)), request.length)),
  );
  methods.set(
    OTLP_GRPC_PATHS.metrics,
    exportMethod(ctx, config, (request) => {
      const groups = decodeMetricsProto(request);
      const tracker = cumulativeTracker(ctx);
      const { result: converted, undo } = tracker.record(() => convertMetrics(groups, tracker));
      return deliver(ctx, 'metrics', 'otlp', { ...converted, undo }, request.length, countDataPoints(groups));
    }),
  );
  // Health checks carry no credentials (Kubernetes gRPC probes, grpc_health_probe).
  methods.set(OTLP_GRPC_PATHS.healthCheck, {
    unary(request, call) {
      const service = stringField(request, 1);
      if (!HEALTH_SERVICES.has(service)) throw new GrpcError(GrpcStatus.NOT_FOUND, `Unknown service "${service}"`);
      return healthResponse(call.shutdown.aborted ? ServingStatus.NOT_SERVING : ServingStatus.SERVING);
    },
  });
  methods.set(OTLP_GRPC_PATHS.healthWatch, {
    async serverStream(request, call, send) {
      const service = stringField(request, 1);
      send(healthResponse(HEALTH_SERVICES.has(service) ? ServingStatus.SERVING : ServingStatus.SERVICE_UNKNOWN));
      await untilAborted(call.signal, call.shutdown);
      if (call.signal.aborted) return;
      send(healthResponse(ServingStatus.NOT_SERVING));
      throw new GrpcError(GrpcStatus.UNAVAILABLE, 'The OTLP/gRPC server is shutting down');
    },
  });
  // Jaeger remote samplers (OTel Java jaeger_remote...) send no credentials: keyless on loopback.
  methods.set(OTLP_GRPC_PATHS.jaegerSampling, {
    authorize: (call) => authorizeCall(ctx, config, call, true),
    async unary(request) {
      const service = stringField(request, 1).trim();
      if (!service) throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'serviceName must be provided');
      if (service.length > 200) throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'serviceName must be at most 200 characters');
      const snapshot = await samplingControl(ctx).snapshot();
      // The request carries only the service name: resolve for the environment it sends traffic in.
      return encodeJaegerStrategy(jaegerStrategyFor(snapshot, service, defaultEnvFor(snapshot, service)));
    },
  });
  return methods;
}

const unknownMethod = (path: string) =>
  `Unknown method ${path}: this port serves OTLP (opentelemetry.proto.collector.{trace,metrics,logs}.v1 Export), grpc.health.v1.Health and jaeger.api_v2.SamplingManager`;

// ---------------------------------------------------------------- listener

export class OtlpGrpcListener {
  /** Who calls without credentials are attributed to (OPSVORN_OTLP_GRPC_KEY), after start(). */
  principal: IntakePrincipal | null = null;
  private server: GrpcServer | null = null;

  constructor(
    private readonly ctx: Ctx,
    readonly config: OtlpGrpcConfig,
    private readonly graceMs = 5000,
  ) {}

  /** The bound port (useful with port 0), or null when not listening. */
  get port(): number | null {
    return this.server?.port ?? null;
  }

  /** The running gRPC server (connection and memory counters). */
  get grpc(): GrpcServer | null {
    return this.server;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const { ctx, config } = this;
    if (config.key) {
      try {
        this.principal = await authenticateKey(ctx, config.key);
      } catch (err) {
        throw new Error(`OPSVORN_OTLP_GRPC_KEY was rejected: ${errorMessage(err)}`);
      }
    }
    let tls: { cert: Buffer; key: Buffer } | null = null;
    if (config.tls) {
      try {
        tls = { cert: await readFile(config.tls.certFile), key: await readFile(config.tls.keyFile) };
      } catch (err) {
        throw new Error(`cannot read the TLS certificate or key: ${errorMessage(err)}`);
      }
    }
    const server = new GrpcServer({
      name: 'OTLP/gRPC',
      log: ctx.log,
      methods: otlpGrpcMethods(ctx, config),
      unknownMethod,
      maxMessageBytes: config.maxMessageBytes,
      maxInflightBytes: config.maxInflightBytes,
      maxConcurrentStreams: config.maxConcurrentStreams,
      maxConnections: config.maxConnections,
      idleTimeoutMs: config.idleTimeoutMs,
      allowList: config.allowList,
      tls,
    });
    await server.listen(config.host, config.port);
    this.server = server;
    const where = hostPort(config.host, this.port);
    const attribution = this.principal ? `; calls without a key count as ingest key "${this.principal.name}"` : '';
    ctx.log.info(`OTLP/gRPC listening on ${where} (${tls ? 'TLS' : 'cleartext HTTP/2'}${attribution})`);
    if (!isLoopback(config.host)) {
      if (!tls) {
        ctx.log.warn(`OTLP/gRPC on ${where} is not encrypted: ingest keys cross the network in clear text (set OPSVORN_OTLP_GRPC_TLS_CERT and OPSVORN_OTLP_GRPC_TLS_KEY, or put a TLS proxy in front)`);
      }
      if (config.key && !config.allowList) {
        ctx.log.warn(`OTLP/gRPC on ${where} accepts calls without a key from every client that can reach it: restrict it with OPSVORN_OTLP_GRPC_ALLOW_CIDRS or a firewall`);
      }
    }
  }

  /** GOAWAY to every client, then waits for calls in progress (idempotent). */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) await server.close(this.graceMs);
  }
}

export function otlpGrpcService(ctx: Ctx, env: NodeJS.ProcessEnv = process.env): TelemetryService {
  const { config, error } = otlpGrpcSettings(env);
  return listenerService(ctx, 'otlpGrpc', 'wire-otlp-grpc', { error, create: config ? () => new OtlpGrpcListener(ctx, config) : null });
}
