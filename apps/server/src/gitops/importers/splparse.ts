// Parsers for Splunk's search language: the pipeline, search terms, eval expressions, the arguments
// of stats and its relatives, and relative times.

import type { Compare } from './columns';
import { Untranslatable } from './promparse';

const unsupported = (message: string) => new Untranslatable(message);

// ---------------------------------------------------------------- times

const UNIT_SECONDS: Array<[RegExp, number]> = [
  [/^(s|secs?|seconds?)$/, 1],
  [/^(m|mins?|minutes?)$/, 60],
  [/^(h|hrs?|hours?)$/, 3600],
  [/^(d|days?)$/, 86_400],
  [/^(w\d?|weeks?)$/, 7 * 86_400],
  [/^(mon|months?)$/, 30 * 86_400],
  [/^(q|qtrs?|quarters?)$/, 90 * 86_400],
  [/^(y|yrs?|years?)$/, 365 * 86_400],
];
const unitSeconds = (unit: string) => UNIT_SECONDS.find(([re]) => re.test(unit.toLowerCase()))?.[1];

/** A time span such as `5m` or `1mon`, in seconds. */
export function splDuration(text: string): number | null {
  const m = /^(\d*)([a-z]+)$/i.exec(text.trim());
  const unit = m && unitSeconds(m[2]!);
  return unit ? Number(m[1] || 1) * unit : null;
}

/** The seconds between two relative times such as `-15m@m` and `now`, or null when they aren't relative. */
export function splRange(earliest: string, latest: string): number | null {
  const read = (text: string) => {
    const m = /^(?:rt)?(?:(?:([+-]?)(\d*)([a-z]+))?(?:@([a-z]+\d?))?|now)$/i.exec(text.trim() === 'now' ? '' : text.trim());
    if (!m) return null;
    const unit = m[3] ? unitSeconds(m[3]) : 0;
    const snap = m[4] ? unitSeconds(m[4]) : 0;
    if (unit === undefined || snap === undefined) return null;
    return { ago: (m[1] === '+' ? -1 : 1) * unit * Number(m[2] || 1), snap };
  };
  const from = read(earliest);
  const to = read(latest || 'now');
  if (!from || !to) return null;
  return from.ago - to.ago || from.snap || null;
}

// ---------------------------------------------------------------- the pipeline

export interface Macro {
  args: string[];
  definition: string;
  /** Its definition is an eval expression that returns the text. */
  calculated: boolean;
}
export type Macros = Map<string, Macro>;

/** Splits at a character outside quotes and brackets. */
export function splitOutside(text: string, sep: string, brackets = '([{'): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (brackets.includes(c)) depth++;
    else if (depth && ')]}'.includes(c)) depth--;
    else if (c === sep && !depth) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

export const unquoteSpl = (text: string): string => {
  const t = text.trim();
  if (t.length > 1 && t[0] === '"' && t.endsWith('"')) return t.slice(1, -1).replace(/\\(["\\])/g, '$1');
  return t.length > 1 && t[0] === "'" && t.endsWith("'") ? t.slice(1, -1) : t;
};

export function expandMacros(text: string, macros: Macros, depth = 0): string {
  return text.replace(/`([^`]+)`/g, (all, call: string) => {
    // Regular expressions and texts may hold backticks that aren't macros.
    const m = /^\s*([\w:.-]+)\s*(?:\(([\s\S]*)\))?\s*$/.exec(call);
    if (!m) return all;
    const name = m[1]!;
    if (name === 'comment') return '';
    const args = m[2] === undefined ? [] : splitOutside(m[2], ',').map(unquoteSpl);
    const macro = macros.get(args.length ? `${name}(${args.length})` : name);
    if (!macro) throw unsupported(`it uses the macro \`${name}\`, which isn't in the files (add macros.conf to the import)`);
    if (macro.calculated) throw unsupported(`the macro \`${name}\` calculates its text`);
    if (depth > 9) throw unsupported('its macros call each other');
    const body = macro.definition.replace(/\$([\w-]+)\$/g, (whole, arg: string) => args[macro.args.indexOf(arg)] ?? whole);
    return expandMacros(body, macros, depth + 1);
  });
}

/** The commands of a search, without comments. The first one is the base search when it names no command. */
export function splCommands(text: string, macros: Macros): string[] {
  const plain = expandMacros(text.replace(/```[\s\S]*?```/g, ' '), macros);
  const parts = splitOutside(plain, '|').map((p) => p.trim());
  if (!parts[0]) parts.shift();
  else if (!/^search\s/i.test(parts[0])) parts[0] = `search ${parts[0]}`;
  return parts.filter(Boolean);
}

