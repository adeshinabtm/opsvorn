import type { NamingScheme, PackDashboardInfo, PackDetail, PackMonitorInfo, PackResource, PackWidgetPreview } from '@shared/packs';
import { clsx } from 'clsx';
import { ExternalLink, LayoutDashboard, Siren, Sparkles } from 'lucide-react';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { SeverityBadge } from '../../components/status';
import { Badge, Card } from '../../components/ui';
import { Callout, plural, RESOURCE_STATE_META, SchemePicker, schemeLabel } from './parts';

/** The installed resource for a definition key, including one the user deleted. */
function installed(pack: PackDetail, kind: PackResource['kind'], key: string): PackResource | undefined {
  return pack.installation?.items.find((i) => i.kind === kind && i.key === key);
}

/** Links to an installed resource; flags one the user edited or deleted since the install. */
function InstalledLink({ res, label, className }: { res: PackResource; label: string; className: string }) {
  if (res.state === 'missing') {
    return (
      <Badge tone={RESOURCE_STATE_META.missing.tone} title="Deleted after install; reinstall to recreate it">
        {RESOURCE_STATE_META.missing.label}
      </Badge>
    );
  }
  return (
    <Link
      to={res.url}
      title={res.state === 'modified' ? 'Edited after install; reinstalling or upgrading keeps your edits' : undefined}
      className={clsx('inline-flex items-center gap-1 rounded-md transition-colors', className, res.state === 'modified' ? 'bg-amber-500/10 text-amber-200 hover:bg-amber-500/20' : 'bg-zinc-800/70 text-zinc-200 hover:bg-zinc-700/70')}
    >
      {res.state === 'modified' ? `${label} · ${RESOURCE_STATE_META.modified.label}` : label}
      <ExternalLink className="size-3" />
    </Link>
  );
}

// ---------------------------------------------------------------- dashboards

export function DashboardsTab({ pack }: { pack: PackDetail }) {
  return (
    <div className="flex flex-col gap-5">
      <p className="max-w-3xl text-xs leading-relaxed text-zinc-500">
        {pack.installation
          ? 'Installed dashboards carry the pack’s tag and stay linked to it: reinstalling or upgrading updates them, and edits you make are detected and kept.'
          : `Installing ${pack.name} creates ${plural(pack.dashboards.length, 'dashboard')} scoped to the environment and service you pick, with template variables to narrow them further.`}
      </p>
      {pack.dashboards.map((d) => {
        const res = installed(pack, 'dashboard', d.key);
        return (
          <Card key={d.key} className="overflow-hidden">
            <div className="flex items-start justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
              <div className="flex min-w-0 items-start gap-2.5">
                <LayoutDashboard className="mt-0.5 size-4 shrink-0 text-zinc-500" />
                <div className="min-w-0">
                  <h3 className="text-[13px] font-semibold text-zinc-100">{d.title}</h3>
                  <p className="mt-0.5 text-xs text-zinc-500">{d.description}</p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-[11px] text-zinc-500">{plural(d.widgets.length, 'widget')}</span>
                {res && <InstalledLink res={res} label="Open" className="px-2 py-1 text-xs" />}
              </div>
            </div>
            <div className="bg-zinc-950/40 p-3">
              <DashboardPreview dashboard={d} />
            </div>
          </Card>
        );
      })}
    </div>
  );
}

