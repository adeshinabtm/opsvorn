// What each browser test action needs, for the step editor, the recorder and the run views.
import type { BrowserAction, BrowserLocator, BrowserStep } from '@shared/synthetics';
import {
  AppWindow,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Braces,
  Camera,
  ChevronsUpDown,
  Code,
  Combine,
  CornerDownLeft,
  Download,
  Eye,
  EyeOff,
  FileSearch,
  FileX,
  Frame,
  Globe,
  Hash,
  Heading,
  Hourglass,
  Images,
  Keyboard,
  Link,
  Link2,
  MessageSquare,
  MousePointer,
  MousePointer2,
  MousePointerClick,
  Move,
  MoveVertical,
  Network,
  Pointer,
  RotateCw,
  ScanSearch,
  Send,
  Square,
  SquareCheck,
  Tag,
  Terminal,
  TextCursorInput,
  Timer,
  Type,
  Upload,
  Variable,
  type LucideIcon,
} from 'lucide-react';

export type ActionGroup = 'navigation' | 'interaction' | 'wait' | 'assert' | 'advanced';

export const ACTION_GROUPS: Array<{ id: ActionGroup; label: string }> = [
  { id: 'navigation', label: 'Navigation' },
  { id: 'interaction', label: 'Interaction' },
  { id: 'wait', label: 'Waits' },
  { id: 'assert', label: 'Assertions' },
  { id: 'advanced', label: 'Advanced' },
];

type Need = 'required' | 'optional' | 'none';

export interface BrowserActionMeta {
  label: string;
  group: ActionGroup;
  icon: LucideIcon;
  /** The element the step acts on (a locator or a CSS selector). */
  selector: Need;
  value: Need;
  valueLabel?: string;
  valuePlaceholder?: string;
  selectorPlaceholder?: string;
  /** One line under the step explaining the value. */
  help?: string;
  /** Text (contains, equals…) or count (=, ≥…) comparison. */
  operators?: 'text' | 'count';
  /** Code editors for JavaScript values. */
  code?: boolean;
}

