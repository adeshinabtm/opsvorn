# Notification channels

Opsvorn delivers pages, alert updates and notices to 99 kinds of destination in nine categories:
chat, incident management, push, SMS, voice, email, ticketing, automation, and webhooks and
other transports. Every channel type shows a live preview of exactly what it sends, with secrets
masked. You can test a channel in one click before you save it. Most types take your own title
and body templates, and every channel tracks its delivery health, so a broken channel can't
silently swallow pages.

| Where | What |
| --- | --- |
| `apps/server/src/notify/providers.ts` | The provider registry and the 16 built-in providers. Catalog channels merge in from `extraProviders`; built-ins win a type clash |
| `apps/server/src/notify/channels/index.ts` | `channelDefs` and `extraProviders`: every catalog channel, registered by type |
| `apps/server/src/notify/channels/types.ts`, `define.ts` | The `ChannelDef` contract, and `defineChannel`, which turns a definition into a provider (validation, sending, masking, previews) |
| `apps/server/src/notify/channels/{chat,push,sms,voice,email,incident,ticketing,automation}.ts` | Channel definitions by category |
| `apps/server/src/notify/channels/cloud.ts`, `custom.ts`, `transport.ts` | Amazon (SigV4) and Google (service account) channels, the custom HTTP request channel, and MQTT and syslog |
| `apps/server/src/notify/channels/http.ts`, `util.ts` | Sending requests with timeouts, response checks and redacted errors, plus shared message, auth and JWT builders |
| `apps/server/src/notify/channels/templates.ts` | The template language |
| `apps/server/src/notify/channels/catalog.ts`, `preview.ts`, `samples.ts` | The catalog, live previews and sample messages |
| `apps/server/src/notify/channels/health.ts` | Delivery records, channel health, failing-channel notices, the escalation sync and retention |
| `apps/server/src/notify/channels/routes.ts` | The `/api/v1/notify/*` API, registered from `api/channels.ts` |
| `apps/web/src/pages/channels/` | The UI: channels with health, the catalog picker, the editor with live preview and test, the delivery log and health settings |
| `apps/server/scripts/demo-notify.ts`, `dev-notify.ts` | Demo data and the dev server |
| `apps/server/test/notify-*.test.ts` | Provider, template and API tests |

```mermaid
flowchart LR
  EP[Escalation policies] -- pages --> S[provider.send]
  NO[Notices] --> NC[notifyChannels]
  NC -- skips alerts-only channels --> S
  T[Test button] --> S
  S --> TP[Templates]
  TP --> B["def.build()"]
  B --> X[HTTP, MQTT or syslog]
  B -- secrets masked --> PV[Live preview]
  X --> D[(notify_deliveries)]
  EP -- notifications table --> SY[Escalation sync] --> D
  D --> H[Health and delivery log]
  H -- failures in a row --> FN[Failing-channel notice]
```

## How messages reach a channel

Channels receive three kinds of message:

- **Alerts (pages).** Escalation policies send triggers, acknowledgements, reminders and
  resolutions to channels and to people's contact methods.
- **Notices.** These are news that nobody has to act on, such as a certificate change, a cost
  anomaly or a failing channel. They go to the channels that a feature's settings name.
  Channels marked **alerts only** (most incident tools, and every voice channel) never receive
  notices. The preview says so when you pick the notice sample.
- **Tests**, sent from the editor or the API.

Each message is an `OutMessage`. It has a kind, state and severity, a title, text and short text,
links (including one-click acknowledge and resolve links), fields, a dedup key, and the raw
objects behind it. A channel's `build()` turns the message into the exact requests to send. The
same function drives both the real send and the preview, so the preview can't drift from what is
delivered.

What each type of channel does with the message lifecycle:

- **Incident tools** use the dedup key to trigger, acknowledge and resolve a single incident.
- **Ticketing tools** keep one ticket per alert. A trigger opens a ticket, or reopens a closed one.
  Updates add comments, and a resolve comments and closes the ticket. Each ticket carries a marker
  (`vigil-<hash of the dedup key>`), so Opsvorn finds the ticket again after a restart.
- **Voice channels** call for new problems and tests only. Acknowledgements, recoveries and
  notices never ring a phone.
