// Google Cloud projects Opsvorn polls for metrics and Compute Engine instances.
import type { CloudAccount } from '@shared/cloud';
import {
  GCP_DEFAULT_CONFIG,
  GCP_INTERVAL_CHOICES,
  GCP_METRIC_SERVICES,
  GCP_PREFIX_RE,
  GCP_PROJECT_RE,
  GCP_SA_EMAIL_RE,
  gcpServiceLabel,
  type CloudCostEstimate,
  type GcpAccountConfig,
  type GcpAuthMode,
  type GcpOverview,
} from '@shared/gcp';
import { CloudCog, FileUp, Plus } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { DescriptionList, EmptyState, ErrorState, LoadingState } from '../../../../components/data';
import { Field, FormGrid, FormSection, Input, KeyValueEditor, Select, TagInput, Textarea, Toggle } from '../../../../components/form';
import { Drawer } from '../../../../components/overlay';
import { Button, ButtonLink, Card } from '../../../../components/ui';
import { useCan, useHosted } from '../../../../lib/auth';
import { formatInterval, formatNumber, pluralize } from '../../../../lib/format';
import { useCloudAccounts } from '../api';
import { AccountTable, Callout, CheckboxGrid, CostEstimate, DrawerFooter, TestOutcome, useAccountEditor, useFieldErrors, useProviderOverview } from './parts';

const KNOWN = new Set(GCP_METRIC_SERVICES.map((s) => s.prefix));

export function gcpConfigOf(a: CloudAccount): GcpAccountConfig {
  return { ...GCP_DEFAULT_CONFIG, ...(a.config as Partial<GcpAccountConfig>) };
}

export function describeProject(a: CloudAccount): string {
  const c = gcpConfigOf(a);
  const project = a.externalId ?? c.projectId ?? 'project from the key';
  return `${project} · ${pluralize(c.metricPrefixes.length, 'service')} every ${formatInterval(c.intervalSeconds)}${c.collectInstances ? ' · VMs' : ''}`;
}

export function GcpProjects() {
  const isAdmin = useCan('admin');
  const accounts = useCloudAccounts('gcp');
  const overview = useProviderOverview<GcpOverview>('gcp');
  const [editing, setEditing] = useState<CloudAccount | 'new' | null>(null);
  const list = accounts.data ?? [];
  const stats = new Map((overview.data?.accounts ?? []).map((s) => [s.accountId, s]));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-xs leading-relaxed text-zinc-500">
          Opsvorn reads Cloud Monitoring metrics and the Compute Engine VM list of these projects. Logs, change events and alerts are pushed by Google Cloud instead (see Set up).
        </p>
        {isAdmin && (
          <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
            Add project
          </Button>
        )}
      </div>
      {accounts.isLoading ? (
        <LoadingState label="Loading projects…" />
      ) : accounts.error ? (
        <ErrorState error={accounts.error} onRetry={() => void accounts.refetch()} />
      ) : !list.length ? (
        <Card>
          <EmptyState
            icon={<CloudCog />}
            title="No projects yet"
            description="Add a project to read its metrics: Opsvorn needs a service account with Monitoring Viewer (and Compute Viewer for the VM list)."
            action={
              isAdmin ? (
                <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                  Add project
                </Button>
              ) : (
                <ButtonLink to="/data-sources/cloud/gcp/setup">Set up guide</ButtonLink>
              )
            }
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <AccountTable
            provider="gcp"
            accounts={list}
            records={(a) => stats.get(a.id)?.lastRecords ?? null}
            describe={describeProject}
            onEdit={(a) => setEditing(a)}
          />
        </Card>
      )}
      <ProjectDrawer open={editing !== null} account={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />
    </div>
  );
}

export interface ProjectDraft {
  name?: string;
  config?: Partial<GcpAccountConfig>;
}

