// Serves the feature flags SDK (sdk/opsvorn-flags.js), minified once per process with the RUM SDK's
// minifier. Names are not mangled: the SDK reads and writes wire objects whose property names
// (key, kind, variant…) must survive.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { minifyJs, type SdkBundle } from '../telemetry/rum/sdk';

const SDK_PATH = fileURLToPath(new URL('./sdk/opsvorn-flags.js', import.meta.url));

let cached: SdkBundle | null = null;

/** The minified SDK as a classic script (sets globalThis.OpsvornFlags) and as an ES module. */
export function flagsSdk(): SdkBundle {
  if (cached) return cached;
  const src = readFileSync(SDK_PATH, 'utf8');
  const js = `${minifyJs(src, { mangle: false })}\n`;
  const mjs = `${js}export default globalThis.OpsvornFlags;\n`;
  const etag = `"${createHash('sha256').update(js).digest('hex').slice(0, 16)}"`;
  cached = { version: /\bVERSION = '([^']+)'/.exec(src)?.[1] ?? '0.0.0', js, mjs, etag, bytes: Buffer.byteLength(js) };
  return cached;
}

/** The unminified SDK source. */
export function flagsSdkSource(): string {
  return readFileSync(SDK_PATH, 'utf8');
}
