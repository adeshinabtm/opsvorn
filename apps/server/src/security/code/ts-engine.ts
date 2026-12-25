// AST taint engine for the js.* taint rules, built on the TypeScript compiler's parser. It tracks
// scoped variables, destructuring, request aliases, guards (allow-lists, validators, early
// returns), callbacks and same-file function summaries. The compiler is loaded lazily: when it
// cannot be loaded, the token engine runs the same rules and marks findings reduced-fidelity.
import type * as TS from 'typescript';
import type { FlowStep } from '../../shared/codesec';
import type { RawFinding, RuleDef, SourceFile, TaintSpec } from './rules';
import { clip, positionAt } from './text';

export type TsMod = typeof TS;

let override: TsMod | null | undefined;
let loading: Promise<TsMod | null> | null = null;

/** Test hook: a compiler module to use, null to simulate a missing compiler, undefined to restore normal loading. */
export function setTypeScriptOverride(mod: TsMod | null | undefined): void {
  override = mod;
}

/** The TypeScript compiler, or null when it is not installed (or disabled with OPSVORN_CODESEC_NO_TS=1). */
export async function loadTypeScript(): Promise<TsMod | null> {
  if (override !== undefined) return override;
  if (process.env.OPSVORN_CODESEC_NO_TS === '1') return null;
  loading ??= import('typescript')
    .then((m) => {
      const mod = ((m as unknown as { default?: TsMod }).default ?? m) as unknown as TsMod;
      return typeof mod?.createSourceFile === 'function' ? mod : null;
    })
    .catch(() => null);
  return loading;
}

/** Larger files are analyzed by the token engine. */
export const AST_MAX_CHARS = 2_000_000;
const BUDGET = 150_000;
const MAX_SUMMARIES = 400;
const MAX_SUMMARY_PARAMS = 6;
const MARK = '\u0000param:';

type Flow = FlowStep[];
type Fn = TS.FunctionLikeDeclaration;

