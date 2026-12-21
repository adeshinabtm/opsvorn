// Email for dashboard sharing: sign-in codes for invite-only links and scheduled reports. Uses the
// server's SMTP settings (Settings → Email).
import nodemailer from 'nodemailer';
import { loadSystemSettings, type Ctx, type SmtpSettings } from '../engine/context';

export interface MailAttachment {
  filename: string;
  content: Buffer | string;
  contentType: string;
  /** Referenced from the HTML as `cid:<cid>` (inline images). */
  cid?: string;
}

export interface MailMessage {
  to: string[];
  subject: string;
  text: string;
  html: string;
  attachments?: MailAttachment[];
}

export async function smtpSettings(ctx: Ctx): Promise<SmtpSettings | null> {
  const smtp = (await loadSystemSettings(ctx.db, true)).smtp;
  return smtp.host ? smtp : null;
}

const connection = (s: SmtpSettings) => ({
  host: s.host,
  port: Number(s.port ?? 587),
  secure: Boolean(s.secure),
  auth: s.user ? { user: s.user, pass: s.pass ?? '' } : undefined,
  connectionTimeout: 10_000,
});

function envelope(s: SmtpSettings, msg: MailMessage, to: string[]) {
  return {
    from: s.from || s.user || 'vigil@localhost',
    to: to.join(', '),
    subject: msg.subject,
    text: msg.text,
    html: msg.html,
    attachments: msg.attachments?.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType, ...(a.cid ? { cid: a.cid } : {}) })),
  };
}

export async function sendMail(ctx: Ctx, msg: MailMessage, smtp?: SmtpSettings | null): Promise<void> {
  const s = smtp ?? (await smtpSettings(ctx));
  if (!s) throw new Error('Email is not configured: set up SMTP in Settings → Email');
  await nodemailer.createTransport(connection(s)).sendMail(envelope(s, msg, msg.to));
}

/** Sends one copy per recipient (they don't see each other) over one connection. */
export async function sendEach(ctx: Ctx, msg: MailMessage, smtp?: SmtpSettings | null): Promise<{ sent: string[]; failed: Array<{ to: string; error: string }> }> {
  const s = smtp ?? (await smtpSettings(ctx));
  if (!s) throw new Error('Email is not configured: set up SMTP in Settings → Email');
  const transport = nodemailer.createTransport({ ...connection(s), pool: true, maxConnections: 1 });
  const sent: string[] = [];
  const failed: Array<{ to: string; error: string }> = [];
  try {
    for (const to of msg.to) {
      try {
        await transport.sendMail(envelope(s, msg, [to]));
        sent.push(to);
      } catch (err) {
        failed.push({ to, error: err instanceof Error ? err.message : String(err) });
        // The server is unreachable: the other recipients would fail the same way.
        if (!sent.length && failed.length >= 2 && failed.every((f) => f.error === failed[0]!.error)) {
          for (const rest of msg.to.slice(sent.length + failed.length)) failed.push({ to: rest, error: failed[0]!.error });
          break;
        }
      }
    }
  } finally {
    transport.close();
  }
  return { sent, failed };
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The sign-in email of an invite-only link: a 6-digit code and a one-click link. */
export function shareCodeEmail(opts: { title: string; code: string; magicUrl: string; minutes: number }): Omit<MailMessage, 'to'> {
  const title = escapeHtml(opts.title);
  return {
    subject: `Your code for ${opts.title}: ${opts.code}`,
    text: `Your sign-in code for the shared dashboard "${opts.title}" is ${opts.code}.\n\nOr open it directly: ${opts.magicUrl}\n\nThe code and link work once, for ${opts.minutes} minutes. If you did not ask for them, ignore this email.\n`,
    html: `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#18181b">
<div style="max-width:480px;margin:24px auto;background:#fff;border-radius:10px;padding:28px;border:1px solid #e4e4e7">
<div style="font-size:13px;color:#71717a">Opsvorn shared dashboard</div>
<h1 style="font-size:18px;margin:6px 0 18px">${title}</h1>
<p style="font-size:14px;margin:0 0 8px">Your sign-in code:</p>
<div style="font-size:30px;font-weight:700;letter-spacing:6px;font-family:ui-monospace,Menlo,monospace;margin:0 0 20px">${opts.code}</div>
<a href="${escapeHtml(opts.magicUrl)}" style="display:inline-block;background:#b53417;color:#fff;text-decoration:none;padding:10px 16px;border-radius:6px;font-size:14px">Open the dashboard</a>
<p style="font-size:12px;color:#71717a;margin:20px 0 0">The code and link work once, for ${opts.minutes} minutes. If you did not ask for them, ignore this email.</p>
</div></body></html>`,
  };
}
