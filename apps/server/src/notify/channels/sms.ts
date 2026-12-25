import type { ChannelDef, Config, ProviderResponse, RequestSpec } from './types';
import { apiBase, basic, bearer, formPost, jsonPost, list, opt, req, s, sel, smsSegments, smsText, trimSlash } from './util';

const PHONE = /^\+?[0-9][0-9 ()-]{5,19}$/;
const phones = (v: unknown) => list(v).map((p) => p.replace(/[ ()-]/g, ''));
const checkPhones = (config: Config, key = 'to', label = 'Recipient'): string | null => {
  const bad = list(config[key]).find((p) => !PHONE.test(p));
  return bad ? `${label} "${bad}" is not a phone number (use international format, e.g. +15551234567)` : null;
};
const toField = (help = 'International format, comma separated for several people') => req('to', 'To', 'text', { placeholder: '+15551234567', help });
const fromField = (label = 'From', help = 'Sender number or alphanumeric sender ID') => req('from', label, 'text', { placeholder: '+15557654321', help });

const vonage: ChannelDef = {
  type: 'vonage',
  label: 'Vonage SMS',
  category: 'sms',
  description: 'Text people through the Vonage (Nexmo) SMS API',
  docsUrl: 'https://developer.vonage.com/en/api/sms',
  preview: 'sms',
  templates: true,
  keywords: ['nexmo'],
  fields: [req('apiKey', 'API key'), req('apiSecret', 'API secret', 'password'), fromField(), toField()],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    const text = smsText(msg);
    const unicode = smsSegments(text).encoding === 'UCS-2';
    return phones(config.to).map((to) =>
      formPost(`${apiBase(config, 'https://rest.nexmo.com')}/sms/json`, {
        api_key: s(config.apiKey),
        api_secret: s(config.apiSecret),
        from: s(config.from).trim(),
        to: to.replace(/^\+/, ''),
        text,
        ...(unicode ? { type: 'unicode' } : {}),
      }),
    );
  },
  check({ json }: ProviderResponse) {
    const bad = ((json as { messages?: Array<{ status?: string; 'error-text'?: string }> })?.messages ?? []).find((m) => m.status !== '0');
    return bad ? `status ${bad.status}: ${bad['error-text'] ?? 'rejected'}` : null;
  },
};

const plivo: ChannelDef = {
  type: 'plivo',
  label: 'Plivo SMS',
  category: 'sms',
  description: 'Text people through Plivo',
  docsUrl: 'https://www.plivo.com/docs/messaging/api/message/send-a-message',
  preview: 'sms',
  templates: true,
  fields: [req('authId', 'Auth ID'), req('authToken', 'Auth token', 'password'), fromField(), toField()],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    return jsonPost(
      `${apiBase(config, 'https://api.plivo.com')}/v1/Account/${encodeURIComponent(s(config.authId).trim())}/Message/`,
      { src: s(config.from).trim(), dst: phones(config.to).join('<'), text: smsText(msg) },
      { authorization: basic(s(config.authId).trim(), s(config.authToken)) },
    );
  },
};

const messagebird: ChannelDef = {
  type: 'messagebird',
  label: 'MessageBird (Bird)',
  category: 'sms',
  description: 'Text people through the MessageBird SMS API',
  docsUrl: 'https://developers.messagebird.com/api/sms-messaging/',
  preview: 'sms',
  templates: true,
  keywords: ['bird'],
  fields: [req('accessKey', 'Access key', 'password'), fromField('Originator', 'Phone number or sender name (max 11 characters)'), toField()],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    return jsonPost(
      `${apiBase(config, 'https://rest.messagebird.com')}/messages`,
      { originator: s(config.from).trim(), recipients: phones(config.to).map((p) => p.replace(/^\+/, '')), body: smsText(msg) },
      { authorization: `AccessKey ${s(config.accessKey)}` },
    );
  },
};

