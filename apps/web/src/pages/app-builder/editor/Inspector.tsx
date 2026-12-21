// The right panel: the selected component's name, props, events and layout, or app-wide hints when
// nothing is selected.
import { APP_GRID_COLUMNS, APP_LIMITS, componentSpec, type AppComponent, type AppLintIssue, type PropSpec } from '@shared/appbuilder';
import { duplicateComponents, removeComponents, renameEntity, renameError, setLayout } from '@shared/appbuilder-edit';
import type { Scope } from '@shared/appbuilder-expr';
import { CircleAlert, Copy, MousePointerClick, Trash2, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Field, Input, NumberInput, Toggle } from '../../../components/form';
import { Tabs } from '../../../components/data';
import { IconButton } from '../../../components/ui';
import { toast } from '../../../lib/toast';
import { shortJson } from '../common';
import { EventsEditor } from './EventsEditor';
import { patchComponent, setProp } from './ops';
import { componentLabel, ComponentIcon } from './Palette';
import { JsonInput, PropInput, TemplateInput } from './PropEditors';
import type { EditorState } from './useEditor';

type Tab = 'props' | 'events' | 'layout';
const GROUPS = ['Content', 'Data', 'Behavior', 'Style'] as const;

/** A name field that commits on Enter or blur, rewriting references. */
export function RenameInput({ value, onRename, error }: { value: string; onRename: (to: string) => boolean; error: (to: string) => string | null }) {
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setText(value);
  }
  const commit = () => {
    const to = text.trim();
    if (to === value) return;
    const err = error(to);
    if (err) {
      toast.error(err);
      setText(value);
      return;
    }
    if (!onRename(to)) setText(value);
  };
  return (
    <Input
      inputSize="sm"
      mono
      aria-label="Name"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') setText(value);
      }}
    />
  );
}

function Issues({ issues }: { issues: AppLintIssue[] }) {
  if (!issues.length) return null;
  return (
    <div className="mb-3 flex flex-col gap-1">
      {issues.slice(0, 6).map((i, k) => (
        <div key={k} className={i.level === 'error' ? 'flex gap-1.5 rounded-md bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200' : 'flex gap-1.5 rounded-md bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200'}>
          {i.level === 'error' ? <CircleAlert className="mt-px size-3 shrink-0" /> : <TriangleAlert className="mt-px size-3 shrink-0" />}
          <span>{i.message}</span>
        </div>
      ))}
    </div>
  );
}

