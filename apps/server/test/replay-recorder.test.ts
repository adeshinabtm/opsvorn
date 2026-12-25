// The browser side of Session Replay without a browser: the recorder (opsvorn-replay.js) running in a
// VM against the fake DOM of replay-dom.ts, checked through what it sends, what the intake's
// parser keeps of it and what the player rebuilds from it, and the RUM SDK's replay hook.
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { ReplayRecord } from '../src/shared/replay';
import { renderReplaySnapshot } from '../src/shared/replay-player';
import { replayRecorderSource } from '../src/telemetry/replay/sdk';
import { parseReplaySegment, type ReplaySegment } from '../src/telemetry/replay/wire';
import { rumSdkSource } from '../src/telemetry/rum/sdk';
import { asDocument, FakeDocument, type FakeElement, type FakeNode, type FakeText, markup } from './replay-dom';

type Json = Record<string, any>;

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const SESSION = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const VIEW = '0123456789abcdef';
const EVENTS = 'https://opsvorn.test/rum/v1/events?token=pub_shop';

/** A checkout page with something for every privacy rule. */
function checkoutPage() {
  const d = new FakeDocument();
  const x = (tag: string, attrs: Record<string, string> = {}, ...kids: Array<FakeNode | string>) => {
    const e = d.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    for (const k of kids) e.appendChild(typeof k === 'string' ? d.createTextNode(k) : k);
    return e;
  };
  const field = (attrs: Record<string, string>, value: string) => Object.assign(x('input', attrs), { value });
  const sized = (e: FakeElement, width: number, height: number) => Object.assign(e, { rect: { left: 0, top: 0, width, height } });
  const email = field({ id: 'email', name: 'email', type: 'email' }, 'ada@example.com');
  const agree = Object.assign(x('input', { id: 'agree', type: 'checkbox' }), { checked: true });
  const list = x('ul', { id: 'list' }, x('li', {}, 'one'), x('li', {}, 'three'));
  const pay = x('button', { id: 'pay', class: 'btn primary' }, 'Pay');
  const html = x(
    'html',
    { lang: 'en' },
    x('head', {}, x('title', {}, 'Checkout'), x('style', {}, 'h1{color:red}'), x('script', {}, 'window.apiKey = "k-123"')),
    x(
      'body',
      {},
      x('h1', { id: 'title', onclick: 'track()' }, 'Checkout for Ada'),
      x('p', { id: 'note' }, 'Paid with 4242 4242 4242 4242 last time'),
      x(
        'form',
        { id: 'form', action: '/pay?token=abc123' },
        email,
        field({ id: 'password', type: 'password' }, 'hunter2'),
        field({ id: 'card', name: 'card', autocomplete: 'cc-number' }, '4242 4242 4242 4242'),
        agree,
        pay,
      ),
      x('a', { id: 'orders', href: '/orders?page=2&session=s3cr3t' }, 'Orders'),
      x('div', { id: 'profile', 'data-opsvorn-privacy': 'mask', title: 'Ada Lovelace' }, x('p', {}, 'Ada Lovelace'), sized(x('img', { src: '/ada.png', alt: 'Ada' }), 48, 48)),
      sized(x('section', { id: 'account', class: 'box', 'data-opsvorn-privacy': 'hide' }, x('p', {}, 'Balance: $1,024')), 320, 90),
      sized(x('iframe', { id: 'ad', src: 'https://ads.test/banner' }), 300, 250),
      list,
    ),
  );
  html.scrollHeight = 1600;
  d.appendChild(d.implementation.createDocumentType('html', '', ''));
  d.appendChild(html);
  return { d, email, agree, list, pay, title: d.byId('title')! };
}

