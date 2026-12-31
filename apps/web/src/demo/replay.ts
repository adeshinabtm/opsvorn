import { toast } from '../lib/toast';
import { change, changed } from './changes';
import { distance, EXAMPLE, isRead, isServer, question } from './match';
import { demoSearch, DemoSearchError, isDemoSearch } from './search';
import { SEARCH_FILE, type DemoSearchCounts, type DemoSearchData } from '@shared/demo-search';

type Row = [times: number[], sizes: number[], status: number, type: string, place: number | string, position?: number];
interface Recording {
  /** When the clock of the recorded server stopped. */
  at: number;
  answers: Record<string, Row[]>;
  search?: DemoSearchCounts;
}

const BASE = import.meta.env.BASE_URL;
const READ_ONLY = 'This is a read-only demo with sample data. Install Opsvorn to do this with your own.';
const MADE_UP = 'The company in this demo is made up, so that link leads nowhere. In your own workspace it opens the real page.';
const NOT_RECORDED = 'This demo is a recording and has no answer to that. Install Opsvorn to ask about your own data.';

let recording: Recording;
const readFile = window.fetch.bind(window);
const packs = new Map<number, Promise<unknown[]>>();
let searchData: Promise<DemoSearchData> | undefined;
const streams = new Set<{ onmessage: ((event: MessageEvent<string>) => void) | null }>();

async function unpack<T>(name: string): Promise<T> {
  const file = await readFile(`${BASE}recording/${name}.bin`);
  if (!file.ok || !file.body) throw new Error(`Could not load ${name} (${file.status})`);
  return (await new Response(file.body.pipeThrough(new DecompressionStream('gzip'))).json()) as T;
}

function pack(n: number) {
  const known = packs.get(n);
  if (known) return known;
  const loading = unpack<unknown[]>(String(n));
  packs.set(n, loading);
  loading.catch(() => packs.delete(n));
  return loading;
}

function find(method: string, url: string, body: string | null): Row | null {
  const asked = question(method, url, body);
  let best: Row | null = null;
  let least = Infinity;
  for (const row of recording.answers[asked.key] ?? []) {
    const d = distance(asked, { times: row[0], sizes: row[1] });
    if (d === null || d >= least) continue;
    best = row;
    least = d;
  }
  return best;
}

async function searchValue(method: string, url: string, body: string | null): Promise<{ value: unknown } | null> {
  const path = url.split('?')[0]!;
  if (!recording.search || !isDemoSearch(method, path)) return null;
  if (!searchData) {
    searchData = unpack<DemoSearchData>(SEARCH_FILE);
    searchData.catch((error: unknown) => {
      searchData = undefined;
      if (error instanceof Error && error.message.startsWith(`Could not load ${SEARCH_FILE}`)) console.warn(error.message);
      else console.error('Could not read the demo search corpus', error);
    });
  }
  let corpus: DemoSearchData;
  try {
    corpus = await searchData;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`Could not load ${SEARCH_FILE}`)) return null;
    throw error;
  }
  const value = demoSearch(method, url, body, corpus, recording.at);
  return value === null ? null : { value };
}

const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

async function answer(method: string, url: string, body: string | null): Promise<Response> {
  const path = url.split('?')[0]!;
  if (!isRead(method, path)) {
    const done = await change(method, path, body, async (asked) => {
      const searched = await searchValue('GET', asked, null);
      if (searched) return changed(asked, structuredClone(searched.value));
      const row = find('GET', asked, null);
      return row && typeof row[4] === 'number' ? changed(asked, structuredClone((await pack(row[4]))[row[5]!])) : null;
    });
    if (!done) return json(403, { error: READ_ONLY });
    if (done.event) for (const stream of streams) stream.onmessage?.(new MessageEvent('message', { data: JSON.stringify(done.event) }));
    return json(200, done.data);
  }
  try {
    const searched = await searchValue(method, url, body);
    if (searched) return json(200, changed(url, structuredClone(searched.value)));
  } catch (error) {
    if (error instanceof DemoSearchError) return json(error.status, { error: error.message });
    throw error;
  }
  const row = find(method, url, body);
  if (!row) return json(501, { error: NOT_RECORDED });
  const [, , status, type, place, position] = row;
  if (typeof place === 'string') return readFile(`${BASE}recording/media/${place}`);
  const data = (await pack(place))[position!];
  if (type !== 'json') return new Response(String(data), { status, headers: { 'content-type': type } });
  return json(status, changed(url, structuredClone(data)));
}

