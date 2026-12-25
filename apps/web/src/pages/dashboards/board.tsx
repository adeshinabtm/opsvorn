// Editing a set of widgets: the grid with its menus, the list of widget types and the dialogs. A
// dashboard and a powerpack use the same board; only a dashboard has groups.
import { useQueryClient } from '@tanstack/react-query';
import { BarChart3, Bell, Boxes, Check, ExternalLink, FolderInput, FolderOutput, Group, LayoutGrid, LayoutTemplate, Lock, Plus, StickyNote, Ungroup, Unlink } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import {
  clampLayout,
  columnsInGroup,
  compactLayout,
  copyWidget,
  DASHBOARD_LIMITS,
  defaultWidgetOptions,
  dissolveGroup,
  flattenWidgets,
  GRID_COLUMNS,
  groupContent,
  groupHeight,
  layoutsOverlap,
  moveToGroup,
  moveWidget,
  ownWidgets,
  parentGroup,
  placeWidget,
  uniqueWidgetId,
  unlinkGroup,
  WIDGET_META,
  withGroupContent,
  type TemplateVariable,
  type Widget,
  type WidgetOf,
  type WidgetType,
} from '@shared/dashboards';
import { EmptyState } from '../../components/data';
import { Modal, type MenuItem } from '../../components/overlay';
import { Button, Card } from '../../components/ui';
import { toast } from '../../lib/toast';
import { powerpackKeys } from './api';
import { BoardContext, type Board } from './board-context';
import { stableJson } from './editing';
import { DashboardGrid } from './Grid';
import { GridWidget } from './Group';
import { AddPowerpackDialog, GroupDialog, SavePowerpackDialog } from './group-dialogs';
import { WidgetEditor } from './WidgetEditor';
import { WIDGET_ICONS, widgetTitle, type WidgetActions, type WidgetContext } from './widgets';

type GroupWidget = WidgetOf<'group'>;

type Dialog =
  | { kind: 'palette'; groupId: string | null }
  /** `transient`: editing only started for this dialog, so closing it without a change ends it. */
  | { kind: 'widget'; widget: Widget; groupId: string | null; isNew: boolean; transient: boolean }
  | { kind: 'group'; group: GroupWidget; isNew: boolean; transient: boolean }
  | { kind: 'powerpack'; id: string | null }
  | { kind: 'save-powerpack'; group: GroupWidget };

export interface WidgetBoardOptions {
  widgets: Widget[];
  variables: TemplateVariable[];
  ctx: WidgetContext;
  rangeLabel: string;
  editing: boolean;
  canEdit: boolean;
  noun: 'dashboard' | 'powerpack';
  /** The most widgets it can have. */
  limit: number;
  /** `variables` is only given when some were added. Starts editing when it hasn't yet. */
  onChange: (widgets: Widget[], variables?: TemplateVariable[]) => void;
  onStart: () => void;
  /** A dialog that started editing was closed without a change. */
  onCancel: () => void;
}

export type WidgetBoard = ReturnType<typeof useWidgetBoard>;

