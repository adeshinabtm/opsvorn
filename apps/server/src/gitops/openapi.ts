import type { FastifyInstance, RouteOptions } from 'fastify';
import { z } from 'zod';
import { requireRole, SESSION_COOKIE } from '../auth/index';
import type { Ctx } from '../engine/context';
import { ROLE_RANK, type Role } from '../shared/types';
import { VERSION } from '../version';
import { bundleSchema, zodToJson, type JsonSchema } from './schema';
import { isPlainObject } from './util';

/** What a route handler accepts and returns, for the API reference. */
export interface RouteDoc {
  summary?: string;
  description?: string;
  body?: z.ZodType | JsonSchema;
  query?: z.ZodType | JsonSchema;
  response?: z.ZodType | JsonSchema;
  /** Content type of the request body (default application/json). */
  bodyType?: string;
  /** Content type of the response (default application/json). */
  responseType?: string;
}

interface CollectedRoute {
  method: string;
  url: string;
  guards: unknown[];
  schema?: Record<string, unknown>;
}

const inventories = new WeakMap<object, CollectedRoute[]>();
const docs = new Map<string, RouteDoc>();
const documents = new WeakMap<object, Record<string, unknown>>();

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v ? [v] : []);

/**
 * Fastify `onRoute` hook (registered once on the root instance) that records every route for the OpenAPI
 * document. It must be a `function`: Fastify binds `this` to the instance the route is added to.
 */
export function collectRoute(this: FastifyInstance, route: RouteOptions) {
  const key = this.server;
  let list = inventories.get(key);
  if (!list) inventories.set(key, (list = []));
  for (const method of asList(route.method) as string[]) {
    if (method === 'HEAD' || route.url.includes('*')) continue;
    list.push({
      method,
      url: route.url,
      guards: [...asList(route.onRequest), ...asList(route.preValidation), ...asList(route.preHandler)],
      schema: isPlainObject(route.schema) ? (route.schema as Record<string, unknown>) : undefined,
    });
  }
}

/** Documents a route's body, query and response for the API reference (`METHOD /full/url`). */
export function describeRoute(method: string, url: string, doc: RouteDoc) {
  docs.set(`${method.toUpperCase()} ${url}`, doc);
}

export function routeInventory(app: FastifyInstance): CollectedRoute[] {
  return inventories.get(app.server) ?? [];
}

const ROLES = (Object.keys(ROLE_RANK) as Role[]).sort((a, b) => ROLE_RANK[a] - ROLE_RANK[b]);
let guardSource: string | null = null;

/** The minimum role a `requireRole` guard accepts, found by calling it with a stand-in caller of each role. */
async function guardRole(guards: unknown[]): Promise<Role | null> {
  guardSource ??= requireRole(null as never).toString();
  for (const g of guards) {
    if (typeof g !== 'function' || g.toString() !== guardSource) continue;
    for (const role of ROLES) {
      const req = { user: { id: 'openapi', email: '', name: '', role, timezone: 'UTC', via: 'api_key' }, headers: {}, method: 'GET' };
      try {
        await (g as (req: unknown, reply: unknown) => Promise<void>)(req, {});
        return role;
      } catch {
        // Not enough: try the next role.
      }
    }
    return 'owner';
  }
  return null;
}

const isZod = (v: unknown): v is z.ZodType => !!v && typeof v === 'object' && '_zod' in (v as object);

function toSchema(v: unknown, defs: Record<string, JsonSchema>, prefix: string): JsonSchema | undefined {
  if (!v) return undefined;
  if (isZod(v)) return zodToJson(v, prefix, defs);
  return isPlainObject(v) ? (v as JsonSchema) : undefined;
}

/** `/api/v1/monitors/:id/runs` → `/api/v1/monitors/{id}/runs` plus the parameter names. */
function openApiPath(url: string): { path: string; params: string[] } {
  const params: string[] = [];
  const path = url
    .split('/')
    .map((seg) =>
      seg.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, (_m, name: string) => {
        params.push(name);
        return `{${name}}`;
      }),
    )
    .join('/');
  return { path: path.length > 1 ? path.replace(/\/+$/, '') : path, params };
}

function tagOf(url: string): string {
  const parts = url.split('/').filter(Boolean);
  if (parts[0] === 'api' && parts[1] === 'v1') return parts[2] && !parts[2].startsWith(':') ? parts[2] : 'api';
  return parts[0] && !parts[0].startsWith(':') ? parts[0] : 'root';
}

