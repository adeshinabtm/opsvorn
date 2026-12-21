import { useCallback, useRef, useState, type ReactNode } from 'react';
import { NavLink, useSearchParams } from 'react-router';
import clsx from 'clsx';
import { Bug, ChevronLeft, ChevronRight, FileCode2, KeyRound, Scale, Upload } from 'lucide-react';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { formatBytes, formatNumber } from '../../lib/format';
import { toast } from '../../lib/toast';
import type {
  ApiEndpoint,
  AppsecSeverity,
  AttackRule,
  EndpointStatus,
  FindingKind,
  FindingStatus,
  LicenseCategory,
  SeverityCounts,
  SignalStatus,
} from './api';

// ------------------------------------------------------------------------------------------ navigation

const TABS: Array<{ to: string; label: string; end?: boolean }> = [
  { to: '/app-security', label: 'Overview', end: true },
  { to: '/app-security/findings', label: 'Findings' },
  { to: '/app-security/libraries', label: 'Libraries' },
  { to: '/app-security/sboms', label: 'SBOMs' },
  { to: '/app-security/api', label: 'API inventory' },
  { to: '/app-security/attacks', label: 'Attacks' },
  { to: '/app-security/denylist', label: 'Denylist' },
  { to: '/app-security/scans', label: 'IaC & secrets' },
  { to: '/app-security/settings', label: 'Settings' },
];

export function AppsecNav() {
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Application security">
      {TABS.map((t) => (
        <NavLink
          key={t.to}
          to={t.to}
          end={t.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {t.label}
        </NavLink>
      ))}
    </nav>
  );
}

// ------------------------------------------------------------------------------------------- labels

export const SEVERITIES: AppsecSeverity[] = ['critical', 'high', 'medium', 'low'];

export const SEVERITY_TONE: Record<AppsecSeverity, BadgeTone> = { critical: 'rose', high: 'orange', medium: 'amber', low: 'sky' };
export const SEVERITY_FILL: Record<AppsecSeverity, string> = { critical: 'bg-rose-500', high: 'bg-orange-500', medium: 'bg-amber-400', low: 'bg-sky-500' };
export const SEVERITY_HEX: Record<AppsecSeverity, string> = { critical: '#f43f5e', high: '#f97316', medium: '#fbbf24', low: '#0ea5e9' };

export function SeverityBadge({ severity, score }: { severity: AppsecSeverity | 'unknown'; score?: number | null }) {
  if (severity === 'unknown') return <Badge>Unknown</Badge>;
  return (
    <Badge tone={SEVERITY_TONE[severity]} title={score !== null && score !== undefined ? `CVSS ${score.toFixed(1)}` : undefined}>
      {severity[0]!.toUpperCase() + severity.slice(1)}
      {score !== null && score !== undefined && <span className="tabular opacity-70">{score.toFixed(1)}</span>}
    </Badge>
  );
}

/** Stacked bar of open findings by severity. */
export function SeverityBar({ counts, className }: { counts: SeverityCounts; className?: string }) {
  const total = SEVERITIES.reduce((s, k) => s + counts[k], 0);
  return (
    <div className={clsx('flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-800', className)} title={SEVERITIES.map((s) => `${counts[s]} ${s}`).join(' · ')}>
      {total > 0 && SEVERITIES.map((s) => (counts[s] ? <div key={s} className={SEVERITY_FILL[s]} style={{ width: `${(counts[s] / total) * 100}%` }} /> : null))}
    </div>
  );
}

/** Compact "2 C · 5 H · 1 M" style counts. */
export function SeverityCountsInline({ counts }: { counts: SeverityCounts }) {
  const any = SEVERITIES.some((s) => counts[s] > 0);
  if (!any) return <span className="text-xs text-zinc-600">None</span>;
  return (
    <span className="flex items-center gap-1">
      {SEVERITIES.map((s) =>
        counts[s] ? (
          <Badge key={s} tone={SEVERITY_TONE[s]} title={`${counts[s]} ${s}`}>
            <span className="tabular">{counts[s]}</span>
            {s[0]!.toUpperCase()}
          </Badge>
        ) : null,
      )}
    </span>
  );
}

