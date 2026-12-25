import { Check, CheckCheck, Compass, EyeOff, RefreshCw, RotateCcw, Settings2, Siren, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { addDays, providerLabel, shortResourceId, type CostAnomaly, type CostAnomalyDetail, type CostAnomalyStatus } from '@shared/cost';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, Textarea } from '../../components/form';
import { Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { costApi, useCostAnomalies, useCostAnomaly } from './api';
import { AnomalyChart, AnomalyStatusBadge, CostNav, dayWithYear, explorerHref, money, shortDay } from './parts';

type Tab = CostAnomalyStatus | 'active' | 'all';
const TABS: { value: Tab; label: string }[] = [
  { value: 'active', label: 'Active' },
  { value: 'open', label: 'Open' },
  { value: 'acknowledged', label: 'Acknowledged' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'dismissed', label: 'Dismissed' },
  { value: 'all', label: 'All' },
];

const isActive = (a: CostAnomaly) => a.status === 'open' || a.status === 'acknowledged';
const inTab = (a: CostAnomaly, tab: Tab) => (tab === 'all' ? true : tab === 'active' ? isActive(a) : a.status === tab);
const accountOf = (a: CostAnomaly) => a.accountName || a.billingAccountId || 'Unknown account';
const increase = (a: CostAnomaly) => (a.pct === null ? 'new spend' : `+${Math.round(a.pct)}%`);

export default function Anomalies() {
  useDocumentTitle('Cost anomalies');
  const responder = useCan('responder');
  const admin = useCan('admin');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = (TABS.some((t) => t.value === params.get('status')) ? params.get('status') : 'active') as Tab;
  const all = useCostAnomalies(undefined);
  const detect = useAction(() => costApi.detectAnomalies(), {
    invalidate: [['cost']],
    success: (r) =>
      r.created
        ? `Found ${pluralize(r.created, 'new anomaly', 'new anomalies')} across ${pluralize(r.scopes, 'scope')}`
        : `No new anomalies across ${pluralize(r.scopes, 'scope')}${r.resolved ? `; ${r.resolved} resolved` : ''}`,
  });

  const list = all.data?.anomalies ?? [];
  const shown = list.filter((a) => inTab(a, tab));
  const active = list.filter(isActive);
  const excess = active.reduce((sum, a) => sum + Math.max(0, a.delta), 0);
  const since = addDays(new Date().toISOString().slice(0, 10), -30);
  const recent = list.filter((a) => a.day >= since);

  return (
    <>
      <PageHeader
        icon={<TriangleAlert />}
        title="Anomalies"
        description="Each account and cloud service's daily spend is compared with its own weekday-aware baseline. Unusual jumps open an anomaly with the resources behind it, notify channels and, above a set amount, page the owning service."
        actions={
          <>
            {admin && (
              <ButtonLink to="/cost/settings" icon={<Settings2 />}>
                Sensitivity
              </ButtonLink>
            )}
            {responder && (
              <Button icon={<RefreshCw />} onClick={() => detect.mutate()} loading={detect.isPending}>
                Detect now
              </Button>
            )}
          </>
        }
      />
      <CostNav />
      {all.error ? (
        <ErrorState error={all.error} onRetry={() => void all.refetch()} />
      ) : all.isLoading ? (
        <LoadingState />
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Active" value={active.length} tone={active.length ? 'rose' : 'emerald'} sub={`${active.filter((a) => a.status === 'open').length} not acknowledged`} />
            <Stat label="Excess spend" value={money(excess)} sub="Above expected, active anomalies" tone={excess ? 'amber' : 'neutral'} />
            <Stat label="Last 30 days" value={recent.length} sub={`${pluralize(recent.filter((a) => a.alertId).length, 'page')} sent`} />
            <Stat label="Resolved" value={list.filter((a) => a.status === 'resolved').length} sub={`${list.filter((a) => a.status === 'dismissed').length} dismissed`} />
          </div>
          <Tabs
            tabs={TABS.map((t) => ({ value: t.value, label: t.label, count: list.filter((a) => inTab(a, t.value)).length }))}
            value={tab}
            onChange={(v) =>
              setParams(
                (p) => {
                  if (v === 'active') p.delete('status');
                  else p.set('status', v);
                  return p;
                },
                { replace: true },
              )
            }
          />
          {!shown.length ? (
            <Card>
              <EmptyState
                compact
                icon={<CheckCheck />}
                title={tab === 'active' ? 'No active anomalies' : 'Nothing here'}
                description={
                  list.length
                    ? 'Spend is within its usual range.'
                    : 'Anomalies appear once a few weeks of billing data are imported; detection runs after each import and every few hours.'
                }
              />
            </Card>
          ) : (
            <Card className="overflow-hidden">
              <Table>
                <THead>
                  <TH>Day</TH>
                  <TH>Cloud service and account</TH>
                  <TH>Owner</TH>
                  <TH className="text-right">Cost</TH>
                  <TH className="text-right">Expected</TH>
                  <TH className="text-right">Increase</TH>
                  <TH className="text-right">Score</TH>
                  <TH>Status</TH>
                </THead>
                <tbody>
                  {shown.map((a) => (
                    <TR key={a.id} onClick={() => navigate(`/cost/anomalies/${a.id}`)}>
                      <TD className="tabular whitespace-nowrap text-zinc-300">{shortDay(a.day)}</TD>
                      <TD>
                        <Link to={`/cost/anomalies/${a.id}`} className="font-medium text-zinc-100 hover:text-zinc-50" onClick={(e) => e.stopPropagation()}>
                          {a.service}
                        </Link>
                        <div className="text-xs text-zinc-500">
                          {providerLabel(a.provider)} · {accountOf(a)}
                        </div>
                      </TD>
                      <TD>
                        <div className="text-zinc-300">{a.opsvornServiceName ?? <span className="text-zinc-600">No service</span>}</div>
                        {a.team && <div className="text-xs text-zinc-500">Team {a.team}</div>}
                      </TD>
                      <TD className="tabular text-right font-medium text-zinc-100">{money(a.actual)}</TD>
                      <TD className="tabular text-right text-zinc-400">{money(a.expected)}</TD>
                      <TD className="text-right">
                        <div className="tabular font-medium text-rose-300">+{money(a.delta)}</div>
                        <div className="tabular text-xs text-zinc-500">{increase(a)}</div>
                      </TD>
                      <TD className="tabular text-right text-zinc-300">{a.score.toFixed(1)}</TD>
                      <TD>
                        <div className="flex items-center gap-1.5">
                          <AnomalyStatusBadge status={a.status} />
                          {a.alertId && <Siren className="size-3.5 text-rose-300" aria-label="Paged" />}
                        </div>
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </Card>
          )}
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- detail

export function AnomalyDetail() {
  const { id } = useParams();
  const anomaly = useCostAnomaly(id);
  useDocumentTitle(anomaly.data ? `${anomaly.data.service} anomaly` : 'Cost anomaly');
  if (anomaly.error) {
    return (
      <>
        <PageHeader title="Cost anomaly" back={{ to: '/cost/anomalies', label: 'Anomalies' }} />
        <ErrorState error={anomaly.error} onRetry={() => void anomaly.refetch()} />
      </>
    );
  }
  if (!anomaly.data) return <LoadingState />;
  return <AnomalyBody a={anomaly.data} />;
}

function AnomalyBody({ a }: { a: CostAnomalyDetail }) {
  const responder = useCan('responder');
  const [note, setNote] = useState(a.note ?? '');
  const update = useAction((status: CostAnomalyStatus) => costApi.setAnomalyStatus(a.id, status, note.trim() && note.trim() !== (a.note ?? '') ? note.trim() : undefined), {
    invalidate: [['cost']],
    success: (r) => (r.status === 'open' ? 'Anomaly reopened' : `Anomaly ${r.status}`),
  });
  const scope = { provider: [a.provider], account: [a.billingAccountId], service: [a.service] };
  const around = { from: addDays(a.day, -13), to: a.day };
  const upper = a.expected + a.spread;
  const totalDelta = a.contributors.reduce((s, c) => s + Math.max(0, c.delta), 0);

  const actions: { status: CostAnomalyStatus; label: string; icon: ReactNode; primary?: boolean }[] =
    a.status === 'open'
      ? [
          { status: 'acknowledged', label: 'Acknowledge', icon: <Check />, primary: true },
          { status: 'resolved', label: 'Resolve', icon: <CheckCheck /> },
          { status: 'dismissed', label: 'Dismiss', icon: <EyeOff /> },
        ]
      : a.status === 'acknowledged'
        ? [
            { status: 'resolved', label: 'Resolve', icon: <CheckCheck />, primary: true },
            { status: 'dismissed', label: 'Dismiss', icon: <EyeOff /> },
            { status: 'open', label: 'Reopen', icon: <RotateCcw /> },
          ]
        : [{ status: 'open', label: 'Reopen', icon: <RotateCcw /> }];

  return (
    <>
      <PageHeader
        icon={<TriangleAlert />}
        title={`${a.service} spend jumped ${increase(a) === 'new spend' ? 'from zero' : increase(a)}`}
        back={{ to: '/cost/anomalies', label: 'Anomalies' }}
        meta={
          <span className="flex flex-wrap items-center gap-2">
            <AnomalyStatusBadge status={a.status} />
            <span>
              {dayWithYear(a.day)} · {providerLabel(a.provider)} · {accountOf(a)}
            </span>
          </span>
        }
        actions={
          <ButtonLink to={explorerHref({ group: 'resource', filter: scope, range: around })} icon={<Compass />}>
            Explore resources
          </ButtonLink>
        }
      />
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Cost that day" value={money(a.actual)} tone="rose" />
          <Stat label="Expected" value={money(a.expected)} sub={`Normal up to ${money(upper)}`} />
          <Stat label="Above expected" value={`+${money(a.delta)}`} sub={increase(a)} tone="amber" />
          <Stat label="Score" value={a.score.toFixed(1)} sub="Deviations above the usual range" />
        </div>

        <SectionCard title="Daily cost" description="The scope's usage cost with its expected value and normal range">
          <AnomalyChart series={a.series} day={a.day} height={260} />
        </SectionCard>

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
          <SectionCard title="What changed" description="Resources and usage types with the largest increase that day" bodyClassName="p-0">
            {a.contributors.length ? (
              <Table>
                <THead>
                  <TH>Resource</TH>
                  <TH>Usage type</TH>
                  <TH>Region</TH>
                  <TH className="text-right">Cost</TH>
                  <TH className="text-right">Usual</TH>
                  <TH className="text-right">Change</TH>
                </THead>
                <tbody>
                  {a.contributors.map((c, i) => (
                    <TR key={`${c.resourceId}|${c.usageType}|${i}`}>
                      <TD className="max-w-56">
                        <div className="truncate font-mono text-xs text-zinc-200" title={c.resourceId}>
                          {c.resourceId ? shortResourceId(c.resourceId) : <span className="font-sans text-zinc-500">No resource id</span>}
                        </div>
                        {totalDelta > 0 && c.delta > 0 && (
                          <div className="mt-1 h-1 overflow-hidden rounded-full bg-zinc-800">
                            <div className="h-full rounded-full bg-rose-400/70" style={{ width: `${(c.delta / totalDelta) * 100}%` }} />
                          </div>
                        )}
                      </TD>
                      <TD className="max-w-48 truncate font-mono text-xs text-zinc-400" title={c.usageType}>
                        {c.usageType || '—'}
                      </TD>
                      <TD className="whitespace-nowrap text-zinc-400">{c.region || '—'}</TD>
                      <TD className="tabular text-right text-zinc-100">{money(c.actual)}</TD>
                      <TD className="tabular text-right text-zinc-400">{money(c.expected)}</TD>
                      <TD className={`tabular text-right font-medium ${c.delta >= 0 ? 'text-rose-300' : 'text-emerald-300'}`}>
                        {c.delta >= 0 ? '+' : '−'}
                        {money(Math.abs(c.delta))}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            ) : (
              <div className="px-4 py-8 text-center text-xs text-zinc-500">No resource-level detail in this bill.</div>
            )}
          </SectionCard>

          <div className="space-y-5">
            <SectionCard title="Context">
              <DescriptionList
                items={[
                  ['Provider', providerLabel(a.provider)],
                  [
                    'Account',
                    <span key="account">
                      {a.accountName ?? a.billingAccountId}
                      {a.accountName && <span className="ml-1.5 font-mono text-xs text-zinc-500">{a.billingAccountId}</span>}
                    </span>,
                  ],
                  ['Team', a.team ?? <span className="text-zinc-500">Unallocated</span>],
                  [
                    'Opsvorn service',
                    a.opsvornServiceId ? (
                      <Link to={`/services/${a.opsvornServiceId}`} className="text-accent-300 hover:text-accent-200">
                        {a.opsvornServiceName ?? 'Service'}
                      </Link>
                    ) : (
                      <span className="text-zinc-500">None</span>
                    ),
                  ],
                  a.alertId !== null && [
                    'Page',
                    <Link key="alert" to={`/alerts/${a.alertId}`} className="inline-flex items-center gap-1 text-rose-300 hover:text-rose-200">
                      <Siren className="size-3.5" /> Alert #{a.alertId}
                    </Link>,
                  ],
                  a.notifiedAt && ['Notified', <RelativeTime key="n" value={a.notifiedAt} />],
                  a.acknowledgedBy && ['Acknowledged by', a.acknowledgedBy],
                  a.resolvedAt && ['Closed', formatDateTime(a.resolvedAt)],
                  ['Detected', formatDateTime(a.createdAt)],
                ]}
              />
            </SectionCard>
            <SectionCard title="Triage">
              {responder ? (
                <div className="space-y-3">
                  <Field label="Note" hint="Saved with the next status change">
                    <Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Reindex backfill for the new catalog, expected to finish Friday" />
                  </Field>
                  <div className="flex flex-wrap gap-2">
                    {actions.map((x) => (
                      <Button
                        key={x.status}
                        size="sm"
                        variant={x.primary ? 'primary' : 'secondary'}
                        icon={x.icon}
                        loading={update.isPending && update.variables === x.status}
                        disabled={update.isPending}
                        onClick={() => update.mutate(x.status)}
                      >
                        {x.label}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : a.note ? (
                <p className="text-[13px] text-zinc-300">{a.note}</p>
              ) : (
                <p className="text-xs text-zinc-500">No note.</p>
              )}
            </SectionCard>
          </div>
        </div>
      </div>
    </>
  );
}
