import { BellRing, Calculator, Play, RotateCcw, Server, Settings2, Siren, Wrench } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import {
  COST_PRICE_LABELS,
  DATADOG_LIST_PRICES,
  VIGIL_DEFAULT_PRICES,
  type CostAnomalySettings,
  type CostFilter,
  type CostPriceBook,
  type CostSettings,
} from '@shared/cost';
import { ErrorState, LoadingState, PageHeader, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, NumberInput } from '../../components/form';
import { Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { costApi, useCostSettings, type CostSettingsPatch } from './api';
import { ChannelPicker, CostNav, FilterEditor, ManageChannelsLink, ServiceSelect, useRecentRange } from './parts';

const PRICE_KEYS = Object.keys(COST_PRICE_LABELS) as (keyof CostPriceBook)[];

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export default function CostSettingsPage() {
  useDocumentTitle('Cost settings');
  const settings = useCostSettings();
  const admin = useCan('admin');

  return (
    <>
      <PageHeader
        icon={<Settings2 />}
        title="Cost settings"
        description="How sensitive anomaly detection is and who hears about it, which bill rows run Opsvorn itself, and the price books behind the observability cost estimate."
      />
      <CostNav />
      {settings.error ? (
        <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
      ) : !settings.data ? (
        <LoadingState />
      ) : (
        <div className="space-y-5">
          {!admin && <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-2.5 text-xs text-zinc-400">Only admins can change these settings.</div>}
          <AnomalySection settings={settings.data} admin={admin} />
          <InfraSection settings={settings.data} admin={admin} />
          <PriceSection settings={settings.data} admin={admin} />
          <MaintenanceSection admin={admin} />
        </div>
      )}
    </>
  );
}

function useSave(success: string) {
  return useAction((patch: CostSettingsPatch) => costApi.saveSettings(patch), { invalidate: [['cost']], success });
}

/** Local draft of a settings slice that follows the server copy until edited. */
function useDraft<T>(server: T): [T, (v: T) => void, boolean, () => void] {
  const [draft, setDraft] = useState(server);
  const key = JSON.stringify(server);
  useEffect(() => setDraft(JSON.parse(key) as T), [key]);
  return [draft, setDraft, !same(draft, server), () => setDraft(server)];
}

function SaveBar({ dirty, saving, onSave, onReset, children }: { dirty: boolean; saving: boolean; onSave: () => void; onReset: () => void; children?: ReactNode }) {
  return (
    <div className="mt-4 flex items-center justify-end gap-2 border-t border-zinc-800/80 pt-4">
      {children}
      <Button variant="ghost" onClick={onReset} disabled={!dirty || saving}>
        Discard
      </Button>
      <Button variant="primary" onClick={onSave} loading={saving} disabled={!dirty}>
        Save
      </Button>
    </div>
  );
}

function AnomalySection({ settings, admin }: { settings: CostSettings; admin: boolean }) {
  const [a, setA, dirty, reset] = useDraft<CostAnomalySettings>(settings.anomaly);
  const set = (patch: Partial<CostAnomalySettings>) => setA({ ...a, ...patch });
  const save = useSave('Anomaly settings saved');
  return (
    <SectionCard
      title="Anomaly detection"
      icon={<Siren />}
      description="Every day, each provider, account and cloud service is compared with its last four weeks. A day is flagged when it clears all three bars below."
    >
      <fieldset disabled={!admin} className="space-y-4">
        <FormGrid cols={3}>
          <Field label="Sensitivity" hint="Robust z-score: how many spreads above normal. Higher flags fewer days.">
            <NumberInput value={a.minScore} onChange={(n) => set({ minScore: n ?? 4 })} min={1} max={100} step={0.5} />
          </Field>
          <Field label="Minimum increase" hint="Above the expected spend, per day">
            <NumberInput value={a.minIncrease} onChange={(n) => set({ minIncrease: n ?? 0 })} min={0} step={5} suffix="USD" />
          </Field>
          <Field label="Minimum relative increase" hint="Above the expected spend">
            <NumberInput value={a.minPercent} onChange={(n) => set({ minPercent: n ?? 0 })} min={0} step={5} suffix="%" />
          </Field>
        </FormGrid>
        <FormGrid cols={2}>
          <Field label="Notify" hint="Channels told about every new anomaly" aside={<ManageChannelsLink />}>
            <ChannelPicker value={a.channelIds} onChange={(channelIds) => set({ channelIds })} />
          </Field>
          <div className="space-y-4">
            <Field label="Page when the excess reaches" hint="Per day; 0 never pages. The page goes to the Opsvorn service the cost is allocated to.">
              <NumberInput value={a.pageAbove} onChange={(n) => set({ pageAbove: n ?? 0 })} min={0} step={50} suffix="USD" />
            </Field>
            <Field label="Otherwise page" hint="For anomalies not allocated to any service">
              <ServiceSelect value={a.pageServiceId} onChange={(pageServiceId) => set({ pageServiceId })} placeholder="Nobody" />
            </Field>
          </div>
        </FormGrid>
      </fieldset>
      {admin && (
        <SaveBar dirty={dirty} saving={save.isPending} onSave={() => save.mutate({ anomaly: a })} onReset={reset}>
          <span className="mr-auto text-xs text-zinc-500">Applies from the next detection run.</span>
        </SaveBar>
      )}
    </SectionCard>
  );
}

function InfraSection({ settings, admin }: { settings: CostSettings; admin: boolean }) {
  const [filter, setFilter, dirty, reset] = useDraft<CostFilter>(settings.vigilInfraFilter);
  const save = useSave('Opsvorn infrastructure saved');
  const range = useRecentRange(90);
  return (
    <SectionCard
      title="Opsvorn infrastructure"
      icon={<Server />}
      description="The bill rows of the machines, disks and buckets that run Opsvorn, for example tag app:vigil. Observability cost then shows what Opsvorn really costs next to the Datadog estimate."
    >
      <fieldset disabled={!admin}>
        <FilterEditor value={filter} onChange={setFilter} range={range} addLabel="Add condition" />
        {!Object.keys(filter).length && <div className="mt-2 text-xs text-zinc-500">Not linked: the observability cost page uses the Opsvorn price book instead.</div>}
      </fieldset>
      {admin && <SaveBar dirty={dirty} saving={save.isPending} onSave={() => save.mutate({ vigilInfraFilter: filter })} onReset={reset} />}
    </SectionCard>
  );
}

function PriceSection({ settings, admin }: { settings: CostSettings; admin: boolean }) {
  const server = { vigil: settings.vigilPrices, datadog: settings.datadogPrices };
  const [books, setBooks, dirty, reset] = useDraft(server);
  const save = useSave('Price books saved');
  const setPrice = (book: 'vigil' | 'datadog', key: keyof CostPriceBook, v: number | null) => setBooks({ ...books, [book]: { ...books[book], [key]: v ?? 0 } });
  const vigilDefault = same(books.vigil, VIGIL_DEFAULT_PRICES);
  const datadogDefault = same(books.datadog, DATADOG_LIST_PRICES);
  return (
    <SectionCard
      title="Price books"
      icon={<Calculator />}
      description="Unit prices for the observability cost estimate. Datadog defaults to its published list prices; set your contract rates. Opsvorn's are rough self-hosting costs."
      bodyClassName="p-0"
    >
      <fieldset disabled={!admin}>
        <Table>
          <THead>
            <TH>Product</TH>
            <TH>Unit</TH>
            <TH className="w-44">Opsvorn</TH>
            <TH className="w-44">Datadog</TH>
          </THead>
          <tbody>
            {PRICE_KEYS.map((k) => (
              <TR key={k}>
                <TD className="font-medium text-zinc-200">{COST_PRICE_LABELS[k].label}</TD>
                <TD className="text-zinc-500">{COST_PRICE_LABELS[k].unit}</TD>
                <TD>
                  <NumberInput inputSize="sm" value={books.vigil[k]} onChange={(n) => setPrice('vigil', k, n)} min={0} step={0.001} suffix="USD" />
                </TD>
                <TD>
                  <NumberInput inputSize="sm" value={books.datadog[k]} onChange={(n) => setPrice('datadog', k, n)} min={0} step={0.01} suffix="USD" />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      </fieldset>
      {admin && (
        <div className="px-4 pb-4">
          <SaveBar dirty={dirty} saving={save.isPending} onSave={() => save.mutate({ vigilPrices: books.vigil, datadogPrices: books.datadog })} onReset={reset}>
            <div className="mr-auto flex gap-2">
              <Button size="sm" variant="ghost" icon={<RotateCcw />} disabled={vigilDefault} onClick={() => setBooks({ ...books, vigil: VIGIL_DEFAULT_PRICES })}>
                Opsvorn defaults
              </Button>
              <Button size="sm" variant="ghost" icon={<RotateCcw />} disabled={datadogDefault} onClick={() => setBooks({ ...books, datadog: DATADOG_LIST_PRICES })}>
                Datadog list prices
              </Button>
            </div>
          </SaveBar>
        </div>
      )}
    </SectionCard>
  );
}

function MaintenanceSection({ admin }: { admin: boolean }) {
  const responder = useCan('responder');
  const detect = useAction(() => costApi.detectAnomalies(), {
    invalidate: [['cost']],
    success: (r) => `Checked ${pluralize(r.scopes, 'scope')}: ${pluralize(r.created, 'new anomaly', 'new anomalies')}, ${r.resolved} resolved`,
  });
  const evaluate = useAction(() => costApi.evaluateBudgets(), {
    invalidate: [['cost']],
    success: (r) => `Evaluated ${pluralize(r.evaluated, 'budget')}: ${pluralize(r.notices, 'notice')}, ${pluralize(r.pages, 'page')}`,
  });
  const allocate = useAction(() => costApi.runAllocation(), {
    invalidate: [['cost']],
    success: (r) => `Applied ${pluralize(r.rules, 'rule')} in ${(r.ms / 1000).toFixed(1)} s; ${pluralize(r.splitRows, 'split row')}`,
  });
  const sync = useAction(() => costApi.syncMetrics(), {
    invalidate: [['cost']],
    success: (r) => `Wrote ${pluralize(r.samples, 'sample')} over ${pluralize(r.days, 'day')}`,
  });
  return (
    <SectionCard title="Run now" icon={<Wrench />} description="These run on their own after every import and on a schedule; run them by hand after changing rules or thresholds.">
      <div className="divide-y divide-zinc-800/80">
        <Task
          icon={<Siren />}
          title="Detect anomalies"
          detail="Scores the last days of every provider, account and service and opens or resolves anomalies."
          disabled={!responder}
          loading={detect.isPending}
          onRun={() => detect.mutate()}
        />
        <Task
          icon={<BellRing />}
          title="Evaluate budgets"
          detail="Recomputes spend and forecast of every budget and sends the notices and pages that are due."
          disabled={!responder}
          loading={evaluate.isPending}
          onRun={() => evaluate.mutate()}
        />
        <Task
          icon={<Settings2 />}
          title="Re-run allocation"
          detail="Applies the allocation rules to all billing data again, including splits."
          disabled={!responder}
          loading={allocate.isPending}
          onRun={() => allocate.mutate()}
        />
        <Task
          icon={<Calculator />}
          title="Sync cost metrics"
          detail={
            <>
              Brings the daily <code className="font-mono text-[11px] text-zinc-300">cost.amortized</code> metric (tagged by provider, account, cloud service, region, team and
              service) up to date, for dashboards and metric monitors.
            </>
          }
          disabled={!admin}
          loading={sync.isPending}
          onRun={() => sync.mutate()}
        />
      </div>
    </SectionCard>
  );
}

function Task({ icon, title, detail, disabled, loading, onRun }: { icon: ReactNode; title: string; detail: ReactNode; disabled: boolean; loading: boolean; onRun: () => void }) {
  return (
    <div className="flex items-center gap-4 py-3 first:pt-0 last:pb-0">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-800/70 text-zinc-400 [&_svg]:size-4">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-zinc-100">{title}</div>
        <div className="mt-0.5 text-xs text-zinc-500">{detail}</div>
      </div>
      <Button size="sm" icon={<Play />} onClick={onRun} loading={loading} disabled={disabled}>
        Run
      </Button>
    </div>
  );
}
