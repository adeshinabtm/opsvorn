import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'voice',
  name: 'Voice call (Twilio)',
  category: 'collaboration',
  link: '/channels?add=twilio_voice',
  description: 'Phone the on-call engineer through Twilio: Opsvorn reads the alert aloud and the responder acknowledges or closes it with the keypad.',
  overview: `For pages that must wake someone up, Opsvorn places a phone call through your Twilio account. The call reads the alert summaries; pressing 4 acknowledges and 6 resolves them, so the escalation policy stops at the person who answered.

Responders add a voice contact method in their profile and choose in their notification rules how soon calls follow push or SMS.`,
  logo: { monogram: 'Tel', color: '#E11D48' },
  keywords: ['phone call', 'voice', 'twilio', 'paging', 'on-call', 'wake up'],
  sources: [
    channelGuide('Page by phone call', [
      { title: 'Connect Twilio', body: 'An admin enters the Twilio account SID, auth token and calling number under Settings → SMS & voice (Twilio).' },
      { title: 'Add numbers', body: 'Responders add a voice number under Profile → Contact methods; or add a Voice call (Twilio) channel for a fixed number.' },
    ]),
  ],
});
