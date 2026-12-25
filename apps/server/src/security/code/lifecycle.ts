// Findings lifecycle: merges a scan's results into the findings of its branch (new, open, fixed,
// reopened, ignored), records what the scan reported and the new/fixed diff against its baseline,
// and completes the scan, all in one transaction.
import { and, desc, eq, inArray, isNotNull, lte, ne, sql, type SQL } from 'drizzle-orm';
import { codesecFindings, codesecScanFindings, codesecScans } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import {
  ACTIVE_STATES,
  CODE_SEVERITIES,
  IGNORE_REASON_LABELS,
  SEVERITY_RANK,
  isCodeSeverity,
  type CodeScanCounts,
  type CodeScanStats,
  type CodeSecSettings,
  type CodeSeverity,
  type FindingKind,
  type IgnoreReason,
  type ProductionContext,
} from '../../shared/codesec';
import type { AnalyzedFinding } from './analyze';
import type { RouteDef } from './routes';
import { priorityOf, slaDue } from './scoring';
import { insertEvents, type Db, type EventInsert, type FindingRow, type RepoRow, type ScanRow } from './store';

const F = codesecFindings;
const S = codesecScans;
const SF = codesecScanFindings;
const ACTIVE_SET = new Set<string>(ACTIVE_STATES);
/** Findings kept per scan; the rest are dropped (least severe first) and nothing is resolved. */
export const MAX_FINDINGS_PER_SCAN = 5000;
const CHUNK = 500;
const INSERT_BATCH = 200;

type FindingInsert = typeof F.$inferInsert;

export interface Baseline {
  scanId: string;
  commit: string | null;
  branch: string;
}

export interface ApplyInput {
  scan: ScanRow;
  repo: RepoRow;
  findings: AnalyzedFinding[];
  stats: CodeScanStats;
  routes: RouteDef[];
  /** Files analyzed when the scan was cut short: absent findings elsewhere are left as they are. */
  paths: string[] | null;
  /** Finding kinds the scan looked for (a secrets-only scan does not resolve SAST findings). */
  kinds: ReadonlyArray<FindingKind>;
  /** The upload included git history, so findings only in history can be resolved. */
  history: boolean;
  disabled: ReadonlySet<string>;
  overrides: ReadonlyMap<string, CodeSeverity>;
  settings: CodeSecSettings;
}

export interface ApplyResult {
  counts: CodeScanCounts;
  baseline: Baseline | null;
  /** Findings this scan fixed (their alerts get resolved by the caller, outside the transaction). */
  fixed: FindingRow[];
  truncated: number;
}

/** JSON with sorted keys: jsonb does not keep key order, so content is compared this way. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  return JSON.stringify(v ?? null);
}

function zeroSeverities(): Record<CodeSeverity, number> {
  return Object.fromEntries(CODE_SEVERITIES.map((s) => [s, 0])) as Record<CodeSeverity, number>;
}

/** One finding per fingerprint (the most severe), capped per scan. */
export function dedupeFindings(findings: AnalyzedFinding[], max = MAX_FINDINGS_PER_SCAN): { list: AnalyzedFinding[]; truncated: number } {
  const byFp = new Map<string, AnalyzedFinding>();
  for (const f of findings) {
    const prev = byFp.get(f.fingerprint);
    if (!prev || SEVERITY_RANK[f.severity] > SEVERITY_RANK[prev.severity]) byFp.set(f.fingerprint, f);
  }
  const list = [...byFp.values()];
  if (list.length <= max) return { list, truncated: 0 };
  const kept = list
    .map((f, i) => ({ f, i }))
    .sort((a, b) => SEVERITY_RANK[b.f.severity] - SEVERITY_RANK[a.f.severity] || a.i - b.i)
    .slice(0, max)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.f);
  return { list: kept, truncated: list.length - max };
}

/** Columns a scan rewrites on every finding it reports. */
function contentOf(f: AnalyzedFinding) {
  return {
    kind: f.kind,
    tool: f.tool,
    ruleId: f.ruleId,
    ruleName: f.ruleName,
    title: f.title,
    message: f.message,
    baseSeverity: f.severity,
    cwe: f.cwe,
    owasp: f.owasp,
    language: f.language,
    path: f.path,
    line: f.line,
    endLine: f.endLine,
    col: f.col,
    endCol: f.endCol,
    snippet: f.snippet,
    excerpt: f.excerpt,
    flow: f.flow as unknown as Array<Record<string, unknown>>,
    fix: f.fix,
    autofix: f.autofix,
    help: f.help,
    helpUri: f.helpUri,
    reducedFidelity: f.reducedFidelity,
    secret: f.secret as unknown as Record<string, unknown> | null,
    secretHash: f.secret?.hash ?? null,
  };
}

