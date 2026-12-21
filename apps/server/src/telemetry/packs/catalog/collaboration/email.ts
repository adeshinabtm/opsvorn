import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'email',
  name: 'Email',
  category: 'collaboration',
  link: '/channels?add=email',
  description: 'Email alerts to people and distribution lists through your SMTP server, with signed Acknowledge and Resolve links in every message.',
  overview: `Opsvorn sends alert emails through the SMTP server configured under Settings. An Email channel notifies one or more addresses (a team list, a ticketing inbox); responders can also add email as a personal contact method so escalation policies reach them directly.

Messages include the alert summary, severity, service, details and signed one-click Acknowledge and Resolve links.`,
  logo: { monogram: '@', color: '#0EA5E9' },
  keywords: ['email', 'smtp', 'mail', 'notifications', 'distribution list'],
  sources: [
    channelGuide('Send alerts by email', [
      { title: 'Configure SMTP', body: 'An admin sets the SMTP host, port, credentials and sender address under Settings → Email (SMTP).' },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Email and list the recipients, separated by commas.' },
    ]),
  ],
});
