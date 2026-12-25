// A group on a dashboard: a small grid of its own under one heading. The widgets of a powerpack are
// only shown here; they are changed in the powerpack.
import { clsx } from 'clsx';
import { Plus } from 'lucide-react';
import { memo, useCallback, useContext, type HTMLAttributes } from 'react';
import type { Widget, WidgetOf } from '@shared/dashboards';
import { useWidgetSource } from './api';
import { BoardContext } from './board-context';
import { DashboardGrid } from './Grid';
import { Placeholder, WidgetCard, widgetTitle, type WidgetActions, type WidgetContext } from './widgets';

/** One widget in the grid, drawn again only when something about it changes. */
export const GridWidget = memo(function GridWidget({
  widget,
  ctx,
  editing,
  actions,
  handleProps,
  dragging,
}: {
  widget: Widget;
  ctx: WidgetContext;
  editing: boolean;
  actions?: WidgetActions;
  handleProps?: HTMLAttributes<HTMLDivElement>;
  dragging: boolean;
}) {
  const shared = useWidgetSource()?.card?.(widget);
  if (shared) return shared;
  return <WidgetCard widget={widget} ctx={ctx} editing={editing} actions={actions} handleProps={handleProps} className={clsx(dragging && 'border-accent-500/50 bg-zinc-900')} />;
});

/** Widgets of a powerpack can be expanded and opened elsewhere, but not changed. */
const READ_ONLY: WidgetActions = {};

export function GroupBody({ widget, ctx }: { widget: WidgetOf<'group'>; ctx: WidgetContext }) {
  const board = useContext(BoardContext);
  const { packId, packName, widgets } = widget.options;
  const editable = board !== null && !packId;
  const editing = editable && board.editing;
  const itemLabel = useCallback((w: Widget) => widgetTitle(w, ctx.values), [ctx.values]);

  if (!widgets.length) {
    if (editing)
      return (
        <div className="h-full px-3 pt-1.5 pb-4">
          <button
            type="button"
            onClick={() => board.add(widget.id)}
            className="focus-ring flex h-full min-h-20 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-zinc-700 text-xs text-zinc-400 transition-colors hover:border-accent-500/50 hover:bg-accent-500/[0.04] hover:text-zinc-200"
          >
            <Plus className="size-3.5" />
            Add a widget to this group
          </button>
        </div>
      );
    if (packId && packName === null)
      return <Placeholder className="min-h-24" title="This powerpack no longer exists" text={ctx.shared ? undefined : 'Delete the group, or go back to an earlier version of the dashboard.'} />;
    return <Placeholder className="min-h-24" title="This group is empty" />;
  }

  return (
    <DashboardGrid
      className="mx-3 mt-1.5 mb-4"
      widgets={widgets}
      editing={editing}
      onChange={editing ? (content) => board.arrange(widget.id, content) : undefined}
      focusId={board?.focusId}
      itemLabel={itemLabel}
      renderItem={(w, p) => (
        <GridWidget
          widget={w}
          ctx={ctx}
          editing={editing}
          actions={board ? (editable ? board.actionsFor(w.id) : READ_ONLY) : undefined}
          handleProps={p.handleProps}
          dragging={p.dragging}
        />
      )}
    />
  );
}
