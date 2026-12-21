import {
  PACK_NO_DATA_DEFAULT_MINUTES,
  PACK_NO_DATA_MAX_MINUTES,
  PACK_NO_DATA_MIN_MINUTES,
  type PackDetail,
  type PackHealth,
  type PackNoDataSettings,
} from '@shared/packs';
import { clsx } from 'clsx';
import { BellRing, ChevronRight, HeartPulse, PackageCheck, Radio, Siren } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { DescriptionList, ErrorState, LoadingState, RelativeTime, SectionCard, Stat } from '../../components/data';
import { Field, NumberInput, Select, Toggle } from '../../components/form';
import { SEVERITIES, SEVERITY_META, SeverityBadge, StatusPill } from '../../components/status';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime } from '../../lib/format';
import { useAction, useServices } from '../../lib/hooks';
import type { MonitorStatus, Severity } from '../../lib/types';
import { packsApi, usePackHealth } from './api';
import { InstallDialog, ResourceList } from './InstallDialog';
import { Callout, HealthBadge, plural, SIGNAL_META } from './parts';

const ALERTING = new Set(['down', 'degraded']);

const minutesLabel = (m: number) => (m % 1440 === 0 ? plural(m / 1440, 'day') : m % 60 === 0 ? plural(m / 60, 'hour') : `${m} min`);

export function HealthTab({ pack }: { pack: PackDetail }) {
  const inst = pack.installation;
  const query = usePackHealth(pack.id, Boolean(inst));
  if (!inst) return null;
  if (query.isPending) return <LoadingState label="Loading health…" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const h = query.data;
  return (
    <div className="flex flex-col gap-5">
      <Summary pack={pack} health={h} />
      {h.alert && h.alert.status !== 'resolved' && (
        <Callout
          tone="error"
          title={h.alert.status === 'acknowledged' ? 'No-data page acknowledged' : `Opsvorn paged: no ${pack.name} data`}
          action={
            <Link to={`/alerts/${h.alert.id}`} className="inline-flex items-center gap-1 text-xs font-medium text-rose-200 hover:underline">
              Open the alert
              <ChevronRight className="size-3.5" />
            </Link>
          }
        >
          {h.alert.summary} Opened <RelativeTime value={h.alert.createdAt} />; it resolves on its own when data returns.
        </Callout>
      )}
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-5">
          <SignalsCard health={h} />
          <MonitorsCard health={h} />
        </div>
        <NoDataCard key={JSON.stringify(h.noData)} pack={pack} settings={h.noData ?? inst.noData} />
      </div>
      <ResourcesCard pack={pack} />
    </div>
  );
}

function Summary({ pack, health }: { pack: PackDetail; health: PackHealth }) {
  const services = useServices();
  const alerting = health.monitors.filter((m) => m.enabled && ALERTING.has(m.status)).length;
  const paused = health.monitors.filter((m) => !m.enabled).length;
  const noData = health.monitors.filter((m) => m.enabled && m.status === 'pending').length;
  const ok = health.monitors.length - paused - noData;
  const quiet = [ok && `${ok} OK`, noData && `${noData} without data`, paused && `${paused} paused`].filter(Boolean).join(', ');
  const nd = health.noData;
  const service = nd?.serviceId ? services.data?.find((s) => s.id === nd.serviceId) : undefined;
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat
        label="Health"
        icon={<HeartPulse />}
        value={health.state ? <HealthBadge state={health.state} className="text-[13px]" /> : '—'}
        sub={
          health.checkedAt ? (
            <>
              Checked <RelativeTime value={health.checkedAt} />
            </>
          ) : (
            'Not checked yet'
          )
        }
      />
      <Stat
        label="Last data"
        icon={<Radio />}
        value={<RelativeTime value={health.lastDataAt} fallback="Never" />}
        sub={health.lastDataAt ? formatDateTime(health.lastDataAt) : `Waiting for ${pack.name} data`}
      />
      <Stat
        label="Monitors"
        icon={<BellRing />}
        tone={alerting ? 'rose' : undefined}
        value={health.monitors.length}
        sub={
          health.monitors.length === 0
            ? 'None installed'
            : alerting
              ? `${alerting} alerting`
              : ok === health.monitors.length
                ? 'All OK'
                : quiet
        }
      />
      <Stat
        label="No-data page"
        icon={<Siren />}
        tone={health.alert && health.alert.status !== 'resolved' ? 'rose' : undefined}
        value={nd?.enabled ? `After ${minutesLabel(nd.minutes)}` : 'Off'}
        sub={nd?.enabled ? (nd.serviceId ? `Pages ${service?.name ?? 'a service'}` : 'Health only, no page') : 'Turn it on below'}
      />
    </div>
  );
}

