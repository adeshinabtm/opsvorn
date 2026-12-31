// Session replay without a database or a browser: segment validation and the privacy floor, the
// counters and heatmap interactions extracted at ingestion, the player's timeline, the attribute
// sanitizer and the renderer rebuilding recordings in a small fake DOM (replay-dom.ts).
import { describe, expect, it } from 'vitest';
import { luhnValid, replaySignalCounts, type ReplayDocumentNode, type ReplayRecord, type ReplaySegmentData } from '../src/shared/replay';
import { renderReplaySnapshot, ReplayRenderer, replayAttributeAllowed, ReplayTimeline } from '../src/shared/replay-player';
import { segmentStats } from '../src/telemetry/replay/ingest';
import { parseReplaySegment } from '../src/telemetry/replay/wire';
import { asDocument, FakeDocument, FakeElement, FakeShadowRoot, markup } from './replay-dom';

type Json = Record<string, any>;

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const SESSION = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const VIEW = '0123456789abcdef';

const envelope = (records: unknown[], extra: Json = {}): Json => ({
  v: 1,
  session: SESSION,
  view: VIEW,
  page: 'pg01',
  seq: 0,
  url: 'https://shop.test/checkout',
  privacy: 'mask-user-input',
  records,
  ...extra,
});

const parse = (body: Json, opts: Parameters<typeof parseReplaySegment>[1] = {}) => {
  const res = parseReplaySegment(structuredClone(body), { now: NOW, ...opts });
  if (!res.ok) throw new Error(res.error);
  return res.segment;
};

const el = (id: number, n: string, a: Record<string, string> = {}, c: Json[] = [], extra: Json = {}) => ({ id, ty: 2, n, a, c, ...extra });
const text = (id: number, x: string) => ({ id, ty: 3, x });
const doc = (body: Json[], head: Json[] = []): ReplayDocumentNode =>
  ({ id: 1, ty: 0, c: [{ id: 2, ty: 1, n: 'html' }, el(3, 'html', {}, [el(4, 'head', {}, head), el(5, 'body', {}, body)])] }) as ReplayDocumentNode;

describe('replay signal counts', () => {
  it('does not add dead clicks twice when RUM and the recorder already include them', () => {
    expect(replaySignalCounts({ errorCount: 2, consoleErrorCount: 1, frustrationCount: 2, rageClickCount: 1, deadClickCount: 1 })).toEqual({ errors: 2, frustration: 2 });
    expect(replaySignalCounts({ errorCount: 0, consoleErrorCount: 3, frustrationCount: 0, rageClickCount: 1, deadClickCount: 2 })).toEqual({ errors: 3, frustration: 3 });
    expect(replaySignalCounts({ errorCount: 1, consoleErrorCount: 0, frustrationCount: 4, rageClickCount: 1, deadClickCount: 1 })).toEqual({ errors: 1, frustration: 4 });
    expect(replaySignalCounts({ errorCount: 0, consoleErrorCount: 0, frustrationCount: 0, rageClickCount: 0, deadClickCount: 0 })).toEqual({ errors: 0, frustration: 0 });
  });
});

