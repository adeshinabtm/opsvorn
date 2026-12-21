import { Activity, ArrowDownUp, Gauge, GitBranch, ScrollText, ServerCrash, ShieldBan, SquareFunction, Timer } from 'lucide-react';
import { SecretSaver } from '../drains/DrainDialogs';
import { DrainsPage } from '../drains/DrainsPage';
import { Callout, Code, Step, Steps, UiPath, UrlField, withKind } from '../drains/parts';
import { STATUS_CLASS_COLORS, type ConnectProps, type DrainPlatformSpec } from '../drains/spec';

function NetlifyConnect({ drain, url }: ConnectProps) {
  return (
    <Steps>
      <Step n={1} title="Add a log drain">
        <p>
          In Netlify open <UiPath>Site configuration → Logs &amp; metrics → Log drains</UiPath>, select <UiPath>Enable a log drain</UiPath> and choose{' '}
          <UiPath>General HTTP endpoint</UiPath>.
        </p>
        <UrlField url={url} hint={drain.urlHint} />
      </Step>
      <Step n={2} title="Pick the log types">
        <p>
          Choose <UiPath>JSON</UiPath> or <UiPath>NDJSON</UiPath> and select traffic, function, edge function, deploy and WAF logs. Traffic logs drive the
          request metrics; function logs add durations and errors per function.
        </p>
        <Callout>Log drains are available on Netlify Enterprise plans. Errors from refused deliveries show on the drain.</Callout>
      </Step>
      <Step n={3} last title="Send deploys as change events (optional)">
        <p>
          Under <UiPath>Project configuration → Notifications → Deploy notifications</UiPath> add an <UiPath>HTTP POST request</UiPath> for{' '}
          <Code>Deploy started</Code>, <Code>Deploy succeeded</Code> and <Code>Deploy failed</Code> with this URL. Set a JWS secret token and save the same
          value here so Opsvorn verifies <Code>X-Webhook-Signature</Code>.
        </p>
        <UrlField url={url ? withKind(url, 'webhook') : null} hint={`${drain.urlHint}/webhook`} />
        <SecretSaver drain={drain} field="jwsSecret" />
      </Step>
    </Steps>
  );
}

export const NETLIFY_SPEC: DrainPlatformSpec = {
  platform: 'netlify',
  label: 'Netlify',
  createDescription: 'One drain per site. Logs, request metrics and deploys are tagged with the service and environment below.',
  collects: [
    { icon: <ScrollText />, title: 'Traffic, function and deploy logs', description: 'Edge requests, function and edge function output, deploy and WAF logs.' },
    { icon: <Gauge />, title: 'Request metrics', description: 'Requests by status, response time and size, function durations and WAF actions.' },
    { icon: <GitBranch />, title: 'Deploys', description: 'Started, succeeded and failed deploys as change events, with the commit.' },
  ],
  namePlaceholder: 'marketing-site',
  servicePlaceholder: 'marketing-site',
  serviceHint: 'Usually the Netlify site name. Leave empty to use the drain name.',
  envHint: 'For example production, or deploy-preview for a preview site.',
  Connect: NetlifyConnect,
  serviceMetric: 'netlify.requests',
  headline: {
    requests: (f) => `sum:netlify.requests${f()}.as_count()`,
    errors: (f) => `sum:netlify.requests${f('status_class:5xx')}.as_count()`,
    latency: (f) => `p95:netlify.request.duration${f()}`,
    latencyLabel: 'p95 response time',
  },
  charts: [
    {
      id: 'requests',
      title: 'Requests by status',
      icon: <Activity />,
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'requests', query: `sum:netlify.requests${f()} by {status_class}.as_count()` }],
      colors: STATUS_CLASS_COLORS,
    },
    {
      id: 'latency',
      title: 'Response time',
      icon: <Timer />,
      queries: (f) => [
        { name: 'p50', query: `p50:netlify.request.duration${f()}`, label: 'p50', color: '#38bdf8' },
        { name: 'p95', query: `p95:netlify.request.duration${f()}`, label: 'p95', color: '#a78bfa' },
        { name: 'p99', query: `p99:netlify.request.duration${f()}`, label: 'p99', color: '#f472b6' },
      ],
    },
    {
      id: 'functions',
      title: 'Function duration (p95)',
      icon: <SquareFunction />,
      queries: (f) => [{ name: 'duration', query: `p95:netlify.function.duration${f()} by {function}` }],
    },
    {
      id: 'errors',
      title: 'Errors by log type',
      icon: <ServerCrash />,
      hint: '5xx traffic plus error lines from functions and edge functions.',
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'errors', query: `sum:netlify.errors${f()} by {log_type}.as_count()` }],
    },
    {
      id: 'waf',
      title: 'WAF actions',
      icon: <ShieldBan />,
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'waf', query: `sum:netlify.waf.requests${f()} by {action}.as_count()` }],
    },
    {
      id: 'bytes',
      title: 'Response bytes',
      icon: <ArrowDownUp />,
      type: 'area',
      queries: (f) => [{ name: 'bytes', query: `sum:netlify.response.bytes${f()}.as_count()`, color: '#2dd4bf' }],
    },
  ],
  changesHint: 'Add the deploy notifications (step 3 of the setup) to see deploys here; deploy logs also appear in Log Explorer.',
};

export default function NetlifySetup() {
  return <DrainsPage spec={NETLIFY_SPEC} />;
}
