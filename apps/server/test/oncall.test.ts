import { describe, expect, it } from 'vitest';
import { computeSchedule, mergeIntervals, onCallAt, restrictionWindows, type OverrideInput } from '../src/engine/oncall';
import type { ScheduleLayer } from '../src/shared/types';

const layer = (over: Partial<ScheduleLayer> = {}): ScheduleLayer => ({
  id: 'primary',
  name: 'Primary',
  rotationType: 'weekly',
  shiftLength: 1,
  startAt: '2026-01-05T09:00:00',
  participants: ['ana', 'ben', 'cy'],
  ...over,
});
const at = (iso: string) => new Date(iso);
const rows = (shifts: Array<{ userId: string; start: Date; end: Date }>) =>
  shifts.map((s) => [s.userId, s.start.toISOString(), s.end.toISOString()]);

describe('rotations', () => {
  it('rotates weekly through participants at the local handoff time', () => {
    const s = { timezone: 'America/New_York', layers: [layer()] };
    expect(onCallAt(s, [], at('2026-01-05T15:00:00Z'))).toEqual(['ana']);
    expect(onCallAt(s, [], at('2026-01-12T13:59:00Z'))).toEqual(['ana']); // 08:59 New York
    expect(onCallAt(s, [], at('2026-01-12T14:00:00Z'))).toEqual(['ben']);
    expect(onCallAt(s, [], at('2026-01-19T15:00:00Z'))).toEqual(['cy']);
    expect(onCallAt(s, [], at('2026-01-26T15:00:00Z'))).toEqual(['ana']);
  });

  it('has nobody on call before the rotation starts', () => {
    const s = { timezone: 'UTC', layers: [layer({ startAt: '2026-02-01T00:00:00' })] };
    expect(onCallAt(s, [], at('2026-01-31T12:00:00Z'))).toEqual([]);
  });

  it('supports multi-unit shift lengths', () => {
    const s = {
      timezone: 'UTC',
      layers: [layer({ rotationType: 'hourly', shiftLength: 12, startAt: '2026-01-01T08:00:00', participants: ['day', 'night'] })],
    };
    expect(onCallAt(s, [], at('2026-01-01T09:00:00Z'))).toEqual(['day']);
    expect(onCallAt(s, [], at('2026-01-01T21:00:00Z'))).toEqual(['night']);
    expect(onCallAt(s, [], at('2026-01-02T08:00:00Z'))).toEqual(['day']);
  });

  it('keeps handoffs at the same wall-clock time across a DST change', () => {
    // US DST starts Sunday 2026-03-08, so 09:00 New York moves from 14:00Z to 13:00Z.
    const s = {
      timezone: 'America/New_York',
      layers: [layer({ rotationType: 'daily', startAt: '2026-03-06T09:00:00', participants: ['ana', 'ben'] })],
    };
    const { final } = computeSchedule(s, [], at('2026-03-07T00:00:00Z'), at('2026-03-10T00:00:00Z'));
    expect(rows(final)).toEqual([
      ['ana', '2026-03-07T00:00:00.000Z', '2026-03-07T14:00:00.000Z'],
      ['ben', '2026-03-07T14:00:00.000Z', '2026-03-08T13:00:00.000Z'], // a 23-hour shift
      ['ana', '2026-03-08T13:00:00.000Z', '2026-03-09T13:00:00.000Z'],
      ['ben', '2026-03-09T13:00:00.000Z', '2026-03-10T00:00:00.000Z'],
    ]);
    expect(onCallAt(s, [], at('2026-03-09T13:30:00Z'))).toEqual(['ben']);
  });

  it('merges consecutive shifts of the same person', () => {
    const s = { timezone: 'UTC', layers: [layer({ rotationType: 'daily', participants: ['solo'], startAt: '2026-01-01T00:00:00' })] };
    const { layers, final } = computeSchedule(s, [], at('2026-01-02T00:00:00Z'), at('2026-01-05T00:00:00Z'));
    expect(layers[0]!.shifts).toHaveLength(3);
    expect(rows(final)).toEqual([['solo', '2026-01-02T00:00:00.000Z', '2026-01-05T00:00:00.000Z']]);
  });
});

