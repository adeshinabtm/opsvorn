import { renderEmailHtml, type OutMessage } from '../messages';
import { execute } from './http';
import type { ChannelDef, Config, ProviderResponse, RequestSpec } from './types';
import { apiBase, basic, bearer, formPost, jsonPost, list, opt, plain, req, s, sel, sha1 } from './util';

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const recipients = (v: unknown) => list(v);
export const checkEmails = (c: Config): string | null => {
  const bad = [...recipients(c.to), s(c.from).trim()].find((e) => e && !EMAIL.test(e));
  return bad ? `"${bad}" is not an email address` : null;
};
const fromField = () => req('from', 'From address', 'text', { placeholder: 'alerts@example.com', help: 'Must be a verified sender or domain' });
const fromNameField = () => opt('fromName', 'From name', 'text', { placeholder: 'Opsvorn' });
const toField = () => req('to', 'To', 'text', { placeholder: 'oncall@example.com, team@example.com', help: 'Comma separated' });
const fromName = (c: Config) => s(c.fromName).trim() || 'Opsvorn';

/** Subject, plain text and the same HTML email the built-in SMTP channel sends. */
export function emailParts(msg: OutMessage) {
  return { subject: msg.title, text: plain(msg), html: renderEmailHtml(msg) };
}

const sendgrid: ChannelDef = {
  type: 'sendgrid',
  label: 'SendGrid',
  category: 'email',
  description: 'Email through the Twilio SendGrid v3 API',
  docsUrl: 'https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send',
  preview: 'email',
  popular: true,
  templates: true,
  fields: [req('apiKey', 'API key', 'password'), fromField(), fromNameField(), toField()],
  validate: checkEmails,
  build(config, msg) {
    const e = emailParts(msg);
    return jsonPost(
      `${apiBase(config, 'https://api.sendgrid.com')}/v3/mail/send`,
      {
        personalizations: [{ to: recipients(config.to).map((email) => ({ email })) }],
        from: { email: s(config.from).trim(), name: fromName(config) },
        subject: e.subject,
        content: [
          { type: 'text/plain', value: e.text },
          { type: 'text/html', value: e.html },
        ],
      },
      { authorization: bearer(s(config.apiKey)) },
    );
  },
};

const mailgun: ChannelDef = {
  type: 'mailgun',
  label: 'Mailgun',
  category: 'email',
  description: 'Email through the Mailgun messages API (US or EU region)',
  docsUrl: 'https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages',
  preview: 'email',
  templates: true,
  fields: [req('apiKey', 'API key', 'password'), req('domain', 'Sending domain', 'text', { placeholder: 'mg.example.com' }), sel('region', 'Region', ['us', 'eu']), fromField(), fromNameField(), toField()],
  validate: checkEmails,
  build(config, msg) {
    const e = emailParts(msg);
    const host = s(config.region) === 'eu' ? 'https://api.eu.mailgun.net' : 'https://api.mailgun.net';
    return formPost(
      `${apiBase(config, host)}/v3/${encodeURIComponent(s(config.domain).trim())}/messages`,
      { from: `${fromName(config)} <${s(config.from).trim()}>`, to: recipients(config.to), subject: e.subject, text: e.text, html: e.html },
      { authorization: basic('api', s(config.apiKey)) },
    );
  },
};

const postmark: ChannelDef = {
  type: 'postmark',
  label: 'Postmark',
  category: 'email',
  description: 'Email through Postmark (transactional message stream)',
  docsUrl: 'https://postmarkapp.com/developer/api/email-api',
  preview: 'email',
  templates: true,
  fields: [req('serverToken', 'Server API token', 'password'), fromField(), fromNameField(), toField(), opt('messageStream', 'Message stream', 'text', { placeholder: 'outbound' })],
  validate: checkEmails,
  build(config, msg) {
    const e = emailParts(msg);
    return jsonPost(
      `${apiBase(config, 'https://api.postmarkapp.com')}/email`,
      {
        From: `${fromName(config)} <${s(config.from).trim()}>`,
        To: recipients(config.to).join(','),
        Subject: e.subject,
        TextBody: e.text,
        HtmlBody: e.html,
        MessageStream: s(config.messageStream).trim() || 'outbound',
        Tag: 'opsvorn',
      },
      { 'x-postmark-server-token': s(config.serverToken), accept: 'application/json' },
    );
  },
  check({ json }: ProviderResponse) {
    const j = json as { ErrorCode?: number; Message?: string } | undefined;
    return j && typeof j.ErrorCode === 'number' && j.ErrorCode !== 0 ? `${j.ErrorCode} ${j.Message ?? ''}`.trim() : null;
  },
};

