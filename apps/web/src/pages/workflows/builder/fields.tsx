// Inputs of the builder inspector: expression and template fields with a data picker, and typed
// controls for every action field type.
import clsx from 'clsx';
import { Braces, Search } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { expressionError, FILTER_DOCS, templateError } from '@shared/workflow-expr';
import {
  ALERT_SEVERITIES,
  CONTEXT_FIELDS,
  INCIDENT_SEVERITY_LEVELS,
  stepTitle,
  TRIGGER_FIELDS,
  type ActionField,
  type WorkflowDefinition,
} from '@shared/workflows';
import { Input, KeyValueEditor, MultiSelect, Select, Textarea, Toggle, type MultiOption } from '../../../components/form';
import { Popover } from '../../../components/overlay';
import { TRIGGER_META } from '../common';
import { useBuilder } from './context';
import { ancestors, outputKeys, stepsBefore } from './tree';

// ------------------------------------------------------------------ data picker

interface DataEntry {
  path: string;
  label?: string;
}

interface DataGroup {
  title: string;
  entries: DataEntry[];
}

const pathOf = (p: string) => p.replace(/\.\*$/, '').replace(/<([a-z]+)>/g, '$1');

/** What a step (or the trigger condition, with `stepId` null) can read. */
export function dataGroups(def: WorkflowDefinition, stepId: string | null): DataGroup[] {
  const t = def.trigger;
  const groups: DataGroup[] = [];
  groups.push({
    title: `Trigger · ${TRIGGER_META[t.type].label}`,
    entries: TRIGGER_FIELDS[t.type].filter((p) => !p.startsWith('trigger.inputs.')).map((p) => ({ path: pathOf(p), label: p.endsWith('.*') ? 'object' : undefined })),
  });
  if (stepId === null) return groups;
  if (t.inputs?.length) groups.push({ title: 'Inputs', entries: t.inputs.map((f) => ({ path: `inputs.${f.key}`, label: f.label })) });
  const chain = ancestors(def.steps, stepId) ?? [];
  if (chain.some((c) => c.step.kind === 'foreach' && c.key === 'body'))
    groups.push({
      title: 'Loop',
      entries: [
        { path: 'item', label: 'current item' },
        { path: 'index', label: 'position, from 0' },
      ],
    });
  if (chain.some((c) => c.key === 'error'))
    groups.push({
      title: 'Error',
      entries: [{ path: 'error.message', label: 'what went wrong' }, { path: 'error.stepId', label: 'failed step' }, { path: 'error.status' }],
    });
  for (const s of stepsBefore(def.steps, stepId) ?? []) {
    groups.push({
      title: `${stepTitle(s)} · ${s.id}`,
      entries: [...outputKeys(s).map((k) => ({ path: `steps.${s.id}.output.${k}` })), { path: `steps.${s.id}.output`, label: 'whole output' }, { path: `steps.${s.id}.status`, label: 'status' }],
    });
  }
  groups.push({ title: 'Run', entries: CONTEXT_FIELDS.filter((p) => !p.startsWith('inputs.')).map((p) => ({ path: p })) });
  return groups;
}

