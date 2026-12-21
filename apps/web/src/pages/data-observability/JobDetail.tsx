import { Activity, Clock, Code2, GitFork, ListTree, Pencil, Radar, RotateCcw, Workflow } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { jobShortName, type DataJobDetail, type DataRunRow } from '@shared/dataobs';
import { CodeBlock, DescriptionList, EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, SegmentedControl, TagInput, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { DATA_KEY, dataApi, useDataJob, useJobDurations, useJobFailures, useJobRuns, type JobPatch } from './api';
import { DurationChart } from './charts';
import { IssueTable } from './Issues';
import { JobTable } from './Jobs';
import { DatasetRefList, EntityMonitors, json } from './parts';
import {
  BASE,
  DataNav,
  fmtMs,
  fmtRate,
  IntegrationBadge,
  IntegrationIcon,
  integrationLabel,
  lineagePath,
  noun,
  Owner,
  RUN_STATE_META,
  runPath,
  RunStateBadge,
  Tags,
  useParam,
} from './util';

type Tab = 'runs' | 'tasks' | 'failures' | 'lineage' | 'code' | 'monitors';

export default function JobDetail() {
  const { id = '' } = useParams();
  const job = useDataJob(id);
  useDocumentTitle(job.data ? job.data.job.name : 'Job');
  return (
    <QueryState
      query={job}
      loading={
        <>
          <PageHeader title="Job" back={{ to: `${BASE}/jobs`, label: 'Jobs' }} />
          <DataNav />
        </>
      }
    >
      {(d) => <JobBody d={d} />}
    </QueryState>
  );
}

function JobBody({ d }: { d: DataJobDetail }) {
  const { job, parent, children, stats } = d;
  const canEdit = useCan('responder');
  const [editing, setEditing] = useState(false);
  const [tabRaw, setTab] = useParam('tab', 'runs');
  const tab = (['runs', 'tasks', 'failures', 'lineage', 'code', 'monitors'].includes(tabRaw) ? tabRaw : 'runs') as Tab;
  const durations = useJobDurations(job.id);
  const failures = useJobFailures(job.id);
  const hasCode = Boolean(job.sql || Object.keys(job.sourceCode).length || Object.keys(job.facets).length);
  const tabs: Array<{ value: Tab; label: string; count?: number | null }> = [
    { value: 'runs', label: 'Runs' },
    ...(children.length ? [{ value: 'tasks' as Tab, label: job.integration === 'dbt' ? 'Models and tests' : 'Tasks', count: children.length }] : []),
    { value: 'failures', label: 'Failures', count: failures.data?.groups.length ?? null },
    { value: 'lineage', label: 'Inputs and outputs', count: d.inputs.length + d.outputs.length },
    ...(hasCode ? [{ value: 'code' as Tab, label: job.sql ? 'SQL and facets' : 'Facets' }] : []),
    { value: 'monitors', label: 'Monitors', count: d.monitors.length },
  ];
  const lastRunDuration = job.recent.at(-1)?.durationMs ?? job.lastDurationMs;
  return (
    <>
      <PageHeader
        icon={<IntegrationIcon integration={job.integration} />}
        back={parent ? { to: `${BASE}/jobs/${parent.id}`, label: parent.name } : { to: `${BASE}/jobs`, label: 'Jobs' }}
        title={jobShortName(job.name, parent?.name)}
        description={job.description || undefined}
        meta={
          <>
            <IntegrationBadge integration={job.integration} />
            {job.jobType && <Badge tone="slate">{job.jobType.toLowerCase()}</Badge>}
            <RunStateBadge state={job.lastState} />
            <span className="font-mono text-[11px] text-zinc-500">{job.namespace}</span>
            {job.schedule && (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-zinc-400" title="Schedule (UTC)">
                <Clock className="size-3" />
                {job.schedule}
              </span>
            )}
            <span className="text-xs">
              <Owner owner={job.owner} />
            </span>
            <Tags tags={job.tags} />
          </>
        }
        actions={
          <>
            <ButtonLink to={lineagePath(`job:${job.id}`)} size="sm" icon={<GitFork />}>
              Lineage
            </ButtonLink>
            <ButtonLink to={`${BASE}/monitors?new=job-failed&entity=${job.id}`} size="sm" icon={<Radar />}>
              Monitor
            </ButtonLink>
            {canEdit && (
              <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
                Edit
              </Button>
            )}
          </>
        }
      />
      <DataNav />
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          <Stat
            label="Success rate"
            value={fmtRate(stats.successRate)}
            sub={`${formatNumber(stats.success)} of ${formatNumber(stats.success + stats.failed)} finished runs`}
            tone={stats.successRate === null ? 'neutral' : stats.successRate >= 99 ? 'emerald' : stats.successRate >= 90 ? 'amber' : 'rose'}
          />
          <Stat label="Median duration" value={fmtMs(stats.p50DurationMs)} sub={`p95 ${fmtMs(stats.p95DurationMs)}`} />
          <Stat
            label="Last run"
            value={<RelativeTime value={job.lastRunAt} fallback="never" />}
            sub={job.lastState ? `${RUN_STATE_META[job.lastState].label} in ${fmtMs(lastRunDuration)}` : undefined}
            tone={job.lastState === 'failed' ? 'rose' : 'neutral'}
          />
          <Stat label="Last success" value={<RelativeTime value={job.lastSuccessAt} fallback="never" />} sub={job.slaMinutes ? `SLA ${job.slaMinutes} min` : undefined} />
          <Stat
            label="Open issues"
            value={formatNumber(job.openIssues)}
            tone={job.openIssues ? 'rose' : 'emerald'}
            sub={`${d.monitors.length} ${noun(d.monitors.length, 'monitor')}`}
          />
        </div>

        <SectionCard
          title="Duration"
          icon={<Activity />}
          description="Each run against the expected band learned from earlier successful runs. Rings mark anomalies; click a point to open the run."
        >
          <QueryState query={durations}>
            {(data) =>
              data.points.length >= 2 ? (
                <DurationChart points={data.points} />
              ) : (
                <div className="py-10 text-center text-xs text-zinc-500">Duration trends appear after a few finished runs.</div>
              )
            }
          </QueryState>
        </SectionCard>

        <div>
          <Tabs<Tab> tabs={tabs} value={tab} onChange={(v) => setTab(v === 'runs' ? '' : v)} className="mb-4" />
          {tab === 'runs' && <JobRuns jobId={job.id} />}
          {tab === 'tasks' && (
            <Card className="overflow-hidden">
              <JobTable jobs={children} showParent={false} />
            </Card>
          )}
          {tab === 'failures' && (
            <QueryState query={failures}>
              {(data) =>
                data.groups.length ? (
                  <Card className="divide-y divide-zinc-800/60">
                    {data.groups.map((g) => (
                      <div key={g.fingerprint} className="px-4 py-3">
                        <div className="flex items-start gap-3">
                          <Badge tone="rose" className="mt-0.5 shrink-0">
                            {g.count}×
                          </Badge>
                          <pre className="min-w-0 flex-1 font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap text-rose-200/90">{g.message}</pre>
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 pl-11 text-xs text-zinc-500">
                          <span>
                            First <RelativeTime value={g.firstSeen} />, last <RelativeTime value={g.lastSeen} />
                          </span>
                          {g.jobs.length > 0 && <span className="truncate font-mono text-[11px]">{g.jobs.join(', ')}</span>}
                          {g.runIds[0] && (
                            <Link to={runPath(g.runIds[0])} className="text-accent-300 hover:text-accent-200">
                              Latest run
                            </Link>
                          )}
                        </div>
                      </div>
                    ))}
                  </Card>
                ) : (
                  <Card>
                    <EmptyState compact icon={<Workflow />} title="No failures in the last 14 days" description="Failed runs are grouped here by error message." />
                  </Card>
                )
              }
            </QueryState>
          )}
          {tab === 'lineage' && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              <SectionCard title="Inputs" description="Datasets this job reads." bodyClassName="p-0">
                <DatasetRefList items={d.inputs} empty="No inputs reported." />
              </SectionCard>
              <SectionCard
                title="Outputs"
                description="Datasets this job writes."
                bodyClassName="p-0"
                actions={
                  <ButtonLink to={lineagePath(`job:${job.id}`)} size="xs" icon={<GitFork />}>
                    Open graph
                  </ButtonLink>
                }
              >
                <DatasetRefList items={d.outputs} empty="No outputs reported." />
              </SectionCard>
            </div>
          )}
          {tab === 'code' && <JobCode d={d} />}
          {tab === 'monitors' && (
            <div className="space-y-5">
              <SectionCard title="Monitors" icon={<Radar />} bodyClassName="p-0">
                <EntityMonitors
                  monitors={d.monitors}
                  create={[
                    { template: 'job-failed', label: 'Alert on failure', entity: job.id },
                    { template: 'job-late', label: 'Alert when late', entity: job.id },
                    { template: 'job-duration', label: 'Alert on slow runs', entity: job.id },
                  ]}
                />
              </SectionCard>
              {d.issues.length > 0 && (
                <SectionCard title="Issues" bodyClassName="p-0">
                  <IssueTable issues={d.issues} showEntity={false} />
                </SectionCard>
              )}
            </div>
          )}
        </div>
      </div>
      {editing && <EditJob d={d} onClose={() => setEditing(false)} />}
    </>
  );
}

