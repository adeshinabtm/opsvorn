import { clsx } from 'clsx';
import { ArrowLeft, ArrowRight, ArrowUpRight, BellRing, ChartLine, ChevronRight, CirclePlay, Copy, Globe, RadioTower, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Logo } from '../../components/Logo';
import { copyText } from '../../lib/clipboard';
import { allGuides, guides, posts, tutorials, type GuideContent } from './content';
import { Pricing, WorkspaceAccess, type Hosting } from './Hosted';
import { card, eyebrow, input, Intro, primary, textLink } from './layout';

function GuideLink({ slug }: { slug: string }) {
  const guide = allGuides.find((g) => g.slug === slug)!;
  return <Link className={textLink} to={`/docs/${guide.slug}`}>{guide.title} guide <ArrowRight className="size-4 shrink-0" /></Link>;
}

function Solutions() {
  const paths = [
    { icon: ChartLine, audience: 'Cloud operations', title: 'See what changed', text: 'Connect workloads on Azure, AWS or Google Cloud. Put host metrics, logs, events and traces on one dashboard and alert on the signals that matter.', guides: ['agent', 'infrastructure', 'log-ingestion', 'custom-metrics', 'dashboards'] },
    { icon: Globe, audience: 'Engineering', title: 'Catch a broken checkout', text: 'Check an endpoint, test a sequence of API calls or click through checkout in a browser. Trace a slow request to the operation that held it up.', guides: ['uptime', 'api-journeys', 'browser-tests', 'apm', 'slos'] },
    { icon: BellRing, audience: 'Site reliability', title: 'Keep the right person on call', text: 'Bring your existing rotations, cover an absence with an override and notify the backup if nobody responds.', guides: ['on-call', 'on-call-import', 'notifications', 'chat-alerts', 'first-alert'] },
    { icon: RadioTower, audience: 'Service operations', title: 'Keep customers informed', text: 'Watch certificate deadlines and published CVE notices. If a service goes down, use a public status page for updates while the team works in private.', guides: ['telemetry-monitors', 'tls', 'cve-notices', 'incidents', 'incident-demo'] },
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
          <p>Opsvorn hosts a separate workspace for every organization. From your own subdomain, your team can connect cloud workloads, monitor uptime and coordinate incidents.</p>
          <p>Use Opsvorn Agent to bring logs, metrics, events and traces together. A shared dashboard gives the next responder the context behind the page, while a public status page keeps customers informed.</p>
        </div>
        <Link className={clsx(primary, 'mt-8')} to="/demo">Try the incident demo <ArrowRight className="size-4" /></Link>
      </article>
      <div aria-hidden className="relative grid min-h-64 place-items-center overflow-hidden rounded-3xl border border-zinc-800 bg-linear-to-br from-orange-400/10 via-zinc-900 to-rose-400/10 lg:aspect-square">
        {[38, 50, 62, 74, 86, 98, 110].map((size) => <div key={size} className="absolute aspect-square rotate-45 rounded-[18%] border border-accent-400/25" style={{ width: `${size}%` }} />)}
        <Logo className="relative size-28 sm:size-36" />
      </div>
    </div>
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
      <div className="mt-12 grid grid-cols-1 gap-x-6 gap-y-12 sm:grid-cols-2 xl:grid-cols-4">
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

const collections = [
  { name: 'Tutorials', items: tutorials },
  { name: 'Feature guides', items: guides },
];

function Docs({ entry, label, preview }: { entry: string; label: string; preview: boolean }) {
  const [, setParams] = useSearchParams();
  const [query, setQuery] = useState('');
  useEffect(() => setQuery(new URLSearchParams(location.search).get('q') ?? ''), []);
  function search(value: string) {
    setQuery(value);
    setParams(value ? { q: value } : {}, { replace: true });
  }
  const terms = query.toLowerCase().split(/[\s-]+/).filter(Boolean);
  const results = collections.map(({ name, items }) => ({
    name,
    items: items.filter((g) => {
      const text = [name, g.slug, g.title, g.heading, g.summary, ...g.steps.flat(), g.verify].join(' ').toLowerCase();
      return terms.every((term) => text.includes(term));
    }),
  }));
  return (
    <>
      <Intro label="Documentation" title="Get started with Opsvorn">Practice an incident first, or follow a tutorial to connect your cloud, build a monitor and page your team.</Intro>
      <div className="mb-9 grid grid-cols-1 gap-5 lg:grid-cols-2">
        <section className="rounded-2xl border border-accent-400/35 bg-linear-to-br from-orange-400/10 to-zinc-900 p-5 sm:p-7">
          <h2 className="flex items-center gap-2 text-xl font-semibold"><CirclePlay className="size-5 shrink-0 text-accent-300" /> Start without an account</h2>
          <p className="mt-3 text-base leading-relaxed text-zinc-300">Investigate a slow checkout, acknowledge the page and share an update with customers. The demo uses sample data and sends no messages.</p>
          <div className="mt-5 flex flex-wrap items-center gap-5">
            <Link className={primary} to="/demo">Try incident demo <ArrowRight className="size-4" /></Link>
            <Link className={textLink} to="/docs/incident-demo">Read the walkthrough <ArrowRight className="size-4" /></Link>
          </div>
        </section>
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-5 sm:p-7">
          <h2 className="text-xl font-semibold">Plan your workspace</h2>
          <p className="mt-3 text-base leading-relaxed text-zinc-300">{preview
            ? 'Public registration and sign-in are not open yet. Preview your team’s address or estimate a plan now. Collecting real data and sending alerts require a provisioned workspace.'
            : 'Learn how organization addresses work and how to invite responders. To run a drill in a workspace, use an isolated test service and approved test contacts.'}</p>
          <div className="mt-5 flex flex-wrap items-center gap-5">
            <Link className={textLink} to="/pricing">Estimate your plan <ArrowRight className="size-4" /></Link>
            <Link className={textLink} to={preview ? '/signup' : entry}>{preview ? 'Preview your address' : label} <ArrowRight className="size-4" /></Link>
          </div>
        </section>
      </div>
      <div className="mb-8 flex flex-wrap items-center gap-4">
        <label className="relative max-w-2xl min-w-0 grow">
          <Search aria-hidden className="absolute top-3.5 left-3.5 size-5 text-zinc-500" />
          <input className={clsx(input, 'pl-11')} type="search" value={query} onChange={(e) => search(e.target.value)} aria-label="Search guides" placeholder="Search tutorials and guides…" />
        </label>
        {query && <button type="button" className={clsx(textLink, 'cursor-pointer')} onClick={() => search('')}>Clear search</button>}
      </div>
      {results.map(({ name, items }) => items.length > 0 && (
        <section key={name} className="mb-10">
          <h2 className="mb-5 text-2xl font-semibold">{name}</h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {items.map(({ slug, icon: Icon, title, heading }) => (
              <Link key={slug} to={`/docs/${slug}`} className={clsx(card, 'focus-ring')}>
                <span className="flex items-center gap-2 text-sm font-semibold text-accent-300"><Icon className="size-4" /> {title}</span>
                <span className="mt-3 flex items-start justify-between gap-3 text-lg font-semibold">{heading}<ChevronRight className="mt-1 size-5 shrink-0" /></span>
              </Link>
            ))}
          </div>
        </section>
      ))}
      {results.every(({ items }) => !items.length) && <p role="status" className="text-base text-zinc-400">No guides match. Try “checkout”, “Azure” or “webhook”.</p>}
    </>
  );
}

function Example({ code }: { code: string }) {
  const [result, setResult] = useState('');
  return (
    <div className="mt-3 rounded-xl border border-zinc-800 bg-zinc-950 p-4">
      <pre className="text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-zinc-200"><code>{code}</code></pre>
      <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-zinc-800 pt-3">
        <button type="button" className={clsx(textLink, 'cursor-pointer')} onClick={async () => setResult(await copyText(code) ? 'Copied' : 'Copy failed. Select the example and copy it manually.')}>
          <Copy className="size-4" /> Copy example
        </button>
        <span role="status" className="text-sm text-zinc-300">{result}</span>
      </div>
    </div>
  );
}

function Guide({ guide, standalone, preview }: { guide: GuideContent; standalone: boolean; preview: boolean }) {
  const tutorial = tutorials.includes(guide);
  const workspace = standalone && guide.slug === 'workspace';
  const [destination, action] = guide.publicAction ? [guide.href, guide.publicAction]
    : workspace ? ['/signup', preview ? 'Preview your address' : 'Set up your organization']
    : preview ? ['/demo', 'Try incident demo']
    : standalone ? ['/login', 'Log in to your workspace']
    : [guide.href, 'Open in Opsvorn'];
  const next = allGuides.find((g) => g.slug === guide.next);
  return (
    <div className="grid grid-cols-1 items-start gap-10 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-16">
      <nav aria-label="Documentation" className="order-last grid gap-1 lg:sticky lg:top-28 lg:order-first lg:max-h-[calc(100dvh-8rem)] lg:overflow-y-auto lg:p-1">
        <Link to="/docs" className={clsx(textLink, 'mb-3 px-3')}><ArrowLeft className="size-4" /> All documentation</Link>
        <h2 className="mb-1 px-3 text-base font-semibold">{tutorial ? 'Tutorials' : 'Feature guides'}</h2>
        {(tutorial ? tutorials : guides).map(({ slug, icon: Icon, title }) => (
          <Link key={slug} className="focus-ring flex items-center gap-3 rounded-lg px-3 py-3 text-sm font-medium text-zinc-300 hover:bg-zinc-800/50 aria-[current=page]:bg-accent-400/10 aria-[current=page]:text-accent-300" to={`/docs/${slug}`} aria-current={slug === guide.slug ? 'page' : undefined}>
            <Icon className="size-4 shrink-0" /> {title}
          </Link>
        ))}
      </nav>
      <article className="min-w-0 max-w-3xl">
        <Intro label={guide.title} title={guide.heading}>{guide.summary}</Intro>
        {guide.href === '/demo' && <Link to="/demo" className={clsx(primary, 'mb-8')}><CirclePlay className="size-5" /> Start the demo</Link>}
        <ol className="space-y-8">
          {guide.steps.map(([heading, text, example], i) => (
            <li key={heading} className="flex items-start gap-4">
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-accent-400/15 font-mono text-sm font-semibold text-accent-300">{i + 1}</span>
              <div className="min-w-0">
                <h2 className="text-xl font-semibold leading-8">{heading}</h2>
                <p className="mt-1 text-base leading-7 wrap-anywhere text-zinc-300">{text}</p>
                {example && <Example code={example} />}
              </div>
            </li>
          ))}
        </ol>
        <div className="my-8 rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-6">
          <h2 className="font-semibold text-emerald-300">Verify the result</h2>
          <p className="mt-1 text-base leading-7 text-zinc-300">{guide.verify}</p>
        </div>
        <div className="flex flex-wrap items-center gap-5">
          <Link to={destination} className={primary}>{action} <ArrowUpRight className="size-4 shrink-0" /></Link>
          {next && <Link to={`/docs/${next.slug}`} className={textLink}>Next: {next.title} <ArrowRight className="size-4 shrink-0" /></Link>}
        </div>
      </article>
    </div>
  );
}

export function SitePage({ path, entry, label, home, standalone, hosting }: { path: string; entry: string; label: string; home: string; standalone: boolean; hosting: Hosting }) {
  const preview = hosting?.mode === 'preview';
  if (path === '/solutions') return <Solutions />;
  if (path === '/pricing') return <Pricing standalone={standalone} preview={preview} />;
  if (path === '/about') return <About />;
  if (path === '/blog') return <Blog />;
  if (path === '/docs') return <Docs entry={entry} label={label} preview={preview} />;
  if ((path === '/login' || path === '/signup') && standalone) return <WorkspaceAccess register={path === '/signup'} hosting={hosting} />;
  const post = posts.find((item) => `/blog/${item.slug}` === path);
  if (post) return <Post post={post} />;
  const guide = allGuides.find((item) => `/docs/${item.slug}` === path);
  if (guide) return <Guide guide={guide} standalone={standalone} preview={preview} />;
  return <Intro label="404" title="Page not found"><Link className={textLink} to={home}>Return to Opsvorn <ArrowRight className="size-4" /></Link></Intro>;
}
