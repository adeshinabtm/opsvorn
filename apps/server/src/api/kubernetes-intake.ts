import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { errorMessage, HttpError } from '../lib/util';
import { decodeBody, intakeLimits, isJsonType, isProtobufType, looksLikeJson, mediaType, parseJsonBody, registerRawBodies, unsupportedType } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import { decodeLogsJson } from '../telemetry/intake/otlp-json';
import { decodeLogsProto, encodeExportResponse, encodeRpcStatus } from '../telemetry/intake/otlp-proto';
import { ProtoError } from '../telemetry/intake/protobuf';
import { ingestK8sLogs } from '../telemetry/kubernetes/ingest';
import type { Routes } from './helpers';

/** google.rpc.Code for an HTTP status (OTLP error responses carry a Status message). */
function grpcCode(status: number): number {
  if (status === 400 || status === 415) return 3; // INVALID_ARGUMENT
  if (status === 401) return 16; // UNAUTHENTICATED
  if (status === 403) return 7; // PERMISSION_DENIED
  if (status === 404) return 5; // NOT_FOUND
  if (status === 413 || status === 429) return 8; // RESOURCE_EXHAUSTED
  if (status === 503 || status === 502) return 14; // UNAVAILABLE
  return 13; // INTERNAL
}

type OtlpFormat = 'proto' | 'json';

const headerValue = (v: string | string[] | undefined): string | null => {
  const s = (Array.isArray(v) ? v[0] : v)?.trim();
  return s ? s : null;
};

/**
 * Kubernetes object intake, mounted at the root: `POST /k8s/otlp/v1/logs` receives the
 * OpenTelemetry Collector's `k8sobjects` receiver (pulled objects and watched events) over
 * OTLP/HTTP, JSON or protobuf, optionally compressed. Same ingest-key auth and response format as
 * `/v1/logs`. Metrics and traces belong on the regular OTLP endpoints.
 */
export const kubernetesIntakeRoutes: Routes = (app, { ctx }) => {
  const limits = intakeLimits();
  const formats = new WeakMap<FastifyRequest, OtlpFormat>();
  const body = { bodyLimit: limits.maxBodyBytes };

  registerRawBodies(app, limits);

  app.addHook('onRequest', async (req) => {
    if (req.method === 'OPTIONS') return;
    await authenticateIntake(ctx, req);
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') message = `Request body exceeds ${Math.round(limits.maxBodyBytes / 1048576)} MB`;
    else if (err instanceof ProtoError) {
      status = 400;
      message = `Invalid protobuf payload: ${err.message}`;
    } else if (status >= 500 && !(err instanceof HttpError)) {
      // The query string may carry an API key: log the route pattern only.
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? '/k8s/otlp'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    if (status === 503 || status === 429) reply.header('retry-after', '30');
    const format = formats.get(req) ?? (isProtobufType(mediaType(req)) ? 'proto' : 'json');
    if (format === 'proto') return reply.code(status).type('application/x-protobuf').send(encodeRpcStatus(grpcCode(status), message));
    return reply.code(status).send({ code: grpcCode(status), message, error: message });
  });

  async function otlpBody(req: FastifyRequest): Promise<{ buffer: Buffer; format: OtlpFormat }> {
    const mt = mediaType(req);
    let format: OtlpFormat | null = isProtobufType(mt) ? 'proto' : isJsonType(mt) ? 'json' : null;
    if (format) formats.set(req, format);
    else if (mt) throw unsupportedType(mt, 'application/x-protobuf or application/json');
    const { buffer } = await decodeBody(req, limits);
    if (!format) {
      format = looksLikeJson(buffer) ? 'json' : 'proto';
      formats.set(req, format);
    }
    return { buffer, format };
  }

  function otlpReply(reply: FastifyReply, format: OtlpFormat, rejected: number, errors: string[]) {
    const message = rejected > 0 ? errors.join('; ') : '';
    if (format === 'proto') return reply.code(200).type('application/x-protobuf').send(encodeExportResponse(rejected, message));
    if (!rejected) return reply.code(200).send({});
    return reply.code(200).send({ partialSuccess: { rejectedLogRecords: rejected, errorMessage: message } });
  }

  app.post('/k8s/otlp/v1/logs', body, async (req, reply) => {
    const { buffer, format } = await otlpBody(req);
    const groups = format === 'proto' ? decodeLogsProto(buffer) : decodeLogsJson(parseJsonBody(buffer));
    const d = await ingestK8sLogs(ctx, groups, { clusterHeader: headerValue(req.headers['x-opsvorn-cluster']), bytes: buffer.length });
    return otlpReply(reply, format, d.rejected, d.errors);
  });

  // A collector pointed at /k8s/otlp for every signal gets a clear answer instead of a bare 404.
  for (const signal of ['metrics', 'traces'] as const) {
    app.post(`/k8s/otlp/v1/${signal}`, body, async (req) => {
      formats.set(req, isProtobufType(mediaType(req)) ? 'proto' : 'json');
      throw new HttpError(404, `/k8s/otlp only accepts Kubernetes objects (logs from the k8sobjects receiver); send ${signal} to /v1/${signal}`);
    });
  }
};
