# Mobile RUM and crash reporting

Opsvorn collects real-user data and crashes from iOS, Android, React Native, Flutter and Kotlin
Multiplatform apps. It shows crash-free rates per release, crash issues with symbolicated stack
traces and breadcrumbs, app vitals (start-up time, frozen frames, ANRs and hangs), and it pages
on-call when a release goes bad.

For scripted Android and iOS journeys (sign-in, checkout, screenshots), see
[Mobile app tests](synthetics.md#mobile-app-tests). They are separate from real-user telemetry.

There is no Opsvorn mobile SDK to adopt. The intake speaks the **Datadog RUM wire format**, so apps
keep the official open-source Datadog SDKs (`dd-sdk-ios`, `dd-sdk-android`,
`@datadog/mobile-react-native`, `datadog_flutter_plugin`, `dd-sdk-kotlin-multiplatform`) and only
change two settings: the **custom endpoint** (your Opsvorn URL) and the **client token** (an Opsvorn
`vrc_…` token). Symbol files are uploaded with `datadog-ci` (pointed at Opsvorn) or with `curl`.

Every mobile event is also stored as RUM data (sessions, views, actions, resources and errors), so
the RUM explorer, `rum.*` metrics and session timelines work for apps too. Logs and traces sent by
the same SDKs land in Logs and APM, tagged with the app's service and env.

| Piece | Where |
| --- | --- |
| Datadog-compatible intake (`/api/v2/rum`, `/api/v2/rum/logs`, `/api/v2/rum/spans`, `/api/v2/srcmap`) | `apps/server/src/api/mobile.ts` (`mobileRootRoutes`) |
| Event parsing (Datadog RUM schema, crashes, vitals, app starts) | `telemetry/mobile/ddrum.ts` |
| Ingest: app resolution, RUM storage, mobile facts, crash grouping | `telemetry/mobile/ingest.ts`, `fingerprint.ts`, `issues.ts`, `apps.ts` |
| Stack parsing (Apple, JVM, NDK, Dart, JavaScript) | `telemetry/mobile/stack.ts` |
| Symbol files: storage, matching, re-symbolication | `telemetry/mobile/symbols.ts` |
| Symbol parsers | `sourcemap.ts`, `r8.ts`, `macho.ts`, `dwarf.ts`, `elf.ts`, `native.ts`, `zip.ts`, `multipart.ts` |
| Datadog span envelopes on Zipkin's `/api/v2/spans` | `telemetry/mobile/ddspans.ts` |
| Read side: overview, issues, crashes, vitals, releases | `telemetry/mobile/queries.ts` |
| Monitors and background loops | `telemetry/mobile/monitors.ts`, `runtime.ts` |
| Export for the error inbox | `telemetry/mobile/export.ts` |
| HTTP API (`/api/v1/mobile/*`) | `apps/server/src/api/mobile.ts` (`mobileRoutes`) |
| Types shared with the web UI (`@shared/mobile`) | `apps/server/src/shared/mobile.ts` |
| Web UI (`/mobile/*`) | `apps/web/src/pages/mobile/` |
| Demo seed and dev server | `apps/server/scripts/demo-mobile.ts`, `scripts/dev-mobile.ts` |
| Tests | `apps/server/test/mobile-unit.test.ts`, `mobile-intake.test.ts`, `mobile-api.test.ts` |

## Quick start

1. Open **Mobile** and choose **New app**. Give it a name, a platform, the `service` and `env` its
   events are tagged with and, optionally, the bundle id and the service that gets paged.
2. Open the app's **Setup** tab. It shows the client token, the endpoints and a ready-to-paste
   SDK configuration for each platform with the token and endpoints filled in (see
   [SDK settings](#sdk-settings)).
3. Add a symbol upload to your release pipeline (see [Symbol files](#symbol-files)).
4. Run the app, or press **Send test crash** on the Setup tab. The test crash goes through the
   public intake like a real one, so it checks the whole path: intake, grouping and the issue list.

Apps already reporting to Datadog can keep their Datadog application id: add it under
**Datadog application ids** in the app's settings so events that carry it resolve to the Opsvorn app.

## Intake

### Endpoints

All intake routes are mounted at the server root, at the paths the Datadog SDKs use, so a custom
endpoint is just your Opsvorn base URL plus the path.

| Path | Accepts |
| --- | --- |
| `POST /api/v2/rum` | RUM events: newline-delimited JSON, one event per line, optionally gzip or deflate encoded. With `?ddforward=` (the browser SDK's `proxy` option) it also routes `/api/v2/rum`, `/api/v2/logs` and `/api/v2/spans`; forwarded replay and profiling uploads get a 202 and are dropped. |
| `POST /api/v2/rum/logs` | Datadog logs (JSON array or NDJSON). Stored in Logs with the app's service and `env:` tag. |
| `POST /api/v2/rum/spans` | Datadog spans (the mobile SDKs' NDJSON `{"spans":[…],"env":…}` envelopes). Stored in APM. |
| `POST /api/v2/srcmap` | `datadog-ci` symbol uploads (source maps, dSYMs, Flutter and NDK symbols). See [datadog-ci](#with-datadog-ci). |
| `POST /api/v2/spans` | Zipkin's endpoint (telemetry intake) also detects Datadog span envelopes, so an SDK whose trace endpoint points at `/api/v2/spans` works with an ingest key. With a client token, it and `/api/v2/logs` answer `307` to `/api/v2/rum/spans` and `/api/v2/rum/logs`, so the app's rate limit and allowed origins apply. |

### Credentials

The intake reads the credential from the `DD-API-KEY` header (what the mobile SDKs send),
`?dd-api-key=` (the browser SDK), `X-Opsvorn-RUM-Token` or `?token=`.

| Credential | Events go to |
| --- | --- |
| The app's client token (`vrc_…`) | That app. The recommended setting: it is safe to embed in an app binary, can only write RUM data for its own app, and can be rotated on the Setup tab. |
| An ingest key (`vgi_…`) or a user API key (`vgl_…`) | The app whose Opsvorn id or Datadog application id matches the event's `application.id`. An unknown id from a mobile SDK creates a new app named after the event's service. For forwarders and server-side relays; don't ship keys in apps. |
| None, or a Datadog client token (`pub…`) | Only apps that list the event's `application.id` under **Datadog application ids** and have **Require the client token** turned off. Useful while migrating: point the custom endpoint at Opsvorn before the new token ships. Logs and traces always need a client token or key. |

Browser SDK traffic (events without a mobile `source`) is accepted for browser RUM apps with
their client token and stored in RUM only.

### What is stored

- **Platform.** The event's `source` (or the `ddsource` query parameter): `ios`, `android`,
  `react-native`, `flutter`, `kotlin-multiplatform` (shown as Kotlin MP), `unity` and `roku`
  (other). Events without one are browser events.
- **Sessions, views, actions, resources, errors and long tasks** go to RUM as they would from the
  browser SDK, with the device, OS and app version in place of the browser.
- **Mobile facts** are kept alongside: sessions with their crash, ANR and hang counts; screens with
  their vitals; app starts; releases (versions and builds); and crashes.
- **Crashes** are `error` events with `error.is_crash: true` (fatal crashes) or an
  `error.category` of `ANR`, `App Hang` or `Watchdog Termination` (non-fatal unless `is_crash` is
  also set). The intake reads the threads (`error.threads`), binary images
  (`error.binary_images`: uuid, arch, load and max address, `is_system`), `error.meta`, a custom
  `error.fingerprint`, the build (`build_version`/`build_id`) and architecture, and the device
  state at the time: connectivity, battery, power saving, locale, time zone, viewport, the freeze
  duration of hangs and the event's context (up to 8 KB).
- **Stack format** follows `error.source_type`: `ios` (Apple crash report frames), `android` (JVM
  traces, or NDK tombstone frames when they contain `pc` lines), `flutter` (Dart), `react-native`
  (JavaScript). Without it the format is detected from the stack text.
- `telemetry` events (SDK self-diagnostics) and `view_update` partial updates are dropped.
- **Sampling.** The app's session sample rate applies per session (the same session id always gets
  the same decision); Synthetics sessions are always kept and are excluded from crash-free rates
  and metrics.

### Responses and limits

| Response | When |
| --- | --- |
| `202 {"accepted","rejected","dropped","errors"?}` | Some events were stored. `errors` lists up to 10 distinct reasons for rejected events. |
| `400 {"error","errors"}` | Nothing in the payload was usable. |
| `401` / `403` | Bad, revoked or missing credential; origin not allowed for the app. |
| `413` | Body over 8 MB (32 MB decompressed). |
| `429` with `retry-after` | More than `OPSVORN_RUM_RATE_LIMIT` events per second for the app or key (burst of 10 seconds' worth). |

- At most 5000 events per payload.
- RUM events may be up to 24 hours old (SDKs upload batches stored while offline). Crash reports
  may be up to 7 days old (they are sent on the next launch), capped by the RUM retention.
- Session ids must be 8 to 64 characters of `A-Z a-z 0-9 _ -` (UUIDs).
- CORS: requests with an `Origin` must come from one of the app's allowed origins. Native SDKs send
  no `Origin`.

## SDK settings

The Setup tab renders these with the app's token, application id, service, env and endpoints
filled in. `opsvorn.example.com` below stands for the address of your Opsvorn, and `<application id>` is the
Opsvorn app id or a Datadog application id listed on the app.

### iOS (dd-sdk-ios 2.x)

Add `https://github.com/DataDog/dd-sdk-ios` with Swift Package Manager (products `DatadogCore`,
`DatadogRUM`, `DatadogCrashReporting`, `DatadogLogs`, `DatadogTrace`), then in
`application(_:didFinishLaunchingWithOptions:)`:

```swift
Datadog.initialize(
  with: Datadog.Configuration(clientToken: "vrc_…", env: "prod", service: "shop-ios"),
  trackingConsent: .granted
)
RUM.enable(with: RUM.Configuration(
  applicationID: "<application id>",
  uiKitViewsPredicate: DefaultUIKitRUMViewsPredicate(),
  uiKitActionsPredicate: DefaultUIKitRUMActionsPredicate(),
  urlSessionTracking: .init(),
  appHangThreshold: 0.25,
  customEndpoint: URL(string: "https://opsvorn.example.com/api/v2/rum")
))
CrashReporting.enable()
Logs.enable(with: Logs.Configuration(customEndpoint: URL(string: "https://opsvorn.example.com/api/v2/rum/logs")))
Trace.enable(with: Trace.Configuration(customEndpoint: URL(string: "https://opsvorn.example.com/api/v2/rum/spans")))
```

Enable crash reporting before anything else can crash. Hangs longer than `appHangThreshold`
seconds are reported as app hangs.

### Android (dd-sdk-android 2.x)

```kotlin
// build.gradle.kts
implementation("com.datadoghq:dd-sdk-android-rum:2.+")
implementation("com.datadoghq:dd-sdk-android-ndk:2.+")   // native (NDK) crashes
implementation("com.datadoghq:dd-sdk-android-logs:2.+")
implementation("com.datadoghq:dd-sdk-android-trace:2.+")

// Application.onCreate()
val config = Configuration.Builder(
    clientToken = "vrc_…",
    env = "prod",
    variant = BuildConfig.FLAVOR,
    service = "shop-android",
).build()
Datadog.initialize(this, config, TrackingConsent.GRANTED)

Rum.enable(
    RumConfiguration.Builder("<application id>")
        .useCustomEndpoint("https://opsvorn.example.com/api/v2/rum")
        .trackUserInteractions()
        .trackLongTasks()
        .trackNonFatalAnrs(true)
        .build()
)
NdkCrashReports.enable()
Logs.enable(LogsConfiguration.Builder().useCustomEndpoint("https://opsvorn.example.com/api/v2/rum/logs").build())
Trace.enable(TraceConfiguration.Builder().useCustomEndpoint("https://opsvorn.example.com/api/v2/rum/spans").build())
```

Upload the R8 or ProGuard `mapping.txt` of every release build so stack traces are deobfuscated.

### React Native (`@datadog/mobile-react-native`)

```tsx
import { DatadogProvider, DatadogProviderConfiguration } from '@datadog/mobile-react-native';

const config = new DatadogProviderConfiguration(
  'vrc_…',
  'prod',
  '<application id>',
  true, // track interactions
  true, // track resources
  true, // track errors
);
config.serviceName = 'shop-rn';
config.nativeCrashReportEnabled = true;
config.customEndpoints = {
  rum: 'https://opsvorn.example.com/api/v2/rum',
  logs: 'https://opsvorn.example.com/api/v2/rum/logs',
  trace: 'https://opsvorn.example.com/api/v2/rum/spans',
};

export default function Root() {
  return (
    <DatadogProvider configuration={config}>
      <App />
    </DatadogProvider>
  );
}
```

JavaScript errors need the bundle's source map; native crashes need the dSYMs (iOS) and the R8
mapping (Android).

### Flutter (`datadog_flutter_plugin`)

```dart
final configuration = DatadogConfiguration(
  clientToken: 'vrc_…',
  env: 'prod',
  site: DatadogSite.us1,
  service: 'shop-flutter',
  nativeCrashReportEnabled: true,
  loggingConfiguration: DatadogLoggingConfiguration(customEndpoint: 'https://opsvorn.example.com/api/v2/rum/logs'),
  rumConfiguration: DatadogRumConfiguration(
    applicationId: '<application id>',
    customEndpoint: 'https://opsvorn.example.com/api/v2/rum',
  ),
);
await DatadogSdk.runApp(configuration, TrackingConsent.granted, () async {
  runApp(const MyApp());
});
```

The custom endpoints take precedence over `site`. Build with `--obfuscate --split-debug-info` and
upload the Dart symbols to symbolicate obfuscated builds.

### Kotlin Multiplatform (`dd-sdk-kotlin-multiplatform`)

```kotlin
val config = Configuration.Builder(clientToken = "vrc_…", env = "prod")
    .trackCrashes(true)
    .build()
Datadog.initialize(context, config, TrackingConsent.GRANTED)

Rum.enable(
    RumConfiguration.Builder("<application id>")
        .useCustomEndpoint("https://opsvorn.example.com/api/v2/rum")
        .trackLongTasks()
        .build()
)
Logs.enable(LogsConfiguration.Builder().useCustomEndpoint("https://opsvorn.example.com/api/v2/rum/logs").build())
```

Upload dSYMs for the iOS framework and the R8 mapping for Android.

### Other clients (HTTP)

Anything that can post NDJSON can report: one Datadog RUM event per line, `ddsource` for the
platform. Unity and other frameworks that wrap the native Datadog SDKs only need the RUM endpoint
as their custom endpoint.

```bash
curl -X POST "https://opsvorn.example.com/api/v2/rum?ddsource=android" \
  -H "DD-API-KEY: vrc_…" -H "Content-Type: text/plain" \
  --data-binary '{"type":"error","date":1765000000000,"application":{"id":"<application id>"},"session":{"id":"0f3a1c52-6d0e-4bfb-9a51-2f1f5f6a8d10","type":"user"},"view":{"id":"5d2c…","name":"Main"},"service":"shop-android","version":"1.0.0","error":{"source":"source","is_crash":true,"type":"java.lang.IllegalStateException","message":"Boom","stack":"java.lang.IllegalStateException: Boom\n\tat com.example.Main.run(Main.kt:42)"}}'
```

## Symbol files

Release builds ship without symbols: iOS frames are addresses, R8 renames Android classes, Flutter
and React Native minify their code. Upload the symbol files of every release and Opsvorn rewrites
crash frames to function, file and line.

| Kind | Files | Matched to crashes by |
| --- | --- | --- |
| `macho` | dSYM bundles (zipped or not), Mach-O binaries; universal binaries are split per architecture. Function names come from the symbol table and file:line from the DWARF line table. | The binary image UUID and architecture. |
| `elf` | Android NDK `.so` files with debug info, Flutter `.symbols` files from `--split-debug-info`. | The GNU build id, otherwise the library name and architecture within the same service and version. |
| `r8` | R8 / ProGuard `mapping.txt` (classes, methods, fields, inlined frames and line ranges). | The build id or `pg_map_id` when the crash carries one, otherwise the service and version, preferring the same build. |
| `sourcemap` | JavaScript source maps (React Native bundles, `index.android.bundle.map`, `main.jsbundle.map`). | Service, version and bundle file name; a single map for the platform is used when names differ (React Native). |

The kind is detected from the content: `{` for source maps, `# compiler: R8`, `pg_map_id` or
`class -> obfuscated:` lines for mappings, Mach-O and ELF magic numbers for binaries. Zip archives
are scanned for `*.dSYM/Contents/Resources/DWARF/*`, `.so`, `.symbols`, `.map`, `.txt`,
`.debug` and extension-less files.

A file replaces an earlier one with the same debug id and architecture (or the same name, service,
version and architecture; for mappings the same build id, or the same service, version and build).
Files are stored gzip-compressed in the database and kept until deleted, independent of RUM
retention. **Mobile → Symbols** lists them with their kind, platform, debug id, size and source,
and uploads files from the browser. An app's overview warns when crashes have frames that could
not be symbolicated, and each such crash lists the images whose symbols are missing (for example
the dSYM of one build).

**Late uploads.** Crashes that arrive before their symbols are not lost: each upload
re-symbolicates up to 2000 stored crashes of the matching app and version (newest first). The
upload waits up to 5 seconds (2 seconds for `datadog-ci`) and reports
`{"matched","updated","regrouped","pending"}`; the rest continues in the background. A crash whose
frames change can move to a different issue (`regrouped`). The **Symbolicate again** button on a
crash does the same for one crash.

### With curl

`POST /api/v1/mobile/symbols` takes a raw body or `multipart/form-data` with a `file` part. It
needs a responder session or an API key (`Authorization: Bearer vgl_…`).

```bash
# Android: R8 mapping of a release build
curl -X POST "https://opsvorn.example.com/api/v1/mobile/symbols" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -F service=shop-android -F version=4.12.1 -F build=41201 \
  -F file=@app/build/outputs/mapping/release/mapping.txt

# iOS: zipped dSYMs
curl -X POST "https://opsvorn.example.com/api/v1/mobile/symbols" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -F service=shop-ios -F version=4.12.1 -F file=@MyApp.dSYMs.zip

# Raw body: the parameters go in the query string
curl -X POST "https://opsvorn.example.com/api/v1/mobile/symbols?kind=sourcemap&platform=android&service=shop-rn&version=2.3.0&name=index.android.bundle" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" --data-binary @index.android.bundle.map
```

Fields (multipart fields or query parameters): `kind` (`sourcemap`, `r8`, `macho`, `elf`; detected
when omitted), `platform`, `service`, `version`, `build`, `name`, `debugId`, `arch`. The reply is
`201 {"files":[…],"replaced":n,"resymbolication":{…}}`.

### With datadog-ci

`datadog-ci` uploads to `POST /api/v2/srcmap` when its intake URLs point at Opsvorn. Use an ingest
key (`vgi_…`, from **Data sources → Ingest keys**) as the API key:

```bash
export DATADOG_API_KEY=vgi_…
export DATADOG_SOURCEMAP_INTAKE_URL=https://opsvorn.example.com
export DATADOG_DSYM_INTAKE_URL=https://opsvorn.example.com

# iOS dSYMs (a folder, an .xcarchive's dSYMs or a zip)
npx @datadog/datadog-ci dsyms upload ./build/MyApp.xcarchive/dSYMs

# React Native bundle and source map
npx @datadog/datadog-ci react-native upload --platform ios --service shop-rn \
  --bundle main.jsbundle --sourcemap main.jsbundle.map \
  --release-version 2.3.0 --build-version 230

# Flutter: Dart symbols, plus the Android mapping and iOS dSYMs
flutter build apk --obfuscate --split-debug-info=build/symbols
npx @datadog/datadog-ci flutter-symbols upload --service-name shop-flutter \
  --dart-symbols-location build/symbols --android-mapping --ios-dsyms

# NDK libraries
npx @datadog/datadog-ci elf-symbols upload app/build/intermediates/merged_native_libs/release
```

Supported upload types (the `type` of the multipart `event` part): `js_sourcemap`,
`react_native_sourcemap`, `jvm_mapping_file`, `ios_symbols`, `ndk_symbol_file`,
`flutter_symbol_file` and `elf_symbol_file`. The reply is `202` with the same body as above.

## Crash issues

Crashes with the same cause are grouped into an **issue** (Mobile → app → Crashes):

1. A custom `error.fingerprint` set by the app always wins.
2. Otherwise the fingerprint hashes the crash kind, the normalized error type (`(#n)` counters
   removed) and the **top 5 in-app frames** after symbolication: module, function and file name,
   with Kotlin lambda and Swift closure suffixes normalized so they are stable across builds. A
   frame that could not be symbolicated contributes its image and offset.
3. A crash with no in-app frames uses its top 5 frames plus its normalized message; a crash with no
   frames at all uses the message (URLs, e-mail addresses, UUIDs, hex values and numbers
   replaced).

Frames are **in-app** when they belong to the app's own binaries or packages: not system images
(`is_system`, `/system/lib64/…`), not platform or library packages (`java.*`, `android.*`,
`kotlin.*`, `okhttp3.*`, `com.facebook.react.*` and similar), not `dart:` or `package:flutter/`,
and not `node_modules`. The first in-app frame is the issue's **culprit**.

Each issue tracks its count, affected users and sessions, first and last seen, the first and last
version, and its status:

- **Open**, **Resolved** (optionally "in version X") or **Ignored**.
- **New** issues are those first seen in the last 24 hours.
- **Regressions.** A crash after an issue was resolved reopens it and records `regressedAt` and
  the version. When the issue was resolved in a version, only crashes from that version or later
  count (versions compare numerically: `4.12.10` > `4.12.9`), so stragglers on old builds don't
  reopen a fixed issue.

The issue page shows the crash trend, the split by version, OS version and device, and the
recent crashes. Each crash shows the symbolicated stack trace, every thread, the breadcrumbs (the
session's views, taps, requests, errors, long tasks and logs in the 15 minutes before the crash,
up to 80), the binary images, the raw report, the device state, and a link to the RUM session.

## Vitals

**Mobile → app → Vitals** breaks each vital down by version, device model, OS version or country,
with time series.

| Vital | Definition |
| --- | --- |
| Sessions, views | Sampled, non-synthetic sessions that started in the range; screens viewed. |
| Cold start p50 / p90 | Time to initial display of cold launches: `application_start` actions (`loading_time`) and `app_launch` vitals (`ttid`). Pre-warmed launches (iOS) are excluded; one launch per session within 10 seconds counts once. |
| Warm start p50 / p90 | The same for `startup_type: warm_start`. |
| Frozen frames per hour | Frames over 700 ms (`view.frozen_frame.count`) per hour of time spent on screens. |
| Slow frames per hour | Frames that missed their deadline (`view.slow_frames`) per hour on screen. |
| Refresh rate | Average screen refresh rate (`view.refresh_rate_average`, fps). |
| CPU | Average CPU ticks per second (`view.cpu_ticks_per_second`). |
| Memory | Average memory use per screen (`view.memory_average`), in MB. |
| ANR rate | Percent of sessions with at least one ANR (Android: the main thread blocked for 5 seconds). |
| Hang rate | Percent of sessions with at least one app hang (iOS: the main thread blocked longer than `appHangThreshold`). |
| Crash-free sessions | See below. |

## Crash-free rate and release health

- **Crash-free sessions** = 100 × (1 − sessions with a fatal crash ÷ sessions).
- **Crash-free users** = the same over users (`usr.id`, or the session for anonymous users).
- Synthetics sessions are excluded. ANRs and hangs don't count as crashes unless fatal.
- **Health** per release: **healthy** at 99.5% crash-free sessions or more, **degraded** from 98%,
  **failing** below 98%, and **insufficient data** under 30 sessions.

**Mobile → app → Releases** lists every version with its first and last sighting, builds,
adoption, sessions, crash-free rates, crashes, new issues, cold start p50 and p90, and health. **Compare** puts two
versions side by side, with their issues marked new, ongoing or gone. The first real sighting of a
version also records a **deployment change event** (dedup key `mobile:<appId>:<version>`), so
releases appear on dashboards and in the events stream next to the metrics they moved.

## Metrics

Ingest writes these metrics, tagged `app`, `service`, `env`, `platform` and `version`, so
dashboards, query monitors and SLOs work on mobile data:

| Metric | Kind | Extra tags |
| --- | --- | --- |
| `mobile.sessions` | count | `os` |
| `mobile.views` | count | |
| `mobile.frozen_frames`, `mobile.slow_frames` | count | |
| `mobile.crashes` | count | `kind` (`crash`, `anr`, `app_hang`, `watchdog`), `fatal` |
| `mobile.app_start.duration` | distribution (ms) | `start_type` (`cold`, `warm`, `prewarm`), `os` |
| `mobile.crash_free_sessions`, `mobile.crash_free_users` | gauge (percent), every minute over the last hour | tagged `app`, `service`, `platform`, `env` only |

Events older than 24 hours (late crash reports) and Synthetics sessions don't write metrics.

## Monitors and paging

**Mobile → app → Monitors** (or `/api/v1/mobile/apps/:id/monitors`) alerts on release health:

| Kind | Alerts when | Threshold |
| --- | --- | --- |
| `crash_free_sessions` | crash-free sessions fall below the threshold | percent |
| `crash_free_users` | crash-free users fall below the threshold | percent |
| `anr_rate` | the share of sessions with an ANR or hang rises above the threshold | percent |
| `app_start_p90` | cold start p90 rises above the threshold | ms (1–600000) |
| `new_issue` | an open issue is new or regressed within the window and has at least *threshold* crashes | crash count |

- **Window** (`windowMinutes`, 5 minutes to 7 days, default 60) and **minimum sessions**
  (`minSessions`, default 50; cold starts for `app_start_p90`): groups with fewer samples never
  alert, so a release with three sessions can't page anyone.
- **Version scope** (`versionScope`): `each` (default) evaluates every version separately, so a
  bad release alerts while the healthy ones don't hide it; `latest` only the newest version;
  `all` the app as a whole.
- **Action**: `page` raises an alert on the monitor's service (or the app's), which goes through
  its escalation policy and on-call schedule; `notify` only posts to the selected channels
  (`channelIds`, up to 20). Both can be combined with channels. Severity defaults to high.
- Alerts are deduplicated per monitor and group (`mobile:<appId>:<monitorId>:<version>`, or
  `…:issue:<id>` for issues) and resolve themselves when the group recovers with enough data, or
  (scope `each`) when the version is no longer in use.
- **Evaluate now** (`POST …/monitors/:monitorId/evaluate`) runs a monitor immediately and returns
  the groups and their values.

Background loops (leader only): `mobile-monitors` (every 60 s), `mobile-crash-free-gauges` (60 s)
and `mobile-retention` (5 min; deletes mobile sessions, views, app starts and crashes older than
`OPSVORN_RUM_RETENTION_DAYS`, and issues and releases not seen since; symbol files are kept).

## API

All under `/api/v1`. Reads need the viewer role, writes responder, deletes admin. Ranges take
`from` and `to` in epoch milliseconds (default: the last 24 hours; at most 90 days) and an optional
`version`.

| Endpoint | Purpose |
| --- | --- |
| `GET /mobile/apps`, `POST /mobile/apps` | List apps with 24-hour stats; create an app. |
| `GET`, `PATCH`, `DELETE /mobile/apps/:id` | One app (with its client token and endpoints); update; delete (admin). |
| `POST /mobile/apps/:id/rotate-token` | New client token; the old one stops working immediately. |
| `GET /mobile/apps/:id/overview` | Crash-free sessions and users, health, vitals summary, series, top issues, versions. |
| `GET /mobile/apps/:id/issues` | Issues: `status`, `kind`, `query`, `sort` (`count`, `users`, `last`, `first`), `limit` (≤ 500). |
| `GET`, `PATCH /mobile/apps/:id/issues/:issueId` | Issue detail with its latest crash and breadcrumbs, distributions and trend; set `status` (and `resolvedInVersion`). |
| `GET /mobile/apps/:id/crashes/:crashId` | One crash with all threads, binary images, state and breadcrumbs. |
| `POST /mobile/apps/:id/crashes/:crashId/symbolicate` | Symbolicate a crash again with the current symbol files. |
| `GET /mobile/apps/:id/vitals?by=version\|device\|os\|country` | Vitals breakdown and series. |
| `GET /mobile/apps/:id/releases`, `GET …/releases/compare?base=&target=` | Release health; side-by-side comparison. |
| `GET`, `POST /mobile/apps/:id/monitors`, `PATCH`, `DELETE …/monitors/:monitorId`, `POST …/evaluate` | Monitors. `GET /mobile/monitors` lists all apps' monitors. |
| `GET /mobile/symbols`, `POST /mobile/symbols`, `DELETE /mobile/symbols/:id` | Symbol files (`q`, `service`, `version`, `kind`, `limit` filters); upload; delete (admin). |

App fields: `name`, `platform`, `service`, `env`, `bundleId`, `ddApplicationIds` (up to 20),
`requireToken`, `serviceId` (the service paged by monitors) and `sessionSampleRate` (0–100).

## Error inbox

`telemetry/mobile/export.ts` lists crashes in a normalized, platform-neutral shape so a unified
error inbox (team errors) can show mobile crashes next to backend and browser errors without
reading mobile tables:

```ts
listMobileCrashEvents(ctx, { from, to, limit, appId?, services?, env?, includeNonFatal? }): Promise<MobileCrashEvent[]>
listMobileCrashGroups(ctx, { from, to, limit, appId?, services?, env? }): Promise<MobileCrashGroup[]>
mobileCrashFree(ctx, appId, from, to, version?): Promise<CrashFreeStats>
```

A `MobileCrashEvent` has `ts`, `source: 'mobile'`, `service`, `app`, `env`, `version`, `platform`,
`errorType`, `message`, `frames` (symbolicated, up to 50), `handled: false`, `fatal`, `kind`,
`userId`, `sessionId`, `issueId`, `fingerprint`, `crashId` and `url` (the crash in the Opsvorn UI).
Events come newest first; `limit` defaults to 500 (at most 5000) and `includeNonFatal` to true
(ANRs, hangs and non-fatal reports). A `MobileCrashGroup` is the issue (`MobileIssue`: counts,
users, first and last seen, versions, status, culprit) with its app, service, platform, the
crashes in the range and its URL. `CrashFreeStats` has the session and user counts, the crashed
counts, both crash-free rates and the ANR and hang session counts. Binding it as an error source
is one line: `{ name: 'mobile', list: (ctx, q) => listMobileCrashEvents(ctx, q) }`.

## Demo

`pnpm demo` seeds three apps (Acme Shop iOS, Acme Shop Android and Acme Rewards in React Native)
with 14 days of sessions, crashes, symbol files, releases and monitors. All crashes go through
the real intake and symbolication path. The iOS 4.12.0 release breaches the crash-free monitor,
and a live feed keeps sending sessions while the server runs. To work on this area alone, start an
in-memory server that seeds only the workspace, paging and mobile data, with monitors that page:

```sh
PORT=4042 pnpm --filter @opsvorn/server exec tsx scripts/dev-mobile.ts
```

Sign in as `dev@example.com` / `opsvorn-dev-pass`. Pages go to a local webhook receiver, so nothing
leaves the machine; the number of deliveries is printed when the server stops.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPSVORN_BASE_URL` | | The public URL shown in endpoints and SDK snippets. |
| `OPSVORN_RUM_RATE_LIMIT` | 200 | Intake events per second per app or key (burst of 10× that). |
| `OPSVORN_RUM_RETENTION_DAYS` | 30 | Retention of RUM and mobile data; also caps how old an accepted crash may be. |
| `OPSVORN_MOBILE_SYMBOL_MAX_MB` | 64 | Largest symbol upload (1–2048); archives may inflate to 4× that. |
| `OPSVORN_MOBILE_SYMBOL_CACHE_MB` | 256 | In-memory cache of parsed symbol files. |

## Limitations

- Swift and C++ symbols are shown mangled; there is no demangler yet. Dart names come from the ELF
  symbol table only (no Dart file:line), and big-endian Mach-O, ZIP64 archives and Breakpad
  symbol files are not supported.
- Re-symbolication after an upload covers the newest 2000 crashes of the version; the issue a
  crash moves away from keeps its first and last seen times.
- Session replay and profiling uploads are accepted and dropped. Browser source maps uploaded with
  `datadog-ci sourcemaps upload` are stored, but browser RUM errors are not symbolicated with them.
- Monitors and vitals filter by version, not by env; app stats on the apps list cover 24 hours.
