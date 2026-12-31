// Synthetic tests (multistep API and browser tests) and Continuous Testing: test configs, run results
// and the API shapes shared by the server and the web UI. Keep this file free of Node-only imports.
import type { MobileDevice, MobileLocatorStrategy, MobilePlatform, MobileRunInfo } from './mobiletest';
import type { AssertionOperator, CheckDetails, DnsConfig, ResultStatus, StepResult, WebVitals } from './types';

// ------------------------------------------------------------------ global variables

/** Global variable names: upper case, used as `{{ NAME }}` in any test. */
export const VARIABLE_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const VARIABLE_KINDS = ['text', 'secret', 'totp', 'from_test'] as const;
export type VariableKind = (typeof VARIABLE_KINDS)[number];
export const TOTP_ALGORITHMS = ['SHA1', 'SHA256', 'SHA512'] as const;
export type TotpAlgorithm = (typeof TOTP_ALGORITHMS)[number];

export interface TotpSpec {
  /** Base32 seed. */
  secret: string;
  digits: number;
  period: number;
  algorithm: TotpAlgorithm;
}

/** Template helpers available in every text field, next to `{{ NAME }}` variables. */
export const TEMPLATE_HELPERS = [
  { syntax: '{{ NAME }}', description: 'A global variable, a test variable or a value extracted by an earlier step' },
  { syntax: "{{ totp('NAME') }}", description: 'The current one-time code of a TOTP variable' },
  { syntax: '{{ numeric(6) }}', description: 'Random digits' },
  { syntax: '{{ alphabetic(8) }}', description: 'Random letters' },
  { syntax: '{{ alphanumeric(12) }}', description: 'Random letters and digits' },
  { syntax: '{{ uuid }}', description: 'A random UUID' },
  { syntax: '{{ date(+1d, YYYY-MM-DD) }}', description: 'A date offset from now (s, m, h, d, w), formatted' },
  { syntax: '{{ timestamp(+10m, s) }}', description: 'A Unix timestamp offset from now, in s or ms' },
] as const;

// ------------------------------------------------------------------ API tests

export const API_STEP_KINDS = ['request', 'wait', 'subtest', 'protocol'] as const;
export type ApiStepKind = (typeof API_STEP_KINDS)[number];
export const API_BODY_TYPES = ['none', 'json', 'form', 'raw'] as const;
export type ApiBodyType = (typeof API_BODY_TYPES)[number];
export const API_AUTH_TYPES = ['none', 'basic', 'bearer', 'digest', 'oauth2'] as const;
export type ApiAuthType = (typeof API_AUTH_TYPES)[number];
export const EXTRACTION_SOURCES = ['json', 'header', 'body_regex', 'status', 'cookie'] as const;
export type ExtractionSource = (typeof EXTRACTION_SOURCES)[number];
export const API_ASSERTION_SOURCES = ['status', 'header', 'body', 'json', 'latency', 'body_size', 'json_schema', 'timing'] as const;
export type ApiAssertionSource = (typeof API_ASSERTION_SOURCES)[number];
export const TIMING_PHASES = ['dns', 'connect', 'tls', 'ttfb', 'download', 'total'] as const;

export interface ApiAuth {
  type: ApiAuthType;
  username?: string;
  password?: string;
  /** Bearer token. */
  token?: string;
  /** OAuth 2.0 client credentials: tokens are cached until shortly before they expire. */
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  audience?: string;
  /** Send the client credentials in the form body (default) or as HTTP basic auth. */
  clientAuth?: 'body' | 'basic';
}

/** Client certificate for mutual TLS (PEM text; use secret variables for the key). */
export interface ApiClientCert {
  cert: string;
  key: string;
  passphrase?: string;
  /** Extra CA certificates to trust (PEM). */
  ca?: string;
}

export interface ApiAssertion {
  source: ApiAssertionSource;
  /** Header name, JSONPath, or the timing phase for `timing`. */
  property?: string;
  operator: AssertionOperator;
  /** For `json_schema`, the JSON Schema itself (operator `matches` = valid, `not_matches`… use `neq`). */
  target?: string | number;
}

export interface Extraction {
  name: string;
  source: ExtractionSource;
  /** JSONPath, header name, cookie name or regex (first capture group). */
  path?: string;
  /** Mask the extracted value in results. */
  secure?: boolean;
}

