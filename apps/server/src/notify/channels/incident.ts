import type { OutMessage } from '../messages';
import { execute } from './http';
import type { ChannelDef, Config, RequestSpec } from './types';
import { actionOf, apiBase, bearer, bool, clip, dedupOrTitle, enc, formPost, jsonPost, links, markdown, opt, plain, req, s, secretUrl, sel, sevMap, sha1, trimSlash } from './util';

// Incident tools share the trigger / acknowledge / resolve lifecycle. The dedup key (the alert's
// dedup key, or monitor:<id>) ties the three together so the tool updates one incident.

const linkList = (msg: OutMessage) => links(msg).map((l) => ({ href: l.url, text: l.label }));
const tags = (msg: OutMessage): Record<string, string> => Object.fromEntries(msg.fields.map((f) => [f.name, f.value]));

const squadcast: ChannelDef = {
  type: 'squadcast',
  label: 'Squadcast',
  category: 'incident',
  description: 'Trigger and resolve Squadcast incidents (Incident Webhook alert source)',
  docsUrl: 'https://support.squadcast.com/integrations/incident-webhook-incident-webhook-api',
  preview: 'incident',
  noApiUrl: true,
  pagingOnly: true,
  templates: true,
  fields: [secretUrl('webhookUrl', 'Webhook URL', 'https://api.squadcast.com/v2/incidents/api/…')],
  build(config, msg) {
    const action = actionOf(msg);
    if (action === 'ack') return [];
    return jsonPost(s(config.webhookUrl), {
      message: clip(msg.title, 250),
      description: markdown(msg, { title: false }),
      tags: { severity: msg.severity, source: 'opsvorn', ...tags(msg) },
      status: action === 'resolve' ? 'resolve' : 'trigger',
      event_id: dedupOrTitle(msg),
    });
  },
};

const splunkOncall: ChannelDef = {
  type: 'splunk_oncall',
  label: 'Splunk On-Call (VictorOps)',
  category: 'incident',
  description: 'Open, acknowledge and recover Splunk On-Call incidents through the REST endpoint',
  docsUrl: 'https://help.victorops.com/knowledge-base/rest-endpoint-integration-guide/',
  preview: 'incident',
  pagingOnly: true,
  templates: true,
  keywords: ['victorops', 'splunk'],
  fields: [req('apiKey', 'REST endpoint API key', 'password'), req('routingKey', 'Routing key', 'text', { placeholder: 'ops' })],
  build(config, msg) {
    const action = actionOf(msg);
    const type =
      action === 'resolve' ? 'RECOVERY' : action === 'ack' ? 'ACKNOWLEDGEMENT' : msg.state === 'test' ? 'INFO' : sevMap({ critical: 'CRITICAL', high: 'CRITICAL', warning: 'WARNING', info: 'INFO' })(msg);
    return jsonPost(`${apiBase(config, 'https://alert.victorops.com')}/integrations/generic/20131114/alert/${enc(s(config.apiKey).trim())}/${enc(s(config.routingKey).trim())}`, {
      message_type: type,
      entity_id: dedupOrTitle(msg),
      entity_display_name: clip(msg.title, 200),
      state_message: plain(msg),
      monitoring_tool: 'Opsvorn',
      alert_url: msg.url,
      ...(action === 'ack' ? { ack_author: 'Opsvorn' } : {}),
    });
  },
};

const signl4: ChannelDef = {
  type: 'signl4',
  label: 'SIGNL4',
  category: 'incident',
  description: 'Alert a SIGNL4 team; resolves close the signal',
  docsUrl: 'https://docs.signl4.com/integrations/webhook/webhook.html',
  preview: 'incident',
  pagingOnly: true,
  templates: true,
  fields: [req('teamSecret', 'Team secret', 'password'), opt('service', 'Service / category', 'text', { help: 'Routes the alert to a SIGNL4 category' })],
  build(config, msg) {
    const action = actionOf(msg);
    return jsonPost(`${apiBase(config, 'https://connect.signl4.com')}/webhook/${enc(s(config.teamSecret).trim())}`, {
      Title: msg.title,
      Message: plain(msg),
      Link: msg.url,
      Severity: msg.severity,
      'X-S4-Service': s(config.service).trim() || undefined,
      'X-S4-ExternalID': dedupOrTitle(msg),
      'X-S4-Status': action === 'resolve' ? 'resolved' : action === 'ack' ? 'acknowledged' : 'new',
      'X-S4-SourceSystem': 'Opsvorn',
      'X-S4-AlertingScenario': 'single_ack',
    });
  },
};

