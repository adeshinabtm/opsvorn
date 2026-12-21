// Small, dependency-free readers for the text formats the manifest parsers need: an XML tree builder
// (CycloneDX XML) and a TOML subset (Cargo.lock, poetry.lock). Both are forgiving: they target
// machine-generated files, not hand-written edge cases.

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const localName = (n: string) => n.slice(n.indexOf(':') + 1);

/** Parses an XML document into a tree of elements with namespace prefixes stripped from names. */
export function parseXml(src: string): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const top = stack[stack.length - 1]!;
    if (m[1] !== undefined) top.text += m[1];
    else if (m[6] !== undefined) top.text += decodeEntities(m[6]);
    else if (m[3]) {
      const name = localName(m[3]);
      if (m[2]) {
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i]!.name === name) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const attrs: Record<string, string> = {};
      const ar = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let a: RegExpExecArray | null;
      while ((a = ar.exec(m[4] ?? ''))) attrs[localName(a[1]!)] = decodeEntities(a[2] ?? a[3] ?? '');
      const node: XmlNode = { name, attrs, children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    }
  }
  return root;
}

export const xmlChild = (n: XmlNode | undefined, name: string) => n?.children.find((c) => c.name === name);
export const xmlChildren = (n: XmlNode | undefined, name: string) => n?.children.filter((c) => c.name === name) ?? [];
export const xmlText = (n: XmlNode | undefined, name: string) => xmlChild(n, name)?.text.trim() ?? '';

// --------------------------------------------------------------------------------------------- TOML

type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

class TomlReader {
  i = 0;
  constructor(private readonly s: string) {}

  ws(newlines = false) {
    for (;;) {
      const c = this.s[this.i];
      if (c === ' ' || c === '\t' || c === '\r' || (newlines && c === '\n')) this.i++;
      else if (c === '#') {
        while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++;
      } else return;
    }
  }

  key(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.ws();
      const c = this.s[this.i];
      if (c === '"' || c === "'") parts.push(this.string());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(this.s.slice(this.i, this.i + 256));
        if (!m) throw new Error(`invalid key at offset ${this.i}`);
        parts.push(m[0]);
        this.i += m[0].length;
      }
      this.ws();
      if (this.s[this.i] === '.') this.i++;
      else return parts;
    }
  }

  string(): string {
    const q = this.s[this.i]!;
    const triple = this.s.startsWith(q.repeat(3), this.i);
    if (triple) {
      this.i += 3;
      if (this.s[this.i] === '\n') this.i++;
      else if (this.s.startsWith('\r\n', this.i)) this.i += 2;
      const end = this.s.indexOf(q.repeat(3), this.i);
      if (end < 0) throw new Error('unterminated string');
      const raw = this.s.slice(this.i, end);
      this.i = end + 3;
      return q === '"' ? unescapeToml(raw.replace(/\\\r?\n\s*/g, '')) : raw;
    }
    this.i++;
    let out = '';
    while (this.i < this.s.length) {
      const c = this.s[this.i]!;
      if (c === q) {
        this.i++;
        return q === '"' ? unescapeToml(out) : out;
      }
      if (c === '\\' && q === '"') {
        out += c + (this.s[this.i + 1] ?? '');
        this.i += 2;
        continue;
      }
      if (c === '\n') break;
      out += c;
      this.i++;
    }
    throw new Error('unterminated string');
  }

  value(): TomlValue {
    this.ws();
    const c = this.s[this.i];
    if (c === '"' || c === "'") return this.string();
    if (c === '[') {
      this.i++;
      const arr: TomlValue[] = [];
      for (;;) {
        this.ws(true);
        if (this.s[this.i] === ']') {
          this.i++;
          return arr;
        }
        arr.push(this.value());
        this.ws(true);
        if (this.s[this.i] === ',') this.i++;
        else if (this.s[this.i] !== ']') throw new Error(`expected , or ] at offset ${this.i}`);
      }
    }
    if (c === '{') {
      this.i++;
      const t: TomlTable = {};
      for (;;) {
        this.ws();
        if (this.s[this.i] === '}') {
          this.i++;
          return t;
        }
        const k = this.key();
        if (this.s[this.i] !== '=') throw new Error(`expected = at offset ${this.i}`);
        this.i++;
        setPath(t, k, this.value());
        this.ws();
        if (this.s[this.i] === ',') this.i++;
      }
    }
    const m = /^[^\s,\]}#]+/.exec(this.s.slice(this.i, this.i + 128));
    if (!m) throw new Error(`invalid value at offset ${this.i}`);
    this.i += m[0].length;
    const raw = m[0];
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    const num = Number(raw.replace(/_/g, ''));
    return /^[+-]?(\d[\d_]*)(\.\d+)?([eE][+-]?\d+)?$/.test(raw) && Number.isFinite(num) ? num : raw;
  }
}

function unescapeToml(s: string): string {
  return s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_m, e: string) => {
    if (e[0] === 'u' || e[0] === 'U') return String.fromCodePoint(parseInt(e.slice(1), 16));
    return { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\' }[e] ?? e;
  });
}

function setPath(t: TomlTable, path: string[], v: TomlValue) {
  let cur = t;
  for (const p of path.slice(0, -1)) {
    const next = cur[p];
    if (next && typeof next === 'object' && !Array.isArray(next)) cur = next;
    else cur = cur[p] = {};
  }
  cur[path[path.length - 1]!] = v;
}

/** Parses the TOML subset used by lockfiles: tables, arrays of tables, strings, numbers, booleans, arrays, inline tables. */
export function parseToml(src: string): TomlTable {
  const root: TomlTable = {};
  let current = root;
  const r = new TomlReader(src.replace(/^\uFEFF/, ''));
  while (r.i < src.length) {
    r.ws(true);
    if (r.i >= src.length) break;
    if (src[r.i] === '[') {
      const arrayTable = src[r.i + 1] === '[';
      r.i += arrayTable ? 2 : 1;
      const path = r.key();
      r.i += arrayTable ? 2 : 1;
      let parent = root;
      for (const p of path.slice(0, -1)) {
        const v = parent[p];
        if (Array.isArray(v)) parent = v[v.length - 1] as TomlTable;
        else if (v && typeof v === 'object') parent = v;
        else parent = parent[p] = {};
      }
      const last = path[path.length - 1]!;
      if (arrayTable) {
        const list = (Array.isArray(parent[last]) ? parent[last] : (parent[last] = [])) as TomlValue[];
        const t: TomlTable = {};
        list.push(t);
        current = t;
      } else {
        const v = parent[last];
        current = v && typeof v === 'object' && !Array.isArray(v) ? v : (parent[last] = {});
      }
      continue;
    }
    const k = r.key();
    if (src[r.i] !== '=') throw new Error(`expected = at offset ${r.i}`);
    r.i++;
    setPath(current, k, r.value());
    r.ws();
    if (r.i < src.length && src[r.i] !== '\n') throw new Error(`unexpected content at offset ${r.i}`);
  }
  return root;
}
