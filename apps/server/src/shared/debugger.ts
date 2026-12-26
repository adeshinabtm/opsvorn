// Live debugger (docs/live-debugger.md): log points and metric points in running services. Expressions
// are parsed here, for the API and for the form, and reach the SDKs as syntax trees. They can read
// variables, compare and calculate; there are no calls into the application.

export type ProbeBinaryOp = '||' | '&&' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '+' | '-' | '*' | '/' | '%';

export type ProbeAst =
  | ['lit', string | number | boolean | null]
  | ['var', string]
  /** A field of an object or a key of a map. */
  | ['get', ProbeAst, string]
  /** An element of a list or a key of a map. */
  | ['at', ProbeAst, ProbeAst]
  | ['len', ProbeAst]
  | ['contains' | 'startsWith' | 'endsWith', ProbeAst, ProbeAst]
  | ['!' | 'neg', ProbeAst]
  | [ProbeBinaryOp, ProbeAst, ProbeAst];

/** Literal text and expressions of a message, in order. */
export type ProbeMessage = Array<string | ProbeAst>;

export const PROBE_KINDS = ['log', 'metric'] as const;
export type ProbeKind = (typeof PROBE_KINDS)[number];
export const PROBE_METRIC_TYPES = ['count', 'gauge', 'distribution'] as const;
export type ProbeMetricType = (typeof PROBE_METRIC_TYPES)[number];

export const PROBE_LANGUAGES = ['nodejs', 'python'] as const;
export type ProbeLanguage = (typeof PROBE_LANGUAGES)[number];

/** What an SDK gets from GET /v1/debugger/probes. */
export interface AgentProbe {
  id: string;
  /** Counts up with every edit. */
  revision: number;
  kind: ProbeKind;
  file: string;
  line: number;
  condition?: ProbeAst;
  message?: ProbeMessage;
  /** Record the variables and the stack as well. */
  capture?: boolean;
  metric?: { name: string; type: ProbeMetricType; value?: ProbeAst };
  /** Unix ms. The SDK removes the probe then, even without a connection. */
  expiresAt: number;
}

/** A recorded value, cut to limits by the SDK. */
export interface ProbeValue {
  /** string, number, boolean, null …, or the class of an object. */
  type: string;
  value?: string;
  fields?: Record<string, ProbeValue>;
  items?: ProbeValue[];
  entries?: Array<[ProbeValue, ProbeValue]>;
  /** Length of a string, list or map that was cut, or number of fields of an object that was. */
  size?: number;
  /** Why there is no content. */
  skipped?: 'depth' | 'redacted' | 'getter' | 'proxy' | 'limit' | 'error';
}

export interface ProbeFrame {
  function: string;
  file: string | null;
  line: number | null;
  /** From a dependency or the runtime. */
  library?: boolean;
}

/** waiting: the file isn't loaded. sampled: the line runs too often to look at every run. */
export const PROBE_STATES = ['waiting', 'installed', 'sampled', 'error'] as const;
export type ProbeState = (typeof PROBE_STATES)[number];

export interface ProbeSourceLine {
  line: number;
  text: string;
}

/** How one process does with a probe. */
export interface ProbeInstance {
  instance: string;
  host: string | null;
  env: string | null;
  version: string | null;
  language: string;
  state: ProbeState;
  message: string | null;
  /** Where the probe ended up: the next line with code. */
  file: string | null;
  line: number | null;
  hits: number;
  dropped: number;
  lastSeenAt: string;
  alive: boolean;
}

export interface Probe {
  id: string;
  name: string;
  kind: ProbeKind;
  service: string;
  env: string | null;
  file: string;
  line: number;
  condition: string;
  message: string;
  capture: boolean;
  metric: { name: string; type: ProbeMetricType; value: string } | null;
  enabled: boolean;
  expiresAt: string;
  expired: boolean;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  updatedAt: string;
  hits: number;
  snapshots: number;
  lastSnapshotAt: string | null;
  /** Processes that are connected now, by state. */
  states: Partial<Record<ProbeState, number>>;
  /** Message of a process that can't place the probe. */
  problem: string | null;
}

export interface ProbeDetail extends Probe {
  instances: ProbeInstance[];
  /** The code around the probe, as the process runs it. */
  source: ProbeSourceLine[] | null;
}

