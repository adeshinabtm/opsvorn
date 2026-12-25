import { clsx } from 'clsx';
import { FlaskConical, Trophy } from 'lucide-react';
import { useId } from 'react';
import { EmptyState, ErrorState, LoadingState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Input, Select } from '../../components/form';
import { Badge } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { analyticsApi, useAnalysis, usePropDefs, type EventMatcher, type ExperimentResult, type PropFilter, type RangeKey } from './api';
import {
  BuilderCard,
  CsvButton,
  EventSelect,
  FilterChips,
  Inline,
  PaHeader,
  RangeSelect,
  SaveAnalysisButton,
  SavedBadge,
  SegmentSelect,
  Took,
  WINDOW_OPTIONS,
  pct,
  propLabel,
  useAnalysisState,
} from './common';

export interface ExperimentState {
  exposure: EventMatcher;
  variantProperty: string;
  goal: EventMatcher;
  control: string | null;
  windowMinutes: number;
  range: RangeKey;
  filters: PropFilter[];
  segmentId: string | null;
}

const DEFAULTS: ExperimentState = {
  exposure: { event: '' },
  variantProperty: '',
  goal: { event: '' },
  control: null,
  windowMinutes: 10080,
  range: '30d',
  filters: [],
  segmentId: null,
};

export default function Experiments() {
  useDocumentTitle('Experiments · Product analytics');
  const { state, setState, saved, setSavedId } = useAnalysisState<ExperimentState>('experiment', DEFAULTS);
  const ready = Boolean(state.exposure.event && state.variantProperty.trim() && state.goal.event);
  const result = useAnalysis('experiment', analyticsApi.experiment, state, ready);
  const props = usePropDefs('event', state.exposure.event || undefined);
  const listId = useId();

  return (
    <div>
      <PaHeader
        tab="experiments"
        actions={
          <>
            <SavedBadge saved={saved} />
            <SaveAnalysisButton kind="experiment" query={state} saved={saved} onSaved={(s) => setSavedId(s.id)} />
          </>
        }
      />
      <div className="flex flex-col gap-4">
        <BuilderCard>
          <div className="flex flex-wrap items-center gap-2">
            <span className="w-32 text-xs text-zinc-500">Exposure event</span>
            <EventSelect value={state.exposure.event} placeholder="e.g. experiment_viewed" onChange={(event) => setState((s) => ({ ...s, exposure: { ...s.exposure, event } }))} label="Exposure event" />
            <FilterChips value={state.exposure.filters} onChange={(filters) => setState((s) => ({ ...s, exposure: { ...s.exposure, filters } }))} event={state.exposure.event} label="Where" />
            <span className="ml-2 text-xs text-zinc-500">variant in</span>
            <Input
              inputSize="sm"
              mono
              className="w-48"
              list={listId}
              placeholder="variant"
              value={state.variantProperty}
              onChange={(e) => setState({ variantProperty: e.target.value, control: null })}
              aria-label="Variant property"
            />
            <datalist id={listId}>
              {(props.data?.properties ?? [])
                .filter((p) => !p.key.startsWith('$') || p.key.startsWith('$feature'))
                .map((p) => (
                  <option key={p.key} value={p.key}>
                    {propLabel(p.key)}
                  </option>
                ))}
            </datalist>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="w-32 text-xs text-zinc-500">Goal event</span>
            <EventSelect value={state.goal.event} placeholder="e.g. order_completed" onChange={(event) => setState((s) => ({ ...s, goal: { ...s.goal, event } }))} label="Goal event" />
            <FilterChips value={state.goal.filters} onChange={(filters) => setState((s) => ({ ...s, goal: { ...s.goal, filters } }))} event={state.goal.event} label="Where" />
            <span className="ml-2 text-xs text-zinc-500">within</span>
            <Select
              aria-label="Conversion window"
              inputSize="sm"
              className="w-32"
              value={String(state.windowMinutes)}
              onChange={(e) => setState({ windowMinutes: Number(e.target.value) })}
              options={WINDOW_OPTIONS}
            />
            <span className="text-xs text-zinc-500">of first exposure</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-zinc-800/70 pt-3">
            <Inline label="Control">
              <Select aria-label="Control variant" inputSize="sm" className="w-40" value={state.control ?? ''} onChange={(e) => setState({ control: e.target.value || null })}>
                <option value="">Most exposed</option>
                {(result.data?.variants ?? []).map((v) => (
                  <option key={v.variant} value={v.variant}>
                    {v.variant}
                  </option>
                ))}
                {state.control && !result.data?.variants.some((v) => v.variant === state.control) && <option value={state.control}>{state.control}</option>}
              </Select>
            </Inline>
            <Inline label="Where">
              <FilterChips value={state.filters} onChange={(filters) => setState({ filters })} />
            </Inline>
            <Inline label="Users in">
              <SegmentSelect value={state.segmentId} onChange={(segmentId) => setState({ segmentId })} />
            </Inline>
          </div>
        </BuilderCard>

        {!ready ? (
          <EmptyState
            icon={<FlaskConical className="size-6" />}
            title="Analyse an A/B test"
            description="Choose the event that records exposure, the property holding the variant (for example variant or $feature/new-checkout) and the goal event."
          />
        ) : result.error ? (
          <ErrorState error={result.error} onRetry={() => void result.refetch()} />
        ) : !result.data ? (
          <LoadingState />
        ) : (
          <div className={clsx('flex flex-col gap-4 transition-opacity', result.isFetching && 'opacity-60')}>
            <Verdict r={result.data} />
            <SectionCard
              title="Variants"
              description={<Took ms={result.data.tookMs} />}
              bodyClassName="p-0"
              actions={
                <>
                  <RangeSelect value={state.range} onChange={(range) => setState({ range })} />
                  <CsvButton
                    filename="experiment"
                    rows={() => [
                      ['variant', 'exposed', 'converted', 'rate', 'lift', 'ci_low_pp', 'ci_high_pp', 'p_value', 'significant'],
                      ...result.data!.variants.map((v) => [v.variant, v.exposed, v.converted, v.rate, v.lift, v.ci?.[0], v.ci?.[1], v.pValue, v.significant]),
                    ]}
                  />
                </>
              }
            >
              {result.data.variants.length ? <VariantTable r={result.data} /> : <EmptyState compact title="Nobody was exposed in this range" />}
            </SectionCard>
          </div>
        )}
      </div>
    </div>
  );
}

