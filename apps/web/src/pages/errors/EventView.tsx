// One error event: exception and stack trace (with source context and links), chained causes,
// breadcrumbs, request, user, tags and raw context.
import { clsx } from 'clsx';
import { ChevronDown, ChevronRight, ChevronsLeft, ChevronsRight, ExternalLink, Footprints, Layers, Link2, ScrollText, UserRound } from 'lucide-react';
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CodeBlock, CopyButton, DescriptionList, ErrorState, LoadingState, SectionCard } from '../../components/data';
import { Toggle } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { formatDateTime, relativeTime } from '../../lib/format';
import { PointLink, usePointLinks, type PointLinkFor } from '../debugger/link';
import { useIssueEvent } from './api';
import { SOURCE_LABELS } from './common';
import type { Breadcrumb, ErrorEvent, ErrorFrame, SuspectCommit } from './types';

/** The event browser of an issue page; `which` is latest, oldest or an event id. */
export function EventViewer({ issueRef, which, onNavigate, suspects }: { issueRef: string; which: string; onNavigate: (which: string) => void; suspects: SuspectCommit[] }) {
  const page = useIssueEvent(issueRef, which);
  if (page.error && !page.data) {
    return <ErrorState error={page.error} onRetry={() => void page.refetch()} />;
  }
  if (!page.data) return <LoadingState />;
  const { event, prev, next, sourceLinks } = page.data;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="text-zinc-500">Event</span>
          <span className="font-mono text-zinc-200">{(event.eventId ?? event.id).slice(0, 12)}</span>
          <CopyButton text={event.eventId ?? event.id} size="xs" />
          <span className="text-zinc-400" title={formatDateTime(event.ts, { second: '2-digit', year: 'numeric' })}>
            {relativeTime(event.ts)}
          </span>
          <Badge tone="neutral">{SOURCE_LABELS[event.source] ?? event.source}</Badge>
          {event.env && <Badge tone="neutral">env:{event.env}</Badge>}
          {event.release && <Badge tone="violet">{event.release}</Badge>}
          {event.handled === false && <Badge tone="rose">Unhandled</Badge>}
          {event.handled === true && <Badge tone="slate">Handled</Badge>}
        </div>
        <div className="flex items-center gap-1">
          <Button size="xs" variant="ghost" icon={<ChevronsLeft />} disabled={!prev} onClick={() => onNavigate('oldest')}>
            Oldest
          </Button>
          <Button size="xs" variant="ghost" icon={<ChevronRight className="rotate-180" />} disabled={!prev} onClick={() => prev && onNavigate(prev)}>
            Older
          </Button>
          <Button size="xs" variant="ghost" disabled={!next} onClick={() => next && onNavigate(next)}>
            Newer
            <ChevronRight className="size-3.5" />
          </Button>
          <Button size="xs" variant="ghost" disabled={!next} onClick={() => onNavigate('latest')}>
            Latest
            <ChevronsRight className="size-3.5" />
          </Button>
        </div>
      </div>

      <EventLinks event={event} />
      <ExceptionCard event={event} sourceLinks={sourceLinks} suspects={suspects} />
      {event.causes.map((c, i) => (
        <SectionCard key={i} title={<span className="font-mono">Caused by {c.type}</span>} description={c.message} icon={<Layers />} bodyClassName="p-0">
          <StackTrace frames={c.frames} links={[]} />
        </SectionCard>
      ))}
      <Breadcrumbs crumbs={event.breadcrumbs} />
      <EventContext event={event} />
    </div>
  );
}

