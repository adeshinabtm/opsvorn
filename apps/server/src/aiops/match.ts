// Event correlation without the database: which alerts belong together, which of them page, what a rule
// would have done to past alerts, and which alerts usually fire together.
import { asText, fieldValue, matchRule, summaryTokens, type EvalAlert } from '../paging/conditions';
import { sha256 } from '../lib/crypto';
import { NEVER_CORRELATED, type CorrelationMember, type CorrelationPatternStats, type CorrelationPreview, type CorrelationRuleInput } from '../shared/correlation';

const MINUTE = 60_000;
const DAY = 86_400_000;
/** A group stops growing after this long, however steadily alerts keep coming. */
export const MAX_GROUP_MS = DAY;
/** How far apart alerts of one pattern may be. */
export const TOGETHER_MS = 10 * MINUTE;

export type MatchingRule = Pick<CorrelationRuleInput, 'name' | 'matchMode' | 'conditions' | 'link' | 'fields' | 'members' | 'windowMinutes' | 'paging'>;

/** An alert as correlation sees it. */
export interface Subject {
  id: number;
  createdAt: number;
  resolvedAt: number | null;
  serviceId: string;
  serviceName: string;
  monitorId: string | null;
  signature: string;
  tags: Map<string, string[]>;
  /** Names of this alert's service in traces and in the catalog, in lower case. */
  names: string[];
  /** Paged someone, or would have. */
  pages: boolean;
  view: EvalAlert;
}

// ---------------------------------------------------------------- identity and fields

/** What an alert is, whenever it fires: its monitor, or its service and text without numbers and ids. */
export function signatureOf(a: { monitorId: string | null; serviceId: string; summary: string }): string {
  if (a.monitorId) return `monitor:${a.monitorId}`;
  return `text:${sha256(`${a.serviceId}\n${[...summaryTokens(a.summary)].sort().join(' ')}`).slice(0, 24)}`;
}

/** Tags of the monitor, of the group that alerted, and labels or tags of the event that raised the alert. */
export function tagsOf(view: EvalAlert): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const put = (key: string, value: unknown) => {
    const text = asText(value).trim();
    if (!key || !text) return;
    const k = key.toLowerCase();
    const list = out.get(k) ?? [];
    if (!list.includes(text)) list.push(text);
    out.set(k, list);
  };
  const pairs = (list: unknown[]) => {
    for (const t of list) {
      if (typeof t !== 'string') continue;
      const i = t.indexOf(':');
      if (i > 0) put(t.slice(0, i).trim(), t.slice(i + 1));
    }
  };
  const object = (o: unknown) => {
    if (o && typeof o === 'object' && !Array.isArray(o)) for (const [k, v] of Object.entries(o)) if (typeof v !== 'object') put(k, v);
  };
  for (const source of [view.meta.group, view.meta.labels, view.meta.tags]) {
    if (Array.isArray(source)) pairs(source);
    else if (typeof source === 'string') pairs(source.split(','));
    else object(source);
  }
  for (const key of ['host', 'env', 'environment', 'region', 'cluster', 'service']) if (typeof view.meta[key] === 'string') put(key === 'environment' ? 'env' : key, view.meta[key]);
  pairs(view.monitor?.tags ?? []);
  return out;
}

const values = new WeakMap<Subject, Map<string, string[]>>();

/** Values of a field in lower case (a tag can have several). */
export function valuesOf(s: Subject, field: string): string[] {
  const known = values.get(s) ?? new Map<string, string[]>();
  values.set(s, known);
  let list = known.get(field);
  if (!list) {
    const text = field.startsWith('tag:') ? '' : asText(fieldValue(s.view, field)).trim();
    list = (field.startsWith('tag:') ? (s.tags.get(field.slice(4).toLowerCase()) ?? []) : text && text !== '[]' ? [text] : []).map((v) => v.toLowerCase());
    known.set(field, list);
  }
  return list;
}

const fieldLabel = (field: string) => (field.startsWith('tag:') ? field.slice(4) : field.startsWith('meta.') ? field.slice(5) : field);

// ---------------------------------------------------------------- dependencies

/** Who depends on whom, by lower-case name. */
export class DependencyGraph {
  private readonly edges = new Map<string, Set<string>>();
  private readonly display = new Map<string, string>();
  private readonly reach = new Map<string, Map<string, number>>();

  add(from: string, to: string): void {
    const a = from.toLowerCase();
    const b = to.toLowerCase();
    if (a === b) return;
    if (!this.display.has(a)) this.display.set(a, from);
    if (!this.display.has(b)) this.display.set(b, to);
    const list = this.edges.get(a) ?? new Set<string>();
    list.add(b);
    this.edges.set(a, list);
    this.reach.clear();
  }

