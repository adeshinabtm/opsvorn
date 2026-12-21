// Evidence gathering: loads the problem from where it was seen (an APM error, a CI test, a database or
// rightsizing recommendation, or evidence sent by the caller), finds the repository and the commit the
// code ran at, maps stack frames to repository files and collects nearby commits, traces and logs.
// Areas this build does not include register their loaders with registerAutofixSource; until then a
// session from them needs its evidence in the request payload.

import { and, desc, eq, gte, or } from 'drizzle-orm';
import { dbmInstances, devtoolsCommits, devtoolsDeployments } from '../db/schema';
import type { Ctx } from '../engine/context';
import type {
  AutofixCommit,
  AutofixErrorInfo,
  AutofixEvidence,
  AutofixFindingInfo,
  AutofixFrame,
  AutofixPathMapping,
  AutofixPayload,
  AutofixPolicy,
  AutofixProblem,
  AutofixQueryInfo,
  AutofixSource,
  AutofixTestInfo,
  AutofixVariable,
  AutofixWorkloadInfo,
} from '../shared/autofix';
import { AUTOFIX_SOURCE_LABELS } from '../shared/autofix';
import type { DbmRecommendationKind } from '../shared/dbm';
import type { WorkloadRecommendation } from '../shared/optimization';
import { badRequest, errorMessage, HttpError, notFound } from '../lib/util';
import { getRecommendation as getDbmRecommendation } from '../telemetry/dbm/read';
import { testDetail } from '../telemetry/devtools/ci-query';
import { normalizeRepo } from '../telemetry/devtools/repo';
import { getServiceDefinition } from '../telemetry/insights/ownership';
import { searchLogs } from '../telemetry/logs/query';
import { createSymbolResolver } from '../telemetry/mobile/symbols';
import type { SymbolResolver } from '../telemetry/mobile/stack';
import { repoFiles } from '../telemetry/optimization/apply';
import type { RepoFile } from '../telemetry/optimization/patch';
import { getRecommendation as getWorkloadRecommendation, getSettings as getOptimizationSettings } from '../telemetry/optimization/store';
import { parseStack } from '../telemetry/traces/errors';
import { issueDetail } from '../telemetry/traces/issues';
import { connectionById, connectionFor, type ResolvedConnection } from './connections';
import { citeEvidence } from './explain';
import { isJsLike, mapToRepo, repoIndex, safeRepoPath, type MappedPath, type RepoIndex } from './paths';
import { repoWebUrl, type ScmClient } from './scm';

const DAY = 86_400_000;
const MAX_FRAMES = 30;
const SNIPPET_RADIUS = 8;
const SNIPPET_FRAMES = 3;
const MAX_COMMITS = 4;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const is404 = (err: unknown) => err instanceof HttpError && err.statusCode === 404;

// ---------------------------------------------------------------- loaded problem

export interface RawFrame {
  fn: string | null;
  file: string | null;
  line: number | null;
  column: number | null;
  inApp: boolean;
}

/** A problem as its source describes it, before the repository is consulted. */
export interface SourceLoad {
  problem: AutofixProblem;
  title: string;
  summary: string;
  service: string | null;
  env: string | null;
  version: string | null;
  /** Repository the source names (URL or owner/name). */
  repoHint: string | null;
  /** Commit or branch the source names (the failing CI run's commit ...). */
  refHint: string | null;
  error: AutofixErrorInfo | null;
  frames: RawFrame[];
  test: AutofixTestInfo | null;
  query: AutofixQueryInfo | null;
  workload: AutofixWorkloadInfo | null;
  finding: AutofixFindingInfo | null;
  variables: AutofixVariable[];
  traces: string[];
  logs: Array<{ at: string; level: string | null; message: string }>;
  /** Repository path the problem points at when there is no stack. */
  file: string | null;
  line: number | null;
  sourceUrl: string | null;
  workloadRec?: WorkloadRecommendation | null;
  /** Manifests to patch when the repository cannot be listed (rightsizing). */
  snapshot?: RepoFile[];
  incidentId?: string | null;
}

export interface AutofixSourceLoader {
  kind: AutofixSource;
  /** Loads the problem; null when `ref` does not exist. */
  load(ctx: Ctx, ref: string): Promise<SourceLoad | null>;
}

const loaders = new Map<AutofixSource, AutofixSourceLoader>();

/** Lets an area (error tracking, live debugger, code quality, code security ...) feed autofix sessions. */
export function registerAutofixSource(loader: AutofixSourceLoader): void {
  loaders.set(loader.kind, loader);
}

