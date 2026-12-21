import type { PackDefInput } from '../../model';

type Source = NonNullable<PackDefInput['sources']>[number];
type Step = Source['steps'][number];

const ROUTE_STEP: Step = {
  title: 'Route alerts to it',
  body: 'Pick the channel under Notify on a monitor, or add it as a target on an escalation policy step so it is notified when that step fires. Use Send test on the channel to check delivery.',
};

/** Setup guide for a notification channel: provider steps, then routing. */
export const channelGuide = (title: string, steps: Step[]): Source => ({ kind: 'webhook', title, steps: [...steps, ROUTE_STEP] });
