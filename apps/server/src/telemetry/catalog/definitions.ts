// Entity definition files: Backstage catalog-info.yaml, Datadog service.datadog.yaml (schema v2.x)
// and entity.datadog.yaml (v3), and Opsvorn's own flat format. Parsing turns every document into
// entity fields; exporting renders an entity back as Backstage or Datadog v3 YAML so definitions
// can move into git. URLs other than http(s) are dropped (they end up in links in the UI).
import { createHash } from 'node:crypto';
import { parseAllDocuments, stringify } from 'yaml';
import { currentKeys } from '../../lib/former-name';
import type { ServiceContact, ServiceLink, ServiceTier } from '../../shared/insights';
import {
  ENTITY_FIELDS,
  isEntityKind,
  parseEntityRef,
  RELATION_TYPES,
  type CatalogEntity,
  type DefinitionFormat,
  type EntityInput,
  type EntityKind,
  type EntityRelation,
  type RelationType,
} from '../../shared/catalog';
import { fromDatadogDefinition, mapTier } from '../insights/ownership';

export const MAX_DEFINITION_BYTES = 1024 * 1024;
const MAX_DOCUMENTS = 500;
export const NAME_RE = /^[^\s/][^\n\r]{0,199}$/;

export interface ParsedEntity {
  kind: EntityKind;
  name: string;
  format: DefinitionFormat;
  /** Fields the document sets; fields it leaves out are cleared when a git file owns the entity. */
  fields: EntityInput;
  /** On-call service id or name to resolve. */
  oncall: string | null;
  warnings: string[];
}

