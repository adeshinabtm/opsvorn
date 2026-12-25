// Slack interactive buttons: Acknowledge / Resolve / Escalate / Confirm receipt on Opsvorn messages.
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { auditLog, channels, contactMethods, pagingIdentities, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { ROLE_RANK, type Role } from '../shared/types';
import { confirmRun } from './canary';
import { act, type Verb } from './interactive';
import { loadPagingSettings } from './settings';

const MAX_SKEW_S = 5 * 60;
const slackApi = () => (process.env.OPSVORN_SLACK_API_URL || 'https://slack.com').replace(/\/+$/, '');

export function slackSignature(secret: string, timestamp: string, rawBody: string): string {
  return `v0=${crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
}

async function signingSecrets(ctx: Ctx): Promise<{ secrets: string[]; botTokens: string[] }> {
  const settings = await loadPagingSettings(ctx);
  const secrets = new Set<string>();
  const botTokens = new Set<string>();
  if (settings.slackSigningSecret) secrets.add(settings.slackSigningSecret);
  if (settings.slackBotToken) botTokens.add(settings.slackBotToken);
  const configs = [
    ...(await ctx.db.select({ config: channels.config }).from(channels).where(eq(channels.type, 'slack'))),
    ...(await ctx.db.select({ config: contactMethods.config }).from(contactMethods).where(eq(contactMethods.type, 'slack'))),
  ];
  for (const { config } of configs) {
    const c = (config ?? {}) as Record<string, unknown>;
    if (typeof c.signingSecret === 'string' && c.signingSecret) secrets.add(c.signingSecret);
    if (typeof c.botToken === 'string' && c.botToken) botTokens.add(c.botToken);
  }
  return { secrets: [...secrets], botTokens: [...botTokens] };
}

/** Checks X-Slack-Signature against every configured signing secret (5 minute replay window). */
export async function verifySlack(ctx: Ctx, headers: Record<string, unknown>, rawBody: string, now = Date.now()): Promise<boolean> {
  const ts = String(headers['x-slack-request-timestamp'] ?? '');
  const sig = String(headers['x-slack-signature'] ?? '');
  if (!/^\d+$/.test(ts) || !sig.startsWith('v0=')) return false;
  if (Math.abs(now / 1000 - Number(ts)) > MAX_SKEW_S) return false;
  const { secrets } = await signingSecrets(ctx);
  return secrets.some((secret) => {
    const expected = Buffer.from(slackSignature(secret, ts, rawBody));
    const given = Buffer.from(sig);
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  });
}

interface SlackUser {
  id: string;
  username?: string;
  name?: string;
  team_id?: string;
}

/** Finds the Opsvorn user behind a Slack member: a linked identity, or the Slack profile email (then linked). */
export async function opsvornUserForSlack(ctx: Ctx, slack: SlackUser): Promise<{ id: string; name: string; role: string } | null> {
  const [linked] = await ctx.db
    .select({ id: users.id, name: users.name, role: users.role })
    .from(pagingIdentities)
    .innerJoin(users, eq(users.id, pagingIdentities.userId))
    .where(and(eq(pagingIdentities.provider, 'slack'), eq(pagingIdentities.externalId, slack.id)));
  if (linked) return linked;
  const { botTokens } = await signingSecrets(ctx);
  for (const token of botTokens) {
    try {
      const res = await fetch(`${slackApi()}/api/users.info?user=${encodeURIComponent(slack.id)}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2500),
      });
      const out = (await res.json().catch(() => ({}))) as { ok?: boolean; user?: { profile?: { email?: string } } };
      const email = out.ok ? out.user?.profile?.email?.trim().toLowerCase() : undefined;
      if (!email) continue;
      const [u] = await ctx.db
        .select({ id: users.id, name: users.name, role: users.role })
        .from(users)
        .where(sql`lower(${users.email}) = ${email}`);
      if (!u) return null;
      await ctx.db.insert(pagingIdentities).values({ userId: u.id, provider: 'slack', externalId: slack.id }).onConflictDoNothing();
      return u;
    } catch {
      // try the next token
    }
  }
  return null;
}

function respond(responseUrl: string | undefined, text: string, inChannel: boolean): void {
  if (!responseUrl || !/^https?:\/\//.test(responseUrl)) return;
  fetch(responseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ response_type: inChannel ? 'in_channel' : 'ephemeral', replace_original: false, text }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => undefined);
}

export interface SlackActionResult {
  ok: boolean;
  message: string;
}

const PAST: Record<Verb, string> = { ack: 'acknowledged', resolve: 'resolved', escalate: 'escalated' };

/** Handles one `block_actions` payload. Returns what was done (also posted back to the channel). */
export async function handleSlackInteraction(ctx: Ctx, payload: Record<string, unknown>): Promise<SlackActionResult> {
  if (payload.type !== 'block_actions') return { ok: true, message: 'ignored' };
  const actions = (payload.actions ?? []) as Array<{ action_id?: string; value?: string }>;
  const action = actions.find((a) => a.action_id?.startsWith('opsvorn_'));
  if (!action?.value) return { ok: true, message: 'ignored' };
  const responseUrl = typeof payload.response_url === 'string' ? payload.response_url : undefined;
  const slackUser = (payload.user ?? {}) as SlackUser;
  const [kind, rest = ''] = action.value.split(':', 2) as [string, string];

  if (kind === 'confirm') {
    const res = await confirmRun(ctx, rest, 'slack');
    respond(responseUrl, res.ok ? `✅ Test page confirmed by <@${slackUser.id}>` : res.message, res.ok);
    return res;
  }
  if (kind !== 'ack' && kind !== 'resolve' && kind !== 'escalate') return { ok: false, message: 'Unknown action' };
  const ids = rest
    .split(',')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, 40);
  if (!ids.length) return { ok: false, message: 'No alerts in this action' };

  const user = slackUser.id ? await opsvornUserForSlack(ctx, slackUser) : null;
  if (!user) {
    const msg = 'Opsvorn does not know who you are. Add your Slack member ID to your Opsvorn profile (Profile → Slack), or ask an admin to configure a Slack bot token so Opsvorn can match your email.';
    respond(responseUrl, msg, false);
    return { ok: false, message: msg };
  }
  if (ROLE_RANK[user.role as Role] < ROLE_RANK.responder) {
    const msg = `Your Opsvorn role (${user.role}) cannot change alerts.`;
    respond(responseUrl, msg, false);
    return { ok: false, message: msg };
  }
  const verb = kind as Verb;
  const done: number[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    try {
      const res = await act(ctx, id, verb, { userId: user.id, via: 'slack' });
      if (res.changed) done.push(id);
      await ctx.db.insert(auditLog).values({ userId: user.id, action: verb, entityType: 'alert', entityId: String(id), meta: { via: 'slack', slackUser: slackUser.id } });
    } catch (err) {
      errors.push(`#${id}: ${errorMessage(err)}`);
    }
  }
  const list = done.map((id) => `#${id}`).join(', ');
  const message = done.length
    ? `${verb === 'ack' ? '🟠' : verb === 'resolve' ? '✅' : '⏫'} Alert${done.length > 1 ? 's' : ''} ${list} ${PAST[verb]} by ${user.name}`
    : errors.length
      ? `Could not ${verb} ${errors.join('; ')}`
      : `Nothing to do: already ${PAST[verb]}`;
  respond(responseUrl, message, done.length > 0);
  return { ok: done.length > 0 || !errors.length, message };
}