  has(name: string): boolean {
    return this.display.has(name.toLowerCase());
  }

  name(name: string): string {
    return this.display.get(name.toLowerCase()) ?? name;
  }

  /** Hops from `from` to something it depends on, at most three. */
  hops(from: string, to: string): number | null {
    let known = this.reach.get(from);
    if (!known) {
      known = new Map([[from, 0]]);
      let frontier = [from];
      for (let depth = 1; depth <= 3 && frontier.length; depth++) {
        const next: string[] = [];
        for (const n of frontier)
          for (const m of this.edges.get(n) ?? [])
            if (!known.has(m)) {
              known.set(m, depth);
              next.push(m);
            }
        frontier = next;
      }
      this.reach.set(from, known);
    }
    return known.get(to) ?? null;
  }

  /** The closest pair in which one of `a` depends on one of `b`. */
  dependsOn(a: string[], b: string[]): { from: string; to: string; hops: number } | null {
    let best: { from: string; to: string; hops: number } | null = null;
    for (const from of a)
      for (const to of b) {
        const hops = this.hops(from, to);
        if (hops && (!best || hops < best.hops)) best = { from: this.name(from), to: this.name(to), hops };
      }
    return best;
  }
}

// ---------------------------------------------------------------- matching

/** Why a rule puts two alerts together, or null. */
export function linkBetween(rule: MatchingRule, a: Subject, b: Subject, graph: DependencyGraph): string | null {
  switch (rule.link) {
    case 'fields': {
      if (!rule.fields.length) return null;
      const same: string[] = [];
      for (const field of rule.fields) {
        const theirs = new Set(valuesOf(b, field));
        const value = valuesOf(a, field).find((v) => theirs.has(v));
        if (value === undefined) return null;
        same.push(field === 'service' ? `service ${a.serviceName}` : `${fieldLabel(field)} ${value.slice(0, 80)}`);
      }
      return `same ${same.join(' and ')}`;
    }
    case 'dependencies': {
      const shared = a.names.find((n) => b.names.includes(n));
      if (shared) return `both on ${a.serviceName.toLowerCase() === shared ? a.serviceName : graph.name(shared)}`;
      const down = graph.dependsOn(a.names, b.names);
      const up = graph.dependsOn(b.names, a.names);
      const edge = down && up ? (down.hops <= up.hops ? down : up) : (down ?? up);
      if (edge) return `${edge.from} depends on ${edge.to}`;
      return a.serviceId === b.serviceId ? `both on ${a.serviceName}` : null;
    }
    case 'set': {
      const known = new Set(rule.members.map((m) => m.signature));
      return known.has(a.signature) && known.has(b.signature) ? 'usually fire together' : null;
    }
    case 'time':
      return `arrived within ${rule.windowMinutes} min`;
  }
}

/** Whether a rule looks at an alert at all. */
export const concerns = (rule: MatchingRule, s: Subject): boolean =>
  !NEVER_CORRELATED.includes(s.view.source) &&
  matchRule(rule, s.view, new Date(s.createdAt)) && (rule.link !== 'set' || rule.members.some((m) => m.signature === s.signature));

/** An alert that is still open, with the group it is in. */
export interface Candidate {
  subject: Subject;
  groupId: number | null;
  /** When the group (or the alert, without one) started and last grew. */
  startedAt: number;
  lastAt: number;
}

/** The alert a rule links a new one to: members of the oldest group first, then the oldest alert. */
export function findPartner(rule: MatchingRule, s: Subject, open: Candidate[], graph: DependencyGraph, checked = false): { candidate: Candidate; why: string } | null {
  if (!checked && !concerns(rule, s)) return null;
  const windowMs = rule.windowMinutes * MINUTE;
  let best: { candidate: Candidate; why: string } | null = null;
  const before = (a: Candidate, b: Candidate) =>
    (a.groupId === null) !== (b.groupId === null) ? a.groupId !== null : a.startedAt !== b.startedAt ? a.startedAt < b.startedAt : a.subject.id < b.subject.id;
  for (const c of open) {
    if (c.subject.id === s.id || s.createdAt - c.lastAt > windowMs || s.createdAt - c.startedAt > MAX_GROUP_MS) continue;
    if (best && !before(c, best.candidate)) continue;
    if (!checked && !concerns(rule, c.subject)) continue;
    const why = linkBetween(rule, s, c.subject, graph);
    if (why) best = { candidate: c, why };
  }
  return best;
}

// ---------------------------------------------------------------- what a rule would have done

interface SimGroup {
  id: number;
  members: Subject[];
  pages: number;
  startedAt: number;
  lastAt: number;
}

