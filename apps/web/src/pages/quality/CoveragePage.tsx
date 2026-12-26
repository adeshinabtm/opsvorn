import clsx from 'clsx';
import { ExternalLink, FileCode2, Folder, GitCompareArrows, ShieldCheck } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { repositoryWebUrl, shortSha, sourceLink } from '@shared/devtools';
import { formatPercent, percentOf, type CoverageDetail, type CoverageFile, type CoverageReport, type CoverageTotals, type LineRanges } from '@shared/quality';
import { EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Button, ExternalA } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useCoverageFile, useCoverageReport, useCoverageReports } from './api';
import { Change, CoverageBar } from './common';

const SHOWN = 100;
const uncovered = (t: CoverageTotals) => t.lines - t.covered;
const rangeText = ([a, b]: [number, number]) => (a === b ? `${a}` : `${a}–${b}`);

export default function CoveragePage() {
  const { id = '' } = useParams();
  const report = useCoverageReport(id);
  useDocumentTitle(report.data ? `${report.data.repo}: code coverage` : 'Code coverage');
  return <QueryState query={report}>{(r) => <ReportView key={r.id} report={r} />}</QueryState>;
}

function ReportView({ report: r }: { report: CoverageDetail }) {
  const [params, setParams] = useSearchParams();
  const path = params.get('file');
  const open = (file: string | null) => setParams(file ? { file } : {}, { replace: true });
  const commit = sourceLink(r.repoUrl, r.sha);
  const web = repositoryWebUrl(r.repoUrl);

  return (
    <>
      <PageHeader
        back={{ to: '/quality/coverage', label: 'Code coverage' }}
        icon={<ShieldCheck />}
        title={r.repo}
        meta={
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            {commit ? (
              <ExternalA href={commit} className="font-mono">
                {shortSha(r.sha)}
              </ExternalA>
            ) : (
              <span className="font-mono">{shortSha(r.sha)}</span>
            )}
            {r.branch && <span className="font-mono">{r.branch}</span>}
            {r.pr !== null && <span>#{r.pr}</span>}
            <RelativeTime value={r.updatedAt} />
            {r.flags.filter(Boolean).map((f) => (
              <Badge key={f} tone="neutral">
                {f}
              </Badge>
            ))}
          </div>
        }
        actions={
          web && (
            <ExternalA href={web} className="text-xs">
              Repository
            </ExternalA>
          )
        }
      />
      <div className="flex flex-col gap-5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Coverage" value={formatPercent(percentOf(r))} sub={<BaseLine report={r} />} />
          <Stat
            label="Changed lines"
            value={r.patch?.lines ? formatPercent(percentOf(r.patch)) : '—'}
            sub={r.patch?.lines ? `${r.patch.covered} of ${pluralize(r.patch.lines, 'line')} covered` : r.patch ? 'nothing that can be tested' : 'not part of this report'}
            tone={r.patch?.lines ? (uncovered(r.patch) ? 'amber' : 'emerald') : 'neutral'}
          />
          <Stat label="Lines no test runs" value={uncovered(r).toLocaleString()} sub={`of ${r.lines.toLocaleString()} that can be run`} />
          <Stat label="Files" value={r.files.toLocaleString()} sub={r.byFlag.length > 1 ? `${r.byFlag.length} kinds of tests` : 'in the report'} />
        </div>

        {r.patchFiles.some((f) => f.missed.length) && <PatchFiles report={r} onOpen={open} />}

        <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]">
          {r.tree ? (
            <Files tree={r.tree} onOpen={open} />
          ) : (
            <SectionCard title="Files">
              <EmptyState compact icon={<FileCode2 />} title="Only the totals are left" description="Opsvorn deletes the lines of older reports and keeps their numbers." />
            </SectionCard>
          )}
          <div className="flex flex-col gap-5">
            {r.byFlag.length > 1 && (
              <SectionCard title="By kind of test" bodyClassName="p-0">
                <ul className="divide-y divide-zinc-800/60">
                  {r.byFlag.map((f) => (
                    <li key={f.flag} className="flex items-center gap-3 px-4 py-2.5">
                      <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{f.flag || 'without a name'}</span>
                      <CoverageBar of={f} />
                    </li>
                  ))}
                </ul>
              </SectionCard>
            )}
            <OtherReports report={r} />
          </div>
        </div>
      </div>
      {path && <FileDrawer report={r} path={path} onClose={() => open(null)} />}
    </>
  );
}