describe('segment validation', () => {
  it('corrects clock skew, sorts records and drops malformed ones', () => {
    // The client clock is two minutes slow; the segment was sent 5 s after its first record.
    const t = NOW - 125_000;
    const seg = parse(
      envelope(
        [
          { k: 'click', t: t + 300, id: 7, x: 10, y: 20 },
          { k: 'meta', t, href: 'https://shop.test/checkout', w: 1280, h: 720 },
          { k: 'nope', t },
          { k: 'click', t, id: 'x', x: 1, y: 1 },
          { k: 'scroll', id: 1, x: 0, y: 10 },
          { k: 'move', t: t + 100, p: [[1, 2, 0], [3, 4]] },
          'garbage',
        ],
        { sent_at: NOW - 120_000 },
      ),
    );
    expect(seg.records.map((r) => [r.k, r.t])).toEqual([
      ['meta', NOW - 5000],
      ['click', NOW - 4700],
    ]);
    expect(seg.dropped).toBe(5);
    expect([seg.from, seg.to]).toEqual([NOW - 5000, NOW - 4700]);
    // Never in the future.
    expect(parse(envelope([{ k: 'vis', t: NOW + 999_999, v: true }])).records[0]!.t).toBe(NOW);
  });

  it('rejects invalid envelopes, empty segments and stale ones', () => {
    expect(parseReplaySegment({ ...envelope([]), session: 'short' }, { now: NOW })).toMatchObject({ ok: false, error: expect.stringContaining('session') });
    expect(parseReplaySegment({ ...envelope([]), v: 2 }, { now: NOW }).ok).toBe(false);
    expect(parseReplaySegment(envelope([{ k: 'vp', t: NOW }]), { now: NOW }).ok).toBe(false);
    expect(parseReplaySegment(envelope([{ k: 'vis', t: NOW - 7 * 3600_000, v: true }]), { now: NOW })).toMatchObject({ ok: false, status: 422 });
  });

  const form = () =>
    doc([
      el(10, 'input', { type: 'text', value: 'Ada Lovelace', onclick: 'steal()' }),
      el(11, 'input', { type: 'checkbox', checked: '' }),
      el(12, 'select', { value: 'gold' }, [el(13, 'option', { selected: '' }, [text(14, 'Gold')])]),
      el(15, 'div', { contenteditable: 'true' }, [text(16, 'my notes')]),
      el(17, 'p', { title: 'Order summary' }, [text(18, 'Card 4242 4242 4242 4242, ref 1234 5678 9012 3456')]),
      el(19, 'img', { src: 'https://shop.test/a.png', alt: 'Product' }),
      el(20, 'iframe', { srcdoc: '<script>x</script>' }, [], { hid: [10, 10] }),
    ]);
  const full = (node: ReplayDocumentNode) => ({ k: 'full', t: NOW - 1000, node, sx: 0, sy: 0 });
  const body = (seg: { records: ReplayRecord[] }) => (seg.records[0] as Json).node.c[1].c[1].c as Json[];

  it('keeps what a recorder already masked and scrubs card numbers everywhere', () => {
    expect(luhnValid('1234567890123456')).toBe(false);
    const seg = parse(envelope([full(form()), { k: 'log', t: NOW - 900, l: 'error', m: `paid with 4242424242424242 ${'x'.repeat(600)}` }], { privacy: 'allow' }));
    expect(seg.privacy).toBe('allow');
    const nodes = body(seg);
    expect(nodes[0].a).toEqual({ type: 'text', value: 'Ada Lovelace' });
    expect(nodes[4].c[0].x).toBe('Card **** **** **** ****, ref 1234 5678 9012 3456');
    expect(nodes[6].a).toEqual({});
    const log = seg.records[1] as Json;
    expect(log.m.startsWith('paid with **************** xxx')).toBe(true);
    expect(log.m).toHaveLength(500);
  });

  it("raises a weaker recording to the application's minimum level", () => {
    const records = [
      full(form()),
      { k: 'input', t: NOW - 800, id: 10, v: 'Ada' },
      { k: 'input', t: NOW - 790, id: 11, c: true },
      { k: 'mut', t: NOW - 700, at: [{ id: 10, a: { value: 'Ada L', checked: '' } }, { id: 11, a: { checked: '' } }], tx: [{ id: 18, x: 'Total 12 EUR' }] },
    ];
    const seg = parse(envelope(records, { privacy: 'allow' }), { minPrivacy: 'mask-user-input' });
    expect(seg.privacy).toBe('mask-user-input');
    const nodes = body(seg);
    expect(nodes[0].a.value).toBe('************');
    expect(nodes[1].a).toEqual({ type: 'checkbox' });
    expect(nodes[2].a).toEqual({});
    expect(nodes[2].c[0].a).toEqual({});
    expect(nodes[3].c[0].x).toBe('xx xxxxx');
    expect(nodes[4].c[0].x).toContain('Card ****');
    expect(seg.records.map((r) => r.k)).toEqual(['full', 'input', 'mut']);
    expect((seg.records[1] as Json).v).toBe('***');
    expect((seg.records[2] as Json).at).toEqual([{ id: 10, a: { value: '*****' } }]);
    expect((seg.records[2] as Json).tx).toEqual([{ id: 18, x: 'Total 12 EUR' }]);

    const masked = parse(envelope([...records, { k: 'log', t: NOW - 600, l: 'warn', m: 'Hello world' }], { privacy: 'allow' }), { minPrivacy: 'mask' });
    expect(masked.privacy).toBe('mask');
    const m = body(masked);
    expect(m[4].a.title).toBe('xxxxx xxxxxxx');
    expect(m[4].c[0].x).toBe('xxxx xxxx xxxx xxxx xxxxx xxx xxxx xxxx xxxx xxxx');
    expect(m[5].a).toEqual({ alt: 'xxxxxxx' });
    expect((masked.records[2] as Json).tx).toEqual([{ id: 18, x: 'xxxxx xx xxx' }]);
    expect((masked.records[3] as Json).m).toBe('xxxxx xxxxx');
  });

  it('does not trust a missing or unknown privacy level', () => {
    for (const privacy of [undefined, 'whatever']) {
      const seg = parse(envelope([full(form())], { privacy }), { minPrivacy: 'mask-user-input' });
      expect(seg.privacy).toBe('mask-user-input');
      expect(body(seg)[0].a.value).toBe('************');
    }
    // A recorder that masked input itself is not masked twice.
    const own = parse(envelope([full(form())], { privacy: 'mask-user-input' }), { minPrivacy: 'mask-user-input' });
    expect(body(own)[0].a.value).toBe('Ada Lovelace');
  });
});

