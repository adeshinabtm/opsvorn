// The Azure CLI commands and Bicep files of the Azure setup wizard, with the user's values.
import { AZURE_PUSH_PATHS } from '@shared/azure';
import type { CloudSignal } from '../gcp/parts';
import { bq, lines, sq, type ScriptBlock } from '../gcp/shell';

export type AzureMethod = 'cli' | 'bicep';

export interface AzureScriptOptions {
  base: string;
  subscription: string;
  key: string;
  alertUrl: string;
  signals: CloudSignal[];
  /** Resource group of the Event Hub, the forwarder, the action group and the Event Grid topic. */
  group: string;
  location: string;
  activityLog: boolean;
  metricsAuth: 'secret' | 'identity';
  /** Principal (object) ID of Opsvorn's managed identity. */
  identity: string;
}

/** Subscription-level events that become change events (and logs). */
export const ARM_EVENT_TYPES = [
  'Microsoft.Resources.ResourceWriteSuccess',
  'Microsoft.Resources.ResourceWriteFailure',
  'Microsoft.Resources.ResourceDeleteSuccess',
  'Microsoft.Resources.ResourceDeleteFailure',
  'Microsoft.Resources.ResourceActionSuccess',
];

/** The Application Insights log categories Opsvorn converts (requests and dependencies become spans). */
export const INSIGHTS_CATEGORIES = ['AppRequests', 'AppDependencies', 'AppTraces', 'AppExceptions', 'AppEvents'];

const needsGroup = (o: AzureScriptOptions, method: AzureMethod) => o.signals.includes('logs') || o.signals.includes('alerts') || (method === 'bicep' && o.signals.includes('events'));

function metricsBlock(o: AzureScriptOptions): ScriptBlock {
  return {
    label: 'Metrics reader',
    code: lines(
      '# Azure Monitor must be registered for the subscription to serve metrics.',
      'az provider register --namespace Microsoft.Insights --wait',
      ...(o.metricsAuth === 'secret'
        ? [
            '# A service principal that can read metrics, and nothing else:',
            'az ad sp create-for-rbac --name opsvorn-metrics --role "Monitoring Reader" --scopes "/subscriptions/$SUBSCRIPTION"',
            '# In its output, appId is the client ID, password the client secret and tenant the tenant ID.',
          ]
        : [
            '# Let Opsvorn’s identity read metrics (its principal ID, also called object ID):',
            `az role assignment create --assignee-object-id ${sq(o.identity)} --assignee-principal-type ServicePrincipal \\`,
            '  --role "Monitoring Reader" --scope "/subscriptions/$SUBSCRIPTION"',
          ]),
    ),
    note:
      o.metricsAuth === 'secret'
        ? 'The secret expires after a year: create a new one with az ad sp credential reset --id <appId> and update it in Opsvorn.'
        : 'Find the principal ID in the portal (the resource running Opsvorn › Identity) or with az vm identity show, az containerapp identity show or az identity show.',
  };
}

function attachBlock(group: string, ag: string): ScriptBlock {
  return {
    label: 'Alert rules',
    code: lines(
      ag,
      '# Add the action group to each alert rule that should page, for example:',
      'az monitor metrics alert update --resource-group MY_RG --name MY_RULE --add-action "$AG"',
      'az monitor activity-log alert action-group add --resource-group MY_RG --name MY_RULE --action-group "$AG"',
    ),
    note: `Or in the portal: Monitor › Alerts › Alert rules › a rule › Edit › Actions › Select action groups › opsvorn (in ${group}). The action group’s Test button sends a sample alert, which pages like a real one.`,
  };
}

