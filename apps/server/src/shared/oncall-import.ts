import type { OverrideType, ScheduleLayer, ScheduleRestriction } from './types';

export type OncallSource = 'pagerduty' | 'datadog' | 'opsgenie' | 'portable';
type Layer = Omit<ScheduleLayer, 'id'>;
type Override = { type: OverrideType; userId: string; replacesUserId?: string; startAt: string; endAt: string };
type Target = { user: string } | { schedule: string };
type Step = { delayMinutes: number; targets: Target[] };
export interface OncallSetup {
  schedules: { name: string; timezone: string; layers: Layer[]; overrides: Override[] }[];
  policies: { name: string; repeat: number; steps: Step[] }[];
  services: { name: string; escalationPolicy: string }[];
}

export interface ImportPerson {
  key: string;
  name: string;
  email: string;
}

export interface OncallPreview {
  token: string;
  coverage: { name: string; onCall: string[]; gaps: number }[];
  members: { id: string; name: string; email: string }[];
}

export interface ImportedSetup {
  schedules: { id: string; name: string }[];
  policies: { id: string; name: string }[];
  services: { id: string; name: string }[];
}

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const invalid = (message: string): never => {
  throw new Error(message);
};
const row = (v: unknown, label: string): Row => (isRow(v) ? v : invalid(`Expected ${label} to be an object.`));
const required = (v: unknown, label: string) => text(v) || invalid(`Missing ${label}.`);
const list = (v: unknown, label: string): unknown[] => (Array.isArray(v) ? v : invalid(`Expected a list of ${label}.`));
const rows = (v: unknown, label: string) => list(v, label).map((r) => row(r, label));
const many = (v: unknown, label: string) => rows(Array.isArray(v) ? v : [v], label);
const integer = (v: unknown, label: string, min = 0) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : invalid(`${label} must be a whole number of at least ${min}.`);
const date = (v: unknown, label: string) => {
  const iso = required(v, label);
  if (!/T.*(?:Z|[+-]\d\d:\d\d)$/.test(iso) || !Number.isFinite(Date.parse(iso))) invalid(`${label} must include an ISO date, time and UTC offset.`);
  return iso;
};
const dayNames = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const day = (v: unknown) => {
  const n = typeof v === 'number' ? v : dayNames.indexOf(text(v).toLowerCase()) + 1;
  return Number.isInteger(n) && n >= 1 && n <= 7 ? n : invalid('Use weekdays from Monday to Sunday (1 to 7).');
};
const allDays = [1, 2, 3, 4, 5, 6, 7];
const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const clock = (v: unknown) => {
  const time = text(v);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d(?::00)?$|^24:00(?::00)?$/.test(time)) invalid('Restriction times must use whole minutes (HH:MM or HH:MM:00).');
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
};

// One provider window may cross several midnights. Opsvorn windows start on ISO weekdays and run at most one day.
function windows(firstDay: number | null, start: number, duration: number): ScheduleRestriction[] {
  if (start >= 1440 || duration < 1 || duration > (firstDay ? 7 : 1) * 1440) invalid('Unsupported time restriction. Check its start, end and duration.');
  if (duration <= 1440) {
    return [{ daysOfWeek: firstDay ? [firstDay] : allDays, startTime: hm(start), endTime: hm((start + duration) % 1440 || 1440) }];
  }
  const parts: ScheduleRestriction[] = [];
  for (let i = 0; duration > 0; i++) {
    const end = Math.min(1440, start + duration);
    parts.push({ daysOfWeek: [((firstDay! - 1 + i) % 7) + 1], startTime: hm(start), endTime: hm(end) });
    duration -= end - start;
    start = 0;
  }
  return parts;
}

function fromTo(start: number, end: number, first?: unknown, last?: unknown) {
  if (first === undefined && last === undefined) return windows(null, start, end > start ? end - start : 1440 + end - start);
  const from = day(first);
  const days = (day(last) - from + 7) % 7;
  return windows(from, start, days * 1440 + end - start);
}

function rotation(type: unknown, length: unknown) {
  if (type !== 'hourly' && type !== 'daily' && type !== 'weekly') return invalid('Only hourly, daily and weekly rotations can be transferred.');
  return { rotationType: type, shiftLength: integer(length, 'Shift length', 1) } as const;
}

