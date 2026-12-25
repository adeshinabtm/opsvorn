import crypto from 'node:crypto';
import type { OutMessage } from '../messages';
import { flatPayload } from './automation';
import { checkEmails, emailParts } from './email';
import { execute } from './http';
import type { BuildEnv, ChannelDef, Config, RequestSpec } from './types';
import { apiBase, bearer, dedupOrTitle, enc, formEncode, formPost, FORM_TYPE, isResolved, jsonPost, jwtRS256, list, opt, plain, privateKeyError, pushText, req, s, sel, sha1, smsText } from './util';

// ------------------------------------------------------------------ AWS Signature Version 4

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const sha256Hex = (v: string): string => crypto.createHash('sha256').update(v).digest('hex');
const hmac = (key: string | Buffer, v: string): Buffer => crypto.createHmac('sha256', key).update(v).digest();
const rfc3986 = (v: string): string => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const SIGNATURE_PLACEHOLDER = '<SigV4 signature>';

export function awsSigningKey(secret: string, date: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), 'aws4_request');
}

/** Adds AWS Signature Version 4 headers (x-amz-date, optional security token, authorization). */
export function signAws(spec: RequestSpec, creds: AwsCredentials, region: string, service: string, now: Date, preview = false): RequestSpec {
  const url = new URL(spec.url);
  const amzDate = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(spec.headers)) headers[name.toLowerCase()] = value;
  headers['x-amz-date'] = amzDate;
  if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
  const signed: Record<string, string> = { ...headers, host: url.host };
  const names = Object.keys(signed).sort();
  const canonicalHeaders = names.map((n) => `${n}:${signed[n]!.trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const query = [...url.searchParams]
    .map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`)
    .sort()
    .join('&');
  const canonicalRequest = [spec.method, url.pathname || '/', query, canonicalHeaders, signedHeaders, sha256Hex(spec.body ?? '')].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = preview ? SIGNATURE_PLACEHOLDER : crypto.createHmac('sha256', awsSigningKey(creds.secretAccessKey, date, region, service)).update(stringToSign).digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { ...spec, headers };
}

const REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;
const awsFields = () => [
  req('accessKeyId', 'Access key ID', 'text', { placeholder: 'AKIA…', help: 'An IAM user or role key allowed to call this API' }),
  req('secretAccessKey', 'Secret access key', 'password'),
  opt('sessionToken', 'Session token', 'password', { help: 'Only for temporary (STS) credentials' }),
];
const credsOf = (c: Config): AwsCredentials => ({
  accessKeyId: s(c.accessKeyId).trim(),
  secretAccessKey: s(c.secretAccessKey).trim(),
  sessionToken: s(c.sessionToken).trim() || undefined,
});
const regionError = (c: Config): string | null => (s(c.region).trim() && !REGION.test(s(c.region).trim()) ? 'Region must look like us-east-1' : null);

const SNS_TOPIC = /^arn:aws[\w-]*:sns:([a-z0-9-]+):\d{12}:[\w-]{1,256}$/;
const E164 = /^\+[1-9]\d{6,14}$/;

/** SNS subjects are printable ASCII without line breaks, under 100 characters. */
export function snsSubject(title: string): string {
  return title.replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim().slice(0, 99) || 'Opsvorn notification';
}

const snsRegion = (c: Config): string => s(c.region).trim() || SNS_TOPIC.exec(s(c.target).trim())?.[1] || 'us-east-1';

