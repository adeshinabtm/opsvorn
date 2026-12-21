import { clsx } from 'clsx';
import { ArrowLeft, ArrowRight, ArrowUpRight, BellRing, Check, ChevronRight, ExternalLink, Globe, LockKeyhole, RadioTower, Search, Server } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Logo } from '../../components/Logo';
import { guides, posts } from './content';

export const wrap = 'mx-auto w-full max-w-7xl px-5 sm:px-8 lg:px-12';
export const eyebrow = 'font-mono text-xs font-semibold tracking-[0.12em] text-accent-300 uppercase';
export const primary = 'focus-ring inline-flex min-h-12 items-center justify-center gap-3 rounded-lg bg-accent-600 px-5 py-3 text-[15px] font-semibold text-white shadow-sm transition-colors hover:bg-accent-700';
const textLink = 'focus-ring inline-flex items-center gap-2 rounded text-sm font-semibold text-accent-300 hover:underline';
const card = 'group flex flex-col rounded-2xl border border-zinc-800 bg-zinc-900 p-6 transition-colors hover:border-accent-400/60 sm:p-8';
const input = 'h-12 w-full rounded-lg border border-zinc-600 bg-zinc-900 px-4 text-base text-zinc-100 placeholder:text-zinc-500 focus:outline-2 focus:outline-accent-400';

function Intro({ label, title, children }: { label: string; title: string; children: ReactNode }) {
  return (
    <div className="mb-10 max-w-3xl">
      <p className={eyebrow}>{label}</p>
      <h1 className="mt-4 text-[2rem] leading-[1.1] font-bold tracking-[-0.04em] text-balance wrap-anywhere sm:text-5xl lg:text-6xl">{title}</h1>
      <div className="mt-5 max-w-2xl text-lg leading-relaxed text-zinc-300">{children}</div>
    </div>
  );
}

function GuideLink({ slug }: { slug: string }) {
  const guide = guides.find((g) => g.slug === slug)!;
  return <Link className={textLink} to={`/docs/${guide.slug}`}>{guide.title} guide <ArrowRight className="size-4 shrink-0" /></Link>;
}

