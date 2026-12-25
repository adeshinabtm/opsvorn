import crypto from 'node:crypto';
import { signToken, verifyToken } from '../../lib/crypto';
import { escapeXml, type OutMessage } from '../messages';
import type { BuildEnv, ChannelDef, Config } from './types';
import { apiBase, basic, bearer, isResolved, jsonPost, jwtRS256, list, privateKeyError, req, s, trimSlash, voiceScript } from './util';

// Plivo and Telnyx fetch call instructions from a URL. Opsvorn serves them from a public route
// (GET /api/v1/notify/voice/answer) and the script travels in a signed, expiring token, so no
// per-call state is stored and any server instance can answer.
let voiceKey = crypto.randomBytes(32).toString('hex');
const VOICE_TOKEN_TTL_S = 3600;

/** Derives the call-script signing key from the server secret (called when routes register). */
export function setVoiceSecret(secret: string): void {
  voiceKey = crypto.createHmac('sha256', secret).update('opsvorn-notify-voice').digest('hex');
}

export type VoiceFormat = 'plivo' | 'texml';

export function voiceAnswerUrl(env: BuildEnv, script: string, format: VoiceFormat): string {
  const base = `${trimSlash(env.baseUrl)}/api/v1/notify/voice/answer?f=${format}&t=`;
  if (env.preview) return `${base}<signed call script>`;
  return base + signToken({ k: 'voice', s: script, exp: Math.floor(env.now.getTime() / 1000) + VOICE_TOKEN_TTL_S }, voiceKey);
}

/** The XML a provider fetches when the callee answers, or null for a bad or expired token. */
export function voiceAnswerXml(format: string, token: string): string | null {
  const payload = verifyToken<{ k?: string; s?: unknown; exp: number }>(token, voiceKey);
  if (!payload || payload.k !== 'voice' || typeof payload.s !== 'string') return null;
  const say = escapeXml(payload.s);
  if (format === 'plivo') return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Speak loop="2">${say}</Speak></Response>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>${say}</Say><Pause length="1"/><Say>${say}</Say></Response>`;
}

/** Calls are placed for new problems and tests only; acknowledgements, recoveries and notices never ring a phone. */
export const callsFor = (msg: OutMessage): boolean => msg.kind !== 'notice' && msg.state !== 'acknowledged' && !isResolved(msg);

const E164 = /^\+[1-9]\d{6,14}$/;
const numbers = (v: unknown) => list(v).map((p) => p.replace(/[ ()-]/g, ''));
const checkNumbers = (c: Config): string | null => {
  const bad = numbers(c.to).find((n) => !E164.test(n)) ?? (s(c.from).trim() && !E164.test(s(c.from).replace(/[ ()-]/g, '')) ? s(c.from) : undefined);
  return bad ? `"${bad}" is not an E.164 phone number (like +15551234567)` : null;
};
const toField = () => req('to', 'Call', 'text', { placeholder: '+15551234567', help: 'E.164 numbers, comma separated; each is called' });
const fromField = () => req('from', 'Caller ID', 'text', { placeholder: '+15557654321', help: 'A voice-enabled number on your account' });

const vonageVoice: ChannelDef = {
  type: 'vonage_voice',
  label: 'Vonage Voice call',
  category: 'voice',
  description: 'Phone people and read the alert out (text-to-speech) through a Vonage application',
  docsUrl: 'https://developer.vonage.com/en/api/voice#createCall',
  preview: 'voice',
  pagingOnly: true,
  templates: true,
  keywords: ['nexmo', 'phone', 'call'],
  fields: [
    req('applicationId', 'Application ID'),
    req('privateKey', 'Application private key', 'password', { help: 'The PEM key downloaded when the application was created (paste it whole)' }),
    fromField(),
    toField(),
  ],
  validate: (c) => privateKeyError(c.privateKey, 'Private key') ?? checkNumbers(c),
  build(config, msg, env) {
    if (!callsFor(msg)) return [];
    let auth = 'Bearer <JWT signed with the application private key>';
    if (!env.preview) {
      const iat = Math.floor(env.now.getTime() / 1000);
      auth = bearer(jwtRS256({ application_id: s(config.applicationId).trim(), iat, exp: iat + 300, jti: env.nonce }, s(config.privateKey)));
    }
    const text = voiceScript(msg);
    return numbers(config.to).map((to) =>
      jsonPost(
        `${apiBase(config, 'https://api.nexmo.com')}/v1/calls`,
        {
          to: [{ type: 'phone', number: to.replace(/^\+/, '') }],
          from: { type: 'phone', number: s(config.from).trim().replace(/^\+/, '') },
          ncco: [{ action: 'talk', text, language: 'en-US', loop: 2 }],
        },
        { authorization: auth },
      ),
    );
  },
};

const plivoVoice: ChannelDef = {
  type: 'plivo_voice',
  label: 'Plivo Voice call',
  category: 'voice',
  description: 'Phone people and read the alert out through Plivo',
  docsUrl: 'https://www.plivo.com/docs/voice/api/call/make-a-call',
  preview: 'voice',
  pagingOnly: true,
  templates: true,
  keywords: ['phone', 'call'],
  fields: [req('authId', 'Auth ID'), req('authToken', 'Auth token', 'password'), fromField(), toField()],
  validate: checkNumbers,
  build(config, msg, env) {
    if (!callsFor(msg)) return [];
    return jsonPost(
      `${apiBase(config, 'https://api.plivo.com')}/v1/Account/${encodeURIComponent(s(config.authId).trim())}/Call/`,
      { from: s(config.from).trim(), to: numbers(config.to).join('<'), answer_url: voiceAnswerUrl(env, voiceScript(msg), 'plivo'), answer_method: 'GET' },
      { authorization: basic(s(config.authId).trim(), s(config.authToken)) },
    );
  },
};

const telnyxVoice: ChannelDef = {
  type: 'telnyx_voice',
  label: 'Telnyx Voice call',
  category: 'voice',
  description: 'Phone people and read the alert out through a Telnyx TeXML application',
  docsUrl: 'https://developers.telnyx.com/docs/voice/programmable-voice/texml-setup',
  preview: 'voice',
  pagingOnly: true,
  templates: true,
  keywords: ['phone', 'call', 'texml'],
  fields: [req('apiKey', 'API key', 'password'), req('applicationId', 'TeXML application ID'), fromField(), toField()],
  validate: checkNumbers,
  build(config, msg, env) {
    if (!callsFor(msg)) return [];
    const url = voiceAnswerUrl(env, voiceScript(msg), 'texml');
    return numbers(config.to).map((to) =>
      jsonPost(
        `${apiBase(config, 'https://api.telnyx.com')}/v2/texml/calls/${encodeURIComponent(s(config.applicationId).trim())}`,
        { To: to, From: s(config.from).trim(), Url: url, UrlMethod: 'GET' },
        { authorization: bearer(s(config.apiKey)) },
      ),
    );
  },
};

export const voiceChannels: ChannelDef[] = [vonageVoice, plivoVoice, telnyxVoice];
