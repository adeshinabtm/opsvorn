import { ArrowUpRight, Flame } from 'lucide-react';
import { useState } from 'react';
import type { TraceSpan } from '@shared/apm';
import type { HotspotScope } from '@shared/profiling';
import { ErrorState, LoadingState } from '../../components/data';
import { Select } from '../../components/form';
import { ButtonLink, Spinner } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useSpanHotspots } from './api';
import { FlameGraph } from './FlameGraph';
import { formatShare, formatValue, frameColor, shortName } from './model';
import { ShareBar, typeLabel } from './parts';

const WINDOW = 5 * 60_000;

function scopeText(scope: HotspotScope, spans: number) {
  if (scope === 'root') return 'Samples taken while this request ran, attributed by the profiler to its local root span.';
  if (scope === 'children') return `Samples from this span and ${pluralize(Math.max(0, spans - 1), 'descendant span')} of the same service.`;
  return 'Samples taken while this span was active.';
}

/** "Code hotspots" for the trace view's span panel: a mini flame graph of the span's samples. */
export function SpanHotspots({ span }: { span: Pick<TraceSpan, 'spanId' | 'traceId' | 'service' | 'start' | 'resource' | 'isEntry'> }) {
  const [type, setType] = useState<string | null>(null);
  const q = useSpanHotspots(span.spanId, span.traceId, type);
  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} className="py-8" />;
  if (!q.data) return <LoadingState label="Looking for profiles…" className="py-10" />;
  const d = q.data;
  const service = d.service ?? span.service;
  const chosen = d.type ?? 'cpu';
  const link = new URLSearchParams({ service, type: chosen, from: String(Math.round(span.start - WINDOW)), to: String(Math.round(span.start + WINDOW)) });
  if (d.endpoint) link.set('endpoint', d.endpoint);

  if (!d.tree || !d.total) {
    return (
      <div className="flex flex-col items-center px-3 py-8 text-center">
        <div className="mb-3 flex size-9 items-center justify-center rounded-lg border border-zinc-700/70 bg-zinc-900 text-zinc-500">
          <Flame className="size-4" />
        </div>
        <div className="text-xs font-medium text-zinc-200">No profiling samples for this span</div>
        <p className="mt-1.5 max-w-xs text-[11px] leading-relaxed text-zinc-500">
          Code hotspots need profiles labelled with span ids: enable the profiler with code hotspots in the tracer (Datadog), or the span profiler integration (Pyroscope
          OpenTelemetry). Short spans may fall between samples.
        </p>
        <ButtonLink to={`/profiling?${link.toString()}`} size="xs" variant="ghost" icon={<ArrowUpRight />} className="mt-3">
          Profiles around this time
        </ButtonLink>
      </div>
    );
  }

  const unit = d.unit ?? 'count';
  const top = d.top.slice(0, 5);
  const maxSelf = top.reduce((m, f) => Math.max(m, f.self), 0);
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-[11px] leading-relaxed text-zinc-500">{scopeText(d.scope, d.spans)}</p>
        {q.isFetching && <Spinner />}
      </div>
      <div className="flex items-center gap-2">
        {d.types.length > 1 ? (
          <Select
            inputSize="sm"
            aria-label="Profile type"
            className="w-40"
            value={chosen}
            onChange={(e) => setType(e.target.value)}
            options={d.types.map((t) => ({ value: t.type, label: typeLabel(t.type, t.unit) }))}
          />
        ) : (
          <span className="text-xs font-medium text-zinc-300">{typeLabel(chosen, unit)}</span>
        )}
        <span className="tabular ml-auto text-xs text-zinc-400">{formatValue(d.total, unit)}</span>
      </div>
      <FlameGraph tree={d.tree} unit={unit} compact maxHeight={260} resetKey={`${d.spanId}|${chosen}`} ariaLabel={`${typeLabel(chosen, unit)} hotspots of the span`} />
      <div>
        <div className="mb-1.5 text-[10px] font-medium tracking-wide text-zinc-500 uppercase">Top functions · self</div>
        <ul className="space-y-1.5">
          {top.map((f) => (
            <li key={`${f.name}\u0000${f.file}`} className="min-w-0">
              <div className="flex items-center gap-2 text-xs">
                <span className="size-2 shrink-0 rounded-sm" style={{ background: frameColor(f.name, f.file) }} aria-hidden />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-zinc-200" title={f.name}>
                  {shortName(f.name)}
                </span>
                <span className="tabular shrink-0 text-[11px] text-zinc-500">{formatShare(f.self, d.total)}</span>
              </div>
              <ShareBar value={f.self} max={maxSelf} tone="amber" className="mt-1" />
            </li>
          ))}
        </ul>
      </div>
      <ButtonLink to={`/profiling?${link.toString()}`} size="xs" icon={<Flame />}>
        Open in Profiler
      </ButtonLink>
    </div>
  );
}
