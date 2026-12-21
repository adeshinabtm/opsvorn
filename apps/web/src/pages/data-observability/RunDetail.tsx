import { clsx } from 'clsx';
import { AlertOctagon, Braces, ChevronRight, Code2, Cpu, GitFork, ListChecks, Route, Waypoints } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { jobShortName, type DataRunDetail } from '@shared/dataobs';
import { CodeBlock, CopyButton, DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge, Button, ButtonLink, Card, type BadgeTone } from '../../components/ui';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useDataRun, useRunEvents } from './api';
import { Gantt } from './charts';
import { DatasetRefList, json } from './parts';
import { AssertionBadge, BASE, DataNav, DatasetLink, fmtMs, IntegrationIcon, jobPath, lineagePath, noun, RUN_STATE_META, runPath, RunStateBadge } from './util';

export default function RunDetail() {
  const { id = '' } = useParams();
  const run = useDataRun(id);
  useDocumentTitle(run.data ? `Run of ${run.data.run.jobName}` : 'Run');
  return (
    <QueryState
      query={run}
      loading={
        <>
          <PageHeader title="Run" back={{ to: `${BASE}/jobs`, label: 'Jobs' }} />
          <DataNav />
        </>
      }
    >
      {(d) => <RunBody d={d} />}
    </QueryState>
  );
}

const EVENT_TONE: Record<string, BadgeTone> = { START: 'sky', RUNNING: 'sky', COMPLETE: 'emerald', FAIL: 'rose', ABORT: 'amber' };

