// The Datadog Agent's Data Streams endpoint (`POST /v0.1/pipeline_stats`, gzip msgpack) on the APM
// agent port and under /datadog/:apiKey on the main port, so DSM-enabled tracers report pathway
// stats to Opsvorn the same way they report traces.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { decodeWireBody } from '../wire/body';
import { registerAgentPortRoute } from '../wire/dd-routes';
import { decodeMsgpack } from '../wire/msgpack';
import { ingestPipelineStats } from './pipeline-stats';

export const PIPELINE_STATS_PATH = '/v0.1/pipeline_stats';

registerAgentPortRoute((app, { ctx, limits }) => {
  const body = { bodyLimit: limits.maxBodyBytes };
  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const { buffer } = await decodeWireBody(req, limits);
    if (buffer.length) await ingestPipelineStats(ctx, decodeMsgpack(buffer, { maxDepth: 16 }));
    return reply.code(202).send({});
  };
  app.post(PIPELINE_STATS_PATH, body, handler);
  app.put(PIPELINE_STATS_PATH, body, handler);
}, [PIPELINE_STATS_PATH]);
