// Slack messages through an incoming webhook or a bot token (chat.postMessage).
import { parseBody } from '../httpclient';
import type { ResolvedConnection } from '../connections';
import { send, statusError, trimSlash, type CallOptions } from './net';
import { ActionError, invalid, requireConnection, str, type ActionHandler } from './types';

const RETRYABLE_ERRORS = new Set(['ratelimited', 'service_unavailable', 'request_timeout', 'internal_error', 'fatal_error']);

async function post(conn: ResolvedConnection, payload: { channel?: string; text: string; thread_ts?: string }, opts: CallOptions) {
  if (conn.config.mode === 'bot') {
    const token = conn.secrets.token;
    if (!token) throw invalid('The Slack connection has no bot token');
    const channel = payload.channel || str(conn.config.defaultChannel);
    if (!channel) throw invalid('Choose a channel (the connection has no default channel)');
    const res = await send(
      {
        method: 'POST',
        url: `${trimSlash(str(conn.config.apiUrl) || 'https://slack.com/api')}/chat.postMessage`,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ ...payload, channel }),
      },
      opts,
    );
    if (res.status !== 200) throw statusError('Slack', res);
    const body = parseBody(res) as { ok?: boolean; ts?: string; channel?: string; error?: string };
    if (!body.ok) throw new ActionError(`Slack: ${body.error ?? 'unknown error'}`, RETRYABLE_ERRORS.has(body.error ?? ''), body);
    return { ok: true, ts: body.ts ?? null, channel: body.channel ?? channel };
  }
  const url = conn.secrets.webhookUrl;
  if (!url) throw invalid('The Slack connection has no webhook URL');
  if (!/^https?:\/\//i.test(url)) throw invalid('The Slack webhook URL is not valid');
  const res = await send({ method: 'POST', url, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: payload.text, thread_ts: payload.thread_ts }) }, opts);
  if (res.status !== 200) throw statusError('Slack', res);
  return { ok: true, ts: null, channel: null };
}

const message: ActionHandler = async (inputs, ac) => {
  const conn = requireConnection(ac);
  const text = str(inputs.text);
  if (!text) throw invalid('Message is required');
  const out = await post(conn, { channel: str(inputs.channel) || undefined, text: text.slice(0, 39_000), thread_ts: str(inputs.threadTs) || undefined }, { signal: ac.signal, timeoutMs: ac.timeoutMs });
  ac.log(`Posted to ${out.channel ?? 'the webhook channel'}`);
  return out;
};

export async function testSlack(conn: ResolvedConnection, opts: CallOptions): Promise<string> {
  if (conn.config.mode === 'bot') {
    const res = await send(
      { method: 'POST', url: `${trimSlash(str(conn.config.apiUrl) || 'https://slack.com/api')}/auth.test`, headers: { authorization: `Bearer ${conn.secrets.token ?? ''}`, 'content-type': 'application/json; charset=utf-8' }, body: '{}' },
      opts,
    );
    const body = parseBody(res) as { ok?: boolean; user?: string; team?: string; error?: string };
    if (res.status !== 200 || !body.ok) throw new ActionError(`Slack rejected the token: ${body.error ?? `HTTP ${res.status}`}`, false);
    return `Authenticated as ${body.user ?? 'bot'}${body.team ? ` in ${body.team}` : ''}`;
  }
  await post(conn, { text: ':white_check_mark: Opsvorn workflow connection test' }, opts);
  return 'Posted a test message to the webhook channel';
}

export const SLACK_ACTIONS: Record<string, ActionHandler> = { 'slack.message': message };
