#!/usr/bin/env node
// opsvorn-plugin: scaffold, validate, pack, sign, inspect, publish and install Opsvorn plugins.
// Zero dependencies (Node.js 20+). Packages are byte-for-byte what the Opsvorn server writes for the
// same files: a deterministic gzip'd ustar with an optional ed25519 signature over a content digest.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import zlib from 'node:zlib';

// These settings were called VIGIL_* before; the old names still work.
for (const [name, value] of Object.entries(process.env)) if (name.startsWith('VIGIL_')) process.env[`OPSVORN_${name.slice(6)}`] ??= value;

const CLI_VERSION = '0.1.0';
const MANIFEST_FILE = 'opsvorn-plugin.json';
const SIGNATURE_FILE = 'opsvorn-signature.json';
const SIGNED_PREFIX = 'opsvorn-plugin-signature-v1:';
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const MAX_FILES = 500;
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
const BLOCK = 512;
const EXCLUDED = /(^|\/)(node_modules|\.[^/]*)(\/|$)|\.vgp$|\.pem$|\.key$/;
const KINDS = ['check', 'notifier', 'datasource', 'action', 'panel'];
const TEMPLATE_DIR = fileURLToPath(new URL('./template/', import.meta.url));
const CLI_FILE = fileURLToPath(import.meta.url);

