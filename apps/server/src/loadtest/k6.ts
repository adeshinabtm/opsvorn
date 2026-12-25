// k6 script compatibility, the static half: reads a k6 script without running it. Imports and exports
// become a classic script the VU workers run (k6-worker.mjs), and `export const options` is parsed as
// a literal and mapped onto Opsvorn scenarios, thresholds and options. Nothing here executes user code.
import vm from 'node:vm';
import {
  EXECUTOR_TYPES,
  parseDuration,
  parseThreshold,
  THRESHOLD_METRICS,
  type ExecutorConfig,
  type ExecutorType,
  type K6Analysis,
  type K6Issue,
  type LoadTestOptions,
  type Scenario,
  type Stage,
  type ThresholdSpec,
} from '../shared/loadtest';

/** Modules the runtime provides, by import specifier (jslib URLs are matched by prefix). */
const BUILTIN_MODULES = new Set(['k6', 'k6/http', 'k6/metrics', 'k6/encoding', 'k6/crypto', 'k6/data', 'k6/execution', 'k6/timers']);
const JSLIB_MODULES: Array<{ prefix: string; id: string }> = [
  { prefix: 'https://jslib.k6.io/k6-utils/', id: 'k6-utils' },
  { prefix: 'https://jslib.k6.io/url/', id: 'url' },
];
const UNSUPPORTED_MODULES: Record<string, string> = {
  'k6/ws': 'WebSocket scripts aren’t supported: use a WebSocket step in a flow test',
  'k6/experimental/websockets': 'WebSocket scripts aren’t supported: use a WebSocket step in a flow test',
  'k6/websockets': 'WebSocket scripts aren’t supported: use a WebSocket step in a flow test',
  'k6/browser': 'k6 browser scripts aren’t supported: use browser steps in a flow test',
  'k6/experimental/browser': 'k6 browser scripts aren’t supported: use browser steps in a flow test',
  'k6/net/grpc': 'gRPC scripts aren’t supported yet',
  'k6/html': 'k6/html isn’t supported: use findBetween from k6-utils or a regular expression',
};

/** Runtime settings from options that only the script runtime uses. */
export interface K6Runtime {
  discardResponseBodies: boolean;
  setupTimeoutMs: number;
  teardownTimeoutMs: number;
  noSetup: boolean;
  noTeardown: boolean;
  noCookiesReset: boolean;
  throwOnError: boolean;
}

export interface K6Program extends K6Analysis {
  /** `(function (__k6) { … })`: run it in a context and call it with the module system. */
  code: string;
  runtime: K6Runtime;
}

class ScriptError extends Error {
  constructor(
    readonly line: number | null,
    message: string,
  ) {
    super(message);
  }
}

const lineAt = (src: string, index: number) => {
  let n = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
};
const newlines = (text: string) => '\n'.repeat((text.match(/\n/g) ?? []).length);

function moduleId(spec: string): string | null {
  if (BUILTIN_MODULES.has(spec)) return spec;
  return JSLIB_MODULES.find((m) => spec.startsWith(m.prefix))?.id ?? null;
}

