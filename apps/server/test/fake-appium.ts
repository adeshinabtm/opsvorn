// A small Appium server with one app on its devices: a shop with a sign-in screen, a long product list
// and a cart. It answers the W3C WebDriver requests a real one gets, for one platform at a time.
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodePng } from '../src/checks/visual';

interface Item {
  id?: string;
  /** accessibility id: `content-desc` on Android, `name` on iOS. */
  desc?: string;
  text?: string;
  /** Vertical position on the unscrolled screen. */
  y: number;
  field?: boolean;
  visible?: boolean;
  attributes?: Record<string, string>;
  tap?: (s: Session) => void;
}

interface Session {
  id: string;
  caps: Record<string, unknown>;
  platform: 'android' | 'ios';
  screen: 'signin' | 'home' | 'cart';
  email: string;
  password: string;
  focus: string | null;
  scroll: number;
  cart: number;
  alert: string | null;
  orientation: 'PORTRAIT' | 'LANDSCAPE';
  running: boolean;
  keyboard: boolean;
  /** Elements handed out: handle → key of the item. */
  handles: Map<string, string>;
  opened: string[];
  loadingUntil: number;
}

export interface FakeAppium {
  url: string;
  sessions: Session[];
  requests: Array<{ method: string; path: string; body: any; authorization?: string }>;
  /** Changes how the next sessions behave. */
  behave: { crashOnCheckout?: boolean; slowHomeMs?: number; refuseSession?: string; hangSession?: boolean; noScreenshots?: boolean; bigScreenshots?: boolean };
  close(): Promise<void>;
}

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const HEIGHT = 800;
const WIDTH = 400;
const PRODUCTS = ['Espresso cup', 'Milk jug', 'Coffee grinder', 'Moka pot', 'Kettle', 'Scale', 'Filter papers', 'Travel mug', 'Tamper', 'Knock box', 'Descaler', 'Gift card'];

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/\n/g, '&#10;');

function picture(width: number, height: number, noise: boolean): string {
  const data = Buffer.alloc(width * height * 4, 255);
  if (noise) for (let i = 0, v = 7; i < data.length; i++) data[i] = i % 4 === 3 ? 255 : (v = (v * 1103515245 + 12345) & 0x7fffffff) & 255;
  return encodePng({ width, height, data }).toString('base64');
}

