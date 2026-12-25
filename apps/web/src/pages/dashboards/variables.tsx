// Template variables: the `$name: value` pickers above the grid, and the editor for the variable list.
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Check, ChevronDown, Plus, RotateCcw, Search, Trash2, Variable } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ALL_VALUES, DASHBOARD_LIMITS, METRIC_NAME_RE, VARIABLE_NAME_RE, type TemplateVariable, type VariableValues } from '@shared/dashboards';
import { QUERY_SOURCES, type QuerySource } from '@shared/query';
import { Field, Input, Select } from '../../components/form';
import { Modal, Popover } from '../../components/overlay';
import { Button, IconButton, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { formatCompact, pluralize } from '../../lib/format';
import { useDebounced } from '../../lib/hooks';
import { useVariableValues } from './api';
import { SOURCE_LABEL, type Range } from './lib';

const MINUTE = 60_000;
const isAll = (value: string) => !value || value === ALL_VALUES;

export function VariableBar({
  variables,
  values,
  range,
  onChange,
  onEdit,
  className,
}: {
  variables: TemplateVariable[];
  values: VariableValues;
  range: Range;
  onChange: (patch: VariableValues) => void;
  /** Shown in edit mode: opens the variable editor. */
  onEdit?: () => void;
  className?: string;
}) {
  if (!variables.length && !onEdit) return null;
  const changed = variables.filter((v) => (values[v.name] ?? v.default) !== v.default);
  return (
    <div className={clsx('flex flex-wrap items-center gap-2', className)}>
      {variables.map((v) => (
        <VariablePicker key={v.name} variable={v} value={values[v.name] ?? v.default} range={range} onSelect={(value) => onChange({ [v.name]: value })} />
      ))}
      {changed.length > 0 && (
        <Button size="xs" variant="ghost" icon={<RotateCcw />} onClick={() => onChange(Object.fromEntries(changed.map((v) => [v.name, ''])))} className="text-zinc-500">
          Reset
        </Button>
      )}
      {onEdit && (
        <Button size="sm" variant="ghost" icon={<Variable />} onClick={onEdit} className="text-zinc-400">
          {variables.length ? 'Edit variables' : 'Add variables'}
        </Button>
      )}
    </div>
  );
}

export function VariablePicker({ variable, value, range, onSelect }: { variable: TemplateVariable; value: string; range: Range; onSelect: (value: string) => void }) {
  const all = isAll(value);
  return (
    <Popover
      width="w-72"
      className="p-0"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-haspopup="listbox"
          title={`$${variable.name}: ${variable.source} ${variable.tag}`}
          className={clsx(
            'focus-ring inline-flex h-7 max-w-72 cursor-pointer items-center gap-1.5 rounded-md border pr-1.5 pl-2 text-xs transition-colors',
            open ? 'border-accent-500/60 bg-zinc-800' : 'border-zinc-800 bg-zinc-900/70 hover:border-zinc-700 hover:bg-zinc-800/60',
          )}
        >
          <span className="font-mono text-[11px] text-accent-300">${variable.name}</span>
          <span className={clsx('truncate', all ? 'text-zinc-400' : 'font-medium text-zinc-100')}>{all ? 'All' : value}</span>
          <ChevronDown className="size-3.5 shrink-0 text-zinc-500" />
        </button>
      )}
    >
      {(close) => (
        <VariableOptions
          variable={variable}
          value={value}
          range={range}
          onSelect={(v) => {
            onSelect(v);
            close();
          }}
        />
      )}
    </Popover>
  );
}

interface Option {
  value: string;
  label: string;
  count?: number;
  custom?: boolean;
}