const awsSns: ChannelDef = {
  type: 'aws_sns',
  label: 'Amazon SNS',
  category: 'automation',
  description: 'Publish to an SNS topic (email, SMS, Lambda, SQS subscribers) or text a phone number',
  docsUrl: 'https://docs.aws.amazon.com/sns/latest/api/API_Publish.html',
  preview: 'webhook',
  templates: true,
  keywords: ['aws', 'amazon', 'topic', 'lambda', 'sqs', 'fanout'],
  fields: [
    req('target', 'Topic ARN or phone number', 'text', { placeholder: 'arn:aws:sns:us-east-1:123456789012:oncall' }),
    opt('region', 'Region', 'text', { placeholder: 'us-east-1', help: 'Defaults to the region in the topic ARN' }),
    ...awsFields(),
    sel('format', 'Message format', ['text', 'json'], { help: 'json publishes the Opsvorn payload for programmatic subscribers' }),
  ],
  validate(c) {
    const target = s(c.target).trim();
    if (!SNS_TOPIC.test(target) && !E164.test(target)) return 'Target must be an SNS topic ARN or a phone number like +15551234567';
    return regionError(c);
  },
  build(config, msg, env) {
    const region = snsRegion(config);
    const target = s(config.target).trim();
    const topic = target.startsWith('arn:');
    const message = s(config.format) === 'json' ? JSON.stringify(flatPayload(msg, env)) : topic ? `${msg.title}\n\n${plain(msg)}` : smsText(msg);
    const params: Record<string, string> = { Action: 'Publish', Version: '2010-03-31', Message: message };
    if (topic) {
      params.TopicArn = target;
      params.Subject = snsSubject(msg.title);
      if (target.endsWith('.fifo')) {
        params.MessageGroupId = `opsvorn-${sha1(dedupOrTitle(msg)).slice(0, 16)}`;
        params.MessageDeduplicationId = env.nonce;
      }
    } else params.PhoneNumber = target;
    return signAws(formPost(`${apiBase(config, `https://sns.${region}.amazonaws.com`)}/`, params), credsOf(config), region, 'sns', env.now, env.preview);
  },
};

const awsSes: ChannelDef = {
  type: 'aws_ses',
  label: 'Amazon SES',
  category: 'email',
  description: 'Email through Amazon Simple Email Service (API v2)',
  docsUrl: 'https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html',
  preview: 'email',
  templates: true,
  keywords: ['aws', 'amazon'],
  fields: [
    req('region', 'Region', 'text', { placeholder: 'us-east-1' }),
    ...awsFields(),
    req('from', 'From address', 'text', { placeholder: 'alerts@example.com', help: 'A verified SES identity' }),
    req('to', 'To', 'text', { placeholder: 'oncall@example.com, team@example.com', help: 'Comma separated' }),
    opt('configurationSet', 'Configuration set', 'text'),
  ],
  validate: (c) => (REGION.test(s(c.region).trim()) ? null : 'Region must look like us-east-1') ?? checkEmails(c),
  build(config, msg, env) {
    const region = s(config.region).trim() || 'us-east-1';
    const e = emailParts(msg);
    const data = (Data: string) => ({ Data, Charset: 'UTF-8' });
    const body = {
      FromEmailAddress: s(config.from).trim(),
      Destination: { ToAddresses: list(config.to) },
      Content: { Simple: { Subject: data(e.subject), Body: { Text: data(e.text), Html: data(e.html) } } },
      ...(s(config.configurationSet).trim() ? { ConfigurationSetName: s(config.configurationSet).trim() } : {}),
    };
    return signAws(jsonPost(`${apiBase(config, `https://email.${region}.amazonaws.com`)}/v2/email/outbound-emails`, body), credsOf(config), region, 'ses', env.now, env.preview);
  },
};

// ------------------------------------------------------------------ Google service accounts

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

export function serviceAccount(v: unknown): ServiceAccount | null {
  try {
    const j = JSON.parse(s(v)) as Partial<ServiceAccount> | null;
    return j && typeof j.client_email === 'string' && typeof j.private_key === 'string' ? (j as ServiceAccount) : null;
  } catch {
    return null;
  }
}

function serviceAccountError(v: unknown): string | null {
  if (!s(v).trim()) return null;
  const sa = serviceAccount(v);
  if (!sa) return 'Service account key must be the JSON key file of a Google service account';
  return privateKeyError(sa.private_key, 'The service account private_key');
}

const PREVIEW_ACCOUNT: ServiceAccount = { client_email: '<service account email>', private_key: '', project_id: '<project id>' };

/** The configured service account; previews of a half-filled form use a placeholder instead. */
function requireServiceAccount(config: Config, preview = false): ServiceAccount {
  const sa = serviceAccount(config.serviceAccount);
  if (sa) return sa;
  if (preview) return PREVIEW_ACCOUNT;
  throw new Error('Service account key is not a valid JSON key file');
}

const ASSERTION_PLACEHOLDER = '<JWT signed with the service account key>';
const TOKEN_PLACEHOLDER = '<access token>';
const tokenUrlOf = (sa: ServiceAccount): string => sa.token_uri || 'https://oauth2.googleapis.com/token';

/** The OAuth JWT-bearer exchange for a service account token. */
export function googleTokenRequest(sa: ServiceAccount, scope: string, now: Date, preview = false): RequestSpec {
  const iat = Math.floor(now.getTime() / 1000);
  const assertion = preview ? ASSERTION_PLACEHOLDER : jwtRS256({ iss: sa.client_email, scope, aud: tokenUrlOf(sa), iat, exp: iat + 3600 }, sa.private_key);
  return {
    label: 'Fetch access token',
    method: 'POST',
    url: tokenUrlOf(sa),
    headers: { ...FORM_TYPE },
    body: `${formEncode({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer' })}&assertion=${assertion}`,
  };
}

const googleTokens = new Map<string, { token: string; expiresAt: number }>();

/** A cached service account token, fetched when missing or within a minute of expiry. */
export async function googleToken(sa: ServiceAccount, scope: string, secrets: string[], now = Date.now()): Promise<string> {
  const key = `${sa.client_email}|${scope}|${tokenUrlOf(sa)}|${sha1(sa.private_key)}`;
  const cached = googleTokens.get(key);
  if (cached && cached.expiresAt - 60_000 > now) return cached.token;
  const res = await execute(googleTokenRequest(sa, scope, new Date(now)), { secrets });
  const j = res.json as { access_token?: string; expires_in?: number } | undefined;
  if (!j?.access_token) throw new Error('Google returned no access token');
  googleTokens.set(key, { token: j.access_token, expiresAt: now + (Number(j.expires_in) || 3600) * 1000 });
  if (googleTokens.size > 100) googleTokens.delete(googleTokens.keys().next().value!);
  return j.access_token;
}

export function clearGoogleTokens(): void {
  googleTokens.clear();
}

const saField = (help: string) => req('serviceAccount', 'Service account key (JSON)', 'password', { placeholder: '{"type": "service_account", …}', help });
const saSecrets = (sa: ServiceAccount) => [sa.private_key, sa.private_key.replace(/\n/g, '\\n')];

async function sendWithGoogle(config: Config, scope: string, secrets: string[], specs: (token: string) => RequestSpec[]) {
  const sa = requireServiceAccount(config);
  const all = [...secrets, ...saSecrets(sa)];
  const token = await googleToken(sa, scope, all);
  for (const spec of specs(token)) await execute(spec, { secrets: [...all, token] });
}

const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

export function spreadsheetId(v: unknown): string | null {
  const raw = s(v).trim();
  const id = /\/spreadsheets\/d\/([\w-]+)/.exec(raw)?.[1] ?? raw;
  return /^[\w-]{20,}$/.test(id) ? id : null;
}

/** The row appended per notification; values are sent RAW so text is never evaluated as a formula. */
export function sheetRow(msg: OutMessage, env: BuildEnv): string[] {
  return [
    env.now.toISOString(),
    msg.state,
    msg.severity,
    msg.title,
    msg.text,
    msg.url,
    msg.alertId ? String(msg.alertId) : '',
    msg.monitorId ?? '',
    msg.fields.map((f) => `${f.name}: ${f.value}`).join('; '),
  ];
}

function sheetsAppend(config: Config, msg: OutMessage, env: BuildEnv, token: string): RequestSpec {
  const sheet = s(config.sheet).trim() || 'Sheet1';
  const range = `'${sheet.replace(/'/g, "''")}'!A1`;
  return {
    ...jsonPost(
      `${apiBase(config, 'https://sheets.googleapis.com')}/v4/spreadsheets/${enc(spreadsheetId(config.spreadsheetId) ?? '')}/values/${enc(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      { values: [sheetRow(msg, env)] },
      { authorization: bearer(token) },
    ),
    label: 'Append row',
  };
}

const googleSheets: ChannelDef = {
  type: 'google_sheets',
  label: 'Google Sheets',
  category: 'automation',
  description: 'Append a row per notification to a spreadsheet: time, state, severity, title, text and link',
  docsUrl: 'https://developers.google.com/sheets/api/reference/rest/v4/spreadsheets.values/append',
  preview: 'webhook',
  keywords: ['google', 'spreadsheet', 'log', 'audit', 'workspace'],
  fields: [
    saField('Share the spreadsheet with the service account email as an editor'),
    req('spreadsheetId', 'Spreadsheet', 'text', { placeholder: 'https://docs.google.com/spreadsheets/d/…/edit', help: 'The spreadsheet URL or ID' }),
    opt('sheet', 'Sheet name', 'text', { placeholder: 'Sheet1' }),
  ],
  validate: (c) => serviceAccountError(c.serviceAccount) ?? (spreadsheetId(c.spreadsheetId) ? null : 'Spreadsheet must be a Google Sheets URL or ID'),
  build(config, msg, env) {
    const sa = requireServiceAccount(config, env.preview);
    return [googleTokenRequest(sa, SHEETS_SCOPE, env.now, env.preview), sheetsAppend(config, msg, env, TOKEN_PLACEHOLDER)];
  },
  send: (config, msg, _deps, env) => sendWithGoogle(config, SHEETS_SCOPE, [], (token) => [sheetsAppend(config, msg, env, token)]),
};

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const fcmTargets = (c: Config): string[] => list(s(c.targets).replace(/\s*\n\s*/g, ','));

function fcmRequest(config: Config, sa: ServiceAccount, target: string, msg: OutMessage, token: string): RequestSpec {
  const project = s(config.projectId).trim() || sa.project_id || '';
  const urgent = !isResolved(msg) && msg.state !== 'acknowledged' && (msg.severity === 'critical' || msg.severity === 'high');
  const topic = /^topic:/i.exec(target) ? target.replace(/^topic:\s*/i, '') : null;
  const data: Record<string, string> = { state: msg.state, severity: msg.severity, url: msg.url };
  if (msg.alertId) data.alertId = String(msg.alertId);
  if (msg.monitorId) data.monitorId = msg.monitorId;
  return {
    ...jsonPost(
      `${apiBase(config, 'https://fcm.googleapis.com')}/v1/projects/${enc(project)}/messages:send`,
      {
        message: {
          ...(topic ? { topic } : { token: target }),
          notification: { title: msg.title, body: pushText(msg) },
          data,
          android: { priority: urgent ? 'HIGH' : 'NORMAL' },
          apns: { headers: { 'apns-priority': urgent ? '10' : '5' }, payload: { aps: { sound: 'default' } } },
          ...(msg.url.startsWith('https://') ? { webpush: { fcm_options: { link: msg.url } } } : {}),
        },
      },
      { authorization: bearer(token) },
    ),
    label: topic ? `Send to topic ${topic}` : 'Send to device',
  };
}

const fcm: ChannelDef = {
  type: 'fcm',
  label: 'Firebase Cloud Messaging',
  category: 'push',
  description: 'Push to your own Android, iOS and web apps through FCM HTTP v1 (device tokens or topics)',
  docsUrl: 'https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages/send',
  preview: 'push',
  templates: true,
  keywords: ['firebase', 'google', 'android', 'ios', 'mobile', 'app'],
  fields: [
    saField('A service account with the Firebase Cloud Messaging API Admin role'),
    opt('projectId', 'Project ID', 'text', { placeholder: 'from the service account key' }),
    req('targets', 'Device tokens or topics', 'textarea', { placeholder: 'topic:oncall\n<device registration token>', help: 'One per line; prefix topics with "topic:"' }),
  ],
  validate(c) {
    const err = serviceAccountError(c.serviceAccount);
    if (err) return err;
    const sa = serviceAccount(c.serviceAccount);
    if (sa && !s(c.projectId).trim() && !sa.project_id) return 'Project ID is required (the key file has none)';
    const bad = fcmTargets(c).find((t) => (/^topic:/i.test(t) ? !/^topic:\s*[\w-.~%]{1,900}$/i.test(t) : !/^[\w:.-]{20,4096}$/.test(t)));
    return bad ? `"${bad.slice(0, 40)}" is not a device token or topic:<name>` : null;
  },
  build(config, msg, env) {
    const sa = requireServiceAccount(config, env.preview);
    return [googleTokenRequest(sa, FCM_SCOPE, env.now, env.preview), ...fcmTargets(config).map((t) => fcmRequest(config, sa, t, msg, TOKEN_PLACEHOLDER))];
  },
  send(config, msg, _deps, _env) {
    const sa = requireServiceAccount(config);
    return sendWithGoogle(config, FCM_SCOPE, [], (token) => fcmTargets(config).map((t) => fcmRequest(config, sa, t, msg, token)));
  },
};

export const cloudChannels: ChannelDef[] = [awsSns, awsSes, googleSheets, fcm];
