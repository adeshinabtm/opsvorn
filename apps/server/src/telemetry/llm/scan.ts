// Secret and PII detection for LLM content. Rules run in order over a working copy where each match
// is replaced by a marker, so a match is counted once (an Anthropic key is not also an OpenAI key, a
// card number is not also a phone number). Quantifiers are bounded to keep the scan linear.
import type { LlmRedactionMode } from '../../shared/llm';

export type SecretKind =
  | 'anthropic_key'
  | 'openai_key'
  | 'aws_access_key'
  | 'aws_secret_key'
  | 'github_token'
  | 'slack_token'
  | 'google_api_key'
  | 'stripe_key'
  | 'private_key'
  | 'jwt'
  | 'opsvorn_key'
  | 'credential';

export type PiiKind = 'credit_card' | 'ssn' | 'iban' | 'phone' | 'email';

export interface ScanCounts {
  secrets: Partial<Record<SecretKind, number>>;
  pii: Partial<Record<PiiKind, number>>;
}

interface Rule<K extends string> {
  kind: K;
  re: RegExp;
  /** The match is `prefix + secret`: group 1 is kept, group 2 is the secret. */
  labelled?: boolean;
  validate?: (value: string) => boolean;
}

export const redactionMarker = (kind: string) => `[REDACTED:${kind}]`;

const hasDigitOrMixedCase = (v: string) => /\d/.test(v) || (/[a-z]/.test(v) && /[A-Z]/.test(v));

const SECRET_RULES: Rule<SecretKind>[] = [
  { kind: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,300}/g },
  { kind: 'openai_key', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,300}/g },
  { kind: 'aws_access_key', re: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g },
  {
    kind: 'aws_secret_key',
    re: /(aws_?secret_?(?:access_?)?key["']?\s{0,5}[:=]\s{0,5}["']?)([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    labelled: true,
  },
  { kind: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})/g },
  { kind: 'slack_token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,250}/g },
  { kind: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g },
  { kind: 'stripe_key', re: /\b(?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{16,247}/g },
  { kind: 'private_key', re: /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY-----|$)/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,4000}\.eyJ[A-Za-z0-9_-]{8,8000}\.[A-Za-z0-9_-]{8,4000}/g },
  { kind: 'opsvorn_key', re: /\bvg[il]_[A-Za-z0-9_-]{20,100}/g },
  {
    kind: 'credential',
    re: /\b((?:api[_-]?key|apikey|secret|client[_-]?secret|token|access[_-]?token|auth[_-]?token|access[_-]?key|password|passwd|pwd)["']?\s{0,5}[:=]\s{0,5}["']?)(?!\[REDACTED)([^\s"',;]{12,300})/gi,
    labelled: true,
    validate: hasDigitOrMixedCase,
  },
  { kind: 'credential', re: /\b(Bearer\s{1,5})(?!\[REDACTED)([A-Za-z0-9._~+/=-]{20,2000})/g, labelled: true },
];

// ------------------------------------------------------------------------------------------ PII validators

export function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Issuer prefixes of the major card networks (Visa, Mastercard, Amex, Discover, JCB, Diners, UnionPay). */
function knownIssuer(d: string): boolean {
  const two = Number(d.slice(0, 2));
  const four = Number(d.slice(0, 4));
  const three = Number(d.slice(0, 3));
  if (d[0] === '4') return d.length === 13 || d.length === 16 || d.length === 19;
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return d.length === 16;
  if (two === 34 || two === 37) return d.length === 15;
  if (four === 6011 || two === 65 || (three >= 644 && three <= 649)) return d.length >= 16;
  if (four >= 3528 && four <= 3589) return d.length >= 16;
  if ((three >= 300 && three <= 305) || two === 36 || two === 38) return d.length >= 14;
  if (two === 62) return d.length >= 16;
  return false;
}

export function isCardNumber(value: string): boolean {
  const d = value.replace(/[ -]/g, '');
  return d.length >= 13 && d.length <= 19 && knownIssuer(d) && luhn(d);
}

export function isIban(value: string): boolean {
  const s = value.replace(/ /g, '').toUpperCase();
  if (s.length < 15 || s.length > 34 || !/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(s)) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const v = code >= 65 ? String(code - 55) : ch;
    for (const digit of v) rem = (rem * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

function phoneDigits(value: string): boolean {
  const n = value.replace(/\D/g, '').length;
  return n >= 8 && n <= 15;
}

const PII_RULES: Rule<PiiKind>[] = [
  { kind: 'credit_card', re: /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g, validate: isCardNumber },
  { kind: 'ssn', re: /(?<![\d-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\d-])/g },
  { kind: 'iban', re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g, validate: isIban },
  { kind: 'phone', re: /(?<![\w+-])(?:\+?1[ .-]?)?(?:\([2-9]\d{2}\)|[2-9]\d{2})[ .-]\d{3}[ .-]\d{4}(?![\d-])/g },
  { kind: 'phone', re: /(?<![\w+])\+[1-9]\d{0,3}(?:[ .-]?\(?\d{1,4}\)?){1,5}[ .-]?\d{2,4}(?![\d-])/g, validate: phoneDigits },
  { kind: 'email', re: /(?<![\w.%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}\b/g },
];

function apply<K extends string>(input: string, rule: Rule<K>, counts: Partial<Record<K, number>>): string {
  rule.re.lastIndex = 0;
  return input.replace(rule.re, (match: string, ...groups: unknown[]) => {
    const value = rule.labelled ? (groups[1] as string | undefined) : match;
    if (value === undefined) return match;
    if (rule.validate && !rule.validate(value)) return match;
    counts[rule.kind] = (counts[rule.kind] ?? 0) + 1;
    return rule.labelled ? `${groups[0] as string}${redactionMarker(rule.kind)}` : redactionMarker(rule.kind);
  });
}

export function emptyCounts(): ScanCounts {
  return { secrets: {}, pii: {} };
}

/**
 * Counts secrets and PII in `input` (into `counts`) and returns the text to store for the mode:
 * flag → unchanged, redact_secrets → secrets masked, redact_all → secrets and PII masked.
 */
export function scanText(input: string, mode: LlmRedactionMode, counts: ScanCounts): string {
  if (!input) return input;
  let work = input;
  for (const rule of SECRET_RULES) work = apply(work, rule, counts.secrets);
  const withoutSecrets = work;
  for (const rule of PII_RULES) work = apply(work, rule, counts.pii);
  return mode === 'redact_all' ? work : mode === 'redact_secrets' ? withoutSecrets : input;
}

/** Secrets only (APM attributes of LLM spans); returns the input itself when nothing matched. */
export function redactSecrets(input: string): string {
  if (input.length < 16) return input;
  const counts: ScanCounts['secrets'] = {};
  let work = input;
  for (const rule of SECRET_RULES) work = apply(work, rule, counts);
  return work;
}

/** Secrets and PII (content attributes of LLM spans in redact_all mode). */
export function redactAll(input: string): string {
  if (input.length < 5) return input;
  return scanText(input, 'redact_all', emptyCounts());
}

export function total(counts: Partial<Record<string, number>>): number {
  let n = 0;
  for (const v of Object.values(counts)) n += v ?? 0;
  return n;
}
