// Validation of multistep API and browser test configs (used by checks/index.ts configSchemas).
import { z } from 'zod';
import {
  API_ASSERTION_SOURCES,
  API_AUTH_TYPES,
  API_BODY_TYPES,
  API_STEP_KINDS,
  BROWSER_ACTIONS,
  DEVICE_IDS,
  EXTRACTION_SOURCES,
  EXTRACT_FROM,
  KEY_MODIFIERS,
  NETWORK_PROFILES,
  PROTOCOL_ASSERTION_SOURCES,
  PROTOCOL_EXTRACTION_SOURCES,
  PROTOCOL_STEP_TYPES,
  protocolCheckIssues,
  type BrowserAction,
} from '../shared/synthetics';

const strRecord = z.record(z.string(), z.string());
const OPERATORS = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'contains', 'not_contains', 'matches', 'exists', 'not_exists'] as const;
export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

const statusSpec = z.string().regex(/^\s*\d{3}(\s*-\s*\d{3})?(\s*,\s*\d{3}(\s*-\s*\d{3})?)*\s*$/, 'Use e.g. "200-299" or "200,301-302"');

export const apiAssertionSchema = z
  .object({
    source: z.enum(API_ASSERTION_SOURCES),
    property: z.string().max(500).optional(),
    operator: z.enum(OPERATORS),
    target: z.union([z.string().max(200_000), z.number()]).optional(),
  })
  .superRefine((a, zctx) => {
    if (a.source === 'json_schema') {
      try {
        const schema = JSON.parse(String(a.target ?? ''));
        if (typeof schema !== 'object' && typeof schema !== 'boolean') throw new Error('not an object');
      } catch {
        zctx.addIssue({ code: 'custom', path: ['target'], message: 'Must be a JSON Schema (JSON object)' });
      }
    }
    if (a.source === 'timing' && !['dns', 'connect', 'tls', 'ttfb', 'download', 'total'].includes(a.property ?? '')) {
      zctx.addIssue({ code: 'custom', path: ['property'], message: 'Choose dns, connect, tls, ttfb, download or total' });
    }
  });

const authSchema = z
  .object({
    type: z.enum(API_AUTH_TYPES),
    username: z.string().max(500).optional(),
    password: z.string().max(2000).optional(),
    token: z.string().max(20_000).optional(),
    tokenUrl: z.string().max(2000).optional(),
    clientId: z.string().max(500).optional(),
    clientSecret: z.string().max(2000).optional(),
    scope: z.string().max(2000).optional(),
    audience: z.string().max(2000).optional(),
    clientAuth: z.enum(['body', 'basic']).optional(),
  })
  .superRefine((a, zctx) => {
    const need = (field: string, message: string) => zctx.addIssue({ code: 'custom', path: [field], message });
    if ((a.type === 'basic' || a.type === 'digest') && !a.username?.trim()) need('username', 'Required');
    if (a.type === 'bearer' && !a.token?.trim()) need('token', 'Required');
    if (a.type === 'oauth2') {
      if (!a.tokenUrl?.trim()) need('tokenUrl', 'Required');
      if (!a.clientId?.trim()) need('clientId', 'Required');
    }
  });

const clientCertSchema = z.object({
  cert: z.string().min(1).max(200_000),
  key: z.string().min(1).max(200_000),
  passphrase: z.string().max(2000).optional(),
  ca: z.string().max(500_000).optional(),
});

const extractionSchema = z.object({
  name: z.string().regex(/^[\w.-]+$/, 'Letters, digits, _, . and - only').max(64),
  source: z.enum(EXTRACTION_SOURCES),
  path: z.string().max(2000).optional(),
  secure: z.boolean().optional(),
});

