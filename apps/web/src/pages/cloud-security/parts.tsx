// Shared pieces of the cloud security posture pages: badges, score ring, facet panel, findings
// table, evidence, remediation and the mute dialog.
import { clsx } from 'clsx';
import {
  BadgeCheck,
  Boxes,
  ChevronLeft,
  ChevronRight,
  FileCode2,
  KeyRound,
  LayoutDashboard,
  ScrollText,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import {
  CATEGORY_LABELS,
  FRAMEWORKS,
  POSTURE_SEVERITIES,
  PROVIDER_LABELS,
  RISK_FACTOR_LABELS,
  resourceTypeLabel,
  type FindingState,
  type PostureEvidence,
  type PostureFacetValue,
  type PostureAccount,
  type PostureAccountStatus,
  type PostureFinding,
  type PostureProvider,
  type PostureRemediation,
  type PostureSeverity,
  type RiskFactor,
  type RuleCategory,
} from '@shared/posture';
import { CodeBlock, EmptyState, RelativeTime, Table, TD, TH, THead, TR, Tabs } from '../../components/data';
import { Checkbox, Field, SegmentedControl, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, buttonClass, type BadgeTone } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useAction, useDebounced } from '../../lib/hooks';
import { postureApi } from './api';

export const BASE = '/cloud-security';

// ------------------------------------------------------------------------------------- severity

export const SEVERITY_META: Record<PostureSeverity, { label: string; short: string; tone: BadgeTone; color: string; text: string; dot: string }> = {
  critical: { label: 'Critical', short: 'C', tone: 'rose', color: '#f43f5e', text: 'text-rose-300', dot: 'bg-rose-500' },
  high: { label: 'High', short: 'H', tone: 'orange', color: '#fb923c', text: 'text-orange-300', dot: 'bg-orange-500' },
  medium: { label: 'Medium', short: 'M', tone: 'amber', color: '#fbbf24', text: 'text-amber-300', dot: 'bg-amber-400' },
  low: { label: 'Low', short: 'L', tone: 'sky', color: '#38bdf8', text: 'text-sky-300', dot: 'bg-sky-400' },
  info: { label: 'Info', short: 'I', tone: 'slate', color: '#94a3b8', text: 'text-slate-300', dot: 'bg-slate-400' },
};

export function SeverityBadge({ severity, className }: { severity: PostureSeverity; className?: string }) {
  const m = SEVERITY_META[severity] ?? SEVERITY_META.info;
  return (
    <Badge tone={m.tone} className={className}>
      <span className={clsx('size-1.5 rounded-full', m.dot)} />
      {m.label}
    </Badge>
  );
}

/** Stacked bar of finding counts by severity. */
export function SeverityBar({ counts, className }: { counts: Partial<Record<PostureSeverity, number>>; className?: string }) {
  const total = POSTURE_SEVERITIES.reduce((n, s) => n + (counts[s] ?? 0), 0);
  return (
    <div className={clsx('flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-800', className)}>
      {total > 0 &&
        POSTURE_SEVERITIES.map((s) =>
          counts[s] ? <div key={s} className={SEVERITY_META[s].dot} style={{ width: `${(counts[s]! / total) * 100}%` }} title={`${counts[s]} ${SEVERITY_META[s].label.toLowerCase()}`} /> : null,
        )}
    </div>
  );
}

/** "2 C · 5 H · 1 M" style counts; zero severities are skipped. */
export function SeverityCounts({ counts, className, empty = 'None' }: { counts: Partial<Record<PostureSeverity, number>>; className?: string; empty?: string }) {
  const present = POSTURE_SEVERITIES.filter((s) => counts[s]);
  if (!present.length) return <span className={clsx('text-xs text-zinc-500', className)}>{empty}</span>;
  return (
    <span className={clsx('inline-flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs', className)}>
      {present.map((s) => (
        <span key={s} className="inline-flex items-center gap-1" title={SEVERITY_META[s].label}>
          <span className={clsx('size-1.5 rounded-full', SEVERITY_META[s].dot)} />
          <span className={clsx('tabular font-medium', SEVERITY_META[s].text)}>{counts[s]}</span>
          <span className="text-zinc-500">{SEVERITY_META[s].label.toLowerCase()}</span>
        </span>
      ))}
    </span>
  );
}

