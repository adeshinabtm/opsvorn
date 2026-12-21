import { clsx } from 'clsx';
import { AlertTriangle, ArrowUpRight, Database, FileText, Search, X, ZoomIn } from 'lucide-react';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { TraceIssueRef, TraceSpan } from '@shared/apm';
import { isLlmAttributes } from '@shared/llm';
import { CopyButton, DescriptionList, Tabs } from '../../../components/data';
import { Badge, ButtonLink, IconButton } from '../../../components/ui';
import { dbmQueryHref } from '../../databases/links';
import { SpanHotspots } from '../../profiling/Hotspots';
import { IssueStatusBadge } from '../issues';
import { FRAMES_ATTRIBUTE, codeOriginOf } from '../stack/frames';
import { sourceOf } from '../stack/links';
import { CodeOriginLink, ExceptionEventStack } from '../stack/StructuredStack';
import { HttpStatus, ServiceChip, SpanStatusDot, formatDur, formatOffset, formatPreciseTime, searchQuery, servicePath } from '../util';
import { AttributeTree } from './AttributeTree';
import { exceptionOf } from './model';

const LlmSpanPanel = lazy(() => import('../../llm/SpanView').then((m) => ({ default: m.LlmSpanPanel })));

type Tab = 'llm' | 'overview' | 'attributes' | 'resource' | 'events' | 'links' | 'hotspots';

