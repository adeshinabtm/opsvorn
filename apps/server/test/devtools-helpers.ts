// Shared helpers for the dev tools tests: provider fixtures (trimmed, anonymized copies of the
// documented example payloads), connecting integrations through the API and sending deliveries
// signed exactly the way each provider signs them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { LightMyRequestResponse } from 'fastify';
import type { DevtoolsIntegrationCreated } from '../src/shared/devtools';
import { adapterFor } from '../src/telemetry/devtools/providers';
import type { Harness, Json } from './intake-helpers';

const FIXTURES = path.join(__dirname, 'fixtures', 'devtools');

/** A fresh copy of a fixture payload (`test/fixtures/devtools/<provider>/<name>.json`). */
export function fixture(provider: string, name: string): Json {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, provider, `${name}.json`), 'utf8')) as Json;
}

export interface Connected {
  id: string;
  provider: string;
  /** Path of the webhook URL (`/webhooks/<provider>/<token>`). */
  path: string;
  webhookUrl: string;
  /** The secret the provider signs with (generated or supplied), or null. */
  secret: string | null;
}

export async function connect(h: Harness, provider: string, body: Json = {}, cookie?: string): Promise<Connected> {
  const res = await h.api<DevtoolsIntegrationCreated>('POST', '/devtools/integrations', { provider, ...body }, cookie);
  return {
    id: res.integration.id,
    provider,
    path: new URL(res.webhookUrl).pathname,
    webhookUrl: res.webhookUrl,
    secret: (body.secret as string | undefined) ?? res.secret,
  };
}

export interface DeliverOptions {
  /** Provider event name the adapter signs for (e.g. GitHub's X-GitHub-Event). */
  event?: string;
  deliveryId?: string;
  /** Overrides the signing secret (null: unsigned). */
  secret?: string | null;
  headers?: Record<string, string | undefined>;
  now?: number;
  gzip?: boolean;
  /** Sent to this path instead of the integration's. */
  path?: string;
}

/** Sends `payload` to the integration's webhook URL, signed like the provider would. */
export function deliver(h: Harness, c: Connected, payload: unknown, opts: DeliverOptions = {}): Promise<LightMyRequestResponse> {
  const adapter = adapterFor(c.provider);
  if (!adapter) throw new Error(`no adapter for ${c.provider}`);
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  const secret = opts.secret === undefined ? c.secret : opts.secret;
  const signed = adapter.sign(body, secret, { event: opts.event ?? adapter.sampleEvents[0]!, deliveryId: opts.deliveryId ?? crypto.randomUUID(), now: opts.now ?? Date.now() });
  const headers: Record<string, string> = { ...signed };
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    if (v === undefined) delete headers[k];
    else headers[k] = v;
  }
  let sent = body;
  if (opts.gzip) {
    sent = zlib.gzipSync(body);
    headers['content-encoding'] = 'gzip';
  }
  return h.opsvorn.app.inject({ method: 'POST', url: opts.path ?? c.path, payload: sent, headers });
}

/** A 40-char hex sha derived from a label. */
export const shaOf = (label: string) => crypto.createHash('sha1').update(label).digest('hex');

export const iso = (ms: number) => new Date(ms).toISOString();

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
