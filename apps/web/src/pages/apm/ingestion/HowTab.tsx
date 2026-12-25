import { ArrowRight, Calculator, Gauge, Radio, Scale, Sparkles, Split } from 'lucide-react';
import type { ReactNode } from 'react';
import { SAMPLING_MECHANISM_LABELS } from '@shared/sampling';
import { SectionCard } from '../../../components/data';
import { Badge } from '../../../components/ui';
import { SOURCE_META, SourceBadge } from './parts';

function Code({ children }: { children: ReactNode }) {
  return <code className="rounded bg-zinc-800/80 px-1 py-px font-mono text-[11.5px] text-zinc-200">{children}</code>;
}

function Prose({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-2.5 text-[13px] leading-relaxed text-zinc-400">{children}</div>;
}

function Figure({ value, label, tone = 'text-zinc-50' }: { value: string; label: string; tone?: string }) {
  return (
    <div className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2.5 text-center">
      <div className={`tabular text-lg font-semibold ${tone}`}>{value}</div>
      <div className="mt-0.5 text-[11px] text-zinc-500">{label}</div>
    </div>
  );
}

const MECHANISMS: Array<{ key: keyof typeof SAMPLING_MECHANISM_LABELS; body: ReactNode }> = [
  {
    key: 'otel',
    body: (
      <>
        W3C <Code>tracestate</Code> <Code>ot=th:&lt;hex&gt;</Code> (keep probability (2⁵⁶ − T) / 2⁵⁶) or the older <Code>ot=p:&lt;n&gt;</Code> (2⁻ⁿ), as
        OpenTelemetry probability samplers write them.
      </>
    ),
  },
  {
    key: 'datadog',
    body: (
      <>
        <Code>_sample_rate</Code> × <Code>_dd1.sr.rapre</Code> on the root span. Priority-0 traces (dropped by the tracer&apos;s priority sampler) are
        counted as ingested but not stored.
      </>
    ),
  },
  {
    key: 'jaeger',
    body: (
      <>
        <Code>sampler.type=probabilistic</Code> with <Code>sampler.param</Code> on the root span, as Jaeger clients tag it (OpenTelemetry Go&apos;s
        remote sampler writes <Code>jaeger.sampler.type</Code> and <Code>jaeger.sampler.param</Code>).
      </>
    ),
  },
  {
    key: 'opsvorn',
    body: (
      <>
        The <Code>opsvorn.sample_rate</Code> attribute the Opsvorn SDKs set.
      </>
    ),
  },
  {
    key: 'none',
    body: (
      <>
        No sampling information: every span counts once. Samplers that don&apos;t record their rate, such as OpenTelemetry Java&apos;s{' '}
        <Code>jaeger_remote</Code>, land here, so their counts show only the traffic they kept.
      </>
    ),
  },
];

export function HowTab() {
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <SectionCard icon={<Split />} title="Head sampling keeps whole traces">
        <Prose>
          <p>
            Tracers decide when a trace starts whether to record it, and every service in the trace follows that decision, so a kept trace is always
            complete. Opsvorn chooses the rate for each service and environment centrally and sends it to the tracers, so you can turn a noisy service down
            without redeploying it.
          </p>
          <p>
            Rules are evaluated per service and environment. The <span className="text-zinc-200">Effective rate</span> column shows the share of spans
            actually kept, whoever applied the sampling:
          </p>
          <div className="flex flex-col gap-1.5">
            {(['rule', 'adaptive', 'client', 'default'] as const).map((s) => (
              <div key={s} className="flex items-start gap-2.5">
                <SourceBadge source={s} className="mt-px w-20 shrink-0 justify-center" />
                <span className="text-xs leading-relaxed">{SOURCE_META[s].hint}</span>
              </div>
            ))}
          </div>
        </Prose>
      </SectionCard>

      <SectionCard icon={<Scale />} title="Weights keep counts right">
        <Prose>
          <p>
            A span kept with probability <i>p</i> stands for 1 / <i>p</i> spans. Opsvorn stores that weight on each span, and the request and error counts in
            APM, the service map, span queries, error tracking and monitors add up weights, so they stay correct at any rate.
          </p>
          <div className="flex items-center gap-2">
            <Figure value="100/s" label="spans arrive" />
            <ArrowRight className="size-4 shrink-0 text-zinc-600" />
            <Figure value="× 10" label="weight at 10%" tone="text-accent-300" />
            <ArrowRight className="size-4 shrink-0 text-zinc-600" />
            <Figure value="1,000/s" label="requests counted" tone="text-emerald-300" />
          </div>
          <p>
            Weights are rounded to whole numbers between 1 and 10,000. Service latency percentiles are weighted too, while percentiles in span queries
            are taken over the stored spans. A span&apos;s own rate wins; otherwise it takes its trace root&apos;s rate.
          </p>
        </Prose>
      </SectionCard>

      <SectionCard icon={<Gauge />} title="Adaptive targets">
        <Prose>
          <p>
            An adaptive rule (or the default target) aims for a number of kept traces per second instead of a fixed share. Every 30 seconds Opsvorn
            estimates how many traces each matching service and environment started over the last 5 minutes and serves
          </p>
          <div className="flex items-center justify-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2.5 font-mono text-[12.5px] text-zinc-200">
            <Calculator className="size-3.5 text-violet-300" />
            rate = target ÷ traces started per second
          </div>
          <p>
            clamped between 0.01% and 100%. Lowering the rate takes effect quickly while raising it is gradual, so a burst does not flood storage and a lull
            does not overshoot. Services that start fewer traces than the target keep all of them.
          </p>
        </Prose>
      </SectionCard>

      <SectionCard icon={<Radio />} title="How tracers get their rates">
        <Prose>
          <ul className="flex flex-col gap-2">
            <li>
              <span className="text-zinc-200">Datadog tracing libraries</span> receive <Code>rate_by_service</Code> with every trace upload, on the APM
              agent port or at <Code>/datadog/&lt;ingest key&gt;</Code> on the main port.
            </li>
            <li>
              <span className="text-zinc-200">Opsvorn SDKs and Jaeger HTTP samplers</span>, such as OpenTelemetry Go&apos;s <Code>jaegerremote</Code>, poll{' '}
              <Code>GET /sampling?service=&lt;name&gt;</Code> on the main port with an ingest key, or on the APM agent port. While no rule or adaptive
              target applies to a service it answers 404: the SDKs return to their own sample rate, and Jaeger samplers keep their last one.
            </li>
            <li>
              <span className="text-zinc-200">OpenTelemetry</span> <Code>jaeger_remote</Code> samplers call the Jaeger sampling service on the OTLP/gRPC
              port, which serves 100% when no rule applies. Both paths also carry rules that name an exact operation. Jaeger samplers send no
              environment, so they get the rates of the environment their service reports most.
            </li>
            <li>
              <span className="text-zinc-200">Other tracers</span> use their own sampler. Opsvorn still reads the rate each span carries and weights it, and
              shows the service as <Badge tone="sky">Client</Badge>.
            </li>
          </ul>
          <p>Changes apply on the next upload or poll, usually within a minute.</p>
        </Prose>
      </SectionCard>

      <SectionCard icon={<Sparkles />} title="Where sample rates are read from" className="lg:col-span-2">
        <div className="grid gap-x-6 gap-y-3 md:grid-cols-2">
          {MECHANISMS.map((m) => (
            <div key={m.key} className="flex items-start gap-2.5">
              <Badge tone="neutral" className="mt-px w-32 shrink-0 justify-center">
                {SAMPLING_MECHANISM_LABELS[m.key]}
              </Badge>
              <p className="text-xs leading-relaxed text-zinc-400">{m.body}</p>
            </div>
          ))}
        </div>
      </SectionCard>
    </div>
  );
}
