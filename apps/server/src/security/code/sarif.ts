// SARIF 2.1.0: import from CodeQL, Semgrep, Trivy, gosec, Bandit, ESLint (and any conformant
// tool), export of Opsvorn findings, and a structural validator used for both directions.
import { createHash } from 'node:crypto';
import { normalizeCwe, type CodeSeverity, type FindingKind, type FindingState, type FlowStep, type ProductionContext } from '../../shared/codesec';
import type { AnalyzedFinding } from './analyze';
import { assignFingerprints, fingerprintKey } from './fingerprint';
import { builtinRule } from './rules';
import { maskSecret, redactSecrets, scanSecrets, secretHash } from './secrets';
import { clip, detectLanguage } from './text';

export const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const LEVELS = new Set(['none', 'note', 'warning', 'error']);
const SECRET_TOOLS = /^(?:gitleaks|trufflehog|detect-secrets|ggshield|secretlint|talisman|whispers|noseyparker)/i;
const MAX_RESULTS = 20_000;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function int(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) ? v : undefined;
}

export class SarifError extends Error {
  constructor(
    message: string,
    readonly errors: string[],
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------- validation

function checkLocation(loc: unknown, at: string, errors: string[]): void {
  if (!isObj(loc)) return void errors.push(`${at} must be an object`);
  const phys = loc.physicalLocation;
  if (phys === undefined) return;
  if (!isObj(phys)) return void errors.push(`${at}.physicalLocation must be an object`);
  const art = phys.artifactLocation;
  if (art !== undefined) {
    if (!isObj(art)) errors.push(`${at}.physicalLocation.artifactLocation must be an object`);
    else {
      if (art.uri !== undefined && typeof art.uri !== 'string') errors.push(`${at}.physicalLocation.artifactLocation.uri must be a string`);
      if (art.index !== undefined && (int(art.index) === undefined || (art.index as number) < 0)) errors.push(`${at}.physicalLocation.artifactLocation.index must be an integer >= 0`);
    }
  }
  const region = phys.region;
  if (region !== undefined) {
    if (!isObj(region)) return void errors.push(`${at}.physicalLocation.region must be an object`);
    for (const k of ['startLine', 'endLine', 'startColumn', 'endColumn'] as const) {
      const v = region[k];
      if (v !== undefined && (int(v) === undefined || (v as number) < 1)) errors.push(`${at}.physicalLocation.region.${k} must be an integer >= 1`);
    }
    if (region.snippet !== undefined && (!isObj(region.snippet) || typeof region.snippet.text !== 'string')) errors.push(`${at}.physicalLocation.region.snippet.text must be a string`);
  }
}

function checkMessage(m: unknown, at: string, errors: string[]): void {
  if (!isObj(m) || (typeof m.text !== 'string' && typeof m.id !== 'string')) errors.push(`${at} must have text or id`);
}

/** Structural SARIF 2.1.0 validation (the parts consumers rely on). Returns problems; empty means valid. */
export function validateSarif(doc: unknown, limit = 50): string[] {
  const errors: string[] = [];
  if (!isObj(doc)) return ['the SARIF log must be a JSON object'];
  if (doc.version !== '2.1.0') errors.push('version must be "2.1.0"');
  if (doc.$schema !== undefined && typeof doc.$schema !== 'string') errors.push('$schema must be a string');
  if (!Array.isArray(doc.runs)) return [...errors, 'runs must be an array'];
  doc.runs.forEach((run, ri) => {
    if (errors.length >= limit) return;
    const at = `runs[${ri}]`;
    if (!isObj(run)) return void errors.push(`${at} must be an object`);
    const driver = isObj(run.tool) ? run.tool.driver : undefined;
    if (!isObj(driver) || typeof driver.name !== 'string' || !driver.name) errors.push(`${at}.tool.driver.name is required`);
    const rules = isObj(driver) ? driver.rules : undefined;
    if (rules !== undefined && !Array.isArray(rules)) errors.push(`${at}.tool.driver.rules must be an array`);
    const ruleCount = Array.isArray(rules) ? rules.length : 0;
    if (Array.isArray(rules)) {
      rules.forEach((r, i) => {
        if (!isObj(r) || typeof r.id !== 'string') errors.push(`${at}.tool.driver.rules[${i}].id is required`);
        else if (isObj(r.defaultConfiguration) && r.defaultConfiguration.level !== undefined && !LEVELS.has(String(r.defaultConfiguration.level)))
          errors.push(`${at}.tool.driver.rules[${i}].defaultConfiguration.level is invalid`);
      });
    }
    if (run.results === undefined || run.results === null) return;
    if (!Array.isArray(run.results)) return void errors.push(`${at}.results must be an array`);
    run.results.forEach((res, i) => {
      if (errors.length >= limit) return;
      const rat = `${at}.results[${i}]`;
      if (!isObj(res)) return void errors.push(`${rat} must be an object`);
      checkMessage(res.message, `${rat}.message`, errors);
      if (res.ruleId !== undefined && typeof res.ruleId !== 'string') errors.push(`${rat}.ruleId must be a string`);
      if (res.level !== undefined && !LEVELS.has(String(res.level))) errors.push(`${rat}.level is invalid`);
      // ruleIndex points into driver.rules unless rule.toolComponent selects an extension.
      const inDriver = !(isObj(res.rule) && res.rule.toolComponent !== undefined);
      if (res.ruleIndex !== undefined && (int(res.ruleIndex) === undefined || (res.ruleIndex as number) < 0 || (inDriver && ruleCount > 0 && (res.ruleIndex as number) >= ruleCount)))
        errors.push(`${rat}.ruleIndex is out of range`);
      if (res.locations !== undefined) {
        if (!Array.isArray(res.locations)) errors.push(`${rat}.locations must be an array`);
        else res.locations.forEach((l, li) => checkLocation(l, `${rat}.locations[${li}]`, errors));
      }
      for (const k of ['partialFingerprints', 'fingerprints'] as const) {
        const fp = res[k];
        if (fp !== undefined && (!isObj(fp) || Object.values(fp).some((v) => typeof v !== 'string'))) errors.push(`${rat}.${k} values must be strings`);
      }
      if (res.suppressions !== undefined) {
        if (!Array.isArray(res.suppressions)) errors.push(`${rat}.suppressions must be an array`);
        else
          res.suppressions.forEach((s, si) => {
            if (!isObj(s) || !['inSource', 'external'].includes(String(s.kind))) errors.push(`${rat}.suppressions[${si}].kind must be inSource or external`);
          });
      }
      if (res.codeFlows !== undefined) {
        if (!Array.isArray(res.codeFlows)) errors.push(`${rat}.codeFlows must be an array`);
        else
          res.codeFlows.forEach((cf, ci) => {
            if (!isObj(cf) || !Array.isArray(cf.threadFlows)) return void errors.push(`${rat}.codeFlows[${ci}].threadFlows must be an array`);
            cf.threadFlows.forEach((tf, ti) => {
              if (!isObj(tf) || !Array.isArray(tf.locations)) errors.push(`${rat}.codeFlows[${ci}].threadFlows[${ti}].locations must be an array`);
              else tf.locations.forEach((tl, tli) => isObj(tl) && tl.location !== undefined && checkLocation(tl.location, `${rat}.codeFlows[${ci}].threadFlows[${ti}].locations[${tli}].location`, errors));
            });
          });
      }
    });
  });
  return errors.slice(0, limit);
}

// ------------------------------------------------------------------- import

function toolSlug(name: string): string {
  const n = name.trim().toLowerCase();
  if (n.includes('codeql')) return 'codeql';
  if (n.includes('semgrep')) return 'semgrep';
  // Our own exports, under the current and the earlier product name, keep the built-in scanner's id.
  if (/^opsvorn\b/.test(n)) return 'opsvorn';
  return n.split(/[\s/]+/)[0]!.replace(/[^a-z0-9._-]/g, '') || 'sarif';
}

function severityWord(v: string): CodeSeverity | null {
  const w = v.trim().toLowerCase();
  if (w === 'critical' || w === 'blocker') return 'critical';
  if (w === 'high' || w === 'error' || w === 'major') return 'high';
  if (w === 'medium' || w === 'moderate' || w === 'warning') return 'medium';
  if (w === 'low' || w === 'minor' || w === 'note') return 'low';
  if (w === 'info' || w === 'informational' || w === 'none' || w === 'unknown') return 'info';
  return null;
}

function tagsOf(o: unknown): string[] {
  const p = isObj(o) && isObj(o.properties) ? o.properties : null;
  return Array.isArray(p?.tags) ? p.tags.filter((t): t is string => typeof t === 'string') : [];
}

function severityOf(result: Obj, rule: Obj | undefined): CodeSeverity {
  const rp = isObj(result.properties) ? result.properties : {};
  const bandit = str(rp.issue_severity) ?? str(rp.severity) ?? str(rp['problem.severity']);
  const fromWord = bandit ? severityWord(bandit) : null;
  if (fromWord && bandit && !/^(?:error|warning|note|recommendation)$/i.test(bandit)) return fromWord;
  const rProps = isObj(rule?.properties) ? rule.properties : {};
  const ss = Number(rp['security-severity'] ?? rProps['security-severity']);
  if (Number.isFinite(ss) && ss > 0) return ss >= 9 ? 'critical' : ss >= 7 ? 'high' : ss >= 4 ? 'medium' : 'low';
  for (const t of [...tagsOf(result), ...tagsOf(rule)]) {
    const w = /^(critical|high|medium|moderate|low)$/i.exec(t.trim());
    if (w) return severityWord(w[1]!)!;
  }
  const level = str(result.level) ?? (isObj(rule?.defaultConfiguration) ? str(rule.defaultConfiguration.level) : undefined) ?? 'warning';
  if (level === 'error') return 'high';
  if (level === 'warning') return 'medium';
  if (level === 'note') return 'low';
  return 'info';
}

function owaspOf(tags: string[]): string | null {
  for (const t of tags) {
    const m = /\bA(0[1-9]|10)(?::20(?:17|21))?\b/.exec(t);
    if (m && /owasp|A\d\d:20/i.test(t)) return `A${m[1]}`;
  }
  return null;
}

/** "[user input](1)" → "user input"; "{0}" placeholders filled from arguments. */
function messageText(m: unknown, rule: Obj | undefined): string {
  if (!isObj(m)) return '';
  let text = str(m.text) ?? str(m.markdown);
  if (!text && typeof m.id === 'string' && isObj(rule?.messageStrings)) {
    const ms = rule.messageStrings[m.id];
    text = isObj(ms) ? str(ms.text) : undefined;
  }
  text ??= '';
  const args = Array.isArray(m.arguments) ? m.arguments.map(String) : [];
  text = text.replace(/\{(\d+)\}/g, (all, i: string) => args[Number(i)] ?? all);
  return text.replace(/\[([^\]]+)\]\((?:\d+|[a-z]+:[^)]*)\)/g, '$1').trim();
}