/** Replays past alerts (oldest first) against one rule. */
export function simulate(rule: MatchingRule, history: Subject[], graph: DependencyGraph, days: number): CorrelationPreview {
  const groups = new Map<number, SimGroup>();
  let open: Candidate[] = [];
  let nextId = 1;
  let pagesBefore = 0;
  let pagesAfter = 0;
  for (const s of history) {
    if (!concerns(rule, s)) continue;
    if (s.pages) pagesBefore++;
    const cutoff = s.createdAt - rule.windowMinutes * MINUTE;
    open = open.filter((c) => c.lastAt >= cutoff && (c.subject.resolvedAt ?? Infinity) > s.createdAt);
    const partner = findPartner(rule, s, open, graph, true);
    let group: SimGroup | null = null;
    if (partner) {
      const { candidate } = partner;
      group = candidate.groupId === null ? null : groups.get(candidate.groupId)!;
      if (!group) {
        group = { id: nextId++, members: [candidate.subject], pages: candidate.subject.pages ? 1 : 0, startedAt: candidate.startedAt, lastAt: candidate.lastAt };
        groups.set(group.id, group);
        candidate.groupId = group.id;
      }
      const folded =
        s.pages && rule.paging !== 'all' && group.members.some((m) => m.pages && (m.resolvedAt ?? Infinity) > s.createdAt && (rule.paging === 'first' || m.serviceId === s.serviceId));
      group.members.push(s);
      group.lastAt = s.createdAt;
      if (s.pages && !folded) {
        group.pages++;
        pagesAfter++;
      }
      for (const c of open) if (c.groupId === group.id) c.lastAt = s.createdAt;
    } else if (s.pages) pagesAfter++;
    open.push({ subject: s, groupId: group?.id ?? null, startedAt: group?.startedAt ?? s.createdAt, lastAt: s.createdAt });
  }
  const list = [...groups.values()];
  return {
    days,
    alerts: history.length,
    grouped: list.reduce((n, g) => n + g.members.length, 0),
    groups: list.length,
    pagesBefore,
    pagesAfter,
    examples: list
      .sort((a, b) => b.members.length - a.members.length || b.startedAt - a.startedAt)
      .slice(0, 5)
      .map((g) => ({
        at: new Date(g.startedAt).toISOString(),
        title: g.members[0]!.view.summary,
        alerts: g.members.length,
        services: [...new Set(g.members.map((m) => m.serviceName))].slice(0, 6),
        pages: g.pages,
      })),
  };
}

// ---------------------------------------------------------------- learning

export interface Pattern {
  id: string;
  members: CorrelationMember[];
  stats: CorrelationPatternStats;
}

export interface LearnOptions {
  days: number;
  /** Times two alerts must have fired together. */
  minTimes?: number;
  /** Share of an alert's firings that had the other one next to it: for the closer of the two, and for the looser one. */
  confidence?: number;
  weakConfidence?: number;
  /** How much more often than by chance. */
  lift?: number;
  maxMembers?: number;
}

export const patternId = (signatures: string[]): string => sha256([...signatures].sort().join('\n')).slice(0, 24);

/**
 * Alerts that usually fire together. Firings of one alert less than ten minutes apart count once, so a
 * flapping monitor doesn't look related to everything; pairs that would also meet by chance are left out.
 */
