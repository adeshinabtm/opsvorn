// Evidence citations and the deterministic root cause. Every claim in the explanation points at an
// evidence item ([E1], [E2] ...) so a reviewer can check it against the telemetry it came from.

import type { AutofixEvidence, AutofixEvidenceItem, AutofixEvidenceKind, AutofixFrame, AutofixProblem, AutofixRootCause } from '../shared/autofix';
import { AUTOFIX_PROBLEM_LABELS } from '../shared/autofix';
import { primaryFrame, repoLine, type FixResult } from './fixers';

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const tick = (s: string) => `\`${clip(s, 160).replace(/`/g, "'")}\``;
const short = (sha: string) => sha.slice(0, 7);

export interface CiteOptions {
  /** Browsable URL of a file at the evidence ref (null when the repository has no web URL). */
  fileUrl?: (path: string, line: number | null) => string | null;
  /** Browsable URL of a trace in Opsvorn. */
  traceUrl?: (traceId: string) => string;
}

export function frameLabel(f: AutofixFrame): string {
  const where = f.path ?? f.original?.file ?? f.file ?? 'unknown file';
  const line = repoLine(f);
  return `${f.fn ? `${f.fn} ` : ''}${f.fn ? 'in ' : ''}${where}${line ? `:${line}` : ''}`;
}

function snippetText(f: AutofixFrame, max = 9): string | null {
  if (!f.snippet?.lines.length) return null;
  const line = repoLine(f) ?? f.snippet.start;
  const at = Math.max(0, line - f.snippet.start - Math.floor(max / 2));
  const lines = f.snippet.lines.slice(at, at + max);
  const width = String(f.snippet.start + at + lines.length).length;
  return lines.map((l, i) => `${f.snippet!.start + at + i === line ? '>' : ' '} ${String(f.snippet!.start + at + i).padStart(width)} | ${l.replace(/\s+$/, '')}`).join('\n');
}

