// Split (Harness FME) audit-log webhooks:
// https://developer.harness.io/docs/feature-management-experimentation/management-and-administration/api-best-practices/webhooks/audit-logs
// One POST per feature flag change in an environment: {name, type: "split", changeNumber, time,
// definition, description, link, environmentName, editor, schemaVersion, previous}. Split cannot
// sign the requests, so the secret token in the URL authenticates them. Split retries a failed
// delivery once with the same body, so the body hash serves as the delivery id.
import { emptyNormalized, ignoredEvent } from '../model';
import { bodyHash, VERIFIED } from '../signatures';
import { authorName, int, isObj, obj, str, toMs, type Obj } from '../util';
import { parseJson, requireObject, type ProviderAdapter, type Sample, type SampleOptions } from './common';

export type SplitChange = 'created' | 'killed' | 'restored' | 'deleted' | 'updated';

const VERBS: Record<string, SplitChange> = { killed: 'killed', restored: 'restored', deleted: 'deleted', removed: 'deleted', created: 'created', added: 'created' };
/** How the change reads in "<editor> <action> <flag>". */
const ACTIONS: Record<SplitChange, string> = { created: 'created', killed: 'killed', restored: 'restored', deleted: 'deleted', updated: 'changed' };

/** The definition as an object when it is a JSON document (other formats are only compared as text). */
function definitionOf(v: unknown): Obj | null {
  if (isObj(v)) return v;
  if (typeof v !== 'string' || !v.trimStart().startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(v);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const killedOf = (def: Obj | null): boolean | null => (def && typeof def.killed === 'boolean' ? def.killed : null);
const hasDefinition = (v: unknown) => isObj(v) || (typeof v === 'string' && v.trim() !== '');

/** What a change did: from its title or description ("Killed new_checkout…"), else from the definitions. */
export function splitChange(p: Obj): SplitChange {
  for (const text of [str(p.title, 300), str(p.description, 500)]) {
    const verb = /^\s*(killed|restored|deleted|removed|created|added)\b/i.exec(text ?? '')?.[1]?.toLowerCase();
    if (verb) return VERBS[verb]!;
  }
  const previous = isObj(p.previous) ? p.previous : null;
  if (!previous) return 'created';
  if (!hasDefinition(p.definition) && hasDefinition(previous.definition)) return 'deleted';
  const now = killedOf(definitionOf(p.definition));
  const before = killedOf(definitionOf(previous.definition));
  if (now !== null && before !== null && now !== before) return now ? 'killed' : 'restored';
  return 'updated';
}

const splitType = (p: Obj) => str(p.type, 50)?.toLowerCase() ?? 'split';

function sample(opts: SampleOptions): Sample {
  const event = opts.event ?? 'split.killed';
  const killed = event === 'split.killed';
  const definition = (kill: boolean, onPercent: number) =>
    JSON.stringify({
      name: 'new_checkout',
      environment: { name: 'Production' },
      trafficType: { name: 'user' },
      killed: kill,
      treatments: [{ name: 'on' }, { name: 'off' }],
      defaultTreatment: 'off',
      trafficAllocation: 100,
      rules: [],
      defaultRule: [
        { treatment: 'on', size: onPercent },
        { treatment: 'off', size: 100 - onPercent },
      ],
    });
  const link = 'https://app.split.io/org/opsvorn-test/ws/opsvorn-test/splits/new_checkout/env/production/definition';
  const base = { name: 'new_checkout', type: 'split', link, environmentName: 'Production', editor: 'Opsvorn Test', schemaVersion: 1 };
  const previous = { ...base, changeNumber: opts.now - 3_600_000, time: opts.now - 3_600_000, definition: definition(false, 50), description: 'Changed the default rule of new_checkout in environment Production', previous: null };
  return {
    event: killed ? 'split.killed' : 'split.updated',
    payload: {
      ...base,
      changeNumber: opts.now,
      time: opts.now,
      definition: killed ? definition(true, 50) : definition(false, 100),
      description: killed ? 'Killed new_checkout in environment Production' : 'Changed the default rule of new_checkout in environment Production',
      previous,
    },
  };
}

export const split: ProviderAdapter = {
  provider: 'split',
  sampleEvents: ['split.killed', 'split.updated'],
  // Never called: Split integrations have no secret (secretMode "none").
  verify: () => VERIFIED,
  parse: (req) => requireObject(parseJson(req.body)),
  eventName(_req, payload) {
    const p = obj(payload);
    const type = splitType(p);
    return type === 'split' ? `split.${splitChange(p)}` : `${type}.changed`;
  },
  deliveryId: (req) => bodyHash(req.body),
  normalize(payload, event, req) {
    const p = obj(payload);
    const type = splitType(p);
    if (type !== 'split') return ignoredEvent(event, `Split "${type}" changes are not feature flag changes`);
    const name = str(p.name, 300);
    if (!name) return ignoredEvent(event, 'Payload has no feature flag name: use the Outgoing webhook (Audit log) integration');
    const change = splitChange(p);
    const action = ACTIONS[change];
    const env = str(p.environmentName, 200);
    const editor = authorName(p.editor);
    const ts = toMs(p.time) ?? req.now;
    const description = str(p.description, 400);
    const comment = str(p.comment, 200);
    const def = definitionOf(p.definition);
    const trafficType = str(obj(def?.trafficType).name, 100) ?? str(def?.trafficTypeName, 100);
    const lead = description && description.includes(name) ? description : `${editor ?? 'Split'} ${action} ${name}${env ? ` in ${env}` : ''}${description ? `: ${description}` : ''}`;
    const out = emptyNormalized(event);
    out.flags.push({
      externalId: `${env ?? '-'}:${name}:${int(p.changeNumber) ?? ts}`,
      ts,
      kind: 'feature_flag',
      project: null,
      key: name,
      name,
      env,
      serviceHints: [name],
      action,
      summary: comment ? `${lead} (${comment})` : lead,
      author: editor,
      url: str(p.link, 1000),
      enabled: change === 'killed' ? false : change === 'restored' ? true : null,
      tags: trafficType ? [`traffic_type:${trafficType}`] : [],
    });
    return out;
  },
  sign: () => ({ 'content-type': 'application/json', 'user-agent': 'Split-Webhook/opsvorn-test' }),
  sample,
};
