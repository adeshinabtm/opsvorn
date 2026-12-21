import type { Widget, WidgetOf, WidgetOptionsMap } from '@shared/dashboards';
import { QueryState } from '../../components/data';
import { Field, NumberInput, Select } from '../../components/form';
import { ButtonLink } from '../../components/ui';
import { useSavedQueries, type QueryResult } from '../explorer/api';
import { ParamInputs, SqlField, useSqlCheck } from '../explorer/forms';
import { ResultGrid } from '../explorer/ResultGrid';
import { detectParams } from '../explorer/sqlText';
import { usePluginContributions } from '../plugins/api';
import { fromFormValues, SchemaFields, toFormValues } from '../plugins/fields';
import { PanelFrame } from '../plugins/PanelFrame';
import { ResultView } from '../plugins/Tools';
import type { DatasourceResult, PluginPanelInfo } from '../plugins/types';
import { useCustomWidgetData } from './api';
import type { WidgetContext } from './widgets';

type PluginWidget = WidgetOf<'plugin_panel'> | WidgetOf<'plugin_datasource'>;
type SqlOptions = WidgetOptionsMap['sql'];
type PanelData = Pick<PluginPanelInfo, 'title' | 'url' | 'height'> & { settings: Record<string, unknown> };

export function workspacePrompt(widget: Widget): string | undefined {
  if (widget.type === 'sql' && !widget.options.queryId && !widget.options.sql?.trim()) return 'Enter SQL or choose a shared query.';
  if (widget.type === 'plugin_datasource' && !widget.options.datasourceId) return 'Choose a plugin data source.';
  if (widget.type === 'plugin_panel' && !widget.options.panelId) return 'Choose a plugin panel.';
}

export function SqlOptionsEditor({ options, set }: { options: SqlOptions; set: (patch: Partial<SqlOptions>) => void }) {
  const saved = useSavedQueries();
  const queries = saved.data?.filter((q) => q.shared) ?? [];
  const chosen = queries.find((q) => q.id === options.queryId);
  const sql = options.sql ?? '';
  const params = options.params ?? {};
  const check = useSqlCheck(sql, params);
  return (
    <div className="space-y-3">
      <Field label="Query source" error={saved.error?.message}>
        <Select
          placeholder="Inline SQL"
          options={queries.map((q) => ({ value: q.id, label: q.name }))}
          value={options.queryId ?? ''}
          onChange={(e) => set({ queryId: e.target.value || undefined, sql: undefined, params: undefined })}
        />
      </Field>
      {options.queryId ? (
        chosen && <ParamInputs names={detectParams(chosen.sql)} values={{ ...chosen.params, ...params }} onChange={(p) => set({ params: p })} />
      ) : (
        <SqlField sql={sql} onSql={(v) => set({ sql: v })} params={params} onParams={(p) => set({ params: p })} check={check} rows={5} />
      )}
      <Field label="Row limit">
        <NumberInput className="w-40" min={1} max={10000} value={options.limit ?? 1000} onChange={(limit) => set({ limit: limit ?? undefined })} />
      </Field>
    </div>
  );
}

export function PluginOptionsEditor({ widget, onChange }: { widget: PluginWidget; onChange: (next: PluginWidget) => void }) {
  const contributions = usePluginContributions();
  return (
    <QueryState query={contributions}>
      {({ datasources, panels }) => {
        const available = panels.filter((p) => p.placement.includes('dashboard') && p.url);
        const sources = datasources.filter((ds) => !ds.fields.some((f) => f.secret || f.type === 'password'));
        if (!(widget.type === 'plugin_panel' ? available : sources).length) {
          return (
            <div className="flex flex-wrap items-center gap-3 text-sm text-zinc-400">
              No enabled plugin offers this widget for your team.
              <ButtonLink to="/plugins" target="_blank" rel="noreferrer" size="sm">View plugins</ButtonLink>
            </div>
          );
        }
        if (widget.type === 'plugin_panel') {
          return (
            <Field label="Panel" required>
              <Select
                placeholder="Choose a panel"
                value={widget.options.panelId ? `${widget.options.pluginId}/${widget.options.panelId}` : ''}
                options={available.map((p) => ({ value: `${p.pluginId}/${p.panelId}`, label: `${p.pluginName} · ${p.title}` }))}
                onChange={(e) => {
                  const p = available.find((item) => `${item.pluginId}/${item.panelId}` === e.target.value);
                  onChange({ ...widget, options: { pluginId: p?.pluginId ?? '', panelId: p?.panelId ?? '' } });
                }}
              />
            </Field>
          );
        }
        const selected = sources.find((s) => s.pluginId === widget.options.pluginId && s.datasourceId === widget.options.datasourceId);
        return (
          <div className="space-y-3">
            <Field label="Data source" required>
              <Select
                placeholder="Choose a data source"
                value={selected?.key ?? ''}
                options={sources.map((s) => ({ value: s.key, label: `${s.pluginName} · ${s.name}` }))}
                onChange={(e) => {
                  const ds = sources.find((item) => item.key === e.target.value);
                  onChange({ ...widget, options: { pluginId: ds?.pluginId ?? '', datasourceId: ds?.datasourceId ?? '', query: {} } });
                }}
              />
            </Field>
            {selected && (
              <SchemaFields
                key={selected.key}
                fields={selected.fields}
                value={toFormValues(selected.fields, widget.options.query)}
                onChange={(v) => onChange({ ...widget, options: { ...widget.options, query: fromFormValues(selected.fields, v) } })}
              />
            )}
          </div>
        );
      }}
    </QueryState>
  );
}

export function WorkspaceWidgetBody({ widget, ctx, height }: { widget: WidgetOf<'sql'> | PluginWidget; ctx: WidgetContext; height: number }) {
  const prompt = workspacePrompt(widget);
  const query = useCustomWidgetData<QueryResult | { result: DatasourceResult } | PanelData>(prompt ? null : { widget, ...ctx.range, values: ctx.values });
  if (prompt) return <div className="grid h-full place-items-center px-4 text-center text-xs text-zinc-400">{prompt}</div>;
  return (
    <div className="h-full overflow-auto">
      <QueryState query={query}>
        {(data) => {
          if ('rows' in data) return <ResultGrid columns={data.columns} rows={data.rows} height={Math.max(100, height - 48)} />;
          if ('result' in data) return <ResultView result={data.result} {...ctx.range} />;
          if (widget.type !== 'plugin_panel') throw new Error('Unexpected plugin panel response');
          const { pluginId, panelId } = widget.options;
          return <PanelFrame pluginId={pluginId} panel={{ ...data, id: panelId }} placement="dashboard" range={ctx.range} settings={data.settings} />;
        }}
      </QueryState>
    </div>
  );
}
