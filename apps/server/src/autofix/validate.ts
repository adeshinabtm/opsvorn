// Checks a patch before anyone sees it: it applies cleanly, every changed file still parses, it stays
// out of denied paths and within the size limits, adds no secrets and stays near the evidence.

import vm from 'node:vm';
import { parseAllDocuments } from 'yaml';
import type { AutofixCheck, AutofixCheckId, AutofixCheckStatus, AutofixPatch, AutofixPolicy, AutofixValidation } from '../shared/autofix';
import { redactText } from '../assistant/redact';
import { addedLines, applyDiff, PatchError } from './diff';
import { deniedBy, languageOf, safeRepoPath } from './paths';

const LABELS: Record<AutofixCheckId, string> = {
  applies: 'Applies cleanly',
  syntax: 'Syntax',
  denied_paths: 'Denied paths',
  size: 'Size limits',
  secrets: 'No secrets',
  scope: 'Scope',
};

const check = (id: AutofixCheckId, status: AutofixCheckStatus, detail: string | null): AutofixCheck => ({ id, label: LABELS[id], status, detail });

// ---------------------------------------------------------------- syntax

type Syntax = { ok: true } | { ok: false; error: string } | { ok: null; note: string };

type TsModule = typeof import('typescript');
let tsModule: Promise<TsModule | null> | null = null;

/** TypeScript is a development dependency: present in development and CI, maybe not in production. */
function loadTypescript(): Promise<TsModule | null> {
  tsModule ??= import('typescript').then(
    (m) => ((m as { default?: TsModule }).default ?? m) as TsModule,
    () => null,
  );
  return tsModule;
}

