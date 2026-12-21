import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'ntfy',
  name: 'ntfy',
  category: 'collaboration',
  link: '/channels?add=ntfy',
  description: 'Push alerts to phones and desktops through ntfy.sh or a self-hosted ntfy server, with priority set from the alert severity.',
  overview: `ntfy delivers push notifications to its Android, iOS and web apps by topic. Opsvorn publishes alerts to a topic with critical pages at ntfy's max priority, and adds Acknowledge, Resolve and Open actions to each notification. Point it at ntfy.sh or your own server, with an access token for protected topics.`,
  logo: { monogram: 'nt', color: '#317F6F' },
  keywords: ['ntfy', 'push notifications', 'mobile', 'self-hosted', 'pub-sub'],
  links: [{ label: 'ntfy documentation', url: 'https://docs.ntfy.sh/' }],
  sources: [
    channelGuide('Push alerts with ntfy', [
      { title: 'Pick a topic', body: 'Choose a hard-to-guess topic name (or a protected topic on your server) and subscribe to it in the ntfy app.' },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → ntfy and enter the server URL (blank for ntfy.sh), the topic and an access token if needed.' },
    ]),
  ],
});