function BaseLine({ report: r }: { report: CoverageDetail }): ReactNode {
  if (!r.base) return `${r.covered.toLocaleString()} of ${pluralize(r.lines, 'line')} covered`;
  return (
    <>
      <Change value={(percentOf(r) ?? 0) - r.base.percent} /> against{' '}
      <Link to={`/quality/coverage/${r.base.id}`} className="font-mono text-accent-300 hover:underline">
        {shortSha(r.base.sha)}
      </Link>
      {r.base.branch && ` on ${r.base.branch}`}
    </>
  );
}

/** Line numbers, each linked to the code host when it is known. */
function Lines({ report, path, ranges, max = 24 }: { report: Pick<CoverageReport, 'repoUrl' | 'sha'>; path: string; ranges: LineRanges; max?: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? ranges : ranges.slice(0, max);
  return (
    <span className="flex flex-wrap items-center gap-1">
      {shown.map((r) => {
        const href = sourceLink(report.repoUrl, report.sha, path, r[0]);
        const cls = 'rounded bg-rose-500/10 px-1.5 py-0.5 font-mono text-[11px] text-rose-300 tabular';
        return href ? (
          <a key={r[0]} href={href} target="_blank" rel="noreferrer" className={clsx(cls, 'focus-ring hover:bg-rose-500/20')}>
            {rangeText(r)}
          </a>
        ) : (
          <span key={r[0]} className={cls}>
            {rangeText(r)}
          </span>
        );
      })}
      {shown.length < ranges.length && (
        <Button size="xs" variant="ghost" onClick={() => setAll(true)}>
          {ranges.length - shown.length} more
        </Button>
      )}
    </span>
  );
}

function PatchFiles({ report: r, onOpen }: { report: CoverageDetail; onOpen: (path: string) => void }) {
  const files = r.patchFiles.filter((f) => f.missed.length);
  return (
    <SectionCard icon={<GitCompareArrows />} title="Changed lines that no test runs" description="Lines this commit adds or changes. A number opens the code." bodyClassName="p-0">
      <ul className="divide-y divide-zinc-800/60">
        {files.map((f) => (
          <li key={f.path} className="flex flex-col gap-1.5 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <button type="button" onClick={() => onOpen(f.path)} className="focus-ring min-w-0 cursor-pointer rounded text-left font-mono text-xs break-all text-zinc-200 hover:text-accent-200">
                {f.path}
              </button>
              <span className="shrink-0 text-xs text-zinc-500 tabular">
                {f.covered} of {pluralize(f.lines, 'changed line')} covered
              </span>
            </div>
            <Lines report={r} path={f.path} ranges={f.missed} />
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

type TreeFile = NonNullable<CoverageDetail['tree']>[number];

interface Entry extends CoverageTotals {
  /** File path, or folder path ending in `/`. */
  path: string;
  label: string;
  files: number;
  change: number | null;
}

/** Files and folders directly in `dir` (`''` or ending in `/`). Folders that hold nothing but one folder are shown as one. */
function entriesOf(tree: TreeFile[], dir: string): Entry[] {
  const folders = new Map<string, TreeFile[]>();
  const out: Entry[] = [];
  for (const f of tree) {
    if (!f.path.startsWith(dir)) continue;
    const rest = f.path.slice(dir.length);
    const slash = rest.indexOf('/');
    if (slash < 0) out.push({ ...f, label: rest, files: 1 });
    else {
      const key = rest.slice(0, slash + 1);
      const list = folders.get(key);
      if (list) list.push(f);
      else folders.set(key, [f]);
    }
  }
  for (const [name, files] of folders) {
    let path = dir + name;
    for (;;) {
      const next = files[0]!.path.slice(path.length).split('/');
      if (next.length < 2 || !files.every((f) => f.path.startsWith(`${path}${next[0]}/`))) break;
      path += `${next[0]}/`;
    }
    out.push({
      path,
      label: path.slice(dir.length),
      files: files.length,
      lines: files.reduce((n, f) => n + f.lines, 0),
      covered: files.reduce((n, f) => n + f.covered, 0),
      change: null,
    });
  }
  return out;
}

const SORTS = {
  missing: { label: 'Most uncovered lines', fn: (a: Entry, b: Entry) => uncovered(b) - uncovered(a) || a.path.localeCompare(b.path) },
  percent: { label: 'Lowest coverage', fn: (a: Entry, b: Entry) => (percentOf(a) ?? 101) - (percentOf(b) ?? 101) || uncovered(b) - uncovered(a) },
  name: { label: 'Name', fn: (a: Entry, b: Entry) => Number(b.path.endsWith('/')) - Number(a.path.endsWith('/')) || a.path.localeCompare(b.path) },
};
type Sort = keyof typeof SORTS;

/** Where to start: repositories often keep all their code in one folder. */
function rootOf(tree: TreeFile[]): string {
  const [only, ...others] = entriesOf(tree, '');
  return only && !others.length && only.path.endsWith('/') ? only.path : '';
}

function Files({ tree, onOpen }: { tree: TreeFile[]; onOpen: (path: string) => void }) {
  const [q, setQ] = useState('');
  const [dir, setDir] = useState(() => rootOf(tree));
  const [sort, setSort] = useState<Sort>('missing');
  const [limit, setLimit] = useState(SHOWN);
  const needle = q.trim().toLowerCase();
  const entries = useMemo(
    () => (needle ? tree.filter((f) => f.path.toLowerCase().includes(needle)).map((f) => ({ ...f, label: f.path, files: 1 })) : entriesOf(tree, dir)).sort(SORTS[sort].fn),
    [tree, dir, needle, sort],
  );
  const steps = dir.split('/').filter(Boolean);
  const go = (path: string) => {
    if (path.endsWith('/')) {
      setDir(path);
      setLimit(SHOWN);
    } else onOpen(path);
  };

  return (
    <SectionCard
      title="Files"
      bodyClassName="p-0"
      actions={
        <>
          <SearchInput value={q} onChange={setQ} placeholder="Find a file" className="sm:w-44" />
          <Select
            aria-label="Sort by"
            className="w-52"
            value={sort}
            onChange={(e) => setSort(e.target.value as Sort)}
            options={(Object.keys(SORTS) as Sort[]).map((value) => ({ value, label: SORTS[value].label }))}
          />
        </>
      }
    >
      {!needle && dir && (
        <nav aria-label="Folder" className="flex flex-wrap items-center gap-1 border-b border-zinc-800/60 px-4 py-2 font-mono text-xs">
          <button type="button" className="focus-ring cursor-pointer rounded text-accent-300 hover:underline" onClick={() => setDir('')}>
            All files
          </button>
          {steps.map((s, i) => (
            <span key={i} className="flex items-center gap-1 text-zinc-600">
              /
              {i === steps.length - 1 ? (
                <span className="text-zinc-300">{s}</span>
              ) : (
                <button type="button" className="focus-ring cursor-pointer rounded text-accent-300 hover:underline" onClick={() => setDir(`${steps.slice(0, i + 1).join('/')}/`)}>
                  {s}
                </button>
              )}
            </span>
          ))}
        </nav>
      )}
      <Table>
        <THead>
          <TH>Name</TH>
          <TH>Coverage</TH>
          <TH className="text-right">Uncovered</TH>
          <TH priority={2} className="text-right">
            Change
          </TH>
        </THead>
        <tbody>
          {entries.slice(0, limit).map((e) => (
            <TR key={e.path} onClick={() => go(e.path)}>
              <TD className="max-w-0 w-full">
                <button type="button" onClick={(ev) => (ev.stopPropagation(), go(e.path))} className="focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded text-left font-mono text-xs text-zinc-200 hover:text-accent-200">
                  {e.path.endsWith('/') ? <Folder className="size-3.5 shrink-0 text-zinc-500" /> : <FileCode2 className="size-3.5 shrink-0 text-zinc-500" />}
                  <span className="truncate" title={e.path}>
                    {e.label.replace(/\/$/, '')}
                  </span>
                  {e.files > 1 && <span className="shrink-0 font-sans text-[11px] text-zinc-500">{e.files} files</span>}
                </button>
              </TD>
              <TD>
                <CoverageBar of={e} />
              </TD>
              <TD className="text-right text-xs text-zinc-300 tabular">{uncovered(e).toLocaleString()}</TD>
              <TD priority={2} className="text-right">
                <Change value={e.change} />
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {!entries.length && <EmptyState compact title="No file matches" />}
      {entries.length > limit && (
        <div className="flex justify-center border-t border-zinc-800/60 p-2">
          <Button size="xs" variant="ghost" onClick={() => setLimit((n) => n + 5 * SHOWN)}>
            Show more of {entries.length.toLocaleString()}
          </Button>
        </div>
      )}
    </SectionCard>
  );
}

function OtherReports({ report: r }: { report: CoverageDetail }) {
  const reports = useCoverageReports(r.repo);
  const others = reports.data?.filter((x) => x.id !== r.id).slice(0, 10) ?? [];
  if (!others.length) return null;
  return (
    <SectionCard title="Other commits" bodyClassName="p-0">
      <ul className="divide-y divide-zinc-800/60">
        {others.map((x) => (
          <li key={x.id}>
            <Link to={`/quality/coverage/${x.id}`} className="focus-ring flex items-center gap-3 px-4 py-2 transition-colors hover:bg-zinc-800/25">
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-xs text-zinc-200">
                  {shortSha(x.sha)} <span className="text-zinc-500">{x.pr ? `#${x.pr}` : x.branch}</span>
                </span>
                <RelativeTime value={x.updatedAt} className="text-[11px] text-zinc-500" />
              </span>
              <CoverageBar of={x} />
            </Link>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function FileDrawer({ report, path, onClose }: { report: CoverageDetail; path: string; onClose: () => void }) {
  const file = useCoverageFile(report.id, path);
  return (
    <Drawer open onClose={onClose} size="lg" title={<span className="font-mono text-sm break-all">{path}</span>} description={`${report.repo} at ${shortSha(report.sha)}`}>
      <QueryState query={file}>{(f) => <FileView report={report} file={f} />}</QueryState>
    </Drawer>
  );
}

const overlap = (ranges: LineRanges, with_: LineRanges): LineRanges =>
  ranges.flatMap(([a, b]) => with_.flatMap(([x, y]): LineRanges => (Math.max(a, x) <= Math.min(b, y) ? [[Math.max(a, x), Math.min(b, y)]] : [])));

function FileView({ report, file: f }: { report: CoverageDetail; file: CoverageFile }) {
  const changedMissing = overlap(f.miss, f.changed);
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3">
        <CoverageBar of={f} />
        <span className="text-xs text-zinc-500">
          {f.covered.toLocaleString()} of {pluralize(f.lines, 'line')} covered
        </span>
        {f.url && (
          <a href={f.url} target="_blank" rel="noreferrer" className="focus-ring ml-auto inline-flex items-center gap-1 rounded text-xs text-accent-300 hover:underline">
            Open the file <ExternalLink className="size-3" />
          </a>
        )}
      </div>
      <FileMap file={f} />
      {changedMissing.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <h3 className="text-xs font-medium text-zinc-300">Changed here and not covered</h3>
          <Lines report={report} path={f.path} ranges={changedMissing} max={60} />
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <h3 className="text-xs font-medium text-zinc-300">Lines no test runs</h3>
        {f.miss.length ? <Lines report={report} path={f.path} ranges={f.miss} max={120} /> : <p className="text-xs text-emerald-400">None. Tests run every line of this file.</p>}
      </div>
    </div>
  );
}

/** The file from its first to its last line: covered, uncovered, and what this commit changed. */
function FileMap({ file: f }: { file: CoverageFile }) {
  const last = Math.max(1, ...[f.hit, f.miss, f.changed].map((r) => r.at(-1)?.[1] ?? 0));
  const bars = (ranges: LineRanges, className: string, y: number, h: number) =>
    ranges.map(([a, b]) => <rect key={`${className}${a}`} className={className} x={((a - 1) / last) * 1000} width={Math.max(1.5, ((b - a + 1) / last) * 1000)} y={y} height={h} />);
  return (
    <figure className="flex flex-col gap-1.5">
      <svg viewBox="0 0 1000 24" preserveAspectRatio="none" className="h-6 w-full overflow-hidden rounded-md bg-zinc-800/50" role="img" aria-label="Covered and uncovered lines of the file">
        {bars(f.hit, 'fill-emerald-500/60', 0, 24)}
        {bars(f.miss, 'fill-rose-500/80', 0, 24)}
        {bars(f.changed, 'fill-accent-400', 20, 4)}
      </svg>
      <figcaption className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-[11px] text-zinc-500">
        <span className="flex flex-wrap gap-x-3">
          <Key className="bg-emerald-500/60">covered</Key>
          <Key className="bg-rose-500/80">not covered</Key>
          {f.changed.length > 0 && <Key className="bg-accent-400">changed by this commit</Key>}
        </span>
        <span className="tabular">lines 1–{last.toLocaleString()}</span>
      </figcaption>
    </figure>
  );
}

function Key({ className, children }: { className: string; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={clsx('size-2 rounded-xs', className)} />
      {children}
    </span>
  );
}
