import { clsx } from 'clsx';
import { Braces, ChevronRight, Eye, EyeOff } from 'lucide-react';
import { useRef, useState } from 'react';
import { Field, Input, NumberInput, Select, Textarea, Toggle } from '../../components/form';
import type { ProviderField } from '../../lib/types';
import type { CatalogChannel, Config } from './notifyApi';

export const MASK = '••••••••';
const TEMPLATE_KEYS = new Set(['titleTemplate', 'bodyTemplate', 'payload']);
const ADVANCED_KEYS = new Set(['apiUrl']);

type Control = HTMLInputElement | HTMLTextAreaElement;

const prettyOption = (o: string) => (/^[a-z0-9_-]+$/.test(o) && o.length <= 4 ? o.toUpperCase() : o.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));

/** Client-side required check; the server validates the rest on blur and before saving. */
export function missingField(fields: ProviderField[], config: Config): { field: string; error: string } | null {
  for (const f of fields) {
    const v = config[f.key];
    if (f.required && f.type !== 'boolean' && (v === undefined || v === null || String(v).trim() === '')) return { field: f.key, error: `${f.label} is required` };
  }
  return null;
}

function SecretInput({ id, value, editing, placeholder, onChange, onBlur }: { id: string; value: string; editing: boolean; placeholder?: string; onChange: (v: string) => void; onBlur: () => void }) {
  const [shown, setShown] = useState(false);
  const stored = editing && value === MASK;
  return (
    <div className="relative flex items-center">
      <Input
        id={id}
        type={shown && !stored ? 'text' : 'password'}
        value={value}
        mono
        placeholder={placeholder}
        autoComplete="new-password"
        className="pr-8"
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        onFocus={(e) => {
          if (stored) e.target.select();
        }}
      />
      {!stored && value && (
        <button
          type="button"
          aria-label={shown ? 'Hide value' : 'Show value'}
          title={shown ? 'Hide value' : 'Show value'}
          onClick={() => setShown((s) => !s)}
          className="absolute right-2 flex cursor-pointer text-zinc-500 hover:text-zinc-200 [&_svg]:size-3.5"
        >
          {shown ? <EyeOff /> : <Eye />}
        </button>
      )}
    </div>
  );
}

function FieldControl({
  field: f,
  value: v,
  editing,
  onChange,
  onBlur,
  register,
  onFocusTemplate,
}: {
  field: ProviderField;
  value: unknown;
  editing: boolean;
  onChange: (v: unknown) => void;
  onBlur: () => void;
  register: (key: string, el: Control | null) => void;
  onFocusTemplate: (key: string) => void;
}) {
  const id = `ncf-${f.key}`;
  const text = v === undefined || v === null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v);
  const template = TEMPLATE_KEYS.has(f.key);
  switch (f.type) {
    case 'select':
      return (
        <Select
          id={id}
          value={text}
          onChange={(e) => {
            onChange(e.target.value || undefined);
            setTimeout(onBlur, 0);
          }}
          placeholder={f.required ? undefined : 'Default'}
          options={(f.options ?? []).map((o) => ({ value: o, label: prettyOption(o) }))}
        />
      );
    case 'textarea':
      return (
        <Textarea
          id={id}
          ref={(el) => register(f.key, el)}
          mono
          rows={f.key === 'payload' ? 10 : template ? 5 : 4}
          value={text}
          placeholder={f.placeholder}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          onFocus={() => template && onFocusTemplate(f.key)}
        />
      );
    case 'number':
      return (
        <div onBlur={onBlur}>
          <NumberInput id={id} value={typeof v === 'number' ? v : text ? Number(text) : null} onChange={(n) => onChange(n ?? undefined)} placeholder={f.placeholder} />
        </div>
      );
    case 'password':
      return <SecretInput id={id} value={text} editing={editing} placeholder={f.placeholder} onChange={onChange} onBlur={onBlur} />;
    default:
      return (
        <Input
          id={id}
          ref={(el) => register(f.key, el)}
          type={f.type === 'url' ? 'url' : 'text'}
          value={text}
          mono={f.type === 'url' || template}
          placeholder={f.placeholder ?? (f.type === 'url' ? 'https://' : undefined)}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          onFocus={() => template && onFocusTemplate(f.key)}
        />
      );
  }
}

/** Click-to-insert template variables. */
function VariableChips({ variables, onInsert }: { variables: Array<{ name: string; description: string }>; onInsert: (snippet: string) => void }) {
  return (
    <div className="flex flex-wrap gap-1">
      {variables.map((v) => (
        <button
          key={v.name}
          type="button"
          title={v.description}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onInsert(v.name === 'fieldList' ? '{{#each fieldList}}{{name}}: {{value}}\n{{/each}}' : `{{${v.name}}}`)}
          className="focus-ring cursor-pointer rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-400 transition-colors hover:border-accent-500/40 hover:text-accent-200"
        >
          {v.name}
        </button>
      ))}
    </div>
  );
}

export interface FormProblem {
  field?: string;
  error: string;
}

