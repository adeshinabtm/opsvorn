import { defineTile } from '../../build';
import { channelGuide } from './_channel';

export default defineTile({
  id: 'webhook',
  name: 'Outgoing webhook',
  category: 'collaboration',
  link: '/channels?add=webhook',
  description: 'POST every alert state change as signed JSON to your own endpoint: ticketing, automation, chat bots or anything else.',
  overview: `The webhook channel sends a JSON document for every alert event (triggered, acknowledged, resolved, monitor down and up) to a URL you choose, with optional extra headers for authentication. With a signing secret, Opsvorn adds an X-Opsvorn-Signature header (HMAC-SHA256 of the body) so the receiver can verify the request came from Opsvorn.

Use it to open tickets, trigger runbook automation or feed alerts to tools without a native integration; Workflows can do the same with retries, branching and approvals.`,
  logo: { monogram: '{}', color: '#475569' },
  keywords: ['webhook', 'http', 'json', 'automation', 'hmac', 'ticketing', 'custom integration'],
  sources: [
    channelGuide('Send alerts to a webhook', [
      {
        title: 'Add the channel in Opsvorn',
        body: 'Open Notification channels, choose Add channel → Webhook, enter the URL and, optionally, a signing secret and extra headers such as Authorization.',
      },
      {
        title: 'Verify signatures',
        body: 'Compute the HMAC-SHA256 of the raw request body with the signing secret and compare it with the X-Opsvorn-Signature header.',
        snippet: {
          language: 'javascript',
          code: `import { createHmac, timingSafeEqual } from 'node:crypto';

const expected = createHmac('sha256', process.env.OPSVORN_WEBHOOK_SECRET).update(rawBody).digest('hex');
const received = String(req.headers['x-opsvorn-signature'] ?? '').replace(/^sha256=/, '');
const ok = received.length === expected.length && timingSafeEqual(Buffer.from(received), Buffer.from(expected));`,
        },
      },
    ]),
  ],
});
