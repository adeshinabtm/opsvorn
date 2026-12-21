// The model path: when no offline fixer recognizes the failure, the assistant's provider (the policy's,
// else the one set for investigations) is asked for the root cause and a minimal edit. What is sent to
// an external provider is redacted when the assistant's redaction is on, the call is metered like any
// assistant call, and the answer is accepted only as exact find-and-replace edits on the files sent.

import type { Ctx } from '../engine/context';
import { getAiSettings, markProviderUsed, resolveProvider } from '../assistant/settings';
import { extractJson, modelClient, ProviderError } from '../assistant/providers';
import { redactDeep, redactText } from '../assistant/redact';
import { checkDailyLimit, costOf, recordUsage, type UsageFeature } from '../assistant/usage';
import type { AutofixConfidence, AutofixEvidence, AutofixPolicy, AutofixProviderRef, AutofixRootCause } from '../shared/autofix';
import { errorMessage } from '../lib/util';
import { firstSentence, frameLabel } from './explain';
import { primaryFrame, repoLine, type FixChange, type FixResult } from './fixers';
import { mapToRepo, safeRepoPath } from './paths';
import type { RepoReader } from './sources';

const WHOLE_FILE_LINES = 400;
const WINDOW = 80;
const MAX_FILES = 4;
const MAX_PROMPT_CHARS = 60_000;

export interface ModelOutcome {
  provider: AutofixProviderRef | null;
  /** Why the model was not asked (turned off, no provider, daily limit ...). */
  skipped: string | null;
  /** The call or its answer failed. */
  error: string | null;
  rootCause: AutofixRootCause | null;
  fix: FixResult | null;
  /** The edits the model proposed could not be applied. */
  rejected: string | null;
}

interface ModelAnswer {
  title?: unknown;
  summary?: unknown;
  rootCause?: unknown;
  confidence?: unknown;
  suggestion?: unknown;
  edits?: unknown;
}

interface SentFile {
  path: string;
  content: string;
  /** First line sent (1-based) and how many. */
  start: number;
  lines: number;
  total: number;
}

const skipped = (reason: string, provider: AutofixProviderRef | null = null): ModelOutcome => ({ provider, skipped: reason, error: null, rootCause: null, fix: null, rejected: null });

/** Files worth showing the model: where it failed, the rest of the in-app stack, the test, the finding. */
async function filesFor(e: AutofixEvidence, reader: RepoReader, policy: Pick<AutofixPolicy, 'pathMappings'>): Promise<SentFile[]> {
  const wanted: Array<{ path: string; line: number | null }> = [];
  const add = (path: string | null | undefined, line: number | null) => {
    const p = path ? safeRepoPath(path) : null;
    if (p && !wanted.some((w) => w.path === p)) wanted.push({ path: p, line });
  };
  const top = primaryFrame(e);
  if (top) add(top.path, repoLine(top));
  for (const f of e.frames) if (f.inApp && f.path) add(f.path, repoLine(f));
  const mapped = (file: string | null | undefined) => (file && reader.index ? (mapToRepo(file, reader.index, policy.pathMappings)?.path ?? file) : file);
  if (e.test?.file) add(mapped(e.test.file), null);
  if (e.finding?.file) add(mapped(e.finding.file), e.finding.line);
  const out: SentFile[] = [];
  let budget = MAX_PROMPT_CHARS;
  for (const w of wanted.slice(0, MAX_FILES * 2)) {
    if (out.length >= MAX_FILES || budget <= 0) break;
    const text = await reader.read(w.path);
    if (text === null) continue;
    const lines = text.split('\n');
    let start = 1;
    let slice = lines;
    if (lines.length > WHOLE_FILE_LINES) {
      const at = w.line ?? 1;
      start = Math.max(1, at - WINDOW);
      slice = lines.slice(start - 1, at + WINDOW);
    }
    let content = slice.join('\n');
    if (content.length > budget) content = content.slice(0, budget);
    budget -= content.length;
    out.push({ path: w.path, content, start, lines: slice.length, total: lines.length });
  }
  return out;
}