export const FINDING_STATUS_LABEL: Record<FindingStatus, string> = {
  open: 'Open',
  in_progress: 'In progress',
  risk_accepted: 'Risk accepted',
  false_positive: 'False positive',
  fixed: 'Fixed',
};
const FINDING_STATUS_TONE: Record<FindingStatus, BadgeTone> = { open: 'neutral', in_progress: 'sky', risk_accepted: 'violet', false_positive: 'slate', fixed: 'emerald' };

export function FindingStatusBadge({ status, until }: { status: FindingStatus; until?: string | null }) {
  return (
    <Badge tone={FINDING_STATUS_TONE[status]} title={until ? `Until ${new Date(until).toLocaleDateString()}` : undefined}>
      {FINDING_STATUS_LABEL[status]}
    </Badge>
  );
}

export const SIGNAL_STATUS_LABEL: Record<SignalStatus, string> = { open: 'Open', in_progress: 'In progress', resolved: 'Resolved', false_positive: 'False positive' };
const SIGNAL_STATUS_TONE: Record<SignalStatus, BadgeTone> = { open: 'rose', in_progress: 'sky', resolved: 'emerald', false_positive: 'slate' };

export function SignalStatusBadge({ status }: { status: SignalStatus }) {
  return <Badge tone={SIGNAL_STATUS_TONE[status]}>{SIGNAL_STATUS_LABEL[status]}</Badge>;
}

export const KIND_LABEL: Record<FindingKind, string> = { vulnerability: 'Vulnerability', license: 'License', iac: 'IaC', secret: 'Secret' };
export const KIND_PLURAL: Record<FindingKind, string> = { vulnerability: 'Vulnerabilities', license: 'License', iac: 'IaC', secret: 'Secrets' };
export const KIND_ICON: Record<FindingKind, ReactNode> = { vulnerability: <Bug />, license: <Scale />, iac: <FileCode2 />, secret: <KeyRound /> };

/** Vulnerability titles read "<package>@<version>: <summary>"; tables show the package on its own line. */
export function vulnSummary(title: string, packageName: string | null | undefined): string {
  if (!packageName || !title.startsWith(`${packageName}@`)) return title;
  const i = title.indexOf(': ', packageName.length + 1);
  return i === -1 ? title : title.slice(i + 2);
}

/** Lets long package names (Maven coordinates, Go module paths) wrap after separators instead of mid-word. */
export function BreakableName({ name }: { name: string }) {
  return (
    <>
      {name.split(/(?<=[.:/])/).map((part, i) => (
        <span key={i}>
          {i > 0 && <wbr />}
          {part}
        </span>
      ))}
    </>
  );
}

export function KindIcon({ kind, className }: { kind: FindingKind; className?: string }) {
  return (
    <span className={clsx('inline-flex text-zinc-500 [&_svg]:size-3.5', className)} title={KIND_LABEL[kind]}>
      {KIND_ICON[kind]}
    </span>
  );
}

export const ENDPOINT_STATUS_LABEL: Record<EndpointStatus, string> = { documented: 'Documented', shadow: 'Shadow', zombie: 'Zombie', orphan: 'Orphan', no_spec: 'No spec' };
export const ENDPOINT_STATUS_TONE: Record<EndpointStatus, BadgeTone> = { documented: 'emerald', shadow: 'amber', zombie: 'rose', orphan: 'slate', no_spec: 'neutral' };
export const ENDPOINT_STATUS_HELP: Record<EndpointStatus, string> = {
  documented: 'In the OpenAPI spec and seen in traffic',
  shadow: 'Receives traffic but is missing from the spec',
  zombie: 'Deprecated in the spec but still receiving traffic',
  orphan: 'In the spec but never seen in traffic',
  no_spec: 'The service has no OpenAPI spec uploaded',
};

export function EndpointStatusBadge({ status }: { status: EndpointStatus }) {
  return (
    <Badge tone={ENDPOINT_STATUS_TONE[status]} title={ENDPOINT_STATUS_HELP[status]}>
      {ENDPOINT_STATUS_LABEL[status]}
    </Badge>
  );
}

