import { createHash } from 'node:crypto';
import type { AppsecSeverity, ScanIssue } from './types';

// Secret detection in uploaded artifacts (config files, manifests, build logs, plan files). Matches are
// redacted before they are stored: findings keep a short preview and a fingerprint, never the secret.

interface SecretRule {
  id: string;
  title: string;
  severity: AppsecSeverity;
  re: RegExp;
  /** Capture group holding the secret (default: the whole match). */
  group?: number;
  remediation: string;
  validate?: (secret: string, line: string) => boolean;
}

const ROTATE = 'Rotate the credential now (assume it is compromised), then remove it from the artifact and its history.';

const PLACEHOLDER = /^(?:x+|\*+|\.+|-+|0+|changeme|change_me|example|sample|dummy|test|testing|secret|password|placeholder|redacted|null|none|undefined|todo|your[_-]?\w*|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|%[^%]+%|\$\w+)$/i;

/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  if (!s) return 0;
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export const SECRET_RULES: SecretRule[] = [
  { id: 'aws-access-key-id', title: 'AWS access key ID', severity: 'high', re: /\b((?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16})\b/g, group: 1, remediation: `${ROTATE} Deactivate the key in IAM.`, validate: (s) => !/EXAMPLE/.test(s) },
  {
    id: 'aws-secret-access-key',
    title: 'AWS secret access key',
    severity: 'critical',
    re: /aws.{0,20}?(?:secret|private).{0,20}?['"\s:=]+([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    group: 1,
    remediation: `${ROTATE} Deactivate the key pair in IAM.`,
    validate: (s) => entropy(s) > 3.5 && !/EXAMPLE/.test(s),
  },
  { id: 'github-token', title: 'GitHub token', severity: 'critical', re: /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})\b/g, group: 1, remediation: `${ROTATE} Revoke it under GitHub settings → Developer settings.` },
  { id: 'gitlab-token', title: 'GitLab token', severity: 'critical', re: /\b(glpat-[A-Za-z0-9_-]{20,})\b/g, group: 1, remediation: ROTATE },
  { id: 'slack-token', title: 'Slack token', severity: 'high', re: /\b(xox[baprs]-[A-Za-z0-9-]{10,250})\b/g, group: 1, remediation: `${ROTATE} Revoke it in the Slack app settings.` },
  { id: 'slack-webhook', title: 'Slack webhook URL', severity: 'medium', re: /(https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{20,})/g, group: 1, remediation: 'Regenerate the webhook URL in Slack and store it in a secret manager.' },
  { id: 'stripe-live-key', title: 'Stripe live secret key', severity: 'critical', re: /\b((?:sk|rk)_live_[A-Za-z0-9]{20,})\b/g, group: 1, remediation: `${ROTATE} Roll the key in the Stripe dashboard.` },
  { id: 'stripe-test-key', title: 'Stripe test secret key', severity: 'low', re: /\b((?:sk|rk)_test_[A-Za-z0-9]{20,})\b/g, group: 1, remediation: 'Test keys cannot move money, but keep them out of artifacts too.' },
  { id: 'google-api-key', title: 'Google API key', severity: 'high', re: /\b(AIza[0-9A-Za-z_-]{35})\b/g, group: 1, remediation: `${ROTATE} Restrict or delete it in Google Cloud console → Credentials.` },
  { id: 'gcp-service-account', title: 'Google service account key', severity: 'critical', re: /"type"\s*:\s*"service_account"[\s\S]{0,2000}?"private_key_id"\s*:\s*"([a-f0-9]{40})"/g, group: 1, remediation: `${ROTATE} Delete the key under IAM → Service accounts.` },
  {
    id: 'private-key',
    title: 'Private key',
    severity: 'critical',
    re: /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?)-----[\s\S]{20,}?-----END \1-----/g,
    remediation: 'Replace the key pair (issue new certificates or deploy keys) and remove the private key from the artifact.',
  },
  { id: 'npm-token', title: 'npm access token', severity: 'high', re: /\b(npm_[A-Za-z0-9]{36})\b/g, group: 1, remediation: `${ROTATE} Revoke it with \`npm token revoke\`.` },
  { id: 'npmrc-auth', title: 'Registry credentials in .npmrc', severity: 'high', re: /_(?:authToken|auth|password)\s*=\s*([^\s"'$]{8,})/g, group: 1, remediation: `${ROTATE} Use an environment variable (\${NPM_TOKEN}) instead.` },
  { id: 'sendgrid-key', title: 'SendGrid API key', severity: 'high', re: /\b(SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})\b/g, group: 1, remediation: ROTATE },
  { id: 'twilio-key', title: 'Twilio API key', severity: 'medium', re: /\b(SK[0-9a-f]{32})\b/g, group: 1, remediation: ROTATE },
  { id: 'openai-key', title: 'OpenAI API key', severity: 'high', re: /\b(sk-(?:proj-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,})\b/g, group: 1, remediation: ROTATE },
  { id: 'anthropic-key', title: 'Anthropic API key', severity: 'high', re: /\b(sk-ant-[A-Za-z0-9_-]{32,})\b/g, group: 1, remediation: ROTATE },
  { id: 'opsvorn-api-key', title: 'Opsvorn API key', severity: 'high', re: /\b(vgl_[A-Za-z0-9_-]{32})(?![A-Za-z0-9_-])/g, group: 1, remediation: `${ROTATE} Delete it under Profile → API keys.` },
  { id: 'opsvorn-ingest-key', title: 'Opsvorn ingest key', severity: 'medium', re: /\b(vgi_[A-Za-z0-9_-]{32})(?![A-Za-z0-9_-])/g, group: 1, remediation: 'Revoke the ingest key under Settings → Ingest keys and issue a new one.' },
  {
    id: 'jwt',
    title: 'JSON Web Token',
    severity: 'medium',
    re: /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,})\b/g,
    group: 1,
    remediation: 'Tokens may still be valid: revoke the session or rotate the signing key if it is long-lived.',
  },
  {
    id: 'url-credentials',
    title: 'Credentials in URL',
    severity: 'high',
    re: /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/:@'"]{1,64}:([^\s/:@'"]{6,128})@[^\s/'"]+/gi,
    group: 1,
    remediation: `${ROTATE} Pass credentials through environment variables or a secret manager.`,
    validate: (s) => !PLACEHOLDER.test(s),
  },
  {
    id: 'generic-secret',
    title: 'Hard-coded secret',
    severity: 'medium',
    re: /(?:api[_-]?key|apikey|secret(?:[_-]?key)?|access[_-]?key|auth[_-]?token|access[_-]?token|client[_-]?secret|private[_-]?key|passw(?:or)?d|pwd)["']?\s*[:=]\s*["']([^"'\s]{12,200})["']/gi,
    group: 1,
    remediation: `${ROTATE} Load it from the environment or a secret manager.`,
    validate: (s) => !PLACEHOLDER.test(s) && entropy(s) >= 3.5 && !/^[a-z]+(?:[_-][a-z]+)*$/i.test(s),
  },
];

