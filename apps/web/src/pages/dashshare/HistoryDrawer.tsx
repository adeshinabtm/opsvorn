import { clsx } from 'clsx';
import { Eye, GitCompare, History, RotateCcw } from 'lucide-react';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { WIDGET_META, type Dashboard, type VariableValues, type Widget, type WidgetType } from '@shared/dashboards';
import type { ChangeKind, DashboardVersionSummary, FieldChange, VersionDiffResponse } from '@shared/dashshare';
import { EmptyState, ErrorState, LoadingState } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, pluralize, relativeTime } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { dashboardKeys } from '../dashboards/api';
import { DashboardGrid } from '../dashboards/Grid';
import { WidgetCard, widgetTitle, type WidgetContext } from '../dashboards/widgets';
import { dashshareApi, shareKeys, useVersion, useVersionDiff, useVersions } from './api';
import { rangeLabel, VERSION_KIND_META } from './parts';

type Tab = 'changes' | 'current' | 'preview';

const CHANGE_META: Record<ChangeKind, { label: string; tone: BadgeTone }> = {
  added: { label: 'Added', tone: 'emerald' },
  removed: { label: 'Removed', tone: 'rose' },
  changed: { label: 'Changed', tone: 'amber' },
  moved: { label: 'Moved', tone: 'sky' },
  resized: { label: 'Resized', tone: 'sky' },
};

/** Every saved state of a dashboard: what changed, a preview, and restore. */
export default function HistoryDrawer({
  open,
  onClose,
  dashboard,
  range,
  values,
}: {
  open: boolean;
  onClose: () => void;
  dashboard: Dashboard;
  range: { from: number; to: number };
  values: VariableValues;
}) {
  const versions = useVersions(dashboard.id, open);
  const [picked, setPicked] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>('changes');
  const list = versions.data ?? [];
  const selected = list.find((v) => v.version === picked) ?? list[0] ?? null;

  return (
    <Drawer open={open} onClose={onClose} size="xl" title="Version history" description={`Every save of “${dashboard.title}” is kept, with who made it. Restoring a version keeps the current state in the history too.`}>
      {versions.isPending ? (
        <LoadingState />
      ) : versions.error ? (
        <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
      ) : !list.length ? (
        <EmptyState icon={<History />} title="No history yet" description="Versions are saved every time the dashboard changes." />
      ) : (
        <div className="-mx-5 -my-4 flex h-[calc(100%+2rem)] min-h-0">
          <ol className="w-64 shrink-0 overflow-y-auto border-r border-zinc-800 py-2" aria-label="Versions">
            {list.map((v) => (
              <li key={v.version}>
                <VersionItem v={v} active={selected?.version === v.version} onClick={() => setPicked(v.version)} />
              </li>
            ))}
          </ol>
          <div className="min-w-0 flex-1 overflow-y-auto px-5 py-4">
            {selected && <VersionDetail key={selected.version} dashboard={dashboard} v={selected} tab={tab} onTab={setTab} range={range} values={values} onRestored={onClose} />}
          </div>
        </div>
      )}
    </Drawer>
  );
}

function VersionItem({ v, active, onClick }: { v: DashboardVersionSummary; active: boolean; onClick: () => void }) {
  const kind = VERSION_KIND_META[v.kind];
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'true' : undefined}
      className={clsx(
        'flex w-full cursor-pointer flex-col gap-0.5 border-l-2 px-4 py-2 text-left transition-colors',
        active ? 'border-accent-400 bg-zinc-800/60' : 'border-transparent hover:bg-zinc-800/30',
      )}
    >
      <span className="flex items-center gap-1.5">
        <span className="tabular text-[13px] font-medium text-zinc-100">v{v.version}</span>
        {v.kind !== 'edit' && <Badge tone={kind.tone}>{kind.label}</Badge>}
        {v.current && <Badge tone="emerald">Current</Badge>}
      </span>
      <span className="truncate text-[11px] text-zinc-400" title={formatDateTime(v.savedAt, { year: 'numeric' })}>
        {v.author?.name ?? 'Unknown'} · {relativeTime(v.savedAt)}
      </span>
      <span className="line-clamp-2 text-[11px] text-zinc-500">{v.summary || 'No visible changes'}</span>
    </button>
  );
}

