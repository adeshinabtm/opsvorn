// @ts-check
'use strict';

// Expressions and values of the live debugger (debugger.js). Opsvorn sends expressions as syntax trees,
// which are interpreted here. Nothing of the application runs meanwhile: getters, proxies, toString()
// and toJSON() are never called, and fields with secret-looking names stay hidden.

const { types } = require('util');

const REDACTED = Symbol('redacted');
const MAX_TEXT = 500;
const MAX_MESSAGE_VALUE = 200;
const MAX_DEPTH = 3;
const MAX_FIELDS = 60;
const MAX_ITEMS = 50;
const MAX_VALUES = 1500;
const MAX_MS = 10;

// Names count without case, "-" and "_". The first list matches anywhere in a name but leaves numbers
// alone (promptTokens: 1200), the second matches whole names.
const SECRET_PARTS = /password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|authorization|credential|cookie|creditcard|cardnumber|connectionstring|jwt/;
const SECRET_NAMES = new Set(['pwd', 'pass', 'auth', 'session', 'sessionid', 'csrf', 'xsrf', 'cvv', 'cvc', 'ssn', 'pin', 'iban']);
const URL_LOGIN = /([a-z][\w+.-]*:\/\/[^/\s:@'"]*):[^/\s@'"]+@/gi;
const CREDENTIALS = /\b(Bearer|Basic) +[\w+/=.~-]{8,}/gi;

const mapEntries = Map.prototype.entries;
const mapGet = Map.prototype.get;
const mapHas = Map.prototype.has;
const mapSize = /** @type {() => number} */ (Object.getOwnPropertyDescriptor(Map.prototype, 'size')?.get);
const setValues = Set.prototype.values;
const setHas = Set.prototype.has;
const setSize = /** @type {() => number} */ (Object.getOwnPropertyDescriptor(Set.prototype, 'size')?.get);
const toIso = Date.prototype.toISOString;
const regexpSource = /** @type {() => string} */ (Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')?.get);
const typedLength = /** @type {() => number} */ (Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get);

class ProbeError extends Error {}

/** Whether a field or variable of this name is hidden. @param {string} name @param {unknown} value @param {Set<string>} extra */
function isSecret(name, value, extra) {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (SECRET_NAMES.has(n) || extra.has(n)) return true;
  return value !== null && value !== undefined && typeof value !== 'number' && typeof value !== 'boolean' && SECRET_PARTS.test(n);
}

/** @param {unknown} v @returns {v is object} */
function isObject(v) {
  return v !== null && (typeof v === 'object' || typeof v === 'function');
}

/** The descriptor of a property, own or inherited, without running anything. @param {object} o @param {PropertyKey} key */
function lookup(o, key) {
  /** @type {any} */
  let at = o;
  for (let i = 0; at && i < 20; i++) {
    if (types.isProxy(at)) throw new ProbeError('a Proxy can’t be read');
    const d = Object.getOwnPropertyDescriptor(at, key);
    if (d) return d;
    at = Object.getPrototypeOf(at);
  }
  return undefined;
}

/** @param {unknown} v @param {string} name @param {Set<string>} extra @returns {unknown} */
function field(v, name, extra) {
  if (v === null || v === undefined) return null;
  if (v === REDACTED) return REDACTED;
  if (!isObject(v)) return null;
  const d = lookup(v, name);
  /** @type {unknown} */
  let value;
  if (d) {
    if (!('value' in d)) throw new ProbeError(`“${name}” is a getter, which the debugger doesn’t run`);
    value = d.value;
  } else if (types.isMap(v) && mapHas.call(v, name)) value = mapGet.call(v, name);
  else return null;
  return isSecret(name, value, extra) ? REDACTED : value;
}

/** @param {unknown} v @param {unknown} index @param {Set<string>} extra */
function element(v, index, extra) {
  if (v === null || v === undefined || index === null || index === undefined) return null;
  if (typeof index === 'string') return field(v, index, extra);
  if (typeof v === 'string' && typeof index === 'number') return v.at(index) ?? null;
  if (!isObject(v)) return null;
  if (types.isMap(v)) return mapGet.call(v, index);
  if (typeof index !== 'number') return null;
  const n = index < 0 ? length(v) + index : index;
  const x = field(v, String(n), extra);
  const before = Array.isArray(v) && n > 0 ? nameInPair(Object.getOwnPropertyDescriptor(v, n - 1)) : '';
  return before && isSecret(before, x, extra) ? REDACTED : x;
}

/** The name that the first in ['cookie', 'sid=…'] or in rawHeaders gives to the value after it. @param {PropertyDescriptor | undefined} d */
function nameInPair(d) {
  return typeof d?.value === 'string' && d.value.length <= 100 ? d.value : '';
}

/** @param {unknown} v */
function length(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'string') return v.length;
  if (!isObject(v) || typeof v === 'function') throw new ProbeError(`${kind(v)} has no length`);
  if (types.isProxy(v)) throw new ProbeError('a Proxy can’t be read');
  if (Array.isArray(v)) return v.length;
  if (types.isMap(v)) return mapSize.call(v);
  if (types.isSet(v)) return setSize.call(v);
  if (types.isTypedArray(v)) return typedLength.call(v);
  return Object.keys(v).length;
}

/** @param {unknown} v */
function kind(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'a list';
  return typeof v === 'object' ? 'an object' : `a ${typeof v}`;
}

/** @param {unknown} a @param {unknown} b */
function equal(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (typeof a === 'bigint' || typeof b === 'bigint') return typeof a !== 'object' && typeof b !== 'object' && /** @type {any} */ (a) == b; // eslint-disable-line eqeqeq
  return a === b;
}

/** @param {unknown} a @param {unknown} b */
function contains(a, b) {
  if (a === null || a === undefined) return false;
  if (typeof a === 'string') return typeof b === 'string' && a.includes(b);
  if (!isObject(a)) throw new ProbeError(`contains() can’t search ${kind(a)}`);
  if (types.isProxy(a)) throw new ProbeError('a Proxy can’t be read');
  if (types.isSet(a)) return setHas.call(a, b);
  if (types.isMap(a)) return mapHas.call(a, b);
  if (Array.isArray(a)) {
    for (let i = 0; i < Math.min(a.length, 10_000); i++) {
      const d = Object.getOwnPropertyDescriptor(a, i);
      if (d && 'value' in d && equal(d.value, b)) return true;
    }
    return false;
  }
  return typeof b === 'string' && Object.getOwnPropertyDescriptor(a, b) !== undefined;
}

/** @param {unknown} v @param {string} op */
function number(v, op) {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (types.isDate(v)) return Date.prototype.getTime.call(v);
  throw new ProbeError(`“${op}” needs numbers, not ${kind(v)}`);
}

/**
 * @param {any} ast
 * @param {(name: string) => unknown} read throws ProbeError when there is no such variable
 * @param {Set<string>} extra more names to hide
 * @returns {unknown}
 */
function evaluate(ast, read, extra) {
  const op = ast[0];
  if (op === 'lit') return ast[1];
  if (op === 'var') {
    const value = read(ast[1]);
    return isSecret(ast[1], value, extra) ? REDACTED : value;
  }
  const a = evaluate(ast[1], read, extra);
  if (op === 'get') return field(a, ast[2], extra);
  if (a === REDACTED) throw new ProbeError('a hidden value can’t be used in a calculation or condition');
  if (op === '!') return !a;
  if (op === '&&' && !a) return false;
  if (op === '||' && a) return true;
  if (op === 'len') return length(a);
  if (op === 'neg') return a === null || a === undefined ? null : -number(a, '-');
  const b = evaluate(ast[2], read, extra);
  if (b === REDACTED) throw new ProbeError('a hidden value can’t be used in a calculation or condition');
  switch (op) {
    case '&&':
    case '||':
      return !!b;
    case 'at':
      return element(a, b, extra);
    case 'contains':
      return contains(a, b);
    case 'startsWith':
      return typeof a === 'string' && typeof b === 'string' && a.startsWith(b);
    case 'endsWith':
      return typeof a === 'string' && typeof b === 'string' && a.endsWith(b);
    case '==':
      return equal(a, b);
    case '!=':
      return !equal(a, b);
  }
  const none = a === null || a === undefined || b === null || b === undefined;
  if (op === '<' || op === '<=' || op === '>' || op === '>=') {
    if (none) return false;
    const text = typeof a === 'string' && typeof b === 'string';
    const x = text ? a : number(a, op);
    const y = text ? b : number(b, op);
    return op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
  }
  if (none) return null;
  if (op === '+' && typeof a === 'string' && typeof b === 'string') return a + b;
  const x = number(a, op);
  const y = number(b, op);
  if (op === '+') return x + y;
  if (op === '-') return x - y;
  if (op === '*') return x * y;
  if (op === '/') return y === 0 ? null : x / y;
  if (op === '%') return y === 0 ? null : x % y;
  throw new ProbeError(`this version of the SDK doesn’t know “${op}”`);
}

/** Names of the variables an expression reads. @param {any} ast @param {Set<string>} [out] */
function variables(ast, out = new Set()) {
  if (ast[0] === 'var') out.add(ast[1]);
  else if (ast[0] !== 'lit') for (const part of ast.slice(1)) if (Array.isArray(part)) variables(part, out);
  return out;
}

/** The class of an object, without calling anything of it. @param {object} o */
function className(o) {
  const proto = Object.getPrototypeOf(o);
  if (!proto) return 'Object';
  const c = lookup(proto, 'constructor')?.value;
  if (typeof c !== 'function' || types.isProxy(c)) return 'Object';
  const name = Object.getOwnPropertyDescriptor(c, 'name')?.value;
  return typeof name === 'string' && name ? name.slice(0, 80) : 'Object';
}

/** @param {string} s @param {number} max */
function cut(s, max) {
  return s.length > max ? s.slice(0, max) : s;
}

/** Hides the password in `postgres://app:hunter2@db/orders` and what follows `Bearer`. @param {string} text */
function mask(text) {
  const s = text.includes('://') && text.includes('@') ? text.replace(URL_LOGIN, '$1:•••@') : text;
  return s.includes('earer ') || s.includes('asic ') ? s.replace(CREDENTIALS, '$1 •••') : s;
}

/** Copies values into a form that can be sent, within limits of depth, size and time. */
class Recorder {
  /** @param {Set<string>} extra @param {number} [depth] */
  constructor(extra, depth = MAX_DEPTH) {
    this.extra = extra;
    this.depth = depth;
    this.left = MAX_VALUES;
    this.until = performance.now() + MAX_MS;
  }

  full() {
    return this.left <= 0 || performance.now() > this.until;
  }

  /** @param {string} name @param {PropertyDescriptor} d @param {number} depth @returns {any} */
  property(name, d, depth) {
    if (!('value' in d)) return { type: 'getter', skipped: 'getter' };
    if (isSecret(name, d.value, this.extra)) return { type: typeof d.value, skipped: 'redacted' };
    return this.value(d.value, depth);
  }

  /** @param {unknown} v @param {number} [depth] @returns {any} */
  value(v, depth = this.depth) {
    this.left--;
    switch (typeof v) {
      case 'string':
        return v.length > MAX_TEXT ? { type: 'string', value: mask(cut(v, MAX_TEXT)), size: v.length } : { type: 'string', value: mask(v) };
      case 'number':
      case 'boolean':
      case 'undefined':
      case 'bigint':
        return { type: typeof v, value: Object.is(v, -0) ? '-0' : String(v) };
      case 'symbol':
        return { type: 'symbol', value: cut(v.description ?? '', MAX_TEXT) };
    }
    if (v === null) return { type: 'null', value: 'null' };
    const o = /** @type {object} */ (v);
    if (types.isProxy(o)) return { type: 'Proxy', skipped: 'proxy' };
    if (typeof o === 'function') {
      const name = Object.getOwnPropertyDescriptor(o, 'name')?.value;
      return { type: 'function', value: typeof name === 'string' ? cut(name, 100) : '' };
    }
    try {
      return this.object(o, depth);
    } catch {
      return { type: 'Object', skipped: 'error' };
    }
  }

  /** @param {any} o @param {number} depth @returns {any} */
  object(o, depth) {
    const type = className(o);
    if (types.isDate(o)) return { type, value: Number.isNaN(Date.prototype.getTime.call(o)) ? 'Invalid Date' : toIso.call(o) };
    if (types.isRegExp(o)) return { type, value: `/${cut(regexpSource.call(o), MAX_TEXT)}/` };
    if (types.isStringObject(o)) return this.value(String.prototype.valueOf.call(o));
    if (types.isNumberObject(o)) return this.value(Number.prototype.valueOf.call(o));
    if (types.isBooleanObject(o)) return this.value(Boolean.prototype.valueOf.call(o));
    const size = Array.isArray(o) ? o.length : types.isMap(o) ? mapSize.call(o) : types.isSet(o) ? setSize.call(o) : types.isTypedArray(o) ? typedLength.call(o) : undefined;
    if (depth <= 0) return { type, skipped: 'depth', ...(size === undefined ? {} : { size }) };
    if (this.full()) return { type, skipped: 'limit', ...(size === undefined ? {} : { size }) };
    if (types.isTypedArray(o)) {
      const items = [];
      for (let i = 0; i < Math.min(size ?? 0, MAX_ITEMS); i++) items.push({ type: typeof o[i], value: String(o[i]) });
      return { type, size, items };
    }
    if (Array.isArray(o)) {
      const items = [];
      let before = '';
      for (let i = 0; i < Math.min(o.length, MAX_ITEMS) && !this.full(); i++) {
        const d = Object.getOwnPropertyDescriptor(o, i);
        items.push(d ? this.property(before, d, depth - 1) : { type: 'undefined', value: 'undefined' });
        before = nameInPair(d);
      }
      return { type, size, items };
    }
    if (types.isSet(o)) {
      const items = [];
      for (const x of setValues.call(o)) {
        if (items.length >= MAX_ITEMS || this.full()) break;
        items.push(this.value(x, depth - 1));
      }
      return { type, size, items };
    }
    if (types.isMap(o)) {
      const entries = [];
      for (const [k, x] of mapEntries.call(o)) {
        if (entries.length >= MAX_ITEMS || this.full()) break;
        const secret = typeof k === 'string' && isSecret(k, x, this.extra);
        entries.push([this.value(k, 0), secret ? { type: typeof x, skipped: 'redacted' } : this.value(x, depth - 1)]);
      }
      return { type, size, entries };
    }
    /** @type {Record<string, any>} */
    const fields = {};
    if (types.isNativeError(o)) {
      const message = Object.getOwnPropertyDescriptor(o, 'message')?.value;
      if (typeof message === 'string') fields.message = this.value(message, 0);
    }
    const names = Reflect.ownKeys(o).filter((k) => typeof k === 'string');
    let count = Object.keys(fields).length;
    for (const name of /** @type {string[]} */ (names)) {
      if (name in fields || (name === 'stack' && types.isNativeError(o))) continue;
      if (count >= MAX_FIELDS || this.full()) break;
      const d = Object.getOwnPropertyDescriptor(o, name);
      if (!d) continue;
      fields[cut(name, 100)] = this.property(name, d, depth - 1);
      count++;
    }
    return names.length > count ? { type, fields, size: names.length } : { type, fields };
  }
}

/** A recorded value in one line: `{id: 7, items: Array(2)}`. @param {any} v @param {number} [depth] @returns {string} */
function short(v, depth = 1) {
  if (v.skipped) return v.skipped === 'redacted' ? '•••' : v.type;
  if (v.value !== undefined) return v.type === 'string' ? JSON.stringify(v.value.length > 60 ? `${v.value.slice(0, 60)}…` : v.value) : v.value || v.type;
  if (v.items) return depth > 0 && v.size <= 4 ? `[${v.items.map((/** @type {any} */ x) => short(x, depth - 1)).join(', ')}]` : `${v.type}(${v.size})`;
  if (v.entries) return `${v.type}(${v.size})`;
  const names = Object.keys(v.fields);
  if (!names.length) return `${v.type} {}`;
  if (depth <= 0) return `${v.type} {…}`;
  const shown = names.slice(0, 4).map((n) => `${n}: ${short(v.fields[n], depth - 1)}`);
  return `${v.type === 'Object' ? '' : `${v.type} `}{${shown.join(', ')}${names.length > 4 ? ', …' : ''}}`;
}

/** A value inside a message. @param {unknown} v @param {Set<string>} extra */
function display(v, extra) {
  if (v === REDACTED) return '•••';
  if (typeof v === 'string') return v.length > MAX_MESSAGE_VALUE ? `${mask(v.slice(0, MAX_MESSAGE_VALUE))}…` : mask(v);
  return short(new Recorder(extra, 2).value(v ?? null));
}

module.exports = { ProbeError, Recorder, evaluate, variables, display, isSecret, REDACTED };
