// Inbound email: alerts by email (email sources) and replies to paging emails (r-<token>@<inbound domain>).
// Accepts the webhook formats of Mailgun, SendGrid Inbound Parse and Postmark, plus a plain JSON shape.
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { integrationKeys } from '../db/schema';
import type { Ctx } from '../engine/context';
import { HttpError, errorMessage } from '../lib/util';
import { handleEmailReply } from './interactive';
import { loadPagingSettings } from './settings';
import { ingestMapped, sourceRow, type Apply } from './sources';

export interface InboundEmail {
  provider: 'mailgun' | 'sendgrid' | 'postmark' | 'json';
  from: string;
  to: string[];
  subject: string;
  /** Full plain-text body. */
  text: string;
  /** Reply text without the quoted original, when the provider extracts it. */
  reply: string | null;
  autoReply: boolean;
}

export interface InboundOutcome {
  recipient: string;
  kind: 'reply' | 'alert' | 'ignored';
  ok: boolean;
  message: string;
  alertId?: number | null;
}

const MAX_MAILGUN_SKEW_S = 15 * 60;

// ------------------------------------------------------------------ parsing

/** Minimal multipart/form-data parser for webhook bodies: text fields only (attachments are skipped). */
export function parseMultipart(body: Buffer, contentType: string): Record<string, string> {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = m?.[1] ?? m?.[2];
  if (!boundary) throw new HttpError(400, 'multipart body without a boundary');
  const delimiter = Buffer.from(`--${boundary}`);
  const out: Record<string, string> = {};
  let pos = body.indexOf(delimiter);
  while (pos !== -1) {
    const start = pos + delimiter.length;
    if (body.subarray(start, start + 2).toString() === '--') break;
    const next = body.indexOf(delimiter, start);
    if (next === -1) break;
    const part = body.subarray(start, next);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      let value = part.subarray(headerEnd + 4);
      if (value.subarray(-2).toString() === '\r\n') value = value.subarray(0, -2);
      const disposition = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headers)?.[1] ?? '';
      const name = /\bname="([^"]*)"/i.exec(disposition)?.[1];
      const isFile = /\bfilename="/i.test(disposition);
      if (name && !isFile && out[name] === undefined) out[name] = value.toString('utf8');
    }
    pos = next;
  }
  return out;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
export const emailAddress = (v: string) => (/<([^>]+)>/.exec(v)?.[1] ?? v).trim().toLowerCase();

function splitAddresses(v: unknown): string[] {
  const list = Array.isArray(v) ? v.map(str) : str(v).split(',');
  return list.map(emailAddress).filter((x) => x.includes('@'));
}

function headerValue(raw: unknown, name: string): string {
  const lower = name.toLowerCase();
  if (Array.isArray(raw)) {
    for (const h of raw) {
      if (Array.isArray(h) && str(h[0]).toLowerCase() === lower) return str(h[1]);
      if (h && typeof h === 'object' && str((h as { Name?: unknown }).Name).toLowerCase() === lower) return str((h as { Value?: unknown }).Value);
    }
    return '';
  }
  if (typeof raw === 'string') {
    if (raw.trim().startsWith('[')) {
      try {
        return headerValue(JSON.parse(raw), name);
      } catch {
        return '';
      }
    }
    const re = new RegExp(`^${name.replace(/[-]/g, '\\-')}:\\s*(.*)$`, 'im');
    return re.exec(raw)?.[1]?.trim() ?? '';
  }
  return '';
}

const isAutoReply = (autoSubmitted: string, subject: string) =>
  (autoSubmitted !== '' && autoSubmitted.toLowerCase() !== 'no') || /^(auto(matic)?[ -]?reply|out of (the )?office|undeliverable|delivery status notification)/i.test(subject.trim());

/** Normalizes the provider webhook into one shape. */
export function normalizeInbound(body: Record<string, unknown>): InboundEmail | null {
  // Postmark: PascalCase JSON.
  if ('FromFull' in body || 'TextBody' in body || 'ToFull' in body) {
    const toFull = Array.isArray(body.ToFull) ? (body.ToFull as Array<{ Email?: string }>).map((x) => str(x.Email)) : [];
    const to = [...new Set([...splitAddresses(toFull), ...splitAddresses(body.OriginalRecipient), ...splitAddresses(body.To)])];
    const subject = str(body.Subject);
    return {
      provider: 'postmark',
      from: emailAddress(str((body.FromFull as { Email?: string } | undefined)?.Email) || str(body.From)),
      to,
      subject,
      text: str(body.TextBody),
      reply: str(body.StrippedTextReply) || null,
      autoReply: isAutoReply(headerValue(body.Headers, 'Auto-Submitted'), subject),
    };
  }
  // Mailgun routes: recipient / sender / body-plain / stripped-text.
  if ('body-plain' in body || 'stripped-text' in body || ('recipient' in body && 'sender' in body)) {
    const subject = str(body.subject ?? body.Subject);
    return {
      provider: 'mailgun',
      from: emailAddress(str(body.sender) || str(body.from ?? body.From)),
      to: splitAddresses(body.recipient ?? body.To ?? body.to),
      subject,
      text: str(body['body-plain']),
      reply: str(body['stripped-text']) || null,
      autoReply: isAutoReply(headerValue(body['message-headers'], 'Auto-Submitted'), subject),
    };
  }
  // SendGrid Inbound Parse: envelope JSON carries the real recipients.
  if ('envelope' in body || ('headers' in body && 'charsets' in body)) {
    let envelope: { to?: unknown; from?: unknown } = {};
    try {
      envelope = typeof body.envelope === 'string' ? JSON.parse(body.envelope) : ((body.envelope as typeof envelope) ?? {});
    } catch {
      envelope = {};
    }
    const subject = str(body.subject);
    return {
      provider: 'sendgrid',
      from: emailAddress(str(envelope.from) || str(body.from)),
      to: [...new Set([...splitAddresses(envelope.to), ...splitAddresses(body.to)])],
      subject,
      text: str(body.text) || str(body.html).replace(/<[^>]+>/g, ' '),
      reply: null,
      autoReply: isAutoReply(headerValue(body.headers, 'Auto-Submitted'), subject),
    };
  }
  if ('from' in body || 'subject' in body || 'to' in body) {
    const subject = str(body.subject);
    return {
      provider: 'json',
      from: emailAddress(str(body.from)),
      to: splitAddresses(body.to ?? body.recipient),
      subject,
      text: str(body.text ?? body.body ?? body.plain),
      reply: null,
      autoReply: isAutoReply(str(body.autoSubmitted ?? ''), subject),
    };
  }
  return null;
}

