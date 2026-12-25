// RPA bot worker: a Playwright browser driver controlled over IPC by the bot interpreter
// (rpa/interpreter.ts through rpa/driver.ts). Plain JS so it forks without a loader; one worker per run,
// killed by the parent when the run ends, is cancelled or times out (Chromium dies with it).
// User JavaScript only ever runs inside the page (the `evaluate` op), never in this process.
import { chromium } from 'playwright-core';

let browser = null;
let context = null;
const pages = [];
let page = null;
let frame = null;
let dialogPolicy = { action: 'dismiss', promptText: '' };
const dialogs = [];
let maxDownloadBytes = 5 * 1024 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanError(err) {
  const raw = String(err?.message ?? err ?? 'Unknown error')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('Call log') && !l.trim().startsWith('- '));
  return (raw[0] ?? 'Unknown error').replace(/^(locator|page|frame|elementHandle)\.\w+: /, '').slice(0, 500);
}

function track(p) {
  if (pages.includes(p)) return;
  pages.push(p);
  p.on('close', () => {
    const i = pages.indexOf(p);
    if (i >= 0) pages.splice(i, 1);
    if (page === p) {
      page = pages.at(-1) ?? null;
      frame = null;
    }
  });
  p.on('dialog', async (d) => {
    dialogs.push({ type: d.type(), message: d.message().slice(0, 500), action: dialogPolicy.action, at: Date.now() });
    if (dialogs.length > 50) dialogs.shift();
    try {
      if (dialogPolicy.action === 'accept') await d.accept(d.type() === 'prompt' ? dialogPolicy.promptText : undefined);
      else await d.dismiss();
    } catch {
      /* the page went away */
    }
  });
}

function root() {
  if (!page) throw new Error('No page is open');
  return frame ?? page;
}

function locatorFor(base, s) {
  const exact = s.exact === true;
  switch (s.by) {
    case 'role':
      return base.getByRole(s.role, s.value ? { name: s.value, exact } : {});
    case 'label':
      return base.getByLabel(s.value, { exact });
    case 'text':
      return base.getByText(s.value, { exact });
    case 'placeholder':
      return base.getByPlaceholder(s.value, { exact });
    case 'testid':
      return base.getByTestId(s.value);
    case 'css':
      return base.locator(s.value);
    case 'xpath':
      return base.locator(`xpath=${s.value}`);
    default:
      throw new Error(`Unknown selector kind ${s.by}`);
  }
}

function describeTarget(target) {
  if (target.description) return `"${target.description}"`;
  return target.selectors.map((s) => (s.by === 'role' ? `${s.role} "${s.value ?? ''}"` : `${s.by} "${s.value}"`)).join(' / ');
}

/**
 * Finds a target: tries its selectors in order and takes the first that matches, polling until the
 * timeout. `state` visible needs a visible match, attached any match, none does not wait at all.
 */
async function resolve(target, timeout, state = 'visible') {
  const deadline = Date.now() + timeout;
  let lastError = null;
  for (;;) {
    for (let i = 0; i < target.selectors.length; i++) {
      const s = target.selectors[i];
      try {
        const loc = locatorFor(root(), s);
        const n = await loc.count();
        if (n === 0) continue;
        let picked;
        if (target.nth !== undefined && target.nth !== null) {
          if (n <= target.nth) continue;
          picked = target.nth < 0 ? loc.last() : loc.nth(target.nth);
          if (state === 'visible' && !(await picked.isVisible())) continue;
        } else if (state === 'visible') {
          const visible = loc.filter({ visible: true });
          if ((await visible.count()) === 0) continue;
          picked = visible.first();
        } else picked = loc.first();
        return { loc: picked, all: loc, index: i, by: s.by, count: n };
      } catch (err) {
        lastError = err;
      }
    }
    if (state === 'none' || Date.now() >= deadline) {
      if (state === 'none') return null;
      const why = lastError ? ` (${cleanError(lastError)})` : '';
      throw new Error(`Could not find ${describeTarget(target)} within ${timeout} ms: none of its ${target.selectors.length} selector${target.selectors.length === 1 ? '' : 's'} matched${why}`);
    }
    await sleep(Math.min(200, Math.max(0, deadline - Date.now())));
  }
}

