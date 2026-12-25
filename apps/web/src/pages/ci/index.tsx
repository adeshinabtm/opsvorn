import { ChevronLeft, ChevronRight, FlaskConical, GitBranch, History, Plug, Timer, TriangleAlert, Workflow, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, Navigate, Route, Routes } from 'react-router';
import type { CiPipelineSummary } from '@shared/devtools';
import { ErrorState, LoadingState, PageHeader, Stat, Tabs } from '../../components/data';
import { MultiSelect, SearchInput, Toggle } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { formatPct } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useParam } from '../apm/util';
import { fmtSpan, useListParam, useSetParams, type ListParam } from '../delivery/parts';
import { useCiFacets, usePipelines, useRuns, useSlowJobs, type CiFilter } from './api';
import { SlowJobsTable } from './Jobs';
import { CI_STATUS, runPath } from './parts';
import { NoCiData, PipelinesTable, RunsTable } from './Pipelines';
import { RunPage } from './RunPage';
import { TestsTab } from './Tests';

type Tab = 'pipelines' | 'runs' | 'tests' | 'jobs';
const TABS: Array<{ value: Tab; label: string; icon: ReactNode }> = [
  { value: 'pipelines', label: 'Pipelines', icon: <Workflow /> },
  { value: 'runs', label: 'Runs', icon: <History /> },
  { value: 'tests', label: 'Tests', icon: <FlaskConical /> },
  { value: 'jobs', label: 'Slowest jobs', icon: <Timer /> },
];
const PRESETS = ['1h', '1d', '7d', '14d', '30d', '90d'];
const PAGE = 50;

function Filters({ tab, provider, repo, branch, status, pipeline, def }: { tab: Tab; provider: ListParam; repo: ListParam; branch: ListParam; status: ListParam; pipeline: ListParam; def: [string, (v: string | null) => void] }) {
  const facets = useCiFacets();
  const f = facets.data;
  const opts = (v: string[] | undefined) => (v ?? []).map((x) => ({ value: x, label: x }));
  const setParams = useSetParams();
  const testsOnly = tab === 'tests';
  const any = provider[0].length + repo[0].length + branch[0].length + status[0].length + pipeline[0].length > 0 || def[0] === '1';
  return (
    <div className="flex flex-wrap items-center gap-2">
      {!testsOnly && <MultiSelect className="w-44" options={(f?.providers ?? []).map((p) => ({ value: p, label: p }))} value={provider[0]} onChange={provider[1]} placeholder="All providers" />}
      <MultiSelect className="w-56" options={opts(f?.repos)} value={repo[0]} onChange={repo[1]} placeholder="All repositories" />
      {!testsOnly && (
        <>
          <MultiSelect className="w-48" options={opts(f?.branches)} value={branch[0]} onChange={branch[1]} placeholder="All branches" />
          <MultiSelect className="w-40" options={Object.entries(CI_STATUS).map(([value, m]) => ({ value, label: m.label }))} value={status[0]} onChange={status[1]} placeholder="Any status" />
          <Toggle size="sm" checked={def[0] === '1'} onChange={(v) => def[1](v ? '1' : null)} label="Default branch only" />
        </>
      )}
      {pipeline[0].map((p) => (
        <Badge key={p} tone="accent">
          Pipeline: {p}
          <button type="button" className="cursor-pointer text-accent-200/70 hover:text-zinc-50" aria-label={`Remove pipeline filter ${p}`} onClick={() => pipeline[1](pipeline[0].filter((x) => x !== p))}>
            <X className="size-3" />
          </button>
        </Badge>
      ))}
      {any && (
        <Button
          size="sm"
          variant="ghost"
          icon={<X />}
          onClick={() => setParams({ provider: null, repo: null, branch: null, status: null, pipeline: null, default: null })}
        >
          Clear
        </Button>
      )}
    </div>
  );
}

