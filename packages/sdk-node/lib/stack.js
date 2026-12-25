// @ts-check
'use strict';

// V8 stack parsing and the `opsvorn.exception.frames` JSON shared with sdk-python:
// an array ordered outermost call first (last = where thrown) of
// {function, file, line, column, module?, in_app, context_line?, pre_context?, post_context?}.

const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const SDK_DIR = path.resolve(__dirname, '..');
const SDK_PREFIXES = [path.join(SDK_DIR, 'lib') + path.sep, path.join(SDK_DIR, 'index.'), path.join(SDK_DIR, 'register.')];
const NODE_MODULES = `${path.sep}node_modules${path.sep}`;

// Same budget as sdk-python: the server keeps up to 32 KB for this key once it is one of its long
// attribute keys (sdk-python's change to derive.ts); older servers cut it at 4096 characters.
const MAX_FRAMES_JSON = 24 * 1024;
const CONTEXT_LINES = 2;
const CONTEXT_FRAMES = 5;
const MAX_LINE = 200;
const MAX_SOURCE_BYTES = 1024 * 1024;

/**
 * @typedef {object} Frame
 * @property {string} function
 * @property {string} file
 * @property {number} line
 * @property {number} [column]
 * @property {string} [module]
 * @property {boolean} in_app
 * @property {string} [path] in-app file relative to the source root (repository checkout), '/'-separated
 * @property {string} [context_line]
 * @property {string[]} [pre_context]
 * @property {string[]} [post_context]
 * @property {number} [omitted]
 */

let appRoot = process.cwd();
/** @type {string | undefined} */
let sourceRoot;

/** @param {string} root */
function setAppRoot(root) {
  appRoot = root;
}

/** Directory matching the repository root: in-app frames under it get a relative `path`. @param {string | undefined} root */
function setSourceRoot(root) {
  sourceRoot = root ? path.resolve(root) : undefined;
}

/** `file` relative to the source root, '/'-separated, when it is under it. @param {string} file */
function relativePath(file) {
  if (!sourceRoot || !file || !path.isAbsolute(file)) return undefined;
  const rel = path.relative(sourceRoot, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return path.sep === '/' ? rel : rel.split(path.sep).join('/');
}

/**
 * Parses one V8 stack line ("    at fn (file:1:2)"), or returns undefined for non-frame lines.
 * @param {string} raw
 * @returns {{ function: string, file: string, line: number, column?: number } | undefined}
 */
function parseLine(raw) {
  let s = raw.trim();
  if (!s.startsWith('at ')) return undefined;
  s = s.slice(3);
  if (s.startsWith('async ')) s = s.slice(6);
  let fn = '';
  let loc = s;
  const m = /^(.*?) \((.*)\)$/.exec(s);
  if (m) {
    fn = m[1];
    loc = m[2];
  }
  let file = loc;
  let line = 0;
  /** @type {number | undefined} */
  let column;
  const lc = /^(.*?):(\d+)(?::(\d+))?$/.exec(loc);
  if (lc) {
    file = lc[1];
    line = Number(lc[2]);
    if (lc[3] !== undefined) column = Number(lc[3]);
  }
  if (file.startsWith('file://')) {
    try {
      file = fileURLToPath(file);
    } catch {
      // keep the URL
    }
  }
  const out = { function: fn || '<anonymous>', file, line };
  return column === undefined ? out : { ...out, column };
}

/** @param {string} file */
function isInApp(file) {
  if (!file || file.startsWith('node:') || file.startsWith('internal/') || file === 'native' || file.startsWith('<')) return false;
  if (!path.isAbsolute(file)) return false;
  if (file.includes(NODE_MODULES) || file.includes('/node_modules/')) return false;
  for (const prefix of SDK_PREFIXES) if (file.startsWith(prefix)) return false;
  return true;
}

/** Package name for files under node_modules, the builtin id for node: frames. @param {string} file */
function moduleOf(file) {
  if (file.startsWith('node:')) return file.replace(/:\d+$/, '');
  const norm = file.split(path.sep).join('/');
  const i = norm.lastIndexOf('/node_modules/');
  if (i === -1) return undefined;
  const rest = norm.slice(i + 14).split('/');
  if (!rest[0]) return undefined;
  return rest[0].startsWith('@') && rest[1] ? `${rest[0]}/${rest[1]}` : rest[0];
}

/**
 * Frames of a V8 stack string, innermost first (the order V8 prints them).
 * @param {string} stack
 */
function parseStack(stack) {
  /** @type {Array<{ function: string, file: string, line: number, column?: number }>} */
  const out = [];
  for (const raw of stack.split('\n')) {
    const f = parseLine(raw);
    if (f) out.push(f);
  }
  return out;
}

/** @type {Map<string, string[] | null>} */
const sourceCache = new Map();
const SOURCE_CACHE_SIZE = 64;

/** @param {string} file @returns {string[] | null} */
function sourceLines(file) {
  const hit = sourceCache.get(file);
  if (hit !== undefined) {
    sourceCache.delete(file);
    sourceCache.set(file, hit);
    return hit;
  }
  /** @type {string[] | null} */
  let lines = null;
  try {
    const rel = path.relative(appRoot, file);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      const st = fs.statSync(file);
      if (st.isFile() && st.size < MAX_SOURCE_BYTES) lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    }
  } catch {
    lines = null;
  }
  sourceCache.set(file, lines);
  if (sourceCache.size > SOURCE_CACHE_SIZE) {
    const oldest = sourceCache.keys().next().value;
    if (oldest !== undefined) sourceCache.delete(oldest);
  }
  return lines;
}