// ---------------------------------------------------------------- search terms

export type Term =
  | { t: 'and' | 'or'; items: Term[] }
  | { t: 'not'; item: Term }
  | { t: 'cmp'; field: string; op: Compare; value: string }
  | { t: 'in'; field: string; values: string[] }
  | { t: 'text'; value: string };

type Token = { k: '(' | ')' | ',' } | { k: 'op'; v: Compare } | { k: 'text' | 'word'; v: string };

function searchTokens(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '(' || c === ')' || c === ',') {
      out.push({ k: c });
      i++;
      continue;
    }
    if (c === '[') throw unsupported('it contains another search in square brackets');
    if (c === '"') {
      let value = '';
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\' && /["\\]/.test(text[i + 1] ?? '')) i++;
        value += text[i];
      }
      i++;
      out.push({ k: 'text', v: value });
      continue;
    }
    const op = /^(!=|<=|>=|==|[=<>])/.exec(text.slice(i, i + 2))?.[1];
    if (op) {
      out.push({ k: 'op', v: (op === '==' ? '=' : op) as Compare });
      i += op.length;
      while (/\s/.test(text[i] ?? '')) i++;
      if (text[i] !== undefined && !'"('.includes(text[i]!)) {
        const value = /^[^\s()]+/.exec(text.slice(i))?.[0] ?? '';
        if (value.startsWith('[')) throw unsupported('it contains another search in square brackets');
        out.push({ k: 'word', v: value.replace(/\\(["\\])/g, '$1') });
        i += value.length;
      }
      continue;
    }
    const word = /^(?:'[^']*'|(?!!=)[^\s()",=<>[])+/.exec(text.slice(i))?.[0];
    if (!word) throw unsupported(`"${text.slice(i, i + 20)}" can't be read`);
    i += word.length;
    if (/^(TERM|CASE)$/.test(word) && text[i] === '(') {
      const end = text.indexOf(')', i);
      out.push({ k: 'text', v: unquoteSpl(text.slice(i + 1, end < 0 ? undefined : end)) });
      i = end < 0 ? text.length : end + 1;
    } else out.push({ k: 'word', v: word });
  }
  return out;
}

/** The terms of a base search or `search` command. OR binds more tightly than the AND between terms. */
export function parseSearchTerms(text: string): Term {
  const toks = searchTokens(text);
  let i = 0;
  const keyword = (word: string) => {
    const t = toks[i];
    return t?.k === 'word' && t.v.toUpperCase() === word && toks[i + 1]?.k !== 'op';
  };
  const and = (): Term => {
    const items: Term[] = [];
    while (i < toks.length && toks[i]!.k !== ')') {
      if (toks[i]!.k === ',' || keyword('AND')) i++;
      else items.push(or());
    }
    return items.length === 1 ? items[0]! : { t: 'and', items };
  };
  const or = (): Term => {
    const items = [unary()];
    while (keyword('OR')) {
      i++;
      items.push(unary());
    }
    return items.length === 1 ? items[0]! : { t: 'or', items };
  };
  const unary = (): Term => {
    if (keyword('NOT')) {
      i++;
      return { t: 'not', item: unary() };
    }
    const t = toks[i++];
    if (!t) throw unsupported('the search ends too early');
    if (t.k === '(') {
      const inner = and();
      if (toks[i++]?.k !== ')') throw unsupported('a bracket of the search is not closed');
      return inner;
    }
    const next = toks[i];
    const list = next?.k === 'word' && next.v.toUpperCase() === 'IN' && toks[i + 1]?.k === '(';
    if (t.k === 'text' && next?.k !== 'op' && !list) return { t: 'text', value: t.v };
    if (t.k !== 'word' && t.k !== 'text') throw unsupported('the search has a comparison without a field');
    const field = unquoteSpl(t.v);
    if (next?.k === 'op') {
      const value = toks[++i];
      if (value?.k !== 'word' && value?.k !== 'text') throw unsupported(`the search compares ${field} with nothing`);
      i++;
      return { t: 'cmp', field, op: next.v, value: value.v };
    }
    if (list) {
      const values: string[] = [];
      for (i += 2; toks[i] && toks[i]!.k !== ')'; i++) {
        const value = toks[i]!;
        if (value.k === 'word' || value.k === 'text') values.push(value.v);
      }
      i++;
      return { t: 'in', field, values };
    }
    return { t: 'text', value: t.v };
  };
  const out = and();
  if (i < toks.length) throw unsupported('a bracket of the search is not opened');
  return out;
}

// ---------------------------------------------------------------- eval expressions

export type Expr =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'field'; name: string }
  | { t: 'call'; fn: string; args: Expr[] }
  | { t: 'neg' | 'not'; arg: Expr }
  /** A term of a `search` command. */
  | { t: 'term'; term: Term }
  | { t: 'bin'; op: string; left: Expr; right: Expr };

const EVAL_TOKEN = /\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+)?)|"((?:[^"\\]|\\[\s\S])*)"|('[^']*')|([A-Za-z_@\uE000][\w@:\uE000\uE001]*(?:\{\})?)|(==|!=|<=|>=|[-+*/%.=<>(),]))/iy;
const LEVELS: string[][] = [['or'], ['and'], ['=', '==', '!=', '<', '<=', '>', '>=', 'like', 'in'], ['.'], ['+', '-'], ['*', '/', '%']];

