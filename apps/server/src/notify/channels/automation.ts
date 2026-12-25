import type { OutMessage } from '../messages';
import type { BuildEnv, ChannelDef } from './types';
import { actionOf, apiBase, dedupOf, enc, jsonPost, opt, req, s, secretUrl } from './util';

/** The flat JSON automation tools receive: one level deep so every value maps to a step input. */
export function flatPayload(msg: OutMessage, env: BuildEnv) {
  return {
    source: 'opsvorn',
    event: msg.kind,
    state: msg.state,
    action: actionOf(msg),
    severity: msg.severity,
    title: msg.title,
    text: msg.text,
    short_text: msg.shortText,
    url: msg.url,
    ack_url: msg.ackUrl ?? null,
    resolve_url: msg.resolveUrl ?? null,
    alert_id: msg.alertId ?? null,
    monitor_id: msg.monitorId ?? null,
    dedup_key: dedupOf(msg) ?? null,
    fields: Object.fromEntries(msg.fields.map((f) => [f.name, f.value])),
    sent_at: env.now.toISOString(),
  };
}

function hookChannel(type: string, label: string, description: string, docsUrl: string, placeholder: string, keywords: string[] = []): ChannelDef {
  return {
    type,
    label,
    category: 'automation',
    description,
    docsUrl,
    preview: 'webhook',
    noApiUrl: true,
    templates: true,
    keywords,
    fields: [secretUrl('webhookUrl', 'Webhook URL', placeholder)],
    build: (config, msg, env) => jsonPost(s(config.webhookUrl), flatPayload(msg, env)),
  };
}

const n8n: ChannelDef = {
  ...hookChannel('n8n', 'n8n', 'Start an n8n workflow from its Webhook node', 'https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/', 'https://n8n.example.com/webhook/…'),
  fields: [
    secretUrl('webhookUrl', 'Webhook URL', 'https://n8n.example.com/webhook/…'),
    opt('headerName', 'Auth header name', 'text', { placeholder: 'X-N8N-Auth', help: 'For webhooks protected by header auth' }),
    opt('headerValue', 'Auth header value', 'password'),
  ],
  build(config, msg, env) {
    const name = s(config.headerName).trim();
    return jsonPost(s(config.webhookUrl), flatPayload(msg, env), name ? { [name.toLowerCase()]: s(config.headerValue) } : {});
  },
};

const ifttt: ChannelDef = {
  type: 'ifttt',
  label: 'IFTTT',
  category: 'automation',
  description: 'Fire an IFTTT Webhooks event (value1 title, value2 summary, value3 link)',
  docsUrl: 'https://ifttt.com/maker_webhooks',
  preview: 'webhook',
  templates: true,
  fields: [req('eventName', 'Event name', 'text', { placeholder: 'opsvorn_alert' }), req('key', 'Webhooks key', 'password')],
  validate: (c) => (/^[\w-]+$/.test(s(c.eventName).trim()) ? null : 'Event name may only use letters, digits, - and _'),
  build(config, msg) {
    return jsonPost(`${apiBase(config, 'https://maker.ifttt.com')}/trigger/${enc(s(config.eventName).trim())}/with/key/${enc(s(config.key).trim())}`, {
      value1: msg.title,
      value2: msg.shortText,
      value3: msg.url,
    });
  },
};

export const automationChannels: ChannelDef[] = [
  { ...hookChannel('zapier', 'Zapier', 'Start a Zap with a “Catch Hook” trigger', 'https://help.zapier.com/hc/en-us/articles/8496288690317', 'https://hooks.zapier.com/hooks/catch/…'), popular: true },
  hookChannel('make', 'Make', 'Run a Make scenario from a custom webhook', 'https://www.make.com/en/help/tools/webhooks', 'https://hook.eu1.make.com/…', ['integromat']),
  n8n,
  ifttt,
  hookChannel(
    'power_automate',
    'Power Automate',
    'Run a Power Automate flow (“When an HTTP request is received”)',
    'https://learn.microsoft.com/en-us/power-automate/triggers-introduction',
    'https://prod-00.westus.logic.azure.com/workflows/…',
    ['microsoft', 'flow'],
  ),
  hookChannel('logic_apps', 'Azure Logic Apps', 'Run an Azure Logic App from its HTTP request trigger', 'https://learn.microsoft.com/en-us/azure/connectors/connectors-native-reqres', 'https://prod-00.eastus.logic.azure.com/workflows/…', [
    'azure',
    'microsoft',
  ]),
];
