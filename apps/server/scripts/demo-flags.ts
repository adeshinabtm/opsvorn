/**
 * Demo data for feature flags: eleven live flags (and an archived holiday banner) with months of
 * history, segments, SDK keys, approvals in production, a finished progressive rollout, a guarded
 * rollout still moving, a rollout its guard paused during the payments outage, two experiments with
 * real results, code references and 30 days of evaluation counts. Once Opsvorn runs, a live feed keeps
 * evaluations, experiment units and track events coming.
 *
 * History goes through the flags modules (so audit rows, change events, rollout events and config
 * revisions are exactly what the product writes) and is then moved back to when it happened.
 */
import { eq, gte, inArray, sql } from 'drizzle-orm';
import { auditLog, featureFlags, flagExperiments, flagExposureUnits, flagExposures, flagRollouts, flagSdkKeys, flagTrackEvents, flagUsage, monitors, slos } from '../src/db/schema';
import { approveChange, createFlag, proposeEnvChange, rejectChange, setArchived, systemActor, updateFlagSettings, type CreateFlagInput, type FlagActor } from '../src/flags/changes';
import { updateEnvironment } from '../src/flags/environments';
import { createExperiment, experimentRow, setExperimentStatus } from '../src/flags/experiments';
import { replaceCodeRefs, type CodeRefUpload } from '../src/flags/hygiene';
import { createSdkKey, revokeSdkKey, updateSdkKey } from '../src/flags/keys';
import { advanceRollout, pauseRollout, rolloutById, startRollout } from '../src/flags/rollouts';
import { createSegment } from '../src/flags/segments';
import { configOf, envConfigRow, envSnapshot, guardOf, loadFlag, shortId } from '../src/flags/store';
import { recordExposures, recordTrackEvents, type Exposure, type TrackEvent } from '../src/flags/usage';
import { errorMessage } from '../src/lib/util';
import {
  evaluateFlag,
  type EvalContext,
  type ExperimentMetric,
  type FlagCondition,
  type FlagEnvConfig,
  type FlagGuard,
  type FlagRule,
  type FlagServe,
  type FlagsSnapshot,
  type FlagVariation,
} from '../src/shared/flags';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';
import type { Flow, SimTrace } from './demo-shop';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Production evaluations of the demo flags, for synthetic per-variation telemetry (dev-flags). */
export interface FlagTraffic {
  /** Evaluations per minute in production (0 for flags nobody evaluates). */
  rate(key: string): number;
  /** Share of each variation served in production at `t` (empty when the flag was not evaluated). */
  shares(key: string, t: number): Record<string, number>;
}

interface Phase {
  from: number;
  mix: Record<string, number>;
}

interface Traffic {
  rate: number;
  phases: Phase[];
  /** Nobody evaluates the flag from then on. */
  until?: number;
}

type Who = 'ada' | 'grace' | 'alan' | 'katherine';
type Arm = 'bm25' | 'semantic' | 'hybrid';
type Op = [t: number, label: string, fn: () => Promise<unknown>];

const NAMES: Record<Who, string> = { ada: 'Ada Lovelace', grace: 'Grace Hopper', alan: 'Alan Turing', katherine: 'Katherine Johnson' };

/** Per-unit outcome rates of the search ranking experiment (semantic wins clicks and zero-result searches). */
const RANKING: Record<Arm, { click: number; zero: number; buy: number }> = {
  bm25: { click: 0.41, zero: 0.065, buy: 0.068 },
  semantic: { click: 0.465, zero: 0.039, buy: 0.072 },
  hybrid: { click: 0.44, zero: 0.046, buy: 0.07 },
};

const EU = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'];
const EU_BIG = ['DE', 'FR', 'NL', 'ES', 'IT', 'SE', 'PL', 'IE', 'BE', 'AT'];
const ELSEWHERE = ['CA', 'AU', 'JP', 'BR', 'IN', 'MX', 'SG', 'ZA'];

const BOOL: FlagVariation[] = [
  { key: 'on', value: true, name: 'On' },
  { key: 'off', value: false, name: 'Off' },
];

/** A small seeded generator (a hashed counter), so reruns get the same history. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return ((z ^ (z >>> 16)) >>> 0) / 2 ** 32;
  };
}

/** Evaluations through the day peak in the (UTC) afternoon. */
const diurnal = (t: number) => 1 + 0.35 * Math.cos((2 * Math.PI * ((t / HOUR) % 24 - 17)) / 24);

const rows = <T>(res: unknown): T[] => (res as { rows?: T[] }).rows ?? [];

/** Exactly `share` of `list`, picked at random. */
function pickExact<T>(list: T[], share: number, r: () => number): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, Math.round(list.length * share));
}

/** Timestamp columns, by table, that a flags call can write; `where` keeps other areas' rows out. */
const SHIFT: Array<[table: string, cols: string[], where?: string]> = [
  ['feature_flags', ['created_at', 'updated_at', 'archived_at']],
  ['flag_environments', ['created_at']],
  ['flag_env_configs', ['updated_at', 'single_since']],
  ['flag_segments', ['created_at', 'updated_at']],
  ['flag_sdk_keys', ['created_at', 'revoked_at', 'last_used_at']],
  // scheduled_for stays real: the scheduled change runs for real later.
  ['flag_changes', ['created_at', 'reviewed_at', 'applied_at']],
  // next_step_at moves in JS, by the same lag, so a step still due lands at the right real time.
  ['flag_rollouts', ['created_at', 'updated_at', 'finished_at']],
  ['flag_experiments', ['created_at', 'updated_at', 'started_at', 'stopped_at']],
  ['flag_code_refs', ['updated_at']],
  ['audit_log', ['created_at'], `entity_type in ('feature_flag', 'flag_environment', 'flag_sdk_key', 'flag_segment')`],
  ['change_events', ['ts', 'created_at'], `source in ('flags', 'opsvorn-flags')`],
];

