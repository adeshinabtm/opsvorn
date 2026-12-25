import { clsx } from 'clsx';
import { AlertTriangle, ArrowUpRight, Bot, Download, FileText, Flame, GitBranch, Layers, ListTree, Sparkles, Unlink } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { serviceLabel, type TraceResponse } from '@shared/apm';
import { isLlmAttributes } from '@shared/llm';
import { CodeBlock, CopyButton, EmptyState, ErrorState, LoadingState, PageHeader, Table, TD, TH, THead, TR, Tabs } from '../../components/data';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { formatDateTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useTrace } from './api';
import { FlameGraph } from './trace/FlameGraph';
import { buildTraceModel, defaultCollapsed, type TraceModel } from './trace/model';
import { SpanDetail } from './trace/SpanDetail';
import { SpanList } from './trace/SpanList';
import { TraceLogs } from './trace/TraceLogs';
import { Waterfall, type ViewWindow } from './trace/Waterfall';
import { ApmNav, DurationBar, ServiceChip, formatDur, searchQuery, serviceColor, servicePath, useFillHeight, useParam } from './util';

type Tab = 'waterfall' | 'flame' | 'spans' | 'services' | 'logs' | 'json';
const TABS: Tab[] = ['waterfall', 'flame', 'spans', 'services', 'logs', 'json'];
const LOG_PAD_MS = 60_000;

export default function TraceView() {
  const { traceId = '' } = useParams();
  const id = traceId.trim().toLowerCase();
  const q = useTrace(id);
  useDocumentTitle(`Trace ${id.slice(0, 8)}`);
  const back = { to: '/apm/traces', label: 'Traces' };

  if (q.isLoading)
    return (
      <>
        <ApmNav />
        <LoadingState label="Loading trace…" />
      </>
    );
  if (q.error instanceof ApiError && q.error.status === 404)
    return (
      <>
        <ApmNav />
        <PageHeader title="Trace not found" back={back} />
        <EmptyState
          icon={<GitBranch />}
          title={`No spans for trace ${id.slice(0, 16)}${id.length > 16 ? '…' : ''}`}
          description="The trace may be older than the span retention period, may not have been sampled, or its spans have not arrived yet. Trace metrics (requests, errors, latency) are kept for every request even when spans are not."
          action={
            <ButtonLink to="/apm/traces" size="sm" icon={<ArrowUpRight />}>
              Open the trace explorer
            </ButtonLink>
          }
        />
      </>
    );
  if (q.error || !q.data)
    return (
      <>
        <ApmNav />
        <PageHeader title="Trace" back={back} />
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      </>
    );
  return <LoadedTrace key={q.data.traceId} trace={q.data} />;
}

