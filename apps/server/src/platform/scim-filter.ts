// SCIM 2.0 (RFC 7644) filters, attribute paths, PATCH operations and attribute projection,
// evaluated in memory on SCIM JSON resources. Attribute names are case-insensitive.

export class ScimError extends Error {
  constructor(
    public status: number,
    message: string,
    public scimType?: string,
  ) {
    super(message);
  }
}

export const SCHEMA_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const SCHEMA_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
export const SCHEMA_ENTERPRISE_USER = 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User';
const CORE_SCHEMAS = [SCHEMA_USER, SCHEMA_GROUP].map((s) => s.toLowerCase());
const KNOWN_SCHEMAS = [...CORE_SCHEMAS, SCHEMA_ENTERPRISE_USER.toLowerCase()];

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Canonical casing for attributes we create (lookups are case-insensitive anyway). */
const CANONICAL = new Map(
  [
    'userName', 'displayName', 'name', 'givenName', 'familyName', 'formatted', 'middleName', 'emails', 'value', 'type', 'primary', 'display',
    'active', 'externalId', 'timezone', 'roles', 'members', 'groups', 'title', 'nickName', 'locale', 'preferredLanguage', 'phoneNumbers',
  ].map((k) => [k.toLowerCase(), k]),
);
const canonical = (k: string) => CANONICAL.get(k.toLowerCase()) ?? k;

export function findKey(obj: Json, name: string): string | undefined {
  if (name in obj) return name;
  const lower = name.toLowerCase();
  return Object.keys(obj).find((k) => k.toLowerCase() === lower);
}

export function getAttr(obj: Json, name: string): unknown {
  const key = findKey(obj, name);
  return key === undefined ? undefined : obj[key];
}

// ------------------------------------------------------------------ filters

export type FilterNode =
  | { op: 'and' | 'or'; left: FilterNode; right: FilterNode }
  | { op: 'not'; expr: FilterNode }
  | { op: 'pr'; path: string }
  | { op: 'cmp'; cmp: CompareOp; path: string; value: string | number | boolean | null }
  | { op: 'valuePath'; path: string; filter: FilterNode };

const COMPARE_OPS = ['eq', 'ne', 'co', 'sw', 'ew', 'gt', 'ge', 'lt', 'le'] as const;
type CompareOp = (typeof COMPARE_OPS)[number];
const isCompareOp = (v: string): v is CompareOp => (COMPARE_OPS as readonly string[]).includes(v);

type Token = { t: '(' | ')' | '[' | ']' } | { t: 'str'; v: string } | { t: 'word'; v: string };

