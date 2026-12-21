import { createVigil } from './app';
import { loadDotEnv } from './lib/env-file';
import { errorMessage } from './lib/util';
import { VERSION } from './version';

const envFile = loadDotEnv();
const vigil = await createVigil().catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { config, ctx } = vigil;
if (envFile) ctx.log.info(`loaded settings from ${envFile}`);

try {
  await vigil.app.listen({ port: config.port, host: config.host });
} catch (err) {
  ctx.log.error(`could not listen on ${config.host}:${config.port}: ${errorMessage(err)}`);
  await vigil.close();
  process.exit(1);
}
await vigil.start();
ctx.log.info(`Opsvorn ${VERSION} ready at ${config.baseUrl} (${ctx.dbKind}${config.engine ? '' : ', engine disabled'})`);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  ctx.log.info(`${signal} received, shutting down`);
  const force = setTimeout(() => {
    ctx.log.warn('shutdown timed out, exiting');
    process.exit(1);
  }, 15_000);
  force.unref();
  try {
    await vigil.close();
    process.exit(0);
  } catch (err) {
    ctx.log.error(`shutdown failed: ${errorMessage(err)}`);
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