/** True when sessions can start from a reference alone (others need the evidence as payload). */
export const sourceAvailable = (s: AutofixSource) => s === 'manual' || loaders.has(s);

export function emptyLoad(): SourceLoad {
  return {
    problem: 'other',
    title: '',
    summary: '',
    service: null,
    env: null,
    version: null,
    repoHint: null,
    refHint: null,
    error: null,
    frames: [],
    test: null,
    query: null,
    workload: null,
    finding: null,
    variables: [],
    traces: [],
    logs: [],
    file: null,
    line: null,
    sourceUrl: null,
  };
}

const COLUMN_RE = /:(\d+):(\d+)\)?$/;

/** Frames of a stack trace in any of the runtimes parseStack understands. */
export function framesOf(stack: string | null | undefined): RawFrame[] {
  return parseStack(stack).map((f) => {
    const m = COLUMN_RE.exec(f.raw);
    return { fn: f.fn, file: f.file, line: f.line, column: m ? Number(m[2]) : null, inApp: f.inApp };
  });
}

function errorTypeOf(text: string | null | undefined): string | null {
  const m = /^\s*([A-Z][\w.$]*(?:Error|Exception|Fault))\b/.exec(text ?? '');
  return m ? m[1]! : null;
}

const LOG_LINE_RE =
  /^\[?(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?)\]?\s+(?:\[?(trace|debug|info|notice|warn|warning|error|err|fatal|critical|crit)\]?:?\s+)?([\s\S]*)$/i;

/** A pasted log line, with its leading timestamp and level split off when it has them. */
export function logLine(raw: string): AutofixEvidence['logs'][number] {
  const text = clip(raw.trim(), 1000);
  const m = LOG_LINE_RE.exec(text);
  const at = m ? Date.parse(m[1]!.replace(' ', 'T').replace(',', '.')) : NaN;
  if (!m || Number.isNaN(at)) return { at: '', level: null, message: text };
  return { at: new Date(at).toISOString(), level: m[2] ? m[2].toLowerCase() : null, message: m[3]! };
}

function inferProblem(l: SourceLoad): AutofixProblem {
  if (l.finding) {
    if (l.finding.package) return 'vulnerable_dependency';
    return 'code_finding';
  }
  if (l.test) return l.test.flakes > 0 ? 'flaky_test' : 'test_failure';
  if (l.query) return 'slow_query';
  if (l.error || l.frames.length) return 'exception';
  return 'other';
}

function defaultTitle(l: SourceLoad, source: AutofixSource): string {
  if (l.error) return clip(`${l.error.type}: ${l.error.message}`, 200);
  if (l.test) return clip(`${l.problem === 'flaky_test' ? 'Flaky' : 'Failing'} test: ${l.test.name}`, 200);
  if (l.finding) return clip(`${l.finding.rule}: ${l.finding.message}`, 200);
  return `${AUTOFIX_SOURCE_LABELS[source]} problem`;
}

