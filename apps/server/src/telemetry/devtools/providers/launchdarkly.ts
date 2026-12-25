// LaunchDarkly webhooks: the payload is an audit log entry; signed deliveries carry
// X-LD-Signature: <hex HMAC-SHA256 of the raw body>.
import { emptyNormalized, ignoredEvent, type FlagRecord } from '../model';
import { header, hmac, verifyHexHmac } from '../signatures';
import { arr, bool, get, obj, str, toMs } from '../util';
import { parseJson, personName, plainText, requireObject, tagStrings, tagValues, type ProviderAdapter, type Sample, type SampleOptions } from './common';

const ACTIONS: Record<string, string> = {
  createFlag: 'created',
  cloneFlag: 'created',
  deleteFlag: 'deleted',
  updateGlobalArchived: 'archived',
  updateRules: 'changed targeting rules of',
  updateRulesWithMeasuredRollout: 'changed targeting rules of',
  updateFallthrough: 'changed the default rule of',
  updateFallthroughWithMeasuredRollout: 'changed the default rule of',
  updateTargets: 'changed individual targets of',
  updateContextTargets: 'changed individual targets of',
  updateOffVariation: 'changed the off variation of',
  updatePrerequisites: 'changed prerequisites of',
  updateFlagVariations: 'changed variations of',
  copyFlagConfigFrom: 'copied targeting into',
  copyFlagConfigTo: 'copied targeting from',
  applyApprovalRequest: 'applied an approved change to',
  updateScheduledChanges: 'scheduled changes to',
};

const RESOURCE = /proj\/([^:;]+)(?::env\/([^:;]+))?(?::flag\/([^:;]+))?/;

function parseResource(r: string): { project: string | null; env: string | null; flag: string | null } {
  const m = RESOURCE.exec(r);
  if (!m) return { project: null, env: null, flag: null };
  const clean = (s: string | undefined) => (s && s !== '*' ? s : null);
  return { project: clean(m[1]), env: clean(m[2]), flag: clean(m[3]) };
}

function sample(opts: SampleOptions): Sample {
  const id = `opsvorn-test-${opts.now.toString(36)}`;
  return {
    event: 'flag.updateOn',
    payload: {
      _id: id,
      _links: { site: { href: '/default/production/features/new-checkout', type: 'text/html' } },
      date: opts.now,
      kind: 'flag',
      name: 'New checkout',
      description: '- Turned on the flag',
      accesses: [{ action: 'updateOn', resource: 'proj/default:env/production:flag/new-checkout' }],
      member: { _id: 'm1', email: 'test@opsvorn.invalid', firstName: 'Opsvorn', lastName: 'Test' },
      titleVerb: 'turned on the flag',
      title: 'Opsvorn Test turned on the flag [New checkout](https://app.launchdarkly.com/default/production/features/new-checkout) in `Production`',
      target: { name: 'New checkout', resources: ['proj/default:env/production:flag/new-checkout'] },
      currentVersion: { key: 'new-checkout', name: 'New checkout', tags: [], environments: { production: { on: true } } },
      previousVersion: { key: 'new-checkout', name: 'New checkout', tags: [], environments: { production: { on: false } } },
    },
  };
}

export const launchdarkly: ProviderAdapter = {
  provider: 'launchdarkly',
  sampleEvents: ['flag.updateOn'],
  verify: (req, secret) => verifyHexHmac(header(req.headers, 'x-ld-signature'), secret, req.body),
  parse: (req) => requireObject(parseJson(req.body)),
  eventName(_req, payload) {
    const p = obj(payload);
    const action = str(get(p, 'accesses', 0, 'action'), 100);
    return `${str(p.kind, 100) ?? 'unknown'}${action ? `.${action}` : ''}`;
  },
  deliveryId: (_req, payload) => str(obj(payload)._id, 200),
  normalize(payload, event, req) {
    const p = obj(payload);
    if (p.kind !== 'flag') return ignoredEvent(event, `LaunchDarkly "${String(p.kind)}" changes are not recorded (flags only)`);
    const id = str(p._id, 200);
    if (!id) return ignoredEvent(event, 'Payload has no _id');
    const accesses = arr(p.accesses).map((a) => ({ action: str(obj(a).action, 100) ?? '', ...parseResource(str(obj(a).resource, 500) ?? '') }));
    const relevant = accesses.filter((a) => a.action === 'updateOn' || ACTIONS[a.action]);
    if (!relevant.length) return ignoredEvent(event, `Flag change "${accesses[0]?.action ?? 'unknown'}" does not affect evaluation`);
    const current = obj(p.currentVersion);
    const previous = obj(p.previousVersion);
    const tags = arr(current.tags);
    const key = str(current.key, 300) ?? relevant.find((a) => a.flag)?.flag ?? str(get(p, 'target', 'name'), 300);
    if (!key) return ignoredEvent(event, 'Payload names no flag');
    const name = str(current.name, 300) ?? str(p.name, 300);
    const actor = personName(p.member) ?? personName(p.token) ?? 'LaunchDarkly';
    const site = str(get(p, '_links', 'site', 'href'), 500);
    const url = site ? (site.startsWith('http') ? site : `https://app.launchdarkly.com${site.startsWith('/') ? '' : '/'}${site}`) : null;
    const ts = toMs(p.date) ?? req.now;
    const out = emptyNormalized(event);
    const seenEnvs = new Set<string>();
    for (const a of relevant) {
      const envKey = a.env ?? '';
      if (seenEnvs.has(envKey)) continue;
      seenEnvs.add(envKey);
      let action = ACTIONS[a.action] ?? 'changed';
      let enabled: boolean | null = null;
      if (a.action === 'updateOn') {
        enabled = a.env ? bool(get(current, 'environments', a.env, 'on')) : null;
        action = enabled === null ? 'toggled' : enabled ? 'turned on' : 'turned off';
      } else if (a.env) {
        enabled = bool(get(current, 'environments', a.env, 'on'));
      }
      const wasOn = a.env ? bool(get(previous, 'environments', a.env, 'on')) : null;
      if (a.action === 'updateOn' && enabled !== null && wasOn === enabled) continue;
      const record: FlagRecord = {
        externalId: relevant.length > 1 ? `${id}:${envKey}` : id,
        ts,
        kind: 'feature_flag',
        project: a.project,
        key,
        name,
        env: a.env,
        serviceHints: [...tagValues(tags), ...(a.project && a.project !== 'default' ? [a.project] : [])],
        action,
        summary: plainText(p.title, 300) ?? `${actor} ${action} ${name ?? key}${a.env ? ` in ${a.env}` : ''}`,
        author: actor,
        url,
        enabled,
        tags: tagStrings(tags),
      };
      out.flags.push(record);
    }
    if (!out.flags.length) return ignoredEvent(event, 'No flag state changed');
    return out;
  },
  sign(body, secret) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'LaunchDarkly/opsvorn-test' };
    if (secret) headers['x-ld-signature'] = hmac('sha256', secret, body).toString('hex');
    return headers;
  },
  sample,
};
