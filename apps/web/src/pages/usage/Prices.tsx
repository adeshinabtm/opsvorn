import { Download, Pencil, Receipt, RotateCcw, Tags } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { formatCompact, USAGE_GROUP_LABELS, type UsageGroup, type UsagePriceRow } from '@shared/metering';
import { EmptyState, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, NumberInput } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, buttonClass, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { csvHref, type EstimatedCost, useEstimatedCost, usePrices, usageApi } from './api';
import { UsageHeader } from './Overview';
import { blockNoun, isBilled, money, monthLabel, quantity, rate } from './parts';

export default function UsagePrices() {
  useDocumentTitle('Usage price list');
  const [params, setParams] = useSearchParams();
  const month = params.get('month') ?? '';
  const bill = useEstimatedCost(month || undefined);
  const prices = usePrices();

  return (
    <div>
      <UsageHeader month={month} onMonth={(m) => setParams(m ? { month: m } : {}, { replace: true })} />
      <div className="flex flex-col gap-5">
        <QueryState query={bill}>{(b) => <Bill b={b} month={month} />}</QueryState>
        <QueryState query={prices}>{(p) => <PriceList currency={p.currency} prices={p.prices} />}</QueryState>
      </div>
    </div>
  );
}

function Bill({ b, month }: { b: EstimatedCost; month: string }) {
  const lines = b.lines
    .filter((l) => l.cost > 0 || l.forecastCost > 0 || l.quantity > 0 || l.committed > 0)
    .sort((x, y) => Number(isBilled(y)) - Number(isBilled(x)));
  return (
    <SectionCard
      title={`Estimated bill · ${monthLabel(b.month)}`}
      icon={<Receipt />}
      description={
        b.current
          ? `${b.daysElapsed} of ${pluralize(b.daysInMonth, 'day')}. Peak products bill the 99th percentile hour, average products the mean, the rest the month's total.`
          : 'Final usage of the month at the current price list.'
      }
      bodyClassName="p-0"
      actions={
        <a className={buttonClass('secondary', 'xs', 'gap-1')} href={csvHref('/usage/estimated-cost', { month: month || undefined })}>
          <Download className="size-3.5" />
          CSV
        </a>
      }
    >
      {lines.length ? (
        <Table>
          <THead>
            <TH>Product</TH>
            <TH className="text-right">Billable usage</TH>
            <TH className="text-right">Blocks</TH>
            <TH className="text-right">Unit price</TH>
            <TH className="text-right">Committed</TH>
            <TH className="text-right">On demand</TH>
            <TH className="text-right">Cost</TH>
            {b.current && <TH className="text-right">Forecast</TH>}
          </THead>
          <tbody>
            {lines.map((l) => (
              <TR key={l.product}>
                <TD className="text-[13px] text-zinc-100">{l.label}</TD>
                <TD className="tabular text-right text-zinc-300">{quantity(l.quantity, l.unit)}</TD>
                <TD className="tabular text-right text-zinc-400">{formatCompact(l.blocks)}</TD>
                {isBilled(l) ? (
                  <>
                    <TD className="tabular text-right text-zinc-400">
                      {rate(l.unitPrice, b.currency)}
                      {l.onDemandPrice !== null && <span className="text-zinc-600"> / {money(l.onDemandPrice, b.currency)}</span>}
                    </TD>
                    <TD className="tabular text-right text-zinc-400">{l.committed ? money(l.committedCost, b.currency) : '–'}</TD>
                    <TD className="tabular text-right text-zinc-400">{money(l.onDemandCost, b.currency)}</TD>
                    <TD className="tabular text-right font-medium text-zinc-100">{money(l.cost, b.currency)}</TD>
                    {b.current && <TD className="tabular text-right text-zinc-300">{money(l.forecastCost, b.currency)}</TD>}
                  </>
                ) : (
                  <>
                    <TD className="text-right text-zinc-500">No price</TD>
                    <TD colSpan={b.current ? 4 : 3} />
                  </>
                )}
              </TR>
            ))}
            <TR className="bg-zinc-900/40">
              <TD colSpan={6} className="text-[13px] font-medium text-zinc-300">
                Total
              </TD>
              <TD className="tabular text-right font-semibold text-zinc-50">{money(b.cost, b.currency)}</TD>
              {b.current && <TD className="tabular text-right font-medium text-zinc-200">{money(b.forecastCost, b.currency)}</TD>}
            </TR>
          </tbody>
        </Table>
      ) : (
        <EmptyState compact icon={<Receipt />} title="Nothing billed" description="No usage was recorded for this month." />
      )}
    </SectionCard>
  );
}