function LoadedTrace({ trace }: { trace: TraceResponse }) {
  const model = useMemo(() => buildTraceModel(trace), [trace]);
  const [tabParam, setTab] = useParam('tab', 'waterfall');
  const tab = (TABS as string[]).includes(tabParam) ? (tabParam as Tab) : 'waterfall';
  const [spanParam, setSpanParam] = useParam('span');
  const [dismissed, setDismissed] = useState(false);
  const [view, setView] = useState<ViewWindow>([0, model.duration]);
  const [collapsed, setCollapsed] = useState<Set<number>>(() => defaultCollapsed(model));
  const rootIdx = trace.rootSpanId ? (model.index.get(trace.rootSpanId) ?? 0) : 0;
  const fromParam = spanParam ? model.index.get(spanParam.trim().toLowerCase()) : undefined;
  const selected = fromParam ?? (dismissed || !model.spans.length ? null : rootIdx);
  const root = model.spans[rootIdx];
  const [fillRef, fill] = useFillHeight([tab, selected !== null]);
  const hasLlm = useMemo(() => trace.spans.some((s) => isLlmAttributes(s.attributes)), [trace.spans]);

  const panelRef = useRef<HTMLDivElement>(null);
  const select = (i: number | null) => {
    if (i === null) {
      setDismissed(true);
      setSpanParam(null);
    } else {
      setDismissed(false);
      setSpanParam(model.spans[i]!.spanId);
      // The panel sits below the view on narrow screens; bring it into sight.
      if (window.matchMedia('(max-width: 1023px)').matches) requestAnimationFrame(() => panelRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    }
  };
  const selectId = (spanId: string) => {
    const i = model.index.get(spanId.toLowerCase());
    if (i !== undefined) select(i);
  };

  const from = Math.floor(trace.start - LOG_PAD_MS);
  const to = Math.ceil(trace.start + trace.durationMs + LOG_PAD_MS);
  const logsHref = (extra = '') => `/logs?q=${encodeURIComponent(`trace_id:${trace.traceId}${extra}`)}&from=${from}&to=${to}`;
  const title = root ? `${serviceLabel(root.service)} · ${root.resource}` : trace.traceId;
  useDocumentTitle(root ? `${root.resource} · Trace` : 'Trace');

  const span = selected !== null ? model.spans[selected] : undefined;
  const parentIdx = selected !== null ? model.parent[selected]! : -1;
  const panel = span ? (
    <SpanDetail
      key={span.spanId}
      span={span}
      parent={parentIdx >= 0 ? model.spans[parentIdx]! : null}
      traceDurationMs={trace.durationMs}
      issue={span.errorFingerprint ? (trace.issues[span.errorFingerprint] ?? null) : null}
      logsHref={logsHref(` span_id:${span.spanId}`)}
      onClose={() => select(null)}
      onSelect={selectId}
      onZoom={() => {
        const pad = Math.max(span.durationMs * 0.04, model.duration / 50000);
        setView([Math.max(0, span.offsetMs - pad), Math.min(model.duration, span.offsetMs + span.durationMs + pad)]);
        setTab('waterfall');
      }}
    />
  ) : null;
  // Below lg the span panel stacks under the view at its natural height instead of squeezing it.
  const withPanel = (content: React.ReactNode) => (
    <div
      ref={fillRef}
      className={clsx('grid grid-cols-1 gap-3', panel ? 'lg:h-[var(--fill)] lg:grid-cols-[minmax(0,1fr)_400px]' : 'h-[var(--fill)]')}
      style={{ '--fill': `${fill}px` } as React.CSSProperties}
    >
      <div className={clsx('min-h-0 min-w-0', panel ? 'h-[var(--fill)] lg:h-full' : 'h-full')}>{content}</div>
      {panel && (
        <div ref={panelRef} className="min-h-0 min-w-0 scroll-mt-16 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/40">
          {panel}
        </div>
      )}
    </div>
  );

  return (
    <>
      <ApmNav />
      <PageHeader
        back={{ to: '/apm/traces', label: 'Traces' }}
        title={
          <span className="flex min-w-0 items-center gap-2.5">
            <span className="size-3 shrink-0 rounded-[3px]" style={{ background: serviceColor(root?.service) }} />
            <span className="truncate">{title}</span>
          </span>
        }
        meta={<TraceMeta trace={trace} />}
        actions={
          <>
            <ButtonLink to={logsHref()} size="sm" icon={<FileText />} variant="secondary">
              View logs
            </ButtonLink>
            {root && (
              <ButtonLink
                to={`/apm/traces?q=${encodeURIComponent(searchQuery([['service', root.service], ['resource', root.resource]]))}`}
                size="sm"
                icon={<ListTree />}
                variant="secondary"
              >
                Similar traces
              </ButtonLink>
            )}
            {hasLlm && (
              <ButtonLink
                to={`/llm/interactions/${trace.traceId}${span && isLlmAttributes(span.attributes) ? `?span=${span.spanId}` : ''}`}
                size="sm"
                icon={<Sparkles />}
                variant="secondary"
              >
                LLM interaction
              </ButtonLink>
            )}
            <CopyButton text={typeof window === 'undefined' ? trace.traceId : `${window.location.origin}/apm/traces/${trace.traceId}`} label="Copy link" size="sm" />
          </>
        }
        className="mb-4"
      />
      <ServiceBreakdownBar trace={trace} />
      <Tabs<Tab>
        className="mb-3"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'waterfall', label: 'Waterfall', icon: <Layers />, count: trace.spans.length },
          { value: 'flame', label: 'Flame graph', icon: <Flame /> },
          { value: 'spans', label: 'Span list', icon: <ListTree /> },
          { value: 'services', label: 'Services', icon: <GitBranch />, count: trace.services.length },
          { value: 'logs', label: 'Logs', icon: <FileText /> },
          { value: 'json', label: 'JSON' },
        ]}
      />
      {tab === 'waterfall' &&
        withPanel(<Waterfall model={model} selected={selected} onSelect={select} view={view} onView={setView} collapsed={collapsed} onCollapsed={setCollapsed} className="h-full" />)}
      {tab === 'flame' && withPanel(<FlameGraph model={model} selected={selected} onSelect={select} className="h-full" />)}
      {tab === 'spans' && withPanel(<SpanList model={model} selected={selected} onSelect={select} className="h-full" />)}
      {tab === 'services' && <ServicesTable trace={trace} />}
      {tab === 'logs' && <TraceLogs traceId={trace.traceId} from={from} to={to} model={model} href={logsHref()} onSelectSpan={(sid) => (selectId(sid), setTab('waterfall'))} />}
      {tab === 'json' && <TraceJson trace={trace} model={model} />}
    </>
  );
}

