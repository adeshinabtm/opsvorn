import clsx from 'clsx';
import { FileText, FolderKanban, Pencil, Plug, Plus, Trash2 } from 'lucide-react';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { Link, Route, Routes, useNavigate, useSearchParams } from 'react-router';
import { CASE_PRIORITIES, PRIORITY_META, PROJECT_KEY_RE, type CasePriority, type CaseProjectSummary, type CaseTemplate } from '@shared/cases';
import { EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR, Tabs } from '../../components/data';
import { Field, FormGrid, Input, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button, Card } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle, useUsers } from '../../lib/hooks';
import NotFound from '../NotFound';
import { casesApi, useCaseFacets, useCaseProjects, useCaseTemplates, useConnectionOptions, type TemplateInput } from './api';
import { CasesHeader, Person, PriorityChip, STATUS_DOT, TicketGlyph } from './common';

const ConnectionsPanel = lazy(() => import('./Connections'));
const ProjectEditor = lazy(() => import('./ProjectEditor'));

type Tab = 'projects' | 'templates' | 'connections';

// ------------------------------------------------------------------ projects

function NewProjectModal({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [description, setDescription] = useState('');
  const suggested = name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean)
    .map((w, _i, all) => (all.length === 1 ? w.slice(0, 4) : w[0]))
    .join('')
    .replace(/^[0-9]+/, '')
    .slice(0, 10);
  const effective = keyTouched ? key : suggested;
  const valid = PROJECT_KEY_RE.test(effective);
  const create = useAction(() => casesApi.createProject({ key: effective, name: name.trim(), description: description.trim() }), {
    invalidate: ['cases'],
    success: (p) => `Created ${p.key}`,
    onSuccess: (p) => {
      onClose();
      void navigate(`/cases/settings/projects/${p.key}`);
    },
  });
  const submit = () => {
    if (valid && name.trim()) create.mutate();
  };
  return (
    <Modal
      open
      onClose={onClose}
      icon={<FolderKanban />}
      title="New project"
      description="Projects group cases with their own statuses, SLAs, automation and ticket sync."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={create.isPending} disabled={!valid || !name.trim()}>
            Create project
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <FormGrid cols={1}>
          <Field label="Name" htmlFor="np-name" required>
            <Input id="np-name" data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Customer escalations" maxLength={100} />
          </Field>
          <Field
            label="Key"
            htmlFor="np-key"
            required
            hint="2 to 10 capital letters or digits, starting with a letter. Prefixes case numbers, like ESC-42."
            error={effective && !valid ? 'Use 2 to 10 capital letters or digits, starting with a letter' : undefined}
          >
            <Input
              id="np-key"
              value={effective}
              onChange={(e) => {
                setKeyTouched(true);
                setKey(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''));
              }}
              placeholder="ESC"
              mono
              maxLength={10}
              className="w-40"
            />
          </Field>
          <Field label="Description" htmlFor="np-desc">
            <Textarea id="np-desc" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} maxLength={2000} placeholder="What belongs in this project" />
          </Field>
        </FormGrid>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function ProjectsPanel() {
  const isAdmin = useCan('admin');
  const [archived, setArchived] = useState(false);
  const q = useCaseProjects(true);
  const options = useConnectionOptions();
  const users = useUsers();
  const [creating, setCreating] = useState(false);
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const all = q.data ?? [];
  const list = all.filter((p) => archived || !p.archived);
  const hidden = all.length - list.length;
  const syncName = (p: CaseProjectSummary) => options.data?.find((o) => o.id === p.sync.connectionId);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        {all.some((p) => p.archived) && <Toggle checked={archived} onChange={setArchived} label={`Show archived${hidden ? ` (${hidden})` : ''}`} size="sm" />}
        {isAdmin && (
          <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)} className="ml-auto">
            New project
          </Button>
        )}
      </div>
      {!list.length ? (
        <EmptyState icon={<FolderKanban />} title="No projects" description="Create a project to start tracking cases." />
      ) : (
        <Card className="overflow-hidden">
          <Table>
            <THead>
              <TH>Project</TH>
              <TH>Workflow</TH>
              <TH className="text-right">Open</TH>
              <TH className="text-right">In progress</TH>
              <TH className="text-right">SLA breached</TH>
              <TH>Automation</TH>
              <TH>Ticket sync</TH>
              <TH>Defaults</TH>
            </THead>
            <tbody>
              {list.map((p) => {
                const conn = syncName(p);
                return (
                  <TR key={p.id} className={clsx(p.archived && 'opacity-60')}>
                    <TD>
                      <Link to={`/cases/settings/projects/${p.key}`} className="group flex items-center gap-2.5">
                        <span className="rounded bg-accent-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent-200">{p.key}</span>
                        <span className="font-medium text-zinc-100 group-hover:underline">{p.name}</span>
                        {p.archived && <Badge tone="amber">Archived</Badge>}
                      </Link>
                    </TD>
                    <TD>
                      <span className="flex items-center gap-1" title={p.statuses.map((s) => s.name).join(' → ')}>
                        {p.statuses.map((s) => (
                          <span key={s.key} className={clsx('size-2 rounded-full', STATUS_DOT[s.color])} />
                        ))}
                        <span className="ml-1 text-xs text-zinc-500">{p.statuses.length} statuses</span>
                      </span>
                    </TD>
                    <TD className="tabular text-right">
                      <Link to={`/cases?project=${p.key}&category=open`} className="text-zinc-300 hover:underline">
                        {p.counts.open}
                      </Link>
                    </TD>
                    <TD className="tabular text-right">
                      <Link to={`/cases?project=${p.key}&category=active`} className="text-zinc-300 hover:underline">
                        {p.counts.active}
                      </Link>
                    </TD>
                    <TD className="tabular text-right">
                      {p.counts.breached ? (
                        <Link to={`/cases?project=${p.key}&sla=breached`} className="font-medium text-rose-300 hover:underline">
                          {p.counts.breached}
                        </Link>
                      ) : (
                        <span className="text-zinc-600">0</span>
                      )}
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      {p.rules.length ? `${p.rules.filter((r) => r.enabled).length} of ${pluralize(p.rules.length, 'rule')} on` : <span className="text-zinc-600">None</span>}
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      {conn && (conn.kind === 'jira' || conn.kind === 'servicenow') ? (
                        <span className="inline-flex items-center gap-1.5">
                          <TicketGlyph kind={conn.kind} />
                          {conn.name}
                          {p.sync.autoCreate && <span className="text-zinc-600">· auto ≤{p.sync.autoCreate}</span>}
                        </span>
                      ) : (
                        <span className="text-zinc-600">Off</span>
                      )}
                    </TD>
                    <TD className="text-xs text-zinc-400">
                      <div className="flex items-center gap-2">
                        {p.defaultAssigneeId ? <Person user={users.data?.find((u) => u.id === p.defaultAssigneeId)} fallback="Someone" /> : null}
                        {p.defaultTeam && <span>{p.defaultTeam}</span>}
                        {!p.defaultAssigneeId && !p.defaultTeam && <span className="text-zinc-600">None</span>}
                      </div>
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        </Card>
      )}
      {creating && <NewProjectModal onClose={() => setCreating(false)} />}
    </div>
  );
}

// ------------------------------------------------------------------ templates

function TemplateModal({ template, onClose }: { template?: CaseTemplate; onClose: () => void }) {
  const projects = useCaseProjects();
  const users = useUsers();
  const facets = useCaseFacets();
  const [d, setD] = useState<Required<TemplateInput>>({
    projectId: template?.projectId ?? null,
    name: template?.name ?? '',
    title: template?.title ?? '',
    description: template?.description ?? '',
    priority: template?.priority ?? 'P3',
    labels: template?.labels ?? [],
    team: template?.team ?? null,
    assigneeId: template?.assigneeId ?? null,
  });
  const save = useAction((body: TemplateInput) => (template ? casesApi.updateTemplate(template.id, body) : casesApi.createTemplate(body)), {
    invalidate: ['cases'],
    success: template ? 'Template saved' : 'Template created',
    onSuccess: onClose,
  });
  const submit = () => {
    if (d.name.trim()) save.mutate({ ...d, name: d.name.trim(), team: d.team?.trim() || null });
  };
  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      icon={<FileText />}
      title={template ? `Edit "${template.name}"` : 'New template'}
      description="Templates prefill the New case form. Anyone who can open cases can use them."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} loading={save.isPending} disabled={!d.name.trim()}>
            {template ? 'Save template' : 'Create template'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormGrid>
          <Field label="Template name" htmlFor="t-name" required>
            <Input id="t-name" data-autofocus value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="Customer escalation" maxLength={80} />
          </Field>
          <Field label="Project" htmlFor="t-project" hint="Where the template is offered">
            <Select
              id="t-project"
              value={d.projectId ?? ''}
              onChange={(e) => setD({ ...d, projectId: e.target.value || null })}
              options={[{ value: '', label: 'Every project' }, ...(projects.data ?? []).map((p) => ({ value: p.id, label: `${p.key} · ${p.name}` }))]}
            />
          </Field>
        </FormGrid>
        <Field label="Case title" htmlFor="t-title" hint="Prefilled; the reporter finishes it">
          <Input id="t-title" value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} placeholder="Escalation: <customer> – <problem>" maxLength={300} />
        </Field>
        <Field label="Description" htmlFor="t-desc" hint="Markdown. A checklist works well.">
          <Textarea id="t-desc" value={d.description} onChange={(e) => setD({ ...d, description: e.target.value })} rows={7} mono placeholder={'## Impact\n\n## Steps so far\n- [ ] '} />
        </Field>
        <FormGrid cols={3}>
          <Field label="Priority" htmlFor="t-priority">
            <Select
              id="t-priority"
              value={d.priority}
              onChange={(e) => setD({ ...d, priority: e.target.value as CasePriority })}
              options={CASE_PRIORITIES.map((k) => ({ value: k, label: `${k} · ${PRIORITY_META[k].label}` }))}
            />
          </Field>
          <Field label="Assignee" htmlFor="t-assignee">
            <Select
              id="t-assignee"
              value={d.assigneeId ?? ''}
              onChange={(e) => setD({ ...d, assigneeId: e.target.value || null })}
              options={[{ value: '', label: 'Project default' }, ...(users.data ?? []).map((u) => ({ value: u.id, label: u.name }))]}
            />
          </Field>
          <Field label="Team" htmlFor="t-team">
            <Input id="t-team" list="t-teams" value={d.team ?? ''} onChange={(e) => setD({ ...d, team: e.target.value })} placeholder="Project default" maxLength={80} />
            <datalist id="t-teams">
              {(facets.data?.teams ?? []).map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          </Field>
        </FormGrid>
        <Field label="Labels">
          <TagInput value={d.labels} onChange={(labels) => setD({ ...d, labels })} placeholder="Add labels" suggestions={(facets.data?.labels ?? []).map((l) => l.label)} />
        </Field>
      </div>
    </Modal>
  );
}

function TemplatesPanel() {
  const canAct = useCan('responder');
  const q = useCaseTemplates();
  const projects = useCaseProjects(true);
  const users = useUsers();
  const [editing, setEditing] = useState<CaseTemplate | 'new' | null>(null);
  const remove = useAction((t: CaseTemplate) => casesApi.deleteTemplate(t.id), { invalidate: ['cases'], success: 'Template deleted' });
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const list = q.data ?? [];
  const projectKey = (id: string | null) => (id ? (projects.data?.find((p) => p.id === id)?.key ?? '?') : null);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center">
        <p className="text-[13px] text-zinc-400">Templates prefill title, description, priority, labels, team and assignee in the New case form.</p>
        {canAct && (
          <Button variant="primary" icon={<Plus />} onClick={() => setEditing('new')} className="ml-auto">
            New template
          </Button>
        )}
      </div>
      {!list.length ? (
        <EmptyState
          icon={<FileText />}
          title="No templates"
          description="Save the shape of a case you open often, like a customer escalation or a security review."
          action={
            canAct && (
              <Button icon={<Plus />} onClick={() => setEditing('new')}>
                Create a template
              </Button>
            )
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {list.map((t) => (
            <Card key={t.id} className="group flex flex-col gap-2 p-4">
              <div className="flex items-start gap-2">
                <FileText className="mt-0.5 size-4 shrink-0 text-zinc-500" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-zinc-100">{t.name}</div>
                  <div className="truncate text-xs text-zinc-500">{t.title || 'No title'}</div>
                </div>
                {canAct && (
                  <div className="flex gap-0.5 opacity-60 transition-opacity group-hover:opacity-100">
                    <button type="button" aria-label={`Edit ${t.name}`} onClick={() => setEditing(t)} className="cursor-pointer rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200">
                      <Pencil className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${t.name}`}
                      onClick={async () => {
                        if (await confirmDialog({ title: `Delete "${t.name}"?`, confirmLabel: 'Delete', danger: true })) remove.mutate(t);
                      }}
                      className="cursor-pointer rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-300"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                )}
              </div>
              <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
                <PriorityChip priority={t.priority} />
                <Badge tone={t.projectId ? 'accent' : 'neutral'}>{projectKey(t.projectId) ?? 'All projects'}</Badge>
                {t.team && <Badge>{t.team}</Badge>}
                {t.labels.slice(0, 3).map((l) => (
                  <Badge key={l} tone="slate">
                    {l}
                  </Badge>
                ))}
                {t.labels.length > 3 && <span className="text-[11px] text-zinc-500">+{t.labels.length - 3}</span>}
                {t.assigneeId && <Person user={users.data?.find((u) => u.id === t.assigneeId)} fallback="Someone" className="ml-auto" />}
              </div>
            </Card>
          ))}
        </div>
      )}
      {editing && <TemplateModal template={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

// ------------------------------------------------------------------ page

function SettingsHome() {
  const [params, setParams] = useSearchParams();
  const isAdmin = useCan('admin');
  const projects = useCaseProjects(true);
  const templates = useCaseTemplates();
  const tab = (params.get('tab') as Tab) || 'projects';
  useDocumentTitle('Case settings');
  const tabs: Array<{ value: Tab; label: string; icon: ReactNode; count?: number }> = [
    { value: 'projects', label: 'Projects', icon: <FolderKanban />, count: projects.data?.filter((p) => !p.archived).length },
    { value: 'templates', label: 'Templates', icon: <FileText />, count: templates.data?.length },
    ...(isAdmin ? [{ value: 'connections' as const, label: 'Connections', icon: <Plug /> }] : []),
  ];
  return (
    <>
      <CasesHeader description="Projects, workflows, SLAs, automation, templates and the Jira, ServiceNow, Slack, Teams and video bridge connections." />
      <Tabs
        tabs={tabs}
        value={tab}
        onChange={(t) =>
          setParams(
            (prev) => {
              const n = new URLSearchParams(prev);
              if (t === 'projects') n.delete('tab');
              else n.set('tab', t);
              return n;
            },
            { replace: true },
          )
        }
        className="mb-5"
      />
      {tab === 'projects' && <ProjectsPanel />}
      {tab === 'templates' && <TemplatesPanel />}
      {tab === 'connections' && <ConnectionsPanel />}
    </>
  );
}

export default function CaseSettings() {
  return (
    <Suspense fallback={<LoadingState />}>
      <Routes>
        <Route index element={<SettingsHome />} />
        <Route path="projects/:key" element={<ProjectEditor />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Suspense>
  );
}
