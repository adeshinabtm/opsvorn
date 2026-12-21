import { ExternalLink, Globe, Lock, Megaphone, Pencil, Plus, Users } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useCan } from '../../lib/auth';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime } from '../../components/data';
import { Badge, ButtonLink, Card, IconButton } from '../../components/ui';
import { useAdminStatusPages, type AdminPageListItem } from './api';
import { DOMAIN_STATUS } from './editor/AccessTab';

const ACCESS_LABEL = { public: null, password: 'Password', sso: 'Team only', ip: 'IP allowlist' } as const;
const DOMAIN_DOT = {
  none: 'hidden',
  pending: 'size-1.5 shrink-0 rounded-full bg-amber-400',
  verified: 'size-1.5 shrink-0 rounded-full bg-emerald-400',
  failed: 'size-1.5 shrink-0 rounded-full bg-rose-400',
} as const;

function PageIcon({ p }: { p: AdminPageListItem }) {
  const [broken, setBroken] = useState(false);
  const logo = p.theme.logoUrl && !broken ? p.theme.logoUrl : null;
  const brand = p.theme.brandColor || null;
  return (
    <div
      className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-accent-500/10 text-accent-300 ring-1 ring-accent-500/20"
      style={brand && !logo ? { background: `${brand}22`, color: brand, boxShadow: `inset 0 0 0 1px ${brand}44` } : undefined}
    >
      {logo ? <img src={logo} alt="" className="size-full bg-zinc-950 object-contain p-1" onError={() => setBroken(true)} /> : <Globe className="size-4.5" />}
    </div>
  );
}

export default function StatusPageList() {
  useDocumentTitle('Status pages');
  const isAdmin = useCan('admin');
  const navigate = useNavigate();
  const pages = useAdminStatusPages();

  const create = isAdmin && (
    <ButtonLink to="/status-pages/new" variant="primary" icon={<Plus />}>
      New status page
    </ButtonLink>
  );

  return (
    <>
      <PageHeader title="Status pages" description="Public and internal pages that tell people what is working, powered by your monitors and incidents, with subscribers, custom domains and embeds." actions={create} />
      {pages.isLoading ? (
        <LoadingState />
      ) : pages.error ? (
        <ErrorState error={pages.error} onRetry={() => void pages.refetch()} />
      ) : !pages.data?.length ? (
        <Card>
          <EmptyState
            icon={<Globe />}
            title="No status pages yet"
            description="Publish a status page with components backed by your monitors. It updates automatically and shows incidents you post."
            action={create}
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3">
          {pages.data.map((p) => {
            const monitorCount = new Set(p.components.flatMap((c) => c.monitorIds)).size;
            const internal = p.components.filter((c) => c.audience === 'internal').length;
            const access = ACCESS_LABEL[p.access];
            const domain = p.customDomain ? DOMAIN_STATUS[p.domainStatus] : null;
            return (
              <Card key={p.id} className="group flex cursor-pointer flex-col p-4 transition-colors hover:border-zinc-700" onClick={() => navigate(`/status-pages/${p.id}`)}>
                <div className="flex items-start gap-3">
                  <PageIcon p={p} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-zinc-100">{p.title}</span>
                      {p.published ? <Badge tone="emerald">Published</Badge> : <Badge tone="slate">Draft</Badge>}
                      {access && (
                        <Badge tone="neutral" icon={<Lock />}>
                          {access}
                        </Badge>
                      )}
                    </div>
                    <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <a
                        href={`/status/${p.slug}`}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex max-w-full items-center gap-1 truncate font-mono text-[11px] text-zinc-500 hover:text-accent-300"
                      >
                        /status/{p.slug}
                        <ExternalLink className="size-3 shrink-0" />
                      </a>
                      {domain && (
                        <span title={`Custom domain: ${domain.label}`} className="inline-flex min-w-0 items-center gap-1 font-mono text-[11px] text-zinc-500">
                          <span className={DOMAIN_DOT[p.domainStatus]} />
                          <span className="truncate">{p.customDomain}</span>
                          {p.domainStatus !== 'verified' && <span className="font-sans text-zinc-600">· {domain.label}</span>}
                        </span>
                      )}
                    </div>
                  </div>
                  {isAdmin && (
                    <IconButton
                      label="Edit status page"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/status-pages/${p.id}`);
                      }}
                    >
                      <Pencil />
                    </IconButton>
                  )}
                </div>
                {p.description && <p className="mt-3 line-clamp-2 text-xs text-zinc-400">{p.description}</p>}
                <div className="mt-4 flex flex-wrap items-center gap-1.5">
                  {p.components.slice(0, 6).map((c) => (
                    <span
                      key={c.id}
                      className="rounded-md border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-400"
                      title={c.audience === 'internal' ? 'Internal: only your team and allowed networks see it' : undefined}
                    >
                      {c.audience === 'internal' && <Lock className="mr-1 inline size-2.5 -translate-y-px text-zinc-500" />}
                      {c.name}
                    </span>
                  ))}
                  {p.components.length > 6 && <span className="text-[11px] text-zinc-500">+{p.components.length - 6} more</span>}
                  {!p.components.length && <span className="text-[11px] text-amber-300/80">No components yet</span>}
                </div>
                <div className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-zinc-800/70 pt-3 text-[11px] whitespace-nowrap text-zinc-500" style={{ marginTop: 16 }}>
                  <span title={internal ? `${internal} internal` : undefined}>{pluralize(p.components.length, 'component')}</span>
                  <span>·</span>
                  <span>{pluralize(monitorCount, 'monitor')}</span>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1" title="Active subscribers">
                    <Users className="size-3" />
                    {formatNumber(p.subscribers)}
                  </span>
                  {p.openIncidents > 0 && (
                    <Link to={`/incidents?statusPageId=${p.id}`} onClick={(e) => e.stopPropagation()} className="ml-1">
                      <Badge tone="rose" icon={<Megaphone />}>
                        {pluralize(p.openIncidents, 'open incident')}
                      </Badge>
                    </Link>
                  )}
                  <span className="ml-auto">
                    updated <RelativeTime value={p.updatedAt} />
                  </span>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