function tokenize(input: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const c = input[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === '(' || c === ')' || c === '[' || c === ']') {
      out.push({ t: c });
      i++;
    } else if (c === '"') {
      let j = i + 1;
      while (j < input.length && input[j] !== '"') j += input[j] === '\\' ? 2 : 1;
      if (j >= input.length) throw new ScimError(400, 'Unterminated string in filter', 'invalidFilter');
      try {
        out.push({ t: 'str', v: JSON.parse(input.slice(i, j + 1)) as string });
      } catch {
        throw new ScimError(400, 'Invalid string in filter', 'invalidFilter');
      }
      i = j + 1;
    } else {
      let j = i;
      while (j < input.length && !/[\s()[\]"]/.test(input[j]!)) j++;
      out.push({ t: 'word', v: input.slice(i, j) });
      i = j;
    }
  }
  return out;
}

const ATTR_PATH_RE = /^(urn:[a-z0-9:._-]+:)?[a-z$][\w$-]*(\.[a-z$][\w$-]*)?$/i;

export function parseFilter(input: string): FilterNode {
  if (input.length > 2000) throw new ScimError(400, 'Filter is too long', 'invalidFilter');
  const tokens = tokenize(input);
  let pos = 0;
  const peek = () => tokens[pos];
  const isWord = (w: string) => {
    const t = peek();
    return t?.t === 'word' && t.v.toLowerCase() === w;
  };
  const expect = (t: '(' | ')' | '[' | ']') => {
    if (peek()?.t !== t) throw new ScimError(400, `Expected "${t}" in filter`, 'invalidFilter');
    pos++;
  };
  let depth = 0;

  const parseOr = (): FilterNode => {
    let left = parseAnd();
    while (isWord('or')) {
      pos++;
      left = { op: 'or', left, right: parseAnd() };
    }
    return left;
  };
  const parseAnd = (): FilterNode => {
    let left = parseUnary();
    while (isWord('and')) {
      pos++;
      left = { op: 'and', left, right: parseUnary() };
    }
    return left;
  };
  const parseUnary = (): FilterNode => {
    if (++depth > 50) throw new ScimError(400, 'Filter is nested too deeply', 'invalidFilter');
    try {
      if (isWord('not') && tokens[pos + 1]?.t === '(') {
        pos++;
        expect('(');
        const expr = parseOr();
        expect(')');
        return { op: 'not', expr };
      }
      if (peek()?.t === '(') {
        pos++;
        const expr = parseOr();
        expect(')');
        return expr;
      }
      const attr = peek();
      if (attr?.t !== 'word' || !ATTR_PATH_RE.test(attr.v)) throw new ScimError(400, 'Expected an attribute name in filter', 'invalidFilter');
      pos++;
      if (peek()?.t === '[') {
        pos++;
        const filter = parseOr();
        expect(']');
        return { op: 'valuePath', path: attr.v, filter };
      }
      const opTok = peek();
      const op = opTok?.t === 'word' ? opTok.v.toLowerCase() : '';
      pos++;
      if (op === 'pr') return { op: 'pr', path: attr.v };
      if (!isCompareOp(op)) throw new ScimError(400, `Unknown filter operator "${opTok && 'v' in opTok ? opTok.v : ''}"`, 'invalidFilter');
      const v = peek();
      pos++;
      if (!v || (v.t !== 'str' && v.t !== 'word')) throw new ScimError(400, 'Expected a value in filter', 'invalidFilter');
      let value: string | number | boolean | null;
      if (v.t === 'str') value = v.v;
      else if (/^(true|false)$/i.test(v.v)) value = v.v.toLowerCase() === 'true';
      else if (/^null$/i.test(v.v)) value = null;
      else if (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v.v)) value = Number(v.v);
      else throw new ScimError(400, `Invalid filter value ${v.v}`, 'invalidFilter');
      return { op: 'cmp', cmp: op, path: attr.v, value };
    } finally {
      depth--;
    }
  };

  const node = parseOr();
  if (pos !== tokens.length) throw new ScimError(400, 'Unexpected text at the end of the filter', 'invalidFilter');
  return node;
}

/** Splits a URN prefix off an attribute path: core schema prefixes are dropped, extensions kept. */
export function splitUrn(path: string): { urn: string | null; rest: string } {
  const lower = path.toLowerCase();
  if (KNOWN_SCHEMAS.includes(lower)) return { urn: CORE_SCHEMAS.includes(lower) ? null : path, rest: '' };
  if (!lower.startsWith('urn:')) return { urn: null, rest: path };
  const bracket = path.indexOf('[');
  const head = bracket >= 0 ? path.slice(0, bracket) : path;
  const colon = head.lastIndexOf(':');
  const urn = path.slice(0, colon);
  return { urn: CORE_SCHEMAS.includes(urn.toLowerCase()) ? null : urn, rest: path.slice(colon + 1) };
}

/** All values at a dotted path (multi-valued attributes are flattened). */
function valuesAt(resource: Json, path: string): unknown[] {
  const { urn, rest } = splitUrn(path);
  let current: unknown[] = [urn ? getAttr(resource, urn) : resource];
  for (const segment of rest.split('.').filter(Boolean)) {
    const next: unknown[] = [];
    for (const item of current) {
      for (const el of Array.isArray(item) ? item : [item]) {
        if (!isObj(el)) continue;
        const v = getAttr(el, segment);
        if (v === undefined || v === null) continue;
        if (Array.isArray(v)) next.push(...v);
        else next.push(v);
      }
    }
    current = next;
  }
  return current.filter((v) => v !== undefined && v !== null);
}

