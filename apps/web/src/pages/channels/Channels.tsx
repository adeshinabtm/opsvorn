import { clsx } from 'clsx';
import { BellRing, EllipsisVertical, HeartPulse, History, Pencil, Plus, Send, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { Menu } from '../../components/overlay';
import { configSummary } from '../../components/ProviderFields';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { api } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize, relativeTime } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useMonitors, usePolicies } from '../../lib/hooks';
import type { Channel } from '../../lib/types';
import { ChannelEditor } from './ChannelEditor';
import { ChannelIcon } from './ChannelIcon';
import { DeliveryLog, formatRate, STATUS_META, useChannelTest } from './DeliveryLog';
import { HealthSettingsModal } from './HealthSettings';
import { useCatalog, useChannelHealth, type CatalogChannel, type ChannelHealth, type HealthStatus } from './notifyApi';

type Usage = { monitors: number; policies: string[] };
const NOT_SUMMARIZED = new Set(['titleTemplate', 'bodyTemplate', 'payload', 'apiUrl']);
const summarize = (entry: CatalogChannel | undefined, config: Record<string, unknown>) =>
  entry ? configSummary({ ...entry, fields: entry.fields.filter((f) => !NOT_SUMMARIZED.has(f.key)) }, config) : '';

function HealthCell({ health, threshold, onOpen }: { health?: ChannelHealth; threshold: number; onOpen: () => void }) {
  if (!health) return <div className="hidden w-44 lg:block" />;
  const meta = STATUS_META[health.status];
  const day = health.last24h.sent + health.last24h.failed;
  const tip =
    health.status === 'failing'
      ? `${health.consecutiveFailures} failed deliveries in a row (threshold ${threshold}).${health.lastError ? ` Last error: ${health.lastError}` : ''}`
      : health.status === 'idle'
        ? 'Nothing sent in the last 7 days'
        : health.lastError && health.consecutiveFailures
          ? `Last error: ${health.lastError}`
          : health.lastSuccessAt
            ? `Last delivered ${relativeTime(health.lastSuccessAt)}`
            : undefined;
  return (
    <button type="button" onClick={onOpen} title={tip} className="focus-ring hidden w-44 cursor-pointer flex-col items-end gap-0.5 rounded text-right lg:flex">
      <Badge tone={meta.tone} icon={<span className={clsx('size-1.5 rounded-full', meta.dot)} />}>
        {meta.label}
        {health.status === 'failing' && ` · ${health.consecutiveFailures}×`}
      </Badge>
      <span className="tabular text-[11px] text-zinc-500">{day ? `${formatRate(health.last24h.successRate)} of ${pluralize(day, 'delivery', 'deliveries')} · 24h` : 'No deliveries in 24h'}</span>
    </button>
  );
}

function ChannelRow({
  channel,
  entry,
  health,
  threshold,
  usage,
  isAdmin,
  onEdit,
  onLog,
}: {
  channel: Channel;
  entry: CatalogChannel | undefined;
  health?: ChannelHealth;
  threshold: number;
  usage: Usage;
  isAdmin: boolean;
  onEdit: () => void;
  onLog: () => void;
}) {
  const test = useChannelTest(channel);
  // The PATCH route validates `config` even when it is omitted (it defaults to {}), so send the
  // stored, masked config back; the server restores the masked secrets.
  const toggle = useAction(() => api.updateChannel(channel.id, { enabled: !channel.enabled, config: channel.config }), {
    invalidate: ['channels', ['notify', 'health']],
    success: channel.enabled ? 'Channel disabled' : 'Channel enabled',
  });
  const remove = useAction(() => api.deleteChannel(channel.id), {
    invalidate: ['channels', 'policies', 'policy', 'monitors', 'monitor', ['notify', 'health']],
    success: 'Channel deleted',
  });
  const summary = summarize(entry, channel.config);
  const used = usage.monitors + usage.policies.length;

  return (
    <li className={clsx('flex items-center gap-3 px-4 py-3', !channel.enabled && 'opacity-60')} data-channel={channel.id}>
      <ChannelIcon type={channel.type} label={entry?.label} category={entry?.category} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-[13px] font-medium text-zinc-100">{channel.name}</span>
          {!channel.enabled && <Badge tone="slate">Disabled</Badge>}
          {(health?.status === 'failing' || health?.status === 'degraded') && (
            <Badge tone={STATUS_META[health.status].tone} className="lg:hidden">
              {STATUS_META[health.status].label}
            </Badge>
          )}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-zinc-500">
          <span className="text-zinc-400">{entry?.label ?? channel.type}</span>
          {summary && (
            <>
              <span>·</span>
              <span className="max-w-xs truncate font-mono text-[11px]">{summary}</span>
            </>
          )}
        </div>
      </div>
      <HealthCell health={health} threshold={threshold} onOpen={onLog} />
      <div className="hidden w-40 text-right text-xs text-zinc-500 md:block" title={usage.policies.length ? `Policies: ${usage.policies.join(', ')}` : undefined}>
        {used ? (
          <>
            {usage.monitors > 0 && pluralize(usage.monitors, 'monitor')}
            {usage.monitors > 0 && usage.policies.length > 0 && ' · '}
            {usage.policies.length > 0 && pluralize(usage.policies.length, 'policy', 'policies')}
          </>
        ) : (
          <span className="text-zinc-600">No monitors or policies</span>
        )}
      </div>
      <div className="flex items-center gap-1">
        <IconButton label="Delivery log" onClick={onLog}>
          <History />
        </IconButton>
        {isAdmin && (
          <>
            <Button size="sm" variant="ghost" icon={<Send />} loading={test.isPending} onClick={() => test.mutate()}>
              <span className="hidden sm:inline">Test</span>
            </Button>
            <Menu
              items={[
                { label: 'Edit', icon: <Pencil />, onClick: onEdit },
                { label: 'Delivery log', icon: <History />, onClick: onLog },
                { label: channel.enabled ? 'Disable' : 'Enable', icon: <BellRing />, onClick: () => toggle.mutate() },
                'divider',
                {
                  label: 'Delete',
                  icon: <Trash2 />,
                  danger: true,
                  onClick: async () => {
                    if (
                      await confirmDialog({
                        title: `Delete ${channel.name}?`,
                        message: used
                          ? `It is used by ${[usage.monitors ? pluralize(usage.monitors, 'monitor') : '', usage.policies.length ? pluralize(usage.policies.length, 'escalation policy', 'escalation policies') : ''].filter(Boolean).join(' and ')}; it will be removed from them.`
                          : 'This cannot be undone.',
                        confirmLabel: 'Delete',
                        danger: true,
                      })
                    )
                      remove.mutate();
                  },
                },
              ]}
              trigger={({ toggle: t }) => (
                <IconButton label="Actions" onClick={t}>
                  <EllipsisVertical />
                </IconButton>
              )}
            />
          </>
        )}
      </div>
    </li>
  );
}

