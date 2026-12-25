import { escapeXml, type OutMessage } from '../messages';
import { flatPayload } from './automation';
import { sampleMessage } from './samples';
import { renderTemplate, templateError, templateVars, type EscapeMode } from './templates';
import type { BuildEnv, ChannelDef, Config, RequestSpec } from './types';
import { checkHttpUrl, formEncode, hmacHex, opt, plain, req, s, sel } from './util';

// A fully custom HTTP request: templated URL, headers and body in the format the receiver expects,
// with an optional secret header and an HMAC signature. The plain JSON webhook stays built in.

const FORMATS = ['json', 'form', 'text', 'xml'] as const;
type Format = (typeof FORMATS)[number];
const CONTENT_TYPE: Record<Format, string> = {
  json: 'application/json',
  form: 'application/x-www-form-urlencoded',
  text: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
};
const ESCAPE: Record<Format, EscapeMode> = { json: 'json', form: 'url', text: 'none', xml: 'xml' };
const METHODS = ['POST', 'PUT', 'PATCH', 'GET', 'DELETE'];
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const SIGNATURE_PLACEHOLDER = 'sha256=<HMAC-SHA256 of "<timestamp>.<body>">';

/** The body template a new custom HTTP channel starts with. */
export const DEFAULT_HTTP_TEMPLATE = `{
  "title": "{{title}}",
  "state": "{{state}}",
  "severity": "{{severity}}",
  "text": "{{text}}",
  "url": "{{url}}",
  "alertId": {{#if alertId}}{{alertId}}{{else}}null{{/if}},
  "fields": {{json fields}}
}`;

const formatOf = (c: Config): Format => (FORMATS as readonly string[]).includes(s(c.contentType)) ? (s(c.contentType) as Format) : 'json';
const methodOf = (c: Config): string => (METHODS.includes(s(c.method).toUpperCase()) ? s(c.method).toUpperCase() : 'POST');

function headerLines(v: unknown): Array<[string, string]> {
  return s(v)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf(':');
      return [i > 0 ? line.slice(0, i).trim() : line, i > 0 ? line.slice(i + 1).trim() : ''] as [string, string];
    });
}

