// Step 2 of a query monitor: the chart of what the monitor evaluates over a recent range, with
// the thresholds, and how each group would come out if the monitor ran now.
import { clsx } from 'clsx';
import { CircleAlert, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { formatMonitorValue, GROUP_STATUSES, groupNoun, type Detection, type EvaluatedGroup, type MonitorPreview } from '@shared/monitorquery';
import { SegmentedControl } from '../../../components/form';
import { Table, TD, TH, THead, TR } from '../../../components/data';
import { Badge, Button, Spinner } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { PREVIEW_RANGES, type PreviewRange, type TelemetryPreview } from './api';
import { MonitorChart } from './MonitorChart';
import { EVAL_STATUS_META, GROUP_STATUS_META, GroupStatusBadge } from './parts';

/** Range picker and activity indicator for a step's header. */
export function PreviewRangeControl({ tele }: { tele: TelemetryPreview }) {
  const busy = Boolean(tele.plan.config) && (tele.settling || tele.query.isFetching);
  return (
    <>
      {busy && <Spinner className="size-3.5 text-zinc-500" />}
      <SegmentedControl<PreviewRange> size="sm" value={tele.range} onChange={tele.setRange} options={PREVIEW_RANGES.map((r) => ({ value: r.value, label: r.label }))} />
    </>
  );
}

/** Placeholder shown instead of the preview while the definition cannot be previewed. */
export function PreviewPlaceholder({ blocked, empty, height = 220 }: { blocked: string | null; empty: ReactNode; height?: number }) {
  return (
    <div className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-zinc-800 px-6 text-center" style={{ height }}>
      {blocked ? (
        <>
          <p className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
            <CircleAlert className="size-3.5 text-rose-400" />
            Fix the definition above to see the preview
          </p>
          <p className="max-w-xl text-xs text-zinc-500">{blocked}</p>
        </>
      ) : (
        <p className="text-xs text-zinc-500">{empty}</p>
      )}
    </div>
  );
}

export function PreviewError({ error, height = 220 }: { error: unknown; height?: number }) {
  return (
    <div className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-rose-500/25 bg-rose-500/5 px-6 text-center" style={{ height }} role="alert">
      <p className="flex items-center gap-1.5 text-xs font-medium text-rose-200">
        <CircleAlert className="size-3.5" />
        The preview failed
      </p>
      <p className="max-w-xl text-xs text-rose-300/80">{errorMessage(error)}</p>
    </div>
  );
}

export function PreviewWarnings({ warnings, className }: { warnings: string[]; className?: string }) {
  if (!warnings.length) return null;
  return (
    <ul className={clsx('flex flex-col gap-1', className)}>
      {warnings.map((w) => (
        <li key={w} className="flex items-start gap-1.5 text-xs text-amber-300/90">
          <TriangleAlert className="mt-px size-3.5 shrink-0" />
          <span>{w}</span>
        </li>
      ))}
    </ul>
  );
}

/** "Would alert · 2 hosts alerting: …" for the evaluation the preview ran. */
export function EvaluationStatus({ preview, evaluable, noun, notEvaluated }: { preview: MonitorPreview; evaluable: boolean; noun: string; notEvaluated?: ReactNode }) {
  const e = preview.evaluation;
  if (!evaluable) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge tone="neutral">Not evaluated</Badge>
        <span className="text-zinc-500">{notEvaluated ?? 'Set the alert threshold to see what would alert.'}</span>
      </div>
    );
  }
  const meta = EVAL_STATUS_META[e.status];
  const counts = GROUP_STATUSES.filter((s) => s !== 'ok' && e.counts[s] > 0);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-preview-status={e.status}>
      <Badge tone={meta.tone}>{meta.label}</Badge>
      <span className="min-w-0 text-zinc-300">{e.message}</span>
      {e.total > 1 && (
        <span className="text-zinc-500">
          {e.total} {noun}
          {counts.length > 0 && ': '}
          {counts.map((s, i) => (
            <span key={s} className={GROUP_STATUS_META[s].text}>
              {i > 0 && ', '}
              {e.counts[s]} {GROUP_STATUS_META[s].label.toLowerCase()}
            </span>
          ))}
        </span>
      )}
    </div>
  );
}