function Solutions() {
  const paths = [
    { icon: Globe, audience: 'Engineering', title: 'Catch a broken checkout', text: 'Combine a fast HTTP check with a multi-step API test. Route failures to the team that owns checkout, with the failed step attached to the investigation.', guides: ['uptime', 'api-journeys', 'slos'] },
    { icon: BellRing, audience: 'Site reliability', title: 'Keep the right person on call', text: 'Bring your existing rotations, cover an absence with an override and notify the backup if nobody responds.', guides: ['on-call', 'on-call-import', 'notifications'] },
    { icon: RadioTower, audience: 'Service operations', title: 'Keep customers informed', text: 'Watch certificate deadlines and published CVE notices. If a service goes down, use a public status page for updates while the team works in private.', guides: ['tls', 'cve-notices', 'incidents'] },
  ];
  return (
    <>
      <Intro label="Solutions" title="What does your team need to protect?">Start with a customer journey, the people on call or the services you need to keep available.</Intro>
      <div className="grid gap-5 lg:grid-cols-3">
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

function Pricing() {
  return (
    <>
      <Intro label="Pricing" title="Plan for the infrastructure you use.">The current private release is self-hosted. Opsvorn has no per-user or per-check fees. There is no public cloud subscription price yet.</Intro>
      <div className="grid gap-8 lg:grid-cols-2 lg:gap-14">
        <section className="rounded-2xl border border-accent-400/40 bg-linear-to-br from-accent-400/10 to-zinc-900 p-6 sm:p-9">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-3xl font-semibold tracking-tight">Self-hosted</h2>
            <span className="rounded-full bg-accent-400/15 px-3 py-1 text-xs font-semibold text-accent-200">Private release</span>
          </div>
          <p className="mt-3 text-base text-zinc-400">Run the workspace on your own server and database.</p>
          <ul className="my-7 grid gap-3">
            {guides.map((g) => <li key={g.slug} className="flex items-center gap-3 text-base text-zinc-200"><Check className="size-4 shrink-0 text-accent-300" />{g.title}</li>)}
          </ul>
          <Link className={primary} to="/docs">Read the setup guide <ArrowRight className="size-4" /></Link>
        </section>
        <section className="py-4">
          <h2 className="mb-2 text-2xl font-semibold tracking-tight">What to budget for</h2>
          <dl className="divide-y divide-zinc-800">
            {[
              ['Compute', 'An always-on server runs your checks, schedules and escalations. More frequent checks and more locations increase the work it needs to do.'],
              ['Database and backups', 'Plan storage for check history, incident records and backups. Your retention window affects how much you need.'],
              ['Message delivery', 'Your providers bill separately for services such as Twilio calls, SMS and email. A webhook can use a receiver you already operate.'],
            ].map(([title, detail]) => (
              <div key={title} className="py-5">
                <dt className="text-lg font-semibold">{title}</dt>
                <dd className="mt-1 text-base leading-relaxed text-zinc-400">{detail}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </>
  );
}

function About({ home }: { home: string }) {
  return (
    <div className="grid items-center gap-10 lg:grid-cols-[3fr_2fr]">
      <article>
        <Intro label="About Opsvorn" title="The handoff matters.">An alert tells you something broke. The harder questions are who owns it, what customers should hear and how you know it’s fixed.</Intro>
        <div className="space-y-5 text-base leading-7 text-zinc-300">
          <p>Opsvorn brings uptime checks, on-call schedules and incident communications into one self-hosted workspace. A team can follow the same service from its first failed check to the last public update.</p>
          <p>We believe the person carrying the pager should know why they were called, customers should be able to see progress, and the team should control where its monitoring data lives.</p>
        </div>
        <Link className={clsx(primary, 'mt-8')} to={`${home}#demo`}>Try the incident demo <ArrowRight className="size-4" /></Link>
      </article>
      <div aria-hidden className="relative grid min-h-64 place-items-center overflow-hidden rounded-3xl border border-zinc-800 bg-linear-to-br from-orange-400/10 via-zinc-900 to-rose-400/10 lg:aspect-square">
        {[38, 50, 62, 74, 86, 98, 110].map((size) => <div key={size} className="absolute aspect-square rotate-45 rounded-[18%] border border-accent-400/25" style={{ width: `${size}%` }} />)}
        <Logo className="relative size-28 sm:size-36" />
      </div>
    </div>
  );
}

function Blog() {
  return (
    <>
      <Intro label="Opsvorn blog" title="Notes from the on-call desk.">Practical field guides to testing services and coordinating incident response.</Intro>
      <div className="grid gap-5 lg:grid-cols-3">
        {posts.map((post) => (
          <Link key={post.slug} className={clsx(card, 'focus-ring')} to={`/blog/${post.slug}`}>
            <span className={eyebrow}>{post.topic}</span>
            <h2 className="mt-6 text-2xl font-semibold tracking-tight">{post.title}</h2>
            <p className="mt-3 mb-8 text-base leading-relaxed text-zinc-400">{post.summary}</p>
            <span className={clsx(textLink, 'mt-auto')}>Read article <ArrowRight className="size-4" /></span>
          </Link>
        ))}
      </div>
    </>
  );
}

function Post({ post }: { post: (typeof posts)[number] }) {
  return (
    <article className="mx-auto max-w-3xl">
      <Link to="/blog" className={clsx(textLink, 'mb-8')}><ArrowLeft className="size-4" /> All articles</Link>
      <Intro label={post.topic} title={post.title}>{post.summary}</Intro>
      {post.sections.map(([heading, body]) => (
        <section key={heading} className="mb-8">
          <h2 className="text-2xl font-semibold tracking-tight">{heading}</h2>
          <p className="mt-3 text-lg leading-8 text-zinc-300">{body}</p>
        </section>
      ))}
      <div className="border-t border-zinc-800 pt-6"><GuideLink slug={post.guide} /></div>
    </article>
  );
}

function Docs({ entry, label }: { entry: string; label: string }) {
  const [query, setQuery] = useState('');
  const matches = guides.filter((guide) => [guide.title, guide.heading, guide.summary, ...guide.steps.flat()].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <>
      <Intro label="Documentation" title="Get started with Opsvorn">Set up your workspace, run your first check and decide who should hear about an outage.</Intro>
      <div className="mb-10 grid grid-cols-1 gap-6 rounded-2xl border border-zinc-800 bg-zinc-900 p-5 sm:p-8 lg:grid-cols-2">
        <section className="min-w-0">
          <h2 className="flex items-center gap-3 text-xl font-semibold"><Server className="size-5 text-accent-300" /> Set up a workspace</h2>
          <p className="mt-3 text-base leading-relaxed text-zinc-400">With an authorized copy of the private release, Node.js 20.19+ and pnpm 10, run these commands in the repository root:</p>
          <pre className="mt-4 overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-sm leading-6 text-zinc-200"><code>{'pnpm install --frozen-lockfile\npnpm build\nHOST=127.0.0.1 pnpm start'}</code></pre>
          <p className="mt-3 text-sm leading-relaxed text-zinc-400">Open http://127.0.0.1:3000 and select Create workspace. Set up the owner locally before allowing public access. For production, configure persistent storage, backups and HTTPS.</p>
        </section>
        <section className="lg:border-l lg:border-zinc-800 lg:pl-8">
          <h2 className="text-xl font-semibold">Already on a team?</h2>
          <p className="mt-3 text-base leading-relaxed text-zinc-400">Your administrator can give you the HTTPS address of your workspace. Sign in there with your team account and complete any required verification.</p>
          <Link to={entry} className={clsx(textLink, 'mt-4')}>{label} <ArrowRight className="size-4" /></Link>
          <h2 className="mt-7 text-xl font-semibold">Your first drill</h2>
          <p className="mt-2 text-base leading-relaxed text-zinc-400">Pick a test service and a test contact. Set up paging, create an HTTP check and verify both acknowledgment and recovery before you turn on production notifications.</p>
          <Link to="/docs/on-call" className={clsx(textLink, 'mt-4')}>Configure on-call <ArrowRight className="size-4" /></Link>
        </section>
      </div>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
        <h2 className="text-2xl font-semibold">Feature guides</h2>
        <label className="relative w-full max-w-sm">
          <Search aria-hidden className="absolute top-3.5 left-3.5 size-5 text-zinc-500" />
          <input className={clsx(input, 'pl-11')} type="search" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search guides" placeholder="Search guides…" />
        </label>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {matches.map(({ slug, icon: Icon, title, heading }) => (
          <Link key={slug} to={`/docs/${slug}`} className={clsx(card, 'focus-ring')}>
            <span className="flex items-center gap-2 text-sm font-semibold text-accent-300"><Icon className="size-4" /> {title}</span>
            <span className="mt-3 flex items-start justify-between gap-3 text-lg font-semibold">{heading}<ChevronRight className="mt-1 size-5 shrink-0" /></span>
          </Link>
        ))}
      </div>
      {!matches.length && <p role="status" className="text-base text-zinc-400">No guides match. <button type="button" className={textLink} onClick={() => setQuery('')}>Clear search</button></p>}
    </>
  );
}

function Guide({ guide, standalone }: { guide: (typeof guides)[number]; standalone: boolean }) {
  return (
    <div className="grid items-start gap-10 lg:grid-cols-[260px_1fr] lg:gap-16">
      <nav aria-label="Feature guides" className="order-last grid gap-1 lg:sticky lg:top-28 lg:order-first">
        <Link to="/docs" className={clsx(textLink, 'mb-3 px-3')}><ArrowLeft className="size-4" /> All documentation</Link>
        {guides.map(({ slug, icon: Icon, title }) => (
          <Link key={slug} className="focus-ring flex items-center gap-3 rounded-lg px-3 py-3 text-sm font-medium text-zinc-300 hover:bg-zinc-800/50 aria-[current=page]:bg-accent-400/10 aria-[current=page]:text-accent-300" to={`/docs/${slug}`} aria-current={slug === guide.slug ? 'page' : undefined}>
            <Icon className="size-4 shrink-0" /> {title}
          </Link>
        ))}
      </nav>
      <article className="min-w-0 max-w-3xl">
        <Intro label={guide.title} title={guide.heading}>{guide.summary}</Intro>
        <ol className="space-y-8">
          {guide.steps.map(([heading, text], i) => (
            <li key={heading} className="flex items-start gap-4">
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-accent-400/15 font-mono text-sm font-semibold text-accent-300">{i + 1}</span>
              <div className="min-w-0">
                <h2 className="text-xl font-semibold leading-8">{heading}</h2>
                <p className="mt-1 text-base leading-7 wrap-anywhere text-zinc-300">{text}</p>
              </div>
            </li>
          ))}
        </ol>
        <div className="my-8 rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-6">
          <h2 className="font-semibold text-emerald-300">Verify the result</h2>
          <p className="mt-1 text-base leading-7 text-zinc-300">{guide.verify}</p>
        </div>
        <Link to={standalone ? '/login' : guide.href} className={primary}>{standalone ? 'Log in to your workspace' : 'Open in Opsvorn'} <ArrowUpRight className="size-4" /></Link>
      </article>
    </div>
  );
}

/** The public site has no access to a team's users, passwords or sessions. */
function WorkspaceLogin() {
  const [address, setAddress] = useState('');
  const [origin, setOrigin] = useState('');
  const [error, setError] = useState('');
  function checkAddress(event: FormEvent) {
    event.preventDefault();
    const url = URL.parse(address.trim());
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      setError('Enter your workspace’s full HTTPS address without a path, username or password.');
      return;
    }
    const host = url.hostname.replace(/\.$/, '');
    if ([window.location.hostname, 'opsvorn.com', 'www.opsvorn.com', 'opsvorn.vercel.app'].includes(host)) {
      setError('This is the public website. Ask your administrator for your team’s workspace address.');
      return;
    }
    setOrigin(url.origin);
  }
  return (
    <section className="mx-auto max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-(--panel-shadow) sm:p-9">
      <LockKeyhole className="mb-5 size-7 text-accent-300" />
      <h1 className="text-2xl font-semibold tracking-tight">Log in to Opsvorn</h1>
      <p className="mt-3 text-base leading-relaxed text-zinc-400">Your team hosts its own workspace. Use the address your administrator gave you. You’ll sign in there, not on this site.</p>
      <form onSubmit={checkAddress} className="mt-6">
        <label htmlFor="workspace" className="text-sm font-semibold">Workspace URL</label>
        <input id="workspace" type="url" autoComplete="off" placeholder="https://ops.example.com" required className={clsx(input, 'mt-2')} value={address} onChange={(e) => { setAddress(e.target.value); setError(''); setOrigin(''); }} />
        {error && <p role="alert" className="mt-3 text-sm text-rose-300">{error}</p>}
        {origin ? (
          <div aria-live="polite">
            <p className="mt-4 text-sm break-all text-zinc-300">Continue only if you recognize <strong>{origin}</strong>.</p>
            <a href={`${origin}/login`} rel="noreferrer" className={clsx(primary, 'mt-4 w-full')}>Open workspace login <ExternalLink className="size-4" /></a>
          </div>
        ) : <button type="submit" className={clsx(primary, 'mt-5 w-full cursor-pointer')}>Continue <ArrowRight className="size-4" /></button>}
      </form>
      <Link className={clsx(textLink, 'mt-6')} to="/docs">Setting up Opsvorn for the first time? <ArrowRight className="size-4 shrink-0" /></Link>
    </section>
  );
}

export function SitePage({ path, entry, label, home, standalone }: { path: string; entry: string; label: string; home: string; standalone: boolean }) {
  if (path === '/solutions') return <Solutions />;
  if (path === '/pricing') return <Pricing />;
  if (path === '/about') return <About home={home} />;
  if (path === '/blog') return <Blog />;
  if (path === '/docs') return <Docs entry={entry} label={label} />;
  if (path === '/login' && standalone) return <WorkspaceLogin />;
  const post = posts.find((item) => `/blog/${item.slug}` === path);
  if (post) return <Post post={post} />;
  const guide = guides.find((item) => `/docs/${item.slug}` === path);
  if (guide) return <Guide guide={guide} standalone={standalone} />;
  return <Intro label="404" title="Page not found"><Link className={textLink} to={home}>Return to Opsvorn <ArrowRight className="size-4" /></Link></Intro>;
}
