import { Settings2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { MeteringSettings } from '@shared/metering';
import { QueryState, SectionCard } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, Select, TagInput, useTagDraft } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction, useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { useMeteringSettings, usageApi } from './api';
import { UsageHeader } from './Overview';

export default function UsageSettings() {
  useDocumentTitle('Usage settings');
  const settings = useMeteringSettings();
  return (
    <div>
      <UsageHeader />
      <QueryState query={settings}>{(s) => <SettingsForm initial={s} />}</QueryState>
    </div>
  );
}

function SettingsForm({ initial }: { initial: MeteringSettings }) {
  const typing = useTagDraft();
  const canAdmin = useCan('admin');
  const [form, setForm] = useState<MeteringSettings>(initial);
  useEffect(() => setForm(initial), [initial]);
  const set = <K extends keyof MeteringSettings>(k: K, v: MeteringSettings[K]) => setForm((f) => ({ ...f, [k]: v }));
  const services = useServices();
  const channels = useChannels();
  const save = useAction(() => usageApi.saveSettings(form), { invalidate: [['usage']], success: 'Usage settings saved' });
  const currencyOk = /^[A-Z]{3}$/.test(form.currency);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <SectionCard title="Attribution and billing" icon={<Settings2 />} description="How usage is split and priced.">
        <div className="flex flex-col gap-4">
          <Field
            label="Attribution tags"
            hint="Besides team, service and env, usage is attributed by these tag keys (at most 10). Keep them on metrics, logs and spans; recommendations never drop them."
          >
            {canAdmin ? (
              <TagInput value={form.attributionTags} onChange={(v) => set('attributionTags', v.slice(0, 10))} placeholder="cost-center" suggestions={['cost-center', 'project', 'region', 'customer', 'tier']} max={10} />
            ) : (
              <div className="flex flex-wrap gap-1.5 text-[13px] text-zinc-300">
                {form.attributionTags.length ? form.attributionTags.map((t) => <Badge key={t}>{t}</Badge>) : <span className="text-zinc-500">None</span>}
              </div>
            )}
          </Field>
          <FormGrid cols={2}>
            <Field label="Currency" hint="ISO code shown on the bill. Prices are not converted." error={currencyOk ? undefined : 'Expected a three-letter code such as USD'}>
              <Input value={form.currency} disabled={!canAdmin} maxLength={3} onChange={(e) => set('currency', e.target.value.toUpperCase())} />
            </Field>
            <Field label="Keep hourly usage" hint="Hourly rows older than this are deleted; monthly rollups are kept for 13 months.">
              <NumberInput value={form.hourlyRetentionDays} onChange={(v) => set('hourlyRetentionDays', v ?? 100)} min={35} max={400} suffix="days" disabled={!canAdmin} />
            </Field>
          </FormGrid>
        </div>
      </SectionCard>

      <SectionCard title="Cardinality spikes" description="A metric whose active series jump well above their usual count raises an event and can page.">
        <FormGrid cols={2}>
          <Field label="Spike factor" hint="Active series at least this many times the metric's usual count.">
            <NumberInput value={form.cardinalitySpikeFactor} onChange={(v) => set('cardinalitySpikeFactor', v ?? 3)} min={1.1} max={100} step={0.5} suffix="×" disabled={!canAdmin} />
          </Field>
          <Field label="Minimum growth" hint="…and at least this many new series, so small metrics don't flap.">
            <NumberInput value={form.cardinalitySpikeMinSeries} onChange={(v) => set('cardinalitySpikeMinSeries', v ?? 1000)} min={1} step={100} suffix="series" disabled={!canAdmin} />
          </Field>
          <Field label="Notify channels">
            <MultiSelect
              value={form.cardinalityChannelIds}
              onChange={(v) => set('cardinalityChannelIds', v)}
              disabled={!canAdmin}
              placeholder="No channels"
              options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
            />
          </Field>
          <Field label="Page service" hint="A spike opens an alert on this service; it resolves once the metric is back to normal.">
            <Select
              value={form.cardinalityPageServiceId ?? ''}
              disabled={!canAdmin}
              onChange={(e) => set('cardinalityPageServiceId', e.target.value || null)}
              placeholder="Don't page"
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
        </FormGrid>
      </SectionCard>

      {canAdmin && (
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={!dirty} onClick={() => setForm(initial)}>
            Discard
          </Button>
          <Button variant="primary" disabled={!(dirty || typing) || !currencyOk} loading={save.isPending} onClick={() => save.mutate()}>
            Save settings
          </Button>
        </div>
      )}
    </div>
  );
}