/** Complex values compare on their "value" sub-attribute. */
const scalarOf = (v: unknown): unknown => (isObj(v) ? getAttr(v, 'value') : v);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T/;

function compare(cmp: CompareOp, actual: unknown, expected: string | number | boolean | null): boolean {
  if (expected === null) return cmp === 'ne' ? actual !== null && actual !== undefined : actual === null || actual === undefined;
  if (typeof expected === 'boolean' || typeof actual === 'boolean') {
    const a = typeof actual === 'string' ? actual.toLowerCase() === 'true' : actual;
    if (cmp === 'eq') return a === expected;
    if (cmp === 'ne') return a !== expected;
    return false;
  }
  if (typeof expected === 'number' && typeof actual === 'number') {
    switch (cmp) {
      case 'eq':
        return actual === expected;
      case 'ne':
        return actual !== expected;
      case 'gt':
        return actual > expected;
      case 'ge':
        return actual >= expected;
      case 'lt':
        return actual < expected;
      case 'le':
        return actual <= expected;
      default:
        return String(actual).includes(String(expected));
    }
  }
  if (typeof actual !== 'string' && typeof actual !== 'number') return false;
  const a = String(actual).toLowerCase();
  const e = String(expected).toLowerCase();
  if ((cmp === 'gt' || cmp === 'ge' || cmp === 'lt' || cmp === 'le') && ISO_DATE_RE.test(a) && ISO_DATE_RE.test(e)) {
    const at = Date.parse(String(actual));
    const et = Date.parse(String(expected));
    if (!Number.isNaN(at) && !Number.isNaN(et)) return cmp === 'gt' ? at > et : cmp === 'ge' ? at >= et : cmp === 'lt' ? at < et : at <= et;
  }
  switch (cmp) {
    case 'eq':
      return a === e;
    case 'ne':
      return a !== e;
    case 'co':
      return a.includes(e);
    case 'sw':
      return a.startsWith(e);
    case 'ew':
      return a.endsWith(e);
    case 'gt':
      return a > e;
    case 'ge':
      return a >= e;
    case 'lt':
      return a < e;
    case 'le':
      return a <= e;
  }
}

export function matchesFilter(node: FilterNode, resource: Json): boolean {
  switch (node.op) {
    case 'and':
      return matchesFilter(node.left, resource) && matchesFilter(node.right, resource);
    case 'or':
      return matchesFilter(node.left, resource) || matchesFilter(node.right, resource);
    case 'not':
      return !matchesFilter(node.expr, resource);
    case 'pr':
      return valuesAt(resource, node.path).some((v) => v !== '' && !(Array.isArray(v) && !v.length));
    case 'valuePath':
      return valuesAt(resource, node.path).some((el) => isObj(el) && matchesFilter(node.filter, el));
    case 'cmp': {
      const values = valuesAt(resource, node.path).map(scalarOf);
      if (node.cmp === 'ne') return !values.some((v) => compare('eq', v, node.value));
      if (!values.length) return false;
      return values.some((v) => compare(node.cmp, v, node.value));
    }
  }
}

/** `attr eq "x"` pairs in an AND-only filter (used to create the element a PATCH filter targets). */
function equalities(node: FilterNode): Json {
  if (node.op === 'cmp' && node.cmp === 'eq' && !node.path.includes('.')) return { [canonical(node.path)]: node.value };
  if (node.op === 'and') return { ...equalities(node.left), ...equalities(node.right) };
  return {};
}

/** The single `eq` value of a simple filter such as `userName eq "x"` (for a fast database lookup). */
export function simpleEquality(node: FilterNode): { path: string; value: string } | null {
  if (node.op === 'cmp' && node.cmp === 'eq' && typeof node.value === 'string') return { path: splitUrn(node.path).rest.toLowerCase(), value: node.value };
  if (node.op === 'and') return simpleEquality(node.left) ?? simpleEquality(node.right);
  return null;
}

// ------------------------------------------------------------------ PATCH

