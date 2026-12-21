// Releases: adoption over time, per-version health, and a version-to-version comparison.
import { compareVersions, type MobileApp, type MobileAppsResponse, type MobileRelease, type MobileReleaseCompare, type MobileReleases } from '@shared/mobile';
import { clsx } from 'clsx';
import { ArrowRight, GitCompareArrows, Rocket } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Card } from '../../components/ui';
import { formatCompact, formatMs, formatPct, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useMobileCompare, useMobileReleases } from './api';
import {
  AppRoute,
  CrashKindBadge,
  crashFreeText,
  Delta,
  FilterSelect,
  formatCrashFree,
  HealthBadgeView,
  issueHref,
  IssueStatusBadge,
  MobileHeader,
  ShareBar,
  useMobileHref,
  useMobileQuery,
  useParam,
} from './common';

export default function MobileReleasesPage() {
  return <AppRoute>{(app, data) => <Releases app={app} data={data} />}</AppRoute>;
}

function Releases({ app, data: apps }: { app: MobileApp; data: MobileAppsResponse }) {
  useDocumentTitle(`Releases · ${app.name}`);
  const { range } = useMobileQuery('7d');
  const releases = useMobileReleases(app.id, { from: range.from, to: range.to });
  return (
    <div>
      <MobileHeader tab="releases" app={app} apps={apps.apps} range={range} />
      <QueryState query={releases}>
        {(data) =>
          data.releases.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Rocket />}
                title="No releases in this range"
                description="Each app version the SDK reports becomes a release, with adoption, crash-free rates and the issues it introduced."
              />
            </Card>
          ) : (
            <ReleasesBody app={app} data={data} from={range.from} to={range.to} onZoom={range.setAbsolute} />
          )
        }
      </QueryState>
    </div>
  );
}

function ReleasesBody({ app, data, from, to, onZoom }: { app: MobileApp; data: MobileReleases; from: number; to: number; onZoom: (from: number, to: number) => void }) {
  const [mode, setMode] = useState<'sessions' | 'share'>('sessions');
  const series = useMemo(() => {
    const { buckets, series: list } = data.adoption;
    const totals = buckets.map((_, i) => list.reduce((s, x) => s + (x.values[i] ?? 0), 0));
    return list.map((x) => ({
      key: x.version,
      label: x.version === 'other' ? 'Other versions' : x.version,
      color: x.version === 'other' ? '#52525b' : undefined,
      points: buckets.map((t, i): [number, number | null] => {
        const v = x.values[i] ?? 0;
        if (mode === 'sessions') return [t, v];
        return [t, totals[i] ? (100 * v) / totals[i]! : null];
      }),
    }));
  }, [data.adoption, mode]);
  return (
    <div className="flex flex-col gap-4">
      <SectionCard
        title="Adoption"
        description="Sessions per version over time"
        actions={
          <SegmentedControl
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              { value: 'sessions', label: 'Sessions' },
              { value: 'share', label: 'Share' },
            ]}
          />
        }
      >
        <TimeseriesChart
          type="area"
          stacked
          height={200}
          from={from}
          to={to}
          onZoom={onZoom}
          legend="always"
          format={mode === 'share' ? (v) => `${Number(v.toFixed(1))}%` : (v) => formatCompact(v)}
          series={series}
        />
      </SectionCard>
      <ReleaseTable app={app} releases={data.releases} />
      <Compare app={app} releases={data.releases} />
    </div>
  );
}

