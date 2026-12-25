// The onboarding checklist on Overview. Progress is derived from real data (a step is done once the
// thing exists), so it never drifts; dismissing it and skipping steps are per user.
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { userCan, type AuthUser } from '../auth';
import { contactMethods, users } from '../db/schema';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { setupIssue } from '../notify/providers';
import { verificationState } from '../paging/verify';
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
  /** Worth knowing, but setup is complete without it. */
  optional: boolean;
}

export interface OnboardingState {
  /** The steps this person may complete, required ones first. */
  steps: OnboardingStep[];
  /** Required steps that are done, and how many there are. */
  completed: number;
  total: number;
  dismissed: boolean;
  /** False once every required step is done or skipped, or the user dismissed the checklist. */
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
  /** Who can complete the step; nobody else sees it. */
  permission: string;
  optional?: boolean;
  /** Sources any one of which having a row completes the step (missing tables are ignored). */
  anyOf?: Source[];
  /** Every group must have a row in one of its sources. */
  allOf?: Source[][];
  /** Custom condition (a boolean SQL expression). */
  when?: SQL;
  /** A condition about the person looking at the checklist. */
  mine?: (userId: string) => SQL;
  /** A condition SQL cannot express. */
  check?: (ctx: Ctx, userId: string) => Promise<boolean>;
  /** Activity that completes the step but is not in the database yet. */
  pending?: (ctx: Ctx, userId: string) => boolean;
}

/** Whether a page would reach this person: one method works here and has been verified or tested. */
async function reachable(ctx: Ctx, userId: string): Promise<boolean> {
  const [methods, settings] = await Promise.all([
    ctx.db
      .select({ type: contactMethods.type, config: contactMethods.config, verifiedAt: contactMethods.verifiedAt, email: users.email })
      .from(contactMethods)
      .innerJoin(users, eq(users.id, contactMethods.userId))
      .where(and(eq(contactMethods.userId, userId), eq(contactMethods.enabled, true))),
    loadSystemSettings(ctx.db),
  ]);
  return methods.some((m) => !setupIssue(m.type, settings) && (m.verifiedAt !== null || verificationState(m, m.email) === 'verified'));
}

export const ONBOARDING_STEPS: StepDef[] = [
  {
    id: 'monitor',
    title: 'Create your first monitor',
    description: 'Watch a website, API, certificate or metric and alert when it breaks.',
    href: '/monitors/new',
    cta: 'Create a monitor',
    permission: 'monitors.write',
    anyOf: ['monitors'],
  },
  {
    id: 'contact',
    title: 'Make sure we can reach you',
    description: 'Add push, text, phone, email or chat, then send yourself a test page.',
    href: '/profile?tab=notifications',
    cta: 'Add a contact method',
    permission: 'profile.write',
    check: reachable,
  },
  {
    id: 'oncall',
    title: 'Set up on-call',
    description: 'Add a schedule and an escalation policy so the right person gets paged.',
    href: '/schedules',
    cta: 'Create a schedule',
    permission: 'oncall.write',
    allOf: [['schedules'], ['escalation_policies']],
  },
  {
    id: 'invite',
    title: 'Invite your team',
    description: 'Add teammates so they can respond to alerts and incidents.',
    href: '/users',
    cta: 'Invite people',
    permission: 'users.write',
    when: sql`(select count(*) from users) > 1`,
  },
  {
    id: 'status_page',
    title: 'Publish a status page',
    description: 'Keep customers informed during incidents and maintenance.',
    href: '/status-pages',
    cta: 'Create a status page',
    permission: 'statuspages.write',
    anyOf: ['status_pages'],
  },
  {
    id: 'data',
    title: 'Connect a data source',
    description: 'Send logs, metrics or traces with an ingest key, a scrape target, an agent or a cloud account.',
    href: '/data-sources',
    cta: 'Add a data source',
    permission: 'telemetry.write',
    // Opsvorn records its own server as a host; that is not a data source the user connected.
    anyOf: ['ingest_keys', 'scrape_targets', 'cloud_accounts', { table: 'hosts', where: sql`not ('server' = any(sources))` }, 'telemetry_usage'],
  },
  {
    id: 'sdk',
    title: 'Instrument an application',
    description: 'Add an SDK or OpenTelemetry to see traces, errors and real-user data.',
    href: '/data-sources',
    cta: 'Set up APM',
    permission: 'telemetry.write',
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
    permission: 'workspace.read',
    optional: true,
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
  const checked = Promise.all(ONBOARDING_STEPS.map((step) => step.check?.(ctx, userId) ?? false));
  for (const step of ONBOARDING_STEPS) {
    if (step.check) continue;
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
  const [[row], checks] = await Promise.all([query<Record<string, unknown>>(ctx, sql`select ${sql.join(parts, sql`, `)}`), checked]);
  const out: Record<string, boolean> = {};
  ONBOARDING_STEPS.forEach((step, i) => {
    out[step.id] = checks[i]! || row?.[step.id] === true || row?.[step.id] === 't' || Boolean(step.pending?.(ctx, userId));
  });
  return out;
}

type Person = Pick<AuthUser, 'id' | 'role' | 'permissions'>;

export async function onboardingState(ctx: Ctx, user: Person): Promise<OnboardingState> {
  const [done, prefs] = await Promise.all([onboardingProgress(ctx, user.id), getPrefs(ctx, user.id)]);
  const skipped = new Set(prefs.onboardingSkipped);
  const steps = ONBOARDING_STEPS.filter((s) => userCan(user, s.permission)).map((s) => ({
    id: s.id,
    title: s.title,
    description: s.description,
    href: s.href,
    cta: s.cta,
    done: Boolean(done[s.id]),
    skipped: !done[s.id] && skipped.has(s.id),
    optional: Boolean(s.optional),
  }));
  const required = steps.filter((s) => !s.optional);
  const dismissed = Boolean(prefs.onboardingDismissedAt);
  const settled = required.every((s) => s.done || s.skipped);
  return { steps, completed: required.filter((s) => s.done).length, total: required.length, dismissed, visible: !dismissed && !settled };
}

export async function dismissOnboarding(ctx: Ctx, user: Person, dismissed: boolean): Promise<OnboardingState> {
  await updatePrefs(ctx, user.id, { onboardingDismissedAt: dismissed ? new Date() : null });
  return onboardingState(ctx, user);
}

export async function skipOnboardingStep(ctx: Ctx, user: Person, stepId: string, skip: boolean): Promise<OnboardingState> {
  const prefs = await getPrefs(ctx, user.id);
  const set = new Set(prefs.onboardingSkipped);
  if (skip) set.add(stepId);
  else set.delete(stepId);
  await updatePrefs(ctx, user.id, { onboardingSkipped: [...set] });
  return onboardingState(ctx, user);
}

export const ONBOARDING_STEP_IDS = ONBOARDING_STEPS.map((s) => s.id);