export interface ApiStep {
  /** Defaults to `request`. */
  kind?: ApiStepKind;
  name: string;
  method?: string;
  url?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  bodyType?: ApiBodyType;
  /** JSON or raw text body. */
  body?: string;
  /** Form fields (application/x-www-form-urlencoded). */
  form?: Record<string, string>;
  auth?: ApiAuth;
  clientCert?: ApiClientCert;
  assertions?: ApiAssertion[];
  extract?: Extraction[];
  followRedirects?: boolean;
  ignoreTls?: boolean;
  /** Per-step timeout (the test timeout still applies). */
  timeoutMs?: number;
  /** Retry a failing step before calling it failed. */
  retry?: { count: number; intervalMs: number };
  /** Run the next steps even when this one fails. */
  continueOnFailure?: boolean;
  /** When false, a failure of this step does not fail the test. Default true. */
  critical?: boolean;
  /** `wait` steps. */
  waitMs?: number;
  /** `subtest` steps: the id of another API test whose steps run here, sharing variables. */
  testId?: string;
  /** `protocol` steps: the network check to run, and its options (see PROTOCOL_FIELDS). */
  protocol?: ProtocolStepType;
  check?: Record<string, ProtocolCheckValue>;
}

export interface ApiConfig {
  variables?: Record<string, string>;
  steps: ApiStep[];
}

// ------------------------------------------------------------------ network steps

/**
 * Network checks a multistep API test can run between its requests. They reuse the probes of the
 * TCP, DNS, TLS and ping monitors; assertions and extractions read the probe's result as a JSON
 * document: `{ status, message, latencyMs, ...details }` (`records`, `cert`, `packetLoss`).
 */
export const PROTOCOL_STEP_TYPES = ['tcp', 'dns', 'tls', 'ping'] as const;
export type ProtocolStepType = (typeof PROTOCOL_STEP_TYPES)[number];
export const PROTOCOL_ASSERTION_SOURCES = ['latency', 'json', 'body', 'json_schema'] as const satisfies readonly ApiAssertionSource[];
export const PROTOCOL_EXTRACTION_SOURCES = ['json', 'body_regex'] as const satisfies readonly ExtractionSource[];
/** Option values; text and numbers may also be `{{ VARIABLE }}` templates. */
export type ProtocolCheckValue = string | number | boolean;

export interface ProtocolField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'select';
  required?: boolean;
  integer?: boolean;
  min?: number;
  max?: number;
  options?: readonly string[];
  /** Used when the option is left empty. */
  default?: ProtocolCheckValue;
  placeholder?: string;
  hint?: string;
}

const DNS_TYPES = { A: 1, AAAA: 1, CNAME: 1, MX: 1, TXT: 1, NS: 1, SRV: 1, CAA: 1, SOA: 1 } satisfies Partial<Record<DnsConfig['recordType'], 1>>;

export const PROTOCOL_LABELS: Record<ProtocolStepType, string> = { tcp: 'TCP', dns: 'DNS', tls: 'TLS', ping: 'Ping' };

export const PROTOCOL_FIELDS: Record<ProtocolStepType, readonly ProtocolField[]> = {
  tcp: [
    { key: 'host', label: 'Host', type: 'text', required: true, placeholder: 'db.internal' },
    { key: 'port', label: 'Port', type: 'number', required: true, integer: true, min: 1, max: 65535, placeholder: '5432' },
    { key: 'tls', label: 'TLS handshake', type: 'boolean', hint: 'Complete a TLS handshake after connecting' },
  ],
  dns: [
    { key: 'hostname', label: 'Hostname', type: 'text', required: true, placeholder: 'api.example.com' },
    { key: 'recordType', label: 'Record type', type: 'select', options: Object.keys(DNS_TYPES), default: 'A' },
    { key: 'resolver', label: 'Name servers', type: 'text', placeholder: 'System resolver', hint: 'Comma-separated, e.g. 1.1.1.1 or 10.0.0.2:5353' },
    { key: 'expected', label: 'Expected records', type: 'text', placeholder: '203.0.113.10', hint: 'Comma-separated values that must be present' },
  ],
  tls: [
    { key: 'host', label: 'Host', type: 'text', required: true, placeholder: 'shop.example.com' },
    { key: 'port', label: 'Port', type: 'number', integer: true, min: 1, max: 65535, placeholder: '443' },
    { key: 'servername', label: 'Server name (SNI)', type: 'text', placeholder: 'Same as the host' },
    { key: 'minDaysRemaining', label: 'Minimum days left', type: 'number', integer: true, min: 0, placeholder: '14', hint: 'Fail when the certificate expires sooner' },
  ],
  ping: [
    { key: 'host', label: 'Host', type: 'text', required: true, placeholder: '10.0.0.1' },
    { key: 'count', label: 'Packets', type: 'number', integer: true, min: 1, max: 10, placeholder: '3' },
    { key: 'maxPacketLossPercent', label: 'Max packet loss (%)', type: 'number', min: 0, max: 100, placeholder: '0' },
  ],
};

const TEMPLATE_RE = /\{\{[^{}]*\}\}/;
const HOST_KEYS = new Set(['host', 'hostname', 'servername']);