export const BROWSER_ACTION_META: Record<BrowserAction, BrowserActionMeta> = {
  goto: {
    label: 'Go to URL',
    group: 'navigation',
    icon: Globe,
    selector: 'none',
    value: 'required',
    valueLabel: 'URL',
    valuePlaceholder: 'https://shop.example.com/ or /login',
    help: 'Paths such as /login open on the current site.',
  },
  go_back: { label: 'Go back', group: 'navigation', icon: ArrowLeft, selector: 'none', value: 'none' },
  go_forward: { label: 'Go forward', group: 'navigation', icon: ArrowRight, selector: 'none', value: 'none' },
  reload: { label: 'Reload', group: 'navigation', icon: RotateCw, selector: 'none', value: 'none' },
  switch_tab: {
    label: 'Switch tab',
    group: 'navigation',
    icon: AppWindow,
    selector: 'none',
    value: 'optional',
    valueLabel: 'Tab',
    valuePlaceholder: 'Newest tab',
    help: 'Empty switches to the newest tab, 1 is the first tab, any other text matches the tab URL or title.',
  },
  switch_frame: {
    label: 'Switch frame',
    group: 'navigation',
    icon: Frame,
    selector: 'optional',
    value: 'optional',
    valueLabel: 'Or',
    valuePlaceholder: 'main',
    selectorPlaceholder: 'iframe#payment',
    help: 'Later steps run inside this iframe. Use the value "main" to go back to the page.',
  },
  click: { label: 'Click', group: 'interaction', icon: MousePointerClick, selector: 'required', value: 'none', selectorPlaceholder: 'button[type=submit]' },
  dblclick: { label: 'Double-click', group: 'interaction', icon: MousePointer2, selector: 'required', value: 'none' },
  right_click: { label: 'Right-click', group: 'interaction', icon: MousePointer, selector: 'required', value: 'none' },
  hover: { label: 'Hover', group: 'interaction', icon: Pointer, selector: 'required', value: 'none', selectorPlaceholder: 'nav .menu' },
  fill: {
    label: 'Fill field',
    group: 'interaction',
    icon: TextCursorInput,
    selector: 'required',
    value: 'optional',
    valueLabel: 'Text',
    valuePlaceholder: 'Text, {{ VARIABLE }} or empty to clear',
    selectorPlaceholder: '#email',
  },
  type: {
    label: 'Type keys',
    group: 'interaction',
    icon: Keyboard,
    selector: 'optional',
    value: 'required',
    valueLabel: 'Text',
    valuePlaceholder: 'Typed one key at a time',
    selectorPlaceholder: 'The focused element',
    help: 'Types character by character, for fields that react to each key (search-as-you-type).',
  },
  press: {
    label: 'Press key',
    group: 'interaction',
    icon: CornerDownLeft,
    selector: 'optional',
    value: 'required',
    valueLabel: 'Key',
    valuePlaceholder: 'Enter, Tab, Escape, Control+A',
    selectorPlaceholder: 'The focused element',
  },
  select: {
    label: 'Select option',
    group: 'interaction',
    icon: ChevronsUpDown,
    selector: 'required',
    value: 'required',
    valueLabel: 'Option',
    valuePlaceholder: 'Option value or label',
    selectorPlaceholder: 'select#plan',
  },
  check: { label: 'Check', group: 'interaction', icon: SquareCheck, selector: 'required', value: 'none', selectorPlaceholder: '#terms' },
  uncheck: { label: 'Uncheck', group: 'interaction', icon: Square, selector: 'required', value: 'none' },
  scroll: {
    label: 'Scroll',
    group: 'interaction',
    icon: MoveVertical,
    selector: 'optional',
    value: 'optional',
    valueLabel: 'Where',
    valuePlaceholder: 'bottom, top, down, 600 or 0,1200',
    selectorPlaceholder: 'Scroll this element into view',
  },
  upload: { label: 'Upload files', group: 'interaction', icon: Upload, selector: 'required', value: 'none', selectorPlaceholder: 'input[type=file]' },
  drag: { label: 'Drag and drop', group: 'interaction', icon: Move, selector: 'required', value: 'none', selectorPlaceholder: 'Element to drag' },
  dialog: {
    label: 'Handle dialogs',
    group: 'interaction',
    icon: MessageSquare,
    selector: 'none',
    value: 'optional',
    valueLabel: 'Prompt text',
    valuePlaceholder: 'Answer for prompt() dialogs',
    help: 'Applies to the alert, confirm and prompt dialogs opened by later steps.',
  },
  wait: { label: 'Wait', group: 'wait', icon: Timer, selector: 'none', value: 'required', valueLabel: 'Milliseconds', valuePlaceholder: '1000' },
  wait_for: { label: 'Wait for element', group: 'wait', icon: Hourglass, selector: 'required', value: 'none', selectorPlaceholder: '.dashboard' },
  wait_for_url: {
    label: 'Wait for URL',
    group: 'wait',
    icon: Link,
    selector: 'none',
    value: 'required',
    valueLabel: 'URL',
    valuePlaceholder: '/order/ or /\\/order\\/\\d+/',
    operators: 'text',
  },
  wait_for_network_idle: { label: 'Wait for network idle', group: 'wait', icon: Network, selector: 'none', value: 'none' },
  assert_text: {
    label: 'Text',
    group: 'assert',
    icon: Type,
    selector: 'optional',
    value: 'required',
    valueLabel: 'Text',
    valuePlaceholder: 'Order confirmed',
    selectorPlaceholder: 'The whole page',
    operators: 'text',
  },
  assert_visible: { label: 'Element is visible', group: 'assert', icon: Eye, selector: 'required', value: 'none', selectorPlaceholder: 'nav .avatar' },
  assert_present: { label: 'Element is present', group: 'assert', icon: ScanSearch, selector: 'required', value: 'none' },
  assert_hidden: { label: 'Element is hidden', group: 'assert', icon: EyeOff, selector: 'required', value: 'none' },
  assert_absent: { label: 'Element is absent', group: 'assert', icon: EyeOff, selector: 'required', value: 'none', selectorPlaceholder: '.error-banner' },
  assert_attribute: {
    label: 'Attribute',
    group: 'assert',
    icon: Tag,
    selector: 'required',
    value: 'optional',
    valueLabel: 'Value',
    valuePlaceholder: 'Empty: the attribute just has to exist',
    operators: 'text',
  },
  assert_count: {
    label: 'Element count',
    group: 'assert',
    icon: Hash,
    selector: 'required',
    value: 'required',
    valueLabel: 'Count',
    valuePlaceholder: '3',
    operators: 'count',
    selectorPlaceholder: '.cart-item',
  },
  assert_url: {
    label: 'URL',
    group: 'assert',
    icon: Link2,
    selector: 'none',
    value: 'required',
    valueLabel: 'URL',
    valuePlaceholder: '/dashboard or /\\/orders\\/\\d+/',
    operators: 'text',
  },
  assert_title: { label: 'Page title', group: 'assert', icon: Heading, selector: 'none', value: 'required', valueLabel: 'Title', valuePlaceholder: 'Checkout', operators: 'text' },
  assert_page_contains: {
    label: 'Page contains',
    group: 'assert',
    icon: FileSearch,
    selector: 'none',
    value: 'required',
    valueLabel: 'Text',
    valuePlaceholder: 'Thank you for your order',
  },
  assert_page_not_contains: {
    label: 'Page does not contain',
    group: 'assert',
    icon: FileX,
    selector: 'none',
    value: 'required',
    valueLabel: 'Text',
    valuePlaceholder: 'Something went wrong',
  },
  assert_request: {
    label: 'Network request',
    group: 'assert',
    icon: ArrowLeftRight,
    selector: 'none',
    value: 'optional',
    valueLabel: 'URL',
    valuePlaceholder: '/api/checkout or **/api/*',
    help: 'Passes when the page made a matching request that returned the expected status (any status below 400 by default).',
  },
  assert_download: {
    label: 'File downloaded',
    group: 'assert',
    icon: Download,
    selector: 'none',
    value: 'optional',
    valueLabel: 'File name',
    valuePlaceholder: 'invoice.pdf (empty: any file)',
    operators: 'text',
  },
  assert_no_console_errors: { label: 'No console errors', group: 'assert', icon: Terminal, selector: 'none', value: 'none' },
  assert_js: {
    label: 'JavaScript is true',
    group: 'assert',
    icon: Braces,
    selector: 'none',
    value: 'required',
    valueLabel: 'Expression',
    valuePlaceholder: "document.querySelectorAll('.item').length > 0",
    code: true,
  },
  assert_visual: {
    label: 'Looks like the baseline',
    group: 'assert',
    icon: Images,
    selector: 'optional',
    value: 'none',
    selectorPlaceholder: 'The whole page',
    help: 'Compares a screenshot with the accepted baseline. The first run saves the baseline.',
  },
  extract: {
    label: 'Extract variable',
    group: 'advanced',
    icon: Variable,
    selector: 'optional',
    value: 'optional',
    valueLabel: 'Pattern',
    valuePlaceholder: '/Order #(\\d+)/ (optional)',
  },
  run_js: {
    label: 'Run JavaScript',
    group: 'advanced',
    icon: Code,
    selector: 'none',
    value: 'required',
    valueLabel: 'Code',
    valuePlaceholder: "localStorage.setItem('consent', 'yes')",
    code: true,
  },
  http: { label: 'HTTP request', group: 'advanced', icon: Send, selector: 'none', value: 'none' },
  subtest: { label: 'Run another test', group: 'advanced', icon: Combine, selector: 'none', value: 'none' },
  screenshot: { label: 'Screenshot', group: 'advanced', icon: Camera, selector: 'none', value: 'none' },
};

