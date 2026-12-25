import {
  AWS_ACCOUNT_ID_RE,
  AWS_MAX_STACK_LOG_GROUPS,
  AWS_MAX_STACK_NAMESPACES,
  AWS_NAMESPACES,
  AWS_STACK_NAME_RE,
  awsCliCommands,
  awsCloudFormationCommands,
  awsTerraformConfig,
  awsTrustPolicy,
  estimateAwsCost,
  parseArn,
  shellQuote,
  type AwsActivityResponse,
  type AwsMetricStreamFormat,
  type AwsSetupInfo,
  type AwsSetupOptions,
} from '@shared/aws';
import type { CloudAccount, CloudAccountCheck, CloudAccountInput } from '@shared/cloud';
import type { SourceSummary } from '@shared/intake';
import { clsx } from 'clsx';
import {
  ArrowRight,
  BellRing,
  CalendarClock,
  ChartLine,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  Download,
  FileCode,
  Globe,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Server,
  ShieldCheck,
  SquareTerminal,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CodeBlock, CopyButton, CopyField, ErrorState, LoadingState, Tabs } from '../../../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../../../components/form';
import { Badge, Button, ButtonLink, buttonClass, Card, Spinner } from '../../../../components/ui';
import { api, errorMessage } from '../../../../lib/api';
import { useCan, useHosted } from '../../../../lib/auth';
import { confirmDialog } from '../../../../lib/confirm';
import { formatCompact, pluralize, relativeTime } from '../../../../lib/format';
import { useAction, useService, useServices } from '../../../../lib/hooks';
import type { IntegrationKey, ServiceDetail } from '../../../../lib/types';
import { intakeApi, useTelemetrySources } from '../../api';
import { cloudApi, useCloudAccounts } from '../api';
import { useAwsActivity, useAwsSetup } from './api';
import {
  AccountStatusBadge,
  AWS_BASE,
  Callout,
  formatUsd,
  iamPrincipal,
  NAMESPACE_OPTIONS,
  newExternalId,
  PRINCIPAL_ARN_RE,
  REGION_OPTIONS,
  RegionBadges,
  ROLE_ARN_RE,
  Step,
  TestResult,
  withCustomOptions,
} from './parts';

// ---------------------------------------------------------------- draft (kept in this browser, without the ingest key)

type MetricsMode = 'stream' | 'poll' | 'off';
type DeployTab = 'cloudformation' | 'terraform' | 'cli';
type AlarmSeverity = '' | 'critical' | 'high' | 'warning' | 'info';
type InsufficientData = 'ignore' | 'trigger' | 'resolve';

interface Draft {
  v: number;
  metrics: MetricsMode;
  metricStreamFormat: AwsMetricStreamFormat;
  namespaceFilter: 'all' | 'include' | 'exclude';
  namespaces: string[];
  percentiles: boolean;
  logs: boolean;
  allLogGroups: boolean;
  /** One log group per line (names can be longer than tag inputs allow). */
  logGroups: string;
  logFilterPattern: string;
  alarms: boolean;
  events: boolean;
  cloudTrailWrites: boolean;
  /** EC2 instances as hosts and resource tags, through the read-only role. */
  resources: boolean;
  regions: string[];
  stackName: string;
  opsvornUrl: string;
  /** The ingest key created here (its token is only held in memory). */
  createdKey: { id: string; prefix: string; name: string } | null;
  serviceId: string;
  integrationKeyId: string;
  severity: AlarmSeverity;
  insufficientData: InsufficientData;
  principalArn: string;
  externalId: string;
  roleArn: string;
  /** Sends the connected account's AWS calls to this endpoint (VPC endpoints, LocalStack). */
  endpointUrl: string;
  accountName: string;
  pushAccountId: string;
  /** The cloud account connected in step 6. */
  accountId: string | null;
  metricsEstimate: number;
  logsGbEstimate: number;
  tab: DeployTab;
}

const DRAFT_KEY = 'opsvorn.aws.setup';
const DRAFT_VERSION = 1;

function defaultDraft(setup: AwsSetupInfo): Draft {
  return {
    v: DRAFT_VERSION,
    metrics: 'stream',
    metricStreamFormat: 'opentelemetry1.0',
    namespaceFilter: 'all',
    namespaces: [],
    percentiles: false,
    logs: true,
    allLogGroups: false,
    logGroups: '',
    logFilterPattern: '',
    alarms: true,
    events: true,
    cloudTrailWrites: false,
    resources: true,
    regions: ['us-east-1'],
    stackName: 'opsvorn',
    opsvornUrl: setup.baseUrl,
    createdKey: null,
    serviceId: '',
    integrationKeyId: '',
    severity: '',
    insufficientData: 'ignore',
    principalArn: setup.principalArn ?? '',
    externalId: setup.externalId ?? newExternalId(),
    roleArn: '',
    endpointUrl: '',
    accountName: '',
    pushAccountId: '',
    accountId: null,
    metricsEstimate: 1000,
    logsGbEstimate: 10,
    tab: 'cloudformation',
  };
}

/** What Opsvorn decides for a hosted organization, whatever an earlier draft says: roles with other values can't be used. */
const assigned = (setup: AwsSetupInfo): Partial<Draft> => (setup.externalId ? { externalId: setup.externalId, principalArn: setup.principalArn ?? '', endpointUrl: '' } : {});

function useDraft(setup: AwsSetupInfo) {
  const [draft, setDraft] = useState<Draft>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null') as Partial<Draft> | null;
      if (saved && saved.v === DRAFT_VERSION) return { ...defaultDraft(setup), ...saved, ...assigned(setup) };
    } catch {
      /* a draft that does not parse starts over */
    }
    return defaultDraft(setup);
  });
  useEffect(() => {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {
      /* storage full or disabled */
    }
  }, [draft]);
  const patch = useCallback((p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p })), []);
  const reset = useCallback(() => setDraft(defaultDraft(setup)), [setup]);
  return { draft, patch, reset };
}

type Patch = (p: Partial<Draft>) => void;

// ---------------------------------------------------------------- validation

