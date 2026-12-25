import type { SystemSettings } from '../../engine/context';
import { renderEmailHtml, type OutMessage } from '../messages';
import { registeredDef, type CatalogEntry } from './catalog';
import { newEnv, previewSpecs } from './define';
import { applyTemplates } from './templates';
import type { Config, PreviewKind, RequestSpec } from './types';
import { color, emoji, links, pushText, smsSegments, smsText, voiceScript, type Link } from './util';

// The live preview: what a channel's recipients will see for a sample message, and the exact
// requests Opsvorn will make (secrets masked). Built by the same code as the real send.

export interface PreviewVisual {
  kind: PreviewKind;
  title: string;
  /** The message text; fields are separate (chat cards show them as a grid). */
  text: string;
  state: string;
  severity: string;
  color: string;
  emoji: string;
  url: string;
  fields: Array<{ name: string; value: string }>;
  links: Link[];
  sms?: { text: string; encoding: 'GSM-7' | 'UCS-2'; chars: number; segments: number };
  voice?: { script: string };
  push?: { title: string; text: string };
  email?: { subject: string; html: string };
}

export interface PreviewResult {
  type: string;
  builtIn: boolean;
  visual: PreviewVisual;
  /** The exact requests (catalog channels); empty when nothing is sent. */
  requests: RequestSpec[];
  /** Built-in providers: the rendered message they send. */
  message?: OutMessage;
  /** A configuration, template or build problem; the visual still renders. */
  error?: string;
  /** Why nothing (or something unusual) is sent for this message. */
  note?: string;
}

const twilioSmsText = (msg: OutMessage) => [msg.shortText, msg.replyHint].filter(Boolean).join('\n').slice(0, 640);

function twilioVoiceScript(msg: OutMessage): string {
  const say = `Opsvorn alert. ${msg.shortText}`;
  return msg.alertId ? `${say} Press 4 to acknowledge. Press 6 to resolve.` : say;
}

/** The "What they'll see" data for a message. */
export function visualFor(entry: Pick<CatalogEntry, 'type' | 'preview'>, msg: OutMessage): PreviewVisual {
  const v: PreviewVisual = {
    kind: entry.preview,
    title: msg.title,
    text: msg.text,
    state: msg.state,
    severity: msg.severity,
    color: color(msg),
    emoji: emoji(msg),
    url: msg.url,
    fields: msg.fields,
    links: links(msg),
  };
  if (entry.preview === 'sms') {
    const text = entry.type === 'twilio_sms' ? twilioSmsText(msg) : smsText(msg);
    v.sms = { text, ...smsSegments(text) };
  } else if (entry.preview === 'voice') {
    v.voice = { script: entry.type === 'twilio_voice' ? twilioVoiceScript(msg) : voiceScript(msg) };
  } else if (entry.preview === 'push') {
    v.push = { title: `${emoji(msg)} ${msg.title}`, text: pushText(msg) };
  } else if (entry.preview === 'email') {
    v.email = { subject: msg.title, html: renderEmailHtml(msg) };
  }
  return v;
}

export interface PreviewDeps {
  baseUrl: string;
  settings?: SystemSettings;
  /** Channel types notifyChannels skips for notices. */
  pagingTypes: Set<string>;
}

/** Builds the preview for a channel config and sample message. Never throws. */
export function buildPreview(entry: CatalogEntry, config: Config, msg: OutMessage, deps: PreviewDeps, now = new Date()): PreviewResult {
  const env = { ...newEnv({ baseUrl: deps.baseUrl, settings: deps.settings as SystemSettings }, now), preview: true };
  const def = entry.builtIn ? undefined : registeredDef(entry.type);
  const out: PreviewResult = { type: entry.type, builtIn: !def, visual: visualFor(entry, msg), requests: [] };
  if (msg.kind === 'notice' && deps.pagingTypes.has(entry.type)) {
    out.note = `${entry.label} channels only receive alerts, so notices are not sent here.`;
    return out;
  }
  if (!def) {
    out.message = msg;
    return out;
  }
  let m = msg;
  try {
    m = applyTemplates(config, msg, env);
    out.visual = visualFor(entry, m);
  } catch (err) {
    out.error = `Template: ${err instanceof Error ? err.message : String(err)}`;
  }
  try {
    out.requests = previewSpecs(def, config, m, env);
    if (!out.requests.length) out.note = 'Nothing is sent for this message.';
  } catch (err) {
    out.error ??= err instanceof Error ? err.message : String(err);
  }
  return out;
}
