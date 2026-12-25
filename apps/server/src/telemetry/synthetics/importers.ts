// Importers that turn recordings made elsewhere into Opsvorn browser steps:
// - Chrome DevTools Recorder JSON exports (the @puppeteer/replay schema), and
// - Playwright codegen output (page.goto, getByRole/getByText/getByLabel…, actions and expect()).
// Both return the steps they understood plus the parts they skipped, so the UI can say what is missing.
import type { BrowserConfig, BrowserLocator, BrowserStep, KeyModifier } from '../../shared/synthetics';

export interface ImportResult {
  name?: string;
  config: BrowserConfig;
  skipped: Array<{ line?: number; text: string; reason: string }>;
  warnings: string[];
}

const MAX_STEPS = 200;

// ------------------------------------------------------------------ Chrome DevTools Recorder

interface RecorderStep {
  type?: string;
  selectors?: Array<string | string[]>;
  url?: string;
  value?: string;
  key?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  button?: string;
  target?: string;
  frame?: number[];
  count?: number;
  operator?: string;
  visible?: boolean;
  expression?: string;
  timeout?: number;
  download?: number;
  upload?: number;
  latency?: number;
  offline?: boolean;
  title?: string;
}

/** `aria/Pay now[role="button"]` → role and name. */
function ariaLocator(rest: string): BrowserLocator {
  const m = /^(.*?)(?:\[role="([^"]+)"\])?$/.exec(rest.trim());
  const name = (m?.[1] ?? rest).trim();
  const role = m?.[2];
  return role ? { role, ...(name ? { name } : {}) } : { text: name };
}

/** Folds Recorder selectors (first of each kind wins, in the Recorder's order) into one locator. */
export function recorderLocator(selectors: Array<string | string[]> | undefined): { locator?: BrowserLocator; warning?: string } {
  if (!Array.isArray(selectors) || !selectors.length) return {};
  const loc: BrowserLocator = {};
  let chained = false;
  for (const raw of selectors) {
    const parts = Array.isArray(raw) ? raw : [raw];
    if (parts.length !== 1) {
      // Chains go through shadow roots or iframes; Playwright's CSS already pierces open shadow roots.
      chained = true;
      continue;
    }
    const sel = String(parts[0] ?? '').trim();
    if (!sel) continue;
    if (sel.startsWith('aria/')) {
      const a = ariaLocator(sel.slice(5));
      if (a.role && !loc.role) Object.assign(loc, a);
      else if (a.text && !loc.text) loc.text = a.text;
    } else if (sel.startsWith('text/')) {
      if (!loc.text) loc.text = sel.slice(5);
    } else if (sel.startsWith('xpath/')) {
      if (!loc.xpath) loc.xpath = sel.slice(6);
    } else if (sel.startsWith('pierce/')) {
      if (!loc.css) loc.css = sel.slice(7);
    } else if (!loc.css) {
      loc.css = sel;
    }
  }
  if (!Object.keys(loc).length) {
    const last = selectors.find((s) => Array.isArray(s) && s.length > 1) as string[] | undefined;
    if (last) return { locator: { css: last[last.length - 1]! }, warning: 'An element inside a shadow root or iframe was matched by its last selector only' };
    return {};
  }
  return { locator: loc, ...(chained && !loc.css && !loc.role ? { warning: 'Some selectors went through iframes or shadow roots and were ignored' } : {}) };
}

const RECORDER_MODIFIERS: Record<string, KeyModifier> = { Shift: 'Shift', Control: 'Control', Alt: 'Alt', Meta: 'Meta' };
const OPERATORS: Record<string, string> = { '==': 'eq', '>=': 'gte', '<=': 'lte', '>': 'gt', '<': 'lt' };

