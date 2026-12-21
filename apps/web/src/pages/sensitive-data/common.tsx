// Shared parts of the sensitive data pages: the area header, action badges and match highlighting.
import {
  SDS_ACTION_INFO,
  SDS_EVENT_TAG,
  SDS_LIBRARY_BY_ID,
  type SdsAction,
  type SdsLibraryEntry,
  type SdsRuleInput,
  type SdsScanMatch,
  type SdsTargets,
  sdsRuleQuery,
} from '@shared/pipelines';
import { formatSearchTerm } from '@shared/search';
import { clsx } from 'clsx';
import { BarChart3, BookOpen, EyeOff, Hash, ListChecks, type LucideIcon, ScanSearch, Tag, Workflow } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Badge, ButtonLink, type BadgeTone } from '../../components/ui';

export type SdsTab = 'rules' | 'library' | 'scanner' | 'findings';

export const SDS_TABS: Array<{ value: SdsTab; label: string; icon: LucideIcon }> = [
  { value: 'rules', label: 'Rules', icon: ListChecks },
  { value: 'library', label: 'Library', icon: BookOpen },
  { value: 'scanner', label: 'Scanner', icon: ScanSearch },
  { value: 'findings', label: 'Findings', icon: BarChart3 },
];

export const isSdsTab = (v: string | null): v is SdsTab => SDS_TABS.some((t) => t.value === v);

/** Link to a tab, keeping the time range. */
export function useSdsHref() {
  const [params] = useSearchParams();
  return (tab: SdsTab, extra: Record<string, string> = {}) => {
    const next = new URLSearchParams();
    for (const k of ['t', 'from', 'to']) {
      const v = params.get(k);
      if (v) next.set(k, v);
    }
    if (tab !== 'rules') next.set('tab', tab);
    for (const [k, v] of Object.entries(extra)) next.set(k, v);
    const s = next.toString();
    return `/sensitive-data${s ? `?${s}` : ''}`;
  };
}

export function SdsHeader({ tab, actions, children }: { tab: SdsTab; actions?: ReactNode; children?: ReactNode }) {
  const href = useSdsHref();
  return (
    <div className="mb-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
        <div className="flex min-h-10 items-center gap-2 pb-2">
          <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
            <EyeOff className="size-4" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Sensitive data scanner</h1>
        </div>
        <nav className="flex items-center gap-1 self-end overflow-x-auto" aria-label="Sensitive data views">
          {SDS_TABS.map((t) => {
            const active = t.value === tab;
            return (
              <Link
                key={t.value}
                to={href(t.value)}
                aria-current={active ? 'page' : undefined}
                className={clsx(
                  '-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-[13px] font-medium transition-colors',
                  active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
                )}
              >
                <t.icon className="size-3.5" />
                {t.label}
              </Link>
            );
          })}
        </nav>
        <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">
          {actions}
          <ButtonLink to="/pipelines" size="sm" variant="ghost" icon={<Workflow />}>
            Data pipelines
          </ButtonLink>
        </div>
      </div>
      {children}
    </div>
  );
}

export const ACTION_TONE: Record<SdsAction, BadgeTone> = { redact: 'rose', mask: 'amber', hash: 'sky', tag: 'violet' };

export const ACTION_ICON: Record<SdsAction, LucideIcon> = { redact: EyeOff, mask: EyeOff, hash: Hash, tag: Tag };

export function ActionBadge({ action, className }: { action: SdsAction; className?: string }) {
  const Icon = ACTION_ICON[action];
  return (
    <Badge tone={ACTION_TONE[action]} icon={<Icon />} title={SDS_ACTION_INFO[action].description} className={className}>
      {SDS_ACTION_INFO[action].label}
    </Badge>
  );
}

/** What the action does, in a few words: "→ [REDACTED_SSN]", "keep last 4". */
export function actionDetail(rule: Pick<SdsRuleInput, 'action' | 'replacement' | 'maskKeep'>): string {
  switch (rule.action) {
    case 'redact':
      return `→ ${rule.replacement || '(empty)'}`;
    case 'mask':
      return rule.maskKeep ? `keep last ${rule.maskKeep}` : 'mask all';
    case 'hash':
      return '→ sha256:…';
    default:
      return 'value kept';
  }
}

export function targetsSummary(t: SdsTargets): string {
  const parts: string[] = [];
  if (t.message) parts.push('message');
  if (t.attributes === 'all') parts.push('all attributes');
  else if (t.attributes === 'paths') parts.push(t.paths.length === 1 ? `@${t.paths[0]}` : `${t.paths.length} attributes`);
  if (t.tags) parts.push('tags');
  return parts.join(', ') || 'nothing';
}

export const libraryEntry = (id: string | null | undefined): SdsLibraryEntry | undefined => (id ? SDS_LIBRARY_BY_ID[id] : undefined);

/** The rule's pattern: its library entry, or the custom regex. */
export function PatternLabel({ rule, className }: { rule: Pick<SdsRuleInput, 'libraryId' | 'pattern'>; className?: string }) {
  const lib = libraryEntry(rule.libraryId);
  if (lib)
    return (
      <span className={clsx('inline-flex min-w-0 items-center gap-1 text-zinc-400', className)}>
        <BookOpen className="size-3 shrink-0 text-zinc-500" />
        <span className="truncate">{lib.name}</span>
      </span>
    );
  return (
    <code className={clsx('min-w-0 truncate rounded bg-zinc-900 px-1.5 py-px font-mono text-[11px] text-zinc-300', className)} title={rule.pattern}>
      /{rule.pattern}/
    </code>
  );
}

