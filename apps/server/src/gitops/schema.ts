import { z } from 'zod';
import { configSchemas } from '../checks/index';
import { metadataSchema } from './documents';
import './kinds/index';
import { apiVersionOf, getKind, kindOrder, type ResourceKind } from './registry';
import { API_VERSION, FORMER_API_VERSION } from './types';
import { isPlainObject } from './util';

export type JsonSchema = Record<string, any>;

export const SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';
export const SCHEMA_BASE = 'https://opsvorn.com/schemas/v1';

const SECRET_REF: JsonSchema = {
  title: 'SecretRef',
  description: 'A value read from the Opsvorn secret store (Config as code → Secrets) when the document is applied.',
  type: 'object',
  required: ['secretRef'],
  additionalProperties: false,
  properties: {
    secretRef: {
      anyOf: [
        { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]*/.+$', description: '"name/key"' },
        { type: 'object', required: ['name', 'key'], additionalProperties: false, properties: { name: { type: 'string' }, key: { type: 'string' } } },
      ],
    },
  },
};

const ENV_REF: JsonSchema = {
  title: 'EnvRef',
  description: 'A value taken from an environment variable of the machine running opsvornctl (or the env map of an API call).',
  type: 'object',
  required: ['envRef'],
  additionalProperties: false,
  properties: { envRef: { type: 'string', minLength: 1 } },
};

const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];
const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];
const SCHEMA_SINGLE = ['items', 'additionalProperties', 'not', 'contains', 'if', 'then', 'else', 'unevaluatedProperties', 'unevaluatedItems'];

/** Applies `fn` to every subschema (bottom-up). `propertyNames` is left alone: keys cannot be references. */
function mapSchema(node: unknown, fn: (s: JsonSchema) => JsonSchema): unknown {
  if (!isPlainObject(node)) return node;
  const out: JsonSchema = { ...node };
  for (const key of SCHEMA_MAPS) {
    if (isPlainObject(out[key])) out[key] = Object.fromEntries(Object.entries(out[key]).map(([k, v]) => [k, mapSchema(v, fn)]));
  }
  for (const key of SCHEMA_LISTS) if (Array.isArray(out[key])) out[key] = out[key].map((v: unknown) => mapSchema(v, fn));
  for (const key of SCHEMA_SINGLE) {
    if (Array.isArray(out[key])) out[key] = out[key].map((v: unknown) => mapSchema(v, fn));
    else if (isPlainObject(out[key])) out[key] = mapSchema(out[key], fn);
  }
  return fn(out);
}

/** Every plain string may instead be a `secretRef` or `envRef`, which apply resolves. */
function allowRefs(schema: JsonSchema, refBase: string): JsonSchema {
  return mapSchema(schema, (s) => {
    const isString = s.type === 'string' || (Array.isArray(s.type) && s.type.includes('string'));
    if (!isString || 'const' in s || 'enum' in s) return s;
    return { anyOf: [s, { $ref: `${refBase}SecretRef` }, { $ref: `${refBase}EnvRef` }] };
  }) as JsonSchema;
}

/** Rewrites local `$ref`s after moving `$defs` under a prefix. */
function prefixRefs(schema: unknown, prefix: string): unknown {
  if (Array.isArray(schema)) return schema.map((v) => prefixRefs(v, prefix));
  if (!isPlainObject(schema)) return schema;
  return Object.fromEntries(
    Object.entries(schema).map(([k, v]) => [k, k === '$ref' && typeof v === 'string' && v.startsWith('#/$defs/') ? `#/$defs/${prefix}${v.slice(8)}` : prefixRefs(v, prefix)]),
  );
}

/** JSON Schema of a zod schema (input side), with nested `$defs` lifted into `defs` under `prefix`. */
export function zodToJson(schema: z.ZodType, prefix: string, defs: Record<string, JsonSchema>): JsonSchema {
  let json: JsonSchema;
  try {
    json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', target: 'draft-2020-12' }) as JsonSchema;
  } catch {
    return {};
  }
  const { $schema: _dialect, $defs, ...rest } = json;
  for (const [name, def] of Object.entries(($defs ?? {}) as Record<string, JsonSchema>)) defs[`${prefix}${name}`] = prefixRefs(def, prefix) as JsonSchema;
  return prefixRefs(rest, prefix) as JsonSchema;
}

/** The YAML shape of a composite monitor's config: monitors are referenced by name. */
function compositeConfig(json: JsonSchema): JsonSchema {
  const items = json.properties?.monitors?.items;
  if (!isPlainObject(items)) return json;
  const { monitorId: _id, ...props } = (items.properties ?? {}) as Record<string, JsonSchema>;
  return {
    ...json,
    properties: {
      ...json.properties,
      monitors: {
        ...json.properties.monitors,
        items: { ...items, properties: { ...props, monitor: { type: 'string', minLength: 1, description: 'Monitor name (metadata.name or display name)' } }, required: ['ref', 'monitor'] },
      },
    },
  };
}

