// A small in-memory DOM for the replay tests without a browser: enough of Document, Element, Text,
// ShadowRoot and CSSStyleSheet for the renderer (shared/replay-player.ts) to rebuild a recording,
// and for the recorder (opsvorn-replay.js, in replay-recorder.test.ts) to record a page, plus a
// serializer that prints a tree as compact markup. Layout is whatever a test sets in `rect`.

const HTML_NS = 'http://www.w3.org/1999/xhtml';

export class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  constructor(
    readonly nodeType: number,
    readonly ownerDocument: FakeDocument | null,
  ) {}

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    const p = this.parentNode;
    if (!p) return null;
    return p.childNodes[p.childNodes.indexOf(this) + 1] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get previousSibling(): FakeNode | null {
    const p = this.parentNode;
    if (!p) return null;
    return p.childNodes[p.childNodes.indexOf(this) - 1] ?? null;
  }

  get isConnected(): boolean {
    let n: FakeNode | null = this;
    while (n) {
      if (n.nodeType === 9) return true;
      n = n.parentNode ?? (n instanceof FakeShadowRoot ? n.host : null);
    }
    return false;
  }

  appendChild<T extends FakeNode>(n: T): T {
    return this.insertBefore(n, null);
  }

  insertBefore<T extends FakeNode>(n: T, ref: FakeNode | null): T {
    if (n === (this as FakeNode) || n.nodeType === 9) throw new Error('HierarchyRequestError');
    if (this.nodeType === 3 || this.nodeType === 8 || this.nodeType === 10) throw new Error('HierarchyRequestError');
    if (ref && ref.parentNode !== this) throw new Error('NotFoundError');
    n.parentNode?.removeChild(n);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, n);
    n.parentNode = this;
    return n;
  }

  removeChild<T extends FakeNode>(n: T): T {
    const at = this.childNodes.indexOf(n);
    if (at < 0) throw new Error('NotFoundError');
    this.childNodes.splice(at, 1);
    n.parentNode = null;
    return n;
  }

  replaceChild<T extends FakeNode>(n: FakeNode, old: T): T {
    this.insertBefore(n, old);
    return this.removeChild(old);
  }

  get textContent(): string {
    return this.childNodes.map((c) => (c.nodeType === 8 || c.nodeType === 10 ? '' : c.textContent)).join('');
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(this.ownerDocument, v));
  }
}

export class FakeText extends FakeNode {
  constructor(
    doc: FakeDocument | null,
    public data: string,
  ) {
    super(3, doc);
  }

  override get textContent(): string {
    return this.data;
  }

  override set textContent(v: string) {
    this.data = v;
  }

  get nodeValue(): string {
    return this.data;
  }
}

export class FakeComment extends FakeText {
  override readonly nodeType = 8;
}

export class FakeDocType extends FakeNode {
  constructor(
    doc: FakeDocument,
    readonly name: string,
    readonly publicId: string,
    readonly systemId: string,
  ) {
    super(10, doc);
  }
}

export class FakeSheet {
  /** The rules as text. */
  rules: string[] = [];
  /** The <style> element of a stylesheet that is not constructed. */
  ownerNode: FakeElement | null = null;
  get cssRules(): Array<{ cssText: string }> {
    return this.rules.map((cssText) => ({ cssText }));
  }
  replaceSync(text: string): void {
    this.rules = splitRules(text);
  }
  insertRule(rule: string, index = 0): number {
    if (index > this.rules.length) throw new Error('IndexSizeError');
    this.rules.splice(index, 0, rule);
    return index;
  }
  deleteRule(index: number): void {
    if (index >= this.rules.length) throw new Error('IndexSizeError');
    this.rules.splice(index, 1);
  }
}

const splitRules = (css: string) =>
  css
    .split('}')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => `${r}}`);