/** Problems with a network step's options (templated values are checked when the step runs). */
export function protocolCheckIssues(type: ProtocolStepType, check: Record<string, unknown> | undefined): Array<{ field: string; message: string }> {
  const fields = PROTOCOL_FIELDS[type];
  const values = check ?? {};
  const issues: Array<{ field: string; message: string }> = [];
  for (const key of Object.keys(values)) {
    if (!fields.some((f) => f.key === key)) issues.push({ field: key, message: `Not an option of ${PROTOCOL_LABELS[type]} steps` });
  }
  for (const f of fields) {
    const v = values[f.key];
    if (v === undefined || v === null || v === '') {
      if (f.required) issues.push({ field: f.key, message: 'Required' });
      continue;
    }
    if (typeof v === 'string' && TEMPLATE_RE.test(v)) continue;
    const bad = (message: string) => issues.push({ field: f.key, message });
    if (f.type === 'number') {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
      if (!Number.isFinite(n)) bad('Must be a number');
      else if (f.integer && !Number.isInteger(n)) bad('Must be a whole number');
      else if ((f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) bad(f.max === undefined ? `Must be at least ${f.min}` : `Must be between ${f.min ?? 0} and ${f.max}`);
    } else if (f.type === 'boolean') {
      if (typeof v !== 'boolean' && v !== 'true' && v !== 'false') bad('Must be true or false');
    } else if (f.type === 'select') {
      if (!f.options?.includes(String(v))) bad(`Must be one of ${f.options?.join(', ')}`);
    } else if (typeof v !== 'string') bad('Must be text');
    else if (HOST_KEYS.has(f.key) && /^[a-z][a-z0-9+.-]*:\/\//i.test(v.trim())) bad('Enter a host name without the scheme, e.g. shop.example.com');
    else if (HOST_KEYS.has(f.key) && /[\s/]/.test(v.trim())) bad('Enter a host name or an IP address');
  }
  return issues;
}

/** Typed probe config from step options whose templates were already resolved. */
export function coerceProtocolCheck(type: ProtocolStepType, check: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of PROTOCOL_FIELDS[type]) {
    let v = check?.[f.key];
    if (typeof v === 'string') v = v.trim();
    if (v === undefined || v === null || v === '') {
      if (f.default !== undefined) out[f.key] = f.default;
      continue;
    }
    if (f.type === 'number' && typeof v === 'string' && Number.isFinite(Number(v))) v = Number(v);
    if (f.type === 'boolean' && (v === 'true' || v === 'false')) v = v === 'true';
    out[f.key] = v;
  }
  return out;
}

/** What a network step checks, as a URL: `tcp://db:5432`, `tls://shop:443`, `dns://shop?type=A`, `icmp://10.0.0.1`. */
export function protocolTarget(type: ProtocolStepType, check: Record<string, unknown> | undefined): string {
  const text = (key: string) => (check?.[key] === undefined || check[key] === null ? '' : String(check[key]).trim());
  const host = (h: string) => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);
  switch (type) {
    case 'tcp':
      return `tcp://${host(text('host'))}:${text('port')}`;
    case 'tls':
      return `tls://${host(text('host'))}:${text('port') || 443}`;
    case 'dns':
      return `dns://${text('hostname')}?type=${text('recordType') || 'A'}${text('resolver') ? `&server=${text('resolver').replace(/\s+/g, '')}` : ''}`;
    case 'ping':
      return `icmp://${host(text('host'))}`;
  }
}

// ------------------------------------------------------------------ browser tests

export const BROWSER_ACTIONS = [
  'goto',
  'go_back',
  'go_forward',
  'reload',
  'click',
  'dblclick',
  'right_click',
  'hover',
  'fill',
  'type',
  'press',
  'select',
  'check',
  'uncheck',
  'scroll',
  'upload',
  'drag',
  'wait',
  'wait_for',
  'wait_for_url',
  'wait_for_network_idle',
  'switch_tab',
  'switch_frame',
  'dialog',
  'run_js',
  'extract',
  'http',
  'subtest',
  'screenshot',
  'assert_text',
  'assert_visible',
  'assert_present',
  'assert_absent',
  'assert_hidden',
  'assert_attribute',
  'assert_url',
  'assert_title',
  'assert_page_contains',
  'assert_page_not_contains',
  'assert_count',
  'assert_js',
  'assert_download',
  'assert_no_console_errors',
  'assert_request',
  'assert_visual',
] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];

/** Text comparisons used by browser assertions (assert_text, assert_attribute, assert_url, assert_title). */
export const TEXT_OPERATORS = ['contains', 'equals', 'matches', 'not_contains', 'starts_with'] as const;
export type TextOperator = (typeof TEXT_OPERATORS)[number];
export const COUNT_OPERATORS = ['eq', 'gte', 'lte', 'gt', 'lt'] as const;
export const KEY_MODIFIERS = ['Alt', 'Control', 'Meta', 'Shift'] as const;
export type KeyModifier = (typeof KEY_MODIFIERS)[number];
export const LOCATOR_STRATEGIES = ['role', 'label', 'placeholder', 'text', 'testId', 'css', 'xpath'] as const;
export type LocatorStrategy = (typeof LOCATOR_STRATEGIES)[number];
export const EXTRACT_FROM = ['text', 'value', 'attribute', 'js', 'url'] as const;

