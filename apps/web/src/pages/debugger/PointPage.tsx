import clsx from 'clsx';
import { BellPlus, Bug, ChartLine, ChevronRight, Clock, Copy, MoreHorizontal, Pencil, ScanLine, ScrollText, Square, Trash2, Waypoints } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatTagValue } from '@shared/metrics-query';
import { PROBE_LIFETIMES, type ProbeDetail, type ProbeInstance, type ProbeSnapshot } from '@shared/debugger';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, QueryState, RelativeTime, SectionCard } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Menu } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { MetricChartCard } from '../network/charts';
import { debuggerApi, isActive, SNAPSHOT_MAX, SNAPSHOT_PAGE, useProbe, useSnapshot, useSnapshots } from './api';
import { KIND_LABEL, Place, ProbeStatus, SourceLines, StateBadge, VariableTree } from './common';
import { draftOf, PointEditor, type PointDraft } from './Editor';

const logsHref = (p: ProbeDetail) => {
  const from = Date.parse(p.createdAt) - 60_000;
  return `/logs?${new URLSearchParams({ q: `source:debugger @probe.id:${p.id}`, from: String(from), to: String(Date.now()) })}`;
};

export default function PointPage() {
  const { id = '' } = useParams();
  const query = useProbe(id);
  const p = query.data;
  useDocumentTitle(p ? `${p.name} · Live debugger` : 'Live debugger');
  if (!p) return query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : <LoadingState />;
  return <Point probe={p} />;
}

