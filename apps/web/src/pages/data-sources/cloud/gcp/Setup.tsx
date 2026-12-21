// Google Cloud setup wizard: generates the gcloud commands or the Terraform invocation with the
// user's values, then watches the first logs, change events, alerts and metrics arrive.
import type { CloudAccount } from '@shared/cloud';
import { GCP_PROJECT_RE, GCP_PUSH_PATHS, GCP_SA_EMAIL_RE, type GcpOverview } from '@shared/gcp';
import { BellRing, ChartLine, GitCommitHorizontal, Plus, ScrollText } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CodeBlock, RelativeTime } from '../../../../components/data';
import { Field, FormGrid, Input, SegmentedControl, Toggle } from '../../../../components/form';
import { Button, Card } from '../../../../components/ui';
import { useCan } from '../../../../lib/auth';
import { formatNumber } from '../../../../lib/format';
import { explorerUrl } from '../../../logs/common';
import { useCloudAccounts } from '../api';
import {
  Callout,
  countOf,
  endpointStats,
  IngestKeyPicker,
  IntegrationUrlPicker,
  KEY_PLACEHOLDER,
  SignalPicker,
  sq,
  Step,
  StatusBadge,
  usePushBase,
  useProviderOverview,
  VerifyBox,
  VerifyLink,
  VerifyRow,
  type CloudSignal,
  type SignalOption,
} from './parts';
import { ProjectDrawer } from './Projects';
import { lines, type ScriptBlock } from './shell';

const SIGNALS: SignalOption[] = [
  {
    value: 'logs',
    label: 'Logs',
    description: 'Cloud Logging through a log sink and a Pub/Sub push subscription: Cloud Run, GKE, VMs, load balancers, audit logs.',
    icon: <ScrollText />,
  },
  {
    value: 'events',
    label: 'Change events',
    description: 'Cloud Build and Cloud Deploy notifications on the Events timeline, next to your alerts.',
    icon: <GitCommitHorizontal />,
  },
  {
    value: 'alerts',
    label: 'Alerts',
    description: 'Cloud Monitoring incidents page your on-call through a webhook notification channel, and resolve when they close.',
    icon: <BellRing />,
  },
  {
    value: 'metrics',
    label: 'Metrics and VMs',
    description: 'Opsvorn polls Cloud Monitoring and lists Compute Engine VMs with a read-only service account.',
    icon: <ChartLine />,
  },
];

export interface GcpScriptOptions {
  base: string;
  project: string;
  key: string;
  alertUrl: string;
  signals: CloudSignal[];
  oidc: boolean;
  deadLetter: boolean;
  metricsAuth: 'key' | 'impersonate';
  vigilServiceAccount: string;
}