export async function fakeAppium(opts: { base?: string; username?: string; password?: string } = {}): Promise<FakeAppium> {
  const base = opts.base ?? '';
  const out: FakeAppium = { url: '', sessions: [], requests: [], behave: {}, close: async () => undefined };
  const waiting = new Set<() => void>();

  const items = (s: Session): Item[] => {
    if (!s.running) return [];
    if (s.screen === 'signin') {
      return [
        { id: 'title', text: 'Welcome back', y: 100 },
        { id: 'email', desc: 'Email address', text: s.email, y: 200, field: true, attributes: { hint: 'Email address' } },
        { id: 'password', desc: 'Password', text: '•'.repeat(s.password.length), y: 300, field: true },
        { id: 'help', text: 'Forgotten your password?', y: 350, visible: false },
        {
          id: 'sign_in',
          desc: 'sign-in',
          text: 'SIGN IN',
          y: 400,
          attributes: { enabled: String(Boolean(s.email && s.password)) },
          tap: (x) => {
            if (x.password !== 'correct-horse') return void (x.alert = 'Wrong password');
            x.screen = 'home';
            x.keyboard = false;
            x.loadingUntil = Date.now() + (out.behave.slowHomeMs ?? 0);
          },
        },
      ];
    }
    if (s.screen === 'home') {
      if (Date.now() < s.loadingUntil) return [{ id: 'spinner', desc: 'Loading', y: 400 }];
      return [
        { id: 'greeting', text: `Hello ${s.email.split('@')[0]}`, y: 50 },
        ...PRODUCTS.map((name, i): Item => ({ id: `product`, text: name, y: 150 + i * 200, tap: (x) => void x.cart++ })),
        { id: 'cart', desc: 'Cart', text: `Cart (${s.cart})`, y: -1, tap: (x) => void ((x.screen = 'cart'), (x.scroll = 0)) },
      ];
    }
    return [
      { id: 'total', text: `Total "today"\n€${s.cart * 12}.00`, y: 100 },
      { id: 'pay', text: 'Pay now', y: 300, tap: (x) => void (out.behave.crashOnCheckout ? (x.running = false) : (x.alert = 'Payment accepted')) },
    ];
  };
  /** Items with y = -1 are pinned to the bottom of the screen. */
  const top = (s: Session, i: Item) => (i.y < 0 ? HEIGHT - 60 : i.y - s.scroll);
  const onScreen = (s: Session, i: Item) => i.visible !== false && top(s, i) >= 0 && top(s, i) + 40 <= HEIGHT;
  const key = (i: Item) => `${i.id}/${i.y}`;
  const present = (s: Session) => items(s).filter((i) => i.visible === false || onScreen(s, i));

  const source = (s: Session) =>
    s.platform === 'android'
      ? `<?xml version='1.0' encoding='UTF-8'?><hierarchy rotation="0">${present(s)
          .map((i) => `<android.widget.TextView package="com.example.shop" resource-id="com.example.shop:id/${i.id}" text="${xml(i.text ?? '')}" content-desc="${xml(i.desc ?? '')}" displayed="${onScreen(s, i)}" />`)
          .join('')}</hierarchy>`
      : `<?xml version="1.0" encoding="UTF-8"?><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Shop" label="Shop" visible="true">${present(s)
          .map((i) => `<XCUIElementTypeStaticText name="${xml(i.desc ?? i.id ?? '')}" label="${xml(i.text ?? '')}" value="${i.field ? xml(i.text ?? '') : ''}" visible="${onScreen(s, i)}" />`)
          .join('')}</XCUIElementTypeApplication>`;

  const matches = (s: Session, using: string, value: string): Item[] => {
    const all = present(s);
    switch (using) {
      case 'accessibility id':
        return all.filter((i) => (s.platform === 'ios' ? (i.desc ?? i.id) : i.desc) === value);
      case 'id':
        return all.filter((i) => i.id === value || `com.example.shop:id/${i.id}` === value);
      case '-android uiautomator': {
        if (s.platform !== 'android') throw { status: 400, error: 'invalid selector', message: 'Locator Strategy -android uiautomator is not supported for this session' };
        const m = /^new UiSelector\(\)\.(text|description|textMatches|descriptionMatches)\((".*")\)$/s.exec(value);
        if (!m) throw { status: 400, error: 'invalid selector', message: `Could not parse expression \`${value}\`` };
        const of = (i: Item) => (m[1]!.startsWith('text') ? i.text : i.desc) ?? '';
        if (!m[1]!.endsWith('Matches')) return all.filter((i) => of(i) === JSON.parse(m[2]!));
        // Java's quoting (\Q…\E) becomes an escaped JavaScript expression.
        const pattern = (JSON.parse(m[2]!) as string).replace('(?is)', '');
        const re = new RegExp(`^${pattern.replace(/\\Q([\s\S]*?)\\E/g, (_, q: string) => q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))}$`, 'is');
        return all.filter((i) => of(i) && re.test(of(i)));
      }
      case '-ios predicate string': {
        if (s.platform !== 'ios') throw { status: 400, error: 'invalid selector', message: 'not supported' };
        const m = /label (==\[c\]|CONTAINS\[c\]|==) ("(?:[^"\\]|\\.)*")/.exec(value)!;
        const wanted = JSON.parse(m[2]!) as string;
        const same = (t = '') => (m[1] === '==' ? t === wanted : m[1] === '==[c]' ? t.toLowerCase() === wanted.toLowerCase() : t.toLowerCase().includes(wanted.toLowerCase()));
        return all.filter((i) => onScreen(s, i) && (same(i.text) || same(i.desc)));
      }
      case 'xpath': {
        const m = /@text="([^"]*)"/.exec(value);
        return all.filter((i) => i.text === m?.[1]);
      }
      default:
        throw { status: 400, error: 'invalid selector', message: `unknown strategy ${using}` };
    }
  };

  const at = (s: Session, handle: string): Item => {
    const item = present(s).find((i) => key(i) === s.handles.get(handle));
    if (!item) throw { status: 404, error: 'stale element reference', message: 'The element is not attached to the screen any more' };
    return item;
  };
  const tap = (s: Session, i: Item) => {
    if (i.field) {
      s.focus = i.id!;
      s.keyboard = true;
    }
    i.tap?.(s);
  };

  const command = (s: Session, method: string, path: string, body: any): unknown => {
    if (method === 'POST' && path === '/elements') {
      return matches(s, body.using, body.value).map((i) => {
        const handle = `e${s.handles.size}`;
        s.handles.set(handle, key(i));
        return { [ELEMENT]: handle };
      });
    }
    if (path === '/element/active') {
      const i = present(s).find((x) => x.id === s.focus);
      if (!i) throw { status: 404, error: 'no such element', message: 'No element is active' };
      s.handles.set('focus', key(i));
      return { [ELEMENT]: 'focus' };
    }
    const el = /^\/element\/([^/]+)\/(\w+)(?:\/(.+))?$/.exec(path);
    if (el) {
      const i = at(s, el[1]!);
      switch (el[2]) {
        case 'displayed':
          return onScreen(s, i);
        case 'rect':
          return { x: 20, y: top(s, i), width: WIDTH - 40, height: 40 };
        case 'text':
          return i.text ?? '';
        case 'attribute':
          return { text: i.text ?? '', 'content-desc': i.desc ?? '', ...i.attributes }[decodeURIComponent(el[3]!)] ?? null;
        case 'click':
          tap(s, i);
          return null;
        case 'clear':
          s[i.id as 'email'] = '';
          return null;
        case 'value':
          tap(s, i);
          s[i.id as 'email'] += body.text;
          return null;
      }
    }
    switch (`${method} ${path}`) {
      case 'GET /source':
        return source(s);
      case 'GET /screenshot':
        if (out.behave.noScreenshots) throw { status: 500, error: 'unable to capture screen', message: 'FLAG_SECURE' };
        return out.behave.bigScreenshots ? picture(720, 1440, true) : picture(40, 80, false);
      case 'GET /window/rect':
        return { x: 0, y: 0, width: WIDTH, height: HEIGHT };
      case 'POST /actions': {
        const moves = body.actions[0].actions.filter((a: any) => a.type === 'pointerMove');
        const [from, to] = [moves[0], moves.at(-1)];
        const long = body.actions[0].actions.some((a: any) => a.type === 'pause' && a.duration >= 1000);
        if (from.y !== to.y) {
          const end = Math.max(0, ...items(s).map((i) => i.y + 100 - HEIGHT));
          s.scroll = Math.max(0, Math.min(end, s.scroll + from.y - to.y));
        } else {
          const hit = present(s).find((i) => Math.abs(top(s, i) + 20 - from.y) < 20);
          if (hit) for (let i = 0; i < (long ? 1 : moves.length); i++) tap(s, hit);
        }
        return null;
      }
      case 'POST /back':
        if (s.keyboard) s.keyboard = false;
        else if (s.screen === 'cart') s.screen = 'home';
        return null;
      case 'POST /orientation':
        s.orientation = body.orientation;
        return null;
      case 'POST /alert/accept':
      case 'POST /alert/dismiss':
        if (!s.alert) throw { status: 404, error: 'no such alert', message: 'An attempt was made to operate on a modal dialog when one was not open.' };
        s.alert = null;
        return null;
      case 'POST /url':
        s.opened.push(body.url);
        return null;
      case 'POST /appium/settings':
        return null;
      case 'POST /execute/sync': {
        const [args] = body.args;
        switch (String(body.script).replace(/^mobile: /, '')) {
          case 'terminateApp':
            s.running = false;
            return true;
          case 'activateApp':
            s.running = true;
            return null;
          case 'queryAppState':
            return s.running ? 4 : 1;
          case 'isKeyboardShown':
            return s.keyboard;
          case 'hideKeyboard':
            s.keyboard = false;
            return true;
          case 'deepLink':
            s.opened.push(args.url);
            if (args.url.endsWith('/cart')) s.screen = 'cart';
            return null;
          case 'pressKey':
          case 'pressButton':
            s.opened.push(`key ${args.keycode ?? args.name}`);
            return null;
          case 'backgroundApp':
            return null;
        }
      }
    }
    throw { status: 404, error: 'unknown command', message: `The requested resource could not be found: ${method} ${path}` };
  };

  const read = async (req: IncomingMessage) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    return text ? JSON.parse(text) : undefined;
  };
  const server = createServer((req, res) => {
    void (async () => {
      const body = await read(req);
      const send = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ value }));
      };
      const path = req.url!;
      out.requests.push({ method: req.method!, path, body, authorization: req.headers.authorization });
      if (opts.username && req.headers.authorization !== `Basic ${Buffer.from(`${opts.username}:${opts.password}`).toString('base64')}`) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        return void res.end('Unauthorized');
      }
      if (!path.startsWith(`${base}/session`)) return send(404, { error: 'unknown command', message: 'The requested resource could not be found', stacktrace: '' });
      const rest = path.slice(`${base}/session`.length);
      if (req.method === 'POST' && !rest) {
        if (out.behave.hangSession) {
          await new Promise<void>((resolve) => {
            waiting.add(resolve);
            res.on('close', resolve);
          });
          return void res.destroy();
        }
        if (out.behave.refuseSession) return send(500, { error: 'session not created', message: `A new session could not be created. Details: An unknown server-side error occurred while processing the command. Original error: ${out.behave.refuseSession}`, stacktrace: 'at x' });
        const caps = { ...body.capabilities.alwaysMatch, ...body.capabilities.firstMatch[0] };
        const s: Session = {
          id: `s${out.sessions.length}`,
          caps,
          platform: caps.platformName === 'iOS' ? 'ios' : 'android',
          screen: 'signin',
          email: '',
          password: '',
          focus: null,
          scroll: 0,
          cart: 0,
          alert: null,
          orientation: 'PORTRAIT',
          running: Boolean(caps['appium:app']),
          keyboard: false,
          handles: new Map(),
          opened: [],
          loadingUntil: 0,
        };
        out.sessions.push(s);
        return send(200, {
          sessionId: s.id,
          capabilities: {
            platformName: caps.platformName,
            ...(s.platform === 'android'
              ? { deviceManufacturer: 'Google', deviceModel: 'Pixel 9', platformVersion: '16', deviceUDID: 'emulator-5554', ...(caps['appium:app'] ? { appPackage: 'com.example.shop' } : {}) }
              : { deviceName: 'iPhone 17', platformVersion: '26.1', udid: 'SIM-1', ...(caps['appium:app'] ? { bundleId: 'com.example.Shop' } : {}) }),
          },
        });
      }
      const [, id, sub = ''] = /^\/([^/]+)(\/.*)?$/.exec(rest) ?? [];
      const s = out.sessions.find((x) => x.id === id && !x.caps.ended);
      if (!s) return send(404, { error: 'invalid session id', message: 'A session is either terminated or not started' });
      if (req.method === 'DELETE') {
        s.caps.ended = true;
        return send(200, null);
      }
      try {
        send(200, command(s, req.method!, sub, body) ?? null);
      } catch (err) {
        const e = err as { status?: number; error?: string; message: string };
        send(e.status ?? 500, { error: e.error ?? 'unknown error', message: e.message, stacktrace: '' });
      }
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  out.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${base}`;
  out.close = async () => {
    for (const release of waiting) release();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return out;
}