- **Chat, push, SMS and email channels** send every message. Their wording and color depend on the
  message state.

Most API channels have an optional **API URL** field. Use it for regional endpoints, self-hosted
servers and proxies. The tests also use it to point channels at local fakes.

## Channels

How to read the tables:

- 🔒 marks a secret. The API never returns secrets: they come back masked as `••••••••`. They are
  also masked in previews and redacted from error messages.
- **built in** marks the original providers. They render messages themselves, so their preview
  shows the message rather than the raw request, and they don't take templates.
- **alerts only** channels never receive notices.
- **templates** channels take the optional title and body templates.
- **contact method** types can also be added by users as personal contact methods.
- **API URL override** is described above.

### Chat (21)

| Channel | Type | Required fields | Optional fields | Notes |
| --- | --- | --- | --- | --- |
| [DingTalk](https://open.dingtalk.com/document/orgapp/custom-robots-send-group-messages) | `dingtalk` | Webhook URL 🔒 | Signing secret 🔒, Mention phone numbers, Mention everyone on triggers | templates |
| [Discord](https://discord.com/developers/docs/resources/webhook) | `discord` | Webhook URL | — | built in, contact method |
| [Google Chat](https://developers.google.com/workspace/chat/quickstart/webhooks) | `google_chat` | Space webhook URL | — | built in |
| [Lark / Feishu](https://open.larksuite.com/document/client-docs/bot-v3/add-custom-bot) | `feishu` | Webhook URL 🔒 | Signing secret 🔒 | templates |
| [LINE](https://developers.line.biz/en/reference/messaging-api/#send-push-message) | `line` | Channel access token 🔒, User, group or room ID | — | templates, contact method, API URL override |
| [Matrix](https://spec.matrix.org/latest/client-server-api/#put_matrixclientv3roomsroomidsendeventtypetxnid) | `matrix` | Homeserver URL, Access token 🔒, Room ID | Message type | templates, contact method |
| [Mattermost](https://developers.mattermost.com/integrate/webhooks/incoming/) | `mattermost` | Incoming webhook URL | — | built in |
| [Microsoft Teams](https://support.microsoft.com/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498) | `teams` | Workflow webhook URL | — | built in |
| [Microsoft Teams (templated card)](https://support.microsoft.com/en-us/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498) | `teams_workflow` | Workflow webhook URL 🔒 | — | templates |
| [Nextcloud Talk](https://nextcloud-talk.readthedocs.io/en/latest/bots/) | `nextcloud_talk` | Nextcloud URL, Conversation token, Bot secret 🔒 | — | templates |
| [Pumble](https://pumble.com/help/integrations/add-pumble-apps/incoming-webhooks-for-pumble/) | `pumble` | Webhook URL 🔒 | — | templates |
| [Rocket.Chat](https://docs.rocket.chat/docs/integrations) | `rocketchat` | Webhook URL 🔒 | Channel override | templates |
| [Signal](https://bbernhard.github.io/signal-cli-rest-api/) | `signal` | signal-cli REST API URL, Sender number, Recipients | — | templates, contact method |
| [Slack](https://api.slack.com/messaging/webhooks) | `slack` | Incoming webhook URL | — | built in, contact method |
| [Telegram](https://core.telegram.org/bots/api#sendmessage) | `telegram` | Bot token 🔒, Chat ID | — | built in, contact method |
| [Threema](https://gateway.threema.ch/en/developer/api) | `threema` | Gateway ID, Gateway secret 🔒, Recipient | Recipient type | templates, API URL override |
| [Webex](https://developer.webex.com/docs/api/v1/messages/create-a-message) | `webex` | Bot access token 🔒 | Space (room) ID, Person email | templates, API URL override |
| [WeCom](https://developer.work.weixin.qq.com/document/path/91770) | `wecom` | Webhook URL 🔒 | — | templates |
| [WhatsApp](https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages) | `whatsapp` | Access token 🔒, Phone number ID, Recipient phone | Message template, Template language | templates, API URL override |
| [Zoho Cliq](https://www.zoho.com/cliq/help/restapi/v2/#Post_Message_Channel) | `zoho_cliq` | Channel webhook URL 🔒 | — | templates |
| [Zulip](https://zulip.com/api/send-message) | `zulip` | Zulip URL, Bot email, Bot API key 🔒, Stream | Topic | templates |

### Incident management (16)

| Channel | Type | Required fields | Optional fields | Notes |
| --- | --- | --- | --- | --- |
| [Alerta](https://docs.alerta.io/api/reference.html#create-an-alert) | `alerta` | Alerta API URL, API key 🔒 | Environment, Resource | templates |
| [Better Stack](https://betterstack.com/docs/uptime/api/create-a-new-incident/) | `betterstack` | Uptime API token 🔒, Requester email | Call on-call, Text on-call | alerts only, templates, API URL override |
| [FireHydrant Signals](https://docs.firehydrant.com/docs/signals-event-sources) | `firehydrant` | Event source URL 🔒 | — | alerts only, templates |
| [GoAlert](https://goalert.me/docs) | `goalert` | GoAlert URL, Integration key token 🔒 | — | alerts only, templates |
| [Grafana OnCall / IRM](https://grafana.com/docs/oncall/latest/configure/integrations/references/formatted-webhook/) | `grafana_oncall` | Integration URL 🔒 | — | alerts only, templates |
| [ilert](https://docs.ilert.com/rest-api/api-reference/events) | `ilert` | Alert source integration key 🔒 | — | alerts only, templates, API URL override |
| [incident.io](https://api-docs.incident.io/tag/Alert-Events-V2) | `incident_io` | Alert source config ID, Alert source token 🔒 | — | alerts only, templates, API URL override |
| [Opsgenie](https://docs.opsgenie.com/docs/alert-api) | `opsgenie` | API key 🔒 | Region | built in, alerts only |
| [PagerDuty (Events v2)](https://developer.pagerduty.com/docs/events-api-v2/overview/) | `pagerduty` | Integration / routing key 🔒 | — | built in, alerts only |
| [PagerTree](https://pagertree.com/docs/integration-guides/webhook) | `pagertree` | Integration URL 🔒 | Urgency | alerts only, templates |
| [Rootly](https://docs.rootly.com/api-reference/alerts/creates-an-alert) | `rootly` | API token 🔒 | Notify (escalation policy ID) | alerts only, templates, API URL override |
| [SIGNL4](https://docs.signl4.com/integrations/webhook/webhook.html) | `signl4` | Team secret 🔒 | Service / category | alerts only, templates, API URL override |
| [Splunk On-Call (VictorOps)](https://help.victorops.com/knowledge-base/rest-endpoint-integration-guide/) | `splunk_oncall` | REST endpoint API key 🔒, Routing key | — | alerts only, templates, API URL override |
| [Squadcast](https://support.squadcast.com/integrations/incident-webhook-incident-webhook-api) | `squadcast` | Webhook URL 🔒 | — | alerts only, templates |
| [xMatters](https://help.xmatters.com/ondemand/xmodwelcome/flowdesigner/http-trigger.htm) | `xmatters` | HTTP trigger URL 🔒 | Recipients | alerts only, templates |
| [Zenduty](https://docs.zenduty.com/docs/api) | `zenduty` | Integration key 🔒 | — | alerts only, templates, API URL override |

### Push (16)

| Channel | Type | Required fields | Optional fields | Notes |
| --- | --- | --- | --- | --- |
| [Apprise API](https://github.com/caronc/apprise-api) | `apprise` | Apprise API server | Configuration key, Apprise URLs 🔒, Tag | templates, contact method |
| [Bark](https://bark.day.app/#/en-us/tutorial) | `bark` | Device key 🔒 | Bark server, Interruption level, Group, Sound | templates, contact method |
| [Firebase Cloud Messaging](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages/send) | `fcm` | Service account key (JSON) 🔒, Device tokens or topics | Project ID | templates, API URL override |
| [Gorush](https://github.com/appleboy/gorush#web-api) | `gorush` | Gorush server, Device tokens, Platform | Topic / bundle ID | templates |
| [Gotify](https://gotify.net/docs/pushmsg) | `gotify` | Server URL, Application token 🔒 | — | built in, contact method |
| [Home Assistant](https://www.home-assistant.io/integrations/notify/) | `home_assistant` | Home Assistant URL, Long-lived access token 🔒, Notify service | — | templates, contact method |
| [ntfy](https://docs.ntfy.sh/publish/) | `ntfy` | Topic | Server URL, Access token 🔒 | built in, contact method |
| [OneSignal](https://documentation.onesignal.com/reference/push-notification) | `onesignal` | App ID, REST API key 🔒 | Segments, External user IDs | templates, API URL override |
| Push notification (Opsvorn app) | `web_push` | Push endpoint, Device public key (p256dh), Device auth secret 🔒 | — | built in, contact method |
| [Pushbullet](https://docs.pushbullet.com/#create-push) | `pushbullet` | Access token 🔒 | Device iden, Channel tag | templates, contact method, API URL override |
| [PushDeer](https://www.pushdeer.com/) | `pushdeer` | Push key 🔒 | Server | templates, contact method |
| [Pushover](https://pushover.net/api) | `pushover` | User key 🔒, Application token 🔒 | — | built in, contact method |
| [PushPlus](https://www.pushplus.plus/doc/) | `pushplus` | Token 🔒 | Group code | templates, contact method, API URL override |
| [Pushy](https://pushy.me/docs/api/send-notifications) | `pushy` | Secret API key 🔒, Device tokens or topic | — | templates, API URL override |
| [ServerChan](https://sct.ftqq.com/) | `serverchan` | SendKey 🔒 | — | templates, contact method |
| [WxPusher](https://wxpusher.zjiecode.com/docs/) | `wxpusher` | Simple push tokens (SPT) 🔒 | — | templates, contact method, API URL override |

### SMS (12)

| Channel | Type | Required fields | Optional fields | Notes |
| --- | --- | --- | --- | --- |
| [46elks SMS](https://46elks.com/docs/send-sms) | `elks46` | API username, API password 🔒, From, To | — | templates, API URL override |
| [ClickSend SMS](https://developers.clicksend.com/docs/messaging/sms/other/send-sms) | `clicksend` | Username, API key 🔒, To | From | templates, API URL override |
| [MessageBird (Bird)](https://developers.messagebird.com/api/sms-messaging/) | `messagebird` | Access key 🔒, Originator, To | — | templates, API URL override |
| [Octopush SMS](https://dev.octopush.com/en/sms-gateway-api-documentation/send-sms/) | `octopush` | API login (email), API key 🔒, To | Sender name, Route | templates, API URL override |
| [Plivo SMS](https://www.plivo.com/docs/messaging/api/message/send-a-message) | `plivo` | Auth ID, Auth token 🔒, From, To | — | templates, API URL override |
| [seven.io SMS](https://docs.seven.io/en/rest-api/endpoints/sms) | `sevenio` | API key 🔒, To | From | templates, API URL override |
| [Sinch SMS](https://developers.sinch.com/docs/sms/api-reference/) | `sinch` | Service plan ID, API token 🔒, From, To | Region | templates, API URL override |
| [SMS (Twilio)](https://www.twilio.com/docs/messaging/api/message-resource) | `twilio_sms` | Phone number (E.164) | — | built in, contact method |
| [SMS Gateway for Android](https://docs.sms-gate.app/) | `sms_gateway` | Username, Password 🔒, To | Server URL | templates |
| [SMSEagle](https://www.smseagle.eu/docs/apiv2/) | `smseagle` | Device URL, API access token 🔒, To | Priority | templates |
| [Telnyx SMS](https://developers.telnyx.com/api/messaging/send-message) | `telnyx` | API key 🔒, From, To | Messaging profile ID | templates, API URL override |
| [Vonage SMS](https://developer.vonage.com/en/api/sms) | `vonage` | API key, API secret 🔒, From, To | — | templates, API URL override |

### Voice (4)

| Channel | Type | Required fields | Optional fields | Notes |
| --- | --- | --- | --- | --- |
| [Plivo Voice call](https://www.plivo.com/docs/voice/api/call/make-a-call) | `plivo_voice` | Auth ID, Auth token 🔒, Caller ID, Call | — | alerts only, templates, API URL override |
| [Telnyx Voice call](https://developers.telnyx.com/docs/voice/programmable-voice/texml-setup) | `telnyx_voice` | API key 🔒, TeXML application ID, Caller ID, Call | — | alerts only, templates, API URL override |
| [Voice call (Twilio)](https://www.twilio.com/docs/voice/api/call-resource) | `twilio_voice` | Phone number (E.164) | — | built in, alerts only, contact method |
| [Vonage Voice call](https://developer.vonage.com/en/api/voice#createCall) | `vonage_voice` | Application ID, Application private key 🔒, Caller ID, Call | — | alerts only, templates, API URL override |

### Email (10)

| Channel | Type | Required fields | Optional fields | Notes |
| --- | --- | --- | --- | --- |
| [Amazon SES](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html) | `aws_ses` | Region, Access key ID, Secret access key 🔒, From address, To | Session token 🔒, Configuration set | templates, API URL override |
| [Brevo](https://developers.brevo.com/reference/sendtransacemail) | `brevo` | API key 🔒, From address, To | From name | templates, API URL override |
| Email (SMTP) | `email` | Recipient(s) | — | built in, contact method |
| [Mailgun](https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages) | `mailgun` | API key 🔒, Sending domain, From address, To | Region, From name | templates, API URL override |
| [Mailjet](https://dev.mailjet.com/email/reference/send-emails/) | `mailjet` | API key, Secret key 🔒, From address, To | From name | templates, API URL override |
| [Microsoft 365 email (Graph)](https://learn.microsoft.com/en-us/graph/api/user-sendmail) | `microsoft_graph` | Directory (tenant) ID, Application (client) ID, Client secret 🔒, Send as (mailbox), To | Login URL | templates, API URL override |
| [Postmark](https://postmarkapp.com/developer/api/email-api) | `postmark` | Server API token 🔒, From address, To | From name, Message stream | templates, API URL override |
| [Resend](https://resend.com/docs/api-reference/emails/send-email) | `resend` | API key 🔒, From address, To | From name | templates, API URL override |
| [SendGrid](https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send) | `sendgrid` | API key 🔒, From address, To | From name | templates, API URL override |
| [SparkPost](https://developers.sparkpost.com/api/transmissions/) | `sparkpost` | API key 🔒, From address, To | Region, From name | templates, API URL override |

### Ticketing (8)

| Channel | Type | Required fields | Optional fields | Notes |
| --- | --- | --- | --- | --- |
| [Azure DevOps Boards](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/create) | `azure_devops` | Organization, Project, Personal access token 🔒 | Work item type, Closed state, Area path | templates, API URL override |
| [ClickUp](https://developer.clickup.com/reference/createtask) | `clickup` | API token 🔒, List ID | Closed status, Reopen status | templates, API URL override |
| [Freshdesk](https://developers.freshdesk.com/api/#create_ticket) | `freshdesk` | Domain, API key 🔒, Requester email | — | templates, API URL override |
| [GitHub Issues](https://docs.github.com/en/rest/issues/issues#create-an-issue) | `github_issues` | Token 🔒, Repository | Labels | templates, API URL override |
| [GitLab Issues](https://docs.gitlab.com/api/issues/) | `gitlab_issues` | Access token 🔒, Project | Labels | templates, API URL override |
| [Linear](https://developers.linear.app/docs/graphql/working-with-the-graphql-api) | `linear` | API key 🔒, Team ID | Done state ID | templates, API URL override |
| [YouTrack](https://www.jetbrains.com/help/youtrack/devportal/resource-api-issues.html) | `youtrack` | YouTrack URL, Permanent token 🔒, Project ID | Resolved state, Reopen state | templates |
| [Zendesk](https://developer.zendesk.com/api-reference/ticketing/tickets/tickets/) | `zendesk` | Subdomain, Agent email, API token 🔒 | — | templates, API URL override |

### Automation (8)

| Channel | Type | Required fields | Optional fields | Notes |
| --- | --- | --- | --- | --- |
| [Amazon SNS](https://docs.aws.amazon.com/sns/latest/api/API_Publish.html) | `aws_sns` | Topic ARN or phone number, Access key ID, Secret access key 🔒 | Region, Session token 🔒, Message format | templates, API URL override |
| [Azure Logic Apps](https://learn.microsoft.com/en-us/azure/connectors/connectors-native-reqres) | `logic_apps` | Webhook URL 🔒 | — | templates |
| [Google Sheets](https://developers.google.com/sheets/api/reference/rest/v4/spreadsheets.values/append) | `google_sheets` | Service account key (JSON) 🔒, Spreadsheet | Sheet name | API URL override |
| [IFTTT](https://ifttt.com/maker_webhooks) | `ifttt` | Event name, Webhooks key 🔒 | — | templates, API URL override |
| [Make](https://www.make.com/en/help/tools/webhooks) | `make` | Webhook URL 🔒 | — | templates |
| [n8n](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/) | `n8n` | Webhook URL 🔒 | Auth header name, Auth header value 🔒 | templates |
| [Power Automate](https://learn.microsoft.com/en-us/power-automate/triggers-introduction) | `power_automate` | Webhook URL 🔒 | — | templates |
| [Zapier](https://help.zapier.com/hc/en-us/articles/8496288690317) | `zapier` | Webhook URL 🔒 | — | templates |

### Webhooks and other (4)

| Channel | Type | Required fields | Optional fields | Notes |
| --- | --- | --- | --- | --- |
| Custom HTTP request | `http` | URL, Body template | Method, Body format, Headers, Secret header name, Secret header value 🔒, Signing secret 🔒 | URL, header and body templates |
| [MQTT](https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html) | `mqtt` | Broker URL, Topic | Username, Password 🔒, QoS, Payload, Retain message, Client ID | templates |
| [Syslog](https://datatracker.ietf.org/doc/html/rfc5424) | `syslog` | Host | Protocol, Port, Facility, App name, Hostname field | templates |
| Webhook | `webhook` | URL | Signing secret 🔒, Extra headers (JSON) | built in, contact method |


## Templates

Channels marked **templates** have two optional fields:

- **Title template** replaces the message title.
- **Body template** replaces the message text, and the short text that SMS, push and voice use
  (cut to 640 characters). Fields only appear if the template includes them.

The custom HTTP request channel uses templates for its URL, its headers and its body.

- Values in the URL are URL-encoded.
- Values in the body are escaped for the body format: JSON string escaping, form encoding, XML
  escaping, or nothing for plain text.
- `{{json …}}` inserts valid JSON as-is, and triple braces insert any value unescaped.
- Other channels escape the rendered text themselves, the same way they escape the default text.

| Syntax | Meaning |
| --- | --- |
| `{{title}}`, `{{fields.Service}}`, `{{fields.[Response time]}}` | Insert a value. Brackets quote names with spaces |
| `{{{title}}}` | Insert a value without escaping |
| `{{! a comment }}` | Ignored |
| `{{#if x}}…{{else if y}}…{{else}}…{{/if}}`, `{{#unless x}}…{{/unless}}` | Conditionals. Empty strings and lists, `0`, `"0"`, `false`, `"false"` and null are false |
| `{{#each list}}…{{else}}…{{/each}}` | Loops over a list or an object. Inside, `{{this}}` is the item, `{{../title}}` reaches outside, and `{{@index}}`, `{{@key}}`, `{{@first}}` and `{{@last}}` describe the position |
| `{{truncate text 140}}`, `{{#if (eq severity "critical")}}` | Helpers take values, `"strings"` and numbers. Parentheses nest them |
| `{{~title~}}` | Trims the whitespace next to the tag |

| Variable | Value |
| --- | --- |
| `title` | Message title, e.g. "[CRITICAL] Checkout API p99 latency above 2s" |
| `text` | Message body: details, who acknowledged, how long it was down |
| `shortText` | SMS and push sized summary |
| `severity` | `critical`, `high`, `warning` or `info` |
| `state` | `triggered`, `acknowledged`, `resolved`, `down`, `up`, `degraded`, `reminder` or `test` |
| `kind` | `alert`, `alert_bundle`, `alert_status`, `monitor_status`, `incident`, `notice` or `test` |
| `url`, `ackUrl`, `resolveUrl` | Links to the alert, monitor or page, and one-click acknowledge and resolve links for open alerts |
| `alertId`, `monitorId` | Alert number and monitor id, or null |
| `dedupKey` | Stable key for the alert or notice |
| `fields` | Fields by name: `{{fields.Service}}` |
| `fieldList` | Fields as a list: `{{#each fieldList}}{{name}}: {{value}}{{/each}}` |
| `data` | The raw objects (alert, monitor …), as in webhook payloads |
| `triggered`, `acknowledged`, `resolved`, `reminder`, `test`, `notice` | Booleans for the message state. `triggered` covers triggered, down, degraded and reminders |
| `emoji`, `color` | State emoji and color (`#rrggbb`) |
| `now`, `baseUrl` | Send time (ISO 8601) and your Opsvorn URL |

| Helper | Example |
| --- | --- |
| `upper`, `lower`, `trim` | `{{upper severity}}` |
| `truncate` | `{{truncate text 140}}` |
| `date` | `{{date now "YYYY-MM-DD HH:mm"}}` (UTC), or `"iso"`, `"unix"`, `"unixms"` |
| `json` | `{{json fields}}`, or `{{json data true}}` to pretty-print |
| `default` | `{{default fields.Region "global"}}` |
| `urlencode`, `replace`, `join`, `len`, `lookup` | `{{replace title "[" ""}}`, `{{join list ", "}}`, `{{lookup fields "Service"}}` |
| `eq`, `ne`, `gt`, `lt`, `and`, `or`, `not` | `{{#if (and triggered (eq severity "critical"))}}…{{/if}}` |

Some examples:

```handlebars
{{! Title for an SMS or push channel }}
{{emoji}} {{upper severity}} {{truncate title 80}}

{{! Body for a chat channel }}
{{text}}
{{#each fieldList}}• {{name}}: {{value}}
{{/each}}{{#if ackUrl}}Acknowledge: {{ackUrl}}{{/if}}

{{! Body for the custom HTTP request channel, JSON format }}
{"summary": "{{title}}", "severity": "{{severity}}", "open": {{#if resolved}}false{{else}}true{{/if}},
 "fields": {{json fields}}, "at": "{{date now "iso"}}", "link": "{{url}}"}
```

Templates are parsed into a tree and interpreted, with no `eval`. Lookups see only own properties,
never prototypes. Limits bound the work:

- templates are at most 20,000 characters, and output at most 64 KB;
- blocks nest at most 10 deep, and a loop runs at most 1,000 times;
- a render takes at most 200,000 steps.

Template errors are reported on the field when you save, preview or test. A template that fails
at send time fails that delivery, and the error appears in the delivery log.

## Preview and test

The editor previews the channel as you type, for five sample messages: triggered, acknowledged,
resolved, a notice and a test. The preview has two tabs:

- **What they'll see** draws the message in the channel's style: a chat card, a push banner, SMS
  segments, a rendered email, the voice script, an incident or a ticket.
- **Exact request** lists every request: method, URL, headers and body. Secrets are masked, along
  with their URL-encoded and base64 forms. Values only known at send time appear as `<placeholders>`:
  OAuth tokens, signatures, and ids returned by an earlier request.

Built-in providers show the message instead, because they render requests internally.

**Send test** sends a real test message using the form as it is, so you can test before saving.
When you edit a saved channel, the masked secrets are filled in from the saved config. Failures
are shown inline. They look like `HTTP 401 from api.example.com: <response excerpt>` or
`Could not reach api.example.com: ECONNREFUSED`, with secrets redacted. A test of a saved channel
is recorded in its delivery log and the audit log.

## Delivery health

Every delivery is recorded in `notify_deliveries` with:

- its source: page, notice or test;
- its kind, title, outcome and error;
- its latency.

Pages are copied in from the escalation `notifications` table once a minute, by a leader-only loop.

Each channel has a status:

| Status | Meaning |
| --- | --- |
| Healthy | Recent deliveries succeed |
| Degraded | The last delivery failed, or fewer than 90% succeeded in the last 24 hours |
| Failing | The last N deliveries failed (N is the failure threshold, 3 by default) |
| Idle | Nothing was sent in the last 7 days |

The channels page shows each channel's status and its 24-hour success rate, and filters channels by
status. A channel's **Delivery log** shows:

- the 24-hour and 7-day success rates;
- the average latency over the last 7 days (pages sent by escalation policies have no latency);
- the failure streak and the latest error;
- every delivery, newest first, or only the failures.

**Delivery health** settings cover:

- **Failure threshold**: 1–50 failures in a row.
- **Who hears about failing channels**: other channels, and the admins on their own contact
  methods.
- **Retention**: 7–365 days, 30 by default.

When a channel reaches the threshold, Opsvorn sends one notice per failure streak. The notice reads
`Notification channel "<name>" is failing` and includes the latest error. If delivering that notice
fails, the failure is recorded but raises no further notice. Failures copied in more than an hour
late don't raise a notice.

## Voice calls

The voice channels place calls for new problems and tests:

- **Twilio** (built in) reads the alert and takes keypad acknowledgements.
- **Vonage** sends the script inline.
- **Plivo** and **Telnyx** fetch call instructions from Opsvorn when the callee answers.

For Plivo and Telnyx, the instructions are served by the public route
`GET /api/v1/notify/voice/answer?f=plivo|texml&t=<token>`. The script travels in the token, which
is signed with a key derived from the server secret and expires after an hour. Opsvorn stores no
per-call state, and any server instance can answer. These two need a `baseUrl` that the provider
can reach.

## API

All routes are under `/api/v1`.

| Route | Role | What |
| --- | --- | --- |
| `GET /notify/catalog` | viewer | Every channel type with category, fields, preview kind and flags, plus the categories, sample messages and template variables |
| `POST /notify/preview` | admin | `{type, config, sample?, channelId?}` returns the visual preview and the exact requests, masked |
| `POST /notify/validate` | admin | `{type, config, channelId?}` returns `{ok}` or `{ok: false, error, field}` |
| `POST /notify/test` | admin | Sends a test message from an unsaved or saved config, returning `{ok, error?, latencyMs}` |
| `GET /notify/health` | viewer | Health and stats for every channel |
| `GET /notify/channels/:id/deliveries` | viewer | The delivery log. `?limit=` (up to 500), `?before=<id>` to page, `?failed=1` |
| `GET`, `PUT /notify/settings` | admin | Delivery health settings |
| `GET /notify/voice/answer` | public | Signed call instructions for Plivo and Telnyx |

Channels themselves are created, edited and deleted through `/channels` as before. Secrets are
masked in every response, and a masked value sent back keeps the saved secret.

## Adding a channel

A catalog channel is a `ChannelDef` (`notify/channels/types.ts`) in one of the category modules,
listed in `channelDefs` in `notify/channels/index.ts`.

| Member | What |
| --- | --- |
| `type`, `label`, `category`, `description` | Identity and catalog placement. Types are unique; built-ins win a clash |
| `fields` | The config form, as `ProviderField`s. `password` fields are secrets: masked in the API, previews and errors |
| `preview` | How "What they'll see" draws it: `chat`, `push`, `sms`, `voice`, `email`, `incident`, `ticket` or `webhook` |
| `popular`, `keywords`, `docsUrl` | Catalog placement, search terms and the setup guide link |
| `templates` | `true` adds the optional title and body templates, `'required'` makes the body required |
| `pagingOnly` | Alerts only: never sent notices |
| `contactMethod` | Users can add it as a personal contact method |
| `noApiUrl` | Hides the API URL override field |
| `defaults` | Initial form values |
| `validate(config)` | Extra checks beyond required fields and URLs. Return an error starting with the field label |
| `build(config, msg, env)` | Returns the `RequestSpec` (or list of specs) to send. It must be pure: no I/O, no clock and no randomness except `env.now` and `env.nonce`. With `env.preview` set, use `<placeholders>` for values only known at send time |
| `check(res)` | Optional. Turns an HTTP 200 that is really an error into an error message |
| `send(config, msg, deps, env)` | Optional. For multi-step or non-HTTP channels; reuse `build()` for each step so the preview matches |

`defineChannel` wraps the definition as a provider. It applies templates, runs the requests in
order with a 15-second timeout each, and redacts secrets from errors. Plugins can register
providers in `providers` at runtime. They appear in the catalog under their own `category`, with
the message preview and the test button.

A new channel needs a fixture in `channelFixtures` (`test/notify-helpers.ts`), with secrets that
contain `SECRET`. The shared sweeps then check it automatically:

- the fixture validates;
- every sample builds well-formed requests without I/O;
- previews and API responses never show a secret;
- the API URL override is honoured.

Add a focused case to `test/notify-providers.test.ts` for anything special: the alert lifecycle,
signatures, multi-step sends or response checks.
