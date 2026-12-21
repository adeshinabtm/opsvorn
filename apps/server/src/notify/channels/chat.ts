import type { OutMessage } from '../messages';
import { execute } from './http';
import type { ChannelDef, Config, RequestSpec } from './types';
import {
  apiBase,
  bearer,
  body,
  clip,
  color,
  emoji,
  enc,
  formPost,
  hmacB64,
  hmacHex,
  htmlBody,
  isResolved,
  jsonPost,
  links,
  list,
  markdown,
  opt,
  plain,
  req,
  s,
  secretUrl,
  sel,
  trimSlash,
} from './util';

/** A stable conversation name per alert or monitor, for tools with topics or threads. */
export function threadName(msg: OutMessage): string {
  if (msg.alertId) return `Alert #${msg.alertId}`;
  const monitor = (msg.data as { monitor?: { name?: string } } | undefined)?.monitor?.name;
  if (msg.monitorId && monitor) return clip(`Monitor: ${monitor}`, 60);
  return clip(msg.title.replace(/^\[(?:Opsvorn|Vigil)\]\s*/, ''), 60);
}

const errcode = (json: unknown): string | null => {
  const j = json as { errcode?: number; errmsg?: string; code?: number; msg?: string; StatusCode?: number } | undefined;
  if (j && typeof j.errcode === 'number' && j.errcode !== 0) return `${j.errcode} ${j.errmsg ?? ''}`.trim();
  return null;
};

const rocketchat: ChannelDef = {
  type: 'rocketchat',
  label: 'Rocket.Chat',
  category: 'chat',
  description: 'Post to a Rocket.Chat channel through an incoming webhook',
  docsUrl: 'https://docs.rocket.chat/docs/integrations',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  fields: [
    secretUrl('webhookUrl', 'Webhook URL', 'https://chat.example.com/hooks/…'),
    opt('channel', 'Channel override', 'text', { placeholder: '#alerts', help: 'Defaults to the channel set on the webhook' }),
  ],
  build(config, msg) {
    return jsonPost(s(config.webhookUrl), {
      alias: 'Opsvorn',
      ...(s(config.channel) ? { channel: s(config.channel) } : {}),
      text: `${emoji(msg)} *${msg.title}*`,
      attachments: [
        {
          title: msg.title,
          title_link: msg.url,
          text: [msg.text, links(msg).map((l) => `[${l.label}](${l.url})`).join(' · ')].filter(Boolean).join('\n\n'),
          color: color(msg),
          fields: msg.fields.map((f) => ({ title: f.name, value: f.value, short: f.value.length < 40 })),
        },
      ],
    });
  },
};

const zulip: ChannelDef = {
  type: 'zulip',
  label: 'Zulip',
  category: 'chat',
  description: 'Post to a Zulip stream, one topic per alert so updates stay threaded',
  docsUrl: 'https://zulip.com/api/send-message',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  fields: [
    req('siteUrl', 'Zulip URL', 'url', { placeholder: 'https://yourorg.zulipchat.com' }),
    req('botEmail', 'Bot email', 'text', { placeholder: 'vigil-bot@yourorg.zulipchat.com' }),
    req('apiKey', 'Bot API key', 'password'),
    req('stream', 'Stream', 'text', { placeholder: 'alerts' }),
    opt('topic', 'Topic', 'text', { help: 'Leave empty for one topic per alert or monitor (threaded updates)' }),
  ],
  build(config, msg) {
    return formPost(
      `${trimSlash(s(config.siteUrl))}/api/v1/messages`,
      { type: 'stream', to: s(config.stream), topic: s(config.topic).trim() || threadName(msg), content: markdown(msg) },
      { authorization: `Basic ${Buffer.from(`${s(config.botEmail)}:${s(config.apiKey)}`).toString('base64')}` },
    );
  },
  check: ({ json }) => ((json as { result?: string })?.result === 'error' ? s((json as { msg?: string }).msg) || 'error' : null),
};