/** gcloud commands for Cloud Shell, in the order to run them. */
export function gcloudBlocks(o: GcpScriptOptions): ScriptBlock[] {
  const has = (s: CloudSignal) => o.signals.includes(s);
  const push = has('logs') || has('events');
  const agent = push && (o.oidc || o.deadLetter);
  const apis = [
    push && 'pubsub.googleapis.com',
    has('logs') && 'logging.googleapis.com',
    (has('alerts') || has('metrics')) && 'monitoring.googleapis.com',
    has('metrics') && o.metricsAuth === 'impersonate' && 'iamcredentials.googleapis.com',
  ].filter(Boolean);
  const pushFlags = (path: string, indent: string) =>
    [
      `--push-endpoint="$VIGIL${path}?api_key=$VIGIL_KEY"`,
      '--ack-deadline=60 --message-retention-duration=7d --expiration-period=never',
      '--min-retry-delay=10s --max-retry-delay=600s',
      o.oidc && '--push-auth-service-account="vigil-push@$PROJECT.iam.gserviceaccount.com" --push-auth-token-audience="$VIGIL/gcp"',
      o.deadLetter && '--dead-letter-topic=vigil-dead-letter --max-delivery-attempts=20',
    ]
      .filter(Boolean)
      .map((f) => `${indent}${f}`)
      .join(' \\\n');
  const reader = 'vigil-reader@$PROJECT.iam.gserviceaccount.com';
  const blocks: ScriptBlock[] = [
    {
      label: 'Variables',
      code: lines(
        `PROJECT=${sq(o.project)}`,
        'export CLOUDSDK_CORE_PROJECT="$PROJECT"',
        push && `VIGIL=${sq(o.base)}`,
        push && `VIGIL_KEY=${sq(o.key)}`,
        apis.length > 0 && `gcloud services enable ${apis.join(' ')}`,
        agent && '# Google’s Pub/Sub service agent: it signs the pushes and forwards dead letters.',
        agent && `PUBSUB_AGENT="serviceAccount:service-$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')@gcp-sa-pubsub.iam.gserviceaccount.com"`,
      ),
    },
  ];
  if (push && o.oidc) {
    blocks.push({
      label: 'Signed pushes',
      code: lines(
        '# Pub/Sub attaches a token of this account to every push, and Opsvorn checks it.',
        'gcloud iam service-accounts create vigil-push --display-name="Opsvorn Pub/Sub push"',
        'gcloud iam service-accounts add-iam-policy-binding "vigil-push@$PROJECT.iam.gserviceaccount.com" \\',
        '  --member="$PUBSUB_AGENT" --role=roles/iam.serviceAccountTokenCreator',
      ),
    });
  }
  if (push && o.deadLetter) {
    blocks.push({
      label: 'Dead letters',
      code: lines(
        '# Messages Opsvorn refused 20 times wait here for 7 days.',
        'gcloud pubsub topics create vigil-dead-letter',
        'gcloud pubsub subscriptions create vigil-dead-letter --topic=vigil-dead-letter \\',
        '  --message-retention-duration=7d --expiration-period=never',
        'gcloud pubsub topics add-iam-policy-binding vigil-dead-letter \\',
        '  --member="$PUBSUB_AGENT" --role=roles/pubsub.publisher',
      ),
    });
  }
  if (has('logs')) {
    blocks.push({
      label: 'Logs',
      code: lines(
        'gcloud pubsub topics create vigil-logs',
        '# Every log except Data Access audit logs, which can be very large.',
        'gcloud logging sinks create vigil-logs "pubsub.googleapis.com/projects/$PROJECT/topics/vigil-logs" \\',
        `  --log-filter='NOT log_id("cloudaudit.googleapis.com/data_access")'`,
        'gcloud pubsub topics add-iam-policy-binding vigil-logs --role=roles/pubsub.publisher \\',
        `  --member="$(gcloud logging sinks describe vigil-logs --format='value(writerIdentity)')"`,
        'gcloud pubsub subscriptions create vigil-logs-push --topic=vigil-logs \\',
        pushFlags(GCP_PUSH_PATHS.logs, '  '),
        o.deadLetter && 'gcloud pubsub subscriptions add-iam-policy-binding vigil-logs-push \\',
        o.deadLetter && '  --member="$PUBSUB_AGENT" --role=roles/pubsub.subscriber',
      ),
    });
  }
  if (has('events')) {
    blocks.push({
      label: 'Change events',
      code: lines(
        '# Cloud Build and Cloud Deploy publish their notifications to these topics.',
        'for TOPIC in cloud-builds clouddeploy-operations; do',
        '  gcloud pubsub topics describe "$TOPIC" >/dev/null 2>&1 || gcloud pubsub topics create "$TOPIC"',
        '  gcloud pubsub subscriptions create "vigil-$TOPIC-push" --topic="$TOPIC" \\',
        pushFlags(GCP_PUSH_PATHS.events, '    '),
        o.deadLetter && '  gcloud pubsub subscriptions add-iam-policy-binding "vigil-$TOPIC-push" \\',
        o.deadLetter && '    --member="$PUBSUB_AGENT" --role=roles/pubsub.subscriber',
        'done',
      ),
    });
  }
  if (has('alerts')) {
    blocks.push({
      label: 'Alerts',
      code: lines(
        'gcloud beta monitoring channels create --display-name=Opsvorn --type=webhook_tokenauth \\',
        `  --channel-labels=url=${sq(o.alertUrl)}`,
        `CHANNEL=$(gcloud beta monitoring channels list --filter='displayName="Opsvorn"' --format='value(name)' --limit=1)`,
        '# Add the channel to each alerting policy that should page (list them with',
        "# gcloud monitoring policies list --format='table(name,displayName)'):",
        'gcloud monitoring policies update POLICY_ID --add-notification-channels="$CHANNEL"',
      ),
      note: 'Or add the “Opsvorn” channel to policies in the console: Monitoring › Alerting › a policy › Edit › Notifications.',
    });
  }
  if (has('metrics')) {
    blocks.push({
      label: 'Metrics reader',
      code: lines(
        'gcloud iam service-accounts create vigil-reader --display-name="Opsvorn metrics reader"',
        'for ROLE in roles/monitoring.viewer roles/compute.viewer; do',
        '  gcloud projects add-iam-policy-binding "$PROJECT" --condition=None --role="$ROLE" \\',
        `    --member="serviceAccount:${reader}"`,
        'done',
        ...(o.metricsAuth === 'key'
          ? [
              `gcloud iam service-accounts keys create vigil-reader.json --iam-account="${reader}"`,
              '# Load vigil-reader.json in Opsvorn (next steps), then delete the file.',
            ]
          : [
              '# Let Opsvorn’s own service account act as the reader.',
              `gcloud iam service-accounts add-iam-policy-binding "${reader}" \\`,
              `  --member=${sq(`serviceAccount:${o.vigilServiceAccount}`)} --role=roles/iam.serviceAccountTokenCreator`,
            ]),
      ),
      note:
        o.metricsAuth === 'key'
          ? 'Organizations created since 2024 usually forbid service account keys (iam.disableServiceAccountKeyCreation). When Opsvorn runs on Google Cloud, use impersonation instead.'
          : undefined,
    });
  }
  return blocks;
}