/**
 * Several ways to find one element. They are tried in order (role and name, label, placeholder,
 * text, test id, then CSS and XPath); the result records which one matched and flags steps that
 * only matched through a fallback.
 */
export interface BrowserLocator {
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  text?: string;
  testId?: string;
  css?: string;
  xpath?: string;
  exact?: boolean;
}

export interface UploadFile {
  name: string;
  mimeType?: string;
  /** Base64 content (at most 1 MB per file). */
  content: string;
}

export interface BrowserStep {
  action: BrowserAction;
  name?: string;
  /** CSS selector: the legacy way to target an element, and the CSS fallback of `locator`. */
  selector?: string;
  locator?: BrowserLocator;
  value?: string;
  operator?: string;
  attribute?: string;
  modifiers?: KeyModifier[];
  /** Typing delay per character for `type`. */
  delayMs?: number;
  timeoutMs?: number;
  /** `drag`: where to drop. */
  target?: BrowserLocator & { selector?: string };
  files?: UploadFile[];
  /** `extract`: the variable to set, and where its value comes from. */
  variable?: string;
  from?: (typeof EXTRACT_FROM)[number];
  /** `http`: a request run from the test location, sharing variables with the page steps. */
  request?: ApiStep;
  /** `subtest`: another browser test whose steps run here. */
  testId?: string;
  /** `dialog`: accept or dismiss the next dialogs (prompt text in `value`). */
  accept?: boolean;
  /** `assert_request`: expected method and status range ("200-299"). */
  method?: string;
  status?: string;
  /** `assert_visual`: largest accepted share of changed pixels (0-1, default 0.01). */
  threshold?: number;
  /** `assert_visual`: accepted baseline per device (`''` for the test's own viewport) → baseline id. */
  baselines?: Record<string, string>;
  continueOnFailure?: boolean;
  /** When false, a failure of this step does not fail the test. Default true. */
  critical?: boolean;
}

export const DEVICE_IDS = ['desktop_large', 'desktop', 'desktop_small', 'tablet', 'iphone', 'android'] as const;
export type DeviceId = (typeof DEVICE_IDS)[number];

export interface DeviceProfile {
  id: DeviceId;
  label: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  /** Mobile user agents; desktop devices keep Chromium's own. */
  userAgent?: string;
}

