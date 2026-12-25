import clsx from 'clsx';
import { CaseSensitive, Plus, Trash2 } from 'lucide-react';
import { CONDITION_FIELDS, OP_LABELS, type ConditionOp, type RuleCondition, type TimeWindow } from '@shared/paging';
import { MONITOR_TYPES } from '@shared/types';
import { Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput } from '../../components/form';
import { SEVERITIES } from '../../components/status';
import { Button, IconButton } from '../../components/ui';
import { titleCase } from '../../lib/format';
import { defaultWindow, Eyebrow, fieldKind, opsFor, WindowEditor, type FieldKind } from './common';

/** A list entry with a stable React key. */
export type Keyed<T> = T & { key: string };

let seq = 0;
const nextKey = () => `k${++seq}`;
export const keyed = <T extends object>(x: T): Keyed<T> => ({ ...x, key: nextKey() });

/** The entries without their keys, as the API wants them. */
export const unkeyed = <T extends object>(list: Keyed<T>[]): T[] => list.map(({ key: _key, ...rest }) => rest as unknown as T);

/** Client-side checks for things the form makes easy to miss; the server validates everything again. */
export function conditionProblems(conditions: RuleCondition[]): string[] {
  const out: string[] = [];
  conditions.forEach((c, i) => {
    const n = i + 1;
    if (c.field === 'meta.' || (c.field.startsWith('meta.') && !/^meta\.[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+|\[\d+\])*$/.test(c.field)))
      out.push(`Condition ${n}: enter a payload path such as meta.labels.team.`);
    if ((c.op === 'in' || c.op === 'not_in') && !(Array.isArray(c.value) && c.value.length)) out.push(`Condition ${n}: add at least one value.`);
    if ((c.op === 'gt' || c.op === 'lt') && typeof c.value !== 'number') out.push(`Condition ${n}: enter a number.`);
    if ((c.op === 'within' || c.op === 'outside') && isWindow(c.value) && !c.value.days.length) out.push(`Condition ${n}: pick at least one day.`);
    if (c.field === 'service' && (c.op === 'equals' || c.op === 'not_equals') && !c.value) out.push(`Condition ${n}: pick a service.`);
  });
  return out;
}

export interface ConditionsValue {
  matchMode: 'all' | 'any';
  conditions: Keyed<RuleCondition>[];
}

