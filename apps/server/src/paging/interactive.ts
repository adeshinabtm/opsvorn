// Two-way paging: per-recipient SMS reply codes, email reply addresses and the voice keypad menu.
import crypto from 'node:crypto';
import { and, desc, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import { alerts, auditLog, contactMethods, pagingReplyTokens, pagingSmsCodes, users } from '../db/schema';
import { ackAlert, escalateAlert, resolveAlert, type Actor } from '../engine/alerts';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { escapeXml } from '../notify/messages';
import { VOICE_ALERT_PROMPT, VOICE_CONFIRM_PROMPT } from '../notify/providers';
import { ROLE_RANK, type Role } from '../shared/types';
import { confirmRun } from './canary';

export type Verb = 'ack' | 'resolve' | 'escalate';

const CODE_TTL_MS = 24 * 3600_000;
const REPLY_TTL_MS = 7 * 86400_000;

// ------------------------------------------------------------------ SMS reply codes

/** A short code per recipient ("Reply 3a"): the same alert keeps its code for 24 hours, otherwise the lowest free one. */
export async function smsCodeFor(ctx: Ctx, contactMethodId: string, ref: { alertId?: number; canaryRunId?: string }): Promise<number> {
  return ctx.mutex.run(`smscode:${contactMethodId}`, async () => {
    const since = new Date(Date.now() - CODE_TTL_MS);
    const rows = await ctx.db
      .select()
      .from(pagingSmsCodes)
      .where(and(eq(pagingSmsCodes.contactMethodId, contactMethodId), gte(pagingSmsCodes.createdAt, since)));
    const same = rows.find((r) => (ref.alertId ? r.alertId === ref.alertId : ref.canaryRunId ? r.canaryRunId === ref.canaryRunId : false));
    if (same) return same.code;
    const used = new Set(rows.map((r) => r.code));
    let code = 1;
    while (used.has(code)) code++;
    await ctx.db.insert(pagingSmsCodes).values({ contactMethodId, code, alertId: ref.alertId ?? null, canaryRunId: ref.canaryRunId ?? null });
    return code;
  });
}

export type SmsCommand =
  | { kind: 'help' }
  | { kind: 'all'; verb: 'ack' | 'resolve' }
  | { kind: 'code'; code: number; verb: Verb }
  | { kind: 'confirm'; code: number | null }
  | { kind: 'unknown' };

const verbOf = (w: string): Verb => (w.startsWith('a') ? 'ack' : w.startsWith('e') ? 'escalate' : 'resolve');
const VERBS = 'a|ack|acknowledge|c|close|r|resolve|e|esc|escalate';

export function parseSmsReply(text: string): SmsCommand {
  const t = text.trim().toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
  if (/^(help|\?|info|commands)$/.test(t)) return { kind: 'help' };
  if (/^(aa|ack all|acknowledge all)$/.test(t)) return { kind: 'all', verb: 'ack' };
  if (/^(cc|close all|resolve all)$/.test(t)) return { kind: 'all', verb: 'resolve' };
  const direct = new RegExp(`^#?(\\d{1,7})\\s*(${VERBS})$`).exec(t);
  if (direct) return { kind: 'code', code: Number(direct[1]), verb: verbOf(direct[2]!) };
  const prefixed = new RegExp(`^(${VERBS})\\s*#?(\\d{1,7})$`).exec(t);
  if (prefixed) return { kind: 'code', code: Number(prefixed[2]), verb: verbOf(prefixed[1]!) };
  const bare = /^#?(\d{1,7})$/.exec(t);
  if (bare) return { kind: 'confirm', code: Number(bare[1]) };
  if (/^(yes|y|ok|confirm|confirmed|got it|received)$/.test(t)) return { kind: 'confirm', code: null };
  return { kind: 'unknown' };
}

const PAST: Record<Verb, string> = { ack: 'acknowledged', resolve: 'closed', escalate: 'escalated' };

export async function act(ctx: Ctx, alertId: number, verb: Verb, actor: Actor): Promise<{ changed: boolean; alert: typeof alerts.$inferSelect }> {
  if (verb === 'escalate') {
    const alert = await escalateAlert(ctx, alertId, actor);
    return { changed: true, alert };
  }
  return verb === 'ack' ? ackAlert(ctx, alertId, actor) : resolveAlert(ctx, alertId, actor);
}

const canAct = (role: string) => ROLE_RANK[role as Role] >= ROLE_RANK.responder;

/** Handles an inbound SMS from a registered number and returns the reply text. */
export async function handleSmsReply(ctx: Ctx, from: string, body: string): Promise<string> {
  const methods = from
    ? await ctx.db
        .select({ id: contactMethods.id, userId: contactMethods.userId, role: users.role })
        .from(contactMethods)
        .innerJoin(users, eq(users.id, contactMethods.userId))
        .where(sql`${contactMethods.type} in ('twilio_sms', 'twilio_voice') and ${contactMethods.config}->>'phone' = ${from}`)
    : [];
  if (!methods.length) return 'This number is not registered with Opsvorn.';
  const { userId, role } = methods[0]!;
  const cmd = parseSmsReply(body);
  if (cmd.kind === 'help') return 'Opsvorn: reply 1a to acknowledge, 1c to close, 1e to escalate (1 = the code in the page), aa to ack all, cc to close all.';
  if (cmd.kind === 'unknown') return "Sorry, I didn't understand. Reply e.g. 1a to acknowledge, 1c to close, 1e to escalate, or help.";
  const codes = await ctx.db
    .select()
    .from(pagingSmsCodes)
    .where(and(inArray(pagingSmsCodes.contactMethodId, methods.map((m) => m.id)), gte(pagingSmsCodes.createdAt, new Date(Date.now() - CODE_TTL_MS))))
    .orderBy(desc(pagingSmsCodes.createdAt));

  if (cmd.kind === 'confirm') {
    const row = cmd.code === null ? codes.find((c) => c.canaryRunId) : codes.find((c) => c.code === cmd.code);
    if (row?.canaryRunId) {
      const res = await confirmRun(ctx, row.canaryRunId, 'sms');
      return res.ok ? 'Thanks: test page confirmed. Paging to this phone works.' : res.message;
    }
    if (row?.alertId) return `Reply ${row.code}a to acknowledge alert #${row.alertId}, ${row.code}c to close it or ${row.code}e to escalate.`;
    return 'No test page is waiting for confirmation.';
  }

  if (!canAct(role)) return 'Your Opsvorn role cannot change alerts.';
  const actor: Actor = { userId, via: 'sms' };

  if (cmd.kind === 'all') {
    const ids = [...new Set(codes.map((c) => c.alertId).filter((x): x is number => x !== null))];
    const open = ids.length
      ? await ctx.db
          .select({ id: alerts.id, status: alerts.status })
          .from(alerts)
          .where(and(inArray(alerts.id, ids), ne(alerts.status, 'resolved')))
      : [];
    const targets = cmd.verb === 'ack' ? open.filter((a) => a.status === 'triggered') : open;
    let changed = 0;
    for (const a of targets) {
      try {
        if ((await act(ctx, a.id, cmd.verb, actor)).changed) changed++;
      } catch {
        // already handled elsewhere
      }
    }
    if (!targets.length) return `No open alerts to ${cmd.verb === 'ack' ? 'acknowledge' : 'close'}.`;
    return `${cmd.verb === 'ack' ? 'Acknowledged' : 'Closed'} ${changed} alert${changed === 1 ? '' : 's'}.`;
  }

  const row = codes.find((c) => c.code === cmd.code);
  if (row?.canaryRunId) {
    const res = await confirmRun(ctx, row.canaryRunId, 'sms');
    return res.ok ? 'Thanks: test page confirmed.' : res.message;
  }
  // Codes sent in the last 24 hours win; otherwise the number is an alert id (pages sent before reply codes).
  const alertId = row?.alertId ?? cmd.code;
  try {
    const { alert, changed } = await act(ctx, alertId, cmd.verb, actor);
    if (!changed) return `Alert #${alert.id} is already ${alert.status}.`;
    return `Alert #${alert.id} ${PAST[cmd.verb]}: ${alert.summary}`.slice(0, 300);
  } catch (err) {
    return `Could not update alert #${alertId}: ${errorMessage(err)}`;
  }
}

// ------------------------------------------------------------------ email replies

export async function replyTokenFor(ctx: Ctx, ref: { alertId?: number; canaryRunId?: string; userId: string | null; contactMethodId: string | null }): Promise<string> {
  const token = crypto.randomBytes(10).toString('hex');
  await ctx.db.insert(pagingReplyTokens).values({
    token,
    alertId: ref.alertId ?? null,
    canaryRunId: ref.canaryRunId ?? null,
    userId: ref.userId,
    contactMethodId: ref.contactMethodId,
    expiresAt: new Date(Date.now() + REPLY_TTL_MS),
  });
  return token;
}

/** The command in an email reply: the first line the person wrote (quoted history and signatures ignored). */
export function parseEmailCommand(text: string): Verb | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('>')) continue;
    if (/^on .+wrote:?$/i.test(line) || /^-{2,}/.test(line)) return null;
    const word = line.toLowerCase().replace(/^[^a-z]+/, '').split(/[^a-z]+/)[0] ?? '';
    if (['ack', 'acked', 'acknowledge', 'acknowledged', 'ok', 'on'].includes(word)) return word === 'on' ? null : 'ack';
    if (['resolve', 'resolved', 'close', 'closed', 'fixed', 'done'].includes(word)) return 'resolve';
    if (['escalate', 'escalated', 'esc'].includes(word)) return 'escalate';
    return null;
  }
  return null;
}

