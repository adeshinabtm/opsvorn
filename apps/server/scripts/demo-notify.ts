/**
 * Demo data for notification channels: ten channels from across the catalog (chat, push, SMS, voice,
 * email, incident management, ticketing, automation and a custom HTTP request), one with its own
 * title and body templates, a week of delivery history and an escalation policy (no service uses it)
 * that pages five of them. Most channels are healthy; incident.io timed out on the payments page
 * (degraded), the Zapier hook has been quiet for a week (idle) and the Home Assistant channel has been
 * failing since its server went away.
 *
 * Nothing leaves the machine: channels point at the demo shop's /hooks/ endpoint, which answers 204
 * so one-click tests succeed, or at 127.0.0.1:2, where nothing listens (not 1 or 9: fetch refuses
 * those ports as a "bad port" before connecting).
 */
import { notifyDeliveries } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import type { DemoKit, DemoSeed } from './demo-kit';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DEAD_URL = 'http://127.0.0.1:2';
const DEAD_ERROR = 'Could not reach 127.0.0.1:2: ECONNREFUSED';
const TIMEOUT_ERROR = 'Could not reach api.incident.io: timed out after 15s';

type Source = 'escalation' | 'notice' | 'test';
type Row = typeof notifyDeliveries.$inferInsert;

interface Event {
  hoursAgo: number;
  source: Source;
  /** Defaults to a page or notice from the story. */
  title?: string;
  error?: string;
  latencyMs?: number;
}

interface DemoChannel {
  name: string;
  type: string;
  config(hook: (name: string) => string): Record<string, unknown>;
  /** Deliveries a day, the share of them that are notices (the rest are pages) and the latency range in ms. */
  traffic?: { perDay: number; notices: number; latency: [number, number] };
  /** Extra deliveries: setup tests and the odd failure. */
  events?: Event[];
  /** Every delivery since then failed with this error. */
  failingSince?: { hoursAgo: number; error: string };
  /** Paged when the payments gateway went down; a string is the error that page failed with. */
  outage?: true | string;
}

const setupTest = (hoursAgo = 7 * 24 - 0.4): Event => ({ hoursAgo, source: 'test', title: 'Test notification' });

