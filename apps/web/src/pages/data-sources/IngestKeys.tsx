import type { IngestKey } from '@shared/intake';
import { Globe, KeyRound, Lock, Pencil, Plus, Trash2, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { CodeBlock, CopyField, EmptyState, ErrorState, LoadingState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Field, Input, TagInput, useTagDraft } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatDateTime } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { intakeApi, useIngestKeys, useTelemetrySetup } from './api';

export default function IngestKeys() {
  useDocumentTitle('Ingest keys · Data sources');
  const isAdmin = useCan('admin');
  if (!isAdmin) {
    return (
      <Card>
        <EmptyState
          icon={<Lock />}
          title="Ingest keys are managed by admins"
          description="Agents, collectors and SDKs authenticate with ingest keys. Ask an admin of your organization for a key, or use a personal API key with responder access."
        />
      </Card>
    );
  }
  return (
    <div className="flex flex-col gap-5">
      <KeyList />
      <BrowserOrigins />
    </div>
  );
}

function BrowserOrigins() {
  const typing = useTagDraft();
  const setup = useTelemetrySetup();
  const saved = setup.data?.browserOrigins;
  const [draft, setDraft] = useState<string[] | null>(null);
  const origins = draft ?? saved ?? [];
  const save = useAction(() => intakeApi.saveBrowserOrigins(origins), {
    invalidate: ['telemetry-setup'],
    success: 'Browser origins saved',
    onSuccess: () => setDraft(null),
  });
  if (!saved) return null;
  const dirty = draft !== null && draft.join() !== saved.join();
  return (
    <SectionCard
      title="Browser origins"
      icon={<Globe />}
      description="Sites whose pages may send traces, metrics and logs with an OpenTelemetry SDK. Browsers on every other site are blocked. Real user monitoring and product analytics have their own list per app."
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field label="Allowed sites" hint="Press Enter after each one. https://*.example.com allows every subdomain.">
          <TagInput value={origins} onChange={setDraft} placeholder="https://shop.example.com" max={50} />
        </Field>
        {origins.length > 0 && (
          <p className="text-xs leading-relaxed text-zinc-500">
            An ingest key in a web page is public. Create one only for the browser, so you can revoke it on its own.
          </p>
        )}
        <div className="flex justify-end gap-2">
          {dirty && (
            <Button variant="ghost" onClick={() => setDraft(null)}>
              Discard
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={!dirty && !typing} loading={save.isPending}>
            Save
          </Button>
        </div>
      </form>
    </SectionCard>
  );
}

function KeyList() {
  const keys = useIngestKeys();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{
    key: IngestKey;
    token: string;
  } | null>(null);
  const [renaming, setRenaming] = useState<IngestKey | null>(null);
  const revoke = useAction((k: IngestKey) => intakeApi.revokeIngestKey(k.id), {
    invalidate: ['ingest-keys'],
    success: (_d, k) => `${k.name} revoked`,
  });
  const list = keys.data ?? [];
  const createButton = (
    <Button variant="primary" size="sm" icon={<Plus />} onClick={() => setCreating(true)}>
      New ingest key
    </Button>
  );

  return (
    <SectionCard
      title="Ingest keys"
      icon={<KeyRound />}
      description={
        <>
          Authenticate agents, collectors and SDKs. Accepted as <code className="font-mono text-zinc-400">Authorization: Bearer</code>,{' '}
          <code className="font-mono text-zinc-400">DD-API-KEY</code>, <code className="font-mono text-zinc-400">X-Opsvorn-Key</code>, basic-auth password or{' '}
          <code className="font-mono text-zinc-400">?api-key=</code>.
        </>
      }
      actions={list.length > 0 ? createButton : undefined}
      bodyClassName=""
    >
      {creating && (
        <CreateKeyModal
          onClose={() => setCreating(false)}
          onCreated={(key, token) => {
            setCreating(false);
            setCreated({ key, token });
          }}
        />
      )}
      {created && <TokenModal name={created.key.name} token={created.token} onClose={() => setCreated(null)} />}
      {renaming && <RenameKeyModal ingestKey={renaming} onClose={() => setRenaming(null)} />}
      {keys.isLoading ? (
        <LoadingState />
      ) : keys.error ? (
        <ErrorState error={keys.error} onRetry={() => void keys.refetch()} />
      ) : !list.length ? (
        <EmptyState
          compact
          icon={<KeyRound />}
          title="No ingest keys yet"
          description="Create a key for each environment or team that sends telemetry, so it can be revoked on its own."
          action={createButton}
        />
      ) : (
        <Table>
          <THead>
            <TH>Name</TH>
            <TH>Key</TH>
            <TH className="hidden md:table-cell">Created by</TH>
            <TH>Last used</TH>
            <TH className="hidden md:table-cell">Created</TH>
            <TH className="w-16" />
          </THead>
          <tbody>
            {list.map((k) => (
              <TR key={k.id}>
                <TD className="font-medium text-zinc-100">{k.name}</TD>
                <TD>
                  <code className="font-mono text-xs text-zinc-400">{k.prefix}…</code>
                </TD>
                <TD className="hidden text-xs text-zinc-400 md:table-cell">{k.createdBy?.name ?? '—'}</TD>
                <TD className="text-xs text-zinc-400">
                  <RelativeTime value={k.lastUsedAt} fallback="Never" />
                </TD>
                <TD className="hidden text-xs text-zinc-500 md:table-cell" title={formatDateTime(k.createdAt)}>
                  <RelativeTime value={k.createdAt} />
                </TD>
                <TD>
                  <div className="flex items-center justify-end gap-0.5">
                    <IconButton label="Rename" size="sm" onClick={() => setRenaming(k)}>
                      <Pencil />
                    </IconButton>
                    <IconButton
                      label="Revoke"
                      size="sm"
                      onClick={async () => {
                        if (
                          await confirmDialog({
                            title: `Revoke ${k.name}?`,
                            message: 'Agents and SDKs using this key are rejected with 401 errors right away and their data is dropped. This cannot be undone.',
                            confirmLabel: 'Revoke key',
                            danger: true,
                          })
                        )
                          revoke.mutate(k);
                      }}
                    >
                      <Trash2 />
                    </IconButton>
                  </div>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </SectionCard>
  );
}

function CreateKeyModal({ onClose, onCreated }: { onClose: () => void; onCreated: (key: IngestKey, token: string) => void }) {
  const [name, setName] = useState('');
  const [showErrors, setShowErrors] = useState(false);
  const create = useAction(() => intakeApi.createIngestKey(name.trim()), {
    invalidate: ['ingest-keys'],
    onSuccess: (r) => onCreated(r.key, r.token),
  });
  const submit = () => {
    setShowErrors(true);
    if (name.trim()) create.mutate();
  };
  return (
    <Modal
      open
      onClose={onClose}
      icon={<KeyRound />}
      title="New ingest key"
      description="Ingest keys can only send telemetry; they cannot read data or change settings."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.isPending} onClick={submit}>
            Create key
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Field
          label="Name"
          required
          htmlFor="ingest-key-name"
          error={showErrors && !name.trim() ? 'Name is required' : undefined}
          hint="Where the key is used, e.g. “Production collectors”."
        >
          <Input id="ingest-key-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Production collectors" maxLength={100} autoFocus />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function TokenModal({ name, token, onClose }: { name: string; token: string; onClose: () => void }) {
  const setup = useTelemetrySetup();
  const base = (setup.data?.baseUrl ?? window.location.origin).replace(/\/+$/, '');
  return (
    <Modal
      open
      onClose={onClose}
      dismissable={false}
      size="lg"
      icon={<KeyRound />}
      title={`Ingest key “${name}” created`}
      footer={
        <Button variant="primary" onClick={onClose}>
          I’ve saved the key
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200">
          <TriangleAlert className="mt-px size-4 shrink-0" />
          <span>This key is shown only once. Store it in your secret manager; if you lose it, revoke it and create a new one.</span>
        </div>
        <Field label="Ingest key">
          <CopyField value={token} />
        </Field>
        <CodeBlock label="Check the key" code={`curl -H "DD-API-KEY: ${token}" \\\n  ${base}/api/v1/validate`} />
        <CodeBlock
          label="OpenTelemetry SDK environment"
          code={`export OTEL_EXPORTER_OTLP_ENDPOINT="${base}"\nexport OTEL_EXPORTER_OTLP_HEADERS="x-opsvorn-key=${token}"`}
        />
      </div>
    </Modal>
  );
}

function RenameKeyModal({ ingestKey, onClose }: { ingestKey: IngestKey; onClose: () => void }) {
  const [name, setName] = useState(ingestKey.name);
  const rename = useAction(() => intakeApi.renameIngestKey(ingestKey.id, name.trim()), {
    invalidate: ['ingest-keys'],
    success: 'Ingest key renamed',
    onSuccess: onClose,
  });
  const valid = name.trim().length > 0;
  return (
    <Modal
      open
      onClose={onClose}
      size="sm"
      icon={<Pencil />}
      title="Rename ingest key"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={rename.isPending} disabled={!valid || name.trim() === ingestKey.name} onClick={() => rename.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && name.trim() !== ingestKey.name) rename.mutate();
        }}
      >
        <Field label="Name" htmlFor="ingest-key-rename" error={!valid ? 'Name is required' : undefined} hint="The key itself does not change.">
          <Input id="ingest-key-rename" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoFocus />
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
