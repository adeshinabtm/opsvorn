// The subscriber outbox: claims pending deliveries and sends them by email, SMS, webhook or Slack, with
// retries, an hourly cap per subscriber, and automatic disabling of targets that keep failing.
import { createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { and, asc, count, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import { statusPageDeliveries, statusPageEvents, statusPages, statusPageSubscribers } from '../db/schema';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { escapeHtml } from '../notify/messages';
import { statusTranslator, type PublicIncidentView, type PublicMaintenanceView, type SubscriberType } from '../shared/statuspages';
import { compatIncident, compatMaintenance, compatStatus } from './compat';
import { pageLocale, pagePath, pageSubscriptions, pageUrl, type PageRow } from './pages';
import { Audience, publicCore, publicIncident, type PublicCore } from './public';
import { STATE_COLOR, impactState } from './state';
import { privateTargetError, publicLookup } from './subscribers';

type DeliveryRow = typeof statusPageDeliveries.$inferSelect;
type SubscriberRow = typeof statusPageSubscribers.$inferSelect;
type EventRow = typeof statusPageEvents.$inferSelect;

const BACKOFF_MS = [30_000, 120_000, 600_000];
const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
const DISABLE_AFTER = 10;
const STUCK_MS = 5 * 60_000;
const BATCH = 50;
const CONCURRENCY = 8;
const HTTP_TIMEOUT_MS = 10_000;
const SMS_MAX = 320;

let twilioBase = 'https://api.twilio.com';

/** Tests send SMS to a local fake; null restores Twilio. */
export function setTwilioBase(url: string | null): void {
  twilioBase = url ?? 'https://api.twilio.com';
}

/** Not retried and not held against the subscriber (delivery is not configured, the cap was reached...). */
class Skip extends Error {}
/** The target no longer exists (HTTP 410, Twilio opt-out): the subscriber is unsubscribed. */
class Gone extends Error {}
/** Retrying will not help. */
class Fatal extends Error {}
class SendError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------ waking the worker

interface Waker {
  timer: NodeJS.Timeout | null;
  stopped: boolean;
}
const wakers = new WeakMap<Ctx, Waker>();

/** Runs the outbox soon (debounced) instead of waiting for the next loop tick. */
export function wakeDeliveries(ctx: Ctx): void {
  if (!ctx.isLeader()) return;
  let w = wakers.get(ctx);
  if (!w) wakers.set(ctx, (w = { timer: null, stopped: false }));
  if (w.stopped || w.timer) return;
  const waker = w;
  waker.timer = setTimeout(() => {
    waker.timer = null;
    if (waker.stopped) return;
    processDeliveries(ctx).catch((err) => ctx.log.warn(`status page deliveries failed: ${errorMessage(err)}`));
  }, 250);
  waker.timer.unref?.();
}

export function stopDeliveries(ctx: Ctx): void {
  const w = wakers.get(ctx) ?? { timer: null, stopped: true };
  w.stopped = true;
  if (w.timer) clearTimeout(w.timer);
  w.timer = null;
  wakers.set(ctx, w);
}

// ------------------------------------------------------------------ messages

interface Message {
  prefix: string;
  title: string;
  body: string;
  when: string;
  components: string[];
  link: string;
  color: string;
}

const fmtTime = (d: Date | string | null | undefined, locale: string) =>
  d
    ? `${new Date(d).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' })} UTC`
    : '';

function incidentFallback(e: EventRow): PublicIncidentView {
  const at = e.createdAt.toISOString();
  return {
    id: e.incidentId ?? e.id,
    title: e.title,
    status: (e.status || 'investigating') as PublicIncidentView['status'],
    impact: (e.impact || 'minor') as PublicIncidentView['impact'],
    componentIds: e.componentIds,
    createdAt: at,
    updatedAt: at,
    resolvedAt: e.status === 'resolved' ? at : null,
    updates: [{ id: e.id, status: (e.status || 'investigating') as PublicIncidentView['status'], message: e.message, createdAt: at }],
  };
}

function maintenanceView(e: EventRow, a: Audience): PublicMaintenanceView {
  return {
    id: e.maintenanceId ?? e.id,
    title: e.title,
    description: e.message,
    status: e.kind === 'maintenance.completed' ? 'completed' : e.kind === 'maintenance.started' ? 'in_progress' : 'scheduled',
    startsAt: e.startsAt?.toISOString() ?? null,
    endsAt: e.endsAt?.toISOString() ?? null,
    componentIds: a.scope(e.componentIds),
  };
}

function eventMessage(page: PageRow, core: PublicCore, e: EventRow, a: Audience, locale: string): Message {
  const t = statusTranslator(locale, page.strings);
  const names = new Map(core.components.map((c) => [c.id, c.name]));
  const components = a
    .scope(e.componentIds)
    .map((id) => names.get(id))
    .filter((n): n is string => Boolean(n));
  const url = core.url;
  if (e.kind.startsWith('incident.')) {
    const status = (e.status || 'investigating') as PublicIncidentView['status'];
    return {
      prefix: t(`incident.${status}`),
      title: e.title,
      body: e.message,
      when: '',
      components,
      link: e.incidentId ? `${url}?incident=${e.incidentId}` : url,
      color: status === 'resolved' ? STATE_COLOR.operational : STATE_COLOR[impactState(e.impact)],
    };
  }
  if (e.kind.startsWith('maintenance.')) {
    const prefix =
      e.kind === 'maintenance.completed' ? t('maintenance.completed') : e.kind === 'maintenance.started' ? t('maintenance.in_progress') : t('maintenance.scheduled');
    const when = [fmtTime(e.startsAt, locale), e.endsAt ? fmtTime(e.endsAt, locale) : ''].filter(Boolean).join(' – ');
    return { prefix, title: e.title, body: e.message, when, components, link: url, color: e.kind === 'maintenance.completed' ? STATE_COLOR.operational : STATE_COLOR.maintenance };
  }
  return { prefix: 'Test', title: e.title, body: e.message, when: '', components: [], link: url, color: STATE_COLOR.maintenance };
}

function emailHtml(pageTitle: string, m: Message, footer: string, button: string): string {
  const esc = escapeHtml;
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2328">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px">
<tr><td style="padding:18px 24px;border-bottom:1px solid #e5e7eb;font-size:15px;font-weight:600">${esc(pageTitle)}</td></tr>
<tr><td style="padding:24px">
<span style="display:inline-block;padding:2px 10px;border-radius:999px;background:${m.color};color:#ffffff;font-size:12px;font-weight:600">${esc(m.prefix)}</span>
<h1 style="font-size:19px;line-height:1.35;margin:14px 0 6px">${esc(m.title)}</h1>
${m.when ? `<p style="margin:0 0 12px;color:#57606a;font-size:13px">${esc(m.when)}</p>` : ''}
${m.body ? `<p style="margin:12px 0;line-height:1.55;white-space:pre-wrap">${esc(m.body)}</p>` : ''}
${m.components.length ? `<p style="margin:12px 0;color:#57606a;font-size:13px">${esc(m.components.join(' · '))}</p>` : ''}
<p style="margin:20px 0 0"><a href="${esc(m.link)}" style="display:inline-block;padding:9px 16px;border-radius:6px;background:#1f2328;color:#ffffff;text-decoration:none;font-size:14px">${esc(button)}</a></p>
</td></tr>
<tr><td style="padding:14px 24px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.5;color:#6b7280">${footer}</td></tr>
</table></body></html>`;
}

const slackEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function smsText(head: string, body: string, link: string): string {
  const room = SMS_MAX - link.length - 1;
  let text = body ? `${head} - ${body.replace(/\s+/g, ' ')}` : head;
  if (text.length > room) text = `${text.slice(0, room - 1).trimEnd()}…`;
  return `${text}\n${link}`;
}

// ------------------------------------------------------------------ transports

function fromAddress(from: string, pageTitle: string): string {
  if (from.includes('<')) return from;
  return `"${pageTitle.replace(/["\\\r\n]/g, '')}" <${from}>`;
}

