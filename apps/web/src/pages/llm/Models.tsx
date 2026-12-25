import { clsx } from 'clsx';
import { Cpu, Pencil, Plus, RotateCcw, Search, Tag, Trash2 } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { type LlmModelPrice, type LlmModelPriceInput, type LlmModelRow, type LlmPriceMatch } from '@shared/llm';
import { formatSearchTerm } from '@shared/search';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, NumberInput, SearchInput, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Button, IconButton, Spinner } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatDateTime, relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { formatDur, formatErrorRate, sortRows, Sparkline } from '../apm/util';
import { llmApi, useLlmModels, useLlmPrices } from './api';
import {
  Cost,
  LLM_RANGE,
  LlmFilterBar,
  LlmNav,
  ModelChip,
  modelColor,
  SortHeader,
  TokensCell,
  useLlmFilters,
  useLlmLink,
  useLlmParam,
  useSortParam,
  formatTokens,
} from './util';

const perM = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `$${Number(v.toPrecision(4))}`);

export default function Models() {
  useDocumentTitle('LLM Observability · Models & costs');
  const range = useTimeRange(LLM_RANGE);
  const admin = useCan('admin');
  const [editing, setEditing] = useState<{ price: LlmModelPrice | null; draft?: Partial<LlmModelPriceInput> } | null>(null);
  return (
    <>
      <PageHeader
        title="Models & costs"
        description="Usage, latency and spend per model, and the price list that turns token counts into cost."
        actions={
          <>
            <LlmFilterBar range={range} />
            <TimeRangePicker value={range} />
          </>
        }
      />
      <LlmNav />
      <div className="space-y-4">
        <ModelUsage range={range} admin={admin} onAddPrice={(model, provider) => setEditing({ price: null, draft: { pattern: model, provider } })} />
        <PriceList admin={admin} onEdit={(price) => setEditing({ price })} onAdd={() => setEditing({ price: null })} />
      </div>
      {editing && <PriceModal price={editing.price} draft={editing.draft} onClose={() => setEditing(null)} />}
    </>
  );
}

// ------------------------------------------------------------------------------------------ usage

const USAGE_SORTS: Record<string, (m: LlmModelRow) => string | number | null> = {
  model: (m) => m.model.toLowerCase(),
  calls: (m) => m.calls,
  errors: (m) => (m.calls ? m.errors / m.calls : null),
  p95: (m) => m.p95Ms,
  ttft: (m) => m.ttftP50Ms,
  tokens: (m) => m.inputTokens + m.outputTokens,
  cost: (m) => m.costUsd,
  avg: (m) => m.avgCostUsd,
};

