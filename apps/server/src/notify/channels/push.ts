import type { OutMessage } from '../messages';
import type { ChannelDef } from './types';
import { apiBase, enc, isResolved, jsonPost, list, markdown, opt, pushText, req, s, sel, trimSlash } from './util';

const urgent = (msg: OutMessage) => !isResolved(msg) && msg.state !== 'acknowledged' && (msg.severity === 'critical' || msg.severity === 'high');

/** `{code: N}` style response checks shared by several Chinese push services. */
const codeIs =
  (ok: number) =>
  ({ json }: { json: unknown }): string | null => {
    const j = json as { code?: number; msg?: string; message?: string } | undefined;
    return j && typeof j.code === 'number' && j.code !== ok ? `${j.code} ${j.msg ?? j.message ?? ''}`.trim() : null;
  };

const pushbullet: ChannelDef = {
  type: 'pushbullet',
  label: 'Pushbullet',
  category: 'push',
  description: 'Push a note with a link to your phone and browsers',
  docsUrl: 'https://docs.pushbullet.com/#create-push',
  preview: 'push',
  templates: true,
  contactMethod: true,
  fields: [
    req('accessToken', 'Access token', 'password'),
    opt('deviceIden', 'Device iden', 'text', { help: 'Push to one device instead of all of them' }),
    opt('channelTag', 'Channel tag', 'text', { help: 'Push to everyone subscribed to a channel you own' }),
  ],
  build(config, msg) {
    const target = s(config.deviceIden).trim() ? { device_iden: s(config.deviceIden).trim() } : s(config.channelTag).trim() ? { channel_tag: s(config.channelTag).trim() } : {};
    return jsonPost(`${apiBase(config, 'https://api.pushbullet.com')}/v2/pushes`, { type: 'link', title: msg.title, body: pushText(msg), url: msg.url, ...target }, { 'access-token': s(config.accessToken) });
  },
};

const BARK_LEVELS = ['auto', 'active', 'timeSensitive', 'passive', 'critical'];
const bark: ChannelDef = {
  type: 'bark',
  label: 'Bark',
  category: 'push',
  description: 'iOS push through a Bark server; critical alerts can break through Focus',
  docsUrl: 'https://bark.day.app/#/en-us/tutorial',
  preview: 'push',
  noApiUrl: true,
  templates: true,
  contactMethod: true,
  keywords: ['ios', 'iphone'],
  fields: [
    opt('serverUrl', 'Bark server', 'url', { placeholder: 'https://api.day.app' }),
    req('deviceKey', 'Device key', 'password'),
    sel('level', 'Interruption level', BARK_LEVELS, { help: 'Auto: critical for critical alerts, time-sensitive for high, passive for recoveries' }),
    opt('group', 'Group', 'text', { placeholder: 'Opsvorn' }),
    opt('sound', 'Sound', 'text', { placeholder: 'alarm' }),
  ],
  build(config, msg) {
    const chosen = s(config.level) || 'auto';
    const level =
      chosen !== 'auto'
        ? chosen
        : isResolved(msg)
          ? 'passive'
          : urgent(msg)
            ? msg.severity === 'critical'
              ? 'critical'
              : 'timeSensitive'
            : 'active';
    return jsonPost(`${trimSlash(s(config.serverUrl).trim() || 'https://api.day.app')}/push`, {
      device_key: s(config.deviceKey),
      title: msg.title,
      body: pushText(msg),
      url: msg.url,
      group: s(config.group).trim() || 'Opsvorn',
      level,
      ...(s(config.sound).trim() ? { sound: s(config.sound).trim() } : {}),
      ...(level === 'critical' ? { volume: 5 } : {}),
    });
  },
  check: codeIs(200),
};

const gorush: ChannelDef = {
  type: 'gorush',
  label: 'Gorush',
  category: 'push',
  description: 'Send APNs, FCM or Huawei pushes through your own Gorush server',
  docsUrl: 'https://github.com/appleboy/gorush#web-api',
  preview: 'push',
  noApiUrl: true,
  templates: true,
  fields: [
    req('serverUrl', 'Gorush server', 'url', { placeholder: 'https://gorush.example.com' }),
    req('deviceTokens', 'Device tokens', 'textarea', { help: 'One per line' }),
    sel('platform', 'Platform', ['ios', 'android', 'huawei'], { required: true }),
    opt('topic', 'Topic / bundle ID', 'text', { placeholder: 'com.example.app', help: 'Required by APNs' }),
  ],
  build(config, msg) {
    const platform = { ios: 1, android: 2, huawei: 3 }[s(config.platform) || 'ios'] ?? 1;
    return jsonPost(`${trimSlash(s(config.serverUrl))}/api/push`, {
      notifications: [
        {
          tokens: list(config.deviceTokens),
          platform,
          title: msg.title,
          message: pushText(msg),
          priority: urgent(msg) ? 'high' : 'normal',
          ...(s(config.topic).trim() ? { topic: s(config.topic).trim() } : {}),
          data: { url: msg.url, state: msg.state, alertId: msg.alertId ?? null },
        },
      ],
    });
  },
};

