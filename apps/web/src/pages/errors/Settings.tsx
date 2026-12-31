// Error tracking settings: projects and DSNs (with SDK snippets), fingerprint rules, ownership rules
// and CODEOWNERS, issue alert rules that page, webhooks, source maps and the registered sources.
import { clsx } from 'clsx';
import { BellRing, Code2, FileCode2, Fingerprint, FolderGit2, Pencil, Plug, Plus, RefreshCw, Send, Trash2, Upload, UserRound, Webhook, X } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { CodeBlock, CopyField, DescriptionList, EmptyState, ErrorState, LoadingState, SectionCard, Table, Tabs, TD, TH, THead, TR } from '../../components/data';
import { Field, FormGrid, Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle, useTagDraft } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatBytes, formatNumber, relativeTime } from '../../lib/format';
import { useAction, useChannels, useDocumentTitle, useServices } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import {
  errorsApi,
  useAlertRules,
  useAssignees,
  useFacets,
  useFingerprintRules,
  useOwnershipRules,
  useProjects,
  useSourceMaps,
  useSources,
  useWebhooks,
  type FingerprintRuleInput,
  type OwnershipRuleInput,
  type WebhookInput,
} from './api';
import { ErrorsHeader, issueRef, SOURCE_LABELS } from './common';
import { ERROR_LEVELS, ERROR_SOURCES, type AlertPreviewHit, type AlertRule, type AlertRuleInput, type AlertTrigger, type ErrorProject, type FingerprintRule, type OwnershipRule } from './types';

type Section = 'projects' | 'grouping' | 'ownership' | 'alerts' | 'webhooks' | 'sourcemaps' | 'sources';

const SECTIONS: Array<{ value: Section; label: string; icon: ReactNode; admin?: boolean }> = [
  { value: 'projects', label: 'Projects & DSNs', icon: <FolderGit2 /> },
  { value: 'alerts', label: 'Alert rules', icon: <BellRing /> },
  { value: 'grouping', label: 'Fingerprint rules', icon: <Fingerprint /> },
  { value: 'ownership', label: 'Ownership', icon: <UserRound /> },
  { value: 'sourcemaps', label: 'Source maps', icon: <FileCode2 /> },
  { value: 'webhooks', label: 'Webhooks', icon: <Webhook />, admin: true },
  { value: 'sources', label: 'Sources', icon: <Plug /> },
];

export default function ErrorSettings() {
  const { section = 'projects' } = useParams();
  const navigate = useNavigate();
  const isAdmin = useCan('admin');
  const visible = SECTIONS.filter((s) => !s.admin || isAdmin);
  const current = (visible.some((s) => s.value === section) ? section : 'projects') as Section;
  useDocumentTitle(`Error tracking settings: ${SECTIONS.find((s) => s.value === current)!.label}`);
  return (
    <div>
      <ErrorsHeader tab="settings" />
      <Tabs tabs={visible.map(({ value, label, icon }) => ({ value, label, icon }))} value={current} onChange={(v) => navigate(`/errors/settings/${v}`, { replace: true })} className="mb-5" />
      {!isAdmin && current !== 'sourcemaps' && current !== 'sources' && <p className="mb-4 text-xs text-zinc-500">Only admins can change these settings.</p>}
      {current === 'projects' && <ProjectsSection />}
      {current === 'grouping' && <GroupingSection />}
      {current === 'ownership' && <OwnershipSection />}
      {current === 'alerts' && <AlertsSection />}
      {current === 'webhooks' && <WebhooksSection />}
      {current === 'sourcemaps' && <SourceMapsSection />}
      {current === 'sources' && <SourcesSection />}
    </div>
  );
}

function RowActions({ onEdit, onDelete }: { onEdit: () => void; onDelete: () => void }) {
  return (
    <span className="flex justify-end gap-0.5">
      <Button size="xs" variant="ghost" icon={<Pencil />} onClick={onEdit} aria-label="Edit" />
      <Button size="xs" variant="ghost" icon={<Trash2 />} onClick={onDelete} aria-label="Delete" />
    </span>
  );
}

// ------------------------------------------------------------------------------- projects

const PLATFORMS = ['javascript', 'node', 'python', 'java', 'go', 'ruby', 'php', 'dotnet', 'ios', 'android', 'react-native', 'flutter', 'other'];

type Sdk = 'browser' | 'node' | 'python' | 'java' | 'http';

const defaultSdk = (platform: string | null): Sdk => (platform === 'python' || platform === 'node' || platform === 'java' ? platform : 'browser');

function snippet(sdk: Sdk, p: ErrorProject): string {
  const env = p.env ?? 'production';
  switch (sdk) {
    case 'browser':
      return `import * as Sentry from '@sentry/browser';

Sentry.init({
  dsn: '${p.dsn}',
  release: '${p.service}@1.0.0',
  environment: '${env}',
});`;
    case 'node':
      return `const Sentry = require('@sentry/node');

Sentry.init({
  dsn: '${p.dsn}',
  release: process.env.RELEASE,
  environment: '${env}',
});`;
    case 'python':
      return `import sentry_sdk

sentry_sdk.init(
    dsn="${p.dsn}",
    release="1.0.0",
    environment="${env}",
)`;
    case 'java':
      return `# Spring Boot (io.sentry:sentry-spring-boot-starter-jakarta), application.properties
sentry.dsn=${p.dsn}
sentry.release=${p.service}@1.0.0
sentry.environment=${env}
sentry.in-app-includes=com.acme`;
    case 'http':
      return `curl -X POST '${window.location.origin}/api/v1/errors/events' \\
  -H 'Authorization: Bearer <ingest key>' \\
  -H 'Content-Type: application/json' \\
  -d '{"service":"${p.service}","env":"${env}","release":"1.0.0",
       "type":"TypeError","message":"Cannot read properties of undefined",
       "stack":"TypeError: Cannot read properties of undefined\\n    at checkout (src/cart.ts:42:7)"}'`;
  }
}

