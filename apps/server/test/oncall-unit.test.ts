import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { computeSchedule, handoffBoundaries, onCallAt, shadowsAt, type EngineLayer } from '../src/engine/oncall';
import { burdenCsv, csvCell, jain, splitHours, type BurdenReport } from '../src/oncall/burden';
import { builtinHolidays, easter, nthWeekday } from '../src/oncall/holidays';
import { b64url, decryptPushPayload, encryptPushPayload, fromB64url, pushPayloadFor, vapidJwt, vapidKeys, vapidSubject } from '../src/oncall/push';
import { buildTemplate, previewTemplate } from '../src/oncall/templates';

const at = (iso: string) => new Date(iso);
const H = 3_600_000;
const layer = (over: Partial<EngineLayer> = {}): EngineLayer => ({
  id: 'primary',
  name: 'Primary',
  rotationType: 'weekly',
  shiftLength: 1,
  startAt: '2026-01-05T09:00:00Z',
  participants: ['ana', 'ben'],
  ...over,
});

describe('shadow layers, gaps and handoffs', () => {
  const s = {
    timezone: 'UTC',
    layers: [layer(), layer({ id: 'trainee', name: 'Shadow', participants: ['tia'], shadow: true })],
  };

  it('never makes a shadow the one who is paged, but reports them as shadowing', () => {
    expect(onCallAt(s, [], at('2026-01-06T12:00:00Z'))).toEqual(['ana']);
    expect(shadowsAt(s, at('2026-01-06T12:00:00Z'))).toEqual(['tia']);
    const c = computeSchedule(s, [], at('2026-01-06T00:00:00Z'), at('2026-01-07T00:00:00Z'));
    expect(c.final.map((sh) => sh.userId)).toEqual(['ana']);
    expect(c.shadow.map((sh) => sh.userId)).toEqual(['tia']);
    expect(c.layers.map((l) => [l.name, l.shadow])).toEqual([
      ['Primary', false],
      ['Shadow', true],
    ]);
  });

  it('a shadow layer alone leaves the schedule uncovered', () => {
    const c = computeSchedule({ timezone: 'UTC', layers: [s.layers[1]!] }, [], at('2026-01-06T00:00:00Z'), at('2026-01-06T06:00:00Z'));
    expect(c.final).toEqual([]);
    expect(c.gaps).toEqual([{ start: at('2026-01-06T00:00:00Z').getTime(), end: at('2026-01-06T06:00:00Z').getTime() }]);
  });

  it('finds coverage gaps from restrictions and removals', () => {
    const business = { timezone: 'UTC', layers: [layer({ restrictions: [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }] })] };
    const c = computeSchedule(business, [], at('2026-01-06T00:00:00Z'), at('2026-01-07T00:00:00Z'));
    expect(c.gaps.map((g) => [new Date(g.start).toISOString(), new Date(g.end).toISOString()])).toEqual([
      ['2026-01-06T00:00:00.000Z', '2026-01-06T09:00:00.000Z'],
      ['2026-01-06T17:00:00.000Z', '2026-01-07T00:00:00.000Z'],
    ]);
    const removed = computeSchedule(
      { timezone: 'UTC', layers: [layer()] },
      [{ type: 'remove', userId: 'ana', replacesUserId: null, startAt: at('2026-01-06T10:00:00Z'), endAt: at('2026-01-06T11:00:00Z') }],
      at('2026-01-06T00:00:00Z'),
      at('2026-01-07T00:00:00Z'),
    );
    expect(removed.gaps).toHaveLength(1);
  });

  it('lists handoffs with who goes off, who comes on and when the outgoing shift began', () => {
    const c = computeSchedule(s, [], at('2026-01-05T09:00:00Z'), at('2026-01-26T09:00:00Z'));
    const b = handoffBoundaries(c.segments).map((x) => ({ at: new Date(x.at).toISOString(), out: x.outgoing, in: x.incoming, since: new Date(x.shiftStart).toISOString() }));
    expect(b).toEqual([
      { at: '2026-01-12T09:00:00.000Z', out: ['ana'], in: ['ben'], since: '2026-01-05T09:00:00.000Z' },
      { at: '2026-01-19T09:00:00.000Z', out: ['ben'], in: ['ana'], since: '2026-01-12T09:00:00.000Z' },
    ]);
  });

  it('treats coming back on after a gap as a handoff, but not temporary additions', () => {
    const business = { timezone: 'UTC', layers: [layer({ rotationType: 'daily', restrictions: [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }] })] };
    const c = computeSchedule(
      business,
      [{ type: 'add', userId: 'cy', replacesUserId: null, startAt: at('2026-01-05T10:00:00Z'), endAt: at('2026-01-05T11:00:00Z') }],
      at('2026-01-05T00:00:00Z'),
      at('2026-01-07T00:00:00Z'),
    );
    const b = handoffBoundaries(c.segments);
    expect(b.map((x) => [new Date(x.at).toISOString(), x.outgoing, x.incoming])).toEqual([['2026-01-06T09:00:00.000Z', ['ana'], ['ben']]]);
  });
});

