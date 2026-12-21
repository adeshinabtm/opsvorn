// A regular-expression matcher that runs in linear time, used by `matches()` in app expressions.
// Patterns compile to a Thompson NFA that is simulated over the input one character at a time
// (a Pike VM without captures), so no pattern can backtrack catastrophically: the work is at most
// input length × program size, and the caller's step budget is charged as it goes. It supports
// the usual JavaScript syntax (classes, escapes, groups, alternation, greedy and lazy quantifiers,
// anchors, word boundaries and the i, m and s flags) except backreferences and lookarounds.

export class RegexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegexError';
  }
}

type Assertion = '^' | '$' | 'b' | 'B';
type CharTest = (c: string) => boolean;

type Re =
  | { k: 'empty' }
  | { k: 'char'; test: CharTest }
  | { k: 'assert'; a: Assertion }
  | { k: 'cat'; items: Re[] }
  | { k: 'alt'; items: Re[] }
  | { k: 'rep'; item: Re; min: number; max: number };

type Inst = { op: 'char'; test: CharTest } | { op: 'split'; x: number; y: number } | { op: 'jmp'; x: number } | { op: 'assert'; a: Assertion } | { op: 'match' };

export interface RegexProgram {
  prog: Inst[];
  multiline: boolean;
}

export const REGEX_LIMITS = { pattern: 500, program: 4000, repeat: 100 };

const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);
const isWordChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);
const isDigit: CharTest = (c) => c >= '0' && c <= '9';
const isSpace: CharTest = (c) => /\s/.test(c);
const not =
  (t: CharTest): CharTest =>
  (c) =>
    !t(c);
const CLASS_ESCAPES: Record<string, CharTest | undefined> = { d: isDigit, D: not(isDigit), w: isWordChar, W: not(isWordChar), s: isSpace, S: not(isSpace) };
const SIMPLE_ESCAPES: Record<string, string | undefined> = { n: '\n', r: '\r', t: '\t', f: '\f', v: '\v', '0': '\0' };

class PatternParser {
  private i = 0;
  constructor(
    private src: string,
    private ignoreCase: boolean,
    private dotAll: boolean,
  ) {}

  parse(): Re {
    const re = this.alt();
    if (this.i < this.src.length) throw new RegexError(this.src[this.i] === ')' ? 'Unmatched ")"' : `Unexpected "${this.src[this.i]}"`);
    return re;
  }

  private alt(): Re {
    const items = [this.cat()];
    while (this.src[this.i] === '|') {
      this.i++;
      items.push(this.cat());
    }
    return items.length === 1 ? items[0]! : { k: 'alt', items };
  }

  private cat(): Re {
    const items: Re[] = [];
    while (this.i < this.src.length && this.src[this.i] !== '|' && this.src[this.i] !== ')') {
      const atom = this.atom();
      items.push(this.quantified(atom));
    }
    return items.length === 1 ? items[0]! : items.length === 0 ? { k: 'empty' } : { k: 'cat', items };
  }

