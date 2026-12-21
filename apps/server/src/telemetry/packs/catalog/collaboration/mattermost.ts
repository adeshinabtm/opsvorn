import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'mattermost',
  name: 'Mattermost',
  category: 'collaboration',
  link: '/channels?add=mattermost',
  description: 'Post alerts and recoveries to a self-hosted Mattermost channel through an incoming webhook.',
  overview: `For teams that keep chat on their own infrastructure, Opsvorn posts alerts to Mattermost with the summary, severity, service and links to open, acknowledge or resolve the alert.`,
  logo: { monogram: 'Mm', color: '#0058CC' },
  keywords: ['mattermost', 'self-hosted chat', 'chat', 'notifications', 'incoming webhook'],
  links: [{ label: 'Mattermost incoming webhooks', url: 'https://developers.mattermost.com/integrate/webhooks/incoming/' }],
  sources: [
    channelGuide('Connect a Mattermost channel', [
      { title: 'Create an incoming webhook', body: 'In Mattermost, open Integrations → Incoming Webhooks → Add Incoming Webhook, pick the channel and copy the URL.' },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Mattermost and paste the webhook URL.' },
    ]),
  ],
});