export interface ParseResult {
  entities: ParsedEntity[];
  warnings: string[];
  errors: string[];
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 5000): string | null => {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const objs = (v: unknown): Obj[] => list(v).filter(isObj);
const strs = (v: unknown, max = 200): string[] => list(v).map((x) => str(x, max)).filter((x): x is string => !!x);

export function hashContent(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

/** http(s) URLs only: anything else could become a javascript: link in the UI. */
export function cleanUrl(v: unknown, warnings: string[], what: string): string | null {
  const s = str(v, 2000);
  if (!s) return null;
  if (!/^https?:\/\/[^\s]+$/i.test(s)) {
    warnings.push(`${what}: ignored "${s.slice(0, 80)}" (only http and https URLs are allowed)`);
    return null;
  }
  return s;
}

/** "group:default/payments" → "payments", "user:jdoe" → "jdoe". */
export function stripRef(v: unknown): string | null {
  const s = str(v, 200);
  if (!s) return null;
  return s.replace(/^[A-Za-z]+:/, '').replace(/^[^/]+\//, '');
}

function guessLinkType(type: string | null, name: string, url: string): string {
  const t = (type ?? '').toLowerCase();
  if (['runbook', 'repo', 'doc', 'docs', 'dashboard', 'other'].includes(t)) return t === 'docs' ? 'doc' : t;
  const s = `${name} ${url}`.toLowerCase();
  if (/runbook|playbook/.test(s)) return 'runbook';
  if (/github\.com|gitlab|bitbucket|\brepo/.test(s)) return 'repo';
  if (/dashboard|grafana/.test(s)) return 'dashboard';
  if (/docs?\b|wiki|confluence|readme/.test(s)) return 'doc';
  return t || 'other';
}

function cleanLinks(raw: Obj[], warnings: string[]): ServiceLink[] {
  const out: ServiceLink[] = [];
  for (const l of raw.slice(0, 50)) {
    const url = cleanUrl(l.url, warnings, 'link');
    if (!url) continue;
    const name = str(l.name, 200) ?? str(l.title, 200) ?? url;
    out.push({ name, url, type: guessLinkType(str(l.type, 50), name, url) });
  }
  return out;
}

function cleanContacts(raw: Obj[]): ServiceContact[] {
  const out: ServiceContact[] = [];
  for (const c of raw.slice(0, 50)) {
    const contact = str(c.contact, 300) ?? str(c.email, 300) ?? str(c.url, 300);
    if (!contact) continue;
    const name = str(c.name, 200);
    out.push({ type: (str(c.type, 50) ?? (contact.includes('@') ? 'email' : 'other')).toLowerCase(), contact, ...(name ? { name } : {}) });
  }
  return out;
}

const firstLink = (links: ServiceLink[], type: string) => links.find((l) => l.type === type)?.url ?? null;
const chatOf = (contacts: ServiceContact[]) => contacts.find((c) => c.type === 'slack' || c.type === 'microsoft-teams' || c.type === 'chat')?.contact ?? null;

function tierOf(raw: unknown, warnings: string[]): ServiceTier | null | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const t = mapTier(raw);
  if (!t) warnings.push(`tier "${String(raw)}" is not one of critical, high, medium, low (or 0–3)`);
  return t ?? undefined;
}

function relation(type: RelationType, raw: unknown, defaultKind: EntityKind, resourceKind: (name: string) => EntityKind): EntityRelation | null {
  const s = str(raw, 300);
  if (!s) return null;
  const m = /^([A-Za-z]+):(?:[^/]+\/)?(.+)$/.exec(s);
  if (m) {
    const k = m[1].toLowerCase();
    const name = m[2].trim();
    if (k === 'component' || k === 'frontend') return { type, target: `service:${name}` };
    if (k === 'resource') return { type, target: `${resourceKind(name)}:${name}` };
    if (k === 'group') return { type, target: `team:${name}` };
    if (isEntityKind(k)) return { type, target: `${k}:${name}` };
  }
  return { type, target: `${defaultKind}:${s.replace(/^[^/]+\//, '')}` };
}

const RESOURCE_QUEUE = /queue|topic|kafka|sqs|sns|pubsub|stream|kinesis|rabbit|nats|eventhub|servicebus/i;

function resourceKindOf(type: string | null): EntityKind {
  return type && RESOURCE_QUEUE.test(type) ? 'queue' : 'datastore';
}

const BACKSTAGE_KINDS: Record<string, EntityKind | null> = {
  component: 'service',
  resource: 'datastore',
  api: 'api',
  system: 'system',
  group: 'team',
  domain: null,
  user: null,
  location: null,
  template: null,
};

const ANNOTATIONS = {
  oncall: 'opsvorn.com/oncall-service',
  tier: 'opsvorn.com/tier',
  runbook: 'opsvorn.com/runbook',
  chat: 'opsvorn.com/chat',
  language: 'opsvorn.com/language',
  service: 'opsvorn.com/service-name',
};

type Ctx = { resourceKind: (name: string) => EntityKind };

function fromBackstage(d: Obj, c: Ctx): ParsedEntity | string {
  const rawKind = String(d.kind ?? '').toLowerCase();
  const meta = isObj(d.metadata) ? d.metadata : {};
  const spec = isObj(d.spec) ? d.spec : {};
  const warnings: string[] = [];
  if (!(rawKind in BACKSTAGE_KINDS)) return `Backstage kind "${String(d.kind)}" is not supported`;
  let kind = BACKSTAGE_KINDS[rawKind];
  if (!kind) return `Backstage ${String(d.kind)} entities are not catalog entities in Opsvorn (skipped)`;
  const ann = currentKeys(isObj(meta.annotations) ? meta.annotations : {});
  const type = str(spec.type, 100);
  if (rawKind === 'resource') kind = resourceKindOf(type);
  const name = str(ann[ANNOTATIONS.service], 200) ?? str(meta.name, 200);
  if (!name) return 'metadata.name is required';
  const links = cleanLinks(objs(meta.links), warnings);
  const contacts: ServiceContact[] = [];
  const profile = isObj(spec.profile) ? spec.profile : {};
  const email = str(profile.email, 300);
  if (email) contacts.push({ type: 'email', contact: email });
  const chat = str(ann[ANNOTATIONS.chat], 300) ?? str(ann['slack.com/channel'], 300);
  if (chat) contacts.push({ type: 'slack', contact: chat });
  const slug = str(ann['github.com/project-slug'], 200);
  const sourceLoc = str(ann['backstage.io/source-location'], 2000)?.replace(/^url:/, '') ?? null;
  const repoUrl = (slug ? cleanUrl(`https://github.com/${slug}`, warnings, 'github.com/project-slug') : null) ?? (sourceLoc ? cleanUrl(sourceLoc, warnings, 'source-location') : null) ?? firstLink(links, 'repo');
  const runbookUrl = cleanUrl(ann[ANNOTATIONS.runbook], warnings, ANNOTATIONS.runbook) ?? firstLink(links, 'runbook');
  const tags = strs(meta.tags).slice(0, 100);
  if (str(spec.domain)) tags.push(`domain:${stripRef(spec.domain)}`);
  const relations: EntityRelation[] = [];
  const push = (r: EntityRelation | null) => r && relations.push(r);
  for (const x of list(spec.dependsOn)) push(relation('dependsOn', x, 'service', c.resourceKind));
  for (const x of list(spec.providesApis)) push(relation('providesApi', x, 'api', c.resourceKind));
  for (const x of list(spec.consumesApis)) push(relation('consumesApi', x, 'api', c.resourceKind));
  const extra: Obj = {};
  if (kind === 'api') {
    const def = spec.definition;
    if (isObj(def) && typeof def.$text === 'string') {
      const u = cleanUrl(def.$text, warnings, 'spec.definition');
      if (u) extra.definitionUrl = u;
    } else if (typeof def === 'string') extra.definition = def.slice(0, 64 * 1024);
  }
  if (kind === 'team') {
    const members = strs(spec.members).map((m) => stripRef(m) ?? m);
    if (members.length) extra.members = members.slice(0, 500);
    const parent = stripRef(spec.parent);
    if (parent) extra.parent = parent;
  }
  const language = str(ann[ANNOTATIONS.language], 50);
  const system = stripRef(spec.system);
  return {
    kind,
    name,
    format: 'backstage',
    oncall: str(ann[ANNOTATIONS.oncall], 200),
    warnings,
    fields: {
      title: str(meta.title, 200) ?? str(profile.displayName, 200),
      description: str(meta.description) ?? '',
      owner: stripRef(spec.owner),
      tier: tierOf(ann[ANNOTATIONS.tier], warnings) ?? null,
      lifecycle: str(spec.lifecycle, 100),
      system: kind === 'system' ? null : system,
      type: rawKind === 'group' ? null : type,
      languages: language ? language.split(',').map((x) => x.trim()).filter(Boolean) : [],
      runbookUrl,
      repoUrl,
      docsUrl: firstLink(links, 'doc'),
      chatChannel: chat,
      links,
      contacts,
      tags,
      relations,
      spec: extra,
    },
  };
}

const V3_KINDS: Record<string, EntityKind | null> = {
  service: 'service',
  frontend: 'service',
  datastore: 'datastore',
  queue: 'queue',
  system: 'system',
  api: 'api',
  team: 'team',
  library: null,
};

function fromDatadogV3(d: Obj, c: Ctx): ParsedEntity | string {
  const rawKind = String(d.kind ?? '').toLowerCase();
  if (!(rawKind in V3_KINDS)) return `Datadog kind "${String(d.kind)}" is not supported`;
  const kind = V3_KINDS[rawKind];
  if (!kind) return `Datadog ${rawKind} entities are not catalog entities in Opsvorn (skipped)`;
  const meta = isObj(d.metadata) ? d.metadata : {};
  const spec = isObj(d.spec) ? d.spec : {};
  const warnings: string[] = [];
  const name = str(meta.name, 200);
  if (!name) return 'metadata.name is required';
  const links = cleanLinks(objs(meta.links), warnings);
  const contacts = cleanContacts(objs(meta.contacts));
  const relations: EntityRelation[] = [];
  const push = (r: EntityRelation | null) => r && relations.push(r);
  for (const x of list(spec.dependsOn)) push(relation('dependsOn', x, 'service', c.resourceKind));
  for (const x of list(spec.implementedBy)) push(relation('dependsOn', x, 'service', c.resourceKind));
  const componentOf = list(spec.componentOf).map((x) => relation('partOf', x, 'system', c.resourceKind)).filter((r): r is EntityRelation => !!r);
  const system = componentOf.find((r) => r.target.startsWith('system:'))?.target.slice(7) ?? null;
  const extra: Obj = {};
  if (kind === 'system') {
    const comps = list(spec.components).map((x) => relation('partOf', x, 'service', c.resourceKind)?.target).filter(Boolean);
    if (comps.length) extra.components = comps.slice(0, 500);
  }
  if (kind === 'api') {
    const iface = isObj(spec.interface) ? spec.interface : {};
    const u = cleanUrl(iface.fileRef ?? iface.url, warnings, 'spec.interface');
    if (u) extra.definitionUrl = u;
    else if (typeof iface.definition === 'string') extra.definition = iface.definition.slice(0, 64 * 1024);
  }
  const ext = currentKeys(isObj(d.extensions) ? d.extensions : {});
  const oncall = str(ext['opsvorn/oncall-service'], 200) ?? str(ext['opsvorn.com/oncall-service'], 200);
  const owner = str(meta.owner, 200);
  return {
    kind,
    name,
    format: 'datadog-v3',
    oncall,
    warnings,
    fields: {
      title: str(meta.displayName, 200),
      description: str(meta.description) ?? '',
      owner: owner ? stripRef(owner) : null,
      tier: tierOf(spec.tier, warnings) ?? null,
      lifecycle: str(spec.lifecycle, 100),
      system,
      type: str(spec.type, 100) ?? (rawKind === 'frontend' ? 'browser' : null),
      languages: strs(spec.languages, 50).slice(0, 20),
      runbookUrl: firstLink(links, 'runbook'),
      repoUrl: firstLink(links, 'repo'),
      docsUrl: firstLink(links, 'doc'),
      chatChannel: chatOf(contacts),
      links,
      contacts,
      tags: strs(meta.tags).slice(0, 100),
      relations: [...relations, ...componentOf.filter((r) => !r.target.startsWith('system:'))],
      spec: extra,
    },
  };
}

const V2_HANDLED = new Set(['application', 'languages', 'type', 'dependencies', 'depends-on']);

function fromDatadogV2(d: Obj, c: Ctx): ParsedEntity | string {
  let imported: ReturnType<typeof fromDatadogDefinition>;
  try {
    imported = fromDatadogDefinition(d);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const warnings: string[] = [];
  const { input } = imported;
  const links = cleanLinks((input.links ?? []) as unknown as Obj[], warnings);
  const unsupported = imported.unsupported.filter((k) => !V2_HANDLED.has(k));
  if (unsupported.length) warnings.push(`ignored ${unsupported.join(', ')}`);
  const relations: EntityRelation[] = [];
  for (const x of list(d.dependencies ?? d['depends-on'])) {
    const r = relation('dependsOn', x, 'service', c.resourceKind);
    if (r) relations.push(r);
  }
  return {
    kind: 'service',
    name: imported.service,
    format: 'datadog-v2',
    oncall: imported.oncall,
    warnings,
    fields: {
      title: input.displayName ?? null,
      description: input.description ?? '',
      owner: input.team ?? null,
      tier: input.tier ?? null,
      lifecycle: input.lifecycle ?? null,
      system: str(d.application, 200),
      type: str(d.type, 100),
      languages: strs(d.languages, 50).slice(0, 20),
      runbookUrl: cleanUrl(input.runbookUrl, warnings, 'runbook'),
      repoUrl: cleanUrl(input.repoUrl, warnings, 'repo'),
      docsUrl: cleanUrl(input.docsUrl, warnings, 'docs'),
      chatChannel: input.chatChannel ?? null,
      links,
      contacts: input.contacts ?? [],
      tags: input.tags ?? [],
      relations,
      spec: {},
    },
  };
}

/** Opsvorn's flat format: { kind, name, title, owner, tier, oncall, dependsOn: [refs], … }. */
function fromOpsvorn(d: Obj, c: Ctx): ParsedEntity | string {
  const kind = String(d.kind ?? 'service').toLowerCase();
  if (!isEntityKind(kind)) return `kind "${String(d.kind)}" is not one of service, system, api, datastore, queue, team`;
  const name = str(d.name, 200);
  if (!name) return '"name" is required';
  const warnings: string[] = [];
  const links = cleanLinks(objs(d.links), warnings);
  const contacts = cleanContacts(objs(d.contacts));
  const relations: EntityRelation[] = [];
  for (const type of RELATION_TYPES) {
    const key = type === 'dependsOn' ? 'dependsOn' : type === 'partOf' ? 'partOf' : `${type}s`;
    for (const x of list(d[key])) {
      const r = relation(type, x, type === 'providesApi' || type === 'consumesApi' ? 'api' : type === 'partOf' ? 'system' : 'service', c.resourceKind);
      if (r) relations.push(r);
    }
  }
  for (const r of objs(d.relations)) {
    const t = String(r.type ?? '');
    if ((RELATION_TYPES as readonly string[]).includes(t)) {
      const rel = relation(t as RelationType, r.target, 'service', c.resourceKind);
      if (rel) relations.push(rel);
    }
  }
  return {
    kind,
    name,
    format: 'opsvorn',
    oncall: str(d.oncall, 200),
    warnings,
    fields: {
      title: str(d.title, 200),
      description: str(d.description) ?? '',
      owner: stripRef(d.owner ?? d.team),
      tier: tierOf(d.tier, warnings) ?? null,
      lifecycle: str(d.lifecycle, 100),
      system: stripRef(d.system),
      type: str(d.type, 100),
      languages: strs(d.languages ?? d.language, 50).slice(0, 20),
      runbookUrl: cleanUrl(d.runbook ?? d.runbookUrl, warnings, 'runbook'),
      repoUrl: cleanUrl(d.repo ?? d.repoUrl, warnings, 'repo'),
      docsUrl: cleanUrl(d.docs ?? d.docsUrl, warnings, 'docs'),
      chatChannel: str(d.chat ?? d.chatChannel, 300),
      links,
      contacts,
      tags: strs(d.tags).slice(0, 100),
      relations,
      spec: isObj(d.spec) ? d.spec : {},
    },
  };
}

export function detectFormat(d: Obj): DefinitionFormat | null {
  const api = typeof d.apiVersion === 'string' ? d.apiVersion : '';
  if (api.startsWith('backstage.io/')) return 'backstage';
  if (api === 'v3' || api.startsWith('datadoghq.com/v3')) return 'datadog-v3';
  if (d['dd-service'] !== undefined || (typeof d['schema-version'] === 'string' && d['schema-version'].startsWith('v2'))) return 'datadog-v2';
  if (d.kind !== undefined || d.name !== undefined) return 'opsvorn';
  return null;
}

function documentsOf(content: string, label: string, errors: string[]): unknown[] {
  const trimmed = content.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const v = JSON.parse(trimmed) as unknown;
      return Array.isArray(v) ? v : isObj(v) && Array.isArray(v.entities) ? v.entities : [v];
    } catch {
      // YAML is a superset of JSON: fall through for a better error message.
    }
  }
  const out: unknown[] = [];
  for (const doc of parseAllDocuments(trimmed, { prettyErrors: false })) {
    if (!('errors' in doc)) continue;
    if (doc.errors.length) {
      errors.push(`${label}: ${doc.errors[0].message.split('\n')[0]}`);
      continue;
    }
    const v = doc.toJS({ maxAliasCount: 50 }) as unknown;
    if (v === null || v === undefined) continue;
    if (isObj(v) && Array.isArray(v.entities) && v.kind === undefined) out.push(...v.entities);
    else out.push(v);
  }
  return out;
}

/** Parses one file or pasted text holding one or more definitions (YAML documents or JSON). */
export function parseDefinitions(content: string, opts: { label?: string; resourceKind?: (name: string) => EntityKind | null } = {}): ParseResult {
  const label = opts.label ?? 'definition';
  const result: ParseResult = { entities: [], warnings: [], errors: [] };
  if (Buffer.byteLength(content) > MAX_DEFINITION_BYTES) {
    result.errors.push(`${label}: larger than ${MAX_DEFINITION_BYTES / 1024} KB`);
    return result;
  }
  let docs: unknown[];
  try {
    docs = documentsOf(content, label, result.errors);
  } catch (err) {
    result.errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    return result;
  }
  if (docs.length > MAX_DOCUMENTS) {
    result.warnings.push(`${label}: only the first ${MAX_DOCUMENTS} documents are read`);
    docs = docs.slice(0, MAX_DOCUMENTS);
  }
  // Backstage resources can be datastores or queues: learn their kinds from this batch first.
  const batchResources = new Map<string, EntityKind>();
  for (const d of docs) {
    if (isObj(d) && String(d.kind ?? '').toLowerCase() === 'resource' && isObj(d.metadata) && typeof d.metadata.name === 'string')
      batchResources.set(d.metadata.name, resourceKindOf(isObj(d.spec) ? str(d.spec.type) : null));
  }
  const c: Ctx = { resourceKind: (name) => batchResources.get(name) ?? opts.resourceKind?.(name) ?? 'datastore' };
  docs.forEach((d, i) => {
    const where = docs.length > 1 ? `${label} (document ${i + 1})` : label;
    if (!isObj(d)) {
      result.errors.push(`${where}: expected an object`);
      return;
    }
    const format = detectFormat(d);
    if (!format) {
      result.errors.push(`${where}: not a Backstage, Datadog or Opsvorn entity definition`);
      return;
    }
    const parsed = format === 'backstage' ? fromBackstage(d, c) : format === 'datadog-v3' ? fromDatadogV3(d, c) : format === 'datadog-v2' ? fromDatadogV2(d, c) : fromOpsvorn(d, c);
    if (typeof parsed === 'string') {
      (parsed.includes('(skipped)') ? result.warnings : result.errors).push(`${where}: ${parsed}`);
      return;
    }
    if (!NAME_RE.test(parsed.name)) {
      result.errors.push(`${where}: invalid name "${parsed.name.slice(0, 80)}"`);
      return;
    }
    parsed.warnings = parsed.warnings.map((w) => `${parsed.kind}:${parsed.name}: ${w}`);
    result.entities.push(parsed);
  });
  const seen = new Set<string>();
  result.entities = result.entities.filter((e) => {
    const ref = `${e.kind}:${e.name}`;
    if (seen.has(ref)) {
      result.warnings.push(`${label}: ${ref} is defined more than once; the first definition wins`);
      return false;
    }
    seen.add(ref);
    return true;
  });
  return result;
}

// ---------------------------------------------------------------- export

const compact = (o: Obj): Obj => {
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v) && !v.length) continue;
    if (isObj(v) && !Object.keys(v).length) continue;
    out[k] = v;
  }
  return out;
};