function EventLinks({ event }: { event: ErrorEvent }) {
  const links: Array<{ to: string; label: string }> = [];
  if (event.traceId) links.push({ to: `/apm/traces/${event.traceId}${event.spanId ? `?span=${event.spanId}` : ''}`, label: 'Trace' });
  if (event.traceId) links.push({ to: `/logs?q=${encodeURIComponent(`trace_id:${event.traceId}`)}`, label: 'Logs for this trace' });
  if (event.sessionId) links.push({ to: `/rum/sessions/${event.sessionId}`, label: 'RUM session' });
  if (!links.length && !event.user) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {event.user && (
        <span className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 px-2 py-1 text-xs text-zinc-300">
          <UserRound className="size-3.5 text-zinc-500" />
          {event.user.email ?? event.user.username ?? event.user.id}
        </span>
      )}
      {links.map((l) => (
        <Link key={l.label} to={l.to} className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 px-2 py-1 text-xs text-accent-300 hover:border-zinc-700 hover:text-accent-200">
          <Link2 className="size-3.5" />
          {l.label}
        </Link>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------------------- exception

function ExceptionCard({ event, sourceLinks, suspects }: { event: ErrorEvent; sourceLinks: Array<string | null>; suspects: SuspectCommit[] }) {
  const suspectFrames = useMemo(() => {
    const m = new Map<number, SuspectCommit>();
    for (const c of suspects) for (const f of c.matched) if (!m.has(f.frame)) m.set(f.frame, c);
    return m;
  }, [suspects]);
  const pointFor = usePointLinks(event.service, event.env);
  return (
    <SectionCard
      title={<span className="font-mono text-rose-200">{event.errorType ?? 'Error'}</span>}
      description={<span className="break-words whitespace-pre-wrap text-zinc-300">{event.message ?? '(no message)'}</span>}
      icon={<ScrollText />}
      bodyClassName="p-0"
    >
      {event.frames.length ? (
        <StackTrace frames={event.frames} links={sourceLinks} suspects={suspectFrames} pointFor={pointFor} />
      ) : (
        <p className="px-4 py-3 text-xs text-zinc-500">This event has no stack trace.{event.culprit ? ` Culprit: ${event.culprit}` : ''}</p>
      )}
    </SectionCard>
  );
}

/** Frames, innermost first; library frames fold into a "N more frames" row unless shown. */
export function StackTrace({
  frames,
  links,
  suspects,
  pointFor,
}: {
  frames: ErrorFrame[];
  links: Array<string | null>;
  suspects?: Map<number, SuspectCommit>;
  /** Links from a line to the live debugger. */
  pointFor?: PointLinkFor;
}) {
  const hasApp = frames.some((f) => f.inApp);
  const [all, setAll] = useState(!hasApp);
  const [open, setOpen] = useState<Set<number>>(() => {
    const first = frames.findIndex((f) => f.inApp);
    return new Set(first >= 0 ? [first] : frames.length ? [0] : []);
  });
  const rows: Array<{ kind: 'frame'; i: number } | { kind: 'folded'; from: number; count: number }> = [];
  for (let i = 0; i < frames.length; i++) {
    if (all || frames[i]!.inApp) {
      rows.push({ kind: 'frame', i });
      continue;
    }
    const last = rows[rows.length - 1];
    if (last?.kind === 'folded') last.count++;
    else rows.push({ kind: 'folded', from: i, count: 1 });
  }
  return (
    <div>
      {hasApp && (
        <div className="flex items-center justify-between border-b border-zinc-800/70 px-4 py-1.5">
          <span className="text-[11px] text-zinc-500">Most recent call first</span>
          <Toggle size="sm" checked={all} onChange={setAll} label={<span className="text-[11px]">Library frames</span>} />
        </div>
      )}
      <ol className="divide-y divide-zinc-800/60 font-mono text-xs">
        {rows.map((r) =>
          r.kind === 'folded' ? (
            <li key={`f${r.from}`}>
              <button type="button" onClick={() => setAll(true)} className="w-full px-4 py-1 text-left text-[11px] text-zinc-600 hover:bg-zinc-800/30 hover:text-zinc-400">
                {r.count} library {r.count === 1 ? 'frame' : 'frames'} hidden
              </button>
            </li>
          ) : (
            <FrameRow
              key={r.i}
              frame={frames[r.i]!}
              link={links[r.i] ?? null}
              suspect={suspects?.get(r.i)}
              pointFor={pointFor}
              open={open.has(r.i)}
              onToggle={() =>
                setOpen((prev) => {
                  const n = new Set(prev);
                  if (n.has(r.i)) n.delete(r.i);
                  else n.add(r.i);
                  return n;
                })
              }
            />
          ),
        )}
      </ol>
    </div>
  );
}

function FrameRow({
  frame,
  link,
  suspect,
  pointFor,
  open,
  onToggle,
}: {
  frame: ErrorFrame;
  link: string | null;
  suspect?: SuspectCommit;
  pointFor?: PointLinkFor;
  open: boolean;
  onToggle: () => void;
}) {
  const file = frame.mapped?.file ?? frame.file;
  const line = frame.mapped?.line ?? frame.line;
  const column = frame.mapped?.column ?? frame.column;
  const fn = frame.mapped?.function ?? frame.function;
  const hasContext = Boolean(frame.contextLine);
  const point = (frame.inApp && pointFor?.(file, line)) || null;
  return (
    <li className={clsx(!frame.inApp && 'opacity-70')}>
      <div className={clsx('flex items-center gap-2 px-4 py-1.5', hasContext && 'cursor-pointer hover:bg-zinc-800/30')} onClick={hasContext ? onToggle : undefined}>
        {hasContext ? (
          <button type="button" aria-expanded={open} aria-label={open ? 'Hide source' : 'Show source'} className="focus-ring shrink-0 cursor-pointer rounded text-zinc-500">
            <ChevronDown className={clsx('size-3 transition-transform', !open && '-rotate-90')} />
          </button>
        ) : (
          <span className="size-3 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate">
          <span className={frame.inApp ? 'text-zinc-100' : 'text-zinc-400'}>{file ?? frame.module ?? '<unknown>'}</span>
          {line != null && (
            <span className="text-zinc-500">
              :{line}
              {column != null ? `:${column}` : ''}
            </span>
          )}
          {fn && (
            <>
              <span className="text-zinc-600"> in </span>
              <span className="text-sky-300">{fn}</span>
            </>
          )}
        </span>
        {frame.mapped && (
          <Badge tone="violet" title={`Minified: ${frame.file ?? '?'}:${frame.line ?? '?'}:${frame.column ?? '?'}`}>
            source mapped
          </Badge>
        )}
        {suspect && (
          <Badge tone="amber" title={`${suspect.sha.slice(0, 7)} ${suspect.message ?? ''}`}>
            suspect commit
          </Badge>
        )}
        {frame.inApp && <Badge tone="accent">in app</Badge>}
        {point && <PointLink to={point} />}
        {link && (
          <a href={link} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="shrink-0 text-zinc-500 hover:text-accent-200" title="Open source">
            <ExternalLink className="size-3.5" />
          </a>
        )}
      </div>
      {open && hasContext && <FrameContext frame={frame} />}
    </li>
  );
}

function FrameContext({ frame }: { frame: ErrorFrame }) {
  const line = frame.mapped?.line ?? frame.line ?? 0;
  const pre = frame.preContext ?? [];
  const post = frame.postContext ?? [];
  const rows = [
    ...pre.map((text, i) => ({ n: line - pre.length + i, text, hit: false })),
    { n: line, text: frame.contextLine ?? '', hit: true },
    ...post.map((text, i) => ({ n: line + 1 + i, text, hit: false })),
  ];
  return (
    <div className="overflow-x-auto bg-zinc-950/70 py-1">
      {rows.map((r) => (
        <div key={r.n} className={clsx('flex gap-3 px-4 whitespace-pre', r.hit ? 'bg-rose-500/10 text-zinc-100' : 'text-zinc-500')}>
          <span className="w-10 shrink-0 text-right text-zinc-600 select-none">{r.n > 0 ? r.n : ''}</span>
          <span>{r.text}</span>
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------------------- breadcrumbs

const CRUMB_TONES: Record<string, string> = { error: 'text-rose-300', fatal: 'text-rose-300', warning: 'text-amber-300', info: 'text-zinc-400', debug: 'text-zinc-500' };

const hasKeys = (o: Record<string, unknown>) => Object.keys(o).length > 0;

/** SDKs record requests as `{method, url, status_code}` and page changes as `{from, to}`; show those as they read. */
function crumbText(c: Breadcrumb): { text: string; extra: Record<string, unknown> | null } {
  const rest: Record<string, unknown> = { ...(c.data ?? {}) };
  const take = (k: string) => {
    const v = rest[k];
    delete rest[k];
    return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
  };
  let text = c.message ?? '';
  if (typeof rest.to === 'string' && typeof rest.from === 'string' && (!text || text === rest.to)) text = `${take('from')} → ${take('to')}`;
  else if (!text && typeof rest.url === 'string') text = [take('method'), take('url')].filter(Boolean).join(' ');
  else if (!text && typeof rest.to === 'string') text = take('to');
  // Drop keys the text already says.
  if (typeof rest.method === 'string' && text.split(/\s+/).includes(rest.method)) delete rest.method;
  for (const k of ['url', 'to']) {
    const v = rest[k];
    if (typeof v === 'string' && text.includes(v)) delete rest[k];
  }
  if (rest.status_code != null) {
    const status = `[${take('status_code')}]`;
    if (!text.includes(status)) text = `${text} ${status}`.trim();
  }
  if (!text && hasKeys(rest)) return { text: JSON.stringify(rest), extra: null };
  return { text, extra: hasKeys(rest) ? rest : null };
}

/** Lets a long URL wrap after a path or query separator instead of mid-segment. */
const urlWrap = (url: string) => url.split(/(?<=[^:/]\/|[?&])/).map((part, i) => (
  <Fragment key={i}>
    {i > 0 && <wbr />}
    {part}
  </Fragment>
));

function Breadcrumbs({ crumbs }: { crumbs: Breadcrumb[] }) {
  const [all, setAll] = useState(false);
  if (!crumbs.length) return null;
  const shown = all ? crumbs : crumbs.slice(-12);
  return (
    <SectionCard
      title="Breadcrumbs"
      description="What happened before the error, oldest first"
      icon={<Footprints />}
      bodyClassName="p-0"
      actions={
        crumbs.length > shown.length || all ? (
          <Button size="xs" variant="ghost" onClick={() => setAll(!all)}>
            {all ? 'Show recent' : `Show all ${crumbs.length}`}
          </Button>
        ) : undefined
      }
    >
      <table className="w-full text-xs">
        <tbody className="divide-y divide-zinc-800/60">
          {shown.map((c, i) => {
            const { text, extra } = crumbText(c);
            return (
              <tr key={i} className="align-top">
                <td className="w-28 px-4 py-1.5 whitespace-nowrap text-zinc-500">{c.category ?? c.type ?? 'default'}</td>
                <td className={clsx('px-2 py-1.5 wrap-anywhere', CRUMB_TONES[c.level ?? 'info'] ?? 'text-zinc-300')}>
                  {text}
                  {extra && <div className="mt-0.5 font-mono text-[11px] text-zinc-600">{JSON.stringify(extra)}</div>}
                </td>
                <td className="w-24 px-4 py-1.5 text-right whitespace-nowrap text-zinc-600">{c.ts ? new Date(c.ts).toLocaleTimeString() : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------- context

function EventContext({ event }: { event: ErrorEvent }) {
  const tags = Object.entries(event.tags ?? {});
  const contextKeys = Object.keys(event.context ?? {});
  const headers = event.request?.headers ? Object.entries(event.request.headers) : [];
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <SectionCard title="Event" bodyClassName="p-4">
        <DescriptionList
          items={[
            ['Time', formatDateTime(event.ts, { second: '2-digit', year: 'numeric' })],
            ['Service', event.service],
            ['Environment', event.env || '—'],
            ['Release', event.release ?? '—'],
            ['Platform', event.platform ?? '—'],
            ['Level', event.level],
            event.url ? ['URL', <span className="font-mono text-xs wrap-anywhere">{urlWrap(event.url)}</span>] : null,
            event.resource ? ['Resource', <span className="font-mono text-xs wrap-anywhere">{event.resource}</span>] : null,
            event.user ? ['User', [event.user.email, event.user.username, event.user.id].filter(Boolean).join(' · ')] : null,
            event.traceId ? ['Trace', <span className="font-mono text-xs">{event.traceId}</span>] : null,
            ['Fingerprint', <span className="font-mono text-xs wrap-anywhere text-zinc-400">{event.fingerprint}</span>],
          ]}
        />
      </SectionCard>
      <SectionCard title="Tags" bodyClassName="p-4">
        {tags.length ? (
          <div className="flex flex-wrap gap-1.5">
            {tags.map(([k, v]) => (
              <Link
                key={k}
                to={`/errors?q=${encodeURIComponent(`tags.${k}:"${v}"`)}&status=all`}
                className="inline-flex max-w-full overflow-hidden rounded-md border border-zinc-800 font-mono text-[11px] hover:border-zinc-600"
              >
                <span className="bg-zinc-800/60 px-1.5 py-0.5 text-zinc-400">{k}</span>
                <span className="truncate px-1.5 py-0.5 text-zinc-200">{v}</span>
              </Link>
            ))}
          </div>
        ) : (
          <p className="text-xs text-zinc-500">No tags on this event.</p>
        )}
      </SectionCard>
      {event.request && (event.request.url || event.request.method) && (
        <SectionCard title="Request" className="lg:col-span-2" bodyClassName="p-4">
          <div className="mb-2 font-mono text-xs text-zinc-200">
            <span className="text-sky-300">{event.request.method ?? 'GET'}</span> {event.request.url}
          </div>
          {headers.length > 0 && (
            <DescriptionList
              items={headers.map(([k, v]) => [<span className="font-mono text-[11px]">{k}</span>, <span className="font-mono text-[11px] wrap-anywhere">{String(v)}</span>] as [ReactNode, ReactNode])}
            />
          )}
        </SectionCard>
      )}
      {contextKeys.length > 0 && (
        <SectionCard title="Context" className="lg:col-span-2" bodyClassName="p-0">
          {contextKeys.map((k) => (
            <Fragment key={k}>
              <div className="border-b border-zinc-800/60 px-4 pt-2 pb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{k}</div>
              <CodeBlock code={JSON.stringify(event.context[k], null, 2)} className="rounded-none border-0" />
            </Fragment>
          ))}
        </SectionCard>
      )}
    </div>
  );
}