export default function Channels() {
  useDocumentTitle('Notification channels');
  const isAdmin = useCan('admin');
  const channels = useChannels();
  const catalog = useCatalog();
  const health = useChannelHealth();
  const monitors = useMonitors();
  const policies = usePolicies();
  const [editing, setEditing] = useState<Channel | 'new' | null>(null);
  const [addType, setAddType] = useState<string>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<HealthStatus | 'all'>('all');
  const [params, setParams] = useSearchParams();

  const entries = useMemo(() => new Map((catalog.data?.channels ?? []).map((c) => [c.type, c])), [catalog.data]);
  const healthById = useMemo(() => new Map((health.data?.channels ?? []).map((h) => [h.channelId, h])), [health.data]);
  const threshold = health.data?.threshold ?? 3;

  // Integration tiles link to ?add=<type> to open the add dialog on that channel type.
  const addParam = params.get('add');
  useEffect(() => {
    if (addParam === null || !catalog.data) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('add');
        return next;
      },
      { replace: true },
    );
    if (!isAdmin) return;
    setAddType(entries.has(addParam) ? addParam : undefined);
    setEditing('new');
  }, [addParam, catalog.data, entries, isAdmin, setParams]);

  // ?channel=<id> opens that channel's delivery log (failing-channel notices link here).
  const logId = params.get('channel');
  const logChannel = logId ? channels.data?.find((c) => c.id === logId) : undefined;
  const openLog = (id: string | null) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (id) next.set('channel', id);
      else next.delete('channel');
      return next;
    });

  const usage = useMemo(() => {
    const map = new Map<string, Usage>();
    const get = (id: string) => {
      let u = map.get(id);
      if (!u) map.set(id, (u = { monitors: 0, policies: [] }));
      return u;
    };
    for (const m of monitors.data ?? []) for (const id of m.channelIds ?? []) get(id).monitors++;
    for (const p of policies.data ?? [])
      for (const id of new Set(p.steps.flatMap((s) => s.targets.filter((t) => t.type === 'channel').map((t) => t.id)))) get(id).policies.push(p.name);
    return map;
  }, [monitors.data, policies.data]);

  const counts = useMemo(() => {
    const c: Record<HealthStatus, number> = { healthy: 0, degraded: 0, failing: 0, idle: 0 };
    for (const ch of channels.data ?? []) {
      const s = healthById.get(ch.id)?.status;
      if (s) c[s]++;
    }
    return c;
  }, [channels.data, healthById]);

  const list = (channels.data ?? []).filter((c) => {
    const s = search.trim().toLowerCase();
    if (status !== 'all' && healthById.get(c.id)?.status !== status) return false;
    return !s || c.name.toLowerCase().includes(s) || (entries.get(c.type)?.label ?? c.type).toLowerCase().includes(s);
  });

  const add = isAdmin && (
    <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')} disabled={!catalog.data}>
      Add channel
    </Button>
  );
  const popular = (catalog.data?.channels ?? []).filter((c) => c.popular);

  return (
    <>
      <PageHeader
        title="Notification channels"
        description={`Where monitors and escalation policies send alerts${catalog.data ? `: ${pluralize(catalog.data.channels.length, 'integration')}, each with a live preview of exactly what it sends` : ''}.`}
        actions={
          <>
            {isAdmin && (
              <Button variant="ghost" icon={<HeartPulse />} onClick={() => setSettingsOpen(true)}>
                Health settings
              </Button>
            )}
            {add}
          </>
        }
      />
      {editing && catalog.data && (
        <ChannelEditor
          catalog={catalog.data}
          channel={editing === 'new' ? undefined : editing}
          initialType={editing === 'new' ? addType : undefined}
          onClose={() => {
            setEditing(null);
            setAddType(undefined);
          }}
        />
      )}
      {settingsOpen && <HealthSettingsModal channels={channels.data ?? []} catalog={catalog.data?.channels ?? []} onClose={() => setSettingsOpen(false)} />}
      {logChannel && <DeliveryLog channel={logChannel} entry={entries.get(logChannel.type)} health={healthById.get(logChannel.id)} onClose={() => openLog(null)} />}

      {channels.isLoading || catalog.isLoading ? (
        <LoadingState />
      ) : channels.error || catalog.error ? (
        <ErrorState
          error={channels.error ?? catalog.error}
          onRetry={() => {
            void channels.refetch();
            void catalog.refetch();
          }}
        />
      ) : !channels.data?.length ? (
        <Card>
          <EmptyState
            icon={<BellRing />}
            title="No notification channels yet"
            description="Connect chat, SMS, voice, push, email, incident and ticketing tools or any webhook, then attach channels to monitors or escalation policy steps."
            action={add}
          />
          {popular.length > 0 && (
            <div className="flex flex-wrap items-center justify-center gap-2 px-6 pb-8">
              {popular.map((c) => (
                <span key={c.type} title={c.label}>
                  <ChannelIcon type={c.type} label={c.label} category={c.category} size="sm" />
                </span>
              ))}
              <span className="text-xs text-zinc-500">and {(catalog.data?.channels.length ?? 0) - popular.length} more</span>
            </div>
          )}
        </Card>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <SearchInput value={search} onChange={setSearch} placeholder="Search channels…" className="max-w-xs flex-1" />
            {health.data && (
              <SegmentedControl
                size="sm"
                value={status}
                onChange={setStatus}
                options={[
                  { value: 'all' as const, label: 'All', count: channels.data.length },
                  ...(['failing', 'degraded', 'healthy', 'idle'] as const).map((s) => ({
                    value: s,
                    label: STATUS_META[s].label,
                    count: counts[s],
                    icon: <span className={clsx('size-1.5 rounded-full', STATUS_META[s].dot)} />,
                  })),
                ]}
              />
            )}
            <span className="ml-auto text-xs text-zinc-500" title="A channel is failing after this many failed deliveries in a row">
              {counts.failing > 0 ? (
                <span className="text-rose-300">{pluralize(counts.failing, 'channel')} failing</span>
              ) : (
                pluralize(channels.data.length, 'channel')
              )}
              {health.data && ` · failing after ${threshold} in a row`}
            </span>
          </div>
          <Card className="overflow-hidden">
            {list.length ? (
              <ul className="divide-y divide-zinc-800/70">
                {list.map((c) => (
                  <ChannelRow
                    key={c.id}
                    channel={c}
                    entry={entries.get(c.type)}
                    health={healthById.get(c.id)}
                    threshold={threshold}
                    usage={usage.get(c.id) ?? { monitors: 0, policies: [] }}
                    isAdmin={isAdmin}
                    onEdit={() => setEditing(c)}
                    onLog={() => openLog(c.id)}
                  />
                ))}
              </ul>
            ) : (
              <EmptyState
                compact
                icon={<BellRing />}
                title="No matches"
                description={status !== 'all' ? `No ${STATUS_META[status].label.toLowerCase()} channels${search ? ` match “${search}”` : ''}.` : `No channels match “${search}”.`}
              />
            )}
          </Card>
        </>
      )}

      <div className="mt-5 rounded-xl border border-dashed border-zinc-800 px-4 py-3 text-xs text-zinc-500">
        Looking for inbound integrations — Alertmanager, Grafana, generic webhooks or PagerDuty Events v2? Create an integration key on a{' '}
        <Link to="/services" className="text-accent-300 hover:text-accent-200">
          service
        </Link>
        . Personal notifications (SMS, voice, push) are configured per user on their{' '}
        <Link to="/profile" className="text-accent-300 hover:text-accent-200">
          profile
        </Link>
        .
      </div>
    </>
  );
}
