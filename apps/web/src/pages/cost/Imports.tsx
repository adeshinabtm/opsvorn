import { clsx } from 'clsx';
import { CloudUpload, Database, FileSpreadsheet, FlaskConical, Link2, MoreHorizontal, Pencil, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useRef, useState, type DragEvent } from 'react';
import { Link } from 'react-router';
import {
  COST_FORMAT_LABELS,
  COST_FORMATS,
  COST_SOURCE_KIND_LABELS,
  COST_SOURCE_KINDS,
  COST_SOURCE_SECRET_KEYS,
  formatCost,
  providerLabel,
  type CostFormat,
  type CostImport,
  type CostSource,
  type CostSourceConfig,
  type CostSourceKind,
  type CostSourcePlan,
  type CostSourceRunResult,
} from '@shared/cost';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, SegmentedControl, Select, Toggle } from '../../components/form';
import { Drawer, Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { costApi, useCloudAccounts, useCostImports, useCostSources, type CostSourceInput } from './api';
import { CostNav, ImportStatusBadge, money, shortDay, SourceStatusBadge } from './parts';

type FormatChoice = CostFormat | 'auto';

const FORMAT_OPTIONS = [{ value: 'auto', label: 'Detect automatically' }, ...COST_FORMATS.map((f) => ({ value: f, label: COST_FORMAT_LABELS[f] }))];

const SCHEDULES = [
  { value: '60', label: 'Every hour' },
  { value: '360', label: 'Every 6 hours' },
  { value: '720', label: 'Every 12 hours' },
  { value: '1440', label: 'Daily' },
  { value: '10080', label: 'Weekly' },
];

const SECRET_LABELS: Record<string, { label: string; placeholder: string }> = {
  authorization: { label: 'Authorization header', placeholder: 'Bearer …' },
  accessKeyId: { label: 'Access key ID', placeholder: 'AKIA…' },
  secretAccessKey: { label: 'Secret access key', placeholder: '' },
  sessionToken: { label: 'Session token', placeholder: 'Optional' },
  sasToken: { label: 'SAS token', placeholder: 'sv=…&sig=…' },
  accountKey: { label: 'Account key', placeholder: 'Or an account key' },
};

const scheduleLabel = (minutes: number) =>
  SCHEDULES.find((s) => Number(s.value) === minutes)?.label ??
  (minutes % 1440 === 0 ? `Every ${pluralize(minutes / 1440, 'day')}` : minutes % 60 === 0 ? `Every ${pluralize(minutes / 60, 'hour')}` : `Every ${pluralize(minutes, 'minute')}`);

function sourceLocation(s: Pick<CostSource, 'kind' | 'config'>): string {
  const c = s.config;
  if (s.kind === 'url') {
    try {
      const u = new URL(c.url ?? '');
      return `${u.host}${u.pathname}`;
    } catch {
      return c.url ?? '';
    }
  }
  if (s.kind === 'azure_blob') return `${c.account ?? ''}/${c.container ?? ''}${c.prefix ? `/${c.prefix}` : ''}`;
  const scheme = s.kind === 's3' ? 's3' : 'gs';
  return `${scheme}://${c.bucket ?? ''}${c.prefix ? `/${c.prefix}` : ''}`;
}

const runSummary = (r: CostSourceRunResult) => {
  if (r.errors.length) return `Finished with ${pluralize(r.errors.length, 'error')}: ${r.errors[0]}`;
  if (!r.imports.length) return r.skipped ? 'Nothing new: every export was already imported' : 'No exports found';
  const total = r.imports.reduce((a, i) => a + i.total, 0);
  return `Imported ${pluralize(r.imports.length, 'export')} (${formatCost(total)})${r.skipped ? `; ${r.skipped} unchanged` : ''}`;
};

export default function BillingData() {
  useDocumentTitle('Billing data');
  const admin = useCan('admin');
  const imports = useCostImports();
  const sources = useCostSources();
  const [editing, setEditing] = useState<{ source?: CostSource } | null>(null);
  const [plan, setPlan] = useState<{ source: CostSource; plan: CostSourcePlan } | null>(null);
  const [detail, setDetail] = useState<CostImport | null>(null);
  const sample = useAction(() => costApi.sample(), { invalidate: [['cost']], success: (i) => `Sample bills loaded: ${money(i.total)} over 90 days` });

  return (
    <>
      <PageHeader
        icon={<Database />}
        title="Billing data"
        description="Bills from AWS, Azure, Google Cloud and any FOCUS export: upload a file, import one from a URL, or connect the bucket your provider writes exports to."
        actions={
          admin && (
            <>
              <Button icon={<FlaskConical />} onClick={() => sample.mutate()} loading={sample.isPending}>
                Load sample data
              </Button>
              <Button variant="primary" icon={<Plus />} onClick={() => setEditing({})}>
                Connect a bucket
              </Button>
            </>
          )
        }
      />
      <CostNav />
      <div className="space-y-5">
        {admin && (
          <div className="grid gap-5 lg:grid-cols-2">
            <UploadCard />
            <UrlImportCard />
          </div>
        )}
        <SourcesCard sources={sources} admin={admin} onEdit={(source) => setEditing({ source })} onNew={() => setEditing({})} onPlan={(source, p) => setPlan({ source, plan: p })} />
        <ImportsCard imports={imports} admin={admin} onOpen={setDetail} />
      </div>
      {editing && <SourceEditor source={editing.source} onClose={() => setEditing(null)} />}
      {plan && <PlanModal source={plan.source} plan={plan.plan} onClose={() => setPlan(null)} />}
      <ImportDrawer imp={detail} onClose={() => setDetail(null)} />
    </>
  );
}

// ---------------------------------------------------------------- upload and URL import

function UploadCard() {
  const input = useRef<HTMLInputElement>(null);
  const [format, setFormat] = useState<FormatChoice>('auto');
  const [over, setOver] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const upload = useAction((f: File) => costApi.upload(f, { format }), {
    invalidate: [['cost']],
    success: (i) => `${i.name}: ${pluralize(i.itemsStored, 'line item')}, ${money(i.total, i.currency ?? 'USD')}`,
    onSuccess: () => setFile(null),
    onError: () => setFile(null),
  });
  const start = (f: File | undefined) => {
    if (!f || upload.isPending) return;
    setFile(f);
    upload.mutate(f);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    start(e.dataTransfer.files[0]);
  };

  return (
    <SectionCard title="Upload an export" icon={<CloudUpload />} description="CSV or gzipped CSV, up to 512 MB. Re-uploading a billing period replaces it.">
      <div
        role="button"
        tabIndex={0}
        onClick={() => input.current?.click()}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && input.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
        className={clsx(
          'flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-7 text-center transition-colors',
          over ? 'border-accent-400 bg-accent-500/10' : 'border-zinc-700 hover:border-zinc-500 hover:bg-zinc-800/20',
        )}
      >
        <FileSpreadsheet className={clsx('size-6', upload.isPending ? 'animate-pulse text-accent-300' : 'text-zinc-500')} />
        {upload.isPending && file ? (
          <div className="text-[13px] text-zinc-200">
            Importing {file.name} <span className="text-zinc-500">({formatBytes(file.size)})</span>…
          </div>
        ) : (
          <>
            <div className="text-[13px] text-zinc-200">
              Drop a bill export here, or <span className="text-accent-300">choose a file</span>
            </div>
            <div className="text-xs text-zinc-500">FOCUS 1.x, AWS CUR (legacy or 2.0), Azure cost details, Google Cloud billing export</div>
          </>
        )}
        <input
          ref={input}
          type="file"
          accept=".csv,.gz,.csv.gz,text/csv,application/gzip"
          className="hidden"
          onChange={(e) => {
            start(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      <Field label="Format" className="mt-3">
        <Select value={format} onChange={(e) => setFormat(e.target.value as FormatChoice)} options={FORMAT_OPTIONS} />
      </Field>
    </SectionCard>
  );
}

function UrlImportCard() {
  const [url, setUrl] = useState('');
  const [authorization, setAuthorization] = useState('');
  const [format, setFormat] = useState<FormatChoice>('auto');
  const run = useAction(() => costApi.importUrl({ url: url.trim(), format, authorization: authorization.trim() || undefined }), {
    invalidate: [['cost']],
    success: (i) => `${i.name}: ${pluralize(i.itemsStored, 'line item')}, ${money(i.total, i.currency ?? 'USD')}`,
    onSuccess: () => {
      setUrl('');
      setAuthorization('');
    },
  });
  const valid = /^https?:\/\/\S+$/i.test(url.trim());
  return (
    <SectionCard title="Import from a URL" icon={<Link2 />} description="One CSV or CSV.GZ file over HTTPS, such as a presigned link. To import on a schedule, connect a bucket instead.">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) run.mutate();
        }}
      >
        <Field label="Export URL">
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://exports.example.com/billing/2026-11.csv.gz" mono />
        </Field>
        <FormGrid cols={2}>
          <Field label="Authorization header" hint="Optional; sent once, not stored">
            <Input type="password" autoComplete="off" value={authorization} onChange={(e) => setAuthorization(e.target.value)} placeholder="Bearer …" />
          </Field>
          <Field label="Format">
            <Select value={format} onChange={(e) => setFormat(e.target.value as FormatChoice)} options={FORMAT_OPTIONS} />
          </Field>
        </FormGrid>
        <div className="flex justify-end">
          <Button type="submit" variant="primary" loading={run.isPending} disabled={!valid}>
            Import
          </Button>
        </div>
      </form>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- sources

function SourcesCard({
  sources,
  admin,
  onEdit,
  onNew,
  onPlan,
}: {
  sources: ReturnType<typeof useCostSources>;
  admin: boolean;
  onEdit: (s: CostSource) => void;
  onNew: () => void;
  onPlan: (s: CostSource, plan: CostSourcePlan) => void;
}) {
  const list = sources.data?.sources ?? [];
  const run = useAction(({ id, force }: { id: string; force: boolean }) => costApi.runSource(id, force), { invalidate: [['cost']], success: runSummary });
  const test = useAction((s: CostSource) => costApi.testSource(s.id), { onSuccess: (p, s) => onPlan(s, p) });
  const toggle = useAction(({ id, enabled }: { id: string; enabled: boolean }) => costApi.updateSource(id, { enabled }), {
    invalidate: [['cost', 'sources']],
    success: (s) => (s.enabled ? `${s.name} resumed` : `${s.name} paused`),
  });
  const remove = useAction((id: string) => costApi.deleteSource(id), { invalidate: [['cost']], success: 'Source deleted' });

  return (
    <SectionCard
      title="Scheduled sources"
      icon={<RefreshCw />}
      description="Buckets and URLs Opsvorn checks on a schedule. Only new or changed exports are imported; each billing period replaces the one before."
      bodyClassName="p-0"
    >
      {sources.error ? (
        <ErrorState error={sources.error} onRetry={() => void sources.refetch()} />
      ) : sources.isLoading ? (
        <LoadingState />
      ) : !list.length ? (
        <EmptyState
          compact
          icon={<RefreshCw />}
          title="No sources connected"
          description="Point Opsvorn at the S3 bucket your AWS Data Export (CUR 2.0 or FOCUS) lands in, a GCS bucket, an Azure storage container, or a URL that always serves the latest export."
          action={
            admin && (
              <Button variant="primary" icon={<Plus />} onClick={onNew}>
                Connect a bucket
              </Button>
            )
          }
        />
      ) : (
        <Table>
          <THead>
            <TH>Source</TH>
            <TH>Format</TH>
            <TH>Schedule</TH>
            <TH>Last run</TH>
            <TH className="text-right">Exports</TH>
            <TH className="w-24 text-right">Enabled</TH>
            <TH className="w-10" />
          </THead>
          <tbody>
            {list.map((s) => (
              <TR key={s.id}>
                <TD className="max-w-96">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium text-zinc-100">{s.name}</span>
                    <Badge tone="slate">{COST_SOURCE_KIND_LABELS[s.kind]}</Badge>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500" title={sourceLocation(s)}>
                    {sourceLocation(s)}
                  </div>
                </TD>
                <TD className="text-zinc-400">{s.format === 'auto' ? 'Auto' : COST_FORMAT_LABELS[s.format]}</TD>
                <TD className="whitespace-nowrap text-zinc-400">
                  {scheduleLabel(s.scheduleMinutes)}
                  {s.enabled && s.nextRunAt && (
                    <div className="text-[11px] text-zinc-500">
                      next <RelativeTime value={s.nextRunAt} />
                    </div>
                  )}
                </TD>
                <TD className="max-w-80">
                  <div className="flex items-center gap-2">
                    <SourceStatusBadge status={s.lastStatus} />
                    {s.lastRunAt && (
                      <span className="text-xs text-zinc-500">
                        <RelativeTime value={s.lastRunAt} />
                      </span>
                    )}
                  </div>
                  {s.lastError && (
                    <div className="mt-1 line-clamp-2 text-[11px] text-rose-300/90" title={s.lastError}>
                      {s.lastError}
                    </div>
                  )}
                </TD>
                <TD className="tabular text-right">{formatNumber(s.objects)}</TD>
                <TD className="text-right">
                  <div className="flex justify-end">
                    <Toggle size="sm" checked={s.enabled} disabled={!admin || toggle.isPending} onChange={(enabled) => toggle.mutate({ id: s.id, enabled })} />
                  </div>
                </TD>
                <TD className="text-right">
                  {admin && (
                    <Menu
                      trigger={({ toggle: open }) => (
                        <IconButton label={`Actions for ${s.name}`} size="sm" onClick={open}>
                          <MoreHorizontal />
                        </IconButton>
                      )}
                      items={[
                        { label: test.isPending ? 'Checking…' : 'Test connection', icon: <FlaskConical />, onClick: () => test.mutate(s), disabled: test.isPending },
                        { label: 'Run now', icon: <Play />, onClick: () => run.mutate({ id: s.id, force: false }), disabled: run.isPending },
                        {
                          label: 'Re-import everything',
                          icon: <RefreshCw />,
                          hint: 'Ignores what was already imported',
                          disabled: run.isPending,
                          onClick: () => run.mutate({ id: s.id, force: true }),
                        },
                        'divider',
                        { label: 'Edit', icon: <Pencil />, onClick: () => onEdit(s) },
                        {
                          label: 'Delete',
                          icon: <Trash2 />,
                          danger: true,
                          onClick: async () => {
                            if (
                              await confirmDialog({
                                title: `Delete "${s.name}"?`,
                                message: 'Stored credentials are erased. Costs already imported from it stay until you delete those imports.',
                                confirmLabel: 'Delete',
                                danger: true,
                              })
                            )
                              remove.mutate(s.id);
                          },
                        },
                      ]}
                    />
                  )}
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

function PlanModal({ source, plan, onClose }: { source: CostSource; plan: CostSourcePlan; onClose: () => void }) {
  const changed = plan.folders.filter((f) => f.changed).length;
  const run = useAction(() => costApi.runSource(source.id, false), { invalidate: [['cost']], success: runSummary, onSuccess: onClose });
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<FlaskConical />}
      title={`Test: ${source.name}`}
      description={`Connected. Listed ${pluralize(plan.listed, 'object')}; ${changed ? `${pluralize(changed, 'export')} would be imported by the next run` : 'nothing new to import'}.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button variant="primary" icon={<Play />} onClick={() => run.mutate()} loading={run.isPending} disabled={!changed}>
            Run now
          </Button>
        </>
      }
    >
      {plan.warnings.length > 0 && (
        <ul className="mb-3 space-y-1 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-200/90">
          {plan.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {plan.folders.length ? (
        <div className="overflow-hidden rounded-lg border border-zinc-800">
          <Table>
            <THead>
              <TH>Export</TH>
              <TH className="text-right">Files</TH>
              <TH className="text-right">Size</TH>
              <TH>Modified</TH>
              <TH>Next run</TH>
            </THead>
            <tbody>
              {plan.folders.map((f) => (
                <TR key={f.folder}>
                  <TD className="max-w-72 truncate font-mono text-xs" title={f.folder}>
                    {f.folder || '/'}
                  </TD>
                  <TD className="tabular text-right">{f.files}</TD>
                  <TD className="tabular text-right">{formatBytes(f.bytes)}</TD>
                  <TD className="text-xs text-zinc-400">{f.modified ? formatDateTime(f.modified) : '—'}</TD>
                  <TD>{f.changed ? <Badge tone="sky">Import</Badge> : <Badge tone="neutral">Unchanged</Badge>}</TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      ) : (
        <div className="py-8 text-center text-xs text-zinc-500">No export files under this location yet. Check the prefix, or wait for the provider's first delivery (up to 24 hours).</div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- source editor

type SourceDraft = {
  name: string;
  kind: CostSourceKind;
  format: FormatChoice;
  config: CostSourceConfig;
  scheduleMinutes: number;
  enabled: boolean;
  /** Typed values; null clears a stored one. */
  secrets: Record<string, string | null>;
};

function SourceEditor({ source, onClose }: { source?: CostSource; onClose: () => void }) {
  const [d, setD] = useState<SourceDraft>(() => ({
    name: source?.name ?? '',
    kind: source?.kind ?? 's3',
    format: source?.format ?? 'auto',
    config: source?.config ?? { lookbackDays: 62 },
    scheduleMinutes: source?.scheduleMinutes ?? 360,
    enabled: source?.enabled ?? true,
    secrets: {},
  }));
  const set = (patch: Partial<SourceDraft>) => setD((x) => ({ ...x, ...patch }));
  const setConfig = (patch: Partial<CostSourceConfig>) => setD((x) => ({ ...x, config: { ...x.config, ...patch } }));
  const accounts = useCloudAccounts(d.kind === 's3');
  const awsAccounts = (accounts.data ?? []).filter((a) => a.provider === 'aws');
  const stored = new Set(source?.secretKeys ?? []);
  const c = d.config;
  const usesAccount = d.kind === 's3' && Boolean(c.cloudAccountId);

  const problem =
    d.kind === 'url'
      ? !/^https?:\/\/\S+$/i.test(c.url?.trim() ?? '')
        ? 'Enter the export URL'
        : null
      : d.kind === 'azure_blob'
        ? !/^[a-z0-9]{3,24}$/.test(c.account?.trim() ?? '')
          ? 'Enter the storage account (3-24 lowercase letters and digits)'
          : !c.container?.trim()
            ? 'Enter the container'
            : null
        : !c.bucket?.trim()
          ? 'Enter the bucket'
          : d.kind === 'gcs' && !source && !d.secrets.accessKeyId
            ? 'Google Cloud Storage needs an HMAC key'
            : null;

  const save = useAction(
    () => {
      const secrets: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(d.secrets)) if (v === null || v.trim()) secrets[k] = v === null ? null : v.trim();
      if (usesAccount) for (const k of ['accessKeyId', 'secretAccessKey', 'sessionToken']) if (stored.has(k)) secrets[k] = null;
      const body: CostSourceInput = {
        name: d.name.trim(),
        kind: d.kind,
        format: d.format,
        config: d.kind === 'url' ? { url: c.url?.trim() } : { ...c, cloudAccountId: d.kind === 's3' ? c.cloudAccountId || undefined : undefined },
        scheduleMinutes: d.scheduleMinutes,
        enabled: d.enabled,
        ...(Object.keys(secrets).length ? { secrets } : {}),
      };
      return source ? costApi.updateSource(source.id, body) : costApi.createSource(body);
    },
    { invalidate: [['cost', 'sources']], success: source ? 'Source saved' : 'Source connected. Use "Test connection" to see what it will import.', onSuccess: onClose },
  );

  const secretKeys = COST_SOURCE_SECRET_KEYS[d.kind].filter((k) => !(usesAccount && ['accessKeyId', 'secretAccessKey', 'sessionToken'].includes(k)));

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<RefreshCw />}
      title={source ? `Edit ${source.name}` : 'Connect a billing source'}
      description={source ? undefined : 'Opsvorn lists the location on a schedule and imports each new or changed export.'}
      footer={
        <>
          {problem && <span className="mr-auto text-xs text-zinc-500">{problem}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={Boolean(problem)}>
            {source ? 'Save' : 'Connect'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {!source && (
          <SegmentedControl
            options={COST_SOURCE_KINDS.map((k) => ({ value: k, label: COST_SOURCE_KIND_LABELS[k] }))}
            value={d.kind}
            onChange={(kind) => set({ kind, config: kind === 'url' ? {} : { lookbackDays: c.lookbackDays ?? 62 }, secrets: {} })}
          />
        )}
        <FormGrid cols={2}>
          <Field label="Name" hint={`Defaults to "${COST_SOURCE_KIND_LABELS[d.kind]}"`}>
            <Input value={d.name} onChange={(e) => set({ name: e.target.value })} placeholder="Production CUR 2.0" />
          </Field>
          <Field label="Format">
            <Select value={d.format} onChange={(e) => set({ format: e.target.value as FormatChoice })} options={FORMAT_OPTIONS} />
          </Field>
        </FormGrid>

        {d.kind === 'url' ? (
          <Field label="Export URL" required hint="Fetched on every run; imported again only when the content changes.">
            <Input value={c.url ?? ''} onChange={(e) => setConfig({ url: e.target.value })} placeholder="https://exports.example.com/focus/latest.csv.gz" mono />
          </Field>
        ) : d.kind === 'azure_blob' ? (
          <FormGrid cols={3}>
            <Field label="Storage account" required>
              <Input value={c.account ?? ''} onChange={(e) => setConfig({ account: e.target.value })} placeholder="acmebilling" mono />
            </Field>
            <Field label="Container" required>
              <Input value={c.container ?? ''} onChange={(e) => setConfig({ container: e.target.value })} placeholder="cost-exports" mono />
            </Field>
            <Field label="Prefix">
              <Input value={c.prefix ?? ''} onChange={(e) => setConfig({ prefix: e.target.value })} placeholder="daily/acme-actual/" mono />
            </Field>
          </FormGrid>
        ) : (
          <FormGrid cols={d.kind === 's3' ? 3 : 2}>
            <Field label="Bucket" required>
              <Input value={c.bucket ?? ''} onChange={(e) => setConfig({ bucket: e.target.value })} placeholder={d.kind === 's3' ? 'acme-cur' : 'acme-billing-export'} mono />
            </Field>
            <Field label="Prefix" hint="The export's folder">
              <Input value={c.prefix ?? ''} onChange={(e) => setConfig({ prefix: e.target.value })} placeholder={d.kind === 's3' ? 'cur2/acme/data/' : 'billing/'} mono />
            </Field>
            {d.kind === 's3' && (
              <Field label="Region">
                <Input value={c.region ?? ''} onChange={(e) => setConfig({ region: e.target.value })} placeholder="us-east-1" mono />
              </Field>
            )}
          </FormGrid>
        )}

        {d.kind === 's3' && (
          <Field
            label="Credentials"
            hint={
              awsAccounts.length ? undefined : (
                <>
                  Or{' '}
                  <Link to="/data-sources/cloud" className="text-accent-300 hover:text-accent-200">
                    connect an AWS account
                  </Link>{' '}
                  and reuse its keys.
                </>
              )
            }
          >
            <Select
              value={c.cloudAccountId ?? ''}
              onChange={(e) => setConfig({ cloudAccountId: e.target.value || undefined })}
              options={[{ value: '', label: 'Access keys entered below' }, ...awsAccounts.map((a) => ({ value: a.id, label: `AWS account: ${a.name}${a.externalId ? ` (${a.externalId})` : ''}` }))]}
            />
          </Field>
        )}

        {secretKeys.length > 0 && (
          <FormGrid cols={secretKeys.length === 1 ? 1 : 2}>
            {secretKeys.map((k) => (
              <SecretField
                key={k}
                name={k}
                label={d.kind === 'gcs' ? (k === 'accessKeyId' ? 'HMAC access key' : 'HMAC secret') : (SECRET_LABELS[k]?.label ?? k)}
                placeholder={SECRET_LABELS[k]?.placeholder ?? ''}
                stored={stored.has(k)}
                value={d.secrets[k]}
                onChange={(v) => set({ secrets: { ...d.secrets, [k]: v } })}
              />
            ))}
          </FormGrid>
        )}

        {d.kind !== 'url' && (
          <FormGrid cols={2}>
            <Field label="Endpoint" hint={d.kind === 's3' ? 'For MinIO, R2 or other S3-compatible stores' : 'For emulators and sovereign clouds'}>
              <Input value={c.endpoint ?? ''} onChange={(e) => setConfig({ endpoint: e.target.value || undefined })} placeholder="Default" mono />
            </Field>
            <Field label="Look back" hint="Only files modified in this window are imported">
              <NumberInput value={c.lookbackDays ?? 62} onChange={(n) => setConfig({ lookbackDays: n ?? undefined })} min={1} max={400} suffix="days" />
            </Field>
          </FormGrid>
        )}
        {d.kind === 's3' && (
          <Toggle checked={Boolean(c.pathStyle)} onChange={(pathStyle) => setConfig({ pathStyle })} label="Path-style addressing" description="endpoint/bucket/key instead of bucket.endpoint/key" />
        )}

        <FormGrid cols={2}>
          <Field label="Schedule">
            <Select
              value={String(d.scheduleMinutes)}
              onChange={(e) => set({ scheduleMinutes: Number(e.target.value) })}
              options={SCHEDULES.some((s) => Number(s.value) === d.scheduleMinutes) ? SCHEDULES : [...SCHEDULES, { value: String(d.scheduleMinutes), label: scheduleLabel(d.scheduleMinutes) }]}
            />
          </Field>
          <div className="flex items-end pb-1">
            <Toggle checked={d.enabled} onChange={(enabled) => set({ enabled })} label="Enabled" description="Paused sources keep their settings" />
          </div>
        </FormGrid>
      </div>
    </Modal>
  );
}

function SecretField({
  name,
  label,
  placeholder,
  stored,
  value,
  onChange,
}: {
  name: string;
  label: string;
  placeholder: string;
  stored: boolean;
  value: string | null | undefined;
  onChange: (v: string | null) => void;
}) {
  const cleared = value === null;
  return (
    <Field
      label={label}
      aside={
        stored &&
        (cleared ? (
          <button type="button" className="cursor-pointer text-[11px] text-zinc-400 hover:text-zinc-200" onClick={() => onChange('')}>
            Undo
          </button>
        ) : (
          <button type="button" className="cursor-pointer text-[11px] text-rose-300 hover:text-rose-200" onClick={() => onChange(null)}>
            Remove
          </button>
        ))
      }
    >
      <Input
        type="password"
        name={name}
        autoComplete="off"
        value={value ?? ''}
        disabled={cleared}
        onChange={(e) => onChange(e.target.value)}
        placeholder={cleared ? 'Removed on save' : stored ? '•••••••• stored; type to replace' : placeholder}
      />
    </Field>
  );
}

// ---------------------------------------------------------------- imports

function ImportsCard({ imports, admin, onOpen }: { imports: ReturnType<typeof useCostImports>; admin: boolean; onOpen: (i: CostImport) => void }) {
  const list = imports.data?.imports ?? [];
  const remove = useAction((id: string) => costApi.deleteImport(id), { invalidate: [['cost']], success: 'Import deleted' });
  const del = async (i: CostImport) => {
    if (
      await confirmDialog({
        title: `Delete "${i.name}"?`,
        message: i.status === 'ok' ? `Its ${pluralize(i.itemsStored, 'line item')} (${money(i.total, i.currency ?? 'USD')}) leave every report, budget and allocation.` : 'The import record is removed.',
        confirmLabel: 'Delete',
        danger: true,
      })
    )
      remove.mutate(i.id);
  };
  return (
    <SectionCard title="Imports" icon={<FileSpreadsheet />} description="Every file or export loaded. A newer import of the same account and billing period supersedes the older one." bodyClassName="p-0">
      {imports.error ? (
        <ErrorState error={imports.error} onRetry={() => void imports.refetch()} />
      ) : imports.isLoading ? (
        <LoadingState />
      ) : !list.length ? (
        <div className="px-4 py-10 text-center text-xs text-zinc-500">Nothing imported yet.</div>
      ) : (
        <Table>
          <THead>
            <TH>Import</TH>
            <TH>Status</TH>
            <TH>Days</TH>
            <TH>Accounts</TH>
            <TH className="text-right">Line items</TH>
            <TH className="text-right">Cost</TH>
            <TH>Imported</TH>
            <TH className="w-10" />
          </THead>
          <tbody>
            {list.map((i) => {
              const accounts = [...new Set(i.scopes.map((s) => `${providerLabel(s.provider)} ${s.billingAccountId}`))];
              return (
                <TR key={i.id} onClick={() => onOpen(i)} className="cursor-pointer">
                  <TD className="max-w-80">
                    <div className="truncate font-medium text-zinc-100">{i.name}</div>
                    <div className="truncate text-[11px] text-zinc-500">
                      {i.format ? COST_FORMAT_LABELS[i.format] : 'Unknown format'}
                      {i.sourceName && <> · from {i.sourceName}</>}
                    </div>
                  </TD>
                  <TD>
                    <div className="flex items-center gap-1.5">
                      <ImportStatusBadge status={i.status} />
                      {i.warnings.length > 0 && (
                        <Badge tone="amber" title={i.warnings.join('\n')}>
                          {pluralize(i.warnings.length, 'warning')}
                        </Badge>
                      )}
                    </div>
                    {i.error && (
                      <div className="mt-1 max-w-64 truncate text-[11px] text-rose-300/90" title={i.error}>
                        {i.error}
                      </div>
                    )}
                  </TD>
                  <TD className="whitespace-nowrap text-zinc-400">{i.firstDay && i.lastDay ? (i.firstDay === i.lastDay ? shortDay(i.firstDay) : `${shortDay(i.firstDay)} – ${shortDay(i.lastDay)}`) : '—'}</TD>
                  <TD className="max-w-56 truncate text-zinc-400" title={accounts.join('\n')}>
                    {accounts.length ? (accounts.length === 1 ? accounts[0] : pluralize(accounts.length, 'account')) : '—'}
                  </TD>
                  <TD className="tabular text-right">{formatNumber(i.itemsStored)}</TD>
                  <TD className="tabular text-right font-medium text-zinc-100">{i.status === 'error' ? '—' : money(i.total, i.currency ?? 'USD')}</TD>
                  <TD className="text-xs whitespace-nowrap text-zinc-500">
                    <RelativeTime value={i.createdAt} />
                  </TD>
                  <TD className="text-right" onClick={(e) => e.stopPropagation()}>
                    {admin && (
                      <IconButton label={`Delete ${i.name}`} size="sm" onClick={() => void del(i)}>
                        <Trash2 />
                      </IconButton>
                    )}
                  </TD>
                </TR>
              );
            })}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

function ImportDrawer({ imp, onClose }: { imp: CostImport | null; onClose: () => void }) {
  return (
    <Drawer open={Boolean(imp)} onClose={onClose} size="lg" title={imp?.name ?? ''} description={imp ? <>Imported {formatDateTime(imp.createdAt)}</> : undefined}>
      {imp && (
        <div className="space-y-5">
          <DescriptionList
            items={[
              ['Status', <ImportStatusBadge key="s" status={imp.status} />],
              ['Format', imp.format ? COST_FORMAT_LABELS[imp.format] : 'Unknown'],
              imp.sourceName && ['Source', imp.sourceName],
              ['Files', `${formatNumber(imp.files)} (${formatBytes(imp.bytes)})`],
              ['Rows read', formatNumber(imp.rowsRead)],
              imp.rowsSkipped > 0 && ['Rows skipped', formatNumber(imp.rowsSkipped)],
              ['Line items stored', formatNumber(imp.itemsStored)],
              ['Total', money(imp.total, imp.currency ?? 'USD')],
              imp.firstDay && imp.lastDay && ['Days', `${imp.firstDay} to ${imp.lastDay}`],
              imp.finishedAt && ['Finished', formatDateTime(imp.finishedAt)],
            ]}
          />
          {imp.error && <div className="rounded-md border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-xs text-rose-200">{imp.error}</div>}
          {imp.warnings.length > 0 && (
            <div>
              <div className="mb-1.5 text-xs font-medium text-zinc-300">Warnings</div>
              <ul className="list-disc space-y-1 pl-5 text-xs text-amber-200/90">
                {imp.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          {imp.scopes.length > 0 && (
            <div>
              <div className="mb-1.5 text-xs font-medium text-zinc-300">Invoices covered</div>
              <Card className="overflow-hidden">
                <Table>
                  <THead>
                    <TH>Provider</TH>
                    <TH>Billing account</TH>
                    <TH>Period</TH>
                    <TH>Days</TH>
                    <TH className="text-right">Items</TH>
                    <TH className="text-right">Cost</TH>
                  </THead>
                  <tbody>
                    {imp.scopes.map((s) => (
                      <TR key={`${s.provider}|${s.billingAccountId}|${s.billingPeriod}`}>
                        <TD>{providerLabel(s.provider)}</TD>
                        <TD className="font-mono text-xs">{s.billingAccountId}</TD>
                        <TD className="tabular">{s.billingPeriod}</TD>
                        <TD className="text-xs whitespace-nowrap text-zinc-400">{s.firstDay && s.lastDay ? `${shortDay(s.firstDay)} – ${shortDay(s.lastDay)}` : '—'}</TD>
                        <TD className="tabular text-right">{s.items !== undefined ? formatNumber(s.items) : '—'}</TD>
                        <TD className="tabular text-right">{s.cost !== undefined ? money(s.cost, imp.currency ?? 'USD') : '—'}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </Card>
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}
