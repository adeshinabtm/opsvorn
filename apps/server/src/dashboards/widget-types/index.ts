// Server-side data runners by widget type (see ../widget-data.ts). Owned by the widgets area: one
// entry per widget type whose data does not come from telemetry queries. Import only types from
// '../widget-data' so this registry stays free of import cycles.
import type { WidgetDataRunner } from '../widget-data';

export const widgetDataRunners: Record<string, WidgetDataRunner> = {};
