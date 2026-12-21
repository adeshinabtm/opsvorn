// Audit settings: streaming the audit log to a SIEM (webhook or syslog) and how long events are kept.
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowRight, Archive, Ellipsis, Pause, Pencil, Play, Plus, Radio, RotateCcw, Send, Server, SkipForward, Trash2, Webhook } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { confirmDialog } from '../../lib/confirm';
import { formatDate, formatNumber, pluralize } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, SegmentedControl, Select, Toggle, type MultiOption } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { auditApi } from '../audit/api';
import { ACTION_LABELS, ENTITY_LABELS, actionLabel, entityLabel } from '../audit/labels';
import { usePermissions } from '../auth/api';
import { MASK, secretInputProps } from './General';
import { settingsApi, useAuditSettings, useAuditStreams, type AuditStream, type AuditStreamInput, type AuditStreamPatch } from './api';

type Kind = AuditStream['kind'];
type Protocol = 'udp' | 'tcp' | 'tls';

const target = (s: AuditStream) => (s.kind === 'webhook' ? (s.config.url ?? '') : `${s.config.protocol ?? 'tcp'}://${s.config.host ?? ''}:${s.config.port ?? 514}`);

function filterSummary(s: AuditStream): string {
  const { actions, entityTypes } = s.filter;
  if (!actions.length && !entityTypes.length) return 'All events';
  const parts = [];
  if (actions.length) parts.push(actions.length === 1 ? actionLabel(actions[0]!) : pluralize(actions.length, 'action'));
  if (entityTypes.length) parts.push(entityTypes.length === 1 ? entityLabel(entityTypes[0]!) : pluralize(entityTypes.length, 'entity type'));
  return parts.join(' on ');
}

function StreamStatus({ stream }: { stream: AuditStream }) {
  if (!stream.enabled) return <Badge tone="slate">Paused</Badge>;
  if (stream.failures > 0)
    return (
      <Badge tone="rose" title={stream.lastError ?? undefined}>
        Failing
      </Badge>
    );
  if (stream.lag > 0) return <Badge tone="amber">Catching up</Badge>;
  return <Badge tone="emerald">Live</Badge>;
}

// ------------------------------------------------------------------ stream editor

interface StreamForm {
  kind: Kind;
  name: string;
  url: string;
  secret: string;
  removeSecret: boolean;
  host: string;
  port: string;
  protocol: Protocol;
  filtered: boolean;
  actions: string[];
  entityTypes: string[];
  startFrom: 'now' | 'beginning';
  enabled: boolean;
}

function formFor(s: AuditStream | null): StreamForm {
  return {
    kind: s?.kind ?? 'webhook',
    name: s?.name ?? '',
    url: s?.config.url ?? '',
    secret: s?.config.hasSecret ? MASK : '',
    removeSecret: false,
    host: s?.config.host ?? '',
    port: String(s?.config.port ?? 514),
    protocol: s?.config.protocol ?? 'tcp',
    filtered: Boolean(s && (s.filter.actions.length || s.filter.entityTypes.length)),
    actions: s?.filter.actions ?? [],
    entityTypes: s?.filter.entityTypes ?? [],
    startFrom: 'now',
    enabled: s?.enabled ?? true,
  };
}

/** Every known action and entity type, plus any that appear in the log. */
function useFilterOptions() {
  const facets = useQuery({ queryKey: ['audit', 'facets', 'all'], queryFn: () => auditApi.facets({}), staleTime: 60_000 });
  return useMemo(() => {
    const counts = (rows: Array<{ value: string; count: number }> | undefined) => new Map((rows ?? []).map((r) => [r.value, r.count]));
    const build = (known: string[], seen: Map<string, number>, label: (v: string) => string): MultiOption[] =>
      [...new Set([...known, ...seen.keys()])]
        .map((v) => ({ value: v, label: label(v), ...(seen.get(v) ? { hint: formatNumber(seen.get(v)!) } : {}) }))
        .sort((a, b) => a.label.localeCompare(b.label));
    return {
      actions: build(Object.keys(ACTION_LABELS), counts(facets.data?.actions), actionLabel),
      entityTypes: build(Object.keys(ENTITY_LABELS), counts(facets.data?.entityTypes), entityLabel),
    };
  }, [facets.data]);
}

