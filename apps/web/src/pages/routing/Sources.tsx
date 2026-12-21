import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { Activity, AlertTriangle, Bot, Bug, Dog, Inbox, Mail, MoreHorizontal, Plus, RotateCcw, Send, Server, SlidersHorizontal, Trash2, Webhook } from 'lucide-react';
import { useMemo, useState, type ComponentType } from 'react';
import { Link } from 'react-router';
import type { SourceInfo, SourceMapping, SourcePreset, SourcePresetInfo } from '@shared/paging';
import { CodeBlock, CopyField, EmptyState, QueryState, RelativeTime } from '../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, Select, TagInput, Textarea } from '../../components/form';
import { Drawer, Menu, Modal } from '../../components/overlay';
import { SeverityBadge, SEVERITIES } from '../../components/status';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { errorMessage } from '../../lib/api';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { pagingApi, usePresets, useSources } from './api';
import { Eyebrow, useServiceNames } from './common';

const PRESET_ICON: Record<SourcePreset, ComponentType<{ className?: string }>> = {
  datadog: Dog,
  sentry: Bug,
  newrelic: Activity,
  zabbix: Server,
  uptimerobot: Bot,
  email: Mail,
  custom: Webhook,
};

export default function Sources() {
  useDocumentTitle('Inbound sources');
  const sources = useSources();
  const presets = usePresets();
  const canEdit = useCan('admin');
  const [creating, setCreating] = useState(false);
  const [mapping, setMapping] = useState<SourceInfo | null>(null);
  const presetById = useMemo(() => new Map((presets.data ?? []).map((p) => [p.id, p])), [presets.data]);

  return (
    <>
      <div className="mb-3 flex flex-wrap items-start gap-3">
        <p className="min-w-0 flex-1 text-xs text-zinc-500">
          Turn any tool’s webhook or alert email into Opsvorn alerts. Presets map Datadog, Sentry, New Relic, Zabbix and UptimeRobot payloads; anything else is mapped with
          templates and checked live against real payloads. Built-in integrations (Alertmanager, Grafana, PagerDuty Events, cloud alarms) live on each{' '}
          <Link to="/services" className="text-accent-300 hover:text-accent-200">
            service
          </Link>
          .
        </p>
        {canEdit && (
          <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setCreating(true)}>
            Add source
          </Button>
        )}
      </div>
      <QueryState query={sources}>
        {(list) =>
          list.length === 0 ? (
            <Card className="p-8">
              <EmptyState
                icon={<Inbox />}
                title="No inbound sources yet"
                description="Add one for each tool that should be able to open alerts: it gets its own URL (or email address) and field mapping."
                action={
                  canEdit && (
                    <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setCreating(true)}>
                      Add source
                    </Button>
                  )
                }
              />
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {list.map((s) => (
                <SourceCard key={s.id} source={s} preset={presetById.get(s.preset)} canEdit={canEdit} onMapping={() => setMapping(s)} />
              ))}
            </div>
          )
        }
      </QueryState>
      {creating && presets.data && <CreateSourceModal presets={presets.data} onClose={() => setCreating(false)} onCreated={(s) => setMapping(s)} />}
      {mapping && presetById.get(mapping.preset) && (
        <MappingDrawer key={mapping.id} source={mapping} preset={presetById.get(mapping.preset)!} canEdit={canEdit} onClose={() => setMapping(null)} />
      )}
    </>
  );
}