const CLEAN_CALL =
  /^(?:new )?(?:Number(?:\.\w+)?|parseInt|parseFloat|Boolean|isNaN|isFinite|Math\.\w+|Date(?:\.\w+)?|crypto\.random\w+|random\w*|uuid\w*|nanoid|Symbol)\($/;
const BOOLEAN_METHODS = new Set([
  'includes', 'startsWith', 'endsWith', 'test', 'indexOf', 'lastIndexOf', 'has', 'some', 'every', 'hasOwnProperty',
  'localeCompare', 'isArray', 'isInteger', 'findIndex', 'getTime', 'valueOf', 'charCodeAt', 'search',
]);
const IO_NAME =
  /^(?:get|find|fetch|load|query|select|read|lookup|count|exists|has|is|validate|check|verify|assert|ensure|require|import|create|insert|update|upsert|delete|remove|save|store|send|render|log|emit|dispatch|authenticate|authorize|hash|compare|sign|encrypt|decrypt)(?:[A-Z_\d]|$)/;
const PROPAGATING_RECEIVER = /^(?:path(?:\.posix|\.win32)?|url|util|querystring|qs|JSON|Buffer|String|Array|Object|_|lodash|he|entities|punycode|Reflect)\./;
const PROPAGATING_METHOD = /^(?:join|resolve|normalize|relative|format|parse|from|concat|decode\w*|unescape|replace\w*|stringify|raw|fromEntries|append)$/;
/** Calls that store an argument in the receiver (parts.push(x) taints parts). */
const MUTATORS = new Set(['push', 'unshift', 'splice', 'add', 'set', 'append']);
const MUTATOR_SKIP = /searchParams|[Hh]eaders|[Cc]ookies|^(?:res|response|reply|ctx)\b/;
const PARAM_CONTAINER = /^(?:values|params|parameters|bind|binds|bindings|replacements|args|arguments|variables)$/;
const WEAK_ROOT_EXCLUDED = new Set(['this', 'ctx', 'res', 'req', 'request', 'response', 'reply', 'window', 'document', 'module', 'exports', 'process', 'global', 'globalThis']);
const VALIDATOR_NAME = /^(?:is|has|validate|valid|check|verify|assert|ensure|allow|safe|whitelist|allowlist)/i;
const RECEIVER_CHECKS = new Set(['startsWith', 'endsWith', 'includes', 'indexOf', 'match', 'test', 'search']);
const ROUTE_METHODS = /^(?:get|post|put|patch|delete|del|all|use|options|head|route|handler|handle)$/;
const REQUEST_NAMES = new Set(['req', 'request', 'ctx', 'c', 'context', 'event', '_']);
const REQUEST_ROOTS = new Set(['req', 'request', 'ctx', 'ctx.request', 'c.req', 'event']);
const REQUEST_TYPE = /^(?:[\w$]+\.)?(?:Request|FastifyRequest|NextRequest|NextApiRequest|IncomingMessage|HonoRequest)\b/;
const CALLBACK_PARAM = new Map<string, number>([
  ['forEach', 0], ['map', 0], ['filter', 0], ['find', 0], ['findLast', 0], ['some', 0], ['every', 0], ['flatMap', 0], ['then', 0],
  ['reduce', 1], ['reduceRight', 1],
]);
const NEST_SOURCES = new Map([['Query', 'query'], ['Body', 'body'], ['Param', 'params'], ['Headers', 'headers'], ['Cookies', 'cookies']]);
/** Prefix and substring checks only guard URL and path sinks; other rules need a full-match validation. */
const PREFIX_GUARDED = /open-redirect|path-traversal|ssrf/;
/** Sink modules reached through aliases the sink regexes cannot see in the raw text. */
const ALIAS_HINT =
  /\b(?:require\s*\(\s*|from\s+)['"](?:node:)?(?:child_process|fs|fs\/promises|vm|http|https)['"]|\bpromisify\s*\(/;
const NESTED_WRITE = /\]\s*\[[^\]\n]*\]\s*=(?!=)/;
const BUILTIN_MODULES = new Set(['child_process', 'fs', 'fs.promises', 'http', 'https', 'vm', 'path', 'url', 'util', 'querystring', 'crypto', 'os', 'net']);
/** Cheap pre-check: request objects reached through types, decorators or destructured parameters. */
const REQUESTISH =
  /@(?:Query|Body|Param|Headers|Cookies|Req|Request)\s*\(|:\s*(?:[\w$]+\.)?(?:Request|FastifyRequest|NextRequest|NextApiRequest|IncomingMessage|HonoRequest)\b|\(\s*\{[^}]*\b(?:query|body|params|headers)\b|\.(?:query|body|params|headers|cookies)\b/;

interface SinkHit {
  param: number;
  start: number;
  end: number;
  label: string;
  /** Flow steps inside the function after the parameter. */
  steps: Flow;
}

interface Summary {
  /** Parameter index → steps by which it reaches the return value. */
  returns: Map<number, Flow>;
  /** A request source read inside the function that reaches the return value. */
  source: Flow | null;
  /** Sinks reached by a parameter. */
  sinks: SinkHit[];
}

interface Index {
  /** Named functions in the file; null when the name is ambiguous. */
  fns: Map<string, Fn | null>;
  methods: Map<TS.Node, Map<string, Fn>>;
}

interface Ctx {
  ts: TsMod;
  sf: TS.SourceFile;
  file: SourceFile;
  def: RuleDef;
  spec: TaintSpec;
  index: Index;
  out: RawFinding[];
  seen: Set<string>;
  summaries: Map<TS.Node, Summary | 'pending'>;
  summary: { param: number; fn: TS.Node; acc: Summary } | null;
  preset: Map<TS.Node, Array<Flow | null>>;
  budget: number;
  /** Top-level import and require aliases, the starting point for function summaries. */
  module: Scope;
}

interface Scope {
  env: Map<string, Flow>;
  /** Keys proven safe (validated or overwritten); checked before the source regexes. */
  clean: Set<string>;
  /** Local names that stand for a request object (r → req). */
  alias: Map<string, string>;
  /** Local names that stand for a callee (run → child_process.exec). */
  callee: Map<string, string>;
  fn: TS.Node | null;
}

function rootScope(): Scope {
  return { env: new Map(), clean: new Set(), alias: new Map(), callee: new Map(), fn: null };
}

function fork(s: Scope): Scope {
  return { env: new Map(s.env), clean: new Set(s.clean), alias: new Map(s.alias), callee: new Map(s.callee), fn: s.fn };
}

/** May-union of another path into the target. */
function join(into: Scope, other: Scope): void {
  for (const [k, v] of other.env) {
    if (!into.env.has(k)) {
      into.env.set(k, v);
      into.clean.delete(k);
    }
  }
  for (const k of [...into.clean]) if (!other.clean.has(k)) into.clean.delete(k);
  for (const [k, v] of other.alias) if (!into.alias.has(k)) into.alias.set(k, v);
  for (const [k, v] of other.callee) if (!into.callee.has(k)) into.callee.set(k, v);
}

function adopt(into: Scope, from: Scope): void {
  into.env = from.env;
  into.clean = from.clean;
  into.alias = from.alias;
  into.callee = from.callee;
}

function dropPrefix(env: Map<string, Flow>, prefix: string): void {
  for (const k of [...env.keys()]) if (k.startsWith(prefix)) env.delete(k);
}

function shadow(s: Scope, name: string): void {
  s.env.delete(name);
  dropPrefix(s.env, `${name}.`);
  s.clean.delete(name);
  s.alias.delete(name);
  s.callee.delete(name);
}

function cleanse(s: Scope, keys: Iterable<string>): void {
  for (const k of keys) {
    s.env.delete(k);
    dropPrefix(s.env, `${k}.`);
    s.clean.add(k);
  }
}

function markerOf(t: Flow | null | undefined): number | null {
  const l = t?.[0]?.label;
  return l && l.startsWith(MARK) ? Number(l.slice(MARK.length)) : null;
}

/** Prefers a real source over a parameter marker. */
function pick(a: Flow | null, b: Flow | null): Flow | null {
  if (a && markerOf(a) === null) return a;
  if (b && markerOf(b) === null) return b;
  return a ?? b;
}

function hit(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  const ok = re.test(text);
  re.lastIndex = 0;
  return ok;
}

const anchoredCache = new WeakMap<RegExp, RegExp>();

/** True when some match of the regex ends exactly at the end of the text. */
function endsWithMatch(re: RegExp, text: string): boolean {
  let a = anchoredCache.get(re);
  if (!a) {
    a = new RegExp(`(?:${re.source})$`, re.flags.replace(/[gym]/g, ''));
    anchoredCache.set(re, a);
  }
  return a.test(text);
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function code(c: Ctx, n: TS.Node): string {
  return c.file.masked.code.slice(n.getStart(c.sf), n.end);
}

function bare(c: Ctx, n: TS.Node): string {
  return c.file.masked.bare.slice(n.getStart(c.sf), n.end);
}

function at(c: Ctx, offset: number): { line: number; col: number } {
  return positionAt(c.file.starts, offset);
}

function step(c: Ctx, n: TS.Node, kind: FlowStep['kind'], label?: string): FlowStep {
  const { line, col } = at(c, n.getStart(c.sf));
  return { path: c.file.path, line, col, kind, label: clip(label ?? oneLine(c.file.codeLines[line - 1] ?? ''), 80) };
}

/** Appends a step for the node's line, keeping the source and the last few steps. */
function extend(c: Ctx, t: Flow, n: TS.Node, kind: FlowStep['kind'] = 'step'): Flow {
  const { line } = at(c, n.getStart(c.sf));
  const last = t[t.length - 1];
  if (last && last.line === line && last.path === c.file.path) return t;
  return [t[0]!, ...t.slice(1).slice(-4), step(c, n, kind)];
}

/** Joins flows, keeping the source and the most recent steps. */
function concat(...parts: Flow[]): Flow {
  const all = parts.flat();
  return all.length <= 7 ? all : [all[0]!, ...all.slice(-6)];
}

function unwrap(c: Ctx, n: TS.Node): TS.Node {
  const ts = c.ts;
  let cur = n;
  for (;;) {
    if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur) || ts.isAwaitExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) cur = cur.expression;
    else return cur;
  }
}

function moduleAlias(spec: string): string {
  const s = spec.replace(/^node:/, '');
  if (/^[./]/.test(s)) return 'local';
  return s.replace(/^@/, '').replace(/[^\w/]/g, '_').replace(/\//g, '.');
}

/** Dotted text of an access chain: a.b, x.lit for literal keys, [] for computed keys, () for calls. */
function chain(c: Ctx, node: TS.Node, depth = 0): string {
  const ts = c.ts;
  const n = unwrap(c, node);
  if (depth > 40) return '⟨⟩';
  if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) return n.text;
  if (n.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (n.kind === ts.SyntaxKind.SuperKeyword) return 'super';
  if (ts.isPropertyAccessExpression(n)) return `${chain(c, n.expression, depth + 1)}.${n.name.text}`;
  if (ts.isElementAccessExpression(n)) {
    const a = n.argumentExpression;
    if (ts.isStringLiteralLike(a) || ts.isNumericLiteral(a)) return `${chain(c, n.expression, depth + 1)}.${a.text}`;
    return `${chain(c, n.expression, depth + 1)}[]`;
  }
  if (ts.isCallExpression(n)) {
    const arg = n.arguments[0];
    if (ts.isIdentifier(n.expression) && n.expression.text === 'require' && arg && ts.isStringLiteralLike(arg)) return moduleAlias(arg.text);
    return `${chain(c, n.expression, depth + 1)}()`;
  }
  if (ts.isNewExpression(n)) return `new ${chain(c, n.expression, depth + 1)}()`;
  return '⟨⟩';
}

/** A trackable variable key (identifiers and plain property chains). */
function keyOf(c: Ctx, n: TS.Node): string | null {
  const k = chain(c, n);
  return /[()[\]⟨ ]/.test(k) ? null : k;
}

function rootOf(key: string): string {
  return /^[^.()[\]]+/.exec(key)?.[0] ?? key;
}

/** Replaces the root of a chain with what it aliases (a request object or an imported callee). */
function substitute(s: Scope, text: string, callees: boolean): string {
  const root = rootOf(text);
  const rep = (callees ? s.callee.get(root) : undefined) ?? s.alias.get(root);
  return rep ? rep + text.slice(root.length) : text;
}

/** The callee as the sink/source regexes expect it: "db.query(", "new URL(", "req.json()". */
function probeOf(c: Ctx, s: Scope, n: TS.CallExpression | TS.NewExpression, closed = false): string {
  const isNew = c.ts.isNewExpression(n);
  const base = `${isNew ? 'new ' : ''}${substitute(s, chain(c, n.expression), true)}(`;
  return closed && !(n.arguments?.length ?? 0) ? `${base})` : base;
}

function isSource(c: Ctx, text: string): boolean {
  return c.spec.sources.some((re) => hit(re, text));
}

/** Source test for a variable key, through request aliases (r.query) and value aliases (loc = window.location). */
function isSourceKey(c: Ctx, s: Scope, key: string): boolean {
  if (isSource(c, substitute(s, key, false))) return true;
  const root = rootOf(key);
  const rep = s.callee.get(root);
  return !!rep && isSource(c, rep + key.slice(root.length));
}

function isSanitizer(c: Ctx, probe: string, closed: string): boolean {
  return (c.spec.sanitizers ?? []).some((re) => endsWithMatch(re, probe) || endsWithMatch(re, closed));
}

/** The callee as written, before alias substitution (`escapeHtml(` rather than its module `escape_html(`). */
function rawProbeOf(c: Ctx, n: TS.CallExpression | TS.NewExpression): string {
  return `${c.ts.isNewExpression(n) ? 'new ' : ''}${chain(c, n.expression)}(`;
}

function sourceFlow(c: Ctx, n: TS.Node): Flow {
  return [step(c, n, 'source', oneLine(code(c, n)))];
}

// ------------------------------------------------------------------- expression taint

function propName(c: Ctx, name: TS.PropertyName | TS.BindingName): string | null {
  const ts = c.ts;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name)) return name.text;
  return null;
}

function keyTaint(c: Ctx, s: Scope, key: string, n: TS.Node): Flow | null {
  if (s.clean.has(key)) return null;
  const t = s.env.get(key);
  if (t) return t;
  return isSourceKey(c, s, key) ? sourceFlow(c, n) : null;
}

/** Most specific recorded state for a key or one of its prefixes (a.b.c → a.b → a). */
function prefixState(s: Scope, key: string): Flow | 'clean' | null {
  let k = key;
  for (;;) {
    if (s.clean.has(k)) return 'clean';
    const t = s.env.get(k);
    if (t) return t;
    const i = k.lastIndexOf('.');
    if (i <= 0) return null;
    k = k.slice(0, i);
  }
}

function accessTaint(c: Ctx, s: Scope, n: TS.PropertyAccessExpression | TS.ElementAccessExpression): Flow | null {
  const ts = c.ts;
  if (ts.isPropertyAccessExpression(n) && n.name.text === 'length') return null;
  const text = chain(c, n);
  const keyed = !/[()[\]⟨ ]/.test(text);
  if (keyed) {
    const st = prefixState(s, text);
    if (st === 'clean') return null;
    if (st) return st;
  }
  if (keyed ? isSourceKey(c, s, text) : isSource(c, substitute(s, text, false))) return sourceFlow(c, n);
  return keyed ? null : taintOf(c, s, n.expression);
}

/** x.replace(/[^a-z0-9]/g, '') keeps only allowed characters. */
function stripsToSafe(c: Ctx, args: readonly TS.Expression[]): boolean {
  const [re, rep] = args;
  return (
    !!re &&
    !!rep &&
    re.kind === c.ts.SyntaxKind.RegularExpressionLiteral &&
    /^\/\[\^(?:[^\]\\]|\\.)*\][+*]?\/[a-z]*$/.test(re.getText(c.sf)) &&
    c.ts.isStringLiteralLike(rep) &&
    rep.text === ''
  );
}

