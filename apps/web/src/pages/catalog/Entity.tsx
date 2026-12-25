import { clsx } from 'clsx';
import {
  Activity,
  BellRing,
  BookOpen,
  CalendarClock,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitMerge,
  History,
  LayoutDashboard,
  Link2,
  MessageSquare,
  MoreHorizontal,
  Network,
  Pencil,
  ScrollText,
  Siren,
  Telescope,
  Trash2,
  UserRound,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  ENTITY_FIELD_LABELS,
  ENTITY_SOURCE_LABELS,
  LEVEL_LABELS,
  entityPath,
  entityRef,
  isEntityKind,
  type EntityConflict,
  type EntityDetail,
  type EntityField,
  type RelatedEntity,
} from '@shared/catalog';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Tabs } from '../../components/data';
import { Menu } from '../../components/overlay';
import { Avatar, Badge, Button, ButtonLink, Card, ExternalA, IconButton } from '../../components/ui';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { errorRateClass, formatDur, formatErrorRate, servicePath } from '../apm/util';
import { TierBadge } from '../insights/ownership';
import NotFound from '../NotFound';
import { useDeleteEntity, useEntity, useEntityScorecard, useResolveConflict } from './api';
import { EntityEditor } from './EntityEditor';
import { ChangesTab, DefinitionTab, DependenciesTab, HealthTab, ScorecardTab } from './EntityTabs';
import { EntityLink, KIND_ICONS, KIND_COLORS, kindLabel, Label, LevelBadge, ManagedBadge, PageEntityModal, ScoreBar, showValue, SourceChips } from './parts';

const TABS = ['overview', 'health', 'dependencies', 'scorecard', 'changes', 'definition'] as const;
type Tab = (typeof TABS)[number];
const isTab = (t: string | undefined): t is Tab => (TABS as readonly string[]).includes(t ?? '');

