// Flagsmith environment webhooks: FLAG_UPDATED / FLAG_DELETED with the previous and new state;
// signed with X-Flagsmith-Signature: <hex HMAC-SHA256 of the raw body>.
import { emptyNormalized, ignoredEvent } from '../model';
import { bodyHash, header, hmac, verifyHexHmac } from '../signatures';
import { arr, authorName, bool, get, isObj, obj, str, toMs, type Obj } from '../util';
import { parseJson, requireObject, type ProviderAdapter, type Sample, type SampleOptions } from './common';

function segmentName(state: Obj): string | null {
  const fs = state.feature_segment;
  if (!isObj(fs)) return null;
  return str(get(fs, 'segment', 'name'), 200) ?? str(fs.segment, 200) ?? str(fs.name, 200);
}

const stateValue = (s: Obj) => JSON.stringify([s.feature_state_value ?? null, arr(s.multivariate_feature_state_values).map((v) => [get(v, 'multivariate_feature_option', 'value'), get(v, 'percentage_allocation')])]);

function sample(opts: SampleOptions): Sample {
  const state = (enabled: boolean) => ({
    enabled,
    environment: { id: 1, name: 'Production' },
    feature: { id: 42, name: 'new_checkout', type: 'STANDARD', project: { id: 7, name: 'Shop' } },
    feature_segment: null,
    feature_state_value: null,
    identity: null,
    identity_identifier: null,
  });
  return { event: 'FLAG_UPDATED', payload: { data: { changed_by: 'test@opsvorn.invalid', new_state: state(true), previous_state: state(false), timestamp: new Date(opts.now).toISOString() }, event_type: 'FLAG_UPDATED' } };
}

export const flagsmith: ProviderAdapter = {
  provider: 'flagsmith',
  sampleEvents: ['FLAG_UPDATED'],
  verify: (req, secret) => verifyHexHmac(header(req.headers, 'x-flagsmith-signature'), secret, req.body),
  parse: (req) => requireObject(parseJson(req.body)),
  eventName: (_req, payload) => str(obj(payload).event_type, 100) ?? 'unknown',
  deliveryId: () => null,
  normalize(payload, event, req) {
    if (event !== 'FLAG_UPDATED' && event !== 'FLAG_DELETED') return ignoredEvent(event, `Flagsmith "${event}" events are not flag changes`);
    const data = obj(obj(payload).data);
    const next = obj(data.new_state);
    const prev = isObj(data.previous_state) ? data.previous_state : null;
    const state = event === 'FLAG_DELETED' && prev ? prev : next;
    const feature = obj(state.feature);
    const key = str(feature.name, 300);
    if (!key) return ignoredEvent(event, 'Payload has no feature');
    const env = str(get(state, 'environment', 'name'), 200);
    const identity = str(state.identity_identifier, 200);
    const segment = segmentName(state);
    let action: string;
    let enabled: boolean | null = bool(next.enabled);
    if (event === 'FLAG_DELETED') {
      action = 'deleted';
      enabled = null;
    } else if (!prev) action = 'created';
    else if (bool(prev.enabled) !== bool(next.enabled)) action = next.enabled ? 'enabled' : 'disabled';
    else if (stateValue(prev) !== stateValue(next)) action = 'changed the value of';
    else action = 'updated';
    const scope = identity ? ` for identity ${identity}` : segment ? ` for segment ${segment}` : '';
    const author = authorName(data.changed_by) ?? 'Flagsmith';
    const ts = toMs(data.timestamp) ?? req.now;
    const out = emptyNormalized(event);
    out.flags.push({
      externalId: bodyHash([event, str(data.timestamp), str(feature.id), str(get(state, 'environment', 'id')), identity, segment].join('|')),
      ts,
      kind: feature.type === 'CONFIG' ? 'config' : 'feature_flag',
      project: str(get(feature, 'project', 'name'), 200),
      key,
      name: key,
      env,
      serviceHints: [str(get(feature, 'project', 'name'), 200)].filter((x): x is string => Boolean(x)),
      action,
      summary: `${author} ${action} ${key}${scope}${env ? ` in ${env}` : ''}`,
      author,
      url: null,
      enabled,
      tags: [identity ? `identity:${identity}` : null, segment ? `segment:${segment}` : null].filter((x): x is string => Boolean(x)),
    });
    return out;
  },
  sign(body, secret) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'Flagsmith/opsvorn-test' };
    if (secret) headers['x-flagsmith-signature'] = hmac('sha256', secret, body).toString('hex');
    return headers;
  },
  sample,
};