/** "When all/any conditions match": the condition list shared by routing rules and correlation rules. */
export function ConditionsEditor({
  matchMode,
  conditions,
  onChange,
  serviceOptions,
  empty,
  title = 'When',
  max = 25,
}: ConditionsValue & {
  onChange: (next: Partial<ConditionsValue>) => void;
  serviceOptions: Array<{ value: string; label: string }>;
  empty: string;
  title?: string;
  max?: number;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Eyebrow>{title}</Eyebrow>
        <SegmentedControl
          size="sm"
          value={matchMode}
          onChange={(next) => onChange({ matchMode: next })}
          options={[
            { value: 'all', label: 'all conditions match' },
            { value: 'any', label: 'any condition matches' },
          ]}
        />
      </div>
      {conditions.length === 0 && <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-2.5 text-xs text-zinc-500">{empty}</p>}
      {conditions.map((c, i) => (
        <ConditionRow
          key={c.key}
          index={i}
          c={c}
          serviceOptions={serviceOptions}
          onChange={(next) => onChange({ conditions: conditions.map((x) => (x.key === c.key ? { ...next, key: c.key } : x)) })}
          onRemove={() => onChange({ conditions: conditions.filter((x) => x.key !== c.key) })}
        />
      ))}
      <div>
        <Button size="sm" variant="secondary" icon={<Plus />} disabled={conditions.length >= max} onClick={() => onChange({ conditions: [...conditions, defaultCondition()] })}>
          Add condition
        </Button>
      </div>
    </section>
  );
}

const isWindow = (v: unknown): v is TimeWindow => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function coerceValue(op: ConditionOp, kind: FieldKind, value: RuleCondition['value']): RuleCondition['value'] {
  if (op === 'exists' || op === 'not_exists') return undefined;
  if (op === 'within' || op === 'outside') return isWindow(value) ? value : defaultWindow();
  if (op === 'in' || op === 'not_in') {
    if (Array.isArray(value)) return value;
    const s = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    return s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  }
  if (op === 'gt' || op === 'lt') {
    const n = typeof value === 'number' ? value : Number(value);
    return value === '' || value === undefined || !Number.isFinite(n) ? undefined : n;
  }
  if (Array.isArray(value)) return value[0] ?? (kind === 'severity' ? 'critical' : '');
  if (isWindow(value) || value === undefined) return kind === 'severity' ? 'critical' : kind === 'monitor_type' ? 'http' : '';
  return String(value);
}

function defaultCondition(): Keyed<RuleCondition> {
  return keyed({ field: 'summary', op: 'contains', value: '' });
}

function ConditionRow({
  c,
  index,
  onChange,
  onRemove,
  serviceOptions,
}: {
  c: RuleCondition;
  index: number;
  onChange: (c: RuleCondition) => void;
  onRemove: () => void;
  serviceOptions: Array<{ value: string; label: string }>;
}) {
  const kind = fieldKind(c.field);
  const ops = opsFor(kind);
  const textual = (kind === 'text' || kind === 'meta' || kind === 'tags') && !['exists', 'not_exists', 'gt', 'lt'].includes(c.op);

  const setField = (selected: string) => {
    const field = selected === 'meta.' ? (c.field.startsWith('meta.') ? c.field : 'meta.') : selected;
    const k = fieldKind(field);
    const allowed = opsFor(k);
    const op = allowed.includes(c.op) ? c.op : allowed[0]!;
    onChange({ field, op, value: coerceValue(op, k, k === kind ? c.value : undefined), ...(c.caseSensitive && k !== 'time' ? { caseSensitive: true } : {}) });
  };

  return (
    <div className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40 p-2.5">
      <span className="mt-1.5 w-5 shrink-0 text-center text-[11px] text-zinc-600 tabular">{index + 1}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-start gap-2">
        <Select
          inputSize="sm"
          className="w-44"
          aria-label="Field"
          value={kind === 'meta' ? 'meta.' : c.field}
          options={CONDITION_FIELDS.map((f) => ({ value: f.value, label: f.label }))}
          onChange={(e) => setField(e.target.value)}
        />
        {kind === 'meta' && (
          <Input
            inputSize="sm"
            mono
            className="w-48"
            aria-label="Payload path"
            value={c.field}
            placeholder="meta.labels.team"
            onChange={(e) => {
              const raw = e.target.value.trim();
              onChange({ ...c, field: raw.startsWith('meta.') ? raw : `meta.${raw.replace(/^meta\.?/, '')}` });
            }}
          />
        )}
        <Select
          inputSize="sm"
          className="w-44"
          aria-label="Operator"
          value={c.op}
          options={ops.map((op) => ({ value: op, label: OP_LABELS[op] }))}
          onChange={(e) => {
            const op = e.target.value as ConditionOp;
            onChange({ ...c, op, value: coerceValue(op, kind, c.value) });
          }}
        />
        <div className={clsx('min-w-0', kind === 'time' ? 'basis-full' : 'min-w-[12rem] flex-1')}>
          <ValueEditor c={c} kind={kind} serviceOptions={serviceOptions} onChange={(value) => onChange({ ...c, value })} />
        </div>
      </div>
      {textual && (
        <IconButton
          label={c.caseSensitive ? 'Case sensitive (click to ignore case)' : 'Ignoring case (click to match case)'}
          size="sm"
          variant={c.caseSensitive ? 'secondary' : 'ghost'}
          className={clsx('mt-0.5', c.caseSensitive ? 'text-accent-200' : 'text-zinc-600')}
          onClick={() => onChange({ ...c, caseSensitive: !c.caseSensitive || undefined })}
        >
          <CaseSensitive />
        </IconButton>
      )}
      <IconButton label="Remove condition" size="sm" className="mt-0.5" onClick={onRemove}>
        <Trash2 />
      </IconButton>
    </div>
  );
}

function ValueEditor({
  c,
  kind,
  onChange,
  serviceOptions,
}: {
  c: RuleCondition;
  kind: FieldKind;
  onChange: (v: RuleCondition['value']) => void;
  serviceOptions: Array<{ value: string; label: string }>;
}) {
  if (c.op === 'exists' || c.op === 'not_exists') return <p className="pt-1.5 text-xs text-zinc-600">No value needed</p>;
  if (kind === 'time') return <WindowEditor value={isWindow(c.value) ? c.value : defaultWindow()} onChange={onChange} />;
  const choices =
    kind === 'severity'
      ? SEVERITIES.map((s) => ({ value: s, label: titleCase(s) }))
      : kind === 'service'
        ? serviceOptions
        : kind === 'monitor_type'
          ? MONITOR_TYPES.map((t) => ({ value: t, label: t }))
          : null;
  if (c.op === 'in' || c.op === 'not_in') {
    const list = Array.isArray(c.value) ? c.value : [];
    return choices ? (
      <MultiSelect options={choices} value={list} onChange={onChange} placeholder="Pick values…" />
    ) : (
      <TagInput value={list} onChange={onChange} placeholder="Type a value and press Enter" />
    );
  }
  if (c.op === 'gt' || c.op === 'lt') {
    return <NumberInput inputSize="sm" value={typeof c.value === 'number' ? c.value : null} onChange={(n) => onChange(n ?? undefined)} placeholder="0" />;
  }
  if (choices) {
    return <Select inputSize="sm" options={choices} placeholder={kind === 'service' ? 'Pick a service' : undefined} value={String(c.value ?? '')} onChange={(e) => onChange(e.target.value)} />;
  }
  const regex = c.op === 'matches' || c.op === 'not_matches';
  return (
    <Input
      inputSize="sm"
      mono={regex}
      value={typeof c.value === 'string' || typeof c.value === 'number' ? String(c.value) : ''}
      onChange={(e) => onChange(e.target.value)}
      placeholder={regex ? '^disk (full|almost full)' : kind === 'tags' ? 'tag' : 'value'}
      aria-label="Value"
    />
  );
}
