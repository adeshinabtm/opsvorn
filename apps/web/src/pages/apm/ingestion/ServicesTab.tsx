import { clsx } from 'clsx';
import { Filter, Pencil, Plus, PlugZap, Waypoints } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { SamplingOverview, SamplingOverviewRow, SamplingRule } from '@shared/sampling';
import { DescriptionList, EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../../components/data';
import { SearchInput } from '../../../components/form';
import { Drawer } from '../../../components/overlay';
import { Button, ButtonLink, Card } from '../../../components/ui';
import { formatBytes, relativeTime, pluralize } from '../../../lib/format';
import { EnvSelect, formatRps, Label, serviceColor, servicePath, ServiceSwatch, SortTH, sortRows, Sparkline, useApmLink, useParam, type SortState } from '../util';
import type { EditorState } from './RuleEditor';
import { envLabel, formatRate, formatTps, MechanismBadges, RateBar, RuleScope, SOURCE_BAR, SourceBadge, tracesPerSec } from './parts';

type SortKey = 'service' | 'ingested' | 'estimated' | 'effective' | 'configured' | 'bytes';

function sortValue(r: SamplingOverviewRow, key: SortKey) {
  switch (key) {
    case 'service':
      return `${r.service.toLowerCase()}\u0000${r.env}`;
    case 'ingested':
      return r.ingestedSpansPerSec;
    case 'estimated':
      return r.estimatedSpansPerSec;
    case 'effective':
      return r.effectiveRate;
    case 'configured':
      return r.configured.rate;
    case 'bytes':
      return r.bytesPerDay;
  }
}

/** Where the configured rate comes from, in a few words. */
function configuredOrigin(r: SamplingOverviewRow, ruleNumbers: Map<string, number>): string {
  const n = r.configured.ruleId ? ruleNumbers.get(r.configured.ruleId) : undefined;
  if (r.configured.source === 'rule') return n ? `Rule ${n}` : 'Rule';
  if (r.configured.source === 'adaptive') {
    const target = r.adaptive ? ` · ${formatTps(r.adaptive.targetTps)}/s target` : '';
    return `${r.configured.ruleId ? (n ? `Rule ${n}` : 'Rule') : 'Default'}${target}`;
  }
  return 'Keep all';
}

/** Why a service's traces are kept at their effective rate. */
function explain(r: SamplingOverviewRow, ruleNumbers: Map<string, number>): string {
  const eff = formatRate(r.effectiveRate);
  const conf = formatRate(r.configured.rate);
  const n = r.configured.ruleId ? ruleNumbers.get(r.configured.ruleId) : undefined;
  const rule = n ? `Rule ${n}` : 'A rule';
  switch (r.effectiveSource) {
    case 'rule':
      return `${rule} sets a fixed rate of ${conf} and the service's tracers apply it: ${eff} of spans are kept.`;
    case 'adaptive': {
      const a = r.adaptive;
      const from = r.configured.ruleId ? `from ${n ? `rule ${n}` : 'a rule'}` : 'the default target';
      const observed =
        a && a.observedTps !== null ? ` The service started about ${tracesPerSec(a.observedTps)} over the last 5 minutes, so Opsvorn serves ${conf}.` : ` Opsvorn serves ${conf}.`;
      return `An adaptive target of ${a ? tracesPerSec(a.targetTps) : '? traces/s'} applies (${from}).${observed}`;
    }
    case 'client':
      return r.configured.source === 'default'
        ? `Spans arrive sampled at about ${eff} by the service's tracer or SDK. Opsvorn keeps what arrives and weights each span so counts stay right.`
        : `Spans arrive sampled at about ${eff}, not the ${conf} Opsvorn serves: the tracer may use its own sampling settings, not fetch rates from Opsvorn, or not have picked up a change yet.`;
    default:
      return r.configured.source === 'default'
        ? 'No rule or default target applies and the tracers do not sample, so every trace is kept.'
        : `Opsvorn serves ${conf}, but spans arrive unsampled: the tracer may not fetch rates from Opsvorn, or has not picked up the change yet.`;
  }
}

export function ServicesTab({
  query,
  rules,
  ruleNumbers,
  isAdmin,
  onEdit,
}: {
  query: { data: SamplingOverview | undefined; isLoading: boolean; error: unknown; refetch: () => unknown };
  rules: SamplingRule[];
  ruleNumbers: Map<string, number>;
  isAdmin: boolean;
  onEdit: (state: EditorState) => void;
}) {
  const [env, setEnv] = useParam('env');
  const [search, setSearch] = useParam('q');
  const [params, setParams] = useSearchParams();
  const focusService = params.get('service');
  const focusEnv = params.get('serviceEnv') ?? '';
  const [sort, setSort] = useState<SortState<SortKey>>({ key: 'estimated', dir: 'desc' });

  const all = useMemo(() => query.data?.rows ?? [], [query.data]);
  const envs = useMemo(() => [...new Set(all.map((r) => r.env).filter(Boolean))].sort(), [all]);
  const list = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const filtered = all.filter((r) => (!env || r.env === env) && (!needle || r.service.toLowerCase().includes(needle)));
    return sortRows(filtered, sort, sortValue);
  }, [all, env, search, sort]);
  const focused = focusService ? all.find((r) => r.service === focusService && r.env === focusEnv) : undefined;

  // One navigation for both params: two setters in the same event would each start from the same URL.
  const setFocus = (r: SamplingOverviewRow | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (r) next.set('service', r.service);
        else next.delete('service');
        if (r?.env) next.set('serviceEnv', r.env);
        else next.delete('serviceEnv');
        return next;
      },
      { replace: true },
    );
  const openRow = (r: SamplingOverviewRow) => setFocus(r);
  const closeRow = () => setFocus(null);

  if (query.isLoading) return <LoadingState />;
  if (query.error) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!all.length) {
    return (
      <Card>
        <EmptyState
          icon={<PlugZap />}
          title="No traces in this time range"
          description="Ingestion control shows what each traced service sends and keeps once spans arrive, from OpenTelemetry (HTTP or gRPC), Datadog tracers and Agents, Zipkin or Opsvorn SDKs. Rules you add apply as soon as a matching service sends traces."
          action={
            <ButtonLink to="/data-sources" variant="primary" icon={<PlugZap />}>
              Send traces
            </ButtonLink>
          }
        />
      </Card>
    );
  }

  return (
    <>
      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 px-4 py-3">
          <SearchInput value={search} onChange={(v) => setSearch(v || null)} placeholder="Filter services…" />
          <EnvSelect value={env} onChange={(v) => setEnv(v)} envs={envs} />
          <span className="ml-auto text-xs text-zinc-500">
            {list.length === all.length ? pluralize(all.length, 'service') : `${list.length} of ${pluralize(all.length, 'service')}`} · rates are per second over the time range
          </span>
        </div>
        {!list.length ? (
          <EmptyState compact icon={<Waypoints />} title="No services match" description="Try a different filter." />
        ) : (
          <Table>
            <THead>
              <SortTH k="service" sort={sort} onSort={setSort} defaultDir="asc">
                Service
              </SortTH>
              <SortTH k="ingested" sort={sort} onSort={setSort} className="text-right">
                Ingested spans
              </SortTH>
              <SortTH k="estimated" sort={sort} onSort={setSort} className="text-right">
                Estimated total
              </SortTH>
              <SortTH k="effective" sort={sort} onSort={setSort}>
                Effective rate
              </SortTH>
              <SortTH k="configured" sort={sort} onSort={setSort} className="text-right">
                Configured
              </SortTH>
              <TH>Mechanism</TH>
              <SortTH k="bytes" sort={sort} onSort={setSort} className="text-right">
                Bytes/day
              </SortTH>
              <TH>Trend</TH>
            </THead>
            <tbody>
              {list.map((r) => {
                const stored = r.keptSpansPerSec < r.ingestedSpansPerSec * 0.995;
                return (
                  <TR key={`${r.service}\u0000${r.env}`} onClick={() => openRow(r)} selected={focused === r}>
                    <TD className="max-w-72">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <ServiceSwatch service={r.service} />
                        <div className="min-w-0">
                          <button
                            type="button"
                            className="focus-ring block max-w-full cursor-pointer truncate rounded-sm text-left font-medium text-zinc-100 hover:text-zinc-50"
                            onClick={(e) => {
                              e.stopPropagation();
                              openRow(r);
                            }}
                          >
                            {r.service}
                          </button>
                          <div className="truncate text-[11px] text-zinc-500">{envLabel(r.env)}</div>
                        </div>
                      </div>
                    </TD>
                    <TD className="text-right">
                      <div className="tabular text-zinc-200">{formatRps(r.ingestedSpansPerSec)}</div>
                      {stored && <div className="tabular text-[11px] text-zinc-500">{formatRps(r.keptSpansPerSec)} stored</div>}
                    </TD>
                    <TD className="text-right">
                      <div className="tabular text-zinc-200">{formatRps(r.estimatedSpansPerSec)}</div>
                      <div className="tabular text-[11px] text-zinc-500">{formatRps(r.estimatedTracesPerSec)} traces</div>
                    </TD>
                    <TD>
                      <div className="flex items-center gap-2">
                        <RateBar rate={r.effectiveRate} tone={SOURCE_BAR[r.effectiveSource]} />
                        <span className="tabular w-11 text-zinc-100">{formatRate(r.effectiveRate)}</span>
                        <SourceBadge source={r.effectiveSource} />
                      </div>
                    </TD>
                    <TD className="text-right whitespace-nowrap">
                      <div className="tabular text-zinc-200">{formatRate(r.configured.rate)}</div>
                      <div className="text-[11px] text-zinc-500">{configuredOrigin(r, ruleNumbers)}</div>
                    </TD>
                    <TD>
                      <MechanismBadges mechanisms={r.mechanisms} />
                    </TD>
                    <TD className="tabular text-right whitespace-nowrap text-zinc-300">{formatBytes(r.bytesPerDay)}</TD>
                    <TD>
                      <Sparkline points={r.trend.map((v, i) => [i, v])} color={serviceColor(r.service)} width={88} />
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      {focused && <ServiceDrawer row={focused} rules={rules} ruleNumbers={ruleNumbers} isAdmin={isAdmin} onClose={closeRow} onEdit={onEdit} />}
    </>
  );
}

function ServiceDrawer({
  row,
  rules,
  ruleNumbers,
  isAdmin,
  onClose,
  onEdit,
}: {
  row: SamplingOverviewRow;
  rules: SamplingRule[];
  ruleNumbers: Map<string, number>;
  isAdmin: boolean;
  onClose: () => void;
  onEdit: (state: EditorState) => void;
}) {
  const link = useApmLink();
  const rule = row.configured.ruleId ? rules.find((r) => r.id === row.configured.ruleId) : undefined;
  const n = rule ? ruleNumbers.get(rule.id) : undefined;
  return (
    <Drawer
      open
      onClose={onClose}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <ServiceSwatch service={row.service} />
          <span className="truncate">{row.service}</span>
        </span>
      }
      description={`${envLabel(row.env)} · sampling over the selected time range`}
      footer={
        <>
          <ButtonLink to={link(servicePath(row.service), { env: row.env || null })} variant="ghost" icon={<Waypoints />} className="mr-auto">
            Open service
          </ButtonLink>
          {isAdmin && rule && (
            <Button icon={<Pencil />} onClick={() => onEdit({ rule })}>
              Edit rule {n}
            </Button>
          )}
          {isAdmin && (
            <Button variant="primary" icon={<Plus />} onClick={() => onEdit({ preset: { service: row.service, env: row.env || '*' } })}>
              New rule for this service
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
          <div className="flex items-center gap-2.5">
            <RateBar rate={row.effectiveRate} tone={SOURCE_BAR[row.effectiveSource]} className="w-20" />
            <span className="tabular text-lg font-semibold text-zinc-50">{formatRate(row.effectiveRate)}</span>
            <span className="text-xs text-zinc-500">of spans kept</span>
            <SourceBadge source={row.effectiveSource} className="ml-auto" />
          </div>
          <p className="mt-2 text-xs leading-relaxed text-zinc-400">{explain(row, ruleNumbers)}</p>
        </div>

        <section>
          <Label className="mb-2">Traffic</Label>
          <DescriptionList
            items={[
              ['Spans ingested', <span className="tabular">{formatRps(row.ingestedSpansPerSec)}</span>],
              ['Spans stored', <span className="tabular">{formatRps(row.keptSpansPerSec)}</span>],
              ['Spans estimated', <span className="tabular">{formatRps(row.estimatedSpansPerSec)} before sampling</span>],
              [
                'Traces',
                <span className="tabular">
                  {formatRps(row.ingestedTracesPerSec)} ingested · {formatRps(row.keptTracesPerSec)} stored · {formatRps(row.estimatedTracesPerSec)} estimated
                </span>,
              ],
              ['Volume', <span className="tabular">{formatBytes(row.bytes)} in range · {formatBytes(row.bytesPerDay)}/day</span>],
            ]}
          />
          {row.trend.length > 1 && (
            <div className="mt-3 rounded-lg border border-zinc-800/80 bg-zinc-950/40 px-3 py-2">
              <div className="mb-1 text-[11px] text-zinc-500">Estimated spans per second</div>
              <Sparkline points={row.trend.map((v, i) => [i, v])} color={serviceColor(row.service)} width={480} height={48} className="w-full" />
            </div>
          )}
        </section>

        <section>
          <Label className="mb-2">Sampling</Label>
          <DescriptionList
            items={[
              [
                'Configured',
                <span>
                  <span className="tabular text-zinc-100">{formatRate(row.configured.rate)}</span>
                  <span className="text-zinc-500"> · {configuredOrigin(row, ruleNumbers)}</span>
                </span>,
              ],
              rule && [
                'Rule',
                <div className="min-w-0">
                  <RuleScope rule={rule} />
                  {rule.description && <div className="mt-0.5 text-xs text-zinc-500">{rule.description}</div>}
                </div>,
              ],
              row.adaptive && [
                'Adaptive',
                <span className="tabular">
                  {tracesPerSec(row.adaptive.targetTps)} target
                  {row.adaptive.observedTps !== null && <> · {tracesPerSec(row.adaptive.observedTps)} observed</>}
                  {row.adaptive.updatedAt && <span className="text-zinc-500"> · updated {relativeTime(row.adaptive.updatedAt)}</span>}
                </span>,
              ],
              ['Mechanism', <MechanismBadges mechanisms={row.mechanisms} />],
            ]}
          />
        </section>
        {!isAdmin && (
          <p className={clsx('flex items-center gap-2 text-xs text-zinc-500')}>
            <Filter className="size-3.5" />
            Only admins can change sampling rules.
          </p>
        )}
      </div>
    </Drawer>
  );
}