function ruleText(r: Obj | undefined, key: 'shortDescription' | 'fullDescription' | 'help'): string | null {
  const v = r?.[key];
  return isObj(v) ? (str(v.text) ?? str(v.markdown) ?? null) : null;
}

function uriToPath(uri: string, run: Obj): string {
  let u = uri;
  try {
    u = decodeURIComponent(u);
  } catch {
    // keep as is
  }
  u = u.replace(/^file:\/\/(?:localhost)?/i, '');
  // Make absolute paths relative to the run's source root when known.
  const roots = isObj(run.originalUriBaseIds) ? Object.values(run.originalUriBaseIds) : [];
  for (const r of roots) {
    const base = isObj(r) ? str(r.uri) : undefined;
    if (!base) continue;
    const b = base.replace(/^file:\/\/(?:localhost)?/i, '');
    if (b && u.startsWith(b)) u = u.slice(b.length);
  }
  return u.replace(/^\.?\/+/, '').replace(/\\/g, '/').slice(0, 1024) || '(unknown)';
}

function physical(loc: unknown, run: Obj, artifacts: unknown[]): { path: string; line: number; endLine: number; col: number; endCol: number; snippet: string } | null {
  if (!isObj(loc) || !isObj(loc.physicalLocation)) return null;
  const phys = loc.physicalLocation;
  const art = isObj(phys.artifactLocation) ? phys.artifactLocation : {};
  let uri = str(art.uri);
  if (!uri && int(art.index) !== undefined) {
    const a = artifacts[art.index as number];
    uri = isObj(a) && isObj(a.location) ? str(a.location.uri) : undefined;
  }
  const region = isObj(phys.region) ? phys.region : {};
  const ctx = isObj(phys.contextRegion) ? phys.contextRegion : {};
  const line = int(region.startLine) ?? 1;
  const snippet = (isObj(region.snippet) ? str(region.snippet.text) : undefined) ?? (isObj(ctx.snippet) ? str(ctx.snippet.text) : undefined) ?? '';
  return {
    path: uri ? uriToPath(uri, run) : '(unknown)',
    line: Math.max(1, line),
    endLine: Math.max(line, int(region.endLine) ?? line),
    col: int(region.startColumn) ?? 1,
    endCol: int(region.endColumn) ?? int(region.startColumn) ?? 1,
    snippet,
  };
}