const webex: ChannelDef = {
  type: 'webex',
  label: 'Webex',
  category: 'chat',
  description: 'Message a Webex space or person through a bot',
  docsUrl: 'https://developer.webex.com/docs/api/v1/messages/create-a-message',
  preview: 'chat',
  templates: true,
  fields: [
    req('token', 'Bot access token', 'password'),
    opt('roomId', 'Space (room) ID', 'text', { help: 'Set this or the person email' }),
    opt('toPersonEmail', 'Person email', 'text', { placeholder: 'oncall@example.com' }),
  ],
  validate: (c) => (s(c.roomId).trim() || s(c.toPersonEmail).trim() ? null : 'Set a space ID or a person email'),
  build(config, msg) {
    const to = s(config.roomId).trim() ? { roomId: s(config.roomId).trim() } : { toPersonEmail: s(config.toPersonEmail).trim() };
    return jsonPost(`${apiBase(config, 'https://webexapis.com')}/v1/messages`, { ...to, markdown: markdown(msg), text: plain(msg) }, { authorization: bearer(s(config.token)) });
  },
};

const FEISHU_TEMPLATE: Record<string, string> = { triggered: 'red', down: 'red', reminder: 'red', degraded: 'orange', acknowledged: 'orange', resolved: 'green', up: 'green', test: 'blue' };

const feishu: ChannelDef = {
  type: 'feishu',
  label: 'Lark / Feishu',
  category: 'chat',
  description: 'Send an interactive card to a Lark or Feishu group bot (optionally signed)',
  docsUrl: 'https://open.larksuite.com/document/client-docs/bot-v3/add-custom-bot',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  keywords: ['lark', 'bytedance'],
  fields: [
    secretUrl('webhookUrl', 'Webhook URL', 'https://open.larksuite.com/open-apis/bot/v2/hook/…'),
    opt('secret', 'Signing secret', 'password', { help: 'Required when the bot has "signature verification" enabled' }),
  ],
  build(config, msg, env) {
    const ts = String(Math.floor(env.now.getTime() / 1000));
    const secret = s(config.secret).trim();
    const sign = secret ? { timestamp: ts, sign: hmacB64(`${ts}\n${secret}`, '') } : {};
    const actions = links(msg).map((l, i) => ({ tag: 'button', text: { tag: 'plain_text', content: l.label }, url: l.url, type: i === 0 ? 'primary' : 'default' }));
    return jsonPost(s(config.webhookUrl), {
      ...sign,
      msg_type: 'interactive',
      card: {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: `${emoji(msg)} ${msg.title}` }, template: FEISHU_TEMPLATE[msg.state] ?? 'blue' },
        elements: [
          { tag: 'markdown', content: markdown(msg, { title: false, links: false }) || msg.title },
          { tag: 'action', actions },
        ],
      },
    });
  },
  check: ({ json }) => {
    const j = json as { code?: number; msg?: string; StatusCode?: number; StatusMessage?: string } | undefined;
    if (j && typeof j.code === 'number' && j.code !== 0) return `${j.code} ${j.msg ?? ''}`.trim();
    if (j && typeof j.StatusCode === 'number' && j.StatusCode !== 0) return `${j.StatusCode} ${j.StatusMessage ?? ''}`.trim();
    return null;
  },
};

/** DingTalk's "加签" signature: base64(HMAC-SHA256(secret, `${timestamp}\n${secret}`)). */
export function dingtalkSign(secret: string, timestampMs: number): string {
  return hmacB64(secret, `${timestampMs}\n${secret}`);
}

