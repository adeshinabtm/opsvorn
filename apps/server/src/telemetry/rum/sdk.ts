// Serves the browser SDK (sdk/opsvorn-rum.js). The source is minified once per process by a small
// minifier written for the subset of JavaScript the SDK uses (see the conventions below). It fails
// loudly on anything outside that subset, and the tests run the minified build.
//
// SDK source conventions: explicit semicolons; restricted productions (return, throw, break,
// continue) keep their operand on the same line; no object shorthand, destructuring, default or
// rest parameters, template substitutions or labels; locals never shadow a global the SDK uses;
// a `/` never directly follows `}`.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SDK_PATH = fileURLToPath(new URL('./sdk/opsvorn-rum.js', import.meta.url));

const ID_CHAR = /[A-Za-z0-9_$]/;
/** After these tokens a `/` starts a regular expression rather than a division. */
const BEFORE_REGEX = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', ';', '+', '-', '*', '%', '<', '>', '~', '^', 'return', 'typeof', 'case', 'do', 'else', 'in', 'instanceof', 'new', 'delete', 'void', 'throw']);
/** A line break after these keywords ends the statement (automatic semicolon insertion). */
const RESTRICTED = new Set(['return', 'throw', 'break', 'continue']);
const RESERVED = new Set(['do', 'if', 'in', 'of', 'as']);
/** Globals the SDK references: a local of the same name would be renamed together with them. */
const GLOBALS = ['window', 'globalThis', 'Math', 'Date', 'JSON', 'Object', 'String', 'Number', 'Boolean', 'Array', 'RegExp', 'Error', 'URL', 'Headers', 'Request', 'Uint8Array', 'Infinity', 'NaN', 'isNaN', 'parseFloat', 'setTimeout', 'clearTimeout', 'setInterval', 'encodeURIComponent', 'decodeURIComponent', 'arguments', 'this', 'Promise', 'navigator', 'document', 'location', 'history', 'performance', 'crypto', 'localStorage', 'console', 'fetch'];

/**
 * Properties of the SDK's own objects (sessions, views, requests, clicks, settings), shortened as
 * well. Never list a name the SDK also reads from or writes to DOM, wire or caller objects, or
 * accesses dynamically (the minifier rejects names that appear in string literals).
 */
const INTERNAL_PROPS = ['created', 'last', 'initial', 'dirty', 'flushed', 'vitals', 'lcpFinal', 'times', 'timer', 'reqs', 'trace', 'span', 'aborted', 'start', 'ctx', 'sid', 'key', 'kind', 'resources', 'manual', 'rate', 'el', 'err'];

interface Token {
  v: string;
  kind: 'id' | 'num' | 'str' | 're' | 'punct';
  /** Whitespace or a comment precedes the token... */
  gap: boolean;
  /** ...and it contains a line break. */
  nl: boolean;
}

