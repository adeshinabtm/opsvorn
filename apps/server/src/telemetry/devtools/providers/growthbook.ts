// GrowthBook event webhooks (Settings → Webhooks, JSON or raw payload): feature.created, feature.updated,
// feature.deleted with the feature and the attributes the update changed; signed with
// X-GrowthBook-Signature: <hex HMAC-SHA256(signing key, raw body)>.
import { emptyNormalized, ignoredEvent, type FlagRecord } from '../model';
import { bodyHash, header, hmac, isStandardWebhooksSecret, verifyHexHmac, verifyStandardWebhook, type VerifyResult } from '../signatures';
import { arr, bool, isObj, obj, str, toMs, type Obj } from '../util';
import { parseJson, requireObject, tagStrings, tagValues, type ProviderAdapter, type Sample, type SampleOptions, type WebhookRequest } from './common';

const json = (v: unknown) => JSON.stringify(v ?? null);

function actorName(user: unknown): string {
  const u = obj(user);
  return str(u.name, 200) ?? str(u.email, 200) ?? (u.type === 'api_key' ? 'GrowthBook API' : 'GrowthBook');
}

interface Change {
  env: string | null;
  action: string;
  enabled: boolean | null;
}

/** What a feature.updated changed, per environment where it can tell. */
function updateChanges(feature: Obj, previous: Obj, envs: string[]): Change[] {
  if ('archived' in previous && bool(previous.archived) !== bool(feature.archived)) return [{ env: null, action: feature.archived ? 'archived' : 'unarchived', enabled: null }];
  const out: Change[] = [];
  const nowEnvs = obj(feature.environments);
  const prevEnvs = isObj(previous.environments) ? previous.environments : null;
  if (prevEnvs) {
    for (const env of new Set([...Object.keys(prevEnvs), ...Object.keys(nowEnvs)])) {
      const before = obj(prevEnvs[env]);
      const after = obj(nowEnvs[env]);
      const was = bool(before.enabled);
      const is = bool(after.enabled);
      if (was !== is && is !== null) out.push({ env, action: is ? 'enabled' : 'disabled', enabled: is });
      else if (json(before.rules) !== json(after.rules)) out.push({ env, action: 'changed the rules of', enabled: is });
      else if (json(before.defaultValue) !== json(after.defaultValue)) out.push({ env, action: 'changed the default value of', enabled: is });
    }
  }
  if (!out.length && 'defaultValue' in previous && json(previous.defaultValue) !== json(feature.defaultValue)) out.push({ env: null, action: 'changed the default value of', enabled: null });
  if (!out.length) {
    for (const env of envs.length ? envs : [null]) out.push({ env, action: 'updated', enabled: env ? bool(obj(nowEnvs[env]).enabled) : null });
  }
  return out;
}

function sample(opts: SampleOptions): Sample {
  const created = Math.floor(opts.now / 1000) * 1000;
  const env = (enabled: boolean) => ({ enabled, defaultValue: 'false', rules: [] });
  const feature = {
    id: 'new-checkout',
    dateCreated: new Date(opts.now - 86_400_000).toISOString(),
    dateUpdated: new Date(created).toISOString(),
    archived: false,
    description: 'Test feature sent by Opsvorn',
    owner: 'Opsvorn Test',
    project: 'prj_opsvorn_test',
    valueType: 'boolean',
    defaultValue: 'false',
    tags: ['service:checkout'],
    environments: { production: env(true), staging: env(true) },
    revision: { version: 3, comment: '', date: new Date(created).toISOString(), publishedBy: 'test@opsvorn.invalid' },
  };
  return {
    event: 'feature.updated',
    payload: {
      event: 'feature.updated',
      object: 'feature',
      api_version: '2024-07-31',
      created,
      data: { object: feature, previous_attributes: { environments: { production: env(false), staging: env(true) }, dateUpdated: new Date(created - 3_600_000).toISOString() } },
      user: { type: 'dashboard', id: 'u_opsvorn_test', email: 'test@opsvorn.invalid', name: 'Opsvorn Test' },
      tags: ['service:checkout'],
      environments: ['production'],
    },
  };
}

/**
 * X-GrowthBook-Signature (hex HMAC-SHA256 of the body) is what event webhooks send. Without it, accept
 * Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature), which GrowthBook SDK
 * webhooks also send, signed with the key's own bytes unless it is a whsec_ secret.
 */
function verify(req: WebhookRequest, secret: string): VerifyResult {
  const signature = header(req.headers, 'x-growthbook-signature');
  if (signature || !header(req.headers, 'webhook-signature')) return verifyHexHmac(signature, secret, req.body);
  return verifyStandardWebhook(req.headers, secret, req.body, req.now, !isStandardWebhooksSecret(secret));
}

export const growthbook: ProviderAdapter = {
  provider: 'growthbook',
  sampleEvents: ['feature.updated'],
  verify,
  parse: (req) => requireObject(parseJson(req.body)),
  eventName: (_req, payload) => str(obj(payload).event, 100) ?? 'unknown',
  deliveryId: () => null,
  normalize(payload, event, req) {
    if (event === 'webhook.test') return { ...emptyNormalized(event), ping: true };
    if (!event.startsWith('feature.')) return ignoredEvent(event, `GrowthBook "${event}" events are not feature changes`);
    const p = obj(payload);
    const data = obj(p.data);
    // The "raw" payload type keeps the pre-2024 shape: data.current and the whole previous feature.
    const legacy = !isObj(data.object) && (isObj(data.current) || isObj(data.previous));
    const feature = obj(legacy ? (data.current ?? data.previous) : data.object);
    const key = str(feature.id, 300);
    if (!key) return ignoredEvent(event, 'Payload has no feature');
    const envs = arr(p.environments).map((e) => str(e, 200)).filter((e): e is string => Boolean(e));
    const verb = event.slice('feature.'.length);
    const changes: Change[] =
      verb === 'created' ? [{ env: null, action: 'created', enabled: null }] : verb === 'deleted' ? [{ env: null, action: 'deleted', enabled: null }] : updateChanges(feature, obj(legacy ? data.previous : data.previous_attributes), envs);
    const author = actorName(p.user);
    const ts = toMs(p.created) ?? toMs(feature.dateUpdated) ?? req.now;
    const tags = [...arr(feature.tags), ...arr(p.tags)];
    const project = str(feature.project, 200);
    const hints = [...new Set([...tagValues(tags), ...(project ? [project] : [])])];
    const out = emptyNormalized(event);
    for (const c of changes) {
      const record: FlagRecord = {
        externalId: bodyHash([event, key, str(p.id) ?? String(p.created ?? ''), str(feature.dateUpdated), c.env, c.action].join('|')),
        ts,
        kind: feature.valueType === 'json' ? 'config' : 'feature_flag',
        project,
        key,
        name: key,
        env: c.env,
        serviceHints: hints,
        action: c.action,
        summary: `${author} ${c.action} ${key}${c.env ? ` in ${c.env}` : ''}`,
        author,
        url: null,
        enabled: c.enabled,
        tags: [...new Set(tagStrings(tags))].slice(0, 50),
      };
      out.flags.push(record);
    }
    return out;
  },
  sign(body, secret) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'GrowthBook Webhook' };
    if (secret) headers['x-growthbook-signature'] = hmac('sha256', secret, body).toString('hex');
    return headers;
  },
  sample,
};