function findRule(run: Obj, result: Obj): Obj | undefined {
  const driver = isObj(run.tool) && isObj(run.tool.driver) ? run.tool.driver : {};
  const rules = Array.isArray(driver.rules) ? driver.rules : [];
  const ref = isObj(result.rule) ? result.rule : {};
  const comp = isObj(ref.toolComponent) ? int(ref.toolComponent.index) : undefined;
  const pool =
    comp !== undefined && isObj(run.tool) && Array.isArray(run.tool.extensions) && isObj(run.tool.extensions[comp]) && Array.isArray((run.tool.extensions[comp] as Obj).rules)
      ? ((run.tool.extensions[comp] as Obj).rules as unknown[])
      : rules;
  const idx = int(result.ruleIndex) ?? int(ref.index);
  if (idx !== undefined && isObj(pool[idx])) return pool[idx] as Obj;
  const id = str(result.ruleId) ?? str(ref.id);
  if (!id) return undefined;
  const all = [...rules, ...(isObj(run.tool) && Array.isArray(run.tool.extensions) ? run.tool.extensions.flatMap((e) => (isObj(e) && Array.isArray(e.rules) ? e.rules : [])) : [])];
  return all.find((r) => isObj(r) && r.id === id) as Obj | undefined;
}

export interface SarifImportResult {
  tools: string[];
  findings: AnalyzedFinding[];
  results: number;
  skipped: number;
  /** Rule metadata of imported rules (id → name/help/tags). */
  rules: Array<{ tool: string; id: string; name: string; help: string | null; helpUri: string | null; tags: string[] }>;
}

