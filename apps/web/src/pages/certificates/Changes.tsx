// Certificate change feed: renewals, replacements, issuer and key changes, trust and grade shifts.
import { CERT_CHANGE_KINDS, CERT_CHANGE_LABELS, formatHostPort, type CertChange, type CertChangeKind } from '@shared/certs';
import { clsx } from 'clsx';
import { ArrowRight, History, X } from 'lucide-react';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { EmptyState, QueryState } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { formatDate, formatDateTime, pluralize, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { CHANGE_RANGES, useCertChanges, type ChangeRange } from './api';
import { CertsHeader, CHANGE_ICONS, CHANGE_SEVERITY, shortFingerprint, useParam } from './util';

const RANGE_OPTIONS: Array<{ value: ChangeRange; label: string }> = [
  { value: '24h', label: '24h' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
];

export default function CertChanges() {
  useDocumentTitle('Certificate changes');
  const [show, setShow] = useParam('show', 'unexpected');
  const [rawRange, setRange] = useParam('range', '30d');
  const [kind, setKind] = useParam('kind');
  const [endpoint, setEndpoint] = useParam('endpoint');
  const range: ChangeRange = rawRange in CHANGE_RANGES ? (rawRange as ChangeRange) : '30d';
  const unexpected = show !== 'all';
  const changes = useCertChanges({ range, unexpected, endpointId: endpoint || undefined, limit: 1000 });
  const first = changes.data?.[0];

  return (
    <div>
      <CertsHeader tab="changes" />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SegmentedControl
          value={unexpected ? 'unexpected' : 'all'}
          onChange={(v) => setShow(v === 'unexpected' ? null : v)}
          options={[
            { value: 'unexpected', label: 'Unexpected' },
            { value: 'all', label: 'All changes' },
          ]}
        />
        <SegmentedControl value={range} onChange={(v) => setRange(v === '30d' ? null : v)} options={RANGE_OPTIONS} />
        {endpoint && (
          <span className="inline-flex h-7 items-center gap-1 rounded-full border border-accent-500/40 bg-accent-500/10 pr-1 pl-2.5 text-xs text-accent-100">
            Endpoint
            <Link to={`/certificates/${endpoint}`} className="font-mono text-accent-200 hover:underline">
              {first?.endpointId === endpoint ? formatHostPort(first.host, first.port) : 'details'}
            </Link>
            <button
              type="button"
              aria-label="Show changes for every endpoint"
              onClick={() => setEndpoint(null)}
              className="ml-0.5 flex size-5 cursor-pointer items-center justify-center rounded-full text-accent-200 hover:bg-accent-500/20"
            >
              <X className="size-3" />
            </button>
          </span>
        )}
        <p className="text-xs text-zinc-500">
          {unexpected
            ? 'Replacements, issuer changes, broken trust and grade drops. Renewals inside the renewal window are hidden.'
            : 'Every certificate change, including expected renewals.'}
        </p>
      </div>
      <QueryState query={changes}>
        {(list) => <ChangeFeed changes={list} kind={kind as CertChangeKind | ''} onKind={setKind} unexpected={unexpected} rangeLabel={RANGE_OPTIONS.find((r) => r.value === range)!.label} />}
      </QueryState>
    </div>
  );
}

function ChangeFeed({
  changes,
  kind,
  onKind,
  unexpected,
  rangeLabel,
}: {
  changes: CertChange[];
  kind: CertChangeKind | '';
  onKind: (k: string | null) => void;
  unexpected: boolean;
  rangeLabel: string;
}) {
  const counts = useMemo(() => {
    const m = new Map<CertChangeKind, number>();
    for (const c of changes) m.set(c.kind, (m.get(c.kind) ?? 0) + 1);
    return CERT_CHANGE_KINDS.filter((k) => m.has(k)).map((k) => ({ kind: k, count: m.get(k)! }));
  }, [changes]);
  const shown = kind ? changes.filter((c) => c.kind === kind) : changes;
  const days = useMemo(() => groupByDay(shown), [shown]);

  if (!changes.length) {
    return (
      <Card>
        <EmptyState
          icon={<History />}
          title={unexpected ? `No unexpected changes in the last ${rangeLabel}` : `No changes in the last ${rangeLabel}`}
          description={
            unexpected
              ? 'Every certificate change in this period was a planned renewal. Switch to "All changes" to see them.'
              : 'Opsvorn records a change whenever a scan finds a new certificate, issuer, key, trust state or grade.'
          }
        />
      </Card>
    );
  }

  return (
    <>
      {counts.length > 1 && (
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          {counts.map(({ kind: k, count }) => {
            const Icon = CHANGE_ICONS[k];
            const active = kind === k;
            return (
              <button
                key={k}
                type="button"
                onClick={() => onKind(active ? null : k)}
                className={clsx(
                  'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors',
                  active ? 'border-accent-500/50 bg-accent-500/15 text-accent-100' : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                )}
              >
                <Icon className="size-3.5" />
                {CERT_CHANGE_LABELS[k]}
                <span className="tabular text-zinc-500">{count}</span>
              </button>
            );
          })}
        </div>
      )}
      <div className="flex flex-col gap-5">
        {days.map((d) => (
          <section key={d.key}>
            <div className="mb-2 flex items-baseline gap-2">
              <h2 className="text-xs font-semibold text-zinc-300">{d.label}</h2>
              <span className="text-[11px] text-zinc-600">{pluralize(d.items.length, 'change')}</span>
            </div>
            <Card className="divide-y divide-zinc-800/70">
              {d.items.map((c) => (
                <ChangeItem key={c.id} change={c} />
              ))}
            </Card>
          </section>
        ))}
      </div>
    </>
  );
}

function groupByDay(changes: CertChange[]): Array<{ key: string; label: string; items: CertChange[] }> {
  const out: Array<{ key: string; label: string; items: CertChange[] }> = [];
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  for (const c of changes) {
    const d = new Date(c.at);
    const key = d.toDateString();
    let group = out[out.length - 1];
    if (!group || group.key !== key) {
      const label = same(d, today) ? 'Today' : same(d, yesterday) ? 'Yesterday' : d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
      group = { key, label, items: [] };
      out.push(group);
    }
    group.items.push(c);
  }
  return out;
}

/** One change with its before → after values. `showEndpoint` links the endpoint (off on its own page). */
export function ChangeItem({ change: c, showEndpoint = true, className }: { change: CertChange; showEndpoint?: boolean; className?: string }) {
  const Icon = CHANGE_ICONS[c.kind];
  const sev = CHANGE_SEVERITY[c.severity];
  const diff = diffRows(c.before, c.after);
  return (
    <div className={clsx('flex gap-3 px-4 py-3', className)}>
      <div className={clsx('mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset', sev.icon)}>
        <Icon className="size-3.5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-medium text-zinc-100">{c.title}</span>
          {showEndpoint && (
            <Link to={`/certificates/${c.endpointId}`} className="font-mono text-xs text-accent-300 hover:text-accent-200">
              {formatHostPort(c.host, c.port)}
            </Link>
          )}
          {c.expected ? (
            <Badge tone="neutral">Expected</Badge>
          ) : (
            <Badge tone={sev.tone} title="Not a planned renewal">
              {c.severity === 'info' ? 'Unexpected' : sev.label}
            </Badge>
          )}
          <span className="ml-auto text-[11px] whitespace-nowrap text-zinc-500" title={formatDateTime(c.at, { year: 'numeric', second: '2-digit' })}>
            {relativeTime(c.at)}
          </span>
        </div>
        {c.detail && <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">{c.detail}</p>}
        {diff.length > 0 && (
          <div className="mt-2 grid w-fit max-w-full grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 rounded-lg border border-zinc-800/80 bg-zinc-950/40 px-3 py-2 text-xs">
            {diff.map((r) => (
              <div key={r.key} className="contents">
                <span className="text-zinc-500">{r.label}</span>
                <span className="truncate font-mono text-zinc-400 line-through decoration-zinc-600" title={r.before}>
                  {r.before}
                </span>
                <ArrowRight className="size-3 text-zinc-600" />
                <span className="truncate font-mono text-zinc-200" title={r.after}>
                  {r.after}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const DIFF_FIELDS: Array<{ key: string; label: string; format?: (v: unknown) => string }> = [
  { key: 'subject', label: 'Subject' },
  { key: 'issuer', label: 'Issuer' },
  { key: 'key', label: 'Key' },
  { key: 'grade', label: 'Grade' },
  { key: 'notAfter', label: 'Expires', format: (v) => (typeof v === 'number' ? formatDate(v) : '—') },
  { key: 'serial', label: 'Serial', format: (v) => (typeof v === 'string' && v.length > 20 ? `${v.slice(0, 10)}…${v.slice(-6)}` : String(v ?? '—')) },
  { key: 'fingerprint', label: 'SHA-256', format: (v) => shortFingerprint(typeof v === 'string' ? v : null) },
];

/** Fields present on both sides that differ (one-sided fields are already described by the detail text). */
function diffRows(before: Record<string, unknown> | null, after: Record<string, unknown> | null): Array<{ key: string; label: string; before: string; after: string }> {
  if (!before || !after) return [];
  const rows: Array<{ key: string; label: string; before: string; after: string }> = [];
  for (const f of DIFF_FIELDS) {
    if (!(f.key in before) || !(f.key in after)) continue;
    const b = before[f.key];
    const a = after[f.key];
    if (JSON.stringify(b) === JSON.stringify(a)) continue;
    const fmt = f.format ?? ((v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v)));
    const fb = fmt(b);
    const fa = fmt(a);
    if (fb === fa) continue;
    rows.push({ key: f.key, label: f.label, before: fb, after: fa });
  }
  // Fingerprint and serial always change together; the serial says enough.
  return rows.some((r) => r.key === 'serial') ? rows.filter((r) => r.key !== 'fingerprint') : rows;
}
