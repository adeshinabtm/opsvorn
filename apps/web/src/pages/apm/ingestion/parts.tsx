import { clsx } from 'clsx';
import type { ComponentProps } from 'react';
import { SAMPLING_MECHANISM_LABELS, type SamplingMechanism, type SamplingRateSource, type SamplingRule } from '@shared/sampling';
import { NumberInput } from '../../../components/form';
import { Badge, type BadgeTone } from '../../../components/ui';

/** A probability as a percentage with up to three significant digits: 100%, 25%, 12.5%, 0.01%. */
export function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  const pct = Math.min(100, Math.max(0, rate * 100));
  if (pct === 0) return '0%';
  if (pct === 100) return '100%';
  if (pct < 0.001) return '<0.001%';
  const rounded = Number(pct.toPrecision(3));
  return rounded >= 100 ? '99.9%' : `${rounded}%`;
}

const tpsFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

/** Traces per second for targets: 10, 0.5, 1,500. */
export const formatTps = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : tpsFormat.format(v));

/** "1 trace/s", "0.5 traces/s". */
export function tracesPerSec(v: number | null | undefined): string {
  const n = formatTps(v);
  return `${n} ${n === '1' ? 'trace' : 'traces'}/s`;
}

export const envLabel = (env: string) => (env ? `env:${env}` : 'no env');

export const pairKey = (service: string, env: string) => `${service}\u0000${env}`;

export const SOURCE_META: Record<SamplingRateSource, { label: string; tone: BadgeTone; hint: string }> = {
  rule: { label: 'Rule', tone: 'accent', hint: 'A sampling rule sets this rate.' },
  adaptive: { label: 'Adaptive', tone: 'violet', hint: 'Opsvorn adjusts the rate to keep a target number of traces per second.' },
  default: { label: 'Keep all', tone: 'neutral', hint: 'No rule or adaptive target applies, so every trace is kept.' },
  client: { label: 'Client', tone: 'sky', hint: 'Spans arrive sampled at a rate set in the tracer or SDK rather than the rate Opsvorn serves.' },
};

export function SourceBadge({ source, className }: { source: SamplingRateSource; className?: string }) {
  const meta = SOURCE_META[source];
  return (
    <Badge tone={meta.tone} title={meta.hint} className={className}>
      {meta.label}
    </Badge>
  );
}

const MECHANISM_SHORT: Record<SamplingMechanism | 'none', string> = {
  opsvorn: 'Opsvorn SDK',
  otel: 'OTel',
  jaeger: 'Jaeger',
  datadog: 'Datadog',
  none: 'None',
};

export function MechanismBadges({ mechanisms, className }: { mechanisms: Array<SamplingMechanism | 'none'>; className?: string }) {
  if (!mechanisms.length) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <span className={clsx('flex flex-wrap gap-1', className)}>
      {mechanisms.map((m) => (
        <Badge key={m} tone={m === 'none' ? 'neutral' : 'slate'} title={SAMPLING_MECHANISM_LABELS[m]}>
          {MECHANISM_SHORT[m]}
        </Badge>
      ))}
    </span>
  );
}

/** A small horizontal gauge for a probability (at least a sliver for any rate above zero). */
export function RateBar({ rate, tone = 'accent', className }: { rate: number; tone?: 'accent' | 'sky' | 'violet' | 'zinc'; className?: string }) {
  const pct = Math.min(100, Math.max(0, rate * 100));
  const fill = { accent: 'bg-accent-500', sky: 'bg-sky-400', violet: 'bg-violet-400', zinc: 'bg-zinc-500' }[tone];
  return (
    <span className={clsx('relative inline-block h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-zinc-800', className)} aria-hidden>
      <span className={clsx('absolute inset-y-0 left-0 rounded-full', fill)} style={{ width: `${pct > 0 ? Math.max(pct, 4) : 0}%` }} />
    </span>
  );
}

export const SOURCE_BAR: Record<SamplingRateSource, 'accent' | 'sky' | 'violet' | 'zinc'> = { rule: 'accent', adaptive: 'violet', default: 'zinc', client: 'sky' };

/** Service, environment and operation patterns of a rule. */
export function RuleScope({ rule, className }: { rule: Pick<SamplingRule, 'service' | 'env' | 'operation'>; className?: string }) {
  return (
    <span className={clsx('flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5', className)}>
      {rule.service === '*' ? <span className="text-xs text-zinc-300">Every service</span> : <span className="truncate font-mono text-xs text-zinc-100">{rule.service}</span>}
      {rule.env !== '*' && <span className="font-mono text-[11px] text-zinc-500">{rule.env ? `env:${rule.env}` : 'no env'}</span>}
      {rule.operation && <span className="truncate font-mono text-[11px] text-zinc-500">op:{rule.operation}</span>}
    </span>
  );
}

/** What a rule does: "25%" or "10 traces/s". */
export function ruleSetting(rule: Pick<SamplingRule, 'mode' | 'sampleRate' | 'targetTps'>): string {
  return rule.mode === 'fixed' ? formatRate(rule.sampleRate) : tracesPerSec(rule.targetTps);
}

/** A traces-per-second input. The unit sits beside the field: inside it, it would run into the spin buttons. */
export function TpsInput({ className, ...props }: Omit<ComponentProps<typeof NumberInput>, 'suffix'>) {
  return (
    <div className="flex items-center gap-2">
      <NumberInput className={className} {...props} />
      <span className="text-xs whitespace-nowrap text-zinc-500">traces/s</span>
    </div>
  );
}