describe('holiday calendars', () => {
  it('computes Easter (Anonymous Gregorian algorithm)', () => {
    expect(['2024', '2025', '2026', '2027', '2038'].map((y) => easter(Number(y)))).toEqual(['2024-03-31', '2025-04-20', '2026-04-05', '2027-03-28', '2038-04-25']);
  });

  it('finds nth and last weekdays', () => {
    expect(nthWeekday(2026, 11, 4, 4)).toBe('2026-11-26'); // Thanksgiving
    expect(nthWeekday(2026, 5, 1, -1)).toBe('2026-05-25'); // Memorial Day
    expect(nthWeekday(2026, 1, 1, 3)).toBe('2026-01-19'); // MLK Day
  });

  it('moves US federal holidays to the observed weekday, across year ends', () => {
    const us2026 = builtinHolidays('us', 2026);
    expect(us2026.find((h) => h.name === 'Independence Day')?.date).toBe('2026-07-03');
    // New Year's Day 2022 was a Saturday: observed on Friday 31 December 2021.
    expect(builtinHolidays('us', 2021).filter((h) => h.name === "New Year's Day").map((h) => h.date)).toEqual(['2021-01-01', '2021-12-31']);
    expect(builtinHolidays('us', 2022).some((h) => h.name === "New Year's Day")).toBe(false);
  });

  it('adds UK substitute days without colliding with other bank holidays', () => {
    const late2027 = builtinHolidays('uk', 2027).filter((h) => h.date >= '2027-12-01');
    expect(late2027.map((h) => [h.date, h.name])).toEqual([
      ['2027-12-25', 'Christmas Day'],
      ['2027-12-26', 'Boxing Day'],
      ['2027-12-27', 'Christmas Day (substitute day)'],
      ['2027-12-28', 'Boxing Day (substitute day)'],
    ]);
    const late2022 = builtinHolidays('uk', 2022).filter((h) => h.date >= '2022-12-01');
    expect(late2022.map((h) => h.date)).toEqual(['2022-12-25', '2022-12-26', '2022-12-27']);
    expect(builtinHolidays('uk', 2026).find((h) => h.name === 'Good Friday')?.date).toBe('2026-04-03');
  });

  it('knows moveable feasts elsewhere and ignores unknown calendars', () => {
    expect(builtinHolidays('de', 2026).find((h) => h.name === 'Pfingstmontag')?.date).toBe('2026-05-25');
    expect(builtinHolidays('ca', 2026).find((h) => h.name === 'Victoria Day')?.date).toBe('2026-05-18');
    expect(builtinHolidays('nowhere', 2026)).toEqual([]);
  });
});

