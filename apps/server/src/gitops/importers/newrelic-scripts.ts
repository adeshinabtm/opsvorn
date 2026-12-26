import { Untranslatable } from './promparse';

type Json = Record<string, unknown>;

/**
 * Reads the scripts of New Relic's scripted monitors without running them: the requests and page
 * actions they make one after the other, with values that are written in the script.
 */

/** What a name or an expression of a script stands for. */
type Value =
  | { is: 'fixed'; value: unknown }
  /** Part of the answer to a request. */
  | { is: 'answer'; request: number; part: 'whole' | 'status' | 'body' | 'json' | 'headers' | 'header'; path: string; name?: string }
  | { is: 'element'; locator: Json }
  /** Something read from the page. */
  | { is: 'page'; what: 'text' | 'title' | 'url' | 'attribute' | 'shown'; locator?: Json; attribute?: string }
  /** The error of a callback, which is empty when all is well. */
  | { is: 'error' };

interface Token {
  kind: 'name' | 'text' | 'template' | 'number' | 'sign' | 'pattern';
  text: string;
}

export interface ScriptRequest {
  method: string;
  url: string;
  query: Json;
  headers: Json;
  body?: string;
  form?: Json;
  auth?: Json;
  followRedirects?: boolean;
  ignoreTls?: boolean;
  timeoutMs?: number;
  checks: Json[];
  extract: Json[];
}

export interface ScriptResult {
  requests: ScriptRequest[];
  steps: Json[];
  /** Secure credentials and other values that New Relic adds when the script runs. */
  secrets: string[];
  /** Checks and actions on pages that can't be converted. */
  left: { checks: number; actions: number };
}