function SourceCard({ source: s, preset, canEdit, onMapping }: { source: SourceInfo; preset?: SourcePresetInfo; canEdit: boolean; onMapping: () => void }) {
  const Icon = PRESET_ICON[s.preset] ?? Webhook;
  const test = useAction(() => pagingApi.testSource(s.id), {
    invalidate: [['paging', 'sources'], 'alerts'],
    success: (res) => (typeof res.alertId === 'number' ? `Test event ${res.created ? 'created' : 'deduplicated into'} alert #${res.alertId}` : 'Test event sent'),
  });
  const remove = useAction(() => pagingApi.deleteSource(s.id), { invalidate: [['paging']], success: 'Source deleted' });
  return (
    <Card className="flex flex-col">
      <div className="flex items-start gap-3 px-4 pt-3.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300">
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-[13px] font-semibold text-zinc-100">{s.name}</span>
            <Badge tone="neutral">{preset?.label ?? s.preset}</Badge>
            {s.custom && <Badge tone="violet">Custom mapping</Badge>}
          </div>
          <div className="mt-0.5 text-xs text-zinc-500">
            Opens alerts on{' '}
            <Link to={`/services/${s.serviceId}`} className="text-zinc-300 hover:text-accent-200">
              {s.serviceName}
            </Link>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <Button size="xs" variant="secondary" icon={<SlidersHorizontal />} onClick={onMapping}>
            Mapping
          </Button>
          {canEdit && (
            <Menu
              trigger={({ toggle }) => (
                <IconButton label="Source actions" size="sm" onClick={toggle}>
                  <MoreHorizontal />
                </IconButton>
              )}
              items={[
                { label: 'Send a test event', icon: <Send />, onClick: () => test.mutate(), hint: 'Creates a real alert from the example payload' },
                'divider',
                {
                  label: 'Delete source',
                  icon: <Trash2 />,
                  danger: true,
                  onClick: async () => {
                    if (await confirmDialog({ title: `Delete ${s.name}?`, message: 'Anything still sending to it will get 404 errors.', confirmLabel: 'Delete source', danger: true }))
                      remove.mutate();
                  },
                },
              ]}
            />
          )}
        </div>
      </div>
      <div className="flex flex-col gap-2 px-4 py-3">
        {s.preset === 'email' ? (
          s.email ? (
            <div className="flex items-center gap-2">
              <span className="w-20 shrink-0 text-[11px] text-zinc-500">Send mail to</span>
              <CopyField value={s.email} className="flex-1" />
            </div>
          ) : s.url ? (
            <p className="text-[11px] text-amber-300/90">
              Set an inbound email domain in{' '}
              <Link to="/routing/settings" className="underline">
                paging settings
              </Link>{' '}
              to get this source’s address.
            </p>
          ) : null
        ) : null}
        {s.url ? (
          <div className="flex items-center gap-2">
            <span className="w-20 shrink-0 text-[11px] text-zinc-500">{s.preset === 'email' ? 'Mail webhook' : 'Webhook URL'}</span>
            <CopyField value={s.url} className="flex-1" />
          </div>
        ) : (
          <p className="text-[11px] text-zinc-500">The URL is only visible to responders and above.</p>
        )}
      </div>
      <div className="mt-auto flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-zinc-800/70 px-4 py-2 text-[11px] text-zinc-500">
        <span>
          <span className="text-zinc-300 tabular">{formatNumber(s.received)}</span> received
        </span>
        <span>
          last <RelativeTime value={s.lastReceivedAt} fallback="never" />
        </span>
        {s.lastError ? (
          <span className="flex min-w-0 items-center gap-1 text-rose-300" title={s.lastError}>
            <AlertTriangle className="size-3 shrink-0" />
            <span className="truncate">{s.lastError}</span>
          </span>
        ) : (
          s.received > 0 && <span className="text-emerald-300/80">Last payload mapped cleanly</span>
        )}
        {canEdit && (
          <Button size="xs" variant="ghost" className="ml-auto" icon={<Send />} loading={test.isPending} onClick={() => test.mutate()}>
            Test
          </Button>
        )}
      </div>
    </Card>
  );
}

