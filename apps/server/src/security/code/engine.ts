// Language-agnostic engines: regex pattern rules over masked source, and a statement-level
// token taint tracker used by the Python/Go/Java/Ruby packs, custom rules and the JS fallback.
import type { CodeLanguage, FlowStep } from '../../shared/codesec';
import { lineAutofix, type RawFinding, type RuleDef, type SinkSpec, type SourceFile, type TaintSpec } from './rules';
import { clip, detectLanguage, isTestPath, lineStarts, maskSource, matchGlob, positionAt, splitLines } from './text';

export function prepareFile(path: string, text: string, language: CodeLanguage = detectLanguage(path)): SourceFile {
  const masked = maskSource(text, language);
  return {
    path,
    language,
    text,
    lines: splitLines(text),
    masked,
    codeLines: splitLines(masked.code),
    bareLines: splitLines(masked.bare),
    starts: lineStarts(text),
    isTest: isTestPath(path),
  };
}

export function pathAllowed(path: string, paths?: { include?: string[]; exclude?: string[] }): boolean {
  if (!paths) return true;
  if (paths.include?.length && !paths.include.some((g) => matchGlob(path, g))) return false;
  return !paths.exclude?.some((g) => matchGlob(path, g));
}

const flagged = new WeakMap<RegExp, RegExp>();

/** The same regex with global + indices flags (cached). */
export function gd(re: RegExp): RegExp {
  let out = flagged.get(re);
  if (!out) {
    let flags = re.flags;
    if (!flags.includes('g')) flags += 'g';
    if (!flags.includes('d')) flags += 'd';
    out = flags === re.flags ? re : new RegExp(re.source, flags);
    flagged.set(re, out);
  }
  out.lastIndex = 0;
  return out;
}

/** The comment-free source line containing a match offset. */
export function codeLineAt(file: SourceFile, offset: number): string {
  return file.codeLines[positionAt(file.starts, offset).line - 1] ?? '';
}

