import crypto from 'node:crypto';
import type { SystemSettings } from '../engine/context';
import { guardedFetch } from '../lib/outbound';
import type { ProviderField, ProviderInfo, Severity } from '../shared/types';
import { sendOneMail } from './mail';
import { escapeXml, renderEmailHtml, STATE_COLOR, STATE_EMOJI, type OutMessage } from './messages';
import { pushPayloadFor, sendWebPush } from '../oncall/push';
import { extraProviders } from './channels';

export interface SendDeps {
  settings: SystemSettings;
  baseUrl: string;
  /** Signed URL Twilio voice calls post keypresses to. */
  voiceActionUrl?: string;
  /** The message pages someone on call, so no sending allowance may hold it back. */
  page?: boolean;
}

/** What a provider reports back after accepting a message (used for delivery receipts). */
export interface SendReceipt {
  providerMessageId?: string;
}

export interface Provider {
  info: ProviderInfo;
  send(config: Record<string, unknown>, msg: OutMessage, deps: SendDeps): Promise<void | SendReceipt>;
  /** Extra validation beyond required fields (e.g. "one of these two fields"). */
  validate?(config: Record<string, unknown>): string | null;
}

/** The workspace has not connected the service this provider sends through: retrying cannot help. */
export class NotConfiguredError extends Error {}

/** What the workspace still has to connect before a provider can deliver, or null when it can. */
export function setupIssue(type: string, settings: Pick<SystemSettings, 'smtp' | 'twilio'>): string | null {
  if (type === 'email') return settings.smtp.host ? null : 'Email is not set up for this workspace';
  if (type === 'twilio_sms' || type === 'twilio_voice') {
    const { accountSid, authToken, fromNumber } = settings.twilio;
    if (accountSid && authToken && fromNumber) return null;
    return type === 'twilio_sms' ? 'Text messages are not set up for this workspace' : 'Phone calls are not set up for this workspace';
  }
  return null;
}

/** Overridable so tests and self-hosted gateways can stand in for the real APIs. */
const twilioApi = () => (process.env.OPSVORN_TWILIO_API_URL || 'https://api.twilio.com').replace(/\/+$/, '');
const slackApi = () => (process.env.OPSVORN_SLACK_API_URL || 'https://slack.com').replace(/\/+$/, '');

function statusCallback(baseUrl: string): string | null {
  return /^https?:\/\//.test(baseUrl) ? `${baseUrl.replace(/\/$/, '')}/api/v1/twilio/status` : null;
}

async function sid(res: Response): Promise<SendReceipt> {
  const json = (await res.json().catch(() => null)) as { sid?: string } | null;
  return json?.sid ? { providerMessageId: json.sid } : {};
}

const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));

