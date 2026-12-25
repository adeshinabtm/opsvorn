import { clsx } from 'clsx';
import { BadgeCheck, ChevronDown, ChevronRight, Download, Printer } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { FRAMEWORK_IDS, type ComplianceControl, type ComplianceFrameworkDetail, type ComplianceFrameworkSummary, type FrameworkId } from '@shared/posture';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, PageHeader, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Badge, Card } from '../../components/ui';
import { lineColor } from '../../lib/colors';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import NotFound from '../NotFound';
import { useCompliance, useFramework } from './api';
import { BASE, CspmHeader, dayLabel, FileLink, formatScore, ProviderBadge, ScoreRing, scoreColor, scoreText, SeverityBadge } from './parts';

export default function Compliance() {
  useDocumentTitle('Compliance · Cloud security');
  const compliance = useCompliance();
  return (
    <>
      <CspmHeader section="compliance" />
      <p className="-mt-2 mb-4 max-w-3xl text-[13px] text-zinc-500">
        Each framework scores the share of evaluated resources that pass every mapped check. Muted findings are accepted risks and do not count against a score.
      </p>
      {compliance.isLoading ? (
        <LoadingState />
      ) : compliance.error ? (
        <ErrorState error={compliance.error} onRetry={() => void compliance.refetch()} />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {(compliance.data ?? []).map((fw) => (
            <FrameworkCard key={fw.id} fw={fw} />
          ))}
        </div>
      )}
    </>
  );
}

function ControlsBar({ controls }: { controls: ComplianceFrameworkSummary['controls'] }) {
  const total = Math.max(1, controls.total);
  return (
    <div
      className="flex h-1.5 overflow-hidden rounded-full bg-zinc-800"
      title={`Controls: ${controls.passed} passing, ${controls.failed} failing, ${controls.noData} without data`}
    >
      <div className="bg-emerald-500/80" style={{ width: `${(controls.passed / total) * 100}%` }} />
      <div className="bg-rose-500/80" style={{ width: `${(controls.failed / total) * 100}%` }} />
    </div>
  );
}

function FrameworkCard({ fw }: { fw: ComplianceFrameworkSummary }) {
  return (
    <Link to={`${BASE}/compliance/${fw.id}`} className="group">
      <Card className="flex h-full flex-col gap-3 p-4 transition-colors group-hover:border-zinc-700 group-hover:bg-zinc-900/70">
        <div className="flex items-start gap-3">
          <ScoreRing score={fw.score} size={60} stroke={5} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-[14px] font-semibold text-zinc-100">{fw.name}</span>
            </div>
            <div className="text-[11px] text-zinc-500">Version {fw.version}</div>
            <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-zinc-400">{fw.description}</p>
          </div>
        </div>
        <div className="mt-auto">
          <ControlsBar controls={fw.controls} />
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-zinc-500">
            <span>
              Controls <span className="text-emerald-300">{fw.controls.passed}</span> passing ·{' '}
              <span className={fw.controls.failed ? 'text-rose-300' : ''}>{fw.controls.failed}</span> failing
              {fw.controls.noData > 0 && ` · ${fw.controls.noData} no data`}
            </span>
            <span className="ml-auto" title="The score: the share of evaluated resources that pass every check mapped to the framework">
              {formatNumber(fw.resources.pass)}/{pluralize(fw.resources.pass + fw.resources.fail, 'resource')} compliant
            </span>
          </div>
        </div>
      </Card>
    </Link>
  );
}

// ------------------------------------------------------------------------------------- detail

type ControlView = 'failing' | 'all' | 'no-data';

export function ComplianceDetail() {
  const { fw } = useParams();
  const valid = (FRAMEWORK_IDS as readonly string[]).includes(fw ?? '');
  const detail = useFramework(valid ? (fw as FrameworkId) : undefined);
  useDocumentTitle(detail.data ? `${detail.data.framework.short} · Compliance` : 'Compliance');
  if (!valid) return <NotFound />;
  return <QueryState query={detail}>{(d) => <FrameworkView detail={d} />}</QueryState>;
}

