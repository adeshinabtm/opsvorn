import { useQuery } from '@tanstack/react-query';
import { BellRing, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { Severity } from '@shared/types';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, TD, TH, THead, TR, Table } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { SEVERITIES, SEVERITY_META, SeverityBadge } from '../../components/status';
import { Badge, Button, IconButton } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useChannels, useDebounced, useDocumentTitle, useServices } from '../../lib/hooks';
import { formatDur } from '../apm/util';
import { DSM_PERCENTILES, dsmApi, useDsmFilters, useDsmMonitors, useDsmPathways, useDsmQueues, type DsmMonitor, type DsmMonitorInput, type DsmRule, type DsmState } from './api';
import { DsmNav, chainName, formatLagSeconds, formatMessages, pathwayPath, queuePath, systemLabel, useDsmLink } from './util';

export const RULES: Record<DsmRule, { label: string; description: string; unit: string; suffix: string; target: 'any' | 'queue'; critical: number; warning: number | null; window: number }> = {
  e2e_latency: {
    label: 'End-to-end latency',
    description: 'A latency percentile from the start of the pathway to the consumer, over a rolling window.',
    unit: 'ms',
    suffix: 'ms',
    target: 'any',
    critical: 5000,
    warning: 2000,
    window: 5,
  },
  lag_seconds: {
    label: 'Consumer lag',
    description: 'How far behind the newest message a consumer group is, in seconds (from offsets, lag metrics or queue depth).',
    unit: 's',
    suffix: 'sec',
    target: 'queue',
    critical: 300,
    warning: 60,
    window: 5,
  },
  throughput_drop: {
    label: 'Throughput drop',
    description: 'Messages in the window compared with the same window last week; alerts on the percentage drop.',
    unit: '%',
    suffix: '%',
    target: 'any',
    critical: 80,
    warning: 50,
    window: 15,
  },
  consumer_stopped: {
    label: 'Consumer stopped',
    description: 'Nothing was consumed (and no offsets were committed) during the window while the backlog grew past the threshold.',
    unit: 'messages',
    suffix: 'msgs',
    target: 'queue',
    critical: 1,
    warning: null,
    window: 10,
  },
};

const STATES: Record<DsmState, { label: string; tone: 'rose' | 'amber' | 'emerald' | 'neutral' }> = {
  alert: { label: 'Alert', tone: 'rose' },
  warn: { label: 'Warn', tone: 'amber' },
  ok: { label: 'OK', tone: 'emerald' },
  no_data: { label: 'No data', tone: 'neutral' },
};

export function formatRuleValue(rule: DsmRule, v: number | null | undefined): string {
  if (v === null || v === undefined) return '—';
  switch (rule) {
    case 'e2e_latency':
      return formatDur(v);
    case 'lag_seconds':
      return formatLagSeconds(v);
    case 'throughput_drop':
      return `${Math.round(v * 10) / 10}%`;
    case 'consumer_stopped':
      return `${formatMessages(v)} msgs`;
  }
}

type TargetKind = 'pathway' | 'queue';

interface FormState {
  name: string;
  nameTouched: boolean;
  rule: DsmRule;
  target: TargetKind;
  pathway: string;
  queue: string;
  group: string;
  env: string;
  percentile: DsmMonitorInput['percentile'];
  windowMinutes: number | null;
  critical: number | null;
  warning: number | null;
  serviceId: string;
  channelIds: string[];
  severity: Severity;
  message: string;
  enabled: boolean;
}

const queueKey = (system: string, topic: string) => (system && topic ? `${system}|${topic}` : '');
const splitQueue = (k: string) => {
  const i = k.indexOf('|');
  return i < 0 ? { system: '', topic: '' } : { system: k.slice(0, i), topic: k.slice(i + 1) };
};