const SINCH_REGIONS = ['us', 'eu', 'au', 'br', 'ca'];
const sinch: ChannelDef = {
  type: 'sinch',
  label: 'Sinch SMS',
  category: 'sms',
  description: 'Text people through the Sinch SMS REST API',
  docsUrl: 'https://developers.sinch.com/docs/sms/api-reference/',
  preview: 'sms',
  templates: true,
  fields: [req('servicePlanId', 'Service plan ID'), req('apiToken', 'API token', 'password'), sel('region', 'Region', SINCH_REGIONS), fromField(), toField()],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    const region = s(config.region) || 'us';
    return jsonPost(
      `${apiBase(config, `https://${region}.sms.api.sinch.com`)}/xms/v1/${encodeURIComponent(s(config.servicePlanId).trim())}/batches`,
      { from: s(config.from).trim(), to: phones(config.to), body: smsText(msg) },
      { authorization: bearer(s(config.apiToken)) },
    );
  },
};

const telnyx: ChannelDef = {
  type: 'telnyx',
  label: 'Telnyx SMS',
  category: 'sms',
  description: 'Text people through Telnyx messaging',
  docsUrl: 'https://developers.telnyx.com/api/messaging/send-message',
  preview: 'sms',
  templates: true,
  fields: [req('apiKey', 'API key', 'password'), fromField(), toField(), opt('messagingProfileId', 'Messaging profile ID', 'text', { help: 'Needed when sending from an alphanumeric sender' })],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    const profile = s(config.messagingProfileId).trim();
    return phones(config.to).map((to) =>
      jsonPost(
        `${apiBase(config, 'https://api.telnyx.com')}/v2/messages`,
        { from: s(config.from).trim(), to, text: smsText(msg), ...(profile ? { messaging_profile_id: profile } : {}) },
        { authorization: bearer(s(config.apiKey)) },
      ),
    );
  },
};

const clicksend: ChannelDef = {
  type: 'clicksend',
  label: 'ClickSend SMS',
  category: 'sms',
  description: 'Text people through ClickSend',
  docsUrl: 'https://developers.clicksend.com/docs/messaging/sms/other/send-sms',
  preview: 'sms',
  templates: true,
  fields: [req('username', 'Username'), req('apiKey', 'API key', 'password'), opt('from', 'From', 'text', { help: 'Dedicated number or sender ID; empty uses a shared number' }), toField()],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    const from = s(config.from).trim();
    return jsonPost(
      `${apiBase(config, 'https://rest.clicksend.com')}/v3/sms/send`,
      { messages: phones(config.to).map((to) => ({ source: 'opsvorn', body: smsText(msg), to, ...(from ? { from } : {}) })) },
      { authorization: basic(s(config.username).trim(), s(config.apiKey)) },
    );
  },
  check({ json }: ProviderResponse) {
    const j = json as { response_code?: string; response_msg?: string; data?: { messages?: Array<{ status?: string }> } } | undefined;
    if (j?.response_code && j.response_code !== 'SUCCESS') return `${j.response_code} ${j.response_msg ?? ''}`.trim();
    const bad = j?.data?.messages?.find((m) => m.status && m.status !== 'SUCCESS');
    return bad ? `message status ${bad.status}` : null;
  },
};

const elks46: ChannelDef = {
  type: 'elks46',
  label: '46elks SMS',
  category: 'sms',
  description: 'Text people through 46elks',
  docsUrl: 'https://46elks.com/docs/send-sms',
  preview: 'sms',
  templates: true,
  fields: [req('username', 'API username'), req('password', 'API password', 'password'), fromField('From', 'Phone number or sender name (max 11 characters)'), toField()],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    return phones(config.to).map((to) =>
      formPost(`${apiBase(config, 'https://api.46elks.com')}/a1/sms`, { from: s(config.from).trim(), to, message: smsText(msg) }, { authorization: basic(s(config.username).trim(), s(config.password)) }),
    );
  },
};

const sevenio: ChannelDef = {
  type: 'sevenio',
  label: 'seven.io SMS',
  category: 'sms',
  description: 'Text people through seven.io (formerly sms77)',
  docsUrl: 'https://docs.seven.io/en/rest-api/endpoints/sms',
  preview: 'sms',
  templates: true,
  keywords: ['sms77', 'seven'],
  fields: [req('apiKey', 'API key', 'password'), opt('from', 'From', 'text', { placeholder: 'Opsvorn' }), toField()],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    return jsonPost(`${apiBase(config, 'https://gateway.seven.io/api')}/sms`, { to: phones(config.to).join(','), from: s(config.from).trim() || 'Opsvorn', text: smsText(msg) }, { 'x-api-key': s(config.apiKey) });
  },
  check({ json, text }: ProviderResponse) {
    const code = s((json as { success?: unknown } | undefined)?.success ?? (typeof json === 'number' ? json : /^\d{3}$/.test(text.trim()) ? text.trim() : ''));
    return code && /^\d+$/.test(code) && code !== '100' && code !== '101' ? `status ${code}` : null;
  },
};

