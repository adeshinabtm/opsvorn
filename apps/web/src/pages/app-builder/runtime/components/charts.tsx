// Chart components: time series (telemetry results or plain series), bar and pie charts.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { AXIS_PROPS, BAR_CURSOR, CHART_COLORS, ChartTooltip, GRID_PROPS } from '../../../../components/charts';
import { TimeseriesChart, type TimeseriesSeries } from '../../../../components/timeseries';
import { asDate, asList, asNumber, asText, formatAxis, formatValue, pathGet } from '../props';
import type { RenderProps } from '../types';

/** The height of an element, kept up to date. */
function useHeight<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [h, setH] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setH(Math.floor(e?.contentRect.height ?? 0)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, h] as const;
}

function ChartFrame({ title, children }: { title: string; children: (height: number) => ReactNode }) {
  const [ref, h] = useHeight<HTMLDivElement>();
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/40 p-3">
      {title && <div className="mb-2 truncate text-xs font-medium text-zinc-300">{title}</div>}
      <div ref={ref} className="min-h-0 flex-1">
        {h > 0 && children(h)}
      </div>
    </div>
  );
}

const MAX_SERIES = 50;
const MAX_POINTS = 5000;

function toPoint(p: unknown): [number, number | null] | null {
  let t: unknown;
  let v: unknown;
  if (Array.isArray(p)) [t, v] = p;
  else if (p && typeof p === 'object') {
    const o = p as Record<string, unknown>;
    t = o.t ?? o.time ?? o.timestamp ?? o.ts ?? o.x ?? o.date;
    v = o.v ?? o.value ?? o.y ?? o.count;
  } else return null;
  const at = asDate(t)?.getTime();
  if (at === undefined || !Number.isFinite(at)) return null;
  return [at, asNumber(v)];
}

/** Series from a telemetry query result, a list of `{label, points}` or a list of points. */
export function toSeries(raw: unknown): TimeseriesSeries[] {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const list = obj && Array.isArray(obj.series) ? obj.series : obj && Array.isArray(obj.points) ? [obj] : asList(raw);
  if (!list.length) return [];
  const looksLikePoints = list.every((x) => Array.isArray(x) || (x && typeof x === 'object' && !Array.isArray((x as Record<string, unknown>).points)));
  const groups = looksLikePoints ? [{ label: 'value', points: list }] : list;
  return groups.slice(0, MAX_SERIES).flatMap((s, i) => {
    const o = (s ?? {}) as Record<string, unknown>;
    const points = asList(o.points).slice(-MAX_POINTS).map(toPoint).filter((p): p is [number, number | null] => p !== null);
    points.sort((a, b) => a[0] - b[0]);
    const label = asText(o.label ?? o.name ?? o.group) || `series ${i + 1}`;
    return [{ key: `${i}:${label}`, label, points }];
  });
}

export function TimeseriesView({ props }: RenderProps) {
  const series = useMemo(() => toSeries(props.series), [props.series]);
  const range = props.series && typeof props.series === 'object' && !Array.isArray(props.series) ? (props.series as Record<string, unknown>) : null;
  const format = String(props.format ?? 'number');
  const type = props.chartType === 'bar' ? 'bars' : props.chartType === 'area' ? 'area' : 'line';
  const legend = series.length > 1 ? 30 : 0;
  return (
    <ChartFrame title={asText(props.title)}>
      {(h) => (
        <TimeseriesChart
          series={series}
          type={type}
          stacked={props.stacked === true}
          height={Math.max(60, h - legend)}
          from={asNumber(range?.from) ?? undefined}
          to={asNumber(range?.to) ?? undefined}
          format={(v) => formatValue(v, format)}
        />
      )}
    </ChartFrame>
  );
}

const keysOf = (raw: unknown) =>
  asText(raw)
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
    .slice(0, 8);

