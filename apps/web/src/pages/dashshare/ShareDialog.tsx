import { clsx } from 'clsx';
import { ArrowLeft, Ban, Code2, Copy, Eye, KeyRound, Link2, MoreHorizontal, Pencil, Plus, RotateCw, Share2, ShieldAlert, Trash2 } from 'lucide-react';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { ALL_VALUES, isWorkspaceWidgetType, relativeRangeMs, WIDGET_META, type Dashboard, type TemplateVariable, type WidgetType } from '@shared/dashboards';
import {
  defaultShareOptions,
  embedSnippet,
  normalizeOrigin,
  SHARE_LIMITS,
  SHARE_RANGE_PRESETS,
  SHARE_REFRESH_CHOICES,
  widgetKindsOf,
  type ShareKind,
  type ShareLink,
  type ShareLinkSecret,
  type ShareMode,
  type ShareOptions,
  type ShareVariableRule,
  type SharingPolicy,
} from '@shared/dashshare';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, SegmentedControl, Select, TagInput } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, ExternalA, IconButton } from '../../components/ui';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, formatDuration, fromLocalInput, pluralize, relativeTime, toLocalInput } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { useVariableValues } from '../dashboards/api';
import { dashshareApi, LINK_KEYS, useLinkViews, useShareLinks, useSharingPolicy, type LinkInput } from './api';
import { audienceText, ExpiryText, KindBadge, LinkStatusBadge, MODE_META, ModeBadge, rangeLabel, valueLabel } from './parts';

type View = { type: 'list' } | { type: 'form'; link: ShareLink | null; kind: ShareKind } | { type: 'secret'; secret: ShareLinkSecret; rotated: boolean } | { type: 'views'; link: ShareLink };

