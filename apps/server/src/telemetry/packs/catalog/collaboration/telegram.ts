import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'telegram',
  name: 'Telegram',
  category: 'collaboration',
  link: '/channels?add=telegram',
  description: 'Send alerts to a Telegram chat, group or channel through a bot.',
  overview: `Opsvorn sends alerts to Telegram through a bot you own: the summary, severity, service and links to open, acknowledge or resolve the alert. Works for personal chats, groups and broadcast channels.`,
  logo: { monogram: 'Tg', color: '#229ED9' },
  keywords: ['telegram', 'bot', 'chat', 'mobile', 'notifications'],
  links: [{ label: 'Telegram bots', url: 'https://core.telegram.org/bots/tutorial' }],
  sources: [
    channelGuide('Connect a Telegram chat', [
      { title: 'Create a bot', body: 'Talk to @BotFather, send /newbot and copy the bot token. Add the bot to the group or channel that should receive alerts.' },
      { title: 'Find the chat ID', body: 'Send a message in the chat, then open https://api.telegram.org/bot<TOKEN>/getUpdates and copy chat.id (group IDs are negative).' },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Telegram and enter the bot token and chat ID.' },
    ]),
  ],
});
