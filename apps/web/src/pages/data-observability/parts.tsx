import { clsx } from 'clsx';
import { Bell, Plus, Radar } from 'lucide-react';
import { Link } from 'react-router';
import { DATA_MONITOR_TYPE_INFO, type DataMonitor, type DataSeverity, type DatasetRef, type JobRef } from '@shared/dataobs';
import { EmptyState, RelativeTime } from '../../components/data';
import { Field, FormGrid, MultiSelect, Select } from '../../components/form';
import { Badge, ButtonLink, type BadgeTone } from '../../components/ui';
import { useChannels, useServices } from '../../lib/hooks';
import { BASE, DataSeverityBadge, DatasetLink, IntegrationIcon, JobLink, noun, PlatformIcon, StateDot } from './util';

const MONITOR_STATE: Record<DataMonitor['state'], { label: string; tone: BadgeTone }> = {
  ok: { label: 'OK', tone: 'emerald' },
  alert: { label: 'Alert', tone: 'rose' },
  no_data: { label: 'No data', tone: 'neutral' },
};

export function MonitorStateBadge({ state, enabled = true }: { state: DataMonitor['state']; enabled?: boolean }) {
  if (!enabled) return <Badge tone="slate">Paused</Badge>;
  const m = MONITOR_STATE[state];
  return <Badge tone={m.tone}>{m.label}</Badge>;
}

export const monitorEditPath = (id: string) => `${BASE}/monitors?edit=${id}`;
export const newMonitorPath = (template: string, entity?: string) => `${BASE}/monitors?new=${template}${entity ? `&entity=${entity}` : ''}`;

/** Monitors attached to one job or dataset, with a create link. */
export function EntityMonitors({ monitors, create }: { monitors: DataMonitor[]; create: Array<{ template: string; label: string; entity: string }> }) {
  return (
    <div>
      {monitors.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {monitors.map((m) => (
            <li key={m.id}>
              <Link to={monitorEditPath(m.id)} className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/30">
                <Radar className="size-4 shrink-0 text-zinc-500" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-zinc-100">{m.name}</div>
                  <div className="truncate text-xs text-zinc-500">
                    {DATA_MONITOR_TYPE_INFO[m.type].label}
                    {m.stateReason && <> · {m.stateReason}</>}
                  </div>
                </div>
                <DataSeverityBadge severity={m.severity} />
                <MonitorStateBadge state={m.state} enabled={m.enabled} />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState compact icon={<Radar />} title="Not monitored yet" description="Monitors page the on-call team (or notify a channel) when this breaks." />
      )}
      <div className={clsx('flex flex-wrap gap-2 border-t border-zinc-800/60 px-4 py-3', !monitors.length && 'justify-center border-t-0 pt-0')}>
        {create.map((c) => (
          <ButtonLink key={c.template} to={newMonitorPath(c.template, c.entity)} size="xs" icon={<Plus />}>
            {c.label}
          </ButtonLink>
        ))}
      </div>
    </div>
  );
}

export function DatasetRefList({ items, empty }: { items: DatasetRef[]; empty: string }) {
  if (!items.length) return <div className="px-4 py-6 text-center text-xs text-zinc-500">{empty}</div>;
  return (
    <ul className="divide-y divide-zinc-800/60">
      {items.map((d) => (
        <li key={d.id} className="flex items-center gap-3 px-4 py-2">
          <PlatformIcon platform={d.platform} />
          <div className="min-w-0 flex-1">
            <DatasetLink id={d.id} name={d.name} className="block" />
            <div className="truncate text-[11px] text-zinc-600">{d.namespace}</div>
          </div>
          <RelativeTime value={d.lastUpdatedAt} fallback="never written" className="shrink-0 text-[11px] text-zinc-500" />
        </li>
      ))}
    </ul>
  );
}

export function JobRefList({ items, empty }: { items: JobRef[]; empty: string }) {
  if (!items.length) return <div className="px-4 py-6 text-center text-xs text-zinc-500">{empty}</div>;
  return (
    <ul className="divide-y divide-zinc-800/60">
      {items.map((j) => (
        <li key={j.id} className="flex items-center gap-3 px-4 py-2">
          <IntegrationIcon integration={j.integration} />
          <JobLink id={j.id} name={j.name} className="min-w-0 flex-1 text-[13px]" />
          {j.owner && <span className="hidden max-w-[140px] truncate text-[11px] text-zinc-500 sm:inline">{j.owner}</span>}
          <StateDot state={j.lastState} />
        </li>
      ))}
    </ul>
  );
}

/** Pretty JSON for facets and payloads (sorted keys are not needed: producers already order them). */
export function json(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? 'null';
  } catch {
    return String(v);
  }
}

export const SEVERITY_OPTIONS: Array<{ value: DataSeverity; label: string }> = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'warning', label: 'Warning' },
  { value: 'info', label: 'Info' },
];

interface NotifyValue {
  severity: DataSeverity;
  serviceId: string | null;
  channelIds: string[];
}

/** Severity, the service to page and notification channels; shared by monitors and warehouse checks. */
export function NotifyFields({ value, onChange }: { value: NotifyValue; onChange: (patch: Partial<NotifyValue>) => void }) {
  const services = useServices();
  const channels = useChannels();
  return (
    <>
      <FormGrid cols={2}>
        <Field label="Severity">
          <Select value={value.severity} onChange={(e) => onChange({ severity: e.target.value as DataSeverity })} options={SEVERITY_OPTIONS} />
        </Field>
        <Field label="Page this service">
          <Select
            value={value.serviceId ?? ''}
            onChange={(e) => onChange({ serviceId: e.target.value || null })}
            placeholder="Don't page"
            options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
          />
        </Field>
      </FormGrid>
      <Field label="Notification channels">
        <MultiSelect
          options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: `${c.type}${c.enabled ? '' : ' · disabled'}` }))}
          value={value.channelIds}
          onChange={(channelIds) => onChange({ channelIds })}
          placeholder="No channels"
          emptyText="No channels configured"
        />
      </Field>
    </>
  );
}

/** Who gets told: "Pages <service>", a channel count, or "Issue only". */
export function NotifySummary({ serviceId, serviceName, channelIds }: { serviceId: string | null; serviceName?: string | null; channelIds: string[] }) {
  if (!serviceId && !channelIds.length) return <span className="text-xs text-zinc-600">Issue only</span>;
  return (
    <div className="flex flex-col gap-0.5 text-xs">
      {serviceId && (
        <Link to={`/services/${serviceId}`} onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 text-zinc-300 hover:text-accent-300">
          <Bell className="size-3 text-rose-300" />
          Pages {serviceName ?? 'service'}
        </Link>
      )}
      {channelIds.length > 0 && (
        <span className="text-zinc-500">
          {channelIds.length} {noun(channelIds.length, 'channel')}
        </span>
      )}
    </div>
  );
}
