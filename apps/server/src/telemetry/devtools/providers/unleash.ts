// Unleash webhook integration: posts each event as JSON (or a custom body template) and sends the
// configured Authorization header value.
import { emptyNormalized, ignoredEvent, type FlagRecord } from '../model';
import { bodyHash, header, verifyToken } from '../signatures';
import { arr, authorName, get, isObj, num, obj, str, toMs, type Obj } from '../util';
import { parseJson, tagStrings, tagValues, type ProviderAdapter, type Sample, type SampleOptions } from './common';

const ACTIONS: Record<string, string> = {
  'feature-created': 'created',
  'feature-archived': 'archived',
  'feature-revived': 'revived',
  'feature-deleted': 'deleted',
  'feature-environment-enabled': 'enabled',
  'feature-environment-disabled': 'disabled',
  'feature-strategy-add': 'added a strategy to',
  'feature-strategy-update': 'changed a strategy of',
  'feature-strategy-remove': 'removed a strategy from',
  'feature-variants-updated': 'changed variants of',
  'feature-environment-variants-updated': 'changed variants of',
};

/** Events in any of the body shapes the webhook template can produce. */
function eventsOf(payload: unknown): Obj[] {
  if (Array.isArray(payload)) return payload.filter(isObj);
  const p = obj(payload);
  if (Array.isArray(p.events)) return p.events.filter(isObj);
  for (const k of ['event', 'json']) {
    const v = p[k];
    if (isObj(v)) return [v];
    if (typeof v === 'string') {
      try {
        const parsed: unknown = JSON.parse(v);
        if (isObj(parsed)) return [parsed];
      } catch {
        // not JSON
      }
    }
  }
  return isObj(payload) ? [p] : [];
}

function rollout(e: Obj): string | null {
  const r = num(get(e, 'data', 'parameters', 'rollout'));
  return r === null ? null : `${r}%`;
}

function sample(opts: SampleOptions): Sample {
  return {
    event: 'feature-environment-enabled',
    payload: {
      id: Math.floor(opts.now / 1000),
      type: 'feature-environment-enabled',
      createdBy: 'test@opsvorn.invalid',
      createdAt: new Date(opts.now).toISOString(),
      featureName: 'new-checkout',
      project: 'default',
      environment: 'production',
      data: null,
      preData: null,
      tags: [],
    },
  };
}

export const unleash: ProviderAdapter = {
  provider: 'unleash',
  sampleEvents: ['feature-environment-enabled'],
  verify: (req, secret) => verifyToken(header(req.headers, 'authorization'), secret, 'Bearer'),
  parse: (req) => parseJson(req.body),
  eventName(_req, payload) {
    const events = eventsOf(payload);
    if (events.length !== 1) return events.length ? 'batch' : 'unknown';
    return str(events[0]!.type, 100) ?? 'unknown';
  },
  deliveryId(_req, payload) {
    const events = eventsOf(payload);
    if (events.length !== 1) return null;
    const id = str(events[0]!.id, 100);
    return id ? `event:${id}` : null;
  },
  normalize(payload, event, req) {
    const events = eventsOf(payload);
    if (!events.length) return ignoredEvent(event, 'Body contains no Unleash event');
    const out = emptyNormalized(event);
    const skipped: string[] = [];
    for (const e of events) {
      const type = str(e.type, 100) ?? 'unknown';
      const verb = ACTIONS[type];
      const key = str(e.featureName, 300) ?? str(get(e, 'data', 'name'), 300);
      if (!verb || !key) {
        skipped.push(type);
        continue;
      }
      const tags = arr(e.tags);
      const author = authorName(e.createdBy) ?? 'Unleash';
      const env = str(e.environment, 200);
      const pct = type.startsWith('feature-strategy') ? rollout(e) : null;
      const record: FlagRecord = {
        externalId: str(e.id, 100) ?? bodyHash(JSON.stringify(e)),
        ts: toMs(e.createdAt) ?? req.now,
        kind: 'feature_flag',
        project: str(e.project, 200),
        key,
        name: key,
        env,
        serviceHints: tagValues(tags),
        action: verb,
        summary: `${author} ${verb} ${key}${env ? ` in ${env}` : ''}${pct ? ` (rollout ${pct})` : ''}`,
        author,
        url: null,
        enabled: type === 'feature-environment-enabled' ? true : type === 'feature-environment-disabled' ? false : null,
        tags: tagStrings(tags),
      };
      out.flags.push(record);
    }
    if (!out.flags.length) return ignoredEvent(event, `Unleash event "${skipped[0] ?? event}" is not a flag state change`);
    return out;
  },
  sign(_body, secret) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'unleash-webhook/opsvorn-test' };
    if (secret) headers.authorization = secret;
    return headers;
  },
  sample,
};