const LOG_GROUP_RE = /^[\w#./-]{1,512}$/;
const NAMESPACE_RE = /^(?!:)[\w.\-/#: ]{1,255}$/;
const EXTERNAL_ID_RE = /^[\w+=,.@:/-]{2,1224}$/;
const ENDPOINT_URL_RE = /^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/;

const PLACEHOLDER = {
  url: 'https://<OPSVORN_URL>',
  key: '<YOUR_INGEST_KEY>',
  alarm: '<ALARM_WEBHOOK_URL>',
  principal: '<OPSVORN_PRINCIPAL_ARN>',
};

function parseLogGroups(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

interface CollectErrors {
  what?: string;
  regions?: string;
  stack?: string;
  namespaces?: string;
  logGroups?: string;
  filter?: string;
}

const COLLECT_ERROR_LABELS: Record<keyof CollectErrors, string> = {
  what: 'what to collect',
  regions: 'the regions',
  stack: 'the stack name',
  namespaces: 'the namespaces',
  logGroups: 'the log groups',
  filter: 'the log filter pattern',
};

function collectErrors(d: Draft, logGroups: string[]): CollectErrors {
  const e: CollectErrors = {};
  if (d.metrics === 'off' && !d.logs && !d.alarms && !d.events && !d.resources) e.what = 'Choose at least one thing to collect.';
  if (!d.regions.length) e.regions = 'Choose at least one region.';
  if (!AWS_STACK_NAME_RE.test(d.stackName)) e.stack = 'Start with a letter; letters, digits and hyphens, at most 24 characters.';
  if (d.metrics !== 'off' && d.namespaceFilter !== 'all') {
    if (!d.namespaces.length) e.namespaces = 'Choose at least one namespace, or collect every namespace.';
    else if (d.metrics === 'stream' && d.namespaces.length > AWS_MAX_STACK_NAMESPACES) {
      e.namespaces = `A metric stream filter takes at most ${AWS_MAX_STACK_NAMESPACES} namespaces.`;
    }
  }
  if (d.logs && !d.allLogGroups) {
    const bad = logGroups.find((g) => !LOG_GROUP_RE.test(g));
    if (!logGroups.length) e.logGroups = 'Add at least one log group, or subscribe every log group.';
    else if (bad) e.logGroups = `“${bad}” is not a log group name.`;
    else if (logGroups.length > AWS_MAX_STACK_LOG_GROUPS) {
      e.logGroups = `The stack subscribes at most ${AWS_MAX_STACK_LOG_GROUPS} log groups. Subscribe every log group (with a filter pattern) instead.`;
    }
  }
  if (d.logs && d.logFilterPattern.length > 1024) e.filter = 'At most 1,024 characters.';
  return e;
}

/** AWS delivers over the internet, to https only. */
function checkOpsvornUrl(url: string): { error: string | null; warning: string | null } {
  if (!url) return { error: 'Enter the address AWS sends data to.', warning: null };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { error: 'Not a valid URL.', warning: null };
  }
  if (u.protocol !== 'https:') return { error: 'Data Firehose, EventBridge and SNS only deliver to https:// addresses.', warning: null };
  if (u.search || u.hash) return { error: 'Use the base address, without a query string.', warning: null };
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const local =
    host === 'localhost' ||
    host === '::1' ||
    /\.(localhost|local|internal)$/.test(host) ||
    /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  return { error: null, warning: local ? `AWS cannot reach ${host} from the internet. Use Opsvorn's public address.` : null };
}

/** Integration URLs are built from the server's base URL; use the address typed in step 2 instead. */
function rebaseUrl(url: string, from: string, to: string): string {
  return to && from && to !== from && url.startsWith(from) ? to + url.slice(from.length) : url;
}

function withAlarmOptions(url: string, severity: AlarmSeverity, insufficient: InsufficientData): string {
  try {
    const u = new URL(url);
    if (severity) u.searchParams.set('severity', severity);
    if (insufficient !== 'ignore') u.searchParams.set('insufficient_data', insufficient);
    return u.toString();
  } catch {
    return url;
  }
}

const maskToken = (t: string) => (t.length > 14 ? `${t.slice(0, 12)}${'•'.repeat(10)}` : '•'.repeat(Math.max(4, t.length)));

const TONES = {
  sky: 'bg-sky-500/10 text-sky-300 ring-sky-500/25',
  emerald: 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/25',
  amber: 'bg-amber-500/10 text-amber-300 ring-amber-500/25',
  violet: 'bg-violet-500/10 text-violet-300 ring-violet-500/25',
  orange: 'bg-orange-500/10 text-orange-300 ring-orange-500/25',
};

// ---------------------------------------------------------------- page

/** The AWS setup guide: what to collect, keys, alarm routing, the generated stack, the account and live checks. */
export default function Wizard() {
  const setup = useAwsSetup();
  if (setup.error) return <ErrorState error={setup.error} onRetry={() => void setup.refetch()} />;
  if (!setup.data) return <LoadingState />;
  return <Guide setup={setup.data} />;
}

function Guide({ setup }: { setup: AwsSetupInfo }) {
  const { draft, patch, reset } = useDraft(setup);
  // The ingest key is a secret: memory only, never in the saved draft.
  const [token, setToken] = useState('');
  const admin = useCan('admin');
  const activity = useAwsActivity(10_000);
  const source = useTelemetrySources(10_000).data?.find((s) => s.source === 'aws') ?? null;
  const accounts = useCloudAccounts('aws');
  const service = useService(draft.alarms && draft.serviceId ? draft.serviceId : undefined).data ?? null;

  const opsvornUrl = draft.opsvornUrl.trim().replace(/\/+$/, '');
  const url = checkOpsvornUrl(opsvornUrl);
  const principal = iamPrincipal(draft.principalArn);
  const principalOk = PRINCIPAL_ARN_RE.test(principal);
  const externalIdOk = EXTERNAL_ID_RE.test(draft.externalId);
  const pollingRole = draft.metrics === 'poll' || draft.resources;
  const logGroups = useMemo(() => parseLogGroups(draft.logGroups), [draft.logGroups]);
  const errors = collectErrors(draft, logGroups);
  const integrationKey = service?.integrationKeys.find((k) => k.id === draft.integrationKeyId && k.type === 'cloudwatch') ?? null;
  const alarmUrl = integrationKey?.url ? withAlarmOptions(rebaseUrl(integrationKey.url, setup.baseUrl, opsvornUrl), draft.severity, draft.insufficientData) : null;
  const account = accounts.data?.find((a) => a.id === draft.accountId) ?? null;

  const options: AwsSetupOptions = {
    opsvornUrl: opsvornUrl || PLACEHOLDER.url,
    ingestKey: token || PLACEHOLDER.key,
    regions: draft.regions,
    stackName: draft.stackName,
    pollingRole,
    principalArn: principalOk ? principal : PLACEHOLDER.principal,
    externalId: draft.externalId,
    metricStream: draft.metrics === 'stream',
    metricStreamFormat: draft.metricStreamFormat,
    namespaceFilter: draft.namespaceFilter,
    namespaces: draft.namespaces,
    percentiles: draft.percentiles,
    logs: draft.logs,
    logGroups,
    allLogGroups: draft.allLogGroups,
    logFilterPattern: draft.logFilterPattern.trim(),
    alarms: draft.alarms,
    alarmWebhookUrl: alarmUrl ?? PLACEHOLDER.alarm,
    events: draft.events,
    cloudTrailWrites: draft.cloudTrailWrites,
  };

  const missing: string[] = [];
  for (const key of Object.keys(errors) as (keyof CollectErrors)[]) missing.push(`${COLLECT_ERROR_LABELS[key]} (step 1)`);
  if (url.error) missing.push("Opsvorn's https address (step 2)");
  if (!token) missing.push('an ingest key (step 2)');
  if (draft.alarms && !alarmUrl) missing.push('the alarm URL (step 3)');
  if (pollingRole && !(principalOk && externalIdOk)) missing.push("Opsvorn's principal (step 4)");

  const checks = verificationChecks({ draft, pollingRole, activity: activity.data, source, account });
  const active = checks.filter((c) => c.state !== 'off');
  const allOk = active.length > 0 && active.every((c) => c.state === 'ok');
  const seen = Boolean(source?.lastSeenAt) || Boolean(activity.data?.accounts.length) || Boolean(activity.data?.snsSubscriptions.some((s) => s.status === 'confirmed'));

  const startOver = async () => {
    const ok = await confirmDialog({
      title: 'Start over?',
      message: 'This clears the choices in this guide. Keys, services and accounts it created stay.',
      confirmLabel: 'Start over',
    });
    if (!ok) return;
    reset();
    setToken('');
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold tracking-tight text-zinc-100">Set up AWS</h2>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-zinc-500">
            Choose what to collect and get a CloudFormation stack (or the Terraform module, or AWS CLI commands) for each region, then watch the data arrive. Your
            choices are kept in this browser; the ingest key is not.
          </p>
        </div>
        <Button size="sm" variant="ghost" icon={<RotateCcw />} onClick={() => void startOver()}>
          Start over
        </Button>
      </div>

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <Card className="min-w-0 p-4 sm:p-6">
          <Step n={1} title="Choose what to collect" done={!Object.keys(errors).length}>
            <CollectStep draft={draft} patch={patch} errors={errors} />
          </Step>
          <Step
            n={2}
            title="Opsvorn address and ingest key"
            description="Data Firehose and EventBridge send the ingest key with every delivery to Opsvorn's public address."
            done={!url.error && Boolean(token)}
          >
            <KeyStep draft={draft} patch={patch} admin={admin} token={token} setToken={setToken} url={url} />
          </Step>
          <Step
            n={3}
            title="Route alarms to on-call"
            description="CloudWatch alarms notify an SNS topic; the stack subscribes the topic to a service's CloudWatch integration."
            done={draft.alarms ? Boolean(alarmUrl) : undefined}
            aside={!draft.alarms ? <Badge tone="slate">Skipped</Badge> : undefined}
          >
            <AlarmStep draft={draft} patch={patch} admin={admin} service={service} integrationKey={integrationKey} alarmUrl={alarmUrl} />
          </Step>
          <Step
            n={4}
            title="Read-only role"
            description="Opsvorn assumes this role to poll CloudWatch, list EC2 instances and load tags. Its trust policy names Opsvorn's principal and requires the external ID."
            done={pollingRole ? principalOk && externalIdOk : undefined}
            aside={!pollingRole ? <Badge tone="slate">Skipped</Badge> : undefined}
          >
            <RoleStep setup={setup} draft={draft} patch={patch} pollingRole={pollingRole} principal={principal} principalOk={principalOk} />
          </Step>
          <Step
            n={5}
            title="Deploy"
            description="Run it with credentials for the AWS account you are connecting. Everything is created per region; deploying again updates it."
            done={seen}
          >
            <DeployStep setup={setup} draft={draft} patch={patch} options={options} missing={missing} pollingRole={pollingRole} token={token} />
          </Step>
          <Step
            n={6}
            title={pollingRole ? 'Connect the account' : 'Name the account'}
            done={pollingRole ? account?.status === 'ok' : Boolean(account)}
            aside={!pollingRole ? <Badge tone="slate">Optional</Badge> : undefined}
          >
            <ConnectStep setup={setup} draft={draft} patch={patch} admin={admin} pollingRole={pollingRole} account={account} />
          </Step>
          <Step n={7} title="Check that data arrives" done={allOk} last>
            <VerifyStep checks={checks} allOk={allOk} firehoseError={activity.data?.firehose.lastError ?? null} />
          </Step>
        </Card>
        <Summary draft={draft} patch={patch} logGroups={logGroups} pollingRole={pollingRole} serviceName={service?.name ?? null} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 1. what to collect

function CollectStep({ draft, patch, errors }: { draft: Draft; patch: Patch; errors: CollectErrors }) {
  const stream = draft.metrics === 'stream';
  return (
    <div className="flex flex-col gap-2.5">
      {errors.what && <Callout tone="error">{errors.what}</Callout>}
      <CollectOption
        icon={<ChartLine />}
        tone={TONES.sky}
        title="Metrics"
        description="CloudWatch metrics of every AWS service you use, tagged with their resources' tags."
        checked={draft.metrics !== 'off'}
        onChange={(on) => patch({ metrics: on ? 'stream' : 'off' })}
      >
        <Choice
          label="How metrics reach Opsvorn"
          value={draft.metrics === 'poll' ? 'poll' : 'stream'}
          onChange={(metrics) => patch({ metrics })}
          options={[
            {
              value: 'stream',
              title: 'Metric Streams',
              badge: <Badge tone="accent">Recommended</Badge>,
              description: 'CloudWatch pushes every update through Data Firehose within 2–3 minutes. Cheapest for most accounts.',
            },
            {
              value: 'poll',
              title: 'Polling',
              description: 'Opsvorn reads metrics with GetMetricData every 5 minutes through the read-only role. Nothing to stream, but later and pricier at scale.',
            },
          ]}
        />
        {stream && (
          <FormGrid cols={2}>
            <Field label="Format" hint="OpenTelemetry 1.0 is about 40% smaller; JSON is easier to read in the failed-delivery bucket.">
              <SegmentedControl
                size="sm"
                value={draft.metricStreamFormat}
                onChange={(metricStreamFormat) => patch({ metricStreamFormat })}
                options={[
                  { value: 'opentelemetry1.0', label: 'OpenTelemetry 1.0' },
                  { value: 'json', label: 'JSON' },
                ]}
              />
            </Field>
            <Toggle
              className="sm:pt-5"
              checked={draft.percentiles}
              onChange={(percentiles) => patch({ percentiles })}
              label="Latency percentiles"
              description="Also stream p50, p90, p95 and p99 of Lambda, load balancer, API Gateway and DynamoDB latency."
            />
          </FormGrid>
        )}
        <Field
          label="Namespaces"
          error={errors.namespaces}
          hint={
            stream
              ? `A stream filter takes up to ${AWS_MAX_STACK_NAMESPACES} namespaces.`
              : 'Polling reads the namespaces that had metrics in the last 3 hours, at most 5,000 metrics per region.'
          }
        >
          <div className="flex flex-col gap-2">
            <SegmentedControl
              size="sm"
              className="self-start"
              value={draft.namespaceFilter}
              onChange={(namespaceFilter) => patch({ namespaceFilter })}
              options={[
                { value: 'all', label: 'All namespaces' },
                { value: 'include', label: 'Only these' },
                { value: 'exclude', label: 'All except' },
              ]}
            />
            {draft.namespaceFilter !== 'all' && (
              <div className="flex flex-col gap-2 sm:flex-row">
                <MultiSelect
                  className="min-w-0 flex-1"
                  options={withCustomOptions(NAMESPACE_OPTIONS, draft.namespaces)}
                  value={draft.namespaces}
                  onChange={(namespaces) => patch({ namespaces })}
                  placeholder={draft.namespaceFilter === 'include' ? 'Namespaces to collect…' : 'Namespaces to leave out…'}
                />
                <CustomNamespace onAdd={(ns) => patch({ namespaces: [...new Set([...draft.namespaces, ns])] })} />
              </div>
            )}
          </div>
        </Field>
      </CollectOption>

      <CollectOption
        icon={<ScrollText />}
        tone={TONES.emerald}
        title="Logs"
        description="CloudWatch Logs through subscription filters. Lambda REPORT lines become enhanced metrics; VPC flow logs and CloudTrail are parsed."
        checked={draft.logs}
        onChange={(logs) => patch({ logs })}
      >
        <SegmentedControl
          size="sm"
          className="self-start"
          value={draft.allLogGroups ? 'all' : 'some'}
          onChange={(v) => patch({ allLogGroups: v === 'all' })}
          options={[
            { value: 'some', label: 'These log groups' },
            { value: 'all', label: 'Every log group' },
          ]}
        />
        {draft.allLogGroups ? (
          <Callout tone="warn">
            An account-level subscription forwards every log group in the region, including new ones. Add a filter pattern to keep the Firehose bill in check.
          </Callout>
        ) : (
          <Field label="Log groups" hint={`One per line, at most ${AWS_MAX_STACK_LOG_GROUPS}. Lambda functions log to /aws/lambda/<function>.`} error={errors.logGroups}>
            <Textarea
              mono
              rows={4}
              spellCheck={false}
              value={draft.logGroups}
              onChange={(e) => patch({ logGroups: e.target.value })}
              placeholder={'/aws/lambda/checkout\n/ecs/payments\n/vpc/flow-logs'}
            />
          </Field>
        )}
        <Field label="Filter pattern" hint="Optional CloudWatch Logs filter pattern. Empty forwards every event." error={errors.filter}>
          <Input mono spellCheck={false} value={draft.logFilterPattern} onChange={(e) => patch({ logFilterPattern: e.target.value })} placeholder="e.g. ?ERROR ?WARN ?REPORT" />
        </Field>
      </CollectOption>

      <CollectOption
        icon={<BellRing />}
        tone={TONES.amber}
        title="Alarms → paging"
        description="CloudWatch alarm state changes reach an on-call service: ALARM opens an alert that pages, OK resolves it."
        checked={draft.alarms}
        onChange={(alarms) => patch({ alarms })}
      />

      <CollectOption
        icon={<CalendarClock />}
        tone={TONES.violet}
        title="Change events"
        description="EventBridge forwards ECS and CodeDeploy deployments, EC2 and Auto Scaling changes, AWS Health notices and alarm state changes to the event timeline."
        checked={draft.events}
        onChange={(events) => patch({ events })}
      >
        <Toggle
          checked={draft.cloudTrailWrites}
          onChange={(cloudTrailWrites) => patch({ cloudTrailWrites })}
          label="CloudTrail write calls"
          description="Also forward management write calls (who changed what), without plumbing calls such as AssumeRole or PutMetricData. Needs a trail in the region."
        />
      </CollectOption>

      <CollectOption
        icon={<Server />}
        tone={TONES.orange}
        title="Hosts and tags"
        description="Opsvorn lists running EC2 instances as hosts and loads resource tags through the read-only role, so metrics and logs carry your team, service and env tags."
        checked={draft.resources}
        onChange={(resources) => patch({ resources })}
      />

      <FormGrid cols={2} className="mt-2">
        <Field label="Regions" hint="The stack is deployed in each region; the read-only role in the first one." error={errors.regions}>
          <MultiSelect
            options={withCustomOptions(REGION_OPTIONS, draft.regions)}
            value={draft.regions}
            onChange={(regions) => patch({ regions })}
            placeholder="Choose regions…"
          />
        </Field>
        <Field label="Stack name" hint="Also the prefix of the resources it creates." error={errors.stack}>
          <Input mono spellCheck={false} maxLength={24} value={draft.stackName} onChange={(e) => patch({ stackName: e.target.value.trim() })} />
        </Field>
      </FormGrid>
    </div>
  );
}

function CollectOption({
  icon,
  tone,
  title,
  description,
  checked,
  onChange,
  children,
}: {
  icon: ReactNode;
  tone: string;
  title: ReactNode;
  description: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div className={clsx('rounded-lg border transition-colors', checked ? 'border-zinc-700/80 bg-zinc-900/50' : 'border-zinc-800/80 bg-zinc-950/20')}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className="focus-ring flex w-full cursor-pointer items-start gap-3 rounded-lg p-3.5 text-left"
      >
        <span
          className={clsx(
            'flex size-8 shrink-0 items-center justify-center rounded-lg ring-1 transition-colors ring-inset [&_svg]:size-4',
            checked ? tone : 'bg-zinc-800/40 text-zinc-500 ring-zinc-700/50',
          )}
        >
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className={clsx('block text-[13px] font-medium', checked ? 'text-zinc-100' : 'text-zinc-300')}>{title}</span>
          <span className="mt-0.5 block text-xs leading-relaxed text-zinc-500">{description}</span>
        </span>
        <span
          aria-hidden
          className={clsx(
            'relative mt-1 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors',
            checked ? 'border-accent-500/50 bg-accent-600' : 'border-zinc-700 bg-zinc-800',
          )}
        >
          <span className={clsx('inline-block size-4 rounded-full bg-white shadow transition-transform', checked ? 'translate-x-[18px]' : 'translate-x-0.5')} />
        </span>
      </button>
      {checked && children && <div className="flex flex-col gap-4 border-t border-zinc-800/70 p-3.5 sm:pl-[3.75rem]">{children}</div>}
    </div>
  );
}

function Choice<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; title: string; badge?: ReactNode; description: string }>;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="grid gap-2 sm:grid-cols-2">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.value)}
            className={clsx(
              'focus-ring flex cursor-pointer flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors',
              on ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700',
            )}
          >
            <span className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
              <span className={clsx('flex size-3.5 items-center justify-center rounded-full border', on ? 'border-accent-400' : 'border-zinc-600')}>
                {on && <span className="size-1.5 rounded-full bg-accent-400" />}
              </span>
              {o.title}
              {o.badge}
            </span>
            <span className="text-xs leading-relaxed text-zinc-500">{o.description}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Namespaces outside the built-in list, such as CWAgent or your own. */
function CustomNamespace({ onAdd }: { onAdd: (ns: string) => void }) {
  const [value, setValue] = useState('');
  const ns = value.trim();
  const valid = NAMESPACE_RE.test(ns);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    onAdd(ns);
    setValue('');
  };
  return (
    <form onSubmit={submit} className="flex gap-1.5 sm:w-64">
      <Input
        mono
        className="min-w-0 flex-1"
        aria-label="Custom namespace"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="Custom, e.g. CWAgent"
        aria-invalid={Boolean(ns) && !valid}
      />
      <Button type="submit" icon={<Plus />} disabled={!valid} aria-label="Add namespace" />
    </form>
  );
}

