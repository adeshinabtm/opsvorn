import { clsx } from 'clsx';
import { ArrowRight, Menu, X } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { project } from '@shared/project';
import { Wordmark } from '../../components/Logo';
import { ThemeSwitcher } from '../../components/ThemeSwitcher';
import { navigation } from './content';
import { wrap } from './layout';

/** Choosing the section you are already in brings you back to its top. */
export function revisit(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (event.currentTarget.pathname !== location.pathname.replace(/\/+$/, '')) return;
  event.preventDefault();
  window.scrollTo(0, 0);
}

export function GitHubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.78 0c2.2-1.49 3.16-1.18 3.16-1.18.63 1.59.23 2.76.12 3.05.74.81 1.18 1.83 1.18 3.09 0 4.41-2.69 5.38-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

const menuLink = 'focus-ring rounded py-2.5 hover:text-accent-300';

export function Header({ path, hosted }: { path: string; hosted: boolean }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLElement>(null);
  useEffect(() => {
    if (open) menu.current?.querySelector('a')?.focus({ preventScroll: true });
  }, [open]);
  const close = () => setOpen(false);
  return (
    <header
      className="sticky top-0 z-20 border-b border-zinc-800/75 bg-zinc-900/95 backdrop-blur-lg"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) close();
      }}
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          close();
          toggle.current?.focus();
        }
      }}
    >
      <div className={clsx(wrap, 'flex h-16 items-center justify-between gap-2 max-[370px]:px-3 lg:h-[74px]')}>
        <Link to="/#home" onClick={close} className="focus-ring min-w-0 rounded-lg" aria-label="Opsvorn home">
          <Wordmark className="h-auto w-28 lg:w-36" />
        </Link>
        <nav
          ref={menu}
          id="product-nav"
          aria-label="Product"
          className={clsx(
            'gap-1 text-sm font-medium text-zinc-300 lg:flex lg:items-center lg:gap-5 xl:gap-7',
            open
              ? 'max-lg:absolute max-lg:inset-x-0 max-lg:top-full max-lg:grid max-lg:max-h-[calc(100dvh-4rem)] max-lg:overflow-y-auto max-lg:border-b max-lg:border-zinc-800 max-lg:bg-zinc-900 max-lg:p-5 max-lg:shadow-(--panel-shadow)'
              : 'max-lg:hidden',
          )}
        >
          <Link to="/#platform" onClick={close} className={menuLink}>Platform</Link>
          {navigation.map(([name, href]) => (
            <Link
              key={href} to={href} onClick={(event) => { close(); revisit(event); }}
              aria-current={path === href || path.startsWith(`${href}/`) ? 'page' : undefined}
              className={clsx(menuLink, 'aria-[current=page]:text-accent-300')}
            >
              {name}
            </Link>
          ))}
          <a href="/demo/" className={clsx(menuLink, 'lg:hidden')}>Live demo</a>
          {hosted && <Link to="/login" onClick={close} className={clsx(menuLink, 'lg:hidden')}>Log in</Link>}
        </nav>
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
          <ThemeSwitcher compact />
          <a href={project.source} aria-label="Source code on GitHub" className="focus-ring grid size-9 place-items-center rounded-lg text-zinc-300 hover:text-zinc-50">
            <GitHubMark className="size-5" />
          </a>
          {hosted
            ? <Link to="/login" className="focus-ring hidden rounded-lg px-2 py-2 text-sm font-semibold hover:text-accent-300 lg:block">Log in</Link>
            : <a href="/demo/" className="focus-ring hidden rounded-lg px-2 py-2 text-sm font-semibold whitespace-nowrap hover:text-accent-300 lg:block">Live demo</a>}
          <Link to={hosted ? '/signup' : '/install'} onClick={close} className="focus-ring hidden items-center gap-2 rounded-lg bg-zinc-50 px-4 py-2.5 text-sm font-semibold whitespace-nowrap text-zinc-950 hover:bg-zinc-200 sm:inline-flex">
            {hosted ? 'Create organization' : 'Install'} <ArrowRight className="size-4" />
          </Link>
          <button ref={toggle} type="button" aria-controls="product-nav" aria-expanded={open} aria-label={open ? 'Close menu' : 'Open menu'} onClick={() => setOpen(!open)} className="focus-ring grid size-9 cursor-pointer place-items-center rounded-lg text-zinc-100 lg:hidden">
            {open ? <X className="size-5" /> : <Menu className="size-5" />}
          </button>
        </div>
      </div>
    </header>
  );
}

const footer: [title: string, links: [name: string, href: string][]][] = [
  ['Product', [['Live demo', '/demo/'], ['Solutions', '/solutions'], ['Install', '/install'], ['Switch to Opsvorn', '/docs/switching'], ['Release notes', project.releases]]],
  ['Learn', [['Guides', '/docs'], ['Self-hosting', '/docs/self-hosting'], ['Blog', '/blog'], ['Questions', '/#faq']]],
  ['Project', [['Open source', '/open-source'], ['Source code', project.source], ['Contribute', project.contributing], ['Report a problem', project.issues], ['Security', project.security]]],
  [project.owner, [['About', '/about'], ['Get help', '/support'], ['Services', project.services], ['Contact', project.contact]]],
];

export function Footer() {
  return (
    <footer className="border-t border-zinc-800 bg-zinc-950">
      <div className={clsx(wrap, 'grid gap-10 py-12 sm:py-16 lg:grid-cols-[1.3fr_2.7fr]')}>
        <div>
          <Wordmark className="h-auto w-36" />
          <p className="mt-4 max-w-xs text-sm leading-relaxed text-zinc-400">
            Open source observability and incident response, maintained by{' '}
            <a href={project.ownerSite} className="focus-ring rounded font-semibold text-zinc-300 underline underline-offset-4 hover:text-accent-300">{project.owner}</a>.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-8 sm:grid-cols-4">
          {footer.map(([title, links]) => (
            <nav key={title} aria-label={title}>
              <h2 className="text-sm font-semibold">{title}</h2>
              <ul className="mt-3 space-y-1 text-sm text-zinc-400">
                {links.map(([name, href]) => (
                  <li key={name}>
                    {href.startsWith('/') && href !== '/demo/'
                      ? <Link to={href} onClick={revisit} className="focus-ring inline-block rounded py-1 hover:text-accent-300">{name}</Link>
                      : <a href={href} className="focus-ring inline-block rounded py-1 hover:text-accent-300">{name}</a>}
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
      </div>
      <div className={clsx(wrap, 'flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 py-6 text-xs text-zinc-400')}>
        <p>© 2026 {project.owner}. Opsvorn is available under the <a href={project.licenseText} className="focus-ring rounded underline underline-offset-4 hover:text-accent-300">{project.license}</a>.</p>
        <p>From first signal to all clear.</p>
      </div>
    </footer>
  );
}

export function Page({ children }: { children: ReactNode }) {
  return (
    <main id="content" tabIndex={-1} className="flex-1 bg-linear-to-b from-zinc-950 to-zinc-900 outline-none">
      <div className={clsx(wrap, 'py-12 sm:py-20')}>{children}</div>
    </main>
  );
}
