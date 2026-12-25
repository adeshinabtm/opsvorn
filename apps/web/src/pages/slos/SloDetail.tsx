import { clsx } from 'clsx';
import {
  AlertTriangle,
  BellRing,
  Boxes,
  CalendarRange,
  Download,
  EllipsisVertical,
  History,
  Layers,
  LineChart,
  ListChecks,
  Pencil,
  Power,
  RefreshCw,
  ShieldAlert,
  Snowflake,
  Target,
  Trash2,
  Users,
  Wrench,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { BURN_WINDOWS, effectivePolicies, formatSli, SLO_STATE_LABEL } from '@shared/slo';
import { ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, relativeTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Menu, type MenuItem } from '../../components/overlay';
import { StatusDot } from '../../components/status';
import { Badge, Button, ButtonLink, Card, IconButton, Spinner } from '../../components/ui';
import { ManagedByCode } from '../../components/ManagedByCode';
import { Alerting } from './Alerting';
import { download, sloApi, useSloDetail } from './api';
import { Corrections } from './Corrections';
import { Definition } from './Definition';
import { FreezeModal } from './FreezeModal';
import { HistoryCharts } from './HistoryCharts';
import {
  BudgetBar,
  budgetShareText,
  burnColor,
  BurnTile,
  exhaustionText,
  formatBurn,
  formatUnits,
  FrozenBadge,
  periodDays,
  SliTypeBadge,
  SloHealthBadge,
  sliUnit,
  STATE_TONE,
  targetMeaning,
  windowText,
} from './parts';
import { Timeline } from './Timeline';
import type { SloDetailData } from './types';

type Tab = 'overview' | 'groups' | 'alerting' | 'corrections' | 'timeline' | 'definition';
const TAB_IDS: Tab[] = ['overview', 'groups', 'alerting', 'corrections', 'timeline', 'definition'];

const LEGACY_BURN: Record<string, 'burnRate5m' | 'burnRate1h' | 'burnRate6h'> = { '5m': 'burnRate5m', '1h': 'burnRate1h', '6h': 'burnRate6h' };

function Notice({ tone, icon, children, action }: { tone: 'amber' | 'rose' | 'sky' | 'zinc'; icon: ReactNode; children: ReactNode; action?: ReactNode }) {
  const tones = {
    amber: 'border-amber-500/25 bg-amber-500/[0.06] text-amber-100',
    rose: 'border-rose-500/25 bg-rose-500/[0.06] text-rose-100',
    sky: 'border-sky-500/25 bg-sky-500/[0.06] text-sky-100',
    zinc: 'border-zinc-800 bg-zinc-900/40 text-zinc-300',
  };
  return (
    <div className={clsx('flex items-center gap-2.5 rounded-lg border px-3 py-2 text-xs', tones[tone])}>
      <span className="shrink-0 opacity-80 [&_svg]:size-3.5">{icon}</span>
      <div className="min-w-0 flex-1 leading-relaxed">{children}</div>
      {action}
    </div>
  );
}

function targetText(slo: SloDetailData): string {
  const warn = slo.warningTarget !== null ? ` · warn under ${slo.warningTarget}%` : '';
  return `${targetMeaning(slo.sliType, slo.target, periodDays(slo))}${warn}`;
}

function GroupsTab({ slo, onPick }: { slo: SloDetailData; onPick: (grp: string) => void }) {
  const groups = [...(slo.status.groups ?? [])].sort((a, b) => (a.budgetRemaining ?? Infinity) - (b.budgetRemaining ?? Infinity));
  const unit = sliUnit(slo.sliType);
  const firing = new Set(slo.policyStates.filter((s) => s.state === 'firing' && s.grp).map((s) => s.grp));
  if (!groups.length)
    return (
      <Card>
        <EmptyState
          icon={<Layers />}
          title="No groups yet"
          description={`Groups appear once ${unit} carry ${slo.groupBy.join(', ')}.`}
        />
      </Card>
    );
  return (
    <Card className="overflow-hidden">
      <Table>
        <THead>
          <TH>{slo.groupBy.join(' · ')}</TH>
          <TH className="text-right">SLI</TH>
          <TH className="text-right">Good / all {unit}</TH>
          <TH className="w-48">Error budget</TH>
          <TH className="text-right">Burn · 1h</TH>
          <TH>State</TH>
        </THead>
        <tbody>
          {groups.map((g) => {
            const b1h = g.burn?.['1h'] ?? null;
            return (
              <TR key={g.grp} onClick={() => onPick(g.grp)}>
                <TD>
                  <span className="font-medium text-zinc-100">{g.label}</span>
                  {firing.has(g.grp) && (
                    <Badge tone="rose" className="ml-2">
                      Alerting
                    </Badge>
                  )}
                </TD>
                <TD className={clsx('tabular text-right', g.sli !== null && g.sli < slo.target ? 'text-rose-300' : 'text-zinc-200')}>{formatSli(g.sli, 3)}</TD>
                <TD className="tabular text-right text-xs text-zinc-400">
                  {formatUnits(g.good)} / {formatUnits(g.total)}
                </TD>
                <TD>
                  <BudgetBar remaining={g.budgetRemaining} />
                </TD>
                <TD className={clsx('tabular text-right', burnColor(b1h, slo.pageBurnRate))}>{formatBurn(b1h)}</TD>
                <TD>
                  <Badge tone={STATE_TONE[g.state] ?? 'neutral'}>{SLO_STATE_LABEL[g.state] ?? g.state}</Badge>
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
      {groups.length >= slo.groupLimit && (
        <p className="border-t border-zinc-800/70 px-4 py-2 text-[11px] text-zinc-500">
          Showing the first {pluralize(slo.groupLimit, 'group')}; raise the group limit in the editor to track more.
        </p>
      )}
    </Card>
  );
}

function SloView({ slo }: { slo: SloDetailData }) {
  const navigate = useNavigate();
  const canEdit = useCan('responder');
  const [params, setParams] = useSearchParams();
  const [freezeOpen, setFreezeOpen] = useState(false);
  const st = slo.status;
  const unit = sliUnit(slo.sliType);
  const days = periodDays(slo);
  const grouped = slo.groupBy.length > 0;

  const tabParam = params.get('tab') as Tab | null;
  const tab: Tab = tabParam && TAB_IDS.includes(tabParam) && (tabParam !== 'groups' || grouped) ? tabParam : 'overview';
  const group = params.get('group') ?? '';
  const setParam = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v) next.set(k, v);
          else next.delete(k);
        }
        return next;
      },
      { replace: true },
    );

  const policies = effectivePolicies(slo);
  const pages = slo.burnAlert && !!slo.serviceId && policies.some((p) => p.enabled && p.action === 'page');
  const firing = slo.policyStates.filter((s) => s.state === 'firing').length;
  const burn = (k: string) => st.burn?.[k] ?? (LEGACY_BURN[k] ? st[LEGACY_BURN[k]] : null) ?? null;
  const b1h = burn('1h');
  const exhaustion = exhaustionText(st.exhaustionAt);

  const keys = [['slo', slo.id], 'slos', 'overview'];
  const remove = useAction(() => sloApi.remove(slo.id), { invalidate: ['slos', 'overview'], success: 'SLO deleted', onSuccess: () => navigate('/slos') });
  const refresh = useAction((rebuild: boolean) => sloApi.refresh(slo.id, rebuild), {
    invalidate: keys,
    success: (_d, rebuild) => (rebuild ? 'Recomputing the SLO’s history' : 'SLO refreshed'),
  });
  const setEnabled = useAction((enabled: boolean) => sloApi.update(slo.id, { enabled }), {
    invalidate: keys,
    success: (_d, enabled) => (enabled ? 'SLO enabled' : 'SLO disabled'),
  });
  const lift = useAction((id: string) => sloApi.liftFreeze(id), { invalidate: [...keys, 'slo-freezes'], success: 'Release freeze lifted' });

  const menu: MenuItem[] = [{ label: 'Export as OpenSLO', icon: <Download />, onClick: () => download(`/slos/${slo.id}/export`) }];
  if (canEdit)
    menu.push(
      { label: 'Refresh now', icon: <RefreshCw />, onClick: () => refresh.mutate(false) },
      {
        label: 'Recompute history',
        icon: <History />,
        onClick: async () => {
          if (
            await confirmDialog({
              title: 'Recompute history?',
              message: 'Opsvorn drops the precomputed SLI points of this SLO and computes them again from the raw data, as far back as it is retained. Budget and burn figures can change.',
              confirmLabel: 'Recompute',
            })
          )
            refresh.mutate(true);
        },
      },
      { label: 'Freeze releases…', icon: <Snowflake />, onClick: () => setFreezeOpen(true) },
      {
        label: slo.enabled ? 'Disable' : 'Enable',
        icon: <Power />,
        onClick: async () => {
          if (slo.enabled && !(await confirmDialog({ title: `Disable ${slo.name}?`, message: 'It stops being evaluated and its open alerts resolve. History is kept.', confirmLabel: 'Disable' })))
            return;
          setEnabled.mutate(!slo.enabled);
        },
      },
      'divider',
      {
        label: 'Delete SLO',
        icon: <Trash2 />,
        danger: true,
        onClick: async () => {
          if (
            await confirmDialog({
              title: `Delete ${slo.name}?`,
              message: 'Its history, corrections and timeline are deleted and its open alerts resolve. Release freezes it started are lifted.',
              confirmLabel: 'Delete',
              danger: true,
            })
          )
            remove.mutate();
        },
      },
    );

  const tabs: Array<{ value: Tab; label: string; count?: number; icon: ReactNode }> = [
    { value: 'overview', label: 'Overview', icon: <LineChart /> },
    ...(grouped ? [{ value: 'groups' as const, label: 'Groups', count: st.groups?.length ?? 0, icon: <Layers /> }] : []),
    { value: 'alerting', label: 'Alerting', count: firing || undefined, icon: <BellRing /> },
    { value: 'corrections', label: 'Corrections', count: slo.corrections.length || undefined, icon: <Wrench /> },
    { value: 'timeline', label: 'Timeline', icon: <History /> },
    { value: 'definition', label: 'Definition', icon: <ListChecks /> },
  ];

  return (
    <>
      <PageHeader
        back={{ to: '/slos', label: 'SLOs' }}
        title={slo.name}
        description={slo.description || undefined}
        icon={<Target />}
        meta={
          <>
            <SloHealthBadge slo={slo} />
            <SliTypeBadge type={slo.sliType} />
            <Badge tone="neutral" icon={<CalendarRange />}>
              {slo.target}% · {windowText(slo)}
            </Badge>
            {slo.serviceId && (
              <Link to={`/services/${slo.serviceId}`} className="hover:opacity-80">
                <Badge tone="accent" icon={<Boxes />}>
                  {slo.serviceName ?? 'Service'}
                </Badge>
              </Link>
            )}
            {slo.team && (
              <Badge tone="neutral" icon={<Users />}>
                {slo.team}
              </Badge>
            )}
            {pages && (
              <Badge tone="violet" icon={<BellRing />} title="Burn-rate policies page the service's on-call">
                Pages on-call
              </Badge>
            )}
            {slo.freezes.length > 0 && <FrozenBadge />}
            {slo.tags.slice(0, 6).map((t) => (
              <Badge key={t} tone="slate">
                {t}
              </Badge>
            ))}
          </>
        }
        actions={
          <>
            {canEdit && (
              <ButtonLink to={`/slos/${slo.id}/edit`} icon={<Pencil />}>
                Edit
              </ButtonLink>
            )}
            <Menu
              width="w-56"
              items={menu}
              trigger={({ toggle }) => (
                <IconButton label="More actions" variant="secondary" onClick={toggle}>
                  <EllipsisVertical />
                </IconButton>
              )}
            />
          </>
        }
      />
      {freezeOpen && <FreezeModal onClose={() => setFreezeOpen(false)} sloId={slo.id} serviceId={slo.serviceId} sloName={slo.name} />}

      <div className="mb-4 flex flex-col gap-2 empty:hidden">
        <ManagedByCode kind="SLO" id={slo.id} />
        {!slo.enabled && (
          <Notice
            tone="zinc"
            icon={<Power />}
            action={
              canEdit && (
                <Button size="xs" loading={setEnabled.isPending} onClick={() => setEnabled.mutate(true)}>
                  Enable
                </Button>
              )
            }
          >
            This SLO is disabled: it is not evaluated and does not alert.
          </Notice>
        )}
        {st.backfilling && (
          <Notice tone="sky" icon={<Spinner />}>
            History is still being computed from older data; the figures below can change until it is done.
          </Notice>
        )}
        {st.error && (
          <Notice tone="rose" icon={<AlertTriangle />}>
            The SLI could not be computed: {st.error}
          </Notice>
        )}
        {st.warnings?.map((w) => (
          <Notice key={w} tone="amber" icon={<AlertTriangle />}>
            {w}
          </Notice>
        ))}
        {slo.freezes.map((f) => (
          <Notice
            key={f.id}
            tone="sky"
            icon={<Snowflake />}
            action={
              canEdit && (
                <Button
                  size="xs"
                  loading={lift.isPending && lift.variables === f.id}
                  onClick={async () => {
                    if (
                      f.source !== 'policy' ||
                      (await confirmDialog({
                        title: 'Lift this release freeze?',
                        message: 'An error-budget policy started it. Releases unfreeze until the policy clears and triggers again.',
                        confirmLabel: 'Lift freeze',
                      }))
                    )
                      lift.mutate(f.id);
                  }}
                >
                  Lift
                </Button>
              )
            }
          >
            Releases of <span className="font-medium">{f.services.join(', ') || 'the service'}</span> are frozen{' '}
            {f.source === 'policy' ? 'by an error-budget policy' : 'manually'} since <span title={formatDateTime(f.startedAt)}>{relativeTime(f.startedAt)}</span>
            {f.endsAt ? `, until ${formatDateTime(f.endsAt)}` : ''}: {f.reason}
          </Notice>
        ))}
      </div>

      <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label={`SLI · ${st.windowLabel ?? windowText(slo)}`}
          value={formatSli(st.sli, 3)}
          tone={st.sli === null ? 'neutral' : st.sli < slo.target ? 'rose' : slo.warningTarget != null && st.sli < slo.warningTarget ? 'amber' : 'emerald'}
          sub={st.total ? `${formatUnits(st.good)} of ${formatUnits(st.total)} ${unit} good` : `No ${unit} in the window yet`}
        />
        <Stat label="Target" value={`${slo.target}%`} sub={targetText(slo)} />
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-4 shadow-sm shadow-black/20">
          <span className="text-xs font-medium text-zinc-500">Error budget left</span>
          <BudgetBar remaining={st.budgetRemaining} size="lg" className="mt-3" />
          <div className="mt-2 truncate text-xs text-zinc-500">
            {st.budgetUnits ? `${formatUnits(st.budgetUnits.spent)} of ${formatUnits(st.budgetUnits.allowed)} bad ${unit} allowed spent` : 'No data yet'}
          </div>
          {exhaustion && <div className={clsx('truncate text-xs', (st.budgetRemaining ?? 1) <= 0 ? 'text-rose-300' : 'text-amber-300')}>{exhaustion}</div>}
        </div>
        <Stat
          label="Burn rate · 1h"
          value={formatBurn(b1h)}
          tone={(b1h ?? 0) >= slo.pageBurnRate ? 'rose' : (b1h ?? 0) > 1 ? 'amber' : 'neutral'}
          sub={`1× spends the budget exactly over ${pluralize(days, 'day')}`}
        />
      </div>
      <div className="mb-5 grid grid-cols-4 gap-2 sm:grid-cols-7">
        {Object.entries(BURN_WINDOWS).map(([k, minutes]) => (
          <BurnTile key={k} label={`Burn · ${k}`} value={burn(k)} page={slo.pageBurnRate} hint={budgetShareText(burn(k), minutes, days)} />
        ))}
      </div>

      <Tabs<Tab> className="mb-4" tabs={tabs} value={tab} onChange={(t) => setParam({ tab: t === 'overview' ? null : t })} />

      {tab === 'overview' && (
        <div className="flex flex-col gap-4">
          <HistoryCharts slo={slo} group={group} onGroup={(g) => setParam({ group: g || null })} />
          {slo.monitors.length > 0 && (
            <SectionCard title="Monitors" description={`${slo.monitors.length} included`} bodyClassName="">
              <ul className="grid grid-cols-1 divide-zinc-800/70 sm:grid-cols-2 xl:grid-cols-3">
                {slo.monitors.map((m) => (
                  <li key={m.id}>
                    <Link to={`/monitors/${m.id}`} className="flex items-center gap-2.5 px-4 py-2 hover:bg-zinc-800/30">
                      <StatusDot status={m.status} />
                      <span className="flex-1 truncate text-[13px] text-zinc-200">{m.name}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </SectionCard>
          )}
          {!policies.length && !slo.budgetPolicies.length && (
            <Card className="flex items-center gap-3 px-4 py-3 text-xs text-zinc-400">
              <ShieldAlert className="size-4 text-zinc-500" />
              <span className="flex-1">Nothing watches this SLO yet: add burn-rate alert policies to page on fast burns, or an error-budget policy to freeze releases.</span>
              {canEdit && (
                <ButtonLink size="xs" to={`/slos/${slo.id}/edit`}>
                  Add policies
                </ButtonLink>
              )}
            </Card>
          )}
        </div>
      )}
      {tab === 'groups' && <GroupsTab slo={slo} onPick={(g) => setParam({ group: g, tab: null })} />}
      {tab === 'alerting' && <Alerting slo={slo} />}
      {tab === 'corrections' && <Corrections slo={slo} />}
      {tab === 'timeline' && <Timeline sloId={slo.id} />}
      {tab === 'definition' && <Definition slo={slo} />}
    </>
  );
}

export default function SloDetailPage() {
  const { id } = useParams();
  const q = useSloDetail(id);
  useDocumentTitle(q.data?.name ?? 'SLO');
  if (q.isLoading) return <LoadingState />;
  if (q.error) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <EmptyState
          icon={<Target />}
          title="SLO not found"
          description="It may have been deleted."
          action={
            <ButtonLink to="/slos" variant="primary">
              Back to SLOs
            </ButtonLink>
          }
        />
      );
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  }
  if (!q.data) return null;
  return <SloView slo={q.data} />;
}
