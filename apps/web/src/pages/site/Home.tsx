import { clsx } from 'clsx';
import {
  ArrowRight, ArrowUpRight, Boxes, Check, ChevronDown, CloudCog, Coins, Copy, Database, FlaskConical, Gauge, Layers, LifeBuoy, Radar, Server,
  ShieldCheck, Siren, Workflow, type LucideIcon,
} from 'lucide-react';
import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router';
import { project } from '@shared/project';
import { useTheme } from '../../components/command/theme';
import { copyText } from '../../lib/clipboard';
import { eyebrow, primary, textLink, wrap } from './layout';

/** Real screens from the demo workspace. `path` opens the same screen in the live demo. */
const tour = [
  { id: 'dashboards', name: 'Dashboards', path: '/dashboards', guide: 'dashboards', title: 'The numbers your team opens every morning', text: 'Put metrics, logs, traces, monitors and SLOs on one board. Filter every widget at once, share it with a link, or send it by email each week.' },
  { id: 'traces', name: 'Traces', path: '/apm/map', guide: 'apm', title: 'Find the slow service, then the slow query', text: 'The service map shows requests, errors and latency between services. Open a trace to see every call, its logs and the database query behind it.' },
  { id: 'logs', name: 'Logs', path: '/logs', guide: 'log-ingestion', title: 'Search every log in one place', text: 'Filter by service, host or any attribute, group similar lines into patterns, and turn a search into a chart or a monitor.' },
  { id: 'infrastructure', name: 'Infrastructure', path: '/infrastructure/map?group=team', guide: 'infrastructure', title: 'Every host, container and pod', text: 'One agent reports CPU, memory, disk, network and processes. See what is busy, what is missing, and what changed.' },
  { id: 'synthetics', name: 'Uptime', path: '/monitors', guide: 'uptime', title: 'Check it the way your customers use it', text: 'Watch websites, APIs, ports, DNS and certificates. Script a sign-in or a checkout in a real browser, from inside or outside your network.' },
  { id: 'on-call', name: 'On-call', path: '/on-call', guide: 'on-call', title: 'Page one person, not everyone', text: 'Rotations, overrides and escalation steps decide who gets the call. A page stops when someone acknowledges it, or moves on when nobody does.' },
  { id: 'incidents', name: 'Incidents', path: '/incidents/INC-2', guide: 'incidents', title: 'Everyone works from the same timeline', text: 'Declare an incident, assign roles, and post updates to chat and your status page. The timeline becomes the draft of your review.' },
  { id: 'security', name: 'Security', path: '/security', guide: 'telemetry-monitors', title: 'Spot attacks in the logs you already keep', text: 'Detection rules, attack traffic, cloud misconfigurations and vulnerable packages, next to the services they affect.' },
] as const;

const capabilities: { icon: LucideIcon; title: string; text: string; items: [name: string, path: string][] }[] = [
  { icon: Gauge, title: 'Monitor', text: 'Know before your customers do.', items: [['Uptime, ports and DNS', '/monitors'], ['API and browser tests', '/synthetics'], ['Certificates', '/certificates'], ['SLOs and error budgets', '/slos'], ['Status pages', '/status-pages'], ['Maintenance windows', '/maintenance']] },
  { icon: Siren, title: 'Respond', text: 'Get the right person, then the facts.', items: [['Alerts and grouping', '/alerts'], ['On-call schedules', '/schedules'], ['Escalation policies', '/escalation-policies'], ['Incidents and reviews', '/incidents'], ['Cases', '/cases'], ['Automatic fixes', '/autofix']] },
  { icon: Radar, title: 'Observe', text: 'Ask new questions of the same data.', items: [['Dashboards and reports', '/dashboards'], ['Metrics', '/metrics'], ['Logs', '/logs'], ['Events', '/events'], ['SQL data explorer', '/explorer'], ['Notebooks', '/notebooks']] },
  { icon: Layers, title: 'Applications', text: 'Follow a request from click to query.', items: [['Traces and service map', '/apm'], ['Error tracking', '/errors'], ['Continuous profiler', '/profiling'], ['Real users and replay', '/rum'], ['Product analytics', '/product-analytics'], ['LLM observability', '/llm']] },
  { icon: Server, title: 'Infrastructure', text: 'From one server to a fleet.', items: [['Hosts and containers', '/infrastructure'], ['Cloud map', '/cloud-map'], ['Network traffic', '/network'], ['GPUs', '/gpu'], ['AWS Lambda', '/serverless'], ['Agent fleet', '/fleet']] },
  { icon: Database, title: 'Data', text: 'Databases, queues and tables.', items: [['Database queries', '/databases'], ['Data streams', '/data-streams'], ['Data quality', '/data-observability'], ['Pipelines and sampling', '/pipelines'], ['Sensitive data', '/sensitive-data']] },
  { icon: ShieldCheck, title: 'Security', text: 'Detect it where it happens.', items: [['Cloud SIEM', '/security'], ['App and API protection', '/app-security'], ['Cloud configuration', '/cloud-security'], ['Code and packages', '/code-security']] },
  { icon: FlaskConical, title: 'Test and release', text: 'Ship, measure, roll back.', items: [['Load tests', '/load-tests'], ['CI visibility', '/ci'], ['Delivery metrics', '/delivery'], ['Feature flags', '/feature-flags'], ['Chaos experiments', '/chaos']] },
  { icon: Workflow, title: 'Automate', text: 'Hand over the repetitive parts.', items: [['Workflows', '/workflows'], ['App builder', '/app-builder'], ['Assistant', '/assistant'], ['Configuration as code', '/config-as-code']] },
  { icon: Coins, title: 'Cloud cost', text: 'See what a service costs to run.', items: [['Cost and budgets', '/cost'], ['Optimization', '/optimization'], ['Telemetry usage', '/usage']] },
];

