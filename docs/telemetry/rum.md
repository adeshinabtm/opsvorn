# Real User Monitoring

Real User Monitoring (RUM) measures what real visitors experience in your web app. A small script
(13 KB, 6.5 KB gzipped, no dependencies) reports page views with their **Core Web Vitals**,
JavaScript errors, API calls and static resources, clicks, long tasks and **frustration signals**.
Events are grouped into user **sessions**. RUM completes the end-to-end picture: synthetic checks
test the site from outside, RUM shows what real browsers see, and API calls carry a W3C
`traceparent` header. A slow page load or a failed fetch therefore links straight to the backend
trace and its logs.

Every event also feeds the `rum.*` metrics, so dashboards, query monitors and SLOs work on browser
data with no extra setup. [Session Replay](replay.md) records what users saw in a share of these
sessions, with click and scroll heatmaps.

| Piece | Where |
| --- | --- |
| Browser SDK (`OpsvornRum`) | `apps/server/src/telemetry/rum/sdk/opsvorn-rum.js`, minified and served by `telemetry/rum/sdk.ts` |
| Public intake and SDK routes (`/rum/v1/*`) | `apps/server/src/api/rum.ts` (`rumIntakeRoutes`), `telemetry/rum/cors.ts`, `ratelimit.ts`, wire format in `wire.ts` |
| Ingest: sessions, views, error issues, derived metrics | `telemetry/rum/ingest.ts`, `fingerprint.ts`, `ua.ts` |
| Applications and client tokens | `telemetry/rum/apps.ts` |
| Queries (performance, views, breakdowns, facets, issues, sessions, resources, trace links) | `telemetry/rum/query.ts` |
| Retention | `telemetry/rum/retention.ts`, `runtime.ts` |
| HTTP API (`/api/v1/rum/*`) | `apps/server/src/api/rum.ts` (`rumRoutes`) |
| Types and helpers shared with the web UI (`@shared/rum`) | `apps/server/src/shared/rum.ts` |
| Web UI (`/rum/*`) | `apps/web/src/pages/rum/` |
| Dev server with an instrumented demo shop | `apps/server/scripts/dev-rum.ts`, `apps/server/scripts/rum-demo/` |
| Tests | `apps/server/test/rum-unit.test.ts`, `rum-intake.test.ts`, `rum-api.test.ts` |

## Quick start

1. Open **RUM → Applications** and create an application. Give it a name, the `service` and `env`
   its events are tagged with, the origins allowed to send events, and the API origins that should
   receive trace headers.
2. Paste the snippet into the `<head>` of every page, before your other scripts, so errors thrown
   during start-up are captured:

   ```html
   <script src="https://opsvorn.example.com/rum/v1/sdk.js"></script>
   <script>
     OpsvornRum.init({
       token: 'vrc_…',
       service: 'shop-web',
       env: 'prod',
       version: '1.4.2', // your release
       traceOrigins: ['https://api.example.com'],
       sessionSampleRate: 100,
     });
   </script>
   ```

3. Load a page. The application changes from **Waiting for first event…** to **Receiving data**
   within seconds.

Single-page apps need nothing else. History API navigations (`pushState`, `replaceState`,
back/forward) and hash routes (`#/…`) start new views. A change of the query string alone (filters,
paging) does not. Set `version` to your release so errors and vitals can be compared across
deploys.

The Applications page shows ready-made variants of the snippet with the app's token filled in:

- **React.** Errors caught by error boundaries never reach `window.onerror`. With React 19, pass
  `onCaughtError` to `createRoot` and call `OpsvornRum.addError(error, { componentStack })`. With
  React 18, call it from the boundary's `componentDidCatch`.
- **Vue and Nuxt.** `app.config.errorHandler` swallows component errors, so forward them with
  `OpsvornRum.addError(err, { info })`. In Nuxt, add the script tags with `useHead` and report errors
  from a `vue:error` hook.
- **Next.js.** Load the script with `next/script` (`strategy="afterInteractive"`) in a client
  component rendered by the root layout, and call `OpsvornRum.init` in its `onLoad`. Pass `endpoint`,
  because Next.js loads the script itself.
- **ES module.** `/rum/v1/sdk.mjs` is an ES module whose default export is the same API. Import it
  straight from Opsvorn in a `<script type="module">`, or vendor it into your source tree (`curl -o
  src/opsvorn-rum.mjs https://opsvorn.example.com/rum/v1/sdk.mjs`). A bundled copy cannot infer Opsvorn's
  URL from its own, so pass `endpoint: 'https://opsvorn.example.com/rum/v1/events'`.