function callTaint(c: Ctx, s: Scope, n: TS.CallExpression | TS.NewExpression): Flow | null {
  const ts = c.ts;
  const probe = probeOf(c, s, n);
  const closed = probeOf(c, s, n, true);
  if (CLEAN_CALL.test(probe)) return null;
  if (isSanitizer(c, probe, closed)) return null;
  const raw = rawProbeOf(c, n);
  if (raw !== probe && isSanitizer(c, raw, raw)) return null;
  const callee = unwrap(c, n.expression);
  const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
  const args = n.arguments ?? [];
  if (method && BOOLEAN_METHODS.has(method)) return null;
  if ((method === 'replace' || method === 'replaceAll') && stripsToSafe(c, args)) return null;
  if (isSource(c, closed)) return sourceFlow(c, n);
  if (ts.isPropertyAccessExpression(callee)) {
    const r = taintOf(c, s, callee.expression);
    if (r) return r;
  }
  const fn = resolveFn(c, s, n);
  if (fn) {
    const sum = summaryOf(c, fn);
    if (sum) {
      for (const [i, steps] of sum.returns) {
        const a = args[i];
        const t = a ? taintOf(c, s, a) : null;
        if (t) return concat(t, [step(c, n, 'call')], steps);
      }
      return sum.source ? concat(sum.source, [step(c, n, 'call')]) : null;
    }
  }
  if (!ts.isNewExpression(n)) {
    if (ts.isIdentifier(callee)) {
      if (IO_NAME.test(callee.text)) return null;
    } else if (!method || (!PROPAGATING_RECEIVER.test(probe) && !PROPAGATING_METHOD.test(method))) return null;
  }
  for (const a of args) {
    const t = taintOf(c, s, a);
    if (t) return t;
  }
  return null;
}