export function BarChartView({ comp, props, rt }: RenderProps) {
  const rows = useMemo(() => asList(props.data).slice(0, 500), [props.data]);
  const xKey = asText(props.xKey) || 'name';
  const yKeys = keysOf(props.yKeys);
  const values = yKeys.length ? yKeys : ['value'];
  const valueList = values.join(',');
  const data = useMemo(
    () => rows.map((r) => ({ __x: asText(pathGet(r, xKey)), ...Object.fromEntries(valueList.split(',').map((k, i) => [`y${i}`, asNumber(pathGet(r, k))])) })),
    [rows, xKey, valueList],
  );
  const format = String(props.format ?? 'number');
  const horizontal = props.horizontal === true;
  const click = (index: number) => {
    const row = rows[index];
    if (row === undefined) return;
    rt.setUi(comp.id, { selectedBar: row });
    void rt.fire(comp.id, 'barClick', { row, index });
  };
  return (
    <ChartFrame title={asText(props.title)}>
      {(h) =>
        !rows.length ? (
          <div style={{ height: h }} className="flex items-center justify-center rounded-md border border-dashed border-zinc-800 text-xs text-zinc-500">
            No data
          </div>
        ) : (
          <div style={{ height: h }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} layout={horizontal ? 'vertical' : 'horizontal'} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid {...GRID_PROPS} vertical={horizontal} horizontal={!horizontal} />
                {horizontal ? (
                  <>
                    <XAxis type="number" {...AXIS_PROPS} tickFormatter={(v: number) => formatAxis(v, format)} />
                    <YAxis type="category" dataKey="__x" {...AXIS_PROPS} width={96} />
                  </>
                ) : (
                  <>
                    <XAxis dataKey="__x" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={12} />
                    <YAxis {...AXIS_PROPS} width={48} tickFormatter={(v: number) => formatAxis(v, format)} />
                  </>
                )}
                <Tooltip cursor={BAR_CURSOR} content={(p) => <ChartTooltip props={p} format={(v) => formatValue(v, format)} title={(l) => asText(l)} />} />
                {values.map((k, i) => (
                  <Bar
                    key={k}
                    dataKey={`y${i}`}
                    name={k}
                    stackId={props.stacked === true ? 'stack' : undefined}
                    fill={CHART_COLORS[i % CHART_COLORS.length]}
                    fillOpacity={0.85}
                    isAnimationActive={false}
                    maxBarSize={40}
                    className="cursor-pointer"
                    onClick={(_d, index) => click(index)}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )
      }
    </ChartFrame>
  );
}

export function PieChartView({ comp, props, rt }: RenderProps) {
  const rows = useMemo(() => asList(props.data).slice(0, 100), [props.data]);
  const labelKey = asText(props.labelKey) || 'name';
  const valueKey = asText(props.valueKey) || 'value';
  const format = String(props.format ?? 'number');
  const data = useMemo(
    () => rows.map((r, index) => ({ name: asText(pathGet(r, labelKey)) || `#${index + 1}`, value: Math.max(0, asNumber(pathGet(r, valueKey)) ?? 0), index })),
    [rows, labelKey, valueKey],
  );
  const total = data.reduce((s, d) => s + d.value, 0);
  const click = (index: number) => {
    const row = rows[index];
    if (row === undefined) return;
    rt.setUi(comp.id, { selectedSlice: row });
    void rt.fire(comp.id, 'sliceClick', { row, index });
  };
  return (
    <ChartFrame title={asText(props.title)}>
      {(h) =>
        total <= 0 ? (
          <div style={{ height: h }} className="flex items-center justify-center rounded-md border border-dashed border-zinc-800 text-xs text-zinc-500">
            No data
          </div>
        ) : (
          <div style={{ height: h }} className="@container flex min-w-0 items-center gap-3">
            <div className="h-full min-w-0 flex-1">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Tooltip content={(p) => <ChartTooltip props={p} format={(v) => `${formatValue(v, format)} (${((v / total) * 100).toFixed(1)}%)`} title={() => ''} />} />
                  <Pie data={data} dataKey="value" nameKey="name" innerRadius={props.donut === false ? 0 : '58%'} outerRadius="92%" stroke="var(--color-zinc-900)" strokeWidth={2} isAnimationActive={false} onClick={(_d, index) => click(index)}>
                    {data.map((d, i) => (
                      <Cell key={d.index} fill={CHART_COLORS[i % CHART_COLORS.length]} className="cursor-pointer" />
                    ))}
                  </Pie>
                </PieChart>
              </ResponsiveContainer>
            </div>
            <ul className="max-h-full w-[45%] shrink-0 space-y-1 overflow-auto text-[11px]">
              {data.map((d, i) => (
                <li key={d.index}>
                  <button type="button" onClick={() => click(d.index)} className="grid w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-center gap-x-1.5 text-left text-zinc-400 hover:text-zinc-200 @[26rem]:grid-cols-[auto_minmax(0,1fr)_auto]">
                    <span className="size-2 shrink-0 rounded-sm" style={{ background: CHART_COLORS[i % CHART_COLORS.length] }} />
                    <span className="truncate" title={d.name}>{d.name}</span>
                    <span className="col-start-2 wrap-anywhere text-zinc-500 tabular @[26rem]:col-start-3 @[26rem]:text-right">{formatValue(d.value, format)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )
      }
    </ChartFrame>
  );
}