const grafanaOncall: ChannelDef = {
  type: 'grafana_oncall',
  label: 'Grafana OnCall / IRM',
  category: 'incident',
  description: 'Send alert groups to Grafana OnCall (formatted webhook integration)',
  docsUrl: 'https://grafana.com/docs/oncall/latest/configure/integrations/references/formatted-webhook/',
  preview: 'incident',
  noApiUrl: true,
  pagingOnly: true,
  templates: true,
  keywords: ['grafana irm'],
  fields: [secretUrl('webhookUrl', 'Integration URL', 'https://oncall-prod-….grafana.net/integrations/v1/formatted_webhook/…/')],
  build(config, msg) {
    const action = actionOf(msg);
    if (action === 'ack') return [];
    return jsonPost(s(config.webhookUrl), {
      alert_uid: dedupOrTitle(msg),
      title: msg.title,
      state: action === 'resolve' ? 'ok' : 'alerting',
      link_to_upstream_details: msg.url,
      message: plain(msg),
    });
  },
};

const ALERTA_SEVERITY = sevMap({ critical: 'critical', high: 'major', warning: 'warning', info: 'informational' });
const alerta: ChannelDef = {
  type: 'alerta',
  label: 'Alerta',
  category: 'incident',
  description: 'Raise, acknowledge and clear alerts in an Alerta server',
  docsUrl: 'https://docs.alerta.io/api/reference.html#create-an-alert',
  preview: 'incident',
  noApiUrl: true,
  templates: true,
  fields: [
    req('serverUrl', 'Alerta API URL', 'url', { placeholder: 'https://alerta.example.com/api' }),
    req('apiKey', 'API key', 'password'),
    opt('environment', 'Environment', 'text', { placeholder: 'Production' }),
    opt('resource', 'Resource', 'text', { help: 'Defaults to the monitor or service name' }),
  ],
  build(config, msg) {
    const action = actionOf(msg);
    const monitor = (msg.data as { monitor?: { name?: string } } | undefined)?.monitor?.name;
    const service = msg.fields.find((f) => f.name === 'Service')?.value;
    return jsonPost(
      `${trimSlash(s(config.serverUrl))}/alert`,
      {
        environment: s(config.environment).trim() || 'Production',
        resource: s(config.resource).trim() || monitor || service || 'opsvorn',
        event: dedupOrTitle(msg),
        severity: action === 'resolve' ? 'normal' : ALERTA_SEVERITY(msg),
        ...(action === 'ack' ? { status: 'ack' } : {}),
        service: [service || 'Opsvorn'],
        group: 'Opsvorn',
        text: msg.title,
        value: msg.state,
        origin: 'opsvorn',
        type: 'opsvornAlert',
        attributes: { url: msg.url, ...(msg.alertId ? { alertId: msg.alertId } : {}) },
        rawData: plain(msg),
      },
      { authorization: `Key ${s(config.apiKey)}` },
    );
  },
};

const ilert: ChannelDef = {
  type: 'ilert',
  label: 'ilert',
  category: 'incident',
  description: 'Create, accept and resolve ilert alerts (API alert source)',
  docsUrl: 'https://docs.ilert.com/rest-api/api-reference/events',
  preview: 'incident',
  pagingOnly: true,
  templates: true,
  fields: [req('integrationKey', 'Alert source integration key', 'password')],
  build(config, msg) {
    const action = actionOf(msg);
    return jsonPost(`${apiBase(config, 'https://api.ilert.com')}/api/events`, {
      apiKey: s(config.integrationKey).trim(),
      eventType: action === 'resolve' ? 'RESOLVE' : action === 'ack' ? 'ACCEPT' : 'ALERT',
      summary: clip(msg.title, 255),
      details: plain(msg),
      alertKey: dedupOrTitle(msg),
      priority: msg.severity === 'critical' || msg.severity === 'high' ? 'HIGH' : 'LOW',
      links: linkList(msg),
      customDetails: tags(msg),
    });
  },
};

