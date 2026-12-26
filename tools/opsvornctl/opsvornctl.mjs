#!/usr/bin/env node
// opsvornctl: configuration as code for Opsvorn.
// One file, no dependencies, Node 18 or newer. Run `opsvornctl help` or read tools/opsvornctl/README.md.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { hostname, homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

// These settings were called VIGIL_* before; the old names still work.
for (const [name, value] of Object.entries(process.env)) if (name.startsWith('VIGIL_')) process.env[`OPSVORN_${name.slice(6)}`] ??= value;

export const VERSION = '0.2.0';
const HERE = dirname(fileURLToPath(import.meta.url));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONFIG_FILE_RE = /\.(ya?ml|json)$/i;
const MAX_FILES = 5000;

// ---------------------------------------------------------------- output

export class CliError extends Error {
  constructor(message, code = 1, hint) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}
const fail = (message, hint, code = 1) => {
  throw new CliError(message, code, hint);
};

let useColor = false;
const paint = (open) => (s) => (useColor ? `\x1b[${open}m${s}\x1b[0m` : String(s));
const c = { red: paint(31), green: paint(32), yellow: paint(33), blue: paint(34), magenta: paint(35), cyan: paint(36), dim: paint(2), bold: paint(1) };
function setupColor(flag) {
  if (flag === false || (process.env.NO_COLOR ?? '') !== '') useColor = false;
  else if (flag === true || (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0')) useColor = true;
  else useColor = !!process.stdout.isTTY;
}
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
const out = (s = '') => process.stdout.write(`${s}\n`);
const note = (s = '') => process.stderr.write(`${s}\n`);
const warn = (s) => note(`${c.yellow('warning:')} ${s}`);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function table(headers, rows) {
  if (!rows.length) return '';
  const all = [headers, ...rows].map((r) => r.map((x) => (x === null || x === undefined || x === '' ? '-' : String(x))));
  const widths = headers.map((_, i) => Math.max(...all.map((r) => stripAnsi(r[i]).length)));
  return all
    .map((r, ri) => {
      const line = r
        .map((x, i) => (i === r.length - 1 ? x : x + ' '.repeat(widths[i] - stripAnsi(x).length)))
        .join('  ')
        .replace(/\s+$/, '');
      return ri === 0 ? c.bold(line) : line;
    })
    .join('\n');
}

function ago(iso) {
  if (!iso) return 'never';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return String(iso);
  const s = Math.round((Date.now() - t) / 1000);
  const span = (x) => (x < 60 ? `${x}s` : x < 3600 ? `${Math.floor(x / 60)}m` : x < 86400 ? `${Math.floor(x / 3600)}h` : `${Math.floor(x / 86400)}d`);
  return s >= 0 ? `${span(s)} ago` : `in ${span(-s)}`;
}

const json = (v) => JSON.stringify(v, null, 2);

// ---------------------------------------------------------------- arguments

const camel = (s) => s.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());

/** Parses flags anywhere in argv. Types: boolean (with --no-x), string, list (repeatable, comma lists allowed). */
export function parseArgs(argv, spec) {
  const opts = {};
  const positionals = [];
  const shorts = new Map(Object.entries(spec).flatMap(([name, s]) => (s.short ? [[s.short, name]] : [])));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-' || !a.startsWith('-') || /^-\d/.test(a)) {
      positionals.push(a);
      continue;
    }
    let name;
    let value;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      value = eq > 0 ? a.slice(eq + 1) : undefined;
    } else {
      name = shorts.get(a[1]);
      if (!name) fail(`Unknown option ${a}`, 'Run "opsvornctl help" for the list of options');
      const rest = a.slice(2);
      if (rest) value = rest.startsWith('=') ? rest.slice(1) : rest;
    }
    let s = spec[name];
    let negated = false;
    if (!s && name.startsWith('no-') && spec[name.slice(3)]?.type === 'boolean') {
      s = spec[name.slice(3)];
      name = name.slice(3);
      negated = true;
    }
    if (!s) fail(`Unknown option --${name}`, 'Run "opsvornctl help <command>" for the options of a command');
    const key = camel(name);
    if (s.type === 'boolean') {
      if (value === undefined) opts[key] = !negated;
      else if (/^(true|1|yes)$/i.test(value)) opts[key] = !negated;
      else if (/^(false|0|no)$/i.test(value)) opts[key] = negated;
      else fail(`--${name} does not take a value`);
      continue;
    }
    if (negated) fail(`Unknown option --no-${name}`);
    if (value === undefined) {
      if (i + 1 >= argv.length) fail(`Option --${name} needs a value`);
      value = argv[++i];
    }
    if (s.type === 'list') (opts[key] ??= []).push(value);
    else opts[key] = value;
  }
  return { opts, positionals };
}

const csvList = (values) => (values ?? []).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);

// ---------------------------------------------------------------- profiles

export function configPath(g = {}) {
  if (g.config) return resolve(g.config);
  if (process.env.OPSVORN_CONFIG) return resolve(process.env.OPSVORN_CONFIG);
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'opsvorn', 'config.json');
}

function loadConfig(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { current: null, profiles: {} };
    fail(`Cannot read ${path}: ${err.message}`);
  }
  try {
    const cfg = JSON.parse(raw);
    return { current: typeof cfg.current === 'string' ? cfg.current : null, profiles: cfg.profiles && typeof cfg.profiles === 'object' ? cfg.profiles : {} };
  } catch (err) {
    fail(`${path} is not valid JSON: ${err.message}`, 'Fix or delete the file, then run "opsvornctl login" again');
  }
}

/** Writes the config with owner-only permissions (it holds API tokens). */
function saveConfig(path, cfg) {
  const dir = dirname(path);
  const created = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created) chmodSafe(dir, 0o700);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${json(cfg)}\n`, { mode: 0o600 });
  chmodSafe(tmp, 0o600);
  renameSync(tmp, path);
  chmodSafe(path, 0o600);
}
function chmodSafe(path, mode) {
  try {
    chmodSync(path, mode);
  } catch {
    /* not supported on this file system */
  }
}

export function normalizeUrl(raw) {
  if (!raw) return null;
  let u = String(raw).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(u)) fail(`Invalid server URL "${raw}"`, 'Use the full address, e.g. https://opsvorn.example.com');
  u = u.replace(/\/api\/v1$/i, '');
  try {
    new URL(u);
  } catch {
    fail(`Invalid server URL "${raw}"`);
  }
  return u;
}

/** Server URL and token: flags, then environment variables, then the profile. */
function connection(g, { requireToken = true } = {}) {
  const path = configPath(g);
  const cfg = loadConfig(path);
  const explicit = g.profile || process.env.OPSVORN_PROFILE;
  const profileName = explicit || cfg.current || 'default';
  const profile = cfg.profiles[profileName] ?? null;
  const urlOverride = g.url || process.env.OPSVORN_URL;
  if (explicit && !profile && !urlOverride) fail(`Profile "${profileName}" does not exist`, 'List profiles with "opsvornctl profiles"');
  const url = normalizeUrl(urlOverride || profile?.url);
  if (!url) fail('No Opsvorn server configured', 'Run "opsvornctl login --url https://opsvorn.example.com" or set OPSVORN_URL');
  // A profile token is only sent to the server it was issued by.
  const profileToken = profile?.token && normalizeUrl(profile.url) === url ? profile.token : undefined;
  const token = g.token || process.env.OPSVORN_TOKEN || profileToken;
  if (requireToken && !token) fail(`Not logged in to ${url}`, 'Run "opsvornctl login", or set OPSVORN_TOKEN to an API key (Profile → API keys)');
  return { url, token, profileName, profile, configPath: path, cfg };
}

// ---------------------------------------------------------------- HTTP

export class Client {
  constructor({ url, token, timeoutSeconds = 120, debug = false }) {
    this.url = url;
    this.token = token;
    this.cookie = null;
    this.timeoutMs = Math.max(1, Number(timeoutSeconds) || 120) * 1000;
    this.debug = debug;
  }

  async request(method, path, { body, type = 'application/json', query, raw = false, headers = {}, intake = false } = {}) {
    let target = `${this.url}${intake ? '/intake' : '/api'}/v1${path}`;
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '' && v !== false) qs.set(k, String(v));
      const s = qs.toString();
      if (s) target += `${target.includes('?') ? '&' : '?'}${s}`;
    }
    const h = { accept: 'application/json', 'user-agent': `opsvornctl/${VERSION}`, 'x-opsvorn-client': `opsvornctl/${VERSION}`, ...headers };
    if (this.token) h.authorization = `Bearer ${this.token}`;
    if (this.cookie) h.cookie = this.cookie;
    let payload;
    if (body !== undefined) {
      h['content-type'] = type;
      payload = type === 'application/json' ? JSON.stringify(body) : body;
      if (intake) {
        h['content-encoding'] = 'gzip';
        payload = gzipSync(payload);
      }
    }
    if (this.debug) note(c.dim(`> ${method} ${target}${payload ? ` (${payload.length} bytes)` : ''}`));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      let res;
      try {
        res = await fetch(target, { method, headers: h, body: payload, signal: ac.signal });
      } catch (err) {
        if (ac.signal.aborted) fail(`${method} ${path} timed out after ${this.timeoutMs / 1000}s`, 'Raise the limit with --timeout SECONDS');
        fail(`Cannot reach ${this.url}: ${causeOf(err)}`, 'Check --url (or OPSVORN_URL) and that the server is running');
      }
      if (this.debug) note(c.dim(`< ${res.status} ${res.statusText}`));
      const setCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
      if (setCookie.length) this.lastSetCookie = setCookie;
      if (!res.ok) throw await httpError(res, method, path);
      if (raw) return { res, body: Buffer.from(await res.arrayBuffer()) };
      const text = await res.text();
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  get(path, query) {
    return this.request('GET', path, { query });
  }
  post(path, body, query) {
    return this.request('POST', path, { body: body ?? {}, query });
  }
  put(path, body) {
    return this.request('PUT', path, { body });
  }
  delete(path, query) {
    return this.request('DELETE', path, { query });
  }
}

function causeOf(err) {
  const cause = err?.cause;
  if (cause?.code === 'ECONNREFUSED') return 'connection refused';
  if (cause?.code === 'ENOTFOUND') return `unknown host ${cause.hostname ?? ''}`.trim();
  if (cause?.code) return `${cause.code}${cause.message ? ` (${cause.message})` : ''}`;
  return err?.message ?? String(err);
}

async function httpError(res, method, path) {
  const text = await res.text().catch(() => '');
  let message = `${res.status} ${res.statusText}`.trim();
  try {
    const j = JSON.parse(text);
    if (j && j.error) message = typeof j.error === 'string' ? j.error : JSON.stringify(j.error);
    else if (j && j.message) message = String(j.message);
  } catch {
    if (text && text.length < 300 && !/<html/i.test(text)) message = text.trim() || message;
  }
  const hints = {
    401: 'Run "opsvornctl login" (the API key may have been revoked or the session expired)',
    403: 'Your role does not allow this; ask an Opsvorn admin',
    413: 'The request is too large; split the configuration into smaller sets',
  };
  const e = new CliError(message, 1, hints[res.status]);
  e.status = res.status;
  e.request = `${method} ${path}`;
  return e;
}

// ---------------------------------------------------------------- input files

async function readStdin() {
  if (process.stdin.isTTY) fail('Expected input on stdin', 'Pipe the content in, e.g. cat file | opsvornctl …');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function walkDir(dir, outList, match, hidden = false) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    fail(`Cannot read ${dir}: ${err.message}`);
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if ((e.name.startsWith('.') && !(hidden && e.isFile())) || e.name === 'node_modules') continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walkDir(full, outList, match, hidden);
    else if (e.isFile() && match(e.name)) {
      outList.push(full);
      if (outList.length > MAX_FILES) fail(`More than ${MAX_FILES} files under ${dir}`);
    }
  }
}

/** Path shown in plans and recorded with applied resources: relative to the working directory when possible. */
function displayPath(abs, root) {
  const rel = relative(process.cwd(), abs);
  let p = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : relative(root, abs) || basename(abs);
  p = p.split(sep).join('/');
  // The server ignores hidden paths (".opsvorn/…"), so the segments are made visible.
  return p
    .split('/')
    .map((s) => s.replace(/^\.+/, '') || '_')
    .join('/');
}

/**
 * Reads files and directories (recursively: *.yaml, *.yml, *.json; hidden entries and node_modules are skipped).
 * "-" reads stdin.
 */
export async function collectFiles(paths, { match = (n) => CONFIG_FILE_RE.test(n), forceExt = true, hidden = false, what = 'configuration files (*.yaml, *.yml, *.json)' } = {}) {
  if (!paths.length) fail('No files given', 'Pass files or directories with -f (use - for stdin)');
  const files = [];
  const seen = new Set();
  const add = (abs, root) => {
    const real = realpathSafe(abs);
    if (seen.has(real)) return;
    seen.add(real);
    let path = displayPath(abs, root);
    if (forceExt && !CONFIG_FILE_RE.test(path)) path = `${path}.yaml`;
    files.push({ path, abs, content: readFileSync(abs, 'utf8').replace(/^\uFEFF/, '') });
  };
  for (const p of paths) {
    if (p === '-') {
      files.push({ path: 'stdin.yaml', abs: null, content: (await readStdin()).replace(/^\uFEFF/, '') });
      continue;
    }
    const abs = resolve(p);
    let st;
    try {
      st = statSync(abs);
    } catch {
      fail(`${p} does not exist`);
    }
    if (st.isDirectory()) {
      const list = [];
      walkDir(abs, list, match, hidden);
      if (!list.length) warn(`no ${what} under ${p}`);
      for (const f of list) add(f, abs);
    } else add(abs, dirname(abs));
  }
  if (files.length > MAX_FILES) fail(`More than ${MAX_FILES} files`);
  return files;
}

function realpathSafe(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// ---------------------------------------------------------------- envRef values and run metadata

const ENV_REF_RE = /["']?envRef["']?\s*:\s*["']?([A-Za-z_][A-Za-z0-9_.-]*)/g;

export function envRefNames(files) {
  const names = new Set();
  for (const f of files) for (const m of f.content.matchAll(ENV_REF_RE)) names.add(m[1]);
  return [...names].sort();
}

/** Parses KEY=VALUE lines (dotenv style) or a JSON object of strings. */
export function parseVarFile(text, file = 'vars') {
  if (/\.json$/i.test(file)) {
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (err) {
      fail(`${file}: ${err.message}`);
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail(`${file} must hold a JSON object`);
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  }
  const vars = {};
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(t);
    if (!m) fail(`${file}:${i + 1}: expected NAME=VALUE`);
    let v = m[2];
    if (/^"(?:[^"\\]|\\.)*"$/.test(v)) v = v.slice(1, -1).replace(/\\(.)/g, (_, ch) => ({ n: '\n', t: '\t', r: '\r' })[ch] ?? ch);
    else if (/^'[^']*'$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    vars[m[1]] = v;
  });
  return vars;
}

/**
 * Values for `envRef` references: process environment (only names the files reference),
 * then OPSVORN_VAR_<NAME>, then --var-file, then --var NAME=VALUE.
 */
export function collectEnv(files, o = {}) {
  const names = envRefNames(files);
  const env = {};
  for (const n of names) if (process.env[n] !== undefined) env[n] = process.env[n];
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('OPSVORN_VAR_') && k.length > 12 && v !== undefined) env[k.slice(12)] = v;
  for (const f of o.varFile ?? []) {
    let text;
    try {
      text = readFileSync(f, 'utf8');
    } catch (err) {
      fail(`Cannot read ${f}: ${err.message}`);
    }
    Object.assign(env, parseVarFile(text, f));
  }
  for (const kv of o.var ?? []) {
    const i = kv.indexOf('=');
    if (i <= 0) fail(`--var expects NAME=VALUE (got "${kv}")`);
    env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return { env, names, missing: names.filter((n) => !(n in env)) };
}

/** Opt-in ${VAR} and ${VAR:-default} substitution in file contents (--expand-env). */
export function expandEnv(files, env) {
  const missing = new Set();
  const lookup = (name) => env[name] ?? process.env[name];
  const outFiles = files.map((f) => ({
    ...f,
    content: f.content.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (m, name, def) => {
      if (m === '$$') return '$';
      const v = lookup(name);
      if (v !== undefined && v !== '') return v;
      if (def !== undefined) return def;
      missing.add(name);
      return m;
    }),
  }));
  if (missing.size) fail(`--expand-env: ${[...missing].join(', ')} ${missing.size === 1 ? 'is' : 'are'} not set`);
  return outFiles;
}

const clip = (s, n) => (s === undefined || s === null ? undefined : String(s).slice(0, n));

/** Commit metadata for the plan history (flags, then CI variables). */
export function runMeta(o = {}) {
  const e = process.env;
  const commit = o.commit ?? e.OPSVORN_COMMIT ?? e.GITHUB_SHA ?? e.CI_COMMIT_SHA;
  const ref = o.ref ?? e.OPSVORN_REF ?? (e.GITHUB_HEAD_REF || e.GITHUB_REF_NAME || undefined) ?? e.CI_COMMIT_REF_NAME;
  const message = o.message ?? e.OPSVORN_COMMIT_MESSAGE ?? e.CI_COMMIT_TITLE;
  const author = o.author ?? e.OPSVORN_COMMIT_AUTHOR ?? e.GITHUB_ACTOR ?? e.GITLAB_USER_LOGIN;
  const meta = {};
  if (commit) meta.commit = clip(commit, 200);
  if (ref) meta.ref = clip(ref, 500);
  if (message) meta.commitMessage = clip(message, 5000);
  if (author) meta.commitAuthor = clip(author, 500);
  return meta;
}

// ---------------------------------------------------------------- YAML (the subset configuration files use)

export class YamlError extends Error {
  constructor(message, line) {
    super(message);
    this.line = line;
  }
}

const setKey = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
const hasKey = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isSeqItem = (t) => t === '-' || t.startsWith('- ');
const stripComment = (s) => {
  const m = /(^|\s)#/.exec(s);
  return m ? s.slice(0, m.index) : s;
};

/** YAML 1.2 core schema: yes/no/on/off stay strings. */
export function resolvePlain(s) {
  if (s === '' || s === '~' || /^(null|Null|NULL)$/.test(s)) return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (/^[-+]?[0-9]+$/.test(s)) return Number(s);
  if (/^0o[0-7]+$/.test(s)) return parseInt(s.slice(2), 8);
  if (/^0x[0-9a-fA-F]+$/.test(s)) return parseInt(s.slice(2), 16);
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(s)) return Number(s);
  if (/^[-+]?\.(inf|Inf|INF)$/.test(s)) return s.startsWith('-') ? -Infinity : Infinity;
  if (/^\.(nan|NaN|NAN)$/.test(s)) return NaN;
  return s;
}

const ESCAPES = { 0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029' };

function unescapeDouble(s, n) {
  return s.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[\s\S])/g, (_, e) => {
    if (e.length > 1) return String.fromCodePoint(parseInt(e.slice(1), 16));
    if (hasKey(ESCAPES, e)) return ESCAPES[e];
    throw new YamlError(`invalid escape sequence \\${e}`, n + 1);
  });
}

function findQuoteEnd(s, start) {
  const q = s[start];
  for (let i = start + 1; i < s.length; i++) {
    if (q === '"' && s[i] === '\\') {
      i++;
      continue;
    }
    if (s[i] === q) {
      if (q === "'" && s[i + 1] === "'") {
        i++;
        continue;
      }
      return i;
    }
  }
  return -1;
}

/** Line folding of a quoted scalar that spans lines (a line break becomes a space, an empty line a newline). */
function foldQuoted(body, double) {
  const parts = body.split('\n');
  if (parts.length === 1) return body;
  let s = parts[0].replace(/[ \t]+$/, '');
  let blanks = 0;
  for (let k = 1; k < parts.length; k++) {
    const last = k === parts.length - 1;
    const line = last ? parts[k].replace(/^[ \t]+/, '') : parts[k].trim();
    if (line === '' && !last) {
      blanks++;
      continue;
    }
    if (double && /(^|[^\\])(\\\\)*\\$/.test(s)) s = s.slice(0, -1) + '\n'.repeat(blanks);
    else s += blanks ? '\n'.repeat(blanks) : ' ';
    s += line;
    blanks = 0;
  }
  return s;
}

function foldBlock(lines) {
  let s = '';
  let prevMore = false;
  let blanks = 0;
  let first = true;
  for (const line of lines) {
    if (line === '') {
      blanks++;
      continue;
    }
    const more = line[0] === ' ' || line[0] === '\t';
    if (first) s += '\n'.repeat(blanks) + line;
    else if (more || prevMore) s += `\n${'\n'.repeat(blanks)}${line}`;
    else s += (blanks ? '\n'.repeat(blanks) : ' ') + line;
    blanks = 0;
    prevMore = more;
    first = false;
  }
  return s;
}

/** Whether a flow collection that starts the text is closed (quotes and comments respected). */
function flowBalanced(s) {
  let depth = 0;
  let prev = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if ((ch === '"' || ch === "'") && (prev === '' || '[{,:'.includes(prev))) {
      const e = findQuoteEnd(s, i);
      if (e < 0) return false;
      i = e;
      prev = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth <= 0) return true;
    }
    if (!/\s/.test(ch)) prev = ch;
  }
  return false;
}

/** `key: rest` when the line is a mapping entry. */
function splitKey(t, n) {
  if (t[0] === '"' || t[0] === "'") {
    const close = findQuoteEnd(t, 0);
    if (close < 0) return null;
    const m = /^[ \t]*:(?=\s|$)/.exec(t.slice(close + 1));
    if (!m) return null;
    const inner = t.slice(1, close);
    return { key: t[0] === '"' ? unescapeDouble(inner, n) : inner.replace(/''/g, "'"), rest: t.slice(close + 1 + m[0].length) };
  }
  if ('[{#|>*&!?%@`,'.includes(t[0]) || isSeqItem(t)) return null;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '#' && i > 0 && /\s/.test(t[i - 1])) return null;
    if (t[i] === ':' && (i + 1 === t.length || t[i + 1] === ' ' || t[i + 1] === '\t')) {
      const key = t.slice(0, i).trim();
      return key ? { key, rest: t.slice(i + 1) } : null;
    }
  }
  return null;
}

function applyTag(tag, v, n) {
  switch (tag) {
    case '!!str':
      return v === null ? '' : typeof v === 'object' ? v : String(v);
    case '!!int':
    case '!!float': {
      const x = typeof v === 'number' ? v : Number(v);
      if (Number.isNaN(x) && tag === '!!int') throw new YamlError(`"${v}" is not an integer`, n + 1);
      return x;
    }
    case '!!bool':
      if (v === true || v === 'true') return true;
      if (v === false || v === 'false') return false;
      throw new YamlError(`"${v}" is not a boolean`, n + 1);
    case '!!null':
      return null;
    default:
      return v;
  }
}

class FlowParser {
  constructor(src, n, anchors) {
    this.s = src;
    this.p = 0;
    this.n = n;
    this.anchors = anchors;
  }
  err(msg) {
    return new YamlError(msg, this.n + this.s.slice(0, this.p).split('\n').length);
  }
  ws() {
    for (;;) {
      while (this.p < this.s.length && /\s/.test(this.s[this.p])) this.p++;
      if (this.s[this.p] === '#' && (this.p === 0 || /\s/.test(this.s[this.p - 1]))) {
        while (this.p < this.s.length && this.s[this.p] !== '\n') this.p++;
        continue;
      }
      return;
    }
  }
  done() {
    return this.p >= this.s.length;
  }
  value() {
    this.ws();
    let anchor = null;
    let tag = null;
    for (;;) {
      const m = /^(&[^\s,[\]{}]+|![^\s,[\]{}]*)\s*/.exec(this.s.slice(this.p));
      if (!m) break;
      if (m[1][0] === '&') anchor = m[1].slice(1);
      else tag = m[1];
      this.p += m[0].length;
    }
    const ch = this.s[this.p];
    let v;
    if (ch === '[') v = this.seq();
    else if (ch === '{') v = this.map();
    else if (ch === '"' || ch === "'") v = this.quoted();
    else if (ch === '*') {
      const m = /^\*([^\s,[\]{}]+)/.exec(this.s.slice(this.p));
      if (!m || !this.anchors.has(m[1])) throw this.err(`unknown alias ${m ? m[0] : '*'}`);
      this.p += m[0].length;
      v = this.anchors.get(m[1]);
    } else v = this.plain(tag !== '!!str');
    if (tag) v = applyTag(tag, v, this.n);
    if (anchor) this.anchors.set(anchor, v);
    return v;
  }
  valueOrNull() {
    this.ws();
    const ch = this.s[this.p];
    return ch === ',' || ch === '}' || ch === ']' || ch === undefined ? null : this.value();
  }
  quoted() {
    const q = this.s[this.p];
    const close = findQuoteEnd(this.s, this.p);
    if (close < 0) throw this.err('unterminated quoted string');
    const body = foldQuoted(this.s.slice(this.p + 1, close), q === '"');
    this.p = close + 1;
    return q === '"' ? unescapeDouble(body, this.n) : body.replace(/''/g, "'");
  }
  plain(resolveIt = true) {
    const start = this.p;
    while (this.p < this.s.length) {
      const ch = this.s[this.p];
      if (',[]{}'.includes(ch)) break;
      if (ch === ':' && (this.p + 1 >= this.s.length || /[\s,[\]{}]/.test(this.s[this.p + 1]))) break;
      if (ch === '#' && this.p > start && /\s/.test(this.s[this.p - 1])) break;
      this.p++;
    }
    const raw = this.s.slice(start, this.p).replace(/\s*\n\s*/g, ' ').trim();
    if (!raw) throw this.err('expected a value');
    return resolveIt ? resolvePlain(raw) : raw;
  }
  key() {
    this.ws();
    const ch = this.s[this.p];
    if (ch === '"' || ch === "'") return this.quoted();
    return String(this.plain(false));
  }
  seq() {
    this.p++;
    const arr = [];
    for (;;) {
      this.ws();
      if (this.s[this.p] === ']') {
        this.p++;
        return arr;
      }
      if (this.done()) throw this.err('unterminated flow sequence');
      const v = this.value();
      this.ws();
      if (this.s[this.p] === ':') {
        this.p++;
        arr.push(setKey({}, String(v), this.valueOrNull()));
        this.ws();
      } else arr.push(v);
      if (this.s[this.p] === ',') this.p++;
      else if (this.s[this.p] !== ']') throw this.err('expected "," or "]" in a flow sequence');
    }
  }
  map() {
    this.p++;
    const obj = {};
    for (;;) {
      this.ws();
      if (this.s[this.p] === '}') {
        this.p++;
        return obj;
      }
      if (this.done()) throw this.err('unterminated flow mapping');
      const k = this.key();
      this.ws();
      let v = null;
      if (this.s[this.p] === ':') {
        this.p++;
        v = this.valueOrNull();
      }
      if (hasKey(obj, k)) throw this.err(`duplicate key "${k}"`);
      setKey(obj, k, v);
      this.ws();
      if (this.s[this.p] === ',') this.p++;
      else if (this.s[this.p] !== '}') throw this.err('expected "," or "}" in a flow mapping');
    }
  }
}

