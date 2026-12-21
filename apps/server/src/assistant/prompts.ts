// The prompt library: built-in prompts for common on-call questions plus the team's own. Using a
// prompt counts it so the most useful ones float to the top.
import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { hasRole, type AuthUser } from '../auth';
import { aiPrompts, users } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { forbidden, notFound } from '../lib/util';
import type { AiPrompt } from '../shared/assistant';

const USES_KEY = 'ai.prompt_uses';

export const PROMPT_CATEGORIES = ['triage', 'investigate', 'on-call', 'reporting', 'monitoring', 'general'] as const;

export const promptSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(''),
  prompt: z.string().trim().min(1).max(4000),
  category: z.enum(PROMPT_CATEGORIES).default('general'),
});

/** No defaults: zod applies defaults inside .partial(), which would reset omitted fields. */
export const promptPatchSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
  category: z.enum(PROMPT_CATEGORIES).optional(),
});

interface Builtin {
  id: string;
  title: string;
  description: string;
  prompt: string;
  category: (typeof PROMPT_CATEGORIES)[number];
}

export const BUILTIN_PROMPTS: Builtin[] = [
  { id: 'builtin-whats-wrong', title: "What's going on?", description: 'Open incidents, firing alerts, failing monitors and anomalies in one answer.', prompt: 'What is going on right now? Anything broken or on fire?', category: 'triage' },
  { id: 'builtin-why-alert', title: 'Why did this alert fire?', description: 'Root-cause the alert you are looking at: changes, errors, traces, dependencies.', prompt: 'Why did this alert fire? Investigate the likely cause.', category: 'investigate' },
  { id: 'builtin-why-service', title: 'Why is a service failing?', description: 'Changes, error logs, traces and dependencies of one service.', prompt: 'Why is checkout failing?', category: 'investigate' },
  { id: 'builtin-what-changed', title: 'What changed?', description: 'Deployments, config and feature-flag changes before a problem started.', prompt: 'What changed in the last 6 hours?', category: 'investigate' },
  { id: 'builtin-in-common', title: 'What do failing requests have in common?', description: 'Ranks the versions, hosts, regions or customers over-represented in errors.', prompt: 'What is different about the failing checkout requests?', category: 'investigate' },
  { id: 'builtin-similar', title: 'Has this happened before?', description: 'Finds similar past incidents and how they were resolved.', prompt: 'Find similar past incidents and how they were fixed.', category: 'investigate' },
  { id: 'builtin-oncall', title: "Who's on call?", description: 'Who is on call now for each service and schedule.', prompt: 'Who is on call right now?', category: 'on-call' },
  { id: 'builtin-handoff', title: 'Shift handoff', description: 'What the next on-call engineer needs to know.', prompt: 'Summarize the open incidents, unacknowledged alerts and failing monitors for my on-call handoff.', category: 'on-call' },
  { id: 'builtin-certs', title: 'Expiring certificates', description: 'TLS certificate monitors and their days remaining.', prompt: 'Any failing monitors or expiring certificates?', category: 'monitoring' },
  { id: 'builtin-slo', title: 'SLOs at risk', description: 'SLOs burning their error budget too fast.', prompt: 'Which SLOs are at risk of missing their objective?', category: 'reporting' },
  { id: 'builtin-slow', title: 'Slowest requests', description: 'The slowest traces of a service and where the time goes.', prompt: 'Show the slowest checkout requests in the last hour.', category: 'investigate' },
  { id: 'builtin-new-monitor', title: 'Watch an error rate', description: 'Proposes an APM monitor for you to confirm.', prompt: 'Create a monitor for checkout error rate above 5%.', category: 'monitoring' },
];

const isBuiltin = (id: string) => id.startsWith('builtin-');

async function builtinUses(ctx: Pick<Ctx, 'db'>): Promise<Record<string, number>> {
  return getSetting<Record<string, number>>(ctx.db, USES_KEY, {});
}

export async function listPrompts(ctx: Ctx): Promise<AiPrompt[]> {
  const uses = await builtinUses(ctx);
  const custom = await ctx.db.select({ p: aiPrompts, name: users.name }).from(aiPrompts).leftJoin(users, eq(users.id, aiPrompts.createdBy)).orderBy(desc(aiPrompts.uses), desc(aiPrompts.updatedAt));
  return [
    ...custom.map(({ p, name }) => toPrompt(p, p.createdBy && name ? { id: p.createdBy, name } : null)),
    ...BUILTIN_PROMPTS.map((b) => ({ ...b, builtin: true, uses: uses[b.id] ?? 0, createdBy: null, updatedAt: 0 })),
  ];
}

function toPrompt(p: typeof aiPrompts.$inferSelect, createdBy: { id: string; name: string } | null): AiPrompt {
  return { id: p.id, title: p.title, description: p.description, prompt: p.prompt, category: p.category, builtin: false, uses: p.uses, createdBy, updatedAt: p.updatedAt.getTime() };
}

async function loadCustom(ctx: Ctx, id: string) {
  if (isBuiltin(id)) throw forbidden('Built-in prompts cannot be changed; save a copy instead');
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Prompt');
  const [row] = await ctx.db.select().from(aiPrompts).where(eq(aiPrompts.id, id));
  if (!row) throw notFound('Prompt');
  return row;
}

export async function createPrompt(ctx: Ctx, user: AuthUser, input: z.infer<typeof promptSchema>): Promise<AiPrompt> {
  const [row] = await ctx.db.insert(aiPrompts).values({ ...input, createdBy: user.id }).returning();
  return toPrompt(row!, { id: user.id, name: user.name });
}

export async function updatePrompt(ctx: Ctx, user: AuthUser, id: string, patch: z.infer<typeof promptPatchSchema>): Promise<AiPrompt> {
  const row = await loadCustom(ctx, id);
  if (row.createdBy !== user.id && !hasRole(user, 'admin')) throw forbidden('Only the author or an admin can edit this prompt');
  const [next] = await ctx.db
    .update(aiPrompts)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(aiPrompts.id, id))
    .returning();
  const [author] = next!.createdBy ? await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, next!.createdBy)) : [];
  return toPrompt(next!, next!.createdBy && author ? { id: next!.createdBy, name: author.name } : null);
}

export async function deletePrompt(ctx: Ctx, user: AuthUser, id: string): Promise<{ title: string }> {
  const row = await loadCustom(ctx, id);
  if (row.createdBy !== user.id && !hasRole(user, 'admin')) throw forbidden('Only the author or an admin can delete this prompt');
  await ctx.db.delete(aiPrompts).where(eq(aiPrompts.id, id));
  return { title: row.title };
}

/** Counts one use of a prompt (built-in or custom). */
export async function usePrompt(ctx: Ctx, id: string): Promise<{ uses: number }> {
  if (isBuiltin(id)) {
    if (!BUILTIN_PROMPTS.some((b) => b.id === id)) throw notFound('Prompt');
    const uses = await builtinUses(ctx);
    uses[id] = (uses[id] ?? 0) + 1;
    await setSetting(ctx.db, USES_KEY, uses);
    return { uses: uses[id] };
  }
  await loadCustom(ctx, id);
  const [row] = await ctx.db
    .update(aiPrompts)
    .set({ uses: sql`${aiPrompts.uses} + 1` })
    .where(eq(aiPrompts.id, id))
    .returning({ uses: aiPrompts.uses });
  return { uses: row?.uses ?? 0 };
}

/** Prompt text by id, for MCP prompts/get. */
export async function findPrompt(ctx: Ctx, id: string): Promise<AiPrompt | null> {
  return (await listPrompts(ctx)).find((p) => p.id === id) ?? null;
}
