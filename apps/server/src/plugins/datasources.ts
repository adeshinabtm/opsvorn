// Plugin data sources for the rest of Opsvorn: a registry other features (dashboards, the app builder,
// notebooks) can list and query, and the dashboard widget runners plugin_datasource (a data source
// query rendered as a chart or table) and plugin_panel (an iframe panel).
import { assertPermission, type AuthUser } from '../auth';
import { registerWidgetDataRunner, type WidgetDataRequest } from '../dashboards/widget-data';
import type { Ctx } from '../engine/context';
import { badRequest, forbidden } from '../lib/util';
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

async function widgetPlugin(ctx: Ctx, req: WidgetDataRequest, pluginId: string) {
  if (req.shared || !req.user) throw forbidden('Plugin widgets require a workspace member');
  assertPermission(req.user, 'workspace.read');
  const m = getPluginManager(ctx);
  await m.ready();
  await m.assertCanUse(req.user, pluginId);
  return m;
}

async function datasourceWidget(ctx: Ctx, req: WidgetDataRequest): Promise<unknown> {
  if (req.widget.type !== 'plugin_datasource') throw badRequest('Pick a plugin data source');
  const { pluginId, datasourceId, query, maxDataPoints } = req.widget.options;
  const m = await widgetPlugin(ctx, req, pluginId);
  // Template variables fill $name placeholders in string query fields.
  const filled = Object.fromEntries(
    Object.entries(query).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, name: string) => req.values[name] || all) : v]),
  );
  return { pluginId, datasourceId, result: await m.queryDatasource(pluginId, datasourceId, { query: filled, from: req.from, to: req.to, maxDataPoints }) };
}

async function panelWidget(ctx: Ctx, req: WidgetDataRequest): Promise<unknown> {
  if (req.widget.type !== 'plugin_panel') throw badRequest('Pick a plugin panel');
  const { pluginId, panelId } = req.widget.options;
  const m = await widgetPlugin(ctx, req, pluginId);
  const panel = m.panels().find((p) => p.pluginId === pluginId && p.panelId === panelId && p.placement.includes('dashboard'));
  if (!panel) throw badRequest('This panel is not available on dashboards');
  const url = m.panelUrl(pluginId, panelId);
  if (!url) throw badRequest('Enable the plugin to display this panel');
  return { url, title: panel.title, height: panel.height, settings: m.panelSettings(pluginId) };
}