async function request(url: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
  const { json, ...rest } = init;
  const res = await guardedFetch(url, {
    ...rest,
    method: rest.method ?? 'POST',
    headers: { ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...(rest.headers ?? {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 200)}`);
  }
  return res;
}

function lines(msg: OutMessage): string {
  const parts = [msg.text];
  if (msg.fields.length) parts.push(msg.fields.map((f) => `${f.name}: ${f.value}`).join('\n'));
  return parts.filter(Boolean).join('\n\n');
}

function markdownLinks(msg: OutMessage, style: 'slack' | 'md'): string {
  const link = (href: string, label: string) => (style === 'slack' ? `<${href}|${label}>` : `[${label}](${href})`);
  return [
    msg.confirmUrl && link(msg.confirmUrl, 'Confirm receipt'),
    msg.ackUrl && link(msg.ackUrl, 'Acknowledge'),
    msg.resolveUrl && link(msg.resolveUrl, 'Resolve'),
    msg.escalateUrl && link(msg.escalateUrl, 'Escalate'),
    link(msg.url, 'Open in Opsvorn'),
  ]
    .filter(Boolean)
    .join(' · ');
}

const f = (key: string, label: string, type: ProviderField['type'] = 'text', extra: Partial<ProviderField> = {}): ProviderField => ({
  key,
  label,
  type,
  required: true,
  ...extra,
});

const PD_SEVERITY: Record<Severity, string> = { critical: 'critical', high: 'error', warning: 'warning', info: 'info' };
const OG_PRIORITY: Record<Severity, string> = { critical: 'P1', high: 'P2', warning: 'P3', info: 'P5' };

export const providers: Record<string, Provider> = {
  webhook: {
    info: {
      type: 'webhook',
      label: 'Webhook',
      contactMethod: true,
      fields: [
        f('url', 'URL', 'url'),
        f('secret', 'Signing secret', 'password', { required: false, help: 'Adds an X-Opsvorn-Signature HMAC-SHA256 header' }),
        f('headers', 'Extra headers (JSON)', 'textarea', { required: false, placeholder: '{"Authorization":"Bearer ..."}' }),
      ],
    },
    async send(config, msg) {
      const body = JSON.stringify({
        event: msg.kind,
        state: msg.state,
        title: msg.title,
        text: msg.text,
        severity: msg.severity,
        url: msg.url,
        ackUrl: msg.ackUrl,
        resolveUrl: msg.resolveUrl,
        escalateUrl: msg.escalateUrl,
        confirmUrl: msg.confirmUrl,
        alertId: msg.alertId,
        alertIds: msg.alertIds,
        dedupKey: msg.dedupKey,
        monitorId: msg.monitorId,
        fields: msg.fields,
        data: msg.data,
        sentAt: new Date().toISOString(),
      });
      const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'Opsvorn-Webhook/0.1' };
      if (config.headers) {
        try {
          Object.assign(headers, typeof config.headers === 'string' ? JSON.parse(config.headers) : config.headers);
        } catch {
          throw new Error('Invalid extra headers JSON');
        }
      }
      if (config.secret) headers['x-opsvorn-signature'] = `sha256=${crypto.createHmac('sha256', s(config.secret)).update(body).digest('hex')}`;
      await request(s(config.url), { headers: headers, body });
    },
  },

  slack: {
    info: {
      type: 'slack',
      label: 'Slack',
      contactMethod: true,
      fields: [
        f('webhookUrl', 'Incoming webhook URL', 'url', { required: false, help: 'Simplest setup. Or use a bot token and channel for interactive buttons.' }),
        f('botToken', 'Bot token (xoxb-…)', 'password', { required: false, help: 'Posts with chat.postMessage so Acknowledge / Resolve / Escalate buttons work' }),
        f('channel', 'Channel or user ID', 'text', { required: false, placeholder: 'C0123456789' }),
        f('signingSecret', 'Signing secret', 'password', { required: false, help: 'From the Slack app; verifies button clicks sent to /api/v1/integrations/slack/interactions' }),
      ],
    },
    validate(config) {
      if (s(config.webhookUrl).trim() || (s(config.botToken).trim() && s(config.channel).trim())) return null;
      return 'Set an incoming webhook URL, or a bot token and channel';
    },
    async send(config, msg) {
      const interactive = Boolean(s(config.botToken) || s(config.signingSecret));
      const payload = { text: `${STATE_EMOJI[msg.state]} ${msg.title}`, attachments: [{ color: STATE_COLOR[msg.state], blocks: slackBlocks(msg, interactive) }] };
      if (s(config.botToken) && s(config.channel)) {
        const res = await request(`${slackApi()}/api/chat.postMessage`, {
          headers: { authorization: `Bearer ${s(config.botToken)}` },
          json: { channel: s(config.channel), unfurl_links: false, ...payload },
        });
        const out = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; ts?: string; channel?: string };
        if (!out.ok) throw new Error(`Slack chat.postMessage failed: ${out.error ?? 'unknown error'}`);
        return { providerMessageId: `${out.channel ?? s(config.channel)}:${out.ts ?? ''}` };
      }
      await request(s(config.webhookUrl), { json: payload });
    },
  },

  mattermost: {
    info: { type: 'mattermost', label: 'Mattermost', contactMethod: false, fields: [f('webhookUrl', 'Incoming webhook URL', 'url')] },
    async send(config, msg) {
      await request(s(config.webhookUrl), {
        json: {
          username: 'Opsvorn',
          attachments: [{ color: STATE_COLOR[msg.state], title: msg.title, text: `${lines(msg)}\n\n${markdownLinks(msg, 'md')}` }],
        },
      });
    },
  },

  discord: {
    info: { type: 'discord', label: 'Discord', contactMethod: true, fields: [f('webhookUrl', 'Webhook URL', 'url')] },
    async send(config, msg) {
      await request(s(config.webhookUrl), {
        json: {
          username: 'Opsvorn',
          embeds: [
            {
              title: msg.title.slice(0, 256),
              url: msg.url,
              description: `${msg.text}\n\n${markdownLinks(msg, 'md')}`.slice(0, 4000),
              color: parseInt(STATE_COLOR[msg.state].slice(1), 16),
              fields: msg.fields.slice(0, 20).map((x) => ({ name: x.name, value: x.value.slice(0, 1024) || '-', inline: true })),
              timestamp: new Date().toISOString(),
            },
          ],
        },
      });
    },
  },

  teams: {
    info: {
      type: 'teams',
      label: 'Microsoft Teams',
      contactMethod: false,
      fields: [f('webhookUrl', 'Workflow webhook URL', 'url', { help: 'Teams "Post to a channel when a webhook request is received" workflow' })],
    },
    async send(config, msg) {
      const actions = [
        msg.confirmUrl && { type: 'Action.OpenUrl', title: 'Confirm receipt', url: msg.confirmUrl },
        msg.ackUrl && { type: 'Action.OpenUrl', title: 'Acknowledge', url: msg.ackUrl },
        msg.resolveUrl && { type: 'Action.OpenUrl', title: 'Resolve', url: msg.resolveUrl },
        msg.escalateUrl && { type: 'Action.OpenUrl', title: 'Escalate', url: msg.escalateUrl },
        { type: 'Action.OpenUrl', title: 'Open in Opsvorn', url: msg.url },
      ].filter(Boolean);
      await request(s(config.webhookUrl), {
        json: {
          type: 'message',
          attachments: [
            {
              contentType: 'application/vnd.microsoft.card.adaptive',
              content: {
                $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
                type: 'AdaptiveCard',
                version: '1.4',
                body: [
                  { type: 'TextBlock', size: 'Medium', weight: 'Bolder', text: `${STATE_EMOJI[msg.state]} ${msg.title}`, wrap: true },
                  { type: 'TextBlock', text: msg.text, wrap: true },
                  { type: 'FactSet', facts: msg.fields.map((x) => ({ title: x.name, value: x.value })) },
                ],
                actions,
              },
            },
          ],
        },
      });
    },
  },

  google_chat: {
    info: { type: 'google_chat', label: 'Google Chat', contactMethod: false, fields: [f('webhookUrl', 'Space webhook URL', 'url')] },
    async send(config, msg) {
      await request(s(config.webhookUrl), { json: { text: `${STATE_EMOJI[msg.state]} *${msg.title}*\n${lines(msg)}\n${msg.url}` } });
    },
  },

  telegram: {
    info: {
      type: 'telegram',
      label: 'Telegram',
      contactMethod: true,
      fields: [f('botToken', 'Bot token', 'password'), f('chatId', 'Chat ID')],
    },
    async send(config, msg) {
      const buttons = [
        msg.ackUrl && { text: 'Acknowledge', url: msg.ackUrl },
        msg.resolveUrl && { text: 'Resolve', url: msg.resolveUrl },
        { text: 'Open', url: msg.url },
      ].filter(Boolean);
      await request(`https://api.telegram.org/bot${s(config.botToken)}/sendMessage`, {
        json: {
          chat_id: s(config.chatId),
          text: `${STATE_EMOJI[msg.state]} ${msg.title}\n\n${lines(msg)}`.slice(0, 4000),
          disable_web_page_preview: true,
          reply_markup: { inline_keyboard: [buttons] },
        },
      });
    },
  },

  email: {
    info: {
      type: 'email',
      label: 'Email',
      contactMethod: true,
      fields: [f('to', 'Recipient(s)', 'text', { placeholder: 'oncall@example.com, ops@example.com' })],
    },
    async send(config, msg, deps) {
      const smtp = deps.settings.smtp;
      if (!smtp.host) throw new NotConfiguredError('SMTP is not configured (Settings → Email)');
      const links = [
        msg.confirmUrl && `Confirm receipt: ${msg.confirmUrl}`,
        msg.ackUrl && `Acknowledge: ${msg.ackUrl}`,
        msg.resolveUrl && `Resolve: ${msg.resolveUrl}`,
        msg.escalateUrl && `Escalate: ${msg.escalateUrl}`,
        `Open: ${msg.url}`,
        msg.replyTo && 'Or reply to this email with "ack", "resolve" or "escalate".',
      ];
      const mail = {
        to: s(config.to),
        ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
        subject: msg.title,
        text: `${lines(msg)}\n\n${links.filter(Boolean).join('\n')}`,
        html: renderEmailHtml(msg),
      };
      const info = await sendOneMail(smtp, mail, { always: deps.page });
      return info?.messageId ? { providerMessageId: String(info.messageId) } : {};
    },
  },

  ntfy: {
    info: {
      type: 'ntfy',
      label: 'ntfy',
      contactMethod: true,
      fields: [
        f('server', 'Server URL', 'url', { required: false, placeholder: 'https://ntfy.sh' }),
        f('topic', 'Topic'),
        f('token', 'Access token', 'password', { required: false }),
      ],
    },
    async send(config, msg) {
      const server = (s(config.server) || 'https://ntfy.sh').replace(/\/+$/, '');
      const priority = msg.state === 'triggered' || msg.state === 'down' ? (msg.severity === 'critical' ? '5' : '4') : '3';
      const actions = [
        msg.ackUrl && `http, Acknowledge, ${msg.ackUrl}, method=POST, clear=true`,
        msg.resolveUrl && `http, Resolve, ${msg.resolveUrl}, method=POST, clear=true`,
        `view, Open, ${msg.url}`,
      ].filter(Boolean);
      await request(`${server}/${encodeURIComponent(s(config.topic))}`, {
        headers: {
          title: encodeURIComponent(msg.title).length === msg.title.length ? msg.title : `=?UTF-8?B?${Buffer.from(msg.title).toString('base64')}?=`,
          priority,
          tags: msg.state === 'resolved' || msg.state === 'up' ? 'white_check_mark' : msg.state === 'acknowledged' ? 'eyes' : 'rotating_light',
          click: msg.url,
          actions: actions.join('; '),
          ...(config.token ? { authorization: `Bearer ${s(config.token)}` } : {}),
        },
        body: lines(msg),
      });
    },
  },

  pushover: {
    info: {
      type: 'pushover',
      label: 'Pushover',
      contactMethod: true,
      fields: [f('userKey', 'User key', 'password'), f('appToken', 'Application token', 'password')],
    },
    async send(config, msg) {
      const urgent = msg.state === 'triggered' || msg.state === 'down';
      const params = new URLSearchParams({
        token: s(config.appToken),
        user: s(config.userKey),
        title: msg.title.slice(0, 250),
        message: lines(msg).slice(0, 1000),
        url: msg.ackUrl ?? msg.url,
        url_title: msg.ackUrl ? 'Acknowledge' : 'Open in Opsvorn',
        priority: urgent ? (msg.severity === 'critical' ? '2' : '1') : '0',
      });
      if (params.get('priority') === '2') {
        params.set('retry', '60');
        params.set('expire', '1800');
      }
      await request('https://api.pushover.net/1/messages.json', { body: params });
    },
  },

  gotify: {
    info: {
      type: 'gotify',
      label: 'Gotify',
      contactMethod: true,
      fields: [f('server', 'Server URL', 'url'), f('appToken', 'Application token', 'password')],
    },
    async send(config, msg) {
      const server = s(config.server).replace(/\/+$/, '');
      await request(`${server}/message`, {
        headers: { 'x-gotify-key': s(config.appToken) },
        json: {
          title: msg.title,
          message: `${lines(msg)}\n\n${markdownLinks(msg, 'md')}`,
          priority: msg.state === 'triggered' || msg.state === 'down' ? 8 : 4,
          extras: { 'client::display': { contentType: 'text/markdown' }, 'client::notification': { click: { url: msg.url } } },
        },
      });
    },
  },

  // Web Push to the installed Opsvorn app (team oncall). Subscriptions are created from My on-call.
  web_push: {
    info: {
      type: 'web_push',
      label: 'Push notification (Opsvorn app)',
      contactMethod: true,
      fields: [
        f('endpoint', 'Push endpoint', 'url', { help: 'Filled in for you by My on-call → Enable push on this device' }),
        f('p256dh', 'Device public key (p256dh)'),
        f('auth', 'Device auth secret', 'password'),
      ],
    },
    async send(config, msg, deps) {
      const urgent = msg.state === 'triggered' || msg.state === 'down' || msg.state === 'reminder';
      await sendWebPush(
        { endpoint: s(config.endpoint), p256dh: s(config.p256dh), auth: s(config.auth), vapidKey: config.vapidKey ? s(config.vapidKey) : undefined },
        pushPayloadFor(msg),
        { baseUrl: deps.baseUrl, urgency: urgent ? 'high' : 'normal', ...(msg.alertId ? { topic: `alert-${msg.alertId}` } : {}) },
      );
    },
  },

  twilio_sms: {
    info: {
      type: 'twilio_sms',
      label: 'SMS (Twilio)',
      contactMethod: true,
      fields: [f('phone', 'Phone number (E.164)', 'text', { placeholder: '+15551234567' })],
    },
    async send(config, msg, deps) {
      const { accountSid, authToken, fromNumber } = deps.settings.twilio;
      if (!accountSid || !authToken || !fromNumber) throw new NotConfiguredError('Twilio is not configured (Settings → Delivery)');
      const body = [msg.shortText, msg.replyHint].filter(Boolean).join('\n').slice(0, 640);
      const params = new URLSearchParams({ To: s(config.phone), From: fromNumber, Body: body });
      const callback = statusCallback(deps.baseUrl);
      if (callback) params.set('StatusCallback', callback);
      const res = await request(`${twilioApi()}/2010-04-01/Accounts/${accountSid}/Messages.json`, {
        headers: { authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}` },
        body: params,
      });
      return sid(res);
    },
  },

  twilio_voice: {
    info: {
      type: 'twilio_voice',
      label: 'Voice call (Twilio)',
      contactMethod: true,
      fields: [f('phone', 'Phone number (E.164)', 'text', { placeholder: '+15551234567' })],
    },
    async send(config, msg, deps) {
      const { accountSid, authToken, fromNumber } = deps.settings.twilio;
      if (!accountSid || !authToken || !fromNumber) throw new NotConfiguredError('Twilio is not configured (Settings → Delivery)');
      const say = escapeXml(msg.speech ?? `Opsvorn alert. ${msg.shortText}`);
      const menu = msg.voiceMenu ?? 'alert';
      const prompt = menu === 'confirm' ? VOICE_CONFIRM_PROMPT : VOICE_ALERT_PROMPT;
      const gather =
        deps.voiceActionUrl && menu !== 'none'
          ? `<Gather numDigits="1" timeout="10" action="${escapeXml(deps.voiceActionUrl)}" method="POST"><Say>${prompt}</Say></Gather>`
          : '';
      const twiml = `<Response><Say>${say}</Say>${gather}<Say>${say}</Say>${gather}</Response>`;
      const params = new URLSearchParams({ To: s(config.phone), From: fromNumber, Twiml: twiml });
      const callback = statusCallback(deps.baseUrl);
      if (callback) params.set('StatusCallback', callback);
      const res = await request(`${twilioApi()}/2010-04-01/Accounts/${accountSid}/Calls.json`, {
        headers: { authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}` },
        body: params,
      });
      return sid(res);
    },
  },

  pagerduty: {
    info: {
      type: 'pagerduty',
      label: 'PagerDuty (Events v2)',
      contactMethod: false,
      fields: [f('routingKey', 'Integration / routing key', 'password')],
    },
    async send(config, msg) {
      const action = msg.state === 'acknowledged' ? 'acknowledge' : msg.state === 'resolved' || msg.state === 'up' ? 'resolve' : 'trigger';
      const dedup = msg.alertId ? `opsvorn-alert-${msg.alertId}` : msg.monitorId ? `opsvorn-monitor-${msg.monitorId}` : undefined;
      await request('https://events.pagerduty.com/v2/enqueue', {
        json: {
          routing_key: s(config.routingKey),
          event_action: action,
          dedup_key: dedup,
          payload:
            action === 'trigger'
              ? {
                  summary: msg.title.slice(0, 1024),
                  source: 'opsvorn',
                  severity: PD_SEVERITY[msg.severity],
                  custom_details: Object.fromEntries(msg.fields.map((x) => [x.name, x.value])),
                }
              : undefined,
          links: [{ href: msg.url, text: 'Open in Opsvorn' }],
        },
      });
    },
  },

  opsgenie: {
    info: {
      type: 'opsgenie',
      label: 'Opsgenie',
      contactMethod: false,
      fields: [f('apiKey', 'API key', 'password'), f('region', 'Region', 'select', { required: false, options: ['us', 'eu'] })],
    },
    async send(config, msg) {
      const base = config.region === 'eu' ? 'https://api.eu.opsgenie.com' : 'https://api.opsgenie.com';
      const alias = msg.alertId ? `opsvorn-alert-${msg.alertId}` : `opsvorn-monitor-${msg.monitorId ?? 'test'}`;
      const headers = { authorization: `GenieKey ${s(config.apiKey)}` };
      if (msg.state === 'acknowledged' || msg.state === 'resolved' || msg.state === 'up') {
        const op = msg.state === 'acknowledged' ? 'acknowledge' : 'close';
        await request(`${base}/v2/alerts/${encodeURIComponent(alias)}/${op}?identifierType=alias`, { headers, json: { source: 'opsvorn' } });
        return;
      }
      await request(`${base}/v2/alerts`, {
        headers,
        json: {
          message: msg.title.slice(0, 130),
          alias,
          description: lines(msg).slice(0, 15000),
          priority: OG_PRIORITY[msg.severity],
          source: 'opsvorn',
          details: Object.fromEntries(msg.fields.map((x) => [x.name, x.value])),
        },
      });
    },
  },
};

