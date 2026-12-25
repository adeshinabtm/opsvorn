import { Activity, HeartPulse, MoreHorizontal, Pencil, Play, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { CanaryConfirm, CanaryInfo, CanaryRun } from '@shared/paging';
import { EmptyState, QueryState, RelativeTime, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { ProviderIcon, providerLabel } from '../../components/ProviderFields';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatDuration, formatMs, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle, useProviders } from '../../lib/hooks';
import { pagingApi, useDestinations, usePagingHealth, type CanaryInput } from './api';
import { CanaryStatus, canaryDot, pct } from './common';

const DAYS = [
  { value: '1', label: '24h' },
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
];

function rateTone(rate: number | null): 'emerald' | 'amber' | 'rose' | 'neutral' {
  if (rate === null) return 'neutral';
  return rate >= 0.99 ? 'emerald' : rate >= 0.9 ? 'amber' : 'rose';
}

function every(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? 'daily' : `every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? 'hourly' : `every ${minutes / 60} h`;
  return `every ${minutes} min`;
}

export default function Health() {
  useDocumentTitle('Paging health');
  const [days, setDays] = useState('7');
  const health = usePagingHealth(Number(days));
  const providers = useProviders();
  const canEdit = useCan('admin');
  const [editing, setEditing] = useState<CanaryInfo | 'new' | null>(null);

  return (
    <QueryState query={health}>
      {(h) => {
        const runs = h.providers.reduce((n, p) => n + p.runs, 0);
        const ok = h.providers.reduce((n, p) => n + p.ok, 0);
        const failing = h.canaries.filter((c) => c.enabled && c.consecutiveFailures > 0).length;
        const p95 = Math.max(0, ...h.providers.map((p) => p.p95 ?? 0));
        return (
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap items-start gap-3">
              <p className="min-w-0 flex-1 text-xs text-zinc-500">
                Canaries send a real test page on a schedule and time how long it takes to arrive (or to be confirmed by a human). Repeated failures open a{' '}
                <span className="text-zinc-300">Paging health</span> alert through a different path, so a broken SMS provider never fails silently.
              </p>
              <SegmentedControl size="sm" value={days} onChange={setDays} options={DAYS} />
            </div>

            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat label="Delivery success" value={runs ? pct(ok / runs) : '—'} sub={`${pluralize(runs, 'delivery', 'deliveries')} in ${days === '1' ? '24 hours' : pluralize(Number(days), 'day')}`} tone={rateTone(runs ? ok / runs : null)} icon={<ShieldCheck />} />
              <Stat label="Slowest p95" value={p95 ? formatMs(p95) : '—'} sub="send → delivered or confirmed" icon={<Activity />} />
              <Stat label="Canaries" value={h.canaries.filter((c) => c.enabled).length} sub={`${h.canaries.length - h.canaries.filter((c) => c.enabled).length} paused`} icon={<HeartPulse />} />
              <Stat label="Failing now" value={failing} sub={failing ? 'consecutive failures' : 'all canaries healthy'} tone={failing ? 'rose' : 'emerald'} />
            </div>

            <Card>
              <div className="flex items-center gap-3 border-b border-zinc-800/70 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <h2 className="text-sm font-semibold text-zinc-100">Canaries</h2>
                  <p className="text-xs text-zinc-500">Scheduled test pages to real phones, inboxes and channels.</p>
                </div>
                {canEdit && (
                  <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                    New canary
                  </Button>
                )}
              </div>
              {h.canaries.length === 0 ? (
                <EmptyState
                  compact
                  icon={<HeartPulse />}
                  title="No canaries yet"
                  description="Add one per paging path you rely on: the on-call SMS number, the voice line, the team’s Slack channel."
                  action={
                    canEdit && (
                      <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                        New canary
                      </Button>
                    )
                  }
                />
              ) : (
                <Table>
                  <THead>
                    <TH>Canary</TH>
                    <TH>Status</TH>
                    <TH>Schedule</TH>
                    <TH className="text-right">Last latency</TH>
                    <TH>Recent runs</TH>
                    <TH>Next run</TH>
                    <TH className="w-20" />
                  </THead>
                  <tbody>
                    {h.canaries.map((c) => (
                      <CanaryRow key={c.id} canary={c} canEdit={canEdit} providerName={(t) => providerLabel(providers.data, t)} onEdit={() => setEditing(c)} />
                    ))}
                  </tbody>
                </Table>
              )}
            </Card>

            <Card>
              <div className="border-b border-zinc-800/70 px-4 py-3">
                <h2 className="text-sm font-semibold text-zinc-100">Delivery by provider</h2>
                <p className="text-xs text-zinc-500">Canary test pages plus the delivery receipts of real pages. Each alert also lists its own receipts.</p>
              </div>
              {h.providers.length === 0 ? (
                <EmptyState compact icon={<Activity />} title="No deliveries in this window" description="Provider health fills in as canaries run and pages go out." />
              ) : (
                <Table>
                  <THead>
                    <TH>Provider</TH>
                    <TH className="text-right">Deliveries</TH>
                    <TH className="text-right">Failed</TH>
                    <TH className="text-right">Success</TH>
                    <TH className="text-right">p50</TH>
                    <TH className="text-right">p95</TH>
                    <TH>Last sent</TH>
                  </THead>
                  <tbody>
                    {h.providers.map((p) => (
                      <TR key={p.provider}>
                        <TD>
                          <span className="flex items-center gap-2">
                            <ProviderIcon type={p.provider} size="sm" />
                            <span className="text-zinc-200">{providerLabel(providers.data, p.provider)}</span>
                          </span>
                        </TD>
                        <TD className="text-right tabular">{p.runs}</TD>
                        <TD className={p.failed ? 'text-right text-rose-300 tabular' : 'text-right text-zinc-500 tabular'}>{p.failed}</TD>
                        <TD className="text-right">
                          <Badge tone={rateTone(p.successRate)}>{pct(p.successRate)}</Badge>
                        </TD>
                        <TD className="text-right tabular">{formatMs(p.p50)}</TD>
                        <TD className="text-right tabular">{formatMs(p.p95)}</TD>
                        <TD className="text-zinc-400">
                          <RelativeTime value={p.lastAt} />
                        </TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              )}
            </Card>
            {editing && <CanaryModal canary={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
          </div>
        );
      }}
    </QueryState>
  );
}

function runTitle(r: CanaryRun): string {
  const parts = [`${formatDateTime(r.startedAt)}: ${r.status}`];
  if (r.deliveryMs !== null) parts.push(`delivered in ${formatMs(r.deliveryMs)}`);
  if (r.confirmMs !== null) parts.push(`confirmed in ${formatMs(r.confirmMs)}`);
  if (r.error) parts.push(r.error);
  return parts.join(' · ');
}

function CanaryRow({ canary: c, canEdit, providerName, onEdit }: { canary: CanaryInfo; canEdit: boolean; providerName: (t: string) => string; onEdit: () => void }) {
  const run = useAction(() => pagingApi.runCanary(c.id), {
    invalidate: [['paging']],
    success: (r) => (r.run ? `Test page sent (${r.run.status})` : 'Canary skipped'),
  });
  const toggle = useAction((enabled: boolean) => pagingApi.updateCanary(c.id, { enabled }), {
    invalidate: [['paging']],
    success: (_d, on) => (on ? `${c.name} resumed` : `${c.name} paused`),
  });
  const remove = useAction(() => pagingApi.deleteCanary(c.id), { invalidate: [['paging']], success: 'Canary deleted' });
  const lastError = c.recent.find((r) => r.error)?.error;
  return (
    <TR className={c.enabled ? undefined : 'opacity-60'}>
      <TD>
        <div className="flex items-center gap-2.5">
          {c.target && <ProviderIcon type={c.target.provider} size="sm" />}
          <div className="min-w-0">
            <div className="font-medium text-zinc-100">{c.name}</div>
            <div className="truncate text-[11px] text-zinc-500">
              {c.target ? (
                <>
                  {providerName(c.target.provider)} · {c.target.label}
                  {c.target.owner && ` (${c.target.owner})`}
                </>
              ) : (
                <span className="text-rose-300">Destination was deleted</span>
              )}
            </div>
          </div>
        </div>
      </TD>
      <TD>
        <div className="flex flex-col items-start gap-1">
          {c.enabled ? <CanaryStatus status={c.lastStatus} /> : <Badge tone="neutral">Paused</Badge>}
          {c.consecutiveFailures > 0 && (
            <span className="text-[11px] text-rose-300" title={lastError ?? undefined}>
              {pluralize(c.consecutiveFailures, 'failure')} in a row (alerts at {c.failureThreshold})
            </span>
          )}
        </div>
      </TD>
      <TD className="text-xs text-zinc-400">
        <div>{every(c.intervalMinutes)}</div>
        <div className="text-[11px] text-zinc-500">
          {c.confirm === 'confirm' ? 'needs a human to confirm' : 'delivery receipt'} · {formatDuration(c.timeoutSeconds)} timeout
        </div>
      </TD>
      <TD className="text-right tabular">{formatMs(c.lastLatencyMs)}</TD>
      <TD>
        {c.recent.length === 0 ? (
          <span className="text-xs text-zinc-600">—</span>
        ) : (
          <div className="flex items-center gap-[3px]" aria-label="Recent runs, newest on the right">
            {[...c.recent].reverse().map((r) => (
              <span key={r.id} title={runTitle(r)} className={`h-4 w-1.5 rounded-sm ${canaryDot(r.status)}`} />
            ))}
          </div>
        )}
      </TD>
      <TD className="text-xs text-zinc-400">{c.enabled ? <RelativeTime value={c.nextRunAt} /> : '—'}</TD>
      <TD className="text-right">
        {canEdit && (
          <div className="flex items-center justify-end gap-1">
            <IconButton label="Run now" size="sm" onClick={() => run.mutate()} disabled={run.isPending || !c.target}>
              <Play />
            </IconButton>
            <Menu
              trigger={({ toggle: open }) => (
                <IconButton label="Canary actions" size="sm" onClick={open}>
                  <MoreHorizontal />
                </IconButton>
              )}
              items={[
                { label: 'Edit', icon: <Pencil />, onClick: onEdit },
                { label: c.enabled ? 'Pause' : 'Resume', icon: <Play />, onClick: () => toggle.mutate(!c.enabled) },
                'divider',
                {
                  label: 'Delete',
                  icon: <Trash2 />,
                  danger: true,
                  onClick: async () => {
                    if (await confirmDialog({ title: `Delete ${c.name}?`, message: 'Its run history is deleted too.', confirmLabel: 'Delete canary', danger: true })) remove.mutate();
                  },
                },
              ]}
            />
          </div>
        )}
      </TD>
    </TR>
  );
}

const INTERVALS = [
  { value: '15', label: 'Every 15 minutes' },
  { value: '60', label: 'Hourly' },
  { value: '240', label: 'Every 4 hours' },
  { value: '1440', label: 'Daily' },
  { value: '10080', label: 'Weekly' },
];

function CanaryModal({ canary, onClose }: { canary: CanaryInfo | null; onClose: () => void }) {
  const destinations = useDestinations();
  const [form, setForm] = useState({
    name: canary?.name ?? '',
    dest: canary?.contactMethodId ? `cm:${canary.contactMethodId}` : canary?.channelId ? `ch:${canary.channelId}` : '',
    intervalMinutes: canary?.intervalMinutes ?? 60,
    timeoutSeconds: canary?.timeoutSeconds ?? 300,
    confirm: (canary?.confirm ?? 'delivery') as CanaryConfirm,
    failureThreshold: canary?.failureThreshold ?? 2,
    enabled: canary?.enabled ?? true,
  });
  const list = destinations.data ?? [];
  const selected = list.find((d) => `${d.kind === 'channel' ? 'ch' : 'cm'}:${d.id}` === form.dest);
  const save = useAction(
    () => {
      const [kind, id] = form.dest.split(':') as ['cm' | 'ch', string];
      const body: CanaryInput = {
        name: form.name.trim(),
        contactMethodId: kind === 'cm' ? id : null,
        channelId: kind === 'ch' ? id : null,
        intervalMinutes: form.intervalMinutes,
        timeoutSeconds: form.timeoutSeconds,
        confirm: form.confirm,
        failureThreshold: form.failureThreshold,
        enabled: form.enabled,
      };
      return canary ? pagingApi.updateCanary(canary.id, body) : pagingApi.createCanary(body);
    },
    { invalidate: [['paging']], success: canary ? 'Canary saved' : 'Canary created; the first test page goes out within a minute', onSuccess: onClose },
  );
  const people = list.filter((d) => d.kind === 'contact_method');
  const channels = list.filter((d) => d.kind === 'channel');
  const intervalOptions = INTERVALS.some((o) => Number(o.value) === form.intervalMinutes)
    ? INTERVALS
    : [...INTERVALS, { value: String(form.intervalMinutes), label: every(form.intervalMinutes) }];
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={canary ? `Edit ${canary.name}` : 'New paging canary'}
      description="A canary sends a clearly labelled test page; nobody is woken up by an alert."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!form.name.trim() || !form.dest || (selected ? !selected.verified : false)} onClick={() => save.mutate()}>
            {canary ? 'Save' : 'Create canary'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid>
          <Field label="Name" htmlFor="can-name" required>
            <Input id="can-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="On-call SMS" maxLength={100} />
          </Field>
          <Field
            label="Destination"
            htmlFor="can-dest"
            required
            error={selected && !selected.verified ? `${selected.label} is not verified yet; ${selected.owner ?? 'its owner'} must verify it on their profile first.` : undefined}
          >
            <Select id="can-dest" value={form.dest} onChange={(e) => setForm({ ...form, dest: e.target.value })} placeholder={destinations.isLoading ? 'Loading…' : 'Pick a destination'}>
              {people.length > 0 && (
                <optgroup label="Contact methods">
                  {people.map((d) => (
                    <option key={d.id} value={`cm:${d.id}`}>
                      {d.owner}: {d.label} ({d.type.replace('twilio_', '')}){d.verified ? '' : ' · unverified'}
                      {d.enabled ? '' : ' · disabled'}
                    </option>
                  ))}
                </optgroup>
              )}
              {channels.length > 0 && (
                <optgroup label="Channels">
                  {channels.map((d) => (
                    <option key={d.id} value={`ch:${d.id}`}>
                      {d.label} ({d.type}){d.enabled ? '' : ' · disabled'}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </Field>
          <Field label="Schedule" htmlFor="can-int">
            <Select id="can-int" value={String(form.intervalMinutes)} options={intervalOptions} onChange={(e) => setForm({ ...form, intervalMinutes: Number(e.target.value) })} />
          </Field>
          <Field label="Counts as failed after" htmlFor="can-timeout" hint="No receipt (or confirmation) within this time.">
            <NumberInput
              value={Math.round(form.timeoutSeconds / 60)}
              min={1}
              max={60}
              suffix="min"
              onChange={(n) => setForm({ ...form, timeoutSeconds: Math.max(30, Math.min(3600, Math.round((n ?? 5) * 60))) })}
            />
          </Field>
        </FormGrid>
        <Field label="Success means">
          <SegmentedControl
            value={form.confirm}
            onChange={(confirm) => setForm({ ...form, confirm })}
            options={[
              { value: 'delivery', label: 'Provider confirms delivery' },
              { value: 'confirm', label: 'A person confirms receipt' },
            ]}
          />
        </Field>
        <p className="-mt-2 text-xs text-zinc-500">
          {form.confirm === 'confirm'
            ? 'The test page carries a confirm link (voice calls ask to press 1); it only passes once someone confirms it, which also proves the phone is not on silent.'
            : 'Passes on the provider’s delivery receipt (Twilio status callback, a 2xx from the webhook or chat API, SMTP acceptance).'}
        </p>
        <FormGrid>
          <Field label="Open a Paging health alert after" htmlFor="can-thr">
            <NumberInput value={form.failureThreshold} min={1} max={10} suffix="failures" onChange={(n) => setForm({ ...form, failureThreshold: Math.max(1, Math.min(10, Math.round(n ?? 2))) })} />
          </Field>
          <div className="flex items-end pb-1">
            <Toggle checked={form.enabled} onChange={(enabled) => setForm({ ...form, enabled })} label="Enabled" />
          </div>
        </FormGrid>
        <p className="text-[11px] text-zinc-500">
          The Paging health alert goes to the channels and policy chosen in{' '}
          <Link to="/routing/settings" className="text-accent-300 hover:text-accent-200">
            paging settings
          </Link>
          , never through the path that is failing.
        </p>
      </div>
    </Modal>
  );
}
