// .vgp packages: a gzip'd ustar of opsvorn-plugin.json, the entry script, assets and UI files, plus an
// optional opsvorn-signature.json. The signature is ed25519 over the content digest (a sha256 of every
// file's path and hash), so it survives re-compression and covers every byte the plugin ships.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { MANIFEST_FILE, SIGNATURE_FILE, hasCode, parseManifest, type Manifest } from './manifest';
import { TarError, readTar, writeTar, type TarEntry } from './tar';

export const MAX_PACKAGE_BYTES = 10 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 10 * 1024 * 1024;
export const MAX_FILES = 500;
export const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
const SIGNED_PREFIX = 'opsvorn-plugin-signature-v1:';
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

export class PackageError extends Error {
  constructor(
    message: string,
    readonly errors: string[] = [message],
  ) {
    super(message);
  }
}

export interface SignatureFile {
  alg: 'ed25519';
  keyId: string;
  publicKey: string;
  signature: string;
}

export interface PluginPackage {
  manifest: Manifest;
  files: Map<string, Buffer>;
  /** sha256 of every file path and hash (what the signature signs). */
  digest: string;
  /** sha256 of the .vgp file itself (what registries publish). */
  sha256: string;
  size: number;
  signature: SignatureFile | null;
}

export type SignatureStatus = 'unsigned' | 'trusted' | 'untrusted' | 'invalid';

export interface SignatureCheck {
  status: SignatureStatus;
  keyId?: string;
  publicKey?: string;
  /** Name of the trusted key that signed it. */
  publisher?: string;
  error?: string;
}

export interface TrustedKey {
  id: string;
  name: string;
  publicKey: string;
}

export const sha256Hex = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');

