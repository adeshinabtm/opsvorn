// The metrics explorer (/metrics): query rows (builder or code), formulas, the chart and its legend.
// All state lives in the URL (see state.ts) so any view can be shared; other areas link here with ?q=.
import { clsx } from 'clsx';
import { BellPlus, ChartArea, ChartColumn, ChartLine, Copy, Database, Link2, Plus, Share2, SquareFunction, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import type { MetricSeries } from '@shared/metrics';
import { formatDurationSeconds } from '@shared/metrics-query';
import { EmptyState, copyText } from '../../components/data';
import { SegmentedControl, Toggle } from '../../components/form';
import { Menu } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Button, ButtonLink, Card, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { newMonitorLink } from '../monitors/query/model';
import { AskAiQuery } from '../assistant/AskAi';
import { eventMarkers, thinMarkerLabels, useChangeEvents } from '../events/api';
import { useMetricNames, useMetricQuery } from './api';
import { LegendTable } from './Legend';
import { MetricsHeader, MetricTypeBadge, commonUnit, rememberExplorerSearch, seriesColors, useChartScale } from './parts';
import { FormulaRowEditor, QueryRowEditor } from './QueryEditor';
import {
  MAX_FORMULA_ROWS,
  MAX_QUERY_ROWS,
  compileExplorer,
  formulaName,
  inlineExpression,
  nextQueryName,
  readExplorerState,
  writeExplorerState,
  type ExplorerState,
  type Viz,
} from './state';

const TOOLTIP_CAP =
  '[&_.recharts-tooltip-wrapper_.flex-col]:max-h-72 [&_.recharts-tooltip-wrapper_.flex-col]:overflow-hidden [&_.recharts-tooltip-wrapper_.flex-1]:max-w-80 [&_.recharts-tooltip-wrapper_.flex-1]:truncate';

function renameFormulaRefs(hidden: string[], removed: number): string[] {
  return hidden
    .filter((h) => h !== formulaName(removed))
    .map((h) => {
      const m = /^f(\d+)$/.exec(h);
      return m && Number(m[1]) - 1 > removed ? formulaName(Number(m[1]) - 2) : h;
    });
}

export default function Explorer() {
  useDocumentTitle('Metrics explorer');
  const canCreate = useCan('responder');
  const range = useTimeRange('1h');
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => readExplorerState(params), [params]);
  const update = useCallback(
    (fn: (s: ExplorerState) => ExplorerState) => setParams((prev) => writeExplorerState(prev, fn(readExplorerState(prev))), { replace: true }),
    [setParams],
  );
  useEffect(() => rememberExplorerSearch(location.search), [location.search]);
  const showEvents = params.get('events') === '1';
  const setShowEvents = (on: boolean) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (on) next.set('events', '1');
        else next.delete('events');
        return next;
      },
      { replace: true },
    );
  const changeEvents = useChangeEvents({ from: range.from, to: range.to, enabled: showEvents });
  const markers = useMemo(
    () => (showEvents ? thinMarkerLabels(eventMarkers(changeEvents.data, { withService: true }), range.from, range.to) : undefined),
    [showEvents, changeEvents.data, range.from, range.to],
  );

  const compiled = useMemo(() => compileExplorer(state), [state]);
  const request = useMemo(() => (compiled.request ? { ...compiled.request, from: range.from, to: range.to } : null), [compiled.request, range.from, range.to]);
  const query = useMetricQuery(request);
  const result = request ? query.data : undefined;
  const series = useMemo(() => result?.series ?? [], [result]);

  const requestKey = JSON.stringify(compiled.request);
  const [focus, setFocus] = useState<Set<string> | null>(null);
  useEffect(() => setFocus(null), [requestKey]);
  const [autoFocusRow, setAutoFocusRow] = useState<string | null>(null);

  const hidden = useMemo(() => new Set(state.hidden), [state.hidden]);
  const validRefs = useMemo(() => state.queries.filter((q) => compiled.queries[q.name]?.ok).map((q) => q.name), [state.queries, compiled.queries]);
  const outputs = useMemo(
    () => [...validRefs, ...state.formulas.map((_, i) => (compiled.formulas[i]?.ok ? formulaName(i) : null)).filter((n): n is string => n !== null)],
    [validRefs, state.formulas, compiled.formulas],
  );
  const visibleOutputs = outputs.filter((n) => !hidden.has(n));
  const rowName = useCallback((s: MetricSeries) => compiled.outputName[s.query] ?? s.query, [compiled.outputName]);
  const multiple = new Set(series.map((s) => s.query)).size > 1;

  const colors = useMemo(() => seriesColors(series), [series]);
  const unit = useMemo(() => commonUnit(series.filter((s) => !s.band)), [series]);
  const drawBands = state.viz === 'line' || (state.viz === 'area' && !state.stacked);
  const chartSeries = useMemo(
    () =>
      series
        .filter((s) => (!focus || focus.has(s.id)) && (drawBands || (s.band !== 'upper' && s.band !== 'lower')))
        .map((s) => ({ key: s.id, label: multiple ? `${rowName(s)} · ${s.label}` : s.label, points: s.points, color: colors.get(s.id) })),
    [series, focus, drawBands, multiple, rowName, colors],
  );
  const chart = useChartScale(chartSeries, unit, state.stacked && state.viz !== 'line');
  const chartTo = useMemo(() => {
    let to = range.to;
    for (const s of series) if (s.band === 'forecast' && s.points.length) to = Math.max(to, s.points[s.points.length - 1][0]);
    return to;
  }, [series, range.to]);

  // ------------------------------------------------------------ row actions

  const setQueryText = (name: string, text: string) => update((s) => ({ ...s, queries: s.queries.map((q) => (q.name === name ? { ...q, text } : q)) }));
  const toggleHidden = (name: string) => update((s) => ({ ...s, hidden: s.hidden.includes(name) ? s.hidden.filter((h) => h !== name) : [...s.hidden, name] }));
  const addQuery = (text = '') => {
    const name = nextQueryName(state.queries.map((q) => q.name));
    setAutoFocusRow(name);
    update((s) => ({ ...s, queries: [...s.queries, { name: nextQueryName(s.queries.map((q) => q.name)), text }] }));
  };
  const duplicateQuery = (name: string) =>
    update((s) => {
      const i = s.queries.findIndex((q) => q.name === name);
      if (i < 0) return s;
      const copy = { name: nextQueryName(s.queries.map((q) => q.name)), text: s.queries[i].text };
      return { ...s, queries: [...s.queries.slice(0, i + 1), copy, ...s.queries.slice(i + 1)] };
    });
  const removeQuery = (name: string) =>
    update((s) => {
      const queries = s.queries.filter((q) => q.name !== name);
      return { ...s, queries: queries.length ? queries : [{ name: 'a', text: '' }], hidden: s.hidden.filter((h) => h !== name) };
    });
  const addFormula = () => {
    setAutoFocusRow(formulaName(state.formulas.length));
    update((s) => ({ ...s, formulas: [...s.formulas, { expression: '', alias: '' }] }));
  };

  // ------------------------------------------------------------ copy & share

  const copy = async (text: string, what: string) => {
    if (await copyText(text)) toast.success(`${what} copied`);
    else toast.error('Could not copy to the clipboard');
  };
  const absoluteLink = () => {
    const p = new URLSearchParams(params);
    p.delete('t');
    p.set('from', String(Math.round(range.from)));
    p.set('to', String(Math.round(range.to)));
    return `${window.location.origin}${location.pathname}?${p.toString()}`;
  };
  const copyItems = visibleOutputs
    .map((name) => ({ name, expr: inlineExpression(state, name) }))
    .filter((x): x is { name: string; expr: string } => Boolean(x.expr));

  // A metric monitor on the valid queries and the first visible formula (see the monitors prefill contract).
  const monitorLink = useMemo(() => {
    const queries = state.queries
      .filter((q) => compiled.queries[q.name]?.ok)
      .map((q) => ({ name: q.name, source: 'metrics' as const, query: q.text.trim(), ...(hidden.has(q.name) ? { hidden: true } : {}) }));
    if (!queries.length) return null;
    const formula = state.formulas.find((f, i) => compiled.formulas[i]?.ok && !hidden.has(formulaName(i)) && f.expression.trim());
    return newMonitorLink('metric', queries, formula?.expression);
  }, [state.queries, state.formulas, compiled.queries, compiled.formulas, hidden]);

  const emptyEditor = !compiled.request && state.queries.length === 1 && !state.queries[0].text.trim() && state.formulas.length === 0;
  const allHidden = Boolean(compiled.request) && visibleOutputs.length === 0;

  return (
    <>
      <MetricsHeader
        tab="explorer"
        actions={
          <>
            <AskAiQuery
              source="metrics"
              current={state.queries[0]?.text}
              apply={(p, query) => {
                const s = readExplorerState(p);
                s.queries[0] = { ...s.queries[0], text: query };
                return writeExplorerState(p, s);
              }}
            />
            <TimeRangePicker value={range} />
          </>
        }
      />

      <Card className="mb-4">
        <div className="flex flex-col gap-0.5 p-2">
          {state.queries.map((q) => (
            <QueryRowEditor
              key={q.name}
              row={q}
              parse={compiled.queries[q.name] ?? null}
              hidden={hidden.has(q.name)}
              canRemove={state.queries.length > 1 || Boolean(q.text)}
              canDuplicate={state.queries.length < MAX_QUERY_ROWS && Boolean(q.text)}
              autoFocus={autoFocusRow === q.name}
              onChange={(text) => setQueryText(q.name, text)}
              onToggleHidden={() => toggleHidden(q.name)}
              onRemove={() => removeQuery(q.name)}
              onDuplicate={() => duplicateQuery(q.name)}
            />
          ))}
          {state.formulas.map((f, i) => (
            <FormulaRowEditor
              key={formulaName(i)}
              name={formulaName(i)}
              row={f}
              refs={validRefs}
              hidden={hidden.has(formulaName(i))}
              autoFocus={autoFocusRow === formulaName(i)}
              onChange={(patch) => update((s) => ({ ...s, formulas: s.formulas.map((x, j) => (j === i ? { ...x, ...patch } : x)) }))}
              onToggleHidden={() => toggleHidden(formulaName(i))}
              onRemove={() => update((s) => ({ ...s, formulas: s.formulas.filter((_, j) => j !== i), hidden: renameFormulaRefs(s.hidden, i) }))}
            />
          ))}
        </div>
        <div className="flex items-center gap-1 border-t border-zinc-800/70 px-3 py-2">
          <Button size="xs" variant="ghost" icon={<Plus />} disabled={state.queries.length >= MAX_QUERY_ROWS} onClick={() => addQuery()}>
            Add query
          </Button>
          <Button size="xs" variant="ghost" icon={<SquareFunction />} disabled={state.formulas.length >= MAX_FORMULA_ROWS} onClick={addFormula}>
            Add formula
          </Button>
          <span className="ml-auto hidden text-[11px] text-zinc-600 md:inline">
            Formulas combine queries by name, e.g. <span className="font-mono text-zinc-500">a / b * 100</span> · press Enter in the code editor to run
          </span>
        </div>
      </Card>

      <Card>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-zinc-800/70 px-4 py-2.5">
          <SegmentedControl<Viz>
            size="sm"
            value={state.viz}
            onChange={(viz) => update((s) => ({ ...s, viz, stacked: viz === 'line' ? false : s.stacked }))}
            options={[
              { value: 'line', label: 'Line', icon: <ChartLine /> },
              { value: 'area', label: 'Area', icon: <ChartArea /> },
              { value: 'bars', label: 'Bars', icon: <ChartColumn /> },
            ]}
          />
          {state.viz !== 'line' && <Toggle size="sm" label="Stacked" checked={state.stacked} onChange={(stacked) => update((s) => ({ ...s, stacked }))} />}
          <Toggle size="sm" label="Show events" checked={showEvents} onChange={setShowEvents} />
          <div className="flex min-w-0 flex-1 items-center gap-2 text-[11px] text-zinc-500 max-sm:basis-full max-sm:empty:hidden">
            {result && request && (
              <span className="truncate">
                {chart.caption && (
                  <>
                    <span className="text-zinc-400" title="Unit of the values on the chart">
                      {chart.caption}
                    </span>{' '}
                    ·{' '}
                  </>
                )}
                {pluralize(result.series.length, 'series', 'series')} · {formatDurationSeconds(Math.round(result.step / 1000))} intervals · {result.resolution === 'raw' ? 'raw data' : result.resolution === 'rollup' ? '5-minute rollups' : 'raw + rollups'} ·{' '}
                {formatNumber(result.tookMs)} ms
              </span>
            )}
            {query.isFetching && request && <Spinner className="size-3 shrink-0" />}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <Menu
              width="w-[28rem]"
              trigger={({ toggle }) => (
                <Button size="xs" variant="ghost" icon={<Copy />} onClick={toggle} disabled={!copyItems.length}>
                  Copy
                </Button>
              )}
              items={[
                ...copyItems.map(({ name, expr }) => ({
                  label: (
                    <span className="flex items-center gap-2">
                      <span className="w-5 shrink-0 font-mono text-[11px] text-zinc-500">{name}</span>
                      <span className="truncate font-mono text-xs">{expr}</span>
                    </span>
                  ),
                  onClick: () => void copy(expr, 'Expression'),
                })),
                'divider' as const,
                {
                  label: 'Request as JSON',
                  icon: <Copy />,
                  disabled: !request,
                  onClick: () => request && void copy(JSON.stringify(request, null, 2), 'Request'),
                },
              ]}
            />
            {canCreate && (
              monitorLink ? (
                <ButtonLink to={monitorLink} size="xs" variant="ghost" icon={<BellPlus />} title="Alert on this query with a metric monitor">
                  Create monitor
                </ButtonLink>
              ) : (
                <Button size="xs" variant="ghost" icon={<BellPlus />} disabled title="Write a valid query first">
                  Create monitor
                </Button>
              )
            )}
            <Menu
              width="w-64"
              trigger={({ toggle }) => (
                <Button size="xs" variant="ghost" icon={<Share2 />} onClick={toggle}>
                  Share
                </Button>
              )}
              items={[
                { label: 'Copy link', icon: <Link2 />, hint: range.preset ? `last ${range.preset}` : undefined, onClick: () => void copy(window.location.href, 'Link') },
                { label: 'Copy link with fixed time', icon: <Link2 />, onClick: () => void copy(absoluteLink(), 'Link') },
              ]}
            />
          </div>
        </div>

        {result && request && result.warnings.length > 0 && (
          <div className="flex flex-col gap-1 border-b border-amber-500/15 bg-amber-500/[0.06] px-4 py-2 text-xs text-amber-200/90">
            {result.warnings.map((w) => (
              <div key={w} className="flex items-start gap-2">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-400" />
                {w}
              </div>
            ))}
          </div>
        )}
        {query.error && request && (
          <div className="flex items-start gap-2 border-b border-rose-500/15 bg-rose-500/[0.06] px-4 py-2 text-xs text-rose-200">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-rose-400" />
            {errorMessage(query.error)}
          </div>
        )}

        <div className="px-3 pt-3 pb-2">
          {emptyEditor ? (
            <QuickStart onPick={(name) => update((s) => ({ ...s, queries: [{ name: s.queries[0].name, text: `${name}{*}` }, ...s.queries.slice(1)] }))} />
          ) : (
            <TimeseriesChart
              series={chart.series}
              type={state.viz}
              stacked={state.stacked && state.viz !== 'line'}
              height={340}
              from={range.from}
              to={chartTo}
              format={chart.format}
              onZoom={range.setAbsolute}
              markers={markers}
              legend="none"
              loading={Boolean(request) && query.isLoading}
              emptyLabel={
                allHidden
                  ? 'Every query is hidden — click an eye icon to show one'
                  : !request
                    ? 'Fix the highlighted query to see a graph'
                    : 'No data matches this query in the selected time range'
              }
              className={TOOLTIP_CAP}
            />
          )}
        </div>

        {series.length > 0 && !emptyEditor && (
          <div className="border-t border-zinc-800/70">
            <div className="flex items-center gap-2 px-4 pt-2 pb-1 text-[11px] text-zinc-500">
              <span>{focus ? `${focus.size} of ${pluralize(series.length, 'series', 'series')} shown` : 'Click a series to show only it, ⌘/Shift-click to toggle several'}</span>
              {focus && (
                <button type="button" onClick={() => setFocus(null)} className="cursor-pointer text-accent-300 hover:text-accent-200">
                  Show all
                </button>
              )}
            </div>
            <LegendTable series={series} colors={colors} rowName={rowName} focus={focus} onFocus={setFocus} />
          </div>
        )}
      </Card>
    </>
  );
}