export function DataPicker({ stepId, onPick }: { stepId: string | null; onPick: (path: string) => void }) {
  const { def } = useBuilder();
  const [q, setQ] = useState('');
  const groups = useMemo(() => dataGroups(def, stepId), [def, stepId]);
  const needle = q.trim().toLowerCase();
  const shown = needle
    ? groups
        .map((g) => ({ ...g, entries: g.title.toLowerCase().includes(needle) ? g.entries : g.entries.filter((e) => e.path.toLowerCase().includes(needle) || e.label?.toLowerCase().includes(needle)) }))
        .filter((g) => g.entries.length)
    : groups;
  return (
    <Popover
      align="right"
      width="w-80"
      className="p-0!"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          title="Insert data from the trigger or earlier steps"
          aria-label="Insert data"
          onMouseDown={(e) => e.preventDefault()}
          onClick={toggle}
          className={clsx('focus-ring grid size-6 cursor-pointer place-items-center rounded text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-accent-300', open && 'bg-zinc-800 text-accent-300')}
        >
          <Braces className="size-3.5" />
        </button>
      )}
    >
      {(close) => (
        <div className="flex max-h-[26rem] flex-col">
          <div className="relative border-b border-zinc-800 p-2">
            <Search className="pointer-events-none absolute top-1/2 left-4 size-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search data…"
              className="h-7 w-full rounded-md bg-zinc-950/60 pr-2 pl-7 text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:ring-1 focus:ring-accent-500/50"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {shown.map((g) => (
              <div key={g.title} className="mb-1">
                <div className="truncate px-2 pt-1.5 pb-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{g.title}</div>
                {g.entries.map((e) => (
                  <button
                    key={e.path}
                    type="button"
                    onClick={() => {
                      onPick(e.path);
                      setQ('');
                      close();
                    }}
                    className="flex w-full cursor-pointer items-baseline justify-between gap-3 rounded px-2 py-1 text-left hover:bg-zinc-800"
                  >
                    <span className="truncate font-mono text-[11px] text-zinc-200">{e.path}</span>
                    {e.label && <span className="shrink-0 text-[11px] text-zinc-500">{e.label}</span>}
                  </button>
                ))}
              </div>
            ))}
            {!shown.length && <p className="px-2 py-6 text-center text-xs text-zinc-500">Nothing matches “{q}”</p>}
          </div>
          <details className="border-t border-zinc-800 px-3 py-2 text-xs">
            <summary className="cursor-pointer text-zinc-400 select-none hover:text-zinc-200">Filters and functions</summary>
            <dl className="mt-2 flex max-h-40 flex-col gap-1.5 overflow-y-auto pr-1">
              {FILTER_DOCS.map(([name, help]) => (
                <div key={name}>
                  <dt className="font-mono text-[11px] text-zinc-200">{name}</dt>
                  <dd className="text-[11px] text-zinc-500">{help}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">
              Chain with a pipe: <code className="font-mono text-zinc-300">{'{{ trigger.alert.summary | upper }}'}</code>
            </p>
          </details>
        </div>
      )}
    </Popover>
  );
}

// ------------------------------------------------------------------ template and expression inputs

/**
 * A text field that accepts `{{ … }}` templates (mode "template") or a bare expression such as
 * `trigger.alert.severity == 'critical'` (mode "expression"), with inline syntax errors.
 */
export function TemplateInput({
  value,
  onChange,
  stepId,
  mode = 'template',
  multiline,
  rows = 3,
  placeholder,
  mono = true,
  suggestions,
  id,
  onBlur,
}: {
  value: string;
  onChange: (v: string) => void;
  /** The step being edited (for the data picker); null for the trigger condition. */
  stepId: string | null;
  mode?: 'template' | 'expression';
  multiline?: boolean;
  rows?: number;
  placeholder?: string;
  mono?: boolean;
  suggestions?: string[];
  id?: string;
  onBlur?: () => void;
}) {
  const ref = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const uid = useId();
  const listId = suggestions?.length ? uid : undefined;
  const error = useMemo(() => {
    if (!value.trim()) return null;
    return mode === 'expression' && !value.includes('{{') ? expressionError(value) : templateError(value);
  }, [value, mode]);

  const insert = (path: string) => {
    const el = ref.current;
    const text = mode === 'expression' && !value.includes('{{') ? path : `{{${path}}}`;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    onChange(value.slice(0, start) + text + value.slice(end));
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const pos = start + text.length;
      el.setSelectionRange(pos, pos);
    });
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="relative">
        {multiline ? (
          <Textarea
            id={id}
            ref={(el) => {
              ref.current = el;
            }}
            value={value}
            rows={rows}
            mono={mono}
            placeholder={placeholder}
            onChange={(e) => onChange(e.target.value)}
            onBlur={onBlur}
            spellCheck={false}
            className={clsx('pr-9', error && 'border-rose-500/60')}
          />
        ) : (
          <Input
            id={id}
            ref={(el) => {
              ref.current = el;
            }}
            value={value}
            mono={mono}
            placeholder={placeholder}
            list={listId}
            onChange={(e) => onChange(e.target.value)}
            onBlur={onBlur}
            spellCheck={false}
            className={clsx('pr-9', error && 'border-rose-500/60')}
          />
        )}
        <div className="absolute top-1 right-1">
          <DataPicker stepId={stepId} onPick={insert} />
        </div>
        {listId && (
          <datalist id={listId}>
            {suggestions!.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        )}
      </div>
      {error && <p className="text-[11px] leading-snug text-rose-400">{error}</p>}
    </div>
  );
}

// ------------------------------------------------------------------ small typed inputs

const UNITS = [
  { value: 's', label: 'seconds', sec: 1 },
  { value: 'm', label: 'minutes', sec: 60 },
  { value: 'h', label: 'hours', sec: 3600 },
  { value: 'd', label: 'days', sec: 86400 },
] as const;

