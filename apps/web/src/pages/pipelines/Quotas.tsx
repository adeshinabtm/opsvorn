// Quotas tab: daily ingest limits per signal and group, with usage, history and paging.
import { QUOTA_GROUP_BY, type QuotaAction, type QuotaGroupBy, type QuotaInfo, type QuotaUnit } from '@shared/pipelines';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { BellRing, MoreHorizontal, Pencil, Plus, Scale, Siren, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select } from '../../components/form';
import { Drawer, Menu, Modal, type MenuItem } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, Card, IconButton, type BadgeTone } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatCompact, formatNumber, pluralize } from '../../lib/format';
import { useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { KEYS, pipelinesApi, useQuotaHistory, useQuotas, useRecentCounts, type QuotaInput } from './api';
import { Meter, PipelinesHeader, QueryInput, queryProblem, QueryText, SignalBadge, Switch } from './common';

const STATE_TONE: Record<QuotaInfo['state'], BadgeTone> = { ok: 'emerald', warning: 'amber', exceeded: 'rose' };
const STATE_LABEL: Record<QuotaInfo['state'], string> = { ok: 'Within limit', warning: 'Near limit', exceeded: 'Over limit' };
const GROUP_LABEL: Record<QuotaGroupBy, string> = { none: 'Everything together', service: 'Each service', source: 'Each source', host: 'Each host', env: 'Each environment' };

export const formatUsage = (value: number, unit: QuotaUnit) => (unit === 'bytes' ? formatBytes(value) : value < 10_000 ? formatNumber(value) : formatCompact(value));
/** Whole percents, rounded down (79.6% has not reached an 80% warning yet); "<1%" for a little. */
const usedPct = (percent: number) => (percent > 0 && percent < 1 ? '<1%' : `${formatNumber(Math.floor(percent))}%`);
const exactUsage = (value: number, unit: QuotaUnit) => (unit === 'bytes' ? `${formatNumber(value)} bytes` : pluralize(value, 'event'));

export function actionText(q: Pick<QuotaInfo, 'action' | 'samplePercent'>): string {
  if (q.action === 'drop') return 'Drop the rest of the day';
  if (q.action === 'sample') return `Keep ${q.samplePercent}% over the limit`;
  return 'Alert only, keep everything';
}

export function QuotasTab() {
  useDocumentTitle('Quotas · Data pipelines');
  const admin = useCan('admin');
  const quotas = useQuotas();
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState<QuotaInfo | 'new' | null>(null);
  const selectedId = params.get('quota');
  const selected = quotas.data?.find((q) => q.id === selectedId) ?? null;
  const select = (id: string | null) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (id) next.set('quota', id);
        else next.delete('quota');
        return next;
      },
      { replace: true },
    );

  return (
    <>
      <PipelinesHeader
        tab="quotas"
        actions={
          admin && (
            <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
              New quota
            </Button>
          )
        }
      />
      <p className="mb-4 max-w-4xl text-[13px] leading-relaxed text-zinc-400">
        A quota caps what one signal — or each service, source, host or environment — may index per UTC day. Over the limit, events are dropped or sampled (or only alerted on),
        channels are notified at the warning level, and a service can be paged. Quotas apply after the pipelines, so events pipelines drop never count.
      </p>
      {quotas.isLoading ? (
        <Card>
          <LoadingState label="Loading quotas…" />
        </Card>
      ) : quotas.error ? (
        <Card>
          <ErrorState error={quotas.error} onRetry={() => void quotas.refetch()} />
        </Card>
      ) : !quotas.data?.length ? (
        <Card>
          <EmptyState
            icon={<Scale />}
            title="No quotas"
            description="Without quotas a runaway service can index as much as it sends. Add a daily limit per service to cap surprises."
            action={
              admin && (
                <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
                  New quota
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <QuotaTable quotas={quotas.data} admin={admin} selectedId={selectedId} onSelect={select} onEdit={setEditing} />
      )}
      {selected && <QuotaDrawer quota={selected} admin={admin} onClose={() => select(null)} onEdit={() => setEditing(selected)} />}
      {selectedId && quotas.data && !selected && <MissingQuota onClose={() => select(null)} />}
      {editing && <QuotaModal quota={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={(q) => select(q.id)} />}
    </>
  );
}

function MissingQuota({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    toast.error('That quota no longer exists');
    onClose();
  }, [onClose]);
  return null;
}

function useQuotaMutations() {
  const qc = useQueryClient();
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => pipelinesApi.updateQuota(id, { enabled }),
    onMutate: async ({ id, enabled }) => {
      await qc.cancelQueries({ queryKey: KEYS.quotas });
      qc.setQueryData<QuotaInfo[]>(KEYS.quotas, (old) => old?.map((q) => (q.id === id ? { ...q, enabled } : q)));
    },
    onError: (err) => toast.error(errorMessage(err)),
    onSettled: () => void qc.invalidateQueries({ queryKey: KEYS.quotas }),
  });
  const remove = useMutation({
    mutationFn: (q: QuotaInfo) => pipelinesApi.deleteQuota(q.id),
    onSuccess: (_d, q) => {
      qc.setQueryData<QuotaInfo[]>(KEYS.quotas, (old) => old?.filter((x) => x.id !== q.id));
      void qc.invalidateQueries({ queryKey: KEYS.quotas });
      toast.success(`Deleted “${q.name}”`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const askDelete = async (q: QuotaInfo) => {
    const ok = await confirmDialog({
      title: `Delete “${q.name}”?`,
      message: 'Events it was dropping or sampling are indexed again right away, and its usage history is deleted.',
      confirmLabel: 'Delete quota',
      danger: true,
    });
    if (ok) remove.mutate(q);
    return ok;
  };
  return { toggle, askDelete };
}

function QuotaTable({
  quotas,
  admin,
  selectedId,
  onSelect,
  onEdit,
}: {
  quotas: QuotaInfo[];
  admin: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onEdit: (q: QuotaInfo) => void;
}) {
  const { toggle, askDelete } = useQuotaMutations();
  const counts = useRecentCounts();
  const channels = useChannels();
  const services = useServices();
  const channelName = useMemo(() => new Map((channels.data ?? []).map((c) => [c.id, c.name])), [channels.data]);
  const serviceName = useMemo(() => new Map((services.data ?? []).map((s) => [s.id, s.name])), [services.data]);

  return (
    <Card>
      <Table>
        <THead>
          <TH>Quota</TH>
          <TH>Daily limit</TH>
          <TH className="w-[22%]">Today</TH>
          <TH>Over the limit</TH>
          <TH>Notifies</TH>
          <TH className="text-right">Dropped · 24h</TH>
          <TH className="w-20" />
        </THead>
        <tbody>
          {quotas.map((q) => {
            const top = q.usage[0];
            const items: MenuItem[] = [
              { label: 'Edit', icon: <Pencil />, onClick: () => onEdit(q) },
              'divider',
              { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void askDelete(q) },
            ];
            const notifies = [...q.channelIds.map((id) => channelName.get(id) ?? 'Unknown channel')];
            const dropped = counts.data?.quotas[q.id]?.dropped ?? 0;
            return (
              <TR key={q.id} onClick={() => onSelect(q.id)} selected={q.id === selectedId} className={clsx(!q.enabled && 'opacity-60')}>
                <TD className="max-w-[18rem]">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium text-zinc-100">{q.name}</span>
                    <SignalBadge signal={q.signal} />
                    {!q.enabled && <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-px text-[10px] font-medium text-zinc-400 uppercase">Off</span>}
                  </div>
                  <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-zinc-500">
                    <QueryText query={q.query} signal={q.signal} />
                  </div>
                </TD>
                <TD className="whitespace-nowrap">
                  <div className="text-zinc-200 tabular-nums" title={exactUsage(q.dailyLimit, q.unit)}>
                    {formatUsage(q.dailyLimit, q.unit)} {q.unit === 'events' ? 'events' : ''}
                  </div>
                  <div className="text-xs text-zinc-500">{q.groupBy === 'none' ? 'in total' : `per ${q.groupBy}`}</div>
                </TD>
                <TD>
                  {top ? (
                    <div className="space-y-1">
                      <div className="flex items-baseline justify-between gap-2 text-xs">
                        <span className="truncate text-zinc-300" title={q.groupBy === 'none' ? undefined : top.key}>
                          {q.groupBy === 'none' ? formatUsage(top.used, q.unit) : top.key || '(none)'}
                        </span>
                        <span className={clsx('shrink-0 tabular-nums', top.percent >= 100 ? 'text-rose-300' : top.percent >= q.warnPercent ? 'text-amber-300' : 'text-zinc-400')}>
                          {usedPct(top.percent)}
                        </span>
                      </div>
                      <Meter percent={top.percent} warnAt={q.warnPercent} />
                      {q.usage.length > 1 && <div className="text-[11px] text-zinc-600">{q.usage.length} groups</div>}
                    </div>
                  ) : (
                    <span className="text-xs text-zinc-600">No usage yet</span>
                  )}
                </TD>
                <TD className="whitespace-nowrap">
                  <Badge tone={STATE_TONE[q.state]}>{STATE_LABEL[q.state]}</Badge>
                  <div className="mt-1 text-xs text-zinc-500">{actionText(q)}</div>
                </TD>
                <TD className="max-w-[14rem] text-xs text-zinc-400">
                  {notifies.length === 0 && !q.serviceId ? (
                    <span className="text-zinc-600">Nobody</span>
                  ) : (
                    <div className="space-y-0.5">
                      {notifies.length > 0 && (
                        <div className="flex min-w-0 items-center gap-1.5" title={notifies.join(', ')}>
                          <BellRing className="size-3 shrink-0 text-zinc-500" />
                          <span className="truncate">{notifies.join(', ')}</span>
                        </div>
                      )}
                      {q.serviceId && (
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Siren className="size-3 shrink-0 text-zinc-500" />
                          <span className="truncate">Pages {serviceName.get(q.serviceId) ?? 'a service'}</span>
                        </div>
                      )}
                    </div>
                  )}
                </TD>
                <TD className={clsx('text-right tabular-nums', dropped ? 'text-amber-200' : 'text-zinc-600')} title={formatNumber(dropped)}>
                  {formatCompact(dropped)}
                </TD>
                <TD onClick={(e) => e.stopPropagation()}>
                  <div className="flex items-center justify-end gap-1">
                    <Switch checked={q.enabled} onChange={(enabled) => toggle.mutate({ id: q.id, enabled })} disabled={!admin} label={`${q.enabled ? 'Disable' : 'Enable'} ${q.name}`} size="sm" />
                    {admin && (
                      <Menu
                        width="w-40"
                        items={items}
                        trigger={({ toggle: open }) => (
                          <IconButton label={`Actions for ${q.name}`} size="sm" onClick={open}>
                            <MoreHorizontal />
                          </IconButton>
                        )}
                      />
                    )}
                  </div>
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
    </Card>
  );
}

function QuotaDrawer({ quota: q, admin, onClose, onEdit }: { quota: QuotaInfo; admin: boolean; onClose: () => void; onEdit: () => void }) {
  const [days, setDays] = useState(30);
  const history = useQuotaHistory(q.id, days);
  const { askDelete } = useQuotaMutations();
  const services = useServices();
  const channels = useChannels();
  const top = q.usage[0];
  const total = q.usage.reduce((n, u) => n + u.used, 0);
  const droppedToday = q.usage.reduce((n, u) => n + (q.unit === 'bytes' ? u.droppedBytes : u.droppedEvents), 0);
  const series = useMemo(() => {
    const rows = history.data ?? [];
    const t = (day: string) => Date.parse(`${day}T00:00:00Z`);
    return [
      { key: 'peak', label: q.groupBy === 'none' ? 'Used' : 'Busiest group', points: rows.map((r): [number, number] => [t(r.day), r.peak]), color: '#38bdf8' },
      ...(q.groupBy === 'none' ? [] : [{ key: 'used', label: 'All groups', points: rows.map((r): [number, number] => [t(r.day), r.used]), color: '#a1a1aa' }]),
      { key: 'dropped', label: q.action === 'sample' ? 'Not kept' : 'Dropped', points: rows.map((r): [number, number] => [t(r.day), r.dropped]), color: '#fb7185' },
    ];
  }, [history.data, q.groupBy, q.action]);
  const channelNames = q.channelIds.map((id) => channels.data?.find((c) => c.id === id)?.name ?? 'Unknown channel');
  const service = q.serviceId ? services.data?.find((s) => s.id === q.serviceId) : null;

  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={
        <span className="flex items-center gap-2">
          {q.name} <SignalBadge signal={q.signal} />
        </span>
      }
      description={
        <span className="flex flex-wrap items-center gap-1.5">
          {formatUsage(q.dailyLimit, q.unit)} {q.unit} per UTC day {q.groupBy === 'none' ? 'in total' : `for each ${q.groupBy}`} ·{' '}
          <QueryText query={q.query} signal={q.signal} />
        </span>
      }
      footer={
        admin && (
          <div className="flex w-full justify-between gap-2">
            <Button
              size="sm"
              variant="ghost"
              icon={<Trash2 />}
              onClick={() =>
                void askDelete(q).then((ok) => {
                  if (ok) onClose();
                })
              }
            >
              Delete
            </Button>
            <Button size="sm" icon={<Pencil />} onClick={onEdit}>
              Edit quota
            </Button>
          </div>
        )
      }
    >
      <div className="space-y-5">
        <div className="grid grid-cols-3 gap-3">
          <Stat
            label={q.groupBy === 'none' ? 'Used today' : 'Busiest group'}
            value={top ? usedPct(top.percent) : '0%'}
            sub={top ? `${formatUsage(top.used, q.unit)} of ${formatUsage(q.dailyLimit, q.unit)}${q.groupBy === 'none' ? '' : ` · ${top.key || '(none)'}`}` : 'No usage yet'}
            tone={q.state === 'exceeded' ? 'rose' : q.state === 'warning' ? 'amber' : 'neutral'}
          />
          <Stat label={q.action === 'sample' ? 'Not kept today' : 'Dropped today'} value={formatUsage(droppedToday, q.unit)} sub={q.action === 'alert' ? 'Alert-only quotas drop nothing' : actionText(q)} />
          <Stat label="Resets" value={<RelativeTime value={q.resetsAt} />} sub={`Usage for ${q.day} (UTC)`} />
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-zinc-800 px-3 py-2 text-xs text-zinc-400">
          <span>
            Warn at <span className="text-zinc-200">{q.warnPercent}%</span>
          </span>
          <span className="flex items-center gap-1.5">
            <BellRing className="size-3 text-zinc-500" /> {channelNames.length ? channelNames.join(', ') : 'No channels'}
            <Link to="/channels" className="text-accent-300 hover:underline">
              Channels
            </Link>
          </span>
          {service ? (
            <span className="flex items-center gap-1.5">
              <Siren className="size-3 text-zinc-500" /> Pages the on-call of{' '}
              <Link to={`/services/${service.id}`} className="text-accent-300 hover:underline">
                {service.name}
              </Link>{' '}
              when exceeded
            </span>
          ) : (
            <span className="text-zinc-600">Pages nobody</span>
          )}
        </div>

        <section>
          <div className="mb-2 flex items-center justify-between">
            <h4 className="text-[13px] font-semibold text-zinc-200">History</h4>
            <SegmentedControl
              size="sm"
              value={String(days)}
              onChange={(v) => setDays(Number(v))}
              options={[
                { value: '7', label: '7d' },
                { value: '30', label: '30d' },
                { value: '90', label: '90d' },
              ]}
            />
          </div>
          <div className="rounded-lg border border-zinc-800 p-2">
            <TimeseriesChart
              series={series}
              type="bars"
              height={180}
              loading={history.isLoading}
              format={(v) => formatUsage(v, q.unit)}
              thresholds={[{ value: q.dailyLimit, label: 'Limit', color: '#f43f5e', extendDomain: true }]}
              emptyLabel="No usage recorded yet"
            />
          </div>
        </section>

        <section>
          <h4 className="mb-2 text-[13px] font-semibold text-zinc-200">
            Today by {q.groupBy === 'none' ? 'quota' : q.groupBy}{' '}
            <span className="font-normal text-zinc-500">
              {formatUsage(total, q.unit)} {q.unit} in total
            </span>
          </h4>
          {q.usage.length === 0 ? (
            <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-6 text-center text-xs text-zinc-500">Nothing matched this quota today.</p>
          ) : (
            <div className="overflow-hidden rounded-lg border border-zinc-800">
              <Table>
                <THead>
                  <TH>{q.groupBy === 'none' ? 'Group' : q.groupBy}</TH>
                  <TH className="w-[35%]">Used</TH>
                  <TH className="text-right">Dropped</TH>
                  <TH>Since</TH>
                </THead>
                <tbody>
                  {q.usage.map((u) => (
                    <TR key={u.key}>
                      <TD className="max-w-[10rem] truncate font-mono text-xs text-zinc-300">{q.groupBy === 'none' ? 'all' : u.key || '(none)'}</TD>
                      <TD>
                        <div className="mb-1 flex justify-between text-xs tabular-nums">
                          <span className="text-zinc-300" title={exactUsage(u.used, q.unit)}>
                            {formatUsage(u.used, q.unit)}
                          </span>
                          <span className="text-zinc-500">{usedPct(u.percent)}</span>
                        </div>
                        <Meter percent={u.percent} warnAt={q.warnPercent} />
                      </TD>
                      <TD className="text-right text-xs text-zinc-400 tabular-nums">
                        {formatUsage(q.unit === 'bytes' ? u.droppedBytes : u.droppedEvents, q.unit)}
                      </TD>
                      <TD className="text-xs whitespace-nowrap">
                        {u.exceededAt ? (
                          <span className="text-rose-300">
                            over <RelativeTime value={u.exceededAt} />
                          </span>
                        ) : u.warnedAt ? (
                          <span className="text-amber-300">
                            warned <RelativeTime value={u.warnedAt} />
                          </span>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
        </section>
      </div>
    </Drawer>
  );
}

const EMPTY: QuotaInput = {
  name: '',
  signal: 'logs',
  query: '',
  groupBy: 'service',
  unit: 'events',
  dailyLimit: 1_000_000,
  warnPercent: 80,
  action: 'drop',
  samplePercent: 10,
  channelIds: [],
  serviceId: null,
  enabled: true,
};

// Binary multiples, as formatBytes shows them.
const BYTE_UNITS = [
  { value: 'MB', factor: 1024 ** 2 },
  { value: 'GB', factor: 1024 ** 3 },
] as const;

function QuotaModal({ quota, onClose, onSaved }: { quota: QuotaInfo | null; onClose: () => void; onSaved: (q: QuotaInfo) => void }) {
  const qc = useQueryClient();
  const channels = useChannels();
  const services = useServices();
  const [form, setForm] = useState<QuotaInput>(() =>
    quota
      ? {
          name: quota.name,
          signal: quota.signal,
          query: quota.query,
          groupBy: quota.groupBy,
          unit: quota.unit,
          dailyLimit: quota.dailyLimit,
          warnPercent: quota.warnPercent,
          action: quota.action,
          samplePercent: quota.samplePercent,
          channelIds: quota.channelIds,
          serviceId: quota.serviceId,
          enabled: quota.enabled,
        }
      : EMPTY,
  );
  const [byteUnit, setByteUnit] = useState<'MB' | 'GB'>(() => (quota && quota.unit === 'bytes' && quota.dailyLimit < 1024 ** 3 ? 'MB' : 'GB'));
  const [attempted, setAttempted] = useState(false);
  const set = (patch: Partial<QuotaInput>) => setForm((f) => ({ ...f, ...patch }));
  const factor = form.unit === 'bytes' ? BYTE_UNITS.find((u) => u.value === byteUnit)!.factor : 1;

  const problems = {
    name: form.name.trim() ? null : 'Name the quota',
    query: queryProblem(form.query),
    dailyLimit: form.dailyLimit >= 1 ? null : 'Set a limit above zero',
  };
  const invalid = Object.values(problems).some(Boolean);

  const save = useMutation({
    mutationFn: (body: QuotaInput) => (quota ? pipelinesApi.updateQuota(quota.id, body) : pipelinesApi.createQuota(body)),
    onSuccess: (saved) => {
      void qc.invalidateQueries({ queryKey: KEYS.quotas });
      toast.success(quota ? 'Quota saved' : 'Quota created');
      onSaved(saved);
      onClose();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const submit = () => {
    if (invalid) return setAttempted(true);
    save.mutate({ ...form, name: form.name.trim(), query: form.query.trim(), dailyLimit: Math.round(form.dailyLimit) });
  };

  const channelOptions = (channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }));
  const groupOptions = QUOTA_GROUP_BY.map((g) => ({ value: g, label: GROUP_LABEL[g] }));

  return (
    <Modal
      open
      onClose={onClose}
      title={quota ? `Edit “${quota.name}”` : 'New quota'}
      description="Usage is counted per UTC day, after pipelines drop what they drop."
      size="lg"
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" onClick={submit} loading={save.isPending}>
            {quota ? 'Save quota' : 'Create quota'}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <FormGrid>
          <Field label="Name" required error={attempted && problems.name}>
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Logs per service" maxLength={100} autoFocus />
          </Field>
          <Field label="Signal">
            <SegmentedControl
              value={form.signal}
              onChange={(signal) => set({ signal })}
              options={[
                { value: 'logs', label: 'Logs' },
                { value: 'spans', label: 'Spans' },
              ]}
            />
          </Field>
        </FormGrid>
        <Field label="Counts" hint={`Only ${form.signal} matching this search count toward the quota. Empty: all ${form.signal}.`} error={attempted && problems.query}>
          <QueryInput value={form.query} onChange={(query) => set({ query })} placeholder={`All ${form.signal} — e.g. env:production`} />
        </Field>
        <FormGrid>
          <Field label="Limit applies to">
            <Select value={form.groupBy} onChange={(e) => set({ groupBy: e.target.value as QuotaGroupBy })} options={groupOptions} />
          </Field>
          <Field label="Daily limit" required error={attempted && problems.dailyLimit} hint={form.groupBy === 'none' ? 'For everything together.' : `For each ${form.groupBy} separately.`}>
            <div className="flex gap-2">
              <NumberInput
                value={form.unit === 'bytes' ? Math.round((form.dailyLimit / factor) * 1000) / 1000 : form.dailyLimit}
                onChange={(v) => set({ dailyLimit: Math.max(0, (v ?? 0) * factor) })}
                min={0}
                step={form.unit === 'bytes' ? 0.5 : 1000}
              />
              <Select
                className="w-32 shrink-0"
                value={form.unit === 'bytes' ? byteUnit : 'events'}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === 'events') return set({ unit: 'events', dailyLimit: Math.round(form.dailyLimit / factor) });
                  const next = BYTE_UNITS.find((u) => u.value === v)!;
                  setByteUnit(next.value);
                  set({ unit: 'bytes', dailyLimit: (form.unit === 'bytes' ? form.dailyLimit / factor : form.dailyLimit) * next.factor });
                }}
                options={[
                  { value: 'events', label: 'events' },
                  { value: 'MB', label: 'MB' },
                  { value: 'GB', label: 'GB' },
                ]}
                aria-label="Unit"
              />
            </div>
          </Field>
        </FormGrid>
        <Field label="Over the limit">
          <div className="flex flex-wrap items-center gap-3">
            <SegmentedControl
              value={form.action}
              onChange={(action: QuotaAction) => set({ action })}
              options={[
                { value: 'drop', label: 'Drop' },
                { value: 'sample', label: 'Sample' },
                { value: 'alert', label: 'Alert only' },
              ]}
            />
            {form.action === 'sample' && (
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                keep
                <NumberInput inputSize="sm" value={form.samplePercent} onChange={(v) => set({ samplePercent: Math.round(Math.min(100, Math.max(0, v ?? 0))) })} min={0} max={100} suffix="%" className="w-24" />
              </div>
            )}
          </div>
          <p className="mt-1.5 text-[11px] text-zinc-500">
            {form.action === 'drop'
              ? 'Every further matching event is dropped until midnight UTC (archives with “include dropped” still get them).'
              : form.action === 'sample'
                ? 'A stable sample of further events is kept until midnight UTC; errors are not exempt.'
                : 'Nothing is dropped; you are only notified.'}
          </p>
        </Field>
        <FormGrid>
          <Field label="Warn at" hint="Channels hear about it once per group and day.">
            <NumberInput value={form.warnPercent} onChange={(v) => set({ warnPercent: Math.round(Math.min(100, Math.max(1, v ?? 80))) })} min={1} max={100} suffix="%" />
          </Field>
          <Field
            label="Notify"
            hint={
              <>
                At the warning level and when exceeded. Manage{' '}
                <Link to="/channels" className="text-accent-300 hover:underline">
                  channels
                </Link>
                .
              </>
            }
          >
            <MultiSelect options={channelOptions} value={form.channelIds} onChange={(channelIds) => set({ channelIds: channelIds.slice(0, 20) })} placeholder="No channels" emptyText="No channels yet" />
          </Field>
        </FormGrid>
        <Field label="Page" hint="Opens an alert on this service when the limit is exceeded, so its escalation policy pages the on-call.">
          <Select
            value={form.serviceId ?? ''}
            onChange={(e) => set({ serviceId: e.target.value || null })}
            options={[{ value: '', label: 'Nobody' }, ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))]}
          />
        </Field>
      </form>
    </Modal>
  );
}