describe('segment statistics', () => {
  it('counts clicks, rage and dead clicks, inputs and errors and measures scroll depth', () => {
    const t = NOW;
    const click = (dt: number, id = 9, extra: Json = {}) => ({ k: 'click', t: t + dt, id, x: 100, y: 50, px: 100, py: 650, tg: 'button#pay', ...extra });
    const stats = segmentStats({
      w: 400,
      h: 300,
      records: [
        { k: 'meta', t, href: 'https://shop.test/', w: 1280, h: 720, dh: 3000 },
        { k: 'full', t, node: doc([]), sx: 0, sy: 0 },
        click(100),
        click(400),
        click(700),
        click(800),
        click(900),
        click(1000),
        click(5000, 12, { tg: 'a.help' }),
        { k: 'dead', t: t + 5000, id: 12, x: 5, y: 6, tg: 'a.help' },
        { k: 'input', t: t + 6000, id: 4, v: '***' },
        { k: 'log', t: t + 6100, l: 'error', m: 'boom' },
        { k: 'log', t: t + 6200, l: 'warn', m: 'meh' },
        { k: 'scroll', t: t + 7000, id: 1, x: 0, y: 1500, dh: 3000 },
        { k: 'scroll', t: t + 7100, id: 33, x: 0, y: 9000 },
      ] as ReplayRecord[],
    });
    expect(stats).toMatchObject({ clicks: 7, rage: 2, dead: 1, inputs: 1, consoleErrors: 1, hasFull: true, w: 1280, h: 720 });
    const kinds = stats.interactions.map((i) => `${i.kind}@${i.ts - t}`);
    expect(kinds.filter((k) => k.startsWith('rage'))).toEqual(['rage@700', 'rage@1000']);
    expect(stats.interactions.find((i) => i.kind === 'click')).toMatchObject({ x: 100, y: 650, vw: 1280, vh: 720, target: 'button#pay' });
    // Element scrolls don't count: the window reached 1500 + 720 of 3000 pixels.
    expect(stats.interactions.find((i) => i.kind === 'scroll')).toMatchObject({ depth: 2220, docHeight: 3000 });
  });
});

// ---------------------------------------------------------------- player

const seg = (page: string, seq: number, records: Json[], viewId = 'view-1'): ReplaySegmentData => ({
  page,
  seq,
  viewId,
  url: null,
  from: records[0]?.t ?? 0,
  to: records[records.length - 1]?.t ?? 0,
  records: records as ReplayRecord[],
});

