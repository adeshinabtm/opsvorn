// Azure push endpoints, mounted at the server root (not under /api/v1). Owned by the gcp-azure
// area.
// - POST /azure/logs: diagnostic-settings records (`{"records": [...]}` envelopes, possibly
//   several concatenated, or plain arrays) posted by the Event Hubs forwarder function
//   (deploy/azure/forwarder) → logs, Application Insights spans and Activity Log change events.
// - POST /azure/eventgrid: Event Grid webhook deliveries (Event Grid schema or CloudEvents 1.0,
//   batched or binary mode) → logs and change events, after one of the two validation
//   handshakes: a SubscriptionValidationEvent answered with its code (Event Grid schema), or an
//   OPTIONS request with WebHook-Request-Origin answered with WebHook-Allowed-Origin (CloudEvents).
// The ingest key comes from the URL (?api_key=) or a key header: Event Grid may put its own Entra
// ID token in Authorization. Retries: the forwarder retries 408/429/5xx; Event Grid retries
// everything but 400, 401, 403 and 413.
import type { FastifyError } from 'fastify';
import { errorMessage, HttpError } from '../lib/util';
import { convertGridEvents, parseGridBody, validationCode } from '../telemetry/azure/eventgrid';
import { splitAzureBody } from '../telemetry/azure/body';
import { convertAzureRecords } from '../telemetry/azure/records';
import { cloudPushKey, PUSH_KEY_MESSAGE, pushError, storeChanges } from '../telemetry/gcp/push-auth';
import { pushStats } from '../telemetry/gcp/stats';
import { decodeBody, intakeLimits, registerRawBodies } from '../telemetry/intake/body';
import { deliver } from '../telemetry/intake/deliver';
import { authenticateKey } from '../telemetry/intake/keys';
import { usageMeter } from '../telemetry/intake/usage';
import type { Routes } from './helpers';

const MAX_ERRORS = 10;

const firstHeader = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || null;

export const azureIntakeRoutes: Routes = (app, { ctx }) => {
  const limits = intakeLimits();
  const stats = pushStats(ctx, 'azure');
  const body = { bodyLimit: limits.maxBodyBytes };

  registerRawBodies(app, limits);

  app.addHook('onRequest', async (req) => {
    const key = cloudPushKey(req);
    if (!key) throw new HttpError(401, PUSH_KEY_MESSAGE);
    await authenticateKey(ctx, key);
  });

  app.addHook('onClose', async () => {
    await usageMeter(ctx)
      .close()
      .catch((err: unknown) => ctx.log.warn(`azure intake: final usage flush failed: ${errorMessage(err)}`));
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const { status, message } = pushError(ctx, err, req, limits);
    const path = req.routeOptions.url;
    if (path && req.method === 'POST') stats.request(path, 0, 0, message);
    if (status === 503 || status === 429) reply.header('retry-after', '30');
    return reply.code(status).send({ error: message });
  });

  app.post('/azure/logs', body, async (req) => {
    const { buffer } = await decodeBody(req, limits);
    const split = splitAzureBody(buffer.toString('utf8'));
    if (!split.values.length && split.invalid) throw new HttpError(400, `Invalid JSON body: ${split.errors[0] ?? 'unparsable'}`);
    const batch = convertAzureRecords(split.values, Date.now());
    batch.logs.invalid += split.invalid;
    batch.logs.errors.unshift(...split.errors);
    const changes = await storeChanges(ctx, 'azure', batch.changes);
    const spans = await deliver(ctx, 'spans', 'azure', batch.spans, 0);
    const logs = await deliver(ctx, 'logs', 'azure', batch.logs, buffer.length);
    const received = logs.received + spans.received;
    const rejected = logs.rejected + spans.rejected;
    const errors = [...logs.errors, ...spans.errors].slice(0, MAX_ERRORS);
    stats.request('/azure/logs', received, rejected, rejected ? (errors[0] ?? null) : null);
    for (const [key, c] of batch.categories) stats.log(key, c.label, c.count);
    stats.logRecords += logs.accepted;
    stats.spans += spans.accepted;
    stats.changes(batch.changes);
    return { received, accepted: logs.accepted + spans.accepted, rejected, errors, logs: logs.accepted, spans: spans.accepted, changes };
  });

  // CloudEvents 1.0 abuse protection (https://github.com/cloudevents/spec/blob/main/cloudevents/http-webhook.md#4-abuse-protection).
  app.options('/azure/eventgrid', async (req, reply) => {
    reply.header('allow', 'OPTIONS, POST');
    const origin = firstHeader(req.headers['webhook-request-origin']);
    if (!origin) return reply.code(204).send();
    return reply.code(200).header('webhook-allowed-origin', origin).header('webhook-allowed-rate', '*').send();
  });

  app.post('/azure/eventgrid', body, async (req) => {
    const { buffer } = await decodeBody(req, limits);
    const text = buffer.toString('utf8');
    let payload: unknown;
    if (text.trim()) {
      try {
        payload = JSON.parse(text);
      } catch {
        // A binary-mode CloudEvent may carry any data; anything else must be JSON.
        if (!firstHeader(req.headers['ce-specversion'])) throw new HttpError(400, 'Invalid JSON body');
        payload = text;
      }
    }
    const grid = parseGridBody(payload, req.headers);
    const code = validationCode(grid.events);
    if (code !== null) {
      stats.request('/azure/eventgrid', 0, 0, null);
      return { validationResponse: code };
    }
    if (!grid.events.length && grid.invalid) throw new HttpError(400, grid.errors[0] ?? 'No events in the request');
    const batch = convertGridEvents(grid.events, Date.now());
    batch.logs.invalid += grid.invalid;
    batch.logs.errors.unshift(...grid.errors);
    const changes = await storeChanges(ctx, 'azure', batch.changes);
    const d = await deliver(ctx, 'logs', 'azure', batch.logs, buffer.length);
    stats.request('/azure/eventgrid', d.received, d.rejected, d.rejected ? (d.errors[0] ?? null) : null);
    stats.logRecords += d.accepted;
    for (const [type, n] of batch.types) stats.log(`eventgrid:${type}`, `Event Grid: ${type}`, n);
    stats.changes(batch.changes);
    return { received: d.received, accepted: d.accepted, rejected: d.rejected, errors: d.errors, changes };
  });
};