function JobRuns({ jobId }: { jobId: string }) {
  const [state, setState] = useParam('runs');
  const runs = useJobRuns(jobId, { limit: 100, state: (state || undefined) as DataRunRow['state'] | undefined });
  return (
    <div>
      <SegmentedControl
        size="sm"
        className="mb-3"
        value={state || 'all'}
        onChange={(v) => setState(v === 'all' ? '' : v)}
        options={[
          { value: 'all', label: 'All runs' },
          { value: 'failed', label: 'Failed' },
          { value: 'success', label: 'Succeeded' },
          { value: 'running', label: 'Running' },
        ]}
      />
      <QueryState query={runs}>
        {(data) =>
          data.runs.length ? (
            <Card className="overflow-hidden">
              <RunsTable runs={data.runs} />
            </Card>
          ) : (
            <Card>
              <EmptyState compact title="No runs" description={state ? 'No runs in this state.' : 'This job has not run yet.'} />
            </Card>
          )
        }
      </QueryState>
    </div>
  );
}

export function RunsTable({ runs }: { runs: DataRunRow[] }) {
  const navigate = useNavigate();
  const max = Math.max(1, ...runs.map((r) => r.durationMs ?? 0));
  const scheduled = runs.some((r) => r.nominalStart);
  return (
    <Table>
      <THead>
        <TH className="w-28">State</TH>
        <TH>Started</TH>
        <TH className="w-[200px]">Duration</TH>
        {scheduled && <TH>Scheduled for</TH>}
        <TH>Tasks</TH>
        <TH>Error</TH>
      </THead>
      <tbody>
        {runs.map((r) => (
          <TR key={r.id} onClick={() => navigate(runPath(r.id))}>
            <TD>
              <div className="flex items-center gap-1.5">
                <RunStateBadge state={r.state} />
                {r.attempt > 1 && <Badge tone="amber">try {r.attempt}</Badge>}
              </div>
            </TD>
            <TD className="whitespace-nowrap">
              <div className="text-zinc-200">{formatDateTime(r.startedAt)}</div>
              <div className="text-[11px] text-zinc-500">
                <RelativeTime value={r.startedAt} />
              </div>
            </TD>
            <TD>
              <div className="flex items-center gap-2">
                <div className="h-1.5 w-24 overflow-hidden rounded-full bg-zinc-800">
                  <div className={`h-full rounded-full ${RUN_STATE_META[r.state].bar}`} style={{ width: `${Math.max(2, ((r.durationMs ?? 0) / max) * 100)}%` }} />
                </div>
                <span className="tabular text-xs text-zinc-300">{fmtMs(r.durationMs)}</span>
              </div>
            </TD>
            {scheduled && <TD className="text-xs whitespace-nowrap text-zinc-400">{r.nominalStart ? formatDateTime(r.nominalStart) : '—'}</TD>}
            <TD className="text-xs text-zinc-400">
              {r.childCount > 0 ? (
                <span className="inline-flex items-center gap-1">
                  <ListTree className="size-3" />
                  {r.childCount}
                </span>
              ) : (
                '—'
              )}
            </TD>
            <TD className="max-w-[420px]">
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

function JobCode({ d }: { d: DataJobDetail }) {
  const { job } = d;
  const code = job.sourceCode.code ?? '';
  const location = Object.entries(job.sourceCode).filter(([k, v]) => k !== 'code' && k !== 'language' && v);
  const facets = useMemo(() => json(job.facets), [job.facets]);
  return (
    <div className="space-y-5">
      {job.sql && (
        <SectionCard title="SQL" icon={<Code2 />}>
          <CodeBlock code={job.sql} label="sql" wrap />
        </SectionCard>
      )}
      {(code || location.length > 0) && (
        <SectionCard title="Source code" icon={<Code2 />}>
          {location.length > 0 && (
            <DescriptionList items={location.map(([k, v]): [string, ReactNode] => [k, <span className="font-mono text-xs break-all">{v}</span>])} />
          )}
          {code && <CodeBlock code={code} label={job.sourceCode.language || 'source'} className={location.length ? 'mt-4' : undefined} />}
        </SectionCard>
      )}
      {Object.keys(job.facets).length > 0 && (
        <SectionCard title="Job facets" description="As reported by the producer (OpenLineage job facets).">
          <CodeBlock code={facets.length > 40_000 ? `${facets.slice(0, 40_000)}\n…` : facets} label="json" />
        </SectionCard>
      )}
    </div>
  );
}

type ManualField = 'description' | 'owner' | 'schedule' | 'tags';

function EditJob({ d, onClose }: { d: DataJobDetail; onClose: () => void }) {
  const { job } = d;
  const [owner, setOwner] = useState(job.owner);
  const [schedule, setSchedule] = useState(job.schedule ?? '');
  const [tags, setTags] = useState(job.tags);
  const [description, setDescription] = useState(job.description);
  const [expected, setExpected] = useState<number | null>(job.expectedEveryMinutes);
  const [sla, setSla] = useState<number | null>(job.slaMinutes);
  const [reset, setReset] = useState<ManualField[]>([]);
  const save = useAction((patch: JobPatch) => dataApi.updateJob(job.id, patch), { invalidate: [DATA_KEY], success: 'Job updated', onSuccess: onClose });
  const source = integrationLabel(job.integration);
  const resetAside = (f: ManualField) =>
    job.manual.includes(f) ? (
      <button
        type="button"
        className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-200"
        onClick={() => setReset((r) => (r.includes(f) ? r.filter((x) => x !== f) : [...r, f]))}
        title={`Edited in Opsvorn. Reset to let ${source} set this again.`}
      >
        <RotateCcw className="size-3" />
        {reset.includes(f) ? 'Keep my value' : `Use ${source}'s value`}
      </button>
    ) : undefined;
  const fromSource = (f: ManualField) => reset.includes(f);
  const submit = () => {
    const patch: JobPatch = {};
    if (reset.length) patch.reset = reset;
    if (!fromSource('owner') && owner !== job.owner) patch.owner = owner.trim();
    if (!fromSource('schedule') && schedule.trim() !== (job.schedule ?? '')) patch.schedule = schedule.trim() || null;
    if (!fromSource('tags') && tags.join('\n') !== job.tags.join('\n')) patch.tags = tags;
    if (!fromSource('description') && description !== job.description) patch.description = description;
    if (expected !== job.expectedEveryMinutes) patch.expectedEveryMinutes = expected;
    if (sla !== job.slaMinutes) patch.slaMinutes = sla;
    if (!Object.keys(patch).length) return onClose();
    save.mutate(patch);
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={`Edit ${jobShortName(job.name, d.parent?.name)}`}
      description={`Values you set here win over what ${source} reports, until you reset them.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormGrid>
          <Field label="Owner" hint="A team or person; shown on issues and in impact analysis." aside={resetAside('owner')}>
            <Input value={fromSource('owner') ? '' : owner} placeholder={fromSource('owner') ? `From ${source}` : 'data-platform'} disabled={fromSource('owner')} onChange={(e) => setOwner(e.target.value)} />
          </Field>
          <Field label="Schedule" hint="Cron in UTC (or @hourly, @daily). Used to detect late runs." aside={resetAside('schedule')}>
            <Input
              mono
              value={fromSource('schedule') ? '' : schedule}
              placeholder={fromSource('schedule') ? `From ${source}` : '0 2 * * *'}
              disabled={fromSource('schedule')}
              onChange={(e) => setSchedule(e.target.value)}
            />
          </Field>
          <Field label="Expected every" hint="Without a schedule: expect a run at least this often.">
            <NumberInput value={expected} onChange={setExpected} min={1} suffix="min" placeholder="—" />
          </Field>
          <Field label="SLA" hint="A run must finish this long after its scheduled start.">
            <NumberInput value={sla} onChange={setSla} min={1} suffix="min" placeholder="—" />
          </Field>
        </FormGrid>
        <Field label="Tags" aside={resetAside('tags')}>
          {fromSource('tags') ? <Input disabled placeholder={`From ${source}`} /> : <TagInput value={tags} onChange={setTags} />}
        </Field>
        <Field label="Description" aside={resetAside('description')}>
          <Textarea
            rows={3}
            value={fromSource('description') ? '' : description}
            placeholder={fromSource('description') ? `From ${source}` : 'What this job does'}
            disabled={fromSource('description')}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
      </div>
    </Modal>
  );
}
