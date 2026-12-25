import { Boxes } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../../lib/api';
import { useAction, usePolicies } from '../../lib/hooks';
import { preferredDefault } from '../../lib/defaults';
import type { Service } from '../../lib/types';
import { Field, Input, Select, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';

export function ServiceModal({ open, onClose, service }: { open: boolean; onClose: () => void; service?: Service }) {
  const navigate = useNavigate();
  const policies = usePolicies();
  const [name, setName] = useState(service?.name ?? '');
  const [description, setDescription] = useState(service?.description ?? '');
  const [pickedPolicy, setPickedPolicy] = useState<string | null>(service ? (service.escalationPolicyId ?? '') : null);
  // A new service pages someone unless that is turned off on purpose.
  const policyId = pickedPolicy ?? preferredDefault(policies.data)?.id ?? '';

  const save = useAction(
    (): Promise<Service> => {
      const body = { name: name.trim(), description, escalationPolicyId: policyId || null };
      return service ? api.updateService(service.id, body) : api.createService(body);
    },
    {
      invalidate: ['services', 'service', 'policies', 'policy'],
      success: service ? 'Service updated' : 'Service created',
      onSuccess: (s) => {
        onClose();
        if (!service) navigate(`/services/${s.id}`);
      },
    },
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<Boxes />}
      title={service ? 'Edit service' : 'New service'}
      description={service ? undefined : 'A service groups monitors and integrations, and routes their alerts through an escalation policy.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim()} loading={save.isPending} onClick={() => save.mutate()}>
            {service ? 'Save' : 'Create service'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) save.mutate();
        }}
      >
        <Field label="Name" required htmlFor="service-name">
          <Input id="service-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Checkout API" maxLength={200} />
        </Field>
        <Field label="Description" htmlFor="service-desc">
          <Textarea id="service-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
        </Field>
        <Field label="Escalation policy" hint={policies.data && !policies.data.length ? 'Create an escalation policy first to page people.' : 'Who gets paged for this service’s alerts.'}>
          <Select
            value={policyId}
            onChange={(e) => setPickedPolicy(e.target.value)}
            placeholder="No escalation policy — nobody is paged"
            options={(policies.data ?? []).map((p) => ({ value: p.id, label: p.name }))}
          />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