class BlockParser {
  constructor(lines, start, end) {
    this.lines = lines;
    this.i = start;
    this.end = end;
    this.anchors = new Map();
  }

  /** The next line with content (blank lines, comments and directives are skipped). */
  peek() {
    while (this.i < this.end) {
      const m = /^( *)(.*)$/.exec(this.lines[this.i]);
      const rest = m[2];
      const t = rest.trim();
      if (t === '' || t.startsWith('#') || (m[1].length === 0 && rest.startsWith('%'))) {
        this.i++;
        continue;
      }
      if (rest[0] === '\t') throw new YamlError('tabs are not allowed for indentation', this.i + 1);
      return { n: this.i, indent: m[1].length, text: rest.replace(/\s+$/, '') };
    }
    return null;
  }

  node(parentIndent) {
    const ln = this.peek();
    return ln && ln.indent > parentIndent ? this.nodeAt(ln, parentIndent) : null;
  }

  nodeAt(ln, parentIndent) {
    if (isSeqItem(ln.text)) return this.seq(ln.indent);
    if (/^\?(\s|$)/.test(ln.text)) throw new YamlError('complex mapping keys ("? ") are not supported offline (use --online)', ln.n + 1);
    if (splitKey(ln.text, ln.n)) return this.map(ln.indent);
    this.i = ln.n + 1;
    return this.value(ln.text, parentIndent, ln.n, false);
  }

  map(indent) {
    const obj = {};
    for (;;) {
      const ln = this.peek();
      if (!ln || ln.indent < indent) break;
      if (ln.indent > indent) throw new YamlError('bad indentation of a mapping entry', ln.n + 1);
      if (isSeqItem(ln.text)) break;
      const kv = splitKey(ln.text, ln.n);
      if (!kv) throw new YamlError(/^\?(\s|$)/.test(ln.text) ? 'complex mapping keys ("? ") are not supported offline (use --online)' : 'expected "key: value"', ln.n + 1);
      this.i = ln.n + 1;
      if (hasKey(obj, kv.key)) throw new YamlError(`duplicate key "${kv.key}"`, ln.n + 1);
      setKey(obj, kv.key, this.value(kv.rest, indent, ln.n, true));
    }
    return obj;
  }

  seq(indent) {
    const arr = [];
    for (;;) {
      const ln = this.peek();
      if (!ln || ln.indent < indent) break;
      if (ln.indent > indent) throw new YamlError('bad indentation of a sequence entry', ln.n + 1);
      if (!isSeqItem(ln.text)) break;
      const after = ln.text.slice(1);
      const content = after.replace(/^ +/, '');
      if (content === '' || content.startsWith('#')) {
        this.i = ln.n + 1;
        arr.push(this.node(indent));
        continue;
      }
      const col = indent + 1 + (after.length - content.length);
      if (isSeqItem(content) || splitKey(content, ln.n)) {
        // "- key: value" / "- - item": the rest of the line starts a nested block at its own column.
        this.lines[ln.n] = ' '.repeat(col) + content;
        arr.push(this.nodeAt({ n: ln.n, indent: col, text: content }, indent));
        continue;
      }
      this.i = ln.n + 1;
      arr.push(this.value(content, indent, ln.n, false));
    }
    return arr;
  }

  /** A value after "key:" or "- " (or a whole scalar node); continuation lines must be indented past `indent`. */
  value(rest, indent, n, inMap) {
    let s = rest.replace(/^\s+/, '');
    let anchor = null;
    let tag = null;
    for (;;) {
      const m = /^(&[^\s,[\]{}]+|!<[^>]*>|![^\s,[\]{}]*)(\s+|$)/.exec(s);
      if (!m) break;
      if (m[1][0] === '&') anchor = m[1].slice(1);
      else tag = m[1];
      s = s.slice(m[0].length);
    }
    let v;
    if (s === '' || s.startsWith('#')) {
      const ln = this.peek();
      if (ln && ln.indent > indent) v = this.nodeAt(ln, indent);
      else if (ln && inMap && ln.indent === indent && isSeqItem(ln.text)) v = this.seq(indent);
      else v = null;
    } else if (s[0] === '|' || s[0] === '>') v = this.blockScalar(s, indent, n);
    else if (s[0] === '*') {
      const m = /^\*([^\s,[\]{}]+)\s*(#.*)?$/.exec(s);
      if (!m) throw new YamlError(`invalid alias "${s}"`, n + 1);
      if (!this.anchors.has(m[1])) throw new YamlError(`unknown alias *${m[1]}`, n + 1);
      v = this.anchors.get(m[1]);
    } else v = this.inline(s, indent, n, tag !== '!!str');
    if (tag) v = applyTag(tag, v, n);
    if (anchor) this.anchors.set(anchor, v);
    return v;
  }

  inline(text, indent, n, resolveIt) {
    const ch = text[0];
    if (ch === '"' || ch === "'") {
      let src = text;
      let close = findQuoteEnd(src, 0);
      while (close < 0) {
        if (this.i >= this.end) throw new YamlError('unterminated quoted string', n + 1);
        src += `\n${this.lines[this.i++]}`;
        close = findQuoteEnd(src, 0);
      }
      const after = src.slice(close + 1).trim();
      if (after && !after.startsWith('#')) throw new YamlError(`unexpected text after a quoted string: "${after}"`, n + 1 + src.slice(0, close).split('\n').length - 1);
      const body = foldQuoted(src.slice(1, close), ch === '"');
      return ch === '"' ? unescapeDouble(body, n) : body.replace(/''/g, "'");
    }
    if (ch === '[' || ch === '{') {
      let src = text;
      while (!flowBalanced(src)) {
        if (this.i >= this.end) throw new YamlError(`unterminated flow ${ch === '[' ? 'sequence' : 'mapping'}`, n + 1);
        src += `\n${this.lines[this.i++]}`;
      }
      const fp = new FlowParser(src, n, this.anchors);
      const v = fp.value();
      fp.ws();
      if (!fp.done()) throw fp.err(`unexpected text after a flow collection: "${fp.s.slice(fp.p).split('\n')[0]}"`);
      return v;
    }
    if (ch === '@' || ch === '`') throw new YamlError(`a plain value cannot start with "${ch}"; quote it`, n + 1);
    const parts = [stripComment(text).trim()];
    while (this.i < this.end) {
      const m = /^( *)(.*)$/.exec(this.lines[this.i]);
      const body = m[2].trim();
      if (body === '') {
        let j = this.i;
        while (j < this.end && this.lines[j].trim() === '') j++;
        const next = j < this.end ? /^( *)(.*)$/.exec(this.lines[j]) : null;
        if (!next || next[1].length <= indent || next[2].trim().startsWith('#')) break;
        for (let k = this.i; k < j; k++) parts.push('\n');
        this.i = j;
        continue;
      }
      if (m[1].length <= indent || body.startsWith('#')) break;
      parts.push(stripComment(body).trim());
      this.i++;
    }
    let value = '';
    for (const p of parts) value += p === '\n' ? '\n' : (value && !value.endsWith('\n') ? ' ' : '') + p;
    if (/:\s/.test(value) || value.endsWith(':')) throw new YamlError(`a plain value cannot contain ": " (quote "${value.split('\n')[0]}")`, n + 1);
    return resolveIt && !value.includes('\n') ? resolvePlain(value) : value;
  }

  blockScalar(header, indent, n) {
    const m = /^([|>])([1-9])?([+-])?([1-9])?\s*(#.*)?$/.exec(header);
    if (!m) throw new YamlError(`invalid block scalar header "${header}"`, n + 1);
    const literal = m[1] === '|';
    const explicit = Number(m[2] || m[4] || 0);
    const chomp = m[3] || '';
    let contentIndent = explicit ? Math.max(indent, 0) + explicit : 0;
    if (!contentIndent) {
      let k = this.i;
      while (k < this.end && this.lines[k].trim() === '') k++;
      const ind = k < this.end ? /^ */.exec(this.lines[k])[0].length : -1;
      contentIndent = ind > indent ? ind : indent + 1;
    }
    const body = [];
    let j = this.i;
    while (j < this.end) {
      const line = this.lines[j];
      if (line.trim() === '') {
        body.push(line.length > contentIndent ? line.slice(contentIndent) : '');
        j++;
        continue;
      }
      if (/^ */.exec(line)[0].length < contentIndent) break;
      body.push(line.slice(contentIndent));
      j++;
    }
    this.i = j;
    let trailing = 0;
    while (body.length && body[body.length - 1].trim() === '') {
      body.pop();
      trailing++;
    }
    if (!body.length) return chomp === '+' ? '\n'.repeat(trailing) : '';
    const text = literal ? body.join('\n') : foldBlock(body.map((l) => (l.trim() === '' ? '' : l)));
    if (chomp === '-') return text;
    if (chomp === '+') return `${text}\n${'\n'.repeat(trailing)}`;
    return `${text}\n`;
  }
}

/**
 * Parses a multi-document YAML stream into `[{value} | {error, line}]` in order. Supports block mappings and
 * sequences, flow collections, quoted and block scalars, comments, anchors, aliases and the core tags.
 * The server uses a complete YAML parser; `opsvornctl validate --online` checks files with it.
 */
export function parseYamlDocuments(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const ranges = [];
  let start = 0;
  let explicit = false;
  const hasContent = (a, b) => {
    for (let i = a; i < b; i++) {
      const t = lines[i].trim();
      if (t && !t.startsWith('#') && !lines[i].startsWith('%')) return true;
    }
    return false;
  };
  for (let i = 0; i < lines.length; i++) {
    if (/^---(?=\s|$)/.test(lines[i])) {
      if (explicit || hasContent(start, i)) ranges.push([start, i]);
      explicit = true;
      const rest = lines[i].slice(3).trim();
      if (rest && !rest.startsWith('#')) {
        lines[i] = rest;
        start = i;
      } else start = i + 1;
    } else if (/^\.\.\.(?=\s|$)/.test(lines[i])) {
      if (explicit || hasContent(start, i)) ranges.push([start, i]);
      explicit = false;
      start = i + 1;
    }
  }
  if (explicit || hasContent(start, lines.length)) ranges.push([start, lines.length]);
  return ranges.map(([a, b]) => {
    try {
      const p = new BlockParser(lines, a, b);
      const value = p.node(-1);
      const extra = p.peek();
      if (extra) throw new YamlError(extra.indent > 0 ? 'bad indentation' : `unexpected content "${extra.text.slice(0, 40)}"`, extra.n + 1);
      return { value, line: a + 1 };
    } catch (err) {
      if (!(err instanceof YamlError)) throw err;
      return { error: err.message, line: err.line };
    }
  });
}

/** Splits a file into documents like the server does (top-level arrays and `kind: List` count as several). */
export function splitDocuments(file) {
  const raws = [];
  const errors = [];
  let parsed;
  if (/\.json$/i.test(file.path)) {
    try {
      parsed = [{ value: JSON.parse(file.content) }];
    } catch (err) {
      parsed = [{ error: `JSON error: ${err.message}` }];
    }
  } else parsed = parseYamlDocuments(file.content);
  let index = 0;
  for (const d of parsed) {
    if (d.error) {
      errors.push({ file: file.path, index, message: d.error.startsWith('JSON') ? d.error : `YAML error${d.line ? ` at line ${d.line}` : ''}: ${d.error}` });
      index++;
      continue;
    }
    const v = d.value;
    const items = Array.isArray(v) ? v : v && typeof v === 'object' && v.kind === 'List' && Array.isArray(v.items) ? v.items : [v];
    for (const item of items) {
      if (item !== null && item !== undefined) raws.push({ value: item, file: file.path, index });
      index++;
    }
  }
  return { raws, errors };
}

// ---------------------------------------------------------------- JSON Schema (the keywords the Opsvorn schema uses)

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v);
const typeMatches = (t, v) => {
  const vt = typeOf(v);
  return t === vt || (t === 'number' && vt === 'integer');
};
const article = (t) => ({ null: 'null', integer: 'an integer', object: 'an object', array: 'a list' })[t] ?? `a ${t}`;
const describe = (v) => (v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'an object' : typeof v === 'string' ? `"${v.length > 40 ? `${v.slice(0, 40)}…` : v}"` : String(v));
const joinOr = (xs) => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => hasKey(b, k) && deepEqual(a[k], b[k]));
}

function resolveRef(root, ref) {
  if (!ref.startsWith('#')) return {};
  let node = root;
  for (const part of ref.slice(1).split('/').filter(Boolean)) node = node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  return node ?? {};
}

const regexCache = new Map();
function regex(p) {
  if (!regexCache.has(p)) {
    let r = null;
    try {
      r = new RegExp(p, 'u');
    } catch {
      try {
        r = new RegExp(p);
      } catch {
        r = null;
      }
    }
    regexCache.set(p, r);
  }
  return regexCache.get(p);
}

const FORMATS = {
  uri: (s) => /^[A-Za-z][A-Za-z0-9+.-]*:[^\s]*$/.test(s),
  'date-time': (s) => /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?$/.test(s) && !Number.isNaN(Date.parse(s)),
  email: (s) => /^[^\s@]+@[^\s@]+$/.test(s),
};

const childPath = (path, key) => (typeof key === 'number' ? `${path}[${key}]` : /^[A-Za-z_$][\w$-]*$/.test(key) ? (path ? `${path}.${key}` : key) : `${path}[${JSON.stringify(key)}]`);

/** What a schema accepts, for "must be a string or a secretRef" messages. */
function expected(s, root, depth = 0) {
  if (!s || typeof s !== 'object' || depth > 8) return ['a valid value'];
  if (s.$ref) {
    const name = s.$ref.split('/').pop();
    if (name === 'SecretRef') return ['a secretRef'];
    if (name === 'EnvRef') return ['an envRef'];
    return expected(resolveRef(root, s.$ref), root, depth + 1);
  }
  if (s.anyOf || s.oneOf) return [...new Set((s.anyOf || s.oneOf).flatMap((x) => expected(x, root, depth + 1)))];
  if (hasKey(s, 'const')) return [JSON.stringify(s.const)];
  if (s.enum) return s.enum.map((x) => JSON.stringify(x));
  if (s.type) return [].concat(s.type).map(article);
  return ['a valid value'];
}

function checkSchema(s, v, path, errs, root) {
  if (s === true || s === undefined || s === null) return;
  if (s === false) {
    errs.push({ path, at: path, message: 'is not allowed' });
    return;
  }
  if (s.$ref) checkSchema(resolveRef(root, s.$ref), v, path, errs, root);
  if (s.type !== undefined) {
    const types = [].concat(s.type);
    if (!types.some((t) => typeMatches(t, v))) {
      errs.push({ path, at: path, type: true, message: `must be ${joinOr(types.map(article))} (got ${describe(v)})` });
      return;
    }
  }
  if (hasKey(s, 'const') && !deepEqual(s.const, v)) errs.push({ path, at: path, type: true, message: `must be ${JSON.stringify(s.const)}` });
  if (s.enum && !s.enum.some((e) => deepEqual(e, v))) {
    const shown = s.enum.slice(0, 15).map((x) => JSON.stringify(x));
    errs.push({ path, at: path, type: true, message: `must be one of ${shown.join(', ')}${s.enum.length > 15 ? ', …' : ''} (got ${describe(v)})` });
  }
  if (typeof v === 'string') {
    const len = [...v].length;
    if (s.minLength !== undefined && len < s.minLength) errs.push({ path, at: path, message: s.minLength === 1 ? 'must not be empty' : `must be at least ${s.minLength} characters` });
    if (s.maxLength !== undefined && len > s.maxLength) errs.push({ path, at: path, message: `must be at most ${s.maxLength} characters` });
    if (s.pattern) {
      const r = regex(s.pattern);
      if (r && !r.test(v)) errs.push({ path, at: path, message: `"${v.length > 60 ? `${v.slice(0, 60)}…` : v}" does not match ${s.pattern}` });
    }
    if (s.format && FORMATS[s.format] && !FORMATS[s.format](v)) errs.push({ path, at: path, message: `must be a valid ${s.format}` });
  }
  if (typeof v === 'number') {
    if (s.minimum !== undefined && v < s.minimum) errs.push({ path, at: path, message: `must be ≥ ${s.minimum}` });
    if (s.maximum !== undefined && v > s.maximum) errs.push({ path, at: path, message: `must be ≤ ${s.maximum}` });
    if (typeof s.exclusiveMinimum === 'number' && v <= s.exclusiveMinimum) errs.push({ path, at: path, message: `must be > ${s.exclusiveMinimum}` });
    if (typeof s.exclusiveMaximum === 'number' && v >= s.exclusiveMaximum) errs.push({ path, at: path, message: `must be < ${s.exclusiveMaximum}` });
    if (s.multipleOf && Math.abs(v / s.multipleOf - Math.round(v / s.multipleOf)) > 1e-9) errs.push({ path, at: path, message: `must be a multiple of ${s.multipleOf}` });
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) errs.push({ path, at: path, message: s.minItems === 1 ? 'must not be empty' : `must have at least ${s.minItems} items` });
    if (s.maxItems !== undefined && v.length > s.maxItems) errs.push({ path, at: path, message: `must have at most ${s.maxItems} items` });
    if (s.items && typeof s.items === 'object' && !Array.isArray(s.items)) v.forEach((item, i) => checkSchema(s.items, item, childPath(path, i), errs, root));
    if (s.uniqueItems && v.some((x, i) => v.findIndex((y) => deepEqual(x, y)) !== i)) errs.push({ path, at: path, message: 'must not contain duplicates' });
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const r of s.required ?? []) if (!hasKey(v, r)) errs.push({ path: childPath(path, r), at: path, message: 'is required' });
    const props = s.properties ?? {};
    for (const [k, val] of Object.entries(v)) {
      if (hasKey(props, k)) checkSchema(props[k], val, childPath(path, k), errs, root);
      else if (s.additionalProperties === false) errs.push({ path: childPath(path, k), at: path, message: `is not a known field${suggest(k, Object.keys(props))}` });
      else if (s.additionalProperties && typeof s.additionalProperties === 'object') checkSchema(s.additionalProperties, val, childPath(path, k), errs, root);
      if (s.propertyNames) {
        const sub = [];
        checkSchema(s.propertyNames, k, childPath(path, k), sub, root);
        for (const e of sub) errs.push({ ...e, at: path, message: `invalid key "${k}": ${e.message}` });
      }
    }
    if (s.minProperties !== undefined && Object.keys(v).length < s.minProperties) errs.push({ path, at: path, message: `must have at least ${s.minProperties} fields` });
  }
  for (const sub of s.allOf ?? []) checkSchema(sub, v, path, errs, root);
  const branches = s.anyOf ?? s.oneOf;
  if (branches) bestMatch(branches, v, path, errs, root);
  if (s.if !== undefined) {
    const probe = [];
    checkSchema(s.if, v, path, probe, root);
    if (!probe.length) checkSchema(s.then, v, path, errs, root);
    else if (s.else !== undefined) checkSchema(s.else, v, path, errs, root);
  }
  if (s.not !== undefined) {
    const probe = [];
    checkSchema(s.not, v, path, probe, root);
    if (!probe.length) errs.push({ path, at: path, message: 'is not allowed here' });
  }
}

/** anyOf/oneOf: passes when a branch matches; otherwise reports the errors of the closest branch. */
function bestMatch(branches, v, path, errs, root) {
  const results = [];
  for (const b of branches) {
    const e = [];
    checkSchema(b, v, path, e, root);
    if (!e.length) return;
    results.push(e);
  }
  const typeFailed = (e) => e.every((x) => x.type && x.path === path);
  const candidates = results.filter((e) => !typeFailed(e));
  if (!candidates.length) {
    const want = [...new Set(branches.flatMap((b) => expected(b, root)))];
    errs.push({ path, at: path, type: true, message: `must be ${joinOr(want)} (got ${describe(v)})` });
    return;
  }
  const score = (e) => e.reduce((n, x) => n + (x.at === path ? 10 : 1), 0);
  candidates.sort((a, b) => score(a) - score(b));
  errs.push(...candidates[0]);
}

function suggest(word, options) {
  const w = word.toLowerCase();
  let best = null;
  let bestD = 3;
  for (const o of options) {
    const d = editDistance(w, o.toLowerCase());
    if (d < bestD) {
      bestD = d;
      best = o;
    }
  }
  return best ? ` (did you mean "${best}"?)` : '';
}

function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 99;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Validates a value against a JSON Schema (2020-12 subset). Returns [{path, message}]. */
export function validateJsonSchema(schema, value) {
  const errs = [];
  checkSchema(schema, value, '', errs, schema);
  const seen = new Set();
  return errs
    .map((e) => ({ path: e.path, message: e.message }))
    .filter((e) => {
      const k = `${e.path}\0${e.message}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

let bundledSchema = null;
export function loadBundledSchema() {
  if (!bundledSchema) {
    try {
      bundledSchema = JSON.parse(readFileSync(join(HERE, 'schema.json'), 'utf8'));
    } catch (err) {
      fail(`The bundled schema (${join(HERE, 'schema.json')}) cannot be read: ${err.message}`, 'Use "opsvornctl validate --online", or reinstall opsvornctl next to its schema.json');
    }
  }
  return bundledSchema;
}

/** Offline validation: YAML syntax, the JSON Schema of every kind, duplicates and envRef values. */
export function validateOffline(files, schema = loadBundledSchema(), env = null) {
  const result = { valid: true, documents: 0, kinds: {}, errors: [], warnings: [] };
  const seen = new Map();
  const apiVersions = schema.properties?.apiVersion?.enum ?? ['opsvorn.com/v1', 'vigil.dev/v1'];
  const kinds = schema.properties?.kind?.enum ?? [];
  for (const f of files) {
    const { raws, errors } = splitDocuments(f);
    result.errors.push(...errors);
    for (const r of raws) {
      const where = { file: r.file, index: r.index };
      const v = r.value;
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        result.errors.push({ ...where, message: 'A document must be a mapping with apiVersion, kind, metadata and spec' });
        continue;
      }
      if (typeof v.apiVersion === 'string' && !/^(opsvorn\.com|opsvorn\.dev)\//.test(v.apiVersion)) {
        result.warnings.push({ ...where, message: `Skipped a document with apiVersion "${v.apiVersion}" (not an Opsvorn resource)` });
        continue;
      }
      const kind = typeof v.kind === 'string' ? v.kind : undefined;
      const name = v.metadata && typeof v.metadata === 'object' && typeof v.metadata.name === 'string' ? v.metadata.name : undefined;
      const tag = { ...where, ...(kind ? { kind } : {}), ...(name ? { name } : {}) };
      if (kind && !kinds.includes(kind)) {
        const s = suggest(kind, kinds);
        result.errors.push({ ...tag, message: `Unknown kind "${kind}"${s}` });
        continue;
      }
      if (typeof v.apiVersion === 'string' && !apiVersions.includes(v.apiVersion)) {
        result.errors.push({ ...tag, message: `${kind ?? 'The document'} uses apiVersion ${apiVersions[0]} (got ${v.apiVersion})` });
        continue;
      }
      const errs = validateJsonSchema(schema, v);
      for (const e of errs.slice(0, 25)) result.errors.push({ ...tag, message: e.path ? `${e.path}: ${e.message}` : e.message });
      if (errs.length > 25) result.errors.push({ ...tag, message: `… and ${errs.length - 25} more errors` });
      if (errs.length) continue;
      const key = `${kind}/${name}`;
      const prev = seen.get(key);
      if (prev) {
        result.errors.push({ ...tag, message: `Duplicate ${key} (also defined in ${prev.file ?? 'document'} #${prev.index + 1})` });
        continue;
      }
      seen.set(key, where);
      result.documents++;
      result.kinds[kind] = (result.kinds[kind] ?? 0) + 1;
    }
  }
  if (env) for (const n of env.missing) result.warnings.push({ message: `envRef ${n} has no value: set the ${n} environment variable or pass --var ${n}=…` });
  const order = new Map(files.map((f, i) => [f.path, i]));
  const rank = (e) => [order.get(e.file) ?? -1, Number.isInteger(e.index) ? e.index : -1];
  result.errors.sort((x, y) => {
    const [fx, ix] = rank(x);
    const [fy, iy] = rank(y);
    return fx - fy || ix - iy;
  });
  result.valid = result.errors.length === 0;
  return result;
}

