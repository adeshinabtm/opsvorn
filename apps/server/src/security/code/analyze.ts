// Scan orchestration: picks the engine per file (TypeScript AST, or the token engine in reduced
// fidelity), runs pattern/taint rules and the secret detectors, applies inline suppressions,
// supersedes duplicate findings, redacts everything shown and fingerprints the results.
import { setImmediate as yieldNow } from 'node:timers/promises';
import type { CodeExcerpt, CodeLanguage, CodeScanStats, CodeSeverity, FlowStep, SecretInfo } from '../../shared/codesec';
import { prepareFile, runPatternRule, runTokenTaint } from './engine';
import { assignFingerprints, fingerprintKey } from './fingerprint';
import type { IntakeResult } from './files';
import { JS_TAINT_RULE_IDS, secretRuleId } from './packs';
import { extractRoutes, type RouteDef } from './routes';
import { builtinRule, builtinRules, suppressionFor, type RawFinding, type RuleDef, type SourceFile } from './rules';
import { parseGitLog, redactSecrets, scanSecrets, type RedactValue, type SecretAllowlist } from './secrets';
import { clip } from './text';
import { AST_MAX_CHARS, loadTypeScript, runTsTaint, type TsMod } from './ts-engine';

export interface AnalyzeOptions {
  /** HMAC key for secret hashes. */
  hashKey: string;
  /** Rules to run (built-ins plus custom); defaults to every built-in rule. */
  rules?: RuleDef[];
  disabled?: ReadonlySet<string>;
  severityOverrides?: ReadonlyMap<string, CodeSeverity>;
  allowlist?: SecretAllowlist;
  /** The compiler to use; undefined loads it lazily, null forces the fallback engine. */
  ts?: TsMod | null;
  secrets?: boolean;
  sast?: boolean;
  /** `git log -p` output of uploaded history: secrets added in any commit are reported. */
  history?: string;
  /** Wall-clock budget; remaining files are skipped with reason time_budget. */
  budgetMs?: number;
  /** Stops between files (server shutdown); remaining files are skipped with reason cancelled. */
  signal?: AbortSignal;
}

export interface AnalyzedFinding {
  fingerprint: string;
  ruleId: string;
  ruleName: string;
  kind: 'sast' | 'secret';
  tool: string;
  title: string;
  message: string;
  severity: CodeSeverity;
  cwe: string[];
  owasp: string | null;
  language: CodeLanguage;
  path: string;
  line: number;
  endLine: number;
  col: number;
  endCol: number;
  /** Redacted source line. */
  snippet: string;
  excerpt: CodeExcerpt | null;
  flow: FlowStep[];
  fix: string | null;
  autofix: string | null;
  help: string;
  helpUri: string | null;
  reducedFidelity: boolean;
  secret: SecretInfo | null;
  /** Inline `opsvorn-ignore` (or nosec/nosemgrep) comment covering the finding. */
  suppressed: { reason: string } | null;
  meta: Record<string, unknown>;
}

export interface AnalyzeResult {
  findings: AnalyzedFinding[];
  stats: CodeScanStats;
  routes: RouteDef[];
  /** Files actually analyzed (a scan cut short by its time budget only resolves findings in these). */
  paths: string[];
  partial: boolean;
}

const EXCERPT_CONTEXT = 3;
const EXCERPT_MAX = 16;

