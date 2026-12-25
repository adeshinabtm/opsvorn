import { clsx } from 'clsx';
import { CircleAlert, CircleCheck, CircleX, Download, ExternalLink, FileCode2, GitBranch, Medal, Plus, RefreshCw, Siren } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { incidentKey } from '@shared/incidents';
import { CHANGE_EVENT_KIND_LABELS, type ChangeEventKind } from '@shared/insights';
import {
  ENTITY_SOURCE_LABELS,
  improveLink,
  LEVEL_LABELS,
  type EntityDetail,
  type EntityHealth,
  type GraphEdge,
  type Level,
  type RuleResult,
} from '@shared/catalog';
import { CodeBlock, CopyButton, EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { AlertStatusBadge, MONITOR_TYPE_META, SeverityBadge, StatusPill } from '../../components/status';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesMarker } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Card, ExternalA, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { inkColor } from '../../lib/colors';
import { formatDateTime, formatNumber, formatPct, relativeTime, pluralize } from '../../lib/format';
import type { AlertStatus, MonitorStatus, MonitorType, Severity } from '../../lib/types';
import { ChartCard } from '../apm/charts';
import { budgetLeft } from '@shared/slo';
import { ERROR_COLOR, errorRateClass, formatCount, formatDur, formatDurTick, formatErrorRate, formatRps, LATENCY_COLORS } from '../apm/util';
import { EVENT_KIND_COLORS, EVENT_KIND_ICONS, thinMarkerLabels } from '../events/api';
import { useEntityChanges, useEntityDefinition, useEntityGraph, useEntityHealth, useEntityScorecard, useEvaluate } from './api';
import { DependencyGraph, edgeLabel, edgeStyle, EDGE_STYLES, GraphLegend } from './Graph';
import { EntityLink, kindLabel, Label, LEVEL_COLORS, LevelBadge, ScoreBar } from './parts';

const kindColor = (kind: string) => (EVENT_KIND_COLORS as Record<string, string>)[kind] ?? EVENT_KIND_COLORS.custom;

// ------------------------------------------------------------------ health