function unquote(s: string): string {
  return s.replace(/^[rbfuRBFU]{0,2}(['"`])([\s\S]*)\1$/, '$2');
}

// ------------------------------------------------------------------- pattern rules

export function runPatternRule(def: RuleDef, file: SourceFile): RawFinding[] {
  const spec = def.pattern;
  if (!spec) return [];
  if (spec.skipTests && file.isTest) return [];
  if (!pathAllowed(file.path, spec.paths)) return [];
  if (spec.fileHas && !spec.fileHas.test(file.masked.code)) return [];
  if (spec.fileNot && spec.fileNot.test(file.masked.code)) return [];
  const view = spec.view === 'code' ? file.masked.code : file.masked.bare;
  const out: RawFinding[] = [];
  const seen = new Set<number>();
  for (const base of spec.either) {
    const re = gd(base);
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(view)) && guard++ < 2000) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      const span = (spec.focus && m.indices?.[spec.focus]) || m.indices?.[0] || [m.index, m.index + m[0].length];
      const a = positionAt(file.starts, span[0]);
      const b = positionAt(file.starts, Math.max(span[0], span[1] - 1));
      if (seen.has(a.line)) continue;
      const lineText = file.codeLines.slice(a.line - 1, b.line).join('\n');
      if (spec.not?.some((n) => n.test(lineText))) continue;
      if (spec.when && !spec.when(m, file)) continue;
      seen.add(a.line);
      const redact = (spec.redact ?? [])
        .map((g) => m!.indices?.[g])
        .filter((x): x is [number, number] => !!x)
        .map(([s, e]) => unquote(file.text.slice(s, e)))
        .filter((v) => v.length >= 4);
      out.push({
        ruleId: def.id,
        path: file.path,
        line: a.line,
        col: a.col,
        endLine: b.line,
        endCol: b.col + 1,
        ...(redact.length ? { redact } : {}),
        autofix: spec.autofix ? lineAutofix(file, a.line, spec.autofix.find, spec.autofix.replace) : null,
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------- token taint

interface Stmt {
  start: number;
  end: number;
  /** Bare view (string contents blanked), lines joined with "\n". */
  text: string;
}

const CONTINUES = /(?:[+\\.=(,]|&&|\|\||\bor|\band)\s*$/;
/** A line that opens a function or block body (`(req, res) => {`, `func(w, r) {`, `x -> {`) ends the statement even inside a call. */
const BODY_OPEN = /(?:=>|->|\))\s*\{\s*$/;

const stmtCache = new WeakMap<SourceFile, Stmt[]>();

/** Groups physical lines into statements: open parentheses/brackets or a trailing operator continue a statement. */
export function statements(file: SourceFile): Stmt[] {
  const cached = stmtCache.get(file);
  if (cached) return cached;
  const out: Stmt[] = [];
  stmtCache.set(file, out);
  let buf: string[] = [];
  let start = 1;
  let depth = 0;
  for (let i = 0; i < file.bareLines.length; i++) {
    const line = file.bareLines[i]!;
    if (buf.length === 0) {
      start = i + 1;
      depth = 0;
    }
    buf.push(line);
    for (const ch of line) {
      if (ch === '(' || ch === '[') depth++;
      else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    }
    const t = line.trim();
    const cont = (depth > 0 || (t.length > 0 && CONTINUES.test(t) && !t.endsWith('=>'))) && buf.length < 40 && !BODY_OPEN.test(t);
    if (!cont) {
      out.push({ start, end: i + 1, text: buf.join('\n') });
      buf = [];
    }
  }
  if (buf.length) out.push({ start, end: file.bareLines.length, text: buf.join('\n') });
  return out;
}

interface LangCfg {
  assign: RegExp[];
  augmented: RegExp;
  fnHeader?: RegExp;
  /** Names of parameters that carry request data, given the parameter list and preceding decorators/annotations. */
  taintedParams?: (params: string, prelude: string) => string[];
  forIn?: RegExp;
}

const NUMERIC_PY = /:\s*(?:int|float|bool|UUID|uuid\.UUID|date|datetime)\b|Depends\(|=\s*Depends/;

const LANGS: Partial<Record<CodeLanguage, LangCfg>> = {
  python: {
    assign: [/^\s*([A-Za-z_][\w.]*(?:\s*,\s*[A-Za-z_][\w.]*)*)\s*(?::\s*[^=\n]+)?=(?!=)\s*([\s\S]+)$/],
    augmented: /^\s*([A-Za-z_][\w.]*)\s*(?:\+|%|\|)=\s*([\s\S]+)$/,
    fnHeader: /^\s*(?:async\s+)?def\s+\w+\s*\(([\s\S]*?)\)\s*(?:->[^:]+)?:/,
    taintedParams: (params, prelude) => {
      if (!/@\s*[\w.]+\.(?:route|get|post|put|patch|delete|api_route|websocket)\s*\(/.test(prelude)) return [];
      return params
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p && !NUMERIC_PY.test(p) && !/^\*/.test(p))
        .map((p) => p.split(/[:=]/)[0]!.trim())
        .filter((n) => n && !/^(?:self|cls|request|req|db|session|background_tasks|response)$/.test(n));
    },
    forIn: /^\s*for\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+in\s+([\s\S]+):\s*$/,
  },
  go: {
    assign: [/^\s*(?:var\s+)?([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?:[\w.*[\]]+\s*)?:?=(?!=)\s*([\s\S]+)$/],
    augmented: /^\s*([A-Za-z_][\w.]*)\s*\+=\s*([\s\S]+)$/,
    fnHeader: /^\s*func\s+(?:\([^)]*\)\s*)?\w+\s*\(/,
    forIn: /^\s*for\s+(?:_\s*,\s*)?([A-Za-z_]\w*)\s*:?=\s*range\s+([\s\S]+)\{\s*$/,
  },
  java: {
    assign: [/^\s*(?:(?:final|var)\s+)?(?:[\w.]+(?:<[^=;]*>)?(?:\[\])*\s+)?([A-Za-z_]\w*)\s*=(?!=)\s*([^;]+);?\s*$/],
    augmented: /^\s*([A-Za-z_][\w.]*)\s*\+=\s*([^;]+);?\s*$/,
    fnHeader:
      /^\s*(?!(?:if|else|for|while|switch|catch|return|new|throw|try|do)\b)(?:@[\w.]+(?:\([^)]*\))?\s*)*(?:(?:public|private|protected|static|final|synchronized|abstract)\s+)*(?:<[^>]+>\s*)?[\w.[\]?]+(?:\s*<[^(]*>)?\s+(?!(?:if|for|while|switch|catch|new|return)\b)\w+\s*\(([\s\S]*?)\)\s*(?:throws\s+[\w.,\s]+)?\{?\s*$/,
    taintedParams: (params) =>
      params
        .split(/,(?![^<]*>)/)
        .filter((p) => /@(?:RequestParam|PathVariable|RequestBody|RequestHeader|CookieValue|ModelAttribute|QueryParam|PathParam|FormParam|HeaderParam)\b/.test(p))
        .filter((p) => !/\b(?:int|long|short|boolean|double|float|Integer|Long|Boolean|Double|UUID)\s+\w+\s*$/.test(p.trim()))
        .map((p) => /(\w+)\s*$/.exec(p.trim())?.[1] ?? '')
        .filter(Boolean),
    forIn: /^\s*for\s*\(\s*(?:final\s+)?[\w.<>[\]]+\s+(\w+)\s*:\s*([^)]+)\)/,
  },
  ruby: {
    assign: [/^\s*(@{0,2}[A-Za-z_]\w*(?:\s*,\s*@{0,2}[A-Za-z_]\w*)*)\s*(?:\|\|)?=(?![=~>])\s*([\s\S]+)$/],
    augmented: /^\s*(@{0,2}[A-Za-z_]\w*)\s*(?:\+|<<)=?\s*([\s\S]+)$/,
    fnHeader: /^\s*def\s+(?:self\.)?\w+[?!=]?/,
    forIn: /^\s*([\w@.[\]:]+)\.each(?:_with_index)?\s*(?:do|\{)\s*\|\s*(\w+)/,
  },
  javascript: {
    assign: [
      /^\s*(?:export\s+)?(?:const|let|var)\s+\{([^}=]*)\}\s*(?::\s*[^=]+)?=(?![=>])\s*([\s\S]+?);?\s*$/,
      /^\s*(?:export\s+)?(?:const|let|var)\s+\[([^\]=]*)\]\s*=(?![=>])\s*([\s\S]+?);?\s*$/,
      /^\s*(?:export\s+)?(?:const|let|var)?\s*([A-Za-z_$][\w$.]*)\s*(?::\s*[^=]+)?=(?![=>])\s*([\s\S]+?);?\s*$/,
    ],
    augmented: /^\s*([A-Za-z_$][\w$.]*)\s*\+=\s*([\s\S]+?);?\s*$/,
    fnHeader: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b/,
  },
};
LANGS.typescript = LANGS.javascript;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lhsNames(lhs: string, lang: CodeLanguage): string[] {
  return lhs
    .split(',')
    .map((p) => p.trim())
    .map((p) => {
      if (lang === 'javascript' || lang === 'typescript') {
        // { a, b: c, d = 1, ...rest }
        const renamed = /:\s*([A-Za-z_$][\w$]*)/.exec(p);
        if (renamed) return renamed[1]!;
        return p.replace(/^\.\.\./, '').split('=')[0]!.trim();
      }
      return p.split(':')[0]!.trim();
    })
    .filter((n) => /^@{0,2}[A-Za-z_$][\w$.]*$/.test(n) && n !== '_');
}

/** Splits a call's arguments at top-level commas; `open` is the index of "(". */
export function callArgs(text: string, open: number): { args: Array<{ text: string; offset: number }>; end: number } {
  const args: Array<{ text: string; offset: number }> = [];
  let depth = 0;
  let cur = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        if (text.slice(cur, i).trim() || args.length) args.push({ text: text.slice(cur, i), offset: cur });
        return { args, end: i };
      }
    } else if (ch === ',' && depth === 1) {
      args.push({ text: text.slice(cur, i), offset: cur });
      cur = i + 1;
    }
  }
  args.push({ text: text.slice(cur), offset: cur });
  return { args, end: text.length };
}

interface TaintState {
  vars: Map<string, FlowStep[]>;
  re: RegExp | null;
}

function refresh(state: TaintState): void {
  const names = [...state.vars.keys()];
  state.re = names.length ? new RegExp(`(?<![\\w$.@])(${names.map(escapeRe).join('|')})(?![\\w$])`) : null;
}

function lineOf(st: Stmt, offset: number): number {
  let n = 0;
  for (let i = 0; i < offset && i < st.text.length; i++) if (st.text.charCodeAt(i) === 10) n++;
  return st.start + n;
}

/** Finds taint in an expression: a direct source, or a tainted variable. Returns the flow to it. */
function exprTaint(expr: string, spec: TaintSpec, state: TaintState, file: SourceFile, line: number): FlowStep[] | null {
  if (spec.sanitizers?.some((s) => s.test(expr))) return null;
  for (const src of spec.sources) {
    const m = src.exec(expr);
    if (m) return [{ path: file.path, line, kind: 'source', label: clip(m[0], 80) }];
  }
  if (state.re) {
    const m = state.re.exec(expr);
    if (m) return state.vars.get(m[1]!) ?? null;
  }
  return null;
}

/** Statement-level taint tracking for one rule over one file. */
export function runTokenTaint(def: RuleDef, file: SourceFile, opts: { reducedFidelity?: boolean } = {}): RawFinding[] {
  const spec = def.taint;
  if (!spec) return [];
  const cfg = LANGS[file.language];
  const stmts = statements(file);
  const state: TaintState = { vars: new Map(), re: null };
  const out: RawFinding[] = [];
  const seen = new Set<string>();
  let prelude = '';
  for (const st of stmts) {
    const flat = st.text.replace(/\n/g, ' ');
    const trimmed = flat.trim();
    if (!trimmed) continue;
    if (cfg?.fnHeader?.test(flat)) {
      state.vars.clear();
      if (cfg.taintedParams) {
        const params = /\(([\s\S]*)\)/.exec(flat)?.[1] ?? '';
        const codeFlat = file.codeLines.slice(st.start - 1, st.end).join(' ');
        for (const name of cfg.taintedParams(params, `${prelude}\n${codeFlat}`)) {
          state.vars.set(name, [{ path: file.path, line: st.start, kind: 'source', label: `request parameter ${name}` }]);
        }
      }
      refresh(state);
      prelude = '';
    } else if (/^\s*@/.test(flat)) {
      prelude += `\n${file.codeLines.slice(st.start - 1, st.end).join(' ')}`;
    } else prelude = '';

    // Sinks first: they see the state before this statement's own assignment.
    for (const sink of spec.sinks) {
      const re = gd(sink.re);
      let m: RegExpExecArray | null;
      let guard = 0;
      while ((m = re.exec(st.text)) && guard++ < 50) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        const end = m.index + m[0].length;
        let call = st.text.slice(m.index);
        let candidates: string[];
        if (st.text[end - 1] === '(') {
          const parsed = callArgs(st.text, end - 1);
          call = st.text.slice(m.index, parsed.end + 1);
          const args = parsed.args.map((a) => a.text);
          candidates = sink.arg === undefined || sink.arg === 'any' ? args : args[sink.arg] !== undefined ? [args[sink.arg]!] : [];
        } else candidates = [st.text.slice(end)];
        if (sink.when && !sink.when.test(file.codeLines.slice(st.start - 1, st.end).join('\n'))) continue;
        if (sink.unless && sink.unless.test(file.codeLines.slice(st.start - 1, st.end).join('\n'))) continue;
        const line = lineOf(st, m.index);
        for (const arg of candidates) {
          if (sink.argMatch && !sink.argMatch.test(arg)) continue;
          const flow = exprTaint(arg, spec, state, file, line);
          if (!flow) continue;
          const key = `${line}:${m.index}`;
          if (seen.has(key)) break;
          seen.add(key);
          const col = m.index - st.text.lastIndexOf('\n', m.index - 1);
          out.push({
            ruleId: def.id,
            path: file.path,
            line,
            col,
            endLine: line,
            endCol: col + m[0].length,
            flow: [...flow.slice(-7), { path: file.path, line, kind: 'sink', label: clip(`${sink.label}: ${call.replace(/\s+/g, ' ')}`, 120) }],
            ...(opts.reducedFidelity ? { reducedFidelity: true } : {}),
          });
          break;
        }
      }
    }

    if (!cfg) continue;
    const forM = cfg.forIn?.exec(flat);
    if (forM) {
      const [, a, b] = forM;
      // Ruby's `x.each do |v|` puts the collection first.
      const [names, expr] = file.language === 'ruby' ? [b!, a!] : [a!, b!];
      const flow = exprTaint(expr, spec, state, file, st.start);
      if (flow) {
        for (const n of names.split(',').map((s) => s.trim())) state.vars.set(n, [...flow, { path: file.path, line: st.start, kind: 'step', label: clip(trimmed, 80) }]);
        refresh(state);
      }
      continue;
    }
    const aug = cfg.augmented.exec(flat);
    if (aug && !/==/.test(aug[0].slice(0, aug[0].indexOf('=') + 2))) {
      const flow = exprTaint(aug[2]!, spec, state, file, st.start);
      if (flow && !state.vars.has(aug[1]!)) {
        state.vars.set(aug[1]!, [...flow, { path: file.path, line: st.start, kind: 'step', label: clip(trimmed, 80) }]);
        refresh(state);
      }
      continue;
    }
    for (const are of cfg.assign) {
      const am = are.exec(flat);
      if (!am) continue;
      const names = lhsNames(am[1]!, file.language);
      if (names.length === 0) break;
      const rhs = am[2]!;
      const flow = exprTaint(rhs, spec, state, file, st.start);
      for (const n of names) {
        if (flow) {
          const step: FlowStep = { path: file.path, line: st.start, kind: 'step', label: clip(trimmed, 80) };
          state.vars.set(n, flow[flow.length - 1]?.line === st.start && flow.length === 1 ? [...flow] : [...flow.slice(-6), step]);
        } else state.vars.delete(n);
      }
      refresh(state);
      break;
    }
  }
  return out;
}

/** Sink helper for the packs. */
export function sink(re: RegExp, label: string, extra: Omit<SinkSpec, 're' | 'label'> = {}): SinkSpec {
  return { re, label, ...extra };
}
