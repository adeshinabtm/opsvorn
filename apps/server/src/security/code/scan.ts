// Scan orchestration. Uploads are parsed and validated when they are submitted, then analyzed one
// at a time per server by an in-memory FIFO queue: uploaded source never touches disk or the
// database. A job runs the analysis, the findings lifecycle, runtime context, the gate and alerting.
import { realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, resolve, sep } from 'node:path';
import { and, desc, eq, inArray, isNotNull, lt, notInArray, or } from 'drizzle-orm';
import { codesecScans } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, errorMessage, forbidden, HttpError } from '../../lib/util';
import type { CodeLanguage, CodeScanStats, CodeScanSubmitResult, FindingKind, GateResult } from '../../shared/codesec';
import { resolveFindingAlerts, runFindingAlerts } from './alerting';
import { analyzeFiles, type AnalyzedFinding } from './analyze';
import { refreshRepoContext } from './context';
import type { IntakeResult } from './files';
import { evaluateGate, gateForCommit, gateForScans } from './gate';
import { applyScanResults, type ApplyInput } from './lifecycle';
import { importSarif, type SarifImportResult } from './sarif';
import { getCodeSecSettings, scanConfig, type ScanConfig } from './settings';
import { ensureRepo, getRepoRow, getScanRow, toScanSummary } from './store';
import { clip } from './text';

const S = codesecScans;

export const SCAN_SOURCES = ['api', 'cli', 'ci', 'upload', 'demo', 'local'] as const;
export type ScanSource = (typeof SCAN_SOURCES)[number];

/** Where a scan's code comes from (repository, branch, commit and pull request). */
export interface ScanRequest {
  repo: string;
  url?: string | null;
  branch?: string | null;
  defaultBranch?: string | null;
  commit?: string | null;
  baseBranch?: string | null;
  baseCommit?: string | null;
  pr?: number | null;
  prTitle?: string | null;
  source?: ScanSource;
}

export type ScanInput =
  | { kind: 'files'; intake: IntakeResult; history?: string | null; secrets?: boolean; sast?: boolean }
  | { kind: 'sarif'; doc: unknown };

export interface SubmitOptions {
  userId?: string | null;
  /** Wait for the scans and return the gate of the commit (or of the scans without a commit). */
  wait?: boolean;
  waitMs?: number;
}

export const QUEUE_LIMITS = { jobs: 20, bytes: 200_000_000 };
/** Analysis budget per scan; files beyond it are skipped and the scan resolves nothing outside what it read. */
export const SCAN_BUDGET_MS = 120_000;
export const WAIT_MS = 150_000;
/** A queued scan this old was lost (its server stopped); running scans are lost far sooner. */
const QUEUED_STALE_MS = 60 * 60_000;
const RUNNING_STALE_MS = 15 * 60_000;
/** Scans older than this are deleted, except the latest completed scan of each branch and tool. */
export const SCAN_RETENTION_MS = 180 * 86_400_000;
const INTERRUPTED = 'Interrupted: the server stopped before the scan finished';

// ---------------------------------------------------------------- queue

interface Job {
  scanIds: string[];
  bytes: number;
  run: (signal: AbortSignal) => Promise<void>;
  done: Promise<void>;
  resolve: () => void;
}

class ScanQueue {
  private readonly pending: Job[] = [];
  private active: Job | null = null;
  private bytes = 0;
  private closed = false;
  private readonly abort = new AbortController();

  constructor(private readonly ctx: Ctx) {}

  /** Throws 429 when a job of this size would not fit; checked before scan rows are created. */
  assertCapacity(bytes: number): void {
    if (this.closed) throw new HttpError(503, 'Code scanning is stopping');
    if (this.pending.length >= QUEUE_LIMITS.jobs || this.bytes + bytes > QUEUE_LIMITS.bytes) {
      throw new HttpError(429, 'Too many code scans are waiting; retry in a minute');
    }
  }

  push(scanIds: string[], bytes: number, run: Job['run']): Promise<void> {
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    this.pending.push({ scanIds, bytes, run, done, resolve: resolveDone });
    this.bytes += bytes;
    void this.pump();
    return done;
  }

  has(scanId: string): boolean {
    return this.active?.scanIds.includes(scanId) === true || this.pending.some((j) => j.scanIds.includes(scanId));
  }

  get size(): number {
    return this.pending.length + (this.active ? 1 : 0);
  }

  async idle(): Promise<void> {
    for (;;) {
      const next = this.active ?? this.pending[0];
      if (!next) return;
      await next.done;
    }
  }

