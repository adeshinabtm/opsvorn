import { clsx } from 'clsx';
import { Plus, Shuffle, Trash2 } from 'lucide-react';
import { useId } from 'react';
import {
  CONDITION_OP_LABELS,
  CONDITION_OPS,
  LIMITS,
  ROLLOUT_SCALE,
  valueMatchesType,
  validateVariations,
  type ConditionOp,
  type FlagCondition,
  type FlagServe,
  type FlagType,
  type FlagVariation,
} from '@shared/flags';
import { Field, Input, MultiSelect, Select, SegmentedControl, TagInput, Textarea, Toggle } from '../../components/form';
import { Button, IconButton } from '../../components/ui';
import { fromLocalInput, toLocalInput } from '../../lib/format';
import { ServeBar, ValueChips, variationColor } from './parts';

// ---------------------------------------------------------------------------------- conditions

/** Attributes most contexts carry; the editor suggests them alongside ones already in use. */
export const COMMON_ATTRIBUTES = ['targetingKey', 'email', 'plan', 'country', 'region', 'platform', 'appVersion', 'orgId', 'role', 'beta', 'createdAt'];

const SINGLE_VALUE_OPS: ReadonlySet<ConditionOp> = new Set(['matches', 'lt', 'lte', 'gt', 'gte', 'semver_eq', 'semver_lt', 'semver_lte', 'semver_gt', 'semver_gte', 'before', 'after']);

const VALUE_HINT: Partial<Record<ConditionOp, string>> = {
  in: 'Values… (Enter to add)',
  contains: 'Text… (Enter to add)',
  starts_with: 'Prefix… (Enter to add)',
  ends_with: 'Suffix… (Enter to add)',
  matches: '^.+@acme\\.com$',
  lt: '100',
  lte: '100',
  gt: '100',
  gte: '100',
  semver_eq: '2.4.0',
  semver_lt: '2.4.0',
  semver_lte: '2.4.0',
  semver_gt: '2.4.0',
  semver_gte: '2.4.0',
  before: '2027-01-01T00:00:00Z',
  after: '2027-01-01T00:00:00Z',
};

const OP_OPTIONS = CONDITION_OPS.map((op) => ({ value: op, label: CONDITION_OP_LABELS[op] }));

export function emptyCondition(): FlagCondition {
  return { attribute: '', op: 'in', values: [] };
}

