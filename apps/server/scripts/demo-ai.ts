// Demo data of the AI assistant (/assistant), on top of the shared story (scripts/demo-kit.ts):
//
// - workspace instructions that tell the model about Acme, and three team prompts next to the
//   built-in ones (with use counts, so "most used" means something),
// - a conversation about who is on call and a saved shift-handoff document, written at seed time,
// - once the telemetry backfill has reached back past the Stripe outage: a conversation about the
//   failing card payments (with two follow-ups), an investigation of the live incident posted to its
//   timeline, a saved incident summary and one run of the eval suite; then automatic investigation
//   of new critical alerts is switched on.
//
// Everything runs on the built-in offline model, so the demo needs no API key and no network.
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { searchLogs } from '../src/telemetry/logs/query';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';

type Json = Record<string, any>;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** The assistant's answers are only as good as the data: wait for 30 minutes of pre-outage telemetry. */
const BASELINE = 80 * MINUTE;
const POLL = 3 * SECOND;
/** Give up waiting after this long (the feed may be off: OPSVORN_DEMO_TELEMETRY=0). */
const MAX_WAIT = 4 * MINUTE;
/** No logs at all by now means there is no telemetry feed: go ahead without it. */
const FEED_GRACE = 45 * SECOND;
const LIVE_INCIDENT = 'Card payments failing for some customers';

/** What the seed needs from the demo (dev-ai.ts passes the same). */
export type AssistantKit = Pick<DemoKit, 'ctx' | 'api' | 'baseUrl' | 'start' | 'log'>;

const INSTRUCTIONS = `Acme runs an online shop. Customer-facing services: storefront (web-frontend), checkout, payments and search.
Payments charges cards through Stripe; Adyen is the backup processor, switched on with the payments.failover feature flag (the payments team decides).
Severity: SEV-1 means nobody can buy, SEV-2 means a share of customers cannot pay or check out.
Prefer concrete numbers with their time window, name the service owner, and end with the next step the on-call engineer should take.`;

const TEAM_PROMPTS: Array<{ uses: number; body: Json }> = [
  {
    uses: 9,
    body: {
      title: 'Payments triage',
      description: 'Error rate, top payment errors, Stripe health and recent changes, with a failover call.',
      category: 'triage',
      prompt:
        'Card payments look unhealthy. Check the payments and checkout error rates and latency over the last hour, the most common payment errors in the logs, the calls to Stripe in the traces and any deployments or config changes in the last 3 hours. Then say whether we should fail over to Adyen (payments.failover) and why.',
    },
  },
  {
    uses: 4,
    body: {
      title: 'Status page update',
      description: 'A customer-facing update for the open incident, in plain language.',
      category: 'reporting',
      prompt:
        'Draft a status page update for the open incident: what customers see, what we are doing about it and when the next update is due. Plain language, no internal service or vendor names, under 80 words.',
    },
  },
  {
    uses: 2,
    body: {
      title: 'Release readiness',
      description: 'Go or no-go before shipping checkout: monitors, alerts, incidents and SLOs.',
      category: 'monitoring',
      prompt:
        'We want to release checkout. Are any of its monitors failing, are there open alerts or incidents on checkout, payments or their dependencies, and is the checkout SLO burning its error budget? Answer go or no-go with the reasons.',
    },
  },
];

const BUILTIN_USES: Array<[string, number]> = [
  ['builtin-whats-wrong', 14],
  ['builtin-oncall', 7],
  ['builtin-why-alert', 6],
  ['builtin-handoff', 3],
];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

async function hasLogs(ctx: Ctx, from: number, to: number): Promise<boolean> {
  const { logs } = await searchLogs(ctx, { query: '', from, to, limit: 1 });
  return logs.length > 0;
}

