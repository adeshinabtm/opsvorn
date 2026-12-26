import { channelsByTag } from './alerts';
import { clamp, cleanTags, type ImportBuilder, type ImportOptions, list, num, specProblem, str } from './common';
import { apiStep, filled, httpMonitor, METHODS, SECRET_HEADER } from './datadog-synthetics';
import { texts } from './dynatrace-dashboards';
import { obj } from './grafana-query';
import { Untranslatable } from './promparse';

type Json = Record<string, unknown>;

/** Steps of recordings that only wait for the page. */
const WAITS = new Set(['wait', 'waitFor']);

/** `{email}` and `{variable}` are values that an earlier request has read. */
const template = (text: unknown) => str(text).replace(/\{(?!\{)([A-Za-z_][\w-]*)\}(?!\})/g, '{{$1}}');

/** Checks of one request: expected statuses, texts, certificates. */
function rules(raw: unknown, todos: Set<string>): { status?: string; checks: Json[]; days?: number } {
  const checks: Json[] = [];
  let status: string | undefined;
  let days: number | undefined;
  for (const r of list(obj(raw).rules)) {
    const type = str(r.type);
    const value = str(r.value).trim();
    const wanted = r.passIfFound !== false;
    if (type === 'httpStatusesList') {
      const parts = value.split(',').map((p) => p.trim());
      const limit = parts.length === 1 ? /^(>=|>)\s*(\d{3})$/.exec(parts[0]!) : null;
      if (limit && !wanted) status = `100-${Number(limit[2]) - (limit[1] === '>=' ? 1 : 0)}`;
      else if (wanted && parts.every((p) => /^\d{3}(\s*-\s*\d{3})?$/.test(p))) status = parts.map((p) => p.replace(/\s/g, '')).join(',');
      else todos.add(`The check of the status "${wanted ? '' : 'not '}${value}" was left out`);
    } else if (type === 'patternConstraint') checks.push({ source: 'body', operator: wanted ? 'contains' : 'not_contains', target: value });
    else if (type === 'regexConstraint') {
      if (wanted) checks.push({ source: 'body', operator: 'matches', target: value });
      else todos.add(`The check that the answer doesn't match ${value} was left out`);
    } else if (type === 'certificateExpiryDateConstraint') days = num(value);
    else todos.add(`A check of "${type}" was left out`);
  }
  return { status, checks, days };
}

const PIECE = String.raw`(?:\.\w+|\[\d+\]|\['[^'\]]+'\]|\["[^"\]]+"\])*`;
const ANSWER = new RegExp(`^(?:JSON\\.parse\\(\\s*(response\\.getResponseBody\\(\\)|\\w+)\\s*\\)|(response\\.getResponseBody\\(\\)|\\w+))(${PIECE})$`);

