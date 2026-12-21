import { clsx } from 'clsx';
import { AlertTriangle, ArrowUpRight, ClipboardCheck, FileSearch, MessagesSquare, SlidersHorizontal } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { formatUsd, LLM_CONVENTION_LABELS, LLM_FLAG_INFO, type LlmEvaluation, type LlmFlag, type LlmSpanContent, type LlmSpanDetail } from '@shared/llm';
import { CopyButton, DescriptionList, Tabs } from '../../components/data';
import { Badge, Spinner, type BadgeTone } from '../../components/ui';
import { ApiError, errorMessage } from '../../lib/api';
import { formatNumber, relativeTime } from '../../lib/format';
import { formatDur, formatPreciseTime, Label } from '../apm/util';
import { useLlmSpan } from './api';
import { Conversation, JsonBlock } from './Conversation';
import { flagIcon, flagTone, formatTokens, interactionPath, KindBadge, ModelChip, sessionPath, versionLabel } from './util';

function Metric({ label, value, sub, className }: { label: string; value: ReactNode; sub?: ReactNode; className?: string }) {
  return (
    <div className="min-w-0 rounded-md border border-zinc-800/80 bg-zinc-950/40 px-2 py-1.5">
      <div className="text-[10px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className={clsx('tabular truncate text-[13px] font-semibold text-zinc-100', className)}>{value}</div>
      {sub && <div className="tabular truncate text-[10.5px] text-zinc-500">{sub}</div>}
    </div>
  );
}

function IdValue({ id }: { id: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1">
      <span className="truncate font-mono text-xs">{id}</span>
      <CopyButton text={id} size="xs" />
    </span>
  );
}

const isModelCall = (span: LlmSpanDetail) => span.kind === 'llm' || span.kind === 'embedding';

/** What happened below a workflow, agent, chain or tool span, summed over its descendants. */
export interface LlmRollup {
  steps: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
}

/** Duration, tokens, cost and the other numbers recorded for a span (only those that apply). */
export function SpanMetrics({ span, rollup }: { span: LlmSpanDetail; rollup?: LlmRollup }) {
  const model = isModelCall(span);
  const tokens = span.totalTokens ?? (span.inputTokens !== null || span.outputTokens !== null ? (span.inputTokens ?? 0) + (span.outputTokens ?? 0) : null);
  const below = !model && rollup && rollup.steps > 0 ? rollup : undefined;
  const costSub =
    span.costUsd !== null
      ? span.costSource === 'reported'
        ? 'reported by the SDK'
        : 'from the price list'
      : model && span.model
        ? 'no price for this model'
        : 'not a model call';
  const items: ReactNode[] = [
    <Metric key="d" label="Duration" value={formatDur(span.durationMs)} sub={span.ttftMs !== null ? `first token ${formatDur(span.ttftMs)}` : undefined} />,
    below && (
      <Metric
        key="s"
        label="Steps below"
        value={formatNumber(below.steps)}
        sub={below.calls ? `${formatNumber(below.calls)} model call${below.calls === 1 ? '' : 's'}` : 'no model calls'}
      />
    ),
    below && below.calls > 0 && tokens === null && (
      <Metric
        key="bt"
        label="Tokens below"
        value={formatTokens(below.totalTokens)}
        sub={`${formatTokens(below.inputTokens)} in · ${formatTokens(below.outputTokens)} out`}
      />
    ),
    below && below.calls > 0 && span.costUsd === null && (
      <Metric
        key="bc"
        label="Cost below"
        value={below.costUsd || !below.unpricedCalls ? formatUsd(below.costUsd, { precise: true }) : '—'}
        sub={below.unpricedCalls ? `${formatNumber(below.unpricedCalls)} unpriced call${below.unpricedCalls === 1 ? '' : 's'}` : 'every call priced'}
      />
    ),
    (model || tokens !== null) && (
      <Metric
        key="t"
        label="Tokens"
        value={formatTokens(tokens)}
        sub={
          span.inputTokens !== null || span.outputTokens !== null ? `${formatTokens(span.inputTokens)} in · ${formatTokens(span.outputTokens)} out` : undefined
        }
      />
    ),
    (model || span.costUsd !== null) && (
      <Metric
        key="c"
        label="Cost"
        value={span.costUsd === null ? '—' : formatUsd(span.costUsd, { precise: true })}
        sub={costSub}
        className={span.costUsd === null ? 'text-zinc-500' : undefined}
      />
    ),
    span.cacheReadTokens !== null && span.cacheReadTokens > 0 && (
      <Metric
        key="cr"
        label="Cached input"
        value={formatTokens(span.cacheReadTokens)}
        sub={span.cacheWriteTokens ? `${formatTokens(span.cacheWriteTokens)} written` : 'tokens read from cache'}
      />
    ),
    span.reasoningTokens !== null && span.reasoningTokens > 0 && (
      <Metric key="r" label="Reasoning" value={formatTokens(span.reasoningTokens)} sub="output tokens" />
    ),
    span.finishReason && (
      <Metric
        key="f"
        label="Finish reason"
        value={span.finishReason}
        className={
          /length|max_tokens/i.test(span.finishReason) ? 'text-amber-300' : /content_filter|safety/i.test(span.finishReason) ? 'text-rose-300' : undefined
        }
      />
    ),
  ].filter(Boolean);
  // Columns follow the panel width (container queries): the same view sits in the interaction page and in the narrow APM span panel.
  return (
    <div className="@container">
      <div className={clsx('grid grid-cols-2 gap-1.5', items.length === 4 ? '@xl:grid-cols-4' : '@xs:grid-cols-3 @4xl:grid-cols-6')}>{items}</div>
    </div>
  );
}

