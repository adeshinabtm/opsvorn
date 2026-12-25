// Release health monitors: crash-free rates, new or regressed issues, ANR rate and slow app starts,
// evaluated per version and paging the app's on-call service.
import {
  MOBILE_MONITOR_KINDS,
  MOBILE_MONITOR_LABELS,
  MOBILE_VERSION_SCOPES,
  type MobileApp,
  type MobileAppsResponse,
  type MobileMonitor,
  type MobileMonitorKind,
  type MobileVersionScope,
} from '@shared/mobile';
import { clsx } from 'clsx';
import { Bell, BellOff, Gauge, MoreHorizontal, Pencil, Play, Plus, Siren, Sparkles, Timer, Trash2, Zap } from 'lucide-react';
import { type FormEvent, type ReactNode, useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { SEVERITIES, SEVERITY_META, SeverityBadge } from '../../components/status';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, pluralize, relativeTime, countOf } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { type MobileMonitorInput, mobileApi, useMobileMonitors } from './api';
import { AppRoute, MobileHeader } from './common';

const KIND_ICONS: Record<MobileMonitorKind, typeof Gauge> = {
  crash_free_sessions: Siren,
  crash_free_users: Siren,
  new_issue: Sparkles,
  anr_rate: Zap,
  app_start_p90: Timer,
};

const KIND_HINTS: Record<MobileMonitorKind, string> = {
  crash_free_sessions: 'Alerts when the share of sessions without a fatal crash drops below the threshold.',
  crash_free_users: 'Alerts when the share of users without a fatal crash drops below the threshold.',
  new_issue: 'Alerts once for each crash issue first seen, or regressed after being resolved, in the window.',
  anr_rate: 'Alerts when the share of sessions with an ANR (Android) or app hang (iOS) rises above the threshold. Google Play flags 0.47%.',
  app_start_p90: 'Alerts when the 90th percentile cold start time rises above the threshold.',
};

const SCOPE_LABELS: Record<MobileVersionScope, string> = { each: 'Each version', latest: 'Latest version', all: 'Whole app' };
const SCOPE_HINTS: Record<MobileVersionScope, string> = {
  each: 'One alert per app version that breaches, so a bad release pages even while older versions are healthy.',
  latest: 'Only the newest version with data, the one you just shipped.',
  all: 'All versions together.',
};

const WINDOWS = [15, 30, 60, 180, 360, 720, 1440, 4320, 10080];

const STATE_META = {
  ok: { label: 'OK', tone: 'emerald' },
  alert: { label: 'Alert', tone: 'rose' },
  no_data: { label: 'No data', tone: 'neutral' },
} as const;