/** Converts a SARIF log to findings. Every text field is redacted; secrets keep only a masked preview and a keyed hash. */
export function importSarif(doc: unknown, opts: { hashKey: string; maxResults?: number }): SarifImportResult {
  const errors = validateSarif(doc);
  if (errors.length) throw new SarifError('invalid SARIF 2.1.0 log', errors);
  const log = doc as Obj;
  const max = Math.min(opts.maxResults ?? MAX_RESULTS, MAX_RESULTS);
  const cands: Array<Omit<AnalyzedFinding, 'fingerprint'> & { key: string; ns: string; opsvornFp: string | undefined }> = [];
  const tools = new Set<string>();
  const ruleMeta = new Map<string, SarifImportResult['rules'][number]>();
  let results = 0;
  let skipped = 0;
  for (const run of log.runs as Obj[]) {
    const driver = (run.tool as Obj).driver as Obj;
    const tool = toolSlug(String(driver.name));
    tools.add(tool);
    const artifacts = Array.isArray(run.artifacts) ? run.artifacts : [];
    for (const result of (Array.isArray(run.results) ? run.results : []) as Obj[]) {
      results++;
      if (cands.length >= max || result.baselineState === 'absent' || result.kind === 'pass' || result.kind === 'notApplicable') {
        skipped++;
        continue;
      }
      const rule = findRule(run, result);
      const ruleId = str(result.ruleId) ?? (isObj(result.rule) ? str(result.rule.id) : undefined) ?? str(rule?.id) ?? 'unknown';
      const tags = [...new Set([...tagsOf(rule), ...tagsOf(result)])];
      const loc = physical(Array.isArray(result.locations) ? result.locations[0] : undefined, run, artifacts) ?? { path: '(unknown)', line: 1, endLine: 1, col: 1, endCol: 1, snippet: '' };
      const ruleCwe: unknown[] = isObj(rule?.properties) ? ([] as unknown[]).concat(rule.properties.cwe ?? [], rule.properties.cwes ?? []) : [];
      const cwe = [...new Set([...tags, ...ruleCwe].map((c) => normalizeCwe(c)).filter((c): c is string => !!c))];
      const isSecret = SECRET_TOOLS.test(tool) || tags.some((t) => /^secrets?$/i.test(t)) || (cwe.includes('CWE-798') && /secret|token|key|password|credential/i.test(ruleId));
      // Redact with the exact values the secret detectors find in the snippet, then the loose redactor.
      const hits = loc.snippet ? scanSecrets(loc.snippet, { path: loc.path, hashKey: opts.hashKey }) : [];
      const values = hits.map((h) => ({ value: loc.snippet.slice(h.start, h.end), mask: h.preview }));
      const red = (s: string) => redactSecrets(s, values);
      let snippet = clip(red(loc.snippet.split('\n')[0] ?? ''), 300);
      let secret: AnalyzedFinding['secret'] = null;
      if (isSecret) {
        const h = hits[0];
        const fp = isObj(result.partialFingerprints) ? Object.values(result.partialFingerprints)[0] : undefined;
        secret = h
          ? { detector: h.detector, detectorName: h.detectorName, preview: h.preview, length: h.length, hash: h.hash, validation: h.validation }
          : { detector: ruleId, detectorName: ruleId, preview: maskSecret(''), length: 0, hash: secretHash(`${tool}:${ruleId}:${loc.path}:${String(fp ?? loc.line)}`, opts.hashKey), validation: 'pattern' };
        // Secret scanners put the credential in the snippet; keep nothing we could not mask.
        if (!h) snippet = '[redacted]';
      }
      const name = str(rule?.name) ?? ruleText(rule, 'shortDescription') ?? ruleId;
      const help = ruleText(rule, 'help') ?? ruleText(rule, 'fullDescription');
      const helpUri = str(rule?.helpUri) ?? null;
      const suppressions = Array.isArray(result.suppressions) ? (result.suppressions as Obj[]) : [];
      const active = suppressions.find((s) => s.status === undefined || s.status === 'accepted');
      const flow: FlowStep[] = [];
      const cf = Array.isArray(result.codeFlows) && isObj(result.codeFlows[0]) && Array.isArray(result.codeFlows[0].threadFlows) ? (result.codeFlows[0].threadFlows as unknown[])[0] : undefined;
      if (isObj(cf) && Array.isArray(cf.locations)) {
        const steps = cf.locations.slice(0, 30);
        steps.forEach((tl, i) => {
          const l = isObj(tl) ? tl.location : undefined;
          const p = physical(l, run, artifacts);
          if (!p) return;
          const label = messageText(isObj(l) ? l.message : undefined, undefined) || p.snippet.split('\n')[0] || p.path;
          flow.push({ path: p.path, line: p.line, col: p.col, kind: i === 0 ? 'source' : i === steps.length - 1 ? 'sink' : 'step', label: clip(red(label), 120) });
        });
      }
      const fps = { ...(isObj(result.fingerprints) ? result.fingerprints : {}), ...(isObj(result.partialFingerprints) ? result.partialFingerprints : {}) } as Record<string, string>;
      const opsvornFp = tool === 'opsvorn' && /^[0-9a-f]{32}$/.test(fps['opsvorn/v1'] ?? '') ? fps['opsvorn/v1'] : undefined;
      const stable = fps.primaryLocationLineHash ?? fps['matchBasedId/v1'] ?? fps['opsvorn/v1'] ?? Object.values(fps)[0];
      const key = stable ? `pf:${stable}` : secret ? fingerprintKey('', secret.hash) : snippet ? fingerprintKey(snippet) : `line:${loc.line}`;
      if (!ruleMeta.has(`${tool}:${ruleId}`)) ruleMeta.set(`${tool}:${ruleId}`, { tool, id: ruleId, name: clip(name, 200), help: help ? clip(red(help), 4000) : null, helpUri, tags: tags.slice(0, 30) });
      const language = detectLanguage(loc.path);
      cands.push({
        ns: tool,
        key,
        ruleId,
        ruleName: clip(name, 200),
        kind: isSecret ? 'secret' : 'sast',
        tool,
        title: clip(name, 200),
        message: clip(red(messageText(result.message, rule) || name), 2000),
        severity: severityOf(result, rule),
        cwe,
        owasp: owaspOf(tags),
        language,
        path: loc.path,
        line: loc.line,
        endLine: loc.endLine,
        col: loc.col,
        endCol: loc.endCol,
        snippet,
        excerpt: snippet ? { startLine: loc.line, lines: loc.snippet.split('\n').slice(0, 12).map((l) => (secret && !hits.length ? '[redacted]' : clip(red(l), 400))) } : null,
        flow,
        fix: null,
        autofix: null,
        help: help ? clip(red(help), 4000) : clip(red(name), 400),
        helpUri,
        reducedFidelity: false,
        secret,
        suppressed: active ? { reason: clip(red(str(active.justification) ?? `suppressed (${String(active.kind)})`), 300) } : null,
        meta: { sarif: { tool, toolVersion: str(driver.version) ?? str(driver.semanticVersion) ?? null, level: str(result.level) ?? null, tags: tags.slice(0, 20) } },
        opsvornFp,
      });
    }
  }
  // Opsvorn's own SARIF keeps its fingerprints, so a round trip maps onto the same findings.
  const seen = new Set<string>();
  const findings = assignFingerprints(cands).map(({ key: _k, ns: _n, opsvornFp, ...f }) => {
    const fingerprint = opsvornFp && !seen.has(opsvornFp) ? opsvornFp : f.fingerprint;
    seen.add(fingerprint);
    return { ...f, fingerprint } as AnalyzedFinding;
  });
  return { tools: [...tools], findings, results, skipped, rules: [...ruleMeta.values()] };
}