/** Azure CLI commands for Cloud Shell, in the order to run them. */
export function azCliBlocks(o: AzureScriptOptions): ScriptBlock[] {
  const has = (s: CloudSignal) => o.signals.includes(s);
  const push = has('logs') || has('events');
  const g = sq(o.group);
  const blocks: ScriptBlock[] = [
    {
      label: 'Variables',
      code: lines(
        `SUBSCRIPTION=${sq(o.subscription)}`,
        'az account set --subscription "$SUBSCRIPTION"',
        push && `OPSVORN=${sq(o.base)}`,
        push && `OPSVORN_KEY=${sq(o.key)}`,
        needsGroup(o, 'cli') && `az group create --name ${g} --location ${sq(o.location)}`,
      ),
    },
  ];
  if (has('logs')) {
    blocks.push({
      label: 'Event Hub and forwarder',
      code: lines(
        '# An Event Hub, and a function that posts what it receives to Opsvorn:',
        'curl -fsSLO "$OPSVORN/install/azure.json"',
        `az deployment group create --resource-group ${g} --name opsvorn --template-file azure.json \\`,
        `  --parameters opsvornEndpoint="$OPSVORN" opsvornIngestKey="$OPSVORN_KEY"${o.activityLog ? '' : ' streamActivityLog=false'}`,
        `HUB=$(az deployment group show --resource-group ${g} --name opsvorn --query properties.outputs.eventHubName.value -o tsv)`,
        `RULE=$(az deployment group show --resource-group ${g} --name opsvorn --query properties.outputs.diagnosticsRuleId.value -o tsv)`,
      ),
      note: o.activityLog
        ? 'Streaming the subscription’s Activity Log (changes, Service Health, Resource Health) needs Owner, Contributor or Monitoring Contributor on the subscription.'
        : undefined,
    });
    blocks.push({
      label: 'Diagnostic settings',
      code: lines(
        '# Every log category of the App Service and Functions apps of a resource group:',
        'APP_RG=my-apps',
        'for id in $(az resource list --resource-group "$APP_RG" --resource-type Microsoft.Web/sites --query "[].id" -o tsv); do',
        '  az monitor diagnostic-settings create --name opsvorn --resource "$id" \\',
        '    --event-hub "$HUB" --event-hub-rule "$RULE" \\',
        `    --logs '[{"categoryGroup":"allLogs","enabled":true}]'`,
        'done',
        '# Requests and dependencies of a (workspace-based) Application Insights resource become traces:',
        'INSIGHTS=$(az resource show --resource-group "$APP_RG" --name my-insights --resource-type Microsoft.Insights/components --query id -o tsv)',
        'az monitor diagnostic-settings create --name opsvorn --resource "$INSIGHTS" \\',
        '  --event-hub "$HUB" --event-hub-rule "$RULE" \\',
        `  --logs '${JSON.stringify(INSIGHTS_CATEGORIES.map((category) => ({ category, enabled: true })))}'`,
      ),
      note: `The hub only takes logs of resources in its region (${o.location}): deploy it once per region. Change the resource type for other services, like Microsoft.Sql/servers/databases or Microsoft.ContainerService/managedClusters.`,
    });
  }
  if (has('events')) {
    blocks.push({
      label: 'Change events',
      code: lines(
        'az provider register --namespace Microsoft.EventGrid --wait',
        '# Event Grid checks the endpoint when the subscription is created: Opsvorn must be reachable.',
        'az eventgrid event-subscription create --name opsvorn \\',
        '  --source-resource-id "/subscriptions/$SUBSCRIPTION" \\',
        `  --endpoint "$OPSVORN${AZURE_PUSH_PATHS.eventGrid}?api_key=$OPSVORN_KEY" \\`,
        `  --included-event-types ${ARM_EVENT_TYPES.slice(0, 2).join(' ')} \\`,
        `    ${ARM_EVENT_TYPES.slice(2).join(' ')}`,
      ),
      note: has('logs') && o.activityLog ? 'The Activity Log has the same changes a few minutes later: Opsvorn stores each change once.' : undefined,
    });
  }
  if (has('alerts')) {
    blocks.push({
      label: 'Action group',
      code: lines(
        `az monitor action-group create --resource-group ${g} --name opsvorn --short-name opsvorn \\`,
        `  --action webhook opsvorn ${sq(o.alertUrl)} usecommonalertschema`,
      ),
    });
    blocks.push(attachBlock(o.group, `AG=$(az monitor action-group show --resource-group ${g} --name opsvorn --query id -o tsv)`));
  }
  if (has('metrics')) blocks.push(metricsBlock(o));
  return blocks;
}

/** The parameters file of the served template (deploy/azure/bicep/main.json). */
export function bicepParams(o: AzureScriptOptions): string {
  return lines(
    "using './azure.json'",
    '',
    `param opsvornEndpoint = ${bq(o.base)}`,
    "param opsvornIngestKey = readEnvironmentVariable('OPSVORN_INGEST_KEY')",
    !o.activityLog && 'param streamActivityLog = false',
  );
}

/** Event Grid and action group resources, for the chosen signals (null when neither). */
export function extrasBicep(o: AzureScriptOptions): string | null {
  const events = o.signals.includes('events');
  const alerts = o.signals.includes('alerts');
  if (!events && !alerts) return null;
  return lines(
    '// Sends ARM change events and Azure Monitor alerts to Opsvorn.',
    events && `param opsvornEndpoint string = ${bq(o.base)}`,
    events && '',
    events && '@secure()',
    events && 'param opsvornIngestKey string',
    events && alerts && '',
    alerts && '@secure()',
    alerts && 'param alertWebhookUrl string',
    events &&
      `
// The subscription's resource events. A subscription has a single system topic: if it already
// has one, add the event subscription below to it instead.
resource armEvents 'Microsoft.EventGrid/systemTopics@2022-06-15' = {
  name: 'opsvorn-arm-events'
  location: 'global'
  properties: {
    source: subscription().id
    topicType: 'Microsoft.Resources.Subscriptions'
  }
}

resource toOpsvorn 'Microsoft.EventGrid/systemTopics/eventSubscriptions@2022-06-15' = {
  parent: armEvents
  name: 'opsvorn'
  properties: {
    destination: {
      endpointType: 'WebHook'
      properties: {
        // Event Grid keeps the URL secret (reads return endpointBaseUrl), so the key can be in it.
        #disable-next-line use-secure-value-for-secure-inputs
        endpointUrl: '\${opsvornEndpoint}${AZURE_PUSH_PATHS.eventGrid}?api_key=\${opsvornIngestKey}'
      }
    }
    filter: {
      includedEventTypes: [
${ARM_EVENT_TYPES.map((t) => `        '${t}'`).join('\n')}
      ]
    }
    eventDeliverySchema: 'EventGridSchema'
  }
}`,
    alerts &&
      `
resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'opsvorn'
  location: 'global'
  properties: {
    groupShortName: 'opsvorn'
    enabled: true
    webhookReceivers: [
      {
        name: 'opsvorn'
        serviceUri: alertWebhookUrl
        useCommonAlertSchema: true
      }
    ]
  }
}

output actionGroupId string = actionGroup.id`,
  );
}

