import crypto from 'node:crypto';
import type { ProviderField, Severity } from '../../shared/types';
import { STATE_COLOR, STATE_EMOJI, type OutMessage } from '../messages';
import type { Config, RequestSpec } from './types';

export const s = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
export const trimSlash = (u: string): string => u.replace(/\/+$/, '');
export const clip = (v: string, n: number): string => (v.length > n ? `${v.slice(0, n - 1)}…` : v);
export const bool = (v: unknown): boolean => v === true || v === 'true' || v === 1 || v === '1';

/** The configured `apiUrl` override, or the vendor default, without a trailing slash. */
export const apiBase = (config: Config, fallback: string): string => trimSlash(s(config.apiUrl).trim() || fallback);

/** Splits "a, b\nc" style list fields. */
export const list = (v: unknown): string[] =>
  s(v)
    .split(/[\n,;]/)
    .map((x) => x.trim())
    .filter(Boolean);

// ------------------------------------------------------------------ fields

export const req = (key: string, label: string, type: ProviderField['type'] = 'text', extra: Partial<ProviderField> = {}): ProviderField => ({
  key,
  label,
  type,
  required: true,
  ...extra,
});
export const opt = (key: string, label: string, type: ProviderField['type'] = 'text', extra: Partial<ProviderField> = {}): ProviderField => ({
  key,
  label,
  type,
  required: false,
  ...extra,
});
export const sel = (key: string, label: string, options: string[], extra: Partial<ProviderField> = {}): ProviderField => ({
  key,
  label,
  type: 'select',
  required: false,
  options,
  ...extra,
});

/** Secret fields whose value is a URL (webhook URLs with an embedded token); validated as http(s). */
export const SECRET_URL_FIELDS = new WeakSet<ProviderField>();
export function secretUrl(key: string, label: string, placeholder: string, extra: Partial<ProviderField> = {}): ProviderField {
  const field = req(key, label, 'password', { placeholder, ...extra });
  SECRET_URL_FIELDS.add(field);
  return field;
}

export function checkHttpUrl(value: unknown, label: string): string | null {
  if (!s(value).trim()) return null;
  try {
    const u = new URL(s(value).trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? null : `${label} must be an http(s) URL`;
  } catch {
    return `${label} must be a valid URL`;
  }
}

// ------------------------------------------------------------------ requests

export const JSON_TYPE = { 'content-type': 'application/json' };
export const FORM_TYPE = { 'content-type': 'application/x-www-form-urlencoded' };

export function jsonPost(url: string, body: unknown, headers: Record<string, string> = {}, method = 'POST'): RequestSpec {
  return { method, url, headers: { ...JSON_TYPE, ...headers }, body: JSON.stringify(body) };
}

export function formPost(url: string, params: Record<string, string | string[] | undefined>, headers: Record<string, string> = {}): RequestSpec {
  return { method: 'POST', url, headers: { ...FORM_TYPE, ...headers }, body: formEncode(params) };
}

export function formEncode(params: Record<string, string | string[] | undefined>): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) out.append(k, x);
    else out.append(k, v);
  }
  return out.toString();
}

export const basic = (user: string, pass: string): string => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
export const bearer = (token: string): string => `Bearer ${token}`;
export const enc = encodeURIComponent;

export const hmacHex = (key: string | Buffer, data: string): string => crypto.createHmac('sha256', key).update(data).digest('hex');
export const hmacB64 = (key: string | Buffer, data: string): string => crypto.createHmac('sha256', key).update(data).digest('base64');
export const sha1 = (v: string): string => crypto.createHash('sha1').update(v).digest('hex');

/**
 * PEM keys pasted into a single-line (password) field arrive with literal "\n" sequences or with
 * the line breaks stripped; both are rebuilt into a parseable PEM block.
 */