function CreateSourceModal({ presets, onClose, onCreated }: { presets: SourcePresetInfo[]; onClose: () => void; onCreated: (s: SourceInfo) => void }) {
  const svc = useServiceNames();
  const [preset, setPreset] = useState<SourcePreset>(presets[0]?.id ?? 'custom');
  const [name, setName] = useState('');
  const [serviceId, setServiceId] = useState('');
  const info = presets.find((p) => p.id === preset);
  const create = useAction(() => pagingApi.createSource({ serviceId, name: name.trim() || info?.label || preset, preset }), {
    invalidate: [['paging']],
    success: 'Source created',
    onSuccess: (s) => {
      onClose();
      onCreated(s);
    },
  });
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title="Add an inbound source"
      description="Pick the tool that will send alerts. You can adjust the field mapping right after."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} disabled={!serviceId} onClick={() => create.mutate()}>
            Create source
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {presets.map((p) => {
            const Icon = PRESET_ICON[p.id] ?? Webhook;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => setPreset(p.id)}
                aria-pressed={preset === p.id}
                className={clsx(
                  'flex cursor-pointer flex-col gap-1 rounded-lg border p-3 text-left transition-colors',
                  preset === p.id ? 'border-accent-500/60 bg-accent-500/10 ring-1 ring-accent-500/30' : 'border-zinc-800 hover:border-zinc-700 hover:bg-zinc-800/40',
                )}
              >
                <span className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
                  <Icon className="size-4 text-zinc-400" />
                  {p.label}
                </span>
                <span className="line-clamp-2 text-[11px] text-zinc-500">{p.description}</span>
              </button>
            );
          })}
        </div>
        <FormGrid>
          <Field label="Name" htmlFor="src-name">
            <Input id="src-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={info?.label} maxLength={100} />
          </Field>
          <Field label="Service" htmlFor="src-service" required hint="Alerts open here; global routing rules can still move them.">
            <Select id="src-service" options={svc.options} value={serviceId} onChange={(e) => setServiceId(e.target.value)} placeholder="Pick a service" />
          </Field>
        </FormGrid>
        {info && <p className="rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-xs text-zinc-400">{info.setup}</p>}
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ mapping editor

function samplesFor(source: SourceInfo, preset: SourcePresetInfo) {
  return [
    { id: 'preset', label: `${preset.label} example`, body: preset.sample, result: null as string | null },
    ...source.samples.map((s, i) => ({ id: `s${i}`, label: `Received ${formatDateTime(s.at)}`, body: s.body, result: s.result })),
  ];
}

const stringify = (body: unknown) => (typeof body === 'string' ? body : JSON.stringify(body, null, 2));

