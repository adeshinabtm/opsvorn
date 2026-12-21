// The JSON Schema subset plugin manifests use to describe configuration (plugin settings, check and
// notifier configs, data source queries and action inputs): one flat object of typed properties. The
// same schema drives validation on the server and the forms in the UI (see toFields).
import { z } from 'zod';
import type { ProviderField } from '../shared/types';

export const SCHEMA_FORMATS = ['url', 'uri', 'email', 'hostname', 'password', 'textarea', 'code', 'json', 'duration'] as const;

const primitive = z.union([z.string().max(2000), z.number(), z.boolean()]);

/**
 * Patterns run on the server's main thread, so a manifest may not use the shapes that backtrack
 * exponentially: a quantified group that contains a quantifier or an alternation, e.g. (a+)+ or (a|aa)*.
 */
function riskyPattern(pattern: string): boolean {
  const s = pattern.replace(/\\./g, 'x');
  const groups: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === '(') groups.push(false);
    else if (c === ')') {
      const repeats = groups.pop() ?? false;
      const next = s[i + 1];
      if (repeats && (next === '*' || next === '+' || next === '{')) return true;
      if (repeats && groups.length) groups[groups.length - 1] = true;
    } else if ((c === '*' || c === '+' || c === '{' || c === '|') && groups.length) groups[groups.length - 1] = true;
  }
  return false;
}

const propertySchema = z
  .object({
    type: z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object']),
    title: z.string().max(120).optional(),
    description: z.string().max(1000).optional(),
    default: z.unknown().optional(),
    enum: z.array(primitive).min(1).max(200).optional(),
    examples: z.array(z.unknown()).max(10).optional(),
    format: z.enum(SCHEMA_FORMATS).optional(),
    /** Stored like a password: masked in API responses. */
    writeOnly: z.boolean().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    minLength: z.number().int().min(0).optional(),
    maxLength: z.number().int().min(0).optional(),
    pattern: z
      .string()
      .max(500)
      .refine((p) => {
        try {
          new RegExp(p, 'u');
          return true;
        } catch {
          return false;
        }
      }, 'Invalid regular expression')
      .refine((p) => !riskyPattern(p), 'Patterns may not repeat a group that itself repeats or alternates (catastrophic backtracking)')
      .optional(),
    items: z.object({ type: z.enum(['string', 'number', 'integer', 'boolean']), enum: z.array(primitive).max(200).optional() }).optional(),
    minItems: z.number().int().min(0).optional(),
    maxItems: z.number().int().min(0).optional(),
  })
  .strict();

export type PropertySchema = z.infer<typeof propertySchema>;

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export const objectSchema = z
  .object({
    type: z.literal('object').default('object'),
    title: z.string().max(120).optional(),
    description: z.string().max(1000).optional(),
    properties: z
      .record(z.string().regex(KEY_RE, 'Property names must start with a letter or underscore (letters, digits, _ and -; at most 64)'), propertySchema)
      .default(() => ({}))
      .refine((p) => Object.keys(p).length <= 50, 'At most 50 properties'),
    required: z.array(z.string()).max(50).default(() => []),
    /** Property names in form order. parseManifest fills it in, because JSONB does not keep the key order of `properties`. */
    order: z.array(z.string()).max(50).optional(),
  })
  .strict()
  .superRefine((s, zctx) => {
    for (const r of s.required) if (!(r in s.properties)) zctx.addIssue({ code: 'custom', message: `required lists "${r}", which is not a property`, path: ['required'] });
    for (const [key, p] of Object.entries(s.properties)) {
      if (p.default !== undefined) {
        const err = checkValue(p, p.default, key);
        if (err) zctx.addIssue({ code: 'custom', message: `default: ${err}`, path: ['properties', key, 'default'] });
      }
      if (p.items && p.type !== 'array') zctx.addIssue({ code: 'custom', message: 'items is only allowed on array properties', path: ['properties', key, 'items'] });
    }
  });