/** Adds or edits a polled project; `draft` prefills a new one (from the setup wizard). */
export function ProjectDrawer(props: { open: boolean; account: CloudAccount | null; draft?: ProjectDraft; onClose: () => void; onSaved?: (a: CloudAccount) => void }) {
  return props.open ? <ProjectForm {...props} /> : null;
}

interface KeyInfo {
  email: string | null;
  project: string | null;
  error: string | null;
}

function readKey(text: string): KeyInfo | null {
  const t = text.trim();
  if (!t) return null;
  try {
    const k = JSON.parse(t) as Record<string, unknown>;
    if (k.type !== 'service_account') return { email: null, project: null, error: 'This is not a service account key (its "type" is not "service_account").' };
    if (typeof k.client_email !== 'string' || typeof k.private_key !== 'string') return { email: null, project: null, error: 'The key has no client_email or private_key.' };
    return { email: k.client_email, project: typeof k.project_id === 'string' ? k.project_id : null, error: null };
  } catch {
    return { email: null, project: null, error: 'Paste the whole JSON key file.' };
  }
}

interface GcpTestDetails {
  projectId: string;
  principal: string;
  types: number;
  byPrefix: Record<string, number>;
  instances: number | null;
  warnings: string[];
  estimate: CloudCostEstimate;
}