/** The values that a script keeps of an answer in JSON for later requests; null when it does more than that. */
function keptValues(script: string): Json[] | null {
  const statements = script
    .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
    .split(/[;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s && !/^api\.info\(/.test(s));
  const known = new Map<string, string>([['response.getResponseBody()', '']]);
  // The path of a value, which is empty for the text of the answer itself.
  const path = (text: string): string | undefined => {
    const [, parsed, plain, rest = ''] = ANSWER.exec(text.trim()) ?? [];
    const from = known.get(parsed ?? plain ?? '');
    if (from === undefined || (parsed ? from !== '' : !from && rest)) return undefined;
    return parsed ? `$${rest}` : `${from}${rest}`;
  };
  const kept: Json[] = [];
  for (const s of statements) {
    const [, name, value] = /^(?:var|let|const)\s+(\w+)\s*=\s*(.+)$/.exec(s) ?? [];
    const [, , key, put] = /^api\.setValue\(\s*(['"])([\w.-]{1,64})\1\s*,\s*(.+)\)$/.exec(s) ?? [];
    const found = path(value ?? put ?? '');
    if (found === undefined || (key && !found)) return null;
    if (name) known.set(name, found);
    else kept.push({ name: key, source: 'json', path: found, ...(/token|secret|passw|key/i.test(key!) ? { secure: true } : {}) });
  }
  return kept;
}

function request(b: ImportBuilder, name: string, r: Json, todos: Set<string>): { config: Json; extract: Json[]; days?: number } {
  const method = (str(r.method) || 'GET').toUpperCase();
  if (!METHODS.has(method)) throw new Untranslatable(`it sends ${method} requests`);
  const c = obj(r.configuration);
  const { status, checks, days } = rules(r.validation, todos);
  const headers: Json = {};
  for (const h of list(c.requestHeaders)) headers[str(h.name)] = SECRET_HEADER.test(str(h.name)) ? b.secret(`${name}.header.${str(h.name)}`, str(h.value)) : template(h.value);
  if (str(c.userAgent)) headers['User-Agent'] = str(c.userAgent);
  const sign = obj(r.authentication);
  const kind = str(sign.type);
  if (kind) todos.add(`The sign-in of the request (${kind.toLowerCase().replace(/_/g, ' ')}) was left out, because Dynatrace keeps its password apart: add it to the test`);
  if (str(c.clientCertificate)) todos.add("The client certificate was left out, because exports don't contain its key");
  const kept = keptValues(str(r.postProcessingScript));
  if (str(r.preProcessingScript).trim() || !kept) todos.add('Scripts before and after requests were left out: read values with the steps\' "extract" instead');
  return {
    days,
    extract: kept ?? [],
    config: { url: template(r.url), method, headers, body: template(r.requestBody), expectedStatus: status ?? '200-399', checks, followRedirects: c.followRedirects !== false, ignoreTls: c.acceptAnyCertificate === true ? true : undefined },
  };
}

/** What an element of the page is found by: a CSS selector where the recording has one. */
function locator(target: unknown): Json | null {
  const locators = list(obj(target).locators);
  const css = locators.map((l) => (str(l.type) === 'css' ? str(l.value).trim() : '')).find(Boolean);
  if (css) return { selector: css };
  // The others are scripts, of which the common one looks for an element by its id.
  const id = locators.map((l) => /getElementById\(\s*['"]([\w:.-]+)['"]/.exec(str(l.value))?.[1]).find(Boolean);
  return id ? { selector: `[id="${id}"]` } : null;
}

function browserSteps(script: Json, todos: Set<string>): Json[] {
  const steps: Json[] = [];
  const add = (step: Json) => steps.push(filled(step));
  let left = 0;
  for (const e of list(script.events)) {
    const type = str(e.type);
    const name = str(e.description).trim().slice(0, 200) || undefined;
    const target = locator(e.target);
    if (type === 'navigate') add({ action: 'goto', value: str(e.url), name });
    else if (type === 'click' && target) add({ action: Number(e.button) === 2 ? 'right_click' : 'click', ...target, name });
    else if (type === 'keystrokes' && target) {
      const text = e.masked === true ? '' : str(e.textValue);
      if (!text) todos.add(`Fill in what the step "${name ?? str(target.selector)}" types: exports don't contain hidden values`);
      add({ action: 'fill', ...target, value: text || 'to be filled in', name });
      if (e.simulateReturnKey === true) add({ action: 'press', ...target, value: 'Enter' });
    } else if (type === 'selectOption' && target) add({ action: 'select', ...target, value: str(list(e.selections)[0]?.value), name });
    else if (!WAITS.has(type)) left++;
    for (const v of list(e.validate)) {
      const text = str(v.match).trim();
      const absent = v.failIfFound === true;
      if (/^(content|text)_match$/.test(str(v.type)) && text && v.isRegex !== true) add({ action: absent ? 'assert_page_not_contains' : 'assert_page_contains', value: text });
      else if (str(v.type) === 'element_match' && locator(v.target)) add({ action: absent ? 'assert_absent' : 'assert_visible', ...locator(v.target) });
      else left++;
    }
  }
  if (left) todos.add(`${left} ${left === 1 ? 'part' : 'parts'} of the recording can't be converted, such as scripts and checks by regular expression: open the test and add them`);
  return steps;
}

/** A synthetic monitor of Dynatrace as a test. */
export function addSyntheticMonitor(b: ImportBuilder, t: Json, opts: ImportOptions): void {
  const display = str(t.name).trim() || `Dynatrace test ${str(t.entityId)}`.trim();
  const name = b.name('Monitor', display);
  const todos = new Set<string>();
  try {
    const script = obj(t.script);
    const requests = list(script.requests);
    const every = clamp(Math.round((num(t.frequencyMin) ?? 0) * 60) || 300, 60, 86_400);
    let type: string;
    let config: Json;
    if (str(t.type).toUpperCase() === 'BROWSER') {
      const steps = browserSteps(script, todos);
      if (!steps.length) throw new Untranslatable('it has no steps');
      const device = obj(obj(script.configuration).device);
      const size = num(device.width) && num(device.height) ? { width: clamp(num(device.width)!, 200, 3840), height: clamp(num(device.height)!, 200, 2160) } : undefined;
      type = 'browser';
      config = filled({ steps: steps.slice(0, 100), viewport: size, screenshot: 'on_failure' });
    } else {
      if (!requests.length) throw new Untranslatable('it has no requests');
      const converted = requests.map((r, i) => ({ title: (str(r.description).trim() || `Request ${i + 1}`).slice(0, 200), ...request(b, `${name}.${i + 1}`, r, todos) }));
      const days = converted.map((c) => c.days).filter((d): d is number => d !== undefined);
      if (days.length) todos.add(`Dynatrace also warned ${Math.max(...days)} days before the certificate expires: add the address under Certificates`);
      const [only, ...others] = converted;
      if (others.length || /\{\{/.test(JSON.stringify(only!.config))) {
        type = 'api';
        config = {
          steps: converted.slice(0, 50).map((c) => {
            const plain = /^\d{3}$/.test(str(c.config.expectedStatus));
            const checks = plain ? c.config.checks : [{ source: 'status', operator: 'matches', target: statusPattern(str(c.config.expectedStatus)) }, ...(c.config.checks as Json[])];
            return apiStep(c.title, { ...c.config, expectedStatus: plain ? c.config.expectedStatus : undefined, checks }, c.extract);
          }),
        };
      } else {
        type = 'http';
        config = httpMonitor(only!.config);
      }
    }
    const outage = obj(obj(t.anomalyDetection).outageHandling);
    const local = obj(outage.globalOutagePolicy ?? outage.localOutagePolicy);
    const tags = cleanTags([...list(t.tags).map((x) => (str(x.value) ? `${str(x.key)}:${str(x.value)}` : str(x.key))), ...texts(t.tags).filter((x) => !x.startsWith('[object')), 'source:dynatrace']);
    const channels = channelsByTag(tags, undefined, opts.channelMap);
    const spec = filled({
      name: display.slice(0, 200),
      type,
      enabled: t.enabled === false ? false : undefined,
      intervalSeconds: every,
      failureThreshold: clamp(Math.round(num(local.consecutiveRuns) ?? 1), 1, 100),
      tags,
      channels: channels.length ? channels : undefined,
      config,
    });
    const error = specProblem('Monitor', spec);
    if (error) b.skip(`"${display}": the converted test is not valid (${error})`, name, 'Monitor');
    else b.add('Monitor', name, spec, { todos: [...todos], from: `dynatrace:synthetic:${str(t.entityId) || display}` });
  } catch (err) {
    if (!(err instanceof Untranslatable)) throw err;
    b.skip(`"${display}" wasn't converted because ${err.message}`, name, 'Monitor');
  }
}

/** `200-399` and `200,201` as a pattern for the status. */
function statusPattern(expected: string): string {
  const parts = expected.split(',').flatMap((p) => {
    const [from, to = from] = p.split('-').map(Number);
    const out: string[] = [];
    for (let n = from!; n <= to!; ) {
      const step = n % 100 === 0 && n + 99 <= to! ? 100 : n % 10 === 0 && n + 9 <= to! ? 10 : 1;
      out.push(step === 100 ? `${n / 100}..` : step === 10 ? `${n / 10}.` : String(n));
      n += step;
    }
    return out;
  });
  return `^(${parts.join('|')})$`;
}