export const DEVICES: Record<DeviceId, DeviceProfile> = {
  desktop_large: { id: 'desktop_large', label: 'Desktop large (1920×1080)', viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  desktop: { id: 'desktop', label: 'Desktop (1440×900)', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  desktop_small: { id: 'desktop_small', label: 'Laptop (1280×720)', viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  tablet: {
    id: 'tablet',
    label: 'Tablet (iPad, 810×1080)',
    viewport: { width: 810, height: 1080 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  },
  iphone: {
    id: 'iphone',
    label: 'iPhone (390×844)',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  },
  android: {
    id: 'android',
    label: 'Android (Pixel, 412×915)',
    viewport: { width: 412, height: 915 },
    deviceScaleFactor: 2.625,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  },
};

export const NETWORK_PROFILES = ['online', 'fast_3g', 'slow_3g', 'offline', 'custom'] as const;
export type NetworkProfile = (typeof NETWORK_PROFILES)[number];

export interface NetworkConditions {
  downloadKbps: number;
  uploadKbps: number;
  latencyMs: number;
}

/** Chrome DevTools' throttling presets. */
export const NETWORK_PRESETS: Record<'fast_3g' | 'slow_3g', NetworkConditions> = {
  fast_3g: { downloadKbps: 1600, uploadKbps: 750, latencyMs: 562 },
  slow_3g: { downloadKbps: 500, uploadKbps: 500, latencyMs: 2000 },
};

export interface BrowserEmulation {
  network?: NetworkProfile;
  customNetwork?: NetworkConditions;
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  locale?: string;
  timezoneId?: string;
  colorScheme?: 'light' | 'dark' | 'no-preference';
  ignoreHttpsErrors?: boolean;
  /** Extra request headers, sent to the test's own hosts only. */
  headers?: Record<string, string>;
  cookies?: Array<{ name: string; value: string; domain?: string; path?: string }>;
  httpCredentials?: { username: string; password: string };
  proxy?: { server: string; username?: string; password?: string; bypass?: string };
  /** URL globs or substrings to block (ads, analytics, third-party widgets). */
  blockedUrls?: string[];
  /** Hosts, besides the start URL's, that receive the APM trace and Opsvorn test headers. */
  apmHosts?: string[];
}

export interface BrowserConfig {
  /** Playwright script body. Available: page, context, step(name, fn), assert(cond, msg), vars. */
  script?: string;
  steps?: BrowserStep[];
  viewport?: { width: number; height: number };
  screenshot?: 'always' | 'on_failure' | 'never';
  variables?: Record<string, string>;
  /** Devices to run on (each one runs the whole journey). Default: the viewport, or desktop. */
  devices?: DeviceId[];
  emulation?: BrowserEmulation;
  /** Capture a screenshot after every step (default true). */
  stepScreenshots?: boolean;
}

// ------------------------------------------------------------------ run results

/** One network request of a browser run: a HAR-like waterfall entry. Times are ms since the run started. */
export interface NetworkEntry {
  url: string;
  method: string;
  /** 0 when the request failed. */
  status: number;
  resourceType: string;
  startMs: number;
  durationMs: number;
  timing?: { blocked?: number; dns?: number; connect?: number; tls?: number; send?: number; wait?: number; receive?: number };
  size?: number;
  failure?: string;
  /** The step during which the request started. */
  step?: number;
  /** First-party requests carry the traceparent and Opsvorn test headers. */
  traceId?: string;
  /** The synthetic client span the request's traceparent points at. */
  spanId?: string;
  device?: DeviceId;
}

export interface ConsoleEntry {
  level: 'error' | 'warning' | 'info' | 'log' | 'debug';
  text: string;
  atMs: number;
  step?: number;
  url?: string;
}

/** Web Vitals of one page (navigation) of a browser run. */
export interface PageVitals extends WebVitals {
  url: string;
  /** Interaction to Next Paint and Total Blocking Time. */
  inp?: number;
  tbt?: number;
  step?: number;
}

export interface LocatorMatch {
  strategy: LocatorStrategy | MobileLocatorStrategy;
  value: string;
  /** Matched only through a fallback, matched several elements, or relies on a positional selector. */
  fragile: boolean;
  reason?: string;
  tried: Array<LocatorStrategy | MobileLocatorStrategy>;
}

export interface StepRequestInfo {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface StepResponseInfo {
  statusCode: number;
  headers: Record<string, string>;
  body?: string;
  size: number;
}

export interface SyntheticStepResult extends StepResult {
  /** API step kind or browser action. */
  kind?: string;
  /** Artifact name of the screenshot taken after the step. */
  screenshot?: string;
  locator?: LocatorMatch;
  request?: StepRequestInfo;
  response?: StepResponseInfo;
  /** Variables the step set (secure ones masked). */
  extracted?: Record<string, string>;
  attempts?: number;
  /** A failure that did not fail the test (non-critical step). */
  allowedFailure?: boolean;
  /** APM traces the step produced (one per first-party request). */
  traceIds?: string[];
  /** Subtest the step came from. */
  subtest?: string;
  /** What run_js returned, or what was downloaded. */
  output?: string;
  visual?: VisualStepResult;
  device?: RunDevice;
  /** What a network (`protocol`) step checked. */
  protocol?: ProtocolStepResult;
}

export interface ProtocolStepResult {
  type: ProtocolStepType;
  /** See protocolTarget. */
  target: string;
  /** Whether the probe succeeded (assertions are reported separately). The probe fields are missing when the step failed before it ran. */
  up?: boolean;
  message?: string;
  /** The document assertions and extractions read: status, message, latencyMs and the probe's details. */
  result?: Record<string, unknown>;
}

/** What an `assert_visual` step compared. */
export interface VisualStepResult {
  /** Id of the baseline compared against (GET /synthetics/baselines/:id). */
  baseline?: string;
  /** Artifact names of the screenshot taken and of the highlighted difference. */
  current?: string;
  diff?: string;
  /** Share of the pixels that changed (1 when the sizes differ). */
  ratio: number;
  threshold: number;
  /** No baseline yet: the screenshot can be accepted as one. */
  newBaseline?: boolean;
  /** Where the step lives, to accept a screenshot: its index in its test's steps, the subtest's id when it came from one, and the device key ('' for the test's viewport). */
  step?: number;
  testId?: string;
  device?: string;
}

/** The device a run used: one of the browser's profiles, or the name of a phone or tablet. */
export type RunDevice = DeviceId | (string & {});

export interface DeviceRunResult {
  device: RunDevice;
  status: ResultStatus;
  message: string;
  durationMs: number;
  steps: SyntheticStepResult[];
  pages?: PageVitals[];
  screenshot?: string;
  mobile?: MobileRunInfo;
}

export interface SyntheticDetails extends CheckDetails {
  steps?: SyntheticStepResult[];
  network?: NetworkEntry[];
  console?: ConsoleEntry[];
  pages?: PageVitals[];
  devices?: DeviceRunResult[];
  /** Variables extracted during the run (secure ones masked). */
  variables?: Record<string, string>;
  synthetics?: { testId?: string; resultId?: string; location?: string; userAgent?: string };
  rumSessionId?: string;
  fragileSteps?: number;
  /** Mobile app tests: the device and app of the reported steps. */
  mobile?: MobileRunInfo;
}

// ------------------------------------------------------------------ runs, batches and suites

export const RUN_TRIGGERS = ['schedule', 'manual', 'ci', 'preview'] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];
export const RUN_STATUSES = ['queued', 'running', 'passed', 'failed', 'cancelled', 'error'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const BATCH_STATUSES = ['running', 'passed', 'failed', 'cancelled'] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];
export type ExecutionRule = 'blocking' | 'non_blocking' | 'skipped';

export interface CiMetadata {
  provider?: string;
  repository?: string;
  branch?: string;
  commit?: string;
  commitMessage?: string;
  author?: string;
  pullRequest?: string;
  pipelineUrl?: string;
  jobName?: string;
}

/** Overrides a CI batch (or a suite) applies to each test it runs. */
export interface TestOverrides {
  /** Replaces the URL of the first navigation (browser) or the host of every request (API). */
  startUrl?: string;
  /** Regex substitution applied to every URL, e.g. production to a preview environment. */
  startUrlSubstitution?: { pattern: string; replacement: string };
  variables?: Record<string, string>;
  headers?: Record<string, string>;
  cookies?: string;
  locations?: string[];
  retries?: { count: number; intervalMs: number };
  devices?: DeviceId[];
  /** Mobile app tests: the build to install instead of the test's own. */
  app?: string;
  /** Mobile app tests: replaces the configured devices, including version and UDID. */
  mobileDevices?: MobileDevice[];
  timeoutMs?: number;
  executionRule?: ExecutionRule;
}

export interface RunCounts {
  total: number;
  queued: number;
  running: number;
  passed: number;
  failed: number;
  blockingFailed: number;
  nonBlockingFailed: number;
  cancelled: number;
  flaky: number;
}

export interface SyntheticRunSummary {
  id: string;
  testId: string | null;
  testName: string;
  testType: 'api' | 'browser' | 'mobile';
  batchId: string | null;
  locationId: string;
  locationName?: string;
  device: RunDevice | null;
  trigger: RunTrigger;
  status: RunStatus;
  blocking: boolean;
  attempt: number;
  /** Passed only after a retry: flaky. */
  flaky: boolean;
  durationMs: number | null;
  message: string;
  traceId: string | null;
  artifact: string | null;
  createdBy: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface SyntheticRunDetail extends SyntheticRunSummary {
  details: SyntheticDetails | null;
  taskId: string | null;
  logs: Array<{ at: number; level: string; message: string }>;
  /** Previous passing run of the same test and location (for the side-by-side screenshot). */
  lastSuccess: { id: string; details: SyntheticDetails | null; createdAt: string } | null;
  /** The batch (CI pipeline or "Run now") the run belongs to. */
  batch?: SyntheticBatch | null;
}

export interface SyntheticBatch {
  id: string;
  status: BatchStatus;
  source: 'ci' | 'manual' | 'api';
  suiteId: string | null;
  suiteName: string | null;
  metadata: CiMetadata;
  overrides: TestOverrides;
  counts: RunCounts;
  /** Names of the tests the batch ran, sorted. */
  testNames: string[];
  createdBy: string | null;
  createdAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface SuiteSelector {
  testIds?: string[];
  /** Space-separated terms: tags (env:prod, checkout*), `type:api|browser|mobile`, `name:text`; `-term` excludes. */
  tagQuery?: string;
}

export interface SyntheticSuite {
  id: string;
  name: string;
  description: string;
  selector: SuiteSelector;
  overrides: TestOverrides;
  /** Per-test execution rule (blocking by default). */
  rules: Record<string, ExecutionRule>;
  testCount: number;
  lastBatch: { id: string; status: BatchStatus; createdAt: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface SyntheticVariable {
  id: string;
  name: string;
  kind: VariableKind;
  description: string;
  /** Masked for secret and TOTP variables. */
  value: string;
  secure: boolean;
  totp: Omit<TotpSpec, 'secret'> | null;
  fromTest: { testId: string; variable: string; refreshSeconds: number } | null;
  lastRefreshAt: string | null;
  lastError: string | null;
  usedBy: Array<{ id: string; name: string }>;
  updatedAt: string;
}

export interface LocationResult {
  locationId: string;
  status: ResultStatus;
  latencyMs: number;
  at: string;
}

export interface SyntheticTestSummary {
  id: string;
  name: string;
  type: 'api' | 'browser' | 'mobile';
  enabled: boolean;
  status: string;
  tags: string[];
  locations: string[];
  intervalSeconds: number;
  key: string | null;
  steps: number;
  devices: DeviceId[];
  platform?: MobilePlatform;
  mobileDevices?: MobileDevice[];
  uptime: number | null;
  avgDurationMs: number | null;
  /** Share of recent run sequences that flipped between pass and fail. */
  flakiness: number;
  lastResults: LocationResult[];
  lastRunAt: string | null;
  serviceId: string | null;
}

// ------------------------------------------------------------------ RUM coverage

export const COVERAGE_WINDOWS = ['24h', '7d', '30d'] as const;
export type CoverageWindow = (typeof COVERAGE_WINDOWS)[number];

/** A test that drove synthetic RUM sessions; `id` is null for sessions no test claimed (scheduled runs). */
export interface CoverageTestRef {
  id: string | null;
  name: string;
}

export interface CoverageTest extends CoverageTestRef {
  type: 'api' | 'browser' | 'mobile' | null;
  views: number;
  actions: number;
  routes: number;
  lastSeenAt: string;
}

export interface CoverageRoute {
  /** Normalized route (view name or path with ids replaced), as RUM groups views. */
  route: string;
  /** A real-user URL of the route without query or fragment, to start a test from. */
  url: string | null;
  views: number;
  sessions: number;
  /** Share of all real-user views. */
  share: number;
  /** Real-user errors on the route's views. */
  errors: number;
  syntheticViews: number;
  tests: CoverageTestRef[];
  lastSeenAt: string;
  lastTestedAt: string | null;
}

export interface CoverageAction {
  route: string | null;
  name: string;
  /** click | custom */
  kind: string;
  count: number;
  sessions: number;
  /** Rage, dead and error clicks among them. */
  frustrations: number;
  covered: boolean;
  tests: CoverageTestRef[];
}

export interface CoverageApp {
  id: string;
  name: string;
  service: string;
  env: string;
  lastEventAt: string | null;
}

export interface SyntheticCoverage {
  apps: CoverageApp[];
  app: CoverageApp | null;
  window: CoverageWindow;
  summary: {
    /** Real-user views, and those on a route some test visits. */
    views: number;
    coveredViews: number;
    routes: number;
    coveredRoutes: number;
    /** Real-user actions, and those some test performs on the same route. */
    actions: number;
    coveredActions: number;
    /** Distinct actions (route and name). */
    actionNames: number;
    coveredActionNames: number;
    syntheticSessions: number;
  };
  /** Busiest real-user routes first. */
  routes: CoverageRoute[];
  /** Most frequent real-user actions first. */
  actions: CoverageAction[];
  tests: CoverageTest[];
}

// ------------------------------------------------------------------ tag queries

const splitTerms = (query: string) => query.trim().split(/\s+/).filter(Boolean);

function termMatches(term: string, test: { name: string; type: string; tags: string[] }): boolean {
  const lower = term.toLowerCase();
  if (lower === '*') return true;
  if (lower.startsWith('type:')) return test.type === lower.slice(5);
  if (lower.startsWith('name:')) return test.name.toLowerCase().includes(lower.slice(5));
  if (lower.endsWith('*')) {
    const prefix = lower.slice(0, -1);
    return test.tags.some((t) => t.toLowerCase().startsWith(prefix));
  }
  return test.tags.some((t) => t.toLowerCase() === lower);
}

/** Whether a test matches a suite's tag query (all include terms, no exclude term). */
export function matchesTagQuery(query: string, test: { name: string; type: string; tags: string[] }): boolean {
  const terms = splitTerms(query);
  if (!terms.length) return false;
  let included = false;
  for (const term of terms) {
    if (term.startsWith('-') && term.length > 1) {
      if (termMatches(term.slice(1), test)) return false;
    } else {
      if (!termMatches(term, test)) return false;
      included = true;
    }
  }
  return included || terms.every((t) => t.startsWith('-'));
}

/** Template references in any JSON value: `{{ NAME }}` variables and `totp('NAME')` seeds. */
export function referencedVariables(value: unknown): string[] {
  const names = new Set<string>();
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  for (const m of text.matchAll(/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g)) names.add(m[1]!);
  for (const m of text.matchAll(/\{\{\s*totp\(\s*\\?["']?([A-Za-z_][\w-]*)\\?["']?\s*\)\s*\}\}/g)) names.add(m[1]!);
  return [...names].filter((n) => VARIABLE_NAME_RE.test(n));
}


// ------------------------------------------------------------------ step descriptions

/** A step screenshot that is the check result's own artifact (scheduled runs store it once). */
export const RESULT_ARTIFACT = '@result';

const q = (s: string, max = 60) => `"${s.length > max ? `${s.slice(0, max)}…` : s}"`;

/** How a locator reads in step names: `button "Pay"`, `"Email" field`, `#login`. */
export function describeLocator(l: (BrowserLocator & { selector?: string }) | undefined, selector?: string): string {
  if (l?.role) return l.name ? `${l.role} ${q(l.name)}` : l.role;
  if (l?.label) return `${q(l.label)} field`;
  if (l?.placeholder) return `field ${q(l.placeholder)}`;
  if (l?.text) return q(l.text);
  if (l?.testId) return `[data-testid=${l.testId}]`;
  const css = l?.css || l?.selector || selector;
  if (css) return css.length > 60 ? `${css.slice(0, 60)}…` : css;
  if (l?.xpath) return `xpath ${l.xpath.length > 50 ? `${l.xpath.slice(0, 50)}…` : l.xpath}`;
  return '';
}

/** Default name of a browser step ("Click button \"Pay\""). */
export function describeBrowserStep(s: BrowserStep): string {
  const el = describeLocator(s.locator, s.selector);
  const v = s.value ?? '';
  const on = (verb: string) => (el ? `${verb} ${el}` : verb);
  switch (s.action) {
    case 'goto':
      return `Navigate to ${v || s.selector || ''}`.trim();
    case 'go_back':
      return 'Go back';
    case 'go_forward':
      return 'Go forward';
    case 'reload':
      return 'Reload the page';
    case 'click':
      return on(s.modifiers?.length ? `${s.modifiers.join('+')}+click` : 'Click');
    case 'dblclick':
      return on('Double-click');
    case 'right_click':
      return on('Right-click');
    case 'hover':
      return on('Hover');
    case 'check':
      return on('Check');
    case 'uncheck':
      return on('Uncheck');
    case 'fill':
      return `Fill ${el || 'field'} with ${q(v, 40)}`;
    case 'type':
      return `Type ${q(v, 40)}${el ? ` into ${el}` : ''}`;
    case 'press':
      return `Press ${v || 'a key'}${el ? ` in ${el}` : ''}`;
    case 'select':
      return `Select ${q(v, 40)}${el ? ` in ${el}` : ''}`;
    case 'scroll':
      return el ? `Scroll to ${el}` : `Scroll ${v || 'down'}`;
    case 'upload':
      return `Upload ${s.files?.map((f) => f.name).join(', ') || 'a file'}${el ? ` to ${el}` : ''}`;
    case 'drag':
      return `Drag ${el || 'element'} to ${describeLocator(s.target, s.target?.selector) || 'target'}`;
    case 'wait':
      return `Wait ${Number(v) || 1000}ms`;
    case 'wait_for':
      return `Wait for ${el || 'element'}`;
    case 'wait_for_url':
      return `Wait for URL ${v}`;
    case 'wait_for_network_idle':
      return 'Wait for network idle';
    case 'switch_tab':
      return v ? `Switch to tab ${q(v, 40)}` : 'Switch to the new tab';
    case 'switch_frame':
      return el ? `Switch to frame ${el}` : 'Switch to the main frame';
    case 'dialog':
      return `${s.accept === false ? 'Dismiss' : 'Accept'} dialogs`;
    case 'run_js':
      return 'Run JavaScript';
    case 'extract':
      return `Extract ${s.variable || 'variable'} from ${s.from === 'url' || (!el && !s.from) ? 'the URL' : s.from === 'js' ? 'JavaScript' : el || 'element'}`;
    case 'http':
      return `HTTP ${s.request?.method ?? 'GET'} ${s.request?.url ?? ''}`.trim();
    case 'subtest':
      return `Subtest ${s.testId ?? ''}`.trim();
    case 'screenshot':
      return 'Take a screenshot';
    case 'assert_text':
      return `Assert ${el || 'page'} text ${(s.operator ?? 'contains').replace('_', ' ')} ${q(v, 40)}`;
    case 'assert_visible':
      return `Assert ${el || 'element'} is visible`;
    case 'assert_present':
      return `Assert ${el || 'element'} is present`;
    case 'assert_absent':
      return `Assert ${el || 'element'} is absent`;
    case 'assert_hidden':
      return `Assert ${el || 'element'} is hidden`;
    case 'assert_attribute':
      return `Assert ${el || 'element'} ${s.attribute ?? 'attribute'} ${(s.operator ?? 'equals').replace('_', ' ')} ${q(v, 40)}`;
    case 'assert_url':
      return `Assert URL ${(s.operator ?? 'contains').replace('_', ' ')} ${v}`;
    case 'assert_title':
      return `Assert title ${(s.operator ?? 'contains').replace('_', ' ')} ${q(v, 40)}`;
    case 'assert_page_contains':
      return `Assert page contains ${q(v, 40)}`;
    case 'assert_page_not_contains':
      return `Assert page does not contain ${q(v, 40)}`;
    case 'assert_count':
      return `Assert ${el || 'element'} count ${{ eq: '=', gte: '≥', lte: '≤', gt: '>', lt: '<' }[s.operator ?? 'eq'] ?? '='} ${v}`;
    case 'assert_js':
      return 'Assert JavaScript returns true';
    case 'assert_download':
      return v ? `Assert ${q(v, 40)} was downloaded` : 'Assert a file was downloaded';
    case 'assert_no_console_errors':
      return 'Assert no console errors';
    case 'assert_request':
      return `Assert request ${s.method ? `${s.method.toUpperCase()} ` : ''}${v || 'made'}${s.status ? ` returns ${s.status}` : ''}`;
    case 'assert_visual':
      return `Assert ${el || 'page'} looks like the baseline`;
    default:
      return s.action;
  }
}
