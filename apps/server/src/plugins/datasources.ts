// Plugin data sources for the rest of Vigil: a registry other features (dashboards, the app builder,
// notebooks) can list and query, and the dashboard widget runners plugin_datasource (a data source
// query rendered as a chart or table) and plugin_panel (an iframe panel).
import type { AuthUser } from '../auth';
import { registerWidgetDataRunner, type WidgetDataRequest } from '../dashboards/widget-data';
import type { Ctx } from '../engine/context';
import { badRequest } from '../lib/util';
import { onHubChange } from './hub';
import { getPluginManager, type FieldInfo } from './manager';
import type { DatasourceResult } from './results';

export interface PluginDataSourceInfo {
  /** "<plugin id>/<data source id>". */
  key: string;
  pluginId: string;
  pluginName: string;
  datasourceId: string;
  name: string;
  description: string;
  returns: string;
  fields: FieldInfo[];
}

export interface PluginDataSourceQuery {
  query?: Record<string, unknown>;
  /** Epoch milliseconds. */
  from: number;
  to: number;
  maxDataPoints?: number;
}

type User = Pick<AuthUser, 'id' | 'role'> | null;

export interface PluginDataSourceRegistry {
  /** Data sources of enabled plugins (the ones the user may use, when given). */
  list(ctx: Ctx, user?: User): Promise<PluginDataSourceInfo[]>;
  query(ctx: Ctx, key: string, req: PluginDataSourceQuery, user?: User): Promise<DatasourceResult>;
  /** Called whenever plugins (and so data sources) change; returns an unsubscribe function. */
  subscribe(fn: () => void): () => void;
}

export function parseDatasourceKey(key: string): { pluginId: string; datasourceId: string } | null {
  const i = key.lastIndexOf('/');
  if (i <= 0 || i === key.length - 1) return null;
  return { pluginId: key.slice(0, i), datasourceId: key.slice(i + 1) };
}

export const pluginDataSources: PluginDataSourceRegistry = {
  async list(ctx, user = null) {
    const m = getPluginManager(ctx);
    await m.ready();
    return (await m.contributions(user)).datasources;
  },
  async query(ctx, key, req, user = null) {
    const parsed = parseDatasourceKey(key);
    if (!parsed) throw badRequest('Data source keys look like <plugin id>/<data source id>');
    const m = getPluginManager(ctx);
    await m.ready();
    if (user) await m.assertCanUse(user, parsed.pluginId);
    return m.queryDatasource(parsed.pluginId, parsed.datasourceId, req);
  },
  subscribe: (fn) => onHubChange(fn),
};

const optionsOf = (req: WidgetDataRequest): Record<string, unknown> => {
  const o = (req.widget as unknown as { options?: unknown }).options;
  return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
};

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Dashboard widget types; the dashboard schema must list them for widgets to be saved. */
export const PLUGIN_WIDGET_TYPES = ['plugin_datasource', 'plugin_panel'] as const;

let registered = false;

/** Registers the plugin_datasource and plugin_panel widget runners (idempotent). */
export function registerPluginWidgets(): void {
  if (registered) return;
  registered = true;
  registerWidgetDataRunner('plugin_datasource', datasourceWidget);
  registerWidgetDataRunner('plugin_panel', panelWidget);
}

async function datasourceWidget(ctx: Ctx, req: WidgetDataRequest): Promise<unknown> {
  const o = optionsOf(req);
  const pluginId = str(o.pluginId);
  const datasourceId = str(o.datasourceId);
  if (!pluginId || !datasourceId) throw badRequest('Pick a plugin data source');
  const query = o.query && typeof o.query === 'object' && !Array.isArray(o.query) ? (o.query as Record<string, unknown>) : {};
  // Template variables fill $name placeholders in string query fields.
  const filled = Object.fromEntries(
    Object.entries(query).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, name: string) => req.values[name] || all) : v]),
  );
  const m = getPluginManager(ctx);
  await m.ready();
  const maxDataPoints = typeof o.maxDataPoints === 'number' ? o.maxDataPoints : undefined;
  return { pluginId, datasourceId, result: await m.queryDatasource(pluginId, datasourceId, { query: filled, from: req.from, to: req.to, maxDataPoints }) };
}

async function panelWidget(ctx: Ctx, req: WidgetDataRequest): Promise<unknown> {
  const o = optionsOf(req);
  const pluginId = str(o.pluginId);
  const panelId = str(o.panelId);
  if (!pluginId || !panelId) throw badRequest('Pick a plugin panel');
  // Shared dashboards and reports must not embed pages that talk to the logged-in app.
  if (req.shared) return { url: null, unavailable: 'Plugin panels are not shown on shared dashboards and reports' };
  const m = getPluginManager(ctx);
  await m.ready();
  const url = m.panelUrl(pluginId, panelId);
  if (!url) return { url: null, unavailable: `The plugin ${pluginId} is not installed, is disabled or has no panel "${panelId}"` };
  const panel = m.panels().find((p) => p.pluginId === pluginId && p.panelId === panelId);
  return { url, title: panel?.title ?? panelId, height: panel?.height ?? 300, settings: m.panelSettings(pluginId) };
}