/** The schema-driven config form for one channel type (fields come from ProviderInfo only). */
export function ConfigForm({
  entry,
  value,
  onChange,
  editing,
  problem,
  onValidate,
  variables,
}: {
  entry: CatalogChannel;
  value: Config;
  onChange: (v: Config) => void;
  editing: boolean;
  /** A field-level error to show (from the server or the required check). */
  problem: FormProblem | null;
  /** Called on blur so the server can validate the whole config. */
  onValidate: () => void;
  variables: Array<{ name: string; description: string }>;
}) {
  const controls = useRef(new Map<string, Control>());
  const [lastTemplate, setLastTemplate] = useState<string>(entry.fields.some((f) => f.key === 'payload') ? 'payload' : 'bodyTemplate');
  const hasTemplates = entry.fields.some((f) => f.key === 'bodyTemplate');
  const main = entry.fields.filter((f) => !ADVANCED_KEYS.has(f.key) && f.key !== 'titleTemplate' && f.key !== 'bodyTemplate');
  const advanced = entry.fields.filter((f) => ADVANCED_KEYS.has(f.key));
  const templates = entry.fields.filter((f) => f.key === 'titleTemplate' || f.key === 'bodyTemplate');
  const filled = (keys: ProviderField[]) => keys.some((f) => String(value[f.key] ?? '').trim());
  const [showAdvanced, setShowAdvanced] = useState(() => filled(advanced) || problem?.field === 'apiUrl');
  const [showTemplates, setShowTemplates] = useState(() => filled(templates));

  const set = (key: string, v: unknown) => {
    const next = { ...value };
    if (v === undefined || v === '') delete next[key];
    else next[key] = v;
    onChange(next);
  };

  const insert = (snippet: string) => {
    const key = lastTemplate;
    const el = controls.current.get(key);
    const current = String(value[key] ?? '');
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? current.length;
    set(key, current.slice(0, start) + snippet + current.slice(end));
    requestAnimationFrame(() => {
      const target = controls.current.get(key);
      if (!target) return;
      target.focus();
      target.setSelectionRange(start + snippet.length, start + snippet.length);
    });
  };

  const render = (f: ProviderField) => {
    const error = problem?.field === f.key ? problem.error : undefined;
    const control = (
      <FieldControl
        field={f}
        value={value[f.key]}
        editing={editing}
        onChange={(v) => set(f.key, v)}
        onBlur={onValidate}
        register={(key, el) => (el ? controls.current.set(key, el) : controls.current.delete(key))}
        onFocusTemplate={setLastTemplate}
      />
    );
    if (f.type === 'boolean')
      return (
        <div key={f.key}>
          <Toggle
            checked={value[f.key] === true || value[f.key] === 'true'}
            onChange={(b) => {
              set(f.key, b || undefined);
              setTimeout(onValidate, 0);
            }}
            label={f.label}
            description={f.help}
          />
        </div>
      );
    const stored = editing && f.type === 'password' && value[f.key] === MASK;
    return (
      <Field key={f.key} htmlFor={`ncf-${f.key}`} label={f.label} required={f.required} error={error} hint={stored ? 'Stored securely. Leave unchanged to keep the current value.' : f.help}>
        {control}
      </Field>
    );
  };

  const disclosure = (open: boolean, toggle: () => void, label: string, hint: string) => (
    <button type="button" onClick={toggle} className="focus-ring flex w-full cursor-pointer items-center gap-1.5 rounded text-left text-xs font-medium text-zinc-400 hover:text-zinc-200">
      <ChevronRight className={clsx('size-3.5 transition-transform', open && 'rotate-90')} />
      {label}
      <span className="font-normal text-zinc-600">{hint}</span>
    </button>
  );

  return (
    <div className="flex flex-col gap-4">
      {main.length ? main.map(render) : <p className="text-xs text-zinc-500">This channel needs no configuration.</p>}
      {entry.fields.some((f) => f.key === 'payload') && (
        <div className="-mt-2 flex flex-col gap-1.5">
          <span className="flex items-center gap-1 text-[11px] text-zinc-500">
            <Braces className="size-3" /> Insert a variable
          </span>
          <VariableChips variables={variables} onInsert={insert} />
        </div>
      )}
      {hasTemplates && (
        <div className="flex flex-col gap-3 rounded-lg border border-zinc-800/80 bg-zinc-950/30 p-3">
          {disclosure(showTemplates || problem?.field === 'titleTemplate' || problem?.field === 'bodyTemplate', () => setShowTemplates((s) => !s), 'Message template', '· optional title and body overrides')}
          {(showTemplates || problem?.field === 'titleTemplate' || problem?.field === 'bodyTemplate') && (
            <>
              {templates.map(render)}
              <div className="flex flex-col gap-1.5">
                <span className="flex items-center gap-1 text-[11px] text-zinc-500">
                  <Braces className="size-3" /> Variables · also {'{{#if resolved}}…{{/if}}'}, {'{{upper severity}}'}, {'{{truncate text 140}}'}, {'{{date now "HH:mm"}}'}
                </span>
                <VariableChips variables={variables} onInsert={insert} />
              </div>
            </>
          )}
        </div>
      )}
      {advanced.length > 0 && (
        <div className="flex flex-col gap-3">
          {disclosure(showAdvanced || problem?.field === 'apiUrl', () => setShowAdvanced((s) => !s), 'Advanced', '· self-hosted or regional API endpoint')}
          {(showAdvanced || problem?.field === 'apiUrl') && advanced.map(render)}
        </div>
      )}
    </div>
  );
}
