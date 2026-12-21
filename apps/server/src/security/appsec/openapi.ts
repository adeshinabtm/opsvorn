import { parse as parseYaml } from 'yaml';
import { isIdSegment } from '../../telemetry/traces/derive';

// OpenAPI 3.x / Swagger 2.0 documents (JSON or YAML): operations with their security and deprecation,
// and route matching against the routes discovered from traces.

export interface SpecOperation {
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  deprecated: boolean;
  secured: boolean;
}

export interface ParsedSpec {
  title: string;
  version: string;
  format: 'openapi-3' | 'swagger-2';
  basePath: string;
  operations: SpecOperation[];
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const MAX_OPERATIONS = 5000;

type J = Record<string, unknown>;
const obj = (x: unknown): J => (x && typeof x === 'object' && !Array.isArray(x) ? (x as J) : {});

/** True when a security requirement list demands credentials (an empty object means "optional"). */
function requiresAuth(security: unknown): boolean | null {
  if (!Array.isArray(security)) return null;
  if (!security.length) return false;
  return security.every((req) => Object.keys(obj(req)).length > 0);
}

function serverBasePath(doc: J): string {
  const servers = Array.isArray(doc.servers) ? doc.servers : [];
  const url = typeof obj(servers[0]).url === 'string' ? (obj(servers[0]).url as string) : '';
  if (!url) return '';
  const vars = obj(obj(servers[0]).variables);
  const resolved = url.replace(/\{(\w+)\}/g, (_, k: string) => {
    const d = obj(vars[k]).default;
    return typeof d === 'string' ? d : '';
  });
  let path = resolved;
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/.*)?$/i.exec(resolved);
  if (m) path = m[1] ?? '';
  else if (/^\/\/[^/]*/.test(resolved)) path = resolved.replace(/^\/\/[^/]*/, '');
  return path.replace(/\/+$/, '');
}

/** Parses an OpenAPI 3 or Swagger 2 document. Throws a user-facing error when it is neither. */
export function parseOpenApi(text: string): ParsedSpec {
  const src = text.replace(/^\uFEFF/, '').trim();
  if (!src) throw new Error('the document is empty');
  let raw: unknown;
  try {
    raw = src.startsWith('{') ? JSON.parse(src) : parseYaml(src, { maxAliasCount: 200 });
  } catch (err) {
    throw new Error(`could not parse the document: ${(err as Error).message.split('\n')[0]}`);
  }
  const doc = obj(raw);
  const openapi = typeof doc.openapi === 'string' ? doc.openapi : null;
  const swagger = typeof doc.swagger === 'string' || typeof doc.swagger === 'number' ? String(doc.swagger) : null;
  if (!openapi?.startsWith('3') && !swagger?.startsWith('2')) throw new Error('not an OpenAPI 3 or Swagger 2 document (missing "openapi: 3.x" or "swagger: 2.0")');
  const format = openapi ? 'openapi-3' : 'swagger-2';
  const basePath = format === 'openapi-3' ? serverBasePath(doc) : String(doc.basePath ?? '').replace(/\/+$/, '');
  const info = obj(doc.info);
  const globalSecurity = requiresAuth(doc.security);
  const operations: SpecOperation[] = [];
  for (const [path, item] of Object.entries(obj(doc.paths))) {
    if (!path.startsWith('/')) continue;
    for (const method of METHODS) {
      const op = obj(obj(item)[method]);
      if (!Object.keys(op).length && !(method in obj(item))) continue;
      const secured = requiresAuth(op.security) ?? globalSecurity ?? false;
      operations.push({
        method: method.toUpperCase(),
        path,
        ...(typeof op.operationId === 'string' ? { operationId: op.operationId.slice(0, 200) } : {}),
        ...(typeof op.summary === 'string' ? { summary: op.summary.slice(0, 300) } : {}),
        deprecated: op.deprecated === true,
        secured,
      });
      if (operations.length >= MAX_OPERATIONS) break;
    }
  }
  if (!operations.length) throw new Error('the document has no operations under "paths"');
  return {
    title: typeof info.title === 'string' ? info.title.slice(0, 200) : '',
    version: typeof info.version === 'string' || typeof info.version === 'number' ? String(info.version).slice(0, 50) : '',
    format,
    basePath,
    operations,
  };
}

/**
 * Canonical form used to compare routes: parameters ({id}, :id, <id>, ?, *) and id-like literal segments
 * become "{}", case and trailing slashes are ignored.
 */
export function canonicalPath(path: string): string {
  const p = path.split(/[?#]/)[0]!.replace(/\/{2,}/g, '/');
  const segs = p
    .split('/')
    .filter(Boolean)
    .map((s) => {
      if (/^\{[^}]*\}$/.test(s) || /^:[\w-]+\??$/.test(s) || /^<[^>]*>$/.test(s) || s === '?' || s === '*' || s === '(.*)' || s === '**') return '{}';
      return isIdSegment(s) ? '{}' : s.toLowerCase();
    });
  return `/${segs.join('/')}`;
}

export interface OperationIndex {
  byKey: Map<string, SpecOperation>;
  basePath: string;
}

export function indexOperations(spec: { basePath: string; operations: SpecOperation[] }): OperationIndex {
  const byKey = new Map<string, SpecOperation>();
  const base = canonicalPath(spec.basePath || '/');
  for (const op of spec.operations) {
    byKey.set(`${op.method} ${canonicalPath(op.path)}`, op);
    if (base !== '/') byKey.set(`${op.method} ${canonicalPath(`${spec.basePath}${op.path}`)}`, op);
  }
  return { byKey, basePath: spec.basePath };
}

/** The documented operation for a traced route (with or without the spec's base path), if any. */
export function matchOperation(index: OperationIndex, method: string, route: string): SpecOperation | null {
  return index.byKey.get(`${method.toUpperCase()} ${canonicalPath(route)}`) ?? null;
}