/** The body sent when no template is set: the flat automation payload in the chosen format. */
export function defaultHttpBody(format: Format, msg: OutMessage, env: BuildEnv): string {
  const flat = flatPayload(msg, env);
  if (format === 'json') return JSON.stringify(flat);
  if (format === 'text') return `${msg.title}\n\n${plain(msg)}`;
  const scalars = Object.entries(flat).filter(([, v]) => v !== null && typeof v !== 'object') as Array<[string, string | number | boolean]>;
  if (format === 'form') return formEncode(Object.fromEntries(scalars.map(([k, v]) => [k, String(v)])));
  const fields = msg.fields.map((f) => `<field name="${escapeXml(f.name)}">${escapeXml(f.value)}</field>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><alert>${scalars.map(([k, v]) => `<${k}>${escapeXml(String(v))}</${k}>`).join('')}<fields>${fields}</fields></alert>`;
}

/** Signs `<timestamp>.<body>` like the built-in webhook signs its body, plus a replay-safe timestamp. */
export function httpSignature(secret: string, timestamp: string, body: string): string {
  return `sha256=${hmacHex(secret, `${timestamp}.${body}`)}`;
}

export const httpChannel: ChannelDef = {
  type: 'http',
  label: 'Custom HTTP request',
  category: 'other',
  description: 'Any HTTP API: templated URL, headers and JSON, form, text or XML body, with optional HMAC signing',
  preview: 'webhook',
  noApiUrl: true,
  popular: true,
  keywords: ['webhook', 'rest', 'api', 'custom', 'hmac', 'xml'],
  defaults: { method: 'POST', contentType: 'json', payload: DEFAULT_HTTP_TEMPLATE },
  fields: [
    req('url', 'URL', 'text', {
      placeholder: 'https://api.example.com/alerts/{{alertId}}',
      help: 'Template variables are URL-encoded; use {{{baseUrl}}} to insert a value as-is.',
    }),
    sel('method', 'Method', METHODS, { help: 'GET and DELETE send no body.' }),
    sel('contentType', 'Body format', [...FORMATS], { help: 'Sets Content-Type and how template values are escaped.' }),
    req('payload', 'Body template', 'textarea', {
      placeholder: '{"summary": "{{title}}", "severity": "{{upper severity}}", "resolved": {{resolved}}}',
      help: '{{ }} values are escaped for the body format ({{json fields}} inserts JSON); {{{ }}} inserts raw. Ignored for GET and DELETE.',
    }),
    opt('headers', 'Headers', 'textarea', { placeholder: 'X-Team: sre\nX-Alert: {{alertId}}', help: 'One “Name: value” per line; values may use templates. Not secret.' }),
    opt('authHeaderName', 'Secret header name', 'text', { placeholder: 'Authorization' }),
    opt('authHeaderValue', 'Secret header value', 'password', { placeholder: 'Bearer …', help: 'Masked in previews and logs.' }),
    opt('signingSecret', 'Signing secret', 'password', {
      help: 'Adds X-Opsvorn-Timestamp and X-Opsvorn-Signature: sha256=HMAC-SHA256(secret, "<timestamp>.<body>").',
    }),
  ],
  validate(config) {
    const sample = { baseUrl: 'https://opsvorn.example.com', now: new Date() };
    for (const [key, label] of [
      ['url', 'URL'],
      ['payload', 'Body template'],
      ['headers', 'Headers'],
    ] as const) {
      const err = templateError(s(config[key]));
      if (err) return `${label}: ${err}`;
    }
    const url = renderTemplate(s(config.url).trim(), templateVars(sampleMessage('triggered', sample.baseUrl, sample.now), sample), 'url').trim();
    const urlErr = checkHttpUrl(url, 'URL');
    if (urlErr || !url) return urlErr ?? 'URL is required';
    for (const [name] of headerLines(config.headers)) if (!HEADER_NAME.test(name)) return `Header “${name.slice(0, 40)}” is not a valid “Name: value” line`;
    const authName = s(config.authHeaderName).trim();
    if (authName && !HEADER_NAME.test(authName)) return 'Secret header name is not a valid header name';
    return null;
  },
  build(config, msg, env): RequestSpec {
    const vars = templateVars(msg, env);
    const format = formatOf(config);
    const method = methodOf(config);
    const headers: Record<string, string> = { 'user-agent': 'Opsvorn-Notify/1.0' };
    let body: string | undefined;
    if (method !== 'GET' && method !== 'DELETE') {
      const tpl = s(config.payload);
      body = tpl.trim() ? renderTemplate(tpl, vars, ESCAPE[format]) : defaultHttpBody(format, msg, env);
      headers['content-type'] = CONTENT_TYPE[format];
    }
    for (const [name, value] of headerLines(config.headers)) {
      if (HEADER_NAME.test(name)) headers[name.toLowerCase()] = renderTemplate(value, vars).replace(/[\r\n]+/g, ' ').trim();
    }
    const secretValue = s(config.authHeaderValue).trim();
    if (secretValue) headers[(s(config.authHeaderName).trim() || 'authorization').toLowerCase()] = secretValue;
    const secret = s(config.signingSecret);
    if (secret) {
      const timestamp = String(Math.floor(env.now.getTime() / 1000));
      headers['x-opsvorn-timestamp'] = timestamp;
      headers['x-opsvorn-signature'] = env.preview ? SIGNATURE_PLACEHOLDER : httpSignature(secret, timestamp, body ?? '');
    }
    return { method, url: renderTemplate(s(config.url).trim(), vars, 'url').trim(), headers: headers, ...(body !== undefined ? { body } : {}) };
  },
};

export const customChannels: ChannelDef[] = [httpChannel];
