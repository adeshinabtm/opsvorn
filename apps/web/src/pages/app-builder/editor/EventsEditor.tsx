// Event handlers: actions run in order when a component fires an event (and after a query's run).
import { APP_LIMITS, componentEvents, componentSpec, EVENT_ACTION_TYPES, type AppComponent, type AppDefinition, type AppEventAction, type EventActionType } from '@shared/appbuilder';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Plus, X, Zap } from 'lucide-react';
import { Checkbox, Input, KeyValueEditor, MultiSelect, Select } from '../../../components/form';
import { Button, IconButton } from '../../../components/ui';
import { TemplateInput } from './PropEditors';

export const ACTION_LABELS: Record<EventActionType, string> = {
  run: 'Run query',
  refresh: 'Refresh queries',
  setState: 'Set state',
  setValue: 'Set input value',
  toast: 'Show message',
  openModal: 'Open modal',
  closeModal: 'Close modal',
  navigate: 'Go to app or page',
  openUrl: 'Open URL',
  resetForm: 'Reset form',
  copy: 'Copy to clipboard',
};

const TONES = ['info', 'success', 'warning', 'danger'].map((t) => ({ value: t, label: t }));

interface Names {
  queries: string[];
  state: string[];
  inputs: string[];
  modals: string[];
  forms: string[];
}

export function namesOf(def: AppDefinition): Names {
  const byType = (pred: (c: AppComponent) => boolean) => def.components.filter(pred).map((c) => c.id);
  return {
    queries: def.queries.map((q) => q.id),
    state: def.state.map((s) => s.name),
    inputs: byType((c) => Boolean(componentSpec(c.type)?.input)),
    modals: byType((c) => c.type === 'modal'),
    forms: byType((c) => c.type === 'form'),
  };
}

function blank(type: EventActionType, n: Names): AppEventAction {
  switch (type) {
    case 'run':
      return { type, query: n.queries[0] ?? '' };
    case 'refresh':
      return { type, queries: [] };
    case 'setState':
      return { type, key: n.state[0] ?? '', value: '' };
    case 'setValue':
      return { type, component: n.inputs[0] ?? '', value: '' };
    case 'toast':
      return { type, message: 'Done', tone: 'success' };
    case 'openModal':
    case 'closeModal':
      return { type, modal: n.modals[0] ?? '' };
    case 'navigate':
      return { type, path: '/' };
    case 'openUrl':
      return { type, url: 'https://', newTab: true };
    case 'resetForm':
      return { type, form: n.forms[0] ?? '' };
    case 'copy':
      return { type, text: '' };
  }
}

const opts = (list: string[], empty: string) => (list.length ? list.map((v) => ({ value: v, label: v })) : [{ value: '', label: empty }]);
const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));

function Fields({ a, set, n, depth }: { a: AppEventAction; set: (a: AppEventAction) => void; n: Names; depth: number }) {
  const pick = (value: string, list: string[], empty: string, onPick: (v: string) => void) => (
    <Select inputSize="sm" value={value} options={opts(list.includes(value) || !value ? list : [value, ...list], empty)} onChange={(e) => onPick(e.target.value)} />
  );
  switch (a.type) {
    case 'run':
      return (
        <div className="flex flex-col gap-1.5">
          {pick(a.query, n.queries, 'No queries yet', (query) => set({ ...a, query }))}
          {depth < APP_LIMITS.actionDepth && (
            <>
              <Nested label="On success" list={a.onSuccess} onChange={(onSuccess) => set({ ...a, onSuccess })} n={n} depth={depth + 1} />
              <Nested label="On failure" list={a.onFailure} onChange={(onFailure) => set({ ...a, onFailure })} n={n} depth={depth + 1} />
            </>
          )}
        </div>
      );
    case 'refresh':
      return <MultiSelect options={n.queries.map((q) => ({ value: q, label: q }))} value={a.queries} onChange={(queries) => set({ ...a, queries })} placeholder="Queries to re-run" />;
    case 'setState':
      return (
        <div className="flex flex-col gap-1.5">
          {pick(a.key, n.state, 'No state variables yet', (key) => set({ ...a, key }))}
          <TemplateInput value={str(a.value)} onChange={(value) => set({ ...a, value })} placeholder="{{ table1.selectedRow }}" />
        </div>
      );
    case 'setValue':
      return (
        <div className="flex flex-col gap-1.5">
          {pick(a.component, n.inputs, 'No inputs yet', (component) => set({ ...a, component }))}
          <TemplateInput value={str(a.value)} onChange={(value) => set({ ...a, value })} placeholder="New value" />
        </div>
      );
    case 'toast':
      return (
        <div className="flex gap-1.5">
          <Input inputSize="sm" value={a.message} placeholder="Message ({{ }} allowed)" onChange={(e) => set({ ...a, message: e.target.value })} className="flex-1" />
          <Select inputSize="sm" value={a.tone ?? 'info'} options={TONES} onChange={(e) => set({ ...a, tone: e.target.value as 'info' })} className="w-28" />
        </div>
      );
    case 'openModal':
    case 'closeModal':
      return pick(a.modal, n.modals, 'No modals yet', (modal) => set({ ...a, modal }));
    case 'resetForm':
      return pick(a.form, n.forms, 'No forms yet', (form) => set({ ...a, form }));
    case 'openUrl':
      return (
        <div className="flex flex-col gap-1.5">
          <Input inputSize="sm" mono value={a.url} placeholder="https://… ({{ }} allowed)" onChange={(e) => set({ ...a, url: e.target.value })} />
          <Checkbox checked={a.newTab !== false} onChange={(newTab) => set({ ...a, newTab })} label="Open in a new tab" />
        </div>
      );
    case 'copy':
      return <TemplateInput value={a.text} onChange={(text) => set({ ...a, text })} placeholder="{{ table1.selectedRow.id }}" />;
    case 'navigate':
      return (
        <div className="flex flex-col gap-1.5">
          <Input inputSize="sm" mono value={a.app ?? ''} placeholder="App id (or leave empty)" onChange={(e) => set({ ...a, app: e.target.value || undefined })} />
          <Input inputSize="sm" mono value={a.path ?? ''} placeholder="Opsvorn page, e.g. /incidents" onChange={(e) => set({ ...a, path: e.target.value || undefined })} />
          <KeyValueEditor value={a.params} onChange={(params) => set({ ...a, params })} keyPlaceholder="Param" valuePlaceholder="Value ({{ }})" addLabel="Add parameter" />
        </div>
      );
  }
}

