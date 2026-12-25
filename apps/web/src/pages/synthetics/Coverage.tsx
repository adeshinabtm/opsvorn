// RUM coverage: the pages and actions real users rely on that no synthetic test exercises. Browser
// tests mark the RUM sessions they drive and name the test, so a page counts as tested once a test
// viewed it, and an action once a test performed it on the same page.
import { COVERAGE_WINDOWS, type CoverageAction, type CoverageRoute, type CoverageTest, type CoverageTestRef, type CoverageWindow, type SyntheticCoverage } from '@shared/synthetics';
import { clsx } from 'clsx';
import { ArrowUpRight, Bot, CircleCheck, Eye, FlaskConical, Globe, MousePointerClick, Plus, Radar, TriangleAlert, Zap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { EmptyState, PageHeader, QueryState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Badge, Button, ButtonLink, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useCoverage } from './api';
import { SyntheticsNav, TestTypeIcon } from './common';

const WINDOW_LABELS: Record<CoverageWindow, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days' };
/** The RUM pages' time-range preset for a window. */
const RUM_PRESET: Record<CoverageWindow, string> = { '24h': '1d', '7d': '7d', '30d': '30d' };
const PAGE_ROWS = 25;
const ACTION_ROWS = 15;

type Filter = 'all' | 'untested';
type ActionFilter = Filter | 'frustrated';

/** A fraction as a whole percentage that never rounds a gap away (0.4% is "<1%", 99.6% is "99%"). */
function percent(f: number | null): string {
  if (f === null || !Number.isFinite(f)) return '—';
  if (f <= 0) return '0%';
  if (f < 0.01) return '<1%';
  if (f >= 1) return '100%';
  return `${Math.min(99, Math.round(f * 100))}%`;
}

const ratio = (n: number, d: number) => (d ? n / d : null);
const toneOf = (f: number | null) => (f === null ? 'neutral' : f >= 0.8 ? 'emerald' : f >= 0.5 ? 'amber' : 'rose');
const plural = (n: number, word: string) => `${formatNumber(n)} ${word}${n === 1 ? '' : 's'}`;

export default function SyntheticsCoverage() {
  useDocumentTitle('RUM coverage');
  const [params, setParams] = useSearchParams();
  const appId = params.get('app') || undefined;
  const requested = params.get('window') as CoverageWindow | null;
  const window: CoverageWindow = requested && COVERAGE_WINDOWS.includes(requested) ? requested : '7d';
  const coverage = useCoverage(appId, window);
  const setParam = (name: string, value: string | null) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        if (value) p.set(name, value);
        else p.delete(name);
        return p;
      },
      { replace: true },
    );
  const apps = coverage.data?.apps ?? [];

  return (
    <div>
      <PageHeader
        title="RUM coverage"
        icon={<Radar />}
        description="The pages and actions your real users rely on that no synthetic test exercises, from RUM sessions. Browser tests mark the sessions they drive, so Opsvorn knows which test covered what."
        actions={
          <>
            {apps.length > 1 && (
              <Select
                aria-label="RUM application"
                className="w-48"
                value={coverage.data?.app?.id ?? ''}
                onChange={(e) => setParam('app', e.target.value)}
                options={apps.map((a) => ({ value: a.id, label: a.env && a.env !== 'prod' ? `${a.name} (${a.env})` : a.name }))}
              />
            )}
            <SegmentedControl
              value={window}
              onChange={(v) => setParam('window', v === '7d' ? null : v)}
              options={COVERAGE_WINDOWS.map((w) => ({ value: w, label: w }))}
            />
          </>
        }
      />
      <SyntheticsNav />
      <QueryState query={coverage}>{(data) => <CoverageBody data={data} />}</QueryState>
    </div>
  );
}

