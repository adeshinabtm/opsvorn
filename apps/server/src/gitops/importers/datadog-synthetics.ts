// Converts Datadog synthetic API tests (GET /api/v1/synthetics/tests) to monitors. Browser tests keep their name and
// address only: their steps are tied to Datadog's recorder.
import { clamp, type ImportBuilder, isObject, list, num, str } from './common';
import { Unsupported } from './datadog-query';

type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (isObject(v) ? v : {});
export const SECRET_HEADER = /authorization|cookie|token|secret|key|password/i;
export const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const OPERATORS: Record<string, string> = {
  is: 'eq', isNot: 'neq', contains: 'contains', doesNotContain: 'not_contains', matches: 'matches', lessThan: 'lt', lessThanOrEqual: 'lte', moreThan: 'gt', moreThanOrEqual: 'gte', exists: 'exists', doesNotExist: 'not_exists',
  equals: 'eq', isUndefined: 'not_exists',
};
const PHASES: Record<string, string> = { dns: 'dns', connect: 'connect', ssl: 'tls', firstByte: 'ttfb', download: 'download', total: 'total' };

/** `{{ NAME }}` is a template in both products. */
const template = (text: unknown) => str(text).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, '{{$1}}');
const scalar = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' ? template(v) : JSON.stringify(v));

interface Step {
  config: Json;
  /** What an HTTP monitor can't do, so the test needs a multi-step one. */
  needsApi: boolean;
}