export interface PatchPath {
  urn: string | null;
  attr: string;
  filter?: FilterNode;
  sub?: string;
}

export function parsePatchPath(path: string): PatchPath {
  const { urn, rest } = splitUrn(path.trim());
  if (!rest) return { urn, attr: '' };
  const open = rest.indexOf('[');
  if (open >= 0) {
    let close = -1;
    let inString = false;
    for (let i = open + 1; i < rest.length; i++) {
      const c = rest[i];
      if (inString) {
        if (c === '\\') i++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === ']') {
        close = i;
        break;
      }
    }
    if (close < 0) throw new ScimError(400, `Invalid path "${path}"`, 'invalidPath');
    const after = rest.slice(close + 1);
    if (after && !/^\.[a-z$][\w$-]*$/i.test(after)) throw new ScimError(400, `Invalid path "${path}"`, 'invalidPath');
    return { urn, attr: rest.slice(0, open), filter: parseFilter(rest.slice(open + 1, close)), sub: after ? after.slice(1) : undefined };
  }
  const [attr, sub, extra] = rest.split('.');
  if (extra !== undefined || !attr || !/^[a-z$][\w$-]*$/i.test(attr) || (sub !== undefined && !/^[a-z$][\w$-]*$/i.test(sub))) {
    throw new ScimError(400, `Invalid path "${path}"`, 'invalidPath');
  }
  return { urn, attr, sub };
}

export type PatchOp = 'add' | 'replace' | 'remove';

export interface PatchOperation {
  op: string;
  path?: string;
  value?: unknown;
}

const sameValue = (a: unknown, b: unknown) => {
  const x = scalarOf(a);
  const y = scalarOf(b);
  return typeof x === 'string' && typeof y === 'string' ? x.toLowerCase() === y.toLowerCase() : JSON.stringify(x) === JSON.stringify(y);
};

function merge(target: Json, value: Json): void {
  for (const [k, v] of Object.entries(value)) {
    const key = findKey(target, k) ?? canonical(k);
    const existing = target[key];
    if (isObj(existing) && isObj(v)) merge(existing, v);
    else target[key] = v;
  }
}

function setAt(container: Json, op: PatchOp, p: PatchPath, value: unknown): void {
  const key = findKey(container, p.attr) ?? canonical(p.attr);
  const existing = container[key];

  if (p.filter) {
    const list = Array.isArray(existing) ? (existing as unknown[]) : [];
    const matches = list.filter((el): el is Json => isObj(el) && matchesFilter(p.filter!, el));
    if (op === 'remove') {
      if (p.sub) {
        for (const el of matches) {
          const sk = findKey(el, p.sub);
          if (sk) delete el[sk];
        }
      } else container[key] = list.filter((el) => !matches.includes(el as Json));
      return;
    }
    if (!matches.length) {
      const el: Json = { ...equalities(p.filter) };
      if (p.sub) el[canonical(p.sub)] = value;
      else if (isObj(value)) merge(el, value);
      else throw new ScimError(400, `No value matches the path filter for "${p.attr}"`, 'noTarget');
      container[key] = [...list, el];
      return;
    }
    for (const el of matches) {
      if (p.sub) el[findKey(el, p.sub) ?? canonical(p.sub)] = value;
      else if (isObj(value)) merge(el, value);
      else throw new ScimError(400, `A value for "${p.attr}" must be an object`, 'invalidValue');
    }
    container[key] = list;
    return;
  }

  if (p.sub) {
    if (Array.isArray(existing)) {
      for (const el of existing) {
        if (!isObj(el)) continue;
        if (op === 'remove') {
          const sk = findKey(el, p.sub);
          if (sk) delete el[sk];
        } else el[findKey(el, p.sub) ?? canonical(p.sub)] = value;
      }
      if (op !== 'remove' && !existing.length) container[key] = [{ [canonical(p.sub)]: value }];
      return;
    }
    const obj = isObj(existing) ? existing : {};
    if (op === 'remove') {
      const sk = findKey(obj, p.sub);
      if (sk) delete obj[sk];
    } else obj[findKey(obj, p.sub) ?? canonical(p.sub)] = value;
    container[key] = obj;
    return;
  }

  if (op === 'remove') {
    // Some clients send `{"op":"remove","path":"members","value":[{"value":"id"}]}`.
    if (Array.isArray(existing) && value !== undefined && value !== null) {
      const drop = Array.isArray(value) ? value : [value];
      container[key] = existing.filter((el) => !drop.some((d) => sameValue(el, d)));
    } else delete container[key];
    return;
  }
  if (op === 'add' && (Array.isArray(existing) || Array.isArray(value))) {
    const list = Array.isArray(existing) ? [...existing] : existing === undefined || existing === null ? [] : [existing];
    for (const v of Array.isArray(value) ? value : [value]) if (!list.some((el) => sameValue(el, v))) list.push(v);
    container[key] = list;
    return;
  }
  if (isObj(existing) && isObj(value)) {
    merge(existing, value);
    return;
  }
  container[key] = value;
}