function RunBody({ d }: { d: DataRunDetail }) {
  const { run, job, parent } = d;
  const [now] = useState(() => Date.now());
  const start = run.startedAt ? Date.parse(run.startedAt) : Math.min(now, ...d.gantt.flatMap((r) => r.bars.map((b) => b.start)));
  const end = run.endedAt ? Date.parse(run.endedAt) : now;
  const timeline = d.gantt.length > 1 || (d.gantt.length === 1 && d.gantt[0].jobId !== run.jobId);
  const critical = d.criticalPath.map((jobId) => d.gantt.find((r) => r.jobId === jobId)).filter((r) => r !== undefined);
  const failedTasks = d.gantt.filter((r) => r.state === 'failed');
  const retried = d.gantt.filter((r) => r.bars.length > 1).length;
  const parentJobName = parent ? parent.jobName : undefined;
  const engine = Object.entries(run.processingEngine).filter(([, v]) => v);
  const failedAssertions = d.assertions.filter((a) => a.status === 'fail' || a.status === 'error').length;
  return (
    <>
      <PageHeader
        icon={<IntegrationIcon integration={run.integration} />}
        back={parent ? { to: runPath(parent.id), label: `${jobShortName(parent.jobName)} run` } : { to: jobPath(job.id), label: jobShortName(job.name) }}
        title={
          <span>
            {jobShortName(run.jobName, parentJobName)}
            <span className="ml-2 text-base font-normal text-zinc-500">run</span>
          </span>
        }
        meta={
          <>
            <RunStateBadge state={run.state} />
            {run.attempt > 1 && <Badge tone="amber">attempt {run.attempt}</Badge>}
            {run.synthetic && (
              <Badge tone="slate" title="The producer reported only task events; this run was assembled from them.">
                assembled from tasks
              </Badge>
            )}
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-zinc-500">
              {run.runId}
              <CopyButton text={run.runId} size="xs" />
            </span>
          </>
        }
        actions={
          <>
            <ButtonLink to={jobPath(job.id)} size="sm" icon={<Route />}>
              Job
            </ButtonLink>
            <ButtonLink to={lineagePath(`job:${job.id}`)} size="sm" icon={<GitFork />}>
              Lineage
            </ButtonLink>
            {run.traceId && (
              <ButtonLink to={`/apm/traces/${run.traceId}${run.spanId ? `?span=${run.spanId}` : ''}`} size="sm" variant="primary" icon={<Waypoints />}>
                View trace
              </ButtonLink>
            )}
          </>
        }
      />
      <DataNav />
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label="Started" value={run.startedAt ? formatDateTime(run.startedAt, { second: '2-digit' }) : '—'} sub={<RelativeTime value={run.startedAt} />} />
          <Stat
            label="Duration"
            value={fmtMs(run.durationMs ?? (run.state === 'running' && run.startedAt ? now - Date.parse(run.startedAt) : null))}
            sub={run.endedAt ? `Ended ${formatDateTime(run.endedAt, { second: '2-digit' })}` : run.state === 'running' ? 'Still running' : undefined}
            tone={run.state === 'failed' ? 'rose' : 'neutral'}
          />
          <Stat
            label={timeline ? 'Tasks' : 'Scheduled for'}
            value={timeline ? formatNumber(d.gantt.length) : run.nominalStart ? formatDateTime(run.nominalStart) : '—'}
            sub={
              timeline
                ? [failedTasks.length ? `${failedTasks.length} failed` : '', retried ? `${retried} retried` : ''].filter(Boolean).join(', ') || 'All succeeded'
                : undefined
            }
            tone={failedTasks.length ? 'rose' : 'neutral'}
          />
          <Stat
            label="Data quality"
            value={d.assertions.length ? `${d.assertions.length - failedAssertions} / ${d.assertions.length}` : '—'}
            sub={d.assertions.length ? `${failedAssertions} failing ${noun(failedAssertions, 'assertion')}` : 'No assertions reported'}
            tone={failedAssertions ? 'rose' : d.assertions.length ? 'emerald' : 'neutral'}
          />
        </div>

        {run.errorMessage && (
          <Card className="border-rose-500/30 bg-rose-500/[0.04]">
            <div className="flex items-start gap-3 p-4">
              <AlertOctagon className="mt-0.5 size-4 shrink-0 text-rose-400" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-rose-200">This run failed</div>
                <pre className="mt-1 font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap text-rose-100/90">{run.errorMessage}</pre>
                {failedTasks.length > 0 && failedTasks[0].jobId !== run.jobId && (
                  <div className="mt-2 text-xs text-zinc-400">
                    Failed {pluralize(failedTasks.length, 'task')}:{' '}
                    {failedTasks.map((t, i) => (
                      <span key={t.jobId}>
                        {i > 0 && ', '}
                        <Link to={runPath(t.bars[t.bars.length - 1].id)} className="font-mono text-rose-300 hover:text-rose-200">
                          {t.label}
                        </Link>
                      </span>
                    ))}
                  </div>
                )}
                {run.errorStack && <CodeBlock code={run.errorStack} label="stack trace" className="mt-3" />}
              </div>
            </div>
          </Card>
        )}

        {timeline && (
          <SectionCard
            title="Task timeline"
            icon={<ListChecks />}
            description={
              critical.length > 1 ? (
                <span className="inline-flex flex-wrap items-center gap-1">
                  Critical path:
                  {critical.map((r, i) => (
                    <span key={r.jobId} className="inline-flex items-center gap-1">
                      {i > 0 && <ChevronRight className="size-3 text-zinc-600" />}
                      <span className="font-mono text-amber-200/90">{r.label}</span>
                    </span>
                  ))}
                </span>
              ) : (
                'Each task of this run. Click a bar to open that task run.'
              )
            }
            actions={<GanttLegend />}
          >
            <Gantt rows={d.gantt} start={start} end={end} />
          </SectionCard>
        )}

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          <SectionCard
            title="Inputs"
            description={d.ioFromTasks ? 'Datasets its tasks read that no task in this run wrote.' : 'Datasets read by this run.'}
            bodyClassName="p-0"
          >
            <DatasetRefList items={d.inputs} empty={d.ioFromTasks ? 'Its tasks only read datasets written within this run.' : 'No inputs reported.'} />
          </SectionCard>
          <SectionCard title="Outputs" description={d.ioFromTasks ? 'Datasets written by its tasks.' : 'Datasets written by this run.'} bodyClassName="p-0">
            <DatasetRefList items={d.outputs} empty="No outputs reported." />
          </SectionCard>
        </div>

        {d.assertions.length > 0 && (
          <SectionCard title="Assertions" description="Data quality results reported with this run (dbt tests, Great Expectations, Spark checks)." bodyClassName="p-0">
            <Table>
              <THead>
                <TH className="w-24">Result</TH>
                <TH>Assertion</TH>
                <TH>Dataset</TH>
                <TH>Column</TH>
                <TH className="text-right">Failing rows</TH>
                <TH>Message</TH>
              </THead>
              <tbody>
                {d.assertions.map((a) => (
                  <TR key={a.id}>
                    <TD>
                      <AssertionBadge status={a.status} />
                    </TD>
                    <TD className="max-w-[280px] truncate font-mono text-[12px] text-zinc-200" title={a.name}>
                      {a.name}
                    </TD>
                    <TD className="max-w-[220px] truncate">{a.datasetId && a.datasetName ? <DatasetLink id={a.datasetId} name={a.datasetName} /> : '—'}</TD>
                    <TD className="font-mono text-[12px] text-zinc-400">{a.column ?? '—'}</TD>
                    <TD className="tabular text-right text-zinc-300">{a.failures === null ? '—' : formatNumber(a.failures)}</TD>
                    <TD className="max-w-[320px] truncate text-xs text-zinc-400" title={a.message}>
                      {a.message || '—'}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </SectionCard>
        )}

        <RunEvents d={d} />

        {(engine.length > 0 || run.producer) && (
          <SectionCard title="Producer" icon={<Cpu />}>
            <DescriptionList
              items={[
                run.producer ? ['Producer', <span className="font-mono text-xs break-all">{run.producer}</span>] : null,
                ...engine.map(([k, v]): [ReactNode, ReactNode] => [k, <span className="font-mono text-xs">{v}</span>]),
                run.nominalStart ? ['Scheduled for', formatDateTime(run.nominalStart, { second: '2-digit' })] : null,
                run.traceId ? ['Trace', <span className="font-mono text-xs">{run.traceId}</span>] : null,
              ]}
            />
          </SectionCard>
        )}

        {job.sql && (
          <SectionCard title="SQL" icon={<Code2 />}>
            <CodeBlock code={job.sql} label="sql" wrap />
          </SectionCard>
        )}

        {Object.keys(run.facets).length > 0 && <Facets facets={run.facets} />}
      </div>
    </>
  );
}

function GanttLegend() {
  return (
    <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-500">
      {(['success', 'failed', 'running'] as const).map((s) => (
        <span key={s} className="inline-flex items-center gap-1.5">
          <span className={clsx('h-2 w-3 rounded-sm', RUN_STATE_META[s].bar)} />
          {RUN_STATE_META[s].label}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2 w-3 rounded-sm bg-zinc-400 opacity-45" />
        Earlier attempt
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2 w-3 rounded-sm bg-zinc-600 ring-2 ring-amber-300/80" />
        Critical path
      </span>
    </div>
  );
}

function RunEvents({ d }: { d: DataRunDetail }) {
  const [raw, setRaw] = useState(false);
  const events = useRunEvents(d.run.id, raw);
  if (!d.events.length && d.run.synthetic) return null;
  return (
    <SectionCard
      title="Events"
      icon={<Braces />}
      description="The OpenLineage events Opsvorn received for this run."
      actions={
        <Button size="xs" variant={raw ? 'secondary' : 'ghost'} onClick={() => setRaw((v) => !v)}>
          {raw ? 'Hide payloads' : 'Show payloads'}
        </Button>
      }
      bodyClassName="p-0"
    >
      {!raw ? (
        d.events.length ? (
          <ol className="divide-y divide-zinc-800/60">
            {d.events.map((e, i) => (
              <li key={`${e.eventTime}-${i}`} className="flex items-center gap-3 px-4 py-2 text-xs">
                <Badge tone={EVENT_TONE[e.eventType] ?? 'neutral'} className="w-24 justify-center">
                  {e.eventType || 'OTHER'}
                </Badge>
                <span className="tabular text-zinc-300">{formatDateTime(e.eventTime, { second: '2-digit' })}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-600" title={e.producer}>
                  {e.producer}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <EmptyState compact title="No events stored" description="Events for this run were pruned by retention." />
        )
      ) : (
        <QueryState query={events}>
          {(data) =>
            data.events.length ? (
              <div className="divide-y divide-zinc-800/60">
                {data.events.map((e) => (
                  <RawEvent key={e.id} type={e.eventType} time={e.eventTime} payload={e.payload} />
                ))}
              </div>
            ) : (
              <EmptyState compact title="No events stored" />
            )
          }
        </QueryState>
      )}
    </SectionCard>
  );
}

function RawEvent({ type, time, payload }: { type: string | null; time: string; payload: unknown }) {
  const [open, setOpen] = useState(false);
  const text = useMemo(() => (open ? json(payload) : ''), [open, payload]);
  return (
    <div className="px-4 py-2">
      <button type="button" className="flex w-full cursor-pointer items-center gap-3 text-left text-xs" onClick={() => setOpen((v) => !v)}>
        <ChevronRight className={clsx('size-3.5 text-zinc-500 transition-transform', open && 'rotate-90')} />
        <Badge tone={EVENT_TONE[type ?? ''] ?? 'neutral'}>{type || 'OTHER'}</Badge>
        <span className="tabular text-zinc-300">{formatDateTime(time, { second: '2-digit' })}</span>
      </button>
      {open && <CodeBlock code={text} label="json" className="mt-2" />}
    </div>
  );
}

function Facets({ facets }: { facets: Record<string, unknown> }) {
  const [open, setOpen] = useState<string | null>(null);
  const keys = Object.keys(facets).sort();
  return (
    <SectionCard title="Run facets" description="Extra context the producer attached to this run." bodyClassName="p-0">
      <ul className="divide-y divide-zinc-800/60">
        {keys.map((k) => (
          <li key={k} className="px-4 py-2">
            <button type="button" className="flex w-full cursor-pointer items-center gap-2 text-left" onClick={() => setOpen((v) => (v === k ? null : k))}>
              <ChevronRight className={clsx('size-3.5 text-zinc-500 transition-transform', open === k && 'rotate-90')} />
              <span className="font-mono text-[12px] text-zinc-200">{k}</span>
            </button>
            {open === k && <CodeBlock code={json(facets[k])} label="json" className="mt-2" />}
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}
