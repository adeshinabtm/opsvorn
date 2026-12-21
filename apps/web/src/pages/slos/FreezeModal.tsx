import { Snowflake } from 'lucide-react';
import { useState } from 'react';
import { useAction, useServices } from '../../lib/hooks';
import { Field, MultiSelect, SegmentedControl, TagInput, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { sloApi } from './api';

const DURATIONS = [
  { value: '60', label: '1 hour' },
  { value: '240', label: '4 hours' },
  { value: '1440', label: '1 day' },
  { value: '10080', label: '1 week' },
  { value: 'none', label: 'Until lifted' },
];

/** Starts a manual release freeze, optionally tied to an SLO (it then shows on the SLO's timeline). */
export function FreezeModal({ onClose, sloId, serviceId, sloName }: { onClose: () => void; sloId?: string | null; serviceId?: string | null; sloName?: string }) {
  const services = useServices();
  const [service, setService] = useState(serviceId ?? '');
  const [names, setNames] = useState<string[]>([]);
  const [reason, setReason] = useState(sloName ? `${sloName} is spending its error budget too fast` : '');
  const [duration, setDuration] = useState('1440');
  const [tried, setTried] = useState(false);

  const problems = [!reason.trim() && 'Give a reason.', !service && !names.length && 'Pick a service or name the services to freeze.'].filter(Boolean) as string[];

  const save = useAction(
    () =>
      sloApi.createFreeze({
        serviceId: service || null,
        services: names,
        reason: reason.trim(),
        durationMinutes: duration === 'none' ? null : Number(duration),
        sloId: sloId ?? null,
      }),
    { invalidate: ['slo-freezes', 'slos', ...(sloId ? [['slo', sloId]] : [])], success: 'Releases frozen', onSuccess: onClose },
  );

  const submit = () => {
    setTried(true);
    if (!problems.length) save.mutate();
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Freeze releases"
      icon={<Snowflake />}
      description="Deploy pipelines that check Opsvorn hold releases of the frozen services until the freeze ends or someone lifts it."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Snowflake />} loading={save.isPending} onClick={submit}>
            Freeze releases
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Service" hint="The on-call service; its telemetry and deploy names are frozen too.">
          <MultiSelect
            single
            options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            value={service ? [service] : []}
            onChange={(v) => setService(v[0] ?? '')}
            placeholder="Pick a service"
            emptyText="No services"
          />
        </Field>
        <Field label="Other service names" hint="Deploy or telemetry service names to freeze as well (press Enter after each).">
          <TagInput value={names} onChange={setNames} placeholder="checkout-api" max={50} />
        </Field>
        <Field label="Reason" required error={tried && !reason.trim() ? 'Give a reason.' : undefined}>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="Error budget exhausted after the 14:00 deploy" />
        </Field>
        <Field label="Lifts by itself after">
          <SegmentedControl options={DURATIONS} value={duration} onChange={setDuration} size="sm" />
        </Field>
        {tried && problems.length > 0 && <p className="text-xs text-rose-300">{problems.join(' ')}</p>}
      </div>
    </Modal>
  );
}