function ProjectsSection() {
  const isAdmin = useCan('admin');
  const projects = useProjects();
  const [creating, setCreating] = useState(false);
  if (projects.error && !projects.data) return <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />;
  if (!projects.data) return <LoadingState />;
  const list = projects.data.projects;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-xs text-zinc-500">
          A project gives an app a DSN for compatible SDKs: point the SDK at it and errors, stack traces, breadcrumbs and release sessions arrive here. APM, RUM, logs and mobile crashes need no
          project: they show up in the same inbox on their own.
        </p>
        {isAdmin && (
          <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
            New project
          </Button>
        )}
      </div>
      {list.length === 0 ? (
        <EmptyState
          icon={<FolderGit2 />}
          title="No projects yet"
          description="Create a project to get a DSN for compatible SDKs, or send events to /api/v1/errors/events with an ingest key."
          action={
            isAdmin ? (
              <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
                New project
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-4">
          {list.map((p) => (
            <ProjectCard key={p.id} p={p} />
          ))}
        </div>
      )}
      <ProjectModal open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}

function ProjectCard({ p }: { p: ErrorProject }) {
  const isAdmin = useCan('admin');
  const [sdk, setSdk] = useState<Sdk>(defaultSdk(p.platform));
  const rotate = useAction(() => errorsApi.rotateProject(p.id), { invalidate: [['errors', 'projects']], success: 'New DSN issued; the old one stops working within a minute' });
  const remove = useAction(() => errorsApi.deleteProject(p.id), { invalidate: [['errors', 'projects']], success: 'Project deleted' });
  return (
    <SectionCard
      title={p.name}
      icon={<FolderGit2 />}
      description={
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge tone="neutral">{p.service}</Badge>
          {p.env && <Badge tone="neutral">{p.env}</Badge>}
          {p.platform && <span>{p.platform}</span>}
          {!p.active && <Badge tone="rose">inactive</Badge>}
        </span>
      }
      actions={
        isAdmin ? (
          <>
            <Button
              size="xs"
              icon={<RefreshCw />}
              disabled={rotate.isPending}
              onClick={async () => {
                if (await confirmDialog({ title: `Rotate the DSN of ${p.name}?`, message: 'Apps using the current DSN stop sending events until they get the new one.', confirmLabel: 'Rotate', danger: true }))
                  rotate.mutate();
              }}
            >
              Rotate DSN
            </Button>
            <Button
              size="xs"
              variant="ghost"
              icon={<Trash2 />}
              aria-label="Delete project"
              onClick={async () => {
                if (await confirmDialog({ title: `Delete ${p.name}?`, message: 'Its DSN stops working. Issues and events already received are kept.', confirmLabel: 'Delete', danger: true, typeToConfirm: p.name }))
                  remove.mutate();
              }}
            />
          </>
        ) : undefined
      }
    >
      <div className="grid gap-5 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
        <div className="space-y-4">
          <Field label="DSN">
            <CopyField value={p.dsn} />
          </Field>
          <DescriptionList
            items={[
              ['Events', formatNumber(p.eventCount)],
              ['Last event', p.lastEventAt ? relativeTime(p.lastEventAt) : 'never'],
              ['Project id', <span className="font-mono">{p.id}</span>],
              p.ingestKeyName ? ['Ingest key', p.ingestKeyName] : null,
              ['Created', relativeTime(p.createdAt)],
            ]}
          />
        </div>
        <div className="min-w-0">
          <SegmentedControl
            size="sm"
            className="mb-2"
            value={sdk}
            onChange={setSdk}
            options={[
              { value: 'browser', label: 'Browser' },
              { value: 'node', label: 'Node.js' },
              { value: 'python', label: 'Python' },
              { value: 'java', label: 'Java' },
              { value: 'http', label: 'HTTP' },
            ]}
          />
          <CodeBlock code={snippet(sdk, p)} />
        </div>
      </div>
    </SectionCard>
  );
}

function ProjectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [name, setName] = useState('');
  const [service, setService] = useState('');
  const [env, setEnv] = useState('');
  const [platform, setPlatform] = useState('javascript');
  const facets = useFacets();
  const create = useAction(() => errorsApi.createProject({ name: name.trim(), service: (service || name).trim(), env: env.trim() || null, platform }), {
    invalidate: [['errors', 'projects']],
    success: (p) => `Project ${p.name} created`,
    onSuccess: () => {
      onClose();
      setName('');
      setService('');
      setEnv('');
    },
  });
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New project"
      description="Events sent with its DSN are tagged with this service (and environment, when the SDK doesn't set one)."
      icon={<FolderGit2 />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim() || create.isPending} onClick={() => create.mutate()}>
            Create project
          </Button>
        </>
      }
    >
      <FormGrid>
        <Field label="Name" required>
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Shop web" />
        </Field>
        <Field label="Service" hint="Defaults to the name">
          <Input mono value={service} onChange={(e) => setService(e.target.value)} placeholder="shop-web" list="err-service-options" />
          <datalist id="err-service-options">
            {(facets.data?.services ?? []).map((s) => (
              <option key={s.value} value={s.value} />
            ))}
          </datalist>
        </Field>
        <Field label="Environment" hint="Optional">
          <Input value={env} onChange={(e) => setEnv(e.target.value)} placeholder="production" />
        </Field>
        <Field label="Platform">
          <Select value={platform} onChange={(e) => setPlatform(e.target.value)} options={PLATFORMS.map((x) => ({ value: x, label: x }))} />
        </Field>
      </FormGrid>
    </Modal>
  );
}

// ------------------------------------------------------------------------------- fingerprint rules

const RULE_FIELDS = ['type', 'message', 'module', 'path', 'function', 'service', 'env', 'source', 'platform', 'level', 'resource', 'url', 'release', 'culprit', 'tag.'];