/** Conditions that must all match (a rule, or a segment rule). */
export function ConditionsEditor({
  conditions,
  onChange,
  segments,
  attributes = [],
  disabled,
}: {
  conditions: FlagCondition[];
  onChange: (next: FlagCondition[]) => void;
  /** Segment keys for "is in segment". */
  segments: Array<{ key: string; name: string }>;
  attributes?: string[];
  disabled?: boolean;
}) {
  const listId = useId();
  const suggestions = [...new Set([...COMMON_ATTRIBUTES, ...attributes].filter(Boolean))];
  const set = (i: number, patch: Partial<FlagCondition>) => onChange(conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="space-y-2">
      <datalist id={listId}>
        {suggestions.map((a) => (
          <option key={a} value={a} />
        ))}
      </datalist>
      {conditions.map((c, i) => (
        <div key={i} className="flex flex-wrap items-start gap-2">
          <span className="mt-1.5 w-9 shrink-0 text-right text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">{i === 0 ? 'If' : 'and'}</span>
          {c.op === 'in_segment' ? (
            <span className="flex h-8 w-40 shrink-0 items-center rounded-md border border-dashed border-zinc-800 px-2.5 text-xs text-zinc-500">the context</span>
          ) : (
            <div className="w-40 shrink-0">
              <Input
                aria-label="Attribute"
                mono
                placeholder="attribute"
                value={c.attribute}
                list={listId}
                disabled={disabled}
                onChange={(e) => set(i, { attribute: e.target.value })}
              />
            </div>
          )}
          <button
            type="button"
            disabled={disabled}
            aria-pressed={!!c.negate}
            title={c.negate ? 'Negated: matches when the condition is false' : 'Negate this condition'}
            onClick={() => set(i, { negate: !c.negate || undefined })}
            className={clsx(
              'focus-ring h-8 shrink-0 cursor-pointer rounded-md border px-2 text-[11px] font-semibold tracking-wide uppercase transition-colors disabled:cursor-not-allowed',
              c.negate ? 'border-rose-500/40 bg-rose-500/10 text-rose-300' : 'border-zinc-800 text-zinc-600 hover:text-zinc-300',
            )}
          >
            not
          </button>
          <Select
            aria-label="Operator"
            className="w-40 shrink-0"
            options={OP_OPTIONS}
            value={c.op}
            disabled={disabled}
            onChange={(e) => {
              const op = e.target.value as ConditionOp;
              const fromSegment = c.op === 'in_segment' || op === 'in_segment';
              set(i, { op, values: op === 'exists' || fromSegment ? [] : SINGLE_VALUE_OPS.has(op) ? c.values.slice(0, 1) : c.values });
            }}
          />
          <div className="min-w-48 flex-1">
            {c.op === 'exists' ? (
              <p className="flex h-8 items-center text-xs text-zinc-500">{c.negate ? 'Matches when the attribute is missing' : 'Matches when the attribute has any value'}</p>
            ) : c.op === 'in_segment' ? (
              <MultiSelect
                options={segments.map((s) => ({ value: s.key, label: s.name || s.key, hint: s.key }))}
                value={c.values}
                onChange={(values) => set(i, { values })}
                placeholder="Choose segments…"
                emptyText="No segments yet"
                disabled={disabled}
              />
            ) : SINGLE_VALUE_OPS.has(c.op) && c.values.length <= 1 ? (
              <Input
                aria-label="Value"
                mono
                value={c.values[0] ?? ''}
                placeholder={VALUE_HINT[c.op]}
                disabled={disabled}
                onChange={(e) => set(i, { values: e.target.value ? [e.target.value] : [] })}
              />
            ) : disabled ? (
              <ValueChips values={c.values} className="min-h-8 items-center" />
            ) : (
              <TagInput value={c.values} onChange={(values) => set(i, { values })} placeholder={VALUE_HINT[c.op] ?? 'Values…'} max={LIMITS.conditionValues} />
            )}
          </div>
          {!disabled && (
            <IconButton label="Remove condition" onClick={() => onChange(conditions.filter((_, j) => j !== i))}>
              <Trash2 />
            </IconButton>
          )}
        </div>
      ))}
      {!disabled && (
        <Button size="xs" variant="ghost" icon={<Plus />} className="ml-11" onClick={() => onChange([...conditions, emptyCondition()])}>
          {conditions.length ? 'And…' : 'Add condition'}
        </Button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------- serving

function evenWeights(keys: string[], first?: string): Array<{ variation: string; weight: number }> {
  const order = first ? [first, ...keys.filter((k) => k !== first)] : keys;
  const base = Math.floor(ROLLOUT_SCALE / order.length);
  return order.map((variation, i) => ({ variation, weight: i === 0 ? ROLLOUT_SCALE - base * (order.length - 1) : base }));
}

const fmtPct = (weight: number) => String(Number((weight / 1000).toFixed(3)));

/** What a rule serves: one variation, or a sticky percentage split. */
export function ServeEditor({ serve, variations, onChange, disabled }: { serve: FlagServe; variations: FlagVariation[]; onChange: (next: FlagServe) => void; disabled?: boolean }) {
  const split = !!serve.rollout;
  const keys = variations.map((v) => v.key);
  const weights = serve.rollout ? keys.map((k) => serve.rollout!.weights.find((w) => w.variation === k) ?? { variation: k, weight: 0 }) : [];
  const total = weights.reduce((s, w) => s + w.weight, 0);
  const setWeight = (k: string, pct: number | null) =>
    onChange({
      rollout: { ...serve.rollout, weights: weights.map((w) => (w.variation === k ? { variation: k, weight: Math.round(Math.max(0, Math.min(100, pct ?? 0)) * 1000) } : w)) },
    });
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          size="sm"
          value={split ? 'split' : 'one'}
          onChange={(v) => {
            if (disabled) return;
            if (v === 'one') {
              const top = [...(serve.rollout?.weights ?? [])].sort((a, b) => b.weight - a.weight)[0]?.variation;
              onChange({ variation: top ?? keys[0] });
            } else onChange({ rollout: { weights: evenWeights(keys, serve.variation) } });
          }}
          options={[
            { value: 'one', label: 'Variation' },
            { value: 'split', label: 'Percentage split' },
          ]}
        />
        {!split && (
          <VariationSelect variations={variations} value={serve.variation ?? ''} onChange={(variation) => onChange({ variation })} disabled={disabled} className="w-56" />
        )}
      </div>
      {split && (
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
          <ServeBar serve={serve} variations={variations} className="mb-3 h-2" />
          <div className="grid gap-2 sm:grid-cols-2">
            {weights.map((w) => (
              <label key={w.variation} className="flex items-center gap-2 text-[13px]">
                <span className="size-2 shrink-0 rounded-full" style={{ background: variationColor(variations, w.variation) }} />
                <span className="min-w-0 flex-1 truncate text-zinc-300">{w.variation}</span>
                <div className="w-24 shrink-0">
                  <Input
                    aria-label={`${w.variation} percentage`}
                    inputSize="sm"
                    type="number"
                    min={0}
                    max={100}
                    step="any"
                    className="text-right tabular"
                    disabled={disabled}
                    value={fmtPct(w.weight)}
                    onChange={(e) => setWeight(w.variation, e.target.value === '' ? 0 : Number(e.target.value))}
                  />
                </div>
                <span className="text-xs text-zinc-500">%</span>
              </label>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-zinc-800/80 pt-3">
            <span className={clsx('text-xs tabular', total === ROLLOUT_SCALE ? 'text-zinc-500' : 'text-rose-400')}>
              Total {fmtPct(total)}%{total !== ROLLOUT_SCALE && ' (must be 100%)'}
            </span>
            {!disabled && (
              <Button size="xs" variant="ghost" icon={<Shuffle />} onClick={() => onChange({ rollout: { ...serve.rollout, weights: evenWeights(keys) } })}>
                Even split
              </Button>
            )}
            <div className="ml-auto flex items-center gap-2">
              <span className="text-xs whitespace-nowrap text-zinc-500">Bucket by</span>
              <div className="w-40">
                <Input
                  aria-label="Bucket by attribute"
                  inputSize="sm"
                  mono
                  placeholder="targetingKey"
                  disabled={disabled}
                  value={serve.rollout?.bucketBy ?? ''}
                  onChange={(e) => {
                    const { bucketBy: _drop, ...rest } = serve.rollout!;
                    onChange({ rollout: e.target.value ? { ...rest, bucketBy: e.target.value } : rest });
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function VariationSelect({
  variations,
  value,
  onChange,
  disabled,
  className,
  placeholder,
}: {
  variations: FlagVariation[];
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  className?: string;
  placeholder?: string;
}) {
  return (
    <Select
      aria-label="Variation"
      className={className}
      inputSize="sm"
      value={value}
      disabled={disabled}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      options={variations.map((v) => ({ value: v.key, label: v.name && v.name !== v.key ? `${v.key} · ${v.name}` : v.key }))}
    />
  );
}

// ---------------------------------------------------------------------------------- variations

export interface VariationDraft {
  key: string;
  /** The value as typed: raw text for strings, JSON for the other types. */
  value: string;
  name: string;
}

export function draftsOf(type: FlagType, variations: FlagVariation[]): VariationDraft[] {
  return variations.map((v) => ({
    key: v.key,
    value: type === 'string' ? String(v.value) : JSON.stringify(v.value, null, type === 'json' ? 2 : 0),
    name: v.name ?? '',
  }));
}

export function defaultDrafts(type: FlagType): VariationDraft[] {
  if (type === 'boolean')
    return [
      { key: 'on', value: 'true', name: 'On' },
      { key: 'off', value: 'false', name: 'Off' },
    ];
  if (type === 'string')
    return [
      { key: 'control', value: 'control', name: 'Control' },
      { key: 'treatment', value: 'treatment', name: 'Treatment' },
    ];
  if (type === 'number')
    return [
      { key: 'low', value: '10', name: '' },
      { key: 'high', value: '50', name: '' },
    ];
  return [
    { key: 'v1', value: '{\n  "enabled": false\n}', name: '' },
    { key: 'v2', value: '{\n  "enabled": true\n}', name: '' },
  ];
}

/** Parses drafts into variations, or explains what is wrong. */
export function parseDrafts(type: FlagType, drafts: VariationDraft[]): { variations: FlagVariation[]; error: string | null } {
  const variations: FlagVariation[] = [];
  for (const d of drafts) {
    let value: unknown;
    if (type === 'string') value = d.value;
    else {
      try {
        value = JSON.parse(d.value);
      } catch {
        return { variations, error: `Variation "${d.key || '?'}": ${type === 'number' ? 'enter a number' : 'invalid JSON'}` };
      }
      if (!valueMatchesType(type, value)) return { variations, error: `Variation "${d.key || '?'}" must be a ${type === 'json' ? 'JSON value' : type}` };
    }
    variations.push({ key: d.key.trim(), value, ...(d.name.trim() ? { name: d.name.trim() } : {}) });
  }
  return { variations, error: validateVariations(type, variations) };
}

/** Edits a flag's variations. Boolean flags keep exactly their true and false values. */
export function VariationsEditor({ type, drafts, onChange, disabled }: { type: FlagType; drafts: VariationDraft[]; onChange: (next: VariationDraft[]) => void; disabled?: boolean }) {
  const set = (i: number, patch: Partial<VariationDraft>) => onChange(drafts.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const fixed = type === 'boolean';
  const parsed = drafts.map((d) => ({ key: d.key, value: d.value }));
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-[14px_minmax(0,0.9fr)_minmax(0,1.4fr)_minmax(0,1fr)_28px] items-center gap-2 px-0.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
        <span />
        <span>Key</span>
        <span>Value</span>
        <span>Name</span>
        <span />
      </div>
      {drafts.map((d, i) => (
        <div key={i} className="grid grid-cols-[14px_minmax(0,0.9fr)_minmax(0,1.4fr)_minmax(0,1fr)_28px] items-start gap-2">
          <span
            className="mt-3 size-2 rounded-full"
            style={{ background: variationColor(parsed.map((p) => ({ key: p.key, value: type === 'boolean' ? p.value === 'true' : p.value })), d.key) }}
          />
          <Input aria-label="Variation key" mono value={d.key} disabled={disabled} onChange={(e) => set(i, { key: e.target.value })} placeholder="key" />
          {fixed ? (
            <span className="flex h-8 items-center font-mono text-xs text-zinc-400">{d.value}</span>
          ) : type === 'json' ? (
            <Textarea aria-label="Variation value" mono rows={3} value={d.value} disabled={disabled} onChange={(e) => set(i, { value: e.target.value })} />
          ) : (
            <Input
              aria-label="Variation value"
              mono
              type={type === 'number' ? 'number' : 'text'}
              step="any"
              value={d.value}
              disabled={disabled}
              onChange={(e) => set(i, { value: e.target.value })}
            />
          )}
          <Input aria-label="Variation name" value={d.name} disabled={disabled} onChange={(e) => set(i, { name: e.target.value })} placeholder="optional" />
          {!fixed && !disabled && drafts.length > 1 ? (
            <IconButton label="Remove variation" onClick={() => onChange(drafts.filter((_, j) => j !== i))}>
              <Trash2 />
            </IconButton>
          ) : (
            <span />
          )}
        </div>
      ))}
      {!fixed && !disabled && (
        <Button
          size="xs"
          variant="ghost"
          icon={<Plus />}
          onClick={() => onChange([...drafts, { key: `v${drafts.length + 1}`, value: type === 'number' ? String(drafts.length) : type === 'json' ? '{}' : '', name: '' }])}
        >
          Add variation
        </Button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------- comment & schedule

export interface ChangeNote {
  comment: string;
  /** Local datetime-input value, or '' to apply now. */
  scheduleAt: string;
}

export const scheduleIso = (n: ChangeNote) => (n.scheduleAt ? fromLocalInput(n.scheduleAt) : null);

/** Comment and optional schedule for a targeting change. */
export function ChangeNoteFields({ value, onChange, approval }: { value: ChangeNote; onChange: (v: ChangeNote) => void; approval?: boolean }) {
  const scheduled = value.scheduleAt !== '';
  return (
    <div className="space-y-4">
      <Field label="Comment" hint={approval ? 'Reviewers see this with the request.' : 'Shown in the flag history.'}>
        <Textarea value={value.comment} onChange={(e) => onChange({ ...value, comment: e.target.value })} placeholder="Why is this changing?" rows={2} maxLength={2000} />
      </Field>
      <Toggle
        checked={scheduled}
        onChange={(on) => onChange({ ...value, scheduleAt: on ? toLocalInput(new Date(Date.now() + 3_600_000).toISOString()) : '' })}
        label="Schedule for later"
        description={approval ? 'Applies at that time once approved.' : 'Opsvorn applies the change at that time.'}
      />
      {scheduled && (
        <Field label="Apply at">
          <div className="w-60">
            <Input type="datetime-local" aria-label="Apply at" value={value.scheduleAt} onChange={(e) => onChange({ ...value, scheduleAt: e.target.value })} />
          </div>
        </Field>
      )}
    </div>
  );
}
