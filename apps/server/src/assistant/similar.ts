// Past incidents that look like a given incident or description: token overlap on title, summary and
// root cause, plus shared services and tags. Cheap enough to run on every investigation.
import type { Ctx } from '../engine/context';
import { keyOf, type IncidentRow } from '../engine/incident-core';
import { listIncidents, loadVisible, type Viewer } from '../engine/incidents';

const STOP = new Set(
  'the a an and or of to in on for with from by at is are was were be been has have had not no this that these those into over after before during via per its it as we our you your their they them than then when while all any can could should would may might will just only also very more most less some such out up down off new old high low error errors failing failed failure issue problem incident service'.split(
    ' ',
  ),
);

export function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9.\-_]+/)) {
    const t = raw.replace(/^[.\-_]+|[.\-_]+$/g, '');
    if (t.length < 3 || STOP.has(t) || /^\d+$/.test(t)) continue;
    out.add(t.length > 5 && t.endsWith('s') ? t.slice(0, -1) : t);
  }
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

export interface SimilarIncident {
  key: string;
  title: string;
  severity: string;
  state: string | null;
  similarity: number;
  createdAt: number;
  durationMs: number | null;
  rootCause: string | null;
  summary: string | null;
}

const textOf = (r: Pick<IncidentRow, 'title' | 'summary' | 'rootCause'>) => `${r.title}\n${r.summary}\n${r.rootCause}`;

export async function similarIncidents(ctx: Ctx, viewer: Viewer, opts: { ref?: string; text?: string; limit?: number }): Promise<SimilarIncident[]> {
  let target: IncidentRow | null = null;
  if (opts.ref) target = await loadVisible(ctx, opts.ref, viewer);
  const words = tokens(`${target ? textOf(target) : ''}\n${opts.text ?? ''}`);
  const svc = new Set(target?.serviceIds ?? []);
  const tags = new Set(target?.tags ?? []);
  const candidates = await listIncidents(ctx, viewer, {}, { sort: 'newest', limit: 400 });
  const scored: SimilarIncident[] = [];
  for (const c of candidates) {
    if (target && c.id === target.id) continue;
    const j = jaccard(words, tokens(textOf(c)));
    const sharedSvc = svc.size ? c.serviceIds.filter((s) => svc.has(s)).length / svc.size : 0;
    const sharedTags = tags.size ? c.tags.filter((t) => tags.has(t)).length / tags.size : 0;
    const score = Math.min(1, j * 1.6 + sharedSvc * 0.25 + sharedTags * 0.1);
    if (score < 0.15) continue;
    scored.push({
      key: keyOf(c),
      title: c.title,
      severity: c.severity,
      state: c.state,
      similarity: Math.round(score * 100) / 100,
      createdAt: c.createdAt.getTime(),
      durationMs: c.resolvedAt ? c.resolvedAt.getTime() - c.createdAt.getTime() : null,
      rootCause: c.rootCause || null,
      summary: c.summary || null,
    });
  }
  return scored.sort((a, b) => b.similarity - a.similarity || b.createdAt - a.createdAt).slice(0, opts.limit ?? 5);
}
