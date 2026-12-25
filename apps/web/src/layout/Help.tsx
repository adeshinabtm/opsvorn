// Help in the sidebar: guides, where the project lives and who to ask.
import { project } from '@shared/project';
import { BookOpen, Braces, Bug, Compass, Info, LifeBuoy, Megaphone } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Logo } from '../components/Logo';
import { CopyButton } from '../components/data';
import { Modal, Popover } from '../components/overlay';
import { useSession } from '../lib/auth';

const row = 'focus-ring flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-zinc-500';

const GROUPS: Array<{ title: string; links: Array<{ label: string; href: string; icon: ReactNode }> }> = [
  {
    title: 'Learn',
    links: [
      { label: 'Guides', href: '/docs', icon: <Compass /> },
      { label: 'Reference', href: `${project.source}/tree/main/docs`, icon: <BookOpen /> },
      { label: 'REST API', href: '/config-as-code?tab=reference&ref=api', icon: <Braces /> },
      { label: 'Release notes', href: project.releases, icon: <Megaphone /> },
    ],
  },
  {
    title: 'Get help',
    links: [
      { label: 'Report a problem', href: project.issues, icon: <Bug /> },
      { label: `Talk to ${project.owner}`, href: project.contact, icon: <LifeBuoy /> },
    ],
  },
];

export function HelpMenu({ trigger }: { trigger: (props: { open: boolean; toggle: () => void }) => ReactNode }) {
  const [about, setAbout] = useState(false);
  return (
    <>
      <Popover side="right" width="w-56" className="p-1.5" trigger={trigger}>
        {(close) => (
          <>
            {GROUPS.map(({ title, links }) => (
              <div key={title} className="mb-1.5">
                <div className="px-2 pt-1 pb-1 text-[11px] font-semibold tracking-[0.08em] text-zinc-500 uppercase">{title}</div>
                {links.map(({ label, href, icon }) =>
                  href.startsWith('/config') ? (
                    <Link key={label} to={href} onClick={close} className={row}>
                      {icon}
                      {label}
                    </Link>
                  ) : (
                    <a key={label} href={href} target="_blank" rel="noopener" onClick={close} className={row}>
                      {icon}
                      {label}
                    </a>
                  ),
                )}
              </div>
            ))}
            <div className="border-t border-zinc-800 pt-1.5">
              <button
                type="button"
                className={row}
                onClick={() => {
                  close();
                  setAbout(true);
                }}
              >
                <Info />
                About Opsvorn
              </button>
            </div>
          </>
        )}
      </Popover>
      <AboutDialog open={about} onClose={() => setAbout(false)} />
    </>
  );
}

function AboutDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const version = useSession().data?.version;
  const link = 'focus-ring rounded font-medium text-accent-300 underline-offset-2 hover:underline';
  const facts: Array<[string, ReactNode]> = [
    [
      'Version',
      <span key="v" className="inline-flex items-center gap-1.5">
        <span className="font-mono text-xs">{version ?? 'unknown'}</span>
        <CopyButton text={`Opsvorn ${version ?? 'unknown'}\n${navigator.userAgent}`} label="Copy details" size="xs" />
      </span>,
    ],
    ['License', <a key="l" href={project.licenseText} target="_blank" rel="noopener" className={link}>{project.license}</a>],
    ['Source code', <a key="s" href={project.source} target="_blank" rel="noopener" className={link}>{project.source.replace('https://', '')}</a>],
    ['Other software', <a key="n" href="/third-party-notices.txt" target="_blank" className={link}>Notices</a>],
  ];
  return (
    <Modal open={open} onClose={onClose} title="About Opsvorn" size="sm">
      <div className="flex items-center gap-3">
        <Logo className="size-10 shrink-0" />
        <p className="text-sm leading-relaxed text-zinc-300">Open source observability and incident response.</p>
      </div>
      <dl className="mt-5 divide-y divide-zinc-800 border-y border-zinc-800 text-[13px]">
        {facts.map(([name, value]) => (
          <div key={name} className="flex min-h-10 items-center justify-between gap-4 py-1.5">
            <dt className="text-zinc-500">{name}</dt>
            <dd className="min-w-0 truncate text-zinc-200">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-5 text-[13px] leading-relaxed text-zinc-400">
        Built and maintained by{' '}
        <a href={project.ownerSite} target="_blank" rel="noopener" className={link}>
          {project.owner}
        </a>
        . Its engineers can help you install it, move from another tool, or improve how your team runs its services.{' '}
        <a href={project.book} target="_blank" rel="noopener" className={link}>
          Book a free call
        </a>
      </p>
    </Modal>
  );
}
