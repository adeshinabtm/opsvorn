import { ArrowRight, Plus, X } from 'lucide-react';
import { RPA_INPUT_TYPES, type RpaDataset, type RpaDefinition, type RpaInputDef, type RpaInputType, type RpaOutputDef } from '@shared/rpa';
import { Checkbox, Input, Select } from '../../../components/form';
import { Button, IconButton } from '../../../components/ui';

const TYPE_LABELS: Record<RpaInputType, string> = {
  string: 'Text',
  number: 'Number',
  boolean: 'Yes / no',
  date: 'Date',
  secret: 'Vault entry',
  dataset: 'Dataset',
};

function nextName(existing: string[], base: string): string {
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}${i}`;
    if (!existing.includes(name)) return name;
  }
}

/** Edits the bot's inputs (asked for on every run) and outputs (its results). */
export function IoEditor({
  definition,
  onChange,
  datasets,
  vaultNames,
  readOnly,
}: {
  definition: RpaDefinition;
  onChange: (def: RpaDefinition) => void;
  datasets: RpaDataset[];
  vaultNames: string[];
  readOnly?: boolean;
}) {
  const inputs = definition.inputs ?? [];
  const outputs = definition.outputs ?? [];
  const setInput = (i: number, patch: Partial<RpaInputDef>) => onChange({ ...definition, inputs: inputs.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const setOutput = (i: number, patch: Partial<RpaOutputDef>) => onChange({ ...definition, outputs: outputs.map((x, j) => (j === i ? { ...x, ...patch } : x)) });

  const defaultEditor = (input: RpaInputDef, i: number) => {
    const v = input.default;
    const str = v === undefined || v === null ? '' : String(v);
    const set = (value: unknown) => setInput(i, { default: value === '' ? undefined : value });
    switch (input.type) {
      case 'boolean':
        return (
          <Select
            inputSize="sm"
            value={str}
            placeholder="No default"
            options={[
              { value: 'true', label: 'Yes' },
              { value: 'false', label: 'No' },
            ]}
            onChange={(e) => set(e.target.value === '' ? '' : e.target.value === 'true')}
          />
        );
      case 'number':
        return <Input inputSize="sm" mono type="number" value={str} placeholder="No default" onChange={(e) => set(e.target.value === '' ? '' : Number(e.target.value))} />;
      case 'date':
        return <Input inputSize="sm" type="date" value={str} onChange={(e) => set(e.target.value)} />;
      case 'secret':
        return <Select inputSize="sm" value={str} placeholder="No default" options={vaultNames.map((n) => ({ value: n, label: n }))} onChange={(e) => set(e.target.value)} />;
      case 'dataset':
        return <Select inputSize="sm" value={str} placeholder="No default" options={datasets.map((d) => ({ value: d.id, label: d.name }))} onChange={(e) => set(e.target.value)} />;
      default:
        return <Input inputSize="sm" value={str} placeholder="No default" onChange={(e) => set(e.target.value)} />;
    }
  };

  return (
    <fieldset disabled={readOnly} className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <div className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-2">
          <h4 className="text-xs font-semibold tracking-wide text-zinc-300 uppercase">Inputs</h4>
          <span className="text-xs text-zinc-500">
            Read as <code className="text-zinc-300">{'{{ inputs.name }}'}</code>
          </span>
        </div>
        {inputs.length === 0 && <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-3 text-xs text-zinc-500">No inputs: the bot runs the same way every time.</p>}
        {inputs.map((input, i) => (
          <div key={i} className="flex flex-col gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950/30 p-2">
            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7.5rem_auto] items-center gap-1.5">
              <Input inputSize="sm" mono aria-label="Input name" value={input.name} placeholder="name" onChange={(e) => setInput(i, { name: e.target.value.replace(/\s+/g, '_') })} />
              <Input inputSize="sm" aria-label="Input label" value={input.label ?? ''} placeholder="Label shown when running" onChange={(e) => setInput(i, { label: e.target.value || undefined })} />
              <Select
                inputSize="sm"
                aria-label="Input type"
                value={input.type}
                options={RPA_INPUT_TYPES.map((t) => ({ value: t, label: TYPE_LABELS[t] }))}
                onChange={(e) => setInput(i, { type: e.target.value as RpaInputType, default: undefined })}
              />
              <IconButton label="Remove input" size="sm" onClick={() => onChange({ ...definition, inputs: inputs.filter((_, j) => j !== i) })}>
                <X className="size-3.5" />
              </IconButton>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-1.5">
              <Input inputSize="sm" aria-label="Input description" value={input.description ?? ''} placeholder="Description (optional)" onChange={(e) => setInput(i, { description: e.target.value || undefined })} />
              {defaultEditor(input, i)}
              <Checkbox checked={Boolean(input.required)} onChange={(v) => setInput(i, { required: v || undefined })} label="Required" />
            </div>
          </div>
        ))}
        {!readOnly && (
          <Button
            size="sm"
            variant="ghost"
            className="w-fit"
            icon={<Plus className="size-3.5" />}
            onClick={() => onChange({ ...definition, inputs: [...inputs, { name: nextName(inputs.map((x) => x.name), 'input'), type: 'string' }] })}
          >
            Add input
          </Button>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-2">
          <h4 className="text-xs font-semibold tracking-wide text-zinc-300 uppercase">Outputs</h4>
          <span className="text-xs text-zinc-500">Set with an Output step</span>
        </div>
        {outputs.length === 0 && <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-3 text-xs text-zinc-500">No outputs. Outputs show on every run and in run diffs, and sub-bot callers receive them.</p>}
        {outputs.map((output, i) => (
          <div key={i} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-1.5">
            <Input inputSize="sm" mono aria-label="Output name" value={output.name} placeholder="name" onChange={(e) => setOutput(i, { name: e.target.value.replace(/\s+/g, '_') })} />
            <Input inputSize="sm" aria-label="Output description" value={output.description ?? ''} placeholder="Description" onChange={(e) => setOutput(i, { description: e.target.value || undefined })} />
            <IconButton label="Remove output" size="sm" onClick={() => onChange({ ...definition, outputs: outputs.filter((_, j) => j !== i) })}>
              <X className="size-3.5" />
            </IconButton>
          </div>
        ))}
        {!readOnly && (
          <Button
            size="sm"
            variant="ghost"
            className="w-fit"
            icon={<Plus className="size-3.5" />}
            onClick={() => onChange({ ...definition, outputs: [...outputs, { name: nextName(outputs.map((x) => x.name), 'result') }] })}
          >
            Add output
          </Button>
        )}
        <p className="mt-1 flex items-center gap-1 text-[11px] text-zinc-500">
          <ArrowRight className="size-3" />
          Outputs are compared with the last successful run on every run page.
        </p>
      </div>
    </fieldset>
  );
}