/** The recorder in a VM with the fake document, a clock, timers that run on demand and a fake intake. */
function recorderWindow(d: FakeDocument, opts: { privacy?: string } = {}) {
  const posts: Array<{ url: string; keepalive: boolean; body: Json }> = [];
  const storage = new Map<string, string>();
  const timers: Array<() => void> = [];
  const clock = { now: NOW };
  const state: Json = { id: SESSION, view: VIEW, url: 'https://shop.test/checkout?step=2&token=abc', name: 'checkout', on: true };
  let reply: Json = { stored: true };
  class MutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  const win: Json = {
    document: d,
    MutationObserver,
    URL,
    crypto: webcrypto,
    Date: { now: () => clock.now },
    location: { href: state.url },
    innerWidth: 1280,
    innerHeight: 720,
    scrollX: 0,
    scrollY: 0,
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) },
    navigator: { sendBeacon: () => false },
    fetch: async (url: string, init: Json) => {
      posts.push({ url, keepalive: init.keepalive, body: JSON.parse(String(init.body)) });
      return { json: async () => reply };
    },
    setTimeout: (fn: () => void) => timers.push(fn),
    setInterval: () => 0,
    getComputedStyle: () => ({ cursor: 'auto' }),
    getSelection: () => null,
    addEventListener: () => undefined,
    console: { warn: () => undefined, error: () => undefined },
  };
  vm.createContext(win);
  vm.runInContext(replayRecorderSource(), win);
  const hook = { version: '1.0.0', url: EVENTS, opts: { defaultPrivacyLevel: opts.privacy }, state: () => state };
  return {
    win,
    hook,
    state,
    posts,
    storage,
    clock,
    internal: win.OpsvornReplay._internal as Json,
    attach: () => win.OpsvornReplay.attach(hook) as boolean,
    respond: (r: Json) => void (reply = r),
    /** Runs the timers set so far (dead click checks, batched scrolls). */
    runTimers: () => timers.splice(0).forEach((fn) => fn()),
    /** Lets the compression and fetch promises settle. */
    settle: () => new Promise((ok) => setImmediate(ok)),
  };
}

/** A segment as the intake's parser reads it. */
const intake = (body: Json, now = NOW): ReplaySegment => {
  const res = parseReplaySegment(structuredClone(body), { now });
  if (!res.ok) throw new Error(res.error);
  return res.segment;
};

/** The player's rebuild of a page from the records of some segments. */
const play = (segments: ReplaySegment[]) => {
  const records = segments.flatMap((s) => s.records) as ReplayRecord[];
  const out = new FakeDocument();
  const renderer = renderReplaySnapshot(asDocument(out), records, records[records.length - 1]!.t, segments[0]!.url);
  expect(renderer.problems).toBe(0);
  return out;
};

/** A serialized element by its id attribute. */
const find = (n: Json, id: string): Json | undefined => {
  if (n.a?.id === id) return n;
  for (const c of [...(n.c ?? []), ...(n.sr ? [n.sr] : [])]) {
    const f = find(c, id);
    if (f) return f;
  }
  return undefined;
};

