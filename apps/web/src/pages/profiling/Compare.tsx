import { ArrowLeftRight, Crosshair, GitCompareArrows, TrendingDown, TrendingUp } from 'lucide-react';
import { type ReactNode, useMemo, useRef } from 'react';
import { Link } from 'react-router';
import { serviceLabel } from '@shared/apm';
import type { DiffResponse, FunctionChange, ProfileAggregation, ProfileSelector, ProfileTotals } from '@shared/profiling';
import { EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Button, Card, CardHeader, IconButton, Spinner } from '../../components/ui';
import { formatDateTime, pluralize, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useProfileDiff, useProfiledServices } from './api';
import { FlameGraph } from './FlameGraph';
import { diffColor, formatChange, formatPctValue, formatPp, formatRateLong, formatValue, frameColor, shortName } from './model';
import { defaultType, FunctionSearch, ProfilingHeader, runtimeLabel, SetupGuide, ShareBar, typeLabel, typeOptions, useSearchParamState, useUrlState, withValue } from './parts';

type Mode = 'versions' | 'time';
type Shift = 'prev' | '1h' | '1d' | '7d';

const SHIFTS: Array<{ value: Shift; label: string; ms: number }> = [
  { value: 'prev', label: 'Previous period', ms: 0 },
  { value: '1h', label: '1 hour earlier', ms: 3_600_000 },
  { value: '1d', label: '1 day earlier', ms: 86_400_000 },
  { value: '7d', label: '1 week earlier', ms: 7 * 86_400_000 },
];

/** What a side's normalized value means (mirrors the timeline: per-process rates for sum types). */
function valueUnitOf(unit: string, aggregation: ProfileAggregation) {
  if (aggregation === 'avg') return unit;
  if (unit === 'nanoseconds') return 'cores';
  if (unit === 'bytes') return 'bytes/s';
  if (unit === 'count') return '/s';
  return `${unit}/s`;
}

/** Comparable value of one side: a rate per profiled second for sum types, the average snapshot otherwise. */
function sideValue(t: ProfileTotals, unit: string, aggregation: ProfileAggregation) {
  if (aggregation === 'avg') return t.total;
  if (!(t.durationMs > 0)) return 0;
  return unit === 'nanoseconds' ? t.total / (t.durationMs * 1e6) : t.total / (t.durationMs / 1000);
}