class CliError extends Error {}

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const kb = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`);
const color = (code) => (s) => (process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const red = color(31);
const green = color(32);
const yellow = color(33);
const dim = color(2);
const bold = color(1);

// ------------------------------------------------------------------ tar (mirrors the server's tar.ts)

function headerChecksum(header) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
  return sum;
}

function safePath(raw) {
  let p = raw.replace(/^(\.\/)+/, '');
  if (p.endsWith('/')) p = p.slice(0, -1);
  if (!p) throw new CliError('Empty path in package');
  if (p.length > 255) throw new CliError(`Path too long: ${p.slice(0, 60)}…`);
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new CliError(`Absolute path in package: ${p}`);
  if (p.includes('\\') || p.includes('\0')) throw new CliError(`Invalid path in package: ${p}`);
  if (p.split('/').some((s) => s === '..' || s === '.' || s === '')) throw new CliError(`Path escapes the package: ${p}`);
  return p;
}

function writeString(header, value, offset, length) {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > length) throw new CliError(`Value too long for tar header: ${value}`);
  bytes.copy(header, offset);
}

function writeOctal(header, value, offset, length) {
  writeString(header, value.toString(8).padStart(length - 1, '0'), offset, length - 1);
}

function splitName(p) {
  if (Buffer.byteLength(p) <= 100) return { name: p, prefix: '' };
  for (let i = p.length - 1; i > 0; i--) {
    if (p[i] !== '/') continue;
    const prefix = p.slice(0, i);
    const name = p.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  throw new CliError(`Path too long for a package: ${p}`);
}

function writeTar(entries) {
  const chunks = [];
  for (const entry of [...entries].sort(byPath)) {
    const p = safePath(entry.path);
    const header = Buffer.alloc(BLOCK);
    const { name, prefix } = splitName(p);
    writeString(header, name, 0, 100);
    writeOctal(header, 0o644, 100, 8);
    writeOctal(header, 0, 108, 8);
    writeOctal(header, 0, 116, 8);
    writeOctal(header, entry.data.length, 124, 12);
    writeOctal(header, 0, 136, 12);
    header[156] = 0x30;
    writeString(header, 'ustar\0', 257, 6);
    writeString(header, '00', 263, 2);
    writeString(header, prefix, 345, 155);
    writeString(header, `${headerChecksum(header).toString(8).padStart(6, '0')}\0 `, 148, 8);
    chunks.push(header, entry.data);
    const pad = (BLOCK - (entry.data.length % BLOCK)) % BLOCK;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks);
}

function readString(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function readOctal(buf, offset, length) {
  if (buf[offset] & 0x80) throw new CliError('Entry is too large');
  const text = readString(buf, offset, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new CliError('Corrupt tar header');
  return parseInt(text, 8);
}

function paxPath(data) {
  let pos = 0;
  let found;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) break;
    const len = Number(data.subarray(pos, space).toString('ascii'));
    if (!Number.isInteger(len) || len <= 0 || pos + len > data.length) throw new CliError('Corrupt pax header');
    const record = data.subarray(space + 1, pos + len - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0 && record.slice(0, eq) === 'path') found = record.slice(eq + 1);
    pos += len;
  }
  return found;
}

function readTar(buf) {
  const entries = [];
  const seen = new Set();
  let total = 0;
  let offset = 0;
  let nextPath;
  while (offset + BLOCK <= buf.length) {
    const header = buf.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break;
    if (readOctal(header, 148, 8) !== headerChecksum(header)) throw new CliError('Corrupt tar header (checksum mismatch)');
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156]);
    const dataStart = offset + BLOCK;
    if (dataStart + size > buf.length) throw new CliError('Truncated package');
    const data = buf.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      nextPath = paxPath(data);
      continue;
    }
    if (type === 'g') continue;
    const prefix = readString(header, 257, 6).startsWith('ustar') ? readString(header, 345, 155) : '';
    const name = readString(header, 0, 100);
    const rawPath = nextPath ?? (prefix ? `${prefix}/${name}` : name);
    nextPath = undefined;
    if (type === '5') continue;
    if (type !== '0' && type !== '\0' && type !== '7') throw new CliError(`Packages may only contain regular files (found type "${type}": ${rawPath})`);
    const p = safePath(rawPath);
    const base = p.slice(p.lastIndexOf('/') + 1);
    if (base.startsWith('._') || base === '.DS_Store') continue;
    if (seen.has(p)) throw new CliError(`Duplicate file in package: ${p}`);
    seen.add(p);
    total += size;
    if (entries.length + 1 > MAX_FILES) throw new CliError(`Packages may contain at most ${MAX_FILES} files`);
    if (total > MAX_BYTES) throw new CliError('Packages may be at most 10 MB uncompressed');
    entries.push({ path: p, data: Buffer.from(data) });
  }
  return entries;
}

// ------------------------------------------------------------------ packages (mirrors package.ts)

function contentDigest(files) {
  const lines = [...files]
    .map(([p, data]) => ({ path: p, data }))
    .filter((f) => f.path !== SIGNATURE_FILE)
    .sort(byPath)
    .map((f) => `${f.path}\0${sha256Hex(f.data)}\n`);
  return sha256Hex(lines.join(''));
}

function rawPublicKey(text) {
  const m = /^ed25519:([A-Za-z0-9+/]{43}=)$/.exec(String(text).trim());
  if (!m) return null;
  const raw = Buffer.from(m[1], 'base64');
  return raw.length === 32 ? raw : null;
}

function keyIdOf(publicKey) {
  const raw = rawPublicKey(publicKey);
  if (!raw) throw new CliError('Invalid public key (expected "ed25519:<base64>")');
  return sha256Hex(raw).slice(0, 16);
}

function encodePublicKey(key) {
  const der = key.export({ format: 'der', type: 'spki' });
  return `ed25519:${der.subarray(der.length - 32).toString('base64')}`;
}

function signingKey(privateKey) {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new CliError('Signing keys must be ed25519 (create one with: opsvorn-plugin keygen)');
  const publicKey = encodePublicKey(crypto.createPublicKey(privateKey));
  return { privateKey, publicKey, keyId: keyIdOf(publicKey) };
}

/** --key <file.pem>, or the PEM text in OPSVORN_PLUGIN_KEY (for CI). */
function loadKey(file) {
  let pem;
  if (file) {
    try {
      pem = fs.readFileSync(path.resolve(file), 'utf8');
    } catch (err) {
      throw new CliError(`Cannot read the key ${file}: ${err.message}`);
    }
  } else if (process.env.OPSVORN_PLUGIN_KEY) pem = process.env.OPSVORN_PLUGIN_KEY.replace(/\\n/g, '\n');
  else return null;
  let key;
  try {
    key = crypto.createPrivateKey(pem);
  } catch (err) {
    throw new CliError(`Not a private key${file ? ` (${file})` : ''}: ${err.message}`);
  }
  return signingKey(key);
}

function signDigest(digest, key) {
  const signature = crypto.sign(null, Buffer.from(SIGNED_PREFIX + digest), key.privateKey).toString('base64');
  return { alg: 'ed25519', keyId: key.keyId, publicKey: key.publicKey, signature };
}

function verifySignature(sig, digest) {
  if (!sig) return { status: 'unsigned' };
  try {
    if (sig.alg !== 'ed25519') return { status: 'invalid', error: `Unsupported signature algorithm ${sig.alg}` };
    if (keyIdOf(sig.publicKey) !== sig.keyId) return { status: 'invalid', keyId: sig.keyId, error: 'The key id does not match the public key' };
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, rawPublicKey(sig.publicKey)]), format: 'der', type: 'spki' });
    const ok = crypto.verify(null, Buffer.from(SIGNED_PREFIX + digest), key, Buffer.from(String(sig.signature), 'base64'));
    return ok ? { status: 'valid', keyId: sig.keyId, publicKey: sig.publicKey } : { status: 'invalid', keyId: sig.keyId, error: 'The signature does not match the package contents' };
  } catch (err) {
    return { status: 'invalid', error: err.message };
  }
}

function gzip(tar) {
  const out = zlib.gzipSync(tar, { level: 9 });
  out[9] = 0xff;
  return out;
}

/** Packs files into a .vgp (replacing any signature; signs when a key is given). */
function writePackage(files, key) {
  const entries = [...files].filter(([p]) => p !== SIGNATURE_FILE).map(([p, data]) => ({ path: p, data }));
  if (key) {
    const sig = signDigest(contentDigest(new Map(entries.map((e) => [e.path, e.data]))), key);
    entries.push({ path: SIGNATURE_FILE, data: Buffer.from(`${JSON.stringify(sig, null, 2)}\n`) });
  }
  return gzip(writeTar(entries));
}

/** A plugin folder: regular files only, without dotfiles, node_modules, packages and keys. */
function readDirectory(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new CliError(`${dir} is not a folder`);
  const files = new Map();
  let total = 0;
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const relPath = rel ? `${rel}/${name}` : name;
      if (EXCLUDED.test(relPath)) continue;
      const stat = fs.lstatSync(path.join(dir, relPath));
      if (stat.isDirectory()) walk(relPath);
      else if (stat.isFile()) {
        total += stat.size;
        if (files.size >= MAX_FILES) throw new CliError(`Plugins may contain at most ${MAX_FILES} files`);
        if (total > MAX_BYTES) throw new CliError('Plugins may be at most 10 MB');
        files.set(relPath, fs.readFileSync(path.join(dir, relPath)));
      }
    }
  };
  walk('');
  return files;
}

function stripTopFolder(entries) {
  if (entries.some((e) => e.path === MANIFEST_FILE)) return entries;
  const top = entries[0]?.path.split('/')[0];
  if (!top || !entries.every((e) => e.path.startsWith(`${top}/`))) return entries;
  if (!entries.some((e) => e.path === `${top}/${MANIFEST_FILE}`)) return entries;
  return entries.map((e) => ({ path: e.path.slice(top.length + 1), data: e.data }));
}

function readPackageFile(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    throw new CliError(`Cannot read ${file}: ${err.message}`);
  }
  if (buf.length > MAX_BYTES) throw new CliError('Packages may be at most 10 MB');
  if (buf.length < 18 || buf[0] !== 0x1f || buf[1] !== 0x8b) throw new CliError(`${file} is not a .vgp package (expected a gzip-compressed tar)`);
  let tar;
  try {
    tar = zlib.gunzipSync(buf, { maxOutputLength: MAX_BYTES + MAX_FILES * 1024 + 4096 });
  } catch {
    throw new CliError(`${file} is not valid gzip data (or larger than 10 MB uncompressed)`);
  }
  const files = new Map(stripTopFolder(readTar(tar)).map((e) => [e.path, e.data]));
  let signature = null;
  const sigFile = files.get(SIGNATURE_FILE);
  if (sigFile) {
    try {
      signature = JSON.parse(sigFile.toString('utf8'));
    } catch {
      throw new CliError(`${SIGNATURE_FILE} is not valid JSON`);
    }
  }
  return { buf, files, sha256: sha256Hex(buf), digest: contentDigest(files), signature };
}

/** A folder or a .vgp file. */
function loadSource(target) {
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) throw new CliError(`${target} does not exist`);
  if (fs.statSync(abs).isDirectory()) return { kind: 'folder', dir: abs, files: readDirectory(abs) };
  const pkg = readPackageFile(abs);
  return { kind: 'package', file: abs, ...pkg };
}

// ------------------------------------------------------------------ manifest validation
// The common rules of the server's manifest schema, with the same messages where it matters. The
// server stays the source of truth: it re-validates everything on review and install.

const PLUGIN_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;
const CONTRIBUTION_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const HOST_PATTERN_RE = /^(?:\*|(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::(?:\d{1,5}|\*))?$/;
const VERSION_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-.]+)?$/;
const PARTIAL_RE = /^(\^|~|>=|<=|>|<|=)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z-.]+))?$/;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const OUTPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_NOTIFIER_KEY = 42;
const FORMATS = ['url', 'uri', 'email', 'hostname', 'password', 'textarea', 'code', 'json', 'duration'];
const PROPERTY_TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object'];
const ITEM_TYPES = ['string', 'number', 'integer', 'boolean'];
const PROPERTY_KEYS = ['type', 'title', 'description', 'default', 'enum', 'examples', 'format', 'writeOnly', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'items', 'minItems', 'maxItems'];
const TOP_KEYS = ['$schema', 'id', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'icon', 'categories', 'keywords', 'opsvorn', 'entry', 'permissions', 'settings', 'contributes'];
const CONTRIBUTION_KEYS = {
  checks: ['id', 'name', 'description', 'config', 'timeoutMs'],
  notifiers: ['id', 'name', 'description', 'category', 'config'],
  datasources: ['id', 'name', 'description', 'query', 'returns'],
  panels: ['id', 'title', 'description', 'path', 'height', 'placement'],
  actions: ['id', 'name', 'description', 'input', 'output', 'dangerous'],
  packs: ['id', 'path'],
};
const CONTRIBUTION_MAX = { checks: 20, notifiers: 10, datasources: 10, panels: 10, actions: 20, packs: 5 };
const CODE_KINDS = ['checks', 'notifiers', 'datasources', 'actions'];

const isVersion = (v) => typeof v === 'string' && v.length <= 64 && VERSION_RE.test(v.trim());

function isRange(range) {
  if (typeof range !== 'string' || range.length > 200) return false;
  for (const alt of range.split('||')) {
    let s = alt.trim();
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(s);
    if (hyphen) s = `>=${hyphen[1]} <=${hyphen[2]}`;
    const tokens = s.replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1').split(/\s+/).filter(Boolean);
    for (const t of tokens) if (t !== '*' && !/^[xX]$/.test(t) && !PARTIAL_RE.test(t)) return false;
  }
  return true;
}

function riskyPattern(pattern) {
  const s = pattern.replace(/\\./g, 'x');
  const groups = [];
  let inClass = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === '(') groups.push(false);
    else if (c === ')') {
      const repeats = groups.pop() ?? false;
      const next = s[i + 1];
      if (repeats && (next === '*' || next === '+' || next === '{')) return true;
      if (repeats && groups.length) groups[groups.length - 1] = true;
    } else if ((c === '*' || c === '+' || c === '{' || c === '|') && groups.length) groups[groups.length - 1] = true;
  }
  return false;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRelPath = (p) => typeof p === 'string' && p.length >= 1 && p.length <= 200 && !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '..' || s === '.' || s === '');
const isUrl = (v) => {
  try {
    new URL(v);
    return typeof v === 'string' && v.length <= 500;
  } catch {
    return false;
  }
};
const isSecretProperty = (p) => isObject(p) && (p.writeOnly === true || p.format === 'password');

function valueError(p, v) {
  switch (p.type) {
    case 'string':
      if (typeof v !== 'string') return 'must be a string';
      if (p.pattern && v) {
        try {
          if (!new RegExp(p.pattern, 'u').test(v)) return `must match ${p.pattern}`;
        } catch {
          return null;
        }
      }
      return null;
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? null : 'must be a number';
    case 'integer':
      return Number.isInteger(v) ? null : 'must be an integer';
    case 'boolean':
      return typeof v === 'boolean' ? null : 'must be true or false';
    case 'array':
      return Array.isArray(v) ? null : 'must be an array';
    case 'object':
      return isObject(v) ? null : 'must be an object';
    default:
      return null;
  }
}

function checkSchema(schema, where, errors) {
  if (schema === undefined) return;
  if (!isObject(schema)) return void errors.push(`${where}: must be an object schema ({ "type": "object", "properties": { … } })`);
  for (const k of Object.keys(schema)) if (!['type', 'title', 'description', 'properties', 'required', 'order'].includes(k)) errors.push(`${where}: unknown field "${k}"`);
  if (schema.type !== undefined && schema.type !== 'object') errors.push(`${where}.type: must be "object"`);
  const props = schema.properties ?? {};
  if (!isObject(props)) return void errors.push(`${where}.properties: must be an object`);
  if (Object.keys(props).length > 50) errors.push(`${where}.properties: at most 50 properties`);
  for (const [key, p] of Object.entries(props)) {
    const at = `${where}.properties.${key}`;
    if (!KEY_RE.test(key)) errors.push(`${at}: property names start with a letter or underscore (letters, digits, _ and -; at most 64)`);
    if (!isObject(p)) {
      errors.push(`${at}: must be an object`);
      continue;
    }
    for (const k of Object.keys(p)) if (!PROPERTY_KEYS.includes(k)) errors.push(`${at}: unknown field "${k}"`);
    if (!PROPERTY_TYPES.includes(p.type)) errors.push(`${at}.type: must be one of ${PROPERTY_TYPES.join(', ')}`);
    if (p.format !== undefined && !FORMATS.includes(p.format)) errors.push(`${at}.format: must be one of ${FORMATS.join(', ')}`);
    if (p.enum !== undefined && (!Array.isArray(p.enum) || !p.enum.length || p.enum.length > 200 || p.enum.some((e) => !['string', 'number', 'boolean'].includes(typeof e)))) {
      errors.push(`${at}.enum: 1 to 200 strings, numbers or booleans`);
    }
    for (const n of ['minimum', 'maximum']) if (p[n] !== undefined && typeof p[n] !== 'number') errors.push(`${at}.${n}: must be a number`);
    for (const n of ['minLength', 'maxLength', 'minItems', 'maxItems']) if (p[n] !== undefined && !(Number.isInteger(p[n]) && p[n] >= 0)) errors.push(`${at}.${n}: must be a whole number`);
    if (p.pattern !== undefined) {
      if (typeof p.pattern !== 'string' || p.pattern.length > 500) errors.push(`${at}.pattern: must be a string of at most 500 characters`);
      else {
        try {
          new RegExp(p.pattern, 'u');
          if (riskyPattern(p.pattern)) errors.push(`${at}.pattern: patterns may not repeat a group that itself repeats or alternates (catastrophic backtracking)`);
        } catch {
          errors.push(`${at}.pattern: invalid regular expression`);
        }
      }
    }
    if (p.items !== undefined) {
      if (p.type !== 'array') errors.push(`${at}.items: only allowed on array properties`);
      if (!isObject(p.items) || !ITEM_TYPES.includes(p.items.type)) errors.push(`${at}.items.type: must be one of ${ITEM_TYPES.join(', ')}`);
    }
    if (p.default !== undefined && PROPERTY_TYPES.includes(p.type)) {
      const err = valueError(p, p.default);
      if (err) errors.push(`${at}.default: ${key} ${err}`);
    }
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) errors.push(`${where}.required: must be an array of property names`);
    else for (const r of schema.required) if (!(r in props)) errors.push(`${where}.required: lists "${r}", which is not a property`);
  }
  if (schema.order !== undefined && (!Array.isArray(schema.order) || schema.order.length > 50 || schema.order.some((o) => typeof o !== 'string'))) {
    errors.push(`${where}.order: must be an array of at most 50 property names`);
  }
}

function noSecrets(schema, where, what, errors) {
  if (!isObject(schema) || !isObject(schema.properties)) return;
  for (const [key, p] of Object.entries(schema.properties)) {
    if (isSecretProperty(p)) errors.push(`${where}.properties.${key}: ${what} cannot hold secrets; declare one in permissions.secrets and read it with ctx.secrets.get`);
  }
}

function label(v, at, errors, max = 80) {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > max) errors.push(`${at}: required, 1 to ${max} characters`);
}

/** Validates a parsed manifest: { errors, warnings, manifest } (manifest with defaults applied). */
export function validateManifest(m) {
  const errors = [];
  const warnings = [];
  if (!isObject(m)) return { errors: [`${MANIFEST_FILE} must contain a JSON object`], warnings, manifest: null };
  for (const k of Object.keys(m)) if (!TOP_KEYS.includes(k)) errors.push(`unknown field "${k}"`);
  if (typeof m.id !== 'string' || m.id.length > 40 || !PLUGIN_ID_RE.test(m.id)) {
    errors.push('id: use publisher.name: lowercase letters, digits and dashes, with at least one dot (e.g. acme.json-check), at most 40 characters');
  }
  label(m.name, 'name', errors);
  if (!isVersion(m.version)) errors.push('version: must be a semantic version such as 1.2.3');
  if (m.description !== undefined && (typeof m.description !== 'string' || m.description.length > 500)) errors.push('description: at most 500 characters');
  else if (!m.description) warnings.push('description: add one; it is shown in the marketplace and the review dialog');
  if (m.author !== undefined) {
    const ok = (typeof m.author === 'string' && m.author.trim() && m.author.length <= 120) || (isObject(m.author) && typeof m.author.name === 'string' && m.author.name.trim());
    if (!ok) errors.push('author: a name, or { "name", "email", "url" }');
  }
  for (const k of ['homepage', 'repository']) if (m[k] !== undefined && !isUrl(m[k])) errors.push(`${k}: must be a URL`);
  if (m.license !== undefined && (typeof m.license !== 'string' || m.license.length > 60)) errors.push('license: at most 60 characters');
  if (m.icon !== undefined && !(isRelPath(m.icon) && /\.(svg|png)$/.test(m.icon))) errors.push('icon: a relative path to an .svg or .png file');
  if (m.categories !== undefined && !(Array.isArray(m.categories) && m.categories.length <= 5 && m.categories.every((c) => typeof c === 'string' && c.trim() && c.length <= 30))) {
    errors.push('categories: at most 5 strings of 1 to 30 characters');
  }
  if (m.keywords !== undefined && !(Array.isArray(m.keywords) && m.keywords.length <= 20 && m.keywords.every((c) => typeof c === 'string' && c.trim() && c.length <= 30))) {
    errors.push('keywords: at most 20 strings of 1 to 30 characters');
  }
  if (m.opsvorn !== undefined && !isRange(m.opsvorn)) errors.push('opsvorn: must be a version range such as ">=0.1.0" or "^1.0.0"');
  const entry = m.entry ?? 'index.js';
  if (!(isRelPath(entry) && /\.c?js$/.test(entry))) errors.push('entry: a relative path to a .js file');

  const perms = m.permissions ?? {};
  if (!isObject(perms)) errors.push('permissions: must be an object');
  else {
    for (const k of Object.keys(perms)) if (!['network', 'secrets', 'storage', 'metrics'].includes(k)) errors.push(`permissions: unknown field "${k}"`);
    if (perms.network !== undefined) {
      if (!Array.isArray(perms.network) || perms.network.length > 50) errors.push('permissions.network: at most 50 host patterns');
      else
        perms.network.forEach((h, i) => {
          if (typeof h !== 'string' || !HOST_PATTERN_RE.test(h.trim().toLowerCase())) {
            errors.push(`permissions.network.${i}: use a host name (api.example.com), a wildcard (*.example.com), host:port or "*"`);
          } else if (h.trim() === '*') warnings.push('permissions.network: "*" lets the plugin reach any public host; admins see a warning in the review');
        });
    }
    if (perms.secrets !== undefined) {
      if (!Array.isArray(perms.secrets) || perms.secrets.length > 20) errors.push('permissions.secrets: at most 20 secrets');
      else {
        const names = perms.secrets.map((s) => (typeof s === 'string' ? s : isObject(s) ? s.name : undefined));
        names.forEach((n, i) => {
          if (typeof n !== 'string' || !SECRET_NAME_RE.test(n)) errors.push(`permissions.secrets.${i}: secret names are UPPER_SNAKE_CASE`);
        });
        if (new Set(names).size !== names.length) errors.push('permissions.secrets: duplicate secret name');
      }
    }
    for (const k of ['storage', 'metrics']) if (perms[k] !== undefined && typeof perms[k] !== 'boolean') errors.push(`permissions.${k}: must be true or false`);
  }
  checkSchema(m.settings, 'settings', errors);

  const c = m.contributes ?? {};
  let codeCount = 0;
  let total = 0;
  if (!isObject(c)) errors.push('contributes: must be an object');
  else {
    for (const k of Object.keys(c)) if (!CONTRIBUTION_KEYS[k]) errors.push(`contributes: unknown field "${k}"`);
    for (const [kind, keys] of Object.entries(CONTRIBUTION_KEYS)) {
      const list = c[kind];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        errors.push(`contributes.${kind}: must be an array`);
        continue;
      }
      if (list.length > CONTRIBUTION_MAX[kind]) errors.push(`contributes.${kind}: at most ${CONTRIBUTION_MAX[kind]}`);
      total += list.length;
      if (CODE_KINDS.includes(kind)) codeCount += list.length;
      const seen = new Set();
      list.forEach((item, i) => {
        const at = `contributes.${kind}.${i}`;
        if (!isObject(item)) return void errors.push(`${at}: must be an object`);
        for (const k of Object.keys(item)) if (!keys.includes(k)) errors.push(`${at}: unknown field "${k}"`);
        if (typeof item.id !== 'string' || item.id.length > 32 || !CONTRIBUTION_ID_RE.test(item.id)) errors.push(`${at}.id: use lowercase letters, digits and dashes (at most 32)`);
        else if (seen.has(item.id)) errors.push(`${at}.id: duplicate id "${item.id}"`);
        seen.add(item.id);
        if (kind === 'panels') label(item.title, `${at}.title`, errors);
        else if (kind !== 'packs') label(item.name, `${at}.name`, errors);
        if (item.description !== undefined && (typeof item.description !== 'string' || item.description.length > 500)) errors.push(`${at}.description: at most 500 characters`);
        switch (kind) {
          case 'checks':
            checkSchema(item.config, `${at}.config`, errors);
            if (item.timeoutMs !== undefined && !(Number.isInteger(item.timeoutMs) && item.timeoutMs >= 1000 && item.timeoutMs <= 120_000)) errors.push(`${at}.timeoutMs: 1000 to 120000`);
            if (isObject(item.config) && isObject(item.config.properties)) {
              for (const [key, p] of Object.entries(item.config.properties)) {
                if (key === 'pluginId' || key === 'checkType') errors.push(`${at}.config.properties.${key}: "${key}" is reserved in check configs`);
                if (isSecretProperty(p)) errors.push(`${at}.config.properties.${key}: check configs are stored on the monitor and cannot hold secrets; declare one in permissions.secrets and read it with ctx.secrets.get`);
              }
            }
            break;
          case 'notifiers':
            checkSchema(item.config, `${at}.config`, errors);
            if (item.category !== undefined && (typeof item.category !== 'string' || !item.category.trim() || item.category.length > 40)) errors.push(`${at}.category: 1 to 40 characters`);
            if (typeof m.id === 'string' && typeof item.id === 'string' && m.id.length + item.id.length > MAX_NOTIFIER_KEY) {
              errors.push(`${at}.id: plugin id and notifier id together must be at most ${MAX_NOTIFIER_KEY} characters`);
            }
            break;
          case 'datasources':
            checkSchema(item.query, `${at}.query`, errors);
            noSecrets(item.query, `${at}.query`, 'data source queries are stored on dashboards and', errors);
            if (item.returns !== undefined && !['series', 'table', 'auto'].includes(item.returns)) errors.push(`${at}.returns: series, table or auto`);
            break;
          case 'panels':
            if (!(isRelPath(item.path) && item.path.startsWith('ui/') && /\.html?$/.test(item.path))) errors.push(`${at}.path: panels must point to an .html file under ui/`);
            if (item.height !== undefined && !(Number.isInteger(item.height) && item.height >= 80 && item.height <= 2000)) errors.push(`${at}.height: 80 to 2000`);
            if (item.placement !== undefined && !(Array.isArray(item.placement) && item.placement.length && item.placement.every((p) => p === 'plugin' || p === 'dashboard'))) {
              errors.push(`${at}.placement: a list of "plugin" and/or "dashboard"`);
            }
            break;
          case 'actions':
            checkSchema(item.input, `${at}.input`, errors);
            noSecrets(item.input, `${at}.input`, 'action inputs are stored in workflows and', errors);
            if (item.output !== undefined && !(Array.isArray(item.output) && item.output.length <= 30 && item.output.every((o) => typeof o === 'string' && OUTPUT_KEY_RE.test(o)))) {
              errors.push(`${at}.output: at most 30 identifiers`);
            }
            if (item.dangerous !== undefined && typeof item.dangerous !== 'boolean') errors.push(`${at}.dangerous: must be true or false`);
            break;
          case 'packs':
            if (!(isRelPath(item.path) && item.path.endsWith('.json'))) errors.push(`${at}.path: packs are JSON files`);
            break;
        }
      });
    }
    if (!total) errors.push('contributes: declare at least one contribution (checks, notifiers, datasources, panels, actions or packs)');
  }
  return { errors, warnings, manifest: errors.length ? null : { ...m, entry, contributes: c, permissions: perms }, hasCode: codeCount > 0 };
}

const ALLOWED_MODULES = new Set(['@opsvorn/plugin-sdk', 'opsvorn', '@opsvorn/sdk']);

/** Checks the files a manifest points to, the code's syntax and common sandbox mistakes. */
function checkPackageFiles(m, files, hasCode, errors, warnings) {
  const entry = files.get(m.entry);
  if (!entry) {
    if (hasCode) errors.push(`entry: ${m.entry} is missing`);
  } else if (entry.length > MAX_ENTRY_BYTES) errors.push(`entry: ${m.entry} is larger than 5 MB`);
  else if (!hasCode) warnings.push(`entry: ${m.entry} is not used (the plugin has no checks, notifiers, data sources or actions)`);
  else {
    const code = entry.toString('utf8');
    try {
      new vm.Script(`(function (exports, require, module, opsvorn) {${code}\n})`, { filename: m.entry });
    } catch (err) {
      const line = /:(\d+)\n/.exec(String(err.stack))?.[1];
      errors.push(`entry: ${m.entry}${line ? `:${line}` : ''}: ${err.message}`);
    }
    if (!/module\.exports|exports\.\w+\s*=/.test(code)) warnings.push(`entry: ${m.entry} does not assign module.exports (module.exports = definePlugin({ … }))`);
    for (const mod of code.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!ALLOWED_MODULES.has(mod[1])) warnings.push(`entry: require('${mod[1]}') fails in the sandbox; bundle dependencies into ${m.entry} (esbuild --bundle --platform=neutral --format=cjs)`);
    }
    if (/\bprocess\.(env|exit|argv)\b/.test(code)) warnings.push(`entry: ${m.entry} uses process, which does not exist in the sandbox (use ctx.settings and ctx.secrets)`);
    if (/(^|[^.\w])fetch\(/.test(code)) warnings.push(`entry: ${m.entry} calls a global fetch(); use ctx.fetch (or opsvorn.fetch), which enforces permissions.network`);
    if (/\b(Buffer|TextEncoder|TextDecoder)\b/.test(code)) warnings.push(`entry: ${m.entry} uses Buffer/TextEncoder, which the sandbox does not have (use ctx.crypto.base64Encode, btoa and atob)`);
    for (const kind of CODE_KINDS) {
      for (const item of m.contributes[kind] ?? []) {
        const id = String(item.id);
        const plain = /^[a-z][a-z0-9]*$/.test(id);
        if (!code.includes(`'${id}'`) && !code.includes(`"${id}"`) && !(plain && new RegExp(`\\b${id}\\b`).test(code))) {
          warnings.push(`contributes.${kind}: "${id}" does not appear in ${m.entry} (export it as ${kind}['${id}'])`);
        }
      }
    }
  }
  if (m.icon && !files.has(m.icon)) errors.push(`icon: ${m.icon} is missing`);
  else if (!m.icon) warnings.push('icon: add an .svg or .png icon for the marketplace');
  (m.contributes.panels ?? []).forEach((p, i) => {
    const html = files.get(p.path);
    if (!html) return void errors.push(`contributes.panels.${i}.path: ${p.path} is missing`);
    const text = html.toString('utf8');
    if (/<script(?![^>]*\bsrc=)[^>]*>\s*\S/i.test(text)) warnings.push(`${p.path}: inline <script> blocks are refused by the panel's CSP; move the code to a file under ui/`);
    if (/\son[a-z]+\s*=\s*["']/i.test(text)) warnings.push(`${p.path}: inline event handlers (onclick=…) are refused by the panel's CSP; use addEventListener`);
    const remote = /\b(?:src|href)\s*=\s*["'](https?:)?\/\/[^"']+/i.exec(text);
    if (remote) warnings.push(`${p.path}: ${remote[0]}: panels cannot load anything from the network; ship the file in the package`);
  });
  (m.contributes.packs ?? []).forEach((p, i) => {
    const data = files.get(p.path);
    if (!data) return void errors.push(`contributes.packs.${i}.path: ${p.path} is missing`);
    let pack;
    try {
      pack = JSON.parse(data.toString('utf8'));
    } catch (err) {
      return void errors.push(`${p.path}: not valid JSON: ${err.message}`);
    }
    if (!isObject(pack)) errors.push(`${p.path}: must be a JSON object (an integration pack definition)`);
    else if (pack.id !== p.id) errors.push(`${p.path}: the pack's id "${pack.id}" must match the contribution id "${p.id}"`);
  });
  if (files.has('README.md') || files.has('readme.md')) return;
  warnings.push('README.md: add one; the plugin page shows it');
}

