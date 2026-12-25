import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { Ban, FlaskConical, Globe2, Radar, ShieldAlert, ShieldCheck, Siren } from 'lucide-react';
import { Badge, Button } from '../../components/ui';
import { EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { useCan } from '../../lib/auth';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { formatCompact, formatNumber, pluralize } from '../../lib/format';
import { appsecApi, useAttackStats, useSignals, type AttackRule, type AttackStats } from './api';
import { BlockModal, RuleTesterModal } from './attacks-ui';
import { AttackChart } from './charts';
import { useAppsecServiceNames } from './Findings';
import { AppsecNav, FilterChip, Method, Pager, RULE_COLOR, RULE_LABEL, RuleBadge, SEVERITIES, SEVERITY_FILL, SeverityBadge, SignalStatusBadge, useListParam, usePage, useParam } from './util';

const LIMIT = 50;
const MAX_RANGE = 31 * 86_400_000;

const STATUS_FILTERS = [
  { value: 'active', label: 'Active' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'false_positive', label: 'False positive' },
  { value: 'all', label: 'All' },
] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number]['value'];

export default function Attacks() {
  useDocumentTitle('Attacks');
  const canWrite = useCan('responder');
  const tr = useTimeRange('1d');
  const [service, setService] = useParam('service');
  const [tester, setTester] = useState(false);
  const services = useAppsecServiceNames();
  const from = Math.max(tr.from, tr.to - MAX_RANGE);
  const stats = useAttackStats({ from: new Date(from).toISOString(), to: new Date(tr.to).toISOString(), service: service || undefined });

  return (
    <div>
      <PageHeader
        title="Attacks"
        icon={<ShieldAlert />}
        description="Injection attempts, scanners and account-takeover patterns detected in your traces and logs. High-severity signals page the on-call service you choose in settings."
        actions={
          <>
            <Button icon={<FlaskConical />} onClick={() => setTester(true)}>
              Test rules
            </Button>
            <TimeRangePicker value={tr} />
          </>
        }
      />
      <AppsecNav />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Select className="w-48" aria-label="Service" value={service} onChange={(e) => setService(e.target.value)} placeholder="All services" options={services.map((s) => ({ value: s, label: s }))} />
        {tr.to - tr.from > MAX_RANGE && <span className="text-xs text-amber-300">Showing the last 31 days of the selected range.</span>}
      </div>
      <QueryState query={stats}>{(s) => <AttackSummary stats={s} canWrite={canWrite} />}</QueryState>
      <SignalsTable from={from} to={tr.to} service={service} />
      <RuleTesterModal open={tester} onClose={() => setTester(false)} />
    </div>
  );
}

