// Azure subscriptions Opsvorn polls for Azure Monitor platform metrics and virtual machines.
import type { CloudAccount } from '@shared/cloud';
import {
  AZURE_DEFAULT_CONFIG,
  AZURE_GUID_RE,
  AZURE_INTERVAL_CHOICES,
  AZURE_RESOURCE_TYPE_RE,
  AZURE_RESOURCE_TYPES,
  azureResourceLabel,
  type AzureAccountConfig,
  type AzureAuthMode,
  type AzureOverview,
} from '@shared/azure';
import type { CloudCostEstimate } from '@shared/gcp';
import { CloudLightning, Plus } from 'lucide-react';
import { useState } from 'react';
import { DescriptionList, EmptyState, ErrorState, LoadingState } from '../../../../components/data';
import { Field, FormGrid, FormSection, Input, KeyValueEditor, NumberInput, Select, TagInput, Toggle } from '../../../../components/form';
import { Drawer } from '../../../../components/overlay';
import { Button, ButtonLink, Card } from '../../../../components/ui';
import { useCan, useHosted } from '../../../../lib/auth';
import { formatInterval, formatNumber, pluralize } from '../../../../lib/format';
import { useCloudAccounts } from '../api';
import { AccountTable, CheckboxGrid, CostEstimate, DrawerFooter, TestOutcome, useAccountEditor, useFieldErrors, useProviderOverview } from '../gcp/parts';

const KNOWN = new Set(AZURE_RESOURCE_TYPES.map((t) => t.type));
const TENANT_RE = /^([0-9a-fA-F-]{36}|[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,})$/;

export function azureConfigOf(a: CloudAccount): AzureAccountConfig {
  return { ...AZURE_DEFAULT_CONFIG, ...(a.config as Partial<AzureAccountConfig>) } as AzureAccountConfig;
}

export function describeSubscription(a: CloudAccount): string {
  const c = azureConfigOf(a);
  const scope = c.resourceGroups.length ? ` in ${pluralize(c.resourceGroups.length, 'group')}` : '';
  return `${a.externalId ?? c.subscriptionId} · ${pluralize(c.resourceTypes.length, 'resource type')}${scope} every ${formatInterval(c.intervalSeconds)}${c.collectVirtualMachines ? ' · VMs' : ''}`;
}

export function AzureSubscriptions() {
  const isAdmin = useCan('admin');
  const accounts = useCloudAccounts('azure');
  const overview = useProviderOverview<AzureOverview>('azure');
  const [editing, setEditing] = useState<CloudAccount | 'new' | null>(null);
  const list = accounts.data ?? [];
  const stats = new Map((overview.data?.accounts ?? []).map((s) => [s.accountId, s]));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-xs leading-relaxed text-zinc-500">
          Opsvorn reads Azure Monitor platform metrics and the virtual machines of these subscriptions. Logs, Activity Log changes, Event Grid events and alerts are pushed by Azure
          instead (see Set up).
        </p>
        {isAdmin && (
          <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
            Add subscription
          </Button>
        )}
      </div>
      {accounts.isLoading ? (
        <LoadingState label="Loading subscriptions…" />
      ) : accounts.error ? (
        <ErrorState error={accounts.error} onRetry={() => void accounts.refetch()} />
      ) : !list.length ? (
        <Card>
          <EmptyState
            icon={<CloudLightning />}
            title="No subscriptions yet"
            description="Add a subscription to read its metrics: Opsvorn needs a service principal or a managed identity with Monitoring Reader on it."
            action={
              isAdmin ? (
                <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                  Add subscription
                </Button>
              ) : (
                <ButtonLink to="/data-sources/cloud/azure/setup">Set up guide</ButtonLink>
              )
            }
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <AccountTable
            provider="azure"
            accounts={list}
            records={(a) => stats.get(a.id)?.lastRecords ?? null}
            describe={describeSubscription}
            onEdit={(a) => setEditing(a)}
          />
        </Card>
      )}
      <SubscriptionDrawer open={editing !== null} account={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />
    </div>
  );
}