/** The numbered evidence list: the problem first, then where it happens, then supporting context. */
export function citeEvidence(e: AutofixEvidence, opts: CiteOptions = {}): AutofixEvidenceItem[] {
  const items: AutofixEvidenceItem[] = [];
  const add = (kind: AutofixEvidenceKind, title: string, detail: string | null, url: string | null) => items.push({ id: `E${items.length + 1}`, kind, title: clip(title, 240), detail: detail ? clip(detail, 2000) : null, url });

  if (e.error) {
    const seen = [e.error.count !== null ? `${e.error.count.toLocaleString('en-US')} occurrences` : null, e.error.firstSeen ? `first seen ${e.error.firstSeen}` : null, e.error.lastSeen ? `last seen ${e.error.lastSeen}` : null].filter(Boolean).join(', ');
    add('error', `${e.error.type}: ${e.error.message}`, [seen || null, e.service ? `service ${e.service}${e.env ? ` (${e.env})` : ''}${e.version ? `, version ${e.version}` : ''}` : null].filter(Boolean).join('; ') || null, e.sourceUrl);
  }
  if (e.test) {
    const t = e.test;
    const rate = t.flakeRate !== null ? `, flake rate ${(t.flakeRate * 100).toFixed(t.flakeRate < 0.1 ? 1 : 0)}%` : '';
    add('test', `Test ${t.suite ? `${t.suite} › ` : ''}${t.name}: ${t.failures} failure${t.failures === 1 ? '' : 's'}, ${t.flakes} flake${t.flakes === 1 ? '' : 's'}${rate}`, [t.file ? `File ${t.file}` : null, t.quarantined ? 'Quarantined' : null, t.lastError ? `Last error: ${t.lastError}` : null].filter(Boolean).join('\n') || null, e.sourceUrl);
  }
  if (e.query) {
    const q = e.query;
    const target = `${q.schema ? `${q.schema}.` : ''}${q.table}`;
    const numbers = [q.calls !== null ? `${Math.round(q.calls).toLocaleString('en-US')} calls an hour` : null, q.meanMs !== null ? `${q.meanMs >= 100 ? Math.round(q.meanMs) : q.meanMs.toFixed(1)} ms mean` : null, q.rowsPerScan !== null ? `${Math.round(q.rowsPerScan).toLocaleString('en-US')} rows a scan` : null].filter(Boolean).join(', ');
    add('query', `${AUTOFIX_PROBLEM_LABELS[e.problem]} on ${target}${q.columns.length ? ` (${q.columns.join(', ')})` : ''}${q.index ? `: ${q.index}` : ''}`, [e.summary || null, numbers || null, q.statement].filter(Boolean).join('\n'), e.sourceUrl);
  }
  if (e.workload) {
    const w = e.workload;
    add(
      'recommendation',
      `Rightsize ${w.kind ?? 'workload'} ${w.name ?? w.key}${w.namespace ? ` in ${w.namespace}` : ''}${w.cluster ? ` (${w.cluster})` : ''}`,
      [w.action, w.savingsMonthly !== null ? `Saves about $${Math.round(w.savingsMonthly).toLocaleString('en-US')} a month` : null, e.summary || null].filter(Boolean).join('\n'),
      e.sourceUrl,
    );
  }
  if (e.finding) {
    const f = e.finding;
    const pkg = f.package ? `${f.package}${f.version ? `@${f.version}` : ''}${f.fixedVersion ? ` → ${f.fixedVersion}` : ''}` : null;
    add('finding', `${f.severity} ${f.rule}: ${f.message}`, [pkg, f.cve, f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : null].filter(Boolean).join('\n') || null, e.sourceUrl);
  }
  if (!items.length) add('error', e.title, e.summary || null, e.sourceUrl);

  const top = primaryFrame(e);
  if (top) {
    const line = repoLine(top);
    const via = top.mappedBy === 'source_map' ? ` (mapped from ${top.file ?? 'the bundle'}:${top.line ?? '?'} through its source map)` : '';
    add('frame', `${e.error || e.test ? 'Raised at' : 'At'} ${frameLabel(top)}`, `${top.file && top.file !== top.path ? `Runtime path ${top.file}${via}` : 'In the repository'}${e.ref ? ` at ${e.ref.length >= 40 ? short(e.ref) : e.ref}` : ''}`, top.path ? (opts.fileUrl?.(top.path, line) ?? null) : null);
    const code = snippetText(top);
    if (code) add('code', `Code around ${top.path}:${line}`, code, top.path ? (opts.fileUrl?.(top.path, line) ?? null) : null);
  }
  for (const v of e.variables.slice(0, 6)) {
    const f = e.frames[v.frame];
    add('variable', `${v.name} = ${clip(v.value, 120)}`, f ? `Local variable in ${frameLabel(f)}` : null, null);
  }
  if (e.refKind === 'deployed_commit' && e.ref) add('deploy', `Deployed${e.version ? ` version ${e.version}` : ''} at commit ${short(e.ref)}`, e.service ? `The code ${e.service} runs in ${e.env ?? 'production'}` : null, null);
  for (const c of e.commits.slice(0, 4)) {
    add('commit', `${short(c.sha)} ${clip(c.message.split('\n')[0] ?? '', 100)}`, [c.author, c.at, c.files.length ? `Touched ${c.files.slice(0, 5).join(', ')}${c.files.length > 5 ? ` and ${c.files.length - 5} more` : ''}` : null].filter(Boolean).join(' · ') || null, c.url);
  }
  for (const t of e.traces.slice(0, 3)) add('trace', `Trace ${t.traceId.slice(0, 16)}`, 'A request that hit the error', opts.traceUrl?.(t.traceId) ?? t.url);
  if (e.logs.length) {
    add(
      'log',
      `${e.logs.length} log line${e.logs.length === 1 ? '' : 's'} around the problem`,
      e.logs
        .slice(0, 8)
        .map((l) => `${l.at ? `${l.at} ` : ''}${l.level ? `${l.level.toUpperCase()} ` : ''}${clip(l.message, 240)}`)
        .join('\n'),
      null,
    );
  }
  return items;
}

const cite = (e: AutofixEvidence, kind: AutofixEvidenceKind) => {
  const it = e.items.find((i) => i.kind === kind);
  return it ? ` [${it.id}]` : '';
};

const SUGGESTION: Record<AutofixProblem, (e: AutofixEvidence) => string> = {
  exception: (e) => {
    const f = primaryFrame(e);
    return `Handle the failing case where it is raised${f ? ` (${frameLabel(f)})` : ''}: validate the input or guard the value that is missing, then add a test that reproduces ${e.error ? tick(e.error.message) : 'the error'}.`;
  },
  test_failure: (e) => `Run ${e.test ? tick(e.test.name) : 'the failing test'} locally at the failing commit and compare with the last change to ${e.test?.file ?? 'the code under test'}; fix the code, or update the expectation if the behaviour change was intended.`,
  flaky_test: (e) => `Look for shared state, timing and ordering assumptions in ${e.test ? tick(e.test.name) : 'the test'} (fixed sleeps, unawaited promises, test order, the real clock or network). Quarantine it while it is fixed; retries are only a stopgap.`,
  missing_index: (e) => `Add the index in a migration: ${e.query ? tick(e.query.statement.split('\n')[0]!) : 'see the database recommendation'}.`,
  unused_index: (e) => `Drop the index in a migration after checking replicas do not use it: ${e.query ? tick(e.query.statement.split('\n')[0]!) : 'see the database recommendation'}.`,
  duplicate_index: (e) => `Drop the redundant index in a migration: ${e.query ? tick(e.query.statement.split('\n')[0]!) : 'see the database recommendation'}.`,
  slow_query: () => 'Check the plan of the slow statement with EXPLAIN (ANALYZE, BUFFERS): index what it filters or joins on, batch per-row queries, or move reports to a replica.',
  rightsizing: (e) => `Apply the recommended requests and limits${e.workload ? ` to ${e.workload.name ?? e.workload.key}` : ''} in its manifest or Helm values, then watch throttling, OOM kills and latency after the rollout.`,
  vulnerable_dependency: (e) =>
    e.finding?.package ? `Upgrade ${e.finding.package}${e.finding.fixedVersion ? ` to ${e.finding.fixedVersion} or later` : ' to a fixed version'} in its manifest and regenerate the lockfile.` : 'Upgrade the vulnerable package to a fixed version and regenerate the lockfile.',
  code_finding: (e) => `Address ${e.finding ? tick(e.finding.rule) : 'the finding'}${e.finding?.file ? ` in ${e.finding.file}${e.finding.line ? `:${e.finding.line}` : ''}` : ''} following the rule's guidance.`,
  other: () => 'Review the evidence below; no automatic fix applies to this problem.',
};