/** @param {string} s */
function cut(s, max = MAX_LINE) {
  return s.length > max ? `${s.slice(0, max - 1)}\u2026` : s;
}

/**
 * Structured frames from a stack string, outermost first, with source context for up to five
 * innermost in-app frames.
 * @param {string} stack
 * @returns {Frame[]}
 */
function framesFromStack(stack) {
  const parsed = parseStack(stack);
  /** @type {Frame[]} */
  const frames = [];
  let contexts = 0;
  for (const p of parsed) {
    const inApp = isInApp(p.file);
    /** @type {Frame} */
    const frame = { function: p.function, file: p.file, line: p.line, in_app: inApp };
    if (p.column !== undefined) frame.column = p.column;
    const mod = moduleOf(p.file);
    if (mod) frame.module = mod;
    if (inApp) {
      const rel = relativePath(p.file);
      if (rel) frame.path = rel;
    }
    if (inApp && contexts < CONTEXT_FRAMES && p.line > 0) {
      const lines = sourceLines(p.file);
      if (lines && p.line <= lines.length) {
        contexts++;
        const i = p.line - 1;
        frame.context_line = cut(lines[i]);
        frame.pre_context = lines.slice(Math.max(0, i - CONTEXT_LINES), i).map((l) => cut(l));
        frame.post_context = lines.slice(i + 1, i + 1 + CONTEXT_LINES).map((l) => cut(l));
      }
    }
    frames.push(frame);
  }
  return frames.reverse();
}

/**
 * Shrinks frames step by step until the JSON fits `max` characters.
 * @param {Frame[]} frames outermost first
 * @param {number} [max]
 * @returns {string | undefined}
 */
function framesJson(frames, max = MAX_FRAMES_JSON) {
  if (!frames.length) return undefined;
  let json = JSON.stringify(frames);
  if (json.length <= max) return json;
  const n = frames.length;
  for (let level = 1; level <= 7; level++) {
    /** @type {Frame[]} */
    let out = frames.map((f, i) => {
      const g = { ...f };
      const inner = n - i; // 1 = where thrown
      if (level >= 1 && g.context_line !== undefined) {
        g.pre_context = (g.pre_context ?? []).slice(-1);
        g.post_context = (g.post_context ?? []).slice(0, 1);
      }
      if (level >= 2 && inner > 2) {
        delete g.context_line;
        delete g.pre_context;
        delete g.post_context;
      }
      if (level >= 3) {
        delete g.pre_context;
        delete g.post_context;
        if (g.context_line !== undefined) g.context_line = cut(g.context_line, 120);
      }
      if (level >= 4) delete g.context_line;
      if (level >= 5) g.function = cut(g.function, 80);
      return g;
    });
    if (level >= 6) {
      const keep = level === 6 ? 16 : 8;
      if (out.length > keep) out = [{ function: '', file: '', line: 0, in_app: false, omitted: out.length - keep }, ...out.slice(-keep)];
    }
    json = JSON.stringify(out);
    if (json.length <= max) return json;
  }
  // Pathological paths: keep only the innermost frame.
  const last = frames[n - 1];
  json = JSON.stringify([{ function: cut(last.function, 80), file: cut(last.file, 400), line: last.line, in_app: last.in_app }]);
  return json.length <= max ? json : undefined;
}

