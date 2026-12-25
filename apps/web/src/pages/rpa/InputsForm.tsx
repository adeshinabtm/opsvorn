import type { RpaDataset, RpaInputDef } from '@shared/rpa';
import { Field, Input, NumberInput, Select } from '../../components/form';
import { pluralize } from '../../lib/format';

const isEmpty = (v: unknown) => v === undefined || v === null || v === '';

/** Required inputs that have neither a value nor a default. */
export function missingInputs(defs: RpaInputDef[], values: Record<string, unknown>): RpaInputDef[] {
  return defs.filter((d) => d.required && isEmpty(values[d.name]) && isEmpty(d.default));
}

/** Only the inputs the user actually filled in (the server applies defaults for the rest). */
export function filledInputs(defs: RpaInputDef[], values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of defs) if (!isEmpty(values[d.name])) out[d.name] = values[d.name];
  return out;
}

const defaultText = (d: RpaInputDef, datasets: RpaDataset[]) => {
  if (isEmpty(d.default)) return null;
  if (d.type === 'dataset') return datasets.find((x) => x.id === d.default)?.name ?? String(d.default);
  if (d.type === 'boolean') return d.default ? 'yes' : 'no';
  return String(d.default);
};

/** One field per declared bot input, typed, with defaults shown as placeholders. */
export function InputValuesForm({
  inputs,
  values,
  onChange,
  datasets,
  vaultNames,
  showErrors,
}: {
  inputs: RpaInputDef[];
  values: Record<string, unknown>;
  onChange: (values: Record<string, unknown>) => void;
  datasets: RpaDataset[];
  vaultNames: string[];
  showErrors?: boolean;
}) {
  if (!inputs.length) return <p className="text-sm text-zinc-500">This bot takes no inputs.</p>;
  const set = (name: string, v: unknown) => onChange({ ...values, [name]: v });
  return (
    <div className="flex flex-col gap-3">
      {inputs.map((d) => {
        const id = `input-${d.name}`;
        const v = values[d.name];
        const dflt = defaultText(d, datasets);
        const missing = showErrors && d.required && isEmpty(v) && isEmpty(d.default);
        const hint = [d.description, dflt !== null ? `Default: ${dflt}` : null].filter(Boolean).join(' · ') || undefined;
        let control;
        switch (d.type) {
          case 'number':
            control = <NumberInput id={id} value={typeof v === 'number' ? v : null} onChange={(n) => set(d.name, n)} placeholder={dflt ?? undefined} />;
            break;
          case 'boolean':
            control = (
              <Select
                id={id}
                value={v === true ? 'true' : v === false ? 'false' : ''}
                onChange={(e) => set(d.name, e.target.value === '' ? undefined : e.target.value === 'true')}
                options={[
                  { value: '', label: dflt !== null ? `Default (${dflt})` : 'Not set' },
                  { value: 'true', label: 'Yes' },
                  { value: 'false', label: 'No' },
                ]}
              />
            );
            break;
          case 'date':
            control = <Input id={id} type="date" value={typeof v === 'string' ? v : ''} onChange={(e) => set(d.name, e.target.value)} />;
            break;
          case 'secret':
            control = (
              <Select
                id={id}
                value={typeof v === 'string' ? v : ''}
                onChange={(e) => set(d.name, e.target.value)}
                placeholder={dflt !== null ? `Default (${dflt})` : 'Choose a vault entry'}
                options={vaultNames.map((n) => ({ value: n, label: n }))}
              />
            );
            break;
          case 'dataset':
            control = (
              <Select
                id={id}
                value={typeof v === 'string' ? v : ''}
                onChange={(e) => set(d.name, e.target.value)}
                placeholder={dflt !== null ? `Default (${dflt})` : 'Choose a dataset'}
                options={datasets.map((x) => ({ value: x.id, label: `${x.name} (${pluralize(x.rowCount, 'row')})` }))}
              />
            );
            break;
          default:
            control = <Input id={id} value={typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v)} onChange={(e) => set(d.name, e.target.value)} placeholder={dflt ?? undefined} />;
        }
        return (
          <Field key={d.name} label={d.label || d.name} htmlFor={id} required={d.required} hint={hint} error={missing ? 'Required' : undefined} aside={<code className="text-[11px] text-zinc-500">{d.name}</code>}>
            {control}
          </Field>
        );
      })}
    </div>
  );
}
