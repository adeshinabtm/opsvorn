import type { InputField } from '@shared/workflows';
import { Field, Input, MultiSelect, NumberInput, Select, Textarea, Toggle } from '../../components/form';
import { useWorkflowOptions } from './api';

/** Initial form values from field defaults. */
export function initialInputs(fields: InputField[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields ?? []) {
    if (f.default !== undefined && f.default !== null && f.default !== '') out[f.key] = f.type === 'boolean' ? Boolean(f.default) : f.default;
    else if (f.type === 'boolean') out[f.key] = false;
  }
  return out;
}

/** The typed form of a workflow's manual inputs (run modal and runbook pages). */
export function InputsForm({
  fields,
  values,
  onChange,
  errors,
  size = 'md',
}: {
  fields: InputField[];
  values: Record<string, unknown>;
  onChange: (v: Record<string, unknown>) => void;
  errors?: Record<string, string>;
  size?: 'md' | 'lg';
}) {
  const options = useWorkflowOptions().data;
  const set = (key: string, v: unknown) => onChange({ ...values, [key]: v });
  return (
    <div className={size === 'lg' ? 'grid gap-5 sm:grid-cols-2' : 'space-y-4'}>
      {fields.map((f) => {
        const v = values[f.key];
        const id = `wf-input-${f.key}`;
        let control;
        switch (f.type) {
          case 'text':
            control = <Textarea id={id} rows={Math.min(10, Math.max(3, String(v ?? '').split('\n').length))} value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value)} />;
            break;
          case 'number':
            control = <NumberInput id={id} value={typeof v === 'number' ? v : v === undefined || v === '' ? null : Number(v)} onChange={(n) => set(f.key, n ?? undefined)} />;
            break;
          case 'boolean':
            control = <Toggle checked={Boolean(v)} onChange={(b) => set(f.key, b)} label={v ? 'Yes' : 'No'} />;
            break;
          case 'select':
            control = <Select id={id} value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value)} placeholder="Choose…" options={(f.options ?? []).map((o) => ({ value: o, label: o }))} />;
            break;
          case 'service':
            control = (
              <MultiSelect
                single
                value={v ? [String(v)] : []}
                onChange={(xs) => set(f.key, xs[0] ?? '')}
                placeholder="Choose a service…"
                options={(options?.services ?? []).map((s) => ({ value: s.id, label: s.name }))}
              />
            );
            break;
          case 'monitor':
            control = (
              <MultiSelect
                single
                value={v ? [String(v)] : []}
                onChange={(xs) => set(f.key, xs[0] ?? '')}
                placeholder="Choose a monitor…"
                options={(options?.monitors ?? []).map((m) => ({ value: m.id, label: m.name, hint: m.type }))}
              />
            );
            break;
          case 'user':
            control = (
              <MultiSelect
                single
                value={v ? [String(v)] : []}
                onChange={(xs) => set(f.key, xs[0] ?? '')}
                placeholder="Choose a person…"
                options={(options?.users ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }))}
              />
            );
            break;
          default:
            control = <Input id={id} value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value)} />;
        }
        return (
          <Field key={f.key} label={f.label || f.key} htmlFor={id} required={f.required} hint={f.help} error={errors?.[f.key]} className={size === 'lg' && f.type === 'text' ? 'sm:col-span-2' : undefined}>
            {control}
          </Field>
        );
      })}
    </div>
  );
}

/** Client-side required check so the form can point at the field. */
export function missingInputs(fields: InputField[] | undefined, values: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields ?? []) {
    if (!f.required || f.type === 'boolean') continue;
    const v = values[f.key];
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) out[f.key] = `${f.label || f.key} is required`;
  }
  return out;
}