async function sendEmail(ctx: Ctx, pageTitle: string, to: string, subject: string, text: string, html: string, headers: Record<string, string>) {
  const { smtp } = await loadSystemSettings(ctx.db);
  if (!smtp.host) throw new Skip('SMTP is not configured (Settings → Delivery)');
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: Number(smtp.port ?? 587),
    secure: Boolean(smtp.secure),
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
    connectionTimeout: 10_000,
  });
  try {
    await transport.sendMail({ from: fromAddress(smtp.from || smtp.user || 'vigil@localhost', pageTitle), to, subject, text, html, headers });
  } finally {
    transport.close();
  }
  return null;
}

async function sendSms(ctx: Ctx, to: string, body: string): Promise<number> {
  const { twilio } = await loadSystemSettings(ctx.db);
  if (!twilio.accountSid || !twilio.authToken || !twilio.fromNumber) throw new Skip('Twilio is not configured (Settings → Delivery)');
  const res = await fetch(`${twilioBase}/2010-04-01/Accounts/${encodeURIComponent(twilio.accountSid)}/Messages.json`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${twilio.accountSid}:${twilio.authToken}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: twilio.fromNumber, Body: body }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text().catch(() => '');
  if (res.ok) return res.status;
  let code: unknown;
  try {
    code = (JSON.parse(text) as { code?: unknown }).code;
  } catch {
    code = undefined;
  }
  // 21610: the recipient replied STOP.
  if (code === 21610) throw new Gone('The recipient opted out of SMS (replied STOP)');
  throw new SendError(`Twilio HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`, res.status);
}