export const apiStepSchema = z
  .object({
    kind: z.enum(API_STEP_KINDS).optional(),
    name: z.string().min(1).max(200),
    method: z.enum(HTTP_METHODS).optional(),
    url: z.string().max(8000).optional(),
    query: strRecord.optional(),
    headers: strRecord.optional(),
    bodyType: z.enum(API_BODY_TYPES).optional(),
    body: z.string().max(1_000_000).optional(),
    form: strRecord.optional(),
    auth: authSchema.optional(),
    clientCert: clientCertSchema.optional(),
    assertions: z.array(apiAssertionSchema).max(50).optional(),
    extract: z.array(extractionSchema).max(50).optional(),
    followRedirects: z.boolean().optional(),
    ignoreTls: z.boolean().optional(),
    timeoutMs: z.number().int().min(100).max(300_000).optional(),
    retry: z.object({ count: z.number().int().min(0).max(5), intervalMs: z.number().int().min(0).max(60_000) }).optional(),
    continueOnFailure: z.boolean().optional(),
    critical: z.boolean().optional(),
    waitMs: z.number().int().min(0).max(180_000).optional(),
    testId: z.string().max(64).optional(),
    protocol: z.enum(PROTOCOL_STEP_TYPES).optional(),
    check: z.record(z.string(), z.union([z.string().max(2000), z.number(), z.boolean()])).optional(),
  })
  .superRefine((s, zctx) => {
    const kind = s.kind ?? 'request';
    if (kind === 'request') {
      // The method defaults to GET, which keeps hand-written tests-as-code files short.
      if (!s.url?.trim()) zctx.addIssue({ code: 'custom', path: ['url'], message: 'Required' });
    } else if (kind === 'wait' && s.waitMs === undefined) {
      zctx.addIssue({ code: 'custom', path: ['waitMs'], message: 'Required' });
    } else if (kind === 'subtest' && !s.testId) {
      zctx.addIssue({ code: 'custom', path: ['testId'], message: 'Choose the API test to run' });
    } else if (kind === 'protocol') {
      if (!s.protocol) zctx.addIssue({ code: 'custom', path: ['protocol'], message: `Choose ${PROTOCOL_STEP_TYPES.join(', ')}` });
      else for (const i of protocolCheckIssues(s.protocol, s.check)) zctx.addIssue({ code: 'custom', path: ['check', i.field], message: i.message });
      s.assertions?.forEach((a, i) => {
        if (!(PROTOCOL_ASSERTION_SOURCES as readonly string[]).includes(a.source)) {
          zctx.addIssue({ code: 'custom', path: ['assertions', i, 'source'], message: `Network steps assert on ${PROTOCOL_ASSERTION_SOURCES.join(', ')}` });
        }
      });
      s.extract?.forEach((e, i) => {
        if (!(PROTOCOL_EXTRACTION_SOURCES as readonly string[]).includes(e.source)) {
          zctx.addIssue({ code: 'custom', path: ['extract', i, 'source'], message: `Network steps extract from ${PROTOCOL_EXTRACTION_SOURCES.join(' or ')}` });
        }
      });
    }
  });

export const apiConfigSchema = z.object({
  variables: strRecord.optional(),
  steps: z.array(apiStepSchema).min(1).max(50),
});

// ------------------------------------------------------------------ browser

const locatorSchema = z.object({
  role: z.string().max(100).optional(),
  name: z.string().max(1000).optional(),
  label: z.string().max(1000).optional(),
  placeholder: z.string().max(1000).optional(),
  text: z.string().max(1000).optional(),
  testId: z.string().max(500).optional(),
  css: z.string().max(4000).optional(),
  xpath: z.string().max(4000).optional(),
  exact: z.boolean().optional(),
});

const uploadSchema = z.object({
  name: z.string().min(1).max(255),
  mimeType: z.string().max(200).optional(),
  content: z.string().max(1_400_000, 'Files are limited to 1 MB'),
});

/** Actions that act on one element (a selector or a locator). */
export const ELEMENT_ACTIONS: ReadonlySet<BrowserAction> = new Set<BrowserAction>([
  'click',
  'dblclick',
  'right_click',
  'hover',
  'fill',
  'select',
  'check',
  'uncheck',
  'upload',
  'drag',
  'wait_for',
  'assert_visible',
  'assert_present',
  'assert_absent',
  'assert_hidden',
  'assert_attribute',
  'assert_count',
]);

/** Actions that need `value`. */
const VALUE_ACTIONS: ReadonlySet<BrowserAction> = new Set<BrowserAction>([
  'fill',
  'type',
  'select',
  'press',
  'wait',
  'wait_for_url',
  'switch_tab',
  'run_js',
  'assert_js',
  'assert_url',
  'assert_title',
  'assert_page_contains',
  'assert_page_not_contains',
  'assert_request',
  'assert_count',
]);

export function hasElementTarget(s: { selector?: string; locator?: Record<string, unknown> }): boolean {
  if (s.selector?.trim()) return true;
  return Object.entries(s.locator ?? {}).some(([k, v]) => k !== 'exact' && typeof v === 'string' && v.trim() !== '');
}

