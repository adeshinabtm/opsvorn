import clsx from 'clsx';
import { BookOpen, Flame, Play, Siren, Workflow } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { describeTrigger, type WorkflowSummary, type WorkflowTrigger } from '@shared/workflows';
import { EmptyState, LoadingState } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Modal } from '../../components/overlay';
import { Badge, Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { RUN_INVALIDATE, useWorkflows, wfApi } from './api';
import { runHref, TriggerIcon } from './common';
import { initialInputs, InputsForm, missingInputs } from './inputs';

interface Runnable {
  id: string;
  name: string;
  trigger: WorkflowTrigger;
}

/** Starts a run and opens it. */
function useStartRun(onStarted?: () => void) {
  const navigate = useNavigate();
  return useAction((v: { id: string; inputs: Record<string, unknown>; alertId?: number; incidentId?: string }) => wfApi.run(v.id, { inputs: v.inputs, alertId: v.alertId, incidentId: v.incidentId }), {
    invalidate: RUN_INVALIDATE,
    success: (r) => `Run #${r.number} of ${r.workflowName} started`,
    onSuccess: (r) => {
      onStarted?.();
      navigate(runHref(r.id));
    },
  });
}

function ContextChips({ alertId, incidentId }: { alertId?: number; incidentId?: string }) {
  if (!alertId && !incidentId) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-xs text-zinc-400">
      <span>Runs with</span>
      {alertId && (
        <Badge tone="rose" icon={<Siren />}>
          Alert #{alertId}
        </Badge>
      )}
      {incidentId && (
        <Badge tone="orange" icon={<Flame />}>
          this incident
        </Badge>
      )}
      <span>as its trigger, so steps can use its fields.</span>
    </div>
  );
}

/** Run one known workflow by hand, asking for its inputs first. */
export function RunModal({ workflow, open, onClose, alertId, incidentId }: { workflow: Runnable | null; open: boolean; onClose: () => void; alertId?: number; incidentId?: string }) {
  return (
    <Modal open={open && !!workflow} onClose={onClose} title={workflow ? `Run ${workflow.name}` : 'Run workflow'} icon={<Play />} size="md">
      {workflow && <RunForm key={workflow.id} workflow={workflow} onClose={onClose} alertId={alertId} incidentId={incidentId} />}
    </Modal>
  );
}

function RunForm({ workflow, onClose, alertId, incidentId, onBack }: { workflow: Runnable; onClose: () => void; alertId?: number; incidentId?: string; onBack?: () => void }) {
  const fields = workflow.trigger.inputs ?? [];
  const [values, setValues] = useState(() => initialInputs(fields));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const start = useStartRun(onClose);
  const submit = () => {
    const missing = missingInputs(fields, values);
    setErrors(missing);
    if (Object.keys(missing).length) return;
    start.mutate({ id: workflow.id, inputs: values, alertId, incidentId });
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <ContextChips alertId={alertId} incidentId={incidentId} />
      {fields.length ? (
        <InputsForm fields={fields} values={values} onChange={setValues} errors={errors} />
      ) : (
        <p className="text-[13px] text-zinc-400">This workflow takes no inputs. It runs the steps of its current version right away.</p>
      )}
      <div className="-mx-5 mt-5 -mb-4 flex items-center justify-end gap-2 rounded-b-xl border-t border-zinc-800 bg-zinc-950/40 px-5 py-3">
        {onBack && (
          <Button variant="ghost" onClick={onBack} className="mr-auto">
            Back
          </Button>
        )}
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" icon={<Play />} loading={start.isPending}>
          Run now
        </Button>
      </div>
    </form>
  );
}

function rank(w: WorkflowSummary, ctx: 'alert' | 'incident' | null): number {
  if (!ctx) return w.runbook ? 0 : 1;
  if (w.trigger.type === ctx) return 0;
  if (w.runbook) return 1;
  return 2;
}

/** "Run workflow" on alert and incident pages: pick a workflow, fill its inputs, run it with the alert or incident as the trigger. */
export function RunWorkflowButton({ alertId, incidentId, size }: { alertId?: number; incidentId?: string; size?: 'sm' | 'md' }) {
  const can = useCan('responder');
  const [open, setOpen] = useState(false);
  if (!can) return null;
  return (
    <>
      <Button icon={<Workflow />} size={size} onClick={() => setOpen(true)}>
        Run workflow
      </Button>
      <PickWorkflowModal open={open} onClose={() => setOpen(false)} alertId={alertId} incidentId={incidentId} />
    </>
  );
}

/** Choose a saved workflow and run it for an alert or incident. */
export function PickWorkflowModal({ open, onClose, alertId, incidentId }: { open: boolean; onClose: () => void; alertId?: number; incidentId?: string }) {
  return (
    <Modal open={open} onClose={onClose} title="Run a workflow" description="Remediate or gather context with a saved workflow." icon={<Workflow />} size="lg">
      {open && <PickAndRun alertId={alertId} incidentId={incidentId} onClose={onClose} />}
    </Modal>
  );
}

function PickAndRun({ alertId, incidentId, onClose }: { alertId?: number; incidentId?: string; onClose: () => void }) {
  const list = useWorkflows();
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<WorkflowSummary | null>(null);
  const ctx = alertId ? 'alert' : incidentId ? 'incident' : null;
  const items = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (list.data ?? [])
      .filter((w) => !needle || w.name.toLowerCase().includes(needle) || w.description.toLowerCase().includes(needle) || w.tags.some((t) => t.includes(needle)))
      .sort((a, b) => rank(a, ctx) - rank(b, ctx) || a.name.localeCompare(b.name));
  }, [list.data, q, ctx]);

  if (picked) return <RunForm workflow={picked} onClose={onClose} alertId={alertId} incidentId={incidentId} onBack={() => setPicked(null)} />;
  return (
    <div>
      <SearchInput value={q} onChange={setQ} placeholder="Search workflows…" className="mb-3 sm:w-full" autoFocus />
      {list.isLoading ? (
        <LoadingState />
      ) : !items.length ? (
        <EmptyState compact icon={<Workflow />} title={q ? 'No workflows match' : 'No workflows yet'} description="Create one from a template under Workflows." />
      ) : (
        <ul className="-mx-1 max-h-[50vh] space-y-0.5 overflow-y-auto">
          {items.map((w) => {
            const suggested = rank(w, ctx) === 0;
            return (
              <li key={w.id}>
                <button
                  type="button"
                  onClick={() => setPicked(w)}
                  className="group flex w-full cursor-pointer items-start gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-zinc-800/70"
                >
                  <span className={clsx('mt-0.5 grid size-7 shrink-0 place-items-center rounded-md ring-1 ring-inset', suggested ? 'bg-accent-500/15 text-accent-300 ring-accent-500/30' : 'bg-zinc-800 text-zinc-400 ring-zinc-700/60')}>
                    {w.runbook ? <BookOpen className="size-3.5" /> : <TriggerIcon type={w.trigger.type} className="size-3.5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-zinc-100">{w.name}</span>
                      {w.runbook && <Badge tone="accent">Runbook</Badge>}
                      {!w.enabled && w.trigger.type !== 'manual' && <Badge>Off</Badge>}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-zinc-500">{w.description || describeTrigger(w.trigger)}</span>
                  </span>
                  <Play className="mt-1.5 size-3.5 shrink-0 text-zinc-600 transition-colors group-hover:text-accent-300" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