/** A duration in seconds, edited as a number and a unit. */
export function DurationInput({ seconds, onChange, placeholder }: { seconds: number | undefined; onChange: (s: number | undefined) => void; placeholder?: string }) {
  const best = [...UNITS].reverse().find((u) => seconds !== undefined && seconds >= u.sec && seconds % u.sec === 0) ?? UNITS[1];
  const [unit, setUnit] = useState<string>(seconds === undefined ? 'm' : best.value);
  const sec = UNITS.find((u) => u.value === unit)?.sec ?? 60;
  const shown = seconds === undefined ? '' : String(Math.round((seconds / sec) * 1000) / 1000);
  return (
    <div className="flex gap-2">
      <Input
        type="number"
        min={0}
        value={shown}
        placeholder={placeholder}
        onChange={(e) => {
          const n = e.target.value === '' ? undefined : Number(e.target.value);
          onChange(n === undefined || !Number.isFinite(n) ? undefined : Math.round(n * sec * 100) / 100);
        }}
        className="min-w-0 flex-1"
      />
      <Select
        value={unit}
        onChange={(e) => setUnit(e.target.value)}
        options={UNITS.map((u) => ({ value: u.value, label: u.label }))}
        className="w-28"
      />
    </div>
  );
}

/** A list of strings, one per line (templates allowed). */
export function LinesInput({ value, onChange, placeholder, rows = 3 }: { value: unknown; onChange: (v: string[]) => void; placeholder?: string; rows?: number }) {
  const [text, setText] = useState(() => (Array.isArray(value) ? value.map(String).join('\n') : typeof value === 'string' ? value : ''));
  return (
    <Textarea
      mono
      rows={rows}
      value={text}
      placeholder={placeholder ?? 'One per line'}
      spellCheck={false}
      onChange={(e) => {
        setText(e.target.value);
        onChange(
          e.target.value
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
        );
      }}
    />
  );
}

/** JSON (stored parsed) or, when it doesn't parse, plain text. */
export function JsonInput({ value, onChange, placeholder }: { value: unknown; onChange: (v: unknown) => void; placeholder?: string }) {
  const [text, setText] = useState(() => (value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
  const t = text.trim();
  let note: { ok: boolean; msg: string } | null = null;
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      JSON.parse(t);
      note = { ok: true, msg: 'Valid JSON · sent as application/json' };
    } catch (err) {
      note = { ok: false, msg: `Not valid JSON yet (${(err as Error).message.replace(/^JSON\.parse: /, '')}); it will be sent as text` };
    }
  } else if (t) note = { ok: true, msg: 'Sent as text' };
  return (
    <div className="flex flex-col gap-1">
      <Textarea
        mono
        rows={Math.min(14, Math.max(4, text.split('\n').length + 1))}
        value={text}
        placeholder={placeholder ?? '{ "key": "{{trigger.alert.id}}" }'}
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          const s = e.target.value.trim();
          if (!s) return onChange(undefined);
          if (s.startsWith('{') || s.startsWith('[')) {
            try {
              return onChange(JSON.parse(s));
            } catch {
              /* keep the text until it parses */
            }
          }
          onChange(e.target.value);
        }}
      />
      {note && <p className={clsx('text-[11px]', note.ok ? 'text-zinc-500' : 'text-amber-400')}>{note.msg}</p>}
    </div>
  );
}

/** A row of toggle chips for picking several values (events, severities, states). */
export function ChipChoice({ options, value, onChange, emptyLabel }: { options: readonly string[]; value: string[] | undefined; onChange: (v: string[]) => void; emptyLabel?: string }) {
  const set = new Set(value ?? []);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {options.map((o) => {
        const on = set.has(o);
        return (
          <button
            key={o}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(on ? (value ?? []).filter((x) => x !== o) : options.filter((x) => x === o || set.has(x)))}
            className={clsx(
              'focus-ring h-7 cursor-pointer rounded-md border px-2.5 text-xs font-medium capitalize transition-colors',
              on ? 'border-accent-500/60 bg-accent-500/15 text-accent-200' : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
            )}
          >
            {o}
          </button>
        );
      })}
      {emptyLabel && !set.size && <span className="text-[11px] text-zinc-500">{emptyLabel}</span>}
    </div>
  );
}

// ------------------------------------------------------------------ action fields

const numberish = (s: string): unknown => {
  const t = s.trim();
  if (!t) return undefined;
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : s;
};