export interface SubscriptionDraft {
  name?: string;
  config?: Partial<AzureAccountConfig>;
}

/** Adds or edits a polled subscription; `draft` prefills a new one (from the setup wizard). */
export function SubscriptionDrawer(props: { open: boolean; account: CloudAccount | null; draft?: SubscriptionDraft; onClose: () => void; onSaved?: (a: CloudAccount) => void }) {
  return props.open ? <SubscriptionForm {...props} /> : null;
}

interface AzureTestDetails {
  subscription: string | null;
  resources: number;
  total: number;
  byType: Record<string, number>;
  estimate: CloudCostEstimate;
}

const AUTH_HINTS: Record<AzureAuthMode, string> = {
  client_secret: 'A service principal (app registration) with Monitoring Reader on the subscription.',
  managed_identity: 'Opsvorn runs on Azure (VM, App Service, Container Apps) with a managed identity that has Monitoring Reader.',
  workload_identity: 'Opsvorn runs on AKS with workload identity: the pod’s federated token is exchanged for the app’s.',
};

function SubscriptionForm({ account, draft, onClose, onSaved }: { account: CloudAccount | null; draft?: SubscriptionDraft; onClose: () => void; onSaved?: (a: CloudAccount) => void }) {
  const hosted = useHosted();
  const initial: AzureAccountConfig = account ? azureConfigOf(account) : ({ ...AZURE_DEFAULT_CONFIG, subscriptionId: '', ...draft?.config } as AzureAccountConfig);
  const [name, setName] = useState(account?.name ?? draft?.name ?? '');
  const [subscriptionId, setSubscriptionId] = useState(initial.subscriptionId ?? '');
  const [auth, setAuth] = useState<AzureAuthMode>(initial.auth);
  const [tenantId, setTenantId] = useState(initial.tenantId ?? '');
  const [clientId, setClientId] = useState(initial.clientId ?? '');
  const [secret, setSecret] = useState('');
  const [types, setTypes] = useState(initial.resourceTypes.filter((t) => KNOWN.has(t)));
  const [extra, setExtra] = useState(initial.resourceTypes.filter((t) => !KNOWN.has(t)));
  const [groups, setGroups] = useState(initial.resourceGroups);
  const [resourceTags, setResourceTags] = useState<Record<string, string>>(initial.resourceTags);
  const [intervalSeconds, setIntervalSeconds] = useState(initial.intervalSeconds);
  const [backfill, setBackfill] = useState<number | null>(initial.backfillMinutes);
  const [vms, setVms] = useState(initial.collectVirtualMachines);
  const [tags, setTags] = useState<Record<string, string>>(account?.tags ?? {});
  const storedSecret = account?.secretFields.includes('clientSecret') ?? false;
  const editor = useAccountEditor('azure', account, (a) => {
    onSaved?.(a);
    onClose();
  });

  const sub = subscriptionId.trim().toLowerCase();
  const tenant = tenantId.trim().toLowerCase();
  const client = clientId.trim().toLowerCase();
  const withSecret = auth === 'client_secret';
  const wrong = {
    subscriptionId: sub && !AZURE_GUID_RE.test(sub) ? 'A subscription ID is a GUID like 00000000-0000-0000-0000-000000000000' : null,
    tenantId: tenant && !TENANT_RE.test(tenant) ? 'The directory GUID, or a domain like contoso.onmicrosoft.com' : null,
    clientId: client && !AZURE_GUID_RE.test(client) ? 'The application (client) ID, a GUID' : null,
    types: types.length + extra.length === 0 ? 'Choose at least one resource type' : null,
    extra: extra.find((t) => !AZURE_RESOURCE_TYPE_RE.test(t)) ? 'Resource types look like microsoft.network/frontdoors' : null,
    backfill: backfill === null || backfill < 0 || backfill > 360 ? 'From 0 to 360 minutes' : null,
    resourceTags: Object.keys(resourceTags).length > 20 ? 'At most 20 tags' : null,
  };
  const missing = {
    name: name.trim() ? null : 'Name this subscription',
    subscriptionId: sub ? null : 'Enter the subscription ID',
    tenantId: withSecret && !tenant ? 'Enter the directory the service principal belongs to' : null,
    clientId: withSecret && !client ? 'Enter the ID of the service principal' : null,
    secret: withSecret && !storedSecret && !secret.trim() ? 'Paste the secret value' : null,
  };
  const { error, check } = useFieldErrors<keyof typeof wrong | keyof typeof missing>(wrong, missing);

  const config = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {
      ...account?.config,
      subscriptionId: sub,
      auth,
      resourceTypes: [...types, ...extra],
      resourceGroups: groups,
      resourceTags,
      intervalSeconds,
      backfillMinutes: backfill ?? AZURE_DEFAULT_CONFIG.backfillMinutes,
      collectVirtualMachines: vms,
    };
    if (tenant && auth !== 'managed_identity') c.tenantId = tenant;
    else delete c.tenantId;
    if (client) c.clientId = client;
    else delete c.clientId;
    return c;
  };
  // A new secret replaces the stored one; signing in without a secret removes it.
  const secrets = (): Record<string, string | null> | undefined =>
    withSecret ? (secret.trim() ? { clientSecret: secret.trim() } : undefined) : storedSecret ? { clientSecret: null } : undefined;

  const details = editor.check?.details as AzureTestDetails | undefined;
  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={account ? `Edit ${account.name}` : 'Add an Azure subscription'}
      description="Platform metrics from Azure Monitor and the virtual machine list, read with Monitoring Reader."
      footer={
        <DrawerFooter
          noun="subscription"
          isNew={!account}
          testing={editor.test.isPending}
          saving={editor.save.isPending}
          onCancel={onClose}
          onTest={check(() => editor.test.mutate({ id: account?.id, provider: 'azure', name: name.trim(), config: config(), secrets: secrets(), tags }))}
          onSave={check(() =>
            editor.save.mutate(
              account
                ? { update: { name: name.trim(), externalId: null, config: config(), tags, ...(secrets() && { secrets: secrets() }) } }
                : { create: { provider: 'azure', name: name.trim(), config: config(), secrets: secrets(), tags } },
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
          <Field label="Subscription ID" required error={error('subscriptionId')}>
            <Input mono value={subscriptionId} onChange={(e) => setSubscriptionId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" spellCheck={false} />
          </Field>
        </FormGrid>

        <FormSection title="Credentials" description={AUTH_HINTS[auth]}>
          <div className="flex flex-col gap-3.5">
            {(!hosted || auth !== 'client_secret') && (
              <Field label="Sign in with">
                <Select
                  value={auth}
                  onChange={(e) => setAuth(e.target.value as AzureAuthMode)}
                  options={[
                    { value: 'client_secret', label: 'A service principal and its client secret' },
                    { value: 'managed_identity', label: 'Opsvorn’s managed identity (Opsvorn runs on Azure)' },
                    { value: 'workload_identity', label: 'Workload identity (Opsvorn runs on AKS)' },
                  ]}
                />
              </Field>
            )}
            {auth !== 'managed_identity' && (
              <Field label="Directory (tenant) ID" required={withSecret} error={error('tenantId')} hint={!withSecret ? 'Empty: AZURE_TENANT_ID of the pod' : undefined}>
                <Input mono value={tenantId} onChange={(e) => setTenantId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" spellCheck={false} />
              </Field>
            )}
            <Field
              label={auth === 'managed_identity' ? 'Client ID of the identity' : 'Application (client) ID'}
              required={withSecret}
              error={error('clientId')}
              hint={auth === 'managed_identity' ? 'Only for a user-assigned identity. Empty: the system-assigned one.' : auth === 'workload_identity' ? 'Empty: AZURE_CLIENT_ID of the pod' : undefined}
            >
              <Input mono value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" spellCheck={false} />
            </Field>
            {withSecret && (
              <Field
                label="Client secret"
                required={!storedSecret}
                error={error('secret')}
                hint={storedSecret ? 'A secret is stored. Paste a new one only to replace it.' : 'The secret’s value (az ad sp create-for-rbac prints it as "password"), not its ID.'}
              >
                <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={storedSecret ? '•••••• stored' : ''} autoComplete="new-password" spellCheck={false} />
              </Field>
            )}
          </div>
        </FormSection>

        <FormSection title="Resources" description="Each resource type and region is one metrics batch call per 50 resources and 20 metrics, every poll.">
          <div className="flex flex-col gap-3.5">
            <Field label="Resource types" error={error('types')}>
              <CheckboxGrid options={AZURE_RESOURCE_TYPES.map((t) => ({ value: t.type, label: t.label, hint: t.type }))} value={types} onChange={setTypes} />
            </Field>
            <Field label="Other resource types" error={error('extra')} hint="Any ARM type with platform metrics, like microsoft.network/frontdoors.">
              <TagInput value={extra} onChange={(v) => setExtra(v.map((t) => t.trim().toLowerCase()))} placeholder="microsoft.network/frontdoors" max={30} />
            </Field>
            <FormGrid cols={2}>
              <Field label="Resource groups" hint="Empty: every group.">
                <TagInput value={groups} onChange={(v) => setGroups([...new Set(v.map((g) => g.trim().toLowerCase()).filter(Boolean))])} placeholder="my-apps" max={100} />
              </Field>
              <Field label="Only resources tagged" error={error('resourceTags')} hint="All of these; an empty value matches any.">
                <KeyValueEditor value={resourceTags} onChange={setResourceTags} keyPlaceholder="opsvorn" valuePlaceholder="true" addLabel="Add tag" />
              </Field>
            </FormGrid>
          </div>
        </FormSection>

        <FormSection title="Polling">
          <div className="flex flex-col gap-3.5">
            <FormGrid cols={2}>
              <Field label="Poll every">
                <Select
                  value={String(intervalSeconds)}
                  onChange={(e) => setIntervalSeconds(Number(e.target.value))}
                  options={[...new Set([...AZURE_INTERVAL_CHOICES, intervalSeconds])].sort((a, b) => a - b).map((s) => ({ value: String(s), label: formatInterval(s) }))}
                />
              </Field>
              <Field label="Catch up" error={error('backfill')} hint="How far back the first poll reads, and how far a poll catches up after a gap.">
                <NumberInput value={backfill} onChange={setBackfill} min={0} max={360} step={5} suffix="min" />
              </Field>
            </FormGrid>
            <Field label="Virtual machines">
              <Toggle checked={vms} onChange={setVms} label="List in Infrastructure" description="A few ARM reads per poll, not billed." />
            </Field>
          </div>
        </FormSection>

        <FormSection title="Tags" description="Added to every metric and VM of this subscription.">
          <KeyValueEditor value={tags} onChange={setTags} keyPlaceholder="env" valuePlaceholder="production" addLabel="Add tag" />
        </FormSection>

        {editor.check && (
          <TestOutcome check={editor.check}>
            {details && (
              <div className="flex flex-col gap-3">
                <DescriptionList
                  items={[
                    details.subscription !== null && ['Subscription', details.subscription],
                    ['Resources to poll', `${formatNumber(details.resources)} of ${formatNumber(details.total)} in the subscription`],
                  ]}
                />
                {Object.keys(details.byType).length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(details.byType)
                      .sort((a, b) => b[1] - a[1])
                      .map(([t, n]) => (
                        <span key={t} className="rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-0.5 text-[11px] text-zinc-300">
                          {azureResourceLabel(t)} <span className="tabular text-zinc-500">{n}</span>
                        </span>
                      ))}
                  </div>
                )}
                <CostEstimate
                  estimate={details.estimate}
                  quotaLabel="ARM read budget"
                  billableLabel="Billable calls a month"
                  note="Estimated with 30 metrics per resource type; the first poll reads the real metric definitions. The first million metric calls a month are free."
                />
              </div>
            )}
          </TestOutcome>
        )}
      </div>
    </Drawer>
  );
}
