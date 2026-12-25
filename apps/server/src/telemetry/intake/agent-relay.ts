// What the Opsvorn Agent receives on its own machine from senders that do not speak HTTPS: StatsD,
// syslog, Graphite, network flows, SNMP traps and local Prometheus endpoints. Stored like data sent
// to this server's own listeners, so sources, usage and limits work the same.
import { z } from 'zod';
import { parse } from '../../api/helpers';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { EVENT_ALERT_TYPES } from '../../shared/insights';
import { COLLECTOR_KINDS } from '../../shared/network';
import { writeChangeEvent } from '../insights/events';
import { logRetentionDays } from '../logs/store';
import { networkCollector } from '../network/collector';
import { HostReporter } from '../shippers/batcher';
import { parseGraphite, parseTemplates } from '../shippers/graphite';
import { parseSyslog, splitDatagram, syslogToLog } from '../shippers/syslog';
import { messageKey } from '../shippers/syslog-listener';
import type { LogInput, MetricSample } from '../types';
import { deliver, type Delivery } from './deliver';
import { storeScrape } from './scrape';
import { observeServing } from '../gpu/serving';
import { statsdChangeEvent } from './statsd-listener';

const DAY = 86_400_000;
const MAX_ITEMS = 10_000;

const time = z.number().int().nonnegative();
const tags = z.record(z.string(), z.string());
const sender = { host: z.string().min(1).max(255), tags: tags.default({}) };
const texts = z.array(z.object({ from: z.string().max(64), at: time, text: z.string().max(256 * 1024) })).max(MAX_ITEMS);

const relaySchema = z.discriminatedUnion('protocol', [
  z.object({
    protocol: z.literal('statsd'),
    ...sender,
    samples: z
      .array(
        z.object({
          name: z.string().min(1).max(200),
          kind: z.enum(['gauge', 'count', 'rate', 'distribution']),
          timestamp: time,
          value: z.number(),
          summary: z.object({ count: z.number(), sum: z.number(), min: z.number(), max: z.number() }).optional(),
          tags,
          host: z.string().nullish(),
        }),
      )
      .max(MAX_ITEMS)
      .default([]),
    events: z
      .array(
        z.object({
          title: z.string(),
          text: z.string(),
          timestamp: time.nullable(),
          host: z.string().nullable(),
          aggregationKey: z.string().nullable(),
          priority: z.enum(['normal', 'low']),
          sourceTypeName: z.string().nullable(),
          alertType: z.enum(EVENT_ALERT_TYPES),
          tags: z.array(z.string()),
        }),
      )
      .max(1_000)
      .default([]),
    invalid: z.number().int().nonnegative().default(0),
    errors: z.array(z.string().max(500)).max(5).default([]),
    bytes: z.number().int().nonnegative().default(0),
  }),
  z.object({ protocol: z.literal('syslog'), ...sender, items: texts }),
  z.object({ protocol: z.literal('graphite'), ...sender, items: texts, templates: z.array(z.string().max(500)).max(200).default([]) }),
  z.object({
    protocol: z.literal('network'),
    ...sender,
    items: z.array(z.object({ from: z.string().max(64), at: time, data: z.base64().max(100_000) })).max(MAX_ITEMS),
  }),
  z.object({
    protocol: z.literal('prometheus'),
    ...sender,
    scrapes: z
      .array(
        z.object({
          name: z.string().min(1).max(200),
          url: z.url({ protocol: /^https?$/ }).max(2_000),
          at: time,
          durationMs: z.number().nonnegative(),
          contentType: z.string().max(500).nullable(),
          text: z.string().nullable(),
          error: z.string().max(1_000).nullable(),
        }),
      )
      .max(50),
  }),
]);

export type AgentRelay = z.input<typeof relaySchema>;

const reporters = new WeakMap<Ctx, HostReporter>();
function syslogHosts(ctx: Ctx): HostReporter {
  let r = reporters.get(ctx);
  if (!r) reporters.set(ctx, (r = new HostReporter(ctx, 'syslog')));
  return r;
}

const isLoopback = (address: string) => /^(127\.|::1$|::ffff:127\.|localhost$)/.test(address);