function AttackSummary({ stats, canWrite }: { stats: AttackStats; canWrite: boolean }) {
  const [blockIp, setBlockIp] = useState<string | null>(null);
  const block = useAction(({ ip, minutes, reason }: { ip: string; minutes: number | null; reason: string }) => appsecApi.addDenylist({ values: [ip], minutes, reason: reason || undefined }), {
    invalidate: ['appsec'],
    success: (_r, v) => `${v.ip} added to the denylist`,
    onSuccess: () => setBlockIp(null),
  });
  const blockedIps = stats.topIps.filter((i) => i.blocked).length;
  const top = stats.byRule[0];
  return (
    <>
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Attack attempts" value={formatNumber(stats.total)} sub="In the selected range" icon={<Siren />} tone={stats.total ? 'rose' : undefined} />
        <Stat label="Attacking IPs" value={formatNumber(stats.topIps.length)} sub={`${blockedIps} already blocked`} icon={<Globe2 />} />
        <Stat label="Most common" value={top ? RULE_LABEL[top.rule] : '—'} sub={top ? pluralize(top.count, 'attempt') : 'No attacks'} icon={<Radar />} />
        <Stat label="Targeted services" value={formatNumber(stats.topServices.length)} sub={stats.topServices[0] ? `Most: ${stats.topServices[0].service}` : 'None'} icon={<ShieldCheck />} />
      </div>
      <SectionCard title="Attack attempts over time" className="mb-4" actions={<RuleLegend rules={stats.byRule.map((r) => r.rule)} />}>
        {stats.total === 0 ? (
          <EmptyState compact icon={<ShieldCheck />} title="No attacks in this range" description="Payload rules run on server spans and logs as they arrive; widen the range or check a different service." />
        ) : (
          <AttackChart stats={stats} height={220} />
        )}
      </SectionCard>
      <div className="mb-6 grid gap-4 lg:grid-cols-3">
        <SectionCard title="Top attacking IPs" bodyClassName="p-0">
          {stats.topIps.length === 0 ? (
            <EmptyState compact icon={<Globe2 />} title="None" />
          ) : (
            <ul className="divide-y divide-zinc-800/70">
              {stats.topIps.slice(0, 8).map((ip) => (
                <li key={ip.ip} className="flex items-center gap-3 px-4 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-zinc-100">{ip.ip}</span>
                      {ip.blocked && (
                        <Badge tone="rose" icon={<Ban />}>
                          Blocked
                        </Badge>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap gap-x-2">
                      {ip.rules.slice(0, 3).map((r) => (
                        <span key={r} className="inline-flex items-center gap-1 text-[11px] text-zinc-500">
                          <span className="size-1.5 rounded-full" style={{ background: RULE_COLOR[r] }} />
                          {RULE_LABEL[r]}
                        </span>
                      ))}
                    </div>
                  </div>
                  <span className="tabular text-xs text-zinc-400">{formatCompact(ip.count)}</span>
                  {canWrite && !ip.blocked && (
                    <Button size="xs" variant="ghost" icon={<Ban />} onClick={() => setBlockIp(ip.ip)}>
                      Block
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
        <SectionCard title="Most targeted services" bodyClassName="p-0">
          <BarList items={stats.topServices.map((s) => ({ key: s.service, label: s.service, count: s.count }))} />
        </SectionCard>
        <SectionCard title="Most targeted endpoints" bodyClassName="p-0">
          <BarList
            items={stats.topEndpoints.map((e) => {
              const [method, ...rest] = e.endpoint.split(' ');
              return {
                key: `${e.service} ${e.endpoint}`,
                label: (
                  <span className="flex min-w-0 items-center gap-1">
                    {rest.length > 0 && <Method method={method!} />}
                    <span className="truncate font-mono">{rest.length ? rest.join(' ') : e.endpoint}</span>
                  </span>
                ),
                sub: e.service,
                count: e.count,
              };
            })}
          />
        </SectionCard>
      </div>
      <BlockModal
        key={blockIp ?? ''}
        open={Boolean(blockIp)}
        target={blockIp ?? ''}
        defaultReason="Attack traffic"
        pending={block.isPending}
        onClose={() => setBlockIp(null)}
        onSubmit={(b) => blockIp && block.mutate({ ip: blockIp, ...b })}
      />
    </>
  );
}

function RuleLegend({ rules }: { rules: AttackRule[] }) {
  return (
    <div className="hidden flex-wrap justify-end gap-x-3 gap-y-1 md:flex">
      {rules.slice(0, 6).map((r) => (
        <RuleBadge key={r} rule={r} />
      ))}
    </div>
  );
}

function BarList({ items }: { items: Array<{ key: string; label: ReactNode; sub?: string; count: number }> }) {
  if (!items.length) return <EmptyState compact icon={<ShieldCheck />} title="None" />;
  const max = Math.max(...items.map((i) => i.count));
  return (
    <ul className="space-y-0.5 py-2 pr-4 pl-2">
      {items.slice(0, 8).map((i) => (
        <li key={i.key} className="flex items-center gap-3">
          <div className="relative min-w-0 flex-1 overflow-hidden rounded-md px-2 py-1.5">
            <span className="absolute inset-y-0 left-0 rounded-md bg-rose-500/10" style={{ width: `${Math.max(2, (i.count / max) * 100)}%` }} />
            <span className="relative block text-xs text-zinc-200">
              {i.label}
              {i.sub && <span className="block text-[11px] text-zinc-500">{i.sub}</span>}
            </span>
          </div>
          <span className="tabular w-8 shrink-0 text-right text-xs text-zinc-400">{formatCompact(i.count)}</span>
        </li>
      ))}
    </ul>
  );
}

function SignalsTable({ from, to, service }: { from: number; to: number; service: string }) {
  const navigate = useNavigate();
  const [status, setStatus] = useParam('status', 'active');
  const [severity, setSeverity] = useListParam('severity');
  const [rule, setRule] = useParam('rule');
  const [ipParam, setIp] = useParam('ip');
  const [qParam, setQ] = useParam('q');
  const [offset, setOffset] = usePage(LIMIT);
  const [search, setSearch] = useState(qParam);
  const q = useDebounced(search, 300);
  useEffect(() => {
    if (q !== qParam) setQ(q);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  const query = useMemo(
    () => ({
      status: status === 'all' ? undefined : status === 'active' ? 'open,in_progress' : status,
      severity: severity.join(',') || undefined,
      rule: rule || undefined,
      ip: ipParam || undefined,
      service: service || undefined,
      q: qParam || undefined,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      limit: LIMIT,
      offset,
    }),
    [status, severity, rule, ipParam, service, qParam, from, to, offset],
  );
  const signals = useSignals(query);
  const counts = signals.data?.counts;

  return (
    <SectionCard
      title="Security signals"
      icon={<Siren />}
      description="Attack attempts grouped by source IP and rule. Signals auto-resolve after a quiet period."
      bodyClassName="p-0"
      actions={
        <SegmentedControl<StatusFilter>
          size="sm"
          value={status as StatusFilter}
          onChange={(v) => setStatus(v)}
          options={STATUS_FILTERS.map((s) => ({
            value: s.value,
            label: s.label,
            count: counts ? (s.value === 'active' ? (counts.status.open ?? 0) + (counts.status.in_progress ?? 0) : s.value === 'all' ? undefined : (counts.status[s.value] ?? 0)) : undefined,
          }))}
        />
      }
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search title, endpoint, user agent…" className="sm:w-72" />
        <Select
          className="w-56"
          inputSize="sm"
          aria-label="Rule"
          value={rule}
          onChange={(e) => setRule(e.target.value)}
          placeholder="All rules"
          options={(Object.keys(RULE_LABEL) as AttackRule[]).map((r) => ({ value: r, label: `${RULE_LABEL[r]}${counts?.rule[r] ? ` (${counts.rule[r]})` : ''}` }))}
        />
        {SEVERITIES.map((s) => (
          <FilterChip
            key={s}
            active={severity.includes(s)}
            dot={SEVERITY_FILL[s]}
            count={counts?.severity[s]}
            onClick={() => setSeverity(severity.includes(s) ? severity.filter((x) => x !== s) : [...severity, s])}
          >
            {s[0]!.toUpperCase() + s.slice(1)}
          </FilterChip>
        ))}
        {ipParam && (
          <FilterChip active onClick={() => setIp(null)}>
            IP {ipParam} ✕
          </FilterChip>
        )}
      </div>
      <QueryState query={signals}>
        {(data) =>
          data.signals.length === 0 ? (
            <EmptyState compact icon={<ShieldCheck />} title="No signals" description="Nothing matches these filters in the selected time range." />
          ) : (
            <>
              <Table>
                <THead>
                  <TH className="w-28">Severity</TH>
                  <TH>Signal</TH>
                  <TH>Source IP</TH>
                  <TH>Service</TH>
                  <TH className="text-right">Attempts</TH>
                  <TH>Last seen</TH>
                  <TH>Status</TH>
                </THead>
                <tbody>
                  {data.signals.map((s) => (
                    <TR key={s.id} onClick={() => navigate(`/app-security/attacks/${s.id}`)}>
                      <TD>
                        <SeverityBadge severity={s.severity} />
                      </TD>
                      <TD className="max-w-[30rem]">
                        <div className="truncate text-[13px] text-zinc-100">{s.title}</div>
                        <div className="mt-0.5 flex items-center gap-2">
                          <RuleBadge rule={s.rule} />
                          {s.endpoints[0] && <span className="truncate font-mono text-[11px] text-zinc-500">{s.endpoints[0]}</span>}
                        </div>
                      </TD>
                      <TD>
                        <button
                          type="button"
                          className="cursor-pointer font-mono text-xs text-zinc-200 hover:text-accent-200"
                          onClick={(e) => {
                            e.stopPropagation();
                            setIp(s.ip);
                          }}
                        >
                          {s.ip}
                        </button>
                        {s.blocked && (
                          <Badge tone="rose" icon={<Ban />} className="ml-2">
                            Blocked
                          </Badge>
                        )}
                      </TD>
                      <TD className="text-xs text-zinc-300">
                        {s.service}
                        {s.services.length > 1 && <span className="text-zinc-500"> +{s.services.length - 1}</span>}
                      </TD>
                      <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(s.events)}</TD>
                      <TD className="text-xs text-zinc-400">
                        <RelativeTime value={s.lastSeen} />
                      </TD>
                      <TD>
                        <SignalStatusBadge status={s.status} />
                        {s.alertId && (
                          <Badge tone="violet" className="ml-1.5" title={`Paged via alert #${s.alertId}`}>
                            Paged
                          </Badge>
                        )}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
              <Pager offset={offset} limit={LIMIT} total={data.total} onOffset={setOffset} />
            </>
          )
        }
      </QueryState>
    </SectionCard>
  );
}