/** A wireframe of the dashboard laid out on its 12-column grid. */
export function DashboardPreview({ dashboard, compact }: { dashboard: PackDashboardInfo; compact?: boolean }) {
  const rows = dashboard.widgets.reduce((n, w) => Math.max(n, w.y + w.h), 0);
  return (
    <div className={clsx('relative', compact && 'max-h-64 overflow-hidden')}>
      <div
        className="grid gap-1.5"
        style={{ gridTemplateColumns: 'repeat(12, minmax(0, 1fr))', gridTemplateRows: `repeat(${rows}, ${compact ? 12 : 14}px)` }}
        aria-label={`Layout of ${dashboard.title}`}
        role="img"
      >
        {dashboard.widgets.map((w, i) => (
          <div
            key={i}
            className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-1.5"
            style={{ gridColumn: `${w.x + 1} / span ${w.w}`, gridRow: `${w.y + 1} / span ${w.h}` }}
            title={w.title}
          >
            <span className="truncate text-[10px] leading-tight font-medium text-zinc-400">{w.title}</span>
            <div className="mt-1 min-h-0 flex-1">
              <WidgetGlyph widget={w} />
            </div>
          </div>
        ))}
      </div>
      {compact && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-zinc-900 to-transparent" />}
    </div>
  );
}

/** Deterministic pseudo-random numbers so a widget always draws the same shape. */
function seeded(text: string) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

const Bar = ({ className, w }: { className?: string; w: string }) => <span className={clsx('block h-1.5 rounded-full bg-zinc-700/70', className)} style={{ width: w }} />;

function WidgetGlyph({ widget }: { widget: PackWidgetPreview }) {
  const shape = useMemo(() => {
    const rnd = seeded(`${widget.type}:${widget.title}`);
    return Array.from({ length: 24 }, () => rnd());
  }, [widget.type, widget.title]);

  switch (widget.type) {
    case 'timeseries': {
      const pts = shape.map((v, i) => `${(i / (shape.length - 1)) * 100},${4 + (1 - (0.35 + 0.55 * (0.6 * v + 0.4 * (shape[i - 1] ?? v)))) * 26}`);
      return (
        <svg viewBox="0 0 100 30" preserveAspectRatio="none" className="size-full">
          <polygon points={`0,30 ${pts.join(' ')} 100,30`} className="fill-accent-500/10" />
          <polyline points={pts.join(' ')} className="fill-none stroke-accent-400/80" strokeWidth={1.2} vectorEffect="non-scaling-stroke" />
        </svg>
      );
    }
    case 'query_value':
      return (
        <div className="flex h-full items-center justify-center gap-1">
          <span className="block h-3.5 w-1/3 max-w-16 rounded bg-zinc-600/60" />
          <span className="block h-1.5 w-3 self-end rounded-full bg-zinc-700/70" />
        </div>
      );
    case 'toplist':
      return (
        <div className="flex h-full flex-col justify-start gap-1 overflow-hidden">
          {shape.slice(0, 5).map((v, i) => (
            <span key={i} className="block h-1.5 shrink-0 rounded-full bg-sky-500/40" style={{ width: `${92 - i * 15 - v * 8}%` }} />
          ))}
        </div>
      );
    case 'table':
      return (
        <div className="flex h-full flex-col gap-1 overflow-hidden">
          {shape.slice(0, 6).map((v, i) => (
            <div key={i} className={clsx('flex shrink-0 gap-1.5', i === 0 && 'opacity-60')}>
              <Bar w={`${30 + v * 20}%`} />
              <Bar w="18%" />
              <Bar w="14%" />
            </div>
          ))}
        </div>
      );
    case 'log_stream':
      return (
        <div className="flex h-full flex-col gap-1 overflow-hidden">
          {shape.slice(0, 8).map((v, i) => (
            <div key={i} className="flex shrink-0 items-center gap-1.5">
              <span className={clsx('size-1 shrink-0 rounded-full', v > 0.85 ? 'bg-rose-400' : v > 0.7 ? 'bg-amber-400' : 'bg-zinc-500')} />
              <Bar w={`${45 + v * 50}%`} className="h-1 bg-zinc-700/60" />
            </div>
          ))}
        </div>
      );
    case 'monitor_summary':
    case 'alert_list':
      return (
        <div className="flex h-full flex-col gap-1 overflow-hidden">
          {shape.slice(0, 6).map((v, i) => (
            <div key={i} className="flex shrink-0 items-center gap-1.5">
              <span
                className={clsx(
                  'size-1.5 shrink-0 rounded-full',
                  widget.type === 'alert_list' ? (v > 0.5 ? 'bg-rose-400' : 'bg-amber-400') : v > 0.8 ? 'bg-rose-400' : v > 0.65 ? 'bg-amber-400' : 'bg-emerald-400',
                )}
              />
              <Bar w={`${40 + v * 45}%`} />
            </div>
          ))}
        </div>
      );
    case 'note':
      return (
        <div className="flex h-full flex-col gap-1 overflow-hidden">
          {shape.slice(0, 5).map((v, i) => (
            <Bar key={i} w={`${55 + v * 40}%`} className="h-1 shrink-0 bg-zinc-700/50" />
          ))}
        </div>
      );
    default:
      return <div className="h-full rounded bg-zinc-800/50" />;
  }
}

// ---------------------------------------------------------------- monitors

const TYPE_LABELS: Record<PackMonitorInfo['type'], string> = { metric: 'Metric', log: 'Log', apm: 'APM' };

export function MonitorsTab({ pack, loading, onScheme }: { pack: PackDetail; loading: boolean; onScheme: (s: NamingScheme) => void }) {
  const sorted = useMemo(() => [...pack.monitors].sort((a, b) => Number(b.recommended) - Number(a.recommended)), [pack.monitors]);
  const recommended = pack.monitors.filter((m) => m.recommended).length;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-xs leading-relaxed text-zinc-500">
          {recommended === pack.monitors.length
            ? `All ${plural(pack.monitors.length, 'monitor')} are recommended and created when you install.`
            : `${plural(recommended, 'recommended monitor')} ${recommended === 1 ? 'is' : 'are'} created when you install; pick any of the others in the install dialog.`}{' '}
          Monitors are tagged <code className="rounded bg-zinc-800 px-1 font-mono text-[11px] text-zinc-300">pack:{pack.id}</code> and page through the service you choose.
        </p>
        <SchemePicker pack={pack} loading={loading} onScheme={onScheme} />
      </div>
      <div className={clsx('flex flex-col gap-3 transition-opacity', loading && 'opacity-60')}>
        {sorted.map((m) => (
          <MonitorCard key={m.key} pack={pack} monitor={m} />
        ))}
      </div>
    </div>
  );
}