/** The Terraform module of deploy/gcp/terraform with the non-default variables. */
export function terraformBlocks(o: GcpScriptOptions): ScriptBlock[] {
  const has = (s: CloudSignal) => o.signals.includes(s);
  const vars = [
    `-var project_id=${sq(o.project)}`,
    `-var vigil_endpoint=${sq(o.base)}`,
    has('alerts') && `-var alerts_webhook_url=${sq(o.alertUrl)}`,
    !o.oidc && '-var push_oidc=false',
    !o.deadLetter && '-var dead_letter=false',
    !has('events') && `-var 'event_topics=[]'`,
    !has('metrics') && '-var create_reader=false',
    has('metrics') && o.metricsAuth === 'impersonate' && `-var ${sq(`reader_impersonators=["serviceAccount:${o.vigilServiceAccount}"]`)}`,
  ].filter((v): v is string => typeof v === 'string');
  const apply: string[] = ['terraform apply'];
  for (const v of vars) {
    const last = apply[apply.length - 1]!;
    if (last.length + v.length > 92) apply.push(`  ${v}`);
    else apply[apply.length - 1] = `${last} ${v}`;
  }
  const blocks: ScriptBlock[] = [
    {
      label: 'Apply',
      code: lines(
        '# In a checkout of Opsvorn:',
        'cd deploy/gcp/terraform',
        `export TF_VAR_vigil_ingest_key=${sq(o.key)}`,
        'terraform init',
        apply.join(' \\\n'),
      ),
    },
  ];
  const after = [
    o.oidc && '# Settings for the Opsvorn server (next step):',
    o.oidc && 'terraform output -json vigil_server_env',
    has('metrics') && o.metricsAuth === 'key' && '# A key of the metrics reader, to load in Opsvorn:',
    has('metrics') && o.metricsAuth === 'key' && 'gcloud iam service-accounts keys create vigil-reader.json --iam-account="$(terraform output -raw reader_service_account)"',
    has('alerts') && '# Page Opsvorn from an alerting policy:',
    has('alerts') && `gcloud monitoring policies update POLICY_ID --add-notification-channels="$(terraform output -raw notification_channel)"`,
  ];
  if (after.some(Boolean)) blocks.push({ label: 'Then', code: lines(...after) });
  return blocks;
}

