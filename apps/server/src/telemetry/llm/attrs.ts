// Attribute access for LLM extraction. Instrumentations send flat dotted keys ("gen_ai.usage.input_tokens",
// "llm.input_messages.0.message.role"); JSON clients may nest them. Values may be JSON strings.

export type Attrs = Record<string, unknown>;

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Keys that must never be assigned on plain objects (prototype pollution). */
export const unsafeKey = (k: string) => k === '__proto__' || k.startsWith('__proto__.') || k.includes('.__proto__');

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === '';
}

/** First non-empty value among the keys (flat key, then nested path). */
export function get(attrs: Attrs, ...keys: string[]): unknown {
  for (const key of keys) {
    if (has(attrs, key) && !isEmpty(attrs[key])) return attrs[key];
    if (!key.includes('.')) continue;
    let cur: unknown = attrs;
    for (const part of key.split('.')) {
      if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
        cur = undefined;
        break;
      }
      cur = (cur as Attrs)[part];
    }
    if (!isEmpty(cur)) return cur;
  }
  return undefined;
}

export function str(attrs: Attrs, ...keys: string[]): string | null {
  const v = get(attrs, ...keys);
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') return null;
  const s = String(v).trim();
  return s ? s : null;
}

/** Like str, but serializes objects and arrays (content fields may arrive structured). */
export function text(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return null;
  }
}

export function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Non-negative integer (token counts). */
/** Token counts are stored as int4. */
export const MAX_TOKENS = 2_000_000_000;

export function count(attrs: Attrs, ...keys: string[]): number | null {
  for (const key of keys) {
    const n = num(get(attrs, key));
    if (n !== null && n >= 0) return Math.min(MAX_TOKENS, Math.round(n));
  }
  return null;
}

export function bool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === 1 || v === '1') return true;
  if (v === 'false' || v === 0 || v === '0') return false;
  return null;
}

/** Parses JSON text when it looks like an object or array; other values are returned unchanged. */
export function json(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!(t.startsWith('{') && t.endsWith('}')) && !(t.startsWith('[') && t.endsWith(']'))) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

export function isObj(v: unknown): v is Attrs {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function strArray(v: unknown): string[] {
  const parsed = json(v);
  if (Array.isArray(parsed)) return parsed.filter((x) => x !== null && x !== undefined && x !== '').map((x) => String(x));
  if (typeof parsed === 'string' && parsed.trim()) return [parsed.trim()];
  return [];
}

/**
 * Indexed attributes under a prefix, e.g. prefix "gen_ai.prompt." turns {"gen_ai.prompt.0.role": "user",
 * "gen_ai.prompt.0.content": "hi"} into [{role: "user", content: "hi"}] (sub-keys stay flat and dotted).
 * A structured array stored at the prefix itself (nested JSON clients) is accepted too.
 */
export function indexed(attrs: Attrs, prefix: string, keys?: string[]): Attrs[] {
  const out: Attrs[] = [];
  const base = prefix.slice(0, -1);
  const nested = get(attrs, base);
  if (Array.isArray(nested)) {
    for (const item of nested) out.push(isObj(item) ? flatten(item) : { value: item });
    return out;
  }
  for (const key of keys ?? Object.keys(attrs)) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const dot = rest.indexOf('.');
    const idxText = dot === -1 ? rest : rest.slice(0, dot);
    if (!/^\d{1,4}$/.test(idxText)) continue;
    const idx = Number(idxText);
    const slot = (out[idx] ??= {});
    if (dot === -1) slot.value = attrs[key];
    else if (!unsafeKey(rest)) slot[rest.slice(dot + 1)] = attrs[key];
  }
  return out.filter(Boolean);
}

/** Flattens nested plain objects into dotted keys; arrays are kept as values. */
export function flatten(obj: Attrs, prefix = '', out: Attrs = {}, depth = 0): Attrs {
  for (const [k, v] of Object.entries(obj)) {
    if (k === '__proto__') continue;
    const key = prefix ? `${prefix}.${k}` : k;
    if (isObj(v) && depth < 8) flatten(v, key, out, depth + 1);
    else out[key] = v;
  }
  return out;
}

/** Keys starting with the prefix, with the prefix removed. */
export function withPrefix(attrs: Attrs, prefix: string, keys?: string[]): Attrs {
  const out: Attrs = {};
  for (const key of keys ?? Object.keys(attrs)) {
    if (key.startsWith(prefix) && key.length > prefix.length && !unsafeKey(key)) out[key.slice(prefix.length)] = attrs[key];
  }
  const nested = get(attrs, prefix.slice(0, -1));
  if (isObj(nested)) Object.assign(out, flatten(nested));
  return out;
}