const zenduty: ChannelDef = {
  type: 'zenduty',
  label: 'Zenduty',
  category: 'incident',
  description: 'Create, acknowledge and resolve Zenduty incidents (API integration)',
  docsUrl: 'https://docs.zenduty.com/docs/api',
  preview: 'incident',
  pagingOnly: true,
  templates: true,
  fields: [req('integrationKey', 'Integration key', 'password')],
  build(config, msg) {
    const action = actionOf(msg);
    const type =
      action === 'resolve' ? 'resolved' : action === 'ack' ? 'acknowledged' : msg.state === 'test' ? 'info' : sevMap({ critical: 'critical', high: 'error', warning: 'warning', info: 'info' })(msg);
    return jsonPost(`${apiBase(config, 'https://www.zenduty.com')}/api/events/${enc(s(config.integrationKey).trim())}/`, {
      alert_type: type,
      message: clip(msg.title, 255),
      summary: plain(msg),
      entity_id: dedupOrTitle(msg),
      urls: links(msg).map((l) => ({ link_url: l.url, link_text: l.label })),
      payload: tags(msg),
    });
  },
};

const pagertree: ChannelDef = {
  type: 'pagertree',
  label: 'PagerTree',
  category: 'incident',
  description: 'Create, acknowledge and resolve PagerTree alerts',
  docsUrl: 'https://pagertree.com/docs/integration-guides/webhook',
  preview: 'incident',
  noApiUrl: true,
  pagingOnly: true,
  templates: true,
  fields: [secretUrl('webhookUrl', 'Integration URL', 'https://api.pagertree.com/integration/int_…'), sel('urgency', 'Urgency', ['auto', 'silent', 'low', 'medium', 'high', 'critical'])],
  build(config, msg) {
    const action = actionOf(msg);
    const chosen = s(config.urgency) || 'auto';
    return jsonPost(s(config.webhookUrl), {
      event_type: action === 'resolve' ? 'resolve' : action === 'ack' ? 'acknowledge' : 'create',
      id: dedupOrTitle(msg),
      title: msg.title,
      urgency: chosen === 'auto' ? sevMap({ critical: 'critical', high: 'high', warning: 'medium', info: 'low' })(msg) : chosen,
      description: markdown(msg, { title: false }),
      tags: ['opsvorn', msg.severity],
      meta: { url: msg.url, ...tags(msg) },
    });
  },
};

// Better Stack incidents are addressed by id, so the id of each open incident is remembered.
const betterstackIncidents = new Map<string, string>();
const BS_ID_PLACEHOLDER = '<incident id>';
const bsKey = (config: Config, msg: OutMessage) => `${sha1(s(config.apiToken))}|${dedupOrTitle(msg)}`;

function betterstackRequest(config: Config, msg: OutMessage, id: string): RequestSpec {
  const base = `${apiBase(config, 'https://uptime.betterstack.com')}/api/v2/incidents`;
  const auth = { authorization: bearer(s(config.apiToken)) };
  const action = actionOf(msg);
  if (action === 'ack') return jsonPost(`${base}/${id}/acknowledge`, { acknowledged_by: 'Opsvorn' }, auth);
  if (action === 'resolve') return jsonPost(`${base}/${id}/resolve`, { resolved_by: 'Opsvorn' }, auth);
  const page = msg.state !== 'test';
  return jsonPost(
    base,
    {
      requester_email: s(config.requesterEmail).trim(),
      name: clip(msg.title, 255),
      summary: clip(msg.shortText, 255),
      description: plain(msg),
      call: page && bool(config.call),
      sms: page && bool(config.sms),
      email: true,
      push: true,
      critical_alert: page && msg.severity === 'critical',
    },
    auth,
  );
}