export async function relayFromAgent(ctx: Ctx, body: unknown, now = Date.now()): Promise<Delivery> {
  const relay = parse(relaySchema, body);
  // An agent with a fast clock must not write into the future.
  const received = (at: number) => Math.min(at, now);

  switch (relay.protocol) {
    case 'statsd': {
      const records: MetricSample[] = relay.samples.map((s) => ({ ...s, host: s.host || relay.host, tags: { ...relay.tags, ...s.tags } }));
      const result = await deliver(ctx, 'metrics', 'statsd', { records, invalid: relay.invalid, errors: relay.errors }, relay.bytes);
      for (const [i, e] of relay.events.entries()) {
        const event = { ...e, host: e.host || relay.host, tags: [...Object.entries(relay.tags).map(([k, v]) => `${k}:${v}`), ...e.tags] };
        try {
          await writeChangeEvent(ctx, statsdChangeEvent(event, now));
          result.received++;
          result.accepted++;
        } catch (err) {
          // Asking the agent to try again would store the events before this one twice.
          if (i === 0 && !records.length) throw err;
          ctx.log.warn(`intake: storing ${relay.events.length - i} StatsD events failed: ${errorMessage(err)}`);
          result.received += relay.events.length - i;
          result.rejected += relay.events.length - i;
          break;
        }
      }
      return result;
    }

    case 'syslog': {
      const minTimestamp = now - (await logRetentionDays(ctx)) * DAY;
      const records: LogInput[] = [];
      let bytes = 0;
      for (const item of relay.items) {
        bytes += Buffer.byteLength(item.text);
        for (const frame of splitDatagram(item.text)) {
          const msg = parseSyslog(frame, received(item.at));
          // Senders set up for a server that asks for a key in each message: it must not reach the logs.
          messageKey(msg);
          const log = syslogToLog(msg, { sender: isLoopback(item.from) ? relay.host : item.from, now: received(item.at), minTimestamp });
          records.push({ ...log, env: log.env ?? relay.tags.env, tags: { ...relay.tags, ...log.tags } });
        }
      }
      const result = await deliver(ctx, 'logs', 'syslog', { records, invalid: 0, errors: [] }, bytes);
      for (const log of records) syslogHosts(ctx).seen(log.host, now);
      return result;
    }

    case 'graphite': {
      const { templates, errors } = parseTemplates(relay.templates);
      const records: MetricSample[] = [];
      let invalid = 0;
      let bytes = 0;
      for (const item of relay.items) {
        bytes += Buffer.byteLength(item.text);
        const r = parseGraphite(item.text.split('\n'), { templates, now: received(item.at) });
        invalid += r.invalid;
        for (const e of r.errors) if (errors.length < 5) errors.push(e);
        const host = isLoopback(item.from) ? relay.host : null;
        for (const s of r.samples) records.push({ ...s, host: s.host || host, tags: { ...relay.tags, ...s.tags } });
      }
      return deliver(ctx, 'metrics', 'graphite', { records, invalid, errors: errors.slice(0, 5) }, bytes);
    }

    case 'network': {
      const listener = { kinds: new Set(COLLECTOR_KINDS), socket: null };
      for (const item of relay.items) networkCollector(ctx).receive(listener, Buffer.from(item.data, 'base64'), { address: item.from, port: 0 }, received(item.at));
      return { received: relay.items.length, accepted: relay.items.length, rejected: 0, errors: [] };
    }

    case 'prometheus': {
      const total: Delivery = { received: 0, accepted: 0, rejected: 0, errors: [] };
      for (const s of relay.scrapes) {
        const url = new URL(s.url);
        const port = url.port || (url.protocol === 'https:' ? '443' : '80');
        const local = isLoopback(url.hostname.replace(/^\[|\]$/g, ''));
        const instance = local ? `${relay.host}:${port}` : undefined;
        const at = received(s.at);
        const res = s.text === null ? null : { statusCode: 200, contentType: s.contentType, text: s.text, bytes: Buffer.byteLength(s.text) };
        const r = await storeScrape(ctx, { id: `agent:${relay.host}`, name: s.name, url: s.url, instance, tags: relay.tags, host: relay.host }, res, s.error, s.durationMs, at);
        if (r.unavailable) throw r.unavailable;
        total.received += r.sampleCount;
        total.accepted += r.sampleCount;
        if (r.error && total.errors.length < 5) total.errors.push(`${s.url}: ${r.error}`);
        if (s.text !== null && !r.error) {
          await observeServing(ctx, relay.host, { name: s.name, url: s.url, tags: local ? { ...relay.tags, host: relay.host } : relay.tags }, s.text, at).catch((err) =>
            ctx.log.warn(`could not record the model server ${s.url} read by an agent: ${errorMessage(err)}`),
          );
        }
      }
      return total;
    }
  }
}
