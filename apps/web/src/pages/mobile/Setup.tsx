// Setup of one mobile app: client token and intake endpoints, SDK configuration for each platform
// (the Datadog SDKs only need custom endpoints), symbol uploads, a test crash that checks the whole
// pipeline, and the app's settings.
import { MOBILE_PLATFORM_LABELS, type MobileApp, type MobileAppsResponse, type MobileEndpoints, type MobilePlatform } from '@shared/mobile';
import { shellQuote } from '@shared/aws';
import { clsx } from 'clsx';
import { ArrowRight, CheckCircle2, FileArchive, KeyRound, Pencil, RefreshCw, Send, Trash2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { CodeBlock, CopyField, SectionCard } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { relativeTime } from '../../lib/format';
import { useAction, useDocumentTitle, useServices } from '../../lib/hooks';
import { mobileApi } from './api';
import { AppFormModal } from './Apps';
import { AppRoute, MobileHeader, PLATFORM_META, PlatformIcon } from './common';

export default function MobileSetupPage() {
  return <AppRoute>{(app, data) => <Setup app={app} data={data} />}</AppRoute>;
}

// ------------------------------------------------------------------------------------- SDKs

type Sdk = 'ios' | 'android' | 'react-native' | 'flutter' | 'kmp' | 'http';

const SDKS: Array<{ value: Sdk; label: string; platform: MobilePlatform }> = [
  { value: 'ios', label: 'iOS', platform: 'ios' },
  { value: 'android', label: 'Android', platform: 'android' },
  { value: 'react-native', label: 'React Native', platform: 'react-native' },
  { value: 'flutter', label: 'Flutter', platform: 'flutter' },
  { value: 'kmp', label: 'Kotlin MP', platform: 'kmp' },
  { value: 'http', label: 'HTTP', platform: 'other' },
];

const sdkOf = (p: MobilePlatform): Sdk => (p === 'unity' || p === 'other' ? 'http' : p);

interface Vars {
  token: string;
  appId: string;
  env: string;
  service: string;
  e: MobileEndpoints;
}

interface Snippet {
  install: { label: string; code: string };
  init: { label: string; code: string };
  note: ReactNode;
}

const code = (s: string) => <code className="text-zinc-300">{s}</code>;
const doubleQuote = (s: string) => JSON.stringify(s);
const singleQuote = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`;

export function sdkSnippet(sdk: Sdk, v: Vars): Snippet {
  switch (sdk) {
    case 'ios':
      return {
        install: { label: 'Swift Package Manager: dd-sdk-ios 2.x', code: 'https://github.com/DataDog/dd-sdk-ios\n// products: DatadogCore, DatadogRUM, DatadogCrashReporting, DatadogLogs, DatadogTrace' },
        init: {
          label: 'AppDelegate.swift: application(_:didFinishLaunchingWithOptions:)',
          code: `import DatadogCore
import DatadogCrashReporting
import DatadogLogs
import DatadogRUM
import DatadogTrace

Datadog.initialize(
  with: Datadog.Configuration(clientToken: ${doubleQuote(v.token)}, env: ${doubleQuote(v.env)}, service: ${doubleQuote(v.service)}),
  trackingConsent: .granted
)
RUM.enable(with: RUM.Configuration(
  applicationID: "${v.appId}",
  uiKitViewsPredicate: DefaultUIKitRUMViewsPredicate(),
  uiKitActionsPredicate: DefaultUIKitRUMActionsPredicate(),
  urlSessionTracking: .init(),
  appHangThreshold: 0.25,
  customEndpoint: URL(string: "${v.e.rum}")
))
CrashReporting.enable()
Logs.enable(with: Logs.Configuration(customEndpoint: URL(string: "${v.e.logs}")))
Trace.enable(with: Trace.Configuration(customEndpoint: URL(string: "${v.e.traces}")))`,
        },
        note: <>Enable crash reporting before anything else can crash. App hangs longer than {code('appHangThreshold')} seconds are reported as hangs.</>,
      };
    case 'android':
      return {
        install: {
          label: 'build.gradle.kts',
          code: `implementation("com.datadoghq:dd-sdk-android-rum:2.+")
implementation("com.datadoghq:dd-sdk-android-ndk:2.+")
implementation("com.datadoghq:dd-sdk-android-logs:2.+")
implementation("com.datadoghq:dd-sdk-android-trace:2.+")`,
        },
        init: {
          label: 'Application.onCreate()',
          code: `val config = Configuration.Builder(
    clientToken = ${doubleQuote(v.token)},
    env = ${doubleQuote(v.env)},
    variant = BuildConfig.FLAVOR,
    service = ${doubleQuote(v.service)},
).build()
Datadog.initialize(this, config, TrackingConsent.GRANTED)

Rum.enable(
    RumConfiguration.Builder("${v.appId}")
        .useCustomEndpoint("${v.e.rum}")
        .trackUserInteractions()
        .trackLongTasks()
        .trackNonFatalAnrs(true)
        .build()
)
NdkCrashReports.enable()
Logs.enable(LogsConfiguration.Builder().useCustomEndpoint("${v.e.logs}").build())
Trace.enable(TraceConfiguration.Builder().useCustomEndpoint("${v.e.traces}").build())`,
        },
        note: <>Upload the R8 or ProGuard {code('mapping.txt')} of every release build so stack traces are deobfuscated (below).</>,
      };
    case 'react-native':
      return {
        install: { label: 'Install', code: 'npm install @datadog/mobile-react-native\ncd ios && pod install' },
        init: {
          label: 'App.tsx',
          code: `import {
  DatadogProvider,
  DatadogProviderConfiguration,
} from '@datadog/mobile-react-native';

const config = new DatadogProviderConfiguration(
  ${singleQuote(v.token)},
  ${singleQuote(v.env)},
  ${singleQuote(v.appId)},
  true, // track interactions
  true, // track resources
  true, // track errors
);
config.serviceName = ${singleQuote(v.service)};
config.nativeCrashReportEnabled = true;
config.customEndpoints = {
  rum: '${v.e.rum}',
  logs: '${v.e.logs}',
  trace: '${v.e.traces}',
};

export default function Root() {
  return (
    <DatadogProvider configuration={config}>
      <App />
    </DatadogProvider>
  );
}`,
        },
        note: <>JavaScript errors need the bundle's source map; native crashes need dSYMs (iOS) and the R8 mapping (Android).</>,
      };
    case 'flutter':
      return {
        install: { label: 'Install', code: 'flutter pub add datadog_flutter_plugin' },
        init: {
          label: 'main.dart',
          code: `import 'package:datadog_flutter_plugin/datadog_flutter_plugin.dart';

Future<void> main() async {
  final configuration = DatadogConfiguration(
    clientToken: ${singleQuote(v.token)},
    env: ${singleQuote(v.env)},
    site: DatadogSite.us1,
    service: ${singleQuote(v.service)},
    nativeCrashReportEnabled: true,
    loggingConfiguration: DatadogLoggingConfiguration(customEndpoint: '${v.e.logs}'),
    rumConfiguration: DatadogRumConfiguration(
      applicationId: '${v.appId}',
      customEndpoint: '${v.e.rum}',
    ),
  );
  await DatadogSdk.runApp(configuration, TrackingConsent.granted, () async {
    runApp(const MyApp());
  });
}`,
        },
        note: <>The custom endpoints take precedence over {code('site')}. Build with {code('--split-debug-info')} and upload the Dart symbols to symbolicate obfuscated builds.</>,
      };
    case 'kmp':
      return {
        install: {
          label: 'shared/build.gradle.kts (commonMain)',
          code: `implementation("com.datadoghq:dd-sdk-kotlin-multiplatform-rum:1.+")
implementation("com.datadoghq:dd-sdk-kotlin-multiplatform-logs:1.+")`,
        },
        init: {
          label: 'commonMain: called from the Android Application and the iOS app delegate',
          code: `val config = Configuration.Builder(
    clientToken = ${doubleQuote(v.token)},
    env = ${doubleQuote(v.env)},
)
    .trackCrashes(true)
    .build()
Datadog.initialize(context, config, TrackingConsent.GRANTED)

Rum.enable(
    RumConfiguration.Builder("${v.appId}")
        .useCustomEndpoint("${v.e.rum}")
        .trackLongTasks()
        .build()
)
Logs.enable(LogsConfiguration.Builder().useCustomEndpoint("${v.e.logs}").build())`,
        },
        note: <>Set the service to {code(v.service)} in each platform's configuration. Upload dSYMs for the iOS framework and the R8 mapping for Android.</>,
      };
    case 'http':
      return {
        install: { label: 'No SDK needed', code: '# Any client can post mobile RUM events: newline-delimited JSON, one event per line.' },
        init: {
          label: 'curl',
          code: `SERVICE_JSON=${shellQuote(JSON.stringify(v.service))}
curl -X POST ${shellQuote(`${v.e.rum}?ddsource=android`)} \\
  -H ${shellQuote(`DD-API-KEY: ${v.token}`)} \\
  -H "Content-Type: text/plain" \\
  --data-binary @- <<EOF
{"type":"error","date":$(date +%s000),"application":{"id":"${v.appId}"},"session":{"id":"$(uuidgen)","type":"user"},"view":{"id":"$(uuidgen)","name":"Main"},"service":$SERVICE_JSON,"version":"1.0.0","error":{"source":"source","is_crash":true,"type":"java.lang.IllegalStateException","message":"Boom","stack":"java.lang.IllegalStateException: Boom\\n\\tat com.example.Main.run(Main.kt:42)"}}
EOF`,
        },
        note: (
          <>
            {code('ddsource')} sets the platform ({code('ios')}, {code('android')}, {code('react-native')}, {code('flutter')}, {code('unity')}…). Frameworks that wrap a compatible native SDK only
            need the RUM endpoint as their custom endpoint.
          </>
        ),
      };
  }
}

export function symbolSnippet(sdk: Sdk, v: Vars): Array<{ label: string; code: string }> {
  const datadogCi = `export DATADOG_API_KEY=vgi_…   # an ingest key
export DATADOG_SOURCEMAP_INTAKE_URL=${shellQuote(v.e.symbolIntake)}
export DATADOG_DSYM_INTAKE_URL=${shellQuote(v.e.symbolIntake)}`;
  const upload = (file: string, extra = '') => `curl -X POST ${shellQuote(v.e.symbols)} \\
  -H "Authorization: Bearer $OPSVORN_API_KEY" \\
  -F ${shellQuote(`service=${v.service}`)} -F 'version=<versionName>' -F 'build=<versionCode>'${extra} \\
  -F ${shellQuote(`file=@${file}`)}`;
  const mapping = upload('app/build/outputs/mapping/release/mapping.txt');
  const dsyms = `${datadogCi}\nnpx @datadog/datadog-ci dsyms upload ./build/MyApp.xcarchive/dSYMs`;
  switch (sdk) {
    case 'ios':
      return [
        { label: 'Opsvorn: after archiving (Xcode build phase or CI)', code: upload('MyApp.dSYM.zip', ' -F platform=ios') },
        { label: 'Compatible CLI: after archiving', code: dsyms },
      ];
    case 'android':
      return [{ label: 'After each release build: R8 / ProGuard mapping', code: mapping }];
    case 'react-native':
      return [
        {
          label: 'Opsvorn: after bundling (JavaScript source map)',
          code: upload('main.jsbundle.map', ' -F platform=react-native'),
        },
        {
          label: 'Compatible CLI: source map and dSYMs for native crashes',
          code: `${datadogCi}
npx @datadog/datadog-ci react-native upload --platform ios --service ${shellQuote(v.service)} \\
  --bundle main.jsbundle --sourcemap main.jsbundle.map \\
  --release-version '<version>' --build-version '<build>'`,
        },
      ];
    case 'flutter':
      return [
        {
          label: 'Opsvorn: after an obfuscated build (Dart symbols)',
          code: `flutter build apk --obfuscate --split-debug-info=build/symbols
${upload('build/symbols/app.android-arm64.symbols', ' -F platform=flutter')}`,
        },
        {
          label: 'Compatible CLI: Dart symbols, R8 mapping and dSYMs',
          code: `flutter build apk --obfuscate --split-debug-info=build/symbols
${datadogCi}
npx @datadog/datadog-ci flutter-symbols upload --service-name ${shellQuote(v.service)} \\
  --dart-symbols-location build/symbols --android-mapping --ios-dsyms`,
        },
      ];
    case 'kmp':
      return [
        { label: 'Android: R8 / ProGuard mapping', code: mapping },
        { label: 'Opsvorn: iOS dSYMs', code: upload('MyApp.dSYM.zip', ' -F platform=ios') },
        { label: 'Compatible CLI: iOS dSYMs', code: dsyms },
      ];
    case 'http':
      return [
        {
          label: 'Any symbol file (dSYM zip, Mach-O, ELF .so, mapping.txt, source map)',
          code: `curl -X POST ${v.e.symbols} \\
  -H "Authorization: Bearer $OPSVORN_API_KEY" \\
  -F service=${v.service} -F version=1.0.0 \\
  -F file=@MyApp.dSYM.zip`,
        },
      ];
  }
}

// ------------------------------------------------------------------------------------- test crash

const DEVICES = {
  apple: { os: { name: 'iOS', version: '17.4' }, device: { type: 'mobile', model: 'iPhone15,2', brand: 'Apple', architecture: 'arm64e' } },
  android: { os: { name: 'Android', version: '14' }, device: { type: 'mobile', model: 'Pixel 8', brand: 'Google', architecture: 'arm64-v8a' } },
};

const JVM_STACK = [
  'java.lang.IllegalStateException: Opsvorn test crash',
  '\tat com.opsvorn.test.CheckoutActivity.pay(CheckoutActivity.kt:42)',
  '\tat com.opsvorn.test.CheckoutActivity.onPayClicked(CheckoutActivity.kt:31)',
  '\tat android.view.View.performClick(View.java:7659)',
  '\tat android.os.Handler.handleCallback(Handler.java:958)',
  '\tat android.os.Looper.loop(Looper.java:294)',
  '\tat android.app.ActivityThread.main(ActivityThread.java:8177)',
].join('\n');

interface TestCrash {
  source: string;
  sourceType: string | null;
  type: string;
  stack: string;
  device: keyof typeof DEVICES;
}

function testCrashFor(platform: MobilePlatform): TestCrash {
  const jvm = (source: string): TestCrash => ({ source, sourceType: 'android', type: 'java.lang.IllegalStateException', stack: JVM_STACK, device: 'android' });
  switch (platform) {
    case 'ios':
      return {
        source: 'ios',
        sourceType: 'ios',
        type: 'EXC_BREAKPOINT (SIGTRAP)',
        stack: [
          '0   OpsvornTest                         0x0000000104a3c1f0 CheckoutViewController.pay(_:) + 120',
          '1   OpsvornTest                         0x0000000104a3b9a4 CheckoutViewController.payTapped(_:) + 64',
          '2   UIKitCore                           0x00000001a2b3c4d5 -[UIApplication sendAction:to:from:forEvent:] + 100',
          '3   UIKitCore                           0x00000001a2b3c6e1 -[UIControl sendAction:to:forEvent:] + 120',
          '4   libdyld.dylib                       0x00000001b1c2d3e4 start + 4',
        ].join('\n'),
        device: 'apple',
      };
    case 'react-native':
      return {
        source: 'react-native',
        sourceType: 'react-native',
        type: 'Error',
        stack: [
          'Error: Opsvorn test crash',
          '    at pay (src/screens/CheckoutScreen.tsx:42:11)',
          '    at onPress (src/screens/CheckoutScreen.tsx:87:7)',
          '    at _performTransitionSideEffects (node_modules/react-native/Libraries/Pressability/Pressability.js:633:9)',
        ].join('\n'),
        device: 'apple',
      };
    case 'flutter':
      return {
        source: 'flutter',
        sourceType: 'flutter',
        type: 'StateError',
        stack: [
          '#0      CheckoutPage._pay (package:opsvorn_test/checkout_page.dart:42:7)',
          '#1      _CheckoutPageState.build.<anonymous closure> (package:opsvorn_test/checkout_page.dart:88:15)',
          '#2      _InkResponseState.handleTap (package:flutter/src/material/ink_well.dart:1170:21)',
        ].join('\n'),
        device: 'android',
      };
    case 'kmp':
      return jvm('kotlin-multiplatform');
    case 'unity':
      return jvm('unity');
    case 'other':
      return jvm('roku');
    default:
      return jvm('android');
  }
}

/** A random UUID; `crypto.randomUUID` is missing on plain-HTTP origins. */
function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Posts a synthetic session (one view, one crash) to the public intake with the app's client
 * token, exactly like an SDK. Synthetic sessions are kept out of crash-free rates.
 */
async function sendTestCrash(app: MobileApp, endpoint: string): Promise<{ accepted: number; dropped: number }> {
  const t = testCrashFor(app.platform);
  const now = Date.now();
  const viewName = 'OpsvornTestScreen';
  const base = {
    application: { id: app.id },
    session: { id: uuid(), type: 'synthetics' },
    source: t.source,
    service: app.service,
    ...(app.env ? { env: app.env } : {}),
    version: app.latestVersion ?? '1.0.0',
    ...DEVICES[t.device],
    connectivity: { status: 'connected', interfaces: ['wifi'] },
  };
  const viewId = uuid();
  const view = {
    ...base,
    type: 'view',
    date: now - 2_000,
    view: { id: viewId, name: viewName, url: viewName, time_spent: 2_000_000_000, action: { count: 1 }, error: { count: 1 }, crash: { count: 1 }, resource: { count: 0 } },
    _dd: { format_version: 2, document_version: 1 },
  };
  const crash = {
    ...base,
    type: 'error',
    date: now,
    view: { id: viewId, name: viewName, url: viewName },
    error: { id: uuid(), source: 'source', is_crash: true, type: t.type, message: 'Opsvorn test crash', stack: t.stack, ...(t.sourceType ? { source_type: t.sourceType } : {}) },
    _dd: { format_version: 2 },
  };
  // Same origin as the UI (the configured base URL may not be reachable from this browser).
  const path = new URL(endpoint, location.origin).pathname;
  const res = await fetch(`${path}?ddsource=${encodeURIComponent(t.source)}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain;charset=UTF-8', 'dd-api-key': app.clientToken },
    body: `${JSON.stringify(view)}\n${JSON.stringify(crash)}`,
    credentials: 'omit',
  });
  const json = (await res.json().catch(() => ({}))) as { accepted?: number; dropped?: number; error?: string };
  if (!res.ok) throw new Error(json.error ?? `The intake answered ${res.status}`);
  if (!json.accepted) throw new Error(json.dropped ? 'The intake dropped the test crash (sampled out or too old)' : 'The intake did not accept the test crash');
  return { accepted: json.accepted, dropped: json.dropped ?? 0 };
}