function CoverageBody({ data }: { data: SyntheticCoverage }) {
  const canEdit = useCan('responder');
  const { app, summary: s, window } = data;
  if (!app) {
    return (
      <Card>
        <EmptyState
          icon={<Radar />}
          title="No RUM application yet"
          description="Add the RUM SDK to your web app. Opsvorn then compares what real users do with what your browser tests do, and shows the pages and actions no test covers."
          action={
            <ButtonLink to="/rum/apps" variant="primary" icon={<Plus />}>
              Set up RUM
            </ButtonLink>
          }
        />
      </Card>
    );
  }
  if (!s.views) {
    return (
      <Card>
        <EmptyState
          icon={<Eye />}
          title={`No real-user views of ${app.name} in the last ${WINDOW_LABELS[window]}`}
          description="Coverage compares real-user sessions with the sessions your browser tests drive. Check that the RUM SDK is installed on the pages people visit, or choose a longer window."
          action={
            <ButtonLink to={`/rum/apps`} icon={<ArrowUpRight />}>
              RUM applications
            </ButtonLink>
          }
        />
      </Card>
    );
  }

  const rum = (path: string, extra: Record<string, string> = {}) => `/rum/${path}?${new URLSearchParams({ app: app.id, t: RUM_PRESET[window], ...extra }).toString()}`;
  const viewsCovered = ratio(s.coveredViews, s.views);
  const actionsCovered = ratio(s.coveredActions, s.actions);
  const tests = data.tests.filter((t) => t.id !== null).length;
  const unattributed = data.tests.find((t) => t.id === null);

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Views on tested pages"
          icon={<Eye />}
          tone={toneOf(viewsCovered)}
          value={percent(viewsCovered)}
          sub={`${formatNumber(s.coveredViews)} of ${plural(s.views, 'real-user view')}`}
        />
        <Stat
          label="Pages tested"
          icon={<Globe />}
          tone={toneOf(ratio(s.coveredRoutes, s.routes))}
          value={`${formatNumber(s.coveredRoutes)} / ${formatNumber(s.routes)}`}
          sub={s.routes > s.coveredRoutes ? `${plural(s.routes - s.coveredRoutes, 'page')} no test visits` : 'Every page has a test'}
        />
        <Stat
          label="Actions covered"
          icon={<MousePointerClick />}
          tone={toneOf(actionsCovered)}
          value={percent(actionsCovered)}
          sub={s.actions ? `${formatNumber(s.coveredActionNames)} of ${plural(s.actionNames, 'distinct action')}` : 'No real-user actions'}
        />
        <Stat
          label="Synthetic sessions"
          icon={<Bot />}
          to={rum('sessions', { synthetics: 'only' })}
          value={formatNumber(s.syntheticSessions)}
          sub={tests ? `From ${plural(tests, 'test')}${unattributed ? ' and scheduled runs' : ''}` : unattributed ? 'Scheduled runs only' : 'No test has run against this app'}
        />
      </div>

      <Gaps data={data} canEdit={canEdit} rum={rum} />
      <Routes data={data} canEdit={canEdit} rum={rum} />
      <div className="grid items-start gap-5 xl:grid-cols-3">
        <Actions actions={data.actions} className="xl:col-span-2" />
        <Tests tests={data.tests} sessionsHref={rum('sessions', { synthetics: 'only' })} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ biggest gaps

type RumHref = (path: string, extra?: Record<string, string>) => string;

const newTestHref = (url: string) => `/monitors/new?type=browser&url=${encodeURIComponent(url)}`;

function Gaps({ data, canEdit, rum }: { data: SyntheticCoverage; canEdit: boolean; rum: RumHref }) {
  const untested = data.routes.filter((r) => !r.tests.length);
  const busiest = untested[0];
  const erroring = [...untested].filter((r) => r.errors > 0 && r !== busiest).sort((a, b) => b.errors - a.errors)[0];
  const frustrating = data.actions.filter((a) => !a.covered && a.frustrations > 0).sort((a, b) => b.frustrations - a.frustrations)[0];
  const items: Array<{ key: string; icon: ReactNode; text: ReactNode; action?: ReactNode }> = [];
  const create = (r: CoverageRoute) =>
    canEdit && r.url ? (
      <ButtonLink size="xs" to={newTestHref(r.url)} icon={<Plus />}>
        Create test
      </ButtonLink>
    ) : (
      <ButtonLink size="xs" to={rum('views', { view: r.route })} icon={<ArrowUpRight />}>
        View in RUM
      </ButtonLink>
    );
  if (busiest) {
    items.push({
      key: 'busiest',
      icon: <Globe className="text-amber-300" />,
      text: (
        <>
          <Code>{busiest.route}</Code> gets <strong className="text-zinc-100">{percent(busiest.share)}</strong> of real-user views ({plural(busiest.sessions, 'session')}), and no test visits it.
        </>
      ),
      action: create(busiest),
    });
  }
  if (frustrating) {
    items.push({
      key: 'frustrating',
      icon: <Zap className="text-rose-300" />,
      text: (
        <>
          <strong className="text-zinc-100">{frustrating.name}</strong>
          {frustrating.route && (
            <>
              {' '}
              on <Code>{frustrating.route}</Code>
            </>
          )}{' '}
          frustrated users {plural(frustrating.frustrations, 'time')} (rage, dead or error clicks), and no test {frustrating.kind === 'click' ? 'clicks it' : 'performs it'}.
        </>
      ),
      action: (
        <ButtonLink size="xs" to={rum('sessions', frustrating.route ? { view: frustrating.route } : {})} icon={<ArrowUpRight />}>
          Sessions
        </ButtonLink>
      ),
    });
  }
  if (erroring) {
    items.push({
      key: 'erroring',
      icon: <TriangleAlert className="text-rose-300" />,
      text: (
        <>
          Real users hit <strong className="text-zinc-100">{plural(erroring.errors, 'error')}</strong> on <Code>{erroring.route}</Code>, which no test visits.
        </>
      ),
      action: create(erroring),
    });
  }
  if (!items.length) return null;
  return (
    <SectionCard title="Biggest gaps" icon={<TriangleAlert />} description="Where a broken release would reach real users before any test noticed." bodyClassName="p-0">
      <ul className="divide-y divide-zinc-800/70">
        {items.map((g) => (
          <li key={g.key} className="flex items-center gap-3 px-4 py-2.5 text-[13px] text-zinc-300">
            <span className="shrink-0 [&_svg]:size-4">{g.icon}</span>
            <span className="min-w-0 flex-1">{g.text}</span>
            {g.action && <span className="shrink-0">{g.action}</span>}
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

const Code = ({ children }: { children: ReactNode }) => <code className="rounded bg-zinc-800/80 px-1 py-px font-mono text-[12px] text-zinc-100">{children}</code>;

// ------------------------------------------------------------------ pages

function Routes({ data, canEdit, rum }: { data: SyntheticCoverage; canEdit: boolean; rum: RumHref }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [all, setAll] = useState(false);
  const untested = data.routes.filter((r) => !r.tests.length).length;
  const rows = filter === 'untested' ? data.routes.filter((r) => !r.tests.length) : data.routes;
  const shown = all ? rows : rows.slice(0, PAGE_ROWS);
  const top = Math.max(...data.routes.map((r) => r.share), 0.0001);
  return (
    <SectionCard
      title="Pages"
      icon={<Globe />}
      description="Real-user page views by route, busiest first. A page is tested when a synthetic session viewed it."
      actions={
        <SegmentedControl
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All', count: data.routes.length },
            { value: 'untested', label: 'Untested', count: untested },
          ]}
        />
      }
      bodyClassName="p-0"
    >
      {rows.length === 0 ? (
        <EmptyState compact icon={<CircleCheck />} title="Every page is tested" description="Each route real users visited in this window was also visited by a test." />
      ) : (
        <Table>
          <THead>
            <TH>Page</TH>
            <TH>Share of views</TH>
            <TH className="text-right">Views</TH>
            <TH className="text-right max-md:hidden">Sessions</TH>
            <TH className="text-right max-lg:hidden">Errors</TH>
            <TH>Tested by</TH>
            <TH className="max-lg:hidden">Last tested</TH>
            <TH className="w-px" />
          </THead>
          <tbody>
            {shown.map((r) => (
              <TR key={r.route}>
                <TD className="max-w-80 min-w-48">
                  <div className="truncate font-mono text-[12px] text-zinc-100" title={r.route}>
                    {r.route}
                  </div>
                  {r.url && (
                    <div className="truncate text-[11px] text-zinc-500" title={r.url}>
                      {r.url}
                    </div>
                  )}
                </TD>
                <TD>
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 w-24 overflow-hidden rounded-full bg-zinc-800">
                      <div className={clsx('h-full rounded-full', r.tests.length ? 'bg-emerald-400/70' : 'bg-amber-400/80')} style={{ width: `${(r.share / top) * 100}%` }} />
                    </div>
                    <span className="tabular w-9 text-xs text-zinc-400">{percent(r.share)}</span>
                  </div>
                </TD>
                <TD className="tabular text-right">{formatNumber(r.views)}</TD>
                <TD className="tabular text-right text-zinc-400 max-md:hidden">{formatNumber(r.sessions)}</TD>
                <TD className={clsx('tabular text-right max-lg:hidden', r.errors ? 'text-rose-300' : 'text-zinc-600')}>{r.errors ? formatNumber(r.errors) : '—'}</TD>
                <TD>{r.tests.length ? <TestChips tests={r.tests} /> : <NotTested />}</TD>
                <TD className="max-lg:hidden">
                  <RelativeTime value={r.lastTestedAt} fallback="Never" className="text-xs text-zinc-400" />
                </TD>
                <TD className="text-right whitespace-nowrap">
                  <div className="flex items-center justify-end gap-1.5">
                    {!r.tests.length && canEdit && r.url && (
                      <ButtonLink size="xs" to={newTestHref(r.url)} icon={<Plus />} title={`Create a browser test that starts at ${r.url}`}>
                        Create test
                      </ButtonLink>
                    )}
                    <ButtonLink size="xs" variant="ghost" to={rum('views', { view: r.route })} icon={<ArrowUpRight />} title="Open the page in RUM" aria-label={`Open ${r.route} in RUM`} />
                  </div>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      {rows.length > PAGE_ROWS && (
        <div className="border-t border-zinc-800/70 px-4 py-2 text-center">
          <Button size="xs" variant="ghost" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show all ${pluralize(rows.length, 'page')}`}
          </Button>
        </div>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ actions

function Actions({ actions, className }: { actions: CoverageAction[]; className?: string }) {
  const [filter, setFilter] = useState<ActionFilter>('all');
  const [all, setAll] = useState(false);
  const untested = actions.filter((a) => !a.covered);
  const frustrated = actions.filter((a) => a.frustrations > 0).sort((a, b) => b.frustrations - a.frustrations || b.count - a.count);
  const rows = filter === 'untested' ? untested : filter === 'frustrated' ? frustrated : actions;
  const shown = all ? rows : rows.slice(0, ACTION_ROWS);
  return (
    <SectionCard
      className={className}
      title="Actions"
      icon={<MousePointerClick />}
      description="Real-user clicks and custom actions, most frequent first. An action is covered when a test performs it on the same page."
      actions={
        <SegmentedControl
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All', count: actions.length },
            { value: 'untested', label: 'Untested', count: untested.length },
            { value: 'frustrated', label: 'Frustrated', count: frustrated.length },
          ]}
        />
      }
      bodyClassName="p-0"
    >
      {rows.length === 0 ? (
        <EmptyState
          compact
          icon={<MousePointerClick />}
          title={!actions.length ? 'No real-user actions' : filter === 'frustrated' ? 'No frustrated actions' : 'Every action is covered'}
          description={
            !actions.length
              ? 'The RUM SDK records clicks and custom actions (OpsvornRum.addAction).'
              : filter === 'frustrated'
                ? 'No rage, dead or error clicks in this window.'
                : 'A test performs each action real users took in this window.'
          }
        />
      ) : (
        <Table>
          <THead>
            <TH>Action</TH>
            <TH>Page</TH>
            <TH className="text-right">Count</TH>
            <TH className="text-right max-md:hidden">Sessions</TH>
            <TH className="text-right">Frustrated</TH>
            <TH>Tested by</TH>
          </THead>
          <tbody>
            {shown.map((a) => (
              <TR key={`${a.route ?? ''}\n${a.name}\n${a.kind}`}>
                <TD className="max-w-72 min-w-40">
                  <div className="flex items-center gap-2">
                    {a.kind === 'click' ? <MousePointerClick className="size-3.5 shrink-0 text-zinc-500" /> : <Zap className="size-3.5 shrink-0 text-zinc-500" />}
                    <span className={clsx('truncate', a.kind === 'custom' ? 'font-mono text-[12px] text-zinc-200' : 'text-zinc-100')} title={a.name}>
                      {a.name}
                    </span>
                  </div>
                </TD>
                <TD className="max-w-48 truncate font-mono text-[12px] text-zinc-400" title={a.route ?? undefined}>
                  {a.route ?? '—'}
                </TD>
                <TD className="tabular text-right">{formatNumber(a.count)}</TD>
                <TD className="tabular text-right text-zinc-400 max-md:hidden">{formatNumber(a.sessions)}</TD>
                <TD className="tabular text-right">
                  {a.frustrations ? (
                    <span className="text-rose-300" title={`${percent(a.frustrations / a.count)} of these were rage, dead or error clicks`}>
                      {formatNumber(a.frustrations)}
                    </span>
                  ) : (
                    <span className="text-zinc-600">—</span>
                  )}
                </TD>
                <TD>{a.covered ? <TestChips tests={a.tests} /> : <NotTested />}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      {rows.length > ACTION_ROWS && (
        <div className="border-t border-zinc-800/70 px-4 py-2 text-center">
          <Button size="xs" variant="ghost" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show all ${formatNumber(rows.length)} actions`}
          </Button>
        </div>
      )}
    </SectionCard>
  );
}

// ------------------------------------------------------------------ tests

function Tests({ tests, sessionsHref }: { tests: CoverageTest[]; sessionsHref: string }) {
  return (
    <SectionCard title="Tests in RUM" icon={<FlaskConical />} description="Tests whose runs left RUM sessions in this window, and what they exercised." bodyClassName="p-0">
      {tests.length === 0 ? (
        <EmptyState
          compact
          icon={<Bot />}
          title="No synthetic sessions"
          description="Run a browser test against a page with the RUM SDK: its session is marked synthetic and counted here."
        />
      ) : (
        <ul className="divide-y divide-zinc-800/70">
          {tests.map((t) => (
            <li key={t.id ?? ''} className="px-4 py-3">
              <div className="flex items-center gap-2">
                {t.id ? <TestTypeIcon type={t.type ?? 'browser'} className="size-4 shrink-0" /> : <Bot className="size-4 shrink-0 text-zinc-500" />}
                {t.id ? (
                  <Link to={`/synthetics/tests/${t.id}`} className="truncate text-[13px] font-medium text-zinc-100 hover:text-accent-300">
                    {t.name}
                  </Link>
                ) : (
                  <Link to={sessionsHref} className="truncate text-[13px] font-medium text-zinc-300 hover:text-accent-300">
                    {t.name}
                  </Link>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-6 text-[11px] text-zinc-500">
                <span>{plural(t.routes, 'page')}</span>
                <span>·</span>
                <span>{plural(t.views, 'view')}</span>
                <span>·</span>
                <span>{plural(t.actions, 'action')}</span>
                <span>·</span>
                <span>
                  last <RelativeTime value={t.lastSeenAt} />
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t border-zinc-800/70 px-4 py-2.5 text-[11px] leading-relaxed text-zinc-500">
        On-demand and CI runs name their test in the session. Scheduled runs, and sessions that only say they are synthetic, are counted together.
      </p>
    </SectionCard>
  );
}

function TestChips({ tests }: { tests: CoverageTestRef[] }) {
  const named = tests.filter((t) => t.id);
  const other = tests.some((t) => !t.id);
  return (
    <div className="flex max-w-72 flex-wrap items-center gap-1">
      {named.slice(0, 2).map((t) => (
        <Link
          key={t.id}
          to={`/synthetics/tests/${t.id}`}
          title={t.name}
          className="inline-flex max-w-44 items-center gap-1 rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-[11px] text-emerald-200 ring-1 ring-emerald-500/20 ring-inset hover:bg-emerald-500/20"
        >
          <CircleCheck className="size-3 shrink-0" />
          <span className="truncate">{t.name}</span>
        </Link>
      ))}
      {named.length > 2 && (
        <span className="text-[11px] text-zinc-500" title={named.slice(2).map((t) => t.name).join(', ')}>
          +{named.length - 2}
        </span>
      )}
      {other && (
        <span
          title="Visited by synthetic sessions that did not name their test: scheduled runs and other robots"
          className="inline-flex items-center gap-1 rounded-md bg-zinc-800/80 px-1.5 py-0.5 text-[11px] text-zinc-400 ring-1 ring-zinc-700/60 ring-inset"
        >
          <Bot className="size-3 shrink-0" />
          {named.length ? 'Scheduled' : 'Scheduled runs'}
        </span>
      )}
    </div>
  );
}

const NotTested = () => (
  <Badge tone="amber" icon={<TriangleAlert />}>
    Not tested
  </Badge>
);
