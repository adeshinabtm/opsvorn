import { defineTile } from '../../build';

export default defineTile({
  id: 'grafana',
  name: 'Grafana Alerting',
  category: 'observability',
  link: '/services',
  description: 'Page on Grafana alerts with Opsvorn on-call: a contact point that opens, deduplicates and resolves Opsvorn alerts with escalation, acknowledgement and incidents.',
  overview: `Keep the Grafana alert rules you have and let Opsvorn do the paging. Grafana sends firing and resolved notifications to an Opsvorn service integration; Opsvorn deduplicates them by fingerprint, follows the service's escalation policy (schedules, rotations, overrides, acknowledgement timeouts) and resolves the alert when Grafana does. Both unified alerting and legacy dashboard alerts are understood.

The dashboard, panel and silence links from Grafana are kept in the alert details, so responders land on the right panel.`,
  logo: { monogram: 'Gf', color: '#F46800' },
  keywords: ['grafana', 'grafana alerting', 'contact point', 'paging', 'on-call', 'alerts'],
  links: [{ label: 'Grafana webhook contact point', url: 'https://grafana.com/docs/grafana/latest/alerting/configure-notifications/manage-contact-points/integrations/webhook-notifier/' }],
  sources: [
    {
      kind: 'webhook',
      title: 'Grafana webhook contact point',
      steps: [
        {
          title: 'Create a Grafana integration in Opsvorn',
          body: 'Open Services, pick the service that should own these alerts (its escalation policy decides who is paged) and add a Grafana integration on its Integrations card. Copy the URL it shows.',
        },
        {
          title: 'Add the contact point',
          body: 'In Grafana, go to Alerting → Contact points → Add contact point, choose Webhook and paste the URL; or provision it from a file as below. Then send the alerts that should page to it with a notification policy.',
          snippet: {
            language: 'yaml',
            code: `apiVersion: 1
contactPoints:
  - orgId: 1
    name: opsvorn
    receivers:
      - uid: opsvorn
        type: webhook
        settings:
          url: {{baseUrl}}/api/v1/integrations/<INTEGRATION_TOKEN>/grafana
          httpMethod: POST`,
          },
        },
        {
          title: 'How alerts map',
          body: 'Each alert is deduplicated by its fingerprint. The summary annotation becomes the title; description, labels and the Grafana links go into the details; a severity label (critical, high, warning, info) sets the urgency.',
        },
      ],
    },
  ],
});
