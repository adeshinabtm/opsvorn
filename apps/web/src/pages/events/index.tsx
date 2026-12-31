import { clsx } from 'clsx';
import { Bug, ExternalLink, FileText, Milestone, Plus, Radar, Send, Trash2, Waypoints } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { eventSourceLabel } from '@shared/alertsource';
import { serviceLabel } from '@shared/apm';
import { CHANGE_EVENT_KINDS, EVENT_ALERT_TYPES, type ChangeEvent, type ChangeEventKind, type EventAlertType } from '@shared/insights';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { newMonitorLink } from '../monitors/query/model';
import { Field, FormGrid, Input, SearchInput, SegmentedControl, Select, TagInput, Textarea } from '../../components/form';
import { Drawer, Modal } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink, Card, Spinner } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { inkColor } from '../../lib/colors';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatDateTime, formatNumber, relativeTime, countOf } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useApmServices } from '../apm/api';
import { EnvSelect, ServiceChip, servicePath, useParam } from '../apm/util';
import { EVENT_KIND_COLORS, EVENT_KIND_ICONS, eventKindLabel, useChangeEvent, useDeleteEvent, useEventList, usePostEvent, type EventListQuery } from './api';
import { Markdown } from './Markdown';

const MINUTE = 60_000;
const AROUND = 30 * MINUTE;

const ALERT_TONES: Record<EventAlertType, 'neutral' | 'emerald' | 'amber' | 'rose'> = { info: 'neutral', success: 'emerald', warning: 'amber', error: 'rose' };
const ALERT_BORDER: Record<EventAlertType, string> = { info: 'border-l-transparent', success: 'border-l-emerald-500/70', warning: 'border-l-amber-500/70', error: 'border-l-rose-500/70' };

const parseKinds = (v: string) => v.split(',').filter((k): k is ChangeEventKind => (CHANGE_EVENT_KINDS as readonly string[]).includes(k));
const rangeQs = (from: number, to: number) => `from=${Math.round(from)}&to=${Math.round(to)}`;

/** Tags worth showing on a row (service, env and version already have their own chips). */
const extraTags = (e: ChangeEvent) => Object.entries(e.tags).filter(([k]) => k !== 'service' && k !== 'env' && k !== 'version');
const tagText = ([k, v]: [string, string]) => (v ? `${k}:${v}` : k);