/** One input of an action step, rendered by field type. */
export function ActionFieldInput({ field, value, onChange, stepId }: { field: ActionField; value: unknown; onChange: (v: unknown) => void; stepId: string }) {
  const { def, options } = useBuilder();
  const t = def.trigger.type;
  const str = value === undefined || value === null ? '' : typeof value === 'string' ? value : typeof value === 'number' ? String(value) : JSON.stringify(value);
  const ids = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : []);
  const triggerService = t === 'alert' || t === 'monitor' ? [{ value: '{{trigger.service.id}}', label: 'Service of the trigger', group: 'From the trigger' }] : [];
  const triggerMonitor = t === 'monitor' || t === 'alert' ? [{ value: '{{trigger.monitor.id}}', label: 'Monitor of the trigger', group: 'From the trigger' }] : [];
  const svc: MultiOption[] = [...triggerService, ...(options?.services ?? []).map((s) => ({ value: s.id, label: s.name, group: 'Services' }))];
  const mons: MultiOption[] = [...triggerMonitor, ...(options?.monitors ?? []).map((m) => ({ value: m.id, label: m.name, hint: m.type, group: 'Monitors' }))];

  switch (field.type) {
    case 'string':
      return <TemplateInput value={str} onChange={(v) => onChange(v === '' ? undefined : v)} stepId={stepId} placeholder={field.placeholder} suggestions={field.key === 'service' ? options?.serviceNames : undefined} />;
    case 'text':
      return <TemplateInput value={str} onChange={(v) => onChange(v === '' ? undefined : v)} stepId={stepId} placeholder={field.placeholder} multiline mono={false} />;
    case 'number':
      return <TemplateInput value={str} onChange={(v) => onChange(numberish(v))} stepId={stepId} placeholder={field.placeholder ?? (field.default !== undefined ? String(field.default) : undefined)} />;
    case 'boolean':
      return <Toggle checked={value === undefined ? Boolean(field.default) : value === true || value === 'true'} onChange={onChange} size="sm" ariaLabel={field.label} />;
    case 'select': {
      const opts = field.options ?? [];
      const custom = str && !opts.some((o) => o.value === str) ? [{ value: str, label: str }] : [];
      return <Select value={str} onChange={(e) => onChange(e.target.value || undefined)} options={[...opts, ...custom]} placeholder={field.required ? undefined : 'Default'} />;
    }
    case 'severity':
    case 'incident-severity': {
      const levels: readonly string[] = field.type === 'severity' ? ALERT_SEVERITIES : INCIDENT_SEVERITY_LEVELS;
      const fromTrigger = field.type === 'severity' ? (t === 'alert' ? '{{trigger.alert.severity}}' : null) : t === 'incident' ? '{{trigger.incident.severity}}' : null;
      const opts = [...(fromTrigger ? [{ value: fromTrigger, label: 'Same as the trigger' }] : []), ...levels.map((l) => ({ value: l, label: l }))];
      if (str && !opts.some((o) => o.value === str)) opts.push({ value: str, label: str });
      return <Select value={str} onChange={(e) => onChange(e.target.value || undefined)} options={opts} placeholder="Default" />;
    }
    case 'json':
      return <JsonInput value={value} onChange={onChange} placeholder={field.placeholder} />;
    case 'keyvalue':
      return <KeyValueEditor value={value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {}} onChange={(v) => onChange(Object.keys(v).length ? v : undefined)} valuePlaceholder="Value or {{template}}" />;
    case 'list':
      return <LinesInput value={value} onChange={(v) => onChange(v.length ? v : undefined)} placeholder={field.placeholder} />;
    case 'channels':
      return (
        <MultiSelect
          value={ids(value)}
          onChange={(v) => onChange(v)}
          options={(options?.channels ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
          placeholder="Choose channels…"
          emptyText="No notification channels yet"
        />
      );
    case 'service':
      return <MultiSelect single value={ids(value)} onChange={(v) => onChange(v[0])} options={svc} placeholder="Choose a service…" />;
    case 'services':
      return <MultiSelect value={ids(value)} onChange={(v) => onChange(v)} options={svc} placeholder="Choose services…" />;
    case 'users':
      return <MultiSelect value={ids(value)} onChange={(v) => onChange(v)} options={(options?.users ?? []).map((u) => ({ value: u.id, label: u.name, hint: u.email }))} placeholder="Choose people…" />;
    case 'monitor':
      return <MultiSelect single value={ids(value)} onChange={(v) => onChange(v[0])} options={mons} placeholder="Choose a monitor…" />;
    case 'monitors':
      return <MultiSelect value={ids(value)} onChange={(v) => onChange(v)} options={mons} placeholder="Choose monitors…" />;
    case 'schedules':
      return (
        <MultiSelect
          value={ids(value)}
          onChange={(v) => onChange(v)}
          options={(options?.schedules ?? []).map((s) => ({ value: s.id, label: s.name }))}
          placeholder="All schedules"
          emptyText="No schedules yet"
        />
      );
  }
}
