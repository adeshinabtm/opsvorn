import clsx from 'clsx';
import { CircleAlert, CircleCheck, KeyRound, MoreHorizontal, Pencil, Plug, Plus, RefreshCw, RotateCcw, Trash2, Zap } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import {
  AUTO_SEVERITIES,
  CONNECTION_FIELDS,
  CONNECTION_KINDS,
  CONNECTION_META,
  type AutoSeverity,
  type CaseConnection,
  type ConnectionField,
  type ConnectionKind,
} from '@shared/cases';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, RelativeTime } from '../../components/data';
import { Field, Input, Select, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { casesApi, useConnections, type ConnectionInput } from './api';
import { TicketGlyph } from './common';

const SEVERITY_LABEL: Record<AutoSeverity, string> = {
  off: 'Off: only when someone asks',
  any: 'Every incident',
  'SEV-1': 'SEV-1 only',
  'SEV-2': 'SEV-2 and worse',
  'SEV-3': 'SEV-3 and worse',
  'SEV-4': 'SEV-4 and worse',
  'SEV-5': 'Every severity (SEV-5 and worse)',
};

const INVALIDATE = ['cases', 'incident-integrations'];

function identityText(c: CaseConnection): string | null {
  const id = c.identity as Record<string, string | undefined>;
  switch (c.kind) {
    case 'jira':
      return id.displayName ? `Signed in as ${id.displayName}` : null;
    case 'servicenow':
      return id.user ? `${id.user} on ${id.instance ?? 'the instance'}` : null;
    case 'slack':
      return id.team ? `@${id.user ?? 'opsvorn'} in ${id.team}` : null;
    default:
      return null;
  }
}

/** Slack app manifest with the request URLs of this workspace filled in. */
export function slackManifest(c: CaseConnection): string {
  const commands = c.hookUrls.find((h) => /slash/i.test(h.label))?.url ?? '';
  const events = c.hookUrls.find((h) => /event/i.test(h.label))?.url ?? '';
  return `display_information:
  name: Opsvorn
  description: Incident channels, timeline mirroring and the /opsvorn command
  background_color: "#18181b"
features:
  bot_user:
    display_name: Opsvorn
    always_online: true
  slash_commands:
    - command: /opsvorn
      url: ${commands}
      description: Declare and run incidents
      usage_hint: declare <title> [sev1-5] | status | sev | role | note | resolve
      should_escape: false
oauth_config:
  scopes:
    bot:
      - channels:history
      - channels:manage
      - channels:read
      - chat:write
      - commands
      - groups:history
      - groups:read
      - groups:write
      - pins:read
      - pins:write
      - reactions:read
      - users:read
      - users:read.email
settings:
  event_subscriptions:
    request_url: ${events}
    bot_events:
      - pin_added
      - reaction_added
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
`;
}

function StatusBadge({ c }: { c: CaseConnection }) {
  if (!c.enabled) return <Badge>Disabled</Badge>;
  if (c.status === 'ok')
    return (
      <Badge tone="emerald" icon={<CircleCheck />}>
        Connected
      </Badge>
    );
  if (c.status === 'error')
    return (
      <Badge tone="rose" icon={<CircleAlert />}>
        Error
      </Badge>
    );
  return <Badge tone="amber">Not tested</Badge>;
}

// ------------------------------------------------------------------ form

type Draft = { name: string; enabled: boolean; config: Record<string, unknown>; secrets: Record<string, string | null> };

function initialDraft(kind: ConnectionKind, c?: CaseConnection): Draft {
  const config: Record<string, unknown> = {};
  for (const f of CONNECTION_FIELDS[kind]) if (!f.secret) config[f.key] = c?.config[f.key] ?? f.default ?? (f.type === 'boolean' ? false : '');
  return { name: c?.name ?? CONNECTION_META[kind].label, enabled: c?.enabled ?? true, config, secrets: {} };
}

function SecretField({ f, isSet, value, onChange }: { f: ConnectionField; isSet: boolean; value: string | null | undefined; onChange: (v: string | null | undefined) => void }) {
  // undefined: keep the stored value; null: clear it; a string: replace it.
  if (isSet && value === undefined) {
    return (
      <div className="flex items-center gap-2">
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950/60 px-2.5 text-xs text-zinc-400">
          <KeyRound className="size-3.5 text-emerald-400" /> Stored securely
        </div>
        <Button size="sm" onClick={() => onChange('')}>
          Replace
        </Button>
        {!f.required && (
          <Button size="sm" variant="ghost" onClick={() => onChange(null)}>
            Clear
          </Button>
        )}
      </div>
    );
  }
  if (value === null) {
    return (
      <div className="flex items-center gap-2">
        <div className="flex h-8 flex-1 items-center rounded-md border border-dashed border-zinc-700 px-2.5 text-xs text-zinc-500">Cleared on save</div>
        <Button size="sm" variant="ghost" onClick={() => onChange(undefined)}>
          Undo
        </Button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Input id={`conn-${f.key}`} type="password" autoComplete="new-password" value={value ?? ''} onChange={(e) => onChange(e.target.value)} placeholder={f.placeholder} className="flex-1" mono />
      {isSet && (
        <Button size="sm" variant="ghost" onClick={() => onChange(undefined)}>
          Keep current
        </Button>
      )}
    </div>
  );
}

function ConnectionModal({ kind, conn, onClose }: { kind: ConnectionKind; conn?: CaseConnection; onClose: () => void }) {
  const [d, setD] = useState<Draft>(() => initialDraft(kind, conn));
  const fields = CONNECTION_FIELDS[kind];
  const setConfig = (k: string, v: unknown) => setD((p) => ({ ...p, config: { ...p.config, [k]: v } }));
  const save = useAction(
    (body: ConnectionInput) => (conn ? casesApi.updateConnection(conn.id, body) : casesApi.createConnection({ ...body, kind })),
    { invalidate: INVALIDATE, success: conn ? 'Connection saved' : `${CONNECTION_META[kind].label} connected; run Test to check it`, onSuccess: () => onClose() },
  );
  const missing = fields.filter((f) => {
    if (!f.required) return false;
    if (f.secret) return conn?.secretsSet.includes(f.key) ? d.secrets[f.key] === null || d.secrets[f.key] === '' : !d.secrets[f.key];
    return !String(d.config[f.key] ?? '').trim();
  });
  const submit = () => {
    const secrets: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(d.secrets)) if (v === null || (typeof v === 'string' && v.trim())) secrets[k] = v === null ? null : v.trim();
    const config = Object.fromEntries(Object.entries(d.config).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
    save.mutate({ name: d.name.trim() || CONNECTION_META[kind].label, enabled: d.enabled, config, secrets });
  };
  const showEmail = kind !== 'jira' || d.config.authType !== 'bearer';
  return (
    <Modal
      open
      onClose={() => onClose()}
      size="lg"
      icon={<TicketGlyph kind={kind} />}
      title={conn ? `Edit ${conn.name}` : `Connect ${CONNECTION_META[kind].label}`}
      description={CONNECTION_META[kind].description}
      footer={
        <>
          {missing.length > 0 && <span className="mr-auto text-xs text-zinc-500">Required: {missing.map((f) => f.label).join(', ')}</span>}
          <Button variant="ghost" onClick={() => onClose()}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={save.isPending} disabled={missing.length > 0}>
            {conn ? 'Save' : 'Connect'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (!missing.length) submit();
        }}
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label="Name" htmlFor="conn-name" hint="Shown when picking a connection">
            <Input id="conn-name" data-autofocus value={d.name} onChange={(e) => setD((p) => ({ ...p, name: e.target.value }))} maxLength={100} />
          </Field>
          <Toggle checked={d.enabled} onChange={(enabled) => setD((p) => ({ ...p, enabled }))} label="Enabled" className="pb-1.5" />
        </div>
        {fields.map((f) => {
          if (f.key === 'email' && !showEmail) return null;
          const id = `conn-${f.key}`;
          if (f.type === 'boolean')
            return <Toggle key={f.key} checked={Boolean(d.config[f.key])} onChange={(v) => setConfig(f.key, v)} label={f.label} description={f.help} />;
          return (
            <Field key={f.key} label={f.label} htmlFor={id} hint={f.help} required={f.required}>
              {f.secret ? (
                <SecretField
                  f={f}
                  isSet={Boolean(conn?.secretsSet.includes(f.key))}
                  value={d.secrets[f.key]}
                  onChange={(v) =>
                    setD((p) => {
                      const secrets = { ...p.secrets };
                      if (v === undefined) delete secrets[f.key];
                      else secrets[f.key] = v;
                      return { ...p, secrets };
                    })
                  }
                />
              ) : f.type === 'select' ? (
                <Select id={id} value={String(d.config[f.key] ?? '')} onChange={(e) => setConfig(f.key, e.target.value)} options={f.options ?? []} />
              ) : f.type === 'severity' ? (
                <Select
                  id={id}
                  value={String(d.config[f.key] ?? 'off')}
                  onChange={(e) => setConfig(f.key, e.target.value)}
                  options={AUTO_SEVERITIES.map((s) => ({ value: s, label: SEVERITY_LABEL[s] }))}
                />
              ) : f.type === 'textarea' ? (
                <Textarea id={id} value={String(d.config[f.key] ?? '')} onChange={(e) => setConfig(f.key, e.target.value)} placeholder={f.placeholder} rows={3} />
              ) : (
                <Input
                  id={id}
                  type={f.type === 'url' ? 'url' : 'text'}
                  value={String(d.config[f.key] ?? '')}
                  onChange={(e) => setConfig(f.key, e.target.value)}
                  placeholder={f.placeholder}
                  mono={f.type === 'url'}
                />
              )}
            </Field>
          );
        })}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ list

function ConnectionRow({ c, onEdit }: { c: CaseConnection; onEdit: () => void }) {
  const [manifest, setManifest] = useState(false);
  const test = useAction(() => casesApi.testConnection(c.id), {
    invalidate: ['cases'],
    silent: true,
    onSuccess: (r) => (r.ok ? toast.success(r.message) : toast.error('Connection test failed', { description: r.message })),
    onError: (err) => toast.error('Connection test failed', { description: errorMessage(err) }),
  });
  const toggle = useAction((enabled: boolean) => casesApi.updateConnection(c.id, { enabled }), { invalidate: INVALIDATE, success: (_d, on) => (on ? `${c.name} enabled` : `${c.name} disabled`) });
  const rotate = useAction(() => casesApi.rotateHook(c.id), { invalidate: ['cases'], success: 'New webhook address issued' });
  const remove = useAction(() => casesApi.deleteConnection(c.id), { invalidate: INVALIDATE, success: `${c.name} removed` });
  const who = identityText(c);
  const hasHook = c.kind === 'jira' || c.kind === 'servicenow';
  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[13px] font-medium text-zinc-100">{c.name}</span>
        <StatusBadge c={c} />
        {who && <span className="text-xs text-zinc-400">{who}</span>}
        {c.checkedAt && (
          <span className="text-[11px] text-zinc-500">
            checked <RelativeTime value={c.checkedAt} />
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <Button size="sm" icon={<Zap />} onClick={() => test.mutate()} loading={test.isPending}>
            Test
          </Button>
          <Button size="sm" variant="ghost" icon={<Pencil />} onClick={onEdit}>
            Edit
          </Button>
          <Menu
            align="right"
            width="w-56"
            items={[
              { label: c.enabled ? 'Disable' : 'Enable', icon: <RefreshCw />, onClick: () => toggle.mutate(!c.enabled) },
              ...(hasHook
                ? [
                    {
                      label: 'Issue a new webhook address',
                      icon: <RotateCcw />,
                      onClick: async () => {
                        if (
                          await confirmDialog({
                            title: 'Issue a new webhook address?',
                            message: `The current address stops working right away. Update the ${c.kind === 'jira' ? 'Jira webhook' : 'ServiceNow business rule'} with the new one.`,
                            confirmLabel: 'Issue new address',
                          })
                        )
                          rotate.mutate();
                      },
                    },
                  ]
                : []),
              'divider' as const,
              {
                label: 'Remove',
                icon: <Trash2 />,
                danger: true,
                onClick: async () => {
                  if (
                    await confirmDialog({
                      title: `Remove ${c.name}?`,
                      message: 'Projects syncing with it stop syncing, and tickets, channels and cards it created stop updating. The remote records stay.',
                      confirmLabel: 'Remove',
                      danger: true,
                    })
                  )
                    remove.mutate();
                },
              },
            ]}
            trigger={({ toggle: open }) => (
              <Button size="sm" variant="ghost" onClick={open} aria-label={`${c.name} actions`}>
                <MoreHorizontal className="size-4" />
              </Button>
            )}
          />
        </div>
      </div>
      {c.status === 'error' && c.lastError && <div className="rounded-md border border-rose-500/20 bg-rose-500/8 px-3 py-2 text-xs text-rose-200">{c.lastError}</div>}
      {c.hookUrls.length > 0 && (
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          {c.hookUrls.map((h) => (
            <div key={h.label} className="min-w-0">
              <div className="mb-1 text-[11px] text-zinc-500">{h.label}</div>
              <CopyField value={h.url} />
            </div>
          ))}
        </div>
      )}
      {c.kind === 'slack' && (
        <div>
          <button type="button" onClick={() => setManifest((v) => !v)} className="cursor-pointer text-xs text-accent-300 hover:underline">
            {manifest ? 'Hide the Slack app manifest' : 'Show the Slack app manifest'}
          </button>
          {manifest && <CodeBlock className="mt-2" label="Paste into api.slack.com/apps → Create New App → From a manifest" code={slackManifest(c)} />}
        </div>
      )}
    </li>
  );
}

const KIND_HELP: Record<ConnectionKind, string> = {
  jira: 'Projects open Jira issues for cases; incidents can get one too. Status, priority and comments sync both ways through the webhook.',
  servicenow: 'Cases and incidents open ServiceNow incidents. A business rule posts changes back to Opsvorn.',
  slack: 'Incidents get a dedicated channel with the responders invited, updates mirrored and the /opsvorn command.',
  teams: 'An adaptive card goes to a Teams channel when an incident is declared and on every update.',
  bridge: 'Every incident gets a meeting link before anyone is paged, so pages and channels include it.',
};

export default function ConnectionsPanel() {
  const isAdmin = useCan('admin');
  const q = useConnections(isAdmin);
  const [editing, setEditing] = useState<{ kind: ConnectionKind; conn?: CaseConnection } | null>(null);
  if (!isAdmin)
    return <EmptyState icon={<Plug />} title="Admins manage connections" description="Ask an admin to connect Jira, ServiceNow, Slack, Microsoft Teams or a video bridge." />;
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const list = q.data ?? [];
  return (
    <div className="flex flex-col gap-4">
      <p className="max-w-3xl text-[13px] leading-relaxed text-zinc-400">
        Connections are shared by case projects and incidents. Notification channels such as email, SMS and webhooks live in{' '}
        <Link to="/channels" className="text-accent-300 hover:underline">
          Channels
        </Link>
        .
      </p>
      {CONNECTION_KINDS.map((kind) => {
        const conns = list.filter((c) => c.kind === kind);
        return (
          <Card key={kind} className="overflow-hidden">
            <div className={clsx('flex items-start gap-3 px-4 py-3', conns.length && 'border-b border-zinc-800/80')}>
              <TicketGlyph kind={kind} className="mt-0.5 !size-7 !text-[13px]" />
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-semibold text-zinc-100">{CONNECTION_META[kind].label}</h3>
                <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{KIND_HELP[kind]}</p>
              </div>
              <Button size="sm" icon={<Plus />} onClick={() => setEditing({ kind })}>
                {conns.length ? 'Add another' : 'Connect'}
              </Button>
            </div>
            {conns.length > 0 && (
              <ul className="divide-y divide-zinc-800/70">
                {conns.map((c) => (
                  <ConnectionRow key={c.id} c={c} onEdit={() => setEditing({ kind, conn: c })} />
                ))}
              </ul>
            )}
          </Card>
        );
      })}
      {editing && (
        <ConnectionModal kind={editing.kind} conn={editing.conn} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}
