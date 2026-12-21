// Input components. Values live in the runtime (rt.inputs) so expressions can read them; the
// scope already holds each input's current value and validity.
import type { AppComponent } from '@shared/appbuilder';
import { CalendarRange } from 'lucide-react';
import { useState } from 'react';
import { Field, Input, MultiSelect, NumberInput, Select, Textarea, Toggle } from '../../../../components/form';
import { Modal } from '../../../../components/overlay';
import { Button } from '../../../../components/ui';
import { asNumber, asText, flag, formatDateValue } from '../props';
import { selectOptions, type DateRangeValue } from '../scope';
import type { AppRuntime } from '../store';
import type { RenderProps } from '../types';

interface InputScope {
  value?: unknown;
  valid?: boolean;
}

const own = (p: RenderProps) => (p.scope[p.comp.id] ?? {}) as InputScope;

/** Errors show once the input was left or its form was submitted. */
function showErrors(rt: AppRuntime, c: AppComponent): boolean {
  if (rt.ui[c.id]?.touched === true) return true;
  const byId = new Map(rt.def.components.map((x) => [x.id, x]));
  let p = c.parent ? byId.get(c.parent) : undefined;
  for (let n = 0; p && n < 50; n++, p = p.parent ? byId.get(p.parent) : undefined) if (p.type === 'form') return rt.ui[p.id]?.submitted === true;
  return false;
}

const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);

function errorFor(p: RenderProps, value: unknown): string | undefined {
  if (own(p).valid !== false || !showErrors(p.rt, p.comp)) return undefined;
  if (p.comp.type === 'jsonEditor') return 'Not valid JSON';
  if (p.props.required === true && empty(value)) return 'Required';
  if (p.comp.type === 'numberInput') {
    const min = asNumber(p.props.min);
    const max = asNumber(p.props.max);
    return min !== null && max !== null ? `Between ${min} and ${max}` : min !== null ? `At least ${min}` : max !== null ? `At most ${max}` : 'Not a valid number';
  }
  return p.comp.type === 'textInput' ? "Doesn't match the expected format" : 'Not valid';
}

const touch = (p: RenderProps) => () => p.rt.ui[p.comp.id]?.touched !== true && p.rt.setUi(p.comp.id, { touched: true });

export function TextInputView(p: RenderProps) {
  const { comp, props, rt } = p;
  const value = asText(own(p).value);
  const kind = ['email', 'url', 'password'].includes(String(props.kind)) ? String(props.kind) : 'text';
  return (
    <Field label={asText(props.label)} required={props.required === true} error={errorFor(p, value)} htmlFor={`ab-${comp.id}`}>
      <Input
        id={`ab-${comp.id}`}
        type={kind}
        value={value}
        placeholder={asText(props.placeholder)}
        disabled={flag(props.disabled)}
        autoComplete={kind === 'password' ? 'new-password' : 'off'}
        onBlur={touch(p)}
        onChange={(e) => {
          rt.setValue(comp.id, e.target.value);
          rt.fireLater(comp.id, 'change', { value: e.target.value });
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) void rt.fire(comp.id, 'submit', { value: e.currentTarget.value });
        }}
      />
    </Field>
  );
}

export function NumberInputView(p: RenderProps) {
  const { comp, props, rt } = p;
  const raw = own(p).value;
  const value = typeof raw === 'number' ? raw : asNumber(raw);
  return (
    <Field label={asText(props.label)} required={props.required === true} error={errorFor(p, raw)} htmlFor={`ab-${comp.id}`}>
      <div onBlur={touch(p)}>
        <NumberInput
          id={`ab-${comp.id}`}
          value={value}
          min={asNumber(props.min) ?? undefined}
          max={asNumber(props.max) ?? undefined}
          step={asNumber(props.step) ?? undefined}
          disabled={flag(props.disabled)}
          onChange={(v) => {
            rt.setValue(comp.id, v);
            rt.fireLater(comp.id, 'change', { value: v }, 300);
          }}
        />
      </div>
    </Field>
  );
}

/** Option values can be numbers or objects; compare them as the user would. */
const same = (a: unknown, b: unknown) =>
  a === b || (a !== null && b !== null && typeof a !== 'object' && typeof b !== 'object' ? String(a) === String(b) : JSON.stringify(a) === JSON.stringify(b));

export function SelectView(p: RenderProps) {
  const { comp, props, rt } = p;
  const opts = selectOptions(props.options, asText(props.valueKey) || 'value', asText(props.labelKey) || 'label');
  const value = own(p).value;
  const index = opts.findIndex((o) => same(o.value, value));
  return (
    <Field label={asText(props.label)} required={props.required === true} error={errorFor(p, value)} htmlFor={`ab-${comp.id}`}>
      <Select
        id={`ab-${comp.id}`}
        value={index < 0 ? '' : String(index)}
        placeholder={asText(props.placeholder) || 'Select…'}
        disabled={flag(props.disabled)}
        options={opts.map((o, i) => ({ value: String(i), label: o.label || '(empty)' }))}
        onBlur={touch(p)}
        onChange={(e) => {
          const next = e.target.value === '' ? '' : opts[Number(e.target.value)]?.value;
          rt.setValue(comp.id, next);
          void rt.fire(comp.id, 'change', { value: next });
        }}
      />
    </Field>
  );
}

