// The frame of the pages people see before they are signed in.
import { project } from '@shared/project';
import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Wordmark } from '../../components/Logo';
import { ThemeSwitcher } from '../../components/ThemeSwitcher';
import { useSession } from '../../lib/auth';

export function AuthLayout({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  const url = useSession().data?.url;
  // Browsers drop the secure session cookie on such a page, so nobody could sign in.
  const insecure = url?.startsWith('https://') && location.protocol === 'http:' && !window.isSecureContext;
  return (
    <main className="relative isolate flex min-h-full flex-col items-center overflow-hidden px-4 py-5 sm:px-8 sm:py-7">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
        <div className="absolute -top-72 left-1/2 h-[620px] w-[920px] -translate-x-1/2 rounded-full bg-orange-500/10 blur-[120px]" />
        <div className="absolute -bottom-80 left-1/3 size-[620px] rounded-full bg-rose-500/5 blur-[120px]" />
        <div
          className="absolute inset-0 opacity-[0.09]"
          style={{
            backgroundImage: 'radial-gradient(var(--color-zinc-400) 1px, transparent 1px)',
            backgroundSize: '22px 22px',
            maskImage: 'radial-gradient(ellipse at top, black 20%, transparent 78%)',
          }}
        />
      </div>
      <div className="mb-6 self-center sm:self-end"><ThemeSwitcher /></div>
      <div className="my-auto w-full max-w-[420px] animate-pop-in py-3 sm:pb-12">
        <Link to="/" aria-label="Opsvorn home" className="focus-ring mx-auto mb-8 block w-fit rounded-lg">
          <Wordmark className="h-auto w-48" />
        </Link>
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-(--panel-shadow) sm:p-8">
          <h1 className="text-[22px] font-semibold tracking-tight text-zinc-50">{title}</h1>
          {subtitle && <p className="mt-1.5 text-sm leading-relaxed text-zinc-400">{subtitle}</p>}
          {insecure && (
            <div className="mt-5">
              <ErrorBox title="Signing in doesn’t work on this address">
                Opsvorn is set up for <a href={url} className="font-medium underline underline-offset-2">{url}</a>, and this page isn’t using HTTPS. Open that address instead, or
                set OPSVORN_BASE_URL to the address you use and restart.
              </ErrorBox>
            </div>
          )}
          <div className="mt-6 [&_input]:h-10 [&_label]:text-[13px]">{children}</div>
        </div>
        {footer && <div className="mt-6 text-center text-xs text-zinc-600">{footer}</div>}
      </div>
      <nav aria-label="About Opsvorn" className="flex flex-wrap justify-center gap-x-5 gap-y-2 text-xs text-zinc-500">
        {[
          ['Guides', '/docs'],
          ['Source code', project.source],
          [`Help from ${project.owner}`, project.contact],
        ].map(([label, href]) => (
          <a key={href} href={href} target="_blank" rel="noopener" className="focus-ring rounded hover:text-zinc-200">
            {label}
          </a>
        ))}
      </nav>
    </main>
  );
}

export function ErrorBox({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div role="alert" className="flex gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
      <TriangleAlert className="mt-px size-3.5 shrink-0 text-rose-400" />
      <div className="min-w-0">
        {title && <div className="font-medium text-rose-100">{title}</div>}
        <div className="break-words">{children}</div>
      </div>
    </div>
  );
}

export const linkButton = 'cursor-pointer text-xs text-zinc-500 transition-colors hover:text-zinc-200';