  /** Drops waiting jobs (returning their scan ids) and gives the running one a moment to stop. */
  async close(graceMs = 10_000): Promise<string[]> {
    this.closed = true;
    const dropped = this.pending.splice(0);
    for (const j of dropped) {
      this.bytes -= j.bytes;
      j.resolve();
    }
    this.abort.abort();
    const active = this.active;
    if (active) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([active.done, new Promise<void>((r) => (timer = setTimeout(r, graceMs)))]);
      clearTimeout(timer);
    }
    return dropped.flatMap((j) => j.scanIds);
  }

  private async pump(): Promise<void> {
    if (this.active || this.closed) return;
    const job = this.pending.shift();
    if (!job) return;
    this.active = job;
    try {
      await job.run(this.abort.signal);
    } catch (err) {
      this.ctx.log.error(`codesec: scan job failed: ${errorMessage(err)}`);
    } finally {
      this.bytes -= job.bytes;
      this.active = null;
      job.resolve();
    }
    void this.pump();
  }
}

const queues = new WeakMap<Ctx, ScanQueue>();

function queueOf(ctx: Ctx): ScanQueue {
  let q = queues.get(ctx);
  if (!q) {
    q = new ScanQueue(ctx);
    queues.set(ctx, q);
  }
  return q;
}

/** Resolves once no scan is queued or running on this server (tests and the demo). */
export function drainScans(ctx: Ctx): Promise<void> {
  return queues.get(ctx)?.idle() ?? Promise.resolve();
}

export function queuedScans(ctx: Ctx): number {
  return queues.get(ctx)?.size ?? 0;
}

/** Stops the queue on shutdown; scans that never ran are marked failed. */
export async function stopScans(ctx: Ctx): Promise<void> {
  const q = queues.get(ctx);
  if (!q) return;
  queues.delete(ctx);
  const dropped = await q.close();
  if (!dropped.length) return;
  await ctx.db
    .update(S)
    .set({ status: 'failed', error: INTERRUPTED, finishedAt: new Date() })
    .where(and(inArray(S.id, dropped), eq(S.status, 'queued')))
    .catch((err) => ctx.log.warn(`codesec: marking interrupted scans failed: ${errorMessage(err)}`));
}

// ---------------------------------------------------------------- submission

const COMMIT_RE = /^[0-9a-f]{4,64}$/i;

function cleanRef(v: string | null | undefined, what: string): string | null {
  const s = (v ?? '').trim().replace(/^refs\/heads\//, '');
  if (!s) return null;
  if (s.length > 255 || /[\u0000-\u001f\u007f]/.test(s)) throw badRequest(`Invalid ${what}`);
  return s;
}

function cleanCommit(v: string | null | undefined, what: string): string | null {
  const s = (v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (!COMMIT_RE.test(s)) throw badRequest(`${what} must be a hexadecimal commit SHA`);
  return s;
}

function sarifBytes(r: SarifImportResult): number {
  return 4096 + r.findings.length * 2048;
}

/**
 * Records queued scans (one per tool for SARIF) and queues their analysis. Throws 400 for an
 * invalid SARIF log or request and 429 when the queue is full; nothing is written in either case.
 */
export async function submitScan(ctx: Ctx, req: ScanRequest, input: ScanInput, opts: SubmitOptions = {}): Promise<CodeScanSubmitResult> {
  const queue = queueOf(ctx);
  const sarif = input.kind === 'sarif' ? importSarif(input.doc, { hashKey: ctx.secret }) : null;
  if (sarif && !sarif.tools.length) throw badRequest('The SARIF log has no runs');
  const bytes = input.kind === 'files' ? input.intake.bytes + (input.history?.length ?? 0) : sarifBytes(sarif!);
  queue.assertCapacity(bytes);

  const pr = req.pr ?? null;
  const branchIn = cleanRef(req.branch, 'branch');
  const commit = cleanCommit(req.commit, 'commit');
  const baseCommit = cleanCommit(req.baseCommit, 'baseCommit');
  const baseBranch = cleanRef(req.baseBranch, 'baseBranch');
  const defaultBranch = cleanRef(req.defaultBranch, 'defaultBranch');
  const repo = await ensureRepo(ctx.db, { name: req.repo, url: req.url, defaultBranch, branch: branchIn, pr });
  const branch = branchIn ?? (pr != null ? `pull/${pr}` : repo.defaultBranch);
  const tools = sarif ? sarif.tools : ['opsvorn'];
  const rows = await ctx.db
    .insert(S)
    .values(
      tools.map((tool) => ({
        repoId: repo.id,
        branch,
        commit,
        baseBranch: baseBranch ?? (pr != null ? repo.defaultBranch : null),
        baseCommit,
        pr,
        prTitle: req.prTitle ? clip(req.prTitle, 300) : null,
        kind: sarif ? 'sarif' : 'sast',
        tool,
        status: 'queued',
        source: req.source ?? 'api',
        createdBy: opts.userId ?? null,
      })),
    )
    .returning();
  const ids = rows.map((r) => r.id);

  const done = queue.push(ids, bytes, async (signal) => {
    if (input.kind === 'files') {
      await runScan(ctx, ids[0]!, signal, (cfg) => analyzeUpload(input, cfg, signal));
      return;
    }
    for (const row of rows) {
      const findings = sarif!.findings.filter((f) => f.tool === row.tool);
      await runScan(ctx, row.id, signal, async (cfg) => sarifResults(findings, cfg, sarif!));
    }
  });

  let gate: GateResult | null = null;
  if (opts.wait) {
    let timer: NodeJS.Timeout | undefined;
    const finished = await Promise.race([done.then(() => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), opts.waitMs ?? WAIT_MS)))]);
    clearTimeout(timer);
    if (finished) gate = commit ? await gateForCommit(ctx, { repo: repo.name, commit, pr }) : await gateForScans(ctx, ids);
  }
  const fresh = await ctx.db.select().from(S).where(inArray(S.id, ids));
  const byId = new Map(fresh.map((r) => [r.id, r]));
  return { scans: ids.map((id) => toScanSummary(byId.get(id) ?? rows.find((r) => r.id === id)!, repo.name)), gate };
}

