// Building blocks of the Google Cloud and Azure pages (Azure imports them from ../gcp/parts).
import type { CloudAccount, CloudAccountCheck, CloudAccountInput, CloudAccountProvider, CloudAccountUpdate } from '@shared/cloud';
import type { CloudCostEstimate, CloudCounter, CloudPushEndpointStats, CloudRecentAlert, CloudRecentChange } from '@shared/gcp';
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  ArrowUpRight,
  Check,
  CircleCheck,
  CirclePause,
  CircleX,
  Clock,
  ExternalLink,
  FlaskConical,
  Info,
  KeyRound,
  MoreHorizontal,
  Pencil,
  Plug,
  Power,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CopyField, EmptyState, RelativeTime, Table, TD, TH, THead, TR } from '../../../../components/data';
import { Input, Select } from '../../../../components/form';
import { Menu } from '../../../../components/overlay';
import { TimeseriesChart } from '../../../../components/timeseries';
import { Badge, Button, Card, IconButton, Spinner } from '../../../../components/ui';
import { api, http } from '../../../../lib/api';
import { useCan } from '../../../../lib/auth';
import { confirmDialog } from '../../../../lib/confirm';
import { formatCompact, formatInterval, formatNumber, formatPct, pluralize } from '../../../../lib/format';
import { useAction, useService, useServices } from '../../../../lib/hooks';
import { toast } from '../../../../lib/toast';
import type { IntegrationType } from '../../../../lib/types';
import { useMetricNames, useMetricQuery } from '../../../metrics/api';
import { commonUnit, useChartScale } from '../../../metrics/parts';
import { explorerLink } from '../../../metrics/state';
import { intakeApi, useIngestKeys, useTelemetrySetup } from '../../api';
import { StepNumber } from '../../parts';
import { cloudApi } from '../api';

// ---------------------------------------------------------------- layout

export function Step({ n, title, done, last, aside, children }: { n: number; title: ReactNode; done?: boolean; last?: boolean; aside?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex gap-3.5">
      <div className="flex flex-col items-center">
        <StepNumber n={n} done={done} />
        {!last && <div className="mt-1.5 w-px flex-1 bg-zinc-800" />}
      </div>
      <div className={clsx('min-w-0 flex-1', !last && 'pb-7')}>
        <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {aside}
        </div>
        <div className="mt-2.5">{children}</div>
      </div>
    </div>
  );
}