function PropsTab({ comp, ed, scope }: { comp: AppComponent; ed: EditorState; scope: Scope }) {
  const spec = componentSpec(comp.type);
  const set = (key: string, v: unknown) => ed.apply((d) => setProp(d, comp.id, key, v), `prop:${comp.id}:${key}`);
  if (!spec)
    return (
      <Field label="Props (JSON)" hint="Plugin component: string props are templates.">
        <JsonInput value={comp.props} rows={10} onChange={(v) => v && typeof v === 'object' && ed.apply((d) => ({ ...d, components: d.components.map((c) => (c.id === comp.id ? { ...c, props: v as Record<string, unknown> } : c)) }), `prop:${comp.id}`)} />
      </Field>
    );
  const field = (p: PropSpec) => (
    <Field key={p.key} label={p.label} hint={p.help}>
      <PropInput spec={p} value={Object.hasOwn(comp.props, p.key) ? comp.props[p.key] : p.default} onChange={(v) => set(p.key, v)} scope={scope} />
    </Field>
  );
  const exposed = (scope[comp.id] ?? {}) as Record<string, unknown>;
  return (
    <div className="flex flex-col gap-4">
      {GROUPS.map((g) => {
        const list = spec.props.filter((p) => (p.group ?? 'Content') === g);
        if (!list.length) return null;
        return (
          <section key={g} className="flex flex-col gap-3">
            <h4 className="text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">{g}</h4>
            {list.map(field)}
          </section>
        );
      })}
      {spec.exposes.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <h4 className="text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">Exposes</h4>
          {spec.exposes.map((x) => (
            <div key={x.key} className="rounded-md bg-zinc-900/60 px-2 py-1.5 text-[11px]">
              <div className="flex justify-between gap-2">
                <span className="font-mono text-accent-200">
                  {comp.id}.{x.key}
                </span>
                <span className="truncate text-zinc-500">{x.description}</span>
              </div>
              <div className="mt-0.5 truncate font-mono text-zinc-400">{shortJson(exposed[x.key], 160) || 'undefined'}</div>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

function LayoutTab({ comp, ed, scope }: { comp: AppComponent; ed: EditorState; scope: Scope }) {
  const l = comp.layout;
  const set = (patch: Partial<AppComponent['layout']>) => ed.apply((d) => setLayout(d, comp.id, patch), `layout:${comp.id}`);
  const free = comp.type === 'modal' && !comp.parent;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-2">
        {!free && (
          <>
            <Field label="Column">
              <NumberInput inputSize="sm" value={l.x} min={0} max={APP_GRID_COLUMNS - 1} onChange={(v) => v !== null && set({ x: v })} />
            </Field>
            <Field label="Row">
              <NumberInput inputSize="sm" value={l.y} min={0} max={APP_LIMITS.maxY} onChange={(v) => v !== null && set({ y: v })} />
            </Field>
            <Field label="Width (of 12)">
              <NumberInput inputSize="sm" value={l.w} min={1} max={APP_GRID_COLUMNS} onChange={(v) => v !== null && set({ w: v })} />
            </Field>
          </>
        )}
        <Field label="Height (rows)">
          <NumberInput inputSize="sm" value={l.h} min={1} max={APP_LIMITS.maxH} onChange={(v) => v !== null && set({ h: v })} />
        </Field>
      </div>
      {!free && (
        <Field label="Hidden when" hint="A template; the component is hidden while it is truthy and the rows below move up.">
          <TemplateInput value={comp.hidden ?? ''} scope={scope} placeholder="{{ !table1.selectedRow }}" onChange={(hidden) => ed.apply((d) => patchComponent(d, comp.id, { hidden }), `hidden:${comp.id}`)} />
        </Field>
      )}
      {!free && <Toggle size="sm" checked={comp.mobileHidden === true} onChange={(mobileHidden) => ed.apply((d) => patchComponent(d, comp.id, { mobileHidden }))} label="Hide on phones" />}
      <p className="text-[11px] leading-relaxed text-zinc-500">Arrow keys move the selected component; Shift + arrows resize it.</p>
    </div>
  );
}

export function Inspector({ ed, scope, issues }: { ed: EditorState; scope: Scope; issues: AppLintIssue[] }) {
  const [tab, setTab] = useState<Tab>('props');
  const comp = ed.def.components.find((c) => c.id === ed.selected);
  if (!comp)
    return (
      <div className="flex flex-col items-center gap-2 px-6 py-14 text-center text-xs leading-relaxed text-zinc-500">
        <MousePointerClick className="size-6 text-zinc-600" />
        Select a component on the canvas to edit its properties, events and layout.
      </div>
    );
  const mine = issues.filter((i) => i.path === `components.${comp.id}` || i.path.startsWith(`components.${comp.id}.`));
  const events = (comp.events ?? []).reduce((n, h) => n + h.actions.length, 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-800 p-2.5">
        <div className="flex size-7 shrink-0 items-center justify-center rounded-md bg-zinc-800 text-zinc-300" title={componentLabel(comp.type)}>
          <ComponentIcon type={comp.type} className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <RenameInput
            value={comp.id}
            error={(to) => renameError(ed.def, 'component', comp.id, to)}
            onRename={(to) => {
              ed.apply((d) => renameEntity(d, 'component', comp.id, to));
              ed.select(to);
              return true;
            }}
          />
        </div>
        <IconButton size="sm" label="Duplicate (Ctrl+D)" onClick={() => {
          const res = duplicateComponents(ed.def, [comp.id]);
          ed.apply(() => res.def);
          if (res.ids[0]) ed.select(res.ids[0]);
        }}>
          <Copy />
        </IconButton>
        <IconButton size="sm" label="Delete (Del)" onClick={() => (ed.apply((d) => removeComponents(d, [comp.id])), ed.select(null))}>
          <Trash2 />
        </IconButton>
      </div>
      <Tabs
        className="px-2.5"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'props', label: 'Properties' },
          { value: 'events', label: 'Events', count: events || null },
          { value: 'layout', label: 'Layout' },
        ]}
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <Issues issues={mine} />
        {tab === 'props' && <PropsTab comp={comp} ed={ed} scope={scope} />}
        {tab === 'events' && <EventsEditor comp={comp} def={ed.def} onChange={(events) => ed.apply((d) => patchComponent(d, comp.id, { events }), `events:${comp.id}`)} />}
        {tab === 'layout' && <LayoutTab comp={comp} ed={ed} scope={scope} />}
      </div>
    </div>
  );
}
