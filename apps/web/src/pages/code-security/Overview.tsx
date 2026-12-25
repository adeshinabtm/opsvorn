import { CODE_LANGUAGES, LANGUAGE_LABELS, cweName, type CodeLanguage, type CodeSecOverview, type CodeScanSummary } from '@shared/codesec';
import { clsx } from 'clsx';
import { Activity, Bug, CircleCheck, Clock3, FileCode2, GitPullRequest, KeyRound, ShieldAlert, Terminal, TriangleAlert, Upload } from 'lucide-react';
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Link, useNavigate } from 'react-router';
import { AXIS_PROPS, BAR_CURSOR, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useCodeOverview } from './api';
import {
  CODE_SEV_META,
  CodeSecHeader,
  CodeSeverityBadge,
  CweChips,
  PathLine,
  ProductionBadge,
  SEVERITY_DESC,
  SeverityBar,
  SeverityCounts,
  SlaCell,
  shortSha,
} from './util';

const dayTick = (v: string) => new Date(`${v}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dayTitle = (v: string | number | undefined) =>
  v ? new Date(`${v}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) : '';

export default function Overview() {
  useDocumentTitle('Code security');
  const q = useCodeOverview();
  const actions = (
    <>
      <ButtonLink to="/code-security/sarif" size="sm" icon={<Upload />}>
        Upload SARIF
      </ButtonLink>
      <ButtonLink to="/code-security/setup" size="sm" variant="primary" icon={<Terminal />}>
        Scan a repository
      </ButtonLink>
    </>
  );
  return (
    <>
      <CodeSecHeader tab="overview" actions={actions} />
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data?.repos.length ? (
        <Card>
          <EmptyState
            icon={<FileCode2 />}
            title="No repositories scanned yet"
            description="Run the zero-dependency opsvorn-scan CLI in CI or on your laptop, or upload SARIF from any scanner. Findings appear here with taint flows, secrets and production context."
            action={actions}
          />
        </Card>
      ) : (
        <OverviewBody o={q.data} />
      )}
    </>
  );
}