type Content = ReturnType<typeof contentOf>;
const CONTENT_KEYS: ReadonlyArray<keyof Content> = [
  'kind',
  'tool',
  'ruleId',
  'ruleName',
  'title',
  'message',
  'baseSeverity',
  'cwe',
  'owasp',
  'language',
  'path',
  'line',
  'endLine',
  'col',
  'endCol',
  'snippet',
  'excerpt',
  'flow',
  'fix',
  'autofix',
  'help',
  'helpUri',
  'reducedFidelity',
  'secret',
  'secretHash',
];

function manualSeverity(meta: Record<string, unknown> | null | undefined): CodeSeverity | undefined {
  const v = meta?.manualSeverity;
  return isCodeSeverity(v) ? v : undefined;
}

function where(scan: ScanRow): string {
  const commit = scan.commit ? ` (${scan.commit.slice(0, 12)})` : '';
  return scan.pr != null ? `pull request #${scan.pr}${commit}` : `${scan.branch}${commit}`;
}

/** Prefer the default branch's row, then the most recently updated one. */
function preferred(a: FindingRow, b: FindingRow, defaultBranch: string): boolean {
  if ((a.branch === defaultBranch) !== (b.branch === defaultBranch)) return a.branch === defaultBranch;
  return a.updatedAt.getTime() > b.updatedAt.getTime();
}

/**
 * What a scan's new/fixed diff is computed against, always a completed scan of the same tool:
 * the base commit, else the base branch (a pull request's default branch), else the branch's
 * previous scan, else the default branch.
 */
export async function findBaseline(db: Db, scan: ScanRow, repo: RepoRow): Promise<Baseline | null> {
  const scope = and(eq(S.repoId, repo.id), eq(S.tool, scan.tool), eq(S.status, 'completed'), ne(S.id, scan.id));
  const pick = async (cond: SQL): Promise<Baseline | null> => {
    const [r] = await db
      .select({ id: S.id, commit: S.commit, branch: S.branch })
      .from(S)
      .where(and(scope, cond))
      .orderBy(desc(S.finishedAt), desc(S.createdAt))
      .limit(1);
    return r ? { scanId: r.id, commit: r.commit, branch: r.branch } : null;
  };
  if (scan.baseCommit) {
    const b = await pick(eq(S.commit, scan.baseCommit));
    if (b) return b;
  }
  const baseBranch = scan.baseBranch ?? (scan.pr != null ? repo.defaultBranch : null);
  if (baseBranch && baseBranch !== scan.branch) {
    const b = await pick(eq(S.branch, baseBranch));
    if (b) return b;
  }
  const prev = await pick(eq(S.branch, scan.branch));
  if (prev) return prev;
  return scan.branch !== repo.defaultBranch ? pick(eq(S.branch, repo.defaultBranch)) : null;
}

interface Reported {
  findingId: string;
  fingerprint: string;
  severity: CodeSeverity;
  kind: FindingKind;
  suppressed: boolean;
}