function ReleaseTable({ app, releases }: { app: MobileApp; releases: MobileRelease[] }) {
  const href = useMobileHref();
  const base = `/mobile/${encodeURIComponent(app.id)}`;
  return (
    <SectionCard title="Versions" description={`${releases.length} version${releases.length === 1 ? '' : 's'} with sessions or crashes in this range`} bodyClassName="p-0">
      <Table>
        <THead>
          <TH>Version</TH>
          <TH>Health</TH>
          <TH className="w-40">Adoption</TH>
          <TH className="text-right">Crash-free sessions</TH>
          <TH className="text-right">Crash-free users</TH>
          <TH className="text-right">Sessions</TH>
          <TH className="text-right">Crashes</TH>
          <TH className="text-right">New issues</TH>
          <TH className="text-right">Cold start p90</TH>
          <TH>First seen</TH>
        </THead>
        <tbody>
          {releases.map((r) => (
            <TR key={r.version}>
              <TD>
                <Link to={href(base, { version: r.version })} className="font-mono text-xs text-zinc-100 hover:text-accent-200">
                  {r.version}
                </Link>
                {r.builds.length > 0 && (
                  <div className="mt-0.5 truncate text-[11px] text-zinc-500" title={r.builds.join(', ')}>
                    build {r.builds.slice(0, 3).join(', ')}
                    {r.builds.length > 3 ? ` +${r.builds.length - 3}` : ''}
                  </div>
                )}
              </TD>
              <TD>
                <HealthBadgeView health={r.health} />
              </TD>
              <TD>
                <div className="flex items-center gap-2">
                  <ShareBar value={r.adoption / 100} className="flex-1" />
                  <span className="tabular w-12 text-right text-xs text-zinc-400">{formatPct(r.adoption, 1)}</span>
                </div>
              </TD>
              <TD className={clsx('tabular text-right', crashFreeText(r.stats.crashFreeSessions))}>{formatCrashFree(r.stats.crashFreeSessions)}</TD>
              <TD className={clsx('tabular text-right', crashFreeText(r.stats.crashFreeUsers))}>{formatCrashFree(r.stats.crashFreeUsers)}</TD>
              <TD className="tabular text-right text-zinc-300">{formatCompact(r.stats.sessions)}</TD>
              <TD className="tabular text-right">
                {r.crashes > 0 ? (
                  <Link to={href(`${base}/crashes`, { version: r.version, status: 'all' })} className="text-rose-300 hover:underline">
                    {formatCompact(r.crashes)}
                  </Link>
                ) : (
                  <span className="text-zinc-500">0</span>
                )}
              </TD>
              <TD className="tabular text-right">
                {r.newIssues > 0 ? (
                  <Link to={href(`${base}/crashes`, { version: r.version, status: 'all', sort: 'first' })} className="text-amber-300 hover:underline">
                    {r.newIssues}
                  </Link>
                ) : (
                  <span className="text-zinc-500">0</span>
                )}
              </TD>
              <TD className="tabular text-right text-zinc-400">{formatMs(r.coldStartP90)}</TD>
              <TD className="text-xs whitespace-nowrap text-zinc-500" title={r.firstSeenAt}>
                {relativeTime(r.firstSeenAt)}
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </SectionCard>
  );
}

function Compare({ app, releases }: { app: MobileApp; releases: MobileRelease[] }) {
  const { query } = useMobileQuery('7d');
  const ordered = useMemo(() => [...releases].sort((a, b) => compareVersions(b.version, a.version)), [releases]);
  const [targetParam, setTarget] = useParam('target');
  const [baseParam, setBase] = useParam('base');
  const target = targetParam || ordered[0]?.version || '';
  const base = baseParam || ordered.find((r) => r.version !== target)?.version || '';
  const options = ordered.map((r) => ({ value: r.version, label: r.version }));
  const enabled = Boolean(base && target && base !== target);
  const compare = useMobileCompare(app.id, { from: query.from, to: query.to, base, target }, enabled);
  return (
    <SectionCard
      title="Compare versions"
      description="Crash-free rates, start-up time and the issues each version introduced or fixed"
      actions={
        <div className="flex items-center gap-2">
          <FilterSelect label="Base" value={base} onChange={(v) => setBase(v || null)} options={options} />
          <ArrowRight className="size-3.5 text-zinc-500" />
          <FilterSelect label="Target" value={target} onChange={(v) => setTarget(v || null)} options={options} />
        </div>
      }
    >
      {!enabled ? (
        <EmptyState compact icon={<GitCompareArrows />} title="Pick two versions" description="Comparison needs at least two versions with data in the range." />
      ) : (
        <QueryState query={compare}>{(data) => <CompareBody app={app} data={data} />}</QueryState>
      )}
    </SectionCard>
  );
}

const CHANGE_META = {
  new: { label: 'New', tone: 'rose' },
  gone: { label: 'Gone', tone: 'emerald' },
  ongoing: { label: 'Ongoing', tone: 'neutral' },
} as const;

function CompareBody({ app, data }: { app: MobileApp; data: MobileReleaseCompare }) {
  const { base, target } = data;
  const pts = (v: number) => `${v.toFixed(2)} pts`;
  const rows: Array<{ label: string; base: number | null; target: number | null; format: (v: number) => string; deltaFormat?: (v: number) => string; higherIsBetter: boolean }> = [
    { label: 'Crash-free sessions', base: base.stats.crashFreeSessions, target: target.stats.crashFreeSessions, format: (v) => formatCrashFree(v), deltaFormat: pts, higherIsBetter: true },
    { label: 'Crash-free users', base: base.stats.crashFreeUsers, target: target.stats.crashFreeUsers, format: (v) => formatCrashFree(v), deltaFormat: pts, higherIsBetter: true },
    { label: 'Sessions', base: base.stats.sessions, target: target.stats.sessions, format: formatCompact, higherIsBetter: true },
    { label: 'Crashes', base: base.crashes, target: target.crashes, format: formatCompact, higherIsBetter: false },
    { label: 'ANR sessions', base: base.stats.anrSessions, target: target.stats.anrSessions, format: formatCompact, higherIsBetter: false },
    { label: 'Cold start p90', base: base.coldStartP90, target: target.coldStartP90, format: formatMs, higherIsBetter: false },
  ];
  const counts = { new: 0, gone: 0, ongoing: 0 };
  for (const i of data.issues) counts[i.change] += 1;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        {rows.map((r) => (
          <div key={r.label} className="rounded-lg border border-zinc-800/80 bg-zinc-950/40 px-3 py-2.5">
            <div className="text-[11px] tracking-wide text-zinc-500 uppercase">{r.label}</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="tabular text-lg font-semibold text-zinc-100">{r.target === null ? '—' : r.format(r.target)}</span>
              <span className="tabular text-xs text-zinc-500">vs {r.base === null ? '—' : r.format(r.base)}</span>
            </div>
            <div className="mt-0.5 text-xs">
              <Delta value={r.target} previous={r.base} higherIsBetter={r.higherIsBetter} format={r.deltaFormat ?? r.format} against="base" />
            </div>
          </div>
        ))}
      </div>
      <div>
        <div className="mb-2 flex items-center gap-2 text-xs text-zinc-400">
          <span className="font-medium text-zinc-200">Issues</span>
          <Badge tone="rose">{counts.new} new</Badge>
          <Badge tone="emerald">{counts.gone} gone</Badge>
          <Badge tone="neutral">{counts.ongoing} ongoing</Badge>
        </div>
        {data.issues.length === 0 ? (
          <p className="text-xs text-zinc-500">Neither version has crashes in this range.</p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-zinc-800/80">
            <Table>
              <THead>
                <TH>Change</TH>
                <TH>Issue</TH>
                <TH>Status</TH>
                <TH className="text-right font-mono">{base.version}</TH>
                <TH className="text-right font-mono">{target.version}</TH>
              </THead>
              <tbody>
                {data.issues.map(({ issue, baseCount, targetCount, change }) => (
                  <TR key={issue.id}>
                    <TD>
                      <Badge tone={CHANGE_META[change].tone}>{CHANGE_META[change].label}</Badge>
                    </TD>
                    <TD className="max-w-xl">
                      <Link to={issueHref(app.id, issue.id)} className="group block min-w-0">
                        <div className="flex items-center gap-2">
                          <CrashKindBadge kind={issue.kind} />
                          <span className="truncate font-medium text-zinc-100 group-hover:text-accent-200">{issue.errorType}</span>
                        </div>
                        <div className="mt-0.5 truncate text-xs text-zinc-500">{issue.culprit ?? issue.message}</div>
                      </Link>
                    </TD>
                    <TD>
                      <IssueStatusBadge status={issue.status} />
                    </TD>
                    <TD className="tabular text-right text-zinc-400">{formatCompact(baseCount)}</TD>
                    <TD className={clsx('tabular text-right', targetCount > baseCount ? 'text-rose-300' : targetCount < baseCount ? 'text-emerald-300' : 'text-zinc-300')}>
                      {formatCompact(targetCount)}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
}
