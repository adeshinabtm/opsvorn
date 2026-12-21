// The bottom panel's State tab: state variables, a browsable view of everything templates can read,
// and the function reference.
import { renameEntity, renameError } from '@shared/appbuilder-edit';
import { FUNCTION_DOCS, type Scope } from '@shared/appbuilder-expr';
import { clsx } from 'clsx';
import { Plus, RotateCcw, Trash2, Variable } from 'lucide-react';
import { useState } from 'react';
import { Field, Input, SearchInput } from '../../../components/form';
import { Button, IconButton } from '../../../components/ui';
import { shortJson } from '../common';
import type { AppRuntime } from '../runtime/store';
import { RenameInput } from './Inspector';
import { addStateVar, patchStateVar, removeStateVar } from './ops';
import { JsonInput } from './PropEditors';
import type { EditorState } from './useEditor';

const MAX_ITEMS = 60;

function kindLabel(v: unknown): string {
  if (Array.isArray(v)) return `array(${v.length})`;
  if (v === null) return 'null';
  if (typeof v === 'object') return `{${Object.keys(v as object).length}}`;
  return typeof v;
}

function Node({ name, value, path, depth }: { name: string; value: unknown; path: string; depth: number }) {
  const nested = value !== null && typeof value === 'object';
  if (!nested)
    return (
      <div className="flex gap-2 py-px pl-4 font-mono text-[11px]" title={path}>
        <span className="shrink-0 text-accent-200">{name}</span>
        <span className="truncate text-zinc-400">{value === undefined ? 'undefined' : JSON.stringify(value)}</span>
      </div>
    );
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value as Record<string, unknown>);
  return (
    <details open={depth === 0 && entries.length < 12} className="pl-1 font-mono text-[11px]">
      <summary className="cursor-pointer py-px text-zinc-300 select-none" title={path}>
        <span className="text-accent-200">{name}</span> <span className="text-zinc-500">{kindLabel(value)}</span>
      </summary>
      <div className="ml-2 border-l border-zinc-800 pl-1">
        {depth > 6 ? (
          <div className="pl-4 text-zinc-500">{shortJson(value, 200)}</div>
        ) : (
          entries.slice(0, MAX_ITEMS).map(([k, v]) => <Node key={k} name={k} value={v} path={Array.isArray(value) ? `${path}[${k}]` : `${path}.${k}`} depth={depth + 1} />)
        )}
        {entries.length > MAX_ITEMS && <div className="pl-4 text-zinc-500">… {entries.length - MAX_ITEMS} more</div>}
      </div>
    </details>
  );
}

/** Everything `{{ }}` can read, as a tree. */
export function ScopeTree({ scope }: { scope: Scope }) {
  const [q, setQ] = useState('');
  const names = Object.keys(scope)
    .filter((k) => !q || k.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => a.localeCompare(b));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-zinc-800 p-2">
        <SearchInput value={q} onChange={setQ} placeholder="Filter names…" className="sm:w-full!" />
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-2">
        {names.map((k) => (
          <Node key={k} name={k} value={scope[k]} path={k} depth={0} />
        ))}
      </div>
    </div>
  );
}

/** The expression library, grouped, for writing templates. */
export function FunctionReference() {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const docs = FUNCTION_DOCS.filter((d) => !needle || `${d.group} ${d.signature} ${d.description}`.toLowerCase().includes(needle));
  const groups = [...new Set(docs.map((d) => d.group))];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-zinc-800 p-2">
        <SearchInput value={q} onChange={setQ} placeholder="Filter functions…" className="sm:w-full!" />
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-2 text-[11px]">
        <p className="mb-2 text-zinc-500">
          Call them as <code className="text-zinc-300">fn(x, a)</code>, <code className="text-zinc-300">x.fn(a)</code> or <code className="text-zinc-300">x | fn(a)</code>; list helpers take a lambda such as{' '}
          <code className="text-zinc-300">r =&gt; r.ms &gt; 500</code>.
        </p>
        {groups.map((g) => (
          <div key={g} className="mb-2">
            <div className="mb-0.5 font-semibold text-zinc-400">{g}</div>
            {docs
              .filter((d) => d.group === g)
              .map((d) => (
                <div key={d.signature} className="py-0.5">
                  <div className="font-mono text-accent-200">{d.signature}</div>
                  <div className="text-zinc-500">{d.description}</div>
                </div>
              ))}
          </div>
        ))}
        {!docs.length && <div className="text-zinc-500">No function matches.</div>}
      </div>
    </div>
  );
}

