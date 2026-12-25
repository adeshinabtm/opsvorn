import clsx from 'clsx';
import { AlarmClock, BellRing, ChartColumn, Flame, Hourglass, ListChecks, Timer } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from 'recharts';
import { formatDurationMs, INCIDENT_SEVERITIES, SEVERITY_META, type DurationStats, type IncidentAnalytics, type IncidentSeverity } from '@shared/incidents';
import { AXIS_PROPS, BAR_CURSOR, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Select } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle, useServices } from '../../lib/hooks';
import { useIncidentAnalytics } from './api';
import { incidentHref, SEVERITY_COLOR, SEVERITY_OPTIONS, SeverityChip } from './common';
import { IncidentsHeader } from './Header';

const RANGES = [
  { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' },
  { value: '180', label: 'Last 6 months' },
  { value: '365', label: 'Last 12 months' },
];

const dur = (ms: number | null | undefined) => (ms === null || ms === undefined ? '—' : formatDurationMs(ms));

type WeekRow = { week: string; total: number } & Partial<Record<IncidentSeverity, number>>;

export default function Analytics() {
  useDocumentTitle('Incident analytics');
  const [params, setParams] = useSearchParams();
  const range = RANGES.some((r) => r.value === params.get('range')) ? params.get('range')! : '90';
  const serviceId = params.get('service') ?? '';
  const severity = (INCIDENT_SEVERITIES as readonly string[]).includes(params.get('severity') ?? '') ? (params.get('severity') as IncidentSeverity) : '';
  const set = (key: string, value: string, fallback = '') =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (value && value !== fallback) n.set(key, value);
        else n.delete(key);
        return n;
      },
      { replace: true },
    );

  // Rounded to the minute so the query key stays stable while the page is open.
  const from = useMemo(() => new Date(Math.floor(Date.now() / 60_000) * 60_000 - Number(range) * 86_400_000).toISOString(), [range]);
  const q = useIncidentAnalytics({ from, serviceId: serviceId || undefined, severity: severity || undefined });
  const services = useServices();

  const filters = (
    <>
      <Select inputSize="sm" aria-label="Time range" value={range} onChange={(e) => set('range', e.target.value, '90')} options={RANGES} className="hidden w-36 sm:block" />
      <Select
        inputSize="sm"
        aria-label="Service"
        value={serviceId}
        onChange={(e) => set('service', e.target.value)}
        placeholder="All services"
        options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
        className="hidden w-40 sm:block"
      />
      <Select
        inputSize="sm"
        aria-label="Severity"
        value={severity}
        onChange={(e) => set('severity', e.target.value)}
        placeholder="All severities"
        options={SEVERITY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        className="hidden w-36 sm:block"
      />
    </>
  );

  return (
    <>
      <IncidentsHeader description="How often incidents happen, how quickly the team responds, and where they come from." extra={filters} />
      <div className="mb-4 grid grid-cols-2 gap-2 sm:hidden">
        <Select inputSize="sm" aria-label="Time range" value={range} onChange={(e) => set('range', e.target.value, '90')} options={RANGES} className="col-span-2" />
        <Select
          inputSize="sm"
          aria-label="Service"
          value={serviceId}
          onChange={(e) => set('service', e.target.value)}
          placeholder="All services"
          options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
        />
        <Select
          inputSize="sm"
          aria-label="Severity"
          value={severity}
          onChange={(e) => set('severity', e.target.value)}
          placeholder="All severities"
          options={SEVERITY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        />
      </div>
      {q.isLoading ? (
        <LoadingState label="Crunching incident numbers" />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : (
        <AnalyticsBody data={q.data} filtered={Boolean(serviceId || severity)} rangeLabel={RANGES.find((r) => r.value === range)!.label.toLowerCase()} />
      )}
    </>
  );
}

/** Median and p90 stack wherever the stat cards are narrow: two across on phones, five across below 2xl. */
function statSub(s: DurationStats): ReactNode {
  if (!s.count) return 'no data yet';
  return (
    <>
      <span className="block sm:inline lg:block 2xl:inline">median {dur(s.median)}</span>
      <span className="hidden sm:inline lg:hidden 2xl:inline"> · </span>
      <span className="block sm:inline lg:block 2xl:inline">p90 {dur(s.p90)}</span>
    </>
  );
}

function AnalyticsBody({ data: a, filtered, rangeLabel }: { data: IncidentAnalytics; filtered: boolean; rangeLabel: string }) {
  const open = a.byState.active + a.byState.stable;
  const weeks = useMemo<WeekRow[]>(() => a.byWeek.map((w) => ({ week: w.week, total: w.count, ...w.bySeverity })), [a.byWeek]);
  const present = INCIDENT_SEVERITIES.filter((s) => a.byWeek.some((w) => (w.bySeverity[s] ?? 0) > 0));
  const maxSeverity = Math.max(1, ...a.bySeverity.map((s) => s.count));
  const maxService = Math.max(1, ...a.byService.map((s) => s.count));

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat
          label="Incidents"
          value={a.total}
          icon={<Flame />}
          tone={open ? 'rose' : 'neutral'}
          sub={a.total ? `${open} open · ${a.customerImpact} customer-facing` : rangeLabel}
          className="col-span-2 lg:col-span-1"
        />
        <Stat label="Time to declare" value={dur(a.mttd.mean)} icon={<AlarmClock />} sub={statSub(a.mttd)} />
        <Stat label="Time to acknowledge" value={dur(a.mtta.mean)} icon={<BellRing />} sub={statSub(a.mtta)} />
        <Stat label="Time to resolve" value={dur(a.mttr.mean)} icon={<Timer />} sub={statSub(a.mttr)} />
        <Stat
          label="Open follow-ups"
          value={a.followUps.open}
          icon={<ListChecks />}
          tone={a.followUps.overdue ? 'amber' : 'neutral'}
          sub={a.followUps.overdue ? `${a.followUps.overdue} overdue · ${a.followUps.done} done` : `${a.followUps.done} done`}
          to="/incidents/follow-ups"
        />
      </div>
      <p className="-mt-1 text-[11px] text-zinc-600">
        Averages over incidents declared {rangeLabel}. Declare = detected → declared, acknowledge = detected → first acknowledged alert or page, resolve = declared →
        resolved.
      </p>

      {a.total === 0 ? (
        <Card>
          <EmptyState
            icon={<ChartColumn />}
            title={filtered ? 'No incidents match these filters' : 'No incidents in this range'}
            description={filtered ? 'Try a longer range or clear the service and severity filters.' : 'Quiet times. Numbers show up here as soon as incidents are declared.'}
          />
        </Card>
      ) : (
        <>
          <SectionCard
            title="Incidents per week"
            description="By severity, weeks starting Monday (UTC)"
            icon={<ChartColumn />}
            actions={
              <div className="hidden flex-wrap items-center gap-3 sm:flex">
                {present.map((s) => (
                  <span key={s} className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400">
                    <span className="size-2 rounded-sm" style={{ background: SEVERITY_COLOR[s] }} />
                    {SEVERITY_META[s].label}
                  </span>
                ))}
              </div>
            }
          >
            <div className="h-56">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <BarChart data={weeks} margin={{ top: 5, right: 8, left: -12, bottom: 0 }} barCategoryGap="20%">
                  <CartesianGrid {...GRID_PROPS} />
                  <XAxis dataKey="week" {...AXIS_PROPS} tickFormatter={weekTick} minTickGap={24} />
                  <YAxis {...AXIS_PROPS} width={40} allowDecimals={false} />
                  <Tooltip cursor={BAR_CURSOR} content={(p) => <WeekTooltip props={p} severities={present} />} />
                  {present.map((s, idx) => (
                    <Bar
                      key={s}
                      dataKey={s}
                      name={SEVERITY_META[s].label}
                      stackId="sev"
                      fill={SEVERITY_COLOR[s]}
                      fillOpacity={0.85}
                      isAnimationActive={false}
                      radius={idx === present.length - 1 ? [2, 2, 0, 0] : undefined}
                    />
                  ))}
                </BarChart>
              </ResponsiveContainer>
            </div>
          </SectionCard>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <SectionCard title="By severity" bodyClassName="p-0">
              <Table>
                <THead>
                  <TH>Severity</TH>
                  <TH className="w-full">Incidents</TH>
                  <TH className="text-right whitespace-nowrap">
                    <span className="sm:hidden">MTTR</span>
                    <span className="hidden sm:inline">Mean time to resolve</span>
                  </TH>
                </THead>
                <tbody>
                  {a.bySeverity
                    .filter((s) => s.count > 0)
                    .map((s) => (
                      <TR key={s.severity}>
                        <TD>
                          <Link to={`/incidents?tab=all&severity=${s.severity}`}>
                            <SeverityChip severity={s.severity} />
                          </Link>
                        </TD>
                        <TD>
                          <ShareBar value={s.count} max={maxSeverity} color={SEVERITY_COLOR[s.severity]} total={a.total} />
                        </TD>
                        <TD className="tabular text-right whitespace-nowrap text-zinc-300">{dur(s.mttr)}</TD>
                      </TR>
                    ))}
                </tbody>
              </Table>
            </SectionCard>

            <SectionCard title="By service" description={a.byService.length > 10 ? `Top 10 of ${pluralize(a.byService.length, 'service')}` : undefined} bodyClassName="p-0">
              {a.byService.length ? (
                <Table>
                  <THead>
                    <TH>Service</TH>
                    <TH className="w-full">Incidents</TH>
                    <TH className="text-right whitespace-nowrap">
                      <span className="sm:hidden">MTTR</span>
                      <span className="hidden sm:inline">Mean time to resolve</span>
                    </TH>
                  </THead>
                  <tbody>
                    {a.byService.slice(0, 10).map((s) => (
                      <TR key={s.serviceId}>
                        <TD className="max-w-48 truncate">
                          <Link to={`/services/${s.serviceId}`} className="text-zinc-200 hover:text-accent-200">
                            {s.name}
                          </Link>
                        </TD>
                        <TD>
                          <ShareBar value={s.count} max={maxService} color="#818cf8" total={a.total} />
                        </TD>
                        <TD className="tabular text-right whitespace-nowrap text-zinc-300">{dur(s.mttr)}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              ) : (
                <p className="px-4 py-6 text-center text-xs text-zinc-500">None of these incidents list an affected service.</p>
              )}
            </SectionCard>
          </div>

          <SectionCard title="Longest incidents" description="Declared to resolved, or still open" icon={<Hourglass />} bodyClassName="p-0">
            <ul className="divide-y divide-zinc-800/60">
              {a.longest.map((l) => (
                <li key={l.id}>
                  <Link to={incidentHref(l)} className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/30">
                    <SeverityChip severity={l.severity} />
                    <span className="tabular shrink-0 font-mono text-xs text-zinc-500">{l.key}</span>
                    <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{l.title}</span>
                    {l.ongoing && (
                      <span className="hidden sm:inline-flex">
                        <Badge tone="rose">Ongoing</Badge>
                      </span>
                    )}
                    <span className={clsx('tabular shrink-0 text-[13px] font-medium', l.ongoing ? 'text-rose-300' : 'text-zinc-200')}>{dur(l.durationMs)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </SectionCard>
        </>
      )}
    </div>
  );
}

function ShareBar({ value, max, total, color }: { value: number; max: number; total: number; color: string }) {
  return (
    <div className="flex min-w-24 items-center gap-2.5 sm:min-w-32">
      <span className="tabular w-7 shrink-0 text-right text-[13px] font-medium text-zinc-100">{value}</span>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800/80">
        <div className="h-full rounded-full" style={{ width: `${Math.max(2, (value / max) * 100)}%`, background: color, opacity: 0.85 }} />
      </div>
      <span className="tabular hidden w-9 shrink-0 text-right text-[11px] text-zinc-500 sm:inline">{Math.round((value / Math.max(1, total)) * 100)}%</span>
    </div>
  );
}

function weekTick(v: string) {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function WeekTooltip({ props, severities }: { props: TooltipContentProps; severities: IncidentSeverity[] }) {
  if (!props.active || !props.payload?.length) return null;
  const row = props.payload[0]!.payload as WeekRow;
  const rows = severities.filter((s) => (row[s] ?? 0) > 0);
  return (
    <div className="min-w-44 rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 text-xs shadow-2xl shadow-black/60 backdrop-blur">
      <div className="mb-1.5 flex items-center justify-between gap-3 font-medium text-zinc-300">
        <span>Week of {weekTick(row.week)}</span>
        <span className="tabular text-zinc-100">{pluralize(row.total, 'incident')}</span>
      </div>
      <div className="flex flex-col gap-1">
        {rows.map((s) => (
          <div key={s} className="flex items-center gap-2">
            <span className="size-2 rounded-sm" style={{ background: SEVERITY_COLOR[s] }} />
            <span className="flex-1 text-zinc-400">{SEVERITY_META[s].label}</span>
            <span className="tabular font-medium text-zinc-100">{row[s]}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
