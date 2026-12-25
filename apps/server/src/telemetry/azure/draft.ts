// The working form of one Azure resource-log record while it is mapped to an Opsvorn log: the record's
// envelope (time, resourceId, category, operationName, result*, level, identity…) is applied
// first, then a category handler refines message, status, host and the standard attributes.
import type { LogInput, SpanInput } from '../types';
import type { ChangeEventInput } from '../intake/changes';
import type { Converted } from '../intake/otlp-convert';
import { setPath } from '../logs/attrs';
import { type AzureResourceRef, parseResourceId, resourceTags } from './resource-id';
import { azureLevel, azureLocation, azureTime, claimsIdentity, compactClaims, Fields, httpStatusLevel, type Obj, objectOf, str } from './util';

/** Everything an Azure push body produced. */
export interface AzureBatch {
  logs: Converted<LogInput>;
  spans: Converted<SpanInput>;
  changes: ChangeEventInput[];
  /** Records per category ("AppServiceHTTPLogs", "Administrative"…), for the Cloud page. */
  categories: Map<string, { label: string; count: number }>;
}

export const newBatch = (): AzureBatch => ({
  logs: { records: [], invalid: 0, errors: [] },
  spans: { records: [], invalid: 0, errors: [] },
  changes: [],
  categories: new Map(),
});

export interface LogDraft {
  log: LogInput;
  /** The record's top level. */
  f: Fields;
  /** `properties` (or, for Log Analytics exports without one, the top level). */
  p: Fields;
  ref: AzureResourceRef | null;
  category: string;
  /** Standard attributes (http.*, network.*, duration, usr.*, error.*…); win over properties. */
  std: Obj;
  /** Property keys consumed as message etc. (left out of the attributes). */
  used: Set<string>;
}

/** Top-level fields of the resource-log schema (they go under `azure.*`, not the attributes). */
const ENVELOPE = new Set(
  [
    'time',
    'timestamp',
    'timegenerated',
    'resourceid',
    '_resourceid',
    'category',
    'type',
    'operationname',
    'operationversion',
    'resulttype',
    'resultsignature',
    'resultdescription',
    'durationms',
    'calleripaddress',
    'correlationid',
    'identity',
    'level',
    'location',
    'properties',
    'tenantid',
  ].map((k) => k.toLowerCase()),
);

/** Log Analytics bookkeeping columns of exported rows. */
const EXPORT_NOISE = new Set(['SourceSystem', 'IKey', 'ResourceGUID', 'TenantId', 'Type']);

/** The provider-derived log source: "microsoft.keyvault" → "azure.keyvault". */
export const azureSource = (ref: AzureResourceRef | null): string => (ref?.provider ? `azure.${ref.provider.replace(/^microsoft\./, '')}` : 'azure');

/**
 * Starts a log from a resource-log record. `flat` is for Log Analytics exports (ContainerLogV2,
 * App* tables), whose columns sit at the top level instead of under `properties`.
 */
export function newDraft(raw: Obj, category: string, now: number, flat = false): LogDraft {
  const f = new Fields(raw);
  const ref = parseResourceId(f.get('resourceId', '_ResourceId', 'ResourceId'));
  const props = flat ? raw : (objectOf(f.get('properties')) ?? {});
  const tags = resourceTags(ref);
  if (category) tags.category = category.toLowerCase();
  const location = azureLocation(f.get('location', 'Location'));
  if (location) tags.location = location;

  const azure: Obj = {};
  const env = (key: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== '') azure[key] = v;
  };
  env('category', category || undefined);
  env('operation_name', f.str('operationName'));
  env('operation_version', f.str('operationVersion'));
  env('result_type', f.str('resultType'));
  env('result_signature', f.str('resultSignature'));
  env('result_description', f.str('resultDescription'));
  env('correlation_id', f.str('correlationId'));
  env('resource_id', ref?.id ?? f.str('resourceId'));
  env('tenant_id', f.str('tenantId', 'TenantId'));
  env('duration_ms', f.num('durationMs'));
  env('level', f.str('level'));

  const draft: LogDraft = {
    log: {
      timestamp: azureTime(f.get('time', 'TimeGenerated', 'timeStamp', 'timestamp'), props.time) ?? now,
      status: 'info',
      message: '',
      service: ref?.name ?? null,
      host: null,
      source: azureSource(ref),
      env: null,
      attributes: { azure },
      tags,
    },
    f,
    p: new Fields(props),
    ref,
    category,
    std: {},
    used: new Set(),
  };
  setStd(draft, 'network.client.ip', f.str('callerIpAddress'));
  setStd(draft, 'duration', f.num('durationMs'));
  const identity = objectOf(f.get('identity'));
  if (identity) {
    const claims = identity.claims ?? identity.claim;
    const who = claimsIdentity(claims);
    setStd(draft, 'usr.name', who.name);
    setStd(draft, 'usr.id', who.id);
    setStd(draft, 'usr.email', who.email);
    const compact: Obj = {};
    if (identity.authorization !== undefined) compact.authorization = identity.authorization;
    const c = compactClaims(claims);
    if (c) compact.claims = c;
    for (const [k, v] of Object.entries(identity)) if (k !== 'claims' && k !== 'claim' && k !== 'authorization') compact[k] = v;
    if (Object.keys(compact).length) azure.identity = compact;
  }
  return draft;
}

