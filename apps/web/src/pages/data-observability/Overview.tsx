import { AlarmClock, ArrowRight, BellRing, CircleAlert, Clock, DatabaseZap, FileDiff, PlugZap, Plus, Siren, Table2, Warehouse, Workflow } from 'lucide-react';
import { Link } from 'react-router';
import type { DataIssue, DataOverview, DataRunRow, SchemaChange } from '@shared/dataobs';
import { EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useDataOverview } from './api';
import { RunsByHourChart } from './charts';
import {
  BASE,
  DataNav,
  DataSeverityBadge,
  DatasetLink,
  entityLabel,
  fmtMs,
  fmtRate,
  IntegrationIcon,
  JobLink,
  noun,
  PlatformIcon,
  RUN_STATE_FILL,
  runPath,
  RunStateBadge,
  RunStrip,
} from './util';

export default function Overview() {
  useDocumentTitle('Data Observability');
  const overview = useDataOverview();
  return (
    <>
      <PageHeader
        icon={<DatabaseZap />}
        title="Data Observability"
        description="Pipelines, datasets and data quality from Airflow, dbt, Spark, Dagster and your warehouses, with lineage to show what breaks downstream."
        actions={
          <>
            <ButtonLink to={`${BASE}/setup`} icon={<PlugZap />} size="sm">
              Connect a pipeline
            </ButtonLink>
            <ButtonLink to={`${BASE}/monitors?new=job-failed`} variant="primary" icon={<Plus />} size="sm">
              New monitor
            </ButtonLink>
          </>
        }
      />
      <DataNav />
      <QueryState query={overview}>{(o) => (o.counts.jobs === 0 && o.counts.datasets === 0 ? <Welcome /> : <Body o={o} />)}</QueryState>
    </>
  );
}

function Welcome() {
  return (
    <Card>
      <EmptyState
        icon={<Workflow />}
        title="No pipelines yet"
        description="Send OpenLineage events from Airflow, dbt, Spark, Dagster or Flink, upload dbt artifacts, or connect a Postgres-compatible warehouse to start monitoring jobs and data quality."
        action={
          <>
            <ButtonLink to={`${BASE}/setup`} variant="primary" icon={<PlugZap />}>
              Set up OpenLineage
            </ButtonLink>
            <ButtonLink to={`${BASE}/warehouses`} icon={<Warehouse />}>
              Connect a warehouse
            </ButtonLink>
          </>
        }
      />
    </Card>
  );
}

