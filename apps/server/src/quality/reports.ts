// Coverage reports of commits: stores the uploads of a commit as one report and compares it with the
// commit it is based on.
import { gunzipSync, gzipSync } from 'node:zlib';
import { and, desc, eq, inArray, isNotNull, lt, ne, notInArray, sql } from 'drizzle-orm';
import { ciPipelineRuns, codesecRepos, coverageParts, coverageReports } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, notFound } from '../lib/util';
import { percentOf, type CoverageDetail, type CoverageFile, type CoverageRepo, type CoverageReport, type FileCoverage, type LineRanges, type PatchCoverage } from '../shared/quality';
import { normalizeRepo } from '../telemetry/devtools/repo';
import { sourceLink } from '../telemetry/errors/util';
import { CoverageError, fileTotals, mergeFiles, parseCoverage, patchCoverage, pathResolver, toFiles, totals } from './coverage';

type Row = typeof coverageReports.$inferSelect;
type Db = Pick<Ctx, 'db'>;

const DAY = 86_400_000;
const LINES_KEPT_MS = 30 * DAY;
const REPORTS_KEPT_MS = 400 * DAY;
const MAX_CHANGED_FILES = 5000;

export interface CoverageUpload {
  repositoryUrl: string;
  sha: string;
  branch: string | null;
  base: string | null;
  baseBranch: string | null;
  pr: number | null;
  flag: string;
  /** Files of the repository, to match the paths in the reports. */
  files: string[] | null;
  /** Changed lines per file. */
  changes: Record<string, LineRanges> | null;
  reports: Array<{ name: string; text: string }>;
}

const pack = (files: FileCoverage[]) => gzipSync(JSON.stringify(files));
const unpack = (data: Buffer | Uint8Array): FileCoverage[] => JSON.parse(gunzipSync(data).toString('utf8')) as FileCoverage[];

async function partsOf(ctx: Db, reportId: string) {
  return ctx.db.select().from(coverageParts).where(eq(coverageParts.reportId, reportId)).orderBy(coverageParts.flag);
}

/** Lines of the report, of one flag or of all; null when they were deleted already. */
export async function linesOfReport(ctx: Db, reportId: string, flag?: string): Promise<FileCoverage[] | null> {
  const parts = (await partsOf(ctx, reportId)).filter((p) => !flag || p.flag === flag);
  if (!parts.length || parts.some((p) => !p.data)) return null;
  return mergeFiles(...parts.map((p) => unpack(p.data!)));
}

export async function storeCoverage(ctx: Db, up: CoverageUpload, now = Date.now()) {
  const repo = normalizeRepo(up.repositoryUrl);
  if (!repo) throw badRequest('"repository_url" must name a repository, e.g. https://github.com/acme/checkout');
  const resolve = pathResolver(up.files);
  const lists: FileCoverage[][] = [];
  const formats: string[] = [];
  const problems: string[] = [];
  let ignored = 0;
  for (const { name, text } of up.reports) {
    try {
      const { format, report } = parseCoverage(text);
      const found = toFiles(report, resolve);
      ignored += found.ignored;
      if (!found.files.length) throw new CoverageError(`None of its ${report.size} files is part of the repository`);
      formats.push(format);
      lists.push(found.files);
    } catch (err) {
      if (!(err instanceof CoverageError)) throw err;
      problems.push(`${name}: ${err.message}`);
    }
  }
  if (!lists.length) throw badRequest(problems.slice(0, 5).join('; ') || 'No coverage report in the request');
  const files = mergeFiles(...lists);
  const changes = up.changes ? Object.fromEntries(Object.entries(up.changes).slice(0, MAX_CHANGED_FILES)) : null;

  const at = new Date(now);
  const stored = await ctx.db.transaction(async (tx) => {
    const known = { repoUrl: repo.url, branch: up.branch, base: up.base, baseBranch: up.baseBranch, pr: up.pr, changes };
    const given = Object.fromEntries(Object.entries(known).filter(([, v]) => v !== null)) as Partial<Row>;
    const [row] = await tx
      .insert(coverageReports)
      .values({ repo: repo.repo, sha: up.sha, ...known, createdAt: at, updatedAt: at })
      .onConflictDoUpdate({ target: [coverageReports.repo, coverageReports.sha], set: { ...given, updatedAt: at } })
      .returning();
    const report = row!;
    // The jobs of a build that share a flag add to each other.
    const before = await tx
      .select()
      .from(coverageParts)
      .where(eq(coverageParts.reportId, report.id))
      .for('update');
    const same = before.find((p) => p.flag === up.flag);
    const mine = same?.data ? mergeFiles(unpack(same.data), files) : files;
    const sum = totals(mine);
    const part = { lines: sum.lines, covered: sum.covered, data: pack(mine) };
    await tx
      .insert(coverageParts)
      .values({ reportId: report.id, flag: up.flag, ...part, createdAt: at })
      .onConflictDoUpdate({ target: [coverageParts.reportId, coverageParts.flag], set: part });
    const all = mergeFiles(mine, ...before.filter((p) => p.flag !== up.flag && p.data).map((p) => unpack(p.data!)));
    const whole = totals(all);
    const patch = report.changes ? patchCoverage(all, report.changes) : null;
    await tx
      .update(coverageReports)
      .set({ lines: whole.lines, covered: whole.covered, files: all.length, patchLines: patch?.lines ?? null, patchCovered: patch?.covered ?? null })
      .where(eq(coverageReports.id, report.id));
    return { id: report.id, lines: whole.lines, covered: whole.covered, patch: patch && { lines: patch.lines, covered: patch.covered } };
  });
  return { ...stored, formats: [...new Set(formats)], files: files.length, ignored, problems };
}