function moduleError(spec: string): string {
  if (UNSUPPORTED_MODULES[spec]) return UNSUPPORTED_MODULES[spec]!;
  if (spec.startsWith('.') || spec.startsWith('/')) return `Local modules ("${spec}") aren’t supported: paste the helper code into the script`;
  if (/^https?:\/\//.test(spec)) return `Remote modules aren’t fetched ("${spec}"); the built-in jslib modules are k6-utils and url`;
  return `The module "${spec}" isn’t supported (supported: k6, k6/http, k6/metrics, k6/encoding, k6/crypto, k6/data, k6/execution, k6/timers, jslib k6-utils and url)`;
}

// ---------------------------------------------------------------- module transform

interface Transformed {
  code: string;
  /** Exported name → local binding. */
  exports: Map<string, string>;
  modules: string[];
  errors: K6Issue[];
}

const IMPORT_RE = /^([ \t]*)import\b\s*(?:([A-Za-z_$][\w$]*)\s*(,\s*)?)?(?:\*\s*as\s+([A-Za-z_$][\w$]*)|\{([^}]*)\})?\s*from\s*(['"])([^'"\n]+)\6[ \t]*;?/gm;
const BARE_IMPORT_RE = /^([ \t]*)import\s*(['"])([^'"\n]+)\2[ \t]*;?/gm;

/** Rewrites ES module syntax into a classic function body; line numbers are kept. */
export function transformModule(source: string): Transformed {
  let src = source.replace(/\r\n?/g, '\n');
  const exports = new Map<string, string>();
  const modules: string[] = [];
  const errors: K6Issue[] = [];
  const err = (index: number, message: string) => errors.push({ line: lineAt(src, index), message });
  const useModule = (spec: string, index: number): string | null => {
    const id = moduleId(spec);
    if (!id) {
      err(index, moduleError(spec));
      return null;
    }
    if (!modules.includes(spec)) modules.push(spec);
    return id;
  };

  src = src.replace(IMPORT_RE, (match, indent: string, def: string | undefined, comma: string | undefined, ns: string | undefined, named: string | undefined, _q, spec: string, offset: number) => {
    if (comma && !ns && named === undefined) {
      err(offset, 'Could not read this import');
      return match;
    }
    const id = useModule(spec, offset);
    const req = `__k6.require(${JSON.stringify(id ?? spec)})`;
    const parts: string[] = [];
    if (def) parts.push(`const ${def} = ${req}.default;`);
    if (ns) parts.push(`const ${ns} = ${req};`);
    if (named !== undefined) {
      const bindings = named
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(p);
          if (!m) {
            err(offset, `Could not read the import "${p}"`);
            return null;
          }
          return m[2] ? `${m[1]}: ${m[2]}` : m[1]!;
        })
        .filter((b): b is string => b !== null);
      parts.push(`const { ${bindings.join(', ')} } = ${req};`);
    }
    if (!parts.length) parts.push(`${req};`);
    return `${indent}${parts.join(' ')}${newlines(match)}`;
  });
  src = src.replace(BARE_IMPORT_RE, (match, indent: string, _q, spec: string, offset: number) => {
    const id = useModule(spec, offset);
    return `${indent}__k6.require(${JSON.stringify(id ?? spec)});${newlines(match)}`;
  });
  for (const m of src.matchAll(/^[ \t]*import\b(?!\s*\()/gm)) err(m.index ?? 0, 'Could not read this import');
  for (const m of src.matchAll(/(^|[^\w$.])import\s*\(/gm)) err((m.index ?? 0) + m[1]!.length, 'Dynamic import() isn’t supported');
  for (const m of src.matchAll(/(^|[^\w$.])require\s*\(\s*['"]/gm)) err((m.index ?? 0) + m[1]!.length, 'CommonJS require() isn’t supported: use import … from');

  // export default function [name](…) keeps the declaration (and its hoisting).
  src = src.replace(/^([ \t]*)export\s+default\s+(async\s+)?function\b\s*(\*?)\s*([A-Za-z_$][\w$]*)?\s*\(/gm, (_m, indent: string, isAsync: string | undefined, star: string, name: string | undefined) => {
    const local = name ?? '__k6_default';
    exports.set('default', local);
    return `${indent}${isAsync ?? ''}function${star ? '*' : ''} ${local}(`;
  });
  // export default <expression>
  src = src.replace(/^([ \t]*)export\s+default\s+/gm, (_m, indent: string) => {
    exports.set('default', '');
    return `${indent}__k6.exports.default = `;
  });
  src = src.replace(
    /^([ \t]*)export\s+((?:async\s+)?function\b\s*\*?\s*|class\s+|const\s+|let\s+|var\s+)([A-Za-z_$][\w$]*)/gm,
    (_m, indent: string, kw: string, name: string) => {
      exports.set(name, name);
      return `${indent}${kw}${name}`;
    },
  );
  src = src.replace(/^([ \t]*)export\s*\{([^}]*)\}(\s*from\s*(['"])[^'"\n]*\4)?[ \t]*;?/gm, (match, indent: string, list: string, from: string | undefined, _q, offset: number) => {
    if (from) {
      err(offset, 'Re-exporting from another module isn’t supported');
      return match;
    }
    for (const part of list.split(',').map((p) => p.trim()).filter(Boolean)) {
      const m = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
      if (!m) err(offset, `Could not read the export "${part}"`);
      else exports.set(m[2] ?? m[1]!, m[1]!);
    }
    return `${indent}${newlines(match)}`;
  });
  for (const m of src.matchAll(/^[ \t]*export\b/gm)) err(m.index ?? 0, 'This kind of export isn’t supported (export functions, classes or const/let/var declarations)');

  const assign = [...exports].filter(([, local]) => local).map(([name, local]) => `__k6.exports[${JSON.stringify(name)}] = ${local};`);
  const code = `(function (__k6) { "use strict"; ${src}\n;${assign.join(' ')}\n})`;
  return { code, exports, modules, errors };
}

/** Throws a ScriptError with the line of the first syntax error. */
function syntaxCheck(code: string): void {
  try {
    new vm.Script(code, { filename: 'script.js' });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const line = e instanceof Error ? /script\.js:(\d+)/.exec(e.stack ?? '')?.[1] : undefined;
    throw new ScriptError(line ? Number(line) : null, `Syntax error: ${message}`);
  }
}

// ---------------------------------------------------------------- the options literal

/**
 * Reads a JavaScript literal (objects, arrays, strings, numbers, booleans) with a little arithmetic,
 * `__ENV.NAME` (from the test's variables), `a || b`, `a ?? b`, and parseInt/parseFloat/Number/String.
 */
class LiteralReader {
  i: number;
  readonly envUsed = new Set<string>();
  constructor(
    private readonly src: string,
    start: number,
    private readonly env: Record<string, string>,
  ) {
    this.i = start;
  }

  fail(message: string, at = this.i): never {
    throw new ScriptError(lineAt(this.src, at), message);
  }

  private ws(): void {
    const s = this.src;
    for (;;) {
      const c = s[this.i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') this.i++;
      else if (c === '/' && s[this.i + 1] === '/') {
        while (this.i < s.length && s[this.i] !== '\n') this.i++;
      } else if (c === '/' && s[this.i + 1] === '*') {
        const end = s.indexOf('*/', this.i + 2);
        this.i = end < 0 ? s.length : end + 2;
      } else return;
    }
  }

  private peek(): string {
    this.ws();
    return this.src[this.i] ?? '';
  }

  private eat(text: string): boolean {
    this.ws();
    if (this.src.startsWith(text, this.i)) {
      this.i += text.length;
      return true;
    }
    return false;
  }

  private expect(text: string): void {
    if (!this.eat(text)) this.fail(`Expected "${text}" in options`);
  }

  expression(): unknown {
    let left = this.additive();
    for (;;) {
      if (this.eat('||')) {
        const right = this.additive();
        left = left || right;
      } else if (this.eat('??')) {
        const right = this.additive();
        left = left ?? right;
      } else return left;
    }
  }

  private additive(): unknown {
    let left = this.multiplicative();
    for (;;) {
      this.ws();
      const c = this.src[this.i];
      if ((c === '+' || c === '-') && this.src[this.i + 1] !== c && this.src[this.i + 1] !== '=') {
        this.i++;
        const right = this.multiplicative();
        if (c === '+') left = typeof left === 'string' || typeof right === 'string' ? `${String(left)}${String(right)}` : Number(left) + Number(right);
        else left = Number(left) - Number(right);
      } else return left;
    }
  }

  private multiplicative(): unknown {
    let left = this.unary();
    for (;;) {
      this.ws();
      const c = this.src[this.i];
      if ((c === '*' || c === '/' || c === '%') && this.src[this.i + 1] !== '/' && this.src[this.i + 1] !== '*' && this.src[this.i + 1] !== '=') {
        this.i++;
        const right = Number(this.unary());
        const l = Number(left);
        left = c === '*' ? l * right : c === '/' ? l / right : l % right;
      } else return left;
    }
  }

  private unary(): unknown {
    if (this.eat('-')) return -Number(this.unary());
    if (this.eat('+')) return Number(this.unary());
    if (this.eat('!')) return !this.unary();
    return this.primary();
  }

  private primary(): unknown {
    const c = this.peek();
    const at = this.i;
    if (c === '{') return this.object();
    if (c === '[') return this.array();
    if (c === '(') {
      this.i++;
      const v = this.expression();
      this.expect(')');
      return v;
    }
    if (c === '"' || c === "'") return this.string(c);
    if (c === '`') return this.template();
    if (/[0-9.]/.test(c)) return this.number();
    const id = /^[A-Za-z_$][\w$]*/.exec(this.src.slice(this.i, this.i + 200))?.[0];
    if (!id) this.fail(c ? `Unexpected "${c}" in options` : 'The options object is not closed');
    this.i += id.length;
    switch (id) {
      case 'true':
        return true;
      case 'false':
        return false;
      case 'null':
        return null;
      case 'undefined':
        return undefined;
      case 'Infinity':
        return Infinity;
      case 'NaN':
        return Number.NaN;
      case '__ENV': {
        let name: string | undefined;
        if (this.eat('.')) {
          name = /^[A-Za-z_$][\w$]*/.exec(this.src.slice(this.i, this.i + 200))?.[0];
          if (name) this.i += name.length;
        } else if (this.eat('[')) {
          const q = this.peek();
          if (q === '"' || q === "'") name = this.string(q);
          this.expect(']');
        }
        if (!name) this.fail('Use __ENV.NAME in options', at);
        this.envUsed.add(name);
        return this.env[name];
      }
      case 'parseInt':
      case 'parseFloat':
      case 'Number':
      case 'String': {
        this.expect('(');
        const v = this.expression();
        if (this.eat(',')) this.expression();
        this.expect(')');
        if (id === 'String') return String(v);
        if (id === 'Number') return Number(v);
        return id === 'parseInt' ? Number.parseInt(String(v), 10) : Number.parseFloat(String(v));
      }
      default:
        this.fail(`Options must be literal values because Opsvorn reads them without running the script: inline the value of "${id}"`, at);
    }
  }

  private object(): Record<string, unknown> {
    this.expect('{');
    const out: Record<string, unknown> = {};
    while (!this.eat('}')) {
      const c = this.peek();
      const at = this.i;
      let key: string;
      if (c === '"' || c === "'") key = this.string(c);
      else if (/[0-9]/.test(c)) key = String(this.number());
      else if (c === '.' && this.src.startsWith('...', this.i)) this.fail('Spreads (...) aren’t supported in options');
      else if (c === '[') this.fail('Computed keys aren’t supported in options');
      else {
        const id = /^[A-Za-z_$][\w$]*/.exec(this.src.slice(this.i, this.i + 200))?.[0];
        if (!id) this.fail(c ? `Unexpected "${c}" in options` : 'The options object is not closed');
        this.i += id.length;
        key = id;
      }
      if (!this.eat(':')) this.fail(`Options must be literal values because Opsvorn reads them without running the script: give "${key}" a value`, at);
      out[key] = this.expression();
      if (!this.eat(',')) {
        this.expect('}');
        break;
      }
    }
    return out;
  }

  private array(): unknown[] {
    this.expect('[');
    const out: unknown[] = [];
    while (!this.eat(']')) {
      out.push(this.expression());
      if (!this.eat(',')) {
        this.expect(']');
        break;
      }
    }
    return out;
  }

  private string(quote: string): string {
    this.i++;
    let out = '';
    const s = this.src;
    while (this.i < s.length && s[this.i] !== quote) {
      const ch = s[this.i]!;
      if (ch === '\n') this.fail('Unterminated string in options');
      if (ch === '\\') {
        const n = s[this.i + 1] ?? '';
        this.i += 2;
        if (n === 'n') out += '\n';
        else if (n === 't') out += '\t';
        else if (n === 'r') out += '\r';
        else if (n === 'u' && s[this.i] === '{') {
          const end = s.indexOf('}', this.i);
          out += String.fromCodePoint(Number.parseInt(s.slice(this.i + 1, end), 16));
          this.i = end + 1;
        } else if (n === 'u') {
          out += String.fromCharCode(Number.parseInt(s.slice(this.i, this.i + 4), 16));
          this.i += 4;
        } else if (n === 'x') {
          out += String.fromCharCode(Number.parseInt(s.slice(this.i, this.i + 2), 16));
          this.i += 2;
        } else if (n !== '\n') out += n;
        continue;
      }
      out += ch;
      this.i++;
    }
    if (s[this.i] !== quote) this.fail('Unterminated string in options');
    this.i++;
    return out;
  }

  private template(): string {
    const start = this.i;
    const end = this.src.indexOf('`', this.i + 1);
    if (end < 0) this.fail('Unterminated template string in options');
    const body = this.src.slice(this.i + 1, end);
    if (body.includes('${')) this.fail('Template strings with ${…} aren’t supported in options', start);
    this.i = end + 1;
    return body;
  }

  private number(): number {
    const m = /^(?:0[xX][0-9a-fA-F_]+|(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d+)?)/.exec(this.src.slice(this.i, this.i + 100));
    if (!m) this.fail('Could not read a number in options');
    this.i += m[0].length;
    return Number(m[0].replace(/_/g, ''));
  }
}

/** Finds `export const options = …` (or `const options` exported later) and reads it. */
function readOptions(src: string, exported: boolean, env: Record<string, string>): { options: Record<string, unknown>; line: number; envUsed: string[] } | null {
  const m = /^[ \t]*(?:export\s+)?(?:const|let|var)\s+options\s*=\s*/m.exec(src);
  if (!m || !exported) return null;
  const reader = new LiteralReader(src, m.index + m[0].length, env);
  const value = reader.expression();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ScriptError(lineAt(src, m.index), 'options must be an object');
  return { options: value as Record<string, unknown>, line: lineAt(src, m.index), envUsed: [...reader.envUsed] };
}

// ---------------------------------------------------------------- options → Opsvorn config

/** Options with no effect here that scripts commonly set; ignored without a warning. */
const QUIET_OPTIONS = new Set([
  'summaryTrendStats',
  'summaryTimeUnit',
  'ext',
  'cloud',
  'tags',
  'systemTags',
  'noUsageReport',
  'httpDebug',
  'batch',
  'batchPerHost',
  'dns',
  'consoleOutput',
  'noSummary',
  'linger',
  'noColor',
  'quiet',
  'logOutput',
  'logFormat',
  'compatibilityMode',
  'thresholds',
  'scenarios',
  'vus',
  'duration',
  'iterations',
  'stages',
  'insecureSkipTLSVerify',
  'userAgent',
  'noConnectionReuse',
  'noVUConnectionReuse',
  'maxRedirects',
  'discardResponseBodies',
  'setupTimeout',
  'teardownTimeout',
  'noSetup',
  'noTeardown',
  'noCookiesReset',
  'throw',
]);

const SCENARIO_FIELDS = new Set([
  'executor',
  'vus',
  'iterations',
  'duration',
  'maxDuration',
  'startVUs',
  'stages',
  'rate',
  'timeUnit',
  'preAllocatedVUs',
  'maxVUs',
  'startRate',
  'startTime',
  'gracefulStop',
  'gracefulRampDown',
  'exec',
]);

interface Mapper {
  error(message: string): void;
  warn(message: string): void;
}

/** k6 durations: strings like "1m30s", numbers in milliseconds. Returns seconds. */
function seconds(v: unknown, field: string, m: Mapper): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const s = typeof v === 'number' ? v / 1000 : parseDuration(String(v));
  if (!Number.isFinite(s) || s < 0) {
    m.error(`${field}: "${String(v)}" is not a duration like "30s" or "1m30s"`);
    return undefined;
  }
  return Math.round(s * 1000) / 1000;
}

function count(v: unknown, field: string, m: Mapper, integer = true): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) {
    m.error(`${field}: "${String(v)}" is not a ${integer ? 'whole ' : ''}number`);
    return undefined;
  }
  return n;
}

function stagesOf(v: unknown, field: string, m: Mapper): Stage[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) {
    m.error(`${field} must be a list of { duration, target }`);
    return undefined;
  }
  const out: Stage[] = [];
  v.forEach((st, i) => {
    const o = (st ?? {}) as Record<string, unknown>;
    const duration = seconds(o.duration, `${field}[${i}].duration`, m);
    const target = count(o.target, `${field}[${i}].target`, m, false);
    if (duration === undefined || target === undefined) m.error(`${field}[${i}] needs a duration and a target`);
    else out.push({ duration, target });
  });
  return out;
}

function mapScenario(name: string, raw: unknown, m: Mapper, exports: Map<string, string>): Scenario | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    m.error(`Scenario "${name}" must be an object`);
    return null;
  }
  const o = raw as Record<string, unknown>;
  const type = o.executor as ExecutorType;
  if (o.executor === 'externally-controlled') {
    m.error(`Scenario "${name}": the externally-controlled executor isn’t supported (use ramping-vus)`);
    return null;
  }
  if (!EXECUTOR_TYPES.includes(type)) {
    m.error(`Scenario "${name}" needs an executor (${EXECUTOR_TYPES.join(', ')})`);
    return null;
  }
  for (const key of Object.keys(o)) {
    if (SCENARIO_FIELDS.has(key)) continue;
    if (key === 'env' || key === 'tags') m.warn(`Scenario "${name}": ${key} is ignored (use the test’s variables)`);
    else if (key === 'options') m.warn(`Scenario "${name}": browser options are ignored`);
    else m.warn(`Scenario "${name}": "${key}" isn’t a scenario option Opsvorn uses`);
  }
  const f = (k: string) => `Scenario "${name}": ${k}`;
  const ex: ExecutorConfig = { type };
  const set = <K extends keyof ExecutorConfig>(key: K, value: ExecutorConfig[K] | undefined) => {
    if (value !== undefined) ex[key] = value;
  };
  set('vus', count(o.vus, f('vus'), m));
  set('iterations', count(o.iterations, f('iterations'), m));
  set('duration', seconds(o.duration, f('duration'), m));
  set('maxDuration', seconds(o.maxDuration, f('maxDuration'), m));
  set('startVUs', count(o.startVUs, f('startVUs'), m));
  set('stages', stagesOf(o.stages, f('stages'), m));
  set('rate', count(o.rate, f('rate'), m, false));
  set('timeUnit', seconds(o.timeUnit, f('timeUnit'), m));
  set('preAllocatedVUs', count(o.preAllocatedVUs, f('preAllocatedVUs'), m));
  set('maxVUs', count(o.maxVUs, f('maxVUs'), m));
  set('startRate', count(o.startRate, f('startRate'), m, false));
  set('startTime', seconds(o.startTime, f('startTime'), m));
  set('gracefulStop', seconds(o.gracefulStop, f('gracefulStop'), m));
  set('gracefulRampDown', seconds(o.gracefulRampDown, f('gracefulRampDown'), m));
  if ((type === 'constant-arrival-rate' || type === 'ramping-arrival-rate') && ex.preAllocatedVUs === undefined) {
    m.error(`Scenario "${name}": arrival-rate executors need preAllocatedVUs`);
  }
  const exec = o.exec === undefined ? 'default' : String(o.exec);
  if (!exports.has(exec)) m.error(`Scenario "${name}" runs "${exec}", but the script doesn’t export ${exec === 'default' ? 'a default function' : `a function named ${exec}`}`);
  return { name, executor: ex, flow: [], exec };
}

/** The scenario k6 derives from the vus/duration/iterations/stages shortcuts. */
function shortcutScenario(o: Record<string, unknown>, m: Mapper): Scenario {
  const vus = count(o.vus, 'vus', m);
  const duration = seconds(o.duration, 'duration', m);
  const iterations = count(o.iterations, 'iterations', m);
  const stages = stagesOf(o.stages, 'stages', m);
  let executor: ExecutorConfig;
  if (iterations !== undefined) {
    executor = { type: 'shared-iterations', vus: vus ?? 1, iterations, ...(duration ? { maxDuration: duration } : {}) };
  } else if (stages?.length) {
    executor = { type: 'ramping-vus', startVUs: vus ?? 1, stages };
  } else if (duration) {
    executor = { type: 'constant-vus', vus: vus ?? 1, duration };
  } else {
    if (vus !== undefined && vus > 1) m.warn(`vus is ${vus} but there is no duration, iterations or stages, so the script runs one iteration (as k6 does)`);
    executor = { type: 'per-vu-iterations', vus: 1, iterations: 1 };
  }
  return { name: 'default', executor, flow: [], exec: 'default' };
}

const TAG_MAP: Record<string, string> = { name: 'step', url: 'step', group: 'group', scenario: 'scenario', status: 'status', method: 'method', check: 'check' };

/** `http_req_duration{name:Login,expected_response:true}` → `http_req_duration{step:"Login"}`; null when Opsvorn can't evaluate it. */
function mapSelector(selector: string, m: Mapper): string | null {
  const sm = /^\s*([A-Za-z_][\w]*)\s*(?:\{([\s\S]*)\})?\s*$/.exec(selector);
  if (!sm) {
    m.warn(`Threshold "${selector}" is not a metric name; it is skipped`);
    return null;
  }
  const metric = sm[1]!;
  if (!THRESHOLD_METRICS[metric]) {
    m.warn(`Threshold on "${metric}" is skipped: custom metrics aren’t recorded`);
    return null;
  }
  const tags: string[] = [];
  for (const part of splitOutsideQuotes(sm[2] ?? '')) {
    const idx = part.indexOf(':');
    if (idx < 0) {
      m.warn(`Threshold "${selector}": could not read the tag "${part}"; the threshold is skipped`);
      return null;
    }
    const key = part.slice(0, idx).trim();
    const value = part
      .slice(idx + 1)
      .trim()
      .replace(/^(['"])([\s\S]*)\1$/, '$2');
    if (key === 'expected_response') {
      m.warn(`Threshold "${selector}": expected_response is dropped (Opsvorn’s timings cover every response)`);
      continue;
    }
    const mapped = TAG_MAP[key];
    if (!mapped) {
      m.warn(`Threshold "${selector}" filters on the custom tag "${key}", which Opsvorn doesn’t record; the threshold is skipped`);
      return null;
    }
    tags.push(`${mapped}:${JSON.stringify(value)}`);
  }
  return tags.length ? `${metric}{${tags.join(',')}}` : metric;
}

function splitOutsideQuotes(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = '';
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((p) => p.trim()).filter(Boolean);
}

function mapThresholds(raw: unknown, m: Mapper): ThresholdSpec[] {
  if (raw === undefined) return [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    m.error('thresholds must be an object of metric → conditions');
    return [];
  }
  const out: ThresholdSpec[] = [];
  for (const [selector, list] of Object.entries(raw as Record<string, unknown>)) {
    const metric = mapSelector(selector, m);
    if (!metric) continue;
    for (const entry of Array.isArray(list) ? list : [list]) {
      const o = typeof entry === 'string' ? { threshold: entry } : ((entry ?? {}) as Record<string, unknown>);
      const condition = String(o.threshold ?? '').trim();
      const spec: ThresholdSpec = { metric, condition };
      if (o.abortOnFail === true) spec.abortOnFail = true;
      const delay = seconds(o.delayAbortEval, `Threshold ${selector}: delayAbortEval`, m);
      if (delay !== undefined) spec.delayAbortEval = delay;
      try {
        parseThreshold(spec);
        out.push(spec);
      } catch (e) {
        m.error(`Threshold ${selector} "${condition}": ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return out;
}

function mapOptions(o: Record<string, unknown>, m: Mapper, exports: Map<string, string>): { scenarios: Scenario[]; thresholds: ThresholdSpec[]; options: LoadTestOptions; runtime: K6Runtime } {
  let scenarios: Scenario[];
  if (o.scenarios !== undefined) {
    if (!o.scenarios || typeof o.scenarios !== 'object' || Array.isArray(o.scenarios)) {
      m.error('scenarios must be an object of name → scenario');
      scenarios = [];
    } else {
      scenarios = Object.entries(o.scenarios as Record<string, unknown>)
        .map(([name, sc]) => mapScenario(name, sc, m, exports))
        .filter((s): s is Scenario => s !== null);
      if (!scenarios.length) m.error('scenarios is empty');
    }
    for (const k of ['vus', 'duration', 'iterations', 'stages']) if (o[k] !== undefined) m.warn(`${k} is ignored because the options define scenarios (as in k6)`);
  } else {
    scenarios = [shortcutScenario(o, m)];
    if (!exports.has('default')) m.error('The script has no default function (export default function () { … })');
  }
  const options: LoadTestOptions = {};
  if (o.insecureSkipTLSVerify === true) options.insecureTls = true;
  if (typeof o.userAgent === 'string' && o.userAgent) options.userAgent = o.userAgent.slice(0, 500);
  if (o.noConnectionReuse === true || o.noVUConnectionReuse === true) options.freshConnections = true;
  const redirects = count(o.maxRedirects, 'maxRedirects', m);
  if (redirects !== undefined) options.maxRedirects = Math.min(50, redirects);
  for (const key of Object.keys(o)) if (!QUIET_OPTIONS.has(key)) m.warn(`The k6 option "${key}" isn’t supported and is ignored`);
  const runtime: K6Runtime = {
    discardResponseBodies: o.discardResponseBodies === true,
    setupTimeoutMs: (seconds(o.setupTimeout, 'setupTimeout', m) ?? 60) * 1000,
    teardownTimeoutMs: (seconds(o.teardownTimeout, 'teardownTimeout', m) ?? 60) * 1000,
    noSetup: o.noSetup === true,
    noTeardown: o.noTeardown === true,
    noCookiesReset: o.noCookiesReset === true,
    throwOnError: o.throw === true,
  };
  return { scenarios, thresholds: mapThresholds(o.thresholds, m), options, runtime };
}

// ---------------------------------------------------------------- static facts

/** Strips comments so URL and call scanning doesn't pick up commented-out code. */
function withoutComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|(^|[^:\\'"`])\/\/[^\n]*/g, (match, lead: string | undefined) => (lead !== undefined && match.startsWith(lead) ? lead : '') + newlines(match));
}

const HTTP_CALL = /\bhttp\.(get|post|put|patch|del|head|options|request|batch|asyncRequest)\s*\(/g;
const URL_LITERAL = String.raw`(['"\x60])(https?:\/\/[^'"\x60\s$]+)`;

function scriptUrls(code: string, env: Record<string, string>): { urls: string[]; files: string[]; requests: number } {
  const src = withoutComments(code);
  const urls = new Set<string>();
  const add = (u: string) => {
    try {
      const url = new URL(u);
      urls.add(`${url.protocol}//${url.host}`);
    } catch {
      /* not a URL */
    }
  };
  for (const m of src.matchAll(new RegExp(String.raw`\bhttp\.(?:get|post|put|patch|del|head|options|asyncRequest)\s*\(\s*` + URL_LITERAL, 'g'))) add(m[2]!);
  for (const m of src.matchAll(new RegExp(String.raw`\bhttp\.(?:request|asyncRequest)\s*\(\s*['"][A-Za-z]+['"]\s*,\s*` + URL_LITERAL, 'g'))) add(m[2]!);
  for (const m of src.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+[\w$]*(?:url|host|base|endpoint|api|origin|server|target)[\w$]*\s*=\s*(?:__ENV\.([\w$]+)\s*(?:\|\||\?\?)\s*)?` + URL_LITERAL, 'gi'))) {
    // `__ENV.BASE_URL || 'https://…'`: the variable wins when the test sets it.
    const fromEnv = m[1] ? env[m[1]] : undefined;
    add(fromEnv || m[3]!);
  }
  for (const m of src.matchAll(new RegExp(String.raw`\b(?:url|baseUrl|baseURL|BASE_URL|host)\s*:\s*` + URL_LITERAL, 'g'))) add(m[2]!);
  const files = new Set<string>();
  for (const m of src.matchAll(/\bopen\s*\(\s*(['"\x60])([^'"\x60$]+)\1/g)) files.add(m[2]!.split(/[\\/]/).pop()!);
  return { urls: [...urls], files: [...files].filter(Boolean), requests: [...src.matchAll(HTTP_CALL)].length };
}

// ---------------------------------------------------------------- entry points

/** Origins of the absolute URL literals in a script's requests, for the allowlist check before a run. */
export function scriptOrigins(script: string, env: Record<string, string> = {}): string[] {
  return scriptUrls(script, env).urls;
}

/** Reads a script: never runs it. `env` is what __ENV holds (the test's variables). */
export function compileScript(script: string, env: Record<string, string> = {}): K6Program {
  const errors: K6Issue[] = [];
  const warnings: K6Issue[] = [];
  const empty: K6Program = {
    errors,
    warnings,
    scenarios: [],
    thresholds: [],
    options: {},
    exports: [],
    hasSetup: false,
    hasTeardown: false,
    modules: [],
    urls: [],
    files: [],
    requests: 0,
    code: '',
    runtime: { discardResponseBodies: false, setupTimeoutMs: 60_000, teardownTimeoutMs: 60_000, noSetup: false, noTeardown: false, noCookiesReset: false, throwOnError: false },
  };
  if (!script.trim()) {
    errors.push({ line: null, message: 'The script is empty' });
    return empty;
  }
  const t = transformModule(script);
  errors.push(...t.errors);
  try {
    syntaxCheck(t.code);
  } catch (e) {
    errors.push({ line: e instanceof ScriptError ? e.line : null, message: e instanceof Error ? e.message : String(e) });
  }
  const src = script.replace(/\r\n?/g, '\n');
  let optionsLine: number | null = null;
  let raw: Record<string, unknown> = {};
  try {
    const read = readOptions(src, t.exports.has('options'), env);
    if (read) {
      raw = read.options;
      optionsLine = read.line;
      for (const name of read.envUsed) if (env[name] === undefined) warnings.push({ line: read.line, message: `options read __ENV.${name}, which isn’t set; add it as a test variable` });
    }
  } catch (e) {
    errors.push({ line: e instanceof ScriptError ? e.line : null, message: e instanceof Error ? e.message : String(e) });
  }
  const mapper: Mapper = {
    error: (message) => errors.push({ line: optionsLine, message }),
    warn: (message) => warnings.push({ line: optionsLine, message }),
  };
  const mapped = mapOptions(raw, mapper, t.exports);
  if (t.modules.includes('k6/metrics')) warnings.push({ line: null, message: 'Custom metrics (k6/metrics) are accepted but not recorded yet' });
  const facts = scriptUrls(t.code, env);
  if (!facts.requests && !errors.length) warnings.push({ line: null, message: 'The script makes no http.* calls' });
  const exportsList = [...t.exports.keys()];
  return {
    errors,
    warnings,
    scenarios: mapped.scenarios,
    thresholds: mapped.thresholds,
    options: mapped.options,
    exports: exportsList,
    hasSetup: t.exports.has('setup'),
    hasTeardown: t.exports.has('teardown'),
    modules: t.modules,
    urls: facts.urls,
    files: facts.files,
    requests: facts.requests,
    code: t.code,
    runtime: mapped.runtime,
  };
}

/** The analysis the API returns (without the transformed code). */
export function analyzeScript(script: string, env: Record<string, string> = {}): K6Analysis {
  const { code: _code, runtime: _runtime, ...analysis } = compileScript(script, env);
  return analysis;
}

/** "line 12: …" for API errors. */
export function issueText(issue: K6Issue): string {
  return issue.line ? `Line ${issue.line}: ${issue.message}` : issue.message;
}