describe('restrictions and layer precedence', () => {
  const base = layer({ id: 'base', name: '24/7', participants: ['night'], startAt: '2026-01-01T00:00:00' });
  const business = layer({
    id: 'business',
    name: 'Business hours',
    rotationType: 'daily',
    participants: ['day'],
    startAt: '2026-01-01T00:00:00',
    restrictions: [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }],
  });
  const s = { timezone: 'Europe/London', layers: [base, business] };

  it('lets a higher layer win only inside its restriction windows', () => {
    expect(onCallAt(s, [], at('2026-01-07T10:00:00Z'))).toEqual(['day']); // Wednesday morning
    expect(onCallAt(s, [], at('2026-01-07T18:00:00Z'))).toEqual(['night']); // Wednesday evening
    expect(onCallAt(s, [], at('2026-01-10T10:00:00Z'))).toEqual(['night']); // Saturday
  });

  it('handles restriction windows that span midnight', () => {
    const overnight = {
      timezone: 'UTC',
      layers: [layer({ participants: ['owl'], startAt: '2026-01-01T00:00:00', restrictions: [{ daysOfWeek: [], startTime: '22:00', endTime: '06:00' }] })],
    };
    expect(onCallAt(overnight, [], at('2026-01-07T23:00:00Z'))).toEqual(['owl']);
    expect(onCallAt(overnight, [], at('2026-01-08T05:59:00Z'))).toEqual(['owl']);
    expect(onCallAt(overnight, [], at('2026-01-08T12:00:00Z'))).toEqual([]);
  });

  it('expands restriction windows in local time across DST', () => {
    const windows = restrictionWindows(
      [{ daysOfWeek: [1], startTime: '09:00', endTime: '17:00' }],
      'America/New_York',
      Date.parse('2026-03-01T00:00:00Z'),
      Date.parse('2026-03-17T00:00:00Z'),
    );
    expect(windows.map((w) => new Date(w.start).toISOString())).toEqual([
      '2026-03-02T14:00:00.000Z',
      '2026-03-09T13:00:00.000Z',
      '2026-03-16T13:00:00.000Z',
    ]);
  });

  it('merges overlapping and touching intervals', () => {
    expect(mergeIntervals([{ start: 10, end: 12 }, { start: 0, end: 5 }, { start: 3, end: 8 }, { start: 8, end: 9 }])).toEqual([
      { start: 0, end: 9 },
      { start: 10, end: 12 },
    ]);
  });
});

describe('overrides', () => {
  const s = { timezone: 'UTC', layers: [layer({ participants: ['ana'], startAt: '2026-01-01T00:00:00' })] };
  const o = (type: string, userId: string, replacesUserId: string | null = null): OverrideInput => ({
    type,
    userId,
    replacesUserId,
    startAt: at('2026-01-10T00:00:00Z'),
    endAt: at('2026-01-11T00:00:00Z'),
  });
  const noon = at('2026-01-10T12:00:00Z');

  it('replace swaps out a specific person', () => {
    expect(onCallAt(s, [o('replace', 'ben', 'ana')], noon)).toEqual(['ben']);
  });

  it('replace without a target takes over the shift', () => {
    expect(onCallAt(s, [o('add', 'cy'), o('replace', 'ben')], noon).sort()).toEqual(['ben', 'cy']);
  });

  it('add puts someone on call alongside the rotation', () => {
    expect(onCallAt(s, [o('add', 'ben')], noon).sort()).toEqual(['ana', 'ben']);
  });

  it('remove takes someone off call', () => {
    expect(onCallAt(s, [o('remove', 'ana')], noon)).toEqual([]);
  });

  it('only applies inside the override window and splits shifts at its edges', () => {
    expect(onCallAt(s, [o('replace', 'ben', 'ana')], at('2026-01-11T00:00:00Z'))).toEqual(['ana']);
    const { final } = computeSchedule(s, [o('replace', 'ben', 'ana')], at('2026-01-09T00:00:00Z'), at('2026-01-12T00:00:00Z'));
    expect(rows(final)).toEqual([
      ['ana', '2026-01-09T00:00:00.000Z', '2026-01-10T00:00:00.000Z'],
      ['ben', '2026-01-10T00:00:00.000Z', '2026-01-11T00:00:00.000Z'],
      ['ana', '2026-01-11T00:00:00.000Z', '2026-01-12T00:00:00.000Z'],
    ]);
  });
});