function MonitorCard({ pack, monitor: m }: { pack: PackDetail; monitor: PackMonitorInfo }) {
  const res = installed(pack, 'monitor', m.key);
  const unavailable = !m.schemes.includes(pack.previewScheme);
  return (
    <Card className="px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <Siren className="size-4 shrink-0 text-zinc-500" />
          <h3 className="truncate text-[13px] font-semibold text-zinc-100">{m.name}</h3>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {m.recommended && (
            <Badge tone="accent" icon={<Sparkles />}>
              Recommended
            </Badge>
          )}
          <Badge tone="neutral">{TYPE_LABELS[m.type]}</Badge>
          <SeverityBadge severity={m.severity} />
          {res && <InstalledLink res={res} label="Installed" className="px-2 py-0.5 text-xs" />}
        </div>
      </div>
      {m.description && <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">{m.description}</p>}
      <div className="mt-2.5 grid gap-2 md:grid-cols-[minmax(0,1fr)_auto]">
        <code className="block overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono text-[11px] whitespace-pre text-zinc-300">{m.query}</code>
        <span className="flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 py-1.5 font-mono text-[11px] text-zinc-400" title="Alert condition">
          {m.condition}
        </span>
      </div>
      {unavailable && (
        <Callout tone="warn" className="mt-2.5">
          {schemeLabel(pack.previewScheme)} names lack a metric this monitor needs, so it is skipped when installing with them
          {m.schemes.length ? ` (works with ${m.schemes.map(schemeLabel).join(', ')})` : ''}.
        </Callout>
      )}
    </Card>
  );
}
