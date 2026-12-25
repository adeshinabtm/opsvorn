// What the widgets of a dashboard or powerpack can do while it can be changed. Null where they are
// only shown: TV mode, shared links, the expanded view and previews.
import { createContext } from 'react';
import type { Widget } from '@shared/dashboards';
import type { MenuItem } from '../../components/overlay';
import type { WidgetActions } from './widgets';

export interface Board {
  editing: boolean;
  /** The widget that was just added or changed. */
  focusId: string | null;
  actionsFor: (id: string) => WidgetActions;
  /** Entries that depend on the groups there are. */
  menuFor: (widget: Widget) => MenuItem[];
  /** The widgets of a group after one was moved or resized. */
  arrange: (groupId: string, widgets: Widget[]) => void;
  add: (groupId: string) => void;
}

export const BoardContext = createContext<Board | null>(null);