const toReport = (row: Row, flags: string[]): CoverageReport => ({
  id: row.id,
  repo: row.repo,
  repoUrl: row.repoUrl,
  sha: row.sha,
  branch: row.branch,
  pr: row.pr,
  flags,
  lines: row.lines,
  covered: row.covered,
  files: row.files,
  patch: row.patchLines === null ? null : { lines: row.patchLines, covered: row.patchCovered ?? 0 },
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

async function flagsOf(ctx: Db, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!ids.length) return out;
  const rows = await ctx.db.select({ id: coverageParts.reportId, flag: coverageParts.flag }).from(coverageParts).where(inArray(coverageParts.reportId, ids)).orderBy(coverageParts.flag);
  for (const r of rows) out.set(r.id, [...(out.get(r.id) ?? []), r.flag]);
  return out;
}

/** The commit's report; a short SHA finds the full one. */
export async function reportOf(ctx: Db, repo: string, sha: string): Promise<Row | null> {
  const id = sha.toLowerCase();
  const [row] = await ctx.db
    .select()
    .from(coverageReports)
    .where(and(eq(coverageReports.repo, repo), id.length >= 40 ? eq(coverageReports.sha, id) : sql`starts_with(${coverageReports.sha}, ${id})`))
    .orderBy(desc(coverageReports.createdAt))
    .limit(1);
  return row ?? null;
}

async function defaultBranchOf(ctx: Db, repo: string): Promise<string[]> {
  const [run] = await ctx.db
    .select({ branch: ciPipelineRuns.branch })
    .from(ciPipelineRuns)
    .where(and(eq(ciPipelineRuns.repo, repo), eq(ciPipelineRuns.defaultBranch, true), isNotNull(ciPipelineRuns.branch)))
    .orderBy(desc(ciPipelineRuns.startedAt))
    .limit(1);
  if (run?.branch) return [run.branch];
  const [code] = await ctx.db.select({ branch: codesecRepos.defaultBranch }).from(codesecRepos).where(eq(sql`lower(${codesecRepos.name})`, repo)).limit(1);
  return [...new Set([code?.branch ?? 'main', 'main', 'master'])];
}

/** The report to compare with: the base commit's, else the newest one before it on the base branch. */
export async function baseOf(ctx: Db, row: Row): Promise<Row | null> {
  if (row.base && row.base !== row.sha) {
    const exact = await reportOf(ctx, row.repo, row.base);
    if (exact) return exact;
  }
  const branches = row.baseBranch ? [row.baseBranch] : await defaultBranchOf(ctx, row.repo);
  const [before] = await ctx.db
    .select()
    .from(coverageReports)
    .where(and(eq(coverageReports.repo, row.repo), inArray(coverageReports.branch, branches), ne(coverageReports.id, row.id), lt(coverageReports.createdAt, row.createdAt)))
    .orderBy(desc(coverageReports.createdAt))
    .limit(1);
  return before ?? null;
}

const HISTORY = 60;

export async function coverageRepos(ctx: Db): Promise<CoverageRepo[]> {
  const rows = await ctx.db
    .select()
    .from(coverageReports)
    .where(
      inArray(
        coverageReports.id,
        sql`(select id from (select id, row_number() over (partition by repo, branch order by created_at desc) as n from ${coverageReports}) r where n <= ${HISTORY})`,
      ),
    )
    .orderBy(desc(coverageReports.createdAt));
  const byRepo = new Map<string, Row[]>();
  for (const r of rows) byRepo.set(r.repo, [...(byRepo.get(r.repo) ?? []), r]);
  const out: Array<{ row: Row; list: Row[] }> = [];
  for (const [repo, list] of byRepo) {
    const main = await defaultBranchOf(ctx, repo);
    const branch = main.find((b) => list.some((r) => r.branch === b)) ?? list[0]!.branch;
    const same = list.filter((r) => r.branch === branch);
    out.push({ row: same[0]!, list: same });
  }
  const flags = await flagsOf(ctx, out.map((o) => o.row.id));
  return out
    .map(({ row, list }) => {
      const [now, before] = list.map((r) => percentOf(r));
      return {
        repo: row.repo,
        latest: toReport(row, flags.get(row.id) ?? []),
        history: list.map((r) => ({ at: r.createdAt.toISOString(), sha: r.sha, percent: percentOf(r) ?? 0 })).reverse(),
        change: now != null && before != null ? now - before : null,
      };
    })
    .sort((a, b) => a.repo.localeCompare(b.repo));
}

export async function listReports(ctx: Db, q: { repo?: string; branch?: string; limit: number }): Promise<CoverageReport[]> {
  const rows = await ctx.db
    .select()
    .from(coverageReports)
    .where(and(q.repo ? eq(coverageReports.repo, q.repo) : undefined, q.branch ? eq(coverageReports.branch, q.branch) : undefined))
    .orderBy(desc(coverageReports.createdAt))
    .limit(q.limit);
  const flags = await flagsOf(ctx, rows.map((r) => r.id));
  return rows.map((r) => toReport(r, flags.get(r.id) ?? []));
}

async function mustFind(ctx: Db, id: string): Promise<Row> {
  const [row] = await ctx.db.select().from(coverageReports).where(eq(coverageReports.id, id)).limit(1);
  if (!row) throw notFound('Coverage report');
  return row;
}

export async function patchOf(ctx: Db, row: Row, flag?: string): Promise<PatchCoverage | null> {
  if (!row.changes) return null;
  const files = await linesOfReport(ctx, row.id, flag);
  return files && patchCoverage(files, row.changes);
}

/** Totals of one flag. */
export async function flagTotals(ctx: Db, reportId: string, flag: string) {
  return (await partsOf(ctx, reportId)).find((p) => p.flag === flag) ?? null;
}

export async function coverageDetail(ctx: Db, id: string): Promise<CoverageDetail> {
  const row = await mustFind(ctx, id);
  const parts = await partsOf(ctx, id);
  const files = await linesOfReport(ctx, id);
  const base = await baseOf(ctx, row);
  const baseFiles = new Map(((base && (await linesOfReport(ctx, base.id))) ?? []).map((f) => [f.path, percentOf(fileTotals(f))]));
  const patch = files && row.changes ? patchCoverage(files, row.changes) : null;
  return {
    ...toReport(row, parts.map((p) => p.flag)),
    base: base && { id: base.id, sha: base.sha, branch: base.branch, percent: percentOf(base) ?? 0 },
    tree:
      files?.map((f) => {
        const t = fileTotals(f);
        const now = percentOf(t);
        const before = baseFiles.get(f.path);
        return { path: f.path, ...t, change: now !== null && before != null ? now - before : null };
      }) ?? null,
    patchFiles: patch?.files ?? [],
    byFlag: parts.map((p) => ({ flag: p.flag, lines: p.lines, covered: p.covered })),
  };
}

export async function coverageFile(ctx: Db, id: string, path: string): Promise<CoverageFile> {
  const row = await mustFind(ctx, id);
  const file = (await linesOfReport(ctx, id))?.find((f) => f.path === path);
  if (!file) throw notFound('Coverage of this file');
  return { path, hit: file.covered, miss: file.missed, ...fileTotals(file), changed: row.changes?.[path] ?? [], url: sourceLink(row.repoUrl, row.sha, path) };
}

/** Lines take space and matter for a few weeks; the newest report of a repository keeps them. */
export async function cleanCoverage(ctx: Db, now = Date.now()): Promise<number> {
  const newest = ctx.db.selectDistinctOn([coverageReports.repo], { id: coverageReports.id }).from(coverageReports).orderBy(coverageReports.repo, desc(coverageReports.createdAt));
  const gone = await ctx.db
    .update(coverageParts)
    .set({ data: null })
    .where(and(isNotNull(coverageParts.data), lt(coverageParts.createdAt, new Date(now - LINES_KEPT_MS)), notInArray(coverageParts.reportId, newest)))
    .returning({ id: coverageParts.reportId });
  await ctx.db.delete(coverageReports).where(lt(coverageReports.createdAt, new Date(now - REPORTS_KEPT_MS)));
  return gone.length;
}