function calendarDays(count: number) {
  return count % 7 === 0 ? rotation('weekly', count / 7) : rotation('daily', count);
}

function bounds(anchor: unknown, start: unknown, end: unknown) {
  const startAt = date(anchor ?? start, 'rotation start');
  const effective = date(start ?? startAt, 'effective date');
  if (Date.parse(effective) < Date.parse(startAt)) invalid('Coverage before the first rotation handoff is not supported. Check the effective date.');
  return {
    startAt,
    ...(Date.parse(effective) > Date.parse(startAt) ? { activeFrom: effective } : {}),
    ...(end != null ? { activeUntil: date(end, 'rotation end') } : {}),
  };
}

function indexName(index: Map<string, string>, item: Row, label: string) {
  const name = required(item.name ?? item.summary, `${label} name`);
  const id = text(item.id);
  if (id && index.has(id)) invalid(`Duplicate ${label} ID. Use one detail export per ${label}.`);
  if (id) index.set(id, name);
  return name;
}

function reference(index: Map<string, string>, ref: Row, label: string) {
  const id = text(ref.id);
  const name = text(ref.name ?? ref.summary);
  if (id && !index.has(id)) invalid(`Missing ${label} "${name || id}". Include its detail export in the same import.`);
  return index.get(id) ?? required(name, `${label} reference`);
}

function peopleDirectory() {
  const directory = new Map<string, ImportPerson>();
  const used = new Set<string>();
  function member(value: unknown, referenced = true): string {
    const u = typeof value === 'string' ? { username: value } : row(value, 'user');
    if (u.type && !['user', 'user_reference', 'users'].includes(text(u.type))) invalid('Team, empty and escalation participants cannot be mapped to a single responder.');
    const address = text(u.email ?? u.username);
    const email = address.includes('@') ? address.toLowerCase() : '';
    const key = text(u.id) || email || address || invalid('A participant has no user ID or email to map.');
    const prev = directory.get(key);
    if (prev?.email && email && prev.email !== email) invalid(`Conflicting emails for user "${key}". Check the exported user list.`);
    directory.set(key, { key, name: text(u.name ?? u.summary ?? u.fullName) || prev?.name || key, email: email || prev?.email || '' });
    if (referenced) used.add(key);
    return key;
  }
  return { member, people: () => [...used].map((key) => directory.get(key)!) };
}

type Member = ReturnType<typeof peopleDirectory>['member'];

function replacement(o: Row, member: Member): Override {
  if (o.user === 'none' || (isRow(o.user) && o.user.type === 'none')) invalid('A no-coverage override must be recreated manually.');
  if (rows(o.rotations ?? [], 'override rotations').length) invalid('Rotation-specific overrides cannot be applied to an entire schedule.');
  return { type: 'replace', userId: member(o.user), startAt: date(o.start ?? o.startDate, 'override start'), endAt: date(o.end ?? o.endDate, 'override end') };
}

function attachOverrides(setup: OncallSetup, ids: Map<string, string>, files: Row[], member: Member) {
  for (const file of files) {
    for (const o of rows(file.overrides, 'overrides')) {
      const ref = o.schedule_id ?? o.scheduleId ?? file.schedule_id ?? file.scheduleId;
      const name = ref ? ids.get(text(ref)) : setup.schedules.length === 1 ? setup.schedules[0]!.name : null;
      const dest = setup.schedules.find((s) => s.name === name);
      if (!dest) return invalid('Add schedule_id to the overrides file or import it alongside exactly one schedule.');
      dest.overrides.push(replacement(o, member));
    }
  }
}