There is no npm package. For TypeScript, declare the global once:
`declare interface Window { OpsvornRum?: { init(o: object): void; setUser(u: object): void; addError(e: unknown, a?: object): void } }`.

## The browser SDK

### Options

| Option | Default | Notes |
| --- | --- | --- |
| `token` | required | The application's client token (`vrc_…`). Without it `init` does nothing. |
| `endpoint` | `events` next to the script URL | The intake URL. Required when the SDK is bundled or served from another path. |
| `service`, `env`, `version` | the app's service and env | Tags on every session, event and metric. `version` is your release. |
| `traceOrigins` | `[]` | Where to send `traceparent` headers (see [Linking to backend traces](#linking-to-backend-traces)). |
| `sessionSampleRate` | `100` | Percentage of sessions kept (0-100). |
| `trackViewsManually` | `false` | Only `startView` starts views; history changes are ignored. |
| `trackResources` | `true` | Record API calls and static resources. Network errors and trace headers stay on when `false`. |
| `trackLongTasks` | `true` | Record main-thread tasks over 50 ms. |
| `captureConsoleErrors` | `false` | Report `console.error` calls as errors with source `console`. |
| `beforeSend(event)` | none | Called with each event before it is queued. Edit it in place, or return `false` to drop it. |

`init` runs once; later calls are ignored. Every entry point (the public API, listeners, observers,
timers and the patched `fetch`, `XMLHttpRequest` and `history`) is guarded, so the SDK never throws
into the page. It needs an ES2019 browser: Chrome and Edge 79+, Firefox 58+, Safari 11.1+. The ES
module also uses `globalThis`, which needs Firefox 65+ and Safari 12.1+.

Session Replay adds `sessionReplaySampleRate`, `defaultPrivacyLevel`,
`startSessionReplayRecordingManually`, `replayScriptUrl` and `replayEndpoint`, and the
`startSessionReplayRecording()` and `stopSessionReplayRecording()` methods. See
[Session Replay](replay.md#recording).

### API

```js
// Identify the user after sign-in, and clear it on sign-out.
OpsvornRum.setUser({ id: 'u_123', name: 'Ada Lovelace', email: 'ada@example.com' });
OpsvornRum.clearUser();

// Business events, shown in the session timeline (action type "custom").
OpsvornRum.addAction('checkout', { cartValue: 129.9, items: 3 });

// Handled errors (source "custom").
try { await pay(order); } catch (err) { OpsvornRum.addError(err, { step: 'payment' }); }

// Context sent with every batch from now on, replacing the previous one. Sessions keep the latest.
OpsvornRum.setGlobalContext({ plan: 'pro', experiment: 'new-checkout' });

// Name the current view, or start a new one.
OpsvornRum.startView('checkout/payment');

OpsvornRum.getSessionId(); // the current session id, or undefined when not initialized
OpsvornRum.flush();        // send queued events now
OpsvornRum.version;        // "1.0.0"
```

`startView(name)` renames the current view when it started less than a second ago and nothing has
been sent for it yet. Call it right after your router navigates. Otherwise it starts a new view. With
`trackViewsManually`, a `startView` within 10 seconds of `init` names the initial view instead of
starting a second one. A view's name becomes its route (see [Routes](#routes)).

### What it collects

**Sessions.** A session id is kept in `localStorage` (`_opsvorn_rum_s`), falling back to memory when
storage is blocked, and is shared by all tabs of the origin. A session ends after 15 minutes without
activity (clicks, keys, scrolling, touches) or after 4 hours. Sampling is decided once per session.

**Views.** The initial page load and every route change are views. Each view reports:

- **Loading time.** Until the page settles: no DOM mutation and no request in flight for 100 ms.
  Requests open for more than 10 seconds, such as long polling, do not count. For the initial load
  the count starts at navigation start and ends no earlier than the `load` event. A view that does
  not settle within 30 seconds (initial load) or 10 seconds (route change) has no loading time.
- **Time spent**, and whether the view is still active.
- **Core Web Vitals**, measured with `PerformanceObserver`. LCP, FCP and TTFB describe the initial
  page load. CLS and INP are measured on every view, route changes included.

| Vital | Good | Poor above | How it is measured |
| --- | --- | --- | --- |
| LCP, Largest Contentful Paint | ≤ 2.5 s | 4 s | Latest candidate before the first input or the page being hidden. |
| INP, Interaction to Next Paint | ≤ 200 ms | 500 ms | Longest interaction per `interactionId` (event timing, 40 ms threshold, plus `first-input`). One outlier is skipped per 50 interactions, as in the spec. |
| CLS, Cumulative Layout Shift | ≤ 0.1 | 0.25 | Largest session window: shifts less than 1 s apart, windows of at most 5 s, ignoring shifts after input. |
| FCP, First Contentful Paint | ≤ 1.8 s | 3 s | `first-contentful-paint` paint entry. |
| TTFB, Time to First Byte | ≤ 800 ms | 1.8 s | `responseStart` of the navigation entry. |

Paints after the page was first hidden are ignored, since a background tab paints late, so a page
opened in a background tab has no LCP or FCP. Each vital is sent once it is final. LCP is final at
the first input or when the page is hidden. CLS and INP are sent when the view ends or the page is
hidden, and again if they grow afterwards. The server keeps the largest LCP, INP and CLS reported
for a view.

**Errors.**

| Source | What |
| --- | --- |
| `source` | Uncaught exceptions (`error` event) and unhandled promise rejections. |
| `network` | `fetch` and XHR calls that fail (network or CORS error) or return a 5xx status, with the request's method, URL, status and trace ids. 4xx responses are recorded as API calls only. |
| `console` | `console.error` calls, with `captureConsoleErrors: true`. |
| `custom` | `OpsvornRum.addError(error, attributes)`. |

Errors carry their message, type and stack trace (up to 16 KB). A click followed by an error within
a second becomes an **error click**.

**Resources and API calls.** `fetch` and `XMLHttpRequest` calls are recorded with their method, URL,
status, duration and size. Static assets (scripts, CSS, images, fonts, media, documents) come from
`PerformanceResourceTiming`. Sizes of cross-origin assets are only known when the assets are served
with a `Timing-Allow-Origin` header. The SDK's own requests to Opsvorn are never recorded.

**Actions.** Clicks are named after the nearest interactive element, by priority:
`data-opsvorn-action`, `aria-label`, a button input's value, its text, `title`, `alt`, `placeholder`
and `name`. The value a user typed is never used. The target is described as `tag#id.class1.class2`.
Repeated clicks on the same element less than a second apart fold into one action with a `count`.
Three of them within one second make it a **rage click**. Custom actions come from
`OpsvornRum.addAction`.

**Long tasks.** Main-thread tasks over 50 ms (`longtask` entries), where the browser supports them.

**Caps.** Per view, at most 200 actions and 100 events of each other type are kept. API calls and
static assets have separate caps. The queue holds at most 1,000 events and drops new ones beyond
that.

### Transport

Events are batched and sent when 50 are queued, every 5 seconds, and when the page is hidden or
unloaded. Batches are JSON sent as `text/plain`, a CORS-simple request with no preflight, in
chunks of at most 60 KB or 500 events. While the page is visible they go with
`fetch(…, { keepalive: true })`. When it is hidden or unloaded they go with
`navigator.sendBeacon`, which survives the page closing. A batch that fails with a network error,
408, 429 or 5xx is retried once after 3 seconds. While the browser is offline, regular sends wait
and events stay queued until the connection comes back.

### Privacy

- The client IP address is never stored. The country comes from a CDN header, see
  [Intake](#intake).
- URL credentials (`https://user:pass@…`) are removed from every URL the SDK reports. The values of
  query and fragment parameters that look secret become `[redacted]`: names containing `token`,
  `passw`, `pwd`, `secret`, `api_key` (or `apikey`), `jwt`, `signature`, `credential` or
  `session`, and the names `key`, `code`, `auth`, `authorization`, `sid`, `sig` and `otp`.
- Input values are never collected. Click names use the element's visible text, so name elements
  that show personal data with `data-opsvorn-action="…"`.
- `setUser` is opt-in. Use `beforeSend` to scrub anything else, for example:

  ```js
  beforeSend(event) {
    if (event.view) event.view.url = event.view.url.replace(/\/orders\/\d+/, '/orders/:id');
    if (event.type === 'action' && event.action.name.includes('@')) return false;
  }
  ```

### Synthetic sessions

A page running inside an Opsvorn browser check is detected by a `window.__OPSVORN_SYNTHETICS__` marker or
an `Opsvorn Synthetics` (or `opsvorn-synthetics`) token in the user agent. Its session is always sampled
and flagged synthetic. Synthetic sessions never feed the `rum.*` metrics. The RUM pages hide them
unless the **Synthetic sessions** filter includes them.

## Linking to backend traces

For requests to URLs matching `traceOrigins`, the SDK adds a W3C `traceparent` header
(`00-<trace id>-<span id>-01`) in sampled sessions. The trace id is also recorded on the API call
and on its network error. An entry matches as:

- an origin, `https://api.example.com`, matching every URL on it;
- a URL prefix, `https://example.com/api`, matching on segment boundaries;
- a wildcard subdomain, `https://*.example.com`;
- a `RegExp`, tested against the full URL (SDK option only).

Same-origin requests are traced only when the page's own origin is listed. `no-cors` fetches are
never traced. A cross-origin API must allow the header in its CORS preflight
(`Access-Control-Allow-Headers: traceparent`). Without that, browsers block the call. A backend
instrumented with OpenTelemetry continues the trace, so its spans share the browser request's trace
id and their root span's parent is the browser request's span id.

In the UI, API calls and network errors with a trace id get **View trace** (`/apm/traces/<trace
id>?span=<span id>`) and **View logs** (`/logs?q=trace_id:<trace id>`, 15 minutes either side)
links. The other way round, `GET /api/v1/rum/traces/:traceId` returns the browser requests behind a
trace. Pasting a trace id into the session search finds the session it came from.

## Intake

`POST /rum/v1/events` is public and authenticated by the application's client token:
`?token=vrc_…` (what the SDK uses) or the `X-Opsvorn-RUM-Token` header. The body is a JSON batch,
sent as `text/plain` (the SDK) or `application/json`, optionally compressed (`gzip`, `deflate`,
`br`, or `zstd` on Node.js 22.15 and later).

| Status | When |
| --- | --- |
| `202` | Accepted: `{ "accepted": 48, "rejected": 1, "dropped": 1, "errors": ["events[3].resource.duration: …"] }`. Rejected events failed validation (the first 5 problems are listed). Dropped events were too old or not sampled. |
| `400` | The body is not JSON or the envelope is invalid, such as more than 500 events. |
| `401` | Missing, unknown or rotated token. |
| `403` | The request's `Origin` is not allowed for the application. |
| `413` | The body is over 1 MB, or over 8 MB decompressed. |
| `415` | Unsupported `Content-Encoding`. |
| `429` | Over the rate limit; `Retry-After` gives the seconds to wait. |

**CORS.** Each application's **allowed origins** decide which pages may send events. Entries are
exact origins (`https://shop.example.com`), wildcard subdomains (`https://*.example.com`, which does
not match the bare domain) or `*`. An empty list accepts any origin. With any other list, requests
without an `Origin` header, such as `curl` or server-side senders, are refused. The intake echoes
an allowed origin in `Access-Control-Allow-Origin`, never allows credentials, and answers `OPTIONS`
preflights for JSON bodies and the token header.

**Rate limit.** An in-memory token bucket per application allows `OPSVORN_RUM_RATE_LIMIT` events per
second (default 200), with bursts up to ten times that. Each event costs one token.

**Validation.** The envelope is validated as a whole, then each event on its own, so a malformed
event never costs the rest of the batch. Unknown fields are ignored and long strings are truncated.
Event attributes over 50 keys or 8 KB are dropped.

**Timestamps.** Client clocks drift, so each event's time is corrected by the batch's `sent_at`:
`ts + (received - sent_at)`, never later than the time of receipt. Events older than 6 hours after
correction are dropped.

**Sampling.** The server repeats the SDK's decision, an FNV-1a hash of the session id modulo 10,000
below `rate × 100`. Lowering an application's sample rate in Opsvorn therefore takes effect even for
pages that still send everything. Because both sides use the same hash, the effective rate is the
lower of the page's `sessionSampleRate` and the application's.

**Country.** The first ISO country code found in `CF-IPCountry`, `CloudFront-Viewer-Country`,
`X-Vercel-IP-Country`, `X-AppEngine-Country` or `X-Country-Code`. Without a CDN or proxy setting
one, sessions have no country.

**The SDK.** `GET /rum/v1/sdk.js` (a classic script defining `window.OpsvornRum`) and
`GET /rum/v1/sdk.mjs` (an ES module) are public. They are served with an `ETag`,
`Cache-Control: public, max-age=3600, stale-while-revalidate=86400`, `Access-Control-Allow-Origin:
*` and `Timing-Allow-Origin: *`.

Server errors are logged with the route pattern only, because request URLs contain the token.

### Wire format

```jsonc
{
  "sent_at": 1765560000000,           // client clock, epoch ms
  "sdk": "opsvorn-rum-js/1.0.0",
  "service": "shop-web", "env": "prod", "version": "1.4.2",
  "user": { "id": "u_123", "name": "Ada Lovelace", "email": "ada@example.com" },
  "context": { "plan": "pro" },
  "synthetic": false,
  "events": [
    {
      "type": "view",                  // view | action | error | resource | long_task
      "ts": 1765559998000,
      "session_id": "k3J9x…", "view_id": "Qm8z2…",   // [A-Za-z0-9_-]{8,64}
      "view": { "url": "https://shop.example.com/products/12", "referrer": "https://www.google.com/" },
      "attributes": { "plan": "pro" },
      "loading_type": "initial_load",  // or route_change
      "active": false, "time_spent": 41250, "loading_time": 1830,
      "lcp": 1720, "fcp": 640, "inp": 96, "ttfb": 180, "cls": 0.04
    },
    // The other types carry the same ts, session_id, view_id, view and attributes fields.
    { "type": "action", "action": { "type": "click", "name": "Add to cart", "target": "button#add.primary", "count": 3, "frustration": ["rage_click"] } },
    { "type": "error", "error": { "message": "POST https://api.example.com/cart failed: 500", "type": "HttpError", "source": "network",
        "resource": { "method": "POST", "url": "https://api.example.com/cart", "status": 500, "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736", "span_id": "00f067aa0ba902b7" } } },
    { "type": "resource", "resource": { "type": "fetch", "method": "GET", "url": "https://api.example.com/products?page=2", "status": 200, "duration": 182, "size": 5120 } },
    { "type": "long_task", "long_task": { "duration": 212 } }
  ]
}
```

Durations are milliseconds up to one day. Trace ids are 32 lowercase hex characters and span ids
16; other values are ignored. A view's `name` is the one given to `startView`. Error `source` is
`source`, `network`, `console` or `custom`. Resource `type` is `fetch`, `xhr`, `document`,
`script`, `css`, `image`, `font`, `media` or `other`. A bare array of events is accepted as a batch
too. The batch's `service` and `env` default to the application's.

## Data model

| Table | Contents |
| --- | --- |
| `rum_apps` | Applications: name, service, env, client token, allowed origins, trace origins, sample rate, the bounded list of view routes used as metric tags, last event time. |
| `rum_sessions` | One row per (session id, app): start and last-seen times, service, env, version, user, browser and version, OS and version, device, country, synthetic flag, counters (views, errors, actions, frustrations, resources, long tasks), first and last URL, latest global context. |
| `rum_events` | Views, actions, errors, resources and long tasks: type, kind, time, name, URL, host, path, route, duration, status, size, error fingerprint, trace id, frustration, device context, the vitals of views, and attributes. |
| `rum_error_issues` | Errors grouped by fingerprint: type, message, source, culprit, status (open, resolved, ignored), count, first and last seen, first and last version, the latest sample. |

A view row is updated in place while its view is active, as vitals become final. The largest LCP,
INP, CLS and time spent win, and the first loading time, FCP and TTFB are kept. Every other event is
append-only. Session counters add up across batches. The event `kind` is the view's loading type,
the action type, the error source or the resource type.

Browser, OS and device come from the `User-Agent` header, parsed by a small built-in parser. Devices
are `desktop`, `mobile`, `tablet`, `bot` or `other`. Unrecognized browsers are `Other` rather than
a guess.

### Error grouping

Occurrences of the same bug share a fingerprint built from the error source, the type, the message
with its variable parts masked (numbers, ids, hex, UUIDs, URLs, e-mails) and the top stack frame
outside the SDK. The frame is reduced to its function and file, without line numbers or bundle
hashes, so a redeploy does not split an issue: any line of
`https://cdn.example.com/assets/app.3f9a2b1c.js` becomes `/assets/app.js`. Network errors group by
method, host, route and status class, so a `500` and a `503` from `POST /cart/123` are one issue
and a failed connection to it (status `0`) another. V8 (Chrome, Edge) and Gecko and WebKit (Firefox,
Safari) stack formats are understood.

An issue's **culprit** is its top frame, `addToCart (/assets/app.js)`, or the failing request,
`POST api.example.com/cart/?`. A resolved issue reopens when an occurrence newer than its
resolution arrives. An ignored one stays ignored but keeps counting.

### Routes

Views, errors and resources are grouped by a low-cardinality **route**: the URL path with id-like
segments replaced by `?`. A segment is id-like when it is a number, a UUID, a hex string of 8 or
more characters, a slug with three or more digits, a long token mixing letters and digits, longer
than 48 characters, or user content (spaces, `@`, encoded slashes). File names keep their words and
extension. The query string, the fragment, empty segments and trailing slashes are dropped, and
paths are cut after 12 segments. Hash routes count.

| Path | Route |
| --- | --- |
| `/products/123/reviews` | `/products/?/reviews` |
| `/orders/9f1c2a7e-0b5d-4c38-9a6e-2f1d0c3b4a59` | `/orders/?` |
| `/blog/2024.12.25` | `/blog/?` |
| `/u/ada@example.com` | `/u/?` |
| `/assets/vendor.5e8a10c4.js` | `/assets/vendor.?.js` |
| `/412.a41c9e.js` | `/?.?.js` |
| `/#/settings/42` | `/#/settings/?` |

A view named with `startView(name)` uses its name as its route. API calls are named
`METHOD /route`, for example `GET /api/products/?`.

## Metrics

Ingest writes these metrics through the metrics store (10-second buckets) for real users. Synthetic
sessions are left out. Query them like any other metric, for example
`p75:rum.view.lcp{app:Storefront} by {view}`, `sum:rum.error.count{*} by {source}.as_count()` or
`p95:rum.resource.duration{resource_type:fetch} by {host}`.

| Metric | Type | Extra tags | Notes |
| --- | --- | --- | --- |
| `rum.session.count` | count | | New sessions. No `view` tag. |
| `rum.view.count` | count | | Views. |
| `rum.view.loading_time` | distribution (ms) | | |
| `rum.view.lcp`, `rum.view.fcp`, `rum.view.inp`, `rum.view.ttfb` | distribution (ms) | | One value per view: the first reported. |
| `rum.view.cls` | distribution (score) | | One value per view: the first reported. |
| `rum.error.count` | count | `source` | |
| `rum.action.count` | count | `action_type` (`click`, `custom`) | |
| `rum.frustration.count` | count | `frustration_type` (`rage_click`, `error_click`) | |
| `rum.resource.duration` | distribution (ms) | `resource_type`, `status_class` (`2xx`…`5xx`, `0` for failed requests, `none`), `host` | API calls and static assets. |

Every metric is tagged `app` (the application's name), `service`, `env`, `browser`, `os`, `device`,
`version` (when set) and `view` (the route). Cardinality is bounded. Each application keeps its first
200 routes as `view` values, and later routes are tagged `other`; the list is stored on the
application. Each server process keeps the first 100 resource hosts per application as `host`
values, and later hosts are tagged `other`. The RUM pages compute exact percentiles from the stored
events, so they are not affected by these caps.

## API reference

All routes are under `/api/v1/rum`. Reads need the viewer role, writes the responder role, and
deleting an application the admin role. Writes are recorded in the audit log.

**Common filters.** Every read endpoint accepts `from` and `to` (epoch ms, default the last 24
hours, at most 90 days), and `app` (application id), `env`, `version`, `view` (route), `browser`,
`os`, `device`, `country` and `synthetics` (`exclude` by default, `include` or `only`). Empty
parameters count as absent. Invalid ones return `400 {"error": "<param>: <problem>"}`.

| Method and path | Returns |
| --- | --- |
| `GET /apps` | `{ apps, baseUrl, sdk: { version, url, moduleUrl, bytes } }`. Each app has its 24-hour stats (sessions, views, errors). |
| `GET /apps/:id` | One application. |
| `POST /apps` | Creates an application from `{ name, service, env?, allowedOrigins?, traceOrigins?, sessionSampleRate? }`; `201` with the app and its token. |
| `PATCH /apps/:id` | Updates any of those fields. |
| `POST /apps/:id/rotate-token` | Issues a new token. The old one stops working at once on this server, and within 30 seconds on others. |
| `DELETE /apps/:id` | Admin only. Deletes the application with all its sessions, events and issues. |
| `GET /performance` | Vitals (p75 and good / needs-improvement / poor shares), loading-time percentiles, totals (sessions, views, errors, actions, frustrations, share of sessions with errors), a trend and the slowest views. |
| `GET /views?sort=&dir=&limit=` | `{ views }`: per-route rows with views, sessions, errors, average time spent, loading percentiles and every vital. `sort`: `views`, `sessions`, `errors`, `timeSpent`, `loading`, `lcp`, `inp`, `cls`, `fcp`, `ttfb`. `limit` ≤ 500. |
| `GET /breakdown?by=&limit=` | `{ by, rows }`: views, sessions, errors and p75 loading, LCP, INP and CLS per `view`, `browser`, `os`, `device`, `country`, `version` or `env`. `limit` ≤ 100, default 20. |
| `GET /facets` | The 50 most common values of `env`, `version`, `view`, `browser`, `os`, `device` and `country`, with view counts. Each dimension ignores its own filter. |
| `GET /errors?status=&source=&query=&sort=&limit=` | `{ issues }`: issues with their count, sessions and a sparkline over the range. `status`: `open` (default), `resolved`, `ignored`, `all`. `query` matches the message, type or culprit. `sort`: `count`, `sessions`, `last`, `first`. |
| `GET /errors/:id` | An issue with its latest sample (stack), occurrences over time, breakdowns by browser, OS, device, version and view, and the 20 latest occurrences. |
| `PATCH /errors/:id` | `{ "status": "resolved" }` (or `open`, `ignored`). |
| `GET /sessions?query=&hasErrors=&hasFrustration=&minDurationMs=&sort=&limit=&offset=` | `{ sessions, total }`. `query` matches a session id, a user id, name or e-mail, a URL fragment, or the trace id of one of its requests. `sort`: `recent`, `started`, `duration`, `views`, `errors`, `frustrations`. `limit` ≤ 200. |
| `GET /sessions/:id?app=` | `{ session, events, truncated, issues }`: the session with its context, its timeline (at most 2,000 events) and the issue id of each error fingerprint. Pass `app` to pick the right session when two applications share a session id. |
| `GET /traces/:traceId` | `{ events }`: the browser requests and network errors that carried the trace id (32 hex characters), with `appName`, oldest first, at most 20. |
| `GET /resources?groupBy=&kind=&query=&host=&sort=&limit=` | `{ resources }`: endpoints (`groupBy=endpoint`, the default) or hosts, with count, errors, error rate, p50, p75, p95, p99, average size, traced calls and a sample trace id. `kind` is a resource type or `api` (fetch and XHR). `sort`: `count`, `errors`, `errorRate`, `p50`, `p75`, `p95`, `p99`, `size`. |

The response types are in `@shared/rum` (`RumPerformance`, `RumViewRow`, `RumIssueDetail`,
`RumSessionDetail`, `RumTraceEvent`, `RumResourceRow`…).

## Web UI

The **RUM** section (`/rum`) has one tab per question. Filters and the time range live in the URL,
so every view can be shared.

- **Performance** (`/rum`). Vital cards with the p75, its rating and the good / needs-improvement /
  poor split; totals; trend charts of a chosen metric with its thresholds (`?metric=loading`, `lcp`,
  `fcp`, `ttfb`, `inp` or `cls`); the slowest views; and a breakdown by browser, device, OS, country
  or version (`?by=`).
- **Views** (`/rum/views`). Every route with its traffic, errors, time spent, loading percentiles and
  vitals, sortable.
- **Errors** (`/rum/errors`, `/rum/errors/:id`). Issues with sparklines, counts, sessions affected,
  and first and last seen. An issue's page has the stack trace, occurrences over time, the browsers,
  OSs, devices, versions and views affected, recent occurrences linking to the exact moment in their
  session, and resolve, ignore and reopen actions.
- **Sessions** (`/rum/sessions`, `/rum/sessions/:id?app=&event=`). A filterable list (user, URL,
  session or trace id, errors, frustration, minimum duration). A session's page shows its timeline:
  views with their vitals, actions, errors linking to their issue, API calls and assets with **View
  trace** and **View logs**, and long tasks. It also shows the user, device and context. `event=`
  highlights one event.
- **Replays** (`/rum/replay`). Session recordings, the player and heatmaps (see
  [Session Replay](replay.md#web-ui)). Recorded sessions, views and errors on the other tabs have
  **Play** buttons, and each route on **Views** links to its heatmap.
- **Resources** (`/rum/resources`). The slowest and most failing endpoints and assets, or hosts
  (`?groupBy=host`), with percentiles, error rates and links to a sample trace.
- **Applications** (`/rum/apps`). Setup snippets with the token filled in, the verification state,
  editing, token rotation and deletion.

Other features can link into RUM with the helpers in `apps/web/src/pages/rum/common.tsx`:
`sessionHref(sessionId, appId, eventId?)` builds `/rum/sessions/<id>?app=<app>&event=<event>`, and
issues live at `/rum/errors/<issue id>`.

## Retention

A leader-only loop deletes events, sessions and issues older than `OPSVORN_RUM_RETENTION_DAYS`
(default 30) every five minutes. It deletes events in batches of 5,000 for at most 20 seconds per
run. Derived metrics follow the metrics retention.

| Environment variable | Default | |
| --- | --- | --- |
| `OPSVORN_RUM_RETENTION_DAYS` | `30` | Days of sessions, events and issues kept. |
| `OPSVORN_RUM_RATE_LIMIT` | `200` | Events per second accepted per application, with bursts up to ten times that. |

## Limits

| Limit | Value |
| --- | --- |
| Events per intake request | 500 |
| Intake body | 1 MB as sent, 8 MB decompressed |
| Event age, after clock correction | 6 hours |
| Event attributes | 50 keys and 8 KB, otherwise dropped |
| Error stack | 16 KB |
| Events per view (SDK) | 200 actions, 100 of each other type |
| SDK queue | 1,000 events |
| Session | 15 minutes idle, 4 hours in total |
| `view` and `host` metric tag values | 200 routes per application, 100 hosts per application and process |
| Session timeline | 2,000 events |
| Read range | 90 days |

## Development

```sh
PORT=3998 pnpm --filter @opsvorn/server exec tsx scripts/dev-rum.ts
```

This starts Opsvorn in memory with an "Acme Shop" application and three days of generated history:
several browsers, devices, countries and releases, with realistic vitals, errors, frustration and
the matching backend logs. A live trickle of new visitors keeps arriving. It also serves "Acme
Outfitters", a demo shop instrumented with the real SDK, which misbehaves on purpose: a huge hero
image without dimensions (slow LCP, layout shift), a slow search ranking results on the main thread
(long tasks, poor INP), an **Apply coupon** button that throws, and a checkout that always fails
with a 500. Headless Chromium browses it a few times at startup, on desktop and mobile, so real SDK
events flow. Open the printed shop URL to make more sessions. Sign in as `dev@example.com` /
`opsvorn-dev-pass`. Nothing is written to disk.

| Variable | Default | |
| --- | --- | --- |
| `PORT`, `HOST` | `3998`, `127.0.0.1` | Where Opsvorn listens. |
| `RUM_DAYS` | `3` | Days of generated history (1-7). |
| `RUM_RATE` | `2` | Generated traffic; 1 is about 300 sessions a day (0.1-10). |
| `RUM_BROWSERS` | | `0` skips the headless browser sessions. |

The RUM data, the `rum.*` metrics and the shop API's logs are real. Spans belong to another
feature's store, so the dev script answers span queries with steady synthetic series, which gives
dashboards and monitors over spans some data. **View logs** links work; **View trace** opens the
APM trace page, which has no spans for these traces.

## Known limitations

- **Retries can duplicate events.** When a response is lost after the server stored a batch, the
  retry stores its actions, errors and resources again. Views are idempotent.
- **Rate limits and the token cache are per process.** With several Opsvorn servers, each one allows
  `OPSVORN_RUM_RATE_LIMIT`. A rotated or deleted token keeps working for up to 30 seconds on the
  servers that did not handle the change.
- **The `host` metric tag cap is per process.** After a restart, a different set of 100 hosts may
  become tag values.
- **Vitals depend on the browser.** Only Chromium-based browsers report layout shifts (CLS) and long
  tasks, and older Safari and Firefox versions do not report LCP or INP. Views without a value are
  left out of that vital's percentiles.
- **Loading time is a heuristic.** Pages that never stop mutating the DOM or polling have no loading
  time.
- **Source maps are not applied.** Minified stack traces show as sent. The fingerprint stays stable
  across deploys, but frames are not mapped back to source.
- **The country needs a CDN header.** Opsvorn does not look up IP addresses.