describe('rotation templates', () => {
  const now = at('2026-03-04T12:00:00Z');

  it('follow the sun covers every hour with one region at a time', () => {
    const p = previewTemplate(
      'follow-the-sun',
      {
        timezone: 'UTC',
        participants: [],
        regions: [
          { name: 'APAC', participants: ['kai', 'mei'] },
          { name: 'EMEA', participants: ['ana', 'ben'] },
          { name: 'Americas', participants: ['cy', 'dee'] },
        ],
      },
      now,
    );
    expect(p.coveragePct).toBe(100);
    expect(p.gaps).toEqual([]);
    expect(p.layers.map((l) => l.name)).toEqual(['APAC', 'EMEA', 'Americas']);
    const total = Object.values(p.hours).reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(28 * 24, 0);
    // Each region carries a third of the day.
    const region = (a: string, b: string) => (p.hours[a] ?? 0) + (p.hours[b] ?? 0);
    expect(region('kai', 'mei')).toBeCloseTo(28 * 8, 0);
    expect(region('ana', 'ben')).toBeCloseTo(28 * 8, 0);
    // Weekly handoffs happen at the start of each hub's window: even APAC's 23:00-07:00 window is
    // never split between two people at the turn of the week.
    const built = buildTemplate('follow-the-sun', { timezone: 'UTC', participants: [], regions: [{ name: 'APAC', participants: ['kai', 'mei'] }, { name: 'EMEA', participants: ['ana', 'ben'] }, { name: 'Americas', participants: ['cy', 'dee'] }] }, now);
    const end = new Date(now.getTime() + 21 * 24 * H);
    const shifts = computeSchedule(built, [], now, end).final.filter((sh) => sh.start > now && sh.end < end);
    expect(new Set(shifts.map((sh) => sh.end.getTime() - sh.start.getTime()))).toEqual(new Set([8 * H]));
    expect(() => buildTemplate('follow-the-sun', { timezone: 'UTC', participants: [], regions: [{ name: 'Solo', participants: ['x'] }] }, now)).toThrow(/2 or 3/);
  });

  it('business hours and day/night keep the schedule fully covered', () => {
    for (const id of ['business-hours', 'day-night', 'weekly', 'daily']) {
      const p = previewTemplate(id, { timezone: 'Europe/Berlin', participants: ['ana', 'ben', 'cy', 'dee'], secondary: ['eve', 'fay'] }, now);
      expect([id, p.coveragePct]).toEqual([id, 100]);
    }
    // Without a night group the night rotation is offset, so nobody works the day and the following night.
    const dn = buildTemplate('day-night', { timezone: 'UTC', participants: ['ana', 'ben', 'cy', 'dee'] }, now);
    const c = computeSchedule(dn, [], now, new Date(now.getTime() + 7 * 24 * H));
    expect(c.gaps).toEqual([]);
    // Merged shifts would be 24 hours long if anyone worked a day and the night after it.
    expect(Math.max(...c.final.map((sh) => sh.end.getTime() - sh.start.getTime()))).toBe(12 * H);
  });

  it('anchors rotations at the most recent handoff so they are already running', () => {
    const w = buildTemplate('weekly', { timezone: 'America/New_York', participants: ['ana', 'ben'], handoffTime: '10:00', handoffDay: 1 }, now);
    expect(w.layers[0]!.startAt).toBe('2026-03-02T15:00:00.000Z'); // Monday 10:00 EST
    expect(onCallAt(w, [], now)).toEqual(['ana']);
  });

  it('the shadow template pairs a primary rotation with a shadow layer', () => {
    const t = buildTemplate('shadow', { timezone: 'UTC', participants: ['ana'], secondary: ['tia'] }, now);
    expect(t.layers.map((l) => [l.name, Boolean(l.shadow)])).toEqual([
      ['Primary', false],
      ['Shadow', true],
    ]);
    expect(onCallAt(t, [], now)).toEqual(['ana']);
    expect(shadowsAt(t, now)).toEqual(['tia']);
  });
});

