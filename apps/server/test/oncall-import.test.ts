import { describe, expect, it } from 'vitest';
import { computeSchedule } from '../src/engine/oncall';
import { convertOncall, mapResponders, matchResponders } from '../src/shared/oncall-import';

const start = '2026-03-07T14:00:00Z';
const link = (type: string, id: string) => ({ type, id });
const user = (id: string) => link('users', id);

describe('on-call exports', () => {
  it('preserves Datadog relationship order, separate coverage bounds, DST and multi-day windows', () => {
    const schedule = link('schedules', 'schedule');
    const layer = link('layers', 'primary');
    const members = ['one', 'two'].map((id) => ({ ...link('members', id), relationships: { user: { data: user(id) } } }));
    const { setup, people } = convertOncall('datadog', [
      {
        data: { ...schedule, attributes: { name: 'Retail', time_zone: 'America/New_York' }, relationships: { layers: { data: [layer] } } },
        included: [
          { ...layer, attributes: {
            interval: { days: 1 }, rotation_start: start, effective_date: '2026-03-07T15:00:00Z', end_date: '2026-03-08T19:00:00Z',
            restrictions: [{ start_day: 'saturday', start_time: '09:00:00', end_day: 'monday', end_time: '10:00:00' }],
          }, relationships: { members: { data: [link('members', 'two'), link('members', 'one')] } } },
          ...members, { ...user('two'), attributes: { email: 'B@example.com' } },
        ],
      },
      { data: [{ type: 'overrides', id: 'cover', attributes: { start, end: '2026-03-07T16:00:00Z' }, relationships: {
        schedule: { data: schedule }, user: { data: user('one') }, overridden_user: { data: user('two') },
      } }] },
      {
        data: { type: 'policies', id: 'policy', attributes: { name: 'Backup', retries: 1 }, relationships: { steps: { data: [link('steps', 'first')] } } },
        included: [{ ...link('steps', 'first'), attributes: { assignment: 'default', escalate_after_seconds: 300 }, relationships: { targets: { data: [schedule, user('one')] } } }],
      },
    ]);
    expect(people.map((p) => p.key)).toEqual(['two', 'one']);
    expect(people[0]!.email).toBe('b@example.com');
    const s = setup.schedules[0]!;
    expect(s.overrides[0]).toMatchObject({ type: 'replace', userId: 'one', replacesUserId: 'two' });
    expect(setup.policies[0]).toMatchObject({ repeat: 1, steps: [{ delayMinutes: 5, targets: [{ schedule: 'Retail' }, { user: 'one' }] }] });
    const shifts = computeSchedule({ ...s, layers: s.layers.map((l) => ({ ...l, id: 'test' })) }, [], new Date(start), new Date('2026-03-09T12:00:00Z'));
    expect(shifts.final).toEqual([
      { userId: 'two', start: new Date('2026-03-07T15:00:00Z'), end: new Date('2026-03-08T13:00:00Z') },
      { userId: 'one', start: new Date('2026-03-08T13:00:00Z'), end: new Date('2026-03-08T19:00:00Z') },
    ]);
  });

  it('groups simultaneous Opsgenie responders and converts absolute offsets to step delays, including repeat waits', () => {
    const who = (username: string) => ({ type: 'user', username });
    const rotation = { startDate: start, type: 'hourly', length: 8, participants: [who('first@example.com')],
      timeRestriction: { type: 'time-of-day', restrictions: [{ startHour: 22, endHour: 6, endMin: 30 }] } };
    const data = { id: 'night', name: 'Night', enabled: true, timezone: 'Europe/London', rotations: [rotation] };
    const rule = (timeAmount: number, recipient: object) => ({ recipient, delay: { timeAmount, timeUnit: 'minutes' }, condition: 'if-not-acked' });
    const rules = [rule(0, { type: 'schedule', id: 'night' }), rule(15, who('last')), rule(5, who('second')), rule(5, who('third'))];
    const { setup } = convertOncall('opsgenie', [{ data }, { data: { name: 'Urgent', rules, repeat: { count: 2, waitInterval: 30 } } }]);
    expect(setup.schedules[0]!.layers[0]).toMatchObject({ rotationType: 'hourly', shiftLength: 8, restrictions: [{ startTime: '22:00', endTime: '06:30' }] });
    expect(setup.policies[0]).toMatchObject({ repeat: 2, steps: [
      { delayMinutes: 5, targets: [{ schedule: 'Night' }] },
      { delayMinutes: 10, targets: [{ user: 'second' }, { user: 'third' }] },
      { delayMinutes: 30, targets: [{ user: 'last' }] },
    ] });
    expect(() => convertOncall('opsgenie', [{ data: { ...data, rotations: [rotation, rotation] } }])).toThrow(/overlapping/);
    const handoff = '2026-03-10T14:00:00Z';
    const historical = convertOncall('opsgenie', [
      { data: { ...data, rotations: [{ ...rotation, endDate: handoff }, { ...rotation, startDate: handoff }] } },
      { scheduleId: 'night', overrides: [{ user: who('backup'), startDate: start, endDate: handoff }] },
    ]);
    expect(historical.setup.schedules[0]).toMatchObject({ layers: [{ activeUntil: handoff }, { startAt: handoff }], overrides: [{ userId: 'backup' }] });
    expect(() => convertOncall('opsgenie', [{ data: { name: 'Delayed', rules: rules.slice(1) } }])).toThrow(/immediately/);
  });

  it('carries PagerDuty weekly windows through Sunday midnight without advancing the rotation', () => {
    const layer = {
      start, rotation_virtual_start: start, rotation_turn_length_seconds: 86400, users: [{ user: { id: 'one' } }],
      restrictions: [{ type: 'weekly_restriction', start_day_of_week: 7, start_time_of_day: '22:30:00', duration_seconds: 27 * 3600 }],
    };
    const { setup } = convertOncall('pagerduty', [{ schedule: { name: 'Weekend', time_zone: 'UTC', schedule_layers: [layer] } }]);
    expect(setup.schedules[0]!.layers[0]!.restrictions).toEqual([
      { daysOfWeek: [7], startTime: '22:30', endTime: '24:00' },
      { daysOfWeek: [1], startTime: '00:00', endTime: '24:00' },
      { daysOfWeek: [2], startTime: '00:00', endTime: '01:30' },
    ]);
  });

  it('does not guess ambiguous people or approximate unsupported policies', () => {
    const { setup, people } = convertOncall('portable', [{ policies: [{ name: 'Example', steps: [{ delayMinutes: 1, targets: [{ user: 'P@example.com' }] }] }] }]);
    const matches = matchResponders(people, [{ id: 'one', email: 'p@example.com' }, { id: 'two', email: 'P@example.com' }]);
    expect(() => mapResponders(setup, matches)).toThrow(/Match every/);
    expect(mapResponders(setup, matches.set('p@example.com', 'two')).policies[0]!.steps[0]!.targets).toEqual([{ user: 'two' }]);
    expect(() => convertOncall('pagerduty', [{ escalation_policy: { name: 'Pool', escalation_rules: [{ escalation_rule_assignment_strategy: { type: 'round_robin' } }] } }])).toThrow(/rotation between targets/);
    expect(() => convertOncall('datadog', [{ data: { type: 'policies', id: 'p', attributes: { name: 'Dispatch', resolve_page_on_policy_end: true } } }])).toThrow(/auto-resolves/);
    expect(() => convertOncall('portable', [{ schedules: [], credentials: 'not accepted' }])).toThrow(/Unexpected field/);
  });
});
