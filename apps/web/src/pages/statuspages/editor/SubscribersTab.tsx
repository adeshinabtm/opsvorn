import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import {
  AlertTriangle,
  Ban,
  Download,
  FileUp,
  Hash,
  Lock,
  Mail,
  MoreHorizontal,
  RotateCcw,
  Rss,
  Send,
  Smartphone,
  Trash2,
  Upload,
  UserPlus,
  Users,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { STATUS_LOCALES, type SubscriberStatus, type SubscriberType } from '@shared/statuspages';
import { CopyField, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../../components/data';
import { Field, Input, MultiSelect, NumberInput, SearchInput, SegmentedControl, Select, Textarea, Toggle } from '../../../components/form';
import { Menu, Modal } from '../../../components/overlay';
import { Badge, Button, buttonClass, IconButton } from '../../../components/ui';
import { api } from '../../../lib/api';
import { confirmDialog } from '../../../lib/confirm';
import { formatNumber, pluralize } from '../../../lib/format';
import { useAction } from '../../../lib/hooks';
import { spApi, useSubscribers, type AdminPageDetail, type CreatedSubscriber, type ImportResult, type Subscriber, type SubscriberFilters } from '../api';
import { DeliveryLog } from './DeliveryLog';
import type { TabProps } from './draft';

export const TYPE_META: Record<SubscriberType, { label: string; icon: LucideIcon; placeholder: string; hint: string }> = {
  email: { label: 'Email', icon: Mail, placeholder: 'person@example.com', hint: 'Gets a confirmation email first, unless you skip it.' },
  sms: { label: 'SMS', icon: Smartphone, placeholder: '+14155550123', hint: 'International format. Gets a confirmation text first, unless you skip it.' },
  webhook: {
    label: 'Webhook',
    icon: Webhook,
    placeholder: 'https://example.com/hooks/status',
    hint: 'Receives JSON POSTs signed with an HMAC in X-Opsvorn-Signature. Active right away.',
  },
  slack: { label: 'Slack', icon: Hash, placeholder: 'https://hooks.slack.com/services/…', hint: 'A Slack incoming webhook URL. Active right away.' },
};

const STATUS_TONE: Record<SubscriberStatus, 'emerald' | 'amber' | 'neutral' | 'rose'> = { active: 'emerald', pending: 'amber', unsubscribed: 'neutral', disabled: 'rose' };
const STATUS_LABEL: Record<SubscriberStatus, string> = { active: 'Active', pending: 'Unconfirmed', unsubscribed: 'Unsubscribed', disabled: 'Disabled' };
const PAGE_SIZE = 50;
const INVALIDATE = ['sp-subscribers', 'sp-deliveries', 'sp-events', 'status-pages'];

function componentOptions(page: AdminPageDetail, internal: boolean) {
  return page.components
    .filter((c) => internal || c.audience !== 'internal')
    .map((c) => ({ value: c.id, label: c.name, group: c.group || undefined, hint: c.audience === 'internal' ? 'internal' : undefined }));
}

function AddSubscriberModal({ page, onClose }: { page: AdminPageDetail; onClose: () => void }) {
  const [type, setType] = useState<SubscriberType>('email');
  const [target, setTarget] = useState('');
  const [componentIds, setComponentIds] = useState<string[]>([]);
  const [internal, setInternal] = useState(false);
  const [skip, setSkip] = useState(false);
  const [locale, setLocale] = useState('');
  const [created, setCreated] = useState<CreatedSubscriber | null>(null);
  const hasInternal = page.components.some((c) => c.audience === 'internal');
  const add = useAction(
    () =>
      spApi.addSubscriber(page.id, {
        type,
        target: target.trim(),
        componentIds,
        internal,
        locale: locale || null,
        skipConfirmation: (type === 'email' || type === 'sms') && skip,
      }),
    { invalidate: INVALIDATE, onSuccess: setCreated },
  );
  const meta = TYPE_META[type];
  if (created) {
    return (
      <Modal
        open
        onClose={onClose}
        icon={<UserPlus />}
        title="Subscriber added"
        description={created.status === 'pending' ? `A confirmation was sent to ${created.target}. They start getting updates once they confirm.` : `${created.target} now gets updates.`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreated(null)}>
              Add another
            </Button>
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          {created.secret && (
            <Field label="Signing secret" hint="Shown only now. X-Opsvorn-Signature is sha256= plus the hex HMAC-SHA256 of X-Opsvorn-Timestamp + '.' + body, keyed with this secret.">
              <CopyField value={created.secret} />
            </Field>
          )}
          <Field label="Manage link" hint="Lets the subscriber change components or unsubscribe. Every message includes it.">
            <CopyField value={created.manageUrl} />
          </Field>
        </div>
      </Modal>
    );
  }
  return (
    <Modal
      open
      onClose={onClose}
      icon={<UserPlus />}
      title="Add subscriber"
      description="Subscribers get incident and maintenance updates for this page."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={add.isPending} disabled={!target.trim()} onClick={() => add.mutate()}>
            Add subscriber
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (target.trim()) add.mutate();
        }}
      >
        <SegmentedControl
          value={type}
          onChange={(t) => {
            setType(t);
            add.reset();
          }}
          options={(Object.keys(TYPE_META) as SubscriberType[]).map((t) => {
            const Icon = TYPE_META[t].icon;
            return { value: t, label: TYPE_META[t].label, icon: <Icon className="size-3.5" /> };
          })}
        />
        <Field label={type === 'email' ? 'Email address' : type === 'sms' ? 'Phone number' : 'URL'} htmlFor="sub-target" hint={meta.hint} error={add.error?.message}>
          <Input id="sub-target" autoFocus value={target} placeholder={meta.placeholder} mono={type !== 'email'} onChange={(e) => setTarget(e.target.value)} />
        </Field>
        <Field label="Components" hint="Leave empty for updates about every component.">
          <MultiSelect options={componentOptions(page, internal)} value={componentIds} onChange={setComponentIds} placeholder="All components" emptyText="No components" />
        </Field>
        <Field label="Language" htmlFor="sub-locale">
          <Select
            id="sub-locale"
            value={locale}
            onChange={(e) => setLocale(e.target.value)}
            placeholder={`Page default (${STATUS_LOCALES[page.locale]})`}
            options={Object.entries(STATUS_LOCALES).map(([value, label]) => ({ value, label }))}
          />
        </Field>
        {(type === 'email' || type === 'sms') && (
          <Toggle checked={skip} onChange={setSkip} label="Skip confirmation" description="Only for people who already agreed to receive updates." />
        )}
        {hasInternal && (
          <Toggle
            checked={internal}
            onChange={(v) => {
              setInternal(v);
              if (!v) setComponentIds((ids) => ids.filter((id) => page.components.find((c) => c.id === id)?.audience !== 'internal'));
            }}
            label="Internal subscriber"
            description="Also hears about internal components."
          />
        )}
      </form>
    </Modal>
  );
}

