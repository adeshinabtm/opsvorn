import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { HttpError } from '../lib/util';
import { SdkPackageMissingError, SdkTarballCache, sdkNodeDir, type SdkTarball } from '../sdk/node';
import type { Deps } from './helpers';

/** Shape of `GET /sdk/node`. */
export interface SdkNodeInfo {
  name: string;
  version: string;
  /** Tarball of this exact version (what `install` uses). */
  tarball: string;
  /** Always the newest tarball this server has. */
  latest: string;
  install: string;
  integrity: string;
  shasum: string;
  size: number;
  unpackedSize: number;
  files: number;
  node?: string;
}

/** `If-None-Match` matches the ETag (weak comparison, lists and `*`). */
function notModified(req: FastifyRequest, etag: string): boolean {
  const header = req.headers['if-none-match'];
  if (!header) return false;
  return header.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || t.replace(/^W\//, '') === etag;
  });
}

/**
 * Unauthenticated downloads of the Node.js SDK (`npm install <server>/sdk/node/latest.tgz`), built
 * from packages/sdk-node at runtime.
 */
export async function sdkNodeRoutes(app: FastifyInstance, { ctx }: Deps): Promise<void> {
  const cache = new SdkTarballCache(sdkNodeDir);
  let warned = false;

  const load = async (): Promise<SdkTarball> => {
    try {
      return await cache.get();
    } catch (err) {
      if (!(err instanceof SdkPackageMissingError)) throw err;
      if (!warned) {
        warned = true;
        ctx.log.warn(`${err.message}; /sdk/node downloads are unavailable (set OPSVORN_SDK_NODE_DIR)`);
      }
      throw new HttpError(404, 'The Node.js SDK is not available on this server');
    }
  };

  const send = (req: FastifyRequest, reply: FastifyReply, sdk: SdkTarball, cacheControl: string) => {
    reply.header('etag', sdk.etag).header('cache-control', cacheControl);
    if (notModified(req, sdk.etag)) return reply.code(304).send();
    return reply
      .type('application/gzip')
      .header('content-disposition', `attachment; filename="${sdk.filename}"`)
      .send(sdk.data);
  };

  app.get('/sdk/node', async (_req, reply): Promise<SdkNodeInfo> => {
    const sdk = await load();
    const base = ctx.config.baseUrl;
    const tarball = `${base}/sdk/node/${sdk.filename}`;
    reply.header('cache-control', 'no-cache');
    return {
      name: sdk.name,
      version: sdk.version,
      tarball,
      latest: `${base}/sdk/node/latest.tgz`,
      install: `npm install ${tarball}`,
      integrity: sdk.integrity,
      shasum: sdk.shasum,
      size: sdk.data.length,
      unpackedSize: sdk.unpackedSize,
      files: sdk.files,
      node: sdk.node,
    };
  });

  app.get('/sdk/node/latest.tgz', async (req, reply) => send(req, reply, await load(), 'no-cache'));

  app.get<{ Params: { file: string } }>('/sdk/node/:file', async (req, reply) => {
    const sdk = await load();
    if (req.params.file !== sdk.filename) throw new HttpError(404, `Unknown SDK tarball; this server has ${sdk.filename}`);
    return send(req, reply, sdk, 'public, max-age=300');
  });
}