export function pem(v: unknown): string {
  const text = s(v).trim().replace(/\\n/g, '\n');
  const m = /^(-----BEGIN [A-Z0-9 ]+-----)\s*([\s\S]*?)\s*(-----END [A-Z0-9 ]+-----)$/.exec(text);
  if (!m) return text;
  const body = m[2]!.replace(/\s+/g, '');
  return `${m[1]}\n${body.match(/.{1,64}/g)?.join('\n') ?? ''}\n${m[3]}\n`;
}

/** Whether a value parses as a private key (RSA or EC, PKCS#1 or PKCS#8). */
export function privateKeyError(v: unknown, label: string): string | null {
  if (!s(v).trim()) return null;
  try {
    crypto.createPrivateKey(pem(v));
    return null;
  } catch {
    return `${label} is not a valid PEM private key`;
  }
}

/** A compact RS256 JWT (Vonage applications, Google service accounts). */
export function jwtRS256(claims: Record<string, unknown>, privateKey: string, header: Record<string, unknown> = {}): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const head = `${b64({ alg: 'RS256', typ: 'JWT', ...header })}.${b64(claims)}`;
  return `${head}.${crypto.sign('RSA-SHA256', Buffer.from(head), pem(privateKey)).toString('base64url')}`;
}

// ------------------------------------------------------------------ message semantics

export type Action = 'trigger' | 'ack' | 'resolve';

/** Maps Vigil states onto the trigger / acknowledge / resolve lifecycle incident tools share. */
export function actionOf(msg: OutMessage): Action {
  if (msg.state === 'acknowledged') return 'ack';
  if (msg.state === 'resolved' || msg.state === 'up') return 'resolve';
  return 'trigger';
}

/** The key that ties a trigger to its later acknowledge and resolve (matches alert dedup keys). */
export function dedupOf(msg: OutMessage): string | undefined {
  if (msg.dedupKey) return msg.dedupKey;
  if (msg.monitorId) return `monitor:${msg.monitorId}`;
  if (msg.alertId) return `alert:${msg.alertId}`;
  return undefined;
}

/** A dedup key that is always present: tests and notices get a per-message key. */
export function dedupOrTitle(msg: OutMessage): string {
  return dedupOf(msg) ?? `vigil:${sha1(`${msg.kind}:${msg.title}`).slice(0, 16)}`;
}

export const isResolved = (msg: OutMessage): boolean => msg.state === 'resolved' || msg.state === 'up';
export const emoji = (msg: OutMessage): string => STATE_EMOJI[msg.state] ?? '🔔';
export const color = (msg: OutMessage): string => STATE_COLOR[msg.state] ?? '#2563eb';
export const colorInt = (msg: OutMessage): number => parseInt(color(msg).slice(1), 16);

/** Severity by our four levels; each tool maps these onto its own vocabulary. */
export const sevMap = <T>(map: Record<Severity, T>) => (msg: OutMessage): T => map[msg.severity] ?? map.critical;

export interface Link {
  label: string;
  url: string;
}

export function links(msg: OutMessage): Link[] {
  // Confirm / escalate links are optional extras some message builders add.
  const extra = msg as OutMessage & { confirmUrl?: string; escalateUrl?: string };
  const out: Link[] = [];
  if (extra.confirmUrl) out.push({ label: 'Confirm receipt', url: extra.confirmUrl });
  if (msg.ackUrl) out.push({ label: 'Acknowledge', url: msg.ackUrl });
  if (msg.resolveUrl) out.push({ label: 'Resolve', url: msg.resolveUrl });
  if (extra.escalateUrl) out.push({ label: 'Escalate', url: extra.escalateUrl });
  out.push({ label: 'Open in Opsvorn', url: msg.url });
  return out;
}

/** Text plus "Name: value" lines, no links. */
export function body(msg: OutMessage): string {
  const parts = [msg.text];
  if (msg.fields.length) parts.push(msg.fields.map((f) => `${f.name}: ${f.value}`).join('\n'));
  return parts.filter(Boolean).join('\n\n');
}