const pushy: ChannelDef = {
  type: 'pushy',
  label: 'Pushy',
  category: 'push',
  description: 'Push to devices through Pushy',
  docsUrl: 'https://pushy.me/docs/api/send-notifications',
  preview: 'push',
  templates: true,
  fields: [req('apiKey', 'Secret API key', 'password'), req('deviceTokens', 'Device tokens or topic', 'textarea', { help: 'One device token per line, or /topics/<name>' })],
  build(config, msg) {
    const to = list(config.deviceTokens);
    return jsonPost(`${apiBase(config, 'https://api.pushy.me')}/push?api_key=${enc(s(config.apiKey))}`, {
      to: to.length === 1 ? to[0] : to,
      data: { title: msg.title, message: pushText(msg), url: msg.url },
      notification: { title: msg.title, body: pushText(msg), badge: 1, sound: 'ping.aiff' },
    });
  },
};

/** ServerChan endpoints differ by key format: Turbo (SCT…), ServerChan 3 (sctp<uid>t…) and Max (scx-<uid>-…). */
export function serverchanUrl(sendKey: string): string {
  const key = sendKey.trim();
  const max = /^scx-([1-9]\d{0,19})-.+$/.exec(key);
  if (max) return `https://${max[1]}.max.ft07.com/${key}.send`;
  const sc3 = /^sctp(\d+)t/i.exec(key);
  if (sc3) return `https://${sc3[1]}.push.ft07.com/send/${key}.send`;
  return `https://sctapi.ftqq.com/${key}.send`;
}

const serverchan: ChannelDef = {
  type: 'serverchan',
  label: 'ServerChan',
  category: 'push',
  description: 'WeChat push through ServerChan (Turbo, 3 and Max keys)',
  docsUrl: 'https://sct.ftqq.com/',
  preview: 'push',
  noApiUrl: true,
  templates: true,
  contactMethod: true,
  keywords: ['wechat', 'server酱'],
  fields: [req('sendKey', 'SendKey', 'password')],
  validate: (c) => (/^scx-/.test(s(c.sendKey).trim()) && !/^scx-[1-9]\d{0,19}-.+$/.test(s(c.sendKey).trim()) ? 'That ServerChan Max SendKey looks malformed' : null),
  build(config, msg) {
    return jsonPost(serverchanUrl(s(config.sendKey)), { title: msg.title.slice(0, 32), desp: markdown(msg, { title: false }) });
  },
  check: codeIs(0),
};

const pushplus: ChannelDef = {
  type: 'pushplus',
  label: 'PushPlus',
  category: 'push',
  description: 'WeChat push through PushPlus',
  docsUrl: 'https://www.pushplus.plus/doc/',
  preview: 'push',
  templates: true,
  contactMethod: true,
  keywords: ['wechat'],
  fields: [req('token', 'Token', 'password'), opt('topic', 'Group code', 'text', { help: 'Send to a PushPlus group instead of yourself' })],
  build(config, msg) {
    return jsonPost(`${apiBase(config, 'https://www.pushplus.plus')}/send`, {
      token: s(config.token),
      title: msg.title,
      content: markdown(msg, { title: false }),
      template: 'markdown',
      ...(s(config.topic).trim() ? { topic: s(config.topic).trim() } : {}),
    });
  },
  check: codeIs(200),
};

const wxpusher: ChannelDef = {
  type: 'wxpusher',
  label: 'WxPusher',
  category: 'push',
  description: 'WeChat push through WxPusher simple-push tokens',
  docsUrl: 'https://wxpusher.zjiecode.com/docs/',
  preview: 'push',
  templates: true,
  contactMethod: true,
  keywords: ['wechat'],
  fields: [req('spt', 'Simple push tokens (SPT)', 'password', { help: 'Comma separated for several people' })],
  build(config, msg) {
    return jsonPost(`${apiBase(config, 'https://wxpusher.zjiecode.com')}/api/send/message/simple-push`, {
      content: markdown(msg),
      summary: msg.title.slice(0, 100),
      contentType: 3,
      sptList: list(config.spt),
      url: msg.url,
    });
  },
  check: codeIs(1000),
};

const pushdeer: ChannelDef = {
  type: 'pushdeer',
  label: 'PushDeer',
  category: 'push',
  description: 'Push through PushDeer or a self-hosted PushDeer server',
  docsUrl: 'https://www.pushdeer.com/',
  preview: 'push',
  noApiUrl: true,
  templates: true,
  contactMethod: true,
  fields: [req('pushKey', 'Push key', 'password'), opt('serverUrl', 'Server', 'url', { placeholder: 'https://api2.pushdeer.com' })],
  build(config, msg) {
    return jsonPost(`${trimSlash(s(config.serverUrl).trim() || 'https://api2.pushdeer.com')}/message/push`, {
      pushkey: s(config.pushKey),
      text: msg.title,
      desp: markdown(msg, { title: false }),
      type: 'markdown',
    });
  },
  check: codeIs(0),
};