/** Validates a folder or a package: { manifest, errors, warnings, files }. */
function validateFiles(files) {
  const raw = files.get(MANIFEST_FILE);
  if (!raw) return { manifest: null, errors: [`${MANIFEST_FILE} is missing`], warnings: [] };
  let json;
  try {
    json = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    return { manifest: null, errors: [`${MANIFEST_FILE} is not valid JSON: ${err.message}`], warnings: [] };
  }
  const res = validateManifest(json);
  if (res.manifest) checkPackageFiles(res.manifest, files, res.hasCode, res.errors, res.warnings);
  return { manifest: res.errors.length ? null : res.manifest, raw: json, errors: res.errors, warnings: res.warnings };
}

// ------------------------------------------------------------------ arguments

const BOOLEAN_FLAGS = new Set(['force', 'yes', 'json', 'trust-key', 'no-validate', 'enable', 'help', 'version', 'strict']);
const ALIASES = { o: 'out', k: 'key', y: 'yes', f: 'force', h: 'help', v: 'version', s: 'server' };

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--?([A-Za-z][\w-]*)(?:=(.*))?$/.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const name = ALIASES[m[1]] ?? m[1];
    if (BOOLEAN_FLAGS.has(name)) flags[name] = m[2] === undefined ? true : !/^(0|false|no)$/i.test(m[2]);
    else if (m[2] !== undefined) flags[name] = m[2];
    else if (i + 1 < argv.length) flags[name] = argv[++i];
    else throw new CliError(`--${name} needs a value`);
  }
  return { positional, flags };
}