// ---------------------------------------------------------------- 2. address and ingest key

function KeyStep({
  draft,
  patch,
  admin,
  token,
  setToken,
  url,
}: {
  draft: Draft;
  patch: Patch;
  admin: boolean;
  token: string;
  setToken: (t: string) => void;
  url: { error: string | null; warning: string | null };
}) {
  const [paste, setPaste] = useState('');
  const [created, setCreated] = useState(false);
  const create = useAction(() => intakeApi.createIngestKey(`AWS (${draft.stackName || 'opsvorn'})`), {
    invalidate: [['ingest-keys']],
    onSuccess: (r) => {
      setToken(r.token);
      setCreated(true);
      patch({ createdKey: { id: r.key.id, prefix: r.key.prefix, name: r.key.name } });
    },
  });
  const use = (e: FormEvent) => {
    e.preventDefault();
    const t = paste.trim();
    if (!t || /\s/.test(t)) return;
    setToken(t);
    setCreated(false);
    setPaste('');
  };
  return (
    <div className="flex flex-col gap-4">
      <Field label="Opsvorn address" hint="Opsvorn's public https address, as users open it." error={url.error}>
        <Input mono spellCheck={false} value={draft.opsvornUrl} onChange={(e) => patch({ opsvornUrl: e.target.value })} placeholder="https://opsvorn.example.com" />
      </Field>
      {url.warning && <Callout tone="warn">{url.warning}</Callout>}
      <Field label="Ingest key" hint="Kept in this tab only and filled into the commands below.">
        {token ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950/70 py-0.5 pr-0.5 pl-2.5">
              <KeyRound className="size-3.5 shrink-0 text-zinc-500" />
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200">{maskToken(token)}</span>
              <CopyButton text={token} size="xs" />
            </div>
            <Button size="sm" variant="ghost" onClick={() => setToken('')}>
              Change
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2 sm:flex-row">
            {admin && (
              <Button variant="primary" icon={<Plus />} loading={create.isPending} onClick={() => create.mutate()}>
                Create a key
              </Button>
            )}
            <form onSubmit={use} className="flex min-w-0 flex-1 gap-2">
              <Input
                mono
                className="min-w-0 flex-1"
                autoComplete="off"
                spellCheck={false}
                aria-label="Existing ingest key"
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
                placeholder={admin ? 'or paste an existing key (vgi_…)' : 'Paste an ingest key (vgi_…)'}
              />
              <Button type="submit" disabled={!paste.trim()}>
                Use
              </Button>
            </form>
          </div>
        )}
      </Field>
      {token && created && draft.createdKey && (
        <Callout tone="success">
          Created the ingest key “{draft.createdKey.name}”. Opsvorn only keeps its hash, so copy it now if you deploy from another machine.
        </Callout>
      )}
      {token && !created && !token.startsWith('vgi_') && <Callout tone="warn">Opsvorn ingest keys start with vgi_. Check that this is the right key.</Callout>}
      {!token && draft.createdKey && (
        <Callout tone="warn">
          You created <code className="font-mono">{draft.createdKey.prefix}…</code> earlier. Its token was shown once and is not kept in this browser: paste it again, or
          create a new key.
        </Callout>
      )}
      {!token && !admin && <Callout>Only admins create ingest keys. Ask one for a key for AWS, then paste it here.</Callout>}
    </div>
  );
}

