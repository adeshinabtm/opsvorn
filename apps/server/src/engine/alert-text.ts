// The lines of an alert's timeline that describe how it was created and escalated.
import { alertSourceLabel } from '../shared/alertsource';

/** A person's name, or what opened the alert on its own. */
export const createdText = (source: string, person?: string | null): string =>
  person ? `Created by ${person}` : `Created automatically (source: ${alertSourceLabel(source)})`;

const HOW: Record<string, string> = {
  web: 'in the app',
  api: 'through the API',
  slack: 'from Slack',
  sms: 'by text message',
  voice: 'by phone',
  link: 'from a notification',
  ai: 'with the assistant',
  mcp: 'through an AI assistant',
  app: 'in a custom app',
  workflow: 'in a workflow',
  pagerduty: 'through the Events API',
};

/** `via` is the channel a person used, or the reason when Opsvorn acted on its own. */
export function actedText(verb: string, name: string, via: string): string {
  if (HOW[via]) return `${verb} by ${name} ${HOW[via]}`;
  if (name === 'Opsvorn') return `${verb} automatically (${via})`;
  const plain = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  const implied = via === 'integration' || via === 'monitor' || plain(name).includes(plain(via));
  return implied ? `${verb} by ${name}` : `${verb} by ${name} (${via})`;
}

export interface StepPosition {
  /** Zero-based. */
  step: number;
  steps: number;
  /** Rounds completed before this one. */
  loops: number;
}

const position = (p: StepPosition) => `step ${p.step + 1} of ${p.steps}${p.loops ? ` (round ${p.loops + 1})` : ''}`;

export const stepPagedText = (p: StepPosition, reached: string[]): string => `Paged ${position(p)}: ${reached.join(', ')}`;

export const stepSkippedText = (p: StepPosition, notes: string[]): string =>
  `Nobody reached in ${position(p)}: ${notes.join(', ') || 'it pages no one'}. Moving on.`;

export function exhaustedText(pagedAnyone: boolean, rounds: number): string {
  const after = rounds > 1 ? ` after ${rounds} rounds` : '';
  return pagedAnyone
    ? `Nobody acknowledged${after}. The escalation policy has no steps left; the alert stays open.`
    : `Nobody was paged${after}: no step reached a person or channel. The alert stays open.`;
}