/** Merges evidence sent by the caller over what the source loaded (the caller's values win). */
export function applyPayload(base: SourceLoad | null, p: AutofixPayload | null | undefined, source: AutofixSource): SourceLoad {
  const l: SourceLoad = base ? { ...base } : emptyLoad();
  if (p) {
    if (p.title?.trim()) l.title = clip(p.title.trim(), 200);
    if (p.service?.trim()) l.service = p.service.trim();
    if (p.env?.trim()) l.env = p.env.trim();
    if (p.version?.trim()) l.version = p.version.trim();
    if (p.errorType || p.message || p.stack) {
      const firstLine = p.stack?.split('\n')[0]?.trim() ?? '';
      l.error = {
        type: p.errorType?.trim() || errorTypeOf(p.message) || errorTypeOf(firstLine) || l.error?.type || 'Error',
        message: p.message?.trim() || firstLine.replace(/^[\w.$]+:\s*/, '') || l.error?.message || '',
        stack: p.stack ?? l.error?.stack ?? null,
        count: l.error?.count ?? null,
        firstSeen: l.error?.firstSeen ?? null,
        lastSeen: l.error?.lastSeen ?? null,
      };
    }
    if (p.stack) l.frames = framesOf(p.stack);
    if (p.logs?.length) l.logs = p.logs.slice(0, 50).map((m) => logLine(String(m)));
    if (p.variables?.length) l.variables = p.variables.slice(0, 20).map((v) => ({ frame: Math.max(0, Math.trunc(v.frame ?? 0)), name: clip(v.name, 120), value: clip(String(v.value), 500) }));
    if (p.test?.name) {
      const prev = l.test;
      l.test = {
        suite: p.test.suite ?? prev?.suite ?? null,
        name: p.test.name,
        file: p.test.file ?? prev?.file ?? null,
        failures: prev?.failures ?? 1,
        flakes: p.test.flaky ? Math.max(1, prev?.flakes ?? 0) : (prev?.flakes ?? 0),
        flakeRate: prev?.flakeRate ?? null,
        lastError: p.test.error ?? prev?.lastError ?? null,
        quarantined: prev?.quarantined ?? false,
        testId: prev?.testId ?? null,
      };
      if (!l.frames.length && p.test.error) l.frames = framesOf(p.test.error);
    }
    if (p.finding?.rule) {
      const f = p.finding;
      l.finding = {
        rule: f.rule,
        severity: f.severity ?? l.finding?.severity ?? 'medium',
        message: f.message ?? l.finding?.message ?? f.rule,
        file: f.file ?? l.finding?.file ?? null,
        line: f.line ?? l.finding?.line ?? null,
        package: f.package ?? l.finding?.package ?? null,
        version: f.version ?? l.finding?.version ?? null,
        fixedVersion: f.fixedVersion ?? l.finding?.fixedVersion ?? null,
        ecosystem: f.ecosystem ?? l.finding?.ecosystem ?? null,
        cve: f.cve ?? l.finding?.cve ?? null,
      };
    }
    if (p.file?.trim()) {
      l.file = p.file.trim();
      l.line = p.line ?? null;
    }
  }
  if (!base) l.problem = inferProblem(l);
  const file = l.file ?? l.finding?.file ?? null;
  const line = l.line ?? l.finding?.line ?? null;
  if (file && !l.frames.length) l.frames = [{ fn: null, file, line, column: null, inApp: true }];
  if (!l.title) l.title = defaultTitle(l, source);
  if (!l.summary) l.summary = l.error?.message ?? l.test?.lastError?.split('\n')[0] ?? l.finding?.message ?? '';
  return l;
}

/** The problem behind a session: its source's record, with the caller's payload over it. */
export async function loadSource(ctx: Ctx, input: { source: AutofixSource; sourceRef: string; payload?: AutofixPayload | null }): Promise<SourceLoad> {
  const label = AUTOFIX_SOURCE_LABELS[input.source];
  const payload = input.payload ?? null;
  if (input.source === 'manual') {
    if (!payload) throw badRequest('A manual session needs its evidence in "payload"');
    return applyPayload(null, payload, input.source);
  }
  const loader = loaders.get(input.source);
  let base: SourceLoad | null = null;
  if (loader && input.sourceRef) {
    base = await loader.load(ctx, input.sourceRef);
    if (!base && !payload) throw notFound(label);
  } else if (!payload) {
    throw badRequest(loader ? `"sourceRef" is required for ${label}` : `${label} is not available in this build: send the evidence in "payload"`);
  }
  return applyPayload(base, payload, input.source);
}

// ---------------------------------------------------------------- built-in sources

async function traceLogs(ctx: Ctx, traceIds: string[], at: number): Promise<SourceLoad['logs']> {
  const out: SourceLoad['logs'] = [];
  for (const id of traceIds.slice(0, 2)) {
    if (!/^[\w-]{8,64}$/.test(id)) continue;
    try {
      const res = await searchLogs(ctx, { query: `trace_id:${id}`, from: at - DAY, to: Math.min(Date.now(), at + DAY), limit: 20, sort: 'asc' });
      for (const l of res.logs) out.push({ at: l.timestamp, level: l.status, message: clip(l.message, 1000) });
    } catch {
      // Logs are supporting evidence only.
    }
    if (out.length >= 20) break;
  }
  return out.slice(0, 20);
}

registerAutofixSource({
  kind: 'apm_error',
  async load(ctx, id) {
    if (!UUID_RE.test(id)) return null;
    const now = Date.now();
    const d = await issueDetail(ctx, id, { from: now - 30 * DAY, to: now });
    if (!d) return null;
    const s = d.sample ?? {};
    const type = d.errorType ?? s.type ?? 'Error';
    const message = d.message ?? s.message ?? '';
    const stack = s.stack ?? null;
    const frames: RawFrame[] = d.frames.length
      ? d.frames.map((f) => {
          const m = COLUMN_RE.exec(f.raw);
          return { fn: f.fn, file: f.file, line: f.line, column: m ? Number(m[2]) : null, inApp: f.inApp };
        })
      : framesOf(stack);
    const traces = [...new Set([d.lastTraceId, s.traceId, ...d.traces.map((t) => t.traceId)].filter((t): t is string => !!t))].slice(0, 3);
    const attrs = s.attributes ?? {};
    const service = d.service ?? s.service ?? null;
    return {
      ...emptyLoad(),
      problem: 'exception',
      title: clip(`${type}: ${message}`, 200),
      summary: `${d.count.toLocaleString('en-US')} occurrence${d.count === 1 ? '' : 's'}${service ? ` in ${service}` : ''} since ${iso(d.firstSeen)?.slice(0, 10) ?? 'recently'}.`,
      service,
      env: d.env ?? s.env ?? null,
      version: s.version ?? null,
      repoHint: str(attrs['git.repository_url']),
      refHint: str(attrs['git.commit.sha']),
      error: { type, message, stack, count: d.count, firstSeen: iso(d.firstSeen), lastSeen: iso(d.lastSeen) },
      frames,
      traces,
      logs: await traceLogs(ctx, traces, d.lastSeen || now),
      sourceUrl: `/apm/errors/${id}`,
    };
  },
});