/** Merges a scan's findings into its branch and completes the scan. */
export async function applyScanResults(ctx: Ctx, input: ApplyInput): Promise<ApplyResult> {
  const { scan, repo, settings } = input;
  const { list, truncated } = dedupeFindings(input.findings);
  return ctx.mutex.run(`codesec:${repo.id}:${scan.branch}`, () =>
    ctx.db.transaction(async (tx) => {
      const now = new Date();
      const events: EventInsert[] = [];
      const ev = (findingId: string, kind: EventInsert['kind'], note: string | null): EventInsert => ({ findingId, kind, actor: 'Opsvorn', note, scanId: scan.id, commit: scan.commit });
      const reported: Reported[] = [];
      const fps = list.map((f) => f.fingerprint);

      const existing = new Map<string, FindingRow>();
      for (let i = 0; i < fps.length; i += CHUNK) {
        const rows = await tx
          .select()
          .from(F)
          .where(and(eq(F.repoId, repo.id), eq(F.branch, scan.branch), inArray(F.fingerprint, fps.slice(i, i + CHUNK))));
        for (const r of rows) existing.set(r.fingerprint, r);
      }

      // Findings new on this branch inherit history and triage from the same finding on other branches.
      const fresh = list.filter((f) => !existing.has(f.fingerprint));
      const elsewhere = new Map<string, FindingRow>();
      const firstSeen = new Map<string, Date>();
      for (let i = 0; i < fresh.length; i += CHUNK) {
        const rows = await tx
          .select()
          .from(F)
          .where(
            and(
              eq(F.repoId, repo.id),
              ne(F.branch, scan.branch),
              inArray(
                F.fingerprint,
                fresh.slice(i, i + CHUNK).map((f) => f.fingerprint),
              ),
            ),
          );
        for (const r of rows) {
          const prev = elsewhere.get(r.fingerprint);
          if (!prev || preferred(r, prev, repo.defaultBranch)) elsewhere.set(r.fingerprint, r);
          const fs = firstSeen.get(r.fingerprint);
          if (!fs || r.firstSeenAt < fs) firstSeen.set(r.fingerprint, r.firstSeenAt);
        }
      }

      const inserts: FindingInsert[] = [];
      const insertNotes: Array<Array<[EventInsert['kind'], string]>> = [];
      for (const f of fresh) {
        const src = elsewhere.get(f.fingerprint);
        const manual = manualSeverity(src?.meta);
        const severity = manual ?? input.overrides.get(f.ruleId) ?? f.severity;
        const firstSeenAt = firstSeen.get(f.fingerprint) ?? now;
        const inherited = !!src && src.state === 'ignored' && !!src.ignoreReason && src.ignoreReason !== 'inline' && (!src.ignoredUntil || src.ignoredUntil > now);
        const inline = f.suppressed;
        const production = (src?.production as ProductionContext | null | undefined) ?? null;
        const notes: Array<[EventInsert['kind'], string]> = [['created', `Found in ${where(scan)}${src ? `; also on ${src.branch}` : ''}`]];
        if (inline) notes.push(['ignored', `Suppressed inline: ${inline.reason}`]);
        else if (inherited) notes.push(['ignored', `${IGNORE_REASON_LABELS[src.ignoreReason as IgnoreReason] ?? src.ignoreReason} (ignored on ${src.branch})`]);
        insertNotes.push(notes);
        inserts.push({
          repoId: repo.id,
          branch: scan.branch,
          fingerprint: f.fingerprint,
          ...contentOf(f),
          severity,
          state: inline || inherited ? 'ignored' : src ? 'open' : 'new',
          present: true,
          ignoreReason: inline ? 'inline' : inherited ? src.ignoreReason : null,
          ignoreComment: inline ? inline.reason : inherited ? src.ignoreComment : null,
          ignoredUntil: !inline && inherited ? src.ignoredUntil : null,
          ignoredBy: !inline && inherited ? src.ignoredBy : null,
          assigneeId: src?.assigneeId ?? null,
          production: production as Record<string, unknown> | null,
          reachable: src?.reachable ?? false,
          priority: priorityOf(severity, production, { inTests: !!f.meta.inTests }),
          firstSeenAt,
          lastSeenAt: now,
          slaDueAt: slaDue(firstSeenAt, severity, settings.sla),
          firstScanId: scan.id,
          lastScanId: scan.id,
          lastCommit: scan.commit,
          introducedPr: src ? src.introducedPr : scan.pr,
          introducedCommit: src ? src.introducedCommit : scan.commit,
          introducedBranch: src ? src.introducedBranch : scan.branch,
          meta: { ...f.meta, ...(manual ? { manualSeverity: manual } : {}) },
        });
      }
      for (let i = 0; i < inserts.length; i += INSERT_BATCH) {
        const rows = await tx
          .insert(F)
          .values(inserts.slice(i, i + INSERT_BATCH))
          .returning({ id: F.id, fingerprint: F.fingerprint, severity: F.severity, kind: F.kind, state: F.state, ignoreReason: F.ignoreReason });
        rows.forEach((r, j) => {
          for (const [kind, note] of insertNotes[i + j]!) events.push(ev(r.id, kind, note));
          reported.push({ findingId: r.id, fingerprint: r.fingerprint, severity: r.severity as CodeSeverity, kind: r.kind as FindingKind, suppressed: r.state === 'ignored' });
        });
      }

      // Findings this branch already had.
      let reopened = 0;
      const unchanged: string[] = [];
      for (const f of list) {
        const row = existing.get(f.fingerprint);
        if (!row) continue;
        const manual = manualSeverity(row.meta);
        const severity = manual ?? input.overrides.get(f.ruleId) ?? f.severity;
        const content = contentOf(f);
        const meta: Record<string, unknown> = { ...f.meta, ...(manual ? { manualSeverity: manual } : {}) };
        const inline = f.suppressed;
        const next: Partial<FindingInsert> = {};
        let state = row.state;
        const clearIgnore = { ignoreReason: null, ignoreComment: null, ignoredUntil: null, ignoredBy: null };
        if (row.state === 'ignored') {
          if (row.ignoreReason === 'inline' && !inline) {
            state = 'open';
            Object.assign(next, clearIgnore);
            events.push(ev(row.id, 'unignored', 'The inline suppression comment was removed'));
          } else if (row.ignoreReason !== 'inline' && row.ignoredUntil && row.ignoredUntil <= now) {
            if (inline) {
              Object.assign(next, { ignoreReason: 'inline', ignoreComment: inline.reason, ignoredUntil: null, ignoredBy: null });
              events.push(ev(row.id, 'expired', `Ignore expired; still suppressed inline: ${inline.reason}`));
            } else {
              state = 'open';
              Object.assign(next, clearIgnore);
              events.push(ev(row.id, 'expired', 'Ignore expired'));
            }
          } else if (row.ignoreReason === 'inline' && inline && row.ignoreComment !== inline.reason) {
            next.ignoreComment = inline.reason;
          }
        } else if (inline) {
          state = 'ignored';
          Object.assign(next, { ignoreReason: 'inline', ignoreComment: inline.reason, ignoredUntil: null, ignoredBy: null });
          events.push(ev(row.id, 'ignored', `Suppressed inline: ${inline.reason}`));
        } else if (row.state === 'fixed') {
          state = 'reopened';
          next.fixedAt = null;
          reopened++;
          events.push(ev(row.id, 'reopened', `Found again in ${where(scan)}`));
        }
        const production = row.production as ProductionContext | null;
        const priority = priorityOf(severity, production, { inTests: !!meta.inTests });
        const changed =
          state !== row.state ||
          severity !== row.severity ||
          priority !== row.priority ||
          !row.present ||
          Object.keys(next).length > 0 ||
          stableJson(meta) !== stableJson(row.meta) ||
          CONTENT_KEYS.some((k) => stableJson(content[k]) !== stableJson(row[k]));
        reported.push({ findingId: row.id, fingerprint: row.fingerprint, severity, kind: f.kind, suppressed: state === 'ignored' });
        if (!changed) {
          unchanged.push(row.id);
          continue;
        }
        await tx
          .update(F)
          .set({
            ...content,
            ...next,
            severity,
            meta,
            priority,
            state: state === 'new' ? 'open' : state,
            present: true,
            slaDueAt: severity !== row.severity ? slaDue(row.firstSeenAt, severity, settings.sla) : row.slaDueAt,
            lastSeenAt: now,
            lastScanId: scan.id,
            lastCommit: scan.commit,
            updatedAt: now,
          })
          .where(eq(F.id, row.id));
      }
      for (let i = 0; i < unchanged.length; i += CHUNK) {
        await tx
          .update(F)
          .set({ present: true, lastSeenAt: now, lastScanId: scan.id, lastCommit: scan.commit, state: sql`case when ${F.state} = 'new' then 'open' else ${F.state} end` })
          .where(inArray(F.id, unchanged.slice(i, i + CHUNK)));
      }

      // Findings this branch had that the scan no longer reports, limited to what the scan covered.
      const seen = new Set(fps);
      const paths = input.paths ? new Set(input.paths) : null;
      const kinds = new Set(input.kinds);
      const covered = (r: { kind: string; path: string; ruleId: string; meta: Record<string, unknown> | null }) =>
        kinds.has(r.kind as FindingKind) && (!paths || paths.has(r.path)) && (!r.meta?.history || input.history) && !input.disabled.has(r.ruleId);
      const fixed: FindingRow[] = [];
      if (!truncated) {
        const candidates = await tx
          .select()
          .from(F)
          .where(and(eq(F.repoId, repo.id), eq(F.branch, scan.branch), eq(F.tool, scan.tool), eq(F.present, true)));
        const gone = candidates.filter((r) => !seen.has(r.fingerprint) && covered(r));
        const ignoredGone: string[] = [];
        for (const r of gone) {
          if (ACTIVE_SET.has(r.state)) {
            fixed.push(r);
            events.push(ev(r.id, 'fixed', r.kind === 'secret' ? `Not found in ${where(scan)}. The value stays in git history: rotate it if it was ever real.` : `Not found in ${where(scan)}`));
          } else ignoredGone.push(r.id);
        }
        for (let i = 0; i < fixed.length; i += CHUNK) {
          await tx
            .update(F)
            .set({ state: 'fixed', present: false, fixedAt: now, lastScanId: scan.id, lastCommit: scan.commit, updatedAt: now })
            .where(
              inArray(
                F.id,
                fixed.slice(i, i + CHUNK).map((r) => r.id),
              ),
            );
        }
        for (let i = 0; i < ignoredGone.length; i += CHUNK) {
          await tx
            .update(F)
            .set({ present: false, lastScanId: scan.id, lastCommit: scan.commit })
            .where(inArray(F.id, ignoredGone.slice(i, i + CHUNK)));
        }
      }

      // The diff against the baseline: "new in this pull request" and fixed since the baseline.
      const baseline = await findBaseline(tx, scan, repo);
      const baseFps = new Set<string>();
      let baseFixed = 0;
      if (baseline) {
        const rows = await tx
          .select({ fingerprint: SF.fingerprint, suppressed: SF.suppressed, kind: F.kind, path: F.path, ruleId: F.ruleId, meta: F.meta })
          .from(SF)
          .innerJoin(F, eq(F.id, SF.findingId))
          .where(eq(SF.scanId, baseline.scanId));
        for (const r of rows) {
          baseFps.add(r.fingerprint);
          if (!r.suppressed && !seen.has(r.fingerprint) && covered(r)) baseFixed++;
        }
      }
      const counts: CodeScanCounts = {
        total: reported.length,
        new: 0,
        fixed: 0,
        reopened,
        ignored: 0,
        bySeverity: zeroSeverities(),
        secrets: 0,
      };
      const links = reported.map((r) => {
        const isNew = !baseline || !baseFps.has(r.fingerprint);
        if (r.suppressed) counts.ignored++;
        else {
          counts.bySeverity[r.severity]++;
          if (isNew) counts.new++;
          if (r.kind === 'secret') counts.secrets++;
        }
        return { scanId: scan.id, findingId: r.findingId, fingerprint: r.fingerprint, severity: r.severity, isNew, suppressed: r.suppressed };
      });
      counts.fixed = baseline && !truncated ? baseFixed : fixed.length;
      for (let i = 0; i < links.length; i += CHUNK) {
        await tx
          .insert(SF)
          .values(links.slice(i, i + CHUNK))
          .onConflictDoNothing();
      }
      await insertEvents(tx, events);
      const stats: CodeScanStats = { ...input.stats, baseline, ...(truncated ? { truncated } : {}) };
      await tx
        .update(S)
        .set({
          status: 'completed',
          error: null,
          stats: stats as unknown as Record<string, unknown>,
          counts: counts as unknown as Record<string, unknown>,
          routes: input.routes.slice(0, 2000) as unknown as Array<Record<string, unknown>>,
          finishedAt: new Date(),
        })
        .where(eq(S.id, scan.id));
      return { counts, baseline, fixed, truncated };
    }),
  );
}

