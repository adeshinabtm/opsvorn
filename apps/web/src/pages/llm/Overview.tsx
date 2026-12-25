import { clsx } from 'clsx';
import {
  AlertTriangle,
  ArrowRight,
  CircleDollarSign,
  ClipboardCheck,
  Coins,
  Cpu,
  MessagesSquare,
  Receipt,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Timer,
} from 'lucide-react';
import { Fragment, useMemo, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { formatUsd, LLM_FLAG_INFO, type LlmEvaluationSummary, type LlmOverview } from '@shared/llm';
import { formatSearchTerm } from '@shared/search';
import { EmptyState, ErrorState, LoadingState, PageHeader, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesSeries } from '../../components/timeseries';
import { ButtonLink, Card } from '../../components/ui';
import { formatCompact, formatPct, relativeTime, countOf } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { ChartCard } from '../apm/charts';
import { ERROR_COLOR, formatCount, formatDur, formatDurTick, formatErrorRate, LATENCY_COLORS, Sparkline } from '../apm/util';
import { useLlmOverview, useLlmSetup } from './api';
import { SetupGuide } from './Setup';
import {
  Cost,
  delta,
  FlagList,
  flagIcon,
  flagTone,
  interactionPath,
  KindIcon,
  LLM_RANGE,
  LlmFilterBar,
  LlmNav,
  ModelChip,
  modelColor,
  Preview,
  formatTokens,
  useLlmFilters,
  useLlmLink,
  useLlmParam,
  versionLabel,
} from './util';

const TONE_TEXT: Record<string, string> = { rose: 'text-rose-300', amber: 'text-amber-300', sky: 'text-sky-300', violet: 'text-violet-300' };
const INPUT_COLOR = '#818cf8';
const OUTPUT_COLOR = '#34d399';

/** Joins the parts of a stat caption that have something to show with middle dots. */
function caption(...parts: ReactNode[]): ReactNode {
  return parts
    .filter((part) => part !== null && part !== undefined && part !== false && part !== '')
    .map((part, i) => (
      <Fragment key={i}>
        {i > 0 && ' · '}
        {part}
      </Fragment>
    ));
}

export default function Overview() {
  useDocumentTitle('LLM Observability');
  const range = useTimeRange(LLM_RANGE);
  const { filters } = useLlmFilters();
  const overview = useLlmOverview({ from: range.from, to: range.to, filters });
  const setup = useLlmSetup();

  return (
    <>
      <PageHeader
        icon={<Sparkles />}
        title="LLM Observability"
        description="Prompts, responses, tokens, cost and quality of every LLM call, from OpenTelemetry GenAI, OpenLLMetry and OpenInference traces."
        actions={
          <>
            <LlmFilterBar range={range} />
            <TimeRangePicker value={range} />
          </>
        }
      />
      <LlmNav />
      {setup.data && !setup.data.hasData ? (
        <SetupGuide info={setup.data} intro />
      ) : overview.isLoading ? (
        <LoadingState />
      ) : overview.error ? (
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      ) : overview.data ? (
        <OverviewBody data={overview.data} range={range} />
      ) : null}
    </>
  );
}

function OverviewBody({ data, range }: { data: LlmOverview; range: TimeRangeState }) {
  const { totals: t, previous: p, series } = data;
  const link = useLlmLink();
  const [costBy, setCostBy] = useLlmParam('cost', 'model');
  const costPer = t.interactions ? t.costUsd / t.interactions : null;
  const prevCostPer = p.interactions ? p.costUsd / p.interactions : null;
  const zoom = range.setAbsolute;
  const chart = { from: range.from, to: range.to, onZoom: zoom, syncId: 'llm-overview', height: 180 } as const;

  const callSeries = useMemo<TimeseriesSeries[]>(
    () =>
      series.callsByModel.length
        ? series.callsByModel.map((s) => ({ key: s.model, label: s.model, points: s.points, color: modelColor(s.model) }))
        : [{ key: 'calls', label: 'Calls', points: series.calls, color: INPUT_COLOR }],
    [series],
  );
  const tokenSeries = useMemo<TimeseriesSeries[]>(
    () => [
      { key: 'in', label: 'Input', points: series.inputTokens, color: INPUT_COLOR },
      { key: 'out', label: 'Output', points: series.outputTokens, color: OUTPUT_COLOR },
    ],
    [series],
  );
  const costSeries = useMemo<TimeseriesSeries[]>(() => {
    const list =
      costBy === 'app'
        ? series.costByApp.map((s) => ({ name: s.mlApp, points: s.points }))
        : series.costByModel.map((s) => ({ name: s.model, points: s.points }));
    return list.length
      ? list.map((s) => ({ key: s.name, label: s.name, points: s.points, color: modelColor(s.name) }))
      : [{ key: 'cost', label: 'Cost', points: series.costUsd, color: '#fbbf24' }];
  }, [series, costBy]);
  const latencySeries = useMemo<TimeseriesSeries[]>(
    () => [
      { key: 'p50', label: 'p50', points: series.p50Ms, color: LATENCY_COLORS.p50 },
      { key: 'p95', label: 'p95', points: series.p95Ms, color: LATENCY_COLORS.p95 },
    ],
    [series],
  );

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Interactions"
          value={formatCompact(t.interactions)}
          icon={<MessagesSquare />}
          to={link('/llm/interactions')}
          sub={caption(
            delta(t.interactions, p.interactions),
            t.sessions > 0 && countOf(t.sessions, 'session'),
            t.users > 0 && countOf(t.users, 'user'),
          )}
        />
        <Stat
          label="Model calls"
          value={formatCompact(t.calls)}
          icon={<Cpu />}
          to={link('/llm/interactions', { scope: 'calls' })}
          sub={caption(delta(t.calls, p.calls), t.interactions > 0 && `${(t.calls / t.interactions).toFixed(1)} per interaction`)}
        />
        <Stat
          label="Error rate"
          value={formatErrorRate(t.errorRate)}
          tone={t.errorRate >= 5 ? 'rose' : t.errorRate >= 1 ? 'amber' : 'neutral'}
          icon={<AlertTriangle />}
          to={link('/llm/interactions', { scope: 'calls', q: 'status:error' })}
          sub={caption(delta(t.errorRate, p.errorRate, 'up'), countOf(t.errors, 'failed call'))}
        />
        <Stat
          label="Latency p95"
          value={formatDur(t.p95Ms)}
          icon={<Timer />}
          sub={caption(
            delta(t.p95Ms, p.p95Ms, 'up'),
            t.p50Ms !== null && `p50 ${formatDur(t.p50Ms)}`,
            t.ttftP50Ms !== null && `first token ${formatDur(t.ttftP50Ms)}`,
          )}
        />
        <Stat
          label="Total cost"
          value={formatUsd(t.costUsd)}
          icon={<CircleDollarSign />}
          to={link('/llm/models')}
          sub={caption(
            delta(t.costUsd, p.costUsd, 'up'),
            t.unpricedCalls > 0 ? (
              <span className="text-amber-300/90">{countOf(t.unpricedCalls, 'call')} without a price</span>
            ) : (
              t.calls > 0 && 'every call priced'
            ),
          )}
        />
        <Stat
          label="Tokens"
          value={formatCompact(t.totalTokens)}
          icon={<Coins />}
          sub={caption(
            delta(t.totalTokens, p.totalTokens),
            `${formatCompact(t.inputTokens)} in`,
            `${formatCompact(t.outputTokens)} out`,
            t.cacheReadTokens > 0 && `${formatPct((t.cacheReadTokens / Math.max(1, t.inputTokens)) * 100, 0)} cached`,
          )}
        />
        <Stat
          label="Cost per interaction"
          value={formatUsd(costPer, { precise: true })}
          icon={<Receipt />}
          sub={caption(delta(costPer, prevCostPer, 'up'), t.calls > 0 && `${formatUsd(t.costUsd / t.calls, { precise: true })} per call`)}
        />
        <Stat
          label="Flagged interactions"
          value={formatCompact(t.flaggedInteractions)}
          tone={t.flaggedInteractions ? 'amber' : 'neutral'}
          icon={<ShieldAlert />}
          to={link('/llm/interactions', { q: 'flags:*' })}
          sub={caption(
            delta(t.flaggedInteractions, p.flaggedInteractions, 'up'),
            `${t.interactions ? formatPct((t.flaggedInteractions / t.interactions) * 100, 1) : '0%'} of interactions`,
          )}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <ChartCard title="Model calls" value={`${countOf(t.calls, 'call')} by model`}>
          <TimeseriesChart series={callSeries} type="bars" stacked format={formatCount} {...chart} />
        </ChartCard>
        <ChartCard title="Tokens" value={`${formatCompact(t.inputTokens)} input · ${formatCompact(t.outputTokens)} output`}>
          <TimeseriesChart series={tokenSeries} type="bars" stacked format={formatCompact} legend="always" {...chart} />
        </ChartCard>
        <ChartCard
          title="Cost"
          value={`${formatUsd(t.costUsd)} by ${costBy === 'app' ? 'app' : 'model'}`}
          actions={
            <SegmentedControl
              size="sm"
              value={costBy === 'app' ? 'app' : 'model'}
              onChange={(v) => setCostBy(v)}
              options={[
                { value: 'model', label: 'Model' },
                { value: 'app', label: 'App' },
              ]}
            />
          }
        >
          <TimeseriesChart series={costSeries} type="bars" stacked format={(v) => formatUsd(v)} {...chart} />
        </ChartCard>
        <ChartCard title="Latency" value={`p50 ${formatDur(t.p50Ms)} · p95 ${formatDur(t.p95Ms)} per model call`}>
          <TimeseriesChart series={latencySeries} format={formatDurTick} legend="always" {...chart} />
        </ChartCard>
        <ChartCard title="Errors" value={`${countOf(t.errors, 'failed call')} · ${formatErrorRate(t.errorRate)}`}>
          <TimeseriesChart
            series={[{ key: 'errors', label: 'Errors', points: series.errors, color: ERROR_COLOR }]}
            type="bars"
            format={formatCount}
            {...chart}
          />
        </ChartCard>
        <ChecksCard data={data} />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <TopModels data={data} />
        <TopApps data={data} />
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <TopTemplates data={data} />
        <Evaluations evaluations={data.evaluations} />
      </div>
      <RecentlyFlagged data={data} />
    </div>
  );
}

