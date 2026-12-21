import { Siren } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../../lib/api';
import { useAction, useServices } from '../../lib/hooks';
import type { Severity } from '../../lib/types';
import { Field, Input, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { SEVERITIES, SEVERITY_META } from '../../components/status';
import { Button } from '../../components/ui';

/** Manual alert creation. Routes through the service's escalation policy like any other alert. */
export function CreateAlertModal({ open, onClose, serviceId: fixedService }: { open: boolean; onClose: () => void; serviceId?: string }) {
  const navigate = useNavigate();
  const services = useServices();
  const [serviceId, setServiceId] = useState(fixedService ?? '');
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [severity, setSeverity] = useState<Severity>('high');
  const [dedupKey, setDedupKey] = useState('');
  const effectiveService = fixedService ?? (serviceId || services.data?.[0]?.id || '');

  const reset = () => {
    setSummary('');
    setDetails('');
    setDedupKey('');
    setSeverity('high');
  };
  const create = useAction(
    () =>
      api.createAlert({
        serviceId: effectiveService,
        summary: summary.trim(),
        details: details.trim() || undefined,
        severity,
        dedupKey: dedupKey.trim() || undefined,
      }),
    {
      invalidate: ['alerts', 'alert-counts', 'overview', 'service', 'services'],
      success: (a) => (a.created ? `Alert #${a.id} created` : `Merged into open alert #${a.id}`),
      onSuccess: (a) => {
        reset();
        onClose();
        navigate(`/alerts/${a.id}`);
      },
    },
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<Siren />}
      title="Create alert"
      description="Pages the on-call responders of the service's escalation policy."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => create.mutate()} loading={create.isPending} disabled={!summary.trim() || !effectiveService}>
            Create alert
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (summary.trim() && effectiveService) create.mutate();
        }}
      >
        {!fixedService && (
          <Field label="Service" required htmlFor="alert-service">
            <Select
              id="alert-service"
              value={effectiveService}
              onChange={(e) => setServiceId(e.target.value)}
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
              disabled={services.isLoading}
            />
          </Field>
        )}
        <Field label="Summary" required htmlFor="alert-summary">
          <Input id="alert-summary" data-autofocus value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={500} placeholder="Checkout error rate above 5%" />
        </Field>
        <Field label="Details" htmlFor="alert-details" hint="Context for responders: impact, links, what you have tried.">
          <Textarea id="alert-details" rows={4} value={details} onChange={(e) => setDetails(e.target.value)} maxLength={10000} />
        </Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Severity" htmlFor="alert-severity">
            <Select
              id="alert-severity"
              value={severity}
              onChange={(e) => setSeverity(e.target.value as Severity)}
              options={SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label }))}
            />
          </Field>
          <Field label="Dedup key" htmlFor="alert-dedup" hint="Open alerts with the same key are merged.">
            <Input id="alert-dedup" value={dedupKey} onChange={(e) => setDedupKey(e.target.value)} maxLength={255} mono placeholder="optional" />
          </Field>
        </div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