/** Ends ignores whose expiry passed on findings no scan has revisited (scans expire the others). */
export async function expireIgnores(ctx: Ctx, now = new Date()): Promise<number> {
  const due = await ctx.db
    .select({ id: F.id, repoId: F.repoId, branch: F.branch })
    .from(F)
    .where(and(eq(F.state, 'ignored'), ne(F.ignoreReason, 'inline'), isNotNull(F.ignoredUntil), lte(F.ignoredUntil, now)))
    .limit(2000);
  const groups = new Map<string, string[]>();
  for (const r of due) {
    const key = `${r.repoId}:${r.branch}`;
    groups.set(key, [...(groups.get(key) ?? []), r.id]);
  }
  let expired = 0;
  for (const [key, ids] of groups) {
    expired += await ctx.mutex.run(`codesec:${key}`, () =>
      ctx.db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(F)
          .where(and(inArray(F.id, ids), eq(F.state, 'ignored'), ne(F.ignoreReason, 'inline'), lte(F.ignoredUntil, now)));
        const events: EventInsert[] = [];
        for (const row of rows) {
          await tx
            .update(F)
            .set({
              state: row.present ? 'open' : 'fixed',
              fixedAt: row.present ? null : (row.fixedAt ?? now),
              ignoreReason: null,
              ignoreComment: null,
              ignoredUntil: null,
              ignoredBy: null,
              updatedAt: now,
            })
            .where(eq(F.id, row.id));
          events.push({ findingId: row.id, kind: 'expired', actor: 'Opsvorn', note: 'Ignore expired', scanId: null, commit: null });
        }
        await insertEvents(tx, events);
        return rows.length;
      }),
    );
  }
  return expired;
}