function VariableOptions({ variable, value, range, onSelect }: { variable: TemplateVariable; value: string; range: Range; onSelect: (value: string) => void }) {
  const [search, setSearch] = useState('');
  const text = search.trim();
  const q = useDebounced(text, 200);
  const res = useVariableValues({
    source: variable.source,
    tag: variable.tag,
    ...(variable.metric ? { metric: variable.metric } : {}),
    ...(q ? { q } : {}),
    from: Math.floor(range.from / MINUTE) * MINUTE,
    to: Math.ceil(range.to / MINUTE) * MINUTE,
  });
  const list = res.data?.values ?? [];
  const options = useMemo<Option[]>(() => {
    const out: Option[] = [];
    if (!text || 'all'.includes(text.toLowerCase()) || text === ALL_VALUES) out.push({ value: ALL_VALUES, label: 'All' });
    if (text && text !== ALL_VALUES && !list.some((v) => v.value === text)) out.push({ value: text, label: `Use “${text}”`, custom: true });
    for (const v of list) out.push({ value: v.value, label: v.value, count: v.count });
    return out;
  }, [list, text]);
  const [active, setActive] = useState(0);
  useEffect(() => setActive(0), [text]);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = options.length;
      if (n) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const o = options[active];
      if (o) onSelect(o.value);
    }
  };

  const selected = (o: Option) => (o.value === ALL_VALUES ? isAll(value) : o.value === value);
  return (
    <div className="flex max-h-[22rem] flex-col">
      <div className="border-b border-zinc-800 p-2">
        <Input
          autoFocus
          inputSize="sm"
          leading={<Search />}
          placeholder={`Filter ${variable.tag} values…`}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={onKey}
          aria-label={`Values of $${variable.name}`}
        />
      </div>
      <div ref={listRef} role="listbox" aria-label={`$${variable.name}`} className="min-h-0 flex-1 overflow-y-auto p-1">
        {options.map((o, i) => (
          <button
            key={`${o.custom ? 'custom' : 'value'}:${o.value}`}
            type="button"
            role="option"
            data-index={i}
            aria-selected={selected(o)}
            onMouseMove={() => setActive(i)}
            onClick={() => onSelect(o.value)}
            className={clsx('flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-xs', i === active ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-300')}
          >
            <Check className={clsx('size-3.5 shrink-0 text-accent-300', !selected(o) && 'invisible')} />
            <span className={clsx('min-w-0 flex-1 truncate', o.custom && 'text-accent-200')}>{o.label}</span>
            {o.value === variable.default && <span className="text-[10px] text-zinc-500">default</span>}
            {o.count !== undefined && <span className="tabular text-[10px] text-zinc-500">{formatCompact(o.count)}</span>}
          </button>
        ))}
        {res.isLoading && (
          <div className="flex justify-center py-3">
            <Spinner />
          </div>
        )}
        {res.isError && <p className="px-2 py-2 text-[11px] text-rose-300">{errorMessage(res.error)}</p>}
        {!res.isLoading && !res.isError && !list.length && <p className="px-2 py-2 text-[11px] text-zinc-500">{q ? 'No matching values' : 'No values seen in this time range'}</p>}
      </div>
      <div className="border-t border-zinc-800 px-3 py-1.5 text-[10px] text-zinc-500">
        {SOURCE_LABEL[variable.source]} · <span className="font-mono">{variable.tag}</span>
        {variable.metric && (
          <>
            {' '}
            on <span className="font-mono">{variable.metric}</span>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- editor

interface Row {
  key: number;
  /** The name when the editor opened, to carry renames over to the widgets. */
  original: string | null;
  name: string;
  source: QuerySource;
  tag: string;
  metric: string;
  default: string;
}

const FIELD_RE = /^@?[A-Za-z_][\w.\-/@]*$/;

function rowErrors(rows: Row[]): Array<Partial<Record<'name' | 'tag' | 'metric', string>>> {
  return rows.map((r) => {
    const e: Partial<Record<'name' | 'tag' | 'metric', string>> = {};
    if (!VARIABLE_NAME_RE.test(r.name)) e.name = 'Lowercase letters, digits and _, starting with a letter';
    else if (rows.some((o) => o !== r && o.name === r.name)) e.name = 'Already used by another variable';
    if (!r.tag.trim()) e.tag = 'Required';
    else if (r.source !== 'metrics' && !FIELD_RE.test(r.tag.trim())) e.tag = 'Not a valid field name';
    if (r.source === 'metrics' && r.metric.trim() && !METRIC_NAME_RE.test(r.metric.trim())) e.metric = 'Not a valid metric name';
    return e;
  });
}

function nextName(rows: Row[]): string {
  for (const n of ['env', 'service', 'host', 'region']) if (!rows.some((r) => r.name === n)) return n;
  for (let i = 1; ; i++) if (!rows.some((r) => r.name === `var${i}`)) return `var${i}`;
}

export function VariableEditor({
  variables,
  usage,
  onClose,
  onApply,
}: {
  variables: TemplateVariable[];
  /** Widgets referencing each variable. */
  usage: Map<string, number>;
  onClose: () => void;
  /** New variables and the renames (old name → new name) to apply to widget queries. */
  onApply: (variables: TemplateVariable[], renames: Record<string, string>) => void;
}) {
  const seq = useRef(0);
  const [rows, setRows] = useState<Row[]>(() =>
    variables.map((v) => ({ key: seq.current++, original: v.name, name: v.name, source: v.source, tag: v.tag, metric: v.metric ?? '', default: v.default })),
  );
  const [touched, setTouched] = useState(false);
  const errors = rowErrors(rows);
  const invalid = errors.some((e) => Object.keys(e).length > 0);
  const patch = (key: number, p: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const move = (i: number, d: number) =>
    setRows((rs) => {
      const next = [...rs];
      const [r] = next.splice(i, 1);
      next.splice(i + d, 0, r!);
      return next;
    });
  const add = () => {
    const name = nextName(rows);
    setRows((rs) => [...rs, { key: seq.current++, original: null, name, source: 'metrics', tag: name, metric: '', default: ALL_VALUES }]);
  };
  const removed = variables.filter((v) => !rows.some((r) => r.original === v.name)).filter((v) => usage.get(v.name));

  const apply = () => {
    setTouched(true);
    if (invalid) return;
    const renames: Record<string, string> = {};
    for (const r of rows) if (r.original && r.original !== r.name) renames[r.original] = r.name;
    onApply(
      rows.map((r) => ({
        name: r.name,
        source: r.source,
        tag: r.tag.trim(),
        ...(r.source === 'metrics' && r.metric.trim() ? { metric: r.metric.trim() } : {}),
        default: r.default.trim() || ALL_VALUES,
      })),
      renames,
    );
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Variable className="size-4" />}
      title="Template variables"
      description="Reference a variable as $name in queries, titles and notes, e.g. {env:$env} in a metric filter or service:$service in a log search. “*” selects every value."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={apply} disabled={touched && invalid}>
            Apply
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {rows.length === 0 && <p className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-xs text-zinc-500">No variables yet.</p>}
        {rows.map((r, i) => {
          const e = touched ? errors[i]! : {};
          const used = r.original ? (usage.get(r.original) ?? 0) : 0;
          return (
            <div key={r.key} className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
              <div className="grid gap-3 sm:grid-cols-[minmax(0,9rem)_minmax(0,8rem)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,7rem)_auto]">
                <Field label="Name" error={e.name}>
                  <Input inputSize="sm" mono leading={<span className="font-mono text-xs">$</span>} value={r.name} onChange={(ev) => patch(r.key, { name: ev.target.value.trim() })} aria-label="Variable name" />
                </Field>
                <Field label="Source">
                  <Select
                    inputSize="sm"
                    value={r.source}
                    onChange={(ev) => patch(r.key, { source: ev.target.value as QuerySource })}
                    options={QUERY_SOURCES.map((s) => ({ value: s, label: SOURCE_LABEL[s] }))}
                  />
                </Field>
                <Field label={r.source === 'metrics' ? 'Tag' : 'Field'} error={e.tag}>
                  <Input inputSize="sm" mono placeholder={r.source === 'metrics' ? 'host' : 'service'} value={r.tag} onChange={(ev) => patch(r.key, { tag: ev.target.value })} />
                </Field>
                <Field label="Metric" error={e.metric} hint={r.source === 'metrics' ? undefined : 'Metrics only'}>
                  <Input
                    inputSize="sm"
                    mono
                    placeholder={r.source === 'metrics' ? 'any metric' : '—'}
                    disabled={r.source !== 'metrics'}
                    value={r.source === 'metrics' ? r.metric : ''}
                    onChange={(ev) => patch(r.key, { metric: ev.target.value })}
                  />
                </Field>
                <Field label="Default">
                  <Input inputSize="sm" mono placeholder="*" value={r.default} onChange={(ev) => patch(r.key, { default: ev.target.value })} />
                </Field>
                <div className="flex items-end gap-0.5 pb-0.5">
                  <IconButton size="sm" label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                    <ArrowUp />
                  </IconButton>
                  <IconButton size="sm" label="Move down" disabled={i === rows.length - 1} onClick={() => move(i, 1)}>
                    <ArrowDown />
                  </IconButton>
                  <IconButton size="sm" label="Remove variable" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}>
                    <Trash2 />
                  </IconButton>
                </div>
              </div>
              {used > 0 && (
                <p className="mt-2 text-[11px] text-zinc-500">
                  Used by {pluralize(used, 'widget')}
                  {r.original !== r.name && VARIABLE_NAME_RE.test(r.name) && (
                    <>
                      {' '}
                      — <span className="font-mono">${r.original}</span> becomes <span className="font-mono text-accent-300">${r.name}</span> in them
                    </>
                  )}
                </p>
              )}
            </div>
          );
        })}
        {removed.length > 0 && (
          <p className="rounded-md border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-xs text-amber-200">
            {removed.map((v) => `$${v.name}`).join(', ')} {removed.length === 1 ? 'is' : 'are'} still referenced by widgets; those references will no longer be replaced.
          </p>
        )}
        <Button size="sm" icon={<Plus />} onClick={add} disabled={rows.length >= DASHBOARD_LIMITS.variables}>
          Add variable
        </Button>
      </div>
    </Modal>
  );
}
