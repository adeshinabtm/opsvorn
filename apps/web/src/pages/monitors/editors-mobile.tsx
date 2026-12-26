import {
  DEFAULT_MOBILE_TIMEOUT_MS,
  IOS_CHARACTERS,
  IOS_KEYS,
  MAX_MOBILE_DEVICES,
  MAX_MOBILE_STEPS,
  MOBILE_ACTIONS,
  MOBILE_ACTION_LABELS,
  MOBILE_ELEMENT_ACTIONS,
  MOBILE_KEYS,
  MOBILE_LOCATORS,
  MOBILE_LOCATOR_LABELS,
  MOBILE_PLATFORMS,
  MOBILE_PLATFORM_LABELS,
  ORIENTATIONS,
  SWIPE_DIRECTIONS,
  describeMobileStep,
  hasMobileLocator,
  type MobileAction,
  type MobileLocator,
  type MobileLocatorStrategy,
  type MobilePlatform,
  type MobileStep,
  type MobileTestConfig,
} from '@shared/mobiletest';
import { COUNT_OPERATORS, TEXT_OPERATORS, type ApiStep } from '@shared/synthetics';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Copy, Trash2, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Checkbox, Field, FormGrid, Input, KeyValueEditor, NumberInput, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { isMobilePlatform, MobileDevicesEditor } from '../synthetics/mobile';
import { AddButton, IconBtn, SecretInput, move, str, type Cfg } from './editors';
import { RequestFields, TemplateHelp, apiStepIssue, cleanApiStep, keyed, newKey, rowKey } from './editors-api';

interface EditorProps { config: Cfg; onChange: (c: Cfg) => void }
type StepState = MobileStep & { __key?: string; __open?: boolean };

const TEXT_LABELS: Record<(typeof TEXT_OPERATORS)[number], string> = { contains: 'contains', equals: 'equals', matches: 'matches regex', not_contains: 'does not contain', starts_with: 'starts with' };
const COUNT_LABELS: Record<(typeof COUNT_OPERATORS)[number], string> = { eq: '=', gte: '>=', lte: '<=', gt: '>', lt: '<' };
const TEXT_OPTIONS = TEXT_OPERATORS.map((value) => ({ value, label: TEXT_LABELS[value] }));
const COUNT_OPTIONS = COUNT_OPERATORS.map((value) => ({ value, label: COUNT_LABELS[value] }));
const VARIABLE = /^[A-Za-z_]\w*$/;
const TEMPLATED = /\{\{[^{}]+\}\}/;
const VALUE_ACTIONS = new Set<MobileAction>(['type', 'press_key', 'swipe', 'open_link', 'background', 'rotate', 'wait', 'assert_text', 'assert_attribute', 'assert_count', 'assert_screen_contains', 'assert_screen_not_contains']);
const keyAllowed = (key: string, platform: MobilePlatform) => platform === 'android' ? MOBILE_KEYS.some((k) => k === key) : Object.hasOwn(IOS_KEYS, key) || Object.hasOwn(IOS_CHARACTERS, key);

const request = (): ApiStep => ({ name: 'HTTP request', method: 'GET', url: '', assertions: [{ source: 'status', operator: 'eq', target: '200' }] });
function defaults(action: MobileAction): Partial<MobileStep> {
  switch (action) {
    case 'wait': return { value: '1000' };
    case 'background': return { value: '5' };
    case 'rotate': return { value: 'landscape' };
    case 'swipe': return { value: 'up' };
    case 'alert': return { accept: true };
    case 'assert_count': return { value: '1', operator: 'eq' };
    case 'assert_text':
    case 'assert_attribute': return { operator: 'contains' };
    case 'http': return { request: request() };
    default: return {};
  }
}

function changeAction(step: StepState, action: MobileAction): StepState {
  if (action === step.action) return step;
  const next: StepState = {
    action, name: step.name, __key: step.__key, __open: step.__open, timeoutMs: step.timeoutMs, critical: step.critical, continueOnFailure: step.continueOnFailure,
    ...(targeted(action) ? { locator: step.locator } : {}),
    ...defaults(action),
  };
  if ((step.action === 'assert_text' || step.action === 'assert_screen_contains' || step.action === 'assert_screen_not_contains') &&
      (action === 'assert_text' || action === 'assert_screen_contains' || action === 'assert_screen_not_contains')) next.value = step.value;
  return next;
}