function evidenceForModel(e: AutofixEvidence) {
  return {
    problem: e.problem,
    title: e.title,
    summary: e.summary,
    service: e.service,
    env: e.env,
    version: e.version,
    repo: e.repo,
    error: e.error ? { type: e.error.type, message: e.error.message, stack: e.error.stack?.split('\n').slice(0, 30).join('\n') ?? null } : null,
    frames: e.frames.slice(0, 12).map((f) => ({ at: frameLabel(f), inApp: f.inApp })),
    variables: e.variables.slice(0, 10),
    test: e.test,
    query: e.query,
    workload: e.workload,
    finding: e.finding,
    logs: e.logs.slice(0, 10),
    commits: e.commits.slice(0, 4).map((c) => ({ sha: c.sha.slice(0, 12), message: c.message.split('\n')[0], files: c.files.slice(0, 8) })),
    evidence: e.items.map((i) => ({ id: i.id, kind: i.kind, title: i.title, detail: i.detail })),
  };
}

const SYSTEM = [
  'You are a senior software engineer fixing a production problem with the smallest safe code change.',
  'Use only the evidence and files given. Cite evidence items as [E1], [E2] ... next to the claims they support.',
  'Answer with one JSON object and nothing else:',
  '{"title": "the change in the imperative, under 70 characters (it becomes the pull request title)", "summary": "one sentence: the root cause",',
  ' "rootCause": "Markdown: what happened, why, and how to verify the fix, with citations", "confidence": "high" | "medium" | "low",',
  ' "suggestion": "what a person should do if no safe edit is possible, else null",',
  ' "edits": [{"path": "a file path exactly as given", "find": "text copied exactly from that file, whole lines, appearing once", "replace": "the new text"}]}',
  'Rules: edit only the files given; keep each edit minimal and in the file\'s style; do not reformat or rename; never add secrets, credentials or network calls;',
  'leave "edits" empty when you are not confident the change fixes the cause.',
].join('\n');

/** Applies exact, unique find-and-replace edits; any edit that does not apply rejects the whole answer. */
export function applyEdits(edits: unknown, files: Map<string, string>): { changes: FixChange[]; at: { path: string; line: number | null } | null } | { error: string } {
  if (!Array.isArray(edits) || !edits.length) return { error: 'The model proposed no edit' };
  const next = new Map<string, string>();
  let at: { path: string; line: number | null } | null = null;
  for (const [i, raw] of edits.slice(0, 20).entries()) {
    const ed = raw as { path?: unknown; find?: unknown; replace?: unknown };
    if (typeof ed?.path !== 'string' || typeof ed.find !== 'string' || typeof ed.replace !== 'string') return { error: `Edit ${i + 1} is not {path, find, replace}` };
    const path = safeRepoPath(ed.path);
    if (!path || !files.has(path)) return { error: `Edit ${i + 1} changes ${ed.path}, which was not given to the model` };
    if (!ed.find.trim()) return { error: `Edit ${i + 1} has an empty "find"` };
    const current = next.get(path) ?? files.get(path)!;
    const first = current.indexOf(ed.find);
    if (first < 0) return { error: `Edit ${i + 1}: the text to replace is not in ${path}` };
    if (current.indexOf(ed.find, first + 1) >= 0) return { error: `Edit ${i + 1}: the text to replace appears more than once in ${path}` };
    if (ed.find === ed.replace) continue;
    if (!at) at = { path, line: current.slice(0, first).split('\n').length };
    next.set(path, current.slice(0, first) + ed.replace + current.slice(first + ed.find.length));
  }
  const changes = [...next.entries()].filter(([p, after]) => after !== files.get(p)).map(([path, after]) => ({ path, before: files.get(path)!, after }));
  if (!changes.length) return { error: 'The edits change nothing' };
  return { changes, at };
}

const CONFIDENCE: readonly AutofixConfidence[] = ['high', 'medium', 'low'];
const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** Keeps citations that point at real evidence items. */
function keepCitations(md: string, e: AutofixEvidence): string {
  const ids = new Set(e.items.map((i) => i.id));
  return md.replace(/\s*\[(E\d+)\]/g, (m, id: string) => (ids.has(id) ? m : ''));
}