function pagerDuty(files: Row[], setup: OncallSetup, member: Member, warnings: Set<string>) {
  const schedules: Row[] = [], policies: Row[] = [], services: Row[] = [], overrides: Row[] = [];
  for (const f of files) {
    if (f.more === true) invalid('The PagerDuty response is paginated. Supply all pages together without the pagination fields.');
    if (f.schedule_layers) schedules.push(f);
    else if (f.escalation_rules) policies.push(f);
    else {
      const fields = ['schedule', 'schedules', 'escalation_policy', 'escalation_policies', 'users', 'services', 'service', 'overrides'];
      if (!fields.some((k) => k in f)) invalid('Expected PagerDuty schedule, user, policy, service or override exports.');
      for (const u of rows(f.users ?? [], 'users')) member(u, false);
      schedules.push(...many(f.schedules ?? f.schedule ?? [], 'schedules'));
      policies.push(...many(f.escalation_policies ?? f.escalation_policy ?? [], 'escalation policies'));
      services.push(...many(f.services ?? f.service ?? [], 'services'));
      if (f.overrides) overrides.push(f);
    }
  }
  const scheduleIds = new Map<string, string>(), policyIds = new Map<string, string>();
  for (const s of schedules) {
    const name = indexName(scheduleIds, s, 'schedule');
    const layers = rows(s.schedule_layers, `${name} schedule_layers (use the schedule detail response)`).map((l, i) => {
      const seconds = integer(l.rotation_turn_length_seconds, 'Rotation length in seconds', 1);
      const restrictions = rows(l.restrictions ?? [], 'restrictions').flatMap((r) => {
        if (r.type !== 'daily_restriction' && r.type !== 'weekly_restriction') invalid('Unknown PagerDuty restriction type.');
        const minutes = integer(r.duration_seconds, 'Restriction duration') / 60;
        return windows(r.type === 'daily_restriction' ? null : day(r.start_day_of_week), clock(r.start_time_of_day), integer(minutes, 'Restriction minutes', 1));
      });
      return {
        name: text(l.name) || `Rotation ${i + 1}`,
        ...bounds(l.rotation_virtual_start, l.start, l.end),
        ...(seconds % 86400 === 0 ? calendarDays(seconds / 86400) : rotation('hourly', seconds / 3600)),
        participants: rows(l.users, 'layer users').map((u) => member(u.user)),
        restrictions,
      };
    });
    if (isRow(s.overrides_subschedule) && rows(s.overrides_subschedule.rendered_schedule_entries ?? [], 'rendered overrides').length) {
      warnings.add('Rendered shifts are not override records. Include the separate overrides export to carry those changes over.');
    }
    setup.schedules.push({ name, timezone: required(s.time_zone, 'time_zone'), layers, overrides: rows(s.overrides ?? [], 'overrides').map((o) => replacement(o, member)) });
  }
  attachOverrides(setup, scheduleIds, overrides, member);
  for (const p of policies) {
    const name = indexName(policyIds, p, 'policy');
    const steps = rows(p.escalation_rules, 'escalation rules').map((r) => {
      const strategy = r.escalation_rule_assignment_strategy ?? r.assignment_strategy;
      if (strategy != null && (isRow(strategy) ? strategy.type : strategy) !== 'assign_to_everyone') {
        invalid(`"${name}" uses rotation between targets. Only notify-everyone rules can be transferred.`);
      }
      const targets = rows(r.targets, 'escalation targets').map((t) => {
        if (t.type === 'user_reference' || t.type === 'user') return { user: member(t) };
        if (t.type === 'schedule_reference' || t.type === 'schedule') return { schedule: reference(scheduleIds, t, 'schedule') };
        return invalid(`Unsupported PagerDuty target in "${name}".`);
      });
      return { delayMinutes: integer(r.escalation_delay_in_minutes, 'Escalation delay', 1), targets };
    });
    setup.policies.push({ name, repeat: integer(p.num_loops ?? 0, 'Number of repeats'), steps });
    for (const s of rows(p.services ?? [], 'services')) {
      const full = services.find((item) => item.id && item.id === s.id);
      if (!full) setup.services.push({ name: required(s.summary ?? s.name, 'service name'), escalationPolicy: name });
      else if (row(full.escalation_policy, 'service policy').id !== p.id) invalid('Conflicting PagerDuty service policies.');
    }
  }
  for (const s of services) {
    if (s.status === 'disabled' || s.status === 'maintenance' || s.status === 'maintenance_window') invalid('Do not import disabled services or services in maintenance.');
    setup.services.push({ name: required(s.name ?? s.summary, 'service name'), escalationPolicy: reference(policyIds, row(s.escalation_policy, 'service policy'), 'policy') });
  }
}

