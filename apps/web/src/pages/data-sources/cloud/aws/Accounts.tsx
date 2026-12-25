import { AWS_ACCOUNT_ID_RE, awsTrustPolicy, parseArn, type AwsPollSummary } from '@shared/aws';
import type { CloudAccount, CloudAccountCheck, CloudAccountInput } from '@shared/cloud';
import { CirclePause, CirclePlay, EllipsisVertical, FlaskConical, KeyRound, Pencil, Plus, RefreshCw, Rocket, ShieldCheck, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, RelativeTime, Table, TD, TH, THead, TR } from '../../../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle } from '../../../../components/form';
import { Drawer, Menu, Modal } from '../../../../components/overlay';
import { Badge, Button, ButtonLink, Card, IconButton } from '../../../../components/ui';
import { errorMessage } from '../../../../lib/api';
import { useCan, useHosted } from '../../../../lib/auth';
import { confirmDialog } from '../../../../lib/confirm';
import { formatNumber, pluralize } from '../../../../lib/format';
import { useAction } from '../../../../lib/hooks';
import { toast } from '../../../../lib/toast';
import { cloudApi, useCloudAccounts } from '../api';
import { useAwsActivity, useAwsRoleSetup, useAwsSetup } from './api';
import { cloudAwsAccountId } from './Overview';
import {
  AccountStatusBadge,
  AWS_BASE,
  Callout,
  formatUsd,
  NAMESPACE_OPTIONS,
  newExternalId,
  REGION_OPTIONS,
  RegionBadges,
  ROLE_ARN_RE,
  TestResult,
  withCustomOptions,
} from './parts';

const INVALIDATE = [['cloud-accounts'], ['aws']];

