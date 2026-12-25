# Session Replay

Session Replay shows what a user saw. The RUM SDK loads a small recorder (14 KB, 6.5 KB gzipped, no
dependencies) for the sessions you choose to record. The recorder captures the page as a DOM snapshot
followed by every change: mutations, mouse moves, clicks, scrolls, form input, focus, resizes,
stylesheet changes, and console warnings and errors. Opsvorn rebuilds the page in a sandboxed player.
Next to the recording it shows the session's RUM events, console output and network requests. Each
request links to its backend trace and logs. A click on **Pay** that fails with a 500 therefore leads
straight to the server span that failed.

Privacy is enforced twice. The browser masks text, form values and images before anything leaves
the page. The server applies each application's minimum privacy level again, so a misconfigured page
cannot store more than an admin allows. Payment card numbers are scrubbed everywhere.

The same recordings produce **click and scroll heatmaps** for every view. They also produce
**frustration signals**: rage clicks (repeated clicks on one element) and dead clicks (clicks that
change nothing).

| Piece | Where |
| --- | --- |
| Recorder (`OpsvornReplay`) | `apps/server/src/telemetry/replay/sdk/opsvorn-replay.js`, minified and served by `telemetry/replay/sdk.ts` |
| Loading, sampling and the recording API in the RUM SDK | `apps/server/src/telemetry/rum/sdk/opsvorn-rum.js` |
| Public intake (`POST /rum/v1/replay`, `GET /rum/v1/replay.js`) and HTTP API (`/api/v1/replay/*`) | `apps/server/src/api/replay.ts` (`replayRootRoutes`, `replayRoutes`) |
| Segment validation and server-side privacy | `telemetry/replay/wire.ts` |
| Ingest: segments, session index, interactions for heatmaps | `telemetry/replay/ingest.ts` |
| Queries: list, detail, segments, lookup, heatmaps | `telemetry/replay/query.ts` |
| Per-application settings | `telemetry/replay/settings.ts` |
| Retention | `telemetry/replay/retention.ts`, `runtime.ts` |
| Format and types shared with the web UI (`@shared/replay`) | `apps/server/src/shared/replay.ts` |
| Player engine shared with the web UI and tests (`@shared/replay-player`) | `apps/server/src/shared/replay-player.ts` |
| Web UI (`/rum/replay/*`) | `apps/web/src/pages/rum/replay/` |
| Demo data and dev server | `apps/server/scripts/demo-replay.ts`, `scripts/replay-demo/`, `scripts/dev-replay.ts` |
| Tests | `apps/server/test/replay-unit.test.ts`, `replay-recorder.test.ts`, `replay.test.ts`, `replay-demo.test.ts` (helpers in `replay-dom.ts`) |

Session Replay builds on [Real User Monitoring](rum.md). Set up a RUM application first.

## Quick start