export class FakeElement extends FakeNode {
  readonly attrs = new Map<string, string>();
  /** Namespaces of the attributes set with setAttributeNS. */
  readonly attrNs = new Map<string, string>();
  shadowRoot: FakeShadowRoot | null = null;
  scrollLeft = 0;
  scrollTop = 0;
  scrollHeight = 0;
  value = '';
  checked = false;
  /** The element's box, as getBoundingClientRect reports it. */
  rect = { left: 0, top: 0, width: 0, height: 0 };
  private ownSheet: FakeSheet | null = null;

  constructor(
    doc: FakeDocument,
    readonly localName: string,
    readonly namespaceURI: string,
  ) {
    super(1, doc);
  }

  get tagName(): string {
    return this.namespaceURI === HTML_NS ? this.localName.toUpperCase() : this.localName;
  }

  get id(): string {
    return this.getAttribute('id') ?? '';
  }

  get className(): string {
    return this.getAttribute('class') ?? '';
  }

  /** A form control's type, with the HTML defaults. */
  get type(): string {
    const t = (this.getAttribute('type') ?? '').toLowerCase();
    if (this.localName === 'input') return t || 'text';
    if (this.localName === 'button') return t || 'submit';
    if (this.localName === 'select') return this.attrs.has('multiple') ? 'select-multiple' : 'select-one';
    return this.localName === 'textarea' ? 'textarea' : t;
  }

  get attributes(): Array<{ name: string; value: string }> {
    return [...this.attrs].map(([name, value]) => ({ name, value }));
  }

  get isContentEditable(): boolean {
    for (let n: FakeNode | null = this; n instanceof FakeElement; n = n.parentNode) {
      const v = n.getAttribute('contenteditable');
      if (v === '' || v === 'true') return true;
      if (v === 'false') return false;
    }
    return false;
  }

