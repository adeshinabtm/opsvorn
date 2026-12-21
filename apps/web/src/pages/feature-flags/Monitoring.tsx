import { FileCode2, FlaskConical, Plus, TriangleAlert } from 'lucide-react';
import { useMemo } from 'react';
import { Link } from 'react-router';
import type { FlagDetail, FlagEnvironment } from '@shared/flags';
import { EmptyState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { ButtonLink } from '../../components/ui';
import { formatCompact, formatLatency, formatNumber, formatPct } from '../../lib/format';
import { useCodeRefs, useExposures, useImpact } from './api';
import { ExperimentStatusBadge, variationColor, VariationChip } from './parts';

export function FlagMonitoring({ flag, env, canEdit }: { flag: FlagDetail; env: FlagEnvironment; canEdit: boolean }) {
  const range = useTimeRange('1d');
  const exposures = useExposures(flag.key, env.key, range.from, range.to);
  const impact = useImpact(flag.key, range.from, range.to);
  const color = (variant: string) => variationColor(flag.variations, variant);
  const exposureSeries = useMemo(
    () => (exposures.data?.series ?? []).map((s) => ({ key: s.variant, label: s.variant, color: variationColor(flag.variations, s.variant), points: s.points as Array<[number, number | null]> })),
    [exposures.data, flag.variations],
  );
  const errorSeries = (impact.data?.errorRate ?? []).map((s) => ({ key: s.variant, label: s.variant, color: color(s.variant), points: s.points }));
  const latencySeries = (impact.data?.latency ?? []).map((s) => ({ key: s.variant, label: s.variant, color: color(s.variant), points: s.points }));
  const total = exposures.data?.total ?? 0;
  const rows = impact.data?.rows ?? [];
  const bestError = Math.min(...rows.map((r) => r.errorRate ?? Infinity));
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-zinc-500">
          Evaluations reported by SDKs in {env.name}, and the spans your services tag with <code className="font-mono text-zinc-400">feature_flag.{flag.key}</code>.
        </p>
        <TimeRangePicker value={range} />
      </div>

      <SectionCard
        title="Evaluations by variation"
        description={`${formatNumber(total)} evaluations in ${env.name} · ${range.label}`}
        bodyClassName="p-4"
        actions={
          total > 0 && (
            <div className="flex flex-wrap items-center gap-3">
              {(exposures.data?.series ?? []).map((s) => (
                <span key={s.variant} className="flex items-center gap-1.5 text-xs text-zinc-400">
                  <span className="size-2 rounded-full" style={{ background: color(s.variant) }} />
                  {s.variant}
                  <span className="tabular text-zinc-500">{formatPct((100 * s.total) / total, 1)}</span>
                </span>
              ))}
            </div>
          )
        }
      >
        <TimeseriesChart
          series={exposureSeries}
          type="bars"
          stacked
          height={200}
          from={range.from}
          to={range.to}
          onZoom={range.setAbsolute}
          loading={exposures.isLoading}
          legend="none"
          emptyLabel={`No evaluations reported in ${env.name} for this range. SDKs report them every few seconds.`}
        />
      </SectionCard>

      <SectionCard
        title="Impact by variation"
        description={
          <>
            Error rate and p95 latency of spans tagged <code className="font-mono">{impact.data?.attribute ?? `@feature_flag.${flag.key}`}</code>, all environments.
          </>
        }
        bodyClassName="p-0"
      >
        {impact.data?.warnings.length ? (
          <div className="flex items-start gap-2 border-b border-zinc-800/70 bg-amber-500/[0.05] px-4 py-2 text-xs text-amber-200">
            <TriangleAlert className="mt-px size-3.5 shrink-0" />
            {impact.data.warnings.join(' · ')}
          </div>
        ) : null}
        {rows.length === 0 ? (
          <EmptyState
            compact
            icon={<TriangleAlert />}
            title={impact.isLoading ? 'Loading…' : 'No tagged spans in this range'}
            description={
              <>
                Add the served variant to your spans, e.g. <code className="font-mono text-zinc-300">span.setAttribute('feature_flag.{flag.key}', variant)</code>, to compare errors and
                latency per variation and to let the release guard compare error rates.
              </>
            }
          />
        ) : (
          <>
            <Table>
              <THead>
                <TH>Variation</TH>
                <TH className="text-right">Spans</TH>
                <TH className="text-right">Error rate</TH>
                <TH className="text-right">p95 latency</TH>
              </THead>
              <tbody>
                {rows.map((r) => (
                  <TR key={r.variant}>
                    <TD>
                      <VariationChip variations={flag.variations} variation={r.variant} />
                    </TD>
                    <TD className="tabular text-right">{formatCompact(r.requests)}</TD>
                    <TD className={`tabular text-right ${r.errorRate !== null && rows.length > 1 && r.errorRate > bestError + 0.5 ? 'text-rose-300' : ''}`}>
                      {r.errorRate === null ? '—' : formatPct(r.errorRate, 2)}
                    </TD>
                    <TD className="tabular text-right">{r.p95 === null ? '—' : formatLatency(r.p95)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
            <div className="grid gap-4 border-t border-zinc-800/70 p-4 lg:grid-cols-2">
              <div>
                <div className="mb-2 text-xs font-medium text-zinc-400">Error rate</div>
                <TimeseriesChart series={errorSeries} height={170} from={range.from} to={range.to} format={(v) => (v === 0 ? '0%' : formatPct(v, v < 1 ? 2 : 1))} syncId="flag-impact" onZoom={range.setAbsolute} />
              </div>
              <div>
                <div className="mb-2 text-xs font-medium text-zinc-400">p95 latency</div>
                <TimeseriesChart series={latencySeries} height={170} from={range.from} to={range.to} format={(v) => (v === 0 ? '0ms' : formatLatency(v))} syncId="flag-impact" onZoom={range.setAbsolute} />
              </div>
            </div>
          </>
        )}
      </SectionCard>

      <div className="grid gap-4 lg:grid-cols-2">
        <CodeRefs flagKey={flag.key} />
        <SectionCard
          icon={<FlaskConical />}
          title="Experiments"
          description="Measure what each variation does to your metrics."
          actions={
            canEdit &&
            !flag.archived && (
              <ButtonLink to={`/feature-flags/experiments?new=${encodeURIComponent(flag.key)}`} size="xs" variant="ghost" icon={<Plus />}>
                New experiment
              </ButtonLink>
            )
          }
          bodyClassName="p-0"
        >
          {flag.experiments.length === 0 ? (
            <p className="px-4 py-5 text-xs text-zinc-500">No experiments on this flag yet.</p>
          ) : (
            <ul className="divide-y divide-zinc-800/70">
              {flag.experiments.map((x) => (
                <li key={x.id}>
                  <Link to={`/feature-flags/experiments/${x.id}`} className="flex items-center gap-3 px-4 py-2.5 text-[13px] text-zinc-200 hover:bg-zinc-800/30">
                    <span className="min-w-0 flex-1 truncate">{x.name}</span>
                    <span className="text-xs text-zinc-500">{x.envKey}</span>
                    <ExperimentStatusBadge status={x.status} />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>
    </div>
  );
}

function CodeRefs({ flagKey }: { flagKey: string }) {
  const refs = useCodeRefs(flagKey);
  const list = refs.data ?? [];
  const repos = [...new Set(list.map((r) => `${r.repository}@${r.branch}`))];
  return (
    <SectionCard icon={<FileCode2 />} title="Code references" description="Where the code reads this flag, as reported by your CI." bodyClassName="p-0">
      {list.length === 0 ? (
        <div className="px-4 py-5 text-xs text-zinc-500">
          {refs.isLoading ? (
            'Loading…'
          ) : (
            <>
              None reported. Add the code-reference scan from{' '}
              <Link to="/feature-flags/setup#code-refs" className="text-accent-300 hover:underline">
                Setup
              </Link>{' '}
              to your CI so you know where to clean up.
            </>
          )}
        </div>
      ) : (
        <div className="max-h-80 overflow-y-auto">
          {repos.map((repo) => {
            const items = list.filter((r) => `${r.repository}@${r.branch}` === repo);
            return (
              <div key={repo} className="border-b border-zinc-800/70 last:border-0">
                <div className="flex items-center justify-between bg-zinc-900/60 px-4 py-1.5 text-xs text-zinc-400">
                  <span className="font-mono">{repo}</span>
                  <span>
                    {items.length} · <RelativeTime value={items[0]?.updatedAt} />
                  </span>
                </div>
                <ul>
                  {items.map((r) => (
                    <li key={`${r.path}:${r.line}`} className="px-4 py-1.5">
                      <div className="font-mono text-xs text-zinc-300">
                        {r.path}
                        <span className="text-zinc-500">:{r.line}</span>
                      </div>
                      {r.snippet && <pre className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{r.snippet}</pre>}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      )}
    </SectionCard>
  );
}