function StreamModal({ stream, canManage, onClose }: { stream: AuditStream | null; canManage: boolean; onClose: () => void }) {
  const [form, setForm] = useState<StreamForm>(() => formFor(stream));
  const set = <K extends keyof StreamForm>(key: K, value: StreamForm[K]) => setForm((f) => ({ ...f, [key]: value }));
  const options = useFilterOptions();
  const disabled = !canManage;

  const port = Number(form.port);
  const filter = form.filtered ? { actions: form.actions, entityTypes: form.entityTypes } : { actions: [], entityTypes: [] };
  const problem = !form.name.trim()
    ? 'Give the stream a name'
    : form.kind === 'webhook'
      ? !/^https?:\/\/\S+$/i.test(form.url.trim())
        ? 'Enter an http(s) URL'
        : null
      : !form.host.trim()
        ? 'Enter the syslog host'
        : !Number.isInteger(port) || port < 1 || port > 65_535
          ? 'Enter a port between 1 and 65535'
          : null;

  const secretValue = form.removeSecret ? null : form.secret && form.secret !== MASK ? form.secret : undefined;
  const config =
    form.kind === 'webhook'
      ? { url: form.url.trim(), ...(secretValue !== undefined ? { secret: secretValue } : {}) }
      : { host: form.host.trim(), port, protocol: form.protocol };

  const configChanged = (s: AuditStream) =>
    s.kind === 'webhook' ? form.url.trim() !== s.config.url || secretValue !== undefined : form.host.trim() !== s.config.host || port !== s.config.port || form.protocol !== s.config.protocol;

  const save = useAction(
    async () => {
      if (!stream) {
        const base = { name: form.name.trim(), enabled: form.enabled, filter, startFrom: form.startFrom };
        const body: AuditStreamInput =
          form.kind === 'webhook'
            ? { ...base, kind: 'webhook', config: { url: form.url.trim(), ...(secretValue ? { secret: secretValue } : {}) } }
            : { ...base, kind: 'syslog', config: { host: form.host.trim(), port, protocol: form.protocol } };
        return settingsApi.createAuditStream(body);
      }
      const patch: AuditStreamPatch = { name: form.name.trim(), enabled: form.enabled, filter, ...(configChanged(stream) ? { config } : {}) };
      return settingsApi.updateAuditStream(stream.id, patch);
    },
    { invalidate: ['audit-streams'], success: stream ? 'Stream saved' : 'Stream created', onSuccess: onClose },
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={form.kind === 'webhook' ? <Webhook /> : <Server />}
      title={stream ? stream.name : 'New audit stream'}
      description="Forward audit events to your SIEM or log pipeline as they happen. Delivery is at least once, in order, with retries."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {canManage ? 'Cancel' : 'Close'}
          </Button>
          {canManage && (
            <Button variant="primary" type="submit" form="audit-stream-form" loading={save.isPending}>
              {stream ? 'Save' : 'Create stream'}
            </Button>
          )}
        </>
      }
    >
      <form
        id="audit-stream-form"
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (problem) return void toast.error(problem);
          save.mutate();
        }}
      >
        {!stream && (
          <Field label="Destination">
            <SegmentedControl
              value={form.kind}
              onChange={(v) => set('kind', v)}
              options={[
                { value: 'webhook', label: 'HTTPS webhook', icon: <Webhook /> },
                { value: 'syslog', label: 'Syslog', icon: <Server /> },
              ]}
            />
          </Field>
        )}
        <Field label="Name" required>
          <Input value={form.name} onChange={(e) => set('name', e.target.value)} maxLength={80} placeholder={form.kind === 'webhook' ? 'Splunk HEC' : 'Security syslog'} disabled={disabled} autoFocus={!stream} />
        </Field>
        {form.kind === 'webhook' ? (
          <>
            <Field label="URL" required hint="Each event is sent as a JSON POST.">
              <Input value={form.url} onChange={(e) => set('url', e.target.value)} placeholder="https://siem.example.com/vigil" mono disabled={disabled} />
            </Field>
            <Field
              label="Signing secret"
              hint="Requests carry x-vigil-signature: t=<unix time>,v1=<HMAC-SHA256 of “t.body”>. Leave empty to send unsigned."
              aside={
                stream?.config.hasSecret && !form.removeSecret && canManage ? (
                  <button type="button" className="cursor-pointer text-[11px] text-zinc-500 hover:text-rose-300" onClick={() => setForm((f) => ({ ...f, secret: '', removeSecret: true }))}>
                    Remove
                  </button>
                ) : undefined
              }
            >
              <Input
                value={form.secret}
                onChange={(e) => setForm((f) => ({ ...f, secret: e.target.value, removeSecret: false }))}
                placeholder={form.removeSecret ? 'Secret will be removed' : 'Optional'}
                disabled={disabled}
                {...secretInputProps(form.secret)}
              />
            </Field>
          </>
        ) : (
          <FormGrid cols={3}>
            <div className="col-span-3 sm:col-span-1">
              <Field label="Host" required>
                <Input value={form.host} onChange={(e) => set('host', e.target.value)} placeholder="logs.example.com" mono disabled={disabled} />
              </Field>
            </div>
            <Field label="Port" required>
              <Input value={form.port} onChange={(e) => set('port', e.target.value.replace(/\D/g, ''))} inputMode="numeric" mono disabled={disabled} />
            </Field>
            <Field label="Protocol">
              <Select
                value={form.protocol}
                onChange={(e) => set('protocol', e.target.value as Protocol)}
                options={[
                  { value: 'tcp', label: 'TCP' },
                  { value: 'tls', label: 'TCP with TLS' },
                  { value: 'udp', label: 'UDP' },
                ]}
                disabled={disabled}
              />
            </Field>
          </FormGrid>
        )}
        {form.kind === 'syslog' && <p className="-mt-3 text-[11px] text-zinc-500">Messages use RFC 5424 with the event as JSON in the message body.</p>}

        <Field label="Events">
          <SegmentedControl
            value={form.filtered ? 'some' : 'all'}
            onChange={(v) => !disabled && set('filtered', v === 'some')}
            options={[
              { value: 'all', label: 'All events' },
              { value: 'some', label: 'Only matching' },
            ]}
          />
        </Field>
        {form.filtered && (
          <div className="-mt-2 flex flex-col gap-3 rounded-lg border border-zinc-800/80 bg-zinc-950/40 p-3">
            <Field label="Actions" hint="Leave empty to match any action.">
              <MultiSelect value={form.actions} onChange={(v) => set('actions', v)} options={options.actions} placeholder="Any action" disabled={disabled} />
            </Field>
            <Field label="On" hint="Leave empty to match anything.">
              <MultiSelect value={form.entityTypes} onChange={(v) => set('entityTypes', v)} options={options.entityTypes} placeholder="Any entity type" disabled={disabled} />
            </Field>
          </div>
        )}
        {!stream && (
          <Field label="Start from">
            <SegmentedControl
              value={form.startFrom}
              onChange={(v) => set('startFrom', v)}
              options={[
                { value: 'now', label: 'New events only' },
                { value: 'beginning', label: 'Everything kept so far' },
              ]}
            />
          </Field>
        )}
        <Toggle checked={form.enabled} onChange={(v) => set('enabled', v)} disabled={disabled} label="Enabled" description="Paused streams keep their place and catch up when resumed." />
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ streams

