// Pieces of the query editor: one provider field, and the result of the last run.
import type { ProviderField } from '@shared/appbuilder';
import type { Scope } from '@shared/appbuilder-expr';
import { CircleAlert, CircleCheck, Clock, Hourglass } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { Field, Input, KeyValueEditor, Select, TagInput, Textarea, Toggle } from '../../../components/form';
import { Spinner } from '../../../components/ui';
import type { QueryState } from '../runtime/scope';
import { pluralize } from '../../../lib/format';
import { JsonInput, TemplateInput } from './PropEditors';

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

function strRecord(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, str(x)]));
}

export function ProviderFieldInput({ field, value, onChange, scope }: { field: ProviderField; value: unknown; onChange: (v: unknown) => void; scope: Scope }) {
  const v = value === undefined ? field.default : value;
  switch (field.type) {
    case 'template':
      return <TemplateInput value={str(v)} onChange={(t) => onChange(t === '' ? undefined : t)} scope={scope} placeholder={field.placeholder} rows={field.multiline ? 4 : 1} />;
    case 'number':
      // Numbers may also be bound with a template ({{ limit.value }}).
      return (
        <Input
          inputSize="sm"
          mono
          value={str(v)}
          placeholder={field.placeholder}
          onChange={(e) => {
            const t = e.target.value.trim();
            onChange(t === '' ? undefined : /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : e.target.value);
          }}
        />
      );
    case 'boolean':
      return <Toggle size="sm" checked={v === true || v === 'true'} onChange={onChange} label={v === true || v === 'true' ? 'On' : 'Off'} />;
    case 'select': {
      const options = field.options ?? [];
      const current = str(v);
      return (
        <Select inputSize="sm" value={current} onChange={(e) => onChange(e.target.value || undefined)} placeholder={field.required ? undefined : '—'}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
          {current && !options.some((o) => o.value === current) && <option value={current}>{current}</option>}
        </Select>
      );
    }
    case 'json':
      return <JsonInput value={v} onChange={onChange} rows={field.multiline ? 6 : 3} />;
    case 'code':
      return <Textarea mono rows={8} spellCheck={false} value={str(v)} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value || undefined)} />;
    case 'keyvalue':
      return <KeyValueEditor value={strRecord(v)} onChange={(r) => onChange(Object.keys(r).length ? r : undefined)} keyPlaceholder="Name" valuePlaceholder="Value or {{ template }}" />;
    case 'list':
      return <ListInput value={v} onChange={onChange} scope={scope} placeholder={field.placeholder} />;
    default:
      return field.multiline ? (
        <Textarea rows={3} value={str(v)} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value || undefined)} />
      ) : (
        <Input inputSize="sm" value={str(v)} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value || undefined)} />
      );
  }
}

/**
 * A list field: typed entries as chips, or one expression that gives the list (selected table
 * rows…). A string value is always an expression, so templates' `{{ …pluck('id') }}` stay visible.
 */
function ListInput({ value, onChange, scope, placeholder }: { value: unknown; onChange: (v: unknown) => void; scope: Scope; placeholder?: string }) {
  const [expr, setExpr] = useState(typeof value === 'string');
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    if (typeof value === 'string') setExpr(true);
    else if (Array.isArray(value)) setExpr(false);
  }
  const toggle = () => {
    if (expr) {
      // Plain comma lists become entries; an expression can't, so it is cleared (undo brings it back).
      const s = str(value);
      const entries = s.includes('{{') ? [] : s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
      onChange(entries.length ? entries : undefined);
    } else {
      // Providers split text on commas, so the entries keep their meaning.
      const entries = Array.isArray(value) ? value.map(str) : [];
      onChange(entries.length ? entries.join(', ') : undefined);
    }
    setExpr(!expr);
  };
  return (
    <div className="flex flex-col gap-1">
      {expr ? (
        <TemplateInput value={str(value)} onChange={(t) => onChange(t === '' ? undefined : t)} scope={scope} placeholder="{{ table1.selectedRows.pluck('id') }}" />
      ) : (
        <TagInput value={Array.isArray(value) ? value.map(str) : []} onChange={(l) => onChange(l.length ? l : undefined)} placeholder={placeholder ?? 'Add…'} />
      )}
      <button type="button" onClick={toggle} className="cursor-pointer self-start text-[11px] text-accent-300 hover:text-accent-200">
        {expr ? 'Enter values instead' : 'Use an expression'}
      </button>
    </div>
  );
}

