import { clsx } from 'clsx';
import { Ban, Check, ChevronDown, ChevronRight, Minus, Search, Wrench } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import {
  formatUsd,
  LLM_CONVENTION_LABELS,
  LLM_FLAG_INFO,
  LLM_KIND_LABELS,
  type LlmFacetValue,
  type LlmFlag,
  type LlmSearchScope,
  type LlmSpanKind,
  type LlmSpanRow,
  type LlmTraceRow,
} from '@shared/llm';
import { EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { SearchBar, setSearchTerm, termState } from '../../components/searchbar';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { Card, Spinner } from '../../components/ui';
import { formatCompact, formatDateTime, formatNumber, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { formatDur } from '../apm/util';
import { useLlmFacets, useLlmSearch } from './api';
import {
  AppCell,
  Cost,
  FlagIcons,
  flagIcon,
  flagTone,
  interactionPath,
  KindIcon,
  LLM_RANGE,
  LlmFilterBar,
  LlmNav,
  ModelChip,
  modelColor,
  Pager,
  Preview,
  SortHeader,
  TokensCell,
  useLlmFilters,
  useLlmParam,
  useSortParam,
} from './util';

const EXAMPLES: Array<[string, string]> = [
  ['status:error', 'Failed interactions or calls'],
  ['flags:prompt_injection', 'Possible prompt injection'],
  ['model:gpt-4o*', 'Calls to a model family'],
  ['duration:>10s', 'Slow interactions'],
  ['cost:>0.05', 'Expensive interactions (USD)'],
  ['"refund"', 'Text in prompts and responses'],
  ['tool:search_kb status:error', 'A failing tool'],
  ['-env:staging tokens:>4000', 'Long prompts outside staging'],
];

const FACET_LABELS: Record<string, string> = {
  status: 'Status',
  flags: 'Checks',
  ml_app: 'ML app',
  model: 'Model',
  provider: 'Provider',
  kind: 'Span kind',
  template: 'Prompt template',
  tool: 'Tool',
  finish_reason: 'Finish reason',
  error_type: 'Error type',
  env: 'Environment',
  service: 'Service',
  convention: 'Convention',
};
const TRACE_FACETS = ['status', 'flags', 'ml_app', 'model', 'kind', 'env', 'service'];
const SPAN_FACETS = [
  'status',
  'flags',
  'ml_app',
  'model',
  'provider',
  'kind',
  'template',
  'tool',
  'finish_reason',
  'error_type',
  'env',
  'service',
  'convention',
];
const PAGE_SIZE = 50;
const TONE_TEXT: Record<string, string> = { rose: 'text-rose-300', amber: 'text-amber-300', sky: 'text-sky-300', violet: 'text-violet-300' };

const SORTS: Record<LlmSearchScope, string[]> = {
  interactions: ['start', 'duration', 'cost', 'tokens', 'calls', 'errors', 'spans'],
  calls: ['start', 'duration', 'cost', 'tokens', 'input_tokens', 'output_tokens', 'ttft'],
  spans: ['start', 'duration', 'cost', 'tokens', 'input_tokens', 'output_tokens', 'ttft'],
};

const SCOPE_NOUN: Record<LlmSearchScope, [string, string]> = {
  interactions: ['interaction', 'interactions'],
  calls: ['model call', 'model calls'],
  spans: ['span', 'spans'],
};

export default function Explorer() {
  useDocumentTitle('LLM Observability · Interactions');
  const range = useTimeRange(LLM_RANGE);
  const [q, setQ] = useLlmParam('q');
  const [scopeParam, setScope] = useLlmParam('scope', 'interactions');
  const scope: LlmSearchScope = scopeParam === 'calls' || scopeParam === 'spans' ? scopeParam : 'interactions';

  return (
    <>
      <PageHeader
        title="Interactions"
        description="Every request that reached a model, with its prompts, responses, tools, tokens and cost. Search any field, or the text of prompts and responses."
        actions={
          <>
            <LlmFilterBar range={range} />
            <TimeRangePicker value={range} />
          </>
        }
      />
      <LlmNav />
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-start">
        <SearchBar
          className="flex-1"
          value={q}
          onSubmit={(v) => setQ(v)}
          placeholder='Search, e.g. status:error model:gpt-4o* or "refund"'
          examples={EXAMPLES}
        />
        <SegmentedControl
          value={scope}
          onChange={(v) => setScope(v)}
          options={[
            { value: 'interactions', label: 'Interactions' },
            { value: 'calls', label: 'Model calls' },
            { value: 'spans', label: 'All spans' },
          ]}
        />
      </div>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <FacetSidebar query={q} onQuery={setQ} range={range} scope={scope} />
        <div className="min-w-0 flex-1">
          <Results query={q} range={range} scope={scope} />
        </div>
      </div>
    </>
  );
}

// ------------------------------------------------------------------------------------------ results

function Results({ query, range, scope }: { query: string; range: TimeRangeState; scope: LlmSearchScope }) {
  const { filters } = useLlmFilters();
  const [sortParam, setSort] = useSortParam('start:desc');
  const sort = SORTS[scope].includes(sortParam.field) ? sortParam : { field: 'start', dir: 'desc' as const };
  const [pageParam, setPage] = useLlmParam('page', '1');
  const page = Math.max(1, Math.floor(Number(pageParam)) || 1);
  const offset = Math.min(10_000, (page - 1) * PAGE_SIZE);
  const search = useLlmSearch({ from: range.from, to: range.to, query, filters, scope, sort, limit: PAGE_SIZE, offset });
  const d = search.data;
  const noun = SCOPE_NOUN[scope];

  if (search.isLoading) return <LoadingState />;
  if (search.error) return <ErrorState error={search.error} onRetry={() => void search.refetch()} />;
  if (!d) return null;
  if (d.scope !== scope) return <ErrorState error={new Error('The search returned a different result kind. Refresh to try again.')} onRetry={() => void search.refetch()} />;
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-zinc-800/80 px-4 py-2.5 text-xs text-zinc-500">
        <span>
          <span className="tabular font-semibold text-zinc-200">{formatNumber(d.total)}</span> {d.total === 1 ? noun[0] : noun[1]}
        </span>
        <span>
          <span className="tabular font-medium text-zinc-300">{formatUsd(d.summary.costUsd)}</span> cost
        </span>
        <span>
          <span className="tabular font-medium text-zinc-300">{formatCompact(d.summary.totalTokens)}</span> tokens
        </span>
        <span>
          <span className={clsx('tabular font-medium', d.summary.errors ? 'text-rose-300' : 'text-zinc-300')}>{formatCompact(d.summary.errors)}</span>{' '}
          {scope === 'interactions' ? 'with errors' : 'errors'}
        </span>
        <span>
          p95 <span className="tabular font-medium text-zinc-300">{formatDur(d.summary.p95DurationMs)}</span>
        </span>
        {search.isFetching && <Spinner className="ml-auto size-3.5" />}
      </div>
      {!d.rows.length ? (
        <EmptyState
          compact
          icon={<Search />}
          title={`No ${noun[1]} match`}
          description={query ? 'Try a broader search or a longer time range.' : 'Nothing was recorded in this time range.'}
        />
      ) : scope === 'interactions' ? (
        <InteractionTable rows={d.rows as LlmTraceRow[]} sort={sort} onSort={setSort} />
      ) : (
        <SpanTable rows={d.rows as LlmSpanRow[]} sort={sort} onSort={setSort} />
      )}
      <Pager offset={offset} limit={PAGE_SIZE} total={d.total} onOffset={(o) => setPage(String(Math.floor(o / PAGE_SIZE) + 1))} />
    </Card>
  );
}

type Sort = { field: string; dir: 'asc' | 'desc' };

function TimeCell({ ms }: { ms: number }) {
  return (
    <span className="text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(ms)}>
      {relativeTime(ms)}
    </span>
  );
}

function InteractionTable({ rows, sort, onSort }: { rows: LlmTraceRow[]; sort: Sort; onSort: (f: string, d: 'asc' | 'desc') => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const back = { back: location.pathname + location.search };
  return (
    <Table>
      <THead>
        <SortHeader field="start" sort={sort} onSort={onSort} className="w-24">
          Time
        </SortHeader>
        <TH>Interaction</TH>
        <TH>App · models</TH>
        <SortHeader field="duration" sort={sort} onSort={onSort} className="text-right" also={{ field: 'calls', label: 'Calls' }}>
          Duration
        </SortHeader>
        <SortHeader priority={3} field="tokens" sort={sort} onSort={onSort} className="text-right">
          Tokens
        </SortHeader>
        <SortHeader field="cost" sort={sort} onSort={onSort} className="text-right">
          Cost
        </SortHeader>
      </THead>
      <tbody>
        {rows.map((r) => (
          <TR key={r.traceId} onClick={() => navigate(interactionPath(r.traceId), { state: back })}>
            <TD>
              <TimeCell ms={r.start} />
            </TD>
            <TD className="w-full max-w-0 min-w-56">
              <div className="flex min-w-0 items-center gap-2">
                <KindIcon kind={r.kind} />
                <Link
                  to={interactionPath(r.traceId)}
                  state={back}
                  onClick={(e) => e.stopPropagation()}
                  className={clsx('truncate font-medium hover:underline', r.status === 'error' ? 'text-rose-300' : 'text-zinc-100')}
                >
                  {r.name}
                </Link>
                {r.errorCount > 0 && <span className="tabular shrink-0 text-[11px] text-rose-300">{r.errorCount} failed</span>}
                <FlagIcons flags={r.flags} />
              </div>
              <Preview text={r.inputPreview ?? r.outputPreview} dim className="mt-0.5 pl-7 text-xs" />
            </TD>
            <TD>
              <AppCell app={r.mlApp} env={r.env}>
                {r.models.length ? (
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ModelChip model={r.models[0]} className="text-[12px] text-zinc-400" />
                    {r.models.length > 1 && (
                      <span className="shrink-0 text-[11px] text-zinc-500" title={r.models.slice(1).join(', ')}>
                        +{r.models.length - 1}
                      </span>
                    )}
                  </span>
                ) : null}
              </AppCell>
            </TD>
            <TD className="text-right">
              <div className="tabular">{formatDur(r.durationMs)}</div>
              <div className="tabular text-[11px] text-zinc-500">
                {r.llmCalls} {r.llmCalls === 1 ? 'call' : 'calls'}
              </div>
            </TD>
            <TD priority={3} className="text-right">
              <TokensCell input={r.inputTokens} output={r.outputTokens} />
            </TD>
            <TD className="text-right">
              <Cost value={r.costUsd} unpriced={r.unpricedCalls > 0 && !r.costUsd} precise />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function SpanTable({ rows, sort, onSort }: { rows: LlmSpanRow[]; sort: Sort; onSort: (f: string, d: 'asc' | 'desc') => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const back = { back: location.pathname + location.search };
  return (
    <Table>
      <THead>
        <SortHeader field="start" sort={sort} onSort={onSort} className="w-24">
          Time
        </SortHeader>
        <TH>Span</TH>
        <TH>App · model</TH>
        <SortHeader field="duration" sort={sort} onSort={onSort} className="text-right" also={{ field: 'ttft', label: 'TTFT' }}>
          Duration
        </SortHeader>
        <SortHeader priority={3} field="tokens" sort={sort} onSort={onSort} className="text-right">
          Tokens
        </SortHeader>
        <SortHeader field="cost" sort={sort} onSort={onSort} className="text-right">
          Cost
        </SortHeader>
      </THead>
      <tbody>
        {rows.map((r) => {
          const call = r.kind === 'llm' || r.kind === 'embedding';
          return (
            <TR key={`${r.traceId}-${r.spanId}`} onClick={() => navigate(interactionPath(r.traceId, r.spanId), { state: back })}>
              <TD>
                <TimeCell ms={r.start} />
              </TD>
              <TD className="w-full max-w-0 min-w-56">
                <div className="flex min-w-0 items-center gap-2">
                  <KindIcon kind={r.kind} />
                  <Link
                    to={interactionPath(r.traceId, r.spanId)}
                    state={back}
                    onClick={(e) => e.stopPropagation()}
                    className={clsx('truncate font-medium hover:underline', r.status === 'error' ? 'text-rose-300' : 'text-zinc-100')}
                  >
                    {r.name}
                  </Link>
                  {r.finishReason && /length|max_tokens/i.test(r.finishReason) && <span className="shrink-0 text-[11px] text-amber-300">{r.finishReason}</span>}
                  <FlagIcons flags={r.flags} />
                </div>
                <Preview
                  text={
                    r.status === 'error'
                      ? (r.errorMessage ?? r.inputPreview)
                      : r.kind === 'llm'
                        ? (r.outputPreview ?? r.inputPreview)
                        : (r.inputPreview ?? r.outputPreview)
                  }
                  dim
                  className="mt-0.5 pl-7 text-xs"
                />
              </TD>
              <TD>
                <AppCell app={r.mlApp} env={r.env}>
                  {r.model ? (
                    <ModelChip model={r.model} provider={r.provider} className="text-[12px] text-zinc-400" />
                  ) : r.toolName ? (
                    <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-zinc-400" title={`Tool ${r.toolName}`}>
                      <Wrench className="size-3 shrink-0 text-zinc-500" />
                      <span className="truncate">{r.toolName}</span>
                    </span>
                  ) : null}
                </AppCell>
              </TD>
              <TD className="text-right">
                <div className="tabular">{formatDur(r.durationMs)}</div>
                {r.ttftMs !== null && (
                  <div className="tabular text-[11px] text-zinc-500" title="Time to first token">
                    TTFT {formatDur(r.ttftMs)}
                  </div>
                )}
              </TD>
              <TD priority={3} className="text-right">
                {call ? <TokensCell input={r.inputTokens} output={r.outputTokens} total={r.totalTokens} /> : <span className="text-zinc-700">—</span>}
              </TD>
              <TD className="text-right">
                {call ? <Cost value={r.costUsd} unpriced={r.costUsd === null && Boolean(r.model)} precise /> : <span className="text-zinc-700">—</span>}
              </TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

// ------------------------------------------------------------------------------------------ facets

function FacetSidebar({ query, onQuery, range, scope }: { query: string; onQuery: (q: string) => void; range: TimeRangeState; scope: LlmSearchScope }) {
  const { filters } = useLlmFilters();
  const facets = useLlmFacets({ from: range.from, to: range.to, query, filters, scope });
  const d = facets.data;
  const keys = scope === 'interactions' ? TRACE_FACETS : SPAN_FACETS;
  // Below lg the facets sit above the results, so they start collapsed there.
  const [mobileOpen, setMobileOpen] = useState(false);
  return (
    <aside className="w-full shrink-0 lg:sticky lg:top-4 lg:w-64">
      <Card className="overflow-hidden">
        <div className={clsx('flex items-center justify-between border-b border-zinc-800/80 px-3 py-2.5', !mobileOpen && 'max-lg:border-b-0')}>
          <span className="text-xs font-medium tracking-wide text-zinc-400 uppercase max-lg:hidden">Facets</span>
          <button
            type="button"
            className="flex cursor-pointer items-center gap-1.5 text-xs font-medium tracking-wide text-zinc-400 uppercase hover:text-zinc-200 lg:hidden"
            aria-expanded={mobileOpen}
            aria-controls="llm-facets"
            onClick={() => setMobileOpen((o) => !o)}
          >
            {mobileOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            Facets
          </button>
          {facets.isFetching && <Spinner className="size-3.5" />}
        </div>
        <div id="llm-facets" className={clsx(!mobileOpen && 'max-lg:hidden')}>
          {facets.error ? (
            <ErrorState error={facets.error} onRetry={() => void facets.refetch()} />
          ) : !d ? (
            <LoadingState />
          ) : (
            <div className="max-h-[calc(100vh-12rem)] overflow-y-auto">
              {keys.map((k) => (
                <FacetGroup key={k} field={k} label={FACET_LABELS[k] ?? k} values={d.facets[k] ?? []} query={query} onQuery={onQuery} />
              ))}
            </div>
          )}
        </div>
      </Card>
    </aside>
  );
}

function FacetLabel({ field, value }: { field: string; value: string }) {
  if (field === 'flags') {
    const flag = value as LlmFlag;
    const Icon = flagIcon(flag);
    return (
      <>
        <Icon className={clsx('size-3 shrink-0', TONE_TEXT[flagTone(flag)] ?? 'text-zinc-400')} />
        <span className="truncate">{LLM_FLAG_INFO[flag]?.label ?? value}</span>
      </>
    );
  }
  if (field === 'kind') {
    return (
      <>
        <KindIcon kind={value as LlmSpanKind} className="size-4 [&_svg]:size-2.5" />
        <span className="truncate">{LLM_KIND_LABELS[value as LlmSpanKind] ?? value}</span>
      </>
    );
  }
  if (field === 'status') {
    return (
      <>
        <span className={clsx('size-1.5 shrink-0 rounded-full', value === 'error' ? 'bg-rose-400' : 'bg-emerald-400')} />
        <span className="truncate">{value}</span>
      </>
    );
  }
  if (field === 'model' || field === 'ml_app') {
    return (
      <>
        <span className={clsx('size-2 shrink-0', field === 'model' ? 'rounded-full' : 'rounded-[2px]')} style={{ background: modelColor(value) }} />
        <span className="truncate">{value}</span>
      </>
    );
  }
  if (field === 'convention') return <span className="truncate">{LLM_CONVENTION_LABELS[value as keyof typeof LLM_CONVENTION_LABELS] ?? value}</span>;
  return <span className="truncate">{value}</span>;
}

function FacetGroup({
  field,
  label,
  values,
  query,
  onQuery,
}: {
  field: string;
  label: string;
  values: LlmFacetValue[];
  query: string;
  onQuery: (q: string) => void;
}) {
  const [open, setOpen] = useState(values.length > 0 || field === 'status');
  const [more, setMore] = useState(false);
  const active = values.some((v) => termState(query, field, v.value));
  const shown = more ? values : values.slice(0, 6);
  const max = Math.max(1, ...values.map((v) => v.count));
  return (
    <div className="border-b border-zinc-800/60 last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-[12px] font-medium text-zinc-300 hover:text-zinc-50"
      >
        {open ? <ChevronDown className="size-3.5 text-zinc-500" /> : <ChevronRight className="size-3.5 text-zinc-500" />}
        {label}
        {active && <span className="size-1.5 rounded-full bg-accent-400" />}
        <span className="ml-auto text-[10px] font-normal text-zinc-600">{values.length || ''}</span>
      </button>
      {open && (
        <div className="pb-2">
          {!values.length && <div className="px-3 pb-1 text-[11px] text-zinc-600">No values</div>}
          {shown.map((v) => {
            const state = termState(query, field, v.value);
            return (
              <div key={v.value} className="group relative flex items-center gap-2 px-3 py-[3px] text-[12px]">
                <span
                  className="absolute bottom-px left-[2.125rem] h-0.5 rounded-full bg-zinc-700/70"
                  style={{ width: `calc((100% - 2.875rem) * ${v.count / max})` }}
                  aria-hidden
                />
                <button
                  type="button"
                  title={state === 'include' ? 'Remove filter' : `Only ${field}:${v.value}`}
                  onClick={() => onQuery(setSearchTerm(query, field, v.value, state === 'include' ? 'remove' : 'include'))}
                  className="relative flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                >
                  <span
                    className={clsx(
                      'flex size-3.5 shrink-0 items-center justify-center rounded border',
                      state === 'include'
                        ? 'border-accent-500 bg-accent-600 text-white'
                        : state === 'exclude'
                          ? 'border-rose-500/70 bg-rose-500/20 text-rose-300'
                          : 'border-zinc-700 bg-zinc-900',
                    )}
                  >
                    {state === 'include' && <Check className="size-2.5" strokeWidth={3} />}
                    {state === 'exclude' && <Minus className="size-2.5" strokeWidth={3} />}
                  </span>
                  <span
                    className={clsx(
                      'flex min-w-0 items-center gap-1.5',
                      state === 'exclude' ? 'text-zinc-500 line-through' : 'text-zinc-300 group-hover:text-zinc-100',
                    )}
                    title={v.value}
                  >
                    <FacetLabel field={field} value={v.value} />
                  </span>
                </button>
                <button
                  type="button"
                  title={state === 'exclude' ? 'Remove exclusion' : `Exclude ${field}:${v.value}`}
                  aria-label={`Exclude ${v.value}`}
                  onClick={() => onQuery(setSearchTerm(query, field, v.value, state === 'exclude' ? 'remove' : 'exclude'))}
                  className={clsx(
                    'relative cursor-pointer text-zinc-500 hover:text-rose-300 focus-visible:opacity-100',
                    state === 'exclude' ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                  )}
                >
                  <Ban className="size-3" />
                </button>
                <span className="tabular relative w-10 shrink-0 text-right text-[11px] text-zinc-500">{formatCompact(v.count)}</span>
              </div>
            );
          })}
          {values.length > 6 && (
            <button type="button" onClick={() => setMore((m) => !m)} className="cursor-pointer px-3 pt-1 text-[11px] text-accent-300 hover:underline">
              {more ? 'Show less' : `Show ${values.length - 6} more`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
