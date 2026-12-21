import { BellRing, Compass, MoreHorizontal, Pencil, Plus, Siren, Trash2, Wallet } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import {
  COST_BUDGET_PERIOD_LABELS,
  COST_BUDGET_PERIODS,
  COST_METRIC_HINTS,
  COST_METRIC_LABELS,
  COST_METRICS,
  type CostBudgetPeriod,
  type CostBudgetStatus,
  type CostBudgetWithStatus,
  type CostMetric,
} from '@shared/cost';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, Select, TagInput, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useChannels, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { costApi, useBudgetPreview, useCostBudget, useCostBudgets, type CostBudgetInput } from './api';
import {
  BudgetBar,
  BudgetChart,
  BudgetStateBadge,
  ChannelPicker,
  CostNav,
  explorerHref,
  FilterChips,
  FilterEditor,
  formatShare,
  ManageChannelsLink,
  money,
  ServiceSelect,
  shortDay,
  useRecentRange,
  useServiceNames,
} from './parts';

const FORECAST_METHOD: Record<CostBudgetStatus['method'], string> = {
  seasonal: 'weekday-aware forecast',
  linear: 'trend forecast',
  flat: 'average-day forecast',
  none: 'no forecast yet',
};

const pct = (v: number) => `${Math.round(v)}%`;