/** Sets a standard attribute (ignores empty values). */
export function setStd(d: LogDraft, path: string, v: unknown): void {
  if (v === undefined || v === null || v === '' || (typeof v === 'number' && !Number.isFinite(v))) return;
  setPath(d.std, path, v);
}

/** First non-empty string among the given properties; marks it consumed. */
export function takeString(d: LogDraft, ...names: string[]): string | null {
  for (const n of names) {
    const key = d.p.key(n);
    if (key === null) continue;
    const v = d.p.obj[key];
    const s = typeof v === 'string' ? v.replace(/\s+$/, '') : str(v);
    if (s && s.trim()) {
      d.used.add(key);
      return s;
    }
  }
  return null;
}

/** Marks properties as mapped to standard attributes (left out of the attributes). */
export function consume(d: LogDraft, ...names: string[]): void {
  for (const n of names) {
    const k = d.p.key(n);
    if (k !== null) d.used.add(k);
  }
}

/** "-" (IIS/nginx placeholder) or empty → null. */
export const dash = (v: string | null): string | null => (v && v !== '-' ? v : null);

/** Status from level fields, then the result type/signature; null when nothing says. */
export function envelopeStatus(d: LogDraft): LogInput['status'] | null {
  const level = azureLevel(d.f.get('level')) ?? azureLevel(d.p.get('Level', 'level', 'severityLevel', 'LogLevel', 'CustomLevel'));
  if (level) return level;
  const result = d.f.str('resultType')?.toLowerCase();
  if (result && /fail|error|exception/.test(result)) return 'error';
  const sig = d.f.num('resultSignature');
  if (sig !== null && sig >= 100 && sig < 600) return httpStatusLevel(sig);
  return null;
}

/** Message from the usual fields, else a summary of the operation. */
export function envelopeMessage(d: LogDraft): string {
  const desc = d.f.str('resultDescription');
  if (desc) {
    delete (d.log.attributes.azure as Obj).result_description;
    return desc;
  }
  const m = takeString(d, 'message', 'Message', 'msg', 'log', 'ResultDescription', 'description');
  if (m) return m;
  const parts = [d.f.str('operationName'), d.f.str('resultType'), d.f.str('resultSignature')].filter(Boolean);
  if (parts.length) return parts.join(' ');
  return d.category || 'Azure log';
}

/** Applies the generic message/status when a handler left them unset. */
export function genericFill(d: LogDraft): void {
  if (!d.log.message) d.log.message = envelopeMessage(d);
  const s = envelopeStatus(d);
  if (s) d.log.status = s;
}

/**
 * Finishes the log: properties (minus consumed keys) become attributes, envelope extras at the top
 * level too (for flat records everything not in the envelope), and standard attributes win; a
 * property they collide with moves to `properties.<key>`.
 */
export function finishDraft(d: LogDraft, flat = false): LogInput {
  const attrs = d.log.attributes;
  const moved: Obj = {};
  const put = (k: string, v: unknown) => {
    if (k in attrs && k !== 'azure') return;
    if (k === 'azure' || k in d.std) moved[k] = v;
    else attrs[k] = v;
  };
  for (const [k, v] of Object.entries(d.p.obj)) {
    if (d.used.has(k)) continue;
    if (flat && (ENVELOPE.has(k.toLowerCase()) || k.startsWith('_') || EXPORT_NOISE.has(k))) continue;
    put(k, v);
  }
  if (!flat) {
    for (const [k, v] of Object.entries(d.f.obj)) if (!ENVELOPE.has(k.toLowerCase())) put(k, v);
  }
  for (const [k, v] of Object.entries(d.std)) attrs[k] = v;
  if (Object.keys(moved).length) attrs.properties = { ...(typeof attrs.properties === 'object' && attrs.properties ? (attrs.properties as Obj) : {}), ...moved };
  if (!d.log.message) d.log.message = d.category || 'Azure log';
  return d.log;
}