export function MultiSelectView(p: RenderProps) {
  const { comp, props, rt } = p;
  const opts = selectOptions(props.options, asText(props.valueKey) || 'value', asText(props.labelKey) || 'label');
  const raw = own(p).value;
  const current = Array.isArray(raw) ? raw : [];
  const picked = opts.flatMap((o, i) => (current.some((v) => same(v, o.value)) ? [String(i)] : []));
  return (
    <Field label={asText(props.label)} required={props.required === true} error={errorFor(p, current)}>
      <MultiSelect
        options={opts.map((o, i) => ({ value: String(i), label: o.label || '(empty)' }))}
        value={picked}
        disabled={flag(props.disabled)}
        onChange={(ix) => {
          const next = ix.map((i) => opts[Number(i)]?.value);
          rt.setValue(comp.id, next);
          rt.setUi(comp.id, { touched: true });
          void rt.fire(comp.id, 'change', { value: next });
        }}
      />
    </Field>
  );
}

const PRESETS: Array<[string, string]> = [
  ['15m', 'Last 15 minutes'],
  ['1h', 'Last hour'],
  ['6h', 'Last 6 hours'],
  ['24h', 'Last 24 hours'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
];

/** ISO time as the value of a datetime-local input (local time, minutes). */
const toLocal = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

export function DateRangeView(p: RenderProps) {
  const { comp, props, rt, design } = p;
  const value = (own(p).value ?? null) as DateRangeValue | null;
  const [custom, setCustom] = useState<{ from: string; to: string } | null>(null);
  const preset = value?.range && PRESETS.some(([k]) => k === value.range) ? value.range : 'custom';
  const options = [
    ...PRESETS.map(([k, label]) => ({ value: k, label })),
    { value: 'custom', label: preset === 'custom' && value ? `${formatDateValue(value.from)} → ${formatDateValue(value.to)}` : 'Custom…' },
  ];
  const openCustom = () => !design && setCustom({ from: toLocal(value?.from ?? new Date(Date.now() - 3_600_000).toISOString()), to: toLocal(value?.to ?? new Date().toISOString()) });
  const fromMs = custom ? new Date(custom.from).getTime() : NaN;
  const toMs = custom ? new Date(custom.to).getTime() : NaN;
  const bad = !custom || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs;
  return (
    <Field label={asText(props.label)}>
      <div className="flex items-center gap-1.5">
        <Select
          className="min-w-0 flex-1"
          value={preset}
          aria-label={asText(props.label) || 'Time range'}
          options={options}
          onChange={(e) => {
            if (e.target.value === 'custom') return openCustom();
            rt.setValue(comp.id, e.target.value);
            void rt.fire(comp.id, 'change', { value: (rt.scope()[comp.id] as InputScope | undefined)?.value });
          }}
        />
        <Button variant="ghost" size="sm" aria-label="Custom range" title="Custom range" icon={<CalendarRange />} onClick={openCustom} />
      </div>
      <Modal
        open={custom !== null}
        onClose={() => setCustom(null)}
        title="Custom time range"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setCustom(null)}>
              Cancel
            </Button>
            <Button
              disabled={bad}
              onClick={() => {
                const next = { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), range: null };
                rt.setValue(comp.id, next);
                setCustom(null);
                void rt.fire(comp.id, 'change', { value: next });
              }}
            >
              Apply
            </Button>
          </>
        }
      >
        {custom && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="From">
              <Input type="datetime-local" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} data-autofocus />
            </Field>
            <Field label="To" error={custom.from && custom.to && bad ? 'Must be after the start' : undefined}>
              <Input type="datetime-local" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} />
            </Field>
          </div>
        )}
      </Modal>
    </Field>
  );
}

export function ToggleView(p: RenderProps) {
  const { comp, props, rt } = p;
  return (
    <div className="flex h-full items-center">
      <Toggle
        checked={own(p).value === true}
        disabled={flag(props.disabled)}
        label={asText(props.label)}
        onChange={(v) => {
          rt.setValue(comp.id, v);
          void rt.fire(comp.id, 'change', { value: v });
        }}
      />
    </div>
  );
}

export function TextareaView(p: RenderProps) {
  const { comp, props, rt } = p;
  const value = asText(own(p).value);
  return (
    <Field label={asText(props.label)} required={props.required === true} error={errorFor(p, value)} htmlFor={`ab-${comp.id}`} className="h-full">
      <Textarea
        id={`ab-${comp.id}`}
        value={value}
        placeholder={asText(props.placeholder)}
        disabled={flag(props.disabled)}
        className="min-h-12 flex-1 resize-none"
        onBlur={touch(p)}
        onChange={(e) => {
          rt.setValue(comp.id, e.target.value);
          rt.fireLater(comp.id, 'change', { value: e.target.value });
        }}
      />
    </Field>
  );
}

export function JsonEditorView(p: RenderProps) {
  const { comp, props, rt } = p;
  const typed = rt.inputs.extra[`${comp.id}:text`];
  const text = typeof typed === 'string' ? typed : JSON.stringify(own(p).value ?? null, null, 2);
  return (
    <Field label={asText(props.label)} error={errorFor(p, own(p).value)} htmlFor={`ab-${comp.id}`} className="h-full">
      <Textarea
        id={`ab-${comp.id}`}
        mono
        spellCheck={false}
        value={text}
        disabled={flag(props.disabled)}
        className="min-h-12 flex-1 resize-none"
        onBlur={touch(p)}
        onChange={(e) => {
          rt.setJsonText(comp.id, e.target.value);
          const v = (rt.scope()[comp.id] as InputScope | undefined)?.value;
          if (rt.inputs.extra[`${comp.id}:invalid`] !== true) rt.fireLater(comp.id, 'change', { value: v });
        }}
      />
    </Field>
  );
}