const resend: ChannelDef = {
  type: 'resend',
  label: 'Resend',
  category: 'email',
  description: 'Email through the Resend API',
  docsUrl: 'https://resend.com/docs/api-reference/emails/send-email',
  preview: 'email',
  templates: true,
  fields: [req('apiKey', 'API key', 'password'), fromField(), fromNameField(), toField()],
  validate: checkEmails,
  build(config, msg) {
    const e = emailParts(msg);
    return jsonPost(
      `${apiBase(config, 'https://api.resend.com')}/emails`,
      { from: `${fromName(config)} <${s(config.from).trim()}>`, to: recipients(config.to), subject: e.subject, html: e.html, text: e.text },
      { authorization: bearer(s(config.apiKey)) },
    );
  },
};

const brevo: ChannelDef = {
  type: 'brevo',
  label: 'Brevo',
  category: 'email',
  description: 'Email through Brevo (formerly Sendinblue) transactional email',
  docsUrl: 'https://developers.brevo.com/reference/sendtransacemail',
  preview: 'email',
  templates: true,
  keywords: ['sendinblue'],
  fields: [req('apiKey', 'API key', 'password'), fromField(), fromNameField(), toField()],
  validate: checkEmails,
  build(config, msg) {
    const e = emailParts(msg);
    return jsonPost(
      `${apiBase(config, 'https://api.brevo.com')}/v3/smtp/email`,
      {
        sender: { email: s(config.from).trim(), name: fromName(config) },
        to: recipients(config.to).map((email) => ({ email })),
        subject: e.subject,
        htmlContent: e.html,
        textContent: e.text,
        tags: ['opsvorn'],
      },
      { 'api-key': s(config.apiKey), accept: 'application/json' },
    );
  },
};

const mailjet: ChannelDef = {
  type: 'mailjet',
  label: 'Mailjet',
  category: 'email',
  description: 'Email through the Mailjet Send API v3.1',
  docsUrl: 'https://dev.mailjet.com/email/reference/send-emails/',
  preview: 'email',
  templates: true,
  fields: [req('apiKey', 'API key'), req('secretKey', 'Secret key', 'password'), fromField(), fromNameField(), toField()],
  validate: checkEmails,
  build(config, msg) {
    const e = emailParts(msg);
    return jsonPost(
      `${apiBase(config, 'https://api.mailjet.com')}/v3.1/send`,
      {
        Messages: [
          {
            From: { Email: s(config.from).trim(), Name: fromName(config) },
            To: recipients(config.to).map((Email) => ({ Email })),
            Subject: e.subject,
            TextPart: e.text,
            HTMLPart: e.html,
            CustomCampaign: 'opsvorn',
          },
        ],
      },
      { authorization: basic(s(config.apiKey).trim(), s(config.secretKey)) },
    );
  },
  check({ json }: ProviderResponse) {
    const bad = ((json as { Messages?: Array<{ Status?: string; Errors?: Array<{ ErrorMessage?: string }> }> })?.Messages ?? []).find((m) => m.Status && m.Status !== 'success');
    return bad ? s(bad.Errors?.[0]?.ErrorMessage) || `status ${bad.Status}` : null;
  },
};

const sparkpost: ChannelDef = {
  type: 'sparkpost',
  label: 'SparkPost',
  category: 'email',
  description: 'Email through SparkPost (Bird) transmissions (US or EU region)',
  docsUrl: 'https://developers.sparkpost.com/api/transmissions/',
  preview: 'email',
  templates: true,
  fields: [req('apiKey', 'API key', 'password'), sel('region', 'Region', ['us', 'eu']), fromField(), fromNameField(), toField()],
  validate: checkEmails,
  build(config, msg) {
    const e = emailParts(msg);
    const host = s(config.region) === 'eu' ? 'https://api.eu.sparkpost.com' : 'https://api.sparkpost.com';
    return jsonPost(
      `${apiBase(config, host)}/api/v1/transmissions`,
      {
        options: { transactional: true },
        recipients: recipients(config.to).map((email) => ({ address: { email } })),
        content: { from: { email: s(config.from).trim(), name: fromName(config) }, subject: e.subject, html: e.html, text: e.text },
      },
      { authorization: s(config.apiKey) },
    );
  },
};