/** Redacted preview: the first characters only. */
export function redact(secret: string): string {
  if (secret.startsWith('-----BEGIN')) return secret.split('\n')[0]!.slice(0, 60);
  const keep = secret.length >= 24 ? 6 : secret.length >= 12 ? 4 : 2;
  return `${secret.slice(0, keep)}${'•'.repeat(8)}`;
}

export const secretFingerprint = (rule: string, secret: string) => createHash('sha256').update(`${rule}\0${secret}`).digest('hex').slice(0, 16);

const MAX_SCAN_BYTES = 10 * 1024 * 1024;
const MAX_ISSUES = 500;

/** Scans text for secrets. Overlapping matches keep the more specific rule (earlier in SECRET_RULES). */
export function scanSecrets(text: string, resource = 'artifact'): ScanIssue[] {
  const src = text.length > MAX_SCAN_BYTES ? text.slice(0, MAX_SCAN_BYTES) : text;
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineOf = (pos: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const taken: Array<[number, number]> = [];
  const seen = new Set<string>();
  const out: ScanIssue[] = [];
  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0;
    for (const m of src.matchAll(rule.re)) {
      if (out.length >= MAX_ISSUES) return out;
      const secret = m[rule.group ?? 0] ?? m[0];
      const start = m.index! + (rule.group ? m[0].indexOf(secret) : 0);
      const end = start + secret.length;
      if (taken.some(([a, b]) => start < b && end > a)) continue;
      const line = lineOf(start);
      const lineText = src.slice(lineStarts[line - 1]!, lineStarts[line] ?? src.length);
      if (rule.validate && !rule.validate(secret, lineText)) continue;
      const fingerprint = secretFingerprint(rule.id, secret);
      taken.push([start, end]);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      out.push({
        rule: rule.id,
        title: rule.title,
        severity: rule.severity,
        resource,
        location: `line ${line}`,
        line,
        message: `${rule.title} found in ${resource} (line ${line}).`,
        remediation: rule.remediation,
        preview: redact(secret),
        fingerprint,
      });
    }
  }
  return out.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}