export async function seedFlags(kit: DemoKit): Promise<{ pillar: DemoPillar; traffic: FlagTraffic }> {
  const { ctx } = kit;
  const db = ctx.db;
  const people = kit.story.people;
  const NOW = Date.now();
  const LATEST = NOW - 1000;
  const S = Math.min(kit.start, NOW);
  const TODAY = Math.floor(NOW / DAY) * DAY;
  /** `days` ago at hh:mm UTC. */
  const D = (days: number, hhmm: string): number => {
    const [h = 0, m = 0] = hhmm.split(':').map(Number);
    return TODAY - days * DAY + h * HOUR + m * MIN;
  };
  /** Minutes before the story started. */
  const T = (minutes: number) => S - minutes * MIN;
  const R = rng(0xf1a95eed);

  // ---------------------------------------------------------------- the virtual clock

  /**
   * Runs `fn` now, then moves every flags timestamp written since the call began back to `t`.
   * Rollout events move too, and a newly set next step keeps its distance from `t`.
   */
  async function at<Out>(t: number, label: string, fn: () => Promise<Out>): Promise<Out> {
    const sinceMs = Date.now() - 500;
    const before = new Map((await db.select({ id: flagRollouts.id, next: flagRollouts.nextStepAt }).from(flagRollouts)).map((r) => [r.id, r.next?.getTime() ?? null]));
    let out: Out;
    try {
      out = await fn();
    } catch (err) {
      throw new Error(`${label}: ${errorMessage(err)}`);
    }
    const v = Math.min(t, LATEST);
    const lag = Date.now() - v;
    const vIso = new Date(v).toISOString();
    for (const r of await db.select().from(flagRollouts).where(gte(flagRollouts.updatedAt, new Date(sinceMs)))) {
      const events = r.events.map((e) => (Date.parse(e.at) >= sinceMs ? { ...e, at: vIso } : e));
      const cur = r.nextStepAt?.getTime() ?? null;
      const moved = cur !== null && (!before.has(r.id) || before.get(r.id) !== cur);
      await db
        .update(flagRollouts)
        .set({ events, ...(moved ? { nextStepAt: new Date(cur - lag) } : {}) })
        .where(eq(flagRollouts.id, r.id));
    }
    const since = `'${new Date(sinceMs).toISOString()}'::timestamptz`;
    const to = `'${vIso}'::timestamptz`;
    const moves = SHIFT.map(
      ([table, cols, where], i) =>
        `s${i} as (update ${table} set ${cols.map((c) => `${c} = case when ${c} >= ${since} then ${to} else ${c} end`).join(', ')} ` +
        `where (${cols.map((c) => `${c} >= ${since}`).join(' or ')})${where ? ` and ${where}` : ''})`,
    );
    await db.execute(sql.raw(`with ${moves.join(', ')} select 1`));
    return out;
  }

  // ---------------------------------------------------------------- helpers

  const as = (who: Who): FlagActor => ({ userId: people[who].id, name: people[who].name ?? NAMES[who], system: null, admin: who === 'ada' || who === 'grace' });
  const engine = (startedBy: Who) => systemActor('rollout', 'Opsvorn rollout', people[startedBy].id);
  const cond = (attribute: string, op: FlagCondition['op'], values: string[]): FlagCondition => ({ attribute, op, values });
  const inSeg = (key: string): FlagCondition => ({ attribute: '', op: 'in_segment', values: [key] });
  const rule = (name: string, conditions: FlagCondition[], serve: FlagServe): FlagRule => ({ id: shortId(), name, conditions, serve });
  const split = (...parts: Array<[variation: string, weight: number]>): FlagServe => ({ rollout: { weights: parts.map(([variation, weight]) => ({ variation, weight })) } });

  async function create(who: Who, input: Pick<CreateFlagInput, 'key' | 'name' | 'description'> & Partial<CreateFlagInput>): Promise<void> {
    await createFlag(ctx, { type: 'boolean', variations: BOOL, tags: [], ownerId: people[who].id, temporary: true, clientSide: false, serviceId: null, ...input }, as(who));
  }

  async function change(
    key: string,
    env: string,
    actor: FlagActor,
    edit: (cfg: FlagEnvConfig) => void,
    opts: { comment?: string; scheduleAt?: Date; expect?: 'applied' | 'pending' | 'scheduled' } = {},
  ): Promise<string> {
    const flag = await loadFlag(db, key);
    const cfg = structuredClone(configOf(flag, await envConfigRow(db, flag.id, env)));
    edit(cfg);
    const out = await proposeEnvChange(ctx, flag, env, cfg, actor, { comment: opts.comment, scheduleAt: opts.scheduleAt ?? null });
    const want = opts.expect ?? 'applied';
    if (out.status !== want || !out.change) throw new Error(`the change to ${key} (${env}) is ${out.status}, expected ${want}`);
    return out.change.id;
  }

  const ops: Op[] = [];
  const op = (t: number, label: string, fn: () => Promise<unknown>) => void ops.push([t, label, fn]);

  const keys = { oldWeb: '', web: '', prodServer: '', staging: '', dev: '' };
  let prodServerToken = '';
  const rollouts = { autocomplete: '', dark: '', checkout: '' };
  const experiments = { express: '', ranking: '' };
  let resultsChange = '';
  let rankingChange = '';
  let paymentsMonitorFound = false;
  const holidayKey = `holiday-banner-${new Date(NOW - 352 * DAY).getUTCFullYear()}`;

  // ---------------------------------------------------------------- SDK keys

  op(D(361, '16:40'), 'storefront key', async () => {
    const r = await createSdkKey(ctx, { name: 'Storefront web', envKey: 'production', kind: 'client', allowedOrigins: ['https://shop.acme.com'] }, as('grace'));
    keys.oldWeb = r.sdkKey.id;
  });
  op(D(69, '09:55'), 'development key', async () => {
    keys.dev = (await createSdkKey(ctx, { name: 'Local development', envKey: 'development', kind: 'server', allowedOrigins: [] }, as('alan'))).sdkKey.id;
  });
  op(D(60, '10:30'), 'production server key', async () => {
    const r = await createSdkKey(ctx, { name: 'Checkout & search services', envKey: 'production', kind: 'server', allowedOrigins: [] }, as('ada'));
    keys.prodServer = r.sdkKey.id;
    prodServerToken = r.key;
  });
  op(D(60, '10:35'), 'staging key', async () => {
    keys.staging = (await createSdkKey(ctx, { name: 'Staging services', envKey: 'staging', kind: 'server', allowedOrigins: [] }, as('ada'))).sdkKey.id;
  });
  op(D(20, '09:04'), 'rename storefront key', () => updateSdkKey(ctx, keys.oldWeb, { name: 'Storefront web (old)' }, as('grace')));
  op(D(20, '09:05'), 'new storefront key', async () => {
    const r = await createSdkKey(ctx, { name: 'Storefront web', envKey: 'production', kind: 'client', allowedOrigins: ['https://shop.acme.com', 'https://*.acme.com'] }, as('grace'));
    keys.web = r.sdkKey.id;
  });
  op(D(20, '09:12'), 'revoke old storefront key', () => revokeSdkKey(ctx, keys.oldWeb, as('grace')));

  // ---------------------------------------------------------------- a holiday banner that came and went

  op(D(360, '10:05'), 'holiday banner', () =>
    create('grace', {
      key: holidayKey,
      name: 'Holiday banner',
      description: 'Shows the holiday shipping cut-off banner on every storefront page.',
      tags: ['storefront', 'marketing', 'seasonal'],
      clientSide: true,
    }),
  );
  op(D(352, '09:00'), 'holiday banner on', () => change(holidayKey, 'production', as('grace'), (c) => void (c.enabled = true), { comment: 'Holiday shipping banner goes live' }));
  op(D(330, '08:30'), 'holiday banner off', () => change(holidayKey, 'production', as('grace'), (c) => void (c.enabled = false), { comment: 'Holidays are over' }));
  op(D(325, '11:00'), 'holiday banner archived', async () => setArchived(ctx, await loadFlag(db, holidayKey), true, as('grace')));

  // ---------------------------------------------------------------- long-lived flags

  op(D(120, '11:20'), 'maintenance mode', () =>
    create('ada', {
      key: 'ops-maintenance-mode',
      name: 'Maintenance mode',
      description: 'Kill switch: checkout answers 503 with a maintenance page while it is on. For failovers and incidents only.',
      tags: ['ops', 'kill-switch'],
      temporary: false,
      serviceId: kit.story.services.checkout,
    }),
  );
  op(D(21, '22:00'), 'maintenance drill on', () => change('ops-maintenance-mode', 'staging', as('ada'), (c) => void (c.enabled = true), { comment: 'Database failover drill' }));
  op(D(21, '22:45'), 'maintenance drill off', () => change('ops-maintenance-mode', 'staging', as('ada'), (c) => void (c.enabled = false), { comment: 'Drill finished: failover took 41 s' }));

  op(D(100, '14:10'), 'recs carousel', () =>
    create('alan', {
      key: 'recs-carousel-v1',
      name: 'Recommendations carousel',
      description: 'The "You may also like" carousel on the home page.',
      tags: ['storefront', 'recommendations'],
      clientSide: true,
    }),
  );
  op(D(95, '11:00'), 'recs staging', () => change('recs-carousel-v1', 'staging', as('alan'), (c) => void (c.enabled = true)));
  op(D(90, '10:00'), 'recs production', () => change('recs-carousel-v1', 'production', as('alan'), (c) => void (c.enabled = true), { comment: 'Carousel for everyone' }));
  op(D(12, '15:05'), 'recs off', () =>
    change('recs-carousel-v1', 'production', as('alan'), (c) => void (c.enabled = false), { comment: 'Removed from the home page in shop-web 4.12' }),
  );

  // ---------------------------------------------------------------- a progressive rollout that finished weeks ago

  op(D(70, '09:40'), 'autocomplete', () =>
    create('alan', {
      key: 'search-autocomplete-v2',
      name: 'Search autocomplete v2',
      description: 'Typo-tolerant suggestions from the new suggester service.',
      tags: ['search'],
      clientSide: true,
      serviceId: kit.story.services.search,
    }),
  );
  op(D(69, '10:00'), 'autocomplete development', () => change('search-autocomplete-v2', 'development', as('alan'), (c) => void (c.enabled = true)));
  op(D(60, '11:00'), 'autocomplete staging', () => change('search-autocomplete-v2', 'staging', as('alan'), (c) => void (c.enabled = true)));
  op(D(47, '10:00'), 'autocomplete rollout', async () => {
    const r = await startRollout(
      ctx,
      await loadFlag(db, 'search-autocomplete-v2'),
      {
        envKey: 'production',
        ruleId: null,
        variation: 'on',
        steps: [
          { percent: 10, minutes: 60 },
          { percent: 50, minutes: 120 },
          { percent: 100, minutes: 0 },
        ],
        comment: 'Suggester p95 is 18 ms in staging; rolling out',
      },
      as('alan'),
    );
    rollouts.autocomplete = r.id;
  });
  op(D(47, '11:00'), 'autocomplete 50%', () => advanceRollout(ctx, rollouts.autocomplete, engine('alan')));
  op(D(47, '13:00'), 'autocomplete 100%', () => advanceRollout(ctx, rollouts.autocomplete, engine('alan')));

  op(D(60, '16:20'), 'legacy cart', () =>
    create('katherine', {
      key: 'legacy-cart-api',
      name: 'Legacy cart API',
      description: 'Routes cart reads back to the v1 cart API during the cart migration.',
      tags: ['checkout', 'migration'],
      serviceId: kit.story.services.checkout,
    }),
  );

  // ---------------------------------------------------------------- segments

  op(D(41, '10:15'), 'enterprise segment', () =>
    createSegment(
      ctx,
      {
        key: 'enterprise-accounts',
        name: 'Enterprise accounts',
        description: 'Customers on the Enterprise plan, plus accounts sales asked us to treat the same way.',
        included: ['user-0042'],
        excluded: [],
        rules: [{ id: shortId(), conditions: [cond('plan', 'in', ['enterprise'])] }],
        tags: ['sales'],
      },
      as('alan'),
    ),
  );
  op(D(40, '15:30'), 'staff segment', () =>
    createSegment(
      ctx,
      {
        key: 'internal-staff',
        name: 'Internal staff',
        description: 'Acme employees (an @acme.com address). Contractors are left out.',
        included: [],
        excluded: ['contractor-7731'],
        rules: [{ id: shortId(), conditions: [cond('email', 'ends_with', ['@acme.com'])] }],
        tags: ['internal'],
      },
      as('ada'),
    ),
  );
  op(D(35, '11:00'), 'beta segment', () =>
    createSegment(
      ctx,
      {
        key: 'beta-testers',
        name: 'Beta testers',
        description: 'Customers who opted in to beta features, plus a few hand-picked accounts.',
        included: ['user-0117', 'user-0388', 'user-1024'],
        excluded: [],
        rules: [{ id: shortId(), conditions: [cond('beta_opt_in', 'in', ['true'])] }],
        tags: ['beta'],
      },
      as('grace'),
    ),
  );
  op(D(29, '09:30'), 'eu segment', () =>
    createSegment(
      ctx,
      {
        key: 'eu-customers',
        name: 'EU customers',
        description: 'Customers whose billing country is in the European Union.',
        included: [],
        excluded: [],
        rules: [{ id: shortId(), conditions: [cond('country', 'in', EU)] }],
        tags: ['compliance'],
      },
      as('grace'),
    ),
  );

  // ---------------------------------------------------------------- targeting, approvals and a schedule

  op(D(30, '14:00'), '3ds', () =>
    create('grace', {
      key: 'payments-3ds-challenge',
      name: '3-D Secure challenge',
      description: 'Asks for a 3-D Secure challenge at payment (strong customer authentication).',
      tags: ['payments', 'compliance'],
      temporary: false,
      serviceId: kit.story.services.payments,
    }),
  );
  const euOnly = (c: FlagEnvConfig) => {
    c.rules = [rule('EU customers', [inSeg('eu-customers')], { variation: 'on' })];
    c.fallthrough = { variation: 'off' };
    c.enabled = true;
  };
  op(D(29, '16:00'), '3ds staging', () => change('payments-3ds-challenge', 'staging', as('grace'), euOnly, { comment: 'SCA for EU customers' }));
  op(D(28, '10:00'), '3ds production', () => change('payments-3ds-challenge', 'production', as('grace'), euOnly, { comment: 'SCA for EU customers' }));
  op(T(100), '3ds uk rule', () =>
    change('payments-3ds-challenge', 'production', as('grace'), (c) => void c.rules.push(rule('UK customers', [cond('country', 'in', ['GB'])], { variation: 'on' })), {
      comment: 'The UK keeps SCA after Brexit: challenge GB cards too',
      expect: 'pending',
    }),
  );

  op(D(30, '11:00'), 'results per page', () =>
    create('alan', {
      key: 'search-results-per-page',
      name: 'Search results per page',
      description: 'How many results a search page shows.',
      type: 'number',
      variations: [
        { key: 'standard', value: 24, name: '24 results' },
        { key: 'extended', value: 48, name: '48 results' },
      ],
      defaultOnVariation: 'extended',
      defaultOffVariation: 'standard',
      tags: ['search'],
      temporary: false,
      serviceId: kit.story.services.search,
    }),
  );
  op(D(27, '11:00'), 'results enterprise', () =>
    change(
      'search-results-per-page',
      'production',
      as('alan'),
      (c) => {
        c.rules = [rule('Enterprise accounts', [inSeg('enterprise-accounts')], { variation: 'extended' })];
        c.fallthrough = { variation: 'standard' };
        c.enabled = true;
      },
      { comment: 'Enterprise buyers page through long catalogs' },
    ),
  );
  op(D(20, '14:00'), 'results split', () =>
    change('search-results-per-page', 'production', as('alan'), (c) => void (c.fallthrough = split(['standard', 85_000], ['extended', 15_000])), {
      comment: '15% of everyone else gets 48 results',
    }),
  );
  op(T(150), 'results qa targets', async () => {
    resultsChange = await change('search-results-per-page', 'production', as('katherine'), (c) => void (c.targets = [{ variation: 'extended', values: ['qa-katherine', 'qa-bot-1'] }]), {
      comment: 'QA accounts need the long result pages for the pagination tests',
      expect: 'pending',
    });
  });
  op(T(135), 'results approved', () => approveChange(ctx, resultsChange, as('ada'), 'Fine for the QA accounts'));

  op(T(160), 'production approvals', () => updateEnvironment(ctx, 'production', { requireApproval: true }, as('ada')));

  // ---------------------------------------------------------------- an experiment that shipped

  op(D(25, '15:00'), 'express pay', () =>
    create('katherine', {
      key: 'checkout-express-pay',
      name: 'Express pay at checkout',
      description: 'Apple Pay and Google Pay buttons on the payment step.',
      tags: ['checkout', 'experiment'],
      clientSide: true,
      serviceId: kit.story.services.checkout,
    }),
  );
  op(D(24, '09:00'), 'express pay split', () =>
    change(
      'checkout-express-pay',
      'production',
      as('katherine'),
      (c) => {
        c.fallthrough = split(['off', 50_000], ['on', 50_000]);
        c.enabled = true;
      },
      { comment: '50/50 for the express pay experiment' },
    ),
  );
  op(D(24, '09:03'), 'express pay experiment', async () => {
    const e = await createExperiment(
      ctx,
      await loadFlag(db, 'checkout-express-pay'),
      {
        name: 'Express pay at checkout',
        hypothesis: 'One-tap wallets on the payment step raise checkout completion without lowering revenue per visitor.',
        envKey: 'production',
        controlVariation: 'off',
        variations: ['off', 'on'],
        metrics: [
          { id: 'checkout', name: 'Checkout completed', kind: 'conversion', source: 'events', query: 'checkout_completed', unitField: '', higherIsBetter: true },
          { id: 'revenue', name: 'Revenue per visitor', kind: 'mean', source: 'events', query: 'checkout_completed', unitField: '', higherIsBetter: true },
        ],
        confidence: 0.95,
      },
      as('katherine'),
    );
    experiments.express = e.id;
  });
  op(D(24, '09:05'), 'express pay experiment start', async () => setExperimentStatus(ctx, await experimentRow(ctx, experiments.express), 'running', as('katherine')));
  op(D(3, '10:30'), 'express pay experiment stop', async () =>
    setExperimentStatus(
      ctx,
      await experimentRow(ctx, experiments.express),
      'stopped',
      as('katherine'),
      'Ship it: express pay lifts checkout completion by about 4 points, and revenue per visitor does not drop.',
    ),
  );
  op(D(3, '10:35'), 'express pay shipped', () =>
    change('checkout-express-pay', 'production', as('katherine'), (c) => void (c.fallthrough = { variation: 'on' }), { comment: 'Shipping express pay to everyone after the experiment' }),
  );

  // ---------------------------------------------------------------- a JSON flag with a scheduled change

  op(D(20, '10:00'), 'pricing banner', () =>
    create('grace', {
      key: 'pricing-banner',
      name: 'Pricing banner',
      description: 'The promotion strip above the storefront header: text, tone, link and an optional code.',
      type: 'json',
      variations: [
        { key: 'none', value: { show: false }, name: 'No banner' },
        { key: 'free-shipping', value: { show: true, text: 'Free shipping on orders over $50', tone: 'info', href: '/shipping' }, name: 'Free shipping' },
        {
          key: 'winter-sale',
          value: { show: true, text: 'Winter sale: 20% off outerwear', tone: 'promo', href: '/sale/winter', code: 'WINTER20' },
          name: 'Winter sale',
        },
      ],
      defaultOnVariation: 'free-shipping',
      defaultOffVariation: 'none',
      tags: ['storefront', 'marketing'],
      temporary: false,
      clientSide: true,
    }),
  );
  op(D(19, '09:00'), 'pricing banner on', () =>
    change(
      'pricing-banner',
      'production',
      as('grace'),
      (c) => {
        c.fallthrough = { variation: 'none' };
        c.enabled = true;
      },
      { comment: 'Wired up; nothing shown yet' },
    ),
  );
  op(D(5, '09:00'), 'free shipping', () =>
    change('pricing-banner', 'production', as('grace'), (c) => void (c.fallthrough = { variation: 'free-shipping' }), { comment: 'Free shipping promotion' }),
  );
  op(T(26 * 60), 'winter sale scheduled', () =>
    change('pricing-banner', 'production', as('grace'), (c) => void (c.fallthrough = { variation: 'winter-sale' }), {
      comment: 'Winter sale starts at 08:00 UTC',
      scheduleAt: new Date(Math.ceil((NOW + 6 * HOUR - 8 * HOUR) / DAY) * DAY + 8 * HOUR),
      expect: 'scheduled',
    }),
  );
  op(T(25 * 60 + 50), 'winter sale experiment', async () =>
    createExperiment(
      ctx,
      await loadFlag(db, 'pricing-banner'),
      {
        name: 'Winter sale banner',
        hypothesis: 'A sale banner with a code converts better than the free shipping message.',
        envKey: 'production',
        controlVariation: 'free-shipping',
        variations: ['free-shipping', 'winter-sale'],
        metrics: [
          { id: 'orders', name: 'Order completed', kind: 'conversion', source: 'events', query: 'order_completed', unitField: '', higherIsBetter: true },
          { id: 'revenue', name: 'Revenue per visitor', kind: 'mean', source: 'events', query: 'order_completed', unitField: '', higherIsBetter: true },
        ],
        confidence: 0.95,
      },
      as('grace'),
    ),
  );

  // ---------------------------------------------------------------- a guarded rollout in progress

  op(D(16, '13:00'), 'dark mode', () =>
    create('ada', {
      key: 'web-dark-mode',
      name: 'Dark mode',
      description: 'The dark theme for the storefront, following the system setting.',
      tags: ['storefront', 'ui'],
      clientSide: true,
    }),
  );
  op(D(15, '10:00'), 'dark mode development', () => change('web-dark-mode', 'development', as('ada'), (c) => void (c.enabled = true)));
  op(D(14, '11:00'), 'dark mode beta', () =>
    change(
      'web-dark-mode',
      'production',
      as('ada'),
      (c) => {
        c.rules = [rule('Beta testers', [inSeg('beta-testers')], { variation: 'on' })];
        c.fallthrough = { variation: 'off' };
        c.enabled = true;
      },
      { comment: 'Beta testers first' },
    ),
  );
  op(T(65), 'dark mode guard', async () =>
    updateFlagSettings(
      ctx,
      await loadFlag(db, 'web-dark-mode'),
      { guard: { errorRateDelta: 2, minSamples: 200, action: 'rollback', channelIds: [kit.story.opsChannelId] } },
      as('ada'),
    ),
  );
  op(T(60), 'dark mode rollout', async () => {
    const r = await startRollout(
      ctx,
      await loadFlag(db, 'web-dark-mode'),
      {
        envKey: 'production',
        ruleId: null,
        variation: 'on',
        steps: [
          { percent: 10, minutes: 45 },
          { percent: 25, minutes: 30 },
          { percent: 50, minutes: 60 },
          { percent: 100, minutes: 0 },
        ],
        comment: 'Dark mode for everyone; the guard rolls back if errors rise',
      },
      as('ada'),
    );
    rollouts.dark = r.id;
  });
  op(T(15), 'dark mode 25%', () => advanceRollout(ctx, rollouts.dark, engine('ada')));

  // ---------------------------------------------------------------- a rollout its guard paused during the outage

  op(D(14, '16:00'), 'new checkout', () =>
    create('katherine', {
      key: 'new-checkout',
      name: 'New checkout flow',
      description: 'The single-page checkout with the new payments client.',
      tags: ['checkout'],
      serviceId: kit.story.services.checkout,
    }),
  );
  op(D(11, '10:00'), 'new checkout development', () => change('new-checkout', 'development', as('katherine'), (c) => void (c.enabled = true)));
  op(D(5, '15:00'), 'new checkout staging', () => change('new-checkout', 'staging', as('katherine'), (c) => void (c.enabled = true), { comment: 'Load test passed' }));
  op(T(180), 'new checkout guard', async () => {
    const mons = await db
      .select({ id: monitors.id, name: monitors.name })
      .from(monitors)
      .where(inArray(monitors.name, ['Payments gateway', 'Checkout API health']));
    const slo = await db.select({ id: slos.id }).from(slos).where(eq(slos.name, 'Checkout availability'));
    paymentsMonitorFound = mons.some((m) => m.name === 'Payments gateway');
    const guard: Partial<FlagGuard> = {
      monitorIds: mons.map((m) => m.id),
      sloIds: slo.map((s) => s.id),
      action: 'pause',
      channelIds: [kit.story.opsChannelId],
      page: false,
      errorRateDelta: 2,
      minSamples: 200,
    };
    await updateFlagSettings(ctx, await loadFlag(db, 'new-checkout'), { guard }, as('katherine'));
  });
  op(T(170), 'new checkout rollout', async () => {
    const flag = await loadFlag(db, 'new-checkout');
    const guard = guardOf(flag.guard);
    // The preflight checks monitors as they are now (the outage); back then they were fine.
    const r = await startRollout(
      ctx,
      { ...flag, guard: { ...guard, monitorIds: [], sloIds: [] } },
      { envKey: 'production', ruleId: null, variation: 'on', comment: 'Staging soaked for 4 days; default steps' },
      as('katherine'),
    );
    rollouts.checkout = r.id;
    await db.update(flagRollouts).set({ guard }).where(eq(flagRollouts.id, r.id));
  });
  op(T(140), 'new checkout 5%', () => advanceRollout(ctx, rollouts.checkout, engine('katherine')));
  op(T(80), 'new checkout 25%', () => advanceRollout(ctx, rollouts.checkout, engine('katherine')));
  op(T(33), 'new checkout guard trip', async () => {
    const r = await rolloutById(ctx, rollouts.checkout);
    const reason = paymentsMonitorFound ? 'Monitor "Payments gateway" is down' : 'Error rate of "on" is 7.42% vs 1.81% for "off" (threshold +2 points)';
    await pauseRollout(ctx, r, systemActor('guard', 'Opsvorn guard'), reason, { guard: true });
    const flag = await loadFlag(db, 'new-checkout');
    await db.insert(auditLog).values({
      userId: null,
      action: 'flag.guard_tripped',
      entityType: 'feature_flag',
      entityId: flag.id,
      meta: { key: flag.key, env: r.envKey, rolloutId: r.id, action: 'pause', reason },
    });
  });

  // ---------------------------------------------------------------- an experiment still running

  op(D(10, '09:00'), 'search ranking', () =>
    create('alan', {
      key: 'search-ranking',
      name: 'Search ranking',
      description: 'Which ranker orders search results: BM25, semantic (embeddings) or a hybrid of both.',
      type: 'string',
      variations: [
        { key: 'bm25', value: 'bm25', name: 'BM25 (current)' },
        { key: 'semantic', value: 'semantic', name: 'Semantic' },
        { key: 'hybrid', value: 'hybrid', name: 'Hybrid' },
      ],
      defaultOnVariation: 'semantic',
      defaultOffVariation: 'bm25',
      tags: ['search', 'experiment'],
      serviceId: kit.story.services.search,
    }),
  );
  op(D(10, '11:00'), 'search ranking staff', () =>
    change(
      'search-ranking',
      'production',
      as('alan'),
      (c) => {
        c.rules = [rule('Internal staff', [inSeg('internal-staff')], { variation: 'hybrid' })];
        c.fallthrough = { variation: 'bm25' };
        c.enabled = true;
      },
      { comment: 'Dogfooding the hybrid ranker' },
    ),
  );
  op(D(9, '10:00'), 'search ranking split', () =>
    change('search-ranking', 'production', as('alan'), (c) => void (c.fallthrough = split(['bm25', 33_334], ['semantic', 33_333], ['hybrid', 33_333])), {
      comment: 'Three-way split for the ranking experiment',
    }),
  );
  op(D(9, '10:02'), 'search ranking experiment', async () => {
    const e = await createExperiment(
      ctx,
      await loadFlag(db, 'search-ranking'),
      {
        name: 'Semantic search ranking',
        hypothesis: 'Semantic ranking gets more result clicks and fewer zero-result searches than BM25, without hurting revenue.',
        envKey: 'production',
        controlVariation: 'bm25',
        variations: ['bm25', 'semantic', 'hybrid'],
        metrics: [
          { id: 'clicks', name: 'Result clicked', kind: 'conversion', source: 'events', query: 'search_result_clicked', unitField: '', higherIsBetter: true },
          { id: 'zero', name: 'Zero-result search', kind: 'conversion', source: 'events', query: 'search_zero_results', unitField: '', higherIsBetter: false },
          { id: 'revenue', name: 'Revenue per searcher', kind: 'mean', source: 'events', query: 'order_completed', unitField: '', higherIsBetter: true },
        ],
        confidence: 0.95,
      },
      as('alan'),
    );
    experiments.ranking = e.id;
  });
  op(D(9, '10:05'), 'search ranking experiment start', async () => setExperimentStatus(ctx, await experimentRow(ctx, experiments.ranking), 'running', as('alan')));
  op(T(125), 'search ranking ship request', async () => {
    rankingChange = await change('search-ranking', 'production', as('alan'), (c) => void (c.fallthrough = { variation: 'semantic' }), {
      comment: 'Semantic wins on clicks and zero-result searches; ship it',
      expect: 'pending',
    });
  });
  op(T(110), 'search ranking rejected', () =>
    rejectChange(ctx, rankingChange, as('ada'), 'The experiment is still running and revenue is inconclusive; let it reach its sample size first.'),
  );

  // ---------------------------------------------------------------- code references

  const sha = () => Array.from({ length: 40 }, () => Math.floor(R() * 16).toString(16)).join('');
  const refs = (repository: string, list: CodeRefUpload['refs']) => () => replaceCodeRefs(ctx, { repository, branch: 'main', commit: sha(), refs: list });
  op(
    T(6 * 60),
    'search-service refs',
    refs('acme/search-service', [
      { flagKey: 'search-ranking', path: 'src/ranking/strategy.ts', line: 18, snippet: "const strategy = await flags.getStringValue('search-ranking', 'bm25', { targetingKey: userId });" },
      { flagKey: 'search-ranking', path: 'src/api/search.ts', line: 64, snippet: "span.setAttribute('feature_flag.search-ranking', await flags.getStringValue('search-ranking', 'bm25', evalCtx));" },
      { flagKey: 'search-results-per-page', path: 'src/api/search.ts', line: 41, snippet: "const pageSize = await flags.getNumberValue('search-results-per-page', 24, evalCtx);" },
      { flagKey: 'search-autocomplete-v2', path: 'src/api/suggest.ts', line: 12, snippet: '// TODO(search-autocomplete-v2): delete the v1 suggester once the rollout is done' },
      { flagKey: 'search-autocomplete-v2', path: 'src/api/suggest.ts', line: 27, snippet: "const v2 = await flags.getBooleanValue('search-autocomplete-v2', false, evalCtx);" },
    ]),
  );
  op(
    T(5 * 60),
    'shop-web refs',
    refs('acme/shop-web', [
      { flagKey: 'web-dark-mode', path: 'src/theme/ThemeProvider.tsx', line: 22, snippet: "const darkMode = useBooleanFlagValue('web-dark-mode', false);" },
      { flagKey: 'web-dark-mode', path: 'src/components/ThemeToggle.tsx', line: 9, snippet: "if (!useBooleanFlagValue('web-dark-mode', false)) return null;" },
      { flagKey: 'checkout-express-pay', path: 'src/checkout/PaymentStep.tsx', line: 47, snippet: "const expressPay = useBooleanFlagValue('checkout-express-pay', false);" },
      { flagKey: 'pricing-banner', path: 'src/components/PromoBanner.tsx', line: 15, snippet: "const banner = useObjectFlagValue('pricing-banner', { show: false });" },
      { flagKey: 'search-autocomplete-v2', path: 'src/search/SearchBox.tsx', line: 33, snippet: "const autocompleteV2 = useBooleanFlagValue('search-autocomplete-v2', false);" },
      { flagKey: holidayKey, path: 'src/components/HolidayBanner.tsx', line: 8, snippet: `const show = useBooleanFlagValue('${holidayKey}', false);` },
    ]),
  );
  op(
    T(3 * 60 + 30),
    'checkout-service refs',
    refs('acme/checkout-service', [
      { flagKey: 'new-checkout', path: 'internal/checkout/handler.go', line: 58, snippet: 'if flags.BooleanValue(ctx, "new-checkout", false, evalCtx) {' },
      { flagKey: 'new-checkout', path: 'internal/checkout/v2/flow.go', line: 21, snippet: 'enabled := flags.BooleanValue(ctx, "new-checkout", false, evalCtx)' },
      { flagKey: 'ops-maintenance-mode', path: 'internal/middleware/maintenance.go', line: 14, snippet: 'if flags.BooleanValue(r.Context(), "ops-maintenance-mode", false, evalCtx) {' },
      { flagKey: 'payments-3ds-challenge', path: 'internal/payments/threeds.go', line: 33, snippet: 'challenge := flags.BooleanValue(ctx, "payments-3ds-challenge", false, evalCtx)' },
      { flagKey: 'legacy-cart-api', path: 'internal/cart/legacy.go', line: 19, snippet: 'if flags.BooleanValue(ctx, "legacy-cart-api", false, evalCtx) {' },
    ]),
  );

  ops.sort((a, b) => a[0] - b[0]);
  for (const [t, label, fn] of ops) await at(t, label, fn);

  const used = async (id: string, t: number) => void (id && (await db.update(flagSdkKeys).set({ lastUsedAt: new Date(t) }).where(eq(flagSdkKeys.id, id))));
  const end = Date.now();
  await used(keys.prodServer, end - 12_000);
  await used(keys.web, end - 4_000);
  await used(keys.staging, end - 3 * MIN);
  await used(keys.dev, end - (2 * 60 + 17) * MIN);
  await used(keys.oldWeb, D(20, '09:10'));

  // ---------------------------------------------------------------- 30 days of evaluations

  const P = (from: number, mix: Record<string, number>): Phase => ({ from, mix });
  const TRAFFIC: Record<string, Traffic> = {
    'ops-maintenance-mode': { rate: 600, phases: [P(D(120, '11:20'), { off: 1 })] },
    'recs-carousel-v1': { rate: 150, phases: [P(D(100, '14:10'), { off: 1 }), P(D(90, '10:00'), { on: 1 })], until: D(12, '15:05') },
    'search-autocomplete-v2': {
      rate: 220,
      phases: [P(D(70, '09:40'), { off: 1 }), P(D(47, '10:00'), { on: 0.1, off: 0.9 }), P(D(47, '11:00'), { on: 0.5, off: 0.5 }), P(D(47, '13:00'), { on: 1 })],
    },
    'search-results-per-page': {
      rate: 260,
      phases: [P(D(30, '11:00'), { standard: 1 }), P(D(27, '11:00'), { standard: 0.95, extended: 0.05 }), P(D(20, '14:00'), { standard: 0.8075, extended: 0.1925 })],
    },
    'payments-3ds-challenge': { rate: 35, phases: [P(D(30, '14:00'), { off: 1 }), P(D(28, '10:00'), { on: 0.3, off: 0.7 })] },
    'checkout-express-pay': { rate: 90, phases: [P(D(25, '15:00'), { off: 1 }), P(D(24, '09:00'), { on: 0.5, off: 0.5 }), P(D(3, '10:35'), { on: 1 })] },
    'pricing-banner': { rate: 300, phases: [P(D(20, '10:00'), { none: 1 }), P(D(5, '09:00'), { 'free-shipping': 1 })] },
    'web-dark-mode': {
      rate: 400,
      phases: [P(D(16, '13:00'), { off: 1 }), P(D(14, '11:00'), { on: 0.03, off: 0.97 }), P(T(60), { on: 0.127, off: 0.873 }), P(T(15), { on: 0.2725, off: 0.7275 })],
    },
    'new-checkout': {
      rate: 120,
      phases: [P(D(14, '16:00'), { off: 1 }), P(T(170), { on: 0.01, off: 0.99 }), P(T(140), { on: 0.05, off: 0.95 }), P(T(80), { on: 0.25, off: 0.75 })],
    },
    'search-ranking': {
      rate: 180,
      phases: [P(D(10, '09:00'), { bm25: 1 }), P(D(10, '11:00'), { bm25: 0.99, hybrid: 0.01 }), P(D(9, '10:00'), { bm25: 0.33, semantic: 0.33, hybrid: 0.34 })],
    },
  };
  const mixAt = (tr: Traffic, t: number): Record<string, number> | null => {
    if (tr.until !== undefined && t >= tr.until) return null;
    let mix: Record<string, number> | null = null;
    for (const p of tr.phases) if (p.from <= t) mix = p.mix;
    return mix;
  };

  // Coarse buckets far back, minutes for the last hour (what each chart range reads at its finest).
  const floorTo = (t: number, step: number) => Math.floor(t / step) * step;
  const zones: Array<[until: number, step: number]> = [
    [floorTo(NOW - 14 * DAY, DAY), 3 * HOUR],
    [floorTo(NOW - 49 * HOUR, HOUR), HOUR],
    [floorTo(NOW - 4.5 * HOUR, 15 * MIN), 15 * MIN],
    [floorTo(NOW - 60 * MIN, 15 * MIN), 5 * MIN],
    [end, MIN],
  ];
  const buckets: Array<[from: number, to: number]> = [];
  let cursor = Math.ceil((NOW - 30 * DAY) / (3 * HOUR)) * 3 * HOUR;
  for (const [until, step] of zones) {
    while (cursor < until) {
      const to = Math.min(cursor + step, until);
      buckets.push([cursor, to]);
      cursor = to;
    }
  }

  const exposureRows: Array<typeof flagExposures.$inferInsert> = [];
  for (const [flagKey, tr] of Object.entries(TRAFFIC)) {
    for (const [from, to] of buckets) {
      const mid = (from + to) / 2;
      const mix = mixAt(tr, mid);
      if (!mix) continue;
      const base = ((tr.rate * (to - from)) / MIN) * diurnal(mid) * (0.95 + 0.1 * R());
      for (const [variant, share] of Object.entries(mix)) {
        const count = Math.round(base * share);
        if (count > 0) exposureRows.push({ flagKey, envKey: 'production', variant, minute: new Date(from), count });
      }
    }
  }
  for (let i = 0; i < exposureRows.length; i += 2000) await db.insert(flagExposures).values(exposureRows.slice(i, i + 2000)).onConflictDoNothing();

  const usageRows: Array<typeof flagUsage.$inferInsert> = [];
  for (const [flagKey, tr] of Object.entries(TRAFFIC)) {
    const first = tr.phases[0]!.from;
    const minutes = (Math.min(tr.until ?? end, end) - first) / MIN;
    usageRows.push({ flagKey, envKey: 'production', lastEvaluatedAt: new Date(tr.until ?? end - R() * 30_000), evaluations: Math.round(tr.rate * minutes) });
    if (flagKey !== 'recs-carousel-v1') {
      usageRows.push({ flagKey, envKey: 'staging', lastEvaluatedAt: new Date(end - (1 + R() * 5) * MIN), evaluations: Math.round((tr.rate / 40) * minutes) });
    }
  }
  usageRows.push({ flagKey: holidayKey, envKey: 'production', lastEvaluatedAt: new Date(D(330, '08:30')), evaluations: Math.round((250 * (D(330, '08:30') - D(352, '09:00'))) / MIN) });
  for (const flagKey of ['search-autocomplete-v2', 'web-dark-mode', 'new-checkout', 'search-ranking']) {
    usageRows.push({ flagKey, envKey: 'development', lastEvaluatedAt: new Date(end - (2 + R() * 28) * HOUR), evaluations: 200 + Math.round(R() * 4000) });
  }
  await db.insert(flagUsage).values(usageRows).onConflictDoNothing();

  // ---------------------------------------------------------------- experiment units and track events

  const prod = await envSnapshot(ctx, 'production');
  if (!prod) throw new Error('No production flags snapshot');
  const gauss = () => Math.sqrt(-2 * Math.log(1 - R())) * Math.cos(2 * Math.PI * R());
  const money = (mu: number, sigma: number) => Math.round(Math.exp(mu + sigma * gauss()) * 100) / 100;
  /** A time in [lo, hi), more often at busy hours. */
  const busyTime = (lo: number, hi: number) => {
    for (;;) {
      const t = lo + R() * (hi - lo);
      if (R() * 1.35 < diurnal(t)) return t;
    }
  };
  const unitRows: Array<typeof flagExposureUnits.$inferInsert> = [];
  const eventRows: Array<typeof flagTrackEvents.$inferInsert> = [];
  const track = (name: string, unitKey: string, t: number, value: number | null = null) => void eventRows.push({ envKey: 'production', name, unitKey, value, ts: new Date(t) });

  const arms: Record<Arm, Array<{ key: string; first: number }>> = { bm25: [], semantic: [], hybrid: [] };
  const rankingFrom = D(9, '10:05') + MIN;
  for (let i = 1; i <= 3600; i++) {
    const key = `u-${String(i).padStart(5, '0')}`;
    const first = busyTime(rankingFrom, NOW - 10 * MIN);
    const variant = (evaluateFlag(prod.doc, 'search-ranking', { targetingKey: key }).variant ?? 'bm25') as Arm;
    unitRows.push({ experimentId: experiments.ranking, unitKey: key, variant, firstSeen: new Date(first) });
    (arms[variant] ?? arms.bm25).push({ key, first });
  }
  const after = (first: number, maxMinutes: number) => Math.min(first + (1 + R() * (maxMinutes - 1)) * MIN, NOW - MIN);
  for (const arm of Object.keys(arms) as Arm[]) {
    const p = RANKING[arm];
    for (const u of pickExact(arms[arm], p.click, R)) {
      const n = 1 + Math.floor(R() * 3);
      for (let k = 0; k < n; k++) track('search_result_clicked', u.key, after(u.first, 180));
    }
    for (const u of pickExact(arms[arm], p.zero, R)) track('search_zero_results', u.key, after(u.first, 180));
    for (const u of pickExact(arms[arm], p.buy, R)) track('order_completed', u.key, after(u.first, 180), money(Math.log(55), 0.55));
  }

  const express: Array<{ key: string; first: number; variant: 'off' | 'on' }> = [];
  for (let i = 1; i <= 2800; i++) {
    express.push({ key: `v-${String(i).padStart(5, '0')}`, first: busyTime(D(24, '09:05') + MIN, D(3, '09:30')), variant: R() < 0.5 ? 'off' : 'on' });
  }
  const mixed = new Set(pickExact(express, 7 / 2800, R).map((u) => u.key));
  for (const u of express) unitRows.push({ experimentId: experiments.express, unitKey: u.key, variant: u.variant, firstSeen: new Date(u.first), mixed: mixed.has(u.key) });
  const clean = express.filter((u) => !mixed.has(u.key));
  for (const [variant, rate, mu] of [
    ['off', 0.618, Math.log(73) - 0.125],
    ['on', 0.659, Math.log(70) - 0.125],
  ] as const) {
    for (const u of pickExact(
      clean.filter((x) => x.variant === variant),
      rate,
      R,
    )) {
      track('checkout_completed', u.key, u.first + (1 + R() * 49) * MIN, money(mu, 0.5));
    }
  }
  for (let i = 0; i < unitRows.length; i += 2000) await db.insert(flagExposureUnits).values(unitRows.slice(i, i + 2000)).onConflictDoNothing();
  for (let i = 0; i < eventRows.length; i += 2000) await db.insert(flagTrackEvents).values(eventRows.slice(i, i + 2000));

  // ---------------------------------------------------------------- the live feed

  const pr = rng(0xc0ffee);
  const pick = <T>(list: T[]) => list[Math.floor(pr() * list.length)]!;
  const POOL: EvalContext[] = Array.from({ length: 2000 }, (_, i) => {
    const key = `user-${String(i + 1).padStart(4, '0')}`;
    const c = pr();
    const p = pr();
    return {
      targetingKey: key,
      country: c < 0.3 ? pick(EU_BIG) : c < 0.4 ? 'GB' : c < 0.75 ? 'US' : pick(ELSEWHERE),
      plan: p < 0.7 ? 'free' : p < 0.95 ? 'pro' : 'enterprise',
      email: pr() < 0.01 ? `${key}@acme.com` : `${key}@example.com`,
      beta_opt_in: pr() < 0.03 ? 'true' : 'false',
    };
  });
  const NOT_LIVE = new Set(['recs-carousel-v1', 'legacy-cart-api', holidayKey]);
  let live = new Map<string, Record<string, number>>();
  let liveRevision = -1;
  const shareTable = (doc: FlagsSnapshot) => {
    const out = new Map<string, Record<string, number>>();
    for (const key of Object.keys(doc.flags)) {
      if (NOT_LIVE.has(key)) continue;
      const counts: Record<string, number> = {};
      for (const c of POOL) {
        const v = evaluateFlag(doc, key, c).variant;
        if (v) counts[v] = (counts[v] ?? 0) + 1;
      }
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      if (total) out.set(key, Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, n / total])));
    }
    return out;
  };
  const refreshShares = async () => {
    const snap = await envSnapshot(ctx, 'production');
    if (snap && snap.revision !== liveRevision) {
      live = shareTable(snap.doc);
      liveRevision = snap.revision;
    }
    return snap;
  };
  await refreshShares();

  let last = end;
  let unitSeq = 3600;
  const queue: Array<{ due: number; ev: TrackEvent }> = [];
  async function tick(): Promise<void> {
    const now = Date.now();
    const snap = await refreshShares();
    // Evaluations since the last tick, per minute (at most 10 minutes back, e.g. after a sleep).
    for (let t = Math.max(last, now - 10 * MIN); t < now; ) {
      const to = Math.min(now, floorTo(t, MIN) + MIN);
      const list: Exposure[] = [];
      for (const [flagKey, shares] of live) {
        const rate = TRAFFIC[flagKey]?.rate ?? 40;
        for (const [variant, share] of Object.entries(shares)) {
          const x = ((rate * (to - t)) / MIN) * diurnal(t) * share;
          const count = Math.floor(x) + (Math.random() < x % 1 ? 1 : 0);
          if (count > 0) list.push({ flagKey, variant, count });
        }
      }
      await recordExposures(ctx, 'production', list, { at: Math.floor((t + to) / 2) });
      t = to;
    }
    last = now;
    if (snap) {
      const units: Exposure[] = [];
      const later = () => now + (1 + Math.random() * 19) * MIN;
      for (let n = 1 + Math.floor(Math.random() * 3); n > 0; n--) {
        const unit = `u-${String(++unitSeq).padStart(5, '0')}`;
        const variant = evaluateFlag(snap.doc, 'search-ranking', { targetingKey: unit }).variant;
        if (!variant) continue;
        units.push({ flagKey: 'search-ranking', variant, count: 0, units: [unit] });
        const p = RANKING[variant as Arm] ?? RANKING.bm25;
        if (Math.random() < p.click) for (let k = 1 + Math.floor(Math.random() * 3); k > 0; k--) queue.push({ due: later(), ev: { name: 'search_result_clicked', unit } });
        if (Math.random() < p.zero) queue.push({ due: later(), ev: { name: 'search_zero_results', unit } });
        if (Math.random() < p.buy) {
          const value = Math.round(Math.exp(Math.log(55) + 0.55 * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random())) * 100) / 100;
          queue.push({ due: later(), ev: { name: 'order_completed', unit, value } });
        }
      }
      if (units.length) await recordExposures(ctx, 'production', units, { at: now });
    }
    const due = queue.filter((q) => q.due <= now);
    if (due.length) {
      queue.splice(0, queue.length, ...queue.filter((q) => q.due > now));
      await recordTrackEvents(
        ctx,
        'production',
        due.map((q) => ({ ...q.ev, ts: q.due })),
      );
    }
    const staging = [...live.keys()].filter(() => Math.random() < 0.3).map((flagKey): Exposure => ({ flagKey, variant: undefined }));
    await recordExposures(ctx, 'staging', staging, { usageOnly: true });
    const ids = [keys.prodServer, keys.web, ...(Math.random() < 0.15 ? [keys.staging] : [])].filter(Boolean);
    if (ids.length) await db.update(flagSdkKeys).set({ lastUsedAt: new Date() }).where(inArray(flagSdkKeys.id, ids));
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let inflight: Promise<void> | null = null;
  let warned = false;
  const pillar: DemoPillar = {
    lines: await bannerLines(),
    start() {
      if (timer) return;
      timer = setInterval(() => {
        if (inflight) return;
        inflight = tick()
          .catch((err) => {
            if (!warned) kit.log(`Flags live feed failed: ${errorMessage(err)}`);
            warned = true;
          })
          .finally(() => {
            inflight = null;
          });
      }, 10_000);
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await inflight;
    },
  };

  const traffic: FlagTraffic = {
    rate: (key) => TRAFFIC[key]?.rate ?? (live.has(key) ? 40 : 0),
    shares: (key, t) => {
      if (t >= end && live.has(key)) return { ...live.get(key)! };
      const tr = TRAFFIC[key];
      return tr ? { ...(mixAt(tr, t) ?? {}) } : {};
    },
  };

  // ---------------------------------------------------------------- variants on the shop's traces

  // The flags each shop endpoint evaluates: its root span carries feature_flag.<key> = variant, which
  // the flag's Impact tab and the rollout guard group spans by.
  const FLAG_FLOWS: Record<string, Flow[]> = {
    'new-checkout': ['checkout'],
    'checkout-express-pay': ['checkout'],
    'payments-3ds-challenge': ['checkout'],
    'search-ranking': ['search'],
    'search-results-per-page': ['search'],
    'search-autocomplete-v2': ['search'],
    'pricing-banner': ['home', 'product'],
    'web-dark-mode': ['home', 'product', 'search', 'cart', 'checkout'],
    'ops-maintenance-mode': ['home', 'product', 'search', 'cart', 'checkout', 'login'],
  };
  // Smooth weighted round robin per flag and outcome: the split is exact however few the requests,
  // so equal error rates stay equal (a random split would trip web-dark-mode's live guard now and then).
  const credits = new Map<string, Map<string, number>>();
  const assign = (lane: string, weights: Record<string, number>): string | null => {
    const entries = Object.entries(weights).filter(([, w]) => w > 0);
    const total = entries.reduce((a, [, w]) => a + w, 0);
    if (!total) return null;
    let credit = credits.get(lane);
    if (!credit) credits.set(lane, (credit = new Map()));
    for (const v of [...credit.keys()]) if (!((weights[v] ?? 0) > 0)) credit.delete(v);
    let best = '';
    let bestCredit = -Infinity;
    for (const [v, w] of entries) {
      const c = (credit.get(v) ?? 0) + w / total;
      credit.set(v, c);
      if (c > bestCredit) [best, bestCredit] = [v, c];
    }
    credit.set(best, bestCredit - 1);
    return best;
  };
  // The Stripe timeouts that tripped new-checkout's guard hit the new flow harder (it retries less).
  const timeoutsFrom = S - 34 * MIN;
  pillar.decorateTrace = (trace: SimTrace) => {
    const root = trace.spans[0];
    if (!root) return;
    const era = trace.startMs >= end ? 'live' : 'history';
    const tags: Record<string, string> = {};
    for (const [flagKey, flows] of Object.entries(FLAG_FLOWS)) {
      if (!flows.includes(trace.flow)) continue;
      let weights = traffic.shares(flagKey, trace.startMs);
      let outcome = root.error ? 'error' : 'ok';
      const on = weights.on ?? 0;
      if (flagKey === 'new-checkout' && trace.order?.outcome === 'processor_timeout' && trace.startMs >= timeoutsFrom && on > 0 && on < 1) {
        weights = { on: on * 2.5, off: 1 - on };
        outcome = 'timeout';
      }
      const variant = assign(`${flagKey}|${era}|${outcome}`, weights);
      if (variant) tags[`feature_flag.${flagKey}`] = variant;
    }
    if (Object.keys(tags).length) root.attrs = { ...root.attrs, ...tags };
  };

  // ---------------------------------------------------------------- the banner

  async function bannerLines(): Promise<string[]> {
    const pad = (label: string) => label.padEnd(14);
    const [{ n: active } = { n: 0 }] = rows<{ n: number }>(await db.execute(sql`select count(*)::int as n from feature_flags where archived_at is null`));
    const rolloutRows = await db
      .select({ key: featureFlags.key, status: flagRollouts.status, events: flagRollouts.events })
      .from(flagRollouts)
      .innerJoin(featureFlags, eq(featureFlags.id, flagRollouts.flagId))
      .where(inArray(flagRollouts.status, ['running', 'paused']));
    const paused = rolloutRows.filter((r) => r.status === 'paused' && r.events.at(-1)?.type === 'guard').map((r) => r.key);
    const running = rolloutRows.filter((r) => r.status === 'running').map((r) => r.key);
    const expRunning = (await db.select({ id: flagExperiments.id }).from(flagExperiments).where(eq(flagExperiments.status, 'running'))).length;
    const changes = new Map(rows<{ status: string; n: number }>(await db.execute(sql`select status, count(*)::int as n from flag_changes group by status`)).map((r) => [r.status, r.n]));
    const pending = changes.get('pending') ?? 0;
    const scheduled = changes.get('scheduled') ?? 0;
    if (paused.join() !== 'new-checkout' || running.join() !== 'web-dark-mode' || expRunning !== 1 || pending !== 1 || scheduled !== 1) {
      kit.log(`Flags demo: unexpected state (paused ${paused.join() || 'none'}, running ${running.join() || 'none'}, ${expRunning} experiments, ${pending} pending, ${scheduled} scheduled)`);
    }
    const parts = [
      ...paused.map((k) => `${k}'s rollout is paused by its guard`),
      ...running.map((k) => `${k} rolling out`),
      `${expRunning} experiment${expRunning === 1 ? '' : 's'} running`,
      `${pending} change${pending === 1 ? '' : 's'} awaiting approval`,
      `${scheduled} scheduled`,
    ];
    return [
      `${pad('Flags:')}${active} feature flags (/feature-flags): ${parts[0]}${parts.length > 1 ? ',' : ''}`,
      ...(parts.length > 1 ? [`${pad('')}${parts.slice(1).join(', ')}`] : []),
      `${pad('Flag SDK key:')}${prodServerToken} (production, server side; try POST /ofrep/v1/evaluate/flags)`,
    ];
  }

  return { pillar, traffic };
}

export const seed: DemoSeed = async (kit) => (await seedFlags(kit)).pillar;