function QuickStart({ onPick }: { onPick: (name: string) => void }) {
  const names = useMetricNames('', true);
  const list = names.data ?? [];
  if (names.isLoading)
    return (
      <div className="flex h-[340px] items-center justify-center">
        <Spinner className="size-4 text-zinc-500" />
      </div>
    );
  if (!list.length)
    return (
      <EmptyState
        icon={<Database />}
        title="No metrics yet"
        description="Send metrics with the Opsvorn Agent, OpenTelemetry (OTLP), StatsD or Prometheus remote write."
        className="min-h-[340px]"
      />
    );
  return (
    <div className="flex min-h-[340px] flex-col items-center justify-center gap-4 px-2 py-4 text-center sm:px-6">
      <div>
        <h3 className="text-sm font-semibold text-zinc-100">Graph a metric</h3>
        <p className="mt-1 text-xs text-zinc-500">Search for a metric in the query row above, or start from one reporting now:</p>
      </div>
      <div className="flex w-full max-w-3xl flex-wrap justify-center gap-1.5">
        {list.slice(0, 18).map((m) => (
          <button
            key={m.name}
            type="button"
            onClick={() => onPick(m.name)}
            className={clsx(
              'inline-flex max-w-full cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950/50 px-2 py-1 font-mono text-xs text-zinc-300 transition-colors',
              'hover:border-accent-500/50 hover:bg-accent-500/10 hover:text-zinc-50',
            )}
          >
            <span className="wrap-anywhere">{m.name}</span>
            <MetricTypeBadge type={m.type} className="h-4 px-1 font-sans text-[10px]" />
          </button>
        ))}
      </div>
    </div>
  );
}