export function StatePanel({ ed, rt, scope }: { ed: EditorState; rt: AppRuntime; scope: Scope }) {
  const vars = ed.def.state;
  const [side, setSide] = useState<'names' | 'functions'>('names');
  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col border-r border-zinc-800">
        <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-1.5">
          <span className="text-xs font-medium text-zinc-300">Variables</span>
          <div className="ml-auto flex gap-1">
            <Button size="xs" variant="ghost" icon={<RotateCcw />} disabled={!vars.length} onClick={() => (rt.initState(), rt.emit())}>
              Reset values
            </Button>
            <Button size="xs" variant="secondary" icon={<Plus />} onClick={() => ed.apply((d) => addStateVar(d).def)}>
              Variable
            </Button>
          </div>
        </div>
        <div className="@container min-h-0 flex-1 overflow-y-auto p-3">
          {!vars.length && (
            <div className="flex flex-col items-center gap-2 py-8 text-center text-xs text-zinc-500">
              <Variable className="size-5 text-zinc-600" />
              No state variables yet.
            </div>
          )}
          <div className="flex flex-col gap-2">
            {vars.map((s) => (
              <div key={s.name} className="relative grid items-start gap-2 rounded-lg border border-zinc-800/80 p-2 pr-10 @lg:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_minmax(0,1fr)]">
                <Field label="Name">
                  <RenameInput value={s.name} error={(to) => renameError(ed.def, 'state', s.name, to)} onRename={(to) => (ed.apply((d) => renameEntity(d, 'state', s.name, to)), true)} />
                </Field>
                <Field label="Initial value (JSON or template string)">
                  <JsonInput value={s.initial ?? null} rows={2} onChange={(initial) => ed.apply((d) => patchStateVar(d, s.name, { initial }), `state:${s.name}:initial`)} />
                </Field>
                <div className="flex flex-col gap-2">
                  <Field label="Description">
                    <Input inputSize="sm" value={s.description ?? ''} onChange={(e) => ed.apply((d) => patchStateVar(d, s.name, { description: e.target.value || undefined }), `state:${s.name}:desc`)} />
                  </Field>
                  <div className="truncate font-mono text-[11px] text-zinc-400" title="Current value">
                    = {shortJson(rt.state[s.name], 120) || 'null'}
                  </div>
                </div>
                <IconButton size="sm" label={`Delete ${s.name}`} className="absolute top-1.5 right-1.5" onClick={() => ed.apply((d) => removeStateVar(d, s.name))}>
                  <Trash2 />
                </IconButton>
              </div>
            ))}
          </div>
          <p className="mx-auto mt-3 max-w-md text-center text-[11px] text-zinc-500">
            Variables hold values that events set with “Set state”; read them as <code className="text-zinc-400">{'{{ state.name }}'}</code>.
          </p>
        </div>
      </div>
      <div className="flex w-[38%] min-w-[260px] flex-col">
        <div className="flex gap-1 border-b border-zinc-800 px-2 py-1" role="tablist" aria-label="Reference">
          {(
            [
              ['names', 'Names'],
              ['functions', 'Functions'],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={side === v}
              onClick={() => setSide(v)}
              className={clsx('cursor-pointer rounded-md px-2 py-0.5 text-xs font-medium', side === v ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-400 hover:text-zinc-200')}
            >
              {label}
            </button>
          ))}
        </div>
        {side === 'names' ? <ScopeTree scope={scope} /> : <FunctionReference />}
      </div>
    </div>
  );
}
