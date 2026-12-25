// Google Cloud push endpoints, mounted at the server root (not under /api/v1): Pub/Sub push
// subscriptions deliver Log Router sink messages to POST /gcp/logs and Cloud Build, Cloud Deploy
// and Cloud Monitoring notifications to POST /gcp/events. Owned by the gcp-azure area.
//
// The ingest key comes from the URL (?api_key=) or a key header, because Pub/Sub puts its own
// OIDC token in Authorization; that token is required and verified once an
// audience or a service account is set on the Google Cloud page. Pub/Sub redelivers anything but a 2xx (for up to 7
// days, slowing the whole subscription down), so a request is acknowledged with 204 unless a
// retry can succeed: malformed or oversized messages are acked and counted as rejected, while a
// bad key or token, overload and storage outages get 4xx/5xx and are redelivered.
import type { FastifyError, FastifyReply } from 'fastify';
import { errorMessage, HttpError } from '../lib/util';
import { gcpResourceLabel } from '../shared/gcp';
import { gcpEventsBatch } from '../telemetry/gcp/events';
import type { GcpBatch } from '../telemetry/gcp/logentry';
import { bearerJwt, currentPushSettings, JwksUnavailableError, oidcRequired, pushTokenKeys, verifyPushToken } from '../telemetry/gcp/oidc';
import { gcpLogsBatch, parsePush, type PushBody } from '../telemetry/gcp/pubsub';
import { cloudPushKey, headerText, PUSH_KEY_MESSAGE, pushError, storeChanges } from '../telemetry/gcp/push-auth';
import { pushStats } from '../telemetry/gcp/stats';
import { decodeBody, intakeLimits, looksLikeJson, registerRawBodies } from '../telemetry/intake/body';
import { deliver } from '../telemetry/intake/deliver';
import { authenticateKey } from '../telemetry/intake/keys';
import { usageMeter } from '../telemetry/intake/usage';
import type { Routes } from './helpers';

/** Failures a redelivery can't fix: acknowledged and counted as rejected. */
const PERMANENT = new Set([400, 413, 415, 422]);

export const GCP_PUSH_PATHS = ['/gcp/logs', '/gcp/events'] as const;

function ack(reply: FastifyReply, accepted: number, rejected: number, error?: string) {
  reply.header('x-opsvorn-records-accepted', String(accepted)).header('x-opsvorn-records-rejected', String(rejected));
  if (error) reply.header('x-opsvorn-error', headerText(error));
  return reply.code(204).send();
}

export const gcpIntakeRoutes: Routes = (app, { ctx }) => {
  const limits = intakeLimits();
  const stats = pushStats(ctx, 'gcp');

  registerRawBodies(app, limits);

  app.addHook('onRequest', async (req) => {
    const key = cloudPushKey(req);
    if (!key) throw new HttpError(401, PUSH_KEY_MESSAGE);
    await authenticateKey(ctx, key);
    const settings = await currentPushSettings(ctx);
    if (!oidcRequired(settings)) return;
    const token = bearerJwt(req.headers.authorization);
    if (!token) {
      stats.token(false);
      throw new HttpError(401, 'Missing Pub/Sub OIDC token: enable authentication on the push subscription (this workspace requires it)');
    }
    try {
      await verifyPushToken(token, settings, pushTokenKeys());
    } catch (err) {
      if (err instanceof JwksUnavailableError) throw new HttpError(503, err.message);
      stats.token(false);
      throw new HttpError(401, `Invalid Pub/Sub OIDC token: ${errorMessage(err)}`);
    }
    stats.token(true);
  });

  app.addHook('onClose', async () => {
    await usageMeter(ctx)
      .close()
      .catch((err: unknown) => ctx.log.warn(`gcp intake: final usage flush failed: ${errorMessage(err)}`));
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const { status, message } = pushError(ctx, err, req, limits);
    const path = req.routeOptions.url;
    const permanent = PERMANENT.has(status);
    if (path) stats.request(path, permanent ? 1 : 0, permanent ? 1 : 0, message);
    if (permanent) {
      usageMeter(ctx).record('logs', 'gcp', 1, Number(req.headers['content-length']) || 0, 1);
      return ack(reply, 0, 1, message);
    }
    if (status === 503 || status === 429) reply.header('retry-after', '30');
    return reply.code(status).send({ error: message });
  });

  const route = (path: (typeof GCP_PUSH_PATHS)[number], build: (push: PushBody, now: number) => GcpBatch) =>
    app.post(path, { bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
      const { buffer } = await decodeBody(req, limits);
      const text = buffer.toString('utf8');
      let json: unknown;
      if (looksLikeJson(buffer)) {
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
      }
      const batch = build(parsePush(text, json, req.headers), Date.now());
      await storeChanges(ctx, 'gcp', batch.changes);
      const d = await deliver(ctx, 'logs', 'gcp', batch.logs, buffer.length);
      stats.request(path, d.received, d.rejected, d.rejected ? (d.errors[0] ?? null) : null);
      stats.logRecords += d.accepted;
      for (const [kind, n] of batch.kinds) stats.log(kind, gcpResourceLabel(kind), n);
      stats.changes(batch.changes);
      return ack(reply, d.accepted, d.rejected, d.rejected ? d.errors[0] : undefined);
    });

  route('/gcp/logs', gcpLogsBatch);
  route('/gcp/events', gcpEventsBatch);
};