// ------------------------------------------------------------------ commands

function printIssues(errors, warnings) {
  for (const e of errors) console.log(`  ${red('✖')} ${e}`);
  for (const w of warnings) console.log(`  ${yellow('!')} ${w}`);
}

const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30) || 'my-plugin';

const titleCase = (s) =>
  String(s)
    .split(/[-_\s.]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');

const escapeJson = (s) => JSON.stringify(String(s)).slice(1, -1);
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function cmdInit({ positional, flags }) {
  const kind = String(flags.kind ?? flags.template ?? 'check');
  if (!KINDS.includes(kind)) throw new CliError(`--kind must be one of ${KINDS.join(', ')}`);
  const dirArg = positional[0] ?? (typeof flags.id === 'string' ? flags.id.split('.').pop() : 'my-opsvorn-plugin');
  const dir = path.resolve(dirArg);
  const base = path.basename(dir);
  const id = String(flags.id ?? `local.${slug(base)}`).toLowerCase();
  if (id.length > 40 || !PLUGIN_ID_RE.test(id)) throw new CliError(`--id "${id}" is not a plugin id: use publisher.name (lowercase letters, digits and dashes with a dot, e.g. acme.json-check)`);
  const name = String(flags.name ?? titleCase(id.split('.').slice(1).join(' '))).trim().slice(0, 80) || 'My plugin';
  const publisher = String(flags.author ?? id.split('.')[0]);
  const description = String(flags.description ?? `A ${kind} plugin for Opsvorn.`).slice(0, 500);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length && !flags.force) throw new CliError(`${dirArg} is not empty (use --force to write into it anyway)`);
  const cli = path.relative(dir, CLI_FILE).split(path.sep).join('/');
  const values = { id, name, publisher, description, kind, cli };
  const fill = (text, file) => {
    const esc = file.endsWith('.json') ? escapeJson : /\.(html|svg)$/.test(file) ? escapeHtml : (s) => s;
    return text.replace(/\{\{(id|name|publisher|description|kind|cli)\}\}/g, (_, k) => esc(values[k]));
  };
  const written = [];
  const copy = (from, rel) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const src = path.join(from, entry.name);
      const outName = entry.name === 'gitignore' ? '.gitignore' : entry.name;
      const relOut = rel ? `${rel}/${outName}` : outName;
      if (entry.isDirectory()) copy(src, relOut);
      else {
        const target = path.join(dir, relOut);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, /\.(png)$/.test(entry.name) ? fs.readFileSync(src) : fill(fs.readFileSync(src, 'utf8'), entry.name));
        written.push(relOut);
      }
    }
  };
  copy(path.join(TEMPLATE_DIR, 'common'), '');
  copy(path.join(TEMPLATE_DIR, kind), '');
  const check = validateFiles(readDirectory(dir));
  if (check.errors.length) throw new CliError(`The template produced an invalid plugin:\n${check.errors.join('\n')}`);
  const rel = path.relative(process.cwd(), dir) || '.';
  console.log(`${green('✔')} Created ${bold(name)} (${id}), a ${kind} plugin, in ${rel}`);
  for (const f of written.sort()) console.log(dim(`  ${f}`));
  const run = `node ${path.relative(process.cwd(), CLI_FILE).split(path.sep).join('/')}`;
  console.log(`\nNext:\n  ${run} validate ${rel}\n  ${run} keygen --out publisher     (once: signs your packages)\n  ${run} pack ${rel} --key publisher.pem\n  ${run} install ${path.join(rel, `${id}-0.1.0.vgp`)} --trust-key --server https://opsvorn.example.com --api-key vgl_…`);
  return 0;
}

