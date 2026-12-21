import { Activity, ArrowDownUp, Gauge, GitBranch, MemoryStick, ScrollText, ServerCrash, Timer } from 'lucide-react';
import { SecretSaver } from '../drains/DrainDialogs';
import { DrainsPage } from '../drains/DrainsPage';
import { Callout, Code, Command, Step, Steps, UiPath, URL_PLACEHOLDER, withKind } from '../drains/parts';
import { STATUS_CLASS_COLORS, type ConnectProps, type DrainPlatformSpec } from '../drains/spec';

function HerokuConnect({ drain, url }: ConnectProps) {
  const app = drain.config.service ?? '<your-app>';
  return (
    <Steps>
      <Step n={1} title="Add the log drain">
        <p>Logplex forwards router, dyno, release and app logs over HTTPS as soon as the drain exists.</p>
        <Command label="Heroku CLI" code={`heroku drains:add "${url ?? URL_PLACEHOLDER}" -a ${app}`} />
        {!url && (
          <p className="text-[11px] text-zinc-500">
            The full URL was shown when the drain was created ({drain.urlHint}). Rotate it from the drain&apos;s menu if you no longer have it.
          </p>
        )}
      </Step>
      <Step n={2} title="Turn on dyno metrics (optional)">
        <p>
          Memory, swap and load averages arrive as log lines every 20 seconds and become <Code>heroku.dyno.*</Code> metrics. Heroku Postgres and Redis
          metrics in the same stream become <Code>heroku.postgres.*</Code> and <Code>heroku.redis.*</Code>.
        </p>
        <Command label="Heroku CLI" code={`heroku labs:enable log-runtime-metrics -a ${app}\nheroku restart -a ${app}`} />
      </Step>
      <Step n={3} title="Add an app webhook for builds and releases (optional)">
        <p>
          Release log lines already become change events. The webhook adds failed builds and releases, with the person who triggered them. Heroku prints a
          signing secret when it creates the webhook; save it here so every delivery is verified.
        </p>
        <Command label="Heroku CLI" code={`heroku webhooks:add -i api:release,api:build -l notify \\\n  -u "${withKind(url, 'webhook')}" -a ${app}`} />
        <SecretSaver drain={drain} field="webhookSecret" />
      </Step>
      <Step n={4} last title="Check the delivery">
        <p>
          <Code>heroku drains -a {app}</Code> lists the drain. Logs show up in Log Explorer under <UiPath>source:heroku</UiPath> within a few seconds;
          refused deliveries are listed on the drain with the reason.
        </p>
        <Callout>Heroku only drains to HTTPS URLs, so Opsvorn must be reachable over HTTPS from the internet.</Callout>
      </Step>
    </Steps>
  );
}

export const HEROKU_SPEC: DrainPlatformSpec = {
  platform: 'heroku',
  label: 'Heroku',
  createDescription: 'One drain per app. Logs, router metrics and releases are tagged with the service and environment below.',
  collects: [
    { icon: <ScrollText />, title: 'Router, dyno and app logs', description: 'Every line Logplex emits, parsed from RFC 5424 frames, with router fields as attributes.' },
    { icon: <Gauge />, title: 'Request and dyno metrics', description: 'Requests by status, service and connect time, H-code errors, plus dyno memory and load.' },
    { icon: <GitBranch />, title: 'Releases and builds', description: 'Deploys, config var changes and failed builds as change events on the timeline.' },
  ],
  namePlaceholder: 'checkout-api (production)',
  servicePlaceholder: 'checkout-api',
  serviceHint: 'Usually the Heroku app name. Leave empty to use the drain name.',
  envHint: 'Set it when the app is one stage of a pipeline, e.g. staging.',
  Connect: HerokuConnect,
  serviceMetric: 'heroku.router.requests',
  headline: {
    requests: (f) => `sum:heroku.router.requests${f()}.as_count()`,
    errors: (f) => `sum:heroku.router.requests${f('status_class:5xx')}.as_count()`,
    latency: (f) => `p95:heroku.router.service${f()}`,
    latencyLabel: 'p95 service time',
  },
  charts: [
    {
      id: 'requests',
      title: 'Requests by status',
      icon: <Activity />,
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'requests', query: `sum:heroku.router.requests${f()} by {status_class}.as_count()` }],
      colors: STATUS_CLASS_COLORS,
    },
    {
      id: 'latency',
      title: 'Router service time',
      icon: <Timer />,
      hint: 'Time the dyno took to respond, as reported by the Heroku router.',
      queries: (f) => [
        { name: 'p50', query: `p50:heroku.router.service${f()}`, label: 'p50', color: '#38bdf8' },
        { name: 'p95', query: `p95:heroku.router.service${f()}`, label: 'p95', color: '#a78bfa' },
        { name: 'p99', query: `p99:heroku.router.service${f()}`, label: 'p99', color: '#f472b6' },
      ],
    },
    {
      id: 'errors',
      title: 'Router errors by code',
      icon: <ServerCrash />,
      hint: 'H12 request timeouts, H10 app crashes and the other Heroku error codes.',
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'errors', query: `sum:heroku.router.errors${f()} by {code}.as_count()` }],
    },
    {
      id: 'memory',
      title: 'Dyno memory',
      icon: <MemoryStick />,
      hint: 'Needs log-runtime-metrics (step 2 of the setup).',
      queries: (f) => [{ name: 'memory', query: `avg:heroku.dyno.memory_total${f()} by {dyno}` }],
    },
    {
      id: 'load',
      title: 'Dyno load (1 min)',
      icon: <Gauge />,
      hint: 'Needs log-runtime-metrics (step 2 of the setup).',
      queries: (f) => [{ name: 'load', query: `avg:heroku.dyno.load_avg_1m${f()} by {dyno}` }],
    },
    {
      id: 'bytes',
      title: 'Response bytes',
      icon: <ArrowDownUp />,
      type: 'area',
      queries: (f) => [{ name: 'bytes', query: `sum:heroku.router.bytes${f()}.as_count()`, color: '#2dd4bf' }],
    },
  ],
  changesHint: 'Releases appear here as soon as the drain is connected; add the app webhook to also see failed builds.',
};

export default function HerokuSetup() {
  return <DrainsPage spec={HEROKU_SPEC} />;
}