function SignalsCard({ health }: { health: PackHealth }) {
  const windowMs = (health.noData?.minutes ?? PACK_NO_DATA_DEFAULT_MINUTES) * 60_000;
  return (
    <SectionCard title="Signals" icon={<Radio />} description="When Opsvorn last saw each kind of data this integration sends" bodyClassName="p-0">
      {health.signals.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">This integration has no signals to watch.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {health.signals.map(({ signal, lastSeenAt }) => {
            const meta = SIGNAL_META[signal];
            const Icon = meta.icon;
            const fresh = lastSeenAt !== null && Date.now() - new Date(lastSeenAt).getTime() < windowMs;
            return (
              <li key={signal} className="flex items-center gap-3 px-4 py-2.5">
                <Icon className="size-4 shrink-0 text-zinc-500" />
                <span className="flex-1 text-[13px] text-zinc-200">{meta.label}</span>
                <span className={clsx('size-1.5 rounded-full', lastSeenAt === null ? 'bg-zinc-600' : fresh ? 'bg-emerald-400' : 'bg-amber-400')} />
                <span className="w-32 text-right text-xs text-zinc-400">
                  {lastSeenAt ? <RelativeTime value={lastSeenAt} /> : <span className="text-zinc-500">Not seen</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}

function MonitorsCard({ health }: { health: PackHealth }) {
  return (
    <SectionCard title="Monitors" icon={<BellRing />} description="Monitors this integration installed, with their current state" bodyClassName="p-0">
      {health.monitors.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-zinc-500">No monitors are installed. Reinstall to add the recommended ones.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {health.monitors.map((m) => (
            <li key={m.id}>
              <Link to={`/monitors/${m.id}`} className="focus-ring flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-zinc-800/30">
                <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-200">{m.name}</span>
                {!m.enabled && <Badge tone="slate">Paused</Badge>}
                <StatusPill status={(m.status as MonitorStatus) ?? 'pending'} type="metric" />
                <ChevronRight className="size-3.5 text-zinc-600" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function NoDataCard({ pack, settings }: { pack: PackDetail; settings: PackNoDataSettings }) {
  const isAdmin = useCan('admin');
  const services = useServices();
  const [form, setForm] = useState<PackNoDataSettings>(settings);
  const save = useAction((noData: PackNoDataSettings) => packsApi.settings(pack.id, { noData }), {
    invalidate: ['packs'],
    success: (r) => (r.noData?.enabled ? 'No-data paging saved' : 'No-data paging turned off'),
  });
  const dirty = JSON.stringify(form) !== JSON.stringify(settings);
  const service = settings.serviceId ? services.data?.find((s) => s.id === settings.serviceId) : undefined;
  const description = `Page when ${pack.name} sends nothing for a while: an agent stopped, a credential expired or a network path broke.`;

  if (!isAdmin) {
    return (
      <SectionCard title="No-data paging" icon={<Siren />} description={description}>
        <DescriptionList
          items={[
            ['Status', settings.enabled ? 'On' : 'Off'],
            settings.enabled && ['After', minutesLabel(settings.minutes)],
            settings.enabled && ['Pages', settings.serviceId ? (service?.name ?? 'A service') : 'Nobody (health only)'],
            settings.enabled && ['Severity', <SeverityBadge key="s" severity={settings.severity} />],
          ]}
        />
      </SectionCard>
    );
  }

  const set = <K extends keyof PackNoDataSettings>(k: K, v: PackNoDataSettings[K]) => setForm((f) => ({ ...f, [k]: v }));
  return (
    <SectionCard title="No-data paging" icon={<Siren />} description={description}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(form);
        }}
      >
        <Toggle
          checked={form.enabled}
          onChange={(v) => set('enabled', v)}
          label="Watch for missing data"
          description="Health turns stale and, with a service picked, Opsvorn pages its on-call."
        />
        <fieldset disabled={!form.enabled} className={clsx('flex flex-col gap-4 transition-opacity', !form.enabled && 'opacity-50')}>
          <Field label="Page after" hint={`Between ${PACK_NO_DATA_MIN_MINUTES} minutes and ${minutesLabel(PACK_NO_DATA_MAX_MINUTES)} without data.`}>
            <NumberInput
              value={form.minutes}
              min={PACK_NO_DATA_MIN_MINUTES}
              max={PACK_NO_DATA_MAX_MINUTES}
              step={5}
              suffix="min"
              onChange={(v) => set('minutes', v ?? PACK_NO_DATA_DEFAULT_MINUTES)}
            />
          </Field>
          <Field label="Page" hint="The service's escalation policy decides who gets the page.">
            <Select
              value={form.serviceId ?? ''}
              onChange={(e) => set('serviceId', e.target.value || null)}
              placeholder="Nobody (health only)"
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
          <Field label="Severity">
            <Select
              value={form.severity}
              onChange={(e) => set('severity', e.target.value as Severity)}
              options={SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))}
            />
          </Field>
        </fieldset>
        <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 pt-3">
          {dirty && (
            <Button size="sm" variant="ghost" onClick={() => setForm(settings)} disabled={save.isPending}>
              Reset
            </Button>
          )}
          <Button size="sm" variant="primary" type="submit" disabled={!dirty} loading={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </SectionCard>
  );
}

function ResourcesCard({ pack }: { pack: PackDetail }) {
  const inst = pack.installation!;
  const isAdmin = useCan('admin');
  const [reinstall, setReinstall] = useState(false);
  return (
    <SectionCard
      title="Installed resources"
      icon={<PackageCheck />}
      description={`${plural(inst.items.length, 'resource')} from version ${inst.version}${inst.modified ? `, ${inst.modified} edited since` : ''}`}
      bodyClassName="flex flex-col gap-3 p-4"
    >
      {inst.missing > 0 && (
        <Callout
          tone="warn"
          title={`${plural(inst.missing, 'resource was', 'resources were')} deleted`}
          action={
            isAdmin && (
              <Button size="xs" variant="ghost" onClick={() => setReinstall(true)}>
                Reinstall
              </Button>
            )
          }
        >
          Reinstall {pack.name} to bring {inst.missing === 1 ? 'it' : 'them'} back. Resources you edited stay as they are unless you choose to reset them.
        </Callout>
      )}
      <ResourceList items={inst.items} />
      {isAdmin && <InstallDialog packId={pack.id} open={reinstall} onClose={() => setReinstall(false)} />}
    </SectionCard>
  );
}