// ------------------------------------------------------------------------------------- providers, states

export const PROVIDER_META: Record<PostureProvider, { short: string; tone: BadgeTone; color: string }> = {
  aws: { short: 'AWS', tone: 'amber', color: '#f59e0b' },
  gcp: { short: 'GCP', tone: 'sky', color: '#38bdf8' },
  azure: { short: 'Azure', tone: 'accent', color: '#818cf8' },
  kubernetes: { short: 'K8s', tone: 'violet', color: '#a78bfa' },
};

export function ProviderBadge({ provider, full, className }: { provider: PostureProvider; full?: boolean; className?: string }) {
  const m = PROVIDER_META[provider];
  if (!m) return <Badge className={className}>{provider}</Badge>;
  return (
    <Badge tone={m.tone} className={className} title={PROVIDER_LABELS[provider]}>
      {full ? PROVIDER_LABELS[provider] : m.short}
    </Badge>
  );
}

export const STATE_META: Record<FindingState, { label: string; tone: BadgeTone; dot: string }> = {
  open: { label: 'Open', tone: 'rose', dot: 'bg-rose-500' },
  muted: { label: 'Muted', tone: 'slate', dot: 'bg-slate-400' },
  resolved: { label: 'Resolved', tone: 'emerald', dot: 'bg-emerald-400' },
  pass: { label: 'Passing', tone: 'emerald', dot: 'bg-emerald-400' },
};

export const RESOLUTION_LABELS: Record<string, string> = {
  passed: 'fixed',
  'resource-deleted': 'resource deleted',
  'rule-disabled': 'rule disabled',
  'not-applicable': 'no longer applies',
};

export function StateBadge({ state, resolution, className }: { state: FindingState; resolution?: string | null; className?: string }) {
  const m = STATE_META[state] ?? STATE_META.open;
  return (
    <Badge tone={m.tone} className={className} title={state === 'resolved' && resolution ? `Resolved: ${RESOLUTION_LABELS[resolution] ?? resolution}` : undefined}>
      <span className={clsx('size-1.5 rounded-full', m.dot)} />
      {m.label}
    </Badge>
  );
}

export function RiskFactorBadges({ factors, className }: { factors: RiskFactor[]; className?: string }) {
  if (!factors.length) return null;
  return (
    <span className={clsx('inline-flex flex-wrap gap-1', className)}>
      {factors.map((f) => (
        <Badge key={f} tone={f === 'internet-exposed' || f === 'admin-privileges' ? 'rose' : f === 'sensitive-data' ? 'violet' : 'neutral'}>
          {RISK_FACTOR_LABELS[f] ?? f}
        </Badge>
      ))}
    </span>
  );
}

export const frameworkShort = (id: string) => FRAMEWORKS.find((f) => f.id === id)?.short ?? id;
export const categoryLabel = (c: string) => CATEGORY_LABELS[c as RuleCategory] ?? c;

/** Risk score 0-100 as a number with a small bar. */
export function RiskMeter({ score, className }: { score: number; className?: string }) {
  const color = score >= 80 ? 'bg-rose-500' : score >= 60 ? 'bg-orange-500' : score >= 40 ? 'bg-amber-400' : 'bg-zinc-500';
  return (
    <span className={clsx('inline-flex items-center gap-2', className)} title={`Risk score ${score} of 100`}>
      <span className="tabular w-6 text-right text-xs font-medium text-zinc-200">{score}</span>
      <span className="h-1 w-10 overflow-hidden rounded-full bg-zinc-800">
        <span className={clsx('block h-full rounded-full', color)} style={{ width: `${Math.max(4, score)}%` }} />
      </span>
    </span>
  );
}

// ------------------------------------------------------------------------------------- score

export const scoreColor = (score: number | null) => (score === null ? '#52525b' : score >= 85 ? '#34d399' : score >= 65 ? '#fbbf24' : '#f43f5e');
export const scoreText = (score: number | null) => (score === null ? 'text-zinc-500' : score >= 85 ? 'text-emerald-300' : score >= 65 ? 'text-amber-300' : 'text-rose-300');
export const formatScore = (score: number | null) => (score === null ? '—' : `${Math.round(score)}%`);