const betterstack: ChannelDef = {
  type: 'betterstack',
  label: 'Better Stack',
  category: 'incident',
  description: 'Open Better Stack Uptime incidents; acknowledgements and recoveries follow',
  docsUrl: 'https://betterstack.com/docs/uptime/api/create-a-new-incident/',
  preview: 'incident',
  pagingOnly: true,
  templates: true,
  keywords: ['betteruptime', 'better uptime'],
  fields: [
    req('apiToken', 'Uptime API token', 'password'),
    req('requesterEmail', 'Requester email', 'text', { placeholder: 'opsvorn@example.com' }),
    opt('call', 'Call on-call', 'boolean'),
    opt('sms', 'Text on-call', 'boolean'),
  ],
  build(config, msg) {
    return betterstackRequest(config, msg, BS_ID_PLACEHOLDER);
  },
  async send(config, msg) {
    const key = bsKey(config, msg);
    const action = actionOf(msg);
    if (action === 'trigger') {
      if (betterstackIncidents.has(key) && msg.state === 'reminder') return;
      const res = await execute(betterstackRequest(config, msg, ''), { secrets: [s(config.apiToken)] });
      const id = s((res.json as { data?: { id?: unknown } } | undefined)?.data?.id);
      if (id && msg.state !== 'test') {
        betterstackIncidents.set(key, id);
        if (betterstackIncidents.size > 2000) betterstackIncidents.delete(betterstackIncidents.keys().next().value!);
      }
      return;
    }
    const id = betterstackIncidents.get(key);
    if (!id) return;
    await execute(betterstackRequest(config, msg, enc(id)), { secrets: [s(config.apiToken)] });
    if (action === 'resolve') betterstackIncidents.delete(key);
  },
};

const incidentIo: ChannelDef = {
  type: 'incident_io',
  label: 'incident.io',
  category: 'incident',
  description: 'Send alert events to an incident.io HTTP alert source',
  docsUrl: 'https://api-docs.incident.io/tag/Alert-Events-V2',
  preview: 'incident',
  pagingOnly: true,
  templates: true,
  fields: [req('alertSourceConfigId', 'Alert source config ID'), req('token', 'Alert source token', 'password')],
  build(config, msg) {
    const action = actionOf(msg);
    if (action === 'ack') return [];
    return jsonPost(
      `${apiBase(config, 'https://api.incident.io')}/v2/alert_events/http/${enc(s(config.alertSourceConfigId).trim())}`,
      {
        title: msg.title,
        description: markdown(msg, { title: false }),
        deduplication_key: dedupOrTitle(msg),
        status: action === 'resolve' ? 'resolved' : 'firing',
        source_url: msg.url,
        metadata: { severity: msg.severity, state: msg.state, ...tags(msg), ...(msg.alertId ? { opsvorn_alert_id: msg.alertId } : {}) },
      },
      { authorization: bearer(s(config.token)) },
    );
  },
};

const rootly: ChannelDef = {
  type: 'rootly',
  label: 'Rootly',
  category: 'incident',
  description: 'Create and resolve Rootly alerts',
  docsUrl: 'https://docs.rootly.com/api-reference/alerts/creates-an-alert',
  preview: 'incident',
  pagingOnly: true,
  templates: true,
  fields: [req('apiToken', 'API token', 'password'), opt('notificationTargetId', 'Notify (escalation policy ID)', 'text', { help: 'Pages this escalation policy' })],
  build(config, msg) {
    const action = actionOf(msg);
    if (action === 'ack') return [];
    const target = s(config.notificationTargetId).trim();
    return {
      ...jsonPost(
        `${apiBase(config, 'https://api.rootly.com')}/v1/alerts`,
        {
          data: {
            type: 'alerts',
            attributes: {
              source: 'generic_webhook',
              summary: msg.title,
              description: markdown(msg, { title: false }),
              status: action === 'resolve' ? 'resolved' : 'triggered',
              external_id: dedupOrTitle(msg),
              external_url: msg.url,
              labels: Object.entries({ severity: msg.severity, ...tags(msg) }).map(([key, value]) => ({ key, value })),
              ...(target && action === 'trigger' ? { notification_target_type: 'EscalationPolicy', notification_target_id: target } : {}),
            },
          },
        },
        { authorization: bearer(s(config.apiToken)) },
      ),
      headers: { 'content-type': 'application/vnd.api+json', authorization: bearer(s(config.apiToken)) },
    };
  },
};

