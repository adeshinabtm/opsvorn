import clsx from 'clsx';
import { AlarmClock, CircleCheck, Clock, FolderKanban, Inbox, TrendingUp } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { CASE_PRIORITIES, formatSlaDuration, type CaseAnalytics, type CasePriority, type CaseSourceKind } from '@shared/cases';
import { AXIS_PROPS, BAR_CURSOR, CHART_COLORS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Avatar } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { pluralize } from '../../lib/format';
import { useCaseAnalytics, useCaseProjects } from './api';
import { CasesHeader, PRIORITY_COLOR } from './common';

const RANGES = [
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
  { value: '365', label: '1y' },
];

const SOURCE_LABEL: Record<CaseSourceKind, string> = {
  manual: 'Manual',
  alert: 'Alerts',
  signal: 'Security signals',
  finding: 'Findings',
  incident: 'Incident follow-ups',
  rule: 'Automation',
  api: 'API',
  jira: 'Jira',
  servicenow: 'ServiceNow',
  slack: 'Slack',
};

const dur = (ms: number | null | undefined) => (ms === null || ms === undefined ? '—' : formatSlaDuration(ms));
const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const pct = (met: number, missed: number) => (met + missed ? Math.round((met / (met + missed)) * 100) : null);

function Empty({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('flex items-center justify-center rounded-md border border-dashed border-zinc-800 text-xs text-zinc-500', className)}>{children}</div>;
}