/**
 * POSTs JSON without following redirects. With `pinPublic`, the connection only goes to the public addresses
 * `publicLookup` checked, on a socket of its own.
 */
export function postJson(url: string, body: string, headers: Record<string, string>, slack: boolean, pinPublic: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      reject(new Fatal('Invalid URL'));
      return;
    }
    const payload = Buffer.from(body);
    const req = (target.protocol === 'https:' ? https : http).request(
      target,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Vigil-StatusPage/1', 'content-length': String(payload.length), ...headers },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        ...(pinPublic ? { lookup: publicLookup, agent: false } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          res.resume();
          resolve(status);
          return;
        }
        let text = '';
        const done = () => {
          if (status === 410 || (slack && status === 404)) reject(new Gone(`HTTP ${status}: the endpoint no longer exists`));
          else reject(new SendError(`HTTP ${status}${text ? `: ${text.slice(0, 200)}` : ''}`, status));
        };
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
          if (text.length >= 4096) res.destroy();
        });
        res.on('end', done);
        res.on('close', done);
        res.on('error', done);
      },
    );
    req.on('error', (err: NodeJS.ErrnoException) => reject(err.code === 'EPRIVATEADDR' ? new Fatal(err.message) : new SendError(errorMessage(err), null)));
    req.end(payload);
  });
}

export function webhookSignature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

// ------------------------------------------------------------------ the worker

interface RunCache {
  pages: Map<string, PageRow | null>;
  events: Map<string, EventRow | null>;
  cores: Map<string, PublicCore>;
}

async function cached<K, V>(map: Map<K, V>, key: K, load: () => Promise<V>): Promise<V> {
  if (map.has(key)) return map.get(key)!;
  const v = await load();
  map.set(key, v);
  return v;
}

