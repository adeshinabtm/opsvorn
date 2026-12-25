import { eq } from 'drizzle-orm';
import formbody from '@fastify/formbody';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { alerts, users } from '../db/schema';
import { ackAlert, escalateAlert, resolveAlert, type Actor } from '../engine/alerts';
import { loadSystemSettings } from '../engine/context';
import { twilioSignature, verifyToken } from '../lib/crypto';
import { errorMessage } from '../lib/util';
import type { ActionToken } from '../notify/build';
import { confirmationPage as page, escapeHtml, escapeXml } from '../notify/messages';
import { handleSmsReply, voiceAlertResponse, voiceCanaryResponse } from '../paging/interactive';
import type { Routes } from './helpers';

type VoiceToken = { a: 'voice'; ids: number[]; u: string | null; exp: number } | { a: 'canary'; r: string; exp: number };

const VERB = { ack: 'Acknowledge', resolve: 'Resolve', escalate: 'Escalate' } as const;
const DONE = { ack: 'acknowledged', resolve: 'resolved', escalate: 'escalated' } as const;

const twiml = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;

export const actionRoutes: Routes = async (app, { ctx }) => {
  await app.register(formbody);

  const loadActionToken = (token: string) => {
    const payload = verifyToken<ActionToken>(token, ctx.secret);
    if (!payload || !(payload.a in VERB) || !Number.isInteger(payload.id)) return null;
    return payload;
  };

  const actorFor = async (userId: string | null, via: string): Promise<Actor> => {
    if (userId) {
      const [u] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, userId));
      if (u) return { userId: u.id, via };
    }
    return { userId: null, via, name: 'notification recipient', decided: true };
  };

  // ------------------------------------------------------------ signed ack/resolve links

  /** GET only renders a confirmation page so link scanners and email prefetchers cannot act on alerts. */
  app.get('/actions/:token', async (req: FastifyRequest, reply: FastifyReply) => {
    const { token } = req.params as { token: string };
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const payload = loadActionToken(token);
    if (!payload) return reply.code(400).send(page('Link expired', '<h1>This link is invalid or has expired</h1><p>Open Opsvorn to manage the alert.</p>'));
    const [alert] = await ctx.db.select().from(alerts).where(eq(alerts.id, payload.id));
    if (!alert) return reply.code(404).send(page('Not found', '<h1>Alert not found</h1><p>It may have been deleted.</p>'));
    const open = `<a class="btn" href="${escapeHtml(`${ctx.config.baseUrl}/alerts/${alert.id}`)}">Open in Opsvorn</a>`;
    const header = `<h1>Alert #${alert.id}<span class="badge">${escapeHtml(alert.status)}</span></h1><p>${escapeHtml(alert.summary)}</p>`;
    if (alert.status === 'resolved' || (payload.a === 'ack' && alert.status === 'acknowledged')) {
      return page(`Alert #${alert.id}`, `${header}<p class="muted">Nothing to do: the alert is already ${escapeHtml(alert.status)}.</p>${open}`);
    }
    return page(
      `${VERB[payload.a]} alert #${alert.id}`,
      `${header}<form method="post"><button type="submit">${VERB[payload.a]} alert</button>${open}</form>`,
    );
  });

  app.post('/actions/:token', async (req: FastifyRequest, reply: FastifyReply) => {
    const { token } = req.params as { token: string };
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store');
    const payload = loadActionToken(token);
    if (!payload) return reply.code(400).send(page('Link expired', '<h1>This link is invalid or has expired</h1>'));
    try {
      const actor = await actorFor(payload.u, 'link');
      const { alert, changed } =
        payload.a === 'escalate'
          ? { alert: await escalateAlert(ctx, payload.id, actor), changed: true }
          : payload.a === 'ack'
            ? await ackAlert(ctx, payload.id, actor)
            : await resolveAlert(ctx, payload.id, actor);
      const done = DONE[payload.a];
      return page(
        `Alert #${alert.id} ${done}`,
        `<h1>${changed ? `Alert #${alert.id} ${done}` : `Alert #${alert.id} is ${escapeHtml(alert.status)}`}</h1><p>${escapeHtml(alert.summary)}</p>` +
          `<a class="btn" href="${escapeHtml(`${ctx.config.baseUrl}/alerts/${alert.id}`)}">Open in Opsvorn</a>`,
      );
    } catch (err) {
      return reply.code(400).send(page('Error', `<h1>Could not update the alert</h1><p>${escapeHtml(errorMessage(err))}</p>`));
    }
  });

  // ------------------------------------------------------------ Twilio webhooks

  /** Validates X-Twilio-Signature against the public URL Twilio called. */
  const verifyTwilio = async (req: FastifyRequest): Promise<boolean> => {
    const { authToken } = (await loadSystemSettings(ctx.db)).twilio;
    const signature = req.headers['x-twilio-signature'];
    if (!authToken || typeof signature !== 'string') return false;
    const params = Object.fromEntries(Object.entries((req.body as Record<string, unknown>) ?? {}).map(([k, v]) => [k, String(v)]));
    const expected = twilioSignature(authToken, `${ctx.config.baseUrl}${req.url}`, params);
    return expected.length === signature.length && Buffer.from(expected).equals(Buffer.from(signature));
  };

  app.post('/twilio/sms', async (req, reply) => {
    reply.type('text/xml');
    if (!(await verifyTwilio(req))) return reply.code(403).send(twiml(''));
    const body = req.body as { From?: string; Body?: string };
    const answer = await handleSmsReply(ctx, String(body.From ?? '').trim(), String(body.Body ?? ''));
    return twiml(`<Message>${escapeXml(answer)}</Message>`);
  });

  app.post('/twilio/voice', async (req, reply) => {
    reply.type('text/xml');
    if (!(await verifyTwilio(req))) return reply.code(403).send(twiml(''));
    const token = String((req.query as { token?: string }).token ?? '');
    const payload = verifyToken<VoiceToken>(token, ctx.secret);
    const digits = String((req.body as { Digits?: string }).Digits ?? '');
    const action = `${ctx.config.baseUrl}${req.url}`;
    if (payload?.a === 'canary' && typeof payload.r === 'string') return twiml(await voiceCanaryResponse(ctx, payload.r, digits, action));
    if (!payload || payload.a !== 'voice' || !Array.isArray(payload.ids) || !payload.ids.length) {
      return twiml('<Say>This call has expired. Please use the Opsvorn app. Goodbye.</Say><Hangup/>');
    }
    return twiml(await voiceAlertResponse(ctx, payload.ids, payload.u, digits, action));
  });
};
