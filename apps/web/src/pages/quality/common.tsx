import clsx from 'clsx';
import { AlertTriangle, Ban, CheckCircle2, CircleDashed, CircleSlash, Clock, Eye, Loader2, XCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { shortSha } from '@shared/devtools';
import { formatPercent, percentOf, type CoverageTotals, type GateConfig, type GateOutcome, type GateRuleInput, type GateRun, type GateScope } from '@shared/quality';
import { SectionNav, SectionTab } from '../../components/data';
import { Badge, type BadgeTone } from '../../components/ui';
import { pluralize } from '../../lib/format';

export function QualityNav() {
  return (
    <SectionNav label="Quality gates">
      <SectionTab to="/quality" end within="/quality/runs">
        Checks
      </SectionTab>
      <SectionTab to="/quality/rules">Rules</SectionTab>
      <SectionTab to="/quality/coverage">Code coverage</SectionTab>
      <SectionTab to="/quality/setup">Set up</SectionTab>
    </SectionNav>
  );
}

interface OutcomeLook {
  label: string;
  tone: BadgeTone;
  icon: ReactNode;
  color: string;
}

const OUTCOMES: Record<GateOutcome, OutcomeLook> = {
  passed: { label: 'Passed', tone: 'emerald', icon: <CheckCircle2 />, color: 'text-emerald-400' },
  failed: { label: 'Failed', tone: 'rose', icon: <XCircle />, color: 'text-rose-400' },
  warning: { label: 'Warning', tone: 'amber', icon: <AlertTriangle />, color: 'text-amber-400' },
  no_data: { label: 'Nothing to check', tone: 'slate', icon: <CircleDashed />, color: 'text-zinc-500' },
  waiting: { label: 'Waiting', tone: 'sky', icon: <Clock />, color: 'text-sky-400' },
};

const NOT_FINISHED: OutcomeLook = { label: 'Not finished', tone: 'slate', icon: <CircleSlash />, color: 'text-zinc-500' };

/** A check ends with the first rule that fails, whatever the others still waited for. */
export const outcomeLook = (outcome: GateOutcome, run?: Pick<GateRun, 'status'>): OutcomeLook => (outcome === 'waiting' && run && run.status !== 'running' ? NOT_FINISHED : OUTCOMES[outcome]);

export function OutcomeBadge({ outcome, run }: { outcome: GateOutcome; run?: Pick<GateRun, 'status'> }) {
  const o = outcomeLook(outcome, run);
  return (
    <Badge tone={o.tone} icon={o.icon}>
      {o.label}
    </Badge>
  );
}

export function RunStatusBadge({ run }: { run: Pick<GateRun, 'status' | 'stage'> }) {
  if (run.status === 'passed') return <OutcomeBadge outcome="passed" />;
  if (run.status === 'failed') return <OutcomeBadge outcome="failed" />;
  if (run.status === 'cancelled') {
    return (
      <Badge tone="slate" icon={<Ban />}>
        Cancelled
      </Badge>
    );
  }
  return run.stage === 'deployment' ? (
    <Badge tone="sky" icon={<Eye />}>
      Watching
    </Badge>
  ) : (
    <Badge tone="sky" icon={<Loader2 className="animate-spin" />}>
      Running
    </Badge>
  );
}

/** What a check looked at: `acme/shop #42` or `checkout-api 2.4.1 in prod`. */
export function subjectTitle(r: GateRun): string {
  if (r.stage === 'deployment') return [r.service ?? r.repo ?? 'Deployment', r.version].filter(Boolean).join(' ') + (r.env ? ` in ${r.env}` : '');
  return `${r.repo ?? 'Commit'}${r.pr ? ` #${r.pr}` : r.branch ? ` ${r.branch}` : ''}`;
}

export function subjectParts(r: GateRun): string[] {
  return [r.stage === 'deployment' ? r.repo : null, r.pr ? r.branch : null, r.sha ? shortSha(r.sha) : null].filter((x): x is string => Boolean(x));
}

const SOURCES: Record<GateRun['source'], string> = { cli: 'Started by opsvornctl', api: 'Started through the API', automatic: 'Started by the deployment' };
export const sourceLabel = (s: GateRun['source']) => SOURCES[s];

const inList = (words: string[], last: string) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} ${last} ${words.at(-1)}`);

/** What a rule asks for, in one sentence. */
export function ruleSentence(r: Pick<GateRuleInput, 'kind' | 'config'>): string {
  switch (r.kind) {
    case 'tests': {
      const c = r.config as GateConfig['tests'];
      const ignored = [c.onlyNew && 'failures the base commit has too', c.ignoreKnownFlaky && 'known flaky tests'].filter((x): x is string => Boolean(x));
      return [
        c.maxFailures ? `At most ${pluralize(c.maxFailures, 'test')} may fail` : 'No test may fail',
        ignored.length ? `, not counting ${inList(ignored, 'and')}` : '',
        c.maxNewFlaky === null ? '.' : c.maxNewFlaky ? `. At most ${pluralize(c.maxNewFlaky, 'test')} may become flaky.` : '. No test may become flaky.',
      ].join('');
    }
    case 'coverage': {
      const c = r.config as GateConfig['coverage'];
      const limits = [
        c.minPatch !== null && `at least ${c.minPatch}% of the changed lines`,
        c.minTotal !== null && `at least ${c.minTotal}% of all lines`,
      ].filter((x): x is string => Boolean(x));
      const text = limits.length ? `Tests run ${inList(limits, 'and')}` : '';
      const drop = c.maxDrop === null ? '' : c.maxDrop ? `coverage drops by no more than ${c.maxDrop} ${c.maxDrop === 1 ? 'point' : 'points'}` : 'coverage may not drop';
      const both = text && drop ? `${text}, and ${drop}` : text || drop.charAt(0).toUpperCase() + drop.slice(1);
      return `${both}${c.flag ? ` (coverage sent as “${c.flag}”)` : ''}.`;
    }
    case 'code_security':
      return `No new ${inList((r.config as GateConfig['code_security']).severities, 'or')} finding in the scans of this commit.`;
    case 'synthetics':
      return 'Every API and browser test that CI started for this commit passed.';
    case 'version': {
      const c = r.config as GateConfig['version'];
      return c.errors && c.latency ? 'No more errors and no slower than the version before.' : c.errors ? 'No more errors than the version before.' : 'No slower than the version before.';
    }
    case 'monitors': {
      const c = r.config as GateConfig['monitors'];
      const which = [c.monitorIds.length && (c.monitorIds.length === 1 ? 'the chosen monitor' : `the ${c.monitorIds.length} chosen monitors`), c.tags.length && `monitors tagged ${inList(c.tags, 'or')}`].filter(
        (x): x is string => Boolean(x),
      );
      return `None of ${which.length ? inList(which, 'and') : 'the monitors of the service'} is down or alerting${c.includeDegraded ? ', not even as a warning' : ''}.`;
    }
    case 'slo': {
      const c = r.config as GateConfig['slo'];
      const which = c.sloIds.length ? (c.sloIds.length === 1 ? 'The chosen SLO has' : `The ${c.sloIds.length} chosen SLOs have`) : 'The SLOs of the service have';
      return `${which} ${c.minBudget ? `at least ${c.minBudget}% of the error budget` : 'error budget'} left and no release freeze is active.`;
    }
  }
}

const SCOPES: Array<[keyof GateScope, string]> = [
  ['repos', 'Repository'],
  ['branches', 'Branch'],
  ['services', 'Service'],
  ['envs', 'Environment'],
];

/** What a rule is limited to; nothing when it applies to everything. */
export function ScopeChips({ scope }: { scope: GateScope }) {
  return SCOPES.flatMap(([key, label]) =>
    scope[key].map((v) => (
      <span key={`${key}:${v}`} title={label} className="max-w-52 truncate rounded-md bg-zinc-800/70 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300 ring-1 ring-zinc-700/50 ring-inset">
        {v}
      </span>
    )),
  );
}

/** Percent of covered lines as a bar with its number. */
export function CoverageBar({ of, className }: { of: CoverageTotals; className?: string }) {
  const p = percentOf(of);
  return (
    <span className={clsx('inline-flex items-center gap-2', className)} title={`${of.covered.toLocaleString()} of ${pluralize(of.lines, 'line')} covered`}>
      <span className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-zinc-800">
        <span className="block h-full rounded-full bg-emerald-400/80" style={{ width: `${p ?? 0}%` }} />
      </span>
      <span className="min-w-10 text-xs text-zinc-200 tabular">{formatPercent(p)}</span>
    </span>
  );
}

/** Change against the report before, in percentage points. */
export function Change({ value, className }: { value: number | null; className?: string }) {
  if (value === null) return <span className={clsx('text-zinc-600', className)}>—</span>;
  const n = Math.round(value * 10) / 10;
  if (!n) return <span className={clsx('text-xs text-zinc-500 tabular', className)}>±0</span>;
  return (
    <span className={clsx('text-xs tabular', n > 0 ? 'text-emerald-400' : 'text-rose-400', className)} title="Percentage points against the report it is compared with">
      {n > 0 ? '+' : '−'}
      {Math.abs(n)}
    </span>
  );
}
