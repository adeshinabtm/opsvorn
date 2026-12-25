import { clsx } from 'clsx';
import { useNavigate } from 'react-router';
import type { ApmSpan } from '@shared/apm';
import { Table, TD, TH, THead, TR } from '../../components/data';
import { DurationBar, formatDur, formatPreciseTime, HttpStatus, serviceColor, ServiceChip, SpanStatusDot, tracePath } from './util';

/** Span rows (search results, slow/error samples); clicking a row opens the trace at that span. */
export function SpanTable({
  spans,
  showService = true,
  compact = false,
  className,
  empty,
}: {
  spans: ApmSpan[];
  showService?: boolean;
  compact?: boolean;
  className?: string;
  empty?: React.ReactNode;
}) {
  const navigate = useNavigate();
  const max = Math.max(0, ...spans.map((s) => s.durationMs));
  if (!spans.length && empty) return <>{empty}</>;
  return (
    <Table className={className}>
      <THead>
        <TH>Date</TH>
        {showService && <TH>Service</TH>}
        <TH>Resource</TH>
        <TH className="w-56">Duration</TH>
        {!compact && <TH priority={3}>HTTP</TH>}
        <TH>Status</TH>
      </THead>
      <tbody>
        {spans.map((s) => (
          <TR key={`${s.traceId}:${s.spanId}`} onClick={() => navigate(tracePath(s.traceId, s.spanId))}>
            <TD className={clsx('tabular text-xs whitespace-nowrap text-zinc-400', compact && 'py-2')}>{formatPreciseTime(s.start)}</TD>
            {showService && (
              <TD className={clsx('max-w-48 text-zinc-200', compact && 'py-2')}>
                <ServiceChip service={s.service} />
              </TD>
            )}
            <TD className={clsx('max-w-[28rem]', compact && 'py-2')}>
              <div className="truncate text-zinc-100" title={s.resource}>
                {s.resource}
              </div>
              {!compact && s.name !== s.resource && <div className="truncate text-[11px] text-zinc-500">{s.name}</div>}
            </TD>
            <TD className={clsx(compact && 'py-2')}>
              <DurationBar value={s.durationMs} max={max} color={s.status === 'error' ? '#fb7185' : serviceColor(s.service)} label={formatDur(s.durationMs)} />
            </TD>
            {!compact && (
              <TD priority={3}>
                <HttpStatus code={s.httpStatus} />
              </TD>
            )}
            <TD className={clsx(compact && 'py-2')}>
              <SpanStatusDot status={s.status} />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}