export function GcpSetup() {
  const base = usePushBase();
  const isAdmin = useCan('admin');
  const overview = useProviderOverview<GcpOverview>('gcp');
  const accounts = useCloudAccounts('gcp');
  const [signals, setSignals] = useState<CloudSignal[]>(['logs', 'events', 'alerts', 'metrics']);
  const [project, setProject] = useState('');
  const [method, setMethod] = useState<'gcloud' | 'terraform'>('gcloud');
  const [oidc, setOidc] = useState(true);
  const [deadLetter, setDeadLetter] = useState(true);
  const [metricsAuth, setMetricsAuth] = useState<'key' | 'impersonate'>('key');
  const [vigilSa, setVigilSa] = useState('');
  const [key, setKey] = useState('');
  const [alertUrl, setAlertUrl] = useState('');
  const [adding, setAdding] = useState(false);

  const has = (s: CloudSignal) => signals.includes(s);
  const push = has('logs') || has('events');
  const projectId = project.trim().toLowerCase();
  const projectError = projectId && !GCP_PROJECT_RE.test(projectId) ? 'A project ID has 6 to 30 lowercase letters, digits and hyphens: not the project name or number' : null;
  const saError = vigilSa.trim() && !GCP_SA_EMAIL_RE.test(vigilSa.trim().toLowerCase()) ? 'A service account email' : null;
  const options: GcpScriptOptions = {
    base,
    project: projectId && !projectError ? projectId : 'my-project',
    key: key || KEY_PLACEHOLDER,
    alertUrl: alertUrl || 'YOUR_VIGIL_INTEGRATION_URL',
    signals,
    oidc,
    deadLetter,
    metricsAuth,
    vigilServiceAccount: (!saError && vigilSa.trim().toLowerCase()) || 'vigil@my-vigil-project.iam.gserviceaccount.com',
  };
  const blocks = method === 'gcloud' ? gcloudBlocks(options) : terraformBlocks(options);
  const httpsOk = /^https:\/\//.test(base) && !/^https:\/\/(localhost|127\.|\[::1\])/.test(base);
  const added = (accounts.data ?? []).filter((a) => projectId && a.externalId === projectId);

  const steps: Array<{ key: string; title: ReactNode; done?: boolean; body: ReactNode }> = [
    {
      key: 'what',
      title: 'Choose what to send',
      done: signals.length > 0 && Boolean(projectId) && !projectError,
      body: (
        <div className="flex flex-col gap-4">
          <SignalPicker options={SIGNALS} value={signals} onChange={setSignals} />
          <FormGrid cols={2}>
            <Field label="Project ID" error={projectError} hint="Run this setup once per project.">
              <Input mono value={project} onChange={(e) => setProject(e.target.value)} placeholder="my-project" spellCheck={false} autoComplete="off" />
            </Field>
            <Field label="Set up with">
              <SegmentedControl
                value={method}
                onChange={setMethod}
                options={[
                  { value: 'gcloud', label: 'gcloud' },
                  { value: 'terraform', label: 'Terraform' },
                ]}
              />
            </Field>
          </FormGrid>
          {push && (
            <div className="flex flex-col gap-3">
              <Toggle
                checked={oidc}
                onChange={setOidc}
                label="Sign the pushes (recommended)"
                description="Pub/Sub attaches a Google-signed token to every push and Opsvorn checks it, on top of the ingest key in the URL."
              />
              <Toggle
                checked={deadLetter}
                onChange={setDeadLetter}
                label="Keep messages Opsvorn refuses"
                description="After 20 failed deliveries, messages wait 7 days in a vigil-dead-letter subscription instead of being dropped."
              />
            </div>
          )}
          {push && !httpsOk && (
            <Callout tone="warn">
              Pub/Sub only pushes to a public HTTPS address, and this Opsvorn is at <span className="font-mono">{base}</span>. Set VIGIL_BASE_URL to its public URL, or the
              commands below to it.
            </Callout>
          )}
        </div>
      ),
    },
  ];
  if (push || method === 'terraform') {
    steps.push({
      key: 'key',
      title: 'Create an ingest key',
      done: Boolean(key),
      body: (
        <div className="flex flex-col gap-2.5">
          <p className="text-xs leading-relaxed text-zinc-500">Pub/Sub can’t send headers, so the key goes in the push URLs. Use a key for Google Cloud only, so you can revoke it alone.</p>
          <IngestKeyPicker value={key} onChange={setKey} defaultName={`Google Cloud ${projectId || 'push'}`} />
        </div>
      ),
    });
  }
  if (has('alerts')) {
    steps.push({
      key: 'alerts',
      title: 'Choose the service to page',
      done: Boolean(alertUrl),
      body: (
        <div className="flex flex-col gap-2.5">
          <p className="text-xs leading-relaxed text-zinc-500">
            Incidents of the policies you route to Opsvorn open alerts on this service, with its escalation policy. Each policy’s severity sets the urgency.
          </p>
          <IntegrationUrlPicker type="gcp-monitoring" integrationName="Google Cloud Monitoring" value={alertUrl} onChange={setAlertUrl} />
        </div>
      ),
    });
  }
  if (has('metrics')) {
    steps.push({
      key: 'creds',
      title: 'Choose how Opsvorn signs in for metrics',
      done: metricsAuth === 'key' || (Boolean(vigilSa.trim()) && !saError),
      body: (
        <div className="flex flex-col gap-3">
          <SegmentedControl
            value={metricsAuth}
            onChange={setMetricsAuth}
            options={[
              { value: 'key', label: 'Service account key' },
              { value: 'impersonate', label: 'Opsvorn runs on Google Cloud' },
            ]}
          />
          {metricsAuth === 'key' ? (
            <p className="text-xs leading-relaxed text-zinc-500">Opsvorn signs in with a key of a read-only vigil-reader service account, stored encrypted.</p>
          ) : (
            <Field label="Opsvorn’s service account" error={saError} hint="The identity of Opsvorn’s VM, GKE workload or Cloud Run service. It impersonates vigil-reader: no key to store or rotate.">
              <Input mono value={vigilSa} onChange={(e) => setVigilSa(e.target.value)} placeholder="vigil@my-vigil-project.iam.gserviceaccount.com" spellCheck={false} className="sm:max-w-md" />
            </Field>
          )}
        </div>
      ),
    });
  }
  steps.push({
    key: 'run',
    title: method === 'gcloud' ? 'Run the commands in Cloud Shell' : 'Apply the Terraform module',
    body: (
      <div className="flex flex-col gap-3">
        <p className="text-xs leading-relaxed text-zinc-500">
          {method === 'gcloud'
            ? 'As a project owner, in Cloud Shell or with gcloud signed in. Run the blocks in order; they include your values.'
            : 'The module in deploy/gcp/terraform creates the same resources. The ingest key is a sensitive variable but ends up in the Terraform state, in the push URLs.'}
        </p>
        {method === 'terraform' && !has('logs') && (
          <Callout tone="warn">The module always routes logs. To set up only {signals.filter((s) => s !== 'logs').join(' and ') || 'some signals'}, use gcloud.</Callout>
        )}
        {blocks.map((b) => (
          <div key={b.label} className="flex flex-col gap-1.5">
            <CodeBlock label={b.label} code={b.code} />
            {b.note && <p className="text-[11px] leading-relaxed text-zinc-500">{b.note}</p>}
          </div>
        ))}
      </div>
    ),
  });
  if (push && oidc) {
    const audience = `${base}/gcp`;
    const sa = `vigil-push@${options.project}.iam.gserviceaccount.com`;
    const current = overview.data?.oidc;
    const configured = current?.audience === audience && current.serviceAccounts.includes(sa);
    steps.push({
      key: 'oidc',
      title: 'Make Opsvorn check the push tokens',
      done: configured,
      body: (
        <div className="flex flex-col gap-2.5">
          <p className="text-xs leading-relaxed text-zinc-500">
            Set these on the Opsvorn server and restart it. Opsvorn then refuses pushes without a valid token of this account. For several projects, list each project’s push account,
            comma-separated.
          </p>
          <CodeBlock code={lines(`VIGIL_GCP_PUSH_AUDIENCE=${audience}`, `VIGIL_GCP_PUSH_SERVICE_ACCOUNT=${[...new Set([...(current?.serviceAccounts ?? []), sa])].join(',')}`)} />
          {configured ? (
            <Callout tone="success">
              Opsvorn checks these tokens: {formatNumber(overview.data!.push.tokens.verified)} verified, {formatNumber(overview.data!.push.tokens.failed)} refused since it started.
            </Callout>
          ) : current?.audience || current?.serviceAccounts.length ? (
            <Callout tone="warn">
              Opsvorn checks tokens for {current.audience ?? 'any audience'} from {current.serviceAccounts.join(', ') || 'any account'}: add the values above, or pushes from{' '}
              {options.project} will be refused.
            </Callout>
          ) : (
            <Callout>Not set yet: until then Opsvorn accepts pushes with the ingest key alone.</Callout>
          )}
        </div>
      ),
    });
  }
  if (has('metrics')) {
    steps.push({
      key: 'project',
      title: 'Add the project to Opsvorn',
      done: added.length > 0,
      body: added.length ? (
        <AddedAccounts accounts={added} />
      ) : (
        <div className="flex flex-col gap-2.5">
          <p className="text-xs leading-relaxed text-zinc-500">
            {metricsAuth === 'key' ? 'Load vigil-reader.json, choose the services to read and test the connection.' : 'Opsvorn impersonates vigil-reader. Choose the services to read and test the connection.'}
          </p>
          {isAdmin ? (
            <Button variant="primary" icon={<Plus />} className="w-fit" onClick={() => setAdding(true)} disabled={!projectId || Boolean(projectError)}>
              Add {projectId || 'the project'}
            </Button>
          ) : (
            <p className="text-xs text-zinc-500">Projects are added by admins.</p>
          )}
          {!projectId && <p className="text-xs text-zinc-500">Enter the project ID in the first step.</p>}
        </div>
      ),
    });
  }
  steps.push({
    key: 'verify',
    title: 'Check that data arrives',
    body: <GcpVerify signals={signals} overview={overview.data} accounts={added} oidc={push && oidc} />,
  });

  return (
    <Card className="p-4 sm:p-6">
      {steps.map((s, i) => (
        <Step key={s.key} n={i + 1} title={s.title} done={s.done} last={i === steps.length - 1}>
          {s.body}
        </Step>
      ))}
      <ProjectDrawer
        open={adding}
        account={null}
        draft={{
          name: projectId,
          config:
            metricsAuth === 'impersonate'
              ? { projectId, auth: 'metadata', impersonate: `vigil-reader@${projectId}.iam.gserviceaccount.com` }
              : { projectId, auth: 'service_account_key' },
        }}
        onClose={() => setAdding(false)}
      />
    </Card>
  );
}

