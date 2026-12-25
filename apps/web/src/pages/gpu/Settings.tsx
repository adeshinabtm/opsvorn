import { clsx } from 'clsx';
import { BellRing, BookOpen, Cable, CircleCheck, CircleX, Plus, Radar, Scale, Tag, Users } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import type { GpuPreset, GpuPrice, GpuServingEngine, GpuSettings } from '@shared/gpu';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, KeyValueEditor, NumberInput, Select } from '../../components/form';
import { Badge, Button } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { gpuApi, useAddPreset, useApplyTemplates, useGpuPresets, useGpuSettings, useGpuTemplates, useGpuXid, useSaveGpuSettings } from './api';
import { GPU_DESCRIPTION, GPU_ICON, GpuNav, money, SeverityTag } from './parts';
import { SetupGuide } from './Setup';

const CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'INR', 'CHF', 'SGD'];

function Anchor({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div id={id} className="scroll-mt-20">
      {children}
    </div>
  );
}

export default function Settings() {
  useDocumentTitle('GPU settings');
  const isAdmin = useCan('admin');
  const settings = useGpuSettings();
  const presets = useGpuPresets();
  const { hash } = useLocation();
  const settled = !settings.isLoading && !presets.isLoading;
  // Sections above the target grow when their data arrives, so scroll once they have.
  useEffect(() => {
    if (hash && settled) document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView({ block: 'start' });
  }, [hash, settled]);

  return (
    <>
      <PageHeader icon={GPU_ICON} title="GPU monitoring" description={GPU_DESCRIPTION} />
      <GpuNav />
      <div className="space-y-5">
        <Anchor id="setup">
          <SectionCard title="Connect GPUs" description="Kubernetes clusters with DCGM exporter, bare-metal and VM hosts with nvidia-smi, and model servers." icon={<Cable />}>
            <SetupGuide />
          </SectionCard>
        </Anchor>
        <Anchor id="presets">
          <PresetsCard presets={presets.data?.presets} loading={presets.isLoading} error={presets.error} isAdmin={isAdmin} />
        </Anchor>
        {settings.isLoading ? (
          <LoadingState />
        ) : settings.error ? (
          <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
        ) : settings.data ? (
          <>
            <Anchor id="thresholds">
              <ThresholdsCard settings={settings.data.settings} isAdmin={isAdmin} />
            </Anchor>
            <Anchor id="monitors">
              <TemplatesCard isAdmin={isAdmin} defaultServiceId={settings.data.settings.alertServiceId} />
            </Anchor>
            <Anchor id="prices">
              <PricesCard settings={settings.data.settings} prices={settings.data.prices} isAdmin={isAdmin} />
            </Anchor>
            <Anchor id="teams">
              <TeamsCard settings={settings.data.settings} isAdmin={isAdmin} />
            </Anchor>
          </>
        ) : null}
        <Anchor id="xid">
          <XidCard />
        </Anchor>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- thresholds and paging

function ThresholdsCard({ settings, isAdmin }: { settings: GpuSettings; isAdmin: boolean }) {
  const services = useServices();
  const save = useSaveGpuSettings();
  const [draft, setDraft] = useState(() => pickThresholds(settings));
  useEffect(() => setDraft(pickThresholds(settings)), [settings]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(pickThresholds(settings));
  const set = <K extends keyof typeof draft>(k: K, v: (typeof draft)[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const num = (k: 'idleUtilPct' | 'underusedSmPct' | 'stragglerPct' | 'ttftSloMs') => (v: number | null) => set(k, v ?? 0);
  return (
    <SectionCard
      title="Paging and thresholds"
      description="Health events (XID, ECC, row remapping, lost GPUs) open an alert on the chosen service, which pages through its escalation policy and resolves when the GPU recovers."
      icon={<BellRing />}
      actions={
        isAdmin && (
          <Button size="sm" variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate(draft)}>
            Save
          </Button>
        )
      }
    >
      <FormGrid cols={3}>
        <Field label="Page this service" hint="None records events without paging.">
          <Select
            value={draft.alertServiceId ?? ''}
            disabled={!isAdmin}
            onChange={(e) => set('alertServiceId', e.target.value || null)}
            placeholder="None: record only"
            options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
          />
        </Field>
        <Field label="Currency" hint="Prices are entered in this currency.">
          <Select value={draft.currency} disabled={!isAdmin} onChange={(e) => set('currency', e.target.value)} options={[...new Set([draft.currency, ...CURRENCIES])].map((c) => ({ value: c, label: c }))} />
        </Field>
        <Field label="Model-serving TTFT target" hint="p95 time to first token above this is a breach.">
          <NumberInput value={draft.ttftSloMs} onChange={num('ttftSloMs')} min={1} max={600_000} step={50} suffix="ms" disabled={!isAdmin} />
        </Field>
        <Field label="Idle below" hint="Allocated GPUs under this utilization are idle.">
          <NumberInput value={draft.idleUtilPct} onChange={num('idleUtilPct')} min={0} max={100} suffix="%" disabled={!isAdmin} />
        </Field>
        <Field label="Underused below" hint="Allocated GPUs under this SM activity are underused.">
          <NumberInput value={draft.underusedSmPct} onChange={num('underusedSmPct')} min={0} max={100} suffix="%" disabled={!isAdmin} />
        </Field>
        <Field label="Straggler gap" hint="A job GPU this far below the job median is a straggler.">
          <NumberInput value={draft.stragglerPct} onChange={num('stragglerPct')} min={1} max={95} suffix="%" disabled={!isAdmin} />
        </Field>
      </FormGrid>
    </SectionCard>
  );
}

function pickThresholds(s: GpuSettings) {
  return { alertServiceId: s.alertServiceId, currency: s.currency, ttftSloMs: s.ttftSloMs, idleUtilPct: s.idleUtilPct, underusedSmPct: s.underusedSmPct, stragglerPct: s.stragglerPct };
}

// ---------------------------------------------------------------- presets

const SERVING_ENGINE: Partial<Record<GpuPreset['kind'], GpuServingEngine>> = { vllm: 'vllm', tgi: 'tgi', triton: 'triton' };

function PresetsCard({ presets, loading, error, isAdmin }: { presets: GpuPreset[] | undefined; loading: boolean; error: Error | null; isAdmin: boolean }) {
  return (
    <SectionCard
      title="Scrape presets"
      description={
        <>
          Opsvorn scrapes these Prometheus endpoints on an interval. Edit or remove targets under{' '}
          <Link to="/data-sources/scrape" className="text-accent-300 hover:text-accent-200">
            Data sources → Scrape targets
          </Link>
          .
        </>
      }
      icon={<Radar />}
    >
      {loading ? (
        <LoadingState />
      ) : error ? (
        <ErrorState error={error} />
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {presets?.map((p) => (
            <PresetPanel key={p.kind} preset={p} isAdmin={isAdmin} />
          ))}
        </div>
      )}
    </SectionCard>
  );
}

interface PresetDraft {
  url: string;
  name: string;
  intervalSeconds: number | null;
  model: string;
  pod: string;
  namespace: string;
  host: string;
}

function PresetPanel({ preset: p, isAdmin }: { preset: GpuPreset; isAdmin: boolean }) {
  const engine = SERVING_ENGINE[p.kind];
  const empty: PresetDraft = { url: '', name: '', intervalSeconds: p.intervalSeconds, model: '', pod: '', namespace: '', host: '' };
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<PresetDraft>(empty);
  const add = useAddPreset();
  const [preview, setPreview] = useState<{ ok: boolean; text: string } | null>(null);
  const test = useAction(() => gpuApi.previewServing({ url: draft.url || p.defaultUrl, engine, model: draft.model || undefined }), {
    silent: true,
    onSuccess: (r) =>
      setPreview(
        r.models.length
          ? { ok: true, text: `Found ${r.models.length} model${r.models.length === 1 ? '' : 's'}: ${r.models.map((m) => m.model).join(', ')}` }
          : { ok: false, text: 'Reached the endpoint, but it exports no serving metrics for this engine.' },
      ),
    onError: (err) => setPreview({ ok: false, text: errorMessage(err) }),
  });
  const set = (k: keyof PresetDraft, v: string | number | null) => setDraft((d) => ({ ...d, [k]: v }));
  const submit = () =>
    add.mutate(
      {
        kind: p.kind,
        url: draft.url.trim() || undefined,
        name: draft.name.trim() || undefined,
        intervalSeconds: draft.intervalSeconds ?? undefined,
        model: draft.model.trim() || undefined,
        pod: draft.pod.trim() || undefined,
        namespace: draft.namespace.trim() || undefined,
        host: draft.host.trim() || undefined,
      },
      {
        onSuccess: () => {
          setDraft(empty);
          setPreview(null);
          setOpen(false);
        },
      },
    );
  return (
    <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/30 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-zinc-100">{p.label}</div>
          <div className="mt-0.5 text-xs text-zinc-400">{p.description}</div>
        </div>
        {isAdmin && !open && (
          <Button size="xs" variant="secondary" icon={<Plus className="size-3.5" />} onClick={() => setOpen(true)}>
            Add
          </Button>
        )}
      </div>
      {p.targets.length > 0 ? (
        <ul className="mt-3 divide-y divide-zinc-800/70 rounded-lg border border-zinc-800/70">
          {p.targets.map((t) => (
            <li key={t.id} className="flex items-center gap-2 px-3 py-2 text-xs">
              {t.lastStatus === 'ok' ? <CircleCheck className="size-3.5 shrink-0 text-emerald-400" /> : t.lastStatus === 'error' ? <CircleX className="size-3.5 shrink-0 text-rose-400" /> : <span className="size-3.5 shrink-0 rounded-full border border-zinc-600" />}
              <div className="min-w-0 flex-1">
                <div className="truncate text-zinc-200">{t.name}</div>
                <div className="truncate font-mono text-[11px] text-zinc-500">{t.url}</div>
              </div>
              <span className="shrink-0 text-zinc-500">{t.lastScrapeAt ? <RelativeTime value={t.lastScrapeAt} /> : 'not scraped yet'}</span>
            </li>
          ))}
        </ul>
      ) : (
        !open && <div className="mt-3 text-xs text-zinc-500">No targets yet.</div>
      )}
      {open && (
        <div className="mt-3 space-y-3 rounded-lg border border-zinc-800/70 bg-zinc-900/40 p-3">
          <FormGrid cols={2}>
            <Field label="Metrics URL" className="sm:col-span-2">
              <Input mono inputSize="sm" value={draft.url} placeholder={p.defaultUrl} onChange={(e) => set('url', e.target.value)} />
            </Field>
            <Field label="Name">
              <Input inputSize="sm" value={draft.name} placeholder={`${p.label} …`} onChange={(e) => set('name', e.target.value)} />
            </Field>
            <Field label="Interval">
              <NumberInput inputSize="sm" value={draft.intervalSeconds} onChange={(v) => set('intervalSeconds', v)} min={5} max={3600} suffix="s" />
            </Field>
            {engine && (
              <>
                <Field label="Model name" hint="Used when the server does not label its metrics.">
                  <Input inputSize="sm" value={draft.model} onChange={(e) => set('model', e.target.value)} />
                </Field>
                <Field label="Pod" hint="Links the model to the GPUs it runs on.">
                  <Input inputSize="sm" value={draft.pod} onChange={(e) => set('pod', e.target.value)} />
                </Field>
                <Field label="Namespace">
                  <Input inputSize="sm" value={draft.namespace} onChange={(e) => set('namespace', e.target.value)} />
                </Field>
                <Field label="Host" hint="For servers outside Kubernetes.">
                  <Input inputSize="sm" value={draft.host} onChange={(e) => set('host', e.target.value)} />
                </Field>
              </>
            )}
          </FormGrid>
          {preview && <div className={clsx('text-xs', preview.ok ? 'text-emerald-300' : 'text-rose-300')}>{preview.text}</div>}
          <div className="flex items-center justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setOpen(false);
                setDraft(empty);
                setPreview(null);
              }}
            >
              Cancel
            </Button>
            {engine && (
              <Button size="sm" variant="secondary" loading={test.isPending} onClick={() => test.mutate()}>
                Test
              </Button>
            )}
            <Button size="sm" variant="primary" loading={add.isPending} onClick={submit}>
              Add target
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- monitor templates

function TemplatesCard({ isAdmin, defaultServiceId }: { isAdmin: boolean; defaultServiceId: string | null }) {
  const templates = useGpuTemplates();
  const services = useServices();
  const apply = useApplyTemplates();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [serviceId, setServiceId] = useState<string>(defaultServiceId ?? '');
  const list = templates.data?.templates ?? [];
  const available = list.filter((t) => !t.installed);
  const toggle = (id: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  return (
    <SectionCard
      title="Monitor templates"
      description="Metric monitors for the conditions that matter on GPU fleets. Each one is an ordinary monitor you can tune afterwards."
      icon={<BellRing />}
      bodyClassName=""
      actions={
        isAdmin &&
        available.length > 0 && (
          <div className="flex items-center gap-2">
            <Select
              inputSize="sm"
              className="w-48"
              aria-label="Service to page"
              value={serviceId}
              onChange={(e) => setServiceId(e.target.value)}
              placeholder="No service (notify only)"
              options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
            />
            <Button
              size="sm"
              variant="primary"
              disabled={!picked.size}
              loading={apply.isPending}
              onClick={() => apply.mutate({ ids: [...picked], serviceId: serviceId || null }, { onSuccess: () => setPicked(new Set()) })}
            >
              Create {picked.size || ''} monitor{picked.size === 1 ? '' : 's'}
            </Button>
          </div>
        )
      }
    >
      {templates.isLoading ? (
        <LoadingState />
      ) : templates.error ? (
        <ErrorState error={templates.error} />
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {list.map((t) => (
            <li key={t.id} className="flex items-start gap-3 px-4 py-3">
              <div className="pt-0.5">
                <Checkbox checked={Boolean(t.installed) || picked.has(t.id)} disabled={!isAdmin || Boolean(t.installed)} onChange={(v) => toggle(t.id, v)} ariaLabel={t.name} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-medium text-zinc-100">{t.name}</span>
                  {t.installed && (
                    <Link to={`/monitors/${t.installed.id}`}>
                      <Badge tone="emerald">Installed</Badge>
                    </Link>
                  )}
                </div>
                <div className="mt-0.5 text-xs text-zinc-400">{t.description}</div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]">
                  <code className="rounded bg-zinc-800/70 px-1.5 py-0.5 font-mono text-zinc-300">{t.query}</code>
                  <span className="text-zinc-500">{t.threshold}</span>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

// ---------------------------------------------------------------- prices

function PricesCard({ settings, prices, isAdmin }: { settings: GpuSettings; prices: GpuPrice[]; isAdmin: boolean }) {
  const save = useSaveGpuSettings();
  const [draft, setDraft] = useState<Record<string, number>>(settings.prices);
  const [newModel, setNewModel] = useState('');
  const [newPrice, setNewPrice] = useState<number | null>(null);
  useEffect(() => setDraft(settings.prices), [settings.prices]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.prices);
  const rows = useMemo(() => {
    const list = [...prices];
    for (const model of Object.keys(draft)) if (!list.some((p) => p.model === model)) list.push({ model, label: model, hourly: draft[model]!, memoryGb: null, source: 'custom', estimate: false, builtIn: null });
    return list;
  }, [prices, draft]);
  const setPrice = (model: string, v: number | null) =>
    setDraft((d) => {
      const next = { ...d };
      if (v === null) delete next[model];
      else next[model] = v;
      return next;
    });
  return (
    <SectionCard
      title="Prices"
      description={`Per GPU-hour in ${settings.currency}. Built-in prices are public on-demand estimates; enter your negotiated, reserved or amortized on-prem rates to make cost and savings exact.`}
      icon={<Tag />}
      bodyClassName=""
      actions={
        isAdmin && (
          <Button size="sm" variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate({ prices: draft })}>
            Save prices
          </Button>
        )
      }
    >
      <Table>
        <THead>
          <TH>Model</TH>
          <TH>Key</TH>
          <TH className="text-right">Memory</TH>
          <TH className="text-right">Built-in estimate</TH>
          <TH className="w-56">Your price</TH>
        </THead>
        <tbody>
          {rows.map((p) => (
            <TR key={p.model}>
              <TD className="text-zinc-100">{p.label}</TD>
              <TD className="font-mono text-xs text-zinc-500">{p.model}</TD>
              <TD className="tabular text-right text-zinc-400">{p.memoryGb ? `${p.memoryGb} GB` : '—'}</TD>
              <TD className="tabular text-right text-zinc-400">{p.builtIn === null ? '—' : money(p.builtIn, settings.currency)}</TD>
              <TD>
                <NumberInput inputSize="sm" value={draft[p.model] ?? null} onChange={(v) => setPrice(p.model, v)} min={0} max={1000} step={0.01} placeholder="Use estimate" disabled={!isAdmin} />
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {isAdmin && (
        <div className="flex flex-wrap items-end gap-2 border-t border-zinc-800/70 px-4 py-3">
          <Field label="Other model key" hint="As shown on the GPU (for example rtx-6000-ada).">
            <Input inputSize="sm" className="w-56" value={newModel} onChange={(e) => setNewModel(e.target.value)} />
          </Field>
          <Field label="Price">
            <NumberInput inputSize="sm" className="w-32" value={newPrice} onChange={setNewPrice} min={0} max={1000} step={0.01} />
          </Field>
          <Button
            size="sm"
            variant="secondary"
            icon={<Plus className="size-3.5" />}
            disabled={!newModel.trim() || newPrice === null}
            onClick={() => {
              setPrice(newModel.trim().toLowerCase(), newPrice);
              setNewModel('');
              setNewPrice(null);
            }}
          >
            Add
          </Button>
        </div>
      )}
    </SectionCard>
  );
}

// ---------------------------------------------------------------- namespace → team

function TeamsCard({ settings, isAdmin }: { settings: GpuSettings; isAdmin: boolean }) {
  const save = useSaveGpuSettings();
  const [draft, setDraft] = useState(settings.namespaceTeams);
  const [version, setVersion] = useState(0);
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.namespaceTeams);
  return (
    <SectionCard
      title="Teams"
      description="GPUs take their team from a pod label (team, owner…) or from the x-opsvorn-tags header. Map namespaces to teams for pods without one."
      icon={<Users />}
      actions={
        isAdmin && (
          <Button size="sm" variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate({ namespaceTeams: draft }, { onSuccess: () => setVersion((v) => v + 1) })}>
            Save
          </Button>
        )
      }
    >
      {isAdmin ? (
        <KeyValueEditor key={version} value={draft} onChange={setDraft} keyPlaceholder="Namespace" valuePlaceholder="Team" addLabel="Map a namespace" />
      ) : Object.keys(settings.namespaceTeams).length ? (
        <ul className="space-y-1 text-[13px]">
          {Object.entries(settings.namespaceTeams).map(([ns, team]) => (
            <li key={ns} className="text-zinc-300">
              <span className="font-mono text-xs text-zinc-400">{ns}</span> → {team}
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState compact icon={<Users />} title="No namespace mappings" />
      )}
    </SectionCard>
  );
}

// ---------------------------------------------------------------- XID reference

function XidCard() {
  const xid = useGpuXid();
  const [all, setAll] = useState(false);
  const codes = xid.data?.codes ?? [];
  const shown = all ? codes : codes.filter((c) => c.page);
  return (
    <SectionCard
      title="XID reference"
      description="How Opsvorn classifies NVIDIA driver XID errors from DCGM and the kernel log. Paging XIDs open an alert on the service above."
      icon={<BookOpen />}
      bodyClassName=""
      actions={
        <Button size="xs" variant="ghost" icon={<Scale className="size-3.5" />} onClick={() => setAll((v) => !v)}>
          {all ? 'Paging XIDs only' : `All ${codes.length} codes`}
        </Button>
      }
    >
      {xid.isLoading ? (
        <LoadingState />
      ) : xid.error ? (
        <ErrorState error={xid.error} />
      ) : (
        <Table>
          <THead>
            <TH>XID</TH>
            <TH>Meaning</TH>
            <TH>Severity</TH>
            <TH>Pages</TH>
            <TH>What to do</TH>
          </THead>
          <tbody>
            {shown.map((c) => (
              <TR key={c.code}>
                <TD className="tabular font-mono text-zinc-100">{c.code}</TD>
                <TD className="text-zinc-200">
                  {c.title}
                  <div className="text-[11px] text-zinc-500 capitalize">{c.category}</div>
                </TD>
                <TD>
                  <SeverityTag severity={c.severity} />
                </TD>
                <TD className="text-xs text-zinc-400">{c.page ? 'Yes' : 'No'}</TD>
                <TD className="max-w-xl text-xs text-zinc-400">{c.action}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}
