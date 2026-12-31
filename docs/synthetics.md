# Synthetic testing and Continuous Testing

Synthetic tests exercise your product from the outside, the way a customer does, on a schedule and
from CI:

- **API tests** chain HTTP requests and network checks (TCP, DNS, TLS and ping). They can extract
  values, pass them on and assert on every response.
- **Browser tests** drive a real Chromium. For each step they record a screenshot, a network
  waterfall, console output and Core Web Vitals, and they can compare the page with an accepted
  visual baseline.
- **Mobile app tests** drive an Android or iOS build through Appium or a device cloud. They can
  tap, type, swipe and assert on a screen, and keep step screenshots and device details.

All three are ordinary Opsvorn monitors of type `api`, `browser` and `mobile`, so they page, escalate, feed
SLOs and status pages, and appear in **Monitors** like any other check. The **Synthetics** section
adds the parts that a test needs and a ping does not:

- a test overview with per-location results and flakiness;
- run detail with step artifacts;
- a live recorder in the browser, with nothing to install;
- global variables, including secrets and TOTP;
- suites and CI batches with a CLI and JUnit output;
- tests as code;
- links into APM traces and RUM sessions;
- RUM coverage: the pages and actions real users rely on that no test exercises.

| Piece | Where |
| --- | --- |
| API test engine (steps, auth, mTLS, timings, assertions, extraction, subtests, network steps) | `apps/server/src/checks/api.ts`, `telemetry/synthetics/http.ts`, `telemetry/synthetics/jsonschema.ts` |
| Browser engine (parent side) and worker (Chromium through `playwright-core`) | `apps/server/src/checks/browser.ts`, `checks/browser-worker.mjs` |
| Mobile engine (W3C WebDriver/Appium) | `apps/server/src/checks/mobile.ts`, `checks/mobile/` |
| Visual comparison (PNG codec, pixel diff, anti-aliasing detection) | `apps/server/src/checks/visual.ts` |
| Config schemas | `apps/server/src/checks/synthetics-schema.ts`, `checks/mobile/schema.ts` |
| Types shared with the UI (`@shared/synthetics`) | `apps/server/src/shared/synthetics.ts` |
| Variables, TOTP, secrets, runner environment | `telemetry/synthetics/variables.ts`, `totp.ts`, `secrets.ts`, `env.ts` |
| Runs, batches, suites, JUnit, retries | `telemetry/synthetics/runs.ts`, `handler.ts` (the `synthetics` task kind), `runtime.ts` |
| Overview, uptime and flakiness | `telemetry/synthetics/overview.ts` |
| RUM coverage | `telemetry/synthetics/coverage.ts` |
| Live recorder and recording importers | `telemetry/synthetics/live-recorder.ts`, `recorder.ts`, `importers.ts` |
| Tests as code | `telemetry/synthetics/sync.ts` |
| HTTP API (`/api/v1/synthetics/*`) | `apps/server/src/api/synthetics.ts` |
| CLI | `apps/server/scripts/synthetics-ci.ts` (also served at `/api/v1/synthetics/ci/cli.ts`) |
| Web UI | `apps/web/src/pages/synthetics/`, the editors in `pages/monitors/editors-api.tsx` and `editors-browser.tsx`, private locations in `pages/locations/` |
| Demo and dev server | `apps/server/scripts/demo-e2e.ts`, `scripts/dev-e2e.ts` |
| Tests | `apps/server/test/synthetics-*.test.ts` |

## Quick start

1. Open **Synthetics → New test** and choose an API, browser or mobile app test.
2. For a browser test, press **Record**. Opsvorn starts a headless Chromium on the server and streams
   it into the page. Click, type and scroll as a user would; each action becomes a step with
   resilient locators. Use **Add assertion** to check text, visibility or the URL, then **Save
   steps**.
3. Choose locations, devices and the schedule (5 minutes is a good default), then save.
4. Press **Run now** on the test. Progress streams live; the run page shows every step with its
   screenshot, the network waterfall, console messages and Web Vitals.
