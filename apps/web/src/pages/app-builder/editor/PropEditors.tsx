// Prop editors for the inspector: templates with a live value, typed inputs, JSON, table columns and
// option lists.
import { COLUMN_FORMATS, type AppTableColumn, type PropSpec } from '@shared/appbuilder';
import { renderTemplate, type Scope } from '@shared/appbuilder-expr';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Input, NumberInput, Select, Textarea, Toggle } from '../../../components/form';
import { Button, IconButton } from '../../../components/ui';
import { shortJson } from '../common';

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** The value a template has right now, or its error. */
export function LiveValue({ src, scope }: { src: string; scope: Scope }) {
  if (!src.includes('{{')) return null;
  let text: string;
  let failed = false;
  try {
    const v = renderTemplate(src, scope);
    text = v === undefined ? 'undefined' : typeof v === 'string' ? JSON.stringify(v) : shortJson(v, 300);
  } catch (err) {
    failed = true;
    text = err instanceof Error ? err.message : String(err);
  }
  return (
    <div className={clsx('max-h-20 overflow-auto rounded-md px-2 py-1 font-mono text-[11px] break-all whitespace-pre-wrap', failed ? 'bg-rose-500/10 text-rose-300' : 'bg-zinc-900 text-emerald-300/90')}>
      {text.length > 300 ? `${text.slice(0, 300)}…` : text}
    </div>
  );
}

export function TemplateInput({ value, onChange, scope, placeholder, rows = 1 }: { value: string; onChange: (v: string) => void; scope?: Scope; placeholder?: string; rows?: number }) {
  const lines = Math.min(8, Math.max(rows, value.split('\n').length));
  return (
    <div className="flex flex-col gap-1">
      {/* Grows with long expressions (where field-sizing is supported); rows is the fallback. */}
      <Textarea mono rows={lines} value={value} placeholder={placeholder ?? '{{ }}'} spellCheck={false} onChange={(e) => onChange(e.target.value)} className="max-h-48 min-h-8 resize-y py-1.5 [field-sizing:content]" />
      {scope && <LiveValue src={value} scope={scope} />}
    </div>
  );
}

/** JSON edited as text; only valid JSON reaches the definition. */
export function JsonInput({ value, onChange, rows = 4 }: { value: unknown; onChange: (v: unknown) => void; rows?: number }) {
  const pretty = (v: unknown) => (v === undefined ? '' : JSON.stringify(v, null, 2));
  const [text, setText] = useState(() => pretty(value));
  const [error, setError] = useState<string | null>(null);
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    if (!error) setText(pretty(value));
  }
  return (
    <div className="flex flex-col gap-1">
      <Textarea
        mono
        rows={rows}
        value={text}
        spellCheck={false}
        aria-invalid={Boolean(error)}
        onChange={(e) => {
          setText(e.target.value);
          try {
            const v: unknown = e.target.value.trim() ? JSON.parse(e.target.value) : undefined;
            setError(null);
            onChange(v);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Invalid JSON');
          }
        }}
      />
      {error && <p className="text-[11px] text-rose-300">{error}</p>}
    </div>
  );
}

function moveItem<T>(list: T[], i: number, by: number): T[] {
  const j = i + by;
  if (j < 0 || j >= list.length) return list;
  const out = [...list];
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}

function RowTools({ i, n, onMove, onRemove }: { i: number; n: number; onMove: (by: number) => void; onRemove: () => void }) {
  return (
    <div className="flex shrink-0 items-center">
      <IconButton size="sm" label="Move up" disabled={i === 0} onClick={() => onMove(-1)}>
        <ArrowUp />
      </IconButton>
      <IconButton size="sm" label="Move down" disabled={i === n - 1} onClick={() => onMove(1)}>
        <ArrowDown />
      </IconButton>
      <IconButton size="sm" label="Remove" onClick={onRemove}>
        <X />
      </IconButton>
    </div>
  );
}

interface OptionItem {
  value: string;
  label?: string;
  [k: string]: unknown;
}

export function OptionsEditor({ value, onChange, noun = 'option' }: { value: unknown; onChange: (v: OptionItem[]) => void; noun?: string }) {
  const list: OptionItem[] = Array.isArray(value) ? (value as OptionItem[]).filter((o) => o && typeof o === 'object') : [];
  const set = (i: number, patch: Partial<OptionItem>) => onChange(list.map((o, j) => (j === i ? { ...o, ...patch } : o)));
  return (
    <div className="flex flex-col gap-1.5">
      {list.map((o, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input inputSize="sm" mono value={str(o.value)} placeholder="value" aria-label="Value" onChange={(e) => set(i, { value: e.target.value })} className="w-0 flex-1" />
          <Input inputSize="sm" value={str(o.label)} placeholder="Label" aria-label="Label" onChange={(e) => set(i, { label: e.target.value })} className="w-0 flex-1" />
          <RowTools i={i} n={list.length} onMove={(by) => onChange(moveItem(list, i, by))} onRemove={() => onChange(list.filter((_, j) => j !== i))} />
        </div>
      ))}
      <Button size="xs" variant="ghost" icon={<Plus />} className="self-start" onClick={() => onChange([...list, { value: `${noun}${list.length + 1}`, label: `${noun[0]!.toUpperCase()}${noun.slice(1)} ${list.length + 1}` }])}>
        Add {noun}
      </Button>
    </div>
  );
}

