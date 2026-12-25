import { createOpsvorn } from './app';
import { hostedOrigin } from './hosting/registration';
import { loadDotEnv } from './lib/env-file';
import { installOutboundGuard } from './lib/outbound-guard';
import { errorMessage } from './lib/util';
import { VERSION } from './version';

const envFile = loadDotEnv();
const origin = process.env.OPSVORN_HOSTED_ORIGIN;
const key = process.env.OPSVORN_SLOT_KEY;
if (Boolean(key) !== Boolean(origin)) throw new Error('Set both OPSVORN_HOSTED_ORIGIN and OPSVORN_SLOT_KEY on an organization worker.');
if (key) {
  process.env.OPSVORN_OUTBOUND_PRIVATE = 'deny';
  if (new URL(hostedOrigin(origin)).protocol === 'https:') delete process.env.OPSVORN_OUTBOUND_ALLOW;
  delete process.env.OPSVORN_SLOT_KEY;
  installOutboundGuard();
}
const opsvorn = await createOpsvorn({}, key && origin ? { key, origin } : undefined).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { config, ctx } = opsvorn;
if (envFile) ctx.log.info(`loaded settings from ${envFile}`);

try {
  await opsvorn.app.listen({ port: config.port, host: config.host });
} catch (err) {
  ctx.log.error(`could not listen on ${config.host}:${config.port}: ${errorMessage(err)}`);
  await opsvorn.close();
  process.exit(1);
}
await opsvorn.start();
const destination = key && !config.organization ? 'for organization assignment' : `at ${config.baseUrl}`;
ctx.log.info(`Opsvorn ${VERSION} ready ${destination} (${ctx.dbKind}${config.engine ? '' : ', engine disabled'})`);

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
    await opsvorn.close();
    process.exit(0);
  } catch (err) {
    ctx.log.error(`shutdown failed: ${errorMessage(err)}`);
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