function datadog(files: Row[], setup: OncallSetup, member: Member) {
  const resources = new Map<string, Row>();
  const roots: Row[] = [];
  const key = (v: Row) => `${required(v.type, 'Datadog resource type')}:${required(v.id, 'Datadog resource ID')}`;
  const attrs = (v: Row) => row(v.attributes, `${v.type} attributes`);
  const rel = (v: Row, k: string) => row(row(v.relationships, `${v.type} relationships`)[k], `${k} relationship`).data;
  for (const file of files) {
    const data = many(file.data, 'Datadog data');
    roots.push(...data);
    for (const v of [...data, ...rows(file.included ?? [], 'Datadog included resources')]) {
      if (v.type === 'users') member({ ...row(v.attributes ?? {}, 'user attributes'), id: v.id }, false);
      const old = resources.get(key(v));
      if (old?.relationships && v.relationships && JSON.stringify(old.relationships) !== JSON.stringify(v.relationships)) invalid(`Conflicting Datadog references for ${key(v)}.`);
      resources.set(key(v), { ...old, ...v });
    }
  }
  const lookup = (ref: Row, type: string) => {
    if (ref.type !== type) invalid(`Expected a Datadog ${type} reference.`);
    return resources.get(key(ref)) ?? invalid(`Missing Datadog ${type}. Include layers, members and users or policy steps and targets in the API response.`);
  };
  const linked = (v: Row, k: string) => rows(rel(v, k), k).map((ref) => lookup(ref, k));
  const user = (v: Row, k = 'user') => member(row(rel(v, k), 'user reference'));
  const scheduleIds = new Map<string, string>();
  for (const s of roots.filter((v) => v.type === 'schedules')) {
    const a = attrs(s);
    if (a.max_responders != null && a.max_responders !== 1) invalid('Multi-responder Datadog schedules require separate parallel schedules.');
    const name = indexName(scheduleIds, { id: s.id, name: a.name }, 'schedule');
    const layers = linked(s, 'layers').map((l, i) => {
      const attr = attrs(l);
      const interval = row(attr.interval, 'layer interval');
      const days = integer(interval.days ?? 0, 'Rotation days'), seconds = integer(interval.seconds ?? 0, 'Rotation seconds');
      if (days && seconds) invalid('Mixed calendar-day and elapsed-second intervals cannot be transferred without changing DST behavior.');
      return {
        name: text(attr.name) || `Rotation ${i + 1}`,
        ...bounds(attr.rotation_start, attr.effective_date, attr.end_date),
        ...(days ? calendarDays(days) : rotation('hourly', seconds / 3600)),
        participants: linked(l, 'members').map((m) => user(m)),
        restrictions: rows(attr.restrictions ?? [], 'restrictions').flatMap((r) => fromTo(clock(r.start_time), clock(r.end_time), day(r.start_day), day(r.end_day))),
      };
    });
    setup.schedules.push({ name, timezone: required(a.time_zone, 'time_zone'), layers, overrides: [] });
  }
  for (const v of roots) {
    if (v.type === 'schedules' || v.type === 'users') continue;
    const a = attrs(v);
    if (v.type === 'overrides') {
      if (a.inactive === true) continue;
      const name = reference(scheduleIds, row(rel(v, 'schedule'), 'schedule reference'), 'schedule');
      const replaces = row(v.relationships, 'relationships').overridden_user;
      setup.schedules.find((s) => s.name === name)!.overrides.push({
        type: 'replace', userId: user(v), ...(isRow(replaces) && replaces.data ? { replacesUserId: user(v, 'overridden_user') } : {}),
        startAt: date(a.start, 'override start'), endAt: date(a.end, 'override end'),
      });
      continue;
    }
    if (v.type !== 'policies') invalid('Use Datadog On-Call schedule, policy or override responses.');
    const name = required(a.name, 'policy name');
    if (a.resolve_page_on_policy_end) invalid(`"${name}" auto-resolves at the end. Opsvorn keeps unanswered alerts open.`);
    const repeat = integer(a.retries ?? 0, 'Policy retries');
    const steps = linked(v, 'steps').map((s, i, all) => {
      const attr = attrs(s);
      if (attr.assignment && attr.assignment !== 'default') invalid(`"${name}" uses an unsupported assignment strategy.`);
      const targets = rows(rel(s, 'targets'), 'targets').map((t) => {
        if (t.type === 'users') return { user: member(t) };
        if (t.type === 'schedule_target') {
          const target = lookup(t, 'schedule_target');
          if (attrs(target).position !== 'current') invalid('Only the current on-call responder can be transferred.');
          t = row(rel(target, 'schedule'), 'schedule');
        }
        if (t.type !== 'schedules') return invalid('Datadog team and agent targets must be replaced with explicit users or schedules.');
        return { schedule: reference(scheduleIds, t, 'schedule') };
      });
      const seconds = attr.escalate_after_seconds;
      const final = !repeat && i === all.length - 1;
      const delayMinutes = final && (seconds == null || seconds === 0) ? 1 : integer(integer(seconds, 'Escalation seconds') / 60, 'Escalation minutes', 1);
      return { delayMinutes, targets };
    });
    setup.policies.push({ name, repeat, steps });
  }
}