/** A relative range such as "1d", or absolute epoch-ms bounds. */
export type LogsRange = string | { from: number; to: number };

function logsHref(q: string, range: LogsRange): string {
  const p = new URLSearchParams({ q });
  if (typeof range === 'string') p.set('t', range);
  else {
    p.set('from', String(Math.floor(range.from)));
    p.set('to', String(Math.ceil(range.to)));
  }
  return `/logs?${p.toString()}`;
}

/** Logs explorer link for the events a rule matched. */
export const ruleLogsHref = (name: string, range: LogsRange = '1d') => logsHref(sdsRuleQuery(name), range);

/** Logs explorer link for every event with a finding, optionally narrowed by `field:value`. */
export const findingsLogsHref = (range: LogsRange = '1d', field?: string, value?: string) =>
  logsHref(field && value !== undefined ? `${SDS_EVENT_TAG}:* ${formatSearchTerm(field, value)}` : `${SDS_EVENT_TAG}:*`, range);

// One color per rule in highlighted text (full class names so Tailwind keeps them).
const MARK_COLORS = [
  'bg-rose-500/20 text-rose-100 ring-rose-400/40',
  'bg-amber-500/20 text-amber-100 ring-amber-400/40',
  'bg-sky-500/20 text-sky-100 ring-sky-400/40',
  'bg-violet-500/25 text-violet-100 ring-violet-400/40',
  'bg-emerald-500/20 text-emerald-100 ring-emerald-400/40',
  'bg-fuchsia-500/20 text-fuchsia-100 ring-fuchsia-400/40',
  'bg-orange-500/20 text-orange-100 ring-orange-400/40',
  'bg-teal-500/20 text-teal-100 ring-teal-400/40',
];

export const DOT_COLORS = ['bg-rose-400', 'bg-amber-400', 'bg-sky-400', 'bg-violet-400', 'bg-emerald-400', 'bg-fuchsia-400', 'bg-orange-400', 'bg-teal-400'];

/** A stable color index per rule, in order of first appearance. */
export function ruleColors(matches: SdsScanMatch[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of matches) {
    const key = m.ruleId ?? m.ruleName;
    if (!out.has(key)) out.set(key, out.size % MARK_COLORS.length);
  }
  return out;
}

/**
 * Text with the matches marked: `side="input"` marks the original values, `side="output"` the
 * replacements. Matches never overlap (the scanner skips overlapping hits).
 */
export function HighlightedText({
  text,
  matches,
  side,
  colors,
  className,
}: {
  text: string;
  matches: SdsScanMatch[];
  side: 'input' | 'output';
  colors?: Map<string, number>;
  className?: string;
}) {
  const palette = colors ?? ruleColors(matches);
  const parts: ReactNode[] = [];
  let pos = 0;
  const sorted = [...matches].sort((a, b) => (side === 'input' ? a.start - b.start : a.outStart - b.outStart));
  sorted.forEach((m, i) => {
    const start = side === 'input' ? m.start : m.outStart;
    const end = side === 'input' ? m.end : m.outEnd;
    if (start < pos || end > text.length) return;
    if (start > pos) parts.push(<Fragment key={`t${i}`}>{text.slice(pos, start)}</Fragment>);
    parts.push(
      <mark
        key={`m${i}`}
        title={m.ruleName}
        className={clsx('rounded-sm px-px ring-1 ring-inset', MARK_COLORS[palette.get(m.ruleId ?? m.ruleName) ?? 0])}
      >
        {text.slice(start, end)}
      </mark>,
    );
    pos = end;
  });
  if (pos < text.length) parts.push(<Fragment key="rest">{text.slice(pos)}</Fragment>);
  return <pre className={clsx('font-mono text-[12px] leading-relaxed break-all whitespace-pre-wrap text-zinc-300', className)}>{parts}</pre>;
}

/** Library example with what the pattern finds marked (the browser runs the regex; validators are not applied). */
export function LibraryExample({ entry, className }: { entry: SdsLibraryEntry; className?: string }) {
  const ranges: Array<[number, number]> = [];
  try {
    const re = new RegExp(entry.pattern, `gd${entry.flags ?? ''}`);
    let m: RegExpExecArray | null;
    while ((m = re.exec(entry.example)) !== null && ranges.length < 20) {
      if (!m[0]) {
        re.lastIndex++;
        continue;
      }
      const span = entry.group ? m.indices?.[entry.group] : ([m.index, m.index + m[0].length] as [number, number]);
      if (span) ranges.push([span[0], span[1]]);
    }
  } catch {
    // An engine without some regex feature: show the example unmarked.
  }
  const parts: ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([start, end], i) => {
    if (start < pos) return;
    if (start > pos) parts.push(<Fragment key={`t${i}`}>{entry.example.slice(pos, start)}</Fragment>);
    parts.push(
      <mark key={`m${i}`} className="rounded-sm bg-violet-500/25 px-px text-violet-100 ring-1 ring-violet-400/40 ring-inset">
        {entry.example.slice(start, end)}
      </mark>,
    );
    pos = end;
  });
  if (pos < entry.example.length) parts.push(<Fragment key="rest">{entry.example.slice(pos)}</Fragment>);
  return (
    <pre className={clsx('rounded-md border border-zinc-800 bg-zinc-950/70 px-2.5 py-2 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-zinc-400', className)}>
      {parts}
    </pre>
  );
}
