import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'slack',
  name: 'Slack',
  category: 'collaboration',
  link: '/channels?add=slack',
  description: 'Post alerts, acknowledgements and recoveries to Slack channels from monitors and escalation policies, with signed Acknowledge and Resolve links.',
  overview: `Slack is a notification channel in Opsvorn. Monitors can notify it directly, and escalation policy steps can post to it while they page people. Each message carries the alert summary, severity, service and a link to the alert, plus signed Acknowledge and Resolve links that work for a week without logging in. Follow-up messages report acknowledgements and recoveries.

Responders can also add Slack as a personal contact method in their profile, so on-call pages reach them in Slack as well as by push, SMS or phone.`,
  logo: { monogram: 'Sl', color: '#4A154B' },
  keywords: ['slack', 'chatops', 'chat', 'notifications', 'incoming webhook'],
  links: [{ label: 'Slack incoming webhooks', url: 'https://api.slack.com/messaging/webhooks' }],
  sources: [
    channelGuide('Connect a Slack channel', [
      {
        title: 'Create an incoming webhook',
        body: 'At api.slack.com/apps, create an app (or open an existing one), turn on Incoming Webhooks and add a webhook for the channel alerts should go to. Copy the webhook URL.',
      },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Slack and paste the webhook URL.' },
    ]),
  ],
});
