import crypto from 'node:crypto';
import type { ProviderField } from '../../shared/types';
import type { OutMessage } from '../messages';
import type { SendDeps } from '../providers';
import { execute, SECRET_HEADER } from './http';
import { applyTemplates, templateError } from './templates';
import type { BuildEnv, ChannelDef, Config, NotifyProvider, RequestSpec } from './types';
import { checkHttpUrl, s, SECRET_URL_FIELDS } from './util';

export const MASK = '••••••••';

const apiUrlField = (def: ChannelDef): ProviderField => ({
  key: 'apiUrl',
  label: 'API base URL',
  type: 'url',
  required: false,
  placeholder: def.docsUrl ? undefined : 'https://…',
  help: 'Override for self-hosted, regional or proxy endpoints. Leave empty to use the vendor API.',
});

export function templateFields(mode: true | 'required'): ProviderField[] {
  return [
    {
      key: 'titleTemplate',
      label: 'Title template',
      type: 'text',
      required: false,
      placeholder: '{{emoji}} {{title}}',
      help: 'Overrides the message title. Leave empty for the default.',
    },
    {
      key: 'bodyTemplate',
      label: 'Body template',
      type: 'textarea',
      required: mode === 'required',
      placeholder: '{{text}}\n{{#each fieldList}}{{name}}: {{value}}\n{{/each}}{{url}}',
      help: 'Overrides the message body (fields are then only shown if the template includes them).',
    },
  ];
}

/** The fields a channel shows: its own, then the API URL override, then the template fields. */
export function fieldsOf(def: ChannelDef): ProviderField[] {
  const fields = [...def.fields];
  if (!def.noApiUrl && !fields.some((f) => f.key === 'apiUrl')) fields.push(apiUrlField(def));
  if (def.templates && !fields.some((f) => f.key === 'bodyTemplate')) fields.push(...templateFields(def.templates));
  return fields;
}

/** Validation beyond required fields: secret URLs, template syntax and the channel's own rules. */
export function validateDef(def: ChannelDef, fields: ProviderField[], config: Config): string | null {
  for (const field of fields) {
    if (SECRET_URL_FIELDS.has(field)) {
      const err = checkHttpUrl(config[field.key], field.label);
      if (err) return err;
    }
    if (field.type === 'select' && field.options?.length && s(config[field.key]) && !field.options.includes(s(config[field.key]))) {
      return `${field.label} must be one of ${field.options.join(', ')}`;
    }
    if (field.type === 'number' && s(config[field.key]).trim() && !Number.isFinite(Number(config[field.key]))) return `${field.label} must be a number`;
  }
  for (const key of ['titleTemplate', 'bodyTemplate']) {
    const tpl = s(config[key]);
    if (!tpl.trim()) continue;
    const err = templateError(tpl);
    if (err) return `${key === 'titleTemplate' ? 'Title' : 'Body'} template: ${err}`;
  }
  return def.validate?.(config) ?? null;
}

/** Values of the channel's secret fields, for redaction. */
export function secretsOf(fields: ProviderField[], config: Config): string[] {
  return fields.filter((f) => f.type === 'password').map((f) => s(config[f.key]).trim()).filter((v) => v.length >= 4);
}

export function newEnv(deps: Pick<SendDeps, 'baseUrl' | 'settings'>, now = new Date()): BuildEnv {
  return { baseUrl: deps.baseUrl, settings: deps.settings, now, nonce: crypto.randomBytes(16).toString('hex') };
}

/** Runs a channel's requests in order, stopping at the first failure. */
export async function runSpecs(def: ChannelDef, fields: ProviderField[], config: Config, specs: RequestSpec | RequestSpec[], extraSecrets: string[] = []) {
  const secrets = [...secretsOf(fields, config), ...extraSecrets];
  for (const spec of Array.isArray(specs) ? specs : [specs]) await execute(spec, { secrets, check: def.check });
}

/** Turns a channel definition into a provider for the `providers` registry. */
export function defineChannel(def: ChannelDef): NotifyProvider & { def: ChannelDef } {
  const fields = fieldsOf(def);
  return {
    def,
    info: {
      type: def.type,
      label: def.label,
      category: def.category,
      description: def.description,
      contactMethod: def.contactMethod ?? false,
      fields,
    },
    validate: (config) => validateDef(def, fields, config),
    async send(config, msg, deps) {
      const env = newEnv(deps);
      const m = applyTemplates(config, msg, env);
      if (def.send) return def.send(config, m, deps, env);
      await runSpecs(def, fields, config, def.build(config, m, env));
    },
  };
}

// ------------------------------------------------------------------ preview masking

function maskUrlSecret(value: string): string {
  try {
    const u = new URL(value);
    return `${u.protocol}//${u.host}/${MASK}`;
  } catch {
    return MASK;
  }
}

/** Replaces secrets (and their URL-encoded and base64 forms) everywhere in a request. */
export function maskSpecs(fields: ProviderField[], config: Config, specs: RequestSpec[]): RequestSpec[] {
  const pairs: Array<[string, string]> = [];
  for (const field of fields) {
    if (field.type !== 'password') continue;
    const v = s(config[field.key]).trim();
    if (v.length < 3 || v === MASK) continue;
    const masked = /^https?:\/\//i.test(v) ? maskUrlSecret(v) : MASK;
    pairs.push([v, masked], [encodeURIComponent(v), masked], [Buffer.from(v).toString('base64').replace(/=+$/, ''), MASK]);
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  const scrub = (text: string) => pairs.reduce((out, [from, to]) => (from.length >= 3 ? out.split(from).join(to) : out), text);
  return specs.map((spec) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(spec.headers)) {
      if (/^authorization$/i.test(name)) {
        const scheme = /^(\S+)\s+\S/.exec(value)?.[1];
        headers[name] = scheme && !value.includes('<') ? `${scheme} ${MASK}` : scrub(value);
      } else if (SECRET_HEADER.test(name) && !value.startsWith('<')) headers[name] = MASK;
      else headers[name] = scrub(value);
    }
    return { ...spec, url: scrub(spec.url), headers, ...(spec.body !== undefined ? { body: scrub(spec.body) } : {}) };
  });
}

/** Builds the requests for a preview; secrets masked, runtime tokens shown as placeholders. */
export function previewSpecs(def: ChannelDef, config: Config, msg: OutMessage, env: BuildEnv): RequestSpec[] {
  const fields = fieldsOf(def);
  const out = def.build(config, msg, { ...env, preview: true });
  return maskSpecs(fields, config, Array.isArray(out) ? out : [out]);
}