function FrameworkView({ detail }: { detail: ComplianceFrameworkDetail }) {
  const fw = detail.framework;
  const reportHref = `/api/v1/posture/compliance/${fw.id}/report`;
  return (
    <>
      <PageHeader
        back={{ to: `${BASE}/compliance`, label: 'Compliance' }}
        icon={<BadgeCheck />}
        title={fw.name}
        description={fw.description}
        meta={<span>Version {fw.version}</span>}
        actions={
          <>
            <FileLink href={reportHref} icon={<Printer />} download={false}>
              Printable report
            </FileLink>
            <FileLink href={`${reportHref}?download=1`} icon={<Download />}>
              Download
            </FileLink>
          </>
        }
      />
      <div className="mb-4 grid gap-4 xl:grid-cols-[minmax(0,4fr)_minmax(0,8fr)]">
        <Card className="flex items-center gap-5 p-4">
          <ScoreRing score={fw.score} size={112} stroke={9} />
          <div className="flex min-w-0 flex-col gap-1.5 text-[13px]">
            <div className={clsx('tabular text-3xl font-semibold', scoreText(fw.score))}>{formatScore(fw.score)}</div>
            <div className="text-zinc-400">
              {formatNumber(fw.resources.pass)} of {pluralize(fw.resources.pass + fw.resources.fail, 'evaluated resource')} compliant
            </div>
            <div className="text-zinc-500">
              Controls: {fw.controls.passed} passing · {fw.controls.failed} failing · {fw.controls.noData} without data
            </div>
            <div className="text-zinc-500">
              {formatNumber(fw.evaluations.pass)} passing and {formatNumber(fw.evaluations.fail)} failing checks
            </div>
          </div>
        </Card>
        <SectionCard title="Score over time" bodyClassName="px-2 pt-3 pb-1">
          <ScoreTrend trend={detail.trend} color={scoreColor(fw.score)} />
        </SectionCard>
      </div>
      <Controls framework={fw.id} controls={detail.controls} />
    </>
  );
}