function taintOf(c: Ctx, s: Scope, node: TS.Node | undefined): Flow | null {
  if (!node || --c.budget < 0) return null;
  const ts = c.ts;
  const n = node;
  if (
    ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isAwaitExpression(n) ||
    ts.isSatisfiesExpression(n) ||
    ts.isTypeAssertionExpression(n) ||
    ts.isSpreadElement(n) ||
    ts.isSpreadAssignment(n) ||
    ts.isJsxExpression(n) ||
    ts.isYieldExpression(n)
  )
    return taintOf(c, s, n.expression);
  if (ts.isIdentifier(n)) return n.text === 'undefined' ? null : keyTaint(c, s, n.text, n);
  if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return accessTaint(c, s, n);
  if (ts.isCallExpression(n) || ts.isNewExpression(n)) return callTaint(c, s, n);
  if (ts.isTemplateExpression(n)) {
    for (const sp of n.templateSpans) {
      const t = taintOf(c, s, sp.expression);
      if (t) return t;
    }
    return null;
  }
  // sql`…${x}` and friends bind their values; only raw/unsafe tags splice them into the text.
  if (ts.isTaggedTemplateExpression(n)) return /raw|unsafe/i.test(chain(c, n.tag)) ? taintOf(c, s, n.template) : null;
  if (ts.isBinaryExpression(n)) {
    const K = ts.SyntaxKind;
    switch (n.operatorToken.kind) {
      case K.PlusToken:
      case K.BarBarToken:
      case K.QuestionQuestionToken:
      case K.PlusEqualsToken:
      case K.BarBarEqualsToken:
      case K.QuestionQuestionEqualsToken:
        return pick(taintOf(c, s, n.left), taintOf(c, s, n.right));
      case K.AmpersandAmpersandToken:
      case K.AmpersandAmpersandEqualsToken:
      case K.EqualsToken:
      case K.CommaToken:
        return taintOf(c, s, n.right);
      default:
        return null;
    }
  }
  if (ts.isConditionalExpression(n)) {
    const yes = thenKeys(c, s, n.condition);
    const no = elseKeys(c, s, n.condition);
    const ys = yes.length ? fork(s) : s;
    const ns = no.length ? fork(s) : s;
    cleanse(ys, yes);
    cleanse(ns, no);
    return pick(taintOf(c, ys, n.whenTrue), taintOf(c, ns, n.whenFalse));
  }
  if (ts.isObjectLiteralExpression(n)) {
    for (const p of n.properties) {
      let t: Flow | null = null;
      if (ts.isPropertyAssignment(p)) {
        const name = propName(c, p.name);
        if (name && PARAM_CONTAINER.test(name)) continue;
        t = taintOf(c, s, p.initializer);
      } else if (ts.isShorthandPropertyAssignment(p)) {
        if (PARAM_CONTAINER.test(p.name.text)) continue;
        t = keyTaint(c, s, p.name.text, p.name);
      } else if (ts.isSpreadAssignment(p)) t = taintOf(c, s, p.expression);
      if (t) return t;
    }
    return null;
  }
  if (ts.isArrayLiteralExpression(n)) {
    for (const e of n.elements) {
      const t = taintOf(c, s, e);
      if (t) return t;
    }
  }
  return null;
}

// ------------------------------------------------------------------- guards

function intersect(a: string[], b: string[]): string[] {
  return a.filter((k) => b.includes(k));
}

function isConstLike(c: Ctx, node: TS.Node): boolean {
  const ts = c.ts;
  const n = unwrap(c, node);
  const K = ts.SyntaxKind;
  if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) || n.kind === K.TrueKeyword || n.kind === K.FalseKeyword || n.kind === K.NullKeyword) return true;
  if (ts.isIdentifier(n)) return n.text === 'undefined' || /^[A-Z][A-Z0-9_]*$/.test(n.text);
  if (ts.isPropertyAccessExpression(n)) return /^[A-Z]/.test(chain(c, n)) && keyOf(c, n) !== null;
  if (ts.isPrefixUnaryExpression(n)) return ts.isNumericLiteral(n.operand);
  return false;
}

/** x === 'literal', CONSTANT === x, typeof x === 'number'. */
function eqKey(c: Ctx, n: TS.BinaryExpression): string | null {
  const ts = c.ts;
  const l = unwrap(c, n.left);
  const r = unwrap(c, n.right);
  for (const [a, b] of [
    [l, r],
    [r, l],
  ] as const) {
    if (ts.isTypeOfExpression(a) && ts.isStringLiteralLike(b)) return /^(?:number|boolean|undefined)$/.test(b.text) ? keyOf(c, a.expression) : null;
    if (isConstLike(c, b) && !isConstLike(c, a)) {
      const k = keyOf(c, a);
      if (k) return k;
    }
  }
  return null;
}

function calleeName(c: Ctx, n: TS.CallExpression): string {
  const callee = unwrap(c, n.expression);
  return c.ts.isIdentifier(callee) ? callee.text : c.ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
}

/** The key a single positive check validates: ALLOWED.includes(x), RE.test(x), isValid(x), x === 'a', x in MAP. */
function checkKey(c: Ctx, s: Scope, e: TS.Node): string | null {
  const ts = c.ts;
  const n = unwrap(c, e);
  const K = ts.SyntaxKind;
  if (ts.isCallExpression(n)) {
    const arg = n.arguments[0];
    if (!arg || ts.isSpreadElement(arg)) return null;
    const k = keyOf(c, arg);
    if (!k) return null;
    const name = calleeName(c, n);
    const callee = unwrap(c, n.expression);
    if (ts.isPropertyAccessExpression(callee) && (name === 'includes' || name === 'has' || name === 'test')) return taintOf(c, s, callee.expression) ? null : k;
    if (name !== 'isNaN' && VALIDATOR_NAME.test(name)) return k;
    return null;
  }
  if (ts.isBinaryExpression(n)) {
    const op = n.operatorToken.kind;
    if (op === K.EqualsEqualsEqualsToken || op === K.EqualsEqualsToken) return eqKey(c, n);
    if (op === K.InKeyword) return keyOf(c, n.left);
  }
  return null;
}

/** Keys proven safe when the condition is true. */
function thenKeys(c: Ctx, s: Scope, e: TS.Node): string[] {
  const ts = c.ts;
  const n = unwrap(c, e);
  const K = ts.SyntaxKind;
  if (ts.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken) return elseKeys(c, s, n.operand);
  if (ts.isBinaryExpression(n)) {
    const op = n.operatorToken.kind;
    if (op === K.AmpersandAmpersandToken) return [...thenKeys(c, s, n.left), ...thenKeys(c, s, n.right)];
    if (op === K.BarBarToken) return intersect(thenKeys(c, s, n.left), thenKeys(c, s, n.right));
  }
  const k = checkKey(c, s, n);
  return k ? [k] : [];
}

/** Keys proven safe when the condition is false. */
function elseKeys(c: Ctx, s: Scope, e: TS.Node): string[] {
  const ts = c.ts;
  const n = unwrap(c, e);
  const K = ts.SyntaxKind;
  if (ts.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken) return thenKeys(c, s, n.operand);
  if (ts.isBinaryExpression(n)) {
    const op = n.operatorToken.kind;
    if (op === K.BarBarToken) return [...elseKeys(c, s, n.left), ...elseKeys(c, s, n.right)];
    if (op === K.AmpersandAmpersandToken) return intersect(elseKeys(c, s, n.left), elseKeys(c, s, n.right));
    if (op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken) {
      const k = eqKey(c, n);
      return k ? [k] : [];
    }
  }
  if (ts.isCallExpression(n) && calleeName(c, n) === 'isNaN' && n.arguments[0]) {
    const k = keyOf(c, n.arguments[0]);
    return k ? [k] : [];
  }
  return [];
}

/** Values checked with startsWith/includes/match/… anywhere in a condition. */
function receiverKeys(c: Ctx, e: TS.Node): string[] {
  const ts = c.ts;
  const out: string[] = [];
  const prefixOk = PREFIX_GUARDED.test(c.def.id);
  const walk = (n: TS.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = unwrap(c, n.expression);
      const m = ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
      if (ts.isPropertyAccessExpression(callee) && RECEIVER_CHECKS.has(m) && (prefixOk || m === 'match' || m === 'test' || m === 'search')) {
        const k = keyOf(c, callee.expression);
        if (k && !/^[A-Z][A-Z0-9_]*$/.test(rootOf(k))) out.push(k);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(e);
  return out;
}

// ------------------------------------------------------------------- statements

function isFn(c: Ctx, n: TS.Node): n is Fn {
  const ts = c.ts;
  return ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);
}

function terminates(c: Ctx, st: TS.Node | undefined): boolean {
  const ts = c.ts;
  if (!st) return false;
  if (ts.isReturnStatement(st) || ts.isThrowStatement(st) || ts.isBreakStatement(st) || ts.isContinueStatement(st)) return true;
  if (ts.isBlock(st)) return terminates(c, st.statements[st.statements.length - 1]);
  if (ts.isIfStatement(st)) return !!st.elseStatement && terminates(c, st.thenStatement) && terminates(c, st.elseStatement);
  if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression)) return /^process\.exit\($/.test(`${chain(c, st.expression.expression)}(`);
  return false;
}

