import { clsx } from 'clsx';
import { ArrowRight, CheckCircle2, KeyRound, PlugZap, RefreshCw, Sparkles } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { type LlmSetupInfo } from '@shared/llm';
import { CodeBlock, ErrorState, LoadingState, PageHeader, Tabs } from '../../components/data';
import { Button, ButtonLink, Card } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useLlmSetup } from './api';
import { LlmNav } from './util';

type Sdk = 'otel' | 'openllmetry' | 'openinference';

const KEY = '<YOUR_INGEST_KEY>';

function snippets(info: LlmSetupInfo): Record<Sdk, { intro: ReactNode; files: Array<{ label: string; code: string }> }> {
  return {
    otel: {
      intro: (
        <>
          OpenTelemetry GenAI instrumentations (for example <span className="font-mono text-zinc-300">opentelemetry-instrumentation-openai-v2</span>, or any
          library emitting <span className="font-mono text-zinc-300">gen_ai.*</span> attributes) export with the standard OTLP settings. Message content is only
          recorded when content capture is enabled.
        </>
      ),
      files: [
        {
          label: 'Environment',
          code: [
            `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${info.otlpTracesUrl}`,
            'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf',
            `OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Bearer%20${KEY}`,
            'OTEL_SERVICE_NAME=support-api',
            'OTEL_RESOURCE_ATTRIBUTES=ml_app=support-assistant,deployment.environment=production',
            'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true',
          ].join('\n'),
        },
      ],
    },
    openllmetry: {
      intro: (
        <>
          The Traceloop SDK (OpenLLMetry) appends <span className="font-mono text-zinc-300">/v1/traces</span> to its base URL and sends the API key as a bearer
          token. The workflow name becomes the ML app unless you set <span className="font-mono text-zinc-300">ml_app</span>.
        </>
      ),
      files: [
        {
          label: 'Environment',
          code: [`TRACELOOP_BASE_URL=${info.baseUrl}`, `TRACELOOP_API_KEY=${KEY}`, 'TRACELOOP_TRACE_CONTENT=true'].join('\n'),
        },
        { label: 'Python', code: ['from traceloop.sdk import Traceloop', '', 'Traceloop.init(app_name="support-assistant")'].join('\n') },
      ],
    },
    openinference: {
      intro: (
        <>
          OpenInference instrumentors (Arize Phoenix) work with a regular OTLP/HTTP span exporter. The project name becomes the ML app unless you set{' '}
          <span className="font-mono text-zinc-300">ml_app</span>.
        </>
      ),
      files: [
        {
          label: 'Python',
          code: [
            'from openinference.instrumentation.openai import OpenAIInstrumentor',
            'from opentelemetry import trace',
            'from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter',
            'from opentelemetry.sdk.resources import Resource',
            'from opentelemetry.sdk.trace import TracerProvider',
            'from opentelemetry.sdk.trace.export import BatchSpanProcessor',
            '',
            'provider = TracerProvider(resource=Resource.create({"service.name": "support-api", "ml_app": "support-assistant"}))',
            'provider.add_span_processor(',
            `    BatchSpanProcessor(OTLPSpanExporter(endpoint="${info.otlpTracesUrl}", headers={"Authorization": "Bearer ${KEY}"}))`,
            ')',
            'trace.set_tracer_provider(provider)',
            'OpenAIInstrumentor().instrument(tracer_provider=provider)',
          ].join('\n'),
        },
      ],
    },
  };
}

function Step({ n, title, done, last, children }: { n: number; title: ReactNode; done?: boolean; last?: boolean; children: ReactNode }) {
  return (
    <li className={clsx('relative flex gap-4', !last && 'pb-8')}>
      {!last && <span className="absolute top-8 bottom-0 left-[15px] w-px bg-zinc-800" aria-hidden />}
      <span
        className={clsx(
          'relative flex size-8 shrink-0 items-center justify-center rounded-full border text-[13px] font-semibold',
          done ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-zinc-700 bg-zinc-900 text-zinc-300',
        )}
      >
        {done ? <CheckCircle2 className="size-4" /> : n}
      </span>
      <div className="min-w-0 flex-1 pt-1">
        <h3 className="text-sm font-semibold text-zinc-100">{title}</h3>
        <div className="mt-2 space-y-3 text-[13px] leading-relaxed text-zinc-400">{children}</div>
      </div>
    </li>
  );
}