const matched = (r) => ({ strategy: r.index, by: r.by, count: r.count });
const remaining = (deadline) => Math.max(500, deadline - Date.now());

async function pageInfo() {
  if (!page) return { url: null, title: null, tabs: 0 };
  return { url: page.url(), title: await page.title().catch(() => ''), tabs: pages.length, tab: pages.indexOf(page) };
}

async function screenshot({ fullPage = false, target = null, maxBytes = 300 * 1024, timeout = 10_000 }) {
  if (!page) return null;
  const opts = { type: 'jpeg', quality: 60, fullPage: !!fullPage, timeout, animations: 'disabled', caret: 'hide' };
  let buf;
  if (target) {
    const r = await resolve(target, timeout, 'visible');
    buf = await r.loc.screenshot(opts);
  } else buf = await page.screenshot(opts);
  if (buf.length > maxBytes) buf = await page.screenshot({ ...opts, quality: 35, fullPage: false });
  if (buf.length > maxBytes) buf = await page.screenshot({ ...opts, quality: 20, fullPage: false, scale: 'css' });
  if (buf.length > maxBytes) return null;
  return buf.toString('base64');
}

const MIME = { pdf: 'application/pdf', csv: 'text/csv', json: 'application/json', txt: 'text/plain', xml: 'application/xml', zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', html: 'text/html', pem: 'application/x-pem-file', crt: 'application/x-x509-ca-cert' };
const mimeOf = (name) => MIME[String(name).split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

// In-page helpers (serialized into the page by Playwright; they must be self-contained).
function tableInPage(el, rowSelector) {
  const text = (n) => (n ? (n.innerText ?? n.textContent ?? '').replace(/\s+/g, ' ').trim() : '');
  let headers = [];
  let rows = [];
  if (el.tagName === 'TABLE') {
    const all = [...el.rows];
    let head = el.tHead?.rows?.[0] ?? null;
    if (!head && all[0] && [...all[0].cells].every((c) => c.tagName === 'TH')) head = all[0];
    headers = head ? [...head.cells].map(text) : [];
    rows = all.filter((r) => r !== head && r.parentElement?.tagName !== 'THEAD' && r.parentElement?.tagName !== 'TFOOT').map((r) => [...r.cells].map(text));
  } else {
    const rowEls = [...el.querySelectorAll(rowSelector || '[role=row]')];
    const cells = (r) => [...r.querySelectorAll('[role=cell],[role=gridcell],[role=columnheader],[role=rowheader],td,th')].map(text);
    const headerRow = rowEls.find((r) => r.querySelector('[role=columnheader],th'));
    headers = headerRow ? cells(headerRow) : [];
    rows = rowEls.filter((r) => r !== headerRow).map((r) => {
      const c = cells(r);
      return c.length ? c : [...r.children].map(text);
    });
  }
  const width = Math.max(headers.length, ...rows.map((r) => r.length), 0);
  const seen = new Map();
  const keys = Array.from({ length: width }, (_, i) => {
    let k = headers[i] || `column${i + 1}`;
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    if (n) k = `${k}_${n + 1}`;
    return k;
  });
  return rows.filter((r) => r.some((c) => c !== '')).map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

function snapshotInPage(limit) {
  const out = [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const clean = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
  const implicitRole = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') ?? '').toLowerCase();
    if (el.getAttribute('role')) return el.getAttribute('role');
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button' || (tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(type))) return 'button';
    if (tag === 'input' && type === 'checkbox') return 'checkbox';
    if (tag === 'input' && type === 'radio') return 'radio';
    if (tag === 'input' && ['', 'text', 'email', 'password', 'search', 'tel', 'url', 'number'].includes(type)) return type === 'search' ? 'searchbox' : type === 'number' ? 'spinbutton' : 'textbox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img' && el.getAttribute('alt')) return 'img';
    if (tag === 'table') return 'table';
    if (tag === 'tr') return 'row';
    if (tag === 'td') return 'cell';
    if (tag === 'th') return 'columnheader';
    return null;
  };
  const labelOf = (el) => {
    if (el.id) {
      const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (l) return clean(l.innerText);
    }
    const parent = el.closest('label');
    if (parent) return clean(parent.innerText);
    return null;
  };
  const nameOf = (el, role) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText ?? '').join(' ');
      if (clean(t)) return clean(t);
    }
    const tag = el.tagName.toLowerCase();
    if (['input', 'select', 'textarea'].includes(tag)) {
      if (['submit', 'button', 'reset'].includes((el.getAttribute('type') ?? '').toLowerCase())) return clean(el.value);
      return labelOf(el) ?? clean(el.getAttribute('title') ?? '') ?? null;
    }
    if (tag === 'img') return clean(el.getAttribute('alt'));
    if (role && ['button', 'link', 'heading', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'cell', 'columnheader'].includes(role)) return clean(el.innerText).slice(0, 80) || clean(el.getAttribute('title') ?? '');
    return null;
  };
  const cssPath = (el) => {
    const unique = (sel) => {
      try {
        return document.querySelectorAll(sel).length === 1;
      } catch {
        return false;
      }
    };
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && unique(`#${el.id}`)) return `#${el.id}`;
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 5) {
      let part = cur.tagName.toLowerCase();
      const name = cur.getAttribute('name');
      if (name && /^[\w-]+$/.test(name)) part += `[name="${name}"]`;
      else {
        const cls = [...cur.classList].filter((c) => /^[A-Za-z][\w-]*$/.test(c) && c.length < 30).slice(0, 2);
        if (cls.length) part += `.${cls.join('.')}`;
      }
      const parent = cur.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      const sel = parts.join(' > ');
      if (unique(sel)) return sel;
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id) && unique(`#${cur.id}`)) {
        parts[0] = `#${cur.id}`;
        return parts.join(' > ');
      }
      cur = parent;
    }
    return parts.join(' > ');
  };
  const candidates = document.querySelectorAll('a, button, input, select, textarea, label, h1, h2, h3, h4, [role], [data-testid], [data-test-id], [onclick], td, th, li, span, p, img, iframe');
  for (const el of candidates) {
    if (out.length >= limit) break;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.right < 0 || r.top > vh * 3 || r.left > vw) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    const tag = el.tagName.toLowerCase();
    const role = implicitRole(el);
    const textContent = clean(el.innerText ?? '');
    if (['span', 'p', 'li', 'td', 'th', 'label'].includes(tag) && (!textContent || textContent.length > 120 || el.children.length > 3)) continue;
    const name = nameOf(el, role);
    const label = ['input', 'select', 'textarea'].includes(tag) ? labelOf(el) : null;
    const placeholder = el.getAttribute('placeholder');
    const testId = el.getAttribute('data-testid') ?? el.getAttribute('data-test-id');
    const css = cssPath(el);
    const selectors = [];
    if (testId) selectors.push({ by: 'testid', value: testId });
    if (role && name) selectors.push({ by: 'role', role, value: name });
    if (label) selectors.push({ by: 'label', value: label });
    if (placeholder) selectors.push({ by: 'placeholder', value: placeholder });
    if (!['input', 'select', 'textarea', 'img', 'iframe'].includes(tag) && textContent && textContent.length <= 60 && !(role && name === textContent)) selectors.push({ by: 'text', value: textContent });
    selectors.push({ by: 'css', value: css });
    out.push({
      box: { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY), width: Math.round(r.width), height: Math.round(r.height) },
      tag,
      role,
      name: name || null,
      text: textContent ? textContent.slice(0, 120) : null,
      label,
      placeholder,
      testId,
      css,
      selectors,
    });
  }
  return { elements: out, width: document.documentElement.scrollWidth, height: Math.min(document.documentElement.scrollHeight, vh * 3) };
}