function Nested({ label, list, onChange, n, depth }: { label: string; list: AppEventAction[] | undefined; onChange: (l: AppEventAction[] | undefined) => void; n: Names; depth: number }) {
  return (
    <div className="rounded-md border-l-2 border-zinc-800 pl-2">
      <div className="mb-1 text-[11px] font-medium text-zinc-500">{label}</div>
      <ActionList actions={list ?? []} onChange={(l) => onChange(l.length ? l : undefined)} n={n} depth={depth} />
    </div>
  );
}

/** An ordered list of actions with add, remove, reorder and an optional condition each. */
export function ActionList({ actions, onChange, n, depth = 0 }: { actions: AppEventAction[]; onChange: (l: AppEventAction[]) => void; n: Names; depth?: number }) {
  const set = (i: number, a: AppEventAction) => onChange(actions.map((x, j) => (j === i ? a : x)));
  const move = (i: number, by: number) => {
    const j = i + by;
    if (j < 0 || j >= actions.length) return;
    const out = [...actions];
    [out[i], out[j]] = [out[j]!, out[i]!];
    onChange(out);
  };
  return (
    <div className="flex flex-col gap-1.5">
      {actions.map((a, i) => (
        <div key={i} className={clsx('rounded-lg border border-zinc-800 p-2', depth ? 'bg-zinc-950/40' : 'bg-zinc-900/40')}>
          <div className="mb-1.5 flex items-center gap-1">
            <Select inputSize="sm" value={a.type} className="flex-1" options={EVENT_ACTION_TYPES.map((t) => ({ value: t, label: ACTION_LABELS[t] }))} onChange={(e) => set(i, { ...blank(e.target.value as EventActionType, n), ...(a.when ? { when: a.when } : {}) })} />
            <IconButton size="sm" label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
              <ArrowUp />
            </IconButton>
            <IconButton size="sm" label="Move down" disabled={i === actions.length - 1} onClick={() => move(i, 1)}>
              <ArrowDown />
            </IconButton>
            <IconButton size="sm" label="Remove action" onClick={() => onChange(actions.filter((_, j) => j !== i))}>
              <X />
            </IconButton>
          </div>
          <Fields a={a} set={(x) => set(i, x)} n={n} depth={depth} />
          <details className="mt-1.5" open={Boolean(a.when)}>
            <summary className="cursor-pointer text-[11px] text-zinc-500 select-none hover:text-zinc-300">Only when…</summary>
            <Input inputSize="sm" mono className="mt-1" value={a.when ?? ''} placeholder="{{ form1.data.force }}" onChange={(e) => set(i, { ...a, when: e.target.value || undefined })} />
          </details>
        </div>
      ))}
      {actions.length < APP_LIMITS.actions && (
        <Button size="xs" variant="ghost" icon={<Plus />} className="self-start" onClick={() => onChange([...actions, blank(n.queries.length ? 'run' : 'toast', n)])}>
          Add action
        </Button>
      )}
    </div>
  );
}

/** Handlers for each event the component fires. */
export function EventsEditor({ comp, def, onChange }: { comp: AppComponent; def: AppDefinition; onChange: (events: AppComponent['events']) => void }) {
  const events = componentEvents(comp.type);
  const n = namesOf(def);
  if (!events.length) return <p className="px-1 py-4 text-center text-xs text-zinc-500">This component fires no events.</p>;
  const handlers = comp.events ?? [];
  const setList = (event: string, actions: AppEventAction[]) => {
    const rest = handlers.filter((h) => h.event !== event);
    const next = actions.length ? [...rest, { event, actions }] : rest;
    onChange(next.length ? events.flatMap((e) => next.filter((h) => h.event === e)) : undefined);
  };
  return (
    <div className="flex flex-col gap-4">
      {events.map((event) => (
        <section key={event}>
          <h4 className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-zinc-300">
            <Zap className="size-3.5 text-amber-300" />
            On <span className="font-mono">{event}</span>
          </h4>
          <ActionList actions={handlers.find((h) => h.event === event)?.actions ?? []} onChange={(l) => setList(event, l)} n={n} />
        </section>
      ))}
      <p className="text-[11px] leading-relaxed text-zinc-500">
        Templates in actions can read <span className="font-mono text-zinc-400">event</span> (the row, value or form data the event carries) and everything in the app.
      </p>
    </div>
  );
}