/** Code between the comments `/*@test*\/` and `/*@end*\/` is kept only for tests. */
function tokenize(src: string, keepTestHooks: boolean): Token[] {
  const toks: Token[] = [];
  let gap = false;
  let nl = false;
  let i = 0;
  const n = src.length;
  const push = (v: string, kind: Token['kind']) => {
    toks.push({ v, kind, gap, nl });
    gap = nl = false;
  };
  const prev = () => toks[toks.length - 1]?.v ?? '';
  while (i < n) {
    const c = src[i]!;
    if (c === '\n' || c === '\r') {
      gap = nl = true;
      i++;
    } else if (/\s/.test(c)) {
      gap = true;
      i++;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      gap = true;
    } else if (c === '/' && src[i + 1] === '*') {
      let end = src.indexOf('*/', i + 2);
      if (end < 0) throw new Error('minifyJs: unterminated comment');
      if (!keepTestHooks && src.slice(i, end + 2) === '/*@test*/') {
        end = src.indexOf('/*@end*/', end);
        if (end < 0) throw new Error('minifyJs: unterminated test hook');
        end += '/*@end'.length;
      }
      if (src.slice(i, end).includes('\n')) nl = true;
      gap = true;
      i = end + 2;
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === '\\') j++;
        else if (c === '`' && src[j] === '$' && src[j + 1] === '{') throw new Error('minifyJs: template substitutions are not supported');
        else if (src[j] === '\n' && c !== '`') throw new Error('minifyJs: unterminated string');
        j++;
      }
      push(src.slice(i, j + 1), 'str');
      i = j + 1;
    } else if (c === '/' && BEFORE_REGEX.has(prev())) {
      let j = i + 1;
      let inClass = false;
      for (; j < n; j++) {
        const d = src[j];
        if (d === '\\') j++;
        else if (d === '\n') throw new Error('minifyJs: unterminated regular expression');
        else if (inClass) inClass = d !== ']';
        else if (d === '[') inClass = true;
        else if (d === '/') break;
      }
      j++;
      while (j < n && /[a-z]/i.test(src[j]!)) j++;
      push(src.slice(i, j), 're');
      i = j;
    } else if (c === '/' && prev() === '}') {
      throw new Error('minifyJs: ambiguous "/" after "}"');
    } else if (ID_CHAR.test(c)) {
      let j = i + 1;
      // Numbers may contain dots and exponents (1.44e7); identifiers stop at the first dot.
      const num = /[0-9]/.test(c);
      const word = num ? /[0-9A-Za-z_$.]/ : ID_CHAR;
      while (j < n && word.test(src[j]!)) j++;
      push(src.slice(i, j), num ? 'num' : 'id');
      i = j;
    } else {
      push(c, 'punct');
      i++;
    }
  }
  return toks;
}

/** Identifiers that name variables (not property accesses or object literal keys). */
function isVariable(toks: Token[], k: number): boolean {
  const before = toks[k - 1]?.v;
  if (toks[k]!.kind !== 'id' || before === '.') return false;
  return !(toks[k + 1]?.v === ':' && (before === '{' || before === ','));
}

const isArrow = (toks: Token[], k: number) => toks[k]!.v === '=' && toks[k + 1]?.v === '>' && !toks[k + 1]!.gap;

/** Parameter names of the parameter list ending at the `)` at index k. */
function params(toks: Token[], open: number, close: number): string[] {
  const names: string[] = [];
  for (let j = open + 1; j < close; j++) {
    const t = toks[j]!;
    if (t.kind === 'id' && (j === open + 1 || toks[j - 1]!.v === ',')) names.push(t.v);
    else if (t.v !== ',') throw new Error('minifyJs: only plain parameters are supported');
  }
  return names;
}

function shortName(n: number): string {
  const first = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
  const rest = `${first}0123456789`;
  if (n < first.length) return first[n]!;
  n -= first.length;
  return first[Math.floor(n / rest.length) % first.length]! + rest[n % rest.length]!;
}

/**
 * Renames declared variables, functions and parameters to short names. Every declared name maps to
 * one short name everywhere, so distinct names never collide and scoping is unchanged, provided no
 * local shadows a global the code also uses (checked against GLOBALS).
 */