function ModelUsage({
  range,
  admin,
  onAddPrice,
}: {
  range: ReturnType<typeof useTimeRange>;
  admin: boolean;
  onAddPrice: (model: string, provider: string | null) => void;
}) {
  const { filters } = useLlmFilters();
  const q = useLlmModels({ from: range.from, to: range.to, filters });
  const [sort, setSort] = useSortParam('cost:desc');
  const navigate = useNavigate();
  const link = useLlmLink();
  const rows = useMemo(
    () => sortRows(q.data?.models ?? [], { key: sort.field, dir: sort.dir }, (m) => (USAGE_SORTS[sort.field] ?? USAGE_SORTS.cost!)(m)),
    [q.data, sort],
  );
  const total = rows.reduce((s, m) => s + m.costUsd, 0) || 1;
  const unpriced = rows.filter((m) => m.unpricedCalls > 0);

  return (
    <SectionCard
      icon={<Cpu />}
      title="Usage by model"
      description="Model and embedding calls in the selected range. Click a model to see its calls."
      actions={q.isFetching ? <Spinner className="size-3.5" /> : undefined}
      bodyClassName=""
    >
      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !rows.length ? (
        <EmptyState compact icon={<Cpu />} title="No model calls in this time range" />
      ) : (
        <>
          {unpriced.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 bg-amber-500/[0.05] px-4 py-2 text-xs text-amber-200/90">
              <Tag className="size-3.5 shrink-0 text-amber-300" />
              {unpriced.length === 1 ? `${unpriced[0]!.model} has` : `${unpriced.length} models have`} no price, so {unpriced.length === 1 ? 'its' : 'their'}{' '}
              calls carry no cost.
              {admin && ' Add a price below; it applies to calls ingested from then on.'}
            </div>
          )}
          <Table>
            <THead>
              <SortHeader field="model" sort={sort} onSort={setSort} defaultDir="asc">
                Model
              </SortHeader>
              <SortHeader field="calls" sort={sort} onSort={setSort} className="text-right" also={{ field: 'errors', label: 'Errors' }}>
                Calls
              </SortHeader>
              <TH className="text-right">Trend</TH>
              <SortHeader field="p95" sort={sort} onSort={setSort} className="text-right" also={{ field: 'ttft', label: 'TTFT' }}>
                p50 / p95
              </SortHeader>
              <SortHeader field="tokens" sort={sort} onSort={setSort} className="text-right">
                Tokens in → out
              </SortHeader>
              <SortHeader field="avg" sort={sort} onSort={setSort} className="text-right">
                Per call
              </SortHeader>
              <SortHeader field="cost" sort={sort} onSort={setSort} className="text-right">
                Cost
              </SortHeader>
            </THead>
            <tbody>
              {rows.map((m) => (
                <TR
                  key={`${m.provider}-${m.model}`}
                  onClick={() => navigate(link('/llm/interactions', { scope: 'calls', q: formatSearchTerm('model', m.model) }))}
                >
                  <TD className="w-full max-w-0 min-w-64">
                    <ModelChip model={m.model} provider={m.provider} className="text-[13px] text-zinc-100" />
                    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 pl-3.5 text-[11px] whitespace-nowrap text-zinc-500">
                      <span className="shrink-0">{m.provider ?? 'unknown provider'}</span>
                      <span className="text-zinc-700">·</span>
                      {m.price ? (
                        <span className="tabular truncate" title={`Matched by "${m.price.pattern}"${m.price.provider ? ` (${m.price.provider})` : ''}`}>
                          {perM(m.price.inputPerMtok)} in · {perM(m.price.outputPerMtok)} out per 1M
                        </span>
                      ) : m.model === 'unknown' ? (
                        <span>model not reported</span>
                      ) : admin ? (
                        <button
                          type="button"
                          className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-amber-300 hover:text-amber-200 hover:underline"
                          onClick={(e) => {
                            e.stopPropagation();
                            onAddPrice(m.model, m.provider);
                          }}
                        >
                          <Plus className="size-3" />
                          Add price
                        </button>
                      ) : (
                        <span className="text-amber-300">no price</span>
                      )}
                    </div>
                  </TD>
                  <TD className="text-right whitespace-nowrap">
                    <div className="tabular">{formatCompact(m.calls)}</div>
                    <div className={clsx('tabular mt-0.5 text-xs', m.errors ? 'text-rose-300' : 'text-zinc-500')}>
                      {m.calls ? `${formatErrorRate((m.errors / m.calls) * 100)} errors` : '—'}
                    </div>
                  </TD>
                  <TD className="text-right">
                    <Sparkline points={m.callsSeries} color={modelColor(m.model)} width={80} className="ml-auto" />
                  </TD>
                  <TD className="tabular text-right whitespace-nowrap">
                    <div>
                      <span className="text-zinc-400">{formatDur(m.p50Ms)}</span> <span className="text-zinc-600">/</span> {formatDur(m.p95Ms)}
                    </div>
                    {m.ttftP50Ms !== null && <div className="mt-0.5 text-xs text-zinc-500">TTFT {formatDur(m.ttftP50Ms)}</div>}
                  </TD>
                  <TD className="text-right whitespace-nowrap">
                    <TokensCell input={m.inputTokens} output={m.outputTokens} />
                    {m.cacheReadTokens > 0 && <div className="tabular mt-0.5 text-xs text-zinc-500">{formatTokens(m.cacheReadTokens)} cached</div>}
                  </TD>
                  <TD className="text-right">
                    <Cost value={m.avgCostUsd} precise />
                  </TD>
                  <TD className="text-right">
                    <div className="flex items-center justify-end gap-2">
                      <Cost value={m.costUsd} unpriced={m.unpricedCalls > 0 && !m.costUsd} className="font-medium text-zinc-100" />
                      <span className="h-1.5 w-10 overflow-hidden rounded-full bg-zinc-800" aria-hidden>
                        <span
                          className="block h-full rounded-full"
                          style={{ width: `${Math.min(100, (m.costUsd / total) * 100)}%`, background: modelColor(m.model) }}
                        />
                      </span>
                    </div>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------------------------------ price list

function PriceList({ admin, onEdit, onAdd }: { admin: boolean; onEdit: (p: LlmModelPrice) => void; onAdd: () => void }) {
  const prices = useLlmPrices();
  const [filter, setFilter] = useLlmParam('price');
  const restore = useAction(llmApi.restorePrices, {
    invalidate: [
      ['llm', 'prices'],
      ['llm', 'models'],
    ],
    success: (r) => (r.restored ? `Restored ${r.restored} default price${r.restored === 1 ? '' : 's'}` : 'Every default price is already present'),
  });
  const remove = useAction((p: LlmModelPrice) => llmApi.deletePrice(p.id), {
    invalidate: [
      ['llm', 'prices'],
      ['llm', 'models'],
    ],
    success: (_, p) => `Deleted the price for ${p.pattern}`,
  });
  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return (prices.data ?? [])
      .filter(
        (p) =>
          !needle || p.pattern.toLowerCase().includes(needle) || (p.provider ?? '').toLowerCase().includes(needle) || p.notes.toLowerCase().includes(needle),
      )
      .sort((a, b) => Number(a.isDefault) - Number(b.isDefault) || (a.provider ?? '').localeCompare(b.provider ?? '') || a.pattern.localeCompare(b.pattern));
  }, [prices.data, filter]);

  return (
    <SectionCard
      icon={<Tag />}
      title="Price list"
      description="USD per million tokens. The defaults are editable list prices; verify them against your provider's current pricing. Changes apply to spans ingested afterwards."
      bodyClassName=""
      actions={
        admin && (
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<RotateCcw />}
              loading={restore.isPending}
              onClick={async () => {
                if (
                  await confirmDialog({
                    title: 'Restore default prices?',
                    message: 'Deleted defaults are added back and edited defaults get their default prices again. Prices you added are kept.',
                    confirmLabel: 'Restore',
                  })
                )
                  restore.mutate();
              }}
            >
              Restore defaults
            </Button>
            <Button size="sm" variant="primary" icon={<Plus />} onClick={onAdd}>
              Add price
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-3 border-b border-zinc-800/70 px-4 py-3 lg:flex-row lg:items-start lg:justify-between">
        <SearchInput value={filter} onChange={(v) => setFilter(v)} placeholder="Filter prices" className="w-full lg:w-64" />
        <PriceTester />
      </div>
      {prices.isLoading ? (
        <LoadingState />
      ) : prices.error ? (
        <ErrorState error={prices.error} onRetry={() => void prices.refetch()} />
      ) : !rows.length ? (
        <EmptyState compact icon={<Tag />} title={filter ? 'No price matches the filter' : 'The price list is empty'} />
      ) : (
        <div className="max-h-[32rem] overflow-y-auto">
          <Table>
            <THead>
              <TH>Model pattern</TH>
              <TH>Provider</TH>
              <TH className="text-right">Input</TH>
              <TH className="text-right">Output</TH>
              <TH className="text-right" title="Cached input tokens read, and tokens written to the cache">
                Cache read / write
              </TH>
              <TH className="text-right">Priority</TH>
              <TH priority={3}>Notes</TH>
              <TH>Updated</TH>
              {admin && <TH className="w-20" />}
            </THead>
            <tbody>
              {rows.map((p) => (
                <TR key={p.id}>
                  <TD className="whitespace-nowrap">
                    <span className="inline-flex items-center gap-2">
                      <span className="font-mono text-[12px] text-zinc-100">{p.pattern}</span>
                      {p.isDefault ? <Badge tone="neutral">Default</Badge> : <Badge tone="accent">Custom</Badge>}
                    </span>
                  </TD>
                  <TD className="text-zinc-400">{p.provider ?? <span className="text-zinc-600">any</span>}</TD>
                  <TD className="tabular text-right">{perM(p.inputPerMtok)}</TD>
                  <TD className="tabular text-right">{perM(p.outputPerMtok)}</TD>
                  <TD className="tabular text-right whitespace-nowrap text-zinc-400">
                    {perM(p.cachedInputPerMtok)} <span className="text-zinc-600">/</span> {perM(p.cacheWritePerMtok)}
                  </TD>
                  <TD className={clsx('tabular text-right', p.priority ? 'text-zinc-200' : 'text-zinc-600')}>{p.priority}</TD>
                  <TD priority={3} className="w-full max-w-0 min-w-40 truncate text-xs text-zinc-500" title={p.notes}>
                    {p.notes || '—'}
                  </TD>
                  <TD className="text-xs whitespace-nowrap text-zinc-500" title={formatDateTime(p.updatedAt)}>
                    {relativeTime(p.updatedAt)}
                  </TD>
                  {admin && (
                    <TD className="text-right whitespace-nowrap">
                      <IconButton label={`Edit ${p.pattern}`} size="sm" onClick={() => onEdit(p)}>
                        <Pencil />
                      </IconButton>
                      <IconButton
                        label={`Delete ${p.pattern}`}
                        size="sm"
                        className="hover:text-rose-300"
                        onClick={async () => {
                          if (
                            await confirmDialog({
                              title: `Delete the price for ${p.pattern}?`,
                              message: p.isDefault
                                ? 'Calls to matching models ingested from now on fall back to another matching row or carry no cost. You can bring defaults back with "Restore defaults".'
                                : 'Calls to matching models ingested from now on fall back to another matching row or carry no cost.',
                              confirmLabel: 'Delete',
                              danger: true,
                            })
                          )
                            remove.mutate(p);
                        }}
                      >
                        <Trash2 />
                      </IconButton>
                    </TD>
                  )}
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </SectionCard>
  );
}

/** Shows which row prices a model name, using the same matcher as ingestion. */
function PriceTester() {
  const [model, setModel] = useState('');
  const [result, setResult] = useState<LlmPriceMatch | null>(null);
  const test = useAction((name: string) => llmApi.matchPrice(name), { onSuccess: (r) => setResult(r) });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (model.trim()) test.mutate(model.trim());
  };
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-1.5 lg:items-end">
      <div className="flex w-full items-center gap-2 lg:w-auto">
        <Input
          inputSize="sm"
          mono
          value={model}
          onChange={(e) => {
            setModel(e.target.value);
            setResult(null);
          }}
          placeholder="Model name, e.g. gpt-4o-2024-08-06"
          aria-label="Model name to test"
          className="w-full lg:w-80"
        />
        <Button size="sm" type="submit" icon={<Search />} loading={test.isPending} disabled={!model.trim()}>
          Test
        </Button>
      </div>
      {result && (
        <div className="text-xs text-zinc-400" role="status">
          {result.price ? (
            <>
              <span className="font-mono text-zinc-300">{result.normalized}</span> is priced by{' '}
              <span className="font-mono text-accent-200">{result.price.pattern}</span>
              {result.price.provider ? ` (${result.price.provider})` : ''}: {perM(result.price.inputPerMtok)} in · {perM(result.price.outputPerMtok)} out
            </>
          ) : (
            <span className="text-amber-300">
              No row matches <span className="font-mono">{result.normalized}</span>: its calls carry no cost.
            </span>
          )}
        </div>
      )}
    </form>
  );
}

// ------------------------------------------------------------------------------------------ editor

interface Draft {
  pattern: string;
  provider: string;
  inputPerMtok: number | null;
  outputPerMtok: number | null;
  cachedInputPerMtok: number | null;
  cacheWritePerMtok: number | null;
  priority: number | null;
  notes: string;
}

function PriceModal({ price, draft, onClose }: { price: LlmModelPrice | null; draft?: Partial<LlmModelPriceInput>; onClose: () => void }) {
  const [form, setForm] = useState<Draft>(() => ({
    pattern: price?.pattern ?? draft?.pattern ?? '',
    provider: price?.provider ?? draft?.provider ?? '',
    inputPerMtok: price?.inputPerMtok ?? null,
    outputPerMtok: price?.outputPerMtok ?? null,
    cachedInputPerMtok: price?.cachedInputPerMtok ?? null,
    cacheWritePerMtok: price?.cacheWritePerMtok ?? null,
    priority: price?.priority ?? 0,
    notes: price?.notes ?? '',
  }));
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setForm((f) => ({ ...f, [k]: v }));
  const body = (): LlmModelPriceInput => ({
    pattern: form.pattern.trim(),
    provider: form.provider.trim() || null,
    inputPerMtok: form.inputPerMtok ?? 0,
    outputPerMtok: form.outputPerMtok ?? 0,
    cachedInputPerMtok: form.cachedInputPerMtok,
    cacheWritePerMtok: form.cacheWritePerMtok,
    priority: Math.round(form.priority ?? 0),
    notes: form.notes.trim(),
  });
  const save = useAction((b: LlmModelPriceInput) => (price ? llmApi.updatePrice(price.id, b) : llmApi.createPrice(b)), {
    invalidate: [
      ['llm', 'prices'],
      ['llm', 'models'],
    ],
    success: (p) => `Saved the price for ${p.pattern}`,
    silent: true,
    onSuccess: onClose,
    onError: (e) => setError(errorMessage(e)),
  });
  const valid = form.pattern.trim().length > 0 && form.inputPerMtok !== null && form.inputPerMtok >= 0;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (valid) save.mutate(body());
  };
  return (
    <Modal
      open
      onClose={onClose}
      icon={<Tag />}
      title={price ? `Edit price · ${price.pattern}` : 'Add a model price'}
      description="USD per million tokens. Applies to spans ingested after saving; existing spans keep their cost."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="llm-price-form" loading={save.isPending} disabled={!valid}>
            {price ? 'Save' : 'Add price'}
          </Button>
        </>
      }
    >
      <form id="llm-price-form" onSubmit={submit} className="grid grid-cols-2 gap-3">
        <Field
          label="Model pattern"
          required
          htmlFor="price-pattern"
          className="col-span-2"
          hint={
            <>
              Matches the model name case-insensitively, including dated snapshots (<span className="font-mono">gpt-4o</span> matches{' '}
              <span className="font-mono">gpt-4o-2024-08-06</span>). Use <span className="font-mono">*</span> as a wildcard.
            </>
          }
        >
          <Input id="price-pattern" mono value={form.pattern} onChange={(e) => set('pattern', e.target.value)} placeholder="gpt-4o" autoFocus maxLength={200} />
        </Field>
        <Field label="Provider" htmlFor="price-provider" hint="Leave empty to match any provider.">
          <Input id="price-provider" value={form.provider} onChange={(e) => set('provider', e.target.value)} placeholder="openai" maxLength={100} />
        </Field>
        <Field label="Priority" htmlFor="price-priority" hint="Higher wins when several rows match.">
          <NumberInput id="price-priority" value={form.priority} onChange={(v) => set('priority', v)} min={-1000} max={1000} step={1} />
        </Field>
        <Field label="Input" required htmlFor="price-input">
          <NumberInput
            id="price-input"
            value={form.inputPerMtok}
            onChange={(v) => set('inputPerMtok', v)}
            min={0}
            step={0.01}
            suffix="$ / 1M"
            placeholder="2.5"
          />
        </Field>
        <Field label="Output" htmlFor="price-output">
          <NumberInput
            id="price-output"
            value={form.outputPerMtok}
            onChange={(v) => set('outputPerMtok', v)}
            min={0}
            step={0.01}
            suffix="$ / 1M"
            placeholder="10"
          />
        </Field>
        <Field label="Cached input" htmlFor="price-cached" hint="Empty: cached tokens cost the input price.">
          <NumberInput id="price-cached" value={form.cachedInputPerMtok} onChange={(v) => set('cachedInputPerMtok', v)} min={0} step={0.01} suffix="$ / 1M" />
        </Field>
        <Field label="Cache write" htmlFor="price-cache-write" hint="Empty: cache writes cost the input price.">
          <NumberInput
            id="price-cache-write"
            value={form.cacheWritePerMtok}
            onChange={(v) => set('cacheWritePerMtok', v)}
            min={0}
            step={0.01}
            suffix="$ / 1M"
          />
        </Field>
        <Field label="Notes" htmlFor="price-notes" className="col-span-2">
          <Textarea
            id="price-notes"
            rows={2}
            value={form.notes}
            onChange={(e) => set('notes', e.target.value)}
            maxLength={500}
            placeholder="Negotiated rate, effective 2025-01"
          />
        </Field>
        {error && <p className="col-span-2 rounded-md border border-rose-500/30 bg-rose-500/[0.07] px-3 py-2 text-xs text-rose-200">{error}</p>}
      </form>
    </Modal>
  );
}
