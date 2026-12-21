// Secret detection: 74 provider and generic detectors with keyword prefilters, entropy, checksum and format
// validation, plus redaction. Raw values never leave this module: hits carry a masked preview and
// a keyed hash only.
import { createHmac } from 'node:crypto';
import type { CodeSeverity, SecretDetectorInfo, SecretInfo } from '../../shared/codesec';
import { lineStarts, matchGlob, positionAt, shannonEntropy } from './text';

interface Detector {
  id: string;
  name: string;
  provider: string;
  severity: CodeSeverity;
  /** Lowercase substrings; the file must contain one of them before the regex runs. */
  keywords: string[];
  /** Global regex; capture `group` (default 1) is the secret value. */
  re: RegExp;
  group?: number;
  validation: SecretInfo['validation'];
  /** Known prefix length shown in previews (capped at 8). */
  prefix?: number;
  minEntropy?: number;
  minLength?: number;
  /** Only scan paths matching this. */
  files?: RegExp;
  validate?: (secret: string, m: RegExpExecArray) => boolean;
  severityOf?: (secret: string, m: RegExpExecArray) => CodeSeverity;
  /** Canonical form used for hashing and previews (e.g. a PEM body without whitespace). */
  normalize?: (secret: string) => string;
  /** Skip the placeholder check (used where the format is self-validating). */
  allowPlaceholderCheck?: false;
}

