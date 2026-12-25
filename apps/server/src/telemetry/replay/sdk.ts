// Serves the Session Replay recorder (sdk/opsvorn-replay.js), minified once per process with the RUM
// SDK's minifier (same source conventions, see ../rum/sdk.ts). The RUM SDK loads it from
// /rum/v1/replay.js, next to its own script, for sessions sampled for replay.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { minifyJs } from '../rum/sdk';

const RECORDER_PATH = fileURLToPath(new URL('./sdk/opsvorn-replay.js', import.meta.url));

export interface ReplayRecorderBundle {
  /** The recorder's VERSION constant. */
  version: string;
  js: string;
  etag: string;
  bytes: number;
}

let cached: ReplayRecorderBundle | null = null;

export function replayRecorder(): ReplayRecorderBundle {
  if (cached) return cached;
  const src = replayRecorderSource();
  const js = `${minifyJs(src)}\n`;
  const etag = `"${createHash('sha256').update(js).digest('hex').slice(0, 16)}"`;
  cached = { version: /\bVERSION = '([^']+)'/.exec(src)?.[1] ?? '0.0.0', js, etag, bytes: Buffer.byteLength(js) };
  return cached;
}

/** The unminified recorder source (tests build it with its test hooks). */
export function replayRecorderSource(): string {
  return readFileSync(RECORDER_PATH, 'utf8');
}