/** What POST /api/v1/debugger/probes takes. */
export interface ProbeInput {
  kind: ProbeKind;
  /** The place when empty. */
  name?: string;
  service: string;
  /** Every environment when null. */
  env?: string | null;
  file: string;
  line: number;
  condition?: string;
  message?: string;
  capture?: boolean;
  metric?: { name: string; type: ProbeMetricType; value: string } | null;
  minutes?: number;
}

/** What a log point recorded, as listed. */
export interface ProbeSnapshot {
  id: string;
  probeId: string;
  at: string;
  message: string;
  env: string | null;
  host: string | null;
  version: string | null;
  instance: string;
  traceId: string | null;
  spanId: string | null;
  /** The first variables with their values in short. */
  preview: Array<[name: string, value: string]>;
  /** Number of recorded variables. */
  variables: number;
}

export interface ProbeSnapshotDetail extends Omit<ProbeSnapshot, 'variables'> {
  variables: Record<string, ProbeValue> | null;
  stack: ProbeFrame[] | null;
}

/** A service whose processes ask for probes. */
export interface DebuggerService {
  service: string;
  envs: string[];
  languages: string[];
  versions: string[];
  /** Processes that are connected now. */
  instances: number;
  lastSeenAt: string;
}

export const PROBE_LIFETIMES = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 8 * 60, label: '8 hours' },
  { minutes: 24 * 60, label: '1 day' },
  { minutes: 7 * 24 * 60, label: '7 days' },
] as const;
export const MAX_PROBE_MINUTES = 7 * 24 * 60;
/** Active probes one process gets at most. */
export const MAX_PROBES_PER_SERVICE = 20;

export const MAX_EXPRESSION = 500;
export const MAX_MESSAGE = 1000;
const MAX_NODES = 80;
const MAX_DEPTH = 24;

export class ProbeSyntaxError extends Error {
  constructor(
    message: string,
    readonly at: number,
  ) {
    super(message);
    this.name = 'ProbeSyntaxError';
  }
}

interface Token {
  kind: 'num' | 'str' | 'name' | 'op' | 'end';
  text: string;
  at: number;
}

const NAME = /[\p{ID_Start}$_][\p{ID_Continue}$]*/uy;
const NUMBER = /(?:\d+(?:_\d+)*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const OPERATORS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '<', '>', '+', '-', '*', '/', '%', '!', '(', ')', '[', ']', '.', ',', '}'];
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r' };
const LITERALS: Record<string, boolean | null> = { true: true, false: false, null: null, undefined: null, True: true, False: false, None: null, nil: null };
const FUNCTIONS: Record<string, { op: 'len' | 'contains' | 'startsWith' | 'endsWith'; args: 1 | 2 }> = {
  len: { op: 'len', args: 1 },
  length: { op: 'len', args: 1 },
  contains: { op: 'contains', args: 2 },
  startsWith: { op: 'startsWith', args: 2 },
  startswith: { op: 'startsWith', args: 2 },
  endsWith: { op: 'endsWith', args: 2 },
  endswith: { op: 'endsWith', args: 2 },
};

class Parser {
  private token: Token;
  private nodes = 0;
  private depth = 0;

  constructor(
    private readonly text: string,
    private pos = 0,
  ) {
    this.token = this.read();
  }

  private read(): Token {
    while (/\s/.test(this.text[this.pos] ?? '')) this.pos++;
    const at = this.pos;
    const c = this.text[at];
    if (c === undefined) return { kind: 'end', text: '', at };
    if (c === '"' || c === "'") {
      let value = '';
      let i = at + 1;
      for (; i < this.text.length && this.text[i] !== c; i++) {
        if (this.text[i] === '\\' && i + 1 < this.text.length) {
          i++;
          value += ESCAPES[this.text[i]!] ?? this.text[i];
        } else value += this.text[i];
      }
      if (i >= this.text.length) throw new ProbeSyntaxError('The text in quotes has no end', at);
      this.pos = i + 1;
      return { kind: 'str', text: value, at };
    }
    for (const [kind, re] of [['num', NUMBER], ['name', NAME]] as const) {
      re.lastIndex = at;
      const m = re.exec(this.text);
      if (m) {
        this.pos = at + m[0].length;
        return { kind, text: m[0], at };
      }
    }
    const op = OPERATORS.find((o) => this.text.startsWith(o, at));
    if (!op) throw new ProbeSyntaxError(c === '=' ? 'Compare with == instead of =' : `“${c}” can’t be used here`, at);
    this.pos = at + op.length;
    return { kind: 'op', text: op, at };
  }