export async function seedAssistant(kit: AssistantKit): Promise<DemoPillar> {
  const { ctx, api, baseUrl, start } = kit;
  let stopped = false;
  /** Optional parts never fail the demo; once it is stopping, nobody needs to hear about them. */
  const quietly = async <T>(what: string, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run();
    } catch (err) {
      if (!stopped) kit.log(`AI demo: could not ${what}: ${errorMessage(err)}`);
      return undefined;
    }
  };

  await api('PUT', '/assistant/settings', { instructions: INSTRUCTIONS });
  for (const p of TEAM_PROMPTS) {
    const created = await quietly(`create the "${p.body.title}" prompt`, () => api<{ id: string }>('POST', '/assistant/prompts', p.body));
    for (let i = 0; created && i < p.uses; i++) await api('POST', `/assistant/prompts/${created.id}/use`);
  }
  for (const [id, uses] of BUILTIN_USES) {
    for (let i = 0; i < uses; i++) await quietly('count prompt uses', () => api('POST', `/assistant/prompts/${id}/use`));
  }

  const incidents = await quietly('list incidents', () => api<Json[] | { items?: Json[] }>('GET', '/incidents?limit=100'));
  const list: Json[] = Array.isArray(incidents) ? incidents : (incidents?.items ?? []);
  const live = list.find((i) => i.title === LIVE_INCIDENT && i.state !== 'resolved') ?? list.find((i) => i.state !== 'resolved');
  const liveKey = typeof live?.key === 'string' ? live.key : null;

  await quietly('ask who is on call', () => api('POST', '/assistant/chat?stream=0', { message: 'Who is on call for payments right now, and who do they escalate to?' }));
  await quietly('write the shift handoff', () => api('POST', '/assistant/summaries', { kind: 'handoff', hours: 12, save: true }));

  const telemetryReady = async (): Promise<void> => {
    const began = Date.now();
    while (!stopped && Date.now() - began < MAX_WAIT) {
      if (await hasLogs(ctx, start - BASELINE, start - BASELINE + 15 * MINUTE)) return;
      if (Date.now() - began > FEED_GRACE && !(await hasLogs(ctx, start - 20 * MINUTE, Date.now() + MINUTE))) return;
      await sleep(POLL);
    }
  };

  const afterTelemetry = async (): Promise<void> => {
    if (stopped) return;
    if (liveKey) {
      const context = { incidentRef: liveKey, path: `/incidents/${liveKey}`, label: `${liveKey}: ${String(live?.title ?? '')}`.slice(0, 200) };
      const first = await quietly('ask about the payments incident', () =>
        api<{ conversationId: string }>('POST', '/assistant/chat?stream=0', { message: 'Why are card payments failing?', context }),
      );
      if (first && !stopped) {
        await quietly('ask a follow-up', () =>
          api('POST', '/assistant/chat?stream=0', { conversationId: first.conversationId, message: 'What changed before it started?', context }),
        );
        if (!stopped)
          await quietly('ask for next steps', () =>
            api('POST', '/assistant/chat?stream=0', { conversationId: first.conversationId, message: 'What should we do next?', context }),
          );
      }
      if (stopped) return;
      const inv = await quietly('investigate the live incident', () =>
        api<{ id: string; status: string }>('POST', '/assistant/investigations', { targetType: 'incident', ref: liveKey, wait: true }),
      );
      if (inv?.status === 'done' && !stopped) await quietly('post the investigation', () => api('POST', `/assistant/investigations/${inv.id}/post`));
      if (stopped) return;
      await quietly('summarize the live incident', () => api('POST', '/assistant/summaries', { kind: 'incident', ref: liveKey, save: true }));
    }
    if (stopped) return;
    await quietly('run the eval suite', () => api('POST', '/assistant/evals', { wait: true }));
    // New critical alerts get an investigation of their own from now on (the engine checks every minute).
    if (!stopped) await quietly('turn on automatic investigations', () => api('PUT', '/assistant/settings', { autoInvestigate: 'critical' }));
  };

  let running: Promise<void> | null = null;
  return {
    lines: [
      `AI assistant: ask about the payments outage at ${baseUrl}/assistant (a built-in offline model;`,
      `              connect OpenAI, Anthropic, Azure OpenAI or Ollama in ${baseUrl}/assistant/settings)`,
      `MCP server:   ${baseUrl}/mcp for VS Code, Claude and Cursor (setup at ${baseUrl}/assistant/mcp)`,
    ],
    start() {
      running = telemetryReady()
        .then(afterTelemetry)
        .catch((err: unknown) => {
          if (!stopped) kit.log(`AI demo: ${errorMessage(err)}`);
        });
    },
    async stop() {
      stopped = true;
      if (running) await Promise.race([running, sleep(3 * SECOND)]);
    },
  };
}

export const seed: DemoSeed = (kit) => seedAssistant(kit);
