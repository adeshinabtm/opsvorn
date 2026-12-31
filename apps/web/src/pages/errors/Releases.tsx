// Release health: every release per service with crash-free rates, adoption and error rates, a
// release detail (new, regressed and top issues, commits) and a side-by-side comparison.
import { clsx } from 'clsx';
import { serviceLabel } from '@shared/apm';
import { ArrowDownRight, ArrowRight, ArrowUpRight, GitBranch, GitCommitHorizontal, GitCompareArrows, PackageCheck, Search } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Input, Select } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { formatCompact, formatDateTime, formatNumber, formatPct, relativeTime, pluralize } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { useCompare, useRelease, useReleases, useReleaseServices } from './api';
import { IssueTable } from './Inbox';
import { ErrorsHeader, useParam } from './common';
import type { IssueSummary, ReleaseHealth } from './types';

const releaseHref = (service: string, version: string) => `/errors/releases/detail?service=${encodeURIComponent(service)}&version=${encodeURIComponent(version)}`;
const compareHref = (service: string, a: string, b: string) => `/errors/releases/compare?service=${encodeURIComponent(service)}&a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`;
const compactCount = (n: number, word: string) => `${formatCompact(n)} ${n === 1 ? word : `${word}s`}`;
const fmtDelta = (d: number, digits: number) => new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(d);

/** Colour for a crash-free percentage. */
function healthTone(v: number | null): 'emerald' | 'amber' | 'rose' | 'neutral' {
  if (v === null) return 'neutral';
  return v >= 99.5 ? 'emerald' : v >= 98 ? 'amber' : 'rose';
}

const TONE_TEXT = { emerald: 'text-emerald-300', amber: 'text-amber-300', rose: 'text-rose-300', neutral: 'text-zinc-500' } as const;

function CrashFree({ value, sub }: { value: number | null; sub?: string }) {
  return (
    <span className="inline-flex flex-col items-end">
      <span className={clsx('tabular', TONE_TEXT[healthTone(value)])}>{value === null ? '—' : formatPct(value, 2)}</span>
      {sub && <span className="text-[10px] text-zinc-600">{sub}</span>}
    </span>
  );
}

function AdoptionBar({ value }: { value: number | null }) {
  if (value === null) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <span className="inline-flex items-center gap-2">
      <span className="h-1.5 w-16 overflow-hidden rounded-full bg-zinc-800">
        <span className="block h-full rounded-full bg-accent-400" style={{ width: `${Math.min(100, Math.max(1, value))}%` }} />
      </span>
      <span className="w-11 text-right text-xs tabular text-zinc-300">{formatPct(value, 1)}</span>
    </span>
  );
}

// ------------------------------------------------------------------------------- list

