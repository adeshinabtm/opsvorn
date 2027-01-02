const readPosts = [
  /^\/(?:api\/v1\/)?telemetry\/query$/,
  /^\/(?:api\/v1\/)?dashboards\/widget-data$/,
  /^\/(?:api\/v1\/)?logs\/(?:search|histogram|facets|patterns|aggregate)$/,
  /^\/(?:api\/v1\/)?apm\/spans\/(?:search|facets|aggregate)$/,
  /^\/(?:api\/v1\/)?metrics\/query$/,
  /^\/(?:api\/v1\/)?profiles\/(?:flamegraph|diff)$/,
  /^\/(?:api\/v1\/)?monitors\/(?:preview|test)$/,
  /^\/(?:api\/v1\/)?notebooks\/(?:render|resolve)$/,
  /^\/(?:api\/v1\/)?reports\/preview$/,
  /^\/(?:api\/v1\/)?analytics\/(?:insights|funnels(?:\/why|\/persons)?|retention|paths|experiments)$/,
  /^\/(?:api\/v1\/)?search(?:\/(?:query|suggest))?$/,
  /^\/(?:api\/v1\/)?explorer\/(?:query|validate|explain|monitors\/preview)$/,
  /^\/share\/api\/d\/[^/]+\/widgets\/[^/]+\/(?:query|logs|data)$/,
];

const mutators = [
  /^\/(?:api\/v1\/)?integrations\/[^/]+\/events$/,
  /^\/(?:api\/v1\/)?hb(?:\/|$)/,
  /^\/(?:api\/v1\/)?heartbeat(?:\/|$)/,
  /^\/api\/push(?:\/|$)/,
  /^\/(?:api\/v1\/)?actions\/[^/]+$/,
  /^\/(?:api\/v1\/)?public\/status-pages\/[^/]+\/view$/,
];

/** GET and known read POSTs can be canceled; writes (including GETs that mutate) are never canceled. */
export function readRequest(method: string, path: string): boolean {
  const url = path.split('?')[0] ?? '/';
  return !mutators.some((r) => r.test(url)) && (method === 'GET' || method === 'HEAD' || (method === 'POST' && readPosts.some((r) => r.test(url))));
}
