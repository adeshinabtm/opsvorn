import { clsx } from 'clsx';
import { ArrowLeft, ArrowRight, ArrowUpRight, ChevronRight, CirclePlay, Copy, Search, ServerCog } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { project } from '@shared/project';
import { copyText } from '../../lib/clipboard';
import { allGuides, guides, tutorials, type GuideContent } from './content';
import { card, input, Intro, primary, textLink } from './layout';

const collections = [
  { name: 'Tutorials', items: tutorials },
  { name: 'Feature guides', items: guides },
];

export function Docs({ standalone }: { standalone: boolean }) {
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
      <Intro label="Documentation" title={standalone ? 'Learn Opsvorn' : 'How things work'}>
        {standalone
          ? 'Install it, connect your first source, build a monitor and page your team. Every guide starts from an empty workspace.'
          : 'Connect a source, build a monitor and page your team. Each guide names the page to open and how to check the result.'}
      </Intro>
      {standalone && (
        <div className="mb-10 grid grid-cols-1 gap-5 lg:grid-cols-2">
          <section className="rounded-2xl border border-accent-400/35 bg-linear-to-br from-orange-400/10 to-zinc-900 p-5 sm:p-7">
            <h2 className="flex items-center gap-2 text-xl font-semibold"><CirclePlay className="size-5 shrink-0 text-accent-300" /> Look around first</h2>
            <p className="mt-3 text-base leading-relaxed text-zinc-300">The live demo is the real product with a week of sample data. Follow an outage from the first alert to the status page. Nothing is sent to anyone.</p>
            <div className="mt-5 flex flex-wrap items-center gap-5">
              <a className={primary} href="/demo/">Open the live demo <ArrowRight className="size-4" /></a>
              <Link className={textLink} to="/docs/demo-tour">Take the guided tour <ArrowRight className="size-4" /></Link>
            </div>
          </section>
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-5 sm:p-7">
            <h2 className="flex items-center gap-2 text-xl font-semibold"><ServerCog className="size-5 shrink-0 text-accent-300" /> Run your own</h2>
            <p className="mt-3 text-base leading-relaxed text-zinc-300">Start Opsvorn with Docker Compose, put it behind your own address, and connect a first host. The self-hosting guide also covers backups and upgrades.</p>
            <div className="mt-5 flex flex-wrap items-center gap-5">
              <Link className={textLink} to="/install">Install Opsvorn <ArrowRight className="size-4" /></Link>
              <Link className={textLink} to="/docs/self-hosting">Self-hosting guide <ArrowRight className="size-4" /></Link>
            </div>
          </section>
        </div>
      )}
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
      <section className="mt-12 flex flex-wrap items-center justify-between gap-x-8 gap-y-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5 sm:p-7">
        <div className="max-w-2xl">
          <h2 className="text-lg font-semibold">Looking for the reference?</h2>
          <p className="mt-1 text-base leading-relaxed text-zinc-400">Every setting, API route and data format is documented next to the source code.</p>
        </div>
        <div className="flex flex-wrap items-center gap-5">
          <a className={textLink} href={`${project.source}/tree/main/docs`}>Reference on GitHub <ArrowUpRight className="size-4" /></a>
          <a className={textLink} href={project.issues}>Ask a question <ArrowUpRight className="size-4" /></a>
        </div>
      </section>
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

export function Guide({ guide, standalone }: { guide: GuideContent; standalone: boolean }) {
  const tutorial = tutorials.includes(guide);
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
        <p className="mt-8 text-sm leading-6 text-zinc-400">
          Can’t see a page in the menu? Its group may be closed. Choose “Search or jump to…” at the top of Opsvorn and type the page’s name.
        </p>
        <div className="my-8 rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-6">
          <h2 className="font-semibold text-emerald-300">Verify the result</h2>
          <p className="mt-1 text-base leading-7 text-zinc-300">{guide.verify}</p>
        </div>
        <div className="flex flex-wrap items-center gap-5">
          {standalone
            ? <a href={`/demo${guide.href}`} className={primary}>Open this page in the demo <ArrowUpRight className="size-4 shrink-0" /></a>
            : <Link to={guide.href} className={primary}>Open in Opsvorn <ArrowRight className="size-4 shrink-0" /></Link>}
          {next && <Link to={`/docs/${next.slug}`} className={textLink}>Next: {next.title} <ArrowRight className="size-4 shrink-0" /></Link>}
        </div>
      </article>
    </div>
  );
}
