import { clsx } from 'clsx';
import { CalendarClock, CircleCheck, FlaskConical, Megaphone, RotateCcw, Send, Wrench, X, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import type { DeliveryStatus, StatusEventKind } from '@shared/statuspages';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../../components/data';
import { Select } from '../../../components/form';
import { Badge, Button } from '../../../components/ui';
import { formatNumber, pluralize } from '../../../lib/format';
import { useAction } from '../../../lib/hooks';
import { spApi, useDeliveries, useStatusEvents, type AdminPageDetail, type StatusEvent } from '../api';
import { TYPE_META } from './SubscribersTab';

const DELIVERY_META: Record<DeliveryStatus, { label: string; tone: 'neutral' | 'sky' | 'emerald' | 'rose' | 'amber' }> = {
  pending: { label: 'Queued', tone: 'neutral' },
  sending: { label: 'Sending', tone: 'sky' },
  sent: { label: 'Sent', tone: 'emerald' },
  failed: { label: 'Failed', tone: 'rose' },
  skipped: { label: 'Skipped', tone: 'amber' },
};

export const EVENT_META: Record<StatusEventKind, { label: string; icon: LucideIcon; tone: string }> = {
  'incident.created': { label: 'Incident opened', icon: Megaphone, tone: 'text-rose-300' },
  'incident.updated': { label: 'Incident update', icon: Megaphone, tone: 'text-amber-300' },
  'incident.resolved': { label: 'Incident resolved', icon: CircleCheck, tone: 'text-emerald-300' },
  'maintenance.scheduled': { label: 'Maintenance scheduled', icon: CalendarClock, tone: 'text-sky-300' },
  'maintenance.reminder': { label: 'Maintenance reminder', icon: CalendarClock, tone: 'text-sky-300' },
  'maintenance.started': { label: 'Maintenance started', icon: Wrench, tone: 'text-sky-300' },
  'maintenance.completed': { label: 'Maintenance completed', icon: CircleCheck, tone: 'text-emerald-300' },
  test: { label: 'Test', icon: FlaskConical, tone: 'text-zinc-400' },
};

function DeliveredBar({ e }: { e: StatusEvent }) {
  const { sent, failed, skipped, pending } = e.delivered;
  const total = sent + failed + skipped + pending;
  if (!total) return <span className="text-[11px] text-zinc-600">No recipients</span>;
  const seg = (n: number, cls: string) => (n ? <span className={cls} style={{ width: `${(n / total) * 100}%` }} /> : null);
  return (
    <div className="flex items-center gap-2">
      <div className="flex h-1.5 w-20 overflow-hidden rounded-full bg-zinc-800">
        {seg(sent, 'bg-emerald-500')}
        {seg(failed, 'bg-rose-500')}
        {seg(skipped, 'bg-amber-500')}
        {seg(pending, 'bg-zinc-500')}
      </div>
      <span className="tabular text-[11px] text-zinc-500">
        {sent}/{total} sent
        {failed ? <span className="text-rose-300"> · {failed} failed</span> : null}
        {skipped ? <span className="text-amber-300"> · {skipped} skipped</span> : null}
      </span>
    </div>
  );
}

function Events({ page, selected, onSelect }: { page: AdminPageDetail; selected: string | null; onSelect: (e: StatusEvent | null) => void }) {
  const events = useStatusEvents(page.id);
  return (
    <SectionCard title="Notifications" icon={<Send />} description="Each incident update and maintenance notice, and who got it" bodyClassName="">
      {events.isLoading ? (
        <LoadingState className="py-8" />
      ) : events.error ? (
        <ErrorState error={events.error} onRetry={() => events.refetch()} />
      ) : !events.data?.length ? (
        <EmptyState compact icon={<Send />} title="Nothing sent yet" description="Incident updates and maintenance notices posted on this page show up here." />
      ) : (
        <ul className="max-h-[560px] divide-y divide-zinc-800/70 overflow-y-auto">
          {events.data.map((e) => {
            const meta = EVENT_META[e.kind];
            const Icon = meta.icon;
            const on = selected === e.id;
            return (
              <li key={e.id}>
                <button
                  type="button"
                  onClick={() => onSelect(on ? null : e)}
                  aria-pressed={on}
                  className={clsx('focus-ring flex w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors', on ? 'bg-accent-500/10' : 'hover:bg-zinc-800/30')}
                >
                  <div className="flex items-center gap-2">
                    <Icon className={clsx('size-3.5 shrink-0', meta.tone)} />
                    <span className="text-[11px] font-medium text-zinc-400">{meta.label}</span>
                    <span className="flex-1" />
                    <span className="text-[11px] text-zinc-500">
                      <RelativeTime value={e.createdAt} />
                    </span>
                  </div>
                  <span className="line-clamp-2 text-[13px] text-zinc-100">{e.title}</span>
                  <DeliveredBar e={e} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}

export function DeliveryLog({ page, isAdmin }: { page: AdminPageDetail; isAdmin: boolean }) {
  const [status, setStatus] = useState('');
  const [event, setEvent] = useState<StatusEvent | null>(null);
  const deliveries = useDeliveries(page.id, { status: status || undefined, event: event?.id, limit: 100 });
  const retry = useAction((id: number) => spApi.retryDelivery(page.id, id), { invalidate: ['sp-deliveries', 'sp-events', 'sp-subscribers'], success: 'Queued for another try' });
  const week = deliveries.data?.last7Days;
  return (
    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[360px_minmax(0,1fr)]">
      <Events page={page} selected={event?.id ?? null} onSelect={setEvent} />
      <SectionCard
        title="Delivery log"
        description={
          week ? (
            <span className="tabular">
              Last 7 days: {formatNumber(week.sent)} sent · <span className={week.failed ? 'text-rose-300' : undefined}>{formatNumber(week.failed)} failed</span> ·{' '}
              {formatNumber(week.skipped)} skipped{week.pending ? ` · ${formatNumber(week.pending)} queued` : ''}
            </span>
          ) : undefined
        }
        bodyClassName=""
        actions={
          <Select
            inputSize="sm"
            className="w-36"
            aria-label="Delivery status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            placeholder="Any status"
            options={(Object.keys(DELIVERY_META) as DeliveryStatus[]).map((s) => ({ value: s, label: DELIVERY_META[s].label }))}
          />
        }
      >
        {event && (
          <div className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-2 text-xs text-zinc-400">
            <span className="truncate">
              For <span className="text-zinc-200">{event.title}</span>
            </span>
            <button type="button" className="ml-auto inline-flex items-center gap-1 text-zinc-500 hover:text-zinc-300" onClick={() => setEvent(null)}>
              <X className="size-3" /> Show all
            </button>
          </div>
        )}
        {deliveries.isLoading ? (
          <LoadingState className="py-8" />
        ) : deliveries.error ? (
          <ErrorState error={deliveries.error} onRetry={() => deliveries.refetch()} />
        ) : !deliveries.data?.deliveries.length ? (
          <EmptyState compact icon={<Send />} title="No deliveries" description={status || event ? 'Nothing matches these filters.' : 'Messages to subscribers are logged here.'} />
        ) : (
          // Fixed layout so long addresses, subjects and errors truncate or wrap instead of widening the card.
          <Table className="[&_table]:min-w-[640px] [&_table]:table-fixed">
            <THead>
              <TH className="w-24">When</TH>
              <TH>Recipient</TH>
              <TH>Message</TH>
              <TH className="w-[236px]">Status</TH>
            </THead>
            <tbody>
              {deliveries.data.deliveries.map((d) => {
                const meta = DELIVERY_META[d.status];
                const Icon = TYPE_META[d.channel].icon;
                const retrying = d.status === 'pending' && d.attempts > 0 && d.nextAttemptAt;
                return (
                  <TR key={d.id}>
                    <TD className="text-xs whitespace-nowrap text-zinc-500">
                      <RelativeTime value={d.sentAt ?? d.createdAt} />
                    </TD>
                    <TD>
                      <div className="flex items-center gap-1.5">
                        <Icon className="size-3.5 shrink-0 text-zinc-500" aria-label={TYPE_META[d.channel].label} />
                        <span className="truncate text-xs text-zinc-200" title={d.target}>
                          {d.target}
                        </span>
                      </div>
                    </TD>
                    <TD>
                      <div className="truncate text-xs text-zinc-300" title={d.subject}>
                        {d.subject || '—'}
                      </div>
                      <div className="text-[11px] text-zinc-500">{d.kind === 'confirm' ? 'Confirmation' : d.eventKind ? EVENT_META[d.eventKind].label : d.kind === 'test' ? 'Test' : 'Update'}</div>
                    </TD>
                    <TD>
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                        {d.attempts > 1 && <span className="text-[11px] text-zinc-500">{pluralize(d.attempts, 'attempt')}</span>}
                        {d.responseCode ? <span className="font-mono text-[11px] text-zinc-500">HTTP {d.responseCode}</span> : null}
                        {isAdmin && d.status === 'failed' && (
                          <Button
                            size="xs"
                            variant="ghost"
                            className="-my-1 ml-auto"
                            icon={<RotateCcw />}
                            loading={retry.isPending && retry.variables === d.id}
                            onClick={() => retry.mutate(d.id)}
                          >
                            Retry
                          </Button>
                        )}
                      </div>
                      {d.error && (
                        <div className={clsx('mt-0.5 line-clamp-2 text-[11px] break-words', d.status === 'skipped' ? 'text-amber-300/90' : 'text-rose-300')} title={d.error}>
                          {d.error}
                        </div>
                      )}
                      {retrying && (
                        <div className="mt-0.5 text-[11px] text-zinc-500">
                          Retrying <RelativeTime value={d.nextAttemptAt} />
                        </div>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        )}
      </SectionCard>
    </div>
  );
}
