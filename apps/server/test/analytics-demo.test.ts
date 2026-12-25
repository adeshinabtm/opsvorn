// The demo's traffic arrives on time: the history is stored as received when it happened, and the
// live trickle starts visits over the next 20 seconds and sends each call when it happens, so the
// live feed never shows the demo's own traffic as late.
import { describe, expect, it } from 'vitest';
import { AcmeSim, ingestAcme, LiveFeed, type AcmeData } from '../scripts/demo-analytics';
import type { LiveEvent } from '../src/telemetry/analytics/types';
import { bootAnalytics } from './analytics-helpers';

const calls = (d: AcmeData) => [...d.web, ...d.ios, ...d.backend];

describe('demo live feed', () => {
  it('sends each call when its time comes, and RUM performance once the session is sent', () => {
    const now = Date.UTC(2026, 11, 11, 15);
    const sim = new AcmeSim({ start: now, now, people: 40, seed: 3 });
    sim.generate();
    const feed = new LiveFeed();
    const sent: AcmeData[] = [];
    let queued = 0;
    for (let tick = 0; tick < 5; tick++) {
      const data = sim.live(now + tick * 20_000);
      const starts = new Map<string, number>();
      for (const m of data.web) if (m.sessionId && !starts.has(m.sessionId)) starts.set(m.sessionId, m.ts);
      for (const t of starts.values()) {
        expect(t).toBeGreaterThanOrEqual(now + tick * 20_000);
        expect(t).toBeLessThanOrEqual(now + (tick + 1) * 20_000);
      }
      queued += calls(data).length;
      feed.add(data);
    }
    expect(queued).toBeGreaterThan(0);
    expect(feed.take(now - 1)).toBeNull();

    for (let t = now; t <= now + 3_600_000; t += 2_000) {
      const due = feed.take(t);
      if (!due) continue;
      for (const m of calls(due)) expect(m.ts).toBeLessThanOrEqual(t);
      for (const list of [due.web, due.ios, due.backend]) {
        const times = list.map((m) => m.ts);
        expect(times).toEqual([...times].sort((a, b) => a - b));
      }
      sent.push(due);
    }
    expect(sent.reduce((n, d) => n + calls(d).length, 0)).toBe(queued);
    expect(feed.take(Number.MAX_SAFE_INTEGER)).toBeNull();

    const lastSent = new Map<string, number>();
    sent.forEach((d, i) => d.web.forEach((m) => lastSent.set(m.sessionId!, i)));
    const perfSent = new Map<string, number>();
    sent.forEach((d, i) => d.perf.forEach((p) => perfSent.set(p.session_id, i)));
    expect(perfSent.size).toBe(lastSent.size);
    for (const [session, i] of perfSent) expect(i).toBe(lastSent.get(session));
  });

  it('stores the history as received when it happened', async () => {
    const h = await bootAnalytics();
    try {
      const source = async (name: string, kind: string) => (await h.createSource({ name, kind })).id;
      const ids = { web: await source('Acme web', 'browser'), ios: await source('Acme iOS', 'mobile'), backend: await source('Acme backend', 'server') };
      const now = Date.now();
      expect(await ingestAcme(h.opsvorn.ctx, new AcmeSim({ start: now, now, people: 15, seed: 5 }).generate(), ids, true)).toBeGreaterThan(0);
      const { events } = await h.api<{ events: LiveEvent[] }>('GET', '/analytics/events/live?limit=100');
      expect(events.length).toBeGreaterThan(0);
      for (const e of events) expect(e.receivedAt).toBe(e.ts);
    } finally {
      await h.close();
    }
  });
});