// ---------------------------------------------------------------- rendering

const ACTIONS = {
  create: { sym: '+', paint: (s) => c.green(s), past: 'created' },
  update: { sym: '~', paint: (s) => c.yellow(s), past: 'updated' },
  delete: { sym: '-', paint: (s) => c.red(s), past: 'deleted' },
  noop: { sym: '=', paint: (s) => c.dim(s), past: 'unchanged' },
};
const ADOPT = { sym: '~', paint: (s) => c.cyan(s), past: 'adopted' };

const hasWork = (plan) => (plan.changes ?? []).some((ch) => ch.action !== 'noop' || ch.adopt || ch.renamedFrom || ch.takeOver);
const actionOf = (ch) => (ch.action === 'noop' && (ch.adopt || ch.renamedFrom || ch.takeOver) ? ADOPT : (ACTIONS[ch.action] ?? ACTIONS.noop));

/** A JSON value on one line, shortened to `max` characters. */
export function fmtValue(v, max = 120) {
  const s = v === undefined ? 'undefined' : (JSON.stringify(v) ?? String(v));
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const locOf = (i) => (i.file ? `${i.file}${Number.isInteger(i.index) ? ` #${i.index + 1}` : ''}` : Number.isInteger(i.index) ? `document #${i.index + 1}` : '');
const resOf = (i) => (i.kind ? `${i.kind}${i.name ? `/${i.name}` : ''}` : (i.name ?? ''));

/** "file.yaml #2: Monitor/api: message" */
export function fmtIssue(i) {
  const parts = [];
  const loc = locOf(i);
  if (loc) parts.push(c.dim(`${loc}:`));
  const res = resOf(i);
  if (res) parts.push(c.bold(`${res}:`));
  parts.push(i.message);
  return parts.join(' ');
}

function diffLine(d, labels = {}) {
  const v = (x) => (d.secret ? '(sensitive value)' : fmtValue(x));
  if (d.op === 'add') return c.green(`+ ${d.path}: ${v(d.after)}`);
  if (d.op === 'remove') return c.red(`- ${d.path}: ${v(d.before)}`);
  const arrow = labels.arrow ?? '→';
  return c.yellow(`~ ${d.path}: ${v(d.before)} ${arrow} ${v(d.after)}`);
}

function changeTitle(ch) {
  const a = actionOf(ch);
  const notes = [];
  if (ch.action === 'noop' && a === ADOPT) notes.push('no field changes');
  if (ch.adopt) notes.push('adopts the existing resource');
  if (ch.renamedFrom) notes.push(`renamed from ${ch.renamedFrom}`);
  if (ch.takeOver) notes.push('takes over from another source');
  const display = ch.display && ch.display !== ch.name ? c.dim(` "${ch.display}"`) : '';
  const loc = locOf(ch);
  return `  ${a.paint(`${a.sym} ${ch.kind}/${ch.name}`)}${display}${notes.length ? c.cyan(` (${notes.join(', ')})`) : ''}${loc ? c.dim(`  ${loc}`) : ''}`;
}

export function planSummaryLine(plan) {
  const s = plan.summary ?? {};
  if (plan.errors?.length) return c.red(`The configuration is invalid (${plural(plan.errors.length, 'error')}); nothing will be changed.`);
  if (!hasWork(plan)) return c.green(`No changes. ${s.noop ? `${plural(s.noop, 'resource')} match the configuration.` : 'Nothing is defined yet.'}`);
  const parts = [`${s.create ?? 0} to create`, `${s.update ?? 0} to update`, `${s.delete ?? 0} to delete`];
  if (s.adopt) parts.push(`${s.adopt} to adopt`);
  if (s.noop) parts.push(`${s.noop} unchanged`);
  return `${c.bold('Plan:')} ${parts.join(', ')}.`;
}

/** Terraform-style plan output. */
export function renderPlanText(plan, { full = false } = {}) {
  const lines = [];
  const shown = (plan.changes ?? []).filter((ch) => ch.action !== 'noop' || ch.adopt || ch.renamedFrom || ch.takeOver);
  if (shown.length) {
    lines.push('Opsvorn will make these changes:', '');
    for (const ch of shown) {
      lines.push(changeTitle(ch));
      if (ch.action !== 'delete') {
        const diff = ch.diff ?? [];
        const cap = full ? Infinity : ch.action === 'create' ? 12 : 40;
        for (const d of diff.slice(0, cap)) lines.push(`      ${diffLine(d)}`);
        if (diff.length > cap) lines.push(c.dim(`      … ${diff.length - cap} more (show everything with --full)`));
      }
      for (const w of ch.warnings ?? []) lines.push(`      ${c.yellow('!')} ${w}`);
    }
    lines.push('');
  }
  if (plan.errors?.length) {
    lines.push(c.red(c.bold(`${plural(plan.errors.length, 'error')}:`)));
    for (const e of plan.errors) lines.push(`  ${c.red('✗')} ${fmtIssue(e)}`);
    lines.push('');
  }
  if (plan.warnings?.length) {
    lines.push(c.yellow(`${plural(plan.warnings.length, 'warning')}:`));
    for (const w of plan.warnings) lines.push(`  ${c.yellow('!')} ${fmtIssue(w)}`);
    lines.push('');
  }
  if (plan.error) lines.push(c.red(plan.error), '');
  lines.push(planSummaryLine(plan));
  return lines.join('\n');
}

const mdEscape = (s) => String(s).replace(/([\\`*_[\]<>|])/g, '\\$1');
const fence = (body) => '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
const MD_LIMIT = 60_000;

/** Markdown for pull request comments and job summaries. */
export function renderPlanMarkdown(plan, { title = 'Opsvorn plan', full = false } = {}) {
  const s = plan.summary ?? {};
  const shown = (plan.changes ?? []).filter((ch) => ch.action !== 'noop' || ch.adopt || ch.renamedFrom || ch.takeOver);
  const invalid = !!plan.errors?.length;
  const headline = invalid
    ? `❌ ${title}: invalid configuration (${plural(plan.errors.length, 'error')})`
    : !hasWork(plan)
      ? `✅ ${title}: no changes`
      : `📋 ${title}: ${s.create ?? 0} to create, ${s.update ?? 0} to update, ${s.delete ?? 0} to delete${s.adopt ? `, ${s.adopt} to adopt` : ''}`;
  const lines = [`### ${headline}`, ''];
  if (plan.errors?.length) {
    lines.push('**Errors**', '');
    for (const e of plan.errors.slice(0, 100)) lines.push(`- ${[locOf(e), resOf(e)].filter(Boolean).map((x) => `\`${x.replace(/`/g, "'")}\``).join(' ')} ${mdEscape(e.message)}`);
    if (plan.errors.length > 100) lines.push(`- … and ${plan.errors.length - 100} more`);
    lines.push('');
  }
  if (shown.length) {
    const icon = { create: '➕', update: '✏️', delete: '🗑️', noop: '🔗' };
    lines.push('| | Resource | Change | File |', '|---|---|---|---|');
    for (const ch of shown.slice(0, 200)) {
      const what = ch.action === 'noop' ? 'adopt' : ch.action;
      const extra = [ch.adopt && ch.action !== 'noop' ? 'adopt' : '', ch.renamedFrom ? `renamed from ${mdEscape(ch.renamedFrom)}` : '', ch.takeOver ? 'take over' : '']
        .filter(Boolean)
        .join(', ');
      const fields = ch.action === 'update' ? ` (${plural(ch.diff?.length ?? 0, 'field')})` : '';
      lines.push(`| ${icon[ch.action] ?? ''} | ${mdEscape(`${ch.kind}/${ch.name}`)} | ${what}${fields}${extra ? `, ${extra}` : ''} | ${ch.file ? mdEscape(locOf(ch)) : ''} |`);
    }
    if (shown.length > 200) lines.push(`| | … ${shown.length - 200} more | | |`);
    lines.push('');
    const diff = [];
    for (const ch of shown) {
      diff.push(`${actionOf(ch).sym === '~' ? '!' : actionOf(ch).sym} ${ch.kind}/${ch.name}${ch.renamedFrom ? ` (renamed from ${ch.renamedFrom})` : ''}`);
      if (ch.action === 'delete') continue;
      const entries = ch.diff ?? [];
      const cap = full ? Infinity : ch.action === 'create' ? 25 : 60;
      for (const d of entries.slice(0, cap)) {
        const v = (x) => (d.secret ? '(sensitive value)' : fmtValue(x, 200));
        if (d.op === 'add') diff.push(`+   ${d.path}: ${v(d.after)}`);
        else if (d.op === 'remove') diff.push(`-   ${d.path}: ${v(d.before)}`);
        else diff.push(`!   ${d.path}: ${v(d.before)} → ${v(d.after)}`);
      }
      if (entries.length > cap) diff.push(`#   … ${entries.length - cap} more`);
      for (const w of ch.warnings ?? []) diff.push(`#   warning: ${w}`);
    }
    let body = diff.join('\n');
    if (body.length > MD_LIMIT) body = `${body.slice(0, MD_LIMIT).replace(/\n[^\n]*$/, '')}\n# … truncated: run "opsvornctl plan" for the full plan`;
    const f = fence(body);
    lines.push('<details><summary>Changes</summary>', '', `${f}diff`, body, f, '', '</details>', '');
  }
  if (plan.warnings?.length) {
    lines.push(`<details><summary>${plural(plan.warnings.length, 'warning')}</summary>`, '');
    for (const w of plan.warnings.slice(0, 100)) lines.push(`- ${[locOf(w), resOf(w)].filter(Boolean).map((x) => `\`${x.replace(/`/g, "'")}\``).join(' ')} ${mdEscape(w.message)}`);
    lines.push('', '</details>', '');
  }
  const facts = [];
  if (s.noop) facts.push(`${s.noop} unchanged`);
  if (plan.commit) facts.push(`commit ${mdEscape(String(plan.commit).slice(0, 12))}`);
  if (plan.id) facts.push(`plan \`${plan.id}\``);
  if (plan.status && plan.id) facts.push(`status ${mdEscape(plan.status)}`);
  if (facts.length) lines.push(`<sub>${facts.join(' · ')}</sub>`);
  return lines.join('\n').trimEnd();
}

/** Per-resource results of an apply, then a summary line. */
export function renderApplyText(plan) {
  const lines = [];
  const changeOf = new Map((plan.changes ?? []).map((ch) => [`${ch.kind}/${ch.name}`, ch]));
  const counts = { created: 0, updated: 0, deleted: 0, adopted: 0, failed: 0, skipped: 0 };
  for (const r of plan.results ?? []) {
    const ch = changeOf.get(`${r.kind}/${r.name}`);
    const a = ch ? actionOf(ch) : (ACTIONS[r.action] ?? ACTIONS.noop);
    if (r.ok && a === ACTIONS.noop) continue;
    const label = `${a.sym} ${r.kind}/${r.name}`;
    if (r.skipped) {
      counts.skipped++;
      lines.push(`  ${c.dim(`${label}: skipped (${r.skipped})`)}`);
    } else if (!r.ok) {
      counts.failed++;
      lines.push(`  ${c.red(`${label}: failed`)}${r.error ? `: ${r.error}` : ''}`);
    } else {
      counts[a.past] = (counts[a.past] ?? 0) + 1;
      lines.push(`  ${a.paint(label)}: ${c.green(a.past)}`);
    }
  }
  if (lines.length) lines.unshift('');
  if (plan.error) lines.push('', c.red(plan.error));
  const parts = [`${counts.created} created`, `${counts.updated} updated`, `${counts.deleted} deleted`];
  if (counts.adopted) parts.push(`${counts.adopted} adopted`);
  if (counts.failed) parts.push(`${counts.failed} failed`);
  if (counts.skipped) parts.push(`${counts.skipped} skipped`);
  const status = plan.status;
  lines.push('');
  if (status === 'applied') lines.push(c.green(`${c.bold('Apply complete:')} ${parts.join(', ')}.`));
  else if (status === 'noop') lines.push(c.green('No changes. Live resources match the configuration.'));
  else if (status === 'partial') lines.push(c.yellow(`${c.bold('Apply partially failed:')} ${parts.join(', ')}.`));
  else if (status === 'invalid') lines.push(c.red('The configuration is invalid; nothing was changed.'));
  else lines.push(c.red(`${c.bold(`Apply ${status ?? 'failed'}:`)} ${parts.join(', ')}.`));
  return lines.join('\n');
}

const applyExit = (plan) => (plan.status === 'applied' || plan.status === 'noop' ? 0 : 1);

// ---------------------------------------------------------------- prompts

const interactive = () => !!process.stdin.isTTY && !!process.stderr.isTTY;

function ask(question, { hidden = false } = {}) {
  if (!process.stdin.isTTY) return Promise.reject(new CliError('Cannot ask for input: stdin is not a terminal'));
  return new Promise((done, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    let answered = false;
    if (hidden) {
      process.stderr.write(question);
      rl._writeToOutput = () => {};
    }
    rl.on('SIGINT', () => {
      rl.close();
      process.stderr.write('\n');
      reject(new CliError('Cancelled', 130));
    });
    rl.on('close', () => {
      if (!answered) reject(new CliError('Cancelled', 130));
    });
    rl.question(hidden ? '' : question, (answer) => {
      answered = true;
      rl.close();
      if (hidden) process.stderr.write('\n');
      done(answer);
    });
  });
}

async function confirm(question) {
  const answer = (await ask(`${question} ${c.dim('Type "yes" to continue:')} `)).trim().toLowerCase();
  return answer === 'yes' || answer === 'y';
}

// ---------------------------------------------------------------- command helpers

function emit(o, text) {
  const body = text.endsWith('\n') ? text : `${text}\n`;
  if (o.out) {
    const target = resolve(o.out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, stripAnsi(body));
    note(c.dim(`Wrote ${o.out}`));
  } else process.stdout.write(body);
}

function outputFormat(o, allowed, fallback = allowed[0]) {
  const f = String(o.output ?? fallback).toLowerCase();
  if (!allowed.includes(f)) fail(`--output must be ${joinOr(allowed)} (got "${o.output}")`);
  return f;
}

function clientFor(o, opts = {}) {
  const cn = connection(o, opts);
  return Object.assign(new Client({ url: cn.url, token: cn.token, timeoutSeconds: o.timeout, debug: o.debug }), { conn: cn });
}

async function loadDocuments(o, args) {
  let files = await collectFiles([...(o.file ?? []), ...args]);
  const vars = collectEnv(files, o);
  if (o.expandEnv) files = expandEnv(files, vars.env);
  return { files, vars };
}

/** Request body for plan and apply. Only envRef values the files reference (plus explicit --var and OPSVORN_VAR_*) are sent. */
function runBody(o, files, vars) {
  const body = { files: files.map(({ path, content }) => ({ path, content })), ...runMeta(o) };
  const pruneKinds = csvList(o.pruneKinds);
  if (o.prune || pruneKinds.length) body.prune = true;
  if (pruneKinds.length) body.pruneKinds = pruneKinds;
  if (o.takeOver) body.takeOver = true;
  if (Object.keys(vars.env).length) body.env = vars.env;
  return body;
}

function warnMissingEnv(vars) {
  for (const n of vars.missing) warn(`envRef ${n} has no value: export ${n}, or pass --var ${n}=VALUE`);
}

async function resolvePlanId(client, ref) {
  if (!ref) fail('Which plan? Pass its id', 'List plans with "opsvornctl plans"');
  if (UUID_RE.test(ref)) return ref.toLowerCase();
  if (!/^[0-9a-f-]{4,36}$/i.test(ref)) fail(`"${ref}" is not a plan id`, 'List plans with "opsvornctl plans"');
  const { plans } = await client.get('/gitops/plans', { limit: 200 });
  const hits = plans.filter((p) => p.id.startsWith(ref.toLowerCase()));
  if (hits.length === 1) return hits[0].id;
  if (!hits.length) fail(`No recent plan id starts with ${ref}`, 'List plans with "opsvornctl plans"');
  fail(`Plan id ${ref} is ambiguous (${hits.length} plans match)`, 'Use more characters of the id');
}

async function resolveSource(client, ref) {
  if (!ref) fail('Which source? Pass its name', 'List sources with "opsvornctl sources"');
  const { sources } = await client.get('/gitops/sources');
  const lower = ref.toLowerCase();
  const hit =
    sources.find((s) => s.id === lower) ??
    sources.find((s) => s.name === ref) ??
    sources.find((s) => s.name.toLowerCase() === lower) ??
    (() => {
      const byPrefix = lower.length >= 4 ? sources.filter((s) => s.id.startsWith(lower)) : [];
      return byPrefix.length === 1 ? byPrefix[0] : undefined;
    })();
  if (!hit) fail(`No Git source "${ref}"${suggest(ref, sources.map((s) => s.name))}`, 'List sources with "opsvornctl sources"');
  return hit;
}

async function sourceIdOf(client, ref) {
  if (ref === undefined || ref === null || ref === '') return undefined;
  if (ref === 'manual') return 'manual';
  return (await resolveSource(client, ref)).id;
}

function sourceLocation(s) {
  const cfg = s.config ?? {};
  if (s.type === 'github') return `${cfg.repo ?? '?'}${cfg.branch ? `@${cfg.branch}` : ''}${cfg.path && cfg.path !== '.' && cfg.path !== '/' ? `:${cfg.path}` : ''}`;
  if (s.type === 'https') return `${cfg.url ?? '?'}${cfg.path ? `:${cfg.path}` : ''}`;
  return `${cfg.dir ?? '?'}${cfg.path ? `:${cfg.path}` : ''}`;
}

const statusPaint = (st) => {
  const s = String(st ?? '');
  if (['ok', 'applied', 'in_sync', 'noop'].includes(s)) return c.green(s);
  if (['failed', 'error', 'invalid', 'missing'].includes(s)) return c.red(s);
  if (['partial', 'drifted', 'pending_approval', 'planned'].includes(s)) return c.yellow(s);
  return s ? c.dim(s) : '-';
};

const short = (id) => (id ? String(id).slice(0, 8) : '');

function printIssues(result) {
  for (const e of result.errors ?? []) note(`${c.red('✗')} ${fmtIssue(e)}`);
  for (const w of result.warnings ?? []) note(`${c.yellow('!')} ${fmtIssue(w)}`);
}

// ---------------------------------------------------------------- flags

const GLOBAL_FLAGS = {
  url: { type: 'string', arg: 'URL', desc: 'Opsvorn server address (env OPSVORN_URL)' },
  token: { type: 'string', arg: 'KEY', desc: 'API key (env OPSVORN_TOKEN)' },
  profile: { type: 'string', short: 'p', arg: 'NAME', desc: 'Profile in the config file (env OPSVORN_PROFILE)' },
  config: { type: 'string', arg: 'FILE', desc: 'Config file (env OPSVORN_CONFIG, default ~/.config/opsvorn/config.json)' },
  color: { type: 'boolean', desc: 'Force colored output on or off (--no-color); NO_COLOR is honoured' },
  timeout: { type: 'string', arg: 'SECONDS', desc: 'Request timeout (default 120)' },
  debug: { type: 'boolean', desc: 'Print HTTP requests to stderr' },
  help: { type: 'boolean', short: 'h', desc: 'Show help' },
};

const DOC_FLAGS = {
  file: { type: 'list', short: 'f', arg: 'PATH', desc: 'File or directory (repeatable; "-" reads stdin). Arguments work too' },
  var: { type: 'list', arg: 'NAME=VALUE', desc: 'Value for an envRef reference (repeatable)' },
  'var-file': { type: 'list', arg: 'FILE', desc: 'envRef values: NAME=VALUE lines, or a JSON object' },
  'expand-env': { type: 'boolean', desc: 'Replace ${VAR} and ${VAR:-default} in the files before sending them' },
};

const RUN_FLAGS = {
  prune: { type: 'boolean', desc: 'Delete managed resources that are no longer defined (only kinds the files contain)' },
  'prune-kinds': { type: 'list', arg: 'KINDS', desc: 'Prune exactly these kinds (implies --prune)' },
  'take-over': { type: 'boolean', desc: 'Take over resources that a Git source manages' },
  commit: { type: 'string', arg: 'SHA', desc: 'Commit recorded with the plan (default $GITHUB_SHA)' },
  ref: { type: 'string', arg: 'REF', desc: 'Branch recorded with the plan (default $GITHUB_HEAD_REF/$GITHUB_REF_NAME)' },
  message: { type: 'string', arg: 'TEXT', desc: 'Commit message recorded with the plan' },
  author: { type: 'string', arg: 'NAME', desc: 'Commit author recorded with the plan (default $GITHUB_ACTOR)' },
};

const OUT_FLAG = { type: 'string', arg: 'FILE', desc: 'Write the output to FILE instead of stdout' };
const FULL_FLAG = { type: 'boolean', desc: 'Show every changed field' };
const outputFlag = (formats) => ({ type: 'string', short: 'o', arg: 'FORMAT', desc: `Output: ${joinOr(formats)} (default ${formats[0]})` });

const PLAN_FORMATS = ['text', 'json', 'markdown'];
const planFormat = (o) => {
  const f = outputFormat(o, [...PLAN_FORMATS, 'md']);
  return f === 'md' ? 'markdown' : f;
};

function printPlan(o, plan, fmt) {
  if (fmt === 'json') emit(o, json(plan));
  else if (fmt === 'markdown') emit(o, renderPlanMarkdown(plan, { full: o.full }));
  else emit(o, renderPlanText(plan, { full: o.full }));
}

function renderApplyMarkdown(plan) {
  const head =
    plan.status === 'applied'
      ? '✅ Opsvorn apply: applied'
      : plan.status === 'noop'
        ? '✅ Opsvorn apply: no changes'
        : plan.status === 'partial'
          ? '⚠️ Opsvorn apply: partially failed'
          : `❌ Opsvorn apply: ${plan.status}`;
  const lines = [`### ${head}`, ''];
  const changeOf = new Map((plan.changes ?? []).map((ch) => [`${ch.kind}/${ch.name}`, ch]));
  const rows = (plan.results ?? []).filter((r) => !r.ok || r.action !== 'noop' || changeOf.get(`${r.kind}/${r.name}`)?.adopt);
  if (rows.length) {
    lines.push('| Resource | Change | Result |', '|---|---|---|');
    for (const r of rows.slice(0, 300)) {
      const result = r.skipped ? `skipped: ${mdEscape(r.skipped)}` : r.ok ? 'ok' : `failed: ${mdEscape(r.error ?? 'unknown error')}`;
      lines.push(`| ${mdEscape(`${r.kind}/${r.name}`)} | ${r.action === 'noop' ? 'adopt' : r.action} | ${result} |`);
    }
    lines.push('');
  }
  if (plan.errors?.length) {
    lines.push('**Errors**', '');
    for (const e of plan.errors.slice(0, 100)) lines.push(`- ${mdEscape(stripAnsi(fmtIssue(e)))}`);
    lines.push('');
  }
  if (plan.error) lines.push(mdEscape(plan.error), '');
  const facts = [plan.commit ? `commit ${mdEscape(String(plan.commit).slice(0, 12))}` : '', plan.id ? `plan \`${plan.id}\`` : ''].filter(Boolean);
  if (facts.length) lines.push(`<sub>${facts.join(' · ')}</sub>`);
  return lines.join('\n').trimEnd();
}

function printApplied(o, plan, fmt) {
  if (fmt === 'json') return emit(o, json(plan));
  if (fmt === 'markdown') return emit(o, renderApplyMarkdown(plan));
  if (plan.status === 'invalid') return emit(o, renderPlanText(plan, { full: o.full }));
  const parts = [];
  if (hasWork(plan) || plan.warnings?.length) parts.push(renderPlanText(plan, { full: o.full }));
  parts.push(renderApplyText(plan));
  emit(o, parts.join('\n'));
}

function envHint(plan, vars) {
  if (!plan.errors?.length || !vars.missing.length) return;
  note(`${c.dim('hint:')} ${vars.missing.map((n) => `envRef ${n}`).join(', ')} ${vars.missing.length === 1 ? 'has' : 'have'} no value: export the variable or pass --var NAME=VALUE`);
}