const FORMAT_OPTIONS = COLUMN_FORMATS.map((f) => ({ value: f, label: f }));

export function ColumnsEditor({ value, onChange }: { value: unknown; onChange: (v: AppTableColumn[]) => void }) {
  const list: AppTableColumn[] = Array.isArray(value) ? (value as AppTableColumn[]).filter((c) => c && typeof c === 'object') : [];
  const [open, setOpen] = useState<number | null>(null);
  const set = (i: number, patch: Partial<AppTableColumn>) => onChange(list.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="flex flex-col gap-1.5">
      {list.length === 0 && <p className="text-[11px] text-zinc-500">One column per key of the first row. Add columns to choose and format them.</p>}
      {list.map((c, i) => (
        <div key={i} className="rounded-md border border-zinc-800 bg-zinc-900/40 p-1.5">
          <div className="flex items-center gap-1.5">
            <button type="button" className="min-w-0 flex-1 truncate text-left font-mono text-xs text-zinc-200" onClick={() => setOpen(open === i ? null : i)}>
              {c.label || c.key || 'column'} <span className="text-zinc-500">· {c.format ?? 'text'}</span>
            </button>
            <RowTools i={i} n={list.length} onMove={(by) => onChange(moveItem(list, i, by))} onRemove={() => onChange(list.filter((_, j) => j !== i))} />
          </div>
          {open === i && (
            <div className="mt-1.5 grid grid-cols-2 gap-1.5">
              <Input inputSize="sm" mono value={c.key} placeholder="key (labels.app)" aria-label="Key" onChange={(e) => set(i, { key: e.target.value })} />
              <Input inputSize="sm" value={str(c.label)} placeholder="Label" aria-label="Label" onChange={(e) => set(i, { label: e.target.value })} />
              <Select inputSize="sm" value={c.format ?? 'text'} options={FORMAT_OPTIONS} aria-label="Format" onChange={(e) => set(i, { format: e.target.value as AppTableColumn['format'] })} />
              <NumberInput value={c.width ?? null} min={0.2} max={10} step={0.5} placeholder="Width 1" inputSize="sm" onChange={(v) => set(i, { width: v ?? undefined })} />
              <Input
                inputSize="sm"
                mono
                className="col-span-2"
                value={str(c.template)}
                placeholder="Template: {{ row.name }} (optional)"
                aria-label="Template"
                onChange={(e) => set(i, { template: e.target.value || undefined })}
              />
            </div>
          )}
        </div>
      ))}
      <Button size="xs" variant="ghost" icon={<Plus />} className="self-start" onClick={() => (onChange([...list, { key: '', label: '' }]), setOpen(list.length))}>
        Add column
      </Button>
    </div>
  );
}

/** The editor for one prop, by its type. */
export function PropInput({ spec, value, onChange, scope }: { spec: PropSpec; value: unknown; onChange: (v: unknown) => void; scope: Scope }) {
  switch (spec.type) {
    case 'template':
      return <TemplateInput value={str(value)} onChange={onChange} scope={scope} placeholder={spec.placeholder} rows={spec.key === 'content' ? 3 : 1} />;
    case 'number':
      return <NumberInput inputSize="sm" value={typeof value === 'number' ? value : null} placeholder={spec.placeholder} onChange={(v) => onChange(v ?? undefined)} />;
    case 'boolean':
      return <Toggle size="sm" checked={value === true} onChange={onChange} ariaLabel={spec.label} />;
    case 'select':
      return <Select inputSize="sm" value={str(value)} options={spec.options ?? []} onChange={(e) => onChange(e.target.value)} />;
    case 'color':
      return <ColorInput value={str(value)} onChange={onChange} />;
    case 'code':
      return <Textarea mono rows={5} value={str(value)} spellCheck={false} onChange={(e) => onChange(e.target.value)} />;
    case 'json':
      return <JsonInput value={value} onChange={onChange} />;
    case 'columns':
      return <ColumnsEditor value={value} onChange={onChange} />;
    case 'options':
      return <OptionsEditor value={value} onChange={onChange} noun={spec.key === 'tabs' ? 'tab' : spec.key === 'rowActions' ? 'action' : 'button'} />;
    default:
      return <Input inputSize="sm" value={str(value)} placeholder={spec.placeholder} onChange={(e) => onChange(e.target.value)} />;
  }
}

function ColorInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <div className="flex items-center gap-1.5">
      <input type="color" aria-label="Color" value={/^#[0-9a-f]{6}$/i.test(value) ? value : '#6366f1'} onChange={(e) => onChange(e.target.value)} className="h-7 w-9 cursor-pointer rounded border border-zinc-800 bg-transparent" />
      <Input inputSize="sm" mono value={text} onChange={(e) => setText(e.target.value)} onBlur={() => onChange(text)} />
    </div>
  );
}
