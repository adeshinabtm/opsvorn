import clsx from 'clsx';
import { CircleCheck, CircleX, Ellipsis, Pencil, Plug, Plus, ShieldCheck, Trash2, Zap } from 'lucide-react';
import { useState } from 'react';
import { CONNECTION_INFO, CONNECTION_KINDS, fieldVisible, type ConnectionField, type ConnectionKind, type ConnectionSummary } from '@shared/workflows';
import { EmptyState, PageHeader, QueryState, RelativeTime, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, Select, Textarea, Toggle } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Button, Card } from '../../components/ui';
import { errorMessage } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { useConnections, WF, wfApi, type ConnectionInput, type ConnectionTestResult } from './api';
import { ConnectionGlyph, WorkflowsNav } from './common';

const INVALIDATE = [WF.connections, WF.options];

export default function ConnectionsPage() {
  useDocumentTitle('Workflow connections');
  const isAdmin = useCan('admin');
  const conns = useConnections();
  const [editing, setEditing] = useState<ConnectionSummary | 'new' | null>(null);
  const remove = useAction((id: string) => wfApi.deleteConnection(id), { invalidate: INVALIDATE, success: 'Connection deleted' });
  const test = useAction((id: string) => wfApi.testConnection(id), {
    invalidate: [WF.connections],
    onSuccess: (r) => (r.ok ? toast.success('Connection works', { description: r.message }) : toast.error('Connection failed', { description: r.message })),
  });

  return (
    <>
      <PageHeader
        title="Workflows"
        description="Credentials for the systems workflow steps call. Secrets are encrypted at rest and never shown again after saving."
        actions={
          isAdmin && (
            <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              New connection
            </Button>
          )
        }
      />
      <WorkflowsNav />
      <QueryState query={conns}>
        {(rows) =>
          rows.length ? (
            <Card>
              <Table>
                <THead>
                  <TH>Connection</TH>
                  <TH>Settings</TH>
                  <TH>Secrets</TH>
                  <TH>Used by</TH>
                  <TH>Last used</TH>
                  <TH className="w-10" />
                </THead>
                <tbody>
                  {rows.map((c) => (
                    <TR key={c.id} onClick={isAdmin ? () => setEditing(c) : undefined}>
                      <TD>
                        <div className="flex items-center gap-3">
                          <ConnectionGlyph kind={c.kind} />
                          <div className="min-w-0">
                            <div className="font-medium text-zinc-100">{c.name}</div>
                            <div className="max-w-xs truncate text-xs text-zinc-500">{c.description || CONNECTION_INFO[c.kind].label}</div>
                          </div>
                        </div>
                      </TD>
                      <TD className="max-w-0 min-w-56">
                        <div className="truncate font-mono text-xs text-zinc-400">{summarizeConfig(c) || '—'}</div>
                      </TD>
                      <TD>
                        {c.secrets.length ? (
                          <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
                            <ShieldCheck className="size-3.5 text-emerald-400" />
                            {c.secrets.map((k) => labelOf(c.kind, k)).join(', ')}
                          </span>
                        ) : (
                          <span className="text-xs text-zinc-600">none</span>
                        )}
                      </TD>
                      <TD className="text-xs text-zinc-400">{c.usedBy ? pluralize(c.usedBy, 'workflow') : <span className="text-zinc-600">unused</span>}</TD>
                      <TD className="text-xs text-zinc-400">
                        <RelativeTime value={c.lastUsedAt} fallback="never" />
                      </TD>
                      <TD onClick={(e) => e.stopPropagation()}>
                        {isAdmin && (
                          <Menu
                            align="right"
                            trigger={({ toggle }) => (
                              <button type="button" onClick={toggle} className="grid size-7 cursor-pointer place-items-center rounded-md text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200" aria-label="Actions">
                                <Ellipsis className="size-4" />
                              </button>
                            )}
                            items={[
                              { label: 'Edit', icon: <Pencil />, onClick: () => setEditing(c) },
                              { label: 'Test', icon: <Zap />, onClick: () => test.mutate(c.id) },
                              'divider',
                              {
                                label: 'Delete',
                                icon: <Trash2 />,
                                danger: true,
                                disabled: c.usedBy > 0,
                                hint: c.usedBy ? 'in use' : undefined,
                                onClick: async () => {
                                  if (await confirmDialog({ title: `Delete ${c.name}?`, message: 'Its stored secrets are deleted too.', confirmLabel: 'Delete', danger: true })) remove.mutate(c.id);
                                },
                              },
                            ]}
                          />
                        )}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </Card>
          ) : (
            <EmptyState
              icon={<Plug />}
              title="No connections yet"
              description="Add a connection for GitHub, Kubernetes, AWS, Slack or any HTTP API, then pick it in workflow steps."
              action={
                isAdmin && (
                  <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                    New connection
                  </Button>
                )
              }
            />
          )
        }
      </QueryState>
      {!isAdmin && <p className="mt-3 text-xs text-zinc-500">Only admins can add or change connections.</p>}
      {editing && <ConnectionModal key={editing === 'new' ? 'new' : editing.id} conn={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function labelOf(kind: ConnectionKind, key: string): string {
  const info = CONNECTION_INFO[kind];
  return [...info.fields, ...info.secrets].find((f) => f.key === key)?.label ?? key;
}

function summarizeConfig(c: ConnectionSummary): string {
  const info = CONNECTION_INFO[c.kind];
  return info.fields
    .filter((f) => f.type !== 'text' && fieldVisible(f, c.config, info.fields))
    .map((f) => {
      const v = c.config[f.key];
      if (v === undefined || v === null || v === '') return '';
      if (f.type === 'boolean') return v ? f.label.toLowerCase() : '';
      if (f.type === 'select') {
        if (f.key === 'authType' && v === 'none') return 'no auth';
        return f.options?.find((o) => o.value === v)?.label ?? String(v);
      }
      return String(v);
    })
    .filter(Boolean)
    .join(' · ');
}

function defaults(kind: ConnectionKind): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of CONNECTION_INFO[kind].fields) if (f.default !== undefined) out[f.key] = f.default;
  return out;
}

function ConnectionModal({ conn, onClose }: { conn: ConnectionSummary | null; onClose: () => void }) {
  const [kind, setKind] = useState<ConnectionKind>(conn?.kind ?? 'http');
  const [name, setName] = useState(conn?.name ?? '');
  const [description, setDescription] = useState(conn?.description ?? '');
  const [config, setConfig] = useState<Record<string, unknown>>(conn ? { ...defaults(conn.kind), ...conn.config } : defaults('http'));
  // Only secrets the user typed are sent; the server keeps the stored ones.
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [result, setResult] = useState<ConnectionTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const info = CONNECTION_INFO[kind];
  const body = (): ConnectionInput => ({
    name: name.trim(),
    kind,
    description,
    config,
    secrets: Object.fromEntries(Object.entries(secrets).filter(([k, v]) => v !== '' && info.secrets.some((s) => s.key === k && fieldVisible(s, config, info.fields)))),
  });
  const save = useAction(() => (conn ? wfApi.updateConnection(conn.id, body()) : wfApi.createConnection(body())), {
    invalidate: INVALIDATE,
    success: conn ? 'Connection saved' : 'Connection created',
    onSuccess: onClose,
  });
  const runTest = async () => {
    setTesting(true);
    setResult(null);
    try {
      setResult(await wfApi.testDraft({ ...body(), id: conn?.id }));
    } catch (err) {
      setResult({ ok: false, message: errorMessage(err), durationMs: 0 });
    } finally {
      setTesting(false);
    }
  };
  const pickKind = (k: ConnectionKind) => {
    setKind(k);
    setConfig(defaults(k));
    setSecrets({});
    setResult(null);
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<Plug />}
      title={conn ? `Edit ${conn.name}` : 'New connection'}
      description={info.description}
      footer={
        <div className="flex w-full items-center gap-2">
          <Button icon={<Zap />} loading={testing} onClick={() => void runTest()}>
            Test
          </Button>
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!name.trim()} onClick={() => save.mutate()}>
            {conn ? 'Save' : 'Create connection'}
          </Button>
        </div>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) save.mutate();
        }}
      >
        {!conn && (
          <div className="grid grid-cols-5 gap-2">
            {CONNECTION_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => pickKind(k)}
                aria-pressed={kind === k}
                className={clsx(
                  'flex cursor-pointer flex-col items-center gap-2 rounded-lg border px-2 py-3 text-xs font-medium transition-colors',
                  kind === k ? 'border-accent-500/60 bg-accent-500/10 text-zinc-100' : 'border-zinc-800 bg-zinc-950/40 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                )}
              >
                <ConnectionGlyph kind={k} />
                {CONNECTION_INFO[k].label}
              </button>
            ))}
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" required htmlFor="conn-name">
            <Input id="conn-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={`${info.label} production`} autoFocus />
          </Field>
          <Field label="Description" htmlFor="conn-desc">
            <Input id="conn-desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What it is for" />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {info.fields
            .filter((f) => fieldVisible(f, config, info.fields))
            .map((f) => (
              <ConfigField key={f.key} f={f} value={config[f.key]} onChange={(v) => setConfig({ ...config, [f.key]: v })} />
            ))}
        </div>
        {info.secrets.some((f) => fieldVisible(f, config, info.fields)) && (
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
            <div className="mb-3 flex items-center gap-2 text-xs font-medium text-zinc-300">
              <ShieldCheck className="size-3.5 text-emerald-400" />
              Secrets
              <span className="font-normal text-zinc-500">encrypted at rest and never returned by the API</span>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              {info.secrets
                .filter((f) => fieldVisible(f, config, info.fields))
                .map((f) => {
                  const isSet = conn?.secrets.includes(f.key);
                  return (
                    <Field key={f.key} label={f.label} required={f.required && !isSet} hint={f.help} htmlFor={`conn-s-${f.key}`}>
                      <Input
                        id={`conn-s-${f.key}`}
                        type="password"
                        autoComplete="new-password"
                        mono
                        value={secrets[f.key] ?? ''}
                        onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value })}
                        placeholder={isSet ? 'Set · leave blank to keep' : (f.placeholder ?? '')}
                      />
                    </Field>
                  );
                })}
            </div>
          </div>
        )}
        {result && (
          <div
            role="status"
            className={clsx('flex items-start gap-2 rounded-lg border px-3 py-2 text-[13px]', result.ok ? 'border-emerald-500/30 bg-emerald-500/[0.06] text-emerald-100' : 'border-rose-500/30 bg-rose-500/[0.06] text-rose-100')}
          >
            {result.ok ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-400" /> : <CircleX className="mt-0.5 size-4 shrink-0 text-rose-400" />}
            <span className="min-w-0 break-words">
              {result.message}
              {result.durationMs > 0 && <span className="text-zinc-500"> · {result.durationMs} ms</span>}
            </span>
          </div>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function ConfigField({ f, value, onChange }: { f: ConnectionField; value: unknown; onChange: (v: unknown) => void }) {
  const id = `conn-f-${f.key}`;
  if (f.type === 'boolean') {
    return (
      <div className="flex items-end pb-1 sm:col-span-2">
        <Toggle checked={Boolean(value)} onChange={onChange} label={f.label} description={f.help} />
      </div>
    );
  }
  return (
    <Field label={f.label} required={f.required} hint={f.help} htmlFor={id} className={f.type === 'text' ? 'sm:col-span-2' : undefined}>
      {f.type === 'select' ? (
        <Select id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} options={f.options ?? []} />
      ) : f.type === 'text' ? (
        <Textarea id={id} mono rows={4} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} placeholder={f.placeholder} />
      ) : (
        <Input id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} placeholder={f.placeholder} />
      )}
    </Field>
  );
}
