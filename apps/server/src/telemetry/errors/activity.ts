// Issue timeline entries. The activity table doubles as the outbox of issue webhooks (see
// integrations.ts), so lifecycle changes are recorded here and nowhere else.
import { etActivity } from '../../db/schema';
import type { Ctx } from '../../engine/context';

export const ACTIVITY_KINDS = [
  'first_seen',
  'regression',
  'resolved',
  'unresolved',
  'ignored',
  'unignored',
  'archived',
  'assigned',
  'priority',
  'merged',
  'unmerged',
  'alert',
  'link',
  'comment',
  'release',
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface ActivityActor {
  userId?: string | null;
  name?: string;
}

export interface ActivityEntry {
  issueId: string;
  kind: ActivityKind;
  text?: string;
  data?: Record<string, unknown>;
  actor?: ActivityActor;
  ts?: Date;
}

export async function addActivity(ctx: Pick<Ctx, 'db'>, entries: ActivityEntry | ActivityEntry[]): Promise<void> {
  const list = Array.isArray(entries) ? entries : [entries];
  if (!list.length) return;
  await ctx.db.insert(etActivity).values(
    list.map((e) => ({
      issueId: e.issueId,
      kind: e.kind,
      text: (e.text ?? '').slice(0, 10_000),
      data: e.data ?? {},
      userId: e.actor?.userId ?? null,
      actor: (e.actor?.name ?? 'Opsvorn').slice(0, 200),
      ...(e.ts ? { ts: e.ts } : {}),
    })),
  );
}