// ------------------------------------------------------------------------------------- page

function Step({ n, title, done, last, children }: { n: number; title: ReactNode; done?: boolean; last?: boolean; children: ReactNode }) {
  return (
    <li className={clsx('relative flex gap-4', !last && 'pb-8')}>
      {!last && <span className="absolute top-8 bottom-0 left-[15px] w-px bg-zinc-800" aria-hidden />}
      <span
        className={clsx(
          'relative flex size-8 shrink-0 items-center justify-center rounded-full border text-[13px] font-semibold',
          done ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-zinc-700 bg-zinc-900 text-zinc-300',
        )}
      >
        {done ? <CheckCircle2 className="size-4" /> : n}
      </span>
      <div className="min-w-0 flex-1 pt-1">
        <h3 className="text-sm font-semibold text-zinc-100">{title}</h3>
        <div className="mt-2 space-y-3 text-[13px] leading-relaxed text-zinc-400">{children}</div>
      </div>
    </li>
  );
}

function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
      {children}
    </div>
  );
}

function Setup({ app, data }: { app: MobileApp; data: MobileAppsResponse }) {
  useDocumentTitle(`Setup · ${app.name}`);
  const canWrite = useCan('responder');
  const canAdmin = useCan('admin');
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [sdk, setSdk] = useState<Sdk>(() => sdkOf(app.platform));
  const [sentAt, setSentAt] = useState<number | null>(null);
  const e = data.endpoints;
  const vars: Vars = { token: app.clientToken, appId: app.id, env: app.env ?? 'production', service: app.service, e };
  const snippet = sdkSnippet(sdk, vars);
  const base = `/mobile/${encodeURIComponent(app.id)}`;

  const rotate = useAction(() => mobileApi.rotateToken(app.id), { invalidate: [['mobile', 'apps']], success: 'Client token rotated' });
  const remove = useAction(() => mobileApi.deleteApp(app.id), {
    invalidate: [['mobile']],
    success: `${app.name} deleted`,
    onSuccess: () => navigate('/mobile'),
  });
  const test = useAction(() => sendTestCrash(app, e.rum), {
    invalidate: [['mobile']],
    success: 'Test crash received',
    onSuccess: () => setSentAt(Date.now()),
  });

  const confirmRotate = async () => {
    const ok = await confirmDialog({
      title: 'Rotate the client token?',
      message: 'Builds that use the current token stop reporting until they ship with the new one. Events matched by a Datadog application id are not affected.',
      confirmLabel: 'Rotate token',
      danger: true,
    });
    if (ok) rotate.mutate();
  };
  const confirmDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${app.name}?`,
      message: 'Deletes the app with its sessions, crashes, issues, releases and monitors, and revokes its client token. Symbol files are kept. This cannot be undone.',
      confirmLabel: 'Delete app',
      danger: true,
      typeToConfirm: app.name,
    });
    if (ok) remove.mutate();
  };

  return (
    <div>
      <MobileHeader
        tab="setup"
        app={app}
        apps={data.apps}
        actions={
          canWrite ? (
            <Button size="sm" icon={<Pencil />} onClick={() => setEditing(true)}>
              Edit app
            </Button>
          ) : null
        }
      />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Card className="p-5">
          <ol>
            <Step n={1} title="Credentials and endpoints">
              <p>
                Start with <Link to="/data-sources?source=otel-sdk" className="text-accent-300 hover:underline">OpenTelemetry</Link> for application traces. For mobile RUM and crash reporting, the
                compatible SDK below authenticates with the app's client token. Point each feature at Opsvorn with a custom endpoint; nothing else changes.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <Labeled label="Client token">
                  <div className="flex items-center gap-1.5">
                    <CopyField value={app.clientToken} className="flex-1" />
                    {canWrite && (
                      <Button size="sm" variant="ghost" icon={<RefreshCw />} onClick={() => void confirmRotate()} loading={rotate.isPending}>
                        Rotate
                      </Button>
                    )}
                  </div>
                </Labeled>
                <Labeled label="Application id">
                  <CopyField value={app.id} />
                </Labeled>
                <Labeled label="RUM endpoint">
                  <CopyField value={e.rum} />
                </Labeled>
                <Labeled label="Logs endpoint">
                  <CopyField value={e.logs} />
                </Labeled>
                <Labeled label="Traces endpoint">
                  <CopyField value={e.traces} />
                </Labeled>
                <Labeled label="Service · environment">
                  <CopyField value={`${app.service} · ${app.env ?? 'any'}`} mono />
                </Labeled>
              </div>
              {app.ddApplicationIds.length > 0 && (
                <p className="text-xs text-zinc-500">
                  Events with the Datadog application id{app.ddApplicationIds.length > 1 ? 's' : ''} {code(app.ddApplicationIds.join(', '))} are routed here too
                  {app.requireToken ? ' when they carry the client token' : ''}.
                </p>
              )}
            </Step>
            <Step n={2} title="Initialize the SDK">
              <SegmentedControl
                options={SDKS.map((s) => {
                  const Icon = PLATFORM_META[s.platform].icon;
                  return { value: s.value, label: s.label, icon: s.value === 'http' ? <Send /> : <Icon /> };
                })}
                value={sdk}
                onChange={setSdk}
                className="max-w-full overflow-x-auto"
              />
              <CodeBlock label={snippet.install.label} code={snippet.install.code} />
              <CodeBlock label={snippet.init.label} code={snippet.init.code} />
              <p className="text-xs text-zinc-500">{snippet.note}</p>
            </Step>
            <Step n={3} title="Upload symbols with every release">
              <p>
                Crashes are symbolicated on arrival and again when symbols arrive later. The Opsvorn upload uses a{' '}
                <Link to="/profile" className="text-accent-300 hover:underline">
                  user API key
                </Link>
                . The compatible {code('datadog-ci')} tool needs an{' '}
                <Link to="/data-sources/keys" className="text-accent-300 hover:underline">
                  ingest key
                </Link>
                .
              </p>
              {symbolSnippet(sdk, vars).map((s) => (
                <CodeBlock key={s.label} label={s.label} code={s.code} />
              ))}
              <div className="flex flex-wrap gap-2">
                <ButtonLink to="/mobile/symbols" size="sm" icon={<FileArchive />}>
                  Symbol files
                </ButtonLink>
                <ButtonLink to="/data-sources/keys" size="sm" variant="ghost" icon={<KeyRound />}>
                  Ingest keys
                </ButtonLink>
              </div>
            </Step>
            <Step n={4} title="Verify" done={Boolean(app.lastEventAt)} last>
              <div className="flex flex-wrap items-center gap-2">
                {app.lastEventAt ? (
                  <Badge tone="emerald" icon={<CheckCircle2 />}>
                    Receiving data · last event {relativeTime(app.lastEventAt)}
                  </Badge>
                ) : (
                  <span className="inline-flex items-center gap-2 text-xs text-zinc-400">
                    <span className="relative flex size-2">
                      <span className="absolute inline-flex size-full animate-ping rounded-full bg-amber-400 opacity-60" />
                      <span className="relative inline-flex size-2 rounded-full bg-amber-400" />
                    </span>
                    Waiting for the first event…
                  </span>
                )}
              </div>
              <p>
                Send a crash through the public intake with this app's client token, exactly as the SDK would. It runs in a synthetic session, so it is kept out of crash-free rates, but it opens a
                crash issue and fires new-crash monitors.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="primary" icon={<Send />} onClick={() => test.mutate()} loading={test.isPending}>
                  Send test crash
                </Button>
                {sentAt && (
                  <ButtonLink to={`${base}/crashes`} size="sm" variant="ghost" icon={<ArrowRight />}>
                    View crashes
                  </ButtonLink>
                )}
              </div>
            </Step>
          </ol>
        </Card>
        <div className="flex flex-col gap-4">
          <AppDetails app={app} />
          {(canWrite || canAdmin) && (
            <SectionCard title="Danger zone" bodyClassName="flex flex-col gap-3 p-4">
              {canWrite && (
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 text-xs text-zinc-400">
                    <div className="font-medium text-zinc-200">Rotate client token</div>
                    Issue a new token and revoke the current one.
                  </div>
                  <Button size="sm" icon={<RefreshCw />} onClick={() => void confirmRotate()} loading={rotate.isPending}>
                    Rotate
                  </Button>
                </div>
              )}
              {canAdmin && (
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 text-xs text-zinc-400">
                    <div className="font-medium text-zinc-200">Delete app</div>
                    Remove the app and all of its data.
                  </div>
                  <Button size="sm" variant="danger" icon={<Trash2 />} onClick={() => void confirmDelete()} loading={remove.isPending}>
                    Delete
                  </Button>
                </div>
              )}
            </SectionCard>
          )}
        </div>
      </div>
      <AppFormModal open={editing} app={app} onClose={() => setEditing(false)} onSaved={() => undefined} />
    </div>
  );
}

function AppDetails({ app }: { app: MobileApp }) {
  const services = useServices().data ?? [];
  const paging = app.serviceId ? (services.find((s) => s.id === app.serviceId)?.name ?? 'Unknown service') : null;
  const rows: Array<[string, ReactNode]> = [
    [
      'Platform',
      <span className="inline-flex items-center gap-1.5">
        <PlatformIcon platform={app.platform} size="xs" />
        {MOBILE_PLATFORM_LABELS[app.platform]}
      </span>,
    ],
    ['Service', <span className="font-mono text-xs">{app.service}</span>],
    ['Environment', app.env ? <span className="font-mono text-xs">{app.env}</span> : <span className="text-zinc-500">Any</span>],
    ['Bundle id', app.bundleId ? <span className="font-mono text-xs break-all">{app.bundleId}</span> : <span className="text-zinc-500">Not set</span>],
    ['Latest version', app.latestVersion ?? <span className="text-zinc-500">None yet</span>],
    ['Client token', app.requireToken ? 'Required' : 'Optional (application ids accepted)'],
    ['Pages', paging ?? <span className="text-zinc-500">No default service</span>],
    ['Created', relativeTime(app.createdAt)],
  ];
  return (
    <SectionCard title="App">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px]">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-zinc-500">{k}</dt>
            <dd className="min-w-0 text-zinc-200">{v}</dd>
          </div>
        ))}
      </dl>
    </SectionCard>
  );
}
