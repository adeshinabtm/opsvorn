import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'sms',
  name: 'SMS (Twilio)',
  category: 'collaboration',
  link: '/channels?add=twilio_sms',
  description: 'Page people by SMS through Twilio, and let them acknowledge or close alerts by replying to the text.',
  overview: `Opsvorn sends SMS pages through your Twilio account. Responders add their phone number as a contact method so escalation policies text them when they are on call; an SMS channel texts a fixed number for shared phones and NOC rotations.

Two-way: replying "12a" (or "ack 12") acknowledges alert 12 and "12c" closes it, authenticated by the sender's registered number.`,
  logo: { monogram: 'SMS', color: '#F22F46' },
  keywords: ['sms', 'text message', 'twilio', 'paging', 'on-call', 'two-way'],
  links: [{ label: 'Twilio messaging webhooks', url: 'https://www.twilio.com/docs/messaging/guides/webhook-request' }],
  sources: [
    channelGuide('Page by SMS', [
      {
        title: 'Connect Twilio',
        body: 'An admin enters the Twilio account SID, auth token and sending number under Settings → SMS & voice (Twilio). For replies, set the number\'s "A message comes in" webhook to {{baseUrl}}/api/v1/twilio/sms.',
      },
      { title: 'Add numbers', body: 'Responders add their number under Profile → Contact methods; or open Notification channels and add an SMS (Twilio) channel for a fixed number.' },
    ]),
  ],
});