registerAutofixSource({
  kind: 'ci_test',
  async load(ctx, id) {
    if (!UUID_RE.test(id)) return null;
    let detail;
    try {
      detail = await testDetail(ctx, id);
    } catch (err) {
      if (is404(err)) return null;
      throw err;
    }
    const t = detail.test;
    const failing = detail.history.find((r) => r.status === 'failed') ?? null;
    const flaky = t.flakes > 0;
    const lastError = failing?.error ?? null;
    return {
      ...emptyLoad(),
      problem: flaky ? 'flaky_test' : 'test_failure',
      title: clip(`${flaky ? 'Flaky' : 'Failing'} test: ${t.suite ? `${t.suite} › ` : ''}${t.name}`, 200),
      summary: flaky
        ? `${t.name} flaked ${t.flakes} time${t.flakes === 1 ? '' : 's'} in ${t.runs} run${t.runs === 1 ? '' : 's'}.`
        : `${t.name} failed ${t.failures} time${t.failures === 1 ? '' : 's'} in ${t.runs} run${t.runs === 1 ? '' : 's'}.`,
      service: t.service,
      repoHint: t.repo || null,
      refHint: failing?.sha ?? null,
      test: {
        suite: t.suite || null,
        name: t.name,
        file: t.file,
        failures: t.failures,
        flakes: t.flakes,
        flakeRate: t.runs ? t.flakeRate : null,
        lastError,
        quarantined: t.quarantined,
        testId: t.id,
      },
      frames: framesOf(lastError),
      sourceUrl: `/ci?tab=tests&test=${t.id}`,
    };
  },
});

const DBM_PROBLEM: Partial<Record<DbmRecommendationKind, AutofixProblem>> = {
  missing_index: 'missing_index',
  seq_scan: 'slow_query',
  unused_index: 'unused_index',
  duplicate_index: 'duplicate_index',
};

registerAutofixSource({
  kind: 'dbm',
  async load(ctx, id) {
    if (!UUID_RE.test(id)) return null;
    const r = await getDbmRecommendation(ctx, id);
    if (!r) return null;
    const [inst] = await ctx.db.select({ env: dbmInstances.env, tags: dbmInstances.tags }).from(dbmInstances).where(eq(dbmInstances.id, r.instanceId));
    const tags = inst?.tags ?? {};
    const d = r.details ?? {};
    const target = r.target.split('.');
    return {
      ...emptyLoad(),
      problem: DBM_PROBLEM[r.kind] ?? 'other',
      title: r.title,
      summary: r.why,
      service: str(tags.service) ?? str(tags.app),
      env: inst?.env ?? str(tags.env),
      repoHint: str(tags.repo) ?? str(tags['git.repository_url']),
      query: {
        database: str(d.database),
        schema: str(d.schema) ?? (target.length > 1 ? target[0]! : null),
        table: str(d.table) ?? target[target.length - 1]!,
        columns: strs(d.columns),
        index: str(d.index),
        statement: r.fix,
        meanMs: num(d.meanMs),
        calls: num(d.calls),
        rowsPerScan: num(d.rowsPerScan),
      },
      sourceUrl: '/databases/recommendations',
    };
  },
});

const ACTION_TEXT: Record<string, (name: string) => string> = {
  downsize: (n) => `Lower the CPU and memory requests of ${n} to what it uses`,
  upsize: (n) => `Raise the CPU and memory requests of ${n}: it is throttled or close to its limits`,
  resize: (n) => `Resize the CPU and memory requests of ${n} to match its usage`,
  idle: (n) => `Scale down ${n}: it has been idle`,
};