export function Callout({ tone = 'info', children, className }: { tone?: 'info' | 'warn' | 'success' | 'error'; children: ReactNode; className?: string }) {
  const styles = {
    info: 'border-zinc-800 bg-zinc-900/60 text-zinc-400',
    warn: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
    success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200',
    error: 'border-rose-500/30 bg-rose-500/10 text-rose-200',
  };
  const icons = { info: <Info />, warn: <TriangleAlert />, success: <CircleCheck />, error: <TriangleAlert /> };
  return (
    <div className={clsx('flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed', styles[tone], className)}>
      <span className="mt-px shrink-0 [&_svg]:size-3.5">{icons[tone]}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** A headed panel without the card chrome, for the overview's two-column rows. */
export function Panel({ title, description, actions, children, className }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Card className={clsx('flex min-w-0 flex-col', className)}>
      <div className="flex items-start justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {description && <p className="mt-0.5 text-xs text-zinc-500">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
      </div>
      <div className="min-w-0 flex-1">{children}</div>
    </Card>
  );
}

// ---------------------------------------------------------------- wizard inputs

export type CloudSignal = 'logs' | 'events' | 'alerts' | 'metrics';

export interface SignalOption {
  value: CloudSignal;
  label: string;
  description: string;
  icon: ReactNode;
}

/** Toggle cards for the kinds of data the wizard sets up. */
export function SignalPicker({ options, value, onChange }: { options: SignalOption[]; value: CloudSignal[]; onChange: (v: CloudSignal[]) => void }) {
  const toggle = (s: CloudSignal) => onChange(value.includes(s) ? value.filter((v) => v !== s) : [...value, s]);
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {options.map((o) => {
        const on = value.includes(o.value);
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={on}
            onClick={() => toggle(o.value)}
            className={clsx(
              'focus-ring flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors',
              on ? 'border-accent-500/50 bg-accent-500/10' : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700',
            )}
          >
            <span className={clsx('mt-0.5 shrink-0 [&_svg]:size-4', on ? 'text-accent-300' : 'text-zinc-500')}>{o.icon}</span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium text-zinc-100">{o.label}</span>
              <span className="mt-0.5 block text-xs leading-relaxed text-zinc-500">{o.description}</span>
            </span>
            <span
              className={clsx(
                'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border [&_svg]:size-3',
                on ? 'border-accent-500 bg-accent-600 text-white' : 'border-zinc-700 bg-zinc-900',
              )}
            >
              {on && <Check />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Checkboxes in a responsive grid (metric services, resource types). */
export function CheckboxGrid({
  options,
  value,
  onChange,
}: {
  options: Array<{ value: string; label: string; hint?: string }>;
  value: string[];
  onChange: (v: string[]) => void;
}) {
  const all = options.every((o) => value.includes(o.value));
  return (
    <div className="flex flex-col gap-2">
      <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2">
        {options.map((o) => {
          const on = value.includes(o.value);
          return (
            <label key={o.value} className="flex min-w-0 cursor-pointer items-start gap-2 py-0.5 select-none">
              <input
                type="checkbox"
                checked={on}
                onChange={() => onChange(on ? value.filter((v) => v !== o.value) : [...value, o.value])}
                className="focus-ring mt-0.5 size-3.5 shrink-0 cursor-pointer rounded border-zinc-600 bg-zinc-900 accent-[var(--color-accent-500)]"
              />
              <span className="min-w-0">
                <span className="block text-[13px] text-zinc-200">{o.label}</span>
                {o.hint && <span className="block truncate font-mono text-[11px] text-zinc-500">{o.hint}</span>}
              </span>
            </label>
          );
        })}
      </div>
      <button
        type="button"
        className="w-fit cursor-pointer text-xs text-accent-300 hover:text-accent-200"
        onClick={() => onChange(all ? [] : [...new Set([...value, ...options.map((o) => o.value)])])}
      >
        {all ? 'Clear all' : 'Select all'}
      </button>
    </div>
  );
}

/** Opsvorn's public base URL, without a trailing slash: where the clouds push to. */
export function usePushBase(): string {
  const base = useTelemetrySetup().data?.baseUrl;
  return (base || window.location.origin).replace(/\/+$/, '');
}

/** Single-quotes a value for a POSIX shell. */
export { sq } from './shell';

export const KEY_PLACEHOLDER = 'YOUR_INGEST_KEY';
const KEY_RE = /^[A-Za-z0-9_-]{8,200}$/;

/** Creates an ingest key (admins) or takes a pasted one; reports the token, or '' when none. */
export function IngestKeyPicker({ value, onChange, defaultName }: { value: string; onChange: (token: string) => void; defaultName: string }) {
  const isAdmin = useCan('admin');
  const keys = useIngestKeys(isAdmin);
  const [mode, setMode] = useState<'create' | 'paste'>(isAdmin ? 'create' : 'paste');
  const [name, setName] = useState(defaultName);
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [draft, setDraft] = useState(value);
  const create = useAction(() => intakeApi.createIngestKey(name.trim()), {
    invalidate: ['ingest-keys'],
    success: (r) => `Ingest key “${r.key.name}” created`,
    onSuccess: (r) => {
      setCreated({ name: r.key.name, token: r.token });
      onChange(r.token);
    },
  });

  if (created && value === created.token) {
    return (
      <div className="flex flex-col gap-2.5">
        <Callout tone="warn">
          Copy the <strong className="font-semibold">{created.name}</strong> key now: it is shown only once. It has been filled into the commands below.
        </Callout>
        <CopyField value={created.token} />
      </div>
    );
  }
  const pasted = draft.trim();
  const invalid = pasted !== '' && !KEY_RE.test(pasted);
  return (
    <div className="flex flex-col gap-2.5">
      {isAdmin && (
        <div className="flex flex-wrap gap-2">
          <ModeButton active={mode === 'create'} onClick={() => setMode('create')}>
            Create a key
          </ModeButton>
          <ModeButton active={mode === 'paste'} onClick={() => setMode('paste')}>
            Use a key I have
          </ModeButton>
        </div>
      )}
      {mode === 'create' && isAdmin ? (
        <form
          className="flex flex-col gap-2 sm:flex-row sm:items-center"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
        >
          <Input aria-label="Key name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} className="sm:max-w-xs" />
          <Button type="submit" variant="primary" icon={<KeyRound />} loading={create.isPending} disabled={!name.trim()}>
            Create ingest key
          </Button>
        </form>
      ) : (
        <div className="flex flex-col gap-1.5">
          <Input
            aria-label="Ingest key"
            mono
            value={draft}
            placeholder="vgi_…"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              setDraft(e.target.value);
              const t = e.target.value.trim();
              onChange(KEY_RE.test(t) ? t : '');
            }}
            className="sm:max-w-md"
          />
          {invalid ? (
            <p className="text-xs text-rose-300">That doesn&apos;t look like an ingest key: they start with vgi_ and contain only letters, digits, - and _.</p>
          ) : (
            <p className="text-xs text-zinc-500">
              {isAdmin ? (
                <>
                  Keys are shown only when created.
                  {keys.data && keys.data.length > 0 && <> You have {pluralize(keys.data.length, 'key')}: {keys.data.map((k) => `${k.name} (${k.prefix}…)`).slice(0, 3).join(', ')}{keys.data.length > 3 ? ', …' : ''}.</>}{' '}
                  <Link to="/data-sources/keys" className="text-accent-300 hover:text-accent-200">
                    Manage keys
                  </Link>
                </>
              ) : (
                'Ingest keys are created by admins on Data sources › Ingest keys. Paste the one you were given.'
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function ModeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={clsx(
        'focus-ring h-7 cursor-pointer rounded-md border px-2.5 text-xs font-medium transition-colors',
        active ? 'border-accent-500/50 bg-accent-500/10 text-accent-200' : 'border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
      )}
    >
      {children}
    </button>
  );
}

/** Picks the service to page and its integration URL of `type`, creating the integration when needed. */
export function IntegrationUrlPicker({
  type,
  integrationName,
  value,
  onChange,
}: {
  type: Extract<IntegrationType, 'gcp-monitoring' | 'azure-monitor'>;
  integrationName: string;
  value: string;
  onChange: (url: string) => void;
}) {
  const isAdmin = useCan('admin');
  const services = useServices();
  const [serviceId, setServiceId] = useState('');
  const service = useService(serviceId || undefined);
  const keys = useMemo(() => (service.data?.integrationKeys ?? []).filter((k) => k.type === type), [service.data, type]);
  const create = useAction(() => api.createIntegrationKey(serviceId, { name: integrationName, type }), {
    invalidate: [['service', serviceId], 'services'],
    success: (k) => `Integration “${k.name}” added to ${service.data?.name ?? 'the service'}`,
    onSuccess: (k) => k.url && onChange(k.url),
  });

  // Pick the service's first integration of this type when the service changes.
  useEffect(() => {
    if (!service.data || service.data.id !== serviceId) return;
    if (keys.some((k) => k.url === value)) return;
    const next = keys.find((k) => k.url)?.url ?? '';
    if (next !== value) onChange(next);
  }, [service.data, serviceId, keys, value, onChange]);

  const list = services.data ?? [];
  return (
    <div className="flex flex-col gap-2.5">
      <Select
        aria-label="Service to page"
        value={serviceId}
        onChange={(e) => setServiceId(e.target.value)}
        placeholder={services.isLoading ? 'Loading services…' : list.length ? 'Choose the service to page…' : 'No services yet'}
        options={list.map((s) => ({ value: s.id, label: s.name }))}
        className="sm:max-w-sm"
      />
      {!list.length && !services.isLoading && (
        <p className="text-xs text-zinc-500">
          Alerts page the on-call of a service.{' '}
          <Link to="/services" className="text-accent-300 hover:text-accent-200">
            Create a service
          </Link>{' '}
          first.
        </p>
      )}
      {serviceId && service.isLoading && <Spinner className="size-3.5" />}
      {serviceId && service.data && (
        <>
          {keys.length > 1 && (
            <Select
              aria-label="Integration"
              value={keys.find((k) => k.url === value)?.id ?? ''}
              onChange={(e) => onChange(keys.find((k) => k.id === e.target.value)?.url ?? '')}
              options={keys.map((k) => ({ value: k.id, label: k.name }))}
              className="sm:max-w-sm"
            />
          )}
          {value ? (
            <CopyField value={value} />
          ) : keys.length && !isAdmin ? (
            <p className="text-xs text-zinc-500">Integration URLs are shown to admins only. Ask one for the URL of “{keys[0]!.name}”.</p>
          ) : isAdmin ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button icon={<Plug />} loading={create.isPending} onClick={() => create.mutate()}>
                Add a {integrationName} integration
              </Button>
              <span className="text-xs text-zinc-500">to {service.data.name}</span>
            </div>
          ) : (
            <p className="text-xs text-zinc-500">
              {service.data.name} has no {integrationName} integration yet. Ask an admin to add one on the service&apos;s page.
            </p>
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- overview data

/** In-memory statistics of the provider's pushes and polls (GET /gcp/overview, /azure/overview). */
export function useProviderOverview<T>(provider: Extract<CloudAccountProvider, 'gcp' | 'azure'>) {
  return useQuery({ queryKey: [provider, 'overview'], queryFn: () => http.get<T>(`/${provider}/overview`), refetchInterval: 15_000 });
}

/** Endpoint statistics of `path`, zeros when nothing arrived yet. */
export function endpointStats(endpoints: CloudPushEndpointStats[] | undefined, path: string): CloudPushEndpointStats {
  return endpoints?.find((e) => e.path === path) ?? { path, requests: 0, records: 0, rejected: 0, lastAt: null, lastError: null };
}

/** "1,234 log entries": a count with digit grouping and the singular or plural word. */
export function countOf(n: number, word: string, plural = `${word}s`): string {
  return `${formatNumber(n)} ${n === 1 ? word : plural}`;
}

// ---------------------------------------------------------------- accounts

const STATUS: Record<CloudAccount['status'], { label: string; tone: 'neutral' | 'emerald' | 'rose' | 'slate'; icon: ReactNode }> = {
  pending: { label: 'Pending', tone: 'neutral', icon: <Clock /> },
  ok: { label: 'OK', tone: 'emerald', icon: <CircleCheck /> },
  error: { label: 'Error', tone: 'rose', icon: <CircleX /> },
  disabled: { label: 'Disabled', tone: 'slate', icon: <CirclePause /> },
};

export function StatusBadge({ account }: { account: CloudAccount }) {
  const s = STATUS[account.status];
  return (
    <Badge tone={s.tone} icon={s.icon} title={account.lastError ?? undefined}>
      {s.label}
    </Badge>
  );
}

/** Polled accounts with their status and actions (test, poll now, edit, enable, delete). */
export function AccountTable({
  provider,
  accounts,
  records,
  describe,
  onEdit,
}: {
  provider: Extract<CloudAccountProvider, 'gcp' | 'azure'>;
  accounts: CloudAccount[];
  /** Records collected by each account's last poll (from the overview). */
  records: (a: CloudAccount) => number | null;
  describe: (a: CloudAccount) => ReactNode;
  onEdit: (a: CloudAccount) => void;
}) {
  return (
    <Table>
      <THead>
        <TH>Name</TH>
        <TH>Status</TH>
        <TH>Last poll</TH>
        <TH>Last data</TH>
        <TH className="text-right">Last poll records</TH>
        <TH className="w-0" />
      </THead>
      <tbody>
        {accounts.map((a) => (
          <TR key={a.id}>
            <TD className="max-w-[22rem]">
              <div className="truncate font-medium text-zinc-100">{a.name}</div>
              <div className="mt-0.5 truncate text-xs text-zinc-500">{describe(a)}</div>
            </TD>
            <TD>
              <div className="flex flex-col items-start gap-1">
                <StatusBadge account={a} />
                {a.lastError && (
                  <span className="line-clamp-2 max-w-[20rem] text-[11px] leading-snug text-rose-300/90" title={a.lastError}>
                    {a.lastError}
                  </span>
                )}
              </div>
            </TD>
            <TD className="text-xs text-zinc-400">
              <RelativeTime value={a.lastPolledAt} fallback="Not yet" />
              {a.enabled && a.nextPollAt && (
                <div className="text-[11px] text-zinc-600">
                  next <RelativeTime value={a.nextPollAt} />
                </div>
              )}
            </TD>
            <TD className="text-xs text-zinc-400">
              <RelativeTime value={a.lastDataAt} fallback="None yet" />
            </TD>
            <TD className="tabular text-right text-xs text-zinc-300">{formatNumber(records(a))}</TD>
            <TD>
              <AccountActions provider={provider} account={a} onEdit={() => onEdit(a)} />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function AccountActions({ provider, account, onEdit }: { provider: Extract<CloudAccountProvider, 'gcp' | 'azure'>; account: CloudAccount; onEdit: () => void }) {
  const canPoll = useCan('responder');
  const isAdmin = useCan('admin');
  const invalidate = ['cloud-accounts', [provider, 'overview']];
  const poll = useAction(() => cloudApi.pollNow(account.id), {
    invalidate,
    onSuccess: ({ result }) =>
      result.ok ? toast.success(`Polled ${account.name}`, { description: result.message }) : toast.error(`Polling ${account.name} failed`, { description: result.message }),
  });
  const test = useAction(() => cloudApi.testAccount({ id: account.id }), {
    onSuccess: (r) => (r.ok ? toast.success('The connection works', { description: r.message, duration: 8000 }) : toast.error('The connection failed', { description: r.message, duration: 10_000 })),
  });
  const toggle = useAction(() => cloudApi.updateAccount(account.id, { enabled: !account.enabled }), {
    invalidate,
    success: account.enabled ? `${account.name} paused` : `${account.name} resumed`,
  });
  const remove = useAction(() => cloudApi.deleteAccount(account.id), { invalidate, success: `${account.name} removed` });
  const busy = test.isPending || toggle.isPending || remove.isPending;
  return (
    <div className="flex items-center justify-end gap-1">
      {canPoll && (
        <IconButton label="Poll now" disabled={!account.enabled || poll.isPending} onClick={() => poll.mutate()}>
          <RefreshCw className={clsx(poll.isPending && 'animate-spin')} />
        </IconButton>
      )}
      {isAdmin && (
        <Menu
          trigger={({ toggle: open, open: isOpen }) => (
            <IconButton label="More actions" aria-expanded={isOpen} disabled={busy} onClick={open}>
              {busy ? <Spinner /> : <MoreHorizontal />}
            </IconButton>
          )}
          items={[
            { label: 'Test connection', icon: <FlaskConical />, onClick: () => test.mutate() },
            { label: 'Edit', icon: <Pencil />, onClick: onEdit },
            { label: account.enabled ? 'Pause polling' : 'Resume polling', icon: <Power />, onClick: () => toggle.mutate() },
            'divider',
            {
              label: 'Remove',
              icon: <Trash2 />,
              danger: true,
              onClick: () =>
                void confirmDialog({
                  title: `Remove ${account.name}?`,
                  message: 'Opsvorn stops polling it and forgets its credentials. Data already collected is kept.',
                  confirmLabel: 'Remove',
                  danger: true,
                }).then((ok) => ok && remove.mutate()),
            },
          ]}
        />
      )}
    </div>
  );
}

/** Test and save of the account drawers. */
export function useAccountEditor(provider: Extract<CloudAccountProvider, 'gcp' | 'azure'>, account: CloudAccount | null, onDone: (a: CloudAccount) => void) {
  const [check, setCheck] = useState<CloudAccountCheck | null>(null);
  const test = useAction((input: Partial<CloudAccountInput> & { id?: string }) => cloudApi.testAccount(input), {
    onSuccess: (r) => setCheck(r),
    onError: () => setCheck(null),
  });
  const save = useAction(
    (input: { create: CloudAccountInput } | { update: CloudAccountUpdate }) => ('create' in input ? cloudApi.createAccount(input.create) : cloudApi.updateAccount(account!.id, input.update)),
    {
      invalidate: ['cloud-accounts', [provider, 'overview']],
      success: (a) => (account ? `${a.name} saved` : `${a.name} added: the first poll starts now`),
      onSuccess: (a) => onDone(a),
    },
  );
  return { check, setCheck, test, save };
}

/** Field errors of an account form: wrong values show at once, missing ones only after a try to test or save. */
export function useFieldErrors<K extends string>(wrong: Partial<Record<K, string | null>>, missing: Partial<Record<K, string | null>>) {
  const [tried, setTried] = useState(false);
  const complete = [...Object.values(wrong), ...Object.values(missing)].every((e) => !e);
  return {
    error: (field: K) => wrong[field] ?? (tried ? missing[field] : null) ?? undefined,
    /** Runs the action when nothing is wrong or missing, otherwise says what is. */
    check: (run: () => void) => () => (complete ? run() : setTried(true)),
  };
}

export function DrawerFooter({
  onCancel,
  onTest,
  onSave,
  testing,
  saving,
  isNew,
  noun,
}: {
  onCancel: () => void;
  onTest: () => void;
  onSave: () => void;
  testing: boolean;
  saving: boolean;
  isNew: boolean;
  noun: string;
}) {
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      <Button icon={<FlaskConical />} loading={testing} onClick={onTest}>
        Test connection
      </Button>
      <div className="ml-auto flex gap-2">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" loading={saving} onClick={onSave}>
          {isNew ? `Add ${noun}` : 'Save'}
        </Button>
      </div>
    </div>
  );
}

/** Sentence and details of a connection test. */
export function TestOutcome({ check, children }: { check: CloudAccountCheck; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <Callout tone={check.ok ? 'success' : 'error'}>{check.message}</Callout>
      {check.ok && children}
    </div>
  );
}

export const usd = (v: number) => (v >= 100 ? `$${formatNumber(Math.round(v))}` : `$${v.toFixed(2)}`);

/** Calls, quota share and cost of polling, from a test or the last poll. */
export function CostEstimate({ estimate, billableLabel, quotaLabel, note }: { estimate: CloudCostEstimate; billableLabel: string; quotaLabel: string; note?: ReactNode }) {
  const cells: Array<[string, ReactNode, ReactNode?]> = [
    ['API calls per poll', formatNumber(estimate.callsPerPoll)],
    ['Calls a month', formatCompact(estimate.callsPerMonth)],
    [quotaLabel, formatPct(estimate.quotaShare * 100, estimate.quotaShare < 0.01 ? 2 : 1)],
    [billableLabel, formatCompact(estimate.billablePerMonth)],
    ['Estimated cost', estimate.usdPerMonth > 0 ? `${usd(estimate.usdPerMonth)}/mo` : 'Free tier', estimate.usdPerMonth > 0 ? 'beyond the free tier' : 'within the free tier'],
  ];
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {cells.map(([label, value, sub]) => (
          <div key={label} className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
            <div className="text-[11px] text-zinc-500">{label}</div>
            <div className="tabular mt-0.5 text-sm font-semibold text-zinc-100">{value}</div>
            {sub && <div className="text-[10px] text-zinc-600">{sub}</div>}
          </div>
        ))}
      </div>
      {note && <p className="text-[11px] leading-relaxed text-zinc-500">{note}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- overview parts

/** Requests and records per push endpoint. */
export function PushEndpoints({ endpoints, paths }: { endpoints: CloudPushEndpointStats[]; paths: Array<{ path: string; label: string }> }) {
  return (
    <Table>
      <THead>
        <TH>Endpoint</TH>
        <TH className="text-right">Requests</TH>
        <TH className="text-right">Records</TH>
        <TH className="text-right">Rejected</TH>
        <TH>Last</TH>
      </THead>
      <tbody>
        {paths.map(({ path, label }) => {
          const e = endpointStats(endpoints, path);
          return (
            <TR key={path}>
              <TD>
                <div className="text-[13px] text-zinc-200">{label}</div>
                <div className="font-mono text-[11px] text-zinc-500">POST {path}</div>
                {e.lastError && (
                  <div className="mt-0.5 line-clamp-2 max-w-[22rem] text-[11px] text-rose-300/90" title={e.lastError}>
                    {e.lastError}
                  </div>
                )}
              </TD>
              <TD className="tabular text-right text-xs">{formatNumber(e.requests)}</TD>
              <TD className="tabular text-right text-xs">{formatNumber(e.records)}</TD>
              <TD className={clsx('tabular text-right text-xs', e.rejected ? 'text-rose-300' : 'text-zinc-500')}>{formatNumber(e.rejected)}</TD>
              <TD className="text-xs text-zinc-400">
                <RelativeTime value={e.lastAt} fallback="Never" />
              </TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

/** Counters as bars with a link each (log sources, categories). */
export function CounterList({ counters, href, empty, limit = 12 }: { counters: CloudCounter[]; href: (c: CloudCounter) => string | null; empty: ReactNode; limit?: number }) {
  if (!counters.length) return <EmptyState compact title="Nothing yet" description={empty} />;
  const max = Math.max(...counters.map((c) => c.count), 1);
  const shown = counters.slice(0, limit);
  return (
    <ul className="flex flex-col divide-y divide-zinc-800/60">
      {shown.map((c) => {
        const to = href(c);
        const body = (
          <>
            <div className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate text-[13px] text-zinc-200" title={c.key}>
                {c.label}
              </span>
              <span className="tabular flex shrink-0 items-center gap-1.5 text-xs text-zinc-400">
                {formatNumber(c.count)}
                {to && <ArrowUpRight className="size-3 text-zinc-600 group-hover:text-zinc-300" />}
              </span>
            </div>
            <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-zinc-800/80">
              <div className="h-full rounded-full bg-accent-500/70" style={{ width: `${Math.max(2, (c.count / max) * 100)}%` }} />
            </div>
          </>
        );
        return (
          <li key={c.key}>
            {to ? (
              <Link to={to} className="group block px-4 py-2 hover:bg-zinc-800/30">
                {body}
              </Link>
            ) : (
              <div className="px-4 py-2">{body}</div>
            )}
          </li>
        );
      })}
      {counters.length > limit && <li className="px-4 py-2 text-xs text-zinc-500">and {pluralize(counters.length - limit, 'more')}</li>}
    </ul>
  );
}

export function RecentChanges({ changes, empty }: { changes: CloudRecentChange[]; empty: ReactNode }) {
  if (!changes.length) return <EmptyState compact title="No change events yet" description={empty} />;
  return (
    <ul className="flex flex-col divide-y divide-zinc-800/60">
      {changes.slice(0, 8).map((c, i) => (
        <li key={`${c.timestamp}-${i}`} className="flex items-start gap-3 px-4 py-2.5">
          <Badge tone="sky" className="mt-px">
            {c.kind}
          </Badge>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] text-zinc-200" title={c.title}>
              {c.title}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-zinc-500">
              <RelativeTime value={new Date(c.timestamp).toISOString()} />
              {c.author && <span className="truncate">by {c.author}</span>}
            </div>
          </div>
          {c.url && (
            <a href={c.url} target="_blank" rel="noreferrer noopener" className="mt-0.5 shrink-0 text-zinc-500 hover:text-zinc-200" aria-label="Open in the console">
              <ExternalLink className="size-3.5" />
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}

const ALERT_ACTIONS: Record<CloudRecentAlert['action'], { label: string; tone: 'rose' | 'amber' | 'emerald' | 'sky' }> = {
  trigger: { label: 'Triggered', tone: 'rose' },
  ack: { label: 'Acknowledged', tone: 'amber' },
  resolve: { label: 'Resolved', tone: 'emerald' },
  test: { label: 'Test', tone: 'sky' },
};

export function RecentAlerts({ alerts, empty }: { alerts: CloudRecentAlert[]; empty: ReactNode }) {
  if (!alerts.length) return <EmptyState compact title="No alerts yet" description={empty} />;
  return (
    <ul className="flex flex-col divide-y divide-zinc-800/60">
      {alerts.slice(0, 8).map((a, i) => {
        const meta = ALERT_ACTIONS[a.action];
        return (
          <li key={`${a.at}-${i}`} className="flex items-start gap-3 px-4 py-2.5">
            <Badge tone={meta.tone} className="mt-px">
              {meta.label}
            </Badge>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] text-zinc-200" title={a.summary}>
                {a.summary}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-zinc-500">
                <RelativeTime value={a.at} />
                {a.service && <span>{a.service}</span>}
                {a.severity && a.action !== 'test' && <span>{a.severity}</span>}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- charts

const HOUR = 3_600_000;

/** The last hour, moving every minute. */
function useLastHour() {
  const [to, setTo] = useState(() => Math.floor(Date.now() / 60_000) * 60_000 + 60_000);
  useEffect(() => {
    const t = setInterval(() => setTo(Math.floor(Date.now() / 60_000) * 60_000 + 60_000), 60_000);
    return () => clearInterval(t);
  }, []);
  return { from: to - HOUR, to };
}

const AGGREGATOR = { gauge: 'avg', count: 'sum', rate: 'sum', distribution: 'p95' } as const;

/**
 * A query of the first metric named under `prefix` ("gcp.pubsub."), grouped by `by`. `aggregator`
 * replaces the one of the metric's type (Azure distributions have no buckets for percentiles).
 */
export function useFirstMetricQuery(prefix: string | null, by: string | null, aggregator?: string): string | null {
  const names = useMetricNames(prefix ?? '', Boolean(prefix));
  const first = names.data?.find((n) => prefix && n.name.startsWith(prefix));
  return first ? `${aggregator ?? AGGREGATOR[first.type] ?? 'avg'}:${first.name}{*}${by ? ` by {${by}}` : ''}` : null;
}

/**
 * The curated chart of a service when its metric reports, else a chart of the first metric named
 * under `prefix`. `title` is null for the fallback.
 */
export function useServiceChart(
  curated: { title: string; query: string } | undefined,
  prefix: string,
  by: string | null,
  aggregator?: string,
): { title: string | null; query: string | null } {
  const metric = curated ? (/^\w+:([^{\s]+)/.exec(curated.query)?.[1] ?? null) : null;
  const known = useMetricNames(metric ?? '', Boolean(metric));
  const reports = Boolean(metric && known.data?.some((n) => n.name === metric));
  const fallback = useFirstMetricQuery(metric && (reports || known.isPending) ? null : prefix, by, aggregator);
  return reports ? { title: curated!.title, query: curated!.query } : { title: null, query: fallback };
}

/** A small chart of the last hour of `query`, linking to the metric explorer. */
export function SampleChart({ title, query, sub }: { title: ReactNode; query: string | null; sub?: ReactNode }) {
  const range = useLastHour();
  const result = useMetricQuery(query ? { query, from: range.from, to: range.to } : null);
  const raw = useMemo(() => (result.data?.series ?? []).filter((s) => !s.band && s.points.some((p) => p[1] !== null)), [result.data]);
  const unit = commonUnit(raw);
  const series = useMemo(() => raw.slice(0, 8).map((s) => ({ key: s.id, label: s.label, points: s.points })), [raw]);
  const chart = useChartScale(series, unit);
  return (
    <Card className="flex min-w-0 flex-col p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium text-zinc-100">{title}</div>
          <div className="truncate font-mono text-[11px] text-zinc-500" title={query ?? undefined}>
            {query ?? 'Looking for metrics…'}
          </div>
        </div>
        {query && (
          <Link to={explorerLink(query)} className="shrink-0 text-xs text-accent-300 hover:text-accent-200">
            Explore
          </Link>
        )}
      </div>
      <div className="mt-2">
        <TimeseriesChart
          series={chart.series}
          type="area"
          height={120}
          from={range.from}
          to={range.to}
          format={chart.format}
          legend="none"
          loading={Boolean(query) && result.isLoading}
          emptyLabel="No data in the last hour"
        />
      </div>
      {sub && <div className="mt-1.5 text-[11px] text-zinc-500">{sub}</div>}
    </Card>
  );
}

// ---------------------------------------------------------------- verification

/** One line of the wizard's live check: waiting, received or failing. */
export function VerifyRow({
  label,
  state,
  detail,
  action,
}: {
  label: ReactNode;
  state: 'waiting' | 'ok' | 'error' | 'skipped';
  detail: ReactNode;
  action?: ReactNode;
}) {
  const icon = {
    waiting: <Spinner className="size-3.5 text-zinc-500" />,
    ok: <CircleCheck className="size-4 text-emerald-400" />,
    error: <CircleX className="size-4 text-rose-400" />,
    skipped: <CirclePause className="size-4 text-zinc-600" />,
  }[state];
  return (
    <div className="flex flex-col gap-1 px-3.5 py-2.5 sm:flex-row sm:items-center sm:gap-3">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">{icon}</span>
        <div className="min-w-0">
          <div className={clsx('text-[13px]', state === 'skipped' ? 'text-zinc-500' : 'text-zinc-200')}>{label}</div>
          <div className={clsx('mt-0.5 text-xs', state === 'error' ? 'text-rose-300' : 'text-zinc-500')}>{detail}</div>
        </div>
      </div>
      {action && <div className="shrink-0 pl-6.5 sm:pl-0">{action}</div>}
    </div>
  );
}

export function VerifyBox({ children }: { children: ReactNode }) {
  return <div className="flex flex-col divide-y divide-zinc-800/70 rounded-lg border border-zinc-800 bg-zinc-950/40">{children}</div>;
}

export function VerifyLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
      {children}
      <ArrowUpRight className="size-3" />
    </Link>
  );
}

/** "1,234 log entries" */
export const count = (n: number, word: string, plural = `${word}s`) => `${formatNumber(n)} ${n === 1 ? word : plural}`;

/** "every 2m" */
export const everyLabel = (seconds: unknown) => (typeof seconds === 'number' ? `every ${formatInterval(seconds)}` : '');