/** Mailgun signs `timestamp + token` with the webhook signing key (HMAC-SHA256, hex). */
export function verifyMailgun(body: Record<string, unknown>, signingKey: string, now = Date.now()): boolean {
  const ts = str(body.timestamp);
  const token = str(body.token);
  const signature = str(body.signature);
  if (!/^\d+$/.test(ts) || !token || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  if (Math.abs(now / 1000 - Number(ts)) > MAX_MAILGUN_SKEW_S) return false;
  const expected = crypto.createHmac('sha256', signingKey).update(ts + token).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature.toLowerCase()));
}

// ------------------------------------------------------------------ handling

async function emailSourceKey(ctx: Ctx, token: string) {
  if (!token || token.length > 128) return null;
  const [key] = await ctx.db.select().from(integrationKeys).where(eq(integrationKeys.token, token));
  if (!key) return null;
  const row = await sourceRow(ctx, key.id);
  return (row?.preset ?? key.type) === 'email' ? { key, row } : null;
}

async function toAlert(ctx: Ctx, found: NonNullable<Awaited<ReturnType<typeof emailSourceKey>>>, mail: InboundEmail, contentType: string, apply: Apply, recipient: string): Promise<InboundOutcome> {
  const payload = { from: mail.from, to: mail.to, subject: mail.subject, text: mail.text };
  const res = await ingestMapped(ctx, found.key, found.row, { body: payload, contentType, subject: mail.subject }, apply);
  const alertId = (res.alertId as number | null | undefined) ?? null;
  const message = res.action === 'trigger' ? `${res.created ? 'Created' : 'Deduplicated into'} alert #${alertId}` : `${String(res.action)}: ${Number(res.matched ?? 0)} alert(s)`;
  return { recipient, kind: 'alert', ok: true, message, alertId };
}

/**
 * Handles one inbound email webhook. `pathToken` is either the shared inbound token (one URL for the whole
 * inbound domain: recipients pick the source or reply token) or an email source's own key token.
 */
export async function handleInboundEmail(ctx: Ctx, pathToken: string, body: Record<string, unknown>, contentType: string, apply: Apply): Promise<InboundOutcome[]> {
  const settings = await loadPagingSettings(ctx);
  const shared = Boolean(settings.inboundToken) && pathToken.length === settings.inboundToken.length && crypto.timingSafeEqual(Buffer.from(pathToken), Buffer.from(settings.inboundToken));
  const direct = shared ? null : await emailSourceKey(ctx, pathToken);
  if (!shared && !direct) throw new HttpError(404, 'Unknown inbound address');

  // With a signing key, the shared webhook only takes signed Mailgun posts; a source's own URL (for tools that
  // post directly) is checked only when the post carries a signature.
  if (settings.mailgunSigningKey && (shared || 'signature' in body) && !verifyMailgun(body, settings.mailgunSigningKey)) {
    throw new HttpError(401, 'Invalid Mailgun signature');
  }
  const mail = normalizeInbound(body);
  if (!mail) throw new HttpError(400, 'Unrecognized inbound email payload');

  if (direct) return [await toAlert(ctx, direct, mail, contentType, apply, mail.to[0] ?? '')];

  const domain = settings.inboundDomain.trim().toLowerCase();
  const outcomes: InboundOutcome[] = [];
  for (const recipient of mail.to.slice(0, 10)) {
    const [local = '', host = ''] = recipient.split('@');
    if (domain && host !== domain) continue;
    const replyToken = /^r-([0-9a-f]{16,64})$/.exec(local)?.[1];
    if (replyToken) {
      if (mail.autoReply) {
        outcomes.push({ recipient, kind: 'ignored', ok: true, message: 'Automatic reply ignored' });
        continue;
      }
      const res = await handleEmailReply(ctx, replyToken, mail.from, mail.reply ?? mail.text);
      outcomes.push({ recipient, kind: 'reply', ...res });
      continue;
    }
    const found = await emailSourceKey(ctx, local);
    if (!found) {
      outcomes.push({ recipient, kind: 'ignored', ok: false, message: 'No email source uses this address' });
      continue;
    }
    if (mail.autoReply) {
      outcomes.push({ recipient, kind: 'ignored', ok: true, message: 'Automatic reply ignored' });
      continue;
    }
    // One bad recipient must not stop the others (and a 4xx would make the provider retry the whole message).
    outcomes.push(
      await toAlert(ctx, found, mail, contentType, apply, recipient).catch((err): InboundOutcome => ({ recipient, kind: 'alert', ok: false, message: errorMessage(err), alertId: null })),
    );
  }
  if (!outcomes.length) outcomes.push({ recipient: mail.to.join(', '), kind: 'ignored', ok: false, message: domain ? `No recipient at ${domain}` : 'No recipients' });
  return outcomes;
}