function Metric({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-md border border-zinc-800/80 bg-zinc-950/40 px-2 py-1.5">
      <div className="text-[10px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      <div className="tabular truncate text-[13px] font-semibold text-zinc-100">{value}</div>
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

const withoutException = (attrs: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(attrs).filter(([k]) => !k.startsWith('exception.') && k !== FRAMES_ATTRIBUTE));

/** Side panel describing one span of a trace. */
export function SpanDetail({
  span,
  parent,
  traceDurationMs,
  issue,
  logsHref,
  onClose,
  onSelect,
  onZoom,
}: {
  span: TraceSpan;
  parent: TraceSpan | null;
  traceDurationMs: number;
  issue: TraceIssueRef | null;
  logsHref: string;
  onClose: () => void;
  onSelect: (spanId: string) => void;
  onZoom?: () => void;
}) {
  const llm = isLlmAttributes(span.attributes);
  const [tab, setTab] = useState<Tab>(llm ? 'llm' : 'overview');
  const exception = span.events.map(exceptionOf).find(Boolean) ?? null;
  const origin = codeOriginOf(span.attributes);
  const attrCount = Object.keys(span.attributes).length;
  const resCount = Object.keys(span.resourceAttributes).length;
  const share = traceDurationMs > 0 ? (span.durationMs / traceDurationMs) * 100 : 0;
  const selfShare = span.durationMs > 0 ? (span.selfMs / span.durationMs) * 100 : 100;
  const similar = `/apm/traces?spans=all&q=${encodeURIComponent(searchQuery([['service', span.service], ['resource', span.resource]]))}`;
  const dbmHref = dbmQueryHref(span);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/50">
      <div className="border-b border-zinc-800 p-3">
        <div className="flex items-center gap-2">
          <ServiceChip service={span.service} to={servicePath(span.service)} className="text-xs font-medium text-zinc-300" />
          <Badge tone="slate">{span.kind}</Badge>
          {span.isEntry && <Badge tone="sky">entry</Badge>}
          {span.critical && <Badge tone="amber">critical path</Badge>}
          <div className="ml-auto flex items-center">
            {onZoom && (
              <IconButton label="Zoom to span" size="sm" onClick={onZoom}>
                <ZoomIn />
              </IconButton>
            )}
            <IconButton label="Close (Esc)" size="sm" onClick={onClose}>
              <X />
            </IconButton>
          </div>
        </div>
        <div className="mt-1.5 text-sm font-semibold break-all text-zinc-50">{span.resource}</div>
        {span.name !== span.resource && <div className="mt-0.5 font-mono text-[11px] break-all text-zinc-500">{span.name}</div>}
        <div className="mt-3 grid grid-cols-3 gap-1.5">
          <Metric label="Duration" value={formatDur(span.durationMs)} sub={`${share.toFixed(share < 10 ? 1 : 0)}% of trace`} />
          <Metric label="Self time" value={formatDur(span.selfMs)} sub={`${selfShare > 0 && selfShare < 1 ? '<1' : selfShare.toFixed(0)}% of span`} />
          <Metric label="Start" value={formatOffset(span.offsetMs)} sub={formatPreciseTime(span.start).split(', ').pop()} />
        </div>
      </div>

      {span.status === 'error' && (
        <div className="mx-3 mt-3 rounded-md border border-rose-500/30 bg-rose-500/[0.07] p-2.5 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-rose-300">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="truncate">{exception?.type ?? (span.httpStatus && span.httpStatus >= 500 ? `HTTP ${span.httpStatus}` : 'Error')}</span>
          </div>
          <div className="mt-1 line-clamp-4 break-words text-rose-100/90">{exception?.message ?? span.statusMessage ?? 'The span was marked as an error.'}</div>
          {issue && (
            <Link to={`/apm/errors/${issue.id}`} className="mt-2 inline-flex items-center gap-1.5 text-[11px] font-medium text-zinc-300 hover:text-zinc-50">
              View error issue <IssueStatusBadge status={issue.status} />
              <ArrowUpRight className="size-3" />
            </Link>
          )}
        </div>
      )}

      <Tabs
        className={clsx('mt-2 shrink-0 [&>button]:text-xs', llm ? 'gap-0 px-1 [&>button]:px-1.5' : 'gap-0.5 px-2 [&>button]:px-2')}
        value={tab}
        onChange={setTab}
        tabs={[
          ...(llm ? [{ value: 'llm' as const, label: 'LLM' }] : []),
          { value: 'overview', label: 'Overview' },
          { value: 'attributes', label: 'Attributes', count: attrCount },
          { value: 'resource', label: 'Resource', count: resCount },
          { value: 'events', label: 'Events', count: span.events.length },
          ...(span.links.length ? [{ value: 'links' as const, label: 'Links', count: span.links.length }] : []),
          { value: 'hotspots', label: llm ? 'Hotspots' : 'Code hotspots' },
        ]}
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {tab === 'llm' && (
          <Suspense fallback={null}>
            <LlmSpanPanel traceId={span.traceId} spanId={span.spanId} />
          </Suspense>
        )}
        {tab === 'overview' && (
          <DescriptionList
            items={[
              ['Service', <ServiceChip key="s" service={span.service} to={servicePath(span.service)} />],
              ['Resource', <span className="break-all">{span.resource}</span>],
              ['Operation', <span className="font-mono break-all">{span.name}</span>],
              ['Kind', span.kind],
              origin ? ['Code', <CodeOriginLink origin={origin} source={sourceOf(span.resourceAttributes, span.attributes)} />] : null,
              [
                'Status',
                <span className="inline-flex items-center gap-2">
                  <SpanStatusDot status={span.status} />
                  {span.httpStatus ? <HttpStatus code={span.httpStatus} /> : null}
                </span>,
              ],
              span.statusMessage && span.status === 'error' ? ['Message', <span className="break-words">{span.statusMessage}</span>] : null,
              span.peerService ? ['Peer', <span className="break-all">{span.peerService}</span>] : null,
              ['Start', <span className="tabular">{formatPreciseTime(span.start)}</span>],
              ['Env', span.env ?? <span className="text-zinc-500">—</span>],
              span.version ? ['Version', <span className="font-mono">{span.version}</span>] : null,
              span.host ? ['Host', <span className="break-all">{span.host}</span>] : null,
              ['Span ID', <IdValue id={span.spanId} />],
              [
                'Parent',
                parent ? (
                  <button type="button" className="cursor-pointer text-left text-accent-300 hover:underline" onClick={() => onSelect(parent.spanId)}>
                    {parent.service} · <span className="break-all">{parent.resource}</span>
                  </button>
                ) : span.parentSpanId ? (
                  <span className="text-amber-300">
                    <span className="font-mono">{span.parentSpanId}</span> is missing from this trace
                  </span>
                ) : (
                  <span className="text-zinc-500">none (root span)</span>
                ),
              ],
              ['Trace ID', <IdValue id={span.traceId} />],
            ]}
          />
        )}
        {tab === 'attributes' && <AttributeTree attrs={span.attributes} />}
        {tab === 'resource' && <AttributeTree attrs={span.resourceAttributes} empty="No resource attributes." />}
        {tab === 'events' &&
          (span.events.length ? (
            <div className="space-y-2.5">
              {span.events.map((e, i) => {
                const ex = exceptionOf(e);
                const rest = ex ? withoutException(e.attributes) : e.attributes;
                return (
                  <div key={i} className={clsx('overflow-hidden rounded-md border bg-zinc-950/40', ex ? 'border-rose-500/25' : 'border-zinc-800')}>
                    <div className="flex items-center gap-2 border-b border-zinc-800/70 px-2.5 py-1.5 text-xs">
                      {ex && <AlertTriangle className="size-3.5 text-rose-400" />}
                      <span className="font-medium text-zinc-200">{e.name}</span>
                      <span className="tabular ml-auto text-zinc-500">{formatOffset(e.time - span.start)}</span>
                    </div>
                    <div className="space-y-2 p-2.5">
                      {ex && (
                        <>
                          <div className="text-xs break-words">
                            <span className="font-semibold text-rose-300">{ex.type ?? 'Exception'}</span>
                            {ex.message && <span className="text-zinc-200">: {ex.message}</span>}
                          </div>
                          <ExceptionEventStack event={e} span={span} />
                        </>
                      )}
                      {Object.keys(rest).length > 0 && <AttributeTree attrs={rest} searchable={false} />}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="py-6 text-center text-xs text-zinc-500">No events were recorded on this span.</div>
          ))}
        {tab === 'hotspots' && <SpanHotspots span={span} />}
        {tab === 'links' && (
          <div className="space-y-2">
            {span.links.map((l, i) => (
              <div key={i} className="rounded-md border border-zinc-800 bg-zinc-950/40 p-2.5 text-xs">
                <Link to={`/apm/traces/${l.traceId}?span=${l.spanId}`} className="inline-flex items-center gap-1 font-mono text-accent-300 hover:underline">
                  {l.traceId.slice(0, 16)}… / {l.spanId}
                  <ArrowUpRight className="size-3" />
                </Link>
                {Object.keys(l.attributes).length > 0 && (
                  <div className="mt-2">
                    <AttributeTree attrs={l.attributes} searchable={false} />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-zinc-800 px-3 py-2">
        <ButtonLink to={logsHref} size="xs" icon={<FileText />}>
          Related logs
        </ButtonLink>
        <ButtonLink to={similar} size="xs" icon={<Search />}>
          Similar spans
        </ButtonLink>
        {dbmHref && (
          <ButtonLink to={dbmHref} size="xs" icon={<Database />}>
            Query performance
          </ButtonLink>
        )}
        {span.isEntry && (
          <ButtonLink to={`${servicePath(span.service)}/resource?name=${encodeURIComponent(span.resource)}`} size="xs" variant="ghost">
            Resource page
          </ButtonLink>
        )}
      </div>
    </div>
  );
}
