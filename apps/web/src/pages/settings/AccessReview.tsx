// Access review: a point-in-time snapshot of who can get in and how, for periodic (SOC 2 / ISO 27001) reviews.
import { useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Activity, ArrowRight, Download, KeyRound, LogIn, MonitorSmartphone, RefreshCw, ShieldCheck, UserCheck, Users as UsersIcon, UsersRound } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { errorMessage } from '../../lib/api';
import { formatCompact, formatDate, formatDateTime, formatNumber, pluralize } from '../../lib/format';
import { toast } from '../../lib/toast';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { ErrorState, LoadingState, RelativeTime, SectionCard, Stat } from '../../components/data';
import { Button } from '../../components/ui';
import { usersApi, type Member } from '../users/api';
import { useAccessReview, type AccessReview } from './api';

const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : 0);

/** Audit days are UTC dates; noon keeps them on the same calendar day in every time zone. */
const shortDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

const ROLE_ROWS: Array<[string, string, string]> = [
  ['owner', 'Owner', 'bg-violet-400'],
  ['admin', 'Admin', 'bg-sky-400'],
  ['responder', 'Responder', 'bg-emerald-400'],
  ['viewer', 'Viewer', 'bg-zinc-400'],
  ['custom', 'Custom role', 'bg-amber-400'],
];

const SOURCE_ROWS: Array<[string, string, string]> = [
  ['local', 'Invited or added by hand', 'bg-zinc-400'],
  ['sso', 'Created at single sign-on', 'bg-sky-400'],
  ['scim', 'Provisioned by SCIM', 'bg-emerald-400'],
];

