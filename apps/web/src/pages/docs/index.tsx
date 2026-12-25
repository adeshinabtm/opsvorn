import { clsx } from 'clsx';
import { ArrowLeft } from 'lucide-react';
import { useLayoutEffect } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { project } from '@shared/project';
import { Wordmark } from '../../components/Logo';
import { ThemeSwitcher } from '../../components/ThemeSwitcher';
import { useSession } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { allGuides } from '../site/content';
import { Docs, Guide } from '../site/Docs';
import { wrap } from '../site/layout';

/** The guides, readable from your own server with or without signing in. */
export default function AppDocs() {
  const { slug } = useParams();
  const session = useSession();
  const guide = allGuides.find((item) => item.slug === slug);
  useDocumentTitle(guide?.heading ?? 'Docs');
  useLayoutEffect(() => window.scrollTo(0, 0), [slug]);
  if (slug && !guide) return <Navigate to="/docs" replace />;
  const signedIn = Boolean(session.data?.user);
  return (
    <div className="flex min-h-full flex-col bg-zinc-900 text-zinc-50">
      <header className="sticky top-0 z-20 border-b border-zinc-800/75 bg-zinc-900/95 backdrop-blur-lg">
        <div className={clsx(wrap, 'flex h-16 items-center justify-between gap-4')}>
          <Link to="/" className="focus-ring min-w-0 rounded-lg" aria-label="Opsvorn home"><Wordmark className="h-auto w-28 lg:w-32" /></Link>
          <div className="flex items-center gap-3 sm:gap-5">
            <ThemeSwitcher compact />
            <Link to="/" className="focus-ring inline-flex items-center gap-2 rounded text-sm font-semibold hover:text-accent-300">
              <ArrowLeft className="size-4" /> {signedIn ? 'Back to Opsvorn' : 'Sign in'}
            </Link>
          </div>
        </div>
      </header>
      <main className="flex-1 bg-linear-to-b from-zinc-950 to-zinc-900">
        <div className={clsx(wrap, 'py-10 sm:py-14')}>
          {guide ? <Guide key={guide.slug} guide={guide} standalone={false} /> : <Docs standalone={false} />}
        </div>
      </main>
      <footer className="border-t border-zinc-800 bg-zinc-950 text-sm text-zinc-400">
        <div className={clsx(wrap, 'flex flex-wrap gap-x-6 gap-y-2 py-6')}>
          <a className="focus-ring rounded hover:text-accent-300" href={project.source}>Source code</a>
          <a className="focus-ring rounded hover:text-accent-300" href={project.issues}>Report a problem</a>
          <a className="focus-ring rounded hover:text-accent-300" href={project.ownerSite}>Help from {project.owner}</a>
        </div>
      </footer>
    </div>
  );
}