registerAutofixSource({
  kind: 'optimization',
  async load(ctx, id) {
    if (!UUID_RE.test(id)) return null;
    let rec: WorkloadRecommendation;
    try {
      rec = await getWorkloadRecommendation(ctx, id);
    } catch (err) {
      if (is404(err)) return null;
      throw err;
    }
    const settings = await getOptimizationSettings(ctx).catch(() => null);
    const snap = await repoFiles(ctx).catch(() => ({ files: [] as RepoFile[], snapshot: null }));
    const name = `${rec.kind} ${rec.namespace}/${rec.name}`;
    return {
      ...emptyLoad(),
      problem: 'rightsizing',
      title: clip(`Rightsize ${name}`, 200),
      summary: rec.summary,
      service: rec.service,
      repoHint: str(settings?.pullRequest.repo),
      workload: {
        recommendationId: rec.id,
        key: rec.key,
        cluster: rec.cluster,
        namespace: rec.namespace,
        kind: rec.kind,
        name: rec.name,
        action: (ACTION_TEXT[rec.action] ?? ACTION_TEXT.resize!)(name),
        savingsMonthly: Number.isFinite(rec.cost.savings) ? rec.cost.savings : null,
      },
      workloadRec: rec,
      snapshot: snap.files,
      sourceUrl: `/optimization/workloads/${rec.id}`,
    };
  },
});

// ---------------------------------------------------------------- repository and commit

export interface RepoTarget {
  /** owner/name or group/project, lowercase. */
  repo: string;
  /** Web host when known (null for a bare owner/name). */
  host: string | null;
  webUrl: string | null;
}

/** A repository from a URL, a host/path or a bare owner/name (whose host is unknown). */
export function repoTarget(raw: string | null | undefined): RepoTarget | null {
  const v = (raw ?? '').trim().replace(/\/+$/, '');
  if (!v) return null;
  if (!v.includes('://') && !v.includes('@') && /^[\w.-]+(?:\/[\w.-]+)+$/.test(v)) {
    const parts = v.replace(/\.git$/i, '').split('/');
    if (parts.length >= 3 && parts[0]!.includes('.')) {
      const n = normalizeRepo(`https://${v}`);
      return n ? { repo: n.repo, host: n.host, webUrl: n.url } : null;
    }
    return { repo: parts.join('/').toLowerCase(), host: null, webUrl: null };
  }
  const n = normalizeRepo(v);
  return n ? { repo: n.repo, host: n.host, webUrl: n.url } : null;
}

interface DeployRow {
  sha: string | null;
  version: string | null;
  env: string;
  status: string;
  repo: string | null;
  repoUrl: string | null;
}

async function recentDeploys(ctx: Ctx, service: string, env: string | null): Promise<DeployRow[]> {
  return ctx.db
    .select({ sha: devtoolsDeployments.sha, version: devtoolsDeployments.version, env: devtoolsDeployments.env, status: devtoolsDeployments.status, repo: devtoolsDeployments.repo, repoUrl: devtoolsDeployments.repoUrl })
    .from(devtoolsDeployments)
    .where(and(eq(devtoolsDeployments.service, service), env ? eq(devtoolsDeployments.env, env) : undefined))
    .orderBy(desc(devtoolsDeployments.startedAt))
    .limit(25);
}

const deployRepo = (d: DeployRow) => repoTarget(d.repoUrl ?? d.repo);

/** The deployment whose code was running: the error's version first, successful rollouts before others. */
function pickDeploy(rows: DeployRow[], version: string | null, repo: string | null): DeployRow | null {
  const usable = rows.filter((d) => d.sha && (!repo || !deployRepo(d) || deployRepo(d)!.repo === repo));
  const ok = (d: DeployRow) => d.status === 'success';
  return (
    (version ? (usable.find((d) => d.version === version && ok(d)) ?? usable.find((d) => d.version === version)) : null) ??
    usable.find(ok) ??
    usable[0] ??
    null
  );
}

// ---------------------------------------------------------------- reading code

export interface RepoReader {
  /** Where files come from. */
  kind: 'scm' | 'payload' | 'snapshot' | 'none';
  index: RepoIndex | null;
  read(path: string): Promise<string | null>;
}

/**
 * Reads the repository at the base commit through the connection, falling back to files sent with the
 * request, then to the rightsizing snapshot.
 */