export type ObjectSchema = z.infer<typeof objectSchema>;

export const emptySchema = (): ObjectSchema => ({ type: 'object', properties: {}, required: [] });
export const EMPTY_SCHEMA: ObjectSchema = Object.freeze(emptySchema());

export const isSecretProperty = (p: PropertySchema) => p.writeOnly === true || p.format === 'password';

/** Property names in form order: `order` first, then any property it leaves out. */
export function propertyKeys(schema: ObjectSchema): string[] {
  const keys = Object.keys(schema.properties);
  if (!schema.order?.length) return keys;
  return [...new Set([...schema.order.filter((k) => Object.hasOwn(schema.properties, k)), ...keys])];
}

/** Checks one value against one property (null when it is valid). */
function checkValue(p: PropertySchema, v: unknown, label: string): string | null {
  switch (p.type) {
    case 'string': {
      if (typeof v !== 'string') return `${label} must be a string`;
      if (p.minLength !== undefined && v.length < p.minLength) return `${label} must be at least ${p.minLength} characters`;
      if (p.maxLength !== undefined && v.length > p.maxLength) return `${label} must be at most ${p.maxLength} characters`;
      if (p.pattern && v && !new RegExp(p.pattern, 'u').test(v)) return `${label} must match ${p.pattern}`;
      if ((p.format === 'url' || p.format === 'uri') && v) {
        try {
          const u = new URL(v);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') return `${label} must be an http(s) URL`;
        } catch {
          return `${label} must be a valid URL`;
        }
      }
      if (p.format === 'email' && v && !/^[^\s@]+@[^\s@]+$/.test(v)) return `${label} must be an email address`;
      if (p.format === 'hostname' && v && !/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(v)) return `${label} must be a host name`;
      if (p.format === 'json' && v) {
        try {
          JSON.parse(v);
        } catch {
          return `${label} must be valid JSON`;
        }
      }
      break;
    }
    case 'number':
    case 'integer': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return `${label} must be a number`;
      if (p.type === 'integer' && !Number.isInteger(v)) return `${label} must be a whole number`;
      if (p.minimum !== undefined && v < p.minimum) return `${label} must be at least ${p.minimum}`;
      if (p.maximum !== undefined && v > p.maximum) return `${label} must be at most ${p.maximum}`;
      break;
    }
    case 'boolean':
      if (typeof v !== 'boolean') return `${label} must be true or false`;
      break;
    case 'array': {
      if (!Array.isArray(v)) return `${label} must be a list`;
      if (p.minItems !== undefined && v.length < p.minItems) return `${label} needs at least ${p.minItems} items`;
      if (p.maxItems !== undefined && v.length > p.maxItems) return `${label} allows at most ${p.maxItems} items`;
      if (p.items) {
        for (const item of v) {
          const t = p.items.type;
          const ok = t === 'integer' ? Number.isInteger(item) : typeof item === t;
          if (!ok) return `${label} items must be ${t === 'integer' ? 'whole numbers' : `${t}s`}`;
          if (p.items.enum && !p.items.enum.includes(item as never)) return `${label} items must be one of ${p.items.enum.join(', ')}`;
        }
      }
      break;
    }
    case 'object':
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return `${label} must be an object`;
      break;
  }
  if (p.enum && !p.enum.some((e) => e === v)) return `${label} must be one of ${p.enum.map(String).join(', ')}`;
  return null;
}

/**
 * Converts form input to the schema's types: numeric strings to numbers, "true"/"false" to booleans,
 * newline or comma separated text to lists, JSON text to objects. Unknown properties are dropped.
 */