/** The evaluated groups, worst first; clicking one focuses its band on the chart. */
export function GroupsTable({
  groups,
  total,
  detection,
  unit,
  focus,
  onFocus,
  groupTitle = 'Group',
  valueTitle = 'Value',
  limit = 8,
  extra,
}: {
  groups: EvaluatedGroup[];
  total: number;
  detection: Detection;
  unit?: string | null;
  focus?: string | null;
  onFocus?: (key: string | null) => void;
  groupTitle?: string;
  valueTitle?: string;
  limit?: number;
  /** An extra cell per group (e.g. a link), shown last. */
  extra?: (g: EvaluatedGroup) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  const rows = all ? groups : groups.slice(0, limit);
  return (
    <div className="flex flex-col gap-2">
      <Table className="rounded-lg border border-zinc-800/70">
        <THead>
          <TH className="w-24">Status</TH>
          <TH>{groupTitle}</TH>
          <TH className="text-right">{valueTitle}</TH>
          <TH className="hidden md:table-cell">Note</TH>
          {extra && <TH className="w-px" />}
        </THead>
        <tbody>
          {rows.map((g) => (
            <TR key={g.key} onClick={onFocus ? () => onFocus(focus === g.key ? null : g.key) : undefined} selected={focus === g.key}>
              <TD>
                <GroupStatusBadge status={g.status} />
              </TD>
              <TD className="w-full max-w-0 truncate font-mono text-xs text-zinc-200" title={g.label}>
                {g.label || '(all)'}
              </TD>
              <TD className="tabular text-right whitespace-nowrap text-zinc-200">{formatMonitorValue(g.value, detection, unit)}</TD>
              <TD className="hidden max-w-56 truncate text-xs text-zinc-500 md:table-cell" title={g.reason ?? undefined}>
                {g.reason ?? ''}
              </TD>
              {extra && <TD className="text-right whitespace-nowrap">{extra(g)}</TD>}
            </TR>
          ))}
        </tbody>
      </Table>
      {(groups.length > limit || total > groups.length) && (
        <div className="flex items-center gap-3 text-xs text-zinc-500">
          {groups.length > limit && (
            <Button size="xs" variant="ghost" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${groups.length}`}
            </Button>
          )}
          {total > groups.length && (
            <span>
              Showing the {groups.length} worst of {total}.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export function PreviewPanel({ detection, groupBy, tele, emptyHint }: { detection: Detection; groupBy: string[]; tele: TelemetryPreview; emptyHint: ReactNode }) {
  const [focus, setFocus] = useState<string | null>(null);
  const { plan, query } = tele;
  if (!plan.config) return <PreviewPlaceholder blocked={plan.blocked} empty={emptyHint} height={260} />;
  if (query.isError && !query.isFetching) return <PreviewError error={query.error} height={260} />;
  const preview = query.data;
  const noun = groupNoun(groupBy, 2);
  const e = preview?.evaluation;
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="monitor-preview">
      <div className="min-h-5">
        {preview ? <EvaluationStatus preview={preview} evaluable={plan.evaluable} noun={noun} /> : <span className="text-xs text-zinc-500">Evaluating…</span>}
      </div>
      <MonitorChart preview={preview} detection={detection} showThresholds={plan.evaluable} focus={focus} loading={!preview || tele.settling || query.isFetching} height={260} />
      {preview && <PreviewWarnings warnings={preview.warnings} />}
      {e && groupBy.length > 0 && e.groups.length > 0 && (
        <GroupsTable
          groups={plan.evaluable ? e.groups : e.groups.map((g) => (g.status === 'no_data' ? g : { ...g, status: 'ok' as const }))}
          total={e.total}
          detection={detection}
          unit={preview?.unit}
          focus={focus}
          onFocus={setFocus}
          groupTitle={groupNoun(groupBy, 1).replace(/^./, (c) => c.toUpperCase())}
        />
      )}
    </div>
  );
}