// Opsgenie pages overlapping rotations together, while Opsvorn's last layer wins.
function checkOpsgenieOverlap(name: string, layers: Layer[]) {
  const spans = layers.map((l) => {
    const ranges = l.restrictions?.length ? l.restrictions : windows(null, 0, 1440);
    return ranges.flatMap((r) => r.daysOfWeek.flatMap((d) => {
      const start = (d - 1) * 1440 + clock(r.startTime);
      let end = (d - 1) * 1440 + clock(r.endTime);
      if (end <= start) end += 1440;
      return end > 10080 ? [{ start, end: 10080 }, { start: 0, end: end - 10080 }] : [{ start, end }];
    }));
  });
  const end = (l: Layer) => l.activeUntil ? Date.parse(l.activeUntil) : Infinity;
  for (const [i, current] of layers.entries()) {
    for (let j = 0; j < i; j++) {
      const other = layers[j]!;
      if (end(current) <= Date.parse(other.startAt) || end(other) <= Date.parse(current.startAt)) continue;
      if (spans[i]!.some((a) => spans[j]!.some((b) => a.start < b.end && b.start < a.end))) {
        invalid(`"${name}" has overlapping Opsgenie rotations. Import them as separate schedules and target both in the same step.`);
      }
    }
  }
}

function opsgenie(files: Row[], setup: OncallSetup, member: Member) {
  const items: Row[] = [], overrides: Row[] = [];
  for (const f of files) {
    if (isRow(f.paging) && f.paging.next) invalid('Include every page of the Opsgenie export, without pagination fields.');
    const bundle = f.schedules || f.escalations || (f.overrides && !f.timezone);
    const data = f.data ?? (bundle ? [...rows(f.schedules ?? [], 'schedules'), ...rows(f.escalations ?? [], 'escalations')] : f);
    for (const item of many(data, 'Opsgenie data')) {
      if ((item.rotations && item.timezone) || item.rules) items.push(item);
      else if (item.user && item.startDate && item.endDate) overrides.push({ scheduleId: f.scheduleId ?? f.schedule_id, overrides: [item] });
      else if (item.username) member(item, false);
      else invalid('Supply Opsgenie schedule details with rotations, escalation rules, users or schedule overrides.');
    }
    if (f.overrides && !f.timezone) overrides.push(f);
  }
  const scheduleIds = new Map<string, string>();
  for (const s of items.filter((v) => v.rotations)) {
    const name = indexName(scheduleIds, s, 'schedule');
    if (s.enabled === false) invalid(`"${name}" is disabled. Remove it from the import.`);
    const layers = rows(s.rotations, 'rotations').map((l, i) => {
      const restrictions: ScheduleRestriction[] = [];
      if (l.timeRestriction != null) {
        const limit = row(l.timeRestriction, 'time restriction');
        const weekly = limit.type === 'weekday-and-time-of-day';
        if (!weekly && limit.type !== 'time-of-day') invalid('Unsupported Opsgenie restriction type.');
        for (const r of rows(limit.restrictions, 'time restrictions')) {
          const time = (h: unknown, m: unknown) => clock(`${String(integer(h, 'Hours')).padStart(2, '0')}:${String(integer(m ?? 0, 'Minutes')).padStart(2, '0')}`);
          restrictions.push(...fromTo(time(r.startHour, r.startMin), time(r.endHour, r.endMin), weekly ? day(r.startDay) : undefined, weekly ? day(r.endDay) : undefined));
        }
        if (!restrictions.length) invalid('Empty Opsgenie time restriction.');
      }
      return {
        name: text(l.name) || `Rotation ${i + 1}`, ...bounds(l.startDate, l.startDate, l.endDate), ...rotation(l.type, l.length ?? 1),
        participants: rows(l.participants, 'rotation participants').map((p) => member(p)), restrictions,
      };
    });
    if (layers.length > 20 || layers.some((layer) => layer.restrictions.length > 20)) invalid('Use at most 20 rotations and 20 time restrictions per rotation.');
    if (layers.length > 1) checkOpsgenieOverlap(name, layers);
    setup.schedules.push({ name, timezone: required(s.timezone, 'time zone'), layers, overrides: rows(s.overrides ?? [], 'overrides').map((o) => replacement(o, member)) });
  }
  attachOverrides(setup, scheduleIds, overrides, member);
  for (const p of items.filter((v) => v.rules)) {
    const name = required(p.name, 'escalation name');
    const repeat = row(p.repeat ?? {}, 'repeat settings');
    if (repeat.resetRecipientStates || repeat.closeAlertAfterAll) invalid(`"${name}" resets acknowledgments or closes alerts automatically. These settings are not supported.`);
    const wait = integer(repeat.waitInterval ?? 0, 'Repeat interval');
    const groups = new Map<number, Target[]>();
    for (const rule of rows(p.rules, 'escalation rules')) {
      if ((rule.condition ?? 'if-not-acked') !== 'if-not-acked' || (rule.notifyType ?? 'default') !== 'default') {
        invalid('Only unacknowledged alerts and current responders can be transferred.');
      }
      const delay = row(rule.delay, 'rule delay');
      if (delay.timeUnit && delay.timeUnit !== 'minutes') invalid('Opsgenie rule delays must be in minutes.');
      const at = integer(delay.timeAmount, 'Rule offset');
      const target = row(rule.recipient, 'rule recipient');
      const group = groups.get(at) ?? [];
      if (target.type === 'user') group.push({ user: member(target) });
      else if (target.type === 'schedule') group.push({ schedule: reference(scheduleIds, target, 'schedule') });
      else invalid('Replace team targets with explicit users or schedules.');
      groups.set(at, group);
    }
    if (!groups.has(0)) invalid(`"${name}" must notify someone immediately. Delayed initial pages cannot be transferred.`);
    const steps = [...groups.keys()].sort((a, b) => a - b).map((at, i, times) => ({
      delayMinutes: i + 1 < times.length ? times[i + 1]! - at : wait || 1,
      targets: groups.get(at)!,
    }));
    setup.policies.push({ name, repeat: wait ? integer(repeat.count ?? 1, 'Repeat count', 1) : 0, steps });
  }
}