const targeted = (action: MobileAction) => MOBILE_ELEMENT_ACTIONS.has(action) || action === 'type';
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function capabilities(value: unknown): { object: Record<string, unknown>; error?: never } | { object?: never; error: string } {
  if (value === undefined || value === null || value === '') return { object: {} };
  if (typeof value !== 'string') return isRecord(value) ? { object: value } : { error: 'Capabilities must be a JSON object.' };
  if (!value.trim()) return { object: {} };
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? { object: parsed } : { error: 'Capabilities must be a JSON object, not an array or a value.' };
  } catch {
    return { error: 'Enter valid JSON for capabilities.' };
  }
}

export function MobileEditor({ config, onChange }: EditorProps) {
  const c = config as Partial<MobileTestConfig>;
  const platform = isMobilePlatform(c.platform) ? c.platform : 'android';
  const server = c.server ?? { url: '' };
  const steps = (Array.isArray(c.steps) ? c.steps : []) as StepState[];
  const devices = Array.isArray(c.devices) ? c.devices : [];
  const set = (patch: Cfg) => onChange({ ...config, ...patch });
  const setSteps = (next: StepState[]) => set({ steps: next });
  const [newAction, setNewAction] = useState<MobileAction>('tap');
  const capText = typeof config.__capabilitiesText === 'string' ? config.__capabilitiesText : JSON.stringify(c.capabilities ?? {}, null, 2);
  const capError = capabilities(capText).error;
  const add = () => {
    if (steps.length >= MAX_MOBILE_STEPS) return;
    setSteps([...keyed(steps), { action: newAction, __key: newKey(), __open: true, ...defaults(newAction) }]);
  };
  return (
    <div className="space-y-5">
      <FormGrid>
        <Field label="Platform" required>
          <SegmentedControl<MobilePlatform>
            value={platform}
            onChange={(value) => set({ platform: value })}
            options={MOBILE_PLATFORMS.map((value) => ({ value, label: MOBILE_PLATFORM_LABELS[value] }))}
          />
        </Field>
        <Field label="Appium server URL" required hint="An Appium server or device-cloud endpoint reachable from the selected locations.">
          <Input mono value={str(server.url)} placeholder="https://appium.example.com/wd/hub" onChange={(e) => set({ server: { ...server, url: e.target.value } })} />
        </Field>
        <Field label="Username" hint="Optional for servers or device clouds that require authentication.">
          <Input mono value={str(server.username)} placeholder="Username or {{ USERNAME }}" autoComplete="off" onChange={(e) => set({ server: { ...server, username: e.target.value } })} />
        </Field>
        <Field label="Password or access key" hint="Stored credentials are masked; enter a new value to replace them.">
          <SecretInput value={str(server.password)} placeholder="Password or {{ ACCESS_KEY }}" onChange={(password) => set({ server: { ...server, password } })} />
        </Field>
        <Field label="App build" hint="A URL the server can download, a path on the server, or a device-cloud build ID.">
          <Input mono value={str(c.app)} placeholder="https://builds.example.com/app.apk or {{ BUILD_URL }}" onChange={(e) => set({ app: e.target.value })} />
        </Field>
        <Field label="App ID" hint="Android package or iOS bundle ID. Enough on its own when the app is already installed.">
          <Input mono value={str(c.appId)} placeholder={platform === 'android' ? 'com.example.shop' : 'com.example.Shop'} onChange={(e) => set({ appId: e.target.value })} />
        </Field>
      </FormGrid>

      <Field label="Devices" hint={`Enter a name or UDID for each device. With none selected, the Appium server chooses its default. At most ${MAX_MOBILE_DEVICES}.`}>
        <MobileDevicesEditor value={devices} onChange={(value) => set({ devices: value })} />
      </Field>

      <Field label="Capabilities" hint="Extra WebDriver capabilities as a JSON object; these override the capabilities Opsvorn sets." error={capError}>
        <Textarea mono rows={5} spellCheck={false} value={capText} placeholder={'{\n  "bstack:options": { "buildName": "checkout" }\n}'} onChange={(e) => {
          const text = e.target.value;
          const parsed = capabilities(text);
          set({ __capabilitiesText: text, capabilities: parsed.object });
        }} />
      </Field>

      <Field label="Steps" hint={`Actions run in order. At most ${MAX_MOBILE_STEPS}.`}>
        <div className="space-y-2">
          {steps.map((step, index) => (
            <MobileStepCard
              key={rowKey(step, index)}
              step={step}
              index={index}
              total={steps.length}
              platform={platform}
              onChange={(next) => setSteps(steps.map((s, i) => (i === index ? next : s)))}
              onRemove={() => setSteps(keyed(steps).filter((_, i) => i !== index))}
              onDuplicate={() => setSteps([...keyed(steps).slice(0, index + 1), { ...structuredClone(step), __key: newKey(), __open: true }, ...steps.slice(index + 1)])}
              onMove={(delta) => setSteps(move(keyed(steps), index, index + delta))}
            />
          ))}
          {!steps.length && <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-4 text-xs text-zinc-500">Add actions to exercise the installed app.</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Select inputSize="sm" className="w-56" aria-label="Action to add" value={newAction} options={MOBILE_ACTIONS.map((value) => ({ value, label: MOBILE_ACTION_LABELS[value] }))} onChange={(e) => setNewAction(e.target.value as MobileAction)} />
            <AddButton onClick={add} disabled={steps.length >= MAX_MOBILE_STEPS}>Add step</AddButton>
          </div>
        </div>
      </Field>

      <Field label="Test variables" aside={<TemplateHelp />} hint="Use {{ NAME }} in steps, alongside global variables and values extracted earlier.">
        <KeyValueEditor value={c.variables} onChange={(variables) => set({ variables })} keyPlaceholder="NAME" valuePlaceholder="value" addLabel="Add variable" />
      </Field>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <Toggle size="sm" checked={Boolean(c.keepData)} onChange={(keepData) => set({ keepData })} label="Keep app data between runs" description="Otherwise an installed build is reset before each run." />
        <Toggle size="sm" checked={c.stepScreenshots !== false && c.screenshot !== 'never'} disabled={c.screenshot === 'never'} onChange={(stepScreenshots) => set({ stepScreenshots })} label="Screenshot after every step" />
      </div>
      <Field label="Result screenshots" hint="Step screenshots remain visible in the run timeline when enabled.">
        <Select className="w-64" value={c.screenshot ?? 'on_failure'} options={[{ value: 'on_failure', label: 'Keep when the test fails' }, { value: 'always', label: 'Keep for every run' }, { value: 'never', label: 'Never take screenshots' }]} onChange={(e) => set({ screenshot: e.target.value as MobileTestConfig['screenshot'] })} />
      </Field>
    </div>
  );
}

function MobileStepCard({ step, index, total, platform, onChange, onRemove, onDuplicate, onMove }: {
  step: StepState; index: number; total: number; platform: MobilePlatform; onChange: (step: StepState) => void; onRemove: () => void; onDuplicate: () => void; onMove: (delta: -1 | 1) => void;
}) {
  const open = step.__open ?? false;
  const issue = open ? null : mobileStepIssue(step, platform);
  const set = (patch: Partial<StepState>) => onChange({ ...step, ...patch });
  return (
    <div className="group/step rounded-lg border border-zinc-800 bg-zinc-900/40">
      <div className="flex min-h-9 items-center gap-1.5 pr-1">
        <span className="w-6 shrink-0 text-right text-[11px] text-zinc-500 tabular-nums">{index + 1}</span>
        <button type="button" className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-2 text-left text-[13px] text-zinc-200" aria-expanded={open} onClick={() => set({ __open: !open })}>
          {open ? <ChevronDown className="size-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3.5 shrink-0 text-zinc-500" />}
          <span className="truncate">{step.name?.trim() || (MOBILE_ACTIONS.includes(step.action) ? describeMobileStep(step) : step.action)}</span>
          {step.critical === false && <span className="rounded bg-zinc-800 px-1.5 text-[10px] text-zinc-400">optional</span>}
          {issue && <TriangleAlert className="size-3.5 shrink-0 text-amber-400" aria-label={`This step ${issue}`} />}
        </button>
        <div className="flex shrink-0 items-center">
          <IconBtn label="Move step up" disabled={index === 0} onClick={() => onMove(-1)}><ArrowUp /></IconBtn>
          <IconBtn label="Move step down" disabled={index === total - 1} onClick={() => onMove(1)}><ArrowDown /></IconBtn>
          <IconBtn label="Duplicate step" disabled={total >= MAX_MOBILE_STEPS} onClick={onDuplicate}><Copy /></IconBtn>
          <IconBtn label="Delete step" danger onClick={onRemove}><Trash2 /></IconBtn>
        </div>
      </div>
      {open && (
        <div className="space-y-3 border-t border-zinc-800/70 p-3">
          <FormGrid>
            <Field label="Action">
              <Select inputSize="sm" value={step.action} options={MOBILE_ACTIONS.map((value) => ({ value, label: MOBILE_ACTION_LABELS[value] }))} onChange={(e) => onChange(changeAction(step, e.target.value as MobileAction))} />
            </Field>
            <Field label="Name">
              <Input inputSize="sm" value={str(step.name)} maxLength={200} placeholder={MOBILE_ACTIONS.includes(step.action) ? describeMobileStep(step) : step.action} onChange={(e) => set({ name: e.target.value })} />
            </Field>
          </FormGrid>
          <ActionFields step={step} platform={platform} set={set} />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-zinc-800/60 pt-3">
            {step.action !== 'wait' && step.action !== 'http' && (
              <Field label="Step timeout">
                <NumberInput inputSize="sm" className="w-36" value={step.timeoutMs ?? null} min={100} max={300_000} step={1000} suffix="ms" placeholder={String(DEFAULT_MOBILE_TIMEOUT_MS)} onChange={(n) => set({ timeoutMs: n ?? undefined })} />
              </Field>
            )}
            <Checkbox checked={step.critical !== false} onChange={(v) => set({ critical: v ? undefined : false })} label="Failure fails the test" />
            <Checkbox checked={Boolean(step.continueOnFailure)} onChange={(v) => set({ continueOnFailure: v || undefined })} label="Continue after a failure" />
          </div>
        </div>
      )}
    </div>
  );
}

function LocatorEditor({ value, onChange, platform, optional }: { value?: MobileLocator; onChange: (v?: MobileLocator) => void; platform: MobilePlatform; optional?: boolean }) {
  const [extra, setExtra] = useState<MobileLocatorStrategy | null>(null);
  const used = MOBILE_LOCATORS.filter((k) => value?.[k] !== undefined);
  const rows = used.length ? used : [extra ?? 'accessibilityId'];
  const free = MOBILE_LOCATORS.filter((k) => !rows.includes(k));
  const set = (key: MobileLocatorStrategy, text: string) => onChange({ ...value, [key]: text });
  const remove = (key: MobileLocatorStrategy) => {
    const next = { ...value };
    delete next[key];
    if (key === 'text') delete next.exact;
    onChange(Object.keys(next).length ? next : undefined);
  };
  const placeholder = (k: MobileLocatorStrategy) => k === 'accessibilityId' ? 'checkout_button' : k === 'id' ? (platform === 'android' ? 'com.example:id/checkout' : 'checkoutButton') : k === 'text' ? 'Checkout' : k === 'query' ? (platform === 'android' ? 'new UiSelector().text("Checkout")' : 'label == "Checkout"') : '//android.widget.Button[@text="Checkout"]';
  return (
    <Field label={<>Element{optional && <span className="ml-1 font-normal text-zinc-500">(optional)</span>}</>} hint="Strategies are tried in order: accessibility ID, ID, text, platform query, XPath.">
      <div className="space-y-2">
        {rows.map((k) => (
          <div key={k} className="flex items-center gap-1.5">
            <Select inputSize="sm" className="w-40 shrink-0" aria-label="Locator strategy" value={k} options={MOBILE_LOCATORS.filter((x) => x === k || free.includes(x)).map((x) => ({ value: x, label: MOBILE_LOCATOR_LABELS[x] }))} onChange={(e) => {
              const next = e.target.value as MobileLocatorStrategy;
              const previous = value?.[k];
              const rest = { ...value };
              delete rest[k];
              if (k === 'text') delete rest.exact;
              if (previous !== undefined) rest[next] = previous;
              setExtra(next);
              onChange(Object.keys(rest).length ? rest : undefined);
            }} />
            <Input inputSize="sm" mono aria-label={MOBILE_LOCATOR_LABELS[k]} className="min-w-0 flex-1" value={value?.[k] ?? ''} placeholder={placeholder(k)} onChange={(e) => set(k, e.target.value)} />
            {value?.[k] !== undefined && <IconBtn label={`Remove ${MOBILE_LOCATOR_LABELS[k]} locator`} onClick={() => remove(k)}><Trash2 /></IconBtn>}
          </div>
        ))}
        {value?.text !== undefined && <Checkbox checked={Boolean(value.exact)} onChange={(exact) => onChange({ ...value, exact: exact || undefined })} label="Match the whole text" />}
        {free.length > 0 && <AddButton onClick={() => { const k = free[0]!; setExtra(k); onChange({ ...value, [k]: '' }); }}>Add fallback locator</AddButton>}
      </div>
    </Field>
  );
}

function ActionFields({ step, platform, set }: { step: StepState; platform: MobilePlatform; set: (patch: Partial<StepState>) => void }) {
  const a = step.action;
  const v = str(step.value);
  const text = (label: string, placeholder?: string, hint?: string) => <Field label={label} hint={hint}><Input inputSize="sm" value={v} placeholder={placeholder} onChange={(e) => set({ value: e.target.value })} /></Field>;
  const duration = (label: string, hint: string, placeholder: string) => <Field label={label} hint={hint}><Input inputSize="sm" mono inputMode="numeric" value={v} placeholder={placeholder} onChange={(e) => set({ value: e.target.value })} /></Field>;
  const comparison = (count = false) => (
    <Field label={count ? 'Count' : 'Expected value'}>
      <div className="flex gap-1.5">
        <Select inputSize="sm" className={count ? 'w-20 shrink-0' : 'w-36 shrink-0'} aria-label="Comparison" value={step.operator ?? (count ? 'eq' : 'contains')} options={count ? COUNT_OPTIONS : TEXT_OPTIONS} onChange={(e) => set({ operator: e.target.value })} />
        <Input inputSize="sm" className="min-w-0 flex-1" inputMode={count ? 'numeric' : undefined} value={v} placeholder={count ? '1' : 'Expected text'} onChange={(e) => set({ value: e.target.value })} />
      </div>
    </Field>
  );
  return (
    <div className="space-y-3">
      {targeted(a) && <LocatorEditor value={step.locator} platform={platform} optional={a === 'type'} onChange={(locator) => set({ locator })} />}
      {a === 'type' && text('Text', 'Text to type', 'Without an element, types into the focused field.')}
      {a === 'press_key' && (
        <Field label="Key">
          <Select inputSize="sm" value={v} placeholder="Choose a key" options={[
            ...MOBILE_KEYS.filter((k) => keyAllowed(k, platform)).map((k) => ({ value: k, label: k.replace(/_/g, ' ') })),
            ...(v && !keyAllowed(v, platform) ? [{ value: v, label: v }] : []),
          ]} onChange={(e) => set({ value: e.target.value })} />
        </Field>
      )}
      {a === 'swipe' && <Field label="Direction"><Select inputSize="sm" value={v || 'up'} options={[...SWIPE_DIRECTIONS.map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1) })), ...(TEMPLATED.test(v) ? [{ value: v, label: v }] : [])]} onChange={(e) => set({ value: e.target.value })} /></Field>}
      {a === 'rotate' && <Field label="Orientation"><Select inputSize="sm" value={v || 'landscape'} options={[...ORIENTATIONS.map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1) })), ...(TEMPLATED.test(v) ? [{ value: v, label: v }] : [])]} onChange={(e) => set({ value: e.target.value })} /></Field>}
      {a === 'alert' && <Field label="System dialog"><SegmentedControl<'accept' | 'dismiss'> size="sm" value={step.accept === false ? 'dismiss' : 'accept'} onChange={(value) => set({ accept: value === 'accept' })} options={[{ value: 'accept', label: 'Accept' }, { value: 'dismiss', label: 'Dismiss' }]} /></Field>}
      {a === 'wait' && duration('Wait for', 'Milliseconds; at most 5 minutes.', '1000')}
      {a === 'background' && duration('Send to the background for', 'Seconds; defaults to 5.', '5')}
      {a === 'open_link' && text('Link', 'myapp://checkout or https://example.com')}
      {a === 'extract' && (
        <FormGrid>
          <Field label="Variable"><Input inputSize="sm" mono value={str(step.variable)} placeholder="ORDER_ID" onChange={(e) => set({ variable: e.target.value })} /></Field>
          <Field label="Attribute" hint="Leave empty to read the element's text."><Input inputSize="sm" mono value={str(step.attribute)} placeholder="value" onChange={(e) => set({ attribute: e.target.value })} /></Field>
        </FormGrid>
      )}
      {a === 'assert_attribute' && <Field label="Attribute"><Input inputSize="sm" mono value={str(step.attribute)} placeholder="enabled, text, value" onChange={(e) => set({ attribute: e.target.value })} /></Field>}
      {(a === 'assert_text' || a === 'assert_attribute') && comparison()}
      {a === 'assert_count' && comparison(true)}
      {(a === 'assert_screen_contains' || a === 'assert_screen_not_contains') && text('Screen text', 'Text visible anywhere on the screen')}
      {a === 'http' && <RequestFields step={step.request ?? request()} onChange={(value) => set({ request: value })} />}
    </div>
  );
}