export function learnPatterns(history: Subject[], opts: LearnOptions): Pattern[] {
  const { days, minTimes = 3, confidence = 0.6, weakConfidence = 0.3, lift = 5, maxMembers = 10 } = opts;
  const bySignature = new Map<string, Subject[]>();
  const firings: Array<{ signature: string; at: number }> = [];
  const lastFiring = new Map<string, number>();
  for (const s of history) {
    const list = bySignature.get(s.signature) ?? [];
    list.push(s);
    bySignature.set(s.signature, list);
    const last = lastFiring.get(s.signature);
    lastFiring.set(s.signature, s.createdAt);
    if (last === undefined || s.createdAt - last > TOGETHER_MS) firings.push({ signature: s.signature, at: s.createdAt });
  }
  const count = new Map<string, number>();
  for (const f of firings) count.set(f.signature, (count.get(f.signature) ?? 0) + 1);

  // For each pair: how many firings of either side had the other one within ten minutes.
  const together = new Map<string, { a: string; b: string; withB: number; withA: number }>();
  const seen = new Set<string>();
  let start = 0;
  for (let i = 0; i < firings.length; i++) {
    const f = firings[i]!;
    while (f.at - firings[start]!.at > TOGETHER_MS) start++;
    // In a storm everything fires with everything; the closest hundred are enough.
    for (let j = Math.max(start, i - 100); j < i; j++) {
      const g = firings[j]!;
      if (g.signature === f.signature) continue;
      const [x, y] = f.signature < g.signature ? [f, g] : [g, f];
      const key = `${x.signature}\n${y.signature}`;
      const pair = together.get(key) ?? { a: x.signature, b: y.signature, withB: 0, withA: 0 };
      if (!seen.has(`${key}\na${x.at}`)) {
        seen.add(`${key}\na${x.at}`);
        pair.withB++;
      }
      if (!seen.has(`${key}\nb${y.at}`)) {
        seen.add(`${key}\nb${y.at}`);
        pair.withA++;
      }
      together.set(key, pair);
    }
  }

  const span = Math.max(days, 1) * DAY;
  const links = new Map<string, number>();
  const pairs: Array<{ a: string; b: string; strength: number }> = [];
  for (const p of together.values()) {
    const na = count.get(p.a)!;
    const nb = count.get(p.b)!;
    const times = Math.min(p.withA, p.withB);
    if (times < minTimes) continue;
    const ofA = p.withB / na;
    const ofB = p.withA / nb;
    const strong = Math.max(ofA, ofB);
    if (strong < confidence || Math.min(ofA, ofB) < weakConfidence) continue;
    const byChance = na * (1 - Math.exp((-nb * 2 * TOGETHER_MS) / span));
    if (times < lift * byChance) continue;
    const strength = strong + Math.min(ofA, ofB);
    pairs.push({ a: p.a, b: p.b, strength });
    links.set(`${p.a}\n${p.b}`, strength);
  }

  // Join pairs into larger patterns, as long as at least half of the alerts of both sides are linked.
  const linked = (a: string, b: string) => links.has(a < b ? `${a}\n${b}` : `${b}\n${a}`);
  const clusterOf = new Map<string, Set<string>>();
  for (const p of pairs.sort((x, y) => y.strength - x.strength || (x.a < y.a ? -1 : 1))) {
    const ca = clusterOf.get(p.a) ?? new Set([p.a]);
    const cb = clusterOf.get(p.b) ?? new Set([p.b]);
    if (ca === cb) continue;
    if (ca.size + cb.size > maxMembers) continue;
    let n = 0;
    for (const x of ca) for (const y of cb) if (linked(x, y)) n++;
    if (n < (ca.size * cb.size) / 2) continue;
    const merged = new Set([...ca, ...cb]);
    for (const x of merged) clusterOf.set(x, merged);
  }

  const patterns: Pattern[] = [];
  for (const cluster of new Set(clusterOf.values())) {
    const members = [...cluster].sort();
    const stats = patternStats(members, bySignature, days);
    if (!stats || stats.times < minTimes) continue;
    patterns.push({
      id: patternId(members),
      members: members
        .map((signature) => {
          const last = bySignature.get(signature)!.at(-1)!;
          return { signature, label: (last.view.monitor?.name || last.view.summary).slice(0, 200), serviceId: last.serviceId, monitorId: last.monitorId };
        })
        .sort((a, b) => (a.signature === stats.first.signature ? -1 : b.signature === stats.first.signature ? 1 : a.label.localeCompare(b.label))),
      stats,
    });
  }
  return patterns.sort((a, b) => b.stats.extraPages - a.stats.extraPages || b.stats.times - a.stats.times);
}

/** Times when at least two of the alerts fired together. */
export function patternStats(signatures: string[], bySignature: Map<string, Subject[]>, days: number): CorrelationPatternStats | null {
  const all = signatures.flatMap((s) => bySignature.get(s) ?? []).sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  const episodes: Subject[][] = [];
  for (const s of all) {
    const current = episodes.at(-1);
    if (current && s.createdAt - current.at(-1)!.createdAt <= TOGETHER_MS) current.push(s);
    else episodes.push([s]);
  }
  const shared = episodes.filter((e) => new Set(e.map((s) => s.signature)).size > 1);
  if (!shared.length) return null;
  const firsts = new Map<string, number>();
  for (const e of shared) firsts.set(e[0]!.signature, (firsts.get(e[0]!.signature) ?? 0) + 1);
  const [signature, times] = [...firsts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]!;
  const apart = shared.map((e) => e.at(-1)!.createdAt - e[0]!.createdAt).sort((a, b) => a - b);
  return {
    times: shared.length,
    days,
    alerts: shared.reduce((n, e) => n + e.length, 0),
    extraPages: shared.reduce((n, e) => n + Math.max(0, e.filter((s) => s.pages).length - 1), 0),
    secondsApart: Math.round(apart[Math.floor(apart.length / 2)]! / 1000),
    first: { signature, times },
    lastAt: new Date(shared.at(-1)!.at(-1)!.createdAt).toISOString(),
  };
}