export const browserStepSchema = z
  .object({
    action: z.enum(BROWSER_ACTIONS),
    name: z.string().max(200).optional(),
    selector: z.string().max(4000).optional(),
    locator: locatorSchema.optional(),
    value: z.string().max(100_000).optional(),
    operator: z.string().max(20).optional(),
    attribute: z.string().max(200).optional(),
    modifiers: z.array(z.enum(KEY_MODIFIERS)).max(4).optional(),
    delayMs: z.number().int().min(0).max(1000).optional(),
    timeoutMs: z.number().int().min(100).max(120_000).optional(),
    target: locatorSchema.extend({ selector: z.string().max(4000).optional() }).optional(),
    files: z.array(uploadSchema).max(5).optional(),
    variable: z.string().regex(/^[A-Za-z_]\w*$/, 'Letters, digits and _ only').max(64).optional(),
    from: z.enum(EXTRACT_FROM).optional(),
    request: apiStepSchema.optional(),
    testId: z.string().max(64).optional(),
    accept: z.boolean().optional(),
    method: z.string().max(10).optional(),
    status: statusSpec.optional(),
    threshold: z.number().min(0).max(1).optional(),
    baselines: z.record(z.string().max(32), z.string().max(64)).optional(),
    continueOnFailure: z.boolean().optional(),
    critical: z.boolean().optional(),
  })
  .superRefine((s, zctx) => {
    const issue = (path: string, message: string) => zctx.addIssue({ code: 'custom', path: [path], message });
    if (s.action === 'goto' && !(s.value ?? s.selector)?.trim()) issue('value', 'Enter the URL to open');
    if (ELEMENT_ACTIONS.has(s.action) && !hasElementTarget(s)) issue('selector', 'Enter a selector or a locator');
    if (s.action === 'switch_frame' && !hasElementTarget(s) && !s.value?.trim()) issue('selector', 'Enter the iframe selector, or "main"');
    if (VALUE_ACTIONS.has(s.action) && s.value === undefined) issue('value', 'Required');
    if (s.action === 'wait' && s.value !== undefined && !(Number(s.value) >= 0)) issue('value', 'Milliseconds to wait');
    if (s.action === 'extract' && !s.variable) issue('variable', 'Name the variable to set');
    if (s.action === 'http' && !s.request) issue('request', 'Configure the request');
    if (s.action === 'http' && s.request && (s.request.kind ?? 'request') !== 'request') issue('request', 'Only plain requests can run in a browser test');
    if (s.action === 'subtest' && !s.testId) issue('testId', 'Choose the browser test to run');
    if (s.action === 'upload' && !s.files?.length) issue('files', 'Add at least one file');
    if (s.action === 'drag' && !hasElementTarget({ selector: s.target?.selector, locator: s.target })) issue('target', 'Enter where to drop');
  });

const emulationSchema = z.object({
  network: z.enum(NETWORK_PROFILES).optional(),
  customNetwork: z
    .object({
      downloadKbps: z.number().min(1).max(10_000_000),
      uploadKbps: z.number().min(1).max(10_000_000),
      latencyMs: z.number().min(0).max(20_000),
    })
    .optional(),
  geolocation: z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().min(0).max(100_000).optional() }).optional(),
  locale: z
    .string()
    .max(35)
    .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'Use a locale such as en-US')
    .optional(),
  timezoneId: z
    .string()
    .max(64)
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, 'Unknown time zone')
    .optional(),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
  ignoreHttpsErrors: z.boolean().optional(),
  headers: strRecord.optional(),
  cookies: z
    .array(z.object({ name: z.string().min(1).max(200), value: z.string().max(4000), domain: z.string().max(253).optional(), path: z.string().max(500).optional() }))
    .max(50)
    .optional(),
  httpCredentials: z.object({ username: z.string().max(500), password: z.string().max(2000) }).optional(),
  proxy: z
    .object({ server: z.string().min(1).max(500), username: z.string().max(500).optional(), password: z.string().max(2000).optional(), bypass: z.string().max(2000).optional() })
    .optional(),
  blockedUrls: z.array(z.string().min(1).max(500)).max(50).optional(),
  apmHosts: z.array(z.string().min(1).max(253)).max(20).optional(),
});

export const browserConfigSchema = z
  .object({
    script: z.string().max(50_000).optional(),
    steps: z.array(browserStepSchema).max(100).optional(),
    viewport: z.object({ width: z.number().int().min(320).max(3840), height: z.number().int().min(240).max(2160) }).optional(),
    screenshot: z.enum(['always', 'on_failure', 'never']).optional(),
    variables: strRecord.optional(),
    devices: z
      .array(z.enum(DEVICE_IDS))
      .max(DEVICE_IDS.length)
      .refine((d) => new Set(d).size === d.length, 'Each device once')
      .optional(),
    emulation: emulationSchema.optional(),
    stepScreenshots: z.boolean().optional(),
  })
  .refine((c) => Boolean(c.script?.trim()) || Boolean(c.steps?.length), 'Provide a script or at least one step');