  private next(): Token {
    const t = this.token;
    this.token = this.read();
    return t;
  }

  private is(...texts: string[]): boolean {
    return (this.token.kind === 'op' || this.token.kind === 'name') && texts.includes(this.token.text);
  }

  private expect(text: string): void {
    if (!this.is(text)) throw this.unexpected(`“${text}”`);
    this.next();
  }

  private unexpected(wanted: string): ProbeSyntaxError {
    const t = this.token;
    return new ProbeSyntaxError(t.kind === 'end' ? `${wanted} is missing at the end` : `${wanted} expected instead of “${t.text}”`, t.at);
  }

  private node(n: ProbeAst): ProbeAst {
    if (++this.nodes > MAX_NODES) throw new ProbeSyntaxError('The expression is too long', this.token.at);
    return n;
  }

  /** The expression up to the end of the text or, in a message, up to the closing brace. */
  parse(end: 'end' | '}'): { ast: ProbeAst; pos: number } {
    const ast = this.or();
    if (end === 'end' ? this.token.kind !== 'end' : !(this.token.kind === 'op' && this.token.text === '}')) throw this.unexpected(end === 'end' ? 'An operator such as == or &&' : '“}”');
    return { ast, pos: this.token.at + 1 };
  }

  private or(): ProbeAst {
    if (++this.depth > MAX_DEPTH) throw new ProbeSyntaxError('The expression is nested too deeply', this.token.at);
    let left = this.and();
    while (this.is('||', 'or')) {
      this.next();
      left = this.node(['||', left, this.and()]);
    }
    this.depth--;
    return left;
  }

  private and(): ProbeAst {
    let left = this.not();
    while (this.is('&&', 'and')) {
      this.next();
      left = this.node(['&&', left, this.not()]);
    }
    return left;
  }

  /** Python's `not`, which binds less tightly than a comparison. */
  private not(): ProbeAst {
    if (!(this.token.kind === 'name' && this.token.text === 'not')) return this.comparison();
    if (++this.depth > MAX_DEPTH) throw new ProbeSyntaxError('The expression is nested too deeply', this.token.at);
    this.next();
    const inner = this.not();
    this.depth--;
    return this.node(['!', inner]);
  }

  private comparison(): ProbeAst {
    let left = this.sum();
    for (;;) {
      if (this.is('==', '===', '!=', '!==', '<', '<=', '>', '>=')) {
        const op = this.next().text.slice(0, 2) as ProbeBinaryOp;
        left = this.node([op, left, this.sum()]);
      } else if (this.token.kind === 'name' && this.token.text === 'in') {
        this.next();
        left = this.node(['contains', this.sum(), left]);
      } else return left;
    }
  }

  private sum(): ProbeAst {
    let left = this.product();
    while (this.is('+', '-')) {
      const op = this.next().text as '+' | '-';
      left = this.node([op, left, this.product()]);
    }
    return left;
  }

  private product(): ProbeAst {
    let left = this.unary();
    while (this.is('*', '/', '%')) {
      const op = this.next().text as '*' | '/' | '%';
      left = this.node([op, left, this.unary()]);
    }
    return left;
  }

  private unary(): ProbeAst {
    if (this.token.kind !== 'op' || !['!', '-'].includes(this.token.text)) return this.postfix();
    if (++this.depth > MAX_DEPTH) throw new ProbeSyntaxError('The expression is nested too deeply', this.token.at);
    const op = this.next().text === '!' ? '!' : 'neg';
    const inner = this.unary();
    this.depth--;
    return this.node([op, inner]);
  }

  private postfix(): ProbeAst {
    let left = this.primary();
    for (;;) {
      if (this.is('.')) {
        this.next();
        if (this.token.kind !== 'name') throw this.unexpected('The name of a field');
        const name = this.next().text;
        left = this.node(name === 'length' ? ['len', left] : ['get', left, name]);
      } else if (this.is('[')) {
        this.next();
        const index = this.or();
        this.expect(']');
        left = this.node(index[0] === 'lit' && typeof index[1] === 'string' ? ['get', left, index[1]] : ['at', left, index]);
      } else if (this.is('(')) {
        throw new ProbeSyntaxError('Functions of your application can’t be called; use len(), contains(), startsWith() or endsWith()', this.token.at);
      } else return left;
    }
  }

