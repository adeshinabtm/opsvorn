import { inArray } from 'drizzle-orm';
import { coreOperation } from '../db/lanes';
import { channels } from '../db/schema';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { Severity } from '../shared/types';
import type { MessageState, OutMessage } from './messages';
import { channelDefs } from './channels';
import { recordSend } from './channels/health';
import { providers } from './providers';

/** Channel types that page through their own on-call product, so they only receive alerts. */
export const PAGING_CHANNEL_TYPES = new Set(['pagerduty', 'opsgenie', 'twilio_voice']);
for (const def of channelDefs) if (def.pagingOnly) PAGING_CHANNEL_TYPES.add(def.type);

export interface ChannelResult {
  channelId: string;
  name: string;
  ok: boolean;
  /** Not attempted: the channel is missing, disabled or a paging-only type. */
  skipped?: boolean;
  error?: string;
}

export interface NoticeInput {
  title: string;
  /** Plain text; Markdown-style links are left as is. */
  text: string;
  /** Link back into Opsvorn (absolute, or a path that gets the base URL prepended). */
  url: string;
  state?: MessageState;
  severity?: Severity;
  fields?: Array<{ name: string; value: string }>;
  data?: Record<string, unknown>;
  dedupKey?: string;
}

/** A message for `notifyChannels` (certificate expiring, workflow finished, flag rolled back ...). */
export function noticeMessage(ctx: Ctx, input: NoticeInput): OutMessage {
  const url = /^https?:\/\//.test(input.url) ? input.url : `${ctx.config.baseUrl.replace(/\/$/, '')}${input.url.startsWith('/') ? '' : '/'}${input.url}`;
  return {
    kind: 'notice',
    state: input.state ?? 'test',
    title: input.title,
    text: input.text,
    shortText: `${input.title}${input.text ? `: ${input.text}` : ''}`.slice(0, 300),
    severity: input.severity ?? 'info',
    url,
    fields: input.fields ?? [],
    ...(input.data ? { data: input.data } : {}),
    ...(input.dedupKey ? { dedupKey: input.dedupKey } : {}),
  };
}

/**
 * Sends one message to notification channels (Slack, Teams, email, webhooks ...) without creating an
 * alert, for news nobody has to act on. When someone must respond, page with createAlert() instead.
 */
export const notifyChannels = coreOperation(async (ctx: Ctx, channelIds: string[], msg: OutMessage): Promise<ChannelResult[]> => {
  const ids = [...new Set(channelIds)];
  if (!ids.length) return [];
  const list = await ctx.db.select().from(channels).where(inArray(channels.id, ids));
  const settings = await loadSystemSettings(ctx.db);
  const results: ChannelResult[] = ids
    .filter((id) => !list.some((ch) => ch.id === id))
    .map((id) => ({ channelId: id, name: '', ok: false, skipped: true, error: 'channel not found' }));
  for (const ch of list) {
    const provider = providers[ch.type];
    const skip = !ch.enabled ? 'channel is disabled' : !provider || PAGING_CHANNEL_TYPES.has(ch.type) ? `${ch.type} channels only receive alerts` : null;
    if (skip) {
      results.push({ channelId: ch.id, name: ch.name, ok: false, skipped: true, error: skip });
      continue;
    }
    const started = Date.now();
    try {
      await provider!.send(ch.config as Record<string, unknown>, msg, { settings, baseUrl: ctx.config.baseUrl });
      ctx.metrics.notificationsSent += 1;
      results.push({ channelId: ch.id, name: ch.name, ok: true });
    } catch (err) {
      ctx.metrics.notificationsFailed += 1;
      results.push({ channelId: ch.id, name: ch.name, ok: false, error: errorMessage(err).slice(0, 300) });
    }
    recordSend(ctx, ch.id, msg, results[results.length - 1]!, Date.now() - started);
  }
  return results;
});