/** AWS accounts Opsvorn polls (or that only push data): status, last poll, tests and settings. */
export default function Accounts() {
  const accounts = useCloudAccounts('aws');
  const activity = useAwsActivity(30_000);
  const admin = useCan('admin');
  const [editing, setEditing] = useState<CloudAccount | 'new' | null>(null);
  const [roleFor, setRoleFor] = useState<CloudAccount | null>(null);
  const polls = activity.data?.polls ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">Accounts</h3>
          <p className="mt-0.5 max-w-2xl text-xs leading-relaxed text-zinc-500">
            Opsvorn assumes a read-only role in each account to poll the CloudWatch namespaces no metric stream covers, record running EC2 instances as hosts and
            load resource tags. Accounts that only push data can be registered too, so their data is attributed by name.
          </p>
        </div>
        {admin && (
          <div className="flex shrink-0 gap-2">
            <ButtonLink to={`${AWS_BASE}/setup`} size="sm" icon={<Rocket />}>
              Guided setup
            </ButtonLink>
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              Add account
            </Button>
          </div>
        )}
      </div>

      {accounts.error && !accounts.data ? (
        <ErrorState error={accounts.error} onRetry={() => void accounts.refetch()} />
      ) : !accounts.data ? (
        <LoadingState />
      ) : !accounts.data.length ? (
        <Card>
          <EmptyState
            icon={<KeyRound />}
            title="No AWS account yet"
            description="Run the guided setup to deploy the stack and connect its polling role, or add a role you already have."
            action={
              admin ? (
                <div className="flex flex-wrap justify-center gap-2">
                  <ButtonLink to={`${AWS_BASE}/setup`} size="sm" variant="primary" icon={<Rocket />}>
                    Guided setup
                  </ButtonLink>
                  <Button size="sm" icon={<Plus />} onClick={() => setEditing('new')}>
                    Add account
                  </Button>
                </div>
              ) : undefined
            }
          />
        </Card>
      ) : (
        accounts.data.map((a) => (
          <AccountCard key={a.id} account={a} poll={polls.find((p) => p.cloudAccountId === a.id) ?? null} awsAccountId={cloudAwsAccountId(a, polls)} onEdit={() => setEditing(a)} onRoleSetup={() => setRoleFor(a)} />
        ))
      )}

      {editing && <AccountForm account={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {roleFor && <RoleSetupModal account={roleFor} onClose={() => setRoleFor(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------- one account

type Mode = 'role' | 'keys' | 'server' | 'push';

function accountMode(a: CloudAccount): Mode {
  if (a.config.polling === false) return 'push';
  if (typeof a.config.roleArn === 'string' && a.config.roleArn) return 'role';
  if (a.secretFields.includes('accessKeyId')) return 'keys';
  return 'server';
}

const MODE_LABEL: Record<Mode, string> = { role: 'IAM role', keys: 'Access key', server: 'Server credentials', push: 'Push only' };

const configStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function AccountCard({
  account,
  poll,
  awsAccountId,
  onEdit,
  onRoleSetup,
}: {
  account: CloudAccount;
  poll: AwsPollSummary | null;
  awsAccountId: string | null;
  onEdit: () => void;
  onRoleSetup: () => void;
}) {
  const admin = useCan('admin');
  const responder = useCan('responder');
  const mode = accountMode(account);
  const [test, setTest] = useState<CloudAccountCheck | null>(null);
  const runTest = useAction(() => cloudApi.testAccount({ id: account.id }), { onSuccess: setTest });
  const pollNow = useAction(() => cloudApi.pollNow(account.id), {
    invalidate: INVALIDATE,
    onSuccess: ({ result }) => (result.ok ? toast.success(result.message) : toast.error(result.message)),
  });
  const toggle = useAction(() => cloudApi.updateAccount(account.id, { enabled: !account.enabled }), {
    invalidate: INVALIDATE,
    success: account.enabled ? `Paused ${account.name}` : `Resumed ${account.name}`,
  });
  const remove = useAction(() => cloudApi.deleteAccount(account.id), { invalidate: INVALIDATE, success: `Removed ${account.name}` });
  const regions = configStrings(account.config.regions);
  const namespaces = configStrings(account.config.namespaces);
  const roleArn = typeof account.config.roleArn === 'string' ? account.config.roleArn : null;
  const profile = typeof account.config.profile === 'string' ? account.config.profile : null;
  const polling = mode !== 'push';

  const onDelete = async () => {
    const ok = await confirmDialog({
      title: `Remove ${account.name}?`,
      message: 'Opsvorn stops polling this account. Data already collected is kept, and nothing changes in AWS: delete the CloudFormation stack to stop streams and alarms.',
      confirmLabel: 'Remove account',
      danger: true,
    });
    if (ok) remove.mutate();
  };

  const menu = [
    admin && { label: 'Edit settings', icon: <Pencil />, onClick: onEdit },
    admin && mode === 'role' && { label: 'Role and trust policy', icon: <ShieldCheck />, onClick: onRoleSetup },
    admin && { label: account.enabled ? 'Pause polling' : 'Resume polling', icon: account.enabled ? <CirclePause /> : <CirclePlay />, onClick: () => toggle.mutate(), disabled: !polling },
    admin && 'divider',
    admin && { label: 'Remove', icon: <Trash2 />, danger: true, onClick: () => void onDelete() },
  ].filter(Boolean) as Parameters<typeof Menu>[0]['items'];

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-col gap-3 px-4 pt-4 pb-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="truncate text-sm font-semibold text-zinc-50">{account.name}</h4>
            {polling ? <AccountStatusBadge status={account.enabled ? account.status : 'disabled'} /> : <Badge tone="slate">Push only</Badge>}
            {polling && <Badge tone="neutral">{MODE_LABEL[mode]}</Badge>}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
            {awsAccountId ? <span className="font-mono text-zinc-400">{awsAccountId}</span> : <span>Account id known after the first poll</span>}
            {poll?.arn && (
              <span className="truncate font-mono" title={poll.arn}>
                {poll.arn}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {polling && admin && (
            <Button size="sm" variant="ghost" icon={<FlaskConical />} loading={runTest.isPending} onClick={() => runTest.mutate()}>
              Test
            </Button>
          )}
          {polling && responder && (
            <Button size="sm" icon={<RefreshCw />} loading={pollNow.isPending} disabled={!account.enabled} onClick={() => pollNow.mutate()}>
              Poll now
            </Button>
          )}
          {menu.length > 0 && <Menu items={menu} trigger={({ toggle: t }) => <IconButton label="More actions" onClick={t}><EllipsisVertical /></IconButton>} />}
        </div>
      </div>

      <div className="grid gap-x-6 gap-y-3 border-t border-zinc-800/70 px-4 py-3 text-xs sm:grid-cols-2 xl:grid-cols-4">
        <Fact label="Credentials">
          {mode === 'role' && roleArn ? (
            <span className="block truncate font-mono text-zinc-300" title={roleArn}>
              {roleArn}
            </span>
          ) : mode === 'keys' ? (
            'Access key stored in Opsvorn'
          ) : mode === 'server' ? (
            profile ? `Server profile “${profile}”` : 'The Opsvorn server’s own'
          ) : (
            'None: data is pushed by the stack'
          )}
        </Fact>
        <Fact label="Regions">
          <RegionBadges regions={regions} max={3} />
        </Fact>
        <Fact label={polling ? 'Last poll' : 'Last data'}>
          {polling ? (
            <span className="text-zinc-300">
              <RelativeTime value={account.lastPolledAt} fallback="Not yet" />
              {account.enabled && account.nextPollAt && (
                <span className="text-zinc-500">
                  {' '}
                  · next <RelativeTime value={account.nextPollAt} />
                </span>
              )}
            </span>
          ) : (
            <RelativeTime value={account.lastDataAt} fallback="Nothing yet" className="text-zinc-300" />
          )}
        </Fact>
        <Fact label="Collects">
          {polling ? (
            <span className="text-zinc-300">
              {[
                account.config.pollMetrics !== false && (namespaces.length ? pluralize(namespaces.length, 'namespace') : 'every active namespace'),
                account.config.collectResources !== false && 'EC2 hosts and tags',
              ]
                .filter(Boolean)
                .join(' · ') || 'Nothing (metrics and resources are off)'}
            </span>
          ) : (
            <span className="text-zinc-300">Metric streams, logs, events and alarms it sends</span>
          )}
        </Fact>
      </div>

      {account.lastError && account.enabled && polling && (
        <div className="px-4 pb-3">
          <Callout tone="error">{account.lastError}</Callout>
        </div>
      )}
      {test && (
        <div className="px-4 pb-3">
          <TestResult result={test} />
        </div>
      )}
      {poll && polling && <PollSummary poll={poll} />}
    </Card>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 text-[11px] text-zinc-500">{label}</div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function PollSummary({ poll }: { poll: AwsPollSummary }) {
  return (
    <div className="border-t border-zinc-800/70">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-2">
        <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
          Last poll · <RelativeTime value={poll.at} /> · {poll.periodSeconds / 60}-minute periods
        </div>
        <div className="text-[11px] text-zinc-500" title="CloudWatch GetMetricData list price for the metrics polled now">
          GetMetricData ≈ <span className="text-zinc-300">{formatUsd(poll.monthlyCostUsd)}</span> per month
        </div>
      </div>
      <Table>
        <THead>
          <TH>Region</TH>
          <TH className="text-right">Metrics polled</TH>
          <TH>Namespaces</TH>
          <TH className="text-right">EC2 hosts</TH>
          <TH className="text-right">Tagged resources</TH>
          <TH>Notes</TH>
        </THead>
        <tbody>
          {poll.regions.map((r) => (
            <TR key={r.region}>
              <TD className="font-mono text-xs text-zinc-300">{r.region}</TD>
              <TD className="tabular text-right">{formatNumber(r.metrics)}</TD>
              <TD className="max-w-72">
                <span className="line-clamp-2 text-xs text-zinc-400" title={r.namespaces.map((n) => `${n.namespace}: ${n.metrics}`).join('\n')}>
                  {r.namespaces.length ? r.namespaces.map((n) => n.namespace.replace(/^AWS\//, '')).join(', ') : '—'}
                </span>
              </TD>
              <TD className="tabular text-right">{r.instances === null ? <span className="text-zinc-600">—</span> : formatNumber(r.instances)}</TD>
              <TD className="tabular text-right">{r.resources === null ? <span className="text-zinc-600">—</span> : formatNumber(r.resources)}</TD>
              <TD className="max-w-96 text-xs">
                <div className="flex flex-col gap-0.5">
                  {r.streamed.length > 0 && <span className="text-zinc-500">Streamed, not polled: {r.streamed.map((n) => n.replace(/^AWS\//, '')).join(', ')}</span>}
                  {r.truncated > 0 && <span className="text-amber-300">{pluralize(r.truncated, 'metric')} over the limit were skipped</span>}
                  {r.errors.map((e, i) => (
                    <span key={i} className="break-words text-rose-300">
                      {e}
                    </span>
                  ))}
                  {!r.streamed.length && !r.truncated && !r.errors.length && <span className="text-zinc-600">—</span>}
                </div>
              </TD>
            </TR>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

// ---------------------------------------------------------------- role setup

function PrincipalMissing() {
  return (
    <Callout tone="warn">
      {useHosted()
        ? 'Opsvorn’s AWS identity isn’t available in this workspace yet, so the trust policy below has a placeholder. Ask support for it, or connect the account with an access key.'
        : 'OPSVORN_AWS_PRINCIPAL_ARN is not set on the Opsvorn server, so the trust policy below has a placeholder principal. Set it to the IAM role or user the server runs as and restart the server.'}
    </Callout>
  );
}

function RoleSetupModal({ account, onClose }: { account: CloudAccount; onClose: () => void }) {
  const setup = useAwsRoleSetup(account.id);
  const roleArn = typeof account.config.roleArn === 'string' ? account.config.roleArn : '';
  const roleName = roleArn.split('/').pop() || 'opsvorn-polling';
  return (
    <Modal open onClose={onClose} size="xl" icon={<ShieldCheck />} title="Role and trust policy" description={`What the role of ${account.name} must allow so Opsvorn can poll it.`}>
      {setup.error ? (
        <ErrorState error={setup.error} onRetry={() => void setup.refetch()} />
      ) : !setup.data ? (
        <LoadingState />
      ) : (
        <div className="flex flex-col gap-4">
          {!setup.data.principalArn && (
            <PrincipalMissing />
          )}
          <FormGrid>
            <Field label="Opsvorn principal">
              <CopyField value={setup.data.principalArn ?? 'not configured'} />
            </Field>
            <Field label="External ID" hint="The role’s trust policy must require exactly this value.">
              <CopyField value={setup.data.externalId} />
            </Field>
          </FormGrid>
          <div className="grid gap-4 lg:grid-cols-2">
            <CodeBlock label="Trust policy" code={setup.data.trustPolicy} />
            <CodeBlock label="Permissions policy (read-only)" code={setup.data.permissionsPolicy} />
          </div>
          <CodeBlock
            label="Update an existing role with the AWS CLI (save the policies as trust.json and permissions.json)"
            code={[
              `aws iam update-assume-role-policy --role-name ${roleName} --policy-document file://trust.json`,
              `aws iam put-role-policy --role-name ${roleName} --policy-name opsvorn-read-only --policy-document file://permissions.json`,
            ].join('\n')}
          />
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- add / edit

interface FormState {
  name: string;
  mode: Mode;
  roleArn: string;
  roleExternalId: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  profile: string;
  awsAccountId: string;
  regions: string[];
  pollMetrics: boolean;
  collectResources: boolean;
  allNamespaces: boolean;
  namespaces: string[];
  excludeNamespaces: string[];
  periodSeconds: 60 | 300;
  maxMetrics: number | null;
  tagFilters: string[];
  metricFilters: string;
  endpointUrl: string;
}

const DEFAULT_NAMESPACES = ['AWS/EC2', 'AWS/EBS', 'AWS/ApplicationELB', 'AWS/RDS', 'AWS/Lambda', 'AWS/SQS', 'AWS/DynamoDB'];
const EXTERNAL_ID_RE = /^[\w+=,.@:/-]{2,1224}$/;
const TAG_FILTER_RE = /^[^:\s][^:]*(:.*)?$/;

function initialForm(a: CloudAccount | null): FormState {
  const c = a?.config ?? {};
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const namespaces = a ? configStrings(c.namespaces) : DEFAULT_NAMESPACES;
  const mode = a ? accountMode(a) : 'role';
  return {
    name: a?.name ?? '',
    mode,
    roleArn: str(c.roleArn),
    roleExternalId: a ? str(c.roleExternalId) : newExternalId(),
    accessKeyId: '',
    secretAccessKey: '',
    sessionToken: '',
    profile: str(c.profile),
    awsAccountId: a && mode !== 'role' ? (a.externalId ?? '') : '',
    regions: a ? configStrings(c.regions) : ['us-east-1'],
    pollMetrics: c.pollMetrics !== false,
    collectResources: c.collectResources !== false,
    allNamespaces: Boolean(a) && !namespaces.length,
    namespaces,
    excludeNamespaces: configStrings(c.excludeNamespaces),
    periodSeconds: c.periodSeconds === 60 ? 60 : 300,
    maxMetrics: typeof c.maxMetrics === 'number' ? c.maxMetrics : 5000,
    tagFilters: configStrings(c.tagFilters),
    metricFilters: c.metricFilters && typeof c.metricFilters === 'object' && Object.keys(c.metricFilters).length ? JSON.stringify(c.metricFilters, null, 2) : '',
    endpointUrl: str(c.endpointUrl),
  };
}

type Errors = Partial<Record<keyof FormState, string>>;

/** `fixedId`: the external id Opsvorn assigned to a hosted organization, used by all of its roles. */
function validate(f: FormState, account: CloudAccount | null, fixedId: string | null): Errors {
  const e: Errors = {};
  if (!f.name.trim()) e.name = 'Give the account a name';
  if (!f.regions.length) e.regions = 'Choose at least one region';
  if (f.mode === 'role') {
    if (!ROLE_ARN_RE.test(f.roleArn.trim())) e.roleArn = 'Paste the role ARN, e.g. arn:aws:iam::123456789012:role/opsvorn-polling';
    if (!fixedId && (f.roleExternalId.trim() ? !EXTERNAL_ID_RE.test(f.roleExternalId.trim()) : !account)) e.roleExternalId = 'Use 2 or more letters, digits and + = , . @ : / - _';
  }
  if (f.mode === 'keys' && (!account || !account.secretFields.includes('accessKeyId') || f.accessKeyId || f.secretAccessKey)) {
    if (!/^\w{4,128}$/.test(f.accessKeyId.trim())) e.accessKeyId = 'Enter the access key id';
    if (!f.secretAccessKey.trim()) e.secretAccessKey = 'Enter the secret access key';
  }
  if (f.mode === 'push' ? !AWS_ACCOUNT_ID_RE.test(f.awsAccountId.trim()) : f.mode !== 'role' && f.awsAccountId.trim() && !AWS_ACCOUNT_ID_RE.test(f.awsAccountId.trim())) {
    e.awsAccountId = 'An AWS account id has 12 digits';
  }
  if (f.mode !== 'push') {
    if (f.pollMetrics && !f.allNamespaces && !f.namespaces.length) e.namespaces = 'Choose namespaces, or poll every active namespace';
    if (f.maxMetrics === null || f.maxMetrics < 1 || f.maxMetrics > 100_000) e.maxMetrics = 'Between 1 and 100,000';
    const bad = f.tagFilters.find((t) => !TAG_FILTER_RE.test(t));
    if (bad) e.tagFilters = `“${bad}” must look like key:value`;
    if (f.metricFilters.trim()) {
      try {
        const v: unknown = JSON.parse(f.metricFilters);
        if (!v || typeof v !== 'object' || Array.isArray(v)) e.metricFilters = 'Must be a JSON object keyed by namespace';
      } catch {
        e.metricFilters = 'Not valid JSON';
      }
    }
    if (f.endpointUrl.trim() && !/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(f.endpointUrl.trim())) e.endpointUrl = 'An http(s) URL without a query';
    if (f.profile.trim() && !/^[\w.@+-]{1,128}$/.test(f.profile.trim())) e.profile = 'Not a profile name';
  }
  return e;
}

function toInput(f: FormState, account: CloudAccount | null, fixedId: string | null): CloudAccountInput {
  const push = f.mode === 'push';
  const config: Record<string, unknown> = {
    ...(account?.config ?? {}),
    regions: f.regions,
    polling: !push,
    pollMetrics: f.pollMetrics,
    collectResources: f.collectResources,
    namespaces: f.allNamespaces ? [] : f.namespaces,
    excludeNamespaces: f.excludeNamespaces,
    periodSeconds: f.periodSeconds,
    maxMetrics: f.maxMetrics ?? 5000,
    tagFilters: f.tagFilters,
    metricFilters: f.metricFilters.trim() ? (JSON.parse(f.metricFilters) as unknown) : {},
    roleArn: f.mode === 'role' ? f.roleArn.trim() : undefined,
    roleExternalId: f.mode === 'role' && !fixedId && f.roleExternalId.trim() ? f.roleExternalId.trim() : undefined,
    profile: (f.mode === 'role' || f.mode === 'server') && f.profile.trim() ? f.profile.trim() : undefined,
    endpointUrl: !push && f.endpointUrl.trim() ? f.endpointUrl.trim() : undefined,
  };
  const stored = account?.secretFields ?? [];
  let secrets: Record<string, string | null> | undefined;
  if (f.mode === 'keys') {
    if (f.accessKeyId.trim() || f.secretAccessKey.trim()) {
      secrets = { accessKeyId: f.accessKeyId.trim(), secretAccessKey: f.secretAccessKey.trim(), sessionToken: f.sessionToken.trim() || null };
    }
  } else if (f.mode !== 'role' && stored.length) {
    // Server credentials and push-only accounts keep no keys; a role keeps them as the identity that assumes it.
    secrets = { accessKeyId: null, secretAccessKey: null, sessionToken: null };
  }
  return {
    provider: 'aws',
    name: f.name.trim(),
    externalId: f.mode === 'role' ? (parseArn(f.roleArn.trim())?.account ?? null) : f.awsAccountId.trim() || null,
    config: JSON.parse(JSON.stringify(config)) as Record<string, unknown>,
    ...(secrets && { secrets }),
  };
}

function AccountForm({ account, onClose }: { account: CloudAccount | null; onClose: () => void }) {
  const [f, setF] = useState<FormState>(() => initialForm(account));
  const [touched, setTouched] = useState(false);
  const [test, setTest] = useState<CloudAccountCheck | null>(null);
  const testRef = useRef<HTMLDivElement>(null);
  // The result renders below the fields; bring it into view after a test from the footer.
  useEffect(() => {
    if (test) testRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [test]);
  const hosted = useHosted();
  const setup = useAwsSetup();
  const fixedId = setup.data?.externalId ?? null;
  const roleSetup = useAwsRoleSetup(account && f.mode === 'role' ? account.id : null);
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setF((prev) => ({ ...prev, [k]: v }));
    setTest(null);
  };
  const errors = validate(f, account, fixedId);
  const valid = !Object.keys(errors).length;
  const shown = touched ? errors : {};
  const keysStored = Boolean(account?.secretFields.includes('accessKeyId'));

  const save = useAction(
    async () => {
      const input = toInput(f, account, fixedId);
      if (!account) return cloudApi.createAccount(input);
      const { provider: _provider, ...update } = input;
      return cloudApi.updateAccount(account.id, update);
    },
    { invalidate: INVALIDATE, success: account ? 'Account updated' : 'Account added; the first poll starts in a moment', onSuccess: onClose },
  );
  const runTest = useAction(() => cloudApi.testAccount({ ...toInput(f, account, fixedId), ...(account && { id: account.id }) }), { onSuccess: setTest, silent: true, onError: (err) => setTest({ ok: false, message: errorMessage(err) }) });

  const externalId = fixedId || f.roleExternalId.trim() || roleSetup.data?.externalId || '';
  const trustPolicy = useMemo(() => awsTrustPolicy(setup.data?.principalArn ?? null, externalId || '<EXTERNAL_ID>'), [setup.data?.principalArn, externalId]);

  const submit = () => {
    setTouched(true);
    if (valid) save.mutate();
  };
  const check = () => {
    setTouched(true);
    if (valid) runTest.mutate();
  };

  return (
    <Drawer
      open
      onClose={onClose}
      size="lg"
      title={account ? `Edit ${account.name}` : 'Add an AWS account'}
      description={account ? 'Changes apply from the next poll, which starts right away.' : 'Connect a role you already created, or register an account that only pushes data.'}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-zinc-500">{touched && !valid ? 'Fix the highlighted fields first.' : ''}</span>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            {f.mode !== 'push' && (
              <Button icon={<FlaskConical />} loading={runTest.isPending} onClick={check}>
                Test
              </Button>
            )}
            <Button variant="primary" loading={save.isPending} onClick={submit}>
              {account ? 'Save' : 'Add account'}
            </Button>
          </div>
        </div>
      }
    >
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Name" required error={shown.name}>
          <Input value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="Production" maxLength={100} data-autofocus />
        </Field>

        <Field label="How Opsvorn reaches the account">
          <SegmentedControl
            value={f.mode}
            onChange={(v) => set('mode', v as Mode)}
            options={[
              { value: 'role', label: 'IAM role' },
              { value: 'keys', label: 'Access key' },
              ...(!hosted || f.mode === 'server' ? [{ value: 'server', label: 'Server credentials' }] : []),
              { value: 'push', label: 'Push only' },
            ]}
          />
        </Field>

        {f.mode === 'role' && (
          <>
            <Field label="Role ARN" required error={shown.roleArn} hint="The PollingRoleArn output of the stack, or any role with the read-only policy.">
              <Input mono value={f.roleArn} onChange={(e) => set('roleArn', e.target.value)} placeholder="arn:aws:iam::123456789012:role/opsvorn-polling" spellCheck={false} />
            </Field>
            {fixedId ? (
              <Field label="External ID" hint="Opsvorn assigned it to your organization. The role’s trust policy must require exactly this value.">
                <CopyField value={fixedId} />
              </Field>
            ) : (
            <Field
              label="External ID"
              required={!account}
              error={shown.roleExternalId}
              hint={account && !f.roleExternalId ? `Empty: Opsvorn uses the one it derived for this account (${roleSetup.data?.externalId ?? '…'}).` : 'Must match the sts:ExternalId condition of the role’s trust policy.'}
              aside={
                <button type="button" className="cursor-pointer text-[11px] text-zinc-500 hover:text-zinc-200" onClick={() => set('roleExternalId', newExternalId())}>
                  Generate
                </button>
              }
            >
              <Input mono value={f.roleExternalId} onChange={(e) => set('roleExternalId', e.target.value)} placeholder={roleSetup.data?.externalId ?? 'opsvorn-…'} spellCheck={false} />
            </Field>
            )}
            <details className="group rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-xs text-zinc-400">
              <summary className="cursor-pointer select-none text-zinc-300">Trust policy the role needs</summary>
              <div className="mt-2 flex flex-col gap-2">
                {!setup.data?.principalArn && <PrincipalMissing />}
                <CodeBlock code={trustPolicy} />
              </div>
            </details>
          </>
        )}

        {f.mode === 'keys' && (
          <>
            <Callout tone="warn">Long-lived access keys are harder to rotate than a role. Prefer a role.</Callout>
            <FormGrid>
              <Field label="Access key ID" required={!keysStored} error={shown.accessKeyId}>
                <Input mono value={f.accessKeyId} onChange={(e) => set('accessKeyId', e.target.value)} placeholder={keysStored ? 'Stored: leave empty to keep' : 'AKIA…'} spellCheck={false} autoComplete="off" />
              </Field>
              <Field label="Secret access key" required={!keysStored} error={shown.secretAccessKey}>
                <Input mono type="password" value={f.secretAccessKey} onChange={(e) => set('secretAccessKey', e.target.value)} placeholder={keysStored ? '••••••••' : ''} autoComplete="new-password" />
              </Field>
            </FormGrid>
            <Field label="Session token" hint="Only for temporary credentials.">
              <Input mono type="password" value={f.sessionToken} onChange={(e) => set('sessionToken', e.target.value)} autoComplete="off" />
            </Field>
          </>
        )}

        {f.mode === 'server' && (
          <Callout>
            Opsvorn calls AWS as the server itself: the instance or task role, environment variables or the shared credentials file. Use this when Opsvorn runs inside
            the account it monitors.
          </Callout>
        )}

        {f.mode === 'push' && (
          <Callout>
            Nothing is polled. Registering the account names its data on the AWS pages; metric streams, logs, events and alarms keep flowing from the stack either
            way.
          </Callout>
        )}

        {f.mode !== 'role' && (
          <Field label="AWS account ID" required={f.mode === 'push'} error={shown.awsAccountId} hint={f.mode === 'push' ? undefined : 'Optional: learned from the first poll otherwise.'}>
            <Input mono value={f.awsAccountId} onChange={(e) => set('awsAccountId', e.target.value.replace(/[\s-]/g, ''))} placeholder="123456789012" inputMode="numeric" maxLength={14} />
          </Field>
        )}

        <Field label="Regions" required error={shown.regions} hint={f.mode === 'push' ? 'Where the stack is deployed.' : 'Each region is polled separately.'}>
          <MultiSelect options={withCustomOptions(REGION_OPTIONS, f.regions)} value={f.regions} onChange={(v) => set('regions', v)} placeholder="Choose regions" />
        </Field>

        {f.mode !== 'push' && (
          <>
            <div className="grid gap-3 rounded-lg border border-zinc-800 p-3">
              <Toggle
                checked={f.pollMetrics}
                onChange={(v) => set('pollMetrics', v)}
                label="Poll CloudWatch metrics"
                description="For namespaces no metric stream delivers; streamed namespaces are skipped automatically."
              />
              <Toggle
                checked={f.collectResources}
                onChange={(v) => set('collectResources', v)}
                label="EC2 hosts and resource tags"
                description="Running instances appear in Infrastructure, and every metric gets its resource’s tags."
              />
            </div>

            {f.pollMetrics && (
              <>
                <Field
                  label="Namespaces"
                  error={shown.namespaces}
                  aside={<Toggle size="sm" checked={f.allNamespaces} onChange={(v) => set('allNamespaces', v)} label="Every active namespace" />}
                  hint={f.allNamespaces ? 'Polls each namespace with metrics active in the last 3 hours.' : undefined}
                >
                  {!f.allNamespaces && (
                    <MultiSelect options={withCustomOptions(NAMESPACE_OPTIONS, f.namespaces)} value={f.namespaces} onChange={(v) => set('namespaces', v)} placeholder="Choose namespaces" />
                  )}
                </Field>
                <FormGrid>
                  <Field label="Period" hint="One minute costs five times as much.">
                    <Select
                      value={String(f.periodSeconds)}
                      onChange={(e) => set('periodSeconds', e.target.value === '60' ? 60 : 300)}
                      options={[
                        { value: '300', label: 'Every 5 minutes' },
                        { value: '60', label: 'Every minute' },
                      ]}
                    />
                  </Field>
                  <Field label="Most metrics per region" error={shown.maxMetrics} hint="Bounds the GetMetricData bill.">
                    <NumberInput value={f.maxMetrics} onChange={(v) => set('maxMetrics', v)} min={1} max={100_000} step={500} />
                  </Field>
                </FormGrid>
              </>
            )}

            <details className="rounded-lg border border-zinc-800 px-3 py-2">
              <summary className="cursor-pointer text-xs text-zinc-300 select-none">Advanced</summary>
              <div className="mt-3 flex flex-col gap-4">
                <Field label="Resource tag filters" error={shown.tagFilters} hint="key:value; a resource must match one value per key. * globs in values.">
                  <TagInput value={f.tagFilters} onChange={(v) => set('tagFilters', v)} placeholder="env:prod" max={50} />
                </Field>
                {f.pollMetrics && (
                  <>
                    <Field label="Skip namespaces">
                      <MultiSelect options={withCustomOptions(NAMESPACE_OPTIONS, f.excludeNamespaces)} value={f.excludeNamespaces} onChange={(v) => set('excludeNamespaces', v)} placeholder="None" />
                    </Field>
                    <Field label="Metric filters" error={shown.metricFilters} hint={'JSON: metric names to poll or skip per namespace, e.g. {"AWS/EC2": {"exclude": ["*Credit*"]}}'}>
                      <Textarea mono rows={3} value={f.metricFilters} onChange={(e) => set('metricFilters', e.target.value)} placeholder='{"AWS/EC2": {"exclude": ["*Credit*"]}}' spellCheck={false} />
                    </Field>
                  </>
                )}
                {!hosted && (f.mode === 'role' || f.mode === 'server') && (
                  <Field label="Credentials profile" error={shown.profile} hint="A profile in the Opsvorn server’s shared credentials file.">
                    <Input mono value={f.profile} onChange={(e) => set('profile', e.target.value)} placeholder="default" />
                  </Field>
                )}
                {!hosted && (
                  <Field label="Endpoint URL" error={shown.endpointUrl} hint="Sends every API call to this endpoint (VPC endpoints, LocalStack).">
                    <Input mono value={f.endpointUrl} onChange={(e) => set('endpointUrl', e.target.value)} placeholder="https://…" />
                  </Field>
                )}
              </div>
            </details>
          </>
        )}

        {test && (
          <div ref={testRef} className="scroll-mb-4">
            <TestResult result={test} />
          </div>
        )}
        <button type="submit" hidden />
      </form>
    </Drawer>
  );
}