  getBoundingClientRect() {
    const { left, top, width, height } = this.rect;
    return { left, top, width, height, x: left, y: top, right: left + width, bottom: top + height };
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  /** Selector lists of `tag`, `[attr]` and `[attr=value]` (enough for the recorder's). */
  matches(selectors: string): boolean {
    return selectors.split(',').some((sel) => {
      const m = /^([a-z][\w-]*)?(?:\[([\w-]+)(?:=([\w-]+))?\])?$/i.exec(sel.trim());
      if (!m || (!m[1] && !m[2])) throw new Error(`SyntaxError: ${sel}`);
      if (m[1] && m[1].toLowerCase() !== this.localName) return false;
      return !m[2] || (this.attrs.has(m[2]) && (m[3] === undefined || this.attrs.get(m[2]) === m[3]));
    });
  }

  closest(selectors: string): FakeElement | null {
    for (let n: FakeNode | null = this; n instanceof FakeElement; n = n.parentNode) if (n.matches(selectors)) return n;
    return null;
  }

  setAttribute(name: string, value: string): void {
    if (!/^[A-Za-z_][\w:.-]*$/.test(name)) throw new Error(`InvalidCharacterError: ${name}`);
    this.attrs.set(name, String(value));
  }

  setAttributeNS(ns: string, name: string, value: string): void {
    this.setAttribute(name, value);
    this.attrNs.set(name, ns);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  attachShadow(_init: { mode: string }): FakeShadowRoot {
    if (this.shadowRoot || !/^(?:div|span|section|article|aside|main|nav|header|footer|p|blockquote|body|h[1-6])$|-/.test(this.localName)) {
      throw new Error('NotSupportedError');
    }
    this.shadowRoot = new FakeShadowRoot(this.ownerDocument!, this);
    return this.shadowRoot;
  }

  /** Stylesheet of a <style> element, parsed from its text when first read. */
  get sheet(): FakeSheet | null {
    if (this.localName !== 'style' || !this.isConnected) return null;
    if (!this.ownSheet) {
      this.ownSheet = new FakeSheet();
      this.ownSheet.replaceSync(this.textContent);
      this.ownSheet.ownerNode = this;
    }
    return this.ownSheet;
  }
}

export class FakeShadowRoot extends FakeNode {
  adoptedStyleSheets: FakeSheet[] = [];
  constructor(
    doc: FakeDocument,
    readonly host: FakeElement,
  ) {
    super(11, doc);
  }
}

export interface FakeWindow {
  scrolls: Array<[number, number]>;
  scrollTo(x: number, y: number): void;
  CSSStyleSheet?: typeof FakeSheet;
}

export class FakeDocument extends FakeNode {
  readonly defaultView: FakeWindow;
  readonly listeners: string[] = [];
  /** Event listeners by type, for `dispatch`. */
  readonly handlers = new Map<string, Array<(ev: unknown) => void>>();
  /** Constructed stylesheets, when the window supports them. */
  adoptedStyleSheets?: FakeSheet[];
  readyState = 'complete';
  visibilityState = 'visible';
  baseURI = 'https://shop.test/';

  constructor(opts: { constructedSheets?: boolean } = {}) {
    super(9, null);
    const scrolls: Array<[number, number]> = [];
    this.defaultView = {
      scrolls,
      scrollTo: (x, y) => {
        scrolls.push([x, y]);
      },
      ...(opts.constructedSheets ? { CSSStyleSheet: FakeSheet } : {}),
    };
    if (opts.constructedSheets) this.adoptedStyleSheets = [];
  }

  readonly implementation = {
    createDocumentType: (name: string, publicId: string, systemId: string) => new FakeDocType(this, name, publicId, systemId),
  };

  createElement(name: string): FakeElement {
    if (!/^[A-Za-z][\w:.-]*$/.test(name)) throw new Error(`InvalidCharacterError: ${name}`);
    return new FakeElement(this, name.toLowerCase(), HTML_NS);
  }

  createElementNS(ns: string, name: string): FakeElement {
    if (!/^[A-Za-z][\w:.-]*$/.test(name)) throw new Error(`InvalidCharacterError: ${name}`);
    return new FakeElement(this, name, ns);
  }

  createTextNode(data: string): FakeText {
    return new FakeText(this, data);
  }

  createComment(data: string): FakeComment {
    return new FakeComment(this, data);
  }

  addEventListener(type: string, fn?: (ev: unknown) => void): void {
    this.listeners.push(type);
    if (fn) this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }

  /** Calls the listeners of an event type with `ev` (target, coordinates...). */
  dispatch(type: string, ev: Record<string, unknown> = {}): void {
    for (const fn of this.handlers.get(type) ?? []) fn({ type, ...ev });
  }

  get documentElement(): FakeElement | null {
    return (this.childNodes.find((c) => c.nodeType === 1) as FakeElement | undefined) ?? null;
  }

  get head(): FakeElement | null {
    return (this.documentElement?.childNodes.find((c) => c instanceof FakeElement && c.localName === 'head') as FakeElement | undefined) ?? null;
  }

  get body(): FakeElement | null {
    return (this.documentElement?.childNodes.find((c) => c instanceof FakeElement && c.localName === 'body') as FakeElement | undefined) ?? null;
  }

  /** Elements in document order (shadow trees included), optionally of one tag. */
  all(tag?: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if (!tag || c.localName === tag) out.push(c);
          if (c.shadowRoot) walk(c.shadowRoot);
        }
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  byId(id: string): FakeElement | null {
    return this.all().find((e) => e.getAttribute('id') === id) ?? null;
  }
}

/** Compact markup of a node, for assertions: attributes sorted, shadow roots as `#shadow(...)`. */
export function markup(n: FakeNode): string {
  if (n instanceof FakeComment) return `<!--${n.data}-->`;
  if (n instanceof FakeText) return n.data;
  if (n instanceof FakeDocType) return `<!DOCTYPE ${n.name}>`;
  const kids = n.childNodes.map(markup).join('');
  if (!(n instanceof FakeElement)) return kids;
  const attrs = [...n.attrs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${v}"`))
    .join('');
  const shadow = n.shadowRoot ? `#shadow(${n.shadowRoot.childNodes.map(markup).join('')})` : '';
  return `<${n.localName}${attrs}>${shadow}${kids}</${n.localName}>`;
}

/** The fake document, typed as the DOM Document the renderer expects. */
export const asDocument = (d: FakeDocument) => d as unknown as Document;