function cleanLocator(locator: MobileLocator | undefined): MobileLocator | undefined {
  if (!locator) return undefined;
  const out: MobileLocator = {};
  for (const k of MOBILE_LOCATORS) if (locator[k]?.trim()) out[k] = locator[k];
  if (out.text && locator.exact !== undefined) out.exact = locator.exact;
  return hasMobileLocator(out) ? out : undefined;
}

export function cleanMobileStep(step: MobileStep): MobileStep {
  const out: MobileStep = { action: step.action };
  if (step.name?.trim()) out.name = step.name.trim();
  if (targeted(step.action)) {
    const locator = cleanLocator(step.locator);
    if (locator) out.locator = locator;
  }
  if (VALUE_ACTIONS.has(step.action) && step.value !== undefined && step.value !== '') out.value = step.value;
  if ((step.action === 'assert_text' || step.action === 'assert_attribute' || step.action === 'assert_count') && step.operator) out.operator = step.operator;
  if ((step.action === 'extract' || step.action === 'assert_attribute') && step.attribute?.trim()) out.attribute = step.attribute.trim();
  if (step.action === 'extract' && step.variable?.trim()) out.variable = step.variable.trim();
  if (step.action === 'alert' && step.accept === false) out.accept = false;
  if (step.action === 'http' && step.request) out.request = cleanApiStep({ ...step.request, name: step.request.name?.trim() || 'HTTP request' });
  if (step.timeoutMs !== undefined && step.action !== 'wait' && step.action !== 'http') out.timeoutMs = step.timeoutMs;
  if (step.critical === false) out.critical = false;
  if (step.continueOnFailure) out.continueOnFailure = true;
  return out;
}