/** Actions in picker order, grouped. */
export function actionsByGroup(): Array<{ group: ActionGroup; label: string; actions: BrowserAction[] }> {
  return ACTION_GROUPS.map((g) => ({
    group: g.id,
    label: g.label,
    actions: (Object.keys(BROWSER_ACTION_META) as BrowserAction[]).filter((a) => BROWSER_ACTION_META[a].group === g.id),
  }));
}

export function actionLabel(action: string): string {
  const meta = BROWSER_ACTION_META[action as BrowserAction];
  if (!meta) return action;
  return meta.group === 'assert' ? `Assert ${meta.label.charAt(0).toLowerCase()}${meta.label.slice(1)}` : meta.label;
}

export function ActionIcon({ action, className }: { action: string; className?: string }) {
  const Icon = BROWSER_ACTION_META[action as BrowserAction]?.icon ?? MousePointerClick;
  return <Icon className={className} />;
}

export const TEXT_OPERATOR_LABELS: Record<string, string> = {
  contains: 'contains',
  equals: 'equals',
  starts_with: 'starts with',
  matches: 'matches regex',
  not_contains: 'does not contain',
};

export const COUNT_OPERATOR_LABELS: Record<string, string> = { eq: '=', gte: '≥', lte: '≤', gt: '>', lt: '<' };

/** Locator strategies in the order the runner tries them. */
export const LOCATOR_FIELDS: Array<{ key: Exclude<keyof BrowserLocator, 'exact' | 'name'>; label: string; placeholder: string }> = [
  { key: 'role', label: 'Role', placeholder: 'button' },
  { key: 'label', label: 'Label', placeholder: 'Email' },
  { key: 'placeholder', label: 'Placeholder', placeholder: 'Search products' },
  { key: 'text', label: 'Text', placeholder: 'Sign in' },
  { key: 'testId', label: 'Test ID', placeholder: 'checkout-button' },
  { key: 'css', label: 'CSS', placeholder: 'form button[type=submit]' },
  { key: 'xpath', label: 'XPath', placeholder: '//button[@id="pay"]' },
];

export type LocatorKey = (typeof LOCATOR_FIELDS)[number]['key'];

/** True when a step (or a drag target) points at an element. */
export function hasTarget(s: { selector?: string; locator?: BrowserLocator } | undefined): boolean {
  if (!s) return false;
  if (s.selector?.trim()) return true;
  return Object.entries(s.locator ?? {}).some(([k, v]) => k !== 'exact' && typeof v === 'string' && v.trim() !== '');
}

/** The first locator strategy set on a step (the legacy `selector` reads as CSS). */
export function primaryStrategy(locator: BrowserLocator | undefined, selector?: string): LocatorKey {
  for (const f of LOCATOR_FIELDS) if (locator?.[f.key]?.trim()) return f.key;
  if (selector?.trim()) return 'css';
  return 'css';
}

export type EditableStep = BrowserStep & { __key?: string; __open?: boolean };
