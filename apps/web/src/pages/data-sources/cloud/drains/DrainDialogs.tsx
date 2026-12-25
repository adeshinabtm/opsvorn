import { useQuery } from '@tanstack/react-query';
import { DRAIN_SECRET_FIELDS, type Drain, type DrainConfig, type DrainCreateInput, type DrainUpdateInput, type DrainWithToken } from '@shared/drains';
import { clsx } from 'clsx';
import { Activity, KeyRound, RotateCcw, Settings2, SquareTerminal, Trash2, Undo2 } from 'lucide-react';
import { useState } from 'react';
import { CopyField, DescriptionList, EmptyState, RelativeTime, Table, TD, TH, THead, TR, Tabs } from '../../../../components/data';
import { Field, FormGrid, Input, KeyValueEditor, Toggle } from '../../../../components/form';
import { Drawer, Modal } from '../../../../components/overlay';
import { Badge, Button } from '../../../../components/ui';
import { useCan } from '../../../../lib/auth';
import { confirmDialog } from '../../../../lib/confirm';
import { formatBytes, formatDateTime, formatNumber, pluralize } from '../../../../lib/format';
import { useAction } from '../../../../lib/hooks';
import { drainApi } from './api';
import { Callout, DrainStatusBadge } from './parts';
import type { DrainPlatformSpec } from './spec';

// ---------------------------------------------------------------- draft

interface Draft {
  name: string;
  enabled: boolean;
  service: string;
  env: string;
  derivedMetrics: boolean;
  tags: Record<string, string>;
  /** New secret values; empty means unchanged. */
  secrets: Record<string, string>;
  /** Saved secrets to remove. */
  remove: string[];
}

const LIMITS = { name: 100, service: 100, env: 100, tags: 20, tagKey: 100, tagValue: 200, secret: 500 };

function draftOf(d: Drain | null): Draft {
  return {
    name: d?.name ?? '',
    enabled: d?.enabled ?? true,
    service: d?.config.service ?? '',
    env: d?.config.env ?? '',
    derivedMetrics: d?.config.derivedMetrics ?? true,
    tags: { ...(d?.config.tags ?? {}) },
    secrets: {},
    remove: [],
  };
}

type DraftErrors = Partial<Record<'name' | 'service' | 'env' | 'tags' | 'secrets', string>>;

function validate(d: Draft): DraftErrors {
  const e: DraftErrors = {};
  if (!d.name.trim()) e.name = 'Name is required';
  else if (d.name.trim().length > LIMITS.name) e.name = `At most ${LIMITS.name} characters`;
  if (d.service.trim().length > LIMITS.service) e.service = `At most ${LIMITS.service} characters`;
  if (d.env.trim().length > LIMITS.env) e.env = `At most ${LIMITS.env} characters`;
  const tags = Object.entries(d.tags);
  if (tags.length > LIMITS.tags) e.tags = `At most ${LIMITS.tags} tags`;
  else if (tags.some(([k]) => !k.trim() || k.trim().length > LIMITS.tagKey)) e.tags = `Tag names need 1–${LIMITS.tagKey} characters`;
  else if (tags.some(([, v]) => v.length > LIMITS.tagValue)) e.tags = `Tag values are limited to ${LIMITS.tagValue} characters`;
  if (Object.values(d.secrets).some((v) => v.trim().length > LIMITS.secret)) e.secrets = `Secrets are limited to ${LIMITS.secret} characters`;
  return e;
}

function configOf(d: Draft): DrainConfig {
  return {
    service: d.service.trim() || null,
    env: d.env.trim() || null,
    derivedMetrics: d.derivedMetrics,
    tags: Object.fromEntries(Object.entries(d.tags).map(([k, v]) => [k.trim(), v])),
  };
}

function secretsPatch(d: Draft): Record<string, string | null> | undefined {
  const out: Record<string, string | null> = {};
  for (const k of d.remove) out[k] = null;
  for (const [k, v] of Object.entries(d.secrets)) if (v.trim()) out[k] = v.trim();
  return Object.keys(out).length ? out : undefined;
}

