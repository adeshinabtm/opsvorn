import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'gotify',
  name: 'Gotify',
  category: 'collaboration',
  link: '/channels?add=gotify',
  description: 'Push alerts to a self-hosted Gotify server and its Android app, with priority set from the alert severity.',
  overview: `Gotify is a self-hosted push notification server. Opsvorn posts alerts to a Gotify application with severities mapped to message priorities, and the Gotify Android app or web UI shows them.`,
  logo: { monogram: 'Go', color: '#3F7FBF' },
  keywords: ['gotify', 'self-hosted', 'push notifications', 'android'],
  links: [{ label: 'Gotify', url: 'https://gotify.net/docs/' }],
  sources: [
    channelGuide('Push alerts with Gotify', [
      { title: 'Create an application', body: 'In the Gotify web UI, open Apps → Create application and copy its token.' },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Gotify and enter the server URL and application token.' },
    ]),
  ],
});