export function ScoreRing({ score, size = 64, stroke = 6, className }: { score: number | null; size?: number; stroke?: number; className?: string }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const pct = score === null ? 0 : Math.max(0, Math.min(100, score));
  return (
    <div className={clsx('relative shrink-0', className)} style={{ width: size, height: size }} role="img" aria-label={`Score ${formatScore(score)}`}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#27272a" strokeWidth={stroke} />
        {score !== null && (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={scoreColor(score)}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={c}
            strokeDashoffset={c * (1 - pct / 100)}
          />
        )}
      </svg>
      <div className="absolute inset-0 flex items-center justify-center">
        <span className="tabular font-semibold text-zinc-50" style={{ fontSize: Math.max(11, Math.round(size * 0.24)) }}>
          {formatScore(score)}
        </span>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------- accounts

const ACCOUNT_STATUS_META: Record<PostureAccountStatus, { label: string; tone: BadgeTone }> = {
  pending: { label: 'Pending', tone: 'neutral' },
  scanning: { label: 'Scanning', tone: 'sky' },
  ok: { label: 'Healthy', tone: 'emerald' },
  partial: { label: 'Partial', tone: 'amber' },
  error: { label: 'Error', tone: 'rose' },
  disabled: { label: 'Disabled', tone: 'slate' },
};

export function AccountStatusBadge({ account }: { account: Pick<PostureAccount, 'status' | 'lastError'> }) {
  const meta = ACCOUNT_STATUS_META[account.status];
  return (
    <Badge tone={meta.tone} title={account.lastError ?? undefined} className="whitespace-nowrap">
      {account.status === 'scanning' && <span className="size-1.5 animate-pulse rounded-full bg-sky-300" />}
      {meta.label}
    </Badge>
  );
}

/** `2026-12-03` → `Dec 3`. */
export const dayLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

// ------------------------------------------------------------------------------------- header

export type Section = 'overview' | 'findings' | 'inventory' | 'identity' | 'compliance' | 'attack-paths' | 'iac' | 'rules' | 'settings';

const SECTIONS: Array<{ value: Section; label: string; path: string; icon: LucideIcon }> = [
  { value: 'overview', label: 'Overview', path: BASE, icon: LayoutDashboard },
  { value: 'findings', label: 'Findings', path: `${BASE}/findings`, icon: ShieldAlert },
  { value: 'inventory', label: 'Inventory', path: `${BASE}/inventory`, icon: Boxes },
  { value: 'identity', label: 'Identity risks', path: `${BASE}/identity`, icon: KeyRound },
  { value: 'compliance', label: 'Compliance', path: `${BASE}/compliance`, icon: BadgeCheck },
  { value: 'attack-paths', label: 'Attack paths', path: `${BASE}/attack-paths`, icon: Waypoints },
  { value: 'iac', label: 'IaC scans', path: `${BASE}/iac`, icon: FileCode2 },
  { value: 'rules', label: 'Rules', path: `${BASE}/rules`, icon: ScrollText },
  { value: 'settings', label: 'Settings', path: `${BASE}/settings`, icon: Settings2 },
];

/** Title row of the cloud security section: name, section tabs and page actions. */
export function CspmHeader({ section, actions, children }: { section: Section; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
        <div className="flex min-h-10 items-center gap-2 pb-2">
          <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
            <ShieldCheck className="size-4" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Cloud security</h1>
        </div>
        <nav className="flex flex-wrap items-center gap-1 self-end" aria-label="Cloud security views">
          {SECTIONS.map((t) => {
            const active = t.value === section;
            const Icon = t.icon;
            return (
              <Link
                key={t.value}
                to={t.path}
                aria-current={active ? 'page' : undefined}
                className={clsx(
                  '-mb-px flex items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-[13px] font-medium whitespace-nowrap transition-colors',
                  active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
                )}
              >
                <Icon className="size-3.5" />
                {t.label}
              </Link>
            );
          })}
        </nav>
        {actions && <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

// ------------------------------------------------------------------------------------- URL state

/** Comma-separated list parameters in the URL, written with `replace`; changing a filter resets paging. */
export function useUrlFilters() {
  const [params, setParams] = useSearchParams();
  const list = useCallback((key: string) => (params.get(key) ?? '').split(',').filter(Boolean), [params]);
  const update = useCallback(
    (fn: (p: URLSearchParams) => void, keepOffset = false) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          fn(p);
          if (!keepOffset) p.delete('offset');
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  const set = useCallback(
    (key: string, value: string | null, keepOffset = false) =>
      update((p) => {
        if (value === null || value === '') p.delete(key);
        else p.set(key, value);
      }, keepOffset),
    [update],
  );
  const toggle = useCallback(
    (key: string, value: string) =>
      update((p) => {
        const cur = (p.get(key) ?? '').split(',').filter(Boolean);
        const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
        if (next.length) p.set(key, next.join(','));
        else p.delete(key);
      }),
    [update],
  );
  return { params, list, set, toggle, update };
}

/** A search box bound to a URL parameter (default `q`), written after typing pauses. */
export function useUrlSearch(key = 'q') {
  const { params, set } = useUrlFilters();
  const urlValue = params.get(key) ?? '';
  const [text, setText] = useState(urlValue);
  const debounced = useDebounced(text, 300);
  const pushed = useRef(urlValue);
  useEffect(() => {
    if (urlValue === pushed.current) return;
    pushed.current = urlValue;
    setText(urlValue);
  }, [urlValue]);
  useEffect(() => {
    const v = debounced.trim();
    if (v === pushed.current) return;
    pushed.current = v;
    set(key, v || null);
    // Only typing (the debounced text) writes the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);
  return [text, setText] as const;
}

export function Pager({ total, offset, limit, noun, onOffset }: { total: number; offset: number; limit: number; noun: string; onOffset: (offset: number) => void }) {
  if (!total) return null;
  const to = Math.min(total, offset + limit);
  return (
    <div className="flex items-center justify-between gap-3 px-1 text-xs text-zinc-500">
      <span className="tabular">{total <= limit && offset === 0 ? pluralize(total, noun) : `${formatNumber(offset + 1)}–${formatNumber(to)} of ${pluralize(total, noun)}`}</span>
      {total > limit && (
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - limit))}>
            Previous
          </Button>
          <Button size="sm" variant="ghost" disabled={to >= total} onClick={() => onOffset(offset + limit)}>
            Next
            <ChevronRight className="size-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}

/** A link styled as a button, for file downloads and server-rendered reports (cookie auth). */
export function FileLink({ href, icon, children, download = true, size = 'sm' }: { href: string; icon: ReactNode; children: ReactNode; download?: boolean; size?: 'sm' | 'md' }) {
  return (
    <a href={href} className={buttonClass('secondary', size)} {...(download ? { download: '' } : { target: '_blank', rel: 'noreferrer' })}>
      <span className="flex [&_svg]:size-3.5">{icon}</span>
      {children}
    </a>
  );
}

// ------------------------------------------------------------------------------------- facets

export interface FacetDef {
  key: string;
  label: string;
  /** Rendered before the value label, e.g. a severity dot. */
  icon?: (value: string) => ReactNode;
  labelOf?: (value: string) => string;
  /** What the server applies when the URL has no value for this key (shown as checked). */
  defaults?: string[];
}

const FACET_PREVIEW = 6;

function FacetGroup({
  def,
  values,
  selected,
  clearable,
  onToggle,
  onClear,
}: {
  def: FacetDef;
  values: PostureFacetValue[];
  selected: string[];
  clearable: boolean;
  onToggle: (v: string) => void;
  onClear: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  // Selected values stay visible even when they have no matches under the other filters.
  const all = useMemo<PostureFacetValue[]>(() => {
    const seen = new Set(values.map((v) => v.value));
    return [...values, ...selected.filter((s) => !seen.has(s)).map((s) => ({ value: s, count: 0 }))];
  }, [values, selected]);
  if (!all.length) return null;
  const shown = expanded ? all : all.slice(0, FACET_PREVIEW);
  return (
    <div className="border-b border-zinc-800/70 px-3 py-2.5 last:border-b-0">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{def.label}</span>
        {clearable && (
          <button type="button" onClick={onClear} className="cursor-pointer text-[11px] text-accent-300 hover:text-accent-200">
            Clear
          </button>
        )}
      </div>
      <div className="flex flex-col">
        {shown.map((v) => {
          const checked = selected.includes(v.value);
          const label = def.labelOf?.(v.value) ?? v.label ?? v.value;
          return (
            <div key={v.value} onClick={() => onToggle(v.value)} className="group flex cursor-pointer items-center gap-2 rounded px-1 py-[3px] hover:bg-zinc-800/40">
              <Checkbox checked={checked} onChange={() => onToggle(v.value)} ariaLabel={`${def.label}: ${label}`} />
              {def.icon?.(v.value)}
              <span className={clsx('min-w-0 flex-1 truncate text-xs', checked ? 'text-zinc-100' : 'text-zinc-400 group-hover:text-zinc-200')} title={label}>
                {label}
              </span>
              <span className="tabular text-[11px] text-zinc-600">{v.count}</span>
            </div>
          );
        })}
      </div>
      {all.length > FACET_PREVIEW && (
        <button type="button" onClick={() => setExpanded((e) => !e)} className="mt-1 cursor-pointer px-1 text-[11px] text-zinc-500 hover:text-zinc-300">
          {expanded ? 'Show less' : `Show ${all.length - FACET_PREVIEW} more`}
        </button>
      )}
    </div>
  );
}

/** Checkbox facets kept in the URL. */
export function FacetPanel({ defs, facets, className }: { defs: FacetDef[]; facets: Record<string, PostureFacetValue[]> | undefined; className?: string }) {
  const f = useUrlFilters();
  return (
    <aside className={clsx('h-fit overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-900/40', className)} aria-label="Filters">
      {defs.map((def) => {
        const explicit = f.list(def.key);
        const selected = explicit.length ? explicit : (def.defaults ?? []);
        const toggle = (v: string) => {
          if (explicit.length || !def.defaults) return f.toggle(def.key, v);
          const next = selected.includes(v) ? selected.filter((s) => s !== v) : [...selected, v];
          f.set(def.key, next.join(',') || null);
        };
        return (
          <FacetGroup
            key={def.key}
            def={def}
            values={facets?.[def.key] ?? []}
            selected={selected}
            clearable={explicit.length > 0}
            onToggle={toggle}
            onClear={() => f.set(def.key, null)}
          />
        );
      })}
    </aside>
  );
}

export const severityDot = (v: string) => <span className={clsx('size-1.5 shrink-0 rounded-full', SEVERITY_META[v as PostureSeverity]?.dot ?? 'bg-zinc-600')} />;
export const providerDot = (v: string) => <span className="size-1.5 shrink-0 rounded-full" style={{ background: PROVIDER_META[v as PostureProvider]?.color ?? '#71717a' }} />;
export const stateDot = (v: string) => <span className={clsx('size-1.5 shrink-0 rounded-full', STATE_META[v as FindingState]?.dot ?? 'bg-zinc-600')} />;

// ------------------------------------------------------------------------------------- values

/** A config value as compact JSON; unset values read "not set". */
export function ConfigValue({ value, className }: { value: unknown; className?: string }) {
  if (value === undefined || value === null) return <span className={clsx('text-xs text-zinc-500 italic', className)}>not set</span>;
  const text = typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value);
  const short = text.length > 160 ? `${text.slice(0, 157)}…` : text;
  return (
    <code className={clsx('font-mono text-xs break-all text-zinc-200', className)} title={text.length > 160 ? text : undefined}>
      {short}
    </code>
  );
}

export function EvidenceTable({ evidence, empty = 'No field-level evidence was recorded for this check.' }: { evidence: PostureEvidence[]; empty?: string }) {
  if (!evidence.length) return <p className="px-4 py-3 text-xs text-zinc-500">{empty}</p>;
  return (
    <Table>
      <THead>
        <TH>Configuration field</TH>
        <TH>Actual value</TH>
        <TH>Expected</TH>
      </THead>
      <tbody>
        {evidence.map((e, i) => (
          <TR key={`${e.path}-${i}`}>
            <TD className="font-mono text-xs text-zinc-300">{e.path || '(resource)'}</TD>
            <TD>
              <ConfigValue value={e.actual} className="text-rose-200" />
            </TD>
            <TD className="font-mono text-xs text-emerald-300/90">{e.expected ?? '—'}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

const REMEDIATION_TABS = [
  { value: 'console', label: 'Console' },
  { value: 'cli', label: 'CLI' },
  { value: 'terraform', label: 'Terraform' },
] as const;
type RemediationTab = (typeof REMEDIATION_TABS)[number]['value'];

export function RemediationPanel({ remediation }: { remediation: PostureRemediation }) {
  const available = REMEDIATION_TABS.filter((t) => remediation[t.value]?.trim());
  const [tab, setTab] = useState<RemediationTab>(available[0]?.value ?? 'console');
  if (!available.length) return <p className="text-xs text-zinc-500">No remediation guidance for this rule.</p>;
  const current = available.some((t) => t.value === tab) ? tab : available[0]!.value;
  const text = remediation[current]!;
  return (
    <div>
      <Tabs tabs={available.map((t) => ({ value: t.value, label: t.label, icon: t.value === 'console' ? undefined : <Terminal /> }))} value={current} onChange={setTab} />
      <div className="pt-3">
        {current === 'console' ? (
          <p className="text-[13px] leading-relaxed whitespace-pre-line text-zinc-300">{text}</p>
        ) : (
          <CodeBlock code={text} label={current === 'cli' ? 'Shell' : 'Terraform'} />
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------- findings table

export function FindingsTable({
  findings,
  selected,
  onToggle,
  onToggleAll,
  hideResource,
  hideRule,
  empty,
}: {
  findings: PostureFinding[];
  selected?: Set<string>;
  onToggle?: (id: string) => void;
  onToggleAll?: (on: boolean) => void;
  hideResource?: boolean;
  /** Every row is for the same rule: lead with what failed instead of the rule title. */
  hideRule?: boolean;
  empty?: ReactNode;
}) {
  const navigate = useNavigate();
  const selectable = Boolean(selected && onToggle);
  const allOn = selectable && findings.length > 0 && findings.every((f) => selected!.has(f.id));
  const someOn = selectable && findings.some((f) => selected!.has(f.id));
  if (!findings.length) return <>{empty ?? <EmptyState compact icon={<ShieldCheck />} title="No findings" description="Nothing matches these filters." />}</>;
  // Enough width for the fixed columns plus about 12rem of finding; narrower panes scroll the table sideways
  // instead of squeezing the finding column to nothing.
  const minWidth = hideResource ? '[&>table]:min-w-[33rem]' : selectable ? '[&>table]:min-w-[48rem]' : '[&>table]:min-w-[44rem]';
  return (
    <Table className={clsx('[&>table]:table-fixed', minWidth)}>
      <THead>
        {selectable && (
          <TH className="w-11">
            <Checkbox checked={allOn} indeterminate={someOn && !allOn} onChange={(on) => onToggleAll?.(on)} ariaLabel="Select all findings on this page" />
          </TH>
        )}
        <TH className="w-[104px]">Severity</TH>
        <TH>Finding</TH>
        {!hideResource && <TH className="w-[27%]">Resource</TH>}
        <TH className="w-24">Risk</TH>
        <TH className="w-32">Status</TH>
      </THead>
      <tbody>
        {findings.map((f) => (
          <TR key={f.id} onClick={() => navigate(`${BASE}/findings/${f.id}`)} selected={selected?.has(f.id)}>
            {selectable && (
              <TD onClick={(e) => e.stopPropagation()}>
                <Checkbox checked={selected!.has(f.id)} onChange={() => onToggle!(f.id)} ariaLabel={`Select ${f.ruleTitle} on ${f.resource.name}`} />
              </TD>
            )}
            <TD>
              <SeverityBadge severity={f.severity} />
            </TD>
            <TD>
              {hideRule ? (
                <div className="truncate text-[13px] font-medium text-zinc-100" title={f.message ?? f.resource.name}>
                  {f.message ?? f.resource.name}
                </div>
              ) : (
                <div className="truncate text-[13px] font-medium text-zinc-100" title={f.ruleTitle}>
                  {f.ruleTitle}
                </div>
              )}
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
                <ProviderBadge provider={f.provider} className="!px-1 !py-0 text-[10px]" />
                {hideRule ? (
                  <span className="truncate">{[...f.riskFactors.map((r) => RISK_FACTOR_LABELS[r] ?? r), f.service ?? f.owner].filter(Boolean).join(' · ')}</span>
                ) : (
                  <span className="truncate" title={f.message ?? f.ruleId}>
                    {f.message ?? f.ruleId}
                  </span>
                )}
              </div>
            </TD>
            {!hideResource && (
              <TD>
                <div className="truncate text-xs text-zinc-200" title={f.resource.resourceId}>
                  {f.resource.name}
                </div>
                <div className="truncate text-[11px] text-zinc-500">
                  {resourceTypeLabel(f.resourceType)} · {f.resource.accountName}
                  {f.resource.region ? ` · ${f.resource.region}` : ''}
                </div>
              </TD>
            )}
            <TD>
              <RiskMeter score={f.riskScore} />
            </TD>
            <TD>
              <FindingStatus finding={f} />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

/** The state with how long it has been that way: failing since, resolved or last evaluated. */
function FindingStatus({ finding: f }: { finding: PostureFinding }) {
  const [label, at] =
    f.state === 'resolved'
      ? ['Resolved', f.resolvedAt ?? f.lastSeenAt]
      : f.state === 'pass'
        ? ['Last evaluated', f.lastSeenAt]
        : ['Failing since', f.failingSince ?? f.firstSeenAt];
  return (
    <div className="flex flex-col items-start gap-1">
      <StateBadge state={f.state} resolution={f.resolution} />
      <span className="text-[11px] text-zinc-500">
        <span className="sr-only">{label} </span>
        <RelativeTime value={at} />
      </span>
    </div>
  );
}

// ------------------------------------------------------------------------------------- mute dialog

const MUTE_DURATIONS = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'forever', label: 'No expiry' },
] as const;
type MuteDuration = (typeof MUTE_DURATIONS)[number]['value'];

export interface MuteTarget {
  ids?: string[];
  query?: Record<string, string>;
  /** Findings the selection covers, for the dialog text. */
  count: number;
}

/** Mutes the selected findings (or every finding matching a query) with a reason and an expiry. */
export function MuteModal({ target, onClose, onDone }: { target: MuteTarget | null; onClose: () => void; onDone?: (count: number) => void }) {
  const [reason, setReason] = useState('');
  const [duration, setDuration] = useState<MuteDuration>('30');
  const mute = useAction(
    () =>
      postureApi.mute({
        ...(target?.ids ? { ids: target.ids } : { query: target?.query ?? {} }),
        reason: reason.trim(),
        ...(duration === 'forever' ? {} : { durationDays: Number(duration) }),
      }),
    {
      invalidate: ['posture'],
      success: (r) => (r.count ? `Muted ${pluralize(r.count, 'finding')}` : 'Nothing to mute: the selection has no open findings'),
      onSuccess: (r) => {
        setReason('');
        onDone?.(r.count);
        onClose();
      },
    },
  );
  if (!target) return null;
  return (
    <Modal
      open
      onClose={onClose}
      title={`Mute ${pluralize(target.count, 'finding')}`}
      description="Muted findings stop alerting and no longer count against posture or compliance scores. They come back when the mute expires."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={mute.isPending} disabled={!reason.trim()} onClick={() => mute.mutate()}>
            Mute
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Reason" required hint="Recorded in the finding history and the audit log.">
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={500} placeholder="Accepted risk: public by design (static website assets)" autoFocus />
        </Field>
        <Field label="Expires after">
          <SegmentedControl<MuteDuration> value={duration} onChange={setDuration} options={MUTE_DURATIONS.map((d) => ({ value: d.value, label: d.label }))} />
        </Field>
      </div>
    </Modal>
  );
}
