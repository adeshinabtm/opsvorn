import { clsx } from 'clsx';
import { ArrowUpRight, FileText } from 'lucide-react';
import { Fragment, useState } from 'react';
import { EmptyState, LoadingState, Table, TD, TH, THead, TR } from '../../../components/data';
import { ButtonLink } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { useTraceLogs, type LogEntry } from '../api';
import { ServiceChip, formatPreciseTime } from '../util';
import { AttributeTree } from './AttributeTree';
import type { TraceModel } from './model';

const LEVEL_CLASS: Array<[RegExp, string, string]> = [
  [/^(emerg|alert|crit|fatal|err)/i, 'bg-rose-400', 'text-rose-300'],
  [/^warn/i, 'bg-amber-400', 'text-amber-300'],
  [/^(info|notice)/i, 'bg-sky-400', 'text-sky-300'],
];

function Level({ status }: { status: string }) {
  const m = LEVEL_CLASS.find(([re]) => re.test(status));
  return (
    <span className={clsx('inline-flex items-center gap-1.5 text-[11px] font-medium uppercase', m?.[2] ?? 'text-zinc-400')}>
      <span className={clsx('size-1.5 rounded-full', m?.[1] ?? 'bg-zinc-500')} />
      {status || 'log'}
    </span>
  );
}

/** Logs correlated with the trace (by trace_id), from the logs search API. */
export function TraceLogs({ traceId, from, to, model, onSelectSpan, href }: { traceId: string; from: number; to: number; model: TraceModel; onSelectSpan: (spanId: string) => void; href: string }) {
  const q = useTraceLogs(traceId, { from, to });
  const [open, setOpen] = useState<string | null>(null);
  const action = (
    <ButtonLink to={href} size="sm" icon={<ArrowUpRight />}>
      Open in Logs
    </ButtonLink>
  );
  if (q.isLoading) return <LoadingState label="Loading logs…" />;
  if (q.error || !q.data)
    return (
      <EmptyState
        icon={<FileText />}
        title="Logs are not available"
        description={`Logs for this trace could not be loaded${q.error ? ` (${errorMessage(q.error)})` : ''}. Log search may not be enabled on this server yet.`}
        action={action}
      />
    );
  const logs: LogEntry[] = q.data.logs;
  if (!logs.length)
    return (
      <EmptyState
        icon={<FileText />}
        title="No logs for this trace"
        description="Include trace_id and span_id in your log records (OpenTelemetry logging bridges do this automatically) to see them next to their traces."
        action={action}
      />
    );
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/30">
      <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2 text-xs text-zinc-500">
        <span>
          {logs.length}
          {q.data.nextCursor ? '+' : ''} log{logs.length === 1 ? '' : 's'} with trace_id {traceId.slice(0, 12)}…
        </span>
        {action}
      </div>
      <Table>
        <THead>
          <TH className="w-44">Time</TH>
          <TH className="w-24">Level</TH>
          <TH className="w-40">Service</TH>
          <TH>Message</TH>
          <TH className="w-48">Span</TH>
        </THead>
        <tbody>
          {logs.map((l) => {
            const idx = l.spanId ? model.index.get(l.spanId.toLowerCase()) : undefined;
            const span = idx !== undefined ? model.spans[idx] : undefined;
            const isOpen = open === l.id;
            return (
              <Fragment key={l.id}>
                <TR onClick={() => setOpen(isOpen ? null : l.id)} selected={isOpen}>
                  <TD className="tabular text-xs whitespace-nowrap text-zinc-400">{formatPreciseTime(Date.parse(l.timestamp))}</TD>
                  <TD>
                    <Level status={l.status} />
                  </TD>
                  <TD className="max-w-40 text-xs">
                    <ServiceChip service={l.service} />
                  </TD>
                  <TD className="max-w-0 truncate font-mono text-xs text-zinc-200" title={l.message}>
                    {l.message}
                  </TD>
                  <TD className="max-w-48 text-xs">
                    {span ? (
                      <button
                        type="button"
                        className="max-w-full cursor-pointer truncate text-left text-accent-300 hover:underline"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectSpan(span.spanId);
                        }}
                      >
                        {span.resource}
                      </button>
                    ) : (
                      <span className="font-mono text-zinc-600">{l.spanId ?? '—'}</span>
                    )}
                  </TD>
                </TR>
                {isOpen && (
                  <tr className="border-b border-zinc-800/60 bg-zinc-950/50">
                    <td colSpan={5} className="space-y-3 px-4 py-3">
                      <pre className="font-mono text-xs break-all whitespace-pre-wrap text-zinc-200">{l.message}</pre>
                      <div className="flex flex-wrap gap-1.5 text-[11px] text-zinc-400">
                        {[l.host && `host:${l.host}`, l.source && `source:${l.source}`, l.env && `env:${l.env}`, ...(l.tags ?? [])].filter(Boolean).map((t) => (
                          <span key={String(t)} className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono">
                            {t}
                          </span>
                        ))}
                      </div>
                      {Object.keys(l.attributes ?? {}).length > 0 && <AttributeTree attrs={l.attributes} searchable={false} />}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </Table>
    </div>
  );
}