function request(b: ImportBuilder, name: string, r: Json, assertions: Json[], options: Json, todos: string[]): Step {
  const method = (str(r.method) || 'GET').toUpperCase();
  if (!METHODS.has(method)) throw new Unsupported(`it sends ${method} requests`);
  const headers: Json = {};
  for (const [key, value] of Object.entries(obj(r.headers))) headers[key] = SECRET_HEADER.test(key) && !/\{\{/.test(str(value)) ? b.secret(`${name}.header.${key}`, str(value)) : template(value);
  const basic = obj(r.basicAuth ?? r.basic_auth);
  const kind = str(basic.type) || (basic.username ? 'web' : '');
  const auth: Json | undefined = !kind ? undefined
    : kind === 'web' || kind === 'digest' ? { type: kind === 'web' ? 'basic' : 'digest', username: template(basic.username), password: b.secret(`${name}.password`, str(basic.password)) }
    : kind === 'oauth-client' ? { type: 'oauth2', tokenUrl: template(basic.accessTokenUrl), clientId: template(basic.clientId), clientSecret: b.secret(`${name}.clientSecret`, str(basic.clientSecret)), ...(basic.scope ? { scope: str(basic.scope) } : {}), ...(basic.audience ? { audience: str(basic.audience) } : {}) }
    : undefined;
  if (kind && !auth) todos.push(`The "${kind}" sign-in was left out: add the headers that the request needs`);
  if (r.certificate) todos.push('The client certificate was left out, because exports don\'t contain its key');
  if (r.proxy) todos.push('The proxy of the request was left out');
  if (list(r.files).length) todos.push('Uploaded files were left out');

  let needsApi = Boolean(auth && auth.type !== 'basic') || isObject(r.form);
  let expectedStatus: string | undefined;
  const checks: Json[] = [];
  for (const a of assertions) {
    const type = str(a.type);
    const target = a.target;
    let operator = OPERATORS[str(a.operator)];
    if (type === 'statusCode' && operator === 'eq') {
      expectedStatus = str(target);
      continue;
    }
    if (type === 'body' && /^validates(JSON|Json|X)Path$|^validatesJSONSchema$/.test(str(a.operator))) {
      const t = obj(target);
      if (a.operator === 'validatesJSONSchema') {
        checks.push({ source: 'json_schema', operator: 'eq', target: str(t.jsonSchema) });
        needsApi = true;
      } else if (/XPath/.test(str(a.operator))) todos.push(`An XPath check was left out: ${str(t.xPath)}`);
      else {
        operator = OPERATORS[str(t.operator)];
        const property = str(t.jsonPath);
        if (operator) checks.push({ source: 'json', property: property.startsWith('$') ? property : `$.${property}`, operator, ...(t.targetValue === undefined ? {} : { target: scalar(t.targetValue) }) });
        else todos.push(`A check of ${property} was left out: Opsvorn has no "${str(t.operator)}"`);
      }
      continue;
    }
    const base = { operator, ...(target === undefined || ['exists', 'not_exists'].includes(operator ?? '') ? {} : { target: scalar(target) }) };
    if (!operator) todos.push(`A check was left out: Opsvorn has no "${str(a.operator)}" for ${type}`);
    else if (type === 'statusCode') checks.push({ source: 'status', ...base });
    else if (type === 'responseTime') {
      const phase = PHASES[str(a.timingsScope)] ?? 'total';
      checks.push(phase === 'total' ? { source: 'latency', ...base } : { source: 'timing', property: phase, ...base });
      needsApi ||= phase !== 'total';
    } else if (type === 'header') checks.push({ source: 'header', property: str(a.property), ...base });
    else if (type === 'body') checks.push({ source: 'body', ...base });
    else todos.push(`A check of "${type}" was left out`);
  }
  const body = template(r.body);
  const timeout = num(r.timeout);
  const query = Object.fromEntries(Object.entries(obj(r.query)).map(([k, v]) => [k, template(v)]));
  needsApi ||= Object.keys(query).length > 0 || /\{\{/.test(JSON.stringify([r.url, r.headers, r.body, assertions]));
  if (expectedStatus && !/^\d{3}$/.test(expectedStatus)) {
    todos.push(`The expected status "${expectedStatus}" was left out`);
    expectedStatus = undefined;
  }
  return {
    needsApi,
    config: {
      url: template(r.url),
      method,
      headers,
      query,
      body,
      form: isObject(r.form) ? Object.fromEntries(Object.entries(r.form).map(([k, v]) => [k, template(v)])) : undefined,
      auth,
      expectedStatus,
      checks,
      followRedirects: typeof r.follow_redirects === 'boolean' ? r.follow_redirects : typeof options.follow_redirects === 'boolean' ? options.follow_redirects : true,
      ignoreTls: options.accept_self_signed === true || r.allow_insecure === true ? true : undefined,
      timeoutMs: timeout ? clamp(Math.round(timeout * 1000), 500, 300_000) : undefined,
    },
  };
}

export const filled = (o: Json) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && !(isObject(v) && !Object.keys(v).length) && !(Array.isArray(v) && !v.length)));

export function httpMonitor(c: Json): Json {
  const auth = obj(c.auth);
  return filled({
    url: c.url, method: c.method, headers: c.headers, body: c.body, followRedirects: c.followRedirects, ignoreTls: c.ignoreTls,
    expectedStatus: c.expectedStatus ?? '200-399',
    assertions: c.checks,
    basicAuth: auth.type === 'basic' ? { username: auth.username, password: auth.password } : undefined,
  });
}

export function apiStep(name: string, c: Json, extract: Json[], extra: Json = {}): Json {
  const isJson = /^\s*[[{]/.test(str(c.body));
  return filled({
    name, method: c.method, url: c.url, query: c.query, headers: c.headers,
    ...(c.form ? { bodyType: 'form', form: c.form } : c.body ? { bodyType: isJson ? 'json' : 'raw', body: c.body } : {}),
    auth: c.auth, followRedirects: c.followRedirects, ignoreTls: c.ignoreTls, timeoutMs: c.timeoutMs,
    assertions: [...(c.expectedStatus ? [{ source: 'status', operator: 'eq', target: Number(c.expectedStatus) }] : []), ...(c.checks as Json[])],
    extract,
    ...extra,
  });
}

function extracted(step: Json, todos: string[]): Json[] {
  return list(step.extractedValues).flatMap((e) => {
    const parser = obj(e.parser);
    const name = str(e.name);
    const kind = str(parser.type);
    if (e.type === 'http_status_code') return [{ name, source: 'status' }];
    if (e.type === 'http_header' && (kind === 'raw' || !kind)) return [{ name, source: 'header', path: str(e.field) }];
    if (e.type === 'http_body' && kind === 'json_path') return [{ name, source: 'json', path: str(parser.value), ...(e.secure ? { secure: true } : {}) }];
    if (e.type === 'http_body' && kind === 'regex') return [{ name, source: 'body_regex', path: str(parser.value), ...(e.secure ? { secure: true } : {}) }];
    todos.push(`The variable ${name} of the step "${str(step.name)}" was left out: Opsvorn can't read it with ${kind || str(e.type)}`);
    return [];
  });
}

/** The monitor type and configuration that do what a Datadog synthetic test does. */
export function syntheticConfig(b: ImportBuilder, name: string, t: Json, todos: string[]): { type: string; config: Json; timeoutMs?: number } {
  const config = obj(t.config);
  const options = obj(t.options);
  const r = obj(config.request);
  const assertions = list(config.assertions);
  if (t.type === 'browser') {
    const url = template(r.url);
    if (!url) throw new Unsupported('it has no start address');
    const steps = list(t.steps).map((s) => str(s.name)).filter(Boolean);
    todos.push(`Only opening the page was imported: record the steps again (Synthetic tests → Record)${steps.length ? `. They were: ${steps.join('; ').slice(0, 1000)}` : ''}`);
    return { type: 'browser', config: { steps: [{ action: 'goto', value: url }], screenshot: 'on_failure' } };
  }
  if (t.type !== 'api') throw new Unsupported(`it is a "${str(t.type)}" test`);
  const variables: Json = {};
  for (const v of list(config.configVariables)) {
    const key = str(v.name);
    if (v.type === 'global') todos.push(`Create the variable ${key}: exports don't contain the values of global variables`);
    else if (v.secure) variables[key] = b.secret(`${name}.variable.${key}`, str(v.pattern));
    else {
      if (/\{\{/.test(str(v.pattern))) todos.push(`Check the variable ${key}: Datadog generated its value from ${str(v.pattern)}`);
      variables[key] = str(v.pattern);
    }
  }
  const subtype = str(t.subtype) || 'http';
  const host = template(r.host);
  const port = num(r.port);
  const leftOut = (kept: (a: Json) => boolean) => {
    for (const a of assertions) if (!kept(a)) todos.push(`A check of "${str(a.type)}" was left out`);
  };
  switch (subtype) {
    case 'http': {
      const step = request(b, name, r, assertions, options, todos);
      const timeoutMs = num(step.config.timeoutMs);
      if (!step.needsApi && !Object.keys(variables).length) return { type: 'http', config: httpMonitor(step.config), timeoutMs };
      return { type: 'api', config: filled({ variables, steps: [apiStep('Request', step.config, [])] }) };
    }
    case 'multi': {
      const steps = list(config.steps).map((s, i): Json => {
        const title = (str(s.name) || `Step ${i + 1}`).slice(0, 200);
        const kind = str(s.subtype) || 'http';
        if (kind === 'wait') return { kind: 'wait', name: title, waitMs: clamp(Math.round((num(s.value) ?? 1) * 1000), 0, 180_000) };
        if (kind !== 'http') throw new Unsupported(`its step "${title}" is a ${kind} request`);
        const { config: c } = request(b, `${name}.${i + 1}`, obj(s.request), list(s.assertions), options, todos);
        const retry = obj(s.retry);
        return apiStep(title, c, extracted(s, todos), filled({
          continueOnFailure: s.allowFailure === true ? true : undefined,
          critical: s.allowFailure === true ? s.isCritical === true : undefined,
          retry: num(retry.count) ? { count: clamp(num(retry.count)!, 0, 5), intervalMs: clamp(num(retry.interval) ?? 300, 0, 60_000) } : undefined,
        }));
      });
      if (!steps.length) throw new Unsupported('it has no steps');
      return { type: 'api', config: filled({ variables, steps }) };
    }
    case 'ssl': {
      const days = assertions.find((a) => a.type === 'certificate' && a.operator === 'isInMoreThan');
      leftOut((a) => a === days || a.type === 'property' || a.type === 'tlsVersion' || a.type === 'responseTime');
      if (assertions.some((a) => ['property', 'tlsVersion', 'responseTime'].includes(str(a.type)))) todos.push('Only the validity and expiry of the certificate are checked');
      return { type: 'tls', config: filled({ host, port: port ?? 443, servername: template(r.servername), minDaysRemaining: num(days?.target) }) };
    }
    case 'tcp':
      leftOut((a) => a.type === 'connection');
      return { type: 'tcp', config: { host, port: clamp(port ?? 80, 1, 65_535) } };
    case 'icmp': {
      const loss = assertions.find((a) => a.type === 'packetLossPercentage');
      leftOut((a) => a === loss);
      return { type: 'ping', config: filled({ host, count: num(r.numberOfPackets), maxPacketLossPercent: loss ? clamp((num(loss.target) ?? 0) * ((num(loss.target) ?? 0) <= 1 ? 100 : 1), 0, 100) : undefined }) };
    }
    case 'dns': {
      const record = assertions.find((a) => /^record(Some|Every)$/.test(str(a.type)));
      leftOut((a) => a === record);
      return { type: 'dns', config: filled({ hostname: host, recordType: str(record?.property) || 'A', resolver: str(r.dnsServer), expected: str(record?.target), port: num(r.dnsServerPort) }) };
    }
    default:
      throw new Unsupported(`${subtype} tests can't be converted`);
  }
}

/** How often a test runs and when it alerts. */
export function syntheticTiming(t: Json, type: string): Json {
  const options = obj(t.options);
  const retry = obj(options.retry);
  const every = clamp(Math.round(num(options.tick_every) ?? 300), 1, 86_400);
  const renotify = num(obj(options.monitor_options).renotify_interval);
  return {
    enabled: t.status === 'paused' ? false : undefined,
    intervalSeconds: type === 'browser' ? Math.max(every, 60) : every,
    failureThreshold: clamp(Math.round(num(retry.count) ?? 0) + 1, 1, 100),
    retryIntervalSeconds: num(retry.count) && num(retry.interval) ? clamp(Math.round(num(retry.interval)! / 1000), 1, 86_400) : undefined,
    renotifyMinutes: renotify && renotify > 0 ? clamp(Math.round(renotify), 1, 10_080) : undefined,
  };
}