export function buildMobileConfig(c: Cfg, raw: Cfg): Cfg {
  const out = { ...c };
  const src = raw as Partial<MobileTestConfig>;
  out.platform = src.platform ?? 'android';
  const s = src.server ?? { url: '' };
  out.server = { url: str(s.url).trim(), ...(s.username?.trim() ? { username: s.username.trim() } : {}), ...(s.password ? { password: s.password } : {}) };
  if (src.app?.trim()) out.app = src.app.trim(); else delete out.app;
  if (src.appId?.trim()) out.appId = src.appId.trim(); else delete out.appId;
  if (Array.isArray(src.devices) && src.devices.length) out.devices = src.devices.map((d) => ({
    ...(d.name?.trim() ? { name: d.name.trim() } : {}), ...(d.version?.trim() ? { version: d.version.trim() } : {}), ...(d.udid?.trim() ? { udid: d.udid.trim() } : {}),
  })); else delete out.devices;
  const cap = capabilities(typeof raw.__capabilitiesText === 'string' ? raw.__capabilitiesText : src.capabilities);
  delete out.__capabilitiesError;
  if (cap.object) {
    if (Object.keys(cap.object).length) out.capabilities = cap.object;
    else delete out.capabilities;
  } else {
    delete out.capabilities;
    out.__capabilitiesError = cap.error;
  }
  out.steps = (Array.isArray(src.steps) ? src.steps : []).map(cleanMobileStep);
  if (!isRecord(out.variables) || !Object.keys(out.variables).length) delete out.variables;
  if (!src.keepData) delete out.keepData;
  if (src.screenshot === 'never' || src.stepScreenshots === false) out.stepScreenshots = false; else delete out.stepScreenshots;
  if (!src.screenshot || src.screenshot === 'on_failure') delete out.screenshot;
  return out;
}