describe('recorder', () => {
  it('records a page with form values, secrets and hidden content masked, as the intake and the player expect', async () => {
    const { d } = checkoutPage();
    const r = recorderWindow(d);
    expect(r.attach()).toBe(true);
    await r.settle();

    expect(r.posts).toHaveLength(1);
    const [post] = r.posts;
    expect(post!.url).toBe('https://opsvorn.test/rum/v1/replay?token=pub_shop');
    expect(post!.keepalive).toBe(true);
    expect(post!.body).toMatchObject({ v: 1, session: SESSION, view: VIEW, seq: 0, from: NOW, to: NOW, name: 'checkout', w: 1280, h: 720 });
    expect(post!.body).toMatchObject({ url: 'https://shop.test/checkout?step=2&token=[redacted]', privacy: 'mask-user-input', sdk: '1.0.0', sent_at: NOW });
    expect(post!.body.page).toMatch(/^[0-9a-f]{16}$/);
    const [meta, full] = post!.body.records as Json[];
    expect(meta).toEqual({ t: NOW, k: 'meta', href: 'https://shop.test/checkout?step=2&token=[redacted]', w: 1280, h: 720, dh: 1600 });
    expect(full).toMatchObject({ t: NOW, k: 'full', sx: 0, sy: 0 });

    const node = full!.node as Json;
    expect(find(node, 'title')!.a).toEqual({ id: 'title' });
    expect(find(node, 'form')!.a.action).toBe('https://shop.test/pay?token=[redacted]');
    expect(find(node, 'orders')!.a.href).toBe('https://shop.test/orders?page=2&session=[redacted]');
    expect(find(node, 'email')!.a).toEqual({ id: 'email', name: 'email', type: 'email', value: '*'.repeat(15) });
    expect(find(node, 'password')!.a.value).toBe('***');
    expect(find(node, 'card')!.a.value).toBe('***');
    expect(find(node, 'agree')!.a).toEqual({ id: 'agree', type: 'checkbox' });
    expect(find(node, 'profile')!.a.title).toBe('xxx xxxxxxxx');
    expect(find(node, 'account')).toEqual({ id: expect.any(Number), ty: 2, n: 'section', a: { id: 'account', class: 'box' }, c: [], hid: [320, 90] });
    expect(find(node, 'ad')).toMatchObject({ n: 'iframe', a: { id: 'ad' }, c: [], hid: [300, 250] });
    const sent = JSON.stringify(post!.body.records);
    for (const secret of ['hunter2', '4242', 'ada@example.com', 'Lovelace', 'Balance', 'apiKey', 'track()', 'ads.test', 'ada.png', 's3cr3t', 'token=abc']) {
      expect(sent, secret).not.toContain(secret);
    }

    const seg = intake(post!.body);
    expect(seg.dropped).toBe(0);
    expect(seg.records).toEqual(post!.body.records);
    const page = play([seg]);
    expect(markup(page.head!)).toBe('<head><base href="https://shop.test/checkout?step=2&token=[redacted]"></base><title>Checkout</title><style>h1{color:red}</style><!-- script --></head>');
    const body = markup(page.body!);
    expect(body).toContain('<h1 id="title">Checkout for Ada</h1><p id="note">Paid with **** **** **** **** last time</p>');
    expect(body).toContain('<p>xxx xxxxxxxx</p>');
    expect(body).toContain('<ul id="list"><li>one</li><li>three</li></ul>');
    expect((page.byId('email') as FakeElement).value).toBe('*'.repeat(15));
    expect((page.byId('agree') as FakeElement).checked).toBe(false);
    expect(page.byId('account')!.getAttribute('style')).toMatch(/width:320px !important;height:90px !important/);
  });

  it("applies the page's privacy level and the levels set on elements", async () => {
    const recorded = async (privacy: string) => {
      const { d } = checkoutPage();
      const r = recorderWindow(d, { privacy });
      r.attach();
      await r.settle();
      const { body } = r.posts[0]!;
      return { privacy: body.privacy, node: body.records[1].node as Json, page: play([intake(body)]) };
    };

    const allow = await recorded('allow');
    expect(allow.privacy).toBe('allow');
    expect(find(allow.node, 'email')!.a.value).toBe('ada@example.com');
    expect(find(allow.node, 'agree')!.a.checked).toBe('');
    // Secret fields, card numbers and elements with their own level are masked whatever the page's level.
    expect(find(allow.node, 'password')!.a.value).toBe('***');
    expect(find(allow.node, 'card')!.a.value).toBe('***');
    expect(markup(allow.page.body!)).toContain('Paid with **** **** **** **** last time');
    expect(markup(allow.page.byId('profile')!)).toContain('<p>xxx xxxxxxxx</p>');
    expect(find(allow.node, 'account')!.hid).toEqual([320, 90]);

    const mask = await recorded('mask');
    expect(mask.privacy).toBe('mask');
    expect(markup(mask.page.byId('title')!)).toBe('<h1 id="title">xxxxxxxx xxx xxx</h1>');
    expect(find(mask.node, 'email')!.a.value).toBe('*'.repeat(15));
    expect(find(mask.node, 'profile')!.c[1]).toMatchObject({ n: 'img', a: {}, c: [], hid: [48, 48] });

    // 'hide' is for elements only: a page can't hide itself.
    expect((await recorded('hide')).privacy).toBe('mask-user-input');
  });

  it('records DOM changes, input, clicks, dead clicks and console errors, which the player replays', async () => {
    const { d, email, agree, list, pay, title } = checkoutPage();
    const r = recorderWindow(d);
    r.attach();
    await r.settle();

    r.clock.now = NOW + 1000;
    const [one, three] = list.childNodes;
    const two = d.createElement('li');
    two.setAttribute('class', 'new');
    two.appendChild(d.createTextNode('two'));
    list.insertBefore(two, three!);
    list.removeChild(one!);
    (title.firstChild as FakeText).data = 'Checkout (2)';
    title.setAttribute('class', 'big');
    title.setAttribute('onmouseover', 'track()');
    const secret = Object.assign(d.createElement('input'), { value: 'hunter2' });
    secret.setAttribute('type', 'password');
    d.byId('form')!.appendChild(secret);
    r.internal.mutated([
      { type: 'childList', target: list, addedNodes: [two], removedNodes: [] },
      { type: 'childList', target: list, addedNodes: [], removedNodes: [one] },
      { type: 'characterData', target: title.firstChild },
      { type: 'attributes', target: title, attributeName: 'class' },
      { type: 'attributes', target: title, attributeName: 'onmouseover' },
      { type: 'childList', target: d.byId('form'), addedNodes: [secret], removedNodes: [] },
    ]);

    r.clock.now = NOW + 2000;
    email.value = 'grace@example.com';
    d.dispatch('input', { target: email });
    agree.checked = false;
    d.dispatch('change', { target: agree });

    r.clock.now = NOW + 3000;
    d.dispatch('click', { target: pay.firstChild, clientX: 120, clientY: 340, detail: 1 });
    r.clock.now = NOW + 3500;
    d.dispatch('click', { target: d.byId('account')!.firstChild, clientX: 60, clientY: 500, detail: 1 });
    r.clock.now = NOW + 4000;
    r.runTimers();
    r.win.console.error('Payment failed for ada@example.com with 4242 4242 4242 4242:', vm.runInContext('new Error("card declined")', r.win));
    r.internal.flush();
    await r.settle();

    expect(r.posts).toHaveLength(2);
    const body = r.posts[1]!.body;
    expect(body).toMatchObject({ seq: 1, from: NOW + 1000, to: NOW + 4000 });
    const ids = (n: Json): Json => Object.fromEntries([[n.a?.id ?? n.n, n.id], ...(n.c ?? []).flatMap((c: Json) => Object.entries(ids(c)))]);
    const known = ids(r.posts[0]!.body.records[1].node);
    const [mut, input, click, hidden, dead, log] = body.records as Json[];
    expect(mut).toMatchObject({ t: NOW + 1000, k: 'mut', r: [expect.any(Number)], tx: [{ x: 'Checkout (2)' }], at: [{ id: known.title, a: { class: 'big' } }] });
    expect(mut!.a).toEqual([
      { p: known.list, n: known.li, s: { id: expect.any(Number), ty: 2, n: 'li', a: { class: 'new' }, c: [{ id: expect.any(Number), ty: 3, x: 'two' }] } },
      { p: known.form, n: null, s: { id: expect.any(Number), ty: 2, n: 'input', a: { type: 'password', value: '***' }, c: [] } },
    ]);
    expect(input).toEqual({ t: NOW + 2000, k: 'input', id: known.email, v: '*'.repeat(17) });
    expect(click).toEqual({ t: NOW + 3000, k: 'click', id: known.pay, x: 120, y: 340, px: 120, py: 340, tg: 'button#pay.btn.primary' });
    // A click inside a hidden element counts for heatmaps, without telling what was clicked.
    expect(hidden).toEqual({ t: NOW + 3500, k: 'click', id: known.account, x: 60, y: 500, px: 60, py: 500, tg: 'section#account.box' });
    expect(dead).toEqual({ ...click, k: 'dead' });
    expect(log).toEqual({ t: NOW + 4000, k: 'log', l: 'error', m: 'Payment failed for [email] with **** **** **** ****: Error: card declined' });
    expect(body.records).toHaveLength(6);

    const page = play([intake(r.posts[0]!.body), intake(body, NOW + 4000)]);
    expect(page.all('li').map((li) => li.textContent)).toEqual(['two', 'three']);
    expect(markup(page.byId('title')!)).toBe('<h1 class="big" id="title">Checkout (2)</h1>');
    expect((page.byId('email') as FakeElement).value).toBe('*'.repeat(17));
  });

  it('stops for the rest of the session when the intake says so', async () => {
    const { d, pay } = checkoutPage();
    const r = recorderWindow(d);
    r.respond({ stored: false, stop: true });
    r.attach();
    await r.settle();
    expect(r.posts).toHaveLength(1);
    expect(r.storage.get('_opsvorn_replay_stop')).toBe(SESSION);
    expect(r.internal.info()).toMatchObject({ rec: false, stopped: true, buffered: 0 });

    d.dispatch('click', { target: pay, clientX: 1, clientY: 1, detail: 1 });
    r.internal.sync(true);
    r.internal.flush();
    await r.settle();
    expect(r.posts).toHaveLength(1);

    // The next page of the session doesn't record either; a new session does.
    const next = recorderWindow(checkoutPage().d);
    next.storage.set('_opsvorn_replay_stop', SESSION);
    next.attach();
    await next.settle();
    expect(next.posts).toHaveLength(0);
    next.state.id = 'f'.repeat(32);
    next.internal.sync();
    await next.settle();
    expect(next.posts.map((p) => p.body.session)).toEqual(['f'.repeat(32)]);
  });

  it('starts a new snapshot for every view and when replay is turned off and on', async () => {
    const { d } = checkoutPage();
    const r = recorderWindow(d);
    r.attach();
    await r.settle();
    r.state.view = 'fedcba9876543210';
    r.internal.sync();
    r.internal.sync();
    await r.settle();
    expect(r.posts.map((p) => [p.body.view, p.body.records.map((x: Json) => x.k).join()])).toEqual([
      [VIEW, 'meta,full'],
      ['fedcba9876543210', 'meta,full'],
    ]);

    r.state.on = false;
    r.internal.sync();
    expect(r.internal.info().rec).toBe(false);
    r.state.on = true;
    r.internal.sync();
    await r.settle();
    expect(r.posts).toHaveLength(3);
    expect(new Set(r.posts.map((p) => p.body.page)).size).toBe(1);
    expect(r.posts.map((p) => p.body.seq)).toEqual([0, 1, 2]);
  });
});