const BLANK = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/y;
const KINDS: Array<[Token['kind'], RegExp]> = [
  ['name', /[A-Za-z_$][\w$]*/y],
  ['number', /(?:\d[\d_]*(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/iy],
  ['text', /'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*"/y],
  ['template', /`(?:[^`\\]|\\[\s\S])*`/y],
  ['sign', /===|!==|=>|==|!=|>=|<=|&&|\|\||\.\.\.|\+=|\?\.|\?\?|[{}()[\];,.<>+\-*/%=!?:&|^~@#\\]/y],
];
const PATTERN = /\/(?![*/])(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;

function tokens(source: string): Token[] {
  const out: Token[] = [];
  const match = (re: RegExp, at: number) => {
    re.lastIndex = at;
    return re.exec(source)?.[0];
  };
  for (let i = 0; i < source.length; ) {
    const blank = match(BLANK, i);
    if (blank) {
      i += blank.length;
      continue;
    }
    const last = out.at(-1);
    // A slash starts a pattern unless something is there to divide.
    const pattern = source[i] === '/' && (!last || (last.kind === 'sign' && !/^[)\]}]$/.test(last.text)) || last.text === 'return') ? match(PATTERN, i) : undefined;
    if (pattern) {
      out.push({ kind: 'pattern', text: pattern });
      i += pattern.length;
      continue;
    }
    const found = KINDS.map(([kind, re]) => ({ kind, text: match(re, i) })).find((x) => x.text);
    if (!found?.text) throw new Untranslatable("its script can't be read");
    out.push(found as Token);
    i += found.text.length;
  }
  return out;
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
const unescaped = (s: string) =>
  s.replace(/\\(?:u\{([0-9a-f]{1,5})\}|u([0-9a-f]{4})|x([0-9a-f]{2})|(\r?\n)|([\s\S]))/gi, (_, a, b, c, line, other) => {
    const code = a ?? b ?? c;
    return code ? String.fromCodePoint(parseInt(code, 16)) : line ? '' : (ESCAPES[other] ?? other);
  });

const LIBRARIES: Record<string, string> = { request: 'request', 'postman-request': 'request', 'request-promise': 'got', 'request-promise-native': 'got', got: 'got', axios: 'axios', 'node-fetch': 'fetch' };
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'del', 'head', 'options']);
const COMPARE: Record<string, string> = { '==': 'eq', '===': 'eq', '!=': 'neq', '!==': 'neq', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte' };
const FLIPPED: Record<string, string> = { gt: 'lt', gte: 'lte', lt: 'gt', lte: 'gte' };
const NEGATED: Record<string, string> = { eq: 'neq', neq: 'eq', gt: 'lte', gte: 'lt', lt: 'gte', lte: 'gt', contains: 'not_contains', not_contains: 'contains' };
const SAME = new Set(['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual']);
const OTHER = new Set(['notEqual', 'notStrictEqual', 'notDeepEqual', 'notDeepStrictEqual']);
/** Marks text that the script encodes for basic authentication. */
const ENCODED = '\u0000';
/** Stands for `process.env.X`, of which a script usually has a value of its own as well. */
const SETTING = /\u0001/;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const fixed = (value: unknown): Value => ({ is: 'fixed', value });
/** A selector for our browser tests from one of Selenium's `By` functions. */
const BY: Record<string, (v: string) => Json> = {
  id: (v) => ({ selector: `[id="${v}"]` }),
  name: (v) => ({ selector: `[name="${v}"]` }),
  css: (v) => ({ selector: v }),
  className: (v) => ({ selector: `.${v.trim().split(/\s+/).join('.')}` }),
  tagName: (v) => ({ selector: v }),
  xpath: (v) => ({ locator: { xpath: v } }),
  linkText: (v) => ({ locator: { role: 'link', name: v, exact: true } }),
  partialLinkText: (v) => ({ locator: { role: 'link', name: v } }),
};
const PAGE = new Set(['$browser', '$webDriver']);

class Script {
  private i = 0;
  private readonly t: Token[];
  private known = new Map<string, Value>();
  /** Why a name has no value that can be used. */
  private readonly unknown = new Map<string, string>();
  /** What parameters are when a call leaves them out: by their names and place. */
  private readonly usual = new WeakMap<string[], Map<number, Value | null>>();
  private readonly functions = new Map<string, { names: string[]; from: number; to: number; read?: boolean }>();
  private depth = 0;
  private loop = false;
  private readonly libraries = new Map<string, string>([['$http', 'request'], ['fetch', 'fetch']]);
  /** The value that the next `.then(value => …)` receives. */
  private last: Value | null = null;
  readonly requests: ScriptRequest[] = [];
  readonly steps: Json[] = [];
  readonly secrets = new Set<string>();
  readonly left = { checks: 0, actions: 0 };

  constructor(source: string) {
    this.t = tokens(source);
  }

  private at(...texts: string[]): boolean {
    return texts.every((text, n) => this.t[this.i + n]?.kind !== 'text' && this.t[this.i + n]?.text === text);
  }

  private take(text: string): boolean {
    const here = this.at(text);
    if (here) this.i++;
    return here;
  }

  private expect(text: string): void {
    if (!this.take(text)) throw new Untranslatable("its script can't be read");
  }

  /** The position after the bracket that closes the one before `from`. */
  private closing(from: number): number {
    let depth = 1;
    let i = from;
    for (; i < this.t.length && depth; i++) {
      const { kind, text } = this.t[i]!;
      if (kind === 'sign') depth += /^[([{]$/.test(text) ? 1 : /^[)\]}]$/.test(text) ? -1 : 0;
    }
    return i;
  }

  /** Tries something, and goes back to where it was when the script does it in another way. */
  private attempt<T>(read: () => T | null): T | null {
    const start = this.i;
    try {
      const found = read();
      if (found === null) this.i = start;
      return found;
    } catch (err) {
      if (!(err instanceof Untranslatable)) throw err;
      this.i = start;
      return null;
    }
  }

  read(): ScriptResult {
    // Functions can be used before they are written.
    for (this.i = 0; this.i < this.t.length; this.i++) if (this.at('function') && this.t[this.i + 1]?.kind === 'name') this.declared();
    this.i = 0;
    this.statements(this.t.length);
    for (const f of this.functions.values()) if (!f.read && this.t.slice(f.from, f.to).some((x) => x.text === 'assert' || PAGE.has(x.text) || this.libraries.has(x.text))) this.left.actions++;
    return { requests: this.requests, steps: this.steps, secrets: [...this.secrets], left: this.left };
  }

  /** Reads the statements up to a position. */
  private statements(end: number): void {
    while (this.i < end) {
      const { kind, text } = this.t[this.i]!;
      if (kind === 'name' && this.t[this.i - 1]?.text !== '.') {
        if (text === 'for' || text === 'while') this.loop = true;
        if (text === 'function' && this.t[this.i + 1]?.kind === 'name' && this.declared()) continue;
        if (this.assignment() || this.check() || this.guard() || this.action() || this.call()) continue;
        if (this.request() !== null) continue;
      } else if (text === '.' && this.at('.', 'then', '(')) {
        this.i += 3;
        const names = this.attempt(() => this.parameters());
        if (names?.[0] && this.last) this.known.set(names[0], this.last);
        const named = names ? undefined : this.functions.get(this.t[this.i]?.text ?? '');
        if (named) {
          this.i++;
          this.inside(named, this.last ? [this.last] : []);
        }
        continue;
      }
      this.i++;
    }
  }

  /** `function login(name) {…}` at its first word: remembers it and skips it. */
  private declared(): boolean {
    const start = this.i;
    const name = this.t[this.i + 1]!.text;
    const names = this.attempt(() => this.parameters());
    if (!names || !this.take('{')) {
      this.i = start;
      return false;
    }
    const from = this.i;
    this.i = this.closing(from);
    if (this.functions.get(name)?.from !== from) this.functions.set(name, { names, from, to: this.i - 1 });
    return true;
  }

  /** `login('a')`: reads the function with its values. */
  private call(): boolean {
    const known = this.t[this.i + 1]?.text === '(' ? this.functions.get(this.t[this.i]!.text) : undefined;
    if (!known) return false;
    this.i += 2;
    const end = this.closing(this.i);
    const values: Array<Value | null> = [];
    while (this.i < end - 1) {
      const v = this.attempt(() => this.value());
      values.push(v);
      if (!v) while (this.i < end - 1 && !this.at(',')) this.i = /^[([{]$/.test(this.t[this.i]!.text) ? this.closing(this.i + 1) : this.i + 1;
      this.take(',');
    }
    this.i = end;
    this.inside(known, values);
    return true;
  }

  private inside(f: { names: string[]; from: number; to: number; read?: boolean }, values: Array<Value | null>): void {
    if (this.depth > 5 || this.requests.length > 100 || this.steps.length > 300) throw new Untranslatable('its script calls its functions again and again');
    const back = this.i;
    const outer = new Map(this.known);
    f.names.forEach((name, n) => {
      const v = n < values.length ? values[n] : this.usual.get(f.names)?.get(n);
      if (v) this.known.set(name, v);
      else this.known.delete(name);
    });
    f.read = true;
    this.depth++;
    this.i = f.from;
    this.statements(f.to);
    this.depth--;
    this.i = back;
    // Names of the function end with it, while what it set of the script stays.
    for (const name of f.names) {
      const before = outer.get(name);
      if (before) this.known.set(name, before);
      else this.known.delete(name);
    }
  }

  /** `const answer = await got(…)`, `var token = body.token`, `const { body } = …`. */
  private assignment(): boolean {
    const start = this.i;
    if (this.at('const') || this.at('let') || this.at('var')) this.i++;
    const names: Array<{ of: string; name: string }> = [];
    if (this.i > start && this.take('{')) {
      while (!this.take('}')) {
        const of = this.t[this.i++]?.text ?? '';
        const name = this.take(':') ? (this.t[this.i++]?.text ?? '') : of;
        names.push({ of, name });
        if (this.take('=')) this.attempt(() => this.value());
        if (!this.take(',') && !this.at('}')) {
          this.i = start;
          return false;
        }
      }
    } else if (this.t[this.i]?.kind === 'name') names.push({ of: '', name: this.t[this.i++]!.text });
    if (names.length === 1 && this.i === start + 1 && this.changed(names[0]!.name)) return true;
    if (!names.length || !this.take('=')) {
      this.i = start;
      return false;
    }
    const from = this.i;
    if (names.length === 1 && !names[0]!.of) {
      const parameters = this.attempt(() => this.parameters());
      if (parameters && this.take('{')) {
        const body = this.i;
        this.i = this.closing(body);
        this.functions.set(names[0]!.name, { names: parameters, from: body, to: this.i - 1 });
        return true;
      }
      this.i = from;
    }
    this.take('await');
    for (const { name } of names) this.known.delete(name);
    if (this.at('require', '(')) {
      const library = LIBRARIES[this.t[this.i + 2]?.text.slice(1, -1) ?? ''];
      for (const { of, name } of names) if (library && !of) this.libraries.set(name, library);
      this.i = this.closing(this.i + 2);
      return true;
    }
    const made = this.request();
    let value: Value | null = null;
    if (made !== null) value = { is: 'answer', request: made, part: 'whole', path: '' };
    else if (this.action() || this.call()) value = this.last;
    else {
      const start = this.i;
      try {
        value = this.value();
        // `a || b` and `a ? b : c` depend on more than their first part.
        if (this.at('?') || this.at('||') || this.at('.') || this.at('-') || this.at('*') || this.at('/')) throw new Untranslatable(`its script works out \`${names[0]!.name}\` with code`);
      } catch (err) {
        if (!(err instanceof Untranslatable)) throw err;
        for (const { name } of names) this.unknown.set(name, err.message);
        value = null;
        this.i = start;
      }
    }
    if (!value) return true;
    for (const { of, name } of names) {
      const part = of ? this.attempt(() => this.piece(value, of)) : value;
      if (part) this.known.set(name, part.is === 'answer' ? { ...part, name } : part);
    }
    return true;
  }

  /** `body += '…'` and `headers.token = …` after a name. */
  private changed(name: string): boolean {
    const start = this.i;
    const known = this.known.get(name);
    const keys: string[] = [];
    while (known && ((this.at('.') && this.t[this.i + 1]?.kind === 'name') || (this.at('[') && this.t[this.i + 1]?.kind === 'text' && this.t[this.i + 2]?.text === ']'))) {
      const bracket = this.at('[');
      const { text } = this.t[this.i + 1]!;
      keys.push(bracket ? unescaped(text.slice(1, -1)) : text);
      this.i += bracket ? 3 : 2;
    }
    const adds = this.at('+=');
    if (!known || known.is !== 'fixed' || !(adds || (keys.length && this.at('=')))) {
      this.i = start;
      return false;
    }
    this.i++;
    const copy = structuredClone(known.value);
    let place: unknown = copy;
    for (const key of keys.slice(0, -1)) place = isObject(place) ? place[key] : undefined;
    const last = keys.at(-1);
    const value = this.attempt(() => this.value());
    const from = last === undefined ? copy : isObject(place) ? place[last] : undefined;
    const now = value && this.attempt(() => (adds ? fixed(this.text(fixed(from)) + this.text(value)) : fixed(this.plain(value))));
    if (!now || now.is !== 'fixed' || (last !== undefined && !isObject(place))) {
      this.known.delete(name);
      this.unknown.set(name, `its script works out \`${name}\` with code`);
    } else if (last === undefined) this.known.set(name, now);
    else {
      (place as Json)[last] = now.value;
      this.known.set(name, fixed(copy));
    }
    return true;
  }

  /** The names in `function (a, b) {` or `(a, b) => {`, or null when no function starts here. */
  private parameters(): string[] | null {
    this.take('async');
    const named = this.take('function');
    if (named && this.t[this.i]?.kind === 'name') this.i++;
    const names: string[] = [];
    const usual = new Map<number, Value | null>();
    if (this.take('(')) {
      while (!this.take(')')) {
        const { kind, text } = this.t[this.i++] ?? { kind: 'sign', text: '' };
        if (kind !== 'name') return null;
        names.push(text);
        if (this.take('=')) usual.set(names.length - 1, this.attempt(() => this.value()));
        if (!this.take(',') && !this.at(')')) return null;
      }
      this.usual.set(names, usual);
    } else if (!named && this.t[this.i]?.kind === 'name') names.push(this.t[this.i++]!.text);
    else return null;
    return named || this.take('=>') ? names : null;
  }

  // ---------------------------------------------------------------- values

  /** `$env.X || 'a'` is 'a', `answer && answer.data` is the data, and `answer.data || {}` too. */
  private value(): Value {
    let found = this.sum();
    while (this.at('&&') || this.at('||') || this.at('??')) {
      const and = this.at('&&');
      const setting = !and && found.is === 'fixed' && (found.value === null || found.value === '' || SETTING.test(String(found.value)));
      this.i++;
      const other = this.attempt(() => this.sum());
      if (!other && (and || setting)) throw new Untranslatable('its script works out values with code');
      if (other && (and || setting)) found = other;
      else if (!other) while (this.i < this.t.length && !/^[,;)}\]]$/.test(this.t[this.i]!.text)) this.i = /^[([{]$/.test(this.t[this.i]!.text) ? this.closing(this.i + 1) : this.i + 1;
    }
    if (found.is === 'fixed' && typeof found.value === 'string' && SETTING.test(found.value)) throw new Untranslatable('its script reads a setting of the place where it runs');
    return found;
  }

  private sum(): Value {
    let left = this.operand();
    while (this.take('+')) {
      const right = this.operand();
      const numbers = [left, right].every((v) => v.is === 'fixed' && typeof v.value === 'number');
      left = fixed(numbers ? Number((left as { value: number }).value) + Number((right as { value: number }).value) : this.text(left) + this.text(right));
    }
    return left;
  }

  private operand(): Value {
    const token = this.t[this.i++];
    if (!token) throw new Untranslatable("its script can't be read");
    const { kind, text } = token;
    if (kind === 'text') return this.pieces(fixed(unescaped(text.slice(1, -1))));
    if (kind === 'template') return fixed(this.filled(text.slice(1, -1)));
    if (kind === 'number') return fixed(Number(text.replace(/_/g, '')));
    if (text === '-' && this.t[this.i]?.kind === 'number') return fixed(-Number(this.t[this.i++]!.text));
    if (text === '{') return fixed(this.object());
    if (text === '[') {
      const items: unknown[] = [];
      while (!this.take(']')) {
        items.push(this.plain(this.value()));
        if (!this.take(',') && !this.at(']')) throw new Untranslatable("its script can't be read");
      }
      return fixed(items);
    }
    if (text === '(') {
      const inner = this.value();
      this.expect(')');
      return this.pieces(inner);
    }
    if (kind !== 'name') throw new Untranslatable('its script works out values with code');
    if (text === 'true' || text === 'false') return fixed(text === 'true');
    if (text === 'null' || text === 'undefined') return fixed(null);
    if (text === 'JSON' && this.at('.')) return this.json();
    if (text === '$secure' && this.take('.')) return this.secret();
    if ((text === 'process' && this.at('.', 'env', '.')) || (text === '$env' && this.at('.'))) {
      this.i += text === 'process' ? 4 : 2;
      return fixed('\u0001');
    }
    // `typeof body === 'string' ? JSON.parse(body) : body`
    if (text === 'typeof') {
      this.i++;
      while (this.at('.')) this.i += 2;
      const is = /^===?$/.test(this.t[this.i]?.text ?? '') && /^['"](?:string|object)['"]$/.test(this.t[this.i + 1]?.text ?? '') && this.t[this.i + 2]?.text === '?';
      if (!is) throw new Untranslatable('its script works out values with code');
      const text = this.t[this.i + 1]!.text.slice(1, -1) === 'string';
      this.i += 3;
      const yes = this.value();
      this.expect(':');
      const no = this.value();
      return text ? yes : no;
    }
    if (/^(?:encodeURIComponent|encodeURI|String)$/.test(text) && this.take('(')) {
      const inner = this.value();
      this.expect(')');
      const plain = this.text(inner);
      return fixed(text === 'String' || plain.includes('{{') ? plain : text === 'encodeURI' ? encodeURI(plain) : encodeURIComponent(plain));
    }
    if (text === 'btoa' && this.take('(')) return this.encoded();
    if ((text === 'Buffer' && (this.at('.', 'from', '(') || this.at('('))) || (text === 'new' && this.at('Buffer', '('))) {
      this.i += text === 'new' ? 2 : this.at('(') ? 1 : 3;
      const inner = this.encoded();
      if (!this.at('.', 'toString', '(')) throw new Untranslatable('its script works out values with code');
      this.i = this.closing(this.i + 3);
      return inner;
    }
    if (text === 'By' || /^\$(?:driver|selenium|browser)$/.test(text)) {
      this.i--;
      const locator = this.locator();
      if (locator) return { is: 'element', locator };
      throw new Untranslatable('its script finds its elements with code');
    }
    const known = this.known.get(text);
    if (!known) throw new Untranslatable(this.unknown.get(text) ?? `its script works out \`${text}\` with code`);
    return this.pieces(known);
  }

  /** The text between brackets, marked as encoded: basic authentication shows as such in the test. */
  private encoded(): Value {
    const inner = this.text(this.value());
    if (this.take(',')) this.i++;
    this.expect(')');
    return fixed(`${ENCODED}${inner}${ENCODED}`);
  }

  private secret(): Value {
    const name = this.t[this.i++]?.text ?? '';
    if (!/^[A-Za-z_]\w{0,63}$/.test(name)) throw new Untranslatable("its script can't be read");
    this.secrets.add(name);
    return fixed(`{{${name}}}`);
  }

  private json(): Value {
    const stringify = this.at('.', 'stringify', '(');
    if (!stringify && !this.at('.', 'parse', '(')) throw new Untranslatable('its script works out values with code');
    this.i += 3;
    const inner = this.value();
    this.i = this.closing(this.i);
    if (stringify) return fixed(JSON.stringify(this.plain(inner)));
    if (inner.is === 'answer' && inner.part === 'body') return this.pieces({ ...inner, part: 'json', path: '$' });
    if (inner.is === 'answer' && inner.part === 'json') return this.pieces(inner);
    try {
      if (inner.is === 'fixed') return this.pieces(fixed(JSON.parse(String(inner.value))));
    } catch {
      // Not JSON after all.
    }
    throw new Untranslatable('its script works out values with code');
  }

  private object(): Json {
    const out: Json = {};
    while (!this.take('}')) {
      const { kind, text } = this.t[this.i++] ?? { kind: 'sign', text: '' };
      if (kind === 'sign') {
        const more = text === '...' ? this.plain(this.value()) : null;
        if (!isObject(more)) throw new Untranslatable('its script works out values with code');
        Object.assign(out, more);
      } else {
        const key = kind === 'text' ? unescaped(text.slice(1, -1)) : text;
        if (this.take(':')) out[key] = this.plain(this.value());
        else {
          const known = kind === 'name' ? this.known.get(text) : undefined;
          if (!known) throw new Untranslatable(this.unknown.get(text) ?? `its script works out \`${text}\` with code`);
          out[key] = this.plain(known);
        }
      }
      if (!this.take(',') && !this.at('}')) throw new Untranslatable("its script can't be read");
    }
    return out;
  }

  /** `text ${value}` */
  private filled(source: string): string {
    return source
      .split(/(\$\{(?:[^{}]|\{[^{}]*\})*\})/)
      .map((part, n) => {
        if (n % 2 === 0) return unescaped(part);
        const inner = new Script(part.slice(2, -1));
        for (const [name, v] of this.known) inner.known.set(name, v);
        const value = inner.value();
        if (inner.i < inner.t.length) throw new Untranslatable('its script works out values with code');
        for (const s of inner.secrets) this.secrets.add(s);
        return this.text(value);
      })
      .join('');
  }

  /** `.name`, `['name']` and `[0]` after a value, up to a function that is called on it. */
  private pieces(start: Value): Value {
    let value = start;
    for (;;) {
      if ((this.at('.') || this.at('?.')) && this.t[this.i + 1]?.kind === 'name' && this.t[this.i + 2]?.text !== '(') {
        value = this.piece(value, this.t[this.i + 1]!.text);
        this.i += 2;
      } else if (this.at('[') && this.t[this.i + 2]?.text === ']' && /^(?:text|number)$/.test(this.t[this.i + 1]!.kind)) {
        const { kind, text } = this.t[this.i + 1]!;
        value = this.piece(value, kind === 'text' ? unescaped(text.slice(1, -1)) : Number(text));
        this.i += 3;
      } else return value;
    }
  }

  private piece(value: Value, key: string | number): Value {
    if (value.is === 'fixed' && typeof value.value === 'object' && value.value !== null && Object.hasOwn(value.value, key)) return fixed((value.value as Json)[key]);
    if (value.is === 'answer') {
      const step = typeof key === 'number' ? `[${key}]` : /^\w+$/.test(key) ? `.${key}` : `['${key}']`;
      if (value.part === 'whole') {
        if (key === 'statusCode' || key === 'status') return { ...value, part: 'status' };
        if (key === 'body' || key === 'data') return { ...value, part: 'body' };
        if (key === 'headers') return { ...value, part: 'headers' };
      } else if (value.part === 'headers') return { ...value, part: 'header', path: String(key) };
      else if (value.part === 'body' && key !== 'length') return { ...value, part: 'json', path: `$${step}` };
      else if (value.part === 'json') return { ...value, path: value.path + step };
    }
    throw new Untranslatable('its script works out values with code');
  }

  /** A value for a request: what an earlier answer held becomes a variable of the test. */
  private plain(value: Value): unknown {
    if (value.is === 'fixed') return value.value;
    if (value.is !== 'answer' || !/^(?:json|header|status)$/.test(value.part)) throw new Untranslatable('its script works out values with code');
    const { extract } = this.requests[value.request]!;
    const wanted = { source: value.part, ...(value.part === 'status' ? {} : { path: value.path }) };
    const same = extract.find((e) => e.source === wanted.source && e.path === wanted.path);
    if (same) return `{{${same.name}}}`;
    const base = (value.name ?? /(\w+)\W*$/.exec(value.path)?.[1] ?? 'value').replace(/\W/g, '_').slice(0, 60);
    let name = base;
    for (let n = 2; this.requests.some((r) => r.extract.some((e) => e.name === name)); n++) name = `${base}_${n}`;
    extract.push({ name, ...wanted, ...(/token|secret|passw|key/i.test(name) ? { secure: true } : {}) });
    return `{{${name}}}`;
  }

  private text(value: Value): string {
    const plain = this.plain(value);
    if (typeof plain === 'object' && plain !== null) throw new Untranslatable('its script works out values with code');
    return String(plain);
  }

  // ---------------------------------------------------------------- requests

  /** `$http.get('https://…', {…}, function (err, response, body) {…})`: the number of the request, or null when none starts here. */
  private request(): number | null {
    const start = this.i;
    const library = this.t[start]?.kind === 'name' ? this.libraries.get(this.t[start]!.text) : undefined;
    if (!library) return null;
    this.i++;
    let method = '';
    if (this.at('[')) throw new Untranslatable('its script prepares its requests with code');
    if (this.at('.') && this.t[this.i + 2]?.text === '(') {
      method = this.t[this.i + 1]!.text;
      if (!METHODS.has(method)) throw new Untranslatable(`its script prepares its requests with \`${this.t[start]!.text}.${method}\``);
      this.i += 2;
    }
    if (!this.take('(')) {
      this.i = start;
      return null;
    }
    const end = this.closing(this.i);
    const args: unknown[] = [];
    let names: string[] | null = null;
    let callback: { names: string[]; from: number; to: number; read?: boolean } | undefined;
    while (!this.take(')')) {
      names = this.attempt(() => this.parameters());
      if (names) break;
      callback = args.length ? this.functions.get(this.t[this.i]?.text ?? '') : undefined;
      if (callback) {
        this.i = end;
        break;
      }
      args.push(this.plain(this.value()));
      if (!this.take(',') && !this.at(')')) throw new Untranslatable('its script works out values with code');
    }
    const [first, second, third] = args;
    const withData = library === 'axios' && /^(?:post|put|patch)$/.test(method);
    const o: Json = { ...(isObject(first) ? first : { url: first }), ...(isObject(withData ? third : second) ? ((withData ? third : second) as Json) : {}), ...(withData ? { data: second } : {}) };
    if (this.loop) throw new Untranslatable('its script makes requests in a loop');
    const n = this.requests.push(this.made(o, method, library)) - 1;
    const answer = (part: 'whole' | 'body'): Value => ({ is: 'answer', request: n, part, path: '' });
    this.last = answer('whole');
    if (names) {
      const [error, response, body] = names;
      if (error) this.known.set(error, { is: 'error' });
      if (response) this.known.set(response, answer('whole'));
      if (body) this.known.set(body, answer('body'));
    }
    if (callback) this.inside(callback, [{ is: 'error' }, answer('whole'), answer('body')]);
    return n;
  }

  private made(o: Json, named: string, library: string): ScriptRequest {
    const url = String(o.url ?? o.uri ?? '');
    if (!/^(?:https?:\/\/|\{\{)/i.test(url)) throw new Untranslatable('its script works out the address of a request with code');
    const headers: Json = Object.fromEntries(Object.entries(isObject(o.headers) ? o.headers : {}).filter(([, v]) => v !== null).map(([k, v]) => [k, String(v)]));
    const auth = isObject(o.auth) ? o.auth : {};
    const user = auth.user ?? auth.username ?? o.username;
    let signIn: Json | undefined = user !== undefined ? { type: 'basic', username: String(user), password: String(auth.pass ?? auth.password ?? o.password ?? '') } : auth.bearer ? { type: 'bearer', token: String(auth.bearer) } : undefined;
    for (const [key, value] of Object.entries(headers)) {
      if (!String(value).includes(ENCODED)) continue;
      const [, account, password] = new RegExp(`^Basic ${ENCODED}([^:${ENCODED}]*):([^${ENCODED}]*)${ENCODED}$`, 'i').exec(String(value)) ?? [];
      if (account === undefined) throw new Untranslatable('its script encodes a value of a request');
      signIn = { type: 'basic', username: account, password };
      delete headers[key];
    }
    const data = isObject(o.json) || Array.isArray(o.json) ? o.json : library === 'axios' ? o.data : o.body;
    const params = o.qs ?? o.params ?? o.searchParams;
    const form = o.form ?? o.formData;
    const tls = isObject(o.https) ? o.https : o;
    const seconds = isObject(o.timeout) ? o.timeout.request : o.timeout;
    const out: ScriptRequest = {
      method: (named || String(o.method ?? 'get')).toUpperCase().replace(/^DEL$/, 'DELETE'),
      url,
      query: isObject(params) ? Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) : {},
      headers,
      ...(data !== undefined && data !== null ? { body: typeof data === 'string' ? data : JSON.stringify(data) } : {}),
      ...(isObject(form) ? { form: Object.fromEntries(Object.entries(form).map(([k, v]) => [k, String(v)])) } : {}),
      ...(signIn ? { auth: signIn } : {}),
      ...(o.followRedirect === false || o.maxRedirects === 0 ? { followRedirects: false } : {}),
      ...(o.strictSSL === false || tls.rejectUnauthorized === false ? { ignoreTls: true } : {}),
      ...(typeof seconds === 'number' && seconds > 0 ? { timeoutMs: seconds } : {}),
      checks: [],
      extract: [],
    };
    if (JSON.stringify(out).includes('\\u0000')) throw new Untranslatable('its script encodes a value of a request');
    return out;
  }

  // ---------------------------------------------------------------- pages

  /** `$webDriver.get(…)`, `findElement(By.id('x'))`, `element.click()`: true when an action was read. */
  private action(): boolean {
    const { kind, text } = this.t[this.i] ?? { kind: 'sign', text: '' };
    if (kind !== 'name') return false;
    const known = this.known.get(text);
    if (known?.is === 'element' && this.at(text, '.') && this.t[this.i + 3]?.text === '(') {
      this.i++;
      return this.onElement(known.locator);
    }
    if (!PAGE.has(text) || !this.at(text, '.') || this.t[this.i + 3]?.text !== '(') return false;
    const what = this.t[this.i + 2]!.text;
    const open = this.i + 4;
    const end = this.closing(open);
    this.i = open;
    if (what === 'get' || what === 'navigate') {
      if (what === 'navigate') this.i = end + 3;
      const url = this.text(this.value());
      if (!/^(?:https?:\/\/|\{\{)/i.test(url)) throw new Untranslatable('its script works out the address of a page with code');
      this.i = what === 'get' ? end : this.closing(this.i);
      this.steps.push({ action: 'goto', value: url });
      return true;
    }
    if (what === 'findElement' || what === 'waitForAndFindElement' || what === 'waitForElement') {
      const locator = this.attempt(() => this.locator());
      this.i = end;
      if (!locator) {
        this.left.actions++;
        this.last = null;
        return true;
      }
      this.last = { is: 'element', locator };
      if (this.at('.') && this.t[this.i + 1]?.text !== 'then') return this.onElement(locator);
      this.steps.push({ action: 'wait_for', ...locator });
      return true;
    }
    if (what === 'getTitle' || what === 'getCurrentUrl') {
      this.i = end;
      this.last = { is: 'page', what: what === 'getTitle' ? 'title' : 'url' };
      return true;
    }
    if (what === 'wait') {
      const found = this.attempt(() => this.until());
      this.i = end;
      if (found) this.steps.push(found);
      else this.left.actions++;
      return true;
    }
    this.i = end;
    if (what === 'sleep') {
      this.i = open;
      const ms = this.attempt(() => this.value());
      this.i = end;
      if (ms?.is === 'fixed' && typeof ms.value === 'number') this.steps.push({ action: 'wait', value: String(Math.min(ms.value, 30_000)) });
    } else if (!/^(?:takeScreenshot|manage|getCapabilities|quit|close|addHostnamesToBlacklist|addHostnameToBlacklist|addHostnamesToWhitelist|addHostnamesToDenylist|addHostnameToDenylist|addHostnamesToAllowlist|deleteHostnamesFromBlacklist|setScriptTimeout)$/.test(what)) this.left.actions++;
    else while (this.at('.') && this.t[this.i + 1]?.kind === 'name' && this.t[this.i + 2]?.text === '(' && !/^(?:then|catch|finally)$/.test(this.t[this.i + 1]!.text)) this.i = this.closing(this.i + 3);
    return true;
  }

  /** What `.click()`, `.sendKeys('…')` or `.getText()` do to an element. */
  private onElement(locator: Json): boolean {
    this.i++;
    const what = this.t[this.i]!.text;
    this.i += 2;
    const end = this.closing(this.i);
    // The step that waits for the element isn't needed: every action waits for its element.
    const waits = this.steps.at(-1);
    if (waits?.action === 'wait_for' && JSON.stringify({ ...waits, action: 0 }) === JSON.stringify({ action: 0, ...locator })) this.steps.pop();
    this.last = { is: 'element', locator };
    if (what === 'click') this.steps.push({ action: 'click', ...locator });
    else if (what === 'sendKeys') {
      const typed: string[] = [];
      let enter = false;
      while (this.i < end - 1) {
        if (this.at('$driver', '.', 'Key', '.') || this.at('Key', '.')) {
          this.i += this.at('Key') ? 2 : 4;
          if (/^(?:ENTER|RETURN)$/.test(this.t[this.i]!.text)) enter = true;
          else this.left.actions++;
          this.i++;
        } else {
          const v = this.attempt(() => this.value());
          if (!v) {
            this.left.actions++;
            break;
          }
          typed.push(this.text(v));
        }
        this.take(',');
      }
      if (typed.length) this.steps.push({ action: 'fill', ...locator, value: typed.join('') });
      if (enter) this.steps.push({ action: 'press', ...locator, value: 'Enter' });
    } else if (what === 'getText') this.last = { is: 'page', what: 'text', locator };
    else if (what === 'isDisplayed') this.last = { is: 'page', what: 'shown', locator };
    else if (what === 'getAttribute') {
      const name = this.attempt(() => this.value());
      this.last = name?.is === 'fixed' ? { is: 'page', what: 'attribute', locator, attribute: String(name.value) } : null;
    } else if (what !== 'clear') this.left.actions++;
    this.i = end;
    return true;
  }

  /** `By.id('x')`, `$driver.By.css('x')`, `$selenium.By.xpath('x')` or a variable holding one. */
  private locator(): Json | null {
    const known = this.known.get(this.t[this.i]?.text ?? '');
    if (known?.is === 'element') {
      this.i++;
      return known.locator;
    }
    while (!this.at('By') && this.t[this.i + 1]?.text === '.') this.i += 2;
    if (!this.at('By', '.')) return null;
    const by = BY[this.t[this.i + 2]?.text ?? ''] as ((value: string) => Json) | undefined;
    this.i += 3;
    this.expect('(');
    const value = this.text(this.value());
    this.expect(')');
    return by && value ? by(value) : null;
  }

  /** `until.titleIs('x')` and the like. */
  private until(): Json | null {
    while (!this.at('until') && this.t[this.i + 1]?.text === '.') this.i += 2;
    if (!this.at('until', '.')) return null;
    const what = this.t[this.i + 2]!.text;
    this.i += 3;
    this.expect('(');
    if (/^element(?:Located|IsVisible|IsEnabled|sLocated)$/.test(what)) {
      const locator = this.locator();
      if (locator) this.last = { is: 'element', locator };
      return locator && { action: 'wait_for', ...locator };
    }
    const value = this.text(this.value());
    if (what === 'titleIs') return { action: 'assert_title', operator: 'equals', value };
    if (what === 'titleContains') return { action: 'assert_title', operator: 'contains', value };
    if (what === 'urlContains') return { action: 'assert_url', operator: 'contains', value };
    if (what === 'urlIs') return { action: 'assert_url', operator: 'equals', value };
    return null;
  }

  // ---------------------------------------------------------------- checks

  /** `assert.equal(response.statusCode, 200)`, `assert(body.includes('ok'))`: true when an assertion was read. */
  private check(): boolean {
    if (this.at('expect', '(')) {
      this.left.checks++;
      this.i += 2;
      return true;
    }
    if (!this.at('assert')) return false;
    const how = this.at('assert', '.') && this.t[this.i + 3]?.text === '(' ? this.t[this.i + 2]!.text : '';
    if (!how && !this.at('assert', '(')) return false;
    this.i += how ? 4 : 2;
    const end = this.closing(this.i);
    if (how !== 'ifError') {
      const found = this.attempt(() => (SAME.has(how) || OTHER.has(how) ? this.compared(SAME.has(how) ? 'eq' : 'neq') : !how || how === 'ok' ? this.condition() : null));
      if (found) this.keep(found);
      else this.left.checks++;
    }
    this.i = end;
    return true;
  }

  /** `if (response.statusCode !== 200) { throw … }`: true when it is a check. */
  private guard(): boolean {
    if (!this.at('if', '(')) return false;
    const start = this.i;
    this.i += 2;
    const found = this.attempt(() => this.condition());
    const closed = found && this.take(')');
    if (found && closed) {
      const block = this.take('{');
      const end = block ? this.closing(this.i) : this.t.findIndex((x, n) => n > this.i && x.text === ';') + 1 || this.t.length;
      const fails = (from: number, to: number) => this.t.slice(from, to).some((x, n, all) => x.kind === 'name' && (x.text === 'throw' || (x.text === 'assert' && all[n + 2]?.text === 'fail')));
      const elsewhere = this.t[end]?.text === 'else' ? this.closing(end + 2) : end;
      if (fails(this.i, end)) {
        const others = found.map((c) => (c.operator && NEGATED[String(c.operator)] ? { ...c, operator: NEGATED[String(c.operator)] } : null));
        // `a || b` fails when either is true, which is what several checks do; `a && b` isn't.
        if (others.every(Boolean) && others.length === 1) this.keep(others as Json[]);
        else if (others.length) this.left.checks++;
        this.i = end;
        return true;
      }
      if (elsewhere > end && fails(end, elsewhere)) this.keep(found);
      // The block itself may hold more checks and requests.
      return true;
    }
    this.i = start;
    return false;
  }

  private keep(checks: Json[]): void {
    for (const { on, ...check } of checks) {
      if (typeof on === 'number') this.requests[on]!.checks.push(check);
      else this.steps.push(check);
    }
  }

  private compared(operator: string): Json[] | null {
    const a = this.attempt(() => this.subject()) ?? this.value();
    this.expect(',');
    const b = this.attempt(() => this.subject()) ?? this.value();
    return this.compare(a, operator, b);
  }

  private compare(a: Value, operator: string, b: Value): Json[] | null {
    if (a.is === 'error' || b.is === 'error') return [];
    if (a.is === 'fixed') return b.is === 'fixed' ? null : this.compare(b, FLIPPED[operator] ?? operator, a);
    if (b.is !== 'fixed' || (typeof b.value === 'object' && b.value !== null)) return null;
    const target = b.value;
    if (a.is === 'answer') {
      if (a.part === 'status') return [{ on: a.request, source: 'status', operator, target: Number(target) }];
      if (target === null) return a.part === 'json' && operator === 'neq' ? [{ on: a.request, source: 'json', property: a.path, operator: 'exists' }] : null;
      const value = typeof target === 'boolean' ? String(target) : target;
      if (a.part === 'json') return [{ on: a.request, source: 'json', property: a.path, operator, target: value }];
      if (a.part === 'header') return [{ on: a.request, source: 'header', property: a.path, operator, target: value }];
      if (a.part === 'body') return [{ on: a.request, source: 'body', operator, target: value }];
      return null;
    }
    if (a.is !== 'page') return null;
    if (a.what === 'shown') return [{ action: (target === true) === (operator === 'eq') ? 'assert_visible' : 'assert_hidden', ...a.locator }];
    const words = { eq: 'equals', contains: 'contains', not_contains: 'not_contains', matches: 'matches' }[operator];
    if (!words) return null;
    if (a.what === 'title' || a.what === 'url') return [{ action: `assert_${a.what}`, operator: words, value: String(target) }];
    return [{ action: a.what === 'text' ? 'assert_text' : 'assert_attribute', ...a.locator, ...(a.attribute ? { attribute: a.attribute } : {}), operator: words, value: String(target) }];
  }

  /** What a check looks at: part of an answer or something read from the page. */
  private subject(): Value | null {
    this.take('await');
    if (PAGE.has(this.t[this.i]?.text ?? '') || (this.known.get(this.t[this.i]?.text ?? '')?.is === 'element')) return this.action() && this.last?.is === 'page' ? this.last : null;
    const known = this.known.get(this.t[this.i]?.text ?? '');
    if (known && known.is !== 'fixed' && known.is !== 'answer') {
      this.i++;
      return known;
    }
    return null;
  }

  /** `a === b && c.includes('x')` as checks. */
  private condition(): Json[] | null {
    const out: Json[] = [];
    do {
      const not = this.take('!');
      const open = not && this.take('(');
      const isList = this.at('Array', '.', 'isArray', '(');
      if (isList) this.i += 4;
      const a = this.attempt(() => this.subject()) ?? this.value();
      const sign = this.t[this.i];
      let found: Json[] | null;
      if (isList) {
        this.expect(')');
        found = a.is === 'answer' && a.part === 'json' ? [{ on: a.request, source: 'json', property: `${a.path}.length`, operator: not ? 'not_exists' : 'exists' }] : null;
      } else if (this.at('.') && /^(?:includes|indexOf|match|startsWith|toLowerCase|trim)$/.test(this.t[this.i + 1]?.text ?? '')) {
        const how = this.t[this.i + 1]!.text;
        if (how !== 'includes' && how !== 'indexOf') return null;
        this.i += 2;
        this.expect('(');
        const text = this.value();
        this.expect(')');
        let has = true;
        if (how === 'indexOf') {
          const compare = this.t.slice(this.i, this.i + 3).map((x) => x.text).join('');
          has = /^(?:>-1|>=0|!==?-1)/.test(compare);
          if (!has && !/^(?:===?-1|<0)/.test(compare)) return null;
          this.i += /^(?:>=0|<0)/.test(compare) ? 2 : 3;
        }
        found = this.compare(a, has !== not ? 'contains' : 'not_contains', text);
      } else if (sign?.kind === 'sign' && COMPARE[sign.text]) {
        this.i++;
        found = not ? null : this.compare(a, COMPARE[sign.text]!, this.attempt(() => this.subject()) ?? this.value());
      } else if (a.is === 'error') found = [];
      else if (a.is === 'answer' && a.part === 'json') found = [{ on: a.request, source: 'json', property: a.path, operator: not ? 'not_exists' : 'exists' }];
      else if (a.is === 'page' && a.what === 'shown') found = this.compare(a, 'eq', fixed(!not));
      else return null;
      if (open) this.expect(')');
      if (!found) return null;
      out.push(...found);
    } while (this.take('&&'));
    return this.at(')') || this.at(',') ? out : null;
  }
}

/** What a script does. Throws Untranslatable with the reason when it can't be written as steps. */
export function readScript(source: string): ScriptResult {
  return new Script(source).read();
}
