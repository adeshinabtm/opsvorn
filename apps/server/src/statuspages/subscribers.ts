// Subscriber targets: validation, the private-address guard for webhooks, and CSV import/export.
import dns from 'node:dns';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { badRequest } from '../lib/util';
import type { SubscriberType } from '../shared/statuspages';
import { isPrivateAddress } from './cidr';

export type TargetSource = 'public' | 'admin' | 'import';

const PUBLIC_ONLY = 'Webhook URLs must point to a public address';

const EMAIL_RE = /^[^\s@<>()[\]",;:\\]+@[^\s@<>()[\]",;:\\]+\.[a-z0-9-]{2,}$/i;
const PHONE_RE = /^\+[1-9]\d{6,14}$/;
const SLACK_PREFIX = 'https://hooks.slack.com/';

/** Normalizes a subscriber target or returns why it is not valid. */
export function checkTarget(type: SubscriberType, raw: string, source: TargetSource): { target: string } | { error: string } {
  const value = raw.trim();
  if (!value) return { error: 'Enter where to send updates' };
  switch (type) {
    case 'email': {
      const email = value.toLowerCase();
      if (email.length > 254 || !EMAIL_RE.test(email)) return { error: 'Enter a valid email address' };
      return { target: email };
    }
    case 'sms': {
      const phone = value.replace(/[\s().-]/g, '').replace(/^00/, '+');
      if (!PHONE_RE.test(phone)) return { error: 'Enter a mobile number in international format, such as +14155550123' };
      return { target: phone };
    }
    case 'webhook':
    case 'slack': {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        return { error: 'Enter a valid URL' };
      }
      if (value.length > 2000) return { error: 'URL is too long' };
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return { error: 'URL must start with https://' };
      if (type === 'slack' && source === 'public' && !value.startsWith(SLACK_PREFIX)) {
        return { error: `Slack incoming webhook URLs start with ${SLACK_PREFIX}` };
      }
      if (source === 'public' && url.protocol !== 'https:') return { error: 'URL must start with https://' };
      url.hash = '';
      return { target: url.toString() };
    }
  }
}

export function normalizeTarget(type: SubscriberType, raw: string, source: TargetSource): string {
  const res = checkTarget(type, raw, source);
  if ('error' in res) throw badRequest(res.error);
  return res.target;
}

/**
 * Why a URL may not receive public webhook traffic (it resolves to a private or loopback address), or null.
 * Subscribers created by admins may target internal services; the public subscribe form may not.
 */
export async function privateTargetError(target: string): Promise<string | null> {
  let host: string;
  try {
    host = new URL(target).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return 'Invalid URL';
  }
  if (net.isIP(host)) return isPrivateAddress(host) ? PUBLIC_ONLY : null;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    return PUBLIC_ONLY;
  }
  try {
    const addrs = await Promise.race([
      lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DNS lookup timed out')), 5000).unref()),
    ]);
    if (!addrs.length) return `Could not resolve ${host}`;
    if (addrs.some((a) => isPrivateAddress(a.address))) return PUBLIC_ONLY;
    return null;
  } catch {
    return `Could not resolve ${host}`;
  }
}

/**
 * A DNS lookup for outgoing requests that fails when a name resolves to a private, loopback or link-local address.
 * The request connects to the addresses this lookup checked, so DNS rebinding can't swap in an internal address
 * between the check and the connection.
 */
export const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
      return callback(Object.assign(new Error(PUBLIC_ONLY), { code: 'EPRIVATEADDR', hostname }), []);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

/** Hides most of a target for the public manage page. */
export function maskTarget(type: SubscriberType, target: string): string {
  if (type === 'email') {
    const [user, domain] = target.split('@');
    return `${user!.slice(0, 2)}${'•'.repeat(Math.max(1, Math.min(6, user!.length - 2)))}@${domain}`;
  }
  if (type === 'sms') return `${target.slice(0, 3)}${'•'.repeat(Math.max(1, target.length - 5))}${target.slice(-2)}`;
  try {
    const url = new URL(target);
    return `${url.protocol}//${url.host}/•••`;
  } catch {
    return '•••';
  }
}

// ------------------------------------------------------------------ CSV

/** Splits CSV text into rows, honoring quotes ("a, b") and doubled quotes inside them. */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && !field.trim()) {
      quoted = true;
      field = '';
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((f) => f)) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field.trim());
  if (row.some((f) => f)) rows.push(row);
  return rows;
}

export interface ImportRow {
  line: number;
  type: SubscriberType | null;
  target: string;
  components: string[];
}

const TYPES = new Set(['email', 'sms', 'webhook', 'slack']);

function guessType(target: string): SubscriberType | null {
  if (target.includes('@') && !target.includes('/')) return 'email';
  if (target.startsWith(SLACK_PREFIX)) return 'slack';
  if (/^https?:\/\//i.test(target)) return 'webhook';
  if (/^\+?[\d\s().-]{7,}$/.test(target)) return 'sms';
  return null;
}

/**
 * Subscribers from CSV: `type,target,components` with an optional header, or one email address per line.
 * Components are names or ids separated by `;` or `|`.
 */
export function parseSubscriberCsv(text: string): ImportRow[] {
  const rows = parseCsvRows(text);
  if (!rows.length) return [];
  const header = rows[0]!.map((h) => h.toLowerCase());
  const looksLikeData = header.some((f) => f.includes('@') || f.includes('://') || /^\+?\d/.test(f));
  const hasHeader = !looksLikeData && (header.includes('target') || header.includes('email') || header.includes('type'));
  const col = (name: string, fallback: number) => (hasHeader ? header.indexOf(name) : fallback);
  const typeCol = col('type', rows[0]!.length > 1 && TYPES.has(rows[0]![0]!.toLowerCase()) ? 0 : -1);
  let targetCol = hasHeader ? header.indexOf('target') : typeCol === 0 ? 1 : 0;
  if (hasHeader && targetCol < 0) targetCol = header.indexOf('email');
  const compCol = hasHeader ? header.indexOf('components') : typeCol === 0 ? 2 : -1;
  return rows.slice(hasHeader ? 1 : 0).map((r, i) => {
    const target = (r[targetCol] ?? '').trim();
    const rawType = typeCol >= 0 ? (r[typeCol] ?? '').trim().toLowerCase() : '';
    const type = rawType ? (TYPES.has(rawType) ? (rawType as SubscriberType) : null) : guessType(target);
    const components = compCol >= 0 ? (r[compCol] ?? '').split(/[;|]/).map((c) => c.trim()).filter(Boolean) : [];
    return { line: i + (hasHeader ? 2 : 1), type, target, components };
  });
}

/** Quotes when needed, and defuses values a spreadsheet would run as formulas (phone numbers stay as they are). */
function csvField(raw: string): string {
  const v = /^[=@\t\r]/.test(raw) || /^[+-](?!\d)/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function toCsv(header: string[], rows: string[][]): string {
  return [header, ...rows].map((r) => r.map((v) => csvField(v)).join(',')).join('\r\n') + '\r\n';
}