function exits(c: Ctx, st: TS.Node | undefined): boolean {
  const ts = c.ts;
  if (!st) return false;
  if (ts.isReturnStatement(st) || ts.isThrowStatement(st)) return true;
  if (ts.isBlock(st)) return exits(c, st.statements[st.statements.length - 1]);
  return false;
}

function setVar(c: Ctx, s: Scope, key: string, t: Flow | null, n: TS.Node): void {
  if (t) {
    s.env.set(key, extend(c, t, n));
    s.clean.delete(key);
    return;
  }
  s.env.delete(key);
  dropPrefix(s.env, `${key}.`);
  if (key.includes('.')) s.clean.add(key);
  else s.clean.delete(key);
}

/** Records what a new variable stands for: a request object (r = req) or a callee (run = cp.exec, promisify(exec)). */
function aliasFrom(c: Ctx, s: Scope, name: string, init: TS.Node): void {
  const ts = c.ts;
  s.alias.delete(name);
  s.callee.delete(name);
  const n = unwrap(c, init);
  if (ts.isCallExpression(n) && /(?:^|\.)promisify\($/.test(probeOf(c, s, n)) && n.arguments[0]) {
    const k = keyOf(c, n.arguments[0]);
    if (k) s.callee.set(name, substitute(s, k, true));
    return;
  }
  const k = keyOf(c, n);
  if (!k) return;
  const full = substitute(s, k, false);
  if (REQUEST_ROOTS.has(full)) s.alias.set(name, full);
  else s.callee.set(name, substitute(s, k, true));
}

/** Binds a declaration or parameter name; object patterns read base.prop so sources and validated keys stay precise. */
function bindName(c: Ctx, s: Scope, name: TS.BindingName, t: Flow | null, base: string | null, n: TS.Node): void {
  const ts = c.ts;
  if (ts.isIdentifier(name)) {
    shadow(s, name.text);
    setVar(c, s, name.text, t, n);
    if (base && !t) {
      const full = substitute(s, base, false);
      if (REQUEST_ROOTS.has(full)) s.alias.set(name.text, full);
    }
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const el of name.elements) {
      if (el.dotDotDotToken) {
        bindName(c, s, el.name, t, base, el);
        continue;
      }
      const prop = el.propertyName ? propName(c, el.propertyName) : propName(c, el.name);
      const key = base && prop ? `${base}.${prop}` : null;
      let et: Flow | null = null;
      if (key) {
        const st = prefixState(s, key);
        if (st && st !== 'clean') et = st;
        else if (!st && isSourceKey(c, s, key)) et = sourceFlow(c, el);
      } else et = t;
      if (!et && el.initializer) et = taintOf(c, s, el.initializer);
      bindName(c, s, el.name, et, key, el);
      if (key && ts.isIdentifier(el.name) && !et) s.callee.set(el.name.text, substitute(s, key, true));
    }
    return;
  }
  for (const el of name.elements) if (ts.isBindingElement(el)) bindName(c, s, el.name, t, null, el);
}

function declare(c: Ctx, s: Scope, d: TS.VariableDeclaration): void {
  const init = d.initializer;
  if (init) visit(c, s, init);
  const t = init ? taintOf(c, s, init) : null;
  const base = init ? keyOf(c, init) : null;
  bindName(c, s, d.name, t, base, d);
  if (init && c.ts.isIdentifier(d.name) && !t) aliasFrom(c, s, d.name.text, init);
}

function handleImport(c: Ctx, s: Scope, node: TS.ImportDeclaration): void {
  const ts = c.ts;
  const clause = node.importClause;
  if (!clause || clause.isTypeOnly || !ts.isStringLiteralLike(node.moduleSpecifier)) return;
  const mod = moduleAlias(node.moduleSpecifier.text);
  if (clause.name && BUILTIN_MODULES.has(mod)) s.callee.set(clause.name.text, mod);
  const nb = clause.namedBindings;
  if (!nb) return;
  if (ts.isNamespaceImport(nb)) {
    if (BUILTIN_MODULES.has(mod)) s.callee.set(nb.name.text, mod);
    return;
  }
  for (const el of nb.elements) {
    const imported = (el.propertyName ?? el.name).text;
    s.callee.set(el.name.text, `${mod}.${imported}`);
  }
}

function isRouteCallback(c: Ctx, fn: Fn): boolean {
  const ts = c.ts;
  const p = fn.parent;
  if (!p || !ts.isCallExpression(p) || !p.arguments.some((a) => a === fn)) return false;
  const callee = unwrap(c, p.expression);
  if (!ts.isPropertyAccessExpression(callee) || !ROUTE_METHODS.test(callee.name.text)) return false;
  const first = p.arguments[0];
  return fn.parameters.length >= 2 || (!!first && ts.isStringLiteralLike(first));
}

/** NestJS @Query()/@Body()/@Param()/@Headers()/@Cookies() parameters; @Req() aliases the request. */
function decoratorSource(c: Ctx, s: Scope, p: TS.ParameterDeclaration): Flow | null {
  const ts = c.ts;
  const decos = ts.canHaveDecorators(p) ? (ts.getDecorators(p) ?? []) : [];
  for (const d of decos) {
    const e = d.expression;
    if (!ts.isCallExpression(e)) continue;
    const name = chain(c, e.expression);
    if ((name === 'Req' || name === 'Request') && ts.isIdentifier(p.name)) {
      s.alias.set(p.name.text, 'req');
      return null;
    }
    const part = NEST_SOURCES.get(name);
    if (!part) continue;
    const typeText = p.type ? p.type.getText(c.sf) : '';
    if (/^(?:number|boolean|bigint)$/.test(typeText)) return null;
    if (e.arguments.some((a) => /Parse\w*Pipe/.test(a.getText(c.sf)))) return null;
    const first = e.arguments[0];
    const synth = `req.${part}${first && ts.isStringLiteralLike(first) ? `.${first.text}` : ''}`;
    return isSource(c, synth) ? [step(c, p, 'source', oneLine(code(c, p)))] : null;
  }
  return null;
}