function StreamRow({ stream, canManage, onEdit }: { stream: AuditStream; canManage: boolean; onEdit: () => void }) {
  const invalidate = ['audit-streams'];
  const update = useAction((patch: AuditStreamPatch) => settingsApi.updateAuditStream(stream.id, patch), { invalidate });
  const del = useAction(() => settingsApi.deleteAuditStream(stream.id), { invalidate, success: 'Stream deleted' });
  const test = useAction(() => settingsApi.testAuditStream(stream.id), {
    invalidate,
    onSuccess: (r) => (r.ok ? toast.success(`Test event delivered in ${r.ms} ms`) : toast.error(`Test failed: ${r.error ?? 'no response'}`)),
  });

  return (
    <div className="flex items-start gap-3 px-4 py-3.5">
      <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-zinc-800/80 text-zinc-300 [&_svg]:size-4">{stream.kind === 'webhook' ? <Webhook /> : <Server />}</div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onEdit} className="focus-ring cursor-pointer truncate rounded text-[13px] font-medium text-zinc-100 hover:underline">
            {stream.name}
          </button>
          <StreamStatus stream={stream} />
          {stream.lag > 0 && stream.enabled && <span className="text-[11px] text-zinc-500">{pluralize(stream.lag, 'event')} behind</span>}
        </div>
        <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{target(stream)}</div>
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-500">
          <span>{filterSummary(stream)}</span>
          <span>
            <span className="tabular text-zinc-300">{formatNumber(stream.deliveredCount)}</span> delivered
          </span>
          <span>
            Last delivery <RelativeTime value={stream.lastDeliveredAt} fallback="never" />
          </span>
        </div>
        {stream.failures > 0 && stream.lastError && (
          <div className="mt-2 rounded-md border border-rose-500/20 bg-rose-500/5 px-2.5 py-1.5 text-[11px] text-rose-300">
            {stream.lastError}
            <span className="text-rose-300/60">
              {' '}
              · {pluralize(stream.failures, 'failed attempt')}
              {stream.enabled && stream.nextAttemptAt && (
                <>
                  , retrying <RelativeTime value={stream.nextAttemptAt} />
                </>
              )}
            </span>
          </div>
        )}
      </div>
      {canManage && (
        <Toggle checked={stream.enabled} onChange={(enabled) => update.mutate({ enabled })} disabled={update.isPending} size="sm" label={<span className="sr-only">Enabled</span>} />
      )}
      <Menu
        trigger={({ toggle }) => (
          <IconButton label="Stream actions" size="sm" onClick={toggle}>
            <Ellipsis />
          </IconButton>
        )}
        width="w-56"
        items={[
          { label: canManage ? 'Edit' : 'View', icon: <Pencil />, onClick: onEdit },
          ...(canManage
            ? ([
                { label: 'Send test event', icon: <Send />, onClick: () => test.mutate(), disabled: test.isPending },
                'divider',
                {
                  label: 'Re-send everything',
                  icon: <RotateCcw />,
                  onClick: async () => {
                    const ok = await confirmDialog({
                      title: `Re-send the whole audit log to “${stream.name}”?`,
                      message: 'The stream goes back to the oldest event still kept and delivers every matching event again. Your SIEM may see duplicates.',
                      confirmLabel: 'Re-send everything',
                    });
                    if (ok) update.mutate({ resetCursor: 'beginning' }, { onSuccess: () => toast.success('Stream restarted from the beginning') });
                  },
                },
                ...(stream.lag > 0
                  ? [{ label: 'Skip to now', icon: <SkipForward />, hint: pluralize(stream.lag, 'event'), onClick: () => update.mutate({ resetCursor: 'now' }, { onSuccess: () => toast.success('Skipped to the latest event') }) }]
                  : []),
                { label: stream.enabled ? 'Pause' : 'Resume', icon: stream.enabled ? <Pause /> : <Play />, onClick: () => update.mutate({ enabled: !stream.enabled }) },
                'divider',
                {
                  label: 'Delete',
                  icon: <Trash2 />,
                  danger: true,
                  onClick: async () => {
                    const ok = await confirmDialog({ title: `Delete “${stream.name}”?`, message: 'Events stop flowing to this destination. The audit log itself is kept.', confirmLabel: 'Delete', danger: true });
                    if (ok) del.mutate();
                  },
                },
              ] as const)
            : []),
        ]}
      />
    </div>
  );
}