function ScoreTrend({ trend, color }: { trend: ComplianceFrameworkDetail['trend']; color: string }) {
  const rows = useMemo(() => trend.map((t) => ({ ...t, label: dayLabel(t.day) })), [trend]);
  if (rows.filter((r) => r.score !== null).length < 2) return <EmptyState compact title="Not enough history yet" description="The trend fills in after a few daily scans." />;
  return (
    <div className="h-40">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={rows} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id="cspm-fw-score" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.3} />
              <stop offset="100%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="label" {...AXIS_PROPS} minTickGap={24} />
          <YAxis {...AXIS_PROPS} width={40} domain={[0, 100]} tickFormatter={(v: number) => `${v}%`} />
          <Tooltip content={(p) => <ChartTooltip props={p} title={(label) => String(label ?? '')} format={(v) => `${v.toFixed(1)}%`} />} />
          <Area type="monotone" dataKey="score" name="Score" stroke={lineColor(color)} strokeWidth={1.75} fill="url(#cspm-fw-score)" connectNulls isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

const STATUS_BADGES: Record<ComplianceControl['status'], { tone: 'emerald' | 'rose' | 'slate'; label: string }> = {
  pass: { tone: 'emerald', label: 'Pass' },
  fail: { tone: 'rose', label: 'Fail' },
  'no-data': { tone: 'slate', label: 'No data' },
};

function Controls({ framework, controls }: { framework: FrameworkId; controls: ComplianceControl[] }) {
  const [view, setView] = useState<ControlView>(controls.some((c) => c.status === 'fail') ? 'failing' : 'all');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const needle = search.trim().toLowerCase();
  const shown = controls.filter(
    (c) =>
      (view === 'all' || (view === 'failing' ? c.status === 'fail' : c.status === 'no-data')) &&
      (!needle || c.id.toLowerCase().includes(needle) || c.title.toLowerCase().includes(needle) || c.rules.some((r) => r.title.toLowerCase().includes(needle))),
  );
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <SectionCard
      title="Controls"
      description="Each control passes when none of its mapped rules has an open failure."
      bodyClassName=""
      actions={<SearchInput value={search} onChange={setSearch} placeholder="Search controls and rules…" className="sm:w-60" />}
    >
      <div className="border-b border-zinc-800/70 px-4 py-2.5">
        <SegmentedControl<ControlView>
          size="sm"
          value={view}
          onChange={setView}
          options={[
            { value: 'failing', label: 'Failing', count: controls.filter((c) => c.status === 'fail').length },
            { value: 'all', label: 'All', count: controls.length },
            { value: 'no-data', label: 'No data', count: controls.filter((c) => c.status === 'no-data').length },
          ]}
        />
      </div>
      {shown.length ? (
        <Table>
          <THead>
            <TH className="w-8" />
            <TH className="w-28">Control</TH>
            <TH>Title</TH>
            <TH className="w-24">Status</TH>
            <TH className="w-28 text-right">Rules</TH>
            <TH className="w-32 text-right">Failing resources</TH>
          </THead>
          <tbody>
            {shown.map((c) => {
              const expanded = open.has(c.id);
              const failing = c.rules.reduce((n, r) => n + r.fail, 0);
              return (
                <Fragment key={c.id}>
                  <TR onClick={() => toggle(c.id)} selected={expanded}>
                    <TD className="text-zinc-500">{expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</TD>
                    <TD className="font-mono text-xs text-zinc-300">{c.id}</TD>
                    <TD className="text-[13px] text-zinc-200">{c.title}</TD>
                    <TD>
                      <Badge tone={STATUS_BADGES[c.status].tone}>{STATUS_BADGES[c.status].label}</Badge>
                    </TD>
                    <TD className="tabular text-right text-xs text-zinc-400">{c.rules.length}</TD>
                    <TD className={clsx('tabular text-right text-xs', failing ? 'text-rose-300' : 'text-zinc-500')}>{failing}</TD>
                  </TR>
                  {expanded && (
                    <tr>
                      <td colSpan={6} className="border-b border-zinc-800/70 bg-zinc-950/40 px-4 py-2">
                        {c.rules.length ? (
                          <ul className="divide-y divide-zinc-800/60">
                            {c.rules.map((r) => (
                              <li key={r.id} className="flex items-center gap-3 py-2">
                                <SeverityBadge severity={r.severity} className="w-[74px] justify-center" />
                                <ProviderBadge provider={r.provider} />
                                <Link to={`${BASE}/rules/${encodeURIComponent(r.id)}`} className="min-w-0 flex-1 truncate text-[13px] text-zinc-200 hover:underline">
                                  {r.title}
                                </Link>
                                <span className="tabular text-xs text-emerald-300/90">{r.pass} pass</span>
                                {r.fail > 0 ? (
                                  <Link to={`${BASE}/findings?rule=${encodeURIComponent(r.id)}&framework=${framework}`} className="tabular text-xs text-rose-300 hover:underline">
                                    {r.fail} fail
                                  </Link>
                                ) : (
                                  <span className="tabular text-xs text-zinc-500">0 fail</span>
                                )}
                                {r.muted > 0 && <span className="tabular text-xs text-zinc-500">{r.muted} muted</span>}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="py-2 text-xs text-zinc-500">No automated rule covers this control yet; it needs a manual attestation.</p>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </Table>
      ) : (
        <EmptyState compact icon={<BadgeCheck />} title={view === 'failing' ? 'No failing controls' : 'No controls here'} description="Nothing matches this view." />
      )}
    </SectionCard>
  );
}