function initialForm(m: DsmMonitor | null, prefill: URLSearchParams): FormState {
  if (m) {
    return {
      name: m.name,
      nameTouched: true,
      rule: m.rule,
      target: m.pathway ? 'pathway' : 'queue',
      pathway: m.pathway,
      queue: queueKey(m.system, m.topic),
      group: m.group,
      env: m.env,
      percentile: m.percentile,
      windowMinutes: m.windowMinutes,
      critical: m.critical,
      warning: m.warning,
      serviceId: m.serviceId ?? '',
      channelIds: m.channelIds,
      severity: m.severity,
      message: m.message,
      enabled: m.enabled,
    };
  }
  const asked = prefill.get('new') as DsmRule | null;
  const rule: DsmRule = asked && asked in RULES ? asked : 'lag_seconds';
  const def = RULES[rule];
  const pathway = prefill.get('pathway') ?? '';
  return {
    name: '',
    nameTouched: false,
    rule,
    target: pathway && def.target === 'any' ? 'pathway' : 'queue',
    pathway,
    queue: queueKey(prefill.get('system') ?? '', prefill.get('topic') ?? ''),
    group: prefill.get('group') ?? '',
    env: prefill.get('env') ?? '',
    percentile: 'p95',
    windowMinutes: def.window,
    critical: def.critical,
    warning: def.warning,
    serviceId: '',
    channelIds: [],
    severity: 'high',
    message: '',
    enabled: true,
  };
}

