import { Download, Layers } from 'lucide-react';
import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { USAGE_PRODUCTS, usageProduct } from '@shared/metering';
import { EmptyState, QueryState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, MultiSelect, Select } from '../../components/form';
import { buttonClass } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { csvHref, useAttribution, useMeteringSettings, type Attribution } from './api';
import { UsageHeader } from './Overview';
import { dimLabel, dimValue, money, quantity, ShareBar } from './parts';

const BASE_DIMS = ['team', 'service', 'env', 'ingest_key', 'product'];

function monthRange(month: string): { from: number; to: number } {
  const now = Date.now();
  const start = month ? Date.parse(`${month}-01T00:00:00Z`) : Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1);
  const d = new Date(start);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { from: start, to: Math.min(end, Math.ceil(now / 3_600_000) * 3_600_000) };
}

export default function UsageAttribution() {
  useDocumentTitle('Usage attribution');
  const [params, setParams] = useSearchParams();
  const month = params.get('month') ?? '';
  const by = (params.get('by') ?? 'team').split(',').filter(Boolean);
  const product = params.get('product') ?? '';
  const settings = useMeteringSettings();
  const attribution = useAttribution({ month: month || undefined, by, product: product || undefined });

  const update = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };

  const dimOptions = useMemo(
    () => [
      ...BASE_DIMS.map((d) => ({ value: d, label: dimLabel(d), group: 'Dimensions' })),
      ...(settings.data?.attributionTags ?? []).map((t) => ({ value: `tag:${t}`, label: t, hint: 'tag', group: 'Attribution tags' })),
    ],
    [settings.data],
  );
  const range = monthRange(month);

  return (
    <div>
      <UsageHeader month={month} onMonth={(m) => update({ month: m })} />
      <SectionCard
        title="Usage attribution"
        icon={<Layers />}
        description="Split the bill by team, service, environment, ingest key, product or any attribution tag. Peak and average products are attributed by their share of hourly usage."
        actions={
          <>
            <a className={buttonClass('secondary', 'xs', 'gap-1')} href={csvHref('/usage/attribution', { month: month || undefined, by: by.join(','), product: product || undefined })}>
              <Download className="size-3.5" />
              CSV
            </a>
            <a
              className={buttonClass('secondary', 'xs', 'gap-1')}
              href={csvHref('/usage/hourly', { from: range.from, to: range.to, by: by.filter((d) => d !== 'product').join(','), product: product || undefined })}
              title="Hourly usage of the month (at most 62 days per export)"
            >
              <Download className="size-3.5" />
              Hourly CSV
            </a>
          </>
        }
        bodyClassName="p-0"
      >
        <div className="flex flex-wrap items-end gap-3 border-b border-zinc-800/70 px-4 py-3">
          <Field label="Group by" className="w-full max-w-md">
            <MultiSelect options={dimOptions} value={by} onChange={(v) => update({ by: v.slice(0, 4).join(',') || 'team' })} placeholder="Choose up to four dimensions" />
          </Field>
          <Field label="Product" className="w-60">
            <Select
              value={product}
              onChange={(e) => update({ product: e.target.value })}
              placeholder="All products (cost only)"
              options={USAGE_PRODUCTS.map((p) => ({ value: p.id, label: p.label }))}
            />
          </Field>
        </div>
        <QueryState query={attribution}>{(a) => <AttributionTable a={a} currency={settings.data?.currency ?? 'USD'} />}</QueryState>
      </SectionCard>
    </div>
  );
}

function AttributionTable({ a, currency }: { a: Attribution; currency: string }) {
  const product = a.product ? usageProduct(a.product) : null;
  if (!a.rows.length) return <EmptyState compact icon={<Layers />} title="No usage to attribute" description="Nothing was billed for this month and selection yet." />;
  return (
    <Table>
      <THead>
        {a.dims.map((d) => (
          <TH key={d}>{dimLabel(d)}</TH>
        ))}
        {product && <TH className="text-right">Quantity</TH>}
        <TH className="text-right">Cost to date</TH>
        <TH className="text-right">Forecast</TH>
        <TH>Share</TH>
      </THead>
      <tbody>
        {a.rows.map((r) => (
          <TR key={r.keys.join('\u0000')}>
            {r.keys.map((k, i) => (
              <TD key={i} className={k ? 'text-zinc-200' : 'text-zinc-500 italic'}>
                {dimValue(k, a.keyNames, a.dims[i])}
              </TD>
            ))}
            {product && <TD className="tabular text-right text-zinc-300">{quantity(r.quantity, product.unit)}</TD>}
            <TD className="tabular text-right text-zinc-200">{money(r.cost, currency)}</TD>
            <TD className="tabular text-right text-zinc-400">{money(r.forecastCost, currency)}</TD>
            <TD>
              <ShareBar share={r.share} />
            </TD>
          </TR>
        ))}
        <TR className="bg-zinc-900/40 font-medium">
          <TD colSpan={a.dims.length} className="text-zinc-300">
            Total
          </TD>
          {product && <TD />}
          <TD className="tabular text-right text-zinc-100">{money(a.cost, currency)}</TD>
          <TD className="tabular text-right text-zinc-300">{money(a.forecastCost, currency)}</TD>
          <TD />
        </TR>
      </tbody>
    </Table>
  );
}