5. Put the test in a **suite** and run it from CI with the CLI (see [CI and the CLI](#ci-and-the-cli)).

`pnpm --filter @opsvorn/server exec tsx scripts/dev-e2e.ts` starts a seeded instance on port 4015
(`dev@example.com` / `opsvorn-dev-pass`) with a fake shop to test against.

## API tests

An API test is a list of up to 50 steps that share variables. There are four kinds of step:

- **request**: one HTTP request with its assertions and extractions;
- **network** (`kind: protocol`): a TCP, DNS, TLS or ping check, for example that the database
  port answers or that the certificate has a month left (see [Network steps](#network-steps));
- **wait**: pause for up to 3 minutes, for example while an order is processed;
- **subtest**: run the steps of another API test here. It sees this test's variables, and the
  values it extracts come back.

### Requests

| Field | Notes |
| --- | --- |
| Method, URL, query, headers | Every field accepts [templates](#variables-and-templates). |
| Body | `json`, `form` (URL-encoded fields) or `raw`, at most 1 MB. |
| Auth | `basic`, `bearer`, `digest` (RFC 7616, MD5 and SHA-256), or `oauth2` client credentials. OAuth2 tokens are cached per token URL, client and scope until shortly before they expire. |
| Client certificate | PEM certificate and key, with an optional passphrase and CA, for mTLS. |
| Redirects, TLS | Follow redirects (default on); ignore TLS errors (default off). |
| Timeout | Per step, within the test timeout. |
| Retry | Retry a failing step up to 5 times, with an interval. |
| Continue on failure | Run the next steps even when this one fails. |
| Critical | When off, a failure is reported but doesn't fail the test. |

Every request records a timing breakdown: DNS, connect, TLS, time to first byte, download and
total. The run shows each request and response with headers and a body preview. In results, Opsvorn
masks the values of secret variables and secure extractions, `Authorization` headers and cookies.
Credentials stored in the test (passwords, tokens, client secrets, private keys) are masked
whenever the API returns the test.

### Assertions

| Source | Checks |
| --- | --- |
| `status` | The status code. |
| `header` | A header value (`property` is the header name). |
| `body` | The body text. |
| `json` | A JSONPath in the body (`property`, for example `$.items[0].price` or `$..id`). |
| `json_schema` | The body validates against a JSON Schema (`target`). |
| `latency` | Total response time in ms. |
| `timing` | One phase (`property`): `dns`, `connect`, `tls`, `ttfb`, `download` or `total`. |
| `body_size` | Body size in bytes. |

Operators are `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `contains`, `not_contains`, `matches` (a
regex), `exists` and `not_exists`.

The JSON Schema validator supports the subset people use to pin an API contract:

- `type` (including lists of types), `enum`, `const`, `nullable`;
- `properties`, `required`, `additionalProperties`, `minProperties`/`maxProperties`;
- `items`, `prefixItems`, `minItems`/`maxItems`, `uniqueItems`, `contains`;
- `minLength`/`maxLength`, `pattern`, and `format`: `email`, `uri`, `url`, `uuid`, `date`,
  `date-time`, `time`, `ipv4`, `ipv6` and `hostname`;
- `minimum`/`maximum`, exclusive bounds, `multipleOf`;
- `allOf`, `anyOf`, `oneOf`, `not`;
- local `$ref` (`#/$defs/…`, `#/definitions/…`).

A failure names up to three failing paths, for example `$.items[2].price expected number, got
string`.

### Extraction

Each extraction stores a value in a variable (`name`) for later steps. It reads from:

- `json`: a JSONPath (`path`);
- `header`: a response header;
- `body_regex`: the first capture group of a regex;
- `status`: the status code;
- `cookie`: a cookie the response sets.

Mark an extraction **secure** to mask its value in results.

### Network steps

A network step runs one of the probes behind Opsvorn's TCP, DNS, TLS and ping monitors inside an API
test. A flow can then check what surrounds its HTTP calls: that the payment provider's hostname
resolves, that the database port answers, that the certificate won't expire this month. In the
editor, use **Add network check**.

| Type | Options | Result fields |
| --- | --- | --- |
| `tcp` | `host`, `port`, `tls` (also complete a TLS handshake) | none |
| `dns` | `hostname`, `recordType` (default `A`; also `AAAA`, `CNAME`, `MX`, `TXT`, `NS`, `SRV`, `CAA`, `SOA`), `resolver` (comma-separated name servers, `host:port` allowed), `expected` (comma-separated values that must be present) | `records` |
| `tls` | `host`, `port` (default 443), `servername` (SNI), `minDaysRemaining` (default 14), `ca` (PEM certificates of a private CA) | `cert`: `subject`, `issuer`, `validFrom`, `validTo`, `daysRemaining`, `authorized`, `authorizationError` (when not trusted) |
| `ping` | `host`, `count` (1-10 packets, default 3), `maxPacketLossPercent` (default 0) | `packetLoss` |

Every option accepts [templates](#variables-and-templates), so a variable or a value extracted by
an earlier step can name the host. Templated options are validated when the step runs.

The probe's result is a JSON document, `{ status, message, latencyMs, ...result fields }`:

```json
{
  "status": "up",
  "message": "Certificate valid for 61 more day(s)",
  "latencyMs": 48,
  "cert": { "subject": "shop.example.com", "issuer": "Let's Encrypt", "daysRemaining": 61, "authorized": true }
}
```

Assertions read the document with the `json` (a JSONPath such as `$.cert.daysRemaining`), `body`,
`json_schema` and `latency` sources. Extractions use `json` and `body_regex`.

A network step fails when the probe is down or an assertion fails. A probe is down, for example,
when the port is closed or the certificate is untrusted or close to expiry. An assertion on
`$.status` overrides that rule: the step then passes or fails on its assertions alone. Use it to
check that something stays down, such as an admin port that must be closed.

```yaml
steps:
  - kind: protocol
    name: Resolve the API
    protocol: dns
    check: { hostname: api.example.com, recordType: A, resolver: 1.1.1.1 }
    extract: [{ name: API_IP, source: json, path: '$.records[0]' }]
  - kind: protocol
    name: Certificate has a month left
    protocol: tls
    check: { host: api.example.com }
    assertions: [{ source: json, property: $.cert.daysRemaining, operator: gte, target: 30 }]
  - kind: protocol
    name: Admin port is closed
    protocol: tcp
    check: { host: '{{ API_IP }}', port: 8443 }
    assertions: [{ source: json, property: $.status, operator: eq, target: down }]
```

Network steps take the same timeout, retry, continue-on-failure and critical options as requests.
The run shows each step's target, the probe's message and the full result document, and each step
is a span in the test's trace.

## Browser tests

A browser test is a list of up to 100 steps. Older tests can use a Playwright-style `script`
instead. Scripts run JavaScript with access to the machine they run on, so a
[server with several organizations](../deploy/hosted/README.md) runs them only on a [private location](#private-locations).

### Steps

| Group | Actions |
| --- | --- |
| Navigation | `goto`, `go_back`, `go_forward`, `reload`, `switch_tab` (the newest tab, a tab number, or a URL or title fragment), `switch_frame` (an iframe element; `main` returns to the page) |
| Interaction | `click` (with modifiers), `dblclick`, `right_click`, `hover`, `fill`, `type` (with a per-key delay), `press`, `select`, `check`, `uncheck`, `scroll`, `upload` (up to 5 inline files), `drag` (onto another element) |
| Waiting | `wait` (up to 60 s), `wait_for` (an element becomes visible), `wait_for_url`, `wait_for_network_idle` |
| Data | `extract` into a variable from text, value, an attribute, JavaScript or the URL; `run_js` in the page; `dialog` (accept or dismiss the next dialog, with an optional prompt text) |
| Composition | `http` (an API request step outside the page, with its assertions and extractions), `subtest` (run another browser test's steps in this page), `screenshot` |
| Assertions | `assert_text`, `assert_visible`, `assert_present`, `assert_absent`, `assert_hidden`, `assert_attribute`, `assert_url`, `assert_title`, `assert_page_contains`, `assert_page_not_contains`, `assert_count`, `assert_js` (returns truthy), `assert_download`, `assert_no_console_errors`, `assert_request` (a request matching a pattern, with an expected status), `assert_visual` |

Text checks use `contains`, `equals`, `matches` (regex), `not_contains` or `starts_with`. Counts
use `eq`, `gte`, `lte`, `gt` or `lt`. Each step can have its own timeout, `continueOnFailure` and
`critical`.

### Locators

A step finds its element with a list of strategies, tried in order: role and accessible name,
label, placeholder, text, test id, CSS and XPath. The recorder fills in several of them. The run
records which strategy matched. A step is flagged **fragile**, with the reason, when:

- an earlier strategy matched nothing and a later one was used;
- several elements matched and the first was used;
- a CSS or XPath selector depends on position (`:nth-child`, `[3]`).

The run page counts fragile steps and marks each one with its reason, so you can fix them before
they break.

### Artifacts

For each run, a browser test keeps:

- a screenshot after every step (JPEG), or only on failure if you choose;
- the network log (up to 300 requests) with timings, rendered as a waterfall, and failed requests;
- console messages and page errors (up to 200);
- **Core Web Vitals per navigation**: LCP, CLS, INP, TBT, FCP and TTFB, from a `PerformanceObserver`
  injected before the page's own scripts;
- APM spans for first-party requests and the RUM session id (see [APM and RUM](#apm-and-rum)).

When a step fails, the run page highlights it with its error and shows the screenshot of the same
step from the last successful run side by side. **Edit from this step** opens the recorder with
the test replayed up to that step.

### Devices and emulation

A test runs once per selected device in the same run:

| Device | Viewport | Notes |
| --- | --- | --- |
| `desktop_large` | 1920×1080 | |
| `desktop` | 1440×900 | The default |
| `desktop_small` | 1280×720 | Laptop |
| `tablet` | 810×1080 | iPad: touch, DPR 2, Safari user agent |
| `iphone` | 390×844 | Touch, mobile, DPR 3, Safari user agent |
| `android` | 412×915 | Pixel: touch, mobile, DPR 2.625, Chrome user agent |

Emulation options:

- **Network**: Fast 3G (1.6 Mbps down, 750 kbps up, 562 ms), Slow 3G (500 kbps, 2 s), offline, or
  custom, through CDP `Network.emulateNetworkConditions`.
- **Location and appearance**: geolocation, locale, time zone and colour scheme.
- **Requests**: extra headers, cookies, HTTP basic credentials, a proxy, blocked URL patterns (ads,
  analytics) and "ignore TLS errors".

Every page's user agent ends with `Opsvorn-Synthetics/1.0`.

### Visual regression

An `assert_visual` step compares a screenshot with an accepted baseline. If the step has a
locator, the screenshot is of that element. Otherwise it is the viewport. Animations are disabled
and the caret is hidden, so a page renders the same way every time.

1. **The first run** has no baseline. The step passes and shows **Accept as baseline** on the run
   page.
2. **Accepting** stores the screenshot as the baseline for that test, step and device. Each device
   keeps its own baseline, because the layouts differ. Only responders can accept, and only from
   saved tests' runs; a preview run in the editor has nothing to attach a baseline to.
3. **Later runs** compare pixel by pixel. The step fails when more than its threshold of pixels
   changed. The default threshold is 1%; set it per step, as low as 0.
4. **On a failure**, the run shows the baseline, this run's screenshot and a difference image side
   by side. In the difference image:
   - changed pixels are rose;
   - anti-aliasing differences are yellow and don't count;
   - unchanged pixels are faded.
5. If the change is intended, press **Accept as new baseline**.

The comparison uses perceptual colour distance (YIQ), so tiny colour noise is ignored. It also
detects anti-aliased edge pixels: a pixel between a darker and a brighter neighbour, next to a
flat area in both images. That way a font-smoothing or sub-pixel shift doesn't fail a test, but a
changed digit or a new line of text does. A screenshot whose size differs from the baseline fails
with a message asking you to accept it if the change is expected.

Limits and notes:

- The editor shows each accepted baseline under its step, with the device, and can remove it.
  Changing a step's target makes the old baseline meaningless, so remove it and accept a new one.
- Baselines are deleted with their test. Baselines that a test no longer references are cleaned
  up the next time someone accepts a baseline for that test.
- Tests as code export and sync baseline ids in the step config, not the images. A synced test
  whose baseline id doesn't exist in the target instance reports "The baseline no longer exists"
  and offers to accept the next screenshot.
- Runs on a private location compare against the baselines the runner fetches with the test's
  variables. Runners upload the step screenshots and visual-diff images of scheduled runs while
  they hold the check, so those runs keep their images like runs on the built-in location.

## Recording

### Live recorder

**Record** in the browser test editor opens a remote Chromium on the server and streams it to your
page with CDP `Page.startScreencast`. There is no extension to install.

- Clicks, typing, keys, scrolling and `<select>` choices are forwarded to the page and captured as
  steps. Locators are computed in the page at the point you clicked, preferring role and name,
  label and test id over CSS. The address bar, back, forward and reload work too.
- **Add assertion** lets you pick an element and assert its text or visibility, or hover it. You
  can also extract its text into a variable or assert the current URL. **Page contains** checks
  that some text is on the page.
- Recording can start from a step (**Edit from this step** on a run, or from a step in the editor):
  the recorder replays the steps before it, then lets you continue.
- **Done** puts the steps into the editor and **Discard** drops them. Nothing is saved until you
  save the test.

At most 2 recorder sessions run at once on a server. A session closes after 15 minutes without
input, when you close the dialog, or when the server stops. A recording holds at most 200 steps.

### Importing a recording

**Import** accepts:

- a **Chrome DevTools Recorder** JSON export (the `@puppeteer/replay` format): `setViewport`,
  `navigate`, `click`, `doubleClick`, `change`, `keyDown`/`keyUp`, `scroll`, `waitForElement`
  and `waitForExpression`. Selectors with the `aria/`, `text/`, `xpath/` and `pierce/` prefixes
  become locator strategies;
- a **Playwright** test or codegen output: `page.goto`, `click`, `fill`, `press`, `check`,
  `selectOption`, `getByRole`, `getByText`, `getByLabel`, `getByPlaceholder`, `getByTestId`,
  `locator(...)` and `expect(...)` assertions.

The importer lists the lines it skipped, so nothing is dropped silently.

## Mobile app tests

Open **Synthetics → New test → Mobile app** or **Mobile app tests**. Choose Android or iOS and
enter an Appium 2 server address (for example `http://127.0.0.1:4723`) or the base address of a
device cloud. Appium 1 and many clouds use `/wd/hub`. Put the user name and access key in their
separate fields, or use global variables such as `{{ DEVICE_CLOUD_KEY }}`. The access key is
masked for viewers. Use a private location when the device server is on your own network.

Set `app` to an APK/IPA address the device server can reach, a path on that server, or a cloud
build id. Alternatively set `appId` to an Android package or iOS bundle id when the build is
already installed. `devices` is a list of `{ name, version, udid }`; a name or UDID is enough.
The test runs on up to 10 devices, five at a time. An on-demand or CI run can select a subset.

Example configuration:

```yaml
platform: android
server:
  url: http://127.0.0.1:4723
app: https://builds.example.com/shop.apk
devices:
  - name: Pixel 9
    version: "16"
steps:
  - action: type
    locator: { accessibilityId: Email address }
    value: shopper@example.com
  - action: type
    locator: { id: password }
    value: "{{ SHOP_PASSWORD }}"
  - action: tap
    locator: { text: Sign in }
  - action: assert_text
    locator: { id: greeting }
    operator: equals
    value: Hello shopper
```

Locators are tried in order: accessibility id, resource id, visible text, platform query, XPath.
Use `exact: true` for an exact text match. Actions include tap, double-tap, press and hold, type,
clear, key presses, swipes, scroll to an element, back, open link, background, restart, rotate,
system dialogs, waits, extraction, HTTP requests and assertions on text, attributes, visibility,
counts or screen text. A test has up to 100 steps; its default timeout is 3 minutes. Set
`stepScreenshots: false` to capture only failures, or `screenshot: never` to capture none.
Screenshots are PNGs and large device images are reduced to 540 pixels on the short side.

To run a new build in CI without editing the test, send `app` in the batch overrides or use
`--app <build>` with the Synthetics CLI. Use `--mobile-device <name>` to select a device by name.
The API endpoint is `POST /api/v1/synthetics/tests/:id/run` (also `POST /api/v1/mobile-tests/:id/run`).
Send `mobileDevices: [{ name, version, udid }]` to select configured devices, or `device` with one
configured name, UDID or displayed label. Use the displayed label or UDID when names repeat.
Omit both to run all configured devices.
The same run detail and JUnit machinery as API and browser tests applies. The separate
`/api/v1/mobile-tests` list and `/:id` endpoints return only mobile monitors.

## Variables and templates

Every text field of a test accepts templates:

| Template | Value |
| --- | --- |
| `{{ NAME }}` | A test variable, a value extracted by an earlier step, or a global variable |
| `{{ totp('NAME') }}` | The current code of a TOTP global variable |
| `{{ numeric(6) }}`, `{{ alphabetic(8) }}`, `{{ alphanumeric(12) }}` | Random characters |
| `{{ uuid }}` | A random UUID |
| `{{ date(+1d, YYYY-MM-DD) }}` | A date offset by `ms`, `s`, `m`, `h`, `d` or `w`, formatted with `YYYY`, `MM`, `DD`, `HH`, `mm` and `ss` |
| `{{ timestamp(+10m, s) }}` | A Unix timestamp in `s` or `ms` |

**Global variables** (**Synthetics → Variables**) are shared by all tests. There are four kinds:

- **text**: a plain value.
- **secret**: sealed with the instance key. It is never shown again after saving and is masked
  in every run.
- **TOTP**: a base32 seed, or the `otpauth://` URI behind a 2FA QR code (its digits, period and
  algorithm are used), for one-time passwords (RFC 6238, SHA-1, SHA-256 or SHA-512, 6 to 8 digits,
  a 10 to 120 second period). Use it with `{{ totp('NAME') }}` to log in through 2FA. The seed is
  sealed like a secret. Responders can show the current code to check the setup.
- **from test**: a value extracted by an API test, refreshed on a schedule (every hour by default,
  at least every minute). This suits an auth token that many tests share. **Refresh now** runs the
  test at once.

A private-location runner only receives the variables used by the tests assigned to its location,
or by the runs queued for it.

## Running tests

Tests run in four ways, and every run is kept with its trigger:

- **schedule**: as a monitor, from each of its locations, every interval;
- **manual**: **Run now** on the test page, from any location, with live progress;
- **ci**: from a CI batch;
- **preview**: **Test** in the editor, before saving.

Manual, CI and preview runs are tasks of kind `synthetics` on the long-running task seam (see
[Long-running tasks](ARCHITECTURE.md#long-running-tasks-runnertasksts)). They run inside the
server for the built-in location, or on a private location's runner.

### Alerting

A test alerts like any monitor. The monitor form sets:

- **Failures before down**: how many failed runs in a row open an alert;
- **Retry interval**: run faster while failing, to confirm a failure sooner;
- **Down when failing in** N locations, so one flaky region doesn't page anyone.

Within a run, step retries (API tests) and batch retries (CI) absorb transient failures before
the run counts as failed. Alerts then follow the monitor's service, escalation policy and
notification channels (**Channels**).

## Suites, batches and execution rules

A **suite** (**Synthetics → Suites**) picks tests by a list, by a tag query, or by both:

| Term | Matches |
| --- | --- |
| `checkout` | tests tagged `checkout` |
| `env:*` | any tag starting with `env:` |
| `type:browser` | browser tests |
| `name:login` | names containing "login" |
| `-wip` | excludes tests tagged `wip` |

Terms combine with AND. A suite can also set **overrides** for all its tests and an **execution
rule** per test:

- **blocking**: a failure fails the batch;
- **non_blocking**: a failure is reported but doesn't fail the batch;
- **skipped**: the test doesn't run.

A **batch** is one execution of a set of tests: **Run now**, a suite run from the UI, or a CI
request. It runs each test once per location; a browser test runs all its devices in that run.
Overrides are layered: the suite's, then the batch's, then the test's own. Later layers win,
except variables and headers, which merge:

| Override | Effect |
| --- | --- |
| `startUrl` | Requests to the test's first origin go to this URL instead, for preview deployments. |
| `startUrlSubstitution` | A regex and replacement applied to every URL. |
| `variables`, `headers`, `cookies` | Added to every test. |
| `locations`, `devices` | Where and on what the tests run. |
| `retries` | Retry failed runs (up to 5). A test that passes on retry is marked **flaky**. |
| `timeoutMs`, `executionRule` | Per-run timeout and rule. |

**Synthetics → CI** lists batches with their branch, commit, pull request and pipeline, pass or
fail, flaky and blocking counts and durations. Each run links to its run page.

## CI and the CLI

### CLI

`apps/server/scripts/synthetics-ci.ts` starts a batch, waits for it, prints a summary and exits
with:

- `0` when everything passed (non-blocking failures allowed);
- `1` when a blocking test failed, or the batch was cancelled or timed out;
- `2` on usage or connection errors.

It needs only Node.js 20 and `tsx`. Any CI job can download it from your instance:

```sh
export OPSVORN_URL=https://opsvorn.example.com OPSVORN_API_KEY=vgl_…   # a responder API key
curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" "$OPSVORN_URL/api/v1/synthetics/ci/cli.ts" -o opsvorn-synthetics.ts
npx -y tsx opsvorn-synthetics.ts run --suite smoke --junit reports/synthetics.xml
```

From a checkout of this repository, use `pnpm --filter @opsvorn/server exec tsx scripts/synthetics-ci.ts`
instead.

```text
run                   Run tests in a CI batch and wait (default)
  --suite <name|id>   --tags "<query>"   --test <key|id> (repeatable)
  --start-url <url>   --url-substitution "<regex>=><replacement>"
  --var NAME=value    --header "Name: value"   --location <id>   --device <id>
  --retries <n>       --rule blocking|non_blocking
  --junit <file>      --fail-on-non-blocking   --timeout <minutes>   --no-wait   --json
pull [file]           Write all tests as YAML (default opsvorn-synthetics.yaml, "-" for stdout)
push [file]           Apply a YAML file: --dry-run prints the plan, --prune deletes tests not in it
```

The CLI reads the branch, commit, commit message, author, pull request and pipeline URL from GitHub
Actions, GitLab CI, CircleCI, Buildkite, Jenkins and Azure Pipelines, or from `git`. Override
them with `--meta key=value`. On GitHub Actions it also writes a summary to `$GITHUB_STEP_SUMMARY`.

### GitHub Actions

```yaml
# .github/workflows/synthetics.yml
name: Synthetics
on: [deployment_status]
jobs:
  synthetics:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    env:
      OPSVORN_URL: https://opsvorn.example.com
      OPSVORN_API_KEY: ${{ secrets.OPSVORN_API_KEY }}
    steps:
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: |
          curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" "$OPSVORN_URL/api/v1/synthetics/ci/cli.ts" -o opsvorn-synthetics.ts
          npx -y tsx opsvorn-synthetics.ts run --suite checkout \
            --start-url "${{ github.event.deployment_status.environment_url }}" \
            --junit reports/synthetics.xml
      - if: always()
        uses: actions/upload-artifact@v4
        with: { name: synthetics, path: reports/synthetics.xml }
```

### GitLab CI

```yaml
synthetics:
  stage: test
  image: node:20
  variables:
    OPSVORN_URL: https://opsvorn.example.com   # OPSVORN_API_KEY is a masked CI/CD variable
  script:
    - curl -fsSL -H "Authorization: Bearer $OPSVORN_API_KEY" "$OPSVORN_URL/api/v1/synthetics/ci/cli.ts" -o opsvorn-synthetics.ts
    - npx -y tsx opsvorn-synthetics.ts run --suite smoke --start-url "$CI_ENVIRONMENT_URL" --junit synthetics.xml
  artifacts:
    when: always
    reports:
      junit: synthetics.xml
```

### Testing inside the CI network

Datadog reaches private preview environments through a tunnel. Opsvorn uses a **private location**
instead: start a runner inside the CI job, then run the batch on that location. The runner polls
Opsvorn over HTTPS, so it needs no inbound access, and it can reach anything the job can reach,
including `localhost`.

1. Create a location for CI in **Locations** and copy its runner token into a CI secret
   (`OPSVORN_RUNNER_TOKEN`).
2. Start the runner in the job with `OPSVORN_RUNNER_TASK_CONCURRENCY` of at least 1, because synthetic
   runs are tasks:

```yaml
      - name: Start an Opsvorn runner inside the job's network
        env:
          OPSVORN_RUNNER_TOKEN: ${{ secrets.OPSVORN_RUNNER_TOKEN }}
          OPSVORN_RUNNER_TASK_CONCURRENCY: 2
          OPSVORN_RUNNER_HOST_METRICS: false
        run: |
          mkdir opsvorn-runner
          curl -fsSL "$OPSVORN_URL/install/opsvorn-runner.tgz" | tar -xz -C opsvorn-runner
          node opsvorn-runner/opsvorn-runner.mjs install-browser --with-deps
          node opsvorn-runner/opsvorn-runner.mjs > opsvorn-runner.log 2>&1 &
      - run: npx -y tsx opsvorn-synthetics.ts run --suite smoke --location ci --start-url http://localhost:8080
```

The **Locations** page generates this snippet, and the GitLab one, with your URL and location id
filled in.

### HTTP API for CI

`POST /api/v1/synthetics/ci/batches`, with a responder API key:

```json
{
  "suite": "Checkout",
  "tests": [{ "key": "storefront-purchase", "executionRule": "non_blocking" }],
  "tagQuery": "smoke -wip",
  "overrides": { "startUrl": "https://pr-42.preview.example.com", "retries": { "count": 1, "intervalMs": 5000 } },
  "metadata": { "provider": "github", "repository": "acme/shop", "branch": "feat/cart", "commit": "4be1c0d", "pullRequest": "42" }
}
```

The tests are the union of the suite, `tests` (by id or key) and `tagQuery`. The reply is the batch
with its runs. Then:

- `GET /api/v1/synthetics/ci/batches/:id?wait=60` long-polls, for up to 60 seconds, until the
  batch finishes;
- `GET …/:id/junit` returns JUnit XML: a test suite per test and a test case per run. A blocking
  failure lists every step with its error. Non-blocking failures go to `system-err`, so they don't
  fail the report. Each case links to its run and trace;
- `POST …/:id/cancel` cancels the batch.

## Tests as code

Keep tests in your repository and apply them from CI:

```sh
npx -y tsx opsvorn-synthetics.ts pull opsvorn-synthetics.yaml     # export
npx -y tsx opsvorn-synthetics.ts push opsvorn-synthetics.yaml --dry-run
npx -y tsx opsvorn-synthetics.ts push opsvorn-synthetics.yaml --prune
```

The file lists tests by `key`. Each test has its monitor settings (name, type, schedule, locations,
tags, service, channels by name, severity, thresholds, `minFailingLocations`…) and its `config`:

```yaml
version: 1
tests:
  - key: checkout-api-flow
    name: Checkout API flow
    type: api
    intervalSeconds: 300
    tags: [checkout, smoke]
    config:
      steps:
        - name: Log in
          method: POST
          url: https://shop.example.com/api/login
          bodyType: json
          body: '{"email":"{{ SHOP_USER }}","password":"{{ SHOP_PASSWORD }}"}'
          extract: [{ name: TOKEN, source: json, path: $.token, secure: true }]
          assertions: [{ source: status, operator: eq, target: 200 }]
        - name: Cart
          url: https://shop.example.com/api/cart
          headers: { Authorization: "Bearer {{ TOKEN }}" }
          assertions: [{ source: json, property: $.items, operator: exists }]
```

- `GET /api/v1/synthetics/export?format=yaml|json&ids=…` exports tests. Credentials are masked,
  and a masked value keeps what the test stores today, so a round trip never leaks or loses a
  secret.
- `PUT /api/v1/synthetics/sync` takes `{ tests }` or `{ yaml }` with `dryRun` and `prune`. It
  returns a plan: create, update (with the changed fields), unchanged, delete and errors. Nothing
  is applied unless every entry is valid.
- Every test has a key: the synced key, or else its name slug, shown on the test page. A test
  without a synced key is also matched by name and type, so the first sync adopts existing tests
  instead of duplicating them.

## APM and RUM

Synthetic runs link to what they caused in your backend and your RUM data:

- **API tests** send a W3C `traceparent` with every request, whose parent is the step's span. The
  backend trace therefore hangs under the test in APM, and every step links to **View trace**.
- **Browser tests** add a sampled `traceparent` and `x-opsvorn-synthetics-test-id` /
  `x-opsvorn-synthetics-result-id` headers to document, XHR and fetch requests to first-party
  hosts. First-party hosts are the first page's host plus `emulation.apmHosts`. Third-party hosts
  never see these headers. Requests in the waterfall link to their traces.
- Every page gets `window.__OPSVORN_SYNTHETICS__ = { testId, resultId, location }` before its own
  scripts run. The [RUM SDK](telemetry/rum.md#synthetic-sessions) marks those sessions synthetic,
  so they stay out of real-user numbers. It also records the test and result ids, which lets the
  run page link to **View RUM session**.
- Scheduled runs, on the built-in location or a runner, use the monitor id as the test id and add
  their location; they have no result id.

## RUM coverage

**Synthetics → RUM coverage** compares what real users do, from RUM, with what your browser tests
do. It shows the pages and actions where a broken release would reach customers before any test
noticed.

- A page (a RUM route such as `/products/?`) is **tested** when a synthetic session viewed it in
  the window.
- An action is **covered** when a synthetic session performed an action with the same name on the
  same page.
- Real-user numbers count only sessions that are not synthetic: views, sessions, errors and share
  of views per page; count, sessions and frustrations (rage, dead and error clicks) per action.
- The test that covered a page comes from `context.synthetics.testId`, which the RUM SDK copies
  from `window.__OPSVORN_SYNTHETICS__`. That id comes from the browser, so Opsvorn names a test only
  when the id matches an existing test.
- Synthetic sessions without a valid test id are counted under **Other synthetic sessions**: runs
  from runners older than the server, and any other robot that sets the marker.

The page has:

- totals: the share of real-user views on tested pages, pages tested, actions covered, and
  synthetic sessions;
- **Biggest gaps**: the busiest untested page, the untested action that frustrated users most, and
  the untested page with the most errors;
- **Pages**, busiest first, with an **Untested** filter. **Create test** opens a new browser test
  that starts at the page's URL (`/monitors/new?type=browser&url=…`), and the arrow opens the page
  in RUM;
- **Actions** and **Tests in RUM**: what each test exercised and when it last ran.

The window is 24 hours, 7 days (the default) or 30 days. With several RUM applications, a picker
chooses one; the default is the application that received events last. URLs are shown without
their query string and fragment. At most 300 pages and 300 actions are listed, busiest first; the
totals count all of them.

The demo creates (or reuses) the **Acme Shop** RUM application, replays a week of shop traffic,
and turns each recent run of **Storefront purchase** into a synthetic session that names the test.
Scheduled synthetic sessions cover `/`, `/products/?` and `/cart`. That leaves `/search` and the
frustrated **Checkout** and **Apply coupon** clicks untested.

## Private locations

**Locations** lists every location with its status, runner version, the checks and tasks it runs,
and the monitors assigned to it.

- **Add location** issues a runner token, shown once. **Rotate token** replaces it; the old token
  stops working at once.
- **Connect from** on databases, warehouses, SNMP devices, network discovery, path tests and
  certificates sends those connections through the location, so Opsvorn can read what only your
  network can reach. The runner needs no open port: it asks Opsvorn for work over HTTPS. A location
  can't be deleted while something is read from it.
- **Alert when a runner stops** creates a fleet alert rule that pages a service or notifies
  channels when a runner has not been in touch for 5 minutes. Without a runner there are no
  results: monitors that were up and run only there change to **Pending** after three intervals (at
  least two minutes longer than one interval). A monitor that was down stays down.
- **Install** shows a ready-made setup for a shell, an env file, Docker, Docker Compose, Kubernetes
  (a Secret and a Deployment sized for its browser concurrency), systemd, GitHub Actions and
  GitLab CI.

A runner reads:

- `OPSVORN_URL` and `OPSVORN_RUNNER_TOKEN`;
- `OPSVORN_RUNNER_CONCURRENCY`: checks at once;
- `OPSVORN_RUNNER_TASK_CONCURRENCY`: synthetic runs, load tests and RPA bots at once (default 2, 0
  for none; allow about 512 MB of memory per browser);
- `OPSVORN_BROWSER_PATH`: an installed Chromium.

Runners fetch the variables, subtests and baselines their tests need from
`GET /api/v1/synthetics/runner/context` with their token. They only get those used by tests
assigned to their location or queued for it. They upload the step screenshots and visual-diff
images of scheduled browser runs to `POST /api/v1/runner/artifacts` while they hold the check.

## API reference

All routes are under `/api/v1`. Reads need a viewer and writes a responder, unless noted.

| Route | Purpose |
| --- | --- |
| `GET /synthetics/overview` | All API and browser tests with uptime, last result per location, flakiness and recent batches |
| `GET /synthetics/coverage` | RUM coverage of one application (`appId`, `window`: `24h`, `7d` or `30d`). An unknown `appId` is a 404. |
| `GET /synthetics/tests/:id` | Test detail: per-location uptime and duration, key, suites |
| `GET /synthetics/tests/:id/results` | Run history (`trigger`, `status`, `location`, `before`, `limit`) |
| `POST /synthetics/tests/:id/run` | Run now (`locations`, `devices` for browser tests, `mobileDevices` or `device` for mobile tests, `overrides`) |
| `GET /synthetics/runs`, `GET /synthetics/runs/:id` | Runs, and one run with steps, artifacts and logs. A numeric id is a scheduled result. |
| `POST /synthetics/runs/:id/cancel` | Cancel a queued or running run |
| `POST /synthetics/runs/:id/baselines` | Accept a visual step's screenshot as its baseline (`step`, `device`) |
| `GET /synthetics/baselines/:id.png` | A baseline image |
| `POST /synthetics/preview` | Run an unsaved test (the editor's **Test**) |
| `POST /synthetics/ci/batches`, `GET /synthetics/ci/batches[/:id]` | CI batches (`?wait=` long-polls) |
| `GET /synthetics/ci/batches/:id/junit`, `POST …/cancel` | JUnit XML; cancel |
| `GET /synthetics/ci/cli.ts` | The CLI |
| `GET/POST/PUT/DELETE /synthetics/suites[/:id]`, `POST /synthetics/suites/:id/run` | Suites |
| `GET/POST/PUT/DELETE /synthetics/variables[/:id]` | Global variables |
| `GET /synthetics/variables/:id/totp`, `POST …/refresh` | Current TOTP code; refresh a from-test variable |
| `GET /synthetics/export`, `PUT /synthetics/sync` | Tests as code |
| `POST /synthetics/import-recording` | Convert a Chrome Recorder or Playwright recording into steps |
| `/synthetics/recorder/sessions[/:id[/stream|frame|input|inspect|assert|steps]]` | The live recorder |
| `GET /synthetics/runner/context` | Runner token only: variables, subtests and baselines for a private location |

## Limits

| What | Limit |
| --- | --- |
| API test steps | 50, with 50 assertions and 50 extractions each |
| Browser test steps | 100 |
| Request body | 1 MB |
| Network entries, console messages, APM spans per browser run | 300, 200, 100 |
| Step screenshot | 300 KB JPEG (re-encoded at lower quality if larger, then dropped) |
| Visual screenshot | 8 MB of base64 PNG |
| Runs per batch | 200 |
| Retries per run | 5, at most 10 minutes apart |
| Run logs kept | 500 lines |
| Live recorder | 2 sessions per server, 15 minutes idle, 200 steps |
| Batch long-poll | `wait` up to 60 seconds |
| Sync | 1000 tests, 10 MB |

## Development

```sh
pnpm --filter @opsvorn/server exec tsx scripts/dev-e2e.ts      # seeded server on :4015
pnpm --filter @opsvorn/server exec vitest run test/synthetics-unit.test.ts test/synthetics-api.test.ts \
  test/synthetics-cli.test.ts test/synthetics-visual.test.ts test/synthetics-browser.test.ts \
  test/synthetics-coverage.test.ts
```

`synthetics-browser.test.ts` and the recorder tests launch a real Chromium (`playwright-core`,
or `OPSVORN_BROWSER_PATH`). Without a browser they are skipped.

## Known limitations

- Scheduled runs on a private location keep their result, step list and timings, but not step
  screenshots or visual images: the runner's check path has no artifact upload. **Run now** and CI
  runs on the same location keep everything.
- Visual comparisons need screenshots of the same size. A responsive layout that changes height
  fails with a size message until the new screenshot is accepted.
- Baselines that a test no longer references are removed when the test is deleted or when a new
  baseline is accepted for it, not when the test is saved.
- The recorder doesn't capture drag and drop, file uploads or iframes. Add those steps in the
  editor.
- RUM coverage can't name the test behind a scheduled run: the scheduler doesn't pass the monitor
  id to the browser engine. On-demand and CI runs name their test.
- Network steps run where the test runs, on the Opsvorn server or a private location. Ping steps need
  the `ping` binary there. TLS steps trust the system CA store only. There are no gRPC, WebSocket or
  UDP steps yet.
