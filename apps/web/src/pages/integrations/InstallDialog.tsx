import type { NamingScheme, PackChange, PackChangeAction, PackDetail, PackInstallOptions, PackInstallResult, PackResource } from '@shared/packs';
import { clsx } from 'clsx';
import { ArrowRight, CircleArrowUp, ExternalLink, PackageMinus, PackagePlus, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ErrorState, LoadingState } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, MultiSelect, SegmentedControl, Select, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { SeverityBadge } from '../../components/status';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { useAction, useChannels, useServices } from '../../lib/hooks';
import { packsApi, usePack, useUpgradePlan } from './api';
import { Callout, PackLogoView, plural, RESOURCE_META, RESOURCE_STATE_META, schemeLabel } from './parts';

const INVALIDATE = ['packs', 'dashboards', 'dashboard', 'monitors', 'monitor', ['logs', 'pipelines']];

// ---------------------------------------------------------------- install

/** The install wizard. Loads the pack itself so the catalog can open it straight from a card. */
export function InstallDialog({ packId, open, onClose }: { packId: string; open: boolean; onClose: () => void }) {
  const detail = usePack(open ? packId : undefined);
  const [result, setResult] = useState<PackInstallResult | null>(null);
  const pack = detail.data;
  const title = pack ? (result ? `${pack.name} is installed` : pack.installation ? `Reinstall ${pack.name}` : `Install ${pack.name}`) : 'Install integration';
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={pack ? <PackLogoView logo={pack.logo} size="sm" className="-m-0.5" /> : <PackagePlus />}
      title={title}
      description={
        result
          ? undefined
          : pack?.installation
            ? 'Applies these options to the installed resources. Resources you edited since are kept unless you overwrite them.'
            : 'Creates dashboards, monitors and log pipelines tagged with this pack. Installing again updates them instead of duplicating them.'
      }
    >
      {result && pack ? (
        <InstallSummary pack={pack} result={result} onClose={onClose} />
      ) : pack ? (
        <InstallForm pack={pack} onCancel={onClose} onInstalled={setResult} />
      ) : detail.error ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      ) : (
        <LoadingState />
      )}
    </Modal>
  );
}