function VersionDetail({
  dashboard,
  v,
  tab,
  onTab,
  range,
  values,
  onRestored,
}: {
  dashboard: Dashboard;
  v: DashboardVersionSummary;
  tab: Tab;
  onTab: (t: Tab) => void;
  range: { from: number; to: number };
  values: VariableValues;
  onRestored: () => void;
}) {
  const canRestore = useCan('responder');
  const restore = useAction(() => dashshareApi.restoreVersion(dashboard.id, v.version), {
    invalidate: [dashboardKeys.one(dashboard.id), dashboardKeys.list, shareKeys.versionsOf(dashboard.id)],
    success: `Restored version ${v.version}`,
    onSuccess: onRestored,
  });
  const ask = async () => {
    const ok = await confirmDialog({
      title: `Restore version ${v.version}?`,
      message: `The dashboard goes back to how it was ${relativeTime(v.savedAt)}. The current state is kept in the history, so you can undo this.`,
      confirmLabel: 'Restore',
    });
    if (ok) restore.mutate();
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-zinc-100">
            Version {v.version} <span className="font-normal text-zinc-500">· {pluralize(v.widgetCount, 'widget')}</span>
          </h3>
          <p className="mt-0.5 text-xs text-zinc-500">
            {VERSION_KIND_META[v.kind].label} by {v.author?.name ?? 'unknown'} · {formatDateTime(v.savedAt, { year: 'numeric' })}
          </p>
        </div>
        {canRestore && (
          <Button
            variant={v.current ? 'secondary' : 'primary'}
            icon={<RotateCcw />}
            disabled={v.current}
            loading={restore.isPending}
            onClick={() => void ask()}
            title={v.current ? 'The dashboard looks like this version now' : undefined}
          >
            {v.current ? 'Current version' : 'Restore this version'}
          </Button>
        )}
      </div>

      <SegmentedControl<Tab>
        value={tab}
        onChange={onTab}
        options={[
          { value: 'changes', label: 'What changed', icon: <GitCompare /> },
          { value: 'current', label: 'Compared with now', icon: <GitCompare /> },
          { value: 'preview', label: 'Preview', icon: <Eye /> },
        ]}
        className="w-fit"
      />

      {tab === 'preview' ? (
        <VersionPreview dashboardId={dashboard.id} version={v.version} range={range} values={values} />
      ) : (
        <VersionDiff dashboardId={dashboard.id} version={v.version} against={tab === 'current' ? 'current' : 'previous'} current={v.current} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- diff

function VersionDiff({ dashboardId, version, against, current }: { dashboardId: string; version: number; against: 'previous' | 'current'; current: boolean }) {
  const diff = useVersionDiff(dashboardId, version, against);
  if (against === 'current' && current) return <EmptyState compact icon={<GitCompare />} title="Same as now" description="The dashboard looks exactly like this version." />;
  if (diff.isPending) return <LoadingState />;
  if (diff.error) return <ErrorState error={diff.error} onRetry={() => void diff.refetch()} />;
  return <DiffView res={diff.data} against={against} />;
}

function DiffView({ res, against }: { res: VersionDiffResponse; against: 'previous' | 'current' }) {
  const d = res.diff;
  const heading =
    against === 'current'
      ? `Going from version ${res.from?.version ?? '?'} to the dashboard as it is now`
      : res.from
        ? `Changes since version ${res.from.version}`
        : 'The first version: everything was added';
  if (d.unchanged) return <EmptyState compact icon={<GitCompare />} title="No changes" description={`${heading}: nothing differs.`} />;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs text-zinc-400">
        {heading}: <span className="text-zinc-200">{d.summary}</span>
      </p>

      {d.meta.length > 0 && (
        <DiffGroup title="Dashboard">
          <div className="rounded-lg border border-zinc-800">
            <Fields fields={d.meta} labels={{ title: 'Title', description: 'Description', tags: 'Tags', defaultRange: 'Default time range' }} />
          </div>
        </DiffGroup>
      )}

      {d.variables.length > 0 && (
        <DiffGroup title="Variables">
          <div className="flex flex-col gap-2">
            {d.variables.map((c) => (
              <div key={c.name} className="rounded-lg border border-zinc-800">
                <div className="flex items-center gap-2 px-3 py-2">
                  <ChangeBadge change={c.change} />
                  <code className="text-xs text-zinc-200">${c.name}</code>
                </div>
                {c.change === 'changed' && c.fields.length > 0 && <Fields fields={c.fields} />}
              </div>
            ))}
          </div>
        </DiffGroup>
      )}

      {d.widgets.length > 0 && (
        <DiffGroup title="Widgets">
          <div className="flex flex-col gap-2">
            {d.widgets.map((c) => (
              <div key={`${c.parentId ?? ''}/${c.id}`} className="rounded-lg border border-zinc-800">
                <div className="flex min-w-0 items-center gap-2 px-3 py-2">
                  <ChangeBadge change={c.change} />
                  <span className="min-w-0 truncate text-[13px] text-zinc-200">{c.title || 'Untitled'}</span>
                  <span className="shrink-0 text-[11px] text-zinc-500">{WIDGET_META[c.type as WidgetType]?.label ?? c.type}</span>
                  {c.parentId && <span className="shrink-0 text-[11px] text-zinc-600">in a group</span>}
                  {c.layout && (
                    <span className="ml-auto shrink-0 font-mono text-[11px] text-zinc-500" title="Grid position: column, row, width × height">
                      {layoutText(c.layout.before)} → {layoutText(c.layout.after)}
                    </span>
                  )}
                </div>
                {c.fields.length > 0 && <Fields fields={c.fields} />}
              </div>
            ))}
          </div>
        </DiffGroup>
      )}
    </div>
  );
}

const layoutText = (l: { x: number; y: number; w: number; h: number }) => `${l.x},${l.y} ${l.w}×${l.h}`;

function DiffGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h4 className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{title}</h4>
      {children}
    </section>
  );
}

function ChangeBadge({ change }: { change: ChangeKind }) {
  const m = CHANGE_META[change];
  return <Badge tone={m.tone}>{m.label}</Badge>;
}

/** Field changes as before/after rows. Long values wrap; at most 40 rows per item. */
function Fields({ fields, labels = {} }: { fields: FieldChange[]; labels?: Record<string, string> }) {
  const shown = fields.slice(0, 40);
  return (
    <div className="divide-y divide-zinc-800/70 border-t border-zinc-800/70">
      {shown.map((f, i) => (
        <div key={`${f.path}-${i}`} className="grid grid-cols-1 gap-1 px-3 py-2 text-xs sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_minmax(0,1fr)] sm:gap-3">
          <code className="truncate text-[11px] text-zinc-400" title={f.path}>
            {labels[f.path] ?? f.path}
          </code>
          <Value value={f.before} missing="not set" tone="before" />
          <Value value={f.after} missing="removed" tone="after" />
        </div>
      ))}
      {fields.length > shown.length && <p className="px-3 py-2 text-[11px] text-zinc-500">{fields.length - shown.length} more fields changed</p>}
    </div>
  );
}

function Value({ value, missing, tone }: { value: unknown; missing: string; tone: 'before' | 'after' }) {
  if (value === undefined) return <span className="text-[11px] text-zinc-600 italic">{missing}</span>;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  return (
    <span
      className={clsx(
        'max-h-32 overflow-y-auto rounded px-1.5 py-0.5 font-mono text-[11px] break-all whitespace-pre-wrap',
        tone === 'before' ? 'bg-rose-500/10 text-rose-200/90 line-through decoration-rose-400/40' : 'bg-emerald-500/10 text-emerald-200/90',
      )}
    >
      {text === '' ? '""' : text}
    </span>
  );
}

// ---------------------------------------------------------------- preview

function VersionPreview({ dashboardId, version, range, values }: { dashboardId: string; version: number; range: { from: number; to: number }; values: VariableValues }) {
  const full = useVersion(dashboardId, version);
  const content = full.data?.content;
  const ctx = useMemo<WidgetContext | null>(() => {
    if (!content) return null;
    const vals = Object.fromEntries(content.variables.map((v) => [v.name, values[v.name] ?? v.default]));
    return { range, values: vals, variables: content.variables, syncId: `history-${dashboardId}-${version}` };
  }, [content, values, range, dashboardId, version]);
  const itemLabel = useCallback((w: Widget) => widgetTitle(w, ctx?.values ?? {}), [ctx]);
  const renderItem = useCallback((w: Widget) => (ctx ? <WidgetCard widget={w} ctx={ctx} /> : null), [ctx]);

  if (full.isPending) return <LoadingState />;
  if (full.error) return <ErrorState error={full.error} onRetry={() => void full.refetch()} />;
  if (!content || !ctx) return null;
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
        <div className="text-[13px] font-medium text-zinc-100">{content.title}</div>
        {content.description && <p className="mt-0.5 line-clamp-2 text-xs text-zinc-500">{content.description}</p>}
        <p className="mt-1 text-[11px] text-zinc-500">
          Default range {rangeLabel(content.defaultRange).toLowerCase()}
          {content.variables.length > 0 && ` · ${content.variables.map((v) => `$${v.name}`).join(', ')}`}
          {content.tags.length > 0 && ` · ${content.tags.join(', ')}`}
          {' · '}
          shown with today’s data
        </p>
      </div>
      {content.widgets.length ? (
        <DashboardGrid widgets={content.widgets} editing={false} itemLabel={itemLabel} renderItem={renderItem} />
      ) : (
        <EmptyState compact title="No widgets" description="This version of the dashboard was empty." />
      )}
    </div>
  );
}
