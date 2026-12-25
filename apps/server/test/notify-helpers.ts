// Shared fixtures for the notification channel tests: a realistic config for every catalog channel
// (each secret contains "SECRET" so leaks are easy to spot), generated keys, and a local fake server.
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Config } from '../src/notify/channels/types';

export const PHONE = '+15551234567';
export const PHONE2 = '+15557654321';

let keys: { pem: string; serviceAccount: string; publicKey: crypto.KeyObject } | undefined;

/** An RSA key and a Google service-account JSON around it (generated once per test file). */
export function testKeys() {
  if (!keys) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const serviceAccount = JSON.stringify({
      type: 'service_account',
      project_id: 'opsvorn-test',
      private_key_id: 'key-SECRET-id',
      private_key: pem,
      client_email: 'opsvorn@opsvorn-test.iam.gserviceaccount.com',
      token_uri: 'https://oauth2.googleapis.com/token',
    });
    keys = { pem, serviceAccount, publicKey };
  }
  return keys;
}

/** A valid config for every channel type, pointing at the vendor's real API unless overridden. */
export function channelFixtures(): Record<string, Config> {
  const { pem, serviceAccount } = testKeys();
  const email = { from: 'alerts@example.com', to: 'oncall@example.com' };
  return {
    // chat
    teams_workflow: { webhookUrl: 'https://prod-01.westus.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=TEAMS-SIG-SECRET' },
    rocketchat: { webhookUrl: 'https://chat.example.com/hooks/ROCKET-TOKEN-SECRET', channel: '#ops' },
    zulip: { siteUrl: 'https://acme.zulipchat.com', botEmail: 'opsvorn-bot@acme.zulipchat.com', apiKey: 'ZULIP-KEY-SECRET', stream: 'ops', topic: 'alerts' },
    webex: { token: 'WEBEX-TOKEN-SECRET', roomId: 'Y2lzY29zcGFyazovL3VzL1JPT00v' },
    feishu: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/FEISHU-HOOK-SECRET', secret: 'FEISHU-SIGN-SECRET' },
    dingtalk: { webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=DING-TOKEN-SECRET', secret: 'SECDING-SIGN-SECRET', atMobiles: '13800000000' },
    wecom: { webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=WECOM-KEY-SECRET' },
    line: { token: 'LINE-TOKEN-SECRET', to: 'U4af4980629' },
    signal: { url: 'http://signal-cli.internal:8080', number: PHONE2, recipients: PHONE },
    matrix: { homeserverUrl: 'https://matrix.example.org', accessToken: 'MATRIX-TOKEN-SECRET', roomId: '!abc123:example.org' },
    threema: { gatewayId: '*OPSVORN01', secret: 'THREEMA-SECRET', recipientType: 'id', recipient: 'ECHOECHO' },
    zoho_cliq: { webhookUrl: 'https://cliq.zoho.com/api/v2/channelsbyname/ops/message?zapikey=ZOHO-KEY-SECRET' },
    pumble: { webhookUrl: 'https://api.pumble.com/workspaces/w1/incomingWebhooks/postMessage/PUMBLE-SECRET' },
    nextcloud_talk: { host: 'https://cloud.example.com', conversationToken: 'abc123xy', botSecret: 'NEXTCLOUD-BOT-SECRET-0123456789abcdef' },
    whatsapp: { token: 'WHATSAPP-TOKEN-SECRET', phoneNumberId: '1234567890', to: PHONE },
    // push
    pushbullet: { accessToken: 'o.PUSHBULLET-SECRET' },
    bark: { deviceKey: 'BARK-DEVICE-SECRET' },
    gorush: { serverUrl: 'https://gorush.example.com', deviceTokens: 'token-a\ntoken-b', platform: 'ios', topic: 'com.example.app' },
    pushy: { apiKey: 'PUSHY-KEY-SECRET', deviceTokens: 'device-a' },
    serverchan: { sendKey: 'SCT123456TSECRETKEY' },
    pushplus: { token: 'PUSHPLUS-TOKEN-SECRET' },
    wxpusher: { spt: 'SPT_WXPUSHER_SECRET' },
    pushdeer: { pushKey: 'PDU1234TPUSHDEERSECRET' },
    home_assistant: { haUrl: 'https://ha.example.com', token: 'HA-TOKEN-SECRET', service: 'mobile_app_pixel_8' },
    apprise: { serverUrl: 'https://apprise.example.com', configKey: 'opsvorn' },
    onesignal: { appId: '5eb5a37e-b458-11e3-ac11-000c2940e62c', apiKey: 'ONESIGNAL-KEY-SECRET', segments: 'Subscribed Users' },
    fcm: { serviceAccount, targets: 'topic:oncall\nfcm-device-token-0123456789abcdef' },
    // sms
    vonage: { apiKey: 'vonagekey', apiSecret: 'VONAGE-SECRET', from: 'Opsvorn', to: PHONE },
    plivo: { authId: 'MAXXXXXXXXXXXXXXXXXX', authToken: 'PLIVO-TOKEN-SECRET', from: PHONE2, to: PHONE },
    messagebird: { accessKey: 'MESSAGEBIRD-KEY-SECRET', from: 'Opsvorn', to: PHONE },
    sinch: { servicePlanId: 'plan123', apiToken: 'SINCH-TOKEN-SECRET', region: 'eu', from: PHONE2, to: PHONE },
    telnyx: { apiKey: 'KEYTELNYX-SECRET', from: PHONE2, to: PHONE },
    clicksend: { username: 'ops@example.com', apiKey: 'CLICKSEND-KEY-SECRET', to: PHONE },
    elks46: { username: 'u1234567890abcdef', password: 'ELKS-PASSWORD-SECRET', from: 'Opsvorn', to: PHONE },
    sevenio: { apiKey: 'SEVENIO-KEY-SECRET', to: PHONE },
    octopush: { apiLogin: 'ops@example.com', apiKey: 'OCTOPUSH-KEY-SECRET', to: PHONE },
    smseagle: { deviceUrl: 'https://smseagle.example.com', accessToken: 'SMSEAGLE-TOKEN-SECRET', to: PHONE },
    sms_gateway: { username: 'gwuser', password: 'GATEWAY-PASSWORD-SECRET', to: PHONE },
    // voice
    vonage_voice: { applicationId: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab', privateKey: pem, from: PHONE2, to: PHONE },
    plivo_voice: { authId: 'MAXXXXXXXXXXXXXXXXXX', authToken: 'PLIVO-TOKEN-SECRET', from: PHONE2, to: PHONE },
    telnyx_voice: { apiKey: 'KEYTELNYX-SECRET', applicationId: '1293384261075731499', from: PHONE2, to: PHONE },
    // email
    sendgrid: { apiKey: 'SG.SENDGRID-SECRET', ...email },
    mailgun: { apiKey: 'MAILGUN-KEY-SECRET', domain: 'mg.example.com', ...email },
    postmark: { serverToken: 'POSTMARK-TOKEN-SECRET', ...email },
    resend: { apiKey: 're_RESEND_SECRET', ...email },
    brevo: { apiKey: 'xkeysib-BREVO-SECRET', ...email },
    mailjet: { apiKey: 'mailjetpublic', secretKey: 'MAILJET-SECRET', ...email },
    sparkpost: { apiKey: 'SPARKPOST-KEY-SECRET', ...email },
    microsoft_graph: {
      tenantId: 'contoso.onmicrosoft.com',
      clientId: '11111111-2222-3333-4444-555555555555',
      clientSecret: 'GRAPH-CLIENT-SECRET',
      from: 'alerts@contoso.com',
      to: 'oncall@contoso.com',
    },
    aws_ses: { region: 'us-east-1', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'AWS-SES-SECRET-KEY', ...email },
    // incident
    squadcast: { webhookUrl: 'https://api.squadcast.com/v2/incidents/api/SQUADCAST-SECRET' },
    splunk_oncall: { apiKey: 'SPLUNK-KEY-SECRET', routingKey: 'checkout' },
    signl4: { teamSecret: 'SIGNL4-TEAM-SECRET' },
    grafana_oncall: { webhookUrl: 'https://oncall.example.grafana.net/integrations/v1/formatted_webhook/GRAFANA-SECRET/' },
    alerta: { serverUrl: 'https://alerta.example.com', apiKey: 'ALERTA-KEY-SECRET' },
    ilert: { integrationKey: 'il1api-ILERT-SECRET' },
    zenduty: { integrationKey: 'ZENDUTY-KEY-SECRET' },
    pagertree: { webhookUrl: 'https://api.pagertree.com/integration/int_PAGERTREE-SECRET' },
    betterstack: { apiToken: 'BETTERSTACK-TOKEN-SECRET', requesterEmail: 'opsvorn@example.com' },
    incident_io: { alertSourceConfigId: '01GW2G3V0S59R238FAHPDS1R66', token: 'INCIDENTIO-TOKEN-SECRET' },
    rootly: { apiToken: 'ROOTLY-TOKEN-SECRET' },
    firehydrant: { webhookUrl: 'https://app.firehydrant.io/integrations/alerting/webhooks/FIREHYDRANT-SECRET' },
    goalert: { serverUrl: 'https://goalert.example.com', token: 'GOALERT-TOKEN-SECRET' },
    xmatters: { triggerUrl: 'https://acme.xmatters.com/api/integration/1/functions/abc/triggers?apiKey=XMATTERS-SECRET' },
    // ticketing
    github_issues: { token: 'ghp_GITHUB-TOKEN-SECRET', repository: 'acme/ops' },
    gitlab_issues: { token: 'glpat-GITLAB-TOKEN-SECRET', project: 'acme/ops' },
    linear: { apiKey: 'lin_api_LINEAR-SECRET', teamId: 'team-1' },
    azure_devops: { organization: 'acme', project: 'Ops', pat: 'AZDO-PAT-SECRET' },
    zendesk: { subdomain: 'acme', email: 'ops@example.com', apiToken: 'ZENDESK-TOKEN-SECRET' },
    freshdesk: { domain: 'acme', apiKey: 'FRESHDESK-KEY-SECRET', requesterEmail: 'ops@example.com' },
    clickup: { token: 'pk_CLICKUP-TOKEN-SECRET', listId: '900100' },
    youtrack: { serverUrl: 'https://acme.youtrack.cloud', token: 'perm:YOUTRACK-TOKEN-SECRET', projectId: '0-0' },
    // automation and cloud
    zapier: { webhookUrl: 'https://hooks.zapier.com/hooks/catch/123/ZAPIER-SECRET/' },
    make: { webhookUrl: 'https://hook.eu1.make.com/MAKE-SECRET' },
    n8n: { webhookUrl: 'https://n8n.example.com/webhook/N8N-SECRET', headerName: 'X-N8N-Auth', headerValue: 'N8N-HEADER-SECRET' },
    ifttt: { eventName: 'opsvorn_alert', key: 'IFTTT-KEY-SECRET' },
    power_automate: { webhookUrl: 'https://prod-00.westus.logic.azure.com/workflows/x/triggers/manual/paths/invoke?sig=POWER-SECRET' },
    logic_apps: { webhookUrl: 'https://prod-11.westeurope.logic.azure.com/workflows/y/triggers/manual/paths/invoke?sig=LOGIC-SECRET' },
    aws_sns: { target: 'arn:aws:sns:us-east-1:123456789012:opsvorn-alerts', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'AWS-SNS-SECRET-KEY' },
    google_sheets: { serviceAccount, spreadsheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms' },
    // other
    http: { url: 'https://hooks.example.com/opsvorn', payload: '{"title": "{{title}}", "state": "{{state}}"}', signingSecret: 'HTTP-SIGNING-SECRET' },
    mqtt: { brokerUrl: 'mqtt://broker.example.com:1883', topic: 'opsvorn/alerts', username: 'opsvorn', password: 'MQTT-PASSWORD-SECRET' },
    syslog: { host: 'syslog.example.com' },
  };
}

export interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

export type FakeHandler = (req: Recorded) => { status?: number; json?: unknown; text?: string; headers?: Record<string, string> } | undefined;

/** A local HTTP server on 127.0.0.1:0 that records requests and answers through `handler`. */
export async function fakeServer(handler: FakeHandler = () => ({ json: { ok: true } })) {
  const requests: Recorded[] = [];
  let current = handler;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json: unknown;
      try {
        json = body ? JSON.parse(body) : undefined;
      } catch {
        json = undefined;
      }
      const rec: Recorded = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body, json };
      requests.push(rec);
      const out = current(rec) ?? { json: { ok: true } };
      const payload = out.text ?? (out.json === undefined ? '' : JSON.stringify(out.json));
      res.writeHead(out.status ?? 200, { 'content-type': out.text !== undefined ? 'text/plain' : 'application/json', ...out.headers });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    handle(h: FakeHandler) {
      current = h;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