  private primary(): ProbeAst {
    const t = this.token;
    if (t.kind === 'num') {
      this.next();
      return this.node(['lit', Number(t.text.replaceAll('_', ''))]);
    }
    if (t.kind === 'str') {
      this.next();
      return this.node(['lit', t.text]);
    }
    if (t.kind === 'name') {
      this.next();
      if (Object.hasOwn(LITERALS, t.text)) return this.node(['lit', LITERALS[t.text]!]);
      const fn = Object.hasOwn(FUNCTIONS, t.text) ? FUNCTIONS[t.text]! : null;
      if (fn && this.is('(')) {
        this.next();
        const first = this.or();
        if (fn.args === 1) {
          this.expect(')');
          return this.node(['len', first]);
        }
        this.expect(',');
        const second = this.or();
        this.expect(')');
        return this.node([fn.op as 'contains', first, second]);
      }
      return this.node(['var', t.text]);
    }
    if (this.is('(')) {
      this.next();
      const inner = this.or();
      this.expect(')');
      return inner;
    }
    throw this.unexpected('A variable or a value');
  }
}

/** Throws ProbeSyntaxError. */
export function parseProbeExpression(text: string): ProbeAst {
  if (text.length > MAX_EXPRESSION) throw new ProbeSyntaxError(`At most ${MAX_EXPRESSION} characters`, MAX_EXPRESSION);
  return new Parser(text).parse('end').ast;
}

/** `Order {order.id} has {len(order.items)} items`; {{ and }} stand for braces. Throws ProbeSyntaxError. */
export function parseProbeMessage(text: string): ProbeMessage {
  if (text.length > MAX_MESSAGE) throw new ProbeSyntaxError(`At most ${MAX_MESSAGE} characters`, MAX_MESSAGE);
  const parts: ProbeMessage = [];
  let literal = '';
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if ((c === '{' || c === '}') && text[i + 1] === c) {
      literal += c;
      i += 2;
    } else if (c === '{') {
      if (literal) parts.push(literal);
      literal = '';
      const { ast, pos } = new Parser(text, i + 1).parse('}');
      parts.push(ast);
      i = pos;
    } else if (c === '}') {
      throw new ProbeSyntaxError('Write }} for a brace in the text', i);
    } else {
      literal += c;
      i++;
    }
  }
  if (literal) parts.push(literal);
  if (parts.length > 40) throw new ProbeSyntaxError('At most 20 values in one message', text.length);
  return parts;
}

/** What is wrong with an expression, or null. */
export function probeProblem(parse: () => unknown): string | null {
  try {
    parse();
    return null;
  } catch (err) {
    if (err instanceof ProbeSyntaxError) return err.message;
    throw err;
  }
}

const SHORT = 60;

/** A value in one line, as in a message: `{id: 7, items: [2]}`. */
export function probeValueText(v: ProbeValue, depth = 1): string {
  if (v.skipped) return v.skipped === 'redacted' ? '•••' : v.type;
  if (v.value !== undefined) {
    if (v.type !== 'string') return v.value;
    const text = v.value.length > SHORT ? `${v.value.slice(0, SHORT)}…` : v.value;
    return JSON.stringify(text);
  }
  if (v.items) return depth > 0 && v.items.length <= 4 && (v.size ?? 0) <= 4 ? `[${v.items.map((x) => probeValueText(x, depth - 1)).join(', ')}]` : `${v.type}(${v.size ?? v.items.length})`;
  if (v.entries) return `${v.type}(${v.size ?? v.entries.length})`;
  const names = Object.keys(v.fields ?? {});
  if (names.length === 0) return `${v.type} {}`;
  if (depth <= 0) return `${v.type} {…}`;
  const shown = names.slice(0, 4).map((n) => `${n}: ${probeValueText(v.fields![n]!, depth - 1)}`);
  return `${v.type === 'Object' || v.type === 'dict' ? '' : `${v.type} `}{${shown.join(', ')}${names.length > 4 || (v.size ?? 0) > names.length ? ', …' : ''}}`;
}