/** A complete plain-text rendering: body and links. */
export function plain(msg: OutMessage): string {
  return [body(msg), links(msg).map((l) => `${l.label}: ${l.url}`).join('\n')].filter(Boolean).join('\n\n');
}

/** Markdown with a bold title, field lines and action links. */
export function markdown(msg: OutMessage, opts: { title?: boolean; links?: boolean; style?: 'md' | 'slack' } = {}): string {
  const style = opts.style ?? 'md';
  const b = (x: string) => (style === 'slack' ? `*${x}*` : `**${x}**`);
  const link = (l: Link) => (style === 'slack' ? `<${l.url}|${l.label}>` : `[${l.label}](${l.url})`);
  const parts: string[] = [];
  if (opts.title !== false) parts.push(`${emoji(msg)} ${b(msg.title)}`);
  if (msg.text) parts.push(msg.text);
  if (msg.fields.length) parts.push(msg.fields.map((f) => `${b(f.name)}: ${f.value}`).join('\n'));
  if (opts.links !== false) parts.push(links(msg).map(link).join(' · '));
  return parts.join('\n\n');
}

const escHtml = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Small HTML rendering for chat tools that accept HTML (Matrix, Pushbullet ...). */
export function htmlBody(msg: OutMessage): string {
  const parts = [`<b>${escHtml(`${emoji(msg)} ${msg.title}`)}</b>`];
  if (msg.text) parts.push(escHtml(msg.text).replace(/\n/g, '<br>'));
  if (msg.fields.length) parts.push(msg.fields.map((f) => `<b>${escHtml(f.name)}</b>: ${escHtml(f.value)}`).join('<br>'));
  parts.push(links(msg).map((l) => `<a href="${escHtml(l.url)}">${escHtml(l.label)}</a>`).join(' · '));
  return parts.join('<br><br>');
}

/** What SMS providers send: the short text and a link, capped like the built-in Twilio SMS. */
export function smsText(msg: OutMessage): string {
  return [msg.shortText, msg.url].filter(Boolean).join('\n').slice(0, 640);
}

/** What push providers show under the title. */
export function pushText(msg: OutMessage): string {
  return clip(body(msg) || msg.shortText, 1000);
}

/** What voice providers read out. */
export function voiceScript(msg: OutMessage): string {
  const what = msg.state === 'acknowledged' ? 'acknowledged' : isResolved(msg) ? 'resolved' : msg.state === 'test' ? 'test' : 'alert';
  const intro = what === 'test' ? 'This is a test call from Opsvorn.' : `This is Opsvorn with a ${msg.severity} ${what}.`;
  // Also read pages queued before the rename as "Alert 12: Disk full, on the Billing service".
  const text = msg.shortText
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s*\[([^\]]+)\]\s*$/, ', on the $1 service')
    .replace(/\b(?:Opsvorn|Vigil) #(\d+)/g, 'Alert $1')
    .replace(/^(?:Opsvorn|Vigil): /, '')
    .replace(/[[\]#*_`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]$/, '');
  return clip(`${intro} ${text}. Check Opsvorn for details.`, 900);
}

// ------------------------------------------------------------------ SMS segments

const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€\f';

/** Characters and segments an SMS costs (GSM-7 when possible, otherwise UCS-2). */
export function smsSegments(text: string): { encoding: 'GSM-7' | 'UCS-2'; chars: number; segments: number } {
  let septets = 0;
  let gsm = true;
  for (const ch of text) {
    if (GSM_BASIC.includes(ch)) septets += 1;
    else if (GSM_EXT.includes(ch)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) return { encoding: 'GSM-7', chars: septets, segments: septets === 0 ? 0 : septets <= 160 ? 1 : Math.ceil(septets / 153) };
  const units = text.length;
  return { encoding: 'UCS-2', chars: units, segments: units <= 70 ? 1 : Math.ceil(units / 67) };
}