function portable(files: Row[], setup: OncallSetup, member: Member) {
  const only = (r: Row, keys: string[]) => {
    if (Object.keys(r).some((k) => !keys.includes(k))) invalid(`Unexpected field in portable JSON. Allowed fields here: ${keys.join(', ')}.`);
  };
  const person = (v: unknown) => member(required(v, 'person reference'));
  for (const f of files) {
    only(f, ['schedules', 'policies', 'services']);
    for (const s of rows(f.schedules ?? [], 'schedules')) {
      only(s, ['name', 'timezone', 'layers', 'overrides']);
      const layers = rows(s.layers, 'layers').map((l, i) => {
        only(l, ['name', 'startAt', 'activeFrom', 'activeUntil', 'rotationType', 'shiftLength', 'participants', 'restrictions']);
        const restrictions = rows(l.restrictions ?? [], 'restrictions').map((r) => {
          only(r, ['daysOfWeek', 'startTime', 'endTime']);
          return { daysOfWeek: list(r.daysOfWeek, 'days').map(day), startTime: hm(clock(r.startTime)), endTime: hm(clock(r.endTime)) };
        });
        return {
          name: text(l.name) || `Rotation ${i + 1}`, ...rotation(l.rotationType, l.shiftLength ?? 1), ...bounds(l.startAt, l.activeFrom, l.activeUntil),
          participants: list(l.participants, 'participants').map(person), restrictions,
        };
      });
      const overrides = rows(s.overrides ?? [], 'overrides').map((o): Override => {
        only(o, ['user', 'replaces', 'type', 'startAt', 'endAt']);
        if (o.type !== 'add' && o.type !== 'remove' && o.type !== 'replace') return invalid('Override type must be add, remove or replace.');
        return {
          type: o.type, userId: person(o.user), ...(o.replaces != null ? { replacesUserId: person(o.replaces) } : {}),
          startAt: date(o.startAt, 'override start'), endAt: date(o.endAt, 'override end'),
        };
      });
      setup.schedules.push({ name: required(s.name, 'schedule name'), timezone: required(s.timezone, 'time zone'), layers, overrides });
    }
    for (const p of rows(f.policies ?? [], 'policies')) {
      only(p, ['name', 'repeat', 'steps']);
      const steps = rows(p.steps, 'steps').map((s) => {
        only(s, ['delayMinutes', 'targets']);
        const targets = rows(s.targets, 'targets').map((t) => {
          only(t, ['user' in t ? 'user' : 'schedule']);
          return 'user' in t ? { user: person(t.user) } : { schedule: required(t.schedule, 'schedule reference') };
        });
        return { delayMinutes: integer(s.delayMinutes, 'Delay in minutes', 1), targets };
      });
      setup.policies.push({ name: required(p.name, 'policy name'), repeat: integer(p.repeat ?? 0, 'Repeat count'), steps });
    }
    for (const s of rows(f.services ?? [], 'services')) {
      only(s, ['name', 'escalationPolicy']);
      setup.services.push({ name: required(s.name, 'service name'), escalationPolicy: required(s.escalationPolicy, 'policy reference') });
    }
  }
}