const dingtalk: ChannelDef = {
  type: 'dingtalk',
  label: 'DingTalk',
  category: 'chat',
  description: 'Post markdown to a DingTalk group robot, signed with its secret',
  docsUrl: 'https://open.dingtalk.com/document/orgapp/custom-robots-send-group-messages',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  keywords: ['dingding', 'alibaba'],
  fields: [
    secretUrl('webhookUrl', 'Webhook URL', 'https://oapi.dingtalk.com/robot/send?access_token=…'),
    opt('secret', 'Signing secret', 'password', { placeholder: 'SEC…', help: 'For robots with the "sign" security setting' }),
    opt('atMobiles', 'Mention phone numbers', 'text', { placeholder: '13800000000, 13900000000' }),
    opt('atAll', 'Mention everyone on triggers', 'boolean'),
  ],
  build(config, msg, env) {
    const secret = s(config.secret).trim();
    let url = s(config.webhookUrl);
    if (secret) {
      const ts = env.now.getTime();
      url += `${url.includes('?') ? '&' : '?'}timestamp=${ts}&sign=${enc(dingtalkSign(secret, ts))}`;
    }
    const mobiles = list(config.atMobiles);
    const atAll = config.atAll === true && msg.state === 'triggered';
    const text = markdown(msg) + (mobiles.length ? `\n\n${mobiles.map((m) => `@${m}`).join(' ')}` : '');
    return jsonPost(url, { msgtype: 'markdown', markdown: { title: clip(msg.title, 60), text }, at: { atMobiles: mobiles, isAtAll: atAll } });
  },
  check: ({ json }) => errcode(json),
};

const WECOM_COLOR: Record<string, string> = { triggered: 'warning', down: 'warning', reminder: 'warning', degraded: 'comment', acknowledged: 'comment', resolved: 'info', up: 'info', test: 'info' };