function printExportNotes(data) {
  for (const w of data.warnings ?? []) warn(w);
  for (const s of data.skippedKinds ?? []) warn(`skipped ${s.kind}: ${s.reason}`);
  const needed = data.secretsNeeded ?? [];
  if (!needed.length) return;
  note('');
  note(c.bold('The documents reference these stored secrets (values are never exported):'));
  for (const s of needed) note(`  ${s.name}: ${s.keys.join(', ')}${s.exists ? c.dim('  (exists on this server)') : c.yellow('  (missing on this server)')}`);
  note(c.dim(`To apply them on another server, first run: opsvornctl secrets set ${needed[0].name} ${needed[0].keys[0] ?? 'key'}=VALUE`));
}

function profileOf(o) {
  const path = configPath(o);
  const cfg = loadConfig(path);
  const name = o.profile || process.env.OPSVORN_PROFILE || cfg.current || 'default';
  return { path, cfg, name, profile: cfg.profiles[name] ?? null };
}

/** Revokes an API key that opsvornctl created; failures only warn (the key may already be gone). */
async function revokeKey(p, o) {
  if (!p?.keyId || !p.token) return false;
  try {
    await new Client({ url: normalizeUrl(p.url), token: p.token, timeoutSeconds: o.timeout ?? 30, debug: o.debug }).delete(`/api-keys/${encodeURIComponent(p.keyId)}`);
    return true;
  } catch (err) {
    if (err.status === 401 || err.status === 404) return true;
    warn(`could not revoke the API key (${err.message}); delete it in the web app under Profile → API keys`);
    return false;
  }
}

const firstLine = (s, n = 60) => {
  const line = String(s ?? '').split('\n')[0];
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};

function fmtSummary(s, errorCount = 0) {
  if (errorCount) return c.red(plural(errorCount, 'error'));
  if (!s) return '';
  const parts = [];
  if (s.create) parts.push(c.green(`+${s.create}`));
  if (s.update) parts.push(c.yellow(`~${s.update}`));
  if (s.delete) parts.push(c.red(`-${s.delete}`));
  if (s.adopt) parts.push(c.cyan(`adopt ${s.adopt}`));
  return parts.join(' ') || c.dim('no changes');
}

const IAC_FILE_RE = /(\.(tf|tf\.json|tfvars|hcl|ya?ml|json|bicep|template)$)|(^Dockerfile(\.[\w.-]+)?$)/i;
const IAC_SKIP_RE = /^(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|composer\.(json|lock)|tsconfig[\w.-]*\.json|jsconfig\.json|renovate\.json|\.?eslintrc[\w.-]*|lerna\.json|turbo\.json)$/i;
function iacFormat(path) {
  const base = path.split('/').pop() ?? path;
  if (/\.(tf|tfvars|hcl)$|\.tf\.json$/i.test(base)) return 'terraform';
  if (/^Dockerfile/i.test(base)) return 'dockerfile';
  if (/\.bicep$/i.test(base)) return 'bicep';
  return undefined;
}

function ciSource() {
  const e = process.env;
  const pr = /^refs\/pull\/(\d+)\//.exec(e.GITHUB_REF ?? '')?.[1] ?? e.CI_MERGE_REQUEST_IID;
  const src = {
    repo: e.GITHUB_REPOSITORY ?? e.CI_PROJECT_PATH,
    branch: e.GITHUB_HEAD_REF || e.GITHUB_REF_NAME || e.CI_COMMIT_REF_NAME,
    commit: e.GITHUB_SHA ?? e.CI_COMMIT_SHA,
    pullRequest: pr ? Number(pr) : undefined,
    url: e.GITHUB_RUN_ID && e.GITHUB_REPOSITORY ? `${e.GITHUB_SERVER_URL ?? 'https://github.com'}/${e.GITHUB_REPOSITORY}/actions/runs/${e.GITHUB_RUN_ID}` : e.CI_PIPELINE_URL,
    ci: e.GITHUB_ACTIONS ? 'github-actions' : e.GITLAB_CI ? 'gitlab-ci' : e.CI ? 'ci' : 'local',
  };
  return Object.fromEntries(Object.entries(src).filter(([, v]) => v !== undefined && v !== ''));
}

// Reports that coverage tools write by default; the first one found in a directory counts, as many tools write several.
const COVERAGE_FILES = [
  /^lcov\.info$|\.lcov$/i,
  /^(?:coverage|cobertura|cobertura-coverage|coverage\.cobertura)\.xml$/i,
  /^jacoco(?:TestReport)?\.xml$/i,
  /^clover\.xml$/i,
  /^coverage\.json$/i,
  /^(?:cover|coverage|c)\.out$/i,
  /^\.resultset\.json$/i,
  /^coverage-final\.json$/i,
];

const CI_VARS = {
  repo: ['CI_PROJECT_URL', 'BITBUCKET_GIT_HTTP_ORIGIN', 'BUILD_REPOSITORY_URI', 'CIRCLE_REPOSITORY_URL', 'GIT_URL'],
  sha: ['CI_MERGE_REQUEST_SOURCE_BRANCH_SHA', 'CI_COMMIT_SHA', 'SYSTEM_PULLREQUEST_SOURCECOMMITID', 'BITBUCKET_COMMIT', 'BUILD_SOURCEVERSION', 'CIRCLE_SHA1', 'GITHUB_SHA', 'GIT_COMMIT'],
  branch: ['GITHUB_HEAD_REF', 'CI_MERGE_REQUEST_SOURCE_BRANCH_NAME', 'CI_COMMIT_REF_NAME', 'SYSTEM_PULLREQUEST_SOURCEBRANCH', 'BITBUCKET_BRANCH', 'BUILD_SOURCEBRANCH', 'CIRCLE_BRANCH', 'CHANGE_BRANCH', 'GITHUB_REF_NAME', 'BRANCH_NAME'],
  base: ['CI_MERGE_REQUEST_DIFF_BASE_SHA', 'BITBUCKET_PR_DESTINATION_COMMIT'],
  baseBranch: ['GITHUB_BASE_REF', 'CI_MERGE_REQUEST_TARGET_BRANCH_NAME', 'SYSTEM_PULLREQUEST_TARGETBRANCH', 'BITBUCKET_PR_DESTINATION_BRANCH', 'CHANGE_TARGET'],
  pr: ['CI_MERGE_REQUEST_IID', 'SYSTEM_PULLREQUEST_PULLREQUESTNUMBER', 'BITBUCKET_PR_ID', 'CHANGE_ID'],
  // Only where the webhook of the CI system reports the same number.
  run: ['GITHUB_RUN_ID', 'CI_PIPELINE_ID'],
};

