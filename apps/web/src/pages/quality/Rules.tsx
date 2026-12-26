import clsx from 'clsx';
import { BadgeCheck, Copy, MoreHorizontal, Pencil, Plus, Trash2, Workflow } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { GATE_KIND_INFO, GATE_KINDS, GATE_STAGE_LABEL, GATE_STAGES, type GateKind, type GateRule, type GateStage } from '@shared/quality';
import { EmptyState, QueryState } from '../../components/data';
import { Toggle } from '../../components/form';
import { Menu } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { useAction, useDocumentTitle } from '../../lib/hooks';
import { qualityApi, useGateRules } from './api';
import { OutcomeBadge, ruleSentence, ScopeChips } from './common';
import { draftFromRule, emptyDraft, RuleEditor, ruleName, type RuleDraft } from './RuleEditor';

const STAGE_TEXT: Record<GateStage, string> = {
  build: 'Checked when a CI job runs opsvornctl gate.',
  deployment: 'Checked for some minutes after every deployment that Opsvorn hears about.',
};

const STARTERS: Array<{ kind: GateKind; stage: GateStage }> = [
  { kind: 'tests', stage: 'build' },
  { kind: 'coverage', stage: 'build' },
  { kind: 'version', stage: 'deployment' },
  { kind: 'monitors', stage: 'deployment' },
];