// ---------------------------------------------------------------- jobs

type Results = Pick<ApplyInput, 'findings' | 'stats' | 'routes' | 'paths' | 'kinds' | 'history'>;

async function analyzeUpload(input: Extract<ScanInput, { kind: 'files' }>, cfg: ScanConfig, signal: AbortSignal): Promise<Results> {
  const sast = input.sast !== false;
  const secrets = input.secrets !== false;
  const history = secrets && input.history ? input.history : undefined;
  const res = await analyzeFiles(input.intake, { ...cfg.options, sast, secrets, history, budgetMs: SCAN_BUDGET_MS, signal });
  const kinds: FindingKind[] = [];
  if (sast) kinds.push('sast');
  if (secrets) kinds.push('secret');
  return { findings: res.findings, stats: res.stats, routes: res.routes, paths: res.partial ? res.paths : null, kinds, history: !!history };
}

function sarifResults(all: AnalyzedFinding[], cfg: ScanConfig, sarif: SarifImportResult): Results {
  const started = Date.now();
  const findings = all.filter((f) => !cfg.disabled.has(f.ruleId));
  const languages: Partial<Record<CodeLanguage, number>> = {};
  const files = new Set<string>();
  for (const f of findings) {
    if (!files.has(f.path)) languages[f.language] = (languages[f.language] ?? 0) + 1;
    files.add(f.path);
  }
  const stats: CodeScanStats = {
    files: files.size,
    bytes: 0,
    skipped: sarif.skipped,
    skippedReasons: sarif.skipped ? { sarif_results: sarif.skipped } : {},
    languages: languages as Record<string, number>,
    rules: new Set(findings.map((f) => f.ruleId)).size,
    durationMs: Date.now() - started,
    engine: 'sarif',
    reducedFidelity: false,
    routes: 0,
    results: sarif.results,
  };
  return { findings, stats, routes: [], paths: null, kinds: ['sast', 'secret'], history: true };
}

class Interrupted extends Error {}

