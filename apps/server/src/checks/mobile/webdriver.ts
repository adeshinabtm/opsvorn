// The part of the W3C WebDriver protocol mobile app tests need, spoken to an Appium server or a device
// cloud. Errors come back in words people can act on.
import { readLimited } from '../../telemetry/aws/client';
import { errorMessage, waitText } from '../../lib/util';
import { maskUrlCredentials } from '../../telemetry/synthetics/secrets';

const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';
/** Page sources and screenshots of tall screens run to several megabytes. */
const MAX_RESPONSE_BYTES = 48 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 60_000;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WebDriverServer {
  url: string;
  username?: string;
  password?: string;
}

export class WebDriverError extends Error {
  constructor(
    message: string,
    /** The protocol's error code ("no such element"), or `unreachable` and `timeout` for the connection. */
    readonly code: string,
  ) {
    super(message);
  }
}

/** Appium wraps the cause in its own sentences and may add a stack. */
function plain(message: string): string {
  const original = message.lastIndexOf('Original error: ');
  const text = (original >= 0 ? message.slice(original + 'Original error: '.length) : message).split(/\n\s*at |\n\s*Stacktrace/)[0]!.trim();
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

/** The server's address without a trailing slash; credentials in it move to the Authorization header. */
export function serverAddress(server: WebDriverServer): { base: string; authorization?: string } {
  let url: URL;
  try {
    url = new URL(server.url.includes('://') ? server.url : `http://${server.url}`);
  } catch {
    throw new WebDriverError(`"${maskUrlCredentials(server.url)}" is not an address`, 'unreachable');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new WebDriverError('The address of the Appium server starts with http:// or https://', 'unreachable');
  const username = server.username || decodeURIComponent(url.username);
  const password = server.password || decodeURIComponent(url.password);
  url.username = '';
  url.password = '';
  url.hash = '';
  url.search = '';
  return {
    base: url.href.replace(/\/+$/, ''),
    ...(username || password ? { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` } : {}),
  };
}

export class WebDriver {
  readonly base: string;
  private readonly authorization?: string;
  private session: string | null = null;
  capabilities: Record<string, unknown> = {};

  constructor(
    server: WebDriverServer,
    private readonly signal?: AbortSignal,
  ) {
    const { base, authorization } = serverAddress(server);
    this.base = base;
    this.authorization = authorization;
  }

  get sessionId(): string | null {
    return this.session;
  }

  private async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, timeoutMs: number, signal: AbortSignal | null | undefined = this.signal): Promise<T> {
    const limit = AbortSignal.timeout(Math.max(1, Math.round(timeoutMs)));
    let status: number;
    let text: string;
    try {
      const res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(method === 'POST' ? { 'content-type': 'application/json; charset=utf-8' } : {}),
          ...(this.authorization ? { authorization: this.authorization } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
      status = res.status;
      text = await readLimited(res, MAX_RESPONSE_BYTES);
    } catch (err) {
      if (signal?.aborted) throw new WebDriverError('Cancelled', 'cancelled');
      if (limit.aborted) throw new WebDriverError(`The device server did not answer within ${waitText(Math.round(timeoutMs))}`, 'timeout');
      throw new WebDriverError(`Can't reach the device server at ${this.base}: ${errorMessage(err)}`, 'unreachable');
    }
    let value: unknown;
    try {
      value = (JSON.parse(text) as { value?: unknown }).value;
    } catch {
      if (status === 401 || status === 403) throw new WebDriverError('The device server refused the user name or access key', 'unauthorized');
      if (status === 404) throw new WebDriverError(`${this.base} is not a WebDriver address. Appium 1 and most device clouds need /wd/hub at the end.`, 'unreachable');
      throw new WebDriverError(`The device server answered with status ${status} and no WebDriver response`, 'unknown error');
    }
    if (status >= 400) {
      const e = (value && typeof value === 'object' ? value : {}) as { error?: string; message?: string };
      if (status === 401 || status === 403) throw new WebDriverError(`The device server refused the user name or access key${e.message ? `: ${plain(e.message)}` : ''}`, 'unauthorized');
      if (e.error === 'unknown command' && path === '/session') {
        throw new WebDriverError(`${this.base} is not a WebDriver address. Appium 1 and most device clouds need /wd/hub at the end.`, 'unreachable');
      }
      throw new WebDriverError(plain(e.message || e.error || `status ${status}`), e.error || 'unknown error');
    }
    return value as T;
  }

  async start(capabilities: Record<string, unknown>, timeoutMs: number): Promise<void> {
    const value = await this.request<{ sessionId?: string; capabilities?: Record<string, unknown> }>(
      'POST',
      '/session',
      { capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } },
      timeoutMs,
    );
    if (!value?.sessionId) throw new WebDriverError('The device server started no session', 'session not created');
    this.session = value.sessionId;
    this.capabilities = value.capabilities ?? {};
  }

  /** Ends the session. The device is freed even when the run was cancelled. */
  async stop(timeoutMs = 20_000): Promise<void> {
    if (!this.session) return;
    const id = this.session;
    this.session = null;
    await this.request('DELETE', `/session/${encodeURIComponent(id)}`, undefined, timeoutMs, null);
  }

  private at(path: string): string {
    if (!this.session) throw new WebDriverError('The session has ended', 'invalid session id');
    return `/session/${encodeURIComponent(this.session)}${path}`;
  }

  get<T>(path: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<T> {
    return this.request<T>('GET', this.at(path), undefined, timeoutMs);
  }

  post<T>(path: string, body: unknown = {}, timeoutMs = COMMAND_TIMEOUT_MS): Promise<T> {
    return this.request<T>('POST', this.at(path), body, timeoutMs);
  }

  /** One of the driver's own commands (`mobile: activateApp`). */
  mobile<T>(command: string, args: Record<string, unknown> = {}, timeoutMs = COMMAND_TIMEOUT_MS): Promise<T> {
    return this.post<T>('/execute/sync', { script: `mobile: ${command}`, args: [args] }, timeoutMs);
  }

  async find(using: string, value: string, timeoutMs?: number): Promise<string[]> {
    const found = await this.post<Array<Record<string, string>>>('/elements', { using, value }, timeoutMs);
    return (Array.isArray(found) ? found : []).map((e) => e[ELEMENT_KEY] ?? e.ELEMENT).filter((id): id is string => Boolean(id));
  }

  async active(): Promise<string> {
    const e = await this.get<Record<string, string>>('/element/active');
    const id = e?.[ELEMENT_KEY] ?? e?.ELEMENT;
    if (!id) throw new WebDriverError('No field has the focus', 'no such element');
    return id;
  }

  private element(id: string, path: string): string {
    return `/element/${encodeURIComponent(id)}${path}`;
  }

  displayed = (id: string) => this.get<boolean>(this.element(id, '/displayed'));
  rect = (id: string) => this.get<Rect>(this.element(id, '/rect'));
  text = (id: string) => this.get<string | null>(this.element(id, '/text'));
  attribute = (id: string, name: string) => this.get<string | null>(this.element(id, `/attribute/${encodeURIComponent(name)}`));
  click = (id: string) => this.post<null>(this.element(id, '/click'));
  clear = (id: string) => this.post<null>(this.element(id, '/clear'));
  type = (id: string, text: string) => this.post<null>(this.element(id, '/value'), { text, value: [...text] });

  window = () => this.get<Rect>('/window/rect');
  source = () => this.get<string>('/source');
  screenshot = () => this.get<string>('/screenshot');

  /** Touches the screen with one finger: each point is reached in `ms`, then held for `hold`. */
  touch(path: Array<{ x: number; y: number; ms?: number; hold?: number }>, times = 1): Promise<null> {
    const [first, ...rest] = path;
    const press = [
      { type: 'pointerMove', duration: 0, x: Math.round(first!.x), y: Math.round(first!.y) },
      { type: 'pointerDown', button: 0 },
      { type: 'pause', duration: first!.hold ?? 50 },
      ...rest.flatMap((p) => [
        { type: 'pointerMove', duration: p.ms ?? 300, x: Math.round(p.x), y: Math.round(p.y) },
        ...(p.hold ? [{ type: 'pause', duration: p.hold }] : []),
      ]),
      { type: 'pointerUp', button: 0 },
    ];
    const actions = Array.from({ length: times }, (_, i) => (i ? [{ type: 'pause', duration: 80 }, ...press] : press)).flat();
    return this.post<null>('/actions', { actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions }] });
  }
}