function Body({ o }: { o: DataOverview }) {
  const c = o.counts;
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat
          label="Jobs"
          value={formatNumber(c.jobs)}
          sub={c.failingJobs ? `${c.failingJobs} failing` : 'none failing'}
          tone={c.failingJobs ? 'rose' : 'neutral'}
          icon={<Workflow />}
          to={`${BASE}/jobs${c.failingJobs ? '?state=failed' : ''}`}
        />
        <Stat
          label="Success rate (24h)"
          value={fmtRate(c.successRate24h)}
          sub={`${formatNumber(c.runs24h)} ${noun(c.runs24h, 'run')}`}
          tone={c.successRate24h === null ? 'neutral' : c.successRate24h >= 99 ? 'emerald' : c.successRate24h >= 90 ? 'amber' : 'rose'}
        />
        <Stat label="Failed runs (24h)" value={formatNumber(c.failedRuns24h)} tone={c.failedRuns24h ? 'rose' : 'neutral'} icon={<CircleAlert />} />
        <Stat label="Late jobs" value={formatNumber(c.lateJobs)} tone={c.lateJobs ? 'amber' : 'neutral'} icon={<AlarmClock />} />
        <Stat
          label="Datasets"
          value={formatNumber(c.datasets)}
          sub={c.staleDatasets ? `${c.staleDatasets} stale` : 'all fresh'}
          tone={c.staleDatasets ? 'amber' : 'neutral'}
          icon={<Table2 />}
          to={`${BASE}/datasets${c.staleDatasets ? '?health=stale' : ''}`}
        />
        <Stat label="Open issues" value={formatNumber(c.openIssues)} tone={c.openIssues ? 'rose' : 'emerald'} icon={<BellRing />} to={`${BASE}/issues`} />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-5">
        <SectionCard
          className="xl:col-span-3"
          title="Runs in the last 24 hours"
          description="Pipeline and standalone job runs by hour. Task runs count toward their pipeline's run."
          actions={
            <div className="flex items-center gap-3 text-[11px] text-zinc-500">
              <Legend color={RUN_STATE_FILL.success} label="Succeeded" />
              <Legend color={RUN_STATE_FILL.failed} label="Failed" />
              <Legend color={RUN_STATE_FILL.other} label="Other" />
            </div>
          }
        >
          <RunsByHourChart buckets={o.runsByHour} height={280} />
        </SectionCard>
        <SectionCard
          className="xl:col-span-2"
          title="Open issues"
          icon={<BellRing />}
          bodyClassName="p-0"
          actions={
            <Link to={`${BASE}/issues`} className="text-xs text-accent-300 hover:text-accent-200">
              View all
            </Link>
          }
        >
          {o.issues.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {o.issues.slice(0, 6).map((i) => (
                <IssueItem key={i.id} issue={i} />
              ))}
            </ul>
          ) : (
            <EmptyState compact icon={<BellRing />} title="No open issues" description="Monitors and warehouse checks are passing." />
          )}
        </SectionCard>
      </div>

      {o.incidents.length > 0 && (
        <SectionCard title="Incidents caused by data issues" icon={<Siren />} bodyClassName="p-0">
          <ul className="divide-y divide-zinc-800/60">
            {o.incidents.map((inc) => (
              <li key={inc.id}>
                <Link to={`/incidents/${inc.id}`} className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/30">
                  <Siren className="size-4 shrink-0 text-rose-300" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-zinc-100">{inc.title}</div>
                    {inc.alertSummary && <div className="truncate text-xs text-zinc-500">{inc.alertSummary}</div>}
                  </div>
                  <Badge tone={inc.status === 'resolved' ? 'emerald' : 'rose'} className="capitalize">
                    {inc.status}
                  </Badge>
                  <RelativeTime value={inc.createdAt} className="w-20 text-right text-xs text-zinc-500" />
                </Link>
              </li>
            ))}
          </ul>
        </SectionCard>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <SectionCard
          title="Failing jobs"
          icon={<CircleAlert />}
          bodyClassName="p-0"
          actions={
            <Link to={`${BASE}/jobs?state=failed`} className="text-xs text-accent-300 hover:text-accent-200">
              All failing
            </Link>
          }
        >
          {o.failing.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {o.failing.slice(0, 8).map((j) => (
                <li key={j.id} className="flex items-center gap-3 px-4 py-2.5">
                  <IntegrationIcon integration={j.integration} />
                  <div className="min-w-0 flex-1">
                    <JobLink id={j.id} name={j.name} className="block text-[13px]" />
                    <div className="text-xs text-zinc-500">
                      Last success <RelativeTime value={j.lastSuccessAt} fallback="never" />
                      {j.owner && <> · {j.owner}</>}
                    </div>
                  </div>
                  <RunStrip runs={j.recent} slots={14} className="hidden sm:flex" />
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact icon={<Workflow />} title="Nothing failing" description="The latest run of every job succeeded." />
          )}
        </SectionCard>
        <SectionCard title="Late jobs" icon={<Clock />} bodyClassName="p-0" description="Scheduled runs that did not start or finish on time.">
          {o.late.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {o.late.slice(0, 8).map(({ job, reason }) => (
                <li key={job.id} className="flex items-center gap-3 px-4 py-2.5">
                  <IntegrationIcon integration={job.integration} />
                  <div className="min-w-0 flex-1">
                    <JobLink id={job.id} name={job.name} className="block text-[13px]" />
                    <div className="truncate text-xs text-amber-300/90">{reason}</div>
                  </div>
                  {job.schedule && <span className="hidden font-mono text-[11px] text-zinc-500 sm:inline">{job.schedule}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact icon={<Clock />} title="Everything on time" description="No scheduled job is behind." />
          )}
        </SectionCard>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <SectionCard
          title="Stale datasets"
          icon={<Table2 />}
          bodyClassName="p-0"
          actions={
            <Link to={`${BASE}/datasets?sort=stale`} className="text-xs text-accent-300 hover:text-accent-200">
              By staleness
            </Link>
          }
        >
          {o.stale.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {o.stale.slice(0, 8).map((d) => (
                <li key={d.id} className="flex items-center gap-3 px-4 py-2.5">
                  <PlatformIcon platform={d.platform} />
                  <div className="min-w-0 flex-1">
                    <DatasetLink id={d.id} name={d.name} className="block" />
                    <div className="truncate text-xs text-zinc-500">{d.namespace}</div>
                  </div>
                  <div className="text-right text-xs">
                    <div className="text-amber-300">
                      <RelativeTime value={d.lastUpdatedAt} fallback="never updated" />
                    </div>
                    <div className="text-zinc-600">last write</div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact icon={<Table2 />} title="All datasets are fresh" description="Every dataset was written in the last 30 hours." />
          )}
        </SectionCard>
        <SectionCard title="Schema changes" icon={<FileDiff />} bodyClassName="p-0" description="The latest columns added, removed or retyped.">
          {o.schemaChanges.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {o.schemaChanges.slice(0, 8).map((s) => (
                <SchemaChangeItem key={s.id} change={s} />
              ))}
            </ul>
          ) : (
            <EmptyState compact icon={<FileDiff />} title="No schema changes" description="Schemas have been stable this week." />
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="Recent runs"
        bodyClassName="p-0"
        actions={
          <Link to={`${BASE}/jobs`} className="text-xs text-accent-300 hover:text-accent-200">
            All jobs
          </Link>
        }
      >
        <RecentRuns runs={o.recentRuns} />
      </SectionCard>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="size-2 rounded-sm" style={{ background: color }} />
      {label}
    </span>
  );
}

export function IssueItem({ issue: i }: { issue: DataIssue }) {
  const to = i.entityKind === 'job' && i.entityId ? `${BASE}/jobs/${i.entityId}` : i.entityKind === 'dataset' && i.entityId ? `${BASE}/datasets/${i.entityId}` : `${BASE}/issues`;
  return (
    <li>
      <Link to={to} className="block px-4 py-2.5 transition-colors hover:bg-zinc-800/30">
        <div className="flex items-center gap-2">
          <DataSeverityBadge severity={i.severity} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-100">{i.summary}</span>
          <RelativeTime value={i.openedAt} className="shrink-0 text-xs text-zinc-500" />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 pl-0.5 text-xs text-zinc-500">
          <span className="truncate font-mono text-[11px] text-zinc-400" title={i.entityName}>
            {entityLabel(i.entityKind, i.entityName)}
          </span>
          {i.impact && (i.impact.datasets > 0 || i.impact.jobs > 0) && (
            <span className="text-amber-300/90">
              Impacts {i.impact.datasets} {noun(i.impact.datasets, 'dataset')}, {i.impact.jobs} {noun(i.impact.jobs, 'job')}
            </span>
          )}
          {i.alertId !== null && <span className="text-rose-300">Paged</span>}
          {i.incidents.length > 0 && <span className="text-rose-300">{i.incidents.length} {noun(i.incidents.length, 'incident')}</span>}
        </div>
      </Link>
    </li>
  );
}

export function SchemaChangeItem({ change: s, showDataset = true }: { change: SchemaChange; showDataset?: boolean }) {
  return (
    <li className="px-4 py-2.5">
      <div className="flex items-center gap-2">
        {showDataset ? (
          <DatasetLink id={s.datasetId} name={s.datasetName} className="min-w-0 flex-1" />
        ) : (
          <span className="min-w-0 flex-1 text-[13px] text-zinc-300">
            v{s.fromVersion} → v{s.toVersion}
          </span>
        )}
        {s.breaking ? <Badge tone="rose">Breaking</Badge> : <Badge tone="sky">Additive</Badge>}
        <RelativeTime value={s.at} className="shrink-0 text-xs text-zinc-500" />
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1.5 font-mono text-[11px]">
        {s.removed.map((f) => (
          <span key={`r-${f.name}`} className="rounded bg-rose-500/10 px-1.5 py-0.5 text-rose-300 line-through decoration-rose-400/60">
            − {f.name}
          </span>
        ))}
        {s.retyped.map((f) => (
          <span key={`t-${f.name}`} className="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-300">
            ~ {f.name}: {f.from} → {f.to}
          </span>
        ))}
        {s.added.map((f) => (
          <span key={`a-${f.name}`} className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-300">
            + {f.name}
            {f.type ? `: ${f.type}` : ''}
          </span>
        ))}
      </div>
      {s.jobName && <div className="mt-1 text-[11px] text-zinc-600">by {s.jobName}</div>}
    </li>
  );
}

export function RecentRuns({ runs, showJob = true }: { runs: DataRunRow[]; showJob?: boolean }) {
  if (!runs.length) return <EmptyState compact title="No runs yet" description="Runs appear as soon as the first OpenLineage event arrives." />;
  return (
    <Table>
      <THead>
        <TH className="w-28">State</TH>
        {showJob && <TH>Job</TH>}
        <TH>Started</TH>
        <TH className="text-right">Duration</TH>
        <TH>Error</TH>
      </THead>
      <tbody>
        {runs.map((r) => (
          <TR key={r.id}>
            <TD>
              <Link to={runPath(r.id)} className="inline-flex">
                <RunStateBadge state={r.state} />
              </Link>
            </TD>
            {showJob && (
              <TD className="max-w-[320px]">
                <div className="flex min-w-0 items-center gap-2">
                  <IntegrationIcon integration={r.integration} />
                  <Link to={runPath(r.id)} className="truncate font-medium text-zinc-100 hover:text-accent-200" title={r.jobName}>
                    {r.jobName}
                  </Link>
                  {r.attempt > 1 && <Badge tone="amber">try {r.attempt}</Badge>}
                </div>
              </TD>
            )}
            <TD className="text-zinc-400">
              <RelativeTime value={r.startedAt} />
            </TD>
            <TD className="tabular text-right text-zinc-300">{fmtMs(r.durationMs)}</TD>
            <TD className="max-w-[360px]">
              {r.errorMessage ? (
                <span className="block truncate text-xs text-rose-300" title={r.errorMessage}>
                  {r.errorMessage}
                </span>
              ) : (
                <span className="text-xs text-zinc-700">—</span>
              )}
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

/** Small "see more" link used at the bottom of cards. */
export function MoreLink({ to, children }: { to: string; children: string }) {
  return (
    <Link to={to} className="inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
      {children} <ArrowRight className="size-3" />
    </Link>
  );
}