/** The RUM SDK in a VM, with a stand-in recorder that keeps the hook it is given. */
function rumWindow(opts: { synthetic?: boolean } = {}) {
  const hooks: Json[] = [];
  const storage = new Map<string, string>();
  const u = new URL('https://shop.test/checkout');
  const win: Json = {
    crypto: webcrypto,
    URL,
    Headers,
    Request,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    setInterval: () => 0,
    fetch: async () => ({ type: 'cors', status: 202, headers: new Headers() }),
    document: { visibilityState: 'visible', referrer: '', currentScript: { src: 'https://opsvorn.test/rum/v1/sdk.js' }, addEventListener: () => undefined },
    location: { href: u.href, origin: u.origin, protocol: u.protocol, host: u.host, hostname: u.hostname, pathname: u.pathname, search: '', hash: '' },
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0 Safari/537.36', onLine: true },
    performance: { timeOrigin: Date.now(), now: () => 0, getEntriesByType: () => [] },
    history: { pushState: () => undefined, replaceState: () => undefined },
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, String(v)) },
    addEventListener: () => undefined,
    OpsvornReplay: { attach: (h: Json) => hooks.push(h) > 0 },
    ...(opts.synthetic ? { __OPSVORN_SYNTHETICS__: true } : {}),
  };
  vm.createContext(win);
  vm.runInContext(rumSdkSource(), win);
  const rum = win.OpsvornRum as Json;
  return { rum, hook: () => hooks[hooks.length - 1]!, on: () => hooks[hooks.length - 1]!.state().on as boolean };
}

