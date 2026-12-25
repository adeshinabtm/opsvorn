// Error grouping: occurrences of the same bug share a fingerprint built from the error type, the
// message with its variable parts masked and the top stack frame (function + file, without line
// numbers or bundle hashes, so a redeploy does not split an issue).
import { createHash } from 'node:crypto';
import { normalizeRoute } from '../../shared/rum';

export interface StackFrame {
  fn: string | null;
  file: string | null;
  line: number | null;
  col: number | null;
}

/** Masks numbers, ids, hex strings, URLs and e-mail addresses in an error message. */
export function normalizeErrorMessage(message: string): string {
  return String(message ?? '')
    .slice(0, 1000)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>)]+/gi, '<url>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

const CHROME_FRAME = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;
const CHROME_FRAME_NO_POS = /^\s*at (?:(.+?) \()?(.+?)\)?\s*$/;
const GECKO_FRAME = /^\s*(.*?)@(.+?)(?::(\d+))?(?::(\d+))?\s*$/;

/** Parses V8 ("at fn (file:1:2)") and Gecko/WebKit ("fn@file:1:2") stack traces. */
export function parseStack(stack: string | null | undefined, max = 50): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const line of String(stack ?? '').split('\n')) {
    if (frames.length >= max) break;
    let m = line.match(CHROME_FRAME);
    if (m) {
      frames.push({ fn: cleanFn(m[1]), file: m[2] ?? null, line: Number(m[3]), col: Number(m[4]) });
      continue;
    }
    if (/^\s*at /.test(line) && (m = line.match(CHROME_FRAME_NO_POS))) {
      frames.push({ fn: cleanFn(m[1]), file: m[2] ?? null, line: null, col: null });
      continue;
    }
    if (line.includes('@') && (m = line.match(GECKO_FRAME)) && (m[2] ?? '').includes('/')) {
      frames.push({ fn: cleanFn(m[1]), file: m[2] ?? null, line: m[3] ? Number(m[3]) : null, col: m[4] ? Number(m[4]) : null });
    }
  }
  return frames;
}

function cleanFn(fn: string | undefined): string | null {
  const v = (fn ?? '').replace(/^async /, '').replace(/^new /, '').trim();
  return v && v !== '<anonymous>' && v !== 'Anonymous function' ? v.slice(0, 200) : null;
}

function hashLike(seg: string): boolean {
  return seg.length >= 8 && (/\d/.test(seg) || (/[a-z]/.test(seg) && /[A-Z]/.test(seg)));
}

/** `https://cdn.example.com/assets/app.3f9a2b1c.js?v=2` -> `/assets/app.js`. */
export function normalizeFrameFile(file: string | null | undefined): string | null {
  if (!file) return null;
  let f = String(file).replace(/[?#].*$/, '');
  f = f.replace(/^(?:webpack-internal:\/\/\/|webpack:\/\/[^/]*)/, '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
  const slash = f.lastIndexOf('/');
  const dir = f.slice(0, slash + 1);
  const base = f.slice(slash + 1).replace(/([.-])([A-Za-z0-9_]{8,})(?=(?:\.[A-Za-z0-9]+)+$)/g, (whole, _sep: string, seg: string) => (hashLike(seg) ? '' : whole));
  return (dir + base).slice(0, 300) || null;
}

/** The first frame outside the Opsvorn SDK. */
export function topFrame(frames: StackFrame[]): StackFrame | null {
  return frames.find((f) => !f.file || !/\/rum\/v1\/sdk\.m?js$/.test(f.file.replace(/[?#].*$/, ''))) ?? null;
}

/** `addToCart (/assets/app.js)`, or the file alone for anonymous functions. */
export function culpritOf(frame: StackFrame | null): string | null {
  if (!frame) return null;
  const file = normalizeFrameFile(frame.file);
  if (frame.fn && file) return `${frame.fn} (${file})`;
  return frame.fn ?? file;
}

export interface FingerprintInput {
  type?: string | null;
  message: string;
  stack?: string | null;
  source?: string | null;
  /** Failed request behind a network error. */
  resource?: { method?: string | null; url?: string | null; status?: number | null } | null;
}

function statusClass(status: number | null | undefined): string {
  if (status === null || status === undefined || !Number.isFinite(status)) return 'none';
  return status === 0 ? '0' : `${Math.floor(status / 100)}xx`;
}

export function errorFingerprint(input: FingerprintInput): { fingerprint: string; culprit: string | null } {
  let key: string;
  let culprit: string | null;
  if (input.source === 'network' && input.resource?.url) {
    let host = '';
    let path = input.resource.url;
    try {
      const u = new URL(input.resource.url);
      host = u.host;
      path = u.pathname;
    } catch {
      // relative or malformed URL: group by the raw path
    }
    const method = (input.resource.method ?? 'GET').toUpperCase();
    culprit = `${method} ${host}${normalizeRoute(path)}`;
    key = ['network', method, host, normalizeRoute(path), statusClass(input.resource.status)].join('\n');
  } else {
    const frame = topFrame(parseStack(input.stack));
    culprit = culpritOf(frame);
    key = [
      input.source ?? 'source',
      (input.type ?? 'Error').trim(),
      normalizeErrorMessage(input.message),
      frame?.fn ?? '',
      normalizeFrameFile(frame?.file) ?? '',
    ].join('\n');
  }
  return { fingerprint: createHash('sha256').update(key).digest('hex').slice(0, 32), culprit };
}