function cmdValidate({ positional, flags }) {
  const target = positional[0] ?? '.';
  const src = loadSource(target);
  const res = validateFiles(src.files);
  let signature = null;
  if (src.kind === 'package') signature = verifySignature(src.signature, src.digest);
  if (signature?.status === 'invalid') res.errors.push(`signature: ${signature.error}`);
  const failed = res.errors.length > 0 || (flags.strict && res.warnings.length > 0);
  if (flags.json) {
    console.log(JSON.stringify({ ok: !failed, id: res.raw?.id ?? null, version: res.raw?.version ?? null, errors: res.errors, warnings: res.warnings, signature }, null, 2));
    return failed ? 1 : 0;
  }
  const title = res.raw && typeof res.raw === 'object' ? `${res.raw.id ?? '?'} ${res.raw.version ?? ''}`.trim() : target;
  if (res.errors.length) console.log(`${red('✖')} ${title}: ${res.errors.length} error${res.errors.length === 1 ? '' : 's'}`);
  else console.log(`${green('✔')} ${title} is valid${res.warnings.length ? ` (${res.warnings.length} warning${res.warnings.length === 1 ? '' : 's'})` : ''}`);
  printIssues(res.errors, res.warnings);
  if (signature) console.log(`  signature: ${signature.status}${signature.keyId ? ` (key ${signature.keyId})` : ''}`);
  return failed ? 1 : 0;
}

