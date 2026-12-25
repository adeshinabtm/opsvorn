import { useLayoutEffect } from 'react';
import { useLocation } from 'react-router';
import { useDocumentTitle } from '../../lib/hooks';
import { pages } from './content';
import { Home } from './Home';
import { useHosting } from './Hosted';
import { SitePage } from './Pages';
import { Footer, Header, Page } from './Shell';

/** The public website. A server that hosts organizations shows it at its main address. */
export default function Site() {
  const { pathname, hash, key } = useLocation();
  const path = pathname.replace(/\/+$/, '') || '/';
  useDocumentTitle(pages[path]?.title ?? 'Page not found');
  // A repeated link to the same section gets a new key. Typing in the guide search must not move the page.
  const scrollKey = hash ? key : '';
  useLayoutEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
    else window.scrollTo(0, 0);
  }, [hash, path, scrollKey]);
  const hosting = useHosting();
  const hosted = hosting?.mode === 'hosted';
  return (
    <div id="home" className="flex min-h-full flex-col bg-zinc-900 text-zinc-50">
      <a href="#content" className="focus-ring sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-zinc-900 focus:px-4 focus:py-2 focus:text-zinc-100">
        Skip to content
      </a>
      <Header path={path} hosted={hosted} />
      {path === '/' ? <Home hosted={hosted} /> : <Page><SitePage key={path} path={path} hosting={hosting} /></Page>}
      <Footer />
    </div>
  );
}