function PriceList({ currency, prices }: { currency: string; prices: UsagePriceRow[] }) {
  const canAdmin = useCan('admin');
  const [editing, setEditing] = useState<UsagePriceRow | null>(null);
  const reset = useAction((product: string) => usageApi.resetPrice(product), { invalidate: [['usage']], success: 'Price removed' });
  const groups = useMemo(() => {
    const by = new Map<UsageGroup, UsagePriceRow[]>();
    for (const p of prices) by.set(p.group, [...(by.get(p.group) ?? []), p]);
    return [...by.entries()];
  }, [prices]);

  return (
    <SectionCard
      title="Price list"
      icon={<Tags />}
      description="Your own rates per block, for example what a gigabyte of logs costs you to keep. Everything is free until you set one. Committed blocks count even when unused, and usage above them at the on-demand price. Changes apply to every month shown."
      bodyClassName="p-0"
    >
      <Table>
        <THead>
          <TH>Product</TH>
          <TH>Billed</TH>
          <TH className="text-right">Price</TH>
          <TH className="text-right">On demand</TH>
          <TH className="text-right">Committed</TH>
          <TH />
        </THead>
        <tbody>
          {groups.map(([group, rows]) => (
            <GroupRows key={group} group={group} rows={rows} currency={currency} canAdmin={canAdmin} onEdit={setEditing} onReset={async (p) => {
              if (await confirmDialog({ title: `Remove the ${p.label} price?`, message: 'Its usage stays metered at no cost.', confirmLabel: 'Remove' })) reset.mutate(p.product);
            }} />
          ))}
        </tbody>
      </Table>
      {editing && <PriceModal price={editing} currency={currency} onClose={() => setEditing(null)} />}
    </SectionCard>
  );
}

function GroupRows({
  group,
  rows,
  currency,
  canAdmin,
  onEdit,
  onReset,
}: {
  group: UsageGroup;
  rows: UsagePriceRow[];
  currency: string;
  canAdmin: boolean;
  onEdit: (p: UsagePriceRow) => void;
  onReset: (p: UsagePriceRow) => void;
}) {
  return (
    <>
      <tr className="border-b border-zinc-800/50 bg-zinc-900/30">
        <td colSpan={6} className="px-4 py-1.5 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
          {USAGE_GROUP_LABELS[group]}
        </td>
      </tr>
      {rows.map((p) => (
        <TR key={p.product}>
          <TD>
            <div className="flex items-center gap-2 text-[13px] text-zinc-100">
              {p.label}
              {p.external && <Badge tone="slate">from its source</Badge>}
            </div>
          </TD>
          <TD className="text-xs text-zinc-400">
            {p.blockLabel}
            {p.aggregation === 'peak' ? ' · p99 hour' : p.aggregation === 'average' ? ' · hourly average' : ''}
          </TD>
          <TD className="tabular text-right text-zinc-100">
            {isBilled(p) ? rate(p.unitPrice, currency) : <span className="text-zinc-500">No price</span>}
          </TD>
          <TD className="tabular text-right text-zinc-400">{p.onDemandPrice !== null ? rate(p.onDemandPrice, currency) : '–'}</TD>
          <TD className="tabular text-right text-zinc-400">{p.committed ? `${formatCompact(p.committed)} × ${blockNoun(p.blockLabel)}` : '–'}</TD>
          <TD className="text-right whitespace-nowrap">
            {canAdmin && !p.external && (
              <>
                <IconButton label={`Edit the ${p.label} price`} size="sm" onClick={() => onEdit(p)}>
                  <Pencil />
                </IconButton>
                {p.custom && (
                  <IconButton label={`Remove the ${p.label} price`} size="sm" onClick={() => onReset(p)}>
                    <RotateCcw />
                  </IconButton>
                )}
              </>
            )}
          </TD>
        </TR>
      ))}
    </>
  );
}

function PriceModal({ price, currency, onClose }: { price: UsagePriceRow; currency: string; onClose: () => void }) {
  const [unitPrice, setUnitPrice] = useState<number | null>(price.unitPrice);
  const [onDemand, setOnDemand] = useState<number | null>(price.onDemandPrice);
  const [committed, setCommitted] = useState<number | null>(price.committed || null);
  const save = useAction(() => usageApi.setPrice(price.product, { unitPrice: unitPrice ?? 0, onDemandPrice: onDemand, committed: committed ?? 0 }), {
    invalidate: [['usage']],
    success: `${price.label} price saved`,
    onSuccess: onClose,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={`${price.label} price`}
      description={`Counted ${price.blockLabel}.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={unitPrice === null} loading={save.isPending} onClick={() => save.mutate()}>
            Save price
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Price per block" hint={`${blockNoun(price.blockLabel)} within the commitment, or for all usage without one.`}>
          <NumberInput value={unitPrice} onChange={setUnitPrice} min={0} step={0.01} suffix={currency} />
        </Field>
        <Field label="Committed blocks per month" hint="Billed every month even when unused. Leave empty for pay-as-you-go.">
          <NumberInput value={committed} onChange={setCommitted} min={0} step={1} suffix="blocks" />
        </Field>
        <Field label="On-demand price per block" hint="Applies above the commitment. Empty uses the price above.">
          <NumberInput value={onDemand} onChange={setOnDemand} min={0} step={0.01} suffix={currency} />
        </Field>
      </div>
    </Modal>
  );
}
