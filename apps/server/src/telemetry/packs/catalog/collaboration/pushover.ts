import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'pushover',
  name: 'Pushover',
  category: 'collaboration',
  link: '/channels?add=pushover',
  description: 'Push alerts to iOS, Android and desktop devices through Pushover, with priority set from the alert severity.',
  overview: `Pushover delivers reliable push notifications to phones, tablets and desktops. Opsvorn maps severities to Pushover priorities and links back to the alert. Use a user key for a person or a group key for a team.`,
  logo: { monogram: 'Po', color: '#249DF1' },
  keywords: ['pushover', 'push notifications', 'mobile', 'notifications'],
  links: [{ label: 'Pushover API', url: 'https://pushover.net/api' }],
  sources: [
    channelGuide('Push alerts with Pushover', [
      { title: 'Create an application', body: 'On pushover.net, register an application for Opsvorn and copy its API token, then copy your user (or group) key.' },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Pushover and enter the user key and application token.' },
    ]),
  ],
});