export default function Budgets() {
  useDocumentTitle('Cost budgets');
  const responder = useCan('responder');
  const budgets = useCostBudgets();
  const navigate = useNavigate();
  const [editing, setEditing] = useState<{ budget?: CostBudgetWithStatus } | null>(null);
  const remove = useDeleteBudget();

  const list = budgets.data?.budgets ?? [];
  const enabled = list.filter((b) => b.enabled);
  const count = (state: CostBudgetStatus['state']) => enabled.filter((b) => b.status.state === state).length;

  return (
    <>
      <PageHeader
        icon={<Wallet />}
        title="Budgets"
        description="Spend per month, quarter or year against a budget, with a forecast of where the period lands. Notices go out as thresholds are crossed, and an overrun can page a service."
        actions={
          responder && (
            <Button variant="primary" icon={<Plus />} onClick={() => setEditing({})}>
              New budget
            </Button>
          )
        }
      />
      <CostNav />
      {budgets.error ? (
        <ErrorState error={budgets.error} onRetry={() => void budgets.refetch()} />
      ) : budgets.isLoading ? (
        <LoadingState />
      ) : !list.length ? (
        <Card>
          <EmptyState
            icon={<Wallet />}
            title="No budgets yet"
            description="Budget a team, an account, a service or everything. Opsvorn forecasts each period from recent days and warns before the money is spent."
            action={
              responder && (
                <Button variant="primary" icon={<Plus />} onClick={() => setEditing({})}>
                  Create a budget
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Budgets" value={list.length} sub={`${enabled.length} enabled`} />
            <Stat label="Over budget" value={count('over')} tone={count('over') ? 'rose' : 'neutral'} sub="Spent more than the budget" />
            <Stat label="At risk" value={count('at_risk')} tone={count('at_risk') ? 'amber' : 'neutral'} sub="Forecast above the budget" />
            <Stat label="On track" value={count('ok')} tone={count('ok') ? 'emerald' : 'neutral'} sub="Forecast within the budget" />
          </div>
          <Card className="overflow-hidden">
            <Table>
              <THead>
                <TH>Budget</TH>
                <TH>Period</TH>
                <TH className="text-right">Spent</TH>
                <TH className="text-right">Forecast</TH>
                <TH className="text-right">Budget</TH>
                <TH className="w-48">Progress</TH>
                <TH>State</TH>
                {responder && <TH className="w-10" />}
              </THead>
              <tbody>
                {list.map((b) => (
                  <TR key={b.id} onClick={() => navigate(`/cost/budgets/${b.id}`)}>
                    <TD>
                      <Link to={`/cost/budgets/${b.id}`} className="font-medium text-zinc-100 hover:text-zinc-50" onClick={(e) => e.stopPropagation()}>
                        {b.name}
                      </Link>
                      <div className="mt-1">
                        <FilterChips filter={b.filter} empty={<span className="text-xs text-zinc-500">All costs</span>} />
                      </div>
                    </TD>
                    <TD>
                      <div className="text-zinc-300">{COST_BUDGET_PERIOD_LABELS[b.period]}</div>
                      <div className="text-xs text-zinc-500">{b.status.periodLabel}</div>
                    </TD>
                    <TD className="text-right">
                      <div className="tabular font-medium text-zinc-100">{money(b.status.actual)}</div>
                      <div className="tabular text-xs text-zinc-500">{pct(b.status.pctActual)}</div>
                    </TD>
                    <TD className="text-right">
                      <div className="tabular text-zinc-200">{b.status.method === 'none' ? '—' : money(b.status.forecast)}</div>
                      <div className="tabular text-xs text-zinc-500">{b.status.method === 'none' ? '' : pct(b.status.pctForecast)}</div>
                    </TD>
                    <TD className="tabular text-right text-zinc-200">{money(b.amount)}</TD>
                    <TD>
                      <BudgetBar pctActual={b.status.pctActual} pctForecast={b.status.pctForecast} state={b.status.state} />
                    </TD>
                    <TD>{b.enabled ? <BudgetStateBadge state={b.status.state} /> : <Badge tone="slate">Disabled</Badge>}</TD>
                    {responder && (
                      <TD onClick={(e) => e.stopPropagation()}>
                        <Menu
                          align="right"
                          trigger={({ toggle }) => (
                            <IconButton label="Budget actions" size="sm" onClick={toggle}>
                              <MoreHorizontal />
                            </IconButton>
                          )}
                          items={[
                            { label: 'Edit', icon: <Pencil />, onClick: () => setEditing({ budget: b }) },
                            { label: 'Explore spend', icon: <Compass />, href: budgetExplorerHref(b) },
                            'divider',
                            { label: 'Delete', icon: <Trash2 />, danger: true, onClick: () => remove(b) },
                          ]}
                        />
                      </TD>
                    )}
                  </TR>
                ))}
              </tbody>
            </Table>
          </Card>
        </div>
      )}
      {editing && <BudgetEditor budget={editing.budget} onClose={() => setEditing(null)} />}
    </>
  );
}

function budgetExplorerHref(b: CostBudgetWithStatus) {
  return explorerHref({ group: 'service', filter: b.filter, metric: b.metric, range: { from: b.status.start, to: b.status.dataThrough ?? b.status.start } });
}

function useDeleteBudget(after?: () => void) {
  const action = useAction((id: string) => costApi.deleteBudget(id), { invalidate: [['cost']], success: 'Budget deleted', onSuccess: after });
  return async (b: CostBudgetWithStatus) => {
    if (await confirmDialog({ title: `Delete "${b.name}"?`, message: 'Its notice history goes too. Open budget pages are resolved.', confirmLabel: 'Delete budget', danger: true })) action.mutate(b.id);
  };
}

// ---------------------------------------------------------------- detail

export function BudgetDetail() {
  const { id } = useParams();
  const budget = useCostBudget(id);
  const navigate = useNavigate();
  const responder = useCan('responder');
  const [editing, setEditing] = useState(false);
  const remove = useDeleteBudget(() => navigate('/cost/budgets'));
  const services = useServiceNames();
  const channels = useChannels();
  useDocumentTitle(budget.data ? `${budget.data.name} · Budget` : 'Budget');

  if (budget.error) {
    return (
      <>
        <PageHeader title="Budget" back={{ to: '/cost/budgets', label: 'Budgets' }} />
        <ErrorState error={budget.error} onRetry={() => void budget.refetch()} />
      </>
    );
  }
  const b = budget.data;
  if (!b) return <LoadingState />;
  const s = b.status;
  const channelNames = new Map((channels.data ?? []).map((c) => [c.id, c.name]));
  const sent = [...(b.state.sent ?? [])].sort((x, y) => y.at.localeCompare(x.at));
  const currentNotices = b.state.period === s.periodKey ? sent : [];

  return (
    <>
      <PageHeader
        icon={<Wallet />}
        title={b.name}
        back={{ to: '/cost/budgets', label: 'Budgets' }}
        meta={
          <span className="flex items-center gap-2">
            {b.enabled ? <BudgetStateBadge state={s.state} /> : <Badge tone="slate">Disabled</Badge>}
            <span>
              {COST_BUDGET_PERIOD_LABELS[b.period]} budget of {money(b.amount)}, {COST_METRIC_LABELS[b.metric].toLowerCase()} cost
            </span>
          </span>
        }
        actions={
          <>
            <ButtonLink to={budgetExplorerHref(b)} icon={<Compass />}>
              Explore
            </ButtonLink>
            {responder && (
              <>
                <Button icon={<Pencil />} onClick={() => setEditing(true)}>
                  Edit
                </Button>
                <IconButton label="Delete budget" onClick={() => void remove(b)}>
                  <Trash2 />
                </IconButton>
              </>
            )}
          </>
        }
      />
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat
            label="Spent"
            value={money(s.actual)}
            sub={s.dataThrough ? `${pct(s.pctActual)} of the budget, through ${shortDay(s.dataThrough)}` : 'No cost data in this period yet'}
            tone={s.pctActual >= 100 ? 'rose' : 'neutral'}
          />
          <Stat
            label="Forecast"
            value={s.method === 'none' ? '—' : money(s.forecast)}
            sub={s.method === 'none' ? 'Needs a few days of history' : `${pct(s.pctForecast)} of the budget · ${money(s.forecastLow)} – ${money(s.forecastHigh)}`}
            tone={s.state === 'over' ? 'rose' : s.state === 'at_risk' ? 'amber' : 'emerald'}
          />
          <Stat label="Budget" value={money(b.amount)} sub={`${s.periodLabel}, ${shortDay(s.start)} – ${shortDay(s.end)}`} />
          <Stat
            label="Previous period"
            value={s.previous === null ? '—' : money(s.previous)}
            sub={s.previous === null ? 'No data' : `${pct((s.previous / b.amount) * 100)} of this budget`}
          />
        </div>

        <SectionCard
          title={`${s.periodLabel} so far`}
          description={`Cumulative spend; the dashed line is the ${FORECAST_METHOD[s.method]}, shaded with its likely range`}
          actions={<BudgetLegend />}
        >
          <BudgetChart status={s} amount={b.amount} height={280} />
        </SectionCard>

        <div className="grid gap-5 lg:grid-cols-2">
          <SectionCard title="Settings">
            <DescriptionList
              items={[
                ['Scope', <FilterChips key="scope" filter={b.filter} />],
                ['Cost', `${COST_METRIC_LABELS[b.metric]}: ${COST_METRIC_HINTS[b.metric]}`],
                ['Thresholds', b.thresholds.length ? b.thresholds.map((t) => `${t}%`).join(', ') : 'None'],
                ['Forecast notices', b.forecastAlerts ? 'When the forecast crosses a threshold first' : 'Off'],
                [
                  'Notify',
                  b.channelIds.length ? b.channelIds.map((c) => channelNames.get(c) ?? 'Deleted channel').join(', ') : <span className="text-zinc-500">No channels</span>,
                ],
                [
                  'Page when over',
                  b.pageServiceId ? (
                    <Link to={`/services/${b.pageServiceId}`} className="text-accent-300 hover:text-accent-200">
                      {services.get(b.pageServiceId) ?? 'Service'}
                    </Link>
                  ) : (
                    <span className="text-zinc-500">Nobody</span>
                  ),
                ],
              ]}
            />
          </SectionCard>
          <SectionCard
            title="Notices this period"
            description={currentNotices.length ? undefined : 'Sent as actual or forecast spend crosses each threshold, once per period'}
            actions={
              b.state.alertId ? (
                <Link to={`/alerts/${b.state.alertId}`} className="flex items-center gap-1 text-xs text-rose-300 hover:text-rose-200">
                  <Siren className="size-3.5" /> Alert #{b.state.alertId}
                </Link>
              ) : undefined
            }
          >
            {currentNotices.length ? (
              <ul className="divide-y divide-zinc-800/60">
                {currentNotices.map((n) => (
                  <li key={`${n.kind}-${n.threshold}-${n.at}`} className="flex items-center gap-3 py-2 text-[13px]">
                    <BellRing className={n.kind === 'actual' ? 'size-4 text-rose-300' : 'size-4 text-amber-300'} />
                    <span className="flex-1 text-zinc-200">
                      {n.kind === 'actual' ? 'Spend' : 'Forecast'} crossed {n.threshold}%<span className="text-zinc-500"> at {pct(n.pct)}</span>
                    </span>
                    <span className="text-xs text-zinc-500">
                      <RelativeTime value={n.at} />
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="py-6 text-center text-xs text-zinc-500">No notices sent for {s.periodLabel}.</div>
            )}
          </SectionCard>
        </div>
      </div>
      {editing && <BudgetEditor budget={b} onClose={() => setEditing(false)} />}
    </>
  );
}

function BudgetLegend() {
  const item = (color: string, label: string, dashed?: boolean) => (
    <span className="flex items-center gap-1.5">
      <span className="h-0 w-4 border-t-2" style={{ borderColor: color, borderStyle: dashed ? 'dashed' : 'solid' }} />
      {label}
    </span>
  );
  return (
    <div className="flex items-center gap-4 text-xs text-zinc-400">
      {item('#818cf8', 'Spent')}
      {item('#fbbf24', 'Forecast', true)}
      {item('#fb7185', 'Budget', true)}
    </div>
  );
}

// ---------------------------------------------------------------- editor

function ThresholdInput({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  return (
    <TagInput
      value={value.map(String)}
      onChange={(raw) => {
        const nums = raw.map((x) => Number(x.replace('%', '').trim())).filter((n) => Number.isFinite(n) && n > 0 && n <= 1000);
        onChange([...new Set(nums)].sort((a, b) => a - b));
      }}
      suggestions={['50', '75', '80', '90', '100', '110', '125']}
      placeholder="Add a percentage…"
      max={10}
    />
  );
}

function BudgetEditor({ budget, onClose }: { budget?: CostBudgetWithStatus; onClose: () => void }) {
  const [draft, setDraft] = useState<CostBudgetInput>(() => ({
    name: budget?.name ?? '',
    filter: budget?.filter ?? {},
    period: budget?.period ?? 'monthly',
    amount: budget?.amount ?? 0,
    metric: budget?.metric ?? 'effective',
    thresholds: budget?.thresholds ?? [50, 80, 100],
    forecastAlerts: budget?.forecastAlerts ?? true,
    channelIds: budget?.channelIds ?? [],
    pageServiceId: budget?.pageServiceId ?? null,
    enabled: budget?.enabled ?? true,
  }));
  const set = (patch: Partial<CostBudgetInput>) => setDraft((d) => ({ ...d, ...patch }));
  const range = useRecentRange();
  const previewBody = useMemo(() => ({ ...draft, name: draft.name || 'Budget' }), [draft]);
  const debounced = useDebounced(previewBody, 450);
  const preview = useBudgetPreview(debounced, debounced.amount > 0);

  const problem = !draft.name.trim() ? 'Give the budget a name' : !(draft.amount > 0) ? 'Set the amount' : null;
  const save = useAction(() => (budget ? costApi.updateBudget(budget.id, draft) : costApi.createBudget(draft)), {
    invalidate: [['cost']],
    success: budget ? 'Budget saved' : 'Budget created',
    onSuccess: onClose,
  });
  const p = preview.data;

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Wallet />}
      title={budget ? 'Edit budget' : 'New budget'}
      footer={
        <>
          {problem && <span className="mr-auto text-xs text-zinc-500">{problem}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={Boolean(problem)}>
            {budget ? 'Save budget' : 'Create budget'}
          </Button>
        </>
      }
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <div className="space-y-4">
          <FormGrid cols={2}>
            <Field label="Name" required>
              <Input value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="Payments team, monthly" />
            </Field>
            <Field label="Amount" required>
              <NumberInput value={draft.amount || null} onChange={(v) => set({ amount: v ?? 0 })} min={0} step={100} suffix="USD" placeholder="10000" />
            </Field>
            <Field label="Period">
              <Select
                value={draft.period}
                onChange={(e) => set({ period: e.target.value as CostBudgetPeriod })}
                options={COST_BUDGET_PERIODS.map((p) => ({ value: p, label: COST_BUDGET_PERIOD_LABELS[p] }))}
              />
            </Field>
            <Field label="Cost" hint={COST_METRIC_HINTS[draft.metric]}>
              <Select value={draft.metric} onChange={(e) => set({ metric: e.target.value as CostMetric })} options={COST_METRICS.map((m) => ({ value: m, label: COST_METRIC_LABELS[m] }))} />
            </Field>
          </FormGrid>
          <Field label="Scope" hint="Only costs matching every filter count. No filters budgets all costs.">
            <FilterEditor value={draft.filter} onChange={(filter) => set({ filter })} range={range} />
          </Field>
          <FormGrid cols={2}>
            <Field label="Notify at" hint="Percent of the budget">
              <ThresholdInput value={draft.thresholds} onChange={(thresholds) => set({ thresholds })} />
            </Field>
            <Field label="Notification channels" aside={<ManageChannelsLink />}>
              <ChannelPicker value={draft.channelIds} onChange={(channelIds) => set({ channelIds })} />
            </Field>
            <Field label="Page when spend passes 100%" hint="Opens an alert on this service; it resolves when the period ends.">
              <ServiceSelect value={draft.pageServiceId} onChange={(pageServiceId) => set({ pageServiceId })} />
            </Field>
            <div className="flex flex-col justify-center gap-3">
              <Toggle checked={draft.forecastAlerts} onChange={(forecastAlerts) => set({ forecastAlerts })} label="Forecast notices" description="Warn when the forecast crosses a threshold first" />
              <Toggle checked={draft.enabled} onChange={(enabled) => set({ enabled })} label="Enabled" />
            </div>
          </FormGrid>
        </div>
        <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
          <div className="text-[13px] font-semibold text-zinc-100">This period</div>
          {!(draft.amount > 0) ? (
            <div className="flex flex-1 items-center justify-center py-10 text-center text-xs text-zinc-500">Set an amount to see the period's spend against it.</div>
          ) : p ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-400">{p.periodLabel}</span>
                <BudgetStateBadge state={p.state} />
              </div>
              <BudgetChart status={p} amount={draft.amount} height={170} />
              <dl className="grid grid-cols-2 gap-y-1.5 text-xs">
                <dt className="text-zinc-500">Spent</dt>
                <dd className="tabular text-right text-zinc-200">
                  {money(p.actual)} <span className="text-zinc-500">({pct(p.pctActual)})</span>
                </dd>
                <dt className="text-zinc-500">Forecast</dt>
                <dd className="tabular text-right text-zinc-200">
                  {p.method === 'none' ? '—' : money(p.forecast)} {p.method !== 'none' && <span className="text-zinc-500">({pct(p.pctForecast)})</span>}
                </dd>
                <dt className="text-zinc-500">Previous period</dt>
                <dd className="tabular text-right text-zinc-200">{p.previous === null ? '—' : money(p.previous)}</dd>
              </dl>
              {p.previous !== null && p.previous > 0 && (
                <p className="text-xs text-zinc-500">
                  {p.previous > draft.amount
                    ? `Last period would have gone over by ${money(p.previous - draft.amount)}.`
                    : `Last period used ${formatShare(p.previous / draft.amount)} of this amount.`}
                </p>
              )}
            </>
          ) : preview.error ? (
            <div className="py-10 text-center text-xs text-rose-300">Could not compute the preview.</div>
          ) : (
            <LoadingState label="Forecasting…" />
          )}
        </div>
      </div>
    </Modal>
  );
}