function isDirty(d: Draft, drain: Drain): boolean {
  const a = draftOf(drain);
  return (
    d.name.trim() !== a.name ||
    d.enabled !== a.enabled ||
    d.service.trim() !== a.service ||
    d.env.trim() !== a.env ||
    d.derivedMetrics !== a.derivedMetrics ||
    JSON.stringify(configOf(d).tags) !== JSON.stringify(a.tags) ||
    secretsPatch(d) !== undefined
  );
}

// ---------------------------------------------------------------- form

function DrainForm({
  spec,
  drain,
  draft,
  set,
  errors,
  onSubmit,
}: {
  spec: DrainPlatformSpec;
  drain: Drain | null;
  draft: Draft;
  set: (patch: Partial<Draft>) => void;
  errors: DraftErrors;
  onSubmit: () => void;
}) {
  const id = drain?.id ?? 'new';
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <FormGrid>
        <Field label="Name" required htmlFor={`drain-name-${id}`} error={errors.name} hint="Shown in Opsvorn only.">
          <Input id={`drain-name-${id}`} value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder={spec.namePlaceholder} maxLength={LIMITS.name} autoFocus={!drain} />
        </Field>
        {drain ? (
          <Field label="Status" hint="Paused drains acknowledge deliveries but discard the data.">
            <div className="flex h-8 items-center">
              <Toggle checked={draft.enabled} onChange={(v) => set({ enabled: v })} label={draft.enabled ? 'Accepting deliveries' : 'Paused'} />
            </div>
          </Field>
        ) : (
          <Field label="Environment" htmlFor={`drain-env-${id}`} error={errors.env} hint={spec.envHint}>
            <Input id={`drain-env-${id}`} value={draft.env} onChange={(e) => set({ env: e.target.value })} placeholder="production" maxLength={LIMITS.env} />
          </Field>
        )}
      </FormGrid>
      <FormGrid>
        <Field label="Service" htmlFor={`drain-service-${id}`} error={errors.service} hint={spec.serviceHint}>
          <Input id={`drain-service-${id}`} value={draft.service} onChange={(e) => set({ service: e.target.value })} placeholder={spec.servicePlaceholder} maxLength={LIMITS.service} />
        </Field>
        {drain ? (
          <Field label="Environment" htmlFor={`drain-env-${id}`} error={errors.env} hint={spec.envHint}>
            <Input id={`drain-env-${id}`} value={draft.env} onChange={(e) => set({ env: e.target.value })} placeholder="production" maxLength={LIMITS.env} />
          </Field>
        ) : (
          <Field label="Request metrics" hint="Counts, latency, errors and cache results computed from request logs.">
            <div className="flex h-8 items-center">
              <Toggle checked={draft.derivedMetrics} onChange={(v) => set({ derivedMetrics: v })} label={draft.derivedMetrics ? 'Derive metrics' : 'Logs only'} />
            </div>
          </Field>
        )}
      </FormGrid>
      {drain && (
        <Field label="Request metrics" hint="Counts, latency, errors and cache results computed from request logs. Turn off to keep logs only.">
          <Toggle checked={draft.derivedMetrics} onChange={(v) => set({ derivedMetrics: v })} label={draft.derivedMetrics ? 'Derive metrics from request logs' : 'Logs only'} />
        </Field>
      )}
      <Field label="Tags" error={errors.tags} hint="Added to every log, metric and change event from this drain.">
        <KeyValueEditor value={draft.tags} onChange={(tags) => set({ tags })} keyPlaceholder="team" valuePlaceholder="payments" addLabel="Add tag" />
      </Field>
      <SecretsEditor spec={spec} drain={drain} draft={draft} set={set} error={errors.secrets} />
      <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
    </form>
  );
}

