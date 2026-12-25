// Object stores for archive files: local disk (under the data directory), S3 / S3-compatible
// (signed with SigV4), and memory (for in-memory instances: tests and demos).
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Ctx } from '../../../engine/context';
import { sendErrorText } from '../../../lib/outbound';
import type { DestinationConfigs, OpenSecrets } from '../destinations/config';
import { PermanentError } from '../destinations/queue';
import { httpSend } from '../destinations/transports';
import { encodeKey, sha256Hex, signV4 } from './sigv4';

export interface ObjectStore {
  put(key: string, body: Buffer, signal?: AbortSignal): Promise<void>;
  get(key: string, signal?: AbortSignal): Promise<Buffer>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
  /** Where the files go, for messages. */
  where: string;
}

// ---------------------------------------------------------------- memory

const MEMORY_CAP_BYTES = 64 * 1024 * 1024;
const memory = new WeakMap<Ctx, { files: Map<string, Buffer>; bytes: number }>();

export function memoryStore(ctx: Ctx, root: string): ObjectStore {
  let space = memory.get(ctx);
  if (!space) memory.set(ctx, (space = { files: new Map(), bytes: 0 }));
  const s = space;
  const full = (key: string) => `${root}/${key}`;
  return {
    where: `${root} (in memory)`,
    async put(key, body) {
      const old = s.files.get(full(key));
      if (s.bytes - (old?.length ?? 0) + body.length > MEMORY_CAP_BYTES) throw new PermanentError('The in-memory archive is full (64 MB); use a data directory for real archives');
      s.bytes += body.length - (old?.length ?? 0);
      s.files.set(full(key), Buffer.from(body));
    },
    async get(key) {
      const b = s.files.get(full(key));
      if (!b) throw new PermanentError(`Archive file ${key} not found`);
      return b;
    },
    async delete(key) {
      const b = s.files.get(full(key));
      if (b) {
        s.bytes -= b.length;
        s.files.delete(full(key));
      }
    },
  };
}

// ---------------------------------------------------------------- local disk

export function localStore(root: string): ObjectStore {
  const base = path.resolve(root);
  const resolve = (key: string) => {
    const file = path.resolve(base, key);
    if (!file.startsWith(base + path.sep)) throw new PermanentError(`Invalid archive path ${key}`);
    return file;
  };
  const fail = (err: unknown, what: string): never => {
    const code = (err as NodeJS.ErrnoException).code;
    const msg = `${what}: ${code ?? (err instanceof Error ? err.message : String(err))}`;
    // Missing permissions or a read-only disk will not fix themselves; a full disk might.
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') throw new PermanentError(msg);
    throw new Error(msg);
  };
  return {
    where: base,
    async put(key, body) {
      const file = resolve(key);
      const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
      try {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(tmp, body);
        await fs.rename(tmp, file);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        fail(err, `Could not write ${file}`);
      }
    },
    async get(key) {
      try {
        return await fs.readFile(resolve(key));
      } catch (err) {
        return fail(err, `Could not read ${key}`);
      }
    },
    async delete(key) {
      await fs.rm(resolve(key), { force: true });
    },
  };
}

// ---------------------------------------------------------------- S3

const xmlTag = (xml: string, tag: string) => xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? null;

/** Rewrites an S3 XML error ("HTTP 403: <Error><Code>…") as "AccessDenied: Access Denied". */
function s3Error(err: unknown): never {
  if (!(err instanceof Error)) throw err;
  const m = err.message.match(/^HTTP (\d+): (.*)$/s);
  if (m) {
    const code = xmlTag(m[2]!, 'Code');
    const message = xmlTag(m[2]!, 'Message');
    if (code) {
      const text = `S3 ${m[1]} ${code}${message ? `: ${message}` : ''}`;
      throw err instanceof PermanentError ? new PermanentError(text) : new Error(text);
    }
  }
  throw err;
}