const octopush: ChannelDef = {
  type: 'octopush',
  label: 'Octopush SMS',
  category: 'sms',
  description: 'Text people through Octopush',
  docsUrl: 'https://dev.octopush.com/en/sms-gateway-api-documentation/send-sms/',
  preview: 'sms',
  templates: true,
  fields: [
    req('apiLogin', 'API login (email)'),
    req('apiKey', 'API key', 'password'),
    opt('from', 'Sender name', 'text', { placeholder: 'Opsvorn' }),
    sel('smsType', 'Route', ['sms_premium', 'sms_low_cost']),
    toField(),
  ],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    return jsonPost(
      `${apiBase(config, 'https://api.octopush.com/v1/public')}/sms-campaign/send`,
      {
        recipients: phones(config.to).map((phone_number) => ({ phone_number })),
        text: smsText(msg),
        type: s(config.smsType) || 'sms_premium',
        purpose: 'alert',
        sender: s(config.from).trim() || 'Opsvorn',
      },
      { 'api-key': s(config.apiKey), 'api-login': s(config.apiLogin).trim(), 'cache-control': 'no-cache' },
    );
  },
};

const smseagle: ChannelDef = {
  type: 'smseagle',
  label: 'SMSEagle',
  category: 'sms',
  description: 'Text people from an on-premises SMSEagle hardware gateway',
  docsUrl: 'https://www.smseagle.eu/docs/apiv2/',
  preview: 'sms',
  noApiUrl: true,
  templates: true,
  fields: [
    req('deviceUrl', 'Device URL', 'url', { placeholder: 'https://smseagle.local' }),
    req('accessToken', 'API access token', 'password'),
    toField(),
    sel('priority', 'Priority', ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'], { help: 'Higher numbers are sent first' }),
  ],
  validate: (c) => checkPhones(c),
  build(config, msg) {
    const text = smsText(msg);
    return jsonPost(
      `${trimSlash(s(config.deviceUrl))}/api/v2/messages/sms`,
      { to: phones(config.to), text, encoding: smsSegments(text).encoding === 'UCS-2' ? 'unicode' : 'standard', priority: Number(s(config.priority) || 0) },
      { 'access-token': s(config.accessToken) },
    );
  },
  check({ json }: ProviderResponse) {
    if (!Array.isArray(json)) return null;
    const failed = json.filter((m: { status?: string }) => m?.status !== 'queued');
    return failed.length === json.length && json.length ? `no message queued (${s((failed[0] as { message?: string }).message) || 'rejected'})` : null;
  },
};

const smsGateway: ChannelDef = {
  type: 'sms_gateway',
  label: 'SMS Gateway for Android',
  category: 'sms',
  description: 'Text people from an Android phone running SMS Gateway (cloud or local server)',
  docsUrl: 'https://docs.sms-gate.app/',
  preview: 'sms',
  noApiUrl: true,
  templates: true,
  keywords: ['android', 'sms-gate', 'phone'],
  fields: [
    opt('serverUrl', 'Server URL', 'url', { placeholder: 'https://api.sms-gate.app/3rdparty/v1', help: 'The cloud server, or http://<phone-ip>:8080 for the local server' }),
    req('username', 'Username'),
    req('password', 'Password', 'password'),
    toField(),
  ],
  validate: (c) => checkPhones(c),
  build(config, msg): RequestSpec {
    return jsonPost(
      `${trimSlash(s(config.serverUrl).trim() || 'https://api.sms-gate.app/3rdparty/v1')}/message`,
      { textMessage: { text: smsText(msg) }, phoneNumbers: phones(config.to) },
      { authorization: basic(s(config.username).trim(), s(config.password)) },
    );
  },
};

export const smsChannels: ChannelDef[] = [vonage, plivo, messagebird, sinch, telnyx, clicksend, elks46, sevenio, octopush, smseagle, smsGateway];
