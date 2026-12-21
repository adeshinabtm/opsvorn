// A small JSON Schema validator for API test assertions. Supports the subset people use to pin an API
// contract: type, enum, const, properties, required, additionalProperties, items, prefixItems,
// min/max (length, items, properties), minimum/maximum (and exclusive), multipleOf, pattern, format,
// uniqueItems, allOf, anyOf, oneOf, not, nullable and local $ref ("#/definitions/…", "#/$defs/…").
type Schema = Record<string, unknown> | boolean;

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export interface SchemaError {
  path: string;
  message: string;
}

const FORMATS: Record<string, RegExp> = {
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  uri: /^[a-z][a-z0-9+.-]*:[^\s]*$/i,
  url: /^https?:\/\/[^\s]+$/i,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  date: /^\d{4}-\d{2}-\d{2}$/,
  'date-time': /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})$/,
  time: /^\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})?$/,
  ipv4: /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/,
  ipv6: /^[0-9a-f:]+$/i,
  hostname: /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i,
};

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function typeMatches(expected: string, v: unknown): boolean {
  const actual = typeOf(v);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function resolveRef(root: Schema, ref: string): Schema | undefined {
  if (!ref.startsWith('#')) return undefined;
  let node: unknown = root;
  for (const part of ref.slice(1).split('/').filter(Boolean)) {
    const key = decodeURIComponent(part.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node as Schema | undefined;
}

function validateNode(root: Schema, schema: Schema, value: unknown, path: string, errors: SchemaError[], depth: number): void {
  if (errors.length >= 20) return;
  if (depth > 64) {
    errors.push({ path, message: 'schema nests too deeply' });
    return;
  }
  if (schema === true) return;
  if (schema === false) {
    errors.push({ path, message: 'no value is allowed here' });
    return;
  }
  const s = schema as Record<string, any>;
  if (typeof s.$ref === 'string') {
    const target = resolveRef(root, s.$ref);
    if (target === undefined) errors.push({ path, message: `unresolvable $ref ${s.$ref}` });
    else validateNode(root, target, value, path, errors, depth + 1);
    return;
  }
  const push = (message: string) => errors.push({ path, message });

  if (s.nullable === true && value === null) return;
  if (s.type !== undefined) {
    const types: string[] = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => typeMatches(t, value))) {
      push(`expected ${types.join(' or ')}, got ${typeOf(value)}`);
      return;
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => deepEqual(e, value))) push(`must be one of ${JSON.stringify(s.enum).slice(0, 120)}`);
  if ('const' in s && !deepEqual(s.const, value)) push(`must equal ${JSON.stringify(s.const)}`);

  if (typeof value === 'string') {
    if (typeof s.minLength === 'number' && value.length < s.minLength) push(`must be at least ${count(s.minLength, 'character')}`);
    if (typeof s.maxLength === 'number' && value.length > s.maxLength) push(`must be at most ${count(s.maxLength, 'character')}`);
    if (typeof s.pattern === 'string') {
      try {
        if (!new RegExp(s.pattern, 'u').test(value)) push(`must match /${s.pattern}/`);
      } catch {
        push(`invalid pattern ${s.pattern}`);
      }
    }
    if (typeof s.format === 'string' && FORMATS[s.format] && !FORMATS[s.format]!.test(value)) push(`must be a valid ${s.format}`);
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) push(`must be ≥ ${s.minimum}`);
    if (typeof s.maximum === 'number' && value > s.maximum) push(`must be ≤ ${s.maximum}`);
    if (typeof s.exclusiveMinimum === 'number' && value <= s.exclusiveMinimum) push(`must be > ${s.exclusiveMinimum}`);
    if (typeof s.exclusiveMaximum === 'number' && value >= s.exclusiveMaximum) push(`must be < ${s.exclusiveMaximum}`);
    if (typeof s.multipleOf === 'number' && s.multipleOf > 0 && Math.abs(value / s.multipleOf - Math.round(value / s.multipleOf)) > 1e-9) {
      push(`must be a multiple of ${s.multipleOf}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) push(`must have at least ${count(s.minItems, 'item')}`);
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) push(`must have at most ${count(s.maxItems, 'item')}`);
    if (s.uniqueItems === true && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) push('items must be unique');
    const prefix: Schema[] = Array.isArray(s.prefixItems) ? s.prefixItems : [];
    value.forEach((item, i) => {
      if (i < prefix.length) validateNode(root, prefix[i]!, item, `${path}[${i}]`, errors, depth + 1);
      else if (s.items !== undefined && !Array.isArray(s.items)) validateNode(root, s.items, item, `${path}[${i}]`, errors, depth + 1);
    });
    if (s.contains !== undefined && !value.some((item) => validate(s.contains, item, root).length === 0)) push('must contain a matching item');
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (Array.isArray(s.required)) for (const k of s.required) if (!(k in obj)) errors.push({ path: `${path}.${k}`, message: 'is required' });
    if (typeof s.minProperties === 'number' && keys.length < s.minProperties) push(`must have at least ${count(s.minProperties, 'property', 'properties')}`);
    if (typeof s.maxProperties === 'number' && keys.length > s.maxProperties) push(`must have at most ${count(s.maxProperties, 'property', 'properties')}`);
    const props: Record<string, Schema> = s.properties && typeof s.properties === 'object' ? s.properties : {};
    for (const k of keys) {
      if (k in props) validateNode(root, props[k]!, obj[k], `${path}.${k}`, errors, depth + 1);
      else if (s.additionalProperties === false) errors.push({ path: `${path}.${k}`, message: 'is not allowed' });
      else if (s.additionalProperties && typeof s.additionalProperties === 'object') validateNode(root, s.additionalProperties, obj[k], `${path}.${k}`, errors, depth + 1);
    }
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) validateNode(root, sub, value, path, errors, depth + 1);
  if (Array.isArray(s.anyOf) && !s.anyOf.some((sub: Schema) => validate(sub, value, root).length === 0)) push('must match at least one schema in anyOf');
  if (Array.isArray(s.oneOf)) {
    const n = s.oneOf.filter((sub: Schema) => validate(sub, value, root).length === 0).length;
    if (n !== 1) push(`must match exactly one schema in oneOf (matched ${n})`);
  }
  if (s.not !== undefined && validate(s.not, value, root).length === 0) push('must not match the "not" schema');
}

/** Validates a value; an empty list means it is valid. */
export function validate(schema: Schema, value: unknown, root: Schema = schema): SchemaError[] {
  const errors: SchemaError[] = [];
  validateNode(root, schema, value, '$', errors, 0);
  return errors;
}

/** Parses a schema given as text (throws a readable error). */
export function parseSchema(text: string | number | undefined): Schema {
  try {
    const parsed = JSON.parse(String(text ?? ''));
    if (typeof parsed !== 'object' && typeof parsed !== 'boolean') throw new Error('not an object');
    return parsed as Schema;
  } catch (err) {
    throw new Error(`Invalid JSON Schema: ${(err as Error).message}`);
  }
}
