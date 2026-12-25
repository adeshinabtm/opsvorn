import { clsx } from 'clsx';
import {
  AlertTriangle,
  ArrowDownUp,
  Ban,
  Binary,
  Bot,
  Braces,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  CircleDollarSign,
  ClipboardCheck,
  FileSearch,
  Fingerprint,
  KeyRound,
  Link2,
  ListTodo,
  MessageSquareText,
  Scissors,
  ShieldAlert,
  ShieldCheck,
  Timer,
  Workflow,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useMemo, type ReactNode } from 'react';
import { NavLink, useSearchParams } from 'react-router';
import { formatUsd, LLM_FLAG_INFO, LLM_KIND_LABELS, type LlmCheckDetail, type LlmFilters, type LlmFlag, type LlmSpanKind } from '@shared/llm';
import { SectionNav } from '../../components/data';
import { Select } from '../../components/form';
import type { TimeRangeState } from '../../components/timerange';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { formatCompact, formatNumber, pluralize } from '../../lib/format';
import { useLlmFilterOptions } from './api';

/** Default time range of the LLM pages (LLM traffic is sparse next to HTTP traffic). */
export const LLM_RANGE = '1d';

// ------------------------------------------------------------------------------------------ url state

const KEEP = ['t', 'from', 'to', 'app', 'env'] as const;

/** Links that keep the time range and the app / environment filters. */
export function useLlmLink() {
  const [params] = useSearchParams();
  return useCallback(
    (path: string, extra: Record<string, string | number | null | undefined> = {}) => {
      const next = new URLSearchParams();
      for (const k of KEEP) {
        const v = params.get(k);
        if (v) next.set(k, v);
      }
      for (const [k, v] of Object.entries(extra)) {
        if (v === null || v === undefined || v === '') next.delete(k);
        else next.set(k, String(v));
      }
      const qs = next.toString();
      return qs ? `${path}?${qs}` : path;
    },
    [params],
  );
}

/** The app and environment filters shared by all LLM pages (`?app=` and `?env=`). */
export function useLlmFilters() {
  const [params, setParams] = useSearchParams();
  const app = params.get('app') ?? '';
  const env = params.get('env') ?? '';
  const filters = useMemo<LlmFilters | undefined>(
    () => (app || env ? { ...(app ? { mlApp: [app] } : {}), ...(env ? { env: [env] } : {}) } : undefined),
    [app, env],
  );
  const set = useCallback(
    (key: 'app' | 'env', value: string) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set(key, value);
          else next.delete(key);
          next.delete('page');
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );
  return { app, env, filters, set };
}

/** A view-defining URL parameter; changing it returns to the first page of results. */
export function useLlmParam(name: string, fallback = ''): [string, (v: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(name) ?? fallback;
  const set = useCallback(
    (v: string | null) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (v === null || v === '' || v === fallback) next.delete(name);
          else next.set(name, v);
          if (name !== 'page') next.delete('page');
          return next;
        },
        { replace: true },
      ),
    [name, fallback, setParams],
  );
  return [value, set];
}

/** Server-side sort kept in the URL as `sort=field:dir`. */
export function useSortParam(fallback: string): [{ field: string; dir: 'asc' | 'desc' }, (field: string, dir: 'asc' | 'desc') => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get('sort') ?? fallback;
  const [field = 'start', d] = raw.split(':');
  const sort = { field, dir: d === 'asc' ? ('asc' as const) : ('desc' as const) };
  const set = useCallback(
    (f: string, dir: 'asc' | 'desc') =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          const v = `${f}:${dir}`;
          if (v === fallback) next.delete('sort');
          else next.set('sort', v);
          next.delete('page');
          return next;
        },
        { replace: true },
      ),
    [fallback, setParams],
  );
  return [sort, set];
}

export const interactionPath = (traceId: string, spanId?: string | null) => `/llm/interactions/${traceId}${spanId ? `?span=${spanId}` : ''}`;
export const sessionPath = (sessionId: string) => `/llm/sessions/${encodeURIComponent(sessionId)}`;

// ------------------------------------------------------------------------------------------ nav and filters

const NAV = [
  { to: '/llm', label: 'Overview', end: true },
  { to: '/llm/interactions', label: 'Interactions', end: false },
  { to: '/llm/sessions', label: 'Sessions', end: false },
  { to: '/llm/templates', label: 'Prompt templates', end: false },
  { to: '/llm/models', label: 'Models & costs', end: false },
  { to: '/llm/settings', label: 'Settings', end: false },
];

export function LlmNav() {
  const link = useLlmLink();
  return (
    <SectionNav label="LLM Observability">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={link(n.to)}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {n.label}
        </NavLink>
      ))}
    </SectionNav>
  );
}