  private quantified(atom: Re): Re {
    const c = this.src[this.i];
    let min: number;
    let max: number;
    if (c === '*' || c === '+' || c === '?') {
      this.i++;
      [min, max] = c === '*' ? [0, Infinity] : c === '+' ? [1, Infinity] : [0, 1];
    } else if (c === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.i));
      if (!m) return atom;
      this.i += m[0].length;
      min = Number(m[1]);
      max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3]);
      if (max < min) throw new RegexError('Numbers out of order in {} quantifier');
      if (min > REGEX_LIMITS.repeat || (max !== Infinity && max > REGEX_LIMITS.repeat)) throw new RegexError(`Repeat counts above ${REGEX_LIMITS.repeat} are not supported`);
    } else return atom;
    if (atom.k === 'assert') throw new RegexError('Nothing to repeat');
    if (this.src[this.i] === '?') this.i++; // lazy and greedy match the same set of strings
    if (/^(?:[*+?]|\{\d+(?:,\d*)?\})/.test(this.src.slice(this.i))) throw new RegexError('Nothing to repeat');
    return atom.k === 'empty' ? atom : { k: 'rep', item: atom, min, max };
  }

  private literal(ch: string): Re {
    if (!this.ignoreCase) return { k: 'char', test: (c) => c === ch };
    const lo = ch.toLowerCase();
    const up = ch.toUpperCase();
    return { k: 'char', test: (c) => c === ch || c === lo || c === up || c.toLowerCase() === lo };
  }

  private atom(): Re {
    const c = this.src[this.i++]!;
    switch (c) {
      case '(': {
        if (this.src[this.i] === '?') {
          const rest = this.src.slice(this.i);
          if (rest.startsWith('?:')) this.i += 2;
          else if (/^\?<[A-Za-z_$][\w$]*>/.test(rest)) this.i += /^\?<[A-Za-z_$][\w$]*>/.exec(rest)![0].length;
          else if (/^\?(=|!|<=|<!)/.test(rest)) throw new RegexError('Lookahead and lookbehind are not supported');
          else throw new RegexError('Invalid group');
        }
        const inner = this.alt();
        if (this.src[this.i] !== ')') throw new RegexError('Unterminated group');
        this.i++;
        return inner;
      }
      case ')':
        throw new RegexError('Unmatched ")"');
      case '[':
        return this.charClass();
      case '.':
        return { k: 'char', test: this.dotAll ? () => true : (ch) => !LINE_TERMINATORS.has(ch) };
      case '^':
        return { k: 'assert', a: '^' };
      case '$':
        return { k: 'assert', a: '$' };
      case '*':
      case '+':
      case '?':
        throw new RegexError('Nothing to repeat');
      case '\\':
        return this.escape();
      default:
        return this.literal(c);
    }
  }

  /** An escape after the backslash, outside a character class. */
  private escape(): Re {
    if (this.i >= this.src.length) throw new RegexError('\\ at end of pattern');
    const c = this.src[this.i++]!;
    switch (c) {
      case 'b':
        return { k: 'assert', a: 'b' };
      case 'B':
        return { k: 'assert', a: 'B' };
      case 'k':
        throw new RegexError('Backreferences are not supported');
    }
    if (/[1-9]/.test(c)) throw new RegexError('Backreferences are not supported');
    const cls = CLASS_ESCAPES[c];
    return cls ? { k: 'char', test: cls } : this.literal(this.escapedChar(c));
  }

  private escapedChar(c: string): string {
    const simple = SIMPLE_ESCAPES[c];
    if (simple !== undefined) return simple;
    const hex = c === 'x' ? /^[0-9a-fA-F]{2}/.exec(this.src.slice(this.i)) : c === 'u' ? /^[0-9a-fA-F]{4}/.exec(this.src.slice(this.i)) : null;
    if (!hex) return c;
    this.i += hex[0].length;
    return String.fromCharCode(parseInt(hex[0], 16));
  }

  /** One member of a character class: a character (which may start a range) or a class escape. */
  private classAtom(): { ch: string } | { test: CharTest } {
    const c = this.src[this.i++]!;
    if (c !== '\\') return { ch: c };
    if (this.i >= this.src.length) throw new RegexError('\\ at end of pattern');
    const e = this.src[this.i++]!;
    if (e === 'b') return { ch: '\b' };
    if (e === 'B') throw new RegexError('Invalid escape \\B in a character class');
    if (/[1-9]/.test(e)) throw new RegexError('Octal escapes are not supported');
    const cls = CLASS_ESCAPES[e];
    return cls ? { test: cls } : { ch: this.escapedChar(e) };
  }

  private charClass(): Re {
    let negate = false;
    if (this.src[this.i] === '^') {
      negate = true;
      this.i++;
    }
    if (this.src[this.i] === ']') {
      // `[]` matches nothing and `[^]` matches anything, as in JavaScript.
      this.i++;
      return { k: 'char', test: () => negate };
    }
    const tests: CharTest[] = [];
    const ranges: Array<[string, string]> = [];
    for (;;) {
      if (this.i >= this.src.length) throw new RegexError('Unterminated character class');
      if (this.src[this.i] === ']') {
        this.i++;
        break;
      }
      const lo = this.classAtom();
      if ('test' in lo) {
        tests.push(lo.test);
        continue;
      }
      if (this.src[this.i] === '-' && this.i + 1 < this.src.length && this.src[this.i + 1] !== ']') {
        this.i++;
        const hi = this.classAtom();
        if ('test' in hi) {
          // `[a-\d]` is "a", "-" or a digit, as in JavaScript.
          ranges.push([lo.ch, lo.ch], ['-', '-']);
          tests.push(hi.test);
          continue;
        }
        if (hi.ch < lo.ch) throw new RegexError('Range out of order in character class');
        ranges.push([lo.ch, hi.ch]);
      } else ranges.push([lo.ch, lo.ch]);
    }
    const inClass = (ch: string) => ranges.some(([a, b]) => ch >= a && ch <= b) || tests.some((t) => t(ch));
    const test = this.ignoreCase ? (ch: string) => inClass(ch) || inClass(ch.toLowerCase()) || inClass(ch.toUpperCase()) : inClass;
    return { k: 'char', test: negate ? (ch) => !test(ch) : test };
  }
}

