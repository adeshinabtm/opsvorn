// `node --import @opsvorn/sdk-node/register app.mjs`: starts the SDK from environment variables before
// the application (ES modules or CommonJS) loads. Loaded through require so it shares the module
// cache the instrumentation hooks into.
import { createRequire } from 'node:module';

createRequire(import.meta.url)('./register.cjs');
