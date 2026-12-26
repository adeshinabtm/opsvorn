// JUnit XML reports → test records. A small, strict XML reader: no DTDs or external entities,
// bounded depth, element count and text size, so untrusted uploads cannot expand or recurse.
import type { TestRecord } from './model';
import { clip } from './util';

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

export class XmlError extends Error {}

const MAX_DEPTH = 64;
const MAX_ELEMENTS = 500_000;
const MAX_TEXT = 16_384;

const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[body] ?? whole;
  });
}

const isNameChar = (c: string) => /[A-Za-z0-9_.:\-]/.test(c);

/** Parses an XML document into a tree under a synthetic `#document` node. */
export function parseXml(input: string, maxElements = MAX_ELEMENTS): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let elements = 0;
  let i = 0;
  const n = input.length;
  const addText = (t: string) => {
    const top = stack[stack.length - 1]!;
    if (top === root || top.text.length >= MAX_TEXT) return;
    top.text = (top.text + t).slice(0, MAX_TEXT);
  };
  while (i < n) {
    const lt = input.indexOf('<', i);
    if (lt === -1) {
      addText(decodeEntities(input.slice(i)));
      break;
    }
    if (lt > i) addText(decodeEntities(input.slice(i, lt)));
    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      if (end === -1) throw new XmlError('Unterminated comment');
      i = end + 3;
      continue;
    }
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9);
      if (end === -1) throw new XmlError('Unterminated CDATA section');
      addText(input.slice(lt + 9, end));
      i = end + 3;
      continue;
    }
    if (input.startsWith('<!', lt)) throw new XmlError('Document type declarations are not allowed');
    if (input.startsWith('<?', lt)) {
      const end = input.indexOf('?>', lt + 2);
      if (end === -1) throw new XmlError('Unterminated processing instruction');
      i = end + 2;
      continue;
    }
    if (input.startsWith('</', lt)) {
      const end = input.indexOf('>', lt + 2);
      if (end === -1) throw new XmlError('Unterminated closing tag');
      const name = input.slice(lt + 2, end).trim();
      // Tolerate stray closing tags; close up to the matching element when there is one.
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]!.name === name) {
          stack.length = k;
          break;
        }
      }
      i = end + 1;
      continue;
    }
    // Opening tag.
    let j = lt + 1;
    while (j < n && isNameChar(input[j]!)) j++;
    const name = input.slice(lt + 1, j);
    if (!name) throw new XmlError(`Invalid markup at offset ${lt}`);
    const attrs: Record<string, string> = {};
    let selfClosing = false;
    for (;;) {
      while (j < n && /\s/.test(input[j]!)) j++;
      if (j >= n) throw new XmlError(`Unterminated tag <${name}>`);
      const c = input[j]!;
      if (c === '>') {
        j++;
        break;
      }
      if (c === '/' && input[j + 1] === '>') {
        selfClosing = true;
        j += 2;
        break;
      }
      const start = j;
      while (j < n && isNameChar(input[j]!)) j++;
      const attr = input.slice(start, j);
      if (!attr) throw new XmlError(`Invalid attribute in <${name}>`);
      while (j < n && /\s/.test(input[j]!)) j++;
      if (input[j] !== '=') {
        attrs[attr] = '';
        continue;
      }
      j++;
      while (j < n && /\s/.test(input[j]!)) j++;
      const q = input[j];
      if (q !== '"' && q !== "'") throw new XmlError(`Unquoted attribute ${attr} in <${name}>`);
      const close = input.indexOf(q, j + 1);
      if (close === -1) throw new XmlError(`Unterminated attribute ${attr} in <${name}>`);
      attrs[attr] = decodeEntities(input.slice(j + 1, close));
      j = close + 1;
    }
    if (++elements > maxElements) throw new XmlError('Too many elements');
    const node: XmlNode = { name, attrs, children: [], text: '' };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClosing) {
      if (stack.length > MAX_DEPTH) throw new XmlError('Elements are nested too deeply');
      stack.push(node);
    }
    i = j;
  }
  return root;
}

const localName = (name: string) => name.slice(name.indexOf(':') + 1);

/** Seconds (`"1.5"`, `"1,234.5"`) → milliseconds. */
export function junitTimeMs(v: string | undefined): number | null {
  if (v === undefined || v.trim() === '') return null;
  const s = Number(v.replace(/,/g, '').trim());
  return Number.isFinite(s) && s >= 0 ? Math.round(s * 1000 * 1000) / 1000 : null;
}

function failureText(node: XmlNode): string | null {
  const parts = [node.attrs.type, node.attrs.message, node.text.trim()].filter((p): p is string => !!p && p.trim() !== '');
  const unique = parts.filter((p, idx) => parts.indexOf(p) === idx);
  return unique.length ? clip(unique.join('\n'), 4000) : null;
}

export interface JunitReport {
  tests: TestRecord[];
  suites: number;
  truncated: boolean;
}

/** Extracts test results from a JUnit XML report (JUnit/Surefire/pytest/Jest/Go flavours). */
export function parseJunit(xml: string, maxTests = 50_000): JunitReport {
  const doc = parseXml(xml);
  const tests: TestRecord[] = [];
  let suites = 0;
  let truncated = false;
  const push = (t: TestRecord) => {
    if (tests.length >= maxTests) truncated = true;
    else tests.push(t);
  };
  const walk = (node: XmlNode, suite: string | null, file: string | null) => {
    for (const child of node.children) {
      const tag = localName(child.name);
      if (tag === 'testsuite') {
        suites++;
        walk(child, child.attrs.name || suite, child.attrs.file || file);
      } else if (tag === 'testcase') {
        testcase(child, suite, file);
      } else if (tag === 'testsuites' || tag === '#document') {
        walk(child, suite, file);
      }
    }
  };
  const testcase = (node: XmlNode, suite: string | null, suiteFile: string | null) => {
    const name = node.attrs.name?.trim();
    if (!name) return;
    const base = {
      suite: node.attrs.classname?.trim() || suite || 'default',
      name,
      file: node.attrs.file || suiteFile || null,
      durationMs: junitTimeMs(node.attrs.time),
    };
    let status: TestRecord['status'] = 'passed';
    let errorType: TestRecord['errorType'] = null;
    let error: string | null = null;
    for (const child of node.children) {
      const tag = localName(child.name);
      if (tag === 'failure' || tag === 'error') {
        status = 'failed';
        errorType = errorType ?? (tag === 'error' ? 'error' : 'failure');
        error = error ?? failureText(child);
      } else if (tag === 'skipped' && status !== 'failed') {
        status = 'skipped';
      } else if (tag === 'flakyFailure' || tag === 'flakyError' || tag === 'rerunFailure' || tag === 'rerunError') {
        // Surefire records earlier attempts of a re-run test: each one is a failed run of its own.
        push({ ...base, status: 'failed', errorType: tag.endsWith('Error') ? 'error' : 'failure', error: failureText(child) });
      }
    }
    push({ ...base, status, errorType, error });
  };
  walk(doc, null, null);
  return { tests, suites, truncated };
}
