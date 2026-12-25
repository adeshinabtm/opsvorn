import { clsx } from 'clsx';
import { Bug, ChevronDown, ChevronRight, CircleAlert, Copy, SquareFunction, Trash2, TriangleAlert } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  stepDef,
  stepTitle,
  type RpaBotListItem,
  type RpaDataset,
  type RpaDefinition,
  type RpaFieldDef,
  type RpaIssue,
  type RpaStep,
  type RpaStepDef,
  type RpaTarget,
} from '@shared/rpa';
import { Field, Input, KeyValueEditor, MultiSelect, NumberInput, Select, Textarea, Toggle } from '../../../components/form';
import { Badge, Button } from '../../../components/ui';
import type { Channel } from '../../../lib/types';
import { pluralize } from '../../../lib/format';
import { GROUP_META, stepIcon } from './meta';
import { PickerModal } from './Picker';
import { TargetEditor } from './TargetEditor';
import { allIds, stepOrder } from './tree';

const STEP_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/** Long-text template fields get a textarea. */
const MULTILINE = new Set(['body', 'message']);

export function fieldVisible(field: RpaFieldDef, args: Record<string, unknown>, def: RpaStepDef): boolean {
  if (!field.when) return true;
  const other = def.fields.find((f) => f.key === field.when!.key);
  return field.when.in.includes(args[field.when.key] ?? other?.default);
}

export interface StepEditorContext {
  botId: string;
  definition: RpaDefinition;
  datasets: RpaDataset[];
  bots: RpaBotListItem[];
  channels: Channel[];
  /** Input values used for debug runs (and the picker's "run up to here"). */
  debugInputs: Record<string, unknown>;
  readOnly?: boolean;
}