const CHANNELS: DemoChannel[] = [
  {
    name: 'Ops chat (Rocket.Chat)',
    type: 'rocketchat',
    config: (hook) => ({
      webhookUrl: hook('rocketchat'),
      channel: '#ops',
      titleTemplate: '{{upper severity}} · {{title}}',
      bodyTemplate: '{{text}}\n{{#each fieldList}}• {{name}}: {{value}}\n{{/each}}{{#if triggered}}Acknowledge or resolve: {{url}}{{/if}}',
    }),
    traffic: { perDay: 9, notices: 0.35, latency: [80, 300] },
    events: [setupTest()],
    outage: true,
  },
  {
    name: 'Platform team (Microsoft Teams)',
    type: 'teams_workflow',
    config: (hook) => ({ webhookUrl: hook('teams') }),
    traffic: { perDay: 6, notices: 0.6, latency: [180, 650] },
    events: [
      setupTest(),
      ...[77.1, 77].map((hoursAgo) => ({
        hoursAgo,
        source: 'notice' as const,
        error: 'HTTP 429 from prod-01.westus.logic.azure.com: {"error":{"code":"TooManyRequests","message":"Rate limit is exceeded. Try again in 4 seconds."}}',
        latencyMs: 240,
      })),
    ],
  },
  {
    name: 'Ops room iPad (Home Assistant)',
    type: 'home_assistant',
    config: () => ({ haUrl: DEAD_URL, token: 'demo-home-assistant-token', service: 'mobile_app_ops_ipad' }),
    traffic: { perDay: 3, notices: 0, latency: [40, 160] },
    events: [setupTest(), ...[18.6, 11.2, 4.4].map((hoursAgo) => ({ hoursAgo, source: 'escalation' as const }))],
    failingSince: { hoursAgo: 19, error: DEAD_ERROR },
    outage: true,
  },
  {
    name: 'Payments on-call SMS (Telnyx)',
    type: 'telnyx',
    config: (hook) => ({ apiKey: 'KEYdemo-telnyx', from: '+15550100123', to: '+15550100145, +15550100167', apiUrl: hook('telnyx') }),
    traffic: { perDay: 4, notices: 0, latency: [280, 900] },
    events: [
      {
        hoursAgo: 7 * 24 - 0.5,
        source: 'test',
        title: 'Test notification',
        error: `HTTP 400 from api.telnyx.com: {"errors":[{"code":"40310","title":"Invalid 'to' address","detail":"The 'to' address should be in +E.164 format."}]}`,
        latencyMs: 210,
      },
      setupTest(7 * 24 - 0.6),
    ],
    outage: true,
  },
  {
    name: 'Payments voice escalation (Plivo)',
    type: 'plivo_voice',
    config: (hook) => ({ authId: 'MADEMO00000000000000', authToken: 'demo-plivo-token', from: '+15550100123', to: '+15550100145', apiUrl: hook('plivo') }),
    traffic: { perDay: 1.4, notices: 0, latency: [700, 1600] },
    events: [setupTest()],
    outage: true,
  },
  {
    name: 'On-call email (Postmark)',
    type: 'postmark',
    config: (hook) => ({ serverToken: 'demo-postmark-token', from: 'alerts@acme.test', fromName: 'Opsvorn', to: 'oncall@acme.test', apiUrl: hook('postmark') }),
    traffic: { perDay: 4, notices: 0.7, latency: [160, 520] },
    events: [
      setupTest(),
      {
        hoursAgo: 101,
        source: 'notice',
        error: 'HTTP 422 from api.postmarkapp.com: {"ErrorCode":406,"Message":"You tried to send to recipient(s) that have been marked as inactive."}',
        latencyMs: 190,
      },
    ],
  },
  {
    name: 'incident.io alert source',
    type: 'incident_io',
    config: (hook) => ({ alertSourceConfigId: '01HDEMOALERTSOURCE000000000', token: 'demo-incident-io-token', apiUrl: hook('incident-io') }),
    traffic: { perDay: 5, notices: 0, latency: [120, 420] },
    events: [setupTest(), { hoursAgo: 79.5, source: 'escalation', error: TIMEOUT_ERROR, latencyMs: 15_000 }],
    outage: TIMEOUT_ERROR,
  },
  {
    name: 'Ops issues (Linear)',
    type: 'linear',
    config: (hook) => ({ apiKey: 'lin_api_demo', teamId: '6f1c2d9e-4b7a-4f3e-9a51-0c8d2e7b4a19', apiUrl: hook('linear') }),
    traffic: { perDay: 2, notices: 0, latency: [450, 1300] },
    events: [setupTest(), { hoursAgo: 122, source: 'escalation', error: 'HTTP 502 from api.linear.app: Bad Gateway', latencyMs: 2_900 }],
    outage: true,
  },
  {
    name: 'Customer comms (Zapier)',
    type: 'zapier',
    config: (hook) => ({ webhookUrl: hook('zapier') }),
    events: [setupTest(9 * 24 + 3)],
  },
  {
    name: 'Data warehouse feed (HTTP)',
    type: 'http',
    config: (hook) => ({
      url: hook('warehouse'),
      method: 'POST',
      contentType: 'json',
      payload:
        '{"event": "{{kind}}", "state": "{{state}}", "severity": "{{severity}}", "title": "{{title}}",\n' +
        ' "service": "{{default fields.Service "none"}}", "alert": "{{alertId}}", "link": "{{url}}",\n' +
        ' "at": "{{date now "iso"}}", "fields": {{json fields}}}',
      headers: 'X-Source: opsvorn\nX-Opsvorn-Kind: {{kind}}',
      signingSecret: 'demo-warehouse-signing-secret',
    }),
    traffic: { perDay: 14, notices: 0.3, latency: [25, 120] },
    events: [setupTest()],
    outage: true,
  },
];