function walkFunction(c: Ctx, outer: Scope, fn: Fn): void {
  const ts = c.ts;
  if (!fn.body) return;
  const s = fork(outer);
  s.fn = fn;
  const preset = c.preset.get(fn);
  if (preset) c.preset.delete(fn);
  const route = isRouteCallback(c, fn);
  const summarizing = c.summary?.fn === fn ? c.summary.param : null;
  fn.parameters.forEach((p, i) => {
    if (ts.isIdentifier(p.name)) shadow(s, p.name.text);
    let t: Flow | null = preset?.[i] ?? null;
    if (summarizing === i) t = [{ path: c.file.path, ...at(c, p.getStart(c.sf)), kind: 'source', label: `${MARK}${i}` }];
    if (!t) t = decoratorSource(c, s, p);
    if (ts.isIdentifier(p.name)) {
      const name = p.name.text;
      if (t) setVar(c, s, name, t, p);
      else if (s.alias.has(name)) return; // @Req()
      else if (route && i === 0 && !REQUEST_NAMES.has(name)) s.alias.set(name, 'req');
      else if (p.type && REQUEST_TYPE.test(p.type.getText(c.sf))) s.alias.set(name, 'req');
      return;
    }
    bindName(c, s, p.name, t, !t && route && i === 0 ? 'req' : null, p);
  });
  if (ts.isBlock(fn.body)) block(c, s, fn.body.statements);
  else {
    visit(c, s, fn.body);
    recordReturn(c, s, fn.body);
  }
}

function block(c: Ctx, s: Scope, list: readonly TS.Statement[]): void {
  for (const st of list) {
    if (c.budget < 0) return;
    visit(c, s, st);
  }
}

function recordReturn(c: Ctx, s: Scope, e: TS.Node): void {
  const sum = c.summary;
  if (!sum || s.fn !== sum.fn) return;
  const t = taintOf(c, s, e);
  if (!t) return;
  const m = markerOf(t);
  if (m === null) sum.acc.source ??= extend(c, t, e);
  else if (m === sum.param && !sum.acc.returns.has(m)) sum.acc.returns.set(m, extend(c, t, e).slice(1));
}

function handleIf(c: Ctx, s: Scope, node: TS.IfStatement): void {
  visit(c, s, node.expression);
  const yes = thenKeys(c, s, node.expression);
  const no = elseKeys(c, s, node.expression);
  const a = fork(s);
  cleanse(a, yes);
  visit(c, a, node.thenStatement);
  const b = fork(s);
  cleanse(b, no);
  if (!node.elseStatement) {
    // if (!ok) return; — the rest of the block only runs when the checks passed.
    if (terminates(c, node.thenStatement)) cleanse(b, receiverKeys(c, node.expression));
    else join(b, a);
    adopt(s, b);
    return;
  }
  visit(c, b, node.elseStatement);
  const ta = terminates(c, node.thenStatement);
  const tb = terminates(c, node.elseStatement);
  if (ta && !tb) adopt(s, b);
  else if (tb && !ta) adopt(s, a);
  else {
    adopt(s, a);
    join(s, b);
  }
}

/** Runs a loop body twice so values assigned late in one iteration reach the next. */
function loop(c: Ctx, s: Scope, body: (inner: Scope) => void): void {
  const first = fork(s);
  body(first);
  const size = s.env.size;
  join(s, first);
  if (s.env.size === size) return;
  const second = fork(s);
  body(second);
  join(s, second);
}

function handleForOf(c: Ctx, s: Scope, node: TS.ForOfStatement | TS.ForInStatement): void {
  const ts = c.ts;
  visit(c, s, node.expression);
  const t = taintOf(c, s, node.expression);
  loop(c, s, (inner) => {
    const init = node.initializer;
    if (ts.isVariableDeclarationList(init)) for (const d of init.declarations) bindName(c, inner, d.name, t ? extend(c, t, node) : null, null, d);
    else assignTarget(c, inner, init, t, node);
    visit(c, inner, node.statement);
  });
}

function handleSwitch(c: Ctx, s: Scope, node: TS.SwitchStatement): void {
  const ts = c.ts;
  visit(c, s, node.expression);
  const key = keyOf(c, node.expression);
  const outs: Scope[] = [];
  let carry: Scope | null = null;
  let hasDefault = false;
  for (const clause of node.caseBlock.clauses) {
    const b: Scope = carry ?? fork(s);
    if (ts.isCaseClause(clause)) {
      visit(c, b, clause.expression);
      if (key && !carry && isConstLike(c, clause.expression)) cleanse(b, [key]);
    } else hasDefault = true;
    block(c, b, clause.statements);
    const last = clause.statements[clause.statements.length - 1];
    if (exits(c, last)) carry = null;
    else if (terminates(c, last)) {
      outs.push(b);
      carry = null;
    } else carry = b;
  }
  if (carry) outs.push(carry);
  if (!hasDefault) outs.push(fork(s));
  if (!outs.length) return;
  adopt(s, outs[0]!);
  for (const o of outs.slice(1)) join(s, o);
}

function handleTry(c: Ctx, s: Scope, node: TS.TryStatement): void {
  const ts = c.ts;
  const t = fork(s);
  block(c, t, node.tryBlock.statements);
  let caught: Scope | null = null;
  if (node.catchClause) {
    caught = fork(s);
    join(caught, t);
    const v = node.catchClause.variableDeclaration;
    if (v) {
      if (ts.isIdentifier(v.name)) shadow(caught, v.name.text);
      bindName(c, caught, v.name, null, null, v);
    }
    block(c, caught, node.catchClause.block.statements);
  }
  adopt(s, t);
  if (caught) join(s, caught);
  if (node.finallyBlock) block(c, s, node.finallyBlock.statements);
}

function visit(c: Ctx, s: Scope, node: TS.Node | undefined): void {
  if (!node || --c.budget < 0) return;
  const ts = c.ts;
  const K = ts.SyntaxKind;
  const n = node;
  if ((n.kind >= K.FirstTypeNode && n.kind <= K.LastTypeNode) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
  if (isFn(c, n)) return walkFunction(c, s, n);
  if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
    const inner = fork(s);
    ts.forEachChild(n, (ch) => visit(c, inner, ch));
    return;
  }
  if (ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n)) return block(c, s, n.statements);
  if (ts.isVariableDeclarationList(n)) {
    for (const d of n.declarations) declare(c, s, d);
    return;
  }
  if (ts.isImportDeclaration(n)) return handleImport(c, s, n);
  if (ts.isIfStatement(n)) return handleIf(c, s, n);
  if (ts.isForOfStatement(n) || ts.isForInStatement(n)) return handleForOf(c, s, n);
  if (ts.isForStatement(n)) {
    if (n.initializer) visit(c, s, n.initializer);
    loop(c, s, (inner) => {
      visit(c, inner, n.condition);
      visit(c, inner, n.statement);
      visit(c, inner, n.incrementor);
    });
    return;
  }
  if (ts.isWhileStatement(n) || ts.isDoStatement(n)) {
    loop(c, s, (inner) => {
      visit(c, inner, n.expression);
      visit(c, inner, n.statement);
    });
    return;
  }
  if (ts.isSwitchStatement(n)) return handleSwitch(c, s, n);
  if (ts.isTryStatement(n)) return handleTry(c, s, n);
  if (ts.isReturnStatement(n)) {
    if (n.expression) {
      visit(c, s, n.expression);
      recordReturn(c, s, n.expression);
    }
    return;
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment) return assignment(c, s, n);
  if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
    if (ts.isCallExpression(n)) presetCallbacks(c, s, n);
    ts.forEachChild(n, (ch) => visit(c, s, ch));
    callSinks(c, s, n);
    if (ts.isCallExpression(n)) {
      mutation(c, s, n);
      helperSinks(c, s, n);
    }
    return;
  }
  ts.forEachChild(n, (ch) => visit(c, s, ch));
}