/** Share a dashboard with people outside Opsvorn: links, embeds and who opened them. */
export default function ShareDialog({ open, onClose, dashboard }: { open: boolean; onClose: () => void; dashboard: Dashboard }) {
  const [view, setView] = useState<View>({ type: 'list' });
  const close = () => {
    onClose();
    setView({ type: 'list' });
  };
  const back = () => setView({ type: 'list' });
  const policy = useSharingPolicy();

  const title =
    view.type === 'form'
      ? view.link
        ? `Edit “${view.link.name || 'Untitled link'}”`
        : view.kind === 'embed'
          ? 'New embed'
          : 'New share link'
      : view.type === 'secret'
        ? view.rotated
          ? 'New URL ready'
          : view.secret.link.kind === 'embed'
            ? 'Embed ready'
            : 'Link ready'
        : view.type === 'views'
          ? `Who opened “${view.link.name || 'Untitled link'}”`
          : `Share “${dashboard.title}”`;

  return (
    <Modal
      open={open}
      onClose={close}
      size="xl"
      icon={<Share2 />}
      title={title}
      description={view.type === 'list' ? 'Read-only links and embeds for people without an Opsvorn account. Each link has its own time range, variables and widgets.' : undefined}
    >
      {!policy.data && policy.isPending ? (
        <LoadingState />
      ) : view.type === 'list' ? (
        <LinkList
          dashboard={dashboard}
          policy={policy.data}
          onNew={(kind) => setView({ type: 'form', link: null, kind })}
          onEdit={(link) => setView({ type: 'form', link, kind: link.kind })}
          onViews={(link) => setView({ type: 'views', link })}
          onSecret={(secret) => setView({ type: 'secret', secret, rotated: true })}
        />
      ) : view.type === 'form' ? (
        <LinkForm
          dashboard={dashboard}
          link={view.link}
          kind={view.kind}
          policy={policy.data}
          onCancel={back}
          onCreated={(secret) => setView({ type: 'secret', secret, rotated: false })}
          onSaved={back}
        />
      ) : view.type === 'secret' ? (
        <SecretView secret={view.secret} dashboard={dashboard} onDone={back} />
      ) : (
        <ViewLog link={view.link} onBack={back} />
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- list

function LinkList({
  dashboard,
  policy,
  onNew,
  onEdit,
  onViews,
  onSecret,
}: {
  dashboard: Dashboard;
  policy: SharingPolicy | undefined;
  onNew: (kind: ShareKind) => void;
  onEdit: (link: ShareLink) => void;
  onViews: (link: ShareLink) => void;
  onSecret: (s: ShareLinkSecret) => void;
}) {
  const links = useShareLinks({ dashboardId: dashboard.id });
  const rotate = useAction((id: string) => dashshareApi.rotateLink(id), { invalidate: LINK_KEYS, onSuccess: onSecret });
  const revoke = useAction((id: string) => dashshareApi.revokeLink(id), { invalidate: LINK_KEYS, success: 'Link revoked: it stopped working' });
  const remove = useAction((id: string) => dashshareApi.deleteLink(id), { invalidate: LINK_KEYS, success: 'Link deleted' });

  const askRotate = async (l: ShareLink) => {
    const ok = await confirmDialog({
      title: 'Get a new URL?',
      message: 'The current URL stops working right away and everyone signed in through it is signed out. The settings stay the same.',
      confirmLabel: 'Get new URL',
    });
    if (ok) rotate.mutate(l.id);
  };
  const askRevoke = async (l: ShareLink) => {
    const ok = await confirmDialog({
      title: `Revoke “${l.name || 'Untitled link'}”?`,
      message: 'The link stops working for everyone right away. It stays in the list so you can see who opened it.',
      confirmLabel: 'Revoke link',
      danger: true,
    });
    if (ok) revoke.mutate(l.id);
  };
  const askDelete = async (l: ShareLink) => {
    const ok = await confirmDialog({
      title: `Delete “${l.name || 'Untitled link'}”?`,
      message: 'The link stops working and its view log is deleted.',
      confirmLabel: 'Delete link',
      danger: true,
    });
    if (ok) remove.mutate(l.id);
  };

  const publicOff = policy && !policy.publicLinks;
  const embedsOff = policy && !policy.embeds;

  return (
    <div className="flex flex-col gap-3">
      {(publicOff || embedsOff || (policy?.maxExpiryDays ?? 0) > 0) && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-200/90">
          <ShieldAlert className="mt-px size-3.5 shrink-0" />
          <span>
            {[
              publicOff && 'Public links are turned off: protect links with a password or an invite list.',
              embedsOff && 'Embeds are turned off.',
              (policy?.maxExpiryDays ?? 0) > 0 && `Links must expire within ${pluralize(policy!.maxExpiryDays, 'day')}.`,
            ]
              .filter(Boolean)
              .join(' ')}{' '}
            An admin sets this in the sharing policy.
          </span>
        </div>
      )}

      {links.isPending ? (
        <LoadingState />
      ) : links.error ? (
        <ErrorState error={links.error} onRetry={() => void links.refetch()} />
      ) : !links.data.length ? (
        <EmptyState
          compact
          icon={<Link2 />}
          title="Not shared yet"
          description="Create a link for people outside Opsvorn, or an embed for a wiki or a status screen. You choose the time range, variables and widgets they see."
        />
      ) : (
        <div className="rounded-lg border border-zinc-800">
          <div className="hidden items-center gap-4 border-b border-zinc-800/80 px-3 py-2 text-[11px] font-medium tracking-wide text-zinc-500 uppercase sm:flex">
            <span className="flex-1">Link</span>
            <span className="w-40">Access</span>
            <span className="w-20 text-right">Views</span>
            <span className="w-28">Expires</span>
            <span className="w-6" />
          </div>
          <ul className="divide-y divide-zinc-800/70">
            {links.data.map((l) => (
              <li key={l.id} className={clsx('flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3 py-2.5 text-[13px]', l.status !== 'active' && 'opacity-70')}>
                <div className="min-w-0 flex-1 basis-56">
                  <div className="flex min-w-0 items-center gap-2">
                    {l.kind === 'embed' ? <Code2 className="size-3.5 shrink-0 text-zinc-500" /> : <Link2 className="size-3.5 shrink-0 text-zinc-500" />}
                    <button type="button" className="min-w-0 cursor-pointer truncate text-left font-medium text-zinc-200 hover:text-zinc-50" onClick={() => onEdit(l)}>
                      {l.name || 'Untitled link'}
                    </button>
                    {l.status !== 'active' && <LinkStatusBadge status={l.status} />}
                  </div>
                  <div className="mt-0.5 truncate pl-5.5 text-[11px] text-zinc-500">
                    <span className="font-mono">{l.tokenPrefix}…</span> · {l.createdBy?.name ?? 'Someone'} · {relativeTime(l.createdAt)}
                  </div>
                </div>
                <div className="w-40 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <ModeBadge mode={l.mode} />
                    {l.kind === 'embed' && <KindBadge kind="embed" />}
                  </div>
                  {l.mode === 'invite' && <div className="mt-0.5 truncate text-[11px] text-zinc-500">{audienceText(l)}</div>}
                </div>
                <div className="w-20 text-right">
                  <button type="button" className="tabular cursor-pointer text-zinc-300 hover:text-zinc-50" onClick={() => onViews(l)} title="See who opened the link">
                    {l.views}
                  </button>
                  <div className="truncate text-[11px] text-zinc-500">{l.lastViewedAt ? relativeTime(l.lastViewedAt) : 'not opened'}</div>
                </div>
                <div className="w-28 text-xs text-zinc-400">
                  <ExpiryText link={l} />
                </div>
                <Menu
                  align="right"
                  width="w-48"
                  trigger={({ toggle }) => (
                    <IconButton label={`Actions for ${l.name || 'link'}`} size="sm" onClick={toggle}>
                      <MoreHorizontal />
                    </IconButton>
                  )}
                  items={[
                    { label: 'Edit settings', icon: <Pencil />, onClick: () => onEdit(l) },
                    { label: 'Who opened it', icon: <Eye />, onClick: () => onViews(l) },
                    { label: 'Get a new URL', icon: <RotateCw />, onClick: () => void askRotate(l), disabled: l.status === 'revoked' },
                    'divider',
                    { label: 'Revoke', icon: <Ban />, onClick: () => void askRevoke(l), disabled: l.status === 'revoked', danger: true },
                    { label: 'Delete', icon: <Trash2 />, onClick: () => void askDelete(l), danger: true },
                  ]}
                />
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <p className="text-[11px] text-zinc-500">
          URLs are shown once, when a link is created. Lost one? Use <span className="text-zinc-300">Get a new URL</span>.
        </p>
        <div className="flex gap-2">
          <Button variant="secondary" icon={<Code2 />} onClick={() => onNew('embed')} disabled={Boolean(embedsOff)} title={embedsOff ? 'An admin turned off embeds' : undefined}>
            New embed
          </Button>
          <Button variant="primary" icon={<Plus />} onClick={() => onNew('link')}>
            New link
          </Button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- form

const EXPIRY_DAYS = [1, 7, 30, 90];
const LOOKBACKS = ['1d', '7d', '30d', '90d'];

interface Draft {
  kind: ShareKind;
  name: string;
  mode: ShareMode;
  password: string;
  invitees: string[];
  /** `keep` (editing), `never`, a number of days, or `custom`. */
  expiry: string;
  expiresAt: string;
  options: ShareOptions;
}

function initialDraft(dashboard: Dashboard, link: ShareLink | null, kind: ShareKind, policy: SharingPolicy | undefined): Draft {
  const max = policy?.maxExpiryDays ?? 0;
  if (link)
    return {
      kind: link.kind,
      name: link.name,
      mode: link.mode,
      password: '',
      invitees: link.invitees,
      expiry: 'keep',
      expiresAt: toLocalInput(link.expiresAt),
      options: withAllVariables(dashboard, link.options),
    };
  const preset = [...EXPIRY_DAYS].reverse().find((d) => d <= max);
  return {
    kind,
    name: '',
    mode: policy && !policy.publicLinks ? 'password' : 'public',
    password: '',
    invitees: [],
    expiry: max === 0 ? 'never' : preset ? String(preset) : 'custom',
    expiresAt: toLocalInput(new Date(Date.now() + Math.max(1, max) * 86_400_000)),
    options: withAllVariables(dashboard, { ...defaultShareOptions(dashboard), theme: 'light' }),
  };
}

/** A rule for every dashboard variable, so the form can show each one. */
function withAllVariables(dashboard: Dashboard, options: ShareOptions): ShareOptions {
  const variables = dashboard.variables.map(
    (v): ShareVariableRule => options.variables.find((r) => r.name === v.name) ?? { name: v.name, mode: 'locked', values: [v.default || ALL_VALUES] },
  );
  return { ...options, variables };
}

function LinkForm({
  dashboard,
  link,
  kind,
  policy,
  onCancel,
  onCreated,
  onSaved,
}: {
  dashboard: Dashboard;
  link: ShareLink | null;
  kind: ShareKind;
  policy: SharingPolicy | undefined;
  onCancel: () => void;
  onCreated: (s: ShareLinkSecret) => void;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState(() => initialDraft(dashboard, link, kind, policy));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const setOptions = (patch: Partial<ShareOptions>) => setDraft((d) => ({ ...d, options: { ...d.options, ...patch } }));
  const o = draft.options;
  const maxDays = policy?.maxExpiryDays ?? 0;

  const create = useAction((body: LinkInput) => dashshareApi.createLink(dashboard.id, body), { invalidate: LINK_KEYS, onSuccess: onCreated });
  const update = useAction((body: LinkInput) => dashshareApi.updateLink(link!.id, body), { invalidate: LINK_KEYS, success: 'Link updated', onSuccess: onSaved });
  const busy = create.isPending || update.isPending;

  const kinds = useMemo(() => widgetKindsOf(dashboard.widgets), [dashboard.widgets]);
  const ranges = useMemo(() => {
    const all = new Set([...SHARE_RANGE_PRESETS, dashboard.defaultRange, o.range.value]);
    return [...all].filter((k) => relativeRangeMs(k) !== null).sort((a, b) => relativeRangeMs(a)! - relativeRangeMs(b)!);
  }, [dashboard.defaultRange, o.range.value]);

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    const needsPassword = draft.mode === 'password' && (!link || link.mode !== 'password');
    if (draft.mode === 'password' && (needsPassword || draft.password) && draft.password.length < SHARE_LIMITS.passwordMin)
      e.password = `Use at least ${SHARE_LIMITS.passwordMin} characters`;
    if (draft.mode === 'invite' && !draft.invitees.length) e.invitees = 'Invite at least one email address or @domain';
    const badInvitee = draft.invitees.find((i) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(i) && !/^@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(i));
    if (draft.mode === 'invite' && badInvitee) e.invitees = `“${badInvitee}” is not an email address or an @domain`;
    if (o.range.mode === 'selectable' && relativeRangeMs(o.range.value)! > relativeRangeMs(o.range.maxSpan)!) e.range = 'The default range is longer than the longest range viewers may pick';
    const badOrigin = o.allowedOrigins.find((x) => !normalizeOrigin(x));
    if (badOrigin) e.origins = `“${badOrigin}” is not an origin such as https://wiki.example.com`;
    if (draft.expiry === 'custom') {
      const at = fromLocalInput(draft.expiresAt);
      if (!at || new Date(at).getTime() <= Date.now()) e.expiry = 'Pick a time in the future';
      else if (maxDays > 0 && new Date(at).getTime() > Date.now() + maxDays * 86_400_000) e.expiry = `Links must expire within ${pluralize(maxDays, 'day')}`;
    }
    for (const r of o.variables) if (!r.values.length) e[`var:${r.name}`] = 'Pick at least one value';
    return e;
  };

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length) return;
    const expiresAt =
      draft.expiry === 'keep'
        ? undefined
        : draft.expiry === 'never'
          ? null
          : draft.expiry === 'custom'
            ? fromLocalInput(draft.expiresAt)
            : new Date(Date.now() + Number(draft.expiry) * 86_400_000).toISOString();
    const body: LinkInput = {
      name: draft.name.trim(),
      mode: draft.mode,
      ...(draft.mode === 'password' && draft.password ? { password: draft.password } : {}),
      invitees: draft.mode === 'invite' ? draft.invitees : [],
      options: { ...o, title: o.title.trim(), allowedOrigins: draft.kind === 'embed' ? o.allowedOrigins : [] },
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
    if (link) update.mutate(body);
    else create.mutate({ ...body, kind: draft.kind });
  };

  const expiryOptions = [
    ...(link ? [{ value: 'keep', label: link.expiresAt ? `Keep (${formatDateTime(link.expiresAt)})` : 'Keep (never)' }] : []),
    ...(maxDays === 0 ? [{ value: 'never', label: 'Never' }] : []),
    ...EXPIRY_DAYS.filter((d) => maxDays === 0 || d <= maxDays).map((d) => ({ value: String(d), label: `In ${pluralize(d, 'day')}` })),
    { value: 'custom', label: 'On a date…' },
  ];

  return (
    <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
      <Section title="Link">
        <FormGrid cols={2}>
          <Field label="Name" hint="Only you and your team see it." htmlFor="share-name">
            <Input
              id="share-name"
              value={draft.name}
              maxLength={SHARE_LIMITS.name}
              placeholder={draft.kind === 'embed' ? 'Engineering wiki' : 'Customer status review'}
              onChange={(e) => set('name', e.target.value)}
            />
          </Field>
          <Field label="Expires" error={errors.expiry}>
            <div className="flex gap-2">
              <Select value={draft.expiry} onChange={(e) => set('expiry', e.target.value)} options={expiryOptions} className="min-w-0 flex-1" aria-label="Expiry" />
              {draft.expiry === 'custom' && (
                <Input type="datetime-local" value={draft.expiresAt} onChange={(e) => set('expiresAt', e.target.value)} className="min-w-0 flex-1" aria-label="Expiry date" />
              )}
            </div>
          </Field>
        </FormGrid>
      </Section>

      <Section title="Who can open it">
        <div className="flex flex-col gap-3">
          <SegmentedControl<ShareMode>
            value={draft.mode}
            onChange={(m) => set('mode', m)}
            options={(['public', 'password', 'invite'] as const).map((m) => {
              const Icon = MODE_META[m].icon;
              return { value: m, label: MODE_META[m].short, icon: <Icon /> };
            })}
          />
          {draft.mode === 'public' && (
            <p className={clsx('text-xs', policy && !policy.publicLinks ? 'text-amber-300' : 'text-zinc-500')}>
              {policy && !policy.publicLinks ? 'An admin turned off public links. Pick a password or an invite list.' : 'Anyone who has the URL can view the dashboard. Keep the URL private.'}
            </p>
          )}
          {draft.mode === 'password' && (
            <Field
              label="Password"
              error={errors.password}
              hint={link?.mode === 'password' ? 'Leave empty to keep the current password. A new one signs everybody out.' : 'Send it to viewers separately from the URL.'}
              htmlFor="share-password"
            >
              <Input
                id="share-password"
                type="password"
                autoComplete="new-password"
                value={draft.password}
                maxLength={SHARE_LIMITS.passwordMax}
                leading={<KeyRound />}
                placeholder={link?.mode === 'password' ? '••••••••' : `At least ${SHARE_LIMITS.passwordMin} characters`}
                onChange={(e) => set('password', e.target.value)}
              />
            </Field>
          )}
          {draft.mode === 'invite' && (
            <Field
              label="Invited people"
              error={errors.invitees}
              hint={`Email addresses, or @example.com for everyone at a domain. They sign in with a code we email them, and stay signed in for ${SHARE_LIMITS.accessDays} days.`}
            >
              <TagInput value={draft.invitees} onChange={(v) => set('invitees', v.map((x) => x.toLowerCase()))} placeholder="alex@example.com, @example.com" max={SHARE_LIMITS.invitees} />
            </Field>
          )}
        </div>
      </Section>

      <Section title="Time range" description="Viewers never see data outside these limits, whatever they put in the URL.">
        <div className="flex flex-col gap-3">
          <SegmentedControl<'locked' | 'selectable'>
            value={o.range.mode}
            onChange={(mode) => setOptions({ range: { ...o.range, mode } })}
            options={[
              { value: 'locked', label: 'Fixed range' },
              { value: 'selectable', label: 'Viewers pick' },
            ]}
          />
          <FormGrid cols={3}>
            <Field label={o.range.mode === 'locked' ? 'Range' : 'Default range'} error={errors.range}>
              <Select value={o.range.value} onChange={(e) => setOptions({ range: { ...o.range, value: e.target.value } })} options={ranges.map((k) => ({ value: k, label: rangeLabel(k) }))} />
            </Field>
            {o.range.mode === 'selectable' && (
              <>
                <Field label="Longest range">
                  <Select
                    value={o.range.maxSpan}
                    onChange={(e) => setOptions({ range: { ...o.range, maxSpan: e.target.value } })}
                    options={SHARE_RANGE_PRESETS.map((k) => ({ value: k, label: formatDuration((relativeRangeMs(k) ?? 0) / 1000) }))}
                  />
                </Field>
                <Field label="Furthest back">
                  <Select
                    value={o.range.maxLookback}
                    onChange={(e) => setOptions({ range: { ...o.range, maxLookback: e.target.value } })}
                    options={[...new Set([...LOOKBACKS, o.range.maxLookback])].map((k) => ({ value: k, label: `${formatDuration((relativeRangeMs(k) ?? 0) / 1000)} ago` }))}
                  />
                </Field>
              </>
            )}
          </FormGrid>
        </div>
      </Section>

      {dashboard.variables.length > 0 && (
        <Section title="Variables" description="Fixed variables can't be changed by viewers. Otherwise they pick one of the values you list (the first is the default).">
          <div className="flex flex-col divide-y divide-zinc-800/80 rounded-lg border border-zinc-800">
            {o.variables.map((rule) => {
              const variable = dashboard.variables.find((v) => v.name === rule.name)!;
              return (
                <VariableRuleRow
                  key={rule.name}
                  variable={variable}
                  rule={rule}
                  error={errors[`var:${rule.name}`]}
                  onChange={(next) => setOptions({ variables: o.variables.map((r) => (r.name === rule.name ? next : r)) })}
                />
              );
            })}
          </div>
        </Section>
      )}

      {kinds.length > 0 && (
        <Section title="Widgets" description="Hidden kinds are removed on the server: their queries never run for viewers.">
          <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
            {kinds.map((k) => (
              <Checkbox
                key={k}
                disabled={isWorkspaceWidgetType(k)}
                checked={!isWorkspaceWidgetType(k) && !o.hiddenKinds.includes(k)}
                onChange={(shown) => setOptions({ hiddenKinds: shown ? o.hiddenKinds.filter((x) => x !== k) : [...o.hiddenKinds, k] })}
                label={
                  <span>
                    {WIDGET_META[k as WidgetType]?.label ?? k}
                    {isWorkspaceWidgetType(k) && <span className="ml-1 text-[11px] text-zinc-500">(workspace only)</span>}
                    {k === 'log_stream' && <span className="ml-1 text-[11px] text-zinc-500">(may hold personal data)</span>}
                  </span>
                }
              />
            ))}
          </div>
        </Section>
      )}

      <Section title="Display">
        <FormGrid cols={3}>
          <Field label="Title" hint="Empty: the dashboard title." htmlFor="share-title">
            <Input id="share-title" value={o.title} maxLength={SHARE_LIMITS.title} placeholder={dashboard.title} onChange={(e) => setOptions({ title: e.target.value })} />
          </Field>
          <Field label="Auto refresh">
            <Select
              value={String(o.refreshSec)}
              onChange={(e) => setOptions({ refreshSec: Number(e.target.value) })}
              options={SHARE_REFRESH_CHOICES.map((s) => ({ value: String(s), label: s ? `Every ${formatDuration(s)}` : 'Off' }))}
            />
          </Field>
          <Field label="Theme">
            <SegmentedControl<'dark' | 'light'>
              value={o.theme}
              onChange={(theme) => setOptions({ theme })}
              options={[
                { value: 'dark', label: 'Dark' },
                { value: 'light', label: 'Light' },
              ]}
            />
          </Field>
        </FormGrid>
      </Section>

      {draft.kind === 'embed' && (
        <Section title="Sites allowed to embed it" description="Browsers refuse to show the embed on other sites. Empty: any site may embed it.">
          <Field error={errors.origins}>
            <TagInput
              value={o.allowedOrigins}
              onChange={(v) => setOptions({ allowedOrigins: v })}
              placeholder="https://wiki.example.com, https://*.example.com"
              max={SHARE_LIMITS.origins}
            />
          </Field>
        </Section>
      )}

      <div className="-mx-5 -mb-4 flex items-center justify-end gap-2 rounded-b-xl border-t border-zinc-800 bg-zinc-950/40 px-5 py-3">
        <Button variant="ghost" icon={<ArrowLeft />} onClick={onCancel} className="mr-auto">
          Back
        </Button>
        <Button type="submit" variant="primary" loading={busy}>
          {link ? 'Save changes' : draft.kind === 'embed' ? 'Create embed' : 'Create link'}
        </Button>
      </div>
    </form>
  );
}

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="text-[13px] font-semibold text-zinc-200">{title}</h3>
      {description && <p className="mt-0.5 text-xs text-zinc-500">{description}</p>}
      <div className="mt-2.5">{children}</div>
    </section>
  );
}

function VariableRuleRow({
  variable,
  rule,
  error,
  onChange,
}: {
  variable: TemplateVariable;
  rule: ShareVariableRule;
  error?: string;
  onChange: (r: ShareVariableRule) => void;
}) {
  const known = useVariableValues({ source: variable.source, tag: variable.tag, ...(variable.metric ? { metric: variable.metric } : {}) });
  const suggestions = useMemo(() => [ALL_VALUES, ...(known.data?.values.map((v) => v.value) ?? [])], [known.data]);
  const listId = `share-var-${variable.name}`;
  return (
    <div className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-start">
      <div className="flex w-44 shrink-0 items-center gap-2 pt-1">
        <code className="truncate text-xs text-zinc-200">${variable.name}</code>
        {variable.tag && variable.tag !== variable.name && <span className="truncate text-[11px] text-zinc-500">tag {variable.tag}</span>}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <SegmentedControl<'locked' | 'allowed'>
          size="sm"
          value={rule.mode}
          onChange={(mode) => onChange({ ...rule, mode, values: mode === 'locked' ? rule.values.slice(0, 1) : rule.values })}
          options={[
            { value: 'locked', label: 'Fixed' },
            { value: 'allowed', label: 'Viewers pick from' },
          ]}
          className="w-fit"
        />
        {rule.mode === 'locked' ? (
          <>
            <Input
              inputSize="sm"
              list={listId}
              value={rule.values[0] ?? ''}
              onChange={(e) => onChange({ ...rule, values: e.target.value ? [e.target.value] : [] })}
              placeholder="* (all values)"
              aria-label={`Value of ${variable.name}`}
            />
            <datalist id={listId}>
              {suggestions.map((s) => (
                <option key={s} value={s}>
                  {valueLabel(s)}
                </option>
              ))}
            </datalist>
          </>
        ) : (
          <TagInput value={rule.values} onChange={(values) => onChange({ ...rule, values })} suggestions={suggestions} placeholder="Add values (* for all)" max={SHARE_LIMITS.allowedValues} />
        )}
        {error && <p className="text-xs text-rose-400">{error}</p>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- one-time URL

function SecretView({ secret, dashboard, onDone }: { secret: ShareLinkSecret; dashboard: Dashboard; onDone: () => void }) {
  const l = secret.link;
  const snippet = embedSnippet(secret.url, { title: l.options.title || dashboard.title, theme: l.options.theme });
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-2 rounded-md border border-accent-500/25 bg-accent-500/5 px-3 py-2 text-xs text-zinc-300">
        <Copy className="mt-px size-3.5 shrink-0 text-accent-300" />
        <span>Copy it now: Opsvorn keeps only a fingerprint of the URL and can't show it again. If it gets lost, get a new URL from the link's menu.</span>
      </div>
      <Field label={l.kind === 'embed' ? 'Embed URL' : 'Share URL'}>
        <CopyField value={secret.url} />
      </Field>
      {l.kind === 'embed' && <CodeBlock code={snippet} label="HTML to paste in your site" wrap />}
      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
        <ModeBadge mode={l.mode} />
        <span>{audienceText(l)}</span>
        <span>·</span>
        <span>{l.options.range.mode === 'locked' ? rangeLabel(l.options.range.value) : `Viewers pick up to ${formatDuration((relativeRangeMs(l.options.range.maxSpan) ?? 0) / 1000)}`}</span>
        <span>·</span>
        <span>Expires: {l.expiresAt ? formatDateTime(l.expiresAt, { year: 'numeric' }) : 'never'}</span>
      </div>
      {l.mode === 'password' && <p className="text-xs text-zinc-400">Send the password through a different channel than the URL.</p>}
      {l.mode === 'invite' && <p className="text-xs text-zinc-400">Invited people enter their email on the page and get a sign-in code. Opsvorn doesn't email them until they ask.</p>}
      <div className="-mx-5 -mb-4 flex items-center justify-end gap-2 rounded-b-xl border-t border-zinc-800 bg-zinc-950/40 px-5 py-3">
        <ExternalA href={secret.url} className="mr-auto text-xs">
          Open in a new tab
        </ExternalA>
        <Button variant="primary" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- view log

function ViewLog({ link, onBack }: { link: ShareLink; onBack: () => void }) {
  const stats = useLinkViews(link.id);
  return (
    <div className="flex flex-col gap-4">
      {stats.isPending ? (
        <LoadingState />
      ) : stats.error ? (
        <ErrorState error={stats.error} onRetry={() => void stats.refetch()} />
      ) : (
        <>
          <div className="grid grid-cols-3 gap-2">
            {[
              ['Views', stats.data.total],
              ['Last 7 days', stats.data.last7d],
              ['Visitors', stats.data.visitors],
            ].map(([label, n]) => (
              <div key={label} className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
                <div className="text-[11px] text-zinc-500">{label}</div>
                <div className="tabular text-lg font-semibold text-zinc-100">{n}</div>
              </div>
            ))}
          </div>
          {stats.data.views.length ? (
            <div className="max-h-80 overflow-y-auto rounded-lg border border-zinc-800">
              <Table>
                <THead>
                  <TH>When</TH>
                  <TH>Visitor</TH>
                  <TH>Browser</TH>
                </THead>
                <tbody>
                  {stats.data.views.map((v, i) => (
                    <TR key={`${v.at}-${i}`}>
                      <TD className="text-xs whitespace-nowrap text-zinc-300" title={formatDateTime(v.at, { year: 'numeric', second: '2-digit' })}>
                        {relativeTime(v.at)}
                      </TD>
                      <TD className="text-xs">
                        {v.email ? <span className="text-zinc-200">{v.email}</span> : <span className="font-mono text-zinc-500">#{v.visitor.slice(0, 8)}</span>}
                      </TD>
                      <TD className="max-w-80 truncate text-[11px] text-zinc-500" title={v.agent}>
                        {browserName(v.agent)}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
          ) : (
            <EmptyState compact icon={<Eye />} title="Nobody opened it yet" description="Views show here with the time and a visitor fingerprint (a hash, not the IP address)." />
          )}
          <p className="text-[11px] text-zinc-500">One view per visitor every 30 minutes. Views older than {SHARE_LIMITS.viewLogDays} days are deleted.</p>
        </>
      )}
      <div className="-mx-5 -mb-4 flex items-center justify-between gap-2 rounded-b-xl border-t border-zinc-800 bg-zinc-950/40 px-5 py-3">
        <Button variant="ghost" icon={<ArrowLeft />} onClick={onBack}>
          Back
        </Button>
        <Badge>{pluralize(link.views, 'view')} in total</Badge>
      </div>
    </div>
  );
}

/** "Chrome on macOS" from a user agent. */
export function browserName(agent: string): string {
  if (!agent) return 'Unknown';
  if (/HeadlessChrome|Playwright|opsvorn-render/i.test(agent)) return 'Opsvorn renderer';
  const browser = /Edg\//.test(agent)
    ? 'Edge'
    : /Firefox\//.test(agent)
      ? 'Firefox'
      : /Chrome\//.test(agent)
        ? 'Chrome'
        : /Safari\//.test(agent)
          ? 'Safari'
          : /curl|wget|python|go-http/i.test(agent)
            ? 'Script'
            : 'Browser';
  const os = /iPhone|iPad/.test(agent) ? 'iOS' : /Android/.test(agent) ? 'Android' : /Mac OS X/.test(agent) ? 'macOS' : /Windows/.test(agent) ? 'Windows' : /Linux/.test(agent) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}
