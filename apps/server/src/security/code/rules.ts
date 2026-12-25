// Rule registry, rule/finding types, inline suppressions, autofix diffs and custom YAML rules.
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { CODE_SEVERITIES, normalizeCwe, type CodeLanguage, type CodeRuleInfo, type CodeSeverity, type FlowStep } from '../../shared/codesec';
import type { MaskedSource } from './text';

export interface SourceFile {
  path: string;
  language: CodeLanguage;
  text: string;
  lines: string[];
  masked: MaskedSource;
  codeLines: string[];
  bareLines: string[];
  starts: number[];
  isTest: boolean;
}

/** What an analyzer reports before lifecycle bookkeeping. */
export interface RawFinding {
  ruleId: string;
  path: string;
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  message?: string;
  severity?: CodeSeverity;
  flow?: FlowStep[];
  /** Literal values (hard-coded secrets) to mask wherever the snippet or excerpt is shown. */
  redact?: string[];
  autofix?: string | null;
  reducedFidelity?: boolean;
  meta?: Record<string, unknown>;
}

export interface PatternSpec {
  /** Any of these matching produces a finding (global regexes over the whole file view). */
  either: RegExp[];
  /** Skip when the code line(s) of the match match one of these. */
  not?: RegExp[];
  /** Require / forbid something elsewhere in the file (code view). */
  fileHas?: RegExp;
  fileNot?: RegExp;
  /** bare: string contents blanked (default); code: strings kept, comments blanked. */
  view?: 'code' | 'bare';
  /** Capture group used as the finding location (default: whole match). */
  focus?: number;
  /** Capture groups holding literal secrets to mask. */
  redact?: number[];
  /** One-line replacement used for an autofix suggestion. */
  autofix?: { find: RegExp; replace: string };
  when?: (m: RegExpExecArray, file: SourceFile) => boolean;
  skipTests?: boolean;
  paths?: { include?: string[]; exclude?: string[] };
}

export interface SinkSpec {
  /** Matches the callee up to and including "(" (or a keyword; then the rest of the statement is the argument). */
  re: RegExp;
  /** Which argument carries the dangerous value: an index, or any. */
  arg?: number | 'any';
  label: string;
  /** The whole call must (not) match these. */
  when?: RegExp;
  unless?: RegExp;
  /** The selected argument must match this to count (e.g. a string, not a hash of conditions). */
  argMatch?: RegExp;
}

export interface TaintSpec {
  sources: RegExp[];
  sinks: SinkSpec[];
  sanitizers?: RegExp[];
}

export interface RuleDef {
  id: string;
  name: string;
  languages: CodeLanguage[];
  severity: CodeSeverity;
  cwe: string[];
  owasp: string | null;
  message: string;
  fix: string | null;
  help: string;
  kind: 'taint' | 'pattern' | 'secret';
  precision: 'high' | 'medium' | 'low';
  tags: string[];
  hasAutofix?: boolean;
  builtin: boolean;
  /** Regex pattern rules. */
  pattern?: PatternSpec;
  /** Token-level taint rules (non-JS packs, custom rules and the JS fallback). */
  taint?: TaintSpec;
  /** YAML source for custom rules. */
  source?: string;
}

const REGISTRY = new Map<string, RuleDef>();

export function registerRules(defs: RuleDef[]): void {
  for (const d of defs) {
    if (REGISTRY.has(d.id) && REGISTRY.get(d.id) !== d) throw new Error(`duplicate code rule ${d.id}`);
    REGISTRY.set(d.id, d);
  }
}

export function builtinRule(id: string): RuleDef | undefined {
  return REGISTRY.get(id);
}

export function builtinRules(): RuleDef[] {
  return [...REGISTRY.values()];
}

export function ruleInfo(def: RuleDef, opts: { enabled?: boolean; severityOverride?: CodeSeverity | null; openFindings?: number } = {}): CodeRuleInfo {
  return {
    id: def.id,
    name: def.name,
    severity: opts.severityOverride ?? def.severity,
    languages: def.languages,
    cwe: def.cwe,
    owasp: def.owasp,
    message: def.message,
    fix: def.fix,
    help: def.help,
    kind: def.kind,
    precision: def.precision,
    tags: def.tags,
    builtin: def.builtin,
    enabled: opts.enabled ?? true,
    severityOverride: opts.severityOverride ?? null,
    hasAutofix: !!def.hasAutofix || !!def.pattern?.autofix,
    ...(opts.openFindings !== undefined ? { openFindings: opts.openFindings } : {}),
    ...(def.source ? { source: def.source } : {}),
  };
}

