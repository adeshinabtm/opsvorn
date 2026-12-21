import { clsx } from 'clsx';
import { CalendarClock, Download, EllipsisVertical, Eye, FileBarChart2, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatSli, pct, type SloReportData, type SloReportScope } from '@shared/slo';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, relativeTime } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, SegmentedControl, Select, TagInput, Toggle } from '../../components/form';
import { Menu, Modal, type MenuItem } from '../../components/overlay';
import { SEVERITY_META, SeverityBadge } from '../../components/status';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { download, sloApi, useReportRun, useSloList, useSloReport, useSloReports } from './api';
import { formatUnits, safeTimezone, TimezoneSelect } from './parts';
import type { Severity } from '../../lib/types';
import type { ReportBody, ReportSchedule, SloReport } from './types';

const SCHEDULE_LABEL: Record<ReportSchedule, string> = { weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Quarterly' };
const SCHEDULE_HINT: Record<ReportSchedule, string> = {
  weekly: 'Every Monday, covering the week before.',
  monthly: 'On the 1st, covering the month before.',
  quarterly: 'On the first day of each quarter, covering the quarter before.',
};

function useScopeText() {
  const services = useServices();
  return (scope: SloReportScope): string => {
    const parts: string[] = [];
    if (scope.sloIds?.length) parts.push(`${scope.sloIds.length} picked SLO${scope.sloIds.length === 1 ? '' : 's'}`);
    if (scope.serviceId) parts.push(`service ${services.data?.find((s) => s.id === scope.serviceId)?.name ?? '(deleted)'}`);
    if (scope.team) parts.push(`team ${scope.team}`);
    if (scope.tags?.length) parts.push(`tags ${scope.tags.join(', ')}`);
    return parts.length ? parts.join(' · ') : 'All SLOs';
  };
}

function summaryText(s: SloReportData['summary'] | null | undefined): string {
  if (!s) return '—';
  if (!s.slos) return 'No SLOs in scope';
  return `${s.met} of ${s.slos} met${s.noData ? ` · ${s.noData} without data` : ''}`;
}

/** A report period as whole days in the report's timezone, e.g. "Nov 1, 2026 – Nov 30, 2026 (UTC)". */
function periodText(from: string | number, to: string | number, timezone: string | undefined): string {
  const tz = safeTimezone(timezone);
  const day = (v: number) => new Date(v).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: tz });
  return `${day(new Date(from).getTime())} – ${day(new Date(to).getTime() - 1)} (${tz})`;
}

/** When a scheduled run happens, in the report's timezone. */
function nextRunText(at: string, timezone: string): string {
  return formatDateTime(at, { timeZone: safeTimezone(timezone), timeZoneName: 'short' });
}

function SummaryBadge({ s }: { s: SloReportData['summary'] | null | undefined }) {
  if (!s || !s.slos) return <span className="text-xs text-zinc-500">{summaryText(s)}</span>;
  return <Badge tone={s.missed ? 'rose' : 'emerald'}>{summaryText(s)}</Badge>;
}

// ---------------------------------------------------------------- editor