function clipRaw(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function redactor(fileSecrets: RedactValue[]): (s: string) => string {
  return (s: string) => redactSecrets(s, fileSecrets);
}

function excerptOf(file: SourceFile, line: number, endLine: number, redact: (s: string) => string): CodeExcerpt {
  const start = Math.max(1, line - EXCERPT_CONTEXT);
  const end = Math.min(file.lines.length, Math.max(line, Math.min(endLine, line + EXCERPT_MAX)) + EXCERPT_CONTEXT);
  // Redact before truncating so a cut can never leave part of a secret unmasked.
  return { startLine: start, lines: file.lines.slice(start - 1, end).map((l) => clipRaw(redact(l), 400)) };
}

interface Candidate {
  raw: RawFinding;
  def: RuleDef;
  file: SourceFile;
  secret?: SecretInfo;
}

function cweOverlap(a: string[], b: string[]): boolean {
  return a.some((x) => b.includes(x));
}

function better(o: Candidate, c: Candidate): boolean {
  return !!o.raw.reducedFidelity === !!c.raw.reducedFidelity ? o.raw.col < c.raw.col : !o.raw.reducedFidelity;
}

/** Drops findings another, more precise finding on the same line already reports. */
function supersede(cands: Candidate[]): Candidate[] {
  const byLine = new Map<string, Candidate[]>();
  for (const c of cands) {
    const k = `${c.file.path}:${c.raw.line}`;
    const list = byLine.get(k);
    if (list) list.push(c);
    else byLine.set(k, [c]);
  }
  const out: Candidate[] = [];
  for (const list of byLine.values()) {
    const seen = new Set<string>();
    for (const c of list) {
      const dup = `${c.def.id}:${c.raw.col}`;
      if (seen.has(dup)) continue;
      if (c.def.kind === 'pattern') {
        if (list.some((o) => o.def.kind === 'taint' && cweOverlap(o.def.cwe, c.def.cwe))) continue;
        if (c.def.cwe.includes('CWE-798') && list.some((o) => o.def.kind === 'secret')) continue;
      }
      // A rule reports a line once (the AST and token engines may both report it): prefer full fidelity, then the leftmost.
      if (list.some((o) => o !== c && o.def.id === c.def.id && o.def.kind !== 'secret' && better(o, c))) continue;
      seen.add(dup);
      out.push(c);
    }
  }
  return out;
}

function runSast(file: SourceFile, rules: RuleDef[], ts: TsMod | null, stats: { reducedFidelity: boolean; astFiles: number; fallbackFiles: number }): Candidate[] {
  const out: Candidate[] = [];
  const applicable = rules.filter((r) => r.kind !== 'secret' && r.languages.includes(file.language));
  const isJs = file.language === 'javascript' || file.language === 'typescript';
  const astRules = isJs ? applicable.filter((r) => r.kind === 'taint' && r.builtin && JS_TAINT_RULE_IDS.has(r.id)) : [];
  let fallbackFor: Set<string> | null = null;
  let fellBack = false;
  if (astRules.length) {
    if (ts && file.text.length <= AST_MAX_CHARS) {
      try {
        const res = runTsTaint(ts, file, astRules);
        for (const raw of res.findings) out.push({ raw, def: astRules.find((r) => r.id === raw.ruleId)!, file });
        if (res.exhausted.length) fallbackFor = new Set(res.exhausted);
        stats.astFiles++;
      } catch {
        fallbackFor = new Set(astRules.map((r) => r.id));
      }
    } else fallbackFor = new Set(astRules.map((r) => r.id));
  }
  for (const def of applicable) {
    try {
      if (def.kind === 'pattern') {
        for (const raw of runPatternRule(def, file)) out.push({ raw, def, file });
      } else if (def.kind === 'taint') {
        if (astRules.includes(def)) {
          if (!fallbackFor?.has(def.id)) continue;
          fellBack = true;
          for (const raw of runTokenTaint(def, file, { reducedFidelity: true })) out.push({ raw, def, file });
        } else {
          for (const raw of runTokenTaint(def, file)) out.push({ raw, def, file });
        }
      }
    } catch {
      // A rule failing on one file must not fail the scan.
    }
  }
  if (fellBack) {
    stats.reducedFidelity = true;
    stats.fallbackFiles++;
  }
  return out;
}

function secretCandidates(file: SourceFile, opts: AnalyzeOptions): { cands: Candidate[]; values: RedactValue[] } {
  const hits = scanSecrets(file.text, { path: file.path, hashKey: opts.hashKey, allowlist: opts.allowlist });
  const cands: Candidate[] = [];
  const values: RedactValue[] = [];
  for (const h of hits) {
    values.push({ value: file.text.slice(h.start, h.end), mask: h.preview });
    const def = builtinRule(secretRuleId(h.detector));
    if (!def || opts.disabled?.has(def.id)) continue;
    cands.push({
      raw: { ruleId: def.id, path: file.path, line: h.line, col: h.col, endLine: h.endLine, endCol: h.endCol, severity: h.severity },
      def,
      file,
      secret: { detector: h.detector, detectorName: h.detectorName, preview: h.preview, length: h.length, hash: h.hash, validation: h.validation },
    });
  }
  return { cands, values };
}

function finalize(c: Candidate, redact: (s: string) => string, opts: AnalyzeOptions): Omit<AnalyzedFinding, 'fingerprint'> & { key: string } {
  const { raw, def, file } = c;
  const severity = opts.severityOverrides?.get(def.id) ?? raw.severity ?? def.severity;
  const line = Math.max(1, raw.line);
  const endLine = Math.max(line, raw.endLine);
  const extra = raw.redact ?? [];
  const red = extra.length ? (s: string) => redactSecrets(redact(s), extra) : redact;
  const snippet = clip(red(file.lines[line - 1] ?? ''), 300);
  const message = red(raw.message ?? def.message);
  const sup = suppressionFor(file, line, def.id);
  const inTests = file.isTest;
  return {
    key: fingerprintKey(red(file.lines[line - 1] ?? ''), c.secret?.hash),
    ruleId: def.id,
    ruleName: def.name,
    kind: def.kind === 'secret' ? 'secret' : 'sast',
    tool: 'opsvorn',
    title: def.name,
    message,
    severity,
    cwe: def.cwe,
    owasp: def.owasp,
    language: file.language,
    path: file.path,
    line,
    endLine,
    col: raw.col,
    endCol: raw.endCol,
    snippet,
    excerpt: excerptOf(file, line, endLine, red),
    flow: (raw.flow ?? []).map((s) => ({ ...s, label: red(s.label) })),
    fix: def.fix,
    autofix: raw.autofix ? red(raw.autofix) : null,
    help: def.help,
    helpUri: null,
    reducedFidelity: !!raw.reducedFidelity,
    secret: c.secret ?? null,
    suppressed: sup ? { reason: red(sup.reason) || 'inline suppression' } : null,
    meta: { ...(raw.meta ?? {}), ...(inTests ? { inTests: true } : {}), engine: raw.reducedFidelity ? 'fallback' : def.kind === 'taint' && JS_TAINT_RULE_IDS.has(def.id) ? 'typescript' : def.kind },
  };
}

/** Secrets added anywhere in uploaded history, keyed by hash; current-tree findings absorb matching commits. */
function historyFindings(log: string, opts: AnalyzeOptions, current: Map<string, AnalyzedFinding>): Array<Omit<AnalyzedFinding, 'fingerprint'> & { key: string }> {
  const out = new Map<string, Omit<AnalyzedFinding, 'fingerprint'> & { key: string }>();
  for (const chunk of parseGitLog(log)) {
    const hits = scanSecrets(chunk.text, { path: chunk.path, hashKey: opts.hashKey, allowlist: opts.allowlist });
    if (!hits.length) continue;
    const lines = chunk.text.split('\n');
    const values = hits.map((h) => ({ value: chunk.text.slice(h.start, h.end), mask: h.preview }));
    const redact = redactor(values);
    for (const h of hits) {
      const def = builtinRule(secretRuleId(h.detector));
      if (!def || opts.disabled?.has(def.id)) continue;
      const existing = current.get(h.hash);
      if (existing?.secret) {
        existing.secret.commits = [...new Set([...(existing.secret.commits ?? []), chunk.commit])].slice(0, 50);
        continue;
      }
      const prev = out.get(`${h.hash}:${chunk.path}`);
      if (prev?.secret) {
        prev.secret.commits = [...new Set([...(prev.secret.commits ?? []), chunk.commit])].slice(0, 50);
        continue;
      }
      const line = chunk.lines[h.line - 1] ?? h.line;
      const snippet = clip(redact(lines[h.line - 1] ?? ''), 300);
      out.set(`${h.hash}:${chunk.path}`, {
        key: fingerprintKey('', h.hash),
        ruleId: def.id,
        ruleName: def.name,
        kind: 'secret',
        tool: 'opsvorn',
        title: `${def.name} in git history`,
        message: `${def.message} It was added in commit ${chunk.commit.slice(0, 12)} and is no longer in the scanned tree, but stays readable in history until rotated.`,
        severity: h.severity,
        cwe: def.cwe,
        owasp: def.owasp,
        language: 'other',
        path: chunk.path,
        line,
        endLine: line,
        col: h.col,
        endCol: h.endCol,
        snippet,
        excerpt: { startLine: line, lines: [snippet] },
        flow: [],
        fix: def.fix,
        autofix: null,
        help: def.help,
        helpUri: null,
        reducedFidelity: false,
        secret: { detector: h.detector, detectorName: h.detectorName, preview: h.preview, length: h.length, hash: h.hash, validation: h.validation, commits: [chunk.commit] },
        suppressed: null,
        meta: { history: true },
      });
    }
  }
  return [...out.values()];
}

/** Analyzes an intake (uploaded files or a local directory). Never throws for bad input files. */
export async function analyzeFiles(intake: IntakeResult, opts: AnalyzeOptions): Promise<AnalyzeResult> {
  const started = Date.now();
  const rules = (opts.rules ?? builtinRules()).filter((r) => !opts.disabled?.has(r.id));
  const ts = opts.ts !== undefined ? opts.ts : await loadTypeScript();
  const languages: Record<string, number> = {};
  const skippedReasons = { ...intake.skippedReasons };
  let skipped = intake.skipped;
  const flags = { reducedFidelity: false, astFiles: 0, fallbackFiles: 0 };
  const cands: Array<Omit<AnalyzedFinding, 'fingerprint'> & { key: string }> = [];
  const prepared: SourceFile[] = [];
  const budget = opts.budgetMs ?? 180_000;
  let bytes = 0;
  let lastYield = Date.now();
  for (let i = 0; i < intake.files.length; i++) {
    const f = intake.files[i]!;
    if (opts.signal?.aborted || Date.now() - started > budget) {
      const rest = intake.files.length - i;
      const reason = opts.signal?.aborted ? 'cancelled' : 'time_budget';
      skipped += rest;
      skippedReasons[reason] = (skippedReasons[reason] ?? 0) + rest;
      break;
    }
    if (Date.now() - lastYield > 25) {
      await yieldNow();
      lastYield = Date.now();
    }
    let file: SourceFile;
    try {
      file = prepareFile(f.path, f.text);
    } catch {
      skipped++;
      skippedReasons.unparsable = (skippedReasons.unparsable ?? 0) + 1;
      continue;
    }
    bytes += Buffer.byteLength(f.text);
    languages[file.language] = (languages[file.language] ?? 0) + 1;
    prepared.push(file);
    const sec = opts.secrets === false ? { cands: [], values: [] } : secretCandidates(file, opts);
    const redact = redactor(sec.values);
    const sast = opts.sast === false || file.language === 'other' ? [] : runSast(file, rules, ts, flags);
    for (const c of supersede([...sast, ...sec.cands])) cands.push(finalize(c, redact, opts));
  }
  const routes = opts.sast === false ? [] : extractRoutes(prepared);
  if (opts.history && opts.secrets !== false) {
    const bySecret = new Map<string, AnalyzedFinding>();
    for (const c of cands) if (c.secret) bySecret.set(c.secret.hash, c as unknown as AnalyzedFinding);
    cands.push(...historyFindings(opts.history, opts, bySecret));
  }
  const findings = assignFingerprints(cands).map(({ key: _key, ...f }) => f as AnalyzedFinding);
  const usedTs = !!ts && flags.astFiles > 0;
  const stats: CodeScanStats = {
    files: prepared.length,
    bytes,
    skipped,
    skippedReasons,
    languages,
    rules: rules.length,
    durationMs: Date.now() - started,
    engine: usedTs || (!!ts && !flags.reducedFidelity) ? 'typescript' : 'fallback',
    reducedFidelity: flags.reducedFidelity,
    routes: routes.length,
    ...(opts.history ? { commits: new Set(parseGitLog(opts.history).map((c) => c.commit)).size } : {}),
  };
  return { findings, stats, routes, paths: prepared.map((f) => f.path), partial: !!(skippedReasons.time_budget || skippedReasons.cancelled) };
}
