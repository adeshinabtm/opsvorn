import { channelsByTag } from './alerts';
import { clamp, cleanTags, type ImportBuilder, type ImportOptions, isObject, list, num, specProblem, str } from './common';
import { apiStep, filled, httpMonitor, SECRET_HEADER } from './datadog-synthetics';
import { texts } from './dynatrace-dashboards';
import { obj } from './grafana-query';
import { readScript, type ScriptRequest } from './newrelic-scripts';
import { Untranslatable } from './promparse';

type Json = Record<string, unknown>;

/** New Relic's words for how often a monitor runs, in minutes. */
const EVERY: Record<string, number> = {
  EVERY_MINUTE: 1, EVERY_5_MINUTES: 5, EVERY_10_MINUTES: 10, EVERY_15_MINUTES: 15, EVERY_30_MINUTES: 30,
  EVERY_HOUR: 60, EVERY_6_HOURS: 360, EVERY_12_HOURS: 720, EVERY_DAY: 1440,
};

/** Names of the kinds of monitors in New Relic's APIs, old and new. */
const KINDS: Record<string, string> = {
  SIMPLE: 'ping', PING: 'ping', SIMPLE_MONITOR: 'ping',
  BROWSER: 'page', SIMPLE_BROWSER: 'page',
  SCRIPT_API: 'requests', SCRIPTED_API: 'requests', API_TEST: 'requests',
  SCRIPT_BROWSER: 'journey', SCRIPTED_BROWSER: 'journey',
  STEP_MONITOR: 'steps', STEP: 'steps',
  CERT_CHECK: 'certificate',
  BROKEN_LINKS: 'links',
};

const kindOf = (t: Json) => KINDS[str(t.monitorType ?? t.type).toUpperCase()] ?? '';

/** A synthetic monitor in one of the forms that New Relic's APIs and Terraform exports use. */
export const isNewRelicMonitor = (doc: Json) => !!kindOf(doc) && !!str(doc.name).trim() && !Array.isArray(doc.terms) && !Array.isArray(doc.widgets);

/** Settings are fields in one API and tags in another. */
function settings(t: Json): (names: string[]) => string {
  const all = new Map<string, string>();
  const add = (o: Json) => {
    for (const [k, v] of Object.entries(o)) if (v !== null && typeof v !== 'object' && str(v)) all.set(k.toLowerCase().replace(/[^a-z]/g, ''), str(v));
  };
  for (const tag of list(t.tags)) add({ [str(tag.key)]: Array.isArray(tag.values) ? texts(tag.values)[0] : tag.value });
  add(obj(t.options));
  add(obj(t.advancedOptions));
  add(t);
  return (names) => names.map((n) => all.get(n)).find((v) => v !== undefined) ?? '';
}

const yes = (text: string) => /^(?:true|yes|1|enabled)$/i.test(text);