function BarList({ rows, total }: { rows: Array<{ key: string; label: string; value: number; color: string }>; total: number }) {
  return (
    <div className="flex flex-col gap-2.5">
      {rows.map((r) => (
        <div key={r.key} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2 text-xs">
            <span className="text-zinc-300">{r.label}</span>
            <span className="tabular text-zinc-400">
              <span className="font-medium text-zinc-100">{formatNumber(r.value)}</span>
              <span className="ml-1.5 inline-block w-9 text-right text-zinc-500">{pct(r.value, total)}%</span>
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800/80">
            <div className={clsx('h-full rounded-full', r.color)} style={{ width: `${total ? Math.max((r.value / total) * 100, r.value ? 2 : 0) : 0}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function Check({ label, value, tone = 'neutral', hint, to }: { label: string; value: number; tone?: 'neutral' | 'good' | 'warn' | 'bad'; hint?: string; to?: string }) {
  const flagged = value > 0 && (tone === 'warn' || tone === 'bad');
  const body = (
    <>
      <span
        className={clsx(
          'size-1.5 shrink-0 rounded-full',
          !flagged ? (tone === 'good' && value > 0 ? 'bg-emerald-400' : 'bg-zinc-600') : tone === 'bad' ? 'bg-rose-400' : 'bg-amber-400',
        )}
      />
      <span className="min-w-0 flex-1">
        <span className="text-[13px] text-zinc-300">{label}</span>
        {hint && <span className="block text-[11px] text-zinc-500">{hint}</span>}
      </span>
      <span className={clsx('tabular text-[13px] font-semibold', flagged ? (tone === 'bad' ? 'text-rose-300' : 'text-amber-300') : 'text-zinc-100')}>{formatNumber(value)}</span>
    </>
  );
  return to && flagged ? (
    <Link to={to} className="focus-ring -mx-2 flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-zinc-800/50">
      {body}
    </Link>
  ) : (
    <div className="flex items-center gap-2.5 py-1.5">{body}</div>
  );
}

function AuditChart({ days }: { days: AccessReview['audit']['days'] }) {
  return (
    <div className="h-40">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={days} barCategoryGap="22%" margin={{ top: 4, right: 4, left: -16, bottom: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="day" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={24} tickFormatter={shortDay} />
          <YAxis {...AXIS_PROPS} width={40} allowDecimals={false} tickFormatter={(v: number) => formatCompact(v)} />
          <Tooltip
            cursor={{ fill: 'rgba(255,255,255,0.04)' }}
            content={(p) => <ChartTooltip props={p} format={(v) => pluralize(v, 'event')} title={(label) => formatDate(`${String(label)}T12:00:00Z`)} />}
          />
          <Bar dataKey="count" name="Audit events" fill="#818cf8" fillOpacity={0.8} radius={[2, 2, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"` : s;
};

function membersCsv(members: Member[]): string {
  const header = ['Name', 'Email', 'Type', 'Role', 'Custom role', 'Status', 'Source', 'Two-factor', 'Password', 'Teams', 'Last sign-in', 'Created'];
  const lines = members.map((m) =>
    [
      m.name,
      m.email,
      m.kind === 'service' ? 'Service account' : 'Person',
      m.role,
      m.customRoleName ?? '',
      m.deactivatedAt ? 'Deactivated' : 'Active',
      m.source,
      m.kind === 'service' ? '' : m.mfaEnabled ? 'Yes' : 'No',
      m.kind === 'service' ? '' : m.hasPassword ? 'Yes' : 'No',
      m.teams.map((t) => t.name).join('; '),
      m.lastLoginAt ?? '',
      m.createdAt,
    ]
      .map(csvCell)
      .join(','),
  );
  return [header.join(','), ...lines].join('\r\n') + '\r\n';
}

function download(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ExportButton() {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      icon={<Download />}
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const members = await usersApi.directory();
          download(`opsvorn-access-review-${new Date().toISOString().slice(0, 10)}.csv`, membersCsv(members));
          toast.success(`Exported ${pluralize(members.length, 'account')}`);
        } catch (err) {
          toast.error(errorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      Export members
    </Button>
  );
}

function Card({ title, icon, actions, children }: { title: string; icon: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <SectionCard title={title} icon={icon} actions={actions}>
      {children}
    </SectionCard>
  );
}

const linkCls = 'inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100 [&_svg]:size-3.5';

function Review({ r }: { r: AccessReview }) {
  const s = r.seats;
  const k = r.apiKeys;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 2xl:grid-cols-6">
        <Stat label="Seats" icon={<UsersIcon />} value={formatNumber(s.total)} sub={`${pluralize(s.people, 'person', 'people')} · ${pluralize(s.serviceAccounts, 'service account')}`} to="/users" />
        <Stat label="Signed in, last 30 days" icon={<UserCheck />} value={`${pct(s.activeLast30d, s.people)}%`} sub={`${s.activeLast30d} of ${pluralize(s.people, 'person', 'people')}`} tone={s.people && s.activeLast30d < s.people / 2 ? 'amber' : 'neutral'} />
        <Stat
          label="Two-factor"
          icon={<ShieldCheck />}
          value={`${pct(s.mfaEnabled, s.people)}%`}
          sub={`${s.mfaEnabled} of ${pluralize(s.people, 'person', 'people')} use an authenticator`}
          tone={s.people && s.mfaEnabled >= s.people ? 'emerald' : 'neutral'}
          to="/settings?tab=authentication"
        />
        <Stat label="Single sign-on" icon={<LogIn />} value={`${pct(s.ssoLinked, s.people)}%`} sub={`${pluralize(s.ssoLinked, 'linked account')}`} to="/settings?tab=authentication" />
        <Stat label="Active sessions" icon={<MonitorSmartphone />} value={formatNumber(r.sessions.active)} sub={`${pluralize(r.sessions.people, 'person', 'people')} signed in`} />
        <Stat label="Teams" icon={<UsersRound />} value={formatNumber(r.teams.total)} sub={r.teams.scim ? `${r.teams.scim} from SCIM` : r.teams.empty ? `${r.teams.empty} empty` : 'All have members'} to="/users?tab=teams" />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card title="Members by role" icon={<UsersIcon />} actions={<Link to="/users" className={linkCls}>Members <ArrowRight /></Link>}>
          <BarList total={s.people} rows={ROLE_ROWS.filter(([key]) => key !== 'custom' || s.byRole.custom).map(([key, label, color]) => ({ key, label, color, value: s.byRole[key] ?? 0 }))} />
          {s.deactivated > 0 && <p className="mt-3 text-[11px] text-zinc-500">Plus {pluralize(s.deactivated, 'deactivated account')}, which cannot sign in.</p>}
        </Card>
        <Card title="How members joined" icon={<UserCheck />}>
          <BarList total={s.people} rows={SOURCE_ROWS.map(([key, label, color]) => ({ key, label, color, value: s.bySource[key] ?? 0 }))} />
        </Card>
        <Card title="Sessions" icon={<MonitorSmartphone />}>
          <div className="flex flex-col divide-y divide-zinc-800/60">
            <Check label="Active sessions" value={r.sessions.active} />
            <Check label="Through single sign-on" value={r.sessions.sso} tone="good" />
            <Check label="Verified with two-factor" value={r.sessions.mfa} tone="good" />
            <Check label="Without SSO or two-factor" value={r.sessions.weak} tone="warn" hint="Password-only sign-ins" />
          </div>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]">
        <Card title="API key hygiene" icon={<KeyRound />} actions={<Link to="/users?tab=api-keys" className={linkCls}>API keys <ArrowRight /></Link>}>
          <div className="flex flex-col divide-y divide-zinc-800/60">
            <Check label="Keys" value={k.total} hint={`${k.serviceAccount} on service accounts · ${k.team} owned by teams`} />
            <Check label="Limited to some permissions" value={k.scoped} tone="good" />
            <Check label="Limited to IP ranges" value={k.ipRestricted} tone="good" />
            <Check label="Expiring in 14 days" value={k.expiringSoon} tone="warn" to="/users?tab=api-keys" />
            <Check label="Expired" value={k.expired} tone="bad" hint="Revoke them to tidy up" to="/users?tab=api-keys" />
            <Check label="Not used in 30 days" value={k.unused30d} tone="warn" hint="Candidates for revocation" to="/users?tab=api-keys" />
          </div>
        </Card>
        <Card
          title="Audit activity"
          icon={<Activity />}
          actions={
            <Link to="/audit" className={linkCls}>
              {formatNumber(r.audit.total)} events kept <ArrowRight />
            </Link>
          }
        >
          <AuditChart days={r.audit.days} />
        </Card>
      </div>
    </div>
  );
}

export function AccessReviewTab() {
  const q = useAccessReview();
  const qc = useQueryClient();
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-zinc-500">
          {q.data ? (
            <>
              Snapshot from <span title={formatDateTime(q.data.generatedAt)}><RelativeTime value={q.data.generatedAt} /></span>. Export the member list as evidence for SOC 2 and ISO 27001 access reviews.
            </>
          ) : (
            'Who can sign in, how, and with which keys.'
          )}
        </p>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className={clsx(q.isFetching && 'animate-spin')} />}
            onClick={() => void qc.invalidateQueries({ queryKey: ['access-review'] })}
            disabled={q.isFetching}
          >
            Refresh
          </Button>
          <ExportButton />
        </div>
      </div>
      {q.isLoading ? <LoadingState className="py-16" /> : q.error || !q.data ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : <Review r={q.data} />}
    </div>
  );
}