/** One catalog entity: what it is, who owns and gets paged for it, its health, dependencies and scorecard. */
export default function EntityPage() {
  const { kind = '', name = '', tab: tabParam } = useParams();
  const tab: Tab = isTab(tabParam) ? tabParam : 'overview';
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const canEdit = useCan('responder');
  const query = useEntity(isEntityKind(kind) ? kind : undefined, name);
  const e = query.data;
  useDocumentTitle(e ? `${e.title || e.name} · Catalog` : 'Catalog');
  const [paging, setPaging] = useState(false);
  const [adding, setAdding] = useState(false);
  const del = useDeleteEntity(() => navigate('/catalog'));

  const editing = params.get('edit') === '1' && canEdit;
  const setEditing = (on: boolean) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (on) next.set('edit', '1');
        else next.delete('edit');
        return next;
      },
      { replace: true },
    );

  if (!isEntityKind(kind) || (tabParam !== undefined && !isTab(tabParam))) return <NotFound />;
  if (query.isLoading) return <LoadingState />;
  if (query.error instanceof ApiError && query.error.status === 404)
    return (
      <>
        <PageHeader back={{ to: '/catalog', label: 'Catalog' }} title={name} />
        <Card>
          <EmptyState
            icon={<Telescope />}
            title={`${kindLabel(kind)} "${name}" is not in the catalog yet`}
            description="It has no definition and sends no telemetry of its own, although other services may call it. Add it to track its owner, on-call and scorecard."
            action={
              canEdit ? (
                <Button variant="primary" onClick={() => setAdding(true)}>
                  Add to catalog
                </Button>
              ) : undefined
            }
          />
        </Card>
        <EntityEditor open={adding} onClose={() => setAdding(false)} entity={null} defaultKind={kind} defaultName={name} />
      </>
    );
  if (query.error || !e) return <ErrorState error={query.error} onRetry={() => query.refetch()} />;

  const Icon = KIND_ICONS[e.kind];
  const label = e.title || e.name;
  const deletable = e.managedBy === 'ui' || e.managedBy === 'api';
  const go = (t: Tab) => navigate(`${entityPath(e.kind, e.name, t === 'overview' ? undefined : t)}${location.search}`);

  const remove = async () => {
    const ok = await confirmDialog({
      title: `Remove the definition of ${label}?`,
      message:
        'Owner, links, relations and other catalog fields are deleted. The on-call service, monitors and telemetry are not touched; if APM or logs still see it, it stays in the catalog as discovered.',
      confirmLabel: 'Remove definition',
      danger: true,
    });
    if (ok) del.mutate({ kind: e.kind, name: e.name });
  };

  return (
    <>
      <PageHeader
        back={{ to: '/catalog', label: 'Catalog' }}
        icon={<Icon className={KIND_COLORS[e.kind].split(' ')[0]} />}
        title={
          <span className="flex min-w-0 items-center gap-2.5">
            <span className="truncate">{label}</span>
            <LevelBadge level={e.score?.level} />
          </span>
        }
        description={e.description ? <span className="line-clamp-2">{e.description}</span> : undefined}
        meta={
          <>
            <span className="font-mono text-zinc-400">{e.ref}</span>
            <ManagedBadge entity={e} />
            {e.tier && <TierBadge tier={e.tier} />}
            {e.lifecycle && <Badge tone="neutral">{e.lifecycle}</Badge>}
            {e.owner && (
              <span className="inline-flex items-center gap-1">
                <UserRound className="size-3.5" />
                {e.owner}
              </span>
            )}
          </>
        }
        actions={
          <>
            {canEdit && e.oncallServiceId && (
              <Button variant="danger" icon={<BellRing />} onClick={() => setPaging(true)}>
                Page
              </Button>
            )}
            {canEdit && (
              <Button icon={<Pencil />} onClick={() => setEditing(true)}>
                {e.managedBy ? 'Edit' : 'Add definition'}
              </Button>
            )}
            <Menu
              trigger={({ toggle }) => (
                <IconButton label="More actions" variant="secondary" onClick={toggle}>
                  <MoreHorizontal />
                </IconButton>
              )}
              items={[
                ...(e.kind === 'service' ? [{ label: 'Open in APM', icon: <Activity />, href: servicePath(e.name) }] : []),
                { label: 'Search logs', icon: <ScrollText />, href: `/logs?q=${encodeURIComponent(`service:${/\s/.test(e.name) ? `"${e.name}"` : e.name}`)}` },
                ...(e.oncallServiceId ? [{ label: 'On-call service', icon: <Siren />, href: `/services/${e.oncallServiceId}` }] : []),
                { label: 'View definition', icon: <FileCode2 />, onClick: () => go('definition') },
                'divider' as const,
                {
                  label: 'Remove definition',
                  icon: <Trash2 />,
                  danger: true,
                  disabled: !canEdit || !deletable,
                  hint: e.git ? 'In git' : !e.managedBy ? 'Discovered' : undefined,
                  onClick: remove,
                },
              ]}
            />
          </>
        }
      />

      <Tabs<Tab>
        className="mb-5"
        value={tab}
        onChange={go}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'health', label: 'Health', icon: <Activity /> },
          { value: 'dependencies', label: 'Dependencies', icon: <Network /> },
          { value: 'scorecard', label: 'Scorecard', icon: <LevelDot level={e.score?.level ?? null} /> },
          { value: 'changes', label: 'Changes', icon: <History /> },
          { value: 'definition', label: 'Definition', icon: <FileCode2 /> },
        ]}
      />

      {tab === 'overview' && <Overview e={e} canEdit={canEdit} onEdit={() => setEditing(true)} onPage={() => setPaging(true)} goTab={go} />}
      {tab === 'health' && <HealthTab e={e} />}
      {tab === 'dependencies' && <DependenciesTab e={e} />}
      {tab === 'scorecard' && <ScorecardTab e={e} />}
      {tab === 'changes' && <ChangesTab e={e} />}
      {tab === 'definition' && <DefinitionTab e={e} />}

      {canEdit && <EntityEditor open={editing} onClose={() => setEditing(false)} entity={e} onSaved={() => setEditing(false)} />}
      {e.oncallServiceId && <PageEntityModal open={paging} onClose={() => setPaging(false)} entity={e} />}
    </>
  );
}

