import { describe, expect, it } from 'vitest';
import { nextOccurrence, validateCron, windowActiveUntil, type WindowLike } from '../src/engine/maintenance';

const w = (over: Partial<WindowLike> = {}): WindowLike => ({
  strategy: 'manual',
  active: true,
  startsAt: null,
  endsAt: null,
  cron: null,
  durationMinutes: null,
  timezone: 'UTC',
  ...over,
});
// Sunday 2026-01-11 03:00 in New York (EST, UTC-5).
const now = new Date('2026-01-11T08:00:00Z');
const iso = (d: Date | null) => d?.toISOString() ?? null;

describe('maintenance windows', () => {
  it('keeps manual windows active until ended', () => {
    expect(windowActiveUntil(w(), now)).not.toBeNull();
    expect(windowActiveUntil(w({ active: false }), now)).toBeNull();
    expect(windowActiveUntil(w({ endsAt: new Date('2026-01-11T07:00:00Z') }), now)).toBeNull();
    expect(iso(windowActiveUntil(w({ endsAt: new Date('2026-01-11T09:00:00Z') }), now))).toBe('2026-01-11T09:00:00.000Z');
  });

  it('covers [startsAt, endsAt) for one-off windows', () => {
    const once = w({ strategy: 'once', startsAt: new Date('2026-01-11T07:00:00Z'), endsAt: new Date('2026-01-11T09:00:00Z') });
    expect(iso(windowActiveUntil(once, now))).toBe('2026-01-11T09:00:00.000Z');
    expect(windowActiveUntil(once, new Date('2026-01-11T06:59:59Z'))).toBeNull();
    expect(windowActiveUntil(once, new Date('2026-01-11T09:00:00Z'))).toBeNull();
  });

  it('evaluates recurring cron windows in the window time zone', () => {
    const weekly = w({ strategy: 'recurring', cron: '0 2 * * 0', durationMinutes: 120, timezone: 'America/New_York' });
    expect(iso(windowActiveUntil(weekly, new Date('2026-01-11T07:00:00Z')))).toBe('2026-01-11T09:00:00.000Z');
    expect(iso(windowActiveUntil(weekly, now))).toBe('2026-01-11T09:00:00.000Z');
    expect(windowActiveUntil(weekly, new Date('2026-01-11T09:00:00Z'))).toBeNull();
    expect(windowActiveUntil(weekly, new Date('2026-01-14T08:00:00Z'))).toBeNull();
    expect(windowActiveUntil({ ...weekly, timezone: 'UTC' }, now)).toBeNull();
    expect(windowActiveUntil({ ...weekly, startsAt: new Date('2026-02-01T00:00:00Z') }, now)).toBeNull();
    expect(windowActiveUntil({ ...weekly, cron: 'not a cron' }, now)).toBeNull();
  });

  it('computes the next occurrence', () => {
    const weekly = w({ strategy: 'recurring', cron: '0 2 * * 0', durationMinutes: 120, timezone: 'America/New_York' });
    expect(iso(nextOccurrence(weekly, now))).toBe('2026-01-18T07:00:00.000Z');
    expect(iso(nextOccurrence({ ...weekly, startsAt: new Date('2026-01-31T00:00:00Z') }, now))).toBe('2026-02-01T07:00:00.000Z');
    expect(iso(nextOccurrence({ ...weekly, startsAt: new Date('2026-01-25T07:00:00Z') }, now))).toBe('2026-01-25T07:00:00.000Z');
    expect(nextOccurrence({ ...weekly, endsAt: new Date('2026-01-18T07:00:00Z') }, now)).toBeNull();
    expect(iso(nextOccurrence(w({ strategy: 'once', startsAt: new Date('2026-02-01T00:00:00Z') }), now))).toBe('2026-02-01T00:00:00.000Z');
    expect(nextOccurrence(w(), now)).toBeNull();
  });

  it('validates cron expressions', () => {
    expect(validateCron('*/15 9-17 * * 1-5')).toBeNull();
    expect(validateCron('61 * * * *')).toEqual(expect.any(String));
  });
});