function ProjectForm({ account, draft, onClose, onSaved }: { account: CloudAccount | null; draft?: ProjectDraft; onClose: () => void; onSaved?: (a: CloudAccount) => void }) {
  const initial: GcpAccountConfig = account ? gcpConfigOf(account) : { ...GCP_DEFAULT_CONFIG, ...draft?.config };
  const [name, setName] = useState(account?.name ?? draft?.name ?? '');
  const [projectId, setProjectId] = useState(initial.projectId ?? '');
  const [auth, setAuth] = useState<GcpAuthMode>(initial.auth);
  const hosted = useHosted();
  const [keyJson, setKeyJson] = useState('');
  const [impersonate, setImpersonate] = useState(initial.impersonate ?? '');
  const [prefixes, setPrefixes] = useState(initial.metricPrefixes.filter((p) => KNOWN.has(p)));
  const [extra, setExtra] = useState(initial.metricPrefixes.filter((p) => !KNOWN.has(p)));
  const [intervalSeconds, setIntervalSeconds] = useState(initial.intervalSeconds);
  const [instances, setInstances] = useState(initial.collectInstances);
  const [tags, setTags] = useState<Record<string, string>>(account?.tags ?? {});
  const file = useRef<HTMLInputElement>(null);
  const storedKey = account?.secretFields.includes('serviceAccountKey') ?? false;
  const editor = useAccountEditor('gcp', account, (a) => {
    onSaved?.(a);
    onClose();
  });

  const key = useMemo(() => readKey(keyJson), [keyJson]);
  const project = projectId.trim().toLowerCase();
  const wrong = {
    projectId:
      project && !GCP_PROJECT_RE.test(project)
        ? 'A project ID has 6 to 30 lowercase letters, digits and hyphens (not the project name or number)'
        : null,
    key: key?.error ?? null,
    impersonate: impersonate.trim() && !GCP_SA_EMAIL_RE.test(impersonate.trim().toLowerCase()) ? 'A service account email, like opsvorn-reader@my-project.iam.gserviceaccount.com' : null,
    extra: extra.find((p) => !GCP_PREFIX_RE.test(p)) ? 'Prefixes look like compute.googleapis.com or custom.googleapis.com' : null,
    prefixes: prefixes.length + extra.length === 0 ? 'Choose at least one service' : null,
  };
  const missing = {
    name: name.trim() ? null : 'Name this project',
    projectId: !project && auth === 'metadata' ? 'Enter the project ID to use Opsvorn’s own identity' : null,
    key: auth === 'service_account_key' && !storedKey && !key ? 'Paste or load the key' : null,
  };
  const { error, check } = useFieldErrors<keyof typeof wrong | keyof typeof missing>(wrong, missing);

  const config = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {
      ...account?.config,
      auth,
      metricPrefixes: [...prefixes, ...extra],
      intervalSeconds,
      collectInstances: instances,
    };
    if (project) c.projectId = project;
    else delete c.projectId;
    if (impersonate.trim()) c.impersonate = impersonate.trim().toLowerCase();
    else delete c.impersonate;
    return c;
  };
  // A new key replaces the stored one; switching to Opsvorn's own identity removes it.
  const secrets = (): Record<string, string | null> | undefined =>
    auth === 'service_account_key' ? (keyJson.trim() ? { serviceAccountKey: keyJson.trim() } : undefined) : storedKey ? { serviceAccountKey: null } : undefined;

  const loadFile = (f: File | undefined) => {
    if (!f) return;
    void f.text().then((text) => {
      setKeyJson(text);
      const info = readKey(text);
      if (info?.project && !name.trim()) setName(info.project);
    });
  };

  const details = editor.check?.details as GcpTestDetails | undefined;
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={account ? `Edit ${account.name}` : 'Add a Google Cloud project'}
      description="Metrics from Cloud Monitoring and the Compute Engine VM list, read with a service account."
      footer={
        <DrawerFooter
          noun="project"
          isNew={!account}
          testing={editor.test.isPending}
          saving={editor.save.isPending}
          onCancel={onClose}
          onTest={check(() => editor.test.mutate({ id: account?.id, provider: 'gcp', name: name.trim(), config: config(), secrets: secrets(), tags }))}
          onSave={check(() =>
            editor.save.mutate(
              account
                ? { update: { name: name.trim(), externalId: null, config: config(), tags, ...(secrets() && { secrets: secrets() }) } }
                : { create: { provider: 'gcp', name: name.trim(), config: config(), secrets: secrets(), tags } },
            ),
          )}
        />
      }
    >
      <div className="flex flex-col gap-5">
        <FormGrid cols={2}>
          <Field label="Name" required error={error('name')}>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Production" maxLength={200} />
          </Field>
          <Field label="Project ID" error={error('projectId')} hint={!project ? (key?.project ? `Empty: ${key.project}, the key’s project` : 'Empty: the key’s project') : undefined}>
            <Input mono value={projectId} onChange={(e) => setProjectId(e.target.value)} placeholder={key?.project ?? 'my-project-123'} spellCheck={false} />
          </Field>
        </FormGrid>

        <FormSection title="Credentials" description="A service account with Monitoring Viewer, and Compute Viewer for the VM list.">
          <div className="flex flex-col gap-3.5">
            {(!hosted || auth !== 'service_account_key') && (
              <Field label="Sign in with">
                <Select
                  value={auth}
                  onChange={(e) => setAuth(e.target.value as GcpAuthMode)}
                  options={[
                    { value: 'service_account_key', label: 'A service account key (JSON)' },
                    { value: 'metadata', label: 'Opsvorn’s own service account (Opsvorn runs on Google Cloud)' },
                  ]}
                />
              </Field>
            )}
            {auth === 'service_account_key' && (
              <Field
                label="Service account key"
                error={error('key')}
                hint={key?.email ? `${key.email}${key.project ? ` · project ${key.project}` : ''}` : storedKey ? 'A key is stored. Paste a new one only to replace it.' : 'The JSON file of gcloud iam service-accounts keys create.'}
                aside={
                  <>
                    <input ref={file} type="file" accept=".json,application/json" className="hidden" onChange={(e) => loadFile(e.target.files?.[0])} />
                    <Button size="xs" variant="ghost" icon={<FileUp />} onClick={() => file.current?.click()}>
                      Load file
                    </Button>
                  </>
                }
              >
                <Textarea mono rows={5} value={keyJson} onChange={(e) => setKeyJson(e.target.value)} placeholder={storedKey ? '•••••• stored' : '{ "type": "service_account", "project_id": … }'} spellCheck={false} />
              </Field>
            )}
            <Field
              label="Impersonate"
              error={error('impersonate')}
              hint={
                auth === 'metadata'
                  ? 'Optional: a service account for Opsvorn’s own account to act as, e.g. one per project. Opsvorn’s account needs Service Account Token Creator on it.'
                  : 'Optional: a service account for the key’s account to act as. The key’s account needs Service Account Token Creator on it.'
              }
            >
              <Input mono value={impersonate} onChange={(e) => setImpersonate(e.target.value)} placeholder="opsvorn-reader@my-project.iam.gserviceaccount.com" spellCheck={false} />
            </Field>
          </div>
        </FormSection>

        <FormSection title="Metrics" description="Each metric type is one Cloud Monitoring read per poll, billed per time series returned beyond the free million a month.">
          <div className="flex flex-col gap-3.5">
            <Field label="Services" error={error('prefixes')}>
              <CheckboxGrid options={GCP_METRIC_SERVICES.map((s) => ({ value: s.prefix, label: s.label, hint: s.prefix }))} value={prefixes} onChange={setPrefixes} />
            </Field>
            <Field label="Other metric prefixes" error={error('extra')} hint="Custom and agent metrics: custom.googleapis.com, workload.googleapis.com, agent.googleapis.com…">
              <TagInput value={extra} onChange={(v) => setExtra(v.map((p) => p.trim().toLowerCase().replace(/\/+$/, '')))} placeholder="custom.googleapis.com" max={30} />
            </Field>
            <FormGrid cols={2}>
              <Field label="Poll every">
                <Select
                  value={String(intervalSeconds)}
                  onChange={(e) => setIntervalSeconds(Number(e.target.value))}
                  options={[...new Set([...GCP_INTERVAL_CHOICES, intervalSeconds])].sort((a, b) => a - b).map((s) => ({ value: String(s), label: formatInterval(s) }))}
                />
              </Field>
              <Field label="Compute Engine VMs">
                <Toggle checked={instances} onChange={setInstances} label="List VMs in Infrastructure" description="One free call per poll." />
              </Field>
            </FormGrid>
          </div>
        </FormSection>

        <FormSection title="Tags" description="Added to every metric and VM of this project.">
          <KeyValueEditor value={tags} onChange={setTags} keyPlaceholder="env" valuePlaceholder="production" addLabel="Add tag" />
        </FormSection>

        {editor.check && (
          <TestOutcome check={editor.check}>
            {details && (
              <div className="flex flex-col gap-3">
                <DescriptionList
                  items={[
                    ['Project', <span className="font-mono">{details.projectId}</span>],
                    ['Signed in as', <span className="font-mono break-all">{details.principal}</span>],
                    ['Metric types', `${formatNumber(details.types)} in ${pluralize(Object.keys(details.byPrefix).length, 'service')}`],
                    details.instances !== null && ['Compute Engine VMs', formatNumber(details.instances)],
                  ]}
                />
                {Object.keys(details.byPrefix).length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(details.byPrefix)
                      .sort((a, b) => b[1] - a[1])
                      .map(([p, n]) => (
                        <span key={p} className="rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-0.5 text-[11px] text-zinc-300">
                          {gcpServiceLabel(p)} <span className="tabular text-zinc-500">{n}</span>
                        </span>
                      ))}
                  </div>
                )}
                {details.warnings.map((w) => (
                  <Callout key={w} tone="warn">
                    {w}
                  </Callout>
                ))}
                <CostEstimate
                  estimate={details.estimate}
                  quotaLabel="Read quota used"
                  billableLabel="Series a month"
                  note="Estimated with one time series per metric type; types with many resources or labels return more. The Cloud page shows the measured count after a few polls."
                />
              </div>
            )}
          </TestOutcome>
        )}
      </div>
    </Drawer>
  );
}
