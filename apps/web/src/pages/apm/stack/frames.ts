// Structured exception frames (`opsvorn.exception.frames`, sent by the Opsvorn SDKs) and code origins.
// Pure and import-free so the server's vitest suite can test it.

export const FRAMES_ATTRIBUTE = 'opsvorn.exception.frames';

export interface StackFrame {
  kind: 'frame';
  function: string | null;
  file: string | null;
  line: number | null;
  /** 1-based. */
  column: number | null;
  module: string | null;
  inApp: boolean;
  /** Relative to the repository root, when the SDK knew it. */
  path: string | null;
  contextLine: string | null;
  preContext: string[];
  postContext: string[];
  /** `[name, repr]` in capture order; null when locals were not captured for this frame. */
  locals: Array<[string, string]> | null;
}

/** Frames the SDK left out to stay within its size budget (`{"omitted": n}`). */
export interface OmittedMarker {
  kind: 'omitted';
  count: number;
}

/**
 * Ends the frames of a chained exception (`{"chained": "cause", "exception": "KeyError: 'id'"}`):
 * the frames before it belong to `exception`, which was the direct cause (`cause`) of the exception
 * whose frames follow, or was being handled when it was raised (`context`).
 */
export interface ChainedMarker {
  kind: 'chained';
  relation: 'cause' | 'context';
  exception: string | null;
}

export type StackEntry = StackFrame | OmittedMarker | ChainedMarker;

const MAX_FRAMES = 500;
const MAX_TEXT = 2000;
const MAX_CONTEXT = 25;
const MAX_LOCALS = 200;

function text(v: unknown, max = MAX_TEXT): string | null {
  if (typeof v !== 'string') return null;
  return v.length > max ? `${v.slice(0, max)}…` : v;
}

function int(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function lines(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.slice(-MAX_CONTEXT).map((l) => text(l) ?? '');
}

function localsOf(v: unknown): Array<[string, string]> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Array<[string, string]> = [];
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (out.length >= MAX_LOCALS) break;
    let value: string;
    if (typeof raw === 'string') value = raw;
    else {
      try {
        value = JSON.stringify(raw) ?? String(raw);
      } catch {
        value = String(raw);
      }
    }
    out.push([k, text(value) ?? '']);
  }
  return out;
}

function entryOf(v: unknown): StackEntry | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const omitted = int(o.omitted);
  if (omitted) return { kind: 'omitted', count: omitted };
  if (typeof o.chained === 'string' && o.chained) return { kind: 'chained', relation: o.chained === 'cause' ? 'cause' : 'context', exception: text(o.exception, 1000) };
  const fn = text(o.function, 500);
  const file = text(o.file ?? o.filename, 1000);
  if (!fn && !file) return null;
  const inApp = o.in_app ?? o.inApp;
  return {
    kind: 'frame',
    function: fn,
    file,
    line: int(o.line ?? o.lineno),
    column: int(o.column ?? o.colno),
    module: text(o.module, 500),
    inApp: inApp === true,
    path: text(o.path, 1000),
    contextLine: text(o.context_line ?? o.contextLine),
    preContext: lines(o.pre_context ?? o.preContext),
    postContext: lines(o.post_context ?? o.postContext),
    locals: localsOf(o.locals ?? o.vars),
  };
}

/**
 * Parses `opsvorn.exception.frames`: a JSON array ordered outermost call first, where the last frame
 * raised the exception, with `omitted` and `chained` marker entries. Returns null for anything
 * malformed or without frames, so callers fall back to the raw stack trace.
 */
export function parseFrames(value: unknown): StackEntry[] | null {
  let data = value;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(data)) return null;
  let items: unknown[] = data;
  if (items.length > MAX_FRAMES) items = [...items.slice(0, 100), { omitted: items.length - MAX_FRAMES }, ...items.slice(-(MAX_FRAMES - 100))];
  const out: StackEntry[] = [];
  for (const item of items) {
    const e = entryOf(item);
    if (!e) continue;
    const prev = out[out.length - 1];
    if (e.kind === 'omitted' && prev?.kind === 'omitted') prev.count += e.count;
    // A chained marker closes the frames of a cause, so it needs frames before it.
    else if (e.kind !== 'chained' || (prev && prev.kind !== 'chained')) out.push(e);
  }
  while (out.length && out[out.length - 1]!.kind !== 'frame') out.pop();
  return out.some((e) => e.kind === 'frame') ? out : null;
}

/** The frame entries of a parsed list. */
export const framesOnly = (entries: readonly StackEntry[]): StackFrame[] => entries.filter((e): e is StackFrame => e.kind === 'frame');

/**
 * Frames of the span's latest exception event: the one the server turns into the error issue.
 * Null when that event has no structured frames.
 */
export function latestExceptionFrames(events: ReadonlyArray<{ name: string; attributes: Record<string, unknown> }>): StackEntry[] | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.name === 'exception') return parseFrames(e.attributes[FRAMES_ATTRIBUTE]);
  }
  return null;
}

export interface CodeOrigin {
  function: string | null;
  namespace: string | null;
  file: string | null;
  /** Relative to the repository root, when the SDK knew it. */
  path: string | null;
  line: number | null;
}

/**
 * The function that handled a request (`code.function`, `code.file.path`, `code.line.number`, and
 * the pre-1.26 `code.filepath` / `code.lineno` names), from span attributes.
 */
export function codeOriginOf(attrs: Record<string, unknown>): CodeOrigin | null {
  const fn = text(attrs['code.function'] ?? attrs['code.function.name'], 500);
  const file = text(attrs['code.file.path'] ?? attrs['code.filepath'], 1000);
  if (!fn && !file) return null;
  return {
    function: fn,
    namespace: text(attrs['code.namespace'], 500),
    file,
    path: text(attrs['opsvorn.code.path'], 1000),
    line: int(attrs['code.line.number'] ?? attrs['code.lineno']),
  };
}

/** Last path segment of a file name (forward or back slashes). */
export function baseName(file: string): string {
  const parts = file.split(/[\\/]/);
  return parts[parts.length - 1] || file;
}

const LIBRARY_DIRS = ['/site-packages/', '/dist-packages/', '/node_modules/'];

/** A file as people read it: library files from their package directory, stdlib files from `pythonX.Y/`. */
export function displayFile(file: string | null): string {
  if (!file) return '<unknown>';
  const f = file.replace(/\\/g, '/');
  for (const dir of LIBRARY_DIRS) {
    const at = f.lastIndexOf(dir);
    if (at >= 0 && at + dir.length < f.length) return f.slice(at + dir.length);
  }
  const stdlib = /\/lib\/(python\d+(\.\d+)?)\//.exec(f);
  if (stdlib) return f.slice(stdlib.index + 5);
  return f;
}

/** The package a library frame belongs to (`flask`, `werkzeug`, `@scope/pkg`), for summaries. */
export function packageOf(frame: Pick<StackFrame, 'module' | 'file'>): string | null {
  const shown = displayFile(frame.file);
  if (frame.file && shown !== frame.file.replace(/\\/g, '/')) {
    const [first, second] = shown.split('/');
    if (first?.startsWith('@') && second) return `${first}/${second}`;
    if (first?.startsWith('python') && second) return (second.endsWith('.py') ? second.slice(0, -3) : second) || null;
    if (first && shown.includes('/')) return first;
  }
  const top = frame.module?.split('.')[0];
  return top || null;
}
