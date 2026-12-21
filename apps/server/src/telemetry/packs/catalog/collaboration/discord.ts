import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'discord',
  name: 'Discord',
  category: 'collaboration',
  link: '/channels?add=discord',
  description: 'Post alerts and recoveries to a Discord channel as rich embeds through a channel webhook.',
  overview: `Opsvorn posts alerts to Discord as embeds colored by severity, with the summary, service, details and signed Acknowledge and Resolve links. Popular with open-source projects and gaming platforms that run their operations chat on Discord; responders can also add Discord as a personal contact method.`,
  logo: { monogram: 'Di', color: '#5865F2' },
  keywords: ['discord', 'chat', 'webhook', 'notifications'],
  links: [{ label: 'Discord webhooks', url: 'https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks' }],
  sources: [
    channelGuide('Connect a Discord channel', [
      { title: 'Create a channel webhook', body: 'In Discord, open Edit Channel → Integrations → Webhooks → New Webhook and copy its URL.' },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Discord and paste the webhook URL.' },
    ]),
  ],
});