function SecretsEditor({
  spec,
  drain,
  draft,
  set,
  error,
}: {
  spec: DrainPlatformSpec;
  drain: Drain | null;
  draft: Draft;
  set: (patch: Partial<Draft>) => void;
  error?: string;
}) {
  const fields = DRAIN_SECRET_FIELDS[spec.platform];
  return (
    <fieldset className="flex flex-col gap-3 rounded-lg border border-zinc-800 p-3">
      <legend className="flex items-center gap-1.5 px-1 text-xs font-medium text-zinc-300">
        <KeyRound className="size-3.5 text-zinc-500" />
        Verification <span className="font-normal text-zinc-500">(optional)</span>
      </legend>
      <p className="-mt-1 text-xs leading-relaxed text-zinc-500">
        The URL token already authenticates deliveries. Add the platform&apos;s signing secret to also verify every payload. Secrets are stored encrypted and never shown again.
      </p>
      {fields.map((f) => {
        const saved = drain?.secretFields.includes(f.key) ?? false;
        const removing = draft.remove.includes(f.key);
        const inputId = `drain-secret-${drain?.id ?? 'new'}-${f.key}`;
        return (
          <Field
            key={f.key}
            label={f.label}
            htmlFor={inputId}
            hint={f.help}
            aside={
              saved ? (
                removing ? (
                  <button type="button" className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200" onClick={() => set({ remove: draft.remove.filter((k) => k !== f.key) })}>
                    <Undo2 className="size-3" />
                    Keep
                  </button>
                ) : (
                  <span className="flex items-center gap-2">
                    <Badge tone="emerald">Set</Badge>
                    <button
                      type="button"
                      className="text-[11px] text-zinc-500 hover:text-rose-300"
                      onClick={() => set({ remove: [...draft.remove, f.key], secrets: { ...draft.secrets, [f.key]: '' } })}
                    >
                      Remove
                    </button>
                  </span>
                )
              ) : undefined
            }
          >
            <Input
              id={inputId}
              type="password"
              mono
              autoComplete="new-password"
              spellCheck={false}
              disabled={removing}
              value={draft.secrets[f.key] ?? ''}
              onChange={(e) => set({ secrets: { ...draft.secrets, [f.key]: e.target.value } })}
              placeholder={removing ? 'Will be removed on save' : saved ? 'Saved — enter a new value to replace it' : 'Not set'}
              maxLength={LIMITS.secret}
            />
          </Field>
        );
      })}
      {error && <p className="text-xs text-rose-400">{error}</p>}
    </fieldset>
  );
}

// ---------------------------------------------------------------- create

export function CreateDrainModal({ spec, onClose, onCreated }: { spec: DrainPlatformSpec; onClose: () => void; onCreated: (r: DrainWithToken) => void }) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(null));
  const [showErrors, setShowErrors] = useState(false);
  const errors = validate(draft);
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const create = useAction(
    () => {
      const input: DrainCreateInput = { platform: spec.platform, name: draft.name.trim(), config: configOf(draft), secrets: secretsPatch(draft) };
      return drainApi.create(input);
    },
    { invalidate: [['drains', spec.platform]], onSuccess: onCreated },
  );
  const submit = () => {
    setShowErrors(true);
    if (!Object.keys(errors).length) create.mutate();
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={`Connect ${spec.label}`}
      description={spec.createDescription}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} onClick={submit}>
            Create drain URL
          </Button>
        </>
      }
    >
      <DrainForm spec={spec} drain={null} draft={draft} set={set} errors={showErrors ? errors : {}} onSubmit={submit} />
    </Modal>
  );
}

// ---------------------------------------------------------------- reveal

