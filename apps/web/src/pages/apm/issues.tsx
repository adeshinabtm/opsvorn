import { clsx } from 'clsx';
import { Bug, ChevronRight, RotateCcw } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import type { ApmErrorIssue, ErrorFrame, ErrorIssueStatus } from '@shared/apm';
import { CopyButton, Table, TD, TH, THead, TR } from '../../components/data';
import { Avatar, Badge, type BadgeTone } from '../../components/ui';
import { formatCompact, relativeTime, pluralize } from '../../lib/format';
import { ServiceChip, Sparkline, useApmLink } from './util';

export const ISSUE_STATUS: Record<ErrorIssueStatus, { label: string; tone: BadgeTone }> = {
  open: { label: 'Open', tone: 'rose' },
  resolved: { label: 'Resolved', tone: 'emerald' },
  ignored: { label: 'Ignored', tone: 'slate' },
};

export function IssueStatusBadge({ status }: { status: ErrorIssueStatus }) {
  const s = ISSUE_STATUS[status];
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

export function RegressionBadge({ at }: { at: number | null }) {
  if (!at) return null;
  return (
    <Badge tone="orange" icon={<RotateCcw />} title={`Regressed ${relativeTime(at)}`}>
      Regression
    </Badge>
  );
}

/** Error issues with occurrence sparklines; rows open the issue page. */
export function IssueTable({ issues, showService = true, showStatus = false }: { issues: ApmErrorIssue[]; showService?: boolean; showStatus?: boolean }) {
  const navigate = useNavigate();
  const link = useApmLink();
  return (
    <Table>
      <THead>
        <TH>Issue</TH>
        {showService && <TH>Service</TH>}
        <TH>Occurrences</TH>
        <TH priority={3} className="text-right">First seen</TH>
        <TH className="text-right">Last seen</TH>
        <TH className="w-10" />
      </THead>
      <tbody>
        {issues.map((i) => (
          <TR key={i.id} onClick={() => navigate(link(`/apm/errors/${i.id}`))}>
            <TD className="max-w-[34rem]">
              <div className="flex min-w-0 items-center gap-2 max-sm:flex-wrap max-sm:gap-y-0.5">
                <span title={i.errorType ?? undefined} className="flex shrink-0 items-center gap-2 font-medium text-zinc-100">
                  <Bug className={clsx('size-3.5 shrink-0', i.status === 'open' ? 'text-rose-400' : 'text-zinc-500')} />
                  <span className="truncate">{i.errorType ?? 'Error'}</span>
                </span>
                <span className="truncate text-zinc-400">{i.message}</span>
              </div>
              <div className="mt-1 flex min-w-0 items-center gap-2 max-sm:flex-wrap sm:pl-5.5">
                {i.culprit && <span className="truncate font-mono text-[11px] text-zinc-500">{i.culprit}</span>}
                {showStatus && <IssueStatusBadge status={i.status} />}
                <RegressionBadge at={i.regressedAt} />
              </div>
            </TD>
            {showService && (
              <TD className="max-w-44 text-zinc-300">
                <ServiceChip service={i.service} />
                {i.env && <div className="mt-0.5 text-[11px] text-zinc-500">env:{i.env}</div>}
              </TD>
            )}
            <TD>
              <div className="flex items-center gap-3">
                <Sparkline points={i.sparkline} color="#fb7185" width={88} />
                <div className="tabular leading-tight">
                  <div className="text-zinc-200">{formatCompact(i.countInRange)}</div>
                  <div className="text-[11px] text-zinc-500">{formatCompact(i.count)} total</div>
                </div>
              </div>
            </TD>
            <TD priority={3} className="text-right text-xs whitespace-nowrap text-zinc-500">{relativeTime(i.firstSeen)}</TD>
            <TD className="text-right text-xs whitespace-nowrap text-zinc-400">{relativeTime(i.lastSeen)}</TD>
            <TD>{i.assignee ? <Avatar name={i.assignee.name} size="xs" /> : null}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

// ------------------------------------------------------------------------------------------ stacks

const LIBRARY_HINTS = [
  'node_modules',
  'site-packages',
  'dist-packages',
  '/usr/lib/',
  '/usr/local/lib/',
  'node:internal',
  '(internal/',
  '(node:',
  '<anonymous>',
  'java.',
  'javax.',
  'jdk.',
  'sun.',
  'kotlin.',
  'scala.',
  'runtime/',
  '/vendor/',
  '/gems/',
  'System.',
  'Microsoft.',
];

/** Client-side frame classification for raw stacks (span exception events); leading message lines are dropped. */
export function framesFromStack(stack: string): ErrorFrame[] {
  const lines = stack
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const isFrame = (t: string) => /^(at |File "|#\d+ |in )/.test(t) || /\(.*:\d+(:\d+)?\)$/.test(t) || /^\S+\.\w+:\d+/.test(t);
  const first = lines.findIndex(isFrame);
  const frame = (raw: string, inApp: boolean): ErrorFrame => ({ raw, fn: null, file: null, line: null, inApp });
  if (first < 0) return lines.map((raw) => frame(raw, true));
  return lines.slice(first).map((raw) => frame(raw, isFrame(raw) && !LIBRARY_HINTS.some((h) => raw.includes(h))));
}

/**
 * Stack trace with in-app frames emphasised and runs of library frames collapsed.
 * `frames` come from the server's parser; when absent the raw stack is classified here.
 */
export function StackTrace({ stack, frames, header, className }: { stack: string | null | undefined; frames?: ErrorFrame[]; header?: string | null; className?: string }) {
  const list = useMemo(() => (frames?.length ? frames : stack ? framesFromStack(stack) : []), [frames, stack]);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [raw, setRaw] = useState(false);
  if (!stack && !list.length) return <div className="text-xs text-zinc-500">No stack trace was recorded.</div>;

  // Groups: in-app frames individually, consecutive library frames as one collapsible group.
  const groups: Array<{ start: number; frames: ErrorFrame[]; lib: boolean }> = [];
  list.forEach((f, i) => {
    const lib = !f.inApp;
    const last = groups[groups.length - 1];
    if (last && last.lib && lib) last.frames.push(f);
    else groups.push({ start: i, frames: [f], lib });
  });
  const inApp = list.filter((f) => f.inApp).length;

  return (
    <div className={clsx('overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/70', className)}>
      <div className="flex items-center gap-2 border-b border-zinc-800/80 px-3 py-1.5 text-[11px] text-zinc-500">
        {header && <span className="min-w-0 truncate font-medium text-zinc-300">{header}</span>}
        <span className="ml-auto shrink-0">
          {pluralize(list.length, 'frame')} · {inApp} in-app
        </span>
        <button type="button" className="cursor-pointer hover:text-zinc-200" onClick={() => setRaw((r) => !r)}>
          {raw ? 'Formatted' : 'Raw'}
        </button>
        {stack && <CopyButton text={stack} label="Copy" size="xs" />}
      </div>
      {raw ? (
        <pre className="max-h-[28rem] overflow-auto px-3 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre text-zinc-300">{stack}</pre>
      ) : (
        <div className="max-h-[28rem] overflow-auto py-1 font-mono text-[11.5px] leading-relaxed">
          {groups.map((g) => {
            const collapsed = g.lib && g.frames.length > 2 && !expanded.has(g.start) && inApp > 0;
            if (collapsed)
              return (
                <button
                  key={g.start}
                  type="button"
                  onClick={() => setExpanded((s) => new Set(s).add(g.start))}
                  className="flex w-full cursor-pointer items-center gap-1 px-3 py-0.5 text-left text-zinc-600 hover:bg-zinc-900 hover:text-zinc-400"
                >
                  <ChevronRight className="size-3" />
                  {g.frames.length} library frames
                </button>
              );
            return (
              <Fragment key={g.start}>
                {g.frames.map((f, j) => (
                  <div
                    key={j}
                    className={clsx(
                      'border-l-2 px-3 py-px whitespace-pre-wrap break-all',
                      f.inApp ? 'border-accent-500/70 bg-accent-500/[0.04] text-zinc-100' : 'border-transparent text-zinc-500',
                    )}
                  >
                    {f.raw}
                  </div>
                ))}
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}