/** ML app and environment pickers; their values come from the spans of the selected range. */
export function LlmFilterBar({ range, className }: { range: TimeRangeState; className?: string }) {
  const { app, env, set } = useLlmFilters();
  const options = useLlmFilterOptions(range, range.preset ?? `${Math.round(range.from)}-${Math.round(range.to)}`);
  const values = (key: string, current: string) => [...new Set([...(options.data?.facets[key] ?? []).map((v) => v.value), ...(current ? [current] : [])])];
  return (
    <div className={clsx('flex max-w-full flex-wrap items-center gap-2', className)}>
      <Select
        inputSize="sm"
        className="w-44"
        aria-label="ML app"
        value={app}
        onChange={(e) => set('app', e.target.value)}
        options={[{ value: '', label: 'All apps' }, ...values('ml_app', app).map((v) => ({ value: v, label: v }))]}
      />
      <Select
        inputSize="sm"
        className="w-40"
        aria-label="Environment"
        value={env}
        onChange={(e) => set('env', e.target.value)}
        options={[{ value: '', label: 'All environments' }, ...values('env', env).map((v) => ({ value: v, label: `env:${v}` }))]}
      />
    </div>
  );
}

// ------------------------------------------------------------------------------------------ kinds

export const KIND_META: Record<LlmSpanKind, { icon: LucideIcon; color: string }> = {
  llm: { icon: MessageSquareText, color: '#818cf8' },
  embedding: { icon: Binary, color: '#2dd4bf' },
  retrieval: { icon: FileSearch, color: '#38bdf8' },
  reranker: { icon: ArrowDownUp, color: '#a78bfa' },
  tool: { icon: Wrench, color: '#fbbf24' },
  agent: { icon: Bot, color: '#f472b6' },
  workflow: { icon: Workflow, color: '#a1a1aa' },
  task: { icon: ListTodo, color: '#a3e635' },
  chain: { icon: Link2, color: '#94a3b8' },
  guardrail: { icon: ShieldCheck, color: '#fb923c' },
  evaluator: { icon: ClipboardCheck, color: '#34d399' },
};

export function KindIcon({ kind, className }: { kind: LlmSpanKind; className?: string }) {
  const meta = KIND_META[kind] ?? KIND_META.task;
  const Icon = meta.icon;
  return (
    <span
      className={clsx('inline-flex size-5 shrink-0 items-center justify-center rounded-md [&_svg]:size-3', className)}
      style={{ background: `${meta.color}1f`, color: meta.color }}
      title={LLM_KIND_LABELS[kind] ?? kind}
    >
      <Icon />
    </span>
  );
}

export function KindBadge({ kind }: { kind: LlmSpanKind }) {
  const meta = KIND_META[kind] ?? KIND_META.task;
  const Icon = meta.icon;
  return (
    <span
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] leading-none font-medium whitespace-nowrap [&_svg]:size-3"
      style={{ background: `${meta.color}1a`, color: meta.color, boxShadow: `inset 0 0 0 1px ${meta.color}40` }}
    >
      <Icon />
      {LLM_KIND_LABELS[kind] ?? kind}
    </span>
  );
}

// ------------------------------------------------------------------------------------------ flags

const FLAG_ICONS: Record<LlmFlag, LucideIcon> = {
  error: AlertTriangle,
  empty_response: CircleDashed,
  refusal: Ban,
  truncated: Scissors,
  tool_error: Wrench,
  invalid_json: Braces,
  slow: Timer,
  expensive: CircleDollarSign,
  prompt_injection: ShieldAlert,
  pii: Fingerprint,
  secret: KeyRound,
};

const CATEGORY_TONES: Record<string, BadgeTone> = { reliability: 'rose', quality: 'amber', performance: 'sky', security: 'violet' };

export const flagTone = (flag: LlmFlag): BadgeTone => CATEGORY_TONES[LLM_FLAG_INFO[flag]?.category ?? ''] ?? 'neutral';
export const flagIcon = (flag: LlmFlag): LucideIcon => FLAG_ICONS[flag] ?? AlertTriangle;

export function FlagBadge({ flag, detail }: { flag: LlmFlag; detail?: LlmCheckDetail }) {
  const info = LLM_FLAG_INFO[flag];
  const Icon = flagIcon(flag);
  return (
    <Badge tone={flagTone(flag)} icon={<Icon />} title={detail?.message ?? info?.description}>
      {info?.label ?? flag}
    </Badge>
  );
}