/** Pages from the Acme Shop story as escalation deliveries title them: [kind, title]. */
const PAGES: Array<[string, string]> = [
  ['monitor', 'Payments gateway is down'],
  ['monitor', 'Payments gateway is up'],
  ['monitor', 'Checkout API health is down'],
  ['monitor', 'Checkout API health is up'],
  ['monitor', 'Session cache (Redis) is down'],
  ['monitor', 'Session cache (Redis) is up'],
  ['monitor', 'Storefront sign-in journey is down'],
  ['monitor', 'Storefront sign-in journey is up'],
  ['monitor', 'Nightly database backup is down'],
  ['alert', 'Search 5xx rate above 2%'],
  ['alert_status', 'Search 5xx rate above 2% (acknowledged)'],
  ['alert_status', 'Search 5xx rate above 2% (resolved)'],
  ['alert', 'Disk usage 91% on db-2'],
  ['alert_status', 'Disk usage 91% on db-2 (resolved)'],
  ['alert', 'CPU throttling on search-3'],
  ['alert_status', 'CPU throttling on search-3 (resolved)'],
  ['alert', 'Checkout p95 latency above 800 ms'],
  ['alert_status', 'Checkout p95 latency above 800 ms (acknowledged)'],
  ['alert', 'Payments availability is burning its error budget 14x too fast'],
];

/** On-call notices, titled like the scheduler titles them. */
function notices(kit: DemoKit): string[] {
  const p = kit.story.people;
  const name = (who: keyof typeof p, fallback: string) => p[who]?.name ?? fallback;
  const [ada, grace, alan, katherine] = [name('ada', 'Ada Lovelace'), name('grace', 'Grace Hopper'), name('alan', 'Alan Turing'), name('katherine', 'Katherine Johnson')];
  return [
    `Handoff on Payments primary: ${katherine} → ${grace}`,
    `Handoff on Payments primary: ${grace} → ${katherine}`,
    `Handoff on Platform primary: ${ada} → ${alan}`,
    'Shift change on Payments primary',
    'Nobody is on call for Platform primary during one upcoming range',
  ];
}

/** mulberry32 seeded with FNV-1a, so every run makes up the same history. */
function random(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function history(kit: DemoKit, def: DemoChannel, channelId: string, now: number): Row[] {
  const rnd = random(def.type);
  const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)]!;
  const latency = ([lo, hi]: [number, number]) => Math.round(lo + (hi - lo) * rnd() ** 2);
  const noticeTitles = notices(kit);
  const rows: Row[] = [];
  const add = (at: number, source: Source, title: string | undefined, error: string | undefined, latencyMs: number) => {
    const [kind, pageTitle]: [string, string] = source === 'escalation' ? pick(PAGES) : source === 'notice' ? ['notice', pick(noticeTitles)] : ['test', 'Test notification'];
    rows.push({ channelId, source, kind, title: title ?? pageTitle, ok: !error, error: error ?? null, latencyMs, at: new Date(Math.min(at, now)) });
  };

  const span: [number, number] = [now - 7 * DAY + 30 * MINUTE, kit.start - 40 * MINUTE];
  const t = def.traffic;
  if (t) {
    const count = Math.round(t.perDay * 7);
    for (let i = 0; i < count; i++) add(span[0] + rnd() * (span[1] - span[0]), rnd() < t.notices ? 'notice' : 'escalation', undefined, undefined, latency(t.latency));
  }
  for (const e of def.events ?? []) add(now - e.hoursAgo * HOUR, e.source, e.title, e.error, e.latencyMs ?? latency(t?.latency ?? [300, 700]));
  if (def.outage) {
    const error = typeof def.outage === 'string' ? def.outage : undefined;
    add(kit.start - 32 * MINUTE + rnd() * 3_000, 'escalation', 'Payments gateway is down', error, error ? 15_000 : latency(t?.latency ?? [300, 700]));
  }
  const failing = def.failingSince;
  if (failing) {
    const since = now - failing.hoursAgo * HOUR;
    for (const r of rows) {
      if ((r.at as Date).getTime() < since) continue;
      Object.assign(r, { ok: false, error: failing.error, latencyMs: 1 + Math.floor(rnd() * 3) });
    }
  }
  return rows;
}