function OverviewBody({ o }: { o: CodeSecOverview }) {
  const navigate = useNavigate();
  const maxCwe = Math.max(1, ...o.cweTop.map((c) => c.count));
  const langTotal = o.languages.reduce((n, l) => n + l.count, 0);
  return (
    <div className="flex flex-col gap-5">
      {!o.engine.typescript && (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs text-amber-200">
          <TriangleAlert className="mt-px size-4 shrink-0 text-amber-300" />
          <div>
            <span className="font-medium">Reduced fidelity:</span> the TypeScript compiler is not available, so JavaScript and TypeScript are analysed with the
            token engine. Taint flows are approximate; install <code className="font-mono">typescript</code> next to the server for full AST analysis.
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Open findings" value={formatNumber(o.openTotal)} icon={<Bug />} to="/code-security/findings" sub={`${o.byState.new} new, ${o.byState.reopened} reopened`} />
        <Stat
          label="Critical"
          value={o.open.critical}
          tone={o.open.critical ? 'rose' : 'neutral'}
          icon={<ShieldAlert />}
          to="/code-security/findings?severity=critical"
          sub={`${o.open.high} high`}
        />
        <Stat
          label="Reachable in production"
          value={o.reachable}
          tone={o.reachableCritical ? 'rose' : o.reachable ? 'amber' : 'neutral'}
          icon={<Activity />}
          to="/code-security/findings?reachable=1"
          sub={o.reachableCritical ? `${o.reachableCritical} critical on hot paths` : 'Matched to APM traffic'}
        />
        <Stat label="Leaked secrets" value={o.secrets} tone={o.secrets ? 'rose' : 'emerald'} icon={<KeyRound />} to="/code-security/secrets" sub="Masked, never stored raw" />
        <Stat
          label="SLA breached"
          value={o.slaBreached}
          tone={o.slaBreached ? 'amber' : 'neutral'}
          icon={<Clock3 />}
          to="/code-security/findings?slaBreached=1"
          sub="Past their fix-by date"
        />
        <Stat label="Fixed (30 days)" value={o.fixed30d} tone={o.fixed30d ? 'emerald' : 'neutral'} icon={<CircleCheck />} to="/code-security/findings?state=fixed" />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <SectionCard title="Open findings over time" description="Daily findings opened and fixed, with the open total (last 30 days).">
          <div className="h-60">
            <ResponsiveContainer width="100%" height="100%" minWidth={0}>
              <ComposedChart data={o.trend} margin={{ top: 5, right: 8, left: -12, bottom: 0 }} barGap={1}>
                <CartesianGrid {...GRID_PROPS} />
                <XAxis dataKey="day" {...AXIS_PROPS} tickFormatter={dayTick} minTickGap={30} />
                <YAxis yAxisId="d" {...AXIS_PROPS} width={40} allowDecimals={false} />
                <YAxis yAxisId="t" orientation="right" {...AXIS_PROPS} width={40} allowDecimals={false} />
                <Tooltip cursor={BAR_CURSOR} content={(p) => <ChartTooltip props={p} title={dayTitle} format={(v) => formatNumber(v)} />} />
                <Legend formatter={(name) => <span className="text-zinc-400">{name}</span>} iconType="circle" iconSize={7} wrapperStyle={{ fontSize: 11 }} />
                <Bar yAxisId="d" dataKey="opened" name="Opened" fill="#f43f5e" fillOpacity={0.75} radius={[2, 2, 0, 0]} isAnimationActive={false} />
                <Bar yAxisId="d" dataKey="fixed" name="Fixed" fill="#10b981" fillOpacity={0.75} radius={[2, 2, 0, 0]} isAnimationActive={false} />
                <Line yAxisId="t" type="monotone" dataKey="open" name="Open" stroke="#818cf8" strokeWidth={1.75} dot={false} isAnimationActive={false} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </SectionCard>

        <SectionCard title="Open by severity" description={pluralize(o.openTotal, 'active finding')}>
          <div className="flex flex-col gap-3">
            <SeverityBar counts={o.open} className="h-2" />
            <ul className="flex flex-col gap-1">
              {SEVERITY_DESC.map((s) => (
                <li key={s}>
                  <Link
                    to={`/code-security/findings?severity=${s}`}
                    className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-[13px] transition-colors hover:bg-zinc-800/50"
                  >
                    <span className={clsx('size-2 rounded-full', CODE_SEV_META[s].bar)} />
                    <span className="flex-1 text-zinc-300">{CODE_SEV_META[s].label}</span>
                    <span className={clsx('tabular font-medium', o.open[s] ? CODE_SEV_META[s].text : 'text-zinc-600')}>{o.open[s]}</span>
                  </Link>
                </li>
              ))}
            </ul>
            {langTotal > 0 && (
              <div className="border-t border-zinc-800/70 pt-3">
                <div className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">By language</div>
                <div className="flex flex-wrap gap-1.5">
                  {o.languages.map((l) => (
                    <Link key={l.language} to={`/code-security/findings?language=${l.language}`}>
                      <Badge tone="neutral" className="hover:bg-zinc-700/80">
                        {LANGUAGE_LABELS[l.language as CodeLanguage] ?? l.language}
                        <span className="tabular text-zinc-500">{l.count}</span>
                      </Badge>
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </div>
        </SectionCard>
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <SectionCard
          title="Fix these first"
          description="Ranked by severity, production traffic, exploitability and age."
          bodyClassName="p-0"
          actions={
            <ButtonLink to="/code-security/findings" size="xs" variant="ghost">
              All findings
            </ButtonLink>
          }
        >
          {o.top.length ? (
            <Table>
              <THead>
                <TH>Finding</TH>
                <TH>Repository</TH>
                <TH>Context</TH>
                <TH className="text-right">SLA</TH>
              </THead>
              <tbody>
                {o.top.map((f) => (
                  <TR key={f.id} onClick={() => navigate(`/code-security/findings/${f.id}`)}>
                    <TD className="max-w-0 min-w-64">
                      <div className="flex items-center gap-2">
                        <CodeSeverityBadge severity={f.severity} />
                        <Link to={`/code-security/findings/${f.id}`} className="truncate font-medium text-zinc-100 hover:text-zinc-50" onClick={(e) => e.stopPropagation()}>
                          {f.title}
                        </Link>
                      </div>
                      <div className="mt-1 flex min-w-0 items-center gap-2">
                        <PathLine path={f.path} line={f.line} />
                        <CweChips cwe={f.cwe} max={1} />
                      </div>
                    </TD>
                    <TD className="text-xs whitespace-nowrap text-zinc-400">{f.repo}</TD>
                    <TD>
                      <div className="flex flex-wrap items-center gap-1">
                        <ProductionBadge production={f.production} />
                        {f.kind === 'secret' && (
                          <Badge tone="rose" icon={<KeyRound />}>
                            Secret
                          </Badge>
                        )}
                      </div>
                    </TD>
                    <TD className="text-right">
                      <SlaCell finding={f} />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<CircleCheck />} title="Nothing open" description="Every finding is fixed or triaged." />
          )}
        </SectionCard>

        <SectionCard title="Top weaknesses" description="Open findings by CWE.">
          {o.cweTop.length ? (
            <ul className="flex flex-col gap-2">
              {o.cweTop.map((c) => (
                <li key={c.cwe}>
                  <Link to={`/code-security/findings?cwe=${encodeURIComponent(c.cwe)}`} className="group block rounded-md px-1 py-0.5">
                    <div className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="min-w-0 truncate text-zinc-300 group-hover:text-zinc-50">
                        <span className="mr-1.5 font-mono text-[11px] text-zinc-500">{c.cwe}</span>
                        {c.name || cweName(c.cwe)}
                      </span>
                      <span className="tabular shrink-0 text-zinc-400">{c.count}</span>
                    </div>
                    <div className="mt-1 h-1 overflow-hidden rounded-full bg-zinc-800">
                      <div className="h-full rounded-full bg-accent-400/70" style={{ width: `${(c.count / maxCwe) * 100}%` }} />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState compact title="No weaknesses" description="No open findings carry a CWE." />
          )}
        </SectionCard>
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <SectionCard
          title="Repositories"
          bodyClassName="p-0"
          actions={
            <ButtonLink to="/code-security/repos" size="xs" variant="ghost">
              Manage
            </ButtonLink>
          }
        >
          <Table>
            <THead>
              <TH>Repository</TH>
              <TH className="w-48">Open</TH>
              <TH className="text-right">Secrets</TH>
              <TH className="text-right">In prod</TH>
              <TH className="text-right">Last scan</TH>
            </THead>
            <tbody>
              {o.repos.map((r) => (
                <TR key={r.id} onClick={() => navigate(`/code-security/repos/${r.id}`)}>
                  <TD>
                    <div className="font-medium text-zinc-100">{r.name}</div>
                    <div className="mt-0.5 truncate text-[11px] text-zinc-500">{r.services.length ? r.services.join(', ') : 'No services mapped'}</div>
                  </TD>
                  <TD>
                    <SeverityCounts counts={r.open} />
                    <SeverityBar counts={r.open} className="mt-1.5 w-40" />
                  </TD>
                  <TD className={clsx('tabular text-right', r.secrets ? 'text-rose-300' : 'text-zinc-500')}>{r.secrets}</TD>
                  <TD className={clsx('tabular text-right', r.reachable ? 'text-violet-300' : 'text-zinc-500')}>{r.reachable}</TD>
                  <TD className="text-right text-xs text-zinc-400">
                    <RelativeTime value={r.lastScanAt} />
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </SectionCard>

        <SectionCard title="Recent scans" bodyClassName="p-0">
          {o.recentScans.length ? (
            <ul className="divide-y divide-zinc-800/60">
              {o.recentScans.map((s) => (
                <ScanRow key={s.id} s={s} />
              ))}
            </ul>
          ) : (
            <EmptyState compact title="No scans yet" />
          )}
        </SectionCard>
      </div>
    </div>
  );
}

export function scanTitle(s: CodeScanSummary): string {
  if (s.kind === 'sarif') return `${s.tool} import`;
  if (s.kind === 'history') return 'History scan';
  if (s.pr) return `PR #${s.pr}`;
  return s.branch;
}

function ScanRow({ s }: { s: CodeScanSummary }) {
  return (
    <li>
      <Link to={`/code-security/scans/${s.id}`} className="flex items-start gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/25">
        <span className="mt-0.5 text-zinc-500">{s.pr ? <GitPullRequest className="size-4" /> : s.kind === 'sarif' ? <Upload className="size-4" /> : <FileCode2 className="size-4" />}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[13px] font-medium text-zinc-200">{s.repo}</span>
            <ScanGateBadge s={s} />
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-zinc-500">
            <span className="truncate">{scanTitle(s)}</span>
            <span>·</span>
            <span className="font-mono">{shortSha(s.commit)}</span>
            {s.counts.new ? <span className="text-rose-300">· {s.counts.new} new</span> : null}
            {s.counts.fixed ? <span className="text-emerald-300">· {s.counts.fixed} fixed</span> : null}
          </div>
        </div>
        <RelativeTime value={s.finishedAt ?? s.createdAt} className="shrink-0 text-[11px] text-zinc-500" />
      </Link>
    </li>
  );
}

export function ScanGateBadge({ s }: { s: CodeScanSummary }) {
  if (s.status === 'failed') return <Badge tone="orange">Scan failed</Badge>;
  if (s.status === 'queued' || s.status === 'running') return <Badge tone="sky">{s.status === 'queued' ? 'Queued' : 'Running'}</Badge>;
  if (!s.gate) return null;
  return <Badge tone={s.gate.status === 'passed' ? 'emerald' : 'rose'}>{s.gate.status === 'passed' ? 'Gate passed' : 'Gate failed'}</Badge>;
}

export const LANGUAGE_OPTIONS = [...CODE_LANGUAGES, 'other' as const].map((l) => ({ value: l, label: LANGUAGE_LABELS[l] }));