function mangle(toks: Token[]): void {
  const declared = new Set<string>();
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (isArrow(toks, k)) {
      const p = toks[k - 1]!;
      if (p.kind === 'id') declared.add(p.v);
      else if (p.v === ')') {
        let depth = 0;
        let open = k - 1;
        for (; open >= 0; open--) {
          if (toks[open]!.v === ')') depth++;
          else if (toks[open]!.v === '(' && --depth === 0) break;
        }
        for (const name of params(toks, open, k - 1)) declared.add(name);
      } else throw new Error('minifyJs: unexpected arrow function syntax');
    }
    if (t.kind !== 'id') continue;
    if (t.v === 'var' || t.v === 'let' || t.v === 'const') {
      // Every declarator: the first name, then each name after a comma at the statement's level.
      let depth = 0;
      for (let j = k + 1; j < toks.length; j++) {
        const v = toks[j]!.v;
        if ((j === k + 1 || (depth === 0 && toks[j - 1]!.v === ',')) && toks[j]!.kind === 'id') declared.add(v);
        if (v === '(' || v === '[' || v === '{') depth++;
        else if (v === ')' || v === ']' || v === '}') depth--;
        if (depth < 0 || (depth === 0 && v === ';')) break;
      }
    } else if (t.v === 'catch' && toks[k + 1]?.v === '(' && toks[k + 2]?.kind === 'id') declared.add(toks[k + 2]!.v);
    else if (t.v === 'function') {
      let j = k + 1;
      if (toks[j]?.kind === 'id') declared.add(toks[j++]!.v);
      if (toks[j]?.v !== '(') throw new Error('minifyJs: unexpected function syntax');
      let close = j;
      while (toks[close] && toks[close]!.v !== ')') close++;
      for (const name of params(toks, j, close)) declared.add(name);
    }
  }
  for (const g of GLOBALS) if (declared.has(g)) throw new Error(`minifyJs: local "${g}" shadows a global`);
  const counts = new Map<string, number>();
  const taken = new Set(RESERVED);
  toks.forEach((t, k) => {
    if (!isVariable(toks, k)) return;
    if (declared.has(t.v)) counts.set(t.v, (counts.get(t.v) ?? 0) + 1);
    else taken.add(t.v);
  });
  const names = new Map<string, string>();
  let next = 0;
  for (const [name] of [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    let short = shortName(next++);
    while (taken.has(short)) short = shortName(next++);
    names.set(name, short);
  }
  toks.forEach((t, k) => {
    if (isVariable(toks, k) && names.has(t.v)) t.v = names.get(t.v)!;
  });
}

/** Object keys (`{a: 1}`) and property accesses (`o.a`). */
const isProperty = (toks: Token[], k: number) => toks[k]!.kind === 'id' && !isVariable(toks, k);

function mangleProperties(toks: Token[]): void {
  const used = new Set<string>();
  toks.forEach((t, k) => {
    if (isProperty(toks, k)) used.add(t.v);
    else if (t.kind === 'str') used.add(t.v.slice(1, -1));
  });
  for (const p of INTERNAL_PROPS) if (used.has(`'${p}'`) || toks.some((t) => t.kind === 'str' && t.v.slice(1, -1) === p)) throw new Error(`minifyJs: internal property "${p}" appears in a string`);
  const names = new Map<string, string>();
  let next = 0;
  for (const p of INTERNAL_PROPS) {
    let short = shortName(next++);
    while (used.has(short) || RESERVED.has(short)) short = shortName(next++);
    names.set(p, short);
  }
  toks.forEach((t, k) => {
    if (isProperty(toks, k) && names.has(t.v)) t.v = names.get(t.v)!;
  });
}

/** `catch (e) {}` without a use of `e` becomes `catch {}` (ES2019). */
function dropCatchBindings(toks: Token[]): void {
  for (let k = 0; k < toks.length; k++) {
    if (toks[k]!.v !== 'catch' || toks[k + 1]?.v !== '(' || toks[k + 3]?.v !== ')' || toks[k + 4]?.v !== '{') continue;
    const name = toks[k + 2]!.v;
    let depth = 0;
    let used = false;
    for (let j = k + 4; j < toks.length; j++) {
      const v = toks[j]!.v;
      if (v === '{') depth++;
      else if (v === '}' && --depth === 0) break;
      else if (v === name && isVariable(toks, j)) used = true;
    }
    if (!used) toks.splice(k + 1, 3);
  }
}

/**
 * Strips comments and whitespace, shortens local names and internal properties, writes
 * `true`/`false` as `!0`/`!1` and merges consecutive `var` statements. Line breaks are dropped too: with explicit semicolons that
 * only changes the program where automatic semicolon insertion would have applied, and the result
 * then fails to parse (except after the restricted keywords, where the line break is kept).
 */
