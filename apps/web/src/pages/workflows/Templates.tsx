import { ArrowRight, BookOpen, Eye, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { allSteps, CONNECTION_INFO, describeTrigger, type WorkflowTemplateInfo } from '@shared/workflows';
import { PageHeader, QueryState, SectionCard } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { Badge, Button, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { pluralize } from '../../lib/format';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { useTemplates, WF, wfApi } from './api';
import { ConnectionGlyph, connectionIcon, StepOutline, TagChips, TRIGGER_META, TriggerIcon, WorkflowsNav } from './common';

const CATEGORIES: Array<WorkflowTemplateInfo['category']> = ['Remediation', 'Incident response', 'Context', 'Reporting'];

export default function TemplatesPage() {
  useDocumentTitle('Workflow templates');
  const navigate = useNavigate();
  const canCreate = useCan('responder');
  const templates = useTemplates();
  const [q, setQ] = useState('');
  const [preview, setPreview] = useState<WorkflowTemplateInfo | null>(null);
  const use = useAction((key: string) => wfApi.fromTemplate(key), {
    invalidate: [WF.list],
    success: (r) => `${r.workflow.name} created; review it, then turn it on`,
    onSuccess: (r) => navigate(`/workflows/${r.workflow.id}/edit`),
  });
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = templates.data ?? [];
    if (!needle) return list;
    return list.filter((t) => `${t.name} ${t.summary} ${t.tags.join(' ')} ${t.connections.join(' ')}`.toLowerCase().includes(needle));
  }, [templates.data, q]);

  return (
    <>
      <PageHeader
        title="Workflows"
        description="Start from a proven remediation or response workflow. Templates are created turned off so you can review them first."
        actions={
          canCreate && (
            <ButtonLink to="/workflows/new" icon={<Plus />}>
              Blank workflow
            </ButtonLink>
          )
        }
      />
      <WorkflowsNav />
      <div className="mb-5 flex items-center gap-2">
        <SearchInput value={q} onChange={setQ} placeholder="Search templates" className="sm:w-72" />
      </div>
      <QueryState query={templates}>
        {() => (
          <div className="space-y-8">
            {CATEGORIES.map((cat) => {
              const items = filtered.filter((t) => t.category === cat);
              if (!items.length) return null;
              return (
                <section key={cat}>
                  <h2 className="mb-3 text-xs font-semibold tracking-wide text-zinc-500 uppercase">{cat}</h2>
                  <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                    {items.map((t) => (
                      <TemplateCard key={t.key} t={t} canCreate={canCreate} busy={use.isPending && use.variables === t.key} onUse={() => use.mutate(t.key)} onPreview={() => setPreview(t)} />
                    ))}
                  </div>
                </section>
              );
            })}
            {!filtered.length && <p className="text-sm text-zinc-500">No template matches “{q}”.</p>}
          </div>
        )}
      </QueryState>
      <Drawer
        open={!!preview}
        onClose={() => setPreview(null)}
        size="lg"
        title={preview?.name ?? ''}
        description={preview?.summary}
        footer={
          preview &&
          canCreate && (
            <div className="flex w-full justify-end gap-2">
              <Button variant="ghost" onClick={() => setPreview(null)}>
                Close
              </Button>
              <Button variant="primary" icon={<ArrowRight />} loading={use.isPending} onClick={() => use.mutate(preview.key)}>
                Use template
              </Button>
            </div>
          )
        }
      >
        {preview && (
          <div className="space-y-4">
            <SectionCard title="Trigger" icon={<TriggerIcon type={preview.triggerType} />}>
              <p className="text-[13px] text-zinc-300">{describeTrigger(preview.definition.trigger)}</p>
              {preview.definition.trigger.condition && <code className="mt-2 block font-mono text-xs break-words text-zinc-400">when {preview.definition.trigger.condition}</code>}
              {!!preview.definition.trigger.inputs?.length && (
                <ul className="mt-3 space-y-1 text-xs text-zinc-400">
                  {preview.definition.trigger.inputs.map((f) => (
                    <li key={f.key}>
                      <span className="text-zinc-200">{f.label}</span> · {f.type}
                      {f.required ? ' · required' : ''}
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>
            <SectionCard title={`Steps · ${preview.definition.steps.length}`} bodyClassName="p-2">
              <StepOutline steps={preview.definition.steps} />
            </SectionCard>
            {preview.connections.length > 0 && (
              <SectionCard title="Needs connections">
                <ul className="space-y-2">
                  {preview.connections.map((k) => (
                    <li key={k} className="flex items-center gap-2.5 text-[13px] text-zinc-300">
                      <ConnectionGlyph kind={k} />
                      <span>
                        {CONNECTION_INFO[k].label} <span className="text-zinc-500">· {CONNECTION_INFO[k].description}</span>
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="mt-3 text-xs text-zinc-500">The template uses your first connection of each kind if you have one; pick another in the builder.</p>
              </SectionCard>
            )}
          </div>
        )}
      </Drawer>
    </>
  );
}

function TemplateCard({ t, canCreate, busy, onUse, onPreview }: { t: WorkflowTemplateInfo; canCreate: boolean; busy: boolean; onUse: () => void; onPreview: () => void }) {
  const meta = TRIGGER_META[t.triggerType];
  return (
    <div className="flex flex-col rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 transition-colors hover:border-zinc-700">
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-zinc-800/80 text-zinc-300 ring-1 ring-zinc-700/60 ring-inset">
          <TriggerIcon type={t.triggerType} className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-zinc-100">{t.name}</h3>
          <p className="mt-1 text-xs leading-relaxed text-zinc-400">{t.summary}</p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-1.5">
        <Badge tone={meta.tone} icon={<TriggerIcon type={t.triggerType} />}>
          {meta.label}
        </Badge>
        {t.runbook && (
          <Badge tone="emerald" icon={<BookOpen />}>
            Runbook
          </Badge>
        )}
        {t.connections.map((k) => {
          const Icon = connectionIcon(k);
          return (
            <span key={k} className="inline-flex items-center gap-1 rounded-md bg-zinc-800/70 px-1.5 py-0.5 text-[11px] text-zinc-400" title={`Uses a ${CONNECTION_INFO[k].label} connection`}>
              <Icon className="size-3" />
              {CONNECTION_INFO[k].label}
            </span>
          );
        })}
        <TagChips tags={t.tags} max={2} />
      </div>
      <div className="mt-auto flex items-center gap-2 pt-4">
        <span className="text-[11.5px] text-zinc-500">{pluralize(allSteps(t.definition).length, 'step')}</span>
        <div className="flex-1" />
        <Button size="sm" variant="ghost" icon={<Eye />} onClick={onPreview}>
          Preview
        </Button>
        {canCreate && (
          <Button size="sm" icon={<ArrowRight />} loading={busy} onClick={onUse}>
            Use
          </Button>
        )}
      </div>
    </div>
  );
}