export function useWidgetBoard({ widgets, variables, ctx, rangeLabel, editing, canEdit, noun, limit, onChange, onStart, onCancel }: WidgetBoardOptions) {
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const groups = noun === 'dashboard';
  const count = ownWidgets(widgets).length;
  const atLimit = count >= limit;
  const limitText = `A ${noun} can have at most ${limit} widgets`;
  const names = (list: Widget[]) => new Set(flattenWidgets(list).map((w) => w.id));
  const isGroup = (w: Widget | undefined): w is GroupWidget => w?.type === 'group';
  const groupOf = (id: string | null) => widgets.filter(isGroup).find((w) => w.id === id);
  const find = (id: string) => flattenWidgets(widgets).find((w) => w.id === id);

  const change = (next: Widget[], focus: string | null, added?: TemplateVariable[]) => {
    onChange(next, added?.length ? [...variables, ...added] : undefined);
    setDialog(null);
    setFocusId(focus);
  };
  /** What a change made outside of edit mode needs to stay. */
  const remind = (title: string, description: string) => {
    if (!editing) toast.info(title, { description });
  };

  const close = () => {
    if (dialog && 'transient' in dialog && dialog.transient) onCancel();
    setDialog(null);
  };

  const pick = (type: WidgetType, groupId: string | null) => {
    const meta = WIDGET_META[type];
    const layout = { x: 0, y: 0, w: Math.max(meta.minW, columnsInGroup(widgets, groupId, meta.defW)), h: meta.defH };
    const widget = { id: uniqueWidgetId(names(widgets)), type, title: '', layout, options: defaultWidgetOptions(type) } as Widget;
    if (isGroup(widget)) setDialog({ kind: 'group', group: { ...widget, layout: { ...widget.layout, h: groupHeight([]) } }, isNew: true, transient: false });
    else setDialog({ kind: 'widget', widget, groupId, isNew: true, transient: false });
  };

  const saveWidget = (widget: Widget, groupId: string | null) => {
    const content = groupContent(widgets, groupId);
    const old = content.find((w) => w.id === widget.id);
    if (old && stableJson(old) === stableJson(widget)) return close();
    change(withGroupContent(widgets, groupId, placeWidget(content, widget)), widget.id);
  };

  const saveGroup = (group: GroupWidget, added: TemplateVariable[]) => {
    const old = groupOf(group.id);
    if (old && stableJson(old) === stableJson(group)) return close();
    change(placeWidget(widgets, group), group.id, added);
  };

  const edit = (id: string) => {
    const widget = find(id);
    if (!widget) return;
    onStart();
    if (isGroup(widget)) setDialog({ kind: 'group', group: widget, isNew: false, transient: !editing });
    else setDialog({ kind: 'widget', widget, groupId: parentGroup(widgets, id), isNew: false, transient: !editing });
  };

  const duplicate = (id: string) => {
    const widget = find(id);
    if (!widget) return;
    if (count + ownWidgets([widget]).length > limit) {
      toast.error(limitText);
      return;
    }
    const groupId = parentGroup(widgets, id);
    const content = groupContent(widgets, groupId);
    const { x, y, w, h } = widget.layout;
    const right = { x: x + w, y, w, h };
    const layout = right.x + w <= GRID_COLUMNS && !content.some((o) => layoutsOverlap(right, o.layout)) ? right : { x, y: y + h, w, h };
    const copy = {
      ...copyWidget(widget, names(widgets)),
      title: widget.title ? `${widget.title} (copy)`.slice(0, DASHBOARD_LIMITS.widgetTitle) : '',
      layout,
    } as Widget;
    change(withGroupContent(widgets, groupId, moveWidget([...content, copy], copy.id, layout)), copy.id);
    remind(isGroup(widget) ? 'Group duplicated' : 'Widget duplicated', `Save the ${noun} to keep the copy.`);
  };

  const remove = (id: string) => {
    const widget = find(id);
    if (!widget) return;
    const groupId = parentGroup(widgets, id);
    change(withGroupContent(widgets, groupId, compactLayout(groupContent(widgets, groupId).filter((w) => w.id !== id))), null);
    remind(`Removed “${widgetTitle(widget, ctx.values)}”`, `Save the ${noun} to keep the change, or discard it to bring the ${isGroup(widget) ? 'group' : 'widget'} back.`);
  };

  const move = (id: string, groupId: string | null) => {
    change(moveToGroup(widgets, id, groupId), id);
    remind(groupId ? `Moved to “${widgetTitle(groupOf(groupId)!, ctx.values)}”` : 'Moved out of the group', `Save the ${noun} to keep the change.`);
  };

  /** A new group in the widget's place, with the widget in it. */
  const wrap = (id: string) => {
    const widget = widgets.find((w) => w.id === id);
    if (!widget) return;
    if (atLimit) {
      toast.error(limitText);
      return;
    }
    const meta = WIDGET_META.group;
    const child = { ...widget, layout: { x: 0, y: 0, w: GRID_COLUMNS, h: widget.layout.h } };
    const layout = clampLayout({ ...widget.layout, w: Math.max(meta.minW, widget.layout.w), h: groupHeight([child]) }, 'group');
    const group: GroupWidget = { id: uniqueWidgetId(names(widgets)), type: 'group', title: '', layout, options: { color: 'none', widgets: [child] } };
    const next = moveWidget([...widgets.filter((w) => w.id !== id), group], group.id, layout);
    change(next, group.id);
    onStart();
    setDialog({ kind: 'group', group: next.find((w) => w.id === group.id) as GroupWidget, isNew: false, transient: false });
  };

  const takeApart = (id: string) => {
    change(dissolveGroup(widgets, id), null);
    remind('Group taken apart', `Save the ${noun} to keep the change.`);
  };

  const unlink = (group: GroupWidget) => {
    if (count + group.options.widgets.length > limit) {
      toast.error(limitText);
      return;
    }
    const own = { ...unlinkGroup(group, names(widgets)), title: group.title || widgetTitle(group, ctx.values) };
    change(
      widgets.map((w) => (w.id === group.id ? own : w)),
      group.id,
    );
    toast.info('The widgets now belong to this dashboard', { description: `Changes to the powerpack no longer reach them.${editing ? '' : ' Save the dashboard to keep this.'}` });
  };

  const menuFor = (widget: Widget): MenuItem[] => {
    if (!groups) return [];
    if (isGroup(widget)) {
      if (widget.options.packId)
        return [
          ...(widget.options.packName ? [{ label: 'Open powerpack', icon: <ExternalLink />, href: `/powerpacks/${widget.options.packId}` }] : []),
          ...(widget.options.widgets.length ? [{ label: 'Unlink from powerpack', icon: <Unlink />, onClick: () => unlink(widget) }] : []),
        ];
      return [
        { label: 'Add a widget', icon: <Plus />, disabled: atLimit, onClick: () => setDialog({ kind: 'palette', groupId: widget.id }) },
        ...(widget.options.widgets.length
          ? [
              { label: 'Save as powerpack', icon: <LayoutTemplate />, onClick: () => setDialog({ kind: 'save-powerpack', group: widget }) },
              { label: 'Take the group apart', icon: <Ungroup />, onClick: () => takeApart(widget.id) },
            ]
          : []),
      ];
    }
    const from = parentGroup(widgets, widget.id);
    if (groupOf(from)?.options.packId) return [];
    return [
      ...(from ? [{ label: 'Move out of the group', icon: <FolderOutput />, onClick: () => move(widget.id, null) }] : [{ label: 'Put in a new group', icon: <Group />, onClick: () => wrap(widget.id) }]),
      ...widgets
        .filter(isGroup)
        .filter((g) => g.id !== from && !g.options.packId)
        .map((g) => ({ label: `Move to “${widgetTitle(g, ctx.values)}”`, icon: <FolderInput />, onClick: () => move(widget.id, g.id) })),
    ];
  };

  // The functions of a widget stay the same, so the others are not drawn again while one is dragged.
  const ops = { edit, duplicate, remove, menuFor, arrange: (groupId: string, content: Widget[]) => onChange(withGroupContent(widgets, groupId, content)) };
  const latest = useRef(ops);
  latest.current = ops;
  const actionCache = useRef(new Map<string, WidgetActions>());
  const actionsFor = (id: string) => {
    let actions = actionCache.current.get(id);
    if (!actions) {
      actions = { onEdit: () => latest.current.edit(id), onDuplicate: () => latest.current.duplicate(id), onDelete: () => latest.current.remove(id) };
      actionCache.current.set(id, actions);
    }
    return actions;
  };
  const board = useMemo<Board>(
    () => ({
      editing,
      focusId,
      actionsFor,
      menuFor: (widget) => latest.current.menuFor(widget),
      arrange: (groupId, content) => latest.current.arrange(groupId, content),
      add: (groupId) => setDialog({ kind: 'palette', groupId }),
    }),
    [editing, focusId],
  );

  const add = () => {
    onStart();
    setDialog({ kind: 'palette', groupId: null });
  };

  const grid = (
    <BoardContext value={board}>
      {widgets.length > 0 ? (
        <DashboardGrid
          widgets={widgets}
          editing={editing}
          onChange={editing ? (next) => onChange(next) : undefined}
          focusId={focusId}
          itemLabel={(w) => widgetTitle(w, ctx.values)}
          renderItem={(w, p) => <GridWidget widget={w} ctx={ctx} editing={editing} actions={actionsFor(w.id)} handleProps={p.handleProps} dragging={p.dragging} />}
        />
      ) : editing ? (
        <button
          type="button"
          onClick={add}
          className="focus-ring flex h-56 w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-700 text-zinc-400 transition-colors hover:border-accent-500/50 hover:bg-accent-500/[0.03] hover:text-accent-200"
        >
          <Plus className="size-5" />
          <span className="text-[13px] font-medium">Add your first widget</span>
          <span className="text-xs text-zinc-500">Timeseries, top lists, tables, log streams, monitors, SLOs, alerts and notes</span>
        </button>
      ) : (
        <Card>
          <EmptyState
            icon={<LayoutGrid />}
            title={`This ${noun} has no widgets yet`}
            description="Widgets share one time range and the template variables: chart metrics, logs and traces side by side with monitors, SLOs and alerts."
            action={
              canEdit && (
                <Button variant="primary" icon={<Plus />} onClick={add}>
                  Add a widget
                </Button>
              )
            }
          />
        </Card>
      )}
      {editing && widgets.length > 0 && (
        <button
          type="button"
          disabled={atLimit}
          onClick={add}
          className="focus-ring mt-3 flex h-11 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-zinc-800 text-xs text-zinc-500 transition-colors hover:border-accent-500/40 hover:text-accent-200 disabled:pointer-events-none disabled:opacity-50"
        >
          <Plus className="size-3.5" />
          {atLimit ? `This ${noun} has the maximum of ${limit} widgets` : 'Add widget'}
        </button>
      )}
    </BoardContext>
  );

  const dialogs = (
    <>
      {dialog?.kind === 'palette' && (
        <WidgetPalette groups={groups && !dialog.groupId} onPick={(type) => pick(type, dialog.groupId)} onPowerpack={() => setDialog({ kind: 'powerpack', id: null })} onClose={close} />
      )}
      {dialog?.kind === 'widget' && (
        <WidgetEditor widget={dialog.widget} isNew={dialog.isNew} ctx={ctx} rangeLabel={rangeLabel} onClose={close} onSave={(w) => saveWidget(w, dialog.groupId)} />
      )}
      {dialog?.kind === 'group' && <GroupDialog group={dialog.group} isNew={dialog.isNew} variables={variables} range={ctx.range} onClose={close} onSave={saveGroup} />}
      {dialog?.kind === 'powerpack' && (
        <AddPowerpackDialog
          id={dialog.id}
          groupId={() => uniqueWidgetId(names(widgets))}
          variables={variables}
          range={ctx.range}
          onClose={close}
          onAdd={(group, added) => {
            onStart();
            change(placeWidget(widgets, group), group.id, added);
          }}
        />
      )}
      {dialog?.kind === 'save-powerpack' && (
        <SavePowerpackDialog
          group={dialog.group}
          variables={variables}
          onClose={close}
          onSaved={(group) => {
            void queryClient.invalidateQueries({ queryKey: powerpackKeys.list });
            change(
              widgets.map((w) => (w.id === group.id ? group : w)),
              group.id,
            );
            toast.success(`Saved the powerpack “${group.options.packName}”`, { description: 'Save the dashboard too, so this group follows the powerpack.' });
          }}
        />
      )}
    </>
  );

  return {
    grid,
    dialogs,
    add,
    addPowerpack: (id: string) => {
      if (atLimit) toast.error(limitText);
      else setDialog({ kind: 'powerpack', id });
    },
    busy: dialog !== null,
    atLimit,
    limitText,
    clearFocus: () => setFocusId(null),
  };
}

