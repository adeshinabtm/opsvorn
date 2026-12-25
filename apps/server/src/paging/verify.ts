// Contact-method verification: phone numbers and email addresses must prove they reach their owner
// (6-digit code) before Opsvorn pages them, so a typo never silently swallows a page.
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, desc, eq, gte } from 'drizzle-orm';
import { contactMethods, pagingVerifications, users } from '../db/schema';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { sha256 } from '../lib/crypto';
import { badRequest, errorMessage, HttpError } from '../lib/util';
import type { OutMessage } from '../notify/messages';
import { providers } from '../notify/providers';

type ContactMethod = typeof contactMethods.$inferSelect;

export const VERIFIED_TYPES = new Set(['twilio_sms', 'twilio_voice', 'email']);
export type VerificationState = 'verified' | 'unverified' | 'not_required';

const CODE_TTL_MS = 10 * 60_000;
const MAX_SENDS = 3;
const SEND_WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 5;

const sameEmail = (a: unknown, b: string | null | undefined) =>
  Boolean(b) && String(a ?? '').trim().toLowerCase() === String(b).trim().toLowerCase();

/** The account email is proven at sign-up, so an email method pointing at it counts as verified. */
export function verificationState(cm: Pick<ContactMethod, 'type' | 'config' | 'verifiedAt'>, accountEmail: string | null | undefined): VerificationState {
  if (!VERIFIED_TYPES.has(cm.type)) return 'not_required';
  if (cm.verifiedAt) return 'verified';
  if (cm.type === 'email' && sameEmail(cm.config?.to, accountEmail)) return 'verified';
  return 'unverified';
}

export function deliverableMethod(cm: Pick<ContactMethod, 'type' | 'config' | 'verifiedAt'>, accountEmail: string | null | undefined): boolean {
  return verificationState(cm, accountEmail) !== 'unverified';
}

/** True when an update changes where the method delivers, which invalidates its verification. */
export function destinationChanged(type: string, before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  if (!VERIFIED_TYPES.has(type)) return !isDeepStrictEqual(before ?? {}, after ?? {});
  const key = type === 'email' ? 'to' : 'phone';
  return String(before?.[key] ?? '').trim() !== String(after?.[key] ?? '').trim();
}

const codeHash = (ctx: Ctx, cmId: string, code: string) => sha256(`${ctx.secret}:verify:${cmId}:${code}`);

function verificationMessage(ctx: Ctx, cm: ContactMethod, code: string): OutMessage {
  const spaced = code.split('').join(', ');
  return {
    kind: 'notice',
    state: 'test',
    title: `[Opsvorn] Your verification code is ${code}`,
    text: `Enter ${code} in Opsvorn to confirm that "${cm.name}" reaches you. The code expires in 10 minutes. If you did not ask for it, ignore this message.`,
    shortText: `Opsvorn verification code: ${code}. It expires in 10 minutes.`,
    severity: 'info',
    url: `${ctx.config.baseUrl.replace(/\/$/, '')}/profile`,
    fields: [],
    speech: `This is Opsvorn. Your verification code is ${spaced}. Again, your code is ${spaced}.`,
    voiceMenu: 'none',
  };
}

export async function sendVerification(ctx: Ctx, cm: ContactMethod): Promise<{ sentTo: string; expiresAt: Date }> {
  if (!VERIFIED_TYPES.has(cm.type)) throw badRequest('This contact method does not need verification');
  const since = new Date(Date.now() - SEND_WINDOW_MS);
  const recent = await ctx.db
    .select({ id: pagingVerifications.id })
    .from(pagingVerifications)
    .where(and(eq(pagingVerifications.contactMethodId, cm.id), gte(pagingVerifications.createdAt, since)));
  if (recent.length >= MAX_SENDS) throw new HttpError(429, 'Too many codes requested; wait a few minutes and try again');
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);
  const provider = providers[cm.type];
  if (!provider) throw badRequest(`Unknown contact method type "${cm.type}"`);
  try {
    await provider.send(cm.config, verificationMessage(ctx, cm, code), { settings: await loadSystemSettings(ctx.db), baseUrl: ctx.config.baseUrl });
  } catch (err) {
    throw badRequest(`Could not send the code: ${errorMessage(err)}`);
  }
  await ctx.db.insert(pagingVerifications).values({ contactMethodId: cm.id, codeHash: codeHash(ctx, cm.id, code), expiresAt });
  const sentTo = String(cm.type === 'email' ? (cm.config.to ?? '') : (cm.config.phone ?? ''));
  return { sentTo, expiresAt };
}

export async function confirmVerification(ctx: Ctx, cm: ContactMethod, code: string): Promise<ContactMethod> {
  const clean = code.replace(/\D/g, '');
  const [pending] = await ctx.db
    .select()
    .from(pagingVerifications)
    .where(and(eq(pagingVerifications.contactMethodId, cm.id), gte(pagingVerifications.expiresAt, new Date())))
    .orderBy(desc(pagingVerifications.createdAt))
    .limit(1);
  if (!pending) throw badRequest('No active code: send a new one');
  if (pending.attempts >= MAX_ATTEMPTS) throw badRequest('Too many wrong attempts: send a new code');
  const expected = Buffer.from(pending.codeHash);
  const actual = Buffer.from(codeHash(ctx, cm.id, clean));
  if (clean.length !== 6 || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    await ctx.db.update(pagingVerifications).set({ attempts: pending.attempts + 1 }).where(eq(pagingVerifications.id, pending.id));
    throw badRequest(pending.attempts + 1 >= MAX_ATTEMPTS ? 'Wrong code. Too many attempts: send a new code' : 'Wrong code, try again');
  }
  const [updated] = await ctx.db.update(contactMethods).set({ verifiedAt: new Date() }).where(eq(contactMethods.id, cm.id)).returning();
  await ctx.db.delete(pagingVerifications).where(eq(pagingVerifications.contactMethodId, cm.id));
  return updated!;
}

export async function accountEmail(ctx: Ctx, userId: string): Promise<string | null> {
  const [u] = await ctx.db.select({ email: users.email }).from(users).where(eq(users.id, userId));
  return u?.email ?? null;
}
