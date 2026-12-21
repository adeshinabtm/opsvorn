import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'pagerduty',
  name: 'PagerDuty',
  category: 'collaboration',
  link: '/channels?add=pagerduty',
  description: 'Forward Opsvorn alerts to PagerDuty with Events API v2, or receive PagerDuty Events v2 in Opsvorn: tools that page PagerDuty can page Opsvorn by changing one URL.',
  overview: `Opsvorn works with PagerDuty in both directions, which makes a gradual migration painless.

Outbound: a PagerDuty channel forwards Opsvorn alerts to a PagerDuty service with Events API v2. Triggers, acknowledgements and resolutions are sent with the same dedup key, so incidents stay in sync while teams still take pages in PagerDuty.

Inbound: Opsvorn serves a PagerDuty-compatible Events API v2 endpoint at /v2/enqueue. Any tool that already sends events to PagerDuty (Datadog, Grafana, Sentry, CI jobs, scripts) can page Opsvorn instead: keep the payload, swap events.pagerduty.com for your Opsvorn URL and use an Opsvorn service integration key as the routing_key.`,
  logo: { monogram: 'PD', color: '#06AC38' },
  keywords: ['pagerduty', 'events api v2', 'paging', 'on-call', 'incident', 'migration', 'routing key'],
  links: [{ label: 'PagerDuty Events API v2', url: 'https://developer.pagerduty.com/docs/events-api-v2/overview/' }],
  sources: [
    channelGuide('Forward alerts to PagerDuty', [
      {
        title: 'Create a PagerDuty integration',
        body: 'In PagerDuty, open the service → Integrations → Add an integration → Events API v2, and copy its integration (routing) key.',
      },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → PagerDuty and paste the routing key.' },
    ]),
    {
      kind: 'webhook',
      title: 'Page Opsvorn with PagerDuty events',
      steps: [
        {
          title: 'Create a PagerDuty-compatible integration key',
          body: 'Open Services, pick the service to page and add a PagerDuty integration on its Integrations card. The token it shows is the routing_key.',
        },
        {
          title: 'Point existing senders at Opsvorn',
          body: 'Replace https://events.pagerduty.com with your Opsvorn URL. trigger, acknowledge and resolve actions, dedup_key, severity, custom_details and links are honoured.',
          snippet: {
            language: 'bash',
            code: `curl -X POST {{baseUrl}}/v2/enqueue \\
  -H 'Content-Type: application/json' \\
  -d '{
    "routing_key": "<INTEGRATION_TOKEN>",
    "event_action": "trigger",
    "dedup_key": "disk-full/db-1",
    "payload": {"summary": "Disk 95% full on db-1", "source": "db-1", "severity": "critical"}
  }'`,
          },
        },
      ],
    },
  ],
});