/** Shorthand used by the packs. */
export function rule(
  id: string,
  name: string,
  o: Omit<RuleDef, 'id' | 'name' | 'builtin' | 'help' | 'tags' | 'precision' | 'fix'> & { help?: string; tags?: string[]; precision?: RuleDef['precision']; fix?: string | null },
): RuleDef {
  return {
    ...o,
    id,
    name,
    builtin: true,
    help: o.help ?? o.message,
    tags: o.tags ?? [],
    precision: o.precision ?? (o.kind === 'taint' ? 'high' : 'medium'),
    fix: o.fix ?? null,
  };
}

// ------------------------------------------------------------------- suppressions

const OPSVORN_IGNORE = /opsvorn-ignore(?:\[([^\]]*)\])?\s*:?\s*(.*)$/i;
/** Other tools' markers suppress every rule on the line. */
const FOREIGN_IGNORE = /(?:^|[^\w-])(?:nosemgrep|nosec|NOSONAR)\b\s*:?\s*(.*)$/i;

export interface Suppression {
  rules: string[] | '*';
  reason: string;
  line: number;
}

function parseSuppression(comment: string, line: number): Suppression | null {
  const m = OPSVORN_IGNORE.exec(comment);
  if (m) {
    const list = (m[1] ?? '').trim();
    const rules = !list || list === '*' ? '*' : list.split(/\s*,\s*/).filter(Boolean);
    return { rules, reason: (m[2] ?? '').trim().slice(0, 300), line };
  }
  const f = FOREIGN_IGNORE.exec(comment);
  return f ? { rules: '*', reason: (f[1] ?? '').trim().slice(0, 300), line } : null;
}

function ruleMatches(list: string[] | '*', ruleId: string): boolean {
  if (list === '*') return true;
  return list.some((r) => r === ruleId || ruleId.endsWith(`.${r}`) || (r.endsWith('*') && ruleId.startsWith(r.slice(0, -1))));
}

/** An `opsvorn-ignore[...]` on the same line or on a comment-only line directly above suppresses the finding. */
export function suppressionFor(file: SourceFile, line: number, ruleId: string): Suppression | null {
  for (const l of [line, line - 1]) {
    const c = file.masked.comments.get(l);
    if (!c) continue;
    if (l === line - 1 && file.codeLines[l - 1]?.trim()) continue;
    const s = parseSuppression(c, l);
    if (s && ruleMatches(s.rules, ruleId)) return s;
  }
  return null;
}

// ------------------------------------------------------------------- autofix

export function unifiedDiff(path: string, line: number, before: string[], after: string[]): string {
  return [`--- a/${path}`, `+++ b/${path}`, `@@ -${line},${before.length} +${line},${after.length} @@`, ...before.map((l) => `-${l}`), ...after.map((l) => `+${l}`)].join('\n');
}

export function lineAutofix(file: SourceFile, line: number, find: RegExp, replace: string): string | null {
  const orig = file.lines[line - 1];
  if (orig === undefined) return null;
  const next = orig.replace(new RegExp(find.source, find.flags.replace('g', '')), replace);
  if (next === orig) return null;
  return unifiedDiff(file.path, line, [orig], [next]);
}

// ------------------------------------------------------------------- custom rules (YAML)

const LANG_ALIASES: Record<string, CodeLanguage[]> = {
  javascript: ['javascript'],
  js: ['javascript'],
  typescript: ['typescript'],
  ts: ['typescript'],
  python: ['python'],
  py: ['python'],
  go: ['go'],
  golang: ['go'],
  java: ['java'],
  ruby: ['ruby'],
  rb: ['ruby'],
  generic: ['javascript', 'typescript', 'python', 'go', 'java', 'ruby', 'other'],
  any: ['javascript', 'typescript', 'python', 'go', 'java', 'ruby', 'other'],
};

const SEVERITY_ALIASES: Record<string, CodeSeverity> = { error: 'high', warning: 'medium', info: 'low', note: 'low', ...Object.fromEntries(CODE_SEVERITIES.map((s) => [s, s])) };

const strOrList = z.union([z.string(), z.array(z.string())]);

const customRuleSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,80}$/, 'rule ids use letters, digits, ".", "_" and "-"'),
  name: z.string().max(200).optional(),
  message: z.string().min(1).max(2000),
  severity: z.string().refine((s) => s.toLowerCase() in SEVERITY_ALIASES, 'severity must be critical, high, medium, low or info'),
  languages: z.array(z.string()).min(1),
  pattern: z.string().optional(),
  'pattern-either': z.array(z.string()).optional(),
  'pattern-not': strOrList.optional(),
  'pattern-regex': z.string().optional(),
  view: z.enum(['code', 'bare']).optional(),
  paths: z.object({ include: z.array(z.string()).optional(), exclude: z.array(z.string()).optional() }).optional(),
  cwe: strOrList.optional(),
  owasp: z.string().optional(),
  fix: z.string().max(2000).optional(),
  help: z.string().max(4000).optional(),
  taint: z
    .object({
      sources: z.array(z.string()).min(1),
      sinks: z.array(z.string()).min(1),
      sanitizers: z.array(z.string()).optional(),
    })
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

/** Rejects regexes with nested quantifiers like (a+)+ that can backtrack catastrophically. */
export function unsafeRegex(src: string): boolean {
  return /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/.test(src) || src.length > 1000;
}

function compile(src: string, flags: string, field: string): RegExp {
  if (unsafeRegex(src)) throw new Error(`${field}: pattern is too long or has nested quantifiers (possible ReDoS)`);
  try {
    return new RegExp(src, flags);
  } catch (err) {
    throw new Error(`${field}: invalid regular expression (${(err as Error).message})`);
  }
}

export function customRuleId(id: string): string {
  return id.startsWith('custom.') ? id : `custom.${id}`;
}

/** Parses one rule or a `rules:` list. Patterns are JavaScript regular expressions. */
export function parseCustomRules(source: string): RuleDef[] {
  let doc: unknown;
  try {
    doc = parseYaml(source);
  } catch (err) {
    throw new Error(`invalid YAML: ${(err as Error).message}`);
  }
  const list = doc && typeof doc === 'object' && Array.isArray((doc as { rules?: unknown }).rules) ? (doc as { rules: unknown[] }).rules : [doc];
  if (list.length === 0) throw new Error('no rules found');
  if (list.length > 50) throw new Error('at most 50 rules per document');
  return list.map((raw, i) => {
    const parsed = customRuleSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new Error(`rule ${i + 1}: ${issue.path.join('.') || 'rule'}: ${issue.message}`);
    }
    const r = parsed.data;
    const id = customRuleId(r.id);
    const languages = [...new Set(r.languages.flatMap((l) => LANG_ALIASES[l.toLowerCase()] ?? []))];
    if (languages.length === 0) throw new Error(`${id}: no supported languages (use javascript, typescript, python, go, java, ruby or generic)`);
    if (languages.includes('javascript') && !languages.includes('typescript')) languages.push('typescript');
    const cwe = (Array.isArray(r.cwe) ? r.cwe : r.cwe ? [r.cwe] : []).map((c) => normalizeCwe(c)).filter((c): c is string => !!c);
    const base = {
      id,
      name: r.name ?? r.id,
      languages,
      severity: SEVERITY_ALIASES[r.severity.toLowerCase()]!,
      cwe,
      owasp: r.owasp ?? null,
      message: r.message.trim(),
      fix: r.fix ?? null,
      help: r.help ?? r.message.trim(),
      precision: 'medium' as const,
      tags: ['custom'],
      builtin: false,
      source,
    };
    if (r.taint) {
      return {
        ...base,
        kind: 'taint' as const,
        taint: {
          sources: r.taint.sources.map((s, k) => compile(s, '', `taint.sources[${k}]`)),
          sinks: r.taint.sinks.map((s, k) => ({ re: compile(s, 'g', `taint.sinks[${k}]`), arg: 'any' as const, label: 'custom sink' })),
          sanitizers: (r.taint.sanitizers ?? []).map((s, k) => compile(s, '', `taint.sanitizers[${k}]`)),
        },
      };
    }
    const either = [...(r.pattern ? [r.pattern] : []), ...(r['pattern-regex'] ? [r['pattern-regex']] : []), ...(r['pattern-either'] ?? [])];
    if (either.length === 0) throw new Error(`${id}: needs pattern, pattern-either or taint`);
    const not = r['pattern-not'] === undefined ? [] : Array.isArray(r['pattern-not']) ? r['pattern-not'] : [r['pattern-not']];
    return {
      ...base,
      kind: 'pattern' as const,
      pattern: {
        either: either.map((p, k) => compile(p, 'gm', `pattern[${k}]`)),
        not: not.map((p, k) => compile(p, '', `pattern-not[${k}]`)),
        // Like Semgrep: pattern-regex matches raw text (string contents too), pattern matches code.
        view: r.view ?? (r['pattern-regex'] ? 'code' : 'bare'),
        ...(r.paths ? { paths: r.paths } : {}),
      },
    };
  });
}
