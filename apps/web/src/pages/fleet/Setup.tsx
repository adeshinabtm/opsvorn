import { Boxes, Code2, KeyRound, PlugZap, Radar, ServerCog, Terminal } from 'lucide-react';
import type { ReactNode } from 'react';
import { CodeBlock, CopyField, SectionCard } from '../../components/data';
import { ButtonLink } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { useTelemetrySetup } from '../data-sources/api';
import { FleetHeader } from './util';

const supervisorYaml = (url: string) => `# supervisor.yaml: runs the collector and applies remote config
server:
  endpoint: ${url}/v1/opamp
  headers:
    Authorization: "Bearer \${env:OPSVORN_INGEST_KEY}"
capabilities:
  accepts_remote_config: true
  reports_effective_config: true
  reports_remote_config: true
  reports_health: true
  accepts_restart_command: true
agent:
  executable: /otelcol-contrib
  description:
    non_identifying_attributes:
      deployment.environment.name: production
storage:
  directory: /var/lib/otelcol/supervisor`;

const extensionYaml = (url: string) => `# collector.yaml: reports status, health and running config (read only)
extensions:
  opamp:
    server:
      http:
        endpoint: ${url}/v1/opamp
        headers:
          Authorization: "Bearer \${env:OPSVORN_INGEST_KEY}"
        polling_interval: 30s
    capabilities:
      reports_effective_config: true
      reports_health: true

service:
  extensions: [opamp]`;

const sdkCurl = (url: string) => `curl -s -D - -G "${url}/v1/fleet/sdk-config" \\
  -H "Authorization: Bearer $OPSVORN_INGEST_KEY" \\
  -H 'If-None-Match: "<etag from the last answer>"' \\
  -d service=checkout -d env=production \\
  -d sdk=opentelemetry -d sdk_version=1.5.0 \\
  -d language=nodejs -d version=2.14.0`;

const sdkAnswer = `HTTP/1.1 200 OK
etag: "4f1c2a9e0b7d"
cache-control: private, max-age=60

{
  "service": "checkout",
  "env": "production",
  "samplingRate": 0.25,
  "logLevel": "info",
  "toggles": { "profiling": false },
  "config": { "id": "…", "name": "Checkout SDK settings", "version": 3 },
  "etag": "4f1c2a9e0b7d"
}`;

export default function SetupPage() {
  useDocumentTitle('Connect agents');
  const setup = useTelemetrySetup().data;
  const url = (setup?.baseUrl ?? window.location.origin).replace(/\/$/, '');
  return (
    <div>
      <FleetHeader tab="setup" />
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard
            icon={<ServerCog />}
            title="OpenTelemetry Collectors"
            description="Collectors speak OpAMP to Opsvorn over plain HTTP. Run them under the OpAMP supervisor to manage their configuration from here, or add the opamp extension to only report status."
            bodyClassName="flex flex-col gap-4 p-4"
          >
            <Step n={1} title="Supervised: full remote management">
              The supervisor reports the collector&apos;s health, version and running configuration, applies the configurations and rollouts you ship from Opsvorn, and restarts it on
              request.
              <CodeBlock className="mt-2" label="supervisor.yaml" code={supervisorYaml(url)} />
              <CodeBlock className="mt-2" label="Run it" code={`OPSVORN_INGEST_KEY=… opampsupervisor --config supervisor.yaml`} />
            </Step>
            <Step n={2} title="Extension: inventory and health only">
              Collectors that keep their own configuration still show up in the inventory with health, version and the configuration they run; Opsvorn flags them as not accepting remote
              configuration.
              <CodeBlock className="mt-2" label="collector.yaml" code={extensionYaml(url)} />
            </Step>
          </SectionCard>
          <SectionCard
            icon={<Code2 />}
            title="SDK remote configuration"
            description="Instrumented services poll for their sampling rate, log level and feature toggles. Answers carry an ETag; send it back in If-None-Match and Opsvorn replies 304 until something changes."
            bodyClassName="flex flex-col gap-3 p-4"
          >
            <CodeBlock label="Poll (every 30 to 60 seconds)" code={sdkCurl(url)} />
            <CodeBlock label="Answer" code={sdkAnswer} />
            <p className="text-xs text-zinc-400">
              <code className="text-zinc-300">service</code> is required; <code className="text-zinc-300">env</code>, <code className="text-zinc-300">version</code>,{' '}
              <code className="text-zinc-300">sdk</code>, <code className="text-zinc-300">sdk_version</code>, <code className="text-zinc-300">language</code> and{' '}
              <code className="text-zinc-300">host</code> pick the matching SDK configuration and keep the inventory accurate. A service that polls becomes configurable; one that only sends
              telemetry is still listed, found from its spans and logs.
            </p>
          </SectionCard>
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <SectionCard icon={<PlugZap />} title="Endpoints" bodyClassName="flex flex-col gap-3 p-4">
            <Endpoint label="OpAMP (HTTP, protobuf)" value={`${url}/v1/opamp`} />
            <Endpoint label="SDK configuration" value={`${url}/v1/fleet/sdk-config`} />
            <p className="text-xs text-zinc-400">
              Both take an ingest key, as <code className="text-zinc-300">Authorization: Bearer &lt;key&gt;</code> or any header the telemetry intake accepts.
            </p>
            <ButtonLink size="sm" variant="secondary" icon={<KeyRound />} to="/data-sources/keys">
              Ingest keys
            </ButtonLink>
          </SectionCard>
          <SectionCard icon={<Radar />} title="Found without setup" bodyClassName="flex flex-col gap-3 p-4 text-xs text-zinc-400">
            <Found icon={<Terminal />} title="Opsvorn runners">
              Private locations running the Opsvorn runner appear as soon as they check in, with their version and the checks they run.
            </Found>
            <Found icon={<Code2 />} title="Instrumented services">
              Services sending spans or logs through OTLP appear as SDK entries per service and environment, with the SDK name and version they report.
            </Found>
            <Found icon={<Boxes />} title="Host agents">
              The Opsvorn Agent and compatible host agents reporting to the intake are listed with their product and version.
            </Found>
            <p>Discovery runs every minute; run it now from the inventory.</p>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent-500/15 text-xs font-semibold text-accent-300">{n}</span>
      <div className="min-w-0 flex-1 text-sm text-zinc-400">
        <h3 className="mb-1 font-medium text-zinc-100">{title}</h3>
        {children}
      </div>
    </div>
  );
}

function Endpoint({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium text-zinc-500">{label}</div>
      <CopyField value={value} />
    </div>
  );
}

function Found({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-2.5">
      <span className="mt-0.5 text-zinc-500 [&_svg]:size-4">{icon}</span>
      <div>
        <div className="font-medium text-zinc-200">{title}</div>
        {children}
      </div>
    </div>
  );
}