/** An expression of `eval`, `where` or `count(eval(…))`. AND binds more tightly than OR. */
export function parseEval(text: string): Expr {
  const toks: Array<{ k: 'num' | 'str' | 'name' | 'quoted' | 'op'; v: string }> = [];
  EVAL_TOKEN.lastIndex = 0;
  while (text.slice(EVAL_TOKEN.lastIndex).trim()) {
    const from = EVAL_TOKEN.lastIndex;
    const m = EVAL_TOKEN.exec(text);
    if (!m) throw unsupported(`"${text.slice(from).trim().slice(0, 20)}" can't be read`);
    if (m[1] !== undefined) toks.push({ k: 'num', v: m[1] });
    else if (m[2] !== undefined) toks.push({ k: 'str', v: m[2].replace(/\\(["\\])/g, '$1') });
    else if (m[3] !== undefined) toks.push({ k: 'quoted', v: m[3].slice(1, -1) });
    else if (m[4] !== undefined) toks.push(/^(and|or|not|xor|like|in)$/i.test(m[4]) ? { k: 'op', v: m[4].toLowerCase() } : { k: 'name', v: m[4] });
    else toks.push({ k: 'op', v: m[5]! });
  }
  let i = 0;
  const isOp = (v: string) => toks[i]?.k === 'op' && toks[i]!.v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw unsupported(`the expression "${text.trim().slice(0, 80)}" can't be read`);
    i++;
  };
  const args = (): Expr[] => {
    const out: Expr[] = [];
    while (!isOp(')')) {
      if (out.length) expect(',');
      out.push(level(0));
    }
    i++;
    return out;
  };
  const level = (n: number): Expr => {
    if (n === 2 && isOp('not')) {
      i++;
      return { t: 'not', arg: level(2) };
    }
    if (n === LEVELS.length) return unary();
    let left = level(n + 1);
    while (toks[i]?.k === 'op' && LEVELS[n]!.includes(toks[i]!.v)) {
      const op = toks[i++]!.v;
      if (op === 'in') {
        expect('(');
        left = { t: 'call', fn: 'in', args: [left, ...args()] };
      } else left = { t: 'bin', op: op === '==' ? '=' : op, left, right: level(n + 1) };
    }
    if (isOp('xor')) throw unsupported('it uses XOR');
    return left;
  };
  const unary = (): Expr => {
    if (isOp('-')) {
      i++;
      const arg = unary();
      return arg.t === 'num' ? { t: 'num', v: -arg.v } : { t: 'neg', arg };
    }
    if (isOp('+')) i++;
    if (isOp('(')) {
      i++;
      const inner = level(0);
      expect(')');
      return inner;
    }
    const tok = toks[i++];
    if (tok?.k === 'num') return { t: 'num', v: Number(tok.v) };
    if (tok?.k === 'str') return { t: 'str', v: tok.v };
    if (tok?.k === 'quoted') return { t: 'field', name: tok.v };
    if (tok?.k === 'op' && (tok.v === 'like' || tok.v === 'in') && isOp('(')) {
      i++;
      return { t: 'call', fn: tok.v, args: args() };
    }
    if (tok?.k !== 'name') throw unsupported(`the expression "${text.trim().slice(0, 80)}" can't be read`);
    if (!isOp('(')) return { t: 'field', name: tok.v };
    i++;
    return { t: 'call', fn: tok.v.toLowerCase(), args: args() };
  };
  const out = level(0);
  if (i < toks.length) throw unsupported(`the expression "${text.trim().slice(0, 80)}" can't be read`);
  return out;
}

/** `a=x, b=y` of an `eval` command. */
export function parseAssignments(text: string): Array<{ name: string; value: string }> {
  return splitOutside(text, ',').flatMap((part) => {
    const m = /^\s*("[^"]+"|'[^']+'|[^\s=]+)\s*=\s*([\s\S]+)$/.exec(part);
    return m ? [{ name: unquoteSpl(m[1]!), value: m[2]! }] : [];
  });
}

/** `a AS b, "c d" AS e` of a `rename` command. */
export function parseRenames(text: string): Array<{ from: string; to: string }> {
  return [...text.matchAll(/("[^"]*"|'[^']*'|[^\s,]+)\s+as\s+("[^"]*"|'[^']*'|[^\s,]+)/gi)].map((m) => ({ from: unquoteSpl(m[1]!), to: unquoteSpl(m[2]!) }));
}

// ---------------------------------------------------------------- stats and its relatives

export interface AggCall {
  fn: string;
  arg?: string;
  /** What later commands call the column. */
  name: string;
}
export interface AggCommand {
  calls: AggCall[];
  by: string[];
  over?: string;
  options: Record<string, string>;
  where?: string;
  /** Words before the first function, such as the number in `top 5 uri`. */
  plain: string[];
}

const OPTION = /^(span|bins|limit|useother|usenull|otherstr|nullstr|cont|partial|minspan|aligntime|agg|sep|format|fixedrange|allnum|delim|partitions|dedup_splitvals|prestats|summariesonly|allow_old_summaries|chunk_size|fillnull_value|local|backfill|append|start|end|showperc|showcount|countfield|percentfield|every|update_period|include_reduced_buckets)=(.*)$/i;

/** Words separated by spaces or commas, outside quotes and parentheses, and where they start. */
export function splWords(text: string): Array<{ text: string; at: number }> {
  const out: Array<{ text: string; at: number }> = [];
  let depth = 0;
  let quote = '';
  let start = -1;
  const end = (i: number) => {
    if (start >= 0) out.push({ text: text.slice(start, i), at: start });
    start = -1;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (!depth && (/\s/.test(c) || c === ',')) {
      end(i);
      continue;
    }
    if (start < 0) start = i;
    if (c === '"' || (c === "'" && (i === start || depth))) quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
  }
  end(text.length);
  return out;
}

export function parseAggregation(input: string): AggCommand {
  const out: AggCommand = { calls: [], by: [], options: {}, plain: [] };
  let text = input.replace(/\s*=\s*(?=\S)/g, (m, at: number) => (OPTION.test(`${/(\w+)$/.exec(input.slice(0, at))?.[1] ?? ''}=x`) ? '=' : m));
  const where = splWords(text).find((w) => /^where$/i.test(w.text));
  if (where) {
    const rest = text.slice(where.at + 5);
    const by = splWords(rest).find((w) => /^(by|groupby)$/i.test(w.text));
    out.where = (by ? rest.slice(0, by.at) : rest).replace(/\b(\w+)=(\S+)/g, (m, name: string, value: string) => {
      if (!OPTION.test(m)) return m;
      out.options[name.toLowerCase()] = value;
      return '';
    });
    text = `${text.slice(0, where.at)} ${by ? rest.slice(by.at) : ''}`;
  }
  let mode: 'calls' | 'by' | 'over' | 'as' = 'calls';
  for (const { text: word } of splWords(text)) {
    const option = OPTION.exec(word);
    if (option) out.options[option[1]!.toLowerCase()] = unquoteSpl(option[2]!);
    else if (/^(by|groupby)$/i.test(word) && mode !== 'as') mode = 'by';
    else if (/^over$/i.test(word) && mode !== 'as') mode = 'over';
    else if (/^as$/i.test(word) && mode === 'calls' && out.calls.length) mode = 'as';
    else if (mode === 'as') {
      out.calls[out.calls.length - 1]!.name = unquoteSpl(word);
      mode = 'calls';
    } else if (mode === 'by') out.by.push(unquoteSpl(word));
    else if (mode === 'over') out.over = unquoteSpl(word);
    else {
      const m = /^([a-z_]\w*)\s*\(([\s\S]*)\)$/i.exec(word);
      if (m) out.calls.push({ fn: m[1]!.toLowerCase(), arg: m[2]!.trim() || undefined, name: word });
      else if (word.startsWith('(') && out.calls.length && !out.calls[out.calls.length - 1]!.arg) {
        const last = out.calls[out.calls.length - 1]!;
        Object.assign(last, { arg: word.slice(1, -1).trim() || undefined, name: `${last.name}${word}` });
      } else if (/^[a-z]\w*$/i.test(word)) out.calls.push({ fn: word.toLowerCase(), name: word });
      else out.plain.push(unquoteSpl(word));
    }
  }
  return out;
}