describe('RUM SDK replay hook', () => {
  it('hands the recorder the endpoint, options and current view', () => {
    const b = rumWindow();
    b.rum.init({ token: 'pub_shop', sessionReplaySampleRate: 100, defaultPrivacyLevel: 'mask' });
    expect(b.hook()).toMatchObject({ url: EVENTS, opts: { defaultPrivacyLevel: 'mask' } });
    expect(b.hook().state()).toMatchObject({ id: b.rum.getSessionId(), view: expect.stringMatching(/^[0-9a-f]{32}$/), url: 'https://shop.test/checkout', on: true });
  });

  it('samples sessions for replay, and records synthetic checks whenever replay is on', () => {
    for (const rate of [0, 0.01, 30, 100]) {
      const b = rumWindow();
      b.rum.init({ token: 'pub_shop', sessionReplaySampleRate: rate });
      expect(b.on(), `rate ${rate}`).toBe(b.rum._internal.sampled(`r${b.rum.getSessionId()}`, rate));
      const synthetic = rumWindow({ synthetic: true });
      synthetic.rum.init({ token: 'pub_shop', sessionReplaySampleRate: rate });
      expect(synthetic.on(), `synthetic, rate ${rate}`).toBe(rate > 0);
    }
  });

  it('starts and stops recording on demand', () => {
    const b = rumWindow();
    b.rum.init({ token: 'pub_shop', sessionReplaySampleRate: 100, startSessionReplayRecordingManually: true });
    expect(b.on()).toBe(false);
    b.rum.startSessionReplayRecording();
    expect(b.on()).toBe(true);
    b.rum.stopSessionReplayRecording();
    expect(b.on()).toBe(false);

    // force records a session that replay sampling left out (not one RUM sampling left out).
    const forced = rumWindow();
    forced.rum.init({ token: 'pub_shop', sessionReplaySampleRate: 0 });
    forced.rum.startSessionReplayRecording({ force: true });
    expect(forced.on()).toBe(true);
    const unsampled = rumWindow();
    unsampled.rum.init({ token: 'pub_shop', sessionSampleRate: 0, sessionReplaySampleRate: 100 });
    unsampled.rum.startSessionReplayRecording({ force: true });
    expect(unsampled.on()).toBe(false);
  });
});