// ---------------------------------------------------------------- 3. alarms

const SEVERITY_OPTIONS = [
  { value: '', label: 'From the alarm name (default critical)' },
  { value: 'critical', label: 'Always critical' },
  { value: 'high', label: 'Always high' },
  { value: 'warning', label: 'Always warning' },
  { value: 'info', label: 'Always info' },
];

const INSUFFICIENT_OPTIONS = [
  { value: 'ignore', label: 'Ignore it' },
  { value: 'trigger', label: 'Trigger an alert' },
  { value: 'resolve', label: 'Resolve the alert' },
];

const INTEGRATION_KEY_NAME = 'AWS CloudWatch alarms';

function AlarmStep({
  draft,
  patch,
  admin,
  service,
  integrationKey,
  alarmUrl,
}: {
  draft: Draft;
  patch: Patch;
  admin: boolean;
  service: ServiceDetail | null;
  integrationKey: IntegrationKey | null;
  alarmUrl: string | null;
}) {
  const services = useServices();
  const [name, setName] = useState('');
  const keys = useMemo(() => (service?.integrationKeys ?? []).filter((k) => k.type === 'cloudwatch'), [service]);
  useEffect(() => {
    if (service && service.id === draft.serviceId && keys.length && !keys.some((k) => k.id === draft.integrationKeyId)) patch({ integrationKeyId: keys[0].id });
  }, [service, keys, draft.serviceId, draft.integrationKeyId, patch]);

  const createService = useAction(
    async (serviceName: string) => {
      const created = await api.createService({ name: serviceName });
      const key = await api.createIntegrationKey(created.id, { name: INTEGRATION_KEY_NAME, type: 'cloudwatch' });
      return { service: created, key };
    },
    {
      invalidate: [['services']],
      success: (r) => `Created the service ${r.service.name}`,
      onSuccess: (r) => {
        patch({ serviceId: r.service.id, integrationKeyId: r.key.id });
        setName('');
      },
    },
  );
  const createKey = useAction(() => api.createIntegrationKey(draft.serviceId, { name: INTEGRATION_KEY_NAME, type: 'cloudwatch' }), {
    invalidate: [['service', draft.serviceId]],
    success: 'Added a CloudWatch integration key',
    onSuccess: (k) => patch({ integrationKeyId: k.id }),
  });

  if (!draft.alarms) {
    return (
      <Skipped action={<Button size="sm" onClick={() => patch({ alarms: true })}>Route alarms</Button>}>
        Alarms stay in CloudWatch. Turn this on to page the on-call engineer of a service when an alarm fires.
      </Skipped>
    );
  }
  const submitService = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) createService.mutate(name.trim());
  };
  return (
    <div className="flex flex-col gap-4">
      <FormGrid cols={2}>
        <Field label="Service" hint="Alerts open on this service and follow its escalation policy.">
          <Select
            value={draft.serviceId}
            onChange={(e) => patch({ serviceId: e.target.value, integrationKeyId: '' })}
            placeholder={services.isLoading ? 'Loading…' : 'Choose a service…'}
            options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
          />
        </Field>
        {admin && (
          <Field label="Or create a service">
            <form onSubmit={submitService} className="flex gap-2">
              <Input className="min-w-0 flex-1" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. AWS production" aria-label="New service name" />
              <Button type="submit" icon={<Plus />} disabled={!name.trim()} loading={createService.isPending}>
                Create
              </Button>
            </form>
          </Field>
        )}
      </FormGrid>
      {draft.serviceId && service?.id === draft.serviceId && keys.length === 0 && (
        <Callout tone={admin ? 'info' : 'warn'}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{service.name} has no CloudWatch integration key{admin ? '.' : '. Ask an admin to add one.'}</span>
            {admin && (
              <Button size="xs" icon={<Plus />} loading={createKey.isPending} onClick={() => createKey.mutate()}>
                Add one
              </Button>
            )}
          </div>
        </Callout>
      )}
      {keys.length > 1 && (
        <Field label="Integration key">
          <Select value={draft.integrationKeyId} onChange={(e) => patch({ integrationKeyId: e.target.value })} options={keys.map((k) => ({ value: k.id, label: k.name }))} />
        </Field>
      )}
      <FormGrid cols={2}>
        <Field label="Severity" hint="Names such as “[P2] api-latency” or “db-cpu-warning” set the severity, unless you pick one here.">
          <Select value={draft.severity} onChange={(e) => patch({ severity: e.target.value as AlarmSeverity })} options={SEVERITY_OPTIONS} />
        </Field>
        <Field label="Insufficient data" hint="What an INSUFFICIENT_DATA state does to the alarm's alert.">
          <Select value={draft.insufficientData} onChange={(e) => patch({ insufficientData: e.target.value as InsufficientData })} options={INSUFFICIENT_OPTIONS} />
        </Field>
      </FormGrid>
      {integrationKey && !integrationKey.url && <Callout tone="warn">Your role cannot see integration URLs. Ask a responder or an admin to finish this step.</Callout>}
      {alarmUrl && (
        <Field
          label="SNS subscription URL"
          hint="The stack subscribes its SNS topic here. Then add the topic (stack output AlarmTopicArn) to the alarm and OK actions of the alarms that should page."
        >
          <CopyField value={alarmUrl} />
        </Field>
      )}
    </div>
  );
}

