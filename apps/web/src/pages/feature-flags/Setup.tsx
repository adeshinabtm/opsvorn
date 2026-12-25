import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Ban, Braces, Check, Ellipsis, FileCode2, Globe, KeyRound, Layers, Lock, Pencil, Plus, Server, Trash2, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { ENV_KEY_RE, type FlagEnvironment, type FlagSdkKey } from '@shared/flags';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, SegmentedControl, Select, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime, pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { flagsApi, FLAGS, useEnvironments, useFlagList, useSdkKeys, type EnvironmentPatch } from './api';
import { ENV_COLORS, EnvDot, EnvName, FlagsShell } from './parts';
import { browserSnippet, nodeSnippet, ofrepSnippet, openFeatureSnippet, scanScript, scanWorkflow } from './snippets';

const MAX_ENVIRONMENTS = 20;
type KeyKind = FlagSdkKey['kind'];

/** Environments, SDK keys, SDK quickstarts and the code reference scanner. */
export default function Setup() {
  useDocumentTitle('Setup · Feature flags');
  const isAdmin = useCan('admin');
  const envs = useEnvironments();
  const keys = useSdkKeys(isAdmin);
  const { hash } = useLocation();
  const settled = !envs.isLoading && !keys.isLoading;
  // Sections above the target grow when their data arrives, so scroll once they have.
  useEffect(() => {
    if (hash && settled) document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView({ block: 'start' });
  }, [hash, settled]);

  return (
    <FlagsShell title="Setup" description="Environments, SDK keys and code references. Connect services with the Opsvorn SDK, OpenFeature or any OFREP client.">
      <div className="space-y-6">
        {envs.isLoading ? (
          <LoadingState />
        ) : envs.error ? (
          <ErrorState error={envs.error} onRetry={() => void envs.refetch()} />
        ) : (
          <>
            <Environments envs={envs.data ?? []} keys={keys.data} isAdmin={isAdmin} />
            <SdkKeys envs={envs.data ?? []} keys={keys} isAdmin={isAdmin} />
          </>
        )}
        <Quickstart />
        <CodeRefs />
      </div>
    </FlagsShell>
  );
}

// ------------------------------------------------------------------------------- environments

function Environments({ envs, keys, isAdmin }: { envs: FlagEnvironment[]; keys: FlagSdkKey[] | undefined; isAdmin: boolean }) {
  const [editing, setEditing] = useState<FlagEnvironment | 'new' | null>(null);
  const reorder = useAction((order: string[]) => flagsApi.reorderEnvironments(order), { invalidate: [FLAGS] });
  const move = (index: number, by: -1 | 1) => {
    const order = envs.map((e) => e.key);
    const [k] = order.splice(index, 1);
    order.splice(index + by, 0, k!);
    reorder.mutate(order);
  };
  return (
    <SectionCard
      title="Environments"
      icon={<Layers />}
      description="Each environment has its own targeting, rollouts and SDK keys. Production environments drive cleanup checks. Turning a flag off never waits for approval."
      actions={
        isAdmin && (
          <Button size="sm" variant="primary" icon={<Plus />} disabled={envs.length >= MAX_ENVIRONMENTS} onClick={() => setEditing('new')}>
            Add environment
          </Button>
        )
      }
      bodyClassName=""
    >
      <Table>
        <THead>
          <TH>Environment</TH>
          <TH title="Cleanup checks and the flag list's headline state use production environments">Production</TH>
          <TH title="Changes other than turning a flag off need a second person's approval">Approval</TH>
          {keys && <TH>SDK keys</TH>}
          {isAdmin && <TH className="w-px" />}
        </THead>
        <tbody>
          {envs.map((env, i) => (
            <EnvRow
              key={env.key}
              env={env}
              isAdmin={isAdmin}
              keyCount={keys ? keys.filter((k) => k.envKey === env.key && !k.revokedAt).length : null}
              first={i === 0}
              last={i === envs.length - 1}
              only={envs.length === 1}
              moving={reorder.isPending}
              onMove={(by) => move(i, by)}
              onEdit={() => setEditing(env)}
            />
          ))}
        </tbody>
      </Table>
      {editing && <EnvironmentModal env={editing === 'new' ? null : editing} envs={envs} onClose={() => setEditing(null)} />}
    </SectionCard>
  );
}