function operationId(method: string, path: string, taken: Set<string>): string {
  const words = path
    .replace(/^\/api\/v1/, '')
    .split(/[/{}_.-]+/)
    .filter(Boolean)
    .map((w, i) => (i === 0 ? w : w[0]!.toUpperCase() + w.slice(1)));
  const base = `${method.toLowerCase()}${words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join('')}` || method.toLowerCase();
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}${i}`;
  taken.add(id);
  return id;
}

/** Points `#/$defs/X` references at `#/components/schemas/X`. */
function componentRefs(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(componentRefs);
  if (!isPlainObject(v)) return v;
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [k, k === '$ref' && typeof x === 'string' && x.startsWith('#/$defs/') ? `#/components/schemas/${x.slice(8)}` : componentRefs(x)]),
  );
}

const ERROR_SCHEMA = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] };

function queryParameters(schema: JsonSchema | undefined): Array<Record<string, unknown>> {
  if (!schema || schema.type !== 'object' || !isPlainObject(schema.properties)) return [];
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(schema.properties as Record<string, JsonSchema>).map(([name, s]) => ({
    name,
    in: 'query',
    required: required.has(name),
    schema: s,
    ...(typeof s.description === 'string' ? { description: s.description } : {}),
  }));
}

/** The OpenAPI 3.1 document for every route of this server plus the config-as-code document schemas. */
export async function buildOpenApi(ctx: Ctx, app: FastifyInstance): Promise<Record<string, unknown>> {
  const cached = documents.get(app.server);
  if (cached) return cached;
  const defs: Record<string, JsonSchema> = {};
  const bundle = bundleSchema();
  for (const [name, def] of Object.entries(bundle.$defs as Record<string, JsonSchema>)) defs[name] = def;
  const { $defs: _d, $schema: _s, $id: _i, ...resource } = bundle;
  defs.Resource = resource;
  defs.Error = ERROR_SCHEMA;

  const paths: Record<string, Record<string, unknown>> = {};
  const taken = new Set<string>();
  const tags = new Set<string>();
  const routes = [...routeInventory(app)].sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
  for (const r of routes) {
    const { path, params } = openApiPath(r.url);
    const method = r.method.toLowerCase();
    if (!['get', 'post', 'put', 'patch', 'delete', 'options'].includes(method)) continue;
    const doc = docs.get(`${r.method} ${r.url}`) ?? {};
    const prefix = `Route.${operationId(r.method, path, new Set())}.`;
    const role = await guardRole(r.guards);
    const tag = tagOf(r.url);
    tags.add(tag);
    const body = toSchema(doc.body ?? r.schema?.body, defs, `${prefix}body.`);
    const query = toSchema(doc.query ?? r.schema?.querystring, defs, `${prefix}query.`);
    const response = toSchema(doc.response, defs, `${prefix}response.`);
    const op: Record<string, unknown> = {
      operationId: operationId(r.method, path, taken),
      tags: [tag],
      summary: doc.summary ?? `${r.method} ${path}`,
      ...(doc.description ? { description: doc.description } : {}),
      parameters: [
        ...params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
        ...queryParameters(query).filter((p) => !params.includes(String(p.name))),
      ],
      ...(body && method !== 'get' && method !== 'delete'
        ? { requestBody: { required: true, content: { [doc.bodyType ?? 'application/json']: { schema: body } } } }
        : {}),
      responses: {
        '200': { description: 'Success', content: { [doc.responseType ?? 'application/json']: { schema: response ?? {} } } },
        '400': { description: 'Invalid request', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        ...(role
          ? {
              '401': { description: 'Not signed in', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
              '403': { description: `Requires the ${role} role`, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            }
          : {}),
      },
      security: role ? [{ apiKey: [] }, { session: [] }] : [],
      'x-opsvorn-role': role ?? 'public',
    };
    (paths[path] ??= {})[method] = op;
  }

  const out = componentRefs({
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    info: {
      title: 'Opsvorn API',
      version: VERSION,
      description:
        'Every route of this Opsvorn server. Authenticate with an API key (`Authorization: Bearer vgl_…`, created under Profile → API keys) or the session cookie. ' +
        '`x-opsvorn-role` is the minimum role a route requires. Config-as-code documents (`components.schemas.Resource`) can be planned and applied with `/api/v1/gitops/plan` and `/api/v1/gitops/apply`.',
    },
    servers: [{ url: ctx.config.baseUrl }],
    tags: [...tags].sort().map((name) => ({ name })),
    paths,
    components: {
      schemas: defs,
      securitySchemes: {
        apiKey: { type: 'http', scheme: 'bearer', bearerFormat: 'vgl_ API key' },
        session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE },
      },
    },
  }) as Record<string, unknown>;
  documents.set(app.server, out);
  return out;
}