function MonitorModal({ monitor, prefill, onClose }: { monitor: DsmMonitor | null; prefill: URLSearchParams; onClose: () => void }) {
  const [form, setForm] = useState<FormState>(() => initialForm(monitor, prefill));
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));
  const [range] = useState(() => ({ from: Date.now() - 24 * 3600_000, to: Date.now() }));
  const filters = useDsmFilters(range);
  const queues = useDsmQueues(range);
  const pathways = useDsmPathways({ ...range, all: true, limit: 500 });
  const services = useServices();
  const channels = useChannels();
  const rule = RULES[form.rule];
  const target: TargetKind = rule.target === 'queue' ? 'queue' : form.target;
  const { system, topic } = splitQueue(form.queue);

  const pathwayOptions = useMemo(() => {
    const list = (pathways.data?.pathways ?? []).map((p) => ({ value: p.hash, label: chainName(p.chain) }));
    if (form.pathway && !list.some((o) => o.value === form.pathway)) list.unshift({ value: form.pathway, label: form.pathway });
    return list.sort((a, b) => a.label.localeCompare(b.label));
  }, [pathways.data, form.pathway]);
  const queueOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const q of filters.data?.queues ?? []) seen.set(queueKey(q.system, q.topic), `${systemLabel(q.system)} · ${q.topic}`);
    for (const q of queues.data?.queues ?? []) seen.set(queueKey(q.system, q.topic), `${systemLabel(q.system)} · ${q.topic}`);
    if (form.queue && !seen.has(form.queue)) seen.set(form.queue, `${systemLabel(system)} · ${topic}`);
    return [...seen].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
  }, [filters.data, queues.data, form.queue, system, topic]);
  const groupOptions = useMemo(() => {
    const q = queues.data?.queues.find((x) => x.system === system && x.topic === topic);
    const groups = (q?.consumers ?? []).map((c) => c.group).filter(Boolean);
    if (form.group && !groups.includes(form.group)) groups.push(form.group);
    return groups.map((g) => ({ value: g, label: g }));
  }, [queues.data, system, topic, form.group]);

  const targetName = target === 'pathway' ? pathwayOptions.find((o) => o.value === form.pathway)?.label : topic ? `${systemLabel(system)} ${topic}${form.group ? ` (${form.group})` : ''}` : '';
  const autoName = targetName ? `${rule.label} on ${targetName}` : '';
  const name = form.nameTouched ? form.name : autoName;

  const body = useMemo(() => {
    const out: Partial<DsmMonitorInput> & Pick<DsmMonitorInput, 'rule' | 'critical'> = {
      rule: form.rule,
      critical: form.critical ?? 0,
      warning: form.rule === 'consumer_stopped' ? null : form.warning,
      percentile: form.percentile,
      windowMinutes: Math.max(1, Math.round(form.windowMinutes ?? rule.window)),
      env: form.env,
      pathway: target === 'pathway' ? form.pathway : '',
      system: target === 'queue' ? system : '',
      topic: target === 'queue' ? topic : '',
      group: target === 'queue' ? form.group : '',
    };
    return out;
  }, [form, rule.window, target, system, topic]);
  const hasTarget = target === 'pathway' ? Boolean(form.pathway) : Boolean(system && topic);
  const thresholdError =
    form.critical === null ? 'A critical threshold is required' : form.warning !== null && form.rule !== 'consumer_stopped' && form.warning >= form.critical ? 'The warning threshold must be below critical' : null;
  const debounced = useDebounced(body, 400);
  const preview = useQuery({
    queryKey: ['dsm', 'preview', debounced],
    queryFn: () => dsmApi.preview(debounced),
    enabled: hasTarget && !thresholdError,
    retry: false,
  });

  const save = useAction(
    async () => {
      const payload = {
        ...body,
        name: name.trim(),
        enabled: form.enabled,
        serviceId: form.serviceId || null,
        channelIds: form.channelIds,
        severity: form.severity,
        message: form.message,
      };
      return monitor ? dsmApi.updateMonitor(monitor.id, payload) : dsmApi.createMonitor(payload);
    },
    { invalidate: [['dsm', 'monitors']], success: monitor ? 'Monitor updated' : 'Monitor created', onSuccess: onClose },
  );

  const canSave = hasTarget && !thresholdError && name.trim().length > 0;
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<BellRing />}
      title={monitor ? 'Edit data streams monitor' : 'New data streams monitor'}
      description="Evaluated every minute. Alerts page the selected service's on-call through its escalation policy and notify the channels."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={() => save.mutate()}>
            {monitor ? 'Save monitor' : 'Create monitor'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Rule">
          <div className="grid grid-cols-2 gap-2">
            {(Object.keys(RULES) as DsmRule[]).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() =>
                  setForm((f) => ({
                    ...f,
                    rule: r,
                    critical: RULES[r].critical,
                    warning: RULES[r].warning,
                    windowMinutes: RULES[r].window,
                    target: RULES[r].target === 'queue' ? 'queue' : f.target,
                  }))
                }
                className={`rounded-md border px-3 py-2 text-left transition-colors ${form.rule === r ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700'}`}
              >
                <div className="text-[13px] font-medium text-zinc-100">{RULES[r].label}</div>
                <div className="mt-0.5 text-[11px] leading-snug text-zinc-500">{RULES[r].description}</div>
              </button>
            ))}
          </div>
        </Field>

        {rule.target === 'any' && (
          <SegmentedControl<TargetKind>
            value={target}
            onChange={(v) => set('target', v)}
            options={[
              { value: 'pathway', label: 'Pathway' },
              { value: 'queue', label: 'Queue' },
            ]}
            size="sm"
          />
        )}
        {target === 'pathway' ? (
          <Field label="Pathway" hint="The pathway's last hop: end-to-end latency is measured from its first producer to this hop.">
            <Select value={form.pathway} onChange={(e) => set('pathway', e.target.value)} placeholder={pathways.isLoading ? 'Loading pathways…' : 'Select a pathway'} options={pathwayOptions} />
          </Field>
        ) : (
          <FormGrid>
            <Field label="Queue or topic">
              <Select
                value={form.queue}
                onChange={(e) => setForm((f) => ({ ...f, queue: e.target.value, group: '' }))}
                placeholder={queues.isLoading ? 'Loading queues…' : 'Select a queue'}
                options={queueOptions}
              />
            </Field>
            <Field label="Consumer group" hint="Leave empty to watch every group.">
              <Select value={form.group} onChange={(e) => set('group', e.target.value)} placeholder="All groups" options={groupOptions} />
            </Field>
          </FormGrid>
        )}

        <FormGrid cols={3}>
          <Field label="Environment">
            <Select value={form.env} onChange={(e) => set('env', e.target.value)} placeholder="All environments" options={(filters.data?.envs ?? []).map((e) => ({ value: e, label: e }))} />
          </Field>
          {form.rule === 'e2e_latency' && (
            <Field label="Percentile">
              <Select value={form.percentile} onChange={(e) => set('percentile', e.target.value as FormState['percentile'])} options={DSM_PERCENTILES.map((p) => ({ value: p, label: p }))} />
            </Field>
          )}
          {form.rule !== 'lag_seconds' && (
            <Field label="Window">
              <NumberInput value={form.windowMinutes} onChange={(v) => set('windowMinutes', v)} min={form.rule === 'consumer_stopped' ? 5 : 1} max={1440} suffix="min" />
            </Field>
          )}
        </FormGrid>

        <FormGrid>
          <Field label={form.rule === 'consumer_stopped' ? 'Minimum backlog' : 'Critical'} error={thresholdError ?? undefined}>
            <NumberInput value={form.critical} onChange={(v) => set('critical', v)} min={0} max={form.rule === 'throughput_drop' ? 100 : undefined} suffix={rule.suffix} />
          </Field>
          {form.rule !== 'consumer_stopped' && (
            <Field label="Warning" hint="Optional">
              <NumberInput value={form.warning} onChange={(v) => set('warning', v)} min={0} max={form.rule === 'throughput_drop' ? 100 : undefined} suffix={rule.suffix} />
            </Field>
          )}
        </FormGrid>

        <div className="rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-2.5 text-[13px]">
          {!hasTarget ? (
            <span className="text-zinc-500">Pick a target to preview the monitor against live data.</span>
          ) : preview.isFetching && !preview.data ? (
            <span className="text-zinc-500">Evaluating…</span>
          ) : preview.error ? (
            <span className="text-rose-300">{errorMessage(preview.error)}</span>
          ) : preview.data ? (
            <span className="flex items-start gap-2">
              <Badge tone={STATES[preview.data.state].tone}>{STATES[preview.data.state].label}</Badge>
              <span className="text-zinc-300">
                {preview.data.value !== null && <span className="tabular mr-1 font-medium text-zinc-100">{formatRuleValue(form.rule, preview.data.value)}.</span>}
                {preview.data.detail}
              </span>
            </span>
          ) : null}
        </div>

        <Field label="Name">
          <Input value={name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value, nameTouched: true }))} placeholder="Consumer lag on Kafka orders" />
        </Field>
        <FormGrid>
          <Field label="Page service" hint="Alerts open an incident on this service and page its on-call.">
            <Select
              value={form.serviceId}
              onChange={(e) => set('serviceId', e.target.value)}
              placeholder="Don't page (notify only)"
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
          <Field label="Severity">
            <Select value={form.severity} onChange={(e) => set('severity', e.target.value as Severity)} options={SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))} />
          </Field>
        </FormGrid>
        <Field label="Notify channels">
          <MultiSelect
            value={form.channelIds}
            onChange={(v) => set('channelIds', v)}
            placeholder="Select channels…"
            emptyText="No notification channels configured"
            options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
          />
        </Field>
        <Field label="Message" hint="Included in pages and notifications, e.g. a runbook link.">
          <Textarea value={form.message} onChange={(e) => set('message', e.target.value)} rows={2} placeholder="Runbook: https://wiki.example.com/runbooks/orders-lag" />
        </Field>
        <Toggle checked={form.enabled} onChange={(v) => set('enabled', v)} label="Enabled" />
      </div>
    </Modal>
  );
}