function Throughput({ a }: { a: CaseAnalytics }) {
  const rows = a.weeks.map((w) => ({ ...w, label: shortDay(w.week) }));
  if (!rows.some((r) => r.created || r.closed)) return <Empty className="h-56">No cases opened or closed in this range</Empty>;
  return (
    <div className="h-56">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <BarChart data={rows} barGap={2} barCategoryGap="22%" margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="label" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={16} />
          <YAxis {...AXIS_PROPS} width={40} allowDecimals={false} />
          <Tooltip
            cursor={BAR_CURSOR}
            content={(p) => <ChartTooltip props={p} title={(_l, payload) => `Week of ${shortDay((payload as { week: string }).week)}`} />}
          />
          <Bar dataKey="created" name="Opened" fill={CHART_COLORS[0]} radius={[2, 2, 0, 0]} isAnimationActive={false} />
          <Bar dataKey="closed" name="Closed" fill={CHART_COLORS[1]} radius={[2, 2, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function MttrByPriority({ a }: { a: CaseAnalytics }) {
  const rows = CASE_PRIORITIES.map((p) => {
    const r = a.mttr.byPriority.find((x) => x.priority === p);
    return { priority: p, hours: r?.medianMs ? +(r.medianMs / 3_600_000).toFixed(2) : 0, medianMs: r?.medianMs ?? null, meanMs: r?.meanMs ?? null, closed: r?.closed ?? 0 };
  });
  if (!rows.some((r) => r.closed)) return <Empty className="h-56">Nothing closed in this range</Empty>;
  return (
    <div className="h-56">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <BarChart data={rows} layout="vertical" margin={{ top: 4, right: 12, left: -8, bottom: 0 }} barCategoryGap="24%">
          <CartesianGrid {...GRID_PROPS} horizontal={false} vertical />
          <XAxis type="number" {...AXIS_PROPS} tickFormatter={(v: number) => formatSlaDuration(v * 3_600_000)} />
          <YAxis type="category" dataKey="priority" {...AXIS_PROPS} width={36} />
          <Tooltip
            cursor={BAR_CURSOR}
            content={(p) => {
              const row = p.payload?.[0]?.payload as (typeof rows)[number] | undefined;
              if (!p.active || !row) return null;
              return (
                <div className="min-w-44 rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 text-xs shadow-2xl shadow-black/60">
                  <div className="mb-1 font-medium text-zinc-200">{row.priority}</div>
                  <div className="flex justify-between gap-4 text-zinc-400">
                    Median <span className="tabular text-zinc-100">{dur(row.medianMs)}</span>
                  </div>
                  <div className="flex justify-between gap-4 text-zinc-400">
                    Mean <span className="tabular text-zinc-100">{dur(row.meanMs)}</span>
                  </div>
                  <div className="flex justify-between gap-4 text-zinc-400">
                    Closed <span className="tabular text-zinc-100">{row.closed}</span>
                  </div>
                </div>
              );
            }}
          />
          <Bar
            dataKey="hours"
            name="Median"
            radius={[0, 3, 3, 0]}
            isAnimationActive={false}
            shape={(props: unknown) => {
              const { x, y, width, height, payload } = props as { x: number; y: number; width: number; height: number; payload: { priority: CasePriority } };
              return <rect x={x} y={y} width={Math.max(0, width)} height={height} rx={3} fill={PRIORITY_COLOR[payload.priority]} fillOpacity={0.85} />;
            }}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function SlaCompliance({ a }: { a: CaseAnalytics }) {
  const rows = [
    { label: 'First response', ...a.sla.response },
    { label: 'Resolution', ...a.sla.resolution },
  ];
  return (
    <div className="flex flex-col gap-5">
      {rows.map((r) => {
        const p = pct(r.met, r.missed);
        return (
          <div key={r.label} className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[13px] text-zinc-300">{r.label}</span>
              <span className={clsx('tabular text-2xl font-semibold', p === null ? 'text-zinc-600' : p >= 95 ? 'text-emerald-300' : p >= 80 ? 'text-amber-300' : 'text-rose-300')}>
                {p === null ? '—' : `${p}%`}
              </span>
            </div>
            <div className="flex h-2 overflow-hidden rounded-full bg-zinc-800">
              {r.met + r.missed > 0 && (
                <>
                  <div className="h-full bg-emerald-400/80" style={{ width: `${(r.met / (r.met + r.missed)) * 100}%` }} />
                  <div className="h-full bg-rose-400/80" style={{ width: `${(r.missed / (r.met + r.missed)) * 100}%` }} />
                </>
              )}
            </div>
            <div className="flex gap-4 text-[11px] text-zinc-500">
              <span>
                <span className="mr-1 inline-block size-2 rounded-sm bg-emerald-400/80" />
                {r.met} met
              </span>
              <span>
                <span className="mr-1 inline-block size-2 rounded-sm bg-rose-400/80" />
                {r.missed} missed
              </span>
            </div>
          </div>
        );
      })}
      <p className="text-[11px] leading-relaxed text-zinc-600">Cases whose SLA clock stopped in this range. Clocks still running are not counted until they are met or missed.</p>
    </div>
  );
}

function ProjectMatrix({ a, days }: { a: CaseAnalytics; days: number }) {
  if (!a.mttr.byProject.length) return <Empty className="h-32">No projects</Empty>;
  const cell = (projectId: string, p: CasePriority) => a.mttr.matrix.find((m) => m.projectId === projectId && m.priority === p);
  const max = Math.max(1, ...a.mttr.matrix.map((m) => m.medianMs ?? 0));
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px]">
        <thead>
          <tr className="text-left text-[11px] text-zinc-500">
            <th className="py-1.5 pr-3 font-medium">Project</th>
            <th className="px-2 py-1.5 text-right font-medium">Closed</th>
            <th className="px-2 py-1.5 text-right font-medium">Median</th>
            {CASE_PRIORITIES.map((p) => (
              <th key={p} className="px-2 py-1.5 text-center font-medium">
                {p}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {a.mttr.byProject.map((row) => (
            <tr key={row.projectId} className="border-t border-zinc-800/70">
              <td className="py-2 pr-3">
                <Link to={`/cases?project=${row.key}&category=all`} className="font-medium text-zinc-200 hover:underline">
                  {row.key}
                </Link>
                <span className="ml-2 text-zinc-500">{row.name}</span>
              </td>
              <td className="tabular px-2 py-2 text-right text-zinc-300">{row.closed}</td>
              <td className="tabular px-2 py-2 text-right text-zinc-100">{dur(row.medianMs)}</td>
              {CASE_PRIORITIES.map((p) => {
                const m = cell(row.projectId, p);
                const intensity = m?.medianMs ? 0.12 + 0.5 * (m.medianMs / max) : 0;
                return (
                  <td key={p} className="px-1 py-1">
                    <div
                      title={m?.closed ? `${row.key} ${p}: median ${dur(m.medianMs)} over ${m.closed} closed in ${pluralize(days, 'day')}` : `${row.key} ${p}: none closed`}
                      className="tabular rounded px-2 py-1 text-center text-xs"
                      style={m?.medianMs ? { background: `rgba(129, 140, 248, ${intensity})`, color: intensity > 0.45 ? 'var(--color-zinc-50)' : 'var(--color-zinc-200)' } : { color: 'var(--color-zinc-600)' }}
                    >
                      {m?.medianMs ? dur(m.medianMs) : '·'}
                    </div>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BarList({ rows, empty }: { rows: Array<{ key: string; label: ReactNode; value: number; to?: string }>; empty: string }) {
  if (!rows.length) return <p className="py-3 text-xs text-zinc-500">{empty}</p>;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="flex flex-col gap-1.5">
      {rows.map((r) => {
        const inner = (
          <>
            <div className="absolute inset-y-0 left-0 rounded bg-accent-500/12" style={{ width: `${(r.value / max) * 100}%` }} />
            <span className="relative min-w-0 flex-1 truncate">{r.label}</span>
            <span className="tabular relative text-zinc-400">{r.value}</span>
          </>
        );
        return (
          <li key={r.key}>
            {r.to ? (
              <Link to={r.to} className="relative flex items-center gap-2 rounded px-2 py-1 text-[13px] text-zinc-200 hover:bg-zinc-800/40">
                {inner}
              </Link>
            ) : (
              <div className="relative flex items-center gap-2 rounded px-2 py-1 text-[13px] text-zinc-200">{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export default function CaseAnalyticsPage() {
  useDocumentTitle('Case analytics');
  const [params, setParams] = useSearchParams();
  const days = Number(params.get('days')) || 30;
  const projectKey = params.get('project') ?? '';
  const projects = useCaseProjects();
  const project = projects.data?.find((p) => p.key === projectKey);
  const q = useCaseAnalytics({ days, projectId: project?.id });
  const [assigneeAll, setAssigneeAll] = useState(false);
  const set = (k: string, v: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (v) next.set(k, v);
        else next.delete(k);
        return next;
      },
      { replace: true },
    );

  const controls = (
    <>
      <Select
        inputSize="sm"
        value={projectKey}
        onChange={(e) => set('project', e.target.value)}
        options={[{ value: '', label: 'All projects' }, ...(projects.data ?? []).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))]}
        aria-label="Project"
        className="w-48"
      />
      <SegmentedControl size="sm" options={RANGES} value={String(days)} onChange={(v) => set('days', v === '30' ? '' : v)} />
    </>
  );

  const a = q.data;
  const listBase = project ? `/cases?project=${project.key}` : '/cases?';
  const join = (extra: string) => `${listBase}${listBase.endsWith('?') ? '' : '&'}${extra}`;
  return (
    <>
      <CasesHeader description="Throughput, time to resolution and SLA compliance across projects." extra={controls} defaultProjectId={project?.id} />
      {q.isLoading ? (
        <LoadingState />
      ) : q.error && !a ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !a ? null : projects.data && !projects.data.length ? (
        <EmptyState icon={<FolderKanban />} title="No case projects yet" description="Create a project in settings to start tracking cases." />
      ) : (
        <div className={clsx('flex flex-col gap-5 transition-opacity', q.isFetching && 'opacity-70')}>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label="Open now" value={a.totals.open + a.totals.active} sub={`${a.totals.active} in progress`} icon={<Inbox />} to={join('')} />
            <Stat
              label="SLA breached"
              value={a.totals.breachedOpen}
              sub="open cases past a target"
              icon={<AlarmClock />}
              tone={a.totals.breachedOpen ? 'rose' : 'neutral'}
              to={join('sla=breached')}
            />
            <Stat label={`Opened · ${days}d`} value={a.totals.created} icon={<TrendingUp />} />
            <Stat label={`Closed · ${days}d`} value={a.totals.closed} icon={<CircleCheck />} tone={a.totals.closed >= a.totals.created && a.totals.closed ? 'emerald' : 'neutral'} />
            <Stat label="Median time to close" value={dur(a.mttr.overallMs)} sub={`cases closed in ${pluralize(days, 'day')}`} icon={<Clock />} />
          </div>

          <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
            <SectionCard title="Opened vs closed" description="Per week" className="xl:col-span-2">
              <Throughput a={a} />
            </SectionCard>
            <SectionCard title="SLA compliance" description={`Clocks that stopped in ${pluralize(days, 'day')}`}>
              <SlaCompliance a={a} />
            </SectionCard>
          </div>

          <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
            <SectionCard title="Time to close by priority" description="Median from opened to closed">
              <MttrByPriority a={a} />
            </SectionCard>
            <SectionCard title="Time to close by project" description="Median per priority; darker is slower" className="xl:col-span-2">
              <ProjectMatrix a={a} days={days} />
            </SectionCard>
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
            <SectionCard title="Open by assignee">
              <BarList
                empty="No open cases"
                rows={(assigneeAll ? a.byAssignee : a.byAssignee.slice(0, 8)).map((r) => ({
                  key: r.user?.id ?? 'none',
                  value: r.open,
                  to: join(`assignee=${r.user?.id ?? 'none'}`),
                  label: r.user ? (
                    <span className="inline-flex items-center gap-2">
                      <Avatar name={r.user.name} size="xs" />
                      {r.user.name}
                    </span>
                  ) : (
                    <span className="text-zinc-400">Unassigned</span>
                  ),
                }))}
              />
              {a.byAssignee.length > 8 && (
                <button type="button" onClick={() => setAssigneeAll((v) => !v)} className="mt-2 cursor-pointer text-xs text-accent-300 hover:underline">
                  {assigneeAll ? 'Show fewer' : `Show all ${a.byAssignee.length}`}
                </button>
              )}
            </SectionCard>
            <SectionCard title="Top labels" description={`Cases opened in ${pluralize(days, 'day')}`}>
              <BarList
                empty="No labelled cases in this range"
                rows={a.labels.slice(0, 10).map((l) => ({ key: l.label, label: l.label, value: l.count, to: join(`label=${encodeURIComponent(l.label)}&category=all`) }))}
              />
            </SectionCard>
            <SectionCard title="Where cases come from" description={`Opened in ${pluralize(days, 'day')}`}>
              <BarList empty="No cases opened in this range" rows={a.sources.map((s) => ({ key: s.source, label: SOURCE_LABEL[s.source] ?? s.source, value: s.count, to: join(`source=${s.source}&category=all`) }))} />
            </SectionCard>
          </div>
        </div>
      )}
    </>
  );
}