const TONE_BOX: Partial<Record<BadgeTone, string>> = {
  rose: 'border-rose-500/30 bg-rose-500/[0.07] [&>svg]:text-rose-300 [&_b]:text-rose-200',
  amber: 'border-amber-500/30 bg-amber-500/[0.06] [&>svg]:text-amber-300 [&_b]:text-amber-200',
  sky: 'border-sky-500/30 bg-sky-500/[0.06] [&>svg]:text-sky-300 [&_b]:text-sky-200',
  violet: 'border-violet-500/30 bg-violet-500/[0.07] [&>svg]:text-violet-300 [&_b]:text-violet-200',
};

/** Error details and the checks that flagged the span, each with its explanation. */
export function SpanFindings({ span }: { span: LlmSpanDetail }) {
  const flags = span.flags.filter((f) => !(f === 'error' && span.status === 'error'));
  if (span.status !== 'error' && !flags.length) return null;
  return (
    <div className="space-y-1.5">
      {span.status === 'error' && (
        <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.07] p-2.5 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-rose-300">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="truncate">{span.errorType ?? 'Error'}</span>
          </div>
          <div className="mt-1 line-clamp-6 break-words text-rose-100/90">{span.errorMessage ?? 'The span was marked as an error.'}</div>
        </div>
      )}
      {flags.map((f: LlmFlag) => {
        const Icon = flagIcon(f);
        return (
          <div
            key={f}
            className={clsx('flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs', TONE_BOX[flagTone(f)] ?? 'border-zinc-800 bg-zinc-950/40')}
          >
            <Icon className="mt-px size-3.5 shrink-0" />
            <div className="min-w-0 break-words text-zinc-300">
              <b className="font-medium">{LLM_FLAG_INFO[f]?.label ?? f}</b>
              <span className="text-zinc-500"> · </span>
              {span.checks[f]?.message ?? LLM_FLAG_INFO[f]?.description}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function EvaluationValue({ evaluation: e }: { evaluation: LlmEvaluation }) {
  if (e.metricType === 'boolean') {
    const v = e.value === true || e.value === 'true' || e.value === 1;
    return <Badge tone={v ? 'emerald' : 'rose'}>{v ? 'true' : 'false'}</Badge>;
  }
  if (e.metricType === 'score') {
    const n = Number(e.value);
    return <Badge tone="accent">{Number.isFinite(n) ? Number(n.toPrecision(3)) : String(e.value)}</Badge>;
  }
  return <Badge tone="sky">{String(e.value)}</Badge>;
}

export function EvaluationList({ evaluations, empty }: { evaluations: LlmEvaluation[]; empty?: ReactNode }) {
  if (!evaluations.length)
    return (
      <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-xs leading-relaxed text-zinc-500">
        {empty ?? (
          <>
            No evaluations yet. Post scores, labels or pass/fail results from your evaluators to{' '}
            <span className="font-mono text-zinc-400">POST /api/v1/llm/evaluations</span>.
          </>
        )}
      </div>
    );
  return (
    <div className="divide-y divide-zinc-800/70 overflow-hidden rounded-lg border border-zinc-800">
      {evaluations.map((e, i) => (
        <div key={`${e.label}-${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs">
          <ClipboardCheck className="size-3.5 shrink-0 text-zinc-500" />
          <span className="font-medium text-zinc-200">{e.label}</span>
          <EvaluationValue evaluation={e} />
          {Object.entries(e.tags).map(([k, v]) => (
            <span key={k} className="rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[10.5px] text-zinc-400">
              {k}:{v}
            </span>
          ))}
          <span className="ml-auto text-zinc-500" title={formatPreciseTime(e.timestamp)}>
            {e.source} · {relativeTime(e.timestamp)}
          </span>
        </div>
      ))}
    </div>
  );
}

function SpanDetails({ span }: { span: LlmSpanDetail }) {
  const params = Object.keys(span.params ?? {}).length > 0;
  const template = span.templateName ?? span.templateId;
  return (
    <div className="space-y-4">
      <DescriptionList
        items={[
          ['Kind', <KindBadge key="k" kind={span.kind} />],
          ['Name', <span className="break-all">{span.name}</span>],
          span.operation ? ['Operation', <span className="font-mono text-xs">{span.operation}</span>] : null,
          span.provider ? ['Provider', span.provider] : null,
          span.requestModel ? ['Requested model', <span className="font-mono text-xs break-all">{span.requestModel}</span>] : null,
          span.responseModel && span.responseModel !== span.requestModel
            ? ['Response model', <span className="font-mono text-xs break-all">{span.responseModel}</span>]
            : null,
          span.toolName ? ['Tool', <span className="font-mono text-xs">{span.toolName}</span>] : null,
          template
            ? [
                'Prompt template',
                <span>
                  {span.templateName ?? span.templateId}
                  {span.templateVersion && <span className="text-zinc-500"> · {versionLabel(span.templateVersion)}</span>}
                </span>,
              ]
            : null,
          span.sessionId
            ? [
                'Session',
                <Link to={sessionPath(span.sessionId)} className="font-mono text-xs break-all text-accent-300 hover:underline">
                  {span.sessionId}
                </Link>,
              ]
            : null,
          span.userId ? ['User', <span className="font-mono text-xs break-all">{span.userId}</span>] : null,
          ['ML app', span.mlApp],
          ['Service', span.service],
          ['Environment', span.env ?? <span className="text-zinc-500">—</span>],
          ['Start', <span className="tabular">{formatPreciseTime(span.start)}</span>],
          ['Convention', LLM_CONVENTION_LABELS[span.convention] ?? span.convention],
          ['Trace ID', <IdValue id={span.traceId} />],
          ['Span ID', <IdValue id={span.spanId} />],
        ]}
      />
      {params && (
        <div className="space-y-1.5">
          <Label>{span.params.metadata ? 'Parameters and metadata' : 'Request parameters'}</Label>
          <JsonBlock value={span.params} maxHeight={260} />
        </div>
      )}
    </div>
  );
}

export type LlmSpanTab = 'content' | 'details' | 'evaluations';

export const parseSpanTab = (v: string | null): LlmSpanTab => (v === 'details' || v === 'evaluations' ? v : 'content');

const contentLabel = (span: LlmSpanDetail) =>
  span.kind === 'llm'
    ? 'Messages'
    : span.kind === 'retrieval' || span.kind === 'reranker'
      ? 'Documents'
      : span.kind === 'embedding'
        ? 'Inputs'
        : 'Input & output';

/** Everything recorded for one LLM span: numbers, findings, content, attributes and evaluations. */
export function LlmSpanBody({
  span,
  content,
  contentLoading,
  evaluations,
  compact,
  rollup,
  tab: controlledTab,
  onTabChange,
}: {
  span: LlmSpanDetail;
  content: LlmSpanContent | null | undefined;
  contentLoading?: boolean;
  evaluations: LlmEvaluation[];
  compact?: boolean;
  rollup?: LlmRollup;
  /** Pass with `onTabChange` to keep the tab in the URL; otherwise it is local state. */
  tab?: LlmSpanTab;
  onTabChange?: (tab: LlmSpanTab) => void;
}) {
  const [localTab, setLocalTab] = useState<LlmSpanTab>('content');
  const tab = controlledTab ?? localTab;
  const setTab = onTabChange ?? setLocalTab;
  return (
    <div className="space-y-3">
      <SpanMetrics span={span} rollup={rollup} />
      <SpanFindings span={span} />
      <div>
        <Tabs
          className={compact ? 'gap-0.5 [&>button]:px-2 [&>button]:text-xs' : 'max-sm:gap-0.5 max-sm:[&>button]:px-2'}
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'content', label: contentLabel(span), icon: span.kind === 'retrieval' ? <FileSearch /> : <MessagesSquare /> },
            { value: 'details', label: 'Details', icon: <SlidersHorizontal /> },
            { value: 'evaluations', label: 'Evaluations', count: evaluations.length || undefined, icon: <ClipboardCheck /> },
          ]}
        />
        <div className="pt-3">
          {tab === 'content' &&
            (contentLoading ? (
              <div className="flex justify-center py-8">
                <Spinner />
              </div>
            ) : (
              <Conversation content={content} compact={compact} />
            ))}
          {tab === 'details' && <SpanDetails span={span} />}
          {tab === 'evaluations' && <EvaluationList evaluations={evaluations} />}
        </div>
      </div>
    </div>
  );
}

/** The LLM view of one span for the APM trace side panel: prompt, response, tokens, cost and checks. */
export function LlmSpanPanel({ traceId, spanId }: { traceId: string; spanId: string }) {
  const q = useLlmSpan(traceId, spanId);
  if (q.isLoading)
    return (
      <div className="flex justify-center py-8">
        <Spinner />
      </div>
    );
  if (q.error || !q.data) {
    const missing = q.error instanceof ApiError && q.error.status === 404;
    return (
      <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-xs leading-relaxed text-zinc-500">
        {missing
          ? 'This span carries LLM attributes, but LLM Observability has no record of it. It may be older than the LLM retention period, or it was ingested before LLM Observability was available.'
          : errorMessage(q.error)}
      </div>
    );
  }
  const { span, content, evaluations } = q.data;
  return (
    <div className="space-y-3">
      <div className="flex min-w-0 items-center gap-2">
        <KindBadge kind={span.kind} />
        <ModelChip model={span.model} provider={span.provider} className="text-zinc-300" />
        <Link
          to={interactionPath(traceId, spanId)}
          title="Open the interaction in LLM Observability"
          className="ml-auto inline-flex shrink-0 items-center gap-1 text-xs font-medium text-accent-300 hover:text-accent-200 hover:underline"
        >
          Open interaction
          <ArrowUpRight className="size-3.5" />
        </Link>
      </div>
      <LlmSpanBody span={span} content={content} evaluations={evaluations} compact />
    </div>
  );
}
