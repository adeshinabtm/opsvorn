// Azure setup wizard: generates the Azure CLI commands or the Bicep files with the user's values,
// then watches the first logs, traces, change events, alerts and metrics arrive.
import type { CloudAccount } from '@shared/cloud';
import { AZURE_GUID_RE, AZURE_PUSH_PATHS, type AzureOverview } from '@shared/azure';
import { BellRing, ChartLine, GitCommitHorizontal, Plus, ScrollText } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CodeBlock, RelativeTime } from '../../../../components/data';
import { Field, FormGrid, Input, SegmentedControl, Toggle } from '../../../../components/form';
import { Button, Card } from '../../../../components/ui';
import { useCan, useHosted } from '../../../../lib/auth';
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
  StatusBadge,
  Step,
  usePushBase,
  useProviderOverview,
  VerifyBox,
  VerifyLink,
  VerifyRow,
  type CloudSignal,
  type SignalOption,
} from '../gcp/parts';
import { azCliBlocks, bicepBlocks, type AzureMethod, type AzureScriptOptions } from './scripts';
import { SubscriptionDrawer } from './Subscriptions';

const SIGNALS: SignalOption[] = [
  {
    value: 'logs',
    label: 'Logs and traces',
    description: 'Resource logs and the Activity Log through an Event Hub and a small forwarder function. Application Insights requests and dependencies become traces.',
    icon: <ScrollText />,
  },
  {
    value: 'events',
    label: 'Change events',
    description: 'Resource writes, deletes and actions of the subscription from Event Grid, on the Events timeline next to your alerts.',
    icon: <GitCommitHorizontal />,
  },
  {
    value: 'alerts',
    label: 'Alerts',
    description: 'Azure Monitor alerts page your on-call through an action group webhook, and resolve when Azure resolves them.',
    icon: <BellRing />,
  },
  {
    value: 'metrics',
    label: 'Metrics and VMs',
    description: 'Opsvorn polls Azure Monitor platform metrics and lists virtual machines with a read-only identity.',
    icon: <ChartLine />,
  },
];

const GROUP_RE = /^[-\w.()]{1,89}[-\w()]$|^[-\w()]$/;
const ACTIVITY_CATEGORIES = new Set(['administrative', 'security', 'servicehealth', 'alert', 'recommendation', 'policy', 'autoscale', 'resourcehealth']);