/** New Relic finds elements by an id, a CSS selector or an XPath in one field. */
function target(text: string): Json {
  const s = text.trim();
  if (/^\(*\.?\/\/?/.test(s)) return { locator: { xpath: s } };
  // A plain word is the id of an element, unless it is the name of one.
  if (/^[A-Za-z][\w-]*$/.test(s) && !/^(?:a|article|aside|body|button|footer|form|h[1-6]|header|html|iframe|img|input|label|li|main|nav|ol|p|section|select|span|table|textarea|ul|video|div)$/.test(s)) return { selector: `[id="${s}"]` };
  return { selector: s };
}

const COMPARE: Record<string, string> = { '%=': 'contains', '*=': 'contains', '==': 'equals', '=': 'equals', '!=': 'not_contains', '!%=': 'not_contains', '^=': 'starts_with' };

/** The steps of a step monitor. */
function recorded(t: Json, todos: Set<string>, secret: (key: string) => string): Json[] {
  const steps: Json[] = [];
  const all = list(t.steps).slice().sort((a, b) => (num(a.ordinal) ?? 0) - (num(b.ordinal) ?? 0));
  for (const s of all) {
    const kind = str(s.type).toUpperCase();
    const v = texts(s.values);
    const first = v[0] ?? '';
    switch (kind) {
      case 'NAVIGATE':
        steps.push({ action: 'goto', value: first });
        if (v[1]) todos.add('The steps opened pages with their own user agent, which was left out');
        break;
      case 'CLICK_ELEMENT':
        steps.push({ action: 'click', ...target(first) });
        break;
      case 'DOUBLE_CLICK_ELEMENT':
        steps.push({ action: 'double_click', ...target(first) });
        break;
      case 'HOVER_ELEMENT':
        steps.push({ action: 'hover', ...target(first) });
        break;
      case 'TEXT_ENTRY':
        steps.push({ action: 'fill', ...target(first), value: v[1] ?? '' });
        break;
      case 'SECURE_TEXT_ENTRY':
        steps.push({ action: 'fill', ...target(first), value: secret(v[1] ?? '') });
        break;
      case 'SELECT_ELEMENT':
        steps.push({ action: 'select', ...target(first), value: v.at(-1) ?? '' });
        break;
      case 'ASSERT_TITLE':
        steps.push({ action: 'assert_title', operator: COMPARE[first] ?? 'contains', value: v[1] ?? first });
        break;
      case 'ASSERT_TEXT':
        steps.push({ action: 'assert_text', ...target(first), operator: COMPARE[v[1] ?? ''] ?? 'contains', value: v[2] ?? v[1] ?? '' });
        break;
      case 'ASSERT_ELEMENT': {
        const there = v[2] !== 'false';
        const visible = v[1] === 'visible';
        steps.push({ action: visible ? (there ? 'assert_visible' : 'assert_hidden') : there ? 'assert_present' : 'assert_hidden', ...target(first) });
        break;
      }
      case 'ASSERT_MODAL':
      case 'DISMISS_MODAL':
        todos.add('The steps closed a dialog of the page: Opsvorn closes dialogs by itself, add a "dialog" step before the click when it has to accept one');
        break;
      default:
        todos.add(`A step of the kind ${kind.toLowerCase().replace(/_/g, ' ') || 'unknown'} was left out`);
    }
  }
  return steps;
}

/** How a request of a script is called in the test. */
function title(r: ScriptRequest, n: number): string {
  const path = /^(?:https?:\/\/)?[^/?#]*([^?#]*)/i.exec(r.url)?.[1] ?? '';
  return `${n + 1}. ${r.method} ${path.length > 1 ? path : r.url}`.slice(0, 200);
}

/** The requests of an API script as the configuration of a test. */
function requests(b: ImportBuilder, name: string, made: ScriptRequest[], known: Set<string>): { type: string; config: Json } {
  const converted = made.map((r, i) => {
    const headers: Json = {};
    for (const [key, value] of Object.entries(r.headers)) headers[key] = SECRET_HEADER.test(key) && !/\{\{/.test(str(value)) ? b.secret(`${name}.${i + 1}.header.${key}`, str(value)) : value;
    const auth = isObject(r.auth) ? { ...r.auth } : undefined;
    for (const key of ['password', 'token']) if (auth?.[key] && !/\{\{/.test(str(auth[key]))) auth[key] = b.secret(`${name}.${i + 1}.${key}`, str(auth[key]));
    return { ...r, headers, auth };
  });
  const [only] = converted;
  const query = Object.entries(only!.query);
  if (converted.length === 1 && !known.size && !only!.extract.length && !only!.form && (!only!.auth || only!.auth.type === 'basic')) {
    const url = query.length ? `${only!.url}${only!.url.includes('?') ? '&' : '?'}${query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(str(v))}`).join('&')}` : only!.url;
    const exact = only!.checks.find((c) => c.source === 'status' && c.operator === 'eq');
    return { type: 'http', config: httpMonitor({ ...only, url, expectedStatus: exact ? str(exact.target) : '200-399', checks: only!.checks.filter((c) => c !== exact) }) };
  }
  return {
    type: 'api',
    config: {
      steps: converted.slice(0, 50).map((r, i) => {
        const checks = r.checks.some((c) => c.source === 'status') ? r.checks : [{ source: 'status', operator: 'lt', target: 400 }, ...r.checks];
        return apiStep(title(r, i), { ...r, checks }, r.extract);
      }),
    },
  };
}

/** A synthetic monitor of New Relic as a test. */
export function addNewRelicMonitor(b: ImportBuilder, t: Json, opts: ImportOptions, file: string): void {
  const display = str(t.name).trim();
  const name = b.name('Monitor', display);
  const todos = new Set<string>();
  const credentials = new Set<string>();
  const secret = (key: string) => {
    credentials.add(key);
    return `{{${key}}}`;
  };
  try {
    const setting = settings(t);
    const address = setting(['monitoredurl', 'uri', 'url']);
    const url = address && !/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? `https://${address}` : address;
    const words = setting(['responsevalidationtext', 'validationstring', 'validationtext']);
    const kind = kindOf(t);
    let type: string;
    let config: Json;
    if (kind === 'ping' || kind === 'links') {
      if (!url) throw new Untranslatable('it has no address');
      const stays = kind === 'ping' && yes(setting(['redirectisfailure', 'treatredirectasfailure']));
      const headers: Json = {};
      for (const h of list(obj(t.advancedOptions).customHeaders ?? t.customHeaders)) headers[str(h.name)] = SECRET_HEADER.test(str(h.name)) ? b.secret(`${name}.header.${str(h.name)}`, str(h.value)) : str(h.value);
      type = 'http';
      config = httpMonitor({ url, headers, method: 'GET', followRedirects: !stays, expectedStatus: stays ? '200-299' : '200-399', checks: words ? [{ source: 'body', operator: 'contains', target: words }] : [] });
      if (kind === 'links') todos.add("Only the page itself is requested: Opsvorn doesn't follow its links, add the important ones as tests of their own");
    } else if (kind === 'page') {
      if (!url) throw new Untranslatable('it has no address');
      type = 'browser';
      config = { steps: [{ action: 'goto', value: url }, ...(words ? [{ action: 'assert_page_contains', value: words }] : [])], screenshot: 'on_failure' };
    } else if (kind === 'certificate') {
      const host = (setting(['domain']) || address).replace(/^[a-z]+:\/\//i, '').replace(/[/?#].*$/, '');
      if (!host) throw new Untranslatable('it has no domain');
      const [plain, port] = host.split(':');
      type = 'tls';
      config = filled({ host: plain, port: num(port) ?? 443, minDaysRemaining: num(setting(['numberdaystofailbeforecertexpires', 'daysuntilexpiration', 'dayuntilexpiration'])) });
    } else if (kind === 'steps') {
      if (!list(t.steps).length) throw new Untranslatable("the export doesn't contain its steps (opsvornctl import newrelic --api reads them as well)");
      type = 'browser';
      config = { steps: recorded(t, todos, secret).slice(0, 100), screenshot: 'on_failure' };
    } else {
      const source = isObject(t.script) ? str(t.script.text) : str(t.script ?? t.scriptText);
      if (!source.trim()) throw new Untranslatable("the export doesn't contain its script (opsvornctl import newrelic --api reads it as well)");
      const read = readScript(decoded(source));
      for (const key of read.secrets) credentials.add(key);
      if (kind === 'journey') {
        if (!read.steps.length) throw new Untranslatable('nothing in its script opens a page in a way that can be read');
        type = 'browser';
        config = { steps: read.steps.slice(0, 100), screenshot: 'on_failure' };
      } else {
        if (!read.requests.length) throw new Untranslatable('nothing in its script makes a request in a way that can be read');
        ({ type, config } = requests(b, name, read.requests, credentials));
      }
      const { checks, actions } = read.left;
      if (checks) todos.add(`${checks === 1 ? 'A check' : `${checks} checks`} of the script couldn't be converted: compare the test with the script`);
      if (actions) todos.add(`${actions === 1 ? 'An action' : `${actions} actions`} of the script couldn't be converted: compare the test with the script`);
    }
    const written = JSON.stringify(config);
    for (const key of credentials) if (written.includes(`{{${key}}}`)) todos.add(`Create the variable ${key}: exports don't contain the values of secure credentials`);
    const minutes = EVERY[str(t.period).toUpperCase()] ?? num(t.period) ?? num(t.frequency) ?? num(setting(['period', 'frequency']));
    const off = /^(?:disabled|muted|paused)$/i.test(str(t.status) || str(obj(t.monitorSummary).status) || setting(['monitorstatus', 'status']));
    const tags = cleanTags([...own(t), 'source:new-relic']);
    const channels = channelsByTag(tags, undefined, opts.channelMap);
    const spec = filled({
      name: display.slice(0, 200),
      type,
      enabled: off ? false : undefined,
      intervalSeconds: clamp(Math.round((minutes ?? 5) * 60) || 300, 60, 86_400),
      tags,
      channels: channels.length ? channels : undefined,
      config,
    });
    const error = specProblem('Monitor', spec);
    if (error) b.skip(`"${display}": the converted test is not valid (${error})`, name, 'Monitor');
    else b.add('Monitor', name, spec, { todos: [...todos], from: `new-relic:synthetic:${str(t.guid ?? t.id) || file}` });
  } catch (err) {
    if (!(err instanceof Untranslatable)) throw err;
    b.skip(`"${display}" wasn't converted because ${err.message}`, name, 'Monitor');
  }
}

/** Tags that people gave a monitor: New Relic writes its settings as tags too. */
function own(t: Json): string[] {
  const settings = /^(?:account|accountId|trustedAccountId|guid|monitor.*|period|privateLocation|publicLocation|locations?|redirectIsFailure|responseValidationText|runtimeType.*|scriptLanguage|useTlsValidation|validationString|verifySsl|bypassHeadRequest|deviceEmulation.*|deviceOrientation|deviceType|enableScreenshot.*|domain|daysUntilExpiration|apdexTarget|browsers?|devices?|createdBy.*|instrumentation\..*)$/i;
  return list(t.tags).flatMap((x) => {
    const key = str(x.key);
    if (!key || settings.test(key)) return [];
    const values = Array.isArray(x.values) ? texts(x.values) : [str(x.value)];
    return values.map((v) => (v ? `${key}:${v}` : key));
  });
}

/** The old API keeps scripts in base64. */
function decoded(source: string): string {
  const s = source.trim();
  if (!/^[A-Za-z0-9+/\s]{40,}={0,2}$/.test(s) || s.replace(/\s/g, '').length % 4) return source;
  const text = Buffer.from(s, 'base64').toString('utf8');
  return text.includes('\uFFFD') ? source : text;
}
