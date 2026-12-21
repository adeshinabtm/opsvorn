import clsx from 'clsx';
import { ArrowRight, BellRing, CheckCircle2, Circle, Filter, Inbox, Layers, MoonStar, PhoneCall, Radar, Send, ShieldAlert, Split, Workflow } from 'lucide-react';
import { Link } from 'react-router';
import { QueryState, SectionCard, Stat } from '../../components/data';
import { ButtonLink } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import { pluralize } from '../../lib/format';
import { usePagingOverview } from './api';

const FLOW = [
  { icon: Inbox, label: 'Sources', detail: 'Monitors, webhooks, email and mapped tools', to: '/routing/sources' },
  { icon: Split, label: 'Global rules', detail: 'Route to a service, enrich, drop', to: '/routing/rules?scope=global' },
  { icon: Filter, label: 'Service rules', detail: 'Severity, urgency, suppress, delay', to: '/routing/rules' },
  { icon: Layers, label: 'Grouping', detail: 'Fold related alerts into one page', to: '/routing/services' },
  { icon: MoonStar, label: 'Urgency', detail: 'Low urgency waits for support hours', to: '/routing/services' },
  { icon: Workflow, label: 'Escalation', detail: 'On-call from the service policy', to: '/escalation-policies' },
  { icon: Send, label: 'Delivery', detail: 'Receipts, fallback and replies', to: '/routing/health' },
];

export default function Overview() {
  useDocumentTitle('Routing & paging');
  const overview = usePagingOverview();
  return (
    <QueryState query={overview}>
      {(o) => {
        const done = o.setup.filter((s) => s.done).length;
        return (
          <div className="flex flex-col gap-5">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              <Stat label="Routing rules" value={o.rules.enabled} sub={`${o.rules.total} total · ${o.rules.global} global`} icon={<Split />} to="/routing/rules" />
              <Stat label="Alert grouping" value={o.services.grouping} sub={`of ${pluralize(o.services.total, 'service')}`} icon={<Layers />} to="/routing/services" />
              <Stat
                label="Inbound sources"
                value={o.sources.total}
                sub={o.sources.failing ? `${o.sources.failing} failing` : 'All healthy'}
                tone={o.sources.failing ? 'amber' : 'neutral'}
                icon={<Inbox />}
                to="/routing/sources"
              />
              <Stat
                label="Paging canaries"
                value={o.canaries.total}
                sub={o.canaries.failing ? `${o.canaries.failing} failing` : o.canaries.total ? 'All passing' : 'None yet'}
                tone={o.canaries.failing ? 'rose' : o.canaries.total ? 'emerald' : 'neutral'}
                icon={<Radar />}
                to="/routing/health"
              />
              <Stat label="Hotlines" value={o.hotlines} sub={o.hotlines ? 'Call in to page on-call' : 'None yet'} icon={<PhoneCall />} to="/routing/hotlines" />
              <Stat
                label="Unverified contacts"
                value={o.unverifiedMethods}
                sub={o.unverifiedMethods ? 'Not paged until verified' : 'Every phone and email verified'}
                tone={o.unverifiedMethods ? 'amber' : 'emerald'}
                icon={<ShieldAlert />}
                to="/profile?tab=notifications"
              />
            </div>

            <SectionCard title="How an alert becomes a page" description="Every alert takes this path. Each stage can be tested in the simulator before it touches a real page." icon={<BellRing />}>
              <ol className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
                {FLOW.map((f, i) => (
                  <li key={f.label} className="relative">
                    <Link
                      to={f.to}
                      className="flex h-full flex-col gap-1 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 transition-colors hover:border-zinc-700 hover:bg-zinc-900/60"
                    >
                      <span className="flex items-center gap-2 text-[13px] font-medium text-zinc-100">
                        <span className="flex size-6 items-center justify-center rounded-md bg-accent-500/15 text-accent-200">
                          <f.icon className="size-3.5" />
                        </span>
                        {f.label}
                      </span>
                      <span className="text-[11px] leading-snug text-zinc-500">{f.detail}</span>
                    </Link>
                    {i < FLOW.length - 1 && <ArrowRight className="absolute top-1/2 -right-2 z-10 hidden size-3.5 -translate-y-1/2 text-zinc-600 xl:block" />}
                  </li>
                ))}
              </ol>
              <div className="mt-3 flex justify-end">
                <ButtonLink to="/routing/simulate" size="sm" variant="secondary" icon={<Workflow />}>
                  Open the simulator
                </ButtonLink>
              </div>
            </SectionCard>

            <SectionCard
              title="Paging readiness"
              description={`${done} of ${o.setup.length} done. Pages only matter if they arrive, so each step closes a gap that real incidents tend to find first.`}
              bodyClassName=""
            >
              <div className="h-1 w-full bg-zinc-800/80">
                <div className="h-1 bg-emerald-500 transition-all" style={{ width: `${(done / Math.max(1, o.setup.length)) * 100}%` }} />
              </div>
              <ul className="divide-y divide-zinc-800/70">
                {o.setup.map((s) => (
                  <li key={s.id} className="flex items-center gap-3 px-4 py-3">
                    {s.done ? <CheckCircle2 className="size-4 shrink-0 text-emerald-400" /> : <Circle className="size-4 shrink-0 text-zinc-600" />}
                    <div className="min-w-0 flex-1">
                      <div className={clsx('text-[13px] font-medium', s.done ? 'text-zinc-400' : 'text-zinc-100')}>{s.label}</div>
                      <div className="text-xs text-zinc-500">{s.hint}</div>
                    </div>
                    <ButtonLink to={s.to} size="xs" variant={s.done ? 'ghost' : 'secondary'}>
                      {s.done ? 'Review' : 'Set up'}
                    </ButtonLink>
                  </li>
                ))}
              </ul>
              {o.unverifiedMethods > 0 && (
                <p className="border-t border-zinc-800/70 px-4 py-2.5 text-xs text-amber-300/90">
                  {pluralize(o.unverifiedMethods, 'contact method')} will be skipped when paging until verified. Each person verifies from their profile.
                </p>
              )}
            </SectionCard>
          </div>
        );
      }}
    </QueryState>
  );
}