const homeAssistant: ChannelDef = {
  type: 'home_assistant',
  label: 'Home Assistant',
  category: 'push',
  description: 'Call a Home Assistant notify service (companion app pushes, TTS, lights …)',
  docsUrl: 'https://www.home-assistant.io/integrations/notify/',
  preview: 'push',
  noApiUrl: true,
  templates: true,
  contactMethod: true,
  fields: [
    req('haUrl', 'Home Assistant URL', 'url', { placeholder: 'http://homeassistant.local:8123' }),
    req('token', 'Long-lived access token', 'password'),
    req('service', 'Notify service', 'text', { placeholder: 'mobile_app_pixel_8', help: 'The part after notify. in the service name' }),
  ],
  validate: (c) => (/^[a-z0-9_]+$/.test(s(c.service).trim().replace(/^notify\./, '')) ? null : 'Notify service is a name like mobile_app_pixel_8'),
  build(config, msg) {
    const service = s(config.service).trim().replace(/^notify\./, '');
    return jsonPost(
      `${trimSlash(s(config.haUrl))}/api/services/notify/${enc(service)}`,
      {
        title: msg.title,
        message: pushText(msg),
        data: {
          url: msg.url,
          clickAction: msg.url,
          tag: msg.alertId ? `opsvorn-alert-${msg.alertId}` : undefined,
          ...(urgent(msg) ? { priority: 'high', ttl: 0, push: { 'interruption-level': msg.severity === 'critical' ? 'critical' : 'time-sensitive' } } : {}),
        },
      },
      { authorization: `Bearer ${s(config.token)}` },
    );
  },
};

const APPRISE_TYPE: Record<string, string> = { triggered: 'failure', down: 'failure', reminder: 'failure', degraded: 'warning', acknowledged: 'warning', resolved: 'success', up: 'success' };
const apprise: ChannelDef = {
  type: 'apprise',
  label: 'Apprise API',
  category: 'push',
  description: 'Fan out to 100+ services through an Apprise API server',
  docsUrl: 'https://github.com/caronc/apprise-api',
  preview: 'push',
  noApiUrl: true,
  templates: true,
  contactMethod: true,
  fields: [
    req('serverUrl', 'Apprise API server', 'url', { placeholder: 'http://apprise:8000' }),
    opt('configKey', 'Configuration key', 'text', { help: 'A stored Apprise configuration (stateful mode)' }),
    opt('urls', 'Apprise URLs', 'password', { help: 'Or the destination URLs themselves (stateless mode), comma separated' }),
    opt('tag', 'Tag', 'text', { help: 'Only notify services with this tag (stateful mode)' }),
  ],
  validate: (c) => (s(c.configKey).trim() || s(c.urls).trim() ? null : 'Set a configuration key or Apprise URLs'),
  build(config, msg) {
    const key = s(config.configKey).trim();
    const payload = { title: msg.title, body: markdown(msg, { title: false }), type: APPRISE_TYPE[msg.state] ?? 'info', format: 'markdown' };
    if (key) return jsonPost(`${trimSlash(s(config.serverUrl))}/notify/${enc(key)}`, { ...payload, ...(s(config.tag).trim() ? { tag: s(config.tag).trim() } : {}) });
    return jsonPost(`${trimSlash(s(config.serverUrl))}/notify/`, { ...payload, urls: s(config.urls).trim() });
  },
};

const onesignal: ChannelDef = {
  type: 'onesignal',
  label: 'OneSignal',
  category: 'push',
  description: 'Push to your app’s users through OneSignal',
  docsUrl: 'https://documentation.onesignal.com/reference/push-notification',
  preview: 'push',
  templates: true,
  fields: [
    req('appId', 'App ID'),
    req('apiKey', 'REST API key', 'password'),
    opt('segments', 'Segments', 'text', { placeholder: 'Subscribed Users', help: 'Comma separated; ignored when external IDs are set' }),
    opt('externalIds', 'External user IDs', 'textarea', { help: 'One per line, to push to specific users' }),
  ],
  build(config, msg) {
    const ids = list(config.externalIds);
    const target = ids.length ? { include_aliases: { external_id: ids }, target_channel: 'push' } : { included_segments: list(config.segments).length ? list(config.segments) : ['Subscribed Users'] };
    return jsonPost(
      `${apiBase(config, 'https://api.onesignal.com')}/notifications`,
      {
        app_id: s(config.appId).trim(),
        ...target,
        headings: { en: msg.title },
        contents: { en: pushText(msg) },
        url: msg.url,
        priority: urgent(msg) ? 10 : 5,
        ...(urgent(msg) ? { ios_interruption_level: 'time_sensitive' } : {}),
        data: { alertId: msg.alertId ?? null, state: msg.state },
      },
      { authorization: `Key ${s(config.apiKey)}` },
    );
  },
};

export const pushChannels: ChannelDef[] = [pushbullet, bark, gorush, pushy, serverchan, pushplus, wxpusher, pushdeer, homeAssistant, apprise, onesignal];
