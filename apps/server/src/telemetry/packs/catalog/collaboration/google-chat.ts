import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'google-chat',
  name: 'Google Chat',
  category: 'collaboration',
  link: '/channels?add=google_chat',
  description: 'Post alerts and recoveries to a Google Chat space through an incoming webhook.',
  overview: `Opsvorn posts alerts to Google Chat spaces with the summary, severity, service and links to open, acknowledge or resolve the alert. Attach the channel to monitors or escalation policy steps.`,
  logo: { monogram: 'GC', color: '#00AC47' },
  keywords: ['google chat', 'google workspace', 'hangouts chat', 'chat', 'notifications'],
  links: [{ label: 'Google Chat incoming webhooks', url: 'https://developers.google.com/workspace/chat/quickstart/webhooks' }],
  sources: [
    channelGuide('Connect a Google Chat space', [
      { title: 'Create an incoming webhook', body: 'In the space, open Apps & integrations → Webhooks → Add webhook and copy its URL.' },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Google Chat and paste the webhook URL.' },
    ]),
  ],
});
