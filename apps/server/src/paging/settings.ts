// Organization-wide paging settings (stored in the `settings` table under the `paging` key).
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { randomToken } from '../lib/crypto';

export interface PagingSettings {
  /** Domain whose mail is forwarded to Opsvorn (MX at Mailgun/SendGrid/Postmark); enables inbound addresses and email replies. */
  inboundDomain: string;
  /** Secret path segment of the shared inbound email webhook. */
  inboundToken: string;
  /** Signing secret of the Slack app whose interactive buttons post to /integrations/slack/interactions. */
  slackSigningSecret: string;
  /** Bot token used to look up Slack users by email when attributing button clicks. */
  slackBotToken: string;
  /** Mailgun webhook signing key; when set, unsigned Mailgun posts are rejected. */
  mailgunSigningKey: string;
  /** Channels that receive paging-health notices (canary failures). */
  healthChannelIds: string[];
  /** Escalation policy of the auto-created "Paging health" service. */
  healthPolicyId: string | null;
  /** The "Paging health" service that canary failures alert on (created on first use). */
  healthServiceId: string | null;
}

export const SECRET_KEYS = ['slackSigningSecret', 'slackBotToken', 'mailgunSigningKey'] as const;

const DEFAULTS: Omit<PagingSettings, 'inboundToken'> = {
  inboundDomain: '',
  slackSigningSecret: '',
  slackBotToken: '',
  mailgunSigningKey: '',
  healthChannelIds: [],
  healthPolicyId: null,
  healthServiceId: null,
};

const cache = new WeakMap<Ctx, { at: number; value: PagingSettings }>();

export async function loadPagingSettings(ctx: Ctx, fresh = false): Promise<PagingSettings> {
  const hit = cache.get(ctx);
  if (!fresh && hit && Date.now() - hit.at < 10_000) return hit.value;
  const stored = await getSetting<Partial<PagingSettings>>(ctx.db, 'paging', {});
  let value: PagingSettings = { ...DEFAULTS, ...stored, inboundToken: stored.inboundToken ?? '' };
  if (!value.inboundToken) {
    value = { ...value, inboundToken: randomToken(18) };
    await setSetting(ctx.db, 'paging', value);
  }
  cache.set(ctx, { at: Date.now(), value });
  return value;
}

export async function savePagingSettings(ctx: Ctx, patch: Partial<PagingSettings>): Promise<PagingSettings> {
  const current = await loadPagingSettings(ctx, true);
  const next = { ...current, ...patch };
  await setSetting(ctx.db, 'paging', next);
  cache.set(ctx, { at: Date.now(), value: next });
  return next;
}

export function inboundAddress(settings: PagingSettings, localPart: string): string | null {
  const domain = settings.inboundDomain.trim().replace(/^@/, '');
  return domain ? `${localPart}@${domain}` : null;
}
