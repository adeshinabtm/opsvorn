import { awsRegionName, parseArn, type AwsAccountActivity, type AwsPollSummary, type AwsSignalActivity, type AwsSnsSubscription } from '@shared/aws';
import type { CloudAccount } from '@shared/cloud';
import { formatSearchTerm } from '@shared/search';
import { clsx } from 'clsx';
import {
  ArrowRight,
  BellRing,
  CalendarClock,
  ChartLine,
  CloudUpload,
  KeyRound,
  Rocket,
  ScrollText,
  Server,
  ShieldCheck,
  SquareFunction,
  TriangleAlert,
  Workflow,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { DescriptionList, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../../../components/data';
import { Badge, ButtonLink, Card } from '../../../../components/ui';
import { formatCompact, formatNumber, pluralize } from '../../../../lib/format';
import { useTelemetrySources } from '../../api';
import { useCloudAccounts } from '../api';
import { useAwsActivity } from './api';
import { AccountStatusBadge, AWS_BASE, formatUsd, RegionBadges } from './parts';

/** Data newer than this counts as flowing. */
const FRESH_MS = 15 * 60_000;

export default function Overview() {
  const activity = useAwsActivity();
  const accounts = useCloudAccounts('aws');
  const source = useTelemetrySources().data?.find((s) => s.source === 'aws');
  if (activity.error) return <ErrorState error={activity.error} onRetry={() => void activity.refetch()} />;
  if (!activity.data || accounts.isLoading) return <LoadingState />;
  const data = activity.data;
  const cloud = accounts.data ?? [];
  const connected = Boolean(source?.lastSeenAt) || data.accounts.length > 0 || cloud.length > 0 || data.snsSubscriptions.length > 0;
  if (!connected) return <Welcome />;

  const rows = accountRows(data.accounts, data.polls, cloud);
  const total = (k: 'metrics' | 'logs' | 'events' | 'alarms') => sumSignal(data.accounts.map((a) => a[k]));
  const metrics = total('metrics');
  const logs = total('logs');
  const events = total('events');
  const alarms = total('alarms');
  return (
    <div className="flex flex-col gap-5">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label="Metric datapoints"
          value={formatCompact(metrics.count)}
          icon={<ChartLine />}
          tone={fresh(metrics.lastAt) ? 'sky' : 'neutral'}
          sub={<LastSeen at={metrics.lastAt} />}
          to={`${AWS_BASE}/metrics`}
        />
        <Stat
          label="Log events"
          value={formatCompact(logs.count)}
          icon={<ScrollText />}
          tone={fresh(logs.lastAt) ? 'emerald' : 'neutral'}
          sub={<LastSeen at={logs.lastAt} />}
          to={`/logs?q=${encodeURIComponent('aws_account:*')}`}
        />
        <Stat label="Events" value={formatCompact(events.count)} icon={<CalendarClock />} sub={<LastSeen at={events.lastAt} />} to={`/events?q=${encodeURIComponent('source:aws')}`} />
        <Stat
          label="Alarm notifications"
          value={formatCompact(alarms.count)}
          icon={<BellRing />}
          tone={alarms.count ? 'amber' : 'neutral'}
          sub={<LastSeen at={alarms.lastAt} />}
          to="/alerts"
        />
      </div>

      <SectionCard
        title="Accounts"
        icon={<Server />}
        description="What each AWS account sent through Data Firehose, EventBridge and SNS since the server started, and how its polls went."
        actions={
          <ButtonLink to={`${AWS_BASE}/accounts`} size="sm" variant="ghost" icon={<ArrowRight />}>
            Manage
          </ButtonLink>
        }
        bodyClassName="p-0"
      >
        {rows.length ? (
          <Table>
            <THead>
              <TH>Account</TH>
              <TH>Regions</TH>
              <TH>Metrics</TH>
              <TH>Logs</TH>
              <TH>Events</TH>
              <TH>Alarms</TH>
              <TH>Polling</TH>
            </THead>
            <tbody>
              {rows.map((r) => (
                <AccountRowView key={r.key} row={r} />
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState compact icon={<Server />} title="No account has sent data yet" description="Data pushed since the server started appears here." />
        )}
      </SectionCard>

      <div className="grid gap-5 lg:grid-cols-2">
        <Delivery firehose={data.firehose} subscriptions={data.snsSubscriptions} events={events} />
        <Polling polls={data.polls} cloud={cloud} />
      </div>

      <Explore namespaces={new Set(data.accounts.flatMap((a) => a.namespaces)).size} />
    </div>
  );
}

// ---------------------------------------------------------------- not connected

const METHODS: Array<{ icon: ReactNode; tone: string; title: string; badge?: string; body: string }> = [
  {
    icon: <CloudUpload />,
    tone: 'text-sky-300 bg-sky-500/10 ring-sky-500/25',
    title: 'Metric streams',
    badge: 'Recommended',
    body: 'Every CloudWatch namespace in near real time through Data Firehose, in JSON or OpenTelemetry format, with percentiles when you want them.',
  },
  {
    icon: <ScrollText />,
    tone: 'text-emerald-300 bg-emerald-500/10 ring-emerald-500/25',
    title: 'CloudWatch Logs',
    body: 'Subscription filters ship log groups through Firehose. Lambda REPORT lines become enhanced metrics (cold starts, timeouts, cost) and VPC flow logs and CloudTrail are parsed.',
  },
  {
    icon: <BellRing />,
    tone: 'text-amber-300 bg-amber-500/10 ring-amber-500/25',
    title: 'Alarms → paging',
    body: 'An SNS topic posts alarm state changes to a service’s CloudWatch integration: ALARM opens an alert that pages on-call, OK resolves it.',
  },
  {
    icon: <Workflow />,
    tone: 'text-violet-300 bg-violet-500/10 ring-violet-500/25',
    title: 'EventBridge',
    body: 'ECS and CodeDeploy deployments, AWS Health notices and CloudTrail write calls land on your event timeline next to the metrics they affect.',
  },
  {
    icon: <ShieldCheck />,
    tone: 'text-orange-300 bg-orange-500/10 ring-orange-500/25',
    title: 'Read-only role',
    body: 'Opsvorn assumes a role with an external ID to poll what streams don’t cover, list EC2 instances as hosts and load resource tags.',
  },
];

function Welcome() {
  return (
    <div className="flex flex-col gap-5">
      <Card className="relative overflow-hidden">
        <div className="pointer-events-none absolute -top-28 -right-20 size-80 rounded-full bg-orange-500/10 blur-3xl" />
        <div className="relative flex flex-col gap-6 p-6 lg:flex-row lg:items-center lg:justify-between lg:p-8">
          <div className="max-w-2xl">
            <h3 className="text-lg font-semibold tracking-tight text-zinc-50">Connect your AWS accounts</h3>
            <p className="mt-2 text-[13px] leading-relaxed text-zinc-400">
              One CloudFormation stack per region (or the Terraform module, or a shell script) streams CloudWatch metrics and logs to Opsvorn, routes alarms to your on-call
              services and forwards deploys and AWS Health events. Nothing to run in your VPC, and no long-lived keys: the optional polling role is read-only and
              locked to an external ID.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              <ButtonLink to={`${AWS_BASE}/setup`} variant="primary" icon={<Rocket />}>
                Start setup
              </ButtonLink>
              <ButtonLink to={`${AWS_BASE}/accounts`} icon={<KeyRound />}>
                Add an existing role
              </ButtonLink>
            </div>
          </div>
          <ol className="grid shrink-0 gap-2.5 text-xs text-zinc-400 lg:w-72">
            {['Choose what to collect', 'Create an ingest key', 'Deploy the stack in each region', 'Watch the data arrive'].map((s, i) => (
              <li key={s} className="flex items-center gap-2.5">
                <span className="flex size-5 items-center justify-center rounded-full bg-zinc-800 text-[11px] font-semibold text-zinc-300">{i + 1}</span>
                {s}
              </li>
            ))}
          </ol>
        </div>
      </Card>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        {METHODS.map((m) => (
          <Card key={m.title} className="flex flex-col p-4">
            <div className="flex items-center justify-between gap-2">
              <span className={clsx('flex size-8 items-center justify-center rounded-lg ring-1 ring-inset [&_svg]:size-4', m.tone)}>{m.icon}</span>
              {m.badge && <Badge tone="accent">{m.badge}</Badge>}
            </div>
            <h4 className="mt-3 text-[13px] font-semibold text-zinc-100">{m.title}</h4>
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-500">{m.body}</p>
          </Card>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- accounts

interface AccountRow {
  key: string;
  awsAccountId: string | null;
  cloud: CloudAccount[];
  activity: AwsAccountActivity | null;
  polls: AwsPollSummary[];
  regions: string[];
}

/** The AWS account a cloud account polls (from its last poll, external id or role ARN). */
export function cloudAwsAccountId(c: CloudAccount, polls: AwsPollSummary[]): string | null {
  const polled = polls.find((p) => p.cloudAccountId === c.id)?.awsAccountId;
  if (polled) return polled;
  if (c.externalId && /^\d{12}$/.test(c.externalId)) return c.externalId;
  const roleArn = typeof c.config.roleArn === 'string' ? c.config.roleArn : null;
  return (roleArn && parseArn(roleArn)?.account) || null;
}

function accountRows(activity: AwsAccountActivity[], polls: AwsPollSummary[], cloud: CloudAccount[]): AccountRow[] {
  const rows = new Map<string, AccountRow>();
  const row = (awsAccountId: string | null, key: string) => {
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { key, awsAccountId, cloud: [], activity: null, polls: [], regions: [] }));
    return r;
  };
  for (const a of activity) row(a.awsAccountId === 'unknown' ? null : a.awsAccountId, a.awsAccountId).activity = a;
  for (const c of cloud) {
    const id = cloudAwsAccountId(c, polls);
    const r = row(id, id ?? `cloud:${c.id}`);
    r.cloud.push(c);
    const poll = polls.find((p) => p.cloudAccountId === c.id);
    if (poll) r.polls.push(poll);
  }
  for (const r of rows.values()) {
    const regions = new Set([...(r.activity?.regions ?? []), ...r.polls.flatMap((p) => p.regions.map((x) => x.region))]);
    for (const c of r.cloud) for (const x of Array.isArray(c.config.regions) ? c.config.regions : []) if (typeof x === 'string') regions.add(x);
    r.regions = [...regions].sort();
  }
  return [...rows.values()].sort((a, b) => lastActivity(b) - lastActivity(a) || (a.awsAccountId ?? '~').localeCompare(b.awsAccountId ?? '~'));
}

function lastActivity(r: AccountRow): number {
  const times = [r.activity?.metrics.lastAt, r.activity?.logs.lastAt, r.activity?.events.lastAt, r.activity?.alarms.lastAt, ...r.polls.map((p) => p.at)];
  return Math.max(0, ...times.map((t) => (t ? Date.parse(t) : 0)));
}

function AccountRowView({ row }: { row: AccountRow }) {
  const name = row.cloud[0]?.name ?? (row.awsAccountId ? 'AWS account' : 'Unattributed');
  const error = row.activity?.lastError ?? row.cloud.find((c) => c.lastError)?.lastError ?? null;
  const polledMetrics = row.polls.reduce((n, p) => n + p.regions.reduce((m, x) => m + x.metrics, 0), 0);
  const lastPoll = row.polls.map((p) => p.at).sort().at(-1) ?? null;
  return (
    <TR>
      <TD className="max-w-72">
        <div className="truncate font-medium text-zinc-100">{name}</div>
        <div className="font-mono text-[11px] text-zinc-500">{row.awsAccountId ?? 'no account id in the payload'}</div>
        {error && (
          <div className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-rose-300" title={error}>
            <TriangleAlert className="size-3 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
        )}
      </TD>
      <TD>
        <RegionBadges regions={row.regions} max={3} />
      </TD>
      <TD>
        {row.activity?.metrics.lastAt || !polledMetrics ? (
          <SignalCell signal={row.activity?.metrics} />
        ) : (
          <SignalCell signal={{ count: polledMetrics, lastAt: lastPoll }} unit="polled" />
        )}
      </TD>
      <TD>
        <SignalCell signal={row.activity?.logs} />
      </TD>
      <TD>
        <SignalCell signal={row.activity?.events} />
      </TD>
      <TD>
        <SignalCell signal={row.activity?.alarms} />
      </TD>
      <TD>
        {row.cloud.length ? (
          <div className="flex flex-col items-start gap-1">
            <AccountStatusBadge status={row.cloud[0]!.status} />
            {row.cloud[0]!.config.polling === false ? (
              <span className="text-[11px] text-zinc-500">push only</span>
            ) : (
              <RelativeTime value={row.cloud[0]!.lastPolledAt} fallback="not polled yet" className="text-[11px] text-zinc-500" />
            )}
          </div>
        ) : (
          <span className="text-xs text-zinc-600">Not added</span>
        )}
      </TD>
    </TR>
  );
}

function SignalCell({ signal, unit }: { signal: AwsSignalActivity | undefined; unit?: string }) {
  if (!signal?.lastAt) return <span className="text-xs text-zinc-600">—</span>;
  const live = fresh(signal.lastAt);
  return (
    <div className="flex flex-col">
      <span className="flex items-center gap-1.5 text-xs text-zinc-200">
        <span className={clsx('size-1.5 shrink-0 rounded-full', live ? 'bg-emerald-400' : 'bg-zinc-600')} />
        <RelativeTime value={signal.lastAt} />
      </span>
      <span className="tabular pl-3 text-[11px] text-zinc-500">
        {formatCompact(signal.count)}
        {unit ? ` ${unit}` : ''}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- delivery & polling

function Delivery({
  firehose,
  subscriptions,
  events,
}: {
  firehose: { lastRequestAt: string | null; requests: number; lastError: string | null };
  subscriptions: AwsSnsSubscription[];
  events: AwsSignalActivity;
}) {
  return (
    <SectionCard title="Delivery" icon={<CloudUpload />} description="The AWS services pushing to Opsvorn.">
      <DescriptionList
        items={[
          [
            'Data Firehose',
            firehose.lastRequestAt ? (
              <span>
                <RelativeTime value={firehose.lastRequestAt} /> <span className="text-zinc-500">· {pluralize(firehose.requests, 'request')}</span>
              </span>
            ) : (
              <span className="text-zinc-500">No request yet</span>
            ),
          ],
          firehose.lastError ? ['Last error', <span className="text-rose-300">{firehose.lastError}</span>] : null,
          ['EventBridge', events.lastAt ? <RelativeTime value={events.lastAt} /> : <span className="text-zinc-500">No event yet</span>],
        ]}
      />
      <div className="mt-4 border-t border-zinc-800/70 pt-3">
        <div className="mb-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Alarm topics (SNS)</div>
        {subscriptions.length ? (
          <ul className="flex flex-col divide-y divide-zinc-800/60">
            {subscriptions.slice(0, 6).map((s) => (
              <li key={`${s.topicArn}|${s.at}`} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div className="truncate font-mono text-xs text-zinc-200" title={s.topicArn}>
                    {parseArn(s.topicArn)?.resource ?? s.topicArn}
                  </div>
                  <div className="text-[11px] text-zinc-500">
                    {[s.region && awsRegionName(s.region), s.awsAccountId].filter(Boolean).join(' · ') || 'Unknown region'}
                  </div>
                  {s.error && <div className="mt-0.5 text-[11px] break-words text-rose-300">{s.error}</div>}
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <Badge tone={s.status === 'confirmed' ? 'emerald' : s.status === 'failed' ? 'rose' : 'slate'}>{s.status}</Badge>
                  <RelativeTime value={s.at} className="text-[11px] text-zinc-500" />
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs leading-relaxed text-zinc-500">
            No SNS topic has subscribed yet. Alarms reach Opsvorn once a topic confirms its subscription to a service’s CloudWatch integration URL; the stack does this
            for you.
          </p>
        )}
      </div>
    </SectionCard>
  );
}

function Polling({ polls, cloud }: { polls: AwsPollSummary[]; cloud: CloudAccount[] }) {
  const polled = cloud.filter((c) => c.config.polling !== false);
  return (
    <SectionCard
      title="Polling"
      icon={<ShieldCheck />}
      description="What the read-only role found on the last poll of each account."
      actions={
        polled.length ? (
          <ButtonLink to={`${AWS_BASE}/accounts`} size="sm" variant="ghost" icon={<ArrowRight />}>
            Accounts
          </ButtonLink>
        ) : undefined
      }
    >
      {polls.length ? (
        <div className="flex flex-col gap-4">
          {polls.map((p) => {
            const account = cloud.find((c) => c.id === p.cloudAccountId);
            const metrics = p.regions.reduce((n, r) => n + r.metrics, 0);
            const instances = p.regions.reduce<number | null>((n, r) => (r.instances === null ? n : (n ?? 0) + r.instances), null);
            const errors = p.regions.flatMap((r) => r.errors.map((e) => `${r.region}: ${e}`));
            return (
              <div key={p.cloudAccountId} className="flex flex-col gap-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    <span className="text-[13px] font-medium text-zinc-100">{account?.name ?? 'Deleted account'}</span>
                    {p.awsAccountId && <span className="ml-2 font-mono text-[11px] text-zinc-500">{p.awsAccountId}</span>}
                  </div>
                  <RelativeTime value={p.at} className="text-[11px] text-zinc-500" />
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <MiniStat label="Metrics polled" value={formatNumber(metrics)} />
                  <MiniStat label="EC2 hosts" value={instances === null ? '—' : formatNumber(instances)} />
                  <MiniStat label="GetMetricData / mo" value={formatUsd(p.monthlyCostUsd)} />
                </div>
                {p.regions.some((r) => r.streamed.length) && (
                  <p className="text-[11px] text-zinc-500">
                    Left to metric streams: {[...new Set(p.regions.flatMap((r) => r.streamed))].map((n) => n.replace(/^AWS\//, '')).join(', ')}
                  </p>
                )}
                {p.regions.some((r) => r.truncated) && (
                  <p className="text-[11px] text-amber-300">
                    {formatNumber(p.regions.reduce((n, r) => n + r.truncated, 0))} metrics skipped by the account’s metric limit.
                  </p>
                )}
                {errors.slice(0, 3).map((e) => (
                  <p key={e} className="flex items-start gap-1 text-[11px] break-words text-rose-300">
                    <TriangleAlert className="mt-px size-3 shrink-0" />
                    {e}
                  </p>
                ))}
              </div>
            );
          })}
        </div>
      ) : polled.length ? (
        <EmptyState compact icon={<ShieldCheck />} title="Waiting for the first poll" description="Accounts are polled every few minutes once added; use Poll now on the Accounts tab to start right away." />
      ) : (
        <EmptyState
          compact
          icon={<ShieldCheck />}
          title="No account is polled"
          description="Add the read-only role to poll what metric streams don’t cover, list EC2 instances as hosts and load resource tags."
          action={
            <ButtonLink to={`${AWS_BASE}/setup`} size="sm" icon={<Rocket />}>
              Set up a role
            </ButtonLink>
          }
        />
      )}
    </SectionCard>
  );
}

function MiniStat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-2.5 py-2">
      <div className="truncate text-[11px] text-zinc-500">{label}</div>
      <div className="tabular mt-0.5 text-sm font-semibold text-zinc-100">{value}</div>
    </div>
  );
}

function Explore({ namespaces }: { namespaces: number }) {
  const links: Array<{ to: string; icon: ReactNode; title: string; sub: string }> = [
    { to: `${AWS_BASE}/metrics`, icon: <ChartLine />, title: 'CloudWatch namespaces', sub: namespaces ? `${pluralize(namespaces, 'namespace')} streaming` : 'Metrics by service' },
    { to: `${AWS_BASE}/lambda`, icon: <SquareFunction />, title: 'Lambda functions', sub: 'Invocations, errors, cold starts, cost' },
    { to: `/infrastructure?q=${encodeURIComponent('source:aws')}`, icon: <Server />, title: 'EC2 hosts', sub: 'Instances found by the polling role' },
    { to: `/logs?q=${encodeURIComponent(formatSearchTerm('source', 'lambda'))}`, icon: <ScrollText />, title: 'Lambda logs', sub: 'From CloudWatch Logs subscriptions' },
  ];
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {links.map((l) => (
        <Link
          key={l.title}
          to={l.to}
          className="group flex items-center gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-3.5 transition-colors hover:border-zinc-700 hover:bg-zinc-900/70"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-800/80 text-zinc-300 [&_svg]:size-4">{l.icon}</span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-medium text-zinc-100">{l.title}</span>
            <span className="block truncate text-[11px] text-zinc-500">{l.sub}</span>
          </span>
          <ArrowRight className="size-3.5 text-zinc-600 transition-transform group-hover:translate-x-0.5 group-hover:text-zinc-400" />
        </Link>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- helpers

function fresh(at: string | null | undefined): boolean {
  return Boolean(at && Date.now() - Date.parse(at) < FRESH_MS);
}

function sumSignal(list: AwsSignalActivity[]): AwsSignalActivity {
  let count = 0;
  let lastAt: string | null = null;
  for (const s of list) {
    count += s.count;
    if (s.lastAt && (!lastAt || s.lastAt > lastAt)) lastAt = s.lastAt;
  }
  return { count, lastAt };
}

function LastSeen({ at }: { at: string | null }) {
  return at ? (
    <span>
      Last <RelativeTime value={at} />
    </span>
  ) : (
    <span>None since the server started</span>
  );
}