function EnvRow({
  env,
  isAdmin,
  keyCount,
  first,
  last,
  only,
  moving,
  onMove,
  onEdit,
}: {
  env: FlagEnvironment;
  isAdmin: boolean;
  keyCount: number | null;
  first: boolean;
  last: boolean;
  only: boolean;
  moving: boolean;
  onMove: (by: -1 | 1) => void;
  onEdit: () => void;
}) {
  const update = useAction((patch: EnvironmentPatch) => flagsApi.updateEnvironment(env.key, patch), { invalidate: [FLAGS], success: (e) => `Updated ${e.name}` });
  const remove = useAction(() => flagsApi.deleteEnvironment(env.key), { invalidate: [FLAGS], success: `Deleted ${env.name}` });

  const setApproval = async (requireApproval: boolean) => {
    if (!requireApproval && env.production) {
      const ok = await confirmDialog({
        title: `Stop requiring approval in ${env.name}?`,
        message: `Responders can change targeting in ${env.name} without a second person reviewing it. Pending requests stay pending.`,
        confirmLabel: 'Stop requiring approval',
        danger: true,
      });
      if (!ok) return;
    }
    update.mutate({ requireApproval });
  };
  const confirmDelete = async () => {
    const ok = await confirmDialog({
      title: `Delete ${env.name}?`,
      message: `Every flag's targeting in ${env.name} is deleted, its pending and scheduled changes are cancelled and its SDK keys stop working${keyCount ? ` (${pluralize(keyCount, 'active key')})` : ''}. This cannot be undone.`,
      confirmLabel: 'Delete environment',
      danger: true,
      typeToConfirm: env.key,
    });
    if (ok) remove.mutate();
  };

  return (
    <TR>
      <TD>
        <div className="flex items-center gap-2">
          <EnvDot color={env.color} className="size-2.5" />
          <span className="font-medium text-zinc-100">{env.name}</span>
          <span className="font-mono text-[11px] text-zinc-500">{env.key}</span>
        </div>
      </TD>
      <TD>
        {isAdmin ? (
          <Toggle
            size="sm"
            checked={env.production}
            disabled={update.isPending}
            onChange={(production) => update.mutate({ production })}
            label={<span className="sr-only">Production</span>}
          />
        ) : env.production ? (
          <Badge tone="rose">Production</Badge>
        ) : (
          <span className="text-xs text-zinc-600">No</span>
        )}
      </TD>
      <TD>
        {isAdmin ? (
          <Toggle
            size="sm"
            checked={env.requireApproval}
            disabled={update.isPending}
            onChange={(on) => void setApproval(on)}
            label={<span className="sr-only">Require approval</span>}
          />
        ) : env.requireApproval ? (
          <Badge tone="amber">Required</Badge>
        ) : (
          <span className="text-xs text-zinc-600">Not required</span>
        )}
      </TD>
      {keyCount !== null && <TD className="tabular text-xs text-zinc-400">{keyCount || <span className="text-zinc-600">None</span>}</TD>}
      {isAdmin && (
        <TD>
          <div className="flex items-center justify-end gap-0.5">
            <IconButton label="Move up" size="sm" disabled={first || moving} onClick={() => onMove(-1)}>
              <ArrowUp />
            </IconButton>
            <IconButton label="Move down" size="sm" disabled={last || moving} onClick={() => onMove(1)}>
              <ArrowDown />
            </IconButton>
            <Menu
              trigger={({ toggle }) => (
                <IconButton label={`${env.name} actions`} size="sm" onClick={toggle}>
                  <Ellipsis />
                </IconButton>
              )}
              items={[
                { label: 'Edit…', icon: <Pencil />, onClick: onEdit },
                {
                  label: 'Delete…',
                  icon: <Trash2 />,
                  danger: true,
                  disabled: only,
                  hint: only ? 'The last environment' : undefined,
                  onClick: () => void confirmDelete(),
                },
              ]}
            />
          </div>
        </TD>
      )}
    </TR>
  );
}