const wecom: ChannelDef = {
  type: 'wecom',
  label: 'WeCom',
  category: 'chat',
  description: 'Post markdown to a WeCom (WeChat Work) group robot',
  docsUrl: 'https://developer.work.weixin.qq.com/document/path/91770',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  keywords: ['wechat work', 'weixin'],
  fields: [secretUrl('webhookUrl', 'Webhook URL', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…')],
  build(config, msg) {
    const content = [
      `<font color="${WECOM_COLOR[msg.state] ?? 'info'}">${emoji(msg)} **${msg.title}**</font>`,
      msg.text,
      ...msg.fields.map((f) => `> ${f.name}: <font color="comment">${f.value}</font>`),
      links(msg)
        .map((l) => `[${l.label}](${l.url})`)
        .join(' · '),
    ]
      .filter(Boolean)
      .join('\n');
    return jsonPost(s(config.webhookUrl), { msgtype: 'markdown', markdown: { content: clip(content, 4000) } });
  },
  check: ({ json }) => errcode(json),
};

const line: ChannelDef = {
  type: 'line',
  label: 'LINE',
  category: 'chat',
  description: 'Push a message to a LINE user or group through the Messaging API',
  docsUrl: 'https://developers.line.biz/en/reference/messaging-api/#send-push-message',
  preview: 'chat',
  templates: true,
  contactMethod: true,
  fields: [
    req('token', 'Channel access token', 'password'),
    req('to', 'User, group or room ID', 'text', { placeholder: 'U4af4980629…' }),
  ],
  build(config, msg) {
    return jsonPost(
      `${apiBase(config, 'https://api.line.me')}/v2/bot/message/push`,
      { to: s(config.to).trim(), messages: [{ type: 'text', text: clip(`${emoji(msg)} ${msg.title}\n\n${plain(msg)}`, 5000) }] },
      { authorization: bearer(s(config.token)) },
    );
  },
};

const signal: ChannelDef = {
  type: 'signal',
  label: 'Signal',
  category: 'chat',
  description: 'Send Signal messages through a signal-cli REST API server',
  docsUrl: 'https://bbernhard.github.io/signal-cli-rest-api/',
  preview: 'sms',
  noApiUrl: true,
  templates: true,
  contactMethod: true,
  fields: [
    req('url', 'signal-cli REST API URL', 'url', { placeholder: 'http://signal-cli:8080' }),
    req('number', 'Sender number', 'text', { placeholder: '+15551230000' }),
    req('recipients', 'Recipients', 'text', { placeholder: '+15557654321, group.abc…', help: 'Phone numbers or group IDs, comma separated' }),
  ],
  build(config, msg) {
    return jsonPost(`${trimSlash(s(config.url))}/v2/send`, { message: clip(`${emoji(msg)} ${msg.title}\n\n${plain(msg)}`, 4000), number: s(config.number).trim(), recipients: list(config.recipients) });
  },
};

// Matrix threads: the event id of the first message per alert, so updates land in its thread.
const matrixRoots = new Map<string, string>();
const MATRIX_ROOT_PLACEHOLDER = '<event id of the first message for this alert>';

function matrixRequest(config: Config, msg: OutMessage, txn: string, root: string | null): RequestSpec {
  const relates = root ? { 'm.relates_to': { rel_type: 'm.thread', event_id: root, is_falling_back: true, 'm.in_reply_to': { event_id: root } } } : {};
  const notice = s(config.msgtype) === 'm.notice';
  return jsonPost(
    `${trimSlash(s(config.homeserverUrl))}/_matrix/client/v3/rooms/${enc(s(config.roomId).trim())}/send/m.room.message/${enc(txn)}`,
    {
      msgtype: notice ? 'm.notice' : 'm.text',
      body: `${emoji(msg)} ${msg.title}\n\n${plain(msg)}`,
      format: 'org.matrix.custom.html',
      formatted_body: htmlBody(msg),
      ...relates,
    },
    { authorization: bearer(s(config.accessToken)) },
    'PUT',
  );
}

const matrixKey = (config: Config, msg: OutMessage) => {
  const key = msg.alertId ? `alert:${msg.alertId}` : msg.dedupKey || (msg.monitorId ? `monitor:${msg.monitorId}` : '');
  return key ? `${s(config.homeserverUrl)}|${s(config.roomId)}|${key}` : null;
};

const matrix: ChannelDef = {
  type: 'matrix',
  label: 'Matrix',
  category: 'chat',
  description: 'Post to a Matrix room; updates reply in the alert’s thread',
  docsUrl: 'https://spec.matrix.org/latest/client-server-api/#put_matrixclientv3roomsroomidsendeventtypetxnid',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  contactMethod: true,
  keywords: ['element', 'synapse'],
  fields: [
    req('homeserverUrl', 'Homeserver URL', 'url', { placeholder: 'https://matrix.example.org' }),
    req('accessToken', 'Access token', 'password'),
    req('roomId', 'Room ID', 'text', { placeholder: '!abcdef:example.org' }),
    sel('msgtype', 'Message type', ['m.text', 'm.notice'], { help: 'm.notice is how bots usually post (no notification for some clients)' }),
  ],
  validate: (c) => (s(c.roomId).trim() && !/^[!#]/.test(s(c.roomId).trim()) ? 'Room ID starts with ! (or # for an alias)' : null),
  build(config, msg, env) {
    const root = msg.state !== 'triggered' && msg.state !== 'test' && matrixKey(config, msg) ? MATRIX_ROOT_PLACEHOLDER : null;
    return matrixRequest(config, msg, `vigil-${env.nonce}`, root);
  },
  async send(config, msg, _deps, env) {
    const key = matrixKey(config, msg);
    const root = key && msg.state !== 'triggered' ? (matrixRoots.get(key) ?? null) : null;
    const res = await execute(matrixRequest(config, msg, `vigil-${env.nonce}`, root), { secrets: [s(config.accessToken)] });
    const eventId = (res.json as { event_id?: string } | undefined)?.event_id;
    if (key && msg.state === 'triggered' && eventId) {
      matrixRoots.set(key, eventId);
      if (matrixRoots.size > 2000) matrixRoots.delete(matrixRoots.keys().next().value!);
    }
    if (key && isResolved(msg)) matrixRoots.delete(key);
  },
};

const TEAMS_COLOR: Record<string, string> = { triggered: 'Attention', down: 'Attention', reminder: 'Attention', degraded: 'Warning', acknowledged: 'Warning', resolved: 'Good', up: 'Good', test: 'Accent' };

/** An Adaptive Card wrapped the way Teams workflows ("When a Teams webhook request is received") expect. */
export function adaptiveCardMessage(msg: OutMessage) {
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          msteams: { width: 'Full' },
          body: [
            { type: 'TextBlock', text: `${emoji(msg)} ${msg.title}`, weight: 'Bolder', size: 'Medium', wrap: true, color: TEAMS_COLOR[msg.state] ?? 'Default' },
            ...(msg.text ? [{ type: 'TextBlock', text: msg.text, wrap: true }] : []),
            ...(msg.fields.length ? [{ type: 'FactSet', facts: msg.fields.map((f) => ({ title: f.name, value: f.value })) }] : []),
          ],
          actions: links(msg).map((l) => ({ type: 'Action.OpenUrl', title: l.label, url: l.url })),
        },
      },
    ],
  };
}