const BACKSTAGE_KIND: Record<EntityKind, string> = { service: 'Component', system: 'System', api: 'API', datastore: 'Resource', queue: 'Resource', team: 'Group' };

function backstageRef(target: string): string {
  const r = parseEntityRef(target);
  if (!r) return target;
  const k = r.kind === 'service' ? 'component' : r.kind === 'datastore' || r.kind === 'queue' ? 'resource' : r.kind === 'team' ? 'group' : r.kind;
  return `${k}:${r.name}`;
}

export function toBackstage(e: CatalogEntity): string {
  const rel = (t: RelationType) => e.relations.filter((r) => r.type === t).map((r) => backstageRef(r.target));
  const annotations = compact({
    [ANNOTATIONS.oncall]: e.oncallServiceName && !e.oncallInferred ? e.oncallServiceName : null,
    [ANNOTATIONS.tier]: e.tier,
    [ANNOTATIONS.runbook]: e.runbookUrl,
    [ANNOTATIONS.chat]: e.chatChannel,
    [ANNOTATIONS.language]: e.languages.join(', ') || null,
    [ANNOTATIONS.service]: /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(e.name) ? null : e.name,
  });
  const links = [
    ...(e.repoUrl ? [{ url: e.repoUrl, title: 'Repository', type: 'repo' }] : []),
    ...(e.docsUrl ? [{ url: e.docsUrl, title: 'Docs', type: 'doc' }] : []),
    ...e.links.filter((l) => l.url !== e.repoUrl && l.url !== e.docsUrl && l.url !== e.runbookUrl).map((l) => ({ url: l.url, title: l.name, type: l.type })),
  ];
  const doc = {
    apiVersion: 'backstage.io/v1alpha1',
    kind: BACKSTAGE_KIND[e.kind],
    metadata: compact({
      name: e.name.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 63),
      title: e.title,
      description: e.description,
      tags: e.tags.map((t) => t.toLowerCase().replace(/[^a-z0-9:+#-]/g, '-')),
      links,
      annotations,
    }),
    spec: compact({
      type: e.kind === 'team' ? 'team' : (e.type ?? (e.kind === 'service' ? 'service' : e.kind === 'queue' ? 'queue' : e.kind === 'datastore' ? 'database' : e.kind === 'api' ? 'openapi' : null)),
      lifecycle: e.kind === 'team' || e.kind === 'system' ? null : (e.lifecycle ?? 'production'),
      owner: e.kind === 'team' ? null : (e.owner ? `group:${e.owner}` : 'unknown'),
      system: e.system,
      dependsOn: rel('dependsOn'),
      providesApis: rel('providesApi').map((r) => r.replace(/^api:/, '')),
      consumesApis: rel('consumesApi').map((r) => r.replace(/^api:/, '')),
      definition: e.kind === 'api' ? (typeof e.spec.definitionUrl === 'string' ? { $text: e.spec.definitionUrl } : (e.spec.definition ?? 'openapi: 3.0.0')) : null,
      profile: e.kind === 'team' ? compact({ displayName: e.title, email: e.contacts.find((c) => c.type === 'email')?.contact }) : null,
      members: e.kind === 'team' ? e.spec.members : null,
      children: e.kind === 'team' ? [] : null,
    }),
  };
  if (e.kind === 'team') (doc.spec as Obj).children = [];
  return stringify(doc, { lineWidth: 0 });
}

export function toDatadogV3(e: CatalogEntity): string {
  const kind = e.kind === 'team' ? 'team' : e.kind;
  const doc = compact({
    apiVersion: 'v3',
    kind,
    metadata: compact({
      name: e.name,
      displayName: e.title,
      description: e.description,
      owner: e.owner,
      tags: e.tags,
      links: [
        ...(e.runbookUrl ? [{ name: 'Runbook', type: 'runbook', url: e.runbookUrl }] : []),
        ...(e.repoUrl ? [{ name: 'Repository', type: 'repo', provider: /github\.com/.test(e.repoUrl) ? 'github' : undefined, url: e.repoUrl }] : []),
        ...(e.docsUrl ? [{ name: 'Docs', type: 'doc', url: e.docsUrl }] : []),
        ...e.links.filter((l) => l.url !== e.repoUrl && l.url !== e.docsUrl && l.url !== e.runbookUrl).map((l) => ({ name: l.name, type: l.type, url: l.url })),
      ].map((l) => compact(l)),
      contacts: [
        ...e.contacts,
        ...(e.chatChannel && !e.contacts.some((c) => c.contact === e.chatChannel) ? [{ type: 'slack', contact: e.chatChannel }] : []),
      ],
    }),
    spec: compact({
      lifecycle: e.lifecycle,
      tier: e.tier,
      type: e.type,
      languages: e.languages,
      dependsOn: e.relations.filter((r) => r.type === 'dependsOn').map((r) => r.target),
      componentOf: [...(e.system ? [`system:${e.system}`] : []), ...e.relations.filter((r) => r.type === 'partOf').map((r) => r.target)],
      components: e.kind === 'system' ? e.spec.components : null,
    }),
    extensions: e.oncallServiceName && !e.oncallInferred ? { 'opsvorn/oncall-service': e.oncallServiceName } : null,
  });
  return stringify(doc, { lineWidth: 0 });
}

const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : isObj(v)
      ? Object.fromEntries(
          Object.keys(v)
            .filter((k) => v[k] !== undefined)
            .sort()
            .map((k) => [k, canonical(v[k])]),
        )
      : v;

/** Comparable form of a field value (null, '' and [] are all "unset"; object keys are sorted, as jsonb reorders them). */
export function normField(v: unknown): string {
  if (v === undefined || v === null || v === '') return 'null';
  if (Array.isArray(v) && !v.length) return 'null';
  if (isObj(v) && !Object.keys(v).length) return 'null';
  return JSON.stringify(canonical(v));
}

export function sameField(a: unknown, b: unknown): boolean {
  return normField(a) === normField(b);
}

/** Every field a parsed definition sets, with unset fields as null so a git file fully describes the entity. */
export function completeFields(fields: EntityInput): Record<(typeof ENTITY_FIELDS)[number], unknown> {
  const out = {} as Record<(typeof ENTITY_FIELDS)[number], unknown>;
  for (const f of ENTITY_FIELDS) out[f] = fields[f] ?? null;
  return out;
}