describe('timeline', () => {
  it('keeps the recorded order of each tab when segment clocks disagree', () => {
    const page = doc([el(10, 'p', {}, [text(11, 'start')])]);
    const tl = new ReplayTimeline([
      seg('A', 1, [{ k: 'mut', t: 1150, tx: [{ id: 11, x: 'second' }] }]),
      seg('A', 0, [
        { k: 'full', t: 1000, node: page, sx: 0, sy: 0 },
        { k: 'mut', t: 1200, tx: [{ id: 11, x: 'first' }] },
      ]),
      seg('A', 1, [{ k: 'mut', t: 1150, tx: [{ id: 11, x: 'duplicate' }] }]),
    ]);
    expect(tl.stream.map((e) => [e.t, e.r.k])).toEqual([
      [1000, 'full'],
      [1200, 'mut'],
      [1200, 'mut'],
    ]);
    const d = new FakeDocument();
    const r = new ReplayRenderer(asDocument(d));
    r.setTimeline(tl);
    r.seek(1200);
    expect(d.all('p')[0]!.textContent).toBe('second');
  });

  it('derives clicks, rage clicks, typing, logs, views, tabs and inactivity', () => {
    const page = doc([]);
    const click = (t: number, id = 9) => ({ k: 'click', t, id, x: 10, y: 10, tg: 'button.buy' });
    const tl = new ReplayTimeline([
      seg('A', 0, [
        { k: 'meta', t: 0, href: 'https://shop.test/', w: 1000, h: 800 },
        { k: 'full', t: 0, node: page, sx: 0, sy: 0 },
        { k: 'move', t: 900, p: [[10, 10, 100], [20, 30, 200]] },
        click(1100),
        click(1400),
        click(1700),
        click(1800),
        click(1900),
        click(2000),
        { k: 'dead', t: 2000, id: 9, x: 10, y: 10 },
        { k: 'input', t: 2100, id: 4, v: '*' },
        { k: 'input', t: 2600, id: 4, v: '**' },
        { k: 'input', t: 4500, id: 4, v: '***' },
        { k: 'input', t: 7000, id: 4, v: '****' },
        { k: 'log', t: 7100, l: 'error', m: 'TypeError: x is undefined' },
        { k: 'vis', t: 7200, v: false },
      ]),
      seg('B', 0, [
        { k: 'meta', t: 20_000, href: 'https://shop.test/help', w: 1000, h: 800 },
        { k: 'full', t: 20_000, node: page, sx: 0, sy: 0 },
      ], 'view-2'),
      seg('A', 1, [
        { k: 'vis', t: 30_000, v: true },
        { k: 'meta', t: 30_000, href: 'https://shop.test/cart', w: 1000, h: 800 },
        { k: 'full', t: 30_000, node: page, sx: 0, sy: 0 },
        { k: 'vp', t: 31_000, w: 600, h: 800 },
      ], 'view-3'),
    ]);
    const kinds = tl.events.map((e) => `${e.kind}@${e.t}`);
    expect(kinds.filter((k) => /^(?:rage|dead|view|tab|error|hidden|visible|resize)@/.test(k))).toEqual([
      'view@0',
      'rage@1700',
      'rage@2000',
      'dead@2000',
      'error@7100',
      'hidden@7200',
      'tab@20000',
      'visible@30000',
      'tab@30000',
      'resize@31000',
    ]);
    expect(kinds.filter((k) => k.startsWith('input'))).toEqual(['input@2100', 'input@7000']);
    expect(tl.logs).toEqual([{ t: 7100, level: 'error', message: 'TypeError: x is undefined', page: 'A', viewId: 'view-1' }]);
    expect(tl.views.map((v) => [v.page, v.viewId, v.url, v.from, v.to])).toEqual([
      ['A', 'view-1', 'https://shop.test/', 0, 20_000],
      ['B', 'view-2', 'https://shop.test/help', 20_000, 30_000],
      ['A', 'view-3', 'https://shop.test/cart', 30_000, 31_000],
    ]);
    expect([tl.start, tl.end, tl.duration]).toEqual([0, 31_000, 31_000]);
    expect(tl.gaps).toEqual([
      { from: 7000, to: 20_000 },
      { from: 20_000, to: 30_000 },
    ]);
    expect(tl.activeDuration()).toBe(8000);
    expect(tl.gapAt(25_000)).toEqual({ from: 20_000, to: 30_000 });
    expect(tl.gapAt(500)).toBeNull();

    expect(tl.pointerAt('A', 1050)).toEqual({ x: 15, y: 20 });
    expect(tl.pointerAt('A', 5000)).toEqual({ x: 10, y: 10 });
    expect(tl.pointerAt('A', 500)).toBeNull();
    expect(tl.pointerAt('B', 25_000)).toBeNull();
    expect(tl.trail('A', 1100, 150)).toEqual([
      { x: 10, y: 10, age: 100 },
      { x: 20, y: 30, age: 0 },
      { x: 10, y: 10, age: 0 },
    ]);
    expect(tl.eventsBetween(1100, 1700).map((e) => e.kind)).toEqual(['click', 'click', 'rage']);

    expect(tl.stream[tl.snapshotAt(25_000)]!.page).toBe('B');
    expect(tl.metaOf(tl.snapshotAt(30_500))!.href).toBe('https://shop.test/cart');
    expect(tl.snapshotAt(-1)).toBe(-1);
    expect(tl.firstSnapshot()).toBe(1);
  });
});