/** A diagnostic setting to add to the templates of the resources to collect. */
export const DIAGNOSTICS_BICEP = `@description('The diagnosticsRuleId output of the opsvorn deployment.')
param opsvornDiagnosticsRuleId string

// For example an App Service or Functions app:
resource app 'Microsoft.Web/sites@2024-04-01' existing = {
  name: 'my-app'
}

resource opsvornLogs 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'opsvorn'
  scope: app
  properties: {
    eventHubAuthorizationRuleId: opsvornDiagnosticsRuleId
    eventHubName: 'opsvorn-logs'
    logs: [
      {
        categoryGroup: 'allLogs'
        enabled: true
      }
    ]
  }
}`;

/** Bicep files and the commands that deploy them. */
export function bicepBlocks(o: AzureScriptOptions): ScriptBlock[] {
  const has = (s: CloudSignal) => o.signals.includes(s);
  const g = sq(o.group);
  const extras = extrasBicep(o);
  const blocks: ScriptBlock[] = [
    {
      label: 'Variables',
      code: lines(
        `SUBSCRIPTION=${sq(o.subscription)}`,
        'az account set --subscription "$SUBSCRIPTION"',
        (has('logs') || has('events')) && `export OPSVORN_INGEST_KEY=${sq(o.key)}`,
        has('alerts') && `OPSVORN_ALERT_URL=${sq(o.alertUrl)}`,
        needsGroup(o, 'bicep') && `az group create --name ${g} --location ${sq(o.location)}`,
      ),
    },
  ];
  if (has('logs')) {
    blocks.push({ label: 'opsvorn.bicepparam', code: bicepParams(o), note: 'The ingest key is read from OPSVORN_INGEST_KEY when deploying, so it isn’t saved in the file.' });
    blocks.push({
      label: 'Deploy the hub and the forwarder',
      code: lines(
        `curl -fsSLO ${sq(`${o.base}/install/azure.json`)}`,
        `az deployment group create --resource-group ${g} --name opsvorn --parameters opsvorn.bicepparam`,
        `az deployment group show --resource-group ${g} --name opsvorn --query properties.outputs.diagnosticsRuleId.value -o tsv`,
      ),
      note: o.activityLog ? 'Streaming the Activity Log needs Owner, Contributor or Monitoring Contributor on the subscription.' : undefined,
    });
    blocks.push({
      label: 'Diagnostic settings (in your templates)',
      code: DIAGNOSTICS_BICEP,
      note: `Pass the diagnosticsRuleId output printed above. Resources must be in the hub’s region (${o.location}). For Application Insights, scope the setting to the Microsoft.Insights/components resource with the categories ${INSIGHTS_CATEGORIES.join(', ')}.`,
    });
  }
  if (extras) {
    blocks.push({ label: 'opsvorn-extras.bicep', code: extras, note: has('events') ? 'Event Grid checks the endpoint when the subscription is created: Opsvorn must be reachable.' : undefined });
    blocks.push({
      label: 'Deploy the extras',
      code: lines(
        has('events') && 'az provider register --namespace Microsoft.EventGrid --wait',
        `az deployment group create --resource-group ${g} --name opsvorn-extras --template-file opsvorn-extras.bicep \\`,
        `  --parameters${has('events') ? ' opsvornIngestKey="$OPSVORN_INGEST_KEY"' : ''}${has('alerts') ? ' alertWebhookUrl="$OPSVORN_ALERT_URL"' : ''}`,
      ),
    });
  }
  if (has('alerts')) {
    blocks.push(attachBlock(o.group, `AG=$(az deployment group show --resource-group ${g} --name opsvorn-extras --query properties.outputs.actionGroupId.value -o tsv)`));
  }
  if (has('metrics')) blocks.push(metricsBlock(o));
  return blocks;
}