// ------------------------------------------------------------------- export

export interface SarifFindingInput {
  ruleId: string;
  ruleName: string;
  tool?: string;
  kind: FindingKind;
  message: string;
  severity: CodeSeverity;
  cwe: string[];
  owasp: string | null;
  path: string;
  line: number;
  endLine: number;
  col?: number;
  endCol?: number;
  snippet?: string;
  flow?: FlowStep[];
  fingerprint: string;
  state?: FindingState;
  ignoreReason?: string | null;
  ignoreComment?: string | null;
  help?: string;
  helpUri?: string | null;
  fix?: string | null;
  production?: ProductionContext | null;
  priority?: number;
}

const LEVEL: Record<CodeSeverity, 'error' | 'warning' | 'note'> = { critical: 'error', high: 'error', medium: 'warning', low: 'note', info: 'note' };
const SECURITY_SEVERITY: Record<CodeSeverity, string> = { critical: '9.5', high: '8.0', medium: '5.5', low: '3.0', info: '0.0' };

function pascal(s: string): string {
  return s.replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : '')).replace(/^./, (c) => c.toUpperCase());
}

function cweTag(c: string): string {
  const n = /CWE-(\d+)/.exec(c)?.[1];
  return n ? `external/cwe/cwe-${n.padStart(3, '0')}` : c;
}