async function send(ctx: Ctx, d: DeliveryRow, sub: SubscriberRow, page: PageRow, run: RunCache): Promise<number | null> {
  const type = sub.type as SubscriberType;
  const locale = sub.locale || pageLocale(page);
  const t = statusTranslator(locale, page.strings);
  const manage = `${pageUrl(ctx, page)}?manage=${sub.token}`;
  const unsubscribe = `${pagePath(ctx, page)}/unsubscribe?token=${sub.token}`;
  if ((type === 'webhook' || type === 'slack') && sub.source === 'public') {
    const err = await privateTargetError(sub.target);
    if (err) throw new Fatal(err);
  }

  if (d.kind === 'confirm') {
    const confirm = `${pageUrl(ctx, page)}?confirm=${sub.token}`;
    if (type === 'email') {
      const m: Message = { prefix: t('confirm.title'), title: t('confirm.title'), body: t('confirm.body', { page: page.title }), when: '', components: [], link: confirm, color: STATE_COLOR.maintenance };
      const footer = `If you did not ask for this, ignore this message: you will not be subscribed.`;
      return sendEmail(ctx, page.title, sub.target, d.subject || `${t('confirm.title')}: ${page.title}`, `${m.body}\n\n${t('confirm.button')}: ${confirm}\n`, emailHtml(page.title, m, footer, t('confirm.button')), {});
    }
    if (type === 'sms') return sendSms(ctx, sub.target, smsText(`${page.title}: ${t('confirm.title')}`, '', confirm));
    throw new Skip(`${type} subscriptions do not need confirming`);
  }

  const e = d.eventId ? await cached(run.events, d.eventId, async () => (await ctx.db.select().from(statusPageEvents).where(eq(statusPageEvents.id, d.eventId!)))[0] ?? null) : null;
  if (!e) throw new Skip('The event no longer exists');
  const a = new Audience(page, sub.internal);
  const core = await cached(run.cores, `${page.id}:${sub.internal}`, () => publicCore(ctx, page, sub.internal));
  const m = eventMessage(page, core, e, a, locale);

  switch (type) {
    case 'email': {
      const footer = `${escapeHtml(t('subscribe.manage'))}: <a href="${escapeHtml(manage)}" style="color:#57606a">${escapeHtml(manage.replace(/^https?:\/\//, '').slice(0, 60))}…</a> · <a href="${escapeHtml(unsubscribe)}" style="color:#57606a">${escapeHtml(t('manage.unsubscribe'))}</a>`;
      const text = [`${m.prefix}: ${m.title}`, m.when, m.body, m.components.length ? `${t('incident.affected')}: ${m.components.join(', ')}` : '', m.link, '', `${t('subscribe.manage')}: ${manage}`, `${t('manage.unsubscribe')}: ${unsubscribe}`]
        .filter((l, i) => l || i > 3)
        .join('\n');
      return sendEmail(ctx, page.title, sub.target, `[${page.title}] ${m.prefix}: ${m.title}`, text, emailHtml(page.title, m, footer, e.kind === 'test' ? page.title : t('incident.permalink')), {
        'List-Unsubscribe': `<${unsubscribe}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      });
    }
    case 'sms':
      return sendSms(ctx, sub.target, smsText(`${page.title}: ${m.prefix} - ${m.title}`, m.body, m.link));
    case 'slack': {
      const lines = [`*<${m.link}|${slackEscape(m.title)}>*`, `*${slackEscape(m.prefix)}*${m.when ? ` · ${slackEscape(m.when)}` : ''}`];
      if (m.body) lines.push(slackEscape(m.body).slice(0, 2500));
      const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }];
      if (m.components.length) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `${slackEscape(t('incident.affected'))}: ${slackEscape(m.components.join(', '))}` }] });
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `${slackEscape(page.title)} · <${manage}|${slackEscape(t('subscribe.manage'))}>` }] });
      return postJson(sub.target, JSON.stringify({ text: `${m.prefix}: ${m.title} (${page.title})`, blocks }), {}, true, sub.source === 'public');
    }
    case 'webhook': {
      const status = compatStatus(core);
      let incident: unknown;
      if (e.kind.startsWith('incident.')) {
        const view = (e.incidentId ? await publicIncident(ctx, page, e.incidentId, sub.internal) : null) ?? incidentFallback({ ...e, componentIds: a.scope(e.componentIds) });
        incident = compatIncident(page, core, view);
      } else if (e.kind.startsWith('maintenance.')) incident = compatMaintenance(page, core, maintenanceView(e, a));
      const payload = {
        meta: { unsubscribe, generated_at: new Date().toISOString(), event: e.kind, event_id: e.id },
        page: { id: page.id, name: page.title, url: core.url, status_indicator: status.indicator, status_description: status.description },
        ...(incident ? { incident } : { test: { message: e.message } }),
      };
      const body = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      return postJson(
        sub.target,
        body,
        { 'x-vigil-event': e.kind, 'x-vigil-delivery': String(d.id), 'x-vigil-timestamp': ts, 'x-vigil-signature': webhookSignature(sub.secret ?? '', ts, body) },
        false,
        sub.source === 'public',
      );
    }
  }
}

async function finish(ctx: Ctx, d: DeliveryRow, sub: SubscriberRow | null, err: unknown, code: number | null) {
  const now = new Date();
  if (err instanceof Skip) {
    await ctx.db.update(statusPageDeliveries).set({ status: 'skipped', error: err.message }).where(eq(statusPageDeliveries.id, d.id));
    return;
  }
  const error = errorMessage(err).slice(0, 500);
  if (err instanceof Gone) {
    await ctx.db.update(statusPageDeliveries).set({ status: 'failed', error: `${error}: unsubscribed`, responseCode: code }).where(eq(statusPageDeliveries.id, d.id));
    if (sub) {
      await ctx.db
        .update(statusPageSubscribers)
        .set({ status: 'unsubscribed', unsubscribedAt: now, lastError: error, updatedAt: now })
        .where(eq(statusPageSubscribers.id, sub.id));
    }
    return;
  }
  const final = err instanceof Fatal || d.attempts >= MAX_ATTEMPTS;
  await ctx.db
    .update(statusPageDeliveries)
    .set(
      final
        ? { status: 'failed', error, responseCode: code }
        : { status: 'pending', error, responseCode: code, nextAttemptAt: new Date(now.getTime() + BACKOFF_MS[Math.max(0, d.attempts - 1)]!) },
    )
    .where(eq(statusPageDeliveries.id, d.id));
  if (final && sub) {
    const failures = sub.failureCount + 1;
    await ctx.db
      .update(statusPageSubscribers)
      .set({ failureCount: failures, lastError: error, updatedAt: now, ...(failures >= DISABLE_AFTER && sub.status === 'active' ? { status: 'disabled' } : {}) })
      .where(eq(statusPageSubscribers.id, sub.id));
  }
}

async function deliver(ctx: Ctx, d: DeliveryRow, run: RunCache): Promise<void> {
  const [sub] = d.subscriberId ? await ctx.db.select().from(statusPageSubscribers).where(eq(statusPageSubscribers.id, d.subscriberId)) : [];
  try {
    if (!sub) throw new Skip('The subscriber was deleted');
    const page = await cached(run.pages, d.statusPageId, async () => (await ctx.db.select().from(statusPages).where(eq(statusPages.id, d.statusPageId)))[0] ?? null);
    if (!page) throw new Skip('The status page was deleted');
    if (d.kind === 'confirm' && sub.status !== 'pending') throw new Skip('The subscription is already confirmed');
    if (d.kind !== 'confirm' && sub.status !== 'active') throw new Skip(`The subscriber is ${sub.status}`);
    if (d.kind === 'event') {
      const [sent] = await ctx.db
        .select({ n: count() })
        .from(statusPageDeliveries)
        .where(
          and(
            eq(statusPageDeliveries.subscriberId, sub.id),
            eq(statusPageDeliveries.kind, 'event'),
            eq(statusPageDeliveries.status, 'sent'),
            gte(statusPageDeliveries.sentAt, new Date(Date.now() - 3_600_000)),
          ),
        );
      if (Number(sent?.n ?? 0) >= pageSubscriptions(page).maxPerHour) throw new Skip('Hourly notification limit reached for this subscriber');
    }
    const code = await send(ctx, d, sub, page, run);
    const now = new Date();
    await ctx.db.update(statusPageDeliveries).set({ status: 'sent', sentAt: now, error: null, responseCode: code }).where(eq(statusPageDeliveries.id, d.id));
    if (d.kind !== 'confirm') {
      await ctx.db.update(statusPageSubscribers).set({ failureCount: 0, lastError: null, lastNotifiedAt: now }).where(eq(statusPageSubscribers.id, sub.id));
    }
  } catch (err) {
    await finish(ctx, d, sub ?? null, err, err instanceof SendError ? err.code : null);
  }
}

async function claim(ctx: Ctx): Promise<DeliveryRow[]> {
  const now = new Date();
  const due = ctx.db
    .select({ id: statusPageDeliveries.id })
    .from(statusPageDeliveries)
    .where(and(eq(statusPageDeliveries.status, 'pending'), lte(statusPageDeliveries.nextAttemptAt, now)))
    .orderBy(asc(statusPageDeliveries.id))
    .limit(BATCH)
    .for('update', { skipLocked: true });
  return ctx.db
    .update(statusPageDeliveries)
    .set({ status: 'sending', nextAttemptAt: now, attempts: sql`${statusPageDeliveries.attempts} + 1` })
    .where(and(inArray(statusPageDeliveries.id, due), eq(statusPageDeliveries.status, 'pending')))
    .returning();
}

/** Sends everything due; returns how many deliveries were attempted. */
export function processDeliveries(ctx: Ctx): Promise<number> {
  return ctx.mutex.run('statuspages:deliveries', async () => {
    await ctx.db
      .update(statusPageDeliveries)
      .set({ status: 'pending' })
      .where(and(eq(statusPageDeliveries.status, 'sending'), lt(statusPageDeliveries.nextAttemptAt, new Date(Date.now() - STUCK_MS))));
    const run: RunCache = { pages: new Map(), events: new Map(), cores: new Map() };
    let total = 0;
    for (let round = 0; round < 20; round++) {
      const batch = await claim(ctx);
      if (!batch.length) break;
      // One subscriber's messages go out one at a time, in order, so updates arrive in sequence and the hourly cap holds.
      const bySubscriber = new Map<string, DeliveryRow[]>();
      for (const d of batch) {
        const key = d.subscriberId ?? `delivery:${d.id}`;
        bySubscriber.set(key, [...(bySubscriber.get(key) ?? []), d]);
      }
      const queues = [...bySubscriber.values()];
      let next = 0;
      const worker = async () => {
        while (next < queues.length) for (const d of queues[next++]!) await deliver(ctx, d, run);
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queues.length) }, worker));
      total += batch.length;
    }
    return total;
  });
}