function ReportModal({ report, onClose }: { report?: SloReport; onClose: () => void }) {
  const navigate = useNavigate();
  const services = useServices();
  const channels = useChannels();
  const slos = useSloList();
  const [name, setName] = useState(report?.name ?? '');
  const [schedule, setSchedule] = useState<ReportSchedule>(report?.schedule ?? 'monthly');
  const [timezone, setTimezone] = useState(report?.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'));
  const [serviceId, setServiceId] = useState(report?.scope.serviceId ?? '');
  const [team, setTeam] = useState(report?.scope.team ?? '');
  const [tags, setTags] = useState<string[]>(report?.scope.tags ?? []);
  const [sloIds, setSloIds] = useState<string[]>(report?.scope.sloIds ?? []);
  const [channelIds, setChannelIds] = useState<string[]>(report?.channelIds ?? []);
  const [enabled, setEnabled] = useState(report?.enabled ?? true);
  const [tried, setTried] = useState(false);
  const [preview, setPreview] = useState<SloReportData | null>(null);

  const body = (): ReportBody => ({
    name: name.trim(),
    schedule,
    timezone,
    scope: { serviceId: serviceId || null, team: team.trim() || null, tags, sloIds },
    channelIds,
    enabled,
  });

  const save = useAction(() => (report ? sloApi.updateReport(report.id, body()) : sloApi.createReport(body())), {
    invalidate: ['slo-reports', 'slo-report'],
    success: report ? 'Report saved' : 'Report created',
    onSuccess: (r) => {
      onClose();
      if (!report) navigate(`/slos/reports/${r.id}`);
    },
  });
  const runPreview = useAction(() => sloApi.previewReport({ ...body(), name: name.trim() || 'Preview', period: 'last' }), { onSuccess: setPreview });

  const submit = () => {
    setTried(true);
    if (name.trim()) save.mutate();
  };

  const tagSuggestions = [...new Set((slos.data ?? []).flatMap((s) => s.tags))].sort();
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<FileBarChart2 />}
      title={report ? 'Edit report' : 'New SLO report'}
      description="A summary of how the SLOs in scope did over a period: SLI against target, budget spent, worst days and incidents. It is sent to channels on a schedule and kept here."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button icon={<Eye />} loading={runPreview.isPending} onClick={() => runPreview.mutate()}>
            Preview
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>
            {report ? 'Save' : 'Create report'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Name" required error={tried && !name.trim() ? 'Name the report.' : undefined}>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Monthly reliability review" autoFocus />
        </Field>
        <FormGrid>
          <Field label="Schedule" hint={SCHEDULE_HINT[schedule]}>
            <SegmentedControl
              options={(['weekly', 'monthly', 'quarterly'] as const).map((v) => ({ value: v, label: SCHEDULE_LABEL[v] }))}
              value={schedule}
              onChange={setSchedule}
            />
          </Field>
          <Field label="Timezone" hint="Periods start at midnight here.">
            <TimezoneSelect value={timezone} onChange={setTimezone} />
          </Field>
        </FormGrid>
        <FormGrid>
          <Field label="Service">
            <Select
              value={serviceId}
              onChange={(e) => setServiceId(e.target.value)}
              placeholder="Any service"
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
          <Field label="Team">
            <Input value={team} onChange={(e) => setTeam(e.target.value)} placeholder="Any team" />
          </Field>
          <Field label="Tags" hint="SLOs with all of these tags.">
            <TagInput value={tags} onChange={setTags} suggestions={tagSuggestions} placeholder="Any tags" />
          </Field>
          <Field label="SLOs" hint="Only these SLOs (other filters still apply).">
            <MultiSelect
              value={sloIds}
              onChange={setSloIds}
              placeholder="Every SLO in scope"
              options={(slos.data ?? []).map((s) => ({ value: s.id, label: s.name, hint: s.serviceName ?? undefined }))}
            />
          </Field>
        </FormGrid>
        <Field label="Send to" hint="Each run is posted to these channels.">
          <MultiSelect
            value={channelIds}
            onChange={setChannelIds}
            placeholder="No channels: keep runs here only"
            emptyText="No notification channels yet"
            options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
          />
        </Field>
        <Toggle checked={enabled} onChange={setEnabled} label="Run on schedule" description="Turn off to keep the report for manual runs only." />
        {preview && (
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs">
            <div className="mb-1.5 flex items-center gap-2">
              <span className="font-medium text-zinc-200">{preview.period.label}</span>
              <SummaryBadge s={preview.summary} />
            </div>
            {preview.slos.length ? (
              <ul className="flex max-h-40 flex-col gap-0.5 overflow-y-auto">
                {preview.slos.map((r) => (
                  <li key={r.sloId} className="flex items-center justify-between gap-3">
                    <span className="truncate text-zinc-300">{r.name}</span>
                    <span className={clsx('tabular', r.met === false ? 'text-rose-300' : r.met ? 'text-emerald-300' : 'text-zinc-500')}>{formatSli(r.sli, 3)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-zinc-500">No SLO matches this scope.</p>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- the report itself

function ReportTable({ data }: { data: SloReportData }) {
  if (!data.slos.length)
    return (
      <Card>
        <EmptyState compact icon={<FileBarChart2 />} title="No SLOs in scope" description="Widen the report's scope, or create SLOs that match it." />
      </Card>
    );
  return (
    <Card className="overflow-hidden">
      <Table>
        <THead>
          <TH>SLO</TH>
          <TH className="text-right">Target</TH>
          <TH className="text-right">SLI</TH>
          <TH>Result</TH>
          <TH className="text-right">Budget spent</TH>
          <TH>Worst days</TH>
          <TH>Incidents</TH>
          <TH className="text-right">Alerts</TH>
        </THead>
        <tbody>
          {data.slos.map((r) => (
            <TR key={r.sloId}>
              <TD>
                <Link to={`/slos/${r.sloId}`} className="font-medium text-zinc-100 hover:text-zinc-50">
                  {r.name}
                </Link>
                <div className="text-[11px] text-zinc-500">{[r.service, r.team].filter(Boolean).join(' · ') || '—'}</div>
              </TD>
              <TD className="tabular text-right text-zinc-400">{r.target}%</TD>
              <TD className={clsx('tabular text-right', r.met === false ? 'text-rose-300' : 'text-zinc-200')} title={`${formatUnits(r.good)} of ${formatUnits(r.total)} good`}>
                {formatSli(r.sli, 3)}
              </TD>
              <TD>{r.met === null ? <Badge tone="slate">No data</Badge> : r.met ? <Badge tone="emerald">Met</Badge> : <Badge tone="rose">Missed</Badge>}</TD>
              <TD className={clsx('tabular text-right', (r.budgetConsumed ?? 0) >= 1 ? 'text-rose-300' : (r.budgetConsumed ?? 0) >= 0.75 ? 'text-amber-300' : 'text-zinc-300')}>
                {r.budgetConsumed === null ? '—' : pct(r.budgetConsumed, 0)}
              </TD>
              <TD className="text-xs text-zinc-400">
                {r.worstDays.length
                  ? r.worstDays.map((d) => (
                      <div key={d.day} className="whitespace-nowrap">
                        {d.day} <span className="tabular text-zinc-300">{formatSli(d.sli, 2)}</span>
                      </div>
                    ))
                  : '—'}
              </TD>
              <TD className="text-xs">
                {r.incidents.length
                  ? r.incidents.map((i) => (
                      <Link key={i.id} to={`/incidents/${i.ref}`} className="flex items-center gap-1.5 whitespace-nowrap text-accent-300 hover:text-accent-200" title={i.title}>
                        {i.severity in SEVERITY_META && <SeverityBadge severity={i.severity as Severity} />}
                        {i.ref}
                      </Link>
                    ))
                  : '—'}
              </TD>
              <TD className="tabular text-right text-zinc-400">{r.alerts}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

function SummaryStats({ data }: { data: SloReportData }) {
  const s = data.summary;
  return (
    <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat label="SLOs" value={s.slos} sub={data.period.label} />
      <Stat label="Met" value={s.met} tone={s.met ? 'emerald' : 'neutral'} sub={s.slos ? `${Math.round((s.met / Math.max(1, s.slos - s.noData)) * 100)}% of those with data` : undefined} />
      <Stat label="Missed" value={s.missed} tone={s.missed ? 'rose' : 'neutral'} />
      <Stat label="No data" value={s.noData} />
    </div>
  );
}

function RunView({ reportId, runId }: { reportId: string; runId: string }) {
  const run = useReportRun(reportId, runId);
  useDocumentTitle(run.data ? `${run.data.reportName ?? 'Report'} · ${run.data.data.period.label}` : 'SLO report');
  if (run.isLoading) return <LoadingState />;
  if (run.error) return <ErrorState error={run.error} onRetry={() => void run.refetch()} />;
  if (!run.data) return null;
  const d = run.data.data;
  return (
    <>
      <PageHeader
        back={{ to: `/slos/reports/${reportId}`, label: run.data.reportName ?? 'Report' }}
        title={`${run.data.reportName ?? 'SLO report'} · ${d.period.label}`}
        description={`${periodText(d.period.from, d.period.to, run.data.reportTimezone)} · generated ${relativeTime(run.data.createdAt)}`}
        icon={<FileBarChart2 />}
        actions={
          <Button icon={<Download />} onClick={() => download(`/slos/reports/${reportId}/runs/${runId}?format=csv`)}>
            CSV
          </Button>
        }
      />
      <SummaryStats data={d} />
      <ReportTable data={d} />
    </>
  );
}

function ReportDetail({ id }: { id: string }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const report = useSloReport(id);
  const scopeText = useScopeText();
  const [editing, setEditing] = useState(false);
  const [current, setCurrent] = useState<SloReportData | null>(null);
  useDocumentTitle(report.data?.name ?? 'SLO report');

  const run = useAction((period: 'last' | 'current') => sloApi.runReport(id, period), {
    invalidate: ['slo-reports', ['slo-report', id]],
    success: 'Report generated',
    onSuccess: (r) => navigate(`/slos/reports/${id}/runs/${r.id}`),
  });
  const remove = useAction(() => sloApi.deleteReport(id), { invalidate: ['slo-reports'], success: 'Report deleted', onSuccess: () => navigate('/slos/reports') });
  const preview = useAction(
    () => {
      const r = report.data!;
      return sloApi.previewReport({ name: r.name, scope: r.scope, schedule: r.schedule, timezone: r.timezone, channelIds: [], enabled: r.enabled, period: 'current' });
    },
    { onSuccess: setCurrent },
  );

  if (report.isLoading) return <LoadingState />;
  if (report.error) {
    if (report.error instanceof ApiError && report.error.status === 404)
      return <EmptyState icon={<FileBarChart2 />} title="Report not found" action={<ButtonLink to="/slos/reports">All reports</ButtonLink>} />;
    return <ErrorState error={report.error} onRetry={() => void report.refetch()} />;
  }
  const r = report.data;
  if (!r) return null;

  const menu: MenuItem[] = [
    { label: 'Edit', icon: <Pencil />, onClick: () => setEditing(true) },
    'divider',
    {
      label: 'Delete report',
      icon: <Trash2 />,
      danger: true,
      onClick: async () => {
        if (await confirmDialog({ title: `Delete ${r.name}?`, message: 'Its past runs are deleted too.', confirmLabel: 'Delete', danger: true })) remove.mutate();
      },
    },
  ];
  return (
    <>
      <PageHeader
        back={{ to: '/slos/reports', label: 'Reports' }}
        title={r.name}
        description={scopeText(r.scope)}
        icon={<FileBarChart2 />}
        meta={
          <>
            <Badge tone="accent" icon={<CalendarClock />}>
              {SCHEDULE_LABEL[r.schedule]}
            </Badge>
            <Badge tone="neutral">{r.timezone}</Badge>
            {!r.enabled && <Badge tone="slate">Manual only</Badge>}
            {r.channelIds.length > 0 && <Badge tone="neutral">{r.channelIds.length} channel{r.channelIds.length === 1 ? '' : 's'}</Badge>}
            {r.enabled && r.nextRunAt && <span className="text-xs text-zinc-500">next run {nextRunText(r.nextRunAt, r.timezone)}</span>}
          </>
        }
        actions={
          canEdit && (
            <>
              <Menu
                width="w-56"
                items={[
                  { label: 'Last full period', hint: 'Sent to the channels', icon: <Play />, onClick: () => run.mutate('last') },
                  { label: 'Current period so far', hint: 'Sent to the channels', icon: <Play />, onClick: () => run.mutate('current') },
                ]}
                trigger={({ toggle }) => (
                  <Button variant="primary" icon={<Play />} loading={run.isPending} onClick={toggle}>
                    Run now
                  </Button>
                )}
              />
              <Menu
                width="w-48"
                items={menu}
                trigger={({ toggle }) => (
                  <IconButton label="More actions" variant="secondary" onClick={toggle}>
                    <EllipsisVertical />
                  </IconButton>
                )}
              />
            </>
          )
        }
      />
      {editing && <ReportModal report={r} onClose={() => setEditing(false)} />}
      <div className="flex flex-col gap-4">
        <SectionCard title="Runs" description="Scheduled and manual runs, newest first." bodyClassName="">
          {!r.runs.length ? (
            <EmptyState compact icon={<CalendarClock />} title="No runs yet" description={r.enabled && r.nextRunAt ? `The first scheduled run is ${nextRunText(r.nextRunAt, r.timezone)}.` : 'Run it now to see it.'} />
          ) : (
            <Table>
              <THead>
                <TH>Period</TH>
                <TH>From – to</TH>
                <TH>Result</TH>
                <TH>Generated</TH>
              </THead>
              <tbody>
                {r.runs.map((run) => (
                  <TR key={run.id} onClick={() => navigate(`/slos/reports/${r.id}/runs/${run.id}`)}>
                    <TD className="font-medium text-zinc-100">{run.label}</TD>
                    <TD className="text-xs text-zinc-400">
                      {periodText(run.periodFrom, run.periodTo, r.timezone)}
                    </TD>
                    <TD>
                      <SummaryBadge s={run.summary} />
                    </TD>
                    <TD className="text-xs text-zinc-500">{relativeTime(run.createdAt)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </SectionCard>
        <SectionCard
          title="This period so far"
          description="Computed now, not saved or sent."
          actions={
            <Button size="xs" icon={<Eye />} loading={preview.isPending} onClick={() => preview.mutate()}>
              {current ? 'Refresh' : 'Show'}
            </Button>
          }
          bodyClassName={current ? '' : undefined}
        >
          {current ? (
            <div className="p-4">
              <SummaryStats data={current} />
              <ReportTable data={current} />
            </div>
          ) : (
            <p className="text-xs text-zinc-500">See how the SLOs in scope are doing in the current {r.schedule === 'weekly' ? 'week' : r.schedule === 'monthly' ? 'month' : 'quarter'}.</p>
          )}
        </SectionCard>
      </div>
    </>
  );
}

function ReportList() {
  useDocumentTitle('SLO reports');
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const reports = useSloReports();
  const scopeText = useScopeText();
  const [creating, setCreating] = useState(false);
  const list = reports.data ?? [];
  return (
    <>
      <PageHeader
        back={{ to: '/slos', label: 'SLOs' }}
        title="SLO reports"
        description="Weekly, monthly or quarterly summaries of how your SLOs did, sent to channels and kept for review."
        icon={<FileBarChart2 />}
        actions={
          canEdit && (
            <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
              New report
            </Button>
          )
        }
      />
      {creating && <ReportModal onClose={() => setCreating(false)} />}
      {reports.isLoading ? (
        <LoadingState />
      ) : reports.error ? (
        <ErrorState error={reports.error} onRetry={() => void reports.refetch()} />
      ) : !list.length ? (
        <Card>
          <EmptyState
            icon={<FileBarChart2 />}
            title="No reports yet"
            description="A monthly report lists every SLO in scope with its SLI, the budget it spent, its worst days and the incidents that hit it."
            action={
              canEdit && (
                <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                  New report
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <Table>
            <THead>
              <TH>Report</TH>
              <TH>Schedule</TH>
              <TH>Last run</TH>
              <TH>Next run</TH>
            </THead>
            <tbody>
              {list.map((r) => (
                <TR key={r.id} onClick={() => navigate(`/slos/reports/${r.id}`)}>
                  <TD>
                    <div className="font-medium text-zinc-100">{r.name}</div>
                    <div className="text-[11px] text-zinc-500">{scopeText(r.scope)}</div>
                  </TD>
                  <TD>
                    <Badge tone="neutral">{SCHEDULE_LABEL[r.schedule]}</Badge>
                    <span className="ml-2 text-[11px] text-zinc-500">{r.timezone}</span>
                  </TD>
                  <TD>
                    {r.lastRun ? (
                      <div className="flex flex-col items-start gap-0.5">
                        <SummaryBadge s={r.lastRun.summary} />
                        <span className="text-[11px] text-zinc-500">{r.lastRun.label}</span>
                      </div>
                    ) : (
                      <span className="text-xs text-zinc-500">Never</span>
                    )}
                  </TD>
                  <TD className="text-xs text-zinc-400">{r.enabled && r.nextRunAt ? nextRunText(r.nextRunAt, r.timezone) : <span className="text-zinc-500">Manual only</span>}</TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </>
  );
}

export default function Reports() {
  const { reportId, runId } = useParams();
  if (reportId && runId) return <RunView reportId={reportId} runId={runId} />;
  if (reportId) return <ReportDetail id={reportId} />;
  return <ReportList />;
}