/** Shows a new drain URL once, with the platform's setup steps, and waits for the first delivery. */
export function RevealModal({ spec, result, rotated, onClose }: { spec: DrainPlatformSpec; result: DrainWithToken; rotated: boolean; onClose: () => void }) {
  const live = useQuery({
    queryKey: ['drain', result.drain.id],
    queryFn: () => drainApi.get(result.drain.id),
    refetchInterval: (q) => (q.state.data?.lastReceivedAt && q.state.data.lastReceivedAt !== result.drain.lastReceivedAt ? false : 3_000),
  });
  const drain = live.data ?? result.drain;
  const received = drain.lastReceivedAt && drain.lastReceivedAt !== result.drain.lastReceivedAt;
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={rotated ? `New URL for ${drain.name}` : `${drain.name} is ready`}
      description={
        rotated
          ? 'The previous URL stopped working. Update it everywhere it is configured.'
          : `Copy the drain URL now and add it to ${spec.label}. It contains a secret token and is not shown again.`
      }
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <div className="text-xs font-medium text-zinc-300">Drain URL</div>
          <CopyField value={result.url} />
          <p className="text-[11px] leading-relaxed text-zinc-500">
            Anyone with this URL can send data as this drain. If it leaks, rotate it from the drain&apos;s menu.
          </p>
        </div>
        <spec.Connect drain={drain} url={result.url} />
        {received ? (
          <Callout tone="success">
            First delivery received <RelativeTime value={drain.lastReceivedAt} /> — {pluralize(drain.stats.logs, 'log')}, {formatNumber(drain.stats.metrics)} metric points.
          </Callout>
        ) : drain.status === 'error' && drain.lastError ? (
          <Callout tone="error">Last delivery was refused: {drain.lastError}</Callout>
        ) : (
          <Callout>
            <span className="inline-flex items-center gap-2">
              <span className="relative flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-sky-400 opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-sky-400" />
              </span>
              Waiting for the first delivery… You can close this window; the drain list shows when data arrives.
            </span>
          </Callout>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- drawer

type DrawerTab = 'activity' | 'settings' | 'setup';

export function DrainDrawer({
  spec,
  drain,
  onClose,
  onRotated,
}: {
  spec: DrainPlatformSpec;
  drain: Drain;
  onClose: () => void;
  onRotated: (r: DrainWithToken) => void;
}) {
  const isAdmin = useCan('admin');
  const [tab, setTab] = useState<DrawerTab>(drain.status === 'pending' ? 'setup' : 'activity');
  const [draft, setDraft] = useState<Draft>(() => draftOf(drain));
  const [showErrors, setShowErrors] = useState(false);
  const errors = validate(draft);
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const dirty = isDirty(draft, drain);
  const save = useAction(
    () => {
      const input: DrainUpdateInput = { name: draft.name.trim(), enabled: draft.enabled, config: configOf(draft), secrets: secretsPatch(draft) };
      return drainApi.update(drain.id, input);
    },
    { invalidate: [['drains', spec.platform]], success: (d) => `${d.name} saved`, onSuccess: onClose },
  );
  const remove = useDeleteDrain(spec, onClose);
  const rotate = useRotateDrain(spec, onRotated);
  const submit = () => {
    setShowErrors(true);
    if (!Object.keys(errors).length) save.mutate();
    else setTab('settings');
  };

  const footer = isAdmin ? (
    <>
      <Button variant="ghost" className="mr-auto text-rose-300 hover:text-rose-200" icon={<Trash2 />} onClick={() => void remove(drain)}>
        Delete
      </Button>
      <Button icon={<RotateCcw />} loading={rotate.isPending} onClick={() => void rotate.run(drain)}>
        Rotate URL
      </Button>
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="primary" loading={save.isPending} disabled={!dirty} onClick={submit}>
        Save changes
      </Button>
    </>
  ) : (
    <Button variant="primary" onClick={onClose}>
      Close
    </Button>
  );

  return (
    <Drawer open onClose={onClose} size="lg" title={drain.name} description={<span className="font-mono">{drain.urlHint}</span>} footer={footer}>
      <div className="flex flex-col gap-4">
        <Tabs<DrawerTab>
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'activity', label: 'Activity', icon: <Activity /> },
            { value: 'settings', label: 'Settings', icon: <Settings2 /> },
            { value: 'setup', label: 'Setup', icon: <SquareTerminal /> },
          ]}
        />
        {tab === 'activity' && <DrainActivity drain={drain} />}
        {tab === 'settings' &&
          (isAdmin ? (
            <DrainForm spec={spec} drain={drain} draft={draft} set={set} errors={showErrors ? errors : {}} onSubmit={submit} />
          ) : (
            <DrainSettingsView spec={spec} drain={drain} />
          ))}
        {tab === 'setup' && <spec.Connect drain={drain} url={null} />}
      </div>
    </Drawer>
  );
}