1. Install the RUM SDK on your site ([RUM quick start](rum.md#quick-start)).
2. Add `sessionReplaySampleRate` to `OpsvornRum.init`. It is the percentage of RUM sessions to record:

   ```html
   <script src="https://opsvorn.example.com/rum/v1/sdk.js"></script>
   <script>
     OpsvornRum.init({
       token: 'vrc_…',
       service: 'shop-web',
       env: 'prod',
       sessionSampleRate: 100,
       sessionReplaySampleRate: 20, // record one session in five
       defaultPrivacyLevel: 'mask-user-input',
     });
   </script>
   ```

3. Browse the site. Within a few seconds the session appears under **RUM → Replay**. A **Play** button
   appears on its RUM session page, its views and its errors.

You do not add a second script tag. The SDK loads `/rum/v1/replay.js` itself, and only in sessions
sampled for replay. Pages of other sessions never download the recorder.

## Recording

### Options

These are `OpsvornRum.init` options, next to the [RUM options](rum.md#options).

| Option | Default | Notes |
| --- | --- | --- |
| `sessionReplaySampleRate` | `0` | Percentage of sampled RUM sessions that are recorded (0-100). The choice is made per session id, so every tab and view of a session agrees. With the default of `0`, nothing is recorded. |
| `defaultPrivacyLevel` | `mask-user-input` | `allow`, `mask-user-input` or `mask`. See [Privacy](#privacy). |
| `startSessionReplayRecordingManually` | `false` | Records nothing until `startSessionReplayRecording()` is called. Sampling still applies. |
| `replayScriptUrl` | `replay.js` next to the events endpoint | Where to load the recorder from, for example from your own CDN. |
| `replayEndpoint` | `replay` next to the events endpoint | The intake URL. Needed only when `endpoint` does not end in `/events`. The token is appended when missing. |

The application's settings can lower the share recorded and raise the privacy level on the server
side (see [Settings](#settings)). The SDK cannot override them.

### API

```js
// With startSessionReplayRecordingManually: start recording this session (if it is sampled).
// Also resumes recording after stopSessionReplayRecording().
OpsvornRum.startSessionReplayRecording();

// Record this session even if it was not sampled for replay, e.g. after the user opts into support.
OpsvornRum.startSessionReplayRecording({ force: true });

// Stop recording. The RUM session continues.
OpsvornRum.stopSessionReplayRecording();
```

`force` bypasses `sessionReplaySampleRate` only. The session must still be sampled by
`sessionSampleRate`, and the application's maximum sample rate and **Accept recordings** setting still
apply. The recorder exposes `window.OpsvornReplay` (`{ version, attach }`) once it has loaded.

### What it records

- **A full snapshot at the start of every view.** The snapshot holds the document's nodes with their
  attributes, inline styles and the text of same-origin stylesheets. Constructed (adopted) stylesheets
  and open shadow roots are included. The recorder takes a new snapshot when a hidden tab comes back,
  so the player can follow a user across tabs. Single-page navigations start new views as in RUM, and
  each one gets a snapshot.
- **Every change after that.** DOM mutations (added and removed nodes, attributes, text), form input,
  checkbox and select state, scrolls of the page and of scrollable elements, and focus changes. Mouse
  and touch moves are sampled every 50 ms. The recorder also captures clicks, viewport resizes,
  visibility changes, CSSOM rule changes (`insertRule`, `deleteRule`) and adopted stylesheet changes.
- **Console warnings and errors**, up to 500 characters each.
- **Frustration signals.** A rage click is three or more clicks on one element within one second. A dead
  click is a click on a clickable element (link, button, `role=button` and similar) after which nothing
  happens for a second: no mutation, scroll, input or navigation. Clicks on form fields, labels and
  media never count as dead.

The recorder never records the contents of `<script>`, `<noscript>` or `<template>` elements, or
event handler attributes (`onclick`…). Iframes, canvases, `<object>` and `<embed>` elements become
placeholders of the same size. Images, fonts and cross-origin stylesheets are not copied: the player
loads them from your site, so they must stay reachable.

### Transport

The recorder buffers records and sends a **segment** every five seconds, or sooner when 300 KB of
records are waiting. Each segment is gzip-compressed with `CompressionStream` where the browser has
it. It is posted with `fetch`, without a `Content-Type` header, so no CORS preflight is needed. When
the page is hidden or unloads, the remaining records go out uncompressed with `sendBeacon`, split
into pieces under 64 KB. Bodies over 64 KB are posted without `keepalive`.

When the intake answers `stop: true` (recording disabled, the session not sampled, the session over
its size cap, or an invalid token), the recorder stops for the rest of the session. It remembers this
in `localStorage` (`_opsvorn_replay_stop`), so other tabs and page loads of that session stop too.

Every entry point is guarded, so the recorder never throws into the page. It needs a browser with
`MutationObserver`, `WeakMap` and `WeakSet` (every browser the RUM SDK supports).

## Privacy

Masking happens in the browser, before anything is sent.

| Level | What is recorded |
| --- | --- |
| `allow` | Text as shown. Form values are still masked when they look sensitive (passwords, card fields, one-time codes). |
| `mask-user-input` (default) | Text as shown. Every form value and editable content is masked. |
| `mask` | All text, form values and images are masked. Only the layout and interactions are recorded. |

Masked text keeps its length and spaces, with every other character replaced by `x`, so the layout is
kept. Masked form values become asterisks (at most 50). Masked images become placeholders of the
same size.

**Per element.** `data-opsvorn-privacy` sets the level of an element and everything inside it, and
overrides the page's level in both directions:

```html
<div data-opsvorn-privacy="mask">Account balance: $12,340</div>
<section data-opsvorn-privacy="allow">Public product description</section>
<aside data-opsvorn-privacy="hide">Never recorded at all</aside>
```

`hide` records an empty block of the element's size instead of its content. Input inside a hidden
element is not recorded. A click inside it is recorded as a click on the block, so heatmaps still
count it without telling what was clicked.

**Always masked, at every level.**

- Values of password fields, and of fields whose name, id, `autocomplete`, placeholder or
  `aria-label` suggests a secret: card numbers, CVC, IBAN, SSN, PIN, one-time codes and tokens. They
  are recorded as `***`, or as empty when the field is empty.
- Payment card numbers (13-19 digits passing the Luhn check) in any text, attribute, URL or console
  message. The browser masks them, and the server scrubs them again.
- Secret URL parameters (`token`, `password`, `api_key`, `session`, `code`, `sig`… as in the RUM SDK).

**On the server.** Each application has a **minimum privacy level** (default `mask-user-input`). The
intake masks segments recorded with a weaker level before storing them. A page that sends `allow`
while the minimum is `mask` is stored fully masked. To store `allow` recordings, an admin sets the
application's minimum to **Allow**.

**In the player.** Recordings are untrusted input: anyone holding an application's client token can
send segments. The player therefore turns scripts into comments, and iframes, objects and embeds into
placeholders. It drops event handler attributes, `javascript:` and `blob:` URLs, `srcdoc`,
`<base href>`, the URLs of links other than stylesheets (prefetches, preloads) and `http-equiv`. It renders into an iframe sandboxed without
`allow-scripts`, so nothing in a recording can run.

## Intake

`POST /rum/v1/replay` takes one segment per request. It uses the same client token as the RUM events
intake, in the query string (`?token=vrc_…`) or the `X-Opsvorn-RUM-Token` header. Requests from a
browser must come from one of the application's allowed origins, and CORS headers are set as for RUM
events. Bodies may be gzip-compressed, with or without a `Content-Encoding` header (gzip is detected
from its first bytes); `deflate`, `br` and `zstd` work with the header.

| Response | When |
| --- | --- |
| `202 {"ok": true, "stored": true}` | The segment was stored. |
| `202 {"ok": true, "stored": false, "reason": "duplicate"}` | The same page and sequence number were already stored (a retry). |
| `202 {"ok": true, "stored": false, "stop": true, "reason": …}` | Recording is disabled for the application, the session is not sampled for replay, or the session is over its size cap. The recorder stops. |
| `202 {"ok": true, "stored": false, "reason": "Segment is too old"}` | Every record is older than six hours, after clock-skew correction. |
| `400 {"error": "Invalid segment: <path>: <problem>"}` | The envelope is malformed or no record is valid. |
| `401 {"error": …, "stop": true}` | The token is missing, invalid or revoked. |
| `403 {"error": …, "stop": true}` | The request's `Origin` is not allowed for the application. |
| `413`, `415` | The body is over 2 MB as sent or 16 MB decompressed, or uses an unsupported encoding. |
| `429` with `Retry-After` | The application sent more than `OPSVORN_REPLAY_RATE_LIMIT_KB` per second. |

`GET /rum/v1/replay.js` serves the minified recorder with an `ETag`, one hour of caching and
`Access-Control-Allow-Origin: *`.

Synthetic browser checks (the Opsvorn Synthetics user agent) are recorded whenever
`sessionReplaySampleRate` is above 0, whatever the rate and the application's maximum sample rate,
so a failed browser check can be replayed. They are hidden from the replay list by default.

### Wire format

The body is JSON (types in `@shared/replay`: `ReplaySegmentEnvelope`, `ReplayRecord`):

```json
{
  "v": 1,
  "session": "f3c1d2e4a5b6c7d8",
  "view": "2b9e7c41d0aa4f17",
  "page": "9f2c4e1ab7d03e55",
  "seq": 0,
  "from": 1765630000000,
  "to": 1765630004800,
  "url": "https://shop.example.com/cart",
  "w": 1440,
  "h": 900,
  "privacy": "mask-user-input",
  "sdk": "1.0.0",
  "sent_at": 1765630005000,
  "records": [
    { "t": 1765630000000, "k": "meta", "href": "https://shop.example.com/cart", "w": 1440, "h": 900 },
    { "t": 1765630000000, "k": "full", "node": { "id": 1, "ty": 0, "c": [] }, "sx": 0, "sy": 0 },
    { "t": 1765630002100, "k": "click", "id": 42, "x": 610, "y": 388 }
  ]
}
```

`session` and `view` are the RUM session and view ids. `page` identifies one page load (one tab), so
tabs of one session never mix, and `seq` numbers its segments. `sent_at` is the browser's clock when
the segment was sent: the intake shifts every timestamp by the difference with its own clock. Records
of unknown kinds and malformed records are dropped, and the rest are sorted by time. The difference
includes the upload time, so consecutive segments of a page can overlap by a few milliseconds: the
player and heatmaps apply a page's segments in `seq` order and never move a change before the one
recorded ahead of it.

| Kind | Record |
| --- | --- |
| `meta` | A view or a tab coming back into view: URL and viewport. |
| `full` | A full snapshot: the serialized document and the scroll position. |
| `mut` | DOM mutations: added nodes, removed node ids, attribute and text changes. |
| `move` | Pointer positions, `[x, y, ms after t]`. |
| `click`, `dead` | A click, and a click that changed nothing, with the element id and position. |
| `scroll` | A scroll position of the page or of an element. |
| `input` | A form field's value or checked state (masked as described above). |
| `vp`, `vis` | A viewport resize, and a visibility change. |
| `css`, `adopt` | A CSSOM rule change, and a change of adopted stylesheets. |
| `focus` | Keyboard focus moved to an element, or left the page's elements. |
| `log` | A console warning or error. |

Serialized nodes have an `id`, a type `ty` (0 document, 1 doctype, 2 element, 3 text, 5 shadow root),
and a name, attributes and children as appropriate. Mutations refer to nodes by these ids.

## Data model

| Table | Holds |
| --- | --- |
| `replay_segments` | One row per segment: application, session, page, sequence number, view, URL and route, time span, record count, whether it starts with a full snapshot, raw and stored size, and the records as gzip-compressed JSON (`bytea`). |
| `replay_sessions` | The per-session index: start and end, segment and record counts, stored bytes, views (at most 200), click, dead click, rage click, input and console error counts, first URL, viewport, privacy level (the strictest received) and recorder version. |
| `replay_interactions` | Clicks, dead clicks, rage clicks and deepest scroll per view, with the route, target selector, position and viewport, used by heatmaps. At most 500 per segment. |
| `replay_settings` | Per application: recording on or off, the maximum sample rate and the minimum privacy level. |

Every table references the RUM application, and deleting an application deletes its recordings. The
list joins `replay_sessions` with RUM sessions for the user, browser, device, country, errors and
frustration signals, so these filters work once the RUM events have arrived.

## API reference

All routes are under `/api/v1/replay`. Reads need the viewer role. Deleting a recording and changing
settings need the admin role, and both are recorded in the audit log. Times are epoch milliseconds.
`from` and `to` default to the last seven days, and a range covers at most 90 days.

| Method and path | Returns |
| --- | --- |
| `GET /sessions` | `{ replays, total, stats }`. Filters: `app`, `query` (a session id, or part of a user id, name, e-mail or the first URL), `hasErrors`, `hasFrustration`, `minDurationMs`, `maxDurationMs`, `browser`, `os`, `device`, `country`, `env`, `version`, `route` (or `view`), `synthetics` (`exclude` by default, `include`, `only`), `from`, `to`. `sort`: `recent` (default), `oldest`, `duration`, `errors`, `frustration`, `activity`. `limit` ≤ 200 (default 50), `offset`. `stats` has the totals of the whole filtered set. |
| `GET /sessions/:id?app=` | `{ replay, segments }`: the session's summary and its segment index. `app` picks the application when two share a session id. |
| `GET /sessions/:id/segments?app=&cursor=` | `{ segments, next }`: decompressed segments in playback order, at least one and about 8 MB per page. Pass `next` as `cursor` until it is `null`. |
| `DELETE /sessions/:id?app=` | Admin only. Deletes the recording (the RUM session stays). |
| `GET /lookup?sessions=a,b&app=` | `{ replays }`: which of up to 500 session ids have a recording, with its application and time span. The RUM pages use it for their Play buttons. |
| `GET /heatmaps?app=&device=` | `{ views }`: routes with clicks, dead clicks, rage clicks and recorded sessions. `app` is required. |
| `GET /heatmap?app=&route=&device=` | Click points with their kind and target, the most clicked targets, scroll reach (the share of visits reaching each tenth of the page) and a recent recorded visit to draw them on: of the 25 latest, preferably one from the device type most clicks came from, the one with the most clicks on the page. |
| `GET /settings` | `{ apps, recorder }`: each application's settings with its last 30 days of usage, and the recorder's version, size and URL. |
| `PUT /settings/:appId` | Admin only. Updates `{ enabled?, sampleRate?, minPrivacy? }` and returns the application's settings. |

Invalid parameters return `400 {"error": "<param>: <problem>"}`. The response types are in
`@shared/replay` (`ReplaySessionList`, `ReplaySessionDetail`, `ReplaySegmentsResponse`,
`ReplayLookup`, `ReplayHeatmap`, `ReplaySettings`).

Examples, with an API key in `$OPSVORN_TOKEN`:

```sh
# Recordings of the last day with errors, longest first
curl -s "https://opsvorn.example.com/api/v1/replay/sessions?hasErrors=true&sort=duration&from=$(($(date +%s) - 86400))000" \
  -H "Authorization: Bearer $OPSVORN_TOKEN"

# Every segment of one recording
cursor=""
while :; do
  page=$(curl -s "https://opsvorn.example.com/api/v1/replay/sessions/f3c1d2e4a5b6c7d8/segments?cursor=$cursor" \
    -H "Authorization: Bearer $OPSVORN_TOKEN")
  echo "$page" | jq -c '.segments[] | {seq, url, records: (.records | length)}'
  cursor=$(echo "$page" | jq -r '.next // empty')
  [ -z "$cursor" ] && break
done

# The click heatmap of the cart page on phones
curl -s -G "https://opsvorn.example.com/api/v1/replay/heatmap" --data-urlencode "app=$APP_ID" \
  --data-urlencode "route=/cart" --data-urlencode "device=mobile" \
  -H "Authorization: Bearer $OPSVORN_TOKEN" | jq '{sessions, targets: .targets[:5], scrollReach}'

# Record at most a quarter of sessions, and never store unmasked text
curl -s -X PUT "https://opsvorn.example.com/api/v1/replay/settings/$APP_ID" \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"enabled": true, "sampleRate": 25, "minPrivacy": "mask"}'

# Delete a recording (admin)
curl -s -X DELETE "https://opsvorn.example.com/api/v1/replay/sessions/f3c1d2e4a5b6c7d8" \
  -H "Authorization: Bearer $OPSVORN_TOKEN"
```

## Web UI

**Replay** is a tab of the RUM section. Filters, the time range and the playhead live in the URL, so
every view can be shared.

- **Replays** (`/rum/replay`). Recorded sessions with the user, start time, duration, views,
  activity (clicks and inputs), errors, frustration signals, browser and device, size and
  application. Sessions still recording are marked **Live**. Search by user, e-mail, URL or session
  id, narrow to sessions **With errors** or **With frustration** or by minimum duration, and sort the
  list. The RUM filters (application, environment, version, view, browser, OS, device, country and
  synthetic sessions) apply too. Totals at the top cover the filtered set: recordings, how many have
  errors (with their share) and frustration signals, the average duration and the stored size.
- **Player** (`/rum/replay/:id?app=&at=&view=&paused=1`). The page rebuilt at its recorded size and
  scaled to fit, with the cursor, its trail, click ripples (amber for dead clicks, red for rage
  clicks) and the focused field. The scrubber marks errors, rage clicks, dead clicks and warnings, and
  shows a preview of the URL and time under the pointer. Controls: play and pause (space or `k`), back
  and forward five seconds (arrows or `j` and `l`), speeds 1×, 2×, 4× and 8×, **Skip inactivity** (gaps
  over five seconds without activity, on by default), full screen, and **Share at 0:42**, which copies
  a link to the current moment. Next to the player:
  - **Events**: the session's views, actions, frustration signals, errors and long tasks from RUM,
    plus the recording's dead clicks and tab switches. Without RUM events, the recording's own views,
    clicks and typing are listed instead. The list follows the playhead, and a click on a row seeks to
    it. Errors expand to their stack, their error issue and, with a trace id, **View backend trace**
    and **View logs**.
  - **Console**: warnings and errors as logged.
  - **Network**: requests and resources with method, status and duration, filtered to **API** calls or
    **Failed** ones. A request expands to its URL, size and trace id, with **View backend trace** and
    **View logs**.
  - **Inspect**: the DOM tree at the playhead with the selected element's attributes, box and computed
    styles. **Pick an element** selects one by pointing at it in the player.

  The header shows the user, application, start time, duration, browser and device, country, views
  and clicks, privacy level and stored size. Its buttons are **Session timeline** (the RUM session),
  **Share at 0:42** and, for admins, **Delete**.
- **Heatmaps** (`/rum/replay/heatmaps?app=&view=&device=`). Recorded views with their clicks and
  frustration, per application and device (desktop, tablet, mobile). A view's click map is drawn over
  a recent recording of the page (the busiest of the latest visits, so a cart shows items rather than
  the empty state, from the device type most clicks came from, so desktop clicks are not drawn on a
  phone layout), with toggles for clicks, dead clicks and rage clicks. **Scroll
  depth** shades the page by the share of visits that scrolled that far. The most clicked elements
  are listed beside it, and hovering one highlights it on the page. Hovering the page shows the clicks
  on the element under the pointer.
- **Settings** (`/rum/replay?settings=1`, admins). Per application: **Accept recordings**, the
  maximum share of sessions recorded, the minimum privacy level, and the last 30 days of usage, with
  the SDK options to turn recording on.

**Play buttons in RUM.** A recorded RUM session has **Play replay** in its header, **Play view** on
each view, and **Replay this moment** on each error, which starts five seconds before it. The session
list marks recorded sessions with **Replay**. An error's page has **Replay the error** for its sample
and **Replay** on each recorded occurrence. The Views page links each route to its **Heatmap**.

Other features can link to a recording with `replayHref(sessionId, { appId, at, viewId })` from
`@shared/replay`. It builds `/rum/replay/<id>?app=<app>&at=<epoch ms>&view=<view id>`.

## Settings

Each RUM application has replay settings, editable by admins under **Settings** or with
`PUT /api/v1/replay/settings/:appId`:

| Setting | Default | |
| --- | --- | --- |
| Accept recordings (`enabled`) | on | When off, the intake refuses segments and tells recorders to stop. |
| Maximum sample rate (`sampleRate`) | `100` | An upper bound on the share of RUM sessions recorded, applied by the intake whatever the SDK's `sessionReplaySampleRate` says. The choice is per session id, so a session is either recorded whole or not at all. |
| Minimum privacy (`minPrivacy`) | `mask-user-input` | Segments recorded with a weaker level are masked to this level before they are stored. |

## Retention

A leader-only loop deletes recordings older than `OPSVORN_REPLAY_RETENTION_DAYS` (default 30) every
five minutes. It deletes segments in batches of 500 and interactions in batches of 5,000 for at most
20 seconds per run, then removes the session index rows of recordings that ended before the cutoff.

| Environment variable | Default | |
| --- | --- | --- |
| `OPSVORN_REPLAY_RETENTION_DAYS` | `30` | Days of recordings kept (1-3650). |
| `OPSVORN_REPLAY_RATE_LIMIT_KB` | `4096` | KB of recording per second accepted per application, with bursts up to ten times that. |

## Limits

| Limit | Value |
| --- | --- |
| Intake body | 2 MB as sent, 16 MB decompressed |
| Records per segment | 20,000 |
| Stored recording per session | 64 MB compressed; the recorder is then told to stop |
| Segment age, after clock correction | 6 hours |
| Heatmap interactions per segment | 500 |
| Segments page | about 8 MB decompressed, at least one segment |
| Console message | 500 characters |
| Views per session index | 200 |
| Node depth | 500 levels (deeper nodes are not recorded) |
| Read range | 90 days |

## Development

```sh
pnpm --filter @opsvorn/server exec tsx scripts/dev-replay.ts
```

This starts Opsvorn in memory on port 4019 with the "Acme Shop" RUM application and two days of
recordings. They are generated by simulating shoppers on the real shop pages, laid out with element
positions measured in Chromium. One shopper, Maya, rage-clicks **Checkout** while the payment
provider times out. Another hits **Apply coupon**, which does nothing (dead clicks), and a third
waits on a slow search on a phone. Synthetic browser checks are recorded too, and a new visitor
arrives every couple of minutes.

The script also serves the Acme shop itself, instrumented with the real RUM SDK and recorder at a
100% replay sample rate. Headless Chromium browses it at startup on a desktop and a phone, so real
recordings arrive within seconds. Open the printed shop URL and find your own visit under **Replays**.
Sign in as `dev@example.com` / `opsvorn-dev-pass`. Nothing is written to disk.

| Variable | Default | |
| --- | --- | --- |
| `PORT`, `HOST` | `4019`, `127.0.0.1` | Where Opsvorn listens. |
| `REPLAY_VISITS` | `25` | Generated visitors besides the story's (0-200). |
| `REPLAY_BROWSERS` | | `0` skips the headless browser visits. |

`pnpm demo` includes the same recordings (the `replay` part of the demo). The simulator lives in
`scripts/replay-demo/`. If the shop's pages change, re-measure their layout with
`pnpm --filter @opsvorn/server exec tsx scripts/replay-demo/measure-layout.ts`, which rewrites
`layout.json`.

The tests need no browser. `replay-recorder.test.ts` runs the recorder in a Node VM against the
small fake DOM of `test/replay-dom.ts` and checks what it sends against the intake's parser and the
player. `replay-unit.test.ts` covers the wire format, server-side privacy and the player engine, and
`replay.test.ts` the intake and API against an in-memory database. Run them with
`pnpm --filter @opsvorn/server exec vitest run test/replay`.

## Known limitations

- **Closed shadow roots, iframes, canvases and video frames are not recorded.** Iframes and canvases
  are shown as placeholders of the same size. Open shadow roots and adopted stylesheets are recorded.
- **Some changes are not seen by the recorder.** A field value set by a script (`input.value = …`)
  without an input event is recorded with the next snapshot only. Changes to `data-opsvorn-privacy`
  after an element was recorded take effect from the next view. Adopted stylesheet changes are noticed
  within five seconds.
- **Assets load from your site.** Images, fonts and cross-origin stylesheets are fetched by the player
  when a recording is watched. If they have changed or been removed since, the replay shows today's
  version or nothing.
- **Rage clicks are counted per segment.** A burst of clicks split across two segments may count as
  two shorter bursts.
- **Heatmaps are approximate on responsive pages.** Clicks from different viewport widths are scaled
  to the background recording's width, which is exact only for centred or fluid layouts. Pages that
  size elements in `vh` units may misplace clicks below the first screen.
- **The synthetics filter needs the RUM session.** Recordings are marked synthetic through their RUM
  session. A recording whose RUM events never arrived counts as a real user.
- **Uncaught errors are not console records.** They appear in the Events panel from RUM, not in the
  Console panel.
- **Retention trims whole segments from the start.** A recording that spans the cutoff keeps its later
  segments. The player starts from the first one that has a full snapshot.