/** Converts a Chrome DevTools Recorder JSON export into browser steps. */
export function importChromeRecording(input: string | unknown): ImportResult {
  let doc: unknown = input;
  if (typeof input === 'string') {
    try {
      doc = JSON.parse(input);
    } catch {
      throw new Error('This is not valid JSON. In Chrome DevTools > Recorder, use "Export > JSON".');
    }
  }
  const rec = doc as { title?: string; steps?: RecorderStep[] };
  if (!rec || !Array.isArray(rec.steps)) throw new Error('No "steps" array found: export the recording from Chrome DevTools > Recorder as JSON');
  const steps: BrowserStep[] = [];
  const skipped: ImportResult['skipped'] = [];
  const warnings = new Set<string>();
  const config: BrowserConfig = { steps };
  const held: KeyModifier[] = [];
  let currentTarget = 'main';
  let frameDepth = 0;

  rec.steps.forEach((s, i) => {
    const line = i + 1;
    const type = String(s?.type ?? '');
    const where = (s?.target ?? 'main') || 'main';
    if (where !== currentTarget && ['click', 'doubleClick', 'change', 'keyDown', 'hover', 'scroll', 'waitForElement'].includes(type)) {
      steps.push({ action: 'switch_tab', value: where === 'main' ? '1' : where, name: where === 'main' ? 'Switch back to the first tab' : `Switch to the tab at ${where}` });
      currentTarget = where;
    }
    const frames = Array.isArray(s?.frame) ? s.frame.length : 0;
    if (frames !== frameDepth && ['click', 'doubleClick', 'change', 'hover', 'waitForElement'].includes(type)) {
      if (frames) warnings.add('Steps inside iframes need a "Switch to iframe" step with the iframe selector: check the imported steps');
      else steps.push({ action: 'switch_frame', value: 'main', name: 'Back to the main page' });
      frameDepth = frames;
    }
    const { locator, warning } = recorderLocator(s?.selectors);
    if (warning) warnings.add(warning);
    switch (type) {
      case 'setViewport':
        if (s.width && s.height) config.viewport = { width: Math.round(s.width), height: Math.round(s.height) };
        return;
      case 'navigate':
        if (s.url) steps.push({ action: 'goto', value: s.url });
        return;
      case 'click':
        if (!locator) return void skipped.push({ line, text: type, reason: 'No usable selector' });
        steps.push({ action: s.button === 'secondary' ? 'right_click' : 'click', locator, ...(held.length ? { modifiers: [...held] } : {}) });
        return;
      case 'doubleClick':
        if (!locator) return void skipped.push({ line, text: type, reason: 'No usable selector' });
        steps.push({ action: 'dblclick', locator });
        return;
      case 'hover':
        if (!locator) return void skipped.push({ line, text: type, reason: 'No usable selector' });
        steps.push({ action: 'hover', locator });
        return;
      case 'change':
        if (!locator) return void skipped.push({ line, text: type, reason: 'No usable selector' });
        steps.push({ action: 'fill', locator, value: String(s.value ?? '') });
        return;
      case 'keyDown': {
        const key = String(s.key ?? '');
        if (RECORDER_MODIFIERS[key]) {
          if (!held.includes(RECORDER_MODIFIERS[key]!)) held.push(RECORDER_MODIFIERS[key]!);
          return;
        }
        if (key) steps.push({ action: 'press', value: [...held, key].join('+') });
        return;
      }
      case 'keyUp': {
        const mod = RECORDER_MODIFIERS[String(s.key ?? '')];
        if (mod) held.splice(held.indexOf(mod), 1);
        return;
      }
      case 'scroll':
        if (locator) steps.push({ action: 'scroll', locator });
        else steps.push({ action: 'scroll', value: `${Math.round(s.x ?? 0)},${Math.round(s.y ?? 0)}`, name: `Scroll to ${Math.round(s.x ?? 0)}, ${Math.round(s.y ?? 0)}` });
        return;
      case 'waitForElement': {
        if (!locator) return void skipped.push({ line, text: type, reason: 'No usable selector' });
        if (s.count !== undefined) steps.push({ action: 'assert_count', locator, operator: OPERATORS[s.operator ?? '=='] ?? 'eq', value: String(s.count) });
        else if (s.visible === false) steps.push({ action: 'assert_hidden', locator });
        else steps.push({ action: 'wait_for', locator, ...(s.timeout ? { timeoutMs: s.timeout } : {}) });
        return;
      }
      case 'waitForExpression':
        if (s.expression) steps.push({ action: 'assert_js', value: s.expression, name: 'Wait until the expression is true' });
        return;
      case 'emulateNetworkConditions':
        if (s.offline) config.emulation = { ...config.emulation, network: 'offline' };
        else
          config.emulation = {
            ...config.emulation,
            network: 'custom',
            customNetwork: { downloadKbps: Math.round(((s.download ?? 0) * 8) / 1000), uploadKbps: Math.round(((s.upload ?? 0) * 8) / 1000), latencyMs: Math.round(s.latency ?? 0) },
          };
        return;
      case 'close':
        return;
      default:
        skipped.push({ line, text: type || JSON.stringify(s).slice(0, 80), reason: type === 'customStep' ? 'Custom steps run Recorder extensions' : 'Unsupported step type' });
    }
  });
  if (steps.length > MAX_STEPS) throw new Error(`The recording has ${steps.length} steps; the limit is ${MAX_STEPS}`);
  return { ...(rec.title ? { name: String(rec.title).slice(0, 200) } : {}), config, skipped, warnings: [...warnings] };
}

