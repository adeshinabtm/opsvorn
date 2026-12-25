// Every email leaves through here. A workspace can connect its own mail server. A hosted organization
// that hasn't uses Opsvorn's, with a daily allowance so nobody can turn the shared sender into a spam relay.
import nodemailer from 'nodemailer';
import type Mail from 'nodemailer/lib/mailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
import { getSetting, setBuiltInSmtp, setSetting, type Ctx, type SmtpSettings } from '../engine/context';
import { trustedSocket } from '../lib/outbound-guard';

const USAGE = 'built_in_mail_usage';
const CONNECT_MS = 10_000;
/** One organization per process, see hosting/worker.ts. */
let hosted: Pick<Ctx, 'db' | 'mutex' | 'config'> | null = null;

/** Reads the shared mail server of a hosted worker from OPSVORN_MAIL_URL and OPSVORN_MAIL_FROM. */
export function hostedMailServer(root: string, url = process.env.OPSVORN_MAIL_URL, from = process.env.OPSVORN_MAIL_FROM): SmtpSettings | null {
  if (!url && !from) return null;
  if (!url || !from) throw new Error('Set OPSVORN_MAIL_URL and OPSVORN_MAIL_FROM together.');
  const at = new URL(url);
  const secure = at.protocol === 'smtps:';
  if (!secure && !(root.startsWith('http:') && at.protocol === 'smtp:' && at.hostname === '127.0.0.1')) {
    throw new Error('Use an authenticated smtps:// URL for OPSVORN_MAIL_URL.');
  }
  return {
    host: at.hostname,
    port: Number(at.port || (secure ? 465 : 587)),
    secure,
    from,
    ...(at.username ? { user: decodeURIComponent(at.username), pass: decodeURIComponent(at.password) } : {}),
  };
}

export function useHostedMail(ctx: Pick<Ctx, 'db' | 'mutex' | 'config'> | null, server: SmtpSettings | null): void {
  hosted = server && ctx;
  setBuiltInSmtp(server);
}

const today = () => new Date().toISOString().slice(0, 10);
/** Emails an organization may send each day through the operator's shared mail server, pages to on-call people not included. */
const DAILY_LIMIT = 2_000;

export async function hostedMailUsage(): Promise<{ sent: number; limit: number } | null> {
  if (!hosted) return null;
  const used = await getSetting(hosted.db, USAGE, { day: '', sent: 0 });
  return { sent: used.day === today() ? used.sent : 0, limit: DAILY_LIMIT };
}

async function takeAllowance(count: number): Promise<void> {
  const ctx = hosted;
  if (!ctx) return;
  await ctx.mutex.run('built-in-mail', async () => {
    const { sent, limit } = (await hostedMailUsage())!;
    if (sent + count > limit) {
      throw new Error(`Your organization's ${limit.toLocaleString('en-US')} emails for today are used up. The count starts again at 00:00 UTC. To send more, connect your own mail server in Settings.`);
    }
    await setSetting(ctx.db, USAGE, { day: today(), sent: sent + count });
  });
}

const recipients = (to: string) => to.split(/[,;]/).filter((x) => x.trim()).length;

function sender(smtp: SmtpSettings, name?: string): string {
  const from = smtp.from || smtp.user || 'opsvorn@localhost';
  const address = /<([^<>]+)>/.exec(from)?.[1];
  if (!name || (address && !smtp.builtIn)) return from;
  return `"${name.replace(/["\\\r\n]/g, '')}" <${address ?? from}>`;
}

export type OutgoingMail = Pick<Mail.Options, 'subject' | 'text' | 'html' | 'headers' | 'replyTo' | 'attachments'> & { to: string };

export interface MailerOptions {
  /** Shown as the sender when the workspace hasn't chosen a name itself. */
  name?: string;
  /** Reuses one connection for several messages. */
  pool?: boolean;
  /** Sent whatever the daily allowance says: pages to someone on call, and links to get back into an account. */
  always?: boolean;
}

/** Opsvorn's own server may be on its private network, which customers' checks can't reach. */
const ownConnection = (smtp: SmtpSettings): SMTPTransport.Options['getSocket'] => (_options, done) => {
  const socket = trustedSocket().connect({ host: smtp.host!, port: Number(smtp.port) });
  const failed = (err: Error) => done(err, false);
  socket.once('error', failed);
  socket.setTimeout(CONNECT_MS, () => socket.destroy(new Error('The mail server did not answer in time')));
  socket.once('connect', () => {
    socket.setTimeout(0);
    socket.off('error', failed);
    done(null, { connection: socket });
  });
};

export function openMailer(smtp: SmtpSettings, { name, pool, always }: MailerOptions = {}) {
  const server = {
    host: smtp.host,
    port: Number(smtp.port ?? 587),
    secure: Boolean(smtp.secure),
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
    connectionTimeout: CONNECT_MS,
    ...(smtp.builtIn ? { getSocket: ownConnection(smtp) } : {}),
  };
  const transport = pool ? nodemailer.createTransport({ ...server, pool: true, maxConnections: 1 }) : nodemailer.createTransport(server);
  return {
    async send(mail: OutgoingMail): Promise<{ messageId?: string }> {
      if (smtp.builtIn && !always) await takeAllowance(recipients(mail.to));
      return transport.sendMail({ from: sender(smtp, name), ...mail });
    },
    close: () => transport.close(),
  };
}

export async function sendOneMail(smtp: SmtpSettings, mail: OutgoingMail, options?: MailerOptions): Promise<{ messageId?: string }> {
  const mailer = openMailer(smtp, options);
  try {
    return await mailer.send(mail);
  } finally {
    mailer.close();
  }
}
