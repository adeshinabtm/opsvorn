import { ArrowRight, Combine, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { CorrelationGroup, CorrelationOverview } from '@shared/correlation';
import { EmptyState, QueryState, RelativeTime, Stat } from '../../components/data';
import { SegmentedControl } from '../../components/form';
import { SeverityBadge } from '../../components/status';
import { Button, ButtonLink, Card } from '../../components/ui';
import { formatDuration, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { GROUP_PAGE, useCorrelationOverview, useGroups, type GroupFilter } from './api';
import { GroupStatus, ServiceChips } from './common';

export default function Groups() {
  useDocumentTitle('Event correlation');
  const [params, setParams] = useSearchParams();
  const wanted = params.get('status');
  const status: GroupFilter = wanted === 'open' || wanted === 'resolved' ? wanted : 'all';
  const [limit, setLimit] = useState(GROUP_PAGE);
  const overview = useCorrelationOverview();
  const groups = useGroups(status, limit);

  return (
    <div className="flex flex-col gap-5">
      <OverviewStats o={overview.data} />
      {overview.data && overview.data.suggestions > 0 && (
        <Link
          to="/correlations/patterns"
          className="focus-ring flex items-center gap-2.5 rounded-xl border border-accent-500/30 bg-accent-500/5 px-4 py-3 text-[13px] text-zinc-200 transition-colors hover:border-accent-500/50"
        >
          <Sparkles className="size-4 shrink-0 text-accent-300" />
          <span className="min-w-0 flex-1">
            {overview.data.suggestions === 1 ? '1 set of alerts keeps' : `${overview.data.suggestions} sets of alerts keep`} firing together. Turn {overview.data.suggestions === 1 ? 'it' : 'them'} into
            rules to page once.
          </span>
          <ArrowRight className="size-4 shrink-0 text-zinc-500" />
        </Link>
      )}

      <section className="flex flex-col gap-3">
        <SegmentedControl
          size="sm"
          value={status}
          onChange={(v) => {
            setLimit(GROUP_PAGE);
            setParams(v === 'all' ? {} : { status: v }, { replace: true });
          }}
          options={[
            { value: 'all', label: 'All groups' },
            { value: 'open', label: 'Open' },
            { value: 'resolved', label: 'Resolved' },
          ]}
        />
        <QueryState query={groups}>
          {({ items, total }) =>
            items.length ? (
              <>
                <ul className="flex flex-col gap-2">
                  {items.map((g) => (
                    <GroupRow key={g.id} g={g} />
                  ))}
                </ul>
                {total > items.length && items.length >= limit && limit < 200 && (
                  <Button size="sm" variant="secondary" className="self-center" loading={groups.isFetching} onClick={() => setLimit((n) => Math.min(200, n + GROUP_PAGE))}>
                    Show more
                  </Button>
                )}
              </>
            ) : (
              <Card>
                <NoGroups status={status} rules={overview.data?.rules} />
              </Card>
            )
          }
        </QueryState>
      </section>
    </div>
  );
}

function OverviewStats({ o }: { o: CorrelationOverview | undefined }) {
  const share = o && o.alerts > 0 ? Math.round((o.folded / o.alerts) * 100) : 0;
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat label={`Alerts in ${o?.days ?? 30} days`} value={o ? o.alerts.toLocaleString() : '—'} />
      <Stat label="Joined another alert" value={o ? o.folded.toLocaleString() : '—'} sub={o && o.folded > 0 ? `${share}% of all alerts, without another page` : 'Without another page'} tone="emerald" />
      <Stat label="Groups" value={o ? o.groups.toLocaleString() : '—'} sub={o ? `${pluralize(o.openGroups, 'group')} open now` : undefined} tone={o?.openGroups ? 'rose' : undefined} />
      <Stat label="Active rules" value={o ? o.rules.toLocaleString() : '—'} sub="Checked for every new alert" to="/correlations/rules" />
    </div>
  );
}

function NoGroups({ status, rules }: { status: GroupFilter; rules: number | undefined }) {
  if (status !== 'all') return <EmptyState compact icon={<Combine />} title={`No ${status} groups`} description={status === 'open' ? 'Nothing is going wrong in several places right now.' : undefined} />;
  if (rules)
    return (
      <EmptyState
        icon={<Combine />}
        title="No groups yet"
        description="A group appears here as soon as a second alert matches one of your rules."
        action={
          <ButtonLink to="/correlations/rules" variant="secondary">
            See the rules
          </ButtonLink>
        }
      />
    );
  return (
    <EmptyState
      icon={<Combine />}
      title="One problem, one page"
      description="When a database fails, ten services raise alerts. A correlation rule puts them into one group, pages once, and shows where it probably started."
      action={
        <div className="flex flex-wrap justify-center gap-2">
          <ButtonLink to="/correlations/rules?new=dependencies" variant="primary">
            Create a rule
          </ButtonLink>
          <ButtonLink to="/correlations/patterns" variant="secondary">
            Look for patterns
          </ButtonLink>
        </div>
      }
    />
  );
}

function GroupRow({ g }: { g: CorrelationGroup }) {
  const lasted = g.resolvedAt ? Math.max(0, (new Date(g.resolvedAt).getTime() - new Date(g.startedAt).getTime()) / 1000) : null;
  return (
    <li className="relative rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-4 py-3 transition-colors hover:border-zinc-700">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <GroupStatus status={g.status} />
            <SeverityBadge severity={g.severity} />
            <Link to={`/correlations/${g.id}`} className="focus-ring min-w-0 truncate rounded text-[13px] font-semibold text-zinc-100 after:absolute after:inset-0 after:rounded-xl hover:text-accent-200">
              {g.title}
            </Link>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <ServiceChips services={g.services} />
            <span className="text-[11px] text-zinc-500">by rule “{g.ruleName}”</span>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-x-3 text-xs text-zinc-500 sm:flex-col sm:items-end sm:gap-1">
          <span className="font-medium text-zinc-200 tabular">
            {pluralize(g.alerts, 'alert')}
            {g.openAlerts > 0 && g.openAlerts < g.alerts && `, ${g.openAlerts} open`}
          </span>
          <span className="tabular">{g.folded > 0 ? `${g.folded} joined silently` : 'each one paged'}</span>
          <span>
            <RelativeTime value={g.startedAt} />
            {lasted !== null && `, lasted ${formatDuration(lasted)}`}
          </span>
        </div>
      </div>
    </li>
  );
}