/** Runs one scan: analysis, lifecycle, then the best-effort follow-ups. Never throws. */
async function runScan(ctx: Ctx, scanId: string, signal: AbortSignal, analyze: (cfg: ScanConfig) => Promise<Results>): Promise<void> {
  try {
    if (signal.aborted) throw new Interrupted(INTERRUPTED);
    const [claimed] = await ctx.db
      .update(S)
      .set({ status: 'running', startedAt: new Date() })
      .where(and(eq(S.id, scanId), eq(S.status, 'queued')))
      .returning({ id: S.id });
    // Gone (repository deleted) or already failed by the stale-scan sweep.
    if (!claimed) return;
    const settings = await getCodeSecSettings(ctx);
    const cfg = await scanConfig(ctx, settings);
    const results = await analyze(cfg);
    if (signal.aborted) throw new Interrupted(INTERRUPTED);
    const scan = await getScanRow(ctx.db, scanId);
    const repo = await getRepoRow(ctx.db, scan.repoId);
    const applied = await applyScanResults(ctx, { ...results, scan, repo, disabled: cfg.disabled, overrides: cfg.overrides, settings });
    if (applied.fixed.length) await resolveFindingAlerts(ctx, applied.fixed, `Fixed in ${scan.commit ? `commit ${scan.commit.slice(0, 12)}` : `branch ${scan.branch}`}`);
    await followUp(ctx, 'refreshing runtime context', () => refreshRepoContext(ctx, repo.id));
    await followUp(ctx, 'evaluating the gate', () => evaluateGate(ctx, scanId));
    await followUp(ctx, 'alerting', () => runFindingAlerts(ctx));
  } catch (err) {
    const known = err instanceof Interrupted || err instanceof HttpError;
    if (!known) ctx.log.error(`codesec: scan ${scanId} failed: ${errorMessage(err)}`);
    await failScan(ctx, scanId, known ? err.message : 'Internal error while analyzing; see the server log');
  }
}

async function followUp(ctx: Ctx, what: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    ctx.log.warn(`codesec: ${what} failed: ${errorMessage(err)}`);
  }
}

async function failScan(ctx: Ctx, scanId: string, message: string): Promise<void> {
  try {
    const [row] = await ctx.db
      .update(S)
      .set({ status: 'failed', error: clip(message, 500), finishedAt: new Date() })
      .where(and(eq(S.id, scanId), inArray(S.status, ['queued', 'running'])))
      .returning({ id: S.id });
    if (row) await evaluateGate(ctx, scanId);
  } catch (err) {
    ctx.log.warn(`codesec: marking scan ${scanId} failed: ${errorMessage(err)}`);
  }
}

// ---------------------------------------------------------------- maintenance

/** Fails scans whose server stopped mid-way (queued for an hour, or running for 15 minutes). */
export async function failStaleScans(ctx: Ctx, now = Date.now()): Promise<number> {
  const rows = await ctx.db
    .select({ id: S.id })
    .from(S)
    .where(
      or(
        and(eq(S.status, 'queued'), lt(S.createdAt, new Date(now - QUEUED_STALE_MS))),
        and(eq(S.status, 'running'), isNotNull(S.startedAt), lt(S.startedAt, new Date(now - RUNNING_STALE_MS))),
      ),
    )
    .limit(500);
  const q = queues.get(ctx);
  let failed = 0;
  for (const { id } of rows) {
    if (q?.has(id)) continue;
    await failScan(ctx, id, INTERRUPTED);
    failed++;
  }
  return failed;
}

/** Deletes old scans, keeping the latest completed scan of each branch and tool (the baselines). */
export async function pruneScans(ctx: Ctx, now = Date.now()): Promise<number> {
  const keep = ctx.db
    .selectDistinctOn([S.repoId, S.branch, S.tool], { id: S.id })
    .from(S)
    .where(eq(S.status, 'completed'))
    .orderBy(S.repoId, S.branch, S.tool, desc(S.createdAt));
  const res = await ctx.db
    .delete(S)
    .where(and(lt(S.createdAt, new Date(now - SCAN_RETENTION_MS)), notInArray(S.id, keep), inArray(S.status, ['completed', 'failed'])))
    .returning({ id: S.id });
  return res.length;
}

// ---------------------------------------------------------------- local directories

/** Directories an admin may scan in place (OPSVORN_CODESEC_LOCAL_ROOTS, separated like PATH). */
export function localRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.OPSVORN_CODESEC_LOCAL_ROOTS ?? '')
    .split(delimiter)
    .map((s) => s.trim())
    .filter((s) => s && isAbsolute(s));
}

/** Resolves a directory inside an allowed root (symlinks resolved), or throws 403/400. */
export async function resolveLocalRoot(path: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const roots = localRoots(env);
  if (!roots.length) throw forbidden('Local scans are disabled; set OPSVORN_CODESEC_LOCAL_ROOTS on the server');
  if (!isAbsolute(path)) throw badRequest('path must be absolute');
  let real: string;
  try {
    real = await realpath(resolve(path));
  } catch {
    throw badRequest('Directory not found');
  }
  for (const root of roots) {
    let base: string;
    try {
      base = await realpath(root);
    } catch {
      continue;
    }
    if (real === base || real.startsWith(base.endsWith(sep) ? base : base + sep)) return real;
  }
  throw forbidden('The directory is outside OPSVORN_CODESEC_LOCAL_ROOTS');
}