// ------------------------------------------------------------------- checksums

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(s: string): number {
  let c = 0xffffffff;
  for (let i = 0; i < s.length; i++) c = CRC_TABLE[(c ^ s.charCodeAt(i)) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export function base62(n: number, pad = 6): string {
  let s = '';
  let v = n;
  do {
    s = B62[v % 62]! + s;
    v = Math.floor(v / 62);
  } while (v > 0);
  return s.padStart(pad, '0');
}

/** GitHub-format tokens (ghp_, gho_, ghu_, ghs_, ghr_, npm_): 30 random base62 chars + base62 CRC32 of them. */
export function validTokenChecksum(token: string): boolean {
  const body = token.slice(token.indexOf('_') + 1);
  if (body.length !== 36) return false;
  return base62(crc32(body.slice(0, 30))) === body.slice(30);
}

/** Builds a checksum-valid token from a prefix and 30 random chars (tests and demos build fakes at runtime). */
export function withTokenChecksum(prefix: string, entropy30: string): string {
  return `${prefix}${entropy30}${base62(crc32(entropy30))}`;
}

function base64UrlJson(seg: string): Record<string, unknown> | null {
  try {
    const json = Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const v = JSON.parse(json) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------- placeholders

const PLACEHOLDER =
  /EXAMPLE|x{5,}|X{5,}|\*{3,}|•|…|<[^>]*>|\$\{|\{\{|%\(|%s|^\$[A-Za-z_]|changeme|change_me|placeholder|redacted|dummy|your[_-]?(?:api|secret|access|token|key|password|pass)|insert[_-]?your|replace[_-]?me|^(.)\1+$|^(?:password|passwd|secret|token|pass|pwd|admin|root|test|user|username|none|null|undefined|empty|todo|tbd|foo|bar|baz|value|string)$|^process\.env|^os\.environ|^ENV\[|^0123456789|abcdef0123|1234567890abcdef/i;

export function isPlaceholder(v: string): boolean {
  return PLACEHOLDER.test(v);
}

const LOCAL_HOSTS = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|db|database|postgres|postgresql|mysql|mariadb|mongo|mongodb|redis|rabbitmq|amqp|host\.docker\.internal|[a-z0-9-]+\.local|[a-z0-9-]+\.test|[a-z0-9-]+\.example(?:\.com)?|example\.com)$/i;

const SECRET_NAME = /(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|auth[_-]?key|private[_-]?key|client[_-]?secret|credentials?|signing[_-]?key|encryption[_-]?key|master[_-]?key)/i;
const NOT_SECRET_NAME = /(?:url|uri|path|file|name|type|field|header|label|prefix|suffix|format|length|count|endpoint|_id$|Id$|env|placeholder|policy|pattern|regex|hint|message|msg|title|text|keyname|key_name|keyid|key_id|expires?|expiry|ttl|timeout|lifetime|reset|forgot|confirm|strength|min|max|validator|rule|route|query|param|selector|class|style|icon|input|button|test)/i;

// ------------------------------------------------------------------- detectors

const ENV_FILE = /(?:^|\/)(?:\.env(?:\.[\w.-]+)?|[^/]+\.(?:env|properties|ini|cfg|conf|toml|ya?ml))$/i;

const ws = (s: string) => s.replace(/\s+/g, '');

const DETECTORS: Detector[] = [
  // AWS
  { id: 'aws-access-key-id', name: 'AWS access key ID', provider: 'AWS', severity: 'medium', keywords: ['akia', 'asia', 'abia', 'acca'], re: /\b((?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16})\b/g, validation: 'format', prefix: 4, validate: (s) => !/(.)\1{5}/.test(s) },
  { id: 'aws-secret-access-key', name: 'AWS secret access key', provider: 'AWS', severity: 'critical', keywords: ['aws'], re: /aws.{0,24}?(?:secret|private|sk).{0,24}?[\s'"`:=(,]\s*['"`]?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi, validation: 'entropy', minEntropy: 4 },
  { id: 'aws-session-token', name: 'AWS session token', provider: 'AWS', severity: 'high', keywords: ['session_token', 'sessiontoken', 'security_token'], re: /(?:aws_?session_?token|aws_?security_?token|sessionToken)['"`]?\s*[:=]\s*['"`]?([A-Za-z0-9/+=]{100,})/gi, validation: 'entropy', minEntropy: 4.5 },
  // GitHub
  { id: 'github-pat', name: 'GitHub personal access token', provider: 'GitHub', severity: 'critical', keywords: ['ghp_'], re: /\b(ghp_[A-Za-z0-9]{36})\b/g, validation: 'checksum', prefix: 4, validate: validTokenChecksum },
  { id: 'github-oauth-token', name: 'GitHub OAuth access token', provider: 'GitHub', severity: 'high', keywords: ['gho_'], re: /\b(gho_[A-Za-z0-9]{36})\b/g, validation: 'checksum', prefix: 4, validate: validTokenChecksum },
  { id: 'github-user-token', name: 'GitHub App user-to-server token', provider: 'GitHub', severity: 'high', keywords: ['ghu_'], re: /\b(ghu_[A-Za-z0-9]{36})\b/g, validation: 'checksum', prefix: 4, validate: validTokenChecksum },
  { id: 'github-app-token', name: 'GitHub App installation token', provider: 'GitHub', severity: 'high', keywords: ['ghs_'], re: /\b(ghs_[A-Za-z0-9]{36})\b/g, validation: 'checksum', prefix: 4, validate: validTokenChecksum },
  { id: 'github-refresh-token', name: 'GitHub refresh token', provider: 'GitHub', severity: 'high', keywords: ['ghr_'], re: /\b(ghr_[A-Za-z0-9]{36})\b/g, validation: 'checksum', prefix: 4, validate: validTokenChecksum },
  { id: 'github-fine-grained-pat', name: 'GitHub fine-grained token', provider: 'GitHub', severity: 'critical', keywords: ['github_pat_'], re: /\b(github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})\b/g, validation: 'format', prefix: 8 },
  // GitLab
  { id: 'gitlab-pat', name: 'GitLab personal access token', provider: 'GitLab', severity: 'critical', keywords: ['glpat-'], re: /\b(glpat-[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 6 },
  { id: 'gitlab-trigger-token', name: 'GitLab pipeline trigger token', provider: 'GitLab', severity: 'high', keywords: ['glptt-'], re: /\b(glptt-[0-9a-f]{40})\b/g, validation: 'format', prefix: 6 },
  { id: 'gitlab-runner-token', name: 'GitLab runner token', provider: 'GitLab', severity: 'high', keywords: ['glrt-'], re: /\b(glrt-[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 5 },
  // Slack, Discord, Teams, Telegram
  { id: 'slack-bot-token', name: 'Slack bot token', provider: 'Slack', severity: 'high', keywords: ['xoxb-'], re: /\b(xoxb-[0-9]{9,13}-[0-9]{9,13}-[A-Za-z0-9]{20,34})\b/g, validation: 'format', prefix: 5 },
  { id: 'slack-user-token', name: 'Slack user token', provider: 'Slack', severity: 'high', keywords: ['xoxp-', 'xoxe-'], re: /\b(xox[pe](?:-[0-9]{9,13}){3}-[A-Za-z0-9]{28,34})\b/g, validation: 'format', prefix: 5 },
  { id: 'slack-app-token', name: 'Slack app-level token', provider: 'Slack', severity: 'high', keywords: ['xapp-'], re: /\b(xapp-\d-[A-Z0-9]{9,12}-\d{10,14}-[a-f0-9]{40,70})\b/gi, validation: 'format', prefix: 5 },
  { id: 'slack-webhook', name: 'Slack incoming webhook', provider: 'Slack', severity: 'medium', keywords: ['hooks.slack.com'], re: /hooks\.slack\.com\/(?:services|workflows|triggers)\/(T[A-Z0-9]{8,12}\/[A-Z0-9]{8,12}\/[A-Za-z0-9]{20,30})/g, validation: 'format' },
  { id: 'discord-bot-token', name: 'Discord bot token', provider: 'Discord', severity: 'high', keywords: ['discord'], re: /\b([MNO][A-Za-z\d]{23,27}\.[\w-]{6}\.[\w-]{27,40})\b/g, validation: 'format', minEntropy: 4 },
  { id: 'discord-webhook', name: 'Discord webhook', provider: 'Discord', severity: 'medium', keywords: ['discord'], re: /discord(?:app)?\.com\/api\/webhooks\/\d{15,20}\/([A-Za-z0-9_-]{60,70})/g, validation: 'format' },
  { id: 'teams-webhook', name: 'Microsoft Teams webhook', provider: 'Microsoft', severity: 'medium', keywords: ['webhook.office.com'], re: /\.webhook\.office\.com\/webhookb2\/([0-9a-f-]{36}@[0-9a-f-]{36}\/IncomingWebhook\/[0-9a-f]{32}\/[0-9a-f-]{36}(?:\/[A-Za-z0-9_-]{40,})?)/gi, validation: 'format' },
  { id: 'telegram-bot-token', name: 'Telegram bot token', provider: 'Telegram', severity: 'high', keywords: ['telegram', 'bot'], re: /\b(\d{8,10}:AA[0-9A-Za-z_-]{33})\b/g, validation: 'format' },
  // Payments
  {
    id: 'stripe-secret-key',
    name: 'Stripe secret key',
    provider: 'Stripe',
    severity: 'critical',
    keywords: ['sk_live_', 'sk_test_'],
    re: /\b(sk_(?:live|test)_[0-9a-zA-Z]{24,99})\b/g,
    validation: 'format',
    prefix: 8,
    severityOf: (s) => (s.startsWith('sk_live_') ? 'critical' : 'medium'),
  },
  { id: 'stripe-restricted-key', name: 'Stripe restricted key', provider: 'Stripe', severity: 'high', keywords: ['rk_live_', 'rk_test_'], re: /\b(rk_(?:live|test)_[0-9a-zA-Z]{24,99})\b/g, validation: 'format', prefix: 8, severityOf: (s) => (s.startsWith('rk_live_') ? 'high' : 'low') },
  { id: 'stripe-webhook-secret', name: 'Stripe webhook signing secret', provider: 'Stripe', severity: 'high', keywords: ['whsec_'], re: /\b(whsec_[A-Za-z0-9+/]{32,})(?![A-Za-z0-9+/])/g, validation: 'format', prefix: 6 },
  { id: 'square-access-token', name: 'Square access token', provider: 'Square', severity: 'high', keywords: ['eaaa', 'sq0atp-'], re: /\b(EAAA[A-Za-z0-9_-]{60}|sq0atp-[0-9A-Za-z_-]{22})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 4 },
  { id: 'square-oauth-secret', name: 'Square OAuth secret', provider: 'Square', severity: 'high', keywords: ['sq0csp-'], re: /\b(sq0csp-[0-9A-Za-z_-]{43})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 7 },
  { id: 'braintree-token', name: 'PayPal Braintree access token', provider: 'PayPal', severity: 'critical', keywords: ['access_token$production$'], re: /\b(access_token\$production\$[0-9a-z]{16}\$[0-9a-f]{32})\b/g, validation: 'format', prefix: 8 },
  { id: 'shopify-token', name: 'Shopify access token', provider: 'Shopify', severity: 'high', keywords: ['shpat_', 'shpss_', 'shpca_', 'shppa_'], re: /\b(shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32})\b/g, validation: 'format', prefix: 6 },
  // Google / Firebase
  { id: 'google-api-key', name: 'Google API key', provider: 'Google', severity: 'high', keywords: ['aiza'], re: /\b(AIza[0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 4 },
  { id: 'gcp-service-account', name: 'GCP service account key', provider: 'Google', severity: 'critical', keywords: ['private_key_id'], re: /"private_key_id"\s*:\s*"([a-f0-9]{40})"/g, validation: 'format' },
  { id: 'google-oauth-secret', name: 'Google OAuth client secret', provider: 'Google', severity: 'high', keywords: ['gocspx-'], re: /\b(GOCSPX-[A-Za-z0-9_-]{28})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 7 },
  { id: 'google-oauth-token', name: 'Google OAuth access token', provider: 'Google', severity: 'high', keywords: ['ya29.'], re: /\b(ya29\.[0-9A-Za-z_-]{30,})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 5 },
  { id: 'firebase-server-key', name: 'Firebase Cloud Messaging server key', provider: 'Google', severity: 'high', keywords: ['aaaa'], re: /\b(AAAA[A-Za-z0-9_-]{7}:[A-Za-z0-9_-]{140})\b/g, validation: 'format', prefix: 4 },
  // Azure
  { id: 'azure-storage-key', name: 'Azure storage account key', provider: 'Azure', severity: 'critical', keywords: ['accountkey='], re: /AccountKey=([A-Za-z0-9+/]{86}==)/g, validation: 'format' },
  { id: 'azure-sas-token', name: 'Azure SAS token signature', provider: 'Azure', severity: 'medium', keywords: ['sig='], re: /[?&]sv=\d{4}-\d{2}-\d{2}[^\s'"]*?[?&]sig=([A-Za-z0-9%+/]{40,}(?:%3D|=)?)/gi, validation: 'format' },
  { id: 'azure-ad-client-secret', name: 'Azure AD client secret', provider: 'Azure', severity: 'high', keywords: ['q~'], re: /(?:^|[\s'"`=:(])([a-zA-Z0-9_~.]{3}\dQ~[a-zA-Z0-9_~.-]{31,34})(?![a-zA-Z0-9_~.-])/g, validation: 'format', minEntropy: 3.5 },
  { id: 'azure-shared-access-key', name: 'Azure Service Bus / Event Hubs key', provider: 'Azure', severity: 'high', keywords: ['sharedaccesskey='], re: /SharedAccessKey=([A-Za-z0-9+/]{42,44}=)/g, validation: 'format' },
  // Private keys
  {
    id: 'private-key',
    name: 'Private key',
    provider: 'Cryptography',
    severity: 'critical',
    keywords: ['private key'],
    re: /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?)-----\s*([A-Za-z0-9+/=\s:,-]{40,}?)\s*-----END \1-----/g,
    group: 2,
    validation: 'format',
    normalize: (s) => ws(s.replace(/^[A-Za-z-]+:.*$/gm, '')),
    severityOf: (_s, m) => (m[1]!.startsWith('ENCRYPTED') ? 'high' : 'critical'),
  },
  // Package registries
  { id: 'npm-token', name: 'npm access token', provider: 'npm', severity: 'critical', keywords: ['npm_'], re: /\b(npm_[A-Za-z0-9]{36})\b/g, validation: 'checksum', prefix: 4, validate: validTokenChecksum },
  { id: 'pypi-token', name: 'PyPI upload token', provider: 'PyPI', severity: 'critical', keywords: ['pypi-'], re: /\b(pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 5 },
  { id: 'rubygems-key', name: 'RubyGems API key', provider: 'RubyGems', severity: 'high', keywords: ['rubygems_'], re: /\b(rubygems_[a-f0-9]{48})\b/g, validation: 'format', prefix: 8 },
  { id: 'nuget-key', name: 'NuGet API key', provider: 'NuGet', severity: 'high', keywords: ['oy2'], re: /\b(oy2[a-z0-9]{43})\b/g, validation: 'format', prefix: 3, minEntropy: 3.5 },
  { id: 'docker-hub-token', name: 'Docker Hub access token', provider: 'Docker', severity: 'high', keywords: ['dckr_pat_'], re: /\b(dckr_pat_[A-Za-z0-9_-]{27})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 8 },
  // AI providers
  { id: 'openai-api-key', name: 'OpenAI API key', provider: 'OpenAI', severity: 'critical', keywords: ['t3blbkfj'], re: /\b(sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}T3BlbkFJ[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 3 },
  { id: 'anthropic-api-key', name: 'Anthropic API key', provider: 'Anthropic', severity: 'critical', keywords: ['sk-ant-'], re: /\b(sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{80,100})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 7 },
  { id: 'huggingface-token', name: 'Hugging Face token', provider: 'Hugging Face', severity: 'high', keywords: ['hf_'], re: /\b(hf_[A-Za-z]{34})\b/g, validation: 'format', prefix: 3, minEntropy: 3.8 },
  // Messaging / email
  { id: 'twilio-api-key', name: 'Twilio API key', provider: 'Twilio', severity: 'high', keywords: ['twilio'], re: /\b(SK[0-9a-fA-F]{32})\b/g, validation: 'format', prefix: 2, minEntropy: 3.2 },
  { id: 'twilio-auth-token', name: 'Twilio auth token', provider: 'Twilio', severity: 'high', keywords: ['twilio'], re: /twilio.{0,30}?(?:auth|token|secret).{0,20}?[\s'"`:=(,]\s*['"`]?([a-f0-9]{32})\b/gi, validation: 'entropy', minEntropy: 3.2 },
  { id: 'sendgrid-api-key', name: 'SendGrid API key', provider: 'SendGrid', severity: 'high', keywords: ['sg.'], re: /\b(SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 3 },
  { id: 'mailgun-api-key', name: 'Mailgun API key', provider: 'Mailgun', severity: 'high', keywords: ['key-'], re: /\b(key-[0-9a-f]{32})\b/g, validation: 'format', prefix: 4, minEntropy: 3.2 },
  { id: 'mailchimp-api-key', name: 'Mailchimp API key', provider: 'Mailchimp', severity: 'high', keywords: ['-us'], re: /\b([0-9a-f]{32}-us[0-9]{1,2})\b/g, validation: 'format', minEntropy: 3.2 },
  // Observability / dev tooling
  { id: 'datadog-api-key', name: 'Datadog API key', provider: 'Datadog', severity: 'high', keywords: ['datadog', 'dd_api', 'dd-api', 'ddapi', 'dd_app'], re: /(?:datadog|dd)[_-]?(?:api|app(?:lication)?)?[_-]?key['"`]?\s*[:=,]\s*['"`]?([a-f0-9]{32}|[a-f0-9]{40})\b/gi, validation: 'entropy', minEntropy: 3.2 },
  { id: 'newrelic-key', name: 'New Relic key', provider: 'New Relic', severity: 'high', keywords: ['nrak-', 'nral'], re: /\b(NRAK-[A-Z0-9]{27}|[a-f0-9]{36}NRAL)\b/g, validation: 'format', prefix: 5 },
  { id: 'sentry-token', name: 'Sentry auth token', provider: 'Sentry', severity: 'high', keywords: ['sntrys_', 'sntryu_'], re: /\b(sntrys_eyJ[A-Za-z0-9+/=_-]{60,}|sntryu_[a-f0-9]{64})(?![A-Za-z0-9+/=_-])/g, validation: 'format', prefix: 7 },
  { id: 'grafana-token', name: 'Grafana token', provider: 'Grafana', severity: 'high', keywords: ['glc_', 'glsa_'], re: /\b(glc_[A-Za-z0-9+/]{32,400}={0,2}|glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8})(?![A-Za-z0-9+/=_])/g, validation: 'format', prefix: 5 },
  { id: 'pagerduty-api-key', name: 'PagerDuty API key', provider: 'PagerDuty', severity: 'high', keywords: ['pagerduty'], re: /pagerduty.{0,30}?(?:key|token).{0,20}?[\s'"`:=(,]\s*['"`]?([A-Za-z0-9_+-]{20})(?![A-Za-z0-9_+-])/gi, validation: 'entropy', minEntropy: 3.5 },
  { id: 'heroku-api-key', name: 'Heroku API key', provider: 'Heroku', severity: 'high', keywords: ['heroku', 'hrku-'], re: /(?:heroku.{0,30}?[\s'"`:=(,]\s*['"`]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b|\b(HRKU-[A-Za-z0-9_-]{60}))/gi, validation: 'format' },
  { id: 'digitalocean-token', name: 'DigitalOcean token', provider: 'DigitalOcean', severity: 'critical', keywords: ['dop_v1_', 'doo_v1_', 'dor_v1_'], re: /\b(do[opr]_v1_[a-f0-9]{64})\b/g, validation: 'format', prefix: 7 },
  { id: 'linear-api-key', name: 'Linear API key', provider: 'Linear', severity: 'high', keywords: ['lin_api_'], re: /\b(lin_api_[A-Za-z0-9]{40})\b/g, validation: 'format', prefix: 8 },
  { id: 'atlassian-api-token', name: 'Atlassian API token', provider: 'Atlassian', severity: 'high', keywords: ['atatt3'], re: /\b(ATATT3[A-Za-z0-9_\-=]{186})(?![A-Za-z0-9_\-=])/g, validation: 'format', prefix: 6 },
  { id: 'postman-api-key', name: 'Postman API key', provider: 'Postman', severity: 'high', keywords: ['pmak-'], re: /\b(PMAK-[a-f0-9]{24}-[a-f0-9]{34})\b/g, validation: 'format', prefix: 5 },
  { id: 'databricks-token', name: 'Databricks token', provider: 'Databricks', severity: 'high', keywords: ['dapi'], re: /\b(dapi[a-f0-9]{32}(?:-\d)?)\b/g, validation: 'format', prefix: 4, minEntropy: 3.2 },
  { id: 'cloudflare-api-token', name: 'Cloudflare API token', provider: 'Cloudflare', severity: 'high', keywords: ['cloudflare', 'cf_api'], re: /(?:cloudflare|cf)[_-]?(?:api)?[_-]?(?:token|key)['"`]?\s*[:=,]\s*['"`]?([A-Za-z0-9_-]{40})(?![A-Za-z0-9_-])/gi, validation: 'entropy', minEntropy: 3.8 },
  { id: 'fastly-api-token', name: 'Fastly API token', provider: 'Fastly', severity: 'medium', keywords: ['fastly'], re: /fastly.{0,20}?(?:key|token).{0,10}?[\s'"`:=(,]\s*['"`]?([A-Za-z0-9_-]{32})(?![A-Za-z0-9_-])/gi, validation: 'entropy', minEntropy: 3.8 },
  // Infrastructure
  { id: 'vault-token', name: 'HashiCorp Vault token', provider: 'HashiCorp', severity: 'critical', keywords: ['hvs.', 'hvb.'], re: /\b(hvs\.[A-Za-z0-9_-]{90,120}|hvb\.[A-Za-z0-9_-]{138,300})(?![A-Za-z0-9_-])/g, validation: 'format', prefix: 4 },
  { id: 'terraform-cloud-token', name: 'Terraform Cloud token', provider: 'HashiCorp', severity: 'critical', keywords: ['atlasv1'], re: /\b([A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_=-]{60,70})(?![A-Za-z0-9_=-])/g, validation: 'format' },
  { id: 'doppler-token', name: 'Doppler token', provider: 'Doppler', severity: 'high', keywords: ['dp.pt.', 'dp.st.', 'dp.sa.'], re: /\b(dp\.(?:pt|st|sa|ct|scim|audit)\.[A-Za-z0-9]{40,44})\b/g, validation: 'format', prefix: 6 },
  { id: 'age-secret-key', name: 'age encryption key', provider: 'age', severity: 'high', keywords: ['age-secret-key-1'], re: /\b(AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58})\b/g, validation: 'format', prefix: 8 },
  { id: 'planetscale-token', name: 'PlanetScale token', provider: 'PlanetScale', severity: 'high', keywords: ['pscale_'], re: /\b(pscale_(?:tkn|pw|oauth)_[A-Za-z0-9_.-]{32,64})(?![A-Za-z0-9_.-])/g, validation: 'format', prefix: 8 },
  { id: 'supabase-token', name: 'Supabase access token', provider: 'Supabase', severity: 'high', keywords: ['sbp_'], re: /\b(sbp_[a-f0-9]{40})\b/g, validation: 'format', prefix: 4 },
  {
    id: 'jwt',
    name: 'JSON Web Token',
    provider: 'Generic',
    severity: 'medium',
    keywords: ['eyj'],
    re: /\b(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g,
    validation: 'format',
    prefix: 3,
    validate: (s) => {
      const header = base64UrlJson(s.split('.')[0]!);
      return !!header && typeof header.alg === 'string' && header.alg.toLowerCase() !== 'none';
    },
  },
  // Connection strings
  {
    id: 'database-url',
    name: 'Database connection string password',
    provider: 'Generic',
    severity: 'high',
    keywords: ['://'],
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|clickhouse|cockroachdb)(?:\+\w+)?:\/\/[^\s:/@'"`]+:([^\s@'"`/]{3,128})@([^\s/:'"`?,]+)/gi,
    validation: 'pattern',
    validate: (s) => !isPlaceholder(s) && !/^(?:pass(?:word)?|pwd|secret|postgres|mysql|root|admin|user|guest|test|example|changeme)$/i.test(s) && !/^[:$%{<]/.test(s),
    severityOf: (_s, m) => (LOCAL_HOSTS.test(m[2]!) ? 'low' : 'high'),
  },
  {
    id: 'url-credentials',
    name: 'Credentials in URL',
    provider: 'Generic',
    severity: 'medium',
    keywords: ['://'],
    re: /\bhttps?:\/\/[^\s:/@'"`]{1,64}:([^\s@'"`/]{6,128})@([^\s/:'"`?,]+)/gi,
    validation: 'pattern',
    validate: (s) => !isPlaceholder(s) && !/^[:$%{<]/.test(s),
    severityOf: (_s, m) => (LOCAL_HOSTS.test(m[2]!) ? 'low' : 'medium'),
  },
  // Generic assignments
  {
    id: 'generic-secret',
    name: 'Generic secret assignment',
    provider: 'Generic',
    severity: 'medium',
    keywords: ['pass', 'pwd', 'secret', 'token', 'key', 'credential'],
    re: /([A-Za-z_][A-Za-z0-9_.-]{0,60})['"`]?\s*(?:=|:=|:|=>)\s*(['"`])([^'"`\s\\]{10,200})\2/g,
    group: 3,
    validation: 'entropy',
    minEntropy: 3.2,
    validate: (s, m) => SECRET_NAME.test(m[1]!) && !NOT_SECRET_NAME.test(m[1]!) && looksRandom(s),
  },
  {
    id: 'generic-env-secret',
    name: 'Secret in configuration file',
    provider: 'Generic',
    severity: 'medium',
    keywords: ['pass', 'pwd', 'secret', 'token', 'key', 'credential'],
    files: ENV_FILE,
    re: /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]{0,60})[ \t]*[=:][ \t]*['"]?([^\s'"#]{10,200})['"]?[ \t]*(?:#.*)?$/gm,
    group: 2,
    validation: 'entropy',
    minEntropy: 3.2,
    validate: (s, m) => SECRET_NAME.test(m[1]!) && !NOT_SECRET_NAME.test(m[1]!) && looksRandom(s) && !s.includes('://'),
  },
];

function looksRandom(s: string): boolean {
  if (/^[a-z]+(?:[_-][a-z]+)*$/.test(s) || /^[A-Z]+(?:_[A-Z]+)*$/.test(s)) return false; // words / CONSTANT_NAMES
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(s)) return false; // a.b.c member paths
  if (/^(?:\.{0,2}\/|[A-Za-z]:\\)/.test(s) || /\.(?:js|ts|json|ya?ml|txt|pem|crt|key|html|png|svg)$/i.test(s)) return false; // file paths
  if (/^https?:/.test(s)) return false;
  return /\d/.test(s) || /[^A-Za-z0-9]/.test(s) || (/[a-z]/.test(s) && /[A-Z]/.test(s));
}

for (const d of DETECTORS) {
  if (!d.re.global) throw new Error(`secret detector ${d.id} must use a global regex`);
  // `d` gives exact capture offsets (needed to redact the value, not a look-alike earlier in the match).
  if (!d.re.hasIndices) d.re = new RegExp(d.re.source, `${d.re.flags}d`);
}

export const SECRET_DETECTOR_COUNT = DETECTORS.length;

export function listDetectors(): SecretDetectorInfo[] {
  return DETECTORS.map((d) => ({ id: d.id, name: d.name, provider: d.provider, severity: d.severity, validation: d.validation, keywords: d.keywords }));
}

export function detectorName(id: string): string {
  return DETECTORS.find((d) => d.id === id)?.name ?? id;
}

// ------------------------------------------------------------------- masking and hashing

/** Masked preview: known prefix (≤ 8 chars) + "…" + last 4 chars when the value is at least 20 chars long. */
export function maskSecret(value: string, prefixLen = 0): string {
  const p = value.slice(0, Math.min(prefixLen, 8, Math.max(0, value.length - 8)));
  const tail = value.length >= 20 ? value.slice(-4) : '';
  return `${p}…${tail}`;
}

/** Keyed hash (HMAC-SHA256, 128 bits hex) so equal secrets correlate without storing them. */
export function secretHash(value: string, hashKey: string): string {
  return createHmac('sha256', hashKey).update(value).digest('hex').slice(0, 32);
}

// ------------------------------------------------------------------- scanning

export interface SecretAllowlist {
  paths: string[];
  patterns: string[];
  hashes: string[];
}

export interface SecretHit {
  detector: string;
  detectorName: string;
  provider: string;
  severity: CodeSeverity;
  validation: SecretInfo['validation'];
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  preview: string;
  length: number;
  hash: string;
  /** Offsets of the value in the scanned text (in-memory only, used to redact excerpts). */
  start: number;
  end: number;
}

interface RawMatch {
  d: Detector;
  value: string;
  canonical: string;
  start: number;
  end: number;
  m: RegExpExecArray;
}

function* matchAll(text: string, lower: string, path: string | null, opts: { redaction?: boolean }): Generator<RawMatch> {
  for (const d of DETECTORS) {
    if (d.files && (path === null || !d.files.test(path))) continue;
    if (!d.keywords.some((k) => lower.includes(k))) continue;
    d.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = d.re.exec(text)) && guard++ < 5000) {
      if (m[0].length === 0) d.re.lastIndex++;
      const group = d.group ?? (m[1] === undefined && m[2] !== undefined ? 2 : 1);
      const value = m[group];
      if (!value) continue;
      const start = m.indices?.[group]?.[0] ?? m.index + Math.max(0, m[0].indexOf(value));
      const canonical = d.normalize ? d.normalize(value) : value;
      if (opts.redaction) {
        // Redaction is deliberately looser: mask anything shaped like a credential.
        if (d.id === 'generic-secret' || d.id === 'generic-env-secret') {
          const name = m[1]!;
          if (!SECRET_NAME.test(name) || NOT_SECRET_NAME.test(name) || value.length < 6 || isPlaceholder(value)) continue;
        } else if (d.validate && !d.validate(value, m) && d.validation !== 'checksum') continue;
        yield { d, value, canonical, start, end: start + value.length, m };
        continue;
      }
      if (d.minLength && value.length < d.minLength) continue;
      if (d.minEntropy && shannonEntropy(canonical) < d.minEntropy) continue;
      if (d.validate && !d.validate(value, m)) continue;
      if (d.allowPlaceholderCheck !== false && isPlaceholder(canonical)) continue;
      yield { d, value, canonical, start, end: start + value.length, m };
    }
  }
}

function compileAllow(list: SecretAllowlist | undefined): { paths: string[]; res: RegExp[]; hashes: Set<string> } {
  const res: RegExp[] = [];
  for (const p of list?.patterns ?? []) {
    try {
      res.push(new RegExp(p));
    } catch {
      // ignore invalid allowlist patterns
    }
  }
  return { paths: list?.paths ?? [], res, hashes: new Set(list?.hashes ?? []) };
}

export function isAllowlistedPath(path: string, list: SecretAllowlist | undefined): boolean {
  return (list?.paths ?? []).some((g) => matchGlob(path, g));
}

/** Finds secrets in one file. Overlapping matches keep the most specific detector. */
export function scanSecrets(text: string, opts: { path: string; hashKey: string; allowlist?: SecretAllowlist }): SecretHit[] {
  if (!text) return [];
  const allow = compileAllow(opts.allowlist);
  if (allow.paths.some((g) => matchGlob(opts.path, g))) return [];
  const lower = text.toLowerCase();
  const starts = lineStarts(text);
  const hits: SecretHit[] = [];
  const taken: Array<[number, number]> = [];
  for (const r of matchAll(text, lower, opts.path, {})) {
    if (taken.some(([s, e]) => r.start < e && r.end > s)) continue;
    if (allow.res.some((re) => re.test(r.value))) continue;
    const hash = secretHash(r.canonical, opts.hashKey);
    if (allow.hashes.has(hash)) continue;
    taken.push([r.start, r.end]);
    const a = positionAt(starts, r.start);
    const b = positionAt(starts, r.end);
    hits.push({
      detector: r.d.id,
      detectorName: r.d.name,
      provider: r.d.provider,
      severity: r.d.severityOf ? r.d.severityOf(r.value, r.m) : r.d.severity,
      validation: r.d.validation,
      line: a.line,
      col: a.col,
      endLine: b.line,
      endCol: b.col,
      preview: maskSecret(r.canonical, r.d.prefix ?? 0),
      length: r.canonical.length,
      hash,
      start: r.start,
      end: r.end,
    });
  }
  return hits.sort((x, y) => x.start - y.start);
}

/** A value to mask: masked with `maskSecret` when given as a string, else with its own mask (e.g. the detector preview). */
export type RedactValue = string | { value: string; mask: string };

/** Replaces anything that looks like a credential with its masked preview. */
export function redactSecrets(text: string, extra: RedactValue[] = []): string {
  if (!text) return text;
  let out = text;
  for (const e of extra) {
    const v = typeof e === 'string' ? e : e.value;
    if (!v || v.length < 4) continue;
    const parts = v.split(/\r?\n/);
    const mask = typeof e === 'string' ? maskSecret(parts.length > 1 ? v.replace(/\s+/g, '') : v) : e.mask;
    if (out.includes(v)) out = out.split(v).join(mask);
    // A value spanning lines (a PEM body) is also masked line by line, so per-line excerpts never show a fragment.
    if (parts.length > 1) {
      parts.forEach((part, i) => {
        const p = part.trim();
        if (p.length >= 4 && out.includes(p)) out = out.split(p).join(i === 0 ? mask : '…');
      });
    }
  }
  const lower = out.toLowerCase();
  const spans: Array<{ start: number; end: number; preview: string }> = [];
  for (const r of matchAll(out, lower, null, { redaction: true })) {
    if (spans.some((s) => r.start < s.end && r.end > s.start)) continue;
    spans.push({ start: r.start, end: r.end, preview: maskSecret(r.canonical, r.d.prefix ?? 0) });
  }
  if (spans.length === 0) return out;
  spans.sort((a, b) => b.start - a.start);
  for (const s of spans) out = out.slice(0, s.start) + s.preview + out.slice(s.end);
  return out;
}

/** True when text still contains something the detectors would flag (used by tests and import guards). */
export function containsSecret(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  for (const _ of matchAll(text, lower, null, { redaction: true })) return true;
  return false;
}

// ------------------------------------------------------------------- git history

export interface HistoryChunk {
  commit: string;
  path: string;
  /** Added lines joined with newlines, and the new-file line number of each. */
  text: string;
  lines: number[];
}

/** Parses `git log -p` output into the lines each commit added, per file. */
export function parseGitLog(log: string, maxChunks = 20_000): HistoryChunk[] {
  const out: HistoryChunk[] = [];
  let commit = '';
  let path = '';
  let newLine = 0;
  let cur: { lines: string[]; nums: number[] } | null = null;
  const flush = () => {
    if (cur && cur.lines.length && commit && path && out.length < maxChunks) out.push({ commit, path, text: cur.lines.join('\n'), lines: cur.nums });
    cur = null;
  };
  for (const raw of log.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('commit ')) {
      flush();
      commit = line.slice(7, 47).trim();
      path = '';
      continue;
    }
    if (line.startsWith('diff --git ')) {
      flush();
      path = '';
      continue;
    }
    if (line.startsWith('+++ ')) {
      flush();
      const p = line.slice(4).trim();
      path = p === '/dev/null' ? '' : p.replace(/^b\//, '');
      cur = { lines: [], nums: [] };
      continue;
    }
    if (line.startsWith('@@')) {
      const m = /\+(\d+)/.exec(line);
      newLine = m ? Number(m[1]) : 0;
      if (!cur) cur = { lines: [], nums: [] };
      continue;
    }
    if (!cur || !path) continue;
    if (line.startsWith('+')) {
      cur.lines.push(line.slice(1));
      cur.nums.push(newLine);
      newLine++;
    } else if (line.startsWith(' ')) newLine++;
  }
  flush();
  return out;
}