function InstallForm({ pack, onCancel, onInstalled }: { pack: PackDetail; onCancel: () => void; onInstalled: (r: PackInstallResult) => void }) {
  const inst = pack.installation;
  const services = useServices();
  const channels = useChannels();
  const envList = useId();
  const svcList = useId();
  const initialScheme: NamingScheme = inst?.options.scheme ?? pack.detection?.scheme ?? pack.previewScheme;
  const [scheme, setScheme] = useState<NamingScheme>(pack.schemes.includes(initialScheme) ? initialScheme : (pack.schemes[0] ?? initialScheme));
  const [env, setEnv] = useState(inst?.options.env ?? '');
  const [service, setService] = useState(inst?.options.service ?? '');
  const [tagFilter, setTagFilter] = useState(inst?.options.tagFilter ?? '');
  const [dashboards, setDashboards] = useState<string[]>(inst?.options.dashboards ?? pack.dashboards.map((d) => d.key));
  const [monitors, setMonitors] = useState<string[]>(inst?.options.monitors ?? pack.monitors.filter((m) => m.recommended).map((m) => m.key));
  const [pipelines, setPipelines] = useState(inst?.options.pipelines ?? true);
  const [serviceId, setServiceId] = useState(inst?.options.serviceId ?? '');
  const [channelIds, setChannelIds] = useState<string[]>(inst?.options.channelIds ?? []);
  const [monitorsEnabled, setMonitorsEnabled] = useState(inst?.options.monitorsEnabled ?? true);
  const [overwrite, setOverwrite] = useState(false);

  const available = (m: PackDetail['monitors'][number]) => m.schemes.includes(scheme);
  const chosenMonitors = monitors.filter((k) => pack.monitors.some((m) => m.key === k && available(m)));
  const total = dashboards.length + chosenMonitors.length + (pipelines ? pack.logs.length : 0);
  const detected = pack.detection?.scheme ?? null;
  const tagError = tagFilter.trim() && !/^[^\s:]+:\S+$/.test(tagFilter.trim()) ? 'Use key:value, for example cluster:prod' : null;

  const install = useAction((options: PackInstallOptions) => packsApi.install(pack.id, options), {
    invalidate: INVALIDATE,
    onSuccess: onInstalled,
  });

  const submit = () => {
    if (tagError) return;
    install.mutate({
      scheme,
      env: env.trim() || null,
      service: service.trim() || null,
      tagFilter: tagFilter.trim() || null,
      dashboards,
      monitors: chosenMonitors,
      pipelines,
      serviceId: serviceId || null,
      channelIds,
      monitorsEnabled,
      overwrite,
    });
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="-mx-5 flex max-h-[58vh] flex-col gap-5 overflow-y-auto border-y border-zinc-800/70 px-5 py-4">
        {pack.schemes.length > 1 && (
          <WizardSection title="Metric names" description="Dashboards and monitors query the names your collector sends.">
            <SegmentedControl value={scheme} onChange={setScheme} options={pack.schemes.map((s) => ({ value: s, label: schemeLabel(s) }))} />
            {detected && detected !== scheme ? (
              <p className="mt-2 flex items-center gap-1.5 text-xs text-amber-300">
                <TriangleAlert className="size-3.5" />
                The data Opsvorn receives uses {schemeLabel(detected)} names.
              </p>
            ) : detected ? (
              <p className="mt-2 text-xs text-zinc-500">Matches the {schemeLabel(detected)} data Opsvorn receives.</p>
            ) : null}
          </WizardSection>
        )}

        <WizardSection title="Scope" description="Optional. Dashboards default to the environment, and monitors only evaluate matching data.">
          <FormGrid cols={3}>
            <Field label="Environment">
              <Input value={env} onChange={(e) => setEnv(e.target.value)} placeholder="Any" list={envList} maxLength={100} />
              <datalist id={envList}>{pack.detection?.envs.map((v) => <option key={v} value={v} />)}</datalist>
            </Field>
            <Field label="Service">
              <Input value={service} onChange={(e) => setService(e.target.value)} placeholder="Any" list={svcList} maxLength={200} />
              <datalist id={svcList}>{pack.detection?.serviceNames.map((v) => <option key={v} value={v} />)}</datalist>
            </Field>
            <Field label="Tag filter" error={tagError}>
              <Input value={tagFilter} onChange={(e) => setTagFilter(e.target.value)} placeholder="cluster:prod" mono maxLength={200} aria-invalid={Boolean(tagError)} />
            </Field>
          </FormGrid>
        </WizardSection>

        {pack.dashboards.length > 0 && (
          <WizardSection title="Dashboards" aside={<SelectAll all={pack.dashboards.map((d) => d.key)} value={dashboards} onChange={setDashboards} />}>
            <div className="flex flex-col gap-1">
              {pack.dashboards.map((d) => (
                <OptionRow
                  key={d.key}
                  checked={dashboards.includes(d.key)}
                  onChange={(v) => setDashboards(v ? [...dashboards, d.key] : dashboards.filter((k) => k !== d.key))}
                  title={d.title}
                  meta={plural(d.widgets.length, 'widget')}
                  description={d.description}
                />
              ))}
            </div>
          </WizardSection>
        )}

        {pack.monitors.length > 0 && (
          <WizardSection
            title="Monitors"
            description="Recommended monitors are preselected."
            aside={<SelectAll all={pack.monitors.filter(available).map((m) => m.key)} value={chosenMonitors} onChange={setMonitors} />}
          >
            <div className="flex flex-col gap-1">
              {pack.monitors.map((m) => {
                const ok = available(m);
                return (
                  <OptionRow
                    key={m.key}
                    disabled={!ok}
                    checked={ok && monitors.includes(m.key)}
                    onChange={(v) => setMonitors(v ? [...monitors, m.key] : monitors.filter((k) => k !== m.key))}
                    title={m.name}
                    meta={
                      <>
                        {m.recommended && <Badge tone="accent">Recommended</Badge>}
                        <SeverityBadge severity={m.severity} />
                      </>
                    }
                    description={ok ? m.condition : `Not available with ${schemeLabel(scheme)} names`}
                  />
                );
              })}
            </div>
          </WizardSection>
        )}

        {pack.logs.length > 0 && (
          <WizardSection title="Log pipelines">
            <Toggle
              checked={pipelines}
              onChange={setPipelines}
              label={`Parse ${pack.logs.map((l) => l.title).join(', ')}`}
              description={`${plural(pack.logs.length, 'pipeline')} that ${pack.logs.length === 1 ? 'extracts' : 'extract'} status, service and attributes from raw lines.`}
            />
          </WizardSection>
        )}

        {pack.monitors.length > 0 && (
          <WizardSection title="Paging" description="Where monitor alerts go.">
            <FormGrid cols={2}>
              <Field label="Service" hint="Its escalation policy pages the on-call.">
                <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} placeholder="None: notify channels only" options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))} />
              </Field>
              <Field label="Notification channels">
                <MultiSelect
                  value={channelIds}
                  onChange={setChannelIds}
                  placeholder={channels.data?.length ? 'Choose channels…' : 'No channels configured'}
                  options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
                />
              </Field>
            </FormGrid>
            <Toggle className="mt-4" checked={monitorsEnabled} onChange={setMonitorsEnabled} label="Create monitors enabled" description="Turn off to review the monitors before they start alerting." />
          </WizardSection>
        )}

        {inst && (
          <WizardSection title="Edited resources">
            <Toggle
              checked={overwrite}
              onChange={setOverwrite}
              label="Overwrite resources edited since install"
              description={inst.modified ? `${plural(inst.modified, 'resource')} edited since install will be reset.` : 'No resource was edited since install.'}
            />
          </WizardSection>
        )}
      </div>
      <div className="-mx-5 -mb-4 flex items-center justify-between gap-3 rounded-b-xl bg-zinc-950/40 px-5 py-3">
        <span className="text-xs text-zinc-500">{total ? `${plural(total, 'resource')} to ${inst ? 'apply' : 'create'}` : 'Nothing selected'}</span>
        <div className="flex items-center gap-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" icon={<PackagePlus />} loading={install.isPending} disabled={!total || Boolean(tagError)}>
            {inst ? 'Reinstall' : 'Install'}
          </Button>
        </div>
      </div>
    </form>
  );
}

