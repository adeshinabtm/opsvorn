// AWS push endpoints, mounted at the server root next to the other intake endpoints:
//   POST /aws/firehose  Amazon Data Firehose HTTP endpoint (metric streams, CloudWatch Logs,
//                       CloudTrail and EventBridge records, text lines)
//   POST /aws/events    EventBridge API destination (deployments, health events, CloudTrail writes)
// Both authenticate with an ingest key: Firehose sends it as X-Amz-Firehose-Access-Key, the
// EventBridge connection as X-Opsvorn-Key.
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { errorMessage, HttpError } from '../lib/util';
import { handleEvents, handleFirehose } from '../telemetry/aws/firehose';
import { decodeBody, intakeLimits, type IntakeLimits, registerRawBodies } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import type { Routes } from './helpers';

const MB = 1024 * 1024;
const FIREHOSE_PATH = '/aws/firehose';

/**
 * Body limits: Firehose buffers up to 64 MiB per request (4 MiB in Opsvorn's templates), so the
 * endpoint accepts OPSVORN_AWS_FIREHOSE_MAX_BODY_MB (default 64), decompressed included.
 */
export function awsIntakeLimits(env: Record<string, string | undefined> = process.env): IntakeLimits {
  const base = intakeLimits();
  const n = Number(env.OPSVORN_AWS_FIREHOSE_MAX_BODY_MB);
  const max = Math.round((Number.isFinite(n) && n > 0 ? Math.min(256, Math.max(1, n)) : 64) * MB);
  return { maxBodyBytes: Math.max(base.maxBodyBytes, max), maxDecompressedBytes: Math.max(base.maxDecompressedBytes, max) };
}

const firstHeader = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? '') : (v ?? ''));

export const awsIntakeRoutes: Routes = (app, { ctx }) => {
  const limits = awsIntakeLimits();
  const body = { bodyLimit: limits.maxBodyBytes };

  registerRawBodies(app, limits);

  app.addHook('onRequest', async (req) => {
    await authenticateIntake(ctx, req);
  });

  /** Firehose expects {"requestId","timestamp","errorMessage"} with the request id it sent. */
  const firehoseError = (req: FastifyRequest, reply: FastifyReply, status: number, message: string) => {
    const requestId = firstHeader(req.headers['x-amz-firehose-request-id']);
    return reply.code(status).type('application/json').send({ requestId, timestamp: Date.now(), errorMessage: message });
  };

  app.setErrorHandler((err: FastifyError, req, reply) => {
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      status = 413;
      message = `Request body exceeds ${Math.round(limits.maxBodyBytes / MB)} MB (OPSVORN_AWS_FIREHOSE_MAX_BODY_MB); lower the delivery stream's buffer size`;
    } else if (status >= 500 && !(err instanceof HttpError)) {
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'aws intake'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    if (status === 503 || status === 429) reply.header('retry-after', '30');
    if (req.routeOptions.url === FIREHOSE_PATH) {
      if (status >= 500) ctx.log.warn(`aws: Firehose delivery answered ${status}: ${message}`);
      return firehoseError(req, reply, status, message);
    }
    return reply.code(status).send({ error: message });
  });

  app.post(FIREHOSE_PATH, body, async (req, reply) => {
    const { buffer } = await decodeBody(req, limits);
    const res = await handleFirehose(ctx, req.headers, buffer);
    if (res.status === 503 || res.status === 429) reply.header('retry-after', '30');
    return reply.code(res.status).type('application/json').send(res.body);
  });

  app.post('/aws/events', body, async (req, reply) => {
    const { buffer } = await decodeBody(req, limits);
    const res = await handleEvents(ctx, req.headers, buffer);
    if (res.invalid > 0 && res.accepted === 0 && res.changes === 0) {
      return reply.code(400).send({ error: res.errors[0] ?? 'No EventBridge events in payload', ...res });
    }
    return reply.code(202).send(res);
  });
};