function GroupingSection() {
  const isAdmin = useCan('admin');
  const rules = useFingerprintRules();
  const [editing, setEditing] = useState<FingerprintRule | 'new' | null>(null);
  const save = useAction((r: { id?: string; input: FingerprintRuleInput }) => (r.id ? errorsApi.updateFingerprintRule(r.id, r.input) : errorsApi.createFingerprintRule(r.input)), {
    invalidate: [['errors', 'fingerprint-rules']],
  });
  const remove = useAction((id: string) => errorsApi.deleteFingerprintRule(id), { invalidate: [['errors', 'fingerprint-rules']], success: 'Rule deleted' });
  if (rules.error && !rules.data) return <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />;
  if (!rules.data) return <LoadingState />;
  const list = rules.data.rules;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-xs text-zinc-500">
          Events group by exception type and in-app frames (APM errors keep their APM grouping). Rules regroup matching events under a fingerprint you choose; the first matching rule wins. They
          apply to new events.
        </p>
        {isAdmin && (
          <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
            New rule
          </Button>
        )}
      </div>
      {list.length === 0 ? (
        <EmptyState compact icon={<Fingerprint />} title="No fingerprint rules" description='Example: every "ConnectionResetError" from any service in one issue: match type = ConnectionResetError, fingerprint "connection-reset".' />
      ) : (
        <div className="overflow-hidden rounded-xl border border-zinc-800">
          <Table>
            <THead>
              <TH className="w-14">Order</TH>
              <TH>Rule</TH>
              <TH>Matches</TH>
              <TH>Fingerprint</TH>
              <TH>Enabled</TH>
              {isAdmin && <TH />}
            </THead>
            <tbody>
              {list.map((r) => (
                <TR key={r.id}>
                  <TD className="text-xs text-zinc-500 tabular">{r.position}</TD>
                  <TD>
                    <div className="font-medium text-zinc-100">{r.name}</div>
                    {r.title && <div className="text-[11px] text-zinc-500">Title: {r.title}</div>}
                  </TD>
                  <TD>
                    <div className="flex flex-wrap gap-1">
                      {r.matchers.map((m, i) => (
                        <span key={i} className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                          {m.field}:{m.pattern}
                        </span>
                      ))}
                    </div>
                  </TD>
                  <TD className="font-mono text-xs text-zinc-300">{r.fingerprint}</TD>
                  <TD>
                    <Toggle
                      size="sm"
                      checked={r.enabled}
                      disabled={!isAdmin}
                      onChange={(enabled) => save.mutate({ id: r.id, input: { name: r.name, enabled, position: r.position, matchers: r.matchers, fingerprint: r.fingerprint, title: r.title } })}
                    />
                  </TD>
                  {isAdmin && (
                    <TD>
                      <RowActions
                        onEdit={() => setEditing(r)}
                        onDelete={async () => {
                          if (await confirmDialog({ title: `Delete rule ${r.name}?`, message: 'New events group by the default fingerprint again.', confirmLabel: 'Delete', danger: true })) remove.mutate(r.id);
                        }}
                      />
                    </TD>
                  )}
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      {editing && (
        <FingerprintRuleModal
          rule={editing === 'new' ? null : editing}
          nextPosition={list.length ? Math.max(...list.map((r) => r.position)) + 1 : 0}
          saving={save.isPending}
          onClose={() => setEditing(null)}
          onSave={(input) =>
            save.mutate(
              { id: editing === 'new' ? undefined : editing.id, input },
              {
                onSuccess: () => {
                  toast.success('Rule saved');
                  setEditing(null);
                },
              },
            )
          }
        />
      )}
    </div>
  );
}

function MatcherRows({ value, onChange, fields }: { value: Array<{ field: string; pattern: string }>; onChange: (v: Array<{ field: string; pattern: string }>) => void; fields: string[] }) {
  const set = (i: number, patch: Partial<{ field: string; pattern: string }>) => onChange(value.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  return (
    <div className="space-y-2">
      {value.map((m, i) => (
        <div key={i} className="flex gap-2">
          <Input inputSize="sm" mono className="w-40" value={m.field} onChange={(e) => set(i, { field: e.target.value })} list="err-rule-fields" placeholder="type" aria-label="Field" />
          <Input inputSize="sm" mono className="flex-1" value={m.pattern} onChange={(e) => set(i, { pattern: e.target.value })} placeholder="*Timeout*" aria-label="Pattern" />
          <Button size="sm" variant="ghost" icon={<X />} aria-label="Remove matcher" disabled={value.length < 2} onClick={() => onChange(value.filter((_, j) => j !== i))} />
        </div>
      ))}
      <datalist id="err-rule-fields">
        {fields.map((f) => (
          <option key={f} value={f} />
        ))}
      </datalist>
      <Button size="xs" variant="ghost" icon={<Plus />} onClick={() => onChange([...value, { field: 'message', pattern: '' }])}>
        Add matcher
      </Button>
    </div>
  );
}

function FingerprintRuleModal({ rule, nextPosition, saving, onClose, onSave }: { rule: FingerprintRule | null; nextPosition: number; saving: boolean; onClose: () => void; onSave: (r: FingerprintRuleInput) => void }) {
  const [name, setName] = useState(rule?.name ?? '');
  const [matchers, setMatchers] = useState(rule?.matchers ?? [{ field: 'type', pattern: '' }]);
  const [fingerprint, setFingerprint] = useState(rule?.fingerprint ?? '');
  const [title, setTitle] = useState(rule?.title ?? '');
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [position, setPosition] = useState<number | null>(rule?.position ?? nextPosition);
  const valid = name.trim() && fingerprint.trim() && matchers.length > 0 && matchers.every((m) => m.field.trim() && m.pattern.trim());
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={rule ? 'Edit fingerprint rule' : 'New fingerprint rule'}
      description="Matching events (all matchers, glob patterns with * and ?) group under the fingerprint below."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!valid || saving}
            onClick={() => onSave({ name: name.trim(), enabled, position: position ?? 0, matchers: matchers.map((m) => ({ field: m.field.trim(), pattern: m.pattern.trim() })), fingerprint: fingerprint.trim(), title: title.trim() || null })}
          >
            Save rule
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormGrid>
          <Field label="Name" required>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Group connection resets" />
          </Field>
          <Field label="Order" hint="Lower runs first">
            <NumberInput value={position} onChange={setPosition} min={0} max={100000} />
          </Field>
        </FormGrid>
        <Field label="When" hint="Fields: type, message, module, path, function, service, env, source, platform, level, resource, url, release, culprit or tag.<key>">
          <MatcherRows value={matchers} onChange={setMatchers} fields={RULE_FIELDS} />
        </Field>
        <FormGrid>
          <Field label="Fingerprint" required hint="Variables: {{ default }}, {{ type }}, {{ service }}, {{ function }}, {{ tag.<key> }}…">
            <Input mono value={fingerprint} onChange={(e) => setFingerprint(e.target.value)} placeholder="connection-reset-{{ service }}" />
          </Field>
          <Field label="Issue title" hint="Optional; the same variables work here">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Connection resets in {{ service }}" />
          </Field>
        </FormGrid>
        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------------------- ownership

const OWNERSHIP_KINDS = ['path', 'module', 'service', 'url', 'type', 'tag.'];

function useOwnerNames() {
  const assignees = useAssignees();
  return useMemo(() => {
    const byId = new Map((assignees.data?.users ?? []).map((u) => [`user:${u.id}`, u.name]));
    const label = (o: string) => byId.get(o) ?? (o.startsWith('team:') ? `#${o.slice(5)}` : o.replace(/^user:/, ''));
    const suggestions = [...(assignees.data?.teams ?? []).map((t) => `team:${t}`), ...(assignees.data?.users ?? []).map((u) => u.email)];
    return { label, suggestions };
  }, [assignees.data]);
}

function OwnershipSection() {
  const isAdmin = useCan('admin');
  const rules = useOwnershipRules();
  const owners = useOwnerNames();
  const [editing, setEditing] = useState<OwnershipRule | 'new' | null>(null);
  const [importing, setImporting] = useState(false);
  const save = useAction((r: { id?: string; input: OwnershipRuleInput }) => (r.id ? errorsApi.updateOwnershipRule(r.id, r.input) : errorsApi.createOwnershipRule(r.input)), {
    invalidate: [['errors', 'ownership-rules']],
  });
  const remove = useAction((id: string) => errorsApi.deleteOwnershipRule(id), { invalidate: [['errors', 'ownership-rules']], success: 'Rule deleted' });
  if (rules.error && !rules.data) return <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />;
  if (!rules.data) return <LoadingState />;
  const list = rules.data.rules;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-xs text-zinc-500">
          New issues are assigned to the owners of the first matching rule, checked in order. Without a match the service's owning team (from the service catalog) gets it. Path rules match
          the files of in-app stack frames, like CODEOWNERS.
        </p>
        {isAdmin && (
          <span className="flex gap-2">
            <Button size="sm" icon={<Upload />} onClick={() => setImporting(true)}>
              Import CODEOWNERS
            </Button>
            <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
              New rule
            </Button>
          </span>
        )}
      </div>
      {list.length === 0 ? (
        <EmptyState compact icon={<UserRound />} title="No ownership rules" description="Example: path src/payments/** belongs to team:payments; type *Timeout* belongs to team:platform." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-zinc-800">
          <Table>
            <THead>
              <TH className="w-14">Order</TH>
              <TH>Match</TH>
              <TH>Owners</TH>
              <TH>Source</TH>
              <TH>Enabled</TH>
              {isAdmin && <TH />}
            </THead>
            <tbody>
              {list.map((r) => (
                <TR key={r.id}>
                  <TD className="text-xs text-zinc-500 tabular">{r.position}</TD>
                  <TD className="font-mono text-xs">
                    <span className="text-zinc-500">{r.kind}:</span>
                    <span className="text-zinc-200">{r.pattern}</span>
                  </TD>
                  <TD>
                    <div className="flex flex-wrap gap-1">
                      {r.owners.map((o) => (
                        <Badge key={o} tone="accent">
                          {owners.label(o)}
                        </Badge>
                      ))}
                    </div>
                  </TD>
                  <TD>
                    <Badge tone={r.source === 'codeowners' ? 'violet' : 'neutral'}>{r.source === 'codeowners' ? 'CODEOWNERS' : 'manual'}</Badge>
                  </TD>
                  <TD>
                    <Toggle
                      size="sm"
                      checked={r.enabled}
                      disabled={!isAdmin}
                      onChange={(enabled) => save.mutate({ id: r.id, input: { kind: r.kind, pattern: r.pattern, owners: r.owners, enabled, position: r.position } })}
                    />
                  </TD>
                  {isAdmin && (
                    <TD>
                      <RowActions
                        onEdit={() => setEditing(r)}
                        onDelete={async () => {
                          if (await confirmDialog({ title: 'Delete this ownership rule?', confirmLabel: 'Delete', danger: true })) remove.mutate(r.id);
                        }}
                      />
                    </TD>
                  )}
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      {editing && (
        <OwnershipRuleModal
          rule={editing === 'new' ? null : editing}
          suggestions={owners.suggestions}
          nextPosition={list.length ? Math.max(...list.map((r) => r.position)) + 1 : 0}
          saving={save.isPending}
          onClose={() => setEditing(null)}
          onSave={(input) =>
            save.mutate(
              { id: editing === 'new' ? undefined : editing.id, input },
              {
                onSuccess: () => {
                  toast.success('Rule saved');
                  setEditing(null);
                },
              },
            )
          }
        />
      )}
      <CodeownersModal open={importing} onClose={() => setImporting(false)} />
    </div>
  );
}

function OwnershipRuleModal({
  rule,
  suggestions,
  nextPosition,
  saving,
  onClose,
  onSave,
}: {
  rule: OwnershipRule | null;
  suggestions: string[];
  nextPosition: number;
  saving: boolean;
  onClose: () => void;
  onSave: (r: OwnershipRuleInput) => void;
}) {
  const typing = useTagDraft();
  const [kind, setKind] = useState(rule?.kind ?? 'path');
  const [pattern, setPattern] = useState(rule?.pattern ?? '');
  const [owners, setOwners] = useState<string[]>(rule?.owners ?? []);
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [position, setPosition] = useState<number | null>(rule?.position ?? nextPosition);
  const valid = kind.trim() && pattern.trim() && (owners.length > 0 || typing);
  return (
    <Modal
      open
      onClose={onClose}
      title={rule ? 'Edit ownership rule' : 'New ownership rule'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!valid || saving} onClick={() => onSave({ kind: kind.trim(), pattern: pattern.trim(), owners, enabled, position: position ?? 0 })}>
            Save rule
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <FormGrid>
          <Field label="Match on" hint="path, module, service, url, type or tag.<key>">
            <Input mono value={kind} onChange={(e) => setKind(e.target.value)} list="err-owner-kinds" />
            <datalist id="err-owner-kinds">
              {OWNERSHIP_KINDS.map((k) => (
                <option key={k} value={k} />
              ))}
            </datalist>
          </Field>
          <Field label="Order" hint="Lower runs first">
            <NumberInput value={position} onChange={setPosition} min={0} max={100000} />
          </Field>
        </FormGrid>
        <Field label="Pattern" required hint={kind === 'path' ? 'CODEOWNERS syntax: src/payments/**, *.py, /api/' : 'Glob pattern: * and ?'}>
          <Input autoFocus mono value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder={kind === 'path' ? 'src/payments/**' : '*Timeout*'} />
        </Field>
        <Field label="Owners" required hint="team:<name>, a user email, or @org/team">
          <TagInput value={owners} onChange={setOwners} suggestions={suggestions} placeholder="team:payments" />
        </Field>
        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
      </div>
    </Modal>
  );
}

function CodeownersModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [text, setText] = useState('');
  const [result, setResult] = useState<{ rules: number; skipped: Array<{ line: number; text: string; reason: string }> } | null>(null);
  const run = useAction(() => errorsApi.importCodeowners(text), {
    invalidate: [['errors', 'ownership-rules']],
    onSuccess: (r) => {
      setResult(r);
      toast.success(`Imported ${r.rules} rule${r.rules === 1 ? '' : 's'} from CODEOWNERS`);
    },
  });
  const close = () => {
    setResult(null);
    setText('');
    onClose();
  };
  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      title="Import CODEOWNERS"
      description="Replaces the rules imported last time; manual rules stay first. Owners resolve to teams (@org/team) and users (email or username)."
      icon={<Upload />}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {result ? 'Done' : 'Cancel'}
          </Button>
          {!result && (
            <Button variant="primary" disabled={!text.trim() || run.isPending} onClick={() => run.mutate()}>
              Import
            </Button>
          )}
        </>
      }
    >
      {result ? (
        <div className="space-y-3 text-sm">
          <p className="text-zinc-200">
            {result.rules} rule{result.rules === 1 ? '' : 's'} imported.
          </p>
          {result.skipped.length > 0 && (
            <div>
              <div className="mb-1 text-xs text-zinc-500">Skipped lines</div>
              <ul className="max-h-60 space-y-1 overflow-y-auto font-mono text-[11px]">
                {result.skipped.map((s) => (
                  <li key={s.line} className="text-zinc-400">
                    <span className="text-zinc-600">{s.line}:</span> {s.text} <span className="text-amber-300">({s.reason})</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <Textarea mono rows={14} value={text} onChange={(e) => setText(e.target.value)} placeholder={'# .github/CODEOWNERS\n/src/payments/   @acme/payments\n*.tsx            @acme/frontend\n/src/search/     dana@acme.dev'} />
      )}
    </Modal>
  );
}

// ------------------------------------------------------------------------------- alert rules

const TRIGGERS: Array<{ value: AlertTrigger; label: string; hint: string }> = [
  { value: 'new_issue', label: 'A new issue appears', hint: 'Fires once per new issue matching the filters.' },
  { value: 'regression', label: 'A resolved issue comes back', hint: 'Fires when a resolved issue regresses.' },
  { value: 'spike', label: 'An issue spikes', hint: 'Events in the window reach N times the usual rate of the last 7 days.' },
  { value: 'users', label: 'Many users are affected', hint: 'At least N distinct users hit the issue within the window.' },
  { value: 'frequency', label: 'An issue happens often', hint: 'At least N events within the window.' },
];
const TRIGGER_LABEL = Object.fromEntries(TRIGGERS.map((t) => [t.value, t.label])) as Record<AlertTrigger, string>;
const SEVERITIES = ['critical', 'high', 'warning', 'info'];

function ruleSummary(r: Pick<AlertRule, 'trigger' | 'threshold' | 'windowMinutes'>): string {
  const w = r.windowMinutes >= 60 && r.windowMinutes % 60 === 0 ? `${r.windowMinutes / 60} h` : `${r.windowMinutes} min`;
  if (r.trigger === 'spike') return `${r.threshold ?? 3}× the usual rate over ${w}`;
  if (r.trigger === 'users') return `${r.threshold ?? 10}+ users in ${w}`;
  if (r.trigger === 'frequency') return `${r.threshold ?? 100}+ events in ${w}`;
  return TRIGGER_LABEL[r.trigger];
}

function filterSummary(f: AlertRule['filters']): string {
  const parts: string[] = [];
  if (f.services?.length) parts.push(f.services.join(', '));
  if (f.envs?.length) parts.push(`env ${f.envs.join(', ')}`);
  if (f.teams?.length) parts.push(`team ${f.teams.join(', ')}`);
  if (f.sources?.length) parts.push(f.sources.map((s) => SOURCE_LABELS[s] ?? s).join(', '));
  if (f.levels?.length) parts.push(f.levels.join(', '));
  if (f.query) parts.push(`"${f.query}"`);
  return parts.join(' · ') || 'All issues';
}

function AlertsSection() {
  const isAdmin = useCan('admin');
  const rules = useAlertRules();
  const services = useServices();
  const channels = useChannels();
  const [editing, setEditing] = useState<AlertRule | 'new' | null>(null);
  const save = useAction((r: { id?: string; input: AlertRuleInput }) => (r.id ? errorsApi.updateAlertRule(r.id, r.input) : errorsApi.createAlertRule(r.input)), {
    invalidate: [['errors', 'alert-rules']],
  });
  const remove = useAction((id: string) => errorsApi.deleteAlertRule(id), { invalidate: [['errors', 'alert-rules']], success: 'Alert rule deleted' });
  const serviceName = (id: string | null) => (id ? (services.data?.find((s) => s.id === id)?.name ?? 'a service') : null);
  if (rules.error && !rules.data) return <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />;
  if (!rules.data) return <LoadingState />;
  const list = rules.data.rules;
  const toInput = (r: AlertRule): AlertRuleInput => ({
    name: r.name,
    enabled: r.enabled,
    trigger: r.trigger,
    threshold: r.threshold,
    windowMinutes: r.windowMinutes,
    filters: r.filters,
    page: r.page,
    serviceId: r.serviceId,
    severity: r.severity,
    channelIds: r.channelIds,
    frequencyMinutes: r.frequencyMinutes,
  });
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-xs text-zinc-500">
          Issue alerts open an alert on an on-call service, which pages through its escalation policy, and can also notify channels. An alert resolves by itself when the issue is resolved or
          ignored.
        </p>
        {isAdmin && (
          <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
            New alert rule
          </Button>
        )}
      </div>
      {list.length === 0 ? (
        <EmptyState
          icon={<BellRing />}
          title="No issue alerts yet"
          description="Page the payments on-call when a new checkout error appears, or when an issue hits 50 users in an hour."
          action={
            isAdmin ? (
              <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')}>
                New alert rule
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-zinc-800">
          <Table>
            <THead>
              <TH>Rule</TH>
              <TH>When</TH>
              <TH>Issues</TH>
              <TH>Then</TH>
              <TH>Last fired</TH>
              <TH>Enabled</TH>
              {isAdmin && <TH />}
            </THead>
            <tbody>
              {list.map((r) => {
                const svc = serviceName(r.serviceId);
                return (
                  <TR key={r.id}>
                    <TD className="font-medium text-zinc-100">{r.name}</TD>
                    <TD className="text-xs text-zinc-300">{ruleSummary(r)}</TD>
                    <TD className="max-w-60 truncate text-xs text-zinc-400" title={filterSummary(r.filters)}>
                      {filterSummary(r.filters)}
                    </TD>
                    <TD className="text-xs">
                      {r.page && svc ? (
                        <span className="text-rose-300">
                          Page {svc} <span className="text-zinc-500">({r.severity})</span>
                        </span>
                      ) : (
                        <span className="text-zinc-400">{r.channelIds.length ? `Notify ${r.channelIds.length} channel${r.channelIds.length === 1 ? '' : 's'}` : 'Record only'}</span>
                      )}
                    </TD>
                    <TD className="text-xs text-zinc-500">{r.lastFiredAt ? relativeTime(r.lastFiredAt) : 'never'}</TD>
                    <TD>
                      <Toggle size="sm" checked={r.enabled} disabled={!isAdmin} onChange={(enabled) => save.mutate({ id: r.id, input: { ...toInput(r), enabled } })} />
                    </TD>
                    {isAdmin && (
                      <TD>
                        <RowActions
                          onEdit={() => setEditing(r)}
                          onDelete={async () => {
                            if (await confirmDialog({ title: `Delete ${r.name}?`, message: 'Its open alerts are resolved.', confirmLabel: 'Delete', danger: true })) remove.mutate(r.id);
                          }}
                        />
                      </TD>
                    )}
                  </TR>
                );
              })}
            </tbody>
          </Table>
        </div>
      )}
      {editing && (
        <AlertRuleModal
          rule={editing === 'new' ? null : editing}
          services={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
          channels={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
          saving={save.isPending}
          onClose={() => setEditing(null)}
          onSave={(input) =>
            save.mutate(
              { id: editing === 'new' ? undefined : editing.id, input },
              {
                onSuccess: () => {
                  toast.success('Alert rule saved');
                  setEditing(null);
                },
              },
            )
          }
        />
      )}
    </div>
  );
}

function AlertRuleModal({
  rule,
  services,
  channels,
  saving,
  onClose,
  onSave,
}: {
  rule: AlertRule | null;
  services: Array<{ value: string; label: string }>;
  channels: Array<{ value: string; label: string; hint?: string }>;
  saving: boolean;
  onClose: () => void;
  onSave: (r: AlertRuleInput) => void;
}) {
  const facets = useFacets();
  const [name, setName] = useState(rule?.name ?? '');
  const [trigger, setTrigger] = useState<AlertTrigger>(rule?.trigger ?? 'new_issue');
  const [threshold, setThreshold] = useState<number | null>(rule?.threshold ?? null);
  const [windowMinutes, setWindow] = useState<number | null>(rule?.windowMinutes ?? 60);
  const [services_, setServices] = useState<string[]>(rule?.filters.services ?? []);
  const [envs, setEnvs] = useState<string[]>(rule?.filters.envs ?? []);
  const [teams, setTeams] = useState<string[]>(rule?.filters.teams ?? []);
  const [sources, setSources] = useState<string[]>(rule?.filters.sources ?? []);
  const [levels, setLevels] = useState<string[]>(rule?.filters.levels ?? []);
  const [query, setQuery] = useState(rule?.filters.query ?? '');
  const [page, setPage] = useState(rule?.page ?? true);
  const [serviceId, setServiceId] = useState(rule?.serviceId ?? '');
  const [severity, setSeverity] = useState(rule?.severity ?? 'high');
  const [channelIds, setChannelIds] = useState<string[]>(rule?.channelIds ?? []);
  const [frequency, setFrequency] = useState<number | null>(rule?.frequencyMinutes ?? 60);
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [preview, setPreview] = useState<AlertPreviewHit[] | null>(null);
  const windowed = trigger === 'spike' || trigger === 'users' || trigger === 'frequency';
  const defaults: Record<string, number> = { spike: 3, users: 10, frequency: 100 };
  const filters = {
    services: services_.length ? services_ : undefined,
    envs: envs.length ? envs : undefined,
    teams: teams.length ? teams : undefined,
    sources: sources.length ? sources : undefined,
    levels: levels.length ? levels : undefined,
    query: query.trim() || undefined,
  };
  const core = { trigger, threshold: windowed ? (threshold ?? defaults[trigger]!) : null, windowMinutes: windowMinutes ?? 60, filters };
  const runPreview = useAction(() => errorsApi.previewAlertRule(core), { onSuccess: (r) => setPreview(r.issues) });
  const pages = page && Boolean(serviceId);
  const valid = name.trim() && (!page || serviceId) && (windowMinutes ?? 0) >= 1;
  const thresholdLabel = trigger === 'spike' ? 'Times the usual rate' : trigger === 'users' ? 'Users' : 'Events';
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={rule ? 'Edit issue alert' : 'New issue alert'}
      icon={<BellRing />}
      footer={
        <>
          <Button variant="ghost" className="mr-auto" icon={<Send />} disabled={runPreview.isPending} onClick={() => runPreview.mutate()}>
            Preview
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!valid || saving}
            onClick={() =>
              onSave({ ...core, name: name.trim(), enabled, page: pages, serviceId: serviceId || null, severity, channelIds, frequencyMinutes: frequency ?? 60 })
            }
          >
            Save alert rule
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <Field label="Name" required>
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="New checkout errors page payments" />
        </Field>
        <div>
          <div className="mb-2 text-xs font-medium text-zinc-300">When</div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {TRIGGERS.map((t) => (
              <button
                key={t.value}
                type="button"
                onClick={() => setTrigger(t.value)}
                className={clsx(
                  'rounded-lg border px-3 py-2 text-left transition-colors',
                  trigger === t.value ? 'border-accent-500/60 bg-accent-500/10' : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700',
                )}
              >
                <div className="text-[13px] font-medium text-zinc-100">{t.label}</div>
                <div className="mt-0.5 text-[11px] text-zinc-500">{t.hint}</div>
              </button>
            ))}
          </div>
          {windowed && (
            <FormGrid className="mt-3">
              <Field label={thresholdLabel}>
                <NumberInput value={threshold ?? defaults[trigger]!} onChange={setThreshold} min={trigger === 'spike' ? 1.5 : 1} step={trigger === 'spike' ? 0.5 : 1} />
              </Field>
              <Field label="Window">
                <NumberInput value={windowMinutes} onChange={setWindow} min={1} max={10080} suffix="min" />
              </Field>
            </FormGrid>
          )}
        </div>
        <div>
          <div className="mb-2 text-xs font-medium text-zinc-300">For issues matching</div>
          <FormGrid>
            <Field label="Services" hint="Empty means all">
              <TagInput value={services_} onChange={setServices} suggestions={(facets.data?.services ?? []).map((s) => s.value)} placeholder="checkout" />
            </Field>
            <Field label="Environments">
              <TagInput value={envs} onChange={setEnvs} suggestions={(facets.data?.envs ?? []).map((s) => s.value)} placeholder="production" />
            </Field>
            <Field label="Owning teams">
              <TagInput value={teams} onChange={setTeams} suggestions={facets.data?.teams ?? []} placeholder="payments" />
            </Field>
            <Field label="Sources">
              <MultiSelect value={sources} onChange={setSources} options={ERROR_SOURCES.map((s) => ({ value: s, label: SOURCE_LABELS[s] ?? s }))} placeholder="Any source" />
            </Field>
            <Field label="Levels">
              <MultiSelect value={levels} onChange={setLevels} options={ERROR_LEVELS.map((s) => ({ value: s, label: s }))} placeholder="Any level" />
            </Field>
            <Field label="Search" hint="Inbox syntax, e.g. is:unassigned release:2.14.*">
              <Input mono value={query} onChange={(e) => setQuery(e.target.value)} placeholder="type:TypeError" />
            </Field>
          </FormGrid>
        </div>
        <div>
          <div className="mb-2 text-xs font-medium text-zinc-300">Then</div>
          <div className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/30 p-3">
            <Toggle checked={page} onChange={setPage} label="Page an on-call service" description="Opens an alert on the service: its escalation policy pages whoever is on call." />
            {page && (
              <FormGrid>
                <Field label="Service" required>
                  <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} placeholder="Pick a service" options={services} />
                </Field>
                <Field label="Severity">
                  <Select value={severity} onChange={(e) => setSeverity(e.target.value)} options={SEVERITIES.map((s) => ({ value: s, label: s }))} />
                </Field>
              </FormGrid>
            )}
            <Field label="Also notify channels">
              <MultiSelect value={channelIds} onChange={setChannelIds} options={channels} placeholder="No channels" />
            </Field>
            <Field label="At most once per issue every" hint="Event triggers (new issue, regression) fire once per occurrence">
              <NumberInput value={frequency} onChange={setFrequency} min={1} max={10080} suffix="min" />
            </Field>
          </div>
        </div>
        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
        {preview && (
          <div className="rounded-lg border border-zinc-800 p-3">
            <div className="mb-2 text-xs font-medium text-zinc-300">
              {preview.length ? `Would fire now for ${preview.length} issue${preview.length === 1 ? '' : 's'}` : 'Would not fire for any issue right now'}
            </div>
            <ul className="max-h-48 space-y-1 overflow-y-auto text-xs">
              {preview.map((h) => (
                <li key={h.issueId} className="flex gap-2">
                  <Link to={`/errors/issues/${issueRef(h.shortId)}`} className="shrink-0 font-mono text-accent-300 hover:text-accent-200">
                    {issueRef(h.shortId)}
                  </Link>
                  <span className="min-w-0 flex-1 truncate text-zinc-300">{h.title}</span>
                  <span className="shrink-0 text-zinc-500">{h.reason}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------------------- webhooks

const WEBHOOK_EVENTS = ['issue.created', 'issue.regressed', 'issue.resolved', 'issue.ignored', 'issue.assigned', 'issue.alert', 'issue.commented'];

function WebhooksSection() {
  const hooks = useWebhooks(true);
  const [editing, setEditing] = useState<{ id?: string; input: WebhookInput } | null>(null);
  const save = useAction((w: { id?: string; input: WebhookInput }) => (w.id ? errorsApi.updateWebhook(w.id, w.input) : errorsApi.createWebhook(w.input)), {
    invalidate: [['errors', 'webhooks']],
    success: 'Webhook saved',
    onSuccess: () => setEditing(null),
  });
  const remove = useAction((id: string) => errorsApi.deleteWebhook(id), { invalidate: [['errors', 'webhooks']], success: 'Webhook deleted' });
  const test = useAction((id: string) => errorsApi.testWebhook(id), {
    invalidate: [['errors', 'webhooks']],
    onSuccess: (r) => (r.error ? toast.error(`Test failed: ${r.error}`) : toast.success(`Test delivered (HTTP ${r.status})`)),
  });
  if (hooks.error && !hooks.data) return <ErrorState error={hooks.error} onRetry={() => void hooks.refetch()} />;
  if (!hooks.data) return <LoadingState />;
  const list = hooks.data.webhooks;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-xs text-zinc-500">
          Issue events are POSTed as JSON within seconds, signed with HMAC-SHA256 in <code className="font-mono text-zinc-400">X-Opsvorn-Signature</code> when a secret is set.
        </p>
        <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing({ input: { name: '', url: '', events: ['issue.created', 'issue.regressed'], enabled: true } })}>
          New webhook
        </Button>
      </div>
      {list.length === 0 ? (
        <EmptyState compact icon={<Webhook />} title="No webhooks" description="Send new issues and regressions to a ticketing bot, a chat bridge or your own automation." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-zinc-800">
          <Table>
            <THead>
              <TH>Webhook</TH>
              <TH>Events</TH>
              <TH>Last delivery</TH>
              <TH>Enabled</TH>
              <TH />
            </THead>
            <tbody>
              {list.map((w) => (
                <TR key={w.id}>
                  <TD className="max-w-80">
                    <div className="font-medium text-zinc-100">{w.name}</div>
                    <div className="truncate font-mono text-[11px] text-zinc-500">{w.url}</div>
                  </TD>
                  <TD>
                    <div className="flex flex-wrap gap-1">
                      {w.events.map((e) => (
                        <Badge key={e} tone="neutral">
                          {e.replace('issue.', '')}
                        </Badge>
                      ))}
                    </div>
                  </TD>
                  <TD className="text-xs">
                    {w.lastDeliveryAt ? (
                      <span className={w.lastError ? 'text-rose-300' : 'text-emerald-300'} title={w.lastError ?? undefined}>
                        {w.lastError ? 'Failed' : `HTTP ${w.lastStatus}`} · <span className="text-zinc-500">{relativeTime(w.lastDeliveryAt)}</span>
                      </span>
                    ) : (
                      <span className="text-zinc-500">never</span>
                    )}
                  </TD>
                  <TD>
                    <Toggle size="sm" checked={w.enabled} onChange={(enabled) => save.mutate({ id: w.id, input: { name: w.name, url: w.url, events: w.events, enabled } })} />
                  </TD>
                  <TD>
                    <span className="flex justify-end gap-0.5">
                      <Button size="xs" variant="ghost" icon={<Send />} disabled={test.isPending} onClick={() => test.mutate(w.id)}>
                        Test
                      </Button>
                      <RowActions
                        onEdit={() => setEditing({ id: w.id, input: { name: w.name, url: w.url, events: w.events, enabled: w.enabled } })}
                        onDelete={async () => {
                          if (await confirmDialog({ title: `Delete ${w.name}?`, confirmLabel: 'Delete', danger: true })) remove.mutate(w.id);
                        }}
                      />
                    </span>
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      {editing && (
        <WebhookModal
          initial={editing.input}
          hasSecret={Boolean(editing.id && list.find((w) => w.id === editing.id)?.hasSecret)}
          saving={save.isPending}
          onClose={() => setEditing(null)}
          onSave={(input) => save.mutate({ id: editing.id, input })}
        />
      )}
    </div>
  );
}

function WebhookModal({ initial, hasSecret, saving, onClose, onSave }: { initial: WebhookInput; hasSecret: boolean; saving: boolean; onClose: () => void; onSave: (w: WebhookInput) => void }) {
  const [name, setName] = useState(initial.name);
  const [url, setUrl] = useState(initial.url);
  const [secret, setSecret] = useState('');
  const [clearSecret, setClearSecret] = useState(false);
  const [events, setEvents] = useState<string[]>(initial.events);
  const [enabled, setEnabled] = useState(initial.enabled);
  const valid = name.trim() && /^https?:\/\/\S+$/.test(url.trim()) && events.length > 0;
  return (
    <Modal
      open
      onClose={onClose}
      title={initial.name ? 'Edit webhook' : 'New webhook'}
      icon={<Webhook />}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!valid || saving}
            onClick={() => onSave({ name: name.trim(), url: url.trim(), events, enabled, ...(clearSecret ? { secret: null } : secret ? { secret } : {}) })}
          >
            Save webhook
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Name" required>
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Ticket bot" />
        </Field>
        <Field label="URL" required>
          <Input mono value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.example.com/opsvorn" />
        </Field>
        <Field label="Signing secret" hint={hasSecret ? 'A secret is set; leave empty to keep it' : 'Optional'}>
          <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} disabled={clearSecret} autoComplete="new-password" />
        </Field>
        {hasSecret && <Toggle size="sm" checked={clearSecret} onChange={setClearSecret} label="Remove the secret" />}
        <Field label="Events" required>
          <MultiSelect value={events} onChange={setEvents} options={WEBHOOK_EVENTS.map((e) => ({ value: e, label: e }))} />
        </Field>
        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------------------- source maps

function SourceMapsSection() {
  const canWrite = useCan('responder');
  const maps = useSourceMaps();
  const remove = useAction((id: string) => errorsApi.deleteSourceMap(id), { invalidate: [['errors', 'sourcemaps']], success: 'Source map deleted' });
  if (maps.error && !maps.data) return <ErrorState error={maps.error} onRetry={() => void maps.refetch()} />;
  if (!maps.data) return <LoadingState />;
  const list = maps.data.sourceMaps;
  // $RELEASE is left for the CI shell to fill in with the version the SDK reports.
  const upload = `curl -X POST '${window.location.origin}/api/v1/errors/sourcemaps' \\
  -H 'Authorization: Bearer <API key>' -H 'Content-Type: application/json' \\
  -d "{\\"service\\":\\"${list[0]?.service ?? 'web'}\\",\\"release\\":\\"$RELEASE\\",\\"file\\":\\"assets/app.js\\",\\"map\\":$(cat dist/assets/app.js.map)}"`;
  return (
    <div className="space-y-4">
      <SectionCard
        title="Upload from CI"
        icon={<Code2 />}
        description="Minified browser stack traces are mapped back to the original files, lines and functions. Upload each bundle's map with the service and release your SDK reports."
      >
        <CodeBlock code={upload} />
      </SectionCard>
      {list.length === 0 ? (
        <EmptyState compact icon={<FileCode2 />} title="No source maps" description="Upload one map per bundle and release; frames whose file ends with the map's file name are mapped." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-zinc-800">
          <Table>
            <THead>
              <TH>File</TH>
              <TH>Service</TH>
              <TH>Release</TH>
              <TH className="text-right">Size</TH>
              <TH className="text-right">Uploaded</TH>
              {canWrite && <TH />}
            </THead>
            <tbody>
              {list.map((m) => (
                <TR key={m.id}>
                  <TD className="font-mono text-xs text-zinc-200">{m.file}</TD>
                  <TD className="text-xs text-zinc-300">{m.service}</TD>
                  <TD className="font-mono text-xs text-zinc-300">{m.release}</TD>
                  <TD className="text-right text-xs text-zinc-400 tabular">{formatBytes(m.size)}</TD>
                  <TD className="text-right text-xs text-zinc-500">{relativeTime(m.createdAt)}</TD>
                  {canWrite && (
                    <TD className="text-right">
                      <Button
                        size="xs"
                        variant="ghost"
                        icon={<Trash2 />}
                        aria-label="Delete source map"
                        onClick={async () => {
                          if (await confirmDialog({ title: `Delete the map of ${m.file}?`, confirmLabel: 'Delete', danger: true })) remove.mutate(m.id);
                        }}
                      />
                    </TD>
                  )}
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------- sources

const BUILT_IN: Record<string, { title: string; how: string; to?: string }> = {
  apm: { title: 'APM traces', how: 'Spans with an error status or exception events (OpenTelemetry or compatible tracers) become issues, grouped like the APM error groups.', to: '/apm' },
  rum: { title: 'Real user monitoring', how: 'Browser and mobile RUM errors, with the session, user and page that hit them.', to: '/rum' },
  logs: { title: 'Logs', how: 'Error logs carrying an exception (exception.type, exception.stacktrace, or a stack trace in the message).', to: '/logs' },
  mobile: { title: 'Mobile crashes', how: 'Crash reports registered by the mobile crash reporting module, with crash-free sessions per release.' },
  sdk: { title: 'HTTP and compatible SDKs', how: 'POST /api/v1/errors/events with an ingest key, or point a Sentry SDK at a project DSN (store and envelope endpoints).' },
};

function SourcesSection() {
  const sources = useSources();
  if (sources.error && !sources.data) return <ErrorState error={sources.error} onRetry={() => void sources.refetch()} />;
  if (!sources.data) return <LoadingState />;
  return (
    <div className="space-y-5">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {sources.data.builtIn.map((s) => {
          const info = BUILT_IN[s.kind];
          return (
            <div key={s.kind} className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
              <div className="flex items-center justify-between">
                <span className="font-medium text-zinc-100">{info?.title ?? s.kind}</span>
                <Badge tone={s.issues ? 'emerald' : 'neutral'}>{s.issues ? `${formatNumber(s.issues)} ${s.issues === 1 ? 'issue' : 'issues'}` : 'no issues yet'}</Badge>
              </div>
              <p className="mt-1.5 text-xs text-zinc-500">{info?.how}</p>
              {info?.to && (
                <Link to={info.to} className="mt-2 inline-block text-xs text-accent-300 hover:text-accent-200">
                  Open {SOURCE_LABELS[s.kind] ?? s.kind}
                </Link>
              )}
            </div>
          );
        })}
      </div>
      <SectionCard title="Registered sources" description="Other modules can feed the inbox through registerErrorSource().">
        {sources.data.registered.length === 0 ? (
          <p className="text-xs text-zinc-500">No extra sources are registered.</p>
        ) : (
          <ul className="space-y-2 text-xs">
            {sources.data.registered.map((r) => (
              <li key={r.name} className="flex items-center gap-2">
                <Badge tone="neutral">{r.kind}</Badge>
                <span className="font-medium text-zinc-200">{r.name}</span>
                <span className="text-zinc-500">{r.description}</span>
                <span className="ml-auto text-zinc-600">{r.mode}</span>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}
