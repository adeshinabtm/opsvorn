import { Activity, ArrowDownUp, Database, GitBranch, Gauge, ScrollText, ServerCrash, SquareFunction, Timer } from 'lucide-react';
import { Link } from 'react-router';
import { CopyField } from '../../../../components/data';
import { useTelemetrySetup } from '../../api';
import { KEY_PLACEHOLDER } from '../../guides';
import { SecretSaver } from '../drains/DrainDialogs';
import { DrainsPage } from '../drains/DrainsPage';
import { Callout, Code, Step, Steps, UiPath, UrlField, withKind } from '../drains/parts';
import { STATUS_CLASS_COLORS, type ConnectProps, type DrainPlatformSpec } from '../drains/spec';

function VercelConnect({ drain, url }: ConnectProps) {
  const setup = useTelemetrySetup().data;
  const base = (setup?.baseUrl ?? drain.urlHint.replace(/\/drains\/.*$/, '')).replace(/\/+$/, '');
  const traces = `${base}${setup?.endpoints.otlpTraces ?? '/v1/traces'}`;
  return (
    <Steps>
      <Step n={1} title="Save the verification token first">
        <p>
          In Vercel open <UiPath>Team Settings → Drains → Add Drain</UiPath>, choose <UiPath>Logs</UiPath>, pick the projects, sources (functions, edge, static,
          build, firewall) and environments, then <UiPath>Custom endpoint</UiPath>. Vercel shows an <Code>x-vercel-verify</Code> value: save it here so Opsvorn
          answers Vercel&apos;s check.
        </p>
        <SecretSaver drain={drain} field="verifyToken" />
      </Step>
      <Step n={2} title="Point the drain at Opsvorn">
        <p>
          Paste the drain URL as the endpoint, choose <UiPath>JSON</UiPath> or <UiPath>NDJSON</UiPath>, and save the drain&apos;s{' '}
          <UiPath>Signature Verification Secret</UiPath> here so every delivery is checked against <Code>x-vercel-signature</Code>.
        </p>
        <UrlField url={url} hint={drain.urlHint} />
        <SecretSaver drain={drain} field="signingSecret" />
      </Step>
      <Step n={3} title="Send deployments as change events (optional)">
        <p>
          Under <UiPath>Team Settings → Webhooks</UiPath> create a webhook for <Code>deployment.created</Code>, <Code>deployment.succeeded</Code>,{' '}
          <Code>deployment.error</Code>, <Code>deployment.canceled</Code> and <Code>deployment.promoted</Code> with this URL, then save the secret Vercel
          shows once.
        </p>
        <UrlField url={url ? withKind(url, 'webhook') : null} hint={`${drain.urlHint}/webhook`} />
        <SecretSaver drain={drain} field="webhookSecret" />
      </Step>
      <Step n={4} last title="Add a trace drain (optional)">
        <p>
          Trace drains send OpenTelemetry, so they go to Opsvorn&apos;s OTLP endpoint with an ingest key instead of the drain URL. Add a drain with the{' '}
          <UiPath>Traces</UiPath> data type, this endpoint, and a custom header <Code>Authorization: Bearer {KEY_PLACEHOLDER}</Code>.
        </p>
        <CopyField value={traces} />
        <Callout>
          Spans arrive as regular traces under each project&apos;s service name. Create the key under <Link to="/data-sources/keys" className="text-sky-400 hover:underline">Ingest keys</Link>.
        </Callout>
      </Step>
    </Steps>
  );
}

export const VERCEL_SPEC: DrainPlatformSpec = {
  platform: 'vercel',
  label: 'Vercel',
  createDescription: 'One drain can cover several projects; each log is tagged with its project as the service unless you set one below.',
  collects: [
    { icon: <ScrollText />, title: 'Function, edge, build and static logs', description: 'Every log line with its request, deployment, region and source.' },
    { icon: <Gauge />, title: 'Request metrics', description: 'Requests by status and cache result, latency, response size and function duration.' },
    { icon: <GitBranch />, title: 'Deployments', description: 'Created, succeeded, failed and promoted deployments as change events.' },
  ],
  namePlaceholder: 'Vercel team logs',
  servicePlaceholder: 'storefront',
  serviceHint: 'Leave empty to use each Vercel project name as the service.',
  envHint: "Leave empty to use Vercel's own environment (production or preview).",
  Connect: VercelConnect,
  serviceMetric: 'vercel.requests',
  headline: {
    requests: (f) => `sum:vercel.requests${f()}.as_count()`,
    errors: (f) => `sum:vercel.requests${f('status_class:5xx')}.as_count()`,
    latency: (f) => `p95:vercel.request.duration${f()}`,
    latencyLabel: 'p95 request time',
  },
  charts: [
    {
      id: 'requests',
      title: 'Requests by status',
      icon: <Activity />,
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'requests', query: `sum:vercel.requests${f()} by {status_class}.as_count()` }],
      colors: STATUS_CLASS_COLORS,
    },
    {
      id: 'latency',
      title: 'Request time',
      icon: <Timer />,
      queries: (f) => [
        { name: 'p50', query: `p50:vercel.request.duration${f()}`, label: 'p50', color: '#38bdf8' },
        { name: 'p95', query: `p95:vercel.request.duration${f()}`, label: 'p95', color: '#a78bfa' },
        { name: 'p99', query: `p99:vercel.request.duration${f()}`, label: 'p99', color: '#f472b6' },
      ],
    },
    {
      id: 'cache',
      title: 'Requests by cache result',
      icon: <Database />,
      hint: 'x-vercel-cache: HIT, MISS, STALE, PRERENDER and others.',
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'cache', query: `sum:vercel.requests${f()} by {cache}.as_count()` }],
    },
    {
      id: 'functions',
      title: 'Function duration (p95)',
      icon: <SquareFunction />,
      hint: 'From the REPORT line Vercel logs after each serverless invocation.',
      queries: (f) => [{ name: 'duration', query: `p95:vercel.function.duration${f()} by {entrypoint}` }],
    },
    {
      id: 'errors',
      title: 'Error logs by source',
      icon: <ServerCrash />,
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'errors', query: `sum:vercel.errors${f()} by {source}.as_count()` }],
    },
    {
      id: 'bytes',
      title: 'Response bytes by source',
      icon: <ArrowDownUp />,
      type: 'area',
      stacked: true,
      queries: (f) => [{ name: 'bytes', query: `sum:vercel.response.bytes${f()} by {source}.as_count()` }],
    },
  ],
  changesHint: 'Add the deployment webhook (step 3 of the setup) to see deployments here.',
};

export default function VercelSetup() {
  return <DrainsPage spec={VERCEL_SPEC} />;
}
