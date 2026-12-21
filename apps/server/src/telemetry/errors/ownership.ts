// Ownership: who owns an issue. Rules match the event's frame paths (CODEOWNERS semantics), modules,
// service, URL, error type or a tag; rules can be typed in or imported from a CODEOWNERS file. New
// issues are assigned to the first owner of the first matching rule, else to the service's team from
// the service catalog.
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { etOwnershipRules, serviceDefinitions, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import type { NormalizedErrorEvent } from './types';
import { globMatch, repoPath } from './util';

export const OWNERSHIP_KINDS = ['path', 'module', 'service', 'url', 'type'] as const;

export interface OwnershipRule {
  id: string;
  position: number;
  kind: string;
  pattern: string;
  owners: string[];
  source: string;
  enabled: boolean;
}

export const isOwnershipKind = (kind: string) => (OWNERSHIP_KINDS as readonly string[]).includes(kind) || /^tag\.[\w.:-]{1,100}$/.test(kind);

const reCache = new Map<string, RegExp>();

/** A CODEOWNERS (gitignore-style) pattern as a regular expression over repository-relative paths. */
export function codeownersRegExp(pattern: string): RegExp {
  const hit = reCache.get(pattern);
  if (hit) return hit;
  let p = pattern.trim();
  // A slash at the start or in the middle anchors the pattern at the repository root.
  const anchored = p.startsWith('/') || p.replace(/\/$/, '').includes('/');
  p = p.replace(/^\/+/, '');
  const dirOnly = p.endsWith('/');
  p = p.replace(/\/+$/, '');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // "docs/*" owns the files directly in docs/ only (GitHub semantics); other patterns also own what's below a matching directory.
  const children = /(^|\/)\*$/.test(p) && !p.endsWith('**');
  const out = new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}${dirOnly ? '/.*' : children ? '' : '(?:/.*)?'}$`);
  if (reCache.size > 2000) reCache.clear();
  reCache.set(pattern, out);
  return out;
}

/** Candidate repository paths of a file: the cleaned path and every shorter suffix (unknown deploy roots). */
function pathCandidates(file: string): string[] {
  const clean = repoPath(file);
  if (!clean) return [];
  const parts = clean.split('/').filter(Boolean);
  return parts.map((_, i) => parts.slice(i).join('/'));
}

export function ruleMatchesEvent(rule: Pick<OwnershipRule, 'kind' | 'pattern'>, e: Pick<NormalizedErrorEvent, 'frames' | 'service' | 'url' | 'request' | 'errorType' | 'tags'>): boolean {
  switch (rule.kind) {
    case 'path': {
      const re = codeownersRegExp(rule.pattern);
      const frames = e.frames.filter((f) => f.inApp);
      return frames.some((f) => pathCandidates(f.mapped?.file ?? f.file ?? '').some((p) => re.test(p)));
    }
    case 'module':
      return e.frames.some((f) => globMatch(rule.pattern, f.module) || globMatch(rule.pattern, (f.mapped?.function ?? f.function ?? '').replace(/\.[^.]*$/, '')));
    case 'service':
      return globMatch(rule.pattern, e.service);
    case 'url':
      return globMatch(rule.pattern, e.url ?? e.request?.url ?? null);
    case 'type':
      return globMatch(rule.pattern, e.errorType);
    default:
      return rule.kind.startsWith('tag.') && globMatch(rule.pattern, e.tags[rule.kind.slice(4)]);
  }
}

let rulesVersion = 0;
const cache = new WeakMap<object, { at: number; version: number; rules: OwnershipRule[] }>();

export function invalidateOwnershipRules(): void {
  rulesVersion++;
}

export async function ownershipRules(ctx: Pick<Ctx, 'db'>, enabledOnly = true): Promise<OwnershipRule[]> {
  const hit = cache.get(ctx.db);
  if (enabledOnly && hit && hit.version === rulesVersion && Date.now() - hit.at < 5000) return hit.rules;
  const list = await ctx.db.select().from(etOwnershipRules).orderBy(asc(etOwnershipRules.position), asc(etOwnershipRules.createdAt));
  const rules = list.map((r) => ({ id: r.id, position: r.position, kind: r.kind, pattern: r.pattern, owners: r.owners, source: r.source, enabled: r.enabled }));
  const enabled = rules.filter((r) => r.enabled);
  cache.set(ctx.db, { at: Date.now(), version: rulesVersion, rules: enabled });
  return enabledOnly ? enabled : rules;
}

export interface OwnershipResult {
  /** First owner of the first matching rule, else the service team. */
  assignee: string | null;
  owners: string[];
  rule: OwnershipRule | null;
  /** "rule" | "codeowners" | "service" */
  reason: 'rule' | 'codeowners' | 'service' | null;
}

/** Owners of an event: the first matching rule by position, else the team of the service in the catalog. */
export async function ownersOf(ctx: Pick<Ctx, 'db'>, e: Pick<NormalizedErrorEvent, 'frames' | 'service' | 'url' | 'request' | 'errorType' | 'tags'>): Promise<OwnershipResult> {
  for (const rule of await ownershipRules(ctx)) {
    if (rule.owners.length && ruleMatchesEvent(rule, e)) return { assignee: rule.owners[0]!, owners: rule.owners, rule, reason: rule.source === 'codeowners' ? 'codeowners' : 'rule' };
  }
  const [def] = await ctx.db.select({ team: serviceDefinitions.team }).from(serviceDefinitions).where(eq(serviceDefinitions.service, e.service));
  if (def?.team) return { assignee: `team:${def.team}`, owners: [`team:${def.team}`], rule: null, reason: 'service' };
  return { assignee: null, owners: [], rule: null, reason: null };
}

// ---------------------------------------------------------------- owners

/**
 * Resolves owner references to stored form: "team:<name>", "@org/team" -> team:team; "user:<uuid>",
 * "user:<email>", "<email>" or "@handle" (e-mail local part or name) -> user:<uuid>. Unknown users are
 * returned in `unknown`.
 */
export async function resolveOwners(ctx: Pick<Ctx, 'db'>, raw: string[]): Promise<{ owners: string[]; unknown: string[] }> {
  const owners: string[] = [];
  const unknown: string[] = [];
  const wanted = raw.map((s) => s.trim()).filter(Boolean);
  const needsUsers = wanted.some((o) => !/^team:/i.test(o) && !/^@[^/]+\/.+/.test(o));
  const all = needsUsers ? await ctx.db.select({ id: users.id, email: users.email, name: users.name }).from(users) : [];
  for (const o of wanted) {
    let out: string | null = null;
    const team = /^team:(.+)$/i.exec(o) ?? /^@[^/]+\/(.+)$/.exec(o);
    if (team) out = `team:${team[1]!.trim().slice(0, 100)}`;
    else {
      const ref = o.replace(/^user:/i, '').trim();
      const lower = ref.toLowerCase().replace(/^@/, '');
      const u =
        all.find((x) => x.id === ref) ??
        all.find((x) => x.email.toLowerCase() === lower) ??
        (o.startsWith('@') ? all.find((x) => x.email.toLowerCase().split('@')[0] === lower || x.name.toLowerCase().replace(/\s+/g, '') === lower) : undefined);
      if (u) out = `user:${u.id}`;
    }
    if (out && !owners.includes(out)) owners.push(out);
    else if (!out) unknown.push(o);
  }
  return { owners, unknown };
}

export interface CodeownersImport {
  rules: number;
  skipped: Array<{ line: number; text: string; reason: string }>;
}

/**
 * Replaces the CODEOWNERS-sourced rules with the parsed file. The last matching CODEOWNERS line wins,
 * so lines are stored bottom-up after the hand-written rules (which keep precedence).
 */
export async function importCodeowners(ctx: Pick<Ctx, 'db'>, text: string): Promise<CodeownersImport> {
  const skipped: CodeownersImport['skipped'] = [];
  const parsed: Array<{ pattern: string; owners: string[] }> = [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 5000) throw badRequest('CODEOWNERS file is too long (at most 5000 lines)');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/(^|\s)#.*$/, '').trim();
    if (!line || line.startsWith('[') || line.startsWith('^[')) continue;
    const [pattern, ...refs] = line.split(/\s+/);
    if (!pattern || pattern.startsWith('!')) {
      skipped.push({ line: i + 1, text: lines[i]!, reason: 'negated patterns are not supported' });
      continue;
    }
    if (!refs.length) {
      skipped.push({ line: i + 1, text: lines[i]!, reason: 'no owners' });
      continue;
    }
    const { owners, unknown } = await resolveOwners(ctx, refs);
    if (!owners.length) {
      skipped.push({ line: i + 1, text: lines[i]!, reason: `unknown owners: ${unknown.join(', ')}` });
      continue;
    }
    parsed.push({ pattern: pattern.slice(0, 500), owners });
  }
  const manual = await ctx.db
    .select({ max: sql<number | null>`max(${etOwnershipRules.position})` })
    .from(etOwnershipRules)
    .where(eq(etOwnershipRules.source, 'manual'));
  const base = Number(manual[0]?.max ?? -1) + 1;
  await ctx.db.transaction(async (tx) => {
    await tx.delete(etOwnershipRules).where(eq(etOwnershipRules.source, 'codeowners'));
    const rows = parsed.reverse().map((r, i) => ({ kind: 'path', pattern: r.pattern, owners: r.owners, source: 'codeowners', position: base + i }));
    for (let i = 0; i < rows.length; i += 500) await tx.insert(etOwnershipRules).values(rows.slice(i, i + 500));
  });
  invalidateOwnershipRules();
  return { rules: parsed.length, skipped: skipped.slice(0, 50) };
}

/** Display names for assignees ("user:<uuid>" -> the user's name; teams as is). */
export async function assigneeNames(ctx: Pick<Ctx, 'db'>, refs: Array<string | null | undefined>): Promise<Map<string, string>> {
  const ids = [...new Set(refs.filter((r): r is string => !!r && r.startsWith('user:')).map((r) => r.slice(5)))].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const out = new Map<string, string>();
  if (ids.length) {
    const list = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids));
    for (const u of list) out.set(`user:${u.id}`, u.name);
  }
  for (const r of refs) if (r?.startsWith('team:')) out.set(r, r.slice(5));
  return out;
}
