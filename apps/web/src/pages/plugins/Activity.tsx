import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Activity, ChevronDown, ChevronRight, ScrollText } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatDateTime, formatMs, formatNumber, formatTime, pluralize } from '../../lib/format';
import { toast } from '../../lib/toast';
import { pluginsApi } from './api';
import type { PluginDetail, PluginLog } from './types';

// ---------------------------------------------------------------- logs

type Level = 'debug' | 'info' | 'warn' | 'error';
const LEVEL_TONE = { debug: 'slate', info: 'sky', warn: 'amber', error: 'rose' } as const;
const PAGE = 100;

export function LogsTab({ p }: { p: PluginDetail }) {
  const [level, setLevel] = useState<Level>('debug');
  const [older, setOlder] = useState<PluginLog[]>([]);
  const [done, setDone] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const q = useQuery({
    queryKey: ['plugin', p.id, 'logs', level],
    queryFn: () => pluginsApi.logs(p.id, { level, limit: PAGE }),
    refetchInterval: 10_000,
    placeholderData: keepPreviousData,
  });
  const latest = q.data?.logs ?? [];
  const seen = new Set(latest.map((l) => l.id));
  const rows = [...latest, ...older.filter((l) => !seen.has(l.id))];
  const changeLevel = (l: Level) => {
    setLevel(l);
    setOlder([]);
    setDone(false);
  };
  const loadMore = async () => {
    const last = rows[rows.length - 1];
    if (!last) return;
    setLoadingMore(true);
    try {
      const res = await pluginsApi.logs(p.id, { level, before: last.id, limit: PAGE });
      setOlder((o) => [...o, ...res.logs]);
      if (res.logs.length < PAGE) setDone(true);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };
  return (
    <SectionCard
      title="Logs"
      icon={<ScrollText />}
      description="What the plugin wrote with ctx.log and console, plus sandbox starts, crashes and timeouts. Kept for 7 days."
      actions={
        <SegmentedControl
          size="sm"
          value={level}
          onChange={changeLevel}
          options={[
            { value: 'debug', label: 'All' },
            { value: 'info', label: 'Info+' },
            { value: 'warn', label: 'Warnings+' },
            { value: 'error', label: 'Errors' },
          ]}
        />
      }
      bodyClassName="p-0"
    >
      {q.isLoading ? (
        <LoadingState label="Loading logs…" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !rows.length ? (
        <EmptyState compact icon={<ScrollText />} title="No log lines" description={level === 'debug' ? 'The plugin has not logged anything yet.' : 'Nothing at this level. Try All.'} />
      ) : (
        <>
          <ul className="divide-y divide-zinc-800/70 font-mono text-xs" data-testid="plugin-logs">
            {rows.map((l) => (
              <LogLine key={l.id} log={l} />
            ))}
          </ul>
          {!done && rows.length >= PAGE && (
            <div className="border-t border-zinc-800/70 p-2 text-center">
              <Button size="sm" variant="ghost" loading={loadingMore} onClick={() => void loadMore()}>
                Load older
              </Button>
            </div>
          )}
        </>
      )}
    </SectionCard>
  );
}

function LogLine({ log }: { log: PluginLog }) {
  const [open, setOpen] = useState(false);
  const attrs = log.attrs && Object.keys(log.attrs).length ? log.attrs : null;
  const tone = LEVEL_TONE[log.level as Level] ?? 'neutral';
  return (
    <li className={clsx('px-4 py-1.5', log.level === 'error' && 'bg-rose-500/[0.04]')}>
      <div className="flex items-start gap-3">
        <span className="tabular shrink-0 text-zinc-500" title={formatDateTime(log.at)}>
          {formatTime(log.at)}
        </span>
        <Badge tone={tone} className="w-12 justify-center uppercase">
          {log.level}
        </Badge>
        <button
          type="button"
          disabled={!attrs}
          onClick={() => setOpen((o) => !o)}
          className={clsx('flex min-w-0 flex-1 items-start gap-1 text-left text-zinc-200', attrs ? 'cursor-pointer' : 'cursor-default')}
        >
          {attrs && (open ? <ChevronDown className="mt-0.5 size-3 shrink-0 text-zinc-500" /> : <ChevronRight className="mt-0.5 size-3 shrink-0 text-zinc-500" />)}
          <span className="break-words whitespace-pre-wrap">{log.message}</span>
        </button>
        <span className="hidden shrink-0 text-[11px] text-zinc-600 md:inline" title="Opsvorn instance">
          {log.instance}
        </span>
      </div>
      {open && attrs && <pre className="mt-1.5 ml-[7.5rem] overflow-x-auto rounded-md bg-zinc-950 p-2 text-[11px] text-zinc-400">{JSON.stringify(attrs, null, 2)}</pre>}
    </li>
  );
}

// ---------------------------------------------------------------- usage

const KIND_LABEL: Record<string, string> = { check: 'Check type', notifier: 'Notifier', datasource: 'Data source', action: 'Action', host: 'Host API' };
const WINDOWS = [
  { value: '24', label: '24 hours' },
  { value: '168', label: '7 days' },
  { value: '720', label: '30 days' },
];

export function UsageTab({ p }: { p: PluginDetail }) {
  const [hours, setHours] = useState('24');
  const q = useQuery({
    queryKey: ['plugin', p.id, 'usage', hours],
    queryFn: () => pluginsApi.usage(p.id, Number(hours)),
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
  const data = q.data;
  const calls = data?.byContribution.filter((r) => !r.contribution.startsWith('host:')) ?? [];
  const total = calls.reduce((n, r) => n + r.calls, 0);
  const errors = calls.reduce((n, r) => n + r.errors, 0);
  const avg = total ? calls.reduce((n, r) => n + r.avgMs * r.calls, 0) / total : 0;
  const points = (pick: (s: NonNullable<typeof data>['series'][number]) => number) => (data?.series ?? []).map((s) => [Date.parse(s.hour), pick(s)] as [number, number]);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-zinc-500">Calls into the sandbox per hour: check runs, notifications, queries and actions.</p>
        <SegmentedControl size="sm" value={hours} onChange={setHours} options={WINDOWS} />
      </div>
      {q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Calls" value={formatNumber(total)} icon={<Activity />} />
            <Stat label="Failed" value={formatNumber(errors)} tone={errors ? 'rose' : 'neutral'} sub={total ? `${((errors / total) * 100).toFixed(1)}%` : undefined} />
            <Stat label="Average time" value={total ? formatMs(avg) : '—'} />
            <Stat label="Sandbox restarts" value={formatNumber(p.sandbox?.restarts ?? 0)} sub={p.sandbox?.crashes ? pluralize(p.sandbox.crashes, 'crash', 'crashes') : undefined} tone={p.sandbox?.crashes ? 'amber' : 'neutral'} />
          </div>
          <div className="grid gap-4 xl:grid-cols-2">
            <SectionCard title="Calls per hour">
              <TimeseriesChart
                type="bars"
                stacked
                height={220}
                loading={q.isLoading}
                series={[
                  { key: 'ok', label: 'Succeeded', points: points((s) => s.calls - s.errors), color: '#34d399' },
                  { key: 'errors', label: 'Failed', points: points((s) => s.errors), color: '#fb7185' },
                ]}
              />
            </SectionCard>
            <SectionCard title="Average time per call">
              <TimeseriesChart height={220} loading={q.isLoading} format={(v) => formatMs(v)} series={[{ key: 'avg', label: 'Average', points: points((s) => s.avgMs) }]} />
            </SectionCard>
          </div>
          <SectionCard title="By contribution" bodyClassName="p-0">
            {!data?.byContribution.length ? (
              <EmptyState compact icon={<Activity />} title="No calls yet" description="Usage appears once monitors, channels, dashboards or workflows use the plugin." />
            ) : (
              <Table>
                <THead>
                  <TH>Contribution</TH>
                  <TH>Kind</TH>
                  <TH className="text-right">Calls</TH>
                  <TH className="text-right">Failed</TH>
                  <TH className="text-right">Average</TH>
                </THead>
                <tbody>
                  {data.byContribution.map((r) => {
                    const [kind = '', ...rest] = r.contribution.split(':');
                    const host = kind === 'host';
                    return (
                      <TR key={r.contribution}>
                        <TD className="font-mono text-xs text-zinc-200">{rest.join(':') || r.contribution}</TD>
                        <TD className="text-zinc-400">{KIND_LABEL[kind] ?? kind}</TD>
                        <TD className="tabular text-right">{formatNumber(r.calls)}</TD>
                        <TD className={clsx('tabular text-right', r.errors > 0 && 'text-rose-300')}>{host ? '—' : formatNumber(r.errors)}</TD>
                        <TD className="tabular text-right text-zinc-400">{host ? '—' : formatMs(r.avgMs)}</TD>
                      </TR>
                    );
                  })}
                </tbody>
              </Table>
            )}
          </SectionCard>
        </>
      )}
    </div>
  );
}
