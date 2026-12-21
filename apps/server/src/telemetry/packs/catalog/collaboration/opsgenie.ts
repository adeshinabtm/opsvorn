import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'opsgenie',
  name: 'Opsgenie',
  category: 'collaboration',
  link: '/channels?add=opsgenie',
  description: 'Create, acknowledge and close Opsgenie alerts from Opsvorn alerts through the Opsgenie Alert API, in the US or EU region.',
  overview: `An Opsgenie channel mirrors Opsvorn alerts into Opsgenie: a trigger creates an Opsgenie alert with the summary, details and priority, and acknowledging or resolving in Opsvorn acknowledges or closes it, matched by alias. Use it to keep Opsgenie schedules paging while you move rotations and escalation policies into Opsvorn.

Atlassian has announced Opsgenie's end of life; Opsvorn's own schedules, escalation policies, SMS, voice calls and push notifications replace it once teams are ready.`,
  logo: { monogram: 'Og', color: '#2684FF' },
  keywords: ['opsgenie', 'atlassian', 'paging', 'on-call', 'alerts', 'migration'],
  links: [{ label: 'Opsgenie API integration', url: 'https://support.atlassian.com/opsgenie/docs/create-a-default-api-integration/' }],
  sources: [
    channelGuide('Forward alerts to Opsgenie', [
      {
        title: 'Create an API integration',
        body: 'In Opsgenie, open the team → Integrations → Add integration → API, and copy the API key. Note whether the account is in the US or EU region.',
      },
      { title: 'Add the channel in Opsvorn', body: 'Open Notification channels, choose Add channel → Opsgenie, paste the API key and pick the region.' },
    ]),
  ],
});