export function coerce(schema: ObjectSchema, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(schema.properties)) {
    let v = input[key];
    if (v === undefined || v === null || (v === '' && p.type !== 'string')) continue;
    if ((p.type === 'number' || p.type === 'integer') && typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) v = Number(v);
    if (p.type === 'boolean' && typeof v === 'string') v = v === 'true' ? true : v === 'false' ? false : v;
    if (p.type === 'array' && typeof v === 'string') {
      const parts = v
        .split(/[\n,]/)
        .map((x) => x.trim())
        .filter(Boolean);
      v = p.items?.type === 'number' || p.items?.type === 'integer' ? parts.map(Number) : p.items?.type === 'boolean' ? parts.map((x) => x === 'true') : parts;
    }
    if (p.type === 'object' && typeof v === 'string') {
      try {
        v = JSON.parse(v);
      } catch {
        // validate() reports it
      }
    }
    out[key] = v;
  }
  return out;
}

/** Fills in defaults for missing properties. */
export function withDefaults(schema: ObjectSchema, value: Record<string, unknown>): Record<string, unknown> {
  const out = { ...value };
  for (const [key, p] of Object.entries(schema.properties)) if (out[key] === undefined && p.default !== undefined) out[key] = structuredClone(p.default);
  return out;
}

/** Validates a value; returns the first problem in words, or null. */
export function validate(schema: ObjectSchema, value: Record<string, unknown>, opts: { skipSecrets?: boolean } = {}): string | null {
  for (const [key, p] of Object.entries(schema.properties)) {
    const label = p.title ?? key;
    const v = value[key];
    if (v === undefined || v === null || (v === '' && p.type === 'string')) {
      if (schema.required.includes(key) && !(opts.skipSecrets && isSecretProperty(p))) return `${label} is required`;
      continue;
    }
    const err = checkValue(p, v, label);
    if (err) return err;
  }
  return null;
}

/** coerce + defaults + validate in one step. */
export function normalize(schema: ObjectSchema, input: Record<string, unknown>): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const value = withDefaults(schema, coerce(schema, input));
  const error = validate(schema, value);
  return error ? { ok: false, error } : { ok: true, value };
}

export const MASK = '••••••••';

export function maskSecrets(schema: ObjectSchema, value: Record<string, unknown>): Record<string, unknown> {
  const out = { ...value };
  for (const [key, p] of Object.entries(schema.properties)) if (isSecretProperty(p) && out[key]) out[key] = MASK;
  return out;
}

/** Keeps stored secret values when the UI sends back the mask. */
export function unmaskSecrets(schema: ObjectSchema, next: Record<string, unknown>, prev: Record<string, unknown>): Record<string, unknown> {
  const out = { ...next };
  for (const [key, p] of Object.entries(schema.properties)) if (isSecretProperty(p) && out[key] === MASK) out[key] = prev[key];
  return out;
}

/** The form fields the UI renders for a schema (the same shape notification providers use). */
export function toFields(schema: ObjectSchema): ProviderField[] {
  return propertyKeys(schema).map((key) => {
    const p = schema.properties[key]!;
    const field: ProviderField = {
      key,
      label: p.title ?? key,
      type: 'text',
      required: schema.required.includes(key),
    };
    if (p.description) field.help = p.description;
    const example = p.examples?.[0] ?? (p.default !== undefined && p.type !== 'boolean' ? p.default : undefined);
    if (example !== undefined) field.placeholder = typeof example === 'string' ? example : JSON.stringify(example);
    if (p.enum) {
      field.type = 'select';
      field.options = p.enum.map(String);
    } else if (p.type === 'boolean') field.type = 'boolean';
    else if (p.type === 'number' || p.type === 'integer') field.type = 'number';
    else if (isSecretProperty(p)) field.type = 'password';
    else if (p.format === 'url' || p.format === 'uri') field.type = 'url';
    else if (p.type === 'object' || p.format === 'textarea' || p.format === 'code' || p.format === 'json' || (p.maxLength ?? 0) > 300) field.type = 'textarea';
    else if (p.type === 'array') {
      field.type = 'textarea';
      field.help = [p.description, 'One per line.'].filter(Boolean).join(' ');
    }
    return field;
  });
}
