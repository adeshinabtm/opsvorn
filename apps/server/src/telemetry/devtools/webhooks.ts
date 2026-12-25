// The webhook delivery pipeline shared by POST /webhooks/:provider/:token and the integration
// "send test event" button: verify → parse → dedupe → normalize → store, with a delivery log.
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import { countProduced, describeProduced, type DeliveryOutcome, type DevtoolsProduced, type DevtoolsTestResult } from '../../shared/devtools';
import { ingestNormalized } from './ingest';
import { claimDeliveryId, normalizeConfig, openSecret, recordDelivery, releaseDeliveryId, sourceOf, type IntegrationRow } from './integrations';
import type { Normalized } from './model';
import { adapterFor } from './providers';
import type { WebhookRequest } from './providers/common';

export interface WebhookOutcome {
  status: number;
  body: Record<string, unknown>;
  outcome: DeliveryOutcome;
  event: string;
  reason: string | null;
  deliveryId: string | null;
  produced: DevtoolsProduced;
  records: string[];
  signatureChecked: boolean;
}

export interface ProcessOptions {
  /** Describe what would be stored without storing anything (no delivery log, no dedupe). */
  dryRun?: boolean;
}

/** Runs one delivery through the pipeline and records it in the integration's delivery log. */
export async function processWebhook(ctx: Ctx, row: IntegrationRow, req: WebhookRequest, opts: ProcessOptions = {}): Promise<WebhookOutcome> {
  const started = Date.now();
  const out = await run(ctx, row, req, opts);
  if (!opts.dryRun) {
    await recordDelivery(
      ctx,
      row.id,
      {
        event: out.event.slice(0, 200),
        deliveryId: out.deliveryId?.slice(0, 200) ?? null,
        outcome: out.outcome,
        reason: out.reason,
        status: out.status,
        durationMs: Date.now() - started,
        bytes: req.body.length,
        produced: out.produced,
      },
      req.now,
    ).catch((err: unknown) => ctx.log.warn(`devtools: could not record a ${row.provider} delivery: ${errorMessage(err)}`));
  }
  return out;
}

async function run(ctx: Ctx, row: IntegrationRow, req: WebhookRequest, opts: ProcessOptions): Promise<WebhookOutcome> {
  const adapter = adapterFor(row.provider);
  const base = { event: 'unknown', deliveryId: null as string | null, produced: {}, records: [] as string[], signatureChecked: false };
  const finish = (status: number, outcome: DeliveryOutcome, reason: string | null, extra: Partial<WebhookOutcome> = {}): WebhookOutcome => {
    const body: Record<string, unknown> =
      outcome === 'accepted'
        ? { ok: true }
        : outcome === 'duplicate'
          ? { ok: true, duplicate: true }
          : outcome === 'ignored'
            ? { ok: true, ignored: reason }
            : { error: reason ?? 'Delivery failed' };
    const result: WebhookOutcome = { ...base, ...extra, status, outcome, reason, body };
    if (outcome === 'accepted') Object.assign(body, { event: result.event, produced: result.produced });
    return result;
  };

  if (!adapter) return finish(404, 'rejected', `The ${row.provider} integration is not available in this version of Opsvorn`);
  if (!row.enabled && !opts.dryRun) return finish(202, 'ignored', 'The integration is disabled');

  // Header-only names first, so rejected deliveries still show which event was refused.
  try {
    base.event = adapter.eventName(req, undefined) || 'unknown';
    base.deliveryId = adapter.deliveryId(req, undefined);
  } catch {
    // Payload-derived names are read after the signature check.
  }

  if (row.secret) {
    const secret = openSecret(ctx, row);
    if (!secret) return finish(401, 'rejected', 'The stored secret cannot be decrypted (was OPSVORN_SECRET changed?); rotate or re-enter it');
    const verdict = adapter.verify(req, secret);
    base.signatureChecked = true;
    if (!verdict.ok) return finish(401, 'rejected', verdict.reason);
  }

  let payload: unknown;
  try {
    payload = adapter.parse(req);
    base.event = adapter.eventName(req, payload) || 'unknown';
    base.deliveryId = adapter.deliveryId(req, payload);
  } catch (err) {
    return finish(400, 'rejected', err instanceof HttpError ? err.message : `Unreadable payload: ${errorMessage(err)}`);
  }

  let normalized: Normalized;
  try {
    normalized = adapter.normalize(payload, base.event, req);
  } catch (err) {
    if (err instanceof HttpError && err.statusCode < 500) return finish(err.statusCode, 'rejected', err.message);
    return finish(400, 'rejected', `Unexpected ${base.event} payload: ${errorMessage(err)}`);
  }
  base.event = normalized.event || base.event;

  if (normalized.ping) return finish(200, 'accepted', 'Ping received', { records: ['Ping received: the webhook is connected'] });
  if (normalized.ignored) return finish(202, 'ignored', normalized.ignored, { records: [`Ignored: ${normalized.ignored}`] });

  const claimed = base.deliveryId && !opts.dryRun ? await claimDeliveryId(ctx, row.id, base.deliveryId, req.now) : true;
  if (!claimed) return finish(200, 'duplicate', 'Already processed (duplicate delivery id)');

  try {
    const result = await ingestNormalized(ctx, sourceOf(row), normalized, { now: req.now, dryRun: opts.dryRun });
    if (!countProduced(result.produced)) {
      const reason = nothingReason(normalized);
      return finish(202, 'ignored', reason, { records: result.records.length ? result.records : [reason] });
    }
    return finish(200, 'accepted', null, { produced: result.produced, records: result.records });
  } catch (err) {
    if (base.deliveryId && !opts.dryRun) await releaseDeliveryId(ctx, row.id, base.deliveryId).catch(() => undefined);
    if (err instanceof HttpError && err.statusCode < 500) return finish(err.statusCode, 'rejected', err.message);
    ctx.log.error(`devtools: ${row.provider} ${base.event} delivery failed: ${errorMessage(err)}`);
    return finish(500, 'error', `Processing failed: ${errorMessage(err).slice(0, 300)}`);
  }
}

