import { useQuery, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { CalendarClock, Ellipsis, KeyRound, Pencil, Plus, RefreshCw, Siren, Trash2, TriangleAlert, Webhook, Zap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { RpaAlertTriggerConfig, RpaBot, RpaBusinessHours, RpaScheduleConfig, RpaTrigger, RpaTriggerType, RpaWebhookConfig } from '@shared/rpa';
import { CodeBlock, CopyField, EmptyState, QueryState } from '../../../components/data';
import { Field, Input, MultiSelect, NumberInput, Select, Toggle } from '../../../components/form';
import { Menu, Modal } from '../../../components/overlay';
import { SEVERITIES, SEVERITY_META } from '../../../components/status';
import { Badge, Button, Card, IconButton } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { confirmDialog } from '../../../lib/confirm';
import { browserTimezone, formatDateTime, relativeTime, timezones, pluralize } from '../../../lib/format';
import { useDebounced, useServices } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { rpaApi, useRpaDatasets, useRpaQueues, useRpaTriggers, type RpaTriggerWithToken } from '../api';
import { InputValuesForm } from '../InputsForm';
import { TRIGGER_TYPE_META } from '../parts';
import { CRON_PRESETS, describeCron, ISO_DAYS } from './cron';

type Editing = { type: RpaTriggerType; trigger: RpaTrigger | null };

/** Schedules, webhooks, alert and work-queue triggers that start the published version. */
export function TriggersTab({ bot }: { bot: RpaBot }) {
  const triggers = useRpaTriggers(bot.id);
  const canEdit = useCan('responder');
  const [editing, setEditing] = useState<Editing | null>(null);
  const [secret, setSecret] = useState<RpaTriggerWithToken | null>(null);
  const add = (type: RpaTriggerType) => setEditing({ type, trigger: null });
  const addMenu = (
    <Menu
      width="w-64"
      trigger={({ toggle }) => (
        <Button variant="primary" size="sm" icon={<Plus className="size-3.5" />} onClick={toggle}>
          Add trigger
        </Button>
      )}
      items={(['schedule', 'webhook', 'alert', 'queue'] as const).map((t) => {
        const Icon = TRIGGER_TYPE_META[t].icon;
        return { label: TRIGGER_TYPE_META[t].label, icon: <Icon />, hint: undefined, onClick: () => add(t) };
      })}
    />
  );
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-sm text-zinc-400">Triggers start the published version. Each run records what started it, and a failed start shows up on the trigger.</p>
        {canEdit && addMenu}
      </div>
      {!bot.publishedVersion && (
        <Notice tone="amber">Publish the bot first. Until then its triggers fire but cannot start a run, and the error shows on the trigger.</Notice>
      )}
      {!bot.enabled && <Notice tone="zinc">The bot is disabled, so no trigger starts it. Turn it on in the header.</Notice>}
      <QueryState query={triggers}>
        {(list) =>
          list.length === 0 ? (
            <Card className="p-2">
              <EmptyState
                icon={<Zap />}
                title="Only manual runs so far"
                description="Run the bot on a schedule, from another system through a webhook, when an alert fires, or for each item added to a work queue."
                action={
                  canEdit ? (
                    <div className="flex flex-wrap justify-center gap-2">
                      {(['schedule', 'webhook', 'alert', 'queue'] as const).map((t) => {
                        const Icon = TRIGGER_TYPE_META[t].icon;
                        return (
                          <Button key={t} size="sm" variant="secondary" icon={<Icon className="size-3.5" />} onClick={() => add(t)}>
                            {TRIGGER_TYPE_META[t].label}
                          </Button>
                        );
                      })}
                    </div>
                  ) : undefined
                }
              />
            </Card>
          ) : (
            <div className="grid gap-3 xl:grid-cols-2">
              {list.map((t) => (
                <TriggerCard key={t.id} bot={bot} trigger={t} canEdit={canEdit} onEdit={() => setEditing({ type: t.type, trigger: t })} onToken={setSecret} />
              ))}
            </div>
          )
        }
      </QueryState>
      {editing && <TriggerEditor bot={bot} editing={editing} onClose={() => setEditing(null)} onToken={setSecret} />}
      {secret && <TokenModal bot={bot} trigger={secret} onClose={() => setSecret(null)} />}
    </div>
  );
}

function Notice({ tone, children }: { tone: 'amber' | 'zinc'; children: ReactNode }) {
  return (
    <div
      className={clsx(
        'flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-[13px]',
        tone === 'amber' ? 'border-amber-500/25 bg-amber-500/5 text-amber-100/90' : 'border-zinc-700/70 bg-zinc-800/30 text-zinc-300',
      )}
    >
      <TriangleAlert className={clsx('mt-0.5 size-3.5 shrink-0', tone === 'amber' ? 'text-amber-300' : 'text-zinc-400')} />
      <span>{children}</span>
    </div>
  );
}

function hoursText(bh: RpaBusinessHours | null | undefined): string | null {
  if (!bh) return null;
  const names = ISO_DAYS.filter((d) => bh.days.includes(d.value)).map((d) => d.label);
  const days = bh.days.join(',') === '1,2,3,4,5' ? 'Mon–Fri' : names.join(', ');
  return `${days}, ${bh.start}–${bh.end}`;
}

function TriggerCard({ bot, trigger: t, canEdit, onEdit, onToken }: { bot: RpaBot; trigger: RpaTrigger; canEdit: boolean; onEdit: () => void; onToken: (t: RpaTriggerWithToken) => void }) {
  const qc = useQueryClient();
  const services = useServices();
  const queues = useRpaQueues();
  const [busy, setBusy] = useState(false);
  const meta = TRIGGER_TYPE_META[t.type];
  const Icon = meta.icon;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['rpa', 'bot', bot.id] });
    void qc.invalidateQueries({ queryKey: ['rpa', 'bots'] });
  };
  const setEnabled = async (enabled: boolean) => {
    setBusy(true);
    try {
      await rpaApi.updateTrigger(t.id, { enabled });
      refresh();
    } catch (err) {
      toast.error('Could not change the trigger', { description: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!(await confirmDialog({ title: 'Delete this trigger?', message: t.type === 'webhook' ? 'Calls to its URL start failing right away.' : 'It stops starting runs right away.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await rpaApi.deleteTrigger(t.id);
      refresh();
      toast.success('Trigger deleted');
    } catch (err) {
      toast.error('Could not delete the trigger', { description: errorMessage(err) });
    }
  };
  const rotate = async () => {
    if (!(await confirmDialog({ title: 'Rotate the webhook token?', message: 'The current URL stops working right away. Update every system that calls it.', confirmLabel: 'Rotate', danger: true }))) return;
    try {
      const r = await rpaApi.rotateTrigger(t.id);
      refresh();
      onToken(r);
    } catch (err) {
      toast.error('Could not rotate the token', { description: errorMessage(err) });
    }
  };

  const c = t.config;
  let title = t.name;
  let body: ReactNode = null;
  if (t.type === 'schedule') {
    const s = c as unknown as RpaScheduleConfig;
    title ||= describeCron(s.cron) ?? 'Schedule';
    body = (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
        <span className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-zinc-300">{s.cron}</span>
        <span>{s.timezone}</span>
        {s.businessHours && <span>Only {hoursText(s.businessHours)}</span>}
        {s.inputs && Object.keys(s.inputs).length > 0 && <span>{Object.keys(s.inputs).length} preset inputs</span>}
      </div>
    );
  } else if (t.type === 'webhook') {
    const w = c as unknown as RpaWebhookConfig;
    const mapped = Object.keys(w.mapping ?? {}).length;
    title ||= 'Webhook';
    body = (
      <div className="flex flex-col gap-1.5 text-xs text-zinc-400">
        <span className="truncate font-mono text-zinc-300">
          /hooks/rpa/{bot.id.slice(0, 8)}…/{t.tokenPrefix ?? 'token'}…
        </span>
        <span>{mapped ? `${pluralize(mapped, 'input')} read from the request body by JSONPath` : 'Inputs come from same-named body fields or query parameters'}</span>
      </div>
    );
  } else if (t.type === 'alert') {
    const a = c as unknown as RpaAlertTriggerConfig;
    const names = a.serviceIds.map((id) => services.data?.find((s) => s.id === id)?.name ?? 'Unknown service');
    title ||= 'When an alert fires';
    body = (
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-zinc-400">
        <Badge tone={SEVERITY_META[a.minSeverity].tone}>{SEVERITY_META[a.minSeverity].label} or worse</Badge>
        <span>{names.length ? names.join(', ') : 'Any service'}</span>
        {a.match && (
          <span>
            · summary contains <span className="text-zinc-200">“{a.match}”</span>
          </span>
        )}
        <span>· {a.cooldownMinutes ? `at most every ${a.cooldownMinutes} min per alert` : 'every matching alert'}</span>
      </div>
    );
  } else {
    const q = queues.data?.find((x) => x.id === (c as { queueId?: string }).queueId);
    title ||= 'Work queue';
    body = (
      <div className="text-xs text-zinc-400">
        One run per new item in{' '}
        {q ? (
          <Link to={`/rpa/queues/${q.id}`} className="text-zinc-200 hover:text-accent-200">
            {q.name}
          </Link>
        ) : (
          'a queue'
        )}
        {q && <> · {q.counts.new} waiting</>}
      </div>
    );
  }

  const items = [
    ...(t.type !== 'queue' ? [{ label: 'Edit', icon: <Pencil />, onClick: onEdit }] : []),
    ...(t.type === 'webhook' ? [{ label: 'Rotate token', icon: <RefreshCw />, onClick: () => void rotate() }] : []),
    'divider' as const,
    { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => void remove() },
  ];

  return (
    <Card className={clsx('flex flex-col gap-3 p-4', !t.enabled && 'opacity-70')}>
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-800/70 text-zinc-300 ring-1 ring-zinc-700/60">
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-zinc-100">{title}</p>
          <p className="text-xs text-zinc-500">{meta.label}</p>
        </div>
        {canEdit && <Toggle checked={t.enabled} onChange={(v) => void setEnabled(v)} disabled={busy} size="sm" />}
        {canEdit && (
          <Menu
            trigger={({ toggle }) => (
              <IconButton label="Trigger actions" onClick={toggle}>
                <Ellipsis />
              </IconButton>
            )}
            items={items}
          />
        )}
      </div>
      {body}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-zinc-800/70 pt-2.5 text-xs text-zinc-500">
        {t.type === 'schedule' && (
          <span>
            Next:{' '}
            {t.enabled && t.nextRunAt ? (
              <span className="text-zinc-300" title={formatDateTime(t.nextRunAt)}>
                {relativeTime(t.nextRunAt)}
              </span>
            ) : (
              'paused'
            )}
          </span>
        )}
        <span>
          Last fired:{' '}
          {t.lastFiredAt ? (
            <span className="text-zinc-300" title={formatDateTime(t.lastFiredAt)}>
              {relativeTime(t.lastFiredAt)}
            </span>
          ) : (
            'never'
          )}
        </span>
        {!t.enabled && <Badge tone="neutral">Off</Badge>}
      </div>
      {t.lastError && (
        <p className="flex items-start gap-2 rounded-md bg-rose-500/5 px-2.5 py-1.5 text-xs text-rose-200 ring-1 ring-rose-500/20">
          <TriangleAlert className="mt-0.5 size-3 shrink-0 text-rose-300" />
          {t.lastError}
        </p>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ editor

function TriggerEditor({ bot, editing, onClose, onToken }: { bot: RpaBot; editing: Editing; onClose: () => void; onToken: (t: RpaTriggerWithToken) => void }) {
  const qc = useQueryClient();
  const { type, trigger } = editing;
  const inputs = (bot.published ?? bot.draft).inputs ?? [];
  const c = (trigger?.config ?? {}) as Record<string, unknown>;
  const datasets = useRpaDatasets();
  const services = useServices();
  const queues = useRpaQueues();
  const zones = timezones();

  const [name, setName] = useState(trigger?.name ?? '');
  // schedule
  const sched = c as Partial<RpaScheduleConfig>;
  const [cron, setCron] = useState(sched.cron ?? '0 9 * * 1-5');
  const [timezone, setTimezone] = useState(sched.timezone ?? browserTimezone());
  const [hoursOn, setHoursOn] = useState(Boolean(sched.businessHours));
  const [hours, setHours] = useState<RpaBusinessHours>(sched.businessHours ?? { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' });
  const [presets, setPresets] = useState<Record<string, unknown>>((sched.inputs as Record<string, unknown>) ?? {});
  // webhook and alert input mapping
  const [mapping, setMapping] = useState<Record<string, string>>(
    type === 'webhook' ? ((c as RpaWebhookConfig).mapping ?? {}) : type === 'alert' ? ((c as Partial<RpaAlertTriggerConfig>).inputs ?? {}) : {},
  );
  // alert
  const al = c as Partial<RpaAlertTriggerConfig>;
  const [serviceIds, setServiceIds] = useState<string[]>(al.serviceIds ?? []);
  const [minSeverity, setMinSeverity] = useState<RpaAlertTriggerConfig['minSeverity']>(al.minSeverity ?? 'high');
  const [match, setMatch] = useState(al.match ?? '');
  const [cooldown, setCooldown] = useState<number | null>(al.cooldownMinutes ?? 30);
  // queue
  const [queueId, setQueueId] = useState(String((c as { queueId?: string }).queueId ?? ''));
  const [busy, setBusy] = useState(false);

  const scheduleCfg = { cron, timezone, businessHours: hoursOn ? hours : null };
  // A string, so an unchanged schedule never restarts the debounce timer.
  const debounced = useDebounced(JSON.stringify(scheduleCfg), 350);
  const preview = useQuery({
    queryKey: ['rpa', 'schedule-preview', debounced],
    queryFn: () => rpaApi.previewSchedule({ ...(JSON.parse(debounced) as typeof scheduleCfg), count: 5 }),
    enabled: type === 'schedule' && Boolean(cron.trim()),
    placeholderData: (prev) => prev,
  });

  const config = (): Record<string, unknown> => {
    switch (type) {
      case 'schedule':
        return { ...scheduleCfg, inputs: Object.fromEntries(Object.entries(presets).filter(([, v]) => v !== '' && v !== null && v !== undefined)) };
      case 'webhook':
        return { mapping };
      case 'alert':
        return { serviceIds, minSeverity, match, cooldownMinutes: cooldown ?? 0, inputs: mapping };
      case 'queue':
        return { queueId };
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      if (trigger) {
        await rpaApi.updateTrigger(trigger.id, { name: name.trim(), ...(type !== 'queue' ? { config: config() } : {}) });
        toast.success('Trigger saved');
      } else {
        const created = await rpaApi.createTrigger(bot.id, { type, name: name.trim() || undefined, enabled: true, config: config() });
        if (created.token) onToken(created);
        else toast.success(`${TRIGGER_TYPE_META[type].label} added`);
      }
      void qc.invalidateQueries({ queryKey: ['rpa', 'bot', bot.id] });
      void qc.invalidateQueries({ queryKey: ['rpa', 'bots'] });
      void qc.invalidateQueries({ queryKey: ['rpa', 'queues'] });
      onClose();
    } catch (err) {
      toast.error('Could not save the trigger', { description: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const meta = TRIGGER_TYPE_META[type];
  const Icon = meta.icon;
  const described = describeCron(cron);
  return (
    <Modal
      open
      onClose={onClose}
      title={trigger ? `Edit ${meta.label.toLowerCase()}` : `Add ${meta.label.toLowerCase()}`}
      description={meta.description}
      icon={<Icon />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={(type === 'schedule' && preview.data?.ok === false) || (type === 'queue' && !queueId)}
            onClick={() => void save()}
          >
            {trigger ? 'Save trigger' : 'Add trigger'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <Field label="Name" hint="Optional. Shown in run history as what started the run.">
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder={type === 'schedule' ? (described ?? 'Nightly') : meta.label} />
        </Field>

        {type === 'schedule' && (
          <>
            <div className="flex flex-col gap-2">
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                <Field label="Cron expression" required hint={described ?? 'minute hour day month weekday'}>
                  <Input value={cron} onChange={(e) => setCron(e.target.value)} mono spellCheck={false} />
                </Field>
                <Field label="Timezone">
                  <Select value={timezone} onChange={(e) => setTimezone(e.target.value)} options={zones.map((z) => ({ value: z, label: z }))} />
                </Field>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {CRON_PRESETS.map((p) => (
                  <button
                    key={p.cron}
                    type="button"
                    onClick={() => setCron(p.cron)}
                    className={clsx(
                      'cursor-pointer rounded-md px-2 py-1 text-xs ring-1 transition-colors',
                      cron === p.cron ? 'bg-accent-500/15 text-accent-200 ring-accent-500/40' : 'text-zinc-400 ring-zinc-700/70 hover:bg-zinc-800 hover:text-zinc-200',
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 p-3.5">
              <Toggle checked={hoursOn} onChange={setHoursOn} label="Only within business hours" description="Fire times outside these hours are skipped, in the schedule's timezone." />
              {hoursOn && (
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex gap-1">
                    {ISO_DAYS.map((d) => {
                      const on = hours.days.includes(d.value);
                      return (
                        <button
                          key={d.value}
                          type="button"
                          aria-pressed={on}
                          onClick={() => setHours({ ...hours, days: on ? hours.days.filter((x) => x !== d.value) : [...hours.days, d.value].sort() })}
                          className={clsx(
                            'w-10 cursor-pointer rounded-md py-1 text-xs ring-1 transition-colors',
                            on ? 'bg-accent-500/15 text-accent-200 ring-accent-500/40' : 'text-zinc-500 ring-zinc-700/70 hover:text-zinc-300',
                          )}
                        >
                          {d.label}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex items-center gap-2 text-xs text-zinc-400">
                    <Input type="time" inputSize="sm" value={hours.start} onChange={(e) => setHours({ ...hours, start: e.target.value })} className="w-28" aria-label="Start" />
                    to
                    <Input type="time" inputSize="sm" value={hours.end} onChange={(e) => setHours({ ...hours, end: e.target.value })} className="w-28" aria-label="End" />
                  </div>
                </div>
              )}
            </div>
            <div className="rounded-lg bg-zinc-950/50 p-3 ring-1 ring-zinc-800">
              <p className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-zinc-400">
                <CalendarClock className="size-3.5" />
                Next runs
              </p>
              {preview.data?.ok === false ? (
                <p className="text-xs text-rose-300">{preview.data.error}</p>
              ) : preview.data?.times.length ? (
                <ul className="grid gap-x-6 gap-y-0.5 text-xs text-zinc-300 sm:grid-cols-2">
                  {preview.data.times.map((t) => (
                    <li key={t} className="tabular">
                      {new Date(t).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: timezone })}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-zinc-500">{preview.isFetching ? 'Working out the next times…' : 'Enter a cron expression.'}</p>
              )}
            </div>
            {inputs.length > 0 && (
              <div className="flex flex-col gap-2">
                <p className="text-xs font-medium text-zinc-300">Inputs for scheduled runs</p>
                <InputValuesForm inputs={inputs} values={presets} onChange={setPresets} datasets={datasets.data ?? []} vaultNames={bot.vaultEntries} />
              </div>
            )}
          </>
        )}

        {type === 'webhook' && (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-zinc-400">
              Each input takes the body field (or query parameter) with the same name. To read it from somewhere else, give a JSONPath such as{' '}
              <code className="text-zinc-300">$.order.id</code>.
            </p>
            {inputs.length === 0 ? (
              <p className="text-sm text-zinc-500">The bot has no inputs, so the request body is ignored.</p>
            ) : (
              inputs.map((i) => (
                <div key={i.name} className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] items-center gap-3">
                  <span className="truncate font-mono text-xs text-zinc-300">{i.name}</span>
                  <Input inputSize="sm" mono value={mapping[i.name] ?? ''} onChange={(e) => setMapping({ ...mapping, [i.name]: e.target.value })} placeholder={`$.${i.name}`} />
                </div>
              ))
            )}
          </div>
        )}

        {type === 'alert' && (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Services" hint="Leave empty for every service.">
                <MultiSelect
                  value={serviceIds}
                  onChange={setServiceIds}
                  placeholder="Any service"
                  options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
                />
              </Field>
              <Field label="Minimum severity">
                <Select value={minSeverity} onChange={(e) => setMinSeverity(e.target.value as RpaAlertTriggerConfig['minSeverity'])} options={SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))} />
              </Field>
              <Field label="Summary contains" hint="Optional, case-insensitive.">
                <Input value={match} onChange={(e) => setMatch(e.target.value)} maxLength={200} placeholder="disk full" />
              </Field>
              <Field label="Cool-down" hint="Per alert dedup key; 0 runs for every alert.">
                <NumberInput value={cooldown} onChange={setCooldown} min={0} max={10080} suffix="min" />
              </Field>
            </div>
            {inputs.length > 0 && (
              <div className="flex flex-col gap-2">
                <p className="text-xs text-zinc-400">
                  Fill inputs from the alert with templates such as <code className="text-zinc-300">{'{{alert.summary}}'}</code>,{' '}
                  <code className="text-zinc-300">{'{{alert.service}}'}</code> or <code className="text-zinc-300">{'{{alert.url}}'}</code>.
                </p>
                {inputs.map((i) => (
                  <div key={i.name} className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] items-center gap-3">
                    <span className="truncate font-mono text-xs text-zinc-300">{i.name}</span>
                    <Input inputSize="sm" mono value={mapping[i.name] ?? ''} onChange={(e) => setMapping({ ...mapping, [i.name]: e.target.value })} placeholder="Leave empty for the default" />
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {type === 'queue' && (
          <Field label="Work queue" required hint="A queue is worked by one bot. Choosing a queue another bot works moves it to this bot.">
            <Select
              value={queueId}
              onChange={(e) => setQueueId(e.target.value)}
              placeholder="Choose a queue"
              options={(queues.data ?? []).map((q) => ({ value: q.id, label: q.botId && q.botId !== bot.id ? `${q.name} (worked by ${q.botName})` : q.name }))}
            />
          </Field>
        )}
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ webhook secret

function TokenModal({ bot, trigger, onClose }: { bot: RpaBot; trigger: RpaTriggerWithToken; onClose: () => void }) {
  const origin = window.location.origin;
  const url = trigger.url ?? `${origin}/hooks/rpa/${bot.id}/${trigger.token}`;
  const inputs = (bot.published ?? bot.draft).inputs ?? [];
  const sample = Object.fromEntries(inputs.slice(0, 4).map((i) => [i.name, i.type === 'number' ? 1 : i.type === 'boolean' ? true : `example ${i.name}`]));
  const curl = [`curl -X POST "${origin}/hooks/rpa/${bot.id}?wait=60" \\`, `  -H "Authorization: Bearer ${trigger.token}" \\`, `  -H "Content-Type: application/json" \\`, `  -d '${JSON.stringify(sample)}'`].join('\n');
  return (
    <Modal
      open
      onClose={onClose}
      title="Webhook URL"
      description="Copy it now: the token is shown only once. Rotate the token if it leaks."
      icon={<Webhook />}
      size="lg"
      dismissable={false}
      footer={
        <Button variant="primary" onClick={onClose}>
          I have saved it
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="URL with the token">
          <CopyField value={url} />
        </Field>
        <Field label="Or send the token in a header">
          <CodeBlock code={curl} wrap />
        </Field>
        <ul className="flex flex-col gap-1 text-xs text-zinc-400">
          <li className="flex gap-2">
            <KeyRound className="mt-0.5 size-3 shrink-0 text-zinc-500" />
            The response holds the run id and URL. With <code className="text-zinc-300">?wait=60</code> it waits up to 60 seconds and includes the outputs.
          </li>
          <li className="flex gap-2">
            <Siren className="mt-0.5 size-3 shrink-0 text-zinc-500" />
            Failed runs page like any other run of this bot.
          </li>
        </ul>
      </div>
    </Modal>
  );
}
