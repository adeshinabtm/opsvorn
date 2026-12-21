// The onboarding checklist on Overview. Progress is derived from real data (a step is done once the
// thing exists), so it never drifts; dismissing it and skipping steps are per user.
import { sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../engine/context';
import { SYNTHETICS_SERVICE } from '../shared/apm';
import { hasPendingSearch } from './analytics';
import { query, tableExists } from './db';
import { getPrefs, updatePrefs } from './store';

export interface OnboardingStep {
  id: string;
  title: string;
  description: string;
  href: string;
  cta: string;
  done: boolean;
  skipped: boolean;
}

export interface OnboardingState {
  steps: OnboardingStep[];
  completed: number;
  total: number;
  dismissed: boolean;
  /** False once every step is done or skipped, or the user dismissed the checklist. */
  visible: boolean;
}

/** A table, or a table whose rows only count when they match `where`. */
type Source = string | { table: string; where: SQL };

interface StepDef {
  id: string;
  title: string;
  description: string;
  href: string;
  cta: string;
  /** Sources any one of which having a row completes the step (missing tables are ignored). */
  anyOf?: Source[];
  /** Every group must have a row in one of its sources. */
  allOf?: Source[][];
  /** Custom condition (a boolean SQL expression). */
  when?: SQL;
  /** A condition about the person looking at the checklist. */
  mine?: (userId: string) => SQL;
  /** Activity that completes the step but is not in the database yet. */
  pending?: (ctx: Ctx, userId: string) => boolean;
}

export const ONBOARDING_STEPS: StepDef[] = [
  {
    id: 'data',
    title: 'Connect a data source',
    description: 'Send logs, metrics or traces with an ingest key, a scrape target, an agent or a cloud account.',
    href: '/data-sources',
    cta: 'Add a data source',
    // Vigil records its own server as a host; that is not a data source the user connected.
    anyOf: ['ingest_keys', 'scrape_targets', 'cloud_accounts', { table: 'hosts', where: sql`not ('server' = any(sources))` }, 'telemetry_usage'],
  },
  {
    id: 'monitor',
    title: 'Create your first monitor',
    description: 'Watch a website, API, certificate or metric and alert when it breaks.',
    href: '/monitors/new',
    cta: 'Create a monitor',
    anyOf: ['monitors'],
  },
  {
    id: 'oncall',
    title: 'Set up on-call',
    description: 'Add a schedule and an escalation policy so the right person gets paged.',
    href: '/schedules',
    cta: 'Create a schedule',
    allOf: [['schedules'], ['escalation_policies']],
  },
  {
    id: 'status_page',
    title: 'Publish a status page',
    description: 'Keep customers informed during incidents and maintenance.',
    href: '/status-pages',
    cta: 'Create a status page',
    anyOf: ['status_pages'],
  },
  {
    id: 'invite',
    title: 'Invite your team',
    description: 'Add teammates so they can respond to alerts and incidents.',
    href: '/users',
    cta: 'Invite people',
    when: sql`(select count(*) from users) > 1`,
  },
  {
    id: 'sdk',
    title: 'Instrument an application',
    description: 'Add an SDK or OpenTelemetry to see traces, errors and real-user data.',
    href: '/data-sources',
    cta: 'Set up APM',
    // HTTP and API checks write client spans of their own; only spans from the user's apps count.
    // Every span write updates apm_services, so it stands in for the (much larger) spans table.
    anyOf: [
      { table: 'apm_services', where: sql`service <> ${SYNTHETICS_SERVICE}` },
      'rum_apps',
      { table: 'error_issues', where: sql`service is distinct from ${SYNTHETICS_SERVICE}` },
    ],
  },
  {
    id: 'palette',
    title: 'Find anything with the command palette',
    description: 'Press ⌘K or Ctrl K on any page to search monitors, services, people and incidents, or run a command.',
    href: '/search/help#prefixes',
    cta: 'Open the palette',
    mine: (userId) => sql`exists (select 1 from search_queries where user_id = ${userId} and source = 'palette')`,
    pending: (ctx, userId) => hasPendingSearch(ctx, userId, 'palette'),
  },
];

const TABLE_RE = /^[a-z_][a-z0-9_]*$/;

async function existsAny(ctx: Ctx, sources: Source[]): Promise<SQL> {
  const parts: SQL[] = [];
  for (const s of sources) {
    const table = typeof s === 'string' ? s : s.table;
    if (!TABLE_RE.test(table) || !(await tableExists(ctx, table))) continue;
    parts.push(typeof s === 'string' ? sql`exists (select 1 from ${sql.identifier(table)})` : sql`exists (select 1 from ${sql.identifier(table)} where ${s.where})`);
  }
  return parts.length ? sql.join(parts, sql` or `) : sql`false`;
}

/** Which steps are complete for this person, in one round trip. */
export async function onboardingProgress(ctx: Ctx, userId: string): Promise<Record<string, boolean>> {
  const parts: SQL[] = [];
  for (const step of ONBOARDING_STEPS) {
    let cond: SQL;
    if (step.mine) cond = step.mine(userId);
    else if (step.when) cond = step.when;
    else if (step.allOf) {
      const groups = await Promise.all(step.allOf.map((g) => existsAny(ctx, g)));
      cond = sql.join(
        groups.map((g) => sql`(${g})`),
        sql` and `,
      );
    } else cond = await existsAny(ctx, step.anyOf ?? []);
    parts.push(sql`(${cond}) as ${sql.identifier(step.id)}`);
  }
  const [row] = await query<Record<string, unknown>>(ctx, sql`select ${sql.join(parts, sql`, `)}`);
  const out: Record<string, boolean> = {};
  for (const step of ONBOARDING_STEPS) out[step.id] = row?.[step.id] === true || row?.[step.id] === 't' || Boolean(step.pending?.(ctx, userId));
  return out;
}

export async function onboardingState(ctx: Ctx, userId: string): Promise<OnboardingState> {
  const [done, prefs] = await Promise.all([onboardingProgress(ctx, userId), getPrefs(ctx, userId)]);
  const skipped = new Set(prefs.onboardingSkipped);
  const steps = ONBOARDING_STEPS.map((s) => ({
    id: s.id,
    title: s.title,
    description: s.description,
    href: s.href,
    cta: s.cta,
    done: Boolean(done[s.id]),
    skipped: !done[s.id] && skipped.has(s.id),
  }));
  const completed = steps.filter((s) => s.done).length;
  const dismissed = Boolean(prefs.onboardingDismissedAt);
  const settled = steps.every((s) => s.done || s.skipped);
  return { steps, completed, total: steps.length, dismissed, visible: !dismissed && !settled };
}

export async function dismissOnboarding(ctx: Ctx, userId: string, dismissed: boolean): Promise<OnboardingState> {
  await updatePrefs(ctx, userId, { onboardingDismissedAt: dismissed ? new Date() : null });
  return onboardingState(ctx, userId);
}

export async function skipOnboardingStep(ctx: Ctx, userId: string, stepId: string, skip: boolean): Promise<OnboardingState> {
  const prefs = await getPrefs(ctx, userId);
  const set = new Set(prefs.onboardingSkipped);
  if (skip) set.add(stepId);
  else set.delete(stepId);
  await updatePrefs(ctx, userId, { onboardingSkipped: [...set] });
  return onboardingState(ctx, userId);
}

export const ONBOARDING_STEP_IDS = ONBOARDING_STEPS.map((s) => s.id);