function Verdict({ r }: { r: ExperimentResult }) {
  if (!r.variants.length) return null;
  const totalExposed = r.variants.reduce((a, v) => a + v.exposed, 0);
  if (r.winner) {
    const w = r.variants.find((v) => v.variant === r.winner);
    return (
      <div className="flex items-center gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-4 py-3">
        <Trophy className="size-5 text-emerald-300" />
        <div className="text-[13px] text-zinc-200">
          <span className="font-semibold text-emerald-200">{r.winner}</span> wins
          {w && w.variant !== r.control && w.lift !== null ? ` with a ${pct(w.lift)} relative lift over ${r.control}` : ` against every other variant`} (p &lt; 0.05,{' '}
          {pluralize(totalExposed, 'person', 'people')} exposed).
        </div>
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-3 text-[13px] text-zinc-400">
      No significant winner yet across {pluralize(totalExposed, 'person', 'people')}. Keep the test running or check the confidence intervals below.
    </div>
  );
}

function VariantTable({ r }: { r: ExperimentResult }) {
  const bound = Math.max(1, ...r.variants.flatMap((v) => (v.ci ? [Math.abs(v.ci[0]), Math.abs(v.ci[1])] : [])));
  const x = (pp: number) => `${50 + (pp / bound) * 50}%`;
  return (
    <Table>
      <THead>
        <TH>Variant</TH>
        <TH className="text-right">Exposed</TH>
        <TH className="text-right">Converted</TH>
        <TH className="text-right">Conversion</TH>
        <TH className="text-right">Lift</TH>
        <TH className="w-64">Difference vs control (95% CI)</TH>
        <TH className="text-right">p-value</TH>
        <TH />
      </THead>
      <tbody>
        {r.variants.map((v) => {
          const isControl = v.variant === r.control;
          return (
            <TR key={v.variant}>
              <TD className="font-medium text-zinc-100">
                {v.variant}
                {isControl && (
                  <Badge tone="slate" className="ml-2">
                    control
                  </Badge>
                )}
              </TD>
              <TD className="tabular text-right text-zinc-300">{formatNumber(v.exposed)}</TD>
              <TD className="tabular text-right text-zinc-300">{formatNumber(v.converted)}</TD>
              <TD className="tabular text-right font-medium text-zinc-100">{pct(v.rate)}</TD>
              <TD className={clsx('tabular text-right', v.lift === null ? 'text-zinc-600' : v.lift >= 0 ? 'text-emerald-300' : 'text-rose-300')}>
                {v.lift === null ? '—' : `${v.lift >= 0 ? '+' : ''}${pct(v.lift)}`}
              </TD>
              <TD>
                {v.ci ? (
                  <div className="relative h-5" title={`${v.ci[0].toFixed(2)} to ${v.ci[1].toFixed(2)} percentage points`}>
                    <div className="absolute inset-y-0 left-1/2 w-px bg-zinc-700" />
                    <div
                      className={clsx('absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full', v.significant ? (v.ci[0] > 0 ? 'bg-emerald-400/80' : 'bg-rose-400/80') : 'bg-zinc-500/70')}
                      style={{ left: x(v.ci[0]), width: `calc(${x(v.ci[1])} - ${x(v.ci[0])})` }}
                    />
                    <span className="tabular absolute -top-0.5 right-0 text-[10px] text-zinc-500">
                      {v.ci[0] >= 0 ? '+' : ''}
                      {v.ci[0].toFixed(1)} … {v.ci[1] >= 0 ? '+' : ''}
                      {v.ci[1].toFixed(1)} pp
                    </span>
                  </div>
                ) : (
                  <span className="text-xs text-zinc-600">baseline</span>
                )}
              </TD>
              <TD className="tabular text-right text-zinc-400">{v.pValue === null ? '—' : v.pValue < 0.0001 ? '<0.0001' : v.pValue.toFixed(4)}</TD>
              <TD className="text-right">
                {v.variant === r.winner ? (
                  <Badge tone="emerald" icon={<Trophy />}>
                    winner
                  </Badge>
                ) : v.significant ? (
                  <Badge tone={v.lift !== null && v.lift < 0 ? 'rose' : 'emerald'}>significant</Badge>
                ) : !isControl ? (
                  <Badge tone="neutral">not significant</Badge>
                ) : null}
              </TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}