// Microsoft Graph: client-credentials token (cached until shortly before it expires), then sendMail.
const graphTokens = new Map<string, { token: string; expiresAt: number }>();
const GRAPH_TOKEN_PLACEHOLDER = '<access token>';

function graphTokenRequest(config: Config): RequestSpec {
  return {
    ...formPost(`${trimLogin(config)}/${encodeURIComponent(s(config.tenantId).trim())}/oauth2/v2.0/token`, {
      client_id: s(config.clientId).trim(),
      client_secret: s(config.clientSecret),
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }),
    label: 'Fetch access token',
  };
}
const trimLogin = (config: Config) => s(config.loginUrl).trim().replace(/\/+$/, '') || 'https://login.microsoftonline.com';

function graphSendRequest(config: Config, msg: OutMessage, token: string): RequestSpec {
  const e = emailParts(msg);
  return {
    ...jsonPost(
      `${apiBase(config, 'https://graph.microsoft.com')}/v1.0/users/${encodeURIComponent(s(config.from).trim())}/sendMail`,
      {
        message: {
          subject: e.subject,
          body: { contentType: 'HTML', content: e.html },
          toRecipients: recipients(config.to).map((address) => ({ emailAddress: { address } })),
        },
        saveToSentItems: false,
      },
      { authorization: bearer(token) },
    ),
    label: 'Send mail',
  };
}

const graphKey = (c: Config) => `${s(c.tenantId).trim()}|${s(c.clientId).trim()}|${sha1(s(c.clientSecret))}|${trimLogin(c)}`;

/** A cached Graph app token, fetched when missing or within a minute of expiry. */
export async function graphToken(config: Config, secrets: string[], now = Date.now()): Promise<string> {
  const key = graphKey(config);
  const cached = graphTokens.get(key);
  if (cached && cached.expiresAt - 60_000 > now) return cached.token;
  const res = await execute(graphTokenRequest(config), { secrets });
  const j = res.json as { access_token?: string; expires_in?: number } | undefined;
  if (!j?.access_token) throw new Error('Microsoft identity platform returned no access token');
  graphTokens.set(key, { token: j.access_token, expiresAt: now + (Number(j.expires_in) || 3600) * 1000 });
  if (graphTokens.size > 100) graphTokens.delete(graphTokens.keys().next().value!);
  return j.access_token;
}

export function clearGraphTokens(): void {
  graphTokens.clear();
}

const microsoftGraph: ChannelDef = {
  type: 'microsoft_graph',
  label: 'Microsoft 365 email (Graph)',
  category: 'email',
  description: 'Send from a Microsoft 365 mailbox with the Graph API (app registration, Mail.Send)',
  docsUrl: 'https://learn.microsoft.com/en-us/graph/api/user-sendmail',
  preview: 'email',
  templates: true,
  keywords: ['outlook', 'office 365', 'exchange', 'azure ad', 'entra'],
  fields: [
    req('tenantId', 'Directory (tenant) ID'),
    req('clientId', 'Application (client) ID'),
    req('clientSecret', 'Client secret', 'password'),
    req('from', 'Send as (mailbox)', 'text', { placeholder: 'alerts@contoso.com' }),
    toField(),
    opt('loginUrl', 'Login URL', 'url', { placeholder: 'https://login.microsoftonline.com', help: 'Sovereign clouds only' }),
  ],
  validate: checkEmails,
  build(config, msg) {
    return [graphTokenRequest(config), graphSendRequest(config, msg, GRAPH_TOKEN_PLACEHOLDER)];
  },
  async send(config, msg) {
    const secrets = [s(config.clientSecret)];
    const token = await graphToken(config, secrets);
    await execute(graphSendRequest(config, msg, token), { secrets: [...secrets, token] });
  },
};

export const emailChannels: ChannelDef[] = [sendgrid, mailgun, postmark, resend, brevo, mailjet, sparkpost, microsoftGraph];