function AddedAccounts({ accounts }: { accounts: CloudAccount[] }) {
  return (
    <div className="flex flex-col gap-2">
      {accounts.map((a) => (
        <div key={a.id} className="flex flex-wrap items-center gap-2 text-[13px] text-zinc-200">
          <StatusBadge account={a} />
          <span className="font-medium">{a.name}</span>
          <span className="text-xs text-zinc-500">
            added <RelativeTime value={a.createdAt} />
          </span>
        </div>
      ))}
      <Link to="/data-sources/cloud/gcp/projects" className="w-fit text-xs text-accent-300 hover:text-accent-200">
        Manage projects
      </Link>
    </div>
  );
}

function GcpVerify({ signals, overview, accounts, oidc }: { signals: CloudSignal[]; overview: GcpOverview | undefined; accounts: CloudAccount[]; oidc: boolean }) {
  const has = (s: CloudSignal) => signals.includes(s);
  const logs = endpointStats(overview?.push.endpoints, GCP_PUSH_PATHS.logs);
  const events = endpointStats(overview?.push.endpoints, GCP_PUSH_PATHS.events);
  const alerts = overview?.push.recentAlerts ?? [];
  const tokens = overview?.push.tokens;
  const withData = accounts.find((a) => a.lastDataAt);
  const failing = accounts.find((a) => a.status === 'error');
  return (
    <div className="flex flex-col gap-2.5">
      <p className="text-xs text-zinc-500">Updates every 15 seconds. Counts are since the Opsvorn server started.</p>
      <VerifyBox>
        {has('logs') && (
          <VerifyRow
            label="Logs"
            state={logs.records > 0 ? 'ok' : logs.lastError ? 'error' : 'waiting'}
            detail={
              logs.records > 0 ? (
                <>
                  {countOf(logs.records, 'log entry', 'log entries')}, the last <RelativeTime value={logs.lastAt} />
                </>
              ) : (
                (logs.lastError ?? 'Waiting for the first entry. Pub/Sub starts pushing a minute or so after the subscription is created.')
              )
            }
            action={logs.records > 0 && <VerifyLink to={explorerUrl('source:gcp*')}>Log Explorer</VerifyLink>}
          />
        )}
        {has('events') && (
          <VerifyRow
            label="Change events"
            state={(overview?.push.changes ?? 0) > 0 ? 'ok' : events.lastError ? 'error' : 'waiting'}
            detail={
              (overview?.push.changes ?? 0) > 0
                ? `${countOf(overview!.push.changes, 'change event')}: builds, rollouts and audit-log changes`
                : (events.lastError ?? 'Run a build (gcloud builds submit) or a Cloud Deploy rollout.')
            }
            action={(overview?.push.changes ?? 0) > 0 && <VerifyLink to="/events?q=source:gcp">Events</VerifyLink>}
          />
        )}
        {has('alerts') && (
          <VerifyRow
            label="Alerts"
            state={alerts.length ? 'ok' : 'waiting'}
            detail={
              alerts.length
                ? alerts[0]!.action === 'test'
                  ? 'Test notification received and acknowledged without paging.'
                  : `${countOf(overview!.push.alerts, 'notification')}, the last: ${alerts[0]!.summary}`
                : 'Send a test from the Opsvorn channel (Monitoring › Alerting › Edit notification channels): Opsvorn acknowledges it without paging anyone.'
            }
            action={alerts.some((a) => a.action !== 'test') && <VerifyLink to="/alerts">Alerts</VerifyLink>}
          />
        )}
        {has('metrics') && (
          <VerifyRow
            label="Metrics"
            state={withData ? 'ok' : failing ? 'error' : accounts.length ? 'waiting' : 'skipped'}
            detail={
              withData ? (
                <>
                  {withData.name}: last data <RelativeTime value={withData.lastDataAt} />
                </>
              ) : failing ? (
                failing.lastError
              ) : accounts.length ? (
                'Waiting for the first poll. Cloud Monitoring publishes most metrics a few minutes late.'
              ) : (
                'Add the project first.'
              )
            }
            action={withData && <VerifyLink to="/metrics/summary?q=gcp.">Metrics</VerifyLink>}
          />
        )}
        {oidc && (
          <VerifyRow
            label="Push tokens"
            state={tokens?.failed ? 'error' : tokens?.verified ? 'ok' : 'skipped'}
            detail={
              tokens?.failed
                ? `${countOf(tokens.failed, 'push', 'pushes')} refused for a bad token (${formatNumber(tokens.verified)} verified). Check the environment of the previous step.`
                : tokens?.verified
                  ? `${countOf(tokens.verified, 'token')} verified`
                  : 'Checked once VIGIL_GCP_PUSH_AUDIENCE is set.'
            }
          />
        )}
      </VerifyBox>
    </div>
  );
}
