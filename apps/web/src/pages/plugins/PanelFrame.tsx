import { LayoutPanelLeft, PowerOff } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTheme, type Theme } from '../../components/command/theme';
import { EmptyState, SectionCard } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useUser } from '../../lib/auth';
import { pluginsApi, usePluginContributions } from './api';
import type { PluginDetail, PluginPanelInfo } from './types';

const MIN_HEIGHT = 80;
const MAX_HEIGHT = 2000;

/** CSS variables a panel gets as its theme (window.opsvorn.theme(), also applied to its document). */
function panelTheme(mode: Theme) {
  const css = getComputedStyle(document.documentElement);
  const color = (token: string) => css.getPropertyValue(`--color-${token}`).trim();
  return {
    mode,
    vars: {
      '--opsvorn-bg': color('zinc-950'),
      '--opsvorn-fg': color('zinc-100'),
      '--opsvorn-text': color('zinc-300'),
      '--opsvorn-muted': color('zinc-400'),
      '--opsvorn-subtle': color('zinc-500'),
      '--opsvorn-border': color('zinc-800'),
      '--opsvorn-surface': color('zinc-900'),
      '--opsvorn-surface-2': color('zinc-800'),
      '--opsvorn-accent': color('orange-300'),
      '--opsvorn-success': color('emerald-400'),
      '--opsvorn-warning': color('amber-400'),
      '--opsvorn-danger': color('rose-400'),
      '--opsvorn-font': css.getPropertyValue('--font-sans'),
      '--opsvorn-mono': css.getPropertyValue('--font-mono'),
    },
  };
}

export interface PanelContext {
  pluginId: string;
  panelId: string;
  placement: 'plugin' | 'dashboard';
  range: { from: string; to: string };
  user: { name: string };
  settings: Record<string, unknown>;
}

interface PanelMessage {
  source: 'opsvorn-panel';
  id: string;
  method: string;
  params: Record<string, unknown> | null;
}

function isPanelMessage(d: unknown): d is PanelMessage {
  if (!d || typeof d !== 'object') return false;
  const m = d as Partial<PanelMessage>;
  return m.source === 'opsvorn-panel' && typeof m.id === 'string' && typeof m.method === 'string';
}

function rangeParam(v: unknown, fallback: string): string | number {
  return typeof v === 'number' || (typeof v === 'string' && v.length > 0 && v.length < 40) ? v : fallback;
}

/**
 * A plugin UI panel: the plugin's page in an iframe sandboxed to scripts only (opaque origin, no
 * same-origin access, no navigation, no network by CSP). It talks to Opsvorn only through the bridge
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
  const mode = useTheme();
  const theme = useMemo(() => panelTheme(mode), [mode]);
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
    const post = (data: Record<string, unknown>) => frame.current?.contentWindow?.postMessage({ source: 'opsvorn-host', ...data }, '*');
    const answer = async (msg: PanelMessage): Promise<unknown> => {
      const params = msg.params ?? {};
      switch (msg.method) {
        case 'ready':
          return { theme, context: contextRef.current };
        case 'context':
          return contextRef.current;
        case 'theme':
          return theme;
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
  }, [pluginId, theme]);

  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ source: 'opsvorn-host', event: 'theme', data: theme }, '*');
  }, [theme]);

  // Tell a loaded panel when the time range or settings change.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    frame.current?.contentWindow?.postMessage({ source: 'opsvorn-host', event: 'context', data: context }, '*');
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
      style={{ height, colorScheme: mode }}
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