// Providers added under notify/channels (the built-in types above take precedence).
for (const [type, provider] of Object.entries(extraProviders)) providers[type] ??= provider;
export const VOICE_ALERT_PROMPT = 'Press 4 to acknowledge. Press 6 to resolve. Press 8 to escalate. Press 1 to hear this again.';
export const VOICE_CONFIRM_PROMPT = 'Press 1 to confirm you received this test call.';

/** Slack Block Kit layout; interactive messages get real buttons handled by the interactions endpoint. */
function slackBlocks(msg: OutMessage, interactive: boolean): unknown[] {
  const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: `*${msg.title}*\n${msg.text}`.slice(0, 2900) } }];
  if (msg.fields.length) blocks.push({ type: 'section', fields: msg.fields.slice(0, 10).map((x) => ({ type: 'mrkdwn', text: `*${x.name}*\n${x.value}` })) });
  const ids = msg.alertIds?.length ? msg.alertIds : msg.alertId ? [msg.alertId] : [];
  const canary = (msg.data?.canary as { runId?: string } | undefined)?.runId;
  const button = (text: string, action: string, value: string, style?: 'primary' | 'danger') => ({
    type: 'button',
    text: { type: 'plain_text', text },
    action_id: `opsvorn_${action}`,
    value,
    ...(style ? { style } : {}),
  });
  const buttons: unknown[] = [];
  if (interactive && canary) buttons.push(button('Confirm receipt', 'confirm', `confirm:${canary}`, 'primary'));
  if (interactive && ids.length && (msg.state === 'triggered' || msg.state === 'reminder')) {
    const v = ids.slice(0, 40).join(',');
    buttons.push(button('Acknowledge', 'ack', `ack:${v}`, 'primary'), button('Resolve', 'resolve', `resolve:${v}`), button('Escalate', 'escalate', `escalate:${v}`, 'danger'));
  } else if (interactive && ids.length && msg.state === 'acknowledged') {
    buttons.push(button('Resolve', 'resolve', `resolve:${ids.slice(0, 40).join(',')}`, 'primary'));
  }
  if (buttons.length) {
    blocks.push({ type: 'actions', block_id: 'opsvorn_actions', elements: buttons });
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<${msg.url}|Open in Opsvorn>` }] });
  } else {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: markdownLinks(msg, 'slack') }] });
  }
  return blocks;
}

export function providerInfos(): ProviderInfo[] {
  return Object.values(providers).map((p) => p.info);
}

export function validateProviderConfig(type: string, config: Record<string, unknown>): string | null {
  const p = providers[type];
  if (!p) return `Unknown provider type "${type}"`;
  for (const field of p.info.fields) {
    const v = config[field.key];
    if (field.required && (v === undefined || v === null || String(v).trim() === '')) return `${field.label} is required`;
    if (field.type === 'url' && v) {
      try {
        const u = new URL(String(v));
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return `${field.label} must be an http(s) URL`;
      } catch {
        return `${field.label} must be a valid URL`;
      }
    }
  }
  return p.validate?.(config) ?? null;
}

/** Hides secret values when returning configs to the UI. */
export function maskConfig(type: string, config: Record<string, unknown>): Record<string, unknown> {
  const p = providers[type];
  if (!p) return config;
  const out = { ...config };
  for (const field of p.info.fields) if (field.type === 'password' && out[field.key]) out[field.key] = '••••••••';
  return out;
}

/** Keeps stored secrets when the UI sends back the mask. */
export function unmaskConfig(type: string, next: Record<string, unknown>, prev: Record<string, unknown>): Record<string, unknown> {
  const p = providers[type];
  if (!p) return next;
  const out = { ...next };
  for (const field of p.info.fields) if (field.type === 'password' && out[field.key] === '••••••••') out[field.key] = prev[field.key];
  return out;
}