const sources: [group: string, names: string[]][] = [
  ['Open standards', ['OpenTelemetry', 'Prometheus', 'StatsD', 'Zipkin', 'syslog']],
  ['Agents and shippers', ['Opsvorn Agent', 'Fluent Bit', 'Fluentd', 'Datadog Agent', 'Splunk HEC', 'Elasticsearch', 'Grafana Loki', 'InfluxDB', 'Graphite']],
  ['Clouds and platforms', ['AWS', 'Azure', 'Google Cloud', 'Kubernetes', 'Docker', 'Vercel', 'Cloudflare']],
  ['Where alerts go', ['Slack', 'Microsoft Teams', 'Email', 'SMS', 'Phone', 'PagerDuty', 'Discord', 'Webhooks']],
];

const questions: [question: string, answer: string][] = [
  ['Is it really free?', 'Yes. Opsvorn is released under the Apache License 2.0, and you can use it at work. There is no paid edition, no licence key and no feature held back. You pay for the server you run it on, and for texts or calls if you send them through a provider such as Twilio.'],
  ['What do I need to run it?', 'Docker and one machine. Two CPU cores and 4 GB of memory are enough to start. Opsvorn needs one PostgreSQL database, which the Docker Compose file sets up for you.'],
  ['Can it replace the tools we have?', 'It covers uptime, metrics, logs, traces, real users, security signals, on-call and incidents in one place. Move one service first and run both side by side. Switch paging once a test page has reached the right person. The switching guide lists what you can import.'],
  ['Does my data leave my servers?', 'Not unless you send it somewhere. Telemetry stays in your own database. Opsvorn connects to the places you set up, such as Slack, your mail server or your cloud account.'],
  ['How much data can one server handle?', 'It depends on your traffic and how long you keep it. Telemetry is stored compressed in PostgreSQL, and pipelines can sample, filter or archive it before it is stored. Very large estates should start with one team and measure.'],
  ['Who maintains it?', 'Cloudvorn, a team of site reliability, DevOps and cloud platform engineers. Anyone can read the code, report a problem or send a change.'],
];

/** The Compose file of the latest release. */
export const composeFile = `curl -fsSLO ${project.source}/releases/latest/download/docker-compose.yml`;
/** The two commands that start Opsvorn on a machine with Docker. */
export const installCommand = `${composeFile}\ndocker compose up -d`;

