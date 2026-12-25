// Offline fixers: deterministic patches for common, well-understood failures. Each one checks that the
// evidence fits, reads the code at the base commit and makes the smallest edit that removes the
// failure. Anything less certain is left to the model or to a person.

import type { AutofixConfidence, AutofixEvidence, AutofixFileChange, AutofixFixer, AutofixFrame, AutofixPatch, AutofixPolicy, AutofixQueryInfo, AutofixVia } from '../shared/autofix';
import type { WorkloadRecommendation } from '../shared/optimization';
import { buildPullRequest, type RepoFile } from '../telemetry/optimization/patch';
import { countChanges, unifiedDiff } from './diff';
import { isJsLike, languageOf, mapToRepo, type RepoIndex } from './paths';

export interface FixInput {
  evidence: AutofixEvidence;
  /** Reads a repository file at the base commit (null: missing). */
  read(path: string): Promise<string | null>;
  /** Every path in the repository at the base commit (null: unknown). */
  index: RepoIndex | null;
  policy: Pick<AutofixPolicy, 'pathMappings'>;
  now: Date;
  /** The rightsizing recommendation behind an optimization session. */
  workload?: WorkloadRecommendation | null;
  /** Manifests to search when the repository cannot be listed (the rightsizing snapshot). */
  snapshot?: RepoFile[];
  /** Link back to the problem in Opsvorn. */
  link?: string | null;
}

export interface FixChange {
  path: string;
  before: string | null;
  after: string | null;
}

export interface FixResult {
  fixer: AutofixFixer;
  /** One line: what the patch does. */
  summary: string;
  /** Why it failed, in a sentence or two (Markdown, no citations). */
  cause: string;
  confidence: AutofixConfidence;
  /** Where the fix is. */
  at: { path: string; line: number | null } | null;
  changes: FixChange[];
  tests: string | null;
  notes: string[];
}

// ---------------------------------------------------------------- helpers

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const indentOf = (l: string) => /^[ \t]*/.exec(l)![0];
const code = (s: string) => `\`${s.replace(/`/g, "'")}\``;

/** The frame a fix starts from: the innermost in-app frame with a repository path. */
export function primaryFrame(e: AutofixEvidence): AutofixFrame | null {
  return e.frames.find((f) => f.inApp && f.path && repoLine(f)) ?? e.frames.find((f) => f.path && repoLine(f)) ?? null;
}

export const repoLine = (f: AutofixFrame) => f.original?.line ?? f.line;
const repoColumn = (f: AutofixFrame) => (f.original ? f.original.column : f.column);

const errorText = (e: AutofixEvidence) => (e.error ? `${e.error.type}: ${e.error.message}` : (e.test?.lastError ?? e.summary ?? ''));

function replaceLine(text: string, lineNo: number, next: string | string[]): string {
  const lines = text.split('\n');
  lines.splice(lineNo - 1, 1, ...(Array.isArray(next) ? next : [next]));
  return lines.join('\n');
}

/** Marks which characters of a line are code rather than string or comment. */
function codeMask(line: string, hashComments = false): boolean[] {
  const mask = new Array<boolean>(line.length).fill(true);
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      mask[i] = false;
      if (c === '\\' && i + 1 < line.length) mask[++i] = false;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      mask[i] = false;
    } else if ((hashComments && c === '#') || (!hashComments && c === '/' && line[i + 1] === '/')) {
      for (let j = i; j < line.length; j++) mask[j] = false;
      break;
    }
  }
  return mask;
}

/** Index of the bracket closing the one at `open` on the same line (-1: it closes on a later line). */
function closeOf(line: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [];
  let quote: string | null = null;
  for (let i = open; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (pairs[c]) stack.push(pairs[c]!);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) return i;
    }
  }
  return -1;
}

/** Start of the member chain (`a.b(c)[d]`) that ends just before `end`. */
function exprStart(line: string, end: number): number {
  let i = end;
  while (i > 0) {
    const c = line[i - 1]!;
    if (/[\w$]/.test(c)) i--;
    else if (c === '.') {
      i--;
      if (line[i - 1] === '?') i--;
    } else if (c === ')' || c === ']') {
      let depth = 0;
      let j = i - 1;
      for (; j >= 0; j--) {
        const d = line[j];
        if (d === ')' || d === ']') depth++;
        else if (d === '(' || d === '[') {
          depth--;
          if (!depth) break;
        }
      }
      if (j < 0) break;
      i = j;
      if (line.slice(i - 2, i) === '?.') i -= 2;
    } else if (c === '!' && /[\w$)\]]/.test(line[i - 2] ?? '')) i--;
    else break;
  }
  return i;
}

