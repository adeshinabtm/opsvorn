// Streams Azure logs to Opsvorn. Creates an Event Hub that diagnostic settings write to, a Function
// App that runs the Opsvorn forwarder (../forwarder) and posts every batch to Opsvorn's POST
// /azure/logs, and (optionally) a diagnostic setting that streams this subscription's Activity Log
// to the hub. Point the diagnostic settings of other resources at the hub with the
// `diagnosticsRuleId` and `eventHubName` outputs (see ../README.md).
//
//   az group create --name opsvorn-logs --location westeurope
//   az deployment group create --resource-group opsvorn-logs --template-file main.bicep \
//     --parameters opsvornEndpoint=https://opsvorn.example.com opsvornIngestKey=<ingest key>
//
// main.json is the same template compiled to ARM JSON (`bicep build main.bicep`).

@description('Opsvorn\'s base URL, reachable from Azure. The forwarder posts to <opsvornEndpoint>/azure/logs.')
param opsvornEndpoint string

@secure()
@description('An Opsvorn ingest key (Data sources > Ingest keys).')
param opsvornIngestKey string

@description('Region of every resource. Diagnostic settings of regional resources need an Event Hub in the same region: deploy once per region you collect logs from.')
param location string = resourceGroup().location

@description('Start of the resource names: lowercase letters and digits, starting with a letter.')
@minLength(3)
@maxLength(11)
param namePrefix string = 'opsvorn'

@description('Event Hubs tier.')
@allowed([
  'Standard'
  'Premium'
])
param eventHubSku string = 'Standard'

@description('Throughput units (Standard: 1 unit = 1 MB/s or 1,000 events/s in) or processing units (Premium).')
@minValue(1)
@maxValue(16)
param eventHubCapacity int = 1

@description('Name of the Event Hub the diagnostic settings write to.')
param eventHubName string = 'opsvorn-logs'

@description('Partitions of the hub: up to this many forwarder instances read it in parallel.')
@minValue(1)
@maxValue(32)
param partitionCount int = 4

@description('Days the hub keeps events Opsvorn has not received yet (Standard: 1 to 7).')
@minValue(1)
@maxValue(7)
param retentionDays int = 1

@description('Stream this subscription\'s Activity Log to the hub. Needs Owner, Contributor or Monitoring Contributor on the subscription; set to false if you only have rights on the resource group.')
param streamActivityLog bool = true

@description('Activity Log categories to stream.')
param activityLogCategories array = [
  'Administrative'
  'Security'
  'ServiceHealth'
  'Alert'
  'Recommendation'
  'Policy'
  'Autoscale'
  'ResourceHealth'
]

@description('Deploy the forwarder code with the template. Set to false to deploy it yourself as a zip package (see ../README.md).')
param deployForwarderCode bool = true

var suffix = uniqueString(resourceGroup().id, namePrefix)
var namespaceName = '${namePrefix}-ehns-${suffix}'
var functionAppName = '${namePrefix}-fwd-${suffix}'
var storageAccountName = take(toLower('${namePrefix}${suffix}'), 24)

resource namespace 'Microsoft.EventHub/namespaces@2024-01-01' = {
  name: namespaceName
  location: location
  sku: {
    name: eventHubSku
    tier: eventHubSku
    capacity: eventHubCapacity
  }
  properties: {
    minimumTlsVersion: '1.2'
  }
}

resource hub 'Microsoft.EventHub/namespaces/eventhubs@2024-01-01' = {
  parent: namespace
  name: eventHubName
  properties: {
    partitionCount: partitionCount
    messageRetentionInDays: retentionDays
  }
}

// Diagnostic settings send through a namespace rule with Manage, Listen and Send.
resource diagnosticsRule 'Microsoft.EventHub/namespaces/authorizationRules@2024-01-01' = {
  parent: namespace
  name: 'opsvorn-diagnostics'
  properties: {
    rights: [
      'Manage'
      'Listen'
      'Send'
    ]
  }
}

// The forwarder only reads the hub.
resource listenRule 'Microsoft.EventHub/namespaces/eventhubs/authorizationRules@2024-01-01' = {
  parent: hub
  name: 'opsvorn-forwarder'
  properties: {
    rights: [
      'Listen'
    ]
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageAccountName
  location: location
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
  }
}

// Windows Consumption plan: billed per execution, scales out with the hub's partitions.
resource plan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: '${namePrefix}-plan-${suffix}'
  location: location
  sku: {
    name: 'Y1'
    tier: 'Dynamic'
  }
  properties: {}
}

var storageConnection = 'DefaultEndpointsProtocol=https;AccountName=${storage.name};EndpointSuffix=${environment().suffixes.storage};AccountKey=${storage.listKeys().keys[0].value}'

resource functionApp 'Microsoft.Web/sites@2024-04-01' = {
  name: functionAppName
  location: location
  kind: 'functionapp'
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      appSettings: [
        {
          name: 'AzureWebJobsStorage'
          value: storageConnection
        }
        {
          name: 'WEBSITE_CONTENTAZUREFILECONNECTIONSTRING'
          value: storageConnection
        }
        {
          name: 'WEBSITE_CONTENTSHARE'
          value: toLower(functionAppName)
        }
        {
          name: 'FUNCTIONS_EXTENSION_VERSION'
          value: '~4'
        }
        {
          name: 'FUNCTIONS_WORKER_RUNTIME'
          value: 'node'
        }
        {
          name: 'WEBSITE_NODE_DEFAULT_VERSION'
          value: '~22'
        }
        // The host.json settings of ../forwarder, for when the code is deployed with the template
        // (which only creates the function folder).
        {
          name: 'AzureFunctionsJobHost__extensionBundle__id'
          value: 'Microsoft.Azure.Functions.ExtensionBundle'
        }
        {
          name: 'AzureFunctionsJobHost__extensionBundle__version'
          value: '[4.*, 5.0.0)'
        }
        {
          name: 'AzureFunctionsJobHost__functionTimeout'
          value: '00:10:00'
        }
        {
          name: 'AzureFunctionsJobHost__extensions__eventHubs__maxEventBatchSize'
          value: '100'
        }
        {
          name: 'EVENT_HUB_NAME'
          value: hub.name
        }
        {
          name: 'EventHubConnection'
          value: listenRule.listKeys().primaryConnectionString
        }
        {
          name: 'OPSVORN_ENDPOINT'
          value: opsvornEndpoint
        }
        {
          name: 'OPSVORN_INGEST_KEY'
          value: opsvornIngestKey
        }
      ]
    }
  }
}

resource forwarder 'Microsoft.Web/sites/functions@2024-04-01' = if (deployForwarderCode) {
  parent: functionApp
  name: 'OpsvornForwarder'
  properties: {
    config: loadJsonContent('../forwarder/OpsvornForwarder/function.json')
    files: {
      'index.js': loadTextContent('../forwarder/OpsvornForwarder/index.js')
    }
  }
}

module activityLog 'activity-log.bicep' = if (streamActivityLog) {
  name: 'opsvorn-activity-log'
  scope: subscription()
  params: {
    authorizationRuleId: diagnosticsRule.id
    eventHubName: hub.name
    categories: activityLogCategories
  }
}

@description('Event Hubs namespace that receives the logs.')
output eventHubNamespace string = namespace.name

@description('Event Hub to name in diagnostic settings (az monitor diagnostic-settings create --event-hub).')
output eventHubName string = hub.name

@description('Authorization rule to name in diagnostic settings (az monitor diagnostic-settings create --event-hub-rule).')
output diagnosticsRuleId string = diagnosticsRule.id

@description('Function App running the forwarder.')
output functionAppName string = functionApp.name