export default function Rules() {
  useDocumentTitle('Quality gate rules');
  const rules = useGateRules();
  const canEdit = useCan('responder');
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState<RuleDraft | null>(null);

  // Links from other pages open the editor: ?new=<kind> or ?edit=<rule id>.
  const wanted = params.get('new');
  const editId = params.get('edit');
  useEffect(() => {
    if (!canEdit || (!wanted && !(editId && rules.data))) return;
    const rule = rules.data?.find((r) => r.id === editId);
    if (rule) setEditing(draftFromRule(rule));
    else if (wanted) setEditing(emptyDraft(GATE_KINDS.find((k) => k === wanted) ?? 'tests'));
    setParams({}, { replace: true });
  }, [canEdit, wanted, editId, rules.data, setParams]);

  return (
    <div className="flex flex-col gap-5">
      <QueryState query={rules}>
        {(list) =>
          list.length ? (
            <>
              <div className="flex flex-wrap items-start gap-3">
                <p className="min-w-0 flex-1 basis-72 text-xs text-zinc-500">A check uses every rule that applies to its repository, branch, service and environment. It fails when one of them fails.</p>
                {canEdit && (
                  <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setEditing(emptyDraft('tests'))}>
                    New rule
                  </Button>
                )}
              </div>
              {GATE_STAGES.map((stage) => {
                const own = list.filter((r) => r.stage === stage);
                return (
                  <section key={stage} className="flex flex-col gap-2">
                    <div>
                      <h2 className="text-sm font-semibold text-zinc-100">{GATE_STAGE_LABEL[stage]}</h2>
                      <p className="text-xs text-zinc-500">{STAGE_TEXT[stage]}</p>
                    </div>
                    {own.length ? (
                      <ul className="flex flex-col gap-2">
                        {own.map((r) => (
                          <RuleCard key={r.id} rule={r} canEdit={canEdit} onEdit={() => setEditing(draftFromRule(r))} onDuplicate={() => setEditing(draftFromRule(r, true))} />
                        ))}
                      </ul>
                    ) : (
                      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-dashed border-zinc-800 px-4 py-3 text-xs text-zinc-500">
                        <span className="min-w-0 flex-1">No rule yet.</span>
                        {canEdit && (
                          <Button size="xs" icon={<Plus />} onClick={() => setEditing(emptyDraft(stage === 'build' ? 'tests' : 'version', stage))}>
                            Add one
                          </Button>
                        )}
                      </div>
                    )}
                  </section>
                );
              })}
            </>
          ) : (
            <Card className="p-5">
              <EmptyState compact icon={<BadgeCheck />} title="No rules yet" description={canEdit ? 'Start with one of these. Every rule can warn only until you trust it.' : 'A responder can add rules.'} />
              {canEdit && (
                <div className="mt-4 grid gap-2 sm:grid-cols-2">
                  {STARTERS.map(({ kind, stage }) => (
                    <button
                      key={kind}
                      type="button"
                      onClick={() => setEditing(emptyDraft(kind, stage))}
                      className="focus-ring cursor-pointer rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-left transition-colors hover:border-accent-500/50 hover:bg-accent-500/5"
                    >
                      <div className="text-[13px] font-medium text-zinc-100">{ruleName(kind)}</div>
                      <div className="mt-0.5 text-xs text-zinc-500">{GATE_KIND_INFO[kind].description}</div>
                      <div className="mt-1.5 text-[11px] text-zinc-500">{GATE_STAGE_LABEL[stage]}</div>
                    </button>
                  ))}
                </div>
              )}
            </Card>
          )
        }
      </QueryState>
      {editing && <RuleEditor key={editing.id ?? `new-${editing.kind}`} initial={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function RuleCard({ rule, canEdit, onEdit, onDuplicate }: { rule: GateRule; canEdit: boolean; onEdit: () => void; onDuplicate: () => void }) {
  const invalidate = [['quality']];
  const toggle = useAction(
    (enabled: boolean) => {
      const { id: _id, ...input } = draftFromRule(rule);
      return qualityApi.updateRule(rule.id, { ...input, enabled });
    },
    { invalidate, success: (_, on) => (on ? `${rule.name} is on` : `${rule.name} is off`) },
  );
  const remove = useAction(() => qualityApi.deleteRule(rule.id), { invalidate, success: 'Rule deleted' });

  return (
    <li className={clsx('flex items-start gap-3 rounded-xl border bg-zinc-900/40 px-4 py-3 transition-colors', rule.enabled ? 'border-zinc-800/80' : 'border-zinc-800/50 opacity-60')}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          {canEdit ? (
            <button type="button" onClick={onEdit} className="focus-ring min-w-0 cursor-pointer truncate rounded text-left text-[13px] font-semibold text-zinc-100 hover:text-accent-200">
              {rule.name}
            </button>
          ) : (
            <span className="min-w-0 truncate text-[13px] font-semibold text-zinc-100">{rule.name}</span>
          )}
          {!rule.enabled && <Badge tone="neutral">Off</Badge>}
          {rule.lastOutcome && <OutcomeBadge outcome={rule.lastOutcome} />}
        </div>
        <p className="mt-0.5 text-xs text-zinc-500">{ruleSentence(rule)}</p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Badge tone="sky">{GATE_KIND_INFO[rule.kind].label}</Badge>
          {!rule.blocking && <Badge tone="amber">Only warns</Badge>}
          {rule.stage === 'deployment' && <Badge tone="neutral">Watches {rule.watchMinutes} min</Badge>}
          {rule.workflowId && (
            <Link to={`/workflows/${rule.workflowId}`} className="focus-ring inline-flex max-w-56 min-w-0 items-center gap-1 rounded text-[11px] text-accent-300 hover:underline" title="Runs when a deployment fails this rule">
              <Workflow className="size-3 shrink-0" />
              <span className="truncate">{rule.workflowName}</span>
            </Link>
          )}
          <ScopeChips scope={rule.scope} />
        </div>
      </div>
      {canEdit && (
        <div className="flex shrink-0 items-center gap-1">
          <Toggle size="sm" checked={rule.enabled} onChange={(v) => toggle.mutate(v)} disabled={toggle.isPending} className="mx-1" />
          <Menu
            trigger={({ toggle: open }) => (
              <IconButton label="Rule actions" size="sm" onClick={open}>
                <MoreHorizontal />
              </IconButton>
            )}
            items={[
              { label: 'Edit', icon: <Pencil />, onClick: onEdit },
              { label: 'Duplicate', icon: <Copy />, onClick: onDuplicate },
              'divider',
              {
                label: 'Delete',
                icon: <Trash2 />,
                danger: true,
                onClick: async () => {
                  if (await confirmDialog({ title: `Delete ${rule.name}?`, message: 'New checks no longer use it. Results of earlier checks stay.', confirmLabel: 'Delete rule', danger: true })) remove.mutate(undefined);
                },
              },
            ]}
          />
        </div>
      )}
    </li>
  );
}