// ------------------------------------------------------------------ Playwright codegen

/** Splits `a, { b: 1 }` style argument lists into raw parts (quotes, brackets and braces aware). */
function splitArgs(src: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quote) {
      cur += ch;
      if (ch === '\\') cur += src[++i] ?? '';
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** A JS string literal's value, or null. */
function str(src: string | undefined): string | null {
  const s = src?.trim() ?? '';
  const m = /^(['"`])([\s\S]*)\1$/.exec(s);
  if (!m) return null;
  return m[2]!.replace(/\\(['"`\\])/g, '$1').replace(/\\n/g, '\n');
}

/** A JS regex literal as Opsvorn's `/…/flags` text, or null. */
function regex(src: string | undefined): string | null {
  const s = src?.trim() ?? '';
  return /^\/.+\/[a-z]*$/.test(s) ? s : null;
}

/** Reads `{ name: 'Pay', exact: true }` into a plain object (string, number and boolean values). */
function options(src: string | undefined): Record<string, string | number | boolean | string[]> {
  const out: Record<string, string | number | boolean | string[]> = {};
  const s = src?.trim() ?? '';
  if (!s.startsWith('{')) return out;
  for (const part of splitArgs(s.slice(1, -1))) {
    const m = /^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+)$/.exec(part);
    if (!m) continue;
    const raw = m[2]!.trim();
    const v = str(raw) ?? regex(raw);
    if (v !== null) out[m[1]!] = v;
    else if (raw === 'true' || raw === 'false') out[m[1]!] = raw === 'true';
    else if (/^-?\d+(\.\d+)?$/.test(raw)) out[m[1]!] = Number(raw);
    else if (raw.startsWith('[')) out[m[1]!] = splitArgs(raw.slice(1, -1)).map((x) => str(x) ?? x);
  }
  return out;
}

interface Call {
  name: string;
  args: string[];
}

/** Parses `page.getByRole('x', {...}).first().click()` into [getByRole, first, click]. */
function parseChain(src: string): { root: string; calls: Call[] } | null {
  const m = /^([A-Za-z_$][\w$]*)/.exec(src);
  if (!m) return null;
  const calls: Call[] = [];
  let i = m[1]!.length;
  while (i < src.length) {
    const dot = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(src.slice(i));
    if (!dot) return null;
    i += dot[0].length;
    const name = dot[1]!;
    if (src[i] !== '(') {
      calls.push({ name, args: [] });
      continue;
    }
    let depth = 0;
    let quote: string | null = null;
    let j = i;
    for (; j < src.length; j++) {
      const ch = src[j]!;
      if (quote) {
        if (ch === '\\') j++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      else if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) break;
    }
    if (depth !== 0 || j >= src.length) return null;
    calls.push({ name, args: splitArgs(src.slice(i + 1, j)) });
    i = j + 1;
  }
  return { root: m[1]!, calls };
}

const LOCATOR_CALLS = new Set(['getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByTestId', 'getByTitle', 'getByAltText', 'locator', 'first', 'last', 'nth', 'filter', 'frameLocator', 'contentFrame']);

/** Builds an Opsvorn locator from a codegen locator chain (the last element-finding call wins). */
function chainLocator(calls: Call[], warnings: Set<string>): BrowserLocator | null {
  let loc: BrowserLocator | null = null;
  let finders = 0;
  for (const c of calls) {
    const first = str(c.args[0]) ?? regex(c.args[0]) ?? undefined;
    const opts = options(c.args[1]);
    const exact = opts.exact === true ? { exact: true } : {};
    switch (c.name) {
      case 'getByRole':
        if (!first) return null;
        loc = { role: first, ...(typeof opts.name === 'string' ? { name: opts.name } : {}), ...exact };
        finders++;
        break;
      case 'getByText':
        if (!first) return null;
        loc = { text: first, ...exact };
        finders++;
        break;
      case 'getByLabel':
        if (!first) return null;
        loc = { label: first, ...exact };
        finders++;
        break;
      case 'getByPlaceholder':
        if (!first) return null;
        loc = { placeholder: first, ...exact };
        finders++;
        break;
      case 'getByTestId':
        if (!first) return null;
        loc = { testId: first };
        finders++;
        break;
      case 'getByTitle':
      case 'getByAltText':
        if (!first) return null;
        loc = { css: `[${c.name === 'getByTitle' ? 'title' : 'alt'}="${first.replace(/"/g, '\\"')}"]` };
        finders++;
        break;
      case 'locator': {
        if (!first) return null;
        if (first.startsWith('xpath=') || first.startsWith('//')) loc = { xpath: first.replace(/^xpath=/, '') };
        else if (first.startsWith('text=')) loc = { text: first.slice(5).replace(/^"(.*)"$/, '$1') };
        else if (first.startsWith('internal:')) return null;
        else loc = { css: first.replace(/^css=/, '') };
        finders++;
        break;
      }
      case 'first':
        break;
      case 'last':
      case 'nth':
      case 'filter':
        warnings.add(`.${c.name}() is not supported: the imported step uses the first matching element`);
        break;
      case 'frameLocator':
      case 'contentFrame':
        warnings.add('Elements inside iframes need a "Switch to iframe" step before them: check the imported steps');
        break;
      default:
        return null;
    }
  }
  if (finders > 1) warnings.add('Chained locators were reduced to their last part: check that they still find the right element');
  return loc;
}

const BOILERPLATE = /^(import\s|const\s*\{|test\(|test\.use\(|}\);?$|\}\)\(\);?$|\(async\s*\(\)\s*=>|const\s+(browser|context|page)\s*=|await\s+(context|browser)\.close\(\)|\/\/|\/\*|\*|$)/;

/** Converts Playwright codegen output (JavaScript or TypeScript) into browser steps. */
export function importPlaywrightCode(source: string): ImportResult {
  const steps: BrowserStep[] = [];
  const skipped: ImportResult['skipped'] = [];
  const warnings = new Set<string>();
  const lines = source.split(/\r?\n/);
  lines.forEach((rawLine, idx) => {
    const line = idx + 1;
    const text = rawLine.trim();
    if (BOILERPLATE.test(text)) return;
    let src = text.replace(/^await\s+/, '').replace(/;\s*$/, '');
    if (/^const\s+\w+(Promise)?\s*=/.test(src)) {
      skipped.push({ line, text, reason: 'Popups and downloads: add a "Switch tab" or "File downloaded" step instead' });
      return;
    }
    try {
      // expect(page).toHaveURL(...) / expect(locator).toBeVisible() / expect(...).not.toX()
      const exp = /^expect\(([\s\S]+?)\)\s*\.\s*((?:not\s*\.\s*)?)(to\w+)\(([\s\S]*)\)$/.exec(src);
      if (exp) {
        const [, subject, not, matcher, argSrc] = exp as unknown as [string, string, string, string, string];
        const args = splitArgs(argSrc);
        const arg = str(args[0]) ?? regex(args[0]);
        if (subject.trim() === 'page') {
          if (matcher === 'toHaveURL' && arg) return void steps.push({ action: 'assert_url', operator: regex(args[0]) ? 'matches' : not ? 'not_contains' : 'equals', value: arg });
          if (matcher === 'toHaveTitle' && arg) return void steps.push({ action: 'assert_title', operator: regex(args[0]) ? 'matches' : 'equals', value: arg });
          return void skipped.push({ line, text, reason: `${matcher} on the page is not supported` });
        }
        const chain = parseChain(subject.trim());
        const locator = chain ? chainLocator(chain.calls, warnings) : null;
        if (!locator) return void skipped.push({ line, text, reason: 'Unsupported locator' });
        const negated = Boolean(not);
        switch (matcher) {
          case 'toBeVisible':
            return void steps.push({ action: negated ? 'assert_hidden' : 'assert_visible', locator });
          case 'toBeHidden':
            return void steps.push({ action: negated ? 'assert_visible' : 'assert_hidden', locator });
          case 'toBeAttached':
            return void steps.push({ action: negated ? 'assert_absent' : 'assert_present', locator });
          case 'toContainText':
          case 'toHaveText':
            if (arg === null) break;
            return void steps.push({
              action: 'assert_text',
              locator,
              operator: regex(args[0]) ? 'matches' : negated ? 'not_contains' : matcher === 'toHaveText' ? 'equals' : 'contains',
              value: arg,
            });
          case 'toHaveCount': {
            const n = Number(args[0]);
            if (!Number.isFinite(n)) break;
            return void steps.push({ action: 'assert_count', locator, operator: 'eq', value: String(n) });
          }
          case 'toHaveAttribute': {
            const name = str(args[0]);
            const value = str(args[1]) ?? regex(args[1]);
            if (!name) break;
            return void steps.push({ action: 'assert_attribute', locator, attribute: name, operator: value && regex(args[1]) ? 'matches' : 'equals', value: value ?? '' });
          }
          case 'toHaveValue': {
            const value = str(args[0]);
            if (value === null || !locator.css) break;
            return void steps.push({ action: 'assert_js', name: `Check that ${locator.css} has the value "${value}"`, value: `document.querySelector(${JSON.stringify(locator.css)})?.value === ${JSON.stringify(value)}` });
          }
        }
        return void skipped.push({ line, text, reason: `${negated ? 'not.' : ''}${matcher} is not supported` });
      }

      const chain = parseChain(src);
      if (!chain) return void skipped.push({ line, text, reason: 'Not a Playwright call' });
      const { calls } = chain;
      const last = calls[calls.length - 1];
      if (!last) return void skipped.push({ line, text, reason: 'Not a Playwright call' });
      const arg = str(last.args[0]);
      if (calls.length === 1) {
        if (last.name === 'goto' && arg) return void steps.push({ action: 'goto', value: arg });
        if (last.name === 'goBack') return void steps.push({ action: 'go_back' });
        if (last.name === 'goForward') return void steps.push({ action: 'go_forward' });
        if (last.name === 'reload') return void steps.push({ action: 'reload' });
        if (last.name === 'waitForURL' && (arg ?? regex(last.args[0]))) return void steps.push({ action: 'wait_for_url', value: (arg ?? regex(last.args[0]))! });
        if (last.name === 'waitForLoadState' && arg === 'networkidle') return void steps.push({ action: 'wait_for_network_idle' });
        if (last.name === 'waitForTimeout') return void steps.push({ action: 'wait', value: String(Number(last.args[0]) || 1000) });
        if (last.name === 'close') return;
      }
      if (calls.length === 2 && calls[0]!.name === 'keyboard') {
        if ((last.name === 'press' || last.name === 'type' || last.name === 'insertText') && arg !== null) return void steps.push({ action: last.name === 'press' ? 'press' : 'type', value: arg });
      }
      if (calls.length === 2 && calls[0]!.name === 'mouse' && last.name === 'wheel') {
        return void steps.push({ action: 'scroll', value: `${Number(last.args[0]) || 0},${Number(last.args[1]) || 0}` });
      }
      const finders = calls.slice(0, -1);
      if (!finders.length || !finders.every((c) => LOCATOR_CALLS.has(c.name))) return void skipped.push({ line, text, reason: `${last.name}() is not supported` });
      const locator = chainLocator(finders, warnings);
      if (!locator) return void skipped.push({ line, text, reason: 'Unsupported locator' });
      const opts = options(last.args[last.name === 'click' || last.name === 'dblclick' || last.name === 'hover' ? 0 : 1]);
      switch (last.name) {
        case 'click': {
          const modifiers = Array.isArray(opts.modifiers) ? (opts.modifiers.filter((x) => ['Alt', 'Control', 'Meta', 'Shift'].includes(x)) as KeyModifier[]) : [];
          return void steps.push({ action: opts.button === 'right' ? 'right_click' : opts.clickCount === 2 ? 'dblclick' : 'click', locator, ...(modifiers.length ? { modifiers } : {}) });
        }
        case 'dblclick':
          return void steps.push({ action: 'dblclick', locator });
        case 'hover':
          return void steps.push({ action: 'hover', locator });
        case 'check':
        case 'uncheck':
          return void steps.push({ action: last.name, locator });
        case 'fill':
          if (arg === null) break;
          return void steps.push({ action: 'fill', locator, value: arg });
        case 'type':
        case 'pressSequentially':
          if (arg === null) break;
          return void steps.push({ action: 'type', locator, value: arg, ...(typeof opts.delay === 'number' ? { delayMs: opts.delay } : {}) });
        case 'press':
          if (arg === null) break;
          return void steps.push({ action: 'press', locator, value: arg });
        case 'selectOption':
          if (arg === null) break;
          return void steps.push({ action: 'select', locator, value: arg });
        case 'scrollIntoViewIfNeeded':
          return void steps.push({ action: 'scroll', locator });
        case 'waitFor':
          return void steps.push({ action: opts.state === 'hidden' || opts.state === 'detached' ? 'assert_hidden' : 'wait_for', locator });
      }
      skipped.push({ line, text, reason: `${last.name}() is not supported` });
    } catch (err) {
      skipped.push({ line, text, reason: err instanceof Error ? err.message : String(err) });
    }
  });
  if (steps.length > MAX_STEPS) throw new Error(`The script has ${steps.length} steps; the limit is ${MAX_STEPS}`);
  return { config: { steps }, skipped, warnings: [...warnings] };
}

/** Picks the importer from the content: JSON goes to the Recorder importer, anything else to codegen. */
export function importRecording(content: string): ImportResult & { format: 'chrome_recorder' | 'playwright' } {
  const trimmed = content.trim();
  if (trimmed.startsWith('{')) return { ...importChromeRecording(trimmed), format: 'chrome_recorder' };
  return { ...importPlaywrightCode(trimmed), format: 'playwright' };
}
