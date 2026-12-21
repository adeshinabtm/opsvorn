// Test context for the editor: try the draft as another role, or as if opened from an alert or incident.
import type { AppDefinition } from '@shared/appbuilder';
import { FlaskConical } from 'lucide-react';
import { useState } from 'react';
import { Field, Input, KeyValueEditor, Select } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Button } from '../../../components/ui';
import { ROLES } from '../../../lib/auth';
import { titleCase } from '../../../lib/format';
import type { Role } from '../../../lib/types';

export interface TestContext {
  /** Shown to templates as `currentUser.role`; the server still checks your real permissions. */
  role: Role | null;
  /** Like the viewer's URL: alertId, incidentId, service and any app parameters. */
  query: Record<string, string>;
}

export const emptyTestContext = (): TestContext => ({ role: null, query: {} });
export const isTesting = (t: TestContext) => t.role !== null || Object.keys(t.query).length > 0;

const FIXED = ['alertId', 'incidentId', 'service'] as const;

function split(query: Record<string, string>, def: AppDefinition) {
  const { alertId = '', incidentId = '', service = '', ...rest } = query;
  const params: Record<string, string> = {};
  for (const p of def.settings?.params ?? []) params[p.name] = '';
  return { alertId, incidentId, service, params: { ...params, ...rest } };
}

export function ContextDialog({
  open,
  onClose,
  value,
  onChange,
  def,
}: {
  open: boolean;
  onClose: () => void;
  value: TestContext;
  onChange: (t: TestContext) => void;
  def: AppDefinition;
}) {
  const [draft, setDraft] = useState(() => ({ role: value.role, ...split(value.query, def) }));
  const [round, setRound] = useState(0);
  const [seen, setSeen] = useState(open);
  if (seen !== open) {
    setSeen(open);
    if (open) {
      setDraft({ role: value.role, ...split(value.query, def) });
      setRound((r) => r + 1);
    }
  }
  const apply = (next: TestContext) => {
    onChange(next);
    onClose();
  };
  const save = () => {
    const query: Record<string, string> = {};
    for (const k of FIXED) if (draft[k].trim()) query[k] = draft[k].trim();
    for (const [k, v] of Object.entries(draft.params)) if (k.trim() && v !== '' && !(FIXED as readonly string[]).includes(k)) query[k.trim()] = v;
    apply({ role: draft.role, query });
  };
  const missing = (def.settings?.params ?? []).filter((p) => p.required && !draft.params[p.name]).map((p) => p.label || p.name);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Test context"
      icon={<FlaskConical />}
      description="Run the draft as if it was opened from an alert or incident, with link parameters, or as another role. Only you see this."
      footer={
        <>
          <Button variant="ghost" className="mr-auto" onClick={() => apply({ role: null, query: {} })}>
            Clear
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save}>Apply</Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="View as" hint="Changes currentUser.role in expressions (hidden components, labels). Queries still run with your own permissions.">
          <Select
            value={draft.role ?? ''}
            onChange={(e) => setDraft({ ...draft, role: (e.target.value || null) as Role | null })}
            placeholder="Myself"
            options={ROLES.map((r) => ({ value: r, label: titleCase(r) }))}
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Alert id" hint="context.alert">
            <Input inputSize="sm" mono value={draft.alertId} onChange={(e) => setDraft({ ...draft, alertId: e.target.value })} placeholder="1042" />
          </Field>
          <Field label="Incident id" hint="context.incident">
            <Input inputSize="sm" mono value={draft.incidentId} onChange={(e) => setDraft({ ...draft, incidentId: e.target.value })} placeholder="uuid" />
          </Field>
          <Field label="Service" hint="context.service (id or name)">
            <Input inputSize="sm" mono value={draft.service} onChange={(e) => setDraft({ ...draft, service: e.target.value })} placeholder="checkout" />
          </Field>
        </div>
        <Field label="Parameters" hint="context.params" error={missing.length ? `Required: ${missing.join(', ')}` : undefined}>
          <KeyValueEditor key={round} value={draft.params} onChange={(params) => setDraft({ ...draft, params })} keyPlaceholder="region" valuePlaceholder="eu" addLabel="Add parameter" />
        </Field>
      </div>
    </Modal>
  );
}
