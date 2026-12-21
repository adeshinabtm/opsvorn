// Route extraction: HTTP/RPC entry points and the line range of their handlers, per framework.
// Used to match APM resource names ("GET /search", "payments.v1.PaymentService/Charge") to the
// code a finding lives in, which is what makes a finding "seen in production".
import { callArgs } from './engine';
import type { SourceFile } from './rules';
import { positionAt } from './text';

export interface RouteDef {
  /** Upper-case HTTP method, ANY, or RPC for gRPC methods. */
  method: string;
  path: string;
  file: string;
  line: number;
  endLine: number;
  framework: string;
  handler?: string;
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const NOT_ROUTER = /^(?:axios|http|https|client|\w*Client|request|superagent|got|ky|fetcher|\$http|cache|\w*Cache|map|\w*Map|params|headers|searchParams|query|res|response|req|localStorage|sessionStorage|redis|store|config|process|env|url|formData|cookies|db|knex|prisma|mongoose|model|repo|this|window|document|console|object|Object|Reflect|Promise|JSON|Math|array|list|set|\w*Set|\w*Store|\w*Repo|\w*Service|emitter|events|socket|io|ws|queue|t|i18n|fs|path)$/i;

function lineOf(file: SourceFile, offset: number): number {
  return positionAt(file.starts, offset).line;
}

/** Offset of the brace matching the one at `open` (bare view: strings and comments blanked). */
function braceEnd(bare: string, open: number, limit = 400_000): number {
  let depth = 0;
  const stop = Math.min(bare.length, open + limit);
  for (let i = open; i < stop; i++) {
    const ch = bare[i];
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return stop - 1;
}

/** Indentation-scoped block end (Python): the last line indented deeper than the header. */
function indentEnd(file: SourceFile, headerLine: number): number {
  const lines = file.codeLines;
  const indent = (s: string) => s.length - s.trimStart().length;
  let i = headerLine - 1;
  // Skip a multi-line signature.
  while (i < lines.length && !/:\s*$/.test(lines[i]!.trimEnd()) && i < headerLine + 10) i++;
  const base = indent(lines[headerLine - 1] ?? '');
  let last = i + 1;
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j]!;
    if (!l.trim()) continue;
    if (indent(l) <= base) break;
    last = j + 1;
  }
  return last;
}

/** Ruby: the `end` aligned with the line that opened the block. */
function rubyEnd(file: SourceFile, headerLine: number): number {
  const lines = file.codeLines;
  const head = lines[headerLine - 1] ?? '';
  const base = head.length - head.trimStart().length;
  for (let j = headerLine; j < lines.length; j++) {
    const l = lines[j]!;
    if (!l.trim()) continue;
    const ind = l.length - l.trimStart().length;
    if (ind === base && /^\s*end\b/.test(l)) return j + 1;
    if (ind < base) return j;
  }
  return lines.length;
}

/** End of an expression-bodied arrow function: the first ";" or line break at depth 0. */
function exprEnd(bare: string, from: number): number {
  let depth = 0;
  for (let i = from; i < Math.min(bare.length, from + 50_000); i++) {
    const ch = bare[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (--depth < 0) return i;
    } else if (depth === 0 && (ch === ';' || (ch === '\n' && !/^\s*[.?:|&+]/.test(bare.slice(i + 1, i + 40))))) return i;
  }
  return bare.length - 1;
}