describe('attribute sanitizer', () => {
  it.each([
    ['a', 'href', 'javascript:alert(1)'],
    ['a', 'href', ' java\tscript:alert(1)'],
    ['a', 'href', 'VBScript:x'],
    ['a', 'target', '_blank'],
    ['div', 'onclick', 'x()'],
    ['svg', 'xmlns:xlink', 'http://www.w3.org/1999/xlink'],
    ['meta', 'http-equiv', 'refresh'],
    ['iframe', 'srcdoc', '<p>'],
    ['img', 'src', 'data:text/html,<script>alert(1)</script>'],
    ['img', 'src', 'blob:https://shop.test/1'],
    ['base', 'href', 'https://evil.test/'],
    ['video', 'src', 'https://shop.test/v.mp4'],
    ['set', 'attributename', 'xlink:href'],
    ['style', '_css', 'body{}'],
  ])('drops <%s %s="%s">', (tag, name, value) => {
    expect(replayAttributeAllowed(tag, name, value)).toBe(false);
  });

  it('keeps styling, images and readable stylesheets', () => {
    expect(replayAttributeAllowed('div', 'style', 'color:red')).toBe(true);
    expect(replayAttributeAllowed('img', 'src', 'https://shop.test/a.png')).toBe(true);
    expect(replayAttributeAllowed('img', 'src', 'data:image/png;base64,AAAA')).toBe(true);
    expect(replayAttributeAllowed('a', 'href', 'https://shop.test/help')).toBe(true);
    expect(replayAttributeAllowed('link', 'href', 'https://shop.test/app.css', 'preload stylesheet')).toBe(true);
    expect(replayAttributeAllowed('link', 'href', 'https://shop.test/app.css', 'preload')).toBe(false);
  });
});