function nothingReason(n: Normalized): string {
  const pushesOnly = n.pushes.length > 0 && n.pullRequests.length + n.deployments.length + n.releases.length + n.pipelines.length + n.flags.length === 0;
  if (pushesOnly && n.pushes.every((p) => p.deleted)) return 'Branch or tag deleted: nothing to record';
  if (pushesOnly && n.pushes.every((p) => p.deleted || !p.commits.length)) return 'Push without new commits: nothing to record';
  return 'Nothing to record: the event was filtered out by the integration settings (record kinds or branch filters)';
}

/** Default repository for test events: the first literal repository rule, else an example. */
function sampleRepo(row: IntegrationRow): string {
  const host = row.provider === 'gitlab' ? 'https://gitlab.com' : row.provider === 'bitbucket' ? 'https://bitbucket.org' : 'https://github.com';
  const literal = normalizeConfig(row.config).services.find((r) => /^[\w.-]+(\/[\w.-]+)+$/.test(r.match));
  return `${host}/${literal?.match ?? 'acme/checkout'}`;
}

/** Signs a provider sample payload with the integration's secret and runs it through the pipeline without storing it. */
export async function testIntegration(ctx: Ctx, row: IntegrationRow, event?: string, now = Date.now()): Promise<DevtoolsTestResult> {
  const adapter = adapterFor(row.provider);
  if (!adapter) {
    return { ok: false, status: 404, outcome: 'rejected', event: event ?? 'unknown', reason: `The ${row.provider} integration is not available yet`, signatureChecked: false, produced: {}, records: [] };
  }
  if (event && !adapter.sampleEvents.includes(event)) {
    return { ok: false, status: 400, outcome: 'rejected', event, reason: `Unknown sample event "${event}" (try ${adapter.sampleEvents.join(', ')})`, signatureChecked: false, produced: {}, records: [] };
  }
  const sample = adapter.sample({ now, repoUrl: sampleRepo(row), event });
  const body = Buffer.from(JSON.stringify(sample.payload));
  const secret = row.secret ? openSecret(ctx, row) : null;
  const headers = adapter.sign(body, secret, { event: sample.event, deliveryId: `opsvorn-test-${now}`, now });
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  lower['content-type'] ??= 'application/json';
  const out = await processWebhook(ctx, row, { headers: lower, body, now }, { dryRun: true });
  const records = [...out.records];
  if (!row.enabled) records.push('Note: the integration is disabled, so real deliveries are ignored');
  if (out.outcome === 'accepted' && countProduced(out.produced)) records.unshift(`Would store ${describeProduced(out.produced)}`);
  return {
    ok: out.status < 300,
    status: out.status,
    outcome: out.outcome,
    event: out.event,
    reason: out.reason,
    signatureChecked: out.signatureChecked,
    produced: out.produced,
    records,
  };
}