export const seed: DemoSeed = async (kit) => {
  const hook = (name: string) => `${kit.shopUrl}/hooks/notify-${name}`;
  const now = Date.now();
  const existing = new Set((await kit.api<Array<{ name: string }>>('GET', '/channels')).map((c) => c.name));
  const ids = new Map<string, string>();
  for (const def of CHANNELS) {
    if (existing.has(def.name)) continue;
    try {
      const ch = await kit.api<{ id: string }>('POST', '/channels', { name: def.name, type: def.type, config: def.config(hook) });
      ids.set(def.name, ch.id);
    } catch (err) {
      kit.log(`notify demo: could not create "${def.name}": ${errorMessage(err)}`);
    }
  }
  if (!ids.size) return undefined;

  // A wide paging policy for payments emergencies, so the channel list shows where channels are used.
  // No service uses it, so it never pages on its own.
  const targets = (...names: string[]) => names.filter((n) => ids.has(n)).map((n) => ({ type: 'channel', id: ids.get(n)! }));
  const steps = [
    { delayMinutes: 5, targets: targets('Payments on-call SMS (Telnyx)', 'Ops chat (Rocket.Chat)') },
    { delayMinutes: 10, targets: targets('Payments voice escalation (Plivo)', 'incident.io alert source') },
    { delayMinutes: 15, targets: targets('Ops issues (Linear)') },
  ].filter((s) => s.targets.length);
  if (steps.length) {
    await kit
      .api('POST', '/escalation-policies', {
        name: 'Payments major incident',
        description: 'Texts and calls the payments on-call, then opens an incident and a ticket. Attach it to a service for card-processing emergencies.',
        repeat: 1,
        steps,
      })
      .catch((err: unknown) => kit.log(`notify demo: could not create the escalation policy: ${errorMessage(err)}`));
  }

  const rows = CHANNELS.flatMap((def) => (ids.has(def.name) ? history(kit, def, ids.get(def.name)!, now) : []));
  // The health notice the platform team got when the Home Assistant channel's third delivery in a row failed.
  const failing = CHANNELS.find((d) => d.failingSince)!;
  const teams = ids.get('Platform team (Microsoft Teams)');
  const third = rows
    .filter((r) => r.channelId === ids.get(failing.name) && !r.ok)
    .map((r) => (r.at as Date).getTime())
    .sort((a, b) => a - b)[2];
  if (teams && third !== undefined) {
    rows.push({ channelId: teams, source: 'notice', kind: 'notice', title: `Notification channel "${failing.name}" is failing`, ok: true, error: null, latencyMs: 310, at: new Date(third + 1_500) });
  }
  try {
    await kit.ctx.db.insert(notifyDeliveries).values(rows);
  } catch (err) {
    kit.log(`notify demo: could not add delivery history: ${errorMessage(err)}`);
  }
  if (teams) await kit.api('PUT', '/notify/settings', { noticeChannelIds: [teams] }).catch((err: unknown) => kit.log(`notify demo: ${errorMessage(err)}`));
  const types = await kit.api<{ channels: unknown[] }>('GET', '/notify/catalog').then(
    (c) => c.channels.length,
    () => 0,
  );

  return {
    lines: [
      `Channels:     ${ids.size} notification channels from the catalog with ${rows.length} deliveries of history: one`,
      `              failing, one degraded and one idle; ${types ? `${types} channel types` : 'the catalog'} to choose from (/channels)`,
    ],
  };
};