function windowLabel(min: number): string {
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? '' : 's'}`;
  if (min % 60 === 0) return `${min / 60} hour${min === 60 ? '' : 's'}`;
  return `${min} min`;
}

function thresholdText(kind: MobileMonitorKind, t: number): string {
  if (kind === 'new_issue') return '';
  if (kind === 'app_start_p90') return t >= 1000 ? `${Number((t / 1000).toFixed(2))} s` : `${t} ms`;
  return `${t}%`;
}

function valueText(kind: MobileMonitorKind, v: number | null): string {
  if (v === null) return 'no data';
  if (kind === 'app_start_p90') return `${Math.round(v)} ms`;
  if (kind === 'new_issue') return `${formatCompact(v)} crash${v === 1 ? '' : 'es'}`;
  return `${v.toFixed(2)}%`;
}

export function describeMonitor(m: Pick<MobileMonitor, 'kind' | 'threshold' | 'windowMinutes' | 'versionScope'>): string {
  const what = `${MOBILE_MONITOR_LABELS[m.kind]}${m.kind === 'new_issue' ? '' : ` ${thresholdText(m.kind, m.threshold)}`}`;
  const scope = m.kind === 'new_issue' ? '' : `, ${SCOPE_LABELS[m.versionScope].toLowerCase()}`;
  return `${what} over ${windowLabel(m.windowMinutes)}${scope}`;
}

interface ResultGroup {
  key: string;
  value: number | null;
  samples: number;
  breach: boolean;
}

function resultOf(m: MobileMonitor): { groups: ResultGroup[]; message: string; error: string } {
  const r = (m.lastResult ?? {}) as { groups?: ResultGroup[]; message?: string; error?: string };
  return { groups: Array.isArray(r.groups) ? r.groups : [], message: typeof r.message === 'string' ? r.message : '', error: typeof r.error === 'string' ? r.error : '' };
}

type Template = Omit<MobileMonitorInput, 'serviceId' | 'channelIds' | 'enabled'> & { description: string };

const TEMPLATES: Template[] = [
  {
    name: 'Crash-free sessions below 99%',
    description: 'Page when any version crashes in more than 1% of sessions',
    kind: 'crash_free_sessions',
    threshold: 99,
    minSessions: 50,
    windowMinutes: 60,
    versionScope: 'each',
    severity: 'critical',
    action: 'page',
  },
  {
    name: 'New or regressed crash',
    description: 'Hear about each new crash issue, and resolved ones that come back',
    kind: 'new_issue',
    threshold: 1,
    minSessions: 1,
    windowMinutes: 60,
    versionScope: 'all',
    severity: 'warning',
    action: 'page',
  },
  {
    name: 'ANR rate above 0.47%',
    description: 'The Google Play bad behavior threshold, on the latest release',
    kind: 'anr_rate',
    threshold: 0.47,
    minSessions: 100,
    windowMinutes: 1440,
    versionScope: 'latest',
    severity: 'warning',
    action: 'page',
  },
  {
    name: 'Cold start p90 above 5 s',
    description: 'Android vitals counts a 5 second cold start as excessive',
    kind: 'app_start_p90',
    threshold: 5000,
    minSessions: 50,
    windowMinutes: 1440,
    versionScope: 'latest',
    severity: 'info',
    action: 'notify',
  },
];

export default function MobileMonitorsPage() {
  return <AppRoute>{(app, data) => <Monitors app={app} data={data} />}</AppRoute>;
}

function Monitors({ app, data: apps }: { app: MobileApp; data: MobileAppsResponse }) {
  useDocumentTitle(`Monitors · ${app.name}`);
  const canWrite = useCan('responder');
  const monitors = useMobileMonitors(app.id);
  const [editing, setEditing] = useState<{ monitor: MobileMonitor | null; template: Template | null } | null>(null);
  return (
    <div>
      <MobileHeader
        tab="monitors"
        app={app}
        apps={apps.apps}
        actions={
          canWrite && (
            <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setEditing({ monitor: null, template: null })}>
              New monitor
            </Button>
          )
        }
      />
      <QueryState query={monitors}>
        {(data) =>
          data.monitors.length === 0 ? (
            <Templates app={app} canWrite={canWrite} onPick={(template) => setEditing({ monitor: null, template })} />
          ) : (
            <MonitorTable app={app} monitors={data.monitors} canWrite={canWrite} onEdit={(monitor) => setEditing({ monitor, template: null })} />
          )
        }
      </QueryState>
      {editing && <MonitorForm app={app} monitor={editing.monitor} template={editing.template} onClose={() => setEditing(null)} />}
    </div>
  );
}

function Templates({ app, canWrite, onPick }: { app: MobileApp; canWrite: boolean; onPick: (t: Template) => void }) {
  return (
    <Card className="p-6">
      <EmptyState
        compact
        icon={<Bell />}
        title={`No monitors for ${app.name} yet`}
        description="Release health monitors watch every version as it rolls out and page on-call through the service's escalation policy."
      />
      <div className="mx-auto mt-4 grid max-w-4xl gap-3 sm:grid-cols-2">
        {TEMPLATES.map((t) => {
          const Icon = KIND_ICONS[t.kind];
          return (
            <button
              key={t.name}
              type="button"
              disabled={!canWrite}
              onClick={() => onPick(t)}
              className="focus-ring group flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-accent-500/5 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-md bg-zinc-900 text-zinc-400 group-hover:text-accent-300">
                <Icon className="size-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium text-zinc-100">{t.name}</span>
                <span className="mt-0.5 block text-xs text-zinc-500">{t.description}</span>
              </span>
            </button>
          );
        })}
      </div>
    </Card>
  );
}

function MonitorTable({ app, monitors, canWrite, onEdit }: { app: MobileApp; monitors: MobileMonitor[]; canWrite: boolean; onEdit: (m: MobileMonitor) => void }) {
  const services = useServices().data ?? [];
  const channels = useChannels().data ?? [];
  const serviceName = (id: string | null) => services.find((s) => s.id === id)?.name ?? null;
  const invalidate = [['mobile', 'monitors', app.id]];
  const evaluate = useAction((m: MobileMonitor) => mobileApi.evaluateMonitor(app.id, m.id), {
    invalidate,
    success: (r) =>
      r.triggered.length
        ? `Triggered ${r.triggered.length} alert${r.triggered.length === 1 ? '' : 's'}`
        : r.recovered.length
          ? `Recovered ${r.recovered.length}`
          : `Evaluated: ${STATE_META[r.monitor.state].label}`,
  });
  const toggle = useAction((m: MobileMonitor) => mobileApi.updateMonitor(app.id, m.id, { enabled: !m.enabled }), {
    invalidate,
    success: (m) => (m.enabled ? 'Monitor resumed' : 'Monitor paused'),
  });
  const remove = useAction((m: MobileMonitor) => mobileApi.deleteMonitor(app.id, m.id), { invalidate, success: 'Monitor deleted' });
  const alerting = monitors.filter((m) => m.enabled && m.state === 'alert').length;
  return (
    <SectionCard
      title="Monitors"
      description={`${monitors.length} monitor${monitors.length === 1 ? '' : 's'}${alerting ? `, ${alerting} alerting` : ''}. Evaluated every minute.`}
      bodyClassName="p-0"
    >
      <Table>
        <THead>
          <TH className="w-24">State</TH>
          <TH>Monitor</TH>
          <TH>Last result</TH>
          <TH>Severity</TH>
          <TH>Notifies</TH>
          <TH>Evaluated</TH>
          <TH className="w-10" />
        </THead>
        <tbody>
          {monitors.map((m) => {
            const r = resultOf(m);
            const Icon = KIND_ICONS[m.kind];
            const target = m.serviceId ?? app.serviceId;
            const pageTarget = m.action === 'page' ? (serviceName(target) ?? (target ? 'service' : null)) : null;
            const breaching = r.groups.filter((g) => g.breach);
            return (
              <TR key={m.id} className={clsx(!m.enabled && 'opacity-60')}>
                <TD>
                  {m.enabled ? (
                    <Badge tone={STATE_META[m.state].tone}>{STATE_META[m.state].label}</Badge>
                  ) : (
                    <Badge tone="slate">Paused</Badge>
                  )}
                </TD>
                <TD className="max-w-md">
                  <div className="flex items-center gap-2">
                    <Icon className="size-3.5 shrink-0 text-zinc-500" />
                    {canWrite ? (
                      <button type="button" onClick={() => onEdit(m)} className="cursor-pointer truncate text-left font-medium text-zinc-100 hover:text-accent-200">
                        {m.name}
                      </button>
                    ) : (
                      <span className="truncate font-medium text-zinc-100">{m.name}</span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate pl-5.5 text-xs text-zinc-500">{describeMonitor(m)}</div>
                </TD>
                <TD className="max-w-sm">
                  {m.kind === 'new_issue' ? (
                    <div className="flex flex-wrap gap-1">
                      {r.groups.slice(0, 3).map((g) => (
                        <Link key={g.key} to={`/mobile/${encodeURIComponent(app.id)}/crashes/${encodeURIComponent(g.key)}`}>
                          <Badge tone="rose">{valueText(m.kind, g.value)}</Badge>
                        </Link>
                      ))}
                      {r.groups.length === 0 && <span className="text-xs text-zinc-500">{r.message || 'Not evaluated yet'}</span>}
                      {r.groups.length > 3 && <span className="text-xs text-zinc-500">+{r.groups.length - 3}</span>}
                    </div>
                  ) : r.groups.length ? (
                    <div className="flex flex-wrap gap-1">
                      {(breaching.length ? breaching : r.groups).slice(0, 4).map((g) => (
                        <Badge key={g.key} tone={g.breach ? 'rose' : g.value === null ? 'neutral' : 'emerald'} title={countOf(g.samples, 'sample')}>
                          <span className="font-mono">{g.key === '*' ? 'app' : g.key}</span> {valueText(m.kind, g.value)}
                        </Badge>
                      ))}
                      {(breaching.length || r.groups.length) > 4 && <span className="text-xs text-zinc-500">+{(breaching.length || r.groups.length) - 4}</span>}
                    </div>
                  ) : (
                    <span className="text-xs text-zinc-500">{r.message || 'Not evaluated yet'}</span>
                  )}
                  {r.error && <div className="mt-1 truncate text-xs text-amber-300" title={r.error}>{r.error}</div>}
                </TD>
                <TD>
                  <SeverityBadge severity={m.severity as (typeof SEVERITIES)[number]} />
                </TD>
                <TD className="text-xs text-zinc-400">
                  {pageTarget ? (
                    <span className="inline-flex items-center gap-1">
                      <Siren className="size-3 text-rose-300" /> Pages {pageTarget}
                    </span>
                  ) : m.action === 'page' ? (
                    <span className="text-amber-300">No service to page</span>
                  ) : null}
                  {m.channelIds.length > 0 && (
                    <div className="truncate" title={m.channelIds.map((id) => channels.find((c) => c.id === id)?.name ?? id).join(', ')}>
                      {m.channelIds.length} channel{m.channelIds.length === 1 ? '' : 's'}
                    </div>
                  )}
                  {m.action === 'notify' && m.channelIds.length === 0 && <span className="text-zinc-500">Nobody</span>}
                </TD>
                <TD className="text-xs whitespace-nowrap text-zinc-500" title={m.lastEvaluatedAt ?? undefined}>
                  {m.lastEvaluatedAt ? relativeTime(m.lastEvaluatedAt) : 'never'}
                  {m.lastTriggeredAt && <div className="text-zinc-600">fired {relativeTime(m.lastTriggeredAt)}</div>}
                </TD>
                <TD>
                  {canWrite && (
                    <Menu
                      width="w-44"
                      trigger={({ toggle: open, open: isOpen }) => (
                        <IconButton label="Monitor actions" size="sm" variant="ghost" onClick={open} className={clsx(isOpen && 'bg-zinc-800')}>
                          <MoreHorizontal />
                        </IconButton>
                      )}
                      items={[
                        { label: 'Evaluate now', icon: <Play />, onClick: () => evaluate.mutate(m), disabled: !m.enabled },
                        { label: 'Edit', icon: <Pencil />, onClick: () => onEdit(m) },
                        { label: m.enabled ? 'Pause' : 'Resume', icon: m.enabled ? <BellOff /> : <Bell />, onClick: () => toggle.mutate(m) },
                        'divider',
                        {
                          label: 'Delete',
                          icon: <Trash2 />,
                          danger: true,
                          onClick: async () => {
                            if (await confirmDialog({ title: `Delete ${m.name}?`, message: 'Open alerts it raised stay open until resolved.', confirmLabel: 'Delete', danger: true }))
                              remove.mutate(m);
                          },
                        },
                      ]}
                    />
                  )}
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
    </SectionCard>
  );
}

type FormState = Omit<MobileMonitorInput, 'serviceId'> & { serviceId: string };

function initial(m: MobileMonitor | null, t: Template | null): FormState {
  if (m)
    return {
      name: m.name,
      kind: m.kind,
      threshold: m.threshold,
      minSessions: m.minSessions,
      windowMinutes: m.windowMinutes,
      versionScope: m.versionScope,
      severity: (SEVERITIES as string[]).includes(m.severity) ? (m.severity as FormState['severity']) : 'high',
      action: m.action,
      serviceId: m.serviceId ?? '',
      channelIds: m.channelIds,
      enabled: m.enabled,
    };
  const base = t ?? TEMPLATES[0]!;
  return {
    name: t ? t.name : '',
    kind: base.kind,
    threshold: base.threshold,
    minSessions: base.minSessions,
    windowMinutes: base.windowMinutes,
    versionScope: base.versionScope,
    severity: base.severity,
    action: base.action,
    serviceId: '',
    channelIds: [],
    enabled: true,
  };
}

const KIND_DEFAULTS: Record<MobileMonitorKind, Pick<FormState, 'threshold' | 'minSessions' | 'versionScope'>> = {
  crash_free_sessions: { threshold: 99, minSessions: 50, versionScope: 'each' },
  crash_free_users: { threshold: 99, minSessions: 50, versionScope: 'each' },
  new_issue: { threshold: 1, minSessions: 1, versionScope: 'all' },
  anr_rate: { threshold: 0.47, minSessions: 100, versionScope: 'latest' },
  app_start_p90: { threshold: 5000, minSessions: 50, versionScope: 'latest' },
};

function MonitorForm({ app, monitor, template, onClose }: { app: MobileApp; monitor: MobileMonitor | null; template: Template | null; onClose: () => void }) {
  const [form, setForm] = useState<FormState>(() => initial(monitor, template));
  const [nameTouched, setNameTouched] = useState(Boolean(monitor || template));
  const services = useServices().data ?? [];
  const channels = useChannels().data ?? [];
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));
  const appService = services.find((s) => s.id === app.serviceId)?.name;
  const save = useAction((input: MobileMonitorInput) => (monitor ? mobileApi.updateMonitor(app.id, monitor.id, input) : mobileApi.createMonitor(app.id, input)), {
    invalidate: [['mobile', 'monitors', app.id]],
    success: monitor ? 'Monitor saved' : 'Monitor created',
    onSuccess: onClose,
  });
  const autoName = (f: FormState) => `${MOBILE_MONITOR_LABELS[f.kind]}${f.kind === 'new_issue' ? '' : ` ${thresholdText(f.kind, f.threshold)}`}`;
  const update = (patch: Partial<FormState>) =>
    setForm((f) => {
      const next = { ...f, ...patch };
      return nameTouched ? next : { ...next, name: autoName(next) };
    });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({ ...form, name: form.name.trim() || autoName(form), serviceId: form.serviceId || null });
  };
  const threshold = form.kind !== 'new_issue';
  const windows = WINDOWS.includes(form.windowMinutes) ? WINDOWS : [...WINDOWS, form.windowMinutes].sort((a, b) => a - b);
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Bell />}
      title={monitor ? `Edit ${monitor.name}` : 'New release health monitor'}
      description={`Watches ${app.name}. Alerts carry the version and link back to the crash issue.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="mobile-monitor-form" loading={save.isPending}>
            {monitor ? 'Save monitor' : 'Create monitor'}
          </Button>
        </>
      }
    >
      <form id="mobile-monitor-form" onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Alert when" required hint={KIND_HINTS[form.kind]}>
          <Select
            value={form.kind}
            onChange={(e) => {
              const kind = e.target.value as MobileMonitorKind;
              update({ kind, ...(monitor ? {} : KIND_DEFAULTS[kind]) });
            }}
            options={MOBILE_MONITOR_KINDS.map((k) => ({ value: k, label: MOBILE_MONITOR_LABELS[k] }))}
          />
        </Field>
        <FormGrid>
          {threshold && (
            <Field label="Threshold" required>
              <NumberInput
                value={form.threshold}
                onChange={(v) => update({ threshold: v ?? 0 })}
                min={0}
                max={form.kind === 'app_start_p90' ? 600_000 : 100}
                step={form.kind === 'app_start_p90' ? 100 : 0.01}
                suffix={form.kind === 'app_start_p90' ? 'ms' : '%'}
              />
            </Field>
          )}
          <Field label="Window" hint="Measured over this trailing window, every minute.">
            <Select value={String(form.windowMinutes)} onChange={(e) => set('windowMinutes', Number(e.target.value))} options={windows.map((w) => ({ value: String(w), label: windowLabel(w) }))} />
          </Field>
          {threshold && (
            <Field label="Minimum sessions" hint="Versions with fewer sessions in the window are skipped.">
              <NumberInput value={form.minSessions} onChange={(v) => set('minSessions', Math.max(1, Math.round(v ?? 1)))} min={1} max={1_000_000} step={1} />
            </Field>
          )}
        </FormGrid>
        {threshold && (
          <Field label="Versions" hint={SCOPE_HINTS[form.versionScope]}>
            <SegmentedControl value={form.versionScope} onChange={(v) => set('versionScope', v)} options={MOBILE_VERSION_SCOPES.map((s) => ({ value: s, label: SCOPE_LABELS[s] }))} />
          </Field>
        )}
        <Field label="Name" required>
          <Input
            value={form.name}
            required
            maxLength={200}
            onChange={(e) => {
              setNameTouched(true);
              set('name', e.target.value);
            }}
          />
        </Field>
        <FormGrid>
          <Field label="On alert">
            <SegmentedControl
              value={form.action}
              onChange={(v) => set('action', v)}
              options={[
                { value: 'page', label: 'Page on-call', icon: <Siren /> },
                { value: 'notify', label: 'Notify only', icon: <Bell /> },
              ]}
            />
          </Field>
          <Field label="Severity">
            <Select
              value={form.severity}
              onChange={(e) => set('severity', e.target.value as FormState['severity'])}
              options={SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))}
            />
          </Field>
        </FormGrid>
        {form.action === 'page' && (
          <Field
            label="Service to page"
            hint={appService ? undefined : 'The app has no default service. Pick one here, or set it in the app settings, or alerts cannot page anyone.'}
          >
            <Select
              value={form.serviceId}
              onChange={(e) => set('serviceId', e.target.value)}
              placeholder={appService ? `App default: ${appService}` : 'App default (none set)'}
              options={services.map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
        )}
        <Field label="Notification channels" hint="Also sent to these channels on alert and recovery.">
          <MultiSelect
            options={channels.map((c) => ({ value: c.id, label: c.name, hint: `${c.type}${c.enabled ? '' : ' · disabled'}` }))}
            value={form.channelIds}
            onChange={(v) => set('channelIds', v.slice(0, 20))}
            placeholder="None"
            emptyText="No channels configured"
          />
        </Field>
        <Toggle checked={form.enabled} onChange={(v) => set('enabled', v)} label="Enabled" description="Paused monitors keep their history but do not evaluate." />
        <Preview form={form} appService={appService} />
      </form>
    </Modal>
  );
}

function Preview({ form, appService }: { form: FormState; appService: string | undefined }): ReactNode {
  return (
    <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/50 px-3 py-2 text-xs text-zinc-400">
      <span className="text-zinc-200">{describeMonitor(form)}</span>
      {[
        ...(form.action === 'page' ? [`pages ${form.serviceId ? 'the selected service' : (appService ?? 'nobody (no service)')}`] : []),
        ...(form.channelIds.length || form.action === 'notify' ? [`notifies ${form.channelIds.length ? pluralize(form.channelIds.length, 'channel') : 'nobody (no channel)'}`] : []),
      ].map((part) => `, ${part}`)}{' '}
      at {form.severity} severity.
    </div>
  );
}