function StreamsSection({ canManage }: { canManage: boolean }) {
  const q = useAuditStreams();
  const [editing, setEditing] = useState<{ id: string | null } | null>(null);
  const streams = q.data ?? [];
  const current = editing?.id ? (streams.find((s) => s.id === editing.id) ?? null) : null;
  return (
    <SectionCard
      title="Streaming"
      icon={<Radio />}
      description="Send every audit event to Splunk, Datadog, Elastic, Sumo Logic or any syslog collector."
      bodyClassName=""
      actions={
        canManage && (
          <Button size="sm" icon={<Plus />} onClick={() => setEditing({ id: null })}>
            New stream
          </Button>
        )
      }
    >
      {q.isLoading ? (
        <LoadingState className="py-10" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} className="p-4" />
      ) : !streams.length ? (
        <EmptyState
          compact
          icon={<Radio />}
          title="No streams yet"
          description="Streams forward events as they happen, so your security team can keep them as long as they need and alert on them."
          action={
            canManage && (
              <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing({ id: null })}>
                New stream
              </Button>
            )
          }
        />
      ) : (
        <div className="divide-y divide-zinc-800/70">
          {streams.map((s) => (
            <StreamRow key={s.id} stream={s} canManage={canManage} onEdit={() => setEditing({ id: s.id })} />
          ))}
        </div>
      )}
      {editing && (editing.id === null || current) && <StreamModal key={editing.id ?? 'new'} stream={current} canManage={canManage} onClose={() => setEditing(null)} />}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ retention

