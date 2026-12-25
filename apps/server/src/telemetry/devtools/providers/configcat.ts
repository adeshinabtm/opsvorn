// ConfigCat webhooks (https://configcat.com/docs/advanced/notifications-webhooks/): one POST per
// config change in an environment, with the body the user configures (our guide gives a JSON
// template using ConfigCat's ##ConfigName##, ##EnvironmentName##, ##ChangeDetails## variables).
// Signed with X-ConfigCat-Webhook-Signature-V1: base64 HMAC-SHA256(signing key, id + timestamp + body),
// where id and timestamp come from X-ConfigCat-Webhook-ID and X-ConfigCat-Webhook-Timestamp.
import { emptyNormalized, ignoredEvent } from '../model';
import { header, hmac, reject, safeEqual, VERIFIED, type VerifyResult } from '../signatures';
import { arr, isObj, obj, str } from '../util';
import { parseJson, requireObject, tagValues, type ProviderAdapter, type Sample, type SampleOptions, type WebhookRequest } from './common';

const SIGNATURE_TOLERANCE_S = 300;

const signV1 = (key: string, id: string, timestamp: string, body: Buffer) => hmac('sha256', key, Buffer.concat([Buffer.from(id + timestamp), body])).toString('base64');

function verify(req: WebhookRequest, secret: string): VerifyResult {
  const id = header(req.headers, 'x-configcat-webhook-id');
  const timestamp = header(req.headers, 'x-configcat-webhook-timestamp');
  const signatures = header(req.headers, 'x-configcat-webhook-signature-v1');
  if (!id || !timestamp || !signatures) return reject('Missing X-ConfigCat-Webhook-ID, -Timestamp or -Signature-V1 header');
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(req.now / 1000 - ts) > SIGNATURE_TOLERANCE_S) return reject('X-ConfigCat-Webhook-Timestamp is more than 5 minutes off');
  const expected = signV1(secret, id, timestamp, req.body);
  // Two signatures are sent while a signing key is being rotated.
  for (const candidate of signatures.split(',')) {
    if (safeEqual(candidate.trim(), expected)) return VERIFIED;
  }
  return reject('Signature mismatch: check the webhook signing key');
}

/** "\r\nnew_checkout: false ➔ true" → the change of the first line that has an arrow. */
function transition(details: string | null): { from: string; to: string } | null {
  if (!details) return null;
  for (const line of details.split(/\r?\n/)) {
    const m = /^(?:[^:]*:\s*)?(.*?)\s*(?:➔|->|→)\s*(.*)$/.exec(line.trim());
    if (m) return { from: m[1]!.trim(), to: m[2]!.trim() };
  }
  return null;
}

function sample(_opts: SampleOptions): Sample {
  return {
    event: 'config.changed',
    payload: {
      configName: 'Main Config',
      configId: '08d8a0a4-6c3d-4e7c-8f4c-6a0b3f0d7a11',
      environmentName: 'Production',
      environmentId: '08d8a0a4-6c3d-4e7c-8f4c-6a0b3f0d7a12',
      url: 'https://app.configcat.com/08d8a0a4-6c3d-4e7c-8f4c-6a0b3f0d7a10/08d8a0a4-6c3d-4e7c-8f4c-6a0b3f0d7a11/08d8a0a4-6c3d-4e7c-8f4c-6a0b3f0d7a12',
      changedBy: 'Opsvorn Test (test@opsvorn.invalid)',
      changeDetails: [{ settingKey: 'newCheckout', event: 'changed', details: '\r\nnewCheckout: false ➔ true' }],
      service: 'checkout',
    },
  };
}

export const configcat: ProviderAdapter = {
  provider: 'configcat',
  sampleEvents: ['config.changed'],
  verify,
  parse: (req) => requireObject(parseJson(req.body)),
  eventName: () => 'config.changed',
  deliveryId: (req) => header(req.headers, 'x-configcat-webhook-id'),
  normalize(payload, event, req) {
    const p = obj(payload);
    const config = str(p.configName, 200);
    const env = str(p.environmentName, 200);
    if (!config && !env) return ignoredEvent(event, 'The body has no configName or environmentName: use the JSON body from the ConfigCat guide');
    const id = header(req.headers, 'x-configcat-webhook-id') ?? `${config}:${env}:${req.now}`;
    const tsHeader = Number(header(req.headers, 'x-configcat-webhook-timestamp'));
    const ts = Number.isFinite(tsHeader) && tsHeader > 0 ? tsHeader * 1000 : req.now;
    const author = str(p.changedBy, 200) ?? 'ConfigCat';
    const url = str(p.url);
    // Optional fields the user can add to the body template: "service" and "tags" ("service:checkout").
    const hints = [...new Set([str(p.service, 200), ...tagValues(arr(p.tags)), config].filter((x): x is string => Boolean(x)))];
    const tags = arr(p.tags).filter((t): t is string => typeof t === 'string').slice(0, 50);
    const items = arr(p.changeDetails).filter(isObj);
    const out = emptyNormalized(event);
    if (!items.length) {
      out.flags.push({
        externalId: `${id}:0`,
        ts,
        kind: 'config',
        project: config,
        key: config ?? 'config',
        name: config,
        env,
        serviceHints: hints,
        action: 'changed',
        summary: `${author} changed ${config ?? 'a config'}${env ? ` in ${env}` : ''}`,
        author,
        url,
        enabled: null,
        tags,
      });
      return out;
    }
    items.forEach((item, i) => {
      const key = str(item.settingKey, 300) ?? `setting ${i + 1}`;
      const kind = str(item.event, 50) ?? 'changed';
      const t = transition(str(item.details, 2000));
      let action = kind === 'deleted' ? 'deleted' : kind === 'created' || kind === 'added' ? 'created' : 'changed';
      let enabled: boolean | null = null;
      if (action === 'changed' && t && /^(true|false)$/i.test(t.from) && /^(true|false)$/i.test(t.to) && t.from.toLowerCase() !== t.to.toLowerCase()) {
        enabled = t.to.toLowerCase() === 'true';
        action = enabled ? 'enabled' : 'disabled';
      }
      out.flags.push({
        externalId: `${id}:${i}`,
        ts,
        kind: 'feature_flag',
        project: config,
        key,
        name: key,
        env,
        serviceHints: hints,
        action,
        summary: `${author} ${action} ${key}${env ? ` in ${env}` : ''}${action === 'changed' && t ? ` (${t.from} → ${t.to})`.slice(0, 200) : ''}`,
        author,
        url,
        enabled,
        tags,
      });
    });
    return out;
  },
  sign(body, secret, opts) {
    const timestamp = String(Math.floor(opts.now / 1000));
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'ConfigCat-Webhook/opsvorn-test',
      'x-configcat-webhook-id': opts.deliveryId.replace(/-/g, ''),
      'x-configcat-webhook-timestamp': timestamp,
    };
    if (secret) headers['x-configcat-webhook-signature-v1'] = signV1(secret, headers['x-configcat-webhook-id']!, timestamp, body);
    return headers;
  },
  sample,
};