function DrainSettingsView({ spec, drain }: { spec: DrainPlatformSpec; drain: Drain }) {
  const tags = Object.entries(drain.config.tags);
  const secretLabels = DRAIN_SECRET_FIELDS[spec.platform].filter((f) => drain.secretFields.includes(f.key)).map((f) => f.label);
  return (
    <DescriptionList
      items={[
        ['Status', drain.enabled ? 'Accepting deliveries' : 'Paused'],
        ['Service', drain.config.service ?? <span className="text-zinc-500">From the platform</span>],
        ['Environment', drain.config.env ?? <span className="text-zinc-500">From the platform</span>],
        ['Request metrics', drain.config.derivedMetrics ? 'Derived from request logs' : 'Off'],
        [
          'Tags',
          tags.length ? (
            <span className="flex flex-wrap gap-1">
              {tags.map(([k, v]) => (
                <Badge key={k} className="font-mono">
                  {k}:{v}
                </Badge>
              ))}
            </span>
          ) : (
            '—'
          ),
        ],
        ['Verification', secretLabels.length ? secretLabels.join(', ') : 'URL token only'],
      ]}
    />
  );
}

function DrainActivity({ drain }: { drain: Drain }) {
  const s = drain.stats;
  return (
    <div className="flex flex-col gap-4">
      {drain.lastError && (
        <Callout tone={drain.status === 'error' ? 'error' : 'warn'}>
          <span className="font-medium">{drain.status === 'error' ? 'Last delivery was refused' : 'Recent delivery problem'}:</span> {drain.lastError}
        </Callout>
      )}
      {!drain.enabled && <Callout tone="warn">This drain is paused: deliveries are acknowledged but discarded until you resume it under Settings.</Callout>}
      <DescriptionList
        items={[
          ['Status', <DrainStatusBadge key="s" drain={drain} />],
          ['Last delivery', <RelativeTime key="l" value={drain.lastReceivedAt} fallback="Never" />],
          ['Deliveries', `${formatNumber(s.deliveries)}${s.failures ? ` · ${formatNumber(s.failures)} refused` : ''}`],
          ['Received', `${pluralize(s.logs, 'log')} · ${formatNumber(s.metrics)} metric points · ${pluralize(s.changes, 'change event')}`],
          ['Rejected records', formatNumber(s.rejected)],
          ['Volume', formatBytes(s.bytes)],
          ['Created', formatDateTime(drain.createdAt)],
        ]}
      />
      <div className="flex flex-col gap-2">
        <h4 className="text-xs font-medium text-zinc-300">Recent deliveries</h4>
        {s.recent.length ? (
          <div className="rounded-lg border border-zinc-800">
            <Table>
              <THead>
                <TH>Time</TH>
                <TH>Endpoint</TH>
                <TH>Status</TH>
                <TH className="text-right">Records</TH>
                <TH className="text-right">Size</TH>
              </THead>
              <tbody>
                {s.recent.map((e, i) => (
                  <TR key={`${e.at}-${i}`}>
                    <TD className="text-xs text-zinc-400">
                      <RelativeTime value={e.at} />
                    </TD>
                    <TD className="font-mono text-[11px] text-zinc-400">{e.kind}</TD>
                    <TD className="max-w-64">
                      <div className="flex items-center gap-2">
                        <Badge tone={e.status < 300 ? 'emerald' : e.status < 500 ? 'amber' : 'rose'}>{e.status}</Badge>
                        {e.error && (
                          <span className="truncate text-[11px] text-rose-300" title={e.error}>
                            {e.error}
                          </span>
                        )}
                      </div>
                    </TD>
                    <TD className="tabular text-right text-xs text-zinc-300">
                      <span title={`${pluralize(e.logs, 'log')} · ${e.metrics} metric points · ${pluralize(e.changes, 'change')}${e.rejected ? ` · ${e.rejected} rejected` : ''}`}>
                        {formatNumber(e.logs + e.metrics + e.changes)}
                      </span>
                      {e.rejected > 0 && <span className="ml-1 text-amber-300">({formatNumber(e.rejected)} rejected)</span>}
                    </TD>
                    <TD className="tabular text-right text-xs text-zinc-400">{formatBytes(e.bytes)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        ) : (
          <div className={clsx('rounded-lg border border-zinc-800')}>
            <EmptyState compact title="No deliveries yet" description="Deliveries appear here as soon as the platform sends its first batch." />
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- actions

export function useDeleteDrain(spec: DrainPlatformSpec, onDeleted?: () => void) {
  const del = useAction((d: Drain) => drainApi.remove(d.id), {
    invalidate: [['drains', spec.platform]],
    success: (_r, d) => `${d.name} deleted`,
    onSuccess: () => onDeleted?.(),
  });
  return async (d: Drain) => {
    if (
      await confirmDialog({
        title: `Delete ${d.name}?`,
        message: `Its URL stops working immediately and ${spec.label} deliveries to it fail. Data already received is kept until it ages out of retention.`,
        confirmLabel: 'Delete drain',
        danger: true,
      })
    )
      del.mutate(d);
  };
}

export function useRotateDrain(spec: DrainPlatformSpec, onRotated: (r: DrainWithToken) => void) {
  const rotate = useAction((d: Drain) => drainApi.rotate(d.id), {
    invalidate: [['drains', spec.platform]],
    onSuccess: onRotated,
  });
  return {
    isPending: rotate.isPending,
    run: async (d: Drain) => {
      if (
        await confirmDialog({
          title: `Rotate the URL of ${d.name}?`,
          message: `The current URL stops working immediately. Deliveries fail until you update the drain in ${spec.label} with the new URL.`,
          confirmLabel: 'Rotate URL',
          danger: true,
        })
      )
        rotate.mutate(d);
    },
  };
}

// ---------------------------------------------------------------- inline secret

/** Saves one secret from inside the setup steps, where the platform shows it. */
export function SecretSaver({ drain, field }: { drain: Drain; field: string }) {
  const isAdmin = useCan('admin');
  const def = DRAIN_SECRET_FIELDS[drain.platform].find((f) => f.key === field);
  const saved = drain.secretFields.includes(field);
  const [value, setValue] = useState('');
  const save = useAction(() => drainApi.update(drain.id, { secrets: { [field]: value.trim() } }), {
    invalidate: [['drains', drain.platform], ['drain', drain.id]],
    success: `${def?.label ?? 'Secret'} saved`,
    onSuccess: () => setValue(''),
  });
  if (!def) return null;
  if (!isAdmin) {
    return <p className="text-[11px] text-zinc-500">{saved ? `${def.label}: set.` : `An admin can add the ${def.label.toLowerCase()} in the drain's settings.`}</p>;
  }
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) save.mutate();
      }}
    >
      <Input
        type="password"
        mono
        inputSize="sm"
        className="min-w-0 flex-1"
        aria-label={def.label}
        autoComplete="new-password"
        spellCheck={false}
        maxLength={LIMITS.secret}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={saved ? `${def.label} saved; paste a new one to replace it` : `Paste the ${def.label.toLowerCase()}`}
      />
      {saved && <Badge tone="emerald">Set</Badge>}
      <Button size="sm" type="submit" disabled={!value.trim()} loading={save.isPending}>
        Save
      </Button>
    </form>
  );
}
