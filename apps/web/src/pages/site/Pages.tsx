import { clsx } from 'clsx';
import {
  ArrowLeft, ArrowRight, ArrowUpRight, BellRing, Box, ChartLine, Container, FileCode, Globe, Home, Infinity, RadioTower, Scale, Ship, Unlock, type LucideIcon,
} from 'lucide-react';
import { Link } from 'react-router';
import { project } from '@shared/project';
import { Logo } from '../../components/Logo';
import { allGuides, posts } from './content';
import { Docs, Guide } from './Docs';
import { CopyCommand, installCommand } from './Home';
import { WorkspaceAccess, type Hosting } from './Hosted';
import { card, eyebrow, Intro, primary, textLink } from './layout';
import { GitHubMark } from './Shell';

const inline = 'focus-ring rounded font-semibold text-accent-300 underline underline-offset-4';

function GuideLink({ slug }: { slug: string }) {
  const guide = allGuides.find((g) => g.slug === slug)!;
  return <Link className={textLink} to={`/docs/${guide.slug}`}>{guide.title} guide <ArrowRight className="size-4 shrink-0" /></Link>;
}

function Solutions() {
  const paths = [
    { icon: ChartLine, audience: 'Cloud operations', title: 'See what changed', text: 'Connect workloads on Azure, AWS or Google Cloud. Put host metrics, logs, events and traces on one dashboard and alert on the signals that matter.', guides: ['agent', 'infrastructure', 'log-ingestion', 'custom-metrics', 'dashboards'] },
    { icon: Globe, audience: 'Engineering', title: 'Catch a broken checkout', text: 'Check an endpoint, test a sequence of API calls or click through checkout in a browser. Trace a slow request to the operation that held it up.', guides: ['uptime', 'api-journeys', 'browser-tests', 'apm', 'slos'] },
    { icon: BellRing, audience: 'Site reliability', title: 'Keep the right person on call', text: 'Bring your existing rotations, cover an absence with an override and notify the backup if nobody responds.', guides: ['on-call', 'on-call-import', 'notifications', 'chat-alerts', 'first-alert'] },
    { icon: RadioTower, audience: 'Service operations', title: 'Keep customers informed', text: 'Watch certificate deadlines and published CVE notices. If a service goes down, use a public status page for updates while the team works in private.', guides: ['telemetry-monitors', 'tls', 'cve-notices', 'incidents', 'demo-tour'] },
  ];
  return (
    <>
      <Intro label="Solutions" title="What does your team need to protect?">Start with a customer journey, the people on call or the services you need to keep available.</Intro>
      <div className="grid gap-5 md:grid-cols-2">
        {paths.map(({ icon: Icon, audience, title, text, guides: links }) => (
          <section key={audience} className="flex flex-col rounded-2xl border border-zinc-800 bg-zinc-900 p-6 sm:p-8">
            <div className="flex items-center gap-2 text-sm font-semibold text-accent-300"><Icon className="size-5" />{audience}</div>
            <h2 className="my-4 text-2xl font-semibold tracking-tight">{title}</h2>
            <p className="mb-8 text-base leading-relaxed text-zinc-400">{text}</p>
            <div className="mt-auto flex flex-col items-start gap-3 border-t border-zinc-800 pt-5">
              {links.map((slug) => <GuideLink key={slug} slug={slug} />)}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}

function About() {
  return (
    <div className="grid items-center gap-10 lg:grid-cols-[3fr_2fr]">
      <article>
        <Intro label="About Opsvorn" title="The handoff matters.">An alert tells you something broke. The harder questions are who owns it, what customers should hear and how you know it’s fixed.</Intro>
        <div className="space-y-5 text-base leading-7 text-zinc-300">
          <p>Most teams answer those questions with four or five separate products: one for graphs, one for logs, one for paging, one for the status page. Each has its own bill, its own tags and its own idea of what a service is.</p>
          <p>Opsvorn puts them in one place. The alert, the trace behind it, the person on call and the message to customers all refer to the same service.</p>
          <p>It is open source because the tool you rely on during an outage should be one you can read, fix and keep. You run it on your own servers, and your data stays there.</p>
          <p>Opsvorn is maintained by <a className="focus-ring rounded font-semibold text-accent-300 underline underline-offset-4" href={project.ownerSite}>{project.owner}</a>, a team of site reliability, DevOps and cloud platform engineers who help companies run dependable software.</p>
        </div>
        <div className="mt-8 flex flex-wrap items-center gap-5">
          <a className={primary} href="/demo/">Open the live demo <ArrowRight className="size-4" /></a>
          <Link className={textLink} to="/support">Work with us <ArrowRight className="size-4" /></Link>
        </div>
      </article>
      <div aria-hidden className="relative grid min-h-64 place-items-center overflow-hidden rounded-3xl border border-zinc-800 bg-linear-to-br from-orange-400/10 via-zinc-900 to-rose-400/10 lg:aspect-square">
        {[38, 50, 62, 74, 86, 98, 110].map((size) => <div key={size} className="absolute aspect-square rotate-45 rounded-[18%] border border-accent-400/25" style={{ width: `${size}%` }} />)}
        <Logo className="relative size-28 sm:size-36" />
      </div>
    </div>
  );
}

const panel = 'rounded-2xl border border-zinc-800 bg-zinc-900 p-6 sm:p-8';

function OpenSource() {
  const promises: [icon: LucideIcon, title: string, text: string][] = [
    [Unlock, 'Every feature is included', 'There is one edition. Single sign-on, audit logs, security products and long retention are part of it.'],
    [Infinity, 'No seats, hosts or gigabytes to count', 'Add your whole team and every server. Your own disk is the only limit on how much you keep.'],
    [Scale, 'Apache License 2.0', 'Use it at work, change it, and build on it. You keep the copyright of what you write, and patent rights are included.'],
    [Home, 'Your data stays with you', 'Telemetry is stored in your own PostgreSQL database. You can query it, export it or move it at any time.'],
  ];
  const costs: [item: string, cost: string][] = [
    ['Opsvorn', 'Free'],
    ['The server and database it runs on', 'Whatever you pay for them today'],
    ['Slack, Teams, email and webhook alerts', 'Free'],
    ['Text messages and phone calls', 'Charged by the provider you connect'],
    ['Help from Cloudvorn', 'Optional, agreed with you first'],
  ];
  return (
    <>
      <Intro label="Open source" title="Free, and yours to keep">Opsvorn has no paid edition. Install it, use everything, read the code and change what you need.</Intro>
      <div className="flex flex-wrap items-center gap-5">
        <Link className={primary} to="/install">Install Opsvorn <ArrowRight className="size-4" /></Link>
        <a className={textLink} href={project.source}><GitHubMark className="size-4" /> View the source</a>
      </div>
      <div className="mt-12 grid gap-4 sm:grid-cols-2">
        {promises.map(([Icon, title, text]) => (
          <section key={title} className={panel}>
            <Icon className="size-6 text-accent-300" />
            <h2 className="mt-4 text-xl font-semibold tracking-tight">{title}</h2>
            <p className="mt-2 text-base leading-relaxed text-zinc-400">{text}</p>
          </section>
        ))}
      </div>
      <div className="mt-16 grid gap-10 lg:grid-cols-2">
        <section>
          <h2 className="text-2xl font-semibold tracking-tight">What it costs to run</h2>
          <dl className="mt-5 divide-y divide-zinc-800 border-y border-zinc-800 text-base">
            {costs.map(([item, cost]) => (
              <div key={item} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-4">
                <dt className="font-medium">{item}</dt>
                <dd className="text-zinc-400">{cost}</dd>
              </div>
            ))}
          </dl>
        </section>
        <section>
          <h2 className="text-2xl font-semibold tracking-tight">Take part</h2>
          <ul className="mt-5 space-y-4 text-base leading-relaxed text-zinc-300">
            <li>Found a problem or missing something? <a className={inline} href={project.issues}>Open an issue</a>.</li>
            <li>Want to change the code? Start with the <a className={inline} href={project.contributing}>contributing guide</a>. It explains how to run Opsvorn from source and test a change.</li>
            <li>Found a security problem? Please report it privately, as described in the <a className={inline} href={project.security}>security policy</a>.</li>
            <li>The Opsvorn name and logo belong to {project.owner}. You may use and change the code under the license, but please give a modified version its own name.</li>
          </ul>
        </section>
      </div>
    </>
  );
}

function Install() {
  const ways: { icon: LucideIcon; title: string; text: string; code: string; after: string }[] = [
    { icon: Container, title: 'Docker Compose', text: 'The quickest way, and a good one to stay with. It starts Opsvorn and PostgreSQL on one machine.', code: installCommand, after: 'Open http://localhost:3000 and create the first account.' },
    { icon: Ship, title: 'Kubernetes', text: 'Use the Helm chart when your team already runs a cluster.', code: `helm install opsvorn oci://ghcr.io/adeshinabtm/charts/opsvorn \\\n  --namespace opsvorn --create-namespace \\\n  --set baseUrl=https://opsvorn.example.com \\\n  --set postgresql.enabled=true`, after: 'This also starts a small PostgreSQL. For real use, give the chart your own database.' },
    { icon: Box, title: 'One container', text: 'Just to look around. It keeps its data in an embedded database, so you need nothing but Docker.', code: 'docker run -d -p 3000:3000 -v opsvorn-data:/data \\\n  -e OPSVORN_BASE_URL=http://localhost:3000 \\\n  ghcr.io/adeshinabtm/opsvorn', after: 'Use Docker Compose when you want to keep it.' },
    { icon: FileCode, title: 'From source', text: 'For contributors, or for a machine without Docker. You need Node.js 20 or later, pnpm and PostgreSQL 14 or later.', code: `git clone ${project.source}.git && cd opsvorn\npnpm install && pnpm build\nDATABASE_URL=postgres://user:password@localhost/opsvorn pnpm start`, after: 'Without DATABASE_URL, Opsvorn keeps its data in an embedded database. That is fine for trying it out.' },
  ];
  const next: [title: string, text: string, to: string][] = [
    ['Put it on your own address', 'HTTPS, email, backups and upgrades.', '/docs/self-hosting'],
    ['Connect a first host', 'Install the agent and see metrics within a minute.', '/docs/agent'],
    ['Send a test page', 'Make sure an alert reaches a person.', '/docs/first-alert'],
    ['Bring your setup along', 'Import monitors, dashboards and on-call schedules.', '/docs/switching'],
  ];
  return (
    <>
      <Intro label="Install" title="Up and running in ten minutes">Two CPU cores and 4 GB of memory are enough to start. Pick the way that fits how you already run software.</Intro>
      <div className="grid gap-5">
        {ways.map(({ icon: Icon, title, text, code, after }) => (
          <section key={title} className={clsx(panel, 'grid gap-6 lg:grid-cols-[1fr_1.5fr]')}>
            <div>
              <h2 className="flex items-center gap-3 text-xl font-semibold tracking-tight"><Icon className="size-6 shrink-0 text-accent-300" /> {title}</h2>
              <p className="mt-3 text-base leading-relaxed text-zinc-400">{text}</p>
            </div>
            <div className="min-w-0">
              <CopyCommand code={code} />
              <p className="mt-3 text-sm leading-relaxed text-zinc-400">{after}</p>
            </div>
          </section>
        ))}
      </div>
      <h2 className="mt-16 text-2xl font-semibold tracking-tight">Then</h2>
      <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {next.map(([title, text, to]) => (
          <Link key={to} to={to} className={clsx(card, 'focus-ring sm:p-6')}>
            <span className="flex items-start justify-between gap-3 text-base font-semibold">{title}<ArrowRight className="mt-1 size-4 shrink-0 text-accent-300" /></span>
            <span className="mt-2 text-sm leading-relaxed text-zinc-400">{text}</span>
          </Link>
        ))}
      </div>
    </>
  );
}

function Support() {
  const offers: [title: string, text: string, href: string][] = [
    ['Site reliability', 'SLOs, alerting that people trust, on-call rotations and incident practice.', `${project.services}#reliability`],
    ['DevOps', 'Delivery pipelines, release safety and infrastructure as code.', `${project.services}#devops`],
    ['Cloud platforms', 'Kubernetes and cloud foundations on AWS, Azure and Google Cloud.', `${project.services}#platform`],
    ['Embedded engineers', 'Senior engineers who work inside your team for as long as you need them.', `${project.services}#embedded`],
  ];
  return (
    <>
      <Intro label="Get help" title={`Work with ${project.owner}`}>
        {project.owner} maintains Opsvorn. Its engineers help teams with observability, reliability and cloud platforms, with or without Opsvorn.
      </Intro>
      <div className="flex flex-wrap items-center gap-5">
        <a className={primary} href={project.book}>Book a free 30-minute call <ArrowUpRight className="size-4" /></a>
        <a className={textLink} href={project.contact}>Send a message <ArrowUpRight className="size-4" /></a>
      </div>
      <div className="mt-12 grid gap-4 sm:grid-cols-2">
        {offers.map(([title, text, href]) => (
          <a key={href} href={href} className={clsx(card, 'focus-ring')}>
            <span className="flex items-start justify-between gap-3 text-xl font-semibold tracking-tight">{title}<ArrowUpRight className="mt-1 size-5 shrink-0 text-accent-300" /></span>
            <span className="mt-2 text-base leading-relaxed text-zinc-400">{text}</span>
          </a>
        ))}
      </div>
      <section className={clsx(panel, 'mt-5')}>
        <h2 className="text-xl font-semibold tracking-tight">Help with Opsvorn itself</h2>
        <p className="mt-2 max-w-3xl text-base leading-relaxed text-zinc-400">
          {project.owner} can install it with you, move you from another tool, or build an integration you need.
        </p>
      </section>
      <h2 className="mt-16 text-2xl font-semibold tracking-tight">Help yourself</h2>
      <ul className="mt-5 grid gap-4 text-base leading-relaxed text-zinc-300 sm:grid-cols-3">
        <li className={panel}><h3 className="font-semibold">Guides</h3><p className="mt-1 text-zinc-400">Step-by-step tutorials for every part of the product.</p><Link className={clsx(textLink, 'mt-3')} to="/docs">Read the guides <ArrowRight className="size-4" /></Link></li>
        <li className={panel}><h3 className="font-semibold">Questions and problems</h3><p className="mt-1 text-zinc-400">Search existing issues or open a new one. Answers there help the next person too.</p><a className={clsx(textLink, 'mt-3')} href={project.issues}>Open an issue <ArrowUpRight className="size-4" /></a></li>
        <li className={panel}><h3 className="font-semibold">Security reports</h3><p className="mt-1 text-zinc-400">Please don’t describe a vulnerability in a public issue. The policy explains how to report it privately.</p><a className={clsx(textLink, 'mt-3')} href={project.security}>Security policy <ArrowUpRight className="size-4" /></a></li>
      </ul>
    </>
  );
}

type BlogPost = (typeof posts)[number];

function StoryLink({ post, featured = false }: { post: BlogPost; featured?: boolean }) {
  return (
    <Link
      to={`/blog/${post.slug}`}
      aria-labelledby={post.slug}
      className={clsx('focus-ring group min-w-0 rounded-2xl', featured
        ? 'grid grid-cols-1 overflow-hidden border border-zinc-800 bg-zinc-900 shadow-(--panel-shadow) lg:grid-cols-[1.25fr_1fr]'
        : 'flex flex-col')}
    >
      <div className={clsx('overflow-hidden bg-zinc-800', !featured && 'rounded-xl')}>
        <img
          src={post.image} alt={post.alt} width={1200} height={675} loading={featured ? 'eager' : 'lazy'}
          className="aspect-video h-full w-full object-cover motion-safe:transition-transform motion-safe:duration-500 motion-safe:group-hover:scale-[1.03]"
        />
      </div>
      <div className={clsx('flex flex-1 flex-col items-start', featured ? 'justify-center p-6 sm:p-9 xl:p-12' : 'pt-5')}>
        <span className={eyebrow}>{featured && 'Featured · '}{post.topic}</span>
        <h2 id={post.slug} className={clsx('mt-3 font-semibold tracking-tight text-balance wrap-anywhere', featured ? 'text-3xl sm:text-4xl' : 'text-xl xl:min-h-14')}>
          {post.title}
        </h2>
        <p className={clsx('mt-3 leading-relaxed text-zinc-400', featured ? 'mb-6 text-base sm:text-lg' : 'mb-5 text-[15px]')}>{post.summary}</p>
        <span className={clsx(textLink, !featured && 'mt-auto')}>Read article <ArrowRight className="size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-1" /></span>
      </div>
    </Link>
  );
}

function Blog() {
  const [featured, ...more] = posts;
  return (
    <>
      <Intro label="Opsvorn blog" title="Notes from the on-call desk.">Field guides to reading traces, tuning alerts and managing incidents.</Intro>
      <StoryLink post={featured} featured />
      <div className="mt-12 grid grid-cols-1 gap-x-6 gap-y-12 sm:grid-cols-2 lg:grid-cols-3">
        {more.map((post) => <StoryLink key={post.slug} post={post} />)}
      </div>
    </>
  );
}

function Post({ post }: { post: BlogPost }) {
  return (
    <article className="mx-auto max-w-3xl">
      <Link to="/blog" className={clsx(textLink, 'mb-8')}><ArrowLeft className="size-4" /> All articles</Link>
      <Intro label={post.topic} title={post.title}>{post.summary}</Intro>
      <figure className="mb-10">
        <img className="h-auto w-full rounded-2xl" src={post.image} alt={post.alt} width={1200} height={675} />
        <figcaption className="mt-3 border-l-2 border-accent-400 pl-3 text-sm leading-relaxed text-zinc-400">{post.caption}</figcaption>
      </figure>
      {post.sections.map(([heading, ...paragraphs]) => (
        <section key={heading} className="mb-8">
          <h2 className="text-2xl font-semibold tracking-tight text-balance">{heading}</h2>
          {paragraphs.map((body) => <p key={body} className="mt-3 text-lg leading-8 wrap-anywhere text-zinc-300">{body}</p>)}
        </section>
      ))}
      <div className="border-t border-zinc-800 pt-6"><GuideLink slug={post.guide} /></div>
    </article>
  );
}

/** Every page except the home page. Visitors join or find an organization only on a server that hosts them. */
export function SitePage({ path, hosting }: { path: string; hosting: Hosting }) {
  if (path === '/solutions') return <Solutions />;
  if (path === '/open-source' || path === '/pricing') return <OpenSource />;
  if (path === '/install') return <Install />;
  if (path === '/support') return <Support />;
  if (path === '/about') return <About />;
  if (path === '/blog') return <Blog />;
  if (path === '/docs') return <Docs standalone />;
  if (path === '/login' || path === '/signup') return <WorkspaceAccess key={path} register={path === '/signup'} hosting={hosting} />;
  const post = posts.find((item) => `/blog/${item.slug}` === path);
  if (post) return <Post post={post} />;
  const guide = allGuides.find((item) => `/docs/${item.slug}` === path);
  if (guide) return <Guide guide={guide} standalone />;
  return (
    <Intro label="404" title="Page not found">
      <p>This address doesn’t lead anywhere. It may have moved.</p>
      <Link className={clsx(textLink, 'mt-5')} to="/">Go to the home page <ArrowRight className="size-4" /></Link>
    </Intro>
  );
}