export interface SarifExportOptions {
  toolVersion?: string;
  informationUri?: string;
  repoUrl?: string | null;
  commit?: string | null;
  branch?: string | null;
  automationId?: string;
}

/** Builds a SARIF 2.1.0 log with one run per tool (Opsvorn's own findings, plus imported tools). */
export function exportSarif(findings: SarifFindingInput[], opts: SarifExportOptions = {}): Obj {
  const byTool = new Map<string, SarifFindingInput[]>();
  for (const f of findings) {
    const t = f.tool ?? 'opsvorn';
    const list = byTool.get(t);
    if (list) list.push(f);
    else byTool.set(t, [f]);
  }
  if (!byTool.size) byTool.set('opsvorn', []);
  const runs = [...byTool.entries()].map(([tool, list]) => {
    const rules: Obj[] = [];
    const ruleIndex = new Map<string, number>();
    const worst = new Map<string, CodeSeverity>();
    const rank: Record<CodeSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
    for (const f of list) {
      const w = worst.get(f.ruleId);
      if (!w || rank[f.severity] > rank[w]) worst.set(f.ruleId, f.severity);
    }
    const results = list.map((f) => {
      let idx = ruleIndex.get(f.ruleId);
      if (idx === undefined) {
        idx = rules.length;
        ruleIndex.set(f.ruleId, idx);
        const def = tool === 'opsvorn' ? builtinRule(f.ruleId) : undefined;
        const sev = worst.get(f.ruleId) ?? f.severity;
        const help = def?.help ?? f.help ?? f.message;
        const fix = def?.fix ?? f.fix ?? null;
        rules.push({
          id: f.ruleId,
          name: pascal(def?.name ?? f.ruleName),
          shortDescription: { text: def?.name ?? f.ruleName },
          fullDescription: { text: def?.message ?? f.message },
          help: { text: fix ? `${help}\n\nFix: ${fix}` : help, markdown: fix ? `${help}\n\n**Fix:** ${fix}` : help },
          ...(f.helpUri ? { helpUri: f.helpUri } : {}),
          defaultConfiguration: { level: LEVEL[sev] },
          properties: {
            tags: ['security', ...(f.kind === 'secret' ? ['secret'] : []), ...(def?.cwe ?? f.cwe).map(cweTag), ...(f.owasp ? [`owasp-${f.owasp.toLowerCase()}`] : [])],
            precision: def?.precision === 'high' ? 'high' : def?.precision === 'low' ? 'low' : 'medium',
            'security-severity': SECURITY_SEVERITY[sev],
            'problem.severity': f.severity === 'critical' || f.severity === 'high' ? 'error' : f.severity === 'medium' ? 'warning' : 'recommendation',
          },
        });
      }
      const region: Obj = { startLine: Math.max(1, f.line), endLine: Math.max(f.line, f.endLine || f.line) };
      if (f.col && f.col >= 1) region.startColumn = f.col;
      if (f.endCol && f.endCol >= 1 && (f.endLine > f.line || (f.col ?? 1) <= f.endCol)) region.endColumn = f.endCol;
      if (f.snippet) region.snippet = { text: redactSecrets(f.snippet) };
      const location = (path: string, line: number, col?: number, message?: string): Obj => ({
        physicalLocation: { artifactLocation: { uri: encodeURI(path), uriBaseId: '%SRCROOT%' }, region: { startLine: Math.max(1, line), ...(col && col >= 1 ? { startColumn: col } : {}) } },
        ...(message ? { message: { text: redactSecrets(message) } } : {}),
      });
      const result: Obj = {
        ruleId: f.ruleId,
        ruleIndex: idx,
        level: LEVEL[f.severity],
        message: { text: redactSecrets(f.message) },
        locations: [{ physicalLocation: { artifactLocation: { uri: encodeURI(f.path), uriBaseId: '%SRCROOT%' }, region } }],
        partialFingerprints: { 'opsvorn/v1': f.fingerprint },
        properties: {
          severity: f.severity,
          ...(f.state ? { state: f.state } : {}),
          ...(f.priority !== undefined ? { priority: f.priority } : {}),
          ...(f.production?.reachable ? { productionReachable: true, ...(f.production.requestsPerDay !== undefined ? { requestsPerDay: f.production.requestsPerDay } : {}), ...(f.production.service ? { service: f.production.service } : {}) } : {}),
        },
      };
      if (f.flow && f.flow.length > 1) {
        result.codeFlows = [{ threadFlows: [{ locations: f.flow.map((s) => ({ location: location(s.path, s.line, s.col, s.label), kinds: [s.kind] })) }] }];
      }
      if (f.state === 'ignored') {
        result.suppressions = [{ kind: f.ignoreReason === 'inline' ? 'inSource' : 'external', status: 'accepted', justification: redactSecrets([f.ignoreReason, f.ignoreComment].filter(Boolean).join(': ') || 'ignored') }];
      }
      return result;
    });
    const run: Obj = {
      tool: {
        driver:
          tool === 'opsvorn'
            ? { name: 'Opsvorn Code Security', informationUri: opts.informationUri ?? 'https://opsvorn.com', version: opts.toolVersion ?? '1.0.0', semanticVersion: opts.toolVersion ?? '1.0.0', rules }
            : { name: tool, rules },
      },
      results,
      columnKind: 'utf16CodeUnits',
    };
    if (opts.automationId) run.automationDetails = { id: opts.automationId };
    if (opts.repoUrl || opts.commit) {
      run.versionControlProvenance = [{ repositoryUri: opts.repoUrl ?? 'urn:opsvorn:unknown', ...(opts.commit ? { revisionId: opts.commit } : {}), ...(opts.branch ? { branch: opts.branch } : {}) }];
    }
    return run;
  });
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs };
}

/** Short content hash used to name imported runs. */
export function sarifDigest(doc: unknown): string {
  return createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 16);
}