export function ReleasesPage() {
  useDocumentTitle('Releases');
  const services = useReleaseServices();
  const [service, setService] = useParam('service', '');
  const [q, setQ] = useParam('q', '');
  const [draft, setDraft] = useState(q);
  const debounced = useDebounced(draft, 300);
  useEffect(() => {
    if (debounced !== q) setQ(debounced);
    // Only a settled draft writes the URL; q changing elsewhere must not loop back.
  }, [debounced]);
  const releases = useReleases({ service: service || undefined, q: q || undefined });
  const list = releases.data?.releases ?? [];
  const navigate = useNavigate();
  const [pick, setPick] = useState<string[]>([]);
  const pickKey = (r: ReleaseHealth) => `${r.service}\u0000${r.version}`;
  const picked = pick.map((k) => list.find((r) => pickKey(r) === k)).filter((r): r is ReleaseHealth => Boolean(r));
  const canCompare = picked.length === 2 && picked[0]!.service === picked[1]!.service;

  return (
    <div>
      <ErrorsHeader
        tab="releases"
        actions={
          <Button
            size="sm"
            icon={<GitCompareArrows />}
            disabled={!canCompare}
            title={canCompare ? undefined : 'Tick two releases of the same service'}
            onClick={() => {
              const [x, y] = picked;
              navigate(compareHref(x!.service, x!.version, y!.version));
            }}
          >
            Compare{picked.length ? ` (${picked.length}/2)` : ''}
          </Button>
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select
          inputSize="sm"
          className="w-52"
          value={service}
          onChange={(e) => setService(e.target.value)}
          placeholder="All services"
          options={(services.data?.services ?? []).map((s) => ({ value: s, label: serviceLabel(s) }))}
        />
        <Input inputSize="sm" className="w-64" leading={<Search className="size-3.5" />} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Filter versions" />
        <span className="ml-auto text-xs text-zinc-500">Crash-free rates come from RUM and mobile sessions; adoption is the share of the last 24 hours of traffic.</span>
      </div>
      {releases.error && !releases.data ? (
        <ErrorState error={releases.error} onRetry={() => void releases.refetch()} />
      ) : !releases.data ? (
        <LoadingState />
      ) : list.length === 0 ? (
        <EmptyState
          icon={<GitBranch />}
          title="No releases yet"
          description="Releases appear when events carry a release (service.version in OpenTelemetry, a compatible SDK release, or RUM version), or when a deploy is reported."
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-zinc-800">
          <Table>
            <THead>
              <TH className="w-8" />
              <TH>Release</TH>
              <TH className="text-right">Crash-free sessions</TH>
              <TH className="text-right">Crash-free users</TH>
              <TH>Adoption</TH>
              <TH className="text-right">Errors / h</TH>
              <TH className="text-right">Events</TH>
              <TH className="text-right">New</TH>
              <TH priority={3} className="text-right">Regressed</TH>
              <TH className="text-right">First seen</TH>
            </THead>
            <tbody>
              {list.map((r) => {
                const k = pickKey(r);
                const on = pick.includes(k);
                return (
                  <TR key={k} selected={on} onClick={() => navigate(releaseHref(r.service, r.version))}>
                    <TD onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`Pick ${r.version} to compare`}
                        className="size-3.5 accent-[var(--color-accent-500)]"
                        checked={on}
                        onChange={() => setPick((p) => (p.includes(k) ? p.filter((x) => x !== k) : [...p.slice(-1), k]))}
                      />
                    </TD>
                    <TD>
                      <Link to={releaseHref(r.service, r.version)} onClick={(e) => e.stopPropagation()} className="font-mono font-medium text-zinc-100 hover:text-accent-200">
                        {r.version}
                      </Link>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                        <span>{r.service}</span>
                        {r.envs.slice(0, 2).map((e) => (
                          <Badge key={e} tone="neutral">
                            {e}
                          </Badge>
                        ))}
                        {r.commitCount > 0 && (
                          <span className="inline-flex items-center gap-0.5">
                            <GitCommitHorizontal className="size-3" />
                            {r.commitCount}
                          </span>
                        )}
                      </div>
                    </TD>
                    <TD className="text-right">
                      <CrashFree value={r.crashFreeSessions} sub={r.sessions ? compactCount(r.sessions, 'session') : undefined} />
                    </TD>
                    <TD className="text-right">
                      <CrashFree value={r.crashFreeUsers} sub={r.users ? compactCount(r.users, 'user') : undefined} />
                    </TD>
                    <TD>
                      <AdoptionBar value={r.adoption} />
                    </TD>
                    <TD className="text-right tabular text-zinc-300">{formatNumber(r.errorsPerHour)}</TD>
                    <TD className="text-right tabular text-zinc-300">{formatCompact(r.events)}</TD>
                    <TD className={clsx('text-right tabular', r.newIssues ? 'text-sky-300' : 'text-zinc-600')}>{r.newIssues}</TD>
                    <TD priority={3} className={clsx('text-right tabular', r.regressedIssues ? 'text-orange-300' : 'text-zinc-600')}>{r.regressedIssues}</TD>
                    <TD className="text-right text-xs text-zinc-500" title={formatDateTime(r.firstSeenAt)}>
                      {relativeTime(r.deployedAt ?? r.firstSeenAt)}
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------- detail

function Delta({ now, before, unit = '', better = 'up', digits = 2 }: { now: number | null; before: number | null | undefined; unit?: string; better?: 'up' | 'down'; digits?: number }) {
  if (now === null || before === null || before === undefined) return null;
  const d = Math.round((now - before) * 10 ** digits) / 10 ** digits;
  if (!d) return <span className="text-zinc-500">no change vs previous</span>;
  const good = better === 'up' ? d > 0 : d < 0;
  const Icon = d > 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={clsx('inline-flex items-center gap-0.5', good ? 'text-emerald-300' : 'text-rose-300')}>
      <Icon className="size-3" />
      {d > 0 ? '+' : ''}
      {fmtDelta(d, digits)}
      {unit} vs previous
    </span>
  );
}

export function ReleaseDetailPage() {
  const [params] = useSearchParams();
  const service = params.get('service') ?? '';
  const version = params.get('version') ?? '';
  useDocumentTitle(version ? `Release ${version}` : 'Release');
  const detail = useRelease(service, version);
  if (!service || !version) return <EmptyState title="Pick a release" action={<ButtonLink to="/errors/releases">All releases</ButtonLink>} />;
  if (detail.error && !detail.data) return <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />;
  if (!detail.data) return <LoadingState />;
  const { release, health: h, previous: p, series } = detail.data;
  const points = series.points;
  return (
    <div>
      <PageHeader
        back={{ to: `/errors/releases?service=${encodeURIComponent(service)}`, label: 'Releases' }}
        icon={<PackageCheck />}
        title={<span className="font-mono">{release.version}</span>}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <span>{release.service}</span>
            {release.envs.map((e) => (
              <Badge key={e} tone="neutral">
                {e}
              </Badge>
            ))}
            <span className="text-zinc-500">
              {release.deployedAt ? `Deployed ${relativeTime(release.deployedAt)}` : `First seen ${relativeTime(release.firstSeenAt)}`} · last seen {relativeTime(release.lastSeenAt)}
            </span>
          </span>
        }
        actions={
          p ? (
            <ButtonLink to={compareHref(service, p.version, release.version)} size="sm" icon={<GitCompareArrows />}>
              Compare with {p.version}
            </ButtonLink>
          ) : undefined
        }
      />
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat
          label="Crash-free sessions"
          tone={healthTone(h.crashFreeSessions)}
          value={h.crashFreeSessions === null ? '—' : formatPct(h.crashFreeSessions, 2)}
          sub={p?.crashFreeSessions != null && h.crashFreeSessions !== null ? <Delta now={h.crashFreeSessions} before={p.crashFreeSessions} unit=" pts" /> : compactCount(h.sessions, 'session')}
        />
        <Stat label="Crash-free users" tone={healthTone(h.crashFreeUsers)} value={h.crashFreeUsers === null ? '—' : formatPct(h.crashFreeUsers, 2)} sub={<Delta now={h.crashFreeUsers} before={p?.crashFreeUsers} unit=" pts" />} />
        <Stat label="Adoption" value={h.adoption === null ? '—' : formatPct(h.adoption, 1)} sub="of the last 24 hours" />
        <Stat label="Errors per hour" value={formatNumber(h.errorsPerHour)} sub={<Delta now={h.errorsPerHour} before={p?.errorsPerHour} better="down" digits={1} />} />
        <Stat label="New issues" value={h.newIssues} tone={h.newIssues ? 'sky' : 'neutral'} sub={p ? `${p.newIssues} in ${p.version}` : undefined} />
        <Stat label="Regressed" value={h.regressedIssues} tone={h.regressedIssues ? 'amber' : 'neutral'} sub={p ? `${p.regressedIssues} in ${p.version}` : undefined} />
      </div>
      <SectionCard
        title="Events and crashed sessions"
        actions={
          <span className="text-xs text-zinc-500 tabular">
            {compactCount(h.events, 'error event')} · {compactCount(h.sessions, 'session')}
          </span>
        }
        bodyClassName="px-3 pt-2 pb-1"
        className="mb-5"
      >
        <TimeseriesChart
          type="bars"
          height={170}
          series={[
            { key: 'events', label: 'Error events', color: '#fb7185', points: points.map((x) => [x.ts, x.events]) },
            { key: 'crashed', label: 'Crashed sessions', color: '#f59e0b', points: points.map((x) => [x.ts, x.crashed]) },
          ]}
          emptyLabel="No events in this release yet"
        />
      </SectionCard>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-5">
          <IssuesSection title="New in this release" empty="No issues first seen in this release." issues={withReleaseCounts(detail.data.newIssues)} />
          <IssuesSection title="Regressed in this release" empty="Nothing came back in this release." issues={withReleaseCounts(detail.data.regressedIssues)} />
          <IssuesSection title="Most frequent in this release" empty="No events in this release." issues={withReleaseCounts(detail.data.topIssues)} />
        </div>
        <SectionCard title="Commits" icon={<GitCommitHorizontal />} bodyClassName="divide-y divide-zinc-800/70">
          {release.commits.length === 0 ? (
            <p className="p-3 text-xs text-zinc-500">No commits reported for this release. Deploy events with commits (or the CI integration) fill this in and power suspect commits.</p>
          ) : (
            release.commits.slice(0, 40).map((c) => (
              <div key={c.sha} className="px-3 py-2 text-xs">
                <div className="flex items-center gap-2">
                  {c.url ? (
                    <a href={c.url} target="_blank" rel="noreferrer" className="font-mono text-accent-300 hover:text-accent-200">
                      {c.sha.slice(0, 7)}
                    </a>
                  ) : (
                    <span className="font-mono text-zinc-300">{c.sha.slice(0, 7)}</span>
                  )}
                  <span className="truncate text-zinc-500">{c.author ?? ''}</span>
                </div>
                <div className="mt-0.5 line-clamp-2 text-zinc-200">{c.message ?? '(no message)'}</div>
                {c.files && c.files.length > 0 && <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{c.files.slice(0, 3).join(', ')}{c.files.length > 3 ? ` +${c.files.length - 3}` : ''}</div>}
              </div>
            ))
          )}
        </SectionCard>
      </div>
    </div>
  );
}

/** Shows each issue's events in the release, with its all-time total under it when that differs. */
const withReleaseCounts = (issues: Array<IssueSummary & { releaseCount: number }>) => issues.map((i) => ({ ...i, windowCount: i.releaseCount }));

function IssuesSection({ title, empty, issues, actions }: { title: string; empty: string; issues: Array<IssueSummary & { windowCount?: number }>; actions?: ReactNode }) {
  return (
    <SectionCard title={title} actions={actions} bodyClassName={issues.length ? 'p-0' : 'p-3'}>
      {issues.length ? <IssueTable issues={issues} showStatus compact usersLabel="All-time users" /> : <p className="text-xs text-zinc-500">{empty}</p>}
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------- compare

export function ReleaseComparePage() {
  const [params, setParams] = useSearchParams();
  const service = params.get('service') ?? '';
  const a = params.get('a') ?? '';
  const b = params.get('b') ?? '';
  useDocumentTitle(a && b ? `${a} vs ${b}` : 'Compare releases');
  const services = useReleaseServices();
  const releases = useReleases({ service: service || undefined });
  const versions = useMemo(() => (releases.data?.releases ?? []).filter((r) => r.service === service).map((r) => r.version), [releases.data, service]);
  const cmp = useCompare(service, a, b);
  const set = (patch: Record<string, string>) =>
    setParams(
      (prev) => {
        const n = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) if (v) n.set(k, v);
        else n.delete(k);
        return n;
      },
      { replace: true },
    );
  const options = versions.map((v) => ({ value: v, label: v }));
  return (
    <div>
      <PageHeader back={{ to: '/errors/releases', label: 'Releases' }} icon={<GitCompareArrows />} title="Compare releases" description="Health side by side, and the issues only one of them has." />
      <div className="mb-5 flex flex-wrap items-end gap-2">
        <Select inputSize="sm" className="w-52" value={service} onChange={(e) => set({ service: e.target.value, a: '', b: '' })} placeholder="Service" options={(services.data?.services ?? []).map((s) => ({ value: s, label: serviceLabel(s) }))} />
        <Select inputSize="sm" className="w-44" value={a} onChange={(e) => set({ a: e.target.value })} placeholder="Baseline" options={options} />
        <ArrowRight className="mb-2 size-4 text-zinc-600" />
        <Select inputSize="sm" className="w-44" value={b} onChange={(e) => set({ b: e.target.value })} placeholder="Candidate" options={options} />
      </div>
      {!service || !a || !b ? (
        <EmptyState compact icon={<GitCompareArrows />} title="Pick a service and two releases" />
      ) : a === b ? (
        <EmptyState compact title="Pick two different releases" />
      ) : cmp.error && !cmp.data ? (
        <ErrorState error={cmp.error} onRetry={() => void cmp.refetch()} />
      ) : !cmp.data ? (
        <LoadingState />
      ) : (
        <>
          <div className="mb-5 overflow-hidden rounded-xl border border-zinc-800">
            <Table>
              <THead>
                <TH>Metric</TH>
                <TH className="text-right font-mono">{cmp.data.a.version}</TH>
                <TH className="text-right font-mono">{cmp.data.b.version}</TH>
                <TH className="text-right">Change</TH>
              </THead>
              <tbody>
                <CompareRow label="Crash-free sessions" a={cmp.data.a.crashFreeSessions} b={cmp.data.b.crashFreeSessions} fmt={(v) => formatPct(v, 2)} unit=" pts" />
                <CompareRow label="Crash-free users" a={cmp.data.a.crashFreeUsers} b={cmp.data.b.crashFreeUsers} fmt={(v) => formatPct(v, 2)} unit=" pts" />
                <CompareRow label="Errors per hour" a={cmp.data.a.errorsPerHour} b={cmp.data.b.errorsPerHour} fmt={formatNumber} better="down" digits={1} />
                <CompareRow label="Error events" a={cmp.data.a.events} b={cmp.data.b.events} fmt={formatNumber} neutral digits={0} />
                <CompareRow label="New issues" a={cmp.data.a.newIssues} b={cmp.data.b.newIssues} fmt={formatNumber} better="down" digits={0} />
                <CompareRow label="Regressed issues" a={cmp.data.a.regressedIssues} b={cmp.data.b.regressedIssues} fmt={formatNumber} better="down" digits={0} />
                <CompareRow label="Adoption" a={cmp.data.a.adoption} b={cmp.data.b.adoption} fmt={(v) => formatPct(v, 1)} unit=" pts" neutral digits={1} />
                <CompareRow label="Sessions" a={cmp.data.a.sessions} b={cmp.data.b.sessions} fmt={formatNumber} neutral digits={0} />
              </tbody>
            </Table>
          </div>
          <p className="mb-3 text-xs text-zinc-500">{cmp.data.shared === 1 ? '1 issue occurs' : `${pluralize(cmp.data.shared, 'issue')} occur`} in both releases.</p>
          <div className="grid gap-5 xl:grid-cols-2">
            <IssuesSection title={`Only in ${cmp.data.b.version}`} empty="No issue is unique to this release." issues={withReleaseCounts(cmp.data.onlyInB)} />
            <IssuesSection title={`Only in ${cmp.data.a.version} (gone in ${cmp.data.b.version})`} empty="Every issue of the baseline still occurs." issues={withReleaseCounts(cmp.data.onlyInA)} />
          </div>
        </>
      )}
    </div>
  );
}

function CompareRow({
  label,
  a,
  b,
  fmt,
  unit = '',
  better = 'up',
  neutral,
  digits = 2,
}: {
  label: string;
  a: number | null;
  b: number | null;
  fmt: (v: number) => string;
  unit?: string;
  better?: 'up' | 'down';
  neutral?: boolean;
  digits?: number;
}) {
  const d = a === null || b === null ? null : Math.round((b - a) * 10 ** digits) / 10 ** digits;
  const good = d !== null && (better === 'up' ? d > 0 : d < 0);
  return (
    <TR>
      <TD className="text-zinc-300">{label}</TD>
      <TD className="text-right tabular text-zinc-400">{a === null ? '—' : fmt(a)}</TD>
      <TD className="text-right tabular text-zinc-100">{b === null ? '—' : fmt(b)}</TD>
      <TD className={clsx('text-right tabular', d === null || d === 0 || neutral ? 'text-zinc-500' : good ? 'text-emerald-300' : 'text-rose-300')}>
        {d === null ? '—' : d === 0 ? '0' : `${d > 0 ? '+' : ''}${fmtDelta(d, digits)}${unit}`}
      </TD>
    </TR>
  );
}