export default function Compare() {
  useDocumentTitle('Compare profiles');
  const range = useTimeRange('1d');
  const { get, set } = useUrlState();
  const { search, setSearch, debounced } = useSearchParamState();
  const services = useProfiledServices(range);
  const list = services.data?.services ?? [];
  const flameRef = useRef<HTMLDivElement>(null);

  const service = get('service') || list[0]?.service || '';
  const svc = list.find((s) => s.service === service);
  const urlType = get('type');
  const type = svc ? (svc.types.some((t) => t.type === urlType) ? urlType : defaultType(svc)) : urlType || 'cpu';
  const env = get('env');
  const versions = useMemo(() => (svc ? [...svc.versions].reverse() : []), [svc]);
  const mode: Mode = get('mode') === 'time' || get('mode') === 'versions' ? (get('mode') as Mode) : versions.length >= 2 ? 'versions' : 'time';
  const b = get('b') || versions[0]?.version || '';
  const a = get('a') || versions.find((v) => v.version !== b)?.version || '';
  const shift = (SHIFTS.some((s) => s.value === get('shift')) ? get('shift') : 'prev') as Shift;
  const shiftMs = shift === 'prev' ? range.to - range.from : SHIFTS.find((s) => s.value === shift)!.ms;

  const sides = useMemo(() => {
    if (!service) return null;
    const base: ProfileSelector = { service, type, from: range.from, to: range.to, env: env || undefined };
    if (mode === 'versions') {
      if (!a || !b) return null;
      return { a: { ...base, version: a }, b: { ...base, version: b } };
    }
    return { a: { ...base, from: range.from - shiftMs, to: range.to - shiftMs }, b: base };
  }, [service, type, range.from, range.to, env, mode, a, b, shiftMs]);

  const diff = useProfileDiff(sides?.a ?? null, sides?.b ?? null, 5000);
  const shiftLabel = SHIFTS.find((s) => s.value === shift)!.label;
  const labels = mode === 'versions' ? { a, b } : { a: shiftLabel.toLowerCase(), b: 'selected range' };

  const header = <ProfilingHeader tab="compare" actions={<TimeRangePicker value={range} />} />;
  if (services.isLoading) return (
    <>
      {header}
      <LoadingState label="Loading profiled services…" />
    </>
  );
  if (services.error && !services.data) return (
    <>
      {header}
      <ErrorState error={services.error} onRetry={() => void services.refetch()} />
    </>
  );
  if (!list.length && !get('service')) return (
    <>
      {header}
      <SetupGuide />
    </>
  );

  const highlight = (name: string) => {
    setSearch(name);
    flameRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const versionOptions = (value: string) =>
    withValue(
      versions.map((v) => v.version),
      value,
    ).map((v) => {
      const info = versions.find((x) => x.version === v);
      return { value: v, label: info ? `${v} · since ${relativeTime(info.firstSeen)}` : v };
    });

  return (
    <>
      {header}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select
          inputSize="sm"
          aria-label="Service"
          className="w-full sm:w-56"
          value={service}
          onChange={(e) => set({ service: e.target.value, type: null, a: null, b: null, mode: null }, true)}
          options={withValue(
            list.map((s) => s.service),
            service,
          ).map((s) => {
            const r = list.find((x) => x.service === s)?.runtime;
            return { value: s, label: r ? `${serviceLabel(s)} · ${runtimeLabel(r)}` : serviceLabel(s) };
          })}
        />
        <Select
          inputSize="sm"
          aria-label="Profile type"
          className="w-full sm:w-48"
          value={type}
          onChange={(e) => set({ type: e.target.value })}
          options={svc ? typeOptions(svc) : [{ value: type, label: typeLabel(type) }]}
        />
        <Select
          inputSize="sm"
          aria-label="Environment"
          className="w-full sm:w-36"
          value={env}
          onChange={(e) => set({ env: e.target.value })}
          placeholder="All envs"
          options={withValue(svc?.envs ?? [], env).map((v) => ({ value: v, label: v }))}
        />
        <SegmentedControl<Mode>
          className="sm:ml-auto"
          value={mode}
          onChange={(m) => set({ mode: m }, true)}
          options={[
            { value: 'versions', label: 'Versions', icon: <GitCompareArrows /> },
            { value: 'time', label: 'Time ranges', icon: <ArrowLeftRight /> },
          ]}
        />
      </div>

      <div className="grid items-stretch gap-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
        <SideCard
          side="A"
          title="Baseline"
          picker={
            mode === 'versions' ? (
              <Select inputSize="sm" aria-label="Baseline version" value={a} onChange={(e) => set({ a: e.target.value }, true)} options={versionOptions(a)} placeholder={versions.length ? undefined : 'No versions'} />
            ) : (
              <Select inputSize="sm" aria-label="Baseline period" value={shift} onChange={(e) => set({ shift: e.target.value === 'prev' ? null : e.target.value }, true)} options={SHIFTS.map((s) => ({ value: s.value, label: s.label }))} />
            )
          }
          when={sides ? `${formatDateTime(sides.a.from)} – ${formatDateTime(sides.a.to)}` : null}
          totals={diff.data?.a}
          data={diff.data}
        />
        <div className="flex items-center justify-center">
          {mode === 'versions' ? (
            <IconButton label="Swap baseline and comparison" onClick={() => set({ a: b, b: a }, true)} disabled={!a || !b}>
              <ArrowLeftRight className="size-4" />
            </IconButton>
          ) : (
            <span className="flex size-8 items-center justify-center" aria-hidden>
              <ArrowLeftRight className="size-4 text-zinc-600" />
            </span>
          )}
        </div>
        <SideCard
          side="B"
          title="Comparison"
          picker={
            mode === 'versions' ? (
              <Select inputSize="sm" aria-label="Comparison version" value={b} onChange={(e) => set({ b: e.target.value }, true)} options={versionOptions(b)} placeholder={versions.length ? undefined : 'No versions'} />
            ) : (
              <div className="flex h-7 items-center truncate text-xs text-zinc-300">{range.label}</div>
            )
          }
          when={sides ? `${formatDateTime(sides.b.from)} – ${formatDateTime(sides.b.to)}` : null}
          totals={diff.data?.b}
          baseline={diff.data?.a}
          data={diff.data}
        />
      </div>

      {mode === 'versions' && versions.length < 2 ? (
        <Card className="mt-4">
          <EmptyState
            icon={<GitCompareArrows />}
            title={versions.length ? `Only one version of ${service} was profiled recently` : `${service} profiles carry no version`}
            description="Tag profiles with the service version (DD_VERSION, the Pyroscope version tag or ?version=) to compare releases, or compare time ranges instead."
            action={
              <Button size="sm" onClick={() => set({ mode: 'time' }, true)}>
                Compare time ranges
              </Button>
            }
          />
        </Card>
      ) : mode === 'versions' && a === b ? (
        <Card className="mt-4">
          <EmptyState compact icon={<GitCompareArrows />} title="Pick two different versions" description="The baseline and the comparison are the same version." />
        </Card>
      ) : (
        <DiffBody
          diff={diff}
          mode={mode}
          labels={labels}
          search={search}
          debounced={debounced}
          onSearch={setSearch}
          onHighlight={highlight}
          flameRef={flameRef}
          resetKey={`${service}|${type}|${mode}|${a}|${b}|${shift}`}
          explorerLink={(fn) => {
            const qs = new URLSearchParams({ service, type, focus: fn });
            if (env) qs.set('env', env);
            if (mode === 'versions' && b) qs.set('version', b);
            if (sides) {
              qs.set('from', String(Math.round(sides.b.from)));
              qs.set('to', String(Math.round(sides.b.to)));
            }
            return `/profiling?${qs.toString()}`;
          }}
          onWiden={() => range.setPreset('7d')}
          onShorten={range.to - range.from > 3_600_000 && (shift === 'prev' || shift === '1h') ? () => range.setPreset('1h') : undefined}
        />
      )}
    </>
  );
}

function SideCard({
  side,
  title,
  picker,
  when,
  totals,
  baseline,
  data,
}: {
  side: 'A' | 'B';
  title: string;
  picker: ReactNode;
  when: string | null;
  totals: ProfileTotals | undefined;
  baseline?: ProfileTotals;
  data: DiffResponse | undefined;
}) {
  const unit = data?.unit ?? 'count';
  const aggregation = data?.aggregation ?? 'sum';
  const vu = valueUnitOf(unit, aggregation);
  const value = totals ? sideValue(totals, unit, aggregation) : null;
  const base = baseline ? sideValue(baseline, unit, aggregation) : null;
  const change = value !== null && base !== null && baseline && baseline.profiles > 0 && totals!.profiles > 0 ? formatChange(base, value) : null;
  const up = value !== null && base !== null && value > base;
  return (
    <Card className="min-w-0 p-4">
      <div className="mb-2.5 flex items-center gap-2">
        <span className={`flex size-5 items-center justify-center rounded text-[11px] font-semibold ${side === 'A' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300'}`}>{side}</span>
        <span className="text-xs font-medium text-zinc-400">{title}</span>
        {when && <span className="ml-auto hidden truncate text-[11px] text-zinc-600 lg:block">{when}</span>}
      </div>
      {picker}
      <div className="mt-3 flex items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="tabular text-lg font-semibold tracking-tight text-zinc-50">{value === null ? '—' : totals!.profiles ? formatRateLong(value, vu) : '—'}</div>
          <div className="tabular mt-0.5 text-[11px] text-zinc-500">
            {totals ? (totals.profiles ? `${aggregation === 'avg' ? 'average snapshot' : unit === 'nanoseconds' ? 'per process' : 'per process'} · ${pluralize(totals.profiles, 'profile')}` : 'No profiles in this range') : 'Loading…'}
          </div>
        </div>
        {change && change !== '±0.0%' && (
          <span className={`tabular inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium ${up ? 'bg-rose-500/10 text-rose-300' : 'bg-emerald-500/10 text-emerald-300'}`}>
            {up ? <TrendingUp className="size-3.5" /> : <TrendingDown className="size-3.5" />}
            {change}
          </span>
        )}
      </div>
    </Card>
  );
}

function DiffBody({
  diff,
  mode,
  labels,
  search,
  debounced,
  onSearch,
  onHighlight,
  flameRef,
  resetKey,
  explorerLink,
  onWiden,
  onShorten,
}: {
  diff: ReturnType<typeof useProfileDiff>;
  mode: Mode;
  labels: { a: string; b: string };
  search: string;
  debounced: string;
  onSearch: (v: string) => void;
  onHighlight: (name: string) => void;
  flameRef: React.RefObject<HTMLDivElement | null>;
  resetKey: string;
  explorerLink: (fn: string) => string;
  onWiden: () => void;
  onShorten?: () => void;
}) {
  if (diff.error && !diff.data) return <ErrorState error={diff.error} onRetry={() => void diff.refetch()} className="mt-4" />;
  if (!diff.data) return <LoadingState label="Diffing profiles…" />;
  const d = diff.data;
  if (!d.a.profiles && !d.b.profiles) {
    return (
      <Card className="mt-4">
        <EmptyState
          icon={<GitCompareArrows />}
          title="No profiles on either side"
          description="Neither selection has profiles of this type. Try a longer time range."
          action={
            <Button size="sm" onClick={onWiden}>
              Last 7 days
            </Button>
          }
        />
      </Card>
    );
  }
  if (!d.a.profiles || !d.b.profiles) {
    // A diff against nothing paints every frame as new: say what is missing instead.
    const side = d.a.profiles ? 'comparison' : 'baseline';
    const timeBaseline = mode === 'time' && !d.a.profiles;
    return (
      <Card className="mt-4">
        <EmptyState
          icon={<GitCompareArrows />}
          title={`The ${side} has no profiles`}
          description={
            timeBaseline
              ? `Nothing was profiled ${labels.a === 'previous period' ? 'in the previous period' : labels.a}. Pick another baseline period or a shorter time range.`
              : `A differential flame graph needs profiles on both sides. Pick ${mode === 'versions' ? 'another version' : 'another range'} or widen the time range.`
          }
          action={
            timeBaseline && onShorten ? (
              <Button size="sm" onClick={onShorten}>
                Compare the past hour
              </Button>
            ) : undefined
          }
        />
      </Card>
    );
  }
  return (
    <>
      <div ref={flameRef} className="scroll-mt-4">
        <Card className="mt-4">
          <CardHeader
            icon={<GitCompareArrows />}
            title="Differential flame graph"
            description={`Frame width is the combined share of ${labels.a} and ${labels.b}; colour shows how each frame's share changed`}
            actions={diff.isFetching ? <Spinner /> : undefined}
          />
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/70 px-4 py-2.5">
            <FunctionSearch value={search} onChange={onSearch} />
            <DiffLegend labels={labels} />
          </div>
          <div className="p-4">
            <FlameGraph tree={d.tree} unit={d.unit} search={search} labels={labels} resetKey={resetKey} ariaLabel={`Differential ${typeLabel(d.type, d.unit)} flame graph`} />
          </div>
        </Card>
      </div>
      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <ChangesCard kind="regressions" rows={d.regressions} unit={d.unit} labels={labels} search={debounced} onHighlight={onHighlight} explorerLink={explorerLink} />
        <ChangesCard kind="improvements" rows={d.improvements} unit={d.unit} labels={labels} search={debounced} onHighlight={onHighlight} explorerLink={explorerLink} />
      </div>
    </>
  );
}

function DiffLegend({ labels }: { labels: { a: string; b: string } }) {
  const stops = [-0.08, -0.04, -0.015, 0, 0.015, 0.04, 0.08];
  return (
    <div className="flex items-center gap-2 text-[11px] text-zinc-500">
      <span>Smaller in {labels.b}</span>
      <span className="flex overflow-hidden rounded" aria-hidden>
        {stops.map((s) => (
          <span key={s} className="h-3 w-4" style={{ background: diffColor(0.1, 0.1 + s) }} />
        ))}
      </span>
      <span>Bigger in {labels.b}</span>
    </div>
  );
}

function ChangesCard({
  kind,
  rows,
  unit,
  labels,
  search,
  onHighlight,
  explorerLink,
}: {
  kind: 'regressions' | 'improvements';
  rows: FunctionChange[];
  unit: string;
  labels: { a: string; b: string };
  search: string;
  onHighlight: (name: string) => void;
  explorerLink: (fn: string) => string;
}) {
  const reg = kind === 'regressions';
  const max = rows.reduce((m, r) => Math.max(m, Math.abs(r.delta)), 0);
  return (
    <Card className="min-w-0">
      <CardHeader
        icon={reg ? <TrendingUp className="text-rose-400" /> : <TrendingDown className="text-emerald-400" />}
        title={reg ? 'Biggest regressions' : 'Biggest improvements'}
        description={`Functions whose share of self ${unit === 'nanoseconds' ? 'time' : 'value'} ${reg ? 'grew' : 'shrank'} the most in ${labels.b} · click to highlight`}
      />
      {!rows.length ? (
        <p className="px-4 py-10 text-center text-xs text-zinc-500">{reg ? 'No function grew its share.' : 'No function shrank its share.'}</p>
      ) : (
        <Table>
          <THead>
            <TH>Function</TH>
            <TH className="hidden w-24 text-right sm:table-cell">{labels.a.length > 14 ? 'A' : labels.a}</TH>
            <TH className="hidden w-24 text-right sm:table-cell">{labels.b.length > 14 ? 'B' : labels.b}</TH>
            <TH className="w-32 text-right">Change</TH>
            <TH className="w-10">
              <span className="sr-only">Actions</span>
            </TH>
          </THead>
          <tbody>
            {rows.slice(0, 15).map((r) => (
              <TR key={`${r.name}\u0000${r.file}`} onClick={() => onHighlight(r.name)} selected={search === r.name}>
                <TD className="max-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="size-2.5 shrink-0 rounded-sm" style={{ background: frameColor(r.name, r.file) }} aria-hidden />
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs text-zinc-100" title={r.name}>
                        {shortName(r.name)}
                      </div>
                      <div className="truncate font-mono text-[11px] text-zinc-500" title={r.file}>
                        {r.file || '—'}
                      </div>
                    </div>
                  </div>
                </TD>
                <TD className="tabular hidden text-right text-xs text-zinc-400 sm:table-cell" title={formatValue(r.selfA, unit)}>
                  {r.selfShareA > 0 ? formatPctValue(r.selfShareA * 100) : '—'}
                </TD>
                <TD className="tabular hidden text-right text-xs text-zinc-200 sm:table-cell" title={formatValue(r.selfB, unit)}>
                  {r.selfShareB > 0 ? formatPctValue(r.selfShareB * 100) : '—'}
                </TD>
                <TD className="text-right">
                  <div className={`tabular text-xs font-medium ${reg ? 'text-rose-300' : 'text-emerald-300'}`}>{formatPp(r.delta)}</div>
                  <ShareBar value={Math.abs(r.delta)} max={max} tone={reg ? 'rose' : 'emerald'} className="mt-1" />
                </TD>
                <TD>
                  <Link
                    to={explorerLink(r.name)}
                    onClick={(e) => e.stopPropagation()}
                    aria-label={`Callers and callees of ${r.name}`}
                    title="Callers and callees"
                    className="focus-ring flex rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-accent-300"
                  >
                    <Crosshair className="size-3.5" />
                  </Link>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