export function s3Store(cfg: DestinationConfigs['s3'], secrets: OpenSecrets): ObjectStore {
  if (!secrets.accessKeyId || !secrets.secretAccessKey) throw new PermanentError('The access key id and secret access key are required');
  const credentials = { accessKeyId: secrets.accessKeyId, secretAccessKey: secrets.secretAccessKey, ...(secrets.sessionToken ? { sessionToken: secrets.sessionToken } : {}) };
  let origin: string;
  let basePath: string;
  if (cfg.endpoint) {
    const u = new URL(cfg.endpoint);
    origin = u.origin;
    basePath = `${u.pathname.replace(/\/+$/, '')}/${cfg.bucket}`;
  } else if (cfg.forcePathStyle || cfg.bucket.includes('.')) {
    // Virtual-hosted URLs for buckets with dots fail TLS validation (*.s3.amazonaws.com).
    origin = `https://s3.${cfg.region}.amazonaws.com`;
    basePath = `/${cfg.bucket}`;
  } else {
    origin = `https://${cfg.bucket}.s3.${cfg.region}.amazonaws.com`;
    basePath = '';
  }
  const host = new URL(origin).host;

  const request = async (method: 'GET' | 'PUT' | 'DELETE', key: string, body: Buffer | undefined, signal: AbortSignal | undefined) => {
    const p = `${basePath}/${encodeKey(key)}`;
    const extra: Record<string, string> = {};
    if (method === 'PUT') {
      // Not content-encoding: the files are gzip objects, and fetch would decompress them on read.
      extra['content-type'] = 'application/gzip';
      if (cfg.storageClass) extra['x-amz-storage-class'] = cfg.storageClass;
    }
    const signed = signV4({ method, host, path: p, headers: extra, payloadHash: sha256Hex(body ?? ''), region: cfg.region, credentials });
    try {
      return await httpSend(`${origin}${p}`, { method, headers: signed.headers, ...(body ? { body } : {}) }, signal ?? AbortSignal.timeout(30_000));
    } catch (err) {
      return s3Error(err);
    }
  };

  return {
    where: `s3://${cfg.bucket}${cfg.endpoint ? ` at ${host}` : ''}`,
    async put(key, body, signal) {
      await request('PUT', key, body, signal);
    },
    async get(key, signal) {
      const p = `${basePath}/${encodeKey(key)}`;
      const signed = signV4({ method: 'GET', host, path: p, payloadHash: sha256Hex(''), region: cfg.region, credentials });
      let res: Response;
      try {
        res = await fetch(`${origin}${p}`, { headers: signed.headers, signal: signal ?? AbortSignal.timeout(60_000), redirect: 'manual' });
      } catch (err) {
        throw new Error(`S3 request failed: ${sendErrorText(err)}`);
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 2000);
        const code = xmlTag(text, 'Code');
        const msg = `S3 ${res.status}${code ? ` ${code}` : ''}${xmlTag(text, 'Message') ? `: ${xmlTag(text, 'Message')}` : ''}`;
        throw res.status >= 500 || res.status === 429 ? new Error(msg) : new PermanentError(msg);
      }
      return Buffer.from(await res.arrayBuffer());
    },
    async delete(key, signal) {
      await request('DELETE', key, undefined, signal);
    },
  };
}

// ---------------------------------------------------------------- by destination

export interface ArchiveTarget {
  type: string;
  config: Record<string, unknown>;
}

export const LOCAL_ARCHIVE_REFUSED = 'Files can\'t be kept on Opsvorn\'s own disk. Send archives to Amazon S3 or a compatible bucket.';

/** The store an archive destination writes to. Throws PermanentError when it cannot be built. */
export function storeFor(ctx: Ctx, dest: ArchiveTarget, secrets: OpenSecrets): ObjectStore {
  if (dest.type === 's3') return s3Store(dest.config as DestinationConfigs['s3'], secrets);
  if (dest.type !== 'local') throw new PermanentError(`${dest.type} is not an archive destination`);
  if (ctx.config.organization) throw new PermanentError(LOCAL_ARCHIVE_REFUSED);
  const dir = (dest.config as DestinationConfigs['local']).directory || 'logs';
  if (ctx.config.dataDir === ':memory:') return memoryStore(ctx, dir);
  return localStore(path.join(ctx.config.dataDir, 'archives', dir));
}