function CardTitle({ title, sub, action }: { title: string; sub?: string; action?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 border-b border-zinc-800/80 px-4 py-3">
      <div className="min-w-0 flex-1">
        <h2 className="text-[13px] font-medium text-zinc-200">{title}</h2>
        {sub && <div className="mt-0.5 truncate text-xs text-zinc-500">{sub}</div>}
      </div>
      {action}
    </div>
  );
}

function ChecksCard({ data }: { data: LlmOverview }) {
  const link = useLlmLink();
  const max = Math.max(1, ...data.flags.map((f) => f.count));
  return (
    <ChartCard
      title="Checks"
      value={data.flags.length ? `${formatCompact(data.flags.reduce((a, f) => a + f.count, 0))} findings on spans` : 'Quality, reliability and security checks'}
      actions={
        <Link to={link('/llm/settings')} className="text-xs text-zinc-500 hover:text-zinc-200">
          Configure
        </Link>
      }
    >
      {!data.flags.length ? (
        <div className="flex h-[180px] flex-col items-center justify-center gap-2 text-center text-xs text-zinc-500">
          <ShieldCheck className="size-6 text-emerald-400/80" />
          No errors, refusals, truncations, PII, secrets or prompt injections in this range.
        </div>
      ) : (
        <ul
          className={clsx(
            '-mx-1 h-[180px] overflow-y-auto',
            data.flags.length > 6 ? 'grid grid-flow-col grid-cols-2 content-start gap-x-3 gap-y-0.5' : 'space-y-0.5',
          )}
          style={data.flags.length > 6 ? { gridTemplateRows: `repeat(${Math.ceil(data.flags.length / 2)}, auto)` } : undefined}
        >
          {data.flags.map(({ flag, count }) => {
            const Icon = flagIcon(flag);
            return (
              <li key={flag}>
                <Link
                  to={link('/llm/interactions', { scope: 'spans', q: formatSearchTerm('flags', flag) })}
                  className="group relative flex items-center gap-2 rounded px-1 py-1 text-[12.5px] hover:bg-zinc-800/40"
                  title={LLM_FLAG_INFO[flag]?.description}
                >
                  <span className="absolute inset-y-1 left-0 rounded-r bg-zinc-800/40" style={{ width: `${(count / max) * 100}%` }} />
                  <Icon className={clsx('relative size-3.5 shrink-0', TONE_TEXT[flagTone(flag)] ?? 'text-zinc-400')} />
                  <span className="relative truncate text-zinc-300 group-hover:text-zinc-50">{LLM_FLAG_INFO[flag]?.label ?? flag}</span>
                  <span className="tabular relative ml-auto text-zinc-400">{formatCompact(count)}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </ChartCard>
  );
}

function TopModels({ data }: { data: LlmOverview }) {
  const navigate = useNavigate();
  const link = useLlmLink();
  const total = Math.max(1e-12, data.totals.costUsd);
  return (
    <Card className="overflow-hidden">
      <CardTitle
        title="Models"
        sub="Calls, latency and cost per model"
        action={
          <ButtonLink to={link('/llm/models')} size="xs" variant="ghost">
            All models <ArrowRight className="size-3.5" />
          </ButtonLink>
        }
      />
      {!data.topModels.length ? (
        <EmptyState compact icon={<Cpu />} title="No model calls" description="No LLM or embedding calls in this range." />
      ) : (
        <Table>
          <THead>
            <TH>Model</TH>
            <TH className="text-right">Calls</TH>
            <TH className="text-right">p95</TH>
            <TH className="text-right">Cost</TH>
          </THead>
          <tbody>
            {data.topModels.slice(0, 8).map((m) => (
              <TR
                key={`${m.provider}-${m.model}`}
                onClick={() => navigate(link('/llm/interactions', { scope: 'calls', q: formatSearchTerm('model', m.model) }))}
              >
                <TD className="w-full max-w-0 min-w-40">
                  <ModelChip model={m.model} provider={m.provider} className="text-zinc-200" />
                  <div className="mt-0.5 truncate pl-3.5 text-[11px] text-zinc-500">
                    {m.provider ?? 'unknown provider'} ·{' '}
                    <span className="tabular" title={`${formatCompact(m.inputTokens)} input · ${countOf(m.outputTokens, 'output token')}`}>
                      {m.outputTokens
                        ? `${formatTokens(m.inputTokens)} → ${formatTokens(m.outputTokens)} tokens`
                        : `${formatTokens(m.inputTokens)} input tokens`}
                    </span>
                  </div>
                </TD>
                <TD className="text-right whitespace-nowrap">
                  <div className="tabular">{formatCompact(m.calls)}</div>
                  <div className={clsx('tabular mt-0.5 text-[11px]', m.errors ? 'text-rose-300' : 'text-zinc-500')}>
                    {m.calls ? `${formatErrorRate((m.errors / m.calls) * 100)} errors` : '—'}
                  </div>
                </TD>
                <TD className="tabular text-right">{formatDur(m.p95Ms)}</TD>
                <TD className="text-right">
                  <div className="flex items-center justify-end gap-2">
                    <Cost value={m.costUsd} unpriced={m.unpricedCalls > 0 && !m.costUsd} />
                    <span className="h-1.5 w-12 overflow-hidden rounded-full bg-zinc-800" title={`${formatPct((m.costUsd / total) * 100, 1)} of cost`}>
                      <span
                        className="block h-full rounded-full"
                        style={{ width: `${Math.min(100, (m.costUsd / total) * 100)}%`, background: modelColor(m.model) }}
                      />
                    </span>
                  </div>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function TopApps({ data }: { data: LlmOverview }) {
  const { app, set } = useLlmFilters();
  return (
    <Card className="overflow-hidden">
      <CardTitle title="ML apps" sub={app ? `Filtered to ${app}` : 'Click an app to focus every chart on it'} />
      {!data.topApps.length ? (
        <EmptyState compact icon={<Sparkles />} title="No apps" description="No interactions in this range." />
      ) : (
        <Table>
          <THead>
            <TH>App</TH>
            <TH className="text-right">Interactions</TH>
            <TH className="text-right" title="Interactions whose root span failed">
              Failed
            </TH>
            <TH className="text-right">p95</TH>
            <TH priority={3} className="text-right">Tokens</TH>
            <TH className="text-right">Cost</TH>
          </THead>
          <tbody>
            {data.topApps.slice(0, 8).map((a) => (
              <TR key={a.mlApp} selected={a.mlApp === app} onClick={() => set('app', a.mlApp === app ? '' : a.mlApp)}>
                <TD>
                  <span className="flex max-w-40 min-w-0 items-center gap-2" title={`${a.mlApp}: ${countOf(a.calls, 'model call')}`}>
                    <span className="size-2 shrink-0 rounded-[2px]" style={{ background: modelColor(a.mlApp) }} />
                    <span className="truncate font-medium text-zinc-200">{a.mlApp}</span>
                  </span>
                </TD>
                <TD className="tabular text-right">{formatCompact(a.interactions)}</TD>
                <TD className={clsx('tabular text-right', a.errors ? 'text-rose-300' : 'text-zinc-500')}>
                  {a.interactions ? formatErrorRate((a.errors / a.interactions) * 100) : '—'}
                </TD>
                <TD className="tabular text-right">{formatDur(a.p95Ms)}</TD>
                <TD priority={3} className="tabular text-right">{formatCompact(a.totalTokens)}</TD>
                <TD className="tabular text-right">{formatUsd(a.costUsd)}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function TopTemplates({ data }: { data: LlmOverview }) {
  const navigate = useNavigate();
  const link = useLlmLink();
  return (
    <Card className="overflow-hidden">
      <CardTitle
        title="Prompt templates"
        sub="Highest-cost templates and their cost trend"
        action={
          <ButtonLink to={link('/llm/templates')} size="xs" variant="ghost">
            All templates <ArrowRight className="size-3.5" />
          </ButtonLink>
        }
      />
      {!data.topTemplates.length ? (
        <EmptyState
          compact
          icon={<ClipboardCheck />}
          title="No prompt templates"
          description="Model calls are grouped by the template name they report, or else by the text of their system prompt."
        />
      ) : (
        <Table>
          <THead>
            <TH>Template</TH>
            <TH className="text-right">Calls</TH>
            <TH className="text-right">Avg cost</TH>
            <TH className="text-right">Cost</TH>
            <TH priority={3} className="text-right">Trend</TH>
          </THead>
          <tbody>
            {data.topTemplates.slice(0, 6).map((tpl) => (
              <TR
                key={`${tpl.templateId}-${tpl.version}`}
                onClick={() => navigate(link('/llm/interactions', { scope: 'calls', q: formatSearchTerm('template_id', tpl.templateId) }))}
              >
                <TD>
                  <div className="max-w-44">
                    <div className="truncate font-medium text-zinc-200" title={tpl.name}>
                      {tpl.name}
                    </div>
                    <div className="truncate text-[11px] text-zinc-500">
                      {tpl.version ? `${versionLabel(tpl.version)} · ` : ''}
                      {tpl.mlApp}
                    </div>
                  </div>
                </TD>
                <TD className="tabular text-right">{formatCompact(tpl.calls)}</TD>
                <TD className="text-right">
                  <Cost value={tpl.avgCostUsd} precise />
                </TD>
                <TD className="tabular text-right">{formatUsd(tpl.costUsd)}</TD>
                <TD priority={3} className="text-right">
                  <Sparkline points={tpl.costSeries} color="#fbbf24" width={72} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function EvaluationSummaryValue({ e }: { e: LlmEvaluationSummary }) {
  if (e.metricType === 'boolean')
    return (
      <span className={clsx('tabular', e.avg !== null && e.avg < 0.8 ? 'text-amber-300' : 'text-emerald-300')}>
        {e.avg === null ? '—' : `${formatPct(e.avg * 100, 1)} true`}
      </span>
    );
  if (e.metricType === 'score') return <span className="tabular text-zinc-100">{e.avg === null ? '—' : `avg ${Number(e.avg.toPrecision(3))}`}</span>;
  const lead = e.top[0];
  if (!lead || !e.count) return <span className="text-zinc-600">—</span>;
  const share = (n: number) => (n / e.count) * 100;
  return (
    <span
      className="inline-flex max-w-full items-center justify-end gap-2 whitespace-nowrap"
      title={e.top.map((v) => `${v.value}: ${formatCompact(v.count)} (${formatPct(share(v.count), 0)})`).join('\n')}
    >
      <span className="min-w-0 truncate text-zinc-200">{lead.value}</span>
      <span className="tabular text-zinc-500">{formatPct(share(lead.count), 0)}</span>
      <span className="flex h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-zinc-800" aria-hidden>
        {e.top.map((v) => (
          <span key={v.value} className="h-full" style={{ width: `${share(v.count)}%`, background: modelColor(v.value) }} />
        ))}
      </span>
    </span>
  );
}

function Evaluations({ evaluations }: { evaluations: LlmEvaluationSummary[] }) {
  return (
    <Card className="overflow-hidden">
      <CardTitle title="Evaluations" sub="Scores and labels posted by your evaluators" />
      {!evaluations.length ? (
        <EmptyState
          compact
          icon={<ClipboardCheck />}
          title="No evaluations yet"
          description={
            <>
              Send scores, labels or pass/fail results for any span to <span className="font-mono text-zinc-400">POST /api/v1/llm/evaluations</span>. Examples
              are on the Settings tab.
            </>
          }
        />
      ) : (
        <Table>
          <THead>
            <TH>Evaluation</TH>
            <TH>Type</TH>
            <TH className="text-right">Results</TH>
            <TH className="text-right">Summary</TH>
          </THead>
          <tbody>
            {evaluations.map((e) => (
              <TR key={`${e.label}-${e.metricType}`}>
                <TD className="font-medium text-zinc-200">{e.label}</TD>
                <TD className="text-zinc-400">{e.metricType}</TD>
                <TD className="tabular text-right">{formatCompact(e.count)}</TD>
                <TD className="text-right">
                  <EvaluationSummaryValue e={e} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

function RecentlyFlagged({ data }: { data: LlmOverview }) {
  const navigate = useNavigate();
  const link = useLlmLink();
  return (
    <Card className="overflow-hidden">
      <CardTitle
        title="Recently flagged"
        sub="Latest spans with errors, refusals, truncation, PII, secrets or prompt injection"
        action={
          <ButtonLink to={link('/llm/interactions', { q: 'flags:*' })} size="xs" variant="ghost">
            Explore <ArrowRight className="size-3.5" />
          </ButtonLink>
        }
      />
      {!data.flagged.length ? (
        <EmptyState compact icon={<ShieldCheck />} title="Nothing flagged" description="No span in this range tripped a check." />
      ) : (
        <Table>
          <THead>
            <TH className="w-24">Time</TH>
            <TH>Span</TH>
            <TH>Model</TH>
            <TH>Checks</TH>
            <TH className="text-right">Cost</TH>
          </THead>
          <tbody>
            {data.flagged.slice(0, 10).map((s) => (
              <TR key={`${s.traceId}-${s.spanId}`} onClick={() => navigate(interactionPath(s.traceId, s.spanId))}>
                <TD className="text-xs whitespace-nowrap text-zinc-500">{relativeTime(s.start)}</TD>
                <TD className="max-w-[28rem]">
                  <div className="flex min-w-0 items-center gap-2">
                    <KindIcon kind={s.kind} />
                    <span className="shrink-0 font-medium text-zinc-200">{s.name}</span>
                    <Preview text={s.status === 'error' ? s.errorMessage : (s.outputPreview ?? s.inputPreview)} dim className="min-w-0 text-xs" />
                  </div>
                </TD>
                <TD className="max-w-44">
                  <ModelChip model={s.model} provider={s.provider} />
                </TD>
                <TD>
                  <FlagList flags={s.flags} max={3} />
                </TD>
                <TD className="text-right">
                  <Cost value={s.costUsd} precise />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