function targetLink(m: DsmMonitor): string {
  return m.pathway ? pathwayPath(m.pathway) : m.topic ? queuePath(m.system, m.topic) : '/data-streams/monitors';
}

export default function Monitors() {
  useDocumentTitle('Monitors · Data streams');
  const canEdit = useCan('responder');
  const link = useDsmLink();
  const [params, setParams] = useSearchParams();
  const q = useDsmMonitors();
  const services = useServices();
  const [editing, setEditing] = useState<{ monitor: DsmMonitor | null; prefill: URLSearchParams } | null>(null);

  useEffect(() => {
    if (!params.get('new') || !canEdit) return;
    setEditing({ monitor: null, prefill: new URLSearchParams(params) });
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const k of ['new', 'pathway', 'system', 'topic', 'group']) next.delete(k);
        return next;
      },
      { replace: true },
    );
  }, [params, canEdit, setParams]);

  const toggle = useAction((m: DsmMonitor) => dsmApi.updateMonitor(m.id, { enabled: !m.enabled }), { invalidate: [['dsm', 'monitors']] });
  const remove = useAction((m: DsmMonitor) => dsmApi.deleteMonitor(m.id), { invalidate: [['dsm', 'monitors']], success: 'Monitor deleted' });
  const serviceName = (id: string | null) => (id ? (services.data?.find((s) => s.id === id)?.name ?? 'Unknown service') : null);
  const list = q.data?.monitors ?? [];
  const counts = list.reduce<Record<string, number>>((acc, m) => ({ ...acc, [m.state]: (acc[m.state] ?? 0) + 1 }), {});

  return (
    <>
      <DsmNav />
      <PageHeader
        title="Data streams monitors"
        description="Page on consumer lag, end-to-end latency, throughput drops and stopped consumers. Monitors evaluate every minute and resolve on their own."
        meta={
          list.length > 0 ? (
            <span className="flex items-center gap-2 text-xs text-zinc-500">
              {(['alert', 'warn', 'ok', 'no_data'] as DsmState[])
                .filter((s) => counts[s])
                .map((s) => (
                  <Badge key={s} tone={STATES[s].tone}>
                    {counts[s]} {STATES[s].label}
                  </Badge>
                ))}
            </span>
          ) : undefined
        }
        actions={
          canEdit && (
            <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setEditing({ monitor: null, prefill: new URLSearchParams() })}>
              New monitor
            </Button>
          )
        }
        className="mb-4"
      />
      {q.isLoading ? (
        <LoadingState label="Loading monitors…" />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !list.length ? (
        <EmptyState
          icon={<BellRing />}
          title="No data streams monitors yet"
          description="Alert when a consumer group falls behind, a pipeline slows down, traffic drops or a consumer stops. Start from a queue or pathway page, or create one here."
          action={
            canEdit ? (
              <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setEditing({ monitor: null, prefill: new URLSearchParams() })}>
                New monitor
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/30">
          <Table>
            <THead>
              <TH>State</TH>
              <TH>Monitor</TH>
              <TH>Rule</TH>
              <TH className="text-right">Value</TH>
              <TH className="text-right">Thresholds</TH>
              <TH>Pages</TH>
              <TH>Changed</TH>
              <TH>Enabled</TH>
              {canEdit && <TH />}
            </THead>
            <tbody>
              {list.map((m) => {
                const st = m.enabled ? STATES[m.state] : { label: 'Disabled', tone: 'neutral' as const };
                return (
                  <TR key={m.id}>
                    <TD>
                      <Badge tone={st.tone}>{st.label}</Badge>
                    </TD>
                    <TD className="max-w-[380px]">
                      <div className="truncate text-[13px] font-medium text-zinc-100">{m.name}</div>
                      <Link to={link(targetLink(m))} className="block truncate text-[11px] text-zinc-500 hover:text-accent-200">
                        {m.target}
                        {m.env ? ` · env:${m.env}` : ''}
                      </Link>
                      {m.detail && m.enabled && <div className="mt-0.5 truncate text-[11px] text-zinc-500" title={m.detail}>{m.detail}</div>}
                    </TD>
                    <TD className="text-xs text-zinc-300">
                      {RULES[m.rule].label}
                      <div className="text-[11px] text-zinc-500">
                        {m.rule === 'e2e_latency' ? `${m.percentile} · ${m.windowMinutes} min` : m.rule === 'lag_seconds' ? 'now' : `${m.windowMinutes} min`}
                      </div>
                    </TD>
                    <TD className="tabular text-right text-zinc-100">{formatRuleValue(m.rule, m.value)}</TD>
                    <TD className="tabular text-right text-xs">
                      <span className="text-rose-300">{formatRuleValue(m.rule, m.critical)}</span>
                      {m.warning !== null && <span className="ml-2 text-amber-300">{formatRuleValue(m.rule, m.warning)}</span>}
                    </TD>
                    <TD className="text-xs text-zinc-300">
                      {serviceName(m.serviceId) ?? <span className="text-zinc-500">notify only</span>}
                      <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
                        <SeverityBadge severity={m.severity} />
                        {m.channelIds.length > 0 && `${m.channelIds.length} ${m.channelIds.length === 1 ? 'channel' : 'channels'}`}
                      </div>
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      <RelativeTime value={m.changedAt ? new Date(m.changedAt).toISOString() : null} fallback="never" />
                    </TD>
                    <TD>
                      <Toggle checked={m.enabled} disabled={!canEdit || toggle.isPending} onChange={() => toggle.mutate(m)} size="sm" />
                    </TD>
                    {canEdit && (
                      <TD className="text-right whitespace-nowrap">
                        <IconButton label="Edit monitor" size="sm" onClick={() => setEditing({ monitor: m, prefill: new URLSearchParams() })}>
                          <Pencil />
                        </IconButton>
                        <IconButton
                          label="Delete monitor"
                          size="sm"
                          onClick={async () => {
                            if (await confirmDialog({ title: `Delete "${m.name}"?`, message: 'Any open alert from this monitor is resolved.', confirmLabel: 'Delete', danger: true })) remove.mutate(m);
                          }}
                        >
                          <Trash2 />
                        </IconButton>
                      </TD>
                    )}
                  </TR>
                );
              })}
            </tbody>
          </Table>
        </div>
      )}
      {editing && <MonitorModal key={editing.monitor?.id ?? 'new'} monitor={editing.monitor} prefill={editing.prefill} onClose={() => setEditing(null)} />}
    </>
  );
}