/** First line of the Markdown text, without markup, for list previews. */
function preview(text: string): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && l !== '%%%' && !l.startsWith('```'));
  return (line ?? '').replace(/^#+\s*|^[-*+>]\s+/g, '').replace(/[*_`]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

function dayLabel(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

export function KindDot({ kind, className }: { kind: ChangeEventKind; className?: string }) {
  const Icon = EVENT_KIND_ICONS[kind] ?? Milestone;
  const color = EVENT_KIND_COLORS[kind] ?? EVENT_KIND_COLORS.custom;
  return (
    <span className={clsx('flex size-7 shrink-0 items-center justify-center rounded-full ring-1 ring-inset', className)} style={{ background: `${color}1f`, color, ['--tw-ring-color' as string]: `${color}55` }}>
      <Icon className="size-3.5" />
    </span>
  );
}

export default function EventsPage() {
  useDocumentTitle('Events');
  const range = useTimeRange('1d');
  const [qParam, setQParam] = useParam('q');
  const [kindParam, setKind] = useParam('kind');
  const [service, setService] = useParam('service');
  const [env, setEnv] = useParam('env');
  const [eventId, setEventId] = useParam('event');
  const [posting, setPosting] = useState(false);
  const canPost = useCan('responder');
  const [search, setSearch] = useState(qParam);
  const debounced = useDebounced(search.trim(), 250);
  useEffect(() => {
    if (debounced !== qParam) setQParam(debounced || null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);
  useEffect(() => setSearch(qParam), [qParam]);

  const kinds = parseKinds(kindParam);
  const query: EventListQuery = {
    from: Math.floor(range.from / MINUTE) * MINUTE,
    to: Math.ceil(range.to / MINUTE) * MINUTE,
    q: qParam || undefined,
    kinds,
    service: service || null,
    env: env || null,
  };
  const list = useEventList(query);
  const first = list.error ? undefined : list.data?.pages[0];
  const events = useMemo(() => list.error ? [] : list.data?.pages.flatMap((p) => p.events) ?? [], [list.data, list.error]);
  const apm = useApmServices({ from: range.from, to: range.to });
  const services = useMemo(() => {
    const s = new Set<string>((apm.data?.services ?? []).filter((x) => !x.inferred).map((x) => x.service));
    for (const e of events) if (e.service) s.add(e.service);
    if (service) s.add(service);
    return [...s].sort();
  }, [apm.data, events, service]);

  const toggleKind = (k: ChangeEventKind) => {
    const next = kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k];
    setKind(next.join(',') || null);
  };
  const addTerm = (term: string) => {
    const cur = qParam.trim();
    if (cur.split(/\s+/).includes(term)) return;
    setQParam(cur ? `${cur} ${term}` : term);
  };
  const filtered = Boolean(qParam || kinds.length || service || env);
  const eventSearch = [qParam, ...kinds.map((k) => `kind:${k}`), service && `service:${JSON.stringify(service)}`, env && `env:${JSON.stringify(env)}`].filter(Boolean).join(' ');
  const monitor = newMonitorLink('event', [{ name: 'a', source: 'events', query: eventSearch, measure: { agg: 'count' } }]);

  const series = useMemo(() => {
    const h = first?.histogram;
    if (!h) return [];
    return CHANGE_EVENT_KINDS.filter((k) => h.buckets.some((b) => b.counts[k]))
      .filter((k) => !kinds.length || kinds.includes(k))
      .map((k) => ({ key: k, label: eventKindLabel(k), color: EVENT_KIND_COLORS[k], points: h.buckets.map((b): [number, number | null] => [b.ts, b.counts[k] ?? 0]) }));
  }, [first, kinds]);

  const groups = useMemo(() => {
    const out: Array<{ day: string; events: ChangeEvent[] }> = [];
    for (const e of events) {
      const day = dayLabel(e.ts);
      const last = out[out.length - 1];
      if (last && last.day === day) last.events.push(e);
      else out.push({ day, events: [e] });
    }
    return out;
  }, [events]);

  return (
    <>
      <PageHeader
        icon={<Milestone />}
        title="Events"
        description="Deployments and infrastructure changes from Opsvorn Agent, cloud providers, CI and APM. Create a monitor from your current filters."
        actions={
          <>
            {canPost && <ButtonLink to={monitor} icon={<Radar />}>Create monitor</ButtonLink>}
            {canPost && (
              <Button variant="primary" icon={<Plus />} onClick={() => setPosting(true)}>
                Post event
              </Button>
            )}
            <TimeRangePicker value={range} />
          </>
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput value={search} onChange={setSearch} placeholder="Search, e.g. payments version:2.4.1 -kind:alert" className="sm:w-96" />
        <Select
          inputSize="sm"
          className="w-48"
          value={service}
          onChange={(e) => setService(e.target.value || null)}
          aria-label="Service"
          options={[{ value: '', label: 'All services' }, ...services.map((s) => ({ value: s, label: serviceLabel(s) }))]}
        />
        <EnvSelect value={env} onChange={(v) => setEnv(v || null)} />
        {list.isFetching && !list.isFetchingNextPage && <Spinner className="size-4" />}
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setKind(null)}
          className={clsx(
            'h-7 cursor-pointer rounded-full px-3 text-xs font-medium ring-1 transition-colors ring-inset',
            !kinds.length ? 'bg-zinc-100 text-zinc-900 ring-zinc-100' : 'text-zinc-400 ring-zinc-800 hover:text-zinc-200 hover:ring-zinc-700',
          )}
        >
          All kinds
          {first && <span className="tabular ml-1.5 opacity-70">{formatCompact(Object.values(first.counts).reduce((a, b) => a + b, 0))}</span>}
        </button>
        {CHANGE_EVENT_KINDS.map((k) => {
          const Icon = EVENT_KIND_ICONS[k];
          const active = kinds.includes(k);
          const count = first?.counts[k] ?? 0;
          return (
            <button
              key={k}
              type="button"
              onClick={() => toggleKind(k)}
              className={clsx(
                'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium ring-1 transition-colors ring-inset',
                active ? 'bg-zinc-800 text-zinc-50 ring-zinc-600' : count ? 'text-zinc-300 ring-zinc-800 hover:ring-zinc-700' : 'text-zinc-600 ring-zinc-800/70 hover:text-zinc-400',
              )}
            >
              <Icon className="size-3.5" style={{ color: inkColor(EVENT_KIND_COLORS[k]) }} />
              {eventKindLabel(k)}
              {!list.error && <span className="tabular opacity-60">{formatCompact(count)}</span>}
            </button>
          );
        })}
      </div>
      {first?.sampleSize !== undefined && (
        <p className="mb-3 text-xs text-zinc-500">Searched {formatNumber(first.sampleSize)} sample {first.sampleSize === 1 ? 'event' : 'events'} in this demo.</p>
      )}

      <Card className="mb-4 p-4">
        <div className="mb-2 flex items-baseline justify-between gap-2">
          <span className="text-[13px] font-medium text-zinc-200">Timeline</span>
          {first && <span className="text-xs text-zinc-500">{countOf(first.total, 'event')} · drag to zoom</span>}
        </div>
        <TimeseriesChart
          type="bars"
          stacked
          height={130}
          from={query.from}
          to={query.to}
          series={series}
          loading={list.isLoading}
          legend="none"
          format={(v) => formatCompact(v)}
          onZoom={range.setAbsolute}
          emptyLabel={list.error ? 'Timeline unavailable for this recording' : first?.sampleSize !== undefined ? 'No matching sample events' : 'No events in this time range'}
        />
      </Card>

      <Card className="overflow-hidden">
        {list.isLoading ? (
          <LoadingState />
        ) : list.error ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : !events.length ? (
          filtered ? (
            <EmptyState
              icon={<Milestone />}
              title={first?.sampleSize !== undefined ? 'No matching sample events' : 'No matching events'}
              description={first?.sampleSize !== undefined ? `Searched ${formatNumber(first.sampleSize)} sample ${first.sampleSize === 1 ? 'event' : 'events'}. Try another term or filter.` : 'No event matches these filters in the selected time range.'}
              action={
                <Button
                  onClick={() => {
                    setSearch('');
                    setQParam(null);
                    setKind(null);
                    setService(null);
                    setEnv(null);
                  }}
                >
                  Clear filters
                </Button>
              }
            />
          ) : (
            <NoEvents onPost={canPost ? () => setPosting(true) : undefined} />
          )
        ) : (
          <>
            {groups.map((g) => (
              <section key={g.day}>
                <div className="sticky top-0 z-[1] border-y border-zinc-800/70 bg-zinc-900/95 px-4 py-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase backdrop-blur first:border-t-0">
                  {g.day}
                </div>
                <ul className="divide-y divide-zinc-800/50">
                  {g.events.map((e) => (
                    <li key={e.id}>
                      <EventRow event={e} selected={e.id === eventId} onOpen={() => setEventId(e.id)} />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {list.hasNextPage && (
              <div className="border-t border-zinc-800/70 p-3 text-center">
                <Button size="sm" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                  Load more ({formatCompact((first?.total ?? 0) - events.length)} left)
                </Button>
              </div>
            )}
          </>
        )}
      </Card>

      <EventDrawer id={eventId || null} onClose={() => setEventId(null)} onFilter={addTerm} />
      <PostEventModal open={posting} onClose={() => setPosting(false)} services={services} onPosted={(e) => setEventId(e.id)} />
    </>
  );
}

function EventRow({ event: e, selected, onOpen }: { event: ChangeEvent; selected: boolean; onOpen: () => void }) {
  const tags = extraTags(e);
  const text = preview(e.text);
  return (
    <button
      type="button"
      onClick={onOpen}
      className={clsx(
        'group flex w-full cursor-pointer items-start gap-3 border-l-2 px-4 py-2.5 text-left transition-colors hover:bg-zinc-800/30',
        ALERT_BORDER[e.alertType],
        selected && 'bg-zinc-800/40',
      )}
    >
      <span className="tabular mt-1.5 w-11 shrink-0 text-xs text-zinc-500" title={formatDateTime(e.ts, { second: '2-digit' })}>
        {new Date(e.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}
      </span>
      <KindDot kind={e.kind} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-medium text-zinc-100 group-hover:text-zinc-50">{e.title}</span>
          {e.alertType !== 'info' && (
            <Badge tone={ALERT_TONES[e.alertType]} className="capitalize">
              {e.alertType}
            </Badge>
          )}
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-zinc-500">
          <span style={{ color: inkColor(EVENT_KIND_COLORS[e.kind]) }}>{eventKindLabel(e.kind)}</span>
          {e.service && <ServiceChip service={e.service} className="text-zinc-300" />}
          {e.env && <span className="font-mono">env:{e.env}</span>}
          {e.version && <span className="font-mono text-zinc-300">{e.version}</span>}
          <span>
            via {eventSourceLabel(e.source)}
            {e.author ? ` · ${e.author}` : ''}
          </span>
        </div>
        {text && <div className="mt-1 truncate text-xs text-zinc-400">{text}</div>}
      </div>
      {tags.length > 0 && (
        <span className="hidden max-w-[34%] shrink-0 flex-wrap justify-end gap-1 pt-1 md:flex">
          {tags.slice(0, 3).map((t) => (
            <span key={t[0]} className="max-w-48 truncate rounded bg-zinc-800/70 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-400">
              {tagText(t)}
            </span>
          ))}
          {tags.length > 3 && <span className="text-[10.5px] text-zinc-600">+{tags.length - 3}</span>}
        </span>
      )}
    </button>
  );
}

function NoEvents({ onPost }: { onPost?: () => void }) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      <span className="mb-3 flex size-10 items-center justify-center rounded-full bg-zinc-800/80 text-zinc-400">
        <Milestone className="size-5" />
      </span>
      <div className="text-sm font-medium text-zinc-100">No events in this time range</div>
      <p className="mt-1 max-w-xl text-xs leading-relaxed text-zinc-500">
        Opsvorn records a deployment automatically when APM sees a new service version. Send other changes from CI with the events API and an ingest key, or post an annotation
        by hand.
      </p>
      <pre className="mt-4 w-full max-w-2xl overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950/70 px-3 py-2.5 text-left font-mono text-[11.5px] leading-relaxed text-zinc-300">
        {`curl -X POST ${origin}/api/v1/events \\
  -H "DD-API-KEY: $OPSVORN_INGEST_KEY" -H "Content-Type: application/json" \\
  -d '{"title":"Deployed checkout 2.4.1","text":"PR #812","tags":["service:checkout","env:prod","version:2.4.1"]}'`}
      </pre>
      {onPost && (
        <Button className="mt-4" icon={<Plus />} onClick={onPost}>
          Post event
        </Button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ drawer

function EventDrawer({ id, onClose, onFilter }: { id: string | null; onClose: () => void; onFilter: (term: string) => void }) {
  const ev = useChangeEvent(id);
  const isAdmin = useCan('admin');
  const remove = useDeleteEvent(onClose);
  const e = ev.data;
  const from = e ? e.ts - AROUND : 0;
  const to = e ? Math.min(Date.now(), e.ts + AROUND) : 0;
  const scope = e ? [e.service ? `service:${e.service}` : '', e.env ? `env:${e.env}` : ''].filter(Boolean).join(' ') : '';
  return (
    <Drawer
      open={Boolean(id)}
      onClose={onClose}
      size="lg"
      title={e ? e.title : 'Event'}
      description={e ? `${eventKindLabel(e.kind)} · ${relativeTime(e.ts)}` : undefined}
      footer={
        e && (
          <div className="flex w-full items-center justify-between gap-2">
            {isAdmin ? (
              <Button
                variant="ghost"
                icon={<Trash2 />}
                loading={remove.isPending}
                onClick={async () => {
                  if (await confirmDialog({ title: 'Delete this event?', message: 'It disappears from charts, the events list and insight explanations.', confirmLabel: 'Delete', danger: true }))
                    remove.mutate(e.id);
                }}
              >
                Delete
              </Button>
            ) : (
              <span />
            )}
            <Button onClick={onClose}>Close</Button>
          </div>
        )
      }
    >
      {ev.isLoading ? (
        <LoadingState />
      ) : ev.error ? (
        <ErrorState error={ev.error} onRetry={() => void ev.refetch()} />
      ) : e ? (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2">
            <KindDot kind={e.kind} className="size-6" />
            <span className="text-[13px] font-medium" style={{ color: inkColor(EVENT_KIND_COLORS[e.kind]) }}>
              {eventKindLabel(e.kind)}
            </span>
            {e.alertType !== 'info' && (
              <Badge tone={ALERT_TONES[e.alertType]} className="capitalize">
                {e.alertType}
              </Badge>
            )}
            {e.priority === 'low' && <Badge tone="slate">Low priority</Badge>}
            <span className="ml-auto text-xs text-zinc-500">{formatDateTime(e.ts, { second: '2-digit', year: 'numeric' })}</span>
          </div>
          {e.text.trim() && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-4 py-3">
              <Markdown text={e.text} />
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {e.service && (
              <ButtonLink size="sm" icon={<Waypoints />} to={`${servicePath(e.service)}?${e.env ? `env=${encodeURIComponent(e.env)}&` : ''}${rangeQs(from, to)}`}>
                Service page
              </ButtonLink>
            )}
            <ButtonLink size="sm" icon={<Waypoints />} to={`/apm/traces?q=${encodeURIComponent(scope)}&${rangeQs(from, to)}`}>
              Traces around
            </ButtonLink>
            <ButtonLink size="sm" icon={<FileText />} to={`/logs?q=${encodeURIComponent(scope)}&${rangeQs(from, to)}`}>
              Logs around
            </ButtonLink>
            <ButtonLink size="sm" icon={<Radar />} to={`/insights?status=all${e.service ? `&service=${encodeURIComponent(e.service)}` : ''}&${rangeQs(e.ts - AROUND, e.ts + 2 * AROUND)}`}>
              Insights
            </ButtonLink>
            {e.service && (
              <ButtonLink size="sm" icon={<Bug />} to={`/apm/errors?service=${encodeURIComponent(e.service)}&${rangeQs(from, to)}`}>
                Errors
              </ButtonLink>
            )}
          </div>
          <DescriptionList
            items={[
              ['Service', e.service ? <ServiceChip service={e.service} to={servicePath(e.service)} /> : '—'],
              ['Environment', e.env ? <span className="font-mono">{e.env}</span> : '—'],
              ...(e.version ? ([['Version', <span className="font-mono">{e.version}</span>]] as Array<[string, ReactNode]>) : []),
              ['Source', eventSourceLabel(e.source)],
              ...(e.author ? ([['Author', e.author]] as Array<[string, ReactNode]>) : []),
              ...(e.host ? ([['Host', <span className="font-mono">{e.host}</span>]] as Array<[string, ReactNode]>) : []),
              ...(e.aggregationKey ? ([['Aggregation key', <span className="font-mono break-all">{e.aggregationKey}</span>]] as Array<[string, ReactNode]>) : []),
              ...(e.url
                ? ([
                    [
                      'Link',
                      <a href={e.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 break-all text-accent-300 hover:underline">
                        {e.url}
                        <ExternalLink className="size-3 shrink-0" />
                      </a>,
                    ],
                  ] as Array<[string, ReactNode]>)
                : []),
              ['Recorded', formatDateTime(e.createdAt, { second: '2-digit' })],
            ]}
          />
          {Object.keys(e.tags).length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Tags · click to filter</div>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(e.tags).map((t) => (
                  <button
                    key={t[0]}
                    type="button"
                    onClick={() => onFilter(t[1] ? `${t[0]}:${/\s/.test(t[1]) ? `"${t[1]}"` : t[1]}` : t[0])}
                    className="cursor-pointer rounded bg-zinc-800/80 px-2 py-0.5 font-mono text-[11.5px] text-zinc-300 ring-1 ring-zinc-700/60 ring-inset hover:bg-zinc-700/80 hover:text-zinc-50"
                  >
                    {tagText(t)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </Drawer>
  );
}

// ------------------------------------------------------------------------------------------ post

const toLocalInput = (ms: number) => {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * MINUTE);
  return d.toISOString().slice(0, 16);
};

function PostEventModal({ open, onClose, services, onPosted }: { open: boolean; onClose: () => void; services: string[]; onPosted: (e: ChangeEvent) => void }) {
  const fid = useId();
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<ChangeEventKind>('custom');
  const [service, setService] = useState('');
  const [env, setEnv] = useState('');
  const [version, setVersion] = useState('');
  const [when, setWhen] = useState('');
  const [alertType, setAlertType] = useState<EventAlertType>('info');
  const [text, setText] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!open) return;
    setTitle('');
    setKind('custom');
    setService('');
    setEnv('');
    setVersion('');
    setWhen(toLocalInput(Date.now()));
    setAlertType('info');
    setText('');
    setTags([]);
    setUrl('');
  }, [open]);
  const post = usePostEvent((e) => {
    onClose();
    onPosted(e);
  });
  const whenMs = when ? new Date(when).getTime() : Date.now();
  const urlInvalid = Boolean(url.trim()) && !/^https?:\/\//i.test(url.trim());
  const submit = () =>
    post.mutate({
      title: title.trim(),
      text: text.trim() || undefined,
      kind,
      service: service.trim() || undefined,
      env: env.trim() || undefined,
      version: version.trim() || undefined,
      tags,
      alert_type: alertType,
      url: url.trim() || undefined,
      date_happened: Math.round((Number.isFinite(whenMs) ? whenMs : Date.now()) / 1000),
    });
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Send />}
      title="Post an event"
      description="Annotate a change so it shows on charts and Insights can relate anomalies to it."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!title.trim() || urlInvalid} loading={post.isPending} onClick={submit}>
            Post event
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Title" required htmlFor={`${fid}-title`}>
          <Input id={`${fid}-title`} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Raised checkout DB pool size to 40" autoFocus />
        </Field>
        <FormGrid>
          <Field label="Kind" htmlFor={`${fid}-kind`}>
            <Select id={`${fid}-kind`} value={kind} onChange={(e) => setKind(e.target.value as ChangeEventKind)} options={CHANGE_EVENT_KINDS.map((k) => ({ value: k, label: eventKindLabel(k) }))} />
          </Field>
          <Field label="When" htmlFor={`${fid}-when`}>
            <Input id={`${fid}-when`} type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
          </Field>
        </FormGrid>
        <FormGrid cols={3}>
          <Field label="Service" htmlFor={`${fid}-service`}>
            <Input id={`${fid}-service`} value={service} onChange={(e) => setService(e.target.value)} list="opsvorn-event-services" className="font-mono" placeholder="checkout" />
            <datalist id="opsvorn-event-services">
              {services.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </Field>
          <Field label="Environment" htmlFor={`${fid}-env`}>
            <Input id={`${fid}-env`} value={env} onChange={(e) => setEnv(e.target.value)} className="font-mono" placeholder="prod" />
          </Field>
          <Field label="Version" htmlFor={`${fid}-version`}>
            <Input id={`${fid}-version`} value={version} onChange={(e) => setVersion(e.target.value)} className="font-mono" placeholder={kind === 'deployment' ? '2.4.1' : 'optional'} />
          </Field>
        </FormGrid>
        <Field label="Status">
          <SegmentedControl
            value={alertType}
            onChange={setAlertType}
            options={EVENT_ALERT_TYPES.map((t) => ({ value: t, label: t[0]!.toUpperCase() + t.slice(1) }))}
          />
        </Field>
        <Field label="Details" hint="Markdown is supported." htmlFor={`${fid}-text`}>
          <Textarea id={`${fid}-text`} rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="What changed and why. Links to the PR or the runbook help responders." />
        </Field>
        <FormGrid>
          <Field label="Tags" hint="key:value, e.g. team:payments">
            <TagInput value={tags} onChange={setTags} placeholder="Add tag…" />
          </Field>
          <Field label="Link" error={urlInvalid ? 'Use an http(s) URL' : undefined} htmlFor={`${fid}-url`}>
            <Input id={`${fid}-url`} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/acme/shop/pull/812" />
          </Field>
        </FormGrid>
      </div>
    </Modal>
  );
}
