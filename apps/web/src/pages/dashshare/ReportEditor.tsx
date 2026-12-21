import { CalendarClock } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { ALL_VALUES, type Dashboard, type TemplateVariable } from '@shared/dashboards';
import { describeSchedule, WEEKDAY_NAMES, type DashboardReport, type ReportFormat, type ReportFrequency, type ReportSchedule } from '@shared/dashshare';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { browserTimezone, timezones } from '../../lib/format';
import { useAction, useChannels } from '../../lib/hooks';
import { useDashboard, useDashboards, useVariableValues } from '../dashboards/api';
import { dashshareApi, REPORT_KEYS, type ReportInput } from './api';
import { rangeLabel } from './parts';

const RANGES = ['1h', '4h', '12h', '1d', '2d', '7d', '14d', '30d', '90d'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Draft {
  dashboardId: string;
  name: string;
  frequency: ReportFrequency;
  time: string;
  weekday: number;
  monthday: number;
  cron: string;
  timezone: string;
  range: string;
  variables: Record<string, string>;
  recipients: string[];
  channelIds: string[];
  format: ReportFormat;
  enabled: boolean;
}

const two = (n: number) => String(n).padStart(2, '0');

function draftOf(report: DashboardReport | null | undefined, dashboard: Pick<Dashboard, 'id' | 'title'> | null | undefined): Draft {
  if (report) {
    const s = report.schedule;
    return {
      dashboardId: report.dashboardId,
      name: report.name,
      frequency: s.frequency,
      time: `${two(s.hour)}:${two(s.minute)}`,
      weekday: s.weekday,
      monthday: s.monthday,
      cron: s.cron,
      timezone: s.timezone,
      range: report.range,
      variables: { ...report.variables },
      recipients: [...report.recipients],
      channelIds: [...report.channelIds],
      format: report.format,
      enabled: report.enabled,
    };
  }
  return {
    dashboardId: dashboard?.id ?? '',
    name: dashboard ? `${dashboard.title}: weekly` : '',
    frequency: 'weekly',
    time: '09:00',
    weekday: 1,
    monthday: 1,
    cron: '0 9 * * 1-5',
    timezone: browserTimezone(),
    range: '7d',
    variables: {},
    recipients: [],
    channelIds: [],
    format: 'auto',
    enabled: true,
  };
}

function scheduleOf(d: Draft): ReportSchedule {
  const [h, m] = d.time.split(':').map(Number);
  return { frequency: d.frequency, hour: h ?? 9, minute: m ?? 0, weekday: d.weekday, monthday: d.monthday, cron: d.cron.trim(), timezone: d.timezone };
}

/** Create or edit a scheduled report: when, which range and variables, and who gets it. */
export default function ReportEditor({
  open,
  onClose,
  report,
  dashboard,
}: {
  open: boolean;
  onClose: () => void;
  /** Edit this report; otherwise create one. */
  report?: DashboardReport | null;
  /** Create the report for this dashboard; otherwise the dialog offers a picker. */
  dashboard?: Dashboard | null;
}) {
  return open ? <Editor onClose={onClose} report={report ?? null} dashboard={dashboard ?? null} /> : null;
}

function Editor({ onClose, report, dashboard }: { onClose: () => void; report: DashboardReport | null; dashboard: Dashboard | null }) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(report, dashboard));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const pickDashboard = !report && !dashboard;
  const dashboards = useDashboards();
  const loaded = useDashboard(dashboard ? undefined : draft.dashboardId || undefined);
  const target = dashboard ?? loaded.data ?? null;
  const channels = useChannels();
  const zones = useMemo(() => {
    const all = timezones();
    return (all.includes(draft.timezone) ? all : [draft.timezone, ...all]).map((z) => ({ value: z, label: z }));
  }, [draft.timezone]);
  const channelOptions = useMemo(
    () => (channels.data ?? []).filter((c) => c.enabled || draft.channelIds.includes(c.id)).map((c) => ({ value: c.id, label: c.name, hint: c.type })),
    [channels.data, draft.channelIds],
  );

  const save = useAction(
    (body: ReportInput) => (report ? dashshareApi.updateReport(report.id, { ...body, dashboardId: undefined }) : dashshareApi.createReport(body)),
    { invalidate: REPORT_KEYS, success: report ? 'Report saved' : 'Report scheduled', onSuccess: onClose },
  );

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    if (!draft.dashboardId) e.dashboardId = 'Pick a dashboard';
    if (!draft.name.trim()) e.name = 'Name the report';
    if (draft.frequency === 'cron' && draft.cron.trim().split(/\s+/).length !== 5) e.cron = 'Five fields: minute hour day-of-month month weekday';
    if (draft.frequency !== 'cron' && !/^\d{2}:\d{2}$/.test(draft.time)) e.time = 'Pick a time';
    const bad = draft.recipients.find((r) => !EMAIL_RE.test(r));
    if (bad) e.recipients = `“${bad}” is not an email address`;
    if (!draft.recipients.length && !draft.channelIds.length) e.recipients = 'Add at least one email address or channel';
    return e;
  };

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length) return;
    const known = new Set(target?.variables.map((v) => v.name) ?? Object.keys(draft.variables));
    const variables = Object.fromEntries(Object.entries(draft.variables).filter(([k, v]) => known.has(k) && v.trim() !== '').map(([k, v]) => [k, v.trim()]));
    save.mutate({
      dashboardId: draft.dashboardId,
      name: draft.name.trim(),
      schedule: scheduleOf(draft),
      range: draft.range,
      variables,
      recipients: draft.recipients.map((r) => r.toLowerCase()),
      channelIds: draft.channelIds,
      format: draft.format,
      enabled: draft.enabled,
    });
  };

  const ranges = RANGES.includes(draft.range) ? RANGES : [draft.range, ...RANGES];
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<CalendarClock />}
      title={report ? `Edit “${report.name}”` : 'Schedule a report'}
      description="A snapshot of the dashboard, emailed or posted on a schedule, with a link back to it."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="report-form" variant="primary" loading={save.isPending}>
            {report ? 'Save' : 'Schedule'}
          </Button>
        </>
      }
    >
      <form id="report-form" onSubmit={submit} className="flex flex-col gap-4" noValidate>
        {pickDashboard && (
          <Field label="Dashboard" error={errors.dashboardId} required>
            <Select
              value={draft.dashboardId}
              placeholder={dashboards.isPending ? 'Loading…' : 'Pick a dashboard'}
              options={(dashboards.data ?? []).map((d) => ({ value: d.id, label: d.title }))}
              onChange={(e) => {
                const d = dashboards.data?.find((x) => x.id === e.target.value);
                setDraft((cur) => ({ ...cur, dashboardId: e.target.value, variables: {}, name: cur.name || (d ? `${d.title}: weekly` : '') }));
              }}
            />
          </Field>
        )}
        <Field label="Name" error={errors.name} required htmlFor="report-name">
          <Input id="report-name" value={draft.name} maxLength={120} onChange={(e) => set('name', e.target.value)} placeholder="Checkout: weekly review" />
        </Field>

        <Field label="When" hint={draft.frequency === 'cron' ? undefined : describeSchedule(scheduleOf(draft))}>
          <div className="flex flex-col gap-2">
            <SegmentedControl<ReportFrequency>
              value={draft.frequency}
              onChange={(f) => set('frequency', f)}
              options={[
                { value: 'daily', label: 'Daily' },
                { value: 'weekly', label: 'Weekly' },
                { value: 'monthly', label: 'Monthly' },
                { value: 'cron', label: 'Cron' },
              ]}
              className="w-fit"
            />
            <FormGrid cols={3}>
              {draft.frequency === 'weekly' && (
                <Select aria-label="Day of the week" value={String(draft.weekday)} onChange={(e) => set('weekday', Number(e.target.value))} options={WEEKDAY_NAMES.map((n, i) => ({ value: String(i), label: n }))} />
              )}
              {draft.frequency === 'monthly' && <NumberInput id="report-monthday" value={draft.monthday} onChange={(n) => set('monthday', Math.min(31, Math.max(1, Math.round(n ?? 1))))} min={1} max={31} suffix="day of month" />}
              {draft.frequency === 'cron' ? (
                <div className="sm:col-span-2">
                  <Input aria-label="Cron expression" mono value={draft.cron} onChange={(e) => set('cron', e.target.value)} placeholder="0 9 * * 1-5" />
                  <p className={errors.cron ? 'mt-1 text-xs text-rose-400' : 'mt-1 text-[11px] text-zinc-500'}>{errors.cron ?? 'minute hour day-of-month month weekday, in the time zone below. 0 9 * * 1-5 is 09:00 on weekdays.'}</p>
                </div>
              ) : (
                <Input aria-label="Time" type="time" value={draft.time} onChange={(e) => set('time', e.target.value)} />
              )}
              <Select aria-label="Time zone" value={draft.timezone} onChange={(e) => set('timezone', e.target.value)} options={zones} />
            </FormGrid>
          </div>
        </Field>

        <Field label="Time range" hint="How far back each report looks from the moment it is sent.">
          <Select value={draft.range} onChange={(e) => set('range', e.target.value)} options={ranges.map((r) => ({ value: r, label: rangeLabel(r) }))} />
        </Field>

        {target && target.variables.length > 0 && (
          <Field label="Variables" hint="Empty uses the dashboard’s default.">
            <div className="divide-y divide-zinc-800 rounded-lg border border-zinc-800">
              {target.variables.map((v) => (
                <VariableRow key={v.name} variable={v} value={draft.variables[v.name] ?? ''} onChange={(val) => set('variables', { ...draft.variables, [v.name]: val })} />
              ))}
            </div>
          </Field>
        )}

        <Field label="Email to" error={errors.recipients} hint="Press Enter or comma after each address.">
          <TagInput value={draft.recipients} onChange={(r) => set('recipients', r)} placeholder="sre-leads@example.com" max={50} />
        </Field>
        <Field label="Post to channels">
          <MultiSelect options={channelOptions} value={draft.channelIds} onChange={(c) => set('channelIds', c.slice(0, 10))} placeholder="Slack, Teams, webhooks…" emptyText="No notification channels yet" />
        </Field>

        <Field label="Attachment" hint="Auto: a PDF and an image when a browser is available on the server, else charts drawn inline.">
          <SegmentedControl<ReportFormat>
            value={draft.format}
            onChange={(f) => set('format', f)}
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'pdf', label: 'PDF' },
              { value: 'png', label: 'PNG' },
              { value: 'svg', label: 'SVG' },
            ]}
            className="w-fit"
          />
        </Field>
        <Toggle checked={draft.enabled} onChange={(v) => set('enabled', v)} label="Enabled" description="Paused reports keep their settings and history but don’t send." />
      </form>
    </Modal>
  );
}

function VariableRow({ variable, value, onChange }: { variable: TemplateVariable; value: string; onChange: (v: string) => void }) {
  const known = useVariableValues({ source: variable.source, tag: variable.tag, ...(variable.metric ? { metric: variable.metric } : {}) });
  const listId = `report-var-${variable.name}`;
  return (
    <div className="flex items-center gap-3 px-3 py-2">
      <code className="w-32 shrink-0 truncate text-xs text-zinc-200">${variable.name}</code>
      <Input inputSize="sm" list={listId} value={value} onChange={(e) => onChange(e.target.value)} placeholder={`${variable.default === ALL_VALUES ? '* (all values)' : variable.default} (default)`} aria-label={`Value of ${variable.name}`} />
      <datalist id={listId}>
        <option value={ALL_VALUES}>All values</option>
        {known.data?.values.map((v) => (
          <option key={v.value} value={v.value} />
        ))}
      </datalist>
    </div>
  );
}
