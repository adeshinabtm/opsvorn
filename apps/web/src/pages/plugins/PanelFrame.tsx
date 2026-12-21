import { LayoutPanelLeft, PowerOff } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState, SectionCard } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useUser } from '../../lib/auth';
import { pluginsApi, usePluginContributions } from './api';
import type { PluginDetail, PluginPanelInfo } from './types';

const MIN_HEIGHT = 80;
const MAX_HEIGHT = 2000;

/** CSS variables a panel gets as its theme (window.vigil.theme(), also applied to its document). */
export const PANEL_THEME = {
  mode: 'dark' as const,
  vars: {
    '--vigil-bg': '#09090b',
    '--vigil-fg': '#f4f4f5',
    '--vigil-text': '#d4d4d8',
    '--vigil-muted': '#a1a1aa',
    '--vigil-subtle': '#71717a',
    '--vigil-border': '#27272a',
    '--vigil-surface': '#18181b',
    '--vigil-surface-2': '#27272a',
    '--vigil-accent': '#818cf8',
    '--vigil-success': '#34d399',
    '--vigil-warning': '#fbbf24',
    '--vigil-danger': '#fb7185',
    '--vigil-font': 'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    '--vigil-mono': '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  },
};

export interface PanelContext {
  pluginId: string;
  panelId: string;
  placement: 'plugin' | 'dashboard';
  range: { from: string; to: string };
  user: { name: string };
  settings: Record<string, unknown>;
}

interface PanelMessage {
  source: 'vigil-panel';
  id: string;
  method: string;
  params: Record<string, unknown> | null;
}

function isPanelMessage(d: unknown): d is PanelMessage {
  if (!d || typeof d !== 'object') return false;
  const m = d as Partial<PanelMessage>;
  return m.source === 'vigil-panel' && typeof m.id === 'string' && typeof m.method === 'string';
}

function rangeParam(v: unknown, fallback: string): string | number {
  return typeof v === 'number' || (typeof v === 'string' && v.length > 0 && v.length < 40) ? v : fallback;
}

/**
 * A plugin UI panel: the plugin's page in an iframe sandboxed to scripts only (opaque origin, no
 * same-origin access, no navigation, no network by CSP). It talks to Vigil only through the bridge
 * messages answered here, and only about its own plugin: it can run that plugin's data sources,
 * read its non-secret settings and the time range, size itself and ask to open http(s) links.
 */
export function PanelFrame({
  pluginId,
  panel,
  placement,
  range,
  settings,
  className,
}: {
  pluginId: string;
  panel: Pick<PluginPanelInfo, 'id' | 'title' | 'url' | 'height'>;
  placement: PanelContext['placement'];
  range: { from: number; to: number };
  settings: Record<string, unknown>;
  className?: string;
}) {
  const user = useUser();
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(panel.height);
  const context = useMemo<PanelContext>(
    () => ({
      pluginId,
      panelId: panel.id,
      placement,
      range: { from: new Date(range.from).toISOString(), to: new Date(range.to).toISOString() },
      user: { name: user.name },
      settings,
    }),
    [pluginId, panel.id, placement, range.from, range.to, user.name, settings],
  );
  const contextRef = useRef(context);
  contextRef.current = context;

  useEffect(() => {
    const post = (data: Record<string, unknown>) => frame.current?.contentWindow?.postMessage({ source: 'vigil-host', ...data }, '*');
    const answer = async (msg: PanelMessage): Promise<unknown> => {
      const params = msg.params ?? {};
      switch (msg.method) {
        case 'ready':
          return { theme: PANEL_THEME, context: contextRef.current };
        case 'context':
          return contextRef.current;
        case 'theme':
          return PANEL_THEME;
        case 'resize': {
          const h = Number(params.height);
          if (!Number.isFinite(h)) throw new Error('height must be a number');
          const clamped = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, h)));
          setHeight(clamped);
          return { height: clamped };
        }
        case 'open': {
          const url = typeof params.url === 'string' ? params.url : '';
          if (!/^https?:\/\//i.test(url)) throw new Error('Only http(s) links can be opened');
          window.open(url, '_blank', 'noopener,noreferrer');
          return null;
        }
        case 'query': {
          if (typeof params.datasource !== 'string' || !params.datasource) throw new Error('datasource is required');
          const query = params.query && typeof params.query === 'object' && !Array.isArray(params.query) ? (params.query as Record<string, unknown>) : {};
          const r = params.range && typeof params.range === 'object' ? (params.range as Record<string, unknown>) : {};
          const ctx = contextRef.current;
          const res = await pluginsApi.query(pluginId, params.datasource, { query, from: rangeParam(r.from, ctx.range.from), to: rangeParam(r.to, ctx.range.to) });
          return res.result;
        }
        default:
          throw new Error(`Unknown bridge method ${msg.method}`);
      }
    };
    const onMessage = (ev: MessageEvent) => {
      // Only the panel's own frame: any other window (including other panels) is ignored.
      if (!frame.current || ev.source !== frame.current.contentWindow || !isPanelMessage(ev.data)) return;
      const msg = ev.data;
      answer(msg).then(
        (result) => post({ id: msg.id, ok: true, result }),
        (err: unknown) => post({ id: msg.id, ok: false, error: errorMessage(err) }),
      );
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [pluginId]);

  // Tell a loaded panel when the time range or settings change.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    frame.current?.contentWindow?.postMessage({ source: 'vigil-host', event: 'context', data: context }, '*');
  }, [context]);

  if (!panel.url) return null;
  return (
    <iframe
      ref={frame}
      src={panel.url}
      title={panel.title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      loading="lazy"
      className={className ?? 'block w-full rounded-md border-0 bg-transparent'}
      style={{ height }}
      data-testid="plugin-panel-frame"
    />
  );
}

const NO_SETTINGS: Record<string, unknown> = {};

export function PanelsTab({ p }: { p: PluginDetail }) {
  const range = useTimeRange('1d', { refreshMs: null });
  const contributions = usePluginContributions();
  if (!p.enabled || p.panels.every((x) => !x.url)) {
    return (
      <EmptyState
        icon={<PowerOff />}
        title="Panels are off"
        description={p.enabled ? 'The kill switch or a load error keeps this plugin’s panels from loading.' : `Enable ${p.name} to show its panels.`}
      />
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-zinc-500">Panels run in a sandboxed frame. They can only read this plugin’s data sources, non-secret settings and the time range.</p>
        <TimeRangePicker value={range} liveControl={false} />
      </div>
      {p.panels.map((panel) => {
        const settings = contributions.data?.panels.find((c) => c.pluginId === p.id && c.panelId === panel.id)?.settings ?? NO_SETTINGS;
        return (
          <SectionCard
            key={panel.id}
            title={panel.title}
            description={panel.description}
            icon={<LayoutPanelLeft />}
            actions={panel.placement.map((pl) => (
              <Badge key={pl} tone="neutral">
                {pl}
              </Badge>
            ))}
            bodyClassName="p-2"
          >
            <PanelFrame pluginId={p.id} panel={panel} placement="plugin" range={{ from: range.from, to: range.to }} settings={settings} />
          </SectionCard>
        );
      })}
    </div>
  );
}
