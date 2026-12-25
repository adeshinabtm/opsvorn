import { clsx } from 'clsx';
import { ArrowUpRight, ListTree, MessagesSquare, SearchX, User } from 'lucide-react';
import { useEffect, useMemo, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import { LLM_FLAG_INFO, LLM_TRACE_INLINE_CONTENT, LLM_TRACE_MAX_SPANS, type LlmTraceDetail, type LlmTreeSpan } from '@shared/llm';
import { CopyButton, EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { Button, ButtonLink, Card } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { formatDur, tracePath, useFillHeight } from '../apm/util';
import { useLlmSpan, useLlmTrace } from './api';
import { LlmSpanBody, parseSpanTab, type LlmRollup } from './SpanView';
import { Cost, FlagIcons, interactionPath, KIND_META, KindBadge, KindIcon, ModelChip, sessionPath, TokensCell, formatTokens, useLlmLink } from './util';

export default function Interaction() {
  const { traceId = '' } = useParams();
  const q = useLlmTrace(traceId);
  const location = useLocation();
  const link = useLlmLink();
  const back = { to: (location.state as { back?: string } | null)?.back ?? link('/llm/interactions'), label: 'Interactions' };
  useDocumentTitle(q.data ? `${q.data.trace.name} · LLM interaction` : 'LLM interaction');

  if (q.isLoading) return <LoadingState />;
  if (q.error instanceof ApiError && q.error.status === 404)
    return (
      <>
        <PageHeader back={back} title="Interaction not found" />
        <Card>
          <EmptyState
            icon={<SearchX />}
            title="No LLM spans for this trace"
            description={`LLM Observability has nothing stored for trace ${traceId}. It may be older than the LLM retention period, or the trace has no LLM spans.`}
            action={
              <ButtonLink to={tracePath(traceId)} icon={<ListTree />}>
                Look it up in APM
              </ButtonLink>
            }
          />
        </Card>
      </>
    );
  if (q.error || !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return <LoadedInteraction detail={q.data} back={back} />;
}

function LoadedInteraction({ detail, back }: { detail: LlmTraceDetail; back: { to: string; label: string } }) {
  const { trace, spans, content, evaluations, apmSpans } = detail;
  const [params, setParams] = useSearchParams();
  const requested = params.get('span');
  const selected = useMemo(
    () =>
      spans.find((s) => s.spanId === requested) ??
      (content[trace.rootSpanId] ? spans.find((s) => s.spanId === trace.rootSpanId) : undefined) ??
      spans.find((s) => s.kind === 'llm' && content[s.spanId]) ??
      spans[0],
    [spans, content, requested, trace.rootSpanId],
  );
  const index = selected ? spans.indexOf(selected) : -1;
  const inline = index >= 0 && index < LLM_TRACE_INLINE_CONTENT;
  const lookup = useLlmSpan(trace.traceId, selected?.spanId ?? '', Boolean(selected) && !inline);
  const [fillRef, fill] = useFillHeight([trace.traceId], 480);

  const tab = parseSpanTab(params.get('tab'));
  const setParam = (key: string, value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  const select = (spanId: string) => setParam('span', spanId);
  const spanEvaluations = selected ? evaluations.filter((e) => e.spanId === selected.spanId) : [];
  const rollup = useMemo(() => (selected ? rollupBelow(spans, selected) : undefined), [spans, selected]);
  const failedCalls = useMemo(() => spans.filter((s) => (s.kind === 'llm' || s.kind === 'embedding') && s.status === 'error').length, [spans]);
  const flagged = trace.flags.length > 0;
  const flagLabels = trace.flags.map((f) => LLM_FLAG_INFO[f]?.label ?? f).join(' · ');

  return (
    <>
      <PageHeader
        back={back}
        className="mb-4"
        title={
          <span className="flex min-w-0 items-center gap-2.5">
            <KindIcon kind={trace.kind} className="size-6 [&_svg]:size-3.5" />
            <span className="truncate">{trace.name}</span>
          </span>
        }
        meta={<InteractionMeta detail={detail} />}
        actions={
          <>
            {apmSpans > 0 ? (
              <ButtonLink to={tracePath(trace.traceId, selected?.spanId)} size="sm" icon={<ListTree />}>
                View in APM
              </ButtonLink>
            ) : (
              <Button size="sm" icon={<ListTree />} disabled title="The APM spans of this trace have expired">
                View in APM
              </Button>
            )}
            <CopyButton
              text={typeof window === 'undefined' ? trace.traceId : `${window.location.origin}${interactionPath(trace.traceId)}`}
              label="Copy link"
              size="sm"
            />
          </>
        }
      />
      <Card className="mb-3 grid grid-cols-2 divide-zinc-800/70 sm:grid-cols-3 lg:grid-cols-6 lg:divide-x">
        <Kpi label="Duration" value={formatDur(trace.durationMs)} />
        <Kpi
          label="Model calls"
          value={formatNumber(trace.llmCalls)}
          sub={
            <>
              {failedCalls > 0 && <span className="text-rose-300">{failedCalls} failed · </span>}
              {trace.models.length > 0 && `${trace.models.length} model${trace.models.length === 1 ? '' : 's'} · `}
              {pluralize(trace.spanCount, 'span')}
            </>
          }
        />
        <Kpi label="Tokens" value={formatTokens(trace.totalTokens)} sub={<TokensCell input={trace.inputTokens} output={trace.outputTokens} />} />
        <Kpi
          label="Cost"
          value={<Cost value={trace.costUsd} unpriced={trace.unpricedCalls > 0 && !trace.costUsd} precise />}
          sub={trace.unpricedCalls ? `${trace.unpricedCalls} unpriced calls` : undefined}
        />
        <Kpi
          label="Status"
          value={trace.status === 'error' ? <span className="text-rose-300">Error</span> : <span className="text-emerald-300">OK</span>}
          sub={
            trace.status === 'error' ? (
              <RootError spans={spans} rootSpanId={trace.rootSpanId} />
            ) : trace.errorCount > 0 ? (
              <span className="text-rose-300">
                {trace.errorCount} failed span{trace.errorCount === 1 ? '' : 's'}
              </span>
            ) : undefined
          }
        />
        <Kpi
          label="Checks"
          value={
            flagged ? (
              <span className="inline-flex items-center gap-2">
                {trace.flags.length} finding{trace.flags.length === 1 ? '' : 's'}
                <FlagIcons flags={trace.flags} />
              </span>
            ) : (
              <span className="text-zinc-400">No findings</span>
            )
          }
          sub={flagged ? <span title={flagLabels}>{flagLabels}</span> : undefined}
          className="col-span-2 sm:col-span-1"
        />
      </Card>
      <div
        ref={fillRef}
        className="grid gap-3 lg:h-[var(--fill)] lg:grid-cols-[minmax(320px,420px)_minmax(0,1fr)]"
        style={{ '--fill': `${fill}px` } as CSSProperties}
      >
        <StepTree detail={detail} selected={selected} onSelect={select} />
        <Card className="flex min-h-0 flex-col overflow-hidden">
          {selected ? (
            <>
              <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-zinc-800/80 px-4 py-2.5">
                <KindBadge kind={selected.kind} />
                <span
                  className={clsx('min-w-0 truncate text-sm font-semibold', selected.status === 'error' ? 'text-rose-300' : 'text-zinc-100')}
                  title={selected.name}
                >
                  {selected.name}
                </span>
                {selected.model && <ModelChip model={selected.model} provider={selected.provider} className="text-zinc-400" />}
                {apmSpans > 0 && (
                  <Link
                    to={tracePath(trace.traceId, selected.spanId)}
                    className="ml-auto inline-flex shrink-0 items-center gap-1 text-xs font-medium text-accent-300 hover:text-accent-200 hover:underline"
                  >
                    Span in APM
                    <ArrowUpRight className="size-3.5" />
                  </Link>
                )}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                <LlmSpanBody
                  span={selected}
                  rollup={rollup}
                  tab={tab}
                  onTabChange={(t) => setParam('tab', t === 'content' ? null : t)}
                  content={inline ? (content[selected.spanId] ?? null) : lookup.data?.content}
                  contentLoading={!inline && lookup.isLoading}
                  evaluations={inline ? spanEvaluations : (lookup.data?.evaluations ?? spanEvaluations)}
                />
              </div>
            </>
          ) : (
            <EmptyState icon={<MessagesSquare />} title="No spans" compact />
          )}
        </Card>
      </div>
    </>
  );
}

/** Sums the model calls below a span; its descendants directly follow it in the depth-first list. */
function rollupBelow(spans: LlmTreeSpan[], span: LlmTreeSpan): LlmRollup {
  const r: LlmRollup = { steps: 0, calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, unpricedCalls: 0 };
  for (let i = spans.indexOf(span) + 1; i < spans.length && spans[i]!.depth > span.depth; i++) {
    const s = spans[i]!;
    r.steps++;
    if (s.kind !== 'llm' && s.kind !== 'embedding') continue;
    r.calls++;
    r.inputTokens += s.inputTokens ?? 0;
    r.outputTokens += s.outputTokens ?? 0;
    r.totalTokens += s.totalTokens ?? (s.inputTokens ?? 0) + (s.outputTokens ?? 0);
    if (s.costUsd !== null) r.costUsd += s.costUsd;
    else if ((s.inputTokens ?? 0) + (s.outputTokens ?? 0) > 0) r.unpricedCalls++;
  }
  return r;
}

function InteractionMeta({ detail }: { detail: LlmTraceDetail }) {
  const { trace } = detail;
  const link = useLlmLink();
  const dot = <span className="text-zinc-700">·</span>;
  return (
    <>
      <span className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950/60 py-0.5 pr-0.5 pl-2 font-mono text-[11px] text-zinc-300">
        {trace.traceId}
        <CopyButton text={trace.traceId} size="xs" />
      </span>
      <span className="tabular">{formatDateTime(trace.start, { second: '2-digit' })}</span>
      {dot}
      <Link to={link('/llm', { app: trace.mlApp })} className="text-zinc-300 hover:text-zinc-100 hover:underline" title="ML app">
        {trace.mlApp}
      </Link>
      {trace.service !== trace.mlApp && (
        <>
          {dot}
          <span title="Service">{trace.service}</span>
        </>
      )}
      {trace.env && (
        <>
          {dot}
          <span>env:{trace.env}</span>
        </>
      )}
      {trace.sessionId && (
        <>
          {dot}
          <Link to={sessionPath(trace.sessionId)} className="inline-flex items-center gap-1 text-accent-300 hover:underline">
            <MessagesSquare className="size-3.5" />
            Session
          </Link>
        </>
      )}
      {trace.userId && (
        <>
          {dot}
          <span className="inline-flex items-center gap-1" title="User">
            <User className="size-3.5" />
            {trace.userId}
          </span>
        </>
      )}
    </>
  );
}

function Kpi({ label, value, sub, className }: { label: string; value: ReactNode; sub?: ReactNode; className?: string }) {
  return (
    <div className={clsx('min-w-0 px-4 py-3', className)}>
      <div className="text-[11px] font-medium text-zinc-500">{label}</div>
      <div className="mt-1 truncate text-[15px] font-semibold text-zinc-100">{value}</div>
      {sub !== undefined && <div className="mt-0.5 truncate text-[11px] text-zinc-500">{sub}</div>}
    </div>
  );
}

/** Why the interaction failed: the root span's error, else the first failed span's. */
function RootError({ spans, rootSpanId }: { spans: LlmTreeSpan[]; rootSpanId: string }) {
  const explained = (s: LlmTreeSpan) => s.status === 'error' && Boolean(s.errorType || s.errorMessage);
  const failed = spans.find((s) => s.spanId === rootSpanId && explained(s)) ?? spans.find(explained);
  const text = failed?.errorType ?? failed?.errorMessage;
  return text ? <span title={failed?.errorMessage ?? text}>{text}</span> : null;
}

// ------------------------------------------------------------------------------------------ step tree

function StepTree({ detail, selected, onSelect }: { detail: LlmTraceDetail; selected: LlmTreeSpan | undefined; onSelect: (spanId: string) => void }) {
  const { trace, spans } = detail;
  const listRef = useRef<HTMLDivElement>(null);
  const t0 = trace.start;
  const total = Math.max(1, trace.end - trace.start, ...spans.map((s) => s.start + s.durationMs - t0));

  useEffect(() => {
    if (!selected) return;
    listRef.current?.querySelector<HTMLElement>(`[data-span="${selected.spanId}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const i = selected ? spans.indexOf(selected) : -1;
    const next = spans[Math.min(spans.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) {
      onSelect(next.spanId);
      listRef.current?.querySelector<HTMLElement>(`[data-span="${next.spanId}"]`)?.focus();
    }
  };

  return (
    <Card className="flex max-h-[28rem] min-h-0 flex-col overflow-hidden lg:max-h-none">
      <div className="flex items-center justify-between border-b border-zinc-800/80 px-4 py-2.5">
        <span className="text-sm font-semibold text-zinc-100">Steps</span>
        <span className="text-xs text-zinc-500">
          {formatNumber(spans.length)} span{spans.length === 1 ? '' : 's'} · {formatDur(trace.durationMs)}
        </span>
      </div>
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto py-1" role="listbox" aria-label="Spans" onKeyDown={onKeyDown}>
        {spans.map((s) => {
          const active = s.spanId === selected?.spanId;
          const left = ((s.start - t0) / total) * 100;
          const width = Math.max(0.6, (s.durationMs / total) * 100);
          const color = s.status === 'error' ? '#fb7185' : (KIND_META[s.kind]?.color ?? '#a1a1aa');
          return (
            <button
              key={s.spanId}
              type="button"
              role="option"
              aria-selected={active}
              data-span={s.spanId}
              tabIndex={active ? 0 : -1}
              onClick={() => onSelect(s.spanId)}
              className={clsx(
                'group relative grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_88px] items-center gap-3 py-1.5 pr-4 text-left outline-none',
                active ? 'bg-accent-500/10' : 'hover:bg-zinc-800/40 focus-visible:bg-zinc-800/40',
              )}
              style={{ paddingLeft: 12 + Math.min(s.depth, 12) * 14 }}
            >
              {active && <span className="absolute inset-y-0 left-0 w-0.5 bg-accent-400" />}
              <span className="min-w-0">
                <span className="flex min-w-0 items-center gap-2">
                  <KindIcon kind={s.kind} />
                  <span
                    className={clsx('truncate text-[13px]', s.status === 'error' ? 'text-rose-300' : active ? 'text-zinc-50' : 'text-zinc-200')}
                    title={s.name}
                  >
                    {s.name}
                  </span>
                  <FlagIcons flags={s.flags} />
                </span>
                {(s.model || (s.toolName && s.toolName !== s.name)) && (
                  <span className="mt-0.5 flex min-w-0 items-center gap-2 pl-7 text-[11px] text-zinc-500">
                    {s.model ? (
                      <>
                        <ModelChip model={s.model} className="text-zinc-400" />
                        {s.totalTokens !== null && <span className="tabular shrink-0">{formatTokens(s.totalTokens)} tok</span>}
                        {s.costUsd !== null && <Cost value={s.costUsd} precise className="shrink-0" />}
                      </>
                    ) : (
                      <span className="truncate font-mono">{s.toolName}</span>
                    )}
                  </span>
                )}
              </span>
              <span className="flex flex-col items-end gap-1">
                <span className="tabular text-[11px] text-zinc-400">{formatDur(s.durationMs)}</span>
                <span className="relative h-1.5 w-full rounded-full bg-zinc-800/80">
                  <span
                    className="absolute inset-y-0 rounded-full"
                    style={{ left: `${Math.min(99.4, left)}%`, width: `${Math.min(100 - Math.min(99.4, left), width)}%`, background: color }}
                  />
                </span>
              </span>
            </button>
          );
        })}
        {spans.length >= LLM_TRACE_MAX_SPANS && (
          <div className="px-4 py-2 text-[11px] text-zinc-500">Showing the first {pluralize(LLM_TRACE_MAX_SPANS, 'span')}.</div>
        )}
      </div>
    </Card>
  );
}