function TraceMeta({ trace }: { trace: TraceResponse }) {
  return (
    <>
      <span className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950/60 py-0.5 pr-0.5 pl-2 font-mono text-[11px] text-zinc-300">
        {trace.traceId}
        <CopyButton text={trace.traceId} size="xs" />
      </span>
      <span className="tabular">{formatDateTime(trace.start, { second: '2-digit' })}</span>
      <span className="text-zinc-700">·</span>
      <span className="tabular font-medium text-zinc-200">{formatDur(trace.durationMs)}</span>
      <span className="text-zinc-700">·</span>
      <span className="tabular">
        {trace.totalSpans.toLocaleString()} span{trace.totalSpans === 1 ? '' : 's'}
      </span>
      <span className="text-zinc-700">·</span>
      <span>
        {trace.services.length} service{trace.services.length === 1 ? '' : 's'}
      </span>
      {trace.errorCount > 0 && (
        <Badge tone="rose" icon={<AlertTriangle />}>
          {trace.errorCount} error{trace.errorCount === 1 ? '' : 's'}
        </Badge>
      )}
      {trace.orphanCount > 0 && (
        <Badge tone="amber" icon={<Unlink />} title="Spans whose parent span was not received; they are shown under the root span">
          {trace.orphanCount} orphan{trace.orphanCount === 1 ? '' : 's'}
        </Badge>
      )}
      {trace.truncated && (
        <Badge tone="amber" title={`Only the first ${trace.spans.length.toLocaleString()} spans are shown`}>
          Truncated to {trace.spans.length.toLocaleString()} spans
        </Badge>
      )}
      {trace.synthetic && (
        <Link to={`/monitors/${trace.synthetic.monitorId}`} className="inline-flex" title="This trace was started by an Opsvorn synthetic check">
          <Badge tone="violet" icon={<Bot />}>
            Synthetic test{trace.synthetic.monitorName ? ` · ${trace.synthetic.monitorName}` : ''}
            {trace.synthetic.location ? ` · ${trace.synthetic.location}` : ''}
          </Badge>
        </Link>
      )}
    </>
  );
}

/** Stacked bar of execution time per service (self time), with a legend. */
function ServiceBreakdownBar({ trace }: { trace: TraceResponse }) {
  const services = [...trace.services].sort((a, b) => b.share - a.share);
  if (!services.length) return null;
  return (
    <div className="mb-4 rounded-lg border border-zinc-800 bg-zinc-900/30 px-3 py-2.5">
      <div className="flex h-2 overflow-hidden rounded-full bg-zinc-800">
        {services.map((s) => (
          <div key={s.service} className="h-full border-r border-zinc-950/60 last:border-r-0" style={{ width: `${Math.max(s.share, 0.4)}%`, background: serviceColor(s.service) }} title={`${s.service}: ${s.share.toFixed(1)}%`} />
        ))}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Execution time</span>
        {services.slice(0, 10).map((s) => (
          <span key={s.service} className="inline-flex items-center gap-1.5 text-zinc-300">
            <ServiceChip service={s.service} to={servicePath(s.service)} />
            <span className="tabular text-zinc-500">{s.share < 1 ? '<1' : s.share.toFixed(0)}%</span>
          </span>
        ))}
        {services.length > 10 && <span className="text-zinc-500">+{services.length - 10} more</span>}
      </div>
    </div>
  );
}

function ServicesTable({ trace }: { trace: TraceResponse }) {
  const services = [...trace.services].sort((a, b) => b.timeMs - a.timeMs);
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/30">
      <Table>
        <THead>
          <TH>Service</TH>
          <TH className="text-right">Spans</TH>
          <TH className="text-right">Errors</TH>
          <TH className="text-right">Exec time</TH>
          <TH className="w-[40%]">% of trace execution time</TH>
        </THead>
        <tbody>
          {services.map((s) => (
            <TR key={s.service}>
              <TD>
                <ServiceChip service={s.service} to={servicePath(s.service)} />
              </TD>
              <TD className="tabular text-right">{s.spans.toLocaleString()}</TD>
              <TD className={clsx('tabular text-right', s.errors ? 'text-rose-300' : 'text-zinc-600')}>{s.errors || '—'}</TD>
              <TD className="tabular text-right">{formatDur(s.timeMs)}</TD>
              <TD>
                <DurationBar value={s.share} max={100} color={serviceColor(s.service)} label={`${s.share.toFixed(1)}%`} />
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

const JSON_LIMIT = 300;

function rawSpan(s: TraceModel['spans'][number]) {
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId,
    service: s.service,
    name: s.name,
    resource: s.resource,
    kind: s.kind,
    start: new Date(s.start).toISOString(),
    durationMs: s.durationMs,
    status: s.status,
    statusMessage: s.statusMessage,
    env: s.env,
    host: s.host,
    version: s.version,
    attributes: s.attributes,
    resourceAttributes: s.resourceAttributes,
    events: s.events,
    links: s.links,
  };
}

function TraceJson({ trace, model }: { trace: TraceResponse; model: TraceModel }) {
  const code = useMemo(() => JSON.stringify({ traceId: trace.traceId, spans: model.spans.slice(0, JSON_LIMIT).map(rawSpan) }, null, 2), [trace, model]);
  const download = () => {
    const blob = new Blob([JSON.stringify({ traceId: trace.traceId, spans: model.spans.map(rawSpan) }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `trace-${trace.traceId}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs text-zinc-500">
        <span>{model.spans.length > JSON_LIMIT ? `Showing the first ${JSON_LIMIT} of ${model.spans.length.toLocaleString()} spans` : pluralize(model.spans.length, 'span')}</span>
        <Button size="sm" variant="secondary" icon={<Download />} onClick={download}>
          Download JSON
        </Button>
      </div>
      <CodeBlock code={code} className="[&>pre]:max-h-[70vh] [&>pre]:overflow-y-auto" />
    </div>
  );
}