/** Tools, repositories and cloud accounts of the demo's company. */
const madeUp = (href: string) =>
  /^https?:\/\/(?:[\w.-]+\.)?(?:acme[\w.-]*|[\w-]+\.(?:test|example|internal)|example\.com|localhost|console\.aws\.amazon\.com|meet\.jit\.si|app\.datadoghq\.com|one\.newrelic\.com)(?:[:/?#]|$)|^https:\/\/github\.com\/acme\//.test(href) &&
  !href.startsWith(EXAMPLE);

/** Where a link to the recorded server leads here; null when there is nothing to show. */
function demoAddress(href: string): string | null {
  const path = href.startsWith(EXAMPLE) ? href.slice(EXAMPLE.length) || '/' : href;
  if (!path.startsWith('/') || path.startsWith('//') || `${path}/`.startsWith(BASE)) return href;
  if (isServer(path) || /^\/(install|sdk)\//.test(path)) return null;
  return /^\/(docs|install|third-party-notices)\b/.test(path) ? path : BASE + path.slice(1);
}

function takeOver() {
  const { at } = recording;
  const RealDate = Date;
  RealDate.now = () => at;
  window.Date = new Proxy(RealDate, {
    construct: (target, args: unknown[], self) => Reflect.construct(target, args.length ? args : [at], self) as object,
    apply: () => new RealDate(at).toString(),
  });

  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin !== location.origin || !isServer(url.pathname)) return readFile(input, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    return answer(method, url.pathname + url.search, typeof init?.body === 'string' ? init.body : null);
  };

  // Only visitors change anything here, so that is all the live stream has to tell.
  window.EventSource = class extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = 1;
    onopen: ((event: Event) => void) | null = null;
    onerror = null;
    onmessage: ((event: MessageEvent<string>) => void) | null = null;
    constructor(readonly url: string) {
      super();
      if (url === '/api/v1/stream') streams.add(this);
      setTimeout(() => this.onopen?.(new Event('open')));
    }
    close() {
      this.readyState = 2;
      streams.delete(this);
    }
  } as unknown as typeof EventSource;

  /** Pictures are loaded without fetch: point them at their recorded files. */
  const picture = (address: string) => {
    const asked = address.startsWith(EXAMPLE) ? address.slice(EXAMPLE.length) : address;
    if (!isServer(asked) && !asked.includes('.acme.test/')) return address;
    const file = find('GET', asked, null)?.[4];
    return typeof file === 'string' ? `${BASE}recording/media/${file}` : address;
  };
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    return setAttribute.call(this, name, name === 'src' && typeof value === 'string' ? picture(value) : value);
  };
  for (const [element, property] of [[HTMLImageElement, 'src'], [HTMLLinkElement, 'href']] as const) {
    const own = Object.getOwnPropertyDescriptor(element.prototype, property)!;
    Object.defineProperty(element.prototype, property, { ...own, set(value: string) { own.set!.call(this, picture(value)); } });
  }

  const refuse = (why = READ_ONLY) => toast.info(why);
  for (const type of ['click', 'auxclick'])
    document.addEventListener(
      type,
      (event) => {
        const link = (event.target as Element).closest?.('a[href]');
        const href = link?.getAttribute('href');
        if (!link || !href) return;
        const fake = madeUp(href);
        const to = demoAddress(href);
        if (!fake) {
          if (to === href) return;
          if (to) return link.setAttribute('href', to);
        }
        event.preventDefault();
        event.stopPropagation();
        refuse(fake ? MADE_UP : READ_ONLY);
      },
      true,
    );
  const open = window.open.bind(window);
  window.open = (url, target, features) => {
    const fake = madeUp(String(url ?? ''));
    const to = url ? demoAddress(String(url)) : '';
    if (to !== null && !fake) return open(to, target, features);
    refuse(fake ? MADE_UP : READ_ONLY);
    return null;
  };
  // Copied links lead back into the demo; copied commands keep the example address.
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (clipboard) {
    const write = clipboard.writeText.bind(clipboard);
    clipboard.writeText = (text) => {
      const page = /^\S+$/.test(text) && text.startsWith(`${EXAMPLE}/`) ? demoAddress(text) : null;
      return write(page ? location.origin + page : text);
    };
  }
}

export async function startReplay() {
  recording = await unpack<Recording>('index');
  takeOver();
}