export function minifyJs(src: string, opts: { mangle?: boolean; testHooks?: boolean } = {}): string {
  const toks = tokenize(src, opts.testHooks === true);
  if (opts.mangle !== false) {
    mangle(toks);
    mangleProperties(toks);
    dropCatchBindings(toks);
  }
  toks.forEach((t, k) => {
    if ((t.v === 'true' || t.v === 'false') && isVariable(toks, k) && !['.', '[', '('].includes(toks[k + 1]?.v ?? '')) t.v = t.v === 'true' ? '!0' : '!1';
  });
  const out: string[] = [];
  const stack: string[] = [];
  let last = '';
  let prev = '';
  let beforePrev = '';
  /** Stack depths of the `var` statements being emitted (nested in function bodies). */
  const vars: number[] = [];
  /** The last emitted token is the `;` that ended a block-level `var` statement. */
  let varEnded = false;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    const statementVar = t.v === 'var' && ['', ';', '{', '}'].includes(toks[k - 1]?.v ?? '');
    if (statementVar && varEnded) {
      out[out.length - 1] = ',';
      prev = ',';
      vars.push(stack.length);
      varEnded = false;
      continue;
    }
    // `(a) =>` needs no parentheses.
    if (t.v === '(' && toks[k + 1]?.kind === 'id' && toks[k + 2]?.v === ')' && isArrow(toks, k + 3)) {
      toks[k + 1]!.gap = t.gap || toks[k + 1]!.gap;
      toks[k + 3]!.gap = false;
      toks.splice(k + 2, 1);
      continue;
    }
    if (')]}'.includes(t.v) && t.kind === 'punct') {
      // Trailing commas and the semicolon before a closing brace are redundant.
      if (prev === ',' && beforePrev !== '[' && beforePrev !== ',') out.pop();
      else if (t.v === '}' && prev === ';') out.pop();
      stack.pop();
    }
    let sep = '';
    if (t.gap && out.length) {
      const tail = out[out.length - 1]!;
      const end = tail[tail.length - 1]!;
      const first = t.v[0]!;
      if (t.nl && RESTRICTED.has(last)) sep = '\n';
      else if ((ID_CHAR.test(end) && ID_CHAR.test(first)) || (end === first && (first === '+' || first === '-')) || (end === '/' && (first === '/' || first === '*'))) sep = ' ';
    }
    out.push(sep + t.v);
    varEnded = t.v === ';' && vars[vars.length - 1] === stack.length;
    if (varEnded) vars.pop();
    if (statementVar) vars.push(stack.length);
    if ('([{'.includes(t.v) && t.kind === 'punct') stack.push(t.v);
    beforePrev = prev;
    prev = t.v;
    last = t.v;
  }
  return out.join('');
}

export interface SdkBundle {
  /** The SDK's VERSION constant. */
  version: string;
  js: string;
  mjs: string;
  etag: string;
  /** Size of the minified classic script, in bytes. */
  bytes: number;
}

let cached: SdkBundle | null = null;

/** The minified SDK as a classic script and as an ES module (default export: OpsvornRum). */
export function rumSdk(): SdkBundle {
  if (cached) return cached;
  const src = readFileSync(SDK_PATH, 'utf8');
  const js = `${minifyJs(src)}\n`;
  // A module has no document.currentScript; the SDK derives its intake URL from this instead.
  const mjs = `globalThis.__OPSVORN_RUM_SRC__=import.meta.url;\n${js}export default globalThis.OpsvornRum;\n`;
  const etag = `"${createHash('sha256').update(js).digest('hex').slice(0, 16)}"`;
  cached = { version: /\bVERSION = '([^']+)'/.exec(src)?.[1] ?? '0.0.0', js, mjs, etag, bytes: Buffer.byteLength(js) };
  return cached;
}

/** The unminified SDK source (tests build it with its test hooks). */
export function rumSdkSource(): string {
  return readFileSync(SDK_PATH, 'utf8');
}