export async function readerFor(
  o: { client: ScmClient | null; repo: string | null; sha: string | null; files?: Array<{ path: string; content: string }> | null; snapshot?: RepoFile[] | null },
  notes: string[],
): Promise<RepoReader> {
  const local = new Map<string, string>();
  for (const f of o.files ?? []) {
    const p = safeRepoPath(f.path);
    if (p && typeof f.content === 'string') local.set(p, f.content);
  }
  if (o.client && o.repo && o.sha) {
    const client = o.client;
    const repo = o.repo;
    const sha = o.sha;
    try {
      const tree = await client.tree(repo, sha);
      const index = repoIndex([...new Set([...tree.paths, ...local.keys()])], tree.truncated);
      if (tree.truncated) notes.push(`${repo} has more files than the listing returns; paths outside it were matched by name only.`);
      const cache = new Map<string, Promise<string | null>>();
      return {
        kind: 'scm',
        index,
        read(path) {
          const p = safeRepoPath(path);
          if (!p) return Promise.resolve(null);
          let v = cache.get(p);
          if (!v) {
            const remote = tree.paths.includes(p) || tree.truncated ? client.readFile(repo, p, sha).catch(() => null) : Promise.resolve(null);
            v = remote.then((c) => c ?? local.get(p) ?? null);
            cache.set(p, v);
          }
          return v;
        },
      };
    } catch (err) {
      notes.push(`Could not list ${repo} at ${sha.slice(0, 12)}: ${errorMessage(err)}`);
    }
  }
  if (local.size) {
    return { kind: 'payload', index: repoIndex([...local.keys()]), read: async (path) => local.get(safeRepoPath(path) ?? '') ?? null };
  }
  const snap = new Map((o.snapshot ?? []).map((f) => [f.path, f.content]));
  if (snap.size) return { kind: 'snapshot', index: repoIndex([...snap.keys()]), read: async (path) => snap.get(path) ?? null };
  return { kind: 'none', index: null, read: async () => null };
}

// ---------------------------------------------------------------- frames and commits

