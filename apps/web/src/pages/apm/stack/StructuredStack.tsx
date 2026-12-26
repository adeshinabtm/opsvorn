// Structured stack traces from `opsvorn.exception.frames`: in-app frames with source context and
// local variables, collapsed library frames, chained causes, links to the repository at the
// deployed revision. Mounted in ErrorDetail (IssueStack) and in the span panel's exception events
// (ExceptionEventStack).
import { clsx } from 'clsx';
import { ArrowDownUp, ChevronDown, ChevronRight, ExternalLink, GitCommitHorizontal, Layers, Lock } from 'lucide-react';
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import type { ErrorFrame, TraceEvent, TraceSpan } from '@shared/apm';
import { CopyButton } from '../../../components/data';
import { Badge, ExternalA } from '../../../components/ui';
import { useTrace } from '../api';
import { PointLink, usePointLinks, type PointLinkFor } from '../../debugger/link';
import { StackTrace } from '../issues';
import { exceptionOf } from '../trace/model';
import {
  FRAMES_ATTRIBUTE,
  displayFile,
  framesOnly,
  latestExceptionFrames,
  packageOf,
  parseFrames,
  type ChainedMarker,
  type CodeOrigin,
  type StackEntry,
  type StackFrame,
} from './frames';
import { HOST_LABELS, fileUrl, repoPath, revisionUrl, rootsFrom, shortRevision, sourceOf, type SourceRef } from './links';

type Order = 'newest' | 'oldest';
const ORDER_KEY = 'opsvorn.stack.order';
const REDACTED = '[redacted]';
const CHAINED = /The above exception was the direct cause|During handling of the above exception|^\s*\[cause\]:|^\s*Caused by:/m;

function useOrder(): [Order, (o: Order) => void] {
  const [order, setOrder] = useState<Order>(() => {
    try {
      return localStorage.getItem(ORDER_KEY) === 'oldest' ? 'oldest' : 'newest';
    } catch {
      return 'newest';
    }
  });
  const set = (o: Order) => {
    setOrder(o);
    try {
      localStorage.setItem(ORDER_KEY, o);
    } catch {
      /* storage disabled */
    }
  };
  return [order, set];
}

/** A frame as displayed: consecutive identical frames (recursion) are merged. */
interface FrameRowData {
  kind: 'frame';
  /** Index of the innermost merged frame in the original (outermost-first) list. */
  index: number;
  frame: StackFrame;
  repeat: number;
  /** Raised the recorded exception (`main`) or one of its chained causes. */
  raised: 'main' | 'cause' | null;
  /** 0 for the oldest chained cause; the recorded exception's frames have the highest number. */
  segment: number;
}

type Row = FrameRowData | { kind: 'omitted'; index: number; count: number } | { kind: 'chained'; index: number; marker: ChainedMarker };

type Group = { kind: 'row'; row: Row } | { kind: 'library'; key: number; rows: FrameRowData[] };

const sameFrame = (a: StackFrame, b: StackFrame) => a.file === b.file && a.line === b.line && a.function === b.function && a.module === b.module;
const hasSource = (f: StackFrame) => f.contextLine !== null || f.preContext.length > 0 || f.postContext.length > 0;
const hasDetail = (f: StackFrame) => hasSource(f) || Boolean(f.locals?.length);

function rowsOf(entries: StackEntry[]): Row[] {
  const rows: Row[] = [];
  let segment = 0;
  entries.forEach((e, index) => {
    const last = rows[rows.length - 1];
    if (e.kind === 'frame') {
      if (last?.kind === 'frame' && sameFrame(last.frame, e)) {
        last.index = index;
        last.frame = e;
        last.repeat++;
      } else rows.push({ kind: 'frame', index, frame: e, repeat: 1, raised: null, segment });
    } else if (e.kind === 'omitted') rows.push({ kind: 'omitted', index, count: e.count });
    else {
      rows.push({ kind: 'chained', index, marker: e });
      segment++;
    }
  });
  // The last frame before each chained marker raised that cause; the very last one, the exception.
  let pending: FrameRowData['raised'] = 'main';
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.kind === 'chained') pending = 'cause';
    else if (r.kind === 'frame' && pending) {
      r.raised = pending;
      pending = null;
    }
  }
  return rows;
}

function linkFor(frame: StackFrame, source: SourceRef | null, roots: readonly string[]): string | null {
  if (!source || !frame.inApp) return null;
  const rel = repoPath(frame.file, frame.path, roots, source.repo.name);
  return rel ? fileUrl(source, rel, frame.line) : null;
}

