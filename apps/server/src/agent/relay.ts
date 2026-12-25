// The local ports of applications that send OpenTelemetry over gRPC or use Datadog's tracing
// libraries. The workspace answers them itself: its answers say what to repeat and how much to sample.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GrpcError, type GrpcMethod, GrpcServer, GrpcStatus } from '../telemetry/wire/grpc';

const MB = 1024 * 1024;

/** The body of a request, or null when it is larger than `limit`. */
export async function readBody(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

type Forward<T extends unknown[]> = (...args: T) => Promise<Response>;

const GRPC_CODES: Record<number, number> = {
  400: GrpcStatus.INVALID_ARGUMENT, 401: GrpcStatus.UNAUTHENTICATED, 403: GrpcStatus.PERMISSION_DENIED, 413: GrpcStatus.INVALID_ARGUMENT, 415: GrpcStatus.INVALID_ARGUMENT, 422: GrpcStatus.INVALID_ARGUMENT,
};

/** OpenTelemetry's Export calls. Their messages are the bodies of OTLP over HTTP. */
export function otlpServer(forward: Forward<[path: string, message: Buffer]>) {
  const methods = new Map(
    (['Trace', 'Metrics', 'Logs'] as const).map((name): [string, GrpcMethod] => {
      const signal = name.toLowerCase();
      const path = `/v1/${name === 'Trace' ? 'traces' : signal}`;
      return [`/opentelemetry.proto.collector.${signal}.v1.${name}Service/Export`, {
        async unary(request) {
          const res = await forward(path, request).catch(() => null);
          if (res?.ok) return Buffer.from(await res.arrayBuffer());
          await res?.body?.cancel();
          // Everything else is worth another try, which clients make after UNAVAILABLE only.
          throw new GrpcError(GRPC_CODES[res?.status ?? 0] ?? GrpcStatus.UNAVAILABLE, res ? `The workspace answered HTTP ${res.status}.` : 'The workspace cannot be reached.');
        },
      }];
    }),
  );
  return new GrpcServer({
    name: 'OpenTelemetry over gRPC', log: { debug() {}, info() {}, warn: console.warn, error: console.error }, methods,
    maxMessageBytes: 8 * MB, maxInflightBytes: 64 * MB, maxConcurrentStreams: 100, maxConnections: 1000, idleTimeoutMs: 0, allowList: null, tls: null,
  });
}

/** What tracing libraries send to the port of their agent. */
export function tracerHandler(forward: Forward<[path: string, init: { method: string; headers: Record<string, string>; body?: Buffer<ArrayBuffer> }]>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    // Web pages must not be able to use the agent.
    if (req.headers.origin) return void res.writeHead(403).end();
    try {
      const { pathname, search } = new URL(req.url ?? '/', 'http://localhost');
      const body = req.method === 'GET' ? undefined : await readBody(req, 32 * MB);
      if (body === null) return void res.writeHead(413, { connection: 'close' }).end();
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string' && /^(?:x-datadog-|datadog-|dd-(?!api-key)|content-(?:type|encoding)$|accept$|if-none-match$)/.test(name)) headers[name] = value;
      }
      const upstream = await forward(pathname + search, { method: req.method ?? 'GET', headers, ...(body?.length && { body }) });
      for (const [name, value] of upstream.headers) {
        if (/^(?:x-datadog-|datadog-|content-type$|etag$|cache-control$|retry-after$)/.test(name)) res.setHeader(name, value);
      }
      res.writeHead(upstream.status).end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"The workspace cannot be reached."}');
    }
  };
}
