# Routing and paging

Paging decides what happens between "an alert exists" and "a phone rings", and then checks that
the phone actually rang. **Routing rules** (event orchestration) run on every alert before
deduplication. They can re-route it to another service, rewrite or enrich it, change its severity
or urgency, delay it or suppress it. **Grouping** folds alert storms into one page. **Urgency and
support hours** keep low-urgency alerts quiet at night. **Contact verification** makes sure a typo
in a phone number never silently swallows a page. **Delivery receipts** and automatic **fallback**
cover pages that don't arrive. Responders act on pages by **SMS reply codes, voice keypad, email
replies or Slack buttons**. **Inbound sources** turn any JSON or email into alerts through a field
mapping. A **paging canary** sends real test pages on a schedule and raises a separate alert when
paging is broken. The **noise report** shows which sources, monitors and services page the most,
and when, with one-click fixes.
**Hotlines** give a service a phone number that pages on-call and connects the caller.

Everything lives under **Routing & paging** (`/routing`) in the web UI.

| Piece | Where |
| --- | --- |
| Rule, mapping, grouping, canary and noise types (shared with the web UI as `@shared/paging`) | `apps/server/src/shared/paging.ts` |
| Condition evaluation, templates, time windows, similarity | `apps/server/src/paging/conditions.ts` |
| Event orchestration (rule cache, `applyRouting`, hit counters) | `paging/routing.ts` |
| Routing simulator | `paging/simulate.ts` |
| The paging gate: suppression, delay, grouping, urgency, support hours | `paging/gate.ts` |
| Grouped alerts follow their parent (ack/resolve cascade, safety net) | `paging/cascade.ts` |
| Contact verification | `paging/verify.ts` |
| Delivery receipts, Twilio status callbacks, fallback | `paging/delivery.ts` |
| SMS reply codes, voice keypad, email replies | `paging/interactive.ts` |
| Slack buttons | `paging/slack.ts` |
| Inbound sources: presets and field mapping (pure) | `paging/mapping.ts` |
| Inbound sources: storage and ingest | `paging/sources.ts` |
| Inbound email (Mailgun, SendGrid Inbound Parse, Postmark) | `paging/inbound.ts` |
| Paging canaries and provider health | `paging/canary.ts`, `paging/health.ts` |
| Noise report and suggestions | `paging/noise.ts` |
| Hotlines | `paging/hotline.ts` |
| Organization settings | `paging/settings.ts` |
| Background work | `paging/runtime.ts` |
| HTTP API (`/api/v1/paging/*` and the provider webhooks) | `apps/server/src/api/paging.ts` |
| Web UI (`/routing/*`, the alert's paging panel) | `apps/web/src/pages/routing/` |
| Tests (the escalation skip is covered in `paging-api.test.ts`) | `apps/server/test/paging-unit.test.ts`, `test/paging-api.test.ts` |
| Dev data | `apps/server/scripts/dev-paging.ts`, `scripts/demo-paging.ts` |

## How an alert pages

1. **Intake.** A monitor, the API, an integration key, an inbound source or a hotline call calls
   `createAlert`.
2. **Routing.** Before deduplication, `applyRouting` runs the global rules, then the rules of the
   alert's (possibly new) service. The outcome is stored on the alert as `meta.paging` (matched
   rules, urgency, suppression, delay, notes, `routedFrom`). A `suppress: drop` rule stops here:
   the event becomes an already-resolved record that never pages, and repeats with the same dedup
   key within 24 hours only bump its count. Alerts Opsvorn raises about its own paging health skip
   routing.
3. **Deduplication** on (service, dedup key), as before. A dedup key rewritten by a rule is the key
   used.