const CSV_EXAMPLE = 'type,target,components\nemail,ops@example.com,API;Website\nsms,+14155550123,\nwebhook,https://example.com/hooks/status,API';

function ImportModal({ page, onClose }: { page: AdminPageDetail; onClose: () => void }) {
  const [csv, setCsv] = useState('');
  const [skip, setSkip] = useState(false);
  const [internal, setInternal] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const run = useAction((dryRun: boolean) => spApi.importSubscribers(page.id, { csv, skipConfirmation: skip, internal, dryRun }), {
    invalidate: (_d, dryRun) => (dryRun ? [] : INVALIDATE),
    onSuccess: setResult,
  });
  const lines = csv.split(/\r?\n/).filter((l) => l.trim()).length;
  const done = result && !result.dryRun;
  return (
    <Modal
      open
      size="lg"
      onClose={onClose}
      icon={<Upload />}
      title="Import subscribers"
      description="Paste CSV or pick a file. Existing subscribers are skipped."
      footer={
        done ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="secondary" disabled={!lines} loading={run.isPending && run.variables} onClick={() => run.mutate(true)}>
              Check
            </Button>
            <Button variant="primary" disabled={!lines || (result?.dryRun && result.created === 0)} loading={run.isPending && !run.variables} onClick={() => run.mutate(false)}>
              Import {result?.dryRun ? pluralize(result.created, 'subscriber') : ''}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {!done && (
          <>
            <Field
              label="CSV"
              aside={
                <label className="inline-flex cursor-pointer items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
                  <FileUp className="size-3.5" /> Choose file
                  <input
                    type="file"
                    accept=".csv,text/csv,text/plain"
                    className="sr-only"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (f) {
                        setCsv(await f.text());
                        setResult(null);
                      }
                    }}
                  />
                </label>
              }
              hint="Columns: type, target, components (names or ids separated by ;). A plain list of email addresses works too."
            >
              <Textarea
                mono
                rows={8}
                value={csv}
                placeholder={CSV_EXAMPLE}
                spellCheck={false}
                onChange={(e) => {
                  setCsv(e.target.value);
                  setResult(null);
                }}
              />
            </Field>
            <div className="flex flex-col gap-3">
              <Toggle checked={skip} onChange={setSkip} label="Skip confirmation" description="Email and SMS subscribers start active instead of getting a confirmation first." />
              {page.components.some((c) => c.audience === 'internal') && (
                <Toggle checked={internal} onChange={setInternal} label="Internal subscribers" description="They also hear about internal components." />
              )}
            </div>
          </>
        )}
        {result && (
          <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
            <div className="flex flex-wrap gap-2 text-xs">
              <Badge tone="emerald">
                {result.created} {result.dryRun ? 'to add' : 'added'}
              </Badge>
              {result.pending > 0 && <Badge tone="amber">{result.pending} need confirmation</Badge>}
              {result.skipped > 0 && <Badge>{result.skipped} already subscribed</Badge>}
              {result.errors.length > 0 && <Badge tone="rose">{pluralize(result.errors.length, 'error')}</Badge>}
            </div>
            {result.errors.length > 0 && (
              <ul className="max-h-40 overflow-y-auto text-xs">
                {result.errors.slice(0, 100).map((e) => (
                  <li key={`${e.line}-${e.target}`} className="flex gap-2 py-0.5">
                    <span className="tabular w-14 shrink-0 text-zinc-500">line {e.line}</span>
                    <span className="truncate font-mono text-zinc-300">{e.target || '(empty)'}</span>
                    <span className="text-rose-300">{e.error}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

function SubscriberActions({ page, s }: { page: AdminPageDetail; s: Subscriber }) {
  const test = useAction(() => spApi.testSubscribers(page.id, [s.id]), { invalidate: INVALIDATE, success: (r) => (r.queued ? 'Test message queued' : 'Nothing sent') });
  const resend = useAction(() => spApi.resendConfirmation(page.id, s.id), { invalidate: INVALIDATE, success: 'Confirmation sent again' });
  const setStatus = useAction((status: 'active' | 'unsubscribed') => spApi.updateSubscriber(page.id, s.id, { status }), {
    invalidate: INVALIDATE,
    success: (_r, st) => (st === 'active' ? 'Subscriber reactivated' : 'Subscriber unsubscribed'),
  });
  const remove = useAction(() => spApi.removeSubscriber(page.id, s.id), { invalidate: INVALIDATE, success: 'Subscriber removed' });
  return (
    <Menu
      trigger={({ toggle }) => (
        <IconButton label={`Actions for ${s.target}`} size="sm" onClick={toggle}>
          <MoreHorizontal />
        </IconButton>
      )}
      items={[
        { label: 'Send test message', icon: <Send />, onClick: () => test.mutate(), disabled: s.status !== 'active' },
        ...(s.status === 'pending' ? [{ label: 'Resend confirmation', icon: <RotateCcw />, onClick: () => resend.mutate() }] : []),
        s.status === 'active'
          ? { label: 'Unsubscribe', icon: <Ban />, onClick: () => setStatus.mutate('unsubscribed') }
          : { label: s.status === 'pending' ? 'Activate without confirming' : 'Reactivate', icon: <RotateCcw />, onClick: () => setStatus.mutate('active') },
        'divider',
        {
          label: 'Remove',
          icon: <Trash2 />,
          danger: true,
          onClick: async () => {
            if (await confirmDialog({ title: 'Remove subscriber?', message: `${s.target} stops getting updates and its delivery history is unlinked.`, confirmLabel: 'Remove', danger: true }))
              remove.mutate();
          },
        },
      ]}
    />
  );
}

function ChannelWarning({ children }: { children: ReactNode }) {
  return (
    <p className="mt-1.5 flex items-start gap-1.5 text-[11px] text-amber-300">
      <AlertTriangle className="mt-px size-3 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function ChannelSettings(props: TabProps) {
  const { draft, setDraft, errors, isAdmin } = props;
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings, enabled: isAdmin, staleTime: 60_000 });
  const s = draft.subscriptions;
  const set = (p: Partial<typeof s>) => setDraft((d) => ({ ...d, subscriptions: { ...d.subscriptions, ...p } }));
  const smtpMissing = settings.data && !settings.data.email.ready;
  const twilio = settings.data?.twilio;
  const twilioMissing = settings.data && !(twilio?.accountSid && twilio?.authToken && twilio?.fromNumber);
  const channels: Array<{ key: 'email' | 'sms' | 'webhook' | 'slack' | 'rss'; label: string; description: string; icon: LucideIcon; warning?: ReactNode }> = [
    {
      key: 'email',
      label: 'Email',
      description: 'Double opt-in, with a one-click unsubscribe link.',
      icon: Mail,
      warning: smtpMissing && (
        <>
          No mail server is set up, so emails are logged as skipped. <Link to="/settings" className="underline">Set up delivery</Link>
        </>
      ),
    },
    {
      key: 'sms',
      label: 'SMS',
      description: 'Short texts through Twilio. Costs money per message.',
      icon: Smartphone,
      warning: twilioMissing && (
        <>
          Twilio is not set up, so texts are logged as skipped. <Link to="/settings" className="underline">Set up delivery</Link>
        </>
      ),
    },
    { key: 'webhook', label: 'Webhook', description: 'Signed JSON for your customers’ systems.', icon: Webhook },
    { key: 'slack', label: 'Slack', description: 'Posts to a Slack incoming webhook.', icon: Hash },
    { key: 'rss', label: 'RSS and Atom', description: 'Feeds anyone can follow, no sign-up needed.', icon: Rss },
  ];
  return (
    <SectionCard title="How visitors can subscribe" description="Saved with the page. Turning a channel off hides it on the page; existing subscribers keep getting updates.">
      <fieldset disabled={!isAdmin} className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-x-6 gap-y-4 md:grid-cols-2">
          {channels.map((c) => {
            const Icon = c.icon;
            return (
              <div key={c.key}>
                <Toggle
                  checked={s[c.key]}
                  onChange={(v) => set({ [c.key]: v })}
                  label={
                    <span className="inline-flex items-center gap-1.5">
                      <Icon className="size-3.5 text-zinc-500" />
                      {c.label}
                    </span>
                  }
                  description={c.description}
                />
                {s[c.key] && c.warning && <ChannelWarning>{c.warning}</ChannelWarning>}
              </div>
            );
          })}
        </div>
        <Field
          label="Messages per subscriber per hour"
          error={errors.maxPerHour}
          hint="Caps notifications during a noisy incident. Messages over the cap are logged as skipped, never queued."
          className="max-w-xs"
        >
          <NumberInput value={s.maxPerHour} onChange={(v) => set({ maxPerHour: v ?? 0 })} min={1} max={1000} suffix="/ hour" />
        </Field>
      </fieldset>
    </SectionCard>
  );
}

function SubscriberTable({ page, isAdmin }: { page: AdminPageDetail; isAdmin: boolean }) {
  const [filters, setFilters] = useState<SubscriberFilters>({ type: '', status: '', q: '', offset: 0 });
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const list = useSubscribers(page.id, { ...filters, limit: PAGE_SIZE });
  const names = useMemo(() => new Map(page.components.map((c) => [c.id, c.name])), [page.components]);
  const testAll = useAction(() => spApi.testSubscribers(page.id), {
    invalidate: INVALIDATE,
    success: (r) => (r.queued ? `Test message queued for ${pluralize(r.queued, 'subscriber')}` : 'No active subscribers to test'),
  });
  const counts = list.data?.counts;
  const total = list.data?.total ?? 0;
  const offset = filters.offset ?? 0;
  const set = (p: Partial<SubscriberFilters>) => setFilters((f) => ({ ...f, ...p, offset: 0 }));
  const allTypes = counts ? Object.values(counts.byType).reduce((a, b) => a + (b ?? 0), 0) : undefined;
  const filtered = Boolean(filters.type || filters.status || filters.q);

  return (
    <SectionCard
      title="Subscribers"
      icon={<Users />}
      description={counts ? `${formatNumber(counts.byStatus.active ?? 0)} active · ${formatNumber(counts.byStatus.pending ?? 0)} unconfirmed` : undefined}
      bodyClassName=""
      actions={
        isAdmin && (
          <>
            <Button
              size="sm"
              variant="ghost"
              icon={<Send />}
              loading={testAll.isPending}
              disabled={!counts?.byStatus.active}
              onClick={async () => {
                if (
                  await confirmDialog({
                    title: 'Send a test message?',
                    message: `Every active subscriber (${counts?.byStatus.active ?? 0}) gets a message saying this is a test.`,
                    confirmLabel: 'Send test',
                  })
                )
                  testAll.mutate();
              }}
            >
              Test
            </Button>
            <a href={spApi.exportUrl(page.id)} download className={buttonClass('ghost', 'sm')}>
              <Download className="size-3.5" />
              Export
            </a>
            <Button size="sm" variant="secondary" icon={<Upload />} onClick={() => setImporting(true)}>
              Import
            </Button>
            <Button size="sm" variant="primary" icon={<UserPlus />} onClick={() => setAdding(true)}>
              Add
            </Button>
          </>
        )
      }
    >
      {adding && <AddSubscriberModal page={page} onClose={() => setAdding(false)} />}
      {importing && <ImportModal page={page} onClose={() => setImporting(false)} />}
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5">
        <SegmentedControl
          size="sm"
          value={filters.type || 'all'}
          onChange={(v) => set({ type: v === 'all' ? '' : (v as SubscriberType) })}
          options={[
            { value: 'all', label: 'All', count: allTypes },
            ...(Object.keys(TYPE_META) as SubscriberType[]).map((t) => ({ value: t, label: TYPE_META[t].label, count: counts?.byType[t] ?? 0 })),
          ]}
        />
        <Select
          inputSize="sm"
          className="w-40"
          aria-label="Status"
          value={filters.status ?? ''}
          onChange={(e) => set({ status: e.target.value as SubscriberStatus | '' })}
          placeholder="Any status"
          options={(Object.keys(STATUS_LABEL) as SubscriberStatus[]).map((s) => ({ value: s, label: `${STATUS_LABEL[s]} (${counts?.byStatus[s] ?? 0})` }))}
        />
        <SearchInput className="min-w-48 flex-1" value={filters.q ?? ''} onChange={(q) => set({ q })} placeholder="Search address or URL…" />
      </div>
      {list.isLoading ? (
        <LoadingState className="py-10" />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : !list.data?.subscribers.length ? (
        <EmptyState
          compact
          icon={<Users />}
          title={filtered ? 'No subscribers match' : 'No subscribers yet'}
          description={
            filtered ? 'Try other filters.' : 'Visitors subscribe from the public page. You can also add people yourself or import a list from Statuspage, Mailchimp or a spreadsheet.'
          }
          action={
            !filtered &&
            isAdmin && (
              <Button size="sm" icon={<UserPlus />} onClick={() => setAdding(true)}>
                Add subscriber
              </Button>
            )
          }
        />
      ) : (
        <>
          <Table>
            <THead>
              <TH>Subscriber</TH>
              <TH>Components</TH>
              <TH>Status</TH>
              <TH className="hidden lg:table-cell">Source</TH>
              <TH className="hidden md:table-cell">Last message</TH>
              <TH className="w-10" />
            </THead>
            <tbody>
              {list.data.subscribers.map((s) => {
                const Icon = TYPE_META[s.type].icon;
                return (
                  <TR key={s.id}>
                    <TD className="max-w-[320px]">
                      <div className="flex items-center gap-2">
                        <Icon className="size-3.5 shrink-0 text-zinc-500" aria-label={TYPE_META[s.type].label} />
                        <span className={clsx('truncate', s.type === 'email' ? 'text-zinc-100' : 'font-mono text-xs text-zinc-200')} title={s.target}>
                          {s.target}
                        </span>
                        {s.internal && <Lock className="size-3 shrink-0 text-violet-400" aria-label="Internal subscriber" />}
                      </div>
                      {s.lastError && s.status !== 'unsubscribed' && (
                        <div className="mt-0.5 truncate pl-5.5 text-[11px] text-rose-300" title={s.lastError}>
                          {s.failureCount > 1 ? `${s.failureCount} failures: ` : ''}
                          {s.lastError}
                        </div>
                      )}
                    </TD>
                    <TD className="max-w-[240px] text-xs text-zinc-400">
                      {s.componentIds.length ? (
                        <span className="line-clamp-2">{s.componentIds.map((id) => names.get(id) ?? 'Removed component').join(', ')}</span>
                      ) : (
                        <span className="text-zinc-500">All components</span>
                      )}
                    </TD>
                    <TD>
                      <Badge tone={STATUS_TONE[s.status]}>{STATUS_LABEL[s.status]}</Badge>
                    </TD>
                    <TD className="hidden text-xs text-zinc-500 capitalize lg:table-cell">{s.source}</TD>
                    <TD className="hidden text-xs text-zinc-500 md:table-cell">{s.lastNotifiedAt ? <RelativeTime value={s.lastNotifiedAt} /> : 'Never'}</TD>
                    <TD className="text-right">{isAdmin && <SubscriberActions page={page} s={s} />}</TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
          {total > PAGE_SIZE && (
            <div className="flex items-center justify-between border-t border-zinc-800/70 px-4 py-2 text-xs text-zinc-500">
              <span>
                {formatNumber(offset + 1)}–{formatNumber(Math.min(offset + PAGE_SIZE, total))} of {formatNumber(total)}
              </span>
              <div className="flex gap-1">
                <Button size="xs" variant="ghost" disabled={offset === 0} onClick={() => setFilters((f) => ({ ...f, offset: Math.max(0, offset - PAGE_SIZE) }))}>
                  Previous
                </Button>
                <Button size="xs" variant="ghost" disabled={offset + PAGE_SIZE >= total} onClick={() => setFilters((f) => ({ ...f, offset: offset + PAGE_SIZE }))}>
                  Next
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </SectionCard>
  );
}

export function SubscribersTab(props: TabProps) {
  const { page, isAdmin } = props;
  if (!page) return null;
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <ChannelSettings {...props} />
      <SubscriberTable page={page} isAdmin={isAdmin} />
      <DeliveryLog page={page} isAdmin={isAdmin} />
    </div>
  );
}
