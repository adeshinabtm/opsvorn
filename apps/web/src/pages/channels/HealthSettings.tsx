import { HeartPulse } from 'lucide-react';
import { useState } from 'react';
import { ErrorState, LoadingState } from '../../components/data';
import { Field, MultiSelect, NumberInput, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useAction } from '../../lib/hooks';
import type { Channel } from '../../lib/types';
import { notifyApi, useHealthSettings, type CatalogChannel, type HealthSettings } from './notifyApi';

type Draft = Omit<HealthSettings, 'failureThreshold' | 'retentionDays'> & { failureThreshold: number | null; retentionDays: number | null };

function Form({ initial, channels, catalog, onClose }: { initial: HealthSettings; channels: Channel[]; catalog: CatalogChannel[]; onClose: () => void }) {
  const [form, setForm] = useState<Draft>(initial);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setForm((f) => ({ ...f, [k]: v }));
  const label = (type: string) => catalog.find((c) => c.type === type)?.label ?? type;
  const clamp = (v: number | null, min: number, max: number, fallback: number) => (v === null || !Number.isFinite(v) ? fallback : Math.min(max, Math.max(min, Math.round(v))));
  const save = useAction(
    () =>
      notifyApi.saveSettings({
        ...form,
        failureThreshold: clamp(form.failureThreshold, 1, 50, initial.failureThreshold),
        retentionDays: clamp(form.retentionDays, 7, 365, initial.retentionDays),
      }),
    {
      invalidate: [
        ['notify', 'settings'],
        ['notify', 'health'],
      ],
      success: 'Delivery health settings saved',
      onSuccess: onClose,
    },
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="md"
      icon={<HeartPulse />}
      title="Delivery health"
      description="Opsvorn records every delivery and tells you when a channel keeps failing, so alerts never vanish silently."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Failed deliveries in a row before a channel is failing" htmlFor="nh-threshold" hint="One notice is sent per failing streak; a successful delivery ends it.">
          <NumberInput id="nh-threshold" value={form.failureThreshold} onChange={(v) => set('failureThreshold', v)} min={1} max={50} />
        </Field>
        <Field label="Post failing-channel notices to" hint="A failing channel never reports on itself; pick backups on a different provider.">
          <MultiSelect
            value={form.noticeChannelIds}
            onChange={(v) => set('noticeChannelIds', v.slice(0, 50))}
            placeholder="No channels"
            emptyText="No channels yet"
            options={channels.map((c) => ({ value: c.id, label: c.name, hint: label(c.type) + (c.enabled ? '' : ' · disabled') }))}
          />
        </Field>
        <Toggle checked={form.noticeAdmins} onChange={(v) => set('noticeAdmins', v)} label="Notify admins" description="Admins get the notice in Opsvorn and through their personal contact methods." />
        <Field label="Keep the delivery log for" htmlFor="nh-retention" hint="Between 7 and 365 days.">
          <NumberInput id="nh-retention" value={form.retentionDays} onChange={(v) => set('retentionDays', v)} min={7} max={365} suffix="days" />
        </Field>
      </div>
    </Modal>
  );
}

/** Settings for delivery health: the failing threshold, who hears about it and log retention. */
export function HealthSettingsModal({ channels, catalog, onClose }: { channels: Channel[]; catalog: CatalogChannel[]; onClose: () => void }) {
  const settings = useHealthSettings(true);
  if (settings.data) return <Form initial={settings.data} channels={channels} catalog={catalog} onClose={onClose} />;
  return (
    <Modal open onClose={onClose} size="md" icon={<HeartPulse />} title="Delivery health">
      {settings.error ? <ErrorState error={settings.error} onRetry={() => void settings.refetch()} /> : <LoadingState />}
    </Modal>
  );
}