function SignalArt() {
  return (
    <svg aria-hidden="true" viewBox="0 0 1600 720" fill="none" preserveAspectRatio="none" className="pointer-events-none absolute inset-x-0 top-8 -z-10 h-[680px] w-full max-sm:opacity-40">
      <defs>
        <linearGradient id="signal" x1="0" x2="1" y1="0" y2="0">
          <stop stopColor="#ff2754" />
          <stop offset=".14" stopColor="#ff6925" />
          <stop offset=".33" stopColor="#ffb228" stopOpacity=".1" />
          <stop offset=".66" stopColor="#ffc436" stopOpacity=".1" />
          <stop offset=".84" stopColor="#ff8730" />
          <stop offset="1" stopColor="#ff2754" />
        </linearGradient>
      </defs>
      <g stroke="url(#signal)" strokeWidth="1.2">
        {Array.from({ length: 52 }, (_, i) => (
          <path key={i} opacity={0.72 - i * 0.009} d={`M-25 ${137 + 6 * i} C135 ${115 + 10 * i} 180 ${655 - 6 * i} 505 ${495 + i * 2} S980 ${355 + i * 9} 1160 ${519 - 2 * i} S1440 ${74 + i * 11} 1625 ${152 + 5 * i}`} />
        ))}
      </g>
    </svg>
  );
}

export function CopyCommand({ code, className }: { code: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={clsx('flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-left', className)}>
      <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-[13px] leading-6 text-zinc-200"><code>{code}</code></pre>
      <button
        type="button" aria-label="Copy commands"
        onClick={async () => {
          if (!await copyText(code)) return;
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        }}
        className="focus-ring grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-zinc-400 hover:text-zinc-100"
      >
        {copied ? <Check className="size-4 text-emerald-400" /> : <Copy className="size-4" />}
      </button>
      <span role="status" className="sr-only">{copied ? 'Copied' : ''}</span>
    </div>
  );
}