describe('renderer', () => {
  const page = () =>
    doc(
      [
        el(9, 'h1', { id: 'title', onclick: 'x()' }, [text(10, 'Checkout')]),
        el(11, 'a', { href: 'javascript:alert(1)', target: '_blank' }, [text(12, 'Help')]),
        el(13, 'input', { id: 'name', type: 'text', value: '***' }),
        el(14, 'input', { id: 'agree', type: 'checkbox', checked: '' }),
        el(15, 'iframe', { id: 'ad', src: 'https://ads.test/' }, [], { hid: [300, 250] }),
        el(16, 'div', { id: 'secret', class: 'card', style: 'color:red' }, [], { hid: [200, 40] }),
        el(17, 'ul', { id: 'list' }, [el(18, 'li', {}, [text(19, 'one')]), el(20, 'li', {}, [text(21, 'three')])]),
        el(22, 'svg', { viewBox: '0 0 10 10' }, [el(23, 'use', { 'xlink:href': '#icon' }, [], { ns: 1 })], { ns: 1 }),
        el(24, 'x-card', {}, [], { sr: { id: 25, ty: 5, c: [el(26, 'p', {}, [text(27, 'in shadow')])], ss: [':host{display:block}'] } }),
        el(28, 'div', { id: 'scroller' }, [], { sc: [0, 120] }),
        el(29, 'script', {}, [text(30, 'alert(1)')]),
      ],
      [
        el(6, 'style', { _css: 'h1{color:red}' }),
        el(7, 'link', { rel: 'stylesheet', href: 'https://shop.test/app.css', _css: '.a{color:blue}' }),
        el(8, 'link', { rel: 'stylesheet', href: 'https://cdn.test/font.css', media: 'screen' }),
      ],
    );
  const records = (): Json[] => [
    { k: 'meta', t: 1000, href: 'https://shop.test/checkout', w: 1280, h: 720, dh: 2000 },
    { k: 'full', t: 1000, node: page(), sx: 0, sy: 40 },
    { k: 'mut', t: 1500, a: [{ p: 17, n: 20, s: el(40, 'li', { class: 'new' }, [text(41, 'two')]) }] },
    { k: 'mut', t: 1600, tx: [{ id: 10, x: 'Checkout (2)' }], at: [{ id: 9, a: { class: 'big', onclick: 'y()' } }, { id: 16, a: { style: 'color:blue', title: 't' } }] },
    { k: 'input', t: 1700, id: 13, v: '****' },
    { k: 'input', t: 1700, id: 14, c: false },
    { k: 'css', t: 1800, id: 6, add: ['li{margin:0}', 1] },
    { k: 'scroll', t: 1900, id: 1, x: 0, y: 300, dh: 2400 },
    { k: 'mut', t: 2000, r: [18], at: [{ id: 8, a: { _css: '@font-face{font-family:X}' } }] },
    { k: 'focus', t: 2100, id: 13 },
    { k: 'mut', t: 2200, a: [{ p: 999, n: null, s: text(42, 'orphan') }] },
  ];
  const setup = (list = records(), opts: { constructedSheets?: boolean } = {}) => {
    const d = new FakeDocument(opts);
    const r = new ReplayRenderer(asDocument(d));
    r.setTimeline(new ReplayTimeline([seg('A', 0, list)]));
    return { d, r, li: () => d.all('li').map((e) => e.textContent) };
  };

  it('rebuilds a snapshot as inert markup', () => {
    const { d, r } = setup();
    expect(r.seek(1000)).toBe(true);
    const head = d.head!;
    expect(markup(head)).toBe(
      '<head><base href="https://shop.test/checkout"></base><style>h1{color:red}</style><style>.a{color:blue}</style>' +
        '<link href="https://cdn.test/font.css" media="screen" rel="stylesheet"></link></head>',
    );
    const html = markup(d.body!);
    expect(html).toContain('<h1 id="title">Checkout</h1><a>Help</a>');
    expect(html).toContain('<span data-opsvorn-hidden id="ad" style="display:inline-block;vertical-align:bottom;width:300px !important;height:250px !important;');
    expect(html).toContain('<div class="card" data-opsvorn-hidden id="secret" style="color:red;width:200px !important;height:40px !important;');
    expect(html).toContain('<x-card>#shadow(<p>in shadow</p><style>:host{display:block}</style>)</x-card>');
    expect(html).toContain('<!-- script -->');
    expect(html).not.toContain('alert');
    expect(d.childNodes[0]!.nodeType).toBe(10);
    expect((d.byId('name') as FakeElement).value).toBe('***');
    expect((d.byId('agree') as FakeElement).checked).toBe(true);
    const [svg] = d.all('svg');
    expect(svg!.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(d.all('use')[0]!.attrNs.get('xlink:href')).toBe('http://www.w3.org/1999/xlink');
    expect((d.byId('scroller') as FakeElement).scrollTop).toBe(120);
    expect(d.defaultView.scrolls.at(-1)).toEqual([0, 40]);
    expect(r.state).toMatchObject({ page: 'A', href: 'https://shop.test/checkout', width: 1280, height: 720, docHeight: 2000, scrollY: 40 });

    // Recorded ids, through shadow roots and unrecorded nodes.
    expect(r.node(9)).toBe(d.byId('title'));
    const p = (d.all('x-card')[0]!.shadowRoot as FakeShadowRoot).childNodes[0]!;
    expect(r.idOf(p.childNodes[0] as unknown as Node)).toBe(27);
    expect(r.idOf(d.head!.childNodes[0] as unknown as Node)).toBe(4);
    expect(r.problems).toBe(0);
  });

  it('applies changes in order and rebuilds when seeking back', () => {
    const { d, r, li } = setup();
    r.seek(1000);
    const title = d.byId('title');
    expect(r.seek(1600)).toBe(false);
    expect(li()).toEqual(['one', 'two', 'three']);
    expect(markup(d.byId('title')!)).toBe('<h1 class="big" id="title">Checkout (2)</h1>');
    expect(d.byId('secret')!.getAttribute('style')).toMatch(/^color:blue;width:200px/);
    expect(d.byId('secret')!.getAttribute('title')).toBeNull();

    r.seek(1900);
    expect((d.byId('name') as FakeElement).value).toBe('****');
    expect((d.byId('agree') as FakeElement).checked).toBe(false);
    expect((r.node(6) as unknown as FakeElement).sheet!.rules).toEqual(['h1{color:red}', 'li{margin:0}']);
    expect(d.defaultView.scrolls.at(-1)).toEqual([0, 300]);
    expect(r.state).toMatchObject({ scrollY: 300, docHeight: 2400 });

    r.seek(2200);
    expect(li()).toEqual(['two', 'three']);
    // The stylesheet link loaded by URL is now inline, under the same id.
    expect(markup(d.head!)).toContain('<style media="screen">@font-face{font-family:X}</style>');
    expect(r.node(8)).toBe(d.head!.childNodes[3]);
    expect(r.focusedElement()).toBe(d.byId('name'));
    expect(r.problems).toBe(1);
    expect(d.byId('title')).toBe(title);

    expect(r.seek(1500)).toBe(true);
    expect(li()).toEqual(['one', 'two', 'three']);
    expect(d.byId('title')).not.toBe(title);
    expect(r.focusedElement()).toBeNull();
  });

  it('keeps the page when the timeline grows and rebuilds when it changes', () => {
    const all = records();
    const d = new FakeDocument();
    const r = new ReplayRenderer(asDocument(d));
    r.setTimeline(new ReplayTimeline([seg('A', 0, all.slice(0, 4))]));
    r.seek(1700);
    const title = d.byId('title');
    r.setTimeline(new ReplayTimeline([seg('A', 0, all.slice(0, 4)), seg('A', 1, all.slice(4, 6))]));
    expect(r.seek(1700)).toBe(false);
    expect(d.byId('title')).toBe(title);
    expect((d.byId('name') as FakeElement).value).toBe('****');

    // An earlier segment arrived late: the page is rebuilt.
    r.setTimeline(new ReplayTimeline([seg('A', 0, all.slice(0, 3)), seg('A', 1, [{ k: 'mut', t: 1550, tx: [{ id: 21, x: 'tres' }] }]), seg('A', 2, all.slice(3, 6))]));
    expect(r.seek(1700)).toBe(true);
    expect(d.all('li').map((e) => e.textContent)).toEqual(['one', 'two', 'tres']);
  });

  it('switches tabs and shows the first snapshot before it starts', () => {
    const other = doc([el(9, 'p', { id: 'help' }, [text(10, 'Help center')])]);
    const d = new FakeDocument({ constructedSheets: true });
    const r = new ReplayRenderer(asDocument(d));
    r.setTimeline(
      new ReplayTimeline([
        seg('A', 0, records().slice(0, 3)),
        seg('B', 0, [
          { k: 'meta', t: 3000, href: 'https://shop.test/help', w: 800, h: 600 },
          { k: 'full', t: 3000, node: other, sx: 0, sy: 0 },
          { k: 'vis', t: 3500, v: false },
        ]),
      ]),
    );
    r.seek(0);
    expect(r.state.page).toBe('A');
    expect(d.all('li')).toHaveLength(2);
    r.seek(3600);
    expect(r.state).toMatchObject({ page: 'B', href: 'https://shop.test/help', width: 800, visible: false });
    expect(d.body!.textContent).toBe('Help center');
    r.seek(2000);
    expect(r.state.page).toBe('A');
    // Constructed stylesheets are adopted rather than inlined.
    const shadow = d.all('x-card')[0]!.shadowRoot!;
    expect(shadow.adoptedStyleSheets.map((s) => s.rules)).toEqual([[':host{display:block}']]);
    expect(markup(d.all('x-card')[0]!)).toBe('<x-card>#shadow(<p>in shadow</p>)</x-card>');
  });

  it('survives malformed recordings', () => {
    const { d, r } = setup([
      { k: 'full', t: 10, node: doc([el(9, '1bad', {}), el(10, 'p', { 'bad name': 'x' }, [text(11, 'ok')]), { id: 12, ty: 9 }, null as unknown as Json]), sx: 0, sy: 0 },
      { k: 'mut', t: 20, a: [{ p: 11, n: null, s: text(13, 'into text') }], r: [404], at: [{ id: 404, a: { x: '1' } }] },
      { k: 'css', t: 30, id: 10, add: ['p{}', 0] },
      { k: 'input', t: 40, id: 404, v: 'x' },
    ]);
    r.seek(100);
    expect(d.body!.textContent).toBe('ok');
    expect(d.all('span')).toHaveLength(1);
    expect(r.problems).toBe(3);
  });

  it('renders heatmap backgrounds from one segment', () => {
    const d = new FakeDocument();
    const r = renderReplaySnapshot(asDocument(d), records() as ReplayRecord[], 1600, 'https://shop.test/checkout');
    expect(r.state.snapshot).toBeGreaterThanOrEqual(0);
    expect(d.all('li').map((e) => e.textContent)).toEqual(['one', 'two', 'three']);
    expect(d.all('base')[0]!.getAttribute('href')).toBe('https://shop.test/checkout');
    expect(d.defaultView.scrolls).toEqual([[0, 40]]);
  });
});
