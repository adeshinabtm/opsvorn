import { Briefcase, ExternalLink, FileText, Flame, Siren } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { CASE_PRIORITIES, PRIORITY_META, type CasePriority, type CaseSourceKind } from '@shared/cases';
import { Field, Input, Select, TagInput, Textarea } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Button } from '../../components/ui';
import { useCan, useUser } from '../../lib/auth';
import { fromLocalInput } from '../../lib/format';
import { useAction, useUsers } from '../../lib/hooks';
import { casesApi, useCaseFacets, useCaseProjects, useCaseTemplates, type CaseInput, type LinkInput } from './api';
import { caseHref } from './common';

export interface CaseSourceInput {
  kind: CaseSourceKind;
  ref?: string;
  title?: string;
  url?: string;
}

/**
 * Opens a case. With an alert or incident source, the server fills in what is left blank
 * (title, description and priority) and links the source and its service.
 */
export function CreateCaseModal({
  open,
  onClose,
  defaultProjectId,
  source,
  links,
  sourceLabel,
  defaultTitle,
  navigateOnCreate = true,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  defaultProjectId?: string;
  source?: CaseSourceInput;
  links?: LinkInput[];
  /** One line describing the source, e.g. the alert summary. */
  sourceLabel?: ReactNode;
  defaultTitle?: string;
  navigateOnCreate?: boolean;
  onCreated?: (c: { id: string; key: string }) => void;
}) {
  const navigate = useNavigate();
  const me = useUser();
  const isAdmin = useCan('admin');
  const projects = useCaseProjects();
  const templates = useCaseTemplates();
  const users = useUsers();
  const facets = useCaseFacets();

  const [projectId, setProjectId] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<CasePriority | ''>('');
  const [assignee, setAssignee] = useState('');
  const [team, setTeam] = useState('');
  const [labels, setLabels] = useState<string[]>([]);
  const [due, setDue] = useState('');

  const active = useMemo(() => (projects.data ?? []).filter((p) => !p.archived), [projects.data]);

  useEffect(() => {
    if (!open) return;
    setTemplateId('');
    setTitle(defaultTitle ?? '');
    setDescription('');
    setPriority('');
    setAssignee('');
    setTeam('');
    setLabels([]);
    setDue('');
  }, [open, defaultTitle]);

  useEffect(() => {
    if (!open || !active.length) return;
    setProjectId((cur) => {
      if (cur && active.some((p) => p.id === cur)) return cur;
      const want = defaultProjectId && active.find((p) => p.id === defaultProjectId || p.key === defaultProjectId.toUpperCase());
      return (want || active[0]!).id;
    });
  }, [open, active, defaultProjectId]);

  const project = active.find((p) => p.id === projectId);
  const projectTemplates = (templates.data ?? []).filter((t) => !t.projectId || t.projectId === projectId);
  const fromSource = source?.kind === 'alert' || source?.kind === 'incident';
  const defaultAssignee = project?.defaultAssigneeId ? users.data?.find((u) => u.id === project.defaultAssigneeId)?.name : undefined;

  const applyTemplate = (id: string) => {
    setTemplateId(id);
    const t = projectTemplates.find((x) => x.id === id);
    if (!t) return;
    if (t.title) setTitle(t.title);
    if (t.description) setDescription(t.description);
    if (t.priority) setPriority(t.priority);
    if (t.assigneeId) setAssignee(t.assigneeId);
    if (t.team) setTeam(t.team);
    if (t.labels.length) setLabels(t.labels);
  };

  const create = useAction((body: CaseInput) => casesApi.create(body), {
    invalidate: ['cases', 'incident-integrations'],
    success: (c) => `Opened ${c.key}`,
    onSuccess: (c) => {
      onCreated?.(c);
      onClose();
      if (navigateOnCreate) void navigate(caseHref(c));
    },
  });

  const canSubmit = Boolean(project) && (fromSource || title.trim().length > 0) && !create.isPending;
  const submit = () => {
    if (!canSubmit || !project) return;
    create.mutate({
      projectId: project.id,
      title: title.trim() || undefined,
      description: description.trim() || undefined,
      priority: priority || undefined,
      assigneeId: assignee === 'none' ? null : assignee || undefined,
      team: team.trim() || undefined,
      labels: labels.length ? labels : undefined,
      dueAt: fromLocalInput(due) ?? undefined,
      source,
      links,
    });
  };

  const noProjects = projects.isSuccess && !active.length;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      icon={<Briefcase />}
      title="New case"
      description="Track work that outlives an alert: an investigation, a fix, a follow-up. Cases have owners, SLAs and can sync to Jira or ServiceNow."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Briefcase />} onClick={submit} loading={create.isPending} disabled={!canSubmit}>
            Open case
          </Button>
        </>
      }
    >
      {noProjects ? (
        <div className="flex flex-col items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-4 text-sm text-zinc-300">
          <div>Cases live in projects, each with its own statuses, SLAs and ticket sync. There are no projects yet.</div>
          {isAdmin ? (
            <Link to="/cases/settings" onClick={onClose} className="inline-flex items-center gap-1.5 text-accent-300 hover:text-accent-200">
              Create a project <ExternalLink className="size-3.5" />
            </Link>
          ) : (
            <div className="text-xs text-zinc-500">Ask an admin to create one.</div>
          )}
        </div>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {source && fromSource && (
            <div className="flex items-start gap-2.5 rounded-lg border border-accent-500/25 bg-accent-500/8 px-3 py-2.5 text-[13px] text-zinc-300">
              {source.kind === 'alert' ? <Siren className="mt-0.5 size-4 shrink-0 text-accent-300" /> : <Flame className="mt-0.5 size-4 shrink-0 text-accent-300" />}
              <div className="min-w-0">
                <div className="truncate font-medium text-zinc-100">
                  {source.kind === 'alert' ? `From alert #${source.ref}` : 'Follow-up for an incident'}
                  {sourceLabel ? <span className="font-normal text-zinc-400">: {sourceLabel}</span> : null}
                </div>
                <div className="text-xs text-zinc-400">
                  {source.kind === 'alert'
                    ? "The alert, its service and its monitor are linked. Blank fields default to the alert's summary, details and severity."
                    : 'The incident is linked, and the title defaults to "Follow up on INC-…".'}
                </div>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Project" htmlFor="case-project" hint={project?.description || undefined}>
              <Select
                id="case-project"
                value={projectId}
                onChange={(e) => {
                  setProjectId(e.target.value);
                  setTemplateId('');
                }}
                options={active.map((p) => ({ value: p.id, label: `${p.key} · ${p.name}` }))}
              />
            </Field>
            <Field label="Template" htmlFor="case-template" hint={projectTemplates.length ? 'Fills in the fields below.' : 'No templates for this project yet.'}>
              <Select
                id="case-template"
                value={templateId}
                onChange={(e) => applyTemplate(e.target.value)}
                placeholder="Blank case"
                disabled={!projectTemplates.length}
                options={projectTemplates.map((t) => ({ value: t.id, label: t.name }))}
              />
            </Field>
          </div>

          <Field label="Title" required={!fromSource} htmlFor="case-title">
            <Input
              id="case-title"
              data-autofocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={300}
              placeholder={fromSource ? `Defaults to the ${source?.kind}` : 'Card payments time out for EU customers'}
            />
          </Field>

          <Field label="Description" htmlFor="case-description" hint="Markdown supported. Mention people with @name to add them as watchers.">
            <Textarea
              id="case-description"
              rows={4}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={50_000}
              placeholder={fromSource ? `Defaults to the ${source?.kind} details` : 'What is known so far, impact, and what needs to happen next.'}
            />
          </Field>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Field label="Priority" htmlFor="case-priority" hint={priority ? PRIORITY_META[priority].description : undefined}>
              <Select
                id="case-priority"
                value={priority}
                onChange={(e) => setPriority(e.target.value as CasePriority | '')}
                placeholder={fromSource ? `From the ${source?.kind}` : 'P3 · Medium'}
                options={CASE_PRIORITIES.map((p) => ({ value: p, label: `${p} · ${PRIORITY_META[p].label}` }))}
              />
            </Field>
            <Field label="Assignee" htmlFor="case-assignee">
              <Select id="case-assignee" value={assignee} onChange={(e) => setAssignee(e.target.value)} placeholder={defaultAssignee ? `Project default (${defaultAssignee})` : 'Unassigned'}>
                {defaultAssignee && <option value="none">Unassigned</option>}
                {(users.data ?? []).map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                    {u.id === me.id ? ' (you)' : ''}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Due" htmlFor="case-due">
              <Input id="case-due" type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Team" htmlFor="case-team">
              <Input
                id="case-team"
                list="case-team-options"
                value={team}
                onChange={(e) => setTeam(e.target.value)}
                maxLength={80}
                placeholder={project?.defaultTeam ? `Project default (${project.defaultTeam})` : 'payments'}
              />
              <datalist id="case-team-options">
                {(facets.data?.teams ?? []).map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </Field>
            <Field label="Labels">
              <TagInput value={labels} onChange={setLabels} placeholder="customer-impact" suggestions={(facets.data?.labels ?? []).map((l) => l.label)} max={30} />
            </Field>
          </div>

          {project && (project.sync.connectionId || project.rules.some((r) => r.enabled && r.trigger === 'created')) && (
            <div className="flex items-start gap-2 text-xs text-zinc-500">
              <FileText className="mt-px size-3.5 shrink-0" />
              <span>
                {[
                  project.sync.connectionId && project.sync.autoCreate
                    ? `${PRIORITY_META[project.sync.autoCreate].label} or higher cases get a linked ticket automatically.`
                    : project.sync.connectionId
                      ? 'You can open a linked ticket from the case.'
                      : '',
                  project.rules.some((r) => r.enabled && r.trigger === 'created') ? `${project.key} has rules that run when a case opens.` : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              </span>
            </div>
          )}
          <button type="submit" hidden />
        </form>
      )}
    </Modal>
  );
}