/** Parse exports in the browser. Only the allowlisted setup with local user IDs crosses the network. */
export function convertOncall(source: OncallSource, documents: unknown[]) {
  const files = documents.flatMap((doc) => many(doc, 'JSON document'));
  const setup: OncallSetup = { schedules: [], policies: [], services: [] };
  const warnings = new Set<string>();
  const { member, people } = peopleDirectory();
  if (source === 'pagerduty') pagerDuty(files, setup, member, warnings);
  else if (source === 'datadog') datadog(files, setup, member);
  else if (source === 'opsgenie') opsgenie(files, setup, member);
  else portable(files, setup, member);
  if (!setup.schedules.length && !setup.policies.length) invalid('Include at least one schedule or escalation policy with its details.');
  if (source !== 'portable') warnings.add('Only the items below transfer. Team ownership, contact details, routing rules, integrations and credentials stay behind.');
  return { setup, people: people(), warnings: [...warnings] };
}

export function matchResponders(people: ImportPerson[], members: { id: string; email: string }[]) {
  const emails = new Map<string, string>();
  for (const u of members) {
    const key = u.email.trim().toLowerCase();
    emails.set(key, emails.has(key) ? '' : u.id);
  }
  return new Map(people.map((p) => [p.key, (p.email && emails.get(p.email)) || '']));
}

export function mapResponders(setup: OncallSetup, mapping: Map<string, string>): OncallSetup {
  const resolve = (key: string) => mapping.get(key) || invalid('Match every responder before previewing.');
  return {
    schedules: setup.schedules.map((s) => ({
      ...s,
      layers: s.layers.map((l) => ({ ...l, participants: l.participants.map(resolve) })),
      overrides: s.overrides.map((o) => ({ ...o, userId: resolve(o.userId), ...(o.replacesUserId ? { replacesUserId: resolve(o.replacesUserId) } : {}) })),
    })),
    policies: setup.policies.map((p) => ({
      ...p,
      steps: p.steps.map((s) => ({ ...s, targets: s.targets.map((t) => ('user' in t ? { user: resolve(t.user) } : t)) })),
    })),
    services: setup.services,
  };
}