function Tour() {
  const theme = useTheme();
  const [active, setActive] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const shown = tour[active]!;
  function move(event: KeyboardEvent) {
    const last = tour.length - 1;
    const next = event.key === 'ArrowRight' ? (active === last ? 0 : active + 1)
      : event.key === 'ArrowLeft' ? (active === 0 ? last : active - 1)
      : event.key === 'Home' ? 0 : event.key === 'End' ? last : null;
    if (next === null) return;
    event.preventDefault();
    setActive(next);
    tabs.current[next]?.focus();
  }
  const image = (phone = '') => `/shots/${shown.id}${phone}-${theme}.webp`;
  return (
    <div>
      <div role="tablist" aria-label="Product tour" onKeyDown={move} className="[scrollbar-width:none] -mx-5 flex gap-1.5 overflow-x-auto px-5 pb-4 sm:mx-0 sm:flex-wrap sm:justify-center sm:px-0">
        {tour.map((tab, i) => (
          <button
            key={tab.id} ref={(node) => { tabs.current[i] = node; }} type="button" role="tab" id={`tour-${tab.id}`} aria-controls="tour-panel" aria-selected={i === active} tabIndex={i === active ? 0 : -1}
            onClick={() => setActive(i)}
            className="focus-ring shrink-0 cursor-pointer rounded-full border border-transparent px-4 py-2 text-sm font-semibold text-zinc-300 transition-colors hover:text-zinc-50 aria-selected:border-zinc-700 aria-selected:bg-zinc-900 aria-selected:text-accent-300 aria-selected:shadow-sm"
          >
            {tab.name}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="tour-panel" aria-labelledby={`tour-${shown.id}`}>
        <a href={`/demo${shown.path}`} className="focus-ring block overflow-hidden rounded-xl border border-zinc-700/70 bg-zinc-950 shadow-[0_24px_80px_-24px_rgb(0_0_0/0.35)] sm:rounded-2xl">
          <picture>
            <source media="(max-width: 639px)" srcSet={image('-phone')} width={780} height={960} />
            <img src={image()} width={2880} height={1720} alt={`${shown.name} in the Opsvorn demo workspace`} className="block h-auto w-full" />
          </picture>
        </a>
        <div className="mx-auto mt-7 max-w-3xl text-center">
          <h2 className="text-xl font-semibold tracking-tight sm:text-2xl">{shown.title}</h2>
          <p className="mt-2 text-base leading-relaxed text-zinc-300">{shown.text}</p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
            <a href={`/demo${shown.path}`} className={textLink}>Open it in the demo <ArrowUpRight className="size-4" /></a>
            <Link to={`/docs/${shown.guide}`} className={textLink}>Read the guide <ArrowRight className="size-4" /></Link>
          </div>
        </div>
      </div>
    </div>
  );
}

const heading = 'mt-4 text-3xl leading-[1.12] font-bold tracking-[-0.035em] text-balance sm:text-5xl';
const lead = 'mt-5 max-w-2xl text-lg leading-relaxed text-zinc-300';

export function Home({ hosted }: { hosted: boolean }) {
  return (
    <main id="content" tabIndex={-1} className="flex-1 outline-none">
      <section className="relative isolate overflow-hidden bg-linear-to-b from-zinc-950 to-zinc-900">
        <SignalArt />
        <div className={clsx(wrap, 'pt-14 pb-16 text-center sm:pt-20 sm:pb-24')}>
          <Link to="/open-source" className="focus-ring inline-flex items-center gap-2 rounded-full border border-zinc-700 bg-zinc-900 px-4 py-1.5 text-sm font-medium text-zinc-300 hover:border-accent-400/60 hover:text-zinc-50">
            <span className="size-2 rounded-full bg-emerald-500" /> Open source under Apache 2.0 <ArrowRight className="size-3.5" />
          </Link>
          <h1 className="mx-auto mt-6 max-w-5xl text-[2.6rem] leading-[1.03] font-bold tracking-[-0.05em] text-balance sm:text-6xl lg:text-[5.25rem]">From first signal to all clear.</h1>
          <p className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-zinc-300 sm:text-xl">
            Opsvorn is open source observability and incident response. See metrics, logs, traces and uptime together, page the right person, and keep customers updated. Run it on your own servers with every feature included.
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <a href="/demo/" className={primary}>Open the live demo <ArrowRight className="size-[18px]" /></a>
            <Link to={hosted ? '/signup' : '/install'} className="focus-ring inline-flex min-h-12 items-center rounded-lg border border-zinc-600 bg-zinc-900 px-5 py-3 text-[15px] font-semibold hover:border-zinc-400">
              {hosted ? 'Create your organization' : 'Install Opsvorn'}
            </Link>
          </div>
          <p className="mt-4 text-sm text-zinc-400">The demo opens in your browser with sample data. No account needed.</p>
          <div className="mt-12 sm:mt-16"><Tour /></div>
        </div>
      </section>

      <section id="platform" className="scroll-mt-20 border-t border-zinc-800 bg-zinc-900 py-16 sm:py-24">
        <div className={wrap}>
          <p className={eyebrow}>Platform</p>
          <h2 className={clsx(heading, 'max-w-3xl')}>One place for what broke, why, and who is on it</h2>
          <p className={lead}>Every product shares the same tags, search and alerts. A slow trace leads to its logs, a log to its host, and a host to the person on call.</p>
          <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {capabilities.map(({ icon: Icon, title, text, items }) => (
              <section key={title} className="rounded-2xl border border-zinc-800 bg-zinc-950/60 p-6">
                <div className="flex items-center gap-3">
                  <span className="grid size-10 place-items-center rounded-xl bg-accent-500/10 text-accent-300"><Icon className="size-5" /></span>
                  <div>
                    <h3 className="text-lg font-semibold tracking-tight">{title}</h3>
                    <p className="text-sm text-zinc-400">{text}</p>
                  </div>
                </div>
                <ul className="mt-5 grid gap-x-4 text-sm sm:grid-cols-2">
                  {items.map(([name, path]) => (
                    <li key={path}>
                      <a href={`/demo${path}`} className="focus-ring inline-block rounded py-1.5 text-zinc-300 hover:text-accent-300">{name}</a>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            <section className="flex flex-col justify-between rounded-2xl border border-accent-400/40 bg-accent-500/5 p-6 sm:col-span-2 lg:col-span-2">
              <div>
                <h3 className="text-lg font-semibold tracking-tight">Start with one, add the rest later</h3>
                <p className="mt-2 max-w-xl text-base leading-relaxed text-zinc-300">Most teams begin with uptime checks and on-call, then connect the agent. Everything is already there when you need it, and nothing changes on your bill.</p>
              </div>
              <Link to="/docs" className={clsx(textLink, 'mt-5')}>Follow a tutorial <ArrowRight className="size-4" /></Link>
            </section>
          </div>
        </div>
      </section>

      <section id="integrations" className="scroll-mt-20 border-t border-zinc-800 bg-zinc-950 py-16 sm:py-24">
        <div className={clsx(wrap, 'grid gap-12 lg:grid-cols-[1fr_1.35fr]')}>
          <div>
            <p className={eyebrow}>Works with</p>
            <h2 className={heading}>Keep the agents you already run</h2>
            <p className={lead}>Point your existing shippers at Opsvorn and change one address. It accepts their formats, so you can compare before you switch anything off.</p>
            <Link to="/docs/switching" className={clsx(textLink, 'mt-6')}>Switching from another tool <ArrowRight className="size-4" /></Link>
          </div>
          <dl className="space-y-7">
            {sources.map(([group, names]) => (
              <div key={group}>
                <dt className="text-sm font-semibold text-zinc-400">{group}</dt>
                <dd className="mt-3 flex flex-wrap gap-2">
                  {names.map((name) => <span key={name} className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-sm font-medium text-zinc-200">{name}</span>)}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section id="install" className="scroll-mt-20 border-t border-zinc-800 bg-zinc-900 py-16 sm:py-24">
        <div className={clsx(wrap, 'grid items-center gap-12 lg:grid-cols-2')}>
          <div>
            <p className={eyebrow}>Self-hosted</p>
            <h2 className={heading}>One server and one database</h2>
            <p className={lead}>No cluster to look after and nothing to size on day one. Opsvorn is a single service with PostgreSQL behind it.</p>
            <ul className="mt-6 space-y-3 text-base text-zinc-300">
              {['Your telemetry stays in your own database', 'Sign in with passwords, two-factor codes or your identity provider', 'Private runners check services your server cannot reach', 'Back it up like any PostgreSQL database'].map((item) => (
                <li key={item} className="flex gap-3"><Check className="mt-1 size-4 shrink-0 text-emerald-400" />{item}</li>
              ))}
            </ul>
          </div>
          <div>
            <CopyCommand code={installCommand} />
            <p className="mt-3 text-sm leading-relaxed text-zinc-400">Then open http://localhost:3000 and create the first account. The first start downloads about 500 MB.</p>
            <Link to="/install" className={clsx(textLink, 'mt-5')}>All ways to install <ArrowRight className="size-4" /></Link>
          </div>
        </div>
      </section>

      <Help />

      <section id="faq" className="scroll-mt-20 border-t border-zinc-800 bg-zinc-900 py-16 sm:py-24">
        <div className={clsx(wrap, 'grid gap-10 lg:grid-cols-[1fr_1.7fr]')}>
          <div>
            <p className={eyebrow}>Questions</p>
            <h2 className={heading}>Before you install</h2>
          </div>
          <div className="divide-y divide-zinc-800 border-y border-zinc-800">
            {questions.map(([question, answer]) => (
              <details key={question} className="group py-5">
                <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-4 rounded text-lg font-semibold [&::-webkit-details-marker]:hidden">
                  {question}<ChevronDown className="size-5 shrink-0 text-zinc-400 transition-transform group-open:rotate-180" />
                </summary>
                <p className="mt-3 max-w-3xl text-base leading-relaxed text-zinc-300">{answer}</p>
              </details>
            ))}
          </div>
        </div>
      </section>
    </main>
  );
}

const services: [icon: LucideIcon, title: string, text: string][] = [
  [LifeBuoy, 'Reliability', 'SLOs, on-call that people can live with, and incident practice.'],
  [CloudCog, 'Cloud and platform', 'Kubernetes, infrastructure as code, and delivery pipelines.'],
  [Boxes, 'Opsvorn itself', 'Installation, upgrades, and moving over from another tool.'],
];

/** How to reach the people who maintain Opsvorn. */
export function Help() {
  return (
    <section id="help" className="scroll-mt-20 border-t border-zinc-800 bg-zinc-950 py-16 sm:py-24">
      <div className={clsx(wrap, 'grid gap-12 lg:grid-cols-[1.15fr_1fr]')}>
        <div>
          <p className={eyebrow}>{project.owner}</p>
          <h2 className={heading}>Want an engineer beside you?</h2>
          <p className={lead}>
            Opsvorn is built and maintained by {project.owner}, a team of site reliability, DevOps and cloud platform engineers. If you want help with observability or keeping services up, talk to them.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-5">
            <a href={project.book} className={primary}>Book a free 30-minute call <ArrowUpRight className="size-[18px]" /></a>
            <a href={project.services} className={textLink}>See what {project.owner} does <ArrowUpRight className="size-4" /></a>
          </div>
        </div>
        <ul className="grid content-center gap-3">
          {services.map(([Icon, title, text]) => (
            <li key={title} className="flex gap-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
              <Icon className="mt-0.5 size-5 shrink-0 text-accent-300" />
              <div>
                <h3 className="font-semibold">{title}</h3>
                <p className="mt-1 text-sm leading-relaxed text-zinc-400">{text}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
