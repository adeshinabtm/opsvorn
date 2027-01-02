// Log patterns: a message's template masks its variable parts (numbers, ids, addresses, dates,
// quoted values…) so that "user 42 logged in from 10.0.0.7" and "user 7 logged in from 10.0.0.9"
// share the template "user <num> logged in from <ip>" and therefore the same fingerprint.

const TEMPLATE_INPUT = 1000;

// One left-to-right pass; at each position the first alternative that matches wins.
const MASK = new RegExp(
  [
    // 1 quoted values (JSON keys, i.e. quotes followed by ":", are kept)
    String.raw`("(?:[^"\\\n]|\\.){0,256}"|'(?:[^'\\\n]|\\.){0,256}')(?!\s*:)`,
    // 2 ISO 8601 date-times and dates
    String.raw`(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)`,
    // 3 access-log dates (10/Oct/2024:13:55:36 +0000)
    String.raw`(\d{1,2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2}(?: [+-]\d{4})?)`,
    // 4 clock times
    String.raw`(\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b)`,
    // 5 UUIDs
    String.raw`(\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b)`,
    // 6 email addresses
    String.raw`((?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+)`,
    // 7 IPv4 addresses with an optional port
    String.raw`(\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b)`,
    // 8 hex: 0x-prefixed, or 8+ hex digits containing a digit
    String.raw`(\b0[xX][0-9a-fA-F]+\b|\b(?=[0-9a-fA-F]*\d)[0-9a-fA-F]{8,}\b)`,
    // 9 numbers not glued to a preceding word ("took 12ms" → "took <num>ms")
    String.raw`((?<![\w.])[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)`,
    // 10 other words containing digits (pod-7f9c, user_42, v2)
    String.raw`(\b[A-Za-z_][\w-]*\d[\w-]*\b)`,
  ].join('|'),
  'g',
);

const TOKENS = ['"<*>"', '<date>', '<date>', '<time>', '<uuid>', '<email>', '<ip>', '<hex>', '<num>', '<*>'];

/** The masked first line of a message (at most ~1000 characters). */
export function logTemplate(message: string): string {
  let text = message;
  const nl = text.indexOf('\n');
  if (nl >= 0) {
    const first = text.slice(0, nl).trim();
    // A short or header-like first line ("Traceback (most recent call last):") says little; keep
    // the next line too.
    if (first.length >= 12 && !first.endsWith(':')) text = first;
    else {
      const second = text.indexOf('\n', nl + 1);
      text = second >= 0 ? text.slice(0, second) : text;
    }
  }
  if (text.length > TEMPLATE_INPUT) text = text.slice(0, TEMPLATE_INPUT);
  return text
    .replace(MASK, (...groups: unknown[]) => {
      for (let i = 0; i < TOKENS.length; i++) if (groups[i + 1] !== undefined) return quoteAware(TOKENS[i]!, groups[i + 1] as string);
      return groups[0] as string;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

const quoteAware = (token: string, match: string) => (token === '"<*>"' && match.startsWith("'") ? "'<*>'" : token);

/** 64-bit non-cryptographic hash of a string as 16 hex characters (two mixed 32-bit lanes). */
export function hash64(s: string): string {
  let a = 0x811c9dc5;
  let b = 0x2545f491;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
    b ^= b >>> 13;
  }
  a ^= a >>> 16;
  a = Math.imul(a, 0x85ebca6b);
  a ^= a >>> 13;
  a = Math.imul(a, 0xc2b2ae35);
  a ^= a >>> 16;
  b ^= b >>> 15;
  b = Math.imul(b, 0x2c1b3c6d);
  b ^= b >>> 12;
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** A number in [0, 1) derived from a string; used for deterministic sampling. */
export function hashUnit(s: string): number {
  return Number.parseInt(hash64(s).slice(0, 8), 16) / 0x1_0000_0000;
}

/** Pattern fingerprint of a log: the service plus the message template. */
export function logFingerprint(message: string, service: string | null | undefined): string {
  return hash64(`${service ?? ''}\u0001${logTemplate(message)}`);
}