/** Compact flag list for table cells: the first few badges, then "+N". */
export function FlagList({ flags, max = 2, empty }: { flags: LlmFlag[]; max?: number; empty?: ReactNode }) {
  if (!flags.length) return <>{empty ?? null}</>;
  const shown = flags.slice(0, max);
  const rest = flags.slice(max);
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {shown.map((f) => (
        <FlagBadge key={f} flag={f} />
      ))}
      {rest.length > 0 && (
        <Badge tone="neutral" title={rest.map((f) => LLM_FLAG_INFO[f]?.label ?? f).join(', ')}>
          +{rest.length}
        </Badge>
      )}
    </span>
  );
}

const FLAG_TONE_TEXT: Partial<Record<BadgeTone, string>> = { rose: 'text-rose-300', amber: 'text-amber-300', sky: 'text-sky-300', violet: 'text-violet-300' };

/** Flags as bare icons for dense rows; each one is named on hover and to screen readers. */
export function FlagIcons({ flags, max = 4 }: { flags: LlmFlag[]; max?: number }) {
  if (!flags.length) return null;
  const hidden = flags.slice(max);
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {flags.slice(0, max).map((f) => {
        const Icon = flagIcon(f);
        const label = LLM_FLAG_INFO[f]?.label ?? f;
        return (
          <span key={f} role="img" aria-label={label} title={label} className={clsx('inline-flex', FLAG_TONE_TEXT[flagTone(f)] ?? 'text-zinc-400')}>
            <Icon className="size-3.5" />
          </span>
        );
      })}
      {hidden.length > 0 && (
        <span className="text-[11px] text-zinc-500" title={hidden.map((f) => LLM_FLAG_INFO[f]?.label ?? f).join(', ')}>
          +{hidden.length}
        </span>
      )}
    </span>
  );
}

// ------------------------------------------------------------------------------------------ models, tokens, cost

const MODEL_PALETTE = ['#818cf8', '#34d399', '#f472b6', '#38bdf8', '#fbbf24', '#a78bfa', '#2dd4bf', '#fb923c', '#a3e635', '#e879f9', '#60a5fa', '#facc15'];

/** Stable colour for a model (or app) name. */
export function modelColor(name: string | null | undefined): string {
  const s = name ?? '';
  if (s === 'other') return '#71717a';
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return MODEL_PALETTE[h % MODEL_PALETTE.length]!;
}

export function ModelChip({ model, provider, className }: { model: string | null | undefined; provider?: string | null; className?: string }) {
  if (!model) return <span className={clsx('text-zinc-600', className)}>—</span>;
  return (
    <span className={clsx('inline-flex max-w-full min-w-0 items-center gap-1.5', className)} title={provider ? `${provider} · ${model}` : model}>
      <span className="size-2 shrink-0 rounded-full" style={{ background: modelColor(model) }} />
      <span className="truncate">{model}</span>
    </span>
  );
}

export const formatTokens = (v: number | null | undefined) => (v === null || v === undefined ? '—' : formatCompact(v));

/** "1.2K → 340" input → output tokens. */
export function TokensCell({ input, output, total }: { input: number | null; output: number | null; total?: number | null }) {
  if (input === null && output === null) return <span className="text-zinc-600">{total ? formatTokens(total) : '—'}</span>;
  return (
    <span
      className="tabular inline-flex items-center gap-1 whitespace-nowrap"
      title={`${formatNumber(input ?? 0)} input · ${pluralize(output ?? 0, 'output token')}`}
    >
      <span className="text-zinc-300">{formatTokens(input)}</span>
      <span className="text-zinc-600">→</span>
      <span className="text-zinc-300">{formatTokens(output)}</span>
    </span>
  );
}

/** A cost, or "no price" when the model has none (costs are never guessed). */
export function Cost({ value, unpriced, precise, className }: { value: number | null | undefined; unpriced?: boolean; precise?: boolean; className?: string }) {
  if (value === null || value === undefined || (unpriced && !value))
    return (
      <span className={clsx('text-zinc-600', className)} title="No price matched this model. Add one under Models & costs.">
        {unpriced ? 'no price' : '—'}
      </span>
    );
  return <span className={clsx('tabular', className)}>{formatUsd(value, { precise })}</span>;
}

/** Change against the previous period, or null when there is nothing to compare with. `bad` says which direction reads as a regression. */
export function delta(value: number | null | undefined, previous: number | null | undefined, bad: 'up' | 'down' | 'none' = 'none'): ReactNode {
  if (value === null || value === undefined || previous === null || previous === undefined || previous === 0) return null;
  const pct = ((value - previous) / Math.abs(previous)) * 100;
  if (!Number.isFinite(pct)) return null;
  const flat = Math.abs(pct) < 0.5;
  const worse = !flat && ((bad === 'up' && pct > 0) || (bad === 'down' && pct < 0));
  const better = !flat && bad !== 'none' && !worse;
  return (
    <span className={clsx('tabular', worse ? 'text-rose-300' : better ? 'text-emerald-300' : 'text-zinc-500')} title="Change against the previous period">
      {flat ? '±0%' : `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct) >= 100 ? Math.round(Math.abs(pct)) : Math.abs(pct).toFixed(1)}%`}
    </span>
  );
}