const RETENTION_PRESETS = [30, 90, 180, 365, 730, 1095, 2555];

function retentionLabel(days: number): string {
  if (days % 365 === 0) return pluralize(days / 365, 'year');
  if (days >= 28 && days % 30 === 0) return pluralize(days / 30, 'month');
  return pluralize(days, 'day');
}

function RetentionCard({ canManage }: { canManage: boolean }) {
  const q = useAuditSettings();
  const [draft, setDraft] = useState<number | null>(null);
  const save = useAction((days: number) => settingsApi.saveAuditSettings(days), {
    invalidate: ['audit-settings'],
    success: 'Retention saved',
    onSuccess: () => setDraft(null),
  });
  const view = q.data;
  const options = useMemo(() => {
    if (!view) return [];
    const current = view.settings.retentionDays;
    const values = [...new Set([...RETENTION_PRESETS.filter((d) => d <= view.maxRetentionDays), view.maxRetentionDays, current])].sort((a, b) => a - b);
    return values.map((d) => ({ value: String(d), label: retentionLabel(d) }));
  }, [view]);

  return (
    <SectionCard title="Retention" icon={<Archive />} description="Events older than this are deleted every hour. Streams keep their own copy.">
      {q.isLoading ? (
        <LoadingState />
      ) : q.error || !view ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-zinc-800/80 bg-zinc-800/80">
            <div className="bg-zinc-950/60 px-3 py-2.5">
              <div className="text-[11px] text-zinc-500">Events kept</div>
              <div className="tabular mt-0.5 text-[15px] font-semibold text-zinc-100">{formatNumber(view.stats.events)}</div>
            </div>
            <div className="bg-zinc-950/60 px-3 py-2.5">
              <div className="text-[11px] text-zinc-500">Oldest event</div>
              <div className="mt-0.5 text-[15px] font-semibold text-zinc-100">{view.stats.oldest ? formatDate(view.stats.oldest) : '—'}</div>
            </div>
          </div>
          <Field label="Keep events for" hint={`Up to ${retentionLabel(view.maxRetentionDays)} on this server.`}>
            <div className="flex gap-2">
              <Select
                className="flex-1"
                value={String(draft ?? view.settings.retentionDays)}
                onChange={(e) => setDraft(Number(e.target.value))}
                options={options}
                disabled={!canManage}
              />
              {canManage && draft !== null && draft !== view.settings.retentionDays && (
                <Button
                  variant="primary"
                  loading={save.isPending}
                  onClick={async () => {
                    if (draft < view.settings.retentionDays && view.stats.oldest) {
                      const ok = await confirmDialog({
                        title: `Keep events for ${retentionLabel(draft)}?`,
                        message: 'Events older than that are deleted tonight and cannot be recovered. Export them first if you need them.',
                        confirmLabel: 'Shorten retention',
                        danger: true,
                      });
                      if (!ok) return;
                    }
                    save.mutate(draft);
                  }}
                >
                  Save
                </Button>
              )}
            </div>
          </Field>
        </div>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ tab

export function AuditSettingsTab() {
  const canManage = usePermissions().has('audit.manage');
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
      <div className="flex min-w-0 flex-col gap-4">
        {!canManage && (
          <Badge tone="amber" className="self-start">
            Read only: changing streams and retention needs the “Manage audit log” permission
          </Badge>
        )}
        <StreamsSection canManage={canManage} />
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        <RetentionCard canManage={canManage} />
        <Link
          to="/audit"
          className={clsx(
            'focus-ring group flex items-center gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-4 py-3.5 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70',
          )}
        >
          <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent-500/10 text-accent-300 [&_svg]:size-4">
            <Archive />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-zinc-100">Audit log</div>
            <div className="text-xs text-zinc-500">Search, filter and export every sign-in and change.</div>
          </div>
          <ArrowRight className="size-4 text-zinc-500 transition-transform group-hover:translate-x-0.5 group-hover:text-zinc-300" />
        </Link>
      </div>
    </div>
  );
}
