# On-call

On-call decides who gets paged and keeps that fair and humane. A **schedule** stacks rotation
**layers** and **overrides** to say who is on call at any moment. Escalation policies page whoever
the schedule says. Around that, Opsvorn gives each person a **My on-call** home: am I on call, until
when, what is open, what is coming up and what needs an answer. People **swap** and **cover**
shifts among themselves, and an accepted request becomes an override. Every shift change produces a
**handoff report**. **Time off** finds the shifts someone would miss and proposes cover. **Burden**
reports show who carried the pager and how evenly. **Coverage** notices warn owners about gaps
before they happen. **Shadow** layers let trainees get real pages without being escalated to.
Pages reach phones through the installable app (**Web Push**, with an Acknowledge button), Slack
user groups follow the rotation, and calendar feeds put shifts in any calendar.

| Piece | Where |
| --- | --- |
| Schedule engine: layers, restrictions, overrides, shadow layers | `apps/server/src/engine/oncall.ts` |
| Schedules, overrides, shifts and calendar feeds (`/api/v1/schedules/*`, `/api/v1/oncall`, `/api/v1/ical/*`) | `apps/server/src/api/schedules.ts` |
| On-call API (`/api/v1/oncall/*`) | `apps/server/src/api/oncall.ts` |
| Shared helpers: schedule loading, user directory, owners, formatting | `apps/server/src/oncall/common.ts` |
| My on-call | `apps/server/src/oncall/my.ts` |
| Swaps, covers and offers | `apps/server/src/oncall/swaps.ts` |
| Handoff reports | `apps/server/src/oncall/handoffs.ts` |
| Time off and cover proposals | `apps/server/src/oncall/timeoff.ts` |
| Burden and fairness | `apps/server/src/oncall/burden.ts` |
| Coverage gaps | `apps/server/src/oncall/coverage.ts` |
| Shadow pages | `apps/server/src/oncall/shadow.ts` |
| Rotation templates | `apps/server/src/oncall/templates.ts` |
| Holiday calendars | `apps/server/src/oncall/holidays.ts` |
| Web Push (VAPID and message encryption, `node:crypto` only) | `apps/server/src/oncall/push.ts`, the `web_push` contact method in `notify/providers.ts` |
| Slack user-group sync | `apps/server/src/oncall/slack.ts` |
| Notices to people | `apps/server/src/oncall/notice.ts` |
| Background loops | `apps/server/src/oncall/runtime.ts` |
| Tables | `apps/server/src/db/schema.ts` (see [Data model](#data-model)) |
| Web UI (`/on-call/*`, `/schedules/*`) | `apps/web/src/pages/on-call/`, `apps/web/src/pages/schedules/` |
| Installable app: manifest, icons, service worker | `apps/web/public/` (`manifest.webmanifest`, `icons/`, `sw.js`), registered in `apps/web/src/main.tsx` |
| Tests | `apps/server/test/oncall.test.ts`, `oncall-unit.test.ts`, `oncall-api.test.ts` |
| Demo and dev data | `apps/server/scripts/demo-oncall.ts`, `apps/server/scripts/dev-oncall.ts` |

## Import an on-call setup

Open **On-call schedules → Import on-call setup** as an administrator. Choose one source and
select the JSON files together (5 MB total), or paste one object or an array of responses.
Keep credentials and contact details out of exports. Files are converted in the browser;
only the source type, normalized settings and local member IDs are submitted.

| Source | What to include |
| --- | --- |
| PagerDuty | Schedule details with `schedule_layers`, escalation policies with `escalation_rules`, and optionally users, services and explicit overrides. Use `schedule_id` on a separate overrides file if importing several schedules. Rendered shifts are not imported as rotations. |
| Datadog On-Call | JSON:API schedule detail with `include=layers,layers.members,layers.members.user`, policy detail with steps and targets, and any schedule override responses. Include all referenced schedules. This is separate from the monitor importer. |
| Opsgenie | Schedule detail responses with `rotations`, escalation `rules` and optional overrides. Use one schedule with a separate override list, or specify `scheduleId` with each list. Simultaneous recipients share a step; offsets are converted to waits between steps. |
| Other | Select **Other / portable JSON → Load example** and adapt the format below. Use the same email or stable label everywhere a person appears. |

```json
{
  "schedules": [{
    "name": "Checkout primary",
    "timezone": "America/New_York",
    "layers": [{
      "name": "Weekly",
      "rotationType": "weekly",
      "shiftLength": 1,
      "startAt": "2026-01-05T09:00:00-05:00",
      "participants": ["alex@example.com", "sam@example.com"]
    }],
    "overrides": [{
      "type": "replace",
      "user": "pat@example.com",
      "replaces": "alex@example.com",
      "startAt": "2026-01-06T14:00:00Z",
      "endAt": "2026-01-06T18:00:00Z"
    }]
  }],
  "policies": [{
    "name": "Checkout escalation",
    "repeat": 1,
    "steps": [
      { "delayMinutes": 5, "targets": [{ "schedule": "Checkout primary" }] },
      { "delayMinutes": 10, "targets": [{ "user": "pat@example.com" }] }
    ]
  }],
  "services": [{ "name": "Checkout", "escalationPolicy": "Checkout escalation" }]
}
```

Layer `restrictions` use the same weekday numbers and wall-clock windows as the schedule
editor. `activeFrom` and `activeUntil` optionally limit coverage without resetting the
handoff order; the end is exclusive. Use ISO timestamps with an offset. For example, an
eight-hour shift uses `rotationType: "hourly"` and `shiftLength: 8`. A policy notifies
step one immediately; its delay is the time to wait **after** that step. Include every
referenced schedule and policy in the same batch, using exact names.

1. **Match responders.** Only unique email matches are preselected. Map remaining identities
   to active human responders, admins or owners. Invite missing people first. No accounts,
   roles, phone numbers, integrations, keys or team ownership are copied.
2. **Preview import.** Review the next seven days of coverage, ordered participants,
   restrictions, replacements and escalation steps. The importer rejects settings that
   would change who gets paged, such as overlapping Opsgenie rotations, team or round-robin
   targets, automatic closure or delayed initial notifications. Split or remodel those explicitly.
3. **Import setup.** A preview expires after 15 minutes. Opsvorn rechecks the same plan,
   actor, destination names and responder accounts, then creates the resources in one
   transaction. A repeated name blocks the entire import. Existing resources are never
   overwritten. Handoff and coverage notices start off, and existing monitors stay unchanged.
4. Compare actual shifts with the original calendar, verify recipients and run an isolated
   paging drill. Connect monitors and enable schedule notices only after confirming the result.

For API clients, `POST /api/v1/oncall/import/preview` takes `{source, setup}`. The `setup`
object is the normalized form: provide all three arrays, use local member UUIDs instead of
labels, supply `shiftLength`, `overrides` and `repeat`, and use `userId` and `replacesUserId`
on overrides. `source` is `pagerduty`, `datadog`, `opsgenie` or `portable`. Send the unchanged
payload plus the returned `token` to `POST /api/v1/oncall/import/apply`. Neither endpoint
accepts raw vendor exports. The audit event records the source and created resource IDs.

## Concepts

### Schedules

A schedule has a name, a description, an IANA **time zone** and up to 20 layers. Rotation times,
restrictions and handoff times are read in that zone, so daylight saving time does not move a
handoff. Optional fields:

| Field | Meaning |
| --- | --- |
| `ownerIds` | People told about coverage gaps, who can also write handoff notes. Without owners, gap notices go to every owner and admin. |
| `team` | A label shown on the schedule list and page |
| `channelIds` | Notification channels (configured at `/channels`) that get handoff reports, shift changes and gap notices |
| `handoffReports` | Write a handoff report at every shift change (default on) |
| `coverageAlerts` | Announce coverage gaps (default on) |
| `holidayCalendar` | A [holiday calendar](#holiday-calendars) for burden reports and timeline shading |
| `slackUserGroupId` | A Slack user group (`S0123ABCD`) kept in sync with who is on call |

### Layers and rotations

A layer rotates its participants: `rotationType` is `hourly`, `daily` or `weekly`, `shiftLength`
is how many of those units one shift lasts (1-365), and `startAt` is when the first participant's
first shift starts. Before `startAt` the layer has nobody.

**Restrictions** limit a layer to time windows: each one lists `daysOfWeek` (1 = Monday … 7 =
Sunday) and a `startTime`/`endTime` (`HH:MM`; `24:00` is allowed). A window whose end is not after
its start runs past midnight. Outside its windows the layer has nobody on call.

Layers are stacked: at any moment the **last** layer in the list that has someone on call decides
who it is, and earlier layers fill in the rest. A business-hours layer listed after a 24×7 layer
covers weekdays, and the 24×7 layer covers nights and weekends.

### Overrides

Overrides are applied on top of the layers for their time range:

| Type | Effect |
| --- | --- |
| `replace` with `replacesUserId` | That person is replaced by `userId` |
| `replace` without `replacesUserId` | `userId` is the only person on call |
| `add` | `userId` is on call alongside whoever the layers say |
| `remove` | `userId` is not on call |

Each override records its `source` (`manual`, `drag` (drawn on the timeline), `cover`, `swap` or
`time_off`), the swap that created it and who created it.

### Shadow layers

A layer marked `shadow` is for trainees. The people on it are never on call: they are not
escalation targets, they do not count as coverage and they are not in the final schedule. While
they shadow, they get a copy of every page the person on call for that schedule gets, through their
own contact methods and notification rules. A missed shadow page never escalates. The copies are
marked as shadow pages and are left out of burden reports.

### Templates

Templates produce ready-made layers for common rotations. The result is ordinary layer JSON, fully
editable afterwards. The new-schedule form previews a template over the next four weeks: how much
of the time is covered, the gaps and the hours per person.

| Template | Layers |
| --- | --- |
| `weekly` | One person 24×7 for a week, handing off on Monday morning |
| `daily` | A new person every day at the handoff time |
| `business-hours` | A weekday 09:00-17:00 rotation on top of a weekly after-hours rotation |
| `follow-the-sun` | Two or three hubs, each covering its daytime in UTC windows, so nobody is paged at night |
| `day-night` | A day shift 08:00-20:00 and a night shift 20:00-08:00, each rotating daily |
| `shadow` | A weekly 24×7 rotation plus a shadow layer for trainees |

`handoffTime` (`HH:MM`), `handoffDay` (1-7) and `startAt` tune when rotations hand off.
Follow-the-sun windows default to EMEA 07:00-19:00 and Americas 19:00-07:00 for two hubs, and APAC
23:00-07:00, EMEA 07:00-15:00 and Americas 15:00-23:00 for three. Each hub's layer starts at its
window's start, so a window that crosses midnight is one shift rather than two.

### Holiday calendars

Built-in calendars are computed from rules (fixed dates with weekend substitutes, nth weekdays and
Easter offsets), so they work for any year:

| Id | Calendar |
| --- | --- |
| `us` | United States (federal) |
| `uk` | United Kingdom (England & Wales) |
| `de` | Germany (nationwide) |
| `fr` | France |
| `ca` | Canada (federal) |
| `au` | Australia (national) |

Admins add custom dates under **On-call → Settings → Holiday calendars**. A date added to a
built-in calendar extends it (a company day off). A date added under any other name creates a custom
calendar. Holidays are shaded on the schedule timeline, and burden reports count weekday holiday
hours separately.

## My on-call

`/on-call` is the home for one person:

- **Status**: on call, shadowing or off, with countdowns to the end of the current shift and the
  start of the next one. Warnings appear above it: no enabled contact methods, time off during
  which you are still on call, gaps in your schedules in the next seven days and requests to you
  that expire soon.
- **Waiting for your answer**: cover and swap requests sent to you, with Accept and Decline.
- **Your upcoming shifts** for the next four weeks, overrides and swaps included. **Cover** on a
  shift asks teammates to take it.
- **Pick up a shift**: teammates' upcoming shifts you could take. They confirm.
- **Open alerts on your services**, **active incidents** and **pages to you this week**.
- **If you are paged**: the escalation chains your schedules belong to and who is in them now.
- **Handoffs** (unread reports and your draft notes), **your schedules** and **your time off**.
- 30-day stats: hours on call, pages, night pages and mean time to acknowledge.

## Swaps, covers and offers

| Kind | Meaning | When accepted |
| --- | --- | --- |
| `cover` | Someone takes (part of) my shift | The person who accepts replaces the requester for the range |
| `offer` | I take (part of) someone else's shift | The requester replaces the person asked |
| `swap` | We trade two ranges | Two overrides: each replaces the other in the other's range |

Rules:

- The requester must be on call during the range. For an offer, the person asked must be. For a
  swap, each person must be on call in their own range, and the two ranges cannot overlap.
- A cover request goes to the people you pick, or to every **available** teammate in the rotation:
  someone who is not already on call then and not on time off. Candidates are listed available
  first, then by fewest hours on call within 30 days either side of the range
  (`GET /oncall/swaps/candidates`).
- Requests can start up to 120 days ahead. A person can have only one open request for a time range
  on a schedule. Admins can ask for cover on someone else's behalf (`requesterId`).
- A request expires after 72 hours or when its (first) shift starts, whichever comes first. A request
  for a range that has already started lasts until the range ends. Expired requests are closed every
  minute, and the requester is told.
- The first person to accept wins. Accepting creates the overrides in the same transaction. A request
  is declined once everyone asked has declined, and the requester is told that they are still on call.
- The requester or an admin can cancel an open request.
- Accepted changes are announced to the requester and the schedule's channels.

## Handoff reports

At every shift change of a schedule with `handoffReports` on, Opsvorn writes down what happened during
the outgoing shift and delivers it to the incoming people and the schedule's channels. A report holds:

- who handed off to whom, the shift's range and when the incoming shift ends,
- stats: alerts, pages, night pages (22:00-07:00 in the paged person's time zone), acknowledged,
  resolved, still open, incidents and mean time to acknowledge,
- every alert of the shift, the alerts still open and the incidents that were active,
- the next seven days: coverage gaps and pending or accepted swaps,
- the outgoing person's **notes**.

The outgoing person (or a schedule owner or admin) writes notes any time before the handoff
(`PUT /oncall/handoffs/draft`, up to 5,000 characters). `GET /oncall/handoffs/preview` shows the
report as it would be sent at the next shift change. Reports are written by a loop that runs every
minute and looks back 15 minutes, so a short restart does not lose one. When an incoming person
opens a report it is marked read, and the report shows who read it.

## Time off

A person marks when they are away. Opsvorn lists every remaining non-shadow shift they would miss on
every schedule and proposes the least-loaded available teammate for each, with alternatives
(`GET /oncall/time-off/:id/proposals`). **Apply** then either:

- creates `replace` overrides directly (`mode: overrides`, admins only), and tells each teammate what
  they are covering, or
- sends cover requests (`mode: requests`): one per shift, to the picked teammate, or to every
  available teammate when nobody is picked.

Time off is also drawn on the schedule timeline, and people on time off are never proposed as cover.
Admins can add time off for someone else.

## Coverage gaps

A gap is a range of at least one minute in the next 14 days where a schedule with a rotation has
nobody on call. Every five minutes Opsvorn computes the gaps of each schedule with `coverageAlerts` on.
A new gap is announced once to the schedule's owners and channels. Gaps are matched by overlap, so a
gap that is already running is not announced again on every scan. A gap that disappears before it
starts (someone added an override) is marked resolved. A running gap that ends early is closed at
that moment. `/on-call/coverage` shows every schedule's gaps for up to 60 days and whether owners
were told.

During a gap, an escalation step that targets the schedule pages nobody from it, and the alert
moves to the next step after that step's delay.

## Burden and fairness

`/on-call/reports` (and `GET /oncall/burden`) shows who carried the pager over a period (default
the last 30 days, at most a year), per person and per schedule:

- **Hours** on call, split by each person's own time zone: business hours (09:00-18:00 on weekdays
  that are not holidays), off hours (everything else), weekend, weekday holiday and night
  (22:00-07:00) hours.
- **Pages**: distinct alerts paged to the person, attributed to the schedule they were on call for
  at the time. Night pages, off-hours pages, acknowledgements and mean time to acknowledge.
  Shadow copies are not counted.
- A **burden score**: `off hours × 1 + (weekend + holiday hours) × 1 + daytime pages × 3 +
  night pages × 10`.
- **Fairness**: Jain's index over the scores of everyone in the rotation, including people who
  carried nothing. 1.0 means perfectly even; 1/n means one person carried everything.
- **Pages per day** in the report's time zone (`tz`).

**Export CSV** downloads one row per person and schedule (`format=csv`), with the columns `user`,
`email`, `schedule`, `hours`, `business_hours`, `off_hours`, `weekend_hours`, `holiday_hours`,
`night_hours`, `shifts`, `pages`, `night_pages`, `off_hours_pages`, `acknowledged`,
`mtta_seconds` and `score`.

Sent notifications are deleted after 30 days. For older parts of a period, pages are counted from
the alert log's `notified` entries instead, which last as long as the alert.

## Push notifications and the installable app

Opsvorn is an installable web app (Add to Home Screen or Install). In **On-call → Settings → Push to
this device**, **Enable push** subscribes the browser and saves it as a `web_push` contact method
named after the device. If you use notification rules, the device is added to them with no delay.
Pages arrive as notifications with **Acknowledge** and **Open** buttons. Acknowledge posts to the
alert's signed action link, so it works without opening the app. **Send test page** checks the
device.

Push follows RFC 8030 with VAPID (RFC 8292) and `aes128gcm` encryption (RFC 8291), implemented
with `node:crypto`. The VAPID key pair is derived from the instance secret, so every instance that
shares a database signs with the same key and subscriptions survive restarts. Endpoints must use
https (or http on loopback). A subscription the push service reports as gone is turned off.

Push needs a secure context: HTTPS, or `localhost`. On iPhone and iPad, add Opsvorn to the Home
Screen first. The service worker also keeps the app shell available offline. It never caches API
requests. It is registered only in production builds.

## Slack user groups

A schedule with a `slackUserGroupId` owns a Slack user group (for example `@payments-oncall`) whose
members are always the people on call now, so mentioning the group reaches the right person. An
admin saves a bot token with the `usergroups:write` and `users:read.email` scopes under **On-call →
Settings → Slack user groups**.

Every minute Opsvorn maps the people on call to Slack users by email (`users.lookupByEmail`, cached
for six hours) and calls `usergroups.users.update` when the members change, and at least hourly.
Slack does not allow an empty user group, so when nobody is on call the previous members are kept.
People without a Slack account with their Opsvorn email are reported on the settings card. **Sync
now** forces a sync.

## Calendar feeds

**Subscribe** on a schedule's page creates a signed iCalendar URL
(`POST /schedules/:id/ical-url`) for Google Calendar, Outlook or Apple Calendar: only your shifts
(`onlyMe`, the default) or everyone's. The feed covers the last 7 days and the next 60. The link
works without signing in and is valid for five years. Anyone with the link can read the shifts.

## Notices

Swap requests, shift changes, handoff reports, time off and gap announcements are **notices**, not
pages. They go straight to a person's enabled contact methods, never through an escalation policy,
and never as phone calls or to PagerDuty or Opsgenie. SMS is used only when a person has no other
way to be reached. Notices also go to the schedule's channels where noted above. They are best
effort: a failed notice is logged and never retried.

## Background loops

All loops run on the leader instance only.

| Loop | Every | Does |
| --- | --- | --- |
| `oncall-shadow` | 15 s | Copies pages to the shadows of the schedule that was paged |
| `oncall-handoffs` | 1 min | Writes and delivers handoff reports for shift changes in the last 15 minutes |
| `oncall-swaps` | 1 min | Expires unanswered requests |
| `oncall-slack` | 1 min | Syncs Slack user groups |
| `oncall-coverage` | 5 min | Finds, announces and resolves coverage gaps |
| `oncall-push-prune` | 5 min | Turns off push subscriptions the push service rejected as gone |

## API reference

All endpoints are under `/api/v1`. The role column is the minimum role. Writes are recorded in the
audit log. Timestamps are ISO strings.

### Schedules

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/schedules` | viewer | List with who is on call now |
| GET | `/oncall` | viewer | Who is on call now on every schedule, and who is next |
| GET | `/schedules/:id` | viewer | One schedule with its overrides |
| POST | `/schedules` | admin | Create |
| PATCH | `/schedules/:id` | admin | Update |
| DELETE | `/schedules/:id` | admin | Delete |
| GET | `/schedules/:id/shifts?from&to` | viewer | Shifts per layer, final shifts, shadow shifts, gaps, overrides, swaps, holidays and time off. Defaults to the next 14 days; at most 90. |
| POST | `/schedules/:id/overrides` | responder | `{type, userId, replacesUserId?, startAt, endAt, note?, source?}` |
| DELETE | `/overrides/:id` | responder | Remove an override |
| POST | `/schedules/:id/ical-url` | viewer | `{onlyMe = true}` → `{url}` |
| GET | `/ical/:token` | none (signed token) | The iCalendar feed |

### On-call

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/oncall/me` | viewer | Everything on [My on-call](#my-on-call) |
| GET | `/oncall/swaps?scope&scheduleId&status&limit` | viewer | Requests. `scope=mine` (default) or `all`; `status` is a comma-separated list |
| GET | `/oncall/swaps/candidates?scheduleId&startAt&endAt&exclude` | viewer | Who could take a range, available and least loaded first |
| POST | `/oncall/swaps` | responder | `{scheduleId, kind, startAt, endAt, counterStartAt?, counterEndAt?, targetUserId?, candidateIds?, note?, expiresAt?, requesterId?}` |
| POST | `/oncall/swaps/:id/accept` | responder | Accept; creates the overrides |
| POST | `/oncall/swaps/:id/decline` | responder | Decline |
| POST | `/oncall/swaps/:id/cancel` | responder | Cancel (requester or admin) |
| GET | `/oncall/handoffs?scope&scheduleId&limit` | viewer | Reports. `scope=mine` (default) or `all` |
| GET | `/oncall/handoffs/preview?scheduleId` | viewer | The report for the next shift change, as it stands |
| PUT | `/oncall/handoffs/draft` | responder | `{scheduleId, notes}`: notes for the next shift change |
| GET | `/oncall/handoffs/:id` | viewer | One report |
| POST | `/oncall/handoffs/:id/read` | viewer | Mark read |
| GET | `/oncall/burden?from&to&scheduleIds&userIds&tz&format` | viewer | [Burden report](#burden-and-fairness). Ids are comma-separated; `format=csv` downloads a CSV. |
| GET | `/oncall/coverage?days` | viewer | Gaps per schedule (default 14 days, up to 60) |
| GET | `/oncall/templates` | viewer | Templates and the default follow-the-sun regions |
| POST | `/oncall/templates/preview` | viewer | `{id, params: {timezone, participants, secondary?, regions?, handoffTime?, handoffDay?, startAt?}}` → layers |
| GET | `/oncall/holidays/calendars` | viewer | Built-in and custom calendars |
| GET | `/oncall/holidays?calendar&from&to` | viewer | Holidays (`YYYY-MM-DD`; defaults to this year) |
| POST | `/oncall/holidays` | admin | `{calendar, date, name}`: add or rename a custom date |
| DELETE | `/oncall/holidays/:id` | admin | Remove a custom date |
| GET | `/oncall/time-off?userId&from&to&scope` | viewer | Time off. `scope=all` (default) or `mine` |
| POST | `/oncall/time-off` | responder | `{userId?, startAt, endAt, note?}` |
| DELETE | `/oncall/time-off/:id` | responder | Remove (the person away or an admin) |
| GET | `/oncall/time-off/:id/proposals` | viewer | Shifts to cover, with proposed teammates |
| POST | `/oncall/time-off/:id/apply` | responder | `{mode: 'overrides' \| 'requests', picks?: [{scheduleId, start, end, userId}]}` |
| GET | `/oncall/push/config` | viewer | `{publicKey, subject}` for subscribing |
| GET | `/oncall/push/subscriptions` | viewer | Your push devices |
| POST | `/oncall/push/subscriptions` | viewer | `{endpoint, keys: {p256dh, auth}, name?}`: save this device |
| DELETE | `/oncall/push/subscriptions` | viewer | `{endpoint}`: remove a device |
| POST | `/oncall/push/test` | viewer | `{endpoint?}`: send a test page |
| GET | `/oncall/slack` | admin | Slack settings (token masked) and sync status per schedule |
| PUT | `/oncall/slack` | admin | `{botToken?, apiBase?}` |
| POST | `/oncall/slack/sync` | admin | `{scheduleIds?}`: sync now |

## Web UI

| URL | Page |
| --- | --- |
| `/on-call` | My on-call |
| `/on-call/swaps?request=<id>` | Requests to you, from you and everyone's. `request` highlights one; notices link here. |
| `/on-call/handoffs` | Handoff reports: yours or all |
| `/on-call/handoffs/:id` | One report. Opening it marks it read if you are the incoming person. |
| `/on-call/time-off?id=<id>` | Time off with proposals and Apply. `id` opens one. |
| `/on-call/reports` | Burden and fairness, with CSV export |
| `/on-call/coverage` | Coverage gaps across schedules |
| `/on-call/settings` | Push to this device, holiday calendars, Slack user groups |
| `/schedules` | Schedules with who is on call now and next |
| `/schedules/:id?at=<time>` | Timeline, on call now, next up and upcoming shifts. `at` (an ISO time or `YYYY-MM-DD`) opens the timeline there. |

The schedule timeline shows a day, a week, two weeks or a month, in your time or the schedule's
zone. Its rows are: **On call** (the final schedule), cover requests, overrides, each layer (the
winning layer first; shadow layers are marked), holidays and time off. Gaps are shaded across every
row. Responders drag across the On call row to draw an override: it replaces whoever is on call
then, or adds someone during a gap.

## Data model

New columns on `schedules`: `owner_ids`, `team`, `channel_ids`, `handoff_reports`,
`coverage_alerts`, `holiday_calendar` and `slack_user_group_id`. New columns on
`schedule_overrides`: `source`, `swap_id` and `created_by`. Layers (including `shadow`) live in the
existing `layers` JSON column.

| Table | Holds |
| --- | --- |
| `oncall_swaps` | Cover, swap and offer requests: kind, status (`requested`, `accepted`, `declined`, `expired`, `cancelled`), ranges, candidates, who declined, expiry and the overrides an acceptance created |
| `oncall_handoffs` | Handoff reports and drafts, unique per schedule and shift change, with notes and read receipts |
| `oncall_time_off` | Time off per person, with when cover was arranged |
| `oncall_holidays` | Custom holiday dates, unique per calendar and date |
| `oncall_coverage_gaps` | Gaps that were found, with when they were announced and resolved |
| `oncall_slack_sync` | Per schedule: the Slack user group, its last members, last sync and error |

The Slack bot token is stored in the `oncall_slack` setting.

## Dev data

```sh
PORT=4012 pnpm --filter @opsvorn/server exec tsx scripts/dev-oncall.ts
```

This starts Opsvorn on an in-memory database with the demo team and a realistic on-call setup: five
weeks of rotation history, four weeks of pages, handoff reports with notes, a trainee (Alan)
shadowing Payments, a follow-the-sun database rotation, a covered shift, an open swap request, time
off with cover requests, a company holiday and an upcoming coverage gap. Sign in as
`dev@example.com` (Ada Lovelace, the owner), or as `grace@example.com` (admin, New York),
`alan@example.com` (London) or `katherine@example.com` (Chicago). Every password is
`opsvorn-dev-pass`. `HOST` defaults to `127.0.0.1`. Nothing is written to disk.

`pnpm demo` includes the same on-call data (`scripts/demo-oncall.ts`) in the full demo workspace.
It builds on the core demo's people and its "Platform primary" and "Payments primary" schedules.

## Known limitations

- A handoff report written after the fact (the server was down at the shift change) shows alerts'
  current status, not their status at the handoff.
- Burden periods older than 29 days read pages from the alert log, which scans the alert log
  without a time index. In that older range, a person who was both a shadow and a real target of the
  same alert is not counted.
- Push endpoints may use http on loopback addresses, and like webhooks they are not checked against
  private network addresses.
- Slack sync needs every on-call person's Slack email to match their Opsvorn email.
- Calendar feed links cannot be revoked one by one. Rotating the instance secret revokes them all.