4. **The gate** (`pagingGate`) runs before every escalation step:
   - **Suppressed** (`record`): kept in the alert list and reports, never pages. A manual
     "Escalate" still pages.
   - **Grouped** under an open parent: doesn't page on its own (see [Grouping](#grouping)).
   - **Delayed**: waits until `createdAt + delay`; if it resolves meanwhile, nobody is paged.
   - **Low urgency** outside support hours: notified quietly once, then paging waits for support
     hours (see [Urgency](#urgency-and-support-hours)).
5. **Escalation** (`engine/escalation.ts`): each step pages its users, on-call schedules and
   channels. A step that reaches nobody (nobody on call, no verified or quiet contact method,
   every channel disabled) logs `escalation_skipped`, for example
   `Nobody reached in step 1 of 2: nobody on call for "Data team business hours". Moving on.`, and
   moves to the next step at once instead of waiting its delay. The policy is still exhausted after
   at most steps × (repeat + 1) steps, and the `escalation_exhausted` entry says when no step paged
   anyone.
6. **Delivery** (`engine/dispatcher.ts`): every message gets per-recipient reply hints, a receipt
   is recorded per alert, and a page that fails for good falls back to the person's next contact
   method.
7. **Response**: an ack or resolve from any channel acts on the alert, and grouped children follow
   their parent.

An open, triggered alert can also be **snoozed** for 5, 15, 30 or 60 minutes from its web detail
page. Snoozing cancels pending pages and holds the escalation clock; it survives a restart and does
not change the alert's status. When it ends, including when ended early, the current step pages
again with whoever is on call then, even if it had already paged or the policy was exhausted.
Escalation continues from that step afterward. Choosing another duration while snoozed replaces
the end time without paging in between. Acknowledge or resolve ends the snooze without paging
again. The timeline records `snoozed` and `snooze_ended`; the API exposes
`POST /api/v1/alerts/:id/snooze` with `{ "minutes": 15 }` (1–1440 minutes) and
`POST /api/v1/alerts/:id/unsnooze`.

Every decision is written to the alert's timeline (`routed`, `rerouted`, `note`, `suppressed`,
`delayed`, `grouped`, `group_child`, `quiet_notified`, `snoozed`, `snooze_ended`,
`escalation_skipped`, `delivery`, `fallback`, `hotline`, `escalation_requested`) and shown in the
alert's **Paging** panel together with the deliveries.

## Routing rules

A rule has conditions, a match mode (`all` or `any`), one or more actions and a position.
**Global** rules (`serviceId: null`) run first, for every alert, and are the only rules that may
route. **Service** rules run next, for the alert's service (after any re-route). Within a set,
rules run in order and evaluation stops at the first match, unless the rule has `continueAfter`.
A rule without conditions matches everything.

### Conditions

| Field | Meaning |
| --- | --- |
| `summary`, `details`, `source`, `severity`, `dedupKey` | Alert fields |
| `service` | The alert's current service id (after a global `route`, the new service) |
| `monitor.type`, `monitor.name`, `monitor.tags` | The monitor behind the alert, if any |
| `meta.<path>` | Any field of the payload, for example `meta.labels.env` or `meta.tags[0]` |
| `time` | When the alert arrives (`within` / `outside` a weekly window in a timezone) |

Operators: `equals`, `not_equals`, `contains`, `not_contains`, `starts_with`, `ends_with`,
`matches` / `not_matches` (regex), `in` / `not_in` (list), `exists` / `not_exists`, `gt` / `lt`
(numbers) and `within` / `outside` (time windows only). Text comparisons ignore case unless
`caseSensitive` is set. A list field (tags, arrays) matches when any element matches.

### Actions

| Action | Effect |
| --- | --- |
| `route { serviceId }` | Moves the alert to another service; that service's rules then run. Global rules only. |
| `set_severity { severity }` | `critical`, `high`, `warning` or `info` |
| `set_urgency { urgency }` | `high` or `low`; overrides the service's urgency mode |
| `suppress { mode }` | `drop` (kept only as a resolved record, see above) or `record` (a normal alert that never pages) |
| `delay { minutes }` | Waits 1–1440 minutes before the first page; with several delay rules the longest wins |
| `dedup_key { template }` | Rewrites the dedup key (up to 255 characters), for example `{{meta.labels.cluster}}:{{source}}` |
| `set_summary { template }` | Rewrites the summary (up to 500 characters), for example `[{{meta.env}}] {{summary}}` |
| `extract { source, regex, target }` | Runs a regex over a field and copies the named group `value`, else the first group, else the whole match, into `meta.<target>` |
| `note { text }` | Adds a note to the alert's timeline |

Templates read `{{summary}}`, `{{details}}`, `{{source}}`, `{{severity}}`, `{{dedupKey}}` and
`{{meta.path}}`, with `||` fallbacks and quoted literals (`{{meta.team || "unowned"}}`).

The **simulator** (`/routing/simulate`) runs a sample alert, or a real one (`alertId`), through the
rules in order. For every rule it shows each condition's expected and actual value and whether the
rule matched; disabled rules, and rules after a match that stops evaluation, are listed as skipped.
It then shows the resulting alert and whether and how it would page right now or at a chosen time
(`outcome.pages`; `outcome.later` when a delay rule or support hours hold the page back).
Rule hits and the last match time are counted per rule (written every 15 seconds).

## Grouping

Per service (`/routing/services`):

| Mode | Groups an alert under an open alert of the same service that… |
| --- | --- |
| `off` | (default) never groups |
| `time` | opened within the window |
| `content` | opened within the window and has the same values for `groupingFields` (`source`, `severity`, `summary`, `details`, `dedupKey` or `meta.<path>`) |
| `smart` | opened within the window and has a similar summary (token similarity ≥ 60%) |

A grouped child is recorded and shown under its parent but doesn't page while the parent is open
(triggered or acknowledged). Acknowledging or resolving the parent does the same to its open
children. When the parent recovers by itself while children are still open, the next one starts paging
after five minutes, unless it recovers too. A background safety net repeats both every minute, in case
one was missed (a restart, another instance).

To group alerts of different services, use [event correlation](event-correlation.md). It runs after this
grouping.

## Urgency and support hours

Each service has an urgency mode: `high` (default; everything pages), `low` or `severity`
(critical and high alerts are high urgency, warning and info are low). A `set_urgency` rule wins
over the mode.

Low-urgency alerts during **support hours** (a weekly window in a timezone) page normally. Outside
support hours, Opsvorn notifies the first escalation step once through quiet methods only (email,
chat and webhooks; never SMS, voice, push or another paging tool) and logs `quiet_notified`.
Paging resumes when support hours start, if the alert is still open; the `quiet_notified` entry
and the simulator give that moment in the support hours' timezone (e.g. "Mon 14 Dec 08:00
Europe/London"). A low-urgency service without support hours notifies quietly and never escalates.

## Choose how to send notifications

For **personal paging**, set **Settings → General → Email** and/or **SMS & voice
(Twilio)**. Use a verified sender and a number approved for the recipient countries and
message types. Configure `OPSVORN_BASE_URL` on the HTTPS workspace, not the public marketing
site. Twilio callbacks use `/api/v1/twilio/sms`, `/api/v1/twilio/voice` and `/api/v1/twilio/status`.
Responders add and verify their own contact methods and set delays in Notification rules.

For **team destinations**, use **Channels**. For example, add a Resend email channel and
a Telnyx or Plivo SMS channel, then select them on a monitor or policy step. Alternative
voice channels read the message; the built-in call keypad and text reply actions are
Twilio-specific. Use approved test recipients to verify delivery before switching traffic.
Provider charges, recipient consent, opt-out handling and sender registration still apply.
Configure secrets in the workspace, not in exports, source files or chat.

For non-paging bulletins, [CVE notices](security/appsec.md#cve-notices) can use these email
and SMS channels independently of a responder's personal escalation rules.

## Contact verification

SMS, voice and email contact methods page only after their owner proves they reach them: Opsvorn sends
a 6-digit code and the owner enters it on their profile. An email method that uses the account's own
address counts as verified. Changing a method's number or address clears its verification.
Unverified methods are skipped when paging (the timeline says
`Fay (no verified contact methods!)`), can't be canary targets, and are counted on the Overview.

Methods that existed before verification was required are marked verified once, at the first start
of this version (`paging_verification` in settings), so upgrading never stops anyone's pages.

| Limit | Value |
| --- | --- |
| Code lifetime | 10 minutes |
| Codes sent | 3 per method every 15 minutes |
| Wrong attempts | 5 per code |

## Delivery receipts and fallback

Every page records a receipt per alert and recipient: `queued` (accepted by Twilio, waiting for its
delivery report), `sent`, `delivered` or `failed`. Twilio reports SMS and call status to
`/api/v1/twilio/status`, which moves the receipt to `delivered` or `failed`; receipts are `queued`
only when `OPSVORN_BASE_URL` is an http(s) URL, since Twilio's status callback is built from it.

When a page fails for good (retries exhausted, or Twilio reports `failed`, `undelivered`, `busy`,
`no-answer` or `canceled`), Opsvorn immediately pages the person's next verified contact method that
wasn't tried for this alert yet, or sends a page already waiting on that method right away. The
order is voice, SMS, push (browser push, Pushover, ntfy), chat, email, webhook. When a quiet notice
for a low-urgency alert fails, the fallback is another quiet method; browser push is never used as
a quiet fallback. The fallback, or the lack of one, is logged on the alert.

## Responding to pages

| Channel | How |
| --- | --- |
| **SMS** | Each page carries a short per-recipient code: `1a` acknowledges, `1c` closes, `1e` escalates, `aa` / `cc` act on every open alert paged to you in the last 24 hours, `help` lists the commands. `ack 1` and `1 ack` work too. A code stays the same for the same alert for 24 hours. Numbers that aren't a current code are treated as alert ids (pages sent before reply codes). |
| **Voice** | During the call: 4 acknowledges, 6 resolves, 8 escalates, 1 repeats. |
| **Email** | When an inbound domain is set, paging emails reply to `r-<token>@<domain>`. Reply with `ack`, `resolve` or `escalate` on the first line (`ok`, `close`, `fixed`, `done` and `esc` work too). Only the paged address or the account email may act; auto-replies are ignored. Reply addresses expire after 7 days. |
| **Slack** | Slack messages carry Acknowledge, Resolve and Escalate buttons (and Confirm receipt on canary tests) when the Slack channel posts with a bot token or has the Slack app's signing secret. Clicks are attributed through the Slack member id on the person's profile, or by looking up the clicker's email with a bot token. |
| **Web, ack links** | As before |

SMS and voice requests must carry a valid Twilio signature and come from a number that belongs to a
user; Slack requests must be signed with the app's signing secret (within 5 minutes). Viewers can't
change alerts from any channel.

## Inbound sources

An inbound source is an integration key whose payload goes through a **field mapping**. Presets
cover Datadog, Sentry, New Relic, Zabbix, UptimeRobot and email; **Custom webhook** maps any JSON.
Create one at `/routing/sources`; the setup panel shows the URL and the steps for that tool. The
Datadog preset's mapping, for example:

```json
{
  "summary": "{{title || event_title}}",
  "details": "{{body || event_msg}}\n\n{{link}}",
  "severity": "{{alert_type || priority}}",
  "severityMap": { "error": "critical", "warning": "warning", "success": "info", "p1": "critical", "p2": "high", "p3": "warning" },
  "dedupKey": "datadog:{{aggreg_key || alert_id || id}}",
  "resolveWhen": { "path": "alert_transition", "values": ["Recovered", "Success"] },
  "meta": { "tags": "{{tags}}", "link": "{{link}}", "monitorId": "{{alert_id}}" }
}
```

- Templates read the payload with `{{a.b}}`, JSONPath (`{{$.alerts[0].labels.alertname}}`) and
  `||` fallbacks. Query-string parameters are available too.
- `action` (a template) or `resolveWhen` / `ackWhen` (a path and values) decide whether an event
  triggers, acknowledges or resolves. Words such as `firing`, `triggered`, `ok`, `recovered` and
  `resolved` are understood.
- `severityMap` maps raw values (case-insensitive) before the generic mapping, which understands
  words such as `crit`, `error`, `p2`, `sev3`, `warn` and `minor`.
- Unmapped payloads are rejected with a clear error, and the error is stored on the source.
- Alerts record the source's name as `meta.inboundSource`, so rules can match on it.
- The last 10 payloads (up to 16,000 characters each) are kept as samples with their outcome. The
  mapping editor shows a live preview against any sample, and **Send test event** sends the
  preset's example as a real alert.

**Email sources** get an address `<token>@<inbound domain>` (and a direct webhook URL). The subject
becomes the summary and the body the details. Subjects starting with `RESOLVED`, `Recovered`,
`Recovery` or `OK` (also after `Re:` or `[`) resolve the alert with the same normalized subject, and
`critical`, `high`, `warning` or `info` in the subject sets the severity. The resolve, severity and
dedup subject regexes can be changed per source.

### Inbound email setup

1. Pick a domain whose mail goes to Opsvorn, for example `alerts.example.com`, and enter it on
   `/routing/settings`.
2. Point its MX records at Mailgun, SendGrid or Postmark and forward everything to the inbound
   webhook shown on the settings page: `https://<opsvorn>/inbound/email/<inbound token>`. It accepts
   Mailgun routes (form or multipart), SendGrid Inbound Parse, Postmark inbound JSON and a plain
   JSON shape (`{from, to, subject, text}`).
3. Optionally set the Mailgun signing key. The shared webhook then accepts only posts with a valid
   Mailgun signature; a source's own URL (below) still accepts unsigned posts.

The same webhook receives email sources (`<source token>@<domain>`) and email replies
(`r-<token>@<domain>`). Each source also has its own webhook URL,
`/inbound/email/<source token>`, for tools that can post to a URL directly. Rotating the inbound
token (`rotateInboundToken`) invalidates the old webhook URL.

## Paging health

A **canary** sends a test page on a schedule to a verified contact method or a channel and checks
that it arrives:

- `delivery` (default): the provider confirms delivery. Twilio waits for its status callback; other
  providers count a successful send.
- `confirm`: a person confirms by opening the link that every confirm-mode message carries,
  replying to the SMS with its code (or `yes`), pressing 1 on the call, replying to the email or
  pressing Confirm receipt in Slack.

A run that isn't delivered (or confirmed) within `timeoutSeconds` times out. After
`failureThreshold` failures in a row, Opsvorn raises a critical alert on the auto-created **Paging
health** service, paged through the policy chosen in settings, and posts to the health channels.
The next successful run resolves it. `/routing/health` shows each canary's runs, delivery and
confirmation latency, and per-provider success rates and latency over 7 days, from canary runs
and the delivery receipts of real pages.

## Noise report

`/routing/noise` covers the last 1–90 days: totals (alerts, pages, the share that resolved on their
own, median time to acknowledge, grouped and suppressed alerts), the noisiest sources and monitors,
flapping dedup keys, after-hours pages per service and alerts by hour of day. It also makes
suggestions, each with its impact:

| Suggestion | When | Fix |
| --- | --- | --- |
| Delay | ≥ 5 alerts from a source, ≥ 60% resolved on their own, 75% within 20 min | A `delay` rule for that source (2–30 min) |
| Flapping | The same dedup key opened ≥ 4 times, usually closed within 15 min | A `delay` rule for that key (3–30 min) |
| Grouping | ≥ 3 bursts (alerts within 5 min of each other) and ≥ 5 extra pages on a service without grouping | Time-window grouping, 10 min |
| Urgency | ≥ 3 warning or info pages outside business hours on an always-high-urgency service | Severity urgency with support hours Mon–Fri 08:00–18:00 in the report's timezone |
| Suppress | ≥ 10 info alerts from a source, none ever acknowledged | A `suppress: record` rule |

**Apply** creates the rule (as a service rule) or changes the service settings, and records who did
it in the audit log. A suggestion drops out of the report once it is in place: rule suggestions
disappear while an enabled rule on that service (or a global rule) already takes the same action for
at least the same alerts, and grouping and urgency suggestions disappear once the service uses
grouping or support hours. Disabling the rule brings the suggestion back.

## Hotlines

A hotline is a Twilio number tied to a service. Point the number's voice webhook at
`/api/v1/twilio/hotline`. A call:

1. creates a critical alert "Hotline call from <number>" on the service (one per call), which pages
   as usual;
2. plays the greeting;
3. with **connect** on, rings everyone on call for the service's first escalation step who has a
   verified phone, all at once (up to 5 numbers, 25 seconds), and bridges the first to answer;
   otherwise, or when nobody answers, tells the caller on-call will call back.

The call's outcome is logged on the alert.

## Setup

1. **Twilio** (`/settings`, "SMS & voice (Twilio)"): account SID, auth token and from number.
   Point the number's messaging webhook at `/api/v1/twilio/sms` and its status callback at
   `/api/v1/twilio/status` (Opsvorn also sets the status callback on every message and call it
   creates).
2. **Contact methods**: everyone verifies their phone and email methods on their profile.
3. **Slack** (optional): create a Slack app with interactivity and set its request URL to
   `/api/v1/integrations/slack/interactions`. In `/channels`, give the Slack channel the app's bot
   token (`chat:write`, plus `users:read.email` to match clickers by email) and a channel id, and
   the app's signing secret, either on the channel or once on `/routing/settings`. People can add
   their Slack member id on their profile.
4. **Inbound email** (optional): see [Inbound email setup](#inbound-email-setup).
5. **Paging health**: add a canary to the on-call phone or the ops channel, and pick the health
   channels and policy.

`/routing` shows these steps as a checklist with what is missing.

All provider URLs are shown on `/routing/settings`, built from `OPSVORN_BASE_URL`. For tests and local
development, `OPSVORN_TWILIO_API_URL` and `OPSVORN_SLACK_API_URL` replace `https://api.twilio.com` and
`https://slack.com`.

## API

All routes are under `/api/v1` and need a session cookie or `Authorization: Bearer vgl_…`. Reads
need the viewer role, except settings and canary destinations (admin). Writes need admin, except
identities (yourself or an admin). Source tokens, URLs and samples are only shown to responders and
above.

| Route | |
| --- | --- |
| `GET /paging/overview` | Setup checklist and counts |
| `GET /paging/rules?scope=` | Rules in order: `all` (default), `global` or a service id |
| `POST /paging/rules`, `PATCH /paging/rules/:id`, `DELETE /paging/rules/:id` | Create, update, delete |
| `POST /paging/rules/reorder` | `{serviceId, ids}` in the new order (`serviceId: null` for global rules) |
| `POST /paging/rules/preview` | How many recent alerts the conditions would match |
| `POST /paging/simulate` | Run a sample (or `alertId`) through every rule |
| `GET /paging/services`, `PUT /paging/services/:id/settings` | Grouping, urgency, support hours |
| `GET /paging/presets` | Source presets with mappings, samples and setup steps |
| `GET /paging/sources`, `POST /paging/sources`, `PATCH /paging/sources/:id`, `DELETE /paging/sources/:id` | Inbound sources |
| `POST /paging/sources/preview` | Map a payload without creating anything |
| `POST /paging/sources/:id/test` | Send the preset's example through the source |
| `GET /paging/identities/:userId`, `PUT /paging/identities/:userId` | `{slack: "U012AB3CD"}` |
| `GET /paging/destinations` | Verified contact methods and channels a canary can use |
| `GET /paging/canaries`, `POST`, `PATCH /:id`, `DELETE /:id` | Canaries |
| `POST /paging/canaries/:id/run`, `GET /paging/canaries/:id/runs` | Run now, history |
| `GET /paging/health` | Canaries and provider health |
| `GET /paging/noise?days=30&timezone=` | Noise report |
| `POST /paging/noise/apply` | `{id}` of a suggestion |
| `GET /paging/hotlines`, `POST`, `PATCH /:id`, `DELETE /:id` | Hotlines |
| `GET /paging/settings`, `PUT /paging/settings` | Inbound domain, Slack and Mailgun secrets (masked), health channels and policy |
| `GET /paging/alerts/:id` | An alert's routing decision, gate state, parent, children and deliveries |
| `POST /contact-methods/:id/send-verification`, `POST /contact-methods/:id/verify` | `{code}` |

Public, signed endpoints:

| Route | Caller |
| --- | --- |
| `POST /api/v1/twilio/sms`, `/twilio/voice` | Twilio (replies, keypad); existing routes, now with reply codes |
| `POST /api/v1/twilio/status` | Twilio delivery reports |
| `POST /api/v1/twilio/hotline` | Twilio, hotline numbers |
| `POST /api/v1/integrations/slack/interactions` | Slack buttons |
| `GET`/`POST /api/v1/paging/canary/confirm/:token` | Canary confirmation link (a page with a button; only the POST confirms) |
| `POST /inbound/email/:token` | Mailgun, SendGrid, Postmark, or a JSON post |
| `POST /api/v1/integrations/:token/events` | Inbound sources (the existing integration endpoint; keys with a source use its mapping) |

Examples:

```sh
# Route Kubernetes alerts from the staging cluster to a low-urgency service
curl -X POST "$OPSVORN/api/v1/paging/rules" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "name": "Staging goes to the platform backlog",
  "conditions": [{ "field": "meta.labels.cluster", "op": "starts_with", "value": "staging" }],
  "actions": [{ "type": "route", "serviceId": "<service id>" }, { "type": "set_urgency", "urgency": "low" }]
}'

# What would happen to this alert at 3 am on Saturday?
curl -X POST "$OPSVORN/api/v1/paging/simulate" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "serviceId": "<service id>", "summary": "Disk 91% on db-3", "severity": "warning",
  "source": "datadog", "at": "2026-12-19T03:00:00Z"
}'

# Group similar alerts for 15 minutes; page low urgency only during business hours
curl -X PUT "$OPSVORN/api/v1/paging/services/<service id>/settings" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "groupingMode": "smart", "groupingWindowMinutes": 15, "urgency": "severity",
  "supportHours": { "timezone": "Europe/London", "days": [1,2,3,4,5], "start": "08:00", "end": "18:00" }
}'

# A custom source, then an event through it
curl -X POST "$OPSVORN/api/v1/paging/sources" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "serviceId": "<service id>", "name": "Cron jobs", "preset": "custom",
  "mapping": { "summary": "{{job}} failed", "details": "{{output}}", "severity": "{{level}}",
               "dedupKey": "cron:{{job}}", "resolveWhen": { "path": "status", "values": ["ok"] } }
}'
curl -X POST "$OPSVORN/api/v1/integrations/<source token>/events" -H 'content-type: application/json' \
  -d '{"job": "db-backup", "level": "high", "status": "failed", "output": "pg_dump: connection refused"}'

# An hourly canary to the on-call phone that a person must confirm
curl -X POST "$OPSVORN/api/v1/paging/canaries" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "name": "Primary phone", "contactMethodId": "<verified method id>", "intervalMinutes": 60,
  "timeoutSeconds": 600, "confirm": "confirm", "failureThreshold": 2
}'

# Apply the top noise suggestion
curl "$OPSVORN/api/v1/paging/noise?days=30&timezone=Europe/London" -H "Authorization: Bearer $KEY"
curl -X POST "$OPSVORN/api/v1/paging/noise/apply" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"id": "<suggestion id>", "days": 30, "timezone": "Europe/London"}'
```

## Data model

| Table | Holds |
| --- | --- |
| `paging_rules` | Rules: scope (`service_id`, null = global), position, conditions, actions, hits |
| `paging_service_settings` | Grouping and urgency per service |
| `paging_alert_state` | The gate's state per alert: parent, group key, urgency, suppression, delay, quiet notice |
| `paging_sources` | Preset, mapping, counters, last error and samples per integration key |
| `paging_verifications` | Verification codes (hashed) and attempts |
| `paging_canaries`, `paging_canary_runs` | Canaries and their runs |
| `paging_receipts` | Delivery receipts (30 days), with the provider message id and fallback marker |
| `paging_sms_codes` | Per-recipient SMS reply codes (2 days) |
| `paging_reply_tokens` | Email reply addresses (7 days) |
| `paging_identities` | Slack member ids |
| `paging_hotlines` | Hotline numbers |

`contact_methods.verified_at` is new. Organization settings are stored in `settings` under
`paging` (secrets are masked in the API).

## Dev data

```sh
PORT=4011 pnpm --filter @opsvorn/server exec tsx scripts/dev-paging.ts
```

This starts Opsvorn on an in-memory database with the Acme Shop team, services, schedules and
policies, then the paging demo: ten routing rules (global and per service, one disabled), six
inbound sources (Datadog, Sentry, UptimeRobot, New Relic, email and a custom cron mapping), Slack
identities, an unverified phone, a hotline, a canary with a week of runs, and 14 days of paging
history built for the noise report. While it runs, new events keep arriving through the sources and
get acknowledged and resolved. Sign in as `dev@example.com` / `opsvorn-dev-pass`. The same seed runs
in `pnpm demo` (`scripts/demo-paging.ts`).

## Limits

| Limit | Value |
| --- | --- |
| Conditions per rule | 25 |
| Actions per rule | 1–20 |
| Delay | 1–1440 minutes |
| Regex, template input | 20,000 characters evaluated |
| Grouping window | 1–1440 minutes |
| Grouping fields | 10 |
| Mapping summary template | 1,000 characters (the mapped summary is cut to 500) |
| Source samples | 10 per source, 16,000 characters each |
| Inbound email | 10 MB per post, the first 10 recipients, 300 posts per minute per webhook URL |
| Canary interval | 5 minutes – 7 days |
| Canary timeout | 30 seconds – 1 hour |
| Canary failure threshold | 1–10 |
| Health channels | 20 |
| Noise report | 1–90 days, 20,000 alerts, 20 suggestions |
| Hotline transfer | 5 numbers, 25 seconds |

## Known limitations

- **Rules are cached per process** for 10 seconds and refreshed at once on the instance that
  changed them; other instances pick up a change within 10 seconds.
- **Regexes run in-process.** Only admins can write them and inputs are capped, but a pathological
  pattern can still be slow.
- **A `dedup_key` rule changes the stored key.** Acknowledge and resolve events aren't routed, so a
  later resolve sent with the original key no longer matches. Rewrite keys only for sources that
  don't resolve by key.
- **Content grouping on empty fields**: alerts whose grouping fields are all empty are grouped
  together.
- **Twilio is the only SMS and voice provider** with delivery reports and reply codes.
- **Slack buttons need a Slack app**: Slack channels without a bot token or signing secret get
  plain messages.
- **Upgrading several instances**: phone and email methods added through an older instance after
  the first upgraded instance started aren't grandfathered, and their owners must verify them.
- **Incident timelines** don't show `escalation_skipped`, and the alert stats count a skipped step
  as escalated.
