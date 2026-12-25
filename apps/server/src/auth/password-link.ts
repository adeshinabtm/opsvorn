// Getting people into their account by email: invitations, "Forgot password?" and the links admins send.
// A link carries a signed token bound to the current password, so it works once and nothing is stored.
import { and, eq, isNull } from 'drizzle-orm';
import { ssoProviders, users } from '../db/schema';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { hashPassword, signToken, verifyToken } from '../lib/crypto';
import { sendErrorText } from '../lib/outbound';
import { badRequest, forbidden } from '../lib/util';
import { sendOneMail } from '../notify/mail';
import { escapeHtml } from '../notify/messages';
import { setupIssue } from '../notify/providers';
import { loadSecurityPolicy } from '../platform/settings';
import type { UserRow } from '../platform/users';
import { passwordFingerprint, revokeUserSessions } from '.';

const HOUR_S = 3600;
const EXPIRED_LINK = 'This link has expired or was already used. Ask for a new one.';

interface PasswordToken {
  t: 'pw';
  u: string;
  /** Fingerprint of the password this link replaces. */
  h: string;
  exp: number;
}

export interface AccessLink {
  url: string;
  /** Null for the sign-in page of an organization with single sign-on. */
  expiresAt: string | null;
  emailed: boolean;
  /** Why the email wasn't sent; the link can still be shared another way. */
  error?: string;
}

/** People who sign in through the identity provider don't choose a password here. */
async function signsInWithSso(ctx: Ctx, user: UserRow): Promise<boolean> {
  const policy = await loadSecurityPolicy(ctx.db);
  if (policy.breakGlassUserIds.includes(user.id)) return false;
  if (policy.enforceSso) return true;
  if (user.passwordHash || user.source === 'local') return false;
  const [provider] = await ctx.db
    .select({ id: ssoProviders.id })
    .from(ssoProviders)
    .where(and(eq(ssoProviders.enabled, true), eq(ssoProviders.kind, 'oidc')))
    .limit(1);
  return Boolean(provider);
}

export async function userFromPasswordLink(ctx: Ctx, token: string): Promise<UserRow> {
  const payload = verifyToken<PasswordToken>(token, ctx.secret);
  if (!payload || payload.t !== 'pw') throw badRequest(EXPIRED_LINK);
  const [user] = await ctx.db.select().from(users).where(eq(users.id, payload.u));
  if (!user || user.deactivatedAt || user.kind === 'service' || passwordFingerprint(user.passwordHash) !== payload.h) throw badRequest(EXPIRED_LINK);
  if (await signsInWithSso(ctx, user)) throw forbidden('Your organization signs in with single sign-on, so you don’t need a password.');
  return user;
}

export async function setPasswordFromLink(ctx: Ctx, token: string, password: string): Promise<{ user: UserRow; invited: boolean }> {
  const before = await userFromPasswordLink(ctx, token);
  const passwordHash = await hashPassword(password);
  // Matching the old password keeps a link single-use even when it is sent twice at the same moment.
  const [user] = await ctx.db
    .update(users)
    .set({ passwordHash })
    .where(and(eq(users.id, before.id), before.passwordHash ? eq(users.passwordHash, before.passwordHash) : isNull(users.passwordHash)))
    .returning();
  if (!user) throw badRequest(EXPIRED_LINK);
  await revokeUserSessions(ctx, user.id);
  return { user, invited: !before.passwordHash };
}

interface LinkText {
  hours: number | null;
  subject: string;
  text: string;
  button: string;
  note: string;
}

function linkText(user: UserRow, place: string, { sso, by, asked }: { sso: boolean; by?: string; asked: boolean }): LinkText {
  if (sso)
    return {
      hours: null,
      subject: asked ? `How to sign in to ${place}` : by ? `${by} added you to ${place}` : `You were added to ${place}`,
      text: `You sign in to ${place} with single sign-on, using ${user.email}. There is no separate password.`,
      button: 'Sign in',
      note: 'If you didn’t expect this email, you can ignore it.',
    };
  if (!user.passwordHash)
    return {
      hours: 7 * 24,
      subject: asked ? `Finish joining ${place}` : by ? `${by} invited you to ${place}` : `You are invited to ${place}`,
      text: `${asked ? '' : by ? `${by} added you to ${place}. ` : `You were added to ${place}. `}Choose a password to sign in as ${user.email}.`,
      button: 'Choose a password',
      note: 'The link works once and expires in 7 days. If you didn’t expect this email, you can ignore it.',
    };
  if (asked)
    return {
      hours: 1,
      subject: `Choose a new password for ${place}`,
      text: `Someone asked for a new password for ${user.email}. If that was you, choose it here.`,
      button: 'Choose a new password',
      note: 'The link works once and expires in 1 hour. If it wasn’t you, ignore this email: your password stays the same.',
    };
  return {
    hours: 24,
    subject: `Choose a new password for ${place}`,
    text: `${by ?? 'An administrator'} sent you this link to choose a new password for ${user.email}.`,
    button: 'Choose a new password',
    note: 'The link works once and expires in 24 hours. Your current password works until you choose a new one.',
  };
}

const linkEmail = (t: LinkText, place: string, url: string) => ({
  subject: t.subject,
  text: `${t.text}\n\n${t.button}: ${url}\n\n${t.note}\n`,
  html: `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#18181b">
<div style="max-width:480px;margin:24px auto;background:#fff;border-radius:10px;padding:28px;border:1px solid #e4e4e7">
<div style="font-size:13px;color:#71717a">${escapeHtml(place)}</div>
<h1 style="font-size:18px;margin:6px 0 14px">${escapeHtml(t.subject)}</h1>
<p style="font-size:14px;line-height:1.5;margin:0 0 20px">${escapeHtml(t.text)}</p>
<a href="${escapeHtml(url)}" style="display:inline-block;background:#b53417;color:#fff;text-decoration:none;padding:10px 16px;border-radius:6px;font-size:14px">${escapeHtml(t.button)}</a>
<p style="font-size:12px;line-height:1.5;color:#71717a;margin:20px 0 0">${escapeHtml(t.note)}</p>
</div></body></html>`,
});

/**
 * Emails `user` a link to choose a password, or to the sign-in page when they use single sign-on.
 * `by` is the person who sends it; `asked` means they asked for it themselves on the sign-in page.
 */
export async function sendAccessLink(ctx: Ctx, user: UserRow, { by, asked = false }: { by?: string; asked?: boolean } = {}): Promise<AccessLink> {
  const settings = await loadSystemSettings(ctx.db);
  const place = settings.general.orgName ? `${settings.general.orgName} on Opsvorn` : 'Opsvorn';
  const text = linkText(user, place, { sso: await signsInWithSso(ctx, user), by, asked });
  const base = ctx.config.baseUrl.replace(/\/+$/, '');
  const exp = text.hours && Math.floor(Date.now() / 1000) + text.hours * HOUR_S;
  // The fragment keeps the token out of server and proxy logs.
  const url = exp ? `${base}/set-password#${signToken({ t: 'pw', u: user.id, h: passwordFingerprint(user.passwordHash), exp }, ctx.secret)}` : `${base}/login`;
  const link = { url, expiresAt: exp ? new Date(exp * 1000).toISOString() : null };
  const issue = setupIssue('email', settings);
  if (issue) return { ...link, emailed: false, error: issue };
  try {
    await sendOneMail(settings.smtp, { to: user.email, ...linkEmail(text, place, url) }, { name: place, always: asked });
    return { ...link, emailed: true };
  } catch (err) {
    return { ...link, emailed: false, error: sendErrorText(err) };
  }
}