function git(...args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/** The change a CI job works on. GitHub builds pull requests from a merge commit; results belong to the commit that was pushed. */
function ciChange(o) {
  const e = process.env;
  let event = {};
  try {
    event = JSON.parse(readFileSync(e.GITHUB_EVENT_PATH, 'utf8')) ?? {};
  } catch {}
  const pull = event.pull_request ?? {};
  const fromCi = (key) => CI_VARS[key].map((name) => e[name]).find(Boolean);
  const branchName = (v) => (v && v !== 'HEAD' ? String(v).replace(/^refs\/heads\//, '') : undefined);
  const pr = Number(o.pr ?? pull.number ?? /^refs\/pull\/(\d+)\//.exec(e.GITHUB_REF ?? '')?.[1] ?? fromCi('pr'));
  const text = (v) => (typeof v === 'string' ? v.trim() : '') || undefined;
  return {
    repo: text(o.repo ?? (e.GITHUB_REPOSITORY ? `${e.GITHUB_SERVER_URL ?? 'https://github.com'}/${e.GITHUB_REPOSITORY}` : (fromCi('repo') ?? git('remote', 'get-url', 'origin')))),
    sha: text(o.sha ?? pull.head?.sha ?? fromCi('sha') ?? git('rev-parse', 'HEAD')),
    branch: text(o.branch ?? branchName(fromCi('branch') ?? git('rev-parse', '--abbrev-ref', 'HEAD')?.trim())),
    base: text(o.base ?? pull.base?.sha ?? fromCi('base')),
    baseBranch: text(o.baseBranch ?? branchName(fromCi('baseBranch'))),
    pr: Number.isInteger(pr) && pr > 0 ? pr : undefined,
    run: fromCi('run'),
  };
}

/** Reports that a build wrote, without those that are checked in as test data. */
function writtenReports(files) {
  const top = git('rev-parse', '--show-toplevel')?.trim();
  const tracked = new Set(top ? git('ls-files', '-z', '--full-name', ':/')?.split('\0').map((f) => resolve(top, f)) : []);
  return files.filter((f) => !tracked.has(resolve(f.path)));
}

/** The commit to compare the checkout with, fetched when CI made a shallow clone. */
function diffBase({ sha, base, baseBranch }) {
  const parents = [...(git('cat-file', '-p', 'HEAD') ?? '').split('\n\n')[0].matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]);
  const merged = parents.length === 2 && sha && parents[1].startsWith(sha);
  const from = merged ? parents[0] : (base ?? (baseBranch && git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}`)?.trim()));
  if (!from) return null;
  if (git('cat-file', '-e', `${from}^{commit}`) === null) git('fetch', '--quiet', '--no-tags', '--depth=1', 'origin', from);
  if (git('cat-file', '-e', `${from}^{commit}`) === null) return null;
  return merged ? from : git('merge-base', from, 'HEAD')?.trim() || from;
}

/** New and changed lines per file since `base`: { path: [[first, last], …] }. */
export function changedLines(diff) {
  const files = {};
  let path = null;
  let skip = 0;
  for (const line of diff.split('\n')) {
    if (skip > 0) {
      if (!line.startsWith('\\')) skip--;
      continue;
    }
    if (line.startsWith('+++ ')) path = line.startsWith('+++ b/') ? line.slice(6).replace(/\t$/, '') : null;
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const added = Number(hunk[3] ?? 1);
    skip = Number(hunk[1] ?? 1) + added;
    // Nobody reads thousands of separate changes to one file, and the server doesn't take more.
    if (path && added && (files[path] ??= []).length < 5000) files[path].push([Number(hunk[2]), Number(hunk[2]) + added - 1]);
  }
  return files;
}

const share = ({ lines, covered }) => (lines ? `${Math.floor((covered / lines) * 1000) / 10}%` : 'none');

/** Adds Markdown to the page of the CI run, where the CI system has one. */
function jobSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  try {
    writeFileSync(file, `${markdown}\n`, { flag: 'a' });
  } catch (err) {
    warn(`could not write the job summary: ${err.message}`);
  }
}

const GATE_MARKS = { passed: '✓', failed: '✗', warning: '!', no_data: '–', waiting: '…' };

function gateText(run) {
  const paintOf = { passed: c.green, failed: c.red, warning: c.yellow };
  const lines = [];
  for (const r of run.results) {
    const p = paintOf[r.outcome] ?? c.dim;
    lines.push(`  ${p(GATE_MARKS[r.outcome] ?? '?')} ${r.name}: ${r.summary}`);
    if (r.outcome !== 'passed') for (const item of r.items.slice(0, 20)) lines.push(c.dim(`      ${item}`));
  }
  const paintRun = { passed: c.green, failed: c.red }[run.status] ?? c.yellow;
  lines.push(paintRun(`${GATE_MARKS[run.status] ?? '…'} ${run.summary || 'Still waiting for results'}`), c.dim(`Details: ${run.url}`));
  return lines.join('\n');
}

function gateMarkdown(run) {
  const mark = { passed: '✅', failed: '❌', warning: '⚠️', no_data: '➖', waiting: '⏳' };
  const lines = [`### ${mark[run.status] ?? '⏳'} Quality gate: ${mdEscape(run.summary || 'still waiting for results')}`, ''];
  if (run.results.length) {
    lines.push('| | Rule | Result |', '|---|---|---|');
    for (const r of run.results) lines.push(`| ${mark[r.outcome] ?? ''} | ${mdEscape(r.name)} | ${[r.summary, ...(r.outcome === 'passed' ? [] : r.items.slice(0, 20))].map(mdEscape).join('<br>')} |`);
    lines.push('');
  }
  return [...lines, `<sub>[Details](${run.url})</sub>`].join('\n');
}

/** Reads JSON from the tool that is being imported from. `optional` answers become null, and a `question` is posted. */
async function fetchFromTool(o, tool, url, headers, { optional = false, question } = {}) {
  let res;
  for (let attempt = 1; ; attempt++) {
    if (o.debug) note(c.dim(`> ${question ? 'POST' : 'GET'} ${url}`));
    try {
      res = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': `opsvornctl/${VERSION}`, ...(question ? { 'content-type': 'application/json' } : {}), ...headers },
        ...(question ? { method: 'POST', body: JSON.stringify(question) } : {}),
        signal: AbortSignal.timeout(Math.max(1, Number(o.timeout) || 120) * 1000),
      });
    } catch (err) {
      fail(`Cannot reach ${tool.name} at ${new URL(url).origin}: ${causeOf(err)}`, tool.unreachable);
    }
    if (res.status !== 429 || attempt > 8) break;
    const seconds = Number(res.headers.get('retry-after') ?? res.headers.get('x-ratelimit-reset'));
    await res.arrayBuffer().catch(() => {});
    await new Promise((done) => setTimeout(done, Math.min(60, seconds > 0 ? seconds : 2 ** attempt) * 1000));
  }
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    if (optional && res.status !== 401) return null;
    fail(`${tool.name} returned ${res.status} ${res.statusText} for ${new URL(url).pathname}${text ? `: ${text}` : ''}`, res.status === 401 || res.status === 403 ? tool.access : undefined);
  }
  const data = await res.json().catch(() => undefined);
  if (data === undefined) fail(`${tool.name} did not answer with JSON at ${url}`, 'Check the address given with --from');
  return data;
}

const bearer = (token) => (token ? { authorization: `Bearer ${token}` } : {});

async function fetchGrafana(o, base) {
  const get = (path, options) => fetchFromTool(o, IMPORT_TOOLS.grafana, `${base}${path}`, bearer(process.env.GRAFANA_TOKEN), options);
  const found = [];
  const pageSize = 1000;
  for (let page = 1; page <= 100; page++) {
    const list = await get(`/api/search?type=dash-db&limit=${pageSize}&page=${page}`);
    if (!Array.isArray(list)) fail('Unexpected response from Grafana (expected a list of dashboards)');
    found.push(...list);
    if (list.length < pageSize) break;
  }
  const files = [];
  for (let i = 0; i < found.length; i += 8) {
    const batch = await Promise.all(found.slice(i, i + 8).map((d) => get(`/api/dashboards/uid/${encodeURIComponent(d.uid)}`)));
    batch.forEach((d, j) => files.push({ name: `${found[i + j].title ?? found[i + j].uid}.json`, text: JSON.stringify(d.dashboard ?? d) }));
  }
  const rules = await get('/api/v1/provisioning/alert-rules', { optional: true });
  if (rules === null) warn('the alert rules were not read: the token needs permission to read alert provisioning');
  else if (rules.length) files.push({ name: 'alert-rules.json', text: JSON.stringify(rules) });
  note(c.dim(`Fetched ${plural(found.length, 'dashboard')}${rules ? ` and ${plural(rules.length, 'alert rule')}` : ''} from ${base}.`));
  return files;
}

async function fetchPrometheus(o, base) {
  const answer = await fetchFromTool(o, IMPORT_TOOLS.prometheus, `${base}/api/v1/rules`, bearer(process.env.PROMETHEUS_TOKEN));
  const groups = answer?.data?.groups ?? [];
  note(c.dim(`Fetched ${plural(groups.reduce((n, g) => n + (g.rules?.length ?? 0), 0), 'rule')} from ${base}.`));
  return groups.length ? [{ name: 'rules.json', text: JSON.stringify({ groups }) }] : [];
}

/** Apps that come with Splunk and watch Splunk itself. */
const SPLUNK_OWN = /^(splunk_\w+|splunk-dashboard-studio|Splunk\w*Forwarder|SplunkDeploymentServerConfig|introspection_generator_addon|alert_(logevent|webhook)|journald_input|python_upgrade_readiness_app|launcher|learned|legacy|sample_app)$/;

async function fetchSplunk(o, base) {
  const only = csvList(o.app);
  const get = async (path, name, options) => {
    const answer = await fetchFromTool(o, IMPORT_TOOLS.splunk, `${base}/servicesNS/-/-/${path}?output_mode=json&count=0`, bearer(process.env.SPLUNK_TOKEN), options);
    if (!answer) warn(`the ${name} were not read: the token needs permission to read ${path}`);
    return (answer?.entry ?? []).map((e) => ({
      name: e.name,
      id: e.id,
      app: e.acl?.app ?? '',
      // What came with Splunk's own search app can't be removed there.
      shipped: SPLUNK_OWN.test(e.acl?.app ?? '') || (e.acl?.app === 'search' && e.acl.removable === false),
      content: Object.fromEntries(Object.entries(e.content ?? {}).filter(([k, v]) => v !== '' && v !== null && !/^(display|request|embed|durable)\b/.test(k))),
    }));
  };
  const wanted = (e) => (only.length ? only.includes(e.app) : !e.shipped);
  const searches = (await get('saved/searches', 'saved searches')).filter(wanted);
  const views = (await get('data/ui/views', 'dashboards', { optional: true })).filter((e) => wanted(e) && /^\s*(<\?xml[^>]*>\s*)?(<!--[^]*?-->\s*)*<(dashboard|form)\b/.test(e.content['eai:data'] ?? ''));
  // Searches may use macros and event types of any app.
  const macros = await get('configs/conf-macros', 'macros', { optional: true });
  const eventTypes = await get('saved/eventtypes', 'event types', { optional: true });
  note(c.dim(`Fetched ${plural(searches.length, 'saved search', 'saved searches')} and ${plural(views.length, 'dashboard')} from ${base}.`));
  if (!searches.length && !views.length) return [];
  const file = (name, entries) => ({ name, text: JSON.stringify({ entry: entries.map(({ name: n, id, content }) => ({ name: n, id, content })) }) });
  return [file('macros.json', macros), file('eventtypes.json', eventTypes), file('saved searches', searches), file('dashboards', views)].filter((f) => f.text !== '{"entry":[]}');
}

const IMPORT_PARTS = ['monitors', 'dashboards', 'tests'];

/** Which parts to read. A part that the key can't read is an error only when it was asked for by name. */
function importParts(o, name) {
  const only = csvList(o.only);
  for (const part of only) if (!IMPORT_PARTS.includes(part)) fail(`--only "${part}" must be one of ${IMPORT_PARTS.join(', ')}`);
  return {
    wanted: (part) => !only.length || only.includes(part),
    refused: (what, needs) => {
      if (only.length) fail(`${name} refused to list the ${what}`, needs[0].toUpperCase() + needs.slice(1));
      warn(`the ${what} were not read: ${needs}`);
      return [];
    },
  };
}

/** The answers for many items, asked for a few at a time. */
async function inBatches(items, load) {
  const found = [];
  for (let i = 0; i < items.length; i += 8) found.push(...(await Promise.all(items.slice(i, i + 8).map(load))));
  return found;
}

async function fetchDynatrace(o, base) {
  const tool = IMPORT_TOOLS.dynatrace;
  const token = process.env.DYNATRACE_TOKEN;
  const platformToken = process.env.DYNATRACE_PLATFORM_TOKEN;
  if (!token && !platformToken) fail('--from needs DYNATRACE_TOKEN or DYNATRACE_PLATFORM_TOKEN in the environment', tool.access);
  const { wanted, refused } = importParts(o, tool.name);
  // An environment in Dynatrace's cloud answers at two addresses: one for its API, one for its apps.
  const cloud = /^https:\/\/([\w-]+)\.(?:live|apps)\.dynatrace\.com$/i.exec(base);
  const files = [];
  const counts = { alert: 0, dashboard: 0, 'synthetic test': 0 };
  let shipped = 0;
  if (token) {
    const get = (path, options) => fetchFromTool(o, tool, `${cloud ? `https://${cloud[1]}.live.dynatrace.com` : base}${path}`, { authorization: `Api-Token ${token}` }, options);
    if (wanted('monitors')) {
      const items = [];
      let page = new URLSearchParams({ schemaIds: 'builtin:anomaly-detection.metric-events,builtin:davis.anomaly-detectors', fields: 'objectId,schemaId,scope,value', pageSize: '500' });
      while (page) {
        const answer = await get(`/api/v2/settings/objects?${page}`, { optional: true });
        if (!answer) refused('alerts', 'the token needs the scope settings.read');
        items.push(...(answer?.items ?? []));
        page = answer?.nextPageKey ? new URLSearchParams({ nextPageKey: answer.nextPageKey }) : null;
      }
      counts.alert = items.length;
      if (items.length) files.push({ name: 'alerts.json', text: JSON.stringify({ items }) });
    }
    if (wanted('dashboards')) {
      const all = (await get('/api/config/v1/dashboards', { optional: true }))?.dashboards ?? refused('classic dashboards', 'the token needs the scope ReadConfig');
      const own = all.filter((d) => d.owner !== 'Dynatrace');
      shipped += all.length - own.length;
      const found = await inBatches(own, (d) => get(`/api/config/v1/dashboards/${encodeURIComponent(d.id)}`));
      found.forEach((d, i) => files.push({ name: `${own[i].name ?? own[i].id}.json`, text: JSON.stringify(d) }));
      counts.dashboard += own.length;
    }
    if (wanted('tests')) {
      const list = (await get('/api/v1/synthetic/monitors', { optional: true }))?.monitors ?? refused('synthetic monitors', 'the token needs the scope ReadSyntheticData');
      const monitors = await inBatches(list, (m) => get(`/api/v1/synthetic/monitors/${encodeURIComponent(m.entityId)}`));
      counts['synthetic test'] = monitors.length;
      if (monitors.length) files.push({ name: 'synthetic monitors.json', text: JSON.stringify({ monitors }) });
    }
  } else if (['monitors', 'tests'].some(wanted)) {
    warn('alerts, classic dashboards and synthetic monitors were not read: they need DYNATRACE_TOKEN, an access token');
  }
  if (wanted('dashboards')) {
    if (platformToken) {
      const get = (path, options) => fetchFromTool(o, tool, `${cloud ? `https://${cloud[1]}.apps.dynatrace.com` : base}/platform/document/v1/documents${path}`, bearer(platformToken), options);
      const documents = [];
      let key = '';
      do {
        const answer = await get(`?${new URLSearchParams({ filter: "type='dashboard'", 'add-fields': 'originExtensionId', ...(key ? { 'page-key': key } : {}) })}`, { optional: true });
        documents.push(...(answer?.documents ?? refused('dashboards of the Dashboards app', 'the platform token needs the scope document:documents:read')));
        key = answer?.nextPageKey;
      } while (key);
      const own = documents.filter((d) => !d.originAppId && !d.originExtensionId);
      shipped += documents.length - own.length;
      const found = await inBatches(own, (d) => get(`/${encodeURIComponent(d.id)}/content`));
      found.forEach((content, i) => files.push({ name: `${own[i].name}.json`, text: JSON.stringify({ id: own[i].id, name: own[i].name, type: 'dashboard', content }) }));
      counts.dashboard += own.length;
    } else if (cloud) {
      warn('dashboards of the Dashboards app were not read: they need DYNATRACE_PLATFORM_TOKEN, a platform token with the scope document:documents:read. Or download them there and pass the files');
    }
  }
  note(c.dim(`Fetched ${Object.entries(counts).map(([what, n]) => plural(n, what)).join(', ')} from ${base}.${shipped ? ` Left out ${plural(shipped, 'dashboard')} that came with Dynatrace.` : ''}`));
  return files;
}

/** Where New Relic answers, by its regions: NerdGraph, and the API that conditions on hosts are still read from. */
const NEW_RELIC_REGIONS = {
  us: ['https://api.newrelic.com/graphql', 'https://infra-api.newrelic.com/v2'],
  eu: ['https://api.eu.newrelic.com/graphql', 'https://infra-api.eu.newrelic.com/v2'],
  jp: ['https://api.jp.newrelic.com/graphql', 'https://infra-api.jp.nr-data.net/v2'],
};

function newRelicAddress(o, which = 0) {
  const region = String(o.region ?? process.env.NEW_RELIC_REGION ?? 'us').toLowerCase();
  if (!Object.hasOwn(NEW_RELIC_REGIONS, region)) fail(`--region "${region}" must be one of ${Object.keys(NEW_RELIC_REGIONS).join(', ')}`);
  return process.env[['NEW_RELIC_NERDGRAPH_API_URL', 'NEW_RELIC_INFRASTRUCTURE_API_URL'][which]] || NEW_RELIC_REGIONS[region][which];
}

async function fetchNewRelic(o, base) {
  const tool = IMPORT_TOOLS.newrelic;
  const key = process.env.NEW_RELIC_API_KEY;
  if (!key) fail('--api needs NEW_RELIC_API_KEY in the environment', tool.access);
  const { wanted, refused } = importParts(o, tool.name);
  /** NerdGraph answers with what it could read, and null for the rest. */
  const ask = async (query, variables = {}) => {
    const { data, errors } = await fetchFromTool(o, tool, base, { 'API-Key': key }, { question: { query, variables } });
    if (!data?.actor) fail(`${tool.name} answered: ${errors?.[0]?.message ?? 'nothing'}`, tool.access);
    return data.actor;
  };
  /** Everything of a list that comes in pages, or null when it can't be read. */
  const all = async (query, variables, pick) => {
    const found = [];
    for (let cursor = null; ; ) {
      const page = pick(await ask(query, { ...variables, cursor }));
      if (!page) return null;
      found.push(...(page.items ?? []));
      if (!page.nextCursor || page.nextCursor === cursor) return found;
      cursor = page.nextCursor;
    }
  };
  const only = csvList(o.account ?? process.env.NEW_RELIC_ACCOUNT_ID).map(String);
  const accounts = (await ask('{ actor { accounts { id name } } }')).accounts ?? [];
  for (const id of only) if (!accounts.some((a) => String(a.id) === id)) fail(`The key can't read the account ${id}`, `It can read ${accounts.map((a) => `${a.id} (${a.name})`).join(', ') || 'no account'}`);
  const read = accounts.filter((a) => !only.length || only.includes(String(a.id)));
  const own = (e) => read.some((a) => a.id === e.accountId);
  const files = [];
  const counts = { 'alert condition': 0, dashboard: 0, 'synthetic test': 0 };

  if (wanted('monitors')) {
    for (const account of read) {
      const list = (field, items, fields) =>
        all(`query ($account: Int!, $cursor: String) { actor { account(id: $account) { alerts { ${field}(cursor: $cursor) { nextCursor ${items} { ${fields} } } } } } }`, { account: account.id }, (actor) => {
          const page = actor.account?.alerts?.[field];
          return page && { items: page[items], nextCursor: page.nextCursor };
        });
      const policies = (await list('policiesSearch', 'policies', 'id name')) ?? refused(`alerts of the account ${account.id}`, 'the user of the key needs to see the alerts of the account');
      const nrqlConditions = policies.length
        ? ((await list(
            'nrqlConditionsSearch',
            'nrqlConditions',
            'id name type enabled description policyId runbookUrl violationTimeLimitSeconds nrql { query } signal { aggregationWindow aggregationMethod aggregationDelay aggregationTimer evaluationDelay fillOption fillValue slideBy } terms { operator priority threshold thresholdDuration thresholdOccurrences } expiration { expirationDuration openViolationOnExpiration closeViolationsOnExpiration } ... on AlertsNrqlBaselineCondition { baselineDirection }',
          )) ?? [])
        : [];
      let hosts = true;
      const onHosts = await inBatches(policies, async (p) => {
        const found = [];
        for (let offset = 0; hosts; offset += 50) {
          const page = await fetchFromTool(o, tool, `${newRelicAddress(o, 1)}/alerts/conditions?${new URLSearchParams({ policy_id: p.id, limit: '50', offset: String(offset) })}`, { 'Api-Key': key }, { optional: true });
          if (!page) hosts = false;
          found.push(...(page?.data ?? []));
          if (!(page?.data?.length >= 50)) break;
        }
        return found;
      });
      const infrastructureConditions = onHosts.flat();
      if (!hosts) warn(`the conditions on hosts of the account ${account.id} were not read: ${tool.name} refused to list them`);
      const n = nrqlConditions.length + infrastructureConditions.length;
      counts['alert condition'] += n;
      if (n) files.push({ name: `alert conditions of ${account.name ?? account.id}.json`, text: JSON.stringify({ account: account.id, policies, nrqlConditions, infrastructureConditions }) });
    }
  }
  const search = (query, fields) =>
    all(`query ($cursor: String) { actor { entitySearch(query: ${JSON.stringify(query)}) { results(cursor: $cursor) { nextCursor entities { guid name accountId ${fields} } } } } }`, {}, (actor) => {
      const page = actor.entitySearch?.results;
      return page && { items: page.entities, nextCursor: page.nextCursor };
    });
  if (wanted('dashboards')) {
    const found = (await search("type = 'DASHBOARD'", '... on DashboardEntityOutline { dashboardParentGuid }')) ?? refused('dashboards', 'the user of the key needs to see the dashboards');
    // Every page is listed next to its dashboard.
    const dashboards = await inBatches(found.filter((d) => own(d) && !d.dashboardParentGuid), async (d) => {
      const { entity } = await ask(
        `{ actor { entity(guid: ${JSON.stringify(d.guid)}) { ... on DashboardEntity { guid name description pages { guid name description widgets { id title layout { column row width height } visualization { id } rawConfiguration } } variables { name title type isMultiSelection replacementStrategy items { title value } defaultValues { value { string } } nrqlQuery { accountIds query } } } } } }`,
      );
      if (!entity) warn(`the dashboard "${d.name}" was not read: ${tool.name} refused to show it`);
      return entity;
    });
    for (const d of dashboards) if (d) files.push({ name: `${d.name}.json`, text: JSON.stringify(d) });
    counts.dashboard = dashboards.filter(Boolean).length;
  }
  if (wanted('tests')) {
    const found = (await search("domain = 'SYNTH' AND type = 'MONITOR'", '... on SyntheticMonitorEntityOutline { monitorType monitoredUrl period monitorSummary { status } tags { key values } }')) ?? refused('synthetic monitors', 'the user of the key needs to see the synthetic monitors');
    const monitors = await inBatches(found.filter(own), async (m) => {
      const part = /^SCRIPT_/.test(m.monitorType) ? 'script { text }' : m.monitorType === 'STEP_MONITOR' ? 'steps { ordinal type values }' : null;
      if (!part) return m;
      const answer = await ask(`{ actor { account(id: ${Number(m.accountId)}) { synthetics { ${part.replace(' ', `(monitorGuid: ${JSON.stringify(m.guid)}) `)} } } } }`);
      return { ...m, ...answer.account?.synthetics };
    });
    counts['synthetic test'] = monitors.length;
    if (monitors.length) files.push({ name: 'synthetic monitors.json', text: JSON.stringify({ monitors }) });
  }
  // Queries name applications and hosts by ids that only New Relic can resolve.
  const ids = [...new Set(files.flatMap((f) => f.text.match(/[A-Za-z0-9+/]{14,}={0,2}/g) ?? []))].filter((id) => /^\d+\|(?!VIZ\|)[A-Z]+\|\w+\|/.test(Buffer.from(id, 'base64').toString('latin1')));
  const entities = [];
  for (let i = 0; i < ids.length; i += 25) entities.push(...((await ask(`{ actor { entities(guids: ${JSON.stringify(ids.slice(i, i + 25))}) { guid name } } }`)).entities ?? []).filter(Boolean));
  if (entities.length) files.push({ name: 'entities.json', text: JSON.stringify({ entities }) });
  note(c.dim(`Fetched ${Object.entries(counts).map(([what, n]) => plural(n, what)).join(', ')} from ${plural(read.length, 'account')} of ${tool.name}.`));
  return Object.values(counts).some(Boolean) ? files : [];
}

function datadogAddress(o) {
  const site = String(o.ddSite ?? process.env.DD_SITE ?? 'datadoghq.com').replace(/^https?:\/\//, '').replace(/^api\./, '').replace(/\/+$/, '');
  const base = String(o.ddUrl ?? `https://api.${site}`).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) fail(`Invalid --dd-url "${o.ddUrl}"`);
  return base;
}

async function fetchDatadog(o, base) {
  const apiKey = process.env.DD_API_KEY;
  const appKey = process.env.DD_APP_KEY ?? process.env.DD_APPLICATION_KEY;
  if (!apiKey || !appKey) fail('--api needs DD_API_KEY and DD_APP_KEY in the environment', 'Use an application key with the scopes monitors_read, dashboards_read and synthetics_read');
  const tool = IMPORT_TOOLS.datadog;
  const get = (path, options) => fetchFromTool(o, tool, `${base}${path}`, { 'DD-API-KEY': apiKey, 'DD-APPLICATION-KEY': appKey }, options);
  const { wanted, refused } = importParts(o, tool.name);
  const files = [];
  const counts = [];
  if (wanted('monitors')) {
    const monitors = [];
    const pageSize = 1000;
    for (let page = 0; page < 100; page++) {
      const qs = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
      if (o.ddTags) qs.set('monitor_tags', o.ddTags);
      const list = await get(`/api/v1/monitor?${qs}`);
      if (!Array.isArray(list)) fail('Unexpected response from Datadog (expected a list of monitors)');
      monitors.push(...list);
      if (list.length < pageSize) break;
    }
    files.push({ name: 'monitors.json', text: JSON.stringify({ monitors }) });
    counts.push([monitors.length, 'monitor']);
  }
  if (wanted('dashboards')) {
    const found = (await get('/api/v1/dashboard', { optional: true }))?.dashboards ?? refused('dashboards', 'the application key needs the scope dashboards_read');
    const dashboards = [];
    for (let i = 0; i < found.length; i += 4) {
      dashboards.push(...(await Promise.all(found.slice(i, i + 4).map((d) => get(`/api/v1/dashboard/${encodeURIComponent(d.id)}`)))));
    }
    const packs = dashboards.some((d) => JSON.stringify(d).includes('"powerpack"')) ? await get('/api/v2/powerpacks?page[limit]=1000', { optional: true }) : null;
    if (packs?.data?.length) files.push({ name: 'powerpacks.json', text: JSON.stringify(packs) });
    files.push({ name: 'dashboards.json', text: JSON.stringify({ dashboards }) });
    counts.push([dashboards.length, 'dashboard']);
  }
  if (wanted('tests')) {
    const list = (await get('/api/v1/synthetics/tests', { optional: true }))?.tests ?? refused('synthetic tests', 'the application key needs the scope synthetics_read');
    const tests = [];
    // The list leaves out the steps of browser tests.
    for (const t of list) tests.push(t.type === 'browser' ? ((await get(`/api/v1/synthetics/tests/browser/${encodeURIComponent(t.public_id)}`, { optional: true })) ?? t) : t);
    files.push({ name: 'tests.json', text: JSON.stringify({ tests }) });
    counts.push([tests.length, 'synthetic test']);
  }
  note(c.dim(`Fetched ${counts.map(([n, what]) => plural(n, what)).join(', ')} from ${base}.`));
  return counts.some(([n]) => n) ? files : [];
}

/** Tools whose exported files the server converts. `fetch` reads the same from the tool itself. */
const IMPORT_TOOLS = {
  grafana: {
    name: 'Grafana',
    match: /\.(json|ya?ml)$/i,
    files: 'dashboards or alert rules (*.json, *.yaml)',
    fetch: fetchGrafana,
    access: 'Set GRAFANA_TOKEN to a service account token with the Viewer role',
  },
  prometheus: {
    name: 'Prometheus',
    match: /\.(ya?ml|rules|json)$/i,
    files: 'rule files (*.yaml, *.yml, *.rules)',
    fetch: fetchPrometheus,
    access: 'Set PROMETHEUS_TOKEN if the server needs a bearer token',
  },
  datadog: {
    name: 'Datadog',
    match: /\.json$/i,
    files: 'monitors, dashboards or synthetic tests (*.json)',
    api: datadogAddress,
    fetch: fetchDatadog,
    needs: 'DD_API_KEY and DD_APP_KEY',
    access: 'Check DD_API_KEY, DD_APP_KEY and DD_SITE',
    unreachable: 'Check DD_SITE (e.g. datadoghq.eu, us3.datadoghq.com) or --dd-url',
  },
  dynatrace: {
    name: 'Dynatrace',
    match: /\.json$/i,
    files: 'dashboards, metric events, anomaly detectors or synthetic monitors (*.json)',
    fetch: fetchDynatrace,
    access: 'Set DYNATRACE_TOKEN to an access token with the scopes settings.read, ReadConfig and ReadSyntheticData, and DYNATRACE_PLATFORM_TOKEN to a platform token with document:documents:read',
    unreachable: 'Use the address of your environment, such as https://abc12345.live.dynatrace.com or https://dynatrace.example.com/e/ENVIRONMENT',
  },
  newrelic: {
    name: 'New Relic',
    match: /\.(json|ya?ml)$/i,
    files: 'alert conditions, dashboards or synthetic monitors (*.json, *.yaml)',
    api: newRelicAddress,
    fetch: fetchNewRelic,
    needs: 'NEW_RELIC_API_KEY',
    access: 'Set NEW_RELIC_API_KEY to a user key (it starts with NRAK-), and --region eu for accounts in Europe',
    unreachable: 'Check --region (us, eu or jp)',
  },
  splunk: {
    name: 'Splunk',
    match: /\.(conf|xml|json)$/i,
    files: 'savedsearches.conf, macros.conf, eventtypes.conf and dashboards (*.xml, *.json)',
    fetch: fetchSplunk,
    access: 'Set SPLUNK_TOKEN to an authentication token (Settings → Tokens)',
    unreachable: 'Splunk answers on its management port, usually 8089. If its certificate is self-signed, set NODE_EXTRA_CA_CERTS to the file of its CA',
  },
};

function importNotes(r) {
  const counts = Object.entries(r.counts ?? {}).filter(([, n]) => n);
  note(c.green(`Converted ${plural(r.documents?.length ?? 0, 'document')}${counts.length ? ` (${counts.map(([k, n]) => `${n} ${k}`).join(', ')})` : ''}.`));
  const list = (title, items, paint) => {
    if (!items?.length) return;
    note(paint(`${title} (${items.length}):`));
    for (const i of items.slice(0, 50)) note(`  - ${resOf(i) ? `${c.bold(resOf(i))}: ` : ''}${i.message}`);
    if (items.length > 50) note(`  … and ${items.length - 50} more`);
  };
  list('Review', r.todos, c.yellow);
  list('Not converted', r.skipped, c.dim);
  if (r.secretsStored?.length) {
    for (const s of r.secretsStored) note(c.green(`${s.created ? 'Created' : 'Updated'} secret ${s.name} (keys: ${s.keys.join(', ')}).`));
  } else if (r.secrets?.length) {
    const byName = new Map();
    for (const s of r.secrets) byName.set(s.name, [...(byName.get(s.name) ?? []), s.key]);
    note(c.yellow(`The documents reference ${plural(r.secrets.length, 'secret value')} that ${r.secrets.length === 1 ? 'was' : 'were'} not stored:`));
    for (const [name, keys] of byName) note(`  ${name}: ${keys.join(', ')}`);
    note(c.dim('Re-run with --store-secrets (admins) to store them, or create them with "opsvornctl secrets set NAME KEY=VALUE".'));
  }
}

// ---------------------------------------------------------------- commands

const COMMANDS = {
  validate: {
    group: 'Configuration as code',
    summary: 'Check files against the schema (offline by default)',
    usage: 'opsvornctl validate [PATH…] [--online] [--strict] [-o text|json]',
    description: [
      'Offline, opsvornctl checks YAML syntax, the JSON Schema of every kind, duplicate names and envRef values.',
      'With --online, the server also checks specs, references between documents and stored secrets.',
    ],
    flags: {
      ...DOC_FLAGS,
      online: { type: 'boolean', desc: 'Validate on the server (needs a login; reads nothing else, changes nothing)' },
      strict: { type: 'boolean', desc: 'Treat warnings as errors' },
      output: outputFlag(['text', 'json']),
    },
    examples: ['opsvornctl validate opsvorn/', 'opsvornctl validate --online -f monitors.yaml -f services.yaml', 'cat monitor.yaml | opsvornctl validate -'],
    async run({ o, args }) {
      const fmt = outputFormat(o, ['text', 'json']);
      const { files, vars } = await loadDocuments(o, args);
      let result;
      if (o.online) {
        const client = clientFor(o);
        result = await client.post('/gitops/validate', { files: files.map(({ path, content }) => ({ path, content })) });
        result.warnings ??= [];
        for (const n of result.env ?? []) if (!(n in vars.env)) result.warnings.push({ message: `envRef ${n} has no value: export ${n}, or pass --var ${n}=VALUE` });
      } else result = validateOffline(files, loadBundledSchema(), vars);
      const ok = result.valid && !(o.strict && result.warnings.length);
      if (fmt === 'json') {
        out(json({ ...result, valid: ok, mode: o.online ? 'online' : 'offline', files: files.length }));
        return ok ? 0 : 1;
      }
      for (const e of result.errors) out(`${c.red('✗')} ${fmtIssue(e)}`);
      for (const w of result.warnings) out(`${c.yellow('!')} ${fmtIssue(w)}`);
      const kinds = Object.entries(result.kinds ?? {})
        .map(([k, n]) => `${n} ${k}`)
        .join(', ');
      if (ok) out(c.green(`✓ ${plural(result.documents, 'document')} valid${kinds ? ` (${kinds})` : ''}`) + c.dim(o.online ? '' : ' [offline]'));
      else {
        const what = [result.errors.length ? plural(result.errors.length, 'error') : '', o.strict && result.warnings.length ? plural(result.warnings.length, 'warning') : ''].filter(Boolean).join(' and ');
        out(c.red(`✗ ${what} in ${plural(files.length, 'file')}`));
      }
      return ok ? 0 : 1;
    },
  },

  diff: {
    group: 'Configuration as code',
    summary: 'Show what an apply would change (exit 2 when there are changes)',
    usage: 'opsvornctl diff [PATH…] [--prune] [-o text|json|markdown]',
    description: ['Plans the files on the server without storing the plan. Exit codes: 0 no changes, 2 changes, 1 invalid or error.'],
    flags: { ...DOC_FLAGS, ...RUN_FLAGS, output: outputFlag(PLAN_FORMATS), out: OUT_FLAG, full: FULL_FLAG },
    examples: ['opsvornctl diff opsvorn/', 'opsvornctl diff opsvorn/ --prune --var CHECKOUT_API_URL=https://shop.example.com'],
    async run({ o, args }) {
      const fmt = planFormat(o);
      const client = clientFor(o);
      const { files, vars } = await loadDocuments(o, args);
      const { plan } = await client.post('/gitops/plan', { ...runBody(o, files, vars), save: false });
      printPlan(o, plan, fmt);
      envHint(plan, vars);
      return plan.errors?.length ? 1 : hasWork(plan) ? 2 : 0;
    },
  },

  plan: {
    group: 'Configuration as code',
    summary: 'Plan the files and store the plan for review',
    usage: 'opsvornctl plan [PATH…] [--prune] [--detailed-exitcode] [-o text|json|markdown] [--out FILE]',
    description: [
      'The stored plan appears in the web app (Config as code → Plans), where it can be approved or discarded,',
      'and "opsvornctl apply --plan ID" applies exactly what was reviewed (changes that moved since are skipped).',
    ],
    flags: {
      ...DOC_FLAGS,
      ...RUN_FLAGS,
      save: { type: 'boolean', desc: 'Store the plan (default; --no-save only shows it)' },
      'detailed-exitcode': { type: 'boolean', desc: 'Exit 2 when the plan has changes (0 none, 1 invalid or error)' },
      output: outputFlag(PLAN_FORMATS),
      out: OUT_FLAG,
      full: FULL_FLAG,
    },
    examples: ['opsvornctl plan opsvorn/', 'opsvornctl plan opsvorn/ -o markdown --out plan.md --detailed-exitcode'],
    async run({ o, args }) {
      const fmt = planFormat(o);
      const client = clientFor(o);
      const { files, vars } = await loadDocuments(o, args);
      const { plan } = await client.post('/gitops/plan', { ...runBody(o, files, vars), save: o.save !== false });
      printPlan(o, plan, fmt);
      envHint(plan, vars);
      if (fmt === 'text' && plan.id && (plan.status === 'planned' || plan.status === 'pending_approval')) {
        note(c.dim(`Saved plan ${plan.id}. Apply it with "opsvornctl apply --plan ${short(plan.id)}".`));
      }
      if (plan.errors?.length) return 1;
      return o.detailedExitcode && hasWork(plan) ? 2 : 0;
    },
  },

  apply: {
    group: 'Configuration as code',
    summary: 'Apply files or a stored plan',
    usage: 'opsvornctl apply [PATH…] [--yes] [--prune] [--dry-run] | opsvornctl apply --plan ID',
    description: [
      'Without --yes, opsvornctl shows the plan and asks before changing anything (in a terminal).',
      'In CI pass --yes. Changes run through the regular API with your role; each resource is reported.',
    ],
    flags: {
      ...DOC_FLAGS,
      ...RUN_FLAGS,
      yes: { type: 'boolean', short: 'y', desc: 'Apply without asking' },
      'auto-approve': { type: 'boolean', desc: 'Same as --yes' },
      plan: { type: 'string', arg: 'ID', desc: 'Apply a stored plan (an id or its first characters)' },
      'dry-run': { type: 'boolean', desc: 'Only show the plan; nothing is stored or changed' },
      output: outputFlag(PLAN_FORMATS),
      out: OUT_FLAG,
      full: FULL_FLAG,
    },
    examples: ['opsvornctl apply opsvorn/', 'opsvornctl apply opsvorn/ --yes --prune', 'opsvornctl apply --plan 5f3c9a1e'],
    async run({ o, args }) {
      const fmt = planFormat(o);
      const client = clientFor(o);
      if (o.plan) {
        if (args.length || o.file?.length) fail('--plan applies a stored plan; do not pass files as well');
        const id = await resolvePlanId(client, o.plan);
        const { plan } = await client.post(`/gitops/plans/${id}/apply`);
        printApplied(o, plan, fmt);
        return applyExit(plan);
      }
      const { files, vars } = await loadDocuments(o, args);
      const body = runBody(o, files, vars);
      if (o.dryRun) {
        const { plan } = await client.post('/gitops/apply', { ...body, dryRun: true });
        printPlan(o, plan, fmt);
        envHint(plan, vars);
        return plan.errors?.length ? 1 : 0;
      }
      if (o.yes || o.autoApprove) {
        const { plan } = await client.post('/gitops/apply', body);
        printApplied(o, plan, fmt);
        envHint(plan, vars);
        return applyExit(plan);
      }
      if (fmt !== 'text' || !interactive()) fail('apply needs a confirmation', 'Pass --yes to apply without a prompt (CI), or review first with "opsvornctl plan"');
      const { plan } = await client.post('/gitops/plan', { ...body, save: true });
      out(renderPlanText(plan, { full: o.full }));
      envHint(plan, vars);
      if (plan.errors?.length) return 1;
      if (!hasWork(plan)) return 0;
      out('');
      let approved = false;
      try {
        approved = await confirm('Apply these changes?');
      } finally {
        if (!approved && plan.id) await client.post(`/gitops/plans/${plan.id}/discard`).catch(() => {});
      }
      if (!approved) {
        out('Apply cancelled; the plan was discarded.');
        return 1;
      }
      const { plan: applied } = await client.post(`/gitops/plans/${plan.id}/apply`);
      out(renderApplyText(applied));
      return applyExit(applied);
    },
  },

  export: {
    group: 'Configuration as code',
    summary: 'Write live resources as YAML documents',
    usage: 'opsvornctl export [KIND…] [-d DIR | --out FILE | --tar FILE] [--managed] [--source NAME]',
    description: [
      'The documents apply cleanly: exporting, then planning the result, shows no changes.',
      'Secrets are written as secretRef references, never as values.',
    ],
    flags: {
      dir: { type: 'string', short: 'd', arg: 'DIR', desc: 'Write one file per kind into DIR' },
      out: OUT_FLAG,
      tar: { type: 'string', arg: 'FILE', desc: 'Write a .tar archive of the files' },
      output: outputFlag(['yaml', 'json']),
      kind: { type: 'list', short: 'k', arg: 'KINDS', desc: 'Only these kinds (arguments work too)' },
      resource: { type: 'list', short: 'r', arg: 'KIND/NAME', desc: 'Only these resources' },
      managed: { type: 'boolean', desc: 'Only resources that are managed by code' },
      source: { type: 'string', arg: 'NAME', desc: 'Only resources of this Git source ("manual" for CLI/API applies)' },
      dependencies: { type: 'boolean', desc: 'Include resources the selection references (default; --no-dependencies)' },
      ids: { type: 'boolean', desc: 'Record resource ids (opsvorn.com/id annotations) to keep bindings across renames' },
    },
    examples: ['opsvornctl export -d opsvorn/', 'opsvornctl export monitors services > current.yaml', 'opsvornctl export --managed --source platform-config --tar config.tar'],
    async run({ o, args }) {
      if ([o.dir, o.tar, o.out].filter(Boolean).length > 1) fail('Use only one of --dir, --out and --tar');
      const client = clientFor(o);
      const kinds = [...csvList(o.kind), ...args.flatMap((a) => csvList([a]))];
      const query = {
        kinds: kinds.join(',') || undefined,
        resources: csvList(o.resource).join(',') || undefined,
        managedOnly: o.managed ? 'true' : undefined,
        sourceId: await sourceIdOf(client, o.source),
        dependencies: o.dependencies === false ? 'false' : undefined,
        ids: o.ids ? 'true' : undefined,
      };
      if (o.dir) {
        const data = await client.get('/gitops/export', { ...query, format: 'files' });
        const root = resolve(o.dir);
        mkdirSync(root, { recursive: true });
        const written = new Set();
        for (const f of data.files ?? []) {
          const target = resolve(root, f.path);
          if (!target.startsWith(root + sep)) fail(`Refusing to write outside ${o.dir}: ${f.path}`);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, f.content);
          written.add(target);
        }
        const existing = [];
        walkDir(root, existing, (n) => CONFIG_FILE_RE.test(n));
        const stale = existing.filter((p) => !written.has(p));
        note(c.green(`Exported ${plural(data.documents ?? 0, 'document')} to ${o.dir} (${plural(written.size, 'file')}).`));
        if (stale.length) {
          const names = stale.map((p) => relative(root, p).split(sep).join('/'));
          warn(`${plural(stale.length, 'other file')} in ${o.dir} ${stale.length === 1 ? 'was' : 'were'} left as is: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}`);
        }
        printExportNotes(data);
        return 0;
      }
      const format = o.tar ? 'tar' : outputFormat(o, ['yaml', 'json']);
      const { res, body } = await client.request('GET', '/gitops/export', { raw: true, query: { ...query, format } });
      const count = Number(res.headers.get('x-opsvorn-documents') ?? '0');
      if (o.tar) {
        const target = resolve(o.tar);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, body);
        note(c.green(`Wrote ${o.tar} (${plural(count, 'document')}).`));
      } else {
        emit(o, body.toString('utf8'));
        if (o.out) note(c.dim(`${plural(count, 'document')} exported.`));
      }
      const skipped = res.headers.get('x-opsvorn-skipped-kinds');
      if (skipped) warn(`skipped kinds your role cannot read: ${skipped}`);
      return 0;
    },
  },

  get: {
    group: 'Configuration as code',
    summary: 'List resources, or print one as YAML',
    usage: 'opsvornctl get [KIND [NAME…]] [-o table|wide|name|json | -o yaml|json]',
    flags: {
      output: { type: 'string', short: 'o', arg: 'FORMAT', desc: 'Lists: table, wide, name or json. One resource: yaml or json' },
      managed: { type: 'boolean', desc: 'Only resources that are managed by code' },
      ids: { type: 'boolean', desc: 'Include the opsvorn.com/id annotation in YAML' },
      out: OUT_FLAG,
    },
    examples: ['opsvornctl get', 'opsvornctl get monitors --managed', 'opsvornctl get monitor checkout-api', 'opsvornctl get services -o name'],
    async run({ o, args }) {
      const client = clientFor(o);
      if (args.length >= 2) {
        const [kind, ...names] = args;
        const format = outputFormat(o, ['yaml', 'json']);
        const fetchDocs = async (list) => {
          const { res, body } = await client.request('GET', '/gitops/export', {
            raw: true,
            query: { resources: list.map((n) => `${kind}/${n}`).join(','), dependencies: 'false', format, ids: o.ids ? 'true' : undefined },
          });
          return { count: Number(res.headers.get('x-opsvorn-documents') ?? '0'), body };
        };
        let r = await fetchDocs(names);
        if (r.count < names.length && names.some((n) => n !== n.toLowerCase())) r = await fetchDocs([...new Set([...names, ...names.map((n) => n.toLowerCase())])]);
        if (!r.count) fail(names.length === 1 ? `${kind} "${names[0]}" not found` : `None of these ${kind} resources exist`, `List them with "opsvornctl get ${kind}"`);
        if (r.count < names.length) warn(`${plural(names.length - r.count, 'resource')} not found`);
        emit(o, r.body.toString('utf8'));
        return 0;
      }
      const format = outputFormat(o, ['table', 'wide', 'name', 'json']);
      const data = await client.get('/gitops/resources', args[0] ? { kind: args[0] } : undefined);
      for (const e of data.errors ?? []) warn(typeof e === 'string' ? e : `${e.kind}: ${e.error ?? e.message}`);
      let items = data.items ?? [];
      if (o.managed) items = items.filter((i) => i.managed);
      if (format === 'json') return emit(o, json(items)), 0;
      if (format === 'name') {
        if (items.length) emit(o, items.map((i) => `${i.kind}/${i.name}`).join('\n'));
        return 0;
      }
      if (!items.length) {
        note(`No ${args[0] ? `${args[0]} ` : ''}resources${o.managed ? ' managed by code' : ''}.`);
        return 0;
      }
      const wide = format === 'wide';
      const one = !!args[0];
      const managedBy = (i) => (i.managed ? (i.sourceName ?? (i.sourceId ? 'git source' : 'code (manual)')) : '');
      const drift = (i) => (i.missing ? c.red('missing') : i.driftStatus ? statusPaint(i.driftStatus) : '');
      const headers = [...(one ? [] : ['KIND']), 'NAME', 'DISPLAY NAME', 'MANAGED BY', 'DRIFT', ...(wide ? ['FILE', 'APPLIED', 'ID'] : [])];
      const rows = items.map((i) => [
        ...(one ? [] : [i.kind]),
        i.name,
        i.display && i.display !== i.name ? firstLine(i.display, 40) : '',
        managedBy(i),
        drift(i),
        ...(wide ? [i.path ?? '', i.appliedAt ? ago(i.appliedAt) : '', i.id] : []),
      ]);
      emit(o, table(headers, rows));
      return 0;
    },
  },

  delete: {
    group: 'Configuration as code',
    summary: 'Delete a resource',
    usage: 'opsvornctl delete KIND NAME [--yes] [--force]',
    description: ['NAME is the document name, the display name or the id. Resources a Git source manages need --force (admins).'],
    flags: {
      yes: { type: 'boolean', short: 'y', desc: 'Delete without asking' },
      force: { type: 'boolean', desc: 'Delete even when a Git source manages it (its next sync recreates it unless it was removed from Git)' },
    },
    examples: ['opsvornctl delete monitor old-health-check', 'opsvornctl delete monitor old-health-check --yes'],
    async run({ o, args }) {
      const [kind, name] = args;
      if (!kind || !name || args.length > 2) fail('Usage: opsvornctl delete KIND NAME', 'e.g. opsvornctl delete monitor checkout-api');
      const client = clientFor(o);
      if (!o.yes) {
        if (!interactive()) fail(`Deleting ${kind}/${name} needs a confirmation`, 'Pass --yes');
        if (!(await confirm(`Delete ${kind}/${name}?`))) {
          out('Cancelled.');
          return 1;
        }
      }
      const r = await client.delete(`/gitops/resources/${encodeURIComponent(kind)}/${encodeURIComponent(name)}`, { force: o.force ? 'true' : undefined });
      for (const w of r.warnings ?? []) warn(w);
      out(r.deleted ? `Deleted ${r.kind}/${r.name}.` : `${r.kind}/${r.name} was already gone; its config-as-code binding was removed.`);
      return 0;
    },
  },

  secrets: {
    group: 'Configuration as code',
    summary: 'Manage stored secrets that documents reference (admins)',
    usage: 'opsvornctl secrets [list]\n       opsvornctl secrets set NAME KEY=VALUE… [--from-file KEY=PATH] [--from-env KEY=VAR] [--unset KEY]\n       opsvornctl secrets delete NAME [--force]',
    description: [
      'Documents reference credentials with secretRef: {name: NAME, key: KEY}; the values live only on the server, encrypted.',
      'Values are write-only: they are never printed or exported. "KEY=-" reads the value from stdin.',
    ],
    flags: {
      'from-file': { type: 'list', arg: 'KEY=PATH', desc: 'Set KEY to the content of a file' },
      'from-env': { type: 'list', arg: 'KEY=VAR', desc: 'Set KEY to the value of an environment variable' },
      unset: { type: 'list', arg: 'KEY', desc: 'Remove a key' },
      description: { type: 'string', arg: 'TEXT', desc: 'Description of the secret' },
      force: { type: 'boolean', desc: 'delete: also when documents use the secret' },
      yes: { type: 'boolean', short: 'y', desc: 'delete: without asking' },
      output: outputFlag(['table', 'json']),
    },
    examples: [
      'opsvornctl secrets set slack webhookUrl=https://hooks.slack.com/services/…',
      'printf %s "$PAGERDUTY_KEY" | opsvornctl secrets set pagerduty routingKey=-',
      'opsvornctl secrets set tls --from-file ca=./ca.pem --description "Internal CA"',
      'opsvornctl secrets delete old-webhook',
    ],
    async run({ o, args }) {
      const [sub = 'list', name, ...pairs] = args;
      const client = clientFor(o);
      if (sub === 'list' || sub === 'ls') {
        const fmt = outputFormat(o, ['table', 'json']);
        const { secrets } = await client.get('/gitops/secrets');
        if (fmt === 'json') return out(json(secrets)), 0;
        if (!secrets.length) return note('No stored secrets. Create one with "opsvornctl secrets set NAME KEY=VALUE".'), 0;
        out(
          table(
            ['NAME', 'KEYS', 'USED BY', 'UPDATED', 'DESCRIPTION'],
            secrets.map((s) => [
              s.name,
              s.keys.join(', '),
              s.usedBy.length ? s.usedBy.map((u) => `${u.kind}/${u.name}`).slice(0, 3).join(', ') + (s.usedBy.length > 3 ? ` +${s.usedBy.length - 3}` : '') : c.dim('unused'),
              ago(s.updatedAt),
              firstLine(s.description, 40),
            ]),
          ),
        );
        return 0;
      }
      if (sub === 'set') {
        if (!name) fail('Usage: opsvornctl secrets set NAME KEY=VALUE…');
        if (!/^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/.test(name)) fail(`Invalid secret name "${name}"`, 'Use lowercase letters, digits, ".", "_" and "-"');
        const data = {};
        const keyOf = (pair, label, value) => {
          const eq = pair.indexOf('=');
          if (eq < 1) fail(`${label}"${pair}" must look like KEY=${value}`);
          return [pair.slice(0, eq), pair.slice(eq + 1)];
        };
        let stdinUsed = false;
        for (const pair of pairs) {
          const [k, v] = keyOf(pair, '', 'VALUE');
          if (v === '-') {
            if (stdinUsed) fail('Only one key can be read from stdin');
            stdinUsed = true;
            data[k] = (await readStdin()).replace(/\r?\n$/, '');
          } else data[k] = v;
        }
        for (const pair of o.fromFile ?? []) {
          const [k, p] = keyOf(pair, '--from-file ', 'PATH');
          try {
            data[k] = readFileSync(resolve(p), 'utf8');
          } catch (err) {
            fail(`Cannot read ${p}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
          }
        }
        for (const pair of o.fromEnv ?? []) {
          const [k, v] = keyOf(pair, '--from-env ', 'VAR');
          if (process.env[v] === undefined) fail(`Environment variable ${v} is not set`);
          data[k] = process.env[v];
        }
        for (const k of csvList(o.unset)) data[k] = null;
        if (!Object.keys(data).length && o.description === undefined) fail('Nothing to set', 'Pass KEY=VALUE pairs, --from-file, --from-env, --unset or --description');
        const body = { data };
        if (o.description !== undefined) body.description = o.description;
        const r = await client.put(`/gitops/secrets/${encodeURIComponent(name)}`, body);
        out(`${r.created ? 'Created' : 'Updated'} secret ${r.secret.name}${r.secret.keys.length ? ` (keys: ${r.secret.keys.join(', ')})` : ' (no keys)'}.`);
        return 0;
      }
      if (sub === 'delete' || sub === 'rm') {
        if (!name || pairs.length) fail('Usage: opsvornctl secrets delete NAME');
        if (!o.yes) {
          if (!interactive()) fail(`Deleting secret ${name} needs a confirmation`, 'Pass --yes');
          if (!(await confirm(`Delete secret ${name}?`))) return out('Cancelled.'), 1;
        }
        try {
          await client.delete(`/gitops/secrets/${encodeURIComponent(name)}`, { force: o.force ? 'true' : undefined });
        } catch (err) {
          if (err.status === 409) err.hint = 'Pass --force to delete it anyway; documents that use it will fail to apply';
          throw err;
        }
        out(`Deleted secret ${name}.`);
        return 0;
      }
      fail(`Unknown subcommand "secrets ${sub}"`, 'Use: secrets list, secrets set, secrets delete');
    },
  },

  kinds: {
    group: 'Configuration as code',
    summary: 'List the resource kinds documents can declare',
    usage: 'opsvornctl kinds [-o table|json] [--offline]',
    flags: { output: outputFlag(['table', 'json']), offline: { type: 'boolean', desc: 'Use the schema bundled with opsvornctl instead of the server' } },
    examples: ['opsvornctl kinds'],
    async run({ o }) {
      const fmt = outputFormat(o, ['table', 'json']);
      let kinds = null;
      if (!o.offline) {
        try {
          kinds = (await clientFor(o).get('/gitops/kinds')).kinds;
        } catch (err) {
          if (!(err instanceof CliError)) throw err;
          note(c.dim(`${err.message}; showing the kinds of the schema bundled with opsvornctl.`));
        }
      }
      const online = !!kinds;
      kinds ??= offlineKinds(loadBundledSchema());
      if (fmt === 'json') return out(json(kinds)), 0;
      out(
        online
          ? table(
              ['KIND', 'PLURAL', 'CATEGORY', 'MANAGED', 'DRIFTED', 'WRITE ROLE', 'DEPENDS ON'],
              kinds.map((k) => [k.kind, k.plural, k.category, k.managed, k.drifted ? c.yellow(k.drifted) : 0, k.writeRole, (k.dependsOn ?? []).join(', ')]),
            )
          : table(['KIND', 'PLURAL', 'DESCRIPTION'], kinds.map((k) => [k.kind, k.plural, firstLine(k.description, 90)])),
      );
      return 0;
    },
  },

  schema: {
    group: 'Configuration as code',
    summary: 'Print the JSON Schema of documents (for editors and CI)',
    usage: 'opsvornctl schema [KIND] [--online] [--out FILE]',
    description: [
      'Editors validate and complete documents with the schema. Add this line at the top of a YAML file:',
      '  # yaml-language-server: $schema=https://YOUR-OPSVORN/api/v1/gitops/schema/all.json',
    ],
    flags: { online: { type: 'boolean', desc: 'Fetch the schema of the server instead of the bundled one' }, out: OUT_FLAG },
    examples: ['opsvornctl schema > opsvorn.schema.json', 'opsvornctl schema monitor --online'],
    async run({ o, args }) {
      if (args.length > 1) fail('Usage: opsvornctl schema [KIND]');
      let schema;
      if (o.online) schema = await clientFor(o, { requireToken: false }).get('/gitops/schema', args[0] ? { kind: args[0] } : undefined);
      else {
        const bundle = loadBundledSchema();
        schema = args[0] ? kindSchemaOffline(bundle, args[0]) : bundle;
      }
      emit(o, json(schema));
      return 0;
    },
  },

  drift: {
    group: 'Sources and history',
    summary: 'Show resources changed outside of code (exit 2 when drifted)',
    usage: 'opsvornctl drift [--check] [--source NAME|manual] [--kind KIND] [--all] [-o text|json]',
    description: [
      'Opsvorn compares managed resources with the state recorded at their last apply, in the background and on demand.',
      'Exit codes: 0 in sync, 2 drifted or missing, 1 check errors.',
    ],
    flags: {
      check: { type: 'boolean', desc: 'Check now instead of showing the last results' },
      source: { type: 'string', arg: 'NAME', desc: 'Only resources of this Git source ("manual" for CLI/API applies)' },
      kind: { type: 'list', short: 'k', arg: 'KINDS', desc: 'Only these kinds' },
      all: { type: 'boolean', desc: 'List resources that are in sync too' },
      output: outputFlag(['text', 'json']),
      full: FULL_FLAG,
    },
    examples: ['opsvornctl drift', 'opsvornctl drift --check --source platform-config'],
    async run({ o }) {
      const fmt = outputFormat(o, ['text', 'json']);
      const client = clientFor(o);
      const sourceId = await sourceIdOf(client, o.source);
      const kinds = csvList(o.kind);
      let check = null;
      if (o.check) {
        const body = {};
        if (sourceId !== undefined) body.sourceId = sourceId === 'manual' ? null : sourceId;
        if (kinds.length) body.kinds = kinds;
        check = (await client.post('/gitops/drift/check', body)).result;
      }
      const data = await client.get('/gitops/drift', { sourceId, all: o.all ? 'true' : undefined });
      const items = (data.items ?? []).filter((i) => !kinds.length || kinds.some((k) => kindMatches(i.kind, k)));
      const bad = items.filter((i) => i.status === 'drifted' || i.status === 'missing');
      const errors = items.filter((i) => i.status === 'error');
      const code = bad.length ? 2 : errors.length || check?.error ? 1 : 0;
      if (fmt === 'json') return out(json({ check, items, summary: data.summary })), code;
      if (check) {
        out(`Checked ${plural(check.checked, 'managed resource')}: ${check.inSync} in sync, ${check.drifted} drifted, ${check.missing} missing, ${check.errors} ${check.errors === 1 ? 'error' : 'errors'}.`);
        if (check.error) out(c.red(check.error));
      }
      const shown = items.filter((i) => o.all || i.status !== 'in_sync');
      if (shown.some((i) => i.drift?.length)) out(c.dim('Changes are shown as applied → live.'));
      for (const i of shown) {
        const sym = i.status === 'drifted' ? c.yellow('~') : i.status === 'missing' ? c.red('-') : i.status === 'error' ? c.red('✗') : i.status === 'in_sync' ? c.green('=') : c.dim('?');
        const scope = i.sourceName ?? (i.sourceId ? short(i.sourceId) : 'manual');
        const facts = [scope, i.path, i.checkedAt ? `checked ${ago(i.checkedAt)}` : 'not checked yet'].filter(Boolean).join(' · ');
        out(`${sym} ${c.bold(`${i.kind}/${i.name}`)}  ${statusPaint(i.status)}  ${c.dim(facts)}`);
        if (i.status === 'missing') out(`      ${c.red('deleted outside of code; the next apply recreates it')}`);
        if (i.error) out(`      ${c.red(i.error)}`);
        const diff = i.drift ?? [];
        const cap = o.full ? Infinity : 15;
        for (const d of diff.slice(0, cap)) out(`      ${diffLine(d)}`);
        if (diff.length > cap) out(c.dim(`      … ${diff.length - cap} more (show everything with --full)`));
      }
      const s = data.summary ?? {};
      const checked = s.lastCheckedAt ? `; last checked ${ago(s.lastCheckedAt)}` : '';
      if (!bad.length && !errors.length) out(c.green(`✓ No drift${s.total ? `: ${plural(s.total, 'managed resource')} as last applied` : ''}${checked}.`));
      else out(`${bad.length ? c.yellow(`${plural(bad.length, 'resource')} drifted or missing`) : ''}${bad.length && errors.length ? ', ' : ''}${errors.length ? c.red(plural(errors.length, 'check error')) : ''}${checked}.`);
      if (bad.length) note(c.dim('Re-apply the configuration to restore it, or update the files to keep the live change (export shows the live state).'));
      return code;
    },
  },

  sources: {
    group: 'Sources and history',
    summary: 'List Git sources, or show one',
    usage: 'opsvornctl sources [NAME] [-o table|wide|json]',
    description: ['Git sources are configured in the web app (Config as code → Sources) or with the API.'],
    flags: { output: outputFlag(['table', 'wide', 'json']) },
    examples: ['opsvornctl sources', 'opsvornctl sources platform-config'],
    async run({ o, args }) {
      const fmt = outputFormat(o, ['table', 'wide', 'json']);
      const client = clientFor(o);
      if (args.length > 1) fail('Usage: opsvornctl sources [NAME]');
      if (args[0]) {
        const s = await resolveSource(client, args[0]);
        if (fmt === 'json') return out(json(s)), 0;
        const yes = (b) => (b ? 'yes' : 'no');
        const rows = [
          ['id', s.id],
          ['location', `${s.type}: ${sourceLocation(s)}`],
          ['enabled', `${yes(s.enabled)}   auto-apply: ${yes(s.autoApply)}   prune: ${yes(s.prune)}   poll: ${s.pollMinutes ? `every ${s.pollMinutes} min` : 'off (webhook or manual)'}`],
          ['last sync', s.lastSyncAt ? `${ago(s.lastSyncAt)}${s.lastCommit ? ` (commit ${String(s.lastCommit).slice(0, 12)})` : ''}: ${statusPaint(s.lastStatus)}` : 'never'],
          ...(s.lastError ? [['last error', c.red(s.lastError)]] : []),
          ...(s.nextSyncAt && s.enabled && s.pollMinutes ? [['next sync', ago(s.nextSyncAt)]] : []),
          ['managed', `${plural(s.managed ?? 0, 'resource')}${s.drifted ? c.yellow(` (${s.drifted} drifted)`) : ''}`],
          ...(s.webhookUrl ? [['webhook', s.webhookUrl]] : []),
          ...(s.type !== 'directory' ? [['token', s.hasToken ? 'stored' : 'none']] : []),
        ];
        out(c.bold(s.name));
        for (const [k, v] of rows) out(`  ${`${k}:`.padEnd(12)}${v}`);
        return 0;
      }
      const { sources } = await client.get('/gitops/sources');
      if (fmt === 'json') return out(json(sources)), 0;
      if (!sources.length) return note('No Git sources. Add one in the web app under Config as code → Sources.'), 0;
      const wide = fmt === 'wide';
      out(
        table(
          ['NAME', 'TYPE', 'LOCATION', 'AUTO-APPLY', 'STATUS', 'LAST SYNC', 'MANAGED', 'DRIFTED', ...(wide ? ['COMMIT', 'POLL', 'ID'] : [])],
          sources.map((s) => [
            s.enabled ? s.name : `${s.name} ${c.dim('(disabled)')}`,
            s.type,
            sourceLocation(s),
            s.autoApply ? 'yes' : 'no',
            statusPaint(s.lastStatus),
            s.lastSyncAt ? ago(s.lastSyncAt) : 'never',
            s.managed ?? 0,
            s.drifted ? c.yellow(s.drifted) : 0,
            ...(wide ? [s.lastCommit ? String(s.lastCommit).slice(0, 12) : '', s.pollMinutes ? `${s.pollMinutes}m` : 'off', s.id] : []),
          ]),
        ),
      );
      return 0;
    },
  },

  sync: {
    group: 'Sources and history',
    summary: 'Sync a Git source now',
    usage: 'opsvornctl sync NAME [--force] [--no-wait] [-o text|json]',
    description: ['Fetches the source and plans it; sources with auto-apply apply the plan, others wait for approval.'],
    flags: {
      force: { type: 'boolean', desc: 'Plan again even when the commit has not changed' },
      wait: { type: 'boolean', desc: 'Wait for the result (default; --no-wait returns at once)' },
      output: outputFlag(['text', 'json']),
    },
    examples: ['opsvornctl sync platform-config', 'opsvornctl sync platform-config --force'],
    async run({ o, args }) {
      if (args.length !== 1) fail('Usage: opsvornctl sync NAME', 'List sources with "opsvornctl sources"');
      const fmt = outputFormat(o, ['text', 'json']);
      const client = clientFor(o);
      const src = await resolveSource(client, args[0]);
      const body = {};
      if (o.force) body.force = true;
      if (o.wait === false) body.wait = false;
      const r = await client.post(`/gitops/sources/${src.id}/sync`, body);
      const res = r?.result;
      const code = !res || ['unchanged', 'skipped', 'applied', 'noop', 'planned', 'pending_approval'].includes(res.status) ? 0 : 1;
      if (fmt === 'json') return out(json(r)), code;
      if (r?.accepted) return out(`Sync of ${src.name} started.`), 0;
      const at = res.commit ? ` at ${String(res.commit).slice(0, 12)}` : '';
      const plan = res.planId ? short(res.planId) : '';
      const changes = res.summary ? ` (${fmtSummary(res.summary)})` : '';
      const messages = {
        unchanged: `${src.name}: no new commit${at}; nothing to do. ${c.dim('Use --force to plan the same commit again.')}`,
        skipped: `${src.name}: sync skipped${res.error ? `: ${res.error}` : ''}.`,
        error: c.red(`${src.name}: sync failed: ${res.error ?? 'unknown error'}`),
        applied: c.green(`${src.name}: applied${at}`) + changes + '.',
        noop: c.green(`${src.name}: no changes${at}; live resources match the configuration.`),
        planned: `${src.name}: plan ${plan}${at} waits for approval${changes}. Review it with "opsvornctl plans show ${plan}", apply it with "opsvornctl plans apply ${plan}".`,
        invalid: c.red(`${src.name}: the configuration${at} is invalid; nothing was changed.`) + (plan ? ` See "opsvornctl plans show ${plan}".` : ''),
        partial: c.yellow(`${src.name}: apply${at} partially failed${changes}.`) + (plan ? ` See "opsvornctl plans show ${plan}".` : ''),
        failed: c.red(`${src.name}: apply${at} failed${res.error ? `: ${res.error}` : ''}.`) + (plan ? ` See "opsvornctl plans show ${plan}".` : ''),
      };
      messages.pending_approval = messages.planned;
      out(messages[res.status] ?? `${src.name}: ${res.status}${at}${res.error ? `: ${res.error}` : ''}`);
      return code;
    },
  },

  plans: {
    group: 'Sources and history',
    summary: 'List, show, apply or discard stored plans',
    usage: 'opsvornctl plans [list] [--source NAME|manual] [--status LIST] [--limit N]\n       opsvornctl plans show|apply|discard ID',
    description: ['IDs can be shortened to their first characters, as shown by "opsvornctl plans".'],
    flags: {
      source: { type: 'string', arg: 'NAME', desc: 'list: only plans of this Git source ("manual" for CLI/API plans)' },
      status: { type: 'list', arg: 'LIST', desc: 'list: only these statuses (planned, pending_approval, applied, partial, failed, invalid, noop, discarded, superseded)' },
      limit: { type: 'string', arg: 'N', desc: 'list: at most N plans (default 20, up to 200)' },
      output: { type: 'string', short: 'o', arg: 'FORMAT', desc: 'list: table or json; show: text, json or markdown' },
      out: OUT_FLAG,
      full: FULL_FLAG,
    },
    examples: ['opsvornctl plans', 'opsvornctl plans --status pending_approval', 'opsvornctl plans show 5f3c9a1e', 'opsvornctl plans apply 5f3c9a1e'],
    async run({ o, args }) {
      let [sub = 'list', ref, ...extra] = args;
      if (!['list', 'ls', 'show', 'get', 'apply', 'approve', 'discard', 'reject'].includes(sub) && /^[0-9a-f-]{4,36}$/i.test(sub)) [sub, ref] = ['show', sub];
      const client = clientFor(o);
      if (sub === 'list' || sub === 'ls') {
        const fmt = outputFormat(o, ['table', 'json']);
        const limit = o.limit === undefined ? 20 : Number(o.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail('--limit must be a number from 1 to 200');
        const query = { limit, sourceId: await sourceIdOf(client, o.source), status: csvList(o.status).join(',') || undefined };
        const { plans, nextBefore } = await client.get('/gitops/plans', query);
        if (fmt === 'json') return emit(o, json(plans)), 0;
        if (!plans.length) return note('No plans yet.'), 0;
        emit(
          o,
          table(
            ['ID', 'STATUS', 'SOURCE', 'TRIGGER', 'COMMIT', 'CHANGES', 'CREATED', 'BY'],
            plans.map((p) => [
              short(p.id),
              statusPaint(p.status),
              p.sourceName ?? (p.sourceId ? short(p.sourceId) : 'manual'),
              p.trigger,
              p.commit ? String(p.commit).slice(0, 7) : '',
              fmtSummary(p.summary, p.errorCount),
              ago(p.createdAt),
              p.createdBy?.name ?? '',
            ]),
          ),
        );
        if (nextBefore) note(c.dim(`Showing the latest ${plural(plans.length, 'plan')}; raise --limit to see more.`));
        return 0;
      }
      if (extra.length) fail(`Usage: opsvornctl plans ${sub} ID`);
      const id = await resolvePlanId(client, ref);
      if (sub === 'show' || sub === 'get') {
        const fmt = planFormat(o);
        const { plan } = await client.get(`/gitops/plans/${id}`);
        if (fmt !== 'text') return printPlan(o, plan, fmt), 0;
        const who = (u) => (u?.name ? ` by ${u.name}` : '');
        const lines = [
          `${c.bold(`Plan ${plan.id}`)}  ${statusPaint(plan.status)}`,
          c.dim(
            [
              plan.sourceName ? `source ${plan.sourceName}` : `origin ${plan.origin ?? 'manual'}`,
              plan.commit ? `commit ${String(plan.commit).slice(0, 12)}${plan.commitMessage ? ` "${firstLine(plan.commitMessage, 50)}"` : ''}${plan.commitAuthor ? ` by ${plan.commitAuthor}` : ''}` : '',
              plan.ref ? `ref ${plan.ref}` : '',
              `trigger ${plan.trigger}`,
            ]
              .filter(Boolean)
              .join(' · '),
          ),
          c.dim(`created ${ago(plan.createdAt)}${who(plan.createdByUser)}${plan.appliedAt ? `; applied ${ago(plan.appliedAt)}${who(plan.appliedByUser)}` : ''}`),
          '',
          renderPlanText(plan, { full: o.full }),
        ];
        if (plan.results?.length) lines.push(renderApplyText(plan));
        if (plan.status === 'planned' || plan.status === 'pending_approval') lines.push('', c.dim(`Apply it with "opsvornctl plans apply ${short(plan.id)}", or discard it with "opsvornctl plans discard ${short(plan.id)}".`));
        emit(o, lines.join('\n'));
        return 0;
      }
      if (sub === 'apply' || sub === 'approve') {
        const fmt = planFormat(o);
        const { plan } = await client.post(`/gitops/plans/${id}/apply`);
        printApplied(o, plan, fmt);
        return applyExit(plan);
      }
      if (sub === 'discard' || sub === 'reject') {
        const { plan } = await client.post(`/gitops/plans/${id}/discard`);
        out(`Discarded plan ${short(plan?.id ?? id)}.`);
        return 0;
      }
      fail(`Unknown subcommand "plans ${sub}"`, 'Use: plans list, plans show ID, plans apply ID, plans discard ID');
    },
  },

  import: {
    group: 'Migration and scanning',
    summary: 'Convert dashboards, alert rules and monitors of other tools to documents',
    usage: 'opsvornctl import grafana (PATH… | --from URL) [--channel-map CONTACT=CHANNEL] [--metrics-from scrape]\n       opsvornctl import prometheus (PATH… | --from URL) [--channel-map LABEL=CHANNEL] [--metrics-from scrape]\n       opsvornctl import datadog (PATH… | --api) [--channel-map HANDLE=CHANNEL] [--store-secrets]\n       opsvornctl import dynatrace (PATH… | --from URL) [--channel-map TAG=CHANNEL] [--store-secrets]\n       opsvornctl import newrelic (PATH… | --api [--region eu]) [--channel-map policy:NAME=CHANNEL] [--store-secrets]\n       opsvornctl import splunk (PATH… | --from URL [--app NAMES]) [--channel-map ADDRESS=CHANNEL]\n       opsvornctl import uptime-kuma BACKUP.json [--secret-name NAME] [--store-secrets]',
    description: [
      'Prints YAML documents (or writes them with --out) and lists what needs a review. Nothing is applied:',
      'review the files, then run "opsvornctl plan" and "opsvornctl apply".',
      'Credentials found in the input become secretRef references; --store-secrets (admins) stores their values.',
      'With --from, opsvornctl reads the dashboards and alert rules from Grafana (GRAFANA_TOKEN), the rules from Prometheus',
      '(PROMETHEUS_TOKEN, if it needs one), the alerts and dashboards from Splunk (SPLUNK_TOKEN), or the alerts, dashboards and',
      'synthetic monitors from Dynatrace (DYNATRACE_TOKEN; DYNATRACE_PLATFORM_TOKEN for the Dashboards app). With --api, it reads',
      'the alerts, dashboards and synthetic tests from Datadog (DD_API_KEY and DD_APP_KEY) or New Relic (NEW_RELIC_API_KEY).',
      'These keys are sent only to that tool.',
    ],
    flags: {
      from: { type: 'string', arg: 'URL', desc: 'grafana, prometheus, dynatrace, splunk: read from the tool at this address instead of files' },
      app: { type: 'list', arg: 'NAMES', desc: 'splunk --from: only alerts and dashboards of these apps' },
      'metrics-from': { type: 'string', arg: 'WAY', desc: 'grafana, prometheus: remote_write (default) or scrape, how the metrics reach Opsvorn' },
      'secret-name': { type: 'string', arg: 'NAME', desc: 'datadog, dynatrace, newrelic, uptime-kuma: name of the secret for credentials (default datadog-import, …)' },
      'store-secrets': { type: 'boolean', desc: 'Store the credentials found in the input as Opsvorn secrets (admins)' },
      api: { type: 'boolean', desc: 'datadog, newrelic: read from the API of the tool instead of files' },
      only: { type: 'list', arg: 'PARTS', desc: 'datadog --api, newrelic --api, dynatrace --from: only monitors, dashboards or tests' },
      region: { type: 'string', arg: 'REGION', desc: 'newrelic --api: us, eu or jp (env NEW_RELIC_REGION, default us)' },
      account: { type: 'list', arg: 'IDS', desc: 'newrelic --api: only these accounts (env NEW_RELIC_ACCOUNT_ID, default all that the key can read)' },
      'dd-site': { type: 'string', arg: 'SITE', desc: 'datadog: Datadog site, e.g. datadoghq.eu (env DD_SITE, default datadoghq.com)' },
      'dd-url': { type: 'string', arg: 'URL', desc: 'datadog: API base URL (overrides --dd-site)' },
      'dd-tags': { type: 'string', arg: 'TAGS', desc: 'datadog: only monitors with these tags (comma separated)' },
      'channel-map': { type: 'list', arg: 'NAME=CHANNEL', desc: 'Map a @handle, contact point, label (team:payments), e-mail address or "default" to a NotificationChannel name' },
      output: outputFlag(['yaml', 'json']),
      out: OUT_FLAG,
    },
    examples: [
      'opsvornctl import grafana dashboards/ --out opsvorn/grafana.yaml',
      'GRAFANA_TOKEN=… opsvornctl import grafana --from https://grafana.example.com --channel-map default=ops-slack --out opsvorn/grafana.yaml',
      'opsvornctl import prometheus rules/*.yaml --channel-map severity:critical=pager --out opsvorn/alerts.yaml',
      'DYNATRACE_TOKEN=… opsvornctl import dynatrace --from https://abc12345.live.dynatrace.com --channel-map default=ops-slack --out opsvorn/dynatrace.yaml',
      'NEW_RELIC_API_KEY=… opsvornctl import newrelic --api --region eu --channel-map "policy:Shop=ops-slack" --out opsvorn/newrelic.yaml',
      'opsvornctl import splunk etc/apps/shop --channel-map "#ops=ops-slack" --out opsvorn/splunk.yaml',
      'SPLUNK_TOKEN=… opsvornctl import splunk --from https://splunk.example.com:8089 --app shop --out opsvorn/splunk.yaml',
      'opsvornctl import uptime-kuma kuma-backup.json --out opsvorn/imported.yaml',
      'opsvornctl import datadog monitors.json dashboards/ --channel-map slack-ops=ops-slack',
      'DD_API_KEY=… DD_APP_KEY=… opsvornctl import datadog --api --dd-site datadoghq.eu --out opsvorn/datadog.yaml',
    ],
    async run({ o, args }) {
      const [what, file, ...extra] = args;
      const asked = String(what ?? '').toLowerCase();
      const which = { 'uptime-kuma': 'kuma', kuma: 'kuma', uptimekuma: 'kuma', 'datadog-monitors': 'datadog', dd: 'datadog', 'new-relic': 'newrelic' }[asked] ?? asked;
      const tool = Object.hasOwn(IMPORT_TOOLS, which) ? IMPORT_TOOLS[which] : null;
      if (!tool && which !== 'kuma') fail(what ? `Unknown import format "${what}"` : 'What to import?', `Use: opsvornctl import ${[...Object.keys(IMPORT_TOOLS), 'uptime-kuma'].join('|')}`);
      if (asked === 'datadog-monitors') o.only ??= ['monitors'];
      if (!tool && extra.length) fail('Pass one file');
      const fmt = outputFormat(o, ['yaml', 'json']);
      const channelMap = {};
      for (const pair of csvList(o.channelMap)) {
        const eq = pair.lastIndexOf('=');
        if (eq < 1) fail(`--channel-map "${pair}" must look like NAME=CHANNEL`);
        channelMap[pair.slice(0, eq).replace(/^@/, '')] = pair.slice(eq + 1);
      }
      const readInput = async (p) => {
        if (p === '-') return readStdin();
        try {
          return readFileSync(resolve(p), 'utf8');
        } catch (err) {
          fail(`Cannot read ${p}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
        }
      };
      const client = clientFor(o);
      let result;
      if (tool) {
        const paths = args.slice(1);
        const flag = tool.api ? '--api' : '--from';
        if (tool.api ? o.from : o.api) fail(`${tool.name} is read with ${tool.api ? '--api' : '--from URL'}`);
        const base = tool.api ? o.api && tool.api(o) : o.from?.replace(/\/+$/, '');
        if (base && paths.length) fail(`Pass files or ${flag}, not both`);
        if (!base && !paths.length) fail(`Which files? Pass ${tool.files}, or directories with them`, `Or read them from ${tool.name} with ${tool.api ? `--api (needs ${tool.needs})` : '--from URL'}`);
        if (o.from && !/^https?:\/\//.test(o.from)) fail(`--from "${o.from}" must start with http:// or https://`);
        if (o.metricsFrom && !['remote_write', 'scrape'].includes(o.metricsFrom)) fail('--metrics-from must be remote_write or scrape');
        const files = base
          ? await tool.fetch(o, base)
          : (await collectFiles(paths, { match: (n) => tool.match.test(n), forceExt: false, what: tool.files })).map((f) => ({ name: f.path, text: f.content }));
        if (!files.length) fail(`Nothing to import from ${tool.name}`);
        const body = { files };
        if (Object.keys(channelMap).length) body.channelMap = channelMap;
        if (o.metricsFrom) body.metricsFrom = o.metricsFrom;
        if (o.secretName) body.secretName = o.secretName;
        if (o.storeSecrets) body.storeSecrets = true;
        result = await client.post(`/gitops/import/${which}`, body);
      } else {
        if (!file) fail('Which backup? Pass the JSON file from Uptime Kuma (Settings → Backup → Export)');
        const body = { backup: await readInput(file) };
        if (o.secretName) body.secretName = o.secretName;
        if (o.storeSecrets) body.storeSecrets = true;
        result = await client.post('/gitops/import/uptime-kuma', body);
      }
      emit(o, fmt === 'json' ? json(result) : result.yaml || '# Nothing to import\n');
      importNotes(result);
      if (!o.out && fmt === 'yaml' && process.stdout.isTTY) note(c.dim('Save the documents with --out FILE, review them, then run "opsvornctl plan".'));
      return 0;
    },
  },

  'iac-scan': {
    group: 'Migration and scanning',
    summary: 'Scan Terraform, Kubernetes and Dockerfiles for misconfigurations',
    usage: 'opsvornctl iac-scan [PATH…] [--fail-on SEVERITY] [-o text|json|markdown] [--out FILE]',
    description: [
      'Sends infrastructure-as-code files (*.tf, *.tfvars, *.hcl, *.bicep, Dockerfiles, YAML and JSON manifests) to the',
      "server's cloud security posture scanner, with the repository, branch and commit of the CI run.",
      'Exit 1 when a finding is at or above --fail-on (default high).',
    ],
    flags: {
      name: { type: 'string', arg: 'NAME', desc: 'Name of the scan (default: repository and branch)' },
      'fail-on': { type: 'string', arg: 'SEVERITY', desc: 'critical, high, medium, low or none (default high)' },
      strict: { type: 'boolean', desc: 'Fail when the server does not offer IaC scanning' },
      output: outputFlag(['text', 'json', 'markdown']),
      out: OUT_FLAG,
      full: { type: 'boolean', desc: 'List every finding' },
    },
    examples: ['opsvornctl iac-scan infra/', 'opsvornctl iac-scan . --fail-on critical -o markdown --out iac.md'],
    async run({ o, args }) {
      const fmt = planFormat(o);
      const failOn = String(o.failOn ?? 'high').toLowerCase();
      if (!(failOn in SEVERITY_RANK) && failOn !== 'none') fail(`--fail-on must be critical, high, medium, low or none (got "${o.failOn}")`);
      const client = clientFor(o);
      const all = await collectFiles(args.length ? args : ['.'], { match: (n) => IAC_FILE_RE.test(n) && !IAC_SKIP_RE.test(n), forceExt: false, what: 'infrastructure-as-code files' });
      const files = all.filter((f) => !/^\s*apiVersion:\s*["']?(?:opsvorn\.com|opsvorn\.dev)\//m.test(f.content));
      if (!files.length) {
        note('No infrastructure-as-code files to scan.');
        return 0;
      }
      const source = ciSource();
      const body = {
        name: o.name ?? `${source.repo ?? basename(process.cwd())}${source.branch ? `@${source.branch}` : ''}`,
        files: files.map((f) => {
          const format = iacFormat(f.path);
          return format ? { path: f.path, content: f.content, format } : { path: f.path, content: f.content };
        }),
        source,
        failOn,
      };
      let r;
      try {
        r = await client.post('/posture/iac/scans', body);
      } catch (err) {
        if (err.status === 404) {
          warn('this Opsvorn server does not offer IaC scanning (POST /api/v1/posture/iac/scans was not found)');
          return o.strict ? 1 : 0;
        }
        throw err;
      }
      const scan = r?.scan ?? r ?? {};
      const findings = (Array.isArray(scan.findings) ? scan.findings : Array.isArray(r?.findings) ? r.findings : []).map(normalizeFinding);
      const threshold = failOn === 'none' ? Infinity : SEVERITY_RANK[failOn];
      const failing = findings.filter((f) => (SEVERITY_RANK[f.severity] ?? 0) >= threshold);
      const verdict = typeof scan.passed === 'boolean' ? scan.passed : typeof scan.status === 'string' && /^(passed|failed)$/i.test(scan.status) ? scan.status.toLowerCase() === 'passed' : null;
      const failed = verdict === null ? failing.length > 0 : !verdict;
      if (fmt === 'json') return emit(o, json(r)), failed ? 1 : 0;
      const counts = Object.entries(
        findings.reduce((acc, f) => ((acc[f.severity] = (acc[f.severity] ?? 0) + 1), acc), {}),
      ).sort((a, b) => (SEVERITY_RANK[b[0]] ?? 0) - (SEVERITY_RANK[a[0]] ?? 0));
      const countText = counts.map(([s, n]) => `${n} ${s}`).join(', ');
      const link = scan.url ?? scan.webUrl ?? (scan.id ? `${client.url}/security/iac?scan=${scan.id}` : '');
      if (fmt === 'markdown') {
        const lines = [`### ${failed ? '❌' : '✅'} IaC scan: ${plural(findings.length, 'finding')}${countText ? ` (${countText})` : ''}`, ''];
        if (findings.length) {
          lines.push('| Severity | File | Resource | Finding |', '|---|---|---|---|');
          for (const f of findings.slice(0, 200)) lines.push(`| ${f.severity} | ${mdEscape(f.location)} | ${mdEscape(f.resource)} | ${mdEscape(f.title)}${f.rule ? ` (${mdEscape(f.rule)})` : ''} |`);
          if (findings.length > 200) lines.push('', `… and ${findings.length - 200} more.`);
          lines.push('');
        }
        lines.push(`<sub>${plural(files.length, 'file')} scanned · fails on ${failOn}${link ? ` · [details](${link})` : ''}</sub>`);
        emit(o, lines.join('\n'));
        return failed ? 1 : 0;
      }
      const lines = [`Scanned ${plural(files.length, 'file')}: ${plural(findings.length, 'finding')}${countText ? ` (${countText})` : ''}.`];
      const paintSev = (s) => (SEVERITY_RANK[s] >= 3 ? c.red : SEVERITY_RANK[s] === 2 ? c.yellow : c.dim)(s.toUpperCase().padEnd(8));
      for (const f of findings.slice(0, o.full ? Infinity : 100)) lines.push(`  ${paintSev(f.severity)} ${c.dim(f.location)}${f.resource ? `  ${f.resource}` : ''}  ${f.title}${f.rule ? c.dim(` (${f.rule})`) : ''}`);
      if (findings.length > 100 && !o.full) lines.push(c.dim(`  … ${findings.length - 100} more (show everything with --full)`));
      lines.push(failed ? c.red(`✗ ${failOn === 'none' ? 'The scan failed' : `${plural(failing.length, 'finding')} at or above ${failOn}`}.`) : c.green(`✓ No findings at or above ${failOn}.`));
      if (link) lines.push(c.dim(`Details: ${link}`));
      emit(o, lines.join('\n'));
      return failed ? 1 : 0;
    },
  },

  junit: {
    group: 'Continuous integration',
    summary: 'Send the test results of a build',
    usage: 'opsvornctl junit [PATH…] [--service NAME]',
    description: [
      'Reads JUnit XML, which nearly every test runner can write. Without a path it looks for all such reports that the build',
      'wrote. Opsvorn keeps the history of every test, finds flaky ones and uses the results for quality gates.',
      'The commit and branch come from the CI system or from git. Works with an API key or an ingest key (env OPSVORN_INGEST_KEY).',
    ],
    flags: {
      service: { type: 'string', arg: 'NAME', desc: 'Service that was tested (default: from the repository, when it is mapped to one)' },
      repo: { type: 'string', arg: 'URL', desc: 'Repository address (default: from CI or the git remote "origin")' },
      sha: { type: 'string', arg: 'SHA', desc: 'Commit (default: from CI or git)' },
      branch: { type: 'string', arg: 'NAME', desc: 'Branch (default: from CI or git)' },
      'run-id': { type: 'string', arg: 'ID', desc: 'Run of the CI system the results belong to (default: from GitHub Actions or GitLab CI)' },
      'allow-empty': { type: 'boolean', desc: 'Exit 0 when there is no report' },
      output: outputFlag(['text', 'json']),
    },
    examples: ['opsvornctl junit', 'opsvornctl junit reports/ --service checkout-api', 'opsvornctl junit target/surefire-reports build/test-results'],
    async run({ o, args }) {
      const fmt = outputFormat(o, ['text', 'json']);
      const found = await collectFiles(args.length ? args : ['.'], { match: (n) => /\.xml$/i.test(n), forceExt: false, hidden: true, what: 'JUnit reports' });
      const files = (args.length ? found : writtenReports(found)).filter((f) => /<testsuites?[\s>]/.test(f.content.slice(0, 4096)));
      if (!files.length) {
        if (o.allowEmpty) return 0;
        fail('No JUnit report found', 'Let the test runner write JUnit XML, or pass the path of the report');
      }
      const change = ciChange(o);
      if (!change.repo) fail('Which repository is this?', 'Pass --repo https://github.com/owner/name');
      if (!change.sha) fail('Which commit is this?', 'Pass --sha');
      const client = clientFor({ ...o, token: o.token ?? process.env.OPSVORN_INGEST_KEY });
      const query = { repository_url: change.repo, sha: change.sha, branch: change.branch, service: o.service, run_id: o.runId ?? change.run };
      const total = { reports: 0, tests: 0, failed: 0 };
      for (const f of files) {
        try {
          const r = await client.request('POST', '/ci/junit', { body: f.content, type: 'application/xml', query, intake: true });
          total.reports += 1;
          total.tests += r.accepted;
          total.failed += r.failed;
        } catch (err) {
          // A report without test cases, or one that was cut off, must not hide the others.
          if (err?.status !== 400) throw err;
          warn(`${f.path}: ${err.message}`);
        }
      }
      if (fmt === 'json') emit(o, json({ ...total, sha: change.sha }));
      else if (total.reports) emit(o, `Sent ${plural(total.tests, 'test result')} from ${plural(total.reports, 'report')} of ${change.sha.slice(0, 7)}: ${total.failed ? c.red(`${total.failed} failed`) : 'none failed'}.`);
      return total.reports || o.allowEmpty ? 0 : 1;
    },
  },

  coverage: {
    group: 'Continuous integration',
    summary: 'Send code coverage reports of a build',
    usage: 'opsvornctl coverage [PATH…] [--flag NAME] [--base SHA]',
    description: [
      'Reads LCOV, Cobertura, JaCoCo, Clover, Istanbul, coverage.py, Go and SimpleCov reports. Without a path it looks for',
      'the files these tools write by default. The commit, branch and pull request come from the CI system or from git; in a',
      'pull request the changed lines are counted too. Reports of one commit add up, also from several jobs.',
      'Works with an API key or an ingest key (env OPSVORN_INGEST_KEY).',
    ],
    flags: {
      flag: { type: 'string', arg: 'NAME', desc: 'Keep these reports apart from others of the commit, e.g. unit or e2e' },
      repo: { type: 'string', arg: 'URL', desc: 'Repository address (default: from CI or the git remote "origin")' },
      sha: { type: 'string', arg: 'SHA', desc: 'Commit (default: from CI or git)' },
      branch: { type: 'string', arg: 'NAME', desc: 'Branch (default: from CI or git)' },
      base: { type: 'string', arg: 'SHA', desc: 'Commit to compare with (default: the base of the pull request)' },
      'base-branch': { type: 'string', arg: 'NAME', desc: 'Branch the change goes to (default: from CI)' },
      pr: { type: 'string', arg: 'NUMBER', desc: 'Pull request (default: from CI)' },
      'allow-empty': { type: 'boolean', desc: 'Exit 0 when there is no report' },
      output: outputFlag(['text', 'json']),
    },
    examples: ['opsvornctl coverage', 'opsvornctl coverage coverage/lcov.info --flag unit', 'opsvornctl coverage target/site/jacoco/jacoco.xml --base "$(git merge-base origin/main HEAD)"'],
    async run({ o, args }) {
      const fmt = outputFormat(o, ['text', 'json']);
      const rank = (path) => COVERAGE_FILES.findIndex((re) => re.test(basename(path)));
      let files = await collectFiles(args.length ? args : ['.'], { match: (n) => COVERAGE_FILES.some((re) => re.test(basename(n))), forceExt: false, hidden: true, what: 'coverage reports' });
      if (!args.length) {
        const best = new Map();
        for (const f of writtenReports(files)) {
          const dir = dirname(f.path);
          if (!best.has(dir) || rank(f.path) < rank(best.get(dir).path)) best.set(dir, f);
        }
        files = [...best.values()];
      }
      if (!files.length) {
        if (o.allowEmpty) return 0;
        fail('No coverage report found', 'Pass the path of the report; "opsvornctl help coverage" lists the formats');
      }
      const change = ciChange(o);
      if (!change.repo) fail('Which repository is this?', 'Pass --repo https://github.com/owner/name');
      if (!change.sha) fail('Which commit is this?', 'Pass --sha');
      const from = diffBase(change);
      const diff = from && git('-c', 'core.quotepath=off', 'diff', '--unified=0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', from, 'HEAD');
      const tracked = git('ls-files', '-z', '--full-name', ':/')?.split('\0').filter(Boolean);
      const body = {
        repositoryUrl: change.repo,
        sha: change.sha,
        branch: change.branch,
        base: change.base ?? (from || undefined),
        baseBranch: change.baseBranch,
        pr: change.pr,
        flag: o.flag,
        files: tracked?.length && tracked.length <= 200_000 ? tracked : undefined,
        changes: typeof diff === 'string' ? changedLines(diff) : undefined,
      };
      const client = clientFor({ ...o, token: o.token ?? process.env.OPSVORN_INGEST_KEY });
      // Several requests when the reports are large or many; the server adds them up.
      const batches = [];
      let room = 0;
      for (const f of files) {
        if (!batches.length || f.content.length > room || batches.at(-1).length === 200) {
          batches.push([]);
          room = 24 * 1024 * 1024;
        }
        batches.at(-1).push({ name: f.path, text: f.content });
        room -= f.content.length;
      }
      const problems = [];
      const formats = new Set();
      let r;
      for (const reports of batches) {
        r = await client.request('POST', '/ci/coverage', { body: { ...body, reports }, intake: true });
        problems.push(...r.problems);
        for (const f of r.formats) formats.add(f);
      }
      for (const p of problems) warn(p);
      if (fmt === 'json') return emit(o, json({ ...r, problems, formats: [...formats] })), 0;
      const lines = [`Sent ${plural(files.length - problems.length, 'report')} (${[...formats].join(', ')}) of ${change.sha.slice(0, 7)}: ${share(r)} of ${plural(r.lines, 'line')} covered.`];
      if (r.patch?.lines) lines.push(`Changed lines: ${share(r.patch)} of ${r.patch.lines} covered.`);
      if (r.ignored) lines.push(c.dim(`${plural(r.ignored, 'file')} in the reports ${r.ignored === 1 ? 'is' : 'are'} not part of the repository and left out.`));
      lines.push(c.dim(`Details: ${r.url}`));
      emit(o, lines.join('\n'));
      return 0;
    },
  },

  gate: {
    group: 'Continuous integration',
    summary: 'Check a commit or a deployment against the quality gates',
    usage: 'opsvornctl gate [--stage build|deployment] [--service NAME --env NAME --version VERSION]',
    description: [
      'Starts a check, waits for its result and lists what every rule found. The commit, branch and pull request come from',
      'the CI system or from git. Exit 1 when a blocking rule fails, or when the check does not end in time.',
      'In GitHub Actions the result is also added to the summary of the run.',
    ],
    flags: {
      stage: { type: 'string', arg: 'STAGE', desc: 'build (before merging, the default) or deployment (watches a release)' },
      repo: { type: 'string', arg: 'URL', desc: 'Repository address or owner/name (default: from CI or git)' },
      sha: { type: 'string', arg: 'SHA', desc: 'Commit (default: from CI or git)' },
      branch: { type: 'string', arg: 'NAME', desc: 'Branch (default: from CI or git)' },
      base: { type: 'string', arg: 'SHA', desc: 'Commit to compare with (default: the base of the pull request)' },
      pr: { type: 'string', arg: 'NUMBER', desc: 'Pull request (default: from CI)' },
      service: { type: 'string', arg: 'NAME', desc: 'Service that is built or deployed' },
      env: { type: 'string', arg: 'NAME', desc: 'Environment, e.g. prod' },
      version: { type: 'string', arg: 'VERSION', desc: 'Version that is deployed' },
      wait: { type: 'string', arg: 'MINUTES', desc: 'How long to wait at most (default: until the check ends); 0 starts it and returns' },
      output: outputFlag(['text', 'json', 'markdown']),
    },
    examples: ['opsvornctl gate', 'opsvornctl gate --stage deployment --service checkout --env prod --version "$GITHUB_SHA"'],
    async run({ o }) {
      const fmt = outputFormat(o, ['text', 'json', 'markdown']);
      const stage = o.stage ?? 'build';
      if (stage !== 'build' && stage !== 'deployment') fail(`--stage must be build or deployment (got "${o.stage}")`);
      const minutes = o.wait === undefined ? null : Number(o.wait);
      if (minutes !== null && !(minutes >= 0)) fail(`--wait must be a number of minutes (got "${o.wait}")`);
      const { baseBranch: _, ...change } = ciChange(o);
      const client = clientFor(o);
      let run = await client.post('/quality/runs', { stage, ...change, service: o.service, env: o.env, version: o.version });
      // Builds end after an hour at the latest, deployments when they were watched long enough.
      const end = minutes !== null ? Date.now() + minutes * 60_000 : Math.max(Date.now() + 65 * 60_000, Date.parse(run.watchUntil ?? 0) + 5 * 60_000);
      let said = '';
      let misses = 0;
      while (run.status === 'running' && Date.now() < end) {
        const waiting = run.results.filter((r) => r.outcome === 'waiting').map((r) => `${r.name} (${r.summary})`).join(', ');
        if (waiting !== said) note(c.dim(`Waiting for ${waiting || 'results'}…`));
        said = waiting;
        await new Promise((done) => setTimeout(done, Math.min(5000, Math.max(50, end - Date.now()))));
        try {
          run = await client.get(`/quality/runs/${run.id}`);
          misses = 0;
        } catch (err) {
          // A restart of the server must not fail the build.
          if (++misses > 24 || (err.status >= 400 && err.status < 500 && err.status !== 429)) throw err;
        }
      }
      if (minutes === 0 && run.status === 'running') return emit(o, fmt === 'json' ? json(run) : `Started. Details: ${run.url}`), 0;
      if (run.status === 'running') warn('the check did not end in time');
      jobSummary(gateMarkdown(run));
      emit(o, fmt === 'json' ? json(run) : fmt === 'markdown' ? gateMarkdown(run) : gateText(run));
      return run.status === 'passed' ? 0 : 1;
    },
  },

  login: {
    group: 'Account',
    summary: 'Log in and save an API key in a profile',
    usage: 'opsvornctl login [--url URL] [--email EMAIL [--password-stdin]] [--role ROLE]\n       opsvornctl login [--url URL] (--token KEY | --token-stdin)',
    description: [
      'With an email and password, opsvornctl creates an API key for this machine (named "opsvornctl (user@host)") and saves only',
      'the key; "opsvornctl logout" revokes it. With --token, an existing API key is saved as is.',
      'Profiles are saved in ~/.config/opsvorn/config.json with owner-only permissions; --profile NAME keeps several servers.',
    ],
    flags: {
      email: { type: 'string', arg: 'EMAIL', desc: 'Log in with this account' },
      'password-stdin': { type: 'boolean', desc: 'Read the password from stdin (or set OPSVORN_PASSWORD)' },
      'token-stdin': { type: 'boolean', desc: 'Read the API key from stdin' },
      role: { type: 'string', arg: 'ROLE', desc: 'Role of the new API key (default: your role)' },
    },
    examples: ['opsvornctl login --url https://opsvorn.example.com', 'opsvornctl login --url https://opsvorn.example.com --email ci@example.com --password-stdin < password.txt', 'echo "$OPSVORN_TOKEN" | opsvornctl login --url https://opsvorn.example.com --token-stdin -p prod'],
    async run({ o, args }) {
      if (args.length) fail('login takes no arguments', 'Pass the server with --url');
      const { path, cfg, name } = profileOf(o);
      const prev = cfg.profiles[name] ?? null;
      let url = normalizeUrl(o.url || process.env.OPSVORN_URL || prev?.url);
      if (!url) {
        if (!interactive()) fail('Which server? Pass --url', 'e.g. opsvornctl login --url https://opsvorn.example.com');
        url = normalizeUrl((await ask('Opsvorn URL: ')).trim());
        if (!url) fail('No URL given');
      }
      if (o.tokenStdin && o.passwordStdin) fail('Use only one of --token-stdin and --password-stdin');
      const explicitToken = o.token ?? (o.tokenStdin ? (await readStdin()).trim() : undefined) ?? (o.email ? undefined : process.env.OPSVORN_TOKEN);
      if (explicitToken !== undefined && o.email) fail('Use either an API key or --email, not both');
      const base = { url, timeoutSeconds: o.timeout, debug: o.debug };
      let token;
      let keyId = null;
      let me;
      let role;
      if (explicitToken !== undefined) {
        if (!explicitToken) fail('The API key is empty');
        me = await new Client({ ...base, token: explicitToken }).get('/auth/me').catch((err) => {
          if (err.status === 401) fail(`${url} did not accept the API key`, 'Create one in the web app under Profile → API keys');
          throw err;
        });
        token = explicitToken;
        role = me.role;
      } else {
        let email = o.email;
        if (!email) {
          if (!interactive()) fail('How to log in? Pass --email (with --password-stdin or OPSVORN_PASSWORD), --token or --token-stdin');
          email = (await ask('Email: ')).trim();
        }
        let password;
        if (o.passwordStdin) password = (await readStdin()).replace(/\r?\n$/, '');
        else if (process.env.OPSVORN_PASSWORD) password = process.env.OPSVORN_PASSWORD;
        else if (interactive()) password = await ask('Password: ', { hidden: true });
        else fail('No password', 'Pipe it with --password-stdin, or set OPSVORN_PASSWORD');
        const client = new Client({ ...base, token: null });
        try {
          await client.post('/auth/login', { email, password });
        } catch (err) {
          if (err.status === 401) err.hint = 'Check the email and password';
          throw err;
        }
        const cookies = (client.lastSetCookie ?? []).map((s) => s.split(';')[0].trim()).filter(Boolean);
        if (!cookies.length) fail('The server did not start a session', 'Log in with an API key instead: opsvornctl login --token KEY');
        client.cookie = cookies.join('; ');
        try {
          me = await client.get('/auth/me');
          role = o.role ?? me.role;
          const created = await client.post('/api-keys', { name: `opsvornctl (${localUser()}@${hostname()})`.slice(0, 100), role });
          token = created.token;
          keyId = created.apiKey?.id ?? null;
        } finally {
          await client.post('/auth/logout').catch(() => {});
        }
      }
      if (prev?.keyId && prev.token && prev.token !== token && prev.url && normalizeUrl(prev.url) === url) await revokeKey(prev, o);
      cfg.profiles[name] = { url, token, user: me.email, name: me.name, role, ...(keyId ? { keyId } : {}), savedAt: new Date().toISOString() };
      cfg.current = name;
      saveConfig(path, cfg);
      out(c.green(`Logged in to ${url} as ${me.name ? `${me.name} <${me.email}>` : me.email} (${role}).`));
      note(c.dim(`Saved profile "${name}" in ${path}.`));
      return 0;
    },
  },

  logout: {
    group: 'Account',
    summary: 'Revoke the API key of a profile and forget it',
    usage: 'opsvornctl logout [--profile NAME] [--keep-key]',
    flags: { 'keep-key': { type: 'boolean', desc: 'Only forget the key locally; it keeps working on the server' } },
    examples: ['opsvornctl logout', 'opsvornctl logout -p staging'],
    async run({ o }) {
      const { path, cfg, name, profile } = profileOf(o);
      if (!profile?.token) return out(`Not logged in${profile ? ` (profile "${name}")` : ''}.`), 0;
      const revoked = profile.keyId && !o.keepKey ? await revokeKey(profile, o) : false;
      cfg.profiles[name] = { url: profile.url };
      saveConfig(path, cfg);
      const what = revoked ? '; its API key was revoked' : profile.keyId ? (o.keepKey ? '; its API key was kept' : '') : '; the API key you supplied still works (delete it under Profile → API keys)';
      out(`Logged out of ${profile.url}${what}.`);
      return 0;
    },
  },

  whoami: {
    group: 'Account',
    summary: 'Show the account and server in use',
    usage: 'opsvornctl whoami [-o text|json]',
    flags: { output: outputFlag(['text', 'json']) },
    examples: ['opsvornctl whoami'],
    async run({ o }) {
      const fmt = outputFormat(o, ['text', 'json']);
      const client = clientFor(o);
      const me = await client.get('/auth/me');
      const via = o.token ? '--token' : process.env.OPSVORN_TOKEN ? 'OPSVORN_TOKEN' : `profile "${client.conn.profileName}"`;
      if (fmt === 'json') return out(json({ ...me, url: client.url, credentials: via })), 0;
      out(`${me.name ? `${me.name} <${me.email}>` : me.email}, ${me.role}, on ${client.url}`);
      note(c.dim(`Credentials: ${via}`));
      return 0;
    },
  },

  profiles: {
    group: 'Account',
    summary: 'List, switch or delete profiles',
    usage: 'opsvornctl profiles [list]\n       opsvornctl profiles use NAME\n       opsvornctl profiles delete NAME [--keep-key]',
    flags: { 'keep-key': { type: 'boolean', desc: 'delete: do not revoke the API key' }, output: outputFlag(['table', 'json']) },
    examples: ['opsvornctl profiles', 'opsvornctl profiles use prod'],
    async run({ o, args }) {
      const [sub = 'list', pname, ...extra] = args;
      if (extra.length) fail(`Usage: opsvornctl profiles ${sub} NAME`);
      const path = configPath(o);
      const cfg = loadConfig(path);
      const names = Object.keys(cfg.profiles).sort();
      const need = () => {
        if (!pname) fail(`Usage: opsvornctl profiles ${sub} NAME`);
        if (!cfg.profiles[pname]) fail(`Profile "${pname}" does not exist${suggest(pname, names)}`, 'List profiles with "opsvornctl profiles"');
        return cfg.profiles[pname];
      };
      if (sub === 'list' || sub === 'ls') {
        const fmt = outputFormat(o, ['table', 'json']);
        const rows = names.map((n) => {
          const p = cfg.profiles[n] ?? {};
          return { name: n, current: n === cfg.current, url: p.url ?? null, user: p.user ?? null, role: p.role ?? null, loggedIn: !!p.token, savedAt: p.savedAt ?? null };
        });
        if (fmt === 'json') return out(json({ config: path, current: cfg.current, profiles: rows })), 0;
        if (!rows.length) return note(`No profiles in ${path}. Run "opsvornctl login --url URL" to create one.`), 0;
        out(table(['', 'PROFILE', 'URL', 'USER', 'ROLE', 'LOGGED IN', 'SAVED'], rows.map((r) => [r.current ? '*' : ' ', r.name, r.url, r.user, r.role, r.loggedIn ? 'yes' : 'no', r.savedAt ? ago(r.savedAt) : ''])));
        return 0;
      }
      if (sub === 'use' || sub === 'switch') {
        const p = need();
        cfg.current = pname;
        saveConfig(path, cfg);
        out(`Using profile "${pname}"${p.url ? ` (${p.url})` : ''}.`);
        return 0;
      }
      if (sub === 'delete' || sub === 'rm') {
        const p = need();
        if (p.keyId && !o.keepKey) await revokeKey(p, o);
        delete cfg.profiles[pname];
        if (cfg.current === pname) cfg.current = null;
        saveConfig(path, cfg);
        out(`Deleted profile "${pname}".`);
        return 0;
      }
      fail(`Unknown subcommand "profiles ${sub}"`, 'Use: profiles list, profiles use NAME, profiles delete NAME');
    },
  },

  version: {
    group: 'Other',
    summary: 'Print the version',
    usage: 'opsvornctl version',
    flags: {},
    examples: ['opsvornctl version'],
    async run() {
      out(`opsvornctl ${VERSION} (node ${process.versions.node})`);
      return 0;
    },
  },

  help: {
    group: 'Other',
    summary: 'Show help for a command',
    usage: 'opsvornctl help [COMMAND]',
    flags: {},
    examples: ['opsvornctl help apply'],
    async run({ args }) {
      if (!args[0]) return out(mainHelp()), 0;
      const name = ALIASES[args[0]] ?? args[0];
      if (!COMMANDS[name]) fail(`Unknown command "${args[0]}"${suggest(args[0], Object.keys(COMMANDS))}`, 'Run "opsvornctl help" for the list of commands');
      out(commandHelp(name));
      return 0;
    },
  },
};

const ALIASES = { iac: 'iac-scan', scan: 'iac-scan', secret: 'secrets', source: 'sources', profile: 'profiles', kind: 'kinds', rm: 'delete' };

// ---------------------------------------------------------------- command data

const SEVERITY_RANK = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
const SEVERITY_ALIASES = { moderate: 'medium', warning: 'medium', informational: 'info', note: 'info', error: 'high' };

function normalizeFinding(f) {
  const raw = String(f?.severity ?? f?.level ?? 'info').toLowerCase();
  const severity = raw in SEVERITY_RANK ? raw : (SEVERITY_ALIASES[raw] ?? 'info');
  const file = f?.path ?? f?.file ?? f?.filename ?? '';
  const line = f?.line ?? f?.startLine ?? f?.location?.line;
  return {
    severity,
    location: file ? `${file}${line ? `:${line}` : ''}` : '',
    resource: String(f?.resource ?? f?.resourceName ?? f?.resourceId ?? ''),
    title: String(f?.title ?? f?.message ?? f?.description ?? f?.name ?? 'Finding'),
    rule: String(f?.ruleId ?? f?.rule ?? f?.checkId ?? f?.check ?? ''),
  };
}

const KIND_PLURALS = {
  User: 'users',
  Schedule: 'schedules',
  EscalationPolicy: 'escalation-policies',
  Service: 'services',
  NotificationChannel: 'channels',
  Monitor: 'monitors',
  SLO: 'slos',
  MaintenanceWindow: 'maintenance',
  StatusPage: 'status-pages',
  Dashboard: 'dashboards',
  LogPipeline: 'log-pipelines',
  CloudAccount: 'cloud-accounts',
};
const pluralOf = (kind) => KIND_PLURALS[kind] ?? `${kind.toLowerCase()}s`;

/** Same matching as the server: Kind, kind, plural, plural without dashes or kind + "s". */
function kindMatches(kind, name) {
  const n = String(name).toLowerCase();
  const l = kind.toLowerCase();
  const p = pluralOf(kind);
  return n === l || n === p || n === p.replace(/-/g, '') || n === `${l}s`;
}

function offlineKinds(bundle) {
  return (bundle.properties?.kind?.enum ?? []).map((kind) => {
    const def = bundle.$defs?.[kind] ?? {};
    return { kind, plural: pluralOf(kind), apiVersion: def.properties?.apiVersion?.const ?? null, description: def.description ?? '' };
  });
}

/** A standalone schema for one kind, cut from the bundle (the same as GET /gitops/schema?kind=). */
export function kindSchemaOffline(bundle, name) {
  const kinds = bundle.properties?.kind?.enum ?? [];
  const kind = kinds.find((k) => kindMatches(k, name));
  if (!kind) fail(`Unknown kind "${name}"${suggest(name, kinds)}`, 'List kinds with "opsvornctl kinds"');
  const defs = {};
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string' && v.startsWith('#/$defs/')) {
        const ref = v.slice('#/$defs/'.length);
        if (!(ref in defs) && bundle.$defs?.[ref]) {
          defs[ref] = bundle.$defs[ref];
          visit(defs[ref]);
        }
      } else visit(v);
    }
  };
  const root = bundle.$defs[kind];
  visit(root);
  return { $schema: bundle.$schema, $id: String(bundle.$id ?? '').replace(/all\.json$/, `${kind}.json`), ...root, $defs: defs };
}

function localUser() {
  try {
    return userInfo().username || 'user';
  } catch {
    return process.env.USER || process.env.USERNAME || 'user';
  }
}

// ---------------------------------------------------------------- help

function flagLines(spec) {
  const rows = Object.entries(spec).map(([name, s]) => [`${s.short ? `-${s.short}, ` : '    '}--${name}${s.type === 'boolean' ? '' : ` ${s.arg ?? 'VALUE'}`}`, s.desc ?? '']);
  const width = Math.min(30, Math.max(...rows.map(([l]) => l.length)) + 2);
  return rows.map(([l, d]) => (l.length + 2 > width ? `  ${l}\n  ${' '.repeat(width)}${d}` : `  ${l.padEnd(width)}${d}`));
}

function mainHelp() {
  const lines = [`${c.bold('opsvornctl')} ${VERSION}: configuration as code for Opsvorn`, '', `${c.bold('Usage:')} opsvornctl <command> [arguments] [options]`];
  const groups = new Map();
  for (const [name, cmd] of Object.entries(COMMANDS)) groups.set(cmd.group, [...(groups.get(cmd.group) ?? []), [name, cmd]]);
  const width = Math.max(...Object.keys(COMMANDS).map((n) => n.length)) + 3;
  for (const [group, list] of groups) {
    lines.push('', c.bold(group));
    for (const [name, cmd] of list) lines.push(`  ${name.padEnd(width)}${cmd.summary}`);
  }
  lines.push(
    '',
    c.bold('Global options'),
    ...flagLines(GLOBAL_FLAGS),
    '',
    c.bold('Environment'),
    '  OPSVORN_URL, OPSVORN_TOKEN, OPSVORN_PROFILE, OPSVORN_CONFIG   server, API key, profile and config file',
    '  OPSVORN_INGEST_KEY                                             ingest key, enough for junit and coverage',
    '  OPSVORN_VAR_<NAME>                                             value for envRef NAME (like --var NAME=VALUE)',
    '  NO_COLOR                                                       plain output',
    '',
    c.bold('Exit codes'),
    '  0 success · 1 error, invalid configuration or failed apply · 2 changes or drift found (diff, plan --detailed-exitcode, drift)',
    '',
    'Run "opsvornctl help <command>" for the options and examples of a command.',
  );
  return lines.join('\n');
}

function commandHelp(name) {
  const cmd = COMMANDS[name];
  const lines = [`${c.bold('Usage:')} ${cmd.usage}`, '', `${cmd.summary}.`];
  if (cmd.description?.length) lines.push('', ...cmd.description);
  if (Object.keys(cmd.flags ?? {}).length) lines.push('', c.bold('Options'), ...flagLines(cmd.flags));
  lines.push('', c.bold('Global options'), ...flagLines(GLOBAL_FLAGS));
  if (cmd.examples?.length) lines.push('', c.bold('Examples'), ...cmd.examples.map((e) => `  $ ${e}`));
  const aliases = Object.entries(ALIASES).filter(([, v]) => v === name).map(([k]) => k);
  if (aliases.length) lines.push('', c.dim(`Aliases: ${aliases.join(', ')}`));
  return lines.join('\n');
}

// ---------------------------------------------------------------- main

/** Index of the command word: the first positional that is not the value of a global option. */
function commandIndex(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') return -1;
    if (a === '-' || !a.startsWith('-')) return i;
    let name = null;
    if (a.startsWith('--')) {
      if (a.includes('=')) continue;
      name = a.slice(2);
    } else {
      if (a.length > 2) continue;
      name = Object.entries(GLOBAL_FLAGS).find(([, f]) => f.short === a[1])?.[0] ?? null;
    }
    const spec = name ? GLOBAL_FLAGS[name] : null;
    if (spec && spec.type !== 'boolean') i++;
  }
  return -1;
}

function reportError(err, debug = false) {
  if (err instanceof CliError) {
    note(`${c.red('error:')} ${err.message}`);
    if (err.hint) note(`${c.dim('hint:')} ${err.hint}`);
    if (debug && err.request) note(c.dim(`(${err.request})`));
    return err.code ?? 1;
  }
  note(`${c.red('error:')} ${err?.message ?? String(err)}`);
  if (debug && err?.stack) note(c.dim(err.stack));
  else note(c.dim('Run again with --debug for details.'));
  return 1;
}

/** Runs opsvornctl with the given arguments and resolves to the exit code. */
export async function main(argv = process.argv.slice(2)) {
  setupColor(argv.includes('--no-color') ? false : argv.includes('--color') ? true : undefined);
  try {
    const at = commandIndex(argv);
    if (at < 0) {
      if (argv.includes('--version') || argv.includes('-v')) return out(`opsvornctl ${VERSION}`), 0;
      const { opts } = parseArgs(argv, GLOBAL_FLAGS);
      out(mainHelp());
      return opts.help || !argv.length ? 0 : 1;
    }
    const word = argv[at];
    const name = ALIASES[word] ?? word;
    const cmd = COMMANDS[name];
    if (!cmd) fail(`Unknown command "${word}"${suggest(word, Object.keys(COMMANDS))}`, 'Run "opsvornctl help" for the list of commands');
    const { opts, positionals } = parseArgs([...argv.slice(0, at), ...argv.slice(at + 1)], { ...GLOBAL_FLAGS, ...cmd.flags });
    setupColor(opts.color);
    if (opts.help) return out(commandHelp(name)), 0;
    if (opts.timeout !== undefined) {
      const t = Number(opts.timeout);
      if (!Number.isFinite(t) || t <= 0 || t > 86_400) fail(`--timeout must be a number of seconds (got "${opts.timeout}")`);
      opts.timeout = t;
    }
    return (await cmd.run({ o: opts, args: positionals, name })) ?? 0;
  } catch (err) {
    return reportError(err, argv.includes('--debug'));
  }
}

function finish(code) {
  process.exitCode = code;
  // Exits once stdout and stderr are flushed: idle HTTP keep-alive sockets would otherwise delay the exit.
  let pending = 2;
  const done = () => {
    if (--pending === 0) process.exit(code);
  };
  process.stdout.write('', done);
  process.stderr.write('', done);
}

const isMain = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  process.stdout.on('error', (err) => {
    if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  });
  main().then(finish, (err) => finish(reportError(err, true)));
}
