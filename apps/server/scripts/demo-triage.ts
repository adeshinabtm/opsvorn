// The on-call team has already looked at everything that isn't the payments outage: each of those alerts is
// acknowledged by its owner, the first of a kind with a note, so the list of open alerts shows the outage first.
import { eq } from 'drizzle-orm';
import { alerts } from '../src/db/schema';
import { addAlertLog } from '../src/engine/alert-log';
import { ackAlert } from '../src/engine/alerts';
import type { DemoKit, DemoSeed } from './demo-kit';

const SECOND = 1000;

const RULES: Array<{ match: RegExp; who: keyof DemoKit['story']['people']; note: string }> = [
  { match: /\bGPU|XID \d+|Inference requests|Model TTFT/, who: 'alan', note: 'GPU 7 on gpu-h100-03 fell off the bus. The node is cordoned and a replacement card is ordered.' },
  { match: /^\[(Security|AppSec|CSPM)\]|^Public exposure/, who: 'grace', note: 'Handed to the security team, who are working through it in a case.' },
  { match: /^TLS certificate for|^Domain .* expires/, who: 'alan', note: 'The renewals are booked for this week.' },
  { match: /^Breaking schema change|^Data (check|job)/, who: 'katherine', note: 'The orders export renamed a column. The fix to the job is in review.' },
  { match: /^(Freshness|Null rate|Volume):/, who: 'katherine', note: 'Follows from the payments outage: without captures there are no ledger rows.' },
  { match: /^Disk usage above|^Replica lag/, who: 'alan', note: 'Old archives are being moved to cold storage.' },
  { match: /LLM spend/, who: 'katherine', note: 'Expected: the support assistant is answering questions about the outage.' },
];

export const seed: DemoSeed = async ({ ctx, story, log }) => {
  const noted = new Set<RegExp>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const pass = async () => {
    const open = await ctx.db.select({ id: alerts.id, summary: alerts.summary }).from(alerts).where(eq(alerts.status, 'triggered'));
    for (const a of open) {
      const rule = RULES.find((r) => r.match.test(a.summary));
      if (!rule || stopped) continue;
      const person = story.people[rule.who];
      await ackAlert(ctx, a.id, { userId: person.id, via: 'web' });
      if (noted.has(rule.match)) continue;
      noted.add(rule.match);
      await addAlertLog(ctx.db, a.id, 'note', rule.note, person.id);
    }
  };
  const loop = () => {
    timer = setTimeout(() => {
      pass()
        .catch((err) => log(`Demo triage: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          if (!stopped) loop();
        });
    }, 20 * SECOND);
    timer.unref();
  };

  return {
    start: loop,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
};