export function AzureSetup() {
  const base = usePushBase();
  const isAdmin = useCan('admin');
  const hosted = useHosted();
  const overview = useProviderOverview<AzureOverview>('azure');
  const accounts = useCloudAccounts('azure');
  const [signals, setSignals] = useState<CloudSignal[]>(['logs', 'events', 'alerts', 'metrics']);
  const [subscription, setSubscription] = useState('');
  const [method, setMethod] = useState<AzureMethod>('cli');
  const [group, setGroup] = useState('opsvorn-logs');
  const [location, setLocation] = useState('westeurope');
  const [activityLog, setActivityLog] = useState(true);
  const [metricsAuth, setMetricsAuth] = useState<'secret' | 'identity'>('secret');
  const [identity, setIdentity] = useState('');
  const [key, setKey] = useState('');
  const [alertUrl, setAlertUrl] = useState('');
  const [adding, setAdding] = useState(false);

  const has = (s: CloudSignal) => signals.includes(s);
  const push = has('logs') || has('events');
  const withGroup = has('logs') || has('alerts') || (method === 'bicep' && has('events'));
  const subscriptionId = subscription.trim().toLowerCase();
  const subscriptionError = subscriptionId && !AZURE_GUID_RE.test(subscriptionId) ? 'A subscription ID is a GUID like 00000000-0000-0000-0000-000000000000: not its name' : null;
  const groupError = group.trim() && !GROUP_RE.test(group.trim()) ? 'Up to 90 letters, digits, hyphens, underscores, periods and parentheses, not ending with a period' : null;
  const region = location.trim().toLowerCase().replace(/\s+/g, '');
  const regionError = region && !/^[a-z][a-z0-9]{2,40}$/.test(region) ? 'A region name like westeurope or eastus2' : null;
  const identityError = identity.trim() && !AZURE_GUID_RE.test(identity.trim()) ? 'The principal ID (object ID) is a GUID' : null;
  const options: AzureScriptOptions = {
    base,
    subscription: subscriptionId && !subscriptionError ? subscriptionId : '00000000-0000-0000-0000-000000000000',
    key: key || KEY_PLACEHOLDER,
    alertUrl: alertUrl || 'YOUR_OPSVORN_INTEGRATION_URL',
    signals,
    group: (!groupError && group.trim()) || 'opsvorn-logs',
    location: (!regionError && region) || 'westeurope',
    activityLog: has('logs') && activityLog,
    metricsAuth,
    identity: (!identityError && identity.trim().toLowerCase()) || 'OPSVORN_PRINCIPAL_ID',
  };
  const blocks = method === 'cli' ? azCliBlocks(options) : bicepBlocks(options);
  const httpsOk = /^https:\/\//.test(base) && !/^https:\/\/(localhost|127\.|\[::1\])/.test(base);
  const added = (accounts.data ?? []).filter((a) => subscriptionId && a.externalId === subscriptionId);

  const steps: Array<{ key: string; title: ReactNode; done?: boolean; body: ReactNode }> = [
    {
      key: 'what',
      title: 'Choose what to send',
      done: signals.length > 0 && Boolean(subscriptionId) && !subscriptionError && !groupError && !regionError,
      body: (
        <div className="flex flex-col gap-4">
          <SignalPicker options={SIGNALS} value={signals} onChange={setSignals} />
          <FormGrid cols={2}>
            <Field label="Subscription ID" error={subscriptionError} hint="Run this setup once per subscription.">
              <Input mono value={subscription} onChange={(e) => setSubscription(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" spellCheck={false} autoComplete="off" />
            </Field>
            <Field label="Set up with">
              <SegmentedControl
                value={method}
                onChange={setMethod}
                options={[
                  { value: 'cli', label: 'Azure CLI' },
                  { value: 'bicep', label: 'Bicep' },
                ]}
              />
            </Field>
            {withGroup && (
              <Field label="Resource group" error={groupError} hint={has('logs') ? 'For the Event Hub, the forwarder and the action group. Created if needed.' : 'For the Opsvorn resources. Created if needed.'}>
                <Input mono value={group} onChange={(e) => setGroup(e.target.value)} placeholder="opsvorn-logs" spellCheck={false} autoComplete="off" />
              </Field>
            )}
            {withGroup && (
              <Field label="Region" error={regionError} hint={has('logs') ? 'The region of the resources whose logs to send: diagnostic settings only stream to a hub in the same region.' : undefined}>
                <Input mono value={location} onChange={(e) => setLocation(e.target.value)} placeholder="westeurope" spellCheck={false} autoComplete="off" />
              </Field>
            )}
          </FormGrid>
          {has('logs') && (
            <Toggle
              checked={activityLog}
              onChange={setActivityLog}
              label="Stream the Activity Log"
              description="The subscription’s changes, Service Health and Resource Health notices, through the same hub. Needs Owner, Contributor or Monitoring Contributor on the subscription."
            />
          )}
          {push && !httpsOk && (
            <Callout tone="warn">
              The forwarder runs in Azure and Event Grid only delivers to HTTPS, and this Opsvorn is at <span className="font-mono">{base}</span>. Set OPSVORN_BASE_URL to its public
              URL, or edit the commands below.
            </Callout>
          )}
        </div>
      ),
    },
  ];
  if (push) {
    steps.push({
      key: 'key',
      title: 'Create an ingest key',
      done: Boolean(key),
      body: (
        <div className="flex flex-col gap-2.5">
          <p className="text-xs leading-relaxed text-zinc-500">
            The forwarder keeps it in its app settings and sends it in a header. Event Grid sends it in the endpoint URL. Use a key for Azure only, so you can revoke it
            alone.
          </p>
          <IngestKeyPicker value={key} onChange={setKey} defaultName={`Azure ${subscriptionId ? subscriptionId.slice(0, 8) : 'push'}`} />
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
            Alerts of the rules that use the opsvorn action group open alerts on this service, with its escalation policy. Each rule’s severity (Sev0 to Sev4) sets the urgency.
          </p>
          <IntegrationUrlPicker type="azure-monitor" integrationName="Azure Monitor" value={alertUrl} onChange={setAlertUrl} />
        </div>
      ),
    });
  }
  if (has('metrics') && !hosted) {
    steps.push({
      key: 'creds',
      title: 'Choose how Opsvorn signs in for metrics',
      done: metricsAuth === 'secret' || (Boolean(identity.trim()) && !identityError),
      body: (
        <div className="flex flex-col gap-3">
          <SegmentedControl
            value={metricsAuth}
            onChange={setMetricsAuth}
            options={[
              { value: 'secret', label: 'Service principal' },
              { value: 'identity', label: 'Opsvorn runs on Azure' },
            ]}
          />
          {metricsAuth === 'secret' ? (
            <p className="text-xs leading-relaxed text-zinc-500">Opsvorn signs in with the secret of an opsvorn-metrics service principal that can only read monitoring data, stored encrypted.</p>
          ) : (
            <Field
              label="Principal ID of Opsvorn’s managed identity"
              error={identityError}
              hint="The identity of the VM, App Service or container app running Opsvorn: no secret to store or rotate. On AKS, use workload identity when adding the subscription."
            >
              <Input mono value={identity} onChange={(e) => setIdentity(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" spellCheck={false} className="sm:max-w-md" />
            </Field>
          )}
        </div>
      ),
    });
  }
  steps.push({
    key: 'run',
    title: method === 'cli' ? 'Run the commands in Cloud Shell' : 'Deploy the Bicep files',
    body: (
      <div className="flex flex-col gap-3">
        <p className="text-xs leading-relaxed text-zinc-500">
          {method === 'cli'
            ? 'In Cloud Shell (Bash), or in a terminal where az is signed in. Run the blocks in order; they include your values.'
            : 'Save the files in one folder and run the commands there. Opsvorn’s template, azure.json, creates the Event Hub and the forwarder; the diagnostic settings go in your own templates.'}
        </p>
        {blocks.map((b) => (
          <div key={b.label} className="flex flex-col gap-1.5">
            <CodeBlock label={b.label} code={b.code} />
            {b.note && <p className="text-[11px] leading-relaxed text-zinc-500">{b.note}</p>}
          </div>
        ))}
      </div>
    ),
  });
  if (has('metrics')) {
    steps.push({
      key: 'subscription',
      title: 'Add the subscription to Opsvorn',
      done: added.length > 0,
      body: added.length ? (
        <AddedAccounts accounts={added} />
      ) : (
        <div className="flex flex-col gap-2.5">
          <p className="text-xs leading-relaxed text-zinc-500">
            {metricsAuth === 'secret'
              ? 'Enter the appId, password and tenant the service principal command printed, choose the resource types to read and test the connection.'
              : 'Choose the resource types to read and test the connection.'}
          </p>
          {isAdmin ? (
            <Button variant="primary" icon={<Plus />} className="w-fit" onClick={() => setAdding(true)} disabled={!subscriptionId || Boolean(subscriptionError)}>
              Add the subscription
            </Button>
          ) : (
            <p className="text-xs text-zinc-500">Subscriptions are added by admins.</p>
          )}
          {!subscriptionId && <p className="text-xs text-zinc-500">Enter the subscription ID in the first step.</p>}
        </div>
      ),
    });
  }
  steps.push({
    key: 'verify',
    title: 'Check that data arrives',
    body: <AzureVerify signals={signals} activityLog={options.activityLog} overview={overview.data} accounts={added} />,
  });

  return (
    <Card className="p-4 sm:p-6">
      {steps.map((s, i) => (
        <Step key={s.key} n={i + 1} title={s.title} done={s.done} last={i === steps.length - 1}>
          {s.body}
        </Step>
      ))}
      <SubscriptionDrawer
        open={adding}
        account={null}
        draft={{ config: { subscriptionId, auth: metricsAuth === 'secret' ? 'client_secret' : 'managed_identity' } }}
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
      <Link to="/data-sources/cloud/azure/subscriptions" className="w-fit text-xs text-accent-300 hover:text-accent-200">
        Manage subscriptions
      </Link>
    </div>
  );
}

function AzureVerify({ signals, activityLog, overview, accounts }: { signals: CloudSignal[]; activityLog: boolean; overview: AzureOverview | undefined; accounts: CloudAccount[] }) {
  const has = (s: CloudSignal) => signals.includes(s);
  const logs = endpointStats(overview?.push.endpoints, AZURE_PUSH_PATHS.logs);
  const grid = endpointStats(overview?.push.endpoints, AZURE_PUSH_PATHS.eventGrid);
  const activity = (overview?.push.logs ?? []).filter((c) => ACTIVITY_CATEGORIES.has(c.key)).reduce((n, c) => n + c.count, 0);
  const spans = overview?.push.spans ?? 0;
  const alerts = overview?.push.recentAlerts ?? [];
  const withData = accounts.find((a) => a.lastDataAt);
  const failing = accounts.find((a) => a.status === 'error');
  return (
    <div className="flex flex-col gap-2.5">
      <p className="text-xs text-zinc-500">Updates every 15 seconds. Counts are since the last restart.</p>
      <VerifyBox>
        {has('logs') && (
          <VerifyRow
            label="Logs"
            state={logs.records > 0 ? 'ok' : logs.lastError ? 'error' : 'waiting'}
            detail={
              logs.records > 0 ? (
                <>
                  {countOf(logs.records, 'record')} from the hub, the last <RelativeTime value={logs.lastAt} />
                </>
              ) : (
                (logs.lastError ?? 'Waiting for the forwarder. New diagnostic settings usually stream within minutes, but Azure allows up to 90.')
              )
            }
            action={logs.records > 0 && <VerifyLink to={explorerUrl('source:azure*')}>Log Explorer</VerifyLink>}
          />
        )}
        {has('logs') && activityLog && (
          <VerifyRow
            label="Activity Log"
            state={activity > 0 ? 'ok' : 'waiting'}
            detail={activity > 0 ? `${countOf(activity, 'record')} from the Activity Log` : 'Change any resource, a tag is enough: the Activity Log reaches the hub within about 15 minutes.'}
            action={activity > 0 && <VerifyLink to="/events?q=source:azure">Events</VerifyLink>}
          />
        )}
        {has('logs') && (
          <VerifyRow
            label="Traces"
            state={spans > 0 ? 'ok' : 'skipped'}
            detail={spans > 0 ? `${countOf(spans, 'span')} from Application Insights` : 'Only when an Application Insights resource streams AppRequests and AppDependencies.'}
            action={spans > 0 && <VerifyLink to="/apm/traces">Traces</VerifyLink>}
          />
        )}
        {has('events') && (
          <VerifyRow
            label="Event Grid"
            state={grid.records > 0 ? 'ok' : grid.lastError ? 'error' : 'waiting'}
            detail={
              grid.records > 0
                ? `${countOf(grid.records, 'event')}, the last: ${overview?.push.recentChanges[0]?.title ?? 'a change'}`
                : (grid.lastError ??
                  (grid.requests > 0
                    ? 'Event Grid validated the endpoint. Change any resource, a tag is enough, to send the first event.'
                    : 'Waiting for Event Grid to validate the endpoint: it does when the event subscription is created.'))
            }
            action={grid.records > 0 && <VerifyLink to="/events?q=source:azure">Events</VerifyLink>}
          />
        )}
        {has('alerts') && (
          <VerifyRow
            label="Alerts"
            state={alerts.length ? 'ok' : 'waiting'}
            detail={
              alerts.length
                ? `${countOf(overview!.push.alerts, 'notification')}, the last: ${alerts[0]!.summary}`
                : 'Test the opsvorn action group (Monitor › Alerts › Action groups) with a sample alert: Opsvorn opens an alert on the service, like a real one, that you then resolve.'
            }
            action={alerts.length > 0 && <VerifyLink to="/alerts">Alerts</VerifyLink>}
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
                'Waiting for the first poll. Azure Monitor publishes most platform metrics within a few minutes.'
              ) : (
                'Add the subscription first.'
              )
            }
            action={withData && <VerifyLink to="/metrics/summary?q=azure.">Metrics</VerifyLink>}
          />
        )}
      </VerifyBox>
    </div>
  );
}
