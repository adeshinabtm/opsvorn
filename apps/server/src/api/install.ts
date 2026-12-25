import type { FastifyInstance } from 'fastify';
import { download } from '../install/files';
import { errorMessage, HttpError } from '../lib/util';
import { etagMatches } from '../telemetry/wire/dd-routes';
import type { Deps } from './helpers';

/** Unauthenticated downloads used by the setup guides: `curl <workspace>/install/opsvorn-runner.tgz`. */
export async function installRoutes(app: FastifyInstance, { ctx }: Deps): Promise<void> {
  app.get('/install/:name', async (req, reply) => {
    const { name } = req.params as { name: string };
    const file = await download(name).catch((err: unknown) => {
      ctx.log.error(`/install/${name} is unavailable: ${errorMessage(err)}`);
      throw new HttpError(503, 'This download is not available right now');
    });
    if (!file) throw new HttpError(404, 'There is no download with this name');
    reply.header('etag', file.etag).header('cache-control', 'public, max-age=300');
    if (etagMatches(req.headers['if-none-match'], file.etag)) return reply.code(304).send();
    return reply.type(file.type).header('content-disposition', `attachment; filename="${name}"`).send(file.data);
  });
}
