import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'teams',
  name: 'Microsoft Teams',
  category: 'collaboration',
  link: '/channels?add=teams',
  description: 'Post alerts to Microsoft Teams channels as Adaptive Cards through a Teams workflow webhook, from monitors and escalation policies.',
  overview: `Opsvorn posts alerts to Microsoft Teams as Adaptive Cards: the summary, severity, service and details, with buttons to open the alert and signed links to acknowledge or resolve it. It uses the Workflows app ("Post to a channel when a webhook request is received"), which replaces the retired Office 365 connectors.

Attach the channel to monitors, or to escalation policy steps so a Teams channel hears about every page.`,
  logo: { monogram: 'T', color: '#5059C9' },
  keywords: ['microsoft teams', 'teams', 'adaptive cards', 'workflows', 'chat', 'notifications'],
  links: [{ label: 'Teams workflows webhook', url: 'https://support.microsoft.com/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498' }],
  sources: [
    channelGuide('Connect a Teams channel', [
      {
        title: 'Create a workflow webhook',
        body: 'In Teams, open the channel menu → Workflows and pick "Post to a channel when a webhook request is received". Finish the wizard and copy the webhook URL it shows.',
      },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Microsoft Teams and paste the workflow URL.' },
    ]),
  ],
});
