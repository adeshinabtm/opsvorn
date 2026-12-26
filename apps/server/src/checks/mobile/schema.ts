// Validation of mobile app test configs (used by checks/index.ts configSchemas).
import { z } from 'zod';
import {
  hasMobileLocator,
  IOS_CHARACTERS,
  IOS_KEYS,
  ANDROID_KEYS,
  MAX_MOBILE_DEVICES,
  MAX_MOBILE_STEPS,
  MOBILE_ACTIONS,
  MOBILE_ELEMENT_ACTIONS,
  MOBILE_PLATFORMS,
  ORIENTATIONS,
  SWIPE_DIRECTIONS,
  type MobileAction,
} from '../../shared/mobiletest';
import { apiStepSchema } from '../synthetics-schema';
import { COUNT_OPERATORS, TEXT_OPERATORS } from './steps';

const VALUE_ACTIONS = new Set<MobileAction>([
  'type',
  'press_key',
  'open_link',
  'rotate',
  'assert_text',
  'assert_attribute',
  'assert_count',
  'assert_screen_contains',
  'assert_screen_not_contains',
]);
const hasVariable = (v: string) => v.includes('{{');

export const mobileStepSchema = z
  .object({
    action: z.enum(MOBILE_ACTIONS),
    name: z.string().max(200).optional(),
    locator: z
      .object({
        accessibilityId: z.string().max(500).optional(),
        id: z.string().max(500).optional(),
        text: z.string().max(1000).optional(),
        query: z.string().max(4000).optional(),
        xpath: z.string().max(4000).optional(),
        exact: z.boolean().optional(),
      })
      .optional(),
    value: z.string().max(100_000).optional(),
    operator: z.string().max(20).optional(),
    attribute: z.string().max(200).optional(),
    variable: z.string().regex(/^[A-Za-z_]\w*$/, 'Letters, digits and _ only').max(64).optional(),
    accept: z.boolean().optional(),
    request: apiStepSchema.optional(),
    timeoutMs: z.number().int().min(100).max(300_000).optional(),
    continueOnFailure: z.boolean().optional(),
    critical: z.boolean().optional(),
  })
  .superRefine((s, zctx) => {
    const issue = (path: string, message: string) => zctx.addIssue({ code: 'custom', path: [path], message });
    const oneOf = (allowed: readonly string[], message: string) => {
      if (s.value && !hasVariable(s.value) && !allowed.includes(s.value)) issue('value', message);
    };
    if (MOBILE_ELEMENT_ACTIONS.has(s.action) && !hasMobileLocator(s.locator)) issue('locator', 'Say which element: an accessibility id, an id or its text');
    if (VALUE_ACTIONS.has(s.action) && !s.value) issue('value', 'Required');
    if (s.action === 'press_key') oneOf([...Object.keys(ANDROID_KEYS), ...Object.keys(IOS_KEYS), ...Object.keys(IOS_CHARACTERS)], 'Unknown key');
    if (s.action === 'swipe' || s.action === 'scroll_to') oneOf(SWIPE_DIRECTIONS, 'Use up, down, left or right');
    if (s.action === 'rotate') oneOf(ORIENTATIONS, 'Use portrait or landscape');
    if (s.action === 'wait' && s.value !== undefined && !hasVariable(s.value) && !(Number(s.value) >= 0)) issue('value', 'Milliseconds to wait');
    if (s.action === 'background' && s.value && !hasVariable(s.value) && !(Number(s.value) > 0 && Number(s.value) <= 60)) issue('value', 'Use more than 0 and at most 60 seconds');
    if (s.action === 'assert_count' && s.value && !hasVariable(s.value) && (!Number.isInteger(Number(s.value)) || Number(s.value) < 0)) issue('value', 'Enter a whole number at least 0');
    if (s.action === 'extract' && !s.variable) issue('variable', 'Name the variable to set');
    if (s.action === 'assert_attribute' && !s.attribute?.trim()) issue('attribute', 'Name the attribute');
    if (s.operator && !(s.action === 'assert_count' ? COUNT_OPERATORS : TEXT_OPERATORS).includes(s.operator)) issue('operator', 'Unknown comparison');
    if (s.operator === 'matches' && s.value && !hasVariable(s.value)) {
      try {
        new RegExp(s.value);
      } catch {
        issue('value', 'Not a valid regular expression');
      }
    }
    if (s.action === 'http' && !s.request) issue('request', 'Configure the request');
    if (s.action === 'http' && s.request && (s.request.kind ?? 'request') !== 'request') issue('request', 'Only plain requests can run in a mobile app test');
  });

const serverUrl = z
  .string()
  .trim()
  .min(1, 'Enter the address of an Appium server or device cloud')
  .max(2000)
  .refine((v) => {
    if (hasVariable(v)) return true;
    try {
      const url = new URL(v);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Enter an address with http:// or https://');

export const mobileConfigSchema = z
  .object({
    platform: z.enum(MOBILE_PLATFORMS),
    server: z.object({ url: serverUrl, username: z.string().max(500).optional(), password: z.string().max(2000).optional() }),
    app: z.string().max(4000).optional(),
    appId: z.string().max(300).optional(),
    devices: z
      .array(z.object({ name: z.string().max(200).optional(), version: z.string().max(50).optional(), udid: z.string().max(200).optional() }).refine((d) => Boolean(d.name?.trim() || d.udid?.trim()), 'Enter a device name or UDID'))
      .max(MAX_MOBILE_DEVICES)
      .optional(),
    capabilities: z
      .record(z.string().max(200), z.unknown())
      .refine((c) => JSON.stringify(c).length <= 50_000, 'At most 50 KB')
      .optional(),
    steps: z.array(mobileStepSchema).min(1, 'Add at least one step').max(MAX_MOBILE_STEPS),
    variables: z.record(z.string(), z.string()).optional(),
    keepData: z.boolean().optional(),
    stepScreenshots: z.boolean().optional(),
    screenshot: z.enum(['always', 'on_failure', 'never']).optional(),
  })
  .superRefine((c, zctx) => {
    const own = Object.keys(c.capabilities ?? {}).some((k) => /(^|:)(app|appPackage|bundleId|browserName)$/.test(k));
    if (!c.app?.trim() && !c.appId?.trim() && !own) zctx.addIssue({ code: 'custom', path: ['app'], message: 'Enter the build to install, or the app id of an app on the device' });
    const keys = c.platform === 'android' ? Object.keys(ANDROID_KEYS) : [...Object.keys(IOS_KEYS), ...Object.keys(IOS_CHARACTERS)];
    c.steps.forEach((s, i) => {
      if (s.action === 'press_key' && s.value && !hasVariable(s.value) && !keys.includes(s.value)) zctx.addIssue({ code: 'custom', path: ['steps', i, 'value'], message: `This key is not available on ${c.platform === 'android' ? 'Android' : 'iOS'}` });
    });
  });