function parseSample(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function cleanMapping(m: SourceMapping): SourceMapping {
  const out: SourceMapping = { summary: m.summary };
  if (m.details) out.details = m.details;
  if (m.severity) out.severity = m.severity;
  if (m.dedupKey) out.dedupKey = m.dedupKey;
  if (m.action) out.action = m.action;
  if (m.resolveWhen?.path && m.resolveWhen.values.length) out.resolveWhen = m.resolveWhen;
  if (m.ackWhen?.path && m.ackWhen.values.length) out.ackWhen = m.ackWhen;
  const sevMap = Object.fromEntries(Object.entries(m.severityMap ?? {}).filter(([k, v]) => k.trim() && (SEVERITIES as string[]).includes(v)));
  if (Object.keys(sevMap).length) out.severityMap = sevMap as Record<string, Severity>;
  const meta = Object.fromEntries(Object.entries(m.meta ?? {}).filter(([k, v]) => k.trim() && v.trim()));
  if (Object.keys(meta).length) out.meta = meta;
  const email = Object.fromEntries(Object.entries(m.email ?? {}).filter(([, v]) => Boolean(v)));
  if (Object.keys(email).length) out.email = email;
  return out;
}

const ACTION_TONES = { trigger: 'rose', ack: 'amber', resolve: 'emerald' } as const;

function MappingDrawer({ source, preset, canEdit, onClose }: { source: SourceInfo; preset: SourcePresetInfo; canEdit: boolean; onClose: () => void }) {
  const [m, setM] = useState<SourceMapping>(source.mapping);
  const [resetKey, setResetKey] = useState(0);
  const samples = useMemo(() => samplesFor(source, preset), [source, preset]);
  const [sampleId, setSampleId] = useState(samples.length > 1 ? 's0' : 'preset');
  const [text, setText] = useState(() => stringify((samples.find((s) => s.id === sampleId) ?? samples[0]!).body));
  const current = samples.find((s) => s.id === sampleId);
  const isEmail = source.preset === 'email';

  const body = useMemo(() => JSON.stringify({ preset: source.preset, mapping: cleanMapping(m), body: parseSample(text) }), [m, text, source.preset]);
  const debounced = useDebounced(body, 400);
  const preview = useQuery({
    queryKey: ['paging', 'source-preview', debounced],
    queryFn: () => pagingApi.previewSource(JSON.parse(debounced) as Parameters<typeof pagingApi.previewSource>[0]),
    enabled: Boolean(m.summary.trim()),
    retry: false,
    placeholderData: (prev) => prev,
  });

  const save = useAction(() => pagingApi.updateSource(source.id, { mapping: cleanMapping(m) }), { invalidate: [['paging', 'sources']], success: 'Mapping saved', onSuccess: onClose });
  const reset = useAction(() => pagingApi.updateSource(source.id, { mapping: null }), {
    invalidate: [['paging', 'sources']],
    success: `Mapping reset to the ${preset.label} preset`,
    onSuccess: (s) => {
      setM(s.mapping);
      setResetKey((k) => k + 1);
    },
  });

  const set = <K extends keyof SourceMapping>(k: K, v: SourceMapping[K]) => setM((x) => ({ ...x, [k]: v }));

  return (
    <Drawer
      open
      onClose={onClose}
      size="xl"
      title={`Field mapping: ${source.name}`}
      description="Templates read the payload: {{alert.title}}, JSONPath like {{$.items[0].name}}, and fallbacks with {{a || b || 'default'}}."
      footer={
        canEdit ? (
          <>
            {source.custom && (
              <Button variant="ghost" className="mr-auto" icon={<RotateCcw />} loading={reset.isPending} onClick={() => reset.mutate()}>
                Reset to preset
              </Button>
            )}
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" loading={save.isPending} disabled={!m.summary.trim()} onClick={() => save.mutate()}>
              Save mapping
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="grid gap-6 lg:grid-cols-2">
        <div key={resetKey} className="flex flex-col gap-4">
          <Field label="Summary" required htmlFor="map-summary">
            <Input id="map-summary" mono value={m.summary} onChange={(e) => set('summary', e.target.value)} disabled={!canEdit} />
          </Field>
          <Field label="Details" htmlFor="map-details">
            <Textarea id="map-details" mono rows={2} value={m.details ?? ''} onChange={(e) => set('details', e.target.value)} disabled={!canEdit} />
          </Field>
          <FormGrid>
            <Field label="Severity" htmlFor="map-sev" hint="Template or a fixed value; P1/error/sev2 style words are understood.">
              <Input id="map-sev" mono value={m.severity ?? ''} onChange={(e) => set('severity', e.target.value)} disabled={!canEdit} />
            </Field>
            <Field label="Dedup key" htmlFor="map-dedup" hint="Same key = same alert; resolves match on it.">
              <Input id="map-dedup" mono value={m.dedupKey ?? ''} onChange={(e) => set('dedupKey', e.target.value)} disabled={!canEdit} />
            </Field>
          </FormGrid>
          <Field label="Action" htmlFor="map-action" hint="Template producing trigger / ack / resolve (or firing, ok, recovered …). Empty means trigger.">
            <Input id="map-action" mono value={m.action ?? ''} onChange={(e) => set('action', e.target.value)} disabled={!canEdit} />
          </Field>
          <MatchList label="Resolve when" value={m.resolveWhen} onChange={(v) => set('resolveWhen', v)} disabled={!canEdit} placeholder="resolved, ok" />
          <MatchList label="Acknowledge when" value={m.ackWhen} onChange={(v) => set('ackWhen', v)} disabled={!canEdit} placeholder="acknowledged" />
          <Field label="Severity map" hint="Raw value → critical, high, warning or info. Checked before the built-in mapping.">
            <KeyValueEditor value={m.severityMap} onChange={(v) => set('severityMap', v as Record<string, Severity>)} keyPlaceholder="P1" valuePlaceholder="critical" addLabel="Add value" />
          </Field>
          <Field label="Extra fields (meta)" hint="Copied onto the alert; routing rules can match them as meta.<name>.">
            <KeyValueEditor value={m.meta} onChange={(v) => set('meta', v)} keyPlaceholder="team" valuePlaceholder="{{labels.team}}" addLabel="Add field" />
          </Field>
          {isEmail && (
            <section className="flex flex-col gap-3 rounded-lg border border-zinc-800 p-3">
              <Eyebrow>Subject rules (regular expressions)</Eyebrow>
              <Field label="Resolve when the subject matches" htmlFor="map-er">
                <Input id="map-er" mono value={m.email?.resolveSubject ?? ''} onChange={(e) => set('email', { ...m.email, resolveSubject: e.target.value })} disabled={!canEdit} />
              </Field>
              <Field label="Severity from the subject" htmlFor="map-es">
                <Input id="map-es" mono value={m.email?.severitySubject ?? ''} onChange={(e) => set('email', { ...m.email, severitySubject: e.target.value })} disabled={!canEdit} />
              </Field>
              <Field label="Dedup key from the subject" htmlFor="map-ed" hint="Default: the subject without RE:/FW: and status words.">
                <Input id="map-ed" mono value={m.email?.dedupSubject ?? ''} onChange={(e) => set('email', { ...m.email, dedupSubject: e.target.value })} disabled={!canEdit} />
              </Field>
            </section>
          )}
        </div>

        <div className="flex flex-col gap-4">
          <Field label="Test payload" htmlFor="map-sample" hint={current?.result ? `What happened: ${current.result}` : 'Edit freely; nothing is sent.'}>
            <div className="flex flex-col gap-2">
              <Select
                inputSize="sm"
                value={sampleId}
                options={samples.map((s) => ({ value: s.id, label: s.label }))}
                onChange={(e) => {
                  setSampleId(e.target.value);
                  const next = samples.find((s) => s.id === e.target.value);
                  if (next) setText(stringify(next.body));
                }}
                aria-label="Sample"
              />
              <Textarea id="map-sample" mono rows={14} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
            </div>
          </Field>
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/40">
            <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-2 text-xs font-medium text-zinc-200">
              Resulting event {preview.isFetching && <span className="font-normal text-zinc-500">updating…</span>}
            </div>
            <div className="px-3 py-3 text-[13px]">
              {preview.error ? (
                <p className="text-rose-300">{errorMessage(preview.error)}</p>
              ) : !preview.data ? (
                <p className="text-zinc-500">Enter a summary template to preview.</p>
              ) : !preview.data.ok ? (
                <p className="flex items-start gap-2 text-rose-300">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  Rejected: {preview.data.error}
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={ACTION_TONES[preview.data.event.action]}>{preview.data.event.action}</Badge>
                    <SeverityBadge severity={preview.data.event.severity} />
                    <span className="font-medium text-zinc-50">{preview.data.event.summary}</span>
                  </div>
                  {preview.data.event.details && <p className="text-xs whitespace-pre-wrap text-zinc-400">{preview.data.event.details}</p>}
                  <div className="text-xs text-zinc-500">
                    Dedup key <code className="font-mono text-zinc-300">{preview.data.event.dedupKey ?? 'generated per event'}</code>
                  </div>
                  {Object.keys(preview.data.event.meta).length > 0 && <CodeBlock code={JSON.stringify(preview.data.event.meta, null, 2)} label="meta" />}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </Drawer>
  );
}

function MatchList({
  label,
  value,
  onChange,
  disabled,
  placeholder,
}: {
  label: string;
  value: { path: string; values: string[] } | undefined;
  onChange: (v: { path: string; values: string[] } | undefined) => void;
  disabled?: boolean;
  placeholder: string;
}) {
  const v = value ?? { path: '', values: [] };
  return (
    <Field label={label} hint="Payload path and the values that mean it (case-insensitive).">
      <div className="grid gap-2 sm:grid-cols-[1fr_1.3fr]">
        <Input inputSize="sm" mono value={v.path} placeholder="status" disabled={disabled} onChange={(e) => onChange({ ...v, path: e.target.value })} aria-label={`${label} path`} />
        <TagInput value={v.values} onChange={(values) => onChange({ ...v, values })} placeholder={placeholder} />
      </div>
    </Field>
  );
}