const firehydrant: ChannelDef = {
  type: 'firehydrant',
  label: 'FireHydrant Signals',
  category: 'incident',
  description: 'Open and close FireHydrant Signals through a generic webhook event source',
  docsUrl: 'https://docs.firehydrant.com/docs/signals-event-sources',
  preview: 'incident',
  noApiUrl: true,
  pagingOnly: true,
  templates: true,
  fields: [secretUrl('webhookUrl', 'Event source URL', 'https://signals.firehydrant.com/v1/process/…')],
  build(config, msg) {
    const action = actionOf(msg);
    if (action === 'ack') return [];
    return jsonPost(s(config.webhookUrl), {
      summary: msg.title,
      body: markdown(msg, { title: false }),
      status: action === 'resolve' ? 'CLOSED' : 'OPEN',
      level: sevMap({ critical: 'ERROR', high: 'ERROR', warning: 'WARN', info: 'INFO' })(msg),
      idempotency_key: dedupOrTitle(msg),
      links: linkList(msg),
      tags: ['opsvorn', `severity:${msg.severity}`],
    });
  },
};

const goalert: ChannelDef = {
  type: 'goalert',
  label: 'GoAlert',
  category: 'incident',
  description: 'Create and close GoAlert alerts through a generic API integration key',
  docsUrl: 'https://goalert.me/docs',
  preview: 'incident',
  noApiUrl: true,
  pagingOnly: true,
  templates: true,
  fields: [req('serverUrl', 'GoAlert URL', 'url', { placeholder: 'https://goalert.example.com' }), req('token', 'Integration key token', 'password')],
  build(config, msg) {
    const action = actionOf(msg);
    if (action === 'ack') return [];
    return formPost(`${trimSlash(s(config.serverUrl))}/api/v2/generic/incoming?token=${enc(s(config.token).trim())}`, {
      summary: clip(msg.title, 255),
      details: plain(msg),
      dedup: dedupOrTitle(msg),
      ...(action === 'resolve' ? { action: 'close' } : {}),
    });
  },
};

const xmatters: ChannelDef = {
  type: 'xmatters',
  label: 'xMatters',
  category: 'incident',
  description: 'Trigger an xMatters workflow through an HTTP trigger (inbound integration URL)',
  docsUrl: 'https://help.xmatters.com/ondemand/xmodwelcome/flowdesigner/http-trigger.htm',
  preview: 'incident',
  noApiUrl: true,
  pagingOnly: true,
  templates: true,
  keywords: ['everbridge'],
  fields: [secretUrl('triggerUrl', 'HTTP trigger URL', 'https://company.xmatters.com/api/integration/1/functions/…/triggers?apiKey=…'), opt('recipients', 'Recipients', 'text', { help: 'Groups or users, comma separated; defaults to the workflow’s' })],
  build(config, msg) {
    const action = actionOf(msg);
    const recipients = s(config.recipients)
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    return jsonPost(s(config.triggerUrl), {
      priority: sevMap({ critical: 'HIGH', high: 'HIGH', warning: 'MEDIUM', info: 'LOW' })(msg),
      ...(recipients.length ? { recipients: recipients.map((targetName) => ({ targetName })) } : {}),
      properties: {
        Summary: msg.title,
        Description: plain(msg),
        Status: action === 'resolve' ? 'Resolved' : action === 'ack' ? 'Acknowledged' : 'Triggered',
        Severity: msg.severity,
        Link: msg.url,
        DedupKey: dedupOrTitle(msg),
      },
    });
  },
};

export const incidentChannels: ChannelDef[] = [squadcast, splunkOncall, signl4, grafanaOncall, alerta, ilert, zenduty, pagertree, betterstack, incidentIo, rootly, firehydrant, goalert, xmatters];
