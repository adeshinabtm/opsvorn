import { clsx } from 'clsx';
import { CheckCircle2, Send, XCircle } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatMs, relativeTime } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { Channel } from '../../lib/types';
import { ChannelIcon } from './ChannelIcon';
import { notifyApi, useDeliveries, type CatalogChannel, type ChannelHealth, type Delivery, type HealthStatus } from './notifyApi';

export const STATUS_META: Record<HealthStatus, { label: string; tone: 'emerald' | 'amber' | 'rose' | 'slate'; dot: string }> = {
  healthy: { label: 'Healthy', tone: 'emerald', dot: 'bg-emerald-400' },
  degraded: { label: 'Degraded', tone: 'amber', dot: 'bg-amber-400' },
  failing: { label: 'Failing', tone: 'rose', dot: 'bg-rose-400' },
  idle: { label: 'Idle', tone: 'slate', dot: 'bg-zinc-500' },
};

const SOURCES: Record<string, { label: string; tone: 'accent' | 'sky' | 'violet' | 'neutral' }> = {
  escalation: { label: 'Page', tone: 'accent' },
  notice: { label: 'Notice', tone: 'sky' },
  test: { label: 'Test', tone: 'violet' },
};

/** Rounds down, so 99.96% with failures never shows as 100%. */
export const formatRate = (r: number | null) => (r === null ? '—' : `${Math.floor(r * 1000 + 1e-6) / 10}%`);

/** Sends a test through a saved channel (secrets stay on the server) and records it in the log. */
export function useChannelTest(channel: Channel) {
  return useAction(() => notifyApi.test({ type: channel.type, config: channel.config, channelId: channel.id }), {
    silent: true,
    invalidate: [
      ['notify', 'health'],
      ['notify', 'deliveries'],
    ],
    onSuccess: (r) =>
      r.ok ? toast.success(`Test delivered to ${channel.name}${r.latencyMs !== undefined ? ` in ${formatMs(r.latencyMs)}` : ''}`) : toast.error(`Test failed: ${r.error ?? 'unknown error'}`),
    onError: (err) => toast.error(`Test failed: ${err instanceof Error ? err.message : String(err)}`),
  });
}

function Stat({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
      <p className="text-[10.5px] font-medium tracking-wide text-zinc-500 uppercase">{label}</p>
      <p className={clsx('tabular mt-0.5 text-[15px] font-semibold text-zinc-100', tone)}>{value}</p>
      {sub && <p className="tabular truncate text-[11px] text-zinc-500">{sub}</p>}
    </div>
  );
}

function Row({ d }: { d: Delivery }) {
  const source = SOURCES[d.source] ?? { label: d.source, tone: 'neutral' as const };
  return (
    <li className="flex items-start gap-3 px-4 py-2.5">
      {d.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" aria-label="Delivered" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-rose-400" aria-label="Failed" />}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <Badge tone={source.tone}>{source.label}</Badge>
          <span className="truncate text-[13px] text-zinc-200" title={d.title}>
            {d.title || <span className="text-zinc-500">(untitled)</span>}
          </span>
        </div>
        {!d.ok && d.error && <p className="mt-1 line-clamp-2 font-mono text-[11px] break-all text-rose-300/90">{d.error}</p>}
      </div>
      <div className="shrink-0 text-right">
        <p className="text-[11px] text-zinc-400" title={formatDateTime(d.at)}>
          {relativeTime(d.at)}
        </p>
        <p className="tabular text-[11px] text-zinc-600">{d.latencyMs !== null ? formatMs(d.latencyMs) : '—'}</p>
      </div>
    </li>
  );
}

/** A channel's recent deliveries and health, newest first. */
export function DeliveryLog({ channel, entry, health, onClose }: { channel: Channel; entry?: CatalogChannel; health?: ChannelHealth; onClose: () => void }) {
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState(100);
  const isAdmin = useCan('admin');
  const log = useDeliveries(channel.id, failed, limit);
  const test = useChannelTest(channel);
  const rows = log.data ?? [];
  const status = health ? STATUS_META[health.status] : undefined;

  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          <ChannelIcon type={channel.type} label={entry?.label} category={entry?.category} size="sm" />
          {channel.name}
          {status && <Badge tone={status.tone}>{status.label}</Badge>}
        </span>
      }
      description={`${entry?.label ?? channel.type} · delivery log`}
      footer={
        isAdmin ? (
          <Button variant="secondary" icon={<Send />} loading={test.isPending} onClick={() => test.mutate()}>
            Send test
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        {health && (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat
                label="24h success"
                value={formatRate(health.last24h.successRate)}
                sub={`${health.last24h.sent} delivered · ${health.last24h.failed} failed`}
                tone={health.last24h.successRate !== null && health.last24h.successRate < 0.9 ? 'text-rose-300' : undefined}
              />
              <Stat label="7d success" value={formatRate(health.last7d.successRate)} sub={`${health.last7d.sent} delivered · ${health.last7d.failed} failed`} />
              <Stat label="Avg latency" value={health.avgLatencyMs !== null ? formatMs(health.avgLatencyMs) : '—'} sub="last 7 days" />
              <Stat
                label="Failure streak"
                value={health.consecutiveFailures}
                tone={health.consecutiveFailures ? 'text-rose-300' : undefined}
                sub={health.lastSuccessAt ? `last success ${relativeTime(health.lastSuccessAt)}` : 'no successes yet'}
              />
            </div>
            {health.lastError && health.consecutiveFailures > 0 && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2">
                <p className="text-[11px] font-medium text-rose-200">Last error{health.lastFailureAt && ` · ${relativeTime(health.lastFailureAt)}`}</p>
                <p className="mt-0.5 font-mono text-[11px] break-all text-rose-200/90">{health.lastError}</p>
              </div>
            )}
          </>
        )}
        <div className="flex items-center gap-3">
          <SegmentedControl
            size="sm"
            value={failed ? 'failed' : 'all'}
            onChange={(v) => {
              setFailed(v === 'failed');
              setLimit(100);
            }}
            options={[
              { value: 'all', label: 'All' },
              { value: 'failed', label: 'Failed' },
            ]}
          />
          <span className="text-[11px] text-zinc-500">Pages, notices and tests sent through this channel. Refreshes every 30 seconds.</span>
        </div>
        {log.isLoading ? (
          <LoadingState />
        ) : log.error ? (
          <ErrorState error={log.error} onRetry={() => void log.refetch()} />
        ) : !rows.length ? (
          <EmptyState
            compact
            icon={failed ? <CheckCircle2 /> : <Send />}
            title={failed ? 'No failed deliveries' : 'Nothing sent yet'}
            description={failed ? 'Every recent delivery succeeded.' : 'Deliveries show up here once alerts, notices or tests go out through this channel.'}
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-zinc-800">
            <ul className="divide-y divide-zinc-800/70">
              {rows.map((d) => (
                <Row key={d.id} d={d} />
              ))}
            </ul>
            {rows.length >= limit && limit < 500 && (
              <div className="border-t border-zinc-800 p-2 text-center">
                <Button size="sm" variant="ghost" loading={log.isFetching} onClick={() => setLimit((l) => Math.min(l + 100, 500))}>
                  Load more
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </Drawer>
  );
}