const envSlug = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');

function EnvironmentModal({ env, envs, onClose }: { env: FlagEnvironment | null; envs: FlagEnvironment[]; onClose: () => void }) {
  const [name, setName] = useState(env?.name ?? '');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [color, setColor] = useState(env?.color ?? ENV_COLORS.find((c) => !envs.some((e) => e.color.toLowerCase() === c)) ?? ENV_COLORS[0]!);
  const [production, setProduction] = useState(env?.production ?? false);
  const [requireApproval, setRequireApproval] = useState(env?.requireApproval ?? false);
  const [copyFrom, setCopyFrom] = useState('');

  const effectiveKey = env ? env.key : keyTouched ? key : envSlug(name);
  const keyError =
    env || !effectiveKey
      ? null
      : !ENV_KEY_RE.test(effectiveKey)
        ? 'Lowercase letters, digits and "-", starting with a letter or digit (at most 32)'
        : envs.some((e) => e.key === effectiveKey)
          ? 'Another environment uses this key'
          : null;
  const save = useAction(
    () =>
      env
        ? flagsApi.updateEnvironment(env.key, { name: name.trim(), color, production, requireApproval })
        : flagsApi.createEnvironment({ key: effectiveKey, name: name.trim(), color, production, requireApproval, copyFrom: copyFrom || null }),
    { invalidate: [FLAGS], success: (e) => (env ? `Saved ${e.name}` : `Created ${e.name}`), onSuccess: onClose },
  );
  const canSave = !!name.trim() && !!effectiveKey && !keyError;
  const submit = () => {
    if (canSave) save.mutate();
  };

  return (
    <Modal
      open
      onClose={onClose}
      icon={<Layers />}
      title={env ? `Edit ${env.name}` : 'Add environment'}
      description={env ? undefined : 'Every flag gets a configuration in the new environment. SDK keys are created per environment.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!canSave} onClick={submit}>
            {env ? 'Save' : 'Add environment'}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <FormGrid>
          <Field label="Name" required>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="QA" maxLength={100} />
          </Field>
          <Field label="Key" error={keyError} hint={env ? 'Keys cannot change.' : !keyError && 'Used in SDK keys, URLs and the API.'}>
            <Input
              mono
              value={effectiveKey}
              disabled={!!env}
              onChange={(e) => {
                setKeyTouched(true);
                setKey(e.target.value);
              }}
              placeholder="qa"
              maxLength={32}
            />
          </Field>
        </FormGrid>
        <Field label="Color">
          <ColorPicker value={color} onChange={setColor} />
        </Field>
        {!env && (
          <Field label="Start from" hint="Copies each flag's on/off state, individual targets, rules and default rule.">
            <Select
              value={copyFrom}
              onChange={(e) => setCopyFrom(e.target.value)}
              options={[{ value: '', label: 'Every flag off' }, ...envs.map((e) => ({ value: e.key, label: `A copy of ${e.name}` }))]}
            />
          </Field>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Toggle checked={production} onChange={setProduction} label="Production" description="Used for cleanup checks and the flag list's headline state." />
          <Toggle checked={requireApproval} onChange={setRequireApproval} label="Require approval" description="Changes need a second person, except turning a flag off." />
        </div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function ColorPicker({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  const current = value.toLowerCase();
  const colors = ENV_COLORS.includes(current) ? ENV_COLORS : [...ENV_COLORS, current];
  return (
    <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Color">
      {colors.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={c === current}
          aria-label={c}
          title={c}
          onClick={() => onChange(c)}
          className={clsx(
            'focus-ring flex size-7 cursor-pointer items-center justify-center rounded-full ring-offset-2 ring-offset-zinc-900 transition-shadow',
            c === current ? 'ring-2 ring-zinc-200' : 'hover:ring-2 hover:ring-zinc-600',
          )}
          style={{ background: c }}
        >
          {c === current && <Check className="size-3.5 text-white" />}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------- SDK keys

const KIND_HELP: Record<KeyKind, string> = {
  server:
    'For backends. Downloads every flag in the environment and evaluates locally in microseconds, with no network call per check. Keep it secret, like a password.',
  client:
    'For browsers and mobile apps. Opsvorn evaluates client-side flags for one user at a time, so rules and segments never leave the server. Safe to ship in your app.',
};

function KindBadge({ kind }: { kind: KeyKind }) {
  return kind === 'server' ? (
    <Badge tone="violet" icon={<Server />}>
      Server
    </Badge>
  ) : (
    <Badge tone="sky" icon={<Globe />}>
      Client
    </Badge>
  );
}

function SdkKeys({ envs, keys, isAdmin }: { envs: FlagEnvironment[]; keys: ReturnType<typeof useSdkKeys>; isAdmin: boolean }) {
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ key: string; sdkKey: FlagSdkKey } | null>(null);
  const [editing, setEditing] = useState<FlagSdkKey | null>(null);
  if (!isAdmin) {
    return (
      <SectionCard title="SDK keys" icon={<KeyRound />}>
        <EmptyState
          compact
          icon={<Lock />}
          title="SDK keys are managed by admins"
          description="Ask an admin for a server key for your backend, or a client key for your web or mobile app."
        />
      </SectionCard>
    );
  }
  const list = keys.data ?? [];
  const createButton = (
    <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
      New SDK key
    </Button>
  );
  return (
    <SectionCard
      title="SDK keys"
      icon={<KeyRound />}
      description="Each key reads one environment. Server keys evaluate locally; client keys only see flags marked client-side."
      actions={list.length > 0 ? createButton : undefined}
      bodyClassName=""
    >
      {keys.isLoading ? (
        <LoadingState />
      ) : keys.error ? (
        <ErrorState error={keys.error} onRetry={() => void keys.refetch()} />
      ) : !list.length ? (
        <EmptyState
          compact
          icon={<KeyRound />}
          title="No SDK keys yet"
          description="Create a server key for each backend environment and a client key for each web or mobile app."
          action={createButton}
        />
      ) : (
        <Table>
          <THead>
            <TH>Name</TH>
            <TH>Environment</TH>
            <TH>Kind</TH>
            <TH>Key</TH>
            <TH className="hidden lg:table-cell">Allowed origins</TH>
            <TH>Last used</TH>
            <TH className="hidden md:table-cell">Created</TH>
            <TH className="w-px" />
          </THead>
          <tbody>
            {list.map((k) => (
              <KeyRow key={k.id} sdkKey={k} env={envs.find((e) => e.key === k.envKey)} onEdit={() => setEditing(k)} />
            ))}
          </tbody>
        </Table>
      )}
      {creating && (
        <NewKeyModal
          envs={envs}
          onClose={() => setCreating(false)}
          onCreated={(res) => {
            setCreating(false);
            setCreated(res);
          }}
        />
      )}
      {created && <KeyCreatedModal fullKey={created.key} sdkKey={created.sdkKey} env={envs.find((e) => e.key === created.sdkKey.envKey)} onClose={() => setCreated(null)} />}
      {editing && <EditKeyModal sdkKey={editing} onClose={() => setEditing(null)} />}
    </SectionCard>
  );
}

function KeyRow({ sdkKey: k, env, onEdit }: { sdkKey: FlagSdkKey; env: FlagEnvironment | undefined; onEdit: () => void }) {
  const revoke = useAction(() => flagsApi.revokeSdkKey(k.id), { invalidate: [FLAGS], success: `Revoked ${k.name}` });
  const remove = useAction(() => flagsApi.deleteSdkKey(k.id), { invalidate: [FLAGS], success: `Deleted ${k.name}` });
  const revoked = !!k.revokedAt;
  return (
    <TR className={clsx(revoked && 'text-zinc-500')}>
      <TD className={clsx('font-medium', revoked ? 'text-zinc-500 line-through decoration-zinc-600' : 'text-zinc-100')}>{k.name}</TD>
      <TD className="text-xs">{env ? <EnvName env={env} /> : <span className="font-mono">{k.envKey}</span>}</TD>
      <TD>
        <KindBadge kind={k.kind} />
      </TD>
      <TD>
        <code className="font-mono text-xs text-zinc-400">{k.prefix}…</code>
      </TD>
      <TD className="hidden max-w-56 text-xs lg:table-cell">
        {k.kind === 'server' ? (
          <span className="text-zinc-600">Not used</span>
        ) : k.allowedOrigins.length ? (
          <span className="block truncate font-mono text-zinc-400" title={k.allowedOrigins.join('\n')}>
            {k.allowedOrigins.join(', ')}
          </span>
        ) : (
          <span className="text-amber-300/90">Any origin</span>
        )}
      </TD>
      <TD className="text-xs text-zinc-400">
        {revoked ? (
          <Badge tone="rose" icon={<Ban />} title={`Revoked ${formatDateTime(k.revokedAt!)}`}>
            Revoked
          </Badge>
        ) : (
          <RelativeTime value={k.lastUsedAt} fallback="Never" />
        )}
      </TD>
      <TD className="hidden text-xs text-zinc-500 md:table-cell" title={formatDateTime(k.createdAt)}>
        <RelativeTime value={k.createdAt} />
      </TD>
      <TD>
        <div className="flex items-center justify-end">
          {revoked ? (
            <IconButton
              label="Delete"
              size="sm"
              disabled={remove.isPending}
              onClick={async () => {
                if (await confirmDialog({ title: `Delete ${k.name}?`, message: 'The revoked key disappears from this list.', confirmLabel: 'Delete key', danger: true })) remove.mutate();
              }}
            >
              <Trash2 />
            </IconButton>
          ) : (
            <Menu
              trigger={({ toggle }) => (
                <IconButton label={`${k.name} actions`} size="sm" onClick={toggle}>
                  <Ellipsis />
                </IconButton>
              )}
              items={[
                { label: k.kind === 'client' ? 'Edit name and origins…' : 'Rename…', icon: <Pencil />, onClick: onEdit },
                {
                  label: 'Revoke…',
                  icon: <Ban />,
                  danger: true,
                  onClick: async () => {
                    const ok = await confirmDialog({
                      title: `Revoke ${k.name}?`,
                      message: `SDKs using this key get 401 errors right away and keep serving their last known values or the defaults in code. Open streams close. This cannot be undone.`,
                      confirmLabel: 'Revoke key',
                      danger: true,
                    });
                    if (ok) revoke.mutate();
                  },
                },
              ]}
            />
          )}
        </div>
      </TD>
    </TR>
  );
}

const ORIGIN_RE = /^(\*|https?:\/\/(\*\.)?[a-z0-9.-]+(:\d{1,5})?)$/i;

function parseOrigins(text: string): { origins: string[]; error: string | null } {
  const origins = text
    .split(/[\s,]+/)
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const bad = origins.find((o) => !ORIGIN_RE.test(o));
  if (bad) return { origins, error: `Not an origin: ${bad}. Use https://app.example.com, https://*.example.com or *` };
  if (origins.length > 50) return { origins, error: 'At most 50 origins' };
  return { origins, error: null };
}

function NewKeyModal({ envs, onClose, onCreated }: { envs: FlagEnvironment[]; onClose: () => void; onCreated: (res: { key: string; sdkKey: FlagSdkKey }) => void }) {
  const [name, setName] = useState('');
  const [envKey, setEnvKey] = useState((envs.find((e) => e.production) ?? envs[0])?.key ?? '');
  const [kind, setKind] = useState<KeyKind>('server');
  const [originsText, setOriginsText] = useState('');
  const origins = parseOrigins(originsText);
  const env = envs.find((e) => e.key === envKey);
  const create = useAction(() => flagsApi.createSdkKey({ name: name.trim(), envKey, kind, allowedOrigins: kind === 'client' ? origins.origins : [] }), {
    invalidate: [FLAGS],
    onSuccess: onCreated,
  });
  const canCreate = !!envKey && (kind === 'server' || !origins.error);
  const submit = () => {
    if (canCreate) create.mutate();
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<KeyRound />}
      title="New SDK key"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} disabled={!canCreate} onClick={submit}>
            Create key
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Kind">
          <SegmentedControl
            className="self-start"
            value={kind}
            onChange={setKind}
            options={[
              { value: 'server', label: 'Server', icon: <Server /> },
              { value: 'client', label: 'Client', icon: <Globe /> },
            ]}
          />
          <p className="mt-2 text-xs text-zinc-400">{KIND_HELP[kind]}</p>
        </Field>
        <FormGrid>
          <Field label="Environment" required>
            <Select value={envKey} onChange={(e) => setEnvKey(e.target.value)} options={envs.map((e) => ({ value: e.key, label: e.name }))} />
          </Field>
          <Field label="Name" hint="Where the key is used.">
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={env ? `${env.name} ${kind === 'server' ? 'backend' : 'web app'}` : ''} maxLength={100} />
          </Field>
        </FormGrid>
        {kind === 'client' && (
          <Field label="Allowed origins" error={origins.error} hint={!origins.error && 'One per line. Browsers on other origins are rejected; leave empty to allow any origin.'}>
            <Textarea mono rows={3} value={originsText} onChange={(e) => setOriginsText(e.target.value)} placeholder={'https://app.example.com\nhttps://*.example.com'} />
          </Field>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function KeyCreatedModal({ fullKey, sdkKey, env, onClose }: { fullKey: string; sdkKey: FlagSdkKey; env: FlagEnvironment | undefined; onClose: () => void }) {
  const origin = window.location.origin;
  const flagKey = useExampleFlag();
  return (
    <Modal
      open
      onClose={onClose}
      dismissable={false}
      size="lg"
      icon={<KeyRound />}
      title={`SDK key “${sdkKey.name}” created`}
      description={
        <span className="inline-flex items-center gap-1.5">
          <KindBadge kind={sdkKey.kind} /> key for {env ? <EnvName env={env} className="text-zinc-300" /> : sdkKey.envKey}
        </span>
      }
      footer={
        <Button variant="primary" onClick={onClose}>
          I’ve saved the key
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
          <TriangleAlert className="mt-px size-4 shrink-0" />
          <span>
            This key is shown only once.{' '}
            {sdkKey.kind === 'server' ? 'Store it in your secret manager.' : 'It is safe to ship in your app, but keep a copy: you cannot see it again.'} If you lose it, revoke it and
            create a new one.
          </span>
        </div>
        <Field label="SDK key">
          <CopyField value={fullKey} />
        </Field>
        {sdkKey.kind === 'server' ? (
          <>
            <CodeBlock label="Environment" code={`export OPSVORN_FLAGS_KEY=${fullKey}`} />
            <CodeBlock label="Node.js" code={nodeSnippet(origin, flagKey)} />
          </>
        ) : (
          <CodeBlock label="Browser" code={browserSnippet(origin, flagKey, fullKey)} />
        )}
      </div>
    </Modal>
  );
}

function EditKeyModal({ sdkKey, onClose }: { sdkKey: FlagSdkKey; onClose: () => void }) {
  const [name, setName] = useState(sdkKey.name);
  const [originsText, setOriginsText] = useState(sdkKey.allowedOrigins.join('\n'));
  const origins = parseOrigins(originsText);
  const client = sdkKey.kind === 'client';
  const save = useAction(() => flagsApi.updateSdkKey(sdkKey.id, { name: name.trim(), ...(client ? { allowedOrigins: origins.origins } : {}) }), {
    invalidate: [FLAGS],
    success: 'SDK key saved',
    onSuccess: onClose,
  });
  const canSave = !!name.trim() && (!client || !origins.error);
  const submit = () => {
    if (canSave) save.mutate();
  };
  return (
    <Modal
      open
      onClose={onClose}
      size={client ? 'md' : 'sm'}
      icon={<Pencil />}
      title={client ? 'Edit SDK key' : 'Rename SDK key'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!canSave} onClick={submit}>
            Save
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field label="Name" required>
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
        </Field>
        {client && (
          <Field label="Allowed origins" error={origins.error} hint={!origins.error && 'One per line; leave empty to allow any origin. Applies within 30 seconds.'}>
            <Textarea mono rows={4} value={originsText} onChange={(e) => setOriginsText(e.target.value)} placeholder={'https://app.example.com\nhttps://*.example.com'} />
          </Field>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------- quickstart

/** A boolean flag from this organization for the code samples, or a made-up one. */
function useExampleFlag(): string {
  const list = useFlagList(false);
  return list.data?.flags.find((f) => f.type === 'boolean' && !f.archived)?.key ?? 'new-checkout';
}

type Lang = 'node' | 'browser' | 'openfeature' | 'ofrep';

function Quickstart() {
  const [lang, setLang] = useState<Lang>('node');
  const origin = window.location.origin;
  const flagKey = useExampleFlag();
  const samples: Record<Lang, { code: string; label: string; note: string }> = {
    node: {
      label: 'app.mjs (server key)',
      code: nodeSnippet(origin, flagKey),
      note: 'Node.js 18 or later, no dependencies. Flags update over a stream within a second of a change; if Opsvorn is unreachable the SDK keeps the last rules it had.',
    },
    browser: {
      label: 'index.html (client key)',
      code: browserSnippet(origin, flagKey),
      note: 'The page sees only flags marked client-side, already evaluated for the context you pass. Use sdk.mjs with a bundler.',
    },
    openfeature: {
      label: 'OpenFeature provider',
      code: openFeatureSnippet(origin, flagKey),
      note: 'The provider supports every OpenFeature evaluation type, hooks, context changes and tracking.',
    },
    ofrep: {
      label: 'OFREP over HTTP',
      code: ofrepSnippet(origin, flagKey),
      note: `Any OpenFeature OFREP provider (Go, Java, .NET, Python, JavaScript and more) works with the base URL ${origin} and an Authorization: Bearer header.`,
    },
  };
  const s = samples[lang];
  return (
    <SectionCard
      title="Connect an app"
      icon={<Braces />}
      description={
        <>
          Exposures are counted automatically. Add <code className="font-mono text-zinc-400">feature_flag.&lt;key&gt;</code> = variation to your spans so guards and the Monitoring tab can
          compare error rates and latency per variation.
        </>
      }
      bodyClassName=""
    >
      <Tabs
        className="px-2"
        value={lang}
        onChange={setLang}
        tabs={[
          { value: 'node', label: 'Node.js' },
          { value: 'browser', label: 'Browser' },
          { value: 'openfeature', label: 'OpenFeature' },
          { value: 'ofrep', label: 'OFREP' },
        ]}
      />
      <div className="space-y-2 p-4">
        <CodeBlock label={s.label} code={s.code} />
        <p className="text-xs text-zinc-500">{s.note}</p>
      </div>
    </SectionCard>
  );
}

function CodeRefs() {
  const origin = window.location.origin;
  return (
    <div id="code-refs" className="scroll-mt-4">
      <SectionCard
        title="Code references"
        icon={<FileCode2 />}
        description="Find where each flag is used, so Cleanup can show which flags are safe to remove and flag pages link to the code."
        bodyClassName="space-y-3 p-4"
      >
        <ol className="list-decimal space-y-1.5 pl-5 text-xs text-zinc-400 marker:text-zinc-600">
          <li>
            Create an API key with the Responder role in{' '}
            <Link to="/profile?tab=api-keys" className="text-accent-300 hover:underline">
              Profile → API keys
            </Link>{' '}
            and store it as the <code className="font-mono text-zinc-300">OPSVORN_API_KEY</code> secret of your repository.
          </li>
          <li>
            Add <code className="font-mono text-zinc-300">scripts/scan-flags.mjs</code>. It finds flag keys written as string literals with{' '}
            <code className="font-mono text-zinc-300">git grep</code> and uploads the matches. No dependencies.
          </li>
          <li>Run it on every push to your main branch. Each upload replaces the references stored for that repository and branch.</li>
        </ol>
        <CodeBlock label="scripts/scan-flags.mjs" code={scanScript(origin)} />
        <CodeBlock label=".github/workflows/flag-refs.yml" code={scanWorkflow(origin)} />
      </SectionCard>
    </div>
  );
}