/** sha256 over "path\0sha256(file)\n" lines in path order, excluding the signature file. */
export function contentDigest(files: Map<string, Buffer> | TarEntry[]): string {
  const list = files instanceof Map ? [...files].map(([p, data]) => ({ path: p, data })) : files;
  const lines = list
    .filter((f) => f.path !== SIGNATURE_FILE)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\0${sha256Hex(f.data)}\n`);
  return sha256Hex(lines.join(''));
}

// ---- keys

export function rawPublicKey(text: string): Buffer | null {
  const m = /^ed25519:([A-Za-z0-9+/]{43}=)$/.exec(text.trim());
  if (!m) return null;
  const raw = Buffer.from(m[1]!, 'base64');
  return raw.length === 32 ? raw : null;
}

export const isPublicKey = (text: string) => rawPublicKey(text) !== null;

export function keyIdOf(publicKey: string): string {
  const raw = rawPublicKey(publicKey);
  if (!raw) throw new PackageError('Invalid public key (expected "ed25519:<base64>")');
  return sha256Hex(raw).slice(0, 16);
}

function publicKeyObject(publicKey: string): crypto.KeyObject {
  const raw = rawPublicKey(publicKey);
  if (!raw) throw new PackageError('Invalid public key (expected "ed25519:<base64>")');
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: 'der', type: 'spki' });
}

export function encodePublicKey(key: crypto.KeyObject): string {
  const der = key.export({ format: 'der', type: 'spki' });
  return `ed25519:${der.subarray(der.length - 32).toString('base64')}`;
}

export interface SigningKey {
  privateKey: crypto.KeyObject;
  publicKey: string;
  keyId: string;
}

export function signingKey(privateKey: crypto.KeyObject | string): SigningKey {
  const key = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  if (key.asymmetricKeyType !== 'ed25519') throw new PackageError('Signing keys must be ed25519');
  const publicKey = encodePublicKey(crypto.createPublicKey(key));
  return { privateKey: key, publicKey, keyId: keyIdOf(publicKey) };
}

/** A key derived from a 32-byte seed (used for the deterministic sample publisher). */
export function signingKeyFromSeed(seed: Buffer): SigningKey {
  if (seed.length !== 32) throw new PackageError('Seeds are 32 bytes');
  return signingKey(crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' }));
}

export function generateSigningKey(): SigningKey & { privateKeyPem: string } {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  return { ...signingKey(privateKey), privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() };
}

export function signDigest(digest: string, key: SigningKey): SignatureFile {
  const signature = crypto.sign(null, Buffer.from(SIGNED_PREFIX + digest), key.privateKey).toString('base64');
  return { alg: 'ed25519', keyId: key.keyId, publicKey: key.publicKey, signature };
}

export function verifySignature(pkg: Pick<PluginPackage, 'digest' | 'signature'>, trusted: TrustedKey[]): SignatureCheck {
  const sig = pkg.signature;
  if (!sig) return { status: 'unsigned' };
  try {
    if (sig.alg !== 'ed25519') return { status: 'invalid', error: `Unsupported signature algorithm ${String(sig.alg)}` };
    const keyId = keyIdOf(sig.publicKey);
    if (keyId !== sig.keyId) return { status: 'invalid', keyId: sig.keyId, error: 'The signature key id does not match its public key' };
    const ok = crypto.verify(null, Buffer.from(SIGNED_PREFIX + pkg.digest), publicKeyObject(sig.publicKey), Buffer.from(sig.signature, 'base64'));
    if (!ok) return { status: 'invalid', keyId, publicKey: sig.publicKey, error: 'The signature does not match the package contents' };
    const match = trusted.find((k) => rawPublicKey(k.publicKey)?.equals(rawPublicKey(sig.publicKey)!));
    return match ? { status: 'trusted', keyId, publicKey: sig.publicKey, publisher: match.name } : { status: 'untrusted', keyId, publicKey: sig.publicKey };
  } catch (err) {
    return { status: 'invalid', error: (err as Error).message };
  }
}

// ---- reading

function parseSignatureFile(data: Buffer): SignatureFile {
  let raw: unknown;
  try {
    raw = JSON.parse(data.toString('utf8'));
  } catch {
    throw new PackageError(`${SIGNATURE_FILE} is not valid JSON`);
  }
  const s = raw as Partial<SignatureFile>;
  if (!s || s.alg !== 'ed25519' || typeof s.keyId !== 'string' || typeof s.publicKey !== 'string' || typeof s.signature !== 'string') {
    throw new PackageError(`${SIGNATURE_FILE} must have alg "ed25519", keyId, publicKey and signature`);
  }
  return { alg: 'ed25519', keyId: s.keyId, publicKey: s.publicKey, signature: s.signature };
}

/** Packages made with `tar czf x.vgp my-plugin/` keep one top folder; strip it. */
function stripTopFolder(entries: TarEntry[]): TarEntry[] {
  if (entries.some((e) => e.path === MANIFEST_FILE)) return entries;
  const top = entries[0]?.path.split('/')[0];
  if (!top || !entries.every((e) => e.path.startsWith(`${top}/`))) return entries;
  if (!entries.some((e) => e.path === `${top}/${MANIFEST_FILE}`)) return entries;
  return entries.map((e) => ({ path: e.path.slice(top.length + 1), data: e.data }));
}

/** Checks that the manifest's files exist. */
export function checkFiles(manifest: Manifest, files: Map<string, Buffer>): string[] {
  const errors: string[] = [];
  const entry = files.get(manifest.entry);
  if (!entry) {
    if (hasCode(manifest)) errors.push(`entry: ${manifest.entry} is not in the package`);
  } else if (entry.length > MAX_ENTRY_BYTES) errors.push(`entry: ${manifest.entry} is larger than 5 MB`);
  if (manifest.icon && !files.has(manifest.icon)) errors.push(`icon: ${manifest.icon} is not in the package`);
  manifest.contributes.panels.forEach((p, i) => {
    if (!files.has(p.path)) errors.push(`contributes.panels.${i}.path: ${p.path} is not in the package`);
  });
  manifest.contributes.packs.forEach((p, i) => {
    if (!files.has(p.path)) errors.push(`contributes.packs.${i}.path: ${p.path} is not in the package`);
  });
  return errors;
}

/** Builds a package from in-memory files (validates the manifest like readPackage does). */
export function packageFromFiles(files: Map<string, Buffer>, meta: { sha256?: string; size?: number } = {}): PluginPackage {
  const manifestFile = files.get(MANIFEST_FILE);
  if (!manifestFile) throw new PackageError(`The package has no ${MANIFEST_FILE}`);
  let raw: unknown;
  try {
    raw = JSON.parse(manifestFile.toString('utf8'));
  } catch (err) {
    throw new PackageError(`${MANIFEST_FILE} is not valid JSON: ${(err as Error).message}`);
  }
  const res = parseManifest(raw);
  if (!res.ok) throw new PackageError(`${MANIFEST_FILE} is invalid: ${res.errors[0]}`, res.errors);
  const missing = checkFiles(res.manifest, files);
  if (missing.length) throw new PackageError(missing[0]!, missing);
  const sigFile = files.get(SIGNATURE_FILE);
  return {
    manifest: res.manifest,
    files,
    digest: contentDigest(files),
    sha256: meta.sha256 ?? '',
    size: meta.size ?? 0,
    signature: sigFile ? parseSignatureFile(sigFile) : null,
  };
}

export function readPackage(buf: Buffer): PluginPackage {
  if (buf.length > MAX_PACKAGE_BYTES) throw new PackageError('Packages may be at most 10 MB');
  if (buf.length < 18 || buf[0] !== 0x1f || buf[1] !== 0x8b) throw new PackageError('Not a .vgp package (expected a gzip-compressed tar)');
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(buf, { maxOutputLength: MAX_UNPACKED_BYTES + MAX_FILES * 1024 + 4096 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) throw new PackageError('Packages may be at most 10 MB uncompressed');
    throw new PackageError('The package is not valid gzip data');
  }
  let entries: TarEntry[];
  try {
    entries = stripTopFolder(readTar(tar, { maxFiles: MAX_FILES, maxBytes: MAX_UNPACKED_BYTES }));
  } catch (err) {
    if (err instanceof TarError) throw new PackageError(err.message);
    throw err;
  }
  return packageFromFiles(new Map(entries.map((e) => [e.path, e.data])), { sha256: sha256Hex(buf), size: buf.length });
}

// ---- writing

function gzip(tar: Buffer): Buffer {
  const out = zlib.gzipSync(tar, { level: 9 });
  out[9] = 0xff; // OS "unknown", so the header does not depend on the build platform
  return out;
}

/** Packs files into a .vgp (replacing any signature; signs when a key is given). */
export function writePackage(files: Map<string, Buffer>, key?: SigningKey): Buffer {
  const entries: TarEntry[] = [...files].filter(([p]) => p !== SIGNATURE_FILE).map(([p, data]) => ({ path: p, data }));
  if (key) {
    const sig = signDigest(contentDigest(entries), key);
    entries.push({ path: SIGNATURE_FILE, data: Buffer.from(`${JSON.stringify(sig, null, 2)}\n`) });
  }
  return gzip(writeTar(entries));
}

export function signPackage(buf: Buffer, key: SigningKey): Buffer {
  return writePackage(readPackage(buf).files, key);
}

const EXCLUDED = /(^|\/)(node_modules|\.[^/]*)(\/|$)|\.vgp$|\.pem$|\.key$/;

/** Reads a plugin folder from disk (dev mode): regular files only, no dotfiles, keys or node_modules. */
export function readDirectory(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let total = 0;
  const walk = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const relPath = rel ? `${rel}/${name}` : name;
      if (EXCLUDED.test(relPath)) continue;
      const stat = fs.lstatSync(path.join(dir, relPath));
      if (stat.isDirectory()) walk(relPath);
      else if (stat.isFile()) {
        total += stat.size;
        if (files.size >= MAX_FILES) throw new PackageError(`Plugins may contain at most ${MAX_FILES} files`);
        if (total > MAX_UNPACKED_BYTES) throw new PackageError('Plugins may be at most 10 MB');
        files.set(relPath, fs.readFileSync(path.join(dir, relPath)));
      }
    }
  };
  walk('');
  return files;
}