// ------------------------------------------------------------------- assignments, sinks, summaries

function assignTarget(c: Ctx, s: Scope, left: TS.Node, t: Flow | null, n: TS.Node): void {
  const ts = c.ts;
  const l = unwrap(c, left);
  if (ts.isIdentifier(l)) return setVar(c, s, l.text, t, n);
  if (ts.isObjectLiteralExpression(l)) {
    for (const p of l.properties) {
      if (ts.isShorthandPropertyAssignment(p)) setVar(c, s, p.name.text, t, n);
      else if (ts.isPropertyAssignment(p)) assignTarget(c, s, p.initializer, t, n);
      else if (ts.isSpreadAssignment(p)) assignTarget(c, s, p.expression, t, n);
    }
    return;
  }
  if (ts.isArrayLiteralExpression(l)) {
    for (const e of l.elements) assignTarget(c, s, ts.isSpreadElement(e) ? e.expression : e, t, n);
    return;
  }
  if (ts.isPropertyAccessExpression(l) || ts.isElementAccessExpression(l)) {
    const key = keyOf(c, l);
    if (key) setVar(c, s, key, t, n);
    // obj.sql = tainted: passing obj along carries the value too.
    const root = rootOf(chain(c, l));
    if (t && /^[\w$]+$/.test(root) && !WEAK_ROOT_EXCLUDED.has(root) && !s.env.has(root)) {
      s.env.set(root, extend(c, t, n));
      s.clean.delete(root);
    }
  }
}

function assignment(c: Ctx, s: Scope, n: TS.BinaryExpression): void {
  const ts = c.ts;
  const K = ts.SyntaxKind;
  visit(c, s, n.right);
  ts.forEachChild(unwrap(c, n.left), (ch) => visit(c, s, ch));
  const op = n.operatorToken.kind;
  const rt = taintOf(c, s, n.right);
  if (op === K.EqualsToken || op === K.PlusEqualsToken) assignSinks(c, s, n, rt);
  if (c.def.id === 'js.prototype-pollution') protoPollution(c, s, n, rt);
  if (op === K.EqualsToken) assignTarget(c, s, n.left, rt, n);
  else if (op === K.PlusEqualsToken || op === K.BarBarEqualsToken || op === K.QuestionQuestionEqualsToken || op === K.AmpersandAmpersandEqualsToken) {
    if (rt) assignTarget(c, s, n.left, rt, n);
  } else assignTarget(c, s, n.left, null, n);
}

function assignSinks(c: Ctx, s: Scope, n: TS.BinaryExpression, rt: Flow | null): void {
  if (!rt) return;
  const probe = `${substitute(s, chain(c, n.left), true)} =`;
  let text: string | null = null;
  for (const sk of c.spec.sinks) {
    if (!endsWithMatch(sk.re, probe)) continue;
    text ??= code(c, n);
    if (sk.when && !hit(sk.when, text)) continue;
    if (sk.unless && hit(sk.unless, text)) continue;
    if (sk.argMatch && !hit(sk.argMatch, bare(c, n.right))) continue;
    report(c, n.left.getStart(c.sf), n.operatorToken.end, rt, `${sk.label}: ${oneLine(text)}`);
    return;
  }
}

/** target[k1][k2] = v with a request-controlled k1 can write to Object.prototype. */
function protoPollution(c: Ctx, s: Scope, n: TS.BinaryExpression, rt: Flow | null): void {
  const ts = c.ts;
  const l = unwrap(c, n.left);
  if (!ts.isElementAccessExpression(l)) return;
  const inner = unwrap(c, l.expression);
  if (!ts.isElementAccessExpression(inner)) return;
  const k1 = taintOf(c, s, inner.argumentExpression);
  if (!k1 || !(rt || taintOf(c, s, l.argumentExpression))) return;
  report(c, l.getStart(c.sf), n.operatorToken.end, k1, `prototype pollution: ${oneLine(code(c, n))}`);
}

/** Where a call sink starts: the dot before the method name (as the token engine reports it), else the call. */
function sinkStart(c: Ctx, n: TS.CallExpression | TS.NewExpression): number {
  const ts = c.ts;
  const callee = unwrap(c, n.expression);
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(callee)) {
    const text = c.file.text;
    let i = callee.name.getStart(c.sf) - 1;
    while (i > 0 && /\s/.test(text[i]!)) i--;
    if (text[i] === '.') return text[i - 1] === '?' ? i - 1 : i;
  }
  return n.getStart(c.sf);
}

function callSinks(c: Ctx, s: Scope, n: TS.CallExpression | TS.NewExpression): void {
  const probe = probeOf(c, s, n);
  let text: string | null = null;
  const args = n.arguments ?? [];
  for (const sk of c.spec.sinks) {
    if (!endsWithMatch(sk.re, probe)) continue;
    text ??= code(c, n);
    if (sk.when && !hit(sk.when, text)) continue;
    if (sk.unless && hit(sk.unless, text)) continue;
    const picked = sk.arg === undefined || sk.arg === 'any' ? [...args] : args[sk.arg] ? [args[sk.arg]!] : [];
    for (const a of picked) {
      if (sk.argMatch && !hit(sk.argMatch, bare(c, a))) continue;
      const t = taintOf(c, s, a);
      if (!t) continue;
      report(c, sinkStart(c, n), n.arguments ? n.arguments.pos : n.end, t, `${sk.label}: ${oneLine(text)}`);
      return;
    }
  }
}

/** parts.push(x), map.set(k, x), Object.assign(target, x): the container now holds the value. */
function mutation(c: Ctx, s: Scope, n: TS.CallExpression): void {
  const ts = c.ts;
  const callee = unwrap(c, n.expression);
  if (!ts.isPropertyAccessExpression(callee)) return;
  const method = callee.name.text;
  let target: TS.Node | undefined;
  let from: readonly TS.Expression[] = n.arguments;
  if (MUTATORS.has(method)) target = callee.expression;
  else if (method === 'assign' && chain(c, callee.expression) === 'Object') {
    target = n.arguments[0];
    from = n.arguments.slice(1);
  }
  const key = target ? keyOf(c, target) : null;
  if (!key || WEAK_ROOT_EXCLUDED.has(rootOf(key)) || MUTATOR_SKIP.test(key)) return;
  for (const a of from) {
    const t = taintOf(c, s, a);
    if (t) {
      s.env.set(key, extend(c, t, n));
      s.clean.delete(key);
      return;
    }
  }
}

function report(c: Ctx, start: number, end: number, t: Flow, label: string): void {
  const m = markerOf(t);
  if (c.summary) {
    if (m === null || m !== c.summary.param) return;
    const sinks = c.summary.acc.sinks;
    if (!sinks.some((h) => h.start === start)) sinks.push({ param: m, start, end, label, steps: t.slice(1) });
    return;
  }
  if (m !== null) return;
  const a = at(c, start);
  const b = at(c, Math.max(start, end - 1));
  const key = `${a.line}:${a.col}`;
  if (c.seen.has(key)) return;
  c.seen.add(key);
  c.out.push({
    ruleId: c.def.id,
    path: c.file.path,
    line: a.line,
    col: a.col,
    endLine: b.line,
    endCol: b.col + 1,
    flow: [t[0]!, ...t.slice(1).slice(-5), { path: c.file.path, line: a.line, col: a.col, kind: 'sink', label: clip(label, 120) }],
  });
}