/** Monitor `config` depends on `type`: one `if`/`then` per monitor type. */
function monitorConfigRules(defs: Record<string, JsonSchema>): JsonSchema[] {
  return Object.entries(configSchemas).map(([type, schema]) => {
    let json = zodToJson(schema as z.ZodType, `Monitor.config.${type}.`, defs);
    if (type === 'composite') json = compositeConfig(json);
    return { if: { properties: { type: { const: type } }, required: ['type'] }, then: { properties: { config: json } } };
  });
}

interface KindSchema {
  spec: JsonSchema;
  defs: Record<string, JsonSchema>;
}

const cache = new Map<string, KindSchema>();

function kindSpecSchema(kind: ResourceKind): KindSchema {
  const hit = cache.get(kind.kind);
  if (hit) return hit;
  const raw: Record<string, JsonSchema> = {};
  let spec = zodToJson(kind.schema, `${kind.kind}.`, raw);
  if (kind.kind === 'Monitor') spec = { ...spec, allOf: [...(spec.allOf ?? []), ...monitorConfigRules(raw)] };
  const defs = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, allowRefs(v, '#/$defs/')]));
  const out = { spec: allowRefs(spec, '#/$defs/'), defs };
  cache.set(kind.kind, out);
  return out;
}

/** What editors and offline validation accept: the former version is still readable. */
const versionsOf = (kind: ResourceKind) => (apiVersionOf(kind) === API_VERSION ? [API_VERSION, FORMER_API_VERSION] : [apiVersionOf(kind)]);

function envelopeSchema(kind: ResourceKind, spec: JsonSchema): JsonSchema {
  return {
    title: kind.kind,
    description: kind.description,
    type: 'object',
    required: ['apiVersion', 'kind', 'metadata', 'spec'],
    additionalProperties: false,
    properties: {
      apiVersion: { enum: versionsOf(kind) },
      kind: { const: kind.kind },
      metadata: { $ref: '#/$defs/Metadata' },
      spec,
    },
    examples: [{ apiVersion: apiVersionOf(kind), kind: kind.kind, metadata: { name: exampleName(kind) }, spec: kind.example }],
  };
}

function exampleName(kind: ResourceKind): string {
  const v = (kind.example as Record<string, unknown>)[kind.nameField];
  return typeof v === 'string'
    ? v
        .toLowerCase()
        .replace(/[^a-z0-9._@-]+/g, '-')
        .replace(/^-+|-+$/g, '') || kind.kind.toLowerCase()
    : kind.kind.toLowerCase();
}

let metadataJson: JsonSchema | null = null;
const metadata = () => (metadataJson ??= zodToJson(metadataSchema, 'Metadata.', {}));

const commonDefs = (): Record<string, JsonSchema> => ({ Metadata: metadata(), SecretRef: SECRET_REF, EnvRef: ENV_REF });

/** A standalone JSON Schema for one kind's documents. */
export function kindDocumentSchema(name: string): JsonSchema | null {
  const kind = getKind(name);
  if (!kind) return null;
  const { spec, defs } = kindSpecSchema(kind);
  return {
    $schema: SCHEMA_DIALECT,
    $id: `${SCHEMA_BASE}/${kind.kind}.json`,
    ...envelopeSchema(kind, spec),
    $defs: { ...commonDefs(), ...defs },
  };
}

/** One schema for every Opsvorn document (editors: `# yaml-language-server: $schema=...`). */
export function bundleSchema(): JsonSchema {
  const kinds = kindOrder()
    .map((k) => getKind(k)!)
    .filter(Boolean);
  const defs: Record<string, JsonSchema> = { ...commonDefs() };
  for (const kind of kinds) {
    const { spec, defs: own } = kindSpecSchema(kind);
    Object.assign(defs, own);
    defs[kind.kind] = envelopeSchema(kind, spec);
  }
  return {
    $schema: SCHEMA_DIALECT,
    $id: `${SCHEMA_BASE}/all.json`,
    title: 'Opsvorn resource',
    description: 'An Opsvorn configuration-as-code document (apiVersion, kind, metadata, spec).',
    type: 'object',
    required: ['apiVersion', 'kind', 'metadata'],
    properties: {
      apiVersion: { type: 'string', enum: [...new Set(kinds.flatMap(versionsOf))] },
      kind: { type: 'string', enum: kinds.map((k) => k.kind) },
    },
    allOf: kinds.map((k) => ({ if: { properties: { kind: { const: k.kind } }, required: ['kind'] }, then: { $ref: `#/$defs/${k.kind}` } })),
    $defs: defs,
  };
}

/** Kind summaries for the UI and `opsvornctl`. */
export function kindCatalog() {
  return kindOrder()
    .map((k) => getKind(k)!)
    .filter(Boolean)
    .map((k) => ({
      kind: k.kind,
      plural: k.plural,
      apiVersion: apiVersionOf(k),
      category: k.category,
      description: k.description,
      nameField: k.nameField,
      dependsOn: k.dependsOn,
      readRole: k.readRole,
      writeRole: k.writeRole,
      immutable: k.immutable ?? [],
      example: { apiVersion: apiVersionOf(k), kind: k.kind, metadata: { name: exampleName(k) }, spec: k.example },
    }));
}

/** For tests: other kinds may register after the first schema request. */
export function clearSchemaCache() {
  cache.clear();
}