function WizardSection({ title, description, aside, children }: { title: string; description?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2.5 flex items-end justify-between gap-3">
        <div>
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {description && <p className="mt-0.5 text-xs text-zinc-500">{description}</p>}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

function SelectAll({ all, value, onChange }: { all: string[]; value: string[]; onChange: (v: string[]) => void }) {
  if (all.length < 2) return null;
  const every = all.every((k) => value.includes(k));
  return (
    <button type="button" className="cursor-pointer text-xs text-zinc-500 hover:text-zinc-200" onClick={() => onChange(every ? [] : all)}>
      {every ? 'Select none' : 'Select all'}
    </button>
  );
}

function OptionRow({
  checked,
  onChange,
  title,
  meta,
  description,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  title: ReactNode;
  meta?: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label
      className={clsx(
        'flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2 transition-colors',
        disabled ? 'cursor-not-allowed border-zinc-800/60 opacity-55' : checked ? 'border-accent-500/30 bg-accent-500/[0.06]' : 'border-zinc-800 hover:border-zinc-700 hover:bg-zinc-900/60',
      )}
    >
      <input
        type="checkbox"
        className="focus-ring mt-0.5 size-3.5 shrink-0 cursor-pointer rounded accent-[var(--color-accent-500)]"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className="truncate text-[13px] font-medium text-zinc-200">{title}</span>
          {meta && <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-zinc-500">{meta}</span>}
        </span>
        {description && <span className="mt-0.5 block truncate font-mono text-[11px] text-zinc-500">{description}</span>}
      </span>
    </label>
  );
}

function InstallSummary({ pack, result, onClose }: { pack: PackDetail; result: PackInstallResult; onClose: () => void }) {
  const items = result.installation.items;
  const firstDashboard = items.find((i) => i.kind === 'dashboard' && i.state !== 'missing');
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-4 gap-2">
        <Tally label="Created" value={result.created} tone="text-emerald-300" />
        <Tally label="Updated" value={result.updated} tone="text-sky-300" />
        <Tally label="Unchanged" value={result.unchanged} />
        <Tally label="Skipped" value={result.skipped.length} tone={result.skipped.length ? 'text-amber-300' : undefined} />
      </div>
      {result.skipped.length > 0 && (
        <Callout tone="warn" title="Skipped">
          <ul className="mt-1 flex flex-col gap-0.5">
            {result.skipped.map((s) => (
              <li key={`${s.kind}:${s.key}`}>
                <span className="text-zinc-200">{s.name}</span>: {s.reason}
              </li>
            ))}
          </ul>
        </Callout>
      )}
      <ResourceList items={items} />
      <p className="text-xs text-zinc-500">
        Every resource carries the tag <code className="rounded bg-zinc-800 px-1 py-px font-mono text-[11px] text-zinc-300">pack:{pack.id}</code>. Health and no-data paging are on the pack’s Health tab.
      </p>
      <div className="-mx-5 -mb-4 flex items-center justify-end gap-2 rounded-b-xl border-t border-zinc-800 bg-zinc-950/40 px-5 py-3">
        {firstDashboard && (
          <Link to={firstDashboard.url} className="inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100">
            Open dashboard
            <ArrowRight className="size-3.5" />
          </Link>
        )}
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      </div>
    </div>
  );
}

function Tally({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2">
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className={clsx('tabular mt-0.5 text-lg font-semibold', tone ?? 'text-zinc-100')}>{value}</div>
    </div>
  );
}

/** Installed resources with their state and links. */
export function ResourceList({ items, keep, onKeep }: { items: PackResource[]; keep?: Set<string>; onKeep?: (id: string, keep: boolean) => void }) {
  if (!items.length) return <p className="text-xs text-zinc-500">No resources.</p>;
  return (
    <ul className="divide-y divide-zinc-800/70 overflow-hidden rounded-lg border border-zinc-800">
      {items.map((r) => {
        const meta = RESOURCE_META[r.kind];
        const Icon = meta.icon;
        const state = RESOURCE_STATE_META[r.state];
        return (
          <li key={`${r.kind}:${r.id}`} className="flex items-center gap-3 bg-zinc-950/30 px-3 py-2">
            {onKeep && <Checkbox ariaLabel={`Keep ${r.name}`} checked={keep?.has(r.id) ?? false} onChange={(v) => onKeep(r.id, v)} disabled={r.state === 'missing'} />}
            <Icon className="size-3.5 shrink-0 text-zinc-500" />
            <div className="min-w-0 flex-1">
              {r.state === 'missing' ? (
                <span className="truncate text-[13px] text-zinc-500 line-through">{r.name}</span>
              ) : (
                <Link to={r.url} className="block truncate text-[13px] text-zinc-200 hover:text-zinc-50 hover:underline">
                  {r.name}
                </Link>
              )}
              <span className="text-[11px] text-zinc-500">
                {meta.label} · v{r.version}
              </span>
            </div>
            {r.state !== 'ok' && <Badge tone={state.tone}>{state.label}</Badge>}
            {r.state !== 'missing' && !onKeep && (
              <Link to={r.url} aria-label={`Open ${r.name}`} className="text-zinc-600 hover:text-zinc-300">
                <ExternalLink className="size-3.5" />
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- upgrade

const ACTION_META: Record<PackChangeAction, { label: string; tone: BadgeTone }> = {
  add: { label: 'Add', tone: 'emerald' },
  update: { label: 'Update', tone: 'sky' },
  recreate: { label: 'Recreate', tone: 'violet' },
  remove: { label: 'Remove', tone: 'rose' },
  keep: { label: 'No change', tone: 'neutral' },
};

export function UpgradeDialog({ pack, open, onClose }: { pack: PackDetail; open: boolean; onClose: () => void }) {
  const plan = useUpgradePlan(pack.id, open);
  const [overwrite, setOverwrite] = useState(false);
  const upgrade = useAction(() => packsApi.upgrade(pack.id, overwrite), {
    invalidate: INVALIDATE,
    success: (r) => `${pack.name} upgraded to v${r.installation.version}`,
    onSuccess: onClose,
  });
  const changes = plan.data?.changes ?? [];
  const real = changes.filter((c) => c.action !== 'keep');
  const modified = real.filter((c) => c.modified);
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<CircleArrowUp />}
      title={`Upgrade ${pack.name}`}
      description={plan.data ? `From v${plan.data.fromVersion} to v${plan.data.toVersion}. Review what changes before applying it.` : undefined}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<CircleArrowUp />} loading={upgrade.isPending} disabled={!plan.data} onClick={() => upgrade.mutate()}>
            Upgrade to v{plan.data?.toVersion ?? pack.version}
          </Button>
        </>
      }
    >
      {plan.error ? (
        <ErrorState error={plan.error} onRetry={() => void plan.refetch()} />
      ) : !plan.data ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-4">
          {!real.length ? (
            <Callout tone="success">The installed resources already match v{plan.data.toVersion}; upgrading only records the new version.</Callout>
          ) : (
            <ChangeList changes={changes} overwrite={overwrite} />
          )}
          {modified.length > 0 && (
            <Toggle
              checked={overwrite}
              onChange={setOverwrite}
              label="Overwrite edited resources"
              description={`${plural(modified.length, 'change')} ${modified.length === 1 ? 'touches a resource' : 'touch resources'} you edited since install; ${overwrite ? 'they will be replaced' : 'they are skipped and keep your edits'}.`}
            />
          )}
        </div>
      )}
    </Modal>
  );
}

function ChangeList({ changes, overwrite }: { changes: PackChange[]; overwrite: boolean }) {
  const sorted = useMemo(() => [...changes].sort((a, b) => Number(a.action === 'keep') - Number(b.action === 'keep')), [changes]);
  return (
    <ul className="divide-y divide-zinc-800/70 overflow-hidden rounded-lg border border-zinc-800">
      {sorted.map((c) => {
        const meta = ACTION_META[c.action];
        const Icon = RESOURCE_META[c.kind].icon;
        const skipped = c.modified && !overwrite && c.action !== 'keep';
        return (
          <li key={`${c.kind}:${c.key}`} className={clsx('flex items-start gap-3 bg-zinc-950/30 px-3 py-2', c.action === 'keep' && 'opacity-60')}>
            <Icon className="mt-0.5 size-3.5 shrink-0 text-zinc-500" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-[13px] text-zinc-200">{c.name}</span>
                {c.modified && (
                  <Badge tone="amber" title="Edited since install">
                    Edited
                  </Badge>
                )}
              </div>
              {c.fields.length > 0 && <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{c.fields.join(', ')}</div>}
            </div>
            <Badge tone={skipped ? 'neutral' : meta.tone} className={clsx(skipped && 'line-through')}>
              {meta.label}
            </Badge>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- uninstall

export function UninstallDialog({ pack, open, onClose }: { pack: PackDetail; open: boolean; onClose: () => void }) {
  const items = useMemo(() => pack.installation?.items ?? [], [pack.installation]);
  const [keep, setKeep] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (open) setKeep(new Set(items.filter((i) => i.state === 'modified').map((i) => i.id)));
  }, [open, items]);
  const modified = items.filter((i) => i.state === 'modified');
  const deletesEdited = modified.some((i) => !keep.has(i.id));
  const removable = items.filter((i) => i.state !== 'missing' && !keep.has(i.id)).length;
  const uninstall = useAction(() => packsApi.uninstall(pack.id, { keep: [...keep], force: deletesEdited }), {
    invalidate: INVALIDATE,
    success: (r) => `${pack.name} uninstalled: ${plural(r.deleted, 'resource')} deleted${r.kept.length ? `, ${r.kept.length} kept` : ''}`,
    onSuccess: onClose,
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<PackageMinus />}
      title={`Uninstall ${pack.name}`}
      description="Deletes the resources the pack created. Checked resources are kept and detached from the pack."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" icon={<PackageMinus />} loading={uninstall.isPending} onClick={() => uninstall.mutate()}>
            Uninstall{removable ? ` and delete ${plural(removable, 'resource')}` : ''}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {modified.length > 0 && (
          <Callout tone="warn" title={`${plural(modified.length, 'resource')} edited since install`}>
            {modified.length === 1 ? 'It is' : 'They are'} kept by default so you don’t lose your changes. Uncheck to delete {modified.length === 1 ? 'it' : 'them'} too.
          </Callout>
        )}
        <div className="flex items-center justify-between text-xs text-zinc-500">
          <span>Keep</span>
          <button type="button" className="cursor-pointer hover:text-zinc-200" onClick={() => setKeep(keep.size ? new Set() : new Set(items.filter((i) => i.state !== 'missing').map((i) => i.id)))}>
            {keep.size ? 'Keep none' : 'Keep all'}
          </button>
        </div>
        <ResourceList
          items={items}
          keep={keep}
          onKeep={(id, v) => {
            const next = new Set(keep);
            if (v) next.add(id);
            else next.delete(id);
            setKeep(next);
          }}
        />
        {pack.installation?.noData.enabled && <p className="text-xs text-zinc-500">No-data paging stops and any open no-data alert resolves.</p>}
      </div>
    </Modal>
  );
}