function HeaderButton({ pressed, onClick, children, title }: { pressed?: boolean; onClick: () => void; children: ReactNode; title?: string }) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={pressed}
      onClick={onClick}
      className={clsx('inline-flex shrink-0 cursor-pointer items-center gap-1 hover:text-zinc-200 [&_svg]:size-3', pressed && 'text-zinc-200')}
    >
      {children}
    </button>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Renders `text` with soft line breaks after each `sep`, so paths and dotted names wrap at their separators; `<wbr>` is not copied with the text. */
function Breakable({ text, sep }: { text: string; sep: '/' | '.' }) {
  const parts = text.split(sep);
  return (
    <>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {part}
          {i < parts.length - 1 && (
            <>
              {sep}
              <wbr />
            </>
          )}
        </Fragment>
      ))}
    </>
  );
}

/**
 * Structured stack trace. `entries` are outermost call first (the last frame raised the exception),
 * as parsed by `parseFrames`; `stack` is the raw text, used for Copy and the Raw view. The
 * `openCount` innermost in-app frames of the recorded exception start with source and locals open.
 */
export function StructuredStack({
  entries,
  stack,
  header,
  source,
  pointFor,
  openCount = 2,
  className,
}: {
  entries: StackEntry[];
  stack: string | null | undefined;
  header?: string | null;
  source: SourceRef | null;
  /** Links from a line to the live debugger. */
  pointFor?: PointLinkFor;
  openCount?: number;
  className?: string;
}) {
  const [order, setOrder] = useOrder();
  const [raw, setRaw] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [opened, setOpened] = useState<ReadonlySet<number> | null>(null);

  const rows = useMemo(() => rowsOf(entries), [entries]);
  const frames = useMemo(() => framesOnly(entries), [entries]);
  const roots = useMemo(() => rootsFrom(frames), [frames]);
  const inAppCount = frames.filter((f) => f.inApp).length;
  const chainedCount = rows.filter((r) => r.kind === 'chained').length;
  const defaultOpen = useMemo(() => {
    const main = rows.filter((r): r is FrameRowData => r.kind === 'frame' && r.segment === chainedCount);
    const app = main.filter((r) => r.frame.inApp && hasDetail(r.frame));
    const picked = app.length ? app.slice(-openCount) : main.filter((r) => r.raised === 'main' && hasDetail(r.frame));
    return new Set(picked.map((r) => r.index));
  }, [rows, openCount, chainedCount]);
  const open = opened ?? defaultOpen;
  const toggle = (index: number) => {
    const next = new Set(open);
    if (!next.delete(index)) next.add(index);
    setOpened(next);
  };

  const groups = useMemo(() => {
    const display = order === 'newest' ? [...rows].reverse() : rows;
    const out: Group[] = [];
    let run: FrameRowData[] = [];
    const flush = () => {
      if (run.length >= 2 && inAppCount > 0) out.push({ kind: 'library', key: Math.min(...run.map((r) => r.index)), rows: run });
      else run.forEach((row) => out.push({ kind: 'row', row }));
      run = [];
    };
    for (const row of display) {
      // Frames that raised stay visible even when they are library code.
      if (row.kind === 'frame' && !row.frame.inApp && !row.raised) run.push(row);
      else {
        flush();
        out.push({ kind: 'row', row });
      }
    }
    flush();
    return out;
  }, [rows, order, inAppCount]);
  const collapsible = groups.some((g) => g.kind === 'library');
  const hasLocals = frames.some((f) => f.locals?.length);
  const chainedHint = chainedCount === 0 && Boolean(stack && CHAINED.test(stack));

  const renderRow = (row: Row) => {
    if (row.kind === 'omitted')
      return (
        <div key={row.index} className="px-3 py-1 text-center text-[11px] text-zinc-500 italic">
          {plural(row.count, 'frame')} omitted
        </div>
      );
    if (row.kind === 'chained') return <ChainDivider key={row.index} marker={row.marker} order={order} />;
    const point = (row.frame.inApp && pointFor?.(row.frame.path ?? row.frame.file, row.frame.line)) || null;
    return <FrameRow key={row.index} row={row} open={open.has(row.index)} onToggle={() => toggle(row.index)} href={linkFor(row.frame, source, roots)} point={point} />;
  };

  return (
    <div className={clsx('overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/70', className)}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-zinc-800/80 px-3 py-1.5 text-[11px] text-zinc-500">
        {header && <span className="min-w-0 flex-1 basis-48 truncate font-medium text-zinc-300">{header}</span>}
        <span className={clsx('shrink-0', !header && 'mr-auto')}>
          {plural(frames.length, 'frame')} · {inAppCount} in-app
          {chainedCount > 0 && ` · ${plural(chainedCount, 'chained exception')}`}
        </span>
        {!raw && (
          <HeaderButton onClick={() => setOrder(order === 'newest' ? 'oldest' : 'newest')} title="Change the frame order">
            <ArrowDownUp />
            {order === 'newest' ? 'Newest first' : 'Oldest first'}
          </HeaderButton>
        )}
        {!raw && collapsible && (
          <HeaderButton pressed={showAll} onClick={() => setShowAll((v) => !v)}>
            <Layers />
            Show all frames
          </HeaderButton>
        )}
        {stack && (
          <HeaderButton pressed={raw} onClick={() => setRaw((r) => !r)}>
            Raw
          </HeaderButton>
        )}
        {stack && <CopyButton text={stack} label="Copy" size="xs" />}
      </div>

      {raw ? (
        <pre className="max-h-[32rem] overflow-auto px-3 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre text-zinc-300">{stack}</pre>
      ) : (
        <div className="divide-y divide-zinc-800/60 text-[12px]">
          {groups.map((g) => {
            if (g.kind === 'row') return renderRow(g.row);
            if (showAll || expanded.has(g.key)) return <Fragment key={`lib-${g.key}`}>{g.rows.map(renderRow)}</Fragment>;
            const count = g.rows.reduce((n, r) => n + r.repeat, 0);
            const packages = [...new Set(g.rows.map((r) => packageOf(r.frame)).filter(Boolean))];
            return (
              <button
                key={`lib-${g.key}`}
                type="button"
                onClick={() => setExpanded((s) => new Set(s).add(g.key))}
                className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-1 text-left text-[11px] text-zinc-500 hover:bg-zinc-900 hover:text-zinc-300"
              >
                <ChevronRight className="size-3.5 shrink-0" />
                <span className="shrink-0">{plural(count, 'library frame')}</span>
                {packages.length > 0 && (
                  <span className="min-w-0 truncate font-mono text-zinc-600">
                    {packages.slice(0, 4).join(', ')}
                    {packages.length > 4 ? ', …' : ''}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {(source || inAppCount > 0 || hasLocals || chainedHint) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-zinc-800/80 px-3 py-1.5 text-[11px] text-zinc-500">
          {source ? <SourceLabel source={source} /> : inAppCount > 0 ? <span>Set OPSVORN_GIT_REPOSITORY_URL and OPSVORN_GIT_COMMIT_SHA to link frames to your repository.</span> : null}
          {hasLocals && (
            <span className="inline-flex items-center gap-1">
              <Lock className="size-3 shrink-0" />
              Locals are snapshots taken when the error was recorded; long values are truncated and sensitive names redacted.
            </span>
          )}
          {chainedHint && !raw && (
            <button type="button" className="cursor-pointer text-accent-300 hover:underline" onClick={() => setRaw(true)}>
              This error has a chained cause: see the raw trace
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ChainDivider({ marker, order }: { marker: ChainedMarker; order: Order }) {
  const exception = <span className="font-mono wrap-anywhere text-rose-300">{marker.exception ?? 'An earlier exception'}</span>;
  const cause = marker.relation === 'cause';
  return (
    <div className="bg-zinc-900/80 px-3 py-1.5 text-[11.5px] text-zinc-400">
      {order === 'newest' ? (
        <>
          {cause ? 'Caused by ' : 'Raised while handling '}
          {exception}
        </>
      ) : (
        <>
          {exception}
          {cause ? ' was the direct cause of the exception below' : ' was being handled when the exception below was raised'}
        </>
      )}
    </div>
  );
}

function SourceLabel({ source }: { source: SourceRef }) {
  const rev = revisionUrl(source);
  const short = shortRevision(source.revision);
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <GitCommitHorizontal className="size-3.5 shrink-0" />
      <span className="shrink-0">{HOST_LABELS[source.repo.host]}</span>
      <ExternalA href={source.repo.url} className="truncate">
        {source.repo.name}
      </ExternalA>
      <span>@</span>
      {rev ? (
        <ExternalA href={rev} className="font-mono">
          {short}
        </ExternalA>
      ) : (
        <span className="font-mono text-zinc-400">{short}</span>
      )}
    </span>
  );
}

function FrameRow({ row, open, onToggle, href, point }: { row: FrameRowData; open: boolean; onToggle: () => void; href: string | null; point: string | null }) {
  const { frame, repeat, raised } = row;
  const detail = hasDetail(frame);
  const where = frame.inApp ? (frame.path ?? frame.file ?? '<unknown>') : displayFile(frame.file);
  const position = frame.line !== null ? `:${frame.line}${frame.column !== null ? `:${frame.column}` : ''}` : '';
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className={clsx('border-l-2', frame.inApp ? 'border-accent-500/70 bg-accent-500/[0.04]' : 'border-transparent')}>
      <div className="flex items-start gap-2 px-2.5 py-1">
        <button
          type="button"
          onClick={detail ? onToggle : undefined}
          aria-expanded={detail ? open : undefined}
          disabled={!detail}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 text-left disabled:cursor-default"
        >
          {detail ? <Chevron className="mt-0.5 size-3.5 shrink-0 text-zinc-500" /> : <span className="size-3.5 shrink-0" />}
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 font-mono">
            <span className={clsx('wrap-anywhere', frame.inApp ? 'font-medium text-zinc-100' : 'text-zinc-400')}>
              <Breakable text={frame.function ?? '<anonymous>'} sep="." />
            </span>
            <span className={clsx('wrap-anywhere', frame.inApp ? 'text-zinc-400' : 'text-zinc-500')} title={frame.file ?? undefined}>
              <Breakable text={where} sep="/" />
              {position}
            </span>
          </span>
        </button>
        {repeat > 1 && (
          <Badge tone="slate" title={`${repeat} identical consecutive frames`}>
            ×{repeat}
          </Badge>
        )}
        {raised && (
          <Badge tone={raised === 'main' ? 'rose' : 'slate'} title={raised === 'main' ? 'The recorded exception was raised in this frame' : 'A chained exception was raised in this frame'}>
            raised here
          </Badge>
        )}
        {point && <PointLink to={point} className="mt-0.5 shrink-0 text-zinc-500 hover:text-accent-300" />}
        {href && (
          <a href={href} target="_blank" rel="noreferrer noopener" title="Open the source at the deployed revision" className="mt-0.5 shrink-0 text-zinc-500 hover:text-accent-300">
            <ExternalLink className="size-3.5" />
            <span className="sr-only">Open source</span>
          </a>
        )}
      </div>
      {open && detail && (
        <div className="space-y-2 px-2.5 pb-2.5 pl-7">
          {hasSource(frame) ? <SourceContext frame={frame} /> : <div className="text-[11px] text-zinc-500">Source is not available for this frame.</div>}
          {frame.locals && frame.locals.length > 0 && <Locals locals={frame.locals} />}
        </div>
      )}
    </div>
  );
}

/** Leading whitespace shared by all non-blank lines (so deeply nested code is not pushed off screen). */
function commonIndent(lines: string[]): number {
  let min = Infinity;
  for (const l of lines) {
    if (!l.trim()) continue;
    min = Math.min(min, l.length - l.trimStart().length);
  }
  return Number.isFinite(min) ? min : 0;
}

function SourceContext({ frame }: { frame: StackFrame }) {
  const lines = [...frame.preContext, frame.contextLine ?? '', ...frame.postContext];
  const errorAt = frame.preContext.length;
  const first = frame.line !== null ? frame.line - frame.preContext.length : null;
  const indent = commonIndent(lines);
  return (
    <div className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 py-1 font-mono text-[11.5px] leading-[1.6]">
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((l, i) => (
            <tr key={i} className={i === errorAt ? 'bg-rose-500/[0.12]' : undefined} aria-current={i === errorAt ? 'true' : undefined}>
              <td
                className={clsx(
                  'tabular w-0 border-l-2 pr-3 pl-2 text-right align-top whitespace-nowrap select-none',
                  i === errorAt ? 'border-rose-400 text-rose-300' : 'border-transparent text-zinc-600',
                )}
              >
                {first !== null && first + i > 0 ? first + i : ''}
              </td>
              <td className={clsx('pr-3 whitespace-pre', i === errorAt ? 'text-zinc-50' : 'text-zinc-400')}>{l.slice(indent) || ' '}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Locals({ locals }: { locals: Array<[string, string]> }) {
  return (
    <div className="overflow-hidden rounded-md border border-zinc-800">
      <div className="border-b border-zinc-800 bg-zinc-900/60 px-2 py-1 text-[10px] font-medium tracking-wide text-zinc-500 uppercase">Local variables</div>
      <dl className="divide-y divide-zinc-800/50 font-mono text-[11.5px]">
        {locals.map(([name, value]) => (
          <div key={name} className="grid grid-cols-[minmax(4rem,max-content)_minmax(0,1fr)] gap-x-3 px-2 py-0.5">
            <dt className="max-w-48 wrap-anywhere text-sky-300">{name}</dt>
            <dd className="wrap-anywhere whitespace-pre-wrap text-zinc-300">
              {value === REDACTED ? (
                <span className="inline-flex items-center gap-1 text-zinc-500 italic">
                  <Lock className="size-3" />
                  redacted
                </span>
              ) : (
                value
              )}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// ------------------------------------------------------------------------------------- mounts

/**
 * Error issue stack: the structured frames of the sample occurrence's exception event (loaded with
 * its trace), else the raw stack with the server's frame classification.
 */
export function IssueStack({
  traceId,
  spanId,
  stack,
  frames,
  header,
}: {
  traceId?: string | null;
  spanId?: string | null;
  stack: string;
  frames: ErrorFrame[];
  header: string | null;
}) {
  if (!traceId || !spanId) return <StackTrace stack={stack} frames={frames} header={header} />;
  return <IssueTraceStack traceId={traceId} spanId={spanId} stack={stack} frames={frames} header={header} />;
}

function IssueTraceStack({ traceId, spanId, stack, frames, header }: { traceId: string; spanId: string; stack: string; frames: ErrorFrame[]; header: string | null }) {
  const q = useTrace(traceId);
  const span = q.data?.spans.find((s) => s.spanId === spanId) ?? null;
  const structured = useMemo(() => (span ? latestExceptionFrames(span.events) : null), [span]);
  const source = useMemo(() => (span ? sourceOf(span.resourceAttributes, span.attributes) : null), [span]);
  const pointFor = usePointLinks(span?.service, span?.env);
  if (q.isLoading)
    return (
      <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/70" aria-busy="true">
        <div className="flex items-center gap-2 border-b border-zinc-800/80 px-3 py-1.5 text-[11px] text-zinc-500">
          {header && <span className="min-w-0 truncate font-medium text-zinc-300">{header}</span>}
          <span className="ml-auto shrink-0">Loading frames…</span>
        </div>
        <div className="space-y-2 p-3">
          {[72, 58, 64].map((w) => (
            <div key={w} className="h-3 animate-pulse rounded bg-zinc-800/70" style={{ width: `${w}%` }} />
          ))}
        </div>
      </div>
    );
  if (!structured) return <StackTrace stack={stack} frames={frames} header={header} />;
  return <StructuredStack entries={structured} stack={stack} header={header} source={source} pointFor={pointFor} />;
}

/** An exception event in the span panel: structured when the SDK sent frames, raw otherwise. */
export function ExceptionEventStack({ event, span }: { event: TraceEvent; span: TraceSpan }) {
  const ex = exceptionOf(event);
  const entries = useMemo(() => parseFrames(event.attributes[FRAMES_ATTRIBUTE]), [event]);
  const pointFor = usePointLinks(entries && span.service, span.env);
  if (entries) return <StructuredStack entries={entries} stack={ex?.stack} source={sourceOf(span.resourceAttributes, span.attributes)} pointFor={pointFor} openCount={1} />;
  return ex?.stack ? <StackTrace stack={ex.stack} /> : null;
}

/** `code.function` and its `file:line`, linked to the repository when the span's resource names one. */
export function CodeOriginLink({ origin, source }: { origin: CodeOrigin; source: SourceRef | null }) {
  const rel = source ? repoPath(origin.file, origin.path, [], source.repo.name) : null;
  const href = source && rel ? fileUrl(source, rel, origin.line) : null;
  const file = origin.path ?? origin.file;
  const where = file ? `${file}${origin.line !== null ? `:${origin.line}` : ''}` : null;
  const qualified = origin.namespace && origin.function && !origin.function.startsWith(`${origin.namespace}.`);
  return (
    <span className="inline-flex min-w-0 flex-col gap-0.5">
      {origin.function && (
        <span className="font-mono wrap-anywhere">
          {qualified && (
            <span className="text-zinc-500">
              <Breakable text={`${origin.namespace}.`} sep="." />
            </span>
          )}
          <span className="text-zinc-100">
            <Breakable text={origin.function} sep="." />
          </span>
        </span>
      )}
      {where &&
        (href ? (
          <ExternalA href={href} className="font-mono text-[11px] wrap-anywhere">
            <Breakable text={where} sep="/" />
            <ExternalLink className="ml-1 inline size-3 align-[-2px]" />
          </ExternalA>
        ) : (
          <span className="font-mono text-[11px] wrap-anywhere text-zinc-500" title={origin.file ?? undefined}>
            <Breakable text={where} sep="/" />
          </span>
        ))}
    </span>
  );
}