export function StepEditor({
  step,
  issues,
  ctx,
  onChange,
  onRename,
  onDelete,
  onDuplicate,
  onDebugTo,
}: {
  step: RpaStep;
  issues: RpaIssue[];
  ctx: StepEditorContext;
  onChange: (step: RpaStep) => void;
  onRename: (id: string) => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onDebugTo?: () => void;
}) {
  const def = stepDef(step.type);
  const [picking, setPicking] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  if (!def) return <p className="p-4 text-sm text-rose-300">Unknown step type “{step.type}”.</p>;
  const Icon = stepIcon(step.type);
  const group = GROUP_META[def.group];
  const ro = Boolean(ctx.readOnly);

  const setArg = (key: string, value: unknown) => {
    const args = { ...step.args };
    if (value === undefined) delete args[key];
    else args[key] = value;
    onChange({ ...step, args });
  };
  const fieldIssue = (key: string) => issues.find((i) => i.field === key && i.level === 'error') ?? issues.find((i) => i.field === key);
  const general = issues.filter((i) => !i.field || !def.fields.some((f) => f.key === i.field && fieldVisible(f, step.args, def)));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <span className={clsx('flex size-9 shrink-0 items-center justify-center rounded-lg ring-1', group.tone)}>
          <Icon className="size-4.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-zinc-100">{def.label}</h3>
            <Badge tone="neutral">{group.label}</Badge>
            {step.disabled && <Badge tone="amber">Disabled</Badge>}
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">{def.description}</p>
        </div>
      </div>

      <Field label="Name in the timeline" hint={`Defaults to “${def.label}”.`}>
        <Input value={step.label ?? ''} placeholder={stepTitle({ ...step, label: undefined })} disabled={ro} onChange={(e) => onChange({ ...step, label: e.target.value || undefined })} />
      </Field>

      {general.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {general.map((issue, i) => (
            <li
              key={i}
              className={clsx(
                'flex items-start gap-2 rounded-md px-2.5 py-1.5 text-xs ring-1',
                issue.level === 'error' ? 'bg-rose-500/10 text-rose-200 ring-rose-500/25' : 'bg-amber-500/10 text-amber-200 ring-amber-500/25',
              )}
            >
              {issue.level === 'error' ? <CircleAlert className="mt-px size-3.5 shrink-0" /> : <TriangleAlert className="mt-px size-3.5 shrink-0" />}
              {issue.message}
            </li>
          ))}
        </ul>
      )}

      {def.fields.length > 0 && (
        <fieldset disabled={ro} className="flex flex-col gap-3.5">
          {def.fields
            .filter((f) => fieldVisible(f, step.args, def))
            .map((field) => {
              const issue = fieldIssue(field.key);
              return (
                <Field
                  key={field.key}
                  label={field.label}
                  required={field.required}
                  hint={fieldHint(field)}
                  error={issue ? issueText(issue, field) : undefined}
                  aside={issue?.level === 'warning' ? <span className="text-[11px] text-amber-300">warning</span> : undefined}
                >
                  <FieldInput field={field} step={step} ctx={ctx} invalid={issue?.level === 'error'} onChange={(v) => setArg(field.key, v)} onPick={() => setPicking(field.key)} />
                </Field>
              );
            })}
        </fieldset>
      )}

      <div className="rounded-lg border border-zinc-800">
        <button
          type="button"
          onClick={() => setAdvanced((v) => !v)}
          className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-xs font-medium text-zinc-300 hover:text-zinc-100"
          aria-expanded={advanced}
        >
          {advanced ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          Step settings
          <span className="ml-auto font-normal text-zinc-500">
            {[step.onError === 'continue' && 'continues on error', step.timeoutMs && `${step.timeoutMs} ms timeout`].filter(Boolean).join(' · ') || 'defaults'}
          </span>
        </button>
        {advanced && (
          <fieldset disabled={ro} className="flex flex-col gap-3 border-t border-zinc-800 p-3">
            <Field label="If this step fails">
              <Select
                value={step.onError ?? 'fail'}
                onChange={(e) => onChange({ ...step, onError: e.target.value === 'continue' ? 'continue' : undefined })}
                options={[
                  { value: 'fail', label: 'Fail the run' },
                  { value: 'continue', label: 'Record the error and continue' },
                ]}
              />
            </Field>
            <Field label="Timeout" hint="Overrides the bot's step timeout for this step.">
              <NumberInput value={step.timeoutMs ?? null} min={100} max={600_000} step={500} placeholder="Bot default" suffix="ms" onChange={(v) => onChange({ ...step, timeoutMs: v ?? undefined })} />
            </Field>
            <Toggle checked={Boolean(step.disabled)} onChange={(v) => onChange({ ...step, disabled: v || undefined })} label="Disabled" description="Skipped when the bot runs; kept in the definition." />
            <StepIdField step={step} definition={ctx.definition} onRename={onRename} />
          </fieldset>
        )}
      </div>

      {!ro && (
        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-3">
          {onDebugTo && (
            <Button size="sm" variant="secondary" icon={<Bug className="size-3.5" />} onClick={onDebugTo} title="Debug-run the draft and stop after this step">
              Run to here
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={<Copy className="size-3.5" />} onClick={onDuplicate}>
            Duplicate
          </Button>
          <Button size="sm" variant="ghost" className="ml-auto text-rose-300 hover:text-rose-200" icon={<Trash2 className="size-3.5" />} onClick={onDelete}>
            Delete
          </Button>
        </div>
      )}

      {picking && (
        <PickerModal
          open
          onClose={() => setPicking(null)}
          botId={ctx.botId}
          definition={ctx.definition}
          stepId={step.id}
          inputs={ctx.debugInputs}
          onPick={(target) => setArg(picking, { ...target, nth: (step.args[picking] as RpaTarget | undefined)?.nth })}
        />
      )}
    </div>
  );
}

function fieldHint(field: RpaFieldDef): ReactNode {
  if (field.hint) return field.hint;
  if (field.kind === 'template') return <>Text; use {'{{ name }}'} to insert variables.</>;
  if (field.kind === 'expr') return 'An expression, e.g. total * 2 or len(rows) > 0.';
  if (field.kind === 'channels')
    return (
      <>
        Notification channels are managed under{' '}
        <Link to="/channels" className="text-accent-300 hover:text-accent-200">
          Channels
        </Link>
        .
      </>
    );
  return undefined;
}

function issueText(issue: RpaIssue, field: RpaFieldDef): string {
  const prefix = `${field.label}: `;
  return issue.message.startsWith(prefix) ? issue.message.slice(prefix.length) : issue.message;
}

function FieldInput({
  field,
  step,
  ctx,
  invalid,
  onChange,
  onPick,
}: {
  field: RpaFieldDef;
  step: RpaStep;
  ctx: StepEditorContext;
  invalid: boolean;
  onChange: (v: unknown) => void;
  onPick: () => void;
}) {
  const v = step.args[field.key];
  const str = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
  const invalidCls = invalid ? 'border-rose-500/60 focus:border-rose-400' : undefined;
  const text = (s: string) => onChange(s === '' ? undefined : s);

  switch (field.kind) {
    case 'template':
      return MULTILINE.has(field.key) || (step.type === 'event' && field.key === 'text') ? (
        <Textarea mono rows={field.key === 'body' ? 5 : 3} value={str} placeholder={field.placeholder} className={invalidCls} onChange={(e) => text(e.target.value)} spellCheck={false} />
      ) : (
        <Input value={str} placeholder={field.placeholder} className={invalidCls} onChange={(e) => text(e.target.value)} spellCheck={false} />
      );
    case 'expr':
      return (
        <Input
          mono
          value={str}
          placeholder={field.placeholder}
          leading={<SquareFunction className="size-3.5" />}
          className={invalid ? '[&_input]:border-rose-500/60' : undefined}
          onChange={(e) => text(e.target.value)}
          spellCheck={false}
        />
      );
    case 'text':
      return <Input mono={field.key !== 'key'} value={str} placeholder={field.placeholder} className={invalidCls} onChange={(e) => text(e.target.value)} spellCheck={false} />;
    case 'var':
      return (
        <Input
          mono
          value={str}
          placeholder={typeof field.default === 'string' ? field.default : (field.placeholder ?? 'name')}
          className={invalidCls}
          onChange={(e) => text(e.target.value.replace(/\s+/g, '_'))}
          spellCheck={false}
        />
      );
    case 'code':
      return <Textarea mono rows={7} value={str} placeholder={field.placeholder} className={invalidCls} onChange={(e) => text(e.target.value)} spellCheck={false} />;
    case 'number':
      return <NumberInput value={typeof v === 'number' ? v : null} placeholder={field.default !== undefined ? String(field.default) : undefined} onChange={(n) => onChange(n ?? undefined)} />;
    case 'boolean':
      return <Toggle checked={Boolean(v ?? field.default)} onChange={onChange} label={v ?? field.default ? 'Yes' : 'No'} size="sm" />;
    case 'enum':
      return (
        <Select
          value={str || (typeof field.default === 'string' ? field.default : '')}
          placeholder={field.default === undefined ? 'Choose…' : undefined}
          options={field.options ?? []}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      );
    case 'target':
      return <TargetEditor value={v as RpaTarget | undefined} onChange={(t) => onChange(t)} onPick={ctx.readOnly ? undefined : onPick} invalid={invalid} />;
    case 'dataset':
      return (
        <div className="flex flex-col gap-1">
          <Select value={str} placeholder="Choose a dataset…" options={ctx.datasets.map((d) => ({ value: d.id, label: `${d.name} (${pluralize(d.rowCount, 'row')})` }))} onChange={(e) => text(e.target.value)} />
          <Link to={str ? `/rpa/datasets/${str}` : '/rpa/datasets'} className="w-fit text-[11px] text-accent-300 hover:text-accent-200">
            {str ? 'Open dataset' : 'Manage datasets'}
          </Link>
        </div>
      );
    case 'channels':
      return (
        <MultiSelect
          value={Array.isArray(v) ? v.map(String) : []}
          onChange={(ids) => onChange(ids.length ? ids : undefined)}
          options={ctx.channels.map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
          placeholder="Choose channels…"
          emptyText="No channels yet"
        />
      );
    case 'bot': {
      const options = ctx.bots
        .filter((b) => b.id !== ctx.botId)
        .map((b) => ({ value: b.id, label: b.publishedVersion ? `${b.name} (v${b.publishedVersion})` : `${b.name} (not published)`, disabled: !b.publishedVersion }));
      return <Select value={str} placeholder="Choose a published bot…" options={options} onChange={(e) => text(e.target.value)} />;
    }
    case 'step': {
      const options = stepOrder(ctx.definition.steps)
        .filter((s) => s.id !== step.id)
        .map((s) => ({ value: s.id, label: `${stepTitle(s)} · ${s.id}` }));
      return <Select value={str} placeholder="Nothing: continue after the approval" options={options} onChange={(e) => text(e.target.value)} />;
    }
    case 'pairs': {
      const pairs: Record<string, string> = {};
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k, val] of Object.entries(v as Record<string, unknown>)) pairs[k] = typeof val === 'string' ? val : JSON.stringify(val);
      return (
        <KeyValueEditor
          key={`${step.id}:${field.key}`}
          value={pairs}
          onChange={(next) => onChange(Object.keys(next).length ? next : undefined)}
          keyPlaceholder={field.pairs?.keyLabel ?? 'Name'}
          valuePlaceholder={field.pairs?.valueLabel ?? 'Value'}
          addLabel={`Add ${(field.pairs?.keyLabel ?? 'row').toLowerCase()}`}
        />
      );
    }
    default:
      return <Input value={str} onChange={(e) => text(e.target.value)} />;
  }
}

function StepIdField({ step, definition, onRename }: { step: RpaStep; definition: RpaDefinition; onRename: (id: string) => void }) {
  const [value, setValue] = useState(step.id);
  useEffect(() => setValue(step.id), [step.id]);
  const trimmed = value.trim();
  const taken = trimmed !== step.id && allIds(definition.steps).has(trimmed);
  const error = !STEP_ID_RE.test(trimmed) ? 'Use letters, digits, - and _ (up to 80)' : taken ? 'Another step already has this id' : undefined;
  const commit = () => {
    if (trimmed === step.id) return;
    if (error) setValue(step.id);
    else onRename(trimmed);
  };
  return (
    <Field label="Step id" error={value !== step.id ? error : undefined} hint="Run history, health and approvals refer to steps by id.">
      <Input
        mono
        inputSize="sm"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') setValue(step.id);
        }}
      />
    </Field>
  );
}
