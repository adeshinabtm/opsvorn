// A small, tolerant XML reader for AWS query/REST API responses (no DTDs, no external entities).

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

const localName = (n: string) => {
  const i = n.indexOf(':');
  return i >= 0 ? n.slice(i + 1) : n;
};

const ATTR_RE = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

export function parseXml(input: string): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let i = 0;
  const n = input.length;
  while (i < n) {
    const lt = input.indexOf('<', i);
    if (lt < 0) {
      stack[stack.length - 1]!.text += decodeEntities(input.slice(i));
      break;
    }
    if (lt > i) stack[stack.length - 1]!.text += decodeEntities(input.slice(i, lt));
    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9);
      stack[stack.length - 1]!.text += input.slice(lt + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (input.startsWith('<?', lt) || input.startsWith('<!', lt)) {
      const end = input.indexOf('>', lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const gt = input.indexOf('>', lt);
    if (gt < 0) break;
    const raw = input.slice(lt + 1, gt);
    i = gt + 1;
    if (raw.startsWith('/')) {
      const name = localName(raw.slice(1).trim());
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]!.name === name) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const space = body.search(/\s/);
    const name = localName(space < 0 ? body : body.slice(0, space));
    const attrs: Record<string, string> = {};
    if (space >= 0) for (const m of body.slice(space).matchAll(ATTR_RE)) attrs[localName(m[1]!)] = decodeEntities(m[3] ?? m[4] ?? '');
    const node: XmlNode = { name, attrs, children: [], text: '' };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

// ------------------------------------------------------------------------------------ navigation

export const child = (node: XmlNode | undefined, name: string): XmlNode | undefined => node?.children.find((c) => c.name === name);

export const children = (node: XmlNode | undefined, name: string): XmlNode[] => node?.children.filter((c) => c.name === name) ?? [];

/** Follows a slash-separated path of element names (first match at each step). */
export function at(node: XmlNode | undefined, path: string): XmlNode | undefined {
  let cur = node;
  for (const part of path.split('/')) {
    if (!part) continue;
    cur = child(cur, part);
    if (!cur) return undefined;
  }
  return cur;
}

/** Finds the first descendant with the given name (depth-first). */
export function find(node: XmlNode | undefined, name: string): XmlNode | undefined {
  if (!node) return undefined;
  for (const c of node.children) {
    if (c.name === name) return c;
    const hit = find(c, name);
    if (hit) return hit;
  }
  return undefined;
}

/** Elements of a list: `path` to the container, then its `item`/`member` children. */
export function list(node: XmlNode | undefined, path: string, itemName?: string): XmlNode[] {
  const container = path ? at(node, path) : node;
  if (!container) return [];
  if (itemName) return children(container, itemName);
  return container.children.filter((c) => c.name === 'item' || c.name === 'member');
}

export function text(node: XmlNode | undefined, path?: string): string | undefined {
  const target = path ? at(node, path) : node;
  return target ? target.text.trim() : undefined;
}

export function bool(node: XmlNode | undefined, path: string): boolean | undefined {
  const t = text(node, path);
  return t === undefined ? undefined : t.toLowerCase() === 'true';
}

export function int(node: XmlNode | undefined, path: string): number | undefined {
  const t = text(node, path);
  if (t === undefined || t === '') return undefined;
  const v = Number(t);
  return Number.isFinite(v) ? v : undefined;
}

/** AWS error code from an error response body (`<Error><Code>`), if any. */
export function errorCode(xml: string): string | null {
  const doc = parseXml(xml);
  const err = find(doc, 'Error');
  return err ? (text(err, 'Code') ?? null) : null;
}

export function escapeXml(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
}
