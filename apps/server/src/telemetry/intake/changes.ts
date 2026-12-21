// Change events (deployments, configuration and infrastructure changes) detected by integrations:
// cloud audit logs and activity logs, platform release logs and deploy webhooks.
import type { Ctx } from '../../engine/context';

export type ChangeKind = 'deployment' | 'config' | 'feature_flag' | 'infrastructure' | 'alert' | 'custom';

export interface ChangeEventInput {
  /** Unix epoch milliseconds. */
  timestamp: number;
  kind: ChangeKind;
  title: string;
  /** Markdown. */
  text?: string;
  service?: string | null;
  env?: string | null;
  version?: string | null;
  tags: Record<string, string>;
  /** Integration that produced the event, e.g. "aws", "gcp", "azure", "heroku", "vercel". */
  source: string;
  url?: string | null;
  author?: string | null;
  alertType?: 'info' | 'success' | 'warning' | 'error';
  /** Stable id (e.g. a CloudTrail eventID) so redelivered events are stored once. */
  dedupKey?: string | null;
  /** Groups related events on the timeline (e.g. "deploy:checkout:prod:1.4.2"). */
  aggregationKey?: string | null;
}

export type ChangeEventSink = (ctx: Ctx, events: ChangeEventInput[]) => Promise<void>;

let sink: ChangeEventSink | null = null;

/** Sets where change events are stored (the events store at startup; tests may install a spy). */
export function setChangeEventSink(fn: ChangeEventSink | null): void {
  sink = fn;
}

/** Hands change events to the sink. Returns how many were passed on (0 while no sink is set). */
export async function recordChangeEvents(ctx: Ctx, events: ChangeEventInput[]): Promise<number> {
  const valid = events.filter((e) => Number.isFinite(e.timestamp) && e.title.trim());
  if (!sink || !valid.length) return 0;
  await sink(ctx, valid);
  return valid.length;
}