/** @type {Map<string, string | undefined>} */
const jsonCache = new Map();

/**
 * Cached `opsvorn.exception.frames` value for a stack string.
 * @param {string} stack
 */
function framesAttribute(stack) {
  if (jsonCache.has(stack)) return jsonCache.get(stack);
  let value;
  try {
    value = framesJson(framesFromStack(stack));
  } catch {
    value = undefined;
  }
  jsonCache.set(stack, value);
  if (jsonCache.size > 256) {
    const oldest = jsonCache.keys().next().value;
    if (oldest !== undefined) jsonCache.delete(oldest);
  }
  return value;
}

/**
 * The first in-app frame of the current call stack (code origin for routes).
 * @returns {{ function: string, file: string, line: number, column?: number } | undefined}
 */
function callerInApp() {
  const holder = { stack: '' };
  const limit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 30;
    Error.captureStackTrace(holder, callerInApp);
  } finally {
    Error.stackTraceLimit = limit;
  }
  for (const f of parseStack(String(holder.stack))) {
    if (isInApp(f.file)) return f;
  }
  return undefined;
}

/** @param {unknown} err */
function errorType(err) {
  if (err === null) return 'null';
  if (typeof err === 'object') {
    const e = /** @type {any} */ (err);
    const name = typeof e.name === 'string' ? e.name : '';
    const ctor = e.constructor && typeof e.constructor.name === 'string' ? e.constructor.name : '';
    if (name && name !== 'Error') return name;
    if (ctor && ctor !== 'Object' && ctor !== 'Error') return ctor;
    return name || (err instanceof Error ? 'Error' : ctor || 'Object');
  }
  return typeof err;
}

/** @param {unknown} err */
function errorMessage(err) {
  if (err && typeof err === 'object' && typeof (/** @type {any} */ (err).message) === 'string') return /** @type {any} */ (err).message;
  if (typeof err === 'string') return err;
  try {
    const s = JSON.stringify(err);
    if (typeof s === 'string') return s.length > 1000 ? `${s.slice(0, 999)}\u2026` : s;
  } catch {
    // fall through
  }
  return String(err);
}

/**
 * Stack text including up to three `cause` levels.
 * @param {unknown} err
 */
function errorStack(err) {
  if (!err || typeof err !== 'object') return undefined;
  let stack = typeof (/** @type {any} */ (err).stack) === 'string' ? /** @type {string} */ (/** @type {any} */ (err).stack) : undefined;
  if (!stack) return undefined;
  let cause = /** @type {any} */ (err).cause;
  for (let depth = 0; depth < 3 && cause && typeof cause === 'object'; depth++) {
    const s = typeof cause.stack === 'string' ? cause.stack : `${errorType(cause)}: ${errorMessage(cause)}`;
    stack += `\nCaused by: ${s}`;
    cause = cause.cause;
  }
  return stack;
}

/** The thrower's own stack lines (without chained causes) for frames. @param {unknown} err */
function ownStack(err) {
  if (!err || typeof err !== 'object') return undefined;
  const s = /** @type {any} */ (err).stack;
  return typeof s === 'string' ? s : undefined;
}

module.exports = {
  parseLine,
  parseStack,
  framesFromStack,
  framesJson,
  framesAttribute,
  callerInApp,
  isInApp,
  moduleOf,
  setAppRoot,
  setSourceRoot,
  relativePath,
  errorType,
  errorMessage,
  errorStack,
  ownStack,
  MAX_FRAMES_JSON,
};