function BrokenBranches({ pipelines }: { pipelines: CiPipelineSummary[] }) {
  const broken = pipelines.filter((p) => p.lastRun.defaultBranch && p.lastRun.status === 'failed');
  if (!broken.length) return null;
  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/[0.06] px-4 py-3" data-testid="broken-default-branch">
      <span className="flex items-center gap-2 text-[13px] font-medium text-rose-200">
        <TriangleAlert className="size-4" />
        {broken.length === 1 ? 'The default branch is failing' : `${broken.length} pipelines are failing on the default branch`}
      </span>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {broken.map((p) => (
          <Link key={p.key} to={runPath(p.lastRun.id)} className="text-rose-200/90 hover:underline">
            {p.repo} · {p.pipeline} <span className="font-mono text-rose-300/70">{p.lastRun.branch}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}

function PipelinesTab({ filter, filtered, onPipeline }: { filter: CiFilter; filtered: boolean; onPipeline: (p: CiPipelineSummary) => void }) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q);
  const list = usePipelines({ ...filter, q: dq });
  const pipelines = list.data?.pipelines ?? [];
  const runs = pipelines.reduce((a, p) => a + p.runs, 0);
  const failures = pipelines.reduce((a, p) => a + p.failures, 0);
  const defaults = pipelines.filter((p) => p.successRate !== null && p.defaultBranch);
  const worst = [...pipelines].filter((p) => p.p95DurationMs !== null).sort((a, b) => b.p95DurationMs! - a.p95DurationMs!)[0];
  return (
    <div className="flex flex-col gap-3">
      {list.data && pipelines.length > 0 && (
        <>
          <BrokenBranches pipelines={pipelines} />
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Stat label="Pipelines" value={pipelines.length} sub={`${defaults.length} with default-branch runs`} icon={<Workflow />} />
            <Stat label="Runs" value={runs.toLocaleString()} sub="in the selected range" icon={<History />} />
            <Stat label="Failed runs" value={failures.toLocaleString()} sub={runs ? `${formatPct((failures / runs) * 100, 1)} of runs` : undefined} tone={failures ? 'rose' : 'emerald'} icon={<TriangleAlert />} />
            <Stat label="Slowest pipeline (p95)" value={worst ? fmtSpan(worst.p95DurationMs) : '—'} sub={worst ? `${worst.repo} · ${worst.pipeline}` : undefined} icon={<Timer />} />
          </div>
        </>
      )}
      <SearchInput value={q} onChange={setQ} placeholder="Search pipeline or repository…" className="sm:w-72" />
      <Card className="overflow-hidden">
        {list.isLoading ? (
          <LoadingState />
        ) : list.error ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : pipelines.length ? (
          <PipelinesTable pipelines={pipelines} onPipeline={onPipeline} />
        ) : (
          <NoCiData filtered={filtered || Boolean(dq)} />
        )}
      </Card>
    </div>
  );
}

function RunsTab({ filter, filtered }: { filter: CiFilter; filtered: boolean }) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q);
  const [page, setPage] = useState(0);
  const list = useRuns({ ...filter, q: dq, limit: PAGE, offset: page * PAGE });
  const total = list.data?.total ?? 0;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          value={q}
          onChange={(v) => {
            setQ(v);
            setPage(0);
          }}
          placeholder="Search commit, author, pipeline…"
          className="sm:w-72"
        />
        <span className="ml-auto text-xs text-zinc-500">{list.data ? `${total.toLocaleString()} run${total === 1 ? '' : 's'}` : ''}</span>
      </div>
      <Card className="overflow-hidden">
        {list.isLoading ? (
          <LoadingState />
        ) : list.error ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : list.data?.runs.length ? (
          <RunsTable runs={list.data.runs} />
        ) : (
          <NoCiData filtered={filtered || Boolean(dq)} />
        )}
      </Card>
      {total > PAGE && (
        <div className="flex items-center justify-end gap-2 text-xs text-zinc-500">
          {page * PAGE + 1}–{Math.min(total, (page + 1) * PAGE)} of {total.toLocaleString()}
          <Button size="sm" variant="secondary" icon={<ChevronLeft />} disabled={page === 0} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <Button size="sm" variant="secondary" icon={<ChevronRight />} disabled={(page + 1) * PAGE >= total} onClick={() => setPage(page + 1)}>
            Next
          </Button>
        </div>
      )}
    </div>
  );
}

function JobsTab({ filter, filtered }: { filter: CiFilter; filtered: boolean }) {
  const jobs = useSlowJobs({ ...filter, limit: 100 });
  return (
    <Card className="overflow-hidden">
      {jobs.isLoading ? <LoadingState /> : jobs.error ? <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} /> : jobs.data?.length ? <SlowJobsTable jobs={jobs.data} /> : <NoCiData filtered={filtered} />}
    </Card>
  );
}

function CiHome() {
  useDocumentTitle('CI Visibility');
  const range = useTimeRange('7d');
  const [tabRaw, setTab] = useParam('tab', 'pipelines');
  const tab = (TABS.some((t) => t.value === tabRaw) ? tabRaw : 'pipelines') as Tab;
  const provider = useListParam('provider');
  const repo = useListParam('repo');
  const branch = useListParam('branch');
  const status = useListParam('status');
  const pipeline = useListParam('pipeline');
  const def = useParam('default');
  const setParams = useSetParams();
  const filter: CiFilter = {
    from: range.from,
    to: range.to,
    provider: provider[0],
    repo: repo[0],
    branch: branch[0],
    status: status[0],
    pipeline: pipeline[0],
    defaultBranch: def[0] === '1',
  };
  const filtered = Boolean(provider[0].length || repo[0].length || branch[0].length || status[0].length || pipeline[0].length || def[0] === '1');
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        className="mb-0!"
        icon={<GitBranch />}
        title="CI Visibility"
        description="Pipelines, jobs and tests from every CI provider: what is failing, what is flaky and where build time goes."
        actions={
          <>
            {tab !== 'tests' && <TimeRangePicker value={range} presets={PRESETS} />}
            <ButtonLink to="/data-sources/devtools" icon={<Plug />}>
              Connect CI
            </ButtonLink>
          </>
        }
      />
      <Tabs tabs={TABS} value={tab} onChange={(v) => setTab(v)} />
      <Filters tab={tab} provider={provider} repo={repo} branch={branch} status={status} pipeline={pipeline} def={def} />
      {tab === 'pipelines' && (
        <PipelinesTab
          filter={filter}
          filtered={filtered}
          onPipeline={(p) => setParams({ repo: p.repo, pipeline: p.pipeline, tab: 'runs' })}
        />
      )}
      {tab === 'runs' && <RunsTab filter={filter} filtered={filtered} />}
      {tab === 'tests' && <TestsTab repo={repo[0]} />}
      {tab === 'jobs' && <JobsTab filter={filter} filtered={filtered} />}
    </div>
  );
}

export default function CiPage() {
  return (
    <Routes>
      <Route index element={<CiHome />} />
      <Route path="runs/:id" element={<RunPage />} />
      <Route path="*" element={<Navigate to="/ci" replace />} />
    </Routes>
  );
}