function compile(re: Re, prog: Inst[]): void {
  if (prog.length > REGEX_LIMITS.program) throw new RegexError('Pattern is too complex');
  switch (re.k) {
    case 'empty':
      return;
    case 'char':
      prog.push({ op: 'char', test: re.test });
      return;
    case 'assert':
      prog.push({ op: 'assert', a: re.a });
      return;
    case 'cat':
      for (const item of re.items) compile(item, prog);
      return;
    case 'alt': {
      const jumps: number[] = [];
      re.items.forEach((item, idx) => {
        if (idx < re.items.length - 1) {
          const split = prog.length;
          prog.push({ op: 'split', x: split + 1, y: -1 });
          compile(item, prog);
          jumps.push(prog.length);
          prog.push({ op: 'jmp', x: -1 });
          (prog[split] as { y: number }).y = prog.length;
        } else compile(item, prog);
      });
      for (const j of jumps) (prog[j] as { x: number }).x = prog.length;
      return;
    }
    case 'rep': {
      for (let n = 0; n < re.min; n++) compile(re.item, prog);
      if (re.max === Infinity) {
        const split = prog.length;
        prog.push({ op: 'split', x: split + 1, y: -1 });
        compile(re.item, prog);
        prog.push({ op: 'jmp', x: split });
        (prog[split] as { y: number }).y = prog.length;
        return;
      }
      const splits: number[] = [];
      for (let n = re.min; n < re.max; n++) {
        splits.push(prog.length);
        prog.push({ op: 'split', x: prog.length + 1, y: -1 });
        compile(re.item, prog);
      }
      for (const s of splits) (prog[s] as { y: number }).y = prog.length;
      return;
    }
  }
}

const programCache = new Map<string, RegexProgram>();

export function compileRegex(pattern: string, flags = ''): RegexProgram {
  if (pattern.length > REGEX_LIMITS.pattern) throw new RegexError(`Patterns are limited to ${REGEX_LIMITS.pattern} characters`);
  if (/[^imsgu]/.test(flags)) throw new RegexError(`Unsupported flags "${flags}"`);
  const key = `${flags}/${pattern}`;
  const hit = programCache.get(key);
  if (hit) return hit;
  const re = new PatternParser(pattern, flags.includes('i'), flags.includes('s')).parse();
  const prog: Inst[] = [];
  compile(re, prog);
  prog.push({ op: 'match' });
  if (prog.length > REGEX_LIMITS.program) throw new RegexError('Pattern is too complex');
  const out = { prog, multiline: flags.includes('m') };
  if (programCache.size > 300) programCache.clear();
  programCache.set(key, out);
  return out;
}

/**
 * Whether the pattern matches anywhere in the input. `onWork(n)` is called with the number of
 * thread steps taken so a caller can enforce a budget (it may throw to stop the match).
 */
export function regexTest(program: RegexProgram, input: string, onWork?: (n: number) => void): boolean {
  const { prog, multiline } = program;
  const size = prog.length;
  const n = input.length;
  let cur = new Int32Array(size);
  let nxt = new Int32Array(size);
  let curLen = 0;
  let nxtLen = 0;
  const mark = new Int32Array(size).fill(-1);
  const stack = new Int32Array(size * 2 + 2);
  let gen = 0;

  const holds = (a: Assertion, i: number): boolean => {
    if (a === '^') return i === 0 || (multiline && LINE_TERMINATORS.has(input[i - 1]!));
    if (a === '$') return i === n || (multiline && LINE_TERMINATORS.has(input[i]!));
    const boundary = isWordChar(input[i - 1]) !== isWordChar(input[i]);
    return a === 'b' ? boundary : !boundary;
  };

  /** Follows empty transitions from pc at position i into `list`; true when it reaches a match. */
  const add = (list: Int32Array, len: number, pc: number, i: number): [number, boolean] => {
    let sp = 0;
    stack[sp++] = pc;
    while (sp > 0) {
      const p = stack[--sp]!;
      if (mark[p] === gen) continue;
      mark[p] = gen;
      const inst = prog[p]!;
      switch (inst.op) {
        case 'match':
          return [len, true];
        case 'jmp':
          stack[sp++] = inst.x;
          break;
        case 'split':
          stack[sp++] = inst.y;
          stack[sp++] = inst.x;
          break;
        case 'assert':
          if (holds(inst.a, i)) stack[sp++] = p + 1;
          break;
        case 'char':
          list[len++] = p;
          break;
      }
    }
    return [len, false];
  };

  gen++;
  let found: boolean;
  [curLen, found] = add(cur, 0, 0, 0);
  if (found) return true;
  let work = 0;
  for (let i = 0; i < n; i++) {
    gen++;
    nxtLen = 0;
    const ch = input[i]!;
    for (let t = 0; t < curLen; t++) {
      const pc = cur[t]!;
      const inst = prog[pc] as { op: 'char'; test: CharTest };
      if (inst.test(ch)) {
        [nxtLen, found] = add(nxt, nxtLen, pc + 1, i + 1);
        if (found) return true;
      }
    }
    [nxtLen, found] = add(nxt, nxtLen, 0, i + 1);
    if (found) return true;
    [cur, nxt] = [nxt, cur];
    curLen = nxtLen;
    work += curLen + 1;
    if (onWork && work >= 4096) {
      onWork(work);
      work = 0;
    }
  }
  if (onWork && work) onWork(work);
  return false;
}