const teamsWorkflow: ChannelDef = {
  type: 'teams_workflow',
  label: 'Microsoft Teams (templated card)',
  category: 'chat',
  description: 'A Teams workflow webhook card with your own title and body templates',
  docsUrl: 'https://support.microsoft.com/en-us/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  keywords: ['power automate', 'office 365', 'msteams', 'workflows', 'adaptive card'],
  fields: [secretUrl('webhookUrl', 'Workflow webhook URL', 'https://prod-00.westus.logic.azure.com:443/workflows/…')],
  build(config, msg) {
    return jsonPost(s(config.webhookUrl), adaptiveCardMessage(msg));
  },
};

const threema: ChannelDef = {
  type: 'threema',
  label: 'Threema',
  category: 'chat',
  description: 'Send end-to-end encrypted messaging app texts through the Threema Gateway',
  docsUrl: 'https://gateway.threema.ch/en/developer/api',
  preview: 'sms',
  templates: true,
  fields: [
    req('gatewayId', 'Gateway ID', 'text', { placeholder: '*VIGIL01' }),
    req('secret', 'Gateway secret', 'password'),
    sel('recipientType', 'Recipient type', ['id', 'phone', 'email']),
    req('recipient', 'Recipient', 'text', { placeholder: 'ECHOECHO', help: 'Threema ID, phone number (E.164 without +) or email' }),
  ],
  build(config, msg) {
    const kind = s(config.recipientType) || 'id';
    const key = kind === 'phone' ? 'phone' : kind === 'email' ? 'email' : 'to';
    return formPost(`${apiBase(config, 'https://msgapi.threema.ch')}/send_simple`, {
      from: s(config.gatewayId).trim(),
      [key]: s(config.recipient).trim(),
      secret: s(config.secret),
      text: clip(`${msg.title}\n\n${plain(msg)}`, 3500),
    });
  },
};

const zohoCliq: ChannelDef = {
  type: 'zoho_cliq',
  label: 'Zoho Cliq',
  category: 'chat',
  description: 'Post a card to a Zoho Cliq channel',
  docsUrl: 'https://www.zoho.com/cliq/help/restapi/v2/#Post_Message_Channel',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  fields: [secretUrl('webhookUrl', 'Channel webhook URL', 'https://cliq.zoho.com/api/v2/channelsbyname/alerts/message?zapikey=…')],
  build(config, msg) {
    return jsonPost(s(config.webhookUrl), {
      text: markdown(msg, { title: false, style: 'md' }).replace(/\*\*/g, '*'),
      bot: { name: 'Opsvorn' },
      card: { title: `${emoji(msg)} ${msg.title}`, theme: 'modern-inline' },
    });
  },
};