async function mapFrames(ctx: Ctx, load: SourceLoad, version: string | null, index: RepoIndex | null, mappings: AutofixPathMapping[], reader: RepoReader): Promise<AutofixFrame[]> {
  let resolver: SymbolResolver | null = null;
  const out: AutofixFrame[] = [];
  for (const f of load.frames.slice(0, MAX_FRAMES)) {
    let original: AutofixFrame['original'] = null;
    let mapped: MappedPath | null = null;
    const bare = f.file?.replace(/[?#].*$/, '') ?? '';
    if (f.file && f.line && f.column && isJsLike(bare)) {
      try {
        resolver ??= createSymbolResolver(ctx, { service: load.service, version });
        const map = await resolver.sourcemap({ file: f.file });
        const pos = map?.lookup(f.line, f.column, false) ?? null;
        if (pos?.source) {
          original = { file: pos.source, line: pos.line, column: pos.column };
          const m = index ? mapToRepo(pos.source, index, mappings) : null;
          if (m) mapped = { path: m.path, mappedBy: 'source_map' };
        }
      } catch {
        // A missing or broken source map leaves the frame as reported.
      }
    }
    if (!mapped && index) mapped = mapToRepo(f.file, index, mappings);
    out.push({ fn: f.fn, file: f.file, line: f.line, column: f.column, inApp: f.inApp, path: mapped?.path ?? null, mappedBy: mapped?.mappedBy ?? null, original, snippet: null });
  }
  let n = 0;
  for (const fr of out) {
    if (n >= SNIPPET_FRAMES) break;
    const line = fr.original?.line ?? fr.line;
    if (!fr.inApp || !fr.path || !line) continue;
    n++;
    const text = await reader.read(fr.path);
    if (text === null) continue;
    const lines = text.split(/\r?\n/);
    if (line > lines.length) continue;
    const start = Math.max(1, line - SNIPPET_RADIUS);
    fr.snippet = { start, lines: lines.slice(start - 1, Math.min(lines.length, line + SNIPPET_RADIUS)) };
  }
  return out;
}

/** Recent commits that touched the failing code: from the devtools history, else from the provider. */
async function recentCommits(ctx: Ctx, repo: string | null, paths: string[], client: ScmClient | null, ref: string | null, notes: string[]): Promise<AutofixCommit[]> {
  if (!repo || !paths.length) return [];
  const since = new Date(Date.now() - 30 * DAY);
  const known = await ctx.db
    .select({ sha: devtoolsCommits.sha, message: devtoolsCommits.message, author: devtoolsCommits.author, at: devtoolsCommits.committedAt, url: devtoolsCommits.url, files: devtoolsCommits.files })
    .from(devtoolsCommits)
    .where(and(eq(devtoolsCommits.repo, repo), or(gte(devtoolsCommits.committedAt, since), gte(devtoolsCommits.pushedAt, since))))
    .orderBy(desc(devtoolsCommits.committedAt))
    .limit(300);
  const wanted = new Set(paths);
  const touching = known
    .filter((c) => (c.files ?? []).some((f) => wanted.has(f)))
    .sort((a, b) => Number((b.files ?? []).includes(paths[0]!)) - Number((a.files ?? []).includes(paths[0]!)))
    .slice(0, MAX_COMMITS)
    .map((c) => ({ sha: c.sha, message: c.message, author: c.author, at: c.at?.toISOString() ?? null, url: c.url, files: c.files ?? [] }));
  if (touching.length || !client) return touching;
  try {
    const list = await client.commits(repo, { ref: ref ?? undefined, path: paths[0]!, since: since.toISOString(), limit: MAX_COMMITS });
    return list.slice(0, MAX_COMMITS).map((c) => ({ sha: c.sha, message: c.message, author: c.author, at: c.at, url: c.url, files: [paths[0]!] }));
  } catch (err) {
    notes.push(`Could not list recent commits: ${errorMessage(err)}`);
    return [];
  }
}

// ---------------------------------------------------------------- gathering

export interface GatherInput {
  source: AutofixSource;
  sourceRef: string;
  repo?: string | null;
  ref?: string | null;
  incidentId?: string | null;
  payload?: AutofixPayload | null;
}

/** What later steps work with: the repository, how to reach and read it, and source-specific inputs. */
export interface WorkContext {
  target: RepoTarget | null;
  connection: ResolvedConnection | null;
  /** Commit the code was read at (a sha when the provider resolved it). */
  baseSha: string | null;
  /** Branch pull requests target. */
  baseBranch: string | null;
  reader: RepoReader;
  workload: WorkloadRecommendation | null;
  snapshot: RepoFile[];
}

export interface Gathered extends WorkContext {
  evidence: AutofixEvidence;
  incidentId: string | null;
  notes: string[];
}

/** Repository from the request, then the source, then the service catalog, then the service's deployments. */
async function resolveTarget(ctx: Ctx, input: GatherInput, load: SourceLoad, deploys: DeployRow[]): Promise<RepoTarget | null> {
  const given = repoTarget(input.repo);
  if (input.repo && !given) throw badRequest(`"${input.repo}" is not a repository URL or owner/name`);
  if (given) return given;
  const hinted = repoTarget(load.repoHint);
  if (hinted) return hinted;
  if (load.service) {
    const def = await getServiceDefinition(ctx, load.service).catch(() => null);
    const fromCatalog = repoTarget(def?.repoUrl);
    if (fromCatalog) return fromCatalog;
  }
  for (const d of deploys) {
    const t = deployRepo(d);
    if (t) return t;
  }
  return null;
}

export async function gatherEvidence(ctx: Ctx, input: GatherInput, policy: AutofixPolicy): Promise<Gathered> {
  const notes: string[] = [];
  const load = await loadSource(ctx, { source: input.source, sourceRef: input.sourceRef, payload: input.payload });
  const deploys = load.service ? await recentDeploys(ctx, load.service, load.env) : [];
  const target = await resolveTarget(ctx, input, load, deploys);
  if (!target) notes.push('No repository is linked to this problem: set the repository on the service definition or pass "repo".');
  const connection = target ? await connectionFor(ctx, target.repo, target.host) : null;
  if (target && !connection) notes.push(`No source control connection serves ${target.repo}.`);
  else if (connection && !connection.client) notes.push(`The ${connection.connection.name} connection has no token.`);
  const client = connection?.client ?? null;

  let webUrl = target?.webUrl ?? (connection && target ? repoWebUrl(connection.connection.provider, connection.connection.apiUrl, target.repo) : null);
  let baseBranch = connection?.connection.defaultBranch ?? null;
  if (client && target) {
    try {
      const info = await client.repoInfo(target.repo);
      baseBranch = connection!.connection.defaultBranch || info.defaultBranch;
      webUrl = info.webUrl || webUrl;
    } catch (err) {
      notes.push(`Could not read ${target.repo}: ${errorMessage(err)}`);
    }
  }

  // The code that was running: the requested ref, the failing CI commit, the deployed commit, the source's hint, the default branch.
  const deploy = pickDeploy(deploys, load.version, target?.repo ?? null);
  let ref: string | null = null;
  let refKind: AutofixEvidence['refKind'] = null;
  if (input.ref?.trim()) [ref, refKind] = [input.ref.trim(), 'given'];
  else if (input.source === 'ci_test' && load.refHint) [ref, refKind] = [load.refHint, 'given'];
  else if (deploy?.sha) [ref, refKind] = [deploy.sha, 'deployed_commit'];
  else if (load.refHint) [ref, refKind] = [load.refHint, 'given'];
  else if (baseBranch) [ref, refKind] = [baseBranch, 'default_branch'];
  let baseSha: string | null = null;
  if (client && target && ref) {
    try {
      baseSha = await client.resolveRef(target.repo, ref);
    } catch (err) {
      if (baseBranch && ref !== baseBranch) {
        notes.push(`${ref.length >= 40 ? ref.slice(0, 12) : ref} is not in ${target.repo} (${errorMessage(err)}); read the default branch instead.`);
        [ref, refKind] = [baseBranch, 'default_branch'];
        baseSha = await client.resolveRef(target.repo, baseBranch).catch(() => null);
      } else notes.push(`Could not resolve ${ref}: ${errorMessage(err)}`);
    }
  }

  const reader = await readerFor({ client, repo: target?.repo ?? null, sha: baseSha, files: input.payload?.files, snapshot: load.snapshot }, notes);
  // Without a version on the problem, the source maps of the deployed release apply.
  const frames = await mapFrames(ctx, load, load.version ?? deploy?.version ?? null, reader.index, policy.pathMappings, reader);
  const top = frames.find((f) => f.inApp && f.path) ?? frames.find((f) => f.path) ?? null;
  const testPath = load.test?.file && reader.index ? (mapToRepo(load.test.file, reader.index, policy.pathMappings)?.path ?? null) : null;
  const paths = [...new Set([top?.path, testPath, ...frames.filter((f) => f.inApp && f.path).map((f) => f.path)].filter((p): p is string => !!p))].slice(0, 6);
  const commits = await recentCommits(ctx, target?.repo ?? null, paths, client, baseSha, notes);

  const evidence: AutofixEvidence = {
    problem: load.problem,
    title: load.title,
    summary: load.summary,
    service: load.service,
    env: load.env ?? deploy?.env ?? null,
    version: load.version ?? (refKind === 'deployed_commit' ? (deploy?.version ?? null) : null),
    repo: target?.repo ?? null,
    ref: baseSha ?? ref,
    refKind,
    error: load.error,
    frames,
    variables: load.variables.filter((v) => v.frame < frames.length || !frames.length),
    test: load.test,
    query: load.query,
    workload: load.workload,
    finding: load.finding,
    commits,
    traces: load.traces.map((id) => ({ traceId: id, url: `/apm/traces/${id}` })),
    logs: load.logs,
    items: [],
    sourceUrl: load.sourceUrl,
  };
  const at = baseSha ?? ref;
  evidence.items = citeEvidence(evidence, {
    fileUrl: (path, line) => (client && webUrl && at ? client.fileUrl(webUrl, at, path, line) : null),
    traceUrl: (id) => `/apm/traces/${id}`,
  });
  return {
    evidence,
    target: target ? { ...target, webUrl } : null,
    connection,
    baseSha: baseSha ?? null,
    baseBranch,
    reader,
    workload: load.workloadRec ?? null,
    snapshot: load.snapshot ?? [],
    incidentId: input.incidentId ?? load.incidentId ?? null,
    notes,
  };
}

/** Rebuilds the work context of a stored session (for a retry of a later step). */
export async function restoreContext(
  ctx: Ctx,
  s: { source: AutofixSource; sourceRef: string; repo: string | null; baseRef: string | null; connectionId: string | null; payload: AutofixPayload | null },
  notes: string[],
): Promise<WorkContext> {
  let connection: ResolvedConnection | null = null;
  if (s.connectionId) connection = await connectionById(ctx, s.connectionId).catch(() => null);
  if (!connection && s.repo) connection = await connectionFor(ctx, s.repo, null);
  const client = connection?.client ?? null;
  let workload: WorkloadRecommendation | null = null;
  let snapshot: RepoFile[] = [];
  if (s.source === 'optimization' && UUID_RE.test(s.sourceRef)) {
    workload = await getWorkloadRecommendation(ctx, s.sourceRef).catch(() => null);
    snapshot = (await repoFiles(ctx).catch(() => ({ files: [] as RepoFile[] }))).files;
  }
  const reader = await readerFor({ client, repo: s.repo, sha: s.baseRef, files: s.payload?.files, snapshot }, notes);
  return {
    target: s.repo ? { repo: s.repo, host: null, webUrl: connection ? repoWebUrl(connection.connection.provider, connection.connection.apiUrl, s.repo) : null } : null,
    connection,
    baseSha: s.baseRef,
    baseBranch: connection?.connection.defaultBranch ?? null,
    reader,
    workload,
    snapshot,
  };
}
