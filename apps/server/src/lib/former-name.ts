// Opsvorn was developed under the name Vigil. Settings, request headers and documents that still carry
// that name are translated here; everything Opsvorn writes uses the current one.

const FORMER_SETTING = 'VIGIL_';

/** `VIGIL_*` settings stand in for `OPSVORN_*` settings that are missing or blank. */
export function adoptFormerSettings(env: NodeJS.ProcessEnv = process.env): void {
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith(FORMER_SETTING) && value) env[`OPSVORN_${name.slice(FORMER_SETTING.length)}`] ||= value;
  }
}

const FORMER_HEADER = 'x-vigil-';
/** Between the hosted gateway and its workers only; it never had another name, so nobody else may send it as one. */
const INTERNAL_HEADER = 'provision';

/** Renames `x-vigil-*` request headers and gRPC metadata in place. The current name wins when a client sends both. */
export function renameFormerHeaders(headers: Record<string, unknown>): void {
  for (const name in headers) {
    if (!name.startsWith(FORMER_HEADER)) continue;
    const rest = name.slice(FORMER_HEADER.length);
    if (rest !== INTERNAL_HEADER) headers[`x-opsvorn-${rest}`] ??= headers[name];
    delete headers[name];
  }
}

const FORMER_KEY = /^((?:[a-z0-9-]+\.)*)vigil\.dev\//;

/** Versions, annotations and extensions of the documents customers write live under `opsvorn.com/`, formerly `vigil.dev/`. */
export const currentKey = (key: string): string => key.replace(FORMER_KEY, '$1opsvorn.com/').replace(/^vigil\//, 'opsvorn/');

/** The map with former keys renamed. A key that is present in both forms keeps its current value. */
export function currentKeys<T>(map: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(map)) {
    const name = currentKey(key);
    if (name === key || !(name in map)) out[name] = value;
  }
  return out;
}