/** What happened, in one cited sentence. */
function happened(e: AutofixEvidence): string {
  if (e.error) {
    const times = e.error.count ? ` ${e.error.count.toLocaleString('en-US')} time${e.error.count === 1 ? '' : 's'}` : '';
    return `${e.service ? tick(e.service) : 'The service'} raised ${tick(`${e.error.type}: ${e.error.message}`)}${times}${cite(e, 'error')}.`;
  }
  if (e.test) {
    const t = e.test;
    return e.problem === 'flaky_test'
      ? `${tick(t.name)} passes and fails on the same code: ${t.flakes} flake${t.flakes === 1 ? '' : 's'}${t.flakeRate !== null ? ` (${(t.flakeRate * 100).toFixed(1)}% of runs)` : ''}${cite(e, 'test')}.`
      : `${tick(t.name)} fails${t.failures ? ` (${t.failures} failure${t.failures === 1 ? '' : 's'})` : ''}${t.lastError ? ` with ${tick(t.lastError.split('\n')[0]!)}` : ''}${cite(e, 'test')}.`;
  }
  if (e.query) return `${e.summary || e.title}${cite(e, 'query')}`.replace(/([^.])$/, '$1.');
  if (e.workload) return `${e.workload.action}${cite(e, 'recommendation')}`.replace(/([^.])$/, '$1.');
  if (e.finding) return `${e.finding.message}${cite(e, 'finding')}`.replace(/([^.])$/, '$1.');
  return `${e.summary || e.title}${cite(e, 'error')}`.replace(/([^.])$/, '$1.');
}

/** First sentence of a Markdown paragraph, without formatting. */
export function firstSentence(md: string, max = 220): string {
  const plain = md.replace(/`/g, '').replace(/\s*\[E\d+\]/g, '').replace(/\s+/g, ' ').trim();
  const m = /^(.+?[.!?])(?:\s|$)/.exec(plain);
  return clip(m ? m[1]! : plain, max);
}

/** The deterministic explanation: from the fixer when one applies, else from the evidence alone. */
export function explain(e: AutofixEvidence, fix: FixResult | null): AutofixRootCause {
  const lines: string[] = ['### What happened', happened(e)];
  const top = primaryFrame(e);
  const where = top ? `${tick(frameLabel(top))}${cite(e, 'frame')}` : null;
  lines.push('', '### Why');
  if (fix) {
    lines.push(`${fix.cause}${fix.at && where ? ` It happens in ${where}${cite(e, 'code') ? `, shown in${cite(e, 'code')}` : ''}.` : ''}`);
  } else if (where) {
    lines.push(`It is raised in ${where}${cite(e, 'code') ? `${cite(e, 'code')}` : ''}. No offline fixer recognized the failure, so the cause below is a suggestion to confirm.`);
  } else {
    lines.push('No offline fixer recognized the failure and no code location was found, so this is a suggestion to confirm.');
  }
  const vars = e.items.filter((i) => i.kind === 'variable');
  if (vars.length) lines.push('', `Local values at the time: ${vars.map((v) => `${tick(v.title)} [${v.id}]`).join(', ')}.`);
  const path = fix?.at?.path ?? top?.path ?? null;
  const touching = e.items.filter((i) => i.kind === 'commit' && path && e.commits.find((c) => i.title.startsWith(short(c.sha)))?.files.includes(path));
  if (touching.length) lines.push('', `${path} changed recently: ${touching.map((t) => `${tick(t.title)} [${t.id}]`).join(', ')}.`);
  const deploy = e.items.find((i) => i.kind === 'deploy');
  if (deploy) lines.push('', `The code was read at the deployed commit [${deploy.id}], so line numbers match production.`);
  const suggestion = fix ? null : SUGGESTION[e.problem](e);
  lines.push('', '### Fix', fix ? `${fix.summary}.` : (suggestion ?? ''));
  if (fix?.tests) lines.push('', '### How to verify', fix.tests);
  const summary = fix ? firstSentence(fix.cause) : firstSentence(happened(e));
  return { summary, markdown: lines.join('\n'), confidence: fix?.confidence ?? 'low', via: 'deterministic', suggestion };
}
