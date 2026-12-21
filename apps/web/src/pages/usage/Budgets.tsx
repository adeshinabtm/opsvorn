import { Bell, Gauge, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { USAGE_PRODUCTS, usageProduct, type UsageBudgetRow } from '@shared/metering';
import { EmptyState, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, Select, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { type BudgetInput, useMeteringSettings, useUsageBudgets, useUsageEvents, usageApi } from './api';
import { EventList, UsageHeader } from './Overview';
import { blockNoun, BudgetBar, budgetAmount, BudgetStatusBadge, dimLabel, nextLimitName, productLabel } from './parts';

export default function UsageBudgets() {
  useDocumentTitle('Usage budgets');
  const canManage = useCan('responder');
  const budgets = useUsageBudgets();
  const events = useUsageEvents({ days: 60, limit: 100 });
  const settings = useMeteringSettings();
  const currency = settings.data?.currency ?? 'USD';
  const [editing, setEditing] = useState<UsageBudgetRow | 'new' | null>(null);

  const toggle = useAction(({ id, enabled }: { id: string; enabled: boolean }) => usageApi.updateBudget(id, { enabled }), { invalidate: [['usage']] });
  const evaluate = useAction((id: string) => usageApi.evaluateBudget(id), { invalidate: [['usage']], success: (b) => `${b.name}: ${b.status === 'ok' ? 'on track' : b.status}` });
  const remove = useAction((id: string) => usageApi.deleteBudget(id), { invalidate: [['usage']], success: 'Budget deleted' });

  return (
    <div>
      <UsageHeader />
      <div className="flex flex-col gap-5">
        <SectionCard
          title="Budgets"
          icon={<Gauge />}
          description="A budget warns when the month's forecast will cross it, notifies at the soft limit, pages at the hard limit, and can flag hours that spend far above normal. Budgets never block ingestion."
          bodyClassName="p-0"
          actions={
            canManage && (
              <Button size="xs" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                New budget
              </Button>
            )
          }
        >
          <QueryState query={budgets}>
            {(list) =>
              list.length ? (
                <Table>
                  <THead>
                    <TH>Budget</TH>
                    <TH>Status</TH>
                    <TH className="w-64">Month to date</TH>
                    <TH className="text-right">Forecast</TH>
                    <TH>Alerts</TH>
                    <TH>Enabled</TH>
                    <TH />
                  </THead>
                  <tbody>
                    {list.map((b) => (
                      <TR key={b.id}>
                        <TD>
                          <div className="text-[13px] font-medium text-zinc-100">{b.name}</div>
                          <div className="text-xs text-zinc-500">{scopeText(b)}</div>
                        </TD>
                        <TD>
                          <BudgetStatusBadge status={b.status} enabled={b.enabled} />
                        </TD>
                        <TD>
                          <div className="mb-1 flex justify-between gap-2 text-xs">
                            <span className="tabular text-zinc-200">{budgetAmount(b, b.value, currency)}</span>
                            <span className="tabular text-zinc-500">
                              {b.softLimit !== null && <>soft {budgetAmount(b, b.softLimit, currency)}</>}
                              {b.softLimit !== null && b.hardLimit !== null && ' · '}
                              {b.hardLimit !== null && <>hard {budgetAmount(b, b.hardLimit, currency)}</>}
                            </span>
                          </div>
                          <BudgetBar budget={b} />
                        </TD>
                        <TD className="tabular text-right">
                          <div className="text-zinc-200">{budgetAmount(b, b.forecast, currency)}</div>
                          {b.projectedDay !== null && b.status !== 'hard' && (
                            <div className="text-[11px] whitespace-nowrap text-amber-300/80">
                              crosses {nextLimitName(b)} on day {b.projectedDay}
                            </div>
                          )}
                        </TD>
                        <TD>
                          <div className="flex flex-wrap gap-1">
                            {b.forecastWarning && <Badge tone="amber">forecast</Badge>}
                            {b.anomalyDetection && <Badge tone="violet">anomaly ×{b.anomalyFactor}</Badge>}
                            {b.pageServiceId ? <Badge tone="rose">pages</Badge> : b.channelIds.length ? <Badge tone="sky">{pluralize(b.channelIds.length, 'channel')}</Badge> : null}
                          </div>
                        </TD>
                        <TD>
                          <Toggle size="sm" checked={b.enabled} disabled={!canManage} onChange={(enabled) => toggle.mutate({ id: b.id, enabled })} />
                        </TD>
                        <TD className="text-right whitespace-nowrap">
                          {canManage && (
                            <>
                              <IconButton label="Evaluate now" size="sm" onClick={() => evaluate.mutate(b.id)}>
                                <Play />
                              </IconButton>
                              <IconButton label="Edit budget" size="sm" onClick={() => setEditing(b)}>
                                <Pencil />
                              </IconButton>
                              <IconButton
                                label="Delete budget"
                                size="sm"
                                onClick={async () => {
                                  if (await confirmDialog({ title: `Delete ${b.name}?`, message: 'Its events stay in the history.', confirmLabel: 'Delete', danger: true })) remove.mutate(b.id);
                                }}
                              >
                                <Trash2 />
                              </IconButton>
                            </>
                          )}
                        </TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              ) : (
                <EmptyState
                  compact
                  icon={<Gauge />}
                  title="No budgets yet"
                  description="Set a monthly budget for the whole bill, one product, or one team's usage."
                  action={
                    canManage && (
                      <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                        New budget
                      </Button>
                    )
                  }
                />
              )
            }
          </QueryState>
        </SectionCard>

        <SectionCard title="Budget, anomaly, cardinality and cap events" icon={<Bell />} description="The last 60 days. Events that paged link to their alert.">
          <QueryState query={events}>{(list) => <EventList events={list} />}</QueryState>
        </SectionCard>
      </div>
      {editing && <BudgetModal budget={editing === 'new' ? null : editing} currency={currency} attributionTags={settings.data?.attributionTags ?? []} onClose={() => setEditing(null)} />}
    </div>
  );
}

function scopeText(b: UsageBudgetRow): string {
  const parts = [productLabel(b.product), b.measure === 'cost' ? 'cost' : 'usage'];
  if (b.dimension) parts.push(`${dimLabel(b.dimension).toLowerCase()} = ${b.dimensionValue}`);
  return parts.join(' · ');
}

const EMPTY: BudgetInput = {
  name: '',
  product: '*',
  measure: 'cost',
  dimension: '',
  dimensionValue: '',
  softLimit: null,
  hardLimit: null,
  forecastWarning: true,
  anomalyDetection: true,
  anomalyFactor: 3,
  channelIds: [],
  pageServiceId: null,
  enabled: true,
};

function BudgetModal({ budget, currency, attributionTags, onClose }: { budget: UsageBudgetRow | null; currency: string; attributionTags: string[]; onClose: () => void }) {
  const [form, setForm] = useState<BudgetInput>(() =>
    budget
      ? {
          name: budget.name,
          product: budget.product,
          measure: budget.measure,
          dimension: budget.dimension,
          dimensionValue: budget.dimensionValue,
          softLimit: budget.softLimit,
          hardLimit: budget.hardLimit,
          forecastWarning: budget.forecastWarning,
          anomalyDetection: budget.anomalyDetection,
          anomalyFactor: budget.anomalyFactor,
          channelIds: budget.channelIds,
          pageServiceId: budget.pageServiceId,
          enabled: budget.enabled,
        }
      : EMPTY,
  );
  const set = <K extends keyof BudgetInput>(k: K, v: BudgetInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  const services = useServices();
  const channels = useChannels();
  const product = form.product === '*' ? null : usageProduct(form.product);
  const save = useAction(() => (budget ? usageApi.updateBudget(budget.id, form) : usageApi.createBudget(form)), {
    invalidate: [['usage']],
    success: budget ? 'Budget saved' : 'Budget created',
    onSuccess: onClose,
  });

  const dims = useMemo(
    () => [
      { value: '', label: 'Everything' },
      ...['team', 'service', 'env', 'ingest_key'].map((d) => ({ value: d, label: dimLabel(d) })),
      ...attributionTags.map((t) => ({ value: `tag:${t}`, label: `Tag: ${t}` })),
    ],
    [attributionTags],
  );

  const quantityMode = form.measure === 'quantity' && product;
  const unitHint = (v: number | null) => (quantityMode && v ? `= ${budgetAmount(form, v, currency)}` : undefined);
  const problems = [
    !form.name.trim() && 'Name the budget',
    form.softLimit === null && form.hardLimit === null && 'Set a soft or a hard limit',
    form.softLimit !== null && form.hardLimit !== null && form.softLimit > form.hardLimit && 'The soft limit must not exceed the hard limit',
    form.dimension && !form.dimensionValue.trim() && 'Enter the value to scope to',
  ].filter(Boolean) as string[];

  return (
    <Modal
      open
      size="lg"
      onClose={onClose}
      title={budget ? `Edit ${budget.name}` : 'New usage budget'}
      description="Budgets are evaluated every 15 minutes, and right away when saved, against the month's usage at your prices."
      footer={
        <>
          {problems[0] && <span className="mr-auto text-xs text-zinc-500">{problems[0]}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={problems.length > 0} loading={save.isPending} onClick={() => save.mutate()}>
            {budget ? 'Save budget' : 'Create budget'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Name" required>
          <Input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="Monthly observability bill" autoFocus />
        </Field>
        <FormGrid cols={2}>
          <Field label="Product">
            <Select
              value={form.product}
              onChange={(e) => setForm((f) => ({ ...f, product: e.target.value, measure: e.target.value === '*' ? 'cost' : f.measure }))}
              options={[{ value: '*', label: 'All products' }, ...USAGE_PRODUCTS.map((p) => ({ value: p.id, label: p.label }))]}
            />
          </Field>
          <Field label="Measure" hint={form.product === '*' ? 'Usage budgets need a single product.' : undefined}>
            <Select
              value={form.measure}
              onChange={(e) => set('measure', e.target.value as BudgetInput['measure'])}
              options={[
                { value: 'cost', label: `Cost (${currency})` },
                { value: 'quantity', label: product ? `Usage (${blockNoun(product.blockLabel)})` : 'Usage', disabled: form.product === '*' },
              ]}
            />
          </Field>
          <Field label="Scope">
            <Select value={form.dimension} onChange={(e) => setForm((f) => ({ ...f, dimension: e.target.value, dimensionValue: e.target.value ? f.dimensionValue : '' }))} options={dims} />
          </Field>
          <Field label="Value" hint={form.dimension === 'ingest_key' ? 'The ingest key id.' : undefined}>
            <Input value={form.dimensionValue} disabled={!form.dimension} onChange={(e) => set('dimensionValue', e.target.value)} placeholder={form.dimension ? 'payments' : 'Applies to all usage'} />
          </Field>
          <Field label="Soft limit" hint={unitHint(form.softLimit) ?? 'Notifies the channels below.'}>
            <NumberInput value={form.softLimit} onChange={(v) => set('softLimit', v)} min={0} suffix={quantityMode ? 'blocks' : currency} />
          </Field>
          <Field label="Hard limit" hint={unitHint(form.hardLimit) ?? 'Opens an alert that pages, when a service is set.'}>
            <NumberInput value={form.hardLimit} onChange={(v) => set('hardLimit', v)} min={0} suffix={quantityMode ? 'blocks' : currency} />
          </Field>
        </FormGrid>
        {quantityMode && product && (
          <p className="-mt-2 text-xs text-zinc-500">
            Usage limits count billing blocks: one block is one {blockNoun(product.blockLabel)}, billed at the {productLabel(product.id)} price.
          </p>
        )}
        <div className="grid grid-cols-1 gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 sm:grid-cols-2">
          <Toggle checked={form.forecastWarning} onChange={(v) => set('forecastWarning', v)} label="Forecast warning" description="Warn as soon as the month-end forecast crosses a limit." />
          <div className="flex flex-col gap-2">
            <Toggle checked={form.anomalyDetection} onChange={(v) => set('anomalyDetection', v)} label="Usage anomalies" description="Flag an hour that spends far above its usual rate." />
            {form.anomalyDetection && (
              <NumberInput value={form.anomalyFactor} onChange={(v) => set('anomalyFactor', v ?? 3)} min={1.5} max={100} step={0.5} suffix="× normal" className="w-40" />
            )}
          </div>
        </div>
        <FormGrid cols={2}>
          <Field label="Notify channels">
            <MultiSelect
              value={form.channelIds}
              onChange={(v) => set('channelIds', v)}
              placeholder="No channels"
              options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
            />
          </Field>
          <Field label="Page service on hard limits and anomalies" hint="Opens an alert on the service, which follows its escalation policy.">
            <Select
              value={form.pageServiceId ?? ''}
              onChange={(e) => set('pageServiceId', e.target.value || null)}
              placeholder="Don't page"
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
          </Field>
        </FormGrid>
        <Toggle checked={form.enabled} onChange={(v) => set('enabled', v)} label="Enabled" />
      </div>
    </Modal>
  );
}