// ---------------------------------------------------------------- the list of widget types

const PALETTE: Array<{ title: string; icon: ReactNode; types: WidgetType[] }> = [
  { title: 'Charts and numbers', icon: <BarChart3 />, types: ['timeseries', 'query_value', 'toplist', 'table'] },
  { title: 'Events', icon: <Bell />, types: ['log_stream', 'alert_list'] },
  { title: 'Reliability', icon: <Check />, types: ['monitor_summary', 'slo'] },
  { title: 'Context', icon: <StickyNote />, types: ['note'] },
  { title: 'Workspace only', icon: <Lock />, types: ['sql', 'plugin_datasource', 'plugin_panel'] },
];

function WidgetPalette({ groups, onPick, onPowerpack, onClose }: { groups: boolean; onPick: (type: WidgetType) => void; onPowerpack: () => void; onClose: () => void }) {
  const card = (type: WidgetType) => {
    const Icon = WIDGET_ICONS[type];
    const meta = WIDGET_META[type];
    return <PaletteCard key={type} icon={<Icon className="size-4" />} label={meta.label} description={meta.description} autoFocus={type === 'timeseries'} onClick={() => onPick(type)} />;
  };
  return (
    <Modal open onClose={onClose} size="xl" icon={<Plus />} title="Add a widget" description="Pick a visualization. You can switch the type later in the widget editor.">
      <div className="flex flex-col gap-4">
        {PALETTE.map((section) => (
          <PaletteSection key={section.title} title={section.title} icon={section.icon}>
            {section.types.map(card)}
          </PaletteSection>
        ))}
        {groups && (
          <PaletteSection title="Several widgets together" icon={<Boxes />}>
            {card('group')}
            <PaletteCard
              icon={<LayoutTemplate className="size-4" />}
              label="Powerpack"
              description="A group of widgets your team made once to use on many dashboards. It stays up to date on all of them."
              onClick={onPowerpack}
            />
          </PaletteSection>
        )}
      </div>
    </Modal>
  );
}

function PaletteSection({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase [&_svg]:size-3">
        {icon}
        {title}
      </h3>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{children}</div>
    </section>
  );
}

function PaletteCard({ icon, label, description, autoFocus, onClick }: { icon: ReactNode; label: string; description: string; autoFocus?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      data-autofocus={autoFocus || undefined}
      onClick={onClick}
      className="focus-ring group flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-left transition-colors hover:border-accent-500/40 hover:bg-zinc-800/40"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300 transition-colors group-hover:bg-accent-500/15 group-hover:text-accent-200">{icon}</span>
      <span className="min-w-0">
        <span className="block text-[13px] font-medium text-zinc-100">{label}</span>
        <span className="mt-0.5 block text-xs leading-relaxed text-zinc-500">{description}</span>
      </span>
    </button>
  );
}