/** End of the member chain that continues at `from`. */
function chainEnd(line: string, from: number): number {
  let i = from;
  for (;;) {
    if (line.startsWith('?.', i)) {
      i += 2;
      while (i < line.length && /[\w$]/.test(line[i]!)) i++;
      continue;
    }
    const c = line[i];
    if (c === '.' && /[\w$#]/.test(line[i + 1] ?? '')) {
      i++;
      while (i < line.length && /[\w$#]/.test(line[i]!)) i++;
    } else if (c === '(' || c === '[') {
      const close = closeOf(line, i);
      if (close < 0) return line.length;
      i = close + 1;
    } else if (c === '!' && line[i + 1] !== '=') i++;
    else return i;
  }
}

const ASSIGNS_AFTER = /^\s*(?:(?:[-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=(?![=>])|\+\+|--)/;

// ---------------------------------------------------------------- null guard

export interface NullAccess {
  /** The property read from undefined or null (null: unknown). */
  prop: string | null;
  /** The expression that was undefined, when the runtime says. */
  object: string | null;
}

/** What a "read property of undefined" message says, across V8, Firefox and Safari. */
export function parseNullAccess(message: string): NullAccess | null {
  let m = /Cannot read propert(?:y|ies) of (?:undefined|null) \(reading '([^']*)'\)/.exec(message);
  if (m) return { prop: m[1]!, object: null };
  m = /Cannot read property '([^']*)' of (?:undefined|null)/.exec(message);
  if (m) return { prop: m[1]!, object: null };
  m = /can't access property "([^"]*)",? (\S+) is (?:undefined|null)/.exec(message);
  if (m) return { prop: m[1]!, object: m[2]! };
  m = /(?:undefined|null) is not an object \(evaluating '([^']+)'\)/.exec(message);
  if (m) {
    const expr = m[1]!;
    const at = Math.max(expr.lastIndexOf('.'), expr.lastIndexOf('['));
    if (at > 0) return { prop: expr.slice(at).replace(/^[.[]|['"\]]/g, ''), object: expr.slice(0, at) };
  }
  m = /(?:^|: )([\w$.]+) is (?:undefined|null)$/.exec(message.trim());
  if (m) return { prop: null, object: m[1]! };
  return null;
}

const normExpr = (s: string) => s.replace(/\?\./g, '.').replace(/!(?=[.[])/g, '').replace(/\s+/g, '');

interface Guarded {
  text: string;
  object: string;
  prop: string;
}

/** Makes the failing property read on one line of JavaScript or TypeScript optional. */
export function guardJsLine(line: string, access: NullAccess, column: number | null): Guarded | null {
  const mask = codeMask(line);
  interface Cand {
    at: number;
    start: number;
    end: number;
    object: string;
    prop: string;
    bracket: boolean;
  }
  const cands: Cand[] = [];
  const consider = (at: number, end: number, prop: string, bracket: boolean) => {
    if (!mask[at]) return;
    if (line[at - 1] === '?' || line.slice(at - 2, at) === '?.') return;
    const start = exprStart(line, at);
    if (start >= at) return;
    const object = line.slice(start, at);
    if (/^(?:this|super|new|import)$/.test(object) || /^\d/.test(object)) return;
    // Optional chaining is not allowed on the left of an assignment.
    if (ASSIGNS_AFTER.test(line.slice(chainEnd(line, end))) || /(?:\+\+|--)\s*$/.test(line.slice(0, start))) return;
    cands.push({ at, start, end, object, prop, bracket });
  };
  const { prop, object } = access;
  if (prop !== null && /^[A-Za-z_$][\w$]*$/.test(prop)) {
    for (const m of line.matchAll(new RegExp(`\\.${esc(prop)}(?![\\w$])`, 'g'))) consider(m.index, m.index + m[0].length, prop, false);
  }
  if (prop !== null) {
    const key = /^\d+$/.test(prop) ? `(?:${prop}|[A-Za-z_$][\\w$.]*(?:\\s*[-+]\\s*\\d+)?)` : `(?:'${esc(prop)}'|"${esc(prop)}")`;
    for (const m of line.matchAll(new RegExp(`\\[\\s*${key}\\s*\\]`, 'g'))) consider(m.index, m.index + m[0].length, prop, true);
  }
  if (prop === null && object) {
    for (const m of line.matchAll(new RegExp(`${esc(object)}(?=\\.[A-Za-z_$]|\\[)`, 'g'))) {
      const at = m.index + m[0].length;
      if (line[at] === '[') {
        const close = closeOf(line, at);
        if (close > at) consider(at, close + 1, line.slice(at + 1, close).trim().replace(/^['"]|['"]$/g, ''), true);
      } else {
        const name = /^[\w$]+/.exec(line.slice(at + 1))?.[0];
        if (name) consider(at, at + 1 + name.length, name, false);
      }
    }
  }
  let pick = cands;
  if (object && prop !== null) {
    const want = normExpr(object);
    const same = cands.filter((c) => {
      const got = normExpr(c.object);
      return got === want || got.endsWith(`.${want}`) || want.endsWith(`.${got}`);
    });
    if (same.length) pick = same;
  }
  if (!pick.length) return null;
  if (pick.length > 1) {
    if (column) {
      const col = column - 1;
      const best = [...pick].sort((a, b) => Math.min(Math.abs(a.at - col), Math.abs(a.start - col)) - Math.min(Math.abs(b.at - col), Math.abs(b.start - col)))[0]!;
      pick = [best];
    } else if (pick.length > 3) return null;
  }
  let text = line;
  for (const c of [...pick].sort((a, b) => b.at - a.at)) {
    const tail = text.slice(c.end);
    const head = text.slice(0, c.start);
    const numeric = !c.bracket && /^(?:length|size|count)$/.test(c.prop) && chainEnd(text, c.end) === c.end;
    if (numeric && (/^\s*(?:[<>]=?|[!=]==?|[-+*/%](?![-+=]))/.test(tail) || /(?:[<>]=?|[!=]==?|[-+*/%])\s*$/.test(head))) {
      text = `${head}(${c.object}?.${c.prop} ?? 0)${tail}`;
    } else if (c.bracket) text = `${text.slice(0, c.at)}?.${text.slice(c.at)}`;
    else text = `${text.slice(0, c.at)}?${text.slice(c.at)}`;
  }
  return text === line ? null : { text, object: pick[0]!.object, prop: pick[0]!.prop };
}

/** Python: returns early when the object a missing attribute is read from is None. */
export function guardPython(text: string, lineNo: number, attr: string): { text: string; object: string } | null {
  const lines = text.split('\n');
  const line = lines[lineNo - 1];
  if (line === undefined) return null;
  const mask = codeMask(line, true);
  const m = new RegExp(`([A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*)\\.${esc(attr)}\\b`).exec(line);
  if (!m || !mask[m.index]) return null;
  const object = m[1]!;
  if (object === 'self' || object === 'cls') return null;
  const indent = indentOf(line);
  const stripped = line.trim();
  if (/^(?:elif|else|except|finally|case|def|class|@)\b/.test(stripped) || /^(?:return|yield)\s*$/.test(stripped)) return null;
  // Not a continuation line, and inside a function.
  for (let i = lineNo - 2; i >= 0; i--) {
    const prev = lines[i]!.replace(/#.*$/, '').trimEnd();
    if (!prev.trim()) continue;
    if (/[\\,([{]$/.test(prev)) return null;
    break;
  }
  let inFunction = false;
  for (let i = lineNo - 2; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.trim() || l.trim().startsWith('#')) continue;
    if (indentOf(l).length < indent.length) {
      if (/^\s*(?:async\s+)?def\s/.test(l)) {
        inFunction = true;
        break;
      }
      if (!indentOf(l).length && !/^\s*(?:if|for|while|with|try|else|elif|except|finally)\b/.test(l)) break;
    }
  }
  if (!inFunction) return null;
  const unit = /\n(\t| {2,8})\S/.exec(text)?.[1] ?? '    ';
  const next = [`${indent}if ${object} is None:`, `${indent}${unit}return None`, line];
  return { text: replaceLine(text, lineNo, next), object };
}

async function nullGuard(input: FixInput): Promise<FixResult | null> {
  const e = input.evidence;
  if (e.problem !== 'exception') return null;
  const frame = primaryFrame(e);
  const line = frame ? repoLine(frame) : null;
  if (!frame?.path || !line) return null;
  const message = errorText(e);
  const lang = languageOf(frame.path);
  const before = await input.read(frame.path);
  if (before === null) return null;
  const src = before.split('\n')[line - 1];
  if (src === undefined) return null;
  if (lang === 'python') {
    const m = /'NoneType' object has no attribute '(\w+)'/.exec(message);
    if (!m) return null;
    const res = guardPython(before, line, m[1]!);
    if (!res) return null;
    return {
      fixer: 'null_guard',
      summary: `Return early when ${res.object} is None in ${frame.fn ?? frame.path}`,
      cause: `${code(res.object)} is \`None\` at ${code(`${frame.path}:${line}`)}, and the code reads ${code(`.${m[1]}`)} from it.`,
      confidence: 'medium',
      at: { path: frame.path, line },
      changes: [{ path: frame.path, before, after: res.text }],
      tests: `Call ${frame.fn ? code(frame.fn) : 'the function'} with ${code(res.object)} set to None and check it returns None instead of raising AttributeError.`,
      notes: [`Returning None hides the missing value from callers; check why ${code(res.object)} is None upstream.`],
    };
  }
  if (!isJsLike(frame.path)) return null;
  const access = parseNullAccess(message);
  if (!access) return null;
  const res = guardJsLine(src, access, repoColumn(frame));
  if (!res) return null;
  const after = replaceLine(before, line, res.text);
  const notes = ['Optional chaining stops the crash; the value is now undefined where it used to throw. Make sure the code below handles that.'];
  if (/\.tsx?$/.test(frame.path)) notes.push('TypeScript may ask for a default where the optional value is used.');
  return {
    fixer: 'null_guard',
    summary: `Guard ${res.object}${res.prop ? `.${res.prop}` : ''} against undefined in ${frame.fn ?? frame.path}`,
    cause: `${code(res.object)} is undefined at ${code(`${frame.path}:${line}`)}${frame.fn ? ` in ${code(frame.fn)}` : ''}, and the code reads ${code(res.prop)} from it without a check.`,
    confidence: repoColumn(frame) || access.object ? 'high' : 'medium',
    at: { path: frame.path, line },
    changes: [{ path: frame.path, before, after }],
    tests: `Call ${frame.fn ? code(frame.fn) : 'the failing function'} with ${code(res.object)} undefined and check it no longer throws ${code(e.error?.type ?? 'TypeError')}.`,
    notes,
  };
}

// ---------------------------------------------------------------- missing await

const ASYNC_NAME = /^(?:fetch|query|load|find|request|axios|retrieve|download)\w*$|Async$/i;
const NOT_FUNCTIONS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'function']);

/** Whether the function around line `idx` (0-based) is async. */
function enclosingAsync(lines: string[], idx: number): boolean {
  let level = indentOf(lines[idx]!).length;
  for (let j = idx - 1; j >= 0; j--) {
    const l = lines[j]!;
    if (!l.trim()) continue;
    const ind = indentOf(l).length;
    if (ind >= level) continue;
    level = ind;
    if (/\bfunction\b|=>/.test(l)) return /\basync\b/.test(l);
    const m = /^\s*(?:(?:public|private|protected|static|async|override|export|default|get|set)\s+)*([\w$]+)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/.exec(l);
    if (m && !NOT_FUNCTIONS.has(m[1]!)) return /\basync\b/.test(l);
    if (!ind) return false;
  }
  return false;
}

export function findMissingAwait(text: string, lineNo: number): { line: number; text: string; names: string[]; callee: string } | null {
  const lines = text.split('\n');
  const target = lines[lineNo - 1];
  if (target === undefined) return null;
  const used = new Set([...target.matchAll(/[A-Za-z_$][\w$]*/g)].map((m) => m[0]));
  for (let i = lineNo - 1; i >= Math.max(1, lineNo - 30); i--) {
    const l = lines[i - 1]!;
    const m = /^(\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+|\{[^}]*\}|\[[^\]]*\])\s*(?::\s*[^=]+?)?\s*=)(\s*)(?!await\b)((?:this\.)?[\w$.]+)\s*\(/.exec(l);
    if (!m) continue;
    const names = m[2]!.startsWith('{') || m[2]!.startsWith('[') ? [...m[2]!.matchAll(/(?:^|[{[,:]\s*)([A-Za-z_$][\w$]*)\s*(?=[,}\]=]|$)/g)].map((x) => x[1]!) : [m[2]!];
    const hit = names.filter((n) => used.has(n));
    if (!hit.length) continue;
    const callee = m[4]!.split('.').pop()!;
    const declaredAsync = new RegExp(`async\\s+function\\s*\\*?\\s*${esc(callee)}\\b|\\b${esc(callee)}\\s*[:=]\\s*async\\b|async\\s+${esc(callee)}\\s*\\(`).test(text);
    if (!declaredAsync && !ASYNC_NAME.test(callee)) continue;
    const between = lines.slice(i - 1, lineNo).join('\n');
    if (hit.some((n) => new RegExp(`await\\s+${esc(n)}\\b|\\b${esc(n)}\\s*\\.\\s*(?:then|catch)\\(`).test(between))) continue;
    if (!enclosingAsync(lines, i - 1)) continue;
    const next = `${m[1]}${m[3] || ' '}await ${l.slice(m[1]!.length + m[3]!.length)}`;
    return { line: i, text: next, names: hit, callee };
  }
  return null;
}

async function missingAwait(input: FixInput): Promise<FixResult | null> {
  const e = input.evidence;
  if (e.problem !== 'exception' && e.problem !== 'test_failure') return null;
  const message = errorText(e);
  if (!/is not a function|is not iterable|Cannot read propert|\[object Promise\]|is not an object|is (?:undefined|null)\b|\.then is not/.test(message)) return null;
  const frame = primaryFrame(e);
  const line = frame ? repoLine(frame) : null;
  if (!frame?.path || !line || !isJsLike(frame.path)) return null;
  const before = await input.read(frame.path);
  if (before === null) return null;
  const res = findMissingAwait(before, line);
  if (!res) return null;
  const v = res.names[0]!;
  return {
    fixer: 'missing_await',
    summary: `Await ${res.callee}() before using ${v}`,
    cause: `${code(`${res.callee}()`)} is async, but its result is used without ${code('await')} (line ${res.line}), so ${code(v)} holds a Promise and line ${line} reads from the Promise instead of the value.`,
    confidence: 'medium',
    at: { path: frame.path, line: res.line },
    changes: [{ path: frame.path, before, after: replaceLine(before, res.line, res.text) }],
    tests: `Add a test for ${frame.fn ? code(frame.fn) : 'the function'} that checks ${code(v)} is the resolved value, not a Promise.`,
    notes: ['If the Promise was meant to run in the background, keep it, but await it before reading its result.'],
  };
}

// ---------------------------------------------------------------- off by one

const OUT_OF_RANGE = /RangeError|IndexError|index out of range|ArrayIndexOutOfBounds|IndexOutOfRange|IndexOutOfBounds|out of bounds/i;

export function findOffByOne(text: string, lineNo: number): { line: number; text: string; bound: string } | null {
  const lines = text.split('\n');
  const target = lines[lineNo - 1];
  if (target === undefined) return null;
  const level = indentOf(target).length;
  for (let i = lineNo; i >= Math.max(1, lineNo - 15); i--) {
    const l = lines[i - 1]!;
    if (i < lineNo && indentOf(l).length > level) continue;
    let m = /(<=)(\s*)((?:[\w$.]+\.(?:length|size\(\)|Count|Length|size)|len\([^()]*\)))(?!\s*-\s*1)(?![\w$(])/.exec(l);
    if (m && codeMask(l)[m.index]) return { line: i, text: `${l.slice(0, m.index)}<${l.slice(m.index + 2)}`, bound: m[3]! };
    m = /range\(\s*((?:0\s*,\s*)?)len\(([^()]*)\)\s*\+\s*1\s*\)/.exec(l);
    if (m && codeMask(l, true)[m.index]) return { line: i, text: `${l.slice(0, m.index)}range(${m[1]}len(${m[2]}))${l.slice(m.index + m[0].length)}`, bound: `len(${m[2]})` };
  }
  return null;
}

async function offByOne(input: FixInput): Promise<FixResult | null> {
  const e = input.evidence;
  if (e.problem !== 'exception' && e.problem !== 'test_failure') return null;
  const message = errorText(e);
  const frame = primaryFrame(e);
  const line = frame ? repoLine(frame) : null;
  if (!frame?.path || !line) return null;
  const before = await input.read(frame.path);
  if (before === null) return null;
  const src = before.split('\n')[line - 1] ?? '';
  const readsIndex = /[\w$\])]\[\s*[A-Za-z_$][\w$]*(?:\s*[-+]\s*\d+)?\s*\]/.test(src);
  if (!OUT_OF_RANGE.test(message) && !(readsIndex && /Cannot read propert|is undefined|is not an object/.test(message))) return null;
  const res = findOffByOne(before, line);
  if (!res) return null;
  return {
    fixer: 'off_by_one',
    summary: `Stop the loop before ${res.bound}`,
    cause: `The loop at line ${res.line} runs while the index is less than or equal to ${code(res.bound)}, one step past the last element, so line ${line} reads beyond the end.`,
    confidence: 'medium',
    at: { path: frame.path, line: res.line },
    changes: [{ path: frame.path, before, after: replaceLine(before, res.line, res.text) }],
    tests: `Add a test that runs ${frame.fn ? code(frame.fn) : 'the loop'} over a non-empty list and checks the last element is handled once.`,
    notes: [],
  };
}

// ---------------------------------------------------------------- N+1 queries

/** Index of the brace closing the one at `open`, skipping strings and comments. */
function closeBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '/' && text[i + 1] === '/') {
      i = text.indexOf('\n', i);
      if (i < 0) return -1;
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) return -1;
      i++;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) {
        if (text[j] === '\\') j++;
        else if (c !== '`' && text[j] === '\n') break;
        j++;
      }
      i = j;
    } else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (!depth) return i;
    }
  }
  return -1;
}

const lineOfIndex = (text: string, idx: number) => text.slice(0, idx).split('\n').length;

export function rewriteNPlusOne(text: string, lineNo: number): { text: string; line: number; loopVar: string; list: string; collected: string | null } | null {
  const loops: Array<{ start: number; open: number; close: number; indent: string; binding: string; list: string; line: number; endLine: number }> = [];
  const re = /^([ \t]*)for\s*\(\s*(?:const|let)\s+(\{[^}]*\}|\[[^\]]*\]|[\w$]+)\s+of\s+(.+?)\s*\)\s*\{[ \t]*\r?$/gm;
  for (const m of text.matchAll(re)) {
    const open = m.index + m[0].lastIndexOf('{');
    const close = closeBrace(text, open);
    if (close < 0) continue;
    loops.push({ start: m.index, open, close, indent: m[1]!, binding: m[2]!, list: m[3]!, line: lineOfIndex(text, m.index), endLine: lineOfIndex(text, close) });
  }
  // The innermost loop around the line, or the nearest one within 15 lines.
  const around = loops.filter((l) => l.line <= lineNo && l.endLine >= lineNo).sort((a, b) => b.line - a.line)[0];
  const loop = around ?? loops.filter((l) => Math.abs(l.line - lineNo) <= 15).sort((a, b) => Math.abs(a.line - lineNo) - Math.abs(b.line - lineNo))[0];
  if (!loop) return null;
  const body = text.slice(loop.open + 1, loop.close);
  const bodyCode = body.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const names = [...loop.binding.matchAll(/[A-Za-z_$][\w$]*/g)].map((m) => m[0]);
  if (!/\bawait\b/.test(bodyCode) || !names.some((n) => new RegExp(`\\b${esc(n)}\\b`).test(bodyCode))) return null;
  if (/\b(?:break|continue|return|yield)\b/.test(bodyCode)) return null;
  const list = /^[\w$.]+(?:\([^()]*\))?$/.test(loop.list) ? loop.list : `(${loop.list})`;
  const head = text.slice(0, loop.start);
  const tail = text.slice(loop.close + 1);
  // OUT.push(await CALL) collecting into an array declared just above.
  const push = /^\s*([\w$]+)\.push\(\s*await\s+([\s\S]+?)\s*\);?\s*$/.exec(bodyCode);
  if (push) {
    const out = push[1]!;
    const decl = new RegExp(`(^|\\n)([ \\t]*)(const|let|var)\\s+${esc(out)}(\\s*:\\s*[^=\\n]+?)?\\s*=\\s*\\[\\s*\\];?[ \\t]*\\r?\\n(?:[ \\t]*(?://.*)?\\r?\\n){0,2}$`).exec(head);
    if (decl) {
      const call = push[2]!;
      const fn = /\bawait\b/.test(call) ? `async (${loop.binding}) => ${call}` : `(${loop.binding}) => ${call}`;
      const replaced = `${decl[1]}${decl[2]}${decl[3]} ${out}${decl[4] ?? ''} = await Promise.all(${list}.map(${fn}));`;
      return { text: head.slice(0, decl.index) + replaced + tail, line: lineOfIndex(text, loop.start), loopVar: loop.binding, list: loop.list, collected: out };
    }
  }
  // Anything else written from the loop body (outside the iteration's own variables) makes the
  // iterations depend on each other.
  const declared = new Set<string>(names);
  for (const m of bodyCode.matchAll(/\b(?:const|let|var)\s+(\{[^}]*\}|\[[^\]]*\]|[\w$]+)/g)) for (const n of m[1]!.matchAll(/[A-Za-z_$][\w$]*/g)) declared.add(n[0]);
  for (const m of bodyCode.matchAll(/(?:^|[^\w$.?])([A-Za-z_$][\w$]*)\s*(?:(?:[-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=(?![=>])|\+\+|--)/g)) {
    const before = bodyCode.slice(0, m.index + m[0].indexOf(m[1]!));
    if (/\b(?:const|let|var)\s+(?:\{[^}]*|\[[^\]]*)?$/.test(before)) continue;
    if (!declared.has(m[1]!)) return null;
  }
  // Property writes on shared objects race once the iterations overlap.
  for (const m of bodyCode.matchAll(/(?:^|[^\w$.?])([A-Za-z_$][\w$]*)(?:\??\.[\w$]+|\[[^\]]*\])+\s*(?:(?:[-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=(?![=>])|\+\+|--)/g)) {
    if (!declared.has(m[1]!)) return null;
  }
  for (const m of bodyCode.matchAll(/(?:^|[^\w$.])([A-Za-z_$][\w$]*)\.(?:push|unshift|splice|set|add|delete)\(/g)) if (!declared.has(m[1]!)) return null;
  const replaced = `${loop.indent}await Promise.all(${list}.map(async (${loop.binding}) => {${body}}));`;
  return { text: head + replaced + tail, line: loop.line, loopVar: loop.binding, list: loop.list, collected: null };
}

async function nPlusOne(input: FixInput): Promise<FixResult | null> {
  const e = input.evidence;
  const signal = e.problem === 'slow_query' || /n\s*\+\s*1|n_plus_one|nplusone/i.test(`${e.finding?.rule ?? ''} ${e.finding?.message ?? ''} ${errorText(e)}`);
  if (!signal) return null;
  const frame = primaryFrame(e);
  const path = frame?.path ?? (e.finding?.file ? mapPath(input, e.finding.file) : null);
  const line = frame ? repoLine(frame) : e.finding?.line;
  if (!path || !line || !isJsLike(path)) return null;
  const before = await input.read(path);
  if (before === null) return null;
  const res = rewriteNPlusOne(before, line);
  if (!res) return null;
  return {
    fixer: 'n_plus_one',
    summary: `Run the per-item queries in ${res.list} concurrently`,
    cause: `The loop over ${code(res.list)} at line ${res.line} awaits one query per item, so the requests run one after another: an N+1 pattern whose time grows with the list.`,
    confidence: 'medium',
    at: { path, line: res.line },
    changes: [{ path, before, after: res.text }],
    tests: 'Check the result order and contents are unchanged, and that the trace now shows the queries side by side instead of in a row.',
    notes: [
      'Promise.all runs the queries side by side: same number of queries, less waiting. One batched query (WHERE id = ANY($1), or a DataLoader) removes the extra round trips altogether.',
      'Long lists open many queries at once: keep them within the connection pool, or chunk the list.',
    ],
  };
}

function mapPath(input: FixInput, file: string): string | null {
  if (!input.index) return null;
  return mapToRepo(file, input.index, input.policy.pathMappings)?.path ?? null;
}

// ---------------------------------------------------------------- index migrations

type MigrationKind = 'sql' | 'golang' | 'flyway' | 'prisma' | 'rails';

interface MigrationDir {
  kind: MigrationKind;
  dir: string;
  files: string[];
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export function detectMigrations(paths: Iterable<string>): MigrationDir | null {
  const all = new Set(paths);
  const groups = new Map<string, MigrationDir>();
  const add = (kind: MigrationKind, dir: string, path: string) => {
    const key = `${kind}:${dir}`;
    const g = groups.get(key) ?? { kind, dir, files: [] };
    g.files.push(path);
    groups.set(key, g);
  };
  for (const p of all) {
    let m: RegExpExecArray | null;
    if ((m = /^(.*\/)?prisma\/migrations\/\d{14}_[^/]+\/migration\.sql$/.exec(p))) add('prisma', `${m[1] ?? ''}prisma/migrations`, p);
    else if (/^(?:.*\/)?db\/migrate\/\d{14}_\w+\.rb$/.test(p)) add('rails', dirOf(p), p);
    else if (/(?:^|\/)V\d+(?:[._]\d+)*__[^/]+\.sql$/.test(p)) add('flyway', dirOf(p), p);
    else if (/(?:^|\/)\d+_[^/]+\.up\.sql$/.test(p)) add('golang', dirOf(p), p);
    else if (/(?:^|\/)\d+[_-][^/]+\.sql$/.test(p) && !/\.down\.sql$/.test(p) && /(?:^|\/)(?:migrations?|migrate|db|sql|schema)(?:\/|$)/.test(dirOf(p))) add('sql', dirOf(p), p);
  }
  // Drizzle and similar tools only run files listed in their journal.
  const usable = [...groups.values()].filter((g) => !all.has(`${g.dir}/meta/_journal.json`));
  usable.sort((a, b) => b.files.length - a.files.length || a.dir.split('/').length - b.dir.split('/').length);
  return usable[0] ?? null;
}

const stamp = (d: Date) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
const slug = (s: string, max = 50) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max)
    .replace(/_+$/, '') || 'change';

function nextNumber(files: string[], pattern: RegExp, now: Date): string {
  const nums = files.map((f) => pattern.exec(f.slice(f.lastIndexOf('/') + 1))?.[1]).filter((n): n is string => !!n);
  const width = Math.max(0, ...nums.map((n) => n.length));
  if (width >= 12) return stamp(now).slice(0, width);
  const next = Math.max(0, ...nums.map(Number)) + 1;
  return String(next).padStart(width, '0');
}

function nextFlyway(files: string[], now: Date): string {
  const versions = files.map((f) => /V(\d+(?:[._]\d+)*)__/.exec(f.slice(f.lastIndexOf('/') + 1))?.[1]).filter((v): v is string => !!v);
  const parts = versions.map((v) => v.split(/[._]/).map(Number));
  parts.sort((a, b) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
    return 0;
  });
  const top = parts[parts.length - 1];
  if (!top) return '1';
  if (String(top[0]).length >= 12) return stamp(now).slice(0, String(top[0]).length);
  const sep = versions.find((v) => /[._]/.test(v))?.match(/[._]/)?.[0] ?? '.';
  return top.length === 1 ? String(top[0]! + 1) : [...top.slice(0, -1), top[top.length - 1]! + 1].join(sep);
}

export interface IndexStatements {
  up: string;
  down: string | null;
  name: string;
  verb: 'add' | 'drop';
  table: string;
  columns: string[];
  index: string | null;
}

/** The migration's SQL: idempotent, concurrent, with a way back. */
export function indexStatements(q: AutofixQueryInfo, problem: string): IndexStatements | null {
  const stmt = q.statement.split('\n')[0]!.trim();
  const qualified = (name: string) => (name.includes('.') ? name : `${q.schema ? `${q.schema}.` : ''}${name}`);
  if (problem === 'missing_index') {
    const m = /^CREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[\w$]+)\s+ON\s+(.+?)\s*\((.+)\)\s*;?$/i.exec(stmt);
    if (!m) return null;
    const index = m[2]!;
    return {
      up: `CREATE ${m[1] ?? ''}INDEX CONCURRENTLY IF NOT EXISTS ${index} ON ${m[3]} (${m[4]});`,
      down: `DROP INDEX CONCURRENTLY IF EXISTS ${qualified(index)};`,
      name: slug(`add_index_${q.table}_${q.columns.join('_')}`),
      verb: 'add',
      table: q.table,
      columns: q.columns,
      index: index.replace(/"/g, ''),
    };
  }
  if (problem === 'unused_index' || problem === 'duplicate_index') {
    const m = /^DROP\s+INDEX\s+CONCURRENTLY\s+(?:IF\s+EXISTS\s+)?(.+?)\s*;?$/i.exec(stmt);
    if (!m) return null;
    const target = m[1]!;
    const index = q.index ?? target.split('.').pop()!.replace(/"/g, '');
    return {
      up: `DROP INDEX CONCURRENTLY IF EXISTS ${target};`,
      down: q.columns.length ? `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON ${q.schema ? `${q.schema}.` : ''}${q.table} (${q.columns.join(', ')});` : null,
      name: slug(`drop_index_${index}`),
      verb: 'drop',
      table: q.table,
      columns: q.columns,
      index,
    };
  }
  return null;
}

const camel = (s: string) =>
  s
    .split('_')
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join('');

async function indexMigration(input: FixInput): Promise<FixResult | null> {
  const e = input.evidence;
  const q = e.query;
  if (!q || !['missing_index', 'unused_index', 'duplicate_index'].includes(e.problem) || !input.index) return null;
  const sql = indexStatements(q, e.problem);
  if (!sql) return null;
  const found = detectMigrations(input.index.paths);
  if (!found) return null;
  const header = [
    `-- ${e.title}`,
    ...(e.summary ? wrapComment(e.summary) : []),
    '-- CONCURRENTLY does not lock writes, but cannot run inside a transaction: run this migration without one.',
  ];
  const changes: FixChange[] = [];
  const notes = ['CREATE/DROP INDEX CONCURRENTLY cannot run inside a transaction block: make sure the migration tool runs this file outside one.'];
  const kind = found.kind;
  let path: string;
  if (kind === 'prisma') {
    path = `${found.dir}/${stamp(input.now)}_${sql.name}/migration.sql`;
    changes.push({ path, before: null, after: `${[...header, sql.up].join('\n')}\n` });
    notes.push('Prisma Migrate runs each migration in a transaction on some databases; if it fails there, apply the statement by hand and mark the migration applied with `prisma migrate resolve`.');
  } else if (kind === 'rails') {
    const latest = [...found.files].sort().pop()!;
    const version = /Migration\[(\d+\.\d+)\]/.exec((await input.read(latest)) ?? '')?.[1] ?? '7.1';
    path = `${found.dir}/${stamp(input.now)}_${sql.name}.rb`;
    const cols = sql.columns.length === 1 ? `:${sql.columns[0]}` : `[${sql.columns.map((c) => `:${c}`).join(', ')}]`;
    const change =
      sql.verb === 'add'
        ? `    add_index :${sql.table}, ${cols}, name: :${sql.index}, algorithm: :concurrently, if_not_exists: true`
        : `    remove_index :${sql.table}, name: :${sql.index}, algorithm: :concurrently, if_exists: true`;
    const body = [`# ${e.title}`, `class ${camel(sql.name)} < ActiveRecord::Migration[${version}]`, '  disable_ddl_transaction!', '', '  def change', change, '  end', 'end', ''];
    changes.push({ path, before: null, after: body.join('\n') });
    notes.splice(0, 1, 'disable_ddl_transaction! lets the index build concurrently, outside a transaction.');
  } else if (kind === 'flyway') {
    const version = nextFlyway(found.files, input.now);
    path = `${found.dir ? `${found.dir}/` : ''}V${version}__${sql.name}.sql`;
    changes.push({ path, before: null, after: `${[...header, sql.up].join('\n')}\n` });
    notes.push('Flyway runs a migration outside a transaction when it contains CONCURRENTLY (Flyway 9+); older versions need executeInTransaction=false in a script config file.');
  } else if (kind === 'golang') {
    const n = nextNumber(found.files, /^(\d+)_/, input.now);
    path = `${found.dir ? `${found.dir}/` : ''}${n}_${sql.name}.up.sql`;
    changes.push({ path, before: null, after: `${[...header, sql.up].join('\n')}\n` });
    const downPath = `${found.dir ? `${found.dir}/` : ''}${n}_${sql.name}.down.sql`;
    changes.push({ path: downPath, before: null, after: `${sql.down ?? `-- ${sql.index} cannot be recreated automatically: add its definition here.`}\n` });
  } else {
    const n = nextNumber(found.files, /^(\d+)[_-]/, input.now);
    const sep = /^\d+-/.test(found.files[0]!.slice(found.files[0]!.lastIndexOf('/') + 1)) ? '-' : '_';
    path = `${found.dir ? `${found.dir}/` : ''}${n}${sep}${sql.name}.sql`;
    changes.push({ path, before: null, after: `${[...header, sql.up].join('\n')}\n` });
    if (sql.down) notes.push(`To roll back: ${sql.down}`);
  }
  const what = sql.verb === 'add' ? `Add index ${sql.index} on ${sql.table} (${sql.columns.join(', ')})` : `Drop index ${sql.index} on ${sql.table}`;
  return {
    fixer: 'index_migration',
    summary: what,
    cause:
      sql.verb === 'add'
        ? `Queries on ${code(sql.table)} filter on ${sql.columns.map(code).join(', ')} with no index that starts with ${sql.columns.length > 1 ? 'them' : 'it'}, so each one scans the table${q.rowsPerScan ? ` (about ${Math.round(q.rowsPerScan).toLocaleString('en-US')} rows a scan)` : ''}.`
        : `${code(sql.index ?? 'The index')} on ${code(sql.table)} ${e.problem === 'duplicate_index' ? 'duplicates another index' : 'is never used'}, yet every write to the table maintains it.`,
    confidence: 'high',
    at: { path, line: null },
    changes,
    tests: sql.verb === 'add' ? `After it runs, EXPLAIN the slow statement and check it uses ${sql.index} instead of a sequential scan.` : 'Watch the query latency on the table for a day after the drop.',
    notes,
  };
}

function wrapComment(text: string, width = 96): string[] {
  const out: string[] = [];
  let cur = '--';
  for (const w of text.replace(/\s+/g, ' ').trim().split(' ')) {
    if (cur.length + w.length + 1 > width && cur !== '--') {
      out.push(cur);
      cur = '--';
    }
    cur += ` ${w}`;
  }
  if (cur !== '--') out.push(cur);
  return out;
}

// ---------------------------------------------------------------- Kubernetes requests and limits

const MANIFEST_HINT = /(?:^|\/)(?:k8s|kube|kubernetes|deploy|deployments?|manifests?|helm|charts?|kustomize|base|overlays|infra|ops)(?:\/|$)/i;

async function k8sResources(input: FixInput): Promise<FixResult | null> {
  const rec = input.workload;
  if (input.evidence.problem !== 'rightsizing' || !rec) return null;
  let files: RepoFile[] = [];
  if (input.index) {
    const name = rec.name.toLowerCase();
    const yaml = [...input.index.paths].filter((p) => /\.ya?ml$/i.test(p) && !/(?:^|\/)(?:\.github|\.gitlab|node_modules)\//.test(p));
    const score = (p: string) => (p.toLowerCase().includes(name) ? 4 : 0) + (p.toLowerCase().includes(rec.namespace.toLowerCase()) ? 1 : 0) + (MANIFEST_HINT.test(p) ? 2 : 0) + (/(?:^|\/)values[^/]*\.ya?ml$/i.test(p) ? 1 : 0);
    const picked = yaml
      .map((p) => ({ p, s: score(p) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 60);
    for (const { p } of picked) {
      const content = await input.read(p);
      if (content !== null) files.push({ path: p, content });
    }
  }
  if (!files.length && input.snapshot?.length) files = input.snapshot;
  const pr = buildPullRequest(rec, files, { base: 'main', link: input.link ?? null });
  const known = new Set(files.map((f) => f.path));
  const changes: FixChange[] = pr.files.map((f) => ({ path: f.path, before: known.has(f.path) ? f.before : null, after: f.after }));
  if (!changes.length) return null;
  const manifest = changes.find((c) => c.before !== null);
  return {
    fixer: 'k8s_resources',
    summary: pr.title,
    cause: rec.summary,
    confidence: manifest ? (rec.confidence >= 0.7 ? 'high' : 'medium') : 'low',
    at: { path: changes[0]!.path, line: null },
    changes,
    tests: 'After the rollout, Opsvorn compares OOM kills, throttling, restarts, latency and error rate with the period before and alerts on a regression.',
    notes: pr.warnings,
  };
}

// ---------------------------------------------------------------- dependency upgrades

function cmpVersion(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split(/[.+-]/);
  const pb = b.replace(/^v/, '').split(/[.+-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0';
    const y = pb[i] ?? '0';
    const nx = Number(x);
    const ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      if (nx !== ny) return nx - ny;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const pyName = (s: string) => s.toLowerCase().replace(/[-_.]+/g, '-');

/** Bumps one package in a manifest; null when the manifest does not pin it below the fixed version. */
export function bumpManifest(path: string, text: string, pkg: string, fixed: string): { text: string; from: string; to: string } | null {
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (base === 'package.json') {
    const re = new RegExp(`("${esc(pkg)}"\\s*:\\s*")([~^]|>=|=)?(\\d[^"]*)(")`, 'g');
    let out: { text: string; from: string; to: string } | null = null;
    const next = text.replace(re, (all, a: string, op: string | undefined, ver: string, z: string) => {
      if (cmpVersion(ver, fixed) >= 0) return all;
      out = { text: '', from: `${op ?? ''}${ver}`, to: `${op ?? ''}${fixed}` };
      return `${a}${op ?? ''}${fixed}${z}`;
    });
    return out ? { ...(out as { from: string; to: string }), text: next } : null;
  }
  if (/^requirements.*\.txt$/.test(base)) {
    let out: { from: string; to: string } | null = null;
    const next = text
      .split('\n')
      .map((l) => {
        const m = /^(\s*)([A-Za-z0-9][\w.-]*)(\[[^\]]*\])?\s*(==|>=|~=)\s*([\w.]+)(.*)$/.exec(l);
        if (!m || pyName(m[2]!) !== pyName(pkg) || cmpVersion(m[5]!, fixed) >= 0) return l;
        out = { from: `${m[4]}${m[5]}`, to: `${m[4]}${fixed}` };
        return `${m[1]}${m[2]}${m[3] ?? ''}${m[4]}${fixed}${m[6]}`;
      })
      .join('\n');
    return out ? { ...(out as { from: string; to: string }), text: next } : null;
  }
  if (base === 'go.mod') {
    const want = fixed.startsWith('v') ? fixed : `v${fixed}`;
    const re = new RegExp(`^(\\s*(?:require\\s+)?${esc(pkg)}\\s+)(v[\\w.+-]+)`, 'm');
    const m = re.exec(text);
    if (!m || cmpVersion(m[2]!, want) >= 0) return null;
    return { text: text.slice(0, m.index) + m[1] + want + text.slice(m.index + m[0].length), from: m[2]!, to: want };
  }
  if (base === 'pom.xml') {
    const artifact = pkg.includes(':') ? pkg.split(':')[1]! : pkg;
    const re = new RegExp(`(<artifactId>${esc(artifact)}</artifactId>\\s*<version>)([^<$]+)(</version>)`);
    const m = re.exec(text);
    if (!m || cmpVersion(m[2]!, fixed) >= 0) return null;
    return { text: text.slice(0, m.index) + m[1] + fixed + m[3] + text.slice(m.index + m[0].length), from: m[2]!, to: fixed };
  }
  return null;
}

const MANIFESTS: Record<string, RegExp> = {
  npm: /(?:^|\/)package\.json$/,
  pypi: /(?:^|\/)requirements[^/]*\.txt$/,
  pip: /(?:^|\/)requirements[^/]*\.txt$/,
  go: /(?:^|\/)go\.mod$/,
  golang: /(?:^|\/)go\.mod$/,
  maven: /(?:^|\/)pom\.xml$/,
};

const LOCK_HINT: Record<string, string> = {
  npm: 'npm install (or pnpm install / yarn)',
  pypi: 'pip-compile, or pip install -r',
  pip: 'pip-compile, or pip install -r',
  go: 'go mod tidy',
  golang: 'go mod tidy',
  maven: 'mvn -U verify',
};

async function dependencyBump(input: FixInput): Promise<FixResult | null> {
  const f = input.evidence.finding;
  if (!f?.package || !f.fixedVersion) return null;
  const eco = (f.ecosystem ?? '').toLowerCase();
  const patterns = eco && MANIFESTS[eco] ? [MANIFESTS[eco]!] : Object.values(MANIFESTS);
  const candidates: string[] = [];
  const named = f.file ? mapPath(input, f.file) ?? f.file : null;
  if (named && patterns.some((p) => p.test(named))) candidates.push(named);
  if (input.index) {
    const all = [...input.index.paths].filter((p) => patterns.some((re) => re.test(p)) && !/(?:^|\/)(?:node_modules|vendor|third_party)\//.test(p));
    const near = named ? dirOf(named) : '';
    all.sort((a, b) => Number(dirOf(b) === near) - Number(dirOf(a) === near) || a.split('/').length - b.split('/').length);
    candidates.push(...all.slice(0, 20));
  }
  const changes: FixChange[] = [];
  let from = '';
  let to = '';
  for (const path of [...new Set(candidates)]) {
    const before = await input.read(path);
    if (before === null) continue;
    const res = bumpManifest(path, before, f.package, f.fixedVersion);
    if (!res) continue;
    changes.push({ path, before, after: res.text });
    from = res.from;
    to = res.to;
    if (changes.length >= 3) break;
  }
  if (!changes.length) return null;
  const lock = LOCK_HINT[eco] ?? 'the package manager';
  return {
    fixer: 'dependency_bump',
    summary: `Upgrade ${f.package} to ${f.fixedVersion}${f.cve ? ` (${f.cve})` : ''}`,
    cause: `${code(`${f.package}@${f.version ?? from}`)} is affected by ${f.cve ?? f.rule}${f.message ? `: ${f.message}` : ''}. ${f.fixedVersion} fixes it.`,
    confidence: 'high',
    at: { path: changes[0]!.path, line: null },
    changes,
    tests: 'Let CI run the full test suite: a dependency upgrade can change behaviour anywhere the package is used.',
    notes: [`Lockfiles are on the denied list: regenerate them on this branch with ${lock} so the upgrade takes effect.`, `${from} → ${to}`],
  };
}

// ---------------------------------------------------------------- flaky test retry

type Framework = 'vitest' | 'jest' | 'mocha' | 'pytest';

async function testFramework(input: FixInput, path: string, text: string): Promise<Framework | null> {
  if (/\.py$/.test(path)) return 'pytest';
  if (/from\s+['"]vitest['"]|require\(['"]vitest['"]\)/.test(text)) return 'vitest';
  if (/@jest\/globals|\bjest\.(?:fn|mock|spyOn|retryTimes)\b/.test(text)) return 'jest';
  if (/from\s+['"]mocha['"]|\bthis\.(?:timeout|retries)\(/.test(text)) return 'mocha';
  const pkg = await input.read('package.json');
  if (pkg) {
    if (/"vitest"\s*:/.test(pkg)) return 'vitest';
    if (/"jest"\s*:/.test(pkg)) return 'jest';
    if (/"mocha"\s*:/.test(pkg)) return 'mocha';
  }
  return null;
}

export function addRetry(text: string, framework: Framework, name: string): { text: string; line: number } | null {
  const lines = text.split('\n');
  const last = name.split(/\s+>\s+|\s+›\s+/).pop()!.trim();
  if (framework === 'pytest') {
    const fn = last.replace(/\[.*\]$/, '').split('::').pop()!;
    const idx = lines.findIndex((l) => new RegExp(`^\\s*(?:async\\s+)?def\\s+${esc(fn)}\\s*\\(`).test(l));
    if (idx < 0) return null;
    const ind = indentOf(lines[idx]!);
    let top = idx;
    while (top > 0 && /^\s*@/.test(lines[top - 1]!)) top--;
    if (lines.slice(top, idx).some((l) => /pytest\.mark\.flaky/.test(l))) return null;
    lines.splice(top, 0, `${ind}@pytest.mark.flaky(reruns=2)`);
    if (!/^\s*import pytest\b|^\s*from pytest\b/m.test(text)) {
      const firstImport = lines.findIndex((l) => /^(?:import|from)\s/.test(l));
      lines.splice(firstImport < 0 ? 0 : firstImport, 0, 'import pytest');
      return { text: lines.join('\n'), line: top + 2 };
    }
    return { text: lines.join('\n'), line: top + 1 };
  }
  const decl = new RegExp(`^(\\s*)((?:it|test)(?:\\.\\w+)?)\\(\\s*(['"\`])${esc(last)}\\3\\s*,\\s*`);
  const idx = lines.findIndex((l) => decl.test(l));
  if (idx < 0) return null;
  const line = lines[idx]!;
  const m = decl.exec(line)!;
  if (framework === 'vitest') {
    if (/^\s*\{[^}]*\bretry\b/.test(line.slice(m[0].length))) return null;
    lines[idx] = `${line.slice(0, m[0].length)}{ retry: 2 }, ${line.slice(m[0].length)}`;
    return { text: lines.join('\n'), line: idx + 1 };
  }
  if (framework === 'jest') {
    if (/jest\.retryTimes\(/.test(text)) return null;
    lines.splice(idx, 0, `${m[1]}jest.retryTimes(2, { logErrorsBeforeRetry: true });`);
    return { text: lines.join('\n'), line: idx + 1 };
  }
  // mocha: this.retries() needs a function, not an arrow.
  const rest = line.slice(m[0].length);
  if (!/^(?:async\s+)?function\b[^{]*\{\s*$/.test(rest)) return null;
  lines.splice(idx + 1, 0, `${m[1]}  this.retries(2);`);
  return { text: lines.join('\n'), line: idx + 2 };
}

async function flakyRetry(input: FixInput): Promise<FixResult | null> {
  const e = input.evidence;
  const t = e.test;
  if (!t || (e.problem !== 'flaky_test' && !(e.problem === 'test_failure' && t.flakes > 0))) return null;
  const path = t.file ? (mapPath(input, t.file) ?? t.file) : null;
  if (!path) return null;
  const before = await input.read(path);
  if (before === null) return null;
  const framework = await testFramework(input, path, before);
  if (!framework) return null;
  const res = addRetry(before, framework, t.name);
  if (!res) return null;
  const how = { vitest: '{ retry: 2 }', jest: 'jest.retryTimes(2)', mocha: 'this.retries(2)', pytest: '@pytest.mark.flaky(reruns=2)' }[framework];
  const notes = ['A retry keeps the pipeline green; it does not fix the flake. Its history stays in CI visibility so the real cause can be found.'];
  if (framework === 'pytest') notes.push('@pytest.mark.flaky needs the pytest-rerunfailures plugin.');
  if (framework === 'jest') notes.push('jest.retryTimes applies to every test in the file that runs after it, and needs the jest-circus runner (the default since Jest 27).');
  return {
    fixer: 'flaky_retry',
    summary: `Retry the flaky test "${t.name}" up to twice`,
    cause: `${code(t.name)} passed and failed on the same code: ${t.flakes} flaky run${t.flakes === 1 ? '' : 's'}${t.flakeRate !== null ? ` (${Math.round(t.flakeRate * 100)}% of runs)` : ''}${t.lastError ? `, last failing with ${code(t.lastError.split('\n')[0]!.slice(0, 160))}` : ''}.`,
    confidence: 'medium',
    at: { path, line: res.line },
    changes: [{ path, before, after: res.text }],
    tests: null,
    notes: [`Adds ${how}.`, ...notes],
  };
}

// ---------------------------------------------------------------- running them

const FIXERS: Array<{ id: AutofixFixer; run: (i: FixInput) => Promise<FixResult | null> }> = [
  { id: 'missing_await', run: missingAwait },
  { id: 'off_by_one', run: offByOne },
  { id: 'null_guard', run: nullGuard },
  { id: 'n_plus_one', run: nPlusOne },
  { id: 'index_migration', run: indexMigration },
  { id: 'k8s_resources', run: k8sResources },
  { id: 'dependency_bump', run: dependencyBump },
  { id: 'flaky_retry', run: flakyRetry },
];

/** The first offline fixer that produces a change; errors in one fixer do not stop the others. */
export async function runFixers(input: FixInput, onError?: (fixer: AutofixFixer, err: unknown) => void): Promise<FixResult | null> {
  for (const f of FIXERS) {
    try {
      const res = await f.run(input);
      if (res && res.changes.some((c) => c.before !== c.after)) return res;
    } catch (err) {
      onError?.(f.id, err);
    }
  }
  return null;
}

/** Turns file changes into the patch shown, validated and committed. */
export function buildPatch(r: Pick<FixResult, 'fixer' | 'summary' | 'changes' | 'tests' | 'notes'>, via: AutofixVia): AutofixPatch {
  const files: AutofixFileChange[] = r.changes
    .filter((c) => c.before !== c.after)
    .map((c) => {
      const { additions, deletions } = countChanges(c.before, c.after);
      return {
        path: c.path,
        status: c.before === null ? 'added' : c.after === null ? 'deleted' : 'modified',
        before: c.before,
        after: c.after,
        additions,
        deletions,
        language: languageOf(c.path),
      };
    });
  return {
    fixer: r.fixer,
    via,
    summary: r.summary,
    diff: files.map((f) => unifiedDiff(f.path, f.before, f.after)).join(''),
    files,
    additions: files.reduce((s, f) => s + f.additions, 0),
    deletions: files.reduce((s, f) => s + f.deletions, 0),
    tests: r.tests,
    notes: r.notes,
  };
}
