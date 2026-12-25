import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ExternalLink, RotateCcw, Save, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { sameJson, withDefaultSettings, type RpaBot, type RpaBotSettings, type RpaPriority, type RpaSla } from '@shared/rpa';
import { Field, FormGrid, FormSection, Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle, useTagDraft } from '../../../components/form';
import { SEVERITIES, SEVERITY_META } from '../../../components/status';
import { Button, Card } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { browserTimezone, timezones } from '../../../lib/format';
import { useChannels, useLocations, useServices } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { rpaApi } from '../api';
import { ISO_DAYS } from './cron';

interface Form {
  name: string;
  description: string;
  ownerTeam: string;
  serviceId: string | null;
  tags: string[];
  settings: RpaBotSettings;
}

const fromBot = (bot: RpaBot): Form => ({
  name: bot.name,
  description: bot.description,
  ownerTeam: bot.ownerTeam,
  serviceId: bot.serviceId,
  tags: bot.tags,
  settings: withDefaultSettings(bot.settings),
});

/** Who owns the bot, how it runs, who gets paged and what it must achieve. */
export function SettingsTab({ bot }: { bot: RpaBot }) {
  const typing = useTagDraft();
  const qc = useQueryClient();
  const canEdit = useCan('responder');
  const services = useServices();
  const channels = useChannels();
  const locations = useLocations();
  const [form, setForm] = useState<Form>(() => fromBot(bot));
  const [base, setBase] = useState({ updatedAt: bot.updatedAt, form: fromBot(bot) });
  const [saving, setSaving] = useState(false);
  const dirty = !sameJson(form, base.form);

  // Pick up changes saved elsewhere unless there are unsaved edits here.
  if (bot.updatedAt !== base.updatedAt) {
    const next = fromBot(bot);
    setBase({ updatedAt: bot.updatedAt, form: next });
    if (!dirty) setForm(next);
  }

  const s = form.settings;
  const set = (patch: Partial<Form>) => setForm({ ...form, ...patch });
  const setS = (patch: Partial<RpaBotSettings>) => setForm({ ...form, settings: { ...s, ...patch } });
  const disabled = !canEdit;

  const save = async () => {
    if (!form.name.trim()) {
      toast.error('Give the bot a name');
      return;
    }
    setSaving(true);
    try {
      const updated = await rpaApi.updateBot(bot.id, {
        name: form.name.trim(),
        description: form.description,
        ownerTeam: form.ownerTeam.trim(),
        serviceId: form.serviceId,
        tags: form.tags,
        settings: form.settings,
      });
      qc.setQueryData(['rpa', 'bot', bot.id], updated);
      void qc.invalidateQueries({ queryKey: ['rpa', 'bots'] });
      setBase({ updatedAt: updated.updatedAt, form: fromBot(updated) });
      setForm(fromBot(updated));
      toast.success('Settings saved');
    } catch (err) {
      toast.error('Could not save the settings', { description: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };

  const zones = timezones();
  const privateLocations = (locations.data ?? []).filter((l) => !l.local && l.kind !== 'builtin');
  const sla = s.sla;
  const slaType = sla?.type ?? 'none';
  const setSla = (next: RpaSla | null) => setS({ sla: next });

  return (
    <div className="flex flex-col gap-4">
      <Card className="p-5">
        <FormSection title="About" description="Shown in the bot list, run history, alerts and pages.">
          <FormGrid>
            <Field label="Name" required>
              <Input value={form.name} onChange={(e) => set({ name: e.target.value })} maxLength={120} disabled={disabled} />
            </Field>
            <Field label="Owner team">
              <Input value={form.ownerTeam} onChange={(e) => set({ ownerTeam: e.target.value })} maxLength={120} placeholder="Finance operations" disabled={disabled} />
            </Field>
          </FormGrid>
          <Field label="Description">
            <Textarea value={form.description} onChange={(e) => set({ description: e.target.value })} maxLength={2000} rows={2} disabled={disabled} />
          </Field>
          <Field label="Tags">
            <TagInput value={form.tags} onChange={(tags) => set({ tags })} max={20} placeholder="finance, nightly" />
          </Field>
        </FormSection>

        <FormSection title="Paging" description="A failed run raises an alert on the linked service, which pages its on-call through the escalation policy. The alert resolves when the bot succeeds again.">
          <Field label="Service" hint="The service whose on-call owns this bot.">
            <Select
              value={form.serviceId ?? ''}
              onChange={(e) => set({ serviceId: e.target.value || null })}
              options={[{ value: '', label: 'No service (never pages)' }, ...(services.data ?? []).map((x) => ({ value: x.id, label: x.name }))]}
              disabled={disabled}
            />
          </Field>
          <Toggle checked={s.alert.enabled} onChange={(enabled) => setS({ alert: { ...s.alert, enabled } })} label="Raise an alert when runs fail" description="Also when a run misses its SLA." disabled={disabled} />
          {s.alert.enabled && (
            <FormGrid>
              <Field label="Severity">
                <Select
                  value={s.alert.severity}
                  onChange={(e) => setS({ alert: { ...s.alert, severity: e.target.value as RpaBotSettings['alert']['severity'] } })}
                  options={SEVERITIES.map((x) => ({ value: x, label: SEVERITY_META[x].label }))}
                  disabled={disabled}
                />
              </Field>
              <Field label="Failed runs before alerting" hint="In a row. 1 alerts on the first failure.">
                <NumberInput value={s.alert.afterFailures} onChange={(v) => setS({ alert: { ...s.alert, afterFailures: v ?? 1 } })} min={1} max={100} disabled={disabled} />
              </Field>
            </FormGrid>
          )}
          {s.alert.enabled && !form.serviceId && (
            <p className="flex items-start gap-2 text-xs text-amber-200/90">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-300" />
              Choose a service, or failures are only logged on the run.
            </p>
          )}
        </FormSection>

        <FormSection
          title="Notifications"
          description={
            <>
              Messages to chat, email or webhooks, without paging anyone.{' '}
              <Link to="/channels" className="inline-flex items-center gap-0.5 text-accent-300 hover:text-accent-200">
                Manage channels <ExternalLink className="size-3" />
              </Link>
            </>
          }
        >
          <Field label="Channels">
            <MultiSelect
              value={s.notify.channelIds}
              onChange={(channelIds) => setS({ notify: { ...s.notify, channelIds } })}
              placeholder="No channels"
              emptyText="No channels yet"
              options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
              disabled={disabled}
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Toggle checked={s.notify.onFailure} onChange={(onFailure) => setS({ notify: { ...s.notify, onFailure } })} label="Failures" size="sm" disabled={disabled} />
            <Toggle checked={s.notify.onSuccess} onChange={(onSuccess) => setS({ notify: { ...s.notify, onSuccess } })} label="Successes" size="sm" disabled={disabled} />
            <Toggle checked={s.notify.onApproval} onChange={(onApproval) => setS({ notify: { ...s.notify, onApproval } })} label="Approvals needed" size="sm" disabled={disabled} />
          </div>
        </FormSection>

        <FormSection title="Service level" description="What the business needs from this bot. Health shows each period; a missed SLA alerts like a failure.">
          <SegmentedControl<'none' | 'deadline' | 'duration'>
            size="sm"
            value={slaType}
            onChange={(t) =>
              setSla(t === 'none' ? null : t === 'deadline' ? { type: 'deadline', time: '09:00', timezone: browserTimezone(), days: [1, 2, 3, 4, 5] } : { type: 'duration', minutes: 30 })
            }
            options={[
              { value: 'none', label: 'None' },
              { value: 'deadline', label: 'Done by a time' },
              { value: 'duration', label: 'Maximum duration' },
            ]}
          />
          {sla?.type === 'deadline' && (
            <div className="flex flex-col gap-3">
              <FormGrid>
                <Field label="Succeeded by">
                  <Input type="time" value={sla.time} onChange={(e) => setSla({ ...sla, time: e.target.value })} disabled={disabled} />
                </Field>
                <Field label="Timezone">
                  <Select value={sla.timezone} onChange={(e) => setSla({ ...sla, timezone: e.target.value })} options={zones.map((z) => ({ value: z, label: z }))} disabled={disabled} />
                </Field>
              </FormGrid>
              <Field label="On">
                <div className="flex gap-1">
                  {ISO_DAYS.map((d) => {
                    const on = sla.days.includes(d.value);
                    return (
                      <button
                        key={d.value}
                        type="button"
                        aria-pressed={on}
                        disabled={disabled || (on && sla.days.length === 1)}
                        onClick={() => setSla({ ...sla, days: on ? sla.days.filter((x) => x !== d.value) : [...sla.days, d.value].sort() })}
                        className={clsx(
                          'w-10 cursor-pointer rounded-md py-1 text-xs ring-1 transition-colors disabled:cursor-default',
                          on ? 'bg-accent-500/15 text-accent-200 ring-accent-500/40' : 'text-zinc-500 ring-zinc-700/70 hover:text-zinc-300',
                        )}
                      >
                        {d.label}
                      </button>
                    );
                  })}
                </div>
              </Field>
            </div>
          )}
          {sla?.type === 'duration' && (
            <Field label="Each run finishes within" hint="From when it was queued, including retries.">
              <NumberInput value={sla.minutes} onChange={(v) => setSla({ ...sla, minutes: v ?? 30 })} min={1} max={10080} suffix="min" className="max-w-48" disabled={disabled} />
            </Field>
          )}
        </FormSection>

        <FormSection title="Running" description="Where and how runs execute. Changes apply to the next run.">
          <FormGrid>
            <Field label="Location" hint="Private locations reach systems inside your network.">
              <Select
                value={s.locationId ?? ''}
                onChange={(e) => setS({ locationId: e.target.value || null })}
                options={[
                  { value: '', label: 'Built-in (inside Opsvorn)' },
                  ...privateLocations.map((l) => ({ value: l.id, label: `${l.name}${l.region ? ` · ${l.region}` : ''}${l.online ? '' : ' (offline)'}` })),
                ]}
                disabled={disabled}
              />
            </Field>
            <Field label="Priority">
              <SegmentedControl<RpaPriority>
                size="sm"
                value={s.priority}
                onChange={(priority) => setS({ priority })}
                options={[
                  { value: 'low', label: 'Low' },
                  { value: 'normal', label: 'Normal' },
                  { value: 'high', label: 'High' },
                ]}
              />
            </Field>
            <Field label="Runs at once" hint="Further runs wait in line.">
              <NumberInput value={s.concurrency} onChange={(v) => setS({ concurrency: v ?? 1 })} min={1} max={10} disabled={disabled} />
            </Field>
            <Field label="Run timeout">
              <NumberInput value={s.timeoutSec} onChange={(v) => setS({ timeoutSec: v ?? 600 })} min={10} max={86400} suffix="sec" disabled={disabled} />
            </Field>
            <Field label="Wait for elements up to" hint="Per step, unless the step sets its own.">
              <NumberInput value={s.stepTimeoutMs} onChange={(v) => setS({ stepTimeoutMs: v ?? 15000 })} min={500} max={600000} step={500} suffix="ms" disabled={disabled} />
            </Field>
            <Field label="Attempts" hint="1 means no retry.">
              <div className="flex items-center gap-2">
                <NumberInput value={s.retry.maxAttempts} onChange={(v) => setS({ retry: { ...s.retry, maxAttempts: v ?? 1 } })} min={1} max={10} className="w-24" disabled={disabled} />
                {s.retry.maxAttempts > 1 && (
                  <>
                    <span className="text-xs text-zinc-500">every</span>
                    <NumberInput value={s.retry.backoffSec} onChange={(v) => setS({ retry: { ...s.retry, backoffSec: v ?? 0 } })} min={0} max={86400} suffix="s" className="w-28" disabled={disabled} />
                  </>
                )}
              </div>
            </Field>
          </FormGrid>
          <FormGrid>
            <Field label="Screenshots">
              <SegmentedControl<RpaBotSettings['screenshots']>
                size="sm"
                value={s.screenshots}
                onChange={(screenshots) => setS({ screenshots })}
                options={[
                  { value: 'failures', label: 'On failure' },
                  { value: 'steps', label: 'Every step' },
                  { value: 'off', label: 'Off' },
                ]}
              />
            </Field>
            <Field label="Browser window">
              <div className="flex items-center gap-2">
                <NumberInput value={s.viewport.width} onChange={(v) => setS({ viewport: { ...s.viewport, width: v ?? 1280 } })} min={320} max={3840} className="w-28" disabled={disabled} />
                <span className="text-xs text-zinc-500">×</span>
                <NumberInput value={s.viewport.height} onChange={(v) => setS({ viewport: { ...s.viewport, height: v ?? 800 } })} min={240} max={2160} className="w-28" disabled={disabled} />
              </div>
            </Field>
          </FormGrid>
        </FormSection>

        <FormSection title="Records" description="Run history keeps steps, logs, screenshots and downloaded files.">
          <FormGrid>
            <Field label="Keep run history for">
              <NumberInput value={s.retentionDays} onChange={(v) => setS({ retentionDays: v ?? 30 })} min={1} max={3650} suffix="days" disabled={disabled} />
            </Field>
            <Field label="Manual effort per run" hint="Minutes a person would need. Used for time saved.">
              <NumberInput value={s.manualMinutes} onChange={(v) => setS({ manualMinutes: v ?? 0 })} min={0} max={10000} suffix="min" disabled={disabled} />
            </Field>
          </FormGrid>
        </FormSection>
      </Card>

      {canEdit && (
        <div data-bottom-bar={dirty || undefined} className={clsx('z-10 flex justify-end', dirty && 'sticky bottom-4')}>
          <div
            className={clsx(
              'flex items-center gap-3 rounded-xl border px-3 py-2 shadow-xl shadow-black/40 backdrop-blur transition-colors',
              dirty ? 'border-accent-500/40 bg-zinc-900/95' : 'border-zinc-800 bg-zinc-900/80',
            )}
          >
            <span className="text-xs text-zinc-400">{dirty ? 'Unsaved changes' : 'All changes saved'}</span>
            <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} disabled={!dirty || saving} onClick={() => setForm(base.form)}>
              Reset
            </Button>
            <Button size="sm" variant="primary" icon={<Save className="size-3.5" />} disabled={!dirty && !typing} loading={saving} onClick={() => void save()}>
              Save settings
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