async function fingerprint() {
  if (!page) return '';
  try {
    return await root().evaluate(() => {
      const t = document.body ? document.body.innerText : '';
      let h = 0;
      for (let i = 0; i < Math.min(t.length, 20000); i++) h = (h * 31 + t.charCodeAt(i)) | 0;
      return `${location.href}|${t.length}|${h}`;
    });
  } catch {
    return `navigating:${Date.now()}`;
  }
}

const OPS = {
  async launch({ executablePath, viewport, maxDownload, proxy, args = [] }) {
    if (browser) return pageInfo();
    if (maxDownload) maxDownloadBytes = maxDownload;
    browser = await chromium.launch({ headless: true, executablePath: executablePath || undefined, proxy, args: ['--no-sandbox', '--disable-dev-shm-usage', ...args], timeout: 30_000 });
    context = await browser.newContext({ viewport: viewport ?? { width: 1280, height: 800 }, acceptDownloads: true, userAgent: 'Mozilla/5.0 (Opsvorn RPA) Chrome Headless' });
    context.on('page', track);
    page = await context.newPage();
    track(page);
    return pageInfo();
  },
  async goto({ url, waitUntil = 'load', timeout }) {
    if (!page) {
      page = await context.newPage();
      track(page);
    }
    frame = null;
    const res = await page.goto(url, { waitUntil, timeout });
    return { ...(await pageInfo()), status: res?.status() ?? null };
  },
  async action({ target, action, args = {}, timeout }) {
    const deadline = Date.now() + timeout;
    const needs = action === 'check' || action === 'uncheck' || action === 'upload' ? 'attached' : 'visible';
    const r = await resolve(target, timeout, needs);
    const t = remaining(deadline);
    switch (action) {
      case 'click':
        await r.loc.click({ timeout: t, button: args.button ?? 'left' });
        break;
      case 'dblclick':
        await r.loc.dblclick({ timeout: t });
        break;
      case 'fill':
        await r.loc.fill(String(args.value ?? ''), { timeout: t });
        break;
      case 'type':
        await r.loc.click({ timeout: t });
        await r.loc.pressSequentially(String(args.text ?? ''), { delay: Math.max(0, Math.min(1000, Number(args.delayMs ?? 50))), timeout: t });
        break;
      case 'select': {
        const value = String(args.value ?? '');
        try {
          await r.loc.selectOption({ value }, { timeout: Math.min(t, 2000) });
        } catch {
          await r.loc.selectOption({ label: value }, { timeout: t });
        }
        break;
      }
      case 'check':
        await r.loc.check({ timeout: t, force: !(await r.loc.isVisible()) });
        break;
      case 'uncheck':
        await r.loc.uncheck({ timeout: t, force: !(await r.loc.isVisible()) });
        break;
      case 'hover':
        await r.loc.hover({ timeout: t });
        break;
      case 'press':
        await r.loc.press(String(args.key), { timeout: t });
        break;
      case 'scrollIntoView':
        await r.loc.scrollIntoViewIfNeeded({ timeout: t });
        break;
      case 'upload':
        await r.loc.setInputFiles({ name: args.name, mimeType: args.mime || mimeOf(args.name), buffer: Buffer.from(args.data) }, { timeout: t });
        break;
      case 'download': {
        const [download] = await Promise.all([page.waitForEvent('download', { timeout: t }), r.loc.click({ timeout: t })]);
        const stream = await download.createReadStream();
        const chunks = [];
        let size = 0;
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > maxDownloadBytes) {
            stream.destroy();
            await download.delete().catch(() => {});
            throw new Error(`The download is larger than the ${Math.round(maxDownloadBytes / 1024 / 1024)} MB limit for a run`);
          }
          chunks.push(chunk);
        }
        const name = args.saveAs || download.suggestedFilename() || 'download';
        await download.delete().catch(() => {});
        return { ...matched(r), file: { name, mime: mimeOf(name), data: Buffer.concat(chunks) } };
      }
      case 'screenshot':
        return { ...matched(r), image: await screenshot({ target, fullPage: false }) };
      default:
        throw new Error(`Unknown action ${action}`);
    }
    return matched(r);
  },
  async press({ key }) {
    await page.keyboard.press(String(key));
    return {};
  },
  async scroll({ mode, y = 600 }) {
    await root().evaluate(
      ([m, dy]) => {
        if (m === 'top') window.scrollTo(0, 0);
        else if (m === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
        else window.scrollBy(0, dy);
      },
      [mode, Number(y)],
    );
    return {};
  },
  async extract({ target, what = 'text', attribute, all = false, timeout }) {
    if (what === 'exists' || what === 'count') {
      const r = await resolve(target, Math.min(timeout, 1000), 'none').catch(() => null);
      if (what === 'exists') return { value: !!r, ...(r ? matched(r) : {}) };
      return { value: r ? r.count : 0, ...(r ? matched(r) : {}) };
    }
    const r = await resolve(target, timeout, 'attached');
    const read = async (loc) => {
      switch (what) {
        case 'value':
          return loc.inputValue({ timeout: 2000 });
        case 'attribute':
          return loc.getAttribute(String(attribute ?? ''), { timeout: 2000 });
        case 'html':
          return loc.innerHTML({ timeout: 2000 });
        default:
          return (await loc.innerText({ timeout: 2000 })).trim();
      }
    };
    if (all) {
      const n = Math.min(r.count, 5000);
      const values = [];
      for (let i = 0; i < n; i++) values.push(await read(r.all.nth(i)));
      return { value: values, ...matched(r) };
    }
    return { value: await read(r.loc), ...matched(r) };
  },
  async extractTable({ target, rowSelector, timeout }) {
    const r = await resolve(target, timeout, 'attached');
    const rows = await r.loc.evaluate(tableInPage, rowSelector ?? '');
    return { value: rows, ...matched(r) };
  },
  async waitFor({ mode, target, text, url, timeout }) {
    switch (mode) {
      case 'element':
        return matched(await resolve(target, timeout, 'visible'));
      case 'hidden': {
        const deadline = Date.now() + timeout;
        for (;;) {
          const r = await resolve(target, 0, 'none').catch(() => null);
          if (!r || !(await r.loc.isVisible().catch(() => false))) return {};
          if (Date.now() >= deadline) throw new Error(`${describeTarget(target)} was still visible after ${timeout} ms`);
          await sleep(200);
        }
      }
      case 'text':
        await root().getByText(String(text)).first().waitFor({ state: 'visible', timeout });
        return {};
      case 'url': {
        const want = String(url);
        await page.waitForURL((u) => u.toString().includes(want), { timeout });
        return { url: page.url() };
      }
      case 'networkidle':
        await page.waitForLoadState('networkidle', { timeout });
        return {};
      default:
        throw new Error(`Unknown wait mode ${mode}`);
    }
  },
  async switchTab({ which = 'latest', value, timeout }) {
    const deadline = Date.now() + timeout;
    if (which === 'close') {
      if (!page) throw new Error('No tab is open');
      const closing = page;
      await closing.close();
      page = pages.at(-1) ?? null;
      frame = null;
      return pageInfo();
    }
    for (;;) {
      let found = null;
      if (which === 'latest') found = pages.length > 1 || page !== pages.at(-1) ? pages.at(-1) : null;
      else if (which === 'index') found = pages[Number(value)] ?? null;
      else if (which === 'url') found = pages.find((p) => p.url().includes(String(value))) ?? null;
      else if (which === 'title') {
        for (const p of pages) if ((await p.title().catch(() => '')).includes(String(value))) found = p;
      }
      if (found) {
        page = found;
        frame = null;
        await page.bringToFront().catch(() => {});
        await page.waitForLoadState('domcontentloaded', { timeout: remaining(deadline) }).catch(() => {});
        return pageInfo();
      }
      if (Date.now() >= deadline) throw new Error(`No tab matched (${which}${value !== undefined ? ` ${value}` : ''}) within ${timeout} ms`);
      await sleep(200);
    }
  },
  async switchFrame({ which = 'selector', target, value, timeout }) {
    if (which === 'main') {
      frame = null;
      return { frame: null };
    }
    const deadline = Date.now() + timeout;
    for (;;) {
      let found = null;
      if (which === 'selector') {
        const r = await resolve(target, remaining(deadline), 'attached');
        found = await (await r.loc.elementHandle({ timeout: remaining(deadline) }))?.contentFrame();
      } else if (which === 'name') found = page.frame({ name: String(value) });
      else if (which === 'url') found = page.frames().find((f) => f.url().includes(String(value))) ?? null;
      if (found) {
        frame = found;
        await frame.waitForLoadState('domcontentloaded', { timeout: remaining(deadline) }).catch(() => {});
        return { frame: frame.name() || frame.url() };
      }
      if (Date.now() >= deadline) throw new Error(`No frame matched (${which}) within ${timeout} ms`);
      await sleep(200);
    }
  },
  async dialog({ action = 'accept', promptText = '' }) {
    dialogPolicy = { action, promptText: String(promptText ?? '') };
    return { dialogs: dialogs.slice(-5) };
  },
  async screenshot({ fullPage, target, timeout }) {
    return { image: await screenshot({ fullPage, target, timeout }) };
  },
  async viewport({ width, height }) {
    await page.setViewportSize({ width: Math.max(200, Math.min(3840, Number(width))), height: Math.max(200, Math.min(2400, Number(height))) });
    return {};
  },
  async evaluate({ code, vars, timeout }) {
    const expression = `(async (vars) => {\n${code}\n})(${JSON.stringify(vars ?? {})})`;
    const value = await Promise.race([root().evaluate(expression), sleep(timeout).then(() => Promise.reject(new Error(`The script did not finish within ${timeout} ms`)))]);
    return { value: value === undefined ? null : value };
  },
  async isEnabled({ target, timeout }) {
    const r = await resolve(target, timeout, 'none');
    if (!r) return { found: false, enabled: false };
    const enabled = await r.loc.evaluate((el) => !(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled'))).catch(() => false);
    const visible = await r.loc.isVisible().catch(() => false);
    return { found: true, enabled: enabled && visible, ...matched(r) };
  },
  async fingerprint() {
    return { value: await fingerprint() };
  },
  async loadState({ timeout }) {
    await page.waitForLoadState('domcontentloaded', { timeout }).catch(() => {});
    return {};
  },
  async info() {
    return pageInfo();
  },
  async snapshot({ limit = 400 }) {
    const info = await pageInfo();
    const snap = await page.evaluate(snapshotInPage, limit);
    const image = await screenshot({ fullPage: true, maxBytes: 1_500_000 });
    return { ...info, ...snap, image };
  },
  async verify({ selectors }) {
    const counts = [];
    for (const s of selectors) {
      try {
        counts.push(await locatorFor(root(), s).count());
      } catch {
        counts.push(-1);
      }
    }
    return { counts };
  },
  async close() {
    await shutdown(0);
    return {};
  },
};

async function shutdown(code) {
  try {
    await browser?.close();
  } catch {
    /* already gone */
  }
  browser = null;
  process.exit(code);
}

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object' || msg.id === undefined) return;
  const op = OPS[msg.op];
  try {
    if (!op) throw new Error(`Unknown operation ${msg.op}`);
    if (msg.op !== 'launch' && msg.op !== 'close' && !browser) throw new Error('The browser is not running');
    const value = await op(msg.args ?? {});
    process.send?.({ id: msg.id, ok: true, value });
  } catch (err) {
    process.send?.({ id: msg.id, ok: false, error: cleanError(err) });
  }
});
process.on('disconnect', () => void shutdown(0));
