/**
 * Python SDK distribution. `GET /sdk/python` describes the current wheel and `GET /sdk/python/<file>`
 * serves it, so `pip install <url>` works against any Opsvorn server. `GET /sdk/python/simple/` is a
 * one-project PEP 503 index, so `pip install --index-url <base>/sdk/python/simple/ opsvorn-sdk` gets the
 * current wheel without knowing its version. All are public (the SDK holds no secrets) and live
 * outside /api so the install URLs stay short.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PythonSdkUnavailable, pythonWheel, type PythonWheel } from '../sdk/python';
import type { Deps } from './helpers';

const BASE = '/sdk/python';
const SIMPLE = `${BASE}/simple`;

/** PEP 503 name normalization (`Opsvorn_SDK` and `opsvorn.sdk` are `opsvorn-sdk`). */
const projectName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-');

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function simplePage(title: string, links: string[]): string {
  return `<!DOCTYPE html>\n<html>\n<head><meta name="pypi:repository-version" content="1.0"><title>${escapeHtml(title)}</title></head>\n<body>\n${links.join('<br>\n')}\n</body>\n</html>\n`;
}

const origin = (req: FastifyRequest): string => `${req.protocol}://${req.host}`;

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((raw) => {
    const tag = raw.trim();
    return tag === '*' || tag === etag || tag === `W/${etag}`;
  });
}

export async function sdkPythonRootRoutes(app: FastifyInstance, { ctx }: Deps): Promise<void> {
  let warned = false;
  const load = async (reply: FastifyReply): Promise<PythonWheel | undefined> => {
    try {
      return await pythonWheel();
    } catch (err) {
      if (!(err instanceof PythonSdkUnavailable)) throw err;
      if (!warned) {
        warned = true;
        ctx.log.warn(`python sdk: ${err.message}; set OPSVORN_SDK_PYTHON_DIR to serve the wheel`);
      }
      void reply.code(404).send({ error: 'The Python SDK is not available on this server' });
      return undefined;
    }
  };

  app.get(BASE, async (req, reply) => {
    const wheel = await load(reply);
    if (!wheel) return reply;
    const url = `${origin(req)}${BASE}/${wheel.filename}`;
    void reply.header('cache-control', 'no-cache');
    return {
      version: wheel.version,
      wheel: url,
      install: `pip install ${url}`,
      filename: wheel.filename,
      sha256: wheel.sha256,
      size: wheel.data.length,
      requiresPython: wheel.requiresPython ?? null,
    };
  });

  app.get(SIMPLE, async (_req, reply) => {
    const wheel = await load(reply);
    if (!wheel) return reply;
    const project = projectName(wheel.distribution);
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-cache')
      .send(simplePage('Opsvorn SDK packages', [`<a href="${SIMPLE}/${project}/">${project}</a>`]));
  });

  app.get<{ Params: { project: string } }>(`${SIMPLE}/:project`, async (req, reply) => {
    const wheel = await load(reply);
    if (!wheel) return reply;
    const project = projectName(wheel.distribution);
    if (projectName(req.params.project) !== project) {
      return reply.code(404).type('text/html; charset=utf-8').send(simplePage('Not found', []));
    }
    const requires = wheel.requiresPython ? ` data-requires-python="${escapeHtml(wheel.requiresPython)}"` : '';
    const href = `${origin(req)}${BASE}/${wheel.filename}#sha256=${wheel.sha256}`;
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-cache')
      .send(simplePage(`Links for ${project}`, [`<a href="${escapeHtml(href)}"${requires}>${wheel.filename}</a>`]));
  });

  app.get<{ Params: { file: string } }>(`${BASE}/:file`, async (req, reply) => {
    const wheel = await load(reply);
    if (!wheel) return reply;
    if (req.params.file !== wheel.filename) {
      return reply.code(404).send({ error: `No such file; the current wheel is ${wheel.filename}`, wheel: `${BASE}/${wheel.filename}` });
    }
    void reply
      .header('etag', wheel.etag)
      .header('cache-control', 'public, max-age=300')
      .header('content-disposition', `attachment; filename="${wheel.filename}"`);
    if (etagMatches(req.headers['if-none-match'], wheel.etag)) return reply.code(304).send();
    return reply.type('application/octet-stream').send(wheel.data);
  });
}