function LevelDot({ level }: { level: number | null }) {
  const colors = ['#52525b', '#d08a4f', '#cbd5e1', '#facc15'];
  return <span className="inline-block size-2 rounded-full" style={{ background: level === null ? 'var(--color-zinc-700)' : colors[level] }} />;
}

// ------------------------------------------------------------------ overview

function Overview({ e, canEdit, onEdit, onPage, goTab }: { e: EntityDetail; canEdit: boolean; onEdit: () => void; onPage: () => void; goTab: (t: Tab) => void }) {
  return (
    <div className="grid gap-5 lg:grid-cols-3">
      <div className="flex min-w-0 flex-col gap-5 lg:col-span-2">
        {e.conflicts.length > 0 && <ConflictsCard e={e} canEdit={canEdit} />}
        {!e.managedBy && (
          <Card className="flex items-start gap-3 border-sky-500/25 bg-sky-500/5 p-4">
            <Telescope className="mt-0.5 size-4 shrink-0 text-sky-300" />
            <div className="min-w-0 flex-1 text-[13px] text-zinc-300">
              <div className="font-medium text-zinc-100">Discovered from {e.sources.length ? e.sources.map((x) => ENTITY_SOURCE_LABELS[x]).join(', ') : 'telemetry'}</div>
              <p className="mt-0.5 text-zinc-400">Nothing defines this {kindLabel(e.kind).toLowerCase()} yet. Add a definition to record its owner, tier, runbook and dependencies, or keep it in git with a catalog-info.yaml.</p>
            </div>
            {canEdit && (
              <Button size="sm" variant="primary" icon={<Pencil />} onClick={onEdit}>
                Add definition
              </Button>
            )}
          </Card>
        )}
        <AboutCard e={e} canEdit={canEdit} onEdit={onEdit} />
        <RelatedCard e={e} goTab={goTab} />
      </div>
      <div className="flex min-w-0 flex-col gap-5">
        <OnCallCard e={e} canEdit={canEdit} onPage={onPage} onEdit={onEdit} />
        {(e.kind === 'service' || e.health) && <HealthSummaryCard e={e} goTab={goTab} />}
        <ScoreSummaryCard e={e} goTab={goTab} />
        <SourceCard e={e} />
      </div>
    </div>
  );
}