function applyOne(doc: Json, op: PatchOp, path: string | undefined, value: unknown): void {
  if (!path) {
    if (op === 'remove') throw new ScimError(400, 'A remove operation needs a path', 'noTarget');
    if (!isObj(value)) throw new ScimError(400, 'An operation without a path needs an object value', 'invalidValue');
    for (const [k, v] of Object.entries(value)) {
      if (k.toLowerCase() === 'schemas') continue;
      applyOne(doc, op, k, v);
    }
    return;
  }
  const p = parsePatchPath(path);
  let container = doc;
  if (p.urn) {
    const key = findKey(doc, p.urn) ?? p.urn;
    if (!isObj(doc[key])) doc[key] = {};
    container = doc[key] as Json;
  }
  if (!p.attr) {
    if (op === 'remove') {
      if (p.urn) delete doc[findKey(doc, p.urn) ?? p.urn];
      return;
    }
    if (!isObj(value)) throw new ScimError(400, 'A schema-level operation needs an object value', 'invalidValue');
    for (const [k, v] of Object.entries(value)) applyOne(container, op, k, v);
    return;
  }
  setAt(container, op, p, value);
}

/** Applies RFC 7644 PATCH operations to a copy of a resource. */
export function applyPatch(resource: Json, operations: PatchOperation[]): Json {
  const doc = structuredClone(resource);
  if (!Array.isArray(operations) || !operations.length) throw new ScimError(400, 'Operations are required', 'invalidSyntax');
  if (operations.length > 1000) throw new ScimError(400, 'Too many operations', 'tooMany');
  for (const o of operations) {
    const op = String(o?.op ?? '').toLowerCase();
    if (op !== 'add' && op !== 'replace' && op !== 'remove') throw new ScimError(400, `Unknown PATCH operation "${o?.op}"`, 'invalidSyntax');
    if (o.path !== undefined && typeof o.path !== 'string') throw new ScimError(400, 'path must be a string', 'invalidPath');
    applyOne(doc, op, o.path, o.value);
  }
  return doc;
}

// ------------------------------------------------------------------ projection

const ALWAYS = new Set(['id', 'schemas']);

const topLevel = (attr: string) => {
  const { urn, rest } = splitUrn(attr.trim());
  return (urn && !rest ? urn : rest.split('.')[0]!).toLowerCase();
};

/** Applies `attributes` / `excludedAttributes` (top-level granularity). */
export function project(resource: Json, attributes?: string, excluded?: string): Json {
  const list = (s?: string) => (s ? s.split(',').map(topLevel).filter(Boolean) : []);
  const include = list(attributes);
  const exclude = new Set(list(excluded));
  const out: Json = {};
  for (const [k, v] of Object.entries(resource)) {
    const lower = k.toLowerCase();
    if (ALWAYS.has(lower)) out[k] = v;
    else if (include.length ? include.includes(lower) : !exclude.has(lower)) out[k] = v;
  }
  return out;
}

export const toBool = (v: unknown): boolean | undefined => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && /^(true|false)$/i.test(v.trim())) return v.trim().toLowerCase() === 'true';
  return undefined;
};