export function mobileStepIssue(step: MobileStep, platform: MobilePlatform): string | null {
  if (!MOBILE_ACTIONS.includes(step.action)) return `uses an unknown action "${step.action}"`;
  if (MOBILE_ELEMENT_ACTIONS.has(step.action) && !hasMobileLocator(step.locator)) return 'needs an element to act on';
  const v = str(step.value).trim();
  if (step.action === 'type' && !v) return 'needs the text to type';
  if (step.action === 'press_key' && (!v || (!TEMPLATED.test(v) && !keyAllowed(v, platform)))) return 'needs a key supported by this platform';
  if (step.action === 'swipe' && v && !TEMPLATED.test(v) && !SWIPE_DIRECTIONS.some((x) => x === v)) return 'needs a swipe direction: up, down, left or right';
  if (step.action === 'rotate' && v && !TEMPLATED.test(v) && !ORIENTATIONS.some((x) => x === v)) return 'needs portrait or landscape';
  if (step.action === 'open_link' && !v) return 'needs a link to open';
  if (step.action === 'wait' || step.action === 'background') {
    if (!v || TEMPLATED.test(v)) return step.action === 'wait' && !v ? 'needs a duration in milliseconds' : null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return step.action === 'wait' ? 'needs a duration in milliseconds' : 'needs a duration in seconds';
    if (step.action === 'wait' && n > 300_000) return 'can wait at most 5 minutes';
  }
  if (step.action === 'extract') {
    if (!step.variable?.trim()) return 'needs the variable to set';
    if (!VARIABLE.test(step.variable) || step.variable.length > 64) return 'needs a variable made of letters, digits and _ (not starting with a digit)';
  }
  if (step.action === 'assert_attribute' && !step.attribute?.trim()) return 'needs the attribute to check';
  if ((step.action === 'assert_text' || step.action === 'assert_screen_contains' || step.action === 'assert_screen_not_contains') && !v) return 'needs the text to look for';
  if (step.action === 'assert_count' && (!v || (!TEMPLATED.test(v) && (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)))))) return 'needs the expected number of elements';
  if ((step.action === 'assert_text' || step.action === 'assert_attribute') && step.operator && !TEXT_OPERATORS.some((x) => x === step.operator)) return 'uses an unknown text comparison';
  if (step.action === 'assert_count' && step.operator && !COUNT_OPERATORS.some((x) => x === step.operator)) return 'uses an unknown count comparison';
  if (step.action === 'http') {
    if (!step.request) return 'needs the request to send';
    const issue = apiStepIssue(step.request, { needName: false });
    if (issue) return issue;
  }
  if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 300_000)) return 'needs a timeout between 100 ms and 5 minutes';
  return null;
}