type EndpointTag = ApiEndpoint['tags'][number];
export const TAG_LABEL: Record<EndpointTag, string> = {
  unauthenticated: 'Unauthenticated',
  pii: 'PII',
  public: 'Public',
  under_attack: 'Under attack',
  deprecated: 'Deprecated',
  errors: 'Errors',
};
const TAG_TONE: Record<EndpointTag, BadgeTone> = { unauthenticated: 'amber', pii: 'violet', public: 'sky', under_attack: 'rose', deprecated: 'slate', errors: 'orange' };

export function TagBadge({ tag, title }: { tag: EndpointTag; title?: string }) {
  return (
    <Badge tone={TAG_TONE[tag]} title={title}>
      {TAG_LABEL[tag]}
    </Badge>
  );
}

export const RULE_LABEL: Record<AttackRule, string> = {
  sqli: 'SQL injection',
  xss: 'Cross-site scripting',
  lfi: 'Path traversal',
  cmdi: 'Command injection',
  ssrf: 'Server-side request forgery',
  jndi: 'Log4Shell / JNDI injection',
  ssti: 'Template injection',
  scanner: 'Security scanner',
  recon: 'Sensitive file probe',
  credential_stuffing: 'Credential stuffing',
  brute_force: 'Brute force',
  account_takeover: 'Account takeover',
};

export const RULE_COLOR: Record<AttackRule, string> = {
  sqli: '#f43f5e',
  xss: '#f97316',
  lfi: '#fbbf24',
  cmdi: '#e11d48',
  ssrf: '#a78bfa',
  jndi: '#ec4899',
  ssti: '#fb7185',
  scanner: '#38bdf8',
  recon: '#2dd4bf',
  credential_stuffing: '#818cf8',
  brute_force: '#6366f1',
  account_takeover: '#c084fc',
};

export function RuleBadge({ rule }: { rule: AttackRule }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-zinc-300">
      <span className="size-2 shrink-0 rounded-full" style={{ background: RULE_COLOR[rule] }} />
      {RULE_LABEL[rule] ?? rule}
    </span>
  );
}

export const LICENSE_CATEGORY_LABEL: Record<LicenseCategory, string> = {
  permissive: 'Permissive',
  weak_copyleft: 'Weak copyleft',
  strong_copyleft: 'Strong copyleft',
  network_copyleft: 'Network copyleft',
  public_domain: 'Public domain',
  proprietary: 'Proprietary',
  unknown: 'Unknown',
};
export const LICENSE_CATEGORY_TONE: Record<LicenseCategory, BadgeTone> = {
  permissive: 'emerald',
  weak_copyleft: 'sky',
  strong_copyleft: 'amber',
  network_copyleft: 'orange',
  public_domain: 'emerald',
  proprietary: 'violet',
  unknown: 'neutral',
};

const METHOD_TONE: Record<string, string> = {
  GET: 'text-sky-300',
  POST: 'text-emerald-300',
  PUT: 'text-amber-300',
  PATCH: 'text-violet-300',
  DELETE: 'text-rose-300',
};

export function Method({ method }: { method: string }) {
  return <span className={clsx('inline-block w-14 shrink-0 font-mono text-[11px] font-semibold', METHOD_TONE[method] ?? 'text-zinc-400')}>{method}</span>;
}

export const ECOSYSTEM_LABEL: Record<string, string> = {
  npm: 'npm',
  PyPI: 'PyPI',
  Go: 'Go',
  Maven: 'Maven',
  'crates.io': 'crates.io',
  RubyGems: 'RubyGems',
  Packagist: 'Packagist',
  NuGet: 'NuGet',
};

// ------------------------------------------------------------------------------------------- filters