function Skipped({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-zinc-800 px-3.5 py-3 text-xs text-zinc-500">
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

// ---------------------------------------------------------------- 4. read-only role

function RoleStep({
  setup,
  draft,
  patch,
  pollingRole,
  principal,
  principalOk,
}: {
  setup: AwsSetupInfo;
  draft: Draft;
  patch: Patch;
  pollingRole: boolean;
  principal: string;
  principalOk: boolean;
}) {
  if (!pollingRole) {
    return (
      <Skipped action={<Button size="sm" onClick={() => patch({ resources: true })}>Collect hosts and tags</Button>}>
        Nothing to poll: metric streams push the metrics. Without the role, EC2 instances are not listed as hosts and metrics carry no resource tags.
      </Skipped>
    );
  }
  const typed = draft.principalArn.trim();
  const connected = Boolean(draft.accountId);
  const hosted = Boolean(setup.externalId);
  const regenerate = async () => {
    if (
      connected &&
      !(await confirmDialog({
        title: 'Use a new external ID?',
        message: 'The account connected in step 6 uses the current one. Deploy the stack again and reconnect the account with the new ID.',
        confirmLabel: 'New external ID',
      }))
    ) {
      return;
    }
    patch({ externalId: newExternalId() });
  };
  return (
    <div className="flex flex-col gap-4">
      <FormGrid cols={2}>
        {hosted ? (
          <Field label="Opsvorn's AWS identity" hint="The only identity your role trusts.">
            {setup.principalArn ? <CopyField value={setup.principalArn} /> : <p className="py-2 text-sm text-zinc-500">Not available in this workspace yet</p>}
          </Field>
        ) : (
          <Field
            label="Opsvorn's AWS principal"
            hint={
              setup.principalArn
                ? 'The role the Opsvorn server runs as (OPSVORN_AWS_PRINCIPAL_ARN).'
                : 'The IAM role or user the Opsvorn server runs as: run aws sts get-caller-identity where Opsvorn runs.'
            }
            error={typed && !principalOk ? 'An IAM role, IAM user or account root ARN.' : undefined}
          >
            <Input
              mono
              spellCheck={false}
              value={draft.principalArn}
              onChange={(e) => patch({ principalArn: e.target.value })}
              placeholder="arn:aws:iam::111122223333:role/opsvorn-server"
            />
          </Field>
        )}
        <Field
          label="External ID"
          hint={hosted ? 'Belongs to your organization. The role can only be assumed with it, so no other Opsvorn customer can use the role.' : "The role can only be assumed with this ID, so no one else's Opsvorn can use it."}
          aside={
            hosted ? undefined : <button type="button" onClick={() => void regenerate()} className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-200">
              <RefreshCw className="size-3" />
              New
            </button>
          }
        >
          <CopyField value={draft.externalId} />
        </Field>
      </FormGrid>
      {principalOk && principal !== typed && (
        <p className="text-xs text-zinc-500">
          Trust policies name roles, not sessions: using <code className="font-mono text-zinc-300">{principal}</code>.
        </p>
      )}
      {!setup.principalArn && hosted && (
        <Callout tone="warn">
          Ask support for Opsvorn’s AWS identity before you create the role. Until then, keep Metric Streams and leave hosts and tags out in step 1, or{' '}
          <Link className="text-accent-300 hover:text-accent-200" to={`${AWS_BASE}/accounts`}>
            connect the account with an access key
          </Link>
          .
        </Callout>
      )}
      {!setup.principalArn && !hosted && (
        <Callout>
          Set <code className="font-mono text-zinc-300">OPSVORN_AWS_PRINCIPAL_ARN</code> on the Opsvorn server to fill this in for everyone. Opsvorn needs AWS credentials of its own
          (an instance or task role, or the usual environment variables) to assume the role.
        </Callout>
      )}
      <details className="group">
        <summary className="cursor-pointer text-xs text-zinc-400 select-none hover:text-zinc-200">Trust policy the stack creates</summary>
        <CodeBlock className="mt-2" code={awsTrustPolicy(principalOk ? principal : null, draft.externalId)} />
      </details>
    </div>
  );
}

// ---------------------------------------------------------------- 5. deploy

function DeployStep({
  setup,
  draft,
  patch,
  options,
  missing,
  pollingRole,
  token,
}: {
  setup: AwsSetupInfo;
  draft: Draft;
  patch: Patch;
  options: AwsSetupOptions;
  missing: string[];
  pollingRole: boolean;
  token: string;
}) {
  const file = (name: string) => setup.files.find((f) => f.name === name) ?? null;
  const template = file('opsvorn-aws.yaml');
  const script = file('opsvorn-aws-setup.sh');
  const module = setup.files.filter((f) => f.name.startsWith('terraform/'));
  const regions = options.regions.length ? options.regions : ['us-east-1'];
  const first = regions[0];
  const stack = shellQuote(options.stackName);

  const tfAlias = first.replace(/-/g, '_');
  const tfDownload = ['mkdir -p opsvorn-aws', ...module.map((f) => `curl -fsSL -o ${shellQuote(`opsvorn-aws/${f.name.slice('terraform/'.length)}`)} ${shellQuote(f.url)}`)].join('\n');
  const tfApply = [
    `export TF_VAR_opsvorn_ingest_key=${shellQuote(options.ingestKey)}`,
    ...(options.alarms ? [`export TF_VAR_opsvorn_alarm_webhook_url=${shellQuote(options.alarmWebhookUrl)}`] : []),
    'terraform init',
    'terraform apply',
    ...(pollingRole ? ['', '# The role ARN for step 6', `echo 'module.opsvorn_${tfAlias}.polling_role_arn' | terraform console`] : []),
  ].join('\n');

  return (
    <div className="flex flex-col gap-4">
      {missing.length > 0 && <Callout tone="warn">The commands still have placeholders or invalid values for {missing.join(', ')}.</Callout>}
      <Tabs
        value={draft.tab}
        onChange={(tab) => patch({ tab })}
        tabs={[
          { value: 'cloudformation', label: 'CloudFormation', icon: <Layers /> },
          { value: 'terraform', label: 'Terraform', icon: <FileCode /> },
          { value: 'cli', label: 'AWS CLI', icon: <SquareTerminal /> },
        ]}
      />
      {draft.tab === 'cloudformation' && (
        <>
          <SubStep title="Download the template" aside={template && <DownloadLink url={template.url} name="opsvorn-aws.yaml" />}>
            {template && <CodeBlock code={`curl -fsSL -o opsvorn-aws.yaml ${shellQuote(template.url)}`} />}
          </SubStep>
          <SubStep title={regions.length > 1 ? `Deploy it in each of the ${regions.length} regions` : `Deploy it in ${first}`}>
            <CodeBlock code={awsCloudFormationCommands(options, 'opsvorn-aws.yaml')} />
          </SubStep>
          {pollingRole && (
            <SubStep title="Read the role ARN for step 6">
              <CodeBlock
                code={`aws cloudformation describe-stacks --region ${first} --stack-name ${stack} \\\n  --query "Stacks[0].Outputs[?OutputKey=='PollingRoleArn'].OutputValue" --output text`}
              />
            </SubStep>
          )}
        </>
      )}
      {draft.tab === 'terraform' && (
        <>
          <SubStep title="Download the module into ./opsvorn-aws">
            <CodeBlock code={tfDownload} />
          </SubStep>
          <SubStep title="Save this as main.tf next to it">
            <CodeBlock label="main.tf" code={awsTerraformConfig(options, './opsvorn-aws')} />
          </SubStep>
          <SubStep title="Apply">
            <CodeBlock code={tfApply} />
          </SubStep>
        </>
      )}
      {draft.tab === 'cli' && (
        <>
          <SubStep title="Download the script" aside={script && <DownloadLink url={script.url} name="opsvorn-aws-setup.sh" />}>
            {script && <CodeBlock code={`curl -fsSL -o opsvorn-aws-setup.sh ${shellQuote(script.url)}`} />}
          </SubStep>
          <SubStep title={regions.length > 1 ? `Run it once per region` : `Run it`}>
            <CodeBlock code={awsCliCommands(options, 'opsvorn-aws-setup.sh')} />
          </SubStep>
          <p className="text-xs text-zinc-500">
            The script is idempotent: run it again to change settings. It prints what it created{pollingRole ? ', including the role ARN for step 6' : ''}.
          </p>
        </>
      )}
      {token && <p className="text-[11px] text-zinc-600">These commands contain your ingest key. Don't paste them into shared channels.</p>}
    </div>
  );
}

function SubStep({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium text-zinc-300">{title}</p>
        {aside}
      </div>
      {children}
    </div>
  );
}

function DownloadLink({ url, name }: { url: string; name: string }) {
  return (
    <a href={url} download={name} className={buttonClass('ghost', 'xs')}>
      <Download className="size-3.5" />
      {name}
    </a>
  );
}

// ---------------------------------------------------------------- 6. account

function ConnectStep({
  setup,
  draft,
  patch,
  admin,
  pollingRole,
  account,
}: {
  setup: AwsSetupInfo;
  draft: Draft;
  patch: Patch;
  admin: boolean;
  pollingRole: boolean;
  account: CloudAccount | null;
}) {
  const hosted = useHosted();
  const [result, setResult] = useState<CloudAccountCheck | null>(null);
  const roleArn = draft.roleArn.trim();
  const roleOk = ROLE_ARN_RE.test(roleArn);
  const endpointUrl = draft.endpointUrl.trim();
  const endpointOk = !endpointUrl || ENDPOINT_URL_RE.test(endpointUrl);
  const ready = roleOk && endpointOk;
  // Only decides the initial state, so clearing the field does not collapse it under the cursor.
  const [advancedOpen] = useState(() => !!endpointUrl);
  const pushId = draft.pushAccountId.trim();
  const awsAccount = pollingRole ? (parseArn(roleArn)?.account ?? null) : AWS_ACCOUNT_ID_RE.test(pushId) ? pushId : null;

  const input = (): CloudAccountInput => {
    const name = draft.accountName.trim() || `AWS ${awsAccount ?? ''}`.trim();
    if (!pollingRole) return { provider: 'aws', name, externalId: awsAccount, config: { regions: draft.regions, polling: false } };
    const poll = draft.metrics === 'poll';
    return {
      provider: 'aws',
      name,
      externalId: awsAccount,
      config: {
        regions: draft.regions,
        polling: true,
        pollMetrics: poll,
        collectResources: draft.resources,
        namespaces: poll && draft.namespaceFilter === 'include' ? draft.namespaces : [],
        excludeNamespaces: poll && draft.namespaceFilter === 'exclude' ? draft.namespaces : [],
        roleArn,
        // Explicit: the id Opsvorn would derive depends on an account that does not exist yet.
        ...(!hosted && { roleExternalId: draft.externalId }),
        ...(endpointUrl ? { endpointUrl } : {}),
      },
    };
  };

  const test = useAction(() => cloudApi.testAccount(input()), {
    silent: true,
    onSuccess: setResult,
    onError: (e) => setResult({ ok: false, message: errorMessage(e) }),
  });
  const save = useAction(
    async (force: boolean) => {
      if (pollingRole && !force) {
        const check = await cloudApi.testAccount(input());
        setResult(check);
        if (!check.ok) return null;
      }
      return cloudApi.createAccount(input());
    },
    {
      invalidate: [['cloud-accounts'], ['aws']],
      success: (created) => (created ? `Connected ${created.name}` : ''),
      onSuccess: (created) => {
        if (created) patch({ accountId: created.id });
      },
    },
  );

  if (account) {
    return (
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3.5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-orange-500/10 text-orange-300 ring-1 ring-orange-500/25 ring-inset [&_svg]:size-4">
              <Server />
            </span>
            <div className="min-w-0">
              <p className="truncate text-[13px] font-medium text-zinc-100">{account.name}</p>
              <p className="text-xs text-zinc-500">
                {account.externalId ?? 'AWS account'}
                {account.lastPolledAt ? ` · polled ${relativeTime(account.lastPolledAt)}` : account.polled ? ' · first poll within a minute' : ' · push only'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {account.polled ? <AccountStatusBadge status={account.status} /> : <Badge tone="sky">Push only</Badge>}
            <ButtonLink to={`${AWS_BASE}/accounts`} size="sm" variant="ghost" icon={<ArrowRight />}>
              Accounts
            </ButtonLink>
          </div>
        </div>
        {account.lastError && <Callout tone="error">{account.lastError}</Callout>}
        <button
          type="button"
          className="self-start text-xs text-zinc-500 hover:text-zinc-200"
          onClick={() => {
            setResult(null);
            patch({ accountId: null, roleArn: '', accountName: '', pushAccountId: '', externalId: setup.externalId ?? newExternalId() });
          }}
        >
          Set up another account
        </button>
      </div>
    );
  }

  if (!admin) {
    return <Skipped>An admin connects the account: send them the stack's PollingRoleArn output, or ask them to finish this guide.</Skipped>;
  }

  if (!pollingRole) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-xs leading-relaxed text-zinc-500">
          Data from the stack is labeled with the AWS account ID. Register the account to see it by name on the Accounts page; Opsvorn calls no AWS API for it.
        </p>
        <FormGrid cols={2}>
          <Field label="AWS account ID" error={pushId && !AWS_ACCOUNT_ID_RE.test(pushId) ? '12 digits' : undefined}>
            <Input mono inputMode="numeric" value={draft.pushAccountId} onChange={(e) => patch({ pushAccountId: e.target.value })} placeholder="123456789012" />
          </Field>
          <Field label="Name">
            <Input value={draft.accountName} onChange={(e) => patch({ accountName: e.target.value })} placeholder={awsAccount ? `AWS ${awsAccount}` : 'e.g. Production'} />
          </Field>
        </FormGrid>
        <Button className="self-start" icon={<Plus />} disabled={!awsAccount} loading={save.isPending} onClick={() => save.mutate(true)}>
          Add account
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <FormGrid cols={2}>
        <Field
          label="Polling role ARN"
          hint="The PollingRoleArn output of the stack in the first region."
          error={roleArn && !roleOk ? 'An IAM role ARN: arn:aws:iam::<account>:role/<name>' : undefined}
        >
          <Input
            mono
            spellCheck={false}
            value={draft.roleArn}
            onChange={(e) => {
              setResult(null);
              patch({ roleArn: e.target.value });
            }}
            placeholder="arn:aws:iam::123456789012:role/opsvorn-PollingRole-…"
          />
        </Field>
        <Field label="Name">
          <Input value={draft.accountName} onChange={(e) => patch({ accountName: e.target.value })} placeholder={awsAccount ? `AWS ${awsAccount}` : 'e.g. Production'} />
        </Field>
      </FormGrid>
      {!hosted && (
      <details className="rounded-lg border border-zinc-800 px-3 py-2" open={advancedOpen}>
        <summary className="cursor-pointer text-xs text-zinc-300 select-none">Advanced</summary>
        <div className="mt-3">
          <Field label="Endpoint URL" error={endpointOk ? undefined : 'An http(s) URL without a query'} hint="Sends every API call to this endpoint (VPC endpoints, LocalStack).">
            <Input
              mono
              spellCheck={false}
              value={draft.endpointUrl}
              onChange={(e) => {
                setResult(null);
                patch({ endpointUrl: e.target.value });
              }}
              placeholder="https://…"
            />
          </Field>
        </div>
      </details>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" icon={<ShieldCheck />} disabled={!ready} loading={save.isPending} onClick={() => save.mutate(false)}>
          Test and connect
        </Button>
        <Button variant="ghost" disabled={!ready} loading={test.isPending} onClick={() => test.mutate()}>
          Test only
        </Button>
        {result && !result.ok && (
          <Button variant="ghost" disabled={save.isPending} onClick={() => save.mutate(true)}>
            Connect anyway
          </Button>
        )}
      </div>
      {result && <TestResult result={result} />}
    </div>
  );
}

// ---------------------------------------------------------------- 7. verification

interface Check {
  key: string;
  label: string;
  icon: ReactNode;
  state: 'off' | 'waiting' | 'ok' | 'error';
  detail: ReactNode;
  to?: string;
}

function verificationChecks({
  draft,
  pollingRole,
  activity,
  source,
  account,
}: {
  draft: Draft;
  pollingRole: boolean;
  activity: AwsActivityResponse | undefined;
  source: SourceSummary | null;
  account: CloudAccount | null;
}): Check[] {
  const latest = (k: 'metrics' | 'logs' | 'events' | 'alarms') => {
    let at: string | null = null;
    let count = 0;
    for (const a of activity?.accounts ?? []) {
      count += a[k].count;
      if (a[k].lastAt && (!at || a[k].lastAt! > at)) at = a[k].lastAt;
    }
    return { at, count };
  };
  const received = (at: string, count: number, unit: string) => `Last received ${relativeTime(at)}${count ? ` · ${formatCompact(count)} ${unit} since Opsvorn started` : ''}`;
  const poll = account ? activity?.polls.find((p) => p.cloudAccountId === account.id) : undefined;
  const checks: Check[] = [];

  const metrics: Check = { key: 'metrics', label: 'Metrics', icon: <ChartLine />, state: 'off', detail: 'Not collected' };
  if (draft.metrics === 'stream') {
    const m = latest('metrics');
    const at = m.at ?? (source?.signals.includes('metrics') ? source.lastSeenAt : null);
    Object.assign(
      metrics,
      at
        ? { state: 'ok', detail: received(at, m.count, 'datapoints'), to: `${AWS_BASE}/metrics` }
        : { state: 'waiting', detail: 'Waiting for the first metric stream delivery. Streams start 2–3 minutes after the stack is created.' },
    );
  } else if (draft.metrics === 'poll') {
    const n = poll?.regions.reduce((s, r) => s + r.metrics, 0) ?? 0;
    Object.assign(
      metrics,
      n > 0 && poll
        ? { state: 'ok', detail: `${pluralize(n, 'metric')} read by the poll ${relativeTime(poll.at)}`, to: `${AWS_BASE}/metrics` }
        : { state: 'waiting', detail: account ? 'Waiting for a poll that finds metrics.' : 'Polling starts when the account is connected (step 6).' },
    );
  }
  checks.push(metrics);

  const logs: Check = { key: 'logs', label: 'Logs', icon: <ScrollText />, state: 'off', detail: 'Not collected' };
  if (draft.logs) {
    const l = latest('logs');
    const at = l.at ?? (source?.signals.includes('logs') ? source.lastSeenAt : null);
    Object.assign(
      logs,
      at
        ? { state: 'ok', detail: received(at, l.count, 'events'), to: `/logs?q=${encodeURIComponent('aws_account:*')}` }
        : { state: 'waiting', detail: 'Waiting for the first log events. Firehose buffers up to a minute; quiet log groups send nothing.' },
    );
  }
  checks.push(logs);

  const events: Check = { key: 'events', label: 'Change events', icon: <CalendarClock />, state: 'off', detail: 'Not collected' };
  if (draft.events) {
    const e = latest('events');
    Object.assign(
      events,
      e.at
        ? { state: 'ok', detail: received(e.at, e.count, 'events'), to: `/events?q=${encodeURIComponent('source:aws')}` }
        : { state: 'waiting', detail: 'The next deployment, instance change or AWS Health notice shows up here.' },
    );
  }
  checks.push(events);

  const alarms: Check = { key: 'alarms', label: 'Alarm subscription', icon: <BellRing />, state: 'off', detail: 'Not routed' };
  if (draft.alarms) {
    const subs = (activity?.snsSubscriptions ?? []).filter((s) => !draft.integrationKeyId || s.integrationKeyId === draft.integrationKeyId);
    const sub = subs[0];
    const topic = sub ? (sub.topicArn.split(':').pop() ?? sub.topicArn) : '';
    const a = latest('alarms');
    const notified = a.at ? ` · last alarm ${relativeTime(a.at)}` : '';
    if (!sub) Object.assign(alarms, { state: 'waiting', detail: 'Waiting for SNS to confirm the subscription. It does when the stack creates it.' });
    else if (sub.status === 'confirmed') Object.assign(alarms, { state: 'ok', detail: `SNS topic ${topic} confirmed ${relativeTime(sub.at)}${notified}`, to: '/alerts' });
    else if (sub.status === 'failed') Object.assign(alarms, { state: 'error', detail: sub.error ?? `Could not confirm the subscription of ${topic}.` });
    else Object.assign(alarms, { state: 'error', detail: `The ${topic} topic unsubscribed ${relativeTime(sub.at)}.` });
  }
  checks.push(alarms);

  const role: Check = { key: 'role', label: 'Read-only role', icon: <ShieldCheck />, state: 'off', detail: 'Not used' };
  if (pollingRole) {
    if (!account) Object.assign(role, { state: 'waiting', detail: 'Connect the account in step 6.' });
    else if (account.status === 'ok') {
      const instances = poll?.regions.reduce((s, r) => s + (r.instances ?? 0), 0) ?? 0;
      const hosts = draft.resources && poll ? ` · ${pluralize(instances, 'EC2 instance')}` : '';
      Object.assign(role, { state: 'ok', detail: `Polled ${relativeTime(account.lastPolledAt)}${hosts}`, to: `${AWS_BASE}/accounts` });
    } else if (account.status === 'error') Object.assign(role, { state: 'error', detail: account.lastError ?? 'The last poll failed.' });
    else if (account.status === 'disabled') Object.assign(role, { state: 'error', detail: 'The account is paused.' });
    else Object.assign(role, { state: 'waiting', detail: 'The first poll starts within a minute.' });
  }
  checks.push(role);
  return checks;
}

function VerifyStep({ checks, allOk, firehoseError }: { checks: Check[]; allOk: boolean; firehoseError: string | null }) {
  return (
    <div className="flex flex-col gap-3">
      {firehoseError && <Callout tone="error">The last Data Firehose delivery was refused: {firehoseError}</Callout>}
      <ul className="divide-y divide-zinc-800/70 overflow-hidden rounded-lg border border-zinc-800">
        {checks.map((c) => (
          <CheckRow key={c.key} check={c} />
        ))}
      </ul>
      {allOk ? (
        <Callout tone="success">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>Everything you chose is arriving.</span>
            <ButtonLink to={AWS_BASE} size="xs" icon={<ArrowRight />}>
              Open the AWS overview
            </ButtonLink>
          </div>
        </Callout>
      ) : (
        <p className="flex items-center gap-2 text-xs text-zinc-500">
          <Spinner className="size-3.5" />
          Checking every 10 seconds.
        </p>
      )}
    </div>
  );
}

const CHECK_ICONS = {
  ok: <CircleCheck className="text-emerald-400" />,
  waiting: <CircleDashed className="text-amber-300/80" />,
  error: <CircleX className="text-rose-400" />,
  off: <CircleMinus className="text-zinc-600" />,
};

function CheckRow({ check }: { check: Check }) {
  return (
    <li className="flex items-start gap-3 px-3.5 py-3">
      <span className="mt-0.5 [&_svg]:size-4" aria-label={check.state}>
        {CHECK_ICONS[check.state]}
      </span>
      <span className={clsx('mt-0.5 [&_svg]:size-3.5', check.state === 'off' ? 'text-zinc-700' : 'text-zinc-500')}>{check.icon}</span>
      <div className="min-w-0 flex-1">
        <p className={clsx('text-[13px] font-medium', check.state === 'off' ? 'text-zinc-500' : 'text-zinc-100')}>{check.label}</p>
        <p className={clsx('mt-0.5 text-xs break-words', check.state === 'error' ? 'text-rose-300' : 'text-zinc-500')}>{check.detail}</p>
      </div>
      {check.to && check.state === 'ok' && (
        <ButtonLink to={check.to} size="xs" variant="ghost" icon={<ArrowRight />}>
          View
        </ButtonLink>
      )}
    </li>
  );
}

// ---------------------------------------------------------------- summary and cost

const PER_RESOURCE = ['AWS/EC2', 'AWS/ApplicationELB', 'AWS/Lambda', 'AWS/RDS']
  .map((ns) => AWS_NAMESPACES.find((n) => n.namespace === ns))
  .filter((n) => n !== undefined)
  .map((n) => `${n.label === 'Application Load Balancer' ? 'ALB' : n.label} ≈ ${n.metricsPerResource}`)
  .join(' · ');

function Summary({
  draft,
  patch,
  logGroups,
  pollingRole,
  serviceName,
}: {
  draft: Draft;
  patch: Patch;
  logGroups: string[];
  pollingRole: boolean;
  serviceName: string | null;
}) {
  const metricsOn = draft.metrics !== 'off';
  const latencyMetrics = Math.max(1, Math.round(draft.metricsEstimate * 0.05));
  const cost = estimateAwsCost({
    metrics: metricsOn ? draft.metricsEstimate : 0,
    collection: draft.metrics === 'off' ? 'none' : draft.metrics,
    streamFormat: draft.metricStreamFormat,
    extraStatistics: draft.metrics === 'stream' && draft.percentiles ? latencyMetrics * 4 : 0,
    periodSeconds: 300,
    logsGbPerMonth: draft.logs ? draft.logsGbEstimate : 0,
  });
  const namespaces =
    draft.namespaceFilter === 'all'
      ? 'every namespace'
      : `${draft.namespaceFilter === 'include' ? '' : 'all but '}${pluralize(draft.namespaces.length, 'namespace')}`;
  const items: Array<{ icon: ReactNode; label: string; value: ReactNode; off: boolean }> = [
    {
      icon: <ChartLine />,
      label: 'Metrics',
      off: !metricsOn,
      value: !metricsOn
        ? 'Off'
        : draft.metrics === 'stream'
          ? `Metric Streams (${draft.metricStreamFormat === 'json' ? 'JSON' : 'OpenTelemetry'}), ${namespaces}${draft.percentiles ? ', percentiles' : ''}`
          : `Polled every 5 min, ${namespaces}`,
    },
    {
      icon: <ScrollText />,
      label: 'Logs',
      off: !draft.logs,
      value: !draft.logs ? 'Off' : draft.allLogGroups ? 'Every log group' : logGroups.length ? pluralize(logGroups.length, 'log group') : 'No log group yet',
    },
    { icon: <BellRing />, label: 'Alarms', off: !draft.alarms, value: !draft.alarms ? 'Off' : (serviceName ?? 'Choose a service') },
    {
      icon: <CalendarClock />,
      label: 'Events',
      off: !draft.events,
      value: !draft.events ? 'Off' : draft.cloudTrailWrites ? 'Changes and CloudTrail writes' : 'Deployments and changes',
    },
    {
      icon: <ShieldCheck />,
      label: 'Role',
      off: !pollingRole,
      value: !pollingRole ? 'None' : `${[draft.metrics === 'poll' && 'metrics', draft.resources && 'hosts and tags'].filter(Boolean).join(', ')}, in ${draft.regions[0] ?? '—'}`,
    },
    { icon: <Globe />, label: 'Regions', off: !draft.regions.length, value: <RegionBadges regions={draft.regions} max={3} /> },
  ];
  return (
    <Card className="flex flex-col xl:sticky xl:top-4">
      <div className="border-b border-zinc-800/70 px-4 py-3">
        <h3 className="text-[13px] font-semibold text-zinc-100">Summary</h3>
      </div>
      <ul className="flex flex-col gap-2.5 px-4 py-3.5">
        {items.map((i) => (
          <li key={i.label} className="flex items-start gap-2.5 text-xs">
            <span className={clsx('mt-px [&_svg]:size-3.5', i.off ? 'text-zinc-700' : 'text-zinc-400')}>{i.icon}</span>
            <span className="w-14 shrink-0 text-zinc-500">{i.label}</span>
            <span className={clsx('min-w-0 flex-1 break-words', i.off ? 'text-zinc-600' : 'text-zinc-200')}>{i.value}</span>
          </li>
        ))}
      </ul>
      <div className="border-t border-zinc-800/70 px-4 py-3.5">
        <div className="flex items-baseline justify-between gap-2">
          <h4 className="text-xs font-semibold text-zinc-200">AWS cost estimate</h4>
          <span className="text-[11px] text-zinc-500">per month</span>
        </div>
        {(metricsOn || draft.logs) && (
          <div className="mt-3 grid grid-cols-2 gap-2">
            {metricsOn && (
              <Field label="Metrics">
                <NumberInput inputSize="sm" value={draft.metricsEstimate} onChange={(v) => patch({ metricsEstimate: v ?? 0 })} min={0} max={10_000_000} step={100} />
              </Field>
            )}
            {draft.logs && (
              <Field label="Logs">
                <NumberInput inputSize="sm" value={draft.logsGbEstimate} onChange={(v) => patch({ logsGbEstimate: v ?? 0 })} min={0} max={1_000_000} step={5} suffix="GB" />
              </Field>
            )}
          </div>
        )}
        {metricsOn && <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-600">Metrics per resource: {PER_RESOURCE}.</p>}
        {cost.lines.length > 0 && (
          <ul className="mt-3 flex flex-col gap-2">
            {cost.lines.map((l) => (
              <li key={l.label} className="flex items-start justify-between gap-3 text-xs">
                <span className="min-w-0">
                  <span className="text-zinc-300">{l.label}</span>
                  <span className="block text-[11px] break-words text-zinc-500">{l.detail}</span>
                </span>
                <span className="tabular shrink-0 text-zinc-200">{formatUsd(l.usd)}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex items-center justify-between border-t border-zinc-800/70 pt-3 text-[13px] font-semibold">
          <span className="text-zinc-300">Total</span>
          <span className="tabular text-zinc-50">{formatUsd(cost.totalUsd)}</span>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">
          AWS list prices in us-east-1. Logs are already billed by CloudWatch Logs; this is the Firehose delivery on top. SNS alarm notifications and EventBridge deliveries
          add cents.
        </p>
      </div>
    </Card>
  );
}