const emailAddress = (v: string) => (/<([^>]+)>/.exec(v)?.[1] ?? v).trim().toLowerCase();

/** Applies a reply sent to `r-<token>@<inbound domain>`. Only the paged address (or the account email) may act. */
export async function handleEmailReply(ctx: Ctx, token: string, from: string, text: string): Promise<{ ok: boolean; message: string }> {
  const [row] = await ctx.db
    .select()
    .from(pagingReplyTokens)
    .where(and(eq(pagingReplyTokens.token, token.toLowerCase()), gte(pagingReplyTokens.expiresAt, new Date())));
  if (!row) return { ok: false, message: 'Unknown or expired reply address' };
  const [user] = row.userId ? await ctx.db.select().from(users).where(eq(users.id, row.userId)) : [];
  const [cm] = row.contactMethodId ? await ctx.db.select().from(contactMethods).where(eq(contactMethods.id, row.contactMethodId)) : [];
  const allowed = [user?.email, cm?.config?.to as string | undefined].filter(Boolean).map((x) => emailAddress(String(x)));
  if (!allowed.includes(emailAddress(from))) return { ok: false, message: 'Sender does not match the address that was paged' };
  if (row.canaryRunId) return confirmRun(ctx, row.canaryRunId, 'email');
  if (!row.alertId || !user) return { ok: false, message: 'Nothing to act on' };
  if (!canAct(user.role)) return { ok: false, message: 'This role cannot change alerts' };
  const verb = parseEmailCommand(text);
  if (!verb) return { ok: false, message: 'No command found: reply with "ack", "resolve" or "escalate" on the first line' };
  try {
    const { alert, changed } = await act(ctx, row.alertId, verb, { userId: user.id, via: 'email' });
    await ctx.db.insert(auditLog).values({ userId: user.id, action: verb, entityType: 'alert', entityId: String(alert.id), meta: { via: 'email' } });
    return { ok: true, message: changed ? `Alert #${alert.id} ${PAST[verb]}` : `Alert #${alert.id} is already ${alert.status}` };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

// ------------------------------------------------------------------ voice keypad

/** TwiML body for a keypress on an alert call: 4 ack, 6 resolve, 8 escalate, 1 (or nothing) repeats. */
export async function voiceAlertResponse(ctx: Ctx, ids: number[], userId: string | null, digits: string, actionUrl: string): Promise<string> {
  const list = ids.filter((n) => Number.isInteger(n)).slice(0, 50);
  const verb: Verb | null = digits === '4' ? 'ack' : digits === '6' ? 'resolve' : digits === '8' ? 'escalate' : null;
  if (!verb) {
    const rows = list.length ? await ctx.db.select({ id: alerts.id, summary: alerts.summary, status: alerts.status }).from(alerts).where(inArray(alerts.id, list)) : [];
    const readout = digits === '1' ? rows.map((a) => `Alert ${a.id}, ${a.status}: ${a.summary.slice(0, 200)}.`).join(' ') : '';
    return `${readout ? `<Say>${escapeXml(readout)}</Say>` : ''}<Gather numDigits="1" timeout="10" action="${escapeXml(actionUrl)}" method="POST"><Say>${VOICE_ALERT_PROMPT}</Say></Gather><Say>Goodbye.</Say>`;
  }
  let actor: Actor = { userId: null, via: 'voice', name: 'notification recipient', decided: true };
  if (userId) {
    const [u] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, userId));
    if (u) actor = { userId: u.id, via: 'voice' };
  }
  const existing = list.length ? await ctx.db.select({ id: alerts.id, status: alerts.status }).from(alerts).where(inArray(alerts.id, list)) : [];
  let changed = 0;
  for (const a of existing) {
    if (a.status === 'resolved') continue;
    try {
      if ((await act(ctx, a.id, verb, actor)).changed) changed++;
    } catch {
      // ignore: the alert changed under us
    }
  }
  const past = { ack: 'acknowledged', resolve: 'resolved', escalate: 'escalated' }[verb];
  return `<Say>${changed === 1 ? `Alert ${past}` : `${changed} alerts ${past}`}. Goodbye.</Say><Hangup/>`;
}

/** TwiML body for a keypress on a canary test call: 1 confirms. */
export async function voiceCanaryResponse(ctx: Ctx, runId: string, digits: string, actionUrl: string): Promise<string> {
  if (digits === '1') {
    const res = await confirmRun(ctx, runId, 'voice');
    return `<Say>${res.ok ? 'Thank you. The test page is confirmed.' : escapeXml(res.message)} Goodbye.</Say><Hangup/>`;
  }
  return `<Gather numDigits="1" timeout="10" action="${escapeXml(actionUrl)}" method="POST"><Say>${VOICE_CONFIRM_PROMPT}</Say></Gather><Say>Goodbye.</Say>`;
}