function Point({ probe: p }: { probe: ProbeDetail }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [draft, setDraft] = useState<PointDraft | null>(null);
  const active = isActive(p);
  const named = p.name !== `${p.file}:${p.line}`;

  const refresh = { invalidate: [['debugger']] };
  const stop = useAction(() => debuggerApi.update(p.id, { enabled: false }), { ...refresh, success: 'Stopped. Running processes remove it within seconds.' });
  const run = useAction((minutes: number) => debuggerApi.update(p.id, { enabled: true, minutes }), { ...refresh, success: active ? 'It runs longer now' : 'Running again' });
  const remove = useAction(() => debuggerApi.remove(p.id), { ...refresh, success: `${KIND_LABEL[p.kind]} deleted`, onSuccess: () => void navigate('/debugger') });
  const placed = p.instances.find((i) => i.line && (i.state === 'installed' || i.state === 'sampled'));

  return (
    <>
      <PageHeader
        back={{ to: '/debugger', label: 'Live debugger' }}
        icon={p.kind === 'log' ? <Bug /> : <ScanLine />}
        title={named ? p.name : <Place file={p.file} line={p.line} className="text-lg" />}
        meta={
          <>
            <ProbeStatus probe={p} />
            <span>
              {p.service} · {p.env ?? 'all environments'}
            </span>
            {active ? (
              <span>
                ends <RelativeTime value={p.expiresAt} />
              </span>
            ) : (
              <span>
                ended <RelativeTime value={p.expired && p.enabled ? p.expiresAt : p.updatedAt} />
              </span>
            )}
          </>
        }
        actions={
          <>
            {p.kind === 'log' && (
              <ButtonLink to={logsHref(p)} icon={<ScrollText />}>
                Open in logs
              </ButtonLink>
            )}
            {canEdit && active && (
              <Button icon={<Square />} loading={stop.isPending} onClick={() => stop.mutate()}>
                Stop
              </Button>
            )}
            {canEdit && (
              <Menu
                trigger={({ toggle }) => (
                  <Button icon={<Clock />} onClick={toggle} loading={run.isPending}>
                    {active ? 'Run longer' : 'Run again'}
                  </Button>
                )}
                items={PROBE_LIFETIMES.map((l) => ({ label: `For ${l.label} from now`, onClick: () => run.mutate(l.minutes) }))}
              />
            )}
            {canEdit && (
              <Menu
                trigger={({ toggle }) => (
                  <IconButton label="More" onClick={toggle}>
                    <MoreHorizontal />
                  </IconButton>
                )}
                items={[
                  { label: 'Edit', icon: <Pencil />, onClick: () => setDraft(draftOf(p)) },
                  { label: 'Duplicate', icon: <Copy />, onClick: () => setDraft(draftOf(p, true)) },
                  'divider',
                  {
                    label: 'Delete',
                    icon: <Trash2 />,
                    danger: true,
                    onClick: async () => {
                      const ok = await confirmDialog({
                        title: `Delete this ${KIND_LABEL[p.kind].toLowerCase()}?`,
                        message: p.kind === 'log' ? 'Its records are deleted too. The log lines it wrote stay in your logs.' : 'The metric it recorded stays.',
                        confirmLabel: 'Delete',
                        danger: true,
                      });
                      if (ok) remove.mutate();
                    },
                  },
                ]}
              />
            )}
          </>
        }
      />

      {active && p.problem && (
        <div role="status" className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/5 px-4 py-3 text-[13px] text-rose-200">
          {p.problem}
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex min-w-0 flex-col gap-4">
          {p.kind === 'log' ? <Records probe={p} /> : <Measured probe={p} />}
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard title="Where" bodyClassName="p-0">
            <div className="border-b border-zinc-800/70 px-4 py-2.5">
              <Place file={placed?.file ?? p.file} line={placed?.line ?? p.line} />
              {placed && placed.line !== p.line && <p className="mt-1 text-xs text-zinc-500">Line {p.line} has no code to stop at, so the next one is watched.</p>}
            </div>
            {p.source?.length ? (
              <SourceLines lines={p.source} at={placed?.line ?? p.line} />
            ) : (
              <p className="px-4 py-3 text-xs text-zinc-500">The code around the line shows here once a process watches it.</p>
            )}
          </SectionCard>
          <SectionCard title="What it records">
            <DescriptionList
              items={[
                p.kind === 'log' && ['Message', <code className="font-mono text-xs text-zinc-200">{p.message}</code>],
                p.metric && ['Metric', <code className="font-mono text-xs text-zinc-200">{p.metric.name}</code>],
                p.metric && ['Value', p.metric.value ? <code className="font-mono text-xs text-zinc-200">{p.metric.value}</code> : 'Each run counts as 1'],
                ['Only when', p.condition ? <code className="font-mono text-xs text-zinc-200">{p.condition}</code> : 'Every time the line runs'],
                p.kind === 'log' && ['Variables', p.capture ? 'Once a second' : 'Not recorded'],
                ['Runs seen', formatNumber(p.hits)],
                ['Added by', p.createdBy?.name ?? 'Someone who has left'],
                ['Added', formatDateTime(p.createdAt)],
              ]}
            />
          </SectionCard>
          <Processes list={p.instances} active={active} />
        </div>
      </div>
      {draft && <PointEditor initial={draft} onClose={() => setDraft(null)} />}
    </>
  );
}

function Processes({ list, active }: { list: ProbeInstance[]; active: boolean }) {
  return (
    <SectionCard title="Processes" bodyClassName="p-0">
      {list.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {list.map((i) => (
            <li key={i.instance} className={clsx('flex flex-col gap-1 px-4 py-2.5 text-xs', !i.alive && 'opacity-60')}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-zinc-200 wrap-anywhere">{i.host ?? i.instance}</span>
                {i.alive ? active && <StateBadge state={i.state} /> : <Badge tone="slate">Gone</Badge>}
              </div>
              <div className="text-zinc-500">
                {[i.version, i.env, i.language === 'nodejs' ? 'Node.js' : i.language === 'python' ? 'Python' : i.language, pluralize(i.hits, 'run')].filter(Boolean).join(' · ')}
                {i.dropped > 0 && `, ${formatNumber(i.dropped)} not recorded`}
              </div>
              {i.message && i.state !== 'installed' && <div className="text-zinc-400">{i.message}</div>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-3 text-xs text-zinc-500">
          No process has asked for this point yet. They ask every few seconds when the{' '}
          <Link to="/debugger/setup" className="text-accent-300 hover:underline">
            debugger is on
          </Link>
          .
        </p>
      )}
    </SectionCard>
  );
}

function Records({ probe: p }: { probe: ProbeDetail }) {
  const [limit, setLimit] = useState(SNAPSHOT_PAGE);
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), 250);
  const active = isActive(p);
  const query = useSnapshots(p.id, limit, q, active);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <SectionCard
      title="Records"
      description={active ? 'New ones show up by themselves.' : undefined}
      actions={<SearchInput value={text} onChange={setText} placeholder="Search messages" className="w-52" />}
      bodyClassName="p-0"
    >
      <QueryState query={query}>
        {(list) =>
          list.length ? (
            <>
              <ul className="divide-y divide-zinc-800/60">
                {list.map((s) => (
                  <RecordRow key={s.id} probe={p} s={s} open={open === s.id} onToggle={() => setOpen(open === s.id ? null : s.id)} />
                ))}
              </ul>
              {list.length === limit && (
                <div className="flex justify-center border-t border-zinc-800/60 p-3">
                  {limit < SNAPSHOT_MAX ? (
                    <Button size="sm" loading={query.isFetching && query.isPlaceholderData} onClick={() => setLimit(Math.min(SNAPSHOT_MAX, limit * 2))}>
                      Show more
                    </Button>
                  ) : (
                    <Link to={logsHref(p)} className="text-xs text-accent-300 hover:underline">
                      See all of them in your logs
                    </Link>
                  )}
                </div>
              )}
            </>
          ) : q ? (
            <EmptyState compact title="No record matches" description="Only the messages of the newest records are searched." />
          ) : (
            <EmptyState
              compact
              icon={<Bug />}
              title={active ? 'Waiting for the line to run' : 'Nothing was recorded'}
              description={
                active
                  ? p.condition
                    ? 'A record appears as soon as the line runs and the condition is true.'
                    : 'A record appears as soon as the line runs.'
                  : 'The line didn’t run while the point was active, or its condition was never true.'
              }
            />
          )
        }
      </QueryState>
    </SectionCard>
  );
}

function RecordRow({ probe, s, open, onToggle }: { probe: ProbeDetail; s: ProbeSnapshot; open: boolean; onToggle: () => void }) {
  return (
    <li>
      <button type="button" aria-expanded={open} onClick={onToggle} className="flex w-full cursor-pointer items-start gap-2 px-3 py-2.5 text-left hover:bg-zinc-800/25">
        <ChevronRight className={clsx('mt-0.5 size-4 shrink-0 text-zinc-500 transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] text-zinc-100 wrap-anywhere">{s.message || 'No message'}</span>
          {!open && s.preview.length > 0 && (
            <span className="mt-0.5 line-clamp-1 font-mono text-[11px] text-zinc-500">
              {s.preview.map(([k, v]) => `${k}: ${v}`).join(' · ')}
              {s.variables > s.preview.length && ` · ${s.variables - s.preview.length} more`}
            </span>
          )}
        </span>
        <span className="shrink-0 text-right text-[11px] text-zinc-500">
          <RelativeTime value={s.at} />
          <span className="block max-w-32 truncate font-mono">{s.host}</span>
        </span>
      </button>
      {open && <RecordDetail probe={probe} s={s} />}
    </li>
  );
}

function RecordDetail({ probe, s }: { probe: ProbeDetail; s: ProbeSnapshot }) {
  const query = useSnapshot(probe.id, s.id);
  return (
    <div className="flex flex-col gap-4 border-t border-zinc-800/40 bg-zinc-950/40 px-4 py-3 pl-9">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-zinc-500">
        <span>{formatDateTime(s.at)}</span>
        {s.version && <span>Version {s.version}</span>}
        {s.env && <span>{s.env}</span>}
        {s.traceId && (
          <Link to={`/apm/traces/${s.traceId}${s.spanId ? `?span=${s.spanId}` : ''}`} className="inline-flex items-center gap-1 text-accent-300 hover:underline">
            <Waypoints className="size-3.5" /> The request it was in
          </Link>
        )}
      </div>
      <QueryState query={query} loading={<LoadingState className="py-4" />}>
        {(d) => (
          <>
            {d.variables && Object.keys(d.variables).length > 0 ? (
              <VariableTree variables={d.variables} />
            ) : (
              <p className="text-xs text-zinc-500">
                {probe.capture ? 'Variables are recorded once a second; this run was in between.' : 'This point records messages only.'}
              </p>
            )}
            {d.stack && d.stack.length > 0 && (
              <div>
                <div className="mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">How it got here</div>
                <ol className="font-mono text-xs leading-5">
                  {d.stack.map((f, i) => (
                    <li key={i} className={clsx('wrap-anywhere', f.library ? 'text-zinc-600' : 'text-zinc-300')}>
                      {f.function}
                      {f.file && (
                        <span className="text-zinc-500">
                          {'  '}
                          {f.file}
                          {f.line ? `:${f.line}` : ''}
                        </span>
                      )}
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </>
        )}
      </QueryState>
    </div>
  );
}

function Measured({ probe: p }: { probe: ProbeDetail }) {
  const range = useTimeRange('1h', { refreshMs: isActive(p) ? 10_000 : null });
  const metric = p.metric!;
  const scope = `{${[`service:${formatTagValue(p.service)}`, ...(p.env ? [`env:${formatTagValue(p.env)}`] : [])].join(',')}}`;
  const queries =
    metric.type === 'count'
      ? [{ name: 'a', query: `sum:${metric.name}${scope}.as_count()`, label: metric.value ? 'Total' : 'Runs' }]
      : metric.type === 'gauge'
        ? [{ name: 'a', query: `avg:${metric.name}${scope}`, label: 'Value' }]
        : [
            { name: 'a', query: `p50:${metric.name}${scope}`, label: 'Median' },
            { name: 'b', query: `p95:${metric.name}${scope}`, label: '95th percentile' },
          ];
  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <ButtonLink to={`/metrics?${new URLSearchParams({ q: queries[0]!.query, t: '1h' })}`} size="sm" icon={<ChartLine />}>
          Open in metrics
        </ButtonLink>
        <ButtonLink to={`/monitors/new?${new URLSearchParams({ type: 'metric', q: queries[0]!.query })}`} size="sm" icon={<BellPlus />}>
          Create a monitor
        </ButtonLink>
        <TimeRangePicker value={range} />
      </div>
      <MetricChartCard
        title={metric.name}
        icon={<ScanLine />}
        queries={queries}
        range={range}
        type={metric.type === 'count' ? 'bars' : 'line'}
        height={260}
        format={(v) => formatNumber(Math.round(v * 100) / 100)}
        emptyLabel={isActive(p) ? 'Waiting for the line to run' : 'Nothing was recorded in this time range'}
      />
    </>
  );
}