function ConflictsCard({ e, canEdit }: { e: EntityDetail; canEdit: boolean }) {
  const resolve = useResolveConflict(e.kind, e.name);
  return (
    <Card className="border-amber-500/30 bg-amber-500/[0.04]">
      <div className="flex items-start gap-3 border-b border-amber-500/15 px-4 py-3">
        <GitMerge className="mt-0.5 size-4 shrink-0 text-amber-300" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-zinc-100">
            {e.conflicts.length === 1 ? 'One field' : `${e.conflicts.length} fields`} changed both here and in git
          </div>
          <p className="mt-0.5 text-xs text-zinc-400">
            The value edited in Opsvorn is kept until you choose. Using the git value also clears the local edit, so later git changes apply again.
          </p>
        </div>
      </div>
      <div className="divide-y divide-zinc-800/80">
        {e.conflicts.map((c: EntityConflict) => (
          <div key={c.field} className="grid items-start gap-3 px-4 py-3 text-xs sm:grid-cols-[120px_1fr_1fr_auto]">
            <div className="font-medium text-zinc-200">{ENTITY_FIELD_LABELS[c.field as EntityField] ?? c.field}</div>
            <div className="min-w-0">
              <Label>In Opsvorn</Label>
              <div className="mt-0.5 font-mono break-words text-zinc-200">{showValue(c.local)}</div>
            </div>
            <div className="min-w-0">
              <Label>In git · {relativeTime(c.at)}</Label>
              <div className="mt-0.5 font-mono break-words text-violet-200">{showValue(c.remote)}</div>
            </div>
            {canEdit && (
              <div className="flex gap-1.5">
                <Button size="xs" variant="ghost" disabled={resolve.isPending} onClick={() => resolve.mutate({ field: c.field as EntityField, use: 'local' })}>
                  Keep Opsvorn
                </Button>
                <Button size="xs" disabled={resolve.isPending} onClick={() => resolve.mutate({ field: c.field as EntityField, use: 'git' })}>
                  Use git
                </Button>
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

function urlText(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return url;
  }
}

function AboutCard({ e, canEdit, onEdit }: { e: EntityDetail; canEdit: boolean; onEdit: () => void }) {
  const ownerTeam = e.related.find((r) => r.relation === 'ownedBy' && r.direction === 'out');
  const missing = (what: string) =>
    canEdit ? (
      <button type="button" onClick={onEdit} className="cursor-pointer text-zinc-600 hover:text-accent-300">
        Add {what}
      </button>
    ) : (
      <span className="text-zinc-600">—</span>
    );
  const isTeam = e.kind === 'team';
  const isSystem = e.kind === 'system';
  const parent = isTeam && typeof e.spec.parent === 'string' ? e.spec.parent : null;
  const members = isTeam && Array.isArray(e.spec.members) ? e.spec.members.filter((m): m is string => typeof m === 'string') : [];
  const definitionUrl = e.kind === 'api' && typeof e.spec.definitionUrl === 'string' ? e.spec.definitionUrl : null;
  // The chat channel has its own row; Datadog and Backstage files usually repeat it as a contact.
  const contacts = e.contacts.filter((c) => c.contact !== e.chatChannel);
  return (
    <SectionCard
      title="About"
      actions={
        canEdit && e.managedBy ? (
          <Button size="xs" variant="ghost" icon={<Pencil />} onClick={onEdit}>
            Edit
          </Button>
        ) : undefined
      }
    >
      {e.description ? <p className="mb-4 text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-300">{e.description}</p> : null}
      <DescriptionList
        items={[
          isTeam
            ? ['Parent team', parent ? <EntityLink entityRef={entityRef('team', parent)} /> : <span className="text-zinc-600">—</span>]
            : ['Owner', ownerTeam ? <EntityLink entityRef={ownerTeam.ref} title={ownerTeam.title ?? ownerTeam.name} /> : e.owner ? <span>{e.owner}</span> : missing('an owner')],
          members.length > 0 && [
            'Members',
            <span className="flex flex-wrap gap-1">
              {members.map((m) => (
                <span key={m} className="rounded bg-zinc-800 px-1.5 py-px text-[11px] text-zinc-300">
                  {m}
                </span>
              ))}
            </span>,
          ],
          !isTeam && ['Tier', e.tier ? <TierBadge tier={e.tier} /> : missing('a tier')],
          (!isTeam || e.lifecycle) && ['Lifecycle', e.lifecycle ?? <span className="text-zinc-600">—</span>],
          !isTeam && !isSystem && ['System', e.system ? <EntityLink entityRef={entityRef('system', e.system)} /> : <span className="text-zinc-600">—</span>],
          e.type && ['Type', e.type],
          e.languages.length > 0 && ['Languages', e.languages.join(', ')],
          !isTeam && ['Runbook', e.runbookUrl ? <ExternalA href={e.runbookUrl}>{urlText(e.runbookUrl)}</ExternalA> : missing('a runbook')],
          (!isTeam || e.repoUrl) && ['Repository', e.repoUrl ? <ExternalA href={e.repoUrl}>{urlText(e.repoUrl)}</ExternalA> : <span className="text-zinc-600">—</span>],
          (!isTeam || e.docsUrl) && ['Docs', e.docsUrl ? <ExternalA href={e.docsUrl}>{urlText(e.docsUrl)}</ExternalA> : <span className="text-zinc-600">—</span>],
          definitionUrl && ['Definition', <ExternalA href={definitionUrl}>{urlText(definitionUrl)}</ExternalA>],
          e.chatChannel && [
            'Chat',
            <span className="inline-flex items-center gap-1">
              <MessageSquare className="size-3.5 text-zinc-500" />
              {e.chatChannel}
            </span>,
          ],
          contacts.length > 0 && [
            'Contacts',
            <span className="flex flex-col gap-0.5">
              {contacts.map((c, i) => (
                <span key={i}>
                  <span className="text-zinc-500">{c.type}</span> {c.name ? `${c.name} · ` : ''}
                  {c.type === 'email' ? <a className="text-accent-300 hover:underline" href={`mailto:${c.contact}`}>{c.contact}</a> : c.contact}
                </span>
              ))}
            </span>,
          ],
          e.tags.length > 0 && [
            'Tags',
            <span className="flex flex-wrap gap-1">
              {e.tags.map((t) => (
                <Link key={t} to={`/catalog?q=${encodeURIComponent(`tag:${t}`)}`} className="rounded bg-zinc-800 px-1.5 py-px font-mono text-[11px] text-zinc-300 hover:bg-zinc-700">
                  {t}
                </Link>
              ))}
            </span>,
          ],
        ]}
      />
      {e.links.length > 0 && (
        <div className="mt-4 border-t border-zinc-800/80 pt-3">
          <Label className="mb-2">Links</Label>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {e.links.map((l, i) => (
              <a
                key={i}
                href={l.url}
                target="_blank"
                rel="noreferrer noopener"
                className="group flex min-w-0 items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950/40 px-2.5 py-1.5 text-xs transition-colors hover:border-zinc-700"
              >
                <LinkIcon type={l.type} />
                <span className="min-w-0 flex-1 truncate text-zinc-200 group-hover:text-accent-200">{l.name}</span>
                <span className="shrink-0 text-[10px] text-zinc-600">{l.type}</span>
                <ExternalLink className="size-3 shrink-0 text-zinc-600" />
              </a>
            ))}
          </div>
        </div>
      )}
    </SectionCard>
  );
}

function LinkIcon({ type }: { type: string }) {
  const cls = 'size-3.5 shrink-0 text-zinc-500';
  if (type === 'runbook') return <BookOpen className={cls} />;
  if (type === 'repo' || type === 'repository') return <GitBranch className={cls} />;
  if (type === 'dashboard') return <LayoutDashboard className={cls} />;
  if (type === 'doc' || type === 'docs') return <FileCode2 className={cls} />;
  return <Link2 className={cls} />;
}

const RELATION_GROUPS: { relation: RelatedEntity['relation']; direction: RelatedEntity['direction']; label: string }[] = [
  { relation: 'partOf', direction: 'out', label: 'Part of' },
  { relation: 'ownedBy', direction: 'out', label: 'Owned by' },
  { relation: 'dependsOn', direction: 'out', label: 'Depends on' },
  { relation: 'dependsOn', direction: 'in', label: 'Used by' },
  { relation: 'providesApi', direction: 'out', label: 'Provides' },
  { relation: 'providesApi', direction: 'in', label: 'Provided by' },
  { relation: 'consumesApi', direction: 'out', label: 'Consumes' },
  { relation: 'consumesApi', direction: 'in', label: 'Consumed by' },
  { relation: 'partOf', direction: 'in', label: 'Contains' },
  { relation: 'ownedBy', direction: 'in', label: 'Owns' },
];

function RelatedCard({ e, goTab }: { e: EntityDetail; goTab: (t: Tab) => void }) {
  const groups = RELATION_GROUPS.map((g) => ({ ...g, items: e.related.filter((r) => r.relation === g.relation && r.direction === g.direction) })).filter((g) => g.items.length);
  return (
    <SectionCard
      title="Related"
      description="Declared relations, systems and ownership. Calls seen in traces are on the Dependencies tab."
      actions={
        <Button size="xs" variant="ghost" icon={<Network />} onClick={() => goTab('dependencies')}>
          Dependency map
        </Button>
      }
    >
      {groups.length === 0 ? (
        <p className="text-[13px] text-zinc-500">No declared relations yet.</p>
      ) : (
        <div className="flex flex-col gap-3.5">
          {groups.map((g) => (
            <div key={`${g.relation}-${g.direction}`} className="grid gap-2 sm:grid-cols-[110px_1fr]">
              <div className="pt-1 text-xs text-zinc-500">
                {g.label} <span className="text-zinc-600">{g.items.length}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {g.items.slice(0, 60).map((r) => (
                  <span
                    key={r.ref}
                    className={clsx(
                      'inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs',
                      r.inCatalog ? 'border-zinc-800 bg-zinc-900/70' : 'border-dashed border-zinc-800 bg-transparent',
                    )}
                    title={r.inCatalog ? r.ref : `${r.ref} is not in the catalog`}
                  >
                    <EntityLink entityRef={r.ref} title={r.title ?? r.name} className={r.inCatalog ? undefined : 'text-zinc-500'} />
                    {r.level !== null && <LevelBadge level={r.level} compact />}
                  </span>
                ))}
                {g.items.length > 60 && <span className="self-center text-xs text-zinc-500">and {g.items.length - 60} more</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

function OnCallCard({ e, canEdit, onPage, onEdit }: { e: EntityDetail; canEdit: boolean; onPage: () => void; onEdit: () => void }) {
  const now = e.oncallNow;
  return (
    <SectionCard
      title="On call"
      icon={<Siren />}
      actions={
        e.oncallServiceId && canEdit ? (
          <Button size="xs" variant="danger" icon={<BellRing />} onClick={onPage}>
            Page
          </Button>
        ) : undefined
      }
    >
      {!e.oncallServiceId ? (
        <div className="text-[13px]">
          <p className="text-zinc-400">{e.kind === 'team' || e.kind === 'system' ? 'No on-call service linked.' : 'Nobody gets paged for this yet.'}</p>
          {canEdit && (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="xs" onClick={onEdit}>
                Link an on-call service
              </Button>
              {e.kind === 'service' && !e.managedBy && (
                <ButtonLink size="xs" variant="ghost" to={`/catalog/new?name=${encodeURIComponent(e.name)}`}>
                  Set up with on-call
                </ButtonLink>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-[13px]">
          <div className="flex items-center justify-between gap-2">
            <Link to={`/services/${e.oncallServiceId}`} className="truncate font-medium text-zinc-100 hover:text-accent-300">
              {e.oncallServiceName ?? 'On-call service'}
            </Link>
            {e.oncallInferred && (
              <Badge tone="slate" title="Matched by name; set it explicitly in the definition to keep it">
                Matched by name
              </Badge>
            )}
          </div>
          {now?.policyName && (
            <div className="text-xs text-zinc-500">
              Escalation policy <span className="text-zinc-300">{now.policyName}</span>
            </div>
          )}
          {now && now.users.length > 0 ? (
            <div>
              <Label className="mb-1.5">On call now</Label>
              <div className="flex flex-col gap-1.5">
                {now.users.slice(0, 6).map((u) => (
                  <span key={u.id} className="flex items-center gap-2 text-zinc-200">
                    <Avatar name={u.name} size="xs" />
                    {u.name}
                  </span>
                ))}
              </div>
            </div>
          ) : (
            <p className="text-xs text-amber-300">Nobody is on call right now; pages escalate through the policy.</p>
          )}
          {now && now.schedules.length > 0 && (
            <div className="flex flex-col gap-1 border-t border-zinc-800/80 pt-2.5 text-xs">
              {now.schedules.map((s) => (
                <Link key={s.id} to={`/schedules/${s.id}`} className="flex items-center gap-1.5 text-zinc-400 hover:text-zinc-200">
                  <CalendarClock className="size-3.5" />
                  <span className="truncate">{s.name}</span>
                  <span className="ml-auto truncate text-zinc-500">{s.users.join(', ') || 'nobody'}</span>
                </Link>
              ))}
            </div>
          )}
          {now && now.openAlerts > 0 && (
            <Link to={`/services/${e.oncallServiceId}`} className="inline-flex items-center gap-1.5 text-xs text-rose-300 hover:text-rose-200">
              <Siren className="size-3.5" />
              {now.openAlerts === 1 ? '1 open alert' : `${now.openAlerts} open alerts`}
            </Link>
          )}
        </div>
      )}
    </SectionCard>
  );
}

function Metric({ label, value, className }: { label: string; value: ReactNode; className?: string }) {
  return (
    <div className="min-w-0">
      <Label>{label}</Label>
      <div className={clsx('tabular mt-0.5 text-[15px] font-semibold text-zinc-100', className)}>{value}</div>
    </div>
  );
}

function HealthSummaryCard({ e, goTab }: { e: EntityDetail; goTab: (t: Tab) => void }) {
  const h = e.health;
  return (
    <SectionCard
      title="Last 24 hours"
      icon={<Activity />}
      actions={
        <Button size="xs" variant="ghost" onClick={() => goTab('health')}>
          Details
        </Button>
      }
    >
      {!h ? (
        <p className="text-[13px] text-zinc-500">No traces from this {kindLabel(e.kind).toLowerCase()} in the last day.</p>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-3">
            <Metric label="Requests" value={formatNumber(h.requests)} />
            <Metric label="Errors" value={formatErrorRate(h.errorRate)} className={errorRateClass(h.errorRate)} />
            <Metric label="p95" value={formatDur(h.p95)} />
          </div>
          {h.lastSeen && <p className="mt-3 text-xs text-zinc-500">Last trace {relativeTime(h.lastSeen)}</p>}
        </>
      )}
    </SectionCard>
  );
}

function ScoreSummaryCard({ e, goTab }: { e: EntityDetail; goTab: (t: Tab) => void }) {
  const s = e.score;
  const sc = useEntityScorecard(e.kind, e.name);
  const next = s && s.level < 3 ? ((s.level + 1) as 1 | 2 | 3) : null;
  // Rules standing between the entity and the next level: failing ones at or below it.
  const blocking = next ? (sc.data?.rules ?? []).filter((r) => r.outcome !== 'pass' && r.level <= next) : [];
  return (
    <SectionCard
      title="Scorecard"
      actions={
        <Button size="xs" variant="ghost" onClick={() => goTab('scorecard')}>
          Rules
        </Button>
      }
    >
      {!s ? (
        <p className="text-[13px] text-zinc-500">
          {sc.data?.facts && sc.data.rules.length === 0
            ? `No enabled rule targets ${kindLabel(e.kind, 2).toLowerCase()}, so there is no level to earn.`
            : 'Not scored yet. Scorecards are evaluated every 5 minutes.'}
        </p>
      ) : (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <LevelBadge level={s.level} />
            <span className="text-xs text-zinc-500">
              {s.passed} of {pluralize(s.total, 'rule')} pass
            </span>
          </div>
          <ScoreBar score={s} width="w-full" className="w-full" />
          {next && (
            <p className="text-xs text-zinc-500">
              {blocking.length ? (
                <>
                  {blocking.length === 1 ? '1 rule' : `${blocking.length} rules`} from {LEVEL_LABELS[next]}:{' '}
                  {blocking.slice(0, 3).map((r, i) => (
                    <span key={r.ruleId}>
                      {i > 0 && ', '}
                      <button type="button" className="cursor-pointer text-zinc-300 hover:text-accent-300" onClick={() => goTab('scorecard')}>
                        {r.name}
                      </button>
                    </span>
                  ))}
                  {blocking.length > 3 && ` and ${blocking.length - 3} more`}.
                </>
              ) : (
                <>
                  Pass every {LEVEL_LABELS[next].toLowerCase()} rule (and those below) to reach {LEVEL_LABELS[next]}.
                </>
              )}
            </p>
          )}
        </div>
      )}
    </SectionCard>
  );
}

function SourceCard({ e }: { e: EntityDetail }) {
  const rows: [ReactNode, ReactNode][] = [
    ['Found in', <SourceChips sources={e.sources} />],
    ['Managed', <ManagedBadge entity={e} />],
  ];
  if (e.git)
    rows.push(
      ['Repository', <ExternalA href={e.git.url}>{`${e.git.repo}/${e.git.path}`}</ExternalA>],
      ['Branch', <span className="font-mono text-xs">{e.git.branch}</span>],
      ['Git source', <Link to="/catalog/git" className="text-zinc-200 hover:text-accent-300">{e.git.sourceName}</Link>],
    );
  if (e.updatedAt) rows.push(['Updated', <span title={formatDateTime(e.updatedAt)}>{relativeTime(e.updatedAt)}</span>]);
  return (
    <SectionCard title="Source">
      <DescriptionList items={rows} className="grid-cols-[minmax(90px,auto)_1fr]" />
    </SectionCard>
  );
}
