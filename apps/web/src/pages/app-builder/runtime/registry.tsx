// Component type → renderer. Plugins can add `custom:<name>` components with registerCustomComponent.
import { isCustomComponent } from '@shared/appbuilder';
import { BarChartView, PieChartView, TimeseriesView } from './components/charts';
import { JsonView, KeyValueView, ListView, StatusBadgeView, StatView, TextView } from './components/data';
import { DateRangeView, JsonEditorView, MultiSelectView, NumberInputView, SelectView, TextareaView, TextInputView, ToggleView } from './components/inputs';
import { ButtonGroupView, ButtonView, ContainerView, FormView, IframeView, ImageView, ModalDesignView, TabsView } from './components/structure';
import { TableView } from './components/table';
import { AlertListView, LogsViewerView, MonitorGridView, OnCallView } from './components/opsvorn';
import type { Renderer } from './types';

const BUILTIN: Record<string, Renderer> = {
  text: TextView,
  stat: StatView,
  table: TableView,
  list: ListView,
  keyValue: KeyValueView,
  json: JsonView,
  statusBadge: StatusBadgeView,
  timeseries: TimeseriesView,
  barChart: BarChartView,
  pieChart: PieChartView,
  textInput: TextInputView,
  numberInput: NumberInputView,
  select: SelectView,
  multiselect: MultiSelectView,
  dateRange: DateRangeView,
  toggle: ToggleView,
  textarea: TextareaView,
  jsonEditor: JsonEditorView,
  container: ContainerView,
  tabs: TabsView,
  modal: ModalDesignView,
  form: FormView,
  button: ButtonView,
  buttonGroup: ButtonGroupView,
  iframe: IframeView,
  image: ImageView,
  alertList: AlertListView,
  monitorGrid: MonitorGridView,
  logsViewer: LogsViewerView,
  onCall: OnCallView,
};

const custom = new Map<string, Renderer>();

/**
 * Adds a plugin component, used in apps as type `custom:<name>`. It receives the same RenderProps as
 * the built-in ones; props are passed through unrendered except string templates.
 */
export function registerCustomComponent(name: string, renderer: Renderer) {
  const type = `custom:${name}`;
  if (!isCustomComponent(type)) throw new Error(`Invalid custom component name "${name}"`);
  custom.set(type, renderer);
}

export const rendererFor = (type: string): Renderer | undefined => BUILTIN[type] ?? custom.get(type);

/** Registered plugin types, for the editor's lint. */
export const customComponentTypes = (): Set<string> => new Set(custom.keys());