const pumble: ChannelDef = {
  type: 'pumble',
  label: 'Pumble',
  category: 'chat',
  description: 'Post to a Pumble channel through an incoming webhook',
  docsUrl: 'https://pumble.com/help/integrations/add-pumble-apps/incoming-webhooks-for-pumble/',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  fields: [secretUrl('webhookUrl', 'Webhook URL', 'https://api.pumble.com/workspaces/…/incomingWebhooks/postMessage/…')],
  build(config, msg) {
    return jsonPost(s(config.webhookUrl), {
      text: `${emoji(msg)} ${msg.title}`,
      attachments: [{ title: msg.title, text: [body(msg), links(msg).map((l) => `${l.label}: ${l.url}`).join('\n')].filter(Boolean).join('\n\n'), color: color(msg) }],
    });
  },
};

const nextcloudTalk: ChannelDef = {
  type: 'nextcloud_talk',
  label: 'Nextcloud Talk',
  category: 'chat',
  description: 'Post to a Nextcloud Talk conversation as a signed bot',
  docsUrl: 'https://nextcloud-talk.readthedocs.io/en/latest/bots/',
  preview: 'chat',
  noApiUrl: true,
  templates: true,
  fields: [
    req('host', 'Nextcloud URL', 'url', { placeholder: 'https://cloud.example.com' }),
    req('conversationToken', 'Conversation token', 'text', { placeholder: 'a1b2c3d4', help: 'The last part of the conversation URL' }),
    req('botSecret', 'Bot secret', 'password', { help: 'The secret used when installing the bot with occ talk:bot:install' }),
  ],
  build(config, msg, env) {
    const random = env.nonce.padEnd(32, '0');
    const message = clip(markdown(msg), 32000);
    return jsonPost(
      `${trimSlash(s(config.host))}/ocs/v2.php/apps/spreed/api/v1/bot/${enc(s(config.conversationToken).trim())}/message`,
      { message },
      {
        accept: 'application/json',
        'OCS-APIRequest': 'true',
        'X-Nextcloud-Talk-Bot-Random': random,
        'X-Nextcloud-Talk-Bot-Signature': hmacHex(s(config.botSecret), random + message),
      },
    );
  },
};

const whatsapp: ChannelDef = {
  type: 'whatsapp',
  label: 'WhatsApp',
  category: 'chat',
  description: 'Send WhatsApp messages through the WhatsApp Business Cloud API',
  docsUrl: 'https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages',
  preview: 'sms',
  templates: true,
  keywords: ['meta', 'facebook'],
  fields: [
    req('token', 'Access token', 'password'),
    req('phoneNumberId', 'Phone number ID', 'text', { placeholder: '1234567890' }),
    req('to', 'Recipient phone', 'text', { placeholder: '15551234567' }),
    opt('templateName', 'Message template', 'text', {
      help: 'Approved template to use (required outside the 24-hour service window); receives the title and text as parameters',
    }),
    opt('templateLanguage', 'Template language', 'text', { placeholder: 'en_US' }),
  ],
  build(config, msg) {
    const tpl = s(config.templateName).trim();
    const payload = tpl
      ? {
          messaging_product: 'whatsapp',
          to: s(config.to).replace(/[^\d]/g, ''),
          type: 'template',
          template: {
            name: tpl,
            language: { code: s(config.templateLanguage).trim() || 'en_US' },
            components: [{ type: 'body', parameters: [{ type: 'text', text: clip(msg.title, 200) }, { type: 'text', text: clip(msg.shortText, 600) }] }],
          },
        }
      : { messaging_product: 'whatsapp', to: s(config.to).replace(/[^\d]/g, ''), type: 'text', text: { preview_url: false, body: clip(`*${msg.title}*\n\n${plain(msg)}`, 4096) } };
    return jsonPost(`${apiBase(config, 'https://graph.facebook.com')}/v21.0/${enc(s(config.phoneNumberId).trim())}/messages`, payload, { authorization: bearer(s(config.token)) });
  },
};

export const chatChannels: ChannelDef[] = [
  teamsWorkflow,
  rocketchat,
  zulip,
  webex,
  feishu,
  dingtalk,
  wecom,
  line,
  signal,
  matrix,
  threema,
  zohoCliq,
  pumble,
  nextcloudTalk,
  whatsapp,
];