export function ProviderFields({ fields, inputs, onChange, scope }: { fields: ProviderField[]; inputs: Record<string, unknown>; onChange: (key: string, v: unknown) => void; scope: Scope }) {
  const one = (f: ProviderField) => (
    <Field key={f.key} label={f.required ? `${f.label} *` : f.label} hint={f.help}>
      <ProviderFieldInput field={f} value={inputs[f.key]} onChange={(v) => onChange(f.key, v)} scope={scope} />
    </Field>
  );
  const basic = fields.filter((f) => !f.advanced);
  const more = fields.filter((f) => f.advanced);
  return (
    <div className="flex flex-col gap-3">
      {basic.map(one)}
      {more.length > 0 && (
        <details className="group rounded-md border border-zinc-800/80 px-2.5 py-1.5">
          <summary className="cursor-pointer text-[11px] font-medium text-zinc-400 select-none">More options ({more.length})</summary>
          <div className="mt-2 flex flex-col gap-3 pb-1">{more.map(one)}</div>
        </details>
      )}
    </div>
  );
}

function pretty(v: unknown, max = 40_000): string {
  let s: string;
  try {
    s = JSON.stringify(v, null, 2) ?? 'undefined';
  } catch {
    s = String(v);
  }
  return s.length > max ? `${s.slice(0, max)}\n… (${(s.length - max).toLocaleString()} more characters)` : s;
}

export function QueryResult({ state }: { state: QueryState | undefined }) {
  if (!state || (state.status === 'idle' && !state.loading))
    return <div className="flex min-h-0 flex-1 items-center justify-center p-4 text-center text-xs text-zinc-500">Run the query to see its result here.</div>;
  const rows = Array.isArray(state.data) ? `${pluralize(state.data.length, 'row')} · ` : '';
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-1.5 text-[11px] text-zinc-400">
        {state.loading ? (
          <Spinner className="size-3" />
        ) : state.status === 'ok' ? (
          <CircleCheck className="size-3.5 text-emerald-400" />
        ) : state.status === 'pending_approval' ? (
          <Hourglass className="size-3.5 text-amber-400" />
        ) : (
          <CircleAlert className="size-3.5 text-rose-400" />
        )}
        <span className="font-medium text-zinc-200">{state.loading ? 'Running…' : state.status === 'pending_approval' ? 'Waiting for approval' : state.status === 'ok' ? 'Success' : 'Failed'}</span>
        {state.durationMs !== null && !state.loading && (
          <span className="flex items-center gap-1">
            <Clock className="size-3" />
            {rows}
            {state.durationMs} ms
          </span>
        )}
        {state.truncated && <span className="text-amber-300">truncated</span>}
        {state.approvalId && (
          <Link className="ml-auto text-accent-300 hover:underline" to={`/app-builder/approvals?id=${state.approvalId}`}>
            Open approvals
          </Link>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {state.error && <div className="m-2 rounded-md bg-rose-500/10 px-2.5 py-2 font-mono text-[11px] whitespace-pre-wrap text-rose-200">{state.error}</div>}
        {state.logs && state.logs.length > 0 && (
          <div className="m-2 rounded-md border border-zinc-800 bg-zinc-950">
            <div className="border-b border-zinc-800 px-2 py-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">console.log</div>
            <pre className="max-h-32 overflow-auto p-2 font-mono text-[11px] whitespace-pre-wrap text-zinc-300">{state.logs.join('\n')}</pre>
          </div>
        )}
        {state.status === 'ok' && <pre className="p-3 font-mono text-[11px] leading-relaxed whitespace-pre text-zinc-300">{pretty(state.data)}</pre>}
      </div>
    </div>
  );
}