/** How to send LLM traces: ingest key, SDK configuration, verification. */
export function SetupGuide({ info, intro }: { info: LlmSetupInfo; intro?: boolean }) {
  const [sdk, setSdk] = useState<Sdk>('otel');
  const setup = useLlmSetup(true);
  const live = setup.data ?? info;
  const s = snippets(info)[sdk];
  return (
    <Card className="p-6">
      {intro && (
        <div className="mb-6 flex items-start gap-4 border-b border-zinc-800/80 pb-6">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-accent-500/30 bg-accent-500/10 text-accent-300">
            <Sparkles className="size-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-zinc-50">Send your first LLM traces</h2>
            <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-zinc-400">
              Opsvorn reads the LLM spans already in your OpenTelemetry traces: prompts and responses, token usage, cost from an editable price list, latency and
              time to first token, plus built-in checks for errors, refusals, truncation, PII, secrets and prompt injection. Each LLM span also stays in APM,
              linked to its request.
            </p>
          </div>
        </div>
      )}
      <ol>
        <Step n={1} title="Create an ingest key">
          <p>Use an existing ingest key or create one for the service that calls the model.</p>
          <ButtonLink to="/data-sources/keys" icon={<KeyRound />} size="sm">
            Ingest keys
          </ButtonLink>
        </Step>
        <Step n={2} title="Point your instrumentation at Opsvorn">
          <Tabs<Sdk>
            value={sdk}
            onChange={setSdk}
            tabs={[
              { value: 'otel', label: 'OpenTelemetry GenAI' },
              { value: 'openllmetry', label: 'OpenLLMetry' },
              { value: 'openinference', label: 'OpenInference' },
            ]}
          />
          <p>{s.intro}</p>
          {s.files.map((f) => (
            <CodeBlock key={f.label} label={f.label} code={f.code} />
          ))}
          <p className="text-xs text-zinc-500">
            Traces go to <span className="font-mono text-zinc-400">{info.otlpTracesUrl}</span> (OTLP/HTTP, protobuf or JSON). The key can also be sent in an{' '}
            <span className="font-mono text-zinc-400">x-opsvorn-key</span> header. The ML app comes from the{' '}
            <span className="font-mono text-zinc-400">ml_app</span> span or resource attribute, then the Traceloop workflow or OpenInference project name, then
            the service name.
          </p>
        </Step>
        <Step n={3} title="Verify" done={live.spans24h > 0} last>
          {live.spans24h > 0 ? (
            <>
              <p className="text-emerald-300">
                Receiving data: {formatNumber(live.spans24h)} LLM {live.spans24h === 1 ? 'span' : 'spans'} in the last 24 hours.
              </p>
              <ButtonLink to="/llm" variant="primary" size="sm">
                Open the overview <ArrowRight className="size-3.5" />
              </ButtonLink>
            </>
          ) : (
            <>
              <p>Run your application and make a model call. LLM spans show up here within a few seconds.</p>
              <Button size="sm" icon={<RefreshCw />} loading={setup.isFetching} onClick={() => void setup.refetch()}>
                Check again
              </Button>
            </>
          )}
        </Step>
      </ol>
    </Card>
  );
}

export default function SetupPage() {
  useDocumentTitle('LLM Observability · Setup');
  const setup = useLlmSetup();
  return (
    <>
      <PageHeader
        icon={<PlugZap />}
        title="Set up LLM Observability"
        description="Send OpenTelemetry traces from your LLM application."
        back={{ to: '/llm', label: 'LLM Observability' }}
      />
      <LlmNav />
      {setup.isLoading ? (
        <LoadingState />
      ) : setup.error ? (
        <ErrorState error={setup.error} onRetry={() => void setup.refetch()} />
      ) : setup.data ? (
        <SetupGuide info={setup.data} />
      ) : null}
    </>
  );
}