/** Reports sinks inside a same-file helper reached through this call's arguments. */
function helperSinks(c: Ctx, s: Scope, n: TS.CallExpression): void {
  const fn = resolveFn(c, s, n);
  if (!fn) return;
  const sum = summaryOf(c, fn);
  if (!sum?.sinks.length) return;
  for (const h of sum.sinks) {
    const a = n.arguments[h.param];
    if (!a || c.ts.isSpreadElement(a)) continue;
    const t = taintOf(c, s, a);
    if (t) report(c, h.start, h.end, concat(t, [step(c, n, 'call')], h.steps), h.label);
  }
}

function resolveFn(c: Ctx, s: Scope, n: TS.CallExpression | TS.NewExpression): Fn | null {
  const ts = c.ts;
  if (!ts.isCallExpression(n)) return null;
  const callee = unwrap(c, n.expression);
  if (ts.isIdentifier(callee)) {
    const name = s.callee.get(callee.text) ?? callee.text;
    return /^[\w$]+$/.test(name) ? (c.index.fns.get(name) ?? null) : null;
  }
  if (ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword) {
    let p: TS.Node | undefined = n.parent;
    while (p && !ts.isClassDeclaration(p) && !ts.isClassExpression(p)) p = p.parent;
    return p ? (c.index.methods.get(p)?.get(callee.name.text) ?? null) : null;
  }
  return null;
}

/** Per-parameter summary of a same-file function: which parameters reach its return value and which reach sinks. */
function summaryOf(c: Ctx, fn: Fn): Summary | null {
  const got = c.summaries.get(fn);
  if (got === 'pending') return null;
  if (got) return got;
  if (c.summaries.size >= MAX_SUMMARIES || !fn.body) return null;
  c.summaries.set(fn, 'pending');
  const acc: Summary = { returns: new Map(), source: null, sinks: [] };
  const saved = c.summary;
  const n = Math.min(fn.parameters.length, MAX_SUMMARY_PARAMS);
  for (let i = n ? 0 : -1; i < Math.max(n, 0); i++) {
    c.summary = { param: i, fn, acc };
    walkFunction(c, { ...rootScope(), alias: new Map(c.module.alias), callee: new Map(c.module.callee) }, fn);
  }
  c.summary = saved;
  c.summaries.set(fn, acc);
  return acc;
}

/** items.map((x) => …) where items is tainted: the callback parameter is tainted too. */
function presetCallbacks(c: Ctx, s: Scope, n: TS.CallExpression): void {
  const ts = c.ts;
  const callee = unwrap(c, n.expression);
  if (!ts.isPropertyAccessExpression(callee)) return;
  const idx = CALLBACK_PARAM.get(callee.name.text);
  const cb = n.arguments[0];
  if (idx === undefined || !cb || !(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) return;
  const t = taintOf(c, s, callee.expression);
  if (!t) return;
  const arr: Array<Flow | null> = [];
  arr[idx] = t;
  c.preset.set(cb, arr);
}

// ------------------------------------------------------------------- entry point

function buildIndex(ts: TsMod, sf: TS.SourceFile): Index {
  const fns = new Map<string, Fn | null>();
  const methods = new Map<TS.Node, Map<string, Fn>>();
  const add = (name: string, fn: Fn) => fns.set(name, fns.has(name) ? null : fn);
  const walk = (n: TS.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name && n.body) add(n.name.text, n);
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) add(n.name.text, n.initializer);
    else if (ts.isMethodDeclaration(n) && n.body && (ts.isClassDeclaration(n.parent) || ts.isClassExpression(n.parent))) {
      const name = ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name) || ts.isStringLiteral(n.name) ? n.name.text : null;
      if (name) {
        let m = methods.get(n.parent);
        if (!m) methods.set(n.parent, (m = new Map()));
        m.set(name, n);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return { fns, methods };
}

function scriptKind(ts: TsMod, file: SourceFile): TS.ScriptKind {
  const ext = /\.([cm]?[jt]sx?)$/i.exec(file.path)?.[1]?.toLowerCase() ?? '';
  if (ext === 'tsx') return ts.ScriptKind.TSX;
  if (ext === 'jsx') return ts.ScriptKind.JSX;
  if (ext.endsWith('ts')) return ts.ScriptKind.TS;
  if (ext.endsWith('js')) return ts.ScriptKind.JS;
  return file.language === 'typescript' ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

/** Cheap pre-check: the file has one of the rule's sinks and something that can carry request data. */
function relevant(def: RuleDef, file: SourceFile): boolean {
  const spec = def.taint;
  if (!spec) return false;
  const sinkSeen =
    spec.sinks.some((sk) => hit(sk.re, file.masked.bare)) ||
    ALIAS_HINT.test(file.masked.code) ||
    (def.id === 'js.prototype-pollution' && NESTED_WRITE.test(file.masked.bare));
  if (!sinkSeen) return false;
  return spec.sources.some((re) => hit(re, file.masked.bare)) || REQUESTISH.test(file.masked.code);
}

/** Import and require aliases declared at the top level of the file. */
function moduleScope(c: Ctx): Scope {
  const ts = c.ts;
  const m = rootScope();
  for (const st of c.sf.statements) {
    if (ts.isImportDeclaration(st)) handleImport(c, m, st);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!d.initializer) continue;
        if (ts.isIdentifier(d.name)) aliasFrom(c, m, d.name.text, d.initializer);
        else if (ts.isObjectBindingPattern(d.name)) {
          const base = keyOf(c, d.initializer);
          if (base) bindName(c, m, d.name, null, base, d);
        }
      }
    }
  }
  m.env.clear();
  m.clean.clear();
  return m;
}

export interface TsTaintResult {
  findings: RawFinding[];
  /** Rules whose analysis budget ran out on this file; callers should also run the token engine for them. */
  exhausted: string[];
}

/** Runs the JS/TS taint rules over one file with a single parse. Throws only on compiler failures (callers fall back). */
export function runTsTaint(ts: TsMod, file: SourceFile, rules: RuleDef[]): TsTaintResult {
  const active = rules.filter((r) => relevant(r, file));
  if (!active.length) return { findings: [], exhausted: [] };
  const sf = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true, scriptKind(ts, file));
  const index = buildIndex(ts, sf);
  const findings: RawFinding[] = [];
  const exhausted: string[] = [];
  for (const def of active) {
    const c: Ctx = {
      ts,
      sf,
      file,
      def,
      spec: def.taint!,
      index,
      out: [],
      seen: new Set(),
      summaries: new Map(),
      summary: null,
      preset: new Map(),
      budget: BUDGET + 10 * file.text.length,
      module: rootScope(),
    };
    c.module = moduleScope(c);
    visit(c, rootScope(), sf);
    findings.push(...c.out);
    if (c.budget < 0) exhausted.push(def.id);
  }
  return { findings, exhausted };
}
