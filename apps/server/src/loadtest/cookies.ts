// A small per-iteration cookie jar (RFC 6265 subset: Domain, Path, Expires, Max-Age, Secure).
export interface Cookie {
  name: string;
  value: string;
  domain: string;
  /** No Domain attribute: only the exact host gets the cookie back. */
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expiresAt: number | null;
}

function defaultPath(pathname: string): string {
  if (!pathname.startsWith('/')) return '/';
  const idx = pathname.lastIndexOf('/');
  return idx <= 0 ? '/' : pathname.slice(0, idx);
}

function domainMatches(host: string, cookie: Cookie): boolean {
  if (cookie.hostOnly) return host === cookie.domain;
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`);
}

function pathMatches(path: string, cookiePath: string): boolean {
  if (path === cookiePath) return true;
  if (!path.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || path[cookiePath.length] === '/';
}

export class CookieJar {
  private cookies: Cookie[] = [];

  /** Stores the cookies of one Set-Cookie header value. */
  set(header: string, url: URL, now = Date.now()): void {
    const [pair, ...attrs] = header.split(';');
    const eq = pair?.indexOf('=') ?? -1;
    if (!pair || eq <= 0) return;
    const name = pair.slice(0, eq).trim();
    const value = pair
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1');
    const host = url.hostname.toLowerCase();
    const cookie: Cookie = { name, value, domain: host, hostOnly: true, path: defaultPath(url.pathname), secure: false, expiresAt: null };
    for (const attr of attrs) {
      const i = attr.indexOf('=');
      const key = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
      const val = i < 0 ? '' : attr.slice(i + 1).trim();
      if (key === 'domain' && val) {
        const d = val.replace(/^\./, '').toLowerCase();
        if (host !== d && !host.endsWith(`.${d}`)) return;
        cookie.domain = d;
        cookie.hostOnly = false;
      } else if (key === 'path' && val.startsWith('/')) cookie.path = val;
      else if (key === 'secure') cookie.secure = true;
      else if (key === 'max-age') {
        const s = Number(val);
        if (Number.isFinite(s)) cookie.expiresAt = now + s * 1000;
      } else if (key === 'expires' && cookie.expiresAt === null) {
        const t = Date.parse(val);
        if (Number.isFinite(t)) cookie.expiresAt = t;
      }
    }
    this.cookies = this.cookies.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
    if (cookie.expiresAt === null || cookie.expiresAt > now) this.cookies.push(cookie);
  }

  setAll(headers: string | string[] | undefined, url: URL): void {
    if (!headers) return;
    for (const h of Array.isArray(headers) ? headers : [headers]) this.set(h, url);
  }

  /** The cookies a request to `url` would send, longest path first. */
  matching(url: URL, now = Date.now()): Cookie[] {
    if (!this.cookies.length) return [];
    const host = url.hostname.toLowerCase();
    const secure = url.protocol === 'https:' || url.protocol === 'wss:';
    this.cookies = this.cookies.filter((c) => c.expiresAt === null || c.expiresAt > now);
    return [...this.cookies]
      .sort((a, b) => b.path.length - a.path.length)
      .filter((c) => domainMatches(host, c) && pathMatches(url.pathname || '/', c.path) && (!c.secure || secure));
  }

  /** The Cookie header for a request, or '' when no cookie applies. */
  header(url: URL, now = Date.now()): string {
    return this.matching(url, now)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }

  /** Removes the cookies `url` would send (all of them, or only `name`). */
  remove(url: URL, name?: string): void {
    const hit = new Set(this.matching(url).filter((c) => name === undefined || c.name === name));
    this.cookies = this.cookies.filter((c) => !hit.has(c));
  }

  get(name: string): string | undefined {
    return this.cookies.find((c) => c.name === name)?.value;
  }

  clear(): void {
    this.cookies = [];
  }

  get size(): number {
    return this.cookies.length;
  }
}
