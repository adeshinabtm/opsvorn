// Credential masking for protocol and HTTP monitor configs, driven by the field specs:
// `secret` fields and `keyvalue` header maps are hidden from users who may not see secrets.
import { HTTP_SECRET_PATHS, PROTOCOL_SPECS } from '../shared/protocols';

const SECRET_HEADER = /authorization|cookie|token|secret|key|password/i;

const SECRET_KEYS = new Set(Object.values(PROTOCOL_SPECS).flatMap((s) => s.fields.filter((f) => f.kind === 'secret').map((f) => f.key)));
/** `headers` is already handled for every monitor type by the caller. */
const HEADER_MAPS = new Set(Object.values(PROTOCOL_SPECS).flatMap((s) => s.fields.filter((f) => f.kind === 'keyvalue' && f.key !== 'headers').map((f) => f.key)));

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Masks protocol secrets in place (call on a copy). */
export function redactProtocolSecrets(c: Obj, mask: string): void {
  for (const key of SECRET_KEYS) if (typeof c[key] === 'string' && c[key] !== '') c[key] = mask;
  for (const key of HEADER_MAPS) {
    const map = c[key];
    if (isObj(map)) c[key] = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, SECRET_HEADER.test(k) ? mask : v]));
  }
  for (const [parent, key] of HTTP_SECRET_PATHS) {
    const o = c[parent];
    if (isObj(o) && typeof o[key] === 'string' && o[key] !== '') c[parent] = { ...o, [key]: mask };
  }
}

/** Puts back secrets the client returned still masked (in place). */
export function restoreProtocolSecrets(c: Obj, prev: Obj, mask: string): void {
  for (const key of SECRET_KEYS) if (c[key] === mask) c[key] = typeof prev[key] === 'string' ? prev[key] : '';
  for (const key of HEADER_MAPS) {
    const map = c[key];
    if (!isObj(map)) continue;
    const before = isObj(prev[key]) ? prev[key] : {};
    for (const k of Object.keys(map)) if (map[k] === mask) map[k] = typeof before[k] === 'string' ? before[k] : '';
  }
  for (const [parent, key] of HTTP_SECRET_PATHS) {
    const o = c[parent];
    if (!isObj(o) || o[key] !== mask) continue;
    const before = prev[parent];
    o[key] = isObj(before) && typeof before[key] === 'string' ? before[key] : '';
  }
}