export function validateMobileConfig(c: Cfg): string | null {
  const config = c as Partial<MobileTestConfig>;
  if (typeof c.__capabilitiesError === 'string') return c.__capabilitiesError;
  const platform = config.platform;
  if (!isMobilePlatform(platform)) return 'Choose Android or iOS';
  const url = config.server?.url?.trim() ?? '';
  if (!url) return 'Enter the Appium server URL';
  if (!TEMPLATED.test(url) && !/^https?:\/\/\S+$/i.test(url)) return 'The Appium server URL must start with http:// or https://';
  if (!config.app?.trim() && !config.appId?.trim()) return 'Enter an app build or an app ID';
  const devices = Array.isArray(config.devices) ? config.devices : [];
  const steps = Array.isArray(config.steps) ? config.steps : [];
  if (devices.length > MAX_MOBILE_DEVICES) return `A test can have at most ${MAX_MOBILE_DEVICES} devices`;
  for (const [i, d] of devices.entries()) if (!d.name?.trim() && !d.udid?.trim()) return `Device ${i + 1} needs a name or a UDID`;
  if (!steps.length) return 'Add at least one step';
  if (steps.length > MAX_MOBILE_STEPS) return `A test can have at most ${MAX_MOBILE_STEPS} steps`;
  for (const [i, step] of steps.entries()) {
    const issue = mobileStepIssue(step, platform);
    if (issue) return `Step ${i + 1} (${step.name?.trim() || MOBILE_ACTION_LABELS[step.action] || step.action}) ${issue}`;
  }
  return null;
}