async function tsSyntax(path: string, text: string): Promise<Syntax | null> {
  const ts = await loadTypescript();
  if (!ts) return null;
  const out = ts.transpileModule(text, {
    fileName: path.slice(path.lastIndexOf('/') + 1),
    reportDiagnostics: true,
    compilerOptions: { allowJs: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  });
  const errors = (out.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (!errors.length) return { ok: true };
  const d = errors[0]!;
  const where = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null;
  return { ok: false, error: `${where ? `line ${where.line + 1}: ` : ''}${ts.flattenDiagnosticMessageText(d.messageText, '\n')}` };
}

function jsSyntax(text: string): Syntax {
  // Module syntax is not valid in a script: drop import/export keywords, keep the code.
  const body = text
    .replace(/^\s*import\s+(?:[\w*{}\s,$]+\s+from\s+)?['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^(\s*)export\s+default\s+/gm, '$1void ')
    .replace(/^(\s*)export\s+(?=(?:async\s+)?function|class|const|let|var)/gm, '$1')
    .replace(/^\s*export\s*\{[^}]*\}(?:\s*from\s*['"][^'"]+['"])?;?\s*$/gm, '')
    .replace(/^#!.*$/m, '');
  try {
    new vm.Script(`(async function () {\n${body}\n})`, { filename: 'patch.js' });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * Bracket balance outside strings and comments: a heuristic for languages without a parser here. It
 * only fails a file that was balanced before the patch.
 */
export function bracketBalance(text: string, lang: string | null): string | null {
  const stack: Array<{ c: string; line: number }> = [];
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  const hash = lang === 'python' || lang === 'ruby' || lang === 'yaml' || lang === 'toml' || lang === 'pip';
  const sqlDash = lang === 'sql';
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\n') {
      line++;
      continue;
    }
    if ((hash && c === '#') || (sqlDash && c === '-' && text[i + 1] === '-') || (!hash && c === '/' && text[i + 1] === '/')) {
      while (i < text.length && text[i] !== '\n') i++;
      line++;
      continue;
    }
    if (!hash && c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      for (let j = i; j < stop; j++) if (text[j] === '\n') line++;
      i = stop - 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const triple = lang === 'python' && text.startsWith(c.repeat(3), i);
      const close = triple ? c.repeat(3) : c;
      let j = i + close.length;
      while (j < text.length && !text.startsWith(close, j)) {
        if (text[j] === '\\') j++;
        else if (text[j] === '\n') {
          line++;
          // Only template literals and triple quotes span lines.
          if (c !== '`' && !triple) break;
        }
        j++;
      }
      i = j + close.length - 1;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') stack.push({ c, line });
    else if (c in pairs) {
      const top = stack.pop();
      if (!top || top.c !== pairs[c]) return `unbalanced "${c}" on line ${line}`;
    }
  }
  const open = stack.pop();
  return open ? `"${open.c}" on line ${open.line} is never closed` : null;
}

function heuristic(before: string | null, after: string, lang: string | null): Syntax {
  const now = bracketBalance(after, lang);
  if (!now) return { ok: true };
  if (before !== null && bracketBalance(before, lang)) return { ok: null, note: 'the file was already unbalanced for the heuristic' };
  return { ok: false, error: now };
}

export async function checkSyntax(path: string, before: string | null, after: string): Promise<Syntax> {
  const lang = languageOf(path);
  switch (lang) {
    case 'json':
      try {
        JSON.parse(after);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    case 'yaml': {
      const errs = parseAllDocuments(after).flatMap((d) => ('errors' in d ? d.errors : []));
      return errs.length ? { ok: false, error: errs[0]!.message.split('\n')[0]! } : { ok: true };
    }
    case 'typescript':
    case 'javascript': {
      const r = await tsSyntax(path, after);
      if (r) return r;
      if (lang === 'javascript' && !/\.jsx$/i.test(path)) return jsSyntax(after);
      return heuristic(before, after, lang);
    }
    case 'python':
    case 'go':
    case 'java':
    case 'kotlin':
    case 'csharp':
    case 'rust':
    case 'php':
    case 'sql':
    case 'ruby':
      return heuristic(before, after, lang);
    default:
      return { ok: null, note: 'no checker for this file type' };
  }
}

// ---------------------------------------------------------------- secrets

const SECRET_MARKERS = /\[(?:secret|jwt|card)\]/;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/;
const LITERAL_CREDENTIAL = /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i;

/** Added lines that carry a credential. */
export function secretLines(diff: string): string[] {
  return addedLines(diff).filter((l) => {
    if (PRIVATE_KEY.test(l) || LITERAL_CREDENTIAL.test(l)) return true;
    const red = redactText(l);
    return red !== l && SECRET_MARKERS.test(red) && !SECRET_MARKERS.test(l);
  });
}

// ---------------------------------------------------------------- validate

export interface ValidateOptions {
  policy: Pick<AutofixPolicy, 'deniedPaths' | 'maxFiles' | 'maxLines'>;
  /** Repository paths the evidence points at (frames, the test file, the finding). */
  scopePaths: string[];
  now?: Date;
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export async function validatePatch(patch: AutofixPatch, opts: ValidateOptions): Promise<AutofixValidation> {
  const checks: AutofixCheck[] = [];

  // applies: the diff rebuilds every file from its base.
  try {
    const bad = patch.files.map((f) => f.path).filter((p) => safeRepoPath(p) !== p);
    if (bad.length) throw new PatchError(`Unsafe path ${bad[0]}`);
    const base = new Map(patch.files.map((f) => [f.path, f.before] as const));
    const applied = applyDiff(base, patch.diff);
    const wrong = patch.files.filter((f) => (applied.has(f.path) ? applied.get(f.path) : f.before) !== f.after);
    checks.push(
      wrong.length
        ? check('applies', 'fail', `The diff does not reproduce ${wrong.map((f) => f.path).join(', ')}`)
        : check('applies', 'pass', `${patch.files.length} file${patch.files.length === 1 ? '' : 's'} apply to the base commit`),
    );
  } catch (err) {
    checks.push(check('applies', 'fail', (err as Error).message));
  }

  // syntax
  const syntaxErrors: string[] = [];
  const unchecked: string[] = [];
  for (const f of patch.files) {
    if (f.after === null) continue;
    const r = await checkSyntax(f.path, f.before, f.after);
    if (r.ok === false) syntaxErrors.push(`${f.path}: ${r.error}`);
    else if (r.ok === null) unchecked.push(`${f.path} (${r.note})`);
  }
  checks.push(
    syntaxErrors.length
      ? check('syntax', 'fail', syntaxErrors.join('\n'))
      : unchecked.length === patch.files.length && unchecked.length
        ? check('syntax', 'skip', `Not checked: ${unchecked.join(', ')}`)
        : check('syntax', 'pass', unchecked.length ? `Parsed; not checked: ${unchecked.join(', ')}` : 'Every changed file parses'),
  );

  // denied paths
  const denied = patch.files.map((f) => [f.path, deniedBy(f.path, opts.policy.deniedPaths)] as const).filter(([, g]) => g);
  checks.push(denied.length ? check('denied_paths', 'fail', denied.map(([p, g]) => `${p} matches ${g}`).join('\n')) : check('denied_paths', 'pass', 'No changed file matches a denied path'));

  // size
  const lines = patch.additions + patch.deletions;
  const over: string[] = [];
  if (patch.files.length > opts.policy.maxFiles) over.push(`${patch.files.length} files (limit ${opts.policy.maxFiles})`);
  if (lines > opts.policy.maxLines) over.push(`${lines} changed lines (limit ${opts.policy.maxLines})`);
  checks.push(over.length ? check('size', 'fail', `Too large: ${over.join(', ')}`) : check('size', 'pass', `${patch.files.length} file${patch.files.length === 1 ? '' : 's'}, +${patch.additions} −${patch.deletions}`));

  // secrets
  const secrets = secretLines(patch.diff);
  checks.push(secrets.length ? check('secrets', 'fail', `${secrets.length} added line${secrets.length === 1 ? '' : 's'} look like a credential`) : check('secrets', 'pass', 'No credential in the added lines'));

  // scope: files the evidence points at, their directories, new migrations and manifests.
  const scope = new Set(opts.scopePaths);
  const dirs = new Set(opts.scopePaths.map(dirOf));
  if (!scope.size) checks.push(check('scope', 'skip', 'The evidence names no file'));
  else {
    const outside = patch.files.filter((f) => !scope.has(f.path) && !dirs.has(dirOf(f.path)) && f.status !== 'added');
    checks.push(outside.length ? check('scope', 'warn', `Also changes ${outside.map((f) => f.path).join(', ')}, which the evidence does not point at`) : check('scope', 'pass', 'Every change is where the evidence points'));
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, checks, at: (opts.now ?? new Date()).toISOString() };
}
