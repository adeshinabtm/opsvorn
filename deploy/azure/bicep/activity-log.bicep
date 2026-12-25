// Streams a subscription's Activity Log to an Event Hub (a subscription-level diagnostic setting).
// main.bicep deploys it; it can also be deployed on its own, once per subscription:
//
//   az deployment sub create --location westeurope --template-file activity-log.bicep \
//     --parameters authorizationRuleId=<diagnosticsRuleId output of main.bicep> eventHubName=opsvorn-logs
targetScope = 'subscription'

@description('Resource id of an Event Hubs namespace authorization rule with Manage, Listen and Send.')
param authorizationRuleId string

@description('Event Hub that receives the Activity Log.')
param eventHubName string

@description('Name of the diagnostic setting.')
param settingName string = 'opsvorn'

@description('Activity Log categories to stream.')
param categories array = [
  'Administrative'
  'Security'
  'ServiceHealth'
  'Alert'
  'Recommendation'
  'Policy'
  'Autoscale'
  'ResourceHealth'
]

resource activityLog 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: settingName
  properties: {
    eventHubAuthorizationRuleId: authorizationRuleId
    eventHubName: eventHubName
    logs: [
      for category in categories: {
        category: category
        enabled: true
      }
    ]
  }
}