function cmdPack({ positional, flags }) {
  const dir = path.resolve(positional[0] ?? '.');
  const files = readDirectory(dir);
  const res = validateFiles(files);
  if (res.errors.length && !flags['no-validate']) {
    console.log(`${red('✖')} Not packed: fix these first (or pass --no-validate)`);
    printIssues(res.errors, res.warnings);
    return 1;
  }
  const key = loadKey(flags.key);
  const buf = writePackage(files, key);
  const id = res.raw?.id ?? path.basename(dir);
  const version = res.raw?.version ?? '0.0.0';
  const out = path.resolve(flags.out ?? path.join(dir, `${id}-${version}.vgp`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buf);
  const info = {
    file: out,
    id,
    version,
    files: files.size + (key ? 1 : 0),
    size: buf.length,
    sha256: sha256Hex(buf),
    digest: contentDigest(files),
    signed: key ? { keyId: key.keyId, publicKey: key.publicKey } : null,
  };
  if (flags.json) {
    console.log(JSON.stringify(info, null, 2));
    return 0;
  }
  console.log(`${green('✔')} Packed ${bold(`${id} ${version}`)} → ${path.relative(process.cwd(), out) || out}`);
  console.log(`  ${info.files} files, ${kb(buf.length)}  sha256 ${info.sha256}`);
  console.log(key ? `  signed with key ${key.keyId}` : `  ${yellow('unsigned')}: admins must allow unsigned plugins to install it (sign with --key publisher.pem)`);
  if (res.warnings.length) printIssues([], res.warnings);
  return 0;
}

function cmdSign({ positional, flags }) {
  const file = positional[0];
  if (!file) throw new CliError('Usage: opsvorn-plugin sign <file.vgp> --key <key.pem> [-o out.vgp]');
  const key = loadKey(flags.key);
  if (!key) throw new CliError('Pass --key <key.pem> (or set OPSVORN_PLUGIN_KEY)');
  const pkg = readPackageFile(path.resolve(file));
  const res = validateFiles(pkg.files);
  if (res.errors.length && !flags['no-validate']) {
    console.log(`${red('✖')} Not signed: the package is invalid`);
    printIssues(res.errors, []);
    return 1;
  }
  const buf = writePackage(pkg.files, key);
  const out = path.resolve(flags.out ?? file);
  fs.writeFileSync(out, buf);
  console.log(`${green('✔')} Signed ${res.raw?.id ?? file} ${res.raw?.version ?? ''} with key ${key.keyId} → ${path.relative(process.cwd(), out) || out}`);
  console.log(`  sha256 ${sha256Hex(buf)}`);
  return 0;
}

function cmdKeygen({ flags }) {
  const base = path.resolve(String(flags.out ?? 'opsvorn-publisher').replace(/\.(pem|pub)$/, ''));
  const pemFile = `${base}.pem`;
  const pubFile = `${base}.pub`;
  if (!flags.force && (fs.existsSync(pemFile) || fs.existsSync(pubFile))) throw new CliError(`${path.basename(pemFile)} already exists (use --force to replace it)`);
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const key = signingKey(privateKey);
  fs.mkdirSync(path.dirname(base), { recursive: true });
  fs.writeFileSync(pemFile, privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), { mode: 0o600 });
  fs.writeFileSync(pubFile, `${key.publicKey}\n`);
  if (flags.json) {
    console.log(JSON.stringify({ privateKey: pemFile, publicKeyFile: pubFile, publicKey: key.publicKey, keyId: key.keyId }, null, 2));
    return 0;
  }
  console.log(`${green('✔')} Created a publisher key (key id ${bold(key.keyId)})`);
  console.log(`  private key: ${path.relative(process.cwd(), pemFile)}  ${dim('(keep it secret; sign with --key)')}`);
  console.log(`  public key:  ${path.relative(process.cwd(), pubFile)}`);
  console.log(`\n  ${key.publicKey}\n`);
  console.log('Admins trust this public key in Plugins → Settings → Trusted publishers (or when they first install a plugin you signed).');
  return 0;
}