export function HealthTab({ e }: { e: EntityDetail }) {
  const range = useTimeRange('4h');
  const health = useEntityHealth(e.kind, e.name, range.from, range.to);
  const changes = useEntityChanges(e.kind, e.name, range.from, range.to);
  const h = health.data;
  const markers = useMemo<TimeseriesMarker[]>(
    () =>
      thinMarkerLabels(
        (changes.data?.events ?? []).map((ev) => ({ at: ev.ts, label: ev.version ?? ev.title, color: kindColor(ev.kind) })).sort((a, b) => a.at - b.at),
        range.from,
        range.to,
        420,
      ),
    [changes.data, range.from, range.to],
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-zinc-500">
          Traces, monitors, SLOs, alerts and incidents for {e.title || e.name}
          {e.oncallServiceName ? ` and the ${e.oncallServiceName} on-call service` : ''}.
        </p>
        <div className="flex items-center gap-2">
          {health.isFetching && <Spinner />}
          <TimeRangePicker value={range} presets={['1h', '4h', '1d', '2d', '7d', '30d']} />
        </div>
      </div>

      {health.error ? (
        <Card>
          <ErrorState error={health.error} onRetry={() => health.refetch()} />
        </Card>
      ) : !h ? (
        <LoadingState />
      ) : (
        <>
          {h.apm ? (
            <>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
                <Stat label="Requests" value={formatNumber(h.apm.totals.requests)} />
                <Stat label="Errors" value={formatNumber(h.apm.totals.errors)} tone={h.apm.totals.errors ? 'rose' : 'neutral'} />
                <Stat label="Error rate" value={<span className={errorRateClass(h.apm.totals.errorRate)}>{formatErrorRate(h.apm.totals.errorRate)}</span>} />
                <Stat label="p50" value={formatDur(h.apm.totals.p50)} />
                <Stat label="p95 / p99" value={`${formatDur(h.apm.totals.p95)} / ${formatDur(h.apm.totals.p99)}`} />
              </div>
              <div className="grid gap-4 lg:grid-cols-3">
                <ChartCard title="Requests">
                  <TimeseriesChart
                    series={[{ key: 'requests', label: 'Requests', points: h.apm.requests, color: '#818cf8' }]}
                    type="bars"
                    height={170}
                    from={range.from}
                    to={range.to}
                    format={formatCount}
                    markers={markers}
                    onZoom={range.setAbsolute}
                    syncId="catalog-health"
                    legend="none"
                  />
                </ChartCard>
                <ChartCard title="Error rate">
                  <TimeseriesChart
                    series={[{ key: 'errorRate', label: 'Error rate', points: h.apm.errorRate, color: ERROR_COLOR }]}
                    type="area"
                    height={170}
                    from={range.from}
                    to={range.to}
                    format={(v) => formatErrorRate(v)}
                    markers={markers}
                    onZoom={range.setAbsolute}
                    syncId="catalog-health"
                    legend="none"
                  />
                </ChartCard>
                <ChartCard title="p95 latency">
                  <TimeseriesChart
                    series={[{ key: 'p95', label: 'p95', points: h.apm.p95, color: LATENCY_COLORS.p95 }]}
                    height={170}
                    from={range.from}
                    to={range.to}
                    format={formatDurTick}
                    markers={markers}
                    onZoom={range.setAbsolute}
                    syncId="catalog-health"
                    legend="none"
                  />
                </ChartCard>
              </div>
            </>
          ) : (
            e.kind === 'service' && (
              <Card className="flex items-center gap-3 px-4 py-3 text-[13px] text-zinc-400">
                <CircleAlert className="size-4 shrink-0 text-zinc-500" />
                <span className="flex-1">No APM traces from {e.name}. Instrument it with OpenTelemetry to see requests, errors and latency here.</span>
                <ButtonLink size="sm" to="/data-sources">
                  Set up tracing
                </ButtonLink>
              </Card>
            )
          )}
          <div className="grid gap-5 lg:grid-cols-2">
            <MonitorsCard e={e} h={h} />
            <SlosCard h={h} />
            <AlertsCard h={h} />
            <IncidentsCard h={h} />
            {h.dashboards.length > 0 && (
              <SectionCard title="Dashboards" bodyClassName="p-0">
                <ul className="divide-y divide-zinc-800/80">
                  {h.dashboards.map((d) => (
                    <li key={d.id}>
                      <Link to={`/dashboards/${d.id}`} className="block px-4 py-2.5 text-[13px] text-zinc-200 hover:bg-zinc-800/40 hover:text-accent-300">
                        {d.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              </SectionCard>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Count({ n }: { n: number }) {
  return <span className="ml-1.5 rounded bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400">{n}</span>;
}

function MonitorsCard({ e, h }: { e: EntityDetail; h: EntityHealth }) {
  const create = improveLink('latency-error-monitors', e);
  const canCreate = useCan('responder');
  return (
    <SectionCard
      title={
        <>
          Monitors
          <Count n={h.monitors.length} />
        </>
      }
      bodyClassName="p-0"
      actions={
        e.kind === 'service' && create && canCreate ? (
          <ButtonLink size="xs" variant="ghost" icon={<Plus />} to={create.href}>
            New monitor
          </ButtonLink>
        ) : undefined
      }
    >
      {h.monitors.length === 0 ? (
        <p className="px-4 py-4 text-[13px] text-zinc-500">No monitors tagged with this {kindLabel(e.kind).toLowerCase()} or linked to its on-call service.</p>
      ) : (
        <Table>
          <THead>
            <TH>Name</TH>
            <TH>Status</TH>
            <TH className="text-right">Pages</TH>
          </THead>
          <tbody>
            {h.monitors.map((m) => (
              <TR key={m.id}>
                <TD>
                  <Link to={`/monitors/${m.id}`} className="block truncate text-zinc-100 hover:text-accent-300">
                    {m.name}
                  </Link>
                  <span className="text-[11px] text-zinc-500">{MONITOR_TYPE_META[m.type as MonitorType]?.label ?? m.type}</span>
                </TD>
                <TD>{m.enabled ? <StatusPill status={m.status as MonitorStatus} type={m.type} /> : <Badge tone="slate">Paused</Badge>}</TD>
                <TD className="text-right">{m.paging ? <Siren className="ml-auto size-3.5 text-rose-300" aria-label="Pages on-call" /> : <span className="text-zinc-600">—</span>}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

function SlosCard({ h }: { h: EntityHealth }) {
  return (
    <SectionCard
      title={
        <>
          SLOs
          <Count n={h.slos.length} />
        </>
      }
      bodyClassName="p-0"
    >
      {h.slos.length === 0 ? (
        <p className="px-4 py-4 text-[13px] text-zinc-500">
          No SLOs yet. <Link to="/slos" className="text-accent-300 hover:underline">Create one</Link> from its monitors.
        </p>
      ) : (
        <Table>
          <THead>
            <TH>Name</TH>
            <TH className="text-right">Target</TH>
            <TH className="text-right">Current</TH>
            <TH className="text-right">Budget left</TH>
          </THead>
          <tbody>
            {h.slos.map((s) => (
              <TR key={s.id}>
                <TD>
                  <Link to={`/slos/${s.id}`} className="text-zinc-100 hover:text-accent-300">
                    {s.name}
                  </Link>
                </TD>
                <TD className="tabular text-right text-zinc-400">{formatPct(s.target)}</TD>
                <TD className={clsx('tabular text-right', s.sli === null ? 'text-zinc-500' : s.sli >= s.target ? 'text-emerald-300' : 'text-rose-300')}>{formatPct(s.sli)}</TD>
                <TD
                  className={clsx(
                    'tabular text-right',
                    s.budgetRemaining === null ? 'text-zinc-500' : s.budgetRemaining <= 0 ? 'text-rose-300' : s.budgetRemaining < 0.25 ? 'text-amber-300' : 'text-zinc-200',
                  )}
                >
                  {budgetLeft(s.budgetRemaining)}
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

function AlertsCard({ h }: { h: EntityHealth }) {
  return (
    <SectionCard
      title={
        <>
          Open alerts
          <Count n={h.alerts.length} />
        </>
      }
      bodyClassName="p-0"
    >
      {h.alerts.length === 0 ? (
        <p className="flex items-center gap-2 px-4 py-4 text-[13px] text-zinc-500">
          <CircleCheck className="size-4 text-emerald-400" />
          Nothing open.
        </p>
      ) : (
        <ul className="divide-y divide-zinc-800/80">
          {h.alerts.map((a) => (
            <li key={a.id}>
              <Link to={`/alerts/${a.id}`} className="flex items-center gap-2.5 px-4 py-2.5 text-[13px] hover:bg-zinc-800/40">
                <SeverityBadge severity={a.severity as Severity} />
                <span className="min-w-0 flex-1 truncate text-zinc-200">{a.summary}</span>
                <AlertStatusBadge status={a.status as AlertStatus} />
                <span className="w-16 shrink-0 text-right text-[11px] text-zinc-500">{relativeTime(a.createdAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function IncidentsCard({ h }: { h: EntityHealth }) {
  return (
    <SectionCard
      title={
        <>
          Incidents <span className="text-xs font-normal text-zinc-500">· 30 days</span>
          <Count n={h.incidents.length} />
        </>
      }
      bodyClassName="p-0"
    >
      {h.incidents.length === 0 ? (
        <p className="px-4 py-4 text-[13px] text-zinc-500">No incidents in the last 30 days.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/80">
          {h.incidents.map((i) => (
            <li key={i.id}>
              <Link to={`/incidents/${incidentKey(i.number)}`} className="flex items-center gap-2.5 px-4 py-2.5 text-[13px] hover:bg-zinc-800/40">
                <span className="w-14 shrink-0 font-mono text-[11px] text-zinc-500">{incidentKey(i.number)}</span>
                <span className="min-w-0 flex-1 truncate text-zinc-200">{i.title}</span>
                <Badge tone={i.state === 'resolved' ? 'emerald' : 'rose'}>{i.state === 'resolved' ? 'Resolved' : i.state === 'active' ? 'Active' : i.state}</Badge>
                <span className="w-16 shrink-0 text-right text-[11px] text-zinc-500">{relativeTime(i.createdAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ dependencies

const DEPTHS = ['1', '2', '3'] as const;

export function DependenciesTab({ e }: { e: EntityDetail }) {
  const [depth, setDepth] = useState<(typeof DEPTHS)[number]>('1');
  const graph = useEntityGraph(e.kind, e.name, Number(depth));
  const g = graph.data;
  const edges = useMemo(() => {
    if (!g) return [];
    const rank = { undeclared: 0, errors: 1, unobserved: 2, ok: 3, relation: 4 } as const;
    return [...g.edges].sort((a, b) => rank[edgeStyle(a)] - rank[edgeStyle(b)] || (b.rps ?? 0) - (a.rps ?? 0));
  }, [g]);
  const undeclared = edges.filter((x) => edgeStyle(x) === 'undeclared' && x.source === e.ref).length;
  const unobserved = edges.filter((x) => edgeStyle(x) === 'unobserved' && x.source === e.ref).length;
  return (
    <div className="flex flex-col gap-5">
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800/80 px-4 py-2.5">
          <div className="min-w-0 flex-1 text-[13px] text-zinc-300">
            {e.kind === 'system' ? 'How the members call each other, entry points on the left.' : 'Callers on the left, dependencies on the right.'} Traces from the last 24 hours merged with declared
            relations.
          </div>
          {graph.isFetching && <Spinner />}
          <SegmentedControl
            size="sm"
            value={depth}
            onChange={setDepth}
            options={[
              { value: '1', label: '1 hop' },
              { value: '2', label: '2 hops' },
              { value: '3', label: '3 hops' },
            ]}
          />
        </div>
        {graph.error ? (
          <ErrorState error={graph.error} onRetry={() => graph.refetch()} />
        ) : !g ? (
          <LoadingState />
        ) : g.nodes.length <= 1 ? (
          <EmptyState compact icon={<GitBranch />} title="No dependencies yet" description="Nothing calls it or is called by it in traces, and no relations are declared." />
        ) : (
          <DependencyGraph graph={g} className="max-h-[560px] bg-[radial-gradient(circle_at_1px_1px,var(--color-zinc-800)_1px,transparent_0)] [background-size:18px_18px] py-2" />
        )}
        <div className="border-t border-zinc-800/80 px-4 py-2.5">
          <GraphLegend />
        </div>
      </Card>

      {(undeclared > 0 || unobserved > 0) && (
        <Card className="flex items-start gap-3 border-amber-500/25 bg-amber-500/[0.04] px-4 py-3 text-[13px]">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-300" />
          <div className="text-zinc-300">
            {undeclared > 0 && (
              <div>
                {undeclared === 1 ? 'One call' : `${undeclared} calls`} seen in traces {undeclared === 1 ? 'is' : 'are'} not declared. Add them as <span className="font-mono text-xs">dependsOn</span> relations so ownership
                and impact analysis see them.
              </div>
            )}
            {unobserved > 0 && <div>{unobserved === 1 ? 'One declared dependency was' : `${unobserved} declared dependencies were`} not seen in traces for a day; the definition may be stale.</div>}
          </div>
        </Card>
      )}

      {g && g.edges.length > 0 && (
        <SectionCard
          title={
            <>
              Connections
              <Count n={g.edges.length} />
            </>
          }
          bodyClassName="p-0"
        >
          <Table>
            <THead>
              <TH>From</TH>
              <TH>To</TH>
              <TH>Relation</TH>
              <TH className="text-right">Traffic</TH>
              <TH className="text-right">Errors</TH>
              <TH>Status</TH>
            </THead>
            <tbody>
              {edges.map((x) => (
                <EdgeRow key={`${x.source}>${x.target}>${x.type}`} edge={x} root={e.ref} />
              ))}
            </tbody>
          </Table>
        </SectionCard>
      )}
    </div>
  );
}

function EdgeRow({ edge, root }: { edge: GraphEdge; root: string }) {
  const style = edgeStyle(edge);
  const status: Record<typeof style, ReactNode> = {
    ok: <Badge tone="emerald">Declared · seen</Badge>,
    errors: <Badge tone="rose">Erroring</Badge>,
    undeclared: <Badge tone="amber">Not declared</Badge>,
    unobserved: <Badge tone="slate">Not seen</Badge>,
    relation: <Badge tone="violet">Declared</Badge>,
  };
  return (
    <TR>
      <TD className={clsx(edge.source === root && 'font-medium')}>
        <EntityLink entityRef={edge.source} />
      </TD>
      <TD className={clsx(edge.target === root && 'font-medium')}>
        <EntityLink entityRef={edge.target} />
      </TD>
      <TD>
        <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
          <svg width="18" height="6" aria-hidden>
            <line x1="0" y1="3" x2="18" y2="3" stroke={EDGE_STYLES[style].color} strokeWidth="1.8" strokeDasharray={EDGE_STYLES[style].dash} />
          </svg>
          {edgeLabel(edge)}
        </span>
      </TD>
      <TD className="tabular text-right text-zinc-300">{edge.observed ? formatRps(edge.rps) : '—'}</TD>
      <TD className={clsx('tabular text-right', errorRateClass(edge.errorRate))}>{edge.observed ? formatErrorRate(edge.errorRate) : '—'}</TD>
      <TD>{status[style]}</TD>
    </TR>
  );
}

// ------------------------------------------------------------------ scorecard

function OutcomeIcon({ outcome }: { outcome: RuleResult['outcome'] }) {
  if (outcome === 'pass') return <CircleCheck className="size-4 shrink-0 text-emerald-400" aria-label="Pass" />;
  if (outcome === 'fail') return <CircleX className="size-4 shrink-0 text-rose-400" aria-label="Fail" />;
  return <CircleAlert className="size-4 shrink-0 text-amber-400" aria-label="Error" />;
}

export function ScorecardTab({ e }: { e: EntityDetail }) {
  const sc = useEntityScorecard(e.kind, e.name);
  const canEvaluate = useCan('responder');
  const evaluate = useEvaluate();
  const [facts, setFacts] = useState(false);
  const data = sc.data;
  const groups = useMemo(() => {
    const map = new Map<string, RuleResult[]>();
    for (const r of data?.rules ?? []) map.set(r.scorecard, [...(map.get(r.scorecard) ?? []), r]);
    return [...map.entries()].map(([name, rules]) => ({
      name,
      rules: [...rules].sort((a, b) => a.level - b.level || (a.outcome === 'pass' ? 1 : 0) - (b.outcome === 'pass' ? 1 : 0) || a.name.localeCompare(b.name)),
      passed: rules.filter((r) => r.outcome === 'pass').length,
    }));
  }, [data]);

  if (sc.error) return <ErrorState error={sc.error} onRetry={() => sc.refetch()} />;
  if (!data) return <LoadingState />;
  const s = data.score;
  const next = s && s.level < 3 ? ((s.level + 1) as 1 | 2 | 3) : null;
  const blocking = next ? data.rules.filter((r) => r.level <= next && r.outcome !== 'pass') : [];

  return (
    <div className="flex flex-col gap-5">
      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="flex flex-col gap-4 p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <Label>Level</Label>
              <div className="mt-1.5 flex items-center gap-2">
                <Medal className="size-7" style={{ color: inkColor(LEVEL_COLORS[s?.level ?? 0]) }} />
                <span className="text-xl font-semibold text-zinc-50">{s ? (s.level === 0 ? 'No level' : LEVEL_LABELS[s.level]) : 'Unscored'}</span>
              </div>
            </div>
            {canEvaluate && (
              <Button size="sm" variant="ghost" icon={<RefreshCw />} loading={evaluate.isPending} onClick={() => evaluate.mutate()}>
                Re-evaluate
              </Button>
            )}
          </div>
          {s ? (
            <>
              <div>
                <div className="mb-1.5 flex items-center justify-between text-xs text-zinc-500">
                  <span>
                    {s.passed} of {pluralize(s.total, 'rule')} pass
                  </span>
                </div>
                <ScoreBar score={s} width="w-full" className="w-full" />
              </div>
              {next && blocking.length > 0 && (
                <p className="text-xs text-zinc-400">
                  {blocking.length === 1 ? 'One rule stands' : `${blocking.length} rules stand`} between this {kindLabel(e.kind).toLowerCase()} and {LEVEL_LABELS[next]}.
                </p>
              )}
              {s.level === 3 && <p className="text-xs text-emerald-300">Every rule passes.</p>}
            </>
          ) : (
            <p className="text-[13px] text-zinc-500">
              {data.facts && data.rules.length === 0 ? 'No rules apply, so there is no level to earn.' : 'Scorecards run every 5 minutes; this entity has not been evaluated yet.'}
            </p>
          )}
          {data.evaluatedAt && <p className="mt-auto text-[11px] text-zinc-600">Evaluated {relativeTime(data.evaluatedAt)}</p>}
        </Card>
        <ChartCard title="Score over time" value={data.history.length ? pluralize(data.history.length, 'day') : undefined} className="lg:col-span-2">
          {data.history.length < 2 ? (
            <div className="flex h-[150px] items-center justify-center text-xs text-zinc-500">History appears after a couple of daily evaluations.</div>
          ) : (
            <TimeseriesChart
              series={[{ key: 'score', label: 'Score', points: data.history.map((p) => [Date.parse(`${p.day}T12:00:00Z`), Math.round(p.score * 100)]), color: '#facc15' }]}
              type="area"
              height={150}
              yMin={0}
              yMax={100}
              format={(v) => `${v}%`}
              legend="none"
            />
          )}
        </ChartCard>
      </div>

      {groups.length === 0 ? (
        <Card>
          <EmptyState compact icon={<Medal />} title="No rules apply" description={`No enabled scorecard rule targets ${kindLabel(e.kind, 2).toLowerCase()}.`} action={<ButtonLink to="/catalog/scorecards">Manage rules</ButtonLink>} />
        </Card>
      ) : (
        <div className="grid gap-5 xl:grid-cols-2">
          {groups.map((g) => (
            <SectionCard
              key={g.name}
              title={g.name}
              bodyClassName="p-0"
              actions={
                <span className={clsx('text-xs', g.passed === g.rules.length ? 'text-emerald-300' : 'text-zinc-400')}>
                  {g.passed}/{g.rules.length} passing
                </span>
              }
            >
              <ul className="divide-y divide-zinc-800/80">
                {g.rules.map((r) => (
                  <li key={r.ruleId} className="flex items-start gap-3 px-4 py-3">
                    <OutcomeIcon outcome={r.outcome} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-medium text-zinc-100">{r.name}</span>
                        <LevelBadge level={r.level as Level} compact />
                      </div>
                      {r.description && <p className="mt-0.5 text-xs text-zinc-500">{r.description}</p>}
                      {r.outcome !== 'pass' && r.message && <p className={clsx('mt-1 text-xs', r.outcome === 'error' ? 'text-amber-300' : 'text-rose-300/90')}>{r.message}</p>}
                    </div>
                    {/* Viewers can't create monitors, so they get no link into the monitor editor. */}
                    {r.outcome !== 'pass' && r.improve && (canEvaluate || !r.improve.href.startsWith('/monitors/new')) && (
                      <ImproveButton href={r.improve.href} label={r.improve.label} />
                    )}
                  </li>
                ))}
              </ul>
            </SectionCard>
          ))}
        </div>
      )}

      {data.facts && (
        <Card>
          <button type="button" onClick={() => setFacts((f) => !f)} className="flex w-full cursor-pointer items-center gap-2 px-4 py-3 text-left text-[13px] text-zinc-300 hover:text-zinc-100">
            <FileCode2 className="size-4 text-zinc-500" />
            <span className="flex-1">Facts the rules read</span>
            <span className="text-xs text-zinc-500">{facts ? 'Hide' : 'Show'}</span>
          </button>
          {facts && (
            <div className="border-t border-zinc-800/80 p-3">
              <CodeBlock code={JSON.stringify(data.facts, null, 2)} />
              <p className="mt-2 text-xs text-zinc-500">
                Write your own rules against these paths on the <Link to="/catalog/scorecards" className="text-accent-300 hover:underline">Scorecards</Link> page.
              </p>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

function ImproveButton({ href, label }: { href: string; label: string }) {
  if (/^https?:/.test(href))
    return (
      <a href={href} target="_blank" rel="noreferrer noopener" className="shrink-0 text-xs text-accent-300 hover:text-accent-200 hover:underline">
        {label}
      </a>
    );
  return (
    <ButtonLink size="xs" variant="subtle" to={href} className="shrink-0">
      {label}
    </ButtonLink>
  );
}

// ------------------------------------------------------------------ changes

export function ChangesTab({ e }: { e: EntityDetail }) {
  const range = useTimeRange('7d');
  const changes = useEntityChanges(e.kind, e.name, range.from, range.to);
  const c = changes.data;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-zinc-500">Deployments, config and feature-flag changes reported for {e.name}, and versions seen in traces.</p>
        <div className="flex items-center gap-2">
          {changes.isFetching && <Spinner />}
          <TimeRangePicker value={range} presets={['1d', '2d', '7d', '30d']} />
        </div>
      </div>
      {changes.error ? (
        <Card>
          <ErrorState error={changes.error} onRetry={() => changes.refetch()} />
        </Card>
      ) : !c ? (
        <LoadingState />
      ) : (
        <div className="grid gap-5 lg:grid-cols-3">
          <SectionCard
            className="lg:col-span-2"
            title={
              <>
                Change events
                <Count n={c.events.length} />
              </>
            }
            bodyClassName="p-0"
          >
            {c.events.length === 0 ? (
              <p className="px-4 py-4 text-[13px] text-zinc-500">
                No changes in this range. Send deployment events from CI to the <Link to="/events" className="text-accent-300 hover:underline">events API</Link>.
              </p>
            ) : (
              <ol className="relative px-4 py-3">
                {c.events.map((ev, i) => {
                  const Icon = (EVENT_KIND_ICONS as Record<string, (typeof EVENT_KIND_ICONS)[ChangeEventKind]>)[ev.kind] ?? EVENT_KIND_ICONS.custom;
                  return (
                    <li key={ev.id} className="relative flex gap-3 pb-4 last:pb-0">
                      {i < c.events.length - 1 && <span className="absolute top-6 bottom-0 left-[11px] w-px bg-zinc-800" />}
                      <span className="relative mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full ring-1 ring-zinc-700" style={{ background: `${kindColor(ev.kind)}22`, color: kindColor(ev.kind) }}>
                        <Icon className="size-3.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px]">
                          <span className="font-medium text-zinc-100">{ev.title}</span>
                          {ev.version && <span className="rounded bg-zinc-800 px-1.5 py-px font-mono text-[11px] text-zinc-300">{ev.version}</span>}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-zinc-500">
                          <span>{(CHANGE_EVENT_KIND_LABELS as Record<string, string>)[ev.kind] ?? ev.kind}</span>
                          {ev.source && <span>· {ev.source}</span>}
                          {ev.author && <span>· {ev.author}</span>}
                          <span title={formatDateTime(ev.ts)}>· {relativeTime(ev.ts)}</span>
                          {ev.url && (
                            <ExternalA href={ev.url} className="inline-flex items-center gap-0.5">
                              Details <ExternalLink className="size-3" />
                            </ExternalA>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </SectionCard>
          <SectionCard
            title={
              <>
                Versions
                <Count n={c.versions.length} />
              </>
            }
            bodyClassName="p-0"
          >
            {c.versions.length === 0 ? (
              <p className="px-4 py-4 text-[13px] text-zinc-500">{e.kind === 'service' ? 'No version tags in traces. Set service.version on your spans.' : 'Versions are tracked for services.'}</p>
            ) : (
              <Table>
                <THead>
                  <TH>Version</TH>
                  <TH>Env</TH>
                  <TH className="text-right">First seen</TH>
                </THead>
                <tbody>
                  {c.versions.map((v) => (
                    <TR key={`${v.version}|${v.env}`}>
                      <TD className="font-mono text-xs text-zinc-200">{v.version}</TD>
                      <TD className="text-xs text-zinc-400">{v.env || '—'}</TD>
                      <TD className="text-right text-xs text-zinc-400" title={`Last seen ${formatDateTime(v.lastSeen)}`}>
                        {relativeTime(v.firstSeen)}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </SectionCard>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ definition

type DefFormat = 'backstage' | 'datadog';

export function DefinitionTab({ e }: { e: EntityDetail }) {
  const datadogOk = e.kind !== 'team';
  const [format, setFormat] = useState<DefFormat>('backstage');
  const fmt: DefFormat = datadogOk ? format : 'backstage';
  const def = useEntityDefinition(e.kind, e.name, fmt);
  const file = fmt === 'backstage' ? 'catalog-info.yaml' : 'entity.datadog.yaml';
  const download = () => {
    if (!def.data) return;
    const url = URL.createObjectURL(new Blob([def.data], { type: 'text/yaml' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = file;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="grid gap-5 lg:grid-cols-3">
      <Card className="min-w-0 overflow-hidden lg:col-span-2">
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 px-4 py-2.5">
          <SegmentedControl<DefFormat>
            size="sm"
            value={fmt}
            onChange={setFormat}
            options={[
              { value: 'backstage', label: 'Backstage' },
              ...(datadogOk ? [{ value: 'datadog' as const, label: 'Datadog v3' }] : []),
            ]}
          />
          <span className="font-mono text-xs text-zinc-500">{file}</span>
          <div className="ml-auto flex items-center gap-1.5">
            {def.data && <CopyButton text={def.data} label="Copy" size="xs" />}
            <Button size="xs" variant="ghost" icon={<Download />} disabled={!def.data} onClick={download}>
              Download
            </Button>
          </div>
        </div>
        <div className="p-3">
          {def.error ? <ErrorState error={def.error} onRetry={() => def.refetch()} /> : def.data === undefined ? <LoadingState /> : <CodeBlock code={def.data} />}
        </div>
      </Card>
      <div className="flex flex-col gap-5">
        <SectionCard title="Where this comes from">
          {e.git ? (
            <div className="flex flex-col gap-2 text-[13px] text-zinc-300">
              <p>
                Synced from <ExternalA href={e.git.url}>{`${e.git.repo}/${e.git.path}`}</ExternalA> on <span className="font-mono text-xs">{e.git.branch}</span>.
              </p>
              <p className="text-xs text-zinc-500">Git wins for fields the file sets. Edits made here survive until the same field changes in git, which shows up as a conflict to resolve.</p>
            </div>
          ) : e.managedBy ? (
            <p className="text-[13px] text-zinc-400">
              Defined {e.managedBy === 'api' ? 'through the API' : 'in Opsvorn'}. To keep it in git instead, commit this file to a repository and add it as a{' '}
              <Link to="/catalog/git" className="text-accent-300 hover:underline">
                git source
              </Link>
              .
            </p>
          ) : (
            <p className="text-[13px] text-zinc-400">Discovered from {e.sources.map((x) => ENTITY_SOURCE_LABELS[x]).join(', ') || 'telemetry'}. This is what Opsvorn knows so far; commit it with an owner to claim it.</p>
          )}
        </SectionCard>
        <SectionCard title="Formats">
          <ul className="flex flex-col gap-2 text-xs text-zinc-400">
            <li>
              <span className="font-medium text-zinc-200">Backstage</span> — <span className="font-mono">backstage.io/v1alpha1</span> Component, System, API, Resource and Group entities.
              On-call, tier and runbook live in <span className="font-mono">opsvorn.com/*</span> annotations.
            </li>
            <li>
              <span className="font-medium text-zinc-200">Datadog</span> — <span className="font-mono">v3</span> entity definitions (and v2.x service definitions on import).
            </li>
            <li>
              Paste either on the <Link to="/catalog/import" className="text-accent-300 hover:underline">Import</Link> page or keep them in git; both apply the same merge rules.
            </li>
          </ul>
        </SectionCard>
      </div>
    </div>
  );
}