/** Template versions arrive as "3" or "v3"; show them as "v3". */
export const versionLabel = (v: string) => (/^v\d/i.test(v) ? v : `v${v}`);

/** App name with its environment, and a second line (models, tool or user) underneath. */
export function AppCell({ app, env, children }: { app: string; env?: string | null; children?: ReactNode }) {
  return (
    <div className="w-44 min-w-0">
      <div className="truncate text-zinc-300" title={env ? `${app} · env:${env}` : app}>
        {app}
        {env && <span className="text-[11px] text-zinc-500"> · {env}</span>}
      </div>
      {children && <div className="mt-0.5 min-w-0">{children}</div>}
    </div>
  );
}

/** One line of prompt or response text. */
export function Preview({ text, className, dim }: { text: string | null | undefined; className?: string; dim?: boolean }) {
  if (!text) return <span className={clsx('text-zinc-600 italic', className)}>no content</span>;
  return (
    <span className={clsx('block truncate', dim ? 'text-zinc-500' : 'text-zinc-300', className)} title={text.length > 300 ? `${text.slice(0, 300)}…` : text}>
      {text.replace(/\s+/g, ' ')}
    </span>
  );
}

export function Pager({ offset, limit, total, onOffset }: { offset: number; limit: number; total: number; onOffset: (offset: number) => void }) {
  if (total <= limit && offset === 0) return null;
  const end = Math.min(total, offset + limit);
  const maxOffset = 10_000;
  return (
    <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 px-4 py-2 text-xs text-zinc-500">
      <span className="tabular">
        {formatNumber(offset + 1)}–{formatNumber(end)} of {formatNumber(total)}
      </span>
      <Button
        size="xs"
        variant="ghost"
        icon={<ChevronLeft />}
        disabled={offset === 0}
        onClick={() => onOffset(Math.max(0, offset - limit))}
        aria-label="Previous page"
      >
        Prev
      </Button>
      <Button size="xs" variant="ghost" disabled={end >= total || offset + limit > maxOffset} onClick={() => onOffset(offset + limit)} aria-label="Next page">
        Next
        <ChevronRight className="size-3.5" />
      </Button>
    </div>
  );
}

type SortState = { field: string; dir: 'asc' | 'desc' };
type OnSort = (field: string, dir: 'asc' | 'desc') => void;

function SortButton({
  field,
  sort,
  onSort,
  children,
  defaultDir,
}: {
  field: string;
  sort: SortState;
  onSort: OnSort;
  children: ReactNode;
  defaultDir: 'asc' | 'desc';
}) {
  const active = sort.field === field;
  return (
    <button
      type="button"
      className={clsx('inline-flex cursor-pointer items-center gap-1 uppercase hover:text-zinc-200', active && 'text-zinc-200')}
      onClick={() => onSort(field, active ? (sort.dir === 'asc' ? 'desc' : 'asc') : defaultDir)}
    >
      {children}
      <span className={clsx('text-[9px]', active ? 'opacity-100' : 'opacity-0')}>{sort.dir === 'asc' ? '▲' : '▼'}</span>
    </button>
  );
}

/** Server-sorted table header (the sort lives in the URL). `also` adds a second sort key to the same column, e.g. TTFT under duration. */
export function SortHeader({
  field,
  sort,
  onSort,
  children,
  className,
  defaultDir = 'desc',
  also,
  priority,
}: {
  field: string;
  sort: SortState;
  onSort: OnSort;
  children: ReactNode;
  className?: string;
  defaultDir?: 'asc' | 'desc';
  also?: { field: string; label: ReactNode; defaultDir?: 'asc' | 'desc' };
  priority?: 2 | 3;
}) {
  const active = sort.field === field || sort.field === also?.field;
  return (
    <th
      data-priority={priority}
      className={clsx('cell-x py-2 font-medium whitespace-nowrap first:pl-4 last:pr-4', className)}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
    >
      <SortButton field={field} sort={sort} onSort={onSort} defaultDir={defaultDir}>
        {children}
      </SortButton>
      {also && (
        <>
          <span className="text-zinc-700" aria-hidden>
            /
          </span>{' '}
          <SortButton field={also.field} sort={sort} onSort={onSort} defaultDir={also.defaultDir ?? defaultDir}>
            {also.label}
          </SortButton>
        </>
      )}
    </th>
  );
}