function describeManifest(m) {
  const lines = [];
  const c = m.contributes ?? {};
  for (const kind of Object.keys(CONTRIBUTION_KEYS)) {
    for (const item of c[kind] ?? []) lines.push(`${kind.replace(/s$/, '')} ${item.id}${item.name || item.title ? `: ${item.name ?? item.title}` : ''}`);
  }
  const p = m.permissions ?? {};
  const perms = [];
  for (const h of p.network ?? []) perms.push(h === '*' ? 'network: any public host' : `network: ${h}`);
  for (const s of p.secrets ?? []) perms.push(`secret: ${typeof s === 'string' ? s : s.name}`);
  if (p.storage) perms.push('storage');
  if (p.metrics) perms.push('metrics: write');
  return { contributions: lines, permissions: perms };
}

function cmdInspect({ positional, flags }) {
  const file = positional[0];
  if (!file) throw new CliError('Usage: opsvorn-plugin inspect <file.vgp>');
  const pkg = readPackageFile(path.resolve(file));
  const res = validateFiles(pkg.files);
  const signature = verifySignature(pkg.signature, pkg.digest);
  const m = res.raw ?? {};
  const { contributions, permissions } = describeManifest(m);
  const fileList = [...pkg.files].map(([p, data]) => ({ path: p, size: data.length, sha256: sha256Hex(data) })).sort(byPath);
  if (flags.json) {
    console.log(JSON.stringify({ id: m.id, name: m.name, version: m.version, opsvorn: m.opsvorn ?? '*', sha256: pkg.sha256, size: pkg.buf.length, digest: pkg.digest, signature, contributions, permissions, files: fileList, errors: res.errors, warnings: res.warnings }, null, 2));
    return res.errors.length ? 1 : 0;
  }
  console.log(`${bold(`${m.name ?? '?'} ${m.version ?? ''}`)} ${dim(m.id ?? '')}`);
  if (m.description) console.log(`  ${m.description}`);
  console.log(`  Opsvorn ${m.opsvorn ?? '*'}   ${kb(pkg.buf.length)}   sha256 ${pkg.sha256}`);
  console.log(`  digest ${pkg.digest}`);
  const sigText = signature.status === 'valid' ? green(`signed, valid (key ${signature.keyId})`) : signature.status === 'unsigned' ? yellow('unsigned') : red(`invalid signature: ${signature.error}`);
  console.log(`  ${sigText}`);
  console.log(`\nContributes:\n${contributions.map((l) => `  ${l}`).join('\n') || '  nothing'}`);
  console.log(`\nPermissions:\n${permissions.map((l) => `  ${l}`).join('\n') || '  none'}`);
  console.log(`\nFiles:`);
  for (const f of fileList) console.log(`  ${f.path.padEnd(40)} ${kb(f.size).padStart(9)}`);
  if (res.errors.length || res.warnings.length) {
    console.log('');
    printIssues(res.errors, res.warnings);
  }
  return res.errors.length || signature.status === 'invalid' ? 1 : 0;
}