describe('web push encryption (RFC 8291) and VAPID (RFC 8292)', () => {
  // The worked example of RFC 8291 section 5 / appendix A.
  const vector = {
    plaintext: 'When I grow up, I want to be a watermelon',
    asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
    salt: 'DGv6ra1nlYgDCS1FRnbzlw',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  };

  it('reproduces the RFC 8291 test vector byte for byte', () => {
    const body = encryptPushPayload(Buffer.from(vector.plaintext), vector.uaPublic, vector.auth, {
      salt: fromB64url(vector.salt),
      senderPrivateKey: fromB64url(vector.asPrivate),
    });
    expect(b64url(body)).toBe(vector.body);
    expect(decryptPushPayload(fromB64url(vector.body), fromB64url(vector.uaPrivate), vector.auth).toString()).toBe(vector.plaintext);
  });

  it('round-trips a payload with fresh keys and rejects tampering', () => {
    const ua = crypto.createECDH('prime256v1');
    ua.generateKeys();
    const auth = b64url(crypto.randomBytes(16));
    const payload = pushPayloadFor({
      kind: 'alert',
      state: 'triggered',
      title: 'Checkout is down',
      text: 'HTTP 503 from https://shop.example.com',
      shortText: 'Checkout down',
      severity: 'critical',
      url: 'https://opsvorn.example.com/alerts/7',
      ackUrl: 'https://opsvorn.example.com/api/v1/actions/abc',
      alertId: 7,
    });
    expect(payload).toMatchObject({ tag: 'alert-7', ackUrl: 'https://opsvorn.example.com/api/v1/actions/abc', severity: 'critical' });
    const body = encryptPushPayload(Buffer.from(JSON.stringify(payload)), b64url(ua.getPublicKey()), auth);
    expect(JSON.parse(decryptPushPayload(body, ua.getPrivateKey(), auth).toString())).toEqual(payload);
    body[body.length - 1] ^= 1;
    expect(() => decryptPushPayload(body, ua.getPrivateKey(), auth)).toThrow();
    // Resolved alerts carry no acknowledge action.
    expect(pushPayloadFor({ kind: 'alert', state: 'resolved', title: 't', text: '', shortText: 's', severity: 'info', url: 'u', ackUrl: 'a' }).ackUrl).toBeUndefined();
  });

  it('derives stable VAPID keys per secret and signs verifiable ES256 tokens', () => {
    const keys = vapidKeys('secret-one');
    expect(vapidKeys('secret-one').publicKey).toBe(keys.publicKey);
    expect(vapidKeys('secret-two').publicKey).not.toBe(keys.publicKey);
    const point = fromB64url(keys.publicKey);
    expect(point).toHaveLength(65);
    expect(point[0]).toBe(4);

    const jwt = vapidJwt('https://fcm.googleapis.com', 'mailto:oncall@example.com', keys.privateKey, 2_000_000_000);
    const [h, c, sig] = jwt.split('.');
    expect(JSON.parse(fromB64url(h!).toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(fromB64url(c!).toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: 2_000_000_000, sub: 'mailto:oncall@example.com' });
    const publicKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64url(point.subarray(1, 33)), y: b64url(point.subarray(33)) }, format: 'jwk' });
    expect(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, fromB64url(sig!))).toBe(true);

    expect(vapidSubject('https://opsvorn.example.com/app')).toBe('https://opsvorn.example.com');
    expect(vapidSubject('http://localhost:4012')).toBe('mailto:oncall@example.com');
    expect(vapidSubject('http://opsvorn.internal:8080')).toBe('mailto:oncall@opsvorn.internal');
  });
});

describe('burden accounting', () => {
  it('splits hours into business, off-hours, weekend, holiday and night in local time', () => {
    // Friday 2026-01-09 16:00 to Saturday 10:00 in New York (21:00Z to 15:00Z).
    const split = splitHours(at('2026-01-09T21:00:00Z').getTime(), at('2026-01-10T15:00:00Z').getTime(), 'America/New_York');
    expect(split).toEqual({ hours: 18, business: 2, offHours: 16, weekend: 10, holiday: 0, night: 9 });
    const holiday = splitHours(at('2026-01-19T14:00:00Z').getTime(), at('2026-01-19T22:00:00Z').getTime(), 'America/New_York', new Set(['2026-01-19']));
    expect(holiday).toMatchObject({ hours: 8, business: 0, offHours: 8, holiday: 8, weekend: 0 });
  });

  it("scores fairness with Jain's index", () => {
    expect(jain([])).toBeNull();
    expect(jain([0, 0])).toBe(1);
    expect(jain([5, 5, 5])).toBe(1);
    expect(jain([9, 0, 0])).toBeCloseTo(1 / 3);
    expect(jain([2, 1])).toBeCloseTo(0.9);
  });

  it('writes CSV that spreadsheets will not execute', () => {
    expect(csvCell('=HYPERLINK("http://evil")')).toBe(`"'=HYPERLINK(""http://evil"")"`);
    expect(csvCell('+1 555')).toBe("'+1 555");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell(-12.5)).toBe('-12.5');
    expect(csvCell('Smith, Ana')).toBe('"Smith, Ana"');
    expect(csvCell(null)).toBe('');
    const report = {
      rows: [
        {
          userId: 'u',
          name: '=cmd',
          email: 'a@example.com',
          scheduleId: null,
          scheduleName: 'Direct pages',
          hours: 1,
          business: 1,
          offHours: 0,
          weekend: 0,
          holiday: 0,
          night: 0,
          shifts: 1,
          pages: 0,
          nightPages: 0,
          offHoursPages: 0,
          timezone: 'UTC',
          acknowledged: 0,
          mttaSeconds: null,
          score: 0,
        },
      ],
    } as unknown as BurdenReport;
    const csv = burdenCsv(report);
    expect(csv.split('\r\n')[1]).toMatch(/^'=cmd,a@example.com,Direct pages,1,/);
  });
});
