// Live call routing: a Twilio number that pages a service and connects the caller to whoever is on call.
import { and, asc, eq, inArray } from 'drizzle-orm';
import { contactMethods, escalationPolicies, escalationSteps, pagingHotlines, services, users } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { createAlert } from '../engine/alerts';
import type { Ctx } from '../engine/context';
import { onCallUsers } from '../engine/escalation';
import { signToken, verifyToken } from '../lib/crypto';
import { errorMessage } from '../lib/util';
import { escapeXml } from '../notify/messages';
import { deliverableMethod } from './verify';

const MAX_NUMBERS = 5;
const DIAL_TIMEOUT_S = 25;

export const normalizePhone = (v: string) => v.replace(/[^\d+]/g, '');

export interface Responder {
  userId: string;
  name: string;
  phone: string;
}

/** People in the first escalation step of the service's policy, with a verified phone number. */
export async function hotlineResponders(ctx: Ctx, serviceId: string, at = new Date()): Promise<{ responders: Responder[]; onCall: string[] }> {
  const [service] = await ctx.db.select().from(services).where(eq(services.id, serviceId));
  const [policy] = service?.escalationPolicyId ? await ctx.db.select().from(escalationPolicies).where(eq(escalationPolicies.id, service.escalationPolicyId)) : [];
  if (!policy) return { responders: [], onCall: [] };
  const [first] = await ctx.db.select().from(escalationSteps).where(eq(escalationSteps.policyId, policy.id)).orderBy(asc(escalationSteps.position)).limit(1);
  const ids: string[] = [];
  for (const t of first?.targets ?? []) {
    if (t.type === 'user') ids.push(t.id);
    if (t.type === 'schedule') ids.push(...((await onCallUsers(ctx.db, t.id, at))?.users ?? []));
  }
  const unique = [...new Set(ids)];
  if (!unique.length) return { responders: [], onCall: [] };
  const people = await ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, unique));
  const methods = await ctx.db
    .select()
    .from(contactMethods)
    .where(and(inArray(contactMethods.userId, unique), inArray(contactMethods.type, ['twilio_voice', 'twilio_sms']), eq(contactMethods.enabled, true)));
  const responders: Responder[] = [];
  const seen = new Set<string>();
  for (const id of unique) {
    const person = people.find((p) => p.id === id);
    if (!person) continue;
    const mine = methods
      .filter((m) => m.userId === id && deliverableMethod(m, person.email))
      .sort((a, b) => (a.type === 'twilio_voice' ? 0 : 1) - (b.type === 'twilio_voice' ? 0 : 1));
    const phone = mine.map((m) => normalizePhone(String(m.config?.phone ?? ''))).find((p) => p.length >= 6);
    if (!phone || seen.has(phone)) continue;
    seen.add(phone);
    responders.push({ userId: id, name: person.name, phone });
  }
  return { responders: responders.slice(0, MAX_NUMBERS), onCall: people.map((p) => p.name) };
}

interface DialToken {
  a: 'hotline';
  h: string;
  alert: number;
  names: string[];
  exp: number;
}

const say = (text: string) => `<Say>${escapeXml(text)}</Say>`;

/** Answers an incoming hotline call. Returns the TwiML body. */
export async function hotlineCall(ctx: Ctx, params: Record<string, string>, actionBase: string): Promise<string> {
  const to = normalizePhone(params.To ?? '');
  const from = (params.From ?? '').trim() || 'an unknown number';
  const [line] = to ? await ctx.db.select().from(pagingHotlines).where(eq(pagingHotlines.phone, to)) : [];
  if (!line || !line.enabled) return `${say('This number is not in service. Goodbye.')}<Hangup/>`;
  await ctx.db
    .update(pagingHotlines)
    .set({ calls: line.calls + 1, lastCallAt: new Date() })
    .where(eq(pagingHotlines.id, line.id));

  let alertId: number | null = null;
  try {
    const { alert } = await createAlert(
      ctx,
      {
        serviceId: line.serviceId,
        summary: `Hotline call from ${from}`,
        details: `${line.name} (${line.phone}) received a call from ${from}${params.CallerName ? ` (${params.CallerName})` : ''}.${params.CallSid ? `\nCall SID: ${params.CallSid}` : ''}`,
        severity: 'critical',
        source: 'hotline',
        dedupKey: `hotline:${params.CallSid || `${from}:${Math.floor(Date.now() / 60_000)}`}`,
        meta: { hotline: { id: line.id, name: line.name, from, callSid: params.CallSid ?? null } },
      },
      { via: 'hotline', name: line.name },
    );
    alertId = alert.id;
  } catch (err) {
    ctx.log.error(`hotline ${line.name}: could not create the alert: ${errorMessage(err)}`);
  }

  const greeting = line.greeting.trim() || `You have reached ${line.name}.`;
  if (!line.connect || alertId === null) {
    return `${say(`${greeting} The on-call engineer has been paged and will get back to you.`)}<Hangup/>`;
  }
  const { responders } = await hotlineResponders(ctx, line.serviceId);
  if (!responders.length) {
    await addAlertLog(ctx.db, alertId, 'hotline', `Caller ${from} could not be connected: nobody on call has a verified phone number`);
    return `${say(`${greeting} The on-call engineer has been paged and will call you back.`)}<Hangup/>`;
  }
  const token = signToken({ a: 'hotline', h: line.id, alert: alertId, names: responders.map((r) => r.name), exp: Math.floor(Date.now() / 1000) + 3 * 3600 }, ctx.secret);
  const action = `${actionBase}?dial=${encodeURIComponent(token)}`;
  await addAlertLog(ctx.db, alertId, 'hotline', `Connecting caller ${from} to ${responders.map((r) => r.name).join(', ')}`);
  const numbers = responders.map((r) => `<Number>${escapeXml(r.phone)}</Number>`).join('');
  return `${say(`${greeting} Connecting you to the on-call engineer now.`)}<Dial timeout="${DIAL_TIMEOUT_S}" callerId="${escapeXml(to)}" action="${escapeXml(action)}" method="POST">${numbers}</Dial>`;
}

/** Twilio calls the Dial action when the bridged call ends or nobody answered. */
export async function hotlineDialResult(ctx: Ctx, token: string, params: Record<string, string>): Promise<string> {
  const t = verifyToken<DialToken>(token, ctx.secret);
  if (!t || t.a !== 'hotline') return '<Hangup/>';
  const status = params.DialCallStatus ?? '';
  if (status === 'completed' || status === 'answered') {
    const secs = Number(params.DialCallDuration ?? 0);
    await addAlertLog(ctx.db, t.alert, 'hotline', `Caller spoke with on-call${secs ? ` for ${Math.max(1, Math.round(secs / 60))} min` : ''}`);
    return '<Hangup/>';
  }
  await addAlertLog(ctx.db, t.alert, 'hotline', `Nobody answered the hotline transfer (${status || 'no answer'}); the alert keeps escalating`);
  return `${say('Nobody could answer right now. The on-call engineer has been paged and will call you back. Goodbye.')}<Hangup/>`;
}