function cmdRegistry({ positional, flags }) {
  const dir = path.resolve(positional[0] ?? '.');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new CliError(`${positional[0] ?? '.'} is not a folder`);
  const out = path.resolve(flags.out ?? path.join(dir, 'registry.json'));
  const baseUrl = flags['base-url'] ? String(flags['base-url']).replace(/\/+$/, '') : null;
  let previous = {};
  try {
    previous = JSON.parse(fs.readFileSync(out, 'utf8'));
  } catch {
    previous = {};
  }
  const published = new Map();
  for (const p of Array.isArray(previous.plugins) ? previous.plugins : []) {
    for (const v of p?.versions ?? []) if (v?.sha256 && v.publishedAt) published.set(v.sha256, v.publishedAt);
  }
  const found = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith('.vgp')) found.push(full);
    }
  };
  walk(dir);
  if (!found.length) throw new CliError(`No .vgp files in ${positional[0] ?? '.'}`);
  const byId = new Map();
  const problems = [];
  for (const file of found) {
    const rel = path.relative(path.dirname(out), file).split(path.sep).join('/');
    let pkg;
    try {
      pkg = readPackageFile(file);
    } catch (err) {
      problems.push(`${rel}: ${err.message}`);
      continue;
    }
    const res = validateFiles(pkg.files);
    if (res.errors.length) {
      problems.push(`${rel}: ${res.errors[0]}`);
      continue;
    }
    const m = res.manifest;
    const sig = verifySignature(pkg.signature, pkg.digest);
    if (sig.status === 'invalid') {
      problems.push(`${rel}: ${sig.error}`);
      continue;
    }
    const list = byId.get(m.id) ?? [];
    if (list.some((x) => x.manifest.version === m.version)) {
      problems.push(`${rel}: ${m.id} ${m.version} is listed twice`);
      continue;
    }
    list.push({ manifest: m, file, rel, pkg });
    byId.set(m.id, list);
  }
  const cmpVersions = (a, b) => {
    const pa = VERSION_RE.exec(a.trim());
    const pb = VERSION_RE.exec(b.trim());
    for (let i = 1; i <= 3; i++) if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) - Number(pb[i]);
    if (!pa[4] !== !pb[4]) return pa[4] ? -1 : 1;
    return (pa[4] ?? '') < (pb[4] ?? '') ? -1 : (pa[4] ?? '') > (pb[4] ?? '') ? 1 : 0;
  };
  const plugins = [...byId.values()]
    .map((list) => {
      list.sort((a, b) => cmpVersions(b.manifest.version, a.manifest.version));
      const latest = list[0];
      const m = latest.manifest;
      const iconData = m.icon ? latest.pkg.files.get(m.icon) : null;
      const icon = iconData && iconData.length <= 64 * 1024 ? `data:${m.icon.endsWith('.svg') ? 'image/svg+xml' : 'image/png'};base64,${iconData.toString('base64')}` : undefined;
      return {
        id: m.id,
        name: m.name,
        description: m.description ?? '',
        author: typeof m.author === 'string' ? m.author : (m.author?.name ?? ''),
        categories: m.categories ?? [],
        keywords: m.keywords ?? [],
        ...(m.homepage ? { homepage: m.homepage } : {}),
        ...(icon ? { icon } : {}),
        versions: list.map((v) => ({
          version: v.manifest.version,
          url: baseUrl ? `${baseUrl}/${v.rel}` : v.rel,
          sha256: v.pkg.sha256,
          size: v.pkg.buf.length,
          opsvorn: v.manifest.opsvorn ?? '*',
          publishedAt: published.get(v.pkg.sha256) ?? new Date().toISOString(),
          permissions: v.manifest.permissions ?? {},
        })),
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const index = { name: String(flags.name ?? previous.name ?? 'Opsvorn plugins'), plugins };
  fs.writeFileSync(out, `${JSON.stringify(index, null, 2)}\n`);
  console.log(`${green('✔')} Wrote ${path.relative(process.cwd(), out) || out}: ${plugins.length} plugin${plugins.length === 1 ? '' : 's'}, ${plugins.reduce((n, p) => n + p.versions.length, 0)} versions`);
  for (const p of plugins) console.log(dim(`  ${p.id}: ${p.versions.map((v) => v.version).join(', ')}`));
  if (problems.length) {
    console.log(yellow(`Skipped ${problems.length}:`));
    for (const p of problems) console.log(`  ${yellow('!')} ${p}`);
  }
  console.log(`\nHost the folder anywhere (static files are enough) and add ${baseUrl ? `${baseUrl}/${path.basename(out)}` : 'the URL of registry.json'} in Plugins → Settings → Registries.`);
  return 0;
}

async function api(server, apiKey, method, route, body, contentType) {
  const url = `${server.replace(/\/+$/, '')}/api/v1${route}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': contentType ?? 'application/json' } : {}) },
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
  } catch (err) {
    throw new CliError(`Cannot reach ${server}: ${err.cause?.message ?? err.message}`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) throw new CliError(`${method} ${route}: HTTP ${res.status}${json?.error ? `: ${json.error}` : text ? `: ${text.slice(0, 200)}` : ''}`);
  return json;
}

async function cmdInstall({ positional, flags }) {
  const target = positional[0];
  const server = String(flags.server ?? process.env.OPSVORN_URL ?? '');
  const apiKey = String(flags['api-key'] ?? process.env.OPSVORN_API_KEY ?? '');
  if (!target || !server || !apiKey) throw new CliError('Usage: opsvorn-plugin install <file.vgp | folder> --server <url> --api-key <vgl_…> [--yes] [--trust-key] (or set OPSVORN_URL and OPSVORN_API_KEY)');
  const abs = path.resolve(target);
  let buf;
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    const files = readDirectory(abs);
    const res = validateFiles(files);
    if (res.errors.length) {
      console.log(`${red('✖')} Not installed: the plugin is invalid`);
      printIssues(res.errors, []);
      return 1;
    }
    buf = writePackage(files, loadKey(flags.key));
  } else buf = readPackageFile(abs).buf;
  const review = await api(server, apiKey, 'POST', '/plugins/review', buf, 'application/octet-stream');
  const m = review.manifest;
  console.log(`${bold(`${m.name} ${m.version}`)} ${dim(m.id)}${review.installed ? `  (installed: ${review.installed.version})` : ''}`);
  console.log(`  signature: ${review.signature.status}${review.signature.keyId ? ` (key ${review.signature.keyId})` : ''}`);
  console.log(`  permissions:${review.permissions.length ? '' : ' none'}`);
  for (const p of review.permissions) console.log(`    ${p.kind === 'network' && p.value === '*' ? yellow('•') : '•'} ${p.text}`);
  for (const w of review.warnings ?? []) console.log(`  ${yellow('!')} ${w}`);
  if (!review.canInstall) {
    for (const b of review.blockers) console.log(`  ${red('✖')} ${b}`);
    return 1;
  }
  if (review.needsTrust && !flags['trust-key']) throw new CliError(`The package is signed by a key this server does not trust (${review.signature.keyId}); pass --trust-key to trust it`);
  if (!flags.yes) {
    if (!process.stdin.isTTY) throw new CliError('Pass --yes to approve these permissions and install');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`Install ${m.name} ${m.version} with these permissions? [y/N] `);
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log('Cancelled');
      return 1;
    }
  }
  const result = await api(server, apiKey, 'POST', '/plugins/install', {
    token: review.token,
    permissions: review.requested,
    ...(flags['trust-key'] ? { trustKey: true } : {}),
    ...(flags.enable !== undefined ? { enable: Boolean(flags.enable) } : {}),
  });
  console.log(`${green('✔')} ${result.upgraded ? `Upgraded ${m.name} from ${result.from} to` : `Installed ${m.name}`} ${result.plugin.version} on ${server}`);
  return 0;
}

const HELP = `opsvorn-plugin ${CLI_VERSION}: build Opsvorn plugins

Usage: opsvorn-plugin <command> [options]

Commands:
  init [dir]                  Create a plugin from a template
      --id <publisher.name>     Plugin id (default local.<folder>)
      --name <text>             Display name
      --kind <kind>             ${KINDS.join(' | ')} (default check)
      --author, --description   Manifest fields
  validate [dir | file.vgp]   Check the manifest, files and code (--json, --strict: fail on warnings)
  pack [dir]                  Build a .vgp (-o <file>, --key <key.pem> to sign, --json)
  sign <file.vgp>             Sign a package (--key <key.pem>, -o <file>; default: in place)
  keygen                      Create an ed25519 publisher key (--out <name>: <name>.pem and <name>.pub)
  inspect <file.vgp>          Show a package's manifest, permissions, files and signature (--json)
  registry [dir]              Write registry.json for the .vgp files in a folder
      --base-url <url>          Absolute download URLs (default: relative to registry.json)
      --name <text>, -o <file>
  install <file.vgp | dir>    Review and install on a server (--server <url> --api-key <vgl_…>
                              --yes --trust-key; or OPSVORN_URL and OPSVORN_API_KEY)

The signing key can also come from OPSVORN_PLUGIN_KEY (PEM text), for CI.`;

const COMMANDS = { init: cmdInit, validate: cmdValidate, pack: cmdPack, sign: cmdSign, keygen: cmdKeygen, inspect: cmdInspect, registry: cmdRegistry, install: cmdInstall };

export async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(CLI_VERSION);
    return 0;
  }
  const fn = COMMANDS[command];
  if (!fn) {
    console.error(`Unknown command "${command}"\n\n${HELP}`);
    return 2;
  }
  try {
    const args = parseArgs(rest);
    if (args.flags.help) {
      console.log(HELP);
      return 0;
    }
    return await fn(args);
  } catch (err) {
    if (err instanceof CliError) {
      console.error(`${red('✖')} ${err.message}`);
      return 1;
    }
    throw err;
  }
}

export { contentDigest, readDirectory, readPackageFile, verifySignature, writePackage };

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(CLI_FILE);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let args = process.argv.slice(2);
  // `npm create opsvorn-plugin my-plugin` runs the create-opsvorn-plugin bin: that means init.
  if (path.basename(process.argv[1]).startsWith('create-opsvorn-plugin') && !COMMANDS[args[0]] && !['help', 'version'].includes(args[0])) args = ['init', ...args];
  main(args).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err);
      process.exitCode = 1;
    },
  );
}
