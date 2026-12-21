import { clsx } from 'clsx';
import { Activity, Bot, Gauge, ListOrdered, RefreshCw, Settings2, Sparkles, TriangleAlert, Zap } from 'lucide-react';
import { useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { GpuServingEngine, GpuServingModel } from '@shared/gpu';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatMs } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { deviceHref, useGpuServing, useRefreshServing } from './api';
import { GpuChart, type GpuChartQuery } from './charts';
import { EngineBadge, ENGINE_META, GPU_DESCRIPTION, GPU_ICON, GpuNav, pct, rate, UtilBar } from './parts';

const ms = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : formatMs(v));

/** p95 when the server exports histograms, otherwise the average (Triton). */
function latency(p95: number | null | undefined, avg: number | null | undefined) {
  if (p95 !== null && p95 !== undefined) return { value: ms(p95), label: 'p95' };
  if (avg !== null && avg !== undefined) return { value: ms(avg), label: 'avg' };
  return { value: '—', label: '' };
}

export default function Serving() {
  useDocumentTitle('Model serving');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const engine = (params.get('engine') ?? '') as GpuServingEngine | '';
  const canRefresh = useCan('responder');
  const range = useTimeRange('6h');
  const serving = useGpuServing();
  const refresh = useRefreshServing();
  const all = useMemo(() => serving.data?.models ?? [], [serving.data]);
  const models = useMemo(() => (engine ? all.filter((m) => m.engine === engine) : all), [all, engine]);
  const slo = serving.data?.ttftSloMs ?? 0;

  const totals = useMemo(() => {
    const live = models.filter((m) => !m.stale);
    const sum = (f: (m: GpuServingModel) => number | null | undefined) => live.reduce((a, m) => a + (f(m) ?? 0), 0);
    const kv = live.map((m) => m.stats.kvCachePct).filter((v): v is number => typeof v === 'number');
    return {
      breaches: live.filter((m) => m.breach).length,
      requests: sum((m) => m.stats.requestRate),
      tokens: sum((m) => m.stats.generationTps),
      queued: sum((m) => m.stats.queueSize),
      kvMax: kv.length ? Math.max(...kv) : null,
      errors: live.filter((m) => (m.stats.errorPct ?? 0) > 0 || m.lastError).length,
    };
  }, [models]);

  const engineFilter = engine ? `{engine:${engine}}` : '{*}';
  const charts = useMemo(() => {
    const q = (metric: string): GpuChartQuery[] => [{ name: 'a', query: `avg:${metric}${engineFilter} by {model}`, label: metric }];
    return {
      ttft: q('gpu.serving.ttft.p95'),
      tokens: q('gpu.serving.tokens.generation'),
      kv: q('gpu.serving.kv_cache'),
      queue: q('gpu.serving.queue.size'),
    };
  }, [engineFilter]);

  const engines = useMemo(() => [...new Set(all.map((m) => m.engine))], [all]);

  return (
    <>
      <PageHeader
        icon={GPU_ICON}
        title="GPU monitoring"
        description={GPU_DESCRIPTION}
        actions={
          <>
            <TimeRangePicker value={range} />
            {canRefresh && (
              <Button size="sm" variant="secondary" icon={<RefreshCw className="size-3.5" />} loading={refresh.isPending} onClick={() => refresh.mutate()}>
                Scrape now
              </Button>
            )}
          </>
        }
      />
      <GpuNav />
      {serving.isLoading ? (
        <LoadingState />
      ) : serving.error ? (
        <ErrorState error={serving.error} onRetry={() => void serving.refetch()} />
      ) : !all.length ? (
        <EmptyState
          icon={<Bot />}
          title="No model servers yet"
          description="Opsvorn scrapes the Prometheus /metrics endpoint of vLLM, TGI and Triton for time to first token, tokens per second, KV cache use and queueing, and links each model to the GPUs it runs on."
          action={
            <ButtonLink to="/gpu/settings#presets" variant="primary" size="sm" icon={<Settings2 className="size-3.5" />}>
              Add a model server
            </ButtonLink>
          }
        />
      ) : (
        <>
          {engines.length > 1 && (
            <div className="mb-4">
              <SegmentedControl<string>
                size="sm"
                value={engine}
                onChange={(v) => setParams(v ? { engine: v } : {}, { replace: true })}
                options={[{ value: '', label: 'All engines', count: all.length }, ...engines.map((e) => ({ value: e, label: ENGINE_META[e].label, count: all.filter((m) => m.engine === e).length }))]}
              />
            </div>
          )}
          <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Stat label="Models" value={models.length} sub={`${models.filter((m) => m.stale).length} stale`} icon={<Sparkles />} />
            <Stat
              label="TTFT SLO breaches"
              value={totals.breaches}
              sub={`p95 above ${ms(slo)}`}
              icon={<TriangleAlert />}
              tone={totals.breaches ? 'rose' : 'emerald'}
            />
            <Stat label="Requests" value={rate(totals.requests)} sub="all models" icon={<Activity />} />
            <Stat label="Generated tokens" value={rate(totals.tokens, ' tok/s')} icon={<Zap />} />
            <Stat label="Queued requests" value={Math.round(totals.queued)} icon={<ListOrdered />} tone={totals.queued > 0 ? 'amber' : 'neutral'} />
            <Stat label="Peak KV cache" value={pct(totals.kvMax)} sub={totals.errors ? `${totals.errors} model(s) with errors` : 'no errors'} icon={<Gauge />} tone={(totals.kvMax ?? 0) >= 90 ? 'amber' : 'neutral'} />
          </div>

          <SectionCard title="Models" description={`Rates and latencies cover the last scrape interval. TTFT target: p95 under ${ms(slo)} (Settings).`} icon={<Bot />} bodyClassName="" className="mb-5">
            <Table>
              <THead>
                <TH>Model</TH>
                <TH className="text-right">Requests</TH>
                <TH className="text-right">TTFT</TH>
                <TH className="text-right">Per token</TH>
                <TH className="text-right">End to end</TH>
                <TH className="text-right">Queue</TH>
                <TH>KV cache</TH>
                <TH className="text-right">Tokens/s</TH>
                <TH>GPUs</TH>
              </THead>
              <tbody>
                {models.map((m) => {
                  const e2e = latency(m.stats.e2eP95Ms, m.stats.e2eAvgMs);
                  const queueTime = latency(m.stats.queueTimeP95Ms, m.stats.queueTimeAvgMs);
                  const errPct = m.stats.errorPct ?? 0;
                  return (
                    <TR key={m.key}>
                      <TD className="max-w-56">
                        <div className="flex items-center gap-2">
                          <EngineBadge engine={m.engine} />
                          <span className="truncate font-medium text-zinc-100" title={m.model}>
                            {m.model}
                          </span>
                          {m.stale && (
                            <Badge tone="slate" className="shrink-0" title={`No successful scrape since ${formatDateTime(m.lastSeenAt)}`}>
                              Stale
                            </Badge>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-zinc-500" title={`${m.url ?? m.server} · last scraped ${formatDateTime(m.lastSeenAt)}`}>
                          {[m.server, m.namespace && m.pod ? `${m.namespace}/${m.pod}` : (m.pod ?? m.host)].filter(Boolean).join(' · ')}
                        </div>
                        {m.lastError && (
                          <div className="mt-0.5 truncate text-xs text-rose-300" title={m.lastError}>
                            {m.lastError}
                          </div>
                        )}
                        {m.llmLink && (
                          <Link to={m.llmLink} className="mt-0.5 inline-block text-xs text-accent-300 hover:text-accent-200">
                            {m.llmCalls ? 'LLM calls →' : 'LLM observability →'}
                          </Link>
                        )}
                      </TD>
                      <TD className="tabular text-right whitespace-nowrap">
                        <div className="text-zinc-200">{rate(m.stats.requestRate)}</div>
                        {errPct > 0 && <div className="text-xs text-rose-300">{pct(errPct, 1)} errors</div>}
                      </TD>
                      <TD className="tabular text-right whitespace-nowrap">
                        <div className={clsx(m.breach ? 'font-medium text-rose-300' : 'text-zinc-200')}>
                          {m.breach && <TriangleAlert className="mr-1 inline size-3 align-[-1px]" />}
                          {ms(m.stats.ttftP95Ms)} <span className="text-[11px] text-zinc-500">p95</span>
                        </div>
                        <div className="text-xs text-zinc-500">{ms(m.stats.ttftP50Ms)} p50</div>
                      </TD>
                      <TD className="tabular text-right whitespace-nowrap">
                        <div className="text-zinc-200">{ms(m.stats.tpotP95Ms)}</div>
                        <div className="text-xs text-zinc-500">{ms(m.stats.tpotP50Ms)} p50</div>
                      </TD>
                      <TD className="tabular text-right whitespace-nowrap">
                        <div className="text-zinc-200">
                          {e2e.value} {e2e.label && <span className="text-[11px] text-zinc-500">{e2e.label}</span>}
                        </div>
                        {m.stats.computeAvgMs !== null && m.stats.computeAvgMs !== undefined && <div className="text-xs text-zinc-500">{ms(m.stats.computeAvgMs)} compute</div>}
                      </TD>
                      <TD className="tabular text-right whitespace-nowrap">
                        <div className={clsx((m.stats.queueSize ?? 0) > 0 ? 'text-amber-300' : 'text-zinc-200')}>
                          {m.stats.queueSize ?? '—'} <span className="text-[11px] text-zinc-500">waiting</span>
                        </div>
                        <div className="text-xs text-zinc-500">
                          {m.stats.running !== null && m.stats.running !== undefined ? `${m.stats.running} running` : queueTime.label ? `${queueTime.value} ${queueTime.label}` : ''}
                        </div>
                      </TD>
                      <TD className="whitespace-nowrap">{m.stats.kvCachePct === null || m.stats.kvCachePct === undefined ? <span className="text-zinc-600">—</span> : <UtilBar value={m.stats.kvCachePct} width="w-12" />}</TD>
                      <TD className="tabular text-right whitespace-nowrap">
                        <div className="text-zinc-200">{rate(m.stats.generationTps, '')} <span className="text-[11px] text-zinc-500">out</span></div>
                        <div className="text-xs text-zinc-500">{rate(m.stats.promptTps, '')} in</div>
                      </TD>
                      <TD>
                        {m.gpus.length ? (
                          <div className="flex flex-col gap-1">
                            {m.gpus.slice(0, 3).map((g) => (
                              <button
                                key={g.uuid}
                                type="button"
                                onClick={() => navigate(deviceHref(g.uuid))}
                                className="flex items-center gap-1.5 text-left text-xs text-zinc-400 hover:text-zinc-100"
                                title={`${g.host} · ${g.label}`}
                              >
                                <span className="w-20 truncate">
                                  {g.host.length > 12 ? `…${g.host.slice(-11)}` : g.host}:{g.index ?? '?'}
                                </span>
                                <UtilBar value={g.util} width="w-10" />
                              </button>
                            ))}
                            {m.gpus.length > 3 && <span className="text-[11px] text-zinc-500">+{m.gpus.length - 3} more</span>}
                          </div>
                        ) : (
                          <span className="text-xs whitespace-nowrap text-zinc-600">Not linked</span>
                        )}
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
          </SectionCard>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <GpuChart
              syncId="gpu-serving"
              title="Time to first token, p95"
              queries={charts.ttft}
              range={range}
              format={(v) => formatMs(v)}
              thresholds={slo ? [{ value: slo, label: 'SLO', color: '#f43f5e', extendDomain: true }] : undefined}
            />
            <GpuChart syncId="gpu-serving" title="Generated tokens per second" queries={charts.tokens} range={range} format={(v) => `${Math.round(v)}`} />
            <GpuChart syncId="gpu-serving" title="KV cache use" queries={charts.kv} range={range} format={(v) => `${Math.round(v)}%`} yMax={100} />
            <GpuChart syncId="gpu-serving" title="Requests waiting" queries={charts.queue} range={range} format={(v) => `${Math.round(v)}`} />
          </div>
        </>
      )}
    </>
  );
}