export async function askModel(
  ctx: Ctx,
  opts: { evidence: AutofixEvidence; reader: RepoReader; policy: AutofixPolicy; userId: string | null; via: 'web' | 'api' },
): Promise<ModelOutcome> {
  const settings = await getAiSettings(ctx);
  if (!settings.enabled) return skipped('The AI assistant is turned off.');
  let provider;
  try {
    provider = await resolveProvider(ctx, 'investigations', opts.policy.providerId, settings);
  } catch (err) {
    return skipped(`The model provider set in the autofix policy is not available (${errorMessage(err)}).`);
  }
  if (provider.kind === 'demo') return skipped('No model provider is configured; the built-in model does not write code.');
  const ref: AutofixProviderRef = { id: provider.ref.id, name: provider.ref.name, kind: provider.ref.kind, model: provider.ref.model };
  if (opts.userId) {
    try {
      await checkDailyLimit(ctx, { id: opts.userId }, settings);
    } catch (err) {
      return skipped(errorMessage(err), ref);
    }
  }

  const e = opts.evidence;
  const files = await filesFor(e, opts.reader, opts.policy);
  const full = new Map<string, string>();
  for (const f of files) {
    const t = await opts.reader.read(f.path);
    if (t !== null) full.set(f.path, t);
  }
  const redact = settings.redact && provider.external;
  const shown = redact ? redactDeep(evidenceForModel(e)) : evidenceForModel(e);
  const fileBlocks = files.map((f) => {
    const body = redact ? redactText(f.content) : f.content;
    const range = f.lines < f.total ? ` (lines ${f.start}-${f.start + f.lines - 1} of ${f.total})` : '';
    return `File: ${f.path}${range}\n\`\`\`\n${body}\n\`\`\``;
  });
  const user = `Evidence:\n${JSON.stringify(shown, null, 1)}\n\n${fileBlocks.length ? fileBlocks.join('\n\n') : 'No source files could be read; explain the cause and leave "edits" empty.'}`;

  const started = Date.now();
  let tokensIn = 0;
  let tokensOut = 0;
  let failure: string | null = null;
  let answer: ModelAnswer | null = null;
  try {
    const res = await modelClient(provider).complete({
      json: true,
      maxTokens: 4000,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: user },
      ],
    });
    tokensIn = res.tokensIn;
    tokensOut = res.tokensOut;
    answer = extractJson<ModelAnswer>(res.text);
    if (!answer) failure = 'The model did not answer with JSON';
  } catch (err) {
    failure = err instanceof ProviderError ? err.message : errorMessage(err);
  }
  await markProviderUsed(ctx, provider.ref, failure && !answer ? failure : null);
  await recordUsage(ctx, {
    userId: opts.userId,
    feature: 'autofix' as UsageFeature,
    via: opts.via,
    provider: provider.ref,
    tokensIn,
    tokensOut,
    costUsd: await costOf(ctx, provider, tokensIn, tokensOut),
    durationMs: Date.now() - started,
    ok: !failure,
  }).catch(() => undefined);
  if (!answer) return { provider: ref, skipped: null, error: failure ?? 'No answer', rootCause: null, fix: null, rejected: null };

  const summary = text(answer.summary, 400);
  const markdown = text(answer.rootCause, 8000);
  const confidence = CONFIDENCE.includes(answer.confidence as AutofixConfidence) ? (answer.confidence as AutofixConfidence) : 'low';
  const suggestion = text(answer.suggestion, 2000);
  if (!summary && !markdown) return { provider: ref, skipped: null, error: 'The model answer has no root cause', rootCause: null, fix: null, rejected: null };
  const rootCause: AutofixRootCause = {
    summary: firstSentence(summary ?? markdown!),
    markdown: keepCitations(markdown ?? summary!, e),
    confidence,
    via: 'model',
    suggestion,
  };
  const applied = Array.isArray(answer.edits) && answer.edits.length ? applyEdits(answer.edits, full) : null;
  if (!applied) return { provider: ref, skipped: null, error: null, rootCause, fix: null, rejected: null };
  if ('error' in applied) return { provider: ref, skipped: null, error: null, rootCause, fix: null, rejected: applied.error };
  const fix: FixResult = {
    fixer: 'model',
    summary: (text(answer.title, 100) ?? `Fix ${e.title}`.slice(0, 100)).replace(/\.$/, ''),
    cause: rootCause.markdown,
    confidence,
    at: applied.at,
    changes: applied.changes,
    tests: null,
    notes: [`Written by ${provider.ref.name}${provider.ref.model ? ` (${provider.ref.model})` : ''}: review it like any change from a new contributor.`],
  };
  return { provider: ref, skipped: null, error: null, rootCause, fix, rejected: null };
}
