import { board, count, definePack, gauge, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';

const I = '{instance:$instance}';

export default definePack({
  id: 'alertmanager',
  name: 'Prometheus Alertmanager',
  version: '1.0.0',
  category: 'observability',
  canonical: 'prometheus',
  description: 'Page through Opsvorn from existing Alertmanager routes, and watch Alertmanager itself: active and suppressed alerts, notifications sent and failed per integration, silences, cluster health and config reloads.',
  overview: `Keep your Prometheus alerting rules and let Opsvorn do the paging. An Alertmanager webhook receiver pointed at an Opsvorn service turns every firing alert into an Opsvorn alert, deduplicated by fingerprint, with labels, annotations, the runbook link and the generator URL, and resolves it when Alertmanager sends the resolved notification. Escalation policies, schedules, acknowledgements and status pages then apply as for any Opsvorn monitor; the severity label sets the urgency.

The pack also monitors Alertmanager, because a broken Alertmanager means silent pages: notifications that fail per integration (email, Slack, webhook…), configuration reloads that failed, cluster gossip health, and how many alerts are active, suppressed or silenced.`,
  logo: { monogram: 'AM', color: '#E6522C' },
  keywords: ['alertmanager', 'prometheus alerts', 'webhook', 'paging', 'routing', 'silences', 'inhibition', 'on-call'],
  links: [
    { label: 'Alertmanager webhook receiver', url: 'https://prometheus.io/docs/alerting/latest/configuration/#webhook_config' },
    { label: 'Alertmanager', url: 'https://prometheus.io/docs/alerting/latest/alertmanager/' },
  ],
  metrics: [
    gauge('alertmanager_alerts', 'alert', 'Alerts held, by state (active, suppressed, unprocessed).', undefined, true),
    count('alertmanager_alerts_received_total', 'alert', 'Alerts received from Prometheus, by status (firing, resolved).'),
    count('alertmanager_alerts_invalid_total', 'alert', 'Alerts rejected as invalid.'),
    count('alertmanager_notifications_total', 'notification', 'Notification attempts, by integration.'),
    count('alertmanager_notifications_failed_total', 'notification', 'Failed notifications, by integration.'),
    gauge('alertmanager_silences', 'silence', 'Silences, by state (active, pending, expired).'),
    gauge('alertmanager_config_last_reload_successful', null, '1 when the last configuration reload succeeded.'),
    gauge('alertmanager_cluster_members', 'member', 'Peers this Alertmanager sees in its cluster.'),
    gauge('alertmanager_cluster_health_score', null, 'Gossip health; 0 is healthy, higher is worse.'),
    gauge('alertmanager_dispatcher_aggregation_groups', 'group', 'Alert groups the dispatcher is tracking.'),
  ],
  sources: [
    {
      kind: 'webhook',
      title: 'Page through Opsvorn (webhook receiver)',
      steps: [
        {
          title: 'Create an Alertmanager integration',
          body: 'Open Services, pick the service that should own these alerts (its escalation policy decides who is paged) and add an Alertmanager integration on its Integrations card. Copy the URL it shows.',
        },
        {
          title: 'Add Opsvorn as a receiver',
          body: 'Route everything, or only the alerts that should page, to the Opsvorn receiver. send_resolved lets Opsvorn resolve its alert when the Prometheus alert clears.',
          snippet: {
            language: 'yaml',
            code: `route:
  receiver: opsvorn
  group_by: [alertname, service]

receivers:
  - name: opsvorn
    webhook_configs:
      - url: {{baseUrl}}/api/v1/integrations/<INTEGRATION_TOKEN>/alertmanager
        send_resolved: true
        max_alerts: 100`,
          },
        },
        {
          title: 'How alerts map',
          body: 'Each alert is deduplicated by its fingerprint. The summary annotation becomes the title; description, labels, runbook_url and generatorURL go into the details; severity (critical, high, warning, info) sets the urgency.',
        },
      ],
    },
    promGuide({
      exporter: "Alertmanager's metrics endpoint",
      port: 9093,
      job: 'alertmanager',
      host: 'alertmanager',
      intro: 'Alertmanager serves its own metrics on :9093/metrics.',
    }),
  ],
  dashboards: [
    board({
      title: 'Alertmanager overview',
      description: 'Alerts, notifications per integration, silences and cluster health.',
      vars: ['instance'],
      varMetric: 'alertmanager_alerts',
      rows: [
        row(
          3,
          qv('Active alerts', `max:alertmanager_alerts{instance:$instance, state:active}`, { reducer: 'last' }),
          qv('Suppressed alerts', `max:alertmanager_alerts{instance:$instance, state:suppressed}`, { reducer: 'last' }),
          qv('Failed notifications', `sum:alertmanager_notifications_failed_total${I}.as_count()`, { reducer: 'sum', warn: 1, crit: 10 }),
          qv('Config reload', `min:alertmanager_config_last_reload_successful${I}`, { reducer: 'min', below: true, crit: 1 }),
        ),
        row(
          5,
          ts('Alerts by state', `max:alertmanager_alerts${I} by {state}`),
          ts('Alerts received', `sum:alertmanager_alerts_received_total${I} by {status}.as_count()`, { display: 'bars' }),
        ),
        row(
          5,
          ts('Notifications by integration', `sum:alertmanager_notifications_total${I} by {integration}.as_count()`, { display: 'bars' }),
          ts('Failed notifications by integration', `sum:alertmanager_notifications_failed_total${I} by {integration}.as_count()`, { display: 'bars' }),
        ),
        row(
          5,
          ts('Silences by state', `max:alertmanager_silences${I} by {state}`),
          ts('Cluster members and health score', [`min:alertmanager_cluster_members${I} by {instance}`, `max:alertmanager_cluster_health_score${I} by {instance}`]),
        ),
        row(
          5,
          top('Integrations failing most', `sum:alertmanager_notifications_failed_total${I} by {integration}.as_count()`, { reducer: 'sum', w: 6 }),
          monitorSummary('alertmanager', { w: 6 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('notifications-failing', 'Alertmanager notifications fail', 'sum:alertmanager_notifications_failed_total{*} by {instance,integration}.as_count()', {
      critical: 5,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'critical',
      description: 'Notifications that failed in 15 minutes: those alerts reached nobody through that integration.',
      message: msg('{{value}} {{group.integration}} notifications failed on {{group.instance}}.', 'Check the receiver credentials and the Alertmanager log for "Notify for alerts failed".'),
    }),
    metricMonitor('config-reload', 'Alertmanager configuration reload failed', 'min:alertmanager_config_last_reload_successful{*} by {instance}', {
      critical: 1,
      comparator: '<',
      aggregation: 'last',
      multiAlert: true,
      severity: 'high',
      description: 'The last reload failed: Alertmanager keeps routing with the previous configuration.',
      message: msg('Alertmanager {{group.instance}} could not load its configuration.', 'Run amtool check-config.'),
    }),
    metricMonitor('cluster-health', 'Alertmanager cluster is unhealthy', 'max:alertmanager_cluster_health_score{*} by {instance}', {
      critical: 1,
      comparator: '>=',
      window: 900,
      aggregation: 'min',
      multiAlert: true,
      recommended: false,
      description: 'Gossip health has been degraded for 15 minutes: peers may send duplicate notifications or miss silences.',
      message: msg('Alertmanager {{group.instance}} reports cluster health score {{value}}.', 'Check connectivity on the cluster port (9094) between peers.'),
    }),
    metricMonitor('invalid-alerts', 'Alertmanager rejects alerts', 'sum:alertmanager_alerts_invalid_total{*} by {instance}.as_count()', {
      critical: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'Alerts Prometheus sent that Alertmanager rejected as invalid.',
      message: msg('{{group.instance}} rejected {{value}} alerts.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['alertmanager_'] },
  },
});