/** Range of a named function / method definition anywhere in `file`. */
function namedRange(file: SourceFile, name: string): { line: number; endLine: number } | null {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const code = file.masked.code;
  const bare = file.masked.bare;
  if (file.language === 'python' || file.language === 'ruby') {
    const re = file.language === 'python' ? new RegExp(`^[ \\t]*(?:async\\s+)?(?:def|class)\\s+${n}\\b`, 'm') : new RegExp(`^[ \\t]*def\\s+(?:self\\.)?${n}\\b`, 'm');
    const m = re.exec(code);
    if (!m) return null;
    const line = lineOf(file, m.index + (m[0].length - m[0].trimStart().length));
    return { line, endLine: file.language === 'python' ? indentEnd(file, line) : rubyEnd(file, line) };
  }
  // Each pattern ends at the "(" opening the parameter list (or at "=>" for a bare arrow parameter).
  const res =
    file.language === 'go'
      ? [new RegExp(`^func\\s+(?:\\([^)]*\\)\\s*)?${n}\\s*\\(`, 'm')]
      : file.language === 'java'
        ? [new RegExp(`^[ \\t]*(?:(?:public|private|protected|static|final|synchronized)\\s+)*[\\w<>\\[\\],.? \\t]*[ \\t]${n}\\s*\\(`, 'm')]
        : [
            new RegExp(`\\bfunction\\s*\\*?\\s*${n}\\s*\\(`),
            new RegExp(`\\b(?:const|let|var)\\s+${n}\\s*(?::[^=\\n]+)?=\\s*(?:async\\s+)?(?:function\\b[^(]*)?\\(`),
            new RegExp(`\\b(?:const|let|var)\\s+${n}\\s*=\\s*(?:async\\s+)?[A-Za-z_$][\\w$]*\\s*=>`),
            new RegExp(`^[ \\t]*(?:(?:public|private|protected|static|async|override|readonly)\\s+)*${n}\\s*\\(`, 'm'),
            new RegExp(`\\b${n}\\s*:\\s*(?:async\\s+)?(?:function\\b[^(]*)?\\(`),
          ];
  for (const re of res) {
    const m = re.exec(code);
    if (!m) continue;
    const line = lineOf(file, m.index + (m[0].length - m[0].trimStart().length));
    let after = m.index + m[0].length;
    if (m[0].endsWith('(')) after = callArgs(bare, after - 1).end + 1;
    const rest = /^\s*(?::\s*[^={;]+?)?\s*(=>)?\s*/.exec(bare.slice(after, after + 300));
    const bodyAt = after + (rest?.[0].length ?? 0);
    if (bare[bodyAt] === '{') return { line, endLine: lineOf(file, braceEnd(bare, bodyAt)) };
    if (rest?.[1] || m[0].endsWith('=>')) return { line, endLine: lineOf(file, exprEnd(bare, bodyAt)) };
  }
  return null;
}

// ------------------------------------------------------------------- JavaScript / TypeScript

const JS_ROUTE = /\b([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|del|head|options|all|any)\s*\(\s*(['"`])(\/[^'"`\n]{0,300}|\*)\3/g;
const JS_ROUTE_OBJ = /\b([A-Za-z_$][\w$]*)\s*\.\s*route\s*\(\s*\{/g;
const NEXT_APP = /(?:^|\/)(?:src\/)?app\/((?:[^/]+\/)*)route\.(?:ts|js|mjs|tsx|jsx)$/;
const NEXT_PAGE = /(?:^|\/)(?:src\/)?app\/((?:[^/]+\/)*)page\.(?:tsx|jsx|ts|js)$/;
const NEXT_PAGES = /(?:^|\/)(?:src\/)?pages\/(.+)\.(?:ts|js|tsx|jsx|mjs)$/;

function nextPath(segments: string): string {
  const parts = segments
    .split('/')
    .filter(Boolean)
    .filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith('@'));
  return `/${parts.join('/')}`;
}

function jsRoutes(file: SourceFile, pending: PendingHandler[], isNext: boolean): RouteDef[] {
  const out: RouteDef[] = [];
  const code = file.masked.code;
  const bare = file.masked.bare;
  JS_ROUTE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JS_ROUTE.exec(code))) {
    if (NOT_ROUTER.test(m[1]!)) continue;
    const open = code.indexOf('(', m.index + m[1]!.length);
    const { args, end } = callArgs(bare, open);
    if (args.length < 2) continue;
    const method = m[2]!.toUpperCase() === 'DEL' ? 'DELETE' : ['ALL', 'ANY'].includes(m[2]!.toUpperCase()) ? 'ANY' : m[2]!.toUpperCase();
    const line = lineOf(file, m.index);
    const last = args[args.length - 1]!.text.trim();
    const named = /^(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)$/.exec(last);
    const route: RouteDef = { method, path: m[4]!, file: file.path, line, endLine: lineOf(file, end), framework: 'express' };
    if (named && !/=>|function/.test(last)) {
      route.handler = named[1]!;
      pending.push({ route, name: named[1]!, language: file.language });
    }
    out.push(route);
  }
  JS_ROUTE_OBJ.lastIndex = 0;
  while ((m = JS_ROUTE_OBJ.exec(code))) {
    const open = code.indexOf('(', m.index + m[1]!.length);
    const { end } = callArgs(bare, open);
    const body = code.slice(open, end);
    const url = /\b(?:url|path)\s*:\s*['"`](\/[^'"`]*)['"`]/.exec(body)?.[1];
    if (!url) continue;
    const methods = /\bmethod\s*:\s*(?:\[([^\]]*)\]|['"`](\w+)['"`])/.exec(body);
    const list = methods ? (methods[1] ? [...methods[1].matchAll(/['"`](\w+)['"`]/g)].map((x) => x[1]!) : [methods[2]!]) : ['ANY'];
    for (const meth of list) out.push({ method: meth.toUpperCase(), path: url, file: file.path, line: lineOf(file, m.index), endLine: lineOf(file, end), framework: 'fastify' });
  }
  // Next.js route handlers and pages.
  if (!isNext) return out;
  const app = NEXT_APP.exec(file.path);
  if (app) {
    const re = /\bexport\s+(?:async\s+)?(?:function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b|const\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*=)/g;
    while ((m = re.exec(code))) {
      const method = (m[1] ?? m[2])!;
      const r = namedRange(file, method);
      out.push({ method, path: nextPath(app[1]!), file: file.path, line: r?.line ?? lineOf(file, m.index), endLine: r?.endLine ?? lineOf(file, m.index), framework: 'next' });
    }
  }
  const page = NEXT_PAGE.exec(file.path);
  if (page) out.push({ method: 'GET', path: nextPath(page[1]!), file: file.path, line: 1, endLine: file.lines.length, framework: 'next' });
  const pages = NEXT_PAGES.exec(file.path);
  if (pages && !app && !page && !/(?:^|\/)_(?:app|document|error|middleware)$/.test(pages[1]!)) {
    const segs = pages[1]!.replace(/(?:^|\/)index$/, '');
    const isApi = segs === 'api' || segs.startsWith('api/');
    out.push({ method: isApi ? 'ANY' : 'GET', path: nextPath(segs), file: file.path, line: 1, endLine: file.lines.length, framework: 'next' });
  }
  return out;
}

// ------------------------------------------------------------------- Python

function decoratedDef(file: SourceFile, fromLine: number): { line: number; endLine: number; name: string } | null {
  for (let j = fromLine; j < Math.min(file.codeLines.length, fromLine + 12); j++) {
    const d = /^\s*(?:async\s+)?def\s+(\w+)/.exec(file.codeLines[j]!);
    if (d) return { line: j + 1, endLine: indentEnd(file, j + 1), name: d[1]! };
  }
  return null;
}

function pyRoutes(file: SourceFile, djangoViews: PendingHandler[]): RouteDef[] {
  const out: RouteDef[] = [];
  const code = file.masked.code;
  let m: RegExpExecArray | null;
  const flask = /^[ \t]*@\s*([\w.]+)\.route\(\s*['"]([^'"]*)['"]([^)\n]*)\)?/gm;
  while ((m = flask.exec(code))) {
    const line = lineOf(file, m.index);
    const def = decoratedDef(file, line);
    if (!def) continue;
    const methods = /methods\s*=\s*[[(]([^\])]*)[\])]/.exec(m[3] ?? '');
    const list = methods ? [...methods[1]!.matchAll(/['"](\w+)['"]/g)].map((x) => x[1]!.toUpperCase()) : ['GET'];
    for (const meth of list) out.push({ method: meth, path: m[2]!, file: file.path, line: def.line, endLine: def.endLine, framework: 'flask', handler: def.name });
  }
  const verb = /^[ \t]*@\s*([\w.]+)\.(get|post|put|patch|delete|head|options)\(\s*['"]([^'"]*)['"]/gm;
  while ((m = verb.exec(code))) {
    const line = lineOf(file, m.index);
    const def = decoratedDef(file, line);
    if (!def) continue;
    out.push({ method: m[2]!.toUpperCase(), path: m[3]!, file: file.path, line: def.line, endLine: def.endLine, framework: 'fastapi', handler: def.name });
  }
  if (/(?:^|\/)urls\.py$/.test(file.path)) {
    const dj = /\b(re_)?path\(\s*r?['"]([^'"]*)['"]\s*,\s*([\w.]+)/g;
    while ((m = dj.exec(code))) {
      let p = m[2]!;
      if (m[1]) p = p.replace(/^\^/, '').replace(/\$$/, '').replace(/\(\?P<\w+>[^)]*\)/g, '{param}');
      const view = m[3]!.split('.');
      const name = view[view.length - 1] === 'as_view' ? view[view.length - 2]! : view[view.length - 1]!;
      if (name === 'include') continue;
      const route: RouteDef = { method: 'ANY', path: `/${p}`, file: file.path, line: lineOf(file, m.index), endLine: lineOf(file, m.index), framework: 'django', handler: name };
      djangoViews.push({ route, name, language: 'python' });
      out.push(route);
    }
  }
  return out;
}

// ------------------------------------------------------------------- Go

function goRoutes(file: SourceFile, pending: PendingHandler[]): RouteDef[] {
  const out: RouteDef[] = [];
  const code = file.masked.code;
  const bare = file.masked.bare;
  let m: RegExpExecArray | null;
  const re = /\b(\w+)\.(HandleFunc|Handle|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any|Get|Post|Put|Patch|Delete|Head|Options)\(\s*"([^"]*)"\s*,/g;
  while ((m = re.exec(code))) {
    if (/^(?:http|client|\w+Client)$/.test(m[1]!) && m[2] !== 'HandleFunc' && m[2] !== 'Handle') continue;
    let method = m[2]!.toUpperCase();
    let path = m[3]!;
    if (method === 'HANDLEFUNC' || method === 'HANDLE') {
      const sp = /^([A-Z]+)\s+(\/.*)$/.exec(path);
      if (sp && METHODS.has(sp[1]!)) {
        method = sp[1]!;
        path = sp[2]!;
      } else method = 'ANY';
    }
    if (!path.startsWith('/')) continue;
    const open = code.indexOf('(', m.index + m[1]!.length);
    const { args, end } = callArgs(bare, open);
    const after = code.slice(end + 1, end + 80);
    const gm = /^\s*\.Methods\(\s*"(\w+)"/.exec(after);
    if (gm) method = gm[1]!.toUpperCase();
    const route: RouteDef = { method, path, file: file.path, line: lineOf(file, m.index), endLine: lineOf(file, end), framework: 'go-http' };
    const last = (args[args.length - 1]?.text ?? '').trim();
    const named = /^(?:http\.HandlerFunc\()?(?:[\w&*]+\.)*(\w+)\)?$/.exec(last);
    if (named && !last.startsWith('func')) {
      route.handler = named[1]!;
      pending.push({ route, name: named[1]!, language: 'go', dir: dirOf(file.path) });
    }
    out.push(route);
  }
  // gRPC service methods: func (s *server) Charge(ctx context.Context, req *pb.ChargeRequest) (*pb.ChargeResponse, error)
  const rpc = /^func\s+\(\s*\w+\s+\*?(\w+)\s*\)\s+([A-Z]\w*)\s*\(\s*\w+\s+context\.Context\s*,\s*\w+\s+\*[\w.]+\s*\)\s*\(\s*\*[\w.]+\s*,\s*error\s*\)\s*\{/gm;
  while ((m = rpc.exec(code))) {
    const open = m.index + m[0].length - 1;
    out.push({ method: 'RPC', path: m[2]!, file: file.path, line: lineOf(file, m.index), endLine: lineOf(file, braceEnd(bare, open)), framework: 'grpc', handler: `${m[1]}.${m[2]}` });
  }
  return out;
}

function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}

// ------------------------------------------------------------------- Java (Spring, JAX-RS)

function javaRoutes(file: SourceFile): RouteDef[] {
  const out: RouteDef[] = [];
  const code = file.masked.code;
  const bare = file.masked.bare;
  const classIdx = code.search(/\bclass\s+\w+/);
  const head = classIdx === -1 ? '' : code.slice(0, classIdx);
  const prefix =
    /@RequestMapping\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*"([^"]*)"/.exec(head)?.[1] ?? /@Path\(\s*"([^"]*)"\s*\)/.exec(head)?.[1] ?? '';
  const ann = /@(Get|Post|Put|Patch|Delete|Request)Mapping\b(\(([^)]*)\))?|@(GET|POST|PUT|PATCH|DELETE|HEAD)\b/g;
  let m: RegExpExecArray | null;
  while ((m = ann.exec(code))) {
    if (classIdx !== -1 && m.index < classIdx) continue;
    let method: string;
    let path = '';
    if (m[4]) {
      method = m[4];
      const near = code.slice(m.index, m.index + 300);
      path = /@Path\(\s*"([^"]*)"\s*\)/.exec(near)?.[1] ?? '';
    } else {
      const args = m[3] ?? '';
      path = /^\s*(?:(?:value|path)\s*=\s*)?\{?\s*"([^"]*)"/.exec(args)?.[1] ?? /\b(?:value|path)\s*=\s*\{?\s*"([^"]*)"/.exec(args)?.[1] ?? '';
      if (m[1] === 'Request') {
        const rm = /RequestMethod\.(\w+)/.exec(args);
        method = rm ? rm[1]! : 'ANY';
      } else method = m[1]!.toUpperCase();
    }
    // The annotated method: first "{" after a ")" following the annotation.
    const sig = /\)\s*(?:throws\s+[\w.,\s]+)?\{/g;
    sig.lastIndex = m.index + m[0].length;
    const s = sig.exec(bare);
    if (!s) continue;
    const open = s.index + s[0].length - 1;
    const name = /(?<!@)\b([A-Za-z_]\w*)\s*\(/.exec(bare.slice(m.index + m[0].length, s.index + 1))?.[1];
    const full = `/${[prefix, path].map((x) => x.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}`;
    out.push({ method, path: full, file: file.path, line: lineOf(file, m.index), endLine: lineOf(file, braceEnd(bare, open)), framework: m[4] ? 'jax-rs' : 'spring', ...(name ? { handler: name } : {}) });
  }
  return out;
}

// ------------------------------------------------------------------- Ruby (Rails, Sinatra)

const RAILS_VERB = /^[ \t]*(get|post|put|patch|delete|match)\s+['"]([^'"]+)['"](?:\s*,\s*to:\s*['"](\w+(?:\/\w+)*)#(\w+)['"]|\s*=>\s*['"](\w+(?:\/\w+)*)#(\w+)['"])?/gm;
const RAILS_RESOURCES = /^[ \t]*resources?\s+:(\w+)(?:\s*,\s*only:\s*\[([^\]]*)\])?/gm;

function rubyRoutes(file: SourceFile, pending: PendingHandler[]): RouteDef[] {
  const out: RouteDef[] = [];
  const code = file.masked.code;
  let m: RegExpExecArray | null;
  if (/(?:^|\/)config\/routes\.rb$/.test(file.path)) {
    RAILS_VERB.lastIndex = 0;
    while ((m = RAILS_VERB.exec(code))) {
      const path = m[2]!.startsWith('/') ? m[2]! : `/${m[2]}`;
      let ctrl = m[3] ?? m[5];
      let action = m[4] ?? m[6];
      if (!ctrl) {
        const segs = path.split('/').filter(Boolean);
        if (segs.length >= 2 && !segs[1]!.startsWith(':')) [ctrl, action] = [segs[0]!, segs[1]!];
      }
      const route: RouteDef = { method: m[1] === 'match' ? 'ANY' : m[1]!.toUpperCase(), path, file: file.path, line: lineOf(file, m.index), endLine: lineOf(file, m.index), framework: 'rails' };
      if (ctrl && action) {
        route.handler = `${ctrl}#${action}`;
        pending.push({ route, name: action, language: 'ruby', controller: ctrl });
      }
      out.push(route);
    }
    RAILS_RESOURCES.lastIndex = 0;
    while ((m = RAILS_RESOURCES.exec(code))) {
      const name = m[1]!;
      const only = m[2] ? new Set([...m[2].matchAll(/:(\w+)/g)].map((x) => x[1]!)) : null;
      const actions: Array<[string, string, string]> = [
        ['index', 'GET', `/${name}`],
        ['show', 'GET', `/${name}/:id`],
        ['create', 'POST', `/${name}`],
        ['update', 'PATCH', `/${name}/:id`],
        ['update', 'PUT', `/${name}/:id`],
        ['destroy', 'DELETE', `/${name}/:id`],
      ];
      for (const [action, method, path] of actions) {
        if (only && !only.has(action)) continue;
        const route: RouteDef = { method, path, file: file.path, line: lineOf(file, m.index), endLine: lineOf(file, m.index), framework: 'rails', handler: `${name}#${action}` };
        pending.push({ route, name: action, language: 'ruby', controller: name });
        out.push(route);
      }
    }
    return out;
  }
  const sinatra = /^([ \t]*)(get|post|put|patch|delete)\s+['"](\/[^'"]*)['"]\s*(?:,[^\n]*)?\bdo\b/gm;
  while ((m = sinatra.exec(code))) {
    const line = lineOf(file, m.index);
    out.push({ method: m[2]!.toUpperCase(), path: m[3]!, file: file.path, line, endLine: rubyEnd(file, line), framework: 'sinatra' });
  }
  return out;
}

// ------------------------------------------------------------------- resolution and matching

interface PendingHandler {
  route: RouteDef;
  name: string;
  language: string;
  dir?: string;
  controller?: string;
}

function resolveHandler(p: PendingHandler, files: SourceFile[]): void {
  const own = files.find((f) => f.path === p.route.file);
  const candidates: SourceFile[] = [];
  if (p.controller) {
    const want = `app/controllers/${p.controller}_controller.rb`;
    candidates.push(...files.filter((f) => f.path.endsWith(want)));
  } else {
    if (own) candidates.push(own);
    const sameLang = files.filter((f) => f !== own && (f.language === own?.language || (p.language === 'go' && f.language === 'go')));
    if (p.dir !== undefined) candidates.push(...sameLang.filter((f) => dirOf(f.path) === p.dir), ...sameLang.filter((f) => dirOf(f.path) !== p.dir));
    else candidates.push(...sameLang);
  }
  for (const f of candidates.slice(0, 400)) {
    const r = namedRange(f, p.name);
    if (r) {
      // The handler body becomes the route's range (the registration line stays in `line` for display when same file).
      p.route.file = f.path;
      p.route.line = r.line;
      p.route.endLine = r.endLine;
      return;
    }
  }
}

/** Extracts every route in a set of files and resolves named handlers to their definitions. */
export function extractRoutes(files: SourceFile[]): RouteDef[] {
  const out: RouteDef[] = [];
  const pending: PendingHandler[] = [];
  const django: PendingHandler[] = [];
  const isNext = files.some((f) => /(?:^|\/)next\.config\.[cm]?[jt]s$/.test(f.path) || ((f.language === 'javascript' || f.language === 'typescript') && /\bfrom\s+['"]next(?:\/[\w/-]+)?['"]/.test(f.masked.code.slice(0, 4000))));
  for (const f of files) {
    try {
      if (f.language === 'javascript' || f.language === 'typescript') out.push(...jsRoutes(f, pending, isNext));
      else if (f.language === 'python') out.push(...pyRoutes(f, django));
      else if (f.language === 'go') out.push(...goRoutes(f, pending));
      else if (f.language === 'java') out.push(...javaRoutes(f));
      else if (f.language === 'ruby') out.push(...rubyRoutes(f, pending));
    } catch {
      // Route extraction is best effort.
    }
  }
  const views = files.filter((f) => /(?:^|\/)views(?:\/[^/]+)?\.py$/.test(f.path));
  for (const d of django) {
    for (const v of views) {
      const r = namedRange(v, d.name);
      if (r) {
        d.route.file = v.path;
        d.route.line = r.line;
        d.route.endLine = r.endLine;
        break;
      }
    }
  }
  for (const p of pending.slice(0, 2000)) resolveHandler(p, files);
  return out;
}

/** Normalizes a route or resource path: params become {}, no trailing slash, lower case. */
export function normalizeRoutePath(p: string): string {
  // A "?" segment is an APM placeholder ("GET /users/?"); any other "?" starts a query string.
  let s = p.trim().replace(/\/\?(?=\/|$)/g, '/{}').split('?')[0]!;
  if (!s.startsWith('/')) s = `/${s}`;
  s = s
    .split('/')
    .map((seg) => {
      if (/^:\w+\??$|^\{[^}]*\}$|^\[\[?\.{0,3}[^\]]*\]?\]$|^<[^>]+>$|^\*\w*$|^\$\w+$/.test(seg)) return '{}';
      return seg.replace(/\{[^}]*\}|<[^>]+>|:\w+/g, '{}');
    })
    .join('/');
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s.toLowerCase();
}

export interface ParsedResource {
  method: string;
  path: string;
  /** gRPC service (lower case, without package) when the resource is an RPC. */
  service?: string;
}

/** Parses APM resource names: "GET /users/:id", "/health", "payments.v1.PaymentService/Charge". */
export function parseResource(resource: string): ParsedResource | null {
  const r = resource.trim();
  const http = /^([A-Z]+)\s+(\S+)/.exec(r);
  if (http && (METHODS.has(http[1]!) || http[1] === 'ANY')) return { method: http[1]!, path: normalizeRoutePath(http[2]!) };
  if (r.startsWith('/')) return { method: 'ANY', path: normalizeRoutePath(r) };
  const rpc = /^\/?([\w.]+)\/(\w+)$/.exec(r);
  if (rpc) return { method: 'RPC', path: rpc[2]!.toLowerCase(), service: rpc[1]!.split('.').pop()!.toLowerCase() };
  return null;
}

function methodOk(a: string, b: string): boolean {
  return a === b || a === 'ANY' || b === 'ANY' || (a === 'HEAD' && b === 'GET');
}

/** Literal segments shared by a route template and a concrete path ("/user/{}" vs "/user/42"), or -1 when they differ. */
function templateMatch(route: string, actual: string): number {
  const a = route.split('/');
  const b = actual.split('/');
  if (a.length !== b.length) return -1;
  let literal = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) {
      if (a[i] !== '{}') literal++;
    } else if (a[i] !== '{}' && b[i] !== '{}') return -1;
  }
  return literal;
}

/** The best route for a resource: exact path, then a template match, else the longest route path the resource ends with (mounted routers). */
export function matchRoute(routes: RouteDef[], resource: string): RouteDef | null {
  const res = parseResource(resource);
  if (!res) return null;
  if (res.method === 'RPC') return routes.find((r) => r.method === 'RPC' && r.path.toLowerCase() === res.path) ?? null;
  let best: RouteDef | null = null;
  let bestScore = -1;
  for (const r of routes) {
    if (r.method === 'RPC' || !methodOk(r.method, res.method)) continue;
    const rp = normalizeRoutePath(r.path);
    const same = r.method === res.method ? 1 : 0;
    let score = -1;
    if (rp === res.path) score = 10_000 + same;
    else {
      const literal = templateMatch(rp, res.path);
      if (literal >= 0) score = 5_000 + literal * 2 + same;
      // rp starts with "/", so a suffix match is segment aligned.
      else if (rp !== '/' && res.path.endsWith(rp)) score = rp.length + same / 2;
    }
    if (score > bestScore) {
      best = r;
      bestScore = score;
    }
  }
  return best;
}

/** The innermost route handler containing a line of a file. */
export function routeContaining(routes: RouteDef[], path: string, line: number): RouteDef | null {
  let best: RouteDef | null = null;
  for (const r of routes) {
    if (r.file !== path || line < r.line || line > r.endLine) continue;
    if (!best || r.endLine - r.line < best.endLine - best.line) best = r;
  }
  return best;
}