/** A search param with a default; setting the default (or empty) removes it and resets paging. */
export function useParam(name: string, fallback = ''): [string, (v: string | null) => void] {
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

/** Comma-separated multi-value search param. */
export function useListParam(name: string): [string[], (v: string[]) => void] {
  const [raw, set] = useParam(name);
  const list = raw ? raw.split(',').filter(Boolean) : [];
  return [list, (v) => set(v.join(','))];
}

export function usePage(limit: number): [number, (offset: number) => void] {
  const [page, setPage] = useParam('page', '1');
  const offset = Math.max(0, (Number(page) || 1) - 1) * limit;
  return [offset, (o) => setPage(String(Math.floor(o / limit) + 1))];
}

export function Pager({ offset, limit, total, onOffset }: { offset: number; limit: number; total: number; onOffset: (offset: number) => void }) {
  if (total <= limit && offset === 0) return null;
  const end = Math.min(total, offset + limit);
  return (
    <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 px-4 py-2 text-xs text-zinc-500">
      <span className="tabular">
        {formatNumber(Math.min(total, offset + 1))}–{formatNumber(end)} of {formatNumber(total)}
      </span>
      <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - limit))} aria-label="Previous page">
        Prev
      </Button>
      <Button size="xs" variant="ghost" disabled={end >= total} onClick={() => onOffset(offset + limit)} aria-label="Next page">
        Next
        <ChevronRight className="size-3.5" />
      </Button>
    </div>
  );
}

/** Toggle chip used for quick filters (severity, tags). */
export function FilterChip({
  active,
  onClick,
  children,
  count,
  dot,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  count?: number;
  dot?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        'focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs font-medium whitespace-nowrap transition-colors',
        active ? 'border-accent-500/50 bg-accent-500/10 text-zinc-100' : 'border-zinc-800 bg-zinc-900/50 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
      )}
    >
      {dot && <span className={clsx('size-2 rounded-full', dot)} />}
      {children}
      {count !== undefined && <span className={clsx('tabular text-[10px]', active ? 'text-accent-200' : 'text-zinc-500')}>{formatNumber(count)}</span>}
    </button>
  );
}

// ------------------------------------------------------------------------------------------- uploads

/** Drop zone / file picker. Calls `onFile` with the chosen file; larger files than `maxBytes` are rejected. */
export function FileDrop({
  onFile,
  accept,
  hint,
  file,
  maxBytes,
  compact,
}: {
  onFile: (file: File) => void;
  accept?: string;
  hint?: ReactNode;
  file?: { name: string; size: number } | null;
  maxBytes?: number;
  compact?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const take = (f: File | undefined) => {
    if (!f) return;
    if (maxBytes && f.size > maxBytes) {
      toast.error(`${f.name} is larger than ${formatBytes(maxBytes)}`);
      return;
    }
    onFile(f);
  };
  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        take(e.dataTransfer.files[0]);
      }}
      className={clsx(
        'flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed text-center transition-colors',
        compact ? 'px-4 py-4' : 'px-4 py-7',
        over ? 'border-accent-500/60 bg-accent-500/5' : 'border-zinc-700 bg-zinc-950/40',
      )}
    >
      <Upload className="size-4 text-zinc-500" />
      {file ? (
        <div className="text-[13px] text-zinc-200">
          <span className="font-mono">{file.name}</span> <span className="text-xs text-zinc-500">({formatBytes(file.size)})</span>
        </div>
      ) : (
        <div className="text-[13px] text-zinc-300">Drop a file here</div>
      )}
      <Button size="xs" variant="secondary" onClick={() => input.current?.click()}>
        {file ? 'Choose another file' : 'Choose a file'}
      </Button>
      {hint && <div className="max-w-md text-xs text-zinc-500">{hint}</div>}
      <input
        ref={input}
        type="file"
        accept={accept}
        className="hidden"
        onChange={(e) => {
          take(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
    </div>
  );
}

/** The documented CI upload: a raw lockfile or SBOM posted with an API key. */
export function ciSnippet(service = 'checkout', filename = 'bom.json'): string {
  const origin = typeof window === 'undefined' ? 'https://vigil.example.com' : window.location.origin;
  return [
    `curl -fsS -X POST \\`,
    `  -H "Authorization: Bearer $VIGIL_API_KEY" \\`,
    `  --data-binary @${filename} \\`,
    `  "${origin}/api/v1/appsec/sbom?service=${service}&filename=${filename}&source=ci"`,
  ].join('\n');
}

export const shortId = (id: string) => id.slice(0, 8);
